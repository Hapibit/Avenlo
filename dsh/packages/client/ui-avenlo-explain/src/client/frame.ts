/**
 * Pure sandboxed document builder, strict offline CSP constants, and host theme CSS variable resolver.
 * Never grants `allow-same-origin` and blocks all external network origins.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/frame
 */

import type { ExplainWidgetMeta } from '@deepseek-ai/dsh-avenlo-explain/types'
import { buildExplainMathRuntimeScript } from './math-runtime.ts'

/** Wire tool name matched by `explainWidgetDefinition` and `tool.call.toolview`. */
export const EXPLAIN_WIDGET_TOOL_NAME = 'avenlo_explain_widget'

/** Sandbox attribute enforced on every explanation widget iframe (never includes `allow-same-origin`). */
export const EXPLAIN_FRAME_SANDBOX = 'allow-scripts'

/** Strict offline inline Content-Security-Policy embedded into every widget iframe document. */
export const EXPLAIN_OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
  + "img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'"

/** Outer shell Content-Security-Policy blocking child-frame navigation to any external/network or blob/data URL. */
export const EXPLAIN_SHELL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src about:; form-action 'none'"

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

/** Allowed semantic reaction kinds reported from an explanation widget. */
export const EXPLAIN_REACTION_KINDS = ['explored', 'aha', 'confused'] as const

/** Union of allowed semantic reaction kinds (`'explored' | 'aha' | 'confused'`). */
export type ExplainReactionKind = (typeof EXPLAIN_REACTION_KINDS)[number]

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

/** Minimum clamped iframe height in CSS pixels. */
export const MIN_FRAME_HEIGHT_PX = 120

/** Maximum clamped inline iframe height in CSS pixels avoiding clipped trees/diagrams while bounding chat growth. */
export const MAX_FRAME_HEIGHT_PX = 960

/** Default initial iframe height in CSS pixels before the first `ResizeObserver` measurement arrives. */
export const DEFAULT_FRAME_HEIGHT_PX = 480

const HOST_THEME_TOKENS: readonly (readonly [string, string])[] = [
  ['fg', '--dsw-alias-label-primary'],
  ['bg', '--dsw-alias-bg-layer-1'],
  ['surface', '--dsw-alias-bg-base'],
  ['muted', '--dsw-alias-label-secondary'],
  ['border', '--dsw-alias-border-l2'],
  ['primary', '--dsw-alias-brand-primary-new-colorprimary-new-color'],
  ['primary-fg', '--dsw-alias-label-primary-inverted'],
]

/** Resolved host theme variables and color scheme injected into a widget document. */
export interface ExplainResolvedTheme {
  /** Sanitized CSS variable map keyed by logical token name. */
  readonly vars: Readonly<Record<string, string>>
  /** Active host color scheme. */
  readonly colorScheme: 'light' | 'dark'
}

/** PostMessage wire payload pushed from host to widget iframe on theme or token updates. */
export interface ExplainThemeMessage {
  /** Fixed discriminator matching {@link EXPLAIN_THEME_WIRE_KIND}. */
  readonly type: typeof EXPLAIN_THEME_WIRE_KIND
  /** Sanitized `--avenlo-explain-*` CSS custom properties for `:root`. */
  readonly tokens: Readonly<Record<string, string>>
  /** Active host color scheme. */
  readonly colorScheme: 'light' | 'dark'
}

/** Sanitized parameter payload recorded inside an {@link ExplainStateSnapshot}. */
export type ExplainStateSnapshotParams = string | Readonly<Record<string, string | number | boolean>>

/** Sanitized interactive DOM control values captured inside an {@link ExplainStateSnapshot}. */
export type ExplainStateControlsSnapshot = Readonly<Record<string, string | boolean>>

/** Structured widget state snapshot preserved across LRU sleep/wake cycles and standalone HTML exports. */
export interface ExplainStateSnapshot {
  /** Sanitized single-line summary string (`<= 500` chars). */
  readonly summary: string
  /** Optional sanitized step label or index passed to `window.avenloExplain.setState`. */
  readonly step?: string | number
  /** Optional sanitized parameter text or key/value map passed to `window.avenloExplain.setState`. */
  readonly params?: ExplainStateSnapshotParams
  /** Optional captured interactive DOM control values (`input` / `select` / `textarea`) for automatic restore. */
  readonly controls?: ExplainStateControlsSnapshot
}

/** PostMessage wire payload pushed from host to widget iframe to restore a preserved state snapshot. */
export interface ExplainRestoreMessage {
  /** Fixed discriminator matching {@link EXPLAIN_RESTORE_STATE_WIRE_KIND}. */
  readonly type: typeof EXPLAIN_RESTORE_STATE_WIRE_KIND
  /** Sanitized state snapshot to apply inside the sandboxed frame. */
  readonly snapshot: ExplainStateSnapshot
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read a streamed or settled widget `title` from raw JSON tool arguments when available.
 * @param rawJson - Raw JSON arguments string from `tool/call` or streaming deltas.
 * @param fallback - Fallback title when `rawJson` is incomplete or lacks `title`.
 * @returns Trimmed title or `fallback`.
 */
export function readStreamedWidgetTitle(rawJson: string | undefined, fallback: string): string {
  if (rawJson === undefined || rawJson.trim().length === 0) return fallback
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (
      parsed !== null
      && typeof parsed === 'object'
      && 'title' in parsed
      && typeof parsed.title === 'string'
      && parsed.title.trim().length > 0
    ) {
      return parsed.title.trim()
    }
  } catch {
    // Partial JSON during argument streaming falls back cleanly.
  }
  return fallback
}

/**
 * Narrow an arbitrary `tool/result` `meta` payload to a validated {@link ExplainWidgetMeta} record.
 * @param raw - Recorded `block.meta` value from a settled `ToolResultNode`.
 * @returns Validated metadata object, or `null` when absent or malformed.
 */
export function parseExplainWidgetMeta(raw: unknown): ExplainWidgetMeta | null {
  if (!isPlainRecord(raw)) return null
  if (raw.kind !== 'avenlo-explain') return null
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) return null
  if (typeof raw.html !== 'string' || raw.html.trim().length === 0) return null
  if (typeof raw.sizeBytes !== 'number' || !Number.isFinite(raw.sizeBytes) || raw.sizeBytes < 0) return null
  const summary = typeof raw.summary === 'string' && raw.summary.trim().length > 0 ? raw.summary : undefined
  const preferredHeight = typeof raw.preferredHeight === 'number' && Number.isFinite(raw.preferredHeight)
    ? clampFrameHeight(raw.preferredHeight)
    : undefined
  return {
    kind: 'avenlo-explain',
    title: raw.title,
    ...(summary === undefined ? {} : { summary }),
    html: raw.html,
    ...(preferredHeight === undefined ? {} : { preferredHeight }),
    sizeBytes: raw.sizeBytes,
  }
}

/**
 * Clamp a candidate pixel height into `[MIN_FRAME_HEIGHT_PX, MAX_FRAME_HEIGHT_PX]`.
 * @param candidate - Reported or requested height in pixels.
 * @returns Bounded integer pixel height.
 */
export function clampFrameHeight(candidate: number): number {
  if (!Number.isFinite(candidate)) return DEFAULT_FRAME_HEIGHT_PX
  return Math.min(MAX_FRAME_HEIGHT_PX, Math.max(MIN_FRAME_HEIGHT_PX, Math.round(candidate)))
}

/**
 * Strip unsafe characters from a computed CSS custom property value before interpolating into `:root`.
 * @param rawValue - Raw string returned by `getComputedStyle(document.body).getPropertyValue(...)`.
 * @returns Sanitized CSS token value, or `""` when unsafe/empty.
 */
export function sanitizeCssTokenValue(rawValue: string): string {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0 || trimmed.length > 160) return ''
  if (/[;{}<>\\"']/u.test(trimmed) || /url\s*\(/iu.test(trimmed)) return ''
  return trimmed
}

/**
 * Read current host light/dark mode and `--dsw-alias-*` CSS variables from `document.body`.
 * Safe to invoke in `jsdom` or headless environments.
 * @returns Resolved theme palette and `light` | `dark` scheme.
 */
export function resolveHostExplainTheme(): ExplainResolvedTheme {
  const bodyEl = typeof document === 'undefined' ? null : document.querySelector('body')
  if (bodyEl === null) {
    return { vars: {}, colorScheme: 'light' }
  }
  const computed = getComputedStyle(bodyEl)
  const vars: Record<string, string> = {}
  for (const [shortKey, hostVar] of HOST_THEME_TOKENS) {
    const cleaned = sanitizeCssTokenValue(computed.getPropertyValue(hostVar))
    if (cleaned.length > 0) {
      vars[shortKey] = cleaned
    }
  }
  const rawScheme = computed.colorScheme || ''
  let colorScheme: 'light' | 'dark' = 'light'
  if (rawScheme.includes('dark') && !rawScheme.includes('light')) {
    colorScheme = 'dark'
  } else if (rawScheme.includes('light') && !rawScheme.includes('dark')) {
    colorScheme = 'light'
  } else if (
    bodyEl.hasAttribute('data-ds-dark-theme')
    || document.documentElement.getAttribute('data-theme') === 'dark'
    || document.documentElement.classList.contains('dark')
  ) {
    colorScheme = 'dark'
  } else if (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches) {
    colorScheme = 'dark'
  }
  return { vars, colorScheme }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

/** Options for {@link buildExplainFrameDoc}. */
export interface BuildExplainFrameDocOptions {
  /** Validated inline HTML body. */
  readonly html: string
  /** Correlation token echoed in height, state, reaction, and prompt bridge messages. */
  readonly token: string
  /** Bridged host theme variables and scheme. */
  readonly theme: ExplainResolvedTheme
}

/**
 * Resolve sanitized `--avenlo-explain-*` CSS custom property key/value pairs from a host theme.
 * @param theme - Host color scheme and raw resolved variables.
 * @returns Sanitized token map ready for `:root` injection or `postMessage`.
 */
export function buildExplainThemeTokens(theme: ExplainResolvedTheme): Record<string, string> {
  const fallbackFg = theme.colorScheme === 'dark' ? '#e5e7eb' : '#111827'
  const fallbackBg = theme.colorScheme === 'dark' ? '#1f2937' : '#ffffff'
  const fallbackMuted = theme.colorScheme === 'dark' ? '#9ca3af' : '#6b7280'
  const fallbackBorder = theme.colorScheme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(17,24,39,0.14)'
  const fallbackPrimary = '#3b82f6'
  const fallbackPrimaryFg = '#ffffff'

  const resolveVar = (raw: string | undefined, fallback: string): string => {
    if (typeof raw !== 'string') return fallback
    const cleaned = sanitizeCssTokenValue(raw)
    return cleaned.length > 0 ? cleaned : fallback
  }

  return {
    '--avenlo-explain-fg': resolveVar(theme.vars.fg, fallbackFg),
    '--avenlo-explain-bg': resolveVar(theme.vars.bg, fallbackBg),
    '--avenlo-explain-surface': resolveVar(theme.vars.surface, fallbackBg),
    '--avenlo-explain-muted': resolveVar(theme.vars.muted, fallbackMuted),
    '--avenlo-explain-border': resolveVar(theme.vars.border, fallbackBorder),
    '--avenlo-explain-primary': resolveVar(theme.vars.primary, fallbackPrimary),
    '--avenlo-explain-primary-fg': resolveVar(theme.vars['primary-fg'], fallbackPrimaryFg),
  }
}

/**
 * Create a {@link ExplainThemeMessage} payload for live host-to-iframe theme updates.
 * @param theme - Latest resolved host theme.
 * @returns PostMessage payload matching the `avenlo-explain-theme` contract.
 */
export function createExplainThemeMessage(theme: ExplainResolvedTheme): ExplainThemeMessage {
  return {
    type: EXPLAIN_THEME_WIRE_KIND,
    tokens: buildExplainThemeTokens(theme),
    colorScheme: theme.colorScheme,
  }
}

/**
 * Create an {@link ExplainRestoreMessage} payload for re-injecting a preserved state snapshot into a woken iframe.
 * @param snapshot - Sanitized state snapshot captured prior to sleep eviction.
 * @returns PostMessage payload matching the `avenlo-explain:restore` contract.
 */
export function createExplainRestoreMessage(snapshot: ExplainStateSnapshot): ExplainRestoreMessage {
  return {
    type: EXPLAIN_RESTORE_STATE_WIRE_KIND,
    snapshot,
  }
}

/**
 * Assemble the complete `srcDoc` HTML document for an explanation widget iframe, injecting:
 * 1. Strict offline inline CSP (`EXPLAIN_OFFLINE_CSP`),
 * 2. Bridged light/dark CSS custom properties (`--avenlo-explain-*`),
 * 3. Live `avenlo-explain-theme` parent-message listener for reload-free theme sync,
 * 4. Pre-body `error` and `unhandledrejection` listeners (capped at 5 unique reports per load),
 * 5. Frozen `window.avenloExplain = { fillPrompt, sendPrompt, reportReaction, setState }` + DOM fallback,
 * 6. Automatic `ResizeObserver` height reporting on `documentElement` + `body` (`+4px` subpixel safety) and `avenlo-explain:measure`.
 * @param options - Inline HTML fragment, frame token, and resolved host theme.
 * @returns Complete HTML document string for `<iframe srcDoc={...}>`.
 */
export function buildExplainFrameDoc(options: BuildExplainFrameDocOptions): string {
  const { theme, token } = options
  const tokens = buildExplainThemeTokens(theme)
  const customProps = [
    ...Object.entries(tokens).map(([name, value]) => `${name}: ${value};`),
    `color-scheme: ${theme.colorScheme};`,
  ].join(' ')

  const tokenLiteral = JSON.stringify(token).replace(/</gu, '\\u003c')
  const heightKindLiteral = JSON.stringify(EXPLAIN_HEIGHT_WIRE_KIND)
  const promptKindLiteral = JSON.stringify(EXPLAIN_PROMPT_WIRE_KIND)
  const errorKindLiteral = JSON.stringify(EXPLAIN_ERROR_WIRE_KIND)
  const reactionKindLiteral = JSON.stringify(EXPLAIN_REACTION_WIRE_KIND)
  const stateKindLiteral = JSON.stringify(EXPLAIN_STATE_WIRE_KIND)
  const restoreKindLiteral = JSON.stringify(EXPLAIN_RESTORE_STATE_WIRE_KIND)
  const measureKindLiteral = JSON.stringify(EXPLAIN_MEASURE_WIRE_KIND)
  const expandKindLiteral = JSON.stringify(EXPLAIN_EXPAND_WIRE_KIND)
  const escapeKindLiteral = JSON.stringify(EXPLAIN_ESCAPE_WIRE_KIND)
  const themeKindLiteral = JSON.stringify(EXPLAIN_THEME_WIRE_KIND)

  const bridgeScript = [
    '(function () {',
    `  var TOKEN = ${tokenLiteral};`,
    `  var THEME_KIND = ${themeKindLiteral};`,
    `  var ERROR_KIND = ${errorKindLiteral};`,
    `  var REACTION_KIND = ${reactionKindLiteral};`,
    `  var STATE_KIND = ${stateKindLiteral};`,
    `  var RESTORE_KIND = ${restoreKindLiteral};`,
    `  var MAX_STATE_CHARS = ${String(MAX_EXPLAIN_STATE_SUMMARY_CHARS)};`,
    `  var MAX_PARAM_KEYS = ${String(MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS)};`,
    `  var MAX_CONTROL_KEYS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS)};`,
    `  var MAX_CONTROL_KEY_CHARS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS)};`,
    `  var MAX_CONTROL_VAL_CHARS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS)};`,
    `  var STATE_THROTTLE_MS = ${String(EXPLAIN_STATE_THROTTLE_MS)};`,
    '  var userActivation = typeof navigator !== "undefined" && navigator.userActivation',
    '    && typeof navigator.userActivation.isActive === "boolean" ? navigator.userActivation : null;',
    '  var seenErrors = Object.create(null);',
    '  var errorCount = 0;',
    '  function cleanSingleLine(raw) {',
    '    var out = "";',
    '    for (var i = 0; i < raw.length; i++) {',
    '      var c = raw.charCodeAt(i);',
    '      if (c === 9 || c === 10 || c === 13) out += " ";',
    '      else if (c >= 32 && c !== 127) out += raw.charAt(i);',
    '    }',
    '    return out.replace(/\\s+/g, " ").trim();',
    '  }',
    '  function postRuntimeError(sourceKind, rawMsg, rawLine, rawCol, rawStack) {',
    `    if (errorCount >= ${String(MAX_EXPLAIN_ERROR_REPORTS)}) return;`,
    '    var msg = typeof rawMsg === "string" && rawMsg.trim().length > 0',
    `      ? rawMsg.trim().slice(0, ${String(MAX_EXPLAIN_ERROR_MESSAGE_CHARS)}) : "Runtime error";`,
    '    var hasLine = typeof rawLine === "number" && isFinite(rawLine) && rawLine >= 0;',
    '    var hasCol = typeof rawCol === "number" && isFinite(rawCol) && rawCol >= 0;',
    '    var lineno = hasLine ? Math.trunc(rawLine) : 0;',
    '    var colno = hasCol ? Math.trunc(rawCol) : 0;',
    '    var dedupKey = sourceKind + "|" + msg + "|" + lineno + "|" + colno;',
    '    if (seenErrors[dedupKey]) return;',
    '    seenErrors[dedupKey] = true;',
    '    errorCount += 1;',
    '    var stack = typeof rawStack === "string" && rawStack.trim().length > 0',
    `      ? rawStack.slice(0, ${String(MAX_EXPLAIN_ERROR_STACK_CHARS)}) : undefined;`,
    '    parent.postMessage({',
    '      type: ERROR_KIND,',
    '      token: TOKEN,',
    '      sourceKind: sourceKind,',
    '      message: msg,',
    '      line: hasLine ? lineno : undefined,',
    '      col: hasCol ? colno : undefined,',
    '      stack: stack',
    '    }, "*");',
    '  }',
    '  window.addEventListener("error", function (event) {',
    '    var errObj = event && event.error;',
    '    var rawMsg = event && typeof event.message === "string" && event.message.length > 0',
    '      ? event.message',
    '      : (errObj && typeof errObj.message === "string" ? errObj.message : "Script error");',
    '    var rawStack = errObj && typeof errObj.stack === "string" ? errObj.stack : undefined;',
    '    postRuntimeError("error", rawMsg, event && event.lineno, event && event.colno, rawStack);',
    '  });',
    '  window.addEventListener("unhandledrejection", function (event) {',
    '    var reason = event ? event.reason : undefined;',
    '    var rawMsg = "Unhandled promise rejection";',
    '    var rawStack = undefined;',
    '    if (typeof reason === "string" && reason.length > 0) {',
    '      rawMsg = reason;',
    '    } else if (reason && typeof reason === "object") {',
    '      if (typeof reason.message === "string" && reason.message.length > 0) {',
    '        rawMsg = reason.message;',
    '      } else {',
    '        try { rawMsg = String(reason); } catch (_err) {}',
    '      }',
    '      if (typeof reason.stack === "string") rawStack = reason.stack;',
    '    }',
    '    postRuntimeError("unhandledrejection", rawMsg, undefined, undefined, rawStack);',
    '  });',
    '  var hasExplicitState = false;',
    '  var restoringDom = false;',
    '  var lastStateSentAt = -Infinity;',
    '  var lastPostedState = "";',
    '  var lastPostedSnapshotJson = "";',
    '  var latestSnapshot = null;',
    '  var pendingRestoreSnapshot = null;',
    '  var pendingState = null;',
    '  var pendingSnapshot = null;',
    '  var stateTimer = null;',
    '  function cloneSnapshot(snap) {',
    '    if (!snap || typeof snap !== "object") return null;',
    '    var out = { summary: snap.summary };',
    '    if (snap.step !== undefined) out.step = snap.step;',
    '    if (typeof snap.params === "string") {',
    '      out.params = snap.params;',
    '    } else if (snap.params && typeof snap.params === "object" && !Array.isArray(snap.params)) {',
    '      var cp = {};',
    '      var pk = Object.keys(snap.params);',
    '      for (var i = 0; i < pk.length; i++) cp[pk[i]] = snap.params[pk[i]];',
    '      out.params = cp;',
    '    }',
    '    if (snap.controls && typeof snap.controls === "object" && !Array.isArray(snap.controls)) {',
    '      var cc = {};',
    '      var ck = Object.keys(snap.controls);',
    '      for (var j = 0; j < ck.length; j++) cc[ck[j]] = snap.controls[ck[j]];',
    '      out.controls = cc;',
    '    }',
    '    return out;',
    '  }',
    '  function getControlKey(el, index) {',
    '    var tag = (el.tagName || "").toLowerCase();',
    '    var type = tag === "input" ? String(el.type || "text").toLowerCase() : tag;',
    '    if (el.id) return ("id:" + cleanSingleLine(String(el.id))).slice(0, MAX_CONTROL_KEY_CHARS);',
    '    if (type === "radio" && el.name) {',
    '      return ("radio:" + cleanSingleLine(String(el.name)) + ":" + cleanSingleLine(String(el.value || ""))).slice(0, MAX_CONTROL_KEY_CHARS);',
    '    }',
    '    if (el.name) return ("name:" + cleanSingleLine(String(el.name))).slice(0, MAX_CONTROL_KEY_CHARS);',
    '    return "idx:" + String(index);',
    '  }',
    '  function collectDomControlSnapshot() {',
    '    var root = document.body || document.documentElement;',
    '    if (!root || typeof root.querySelectorAll !== "function") return undefined;',
    '    var controls = root.querySelectorAll("input, select, textarea");',
    '    var out = {};',
    '    var count = 0;',
    '    for (var ci = 0; ci < controls.length && count < MAX_CONTROL_KEYS; ci++) {',
    '      var el = controls[ci];',
    '      var tag = (el.tagName || "").toLowerCase();',
    '      var type = tag === "input" ? String(el.type || "text").toLowerCase() : tag;',
    '      if (type === "hidden" || type === "button" || type === "submit" || type === "reset" || type === "file" || type === "password") continue;',
    '      var key = getControlKey(el, ci);',
    '      if (!key) continue;',
    '      if (type === "checkbox" || type === "radio") {',
    '        out[key] = Boolean(el.checked);',
    '        count += 1;',
    '      } else {',
    '        out[key] = String(el.value === undefined || el.value === null ? "" : el.value).slice(0, MAX_CONTROL_VAL_CHARS);',
    '        count += 1;',
    '      }',
    '    }',
    '    return count > 0 ? out : undefined;',
    '  }',
    '  function applyDomControlSnapshot(controlsMap) {',
    '    if (!controlsMap || typeof controlsMap !== "object" || Array.isArray(controlsMap)) return false;',
    '    var root = document.body || document.documentElement;',
    '    if (!root || typeof root.querySelectorAll !== "function") return false;',
    '    var controls = root.querySelectorAll("input, select, textarea");',
    '    var applied = false;',
    '    restoringDom = true;',
    '    try {',
    '      for (var ci = 0; ci < controls.length; ci++) {',
    '        var el = controls[ci];',
    '        var tag = (el.tagName || "").toLowerCase();',
    '        var type = tag === "input" ? String(el.type || "text").toLowerCase() : tag;',
    '        if (type === "hidden" || type === "button" || type === "submit" || type === "reset" || type === "file" || type === "password") continue;',
    '        var key = getControlKey(el, ci);',
    '        if (!Object.prototype.hasOwnProperty.call(controlsMap, key)) continue;',
    '        var saved = controlsMap[key];',
    '        if (type === "checkbox" || type === "radio") {',
    '          if (typeof saved === "boolean" && Boolean(el.checked) !== saved) {',
    '            el.checked = saved;',
    '            if (typeof el.dispatchEvent === "function" && typeof Event === "function") {',
    '              el.dispatchEvent(new Event("change", { bubbles: true }));',
    '            }',
    '            applied = true;',
    '          }',
    '        } else if (typeof saved === "string" && String(el.value || "") !== saved) {',
    '          el.value = saved;',
    '          if (typeof el.dispatchEvent === "function" && typeof Event === "function") {',
    '            el.dispatchEvent(new Event("input", { bubbles: true }));',
    '            el.dispatchEvent(new Event("change", { bubbles: true }));',
    '          }',
    '          applied = true;',
    '        }',
    '      }',
    '    } finally {',
    '      restoringDom = false;',
    '    }',
    '    return applied;',
    '  }',
    '  function emitStateNow(summaryText, snapshotObj) {',
    '    var snapJson = snapshotObj ? JSON.stringify(snapshotObj) : "";',
    '    if (summaryText === lastPostedState && snapJson === lastPostedSnapshotJson) return;',
    '    lastStateSentAt = Date.now();',
    '    lastPostedState = summaryText;',
    '    lastPostedSnapshotJson = snapJson;',
    '    var msg = { type: STATE_KIND, token: TOKEN, summary: summaryText };',
    '    if (snapshotObj) msg.snapshot = cloneSnapshot(snapshotObj);',
    '    parent.postMessage(msg, "*");',
    '  }',
    '  function scheduleStatePost(summaryText, snapshotObj) {',
    '    var now = Date.now();',
    '    var elapsed = now - lastStateSentAt;',
    '    if (elapsed >= STATE_THROTTLE_MS) {',
    '      if (stateTimer !== null && typeof clearTimeout === "function") {',
    '        clearTimeout(stateTimer);',
    '        stateTimer = null;',
    '      }',
    '      pendingState = null;',
    '      pendingSnapshot = null;',
    '      emitStateNow(summaryText, snapshotObj);',
    '      return;',
    '    }',
    '    pendingState = summaryText;',
    '    pendingSnapshot = snapshotObj || null;',
    '    if (stateTimer === null && typeof setTimeout === "function") {',
    '      stateTimer = setTimeout(function () {',
    '        stateTimer = null;',
    '        var nextVal = pendingState;',
    '        var nextSnap = pendingSnapshot;',
    '        pendingState = null;',
    '        pendingSnapshot = null;',
    '        if (nextVal !== null) emitStateNow(nextVal, nextSnap);',
    '      }, Math.max(0, STATE_THROTTLE_MS - elapsed));',
    '    }',
    '  }',
    '  function buildNormalizedSnapshot(payload, includeControls) {',
    '    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;',
    '    var parts = [];',
    '    var cleanStep = undefined;',
    '    if (payload.step !== undefined) {',
    '      if (typeof payload.step === "string") {',
    '        var sStep = cleanSingleLine(payload.step).slice(0, 120);',
    '        if (sStep.length > 0) { parts.push(sStep); cleanStep = sStep; }',
    '      } else if (typeof payload.step === "number" && isFinite(payload.step)) {',
    '        parts.push("#" + String(payload.step));',
    '        cleanStep = payload.step;',
    '      } else {',
    '        return null;',
    '      }',
    '    }',
    '    if (payload.summary !== undefined) {',
    '      if (typeof payload.summary !== "string") return null;',
    '      var sSum = cleanSingleLine(payload.summary);',
    '      if (sSum.length > 0) parts.push(sSum);',
    '    }',
    '    var cleanParams = undefined;',
    '    if (payload.params !== undefined) {',
    '      if (typeof payload.params === "string") {',
    '        var sPar = cleanSingleLine(payload.params).slice(0, 240);',
    '        if (sPar.length > 0) { parts.push(sPar); cleanParams = sPar; }',
    '      } else if (payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)) {',
    '        var pKeys = Object.keys(payload.params);',
    '        var kv = [];',
    '        var map = {};',
    '        var mapCount = 0;',
    '        for (var i = 0; i < pKeys.length && mapCount < MAX_PARAM_KEYS; i++) {',
    '          var k = pKeys[i];',
    '          var v = payload.params[k];',
    '          if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && isFinite(v))) {',
    '            var ck = cleanSingleLine(k).slice(0, 64);',
    '            var cv = typeof v === "string" ? cleanSingleLine(v).slice(0, 120) : v;',
    '            var cvText = cleanSingleLine(String(v));',
    '            if (ck.length > 0 && cvText.length > 0) {',
    '              map[ck] = cv;',
    '              mapCount += 1;',
    '              if (kv.length < 8) kv.push(ck + "=" + cvText);',
    '            }',
    '          }',
    '        }',
    '        if (kv.length > 0) parts.push(kv.join(", "));',
    '        if (mapCount > 0) cleanParams = map;',
    '      } else {',
    '        return null;',
    '      }',
    '    }',
    '    var cleanControls = undefined;',
    '    if (payload.controls && typeof payload.controls === "object" && !Array.isArray(payload.controls)) {',
    '      var cKeys = Object.keys(payload.controls);',
    '      var cMap = {};',
    '      var cCount = 0;',
    '      for (var ci = 0; ci < cKeys.length && cCount < MAX_CONTROL_KEYS; ci++) {',
    '        var cKey = cleanSingleLine(cKeys[ci]).slice(0, MAX_CONTROL_KEY_CHARS);',
    '        var cVal = payload.controls[cKeys[ci]];',
    '        if (cKey.length > 0 && (typeof cVal === "boolean" || typeof cVal === "string")) {',
    '          cMap[cKey] = typeof cVal === "string" ? cVal.slice(0, MAX_CONTROL_VAL_CHARS) : cVal;',
    '          cCount += 1;',
    '        }',
    '      }',
    '      if (cCount > 0) cleanControls = cMap;',
    '    } else if (includeControls) {',
    '      cleanControls = collectDomControlSnapshot();',
    '    }',
    '    var joined = parts.join(" · ").slice(0, MAX_STATE_CHARS).trim();',
    '    if (joined.length === 0 && cleanControls === undefined) return null;',
    '    var snap = { summary: joined };',
    '    if (cleanStep !== undefined) snap.step = cleanStep;',
    '    if (cleanParams !== undefined) snap.params = cleanParams;',
    '    if (cleanControls !== undefined) snap.controls = cleanControls;',
    '    return snap;',
    '  }',
    '  function setState(payload) {',
    '    var snap = buildNormalizedSnapshot(payload, true);',
    '    if (snap === null || snap.summary.length === 0) return false;',
    '    hasExplicitState = true;',
    '    latestSnapshot = snap;',
    '    scheduleStatePost(snap.summary, snap);',
    '    return true;',
    '  }',
    '  function getSnapshot() {',
    '    return cloneSnapshot(latestSnapshot);',
    '  }',
    '  var pendingRestoreBound = false;',
    '  function flushPendingRestore() {',
    '    if (pendingRestoreSnapshot === null) return;',
    '    var snap = pendingRestoreSnapshot;',
    '    pendingRestoreSnapshot = null;',
    '    if (snap.controls) applyDomControlSnapshot(snap.controls);',
    '  }',
    '  function restoreSnapshot(rawSnapshot) {',
    '    var snap = buildNormalizedSnapshot(rawSnapshot, false);',
    '    if (snap === null) return false;',
    '    latestSnapshot = snap;',
    '    if (snap.summary.length > 0) {',
    '      lastPostedState = snap.summary;',
    '    }',
    '    lastPostedSnapshotJson = JSON.stringify(snap);',
    '    if (typeof document !== "undefined" && document.readyState === "loading") {',
    '      pendingRestoreSnapshot = snap;',
    '      if (!pendingRestoreBound && typeof window.addEventListener === "function") {',
    '        pendingRestoreBound = true;',
    '        window.addEventListener("DOMContentLoaded", flushPendingRestore);',
    '        window.addEventListener("load", flushPendingRestore);',
    '      }',
    '    } else {',
    '      pendingRestoreSnapshot = null;',
    '      if (snap.controls) applyDomControlSnapshot(snap.controls);',
    '    }',
    '    if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {',
    '      window.dispatchEvent(new CustomEvent(RESTORE_KIND, { detail: cloneSnapshot(snap) }));',
    '    }',
    '    return true;',
    '  }',
    '  function collectDomFallbackState() {',
    '    var root = document.body || document.documentElement;',
    '    if (!root || typeof root.querySelectorAll !== "function") return "";',
    '    var pieces = [];',
    '    if (typeof root.querySelector === "function") {',
    '      var stepEl = root.querySelector(\'[aria-current="step"], [aria-current="true"], [data-step].active, .step.active, .active\');',
    '      if (stepEl && typeof stepEl.textContent === "string") {',
    '        var stepTxt = cleanSingleLine(stepEl.textContent);',
    '        if (stepTxt.length > 0 && stepTxt.length <= 80) pieces.push(stepTxt);',
    '      }',
    '    }',
    '    var labelsByFor = Object.create(null);',
    '    var labelEls = root.querySelectorAll("label");',
    '    for (var li = 0; li < labelEls.length; li++) {',
    '      var lEl = labelEls[li];',
    '      var hFor = lEl.getAttribute && lEl.getAttribute("for");',
    '      if (hFor && typeof lEl.textContent === "string") {',
    '        var lt = cleanSingleLine(lEl.textContent);',
    '        if (lt.length > 0) labelsByFor[hFor] = lt;',
    '      }',
    '    }',
    '    var controls = root.querySelectorAll("input, select");',
    '    var ctrlPairs = [];',
    '    for (var ci = 0; ci < controls.length && ctrlPairs.length < 6; ci++) {',
    '      var el = controls[ci];',
    '      var tag = (el.tagName || "").toLowerCase();',
    '      var type = tag === "input" ? String(el.type || "text").toLowerCase() : "select";',
    '      if (type === "hidden" || type === "button" || type === "submit" || type === "reset") continue;',
    '      if (type === "radio" && !el.checked) continue;',
    '      var rawVal = type === "checkbox" ? (el.checked ? "on" : "off") : String(el.value || "");',
    '      var valTxt = cleanSingleLine(rawVal);',
    '      if (valTxt.length === 0) continue;',
    '      var labelTxt = (el.getAttribute && el.getAttribute("aria-label")) || "";',
    '      if (!labelTxt && el.id && labelsByFor[el.id]) labelTxt = labelsByFor[el.id];',
    '      if (!labelTxt && typeof el.closest === "function") {',
    '        var wrapLabel = el.closest("label");',
    '        if (wrapLabel && typeof wrapLabel.textContent === "string") labelTxt = wrapLabel.textContent;',
    '      }',
    '      if (!labelTxt) labelTxt = el.name || el.id || ("param" + String(ctrlPairs.length + 1));',
    '      var cleanLbl = cleanSingleLine(labelTxt).slice(0, 32);',
    '      if (cleanLbl.length > 0) ctrlPairs.push(cleanLbl + "=" + valTxt.slice(0, 48));',
    '    }',
    '    if (ctrlPairs.length > 0) pieces.push(ctrlPairs.join(", "));',
    '    return pieces.join(" · ").slice(0, MAX_STATE_CHARS).trim();',
    '  }',
    '  function onDomStateEvent() {',
    '    if (restoringDom) return;',
    '    var controls = collectDomControlSnapshot();',
    '    if (hasExplicitState) {',
    '      if (latestSnapshot && controls) {',
    '        var updated = cloneSnapshot(latestSnapshot);',
    '        updated.controls = controls;',
    '        latestSnapshot = updated;',
    '        if (updated.summary.length > 0) scheduleStatePost(updated.summary, updated);',
    '      }',
    '      return;',
    '    }',
    '    var autoText = collectDomFallbackState();',
    '    if (autoText.length > 0) {',
    '      var fallbackSnap = controls ? { summary: autoText, controls: controls } : { summary: autoText };',
    '      latestSnapshot = fallbackSnap;',
    '      scheduleStatePost(autoText, fallbackSnap);',
    '    }',
    '  }',
    '  var domEventTarget = typeof document.addEventListener === "function"',
    '    ? document',
    '    : (document.body || document.documentElement);',
    '  if (domEventTarget && typeof domEventTarget.addEventListener === "function") {',
    '    domEventTarget.addEventListener("input", onDomStateEvent);',
    '    domEventTarget.addEventListener("change", onDomStateEvent);',
    '    domEventTarget.addEventListener("click", onDomStateEvent);',
    '  }',
    '  function relayPrompt(mode, rawInput) {',
    '    if (typeof rawInput !== "string") return false;',
    '    if (userActivation !== null && !userActivation.isActive) return false;',
    `    parent.postMessage({ type: ${promptKindLiteral}, mode: mode, token: TOKEN, text: rawInput }, "*");`,
    '    return true;',
    '  }',
    '  function reportReaction(payload) {',
    '    if (userActivation !== null && !userActivation.isActive) return false;',
    '    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;',
    '    var kind = payload.kind;',
    '    if (kind !== "explored" && kind !== "aha" && kind !== "confused") return false;',
    '    if (typeof payload.topic !== "string") return false;',
    '    var trimmedTopic = payload.topic.trim();',
    `    if (trimmedTopic.length === 0 || trimmedTopic.length > ${String(MAX_EXPLAIN_REACTION_TOPIC_CHARS)}) return false;`,
    '    if (payload.detail !== undefined && typeof payload.detail !== "string") return false;',
    '    var detail = typeof payload.detail === "string" ? payload.detail : undefined;',
    `    if (detail !== undefined && detail.trim().length > ${String(MAX_EXPLAIN_REACTION_DETAIL_CHARS)}) return false;`,
    '    parent.postMessage({',
    '      type: REACTION_KIND,',
    '      token: TOKEN,',
    '      kind: kind,',
    '      topic: payload.topic,',
    '      detail: detail',
    '    }, "*");',
    '    return true;',
    '  }',
    '  function isSafeTokenName(name) {',
    '    return typeof name === "string" && /^--avenlo-explain-[a-z0-9-]+$/.test(name);',
    '  }',
    '  function isSafeTokenValue(value) {',
    '    if (typeof value !== "string") return false;',
    '    var trimmed = value.trim();',
    '    if (trimmed.length === 0 || trimmed.length > 160) return false;',
    '    if (/[;{}<>\\\\"\']/.test(trimmed) || /url\\s*\\(/i.test(trimmed)) return false;',
    '    return true;',
    '  }',
    '  function applyHostTheme(payload) {',
    '    var root = document.documentElement;',
    '    if (!root) return;',
    '    if (payload.colorScheme === "dark" || payload.colorScheme === "light") {',
    '      root.style.colorScheme = payload.colorScheme;',
    '      if (payload.colorScheme === "dark") {',
    '        root.setAttribute("data-ds-dark-theme", "");',
    '        if (document.body) document.body.setAttribute("data-ds-dark-theme", "");',
    '      } else {',
    '        root.removeAttribute("data-ds-dark-theme");',
    '        if (document.body) document.body.removeAttribute("data-ds-dark-theme");',
    '      }',
    '    }',
    '    if (payload.tokens && typeof payload.tokens === "object" && !Array.isArray(payload.tokens)) {',
    '      var keys = Object.keys(payload.tokens);',
    '      for (var i = 0; i < keys.length; i++) {',
    '        var key = keys[i];',
    '        var val = payload.tokens[key];',
    '        if (isSafeTokenName(key) && isSafeTokenValue(val)) {',
    '          root.style.setProperty(key, val.trim());',
    '        }',
    '      }',
    '    }',
    '  }',
    '  window.addEventListener("message", function (event) {',
    '    if (event.source !== window.parent) return;',
    '    var data = event.data;',
    '    if (!data || typeof data !== "object") return;',
    '    if (data.type === THEME_KIND) {',
    '      applyHostTheme(data);',
    '    } else if (data.type === RESTORE_KIND) {',
    '      restoreSnapshot(data.snapshot);',
    '    }',
    '  });',
    '  Object.defineProperty(window, "avenloExplain", {',
    '    configurable: false,',
    '    enumerable: true,',
    '    writable: false,',
    '    value: Object.freeze({',
    '      fillPrompt: function (text) { return relayPrompt("fill", text); },',
    '      sendPrompt: function (text) { return relayPrompt("send", text); },',
    '      reportReaction: function (payload) { return reportReaction(payload); },',
    '      setState: function (payload) { return setState(payload); },',
    '      getSnapshot: function () { return getSnapshot(); },',
    '      restoreSnapshot: function (snapshot) { return restoreSnapshot(snapshot); }',
    '    })',
    '  });',
    '  if (document.currentScript && document.currentScript.parentNode) {',
    '    document.currentScript.parentNode.removeChild(document.currentScript);',
    '  }',
    '})();',
  ].join('\n')

  const resizeScript = [
    '(function () {',
    `  var TOKEN = ${tokenLiteral};`,
    `  var MEASURE_KIND = ${measureKindLiteral};`,
    `  var EXPAND_KIND = ${expandKindLiteral};`,
    `  var ESCAPE_KIND = ${escapeKindLiteral};`,
    '  window.addEventListener("keydown", function (event) {',
    '    if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;',
    '    if (event.key === "Escape") {',
    '      parent.postMessage({ type: ESCAPE_KIND, token: TOKEN }, "*");',
    '    }',
    '  });',
    '  var previousViewport = -1;',
    '  var previousHeight = -1;',
    '  var lastSent = -1;',
    '  var ro = null;',
    '  var mo = null;',
    '  var rafId = 0;',
    '  var observedDoc = false;',
    '  var observedBody = false;',
    '  var measureChildBottom = function (bodyEl) {',
    '    if (!bodyEl || typeof bodyEl.querySelectorAll !== "function") return 0;',
    '    var maxBottom = 0;',
    '    var children = bodyEl.children;',
    '    if (children && typeof bodyEl.getBoundingClientRect === "function") {',
    '      var baseTop = bodyEl.getBoundingClientRect().top || 0;',
    '      for (var i = 0; i < children.length && i < 64; i += 1) {',
    '        var child = children[i];',
    '        if (child && typeof child.getBoundingClientRect === "function") {',
    '          var rect = child.getBoundingClientRect();',
    '          var relBottom = rect.bottom - baseTop;',
    '          if (isFinite(relBottom) && relBottom > maxBottom) maxBottom = relBottom;',
    '          if (typeof child.scrollHeight === "number" && child.scrollHeight > maxBottom) maxBottom = child.scrollHeight;',
    '        }',
    '      }',
    '    }',
    '    return maxBottom;',
    '  };',
    '  var report = function () {',
    '    var docEl = document.documentElement;',
    '    var bodyEl = document.body;',
    '    var childBottom = measureChildBottom(bodyEl);',
    '    var rawMeasured = Math.max(docEl ? docEl.scrollHeight : 0, bodyEl ? bodyEl.scrollHeight : 0, childBottom);',
    '    if (rawMeasured <= 0) return;',
    '    var measured = Math.ceil(rawMeasured) + 4;',
    '    var viewport = docEl ? docEl.clientHeight : 0;',
    '    var resizedWithViewport = previousViewport >= 0 && viewport !== previousViewport',
    '      && Math.abs((measured - previousHeight) - (viewport - previousViewport)) <= 1;',
    '    previousViewport = viewport;',
    '    previousHeight = measured;',
    '    if (resizedWithViewport || measured === lastSent) return;',
    '    lastSent = measured;',
    `    parent.postMessage({ type: ${heightKindLiteral}, token: TOKEN, height: measured }, "*");`,
    '  };',
    '  var scheduleReport = function () {',
    '    if (typeof requestAnimationFrame !== "function") {',
    '      report();',
    '      return;',
    '    }',
    '    if (rafId === 0) {',
    '      rafId = requestAnimationFrame(function () {',
    '        rafId = 0;',
    '        report();',
    '      });',
    '    }',
    '  };',
    '  var ensureObserved = function () {',
    '    if (typeof ResizeObserver === "function") {',
    '      if (ro === null) ro = new ResizeObserver(scheduleReport);',
    '      if (!observedDoc && document.documentElement) {',
    '        observedDoc = true;',
    '        ro.observe(document.documentElement);',
    '      }',
    '      if (!observedBody && document.body) {',
    '        observedBody = true;',
    '        ro.observe(document.body);',
    '      }',
    '    }',
    '    if (mo === null && typeof MutationObserver === "function" && document.body) {',
    '      mo = new MutationObserver(scheduleReport);',
    '      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden", "data-avenlo-explain-expanded"] });',
    '    }',
    '  };',
    '  var start = function () {',
    '    ensureObserved();',
    '    report();',
    '  };',
    '  window.addEventListener("message", function (event) {',
    '    if (event.source !== window.parent) return;',
    '    var data = event.data;',
    '    if (!data || typeof data !== "object") return;',
    '    if (data.type === EXPAND_KIND) {',
    '      if (document.documentElement && typeof document.documentElement.toggleAttribute === "function") {',
    '        document.documentElement.toggleAttribute("data-avenlo-explain-expanded", data.expanded === true);',
    '      }',
    '      return;',
    '    }',
    '    if (data.type !== MEASURE_KIND) return;',
    '    previousViewport = -1;',
    '    previousHeight = -1;',
    '    lastSent = -1;',
    '    ensureObserved();',
    '    scheduleReport();',
    '  });',
    '  if (document.readyState !== "loading") {',
    '    start();',
    '  } else {',
    '    window.addEventListener("DOMContentLoaded", start);',
    '  }',
    '  window.addEventListener("load", function () {',
    '    ensureObserved();',
    '    scheduleReport();',
    '  });',
    '  if (document.currentScript && document.currentScript.parentNode) {',
    '    document.currentScript.parentNode.removeChild(document.currentScript);',
    '  }',
    '})();',
  ].join('\n')

  const darkAttr = theme.colorScheme === 'dark' ? ' data-ds-dark-theme=""' : ''
  const mathScriptTag = options.html.includes('avenloMath')
    ? `<script>${buildExplainMathRuntimeScript()}</script>\n`
    : ''
  const baseCss = [
    `:root { ${customProps} }`,
    '*, *::before, *::after { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; background: transparent; color: var(--avenlo-explain-fg); '
    + "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', "
    + "'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif; font-size: 14px; line-height: 1.5; "
    + 'height: auto !important; min-height: 0; overflow-y: hidden; }',
    'html[data-avenlo-explain-expanded], html[data-avenlo-explain-expanded] body { overflow-y: auto; }',
    'body { padding: 8px; }',
  ].join(' ')

  return [
    '<!doctype html>',
    `<html${darkAttr}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(EXPLAIN_OFFLINE_CSP)}">`,
    `<style>${baseCss}</style>`,
    `<script>${bridgeScript}</script>`,
    `${mathScriptTag}<script>${resizeScript}</script>`,
    '</head>',
    `<body${darkAttr}>`,
    options.html,
    '</body>',
    '</html>',
  ].join('\n')
}

/** Options for {@link buildExplainShellDoc}. */
export interface BuildExplainShellDocOptions {
  /** Complete inner `srcDoc` HTML built by {@link buildExplainFrameDoc}. */
  readonly innerDoc: string
  /** Correlation token echoed in height and prompt bridge messages. */
  readonly token: string
  /** Active host color scheme. */
  readonly colorScheme: 'light' | 'dark'
}

/**
 * Wrap an inner explanation document inside a parent-isolated `<iframe>` shell enforcing
 * `EXPLAIN_SHELL_CSP` (`frame-src about:`), preventing self-navigation to `http:`/`https:`/`blob:`/`data:`
 * even when the top application allows external iframes for Browser tabs.
 * @param options - Inner widget document, correlation token, and active scheme.
 * @returns Outer `srcDoc` string for the sandboxed shell iframe.
 */
export function buildExplainShellDoc(options: BuildExplainShellDocOptions): string {
  const tokenLiteral = JSON.stringify(options.token).replace(/</gu, '\\u003c')
  const heightKindLiteral = JSON.stringify(EXPLAIN_HEIGHT_WIRE_KIND)
  const promptKindLiteral = JSON.stringify(EXPLAIN_PROMPT_WIRE_KIND)
  const errorKindLiteral = JSON.stringify(EXPLAIN_ERROR_WIRE_KIND)
  const reactionKindLiteral = JSON.stringify(EXPLAIN_REACTION_WIRE_KIND)
  const stateKindLiteral = JSON.stringify(EXPLAIN_STATE_WIRE_KIND)
  const restoreKindLiteral = JSON.stringify(EXPLAIN_RESTORE_STATE_WIRE_KIND)
  const measureKindLiteral = JSON.stringify(EXPLAIN_MEASURE_WIRE_KIND)
  const expandKindLiteral = JSON.stringify(EXPLAIN_EXPAND_WIRE_KIND)
  const escapeKindLiteral = JSON.stringify(EXPLAIN_ESCAPE_WIRE_KIND)
  const themeKindLiteral = JSON.stringify(EXPLAIN_THEME_WIRE_KIND)

  const relayScript = [
    '(function () {',
    `  var TOKEN = ${tokenLiteral};`,
    `  var HEIGHT_KIND = ${heightKindLiteral};`,
    `  var PROMPT_KIND = ${promptKindLiteral};`,
    `  var ERROR_KIND = ${errorKindLiteral};`,
    `  var REACTION_KIND = ${reactionKindLiteral};`,
    `  var STATE_KIND = ${stateKindLiteral};`,
    `  var RESTORE_KIND = ${restoreKindLiteral};`,
    `  var MEASURE_KIND = ${measureKindLiteral};`,
    `  var EXPAND_KIND = ${expandKindLiteral};`,
    `  var ESCAPE_KIND = ${escapeKindLiteral};`,
    `  var THEME_KIND = ${themeKindLiteral};`,
    '  var inner = document.getElementById("avenlo-explain-inner");',
    '  var latestTheme = null;',
    '  var latestExpanded = false;',
    '  var latestRestore = null;',
    '  window.addEventListener("keydown", function (event) {',
    '    if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;',
    '    if (event.key === "Escape") {',
    '      window.parent.postMessage({ type: ESCAPE_KIND, token: TOKEN }, "*");',
    '    }',
    '  });',
    '  window.addEventListener("message", function (event) {',
    '    if (!inner) return;',
    '    var win = inner.contentWindow;',
    '    var data = event.data;',
    '    if (event.source === win && data && typeof data === "object" && data.token === TOKEN) {',
    '      if (',
    '        data.type === HEIGHT_KIND',
    '        || data.type === PROMPT_KIND',
    '        || data.type === ERROR_KIND',
    '        || data.type === REACTION_KIND',
    '        || data.type === STATE_KIND',
    '        || data.type === ESCAPE_KIND',
    '      ) {',
    '        window.parent.postMessage(data, "*");',
    '      }',
    '      return;',
    '    }',
    '    if (event.source === window.parent && data && typeof data === "object") {',
    '      if (data.type === THEME_KIND) {',
    '        latestTheme = data;',
    '        if (win) win.postMessage(data, "*");',
    '      } else if (data.type === EXPAND_KIND) {',
    '        latestExpanded = data.expanded === true;',
    '        if (win) win.postMessage(data, "*");',
    '      } else if (data.type === MEASURE_KIND) {',
    '        if (win) win.postMessage(data, "*");',
    '      } else if (data.type === RESTORE_KIND) {',
    '        latestRestore = data;',
    '        if (win) win.postMessage(data, "*");',
    '      }',
    '    }',
    '  });',
    '  if (inner) {',
    '    inner.addEventListener("load", function () {',
    '      if (latestTheme && inner.contentWindow) {',
    '        inner.contentWindow.postMessage(latestTheme, "*");',
    '      }',
    '      if (latestExpanded && inner.contentWindow) {',
    '        inner.contentWindow.postMessage({ type: EXPAND_KIND, expanded: true }, "*");',
    '      }',
    '      if (latestRestore && inner.contentWindow) {',
    '        inner.contentWindow.postMessage(latestRestore, "*");',
    '      }',
    '    });',
    '  }',
    '  if (document.currentScript && document.currentScript.parentNode) {',
    '    document.currentScript.parentNode.removeChild(document.currentScript);',
    '  }',
    '})();',
  ].join('\n')

  const shellCss = [
    'html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; '
    + `background: transparent; color-scheme: ${options.colorScheme}; }`,
    'iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; }',
  ].join(' ')

  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(EXPLAIN_SHELL_CSP)}">`,
    `<style>${shellCss}</style>`,
    '</head>',
    '<body>',
    `<iframe id="avenlo-explain-inner" sandbox="${escapeHtmlAttr(EXPLAIN_FRAME_SANDBOX)}" srcdoc="${escapeHtmlAttr(options.innerDoc)}"></iframe>`,
    `<script>${relayScript}</script>`,
    '</body>',
    '</html>',
  ].join('\n')
}
