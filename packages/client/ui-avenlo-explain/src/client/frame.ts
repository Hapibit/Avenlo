/**
 * Pure sandboxed document builder, strict offline CSP constants, and host theme CSS variable resolver.
 * Never grants `allow-same-origin` and blocks all external network origins.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/frame
 */

import type { ExplainWidgetMeta } from '@deepseek-ai/dsh-avenlo-explain/types'
import {
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_ESCAPE_WIRE_KIND,
  EXPLAIN_EXPAND_WIRE_KIND,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_MEASURE_WIRE_KIND,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  EXPLAIN_SANDBOX_DARK_THEME_ATTR,
  EXPLAIN_STATE_THROTTLE_MS,
  EXPLAIN_STATE_WIRE_KIND,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  EXPLAIN_THEME_WIRE_KIND,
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
  escapeHtml,
  resolveSafeDarkThemeAttr,
  serializeSafeInlineJson,
} from './frame-constants.ts'
import {
  buildSnapshotRuntimeScript,
  type BuildSnapshotRuntimeScriptOptions,
} from './frame-scripts.ts'
import { buildExplainMathRuntimeScript } from './math-runtime.ts'

export {
  buildSnapshotRuntimeScript,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_ESCAPE_WIRE_KIND,
  EXPLAIN_EXPAND_WIRE_KIND,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_MEASURE_WIRE_KIND,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  EXPLAIN_STATE_THROTTLE_MS,
  EXPLAIN_STATE_WIRE_KIND,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  EXPLAIN_THEME_WIRE_KIND,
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
  serializeSafeInlineJson,
}
export type { BuildSnapshotRuntimeScriptOptions }

/** Wire tool name matched by `explainWidgetDefinition` and `tool.call.toolview`. */
export const EXPLAIN_WIDGET_TOOL_NAME = 'avenlo_explain_widget'

/** Sandbox attribute enforced on every explanation widget iframe (never includes `allow-same-origin`). */
export const EXPLAIN_FRAME_SANDBOX = 'allow-scripts'

/** Strict offline inline Content-Security-Policy embedded into every widget iframe document. */
export const EXPLAIN_OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
  + "img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"

/** Outer shell Content-Security-Policy blocking child-frame navigation to any external/network or blob/data URL. */
export const EXPLAIN_SHELL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src about:; form-action 'none'; base-uri 'none'"

/** Allowed semantic reaction kinds reported from an explanation widget. */
export const EXPLAIN_REACTION_KINDS = ['explored', 'aha', 'confused'] as const

/** Union of allowed semantic reaction kinds (`'explored' | 'aha' | 'confused'`). */
export type ExplainReactionKind = (typeof EXPLAIN_REACTION_KINDS)[number]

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
  ['primary', '--dsw-alias-button-primary-fill'],
  ['primary-fg', '--dsw-alias-label-primary-foreground'],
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

export function isExplainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const STREAMED_TITLE_PREFIX_SCAN_CHARS = 2048

function extractPartialStreamedJsonTitle(rawJson: string): string | null {
  const head = rawJson.length > STREAMED_TITLE_PREFIX_SCAN_CHARS
    ? rawJson.slice(0, STREAMED_TITLE_PREFIX_SCAN_CHARS)
    : rawJson
  const keyMatch = /"title"\s*:\s*"/u.exec(head)
  if (keyMatch === null) return null
  const quoteStart = keyMatch.index + keyMatch[0].length - 1
  let i = quoteStart + 1
  let hasEscape = false
  while (i < head.length) {
    const code = head.charCodeAt(i)
    if (code === 92) {
      hasEscape = true
      i += 2
      continue
    }
    if (code === 34) {
      if (!hasEscape) {
        const direct = head.slice(quoteStart + 1, i).trim()
        return direct.length > 0 ? direct : null
      }
      try {
        const decoded: unknown = JSON.parse(head.slice(quoteStart, i + 1))
        if (typeof decoded === 'string' && decoded.trim().length > 0) {
          return decoded.trim()
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          console.debug('[ui-avenlo-explain] streamed partial title decode failed:', error)
        }
      }
      return null
    }
    i += 1
  }
  return null
}

/**
 * Read a streamed or settled widget `title` from raw JSON tool arguments when available.
 * Avoids throwing `SyntaxError` on incomplete streaming JSON deltas while opportunistically displaying closed prefix titles.
 * @param rawJson - Raw JSON arguments string from `tool/call` or streaming deltas.
 * @param fallback - Fallback title when `rawJson` is incomplete or lacks `title`.
 * @returns Trimmed title or `fallback`.
 */
export function readStreamedWidgetTitle(rawJson: string | undefined, fallback: string): string {
  if (rawJson === undefined) return fallback
  const trimmed = rawJson.trim()
  if (trimmed.length === 0) return fallback
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return extractPartialStreamedJsonTitle(trimmed) ?? fallback
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (
      parsed !== null
      && typeof parsed === 'object'
      && 'title' in parsed
      && typeof parsed.title === 'string'
      && parsed.title.trim().length > 0
    ) {
      return parsed.title.trim()
    }
  } catch (error) {
    // Malformed streaming segments ending with '}' inside HTML/strings still fall back cleanly.
    if (error instanceof SyntaxError) {
      return extractPartialStreamedJsonTitle(trimmed) ?? fallback
    }
    console.debug('[ui-avenlo-explain] streamed widget title parse failed:', error)
  }
  return fallback
}

/**
 * Narrow an arbitrary `tool/result` `meta` payload to a validated {@link ExplainWidgetMeta} record.
 * @param raw - Recorded `block.meta` value from a settled `ToolResultNode`.
 * @returns Validated metadata object, or `null` when absent or malformed.
 */
export function parseExplainWidgetMeta(raw: unknown): ExplainWidgetMeta | null {
  if (!isExplainRecord(raw)) return null
  if (raw.kind !== 'avenlo-explain') return null
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) return null
  if (typeof raw.html !== 'string' || raw.html.trim().length === 0) return null
  if (typeof raw.sizeBytes !== 'number' || !Number.isFinite(raw.sizeBytes) || raw.sizeBytes < 0) return null
  const widgetId = typeof raw.widgetId === 'string' && raw.widgetId.trim().length > 0 ? raw.widgetId.trim() : undefined
  const summary = typeof raw.summary === 'string' && raw.summary.trim().length > 0 ? raw.summary : undefined
  const preferredHeight = typeof raw.preferredHeight === 'number' && Number.isFinite(raw.preferredHeight)
    ? clampFrameHeight(raw.preferredHeight)
    : undefined
  return {
    kind: 'avenlo-explain',
    ...(widgetId === undefined ? {} : { widgetId }),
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
    bodyEl.hasAttribute(EXPLAIN_SANDBOX_DARK_THEME_ATTR)
    || document.documentElement.getAttribute('data-theme') === 'dark'
    || document.documentElement.classList.contains('dark')
  ) {
    colorScheme = 'dark'
  } else if (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches) {
    colorScheme = 'dark'
  }
  return { vars, colorScheme }
}

/** Options for {@link buildExplainFrameDoc}. */
export interface BuildExplainFrameDocOptions {
  /** Validated inline HTML body. */
  readonly html: string
  /** Bridged host theme variables and scheme. */
  readonly theme: ExplainResolvedTheme
  /** Optional dark-theme attribute name stamped onto the sandbox document. */
  readonly darkThemeAttr?: string
}

/**
 * Resolve sanitized `--avenlo-explain-*` CSS custom property key/value pairs from a host theme.
 * @param theme - Host color scheme and raw resolved variables.
 * @returns Sanitized token map ready for `:root` injection or `postMessage`.
 */
export function buildExplainThemeTokens(theme: ExplainResolvedTheme): Record<string, string> {
  const fallbackFg = theme.colorScheme === 'dark' ? '#F5F5F7' : '#1D1D1F'
  const fallbackBg = theme.colorScheme === 'dark' ? '#303135' : '#FFFFFF'
  const fallbackMuted = theme.colorScheme === 'dark' ? '#98989D' : '#66666C'
  const fallbackBorder = theme.colorScheme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(20,30,45,0.13)'
  const fallbackPrimary = theme.colorScheme === 'dark' ? '#0070E0' : '#0071E3'
  const fallbackPrimaryFg = '#FFFFFF'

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

const BASE_FRAME_STATIC_CSS =
  '*, *::before, *::after { box-sizing: border-box; } '
  + 'html, body { margin: 0; padding: 0; background: transparent; color: var(--avenlo-explain-fg); '
  + "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', "
  + "'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif; font-size: 14px; line-height: 1.5; "
  + 'height: auto !important; min-height: 0; overflow-y: hidden; } '
  + 'html[data-avenlo-explain-expanded], html[data-avenlo-explain-expanded] body { overflow-y: auto; } '
  + 'body { padding: 8px; }'

const DEFAULT_FRAME_KIND_LITERALS = {
  themeKindLiteral: JSON.stringify(EXPLAIN_THEME_WIRE_KIND),
  errorKindLiteral: JSON.stringify(EXPLAIN_ERROR_WIRE_KIND),
  reactionKindLiteral: JSON.stringify(EXPLAIN_REACTION_WIRE_KIND),
  stateKindLiteral: JSON.stringify(EXPLAIN_STATE_WIRE_KIND),
  promptKindLiteral: JSON.stringify(EXPLAIN_PROMPT_WIRE_KIND),
  restoreKindLiteral: JSON.stringify(EXPLAIN_RESTORE_STATE_WIRE_KIND),
}

const ESCAPED_OFFLINE_CSP_ATTR = escapeHtml(EXPLAIN_OFFLINE_CSP, 'double-quoted-attr')
const ESCAPED_SHELL_CSP_ATTR = escapeHtml(EXPLAIN_SHELL_CSP, 'double-quoted-attr')
const ESCAPED_FRAME_SANDBOX_ATTR = escapeHtml(EXPLAIN_FRAME_SANDBOX, 'double-quoted-attr')

const FRAME_RESIZE_STATIC_BODY = [
  `  var HEIGHT_KIND = ${JSON.stringify(EXPLAIN_HEIGHT_WIRE_KIND)};`,
  `  var MEASURE_KIND = ${JSON.stringify(EXPLAIN_MEASURE_WIRE_KIND)};`,
  `  var EXPAND_KIND = ${JSON.stringify(EXPLAIN_EXPAND_WIRE_KIND)};`,
  `  var ESCAPE_KIND = ${JSON.stringify(EXPLAIN_ESCAPE_WIRE_KIND)};`,
  '  var rawParentPostMessage = (typeof parent !== "undefined" && parent && typeof parent.postMessage === "function") ? parent.postMessage.bind(parent) : null;',
  '  var postToShell = function (msg) { if (rawParentPostMessage !== null) rawParentPostMessage(msg, "*"); };',
  '  window.addEventListener("keydown", function (event) {',
  '    if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;',
  '    if (event.key === "Escape") postToShell({ type: ESCAPE_KIND });',
  '  });',
  '  var previousViewport = -1; var previousHeight = -1; var lastSent = -1;',
  '  var ro = null; var mo = null; var rafId = 0; var observedDoc = false; var observedBody = false;',
  '  var measureChildBottom = function (bodyEl) {',
  '    if (!bodyEl || typeof bodyEl.querySelectorAll !== "function") return 0;',
  '    var maxBottom = 0; var children = bodyEl.children;',
  '    if (children && typeof bodyEl.getBoundingClientRect === "function") {',
  '      var baseTop = bodyEl.getBoundingClientRect().top || 0;',
  '      for (var i = 0; i < children.length && i < 64; i += 1) {',
  '        var child = children[i];',
  '        if (child && typeof child.getBoundingClientRect === "function") {',
  '          var rect = child.getBoundingClientRect(); var relBottom = rect.bottom - baseTop;',
  '          if (isFinite(relBottom) && relBottom > maxBottom) maxBottom = relBottom;',
  '          if (typeof child.scrollHeight === "number" && child.scrollHeight > maxBottom) maxBottom = child.scrollHeight;',
  '        }',
  '      }',
  '    }',
  '    return maxBottom;',
  '  };',
  '  var report = function () {',
  '    var docEl = document.documentElement; var bodyEl = document.body;',
  '    var rawMeasured = Math.max(docEl ? docEl.scrollHeight : 0, bodyEl ? bodyEl.scrollHeight : 0, measureChildBottom(bodyEl));',
  '    if (rawMeasured <= 0) return;',
  '    var measured = Math.ceil(rawMeasured) + 4; var viewport = docEl ? docEl.clientHeight : 0;',
  '    var resizedWithViewport = previousViewport >= 0 && viewport !== previousViewport && Math.abs((measured - previousHeight) - (viewport - previousViewport)) <= 1;',
  '    previousViewport = viewport; previousHeight = measured;',
  '    if (resizedWithViewport || measured === lastSent) return;',
  '    lastSent = measured; postToShell({ type: HEIGHT_KIND, height: measured });',
  '  };',
  '  var scheduleReport = function () {',
  '    if (typeof requestAnimationFrame !== "function") { report(); return; }',
  '    if (rafId === 0) { rafId = requestAnimationFrame(function () { rafId = 0; report(); }); }',
  '  };',
  '  var ensureObserved = function () {',
  '    if (typeof ResizeObserver === "function") {',
  '      if (ro === null) ro = new ResizeObserver(scheduleReport);',
  '      if (!observedDoc && document.documentElement) { observedDoc = true; ro.observe(document.documentElement); }',
  '      if (!observedBody && document.body) { observedBody = true; ro.observe(document.body); }',
  '    }',
  '    if (mo === null && typeof MutationObserver === "function" && document.body) {',
  '      mo = new MutationObserver(scheduleReport);',
  '      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden", "data-avenlo-explain-expanded"] });',
  '    }',
  '  };',
  '  var start = function () { ensureObserved(); report(); };',
  '  window.addEventListener("message", function (event) {',
  '    if (event.source !== window.parent) return; var data = event.data; if (!data || typeof data !== "object") return;',
  '    if (data.type === EXPAND_KIND) {',
  '      if (document.documentElement && typeof document.documentElement.toggleAttribute === "function") document.documentElement.toggleAttribute("data-avenlo-explain-expanded", data.expanded === true);',
  '      return;',
  '    }',
  '    if (data.type !== MEASURE_KIND) return;',
  '    previousViewport = -1; previousHeight = -1; lastSent = -1; ensureObserved(); scheduleReport();',
  '  });',
  '  if (document.readyState !== "loading") start(); else window.addEventListener("DOMContentLoaded", start);',
  '  window.addEventListener("load", function () { ensureObserved(); scheduleReport(); });',
  '  if (document.currentScript && document.currentScript.parentNode) document.currentScript.parentNode.removeChild(document.currentScript);',
  '})();',
].join('\n')

const SHELL_RELAY_STATIC_BODY = [
  `  var HEIGHT_KIND = ${JSON.stringify(EXPLAIN_HEIGHT_WIRE_KIND)};`,
  `  var PROMPT_KIND = ${JSON.stringify(EXPLAIN_PROMPT_WIRE_KIND)};`,
  `  var ERROR_KIND = ${JSON.stringify(EXPLAIN_ERROR_WIRE_KIND)};`,
  `  var REACTION_KIND = ${JSON.stringify(EXPLAIN_REACTION_WIRE_KIND)};`,
  `  var STATE_KIND = ${JSON.stringify(EXPLAIN_STATE_WIRE_KIND)};`,
  `  var RESTORE_KIND = ${JSON.stringify(EXPLAIN_RESTORE_STATE_WIRE_KIND)};`,
  `  var MEASURE_KIND = ${JSON.stringify(EXPLAIN_MEASURE_WIRE_KIND)};`,
  `  var EXPAND_KIND = ${JSON.stringify(EXPLAIN_EXPAND_WIRE_KIND)};`,
  `  var ESCAPE_KIND = ${JSON.stringify(EXPLAIN_ESCAPE_WIRE_KIND)};`,
  `  var THEME_KIND = ${JSON.stringify(EXPLAIN_THEME_WIRE_KIND)};`,
  `  var STREAM_UPDATE_KIND = ${JSON.stringify(EXPLAIN_STREAM_UPDATE_WIRE_KIND)};`,
  '  var inner = document.getElementById("avenlo-explain-inner");',
  '  var rawParentPostMessage = (window.parent && typeof window.parent.postMessage === "function") ? window.parent.postMessage.bind(window.parent) : null;',
  '  var shellUserActivation = typeof navigator !== "undefined" && navigator.userActivation',
  '    && typeof navigator.userActivation.isActive === "boolean" ? navigator.userActivation : null;',
  '  var postToHost = function (msg) { if (rawParentPostMessage !== null) rawParentPostMessage(msg, "*"); };',
  '  var latestTheme = null; var latestExpanded = false; var latestRestore = null; var latestStream = null; var lastEscapeAt = 0;',
  '  var buildStampedPayload = function (data) {',
  '    if (!data || typeof data !== "object" || Array.isArray(data)) return null;',
  '    var t = data.type;',
  '    if (t === HEIGHT_KIND) return { type: t, token: TOKEN, height: data.height };',
  '    if (t === ESCAPE_KIND) {',
  '      if (!latestExpanded) return null;',
  '      var nowEsc = Date.now();',
  '      if (nowEsc - lastEscapeAt < 150) return null;',
  '      lastEscapeAt = nowEsc;',
  '      return { type: t, token: TOKEN };',
  '    }',
  '    if (t === ERROR_KIND) return { type: t, token: TOKEN, sourceKind: data.sourceKind, message: data.message, line: data.line, col: data.col, stack: data.stack };',
  '    if (t === STATE_KIND) return { type: t, token: TOKEN, summary: data.summary, step: data.step, params: data.params, controls: data.controls, snapshot: data.snapshot };',
  '    if (t === PROMPT_KIND) {',
  '      if (shellUserActivation === null || !shellUserActivation.isActive) return null;',
  '      return { type: t, token: TOKEN, mode: data.mode, text: data.text };',
  '    }',
  '    if (t === REACTION_KIND) {',
  '      if (shellUserActivation === null || !shellUserActivation.isActive) return null;',
  '      var rxOut = { type: t, token: TOKEN, kind: data.kind, topic: data.topic, detail: data.detail };',
  '      if (data.outcome !== undefined) rxOut.outcome = data.outcome;',
  '      if (data.errorTag !== undefined) rxOut.errorTag = data.errorTag;',
  '      if (data.conceptId !== undefined) rxOut.conceptId = data.conceptId;',
  '      if (data.escapeHatch !== undefined) rxOut.escapeHatch = data.escapeHatch;',
  '      if (data.sourceRef !== undefined) rxOut.sourceRef = data.sourceRef;',
  '      return rxOut;',
  '    }',
  '    return null;',
  '  };',
  '  window.addEventListener("keydown", function (event) {',
  '    if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;',
  '    if (event.key === "Escape") postToHost({ type: ESCAPE_KIND, token: TOKEN });',
  '  });',
  '  window.addEventListener("message", function (event) {',
  '    if (!inner) return; var win = inner.contentWindow; var data = event.data;',
  '    if (event.source === win && data && typeof data === "object") {',
  '      var stamped = buildStampedPayload(data);',
  '      if (stamped !== null) postToHost(stamped);',
  '      return;',
  '    }',
  '    if (event.source === window.parent && data && typeof data === "object") {',
  '      if (data.type === THEME_KIND) { latestTheme = data; if (win) win.postMessage(data, "*"); }',
  '      else if (data.type === EXPAND_KIND) { latestExpanded = data.expanded === true; if (win) win.postMessage(data, "*"); }',
  '      else if (data.type === MEASURE_KIND) { if (win) win.postMessage(data, "*"); }',
  '      else if (data.type === RESTORE_KIND) { latestRestore = data; if (win) win.postMessage(data, "*"); }',
  '      else if (data.type === STREAM_UPDATE_KIND) { latestStream = data; if (win) win.postMessage(data, "*"); }',
  '    }',
  '  });',
  '  if (inner) {',
  '    inner.addEventListener("load", function () {',
  '      if (latestTheme && inner.contentWindow) inner.contentWindow.postMessage(latestTheme, "*");',
  '      if (latestExpanded && inner.contentWindow) inner.contentWindow.postMessage({ type: EXPAND_KIND, expanded: true }, "*");',
  '      if (latestRestore && inner.contentWindow) inner.contentWindow.postMessage(latestRestore, "*");',
  '      if (latestStream && inner.contentWindow) inner.contentWindow.postMessage(latestStream, "*");',
  '    });',
  '  }',
  '  if (document.currentScript && document.currentScript.parentNode) document.currentScript.parentNode.removeChild(document.currentScript);',
  '})();',
].join('\n')

function buildFrameResizeScript(): string {
  return `(function () {\n${FRAME_RESIZE_STATIC_BODY}`
}

function buildShellRelayScript(tokenLiteral: string): string {
  return `(function () {\n  var TOKEN = ${tokenLiteral};\n${SHELL_RELAY_STATIC_BODY}`
}

/**
 * Assemble the complete `srcDoc` HTML document for an explanation widget iframe, injecting:
 * 1. Strict offline inline CSP (`EXPLAIN_OFFLINE_CSP`),
 * 2. Bridged light/dark CSS custom properties (`--avenlo-explain-*`),
 * 3. Live `avenlo-explain-theme` parent-message listener for reload-free theme sync,
 * 4. Pre-body `error` and `unhandledrejection` listeners (capped at 5 unique reports per load),
 * 5. Frozen `window.avenloExplain = { fillPrompt, sendPrompt, reportReaction, setState }` + DOM fallback,
 * 6. Automatic `ResizeObserver` height reporting on `documentElement` + `body` (`+4px` subpixel safety) and `avenlo-explain:measure`.
 * @param options - Inline HTML fragment and resolved host theme (correlation token stays exclusively in the outer shell).
 * @returns Complete HTML document string for `<iframe srcDoc={...}>`.
 */
export function buildExplainFrameDoc(options: BuildExplainFrameDocOptions): string {
  const { theme } = options
  const tokens = buildExplainThemeTokens(theme)
  const customProps = [
    ...Object.entries(tokens).map(([name, value]) => `${name}: ${value};`),
    `color-scheme: ${theme.colorScheme};`,
  ].join(' ')

  const darkThemeAttr = resolveSafeDarkThemeAttr(options.darkThemeAttr)
  const bridgeScript = buildSnapshotRuntimeScript({
    mode: 'frame',
    ...DEFAULT_FRAME_KIND_LITERALS,
    darkThemeAttrLiteral: serializeSafeInlineJson(darkThemeAttr),
  })
  const resizeScript = buildFrameResizeScript()

  const darkAttr = theme.colorScheme === 'dark' ? ` ${darkThemeAttr}=""` : ''
  const mathScriptTag = options.html.includes('avenloMath')
    ? `<script>${buildExplainMathRuntimeScript()}</script>\n`
    : ''
  const baseCss = `:root { ${customProps} } ${BASE_FRAME_STATIC_CSS}`

  return [
    '<!doctype html>',
    `<html${darkAttr}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${ESCAPED_OFFLINE_CSP_ATTR}">`,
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
  const tokenLiteral = serializeSafeInlineJson(options.token)
  const relayScript = buildShellRelayScript(tokenLiteral)
  const shellCss =
    'html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; '
    + `background: transparent; color-scheme: ${options.colorScheme}; } `
    + 'iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; }'

  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ESCAPED_SHELL_CSP_ATTR}">`,
    `<style>${shellCss}</style>`,
    '</head>',
    '<body>',
    `<iframe id="avenlo-explain-inner" sandbox="${ESCAPED_FRAME_SANDBOX_ATTR}" srcdoc="${escapeHtml(options.innerDoc, 'double-quoted-attr')}"></iframe>`,
    `<script>${relayScript}</script>`,
    '</body>',
    '</html>',
  ].join('\n')
}
