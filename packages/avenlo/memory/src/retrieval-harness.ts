/**
 * MemoHarness (`arXiv:2607.14159`) lightweight feedback-driven retrieval knob calibration:
 * keeps model weights frozen and never mutates code; adapts bounded retrieval thresholds
 * (`lexicalNoiseRatio`, `pprMinScore`, `recommendedLimit`, `listwiseTriggerCount`) from
 * local retrieval outcomes persisted in the rebuildable `memory-index.sqlite` meta table.
 */
import type { MemoryDomain, MemoryId } from './types.ts'

/** Discriminated local retrieval feedback signal observed during memory recall. */
export type RetrievalFeedbackKind =
  | 'hit_helpful'
  | 'hit_unadopted'
  | 'miss_followup_search'
  | 'noise_dismissed'
  | 'correction_after_recall'

/** One bounded retrieval feedback event feeding MemoHarness calibration. */
export interface RetrievalFeedbackEvent {
  readonly kind: RetrievalFeedbackKind
  readonly domain?: MemoryDomain
  readonly recordIds?: readonly MemoryId[]
  readonly at?: string
}

/** Calibrated, strictly bounded retrieval control knobs. */
export interface MemoHarnessKnobs {
  /** Minimum ratio relative to top BM25 score kept before noise pruning (`[0.20, 0.48]`, default `0.30`). */
  readonly lexicalNoiseRatio: number
  /** Minimum 2-hop bipartite PPR score threshold (`[0.02, 0.06]`, default `0.03`). */
  readonly pprMinScore: number
  /** Recommended pre-step top-k recall budget (`[3, 5]`, default `5`). */
  readonly recommendedLimit: number
  /** Minimum candidate pool size before invoking optional Listwise reranking (`[2, 5]`, default `2`). */
  readonly listwiseTriggerCount: number
}

/** Cumulative local feedback counters used for bounded calibration transparency. */
export interface MemoHarnessStats {
  readonly helpful: number
  readonly misses: number
  readonly noise: number
  readonly corrections: number
  /** Recalled items ignored in substantive turns (never inflates positive utility). */
  readonly unadopted?: number
}

/** Serializable MemoHarness state persisted under `meta.memo_harness_state`. */
export interface MemoHarnessState {
  readonly version: 1
  readonly knobs: MemoHarnessKnobs
  readonly stats: MemoHarnessStats
  /** Per-domain independently calibrated retrieval knobs (`project` / `study` / `daily`). */
  readonly domainKnobs?: Readonly<Partial<Record<MemoryDomain, MemoHarnessKnobs>>>
  /** Per-domain cumulative feedback counters. */
  readonly domainStats?: Readonly<Partial<Record<MemoryDomain, MemoHarnessStats>>>
  readonly updatedAt: string
}

/** Default retrieval knobs matching the uncalibrated baseline verbatim. */
export const DEFAULT_MEMO_HARNESS_KNOBS: MemoHarnessKnobs = {
  lexicalNoiseRatio: 0.3,
  pprMinScore: 0.03,
  recommendedLimit: 5,
  listwiseTriggerCount: 2,
}

const MIN_LEXICAL_NOISE_RATIO = 0.2
const MAX_LEXICAL_NOISE_RATIO = 0.48
const MIN_PPR_SCORE = 0.02
const MAX_PPR_SCORE = 0.06
const MIN_RECOMMENDED_LIMIT = 3
const MAX_RECOMMENDED_LIMIT = 5
const MIN_LISTWISE_TRIGGER = 2
const MAX_LISTWISE_TRIGGER = 5

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function nudgeToward(current: number, target: number, step: number): number {
  if (Math.abs(target - current) <= step) return target
  return current < target ? current + step : current - step
}

/**
 * Create a clean default MemoHarness state matching the baseline retrieval thresholds.
 * @param nowIso - Optional ISO timestamp.
 * @returns Initialized MemoHarness state.
 */
export function defaultMemoHarnessState(nowIso = ''): MemoHarnessState {
  return {
    version: 1,
    knobs: { ...DEFAULT_MEMO_HARNESS_KNOBS },
    stats: { helpful: 0, misses: 0, noise: 0, corrections: 0 },
    updatedAt: nowIso,
  }
}

/**
 * Parse and clamp a serialized MemoHarness JSON payload, falling back safely to defaults on corruption.
 * @param rawJson - Optional serialized JSON string from SQLite `meta`.
 * @returns Validated, bounded MemoHarness state.
 */
export function parseMemoHarnessState(rawJson: string | undefined): MemoHarnessState {
  if (rawJson === undefined || rawJson.trim().length === 0) {
    return defaultMemoHarnessState()
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (typeof parsed !== 'object' || parsed === null) return defaultMemoHarnessState()
    const doc = parsed as {
      readonly version?: unknown
      readonly knobs?: unknown
      readonly stats?: unknown
      readonly domainKnobs?: unknown
      readonly domainStats?: unknown
      readonly updatedAt?: unknown
    }
    if (doc.version !== 1) return defaultMemoHarnessState()
    const parseKnobs = (raw: unknown): MemoHarnessKnobs => {
      const obj: Record<string, unknown> = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? raw as Record<string, unknown>
        : {}
      const readNum = (key: string, fallback: number): number => {
        const value = obj[key]
        return typeof value === 'number' && Number.isFinite(value) ? value : fallback
      }
      return {
        lexicalNoiseRatio: round4(clamp(readNum('lexicalNoiseRatio', DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio), MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO)),
        pprMinScore: round4(clamp(readNum('pprMinScore', DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore), MIN_PPR_SCORE, MAX_PPR_SCORE)),
        recommendedLimit: Math.trunc(clamp(readNum('recommendedLimit', DEFAULT_MEMO_HARNESS_KNOBS.recommendedLimit), MIN_RECOMMENDED_LIMIT, MAX_RECOMMENDED_LIMIT)),
        listwiseTriggerCount: Math.trunc(clamp(readNum('listwiseTriggerCount', DEFAULT_MEMO_HARNESS_KNOBS.listwiseTriggerCount), MIN_LISTWISE_TRIGGER, MAX_LISTWISE_TRIGGER)),
      }
    }
    const parseStats = (raw: unknown): MemoHarnessStats => {
      const obj: Record<string, unknown> = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? raw as Record<string, unknown>
        : {}
      const readInt = (key: string): number => {
        const value = obj[key]
        return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
      }
      const unadopted = readInt('unadopted')
      return {
        helpful: readInt('helpful'),
        misses: readInt('misses'),
        noise: readInt('noise'),
        corrections: readInt('corrections'),
        ...(unadopted > 0 ? { unadopted } : {}),
      }
    }
    const VALID_DOMAINS: readonly MemoryDomain[] = ['project', 'study', 'daily']
    let domainKnobs: Partial<Record<MemoryDomain, MemoHarnessKnobs>> | undefined
    if (typeof doc.domainKnobs === 'object' && doc.domainKnobs !== null && !Array.isArray(doc.domainKnobs)) {
      const map = doc.domainKnobs as Record<string, unknown>
      for (const d of VALID_DOMAINS) {
        if (map[d] !== undefined) {
          domainKnobs ??= {}
          domainKnobs[d] = parseKnobs(map[d])
        }
      }
    }
    let domainStats: Partial<Record<MemoryDomain, MemoHarnessStats>> | undefined
    if (typeof doc.domainStats === 'object' && doc.domainStats !== null && !Array.isArray(doc.domainStats)) {
      const map = doc.domainStats as Record<string, unknown>
      for (const d of VALID_DOMAINS) {
        if (map[d] !== undefined) {
          domainStats ??= {}
          domainStats[d] = parseStats(map[d])
        }
      }
    }
    return {
      version: 1,
      knobs: parseKnobs(doc.knobs),
      stats: parseStats(doc.stats),
      ...(domainKnobs === undefined ? {} : { domainKnobs }),
      ...(domainStats === undefined ? {} : { domainStats }),
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : '',
    }
  } catch {
    return defaultMemoHarnessState()
  }
}

function calibratePair(
  currentKnobs: MemoHarnessKnobs,
  currentStats: MemoHarnessStats,
  kind: RetrievalFeedbackKind,
): { readonly knobs: MemoHarnessKnobs; readonly stats: MemoHarnessStats } {
  let { lexicalNoiseRatio, pprMinScore, recommendedLimit, listwiseTriggerCount } = currentKnobs
  let { helpful, misses, noise, corrections } = currentStats
  let unadopted = currentStats.unadopted ?? 0

  switch (kind) {
    case 'miss_followup_search': {
      misses += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio - 0.025, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore - 0.003, MIN_PPR_SCORE, MAX_PPR_SCORE))
      recommendedLimit = Math.min(MAX_RECOMMENDED_LIMIT, recommendedLimit + 1)
      break
    }
    case 'noise_dismissed': {
      noise += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.03, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore + 0.005, MIN_PPR_SCORE, MAX_PPR_SCORE))
      if (noise >= helpful + 3) {
        recommendedLimit = Math.max(MIN_RECOMMENDED_LIMIT, recommendedLimit - 1)
      }
      if (noise >= misses + 3) {
        listwiseTriggerCount = Math.min(MAX_LISTWISE_TRIGGER, listwiseTriggerCount + 1)
      }
      break
    }
    case 'correction_after_recall': {
      corrections += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.02, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore + 0.004, MIN_PPR_SCORE, MAX_PPR_SCORE))
      listwiseTriggerCount = Math.max(MIN_LISTWISE_TRIGGER, listwiseTriggerCount - 1)
      break
    }
    case 'hit_helpful': {
      helpful += 1
      lexicalNoiseRatio = round4(nudgeToward(lexicalNoiseRatio, DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio, 0.01))
      pprMinScore = round4(nudgeToward(pprMinScore, DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore, 0.002))
      if (recommendedLimit < MAX_RECOMMENDED_LIMIT && helpful > noise) {
        recommendedLimit += 1
      }
      break
    }
    case 'hit_unadopted': {
      unadopted += 1
      // Gently tighten noise threshold only when ignored recalls substantially outnumber adoptions.
      if (unadopted >= helpful + 4) {
        lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.015, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      }
      break
    }
  }

  return {
    knobs: { lexicalNoiseRatio, pprMinScore, recommendedLimit, listwiseTriggerCount },
    stats: {
      helpful,
      misses,
      noise,
      corrections,
      ...(unadopted > 0 ? { unadopted } : {}),
    },
  }
}

/**
 * Deterministically update bounded retrieval knobs from one observed local feedback signal,
 * calibrating both global thresholds and per-domain thresholds when `event.domain` is present.
 * @param state - Current MemoHarness state.
 * @param event - Observed local retrieval feedback event.
 * @returns Updated MemoHarness state.
 */
export function applyRetrievalFeedback(
  state: MemoHarnessState,
  event: RetrievalFeedbackEvent,
): MemoHarnessState {
  const nowIso = event.at ?? new Date().toISOString()
  const globalNext = calibratePair(state.knobs, state.stats, event.kind)
  let nextDomainKnobs = state.domainKnobs
  let nextDomainStats = state.domainStats
  if (event.domain !== undefined) {
    const prevDomainKnobs = state.domainKnobs?.[event.domain] ?? DEFAULT_MEMO_HARNESS_KNOBS
    const prevDomainStats = state.domainStats?.[event.domain] ?? { helpful: 0, misses: 0, noise: 0, corrections: 0 }
    const domainNext = calibratePair(prevDomainKnobs, prevDomainStats, event.kind)
    nextDomainKnobs = { ...state.domainKnobs, [event.domain]: domainNext.knobs }
    nextDomainStats = { ...state.domainStats, [event.domain]: domainNext.stats }
  }

  return {
    version: 1,
    knobs: globalNext.knobs,
    stats: globalNext.stats,
    ...(nextDomainKnobs === undefined ? {} : { domainKnobs: nextDomainKnobs }),
    ...(nextDomainStats === undefined ? {} : { domainStats: nextDomainStats }),
    updatedAt: nowIso,
  }
}

const QUERY_DOMAIN_STUDY_RE = /(?:高数|线代|微积分|复习|错题|考点|题型|公式|英语|背诵|学习进度|刷题|考研|期末|论文|课程|知识点)/u
const QUERY_DOMAIN_PROJECT_RE = new RegExp(
  '(?:报错|重构|编译|构建|测试|接口|依赖|仓库|脚本|配置|部署|性能|数据库|调试'
  + '|pnpm|npm|vitest|tsc|git|sql|api|bug|error|typescript|react|flutter)',
  'iu',
)
const QUERY_DOMAIN_DAILY_RE = /(?:喜欢|偏好|习惯|咖啡|饮食|忌口|作息|周末|旅行|生日|称呼|穿搭|电影|音乐|运动|健身|宠物|睡觉|起床|纪念日|生活|日常|过敏)/u

/**
 * Deterministically infer the primary memory domain (`study`, `project`, or `daily`)
 * from a user recall query so per-domain MemoHarness knobs stay isolated across workflows.
 * @param query - Cleaned user query text.
 * @returns Inferred {@link MemoryDomain}, or `undefined` when domain-neutral.
 */
export function inferRecallQueryDomain(query: string): MemoryDomain | undefined {
  if (QUERY_DOMAIN_STUDY_RE.test(query)) return 'study'
  if (QUERY_DOMAIN_PROJECT_RE.test(query)) return 'project'
  if (QUERY_DOMAIN_DAILY_RE.test(query)) return 'daily'
  return undefined
}

/**
 * Resolve effective retrieval knobs for an optional query domain.
 * Uses per-domain calibrated knobs once that domain has at least 3 feedback signals,
 * falling back to global knobs otherwise.
 * @param state - Current MemoHarness state.
 * @param domain - Optional inferred or explicit query domain.
 * @returns Bounded retrieval control knobs.
 */
export function resolveHarnessKnobsForDomain(
  state: MemoHarnessState,
  domain?: MemoryDomain,
): MemoHarnessKnobs {
  if (domain === undefined) return state.knobs
  const dStats = state.domainStats?.[domain]
  const dKnobs = state.domainKnobs?.[domain]
  if (dStats === undefined || dKnobs === undefined) return state.knobs
  const observations = dStats.helpful + dStats.misses + dStats.noise + dStats.corrections + (dStats.unadopted ?? 0)
  return observations >= 3 ? dKnobs : state.knobs
}

/**
 * Compute a Laplace-smoothed Bayesian reliability multiplier (`[0.72, 1.38]`) from
 * cumulative helpful/noise/correction/unadopted outcomes (inspired by MACLA / SkillRL).
 * Neutral prior `(2 / 4 = 0.50)` maps to `1.00`.
 * @param stats - Observed feedback counts for a procedure or domain.
 * @returns Bounded ranking multiplier centered at `1.0`.
 */
export function computeBayesianReliabilityMultiplier(stats: {
  readonly helpful: number
  readonly noise: number
  readonly corrections: number
  readonly unadopted?: number
}): number {
  const helpful = Math.max(0, Number.isFinite(stats.helpful) ? stats.helpful : 0)
  const noise = Math.max(0, Number.isFinite(stats.noise) ? stats.noise : 0)
  const corrections = Math.max(0, Number.isFinite(stats.corrections) ? stats.corrections : 0)
  const unadopted = Math.max(0, Number.isFinite(stats.unadopted ?? 0) ? (stats.unadopted ?? 0) : 0)
  const posterior = (helpful + 2) / (helpful + noise + corrections * 1.5 + unadopted * 0.15 + 4)
  // Neutral prior (posterior = 0.50) maps cleanly to 1.00; bounded onto [0.72, 1.38].
  return round4(clamp(1.0 + (posterior - 0.5) * 0.76, 0.72, 1.38))
}

const ADOPTION_ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'not', 'are', 'was',
  'were', 'use', 'using', 'into', 'when', 'then', 'only', 'user', 'project', 'memory',
])

function extractAdoptionTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9_./-]{3,}/gu)) {
    const word = m[0]
    if (!ADOPTION_ASCII_STOPWORDS.has(word)) tokens.add(word)
  }
  for (const m of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const run = m[0]
    const chars = Array.from(run)
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i]
      const b = chars[i + 1]
      if (a !== undefined && b !== undefined) tokens.add(`${a}${b}`)
    }
  }
  return tokens
}

/**
 * Attribute which recalled memory records were genuinely adopted by the assistant in a
 * completed turn (checking lexical, CJK-bigram, topic, and tag overlap against assistant
 * prose and tool arguments) instead of blindly crediting every recalled item.
 * @param assistantText - Concatenated assistant reply text from the completed turn.
 * @param toolArgTexts - Serialized tool-call argument payloads from the completed turn.
 * @param candidates - Recalled memory records presented during the turn.
 * @returns Partitioned `adoptedIds` and `unadoptedIds`.
 */
export function computeAdoptedMemoryIds(
  assistantText: string,
  toolArgTexts: readonly string[],
  candidates: readonly {
    readonly id: MemoryId
    readonly text: string
    readonly topic?: string
    readonly tags?: readonly string[]
  }[],
): { readonly adoptedIds: readonly MemoryId[]; readonly unadoptedIds: readonly MemoryId[] } {
  const combinedResponse = [assistantText, ...toolArgTexts].join('\n')
  const responseTokens = extractAdoptionTokens(combinedResponse)
  const responseLower = combinedResponse.toLowerCase()
  const adoptedIds: MemoryId[] = []
  const unadoptedIds: MemoryId[] = []
  for (const item of candidates) {
    let adopted = false
    if (item.topic !== undefined) {
      const cleanTopic = item.topic.trim().toLowerCase()
      if (cleanTopic.length >= 2 && responseLower.includes(cleanTopic)) adopted = true
    }
    if (!adopted && item.tags !== undefined) {
      for (const tag of item.tags) {
        const cleanTag = tag.trim().toLowerCase()
        if (cleanTag.length >= 2 && responseLower.includes(cleanTag)) {
          adopted = true
          break
        }
      }
    }
    if (!adopted && responseTokens.size > 0) {
      const recordTokens = extractAdoptionTokens(item.text)
      let overlap = 0
      for (const tok of recordTokens) {
        if (responseTokens.has(tok)) {
          overlap += 1
          if (overlap >= 2) {
            adopted = true
            break
          }
        }
      }
    }
    if (adopted) adoptedIds.push(item.id)
    else unadoptedIds.push(item.id)
  }
  return { adoptedIds, unadoptedIds }
}
