/**
 * Zero-popup structural injection guards for human-supervised Skydive execution:
 * - Blocks dangerous URI schemes (`javascript:`, `vbscript:`, `file:///`, `data:text/html`)
 *   when typing into a browser foreground window.
 * - Wraps external OCR/UIA desktop strings with explicit untrusted-data delimiters.
 * Never shows modal/R2 popups; enforces silent deterministic guards only.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-structural-guards
 */
const CHROMIUM_BROWSER_PROCESS_RE = /^(?:chrome|msedge|edge|chromium|brave|vivaldi|opera|arc|comet)(?:\.exe)?$/iu

/** Return `true` when `processName` / `exePath` denotes an attachable Chromium-family browser. */
export function isChromiumBrowserProcess(processName?: string, exePath?: string): boolean {
  const proc = (processName ?? '').trim()
  if (proc.length > 0 && CHROMIUM_BROWSER_PROCESS_RE.test(proc)) return true
  const path = (exePath ?? '').trim()
  if (path.length === 0) return false
  const slashIdx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  const base = slashIdx >= 0 ? path.slice(slashIdx + 1) : path
  return CHROMIUM_BROWSER_PROCESS_RE.test(base)
}

/** Opening delimiter wrapping external untrusted OCR/UIA desktop text passed to models. */
export const UNTRUSTED_DESKTOP_DATA_OPEN = '<untrusted_desktop_data>'
/** Closing delimiter wrapping external untrusted OCR/UIA desktop text passed to models. */
export const UNTRUSTED_DESKTOP_DATA_CLOSE = '</untrusted_desktop_data>'

const OTHER_BROWSER_PROCESS_RE = new RegExp(
  '^(?:firefox|waterfox|librewolf|safari|iexplore|360chrome|360se|'
  + 'qqbrowser|sogouexplorer|ucbrowser|quark|maxthon|tor)(?:\\.exe)?$',
  'iu',
)
const BROWSER_TITLE_RE = new RegExp(
  '(?:\\b(?:google\\s+chrome|microsoft\\s+edge|mozilla\\s+firefox|brave|vivaldi|opera|chromium|arc)\\b|'
  + '夸克浏览器|360安全浏览器|QQ浏览器)\\s*$',
  'iu',
)
const DANGEROUS_URI_SCHEME_RE = /(?:^|[\s"'`(])(?:javascript\s*:|vbscript\s*:|file\s*:(?:\/\/|\\\\)|data\s*:\s*text\/html)/iu

/** Return `true` when the active foreground process/window is a web browser. */
export function isBrowserForegroundProcess(
  processName?: string,
  exePath?: string,
  windowTitle?: string,
): boolean {
  if (isChromiumBrowserProcess(processName, exePath)) return true
  const proc = (processName ?? '').trim()
  if (proc.length > 0 && OTHER_BROWSER_PROCESS_RE.test(proc)) return true
  const path = (exePath ?? '').trim()
  if (path.length > 0) {
    const slashIdx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
    const base = slashIdx >= 0 ? path.slice(slashIdx + 1) : path
    if (OTHER_BROWSER_PROCESS_RE.test(base)) return true
  }
  const title = (windowTitle ?? '').trim()
  return title.length > 0 && BROWSER_TITLE_RE.test(title)
}

function stripControlAndZeroWidthChars(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || (code >= 0x200b && code <= 0x200f) || code === 0xfeff) {
      continue
    }
    out += text.charAt(i)
  }
  return out
}

/**
 * Return `true` when `text` contains a dangerous executable or local-file URI scheme
 * (`javascript:`, `vbscript:`, `file:///`, `data:text/html`) that must never be typed into a browser.
 */
export function isDangerousBrowserUriInput(text: string): boolean {
  if (text.length === 0) return false
  return DANGEROUS_URI_SCHEME_RE.test(stripControlAndZeroWidthChars(text))
}

/**
 * Wrap untrusted external OCR/UIA desktop strings inside explicit data delimiters,
 * escaping any embedded closing tags so adversarial screen text cannot break out.
 */
export function wrapUntrustedDesktopData(rawText: string): string {
  const escaped = rawText.replace(
    /<\/?\s*untrusted_desktop_data\b[^>]*>/giu,
    match => match.replace(/</gu, '&lt;').replace(/>/gu, '&gt;'),
  )
  return `${UNTRUSTED_DESKTOP_DATA_OPEN}${escaped}${UNTRUSTED_DESKTOP_DATA_CLOSE}`
}
