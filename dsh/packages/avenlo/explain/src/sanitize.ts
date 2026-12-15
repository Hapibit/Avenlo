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

const HTML5_TAG_ATTRS = '(?:[^>=]|=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'>][^\\s>]*|(?=>|$)))*'
const DOCTYPE_TAG_RE = new RegExp(`<!doctype\\b${HTML5_TAG_ATTRS}>`, 'giu')
const BASE_TAG_RE = new RegExp(`<\\s*base\\b${HTML5_TAG_ATTRS}>`, 'giu')
const META_TAG_RE = new RegExp(`<\\s*meta\\b(${HTML5_TAG_ATTRS})>`, 'giu')
const HEAD_BLOCK_RE = new RegExp(
  `<\\s*head\\b${HTML5_TAG_ATTRS}>([\\s\\S]*?)<\\s*/\\s*head(?:[\\s/][^>]*)?>`,
  'giu',
)
const HEAD_RAW_TAG_RE = new RegExp(
  `<\\s*(style|script)\\b${HTML5_TAG_ATTRS}>[\\s\\S]*?<\\s*/\\s*\\1(?:[\\s/][^>]*)?>`,
  'giu',
)
const HTML_TAG_RE = new RegExp(`<\\s*/?\\s*html\\b${HTML5_TAG_ATTRS}>`, 'giu')
const BODY_TAG_RE = new RegExp(`<\\s*/?\\s*body\\b${HTML5_TAG_ATTRS}>`, 'giu')
const EXTERNAL_RESOURCE_TAG_RE = new RegExp(
  `<\\s*(script|link|img|audio|video|source|image|use|feImage|a|area|form|track)\\b(${HTML5_TAG_ATTRS})(?:>|$)`,
  'giu',
)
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
const TAG_OPEN_START_STICKY_RE = /<([a-zA-Z][\w:-]*)(?=[\s/>]|$)/uy
const TAG_CLOSE_STICKY_RE = new RegExp(`<\\/\\s*([a-zA-Z][\\w:-]*)(?:[\\s/]${HTML5_TAG_ATTRS})?>`, 'uy')
const HTML_COMMENT_STICKY_RE = /<!--[\s\S]*?-->/uy
const RAW_END_SCRIPT_RE = /<\s*\/\s*script(?:[\s/][^>]*)?>/giu
const RAW_END_STYLE_RE = /<\s*\/\s*style(?:[\s/][^>]*)?>/giu
const NESTED_FRAME_OR_OBJECT_RE = /<\s*(?:iframe|frame|frameset|object|embed|applet)\b/iu
const NESTED_FRAME_ERROR = 'explain: 讲解微件禁止包含嵌套 iframe、object 或 embed 标签。'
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
  let compact = ''
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i)
    if (code > 0x20) compact += decoded.charAt(i)
  }
  return compact
}

function isExternalUrl(rawValue: string): boolean {
  return /^(?:https?:|\/\/)/iu.test(normalizedUrlCandidate(rawValue))
}

const OFFLINE_RESOURCE_ERROR = 'explain: 讲解微件运行在严格离线沙箱中，禁止引用外部 http(s) 脚本、样式或媒体资源；请使用内联 SVG/Canvas/CSS/JS 或 data: URI。'
const DANGEROUS_URI_ERROR =
  'explain: 讲解微件禁止使用 javascript:、vbscript: 或危险 data: 协议链接（如 text/html、image/svg+xml、application/xhtml+xml）。'

function decodeCssEscapes(raw: string): string {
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
  const withoutComments = decodeHtmlEntities(text).replace(/\u0000/gu, '').replace(/\/\*[\s\S]*?\*\//gu, '')
  const css = decodeCssEscapes(withoutComments)
  for (const match of css.matchAll(/(?:\burl\s*\(\s*|@import(?:\s+|(?=["'])))(?:"([^"]*)"|'([^']*)'|([^\s)'";]+))/giu)) {
    const source = match[1] ?? match[2] ?? match[3] ?? ''
    if (isExternalUrl(source)) throw new Error(OFFLINE_RESOURCE_ERROR)
    if (isDangerousUriScheme(source)) throw new Error(DANGEROUS_URI_ERROR)
  }
}

function isDangerousUriScheme(rawValue: string): boolean {
  const compact = normalizedUrlCandidate(rawValue)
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

function isAllowedHrefValue(tagName: string, rawValue: string): boolean {
  const compact = normalizedUrlCandidate(rawValue)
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
  const candidates = attrName === 'srcset' ? extractSrcsetUrls(rawValue) : [rawValue]
  for (const candidate of candidates) {
    if (isExternalUrl(candidate)) {
      throw new Error(OFFLINE_RESOURCE_ERROR)
    }
    if (isDangerousUriScheme(candidate)) {
      throw new Error(DANGEROUS_URI_ERROR)
    }
    if ((attrName === 'href' || attrName === 'xlink:href') && !isAllowedHrefValue(tagName, candidate)) {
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

function hasExternalResourceUrl(html: string): boolean {
  EXTERNAL_RESOURCE_TAG_RE.lastIndex = 0
  let match: RegExpExecArray | null = EXTERNAL_RESOURCE_TAG_RE.exec(html)
  while (match !== null) {
    const attrSource = match[2] ?? ''
    for (const attr of parseTagAttributes(attrSource)) {
      if (attr.name === 'srcset') {
        if (extractSrcsetUrls(attr.value).some(candidate => isExternalUrl(candidate))) return true
      } else if (URL_BEARING_ATTRS.has(attr.name)) {
        if (isExternalUrl(attr.value)) return true
      }
    }
    match = EXTERNAL_RESOURCE_TAG_RE.exec(html)
  }
  return false
}

function isWhitespaceOnly(text: string, fromIndex: number): boolean {
  for (let i = fromIndex; i < text.length; i += 1) {
    if (!/\s/u.test(text.charAt(i))) return false
  }
  return true
}

function endsWithTrailingSlash(text: string): boolean {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text.charAt(i)
    if (/\s/u.test(ch)) continue
    return ch === '/'
  }
  return false
}

function stripDangerousTagAttributes(tagName: string, attrSource: string, hasClosingGt = true): string {
  const n = attrSource.length
  let i = 0
  let out = `<${tagName}`
  while (i < n) {
    const wsStart = i
    while (i < n && /[\s/]/u.test(attrSource.charAt(i))) {
      if (attrSource.charAt(i) === '/' && isWhitespaceOnly(attrSource, i + 1)) {
        out += attrSource.slice(wsStart)
        return hasClosingGt ? `${out}>` : out
      }
      i += 1
    }
    if (i >= n) break
    const nameStart = i
    while (i < n && !/[\s"'/<>=]/u.test(attrSource.charAt(i))) i += 1
    if (i === nameStart) {
      i += 1
      continue
    }
    const rawName = attrSource.slice(nameStart, i)
    const lowerName = rawName.toLowerCase()
    let j = i
    while (j < n && /\s/u.test(attrSource.charAt(j))) j += 1
    let attrEnd = i
    let attrValue = ''
    if (j < n && attrSource.charAt(j) === '=') {
      j += 1
      while (j < n && /\s/u.test(attrSource.charAt(j))) j += 1
      const quote = attrSource.charAt(j)
      if (quote === '"' || quote === "'") {
        const close = attrSource.indexOf(quote, j + 1)
        const valEnd = close === -1 ? n : close
        attrValue = attrSource.slice(j + 1, valEnd)
        attrEnd = close === -1 ? n : close + 1
      } else {
        let valEnd = j
        while (valEnd < n && !/[\s>]/u.test(attrSource.charAt(valEnd))) valEnd += 1
        attrValue = attrSource.slice(j, valEnd)
        attrEnd = valEnd
      }
    }
    i = attrEnd

    if (EVENT_HANDLER_ATTR_RE.test(rawName)) {
      continue
    }
    if (CSS_URL_BEARING_ATTRS.has(lowerName)) rejectExternalCssResources(attrValue)
    if (URL_BEARING_ATTRS.has(lowerName)) {
      assertSafeUrlAttrValue(lowerName, attrValue, tagName)
    }
    out += attrSource.slice(wsStart, attrEnd)
  }
  return hasClosingGt ? `${out}>` : out
}

function findTagClose(html: string, fromIndex: number): number {
  const n = html.length
  let i = fromIndex
  while (i < n) {
    const ch = html.charAt(i)
    if (ch === '>') return i
    if (ch === '=') {
      i += 1
      while (i < n && /\s/u.test(html.charAt(i))) i += 1
      if (i >= n) return -1
      const valFirst = html.charAt(i)
      if (valFirst === '>') return i
      if (valFirst === '"' || valFirst === "'") {
        const close = html.indexOf(valFirst, i + 1)
        if (close === -1) return -1
        i = close + 1
      } else {
        while (i < n && !/[\s>]/u.test(html.charAt(i))) i += 1
      }
      continue
    }
    i += 1
  }
  return -1
}

function stripUnsafeAttributesOutsideRawBlocks(html: string): string {
  let cursor = 0
  const chunks: string[] = []
  let insideMarker = false
  const n = html.length
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      chunks.push(cursor === 0 ? html : html.slice(cursor))
      break
    }
    if (lt > cursor) {
      chunks.push(html.slice(cursor, lt))
    }

    HTML_COMMENT_STICKY_RE.lastIndex = lt
    const commentMatch = HTML_COMMENT_STICKY_RE.exec(html)
    if (commentMatch !== null) {
      chunks.push(commentMatch[0])
      cursor = HTML_COMMENT_STICKY_RE.lastIndex
      continue
    }

    TAG_CLOSE_STICKY_RE.lastIndex = lt
    const closeTagMatch = TAG_CLOSE_STICKY_RE.exec(html)
    if (closeTagMatch !== null) {
      const closeTagName = closeTagMatch[1]
      if (closeTagName !== undefined) {
        const closeBase = stripNamespacePrefix(closeTagName)
        if (closeBase === 'marker') {
          if (!insideMarker) {
            throw new Error(SVG_SECURITY_MARKER_ERROR)
          }
          insideMarker = false
        }
      }
      chunks.push(closeTagMatch[0])
      cursor = TAG_CLOSE_STICKY_RE.lastIndex
      continue
    }

    TAG_OPEN_START_STICKY_RE.lastIndex = lt
    const openMatch = TAG_OPEN_START_STICKY_RE.exec(html)
    if (openMatch === null) {
      chunks.push('<')
      cursor = lt + 1
      continue
    }

    const tagName = openMatch[1] ?? ''
    const baseTag = stripNamespacePrefix(tagName)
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
    const attrSource = attrStart === attrEnd ? '' : html.slice(attrStart, attrEnd)
    const isSelfClosing = hasClosingGt && attrSource.length > 0 && endsWithTrailingSlash(attrSource)

    if (baseTag === 'marker') {
      if (insideMarker || !hasClosingGt) {
        throw new Error(SVG_SECURITY_MARKER_ERROR)
      }
      validateSvgMarkerOpenTag(attrSource)
      if (!isSelfClosing) {
        insideMarker = true
      }
    } else if (insideMarker && !SVG_MARKER_ALLOWED_CHILD_TAGS.has(baseTag)) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }

    const cleanedOpen = attrSource.length === 0
      ? (hasClosingGt ? `<${tagName}>` : `<${tagName}`)
      : stripDangerousTagAttributes(tagName, attrSource, hasClosingGt)
    chunks.push(cleanedOpen)

    const lowerTag = tagName.toLowerCase()
    if (hasClosingGt && (lowerTag === 'script' || lowerTag === 'style')) {
      const endRe = lowerTag === 'script' ? RAW_END_SCRIPT_RE : RAW_END_STYLE_RE
      endRe.lastIndex = tagEnd
      const closeMatch = endRe.exec(html)
      if (closeMatch !== null) {
        const body = html.slice(tagEnd, closeMatch.index)
        if (lowerTag === 'style') rejectExternalCssResources(body)
        chunks.push(body, closeMatch[0])
        cursor = closeMatch.index + closeMatch[0].length
      } else {
        const body = html.slice(tagEnd)
        if (lowerTag === 'style') rejectExternalCssResources(body)
        chunks.push(body)
        cursor = n
      }
      continue
    }

    cursor = tagEnd
  }
  if (insideMarker) {
    throw new Error(SVG_SECURITY_MARKER_ERROR)
  }
  return chunks.join('')
}

function extractInlineFragment(rawHtml: string): string {
  let cleaned = rawHtml
    .replace(/\u0000/gu, '')
    .replace(DOCTYPE_TAG_RE, '')
    .replace(BASE_TAG_RE, '')
    .replace(META_TAG_RE, (whole, attrSource: string) => {
      const httpEquiv = parseTagAttributes(attrSource).find(attr => attr.name === 'http-equiv')?.value.trim().toLowerCase()
      return httpEquiv === 'content-security-policy' || httpEquiv === 'refresh' ? '' : whole
    })

  const preservedHeadTags: string[] = []
  cleaned = cleaned.replace(HEAD_BLOCK_RE, (_whole, headInner: string) => {
    const matches = headInner.match(HEAD_RAW_TAG_RE)
    if (matches !== null) {
      preservedHeadTags.push(...matches)
    }
    return ''
  })

  cleaned = cleaned
    .replace(HTML_TAG_RE, '')
    .replace(BODY_TAG_RE, '')
    .trim()

  const combined = preservedHeadTags.length > 0
    ? `${preservedHeadTags.join('\n')}\n${cleaned}`.trim()
    : cleaned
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

  if (hasExternalResourceUrl(html)) {
    throw new Error(OFFLINE_RESOURCE_ERROR)
  }
  if (NESTED_FRAME_OR_OBJECT_RE.test(html)) {
    throw new Error(NESTED_FRAME_ERROR)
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
