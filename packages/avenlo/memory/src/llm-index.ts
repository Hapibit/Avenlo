/**
 * Model-First 索引与按需语义精排（无外置 Embedding 也能跨语种/同义召回）：
 * - 写入/巩固后后台异步生成双语同义词别名、标签与压缩摘要，写回 `model_index` 加速 `pre-step` 零在线耗时召回；
 * - 按需工具检索（`avenlo_memory_search`）仅在用户显式启用 `embeddingMode: 'bailian'` 且全部候选均已授权并持有百炼 Key 时
 *   调用百炼精排（默认 `gte-rerank-v2`，可通过 `rerankModel` 覆盖并严格校验 `rerankEndpoint` 防 SSRF）；
 *   对其他所有厂商默认走同族 `AuxiliaryModel` Listwise 语义精排（严格 2.5s 超时回退，绝不静默跨厂商或回退主模型）。
 */
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  type BudgetLedger,
  type BudgetReserveResult,
  estimateMemoryTokenCount,
  refundBackgroundExtraCall,
  reserveBackgroundExtraCall,
} from './budget-ledger.ts'
import {
  type BoundedEphemeralLlmResult,
  type MemoryBackgroundCallPurpose,
  logContextDebug,
  runBoundedEphemeralLlmCall,
} from './ephemeral-llm-call.ts'
import { refuseSecrets } from './evolution.ts'
import {
  computeRecordRevisionHash, evictMapHead, extractJsonArrayFromText, isAbortError, isPlainRecord, pickDefined,
} from './internal-helpers.ts'
import type { MemoryStore } from './store.ts'
import type {
  MemoryBailianRegion, MemoryEmbeddingMode, MemoryIndexEntry, MemoryRecallStrategy, MemoryRecord, MemoryScope, MemoryView,
} from './types.ts'

const BAILIAN_BEIJING_RERANK_URL = 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank'
const BAILIAN_SINGAPORE_RERANK_URL = 'https://dashscope-intl.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank'
const DEFAULT_BAILIAN_RERANK_MODEL = 'gte-rerank-v2'
const OFFICIAL_BAILIAN_HOST_PATTERN =
  /^(?:dashscope(?:-intl)?\.aliyuncs\.com|[a-z0-9][a-z0-9-]*\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com)$/iu

function isPrivateIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
  )
}

function isDisallowedRerankHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').split('%')[0]?.replace(/\.+$/u, '') ?? ''
  if (bare.length === 0) return true
  if (
    bare === 'localhost'
    || bare.endsWith('.localhost')
    || bare.endsWith('.local')
    || bare.endsWith('.internal')
  ) {
    return true
  }
  const ipKind = isIP(bare)
  if (ipKind === 4) {
    const parts = bare.split('.').map(Number)
    return parts.length !== 4 || isPrivateIpv4Octets(parts[0] ?? 0, parts[1] ?? 0)
  }
  if (ipKind === 6) return true
  return false
}

function validateBailianRerankEndpoint(rawEndpoint: string): string | undefined {
  const trimmed = rawEndpoint.trim()
  if (trimmed.length === 0 || /[\\\u0000-\u001f\u007f]/u.test(trimmed)) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || parsed.pathname.includes('..')
    || isDisallowedRerankHost(parsed.hostname)
    || !OFFICIAL_BAILIAN_HOST_PATTERN.test(parsed.hostname.toLowerCase())
  ) {
    return undefined
  }
  return parsed.href
}

export { computeRecordRevisionHash }

/** 后台模型索引与按需精排调用的结构化诊断状态。 */
export type ModelRerankDiagnosticReason =
  | 'ok'
  | 'skipped-budget'
  | 'config-mismatch'
  | 'timeout'
  | 'aborted'
  | 'error'
  | 'unavailable'
  | 'not-applicable'

const MODEL_INDEX_SYSTEM_PROMPT = [
  '你是离线记忆索引构建器。请为下面每条长期记忆生成中英文同义检索别名（aliases）、领域标签（tags）和不超过 40 字的检索摘要（summary）。',
  '严格要求：只输出合法 JSON 数组，不要输出解释文字。格式：[{"id":"原ID","summary":"简短摘要","aliases":["中英文同义表达或口语触发词"],"tags":["主题标签"]}]。',
  '严禁捏造原文不存在的新事实或保留任何敏感凭据。',
].join('\n')

const LISTWISE_RERANK_SYSTEM_PROMPT = [
  '你是长期记忆语义精排器。请根据用户查询与给定数量上限，从候选记忆中选出最相关的条目，按相关性从高到低排序。',
  '严格要求：只输出编号组成的合法 JSON 数组（例如 [3, 1, 5]），不要输出任何解释或编造编号。',
].join('\n')

function runBoundedEphemeralText(params: {
  readonly ctx: Context
  readonly agent: Agent
  readonly system: string
  readonly prompt: string
  readonly purpose: MemoryBackgroundCallPurpose
  readonly maxOutputTokens: number
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly allowDuringActiveTurn?: boolean
  readonly onBeforeFallback?: () => boolean
  readonly onDispatched?: () => void
  readonly budgetEstimatedTokens?: number
  readonly budgetCreditId?: string
}): Promise<BoundedEphemeralLlmResult> {
  return runBoundedEphemeralLlmCall({
    ...params,
    maxResponseChars: 3072,
    overflowBehavior: 'truncate',
    allowPrimaryFallback: false,
  })
}

function sanitizeTokenList(items: unknown, maxItems = 8, maxLen = 36): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    if (typeof raw !== 'string') continue
    const clean = raw.replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, maxLen)
    if (clean.length < 2) continue
    try {
      refuseSecrets(clean)
    } catch {
      continue
    }
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= maxItems) break
  }
  return out
}

/** 后台模型索引构建失败后的指数退避重试状态。 */
export interface ModelIndexRetryState {
  readonly revisionHash: string
  readonly attempts: number
  readonly nextRetryAt: number
}

/**
 * 写入/巩固后后台异步调用对话模型为尚未索引的活跃记忆生成双语同义词别名、标签与压缩摘要，
 * 写回 `model_index` 后立即提升 `pre-step` 本地 BM25 + 2-hop PPR 召回精度（零在线额外延迟）。
 * @param options - 上下文、代理、记忆存储、视图、中止信号及批大小/退避映射配置。
 * @returns 本次成功补充并写入 `model_index` 的记忆卡片计数。
 */
export async function enrichMemoryCardsWithModel(options: {
  readonly ctx: Context
  readonly agent: Agent
  readonly store: MemoryStore
  readonly view: MemoryView
  readonly signal: AbortSignal
  readonly maxBatch?: number
  readonly failedAttempts?: Map<string, ModelIndexRetryState>
}): Promise<{ readonly enriched: number }> {
  const { ctx, agent, store, view, signal, failedAttempts } = options
  if (signal.aborted) return { enriched: 0 }
  const maxBatch = Math.max(1, Math.min(12, options.maxBatch ?? 10))
  const existingIndex = store.getRuntimeDb().loadModelIndexMap()
  const nowMs = Date.now()
  const candidates = store.listApproved(view)
    .filter((row) => {
      if (row.mastery === 'mastered' || row.mastery === 'resolved') return false
      const rev = computeRecordRevisionHash(row)
      const indexed = existingIndex.get(row.id)
      if (indexed !== undefined && indexed.revisionHash === rev && indexed.enrichedBy === 'llm') return false
      const failed = failedAttempts?.get(row.id)
      if (failed !== undefined && failed.revisionHash === rev && (failed.attempts >= 2 || nowMs < failed.nextRetryAt)) {
        return false
      }
      return true
    })
    .slice(0, maxBatch)
  if (candidates.length === 0) return { enriched: 0 }

  const lines = candidates.map((row, idx) =>
    `[${String(idx + 1)}] id=${row.id} domain=${row.domain ?? 'daily'} kind=${row.kind ?? row.category} text=${row.text.replaceAll(/\s+/gu, ' ').slice(0, 180)}`,
  )
  const userPrompt = lines.join('\n')

  const recordFailures = (succeededIds: ReadonlySet<string>) => {
    if (failedAttempts === undefined || signal.aborted) return
    const ts = Date.now()
    for (const row of candidates) {
      if (succeededIds.has(row.id)) {
        failedAttempts.delete(row.id)
        continue
      }
      const rev = computeRecordRevisionHash(row)
      const prev = failedAttempts.get(row.id)
      const nextAttempts = prev !== undefined && prev.revisionHash === rev ? prev.attempts + 1 : 1
      failedAttempts.set(row.id, {
        revisionHash: rev,
        attempts: nextAttempts,
        nextRetryAt: ts + 60_000 * Math.pow(2, nextAttempts - 1),
      })
    }
    evictMapHead(failedAttempts, 256)
  }

  const storeDirectory = dirname(store.getRuntimeDb().getDbPath())
  const estimatedCost =
    estimateMemoryTokenCount(MODEL_INDEX_SYSTEM_PROMPT)
    + estimateMemoryTokenCount(userPrompt)
    + 768
  const indexCreditId = `mem-idx:${randomUUID()}`
  const budgetReservation = reserveBackgroundExtraCall({
    ctx,
    store,
    storeDirectory,
    estimatedCost,
    creditId: indexCreditId,
  })
  if (!budgetReservation.allowed) return { enriched: 0 }
  const dispatchState = { dispatched: false }
  let outcome: BoundedEphemeralLlmResult
  try {
    outcome = await runBoundedEphemeralText({
      ctx,
      agent,
      system: MODEL_INDEX_SYSTEM_PROMPT,
      prompt: userPrompt,
      purpose: 'index',
      maxOutputTokens: 768,
      timeoutMs: 15_000,
      signal,
      budgetEstimatedTokens: estimatedCost,
      budgetCreditId: indexCreditId,
      onDispatched: () => { dispatchState.dispatched = true },
      onBeforeFallback: () => reserveBackgroundExtraCall({
        ctx,
        store,
        storeDirectory,
        window: budgetReservation.window,
        estimatedCost,
        creditId: indexCreditId,
      }).allowed,
    })
  } finally {
    if (!dispatchState.dispatched && !budgetReservation.deduplicated) {
      refundBackgroundExtraCall({
        ctx,
        store,
        storeDirectory,
        window: budgetReservation.window,
        amount: estimatedCost,
        creditId: `${indexCreditId}:refund`,
      })
    }
  }
  if (outcome.status !== 'ok') {
    if (outcome.status !== 'aborted') recordFailures(new Set())
    return { enriched: 0 }
  }
  const parsed = extractJsonArrayFromText(outcome.text)
  if (parsed === undefined) {
    recordFailures(new Set())
    return { enriched: 0 }
  }

  const byId = new Map<string, MemoryRecord>(candidates.map(row => [row.id, row]))
  const nowIso = new Date().toISOString()
  const entries: MemoryIndexEntry[] = []
  const succeededIds = new Set<string>()
  for (const item of parsed) {
    if (!isPlainRecord(item)) continue
    const rawId = typeof item['id'] === 'string' ? item['id'].trim() : ''
    const row = byId.get(rawId)
    if (row === undefined) continue
    const aliases = sanitizeTokenList(item['aliases'], 8, 40)
    const tags = sanitizeTokenList(item['tags'], 8, 28)
    let summary = typeof item['summary'] === 'string'
      ? item['summary'].replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 80)
      : ''
    if (summary.length > 0) {
      try {
        refuseSecrets(summary)
      } catch {
        summary = ''
      }
    }
    if (aliases.length === 0 && tags.length === 0 && summary.length === 0) continue
    succeededIds.add(row.id)
    entries.push({
      id: row.id,
      revisionHash: computeRecordRevisionHash(row),
      domain: row.domain ?? 'daily',
      kind: row.kind ?? 'profile',
      tags,
      aliases,
      enrichedBy: 'llm',
      updatedAt: nowIso,
      ...pickDefined({
        topic: row.topic,
        summary: summary.length > 0 ? summary : undefined,
      }),
    })
  }
  if (entries.length > 0) {
    store.applyModelIndexEntries(entries)
  }
  recordFailures(succeededIds)
  return { enriched: entries.length }
}

/**
 * 按需工具召回精排（仅用于 `avenlo_memory_search`，绝不阻塞 `pre-step`）：
 * - 当且仅当用户显式选择 `embeddingMode: 'bailian'`、全部候选均已授权且持有百炼 Key 时启用百炼精排
 *   （模型缺省为 `'gte-rerank-v2'`，可由 `rerankModel` 覆盖；自定义 `rerankEndpoint` 须通过官方 DashScope HTTPS 防 SSRF 校验）；
 * - 对其他所有厂商默认走同族 `AuxiliaryModel` 有界 Listwise 语义精排（严格 2.5s 超时平滑回退原序，绝不静默跨厂商或回退主模型）。
 * @param options - 查询词、候选记录、数量上限、召回/嵌入策略、可选云端精排模型、预算账本与密钥读取配置。
 * @returns 截断至 `limit` 的精排结果列表、命中通道标识与可选结构化诊断原因。
 */
export async function rerankRecallCandidates(options: {
  readonly ctx: Context
  readonly agent?: Agent
  readonly query: string
  readonly records: readonly MemoryRecord[]
  readonly limit: number
  readonly recallStrategy: MemoryRecallStrategy
  readonly embeddingMode: MemoryEmbeddingMode
  readonly rerankModel?: string
  readonly rerankEndpoint?: string
  readonly bailianRegion?: MemoryBailianRegion
  readonly readBailianKey?: () => Promise<string | undefined>
  readonly isScopeAuthorized?: (scope: MemoryScope) => boolean
  readonly signal: AbortSignal
  readonly storeDirectory?: string
  readonly store?: object
  readonly budgetLedger?: BudgetLedger
  readonly budgetWindow?: string
  readonly creditId?: string
}): Promise<{
  readonly records: MemoryRecord[]
  readonly rerankedBy: 'bailian-rerank' | 'llm-listwise' | 'none'
  readonly diagnosticReason?: ModelRerankDiagnosticReason
}> {
  const {
    ctx, agent, query, records, limit, recallStrategy, embeddingMode,
    rerankModel, rerankEndpoint, bailianRegion, readBailianKey, isScopeAuthorized, signal,
  } = options
  if (signal.aborted) {
    return { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: 'aborted' }
  }
  if (records.length <= 1 || recallStrategy === 'lexical') {
    return { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: 'not-applicable' }
  }
  const configuredRerankModel = typeof rerankModel === 'string' && rerankModel.trim().length > 0
    ? rerankModel.trim()
    : undefined
  const pool = records.slice(0, 16)
  let attemptSeq = 0
  const reserveAttempt = (
    attemptTag: string,
    estimatedCost: number,
  ): { readonly creditId: string; readonly reservation: BudgetReserveResult } => {
    attemptSeq += 1
    const attemptCreditId = options.creditId === undefined
      ? `mem-rr:${attemptTag}:${randomUUID()}`
      : `${options.creditId}:${attemptTag}:${String(attemptSeq)}`
    const reservation = reserveBackgroundExtraCall({
      ctx,
      estimatedCost,
      ...pickDefined({
        ledger: options.budgetLedger,
        storeDirectory: options.storeDirectory,
        store: options.store,
        window: options.budgetWindow,
        creditId: attemptCreditId,
      }),
    })
    return { creditId: attemptCreditId, reservation }
  }
  let lastDiagnostic: ModelRerankDiagnosticReason = recallStrategy === 'model-first' && agent === undefined
    ? 'unavailable'
    : 'not-applicable'

  // 路径 1：当且仅当用户显式选择百炼嵌入模式、全部候选均已授权且持有百炼 Key 时启用百炼云端精排；
  // 其他所有厂商（DeepSeek/OpenAI/Anthropic/Gemini/Ollama/lexical/local/remote）绝不触发百炼精排。
  if (
    embeddingMode === 'bailian'
    && readBailianKey !== undefined
    && isScopeAuthorized !== undefined
    && pool.every(row => isScopeAuthorized(row.scope))
  ) {
    const cloudOutcome = await tryBailianRerank({
      ctx,
      query,
      pool,
      records,
      limit,
      rerankModel: configuredRerankModel ?? DEFAULT_BAILIAN_RERANK_MODEL,
      rerankEndpoint,
      bailianRegion,
      readBailianKey,
      reserveAttempt: (attemptTag, estimatedCost) => reserveAttempt(attemptTag, estimatedCost).reservation.allowed,
      signal,
    })
    if (cloudOutcome.result !== undefined) return cloudOutcome.result
    lastDiagnostic = cloudOutcome.diagnostic
  }

  // 路径 2：默认同族 AuxiliaryModel 有界 Listwise 语义精排（严格 2.5s 超时回退，禁止静默回退主模型）
  if (recallStrategy === 'model-first' && agent !== undefined) {
    const compactList = pool.map((row, idx) =>
      `[${String(idx + 1)}] (${row.domain ?? 'daily'}/${row.kind ?? row.category}) ${row.text.replaceAll(/\s+/gu, ' ').slice(0, 100)}`,
    )
    const userPrompt = [
      `用户查询：${query.slice(0, 240)}`,
      `最多选出：${String(limit)} 条`,
      ...compactList,
    ].join('\n')
    const listwiseCost =
      estimateMemoryTokenCount(LISTWISE_RERANK_SYSTEM_PROMPT)
      + estimateMemoryTokenCount(userPrompt)
      + 120
    const { creditId: listwiseCreditId, reservation: listwiseReservation } = reserveAttempt('listwise', listwiseCost)
    if (!listwiseReservation.allowed) {
      return { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: 'skipped-budget' }
    }
    const dispatchState = { dispatched: false }
    let outcome: BoundedEphemeralLlmResult
    try {
      outcome = await runBoundedEphemeralText({
        ctx,
        agent,
        system: LISTWISE_RERANK_SYSTEM_PROMPT,
        prompt: userPrompt,
        purpose: 'rerank',
        maxOutputTokens: 120,
        timeoutMs: 2_500,
        signal,
        allowDuringActiveTurn: true,
        budgetEstimatedTokens: listwiseCost,
        budgetCreditId: listwiseCreditId,
        onDispatched: () => { dispatchState.dispatched = true },
        onBeforeFallback: () => reserveBackgroundExtraCall({
          ctx,
          estimatedCost: listwiseCost,
          window: listwiseReservation.window,
          creditId: listwiseCreditId,
          ...pickDefined({
            ledger: options.budgetLedger,
            storeDirectory: options.storeDirectory,
            store: options.store,
          }),
        }).allowed,
      })
    } finally {
      if (!dispatchState.dispatched && !listwiseReservation.deduplicated) {
        refundBackgroundExtraCall({
          ctx,
          window: listwiseReservation.window,
          amount: listwiseCost,
          creditId: `${listwiseCreditId}:refund`,
          ...pickDefined({
            ledger: options.budgetLedger,
            storeDirectory: options.storeDirectory,
            store: options.store,
          }),
        })
      }
    }
    if (outcome.status !== 'ok') {
      lastDiagnostic = outcome.status
      if (outcome.status === 'skipped-budget') {
        return { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: 'skipped-budget' }
      }
    } else {
      const parsed = extractJsonArrayFromText(outcome.text)
      if (parsed !== undefined && parsed.length > 0) {
        const ordered: MemoryRecord[] = []
        const seen = new Set<number>()
        for (const item of parsed) {
          const num = typeof item === 'number' ? item : typeof item === 'string' ? Number.parseInt(item, 10) : NaN
          const idx = num - 1
          if (Number.isInteger(idx) && idx >= 0 && idx < pool.length && !seen.has(idx)) {
            seen.add(idx)
            const rec = pool[idx]
            if (rec !== undefined) ordered.push(rec)
          }
        }
        if (ordered.length > 0) {
          for (const [idx, rec] of pool.entries()) {
            if (ordered.length >= limit) break
            if (!seen.has(idx)) ordered.push(rec)
          }
          return { records: ordered.slice(0, limit), rerankedBy: 'llm-listwise', diagnosticReason: 'ok' }
        }
      }
      lastDiagnostic = 'error'
    }
  }

  return { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: lastDiagnostic }
}

async function tryBailianRerank(params: {
  readonly ctx: Context
  readonly query: string
  readonly pool: readonly MemoryRecord[]
  readonly records: readonly MemoryRecord[]
  readonly limit: number
  readonly rerankModel: string
  readonly rerankEndpoint?: string | undefined
  readonly bailianRegion?: MemoryBailianRegion | undefined
  readonly readBailianKey: () => Promise<string | undefined>
  readonly reserveAttempt: (attemptTag: string, estimatedCost: number) => boolean
  readonly signal: AbortSignal
}): Promise<{
  readonly result?: {
    readonly records: MemoryRecord[]
    readonly rerankedBy: 'bailian-rerank' | 'none'
    readonly diagnosticReason: ModelRerankDiagnosticReason
  }
  readonly diagnostic: ModelRerankDiagnosticReason
}> {
  const { ctx, query, pool, records, limit, rerankModel, rerankEndpoint, bailianRegion, readBailianKey, reserveAttempt, signal } = params
  const timeout = AbortSignal.timeout(2_500)
  try {
    const apiKey = await readBailianKey()
    if (!apiKey) return { diagnostic: 'unavailable' }
    if (signal.aborted) return { diagnostic: 'aborted' }
    const rerankUrl = rerankEndpoint !== undefined && rerankEndpoint.trim().length > 0
      ? validateBailianRerankEndpoint(rerankEndpoint)
      : (bailianRegion === 'singapore' ? BAILIAN_SINGAPORE_RERANK_URL : BAILIAN_BEIJING_RERANK_URL)
    if (rerankUrl === undefined) {
      logContextDebug(ctx, 'avenlo-memory: rejected unsafe or non-official bailian rerankEndpoint', undefined)
      return { diagnostic: 'error' }
    }
    const bailianCost = Math.max(
      128,
      estimateMemoryTokenCount(query.slice(0, 400))
        + pool.reduce((sum, row) => sum + estimateMemoryTokenCount(row.text.slice(0, 400)), 0),
    )
    if (!reserveAttempt('bailian', bailianCost)) {
      return {
        diagnostic: 'skipped-budget',
        result: { records: records.slice(0, limit), rerankedBy: 'none', diagnosticReason: 'skipped-budget' },
      }
    }
    const response = await fetch(rerankUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: rerankModel,
        input: {
          query: query.slice(0, 400),
          documents: pool.map(row => row.text.slice(0, 400)),
        },
        parameters: {
          return_documents: false,
          top_n: Math.min(limit, pool.length),
        },
      }),
      signal: AbortSignal.any([signal, timeout]),
    })
    if (!response.ok) {
      void response.body?.cancel().catch((error: unknown) => {
        if (signal.aborted || timeout.aborted || isAbortError(error)) return
        console.warn('[avenlo-memory] bailian rerank response body cancel failed:', error instanceof Error ? error.message : String(error))
      })
      return { diagnostic: 'error' }
    }
    const body: unknown = await response.json()
    const output = isPlainRecord(body) && isPlainRecord(body['output']) ? body['output'] : undefined
    const results: readonly unknown[] | undefined = Array.isArray(output?.['results'])
      ? output['results']
      : undefined
    if (results !== undefined && results.length > 0) {
      const ordered: MemoryRecord[] = []
      const seen = new Set<number>()
      for (const item of results) {
        if (!isPlainRecord(item)) continue
        const idx = item['index']
        if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < pool.length && !seen.has(idx)) {
          seen.add(idx)
          const rec = pool[idx]
          if (rec !== undefined) ordered.push(rec)
        }
      }
      if (ordered.length > 0) {
        for (const [idx, rec] of pool.entries()) {
          if (ordered.length >= limit) break
          if (!seen.has(idx)) ordered.push(rec)
        }
        return {
          diagnostic: 'ok',
          result: { records: ordered.slice(0, limit), rerankedBy: 'bailian-rerank', diagnosticReason: 'ok' },
        }
      }
    }
    return { diagnostic: 'error' }
  } catch (error: unknown) {
    signal.throwIfAborted()
    logContextDebug(ctx, 'avenlo-memory: bailian rerank failed: %s', error)
    return { diagnostic: timeout.aborted || isAbortError(error) ? 'timeout' : 'error' }
  }
}
