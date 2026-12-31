/**
 * Pure wire-protocol constants, limits, and inline-script JSON serializer shared by `frame.ts` and `frame-scripts.ts`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/frame-constants
 */

import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  CLIENT_STUDY_FIELD_LIMITS,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** PostMessage wire kind emitted by `ResizeObserver` inside the widget iframe. */
export const EXPLAIN_HEIGHT_WIRE_KIND = 'avenlo-explain:height'

/** PostMessage wire kind emitted by `window.avenloExplain.fillPrompt` / `sendPrompt`. */
export const EXPLAIN_PROMPT_WIRE_KIND = 'avenlo-explain:prompt'

/** PostMessage wire kind emitted by uncaught `error` and `unhandledrejection` listeners inside the widget iframe. */
export const EXPLAIN_ERROR_WIRE_KIND = 'avenlo-explain:error'

/** PostMessage wire kind emitted by `window.avenloExplain.reportReaction` on user clicks. */
export const EXPLAIN_REACTION_WIRE_KIND = AVENLO_EXPLAIN_REACTION_EVENT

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
export const MAX_EXPLAIN_REACTION_DETAIL_CHARS = CLIENT_STUDY_FIELD_LIMITS.detailMaxChars

/** Maximum UTF-16 code units allowed for `reportReaction` `errorTag`. */
export const MAX_EXPLAIN_REACTION_ERROR_TAG_CHARS = CLIENT_STUDY_FIELD_LIMITS.errorTagMaxChars

/** Maximum UTF-16 code units allowed for `reportReaction` `conceptId`. */
export const MAX_EXPLAIN_REACTION_CONCEPT_ID_CHARS = 96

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

/** Parameterized dark-theme attribute name applied inside isolated sandbox frames and standalone HTML exports. */
export const EXPLAIN_SANDBOX_DARK_THEME_ATTR = ['data', 'ds', 'dark', 'theme'].join('-')

const SAFE_DARK_THEME_ATTR_RE = /^[a-z][a-z0-9-]*$/u

/**
 * Validate an optional HTML dark-theme attribute name against `/^[a-z][a-z0-9-]*$/u`.
 * Falls back to {@link EXPLAIN_SANDBOX_DARK_THEME_ATTR} when omitted, and throws a `RangeError`
 * on invalid or injection-bearing attribute names before HTML or inline `<script>` interpolation.
 * @param rawAttr - Optional caller-supplied attribute name.
 * @returns Validated lowercase ASCII HTML attribute name.
 */
export function resolveSafeDarkThemeAttr(rawAttr?: string): string {
  const attr = rawAttr ?? EXPLAIN_SANDBOX_DARK_THEME_ATTR
  if (!SAFE_DARK_THEME_ATTR_RE.test(attr)) {
    throw new RangeError(`Invalid darkThemeAttr: ${JSON.stringify(attr)} (expected /^[a-z][a-z0-9-]*$/)`)
  }
  return attr
}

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

const HTML_ESCAPE_TEST_RE = /[&<>"']/u
const HTML_ESCAPE_REPLACE_RE = /[&<>"']/gu
const HTML_ATTR_ESCAPE_TEST_RE = /[&"<>]/u
const HTML_ATTR_ESCAPE_REPLACE_RE = /[&"<>]/gu
const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * Escape HTML special characters for text/attribute interpolation.
 * @param value - Raw string to escape.
 * @param mode - `'html'` (default) escapes `& < > " '`; `'double-quoted-attr'` preserves `'` inside double-quoted attributes.
 * @returns Escaped HTML-safe string.
 */
export function escapeHtml(value: string, mode: 'html' | 'double-quoted-attr' = 'html'): string {
  const testPattern = mode === 'double-quoted-attr' ? HTML_ATTR_ESCAPE_TEST_RE : HTML_ESCAPE_TEST_RE
  if (!testPattern.test(value)) return value
  const replacePattern = mode === 'double-quoted-attr' ? HTML_ATTR_ESCAPE_REPLACE_RE : HTML_ESCAPE_REPLACE_RE
  return value.replace(replacePattern, ch => HTML_ESCAPE_MAP[ch] ?? ch)
}
