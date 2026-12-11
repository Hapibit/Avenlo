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
const TAG_OPEN_START_RE = /^<([a-zA-Z][\w:-]*)(?=[\s/>]|$)/u
const TAG_CLOSE_RE = new RegExp(`^</\\s*[a-zA-Z][\\w:-]*(?:[\\s/]${HTML5_TAG_ATTRS})?>`, 'u')
const HTML_COMMENT_RE = /^<!--[\s\S]*?-->/u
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
  return /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)(?:[;,]|$)/iu.test(
    normalizedUrlCandidate(rawValue),
  )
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

function assertSafeUrlAttrValue(attrName: string, rawValue: string): void {
  const candidates = attrName === 'srcset' ? extractSrcsetUrls(rawValue) : [rawValue]
  for (const candidate of candidates) {
    if (isExternalUrl(candidate)) {
      throw new Error(OFFLINE_RESOURCE_ERROR)
    }
    if (isDangerousUriScheme(candidate)) {
      throw new Error(DANGEROUS_URI_ERROR)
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

function stripDangerousTagAttributes(tagName: string, attrSource: string, hasClosingGt = true): string {
  const n = attrSource.length
  let i = 0
  let out = `<${tagName}`
  while (i < n) {
    const wsStart = i
    while (i < n && /[\s/]/u.test(attrSource.charAt(i))) {
      if (attrSource.charAt(i) === '/' && attrSource.slice(i + 1).trim() === '') {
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
    if (lowerName === 'style' || lowerName === 'fill' || lowerName === 'filter'
      || lowerName === 'mask' || lowerName === 'clip-path' || lowerName === 'stroke') rejectExternalCssResources(attrValue)
    if (URL_BEARING_ATTRS.has(lowerName)) {
      assertSafeUrlAttrValue(lowerName, attrValue)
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
  let result = ''
  const n = html.length
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      result += html.slice(cursor)
      break
    }
    if (lt > cursor) {
      result += html.slice(cursor, lt)
    }

    const tail = html.slice(lt)
    const commentMatch = HTML_COMMENT_RE.exec(tail)
    if (commentMatch !== null) {
      result += commentMatch[0]
      cursor = lt + commentMatch[0].length
      continue
    }

    const closeTagMatch = TAG_CLOSE_RE.exec(tail)
    if (closeTagMatch !== null) {
      result += closeTagMatch[0]
      cursor = lt + closeTagMatch[0].length
      continue
    }

    const openMatch = TAG_OPEN_START_RE.exec(tail)
    if (openMatch === null) {
      result += '<'
      cursor = lt + 1
      continue
    }

    const tagName = openMatch[1] ?? ''
    const attrStart = lt + openMatch[0].length
    const gt = findTagClose(html, attrStart)
    const hasClosingGt = gt !== -1
    const tagEnd = hasClosingGt ? gt + 1 : n
    const attrSource = html.slice(attrStart, hasClosingGt ? gt : n)
    const cleanedOpen = attrSource.length === 0
      ? (hasClosingGt ? `<${tagName}>` : `<${tagName}`)
      : stripDangerousTagAttributes(tagName, attrSource, hasClosingGt)
    result += cleanedOpen

    const lowerTag = tagName.toLowerCase()
    if (hasClosingGt && (lowerTag === 'script' || lowerTag === 'style')) {
      const endRe = lowerTag === 'script' ? RAW_END_SCRIPT_RE : RAW_END_STYLE_RE
      endRe.lastIndex = tagEnd
      const closeMatch = endRe.exec(html)
      if (closeMatch !== null) {
        const body = html.slice(tagEnd, closeMatch.index)
        if (lowerTag === 'style') rejectExternalCssResources(body)
        result += body + closeMatch[0]
        cursor = closeMatch.index + closeMatch[0].length
      } else {
        const body = html.slice(tagEnd)
        if (lowerTag === 'style') rejectExternalCssResources(body)
        result += body
        cursor = n
      }
      continue
    }

    cursor = tagEnd
  }
  return result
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
