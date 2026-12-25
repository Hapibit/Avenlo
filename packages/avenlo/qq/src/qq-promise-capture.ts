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
const NON_NEWLINE_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu
const QUESTION_RE = /[?？]|(?:吗|呢|么)[。！!~～\s]*$|(?:是不是|能不能|可不可以|好不好|行不行)/u
const NEGATION_RE = new RegExp(
  [
    '不答应|没答应|不会答应|别答应|不保证|没保证|不会保证|不敢保证|别保证',
    '|别拉钩|不算数|没说好|不是说好|不会陪|别承诺|不承诺|没承诺|不会承诺|不发誓|不会发誓|不一定',
    '|\\b(?:do\\s+not|will\\s+not|don[\'’]?t|won[\'’]?t|cannot|can[\'’]?t|never)\\s+promise\\b',
    '|\\bnot\\s+promising\\b',
  ].join(''),
  'iu',
)
const RETENTION_REFUSAL_RE = /别记|不要记|不许记|别保存|不要保存|\b(?:do\s+not|don['’]t)\s+(?:remember|save)\b/iu
const STACK_TRACE_RE = new RegExp(
  [
    '(?:^|\\n)\\s*at\\s+(?:async\\s+)?(?:[\\w$.<>]+\\s+\\([^)\\n]+:\\d+:\\d+\\)|(?:file:\\/\\/|https?:\\/\\/|\\/|[A-Za-z]:\\\\)\\S+:\\d+:\\d+)',
    '|(?:^|\\n)\\s*Traceback\\s+\\(most\\s+recent\\s+call\\s+last\\):',
    '|(?:^|\\n)\\s*File\\s+"[^"\\n]+",\\s+line\\s+\\d+',
    '|\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):\\s+[^\\n]+\\n\\s*at\\s+',
  ].join(''),
  'u',
)
const CODE_SYNTAX_RE = new RegExp(
  [
    '\\b(?:function|import|export|const|let|var|class|interface)\\b[\\s\\S]*\\{',
    '|(?:^|\\n)\\s*(?:function\\s+[A-Za-z_$][\\w$]*\\s*\\(',
    '|import\\s+[^\\n]+\\s+from\\s+[\'"]',
    '|(?:const|let|var)\\s+[\\w${}[\\],\\s]+\\s*=)',
  ].join(''),
  'u',
)
const MARKUP_DUMP_RE = new RegExp(
  [
    '<\\/[a-z][\\w:-]*\\s*>',
    '|<(?:div|span|script|style|html|body|head|pre|code|table|tr|td|svg|iframe|form|input|section|article)\\b[^>]*>',
  ].join(''),
  'iu',
)
const MULTILINE_CODE_INDICATOR_RE = new RegExp(
  [
    '[{}[\\];<>]|=>|^[ \\t]{2,}\\S',
    '|^\\s*(?:def\\s+|class\\s+|return\\s+|if\\s*\\(|for\\s*\\(|while\\s*\\(',
    '|\\/\\/|\\/\\*|#\\s|SELECT\\b|INSERT\\b|UPDATE\\b|DELETE\\b|CREATE\\b|\\$\\s',
    '|(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\\b)',
  ].join(''),
  'mu',
)
const EXPLICIT_PROMISE_RE = new RegExp(
  [
    '我答应你?|(?<![他她它谁])答应你|答应你的|我保证|我发誓|我承诺|说好了|一言为定|拉钩(?:上吊)?',
    '|(?:明天|今晚|后天|大后天|周末|周六|周日|下周|下礼拜|回头|下次|以后)一定(?:会)?(?:陪|帮|带|去|给|做|看|买|写|把|早睡|按时|记得|改|完成)',
    '|一定(?:会)?(?:陪你|帮你|带你|给你|记得|早睡|按时吃饭)',
    '|\\bi\\s+promise\\s+to\\s+\\S+',
    '|\\bi\\s+promise\\s+(?:i\\s+will|i[\'’]ll|we[\'’]ll)\\s+\\S+',
  ].join(''),
  'iu',
)

function looksLikeCodeOrMarkupDump(raw: string): boolean {
  if (raw.includes('```')) return true
  if (STACK_TRACE_RE.test(raw)) return true
  if (CODE_SYNTAX_RE.test(raw)) return true
  if (MARKUP_DUMP_RE.test(raw)) return true
  const nonEmptyLines = raw.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  if (nonEmptyLines.length > 3) {
    if (MULTILINE_CODE_INDICATOR_RE.test(raw)) return true
    const kvLines = nonEmptyLines.filter(line => /^[A-Za-z_][\w.-]*\s*[:=]\s*\S+/u.test(line)).length
    if (kvLines >= 2) return true
  }
  return false
}

/** Payload passed to `QqTurnPipelineDeps.recordOwnerPromise`. */
export interface OwnerQqPromiseInput {
  readonly text: string
  readonly nowMs: number
  readonly messageId?: string | undefined
}

/** Optional `avenloCompanion` commitment persistence API (`recordVoiceCommitment` is the public Cordis method). */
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
}

/**
 * Extract an explicit owner commitment/promise from a QQ DM message.
 * Rejects questions, negations, explicit retention refusals, secret-like credentials,
 * code/stack/HTML dumps, and fragments shorter than 6 meaningful characters.
 * @param text - Raw owner QQ message text.
 * @returns Trimmed promise text (`<= 280` chars) or `null` when not an explicit promise.
 */
export function extractOwnerQqPromise(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const stripped = text.replace(INVISIBLE_CTRL_RE, '').replace(NON_NEWLINE_CTRL_RE, ' ').trim()
  if (stripped.length === 0) return null
  const strippedNfkc = stripped.normalize('NFKC')
  if (looksLikeCodeOrMarkupDump(stripped) || looksLikeCodeOrMarkupDump(strippedNfkc)) return null
  const cleaned = stripped.replace(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return null
  const normalized = cleaned.normalize('NFKC')
  if (looksLikeSecretText(cleaned)) return null
  if (RETENTION_REFUSAL_RE.test(cleaned) || RETENTION_REFUSAL_RE.test(normalized)) return null
  if (QUESTION_RE.test(cleaned) || QUESTION_RE.test(normalized)) return null
  if (NEGATION_RE.test(cleaned) || NEGATION_RE.test(normalized)) return null
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  if (meaningfulCount < MIN_PROMISE_MEANINGFUL_CHARS) return null
  if (!EXPLICIT_PROMISE_RE.test(cleaned) && !EXPLICIT_PROMISE_RE.test(normalized)) return null
  return sliceUtf16Safe(cleaned, MAX_PROMISE_CHARS).trimEnd()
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
 * Create a non-blocking owner promise recorder bridged to `avenloCompanion.recordVoiceCommitment`.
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
      : null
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
