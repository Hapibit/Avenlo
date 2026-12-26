/**
 * Pure fault-tolerant streaming JSON extractor, unclosed `<script>` trimmer,
 * and sandboxed incremental preview document builder for `avenlo_explain_widget`.
 *
 * Keeps zero DOM or React coupling so browser components and node/jsdom unit tests
 * execute identical logic without throwing on incomplete streaming JSON deltas.
 *
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/streaming-preview
 */

import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  type ExplainResolvedTheme,
} from './frame.ts'
import { prepareStreamingPreviewHtml, trimStreamingScripts } from './streaming-html-scanner.ts'

export { prepareStreamingPreviewHtml, trimStreamingScripts }

/** Throttle interval in milliseconds for flushing streamed HTML updates into the preview iframe. */
export const STREAMING_PREVIEW_THROTTLE_MS = 150

/** Minimum height in CSS pixels for an active streaming preview stage. */
export const STREAMING_PREVIEW_MIN_HEIGHT_PX = 140

/** Default initial height in CSS pixels before the first preview measurement arrives. */
export const STREAMING_PREVIEW_DEFAULT_HEIGHT_PX = 220

/** Maximum height in CSS pixels for the streaming preview stage before final settlement. */
export const STREAMING_PREVIEW_MAX_HEIGHT_PX = 480

/** Partial tool-call arguments recovered from an incomplete or complete streaming JSON payload. */
export interface PartialExplainArgs {
  readonly title?: string
  readonly summary?: string
  readonly action?: 'create' | 'update'
  readonly html?: string
  readonly widgetId?: string
}

/** Structural subset of `PartialArguments` exposed by `PreparingToolCall.args`. */
export interface PartialArgsReaderLike {
  readonly text?: (key: string) => string | undefined
}

const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
}

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function skipJsonWhitespace(raw: string, start: number): number {
  let pos = start
  while (pos < raw.length && isJsonWhitespace(raw.charCodeAt(pos))) {
    pos += 1
  }
  return pos
}

interface ScannedJsonString {
  readonly value: string
  readonly nextPos: number
  readonly closed: boolean
}

function scanJsonString(raw: string, quotePos: number): ScannedJsonString {
  let out = ''
  let i = quotePos + 1
  const len = raw.length
  while (i < len) {
    const ch = raw[i]
    if (ch === undefined) break
    if (ch === '"') {
      return { value: out, nextPos: i + 1, closed: true }
    }
    if (ch !== '\\') {
      out += ch
      i += 1
      continue
    }
    const esc = raw[i + 1]
    if (esc === undefined) {
      return { value: out, nextPos: len, closed: false }
    }
    if (esc === 'u') {
      const hex = raw.slice(i + 2, i + 6)
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/u.test(hex)) {
        return { value: out, nextPos: len, closed: false }
      }
      out += String.fromCharCode(Number.parseInt(hex, 16))
      i += 6
      continue
    }
    const decoded = JSON_SIMPLE_ESCAPES[esc]
    if (decoded === undefined) {
      return { value: out, nextPos: len, closed: false }
    }
    out += decoded
    i += 2
  }
  return { value: out, nextPos: len, closed: false }
}

function skipNestedJsonValue(raw: string, start: number): number {
  const first = raw[start]
  if (first === '"' || first === undefined) {
    return first === '"' ? scanJsonString(raw, start).nextPos : start
  }
  if (first === '{' || first === '[') {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{' || ch === '[') {
        depth += 1
      } else if (ch === '}' || ch === ']') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
    return raw.length
  }
  let pos = start
  while (pos < raw.length) {
    const ch = raw[pos]
    if (ch === ',' || ch === '}' || ch === ']' || (ch !== undefined && isJsonWhitespace(ch.charCodeAt(0)))) {
      break
    }
    pos += 1
  }
  return pos
}

function assignPartialField(target: {
  title?: string
  summary?: string
  action?: 'create' | 'update'
  html?: string
  widgetId?: string
}, key: string, value: string): void {
  if (key === 'title') {
    const trimmed = value.trim()
    if (trimmed.length > 0) target.title = trimmed
    return
  }
  if (key === 'summary') {
    const trimmed = value.trim()
    if (trimmed.length > 0) target.summary = trimmed
    return
  }
  if (key === 'action') {
    if (value === 'create' || value === 'update') target.action = value
    return
  }
  if (key === 'html') {
    target.html = value
    return
  }
  if (key === 'widget_id' || key === 'widgetId') {
    const trimmed = value.trim()
    if (trimmed.length > 0) target.widgetId = trimmed
  }
}

/**
 * Fault-tolerantly extract arrived top-level `title`, `summary`, `action`, `html`, and `widgetId`
 * fields from a streaming (possibly unclosed) JSON string or parsed argument record.
 * Properly decodes `\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\uXXXX` escapes,
 * drops incomplete trailing escape sequences, and ignores keys nested inside string or object values.
 * @param rawArgs - Partial or complete JSON argument string, or an already-parsed object.
 * @returns Extracted partial argument fields.
 */
export function extractPartialExplainArgs(
  rawArgs: string | Readonly<Record<string, unknown>> | null | undefined,
): PartialExplainArgs {
  if (rawArgs === null || rawArgs === undefined) return {}
  const result: {
    title?: string
    summary?: string
    action?: 'create' | 'update'
    html?: string
    widgetId?: string
  } = {}

  if (typeof rawArgs !== 'string') {
    if (Array.isArray(rawArgs)) return {}
    for (const key of ['title', 'summary', 'action', 'html', 'widget_id', 'widgetId'] as const) {
      const val = rawArgs[key]
      if (typeof val === 'string') {
        assignPartialField(result, key, val)
      }
    }
    return result
  }

  let pos = skipJsonWhitespace(rawArgs, 0)
  if (rawArgs[pos] !== '{') return result
  pos += 1

  while (pos < rawArgs.length) {
    pos = skipJsonWhitespace(rawArgs, pos)
    if (pos >= rawArgs.length || rawArgs[pos] === '}') break
    if (rawArgs[pos] === ',') {
      pos += 1
      continue
    }
    if (rawArgs[pos] !== '"') break
    const keyScan = scanJsonString(rawArgs, pos)
    if (!keyScan.closed) break
    pos = skipJsonWhitespace(rawArgs, keyScan.nextPos)
    if (rawArgs[pos] !== ':') break
    pos = skipJsonWhitespace(rawArgs, pos + 1)
    if (pos >= rawArgs.length) break

    if (rawArgs[pos] === '"') {
      const valueScan = scanJsonString(rawArgs, pos)
      assignPartialField(result, keyScan.value, valueScan.value)
      pos = valueScan.nextPos
      if (!valueScan.closed) break
      continue
    }

    pos = skipNestedJsonValue(rawArgs, pos)
  }

  return result
}

/**
 * Extract arrived partial arguments from a `PreparingToolCall.args` (`PartialArguments`) reader.
 * @param args - Lazy partial-argument view from a preparing tool block.
 * @returns Extracted partial argument fields.
 */
export function readPartialArgsFromPreparingBlock(
  args: PartialArgsReaderLike | null | undefined,
): PartialExplainArgs {
  if (args === null || args === undefined || typeof args.text !== 'function') {
    return {}
  }
  const result: {
    title?: string
    summary?: string
    action?: 'create' | 'update'
    html?: string
    widgetId?: string
  } = {}
  for (const key of ['title', 'summary', 'action', 'html', 'widget_id', 'widgetId'] as const) {
    const val = args.text(key)
    if (typeof val === 'string') {
      assignPartialField(result, key, val)
    }
  }
  return result
}

/**
 * Clamp a measured streaming preview height into `[140, 480]` CSS pixels.
 * @param candidate - Reported iframe content height.
 * @returns Bounded pixel height.
 */
export function clampStreamingPreviewHeight(candidate: number): number {
  if (!Number.isFinite(candidate)) return STREAMING_PREVIEW_DEFAULT_HEIGHT_PX
  return Math.min(
    STREAMING_PREVIEW_MAX_HEIGHT_PX,
    Math.max(STREAMING_PREVIEW_MIN_HEIGHT_PX, Math.round(candidate)),
  )
}

const STREAM_PREVIEW_STYLE = [
  'html, body { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }',
  '@media (prefers-reduced-motion: no-preference) {',
  '  .avenlo-stream-enter { animation: avenlo-stream-enter 220ms cubic-bezier(0.22, 1, 0.36, 1) both; }',
  '}',
  '@keyframes avenlo-stream-enter {',
  '  from { opacity: 0; transform: translateY(4px); }',
  '  to { opacity: 1; transform: none; }',
  '}',
].join('\n')

/**
 * Build the inline frame script reconciling streamed HTML updates into `#avenlo-explain-stream-root`.
 * Unchanged nodes persist across 150ms ticks without flicker, newly arrived elements animate softly
 * (honoring `prefers-reduced-motion`), and each completed `<script>` block executes once on arrival.
 * @returns Self-executing inline JavaScript source string for the preview iframe.
 */
export function buildExplainStreamingSyncScript(): string {
  return [
    '(function () {',
    `  var UPDATE_KIND = ${JSON.stringify(EXPLAIN_STREAM_UPDATE_WIRE_KIND)};`,
    '  var root = document.getElementById("avenlo-explain-stream-root");',
    '  if (!root) return;',
    '  var executedScripts = new Set();',
    '  function scopeSegment(el) {',
    '    var id = (el && el.nodeType === 1 && el.getAttribute) ? (el.getAttribute("id") || "") : "";',
    '    return [el.nodeName, id];',
    '  }',
    '  function scriptSignature(node) {',
    '    var pairs = [];',
    '    if (node.attributes) {',
    '      for (var i = 0; i < node.attributes.length; i += 1) {',
    '        pairs.push([node.attributes[i].name, node.attributes[i].value]);',
    '      }',
    '      pairs.sort(function (a, b) {',
    '        return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0)));',
    '      });',
    '    }',
    '    return JSON.stringify([pairs, node.textContent || ""]);',
    '  }',
    '  function nextScriptKey(node, scope, seen) {',
    '    var base = JSON.stringify([scope, scriptSignature(node)]);',
    '    var ord = seen[base] || 0;',
    '    seen[base] = ord + 1;',
    '    return base + "#" + ord;',
    '  }',
    '  function syncAttrs(cur, next) {',
    '    var i, attrs = cur.attributes;',
    '    for (i = attrs.length - 1; i >= 0; i -= 1) {',
    '      var name = attrs[i].name;',
    '      if (name === "class" && cur.classList && cur.classList.contains("avenlo-stream-enter")) continue;',
    '      if (!next.hasAttribute(name)) cur.removeAttribute(name);',
    '    }',
    '    attrs = next.attributes;',
    '    for (i = 0; i < attrs.length; i += 1) {',
    '      var attrName = attrs[i].name;',
    '      var attrVal = attrs[i].value;',
    '      if (attrName === "class" && cur.classList && cur.classList.contains("avenlo-stream-enter")) {',
    '        var merged = attrVal ? attrVal + " avenlo-stream-enter" : "avenlo-stream-enter";',
    '        if (cur.getAttribute("class") !== merged) cur.setAttribute("class", merged);',
    '        continue;',
    '      }',
    '      if (cur.getAttribute(attrName) !== attrVal) cur.setAttribute(attrName, attrVal);',
    '    }',
    '  }',
    '  function makeExecutableScript(node) {',
    '    var script = document.createElement("script");',
    '    for (var i = 0; i < node.attributes.length; i += 1) {',
    '      script.setAttribute(node.attributes[i].name, node.attributes[i].value);',
    '    }',
    '    script.textContent = node.textContent;',
    '    return script;',
    '  }',
    '  function prepareInsertedNode(target, seen, scope) {',
    '    if (target.nodeName === "SCRIPT") {',
    '      var key = nextScriptKey(target, scope, seen);',
    '      if (executedScripts.has(key)) return target;',
    '      executedScripts.add(key);',
    '      return makeExecutableScript(target);',
    '    }',
    '    if (target.nodeType === 1) {',
    '      var childScope = scope.concat([scopeSegment(target)]);',
    '      var children = Array.prototype.slice.call(target.childNodes);',
    '      for (var j = 0; j < children.length; j += 1) {',
    '        var child = children[j];',
    '        var prepared = prepareInsertedNode(child, seen, childScope);',
    '        if (prepared !== child) target.replaceChild(prepared, child);',
    '      }',
    '    }',
    '    return target;',
    '  }',
    '  function syncChildren(cur, next, seen, scope) {',
    '    var want = Array.prototype.slice.call(next.childNodes);',
    '    var have = Array.prototype.slice.call(cur.childNodes);',
    '    for (var i = 0; i < want.length; i += 1) {',
    '      var target = want[i]; var live = have[i];',
    '      if (live === undefined || live.parentNode !== cur) {',
    '        var added = prepareInsertedNode(target, seen, scope);',
    '        if (added.nodeType === 1 && added.nodeName !== "SCRIPT" && added.classList) {',
    '          added.classList.add("avenlo-stream-enter");',
    '        }',
    '        var refNode = null;',
    '        for (var j = i + 1; j < have.length; j += 1) {',
    '          if (have[j] && have[j].parentNode === cur) { refNode = have[j]; break; }',
    '        }',
    '        if (refNode !== null) cur.insertBefore(added, refNode);',
    '        else cur.appendChild(added);',
    '        continue;',
    '      }',
    '      var sameNode = live.nodeType === target.nodeType && live.nodeName === target.nodeName',
    '        && live.namespaceURI === target.namespaceURI',
    '        && (live.nodeType !== 1 || (live.getAttribute("id") || "") === (target.getAttribute("id") || ""));',
    '      if (!sameNode) {',
    '        var replacement = prepareInsertedNode(target, seen, scope);',
    '        cur.replaceChild(replacement, live);',
    '        continue;',
    '      }',
    '      if (live.nodeName === "SCRIPT") {',
    '        var scriptKey = nextScriptKey(target, scope, seen);',
    '        if (!executedScripts.has(scriptKey)) {',
    '          executedScripts.add(scriptKey);',
    '          cur.replaceChild(makeExecutableScript(target), live);',
    '        } else if (scriptSignature(live) !== scriptSignature(target)) {',
    '          cur.replaceChild(target, live);',
    '        }',
    '        continue;',
    '      }',
    '      if (live.nodeType === 3 || live.nodeType === 8) {',
    '        if (live.nodeValue !== target.nodeValue) live.nodeValue = target.nodeValue;',
    '        continue;',
    '      }',
    '      if (live.nodeType === 1) {',
    '        syncAttrs(live, target);',
    '        syncChildren(live, target, seen, scope.concat([scopeSegment(target)]));',
    '      }',
    '    }',
    '    for (var k = want.length; k < have.length; k += 1) {',
    '      if (have[k] && have[k].parentNode === cur) cur.removeChild(have[k]);',
    '    }',
    '  }',
    '  window.addEventListener("message", function (event) {',
    '    if (event.source !== window.parent) return;',
    '    var data = event.data;',
    '    if (!data || typeof data !== "object" || data.type !== UPDATE_KIND || typeof data.html !== "string") return;',
    '    var staging = document.createElement("div");',
    '    staging.innerHTML = data.html;',
    '    if (data.reset === true) {',
    '      executedScripts.clear();',
    '      while (root.firstChild) root.removeChild(root.firstChild);',
    '    }',
    '    syncChildren(root, staging, Object.create(null), []);',
    '  });',
    '})();',
  ].join('\n')
}

/** Options for {@link buildExplainStreamingPreviewDoc}. */
export interface BuildExplainStreamingPreviewDocOptions {
  /** Resolved host theme variables (`--avenlo-explain-*`) and scheme (`light` | `dark`). */
  readonly theme: ExplainResolvedTheme
  /** Correlation token echoed in height reports. */
  readonly token: string
}

/**
 * Assemble the persistent double-iframe offline security shell for live streaming previews.
 * Reuses `buildExplainFrameDoc` + `buildExplainShellDoc` so streaming previews inherit exact
 * offline CSP (`EXPLAIN_OFFLINE_CSP` + `EXPLAIN_SHELL_CSP`), `sandbox="allow-scripts"`,
 * `--avenlo-explain-*` theme variables, sandbox dark-theme marker, live theme sync, and `ResizeObserver`.
 * @param options - Host theme and preview correlation token.
 * @returns Outer shell `srcDoc` HTML string.
 */
export function buildExplainStreamingPreviewDoc(
  options: BuildExplainStreamingPreviewDocOptions,
): string {
  const innerBody = [
    '<div id="avenlo-explain-stream-root"></div>',
    `<style>${STREAM_PREVIEW_STYLE}</style>`,
    `<script>${buildExplainStreamingSyncScript()}</script>`,
  ].join('\n')
  const innerDoc = buildExplainFrameDoc({
    html: innerBody,
    theme: options.theme,
  })
  return buildExplainShellDoc({
    innerDoc,
    token: options.token,
    colorScheme: options.theme.colorScheme,
  })
}
