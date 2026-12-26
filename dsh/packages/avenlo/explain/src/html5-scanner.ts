/**
 * Pure WHATWG HTML5 lexical tag, attribute, comment, and rawtext (`<style>` / `<script>` / `<head>`)
 * state-machine scanners for `@deepseek-ai/dsh-avenlo-explain`.
 * @module @deepseek-ai/dsh-avenlo-explain/src/html5-scanner
 */

import { scanCssResourceCandidates, stripCssCommentsOutsideStrings } from './css-scanner.ts'

export { scanCssResourceCandidates, stripCssCommentsOutsideStrings }

const HEAD_OPEN_TAG_STICKY_RE = /<([a-zA-Z][^\t\n\f\r />]*)/uy
const FOREIGN_TAG_PREFIX_STICKY_RE = /<(\/?)([a-zA-Z][^\t\n\f\r />]*)/uy
const RAW_END_STYLE_PREFIX_RE = /<\/style(?=[\t\n\f\r />])/giu
const ANNOTATION_XML_HTML_ENCODING_RE = /^(?:text\/html|application\/xhtml\+xml)$/iu
const HTML_RCDATA_RAWTEXT_TAGS = new Set(['textarea', 'title', 'xmp', 'noscript', 'noembed', 'noframes', 'iframe'])
const SVG_HTML_INTEGRATION_TAGS = new Set(['desc', 'title', 'foreignobject'])
const MATHML_TEXT_INTEGRATION_TAGS = new Set(['mtext', 'mi', 'mo', 'mn', 'ms'])
const HTML_VOID_TAGS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr',
  'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])
const HTML_P_CLOSING_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'dir', 'div', 'dl',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'search', 'section',
  'summary', 'table', 'ul',
])
const HTML_P_SCOPE_BOUNDARY_TAGS = new Set([
  'applet', 'button', 'caption', 'html', 'marquee', 'object', 'table', 'td', 'template', 'th',
])
const HTML5_FOREIGN_BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt',
  'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li',
  'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span',
  'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
])
const HTML5_FONT_BREAKOUT_ATTRS = new Set(['color', 'face', 'size'])
const FOREIGN_SCOPE_FORBIDDEN_TAGS = new Set([
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col', 'select', 'template', 'form',
])
const SELECT_CLOSING_OPEN_TAGS = new Set([
  'input', 'keygen', 'textarea', 'caption', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'td', 'th',
])
const SELECT_CLOSING_END_TAGS = new Set([
  'select', 'caption', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'td', 'th',
])
const SELECT_FORBIDDEN_OPEN_TAGS = new Set(['svg', 'math', 'style', 'title', 'noscript', 'template'])
const SELF_CLOSING_HTML_RAW_TAGS = new Set(['textarea', 'title', 'noscript', 'style', 'script'])
const FOREIGN_STYLE_CHILD_TAG_ERROR =
  'explain: 离线沙箱禁止在 SVG/MathML <style> 内嵌套子标签（如 <foreignObject>、<title> 等），请仅使用纯文本或 CDATA 样式。'
const SELECT_FOREIGN_SCOPE_ERROR = 'explain: 离线沙箱禁止在 <select> 作用域内嵌套 <svg>、<math> 或原始文本标签。'
const FOREIGN_TABLE_OR_FORM_SCOPE_ERROR = 'explain: 离线沙箱禁止在 SVG/MathML 作用域内嵌套表格、<select>、<template> 或 <form> 标签。'
const FOREIGN_INTEGRATION_LIFO_ERROR = 'explain: SVG/MathML HTML 集成点内的 HTML 标签必须严格按 LIFO 顺序闭合。'
const SELF_CLOSING_HTML_RAW_ERROR =
  'explain: 离线沙箱禁止在 HTML 上下文中使用自闭合 <textarea/>、<title/>、<noscript/>、<style/> 或 <script/> 标签。'

/** Foreign integration-point classification per WHATWG HTML5 §13.2.6.5. */
export type ForeignIntegrationKind = 'none' | 'math-text' | 'html'

/** Foreign content stack frame tracking SVG/MathML namespaces, integration points, and nested HTML depth. */
export interface ForeignStackFrame {
  readonly ns: 'svg' | 'math'
  readonly tag: string
  readonly integrationKind: ForeignIntegrationKind
  htmlDepth: number
  readonly htmlTags?: string[]
}

/** Mutable scope tracker shared across document-wrapper stripping and fragment attribute sanitization. */
export interface Html5ScopeState {
  readonly foreignStack: ForeignStackFrame[]
  inSelect: boolean
}

/** Return whether `lowerTag` is an HTML5 RCDATA or RAWTEXT element (excluding `<style>`/`<script>`). */
export function isHtmlRcdataOrRawtextTag(lowerTag: string): boolean {
  return HTML_RCDATA_RAWTEXT_TAGS.has(lowerTag)
}

/** Return whether the parser is currently inside pure foreign content (not an HTML integration point). */
export function isInForeignContent(stack: readonly ForeignStackFrame[]): boolean {
  const top = stack[stack.length - 1]
  return top !== undefined && top.integrationKind === 'none'
}

/** Pop foreign stack frames back to the enclosing HTML scope (empty stack or integration point). */
export function popForeignToHtmlScope(stack: ForeignStackFrame[]): void {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]
    if (top === undefined || top.integrationKind !== 'none') break
    stack.pop()
  }
}

function closeImpliedHtmlOpenTags(frame: ForeignStackFrame, lowerOpenTag: string): void {
  const tags = frame.htmlTags
  if (tags === undefined || tags.length === 0 || tags.length !== frame.htmlDepth) return
  if (HTML_P_CLOSING_TAGS.has(lowerOpenTag)) {
    for (let k = tags.length - 1; k >= 0; k -= 1) {
      const open = tags[k] ?? ''
      if (open === 'p') {
        tags.length = k
        frame.htmlDepth = k
        break
      }
      if (HTML_P_SCOPE_BOUNDARY_TAGS.has(open)) break
    }
  }
  const current = tags[tags.length - 1]
  if (
    (lowerOpenTag === 'li' && current === 'li')
    || ((lowerOpenTag === 'dd' || lowerOpenTag === 'dt') && (current === 'dd' || current === 'dt'))
    || ((lowerOpenTag === 'rt' || lowerOpenTag === 'rp') && (current === 'rt' || current === 'rp'))
    || (lowerOpenTag === 'option' && current === 'option')
  ) {
    tags.pop()
    frame.htmlDepth = tags.length
  } else if (lowerOpenTag === 'optgroup') {
    if (current === 'option') tags.pop()
    if (tags[tags.length - 1] === 'optgroup') tags.pop()
    frame.htmlDepth = tags.length
  }
}

/** Pop foreign stack up to and including the nearest matching tag frame without crossing active HTML descendants. */
export function popForeignStack(stack: ForeignStackFrame[], lowerCloseTag: string): void {
  const top = stack[stack.length - 1]
  if (top === undefined) return
  if (top.integrationKind !== 'none' && top.htmlDepth > 0) {
    if (HTML_VOID_TAGS.has(lowerCloseTag)) return
    const expected = top.htmlTags?.at(-1)
    if (expected === undefined || expected !== lowerCloseTag) {
      throw new Error(FOREIGN_INTEGRATION_LIFO_ERROR)
    }
    top.htmlTags?.pop()
    top.htmlDepth = top.htmlTags?.length ?? (top.htmlDepth - 1)
    return
  }
  if (isInForeignContent(stack) && (lowerCloseTag === 'br' || lowerCloseTag === 'p')) {
    popForeignToHtmlScope(stack)
    return
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const frame = stack[i]
    if (frame === undefined || frame.htmlDepth > 0) return
    if (frame.tag === lowerCloseTag) {
      stack.length = i
      return
    }
  }
}

/**
 * Update the foreign/integration-point tag stack on an opening tag, applying WHATWG HTML5 §13.2.6.5
 * breakout rules, MathML `<mglyph>`/`<malignmark>` foreign re-entry, and nested HTML depth tracking.
 */
export function pushForeignOpenTag(
  stack: ForeignStackFrame[],
  html: string,
  lowerTag: string,
  attrStart: number,
  attrEnd: number,
  hasClosingGt: boolean,
  isSelfClosing: boolean,
): void {
  if (isInForeignContent(stack)) {
    const isFontBreakout = lowerTag === 'font' && attrEnd > attrStart
      && parseTagAttributesSlice(html, attrStart, attrEnd).some(attr => HTML5_FONT_BREAKOUT_ATTRS.has(attr.name))
    if (HTML5_FOREIGN_BREAKOUT_TAGS.has(lowerTag) || isFontBreakout) {
      popForeignToHtmlScope(stack)
    }
  }
  if (!hasClosingGt) return
  const top = stack[stack.length - 1]
  if (top !== undefined && top.integrationKind !== 'none') {
    if (top.integrationKind === 'math-text' && top.htmlDepth === 0 && (lowerTag === 'mglyph' || lowerTag === 'malignmark')) {
      if (!isSelfClosing) {
        stack.push({ ns: 'math', tag: lowerTag, integrationKind: 'none', htmlDepth: 0 })
      }
      return
    }
    if (lowerTag === 'svg' || lowerTag === 'math') {
      if (!isSelfClosing) {
        stack.push({ ns: lowerTag, tag: lowerTag, integrationKind: 'none', htmlDepth: 0 })
      }
      return
    }
    closeImpliedHtmlOpenTags(top, lowerTag)
    if (!HTML_VOID_TAGS.has(lowerTag)) {
      if (top.htmlTags !== undefined) {
        top.htmlTags.push(lowerTag)
      }
      top.htmlDepth += 1
    }
    return
  }
  if (isSelfClosing) return
  if (lowerTag === 'svg' || lowerTag === 'math') {
    stack.push({ ns: lowerTag, tag: lowerTag, integrationKind: 'none', htmlDepth: 0 })
    return
  }
  if (top === undefined) return
  if (top.ns === 'svg') {
    if (SVG_HTML_INTEGRATION_TAGS.has(lowerTag)) {
      stack.push({ ns: 'svg', tag: lowerTag, integrationKind: 'html', htmlDepth: 0, htmlTags: [] })
    }
    return
  }
  if (lowerTag === 'annotation-xml') {
    const rawEncoding = attrEnd > attrStart
      ? parseTagAttributesSlice(html, attrStart, attrEnd).find(attr => attr.name === 'encoding')?.value
      : undefined
    const decodedEncoding = rawEncoding === undefined ? '' : decodeHtmlEntities(rawEncoding)
    const isHtmlEncoding = ANNOTATION_XML_HTML_ENCODING_RE.test(decodedEncoding)
    stack.push({
      ns: 'math',
      tag: lowerTag,
      integrationKind: isHtmlEncoding ? 'html' : 'none',
      htmlDepth: 0,
      ...(isHtmlEncoding ? { htmlTags: [] } : {}),
    })
    return
  }
  if (MATHML_TEXT_INTEGRATION_TAGS.has(lowerTag)) {
    stack.push({ ns: 'math', tag: lowerTag, integrationKind: 'math-text', htmlDepth: 0, htmlTags: [] })
  }
}

/** Validate and apply close-tag scope transitions (`<select>`, table/form/template isolation, and LIFO foreign pop). */
export function onHtml5CloseTagScope(state: Html5ScopeState, lowerCloseTag: string, baseCloseTag: string): void {
  if (state.foreignStack.length > 0 && FOREIGN_SCOPE_FORBIDDEN_TAGS.has(baseCloseTag)) {
    throw new Error(FOREIGN_TABLE_OR_FORM_SCOPE_ERROR)
  }
  if (state.foreignStack.length === 0 && SELECT_CLOSING_END_TAGS.has(baseCloseTag)) {
    state.inSelect = false
  }
  popForeignStack(state.foreignStack, lowerCloseTag)
}

/** Validate and apply open-tag scope transitions (`<select>`, foreign table/form bans, self-closing RCDATA ban). */
export function onHtml5OpenTagScope(
  state: Html5ScopeState, html: string, lowerTag: string, baseTag: string,
  attrStart: number, attrEnd: number, hasClosingGt: boolean, isSelfClosing: boolean,
): { readonly wasInForeign: boolean; readonly nowInForeign: boolean } {
  const wasInForeign = isInForeignContent(state.foreignStack)
  if (state.foreignStack.length > 0 && FOREIGN_SCOPE_FORBIDDEN_TAGS.has(baseTag)) {
    throw new Error(FOREIGN_TABLE_OR_FORM_SCOPE_ERROR)
  }
  if (!wasInForeign) {
    if (isSelfClosing && SELF_CLOSING_HTML_RAW_TAGS.has(baseTag)) throw new Error(SELF_CLOSING_HTML_RAW_ERROR)
    if (state.inSelect) {
      if (SELECT_FORBIDDEN_OPEN_TAGS.has(baseTag)) throw new Error(SELECT_FOREIGN_SCOPE_ERROR)
      if (hasClosingGt && SELECT_CLOSING_OPEN_TAGS.has(baseTag)) state.inSelect = false
    } else if (hasClosingGt && baseTag === 'select') {
      state.inSelect = true
    }
  }
  pushForeignOpenTag(state.foreignStack, html, lowerTag, attrStart, attrEnd, hasClosingGt, isSelfClosing)
  return { wasInForeign, nowInForeign: isInForeignContent(state.foreignStack) }
}

/** Fail closed at EOF if any SVG/MathML integration-point frame still has unclosed nested HTML elements. */
export function assertHtml5ScopeClosedAtEof(state: Html5ScopeState): void {
  if (state.foreignStack.some(frame => frame.htmlDepth > 0)) {
    throw new Error(FOREIGN_INTEGRATION_LIFO_ERROR)
  }
}

/**
 * Scan directly to the matching closing tag (`</lowerTag` followed by an HTML5 delimiter)
 * for RCDATA/RAWTEXT blocks and foreign `<script>` elements without entering comment states.
 */
export function findHtml5RawTagEnd(
  html: string,
  fromIndex: number,
  lowerTag: string,
): { readonly start: number; readonly end: number } | null {
  const n = html.length
  const tagLen = lowerTag.length
  let cursor = fromIndex
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) return null
    const afterName = lt + 2 + tagLen
    if (
      afterName < n
      && html.charCodeAt(lt + 1) === 47
      && matchesAsciiWordIgnoreCase(html, lt + 2, lowerTag)
      && isHtmlTagEndDelimiterCode(html.charCodeAt(afterName))
    ) {
      const gt = findTagClose(html, afterName)
      return gt === -1 ? null : { start: lt, end: gt + 1 }
    }
    cursor = lt + 1
  }
  return null
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', apos: "'", ast: '*', bsol: '\\', circ: '^', colon: ':', comma: ',', commat: '@',
  dollar: '$', emsp: ' ', ensp: ' ', equals: '=', excl: '!', grave: '`', gt: '>', hat: '^',
  hyphen: '-', lbrace: '{', lbrack: '[', lcub: '{', lowbar: '_', lpar: '(', lsqb: '[', lt: '<',
  midast: '*', nbsp: ' ', newline: '\n', num: '#', percnt: '%', period: '.', plus: '+', quest: '?',
  quot: '"', rbrace: '}', rbrack: ']', rcub: '}', rpar: ')', rsqb: ']', semi: ';', sol: '/',
  tab: '\t', thinsp: ' ', tilde: '~', verbar: '|', vert: '|',
}
const LEGACY_SEMICOLONLESS_PREFIX_RE = /^(?:quot|nbsp|amp|gt|lt)/iu
const ATTR_ENTITY_BLOCK_FOLLOW_RE = /^[0-9a-zA-Z=]/u

/** Callback invoked for each attribute parsed by {@link walkHtml5Tag}. */
export type Html5AttrVisitor = (
  sepStart: number, nameStart: number, nameEnd: number, valueStart: number, valueEnd: number, rawEnd: number,
) => void

/** WHATWG HTML5 §4.3.1 ASCII whitespace (`\t`, `\n`, `\f`, `\r`, `' '`). */
export function isHtmlAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
}

/** Return whether `code` is an ASCII letter (`A-Z` or `a-z`). */
export function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

/** Return whether `code` terminates an HTML5 tag name (ASCII whitespace, `'/'`, or `'>'`). */
export function isHtmlTagEndDelimiterCode(code: number): boolean {
  return isHtmlAsciiWhitespaceCode(code) || code === 47 || code === 62
}

/** Case-insensitive ASCII word match at `index` against lowercase `lowerWord`. */
export function matchesAsciiWordIgnoreCase(text: string, index: number, lowerWord: string): boolean {
  if (index + lowerWord.length > text.length) return false
  for (let k = 0; k < lowerWord.length; k += 1) {
    if ((text.charCodeAt(index + k) | 32) !== lowerWord.charCodeAt(k)) return false
  }
  return true
}

/** Decode numeric (`&#x...;`, `&#...;`) and ASCII-punctuation/whitespace named HTML character references. */
export function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/giu,
    (whole, hex?: string, dec?: string, named?: string) => {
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
    },
  )
}

function decodeNumericCodePointSpec(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return '\uFFFD'
  }
  return String.fromCodePoint(code)
}

/**
 * Spec-compliant WHATWG HTML5 §13.2.5.72–80 character reference decoder:
 * only `amp | gt | lt | nbsp | quot` may decode without trailing `;`, and in `'attribute'` mode
 * semicolonless legacy entities followed by `[0-9A-Za-z=]` remain literal.
 */
export function decodeHtmlEntitiesSpec(raw: string, mode: 'attribute' | 'data'): string {
  if (!raw.includes('&')) return raw
  return raw.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z]+)(;?))/giu,
    (whole, hex?: string, dec?: string, named?: string, semi?: string, rawOffset?: unknown) => {
      if (hex !== undefined) return decodeNumericCodePointSpec(Number.parseInt(hex, 16))
      if (dec !== undefined) return decodeNumericCodePointSpec(Number.parseInt(dec, 10))
      if (named === undefined) return whole
      if (semi === ';') {
        const exact = NAMED_ENTITIES[named.toLowerCase()]
        if (exact !== undefined) return exact
      }
      const legacyMatch = LEGACY_SEMICOLONLESS_PREFIX_RE.exec(named)
      if (legacyMatch === null) return whole
      const prefix = legacyMatch[0]
      const offset = typeof rawOffset === 'number' ? rawOffset : 0
      const nextIdx = offset + 1 + prefix.length
      const nextChar = nextIdx < raw.length ? raw.charAt(nextIdx) : ''
      if (mode === 'attribute' && nextChar.length > 0 && ATTR_ENTITY_BLOCK_FOLLOW_RE.test(nextChar)) return whole
      const resolved = NAMED_ENTITIES[prefix.toLowerCase()]
      return resolved === undefined ? whole : `${resolved}${named.slice(prefix.length)}${semi ?? ''}`
    },
  )
}

/** Strip XML/SVG namespace prefix (`svg:animate` -> `animate`) and lowercase the tag name. */
export function stripNamespacePrefix(rawTagName: string): string {
  const lower = rawTagName.toLowerCase()
  const colonIdx = lower.lastIndexOf(':')
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower
}

/**
 * Single-owner WHATWG HTML5 §13.2.5.32–43 tag-attribute state machine shared by tag-close discovery,
 * attribute sanitization, `<meta http-equiv>`, and `<marker>` validation.
 */
export function walkHtml5Tag(
  html: string,
  fromIndex: number,
  limit: number,
  onAttr?: Html5AttrVisitor,
): { readonly gt: number; readonly selfClosing: boolean } {
  let i = fromIndex
  while (i < limit) {
    const sepStart = i
    while (i < limit) {
      const code = html.charCodeAt(i)
      if (isHtmlAsciiWhitespaceCode(code)) {
        i += 1
        continue
      }
      if (code === 47) {
        if (i + 1 < limit && html.charCodeAt(i + 1) === 62) {
          return { gt: i + 1, selfClosing: true }
        }
        if (i + 1 >= limit) {
          return { gt: -1, selfClosing: false }
        }
        i += 1
        continue
      }
      if (code === 62) {
        return { gt: i, selfClosing: false }
      }
      break
    }
    if (i >= limit) break

    const nameStart = i
    i += 1
    while (i < limit) {
      const c = html.charCodeAt(i)
      if (isHtmlAsciiWhitespaceCode(c) || c === 47 || c === 61 || c === 62) break
      i += 1
    }
    const nameEnd = i

    let j = i
    while (j < limit && isHtmlAsciiWhitespaceCode(html.charCodeAt(j))) j += 1
    if (j >= limit) {
      onAttr?.(sepStart, nameStart, nameEnd, nameEnd, nameEnd, nameEnd)
      return { gt: -1, selfClosing: false }
    }
    if (html.charCodeAt(j) !== 61) {
      onAttr?.(sepStart, nameStart, nameEnd, nameEnd, nameEnd, nameEnd)
      i = nameEnd
      continue
    }

    j += 1
    while (j < limit && isHtmlAsciiWhitespaceCode(html.charCodeAt(j))) j += 1
    if (j >= limit) {
      onAttr?.(sepStart, nameStart, nameEnd, j, j, j)
      return { gt: -1, selfClosing: false }
    }

    const valFirst = html.charCodeAt(j)
    if (valFirst === 62) {
      onAttr?.(sepStart, nameStart, nameEnd, j, j, j)
      return { gt: j, selfClosing: false }
    }
    if (valFirst === 34 || valFirst === 39) {
      const close = html.indexOf(valFirst === 34 ? '"' : "'", j + 1)
      if (close === -1 || close >= limit) {
        onAttr?.(sepStart, nameStart, nameEnd, j + 1, limit, limit)
        return { gt: -1, selfClosing: false }
      }
      onAttr?.(sepStart, nameStart, nameEnd, j + 1, close, close + 1)
      i = close + 1
    } else {
      let end = j
      while (end < limit) {
        const uc = html.charCodeAt(end)
        if (uc === 62 || isHtmlAsciiWhitespaceCode(uc)) break
        end += 1
      }
      onAttr?.(sepStart, nameStart, nameEnd, j, end, end)
      i = end
    }
  }
  return { gt: -1, selfClosing: false }
}

/** Find the closing `>` index of an HTML5 tag starting at attribute offset `fromIndex`. */
export function findTagClose(html: string, fromIndex: number): number {
  return walkHtml5Tag(html, fromIndex, html.length).gt
}

/** Parse lowercased `{ name, value }` pairs within `[attrStart, attrEnd)`. */
export function parseTagAttributesSlice(
  html: string,
  attrStart: number,
  attrEnd: number,
): { readonly name: string; readonly value: string }[] {
  const attrs: { readonly name: string; readonly value: string }[] = []
  walkHtml5Tag(html, attrStart, attrEnd, (_sep, nameStart, nameEnd, valStart, valEnd) => {
    attrs.push({
      name: html.slice(nameStart, nameEnd).toLowerCase(),
      value: valEnd > valStart ? html.slice(valStart, valEnd) : '',
    })
  })
  return attrs
}

/** WHATWG HTML5 §13.2.5.14–16 RAWTEXT `<style>` end-tag scanner. */
export function findHtml5StyleEnd(html: string, fromIndex: number): { readonly start: number; readonly end: number } | null {
  RAW_END_STYLE_PREFIX_RE.lastIndex = fromIndex
  const match = RAW_END_STYLE_PREFIX_RE.exec(html)
  if (match === null) return null
  const gt = findTagClose(html, match.index + 7)
  if (gt === -1) return null
  return { start: match.index, end: gt + 1 }
}

/** WHATWG HTML5 §13.2.5.17–31 Script data / escaped / double-escaped end-tag state machine. */
export function findHtml5ScriptEnd(html: string, fromIndex: number): { readonly start: number; readonly end: number } | null {
  const n = html.length
  let i = fromIndex
  let state: 0 | 1 | 2 = 0
  let dashCount: 0 | 1 | 2 = 0

  while (i < n) {
    if (state === 0) {
      const lt = html.indexOf('<', i)
      if (lt === -1) return null
      i = lt
      if (html.startsWith('<!--', i)) {
        state = 1
        dashCount = 2
        i += 4
        continue
      }
      if (
        i + 8 < n
        && html.charCodeAt(i + 1) === 47
        && matchesAsciiWordIgnoreCase(html, i + 2, 'script')
        && isHtmlTagEndDelimiterCode(html.charCodeAt(i + 8))
      ) {
        const gt = findTagClose(html, i + 8)
        return gt === -1 ? null : { start: i, end: gt + 1 }
      }
      i += 1
      continue
    }

    const code = html.charCodeAt(i)
    if (code === 45) {
      dashCount = dashCount < 2 ? ((dashCount + 1) as 1 | 2) : 2
      i += 1
      continue
    }
    if (code === 62 && dashCount === 2) {
      state = 0
      dashCount = 0
      i += 1
      continue
    }
    dashCount = 0

    if (code === 60) {
      if (state === 1) {
        if (
          i + 7 < n
          && matchesAsciiWordIgnoreCase(html, i + 1, 'script')
          && isHtmlTagEndDelimiterCode(html.charCodeAt(i + 7))
        ) {
          state = 2
          i += 8
          continue
        }
        if (
          i + 8 < n
          && html.charCodeAt(i + 1) === 47
          && matchesAsciiWordIgnoreCase(html, i + 2, 'script')
          && isHtmlTagEndDelimiterCode(html.charCodeAt(i + 8))
        ) {
          const gt = findTagClose(html, i + 8)
          return gt === -1 ? null : { start: i, end: gt + 1 }
        }
      } else if (
        i + 8 < n
        && html.charCodeAt(i + 1) === 47
        && matchesAsciiWordIgnoreCase(html, i + 2, 'script')
        && isHtmlTagEndDelimiterCode(html.charCodeAt(i + 8))
      ) {
        state = 1
        i += 9
        continue
      }
    }
    i += 1
  }
  return null
}

/** Find the end offset of an HTML5 comment starting with `<!--` at `lt`, or `-1` if unclosed. */
export function findHtmlCommentEnd(html: string, lt: number): number {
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

/**
 * Match WHATWG HTML5 §13.2.5.6–7, §13.2.5.41–42, & §13.2.5.68 comments, CDATA (foreign content),
 * and bogus comments (`<!...>`, `<?...>`, `</non-alpha...>`) so raw `<script>`/`<style>` text inside
 * bogus comments can never desynchronize tag scanning.
 */
export function trySkipHtml5CommentOrBogus(html: string, lt: number, foreignDepth: number): number {
  const n = html.length
  if (lt + 1 >= n) return -1
  const next = html.charCodeAt(lt + 1)

  if (next === 33) {
    if (html.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(html, lt)
      return commentEnd === -1 ? n : commentEnd
    }
    if (foreignDepth > 0 && html.startsWith('<![CDATA[', lt)) {
      const cdataClose = html.indexOf(']]>', lt + 9)
      return cdataClose === -1 ? n : cdataClose + 3
    }
    const bogusGt = html.indexOf('>', lt + 2)
    return bogusGt === -1 ? n : bogusGt + 1
  }

  if (next === 63) {
    const bogusGt = html.indexOf('>', lt + 2)
    return bogusGt === -1 ? n : bogusGt + 1
  }

  if (next === 47) {
    if (lt + 2 >= n) return -1
    const afterSlash = html.charCodeAt(lt + 2)
    if (afterSlash === 62) return lt + 3
    if (!isAsciiAlphaCode(afterSlash)) {
      const bogusGt = html.indexOf('>', lt + 2)
      return bogusGt === -1 ? n : bogusGt + 1
    }
  }

  return -1
}

function findNextRawHeadClose(html: string, fromIndex: number): { readonly start: number; readonly end: number } | null {
  const n = html.length
  let cursor = fromIndex
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) return null
    if (
      lt + 6 < n
      && html.charCodeAt(lt + 1) === 47
      && matchesAsciiWordIgnoreCase(html, lt + 2, 'head')
      && isHtmlTagEndDelimiterCode(html.charCodeAt(lt + 6))
    ) {
      const gt = findTagClose(html, lt + 6)
      if (gt !== -1) return { start: lt, end: gt + 1 }
    }
    cursor = lt + 1
  }
  return null
}

/**
 * Collect effective CSS `textContent` and raw slice of a foreign (`<svg>`/`<math>`) `<style>` element,
 * unwrapping `<![CDATA[...]]>` sections, skipping HTML comments, and failing closed if any child open tag appears.
 */
export function collectHtml5ForeignStyleContent(
  html: string,
  fromIndex: number,
  rootNs: 'svg' | 'math',
): { readonly textContent: string; readonly rawSlice: string } {
  const n = html.length
  const textParts: string[] = []
  let cursor = fromIndex
  let endBound = n
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      textParts.push(html.slice(cursor))
      break
    }
    if (lt > cursor) textParts.push(html.slice(cursor, lt))
    if (html.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(html, lt)
      if (commentEnd === -1) {
        endBound = lt
        break
      }
      cursor = commentEnd
      continue
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const cdataClose = html.indexOf(']]>', lt + 9)
      if (cdataClose === -1) {
        textParts.push(html.slice(lt + 9))
        break
      }
      textParts.push(html.slice(lt + 9, cdataClose))
      cursor = cdataClose + 3
      continue
    }
    const skipped = trySkipHtml5CommentOrBogus(html, lt, 0)
    if (skipped !== -1) {
      cursor = skipped
      continue
    }
    FOREIGN_TAG_PREFIX_STICKY_RE.lastIndex = lt
    const tagMatch = FOREIGN_TAG_PREFIX_STICKY_RE.exec(html)
    if (tagMatch === null) {
      textParts.push('<')
      cursor = lt + 1
      continue
    }
    const isClose = tagMatch[1] === '/'
    if (!isClose) {
      throw new Error(FOREIGN_STYLE_CHILD_TAG_ERROR)
    }
    const lowerTag = (tagMatch[2] ?? '').toLowerCase()
    const afterName = FOREIGN_TAG_PREFIX_STICKY_RE.lastIndex
    const { gt } = walkHtml5Tag(html, afterName, n)
    if (gt === -1) {
      textParts.push(html.slice(lt))
      break
    }
    if (lowerTag === 'style' || lowerTag === rootNs || lowerTag === 'br' || lowerTag === 'p') {
      endBound = lt
      break
    }
    cursor = gt + 1
  }
  return {
    textContent: textParts.join(''),
    rawSlice: html.slice(fromIndex, endBound),
  }
}

/** Locate the closing `</head>` span while skipping closed comments and RCDATA/RAWTEXT/script/style bodies. */
export function findHtml5HeadEnd(html: string, fromIndex: number): { readonly start: number; readonly end: number } | null {
  const n = html.length
  let cursor = fromIndex
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) return null
    if (html.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(html, lt)
      if (commentEnd === -1) {
        return findNextRawHeadClose(html, lt + 4) ?? { start: n, end: n }
      }
      cursor = commentEnd
      continue
    }
    const skipped = trySkipHtml5CommentOrBogus(html, lt, 0)
    if (skipped !== -1) {
      cursor = skipped
      continue
    }
    if (
      lt + 6 < n
      && html.charCodeAt(lt + 1) === 47
      && matchesAsciiWordIgnoreCase(html, lt + 2, 'head')
      && isHtmlTagEndDelimiterCode(html.charCodeAt(lt + 6))
    ) {
      const gt = findTagClose(html, lt + 6)
      return gt === -1 ? null : { start: lt, end: gt + 1 }
    }
    HEAD_OPEN_TAG_STICKY_RE.lastIndex = lt
    const openMatch = HEAD_OPEN_TAG_STICKY_RE.exec(html)
    if (openMatch !== null) {
      const rawTag = openMatch[1]?.toLowerCase() ?? ''
      const openGt = findTagClose(html, HEAD_OPEN_TAG_STICKY_RE.lastIndex)
      if (openGt === -1) return null
      if (rawTag === 'script' || rawTag === 'style' || isHtmlRcdataOrRawtextTag(rawTag)) {
        const closeSpan = rawTag === 'script'
          ? findHtml5ScriptEnd(html, openGt + 1)
          : rawTag === 'style'
            ? findHtml5StyleEnd(html, openGt + 1)
            : findHtml5RawTagEnd(html, openGt + 1, rawTag)
        if (closeSpan === null) return null
        cursor = closeSpan.end
        continue
      }
      cursor = openGt + 1
      continue
    }
    const gt = findTagClose(html, lt + 1)
    cursor = gt === -1 ? n : gt + 1
  }
  return null
}

/** Extract non-commented `<style>` and `<script>` blocks from `<head>` inner HTML while skipping RCDATA/RAWTEXT tags. */
export function extractRawStyleAndScriptFromHead(headInner: string, out: string[]): void {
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
    const skipped = trySkipHtml5CommentOrBogus(headInner, lt, 0)
    if (skipped !== -1) {
      cursor = skipped
      continue
    }
    HEAD_OPEN_TAG_STICKY_RE.lastIndex = lt
    const match = HEAD_OPEN_TAG_STICKY_RE.exec(headInner)
    if (match === null) {
      const gt = findTagClose(headInner, lt + 1)
      cursor = gt === -1 ? n : gt + 1
      continue
    }
    const rawTag = match[1]?.toLowerCase() ?? ''
    if (rawTag === 'plaintext') break
    const openGt = findTagClose(headInner, HEAD_OPEN_TAG_STICKY_RE.lastIndex)
    if (openGt === -1) break
    if (rawTag === 'script' || rawTag === 'style') {
      const closeSpan = rawTag === 'script'
        ? findHtml5ScriptEnd(headInner, openGt + 1)
        : findHtml5StyleEnd(headInner, openGt + 1)
      if (closeSpan === null) {
        cursor = openGt + 1
        continue
      }
      out.push(headInner.slice(lt, closeSpan.end))
      cursor = closeSpan.end
      continue
    }
    if (isHtmlRcdataOrRawtextTag(rawTag)) {
      const closeSpan = findHtml5RawTagEnd(headInner, openGt + 1, rawTag)
      if (closeSpan === null) break
      cursor = closeSpan.end
      continue
    }
    cursor = openGt + 1
  }
}
