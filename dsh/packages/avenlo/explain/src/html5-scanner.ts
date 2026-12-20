/**
 * Pure WHATWG HTML5 lexical tag, attribute, comment, and rawtext (`<style>` / `<script>` / `<head>`)
 * state-machine scanners for `@deepseek-ai/dsh-avenlo-explain`.
 * @module @deepseek-ai/dsh-avenlo-explain/src/html5-scanner
 */

const HEAD_RAW_OPEN_STICKY_RE = /<(style|script)(?=[\t\n\f\r />]|$)/iuy
const RAW_END_STYLE_PREFIX_RE = /<\/style(?=[\t\n\f\r />])/giu
const HTML_RCDATA_RAWTEXT_TAGS = new Set([
  'textarea',
  'title',
  'xmp',
  'noscript',
  'noembed',
  'noframes',
])
const SVG_HTML_INTEGRATION_TAGS = new Set(['desc', 'title', 'foreignobject'])
const MATHML_HTML_INTEGRATION_TAGS = new Set(['mtext', 'mi', 'mo', 'mn', 'ms', 'annotation-xml'])
const HTML5_FOREIGN_BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt',
  'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li',
  'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span',
  'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
])
const HTML5_FONT_BREAKOUT_ATTRS = new Set(['color', 'face', 'size'])

/** Foreign content stack frame tracking SVG/MathML namespaces and HTML integration points. */
export interface ForeignStackFrame {
  readonly ns: 'svg' | 'math'
  readonly tag: string
  readonly htmlIntegration: boolean
}

/** Return whether `lowerTag` is an HTML5 RCDATA or RAWTEXT element (excluding `<style>`/`<script>`). */
export function isHtmlRcdataOrRawtextTag(lowerTag: string): boolean {
  return HTML_RCDATA_RAWTEXT_TAGS.has(lowerTag)
}

/** Return whether the parser is currently inside pure foreign content (not an HTML integration point). */
export function isInForeignContent(stack: readonly ForeignStackFrame[]): boolean {
  const top = stack[stack.length - 1]
  return top !== undefined && !top.htmlIntegration
}

/** Pop foreign stack frames back to the enclosing HTML scope (empty stack or HTML integration point). */
export function popForeignToHtmlScope(stack: ForeignStackFrame[]): void {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]
    if (top === undefined || top.htmlIntegration) break
    stack.pop()
  }
}

/** Pop foreign stack up to and including the nearest matching tag frame (`<svg><math></svg>` closes to `<svg>`). */
export function popForeignStack(stack: ForeignStackFrame[], baseCloseTag: string): void {
  if (isInForeignContent(stack) && (baseCloseTag === 'br' || baseCloseTag === 'p')) {
    popForeignToHtmlScope(stack)
    return
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i]?.tag === baseCloseTag) {
      stack.length = i
      return
    }
  }
}

/**
 * Update the foreign/integration-point tag stack on an opening tag, applying WHATWG HTML5 §13.2.6.5
 * breakout rules before pushing new SVG/MathML roots or integration points.
 */
export function pushForeignOpenTag(
  stack: ForeignStackFrame[],
  html: string,
  baseTag: string,
  attrStart: number,
  attrEnd: number,
  hasClosingGt: boolean,
  isSelfClosing: boolean,
): void {
  if (isInForeignContent(stack)) {
    const isFontBreakout = baseTag === 'font' && attrEnd > attrStart
      && parseTagAttributesSlice(html, attrStart, attrEnd).some(attr => HTML5_FONT_BREAKOUT_ATTRS.has(attr.name))
    if (HTML5_FOREIGN_BREAKOUT_TAGS.has(baseTag) || isFontBreakout) {
      popForeignToHtmlScope(stack)
    }
  }
  if (!hasClosingGt || isSelfClosing) return
  if (baseTag === 'svg' || baseTag === 'math') {
    stack.push({ ns: baseTag, tag: baseTag, htmlIntegration: false })
    return
  }
  if (!isInForeignContent(stack)) return
  const top = stack[stack.length - 1]
  if (top === undefined) return
  const isIntegration = top.ns === 'svg'
    ? SVG_HTML_INTEGRATION_TAGS.has(baseTag)
    : MATHML_HTML_INTEGRATION_TAGS.has(baseTag)
  if (isIntegration) {
    stack.push({ ns: top.ns, tag: baseTag, htmlIntegration: true })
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
  amp: '&',
  apos: "'",
  ast: '*',
  bsol: '\\',
  circ: '^',
  colon: ':',
  comma: ',',
  commat: '@',
  dollar: '$',
  emsp: ' ',
  ensp: ' ',
  equals: '=',
  excl: '!',
  grave: '`',
  gt: '>',
  hat: '^',
  hyphen: '-',
  lbrace: '{',
  lbrack: '[',
  lcub: '{',
  lowbar: '_',
  lpar: '(',
  lsqb: '[',
  lt: '<',
  midast: '*',
  nbsp: ' ',
  newline: '\n',
  num: '#',
  percnt: '%',
  period: '.',
  plus: '+',
  quest: '?',
  quot: '"',
  rbrace: '}',
  rbrack: ']',
  rcub: '}',
  rpar: ')',
  rsqb: ']',
  semi: ';',
  sol: '/',
  tab: '\t',
  thinsp: ' ',
  tilde: '~',
  verbar: '|',
  vert: '|',
}

/** Callback invoked for each attribute parsed by {@link walkHtml5Tag}. */
export type Html5AttrVisitor = (
  sepStart: number,
  nameStart: number,
  nameEnd: number,
  valueStart: number,
  valueEnd: number,
  rawEnd: number,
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

/** Locate the closing `</head>` span while skipping closed comments and raw `<style>`/`<script>` bodies. */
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
    HEAD_RAW_OPEN_STICKY_RE.lastIndex = lt
    const rawMatch = HEAD_RAW_OPEN_STICKY_RE.exec(html)
    if (rawMatch !== null) {
      const rawTag = rawMatch[1]?.toLowerCase() ?? ''
      const openGt = findTagClose(html, HEAD_RAW_OPEN_STICKY_RE.lastIndex)
      if (openGt === -1) return null
      const closeSpan = rawTag === 'script'
        ? findHtml5ScriptEnd(html, openGt + 1)
        : findHtml5StyleEnd(html, openGt + 1)
      if (closeSpan === null) return null
      cursor = closeSpan.end
      continue
    }
    const gt = findTagClose(html, lt + 1)
    cursor = gt === -1 ? n : gt + 1
  }
  return null
}

/** Extract non-commented `<style>` and `<script>` blocks from `<head>` inner HTML. */
export function extractRawStyleAndScriptFromHead(headInner: string, out: string[]): void {
  const n = headInner.length
  let cursor = 0
  while (cursor < n) {
    const lt = headInner.indexOf('<', cursor)
    if (lt === -1) break
    const skipped = trySkipHtml5CommentOrBogus(headInner, lt, 0)
    if (skipped !== -1) {
      cursor = skipped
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
    const closeSpan = rawTag === 'script'
      ? findHtml5ScriptEnd(headInner, openGt + 1)
      : findHtml5StyleEnd(headInner, openGt + 1)
    if (closeSpan === null) {
      cursor = openGt + 1
      continue
    }
    out.push(headInner.slice(lt, closeSpan.end))
    cursor = closeSpan.end
  }
}

function isCssWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c
}

function isAsciiHexCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66)
}

function isCssIdentCode(code: number): boolean {
  return isAsciiAlphaCode(code)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2d
    || code === 0x5f
    || code >= 0x80
}

function consumeCssEscape(css: string, slashIdx: number): { readonly char: string; readonly next: number } {
  if (slashIdx + 1 >= css.length) return { char: '\uFFFD', next: css.length }
  const c1 = css.charCodeAt(slashIdx + 1)
  if (c1 === 0x0d || c1 === 0x0a || c1 === 0x0c) {
    const step = c1 === 0x0d && css.charCodeAt(slashIdx + 2) === 0x0a ? 3 : 2
    return { char: '', next: slashIdx + step }
  }
  if (isAsciiHexCode(c1)) {
    let end = slashIdx + 2
    const limit = Math.min(css.length, slashIdx + 7)
    while (end < limit && isAsciiHexCode(css.charCodeAt(end))) end += 1
    const code = Number.parseInt(css.slice(slashIdx + 1, end), 16)
    if (end < css.length && isCssWhitespaceCode(css.charCodeAt(end))) {
      end += css.charCodeAt(end) === 0x0d && css.charCodeAt(end + 1) === 0x0a ? 2 : 1
    }
    const invalid = code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff
    return { char: invalid ? '\uFFFD' : String.fromCodePoint(code), next: end }
  }
  const cp = css.codePointAt(slashIdx + 1) ?? 0xfffd
  return { char: String.fromCodePoint(cp), next: slashIdx + 1 + (cp > 0xffff ? 2 : 1) }
}

function consumeCssString(css: string, quoteIdx: number): { readonly value: string; readonly next: number } {
  const quoteCode = css.charCodeAt(quoteIdx)
  let i = quoteIdx + 1
  let value = ''
  while (i < css.length) {
    const code = css.charCodeAt(i)
    if (code === quoteCode) return { value, next: i + 1 }
    if (code === 0x5c) {
      const esc = consumeCssEscape(css, i)
      value += esc.char
      i = esc.next
      continue
    }
    if (code === 0x0a || code === 0x0d || code === 0x0c) {
      return { value, next: i + 1 }
    }
    value += css[i] ?? ''
    i += 1
  }
  return { value, next: css.length }
}

function skipCssSpaceAndComments(css: string, start: number): number {
  let i = start
  while (i < css.length) {
    if (isCssWhitespaceCode(css.charCodeAt(i))) {
      i += 1
      continue
    }
    if (css.charCodeAt(i) === 0x2f && css.charCodeAt(i + 1) === 0x2a) {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? css.length : close + 2
      continue
    }
    break
  }
  return i
}

/** Strip CSS block comments strictly outside single/double-quoted CSS string tokens. */
export function stripCssCommentsOutsideStrings(css: string): string {
  let out = ''
  let i = 0
  while (i < css.length) {
    const code = css.charCodeAt(i)
    if (code === 0x22 || code === 0x27) {
      const quote = code
      const start = i
      i += 1
      while (i < css.length) {
        const qc = css.charCodeAt(i)
        if (qc === 0x5c) {
          i = consumeCssEscape(css, i).next
          continue
        }
        i += 1
        if (qc === quote || qc === 0x0a || qc === 0x0d || qc === 0x0c) break
      }
      out += css.slice(start, i)
      continue
    }
    if (code === 0x2f && css.charCodeAt(i + 1) === 0x2a) {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? css.length : close + 2
      continue
    }
    out += css[i] ?? ''
    i += 1
  }
  return out
}

/** W3C CSS Syntax Level 3 §4.3 single-pass tokenizer auditing @import, url(), src(), and image-set(). */
export function scanCssResourceCandidates(css: string, onCandidate: (candidate: string) => void): void {
  let inImportPrelude = false
  const parenStack: boolean[] = []
  let resourceFnDepth = 0
  let i = 0
  while (i < css.length) {
    i = skipCssSpaceAndComments(css, i)
    if (i >= css.length) break
    const code = css.charCodeAt(i)
    if (code === 0x22 || code === 0x27) {
      const str = consumeCssString(css, i)
      i = str.next
      if (inImportPrelude || resourceFnDepth > 0) onCandidate(str.value)
      continue
    }
    if (code === 0x3b || code === 0x7b) {
      inImportPrelude = false
      i += 1
      continue
    }
    if (code === 0x28) {
      parenStack.push(false)
      i += 1
      continue
    }
    if (code === 0x29) {
      if (parenStack.pop() === true) resourceFnDepth -= 1
      i += 1
      continue
    }
    if (code === 0x40 || code === 0x5c || isCssIdentCode(code)) {
      const hasAt = code === 0x40
      if (hasAt) i += 1
      let ident = ''
      while (i < css.length) {
        const ic = css.charCodeAt(i)
        if (ic === 0x5c) {
          const esc = consumeCssEscape(css, i)
          if (esc.char.length === 0) break
          if (ident.length > 0 && esc.char.length === 1 && isCssWhitespaceCode(esc.char.charCodeAt(0))) {
            i = esc.next
            break
          }
          ident += esc.char
          i = esc.next
          continue
        }
        if (isCssIdentCode(ic)) {
          ident += css[i] ?? ''
          i += 1
          continue
        }
        break
      }
      const lower = (hasAt ? `@${ident}` : ident).toLowerCase()
      if (lower.length === 0) {
        if (!hasAt) i += 1
        continue
      }
      if (lower === '@import') {
        inImportPrelude = true
        continue
      }
      const afterIdent = skipCssSpaceAndComments(css, i)
      if (afterIdent < css.length && css.charCodeAt(afterIdent) === 0x28) {
        i = afterIdent + 1
        if (lower === 'url' || lower === 'src') {
          const argStart = skipCssSpaceAndComments(css, i)
          const argCode = argStart < css.length ? css.charCodeAt(argStart) : 0
          if (argCode === 0x22 || argCode === 0x27) {
            i = argStart
            parenStack.push(true)
            resourceFnDepth += 1
          } else {
            i = argStart
            let rawUrl = ''
            while (i < css.length && css.charCodeAt(i) !== 0x29) {
              const uc = css.charCodeAt(i)
              if (uc === 0x5c) {
                const esc = consumeCssEscape(css, i)
                rawUrl += esc.char
                i = esc.next
              } else if (uc === 0x2f && css.charCodeAt(i + 1) === 0x2a) {
                const close = css.indexOf('*/', i + 2)
                i = close === -1 ? css.length : close + 2
              } else {
                rawUrl += css[i] ?? ''
                i += 1
              }
            }
            if (i < css.length && css.charCodeAt(i) === 0x29) i += 1
            onCandidate(rawUrl.trim())
          }
          continue
        }
        if (lower === 'image-set' || lower === '-webkit-image-set') {
          parenStack.push(true)
          resourceFnDepth += 1
          continue
        }
        parenStack.push(false)
        continue
      }
      if (inImportPrelude && (lower === 'http' || lower === 'https') && css.slice(i, i + 3) === '://') {
        onCandidate(`${lower}://invalid`)
      }
      continue
    }
    i += 1
  }
}
