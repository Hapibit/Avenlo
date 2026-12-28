/**
 * Bounded per-session KB retrieval turn-coordination and zero-LLM anti-echo tracker.
 * Lets sibling Host plugins (e.g. `avenlo-memory`) yield pre-recall budget during active KB turns
 * and reject verbatim/lightly-paraphrased KB chunk echoes without cross-session leakage.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/turn-coordination
 */

/** Maximum number of distinct sessions tracked in the LRU coordination table. */
export const MAX_KB_COORDINATED_SESSIONS = 64
/** Maximum number of recent normalized KB excerpts retained per session. */
export const MAX_KB_EXCERPTS_PER_SESSION = 8
/** Maximum UTF-16 code units kept per normalized KB excerpt. */
export const MAX_KB_EXCERPT_CHARS = 1_200
/** Default post-turn retention window (15 minutes) for recent KB excerpts used in anti-echo checks. */
export const DEFAULT_KB_EXCERPT_TTL_MS = 15 * 60 * 1_000

const MIN_SIGNAL_CHARS = 24
const MIN_CONTIGUOUS_SUBSTRING_CHARS = 28
const SUBSTRING_ANCHOR_LEN = Math.floor(MIN_CONTIGUOUS_SUBSTRING_CHARS / 2)
const MIN_TOKEN_OVERLAP_RATIO = 0.55
const MIN_MATCHED_TOKENS = 3
const MAX_CANDIDATE_CHARS = 4_000

const CJK_SCRIPT_CLASS = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]'
const CJK_CHAR_RUN_RE = new RegExp(`${CJK_SCRIPT_CLASS}+`, 'gu')
const ASCII_TOKEN_RE = /[a-z]{2,}|[0-9]+/gu
const CJK_ADJACENT_SPACE_RE = new RegExp(`(?<=${CJK_SCRIPT_CLASS})\\s+|\\s+(?=${CJK_SCRIPT_CLASS})`, 'gu')

const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'you', 'your', 'our', 'can', 'will',
  'all', 'one', 'two', 'use', 'its', 'into', 'than', 'then', 'also', 'only',
  'when', 'where', 'which', 'who', 'what', 'how', 'is', 'in', 'of', 'to',
  'on', 'at', 'by', 'as', 'an', 'be', 'it', 'or', 'we', 'he', 'she', 'they',
  'my', 'do', 'does', 'did', 'if', 'so', 'no', 'up', 'out',
])

/** Read-only service contract provided on Cordis `ctx.avenloKnowledge` for sibling Host plugins. */
export interface KbTurnCoordinationService {
  /**
   * Return whether KB search or read returned evidence in the active turn of a session.
   * @param sessionId - Target session identifier to query.
   * @returns `true` when KB retrieval is active in the current turn of `sessionId`.
   */
  hasActiveKbTurnContext(sessionId: string): boolean
  /**
   * Return whether candidate text reproduces or lightly paraphrases a recent KB excerpt in a session.
   * @param sessionId - Target session identifier whose recent KB excerpt ring is inspected.
   * @param candidateText - Candidate memory or cue text to check for KB echo overlap.
   * @returns `true` when `candidateText` echoes a recent KB excerpt from `sessionId`.
   */
  matchesRecentKbExcerpt(sessionId: string, candidateText: string): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only KB turn-coordination & anti-echo service for sibling Host plugins. */
    avenloKnowledge: KbTurnCoordinationService
  }
}

/** Optional runtime configuration for {@link KbTurnCoordinator}. */
export interface KbTurnCoordinatorOptions {
  readonly maxSessions?: number
  readonly maxExcerptsPerSession?: number
  readonly maxExcerptChars?: number
  readonly ttlMs?: number
  readonly now?: () => number
}

interface StoredKbExcerpt {
  readonly normalized: string
  readonly tokens: ReadonlySet<string>
  readonly recordedAt: number
}

interface SessionKbState {
  activeTurn: boolean
  lastUpdatedAt: number
  excerpts: StoredKbExcerpt[]
}

function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text
  let end = Math.max(0, maxCodeUnits)
  if (end > 0) {
    const lastUnit = text.charCodeAt(end - 1)
    if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1
  }
  return text.slice(0, end)
}

/**
 * Normalize text for deterministic substring and token anti-echo comparison.
 * @param raw - Raw KB excerpt or candidate memory text to normalize.
 * @param maxChars - Maximum UTF-16 code-unit length of the normalized output.
 * @returns NFKC-lowercased, punctuation-collapsed string bounded to `maxChars`.
 */
export function normalizeKbCoordinationText(raw: string, maxChars: number): string {
  const preBounded = sliceUtf16Safe(raw, Math.max(maxChars * 2, MAX_CANDIDATE_CHARS))
  const collapsed = preBounded
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll(/[\r\n\u2028\u2029\p{Cc}\p{Cf}\p{P}\p{S}]+/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .replaceAll(CJK_ADJACENT_SPACE_RE, '')
  return sliceUtf16Safe(collapsed, maxChars)
}

function extractCoordinationTokens(normalized: string): Set<string> {
  const tokens = new Set<string>()
  for (const match of normalized.matchAll(CJK_CHAR_RUN_RE)) {
    const run = match[0]
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2))
  }
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0]
    if (!ENGLISH_STOPWORDS.has(token)) tokens.add(token)
  }
  return tokens
}

function hasSharedContiguousSubstring(candidate: string, excerpt: string, minLength: number): boolean {
  if (candidate.length < minLength || excerpt.length < minLength) return false
  if (candidate.length <= excerpt.length && excerpt.includes(candidate)) return true
  if (excerpt.length < candidate.length && candidate.includes(excerpt)) return true
  // Any contiguous match of length >= 28 must contain at least one 14-char stride-aligned anchor.
  for (let offset = 0; offset + SUBSTRING_ANCHOR_LEN <= candidate.length; offset += SUBSTRING_ANCHOR_LEN) {
    const anchor = candidate.slice(offset, offset + SUBSTRING_ANCHOR_LEN)
    let pos = excerpt.indexOf(anchor, 0)
    while (pos !== -1) {
      let left = 0
      while (offset - left > 0 && pos - left > 0 && candidate.charCodeAt(offset - left - 1) === excerpt.charCodeAt(pos - left - 1)) {
        left += 1
      }
      let right = 0
      while (
        offset + SUBSTRING_ANCHOR_LEN + right < candidate.length
        && pos + SUBSTRING_ANCHOR_LEN + right < excerpt.length
        && candidate.charCodeAt(offset + SUBSTRING_ANCHOR_LEN + right) === excerpt.charCodeAt(pos + SUBSTRING_ANCHOR_LEN + right)
      ) {
        right += 1
      }
      if (left + SUBSTRING_ANCHOR_LEN + right >= minLength) return true
      pos = excerpt.indexOf(anchor, pos + 1)
    }
  }
  return false
}

function hasSufficientTokenOverlap(candidateTokens: ReadonlySet<string>, excerptTokens: ReadonlySet<string>): boolean {
  const minSize = Math.min(candidateTokens.size, excerptTokens.size)
  if (minSize < MIN_MATCHED_TOKENS) return false
  const [smaller, larger] = candidateTokens.size <= excerptTokens.size
    ? [candidateTokens, excerptTokens]
    : [excerptTokens, candidateTokens]
  let shared = 0
  for (const token of smaller) {
    if (larger.has(token)) shared += 1
  }
  return shared >= MIN_MATCHED_TOKENS && shared / minSize >= MIN_TOKEN_OVERLAP_RATIO
}

/** Bounded per-session coordinator tracking active KB retrieval turns and recent KB chunk excerpts. */
export class KbTurnCoordinator implements KbTurnCoordinationService {
  private readonly sessions = new Map<string, SessionKbState>()
  private readonly maxSessions: number
  private readonly maxExcerptsPerSession: number
  private readonly maxExcerptChars: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options?: KbTurnCoordinatorOptions) {
    this.maxSessions = Math.max(1, options?.maxSessions ?? MAX_KB_COORDINATED_SESSIONS)
    this.maxExcerptsPerSession = Math.max(1, options?.maxExcerptsPerSession ?? MAX_KB_EXCERPTS_PER_SESSION)
    this.maxExcerptChars = Math.max(MIN_SIGNAL_CHARS, options?.maxExcerptChars ?? MAX_KB_EXCERPT_CHARS)
    this.ttlMs = Math.max(1, options?.ttlMs ?? DEFAULT_KB_EXCERPT_TTL_MS)
    this.now = options?.now ?? Date.now
  }

  /**
   * Mark `sessionId` active for the current turn and record normalized recent KB excerpts.
   * @param sessionId - Target session identifier whose KB turn state is updated.
   * @param excerpts - Raw text snippets returned by `avenlo_kb_search` or `avenlo_kb_read`.
   */
  recordKbRetrieval(sessionId: string, excerpts: readonly string[]): void {
    const key = sessionId.trim()
    if (key.length === 0) return
    const ts = this.now()
    if (this.sessions.size >= this.maxSessions && !this.sessions.has(key)) this.pruneExpiredSessions(ts)

    const existing = this.sessions.get(key)
    const state: SessionKbState = existing === undefined
      ? { activeTurn: true, lastUpdatedAt: ts, excerpts: [] }
      : { activeTurn: true, lastUpdatedAt: ts, excerpts: this.filterFreshExcerpts(existing.excerpts, ts) }

    for (const rawExcerpt of excerpts) {
      const normalized = normalizeKbCoordinationText(rawExcerpt, this.maxExcerptChars)
      if (normalized.length < MIN_SIGNAL_CHARS) continue
      const dupIdx = state.excerpts.findIndex(item => item.normalized === normalized)
      if (dupIdx >= 0) state.excerpts.splice(dupIdx, 1)
      state.excerpts.push({ normalized, tokens: extractCoordinationTokens(normalized), recordedAt: ts })
    }
    if (state.excerpts.length > this.maxExcerptsPerSession) {
      state.excerpts.splice(0, state.excerpts.length - this.maxExcerptsPerSession)
    }

    this.sessions.delete(key)
    this.sessions.set(key, state)
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value
      if (oldestKey === undefined) break
      this.sessions.delete(oldestKey)
    }
  }

  /**
   * Clear active-turn flag on `turn/end` while preserving unexpired recent excerpts for post-turn checks.
   * @param sessionId - Session identifier whose current turn just ended.
   */
  clearTurnActivity(sessionId: string): void {
    const key = sessionId.trim()
    if (key.length === 0) return
    const state = this.sessions.get(key)
    if (state === undefined) return
    state.activeTurn = false
    state.excerpts = this.filterFreshExcerpts(state.excerpts, this.now())
    if (state.excerpts.length === 0) this.sessions.delete(key)
  }

  /**
   * Purge all state for `sessionId` on `agent/disposed` / `session/disposed`.
   * @param sessionId - Disposed session identifier to remove from the coordinator.
   */
  forgetSession(sessionId: string): void {
    const key = sessionId.trim()
    if (key.length > 0) this.sessions.delete(key)
  }

  /** Purge all tracked sessions on plugin teardown. */
  clear(): void {
    this.sessions.clear()
  }

  /** Current number of tracked sessions (for diagnostics and tests). */
  get trackedSessionCount(): number {
    return this.sessions.size
  }

  hasActiveKbTurnContext(sessionId: string): boolean {
    const key = sessionId.trim()
    if (key.length === 0) return false
    const state = this.sessions.get(key)
    if (state === undefined) return false
    if (this.now() - state.lastUpdatedAt > this.ttlMs) {
      this.sessions.delete(key)
      return false
    }
    return state.activeTurn
  }

  matchesRecentKbExcerpt(sessionId: string, candidateText: string): boolean {
    const key = sessionId.trim()
    if (key.length === 0) return false
    const state = this.sessions.get(key)
    if (state === undefined) return false
    const ts = this.now()
    state.excerpts = this.filterFreshExcerpts(state.excerpts, ts)
    if (state.excerpts.length === 0) {
      if (!state.activeTurn || ts - state.lastUpdatedAt > this.ttlMs) this.sessions.delete(key)
      return false
    }
    const normalizedCandidate = normalizeKbCoordinationText(candidateText, MAX_CANDIDATE_CHARS)
    if (normalizedCandidate.length < MIN_SIGNAL_CHARS) return false

    let candidateTokens: Set<string> | undefined
    for (const excerpt of state.excerpts) {
      if (hasSharedContiguousSubstring(normalizedCandidate, excerpt.normalized, MIN_CONTIGUOUS_SUBSTRING_CHARS)) {
        return true
      }
      candidateTokens ??= extractCoordinationTokens(normalizedCandidate)
      if (hasSufficientTokenOverlap(candidateTokens, excerpt.tokens)) return true
    }
    return false
  }

  private filterFreshExcerpts(excerpts: readonly StoredKbExcerpt[], ts: number): StoredKbExcerpt[] {
    return excerpts.filter(item => ts - item.recordedAt <= this.ttlMs)
  }

  private pruneExpiredSessions(ts: number): void {
    for (const [key, state] of this.sessions) {
      state.excerpts = this.filterFreshExcerpts(state.excerpts, ts)
      if (ts - state.lastUpdatedAt > this.ttlMs) state.activeTurn = false
      if (!state.activeTurn && state.excerpts.length === 0) this.sessions.delete(key)
    }
  }
}
