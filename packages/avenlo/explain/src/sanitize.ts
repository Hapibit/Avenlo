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

const QUOTED_ATTRS = '(?:[^>"\']|"[^"]*"|\'[^\']*\')*'
const DOCTYPE_TAG_RE = new RegExp(`<!doctype\\b${QUOTED_ATTRS}>`, 'giu')
const BASE_TAG_RE = new RegExp(`<\\s*base\\b${QUOTED_ATTRS}>`, 'giu')
const META_TAG_RE = new RegExp(`<\\s*meta\\b(${QUOTED_ATTRS})>`, 'giu')
const HEAD_BLOCK_RE = new RegExp(`<\\s*head\\b${QUOTED_ATTRS}>([\\s\\S]*?)<\\s*/\\s*head\\s*>`, 'giu')
const HTML_TAG_RE = new RegExp(`<\\s*/?\\s*html\\b${QUOTED_ATTRS}>`, 'giu')
const BODY_TAG_RE = new RegExp(`<\\s*/?\\s*body\\b${QUOTED_ATTRS}>`, 'giu')
const EXTERNAL_RESOURCE_TAG_RE = new RegExp(
  `<\\s*(script|link|img|audio|video|source|image|use|feImage)\\b(${QUOTED_ATTRS})(?:>|$)`,
  'giu',
)
const RAW_BLOCK_RE = new RegExp(
  `<\\s*(script|style)\\b(${QUOTED_ATTRS})>([\\s\\S]*?)<\\s*/\\s*\\1\\s*>`,
  'giu',
)
const OPEN_TAG_RE = new RegExp(`<\\s*([a-zA-Z][\\w:-]*)((?:\\s|/)${QUOTED_ATTRS})?>`, 'gu')
const NESTED_FRAME_OR_OBJECT_RE = /<\s*(?:iframe|frame|frameset|object|embed|applet)\b/iu
const ATTR_PAIR_RE = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu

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

function rejectExternalCssResources(text: string): void {
  const css = decodeHtmlEntities(text).replace(/\/\*[\s\S]*?\*\//gu, '')
  for (const match of css.matchAll(/(?:\burl\s*\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)'|([^\s)'";]+))/giu)) {
    const source = match[1] ?? match[2] ?? match[3] ?? ''
    if (isExternalUrl(source)) throw new Error(OFFLINE_RESOURCE_ERROR)
  }
}

function isDangerousUriScheme(rawValue: string): boolean {
  return /^(?:javascript|vbscript):/iu.test(normalizedUrlCandidate(rawValue))
}

function hasExternalResourceUrl(html: string): boolean {
  EXTERNAL_RESOURCE_TAG_RE.lastIndex = 0
  let match: RegExpExecArray | null = EXTERNAL_RESOURCE_TAG_RE.exec(html)
  while (match !== null) {
    const attrSource = match[2] ?? ''
    for (const attr of parseTagAttributes(attrSource)) {
      if (attr.name === 'src' || attr.name === 'href' || attr.name === 'xlink:href' || attr.name === 'poster') {
        if (isExternalUrl(attr.value)) return true
      } else if (attr.name === 'srcset') {
        const candidates = attr.value.split(',').map(part => part.trim().split(/\s+/u)[0] ?? '')
        if (candidates.some(candidate => isExternalUrl(candidate))) return true
      }
    }
    match = EXTERNAL_RESOURCE_TAG_RE.exec(html)
  }
  return false
}

function stripDangerousTagAttributes(tagName: string, attrSource: string): string {
  const n = attrSource.length
  let i = 0
  let out = `<${tagName}`
  while (i < n) {
    const wsStart = i
    while (i < n && /[\s/]/u.test(attrSource.charAt(i))) {
      if (attrSource.charAt(i) === '/' && attrSource.slice(i + 1).trim() === '') {
        out += attrSource.slice(wsStart)
        return `${out}>`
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

    if (lowerName === 'onload' || lowerName === 'onerror') {
      continue
    }
    if (lowerName === 'style' || lowerName === 'fill' || lowerName === 'filter'
      || lowerName === 'mask' || lowerName === 'clip-path' || lowerName === 'stroke') rejectExternalCssResources(attrValue)
    if (
      (lowerName === 'src'
        || lowerName === 'href'
        || lowerName === 'xlink:href'
        || lowerName === 'action'
        || lowerName === 'formaction')
      && isDangerousUriScheme(attrValue)
    ) {
      throw new Error('explain: 讲解微件禁止使用 javascript: 或 vbscript: 协议链接。')
    }
    out += attrSource.slice(wsStart, attrEnd)
  }
  return `${out}>`
}

function sanitizeMarkupChunk(chunk: string): string {
  return chunk.replace(OPEN_TAG_RE, (_whole, tagName: string, attrSource: string | undefined) => (
    attrSource === undefined || attrSource.length === 0
      ? `<${tagName}>`
      : stripDangerousTagAttributes(tagName, attrSource)
  ))
}

function stripUnsafeAttributesOutsideRawBlocks(html: string): string {
  RAW_BLOCK_RE.lastIndex = 0
  let cursor = 0
  let result = ''
  let match: RegExpExecArray | null = RAW_BLOCK_RE.exec(html)
  while (match !== null) {
    if (match.index > cursor) {
      result += sanitizeMarkupChunk(html.slice(cursor, match.index))
    }
    const rawTag = match[1] ?? 'script'
    const attrSource = match[2] ?? ''
    const body = match[3] ?? ''
    if (rawTag.toLowerCase() === 'style') rejectExternalCssResources(body)
    const cleanedOpen = attrSource.length === 0 ? `<${rawTag}>` : stripDangerousTagAttributes(rawTag, attrSource)
    result += `${cleanedOpen}${body}</${rawTag}>`
    cursor = match.index + match[0].length
    match = RAW_BLOCK_RE.exec(html)
  }
  if (cursor < html.length) {
    result += sanitizeMarkupChunk(html.slice(cursor))
  }
  return result
}

function extractInlineFragment(rawHtml: string): string {
  let cleaned = rawHtml
    .replace(DOCTYPE_TAG_RE, '')
    .replace(BASE_TAG_RE, '')
    .replace(META_TAG_RE, (whole, attrSource: string) => {
      const httpEquiv = parseTagAttributes(attrSource).find(attr => attr.name === 'http-equiv')?.value.trim().toLowerCase()
      return httpEquiv === 'content-security-policy' || httpEquiv === 'refresh' ? '' : whole
    })

  const preservedHeadTags: string[] = []
  cleaned = cleaned.replace(HEAD_BLOCK_RE, (_whole, headInner: string) => {
    const matches = headInner.match(/<\s*(style|script)\b[\s\S]*?<\s*\/\s*\1\s*>/giu)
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
    throw new Error('explain: 讲解微件禁止包含嵌套 iframe、object 或 embed 标签。')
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
