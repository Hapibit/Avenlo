/**
 * MemoHarness (`arXiv:2607.14159`) lightweight feedback-driven retrieval knob calibration:
 * keeps model weights frozen and never mutates code; adapts bounded retrieval thresholds
 * (`lexicalNoiseRatio`, `pprMinScore`, `recommendedLimit`, `listwiseTriggerCount`) from
 * local retrieval outcomes persisted in the rebuildable `memory-index.sqlite` meta table.
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-tools'
import type { MemoryDomain, MemoryId } from './types.ts'

/** Maximum negative decay reachable via passive `hit_unadopted` feedback alone. */
export const UNADOPTED_UTILITY_FLOOR = -2.0
/** Hard lower bound on cumulative utility score across all negative feedback signals. */
export const UTILITY_MIN_SCORE = -5.0
/** Hard upper bound on cumulative utility score across all positive feedback signals. */
export const UTILITY_MAX_SCORE = 10.0
/** Non-pinned utility threshold (`<= -2.0`) excluding chronically noisy records from `<core_memory>`. */
export const CORE_MEMORY_CIRCUIT_BREAK_SCORE = -2.0
/** Non-pinned utility threshold (`< -3.0`) excluding chronically polluted records from passive `<recalled_memory>`. */
export const AUTO_RECALL_CIRCUIT_BREAK_SCORE = -3.0

/** Discriminated local retrieval feedback signal observed during memory recall. */
export type RetrievalFeedbackKind =
  | 'hit_helpful'
  | 'hit_unadopted'
  | 'miss_followup_search'
  | 'noise_dismissed'
  | 'correction_after_recall'
  | 'causal_verified_pass'
  | 'causal_regression'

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
  /** Turns closed cleanly with verified tool execution and non-pinned memory adoption. */
  readonly causalVerifiedPasses?: number
  /** Turns attributed to causal regression from repeated tool errors or failed verification streak. */
  readonly causalRegressions?: number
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
      const causalVerifiedPasses = readInt('causalVerifiedPasses')
      const causalRegressions = readInt('causalRegressions')
      return {
        helpful: readInt('helpful'),
        misses: readInt('misses'),
        noise: readInt('noise'),
        corrections: readInt('corrections'),
        ...(unadopted > 0 ? { unadopted } : {}),
        ...(causalVerifiedPasses > 0 ? { causalVerifiedPasses } : {}),
        ...(causalRegressions > 0 ? { causalRegressions } : {}),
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
  let causalVerifiedPasses = currentStats.causalVerifiedPasses ?? 0
  let causalRegressions = currentStats.causalRegressions ?? 0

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
    case 'causal_verified_pass': {
      helpful += 1
      causalVerifiedPasses += 1
      lexicalNoiseRatio = round4(nudgeToward(lexicalNoiseRatio, DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio, 0.015))
      pprMinScore = round4(nudgeToward(pprMinScore, DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore, 0.002))
      if (recommendedLimit < MAX_RECOMMENDED_LIMIT && helpful > noise) {
        recommendedLimit += 1
      }
      break
    }
    case 'causal_regression': {
      noise += 1
      causalRegressions += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.035, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore + 0.005, MIN_PPR_SCORE, MAX_PPR_SCORE))
      if (noise >= helpful + 2) {
        recommendedLimit = Math.max(MIN_RECOMMENDED_LIMIT, recommendedLimit - 1)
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
      ...(causalVerifiedPasses > 0 ? { causalVerifiedPasses } : {}),
      ...(causalRegressions > 0 ? { causalRegressions } : {}),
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

const ADOPTION_CJK_STOPWORDS = new Set([
  '可以', '使用', '应该', '需要', '因为', '所以', '如果', '但是', '这个', '那个',
  '进行', '通过', '没有', '已经', '以及', '或者', '为了', '关于', '自己', '我们',
  '你们', '他们', '它们', '然后', '虽然', '不过', '还是', '就是', '只是', '不是',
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
      if (a !== undefined && b !== undefined) {
        const bigram = `${a}${b}`
        if (!ADOPTION_CJK_STOPWORDS.has(bigram)) tokens.add(bigram)
      }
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

/** Maximum number of `(sessionId, turn)` causal attribution keys retained for idempotency. */
export const MAX_CAUSAL_EVALUATED_TURNS = 1024
const MAX_ACTIVE_CAUSAL_TURNS = 512
const MAX_PENDING_RESULTS_PER_TURN = 256
const MAX_SESSION_STREAK_ENTRIES = 512
const MAX_CALL_TO_TURN_ENTRIES = 2048

/** Recorded execution outcome for one non-memory tool invocation inside a turn. */
export interface CausalToolRecord {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly isVerification: boolean
  readonly settled: boolean
  readonly isError: boolean
}

/** Pure turn-level inputs consumed by {@link evaluateTurnCausalOutcome}. */
export interface TurnCausalInput {
  readonly sessionId: string
  readonly turn: number
  readonly reasonKind: string
  readonly injectedIds: readonly MemoryId[]
  readonly pinnedIds: ReadonlySet<MemoryId>
  readonly adoptedIds: readonly MemoryId[]
  readonly unadoptedIds: readonly MemoryId[]
  readonly toolCalls: readonly CausalToolRecord[]
  readonly failedVerificationStreakBefore: number
}

/** Deterministic causal attribution outcome for one finalized turn. */
export type TurnCausalDecision =
  | {
    readonly kind: 'causal_verified_pass'
    readonly positiveIds: readonly MemoryId[]
    readonly unadoptedIds: readonly MemoryId[]
    readonly nextFailedVerificationStreak: 0
  }
  | {
    readonly kind: 'causal_regression'
    readonly penalizedIds: readonly MemoryId[]
    readonly nextFailedVerificationStreak: number
  }
  | {
    readonly kind: 'fallback_surface'
    readonly helpfulIds: readonly MemoryId[]
    readonly unadoptedIds: readonly MemoryId[]
    readonly nextFailedVerificationStreak: number
  }
  | {
    readonly kind: 'noop'
    readonly nextFailedVerificationStreak: number
  }

function isMemorySelfTool(name: string): boolean {
  return name.startsWith('avenlo_memory_') || name === 'avenlo_recent_note'
}

const NON_VERIFICATION_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'glob',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'delete_file',
  'apply_edits',
  'web_fetch',
  'web_search',
  'search_web',
  'read_url_content',
  'send_message',
])

const VERIFICATION_TOOL_NAME_RE = new RegExp(
  '^(?:test_runner|run_tests?|run_checks?|run_build|build_check|build_project|typecheck|vitest|pytest|jest|oxlint|eslint|tsc|lint'
  + '|verify[-_a-z0-9]*|eval[-_a-z0-9]*|check[-_a-z0-9]*'
  + '|[a-z0-9_-]*_(?:test|tests|check|lint|typecheck|verify|build))$',
  'iu',
)

const VERIFICATION_COMMAND_RE = new RegExp(
  '(?:^|[\\s"\'`;&|(])(?:vitest|pytest|jest|mocha|ava|ctest|oxlint|eslint|tsc|mypy|pyright|ruff|biome)(?=$|[\\s"\'`;&|)-])'
  + '|\\bcargo\\s+(?:test|check|clippy|build)\\b'
  + '|\\bgo\\s+(?:test|vet|build)\\b'
  + '|\\b(?:pnpm|npm|yarn|bun)\\s+(?:--[a-z-]+\\s+)*(?:test|typecheck|lint|build|check)\\b'
  + '|\\b(?:pnpm|npm|yarn|bun)\\s+(?:run|exec)\\s+(?:test|typecheck|lint|build|verify[\\w:-]*|check[\\w:-]*|eval[\\w:-]*|vitest|jest|tsc|oxlint|eslint)\\b'
  + '|(?:^|[\\s"\'`=/\\\\])(?:verify|eval)-[a-z0-9_-]+'
  + '|\\b(?:typecheck|test_runner)\\b'
  + '|\\b(?:make|cmake)\\s+(?:test|check|--build)\\b'
  + '|(?:\\bdotnet|\\bmvn|\\bgradle|\\.\\/gradlew)\\s+(?:test|check|verify|build)\\b'
  + '|\\b(?:python3?|uv\\s+run|poetry\\s+run)\\s+(?:-m\\s+)?(?:pytest|unittest|mypy|ruff)\\b'
  + '|\\bnode\\s+--test\\b',
  'iu',
)

function extractCommandTextFromArgs(rawArgs: string): string {
  const trimmed = rawArgs.trim()
  if (trimmed.length === 0 || !trimmed.startsWith('{')) return rawArgs
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return rawArgs
    const parts: string[] = []
    for (const key of ['command', 'cmd', 'CommandLine', 'script', 'code']) {
      const value: unknown = Reflect.get(parsed, key)
      if (typeof value === 'string' && value.trim().length > 0) parts.push(value)
    }
    const commands: unknown = Reflect.get(parsed, 'commands')
    if (Array.isArray(commands)) {
      for (const entry of commands) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          parts.push(entry)
        } else if (typeof entry === 'object' && entry !== null) {
          const nestedCmd: unknown = Reflect.get(entry, 'command')
          if (typeof nestedCmd === 'string' && nestedCmd.trim().length > 0) parts.push(nestedCmd)
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : rawArgs
  } catch {
    return rawArgs
  }
}

/**
 * Determine whether a tool invocation is an explicit verification/test/build/lint/typecheck
 * action rather than an ordinary file lookup, edit, search, or memory tool call.
 * @param name - Tool name from `tool/call` or `tool/ptc-dispatch`.
 * @param args - Raw JSON argument string or command payload.
 * @returns `true` strictly when the tool or its command executes verification/test/build/lint/typecheck.
 */
export function isVerificationToolCall(name: string, args: string): boolean {
  const cleanName = name.trim()
  if (cleanName.length === 0 || isMemorySelfTool(cleanName)) return false
  const lowerName = cleanName.toLowerCase()
  if (NON_VERIFICATION_TOOL_NAMES.has(lowerName)) return false
  if (VERIFICATION_TOOL_NAME_RE.test(lowerName)) return true
  const commandText = extractCommandTextFromArgs(args)
  return VERIFICATION_COMMAND_RE.test(commandText)
}

/**
 * Pure turn-end causal outcome evaluator derived strictly from non-memory tool calls,
 * verification streaks, and turn completion reason (`completed` vs `error` / `aborted` / `max-tokens`).
 * @param input - Turn inputs including injected/adopted memory IDs, tool call outcomes, and prior streak.
 * @returns Deterministic {@link TurnCausalDecision} and updated `nextFailedVerificationStreak`.
 */
export function evaluateTurnCausalOutcome(input: TurnCausalInput): TurnCausalDecision {
  const nonMemoryCalls = input.toolCalls.filter(call => !isMemorySelfTool(call.name))
  const errorCount = nonMemoryCalls.filter(call => call.isError).length
  const successCount = nonMemoryCalls.filter(call => call.settled && !call.isError).length
  const verificationFailures = nonMemoryCalls.filter(call => call.isVerification && call.isError).length
  const hasVerificationPass = input.reasonKind === 'completed'
    && errorCount === 0
    && nonMemoryCalls.some(call => call.isVerification && call.settled && !call.isError)
  const streakBefore = Math.max(
    0,
    Math.trunc(Number.isFinite(input.failedVerificationStreakBefore) ? input.failedVerificationStreakBefore : 0),
  )

  const nonPinnedInjected = input.injectedIds.filter(id => !input.pinnedIds.has(id))
  const nonPinnedAdopted = input.adoptedIds.filter(id => !input.pinnedIds.has(id))

  if (
    nonPinnedInjected.length > 0
    && (
      errorCount >= 2
      || (verificationFailures > 0 && streakBefore + 1 >= 2)
      || (input.reasonKind === 'error' && errorCount >= 1 && streakBefore + 1 >= 2)
    )
  ) {
    const nextFailedVerificationStreak = (errorCount >= 2 || verificationFailures > 0) ? streakBefore + 1 : 0
    const penalizedIds = nonPinnedAdopted.length > 0 ? nonPinnedAdopted : nonPinnedInjected
    return {
      kind: 'causal_regression',
      penalizedIds,
      nextFailedVerificationStreak,
    }
  }

  if (
    input.reasonKind === 'completed'
    && nonMemoryCalls.length >= 1
    && errorCount === 0
    && successCount >= 1
    && nonPinnedAdopted.length > 0
  ) {
    return {
      kind: 'causal_verified_pass',
      positiveIds: nonPinnedAdopted,
      unadoptedIds: [...input.unadoptedIds],
      nextFailedVerificationStreak: 0,
    }
  }

  const nextFailedVerificationStreak = (errorCount >= 2 || verificationFailures > 0)
    ? streakBefore + 1
    : hasVerificationPass
      ? 0
      : streakBefore

  if (input.reasonKind === 'completed' && input.injectedIds.length > 0) {
    return {
      kind: 'fallback_surface',
      helpfulIds: (errorCount > 0 || verificationFailures > 0) ? [] : [...input.adoptedIds],
      unadoptedIds: [...input.unadoptedIds],
      nextFailedVerificationStreak,
    }
  }

  return {
    kind: 'noop',
    nextFailedVerificationStreak,
  }
}

interface ActiveCausalTurnState {
  readonly sessionId: string
  readonly turn: number
  readonly callsById: Map<string, CausalToolRecord>
  readonly callOrder: string[]
  readonly ptcParentCallIds: Set<string>
  readonly pendingResultsByCallId: Map<string, { readonly isError: boolean }>
}

function serializeToolArgs(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw === undefined) return ''
  try {
    return JSON.stringify(raw)
  } catch {
    return ''
  }
}

function touchLruSet(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > maxEntries) {
    const oldest = set.values().next()
    if (oldest.done) break
    set.delete(oldest.value)
  }
}

function touchLruMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

/**
 * Bounded per-session/per-turn causal outcome accumulator and idempotency guard
 * consuming official `SessionEvent` variants (`turn/start`, `tool/call`, `tool/result`,
 * `tool/ptc-dispatch-start`, `tool/ptc-dispatch`, and `turn/end` via {@link evaluateTurn}).
 */
export class CausalOutcomeTracker {
  private readonly evaluatedTurnKeys = new Set<string>()
  private readonly activeTurns = new Map<string, ActiveCausalTurnState>()
  private readonly activeTurnBySession = new Map<string, number>()
  private readonly streakBySession = new Map<string, number>()
  private readonly callIdToTurn = new Map<string, number>()

  private turnKey(sessionId: string, turn: number): string {
    return `${sessionId}:${turn}`
  }

  private getOrCreateTurnState(sessionId: string, turn: number): ActiveCausalTurnState {
    const key = this.turnKey(sessionId, turn)
    let state = this.activeTurns.get(key)
    if (state === undefined) {
      state = {
        sessionId,
        turn,
        callsById: new Map(),
        callOrder: [],
        ptcParentCallIds: new Set(),
        pendingResultsByCallId: new Map(),
      }
    }
    touchLruMap(this.activeTurns, key, state, MAX_ACTIVE_CAUSAL_TURNS)
    return state
  }

  /**
   * Record one tool invocation start for `(sessionId, turn)`, ignoring memory self-tools.
   * Reconciles any out-of-order `tool/result` buffered for the same `callId`.
   * @param params - Session ID, turn number, call ID, tool name, and raw arguments.
   */
  recordToolCall(params: {
    readonly sessionId: string
    readonly turn: number
    readonly callId: string
    readonly name: string
    readonly arguments: string
  }): void {
    const { sessionId, turn, callId, name, arguments: args } = params
    touchLruMap(this.activeTurnBySession, sessionId, turn, MAX_SESSION_STREAK_ENTRIES)
    touchLruMap(this.callIdToTurn, `${sessionId}:${callId}`, turn, MAX_CALL_TO_TURN_ENTRIES)
    const key = this.turnKey(sessionId, turn)
    if (this.evaluatedTurnKeys.has(key)) return
    if (isMemorySelfTool(name)) {
      this.activeTurns.get(key)?.pendingResultsByCallId.delete(callId)
      return
    }
    const state = this.getOrCreateTurnState(sessionId, turn)
    const pendingResult = state.pendingResultsByCallId.get(callId)
    if (pendingResult !== undefined) {
      state.pendingResultsByCallId.delete(callId)
    }
    const existing = state.callsById.get(callId)
    if (existing === undefined) {
      state.callOrder.push(callId)
      state.callsById.set(callId, {
        callId,
        name,
        arguments: args,
        isVerification: isVerificationToolCall(name, args),
        settled: pendingResult !== undefined,
        isError: pendingResult?.isError ?? false,
      })
    } else {
      state.callsById.set(callId, {
        ...existing,
        name,
        arguments: args,
        isVerification: isVerificationToolCall(name, args),
        settled: existing.settled || pendingResult !== undefined,
        isError: existing.isError || (pendingResult?.isError ?? false),
      })
    }
  }

  /**
   * Settle one tool invocation inside `(sessionId, turn)`, buffering the outcome if
   * `tool/result` arrived before the matching `tool/call`.
   * @param params - Session ID, turn number, matching call ID, and error flag.
   */
  recordToolResult(params: {
    readonly sessionId: string
    readonly turn: number
    readonly callId: string
    readonly isError: boolean
  }): void {
    const { sessionId, turn, callId, isError } = params
    const key = this.turnKey(sessionId, turn)
    if (this.evaluatedTurnKeys.has(key)) return
    const state = this.getOrCreateTurnState(sessionId, turn)
    const existing = state.callsById.get(callId)
    if (existing === undefined) {
      const priorPending = state.pendingResultsByCallId.get(callId)
      touchLruMap(
        state.pendingResultsByCallId,
        callId,
        { isError: (priorPending?.isError ?? false) || isError },
        MAX_PENDING_RESULTS_PER_TURN,
      )
      return
    }
    state.callsById.set(callId, {
      ...existing,
      settled: true,
      isError: existing.isError || isError,
    })
  }

  /**
   * Observe one official `SessionEvent` (`turn/start`, `tool/call`, `tool/result`,
   * `tool/ptc-dispatch-start`, `tool/ptc-dispatch`) to accumulate per-turn tool execution facts.
   * @param sessionId - Session identifier owning `event`.
   * @param event - Official immutable `SessionEvent`.
   */
  observeSessionEvent(sessionId: string, event: SessionEvent): void {
    if (event.type === 'turn/start') {
      const turn = event.data.turn
      touchLruMap(this.activeTurnBySession, sessionId, turn, MAX_SESSION_STREAK_ENTRIES)
      const key = this.turnKey(sessionId, turn)
      if (!this.evaluatedTurnKeys.has(key)) {
        const existingState = this.activeTurns.get(key)
        if (existingState !== undefined) {
          existingState.pendingResultsByCallId.clear()
        } else {
          this.getOrCreateTurnState(sessionId, turn)
        }
      }
      return
    }
    if (event.type === 'tool/call') {
      this.recordToolCall({
        sessionId,
        turn: event.data.turn,
        callId: event.data.callId,
        name: event.data.name,
        arguments: event.data.arguments,
      })
      return
    }
    if (event.type === 'tool/result') {
      this.recordToolResult({
        sessionId,
        turn: event.data.turn,
        callId: event.data.message.toolCallId,
        isError: event.data.message.isError === true || event.data.error !== undefined,
      })
      return
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      const turn = this.callIdToTurn.get(`${sessionId}:${event.data.parentCallId}`)
        ?? this.callIdToTurn.get(`${sessionId}:${event.data.rootCallId}`)
        ?? this.activeTurnBySession.get(sessionId)
      if (turn === undefined) return
      const key = this.turnKey(sessionId, turn)
      if (this.evaluatedTurnKeys.has(key)) return
      const state = this.getOrCreateTurnState(sessionId, turn)
      state.ptcParentCallIds.add(event.data.parentCallId)
      state.ptcParentCallIds.add(event.data.rootCallId)
      this.recordToolCall({
        sessionId,
        turn,
        callId: event.data.subCallId,
        name: event.data.name,
        arguments: serializeToolArgs(event.data.arguments),
      })
      return
    }
    if (event.type === 'tool/ptc-dispatch') {
      const turn = this.callIdToTurn.get(`${sessionId}:${event.data.subCallId}`)
        ?? this.callIdToTurn.get(`${sessionId}:${event.data.parentCallId}`)
        ?? this.callIdToTurn.get(`${sessionId}:${event.data.rootCallId}`)
        ?? this.activeTurnBySession.get(sessionId)
      if (turn === undefined) return
      const key = this.turnKey(sessionId, turn)
      if (this.evaluatedTurnKeys.has(key)) return
      const state = this.getOrCreateTurnState(sessionId, turn)
      state.ptcParentCallIds.add(event.data.parentCallId)
      state.ptcParentCallIds.add(event.data.rootCallId)
      if (!isMemorySelfTool(event.data.name)) {
        if (!state.callsById.has(event.data.subCallId)) {
          this.recordToolCall({
            sessionId,
            turn,
            callId: event.data.subCallId,
            name: event.data.name,
            arguments: serializeToolArgs(event.data.arguments),
          })
        }
        this.recordToolResult({
          sessionId,
          turn,
          callId: event.data.subCallId,
          isError: event.data.isError || event.data.error !== undefined,
        })
      }
    }
  }

  /**
   * Read the accumulated non-memory tool records for `(sessionId, turn)`.
   * Excludes parent `run_code` wrapper calls when nested PTC sub-dispatches were observed.
   * @param sessionId - Session identifier.
   * @param turn - Turn number.
   * @returns Ordered list of {@link CausalToolRecord} items for the turn.
   */
  getToolCalls(sessionId: string, turn: number): readonly CausalToolRecord[] {
    const state = this.activeTurns.get(this.turnKey(sessionId, turn))
    if (state === undefined) return []
    const out: CausalToolRecord[] = []
    for (const callId of state.callOrder) {
      const record = state.callsById.get(callId)
      if (record === undefined) continue
      if (record.name === 'run_code' && state.ptcParentCallIds.has(record.callId)) continue
      out.push(record)
    }
    return out
  }

  /**
   * Return the current consecutive failed-verification streak for `sessionId`.
   * @param sessionId - Session identifier.
   * @returns Non-negative integer streak count.
   */
  getFailedVerificationStreak(sessionId: string): number {
    return this.streakBySession.get(sessionId) ?? 0
  }

  /**
   * Check whether `(sessionId, turn)` has already been finalized for causal attribution.
   * @param sessionId - Session identifier.
   * @param turn - Turn number.
   * @returns `true` if already evaluated.
   */
  hasEvaluatedTurn(sessionId: string, turn: number): boolean {
    return this.evaluatedTurnKeys.has(this.turnKey(sessionId, turn))
  }

  /**
   * Idempotently finalize causal attribution for `(sessionId, turn)` at `turn/end`.
   * Repeated calls for the same `(sessionId, turn)` return `'noop'` without mutating streak.
   * @param params - Turn completion metadata, memory IDs, and pinned set.
   * @returns Deterministic {@link TurnCausalDecision}.
   */
  evaluateTurn(params: {
    readonly sessionId: string
    readonly turn: number
    readonly reasonKind: string
    readonly injectedIds: readonly MemoryId[]
    readonly pinnedIds: ReadonlySet<MemoryId>
    readonly adoptedIds: readonly MemoryId[]
    readonly unadoptedIds: readonly MemoryId[]
  }): TurnCausalDecision {
    const key = this.turnKey(params.sessionId, params.turn)
    const currentStreak = this.getFailedVerificationStreak(params.sessionId)
    if (this.evaluatedTurnKeys.has(key)) {
      touchLruSet(this.evaluatedTurnKeys, key, MAX_CAUSAL_EVALUATED_TURNS)
      this.activeTurns.delete(key)
      return {
        kind: 'noop',
        nextFailedVerificationStreak: currentStreak,
      }
    }
    touchLruSet(this.evaluatedTurnKeys, key, MAX_CAUSAL_EVALUATED_TURNS)
    const toolCalls = this.getToolCalls(params.sessionId, params.turn)
    this.activeTurns.delete(key)
    const decision = evaluateTurnCausalOutcome({
      ...params,
      toolCalls,
      failedVerificationStreakBefore: currentStreak,
    })
    touchLruMap(
      this.streakBySession,
      params.sessionId,
      decision.nextFailedVerificationStreak,
      MAX_SESSION_STREAK_ENTRIES,
    )
    return decision
  }

  /**
   * Release all tracked turn, streak, and call-id state for a disposed session.
   * @param sessionId - Disposed session identifier.
   */
  clearSession(sessionId: string): void {
    const matchesSession = (compositeKey: string): boolean => {
      const sep = compositeKey.lastIndexOf(':')
      return sep > 0 && compositeKey.slice(0, sep) === sessionId
    }
    this.activeTurnBySession.delete(sessionId)
    this.streakBySession.delete(sessionId)
    for (const key of [...this.activeTurns.keys()]) {
      if (matchesSession(key)) this.activeTurns.delete(key)
    }
    for (const key of [...this.evaluatedTurnKeys]) {
      if (matchesSession(key)) this.evaluatedTurnKeys.delete(key)
    }
    for (const key of [...this.callIdToTurn.keys()]) {
      if (matchesSession(key)) this.callIdToTurn.delete(key)
    }
  }

  /** Reset all tracked causal state across all sessions. */
  clear(): void {
    this.evaluatedTurnKeys.clear()
    this.activeTurns.clear()
    this.activeTurnBySession.clear()
    this.streakBySession.clear()
    this.callIdToTurn.clear()
  }
}
