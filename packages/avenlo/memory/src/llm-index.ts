/**
 * Model-First 索引与按需语义精排（DeepSeek-Only 零外置 Embedding 也能高精度跨语种/同义召回）：
 * - 写入/巩固后后台异步生成双语同义词别名、标签与压缩摘要，写回 `model_index` 加速 `pre-step` 零在线耗时召回；
 * - 按需工具检索（`avenlo_memory_search`）支持百炼 Cross-Encoder Rerank 与 DeepSeek Listwise 语义精排（严格 2.5s 超时回退，绝不阻塞 `pre-step`）。
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { refuseSecrets } from './evolution.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryEmbeddingMode, MemoryIndexEntry, MemoryRecallStrategy, MemoryRecord, MemoryScope, MemoryView } from './types.ts'

const BAILIAN_RERANK_URL = 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank'

/**
 * 计算单条活跃记忆的索引版本哈希（与 `runtime-db.ts` 保持一致）。
 * @param record - 用于生成内容与元信息修订摘要的记忆记录片段。
 * @returns 确定性十六进制修订哈希字符串。
 */
export function computeRecordRevisionHash(
  record: Pick<MemoryRecord, 'text' | 'domain' | 'kind' | 'topic' | 'tags' | 'globs' | 'mastery'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      text: record.text,
      domain: record.domain ?? null,
      kind: record.kind ?? null,
      topic: record.topic ?? null,
      tags: record.tags ?? [],
      globs: record.globs ?? [],
      mastery: record.mastery ?? 'active',
    }), 'utf8')
    .digest('hex')
    .slice(0, 24)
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

function extractJsonArray(rawText: string): unknown[] | undefined {
  const trimmed = rawText.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

async function runBoundedEphemeralText(
  ctx: Context,
  agent: Agent,
  prompt: string,
  maxOutputTokens: number,
  timeoutMs: number,
  signal: AbortSignal,
  allowDuringActiveTurn = false,
): Promise<string | undefined> {
  if (signal.aborted) return undefined
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = AbortSignal.any([signal, timeout])
  const isAborted = (s: AbortSignal): boolean => s.aborted
  try {
    if (typeof agent.tryGenerateEphemeral === 'function') {
      const res = await agent.tryGenerateEphemeral({
        prompt,
        includeSystemContext: false,
        maxOutputTokens,
        preferLowReasoning: true,
        signal: combined,
      })
      if (res.kind === 'text' && res.text.trim().length > 0) {
        return res.text.trim()
      }
    }
  } catch {
    if (isAborted(signal)) throw signal.reason
  }
  const llm = ctx.get('llm')
  const provider = agent.options.provider
  const model = agent.options.model
  const agentStatus = (agent as { readonly status?: string }).status
  // 后台离线索引必须让路活跃对话（仅 idle 运行）；但工具内联精排运行在当前回合的 `exec.signal` 下，
  // 此时 `agent.status === 'running'` 是常态，允许执行有界短超时直连流。
  if (
    llm === undefined
    || provider === undefined
    || model === undefined
    || isAborted(combined)
    || (!allowDuringActiveTurn && agentStatus !== undefined && agentStatus !== 'idle')
  ) {
    return undefined
  }
  try {
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })]
    const stream = typeof llm.prepareCall === 'function'
      ? (await llm.prepareCall({ provider, model, maxTokens: maxOutputTokens }, combined)).stream({
        provider,
        model,
        sessionId: agent.session.id,
        system: '',
        maxTokens: maxOutputTokens,
        messages,
        signal: combined,
      })
      : llm.stream({
        provider,
        model,
        sessionId: agent.session.id,
        system: '',
        maxTokens: maxOutputTokens,
        messages,
        signal: combined,
      })
    let text = ''
    for await (const chunk of stream) {
      if (isAborted(combined)) break
      if (chunk.type === 'text-delta') {
        text += chunk.text
        if (text.length > 3072) break
      }
    }
    return text.trim() || undefined
  } catch {
    return undefined
  }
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
  const prompt = [
    '你是离线记忆索引构建器。请为下面每条长期记忆生成中英文同义检索别名（aliases）、领域标签（tags）和不超过 40 字的检索摘要（summary）。',
    '严格要求：只输出合法 JSON 数组，不要输出解释文字。格式：[{"id":"原ID","summary":"简短摘要","aliases":["中英文同义表达或口语触发词"],"tags":["主题标签"]}]。',
    '严禁捏造原文不存在的新事实或保留任何敏感凭据。',
    '',
    ...lines,
  ].join('\n')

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
    if (failedAttempts.size > 256) {
      const oldestKey = failedAttempts.keys().next().value
      if (oldestKey !== undefined) failedAttempts.delete(oldestKey)
    }
  }

  const signalAborted = (): boolean => signal.aborted
  const raw = await runBoundedEphemeralText(ctx, agent, prompt, 768, 15_000, signal)
  if (signalAborted()) return { enriched: 0 }
  if (raw === undefined) {
    recordFailures(new Set())
    return { enriched: 0 }
  }
  const parsed = extractJsonArray(raw)
  if (parsed === undefined) {
    recordFailures(new Set())
    return { enriched: 0 }
  }

  const byId = new Map(candidates.map(row => [row.id, row]))
  const nowIso = new Date().toISOString()
  const entries: MemoryIndexEntry[] = []
  const succeededIds = new Set<string>()
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const rawId = typeof rec['id'] === 'string' ? rec['id'].trim() : ''
    const row = byId.get(rawId as MemoryRecord['id'])
    if (row === undefined) continue
    const aliases = sanitizeTokenList(rec['aliases'], 8, 40)
    const tags = sanitizeTokenList(rec['tags'], 8, 28)
    let summary = typeof rec['summary'] === 'string'
      ? rec['summary'].replaceAll(/<\/?[\w:-]+>/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 80)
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
      ...(row.topic === undefined ? {} : { topic: row.topic }),
      tags,
      aliases,
      ...(summary.length > 0 ? { summary } : {}),
      enrichedBy: 'llm',
      updatedAt: nowIso,
    })
  }
  if (signalAborted()) return { enriched: 0 }
  if (entries.length > 0) {
    store.applyModelIndexEntries(entries)
  }
  recordFailures(succeededIds)
  return { enriched: entries.length }
}

/**
 * 按需工具召回精排（仅用于 `avenlo_memory_search`，绝不阻塞 `pre-step`）：
 * - 百炼云端已授权时优先调用 `gte-rerank-v2` Cross-Encoder 精排（严格遵守记忆三域授权）；
 * - DeepSeek-Only / `model-first` 模式下执行有界 Listwise 语义精排（严格 2.5s 超时平滑回退原序）。
 * @param options - 查询词、候选记录、数量上限、召回/嵌入策略与密钥读取配置。
 * @returns 截断至 `limit` 的精排结果列表及实际命中的精排通道标识。
 */
export async function rerankRecallCandidates(options: {
  readonly ctx: Context
  readonly agent?: Agent
  readonly query: string
  readonly records: readonly MemoryRecord[]
  readonly limit: number
  readonly recallStrategy: MemoryRecallStrategy
  readonly embeddingMode: MemoryEmbeddingMode
  readonly readBailianKey?: () => Promise<string | undefined>
  readonly isScopeAuthorized?: (scope: MemoryScope) => boolean
  readonly signal: AbortSignal
}): Promise<{ readonly records: MemoryRecord[]; readonly rerankedBy: 'bailian-rerank' | 'llm-listwise' | 'none' }> {
  const { ctx, agent, query, records, limit, recallStrategy, embeddingMode, readBailianKey, isScopeAuthorized, signal } = options
  if (records.length <= 1 || recallStrategy === 'lexical' || signal.aborted) {
    return { records: records.slice(0, limit), rerankedBy: 'none' }
  }
  const pool = records.slice(0, 16)

  // 路径 1：百炼 Cross-Encoder 精排（仅当全部候选均获百炼三域外发授权时启用，绝不外泄未授权记忆）
  if (
    embeddingMode === 'bailian'
    && readBailianKey !== undefined
    && isScopeAuthorized !== undefined
    && pool.every(row => isScopeAuthorized(row.scope))
  ) {
    const isAborted = (): boolean => signal.aborted
    try {
      const apiKey = await readBailianKey()
      if (apiKey && !isAborted()) {
        const timeout = AbortSignal.timeout(2_500)
        const response = await fetch(BAILIAN_RERANK_URL, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: 'gte-rerank-v2',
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
        if (response.ok) {
          const body = await response.json() as { output?: { results?: { index?: number; relevance_score?: number }[] } }
          const results = body.output?.results
          if (Array.isArray(results) && results.length > 0) {
            const ordered: MemoryRecord[] = []
            const seen = new Set<number>()
            for (const item of results) {
              const idx = item.index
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
              return { records: ordered.slice(0, limit), rerankedBy: 'bailian-rerank' }
            }
          }
        } else {
          void response.body?.cancel().catch(() => undefined)
        }
      }
    } catch {
      if (isAborted()) throw signal.reason
    }
  }

  // 路径 2：DeepSeek-Only / model-first 有界 Listwise 语义精排（严格 2.5s 超时回退）
  if (recallStrategy === 'model-first' && agent !== undefined) {
    const compactList = pool.map((row, idx) =>
      `[${String(idx + 1)}] (${row.domain ?? 'daily'}/${row.kind ?? row.category}) ${row.text.replaceAll(/\s+/gu, ' ').slice(0, 100)}`,
    )
    const prompt = [
      `用户查询：${query.slice(0, 240)}`,
      `请从以下候选记忆中选出最相关的最多 ${String(limit)} 条，按相关性从高到低排序。`,
      '只输出编号组成的合法 JSON 数组（例如 [3, 1, 5]），不要输出任何解释或编造编号。',
      ...compactList,
    ].join('\n')
    const raw = await runBoundedEphemeralText(ctx, agent, prompt, 120, 2_500, signal, true)
    if (raw !== undefined) {
      const parsed = extractJsonArray(raw)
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
          return { records: ordered.slice(0, limit), rerankedBy: 'llm-listwise' }
        }
      }
    }
  }

  return { records: records.slice(0, limit), rerankedBy: 'none' }
}
