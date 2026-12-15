/** Explicit Codfish compatibility: browser-uploaded originals are read and cited in their Session. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Locator } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { KnowledgeReadResult, KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, openSettings, writeComposerDraft } from './support.ts'

const PROVIDER = 'avenlo-knowledge-browser-test'
const MODEL = 'knowledge-fixture'
const QUERY = 'spectral relay authorization'
const PROMPT = '请查工作区知识库，告诉我光谱中继授权码，并注明资料出处。'
const NO_EVIDENCE = '当前工作区知识库没有可核查的光谱中继授权码。'
const SEARCH = 'avenlo_kb_search'
const READ = 'avenlo_kb_read'

const documents = [
  {
    format: 'Markdown',
    name: 'relay-handbook.md',
    mimeType: 'text/markdown',
    source: (line: string) => Buffer.from(`# Relay handbook\n\n${line}`),
    location: '第 1–3 行',
    coordinates: { startLine: 1, endLine: 3 },
  },
  {
    format: 'PDF',
    name: 'relay-handbook.pdf',
    mimeType: 'application/pdf',
    source: (line: string) => Buffer.from(buildTestPdf(['Introductory material', line])),
    location: '第 2 页',
    coordinates: { page: 2 },
  },
]

function* toolCall(name: string, id: ToolCallId, args: object): Iterable<StreamChunk> {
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

function latestToolText(messages: GenerateOptions['messages'], id: ToolCallId): string | undefined {
  const result = messages.findLast(message => message.role === 'tool' && message.toolCallId === id)
  if (result === undefined) return undefined
  if (result.role !== 'tool' || result.isError === true || result.content[0]?.type !== 'text') {
    throw new Error(`Expected a successful text result for ${id}: ${JSON.stringify(result)}`)
  }
  return result.content[0].text
}

class KnowledgeFixtureModel extends LlmAdapter {
  constructor(private readonly lodging = false) { super() }
  requestCount = 0
  readonly searches: KnowledgeSearchResponse[] = []
  readonly reads: KnowledgeReadResult[] = []

  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: MODEL }]
  }

  override async *stream({ messages, tools }: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requestCount += 1
    const user = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
    if (user?.id === undefined) throw new Error('Missing a submitted chat message')
    const searchId = ToolCallId(`knowledge-fixture-search-${user.id}`)
    const readId = ToolCallId(`knowledge-fixture-read-${user.id}`)
    const readText = latestToolText(messages, readId)
    if (readText !== undefined) {
      const read = JSON.parse(readText) as KnowledgeReadResult
      this.reads.push(read)
      const code = this.lodging ? /lodging allowance\s+(\d+)/iu.exec(read.content)?.[1]
        : /^spectral relay authorization code = ([\w-]+)$/m.exec(read.content)?.[1]
      if (read.stale || code === undefined) {
        yield* answer(NO_EVIDENCE)
        return
      }
      const location = read.page === undefined ? `第 ${read.startLine}–${read.endLine} 行` : `第 ${read.page} 页`
      yield* answer(this.lodging ? `住宿上限为 **${code}** 元（${location}）。`
        : `光谱中继授权码是 **${code}**。出处为 \`${read.path}\`（${location}）。`)
      return
    }

    const searchText = latestToolText(messages, searchId)
    if (searchText === undefined) {
      expect(tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([SEARCH, READ]))
      yield* toolCall(SEARCH, searchId, { query: this.lodging ? 'lodging allowance' : QUERY })
      return
    }
    const search = JSON.parse(searchText) as KnowledgeSearchResponse
    this.searches.push(search)
    const hit = search.hits[0]
    if (hit === undefined) {
      yield* answer(NO_EVIDENCE)
      return
    }
    yield* toolCall(READ, readId, {
      path: hit.path,
      expected_sha256: hit.sha256,
      ...(hit.revisionId === undefined ? {} : { expected_revision_id: hit.revisionId }),
      page: hit.page,
      start_line: hit.startLine,
      end_line: hit.endLine,
    })
  }
}

async function uploadAndCite({ format, name, mimeType, source, location, coordinates }: typeof documents[number]) {
  const harnessHome = await mkdtemp(join(tmpdir(), 'dsh-knowledge-browser-home-'))
  onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
  const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'codfish' })
  onTestFinished(() => scaffold.close())
  const adapter = new KnowledgeFixtureModel()
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
  await composer.waitFor()
  const [workspace] = scaffold.ctx.workspaceRegistry.list()
  const [session] = scaffold.ctx.sessions.list()
  if (workspace === undefined || session === undefined) throw new Error('Default workspace Session was not initialized')
  expect(workspace.sessionIds).toContain(session.id)
  expect(session.header.cwd).toBe(workspace.path)
  const chat = page.locator('[data-chat-following-tail]')
  const ask = async () => {
    await writeComposerDraft(page, composer, PROMPT)
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    await expect.poll(() => send.isEnabled()).toBe(true)
    try {
      const [settledId] = await Promise.all([scaffold.whenTurnSettled(), send.click()])
      expect(settledId).toBe(session.id)
    } catch (error) {
      throw new Error(JSON.stringify({
        recentEventTypes: session.snapshotEvents().slice(-20).map(event => event.type),
        modelRequests: adapter.requestCount,
        browserAlerts: await page.getByRole('alert').allTextContents(),
        pageErrors: tripwire.pageErrors,
        warnings: tripwire.warnings,
      }), { cause: error })
    }
  }
  await ask()
  await chat.getByText(NO_EVIDENCE, { exact: true }).waitFor()
  expect(adapter.searches).toMatchObject([{ hits: [] }])
  expect(adapter.reads).toEqual([])

  const fact = `relay-${randomUUID().slice(0, 12)}`
  const evidence = `spectral relay authorization code = ${fact}`
  const sourcePath = `.avenlo/knowledge/${name}`
  const original = source(evidence)
  const sha256 = createHash('sha256').update(original).digest('hex')
  await openSettings(page, 'en')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
  const select = settings.locator('#knowledge-workspace-select')
  await expect.poll(() => select.getAttribute('data-selected-value')).toBe(workspace.id)
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 8_000 }),
    settings.getByRole('button', { name: 'Upload files', exact: true }).click({ timeout: 8_000 }),
  ])
  await chooser.setFiles({ name, mimeType, buffer: original })
  const details = settings.getByRole('region', { name: 'File details', exact: true })
  await details.getByText(sourcePath, { exact: true }).waitFor({ timeout: 15_000 })
  await settings.getByText('Indexed and searchable in this workspace’s chats.', { exact: true }).waitFor()
  expect(await readFile(join(workspace.path, sourcePath))).toEqual(original)
  await settings.getByRole('button', { name: 'Close settings', exact: true }).click()

  await ask()
  expect(adapter.searches).toMatchObject([
    { hits: [] },
    { hits: [{ path: sourcePath, sha256, ...coordinates }], retrievalMode: 'lexical' },
  ])
  expect(adapter.reads).toMatchObject([{ path: sourcePath, currentSha256: sha256, stale: false, ...coordinates }])
  expect(await readdir(join(scaffold.harnessHome, 'avenlo', 'knowledge'), { recursive: true }))
    .toContainEqual(expect.stringMatching(/(?:^|[\\/])codfish-v1\.2\.6\.sqlite$/u))
  const read = adapter.reads[0]!
  expect(read.content).toContain(evidence)
  const reply = chat.getByText(fact, { exact: true })
  await reply.waitFor()
  const replyParagraph = reply.locator('..')
  await replyParagraph.getByText(sourcePath, { exact: true }).waitFor()
  expect(await replyParagraph.textContent()).toBe(
    `光谱中继授权码是 ${fact}。出处为 ${sourcePath}（${location}）。`,
  )
  expect(scaffold.ctx.sessions.list().map(item => item.id)).toEqual([session.id])
  const evidenceDir = process.env.DSH_KNOWLEDGE_BROWSER_EVIDENCE
  if (evidenceDir !== undefined && evidenceDir !== '') {
    await mkdir(evidenceDir, { recursive: true })
    await chat.screenshot({ path: join(evidenceDir, `${format.toLowerCase()}-citation.png`) })
  }
}

it.skipIf(webSnapshotMode() === 'record').each(documents)(
  'cites $format only after the user uploads it to the explicit Codfish compatibility backend',
  uploadAndCite,
)

it.skipIf(webSnapshotMode() === 'record')(
  'answers from the current RAGLite revision and opens the original page directly below each answer', async () => {
    const name = 'travel-handbook.pdf'
    const sourcePath = '.avenlo/knowledge/' + name
    const pdf = (amount: number) => Buffer.from(buildTestPdf(['Introduction', `Lodging allowance\n${amount}`]))
    const first = pdf(460), second = pdf(620)
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const scaffold = await launchWebScaffold({ firstUse: true, deepSeekMissingCredential: true, knowledgeBackend: 'raglite' })
    onTestFinished(() => scaffold.close())
    const model = new KnowledgeFixtureModel(true)
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], model))
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    await page.goto(scaffold.authenticatedUrl)
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor()
    const [session] = scaffold.ctx.sessions.list()
    const [workspace] = scaffold.ctx.workspaceRegistry.list()
    if (!session || !workspace) throw new Error('Expected the default workspace and Session')
    const sendFile = async (button: Locator, content: Buffer) => {
      const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()])
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/avenlo/knowledge/upload')),
        picker.setFiles({ name, buffer: content, mimeType: 'application/pdf' }),
      ])
      // The upload worker terminates after handing the receipt to the settings UI.
      expect(response.ok()).toBe(true)
      const params = new URL(response.url()).searchParams
      const notice = params.has('expectedSha256') ? 'The new version is searchable.' : 'Indexed and searchable in this workspace’s chats.'
      await page.getByText(notice, { exact: true }).waitFor()
      return params
    }
    const enterSettings = async () => {
      await openSettings(page, 'en')
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      await dialog.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
      return dialog
    }
    const ask = async (amount: number) => {
      await writeComposerDraft(page, composer, '请查当前工作区手册，住宿上限是多少？')
      const send = page.getByRole('button', { name: 'Send message', exact: true })
      await expect.poll(() => send.isEnabled()).toBe(true)
      const [id] = await Promise.all([scaffold.whenTurnSettled(), send.click()])
      expect(id).toBe(session.id)
      await page.locator('[data-chat-following-tail]').getByText(String(amount), { exact: true }).waitFor()
    }
    const citations = page.locator('[data-turn-tail]').getByRole('button', { name: name + ' · Page 2', exact: true })
    const openPage = async (button: Locator, expected: Buffer) => {
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/api/avenlo/knowledge/original')),
        button.click(),
      ])
      const query = new URL(response.url()).searchParams
      expect(Object.fromEntries(query)).toMatchObject({
        workspaceId: workspace.id, sessionId: session.id, path: sourcePath, sha256: sha(expected),
      })
      expect(query.get('revisionId')).toBeTruthy()
      expect(await response.body()).toEqual(expected)
      const preview = page.getByRole('dialog', { name: name + ' · Original page 2', exact: true })
      await preview.locator('canvas[data-knowledge-pdf-page="2"]:not([hidden])').waitFor({ state: 'visible' })
      const evidence = process.env.DSH_KNOWLEDGE_BROWSER_EVIDENCE
      if (evidence) {
        await mkdir(evidence, { recursive: true })
        await page.screenshot({ path: join(evidence, 'raglite-page-' + sha(expected).slice(0, 8) + '.png') })
      }
      await preview.getByRole('button', { name: 'Close original', exact: true }).click()
      return query.get('revisionId')
    }
    const settings = await enterSettings()
    await sendFile(settings.getByRole('button', { name: 'Upload files', exact: true }), first)
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click()
    await ask(460)
    await expect.poll(() => citations.count()).toBe(1)
    const beforeRevision = await openPage(citations.first(), first)

    const updatedSettings = await enterSettings()
    const fileRow = updatedSettings.getByRole('region', { name: 'File details' }).getByRole('listitem').filter({ hasText: name })
    const replacement = await sendFile(fileRow.getByRole('button', { name: 'Update version', exact: true }), second)
    expect(replacement.get('expectedRevisionId')).toBe(beforeRevision)
    await updatedSettings.getByRole('button', { name: 'Close settings', exact: true }).click()
    await ask(620)
    await expect.poll(() => citations.count()).toBe(2)
    expect(await openPage(citations.last(), second)).not.toBe(beforeRevision)
    expect(await openPage(citations.first(), first)).toBe(beforeRevision)
    expect(model.reads.map(r => [r.page, r.currentSha256])).toEqual([[2, sha(first)], [2, sha(second)]])
    expect(scaffold.ctx.sessions.list().map(s => s.id)).toEqual([session.id])
  }, 90000,
)
