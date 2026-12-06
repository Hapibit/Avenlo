/**
 * Pure standalone offline HTML5 exporter, Windows-safe filename sanitizer, and clipboard source copy helpers
 * for Avenlo interactive explanation widgets. Reuses the exact offline CSP and theme token contract from `frame.ts`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/export-standalone
 */

import { buildExplainThemeTokens, EXPLAIN_OFFLINE_CSP } from './frame.ts'
import type { ExplainResolvedTheme } from './frame.ts'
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

const STANDALONE_SHIM_SCRIPT = [
  '(function () {',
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
  '        setState: noop',
  '      })',
  '    });',
  '  }',
  '  if (document.currentScript && document.currentScript.parentNode) {',
  '    document.currentScript.parentNode.removeChild(document.currentScript);',
  '  }',
  '})();',
].join('\n')

/**
 * Wrap an interactive explanation widget HTML fragment into a self-contained offline HTML5 document.
 * Preserves {@link EXPLAIN_OFFLINE_CSP} (zero external network requests), embeds sanitized `--avenlo-explain-*`
 * light/dark theme tokens, HTML-escapes `<title>` and header markup, injects a safe offline `window.avenloExplain`
 * no-op shim (plus `avenloMath` when referenced), and centers the widget in a responsive card shell.
 * @param options - Widget title, HTML fragment, and resolved host theme.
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
    `<script>${STANDALONE_SHIM_SCRIPT}</script>`,
    `${mathScriptTag}</head>`,
    `<body${darkAttr}>`,
    '<main class="avenlo-standalone-shell" data-avenlo-standalone="true">',
    `<header class="avenlo-standalone-header"><h1 class="avenlo-standalone-heading">${escapedDocName}</h1></header>`,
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
