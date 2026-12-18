/**
 * Validation and sanitization of offline inline HTML fragments for `avenlo_explain_widget`.
 * @module @deepseek-ai/dsh-avenlo-explain/src/sanitize
 */

import {
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_META_KIND,
  MAX_PREFERRED_HEIGHT,
  MIN_PREFERRED_HEIGHT,
} from './types.ts'
import type { ExplainWidgetInput, ExplainWidgetMeta } from './types.ts'

const MAX_TITLE_CHARS = 160
const MAX_SUMMARY_CHARS = 280

const DOC_WRAPPER_HINT_RE = /<(?:!doctype\b|\s*\/?\s*(?:html|body|head|base|meta)\b)/iu
const NESTED_FRAME_OR_OBJECT_RE = /<\s*(?:iframe|frame|frameset|object|embed|applet)\b/iu
const NESTED_FRAME_ERROR = 'explain: 讲解微件禁止包含嵌套 iframe、object 或 embed 标签。'
const CSS_RESOURCE_HINT_RE = /url|@import/iu
const HTTP_EQUIV_HINT_RE = /http-equiv/iu
const HEAD_RAW_OPEN_STICKY_RE = /<\s*(style|script)(?=[\s/>]|$)/iuy
const RAW_END_SCRIPT_RE = /<\s*\/\s*script(?:[\s/][^>]*)?>/giu
const RAW_END_STYLE_RE = /<\s*\/\s*style(?:[\s/][^>]*)?>/giu
const RAW_END_HEAD_RE = /<\s*\/\s*head(?:[\s/][^>]*)?>/giu
const TAG_OPEN_START_STICKY_RE = /<([a-zA-Z][\w:-]*)(?=[\s/>]|$)/uy
const TAG_CLOSE_PREFIX_STICKY_RE = /<\s*\/\s*([a-zA-Z][\w:-]*)(?=[\s/>]|$)/uy
const WRAPPER_TAG_PREFIX_STICKY_RE = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)(?=[\s/>]|$)/uy
const DOCTYPE_PREFIX_STICKY_RE = /<!doctype(?![\w])/iuy
const EVENT_HANDLER_ATTR_RE = /^[oO][nN][a-zA-Z]+$/u
const URL_BEARING_ATTRS = new Set([
  'src',
  'href',
  'xlink:href',
  'action',
  'formaction',
  'poster',
  'data',
  'srcset',
  'background',
])
const CSS_URL_BEARING_ATTRS = new Set([
  'style',
  'fill',
  'filter',
  'mask',
  'clip-path',
  'stroke',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'background',
  'clip',
  'list-style',
  'content',
])
const SAFE_DATA_IMAGE_RASTER_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|tiff)(?:[;,]|$)/iu
const SAFE_DATA_MEDIA_RE = /^data:(?:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|tiff)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)(?:[;,]|$)/iu
const SAFE_FRAGMENT_ID_RE = /^#[a-zA-Z_][\w:.-]*$/u
const SAFE_MARKER_ID_RE = /^[a-zA-Z_][\w:.-]{0,63}$/u
const SVG_LOCAL_REF_ONLY_TAGS = new Set([
  'use',
  'lineargradient',
  'radialgradient',
  'pattern',
  'clippath',
  'mask',
  'filter',
  'marker',
  'textpath',
  'tref',
  'cursor',
])
const SVG_DISALLOWED_SMIL_TAGS = new Set([
  'animate',
  'set',
  'animatetransform',
  'animatemotion',
  'animatecolor',
  'mpath',
])
const SVG_MARKER_ALLOWED_CHILD_TAGS = new Set([
  'path',
  'circle',
  'rect',
  'line',
  'polyline',
  'polygon',
  'ellipse',
  'g',
])
const SVG_MARKER_ALLOWED_ATTRS = new Set([
  'id',
  'viewbox',
  'refx',
  'refy',
  'markerwidth',
  'markerheight',
  'markerunits',
  'orient',
  'preserveaspectratio',
  'overflow',
  'class',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'fill-opacity',
  'stroke-opacity',
  'fill-rule',
  'clip-rule',
  'opacity',
  'color',
  'transform',
  'style',
  'xml:space',
])
const SVG_SECURITY_FOREIGN_OBJECT_ERROR =
  'explain: 讲解微件禁止包含 SVG foreignObject 标签，以防嵌入任意 HTML/脚本上下文。'
const SVG_SECURITY_SMIL_ERROR =
  'explain: 讲解微件禁止包含 SVG SMIL 动画变更标签（animate、set、animateTransform、animateMotion、mpath）。'
const SVG_SECURITY_MARKER_ERROR =
  'explain: SVG marker 标签存在非法嵌套、未闭合、未知资源属性或受限子元素，已被沙箱拦截。'
const DANGEROUS_HREF_PROTOCOL_ERROR =
  'explain: href/xlink:href 禁止使用外部网络 URL、脚本协议、file/blob 或非安全 data: 载荷；请仅使用 #锚点 或安全内联资源。'
function isHtmlWhitespace(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx)
  if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) return true
  return code > 127 && /\s/u.test(text.charAt(idx))
}

function isAttrNameStop(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx)
  if (
    code === 32 || code === 9 || code === 10 || code === 12 || code === 13
    || code === 34 || code === 39 || code === 47 || code === 60 || code === 61 || code === 62
  ) {
    return true
  }
  return code > 127 && /\s/u.test(text.charAt(idx))
}

const NESTED_FRAME_TAGS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet'])
const ATTR_PAIR_RE = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  colon: ':',
  gt: '>',
  lt: '<',
  nbsp: ' ',
  newline: '\n',
  quot: '"',
  tab: '\t',
}

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/giu, (whole, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10)
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    if (named !== undefined) {
      const resolved = NAMED_ENTITIES[named.toLowerCase()]
      if (resolved !== undefined) return resolved
    }
    return whole
  })
}

function parseTagAttributes(attrSource: string): { readonly name: string; readonly value: string }[] {
  const attrs: { readonly name: string; readonly value: string }[] = []
  ATTR_PAIR_RE.lastIndex = 0
  let match: RegExpExecArray | null = ATTR_PAIR_RE.exec(attrSource)
  while (match !== null) {
    const rawName = match[1]
    if (rawName !== undefined) {
      const value = match[2] ?? match[3] ?? match[4] ?? ''
      attrs.push({ name: rawName.toLowerCase(), value })
    }
    match = ATTR_PAIR_RE.exec(attrSource)
  }
  return attrs
}

function normalizedUrlCandidate(rawValue: string): string {
  const decoded = decodeHtmlEntities(rawValue)
  let needsStrip = false
  for (let i = 0; i < decoded.length; i += 1) {
    if (decoded.charCodeAt(i) <= 0x20) {
      needsStrip = true
      break
    }
  }
  if (!needsStrip) return decoded
  const parts: string[] = []
  let sliceStart = 0
  for (let i = 0; i < decoded.length; i += 1) {
    if (decoded.charCodeAt(i) <= 0x20) {
      if (i > sliceStart) parts.push(decoded.slice(sliceStart, i))
      sliceStart = i + 1
    }
  }
  if (sliceStart < decoded.length) parts.push(decoded.slice(sliceStart))
  return parts.join('')
}

function isExternalCompactUrl(compact: string): boolean {
  return /^(?:https?:|\/\/)/iu.test(compact)
}

const OFFLINE_RESOURCE_ERROR = 'explain: 讲解微件运行在严格离线沙箱中，禁止引用外部 http(s) 脚本、样式或媒体资源；请使用内联 SVG/Canvas/CSS/JS 或 data: URI。'
const DANGEROUS_URI_ERROR =
  'explain: 讲解微件禁止使用 javascript:、vbscript: 或危险 data: 协议链接（如 text/html、image/svg+xml、application/xhtml+xml）。'

function decodeCssEscapes(raw: string): string {
  if (!raw.includes('\\')) return raw
  return raw
    .replace(/\\(?:\r\n|[\r\n\f])/gu, '')
    .replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|\\([^\r\n\f])/gu, (_whole, hex?: string, escaped?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16)
        if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) {
          return '\uFFFD'
        }
        return String.fromCodePoint(code)
      }
      return escaped ?? ''
    })
}

function stripNamespacePrefix(rawTagName: string): string {
  const lower = rawTagName.toLowerCase()
  const colonIdx = lower.lastIndexOf(':')
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower
}

function rejectExternalCssResources(text: string): void {
  if (!text.includes('&') && !text.includes('\\') && !text.includes('/*') && !CSS_RESOURCE_HINT_RE.test(text)) {
    return
  }
  const withoutComments = decodeHtmlEntities(text).replace(/\u0000/gu, '').replace(/\/\*[\s\S]*?\*\//gu, '')
  const css = decodeCssEscapes(withoutComments)
  for (const match of css.matchAll(/(?:\burl\s*\(\s*|@import(?:\s+|(?=["'])))(?:"([^"]*)"|'([^']*)'|([^\s)'";]+))/giu)) {
    const source = match[1] ?? match[2] ?? match[3] ?? ''
    const compact = normalizedUrlCandidate(source)
    if (isExternalCompactUrl(compact)) throw new Error(OFFLINE_RESOURCE_ERROR)
    if (isDangerousCompactUriScheme(compact)) throw new Error(DANGEROUS_URI_ERROR)
  }
}

function isDangerousCompactUriScheme(compact: string): boolean {
  if (/^(?:javascript|vbscript):/iu.test(compact)) return true
  if (/^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)(?:[;,]|$)/iu.test(compact)) return true
  if (/^(?:file|filesystem|blob|ftp|ws|wss|ms-appx|chrome-extension|about|data):/iu.test(compact)) {
    if (compact.toLowerCase().startsWith('data:')) {
      return !SAFE_DATA_MEDIA_RE.test(compact)
    }
    return true
  }
  return false
}

function isAllowedCompactHrefValue(tagName: string, compact: string): boolean {
  if (compact.length === 0) return false
  if (compact.startsWith('#')) {
    return SAFE_FRAGMENT_ID_RE.test(compact)
  }
  const baseTag = stripNamespacePrefix(tagName)
  if (SVG_LOCAL_REF_ONLY_TAGS.has(baseTag)) {
    return false
  }
  if (baseTag === 'image' || baseTag === 'img' || baseTag === 'feimage') {
    return SAFE_DATA_IMAGE_RASTER_RE.test(compact)
  }
  if (baseTag === 'a' || baseTag === 'area') {
    return false
  }
  return SAFE_DATA_IMAGE_RASTER_RE.test(compact)
}

function extractSrcsetUrls(rawValue: string): string[] {
  const collect = (source: string): string[] =>
    source
      .split(',')
      .map(part => part.trim().split(/\s+/u)[0] ?? '')
      .filter(candidate => candidate.length > 0)
  const rawCandidates = collect(rawValue)
  const decoded = decodeHtmlEntities(rawValue)
  return decoded === rawValue ? rawCandidates : [...rawCandidates, ...collect(decoded)]
}

function assertSafeUrlAttrValue(attrName: string, rawValue: string, tagName = ''): void {
  if (attrName === 'srcset') {
    for (const candidate of extractSrcsetUrls(rawValue)) {
      const compact = normalizedUrlCandidate(candidate)
      if (isExternalCompactUrl(compact)) throw new Error(OFFLINE_RESOURCE_ERROR)
      if (isDangerousCompactUriScheme(compact)) throw new Error(DANGEROUS_URI_ERROR)
    }
    return
  }
  const compact = normalizedUrlCandidate(rawValue)
  if (isExternalCompactUrl(compact)) {
    throw new Error(OFFLINE_RESOURCE_ERROR)
  }
  if (isDangerousCompactUriScheme(compact)) {
    throw new Error(DANGEROUS_URI_ERROR)
  }
  if (attrName === 'href' || attrName === 'xlink:href') {
    if (!isAllowedCompactHrefValue(tagName, compact)) {
      throw new Error(DANGEROUS_HREF_PROTOCOL_ERROR)
    }
  }
}

function validateSvgMarkerOpenTag(attrSource: string): void {
  for (const attr of parseTagAttributes(attrSource)) {
    const name = attr.name
    if (EVENT_HANDLER_ATTR_RE.test(name)) continue
    if (URL_BEARING_ATTRS.has(name)) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }
    if (name === 'id' && attr.value.length > 0 && !SAFE_MARKER_ID_RE.test(attr.value.trim())) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }
    const isDataOrAria = name.startsWith('data-') || name.startsWith('aria-')
    if (!isDataOrAria && !SVG_MARKER_ALLOWED_ATTRS.has(name)) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }
  }
}

function isEventHandlerAttrSlice(html: string, start: number, end: number): boolean {
  if (end - start < 3) return false
  const c0 = html.charCodeAt(start)
  const c1 = html.charCodeAt(start + 1)
  if ((c0 !== 111 && c0 !== 79) || (c1 !== 110 && c1 !== 78)) return false
  for (let i = start + 2; i < end; i += 1) {
    const ch = html.charCodeAt(i)
    if (!((ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90))) return false
  }
  return true
}

function stripDangerousTagAttributesIfChanged(
  html: string,
  tagLt: number,
  tagName: string,
  attrStart: number,
  attrEnd: number,
  hasClosingGt: boolean,
): string | undefined {
  let i = attrStart
  let modified = false
  let keptStart = tagLt
  let out = ''
  while (i < attrEnd) {
    const wsStart = i
    while (i < attrEnd && (html.charCodeAt(i) === 47 || isHtmlWhitespace(html, i))) {
      if (html.charCodeAt(i) === 47 && isWhitespaceOnlySlice(html, i + 1, attrEnd)) {
        if (!modified) return undefined
        out += html.slice(keptStart, attrEnd)
        return hasClosingGt ? `${out}>` : out
      }
      i += 1
    }
    if (i >= attrEnd) break
    const nameStart = i
    while (i < attrEnd && !isAttrNameStop(html, i)) i += 1
    if (i === nameStart) {
      if (!modified) {
        modified = true
        out = `<${tagName}${html.slice(attrStart, wsStart)}`
      } else {
        out += html.slice(keptStart, wsStart)
      }
      i += 1
      keptStart = i
      continue
    }
    let j = i
    while (j < attrEnd && isHtmlWhitespace(html, j)) j += 1
    let attrValueEnd = i
    let valStart = 0
    let valEnd = 0
    if (j < attrEnd && html.charCodeAt(j) === 61) {
      j += 1
      while (j < attrEnd && isHtmlWhitespace(html, j)) j += 1
      const quoteCode = j < attrEnd ? html.charCodeAt(j) : -1
      if (quoteCode === 34 || quoteCode === 39) {
        const quote = quoteCode === 34 ? '"' : "'"
        const close = html.indexOf(quote, j + 1)
        const clampedValEnd = close === -1 || close >= attrEnd ? attrEnd : close
        valStart = j + 1
        valEnd = clampedValEnd
        attrValueEnd = close === -1 || close >= attrEnd ? attrEnd : close + 1
      } else {
        let end = j
        while (end < attrEnd && html.charCodeAt(end) !== 62 && !isHtmlWhitespace(html, end)) {
          end += 1
        }
        valStart = j
        valEnd = end
        attrValueEnd = end
      }
    }

    if (isEventHandlerAttrSlice(html, nameStart, i)) {
      if (!modified) {
        modified = true
        out = html.slice(tagLt, wsStart)
      } else {
        out += html.slice(keptStart, wsStart)
      }
      i = attrValueEnd
      keptStart = attrValueEnd
      continue
    }

    const lowerName = html.slice(nameStart, i).toLowerCase()
    if (CSS_URL_BEARING_ATTRS.has(lowerName)) {
      rejectExternalCssResources(valEnd > valStart ? html.slice(valStart, valEnd) : '')
    }
    if (URL_BEARING_ATTRS.has(lowerName)) {
      assertSafeUrlAttrValue(lowerName, valEnd > valStart ? html.slice(valStart, valEnd) : '', tagName)
    }
    i = attrValueEnd
  }
  if (!modified) return undefined
  out += html.slice(keptStart, attrEnd)
  return hasClosingGt ? `${out}>` : out
}

function isWhitespaceOnlySlice(text: string, fromIndex: number, endIndex: number): boolean {
  for (let i = fromIndex; i < endIndex; i += 1) {
    if (!isHtmlWhitespace(text, i)) return false
  }
  return true
}

function endsWithTrailingSlashSlice(text: string, start: number, end: number): boolean {
  for (let i = end - 1; i >= start; i -= 1) {
    if (isHtmlWhitespace(text, i)) continue
    return text.charCodeAt(i) === 47
  }
  return false
}

function findTagClose(html: string, fromIndex: number): number {
  const n = html.length
  let i = fromIndex
  while (i < n) {
    const code = html.charCodeAt(i)
    if (code === 62) return i
    if (code === 61) {
      i += 1
      while (i < n && isHtmlWhitespace(html, i)) i += 1
      if (i >= n) return -1
      const valFirst = html.charCodeAt(i)
      if (valFirst === 62) return i
      if (valFirst === 34 || valFirst === 39) {
        const close = html.indexOf(valFirst === 34 ? '"' : "'", i + 1)
        if (close === -1) return -1
        i = close + 1
      } else {
        while (i < n && html.charCodeAt(i) !== 62 && !isHtmlWhitespace(html, i)) i += 1
      }
      continue
    }
    i += 1
  }
  return -1
}

function extractRawStyleAndScriptFromHead(headInner: string, out: string[]): void {
  const n = headInner.length
  let cursor = 0
  while (cursor < n) {
    const lt = headInner.indexOf('<', cursor)
    if (lt === -1) break
    if (headInner.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(headInner, lt)
      if (commentEnd === -1) break
      cursor = commentEnd
      continue
    }
    HEAD_RAW_OPEN_STICKY_RE.lastIndex = lt
    const match = HEAD_RAW_OPEN_STICKY_RE.exec(headInner)
    if (match === null) {
      cursor = lt + 1
      continue
    }
    const rawTag = match[1]?.toLowerCase() ?? ''
    const openGt = findTagClose(headInner, HEAD_RAW_OPEN_STICKY_RE.lastIndex)
    if (openGt === -1) break
    const endRe = rawTag === 'script' ? RAW_END_SCRIPT_RE : RAW_END_STYLE_RE
    endRe.lastIndex = openGt + 1
    const closeMatch = endRe.exec(headInner)
    if (closeMatch === null) {
      cursor = openGt + 1
      continue
    }
    const blockEnd = closeMatch.index + closeMatch[0].length
    out.push(headInner.slice(lt, blockEnd))
    cursor = blockEnd
  }
}

function findHtmlCommentEnd(html: string, lt: number): number {
  const n = html.length
  let i = lt + 4
  if (i >= n) return -1
  if (html.charCodeAt(i) === 62) return i + 1
  if (html.charCodeAt(i) === 45 && i + 1 < n && html.charCodeAt(i + 1) === 62) return i + 2
  while (i < n) {
    if (html.charCodeAt(i) !== 45 || i + 1 >= n || html.charCodeAt(i + 1) !== 45) {
      i += 1
      continue
    }
    i += 2
    while (i < n && html.charCodeAt(i) === 45) i += 1
    if (i >= n) return -1
    const afterDashes = html.charCodeAt(i)
    if (afterDashes === 62) return i + 1
    if (afterDashes === 33) {
      if (i + 1 >= n) return -1
      const afterBang = html.charCodeAt(i + 1)
      if (afterBang === 62) return i + 2
      if (afterBang === 45) {
        i += 1
        continue
      }
      i += 2
      continue
    }
    i += 1
  }
  return -1
}

function stripUnsafeAttributesOutsideRawBlocks(html: string): string {
  let cursor = 0
  let unchangedStart = 0
  let chunks: string[] | null = null
  let insideMarker = false
  let foreignDepth = 0
  const n = html.length
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) break

    if (html.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(html, lt)
      if (commentEnd !== -1) {
        cursor = commentEnd
        continue
      }
    }

    TAG_CLOSE_PREFIX_STICKY_RE.lastIndex = lt
    const closePrefixMatch = TAG_CLOSE_PREFIX_STICKY_RE.exec(html)
    if (closePrefixMatch !== null) {
      const gt = findTagClose(html, TAG_CLOSE_PREFIX_STICKY_RE.lastIndex)
      if (gt !== -1) {
        const closeTagName = closePrefixMatch[1]
        const baseCloseTag = closeTagName === undefined ? '' : stripNamespacePrefix(closeTagName)
        if (baseCloseTag === 'marker') {
          if (!insideMarker) {
            throw new Error(SVG_SECURITY_MARKER_ERROR)
          }
          insideMarker = false
        } else if ((baseCloseTag === 'svg' || baseCloseTag === 'math') && foreignDepth > 0) {
          foreignDepth -= 1
        }
        cursor = gt + 1
        continue
      }
    }

    TAG_OPEN_START_STICKY_RE.lastIndex = lt
    const openMatch = TAG_OPEN_START_STICKY_RE.exec(html)
    if (openMatch === null) {
      cursor = lt + 1
      continue
    }

    const tagName = openMatch[1] ?? ''
    const baseTag = stripNamespacePrefix(tagName)
    if (NESTED_FRAME_TAGS.has(baseTag)) {
      throw new Error(NESTED_FRAME_ERROR)
    }
    if (baseTag === 'foreignobject') {
      throw new Error(SVG_SECURITY_FOREIGN_OBJECT_ERROR)
    }
    if (SVG_DISALLOWED_SMIL_TAGS.has(baseTag)) {
      throw new Error(SVG_SECURITY_SMIL_ERROR)
    }

    const attrStart = TAG_OPEN_START_STICKY_RE.lastIndex
    const gt = findTagClose(html, attrStart)
    const hasClosingGt = gt !== -1
    const attrEnd = hasClosingGt ? gt : n
    const tagEnd = hasClosingGt ? gt + 1 : n

    const isSelfClosing = hasClosingGt && attrEnd > attrStart && endsWithTrailingSlashSlice(html, attrStart, attrEnd)
    if (baseTag === 'marker') {
      if (insideMarker || !hasClosingGt) {
        throw new Error(SVG_SECURITY_MARKER_ERROR)
      }
      validateSvgMarkerOpenTag(attrStart === attrEnd ? '' : html.slice(attrStart, attrEnd))
      if (!isSelfClosing) {
        insideMarker = true
      }
    } else if (insideMarker && !SVG_MARKER_ALLOWED_CHILD_TAGS.has(baseTag)) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }

    if (attrEnd > attrStart) {
      const cleanedOpen = stripDangerousTagAttributesIfChanged(html, lt, tagName, attrStart, attrEnd, hasClosingGt)
      if (cleanedOpen !== undefined) {
        chunks ??= []
        if (lt > unchangedStart) chunks.push(html.slice(unchangedStart, lt))
        chunks.push(cleanedOpen)
        unchangedStart = tagEnd
      }
    }

    if (hasClosingGt && (baseTag === 'svg' || baseTag === 'math') && !isSelfClosing) {
      foreignDepth += 1
    }

    const lowerTag = tagName.toLowerCase()
    if (hasClosingGt && (lowerTag === 'script' || lowerTag === 'style')) {
      const endRe = lowerTag === 'script' ? RAW_END_SCRIPT_RE : RAW_END_STYLE_RE
      endRe.lastIndex = tagEnd
      const closeMatch = endRe.exec(html)
      if (lowerTag === 'style') {
        rejectExternalCssResources(closeMatch !== null ? html.slice(tagEnd, closeMatch.index) : html.slice(tagEnd))
      }
      if (lowerTag === 'script' || foreignDepth === 0) {
        cursor = closeMatch !== null ? closeMatch.index + closeMatch[0].length : n
        continue
      }
    }

    cursor = tagEnd
  }
  if (insideMarker) {
    throw new Error(SVG_SECURITY_MARKER_ERROR)
  }
  if (chunks === null) return html
  if (unchangedStart < n) chunks.push(html.slice(unchangedStart))
  return chunks.join('')
}

function stripDocumentWrappersLinear(source: string): {
  readonly preservedHeadTags: string[]
  readonly bodyHtml: string
} {
  const preservedHeadTags: string[] = []
  const chunks: string[] = []
  const n = source.length
  let cursor = 0
  let foreignDepth = 0

  while (cursor < n) {
    const lt = source.indexOf('<', cursor)
    if (lt === -1) {
      chunks.push(cursor === 0 ? source : source.slice(cursor))
      break
    }
    if (lt > cursor) {
      chunks.push(source.slice(cursor, lt))
    }

    if (source.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(source, lt)
      if (commentEnd !== -1) {
        chunks.push(source.slice(lt, commentEnd))
        cursor = commentEnd
        continue
      }
    }

    if (source.charCodeAt(lt + 1) === 33) {
      DOCTYPE_PREFIX_STICKY_RE.lastIndex = lt
      if (DOCTYPE_PREFIX_STICKY_RE.exec(source) !== null) {
        const gt = findTagClose(source, DOCTYPE_PREFIX_STICKY_RE.lastIndex)
        if (gt !== -1) {
          cursor = gt + 1
          continue
        }
      }
      chunks.push('<')
      cursor = lt + 1
      continue
    }

    WRAPPER_TAG_PREFIX_STICKY_RE.lastIndex = lt
    const tagMatch = WRAPPER_TAG_PREFIX_STICKY_RE.exec(source)
    if (tagMatch === null) {
      chunks.push('<')
      cursor = lt + 1
      continue
    }

    const isClose = tagMatch[1] === '/'
    const lowerTag = (tagMatch[2] ?? '').toLowerCase()
    const baseTag = stripNamespacePrefix(lowerTag)
    const afterName = WRAPPER_TAG_PREFIX_STICKY_RE.lastIndex
    const gt = findTagClose(source, afterName)

    if (gt !== -1 && (baseTag === 'svg' || baseTag === 'math')) {
      if (isClose) {
        if (foreignDepth > 0) foreignDepth -= 1
      } else if (!(gt > afterName && endsWithTrailingSlashSlice(source, afterName, gt))) {
        foreignDepth += 1
      }
    }

    if (!isClose && (lowerTag === 'script' || (lowerTag === 'style' && foreignDepth === 0)) && gt !== -1) {
      const endRe = lowerTag === 'script' ? RAW_END_SCRIPT_RE : RAW_END_STYLE_RE
      endRe.lastIndex = gt + 1
      const closeMatch = endRe.exec(source)
      const endIdx = closeMatch === null ? n : closeMatch.index + closeMatch[0].length
      chunks.push(source.slice(lt, endIdx))
      cursor = endIdx
      continue
    }

    if (gt !== -1 && (lowerTag === 'html' || lowerTag === 'body' || (!isClose && lowerTag === 'base'))) {
      cursor = gt + 1
      continue
    }

    if (!isClose && lowerTag === 'meta' && gt !== -1) {
      const attrSource = source.slice(afterName, gt)
      if (HTTP_EQUIV_HINT_RE.test(attrSource)) {
        const rawHttpEquiv = parseTagAttributes(attrSource).find(attr => attr.name === 'http-equiv')?.value
        const httpEquiv = rawHttpEquiv === undefined ? undefined : decodeHtmlEntities(rawHttpEquiv).trim().toLowerCase()
        if (httpEquiv === 'content-security-policy' || httpEquiv === 'refresh') {
          cursor = gt + 1
          continue
        }
      }
      chunks.push(source.slice(lt, gt + 1))
      cursor = gt + 1
      continue
    }

    if (!isClose && lowerTag === 'head' && gt !== -1) {
      RAW_END_HEAD_RE.lastIndex = gt + 1
      const closeMatch = RAW_END_HEAD_RE.exec(source)
      if (closeMatch !== null) {
        const headInner = source.slice(gt + 1, closeMatch.index)
        extractRawStyleAndScriptFromHead(headInner, preservedHeadTags)
        cursor = closeMatch.index + closeMatch[0].length
        continue
      }
    }

    if (gt !== -1) {
      chunks.push(source.slice(lt, gt + 1))
      cursor = gt + 1
    } else {
      chunks.push('<')
      cursor = lt + 1
    }
  }

  return { preservedHeadTags, bodyHtml: chunks.join('').trim() }
}

function extractInlineFragment(rawHtml: string): string {
  const cleanZero = rawHtml.includes('\u0000') ? rawHtml.replace(/\u0000/gu, '') : rawHtml
  let combined: string
  if (!DOC_WRAPPER_HINT_RE.test(cleanZero)) {
    combined = cleanZero.trim()
  } else {
    const { preservedHeadTags, bodyHtml } = stripDocumentWrappersLinear(cleanZero)
    combined = preservedHeadTags.length > 0
      ? `${preservedHeadTags.join('\n')}\n${bodyHtml}`.trim()
      : bodyHtml
  }
  if (NESTED_FRAME_OR_OBJECT_RE.test(combined)) {
    throw new Error(NESTED_FRAME_ERROR)
  }
  return stripUnsafeAttributesOutsideRawBlocks(combined).trim()
}

/**
 * Validate and sanitize raw model inputs into a replay-deterministic {@link ExplainWidgetMeta} payload.
 * Enforces the UTF-8 byte ceiling (default 128 KiB), strips document-level wrapper tags or CSP/base overrides,
 * and rejects external HTTP(S) resource tags or nested frames.
 * @param input - Raw tool call arguments.
 * @param maxWidgetBytes - Maximum allowed UTF-8 bytes for `html` (default 128 KiB).
 * @returns Validated metadata object ready for `tool/result` `meta`.
 */
export function prepareExplainWidgetMeta(
  input: ExplainWidgetInput,
  maxWidgetBytes: number = DEFAULT_MAX_WIDGET_BYTES,
): ExplainWidgetMeta {
  if (!Number.isFinite(maxWidgetBytes) || maxWidgetBytes <= 0) {
    throw new Error('explain: maxWidgetBytes 必须是正的有限数值。')
  }
  const safeMaxBytes = Math.max(4_096, Math.trunc(maxWidgetBytes))
  const normalizedTitle = input.title.replace(/\s+/gu, ' ').trim().slice(0, MAX_TITLE_CHARS)
  if (normalizedTitle.length === 0) {
    throw new Error('explain: title 不能为空。')
  }

  const rawByteLength = Buffer.byteLength(input.html, 'utf8')
  if (rawByteLength > safeMaxBytes) {
    throw new Error(`explain: 微件 HTML 体积（${String(rawByteLength)} 字节）超出上限（${String(safeMaxBytes)} 字节 / 128 KiB）。`)
  }

  const html = extractInlineFragment(input.html)
  if (html.length === 0) {
    throw new Error('explain: html 不能为空，请提供自包含的内联 HTML/SVG/CSS/JS 讲解片段。')
  }

  const sizeBytes = Buffer.byteLength(html, 'utf8')
  if (sizeBytes > safeMaxBytes) {
    throw new Error(`explain: 清洗后的微件体积（${String(sizeBytes)} 字节）超出上限（${String(safeMaxBytes)} 字节）。`)
  }

  const normalizedSummary = input.summary === undefined
    ? undefined
    : input.summary.replace(/\s+/gu, ' ').trim().slice(0, MAX_SUMMARY_CHARS)

  let preferredHeight: number | undefined
  if (input.preferredHeight !== undefined) {
    if (!Number.isFinite(input.preferredHeight)) {
      throw new Error('explain: preferredHeight 必须是有限数值。')
    }
    preferredHeight = Math.min(
      MAX_PREFERRED_HEIGHT,
      Math.max(MIN_PREFERRED_HEIGHT, Math.round(input.preferredHeight)),
    )
  }

  return {
    kind: EXPLAIN_META_KIND,
    title: normalizedTitle,
    ...(normalizedSummary !== undefined && normalizedSummary.length > 0 ? { summary: normalizedSummary } : {}),
    html,
    ...(preferredHeight === undefined ? {} : { preferredHeight }),
    sizeBytes,
  }
}
