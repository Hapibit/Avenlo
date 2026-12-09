/**
 * Pure standalone offline HTML5 exporter, Windows-safe filename sanitizer, and clipboard source copy helpers
 * for Avenlo interactive explanation widgets. Reuses the exact offline CSP and theme token contract from `frame.ts`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/export-standalone
 */

import { sanitizeExplainStateSnapshot } from './bridge.ts'
import {
  buildExplainThemeTokens,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS,
  MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS,
  MAX_EXPLAIN_STATE_SUMMARY_CHARS,
} from './frame.ts'
import type { ExplainResolvedTheme, ExplainStateSnapshot } from './frame.ts'
import { buildExplainMathRuntimeScript } from './math-runtime.ts'

/** Fallback filename used whenever a widget title is empty, strips to nothing, or collides with a Windows device name. */
export const DEFAULT_EXPLAIN_EXPORT_FILENAME = 'avenlo-explainer.html'

/** Maximum Unicode code point length kept for the filename stem before appending `.html`. */
export const MAX_EXPLAIN_EXPORT_STEM_CHARS = 80

const DEFAULT_STANDALONE_DOC_NAME = 'Avenlo Explainer'

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu

/** Input payload for {@link buildStandaloneExplainHtml} and {@link downloadStandaloneExplainHtml}. */
export interface BuildStandaloneExplainHtmlOptions {
  /** Human-readable widget title placed in the escaped `<title>` and standalone header. */
  readonly title: string
  /** Validated inline interactive HTML fragment emitted by `avenlo_explain_widget`. */
  readonly html: string
  /** Resolved host light/dark palette and CSS custom property tokens. */
  readonly theme: ExplainResolvedTheme
  /** Optional interactive state snapshot embedded and automatically restored when the standalone page opens. */
  readonly initialSnapshot?: ExplainStateSnapshot | null
}

/** Discriminated outcome returned by {@link downloadStandaloneExplainHtml}. */
export type ExplainExportOutcome =
  | {
    /** File download was triggered cleanly via a Blob URL. */
    readonly status: 'downloaded'
    /** Sanitized Windows-safe `.html` filename supplied to the download anchor. */
    readonly filename: string
    /** UTF-8 byte size of the generated standalone HTML document. */
    readonly bytes: number
  }
  | {
    /** Download could not run in the current state or environment. */
    readonly status: 'unavailable'
    /** Bounded failure reason code. */
    readonly reason: 'empty-html' | 'dom-unavailable' | 'blob-url-failed'
  }

/** Discriminated outcome returned by {@link copyExplainWidgetSource}. */
export type ExplainCopySourceOutcome =
  | {
    /** Widget HTML source was written to the clipboard. */
    readonly status: 'copied'
    /** Clipboard mechanism that accepted the write. */
    readonly method: 'clipboard' | 'exec-command'
    /** UTF-16 character length written to the clipboard. */
    readonly chars: number
  }
  | {
    /** Clipboard write failed or was unavailable. */
    readonly status: 'failed'
    /** Bounded failure reason code. */
    readonly reason: 'empty-html' | 'clipboard-denied' | 'clipboard-unavailable'
  }

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;')
}

function stripControlChars(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 32 || code === 127) {
      out += ' '
    } else {
      out += raw.charAt(i)
    }
  }
  return out
}

function normalizeSingleLine(raw: string): string {
  return stripControlChars(raw).replace(/\s+/gu, ' ').trim()
}

/**
 * Check whether a finalized widget HTML fragment contains non-whitespace markup suitable for export or copy.
 * @param html - Candidate widget HTML fragment.
 * @returns `true` when `html` is a non-empty string after trimming.
 */
export function canExportExplainWidgetHtml(html: string | undefined): boolean {
  return typeof html === 'string' && html.trim().length > 0
}

/**
 * Sanitize a widget title into a Windows-safe `.html` filename, removing illegal characters (`<>:"/\|?*`),
 * ASCII control characters, leading/trailing dots or whitespace, and Windows reserved device names (`CON`, `NUL`, etc.).
 * @param title - Raw widget title, or `undefined`.
 * @returns Bounded Windows-safe filename ending in `.html`, falling back to {@link DEFAULT_EXPLAIN_EXPORT_FILENAME}.
 */
export function buildExplainExportFilename(title?: string): string {
  if (typeof title !== 'string') return DEFAULT_EXPLAIN_EXPORT_FILENAME
  const stripped = stripControlChars(title).trim().replace(/\.html?$/iu, '')
  const sanitized = stripped
    .replace(/[<>:"/\\|?*]+/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/(?:\s*-\s*)+/gu, '-')
    .replace(/^[\s.-]+|[\s.-]+$/gu, '')
  const bounded = Array.from(sanitized)
    .slice(0, MAX_EXPLAIN_EXPORT_STEM_CHARS)
    .join('')
    .replace(/^[\s.-]+|[\s.-]+$/gu, '')
  if (bounded.length === 0) return DEFAULT_EXPLAIN_EXPORT_FILENAME
  const baseBeforeDot = bounded.split('.')[0]?.trim() ?? ''
  if (baseBeforeDot.length === 0 || WINDOWS_RESERVED_DEVICE_RE.test(baseBeforeDot)) {
    return DEFAULT_EXPLAIN_EXPORT_FILENAME
  }
  return `${bounded}.html`
}

function serializeSafeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\//gu, '\\u002f')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029')
}

function buildStandaloneBridgeScript(initialSnapshot: ExplainStateSnapshot | null): string {
  const initialLiteral = initialSnapshot === null ? 'null' : serializeSafeInlineJson(initialSnapshot)
  const restoreKindLiteral = JSON.stringify(EXPLAIN_RESTORE_STATE_WIRE_KIND)
  return [
    '(function () {',
    `  var INITIAL_SNAPSHOT = ${initialLiteral};`,
    `  var RESTORE_KIND = ${restoreKindLiteral};`,
    `  var MAX_STATE_CHARS = ${String(MAX_EXPLAIN_STATE_SUMMARY_CHARS)};`,
    `  var MAX_PARAM_KEYS = ${String(MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS)};`,
    `  var MAX_CONTROL_KEYS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS)};`,
    `  var MAX_CONTROL_KEY_CHARS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS)};`,
    `  var MAX_CONTROL_VAL_CHARS = ${String(MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS)};`,
    '  var currentSnapshot = INITIAL_SNAPSHOT;',
    '  var restoringDom = false;',
    '  var hasExplicitState = Boolean(INITIAL_SNAPSHOT && (INITIAL_SNAPSHOT.step !== undefined || INITIAL_SNAPSHOT.params !== undefined));',
    '  function cleanSingleLine(raw) {',
    '    var out = "";',
    '    for (var i = 0; i < raw.length; i++) {',
    '      var c = raw.charCodeAt(i);',
    '      if (c === 9 || c === 10 || c === 13) out += " ";',
    '      else if (c >= 32 && c !== 127) out += raw.charAt(i);',
    '    }',
    '    return out.replace(/\\s+/g, " ").trim();',
    '  }',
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
    '  function collectDomControls() {',
    '    if (typeof document === "undefined") return undefined;',
    '    var root = document.querySelector ? (document.querySelector(".avenlo-standalone-body") || document.body) : document.body;',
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
    '      out[key] = (type === "checkbox" || type === "radio") ? Boolean(el.checked) : String(el.value === undefined || el.value === null ? "" : el.value).slice(0, MAX_CONTROL_VAL_CHARS);',
    '      count += 1;',
    '    }',
    '    return count > 0 ? out : undefined;',
    '  }',
    '  function applyDomControls(controlsMap) {',
    '    if (!controlsMap || typeof controlsMap !== "object" || Array.isArray(controlsMap) || typeof document === "undefined") return;',
    '    var root = document.querySelector ? (document.querySelector(".avenlo-standalone-body") || document.body) : document.body;',
    '    if (!root || typeof root.querySelectorAll !== "function") return;',
    '    var controls = root.querySelectorAll("input, select, textarea");',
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
    '            if (typeof el.dispatchEvent === "function" && typeof Event === "function") el.dispatchEvent(new Event("change", { bubbles: true }));',
    '          }',
    '        } else if (typeof saved === "string" && String(el.value || "") !== saved) {',
    '          el.value = saved;',
    '          if (typeof el.dispatchEvent === "function" && typeof Event === "function") {',
    '            el.dispatchEvent(new Event("input", { bubbles: true }));',
    '            el.dispatchEvent(new Event("change", { bubbles: true }));',
    '          }',
    '        }',
    '      }',
    '    } finally {',
    '      restoringDom = false;',
    '    }',
    '  }',
    '  function renderStateStatus(summaryText) {',
    '    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;',
    '    var el = document.querySelector("[data-avenlo-standalone-state]");',
    '    if (!el) return;',
    '    if (summaryText && summaryText.length > 0) {',
    '      el.textContent = summaryText;',
    '      el.hidden = false;',
    '    } else {',
    '      el.textContent = "";',
    '      el.hidden = true;',
    '    }',
    '  }',
    '  function normalizeState(payload, includeControls) {',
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
    '      } else { return null; }',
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
    '      } else { return null; }',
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
    '      cleanControls = collectDomControls();',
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
    '    var snap = normalizeState(payload, true);',
    '    if (snap === null || snap.summary.length === 0) return false;',
    '    hasExplicitState = true;',
    '    currentSnapshot = snap;',
    '    renderStateStatus(snap.summary);',
    '    return true;',
    '  }',
    '  function getSnapshot() {',
    '    return cloneSnapshot(currentSnapshot);',
    '  }',
    '  function restoreSnapshot(rawSnapshot) {',
    '    var snap = normalizeState(rawSnapshot, false);',
    '    if (snap === null) return false;',
    '    currentSnapshot = snap;',
    '    renderStateStatus(snap.summary);',
    '    if (snap.controls) applyDomControls(snap.controls);',
    '    if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {',
    '      window.dispatchEvent(new CustomEvent(RESTORE_KIND, { detail: cloneSnapshot(snap) }));',
    '    }',
    '    return true;',
    '  }',
    '  if (typeof window.avenloExplain === "undefined") {',
    '    var noop = function () { return false; };',
    '    Object.defineProperty(window, "avenloExplain", {',
    '      configurable: false,',
    '      enumerable: true,',
    '      writable: false,',
    '      value: Object.freeze({',
    '        fillPrompt: noop,',
    '        sendPrompt: noop,',
    '        reportReaction: noop,',
    '        setState: setState,',
    '        getSnapshot: getSnapshot,',
    '        restoreSnapshot: restoreSnapshot',
    '      })',
    '    });',
    '  }',
    '  function hydrateInitial() {',
    '    if (INITIAL_SNAPSHOT !== null) restoreSnapshot(INITIAL_SNAPSHOT);',
    '  }',
    '  if (typeof document !== "undefined") {',
    '    if (document.readyState === "loading" && typeof window.addEventListener === "function") {',
    '      window.addEventListener("DOMContentLoaded", hydrateInitial);',
    '    } else {',
    '      hydrateInitial();',
    '    }',
    '    if (typeof document.addEventListener === "function") {',
    '      var onDomInteract = function () {',
    '        if (restoringDom) return;',
    '        var controls = collectDomControls();',
    '        if (!controls) return;',
    '        if (currentSnapshot) {',
    '          var next = cloneSnapshot(currentSnapshot);',
    '          next.controls = controls;',
    '          currentSnapshot = next;',
    '        } else if (!hasExplicitState) {',
    '          currentSnapshot = { summary: "", controls: controls };',
    '        }',
    '      };',
    '      document.addEventListener("input", onDomInteract);',
    '      document.addEventListener("change", onDomInteract);',
    '    }',
    '  }',
    '  if (document.currentScript && document.currentScript.parentNode) {',
    '    document.currentScript.parentNode.removeChild(document.currentScript);',
    '  }',
    '})();',
  ].join('\n')
}

/**
 * Wrap an interactive explanation widget HTML fragment into a self-contained offline HTML5 document.
 * Preserves {@link EXPLAIN_OFFLINE_CSP} (zero external network requests), embeds sanitized `--avenlo-explain-*`
 * light/dark theme tokens, HTML-escapes `<title>` and header markup, injects a working offline `window.avenloExplain`
 * state bridge (`setState`, `getSnapshot`, `restoreSnapshot`) initialized with `initialSnapshot` (plus `avenloMath`
 * when referenced), and centers the widget in a responsive card shell.
 * @param options - Widget title, HTML fragment, resolved host theme, and optional state snapshot.
 * @returns Complete standalone HTML5 document ready to save as `.html` and open locally.
 */
export function buildStandaloneExplainHtml(options: BuildStandaloneExplainHtmlOptions): string {
  const tokens = buildExplainThemeTokens(options.theme)
  const customProps = [
    ...Object.entries(tokens).map(([name, value]) => `${name}: ${value};`),
    `color-scheme: ${options.theme.colorScheme};`,
  ].join(' ')

  const docName = normalizeSingleLine(options.title) || DEFAULT_STANDALONE_DOC_NAME
  const escapedDocName = escapeHtml(docName)
  const initialSnapshot = options.initialSnapshot === undefined || options.initialSnapshot === null
    ? null
    : sanitizeExplainStateSnapshot(options.initialSnapshot)
  const initialSummary = initialSnapshot?.summary ?? ''
  const escapedInitialSummary = escapeHtml(initialSummary)
  const standaloneBridgeScript = buildStandaloneBridgeScript(initialSnapshot)
  const darkAttr = options.theme.colorScheme === 'dark' ? ' data-ds-dark-theme=""' : ''
  const shellShadow = options.theme.colorScheme === 'dark'
    ? '0 10px 30px rgba(0, 0, 0, 0.35)'
    : '0 8px 24px rgba(15, 23, 42, 0.08)'
  const mathScriptTag = options.html.includes('avenloMath')
    ? `<script>${buildExplainMathRuntimeScript()}</script>\n`
    : ''

  const standaloneCss = [
    `:root { ${customProps} }`,
    '*, *::before, *::after { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; min-height: 100%; background: var(--avenlo-explain-surface); '
    + 'background: color-mix(in srgb, var(--avenlo-explain-surface) 96%, var(--avenlo-explain-fg)); '
    + 'color: var(--avenlo-explain-fg); '
    + "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', "
    + "'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif; font-size: 14px; line-height: 1.5; "
    + '-webkit-font-smoothing: antialiased; }',
    'body { padding: clamp(16px, 3vw, 32px) clamp(12px, 2.5vw, 24px); }',
    '.avenlo-standalone-shell { width: 100%; max-width: 960px; margin: 0 auto; border-radius: 14px; '
    + `border: 1px solid var(--avenlo-explain-border); background: var(--avenlo-explain-bg); box-shadow: ${shellShadow}; overflow: hidden; }`,
    '.avenlo-standalone-header { padding: 14px 20px; border-bottom: 1px solid var(--avenlo-explain-border); }',
    '.avenlo-standalone-heading { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.35; '
    + 'color: var(--avenlo-explain-fg); word-break: break-word; }',
    '.avenlo-standalone-state { margin: 4px 0 0; font-size: 12px; line-height: 1.4; '
    + 'color: var(--avenlo-explain-muted); word-break: break-word; }',
    '.avenlo-standalone-body { padding: clamp(12px, 2.5vw, 20px); overflow-x: auto; }',
    '@media (max-width: 640px) { body { padding: 10px; } .avenlo-standalone-shell { border-radius: 10px; } '
    + '.avenlo-standalone-header { padding: 12px 14px; } .avenlo-standalone-body { padding: 12px; } }',
  ].join('\n')

  return [
    '<!doctype html>',
    `<html${darkAttr}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(EXPLAIN_OFFLINE_CSP)}">`,
    `<title>${escapedDocName}</title>`,
    `<style>\n${standaloneCss}\n</style>`,
    `<script>${standaloneBridgeScript}</script>`,
    `${mathScriptTag}</head>`,
    `<body${darkAttr}>`,
    '<main class="avenlo-standalone-shell" data-avenlo-standalone="true">',
    `<header class="avenlo-standalone-header"><h1 class="avenlo-standalone-heading">${escapedDocName}</h1><p class="avenlo-standalone-state" data-avenlo-standalone-state=""${initialSummary.length > 0 ? '' : ' hidden'}>${escapedInitialSummary}</p></header>`,
    '<div class="avenlo-standalone-body">',
    options.html,
    '</div>',
    '</main>',
    '</body>',
    '</html>',
  ].join('\n')
}

/**
 * Trigger a browser download of a standalone offline `.html` file for an explanation widget,
 * immediately revoking the temporary Blob URL after initiating the download.
 * @param options - Widget title, HTML fragment, and resolved host theme.
 * @returns Discriminated {@link ExplainExportOutcome} describing download success or failure.
 */
export function downloadStandaloneExplainHtml(options: BuildStandaloneExplainHtmlOptions): ExplainExportOutcome {
  if (!canExportExplainWidgetHtml(options.html)) {
    return { status: 'unavailable', reason: 'empty-html' }
  }
  if (
    typeof document === 'undefined'
    || typeof Blob !== 'function'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
    || typeof URL.revokeObjectURL !== 'function'
  ) {
    return { status: 'unavailable', reason: 'dom-unavailable' }
  }
  const doc = buildStandaloneExplainHtml(options)
  const filename = buildExplainExportFilename(options.title)
  const blob = new Blob([doc], { type: 'text/html;charset=utf-8' })
  let objectUrl: string
  try {
    objectUrl = URL.createObjectURL(blob)
  } catch {
    return { status: 'unavailable', reason: 'blob-url-failed' }
  }
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  const bodyEl = document.querySelector('body')
  try {
    bodyEl?.appendChild(anchor)
    anchor.click()
  } finally {
    anchor.remove()
    URL.revokeObjectURL(objectUrl)
  }
  return { status: 'downloaded', filename, bytes: blob.size }
}

function copyViaExecCommand(sourceHtml: string): boolean {
  if (typeof document === 'undefined') return false
  /* oxlint-disable typescript/no-deprecated */
  const exec = typeof document.execCommand === 'function'
    ? document.execCommand.bind(document)
    : undefined
  if (exec === undefined) return false
  const bodyEl = document.querySelector('body')
  if (bodyEl === null) return false
  const area = document.createElement('textarea')
  area.value = sourceHtml
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  area.style.top = '0'
  bodyEl.appendChild(area)
  area.select()
  try {
    return exec('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
  /* oxlint-enable typescript/no-deprecated */
}

/**
 * Copy a widget's raw HTML source via `navigator.clipboard.writeText`, falling back gracefully to
 * `document.execCommand('copy')` when the async Clipboard API is unavailable or rejected.
 * @param html - Raw widget HTML fragment to place on the clipboard.
 * @returns Discriminated {@link ExplainCopySourceOutcome} reporting copy method or failure reason.
 */
export async function copyExplainWidgetSource(html: string): Promise<ExplainCopySourceOutcome> {
  if (!canExportExplainWidgetHtml(html)) {
    return { status: 'failed', reason: 'empty-html' }
  }
  let hadAsyncClipboard = false
  if (typeof navigator !== 'undefined') {
    /* oxlint-disable-next-line typescript/no-unnecessary-condition */
    if (typeof navigator.clipboard?.writeText === 'function') {
      hadAsyncClipboard = true
      try {
        await navigator.clipboard.writeText(html)
        return { status: 'copied', method: 'clipboard', chars: html.length }
      } catch {
        // Fall through to execCommand fallback before reporting clipboard failure.
      }
    }
  }
  if (copyViaExecCommand(html)) {
    return { status: 'copied', method: 'exec-command', chars: html.length }
  }
  return {
    status: 'failed',
    reason: hadAsyncClipboard ? 'clipboard-denied' : 'clipboard-unavailable',
  }
}
