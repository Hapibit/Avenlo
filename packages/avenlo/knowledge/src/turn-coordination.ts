/**
 * Bounded per-session KB retrieval turn-coordination and zero-LLM anti-echo tracker.
 * Lets sibling Host plugins (e.g. `avenlo-memory`) yield pre-recall budget during active KB turns
 * and reject verbatim/lightly-paraphrased KB chunk echoes without cross-session leakage.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/turn-coordination
 */

import { createHash } from 'node:crypto'
import { verifyCitationSpans, type CitationSpanCheckResult } from './raglite/citation-span-check.ts'

/** Maximum number of distinct sessions tracked in the LRU coordination table. */
export const MAX_KB_COORDINATED_SESSIONS = 64
/** Maximum number of recent normalized KB excerpts retained per session. */
export const MAX_KB_EXCERPTS_PER_SESSION = 8
/** Maximum UTF-16 code units kept per normalized KB excerpt. */
export const MAX_KB_EXCERPT_CHARS = 1_200
/** Maximum number of raw KB excerpts retained per turn for answer citation verification. */
export const MAX_KB_VERIFICATION_EXCERPTS_PER_TURN = 24
/** Maximum UTF-16 code units kept per raw KB excerpt used in answer citation verification. */
export const MAX_KB_VERIFICATION_EXCERPT_CHARS = 4_000
/** Maximum number of completed turns with cached citation evidence retained per session. */
export const MAX_KB_VERIFICATION_TURNS_PER_SESSION = 16
/** Maximum UTF-16 code units inspected when verifying a settled assistant answer. */
export const MAX_KB_VERIFICATION_ANSWER_CHARS = 32_000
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

interface StoredRawKbExcerpt {
  readonly text: string
  readonly recordedAt: number
}

interface StoredAnswerCheck {
  readonly answerKey: string
  readonly result: CitationSpanCheckResult
}

interface TurnCitationEvidence {
  readonly recordedAt: number
  rawExcerpts: StoredRawKbExcerpt[]
  assistantText?: string
  assistantTextTruncated?: boolean
  check?: StoredAnswerCheck
}

interface SessionKbState {
  activeTurn: boolean
  lastUpdatedAt: number
  excerpts: StoredKbExcerpt[]
  activeRawExcerpts: StoredRawKbExcerpt[]
  latestRawExcerpts: StoredRawKbExcerpt[]
  latestCheck?: StoredAnswerCheck
  turnEvidence: Map<number, TurnCitationEvidence>
}

function hashAnswerKey(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function cloneCheckResult(result: CitationSpanCheckResult): CitationSpanCheckResult {
  return {
    verified: result.verified,
    matchedTokens: [...result.matchedTokens],
    unsupportedTokens: [...result.unsupportedTokens],
    ...(result.truncated === true ? { truncated: true } : {}),
  }
}

function pushBoundedRawExcerpts(target: StoredRawKbExcerpt[], rawExcerpts: readonly string[], ts: number): void {
  for (const raw of rawExcerpts) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const bounded = sliceUtf16Safe(trimmed, MAX_KB_VERIFICATION_EXCERPT_CHARS)
    const dupIdx = target.findIndex(item => item.text === bounded)
    if (dupIdx >= 0) target.splice(dupIdx, 1)
    target.push({ text: bounded, recordedAt: ts })
  }
  if (target.length > MAX_KB_VERIFICATION_EXCERPTS_PER_TURN) {
    target.splice(0, target.length - MAX_KB_VERIFICATION_EXCERPTS_PER_TURN)
  }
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
  private readonly currentTurnBySession = new Map<string, number>()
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
   * Track the active turn number for `sessionId` so retrieved raw excerpts stay scoped per turn.
   * @param sessionId - Target session identifier.
   * @param turn - Non-negative turn index from `turn/start`.
   */
  beginTurn(sessionId: string, turn: number): void {
    const key = sessionId.trim()
    if (key.length === 0 || !Number.isSafeInteger(turn) || turn < 0) return
    this.currentTurnBySession.delete(key)
    this.currentTurnBySession.set(key, turn)
    while (this.currentTurnBySession.size > this.maxSessions) {
      const oldestKey = this.currentTurnBySession.keys().next().value
      if (oldestKey === undefined) break
      this.currentTurnBySession.delete(oldestKey)
    }
    const existing = this.sessions.get(key)
    if (existing !== undefined) {
      existing.activeRawExcerpts = []
      existing.activeTurn = false
    }
  }

  /**
   * Record settled assistant answer text for `turn` when KB evidence was retrieved in that turn.
   * @param sessionId - Target session identifier.
   * @param turn - Turn index from `assistant/message`.
   * @param answerText - Settled assistant plain-text content.
   */
  recordAssistantText(sessionId: string, turn: number, answerText: string): void {
    const key = sessionId.trim()
    if (key.length === 0 || !Number.isSafeInteger(turn) || turn < 0) return
    const trimmed = answerText.trim()
    if (trimmed.length === 0) return
    const state = this.sessions.get(key)
    if (state === undefined) return
    const ts = this.now()
    const entry = this.ensureTurnEvidence(state, turn, ts)
    if (entry !== undefined) {
      entry.assistantText = sliceUtf16Safe(trimmed, MAX_KB_VERIFICATION_ANSWER_CHARS)
      if (trimmed.length > MAX_KB_VERIFICATION_ANSWER_CHARS) {
        entry.assistantTextTruncated = true
      } else {
        delete entry.assistantTextTruncated
      }
      delete entry.check
    }
  }

  /**
   * Mark `sessionId` active for the current turn and record normalized anti-echo & raw verification excerpts.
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
      ? {
        activeTurn: true,
        lastUpdatedAt: ts,
        excerpts: [],
        activeRawExcerpts: [],
        latestRawExcerpts: [],
        turnEvidence: new Map(),
      }
      : {
        activeTurn: true,
        lastUpdatedAt: ts,
        excerpts: this.filterFreshExcerpts(existing.excerpts, ts),
        activeRawExcerpts: this.filterFreshRawExcerpts(existing.activeRawExcerpts, ts),
        latestRawExcerpts: this.filterFreshRawExcerpts(existing.latestRawExcerpts, ts),
        ...(existing.latestCheck === undefined ? {} : { latestCheck: existing.latestCheck }),
        turnEvidence: this.filterFreshTurnEvidence(existing.turnEvidence, ts),
      }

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

    pushBoundedRawExcerpts(state.activeRawExcerpts, excerpts, ts)
    pushBoundedRawExcerpts(state.latestRawExcerpts, excerpts, ts)
    delete state.latestCheck
    const currentTurn = this.currentTurnBySession.get(key)
    if (currentTurn !== undefined) {
      if (state.activeRawExcerpts.length > 0) {
        // Drop any prior staged assistantText so step-1 narration is never checked against step-2 evidence.
        const entry: TurnCitationEvidence = {
          recordedAt: ts,
          rawExcerpts: [...state.activeRawExcerpts],
        }
        state.turnEvidence.delete(currentTurn)
        state.turnEvidence.set(currentTurn, entry)
        this.capTurnEvidence(state.turnEvidence)
      } else {
        const prev = state.turnEvidence.get(currentTurn)
        if (prev !== undefined) {
          delete prev.assistantText
          delete prev.assistantTextTruncated
          delete prev.check
        }
      }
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
   * Clear active-turn flag on `turn/end`, verify a settled answer against turn excerpts, and keep TTL evidence.
   * @param sessionId - Session identifier whose current turn just ended.
   * @param turn - Optional turn index from `turn/end`.
   * @param options - Optional settlement flag triggering eager answer verification.
   */
  clearTurnActivity(sessionId: string, turn?: number, options?: { readonly settled?: boolean }): void {
    const key = sessionId.trim()
    if (key.length === 0) return
    const state = this.sessions.get(key)
    if (state === undefined) return
    const ts = this.now()
    state.activeTurn = false
    state.excerpts = this.filterFreshExcerpts(state.excerpts, ts)
    state.activeRawExcerpts = this.filterFreshRawExcerpts(state.activeRawExcerpts, ts)
    state.latestRawExcerpts = this.filterFreshRawExcerpts(state.latestRawExcerpts, ts)
    state.turnEvidence = this.filterFreshTurnEvidence(state.turnEvidence, ts)

    if (turn !== undefined && Number.isSafeInteger(turn) && turn >= 0) {
      const currentTurn = this.currentTurnBySession.get(key)
      if ((currentTurn === undefined || currentTurn === turn) && state.activeRawExcerpts.length > 0) {
        const prev = state.turnEvidence.get(turn)
        state.turnEvidence.delete(turn)
        state.turnEvidence.set(turn, {
          recordedAt: ts,
          rawExcerpts: [...state.activeRawExcerpts],
          ...(prev?.assistantText === undefined ? {} : { assistantText: prev.assistantText }),
          ...(prev?.assistantTextTruncated === true ? { assistantTextTruncated: true } : {}),
        })
        this.capTurnEvidence(state.turnEvidence)
      }
      const turnEntry = state.turnEvidence.get(turn)
      if (options?.settled === true && turnEntry?.assistantText !== undefined && turnEntry.rawExcerpts.length > 0) {
        this.verifyBoundedAnswer(key, turnEntry.assistantText, turnEntry.assistantTextTruncated === true, turn)
      }
      if (currentTurn === undefined || currentTurn === turn) {
        state.activeRawExcerpts = []
      }
    }

    if (
      state.excerpts.length === 0
      && state.activeRawExcerpts.length === 0
      && state.latestRawExcerpts.length === 0
      && state.turnEvidence.size === 0
    ) {
      this.sessions.delete(key)
    }
  }

  /**
   * Verify a settled assistant answer against retained raw KB excerpts and cache the result.
   * Returns `null` when no unexpired raw excerpts exist for the target session/turn or `answerText` is empty.
   * @param sessionId - Owning root session identifier.
   * @param answerText - Settled assistant reply plain text.
   * @param turn - Optional turn index scoping evidence strictly to that turn.
   * @returns Verification summary or `null` when verification evidence is unavailable.
   */
  verifyAnswerCitations(sessionId: string, answerText: string, turn?: number): CitationSpanCheckResult | null {
    const key = sessionId.trim()
    const trimmedAnswer = answerText.trim()
    if (key.length === 0 || trimmedAnswer.length === 0) return null
    const truncated = trimmedAnswer.length > MAX_KB_VERIFICATION_ANSWER_CHARS
    const boundedAnswer = truncated ? sliceUtf16Safe(trimmedAnswer, MAX_KB_VERIFICATION_ANSWER_CHARS) : trimmedAnswer
    return this.verifyBoundedAnswer(key, boundedAnswer, truncated, turn)
  }

  private verifyBoundedAnswer(
    key: string,
    boundedAnswer: string,
    truncated: boolean,
    turn?: number,
  ): CitationSpanCheckResult | null {
    const state = this.sessions.get(key)
    if (state === undefined) return null
    const ts = this.now()
    state.excerpts = this.filterFreshExcerpts(state.excerpts, ts)
    state.activeRawExcerpts = this.filterFreshRawExcerpts(state.activeRawExcerpts, ts)
    state.latestRawExcerpts = this.filterFreshRawExcerpts(state.latestRawExcerpts, ts)
    state.turnEvidence = this.filterFreshTurnEvidence(state.turnEvidence, ts)

    const answerKey = `${truncated ? 'T' : 'F'}:${hashAnswerKey(boundedAnswer)}`
    const evaluate = (rawExcerpts: readonly StoredRawKbExcerpt[]): CitationSpanCheckResult => {
      const checked = verifyCitationSpans(boundedAnswer, rawExcerpts.map(item => item.text))
      return truncated ? { ...checked, verified: false, truncated: true } : checked
    }

    if (turn !== undefined) {
      if (!Number.isSafeInteger(turn) || turn < 0) return null
      const entry = this.ensureTurnEvidence(state, turn, ts)
      if (entry === undefined || entry.rawExcerpts.length === 0) return null
      if (entry.check?.answerKey === answerKey) return cloneCheckResult(entry.check.result)
      const result = evaluate(entry.rawExcerpts)
      entry.check = { answerKey, result: cloneCheckResult(result) }
      return cloneCheckResult(result)
    }

    const fallbackExcerpts = state.activeRawExcerpts.length > 0 ? state.activeRawExcerpts : state.latestRawExcerpts
    if (fallbackExcerpts.length === 0) return null
    if (state.latestCheck?.answerKey === answerKey) return cloneCheckResult(state.latestCheck.result)
    const result = evaluate(fallbackExcerpts)
    state.latestCheck = { answerKey, result: cloneCheckResult(result) }
    return cloneCheckResult(result)
  }

  /**
   * Read the most recently recorded answer verification result for `sessionId` (and optional `turn`).
   * @param sessionId - Target session identifier.
   * @param turn - Optional turn index.
   * @returns Recorded verification result, or `null` if unavailable or expired.
   */
  getRecordedAnswerCheck(sessionId: string, turn?: number): CitationSpanCheckResult | null {
    const key = sessionId.trim()
    if (key.length === 0) return null
    const state = this.sessions.get(key)
    if (state === undefined) return null
    const ts = this.now()
    state.turnEvidence = this.filterFreshTurnEvidence(state.turnEvidence, ts)
    if (turn !== undefined) {
      const check = state.turnEvidence.get(turn)?.check
      return check === undefined ? null : cloneCheckResult(check.result)
    }
    return state.latestCheck === undefined ? null : cloneCheckResult(state.latestCheck.result)
  }

  /**
   * Purge all state for `sessionId` on `agent/disposed` / `session/disposed`.
   * @param sessionId - Disposed session identifier to remove from the coordinator.
   */
  forgetSession(sessionId: string): void {
    const key = sessionId.trim()
    if (key.length > 0) {
      this.sessions.delete(key)
      this.currentTurnBySession.delete(key)
    }
  }

  /** Purge all tracked sessions on plugin teardown. */
  clear(): void {
    this.sessions.clear()
    this.currentTurnBySession.clear()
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

  private filterFreshRawExcerpts(excerpts: readonly StoredRawKbExcerpt[], ts: number): StoredRawKbExcerpt[] {
    return excerpts.filter(item => ts - item.recordedAt <= this.ttlMs)
  }

  private filterFreshTurnEvidence(
    entries: ReadonlyMap<number, TurnCitationEvidence>,
    ts: number,
  ): Map<number, TurnCitationEvidence> {
    const fresh = new Map<number, TurnCitationEvidence>()
    for (const [turn, entry] of entries) {
      const rawExcerpts = this.filterFreshRawExcerpts(entry.rawExcerpts, ts)
      if (rawExcerpts.length === 0 || ts - entry.recordedAt > this.ttlMs) continue
      fresh.set(turn, { ...entry, rawExcerpts })
    }
    return fresh
  }

  private capTurnEvidence(entries: Map<number, TurnCitationEvidence>): void {
    while (entries.size > MAX_KB_VERIFICATION_TURNS_PER_SESSION) {
      const oldestTurn = entries.keys().next().value
      if (oldestTurn === undefined) break
      entries.delete(oldestTurn)
    }
  }

  private ensureTurnEvidence(state: SessionKbState, turn: number, ts: number): TurnCitationEvidence | undefined {
    const existing = state.turnEvidence.get(turn)
    if (existing !== undefined && ts - existing.recordedAt <= this.ttlMs) return existing
    const rawExcerpts = this.filterFreshRawExcerpts(state.activeRawExcerpts, ts)
    if (rawExcerpts.length === 0) return undefined
    const created: TurnCitationEvidence = { recordedAt: ts, rawExcerpts: [...rawExcerpts] }
    state.turnEvidence.set(turn, created)
    this.capTurnEvidence(state.turnEvidence)
    return created
  }

  private pruneExpiredSessions(ts: number): void {
    for (const [key, state] of this.sessions) {
      state.excerpts = this.filterFreshExcerpts(state.excerpts, ts)
      state.activeRawExcerpts = this.filterFreshRawExcerpts(state.activeRawExcerpts, ts)
      state.latestRawExcerpts = this.filterFreshRawExcerpts(state.latestRawExcerpts, ts)
      state.turnEvidence = this.filterFreshTurnEvidence(state.turnEvidence, ts)
      if (ts - state.lastUpdatedAt > this.ttlMs) state.activeTurn = false
      if (
        !state.activeTurn
        && state.excerpts.length === 0
        && state.activeRawExcerpts.length === 0
        && state.latestRawExcerpts.length === 0
        && state.turnEvidence.size === 0
      ) {
        this.sessions.delete(key)
      }
    }
  }
}
