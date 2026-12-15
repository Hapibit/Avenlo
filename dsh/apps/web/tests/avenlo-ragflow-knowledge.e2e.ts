/** Shipped Web and browser/Host with a controlled answer model and optional live RAGFlow. */
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { KnowledgeSearchResponse, RagflowKnowledgeReadResult } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-workspace'
import { normalizeRagflowEndpoint, RagflowApi } from '../../../packages/avenlo/knowledge/src/ragflow/api.ts'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, openSettings, writeComposerDraft } from './support.ts'

const DATASET = 'workspace-library'
const DOCUMENT = 'relay-document'
const CHUNK = 'relay-page-two'
const NAME = 'relay-handbook.pdf'
const QUERY = 'spectral relay authorization'
const KEY = 'synthetic-ragflow-test-key'
const PROVIDER = 'avenlo-ragflow-browser'
const MODEL = 'answer-from-source'
const PROMPT = '查工作区知识库，告诉我光谱中继授权码并注明出处。'
const PDF_PROMPT = '查工作区知识库，找到 thermal actuator clearance 的放行码并注明资料页码。'
const OFFLINE = '当前会话的 RAGFlow 知识库未连接。'
const datasetPath = `/api/v1/datasets/${DATASET}`
const documentsPath = `${datasetPath}/documents`
const source = { provider: 'ragflow', documentId: DOCUMENT, chunkId: CHUNK }
const spectralQuestion = { prompt: PROMPT, query: QUERY, field: 'spectral relay authorization code', label: '光谱中继授权码' }
const thermalQuestion = {
  prompt: PDF_PROMPT, query: 'thermal actuator clearance', field: 'thermal actuator clearance code', label: '热效执行器放行码',
}

async function requestBytes(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of request as AsyncIterable<Buffer>) parts.push(part)
  return Buffer.concat(parts)
}

async function startRagflowFixture(original: Buffer, content: string) {
  const calls: Array<{ method: string; path: string }> = []
  const faults: unknown[] = []
  let uploaded = false
  let parseRequested = false
  let parsed = false
  const doc = () => ({
    id: DOCUMENT, dataset_id: DATASET, name: NAME, size: original.byteLength,
    ingestion_status: parsed ? 'COMPLETED' : parseRequested ? 'RUNNING' : 'UNSTART',
    chunk_count: Number(parsed),
  })
  const chunk = {
    id: CHUNK, document_id: DOCUMENT, dataset_id: DATASET, document_keyword: NAME,
    content, positions: [[2, 1, 20, 1, 20]], similarity: 0.9,
  }
  const server = createServer((request, response) => {
    const ok = (data: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data }))
    void (async () => {
      const url = new URL(request.url ?? '', 'http://127.0.0.1')
      const method = request.method ?? ''
      calls.push({ method, path: url.pathname })
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`)
      if (url.pathname === datasetPath && method === 'GET') return ok({
        id: DATASET, name: 'Fixture private workspace library', permission: 'me',
        embedding_model: 'text-embedding-v4@Tongyi-Qianwen', chunk_count: Number(parsed), document_count: Number(uploaded),
      })
      if (url.pathname === documentsPath && method === 'GET') {
        const state = url.searchParams.get('run')
        const id = url.searchParams.get('ids')
        expect(url.searchParams.get('page')).toBe('1')
        const docs = uploaded && (!state || state === doc().ingestion_status) && (!id || id === DOCUMENT) ? [doc()] : []
        return ok({ total: docs.length, docs })
      }
      if (url.pathname === documentsPath && method === 'POST') {
        expect(uploaded).toBe(false)
        const bytes = await requestBytes(request)
        const form = await new Response(Uint8Array.from(bytes), {
          headers: { 'content-type': request.headers['content-type'] ?? '' },
        }).formData()
        const file = form.get('file')
        if (!(file instanceof File)) throw new Error('Expected a multipart original')
        expect(file.name).toBe(NAME)
        expect(Buffer.from(await file.arrayBuffer())).toEqual(original)
        uploaded = true
        return ok([doc()])
      }
      if (url.pathname === `${datasetPath}/chunks` && method === 'POST') {
        expect(uploaded).toBe(true)
        expect(JSON.parse((await requestBytes(request)).toString('utf8'))).toEqual({ document_ids: [DOCUMENT] })
        parseRequested = true
        return ok(true)
      }
      if (url.pathname === '/api/v1/retrieval' && method === 'POST') {
        expect(parsed).toBe(true)
        expect(JSON.parse((await requestBytes(request)).toString('utf8'))).toMatchObject({ dataset_ids: [DATASET], question: QUERY })
        return ok({ total: 1, chunks: [chunk] })
      }
      if (url.pathname === `${documentsPath}/${DOCUMENT}/chunks/${CHUNK}` && method === 'GET') {
        expect(parsed).toBe(true)
        return ok(chunk)
      }
      throw new Error(`Unexpected RAGFlow fixture request ${method} ${url.pathname}`)
    })().catch((error: unknown) => {
      faults.push(error)
      response.writeHead(500).end()
    })
  })
  server.listen(0, '127.0.0.1')
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  }))
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('RAGFlow fixture did not bind')
  return {
    endpoint: `http://127.0.0.1:${address.port}`, calls, faults,
    finishParsing() {
      expect(parseRequested).toBe(true)
      parsed = true
    },
  }
}

function* callTool(name: string, id: ToolCallId, args: object): Iterable<StreamChunk> {
  const parameters = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: parameters }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: parameters } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function* answer(text: string): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function citedAnswer(label: string, code: string, name: string, page?: number): string {
  const location = page === undefined ? '' : ` 第 ${page} 页`
  return `${label}是 ${code}。出处：${name}${location}。`
}

class CitationModel extends LlmAdapter {
  offlineCount = 0
  readonly searches: KnowledgeSearchResponse[] = []
  readonly reads: RagflowKnowledgeReadResult[] = []

  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: MODEL }]
  }

  override async *stream({ messages, tools }: GenerateOptions): AsyncIterable<StreamChunk> {
    const user = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
    if (user?.id === undefined) throw new Error('Expected an originating user message')
    const userText = user.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    const question = userText.toLowerCase().includes(thermalQuestion.query) ? thermalQuestion : spectralQuestion
    const searchId = ToolCallId(`ragflow-search-${user.id}`)
    const readId = ToolCallId(`ragflow-read-${user.id}`)
    const search = messages.findLast(message => message.role === 'tool' && message.toolCallId === searchId)
    const read = messages.findLast(message => message.role === 'tool' && message.toolCallId === readId)
    if (read?.role === 'tool' && read.isError !== true && read.content[0]?.type === 'text') {
      const evidence = JSON.parse(read.content[0].text) as RagflowKnowledgeReadResult
      this.reads.push(evidence)
      const afterField = evidence.content.split(`${question.field} = `)[1]
      const code = afterField === undefined ? undefined : /^[\w-]+/u.exec(afterField)?.[0]
      if (code === undefined) throw new Error('The search answer requires actual tool evidence')
      yield* answer(citedAnswer(question.label, code, evidence.path, evidence.page))
      return
    }
    if (search?.role === 'tool') {
      if (search.isError === true) {
        this.offlineCount += 1
        yield* answer(OFFLINE)
        return
      }
      if (search.content[0]?.type !== 'text') throw new Error('Expected a textual search tool result')
      const result = JSON.parse(search.content[0].text) as KnowledgeSearchResponse
      this.searches.push(result)
      const hit = result.hits[0]
      if (hit?.source === undefined) throw new Error('Expected a provider-scoped citation')
      yield* callTool('avenlo_kb_read', readId, { path: hit.path, document_id: hit.source.documentId, chunk_id: hit.source.chunkId })
      return
    }
    expect(tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['avenlo_kb_search', 'avenlo_kb_read']))
    yield* callTool('avenlo_kb_search', searchId, { query: question.query })
  }
}

async function createRagflowBundle(): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'avenlo-ragflow-e2e-bundle-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'avenlo-ragflow-e2e-bundle',
    version: '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(dir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: avenlo-knowledge',
    "      name: '@deepseek-ai/dsh-avenlo-knowledge/ragflow'",
    '    - id: ui-avenlo-knowledge',
    "      name: '@deepseek-ai/dsh-client-ui-avenlo-knowledge'",
    '',
  ].join('\n'))
  return dir
}

async function openRagflowConversation() {
  vi.stubEnv('RAGFLOW_BASE_URL', '')
  vi.stubEnv('RAGFLOW_API_KEY', '')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const ragflowBundleDir = await createRagflowBundle()
  const scaffold = await launchWebScaffold({
    firstUse: true,
    deepSeekMissingCredential: true,
    knowledgeBackend: 'disabled',
    profile: { packages: [{ dir: ragflowBundleDir, enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const adapter = new CitationModel()
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await page.goto(scaffold.authenticatedUrl)
  const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
  await composer.waitFor()
  const [workspace] = scaffold.ctx.workspaceRegistry.list()
  const [session] = scaffold.ctx.sessions.list()
  if (workspace === undefined || session === undefined) throw new Error('Default workspace Session was not initialized')
  expect(workspace.sessionIds).toContain(session.id)
  const chat = page.locator('[data-chat-following-tail]')
  const ask = async (prompt = PROMPT) => {
    await writeComposerDraft(page, composer, prompt)
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    await expect.poll(() => send.isEnabled()).toBe(true)
    const [settledId] = await Promise.all([scaffold.whenTurnSettled(), send.click()])
    expect(settledId).toBe(session.id)
  }
  return { adapter, ask, chat, page, scaffold, session, workspace }
}

async function openBoundSettings(page: Page, endpoint: string, apiKey: string, datasetId: string, empty = true) {
  await openSettings(page, 'en')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
  await settings.getByText('RAGFlow knowledge plugin', { exact: true }).waitFor()
  await settings.getByText('Configure the RAGFlow service URL and access key.', { exact: true }).waitFor()
  expect(await settings.getByRole('button', { name: 'Upload files', exact: true }).count()).toBe(0)
  await settings.getByRole('textbox', { name: 'RAGFlow service URL', exact: true }).fill(endpoint)
  try {
    await settings.getByLabel('RAGFlow API key', { exact: true }).fill(apiKey)
    await settings.getByRole('button', { name: 'Save connection', exact: true }).click()
  } catch {
    throw new Error('The browser could not save the RAGFlow connection')
  }
  await settings.getByText('Bind a private dataset to this workspace.', { exact: true }).waitFor()
  await settings.getByRole('textbox', { name: 'Private dataset ID for this workspace', exact: true }).fill(datasetId)
  await settings.getByRole('button', { name: 'Bind dataset', exact: true }).click()
  if (empty) await settings.getByText('0 originals, 0 parsed, 0 chunks', { exact: true }).waitFor()
  return settings
}

interface BrowserOriginal {
  readonly name: string
  readonly mimeType: string
  readonly buffer: Buffer
}

async function uploadOriginals(page: Page, settings: Locator, files: BrowserOriginal[]) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    settings.getByRole('button', { name: 'Upload files', exact: true }).click(),
  ])
  await chooser.setFiles(files)
  const queued = settings.getByText('Submitted to RAGFlow. The document is searchable after parsing finishes.', { exact: true })
  await expect.poll(() => queued.count(), { timeout: 30_000 }).toBe(files.length)
}

it.skipIf(webSnapshotMode() === 'record')('uploads to RAGFlow and cites the parsed PDF in that same browser Session', async () => {
  const code = `relay-${randomUUID().slice(0, 12)}`
  const evidence = `spectral relay authorization code = ${code}`
  const original = Buffer.from(buildTestPdf(['Cover', evidence]))
  const ragflow = await startRagflowFixture(original, evidence)
  const conversation = await openRagflowConversation()
  const { adapter, ask, chat, page, scaffold, session, workspace } = conversation
  await writeFile(join(workspace.path, 'private-local-only.md'), 'spectral relay authorization code = never-ingest')
  await ask()
  expect(adapter.offlineCount, JSON.stringify({
    recentEventTypes: session.snapshotEvents().slice(-15).map(event => event.type),
    searchResults: adapter.searches,
    alerts: await page.getByRole('alert').allTextContents(),
  })).toBe(1)
  await chat.getByText(OFFLINE, { exact: true }).waitFor()
  expect(ragflow.calls).toEqual([])

  const settings = await openBoundSettings(page, ragflow.endpoint, KEY, DATASET)
  await uploadOriginals(page, settings, [{ name: NAME, mimeType: 'application/pdf', buffer: original }])
  ragflow.finishParsing()
  await settings.getByText('1 originals, 1 parsed, 1 chunks', { exact: true }).waitFor({ timeout: 15_000 })
  expect(await readFile(join(workspace.path, '.avenlo', 'knowledge', NAME))).toEqual(original)
  expect(ragflow.calls.filter(call => call.method === 'POST')).toEqual([
    { method: 'POST', path: documentsPath }, { method: 'POST', path: `${datasetPath}/chunks` },
  ])

  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
  await ask()
  expect(adapter.searches).toMatchObject([{ hits: [{ path: NAME, source, page: 2 }], autoSynced: false }])
  expect(adapter.searches[0]?.hits[0]).not.toHaveProperty('sha256')
  expect(adapter.reads).toMatchObject([{ path: NAME, source, page: 2, content: evidence }])
  await chat.getByText(`光谱中继授权码是 ${code}。出处：${NAME} 第 2 页。`, { exact: true }).waitFor()
  expect(scaffold.ctx.sessions.list().map(item => item.id)).toEqual([session.id])
  expect(ragflow.faults).toEqual([])
  const tree = await readdir(scaffold.harnessHome, { recursive: true })
  expect(tree.some(path => path.endsWith('codfish-v1.2.6.sqlite'))).toBe(false)
})

function liveInput(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`The live RAGFlow acceptance requires ${name}`)
  return value
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

interface LiveOriginal extends BrowserOriginal {
  readonly code: string
  readonly fact: string
  readonly format: 'text' | 'pdf'
  readonly question: typeof spectralQuestion
  readonly page?: number
}

function liveCode(prefix: string, extension: string, existingNames?: readonly string[]): string {
  if (existingNames === undefined) return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const pattern = new RegExp(`^(${prefix}-[a-f0-9]{12})-handbook\\.${extension}$`, 'u')
  const ids = existingNames.flatMap(name => pattern.exec(name)?.[1] ?? [])
  if (ids.length !== 1 || ids[0] === undefined) throw new Error(`The isolated test dataset has no unique ${extension} acceptance original`)
  return ids[0]
}

function liveOriginals(existingNames?: readonly string[]): LiveOriginal[] {
  const code = liveCode('relay', 'md', existingNames)
  const fact = `${spectralQuestion.field} = ${code}`
  const files: LiveOriginal[] = [{
    code, fact, name: `${code}-handbook.md`, mimeType: 'text/markdown', format: 'text', question: spectralQuestion,
    buffer: Buffer.from(`# Spectral relay handbook\n\n${fact}\n\nUse the spectral relay authorization code to acknowledge a relay handoff.\n`),
  }]
  if (process.env.AVENLO_RAGFLOW_LIVE_INCLUDE_PDF === '1') {
    const pdfCode = liveCode('actuator', 'pdf', existingNames)
    const pdfFact = `${thermalQuestion.field} = ${pdfCode}`
    files.push({
      code: pdfCode, fact: pdfFact, name: `${pdfCode}-handbook.pdf`, mimeType: 'application/pdf', format: 'pdf',
      question: thermalQuestion, page: 2, buffer: Buffer.from(buildTestPdf(['', `Thermal actuator clearance handbook\n${pdfFact}`])),
    })
  }
  return files
}

async function verifyLiveVersion(endpoint: string): Promise<string> {
  const response = await fetch(`${endpoint}/api/v1/system/version`, {
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`The isolated RAGFlow version check returned HTTP ${response.status}`)
  const result: unknown = await response.json()
  const data = typeof result === 'object' && result !== null && 'data' in result ? result.data : undefined
  if (typeof data !== 'object' || data === null || !('version' in data)
    || typeof data.version !== 'string' || !/^v?1\.0\.0$/u.test(data.version)) {
    throw new Error('The isolated RAGFlow acceptance requires version 1.0.0')
  }
  return data.version
}

// The caller supplies an empty, isolated dataset configured with a local embedding model.
// The environment uses a disposable RAGFlow token in memory and the evidence contains synthetic data only.
it.runIf(process.env.AVENLO_RAGFLOW_LIVE === '1')('uploads, retrieves and cites a real RAGFlow document in the original browser Session', async () => {
  if (webSnapshotMode() === 'record' || process.env.PWDEBUG || process.env.DEBUG) {
    throw new Error('Run this isolated live test in replay mode with Playwright debugging disabled')
  }
  const endpoint = normalizeRagflowEndpoint(liveInput('AVENLO_RAGFLOW_LIVE_URL'))
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint).hostname)) {
    throw new Error('The live RAGFlow acceptance requires an isolated loopback service')
  }
  const apiKey = liveInput('AVENLO_RAGFLOW_LIVE_API_KEY')
  const datasetId = liveInput('AVENLO_RAGFLOW_LIVE_DATASET_ID')
  const embeddingModel = liveInput('AVENLO_RAGFLOW_LIVE_EMBEDDING_MODEL')
  if (/@Tongyi-Qianwen$/iu.test(embeddingModel)) throw new Error('This live acceptance requires a local embedding model')
  const evidenceRoot = resolve(liveInput('AVENLO_RAGFLOW_LIVE_EVIDENCE_DIR'))
  const serverVersion = await verifyLiveVersion(endpoint)
  const api = new RagflowApi({ endpoint, apiKey })
  const dataset = await api.getDataset(datasetId)
  expect(dataset.permission, 'test dataset privacy').toBe('me')
  expect(dataset.embeddingModel === embeddingModel, 'test dataset uses its configured local model').toBe(true)
  const reuseUpstream = process.env.AVENLO_RAGFLOW_LIVE_REUSE_UPSTREAM === '1'
  const before = await api.pageDocuments(datasetId, 1, 3)
  if (!reuseUpstream) expect(before.total, 'the isolated test dataset starts empty').toBe(0)

  const originals = liveOriginals(reuseUpstream ? before.items.map(item => item.name) : undefined)
  if (reuseUpstream) expect(before.total, 'the isolated test dataset contains only acceptance originals').toBe(originals.length)
  const conversation = await openRagflowConversation()
  const { adapter, ask, chat, page, scaffold, session, workspace } = conversation
  const control = `relay-control-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await writeFile(join(workspace.path, 'private-local-only.md'), `spectral relay authorization code = ${control}\n`)
  await ask()
  await chat.getByText(OFFLINE, { exact: true }).waitFor()
  expect(adapter.offlineCount).toBe(1)

  const settings = await openBoundSettings(page, endpoint, apiKey, datasetId, !reuseUpstream)
  const uploadStartedAt = Date.now()
  if (!reuseUpstream) {
    await uploadOriginals(page, settings, originals.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })))
  }
  const browserCounts = settings.getByText(new RegExp(`^${originals.length} originals, ${originals.length} parsed, [1-9]\\d* chunks$`, 'u'))
  await browserCounts.waitFor({ timeout: 120_000 })
  const uploadToBrowserReadyMs = Date.now() - uploadStartedAt
  const counts = await browserCounts.innerText()
  const documentPage = await api.pageDocuments(datasetId, 1, originals.length + 1)
  expect(documentPage.total).toBe(originals.length)
  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
  const verified = []
  for (const [index, original] of originals.entries()) {
    const { name, buffer, fact, code, question } = original
    const document = documentPage.items.find(item => item.name === name)
    if (document === undefined) throw new Error(`RAGFlow returned no uploaded document for ${name}`)
    expect(document).toMatchObject({ name, status: 'done', size: buffer.byteLength })
    expect(document.chunkCount).toBeGreaterThan(0)
    const remoteOriginal = await api.downloadDocument(datasetId, document.id, buffer.byteLength)
    expect(Buffer.from(remoteOriginal)).toEqual(buffer)
    const localProof = reuseUpstream ? {} : {
      localSha256: sha256(await readFile(join(workspace.path, '.avenlo', 'knowledge', name))),
    }
    if (!reuseUpstream) expect(localProof.localSha256).toBe(sha256(buffer))

    const eventOffset = session.snapshotEvents().length
    const promptStartedAt = Date.now()
    await ask(question.prompt)
    expect(adapter.searches).toHaveLength(index + 1)
    expect(adapter.reads).toHaveLength(index + 1)
    const search = adapter.searches[index]
    const hit = search?.hits[0]
    const chunkRead = adapter.reads[index]
    if (search === undefined || hit?.source === undefined || chunkRead === undefined) {
      throw new Error(`The original Session did not record both cited tool results for ${name}`)
    }
    const turnEvents = session.snapshotEvents().slice(eventOffset)
    const submitted = turnEvents.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])
    expect(submitted.join(' '), 'the original Session admitted the current question').toContain(question.label === thermalQuestion.label
      ? thermalQuestion.query
      : spectralQuestion.label)
    expect(hit).toMatchObject({ path: name, source: { provider: 'ragflow', documentId: document.id } })
    expect(hit.snippet).toContain(fact)
    expect(chunkRead).toMatchObject({ path: name, source: hit.source, format: original.format })
    expect(chunkRead.content).toContain(fact)
    expect(chunkRead.content).not.toContain(control)
    const checkedChunk = await api.getChunk(datasetId, document.id, hit.source.chunkId)
    expect(checkedChunk.content).toBe(chunkRead.content)
    if (original.page !== undefined) {
      expect(hit.page, 'page reported by RAGFlow search').toBe(original.page)
      expect(chunkRead.page, 'page reported by RAGFlow chunk read').toBe(original.page)
      expect(checkedChunk.positions?.map(([page]) => page)).toContain(original.page)
    }
    const renderedAnswer = chat.getByText(citedAnswer(question.label, code, name, original.page), { exact: true })
    await renderedAnswer.waitFor()
    const calls = turnEvents.flatMap(event => event.type === 'tool/call'
      ? [{ tool: event.data.name, turn: event.data.turn, seq: event.seq }]
      : [])
    expect(calls.map(call => call.tool)).toEqual(['avenlo_kb_search', 'avenlo_kb_read'])
    expect(new Set(calls.map(call => call.turn)).size).toBe(1)
    verified.push({
      query: question.query,
      original: { name, bytes: buffer.byteLength, ...localProof, upstreamSha256: sha256(remoteOriginal) },
      parsing: { documentId: document.id, status: document.status, chunks: document.chunkCount },
      search: { totalHits: search.totalHits, path: hit.path, source: hit.source, matchedFact: true, page: hit.page },
      read: { path: chunkRead.path, source: chunkRead.source, content: chunkRead.content, page: chunkRead.page },
      answer: { text: await renderedAnswer.innerText(), expectedCode: code, elapsedMs: Date.now() - promptStartedAt, calls },
    })
  }
  expect(await chat.getByText(control).count()).toBe(0)
  expect(scaffold.ctx.sessions.list().map(item => item.id)).toEqual([session.id])

  await mkdir(evidenceRoot, { recursive: true })
  const evidenceDir = await mkdtemp(join(evidenceRoot, 'browser-live-'))
  await writeFile(join(evidenceDir, 'evidence.json'), `${JSON.stringify({
    kind: 'live-ragflow-browser', validatedAt: new Date().toISOString(), serverVersion,
    answerModel: { kind: 'controlled', provider: PROVIDER, model: MODEL },
    embeddingModel, datasetId, sessionId: session.id,
    browserStatus: { counts, uploadedDuringRun: !reuseUpstream, ...(reuseUpstream ? {} : { uploadToBrowserReadyMs }) }, documents: verified,
    negativeControls: { disconnectedAnswerObserved: true, unuploadedLocalFactExcluded: true },
  }, null, 2)}\n`, { flag: 'wx' })
})
