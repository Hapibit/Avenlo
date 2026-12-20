/** Strict batch decision decoder enforcing verbatim quotes, in-batch IDs, intent validation, and slot deduplication. */
import { z } from 'zod'
import { extractJsonArrayFromText, isPlainRecord, pickDefined } from './internal-helpers.ts'

/** 显式记忆演化意图枚举：`change` 为状态变迁，`correct` 为纠错失效。 */
export type EvolutionIntentKind = 'change' | 'correct'

/** 批内允许引用的源片段（序列号、来源标识与真实原文）。 */
export interface BatchSourceEvidence {
  readonly id?: string
  readonly seq?: number
  readonly text: string
}

/** 结构化记忆决策候选输入/解析形态。 */
export interface StrictDecisionCandidate {
  readonly category: 'user_fact' | 'shared_experience'
  readonly text: string
  readonly seqs: readonly number[]
  readonly scope?: 'global' | 'workspace' | 'session'
  readonly topic?: string
  readonly replaces?: string
  readonly merge?: readonly string[]
  readonly quote?: string
  readonly sourceIds?: readonly string[]
  readonly targetIds?: readonly string[]
  readonly subject?: string
  readonly attribute?: string
  readonly condition?: string
  readonly slotKey?: string
  readonly evolutionIntent?: EvolutionIntentKind
}

/** 单条候选被严格解码器拒收的结构化原因记录。 */
export interface RejectedBatchDecision {
  readonly index: number
  readonly reason:
    | 'invalid-schema'
    | 'empty-seqs'
    | 'out-of-batch-seq'
    | 'out-of-batch-source-id'
    | 'source-seq-mismatch'
    | 'out-of-batch-target-id'
    | 'non-verbatim-quote'
    | 'invalid-evolution-intent'
    | 'duplicate-slot-conflict'
  readonly text?: string
  readonly slotKey?: string
  /** 候选条目携带的可解析非负整数消息序号列表（供混批部分失败记账使用）。 */
  readonly seqs?: readonly number[]
}

/** 批内严格决策解码结果。 */
export interface BatchDecisionDecodeResult {
  readonly ok: boolean
  readonly accepted: readonly StrictDecisionCandidate[]
  readonly rejected: readonly RejectedBatchDecision[]
}

const STRICT_ITEM_BASE_SCHEMA = z.object({
  category: z.enum(['user_fact', 'shared_experience']),
  text: z.string().trim().min(2).refine(v => Buffer.byteLength(v, 'utf8') <= 1024),
  seqs: z.array(z.unknown()),
  scope: z.enum(['global', 'workspace', 'session']).optional().catch(undefined),
  topic: z.unknown().optional(),
  replaces: z.unknown().optional(),
  merge: z.unknown().optional(),
  quote: z.unknown().optional(),
  sourceIds: z.unknown().optional(),
  targetIds: z.unknown().optional(),
  subject: z.unknown().optional(),
  attribute: z.unknown().optional(),
  condition: z.unknown().optional(),
  slotKey: z.unknown().optional(),
  evolutionIntent: z.unknown().optional(),
}).loose()

function normalizeWhitespacePreservingContent(value: string): string {
  return value.normalize('NFKC').replaceAll(/\s+/gu, ' ').trim()
}

function normalizeSlotSegment(value: string): string {
  return value.normalize('NFKC').replaceAll(/\s+/gu, ' ').trim().toLowerCase()
}

function readOptionalBoundedString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replaceAll(/[\x00-\x1f\x7f]/gu, '').replaceAll(/\s+/gu, ' ').trim()
  return cleaned.length > 0 && cleaned.length <= maxLen ? cleaned : undefined
}

function readOptionalStringArray(raw: unknown): readonly string[] | undefined | 'invalid' {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return 'invalid'
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') return 'invalid'
    const trimmed = item.trim()
    if (trimmed.length === 0) return 'invalid'
    out.push(trimmed)
  }
  return [...new Set(out)]
}

function extractNumericSeqs(raw: unknown): readonly number[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(
    raw.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0),
  )].sort((a, b) => a - b)
}

function buildSeqBySourceId(sources: readonly BatchSourceEvidence[]): ReadonlyMap<string, number> {
  const seqBySourceId = new Map<string, number>()
  for (const src of sources) {
    if (src.id !== undefined && src.seq !== undefined) {
      seqBySourceId.set(src.id, src.seq)
    }
  }
  return seqBySourceId
}

function hasSourceSeqMismatch(
  sourceIds: readonly string[],
  seqSet: ReadonlySet<number>,
  seqBySourceId: ReadonlyMap<string, number>,
): boolean {
  for (const sid of sourceIds) {
    const linkedSeq = seqBySourceId.get(sid)
    if (linkedSeq !== undefined && !seqSet.has(linkedSeq)) return true
  }
  return false
}

function resolveScopedQuoteTexts(
  sources: readonly BatchSourceEvidence[],
  seqSet: ReadonlySet<number>,
  sourceIds?: readonly string[],
): string[] {
  const sourceIdSet = sourceIds === undefined ? undefined : new Set(sourceIds)
  const texts: string[] = []
  for (const src of sources) {
    if (src.seq === undefined || !seqSet.has(src.seq)) continue
    if (sourceIdSet !== undefined && (src.id === undefined || !sourceIdSet.has(src.id))) continue
    texts.push(src.text)
  }
  return texts
}

/**
 * 严格校验 `quote` 是否为给定源文本列表之一的逐字原文子串（仅允许安全空白折行归一化，禁止意译）。
 * @param quote - 待校验的引用原文片段。
 * @param sourceTexts - 当前批次真实可见源文本数组。
 * @returns 逐字命中时返回 `true`。
 */
export function isVerbatimQuoteInSources(quote: string, sourceTexts: readonly string[]): boolean {
  const trimmed = quote.trim()
  if (trimmed.length < 2) return false
  const normalizedQuote = normalizeWhitespacePreservingContent(trimmed)
  if (normalizedQuote.length < 2) return false
  for (const src of sourceTexts) {
    if (src.includes(quote) || src.includes(trimmed)) return true
    if (normalizeWhitespacePreservingContent(src).includes(normalizedQuote)) return true
  }
  return false
}

/**
 * 计算候选决策在批内的归一化槽位互斥键（`[subject, attribute, condition]` 或显式 `slotKey`）。
 * @param candidate - 结构化候选决策。
 * @returns 归一化槽位键；当候选未提供三元组或槽位标签时返回 `undefined`。
 */
export function computeDecisionSlotKey(candidate: Pick<
  StrictDecisionCandidate,
  'subject' | 'attribute' | 'condition' | 'slotKey'
>): string | undefined {
  if (candidate.subject !== undefined && candidate.attribute !== undefined) {
    const sub = normalizeSlotSegment(candidate.subject)
    const attr = normalizeSlotSegment(candidate.attribute)
    const cond = normalizeSlotSegment(candidate.condition ?? '')
    if (sub.length > 0 && attr.length > 0) return `triple:${sub}::${attr}::${cond}`
  }
  if (candidate.slotKey !== undefined) {
    const normalized = normalizeSlotSegment(candidate.slotKey)
    if (normalized.length > 0) return `slot:${normalized}`
  }
  return undefined
}

/**
 * 校验工具层可选提交的 `quote` / `evidence` 是否严格逐字源自当前会话核验原话。
 * @param options - 工具入参中的 `quote`、`evidence` 及 Host 核验源文本集合。
 * @returns 校验通过返回 `{ ok: true }`，否则返回拒绝原因。
 */
export function validateToolQuotedEvidence(options: {
  readonly quote?: string
  readonly evidence?: string
  readonly verifiedTexts: readonly string[]
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (options.evidence !== undefined) {
    if (options.evidence.trim().length === 0) {
      return { ok: false, reason: 'memory: evidence 不能为空白；若提供 evidence 必须来自真实用户原话。' }
    }
    if (!isVerbatimQuoteInSources(options.evidence, options.verifiedTexts)) {
      return { ok: false, reason: 'memory: 提供的 evidence 不是当前会话真实用户原话的逐字子串，已拒绝写入。' }
    }
  }
  if (options.quote !== undefined) {
    const sourcesToCheck = options.evidence !== undefined
      ? [options.evidence]
      : options.verifiedTexts
    if (!isVerbatimQuoteInSources(options.quote, sourcesToCheck)
      || !isVerbatimQuoteInSources(options.quote, options.verifiedTexts)) {
      return { ok: false, reason: 'memory: 提供的 quote 不是当前会话真实用户原话的逐字子串，已拒绝写入。' }
    }
  }
  return { ok: true }
}

/**
 * 对模型输出 JSON 文本或已预解析数组执行批内严格解码与四重门控过滤：
 * 1) `evolutionIntent` 合法枚举校验；
 * 2) `quote` 仅对照候选 `seqs`（及可选 `sourceIds` 交集）做逐字原话校验；
 * 3) `seqs` / `sourceIds` / `targetIds`（含 `replaces`/`merge`）批内白名单与 `sourceIds↔seqs` 闭包校验；
 * 4) 同批相同 `[subject, attribute, condition]`（或 `slotKey`）重复冲突写入拒绝。
 * @param input - 模型原始文本或待校候选对象列表。
 * @param batchContext - 可选批内允许的源片段、源 ID 白名单、允许序号与目标 ID 白名单。
 * @returns 严格过滤后通过的候选与被拒列表。
 */
export function decodeStrictBatchDecisions(
  input: string | readonly unknown[],
  batchContext: {
    readonly sources?: readonly BatchSourceEvidence[]
    readonly allowedSourceIds?: ReadonlySet<string>
    readonly allowedTargetIds?: ReadonlySet<string>
    readonly allowedSeqs?: ReadonlySet<number>
    readonly maxCandidates?: number
    readonly partialMergeAllowedInDraft?: boolean
  } = {},
): BatchDecisionDecodeResult {
  let rawItems: unknown
  if (typeof input === 'string') {
    rawItems = extractJsonArrayFromText(input)
    if (rawItems === undefined) return { ok: false, accepted: [], rejected: [] }
  } else {
    rawItems = input
  }
  if (!Array.isArray(rawItems)) return { ok: false, accepted: [], rejected: [] }

  const maxCandidates = batchContext.maxCandidates ?? 5
  const sources = batchContext.sources ?? []
  const seqBySourceId = buildSeqBySourceId(sources)

  const preAccepted: { readonly index: number; readonly candidate: StrictDecisionCandidate; readonly slotKey?: string }[] = []
  const rejected: RejectedBatchDecision[] = []
  const slotOccurrences = new Map<string, number>()

  for (const [index, raw] of rawItems.slice(0, maxCandidates).entries()) {
    const parsed = STRICT_ITEM_BASE_SCHEMA.safeParse(raw)
    if (!parsed.success) {
      const fallbackSeqs = isPlainRecord(raw) ? extractNumericSeqs(raw['seqs']) : []
      rejected.push({ index, reason: 'invalid-schema', ...pickDefined({ seqs: fallbackSeqs.length > 0 ? fallbackSeqs : undefined }) })
      continue
    }
    const data = parsed.data
    const seqs = extractNumericSeqs(data.seqs)
    const seqOpt = pickDefined({ seqs: seqs.length > 0 ? seqs : undefined })
    if (data.evolutionIntent !== undefined && data.evolutionIntent !== 'change' && data.evolutionIntent !== 'correct') {
      rejected.push({ index, reason: 'invalid-evolution-intent', text: data.text, ...seqOpt })
      continue
    }
    const evolutionIntent: EvolutionIntentKind | undefined =
      data.evolutionIntent === 'change' || data.evolutionIntent === 'correct' ? data.evolutionIntent : undefined

    if (seqs.length === 0) {
      rejected.push({ index, reason: 'empty-seqs', text: data.text })
      continue
    }
    if (batchContext.allowedSeqs !== undefined && seqs.some(seq => !batchContext.allowedSeqs?.has(seq))) {
      rejected.push({ index, reason: 'out-of-batch-seq', text: data.text, seqs })
      continue
    }

    const sourceIds = readOptionalStringArray(data.sourceIds)
    if (sourceIds === 'invalid' || (sourceIds !== undefined && sourceIds.length === 0)) {
      rejected.push({ index, reason: 'out-of-batch-source-id', text: data.text, seqs })
      continue
    }
    if (
      sourceIds !== undefined
      && batchContext.allowedSourceIds !== undefined
      && sourceIds.some(id => !batchContext.allowedSourceIds?.has(id))
    ) {
      rejected.push({ index, reason: 'out-of-batch-source-id', text: data.text, seqs })
      continue
    }
    const seqSet = new Set(seqs)
    if (sourceIds !== undefined && hasSourceSeqMismatch(sourceIds, seqSet, seqBySourceId)) {
      rejected.push({ index, reason: 'source-seq-mismatch', text: data.text, seqs })
      continue
    }

    const targetIds = readOptionalStringArray(data.targetIds)
    if (targetIds === 'invalid') {
      rejected.push({ index, reason: 'out-of-batch-target-id', text: data.text, seqs })
      continue
    }
    const replaces = typeof data.replaces === 'string' && data.replaces.trim().length > 0 ? data.replaces.trim() : undefined
    let merge: readonly string[] | undefined
    if (replaces === undefined && Array.isArray(data.merge)) {
      const distinctMerge = [...new Set(
        data.merge.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean),
      )]
      if (distinctMerge.length >= 2) merge = distinctMerge
    }
    if (batchContext.allowedTargetIds !== undefined) {
      const explicitStrictTargets = [
        ...(targetIds ?? []),
        ...(replaces === undefined ? [] : [replaces]),
      ]
      const mergeOutOfBatch = merge !== undefined && (
        batchContext.partialMergeAllowedInDraft === true
          ? merge.every(id => !batchContext.allowedTargetIds?.has(id))
          : merge.some(id => !batchContext.allowedTargetIds?.has(id))
      )
      if (explicitStrictTargets.some(id => !batchContext.allowedTargetIds?.has(id)) || mergeOutOfBatch) {
        rejected.push({ index, reason: 'out-of-batch-target-id', text: data.text, seqs })
        continue
      }
    }

    let quote: string | undefined
    if (data.quote !== undefined) {
      if (typeof data.quote !== 'string') {
        rejected.push({ index, reason: 'non-verbatim-quote', text: data.text, seqs })
        continue
      }
      const rawQuote = data.quote.trim()
      if (rawQuote.length < 2) {
        rejected.push({ index, reason: 'non-verbatim-quote', text: data.text, seqs })
        continue
      }
      const textsToVerify = resolveScopedQuoteTexts(sources, seqSet, sourceIds)
      if (textsToVerify.length === 0 || !isVerbatimQuoteInSources(rawQuote, textsToVerify)) {
        rejected.push({ index, reason: 'non-verbatim-quote', text: data.text, seqs })
        continue
      }
      quote = rawQuote
    }

    const topic = readOptionalBoundedString(data.topic, 48)
    const subject = readOptionalBoundedString(data.subject, 96)
    const attribute = readOptionalBoundedString(data.attribute, 96)
    const condition = readOptionalBoundedString(data.condition, 96)
    const explicitSlotKey = readOptionalBoundedString(data.slotKey, 128)
    const candidate: StrictDecisionCandidate = {
      category: data.category,
      text: data.text,
      seqs,
      ...pickDefined({
        scope: data.scope,
        topic,
        replaces,
        merge,
        quote,
        sourceIds,
        targetIds,
        subject,
        attribute,
        condition,
        slotKey: explicitSlotKey,
        evolutionIntent,
      }),
    }
    const slotKey = computeDecisionSlotKey(candidate)
    if (slotKey !== undefined) {
      slotOccurrences.set(slotKey, (slotOccurrences.get(slotKey) ?? 0) + 1)
    }
    preAccepted.push({ index, candidate, ...pickDefined({ slotKey }) })
  }

  const accepted: StrictDecisionCandidate[] = []
  for (const item of preAccepted) {
    if (item.slotKey !== undefined && (slotOccurrences.get(item.slotKey) ?? 0) > 1) {
      rejected.push({
        index: item.index,
        reason: 'duplicate-slot-conflict',
        text: item.candidate.text,
        slotKey: item.slotKey,
        seqs: item.candidate.seqs,
      })
      continue
    }
    accepted.push(item.candidate)
  }

  return { ok: true, accepted, rejected }
}
