/**
 * Parent-side security gate, error/reaction/state validators, and session-scoped composer draft bridge for `window.avenloExplain`.
 * Verifies `event.source === iframe.contentWindow`, enforces length and rate limits, constructs sanitized error-fix prompts,
 * and appends follow-up prompts to the owning Session's composer draft without overwriting unsent user text.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ExplainWidgetMeta } from '@deepseek-ai/dsh-avenlo-explain/types'
import {
  sanitizeClientStudySourceRef,
  sliceClientUtf16Safe,
  type StudyReactionOutcome,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  clampFrameHeight,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_ESCAPE_WIRE_KIND,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_KINDS,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_STATE_WIRE_KIND,
  isExplainRecord,
  MAX_EXPLAIN_ERROR_MESSAGE_CHARS,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_ERROR_STACK_CHARS,
  MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS,
  MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS,
  MAX_EXPLAIN_STATE_SUMMARY_CHARS,
} from './frame.ts'
import type { ExplainReactionKind, ExplainStateSnapshot, ExplainStateSnapshotParams } from './frame.ts'

/** Maximum accepted follow-up prompt length in UTF-16 code units. */
export const MAX_EXPLAIN_PROMPT_CHARS = 2_000

/** Minimum interval in milliseconds between two accepted prompts from the same widget instance. */
export const MIN_EXPLAIN_PROMPT_INTERVAL_MS = 300

/** Minimum interval in milliseconds between two accepted reactions from the same widget instance. */
export const MIN_EXPLAIN_REACTION_INTERVAL_MS = 2_000

/** Deduplication window in milliseconds for identical `(reactionKind, topic)` pairs on the same widget instance. */
export const EXPLAIN_REACTION_DEDUP_WINDOW_MS = 15_000

/** Minimal composer input handle resolved from the Session's `conversation` service or slot standard props. */
export interface ExplainComposerTarget {
  /** Read current draft text and submit-machine phase. */
  readState(): { readonly draft: string; readonly phase?: string }
  /** Write updated plain-text draft into the Session's composer. */
  setDraft(nextDraft: string): void
  /** Return keyboard focus to the composer when available. */
  focus?(): void
}

/** Sanitized runtime error record reported from an explanation widget iframe. */
export interface ExplainRuntimeError {
  /** Error listener source inside the sandboxed frame. */
  readonly sourceKind: 'error' | 'unhandledrejection'
  /** Sanitized error message (`1..400` chars). */
  readonly message: string
  /** Optional zero/one-based script line number. */
  readonly line?: number
  /** Optional zero/one-based script column number. */
  readonly col?: number
  /** Optional sanitized stack snippet (`<= 800` chars). */
  readonly stack?: string
}

/** Validated message parsed from a widget iframe `postMessage`. */
export type ValidatedExplainMessage =
  | { readonly kind: 'height'; readonly height: number }
  | { readonly kind: 'prompt'; readonly mode: 'fill' | 'send'; readonly text: string }
  | ({ readonly kind: 'error' } & ExplainRuntimeError)
  | {
    readonly kind: 'reaction'
    readonly reactionKind: ExplainReactionKind
    readonly topic: string
    readonly detail?: string
    readonly outcome?: StudyReactionOutcome
    readonly errorTag?: string
    readonly conceptId?: string
    readonly escapeHatch?: boolean
    readonly sourceRef?: StudySourceRef
  }
  | { readonly kind: 'state'; readonly summary: string; readonly snapshot?: ExplainStateSnapshot }
  | { readonly kind: 'escape' }

function stripMultilineControlChars(raw: string): string {
  // Strip C0/DEL control characters except \t (0x09) and \n (0x0A).
  let chars = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
      chars += raw.charAt(i)
    }
  }
  return chars
}

function stripSingleLineControlChars(raw: string): string {
  let chars = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      chars += ' '
    } else if (code >= 0x20 && code !== 0x7f) {
      chars += raw.charAt(i)
    }
  }
  return chars
}

/** Truncate a UTF-16 string to at most `maxChars` code units without splitting a surrogate pair. */
export function sliceSafeUtf16(text: string, maxChars: number): string {
  return sliceClientUtf16Safe(text, maxChars)
}

function isExplainReactionKind(value: unknown): value is ExplainReactionKind {
  return typeof value === 'string' && (EXPLAIN_REACTION_KINDS as readonly string[]).includes(value)
}

function parseStudyReactionOutcome(value: unknown): StudyReactionOutcome | undefined {
  return value === 'correct' || value === 'partial' || value === 'wrong' || value === 'skipped'
    ? value
    : undefined
}

function sanitizeOptionalReactionToken(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = stripSingleLineControlChars(value).replace(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return undefined
  const bounded = sliceSafeUtf16(cleaned, maxChars).trim()
  return bounded.length > 0 ? bounded : undefined
}

const RAW_VALIDATED_SOURCE_KEYS: ReadonlySet<string> = new Set([
  'path',
  'graphFilePath',
  'expectedSha256',
])

const TEXT_SANITIZED_SOURCE_KEYS: ReadonlySet<string> = new Set([
  'title',
  'quote',
  'libraryId',
  'libraryTitle',
  'nodeId',
])

function stripLoneSurrogates(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw.slice(i, i + 2)
        i += 1
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += raw.charAt(i)
    }
  }
  return out
}

function sanitizeReactionSourceRef(raw: unknown): StudySourceRef | undefined {
  if (!isExplainRecord(raw)) return undefined
  const cleaned = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (RAW_VALIDATED_SOURCE_KEYS.has(key)) {
      cleaned[key] = value
      continue
    }
    if (TEXT_SANITIZED_SOURCE_KEYS.has(key) && typeof value === 'string') {
      if (value.includes('\0')) continue
      cleaned[key] = stripLoneSurrogates(stripSingleLineControlChars(value)).replace(/\s+/gu, ' ').trim()
      continue
    }
    cleaned[key] = value
  }
  return sanitizeClientStudySourceRef(cleaned)
}

function parseOptionalCoord(value: unknown): number | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.trunc(value)
}

/**
 * Sanitize and normalize a widget `setState` wire record into a bounded single-line state string (`<= 500` chars).
 * @param data - Raw wire object containing `step`, `summary`, and/or `params`.
 * @returns Sanitized non-empty state summary (`1..500` chars), or `null` when malformed or empty.
 */
export function sanitizeExplainLiveState(data: Record<string, unknown>): string | null {
  const parts: string[] = []
  if (data.step !== undefined) {
    if (typeof data.step === 'string') {
      const cleaned = stripSingleLineControlChars(data.step).replace(/\s+/gu, ' ').trim()
      if (cleaned.length > 0) parts.push(cleaned)
    } else if (typeof data.step === 'number' && Number.isFinite(data.step)) {
      parts.push(`#${String(data.step)}`)
    } else {
      return null
    }
  }
  if (data.summary !== undefined) {
    if (typeof data.summary !== 'string') return null
    const cleaned = stripSingleLineControlChars(data.summary).replace(/\s+/gu, ' ').trim()
    if (cleaned.length > 0) parts.push(cleaned)
  }
  if (data.params !== undefined) {
    if (typeof data.params === 'string') {
      const cleaned = stripSingleLineControlChars(data.params).replace(/\s+/gu, ' ').trim()
      if (cleaned.length > 0) parts.push(cleaned)
    } else if (isExplainRecord(data.params)) {
      const entries: string[] = []
      for (const [key, val] of Object.entries(data.params)) {
        if (entries.length >= 8) break
        if (
          typeof val === 'string'
          || typeof val === 'boolean'
          || (typeof val === 'number' && Number.isFinite(val))
        ) {
          const cleanKey = stripSingleLineControlChars(key).replace(/\s+/gu, ' ').trim()
          const cleanVal = stripSingleLineControlChars(String(val)).replace(/\s+/gu, ' ').trim()
          if (cleanKey.length > 0 && cleanVal.length > 0) {
            entries.push(`${cleanKey}=${cleanVal}`)
          }
        }
      }
      if (entries.length > 0) parts.push(entries.join(', '))
    } else {
      return null
    }
  }
  const combined = parts.join(' · ').slice(0, MAX_EXPLAIN_STATE_SUMMARY_CHARS).trim()
  return combined.length > 0 ? combined : null
}

/**
 * Sanitize and validate a structured {@link ExplainStateSnapshot} received from an untrusted iframe or host caller.
 * @param raw - Candidate snapshot object containing `summary`, `step`, `params`, and/or `controls`.
 * @returns Bounded {@link ExplainStateSnapshot}, or `null` when malformed or empty.
 */
export function sanitizeExplainStateSnapshot(raw: unknown): ExplainStateSnapshot | null {
  if (!isExplainRecord(raw)) return null
  let step: string | number | undefined
  if (raw.step !== undefined) {
    if (typeof raw.step === 'string') {
      const cleaned = stripSingleLineControlChars(raw.step).replace(/\s+/gu, ' ').trim().slice(0, 120)
      if (cleaned.length > 0) step = cleaned
    } else if (typeof raw.step === 'number' && Number.isFinite(raw.step)) {
      step = raw.step
    } else {
      return null
    }
  }
  let params: ExplainStateSnapshotParams | undefined
  if (raw.params !== undefined) {
    if (typeof raw.params === 'string') {
      const cleaned = stripSingleLineControlChars(raw.params).replace(/\s+/gu, ' ').trim().slice(0, 240)
      if (cleaned.length > 0) params = cleaned
    } else if (isExplainRecord(raw.params)) {
      const paramMap: Record<string, string | number | boolean> = {}
      let count = 0
      for (const [key, val] of Object.entries(raw.params)) {
        if (count >= MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS) break
        if (
          typeof val === 'string'
          || typeof val === 'boolean'
          || (typeof val === 'number' && Number.isFinite(val))
        ) {
          const cleanKey = stripSingleLineControlChars(key).replace(/\s+/gu, ' ').trim().slice(0, 64)
          const cleanVal = typeof val === 'string'
            ? stripSingleLineControlChars(val).replace(/\s+/gu, ' ').trim().slice(0, 120)
            : val
          const textVal = stripSingleLineControlChars(String(val)).replace(/\s+/gu, ' ').trim()
          if (cleanKey.length > 0 && textVal.length > 0) {
            paramMap[cleanKey] = cleanVal
            count += 1
          }
        }
      }
      if (count > 0) params = paramMap
    } else {
      return null
    }
  }
  let controls: Record<string, string | boolean> | undefined
  if (raw.controls !== undefined) {
    if (!isExplainRecord(raw.controls)) return null
    const controlMap: Record<string, string | boolean> = {}
    let count = 0
    for (const [key, val] of Object.entries(raw.controls)) {
      if (count >= MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS) break
      if (typeof val !== 'boolean' && typeof val !== 'string') continue
      const cleanKey = stripSingleLineControlChars(key).replace(/\s+/gu, ' ').trim().slice(0, MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS)
      if (cleanKey.length === 0) continue
      controlMap[cleanKey] = typeof val === 'string'
        ? val.slice(0, MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS)
        : val
      count += 1
    }
    if (count > 0) controls = controlMap
  }
  const summaryFromField = typeof raw.summary === 'string'
    ? stripSingleLineControlChars(raw.summary).replace(/\s+/gu, ' ').trim().slice(0, MAX_EXPLAIN_STATE_SUMMARY_CHARS)
    : ''
  const derivedSummary = summaryFromField.length > 0
    ? summaryFromField
    : sanitizeExplainLiveState(raw) ?? ''
  if (derivedSummary.length === 0 && controls === undefined) {
    return null
  }
  return {
    summary: derivedSummary,
    ...(step === undefined ? {} : { step }),
    ...(params === undefined ? {} : { params }),
    ...(controls === undefined ? {} : { controls }),
  }
}

/**
 * Strip ASCII/C0 control characters (preserving tabs and newlines) and validate prompt bounds.
 * @param raw - Raw text sent from the untrusted iframe.
 * @returns Trimmed prompt within `1..MAX_EXPLAIN_PROMPT_CHARS`, or `null` when empty or oversized.
 */
export function sanitizeFollowUpPrompt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = stripMultilineControlChars(raw).trim()
  if (trimmed.length === 0 || trimmed.length > MAX_EXPLAIN_PROMPT_CHARS) {
    return null
  }
  return trimmed
}

/**
 * Validate a `MessageEvent` against the exact `iframe.contentWindow` and per-render correlation `token`.
 * @param event - Browser `window` message event.
 * @param expectedWindow - Current `iframeRef.current?.contentWindow`.
 * @param expectedToken - Correlation token baked into the current iframe `srcDoc`.
 * @returns Validated height, prompt, error, reaction, or state message, or `null` when untrusted or malformed.
 */
export function validateExplainFrameMessage(
  event: Pick<MessageEvent, 'source' | 'data'>,
  expectedWindow: MessageEventSource | null | undefined,
  expectedToken: string,
): ValidatedExplainMessage | null {
  if (expectedWindow === null || expectedWindow === undefined || event.source !== expectedWindow) {
    return null
  }
  if (!isExplainRecord(event.data) || event.data.token !== expectedToken) {
    return null
  }
  if (event.data.type === EXPLAIN_HEIGHT_WIRE_KIND) {
    if (typeof event.data.height !== 'number' || !Number.isFinite(event.data.height) || event.data.height <= 0) {
      return null
    }
    return { kind: 'height', height: clampFrameHeight(event.data.height) }
  }
  if (event.data.type === EXPLAIN_PROMPT_WIRE_KIND) {
    const mode = event.data.mode === 'send' ? 'send' : event.data.mode === 'fill' ? 'fill' : null
    if (mode === null) return null
    const cleaned = sanitizeFollowUpPrompt(event.data.text)
    if (cleaned === null) return null
    return { kind: 'prompt', mode, text: cleaned }
  }
  if (event.data.type === EXPLAIN_ERROR_WIRE_KIND) {
    const sourceKind = event.data.sourceKind === 'error'
      ? 'error'
      : event.data.sourceKind === 'unhandledrejection'
        ? 'unhandledrejection'
        : null
    if (sourceKind === null || typeof event.data.message !== 'string') {
      return null
    }
    const cleanedErr = stripMultilineControlChars(event.data.message).trim()
    if (cleanedErr.length === 0 || cleanedErr.length > MAX_EXPLAIN_ERROR_MESSAGE_CHARS) {
      return null
    }
    const line = parseOptionalCoord(event.data.line)
    const col = parseOptionalCoord(event.data.col)
    if (line === null || col === null) {
      return null
    }
    let stack: string | undefined
    if (event.data.stack !== undefined) {
      if (typeof event.data.stack !== 'string') return null
      const cleanedStack = stripMultilineControlChars(event.data.stack).trim()
      if (cleanedStack.length > MAX_EXPLAIN_ERROR_STACK_CHARS) return null
      if (cleanedStack.length > 0) {
        stack = cleanedStack
      }
    }
    return {
      kind: 'error',
      sourceKind,
      message: cleanedErr,
      ...(line === undefined ? {} : { line }),
      ...(col === undefined ? {} : { col }),
      ...(stack === undefined ? {} : { stack }),
    }
  }
  if (event.data.type === EXPLAIN_REACTION_WIRE_KIND) {
    if (!isExplainReactionKind(event.data.kind) || typeof event.data.topic !== 'string') {
      return null
    }
    const topic = stripSingleLineControlChars(event.data.topic).trim()
    if (topic.length === 0 || topic.length > MAX_EXPLAIN_REACTION_TOPIC_CHARS) {
      return null
    }
    let detail: string | undefined
    if (event.data.detail !== undefined) {
      if (typeof event.data.detail !== 'string') return null
      const cleanedDetail = stripSingleLineControlChars(event.data.detail).trim()
      if (cleanedDetail.length > MAX_EXPLAIN_REACTION_DETAIL_CHARS) return null
      if (cleanedDetail.length > 0) {
        detail = cleanedDetail
      }
    }
    const outcome = parseStudyReactionOutcome(event.data.outcome)
    const errorTag = sanitizeOptionalReactionToken(event.data.errorTag, MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS)
    const conceptId = sanitizeOptionalReactionToken(event.data.conceptId, MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS)
    const escapeHatch = typeof event.data.escapeHatch === 'boolean' ? event.data.escapeHatch : undefined
    const sourceRef = sanitizeReactionSourceRef(event.data.sourceRef)
    return {
      kind: 'reaction',
      reactionKind: event.data.kind,
      topic,
      ...(detail === undefined ? {} : { detail }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(errorTag === undefined ? {} : { errorTag }),
      ...(conceptId === undefined ? {} : { conceptId }),
      ...(escapeHatch === undefined ? {} : { escapeHatch }),
      ...(sourceRef === undefined ? {} : { sourceRef }),
    }
  }
  if (event.data.type === EXPLAIN_STATE_WIRE_KIND) {
    const cleanedState = sanitizeExplainLiveState(event.data)
    if (cleanedState === null) return null
    const snapshotCandidate = event.data.snapshot !== undefined
      ? sanitizeExplainStateSnapshot(event.data.snapshot)
      : sanitizeExplainStateSnapshot({
        ...(event.data.step === undefined ? {} : { step: event.data.step }),
        summary: cleanedState,
        ...(event.data.params === undefined ? {} : { params: event.data.params }),
        ...(event.data.controls === undefined ? {} : { controls: event.data.controls }),
      })
    return {
      kind: 'state',
      summary: cleanedState,
      ...(snapshotCandidate === null ? {} : { snapshot: snapshotCandidate }),
    }
  }
  if (event.data.type === EXPLAIN_ESCAPE_WIRE_KIND) {
    return { kind: 'escape' }
  }
  return null
}

/**
 * Construct a sanitized diagnostic follow-up prompt (`<= 2000` chars) requesting a fixed `avenlo_explain_widget`
 * when uncaught runtime errors occur inside the sandboxed demonstration.
 * @param meta - Settled explanation widget metadata (at least `title`).
 * @param errors - Collected runtime errors from the active widget instance.
 * @returns Bounded plain-text prompt ready for the `pendingSend` confirmation bar.
 */
export function buildExplainFixPrompt(
  meta: Pick<ExplainWidgetMeta, 'title'>,
  errors: readonly ExplainRuntimeError[],
): string {
  const widgetName = stripSingleLineControlChars(meta.title).replace(/\s+/gu, ' ').trim().slice(0, 80) || '交互演示卡片'
  const intro =
    `交互演示卡片「${widgetName}」在运行中触发了脚本异常。`
    + '请修复其中的脚本或页面错误并重新调用 avenlo_explain_widget 生成离线交互演示卡片'
    + '（不使用外部 CDN 或网络请求，继续使用 --avenlo-explain-* 主题变量适配亮暗模式）：'
  const capped = errors.slice(0, MAX_EXPLAIN_ERROR_REPORTS)
  const bullets = capped.map((item, idx) => {
    const loc = item.line === undefined
      ? ''
      : item.col === undefined
        ? ` @L${String(item.line)}`
        : ` @L${String(item.line)}:${String(item.col)}`
    const core = stripSingleLineControlChars(item.message).replace(/\s+/gu, ' ').trim().slice(0, 180)
    const trace = item.stack === undefined
      ? ''
      : stripMultilineControlChars(item.stack).trim().slice(0, 120)
    return trace.length > 0
      ? `${String(idx + 1)}. [${item.sourceKind}${loc}] ${core}\n   ${trace}`
      : `${String(idx + 1)}. [${item.sourceKind}${loc}] ${core}`
  })
  const combined = bullets.length > 0 ? `${intro}\n${bullets.join('\n')}` : intro
  return combined.slice(0, MAX_EXPLAIN_PROMPT_CHARS).trim()
}

/**
 * Write or append a validated follow-up prompt into the owning Session's composer draft.
 * Preserves any existing unsent draft by appending a blank-line-separated paragraph rather than overwriting it.
 * @param target - Session composer target.
 * @param promptText - Sanitized non-empty follow-up prompt text.
 * @returns `'applied'` when written or appended, `'busy'` when the composer is mid-submission.
 */
export function applyPromptToSessionDraft(
  target: ExplainComposerTarget,
  promptText: string,
): 'applied' | 'busy' {
  const { draft, phase } = target.readState()
  if (phase !== undefined && phase !== 'plain') {
    return 'busy'
  }
  const trimmedExisting = draft.trim()
  const nextDraft = trimmedExisting.length === 0
    ? promptText
    : `${draft.replace(/\s+$/u, '')}\n\n${promptText}`
  target.setDraft(nextDraft)
  target.focus?.()
  return 'applied'
}

/**
 * Stateful rate limiter bounding accepted prompt relays per widget instance.
 */
export class PromptRateGate {
  private lastAcceptedAt = -Infinity

  /**
   * @param minIntervalMs - Minimum gap in milliseconds between accepted prompts (default 300ms).
   */
  constructor(private readonly minIntervalMs: number = MIN_EXPLAIN_PROMPT_INTERVAL_MS) {}

  /**
   * Test and record one candidate prompt timestamp.
   * @param nowMs - Current monotonic or epoch timestamp in milliseconds.
   * @returns `true` if allowed, `false` if throttled.
   */
  tryAcquire(nowMs: number = Date.now()): boolean {
    if (nowMs - this.lastAcceptedAt < this.minIntervalMs) {
      return false
    }
    this.lastAcceptedAt = nowMs
    return true
  }
}

/**
 * Stateful rate limiter and deduplicator bounding `reportReaction` relays per widget instance.
 * Enforces a minimum 2000ms interval across all reactions and a 15000ms deduplication window per `(reactionKind, topic)`.
 */
export class ReactionRateGate {
  private lastAcceptedAt = -Infinity
  private readonly recentByTopic = new Map<string, number>()

  /**
   * @param minIntervalMs - Minimum gap in milliseconds between any two accepted reactions (default 2000ms).
   * @param dedupWindowMs - Deduplication window in milliseconds per `(reactionKind, topic)` pair (default 15000ms).
   */
  constructor(
    private readonly minIntervalMs: number = MIN_EXPLAIN_REACTION_INTERVAL_MS,
    private readonly dedupWindowMs: number = EXPLAIN_REACTION_DEDUP_WINDOW_MS,
  ) {}

  /**
   * Test and record one candidate reaction against interval and per-topic deduplication windows.
   * @param reactionKind - Validated reaction kind (`'explored' | 'aha' | 'confused'`).
   * @param topic - Validated reaction topic (`1..32` chars).
   * @param nowMs - Current monotonic or epoch timestamp in milliseconds.
   * @returns `true` if accepted, `false` if throttled or duplicate within window.
   */
  tryAcquire(
    reactionKind: ExplainReactionKind,
    topic: string,
    nowMs: number = Date.now(),
  ): boolean {
    if (nowMs - this.lastAcceptedAt < this.minIntervalMs) {
      return false
    }
    const dedupKey = `${reactionKind}\n${topic}`
    const previousAt = this.recentByTopic.get(dedupKey)
    if (previousAt !== undefined && nowMs - previousAt < this.dedupWindowMs) {
      return false
    }
    for (const [key, recordedAt] of this.recentByTopic) {
      if (nowMs - recordedAt >= this.dedupWindowMs) {
        this.recentByTopic.delete(key)
      }
    }
    this.lastAcceptedAt = nowMs
    this.recentByTopic.set(dedupKey, nowMs)
    return true
  }
}

/** Result of sending a confirmed explanation prompt directly into a Session. */
export type ExplainSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly unavailable?: true }

interface SessionUsingFacade {
  using?: <T>(
    id: SessionId,
    options: { readonly source: 'avenloExplain' },
    fn: (reference: {
      readonly binding: {
        readonly session: {
          prompt(
            parts: readonly [{ readonly type: 'text'; readonly text: string }],
            mode?: 'queue' | 'steer',
          ): Promise<{ readonly ok: boolean; readonly error?: { readonly message: string } }>
        }
      }
    }) => Promise<T>,
  ) => Promise<T>
}

/**
 * Send a confirmed follow-up prompt directly into the owning `sessionId` via `sessions.using`.
 * Leaves any existing composer draft untouched; returns `unavailable: true` when no session controller is mounted.
 * @param ctx - Client application context.
 * @param sessionId - Session owning the rendered explanation card.
 * @param text - Sanitized non-empty follow-up prompt confirmed by the user.
 * @returns Send outcome indicating success, missing session controller, or rejection reason.
 */
export async function sendSessionPrompt(
  ctx: Context,
  sessionId: SessionId,
  text: string,
): Promise<ExplainSendResult> {
  try {
    const sessions = ctx.get('sessions') as SessionUsingFacade | undefined
    if (typeof sessions?.using !== 'function') {
      return { ok: false, reason: 'Session controller unavailable', unavailable: true }
    }
    return await sessions.using(sessionId, { source: 'avenloExplain' }, async (reference) => {
      const result = await reference.binding.session.prompt([{ type: 'text', text }], 'queue')
      if (!result.ok) {
        return { ok: false, reason: result.error?.message ?? 'Prompt rejected' }
      }
      return { ok: true }
    })
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

interface ScopedSessionLookup {
  scope?(id: SessionId): { get(name: string): unknown } | undefined
}

interface ScopedConversationService {
  input?: {
    for?(scope: unknown): {
      setDraft?: (text: string) => void
      focus?: () => void
      state?: { getSnapshot?: () => { readonly draft?: string; readonly phase?: string } }
    } | undefined
  }
}

/**
 * Resolve the owning `sessionId`'s `conversation` input facade from the Client Cordis context when available.
 * @param ctx - Client application context.
 * @param sessionId - Session owning the rendered explanation card.
 * @returns Scoped {@link ExplainComposerTarget} when the Session's `conversation` service is mounted, otherwise `null`.
 */
export function resolveSessionConversationTarget(
  ctx: Context,
  sessionId: SessionId,
): ExplainComposerTarget | null {
  try {
    const sessions = ctx.get('sessions') as ScopedSessionLookup | undefined
    const scope = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined
    if (scope === undefined) return null
    const conversation = scope.get('conversation') as ScopedConversationService | undefined
    if (typeof conversation?.input?.for !== 'function') return null
    const sessionInput = conversation.input.for(scope)
    if (typeof sessionInput?.setDraft !== 'function') return null
    const setDraft = sessionInput.setDraft.bind(sessionInput)
    const focus = typeof sessionInput.focus === 'function' ? sessionInput.focus.bind(sessionInput) : undefined
    return {
      readState() {
        const snap = sessionInput.state?.getSnapshot?.()
        return {
          draft: snap?.draft ?? '',
          ...(snap?.phase === undefined ? {} : { phase: snap.phase }),
        }
      },
      setDraft,
      ...(focus === undefined ? {} : { focus }),
    }
  } catch {
    // Unretained or closing sessions decline gracefully.
    return null
  }
}
