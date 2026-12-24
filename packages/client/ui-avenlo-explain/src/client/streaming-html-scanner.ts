/**
 * Pure WHATWG HTML5 lexical scanner for `avenlo_explain_widget` live streaming previews.
 *
 * Properly tracks quoted attributes (including `>` and `<!--` inside quotes), RAWTEXT/RCDATA
 * blocks (`<style>`, `<textarea>`, `<title>`, `<xmp>`, `<noembed>`, `<noframes>`, `<noscript>`,
 * `<iframe>`), HTML5 comments (`<!-- ... -->`), and script data/escaped states so streaming previews:
 * 1. Fail-closed truncate any unclosed `<script>`, unclosed comment, or unclosed tag at EOF;
 * 2. Lexically strip inline `on*` event handler attributes, dangerous URI attributes, forbidden
 *    container/SMIL tags, and document wrapper tags (`<!DOCTYPE>`, `<html>`, `<head>`, `<meta>`,
 *    `<base>`, `<link>`, `<body>`) without truncating on `>` inside quoted attribute values.
 *
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/streaming-html-scanner
 */

import {
  FOREIGN_MXSS_STRIP_TAGS,
  hasUnsafeForeignStyleChar,
  isInForeignContent,
  ORPHANED_STRIPPED_CLOSE_TAGS,
  popForeignStackOnEndTag,
  updateForeignStackOnStartTag,
  type ForeignStackEntry,
} from './streaming-html-foreign.ts'

type Html5AttrVisitor = (
  sepStart: number,
  nameStart: number,
  nameEnd: number,
  valueStart: number,
  valueEnd: number,
  rawEnd: number,
) => void

const RAWTEXT_RCDATA_TAGS = new Set([
  'style',
  'textarea',
  'title',
  'xmp',
  'noembed',
  'noframes',
  'noscript',
  'iframe',
])

const STRIPPED_WRAPPER_TAGS = new Set(['html', 'head', 'body', 'base', 'meta', 'link'])

const FORBIDDEN_CONTAINER_TAGS = new Set([
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'foreignobject',
  'xmp',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
])

const DISALLOWED_SMIL_TAGS = new Set([
  'animate',
  'set',
  'animatetransform',
  'animatemotion',
  'animatecolor',
  'mpath',
])

const URL_BEARING_ATTRS = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'poster',
  'background',
  'data',
  'ping',
])

const EXTERNAL_SCRIPT_ATTRS = new Set(['src', 'href', 'xlink:href'])

const DOCTYPE_PREFIX_STICKY_RE = /<!doctype(?=[\t\n\f\r >]|$)/iuy
const TAG_OPEN_START_STICKY_RE = /<([a-zA-Z][^\t\n\f\r />]*)/uy
const TAG_CLOSE_START_STICKY_RE = /<\/([a-zA-Z][^\t\n\f\r />]*)/uy
const DANGEROUS_URI_SCHEME_RE = /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)(?:[;,]|$)/iu

function isHtmlAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isHtmlTagEndDelimiterCode(code: number): boolean {
  return isHtmlAsciiWhitespaceCode(code) || code === 47 || code === 62
}

function matchesAsciiWordIgnoreCase(text: string, index: number, lowerWord: string): boolean {
  if (index + lowerWord.length > text.length) return false
  for (let k = 0; k < lowerWord.length; k += 1) {
    if ((text.charCodeAt(index + k) | 32) !== lowerWord.charCodeAt(k)) return false
  }
  return true
}

function stripNamespacePrefix(rawTagName: string): string {
  const lower = rawTagName.toLowerCase()
  const colonIdx = lower.lastIndexOf(':')
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower
}

function hasFontBreakoutAttr(html: string, attrStart: number, attrEnd: number): boolean {
  let breakout = false
  walkHtml5Tag(html, attrStart, attrEnd, (_sepStart, nameStart, nameEnd) => {
    const lowerName = html.slice(nameStart, nameEnd).toLowerCase()
    if (lowerName === 'color' || lowerName === 'face' || lowerName === 'size') {
      breakout = true
    }
  })
  return breakout
}

/**
 * Match a foreign `<style>...</style>` block ONLY when its body contains zero `<`, `>`, or `&`
 * characters so neither HTML breakout nor entity-decoded serialize/reparse mXSS is possible.
 */
function findSafeForeignStyleEnd(
  html: string,
  fromIndex: number,
  lowerTag: string,
): { readonly start: number; readonly end: number } | null {
  const n = html.length
  const tagLen = lowerTag.length
  for (let i = fromIndex; i < n; i += 1) {
    const code = html.charCodeAt(i)
    if (code === 62 || code === 38) return null
    if (code !== 60) continue
    const afterName = i + 2 + tagLen
    if (
      afterName < n
      && html.charCodeAt(i + 1) === 47
      && matchesAsciiWordIgnoreCase(html, i + 2, lowerTag)
      && isHtmlTagEndDelimiterCode(html.charCodeAt(afterName))
    ) {
      const gt = findTagClose(html, afterName)
      return gt === -1 ? null : { start: i, end: gt + 1 }
    }
    return null
  }
  return null
}

function walkHtml5Tag(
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

function findTagClose(html: string, fromIndex: number): number {
  return walkHtml5Tag(html, fromIndex, html.length).gt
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

function findHtml5RawTagEnd(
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

function findHtml5ScriptEnd(
  html: string,
  fromIndex: number,
): { readonly start: number; readonly end: number } | null {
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

function isEventHandlerAttrSlice(html: string, start: number, end: number): boolean {
  if (end - start < 3) return false
  const c0 = html.charCodeAt(start)
  const c1 = html.charCodeAt(start + 1)
  if ((c0 !== 111 && c0 !== 79) || (c1 !== 110 && c1 !== 78)) return false
  for (let i = start + 2; i < end; i += 1) {
    if (!isAsciiAlphaCode(html.charCodeAt(i))) return false
  }
  return true
}

function isDangerousMalformedAttrNameSlice(html: string, start: number): boolean {
  const first = html.charCodeAt(start)
  return first === 61 || first === 34 || first === 39 || first === 60
}

const BASIC_HTML_ENTITY_RE = /&(?:#x([0-9a-f]+)|#([0-9]+)|(colon|tab|newline));?/giu

function decodeBasicHtmlEntities(rawValue: string): string {
  if (!rawValue.includes('&')) return rawValue
  return rawValue.replace(
    BASIC_HTML_ENTITY_RE,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named !== undefined) {
        const lower = named.toLowerCase()
        return lower === 'colon' ? ':' : lower === 'tab' ? '\t' : '\n'
      }
      const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
      return String.fromCodePoint(codePoint)
    },
  )
}

function isDangerousUrlValue(rawValue: string): boolean {
  const decoded = decodeBasicHtmlEntities(rawValue)
  const compact = decoded.replace(/[\u0000-\u0020]+/gu, '')
  return DANGEROUS_URI_SCHEME_RE.test(compact)
}

function isDangerousSrcsetValue(rawValue: string): boolean {
  const decoded = decodeBasicHtmlEntities(rawValue)
  for (const part of decoded.split(',')) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && isDangerousUrlValue(trimmed)) return true
  }
  return false
}

function isDangerousPingValue(rawValue: string): boolean {
  if (isDangerousUrlValue(rawValue)) return true
  const decoded = decodeBasicHtmlEntities(rawValue)
  for (const token of decoded.split(/[\t\n\f\r ]+/u)) {
    if (token.length > 0 && isDangerousUrlValue(token)) return true
  }
  return false
}

function cleanStreamingOpenTag(
  html: string,
  tagLt: number,
  attrStart: number,
  attrEnd: number,
): {
  readonly cleaned: string
  readonly hasExternalScriptAttr: boolean
  readonly breaksOutFont: boolean
} {
  const removed: Array<{ readonly sepStart: number; readonly rawEnd: number }> = []
  let hasExternalScriptAttr = false
  let breaksOutFont = false

  walkHtml5Tag(html, attrStart, attrEnd, (sepStart, nameStart, nameEnd, valStart, valEnd, rawEnd) => {
    const lowerName = html.slice(nameStart, nameEnd).toLowerCase()
    if (EXTERNAL_SCRIPT_ATTRS.has(lowerName)) hasExternalScriptAttr = true
    if (lowerName === 'color' || lowerName === 'face' || lowerName === 'size') breaksOutFont = true
    if (
      isEventHandlerAttrSlice(html, nameStart, nameEnd)
      || isDangerousMalformedAttrNameSlice(html, nameStart)
    ) {
      removed.push({ sepStart, rawEnd })
      return
    }
    if (lowerName === 'srcset') {
      const value = valEnd > valStart ? html.slice(valStart, valEnd) : ''
      if (isDangerousSrcsetValue(value)) {
        removed.push({ sepStart, rawEnd })
      }
      return
    }
    if (lowerName === 'ping') {
      const value = valEnd > valStart ? html.slice(valStart, valEnd) : ''
      if (isDangerousPingValue(value)) {
        removed.push({ sepStart, rawEnd })
      }
      return
    }
    if (URL_BEARING_ATTRS.has(lowerName)) {
      const value = valEnd > valStart ? html.slice(valStart, valEnd) : ''
      if (isDangerousUrlValue(value)) {
        removed.push({ sepStart, rawEnd })
      }
    }
  })

  if (removed.length === 0) {
    return { cleaned: html.slice(tagLt, attrEnd + 1), hasExternalScriptAttr, breaksOutFont }
  }

  let keptStart = tagLt
  let out = ''
  for (const { sepStart, rawEnd } of removed) {
    out += html.slice(keptStart, sepStart)
    const needsSpace = rawEnd < attrEnd
      && !isHtmlAsciiWhitespaceCode(html.charCodeAt(rawEnd))
      && html.charCodeAt(rawEnd) !== 47
    if (needsSpace && out.length > 0 && !isHtmlAsciiWhitespaceCode(out.charCodeAt(out.length - 1))) {
      out += ' '
    }
    keptStart = rawEnd
  }
  out += html.slice(keptStart, attrEnd)
  return { cleaned: `${out}>`, hasExternalScriptAttr, breaksOutFont }
}

/**
 * Lexically scan a streamed HTML prefix using WHATWG HTML5 tag, quoted-attribute, comment,
 * RAWTEXT/RCDATA, and script-data states.
 *
 * Fail-closed truncates at any unclosed `<script>`, unclosed HTML comment, or unclosed tag
 * at EOF so half-streamed scripts or tags can never execute via `innerHTML`, while preserving
 * completed HTML/CSS/SVG and every closed `<script>…</script>` block.
 * @param partialHtml - Streamed HTML prefix decoded so far.
 * @returns Preview-safe HTML prefix with incomplete trailing script/comment/tag withheld.
 */
export function trimStreamingScripts(partialHtml: string): string {
  const n = partialHtml.length
  const foreignStack: ForeignStackEntry[] = []
  let cursor = 0

  while (cursor < n) {
    const lt = partialHtml.indexOf('<', cursor)
    if (lt === -1) break
    if (lt + 1 >= n) return partialHtml.slice(0, lt)

    const next = partialHtml.charCodeAt(lt + 1)
    if (next === 33) {
      if (partialHtml.startsWith('<!--', lt)) {
        const commentEnd = findHtmlCommentEnd(partialHtml, lt)
        if (commentEnd === -1) return partialHtml.slice(0, lt)
        cursor = commentEnd
        continue
      }
      if (partialHtml.startsWith('<![CDATA[', lt)) {
        const cdataEnd = partialHtml.indexOf(']]>', lt + 9)
        if (cdataEnd === -1) return partialHtml.slice(0, lt)
        cursor = cdataEnd + 3
        continue
      }
      const declGt = partialHtml.indexOf('>', lt + 2)
      if (declGt === -1) return partialHtml.slice(0, lt)
      cursor = declGt + 1
      continue
    }

    if (next === 63) {
      const piGt = partialHtml.indexOf('>', lt + 2)
      if (piGt === -1) return partialHtml.slice(0, lt)
      cursor = piGt + 1
      continue
    }

    if (next === 47) {
      TAG_CLOSE_START_STICKY_RE.lastIndex = lt
      const closeMatch = TAG_CLOSE_START_STICKY_RE.exec(partialHtml)
      if (closeMatch !== null) {
        const gt = findTagClose(partialHtml, TAG_CLOSE_START_STICKY_RE.lastIndex)
        if (gt === -1) return partialHtml.slice(0, lt)
        popForeignStackOnEndTag(foreignStack, stripNamespacePrefix(closeMatch[1] ?? ''))
        cursor = gt + 1
        continue
      }
      const bogusGt = partialHtml.indexOf('>', lt + 2)
      if (bogusGt === -1) return partialHtml.slice(0, lt)
      cursor = bogusGt + 1
      continue
    }

    TAG_OPEN_START_STICKY_RE.lastIndex = lt
    const openMatch = TAG_OPEN_START_STICKY_RE.exec(partialHtml)
    if (openMatch === null) {
      cursor = lt + 1
      continue
    }

    const lowerTag = (openMatch[1] ?? '').toLowerCase()
    const baseTag = stripNamespacePrefix(lowerTag)
    const attrStart = TAG_OPEN_START_STICKY_RE.lastIndex
    const { gt, selfClosing } = walkHtml5Tag(partialHtml, attrStart, n)
    if (gt === -1) {
      return partialHtml.slice(0, lt)
    }

    const inForeign = isInForeignContent(foreignStack, baseTag)
    if (inForeign) {
      const breaksOutFont = baseTag === 'font' && hasFontBreakoutAttr(partialHtml, attrStart, gt)
      updateForeignStackOnStartTag(foreignStack, baseTag, selfClosing, breaksOutFont)
      cursor = gt + 1
      continue
    }

    if (baseTag === 'script') {
      const closeSpan = findHtml5ScriptEnd(partialHtml, gt + 1)
      if (closeSpan === null) return partialHtml.slice(0, lt)
      cursor = closeSpan.end
      continue
    }

    if (baseTag === 'plaintext') {
      return partialHtml.slice(0, lt)
    }

    if (RAWTEXT_RCDATA_TAGS.has(baseTag)) {
      const closeSpan = findHtml5RawTagEnd(partialHtml, gt + 1, lowerTag)
      if (closeSpan === null) return partialHtml.slice(0, lt)
      cursor = closeSpan.end
      continue
    }

    updateForeignStackOnStartTag(foreignStack, baseTag, selfClosing, false)
    cursor = gt + 1
  }

  return partialHtml
}

/**
 * Lexically sanitize a streamed HTML prefix for live sandboxed preview:
 * 1. Runs {@link trimStreamingScripts} to fail-closed truncate unclosed scripts/comments/tags;
 * 2. Tracks WHATWG `svg`/`math` foreign-content depth and HTML integration points so foreign
 *    `<style>`/`<textarea>`/`<title>`/`<script>` never swallow `</svg>`/`</math>` or create mXSS;
 * 3. Strips `<!DOCTYPE>`, `<html>`, `<head>`, `<meta>`, `<base>`, `<link>`, `<body>` wrappers,
 *    HTML comments, forbidden containers (`<iframe>`, `<foreignObject>`, `<object>`, `<embed>`,
 *    `<xmp>`, `<noscript>`, etc.), SMIL tags, MathML/SVG mXSS bridge tags, and external `<script>`;
 * 4. Strips all inline `on*` event handler attributes and dangerous URI attributes (`href`,
 *    `xlink:href`, `src`, `srcset`, `poster`, `background`, `data`, `ping`, `action`, `formaction`).
 * @param partialHtml - Raw streamed `html` prefix.
 * @returns Preview-ready inline HTML fragment.
 */
export function prepareStreamingPreviewHtml(partialHtml: string): string {
  const cleanZero = partialHtml.includes('\u0000') ? partialHtml.replace(/\u0000/gu, '') : partialHtml
  const safeHtml = trimStreamingScripts(cleanZero)
  const n = safeHtml.length
  const foreignStack: ForeignStackEntry[] = []
  const chunks: string[] = []
  let cursor = 0

  while (cursor < n) {
    const lt = safeHtml.indexOf('<', cursor)
    if (lt === -1) {
      chunks.push(cursor === 0 ? safeHtml : safeHtml.slice(cursor))
      break
    }
    if (lt > cursor) {
      chunks.push(safeHtml.slice(cursor, lt))
    }
    if (lt + 1 >= n) break

    const next = safeHtml.charCodeAt(lt + 1)
    if (next === 33) {
      if (safeHtml.startsWith('<!--', lt)) {
        const commentEnd = findHtmlCommentEnd(safeHtml, lt)
        if (commentEnd === -1) break
        cursor = commentEnd
        continue
      }
      if (safeHtml.startsWith('<![CDATA[', lt)) {
        const cdataEnd = safeHtml.indexOf(']]>', lt + 9)
        if (cdataEnd === -1) break
        cursor = cdataEnd + 3
        continue
      }
      DOCTYPE_PREFIX_STICKY_RE.lastIndex = lt
      if (DOCTYPE_PREFIX_STICKY_RE.exec(safeHtml) !== null) {
        const gt = safeHtml.indexOf('>', DOCTYPE_PREFIX_STICKY_RE.lastIndex)
        if (gt === -1) break
        cursor = gt + 1
        continue
      }
      const declGt = safeHtml.indexOf('>', lt + 2)
      if (declGt === -1) break
      cursor = declGt + 1
      continue
    }

    if (next === 63) {
      const piGt = safeHtml.indexOf('>', lt + 2)
      if (piGt === -1) break
      cursor = piGt + 1
      continue
    }

    if (next === 47) {
      TAG_CLOSE_START_STICKY_RE.lastIndex = lt
      const closeMatch = TAG_CLOSE_START_STICKY_RE.exec(safeHtml)
      if (closeMatch === null) {
        const bogusGt = safeHtml.indexOf('>', lt + 2)
        if (bogusGt === -1) break
        cursor = bogusGt + 1
        continue
      }
      const gt = findTagClose(safeHtml, TAG_CLOSE_START_STICKY_RE.lastIndex)
      if (gt === -1) break
      const lowerClose = (closeMatch[1] ?? '').toLowerCase()
      const baseClose = stripNamespacePrefix(lowerClose)
      const matchedForeign = popForeignStackOnEndTag(foreignStack, baseClose)
      const unmatchedForeignRoot = (baseClose === 'svg' || baseClose === 'math') && !matchedForeign
      if (
        !STRIPPED_WRAPPER_TAGS.has(baseClose)
        && !FORBIDDEN_CONTAINER_TAGS.has(baseClose)
        && !DISALLOWED_SMIL_TAGS.has(baseClose)
        && !ORPHANED_STRIPPED_CLOSE_TAGS.has(baseClose)
        && !unmatchedForeignRoot
      ) {
        chunks.push(safeHtml.slice(lt, gt + 1))
      }
      cursor = gt + 1
      continue
    }

    TAG_OPEN_START_STICKY_RE.lastIndex = lt
    const openMatch = TAG_OPEN_START_STICKY_RE.exec(safeHtml)
    if (openMatch === null) {
      chunks.push('<')
      cursor = lt + 1
      continue
    }

    const lowerTag = (openMatch[1] ?? '').toLowerCase()
    const baseTag = stripNamespacePrefix(lowerTag)
    const attrStart = TAG_OPEN_START_STICKY_RE.lastIndex
    const { gt, selfClosing } = walkHtml5Tag(safeHtml, attrStart, n)
    if (gt === -1) break

    const hasForeignAncestor = foreignStack.length > 0
    const inForeign = isInForeignContent(foreignStack, baseTag)

    if (STRIPPED_WRAPPER_TAGS.has(baseTag) || FOREIGN_MXSS_STRIP_TAGS.has(baseTag)) {
      cursor = gt + 1
      continue
    }

    if (FORBIDDEN_CONTAINER_TAGS.has(baseTag) || DISALLOWED_SMIL_TAGS.has(baseTag)) {
      if (baseTag === 'plaintext') {
        if (inForeign) {
          cursor = gt + 1
          continue
        }
        break
      }
      if (!selfClosing && (RAWTEXT_RCDATA_TAGS.has(baseTag) || baseTag === 'foreignobject' || baseTag === 'object')) {
        const closeSpan = findHtml5RawTagEnd(safeHtml, gt + 1, lowerTag)
        if (closeSpan === null) break
        cursor = closeSpan.end
        continue
      }
      cursor = gt + 1
      continue
    }

    if (baseTag === 'title') {
      if (inForeign) {
        cursor = gt + 1
        continue
      }
      const closeSpan = findHtml5RawTagEnd(safeHtml, gt + 1, lowerTag)
      if (closeSpan === null) break
      cursor = closeSpan.end
      continue
    }

    const { cleaned, hasExternalScriptAttr, breaksOutFont } = cleanStreamingOpenTag(safeHtml, lt, attrStart, gt)

    if (inForeign) {
      if (baseTag === 'script' || baseTag === 'textarea') {
        cursor = gt + 1
        continue
      }
      if (baseTag === 'style') {
        if (!selfClosing) {
          const safeStyle = findSafeForeignStyleEnd(safeHtml, gt + 1, lowerTag)
          if (safeStyle !== null) {
            chunks.push(cleaned, safeHtml.slice(gt + 1, safeStyle.end))
            cursor = safeStyle.end
            continue
          }
        }
        cursor = gt + 1
        continue
      }
      updateForeignStackOnStartTag(foreignStack, baseTag, selfClosing, breaksOutFont)
      chunks.push(cleaned)
      cursor = gt + 1
      continue
    }

    if (baseTag === 'script') {
      const closeSpan = findHtml5ScriptEnd(safeHtml, gt + 1)
      if (closeSpan === null) break
      if (!hasExternalScriptAttr && !hasForeignAncestor) {
        chunks.push(cleaned, safeHtml.slice(gt + 1, closeSpan.end))
      }
      cursor = closeSpan.end
      continue
    }

    if (RAWTEXT_RCDATA_TAGS.has(baseTag)) {
      const closeSpan = findHtml5RawTagEnd(safeHtml, gt + 1, lowerTag)
      if (closeSpan === null) break
      if (hasForeignAncestor) {
        if (baseTag === 'style' && !hasUnsafeForeignStyleChar(safeHtml.slice(gt + 1, closeSpan.start))) {
          chunks.push(cleaned, safeHtml.slice(gt + 1, closeSpan.end))
        }
      } else {
        chunks.push(cleaned, safeHtml.slice(gt + 1, closeSpan.end))
      }
      cursor = closeSpan.end
      continue
    }

    updateForeignStackOnStartTag(foreignStack, baseTag, selfClosing, false)
    chunks.push(cleaned)
    cursor = gt + 1
  }

  return chunks.join('')
}
