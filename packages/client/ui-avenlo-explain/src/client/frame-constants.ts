/**
 * Pure wire-protocol constants, limits, and inline-script JSON serializer shared by `frame.ts` and `frame-scripts.ts`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/frame-constants
 */

/** PostMessage wire kind emitted by `ResizeObserver` inside the widget iframe. */
export const EXPLAIN_HEIGHT_WIRE_KIND = 'avenlo-explain:height'

/** PostMessage wire kind emitted by `window.avenloExplain.fillPrompt` / `sendPrompt`. */
export const EXPLAIN_PROMPT_WIRE_KIND = 'avenlo-explain:prompt'

/** PostMessage wire kind emitted by uncaught `error` and `unhandledrejection` listeners inside the widget iframe. */
export const EXPLAIN_ERROR_WIRE_KIND = 'avenlo-explain:error'

/** PostMessage wire kind emitted by `window.avenloExplain.reportReaction` on user clicks. */
export const EXPLAIN_REACTION_WIRE_KIND = 'avenlo-explain:reaction'

/** PostMessage wire kind emitted by `window.avenloExplain.setState` or automatic DOM state capture. */
export const EXPLAIN_STATE_WIRE_KIND = 'avenlo-explain:state'

/** PostMessage wire kind pushed from host to restore a preserved state snapshot into the widget iframe. */
export const EXPLAIN_RESTORE_STATE_WIRE_KIND = 'avenlo-explain:restore'

/** Maximum number of parameter entries preserved in an {@link ExplainStateSnapshot}. */
export const MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS = 16

/** Maximum number of interactive DOM control values preserved in an {@link ExplainStateSnapshot}. */
export const MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS = 32

/** Maximum UTF-16 code units preserved per DOM control key in an {@link ExplainStateSnapshot}. */
export const MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS = 80

/** Maximum UTF-16 code units preserved per DOM control string value in an {@link ExplainStateSnapshot}. */
export const MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS = 200

/** PostMessage wire kind pushed from host to force a fresh height measurement after fullscreen exit or wake. */
export const EXPLAIN_MEASURE_WIRE_KIND = 'avenlo-explain:measure'

/** PostMessage wire kind pushed from host when entering or leaving fullscreen lab mode. */
export const EXPLAIN_EXPAND_WIRE_KIND = 'avenlo-explain:expand'

/** PostMessage wire kind emitted when Escape is pressed inside the widget iframe. */
export const EXPLAIN_ESCAPE_WIRE_KIND = 'avenlo-explain:escape'

/** Maximum UTF-16 code units allowed for `reportReaction` `topic`. */
export const MAX_EXPLAIN_REACTION_TOPIC_CHARS = 32

/** Maximum UTF-16 code units allowed for `reportReaction` `detail`. */
export const MAX_EXPLAIN_REACTION_DETAIL_CHARS = 160

/** Maximum UTF-16 code units allowed for `setState` / live state summaries. */
export const MAX_EXPLAIN_STATE_SUMMARY_CHARS = 500

/** Minimum throttle window in milliseconds between live state updates. */
export const EXPLAIN_STATE_THROTTLE_MS = 300

/** Maximum UTF-16 code units allowed per runtime error `message`. */
export const MAX_EXPLAIN_ERROR_MESSAGE_CHARS = 400

/** Maximum UTF-16 code units allowed per runtime error `stack`. */
export const MAX_EXPLAIN_ERROR_STACK_CHARS = 800

/** Maximum unique runtime errors reported per iframe document load. */
export const MAX_EXPLAIN_ERROR_REPORTS = 5

/** PostMessage wire kind pushed from the host to update iframe CSS variables and scheme in place. */
export const EXPLAIN_THEME_WIRE_KIND = 'avenlo-explain-theme'

/** PostMessage wire kind pushed from the host to sync throttled HTML previews during streaming. */
export const EXPLAIN_STREAM_UPDATE_WIRE_KIND = 'avenlo-explain:stream-update'

const SAFE_INLINE_JSON_ESCAPE_RE = /[<>/\u2028\u2029]/gu
const SAFE_INLINE_JSON_ESCAPES: Readonly<Record<string, string>> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '/': '\\u002f',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

/**
 * Serialize a value as an inline `<script>`-safe JSON literal escaping HTML/script-closing sequences and line separators.
 * @param value - JSON-serializable runtime value.
 * @returns Escaped JSON string safe to embed inside `<script>...</script>`.
 */
export function serializeSafeInlineJson(value: unknown): string {
  const serialized = JSON.stringify(value)
  if (!SAFE_INLINE_JSON_ESCAPE_RE.test(serialized)) return serialized
  SAFE_INLINE_JSON_ESCAPE_RE.lastIndex = 0
  return serialized.replace(SAFE_INLINE_JSON_ESCAPE_RE, ch => SAFE_INLINE_JSON_ESCAPES[ch] ?? ch)
}
