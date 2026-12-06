/** Isolated RAGLite and Bailian acceptance with a persistent request budget. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { bailianAcceptanceLoopback, openBailianBudget } from './bailian-budget.ts'
import { launchWebScaffold, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, openSettings, writeComposerDraft } from './support.ts'

it('counts dispatched attempts across restarts and blocks excess and unapproved endpoints', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raglite-bailian-budget-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const transport = vi.fn<typeof fetch>(async () => new Response('{}', { status: 429 }))
  const embedding = 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings'
  const chat = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
  const payload = (model: string): RequestInit => ({ method: 'POST', body: JSON.stringify({ model }) })
  let budget = openBailianBudget(home, transport)
  try {
    expect(() => openBailianBudget(home, transport)).toThrow()
    await expect(budget.fetch('https://example.invalid/embeddings', payload('text-embedding-v4'))).rejects.toThrow(/destination/u)
    await expect(budget.fetch(embedding, payload('another-model'))).rejects.toThrow(/model/u)
    for (let index = 0; index < 10; index++) {
      expect((await budget.fetch(embedding, payload('text-embedding-v4'))).status).toBe(429)
    }
    expect(await budget.fetch(chat, payload('qwen-plus'))).toHaveProperty('status', 429)
    budget.close()
    budget = openBailianBudget(home, transport)
    await expect(budget.fetch(embedding, payload('text-embedding-v4'))).rejects.toThrow(/budget/u)
    for (let index = 0; index < 5; index++) await budget.fetch(chat, payload('qwen-plus'))
    await expect(budget.fetch(chat, payload('qwen-plus'))).rejects.toThrow(/budget/u)
    expect(transport).toHaveBeenCalledTimes(16)
    expect(transport.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true)
    expect(budget.counts()).toEqual({ embedding: 10, chat: 6 })
  } finally {
    budget.close()
  }
})

const CHAT_MODEL = 'qwen-plus'
const EMBEDDING_MODEL = 'text-embedding-v4'
const FILE = 'synthetic-blue-relay-travel.pdf'
const SOURCE = `.avenlo/knowledge/${FILE}`
const SEARCH = 'Blue Relay lodging reimbursement ceiling'
const QUESTION = `查当前工作区 Blue Relay 合成手册。先用知识库工具搜索 ${SEARCH}，从返回的 verifiedSource 核对每晚住宿报销上限，再给出金额、文件名和物理页码。已有回读时直接回答。`

function handbook(value: number): Buffer {
  return Buffer.from(buildTestPdf(['Synthetic training manual cover', `${SEARCH}: ${value} test units per night.`]))
}

function digest(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

async function choosePdf(page: Page, button: Locator, buffer: Buffer): Promise<URLSearchParams> {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()])
  const [response] = await Promise.all([
    page.waitForResponse(candidate => new URL(candidate.url()).pathname === '/api/avenlo/knowledge/upload'),
    picker.setFiles({ name: FILE, buffer, mimeType: 'application/pdf' }),
  ])
  expect(response.status()).toBe(200)
  return new URL(response.url()).searchParams
}

async function captureOriginal(page: Page, button: Locator, expected: Buffer, sessionId?: string): Promise<string> {
  const [response] = await Promise.all([
    page.waitForResponse(candidate => new URL(candidate.url()).pathname === '/api/avenlo/knowledge/original'),
    button.click(),
  ])
  const params = new URL(response.url()).searchParams
  expect(params.get('path')).toBe(SOURCE)
  expect(params.get('sha256')).toBe(digest(expected))
  expect(params.get('sessionId')).toBe(sessionId ?? null)
  expect(await response.body()).toEqual(expected)
  const preview = page.getByRole('dialog', { name: `${FILE} · Original page 2`, exact: true })
  await preview.locator('canvas[data-knowledge-pdf-page="2"]:not([hidden])').waitFor({ state: 'visible' })
  await preview.getByRole('button', { name: 'Close original', exact: true }).click()
  const revisionId = params.get('revisionId')
  if (revisionId === null) throw new Error('The verified PDF has no revision ID')
  return revisionId
}

type SearchProof = Omit<KnowledgeSearchResponse, 'hits'> & {
  readonly hits: readonly (KnowledgeSearchHit & { readonly verifiedSource?: KnowledgeReadResult })[]
}

const LIVE = process.env.AVENLO_RAGLITE_BAILIAN_LIVE === '1' && process.platform === 'win32' && webSnapshotMode() === 'replay'

it.runIf(LIVE)('runs the synthetic two-revision RAGLite manual through real Bailian in its original Session', async () => {
  const directory = process.env.AVENLO_RAGLITE_BAILIAN_EVIDENCE
  const credentialFile = process.env.AVENLO_BAILIAN_READONLY_CREDENTIAL_FILE
  if (!directory || !credentialFile || !isAbsolute(directory) || !isAbsolute(credentialFile)) {
    throw new Error('Provide the absolute evidence directory and the read-only DSH credential file')
  }
  await mkdir(directory, { recursive: true })
  const nativeFetch = globalThis.fetch
  const budget = openBailianBudget(directory, nativeFetch)
  globalThis.fetch = budget.fetch
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let stage = 'launch'
  let verified = false
  const evidence: Record<string, unknown> = { provider: 'aliyun-bailian', chat: CHAT_MODEL, embedding: EMBEDDING_MODEL, region: 'beijing' }
  try {
    scaffold = await launchWebScaffold({ firstUse: true, knowledgeBackend: 'raglite', readOnlyBailianCredentialFile: credentialFile })
    const allowed = new Set(['avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_status'])
    scaffold.ctx.tools.guard(exec => allowed.has(exec.name) ? undefined : 'This fixture permits only workspace knowledge reads.')
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    await page.context().route('**/*', route => bailianAcceptanceLoopback(new URL(route.request().url())) ? route.continue() : route.abort())
    await page.goto(scaffold.authenticatedUrl)
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor()
    const [workspace] = scaffold.ctx.workspaceRegistry.list()
    const [session] = scaffold.ctx.sessions.list()
    if (workspace === undefined || session === undefined || !workspace.sessionIds.includes(session.id)) throw new Error('Fixture Session absent')
    const picker = page.getByRole('button', { name: /^Select model, current/u })
    await picker.click()
    await page.getByRole('menuitem', { name: /^Model\b/u }).click()
    await page.getByRole('menuitemradio', { name: 'Qwen Plus', exact: true }).click({ timeout: 8_000 })
    await expect.poll(() => picker.getAttribute('aria-label')).toContain('Qwen Plus')
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
    await expect.poll(() => settings.locator('#knowledge-workspace-select').getAttribute('data-selected-value')).toBe(workspace.id)
    await settings.locator('#knowledge-embedding-provider-bailian').click()
    await settings.locator('#knowledge-bailian-region').click()
    await page.getByRole('menuitem', { name: 'China (Beijing)', exact: true }).click()
    await settings.locator('#knowledge-bailian-model').click()
    await page.getByRole('menuitem', { name: EMBEDDING_MODEL, exact: true }).click()
    await settings.locator('#knowledge-bailian-workspace').check()
    const save = settings.getByRole('button', { name: 'Save embedding settings', exact: true })
    await save.click()
    await expect.poll(() => save.isDisabled()).toBe(true)

    const oldPdf = handbook(460)
    const currentPdf = handbook(620)
    stage = 'synthetic-v1-upload-and-source'
    await choosePdf(page, settings.getByRole('button', { name: 'Upload files', exact: true }), oldPdf)
    const row = settings.getByRole('region', { name: 'File details' }).getByRole('listitem').filter({ hasText: FILE })
    await row.getByText(/^Indexed ·/u).waitFor()
    expect(budget.counts().embedding).toBeGreaterThan(0)
    const trial = settings.getByRole('region', { name: 'Test index search', exact: true })
    await trial.getByRole('searchbox', { name: 'Search terms' }).fill(SEARCH)
    await trial.getByRole('button', { name: 'Test index search', exact: true }).click()
    await trial.getByText(/460 test units/u).waitFor()
    const buttonName = `${FILE} · Page 2`
    const oldRevision = await captureOriginal(page, trial.getByRole('button', { name: buttonName, exact: true }), oldPdf)
    evidence.old = { amount: 460, page: 2, sha256: digest(oldPdf), revisionId: oldRevision, byteVerified: true }

    stage = 'synthetic-v2-replacement'
    const replacement = await choosePdf(page, row.getByRole('button', { name: 'Update version', exact: true }), currentPdf)
    expect(replacement.get('expectedSha256')).toBe(digest(oldPdf))
    expect(replacement.get('expectedRevisionId')).toBe(oldRevision)
    await settings.getByRole('button', { name: 'Close', exact: true }).last().click()
    stage = 'qwen-current-answer'
    const start = session.snapshotEvents().length
    await writeComposerDraft(page, composer, QUESTION)
    const [settled] = await Promise.all([
      scaffold.whenTurnSettled(100_000), page.getByRole('button', { name: 'Send message', exact: true }).click(),
    ])
    expect(settled).toBe(session.id)
    const events = session.snapshotEvents().slice(start)
    const calls = events.filter(event => event.type === 'tool/call').filter(event => event.data.name === 'avenlo_kb_search')
    const ids = new Set(calls.map(call => call.data.callId))
    const searches = events.filter(event => event.type === 'tool/result')
      .filter(event => ids.has(event.data.message.source.callId) && event.data.message.isError !== true)
      .flatMap(event => event.data.message.content.map(block => block.type === 'text' ? JSON.parse(block.text) as SearchProof : undefined))
    const search = searches.find(item => item?.retrievalMode === 'hybrid' || item?.retrievalMode === 'vector')
    const hit = search?.hits.find(item => item.path === SOURCE && item.sha256 === digest(currentPdf) && item.page === 2)
    expect(hit?.verifiedSource?.content).toContain('620 test units')
    expect(hit?.verifiedSource?.content).not.toContain('460')
    const answer = events.filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content)
      .filter(block => block.type === 'text').at(-1)?.text ?? ''
    expect(answer).toMatch(/\b620\b/u)
    expect(answer).not.toMatch(/\b460\b/u)
    expect(answer).toContain(FILE)
    expect(answer).toMatch(/(?:第\s*2\s*页|page\s+2)/iu)
    const citations = page.locator('[data-turn-tail]').getByRole('button', { name: buttonName, exact: true })
    const newRevision = await captureOriginal(page, citations, currentPdf, session.id)
    expect(newRevision).not.toBe(oldRevision)
    await page.locator('[data-chat-following-tail]').screenshot({ path: join(directory, 'current-answer.png') })
    evidence.current = { amount: 620, page: 2, sha256: digest(currentPdf), revisionId: newRevision,
      answer, byteVerified: true, retrievalMode: search?.retrievalMode, verifiedExcerpt: hit?.verifiedSource?.content }
    expect(budget.counts().chat).toBeGreaterThan(0)
    expect(scaffold.ctx.sessions.list().map(item => item.id)).toEqual([session.id])
    verified = true
  } finally {
    try {
      try { await browser?.close() } finally { await scaffold?.close() }
    } finally {
      try {
        await writeFile(join(directory, 'evidence.json'), JSON.stringify({ ...evidence, stage, verified, attempts: budget.counts() }, null, 2))
      } finally {
        budget.close()
        globalThis.fetch = nativeFetch
      }
    }
  }
}, 180_000)
