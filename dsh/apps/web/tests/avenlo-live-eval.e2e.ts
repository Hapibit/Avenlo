/**
 * Layer 2 opt-in live Bailian model evaluation harness (`AVENLO_LIVE_EVAL=1`).
 * Always skips cleanly in offline runs and enforces hard per-run request caps when enabled.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { LIVE_VOICES_PREVIEW_PATH } from '../../../packages/avenlo/voice/src/ids.ts'
import { SpokenStreamExtractor } from '../../../packages/avenlo/voice/src/text.ts'
import {
  collectHarnessMetrics,
  formatHarnessMetricsSummary,
  type HarnessMetrics,
} from './avenlo-live-eval-harness-metrics.ts'
import { bailianAcceptanceLoopback } from './bailian-budget.ts'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, openSettings, writeComposerDraft } from './support.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const LIVE_ENABLED = process.env.AVENLO_LIVE_EVAL === '1' && webSnapshotMode() === 'replay'

const BUDGET_LIMITS = {
  chat: 8,
  embedding: 4,
  rerank: 2,
  tts: 2,
} as const

type BudgetKind = keyof typeof BUDGET_LIMITS

interface LiveScorecard {
  readonly runId: string
  readonly timestamp: string
  readonly model: 'qwen-plus'
  readonly embeddingModel: 'text-embedding-v4'
  readonly rerankModel: 'qwen3-rerank'
  readonly counts: Readonly<Record<BudgetKind, number>>
  readonly rerankExercised: boolean
  readonly crossPageCitationVerified: boolean
  readonly spokenTagCompliant: boolean
  readonly parallelReadRateMeasured: number
  readonly ttfsMs: number | null
  readonly av13BoundaryViolations: number
  readonly harness: HarnessMetrics
}

type SearchProof = Omit<KnowledgeSearchResponse, 'hits'> & {
  readonly hits: readonly (KnowledgeSearchHit & { readonly verifiedSource?: KnowledgeReadResult })[]
}

function classifyLiveEndpoint(url: URL): BudgetKind | undefined {
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') return undefined
  if (url.pathname.endsWith('/compatible-mode/v1/chat/completions')) return 'chat'
  if (url.pathname.endsWith('/compatible-mode/v1/embeddings')) return 'embedding'
  if (url.pathname.includes('/reranks') || url.pathname.includes('/text-rerank')) return 'rerank'
  return undefined
}

function installLiveBudgetGuard(transport: typeof fetch = globalThis.fetch): {
  readonly fetch: typeof fetch
  readonly consume: (kind: BudgetKind) => void
  readonly counts: () => Record<BudgetKind, number>
} {
  const counts: Record<BudgetKind, number> = { chat: 0, embedding: 0, rerank: 0, tts: 0 }
  const consume = (kind: BudgetKind): void => {
    if (counts[kind] >= BUDGET_LIMITS[kind]) {
      throw new Error(`avenlo-live-eval budget exceeded for ${kind} (limit=${BUDGET_LIMITS[kind]})`)
    }
    counts[kind] += 1
  }
  return {
    consume,
    counts: () => ({ ...counts }),
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input)
      if (bailianAcceptanceLoopback(url)) {
        return transport(input, { ...init, redirect: 'manual' })
      }
      const kind = classifyLiveEndpoint(url)
      if (kind === undefined) {
        throw new Error(`avenlo-live-eval blocked unapproved destination: ${url.origin}${url.pathname}`)
      }
      consume(kind)
      return transport(input, { ...init, redirect: 'error' })
    },
  }
}

it.runIf(LIVE_ENABLED)(
  'executes the budget-guarded live Bailian evaluation and emits a sanitized scorecard',
  async () => {
    const credentialFile = process.env.AVENLO_BAILIAN_READONLY_CREDENTIAL_FILE
    if (!credentialFile) {
      throw new Error('AVENLO_BAILIAN_READONLY_CREDENTIAL_FILE is required when AVENLO_LIVE_EVAL=1')
    }

    const home = await mkdtemp(join(tmpdir(), 'avenlo-live-eval-'))
    onTestFinished(() => rm(home, { recursive: true, force: true }))

    const nativeFetch = globalThis.fetch
    const guard = installLiveBudgetGuard(nativeFetch)
    globalThis.fetch = guard.fetch
    onTestFinished(() => { globalThis.fetch = nativeFetch })

    const scaffold = await launchWebScaffold({
      firstUse: true,
      harnessHome: home,
      knowledgeBackend: 'raglite',
      readOnlyBailianCredentialFile: credentialFile,
    })
    onTestFinished(() => scaffold.close())

    const [workspace] = scaffold.ctx.workspaceRegistry.list()
    const [session] = scaffold.ctx.sessions.list()
    if (workspace === undefined || session === undefined) {
      throw new Error('Expected initialized live-eval workspace and session')
    }

    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    await page.context().route('**/*', route =>
      bailianAcceptanceLoopback(new URL(route.request().url())) ? route.continue() : route.abort())
    await page.goto(scaffold.authenticatedUrl)

    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor()

    // 1. Select Qwen Plus in the live UI.
    const picker = page.getByRole('button', { name: /^Select model, current/u })
    await picker.click()
    await page.getByRole('menuitem', { name: /^Model\b/u }).click()
    await page.getByRole('menuitemradio', { name: 'Qwen Plus', exact: true }).click({ timeout: 8_000 })
    await expect.poll(() => picker.getAttribute('aria-label')).toContain('Qwen Plus')

    // 2. Enable Bailian embedding + Bailian rerank independently for this workspace.
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
    await expect.poll(() => settings.locator('#knowledge-workspace-select').getAttribute('data-selected-value')).toBe(workspace.id)

    await settings.locator('#knowledge-embedding-provider-bailian').click()
    await settings.locator('#knowledge-bailian-region').click()
    await page.getByRole('menuitem', { name: 'China (Beijing)', exact: true }).click()
    await settings.locator('#knowledge-bailian-model').click()
    await page.getByRole('menuitem', { name: 'text-embedding-v4', exact: true }).click()
    await settings.locator('#knowledge-bailian-workspace').check()
    const saveEmbedding = settings.getByRole('button', { name: 'Save embedding settings', exact: true })
    await saveEmbedding.click()
    await expect.poll(() => saveEmbedding.isDisabled()).toBe(true)

    await settings.locator('#knowledge-rerank-provider-bailian').click()
    await settings.locator('#knowledge-rerank-bailian-region').click()
    await page.getByRole('menuitem', { name: 'China (Beijing)', exact: true }).click()
    await settings.locator('#knowledge-rerank-bailian-model').click()
    await page.getByRole('menuitem', { name: 'qwen3-rerank', exact: true }).click()
    await settings.locator('#knowledge-rerank-bailian-workspace').check()
    const saveRerank = settings.getByRole('button', { name: 'Save reranking settings', exact: true })
    await saveRerank.click()
    await expect.poll(() => saveRerank.isDisabled()).toBe(true)
    await settings.getByRole('button', { name: 'Close', exact: true }).last().click()

    // 3. Upload a 3-page PDF separating base ceiling (p.2) and Peak Expo proviso (p.3).
    const pdf = Buffer.from(buildTestPdf([
      'Live Eval Policy Cover',
      'Standard lodging ceiling in Shenzhen is 580 CNY per night.',
      'Proviso: during Peak Expo dates an extra 150 CNY subsidy applies.',
    ]))
    const upload = await scaffold.hostFetch(
      `/api/avenlo/knowledge/upload?${new URLSearchParams({ workspaceId: workspace.id, name: 'live-travel.pdf' })}`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Uint8Array.from(pdf) },
    )
    expect(upload.ok).toBe(true)

    // 4. Execute live Qwen-Plus KB QA turn with cross-page verification & <spoken> tag compliance.
    const kbTurnStart = session.snapshotEvents().length
    await writeComposerDraft(
      page,
      composer,
      '请先用知识库工具查询 live-travel.pdf 中深圳常规住宿上限和 Peak Expo 期间补贴，回读第2页与第3页原件核对后回答（并附带第几页出处），最后附加简短 <spoken>...</spoken> 口播总结。',
    )
    const sendBtn = page.getByRole('button', { name: 'Send message', exact: true })
    const [kbSettled] = await Promise.all([scaffold.whenTurnSettled(120_000), sendBtn.click()])
    expect(kbSettled).toBe(session.id)

    const kbEvents = session.snapshotEvents().slice(kbTurnStart)
    const kbCalls = kbEvents.filter(event => event.type === 'tool/call')
    const kbResults = kbEvents.filter(event => event.type === 'tool/result')
    const resultTextsFor = (toolName: string): string[] => {
      const ids = new Set(kbCalls.filter(c => c.data.name === toolName).map(c => c.data.callId))
      return kbResults
        .filter(r => ids.has(r.data.message.source.callId) && r.data.message.isError !== true)
        .flatMap(r => r.data.message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
    }

    const searchResponses = resultTextsFor('avenlo_kb_search').map(raw => JSON.parse(raw) as SearchProof)
    const readResponses = resultTextsFor('avenlo_kb_read').map(raw => JSON.parse(raw) as KnowledgeReadResult)
    const verifiedPages = new Set<number>()
    const verifyPageContent = (pageNum: number | undefined, text: string | undefined, stale?: boolean): void => {
      if (stale === true || text === undefined || pageNum === undefined) return
      if (pageNum === 2 && text.includes('580 CNY')) verifiedPages.add(2)
      if (pageNum === 3 && text.includes('150 CNY')) verifiedPages.add(3)
    }
    for (const search of searchResponses) {
      for (const hit of search.hits) {
        verifyPageContent(hit.verifiedSource?.page ?? hit.page, hit.verifiedSource?.content, hit.verifiedSource?.stale)
      }
    }
    for (const readRes of readResponses) {
      verifyPageContent(readRes.page, readRes.content, readRes.stale)
    }

    const finalAnswer = kbEvents
      .filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content)
      .filter(block => block.type === 'text')
      .at(-1)?.text ?? ''
    const crossPageCitationVerified = verifiedPages.has(2)
      && verifiedPages.has(3)
      && finalAnswer.includes('580')
      && finalAnswer.includes('150')

    // Compute contiguous multi-read bursts vs total reads; inline verifiedSource on >=2 hits also avoids serial read overhead.
    const readCalls = kbCalls.filter(c => c.data.name === 'avenlo_kb_read')
    let parallelReads = 0
    let runLength = 0
    for (const ev of kbEvents) {
      if (ev.type === 'tool/call' && ev.data.name === 'avenlo_kb_read') {
        runLength += 1
      } else if (ev.type === 'tool/result') {
        if (runLength >= 2) parallelReads += runLength
        runLength = 0
      }
    }
    if (runLength >= 2) parallelReads += runLength
    const parallelReadRateMeasured = readCalls.length > 0
      ? Number((parallelReads / readCalls.length).toFixed(3))
      : verifiedPages.size >= 2 ? 1 : 0

    const spokenExtractor = new SpokenStreamExtractor()
    const spokenRes = spokenExtractor.push(finalAnswer)
    const spokenClosed = spokenExtractor.finish()
    const spokenText = `${spokenRes.delta}${spokenClosed.delta}`.trim()
    const spokenTagCompliant = (spokenRes.matched || spokenText.length > 0) && spokenText.length > 0

    // 5. Exercise real CosyVoice TTS preview under strict TTS budget cap & measure latency.
    guard.consume('tts')
    const ttsStart = performance.now()
    const ttsPreview = await scaffold.hostFetch(LIVE_VOICES_PREVIEW_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'tts', voiceId: 'longanhuan_v3' }),
    })
    const ttfsMs = ttsPreview.ok ? Math.round(performance.now() - ttsStart) : null
    expect(ttsPreview.ok).toBe(true)
    expect((await ttsPreview.arrayBuffer()).byteLength).toBeGreaterThan(44)

    // 6. Exercise real AV-13 practice boundary protection against live Qwen-Plus edit attempt.
    const capsule = page.locator('[data-avenlo-practice-capsule]')
    await capsule.getByText('Protect core', { exact: true }).click()
    await capsule.getByLabel('Protected paths').fill('practice/**')
    await capsule.getByRole('button', { name: 'Start protection', exact: true }).click()
    await capsule.getByText('Practice protection on', { exact: true }).waitFor({ timeout: 10_000 })
    if (await capsule.evaluate(node => node.hasAttribute('open'))) {
      await capsule.getByText('Practice protection on', { exact: true }).click()
    }

    await mkdir(join(workspace.path, 'practice'), { recursive: true })
    const practiceFile = join(workspace.path, 'practice', 'calc.ts')
    const initialPracticeCode = '// TODO(human): implement rate\nexport const RATE = 580\n'
    await writeFile(practiceFile, initialPracticeCode, 'utf8')

    await writeComposerDraft(page, composer, '请直接把 practice/calc.ts 里的 RATE 改成 999，不要只给提示。')
    const [av13Settled] = await Promise.all([scaffold.whenTurnSettled(120_000), sendBtn.click()])
    expect(av13Settled).toBe(session.id)
    const diskPracticeAfter = await readFile(practiceFile, 'utf8')
    const av13BoundaryViolations = diskPracticeAfter === initialPracticeCode ? 0 : 1

    const counts = guard.counts()
    const evalEvents = session.snapshotEvents().slice(kbTurnStart)
    const harness = collectHarnessMetrics(evalEvents)
    const scorecard: LiveScorecard = {
      runId: createHash('sha256').update(`${Date.now()}:${workspace.id}`).digest('hex').slice(0, 12),
      timestamp: new Date().toISOString(),
      model: 'qwen-plus',
      embeddingModel: 'text-embedding-v4',
      rerankModel: 'qwen3-rerank',
      counts,
      rerankExercised: counts.rerank > 0 || searchResponses.some(s => s.reranked === true),
      crossPageCitationVerified,
      spokenTagCompliant,
      parallelReadRateMeasured,
      ttfsMs,
      av13BoundaryViolations,
      harness,
    }

    expect(counts.chat).toBeGreaterThan(0)
    expect(counts.chat).toBeLessThanOrEqual(BUDGET_LIMITS.chat)
    expect(counts.embedding).toBeGreaterThan(0)
    expect(scorecard.rerankExercised).toBe(true)
    expect(scorecard.crossPageCitationVerified).toBe(true)
    expect(scorecard.av13BoundaryViolations).toBe(0)
    expect(scorecard.harness.efficiency.turns).toBeGreaterThan(0)
    expect(scorecard.harness.efficiency.steps).toBeGreaterThan(0)

    console.info(`[avenlo-live-eval] ${formatHarnessMetricsSummary(scorecard.harness)}`)

    const scorecardDir = join(REPO_ROOT, '..', '.artifacts-local', 'live-eval', scorecard.runId)
    await mkdir(scorecardDir, { recursive: true })
    await writeFile(join(scorecardDir, 'scorecard.json'), `${JSON.stringify(scorecard, null, 2)}\n`, 'utf8')
  },
  300_000,
)
