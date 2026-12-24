/**
 * Explicit QQ owner commitment/promise extraction and non-blocking companion persistence.
 *
 * @module packages/avenlo/qq/src/qq-promise-capture.ts
 */

import { looksLikeSecretText } from './owner-memory-bridge.ts'
import {
  sliceUtf16Safe,
  type InboundQqMessage,
  type LoggerLike,
  type QqTurnPrincipal,
} from './types.ts'

const MIN_PROMISE_MEANINGFUL_CHARS = 6
const MAX_PROMISE_CHARS = 280
const INVISIBLE_CTRL_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\uFEFF]/gu
const QUESTION_RE = /[?？]|(?:吗|呢|么)[。！!~～\s]*$|(?:是不是|能不能|可不可以|好不好|行不行)/u
const NEGATION_RE = new RegExp(
  [
    '不答应|没答应|不会答应|别答应|不保证|没保证|不敢保证|别保证|别拉钩|不算数|没说好|不会陪|别承诺|不承诺',
    '|\\b(?:don[\'’]?t|won[\'’]?t|cannot|can[\'’]?t|never)\\s+promise\\b',
    '|\\bnot\\s+promising\\b',
  ].join(''),
  'iu',
)
const EXPLICIT_PROMISE_RE = new RegExp(
  [
    '(?:^|[，,。！!；;\\s])(?:我答应你?|我保证|我发誓|我承诺|说好了|一言为定|拉钩(?:上吊)?',
    '|明天一定|今晚一定|后天一定|周末一定|下周一定|回头一定|下次一定(?:陪|帮|带|去|给|做|看|买|写)',
    '|一定(?:陪你|帮你|带你|给你|记得))',
    '|\\bi\\s+promise\\s+to\\s+\\S+',
    '|\\bi\\s+promise\\s+(?:i\\s+will|i[\'’]ll|we[\'’]ll)\\s+\\S+',
  ].join(''),
  'iu',
)

/** Payload passed to `QqTurnPipelineDeps.recordOwnerPromise`. */
export interface OwnerQqPromiseInput {
  readonly text: string
  readonly nowMs: number
  readonly messageId?: string | undefined
}

/** Optional `avenloCompanion` commitment persistence methods (`recordVoiceCommitment` is the live Cordis API). */
export interface CompanionPromiseHost {
  recordVoiceCommitment?(
    input: {
      readonly sessionId: string
      readonly text: string
      readonly callId?: string
      readonly at?: number
      readonly source?: string
    },
    signal?: AbortSignal,
  ): Promise<boolean>
  recordVoicePromise?(
    input: {
      readonly sessionId: string
      readonly text: string
      readonly callId?: string
      readonly at?: number
      readonly source?: string
    },
    signal?: AbortSignal,
  ): Promise<boolean>
}

/**
 * Extract an explicit owner commitment/promise from a QQ DM message.
 * Rejects questions (`?`/`？`/`吗`/`呢`), negations (`不答应`/`没答应`/`别保证`),
 * secret-like credentials, and fragments shorter than 6 meaningful characters.
 * @param text - Raw owner QQ message text.
 * @returns Trimmed promise text (`<= 280` chars) or `null` when not an explicit promise.
 */
export function extractOwnerQqPromise(text: string): string | null {
  const cleaned = text.replace(INVISIBLE_CTRL_RE, '').replace(/\s+/gu, ' ').trim()
  if (!cleaned) return null
  if (looksLikeSecretText(cleaned)) return null
  const normalized = cleaned.normalize('NFKC')
  if (QUESTION_RE.test(cleaned) || QUESTION_RE.test(normalized)) return null
  if (NEGATION_RE.test(normalized)) return null
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  if (meaningfulCount < MIN_PROMISE_MEANINGFUL_CHARS) return null
  if (!EXPLICIT_PROMISE_RE.test(cleaned) && !EXPLICIT_PROMISE_RE.test(normalized)) return null
  return sliceUtf16Safe(cleaned, MAX_PROMISE_CHARS)
}

/**
 * Inspect an inbound batch strictly for verified `owner_main` + `owner_trusted` turns and dispatch
 * any explicit owner promises to `recordOwnerPromise` without throwing or blocking QQ replies.
 * @param params - Batch, security principal, owner-revocation guard, callback, clock, and logger.
 */
export function captureOwnerQqPromises(params: {
  readonly batch: readonly InboundQqMessage[]
  readonly principal: QqTurnPrincipal
  readonly isOwnerRevoked: () => boolean
  readonly recordOwnerPromise?: ((input: OwnerQqPromiseInput) => void | Promise<unknown>) | undefined
  readonly nowMs: number
  readonly log?: LoggerLike | undefined
}): void {
  if (
    !params.recordOwnerPromise
    || params.principal.lens !== 'owner_main'
    || params.principal.batchTrust !== 'owner_trusted'
    || params.isOwnerRevoked()
  ) {
    return
  }
  for (const msg of params.batch) {
    if (params.isOwnerRevoked()) return
    const promiseText = extractOwnerQqPromise(msg.text)
    if (!promiseText) continue
    try {
      const maybePromise = params.recordOwnerPromise({
        text: promiseText,
        nowMs: msg.receivedAtMs || params.nowMs,
        ...(msg.messageId.trim() ? { messageId: msg.messageId.trim() } : {}),
      })
      if (maybePromise && typeof maybePromise.then === 'function') {
        void maybePromise.then(undefined, (err: unknown) => {
          params.log?.warn?.(
            `[avenlo-qq] owner promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      }
    } catch (err) {
      params.log?.warn?.(
        `[avenlo-qq] owner promise capture failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}

/**
 * Create a non-blocking owner promise recorder bridged to `avenloCompanion.recordVoiceCommitment`
 * (with graceful fallback to `recordVoicePromise` for minimal test doubles).
 * @param getCompanion - Lazy reader returning the optional `avenloCompanion` service.
 * @param log - Optional scoped logger.
 * @returns Fire-and-forget promise recorder safe for `QqTurnPipelineDeps.recordOwnerPromise`.
 */
export function createCompanionPromiseRecorder(
  getCompanion: () => CompanionPromiseHost | undefined,
  log?: LoggerLike,
): (input: OwnerQqPromiseInput) => void {
  return (input) => {
    const companion = getCompanion()
    const recordFn = typeof companion?.recordVoiceCommitment === 'function'
      ? companion.recordVoiceCommitment.bind(companion)
      : (typeof companion?.recordVoicePromise === 'function'
        ? companion.recordVoicePromise.bind(companion)
        : null)
    if (!recordFn) return
    const payload = {
      sessionId: 'avenlo-qq:owner_main',
      text: input.text,
      at: input.nowMs,
      source: 'qq_owner_dm',
      ...(input.messageId ? { callId: `qq:${input.messageId}` } : {}),
    }
    try {
      void recordFn(payload).then(undefined, (err: unknown) => {
        log?.warn?.(
          `[avenlo-qq] companion commitment write skipped: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    } catch (err) {
      log?.warn?.(
        `[avenlo-qq] companion commitment write skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
