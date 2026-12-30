/**
 * Validation and sanitization of offline inline HTML fragments for `avenlo_explain_widget`.
 * @module @deepseek-ai/dsh-avenlo-explain/src/sanitize
 */

import {
  assertHtml5ScopeClosedAtEof,
  collectHtml5ForeignStyleContent,
  decodeHtmlEntities,
  decodeHtmlEntitiesSpec,
  extractRawStyleAndScriptFromHead,
  findHtml5HeadEnd,
  findHtml5RawTagEnd,
  findHtml5ScriptEnd,
  findHtml5StyleEnd,
  findHtmlCommentEnd,
  findTagClose,
  isAsciiAlphaCode,
  isHtmlAsciiWhitespaceCode,
  isHtmlRcdataOrRawtextTag,
  isInForeignContent,
  onHtml5CloseTagScope,
  onHtml5OpenTagScope,
  parseTagAttributesSlice,
  popForeignStack,
  scanCssResourceCandidates,
  stripCssCommentsOutsideStrings,
  stripNamespacePrefix,
  trySkipHtml5CommentOrBogus,
  walkHtml5Tag,
} from './html5-scanner.ts'
import type { Html5ScopeState } from './html5-scanner.ts'
import {
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_META_KIND,
  MAX_PREFERRED_HEIGHT,
  MIN_PREFERRED_HEIGHT,
} from './types.ts'
import type { ExplainWidgetInput, ExplainWidgetMeta } from './types.ts'

const MAX_TITLE_CHARS = 160
const MAX_SUMMARY_CHARS = 280

const DOC_WRAPPER_HINT_RE = /<(?:!doctype(?=[\t\n\f\r >]|$)|\/?(?:html|body|head|base|meta)(?=[\t\n\f\r />]|$))/iu
const NESTED_FRAME_OR_OBJECT_RE = /<\s*(?:iframe|frame|frameset|object|embed|applet)\b/iu
const NESTED_FRAME_ERROR = 'explain: 讲解微件禁止包含嵌套 iframe、object 或 embed 标签。'
const CSS_RESOURCE_HINT_RE = /url|@import|image-set|\bsrc\s*\(/iu
const HTTP_EQUIV_HINT_RE = /http-equiv/iu
const TAG_OPEN_START_STICKY_RE = /<([a-zA-Z][^\t\n\f\r />]*)/uy
const TAG_CLOSE_PREFIX_STICKY_RE = /<\/([a-zA-Z][^\t\n\f\r />]*)/uy
const WRAPPER_TAG_PREFIX_STICKY_RE = /<(\/?)([a-zA-Z][^\t\n\f\r />]*)/uy
const DOCTYPE_PREFIX_STICKY_RE = /<!doctype(?=[\t\n\f\r >]|$)/iuy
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
  'imagesrcset',
  'ping',
  'attributionsrc',
  'archive',
  'codebase',
  'manifest',
  'longdesc',
  'dynsrc',
  'lowsrc',
  'background',
])
const SPACE_SEPARATED_URL_ATTRS = new Set(['ping', 'attributionsrc', 'archive'])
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
const SAFE_DATA_MEDIA_RE =
  /^data:(?:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|tiff)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)(?:[;,]|$)/iu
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
const NESTED_FRAME_TAGS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet'])
const LEGACY_MXSS_RAWTEXT_TAGS = new Set(['xmp', 'noembed', 'noframes', 'plaintext'])
const LEGACY_MXSS_RAWTEXT_ERROR =
  'explain: 讲解微件禁止使用已废弃的 <xmp>、<noembed>、<noframes> 或 <plaintext> 原始文本标签。'
const FOREIGN_SCRIPT_BODY_TAG_RE = /<(?:\/?[a-z]|!\[cdata\[)/iu
const FOREIGN_SCRIPT_CHILD_ERROR =
  'explain: 离线沙箱禁止在 SVG/MathML <script> 内嵌套 HTML/SVG 标签或 CDATA 块。'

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

const OFFLINE_RESOURCE_ERROR =
  'explain: 讲解微件运行在严格离线沙箱中，禁止引用外部 http(s) 脚本、样式或媒体资源；请使用内联 SVG/Canvas/CSS/JS 或 data: URI。'
const DANGEROUS_URI_ERROR =
  'explain: 讲解微件禁止使用 javascript:、vbscript: 或危险 data: 协议链接（如 text/html、image/svg+xml、application/xhtml+xml）。'

function assertSafeCssResourceCandidate(source: string): void {
  const compact = normalizedUrlCandidate(source)
  if (compact.length === 0) return
  if (isExternalCompactUrl(compact)) throw new Error(OFFLINE_RESOURCE_ERROR)
  if (isDangerousCompactUriScheme(compact)) throw new Error(DANGEROUS_URI_ERROR)
}

function auditCssVariant(css: string): void {
  scanCssResourceCandidates(css, assertSafeCssResourceCandidate)
  if (css.includes('/*')) {
    scanCssResourceCandidates(stripCssCommentsOutsideStrings(css), assertSafeCssResourceCandidate)
  }
}

function rejectExternalCssResources(text: string): void {
  if (!text.includes('&') && !text.includes('\\') && !text.includes('/*') && !CSS_RESOURCE_HINT_RE.test(text)) {
    return
  }
  const cleanNulls = (value: string): string => value.replace(/\u0000/gu, '\uFFFD')
  const rawClean = cleanNulls(text)
  auditCssVariant(rawClean)
  if (text.includes('&')) {
    const seen = new Set<string>([rawClean])
    for (const decoded of [
      decodeHtmlEntitiesSpec(text, 'attribute'),
      decodeHtmlEntitiesSpec(text, 'data'),
      decodeHtmlEntities(text),
    ]) {
      const variant = cleanNulls(decoded)
      if (!seen.has(variant)) {
        seen.add(variant)
        auditCssVariant(variant)
      }
    }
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
  if (attrName === 'srcset' || attrName === 'imagesrcset') {
    for (const candidate of extractSrcsetUrls(rawValue)) {
      const compact = normalizedUrlCandidate(candidate)
      if (isExternalCompactUrl(compact)) throw new Error(OFFLINE_RESOURCE_ERROR)
      if (isDangerousCompactUriScheme(compact)) throw new Error(DANGEROUS_URI_ERROR)
    }
    return
  }
  if (SPACE_SEPARATED_URL_ATTRS.has(attrName)) {
    const tokens = [
      ...rawValue.split(/[\s,]+/u),
      ...decodeHtmlEntities(rawValue).split(/[\s,]+/u),
    ].filter(part => part.length > 0)
    for (const token of tokens) {
      const compactToken = normalizedUrlCandidate(token)
      if (isExternalCompactUrl(compactToken)) throw new Error(OFFLINE_RESOURCE_ERROR)
      if (isDangerousCompactUriScheme(compactToken)) throw new Error(DANGEROUS_URI_ERROR)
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

interface InlineHandlerViolation {
  readonly tag: string
  readonly attr: string
}

function recordInlineHandler(
  violations: InlineHandlerViolation[],
  seen: Set<string>,
  tag: string,
  attr: string,
): void {
  const key = `${tag.toLowerCase()}:${attr.toLowerCase()}`
  if (seen.has(key)) return
  seen.add(key)
  violations.push({ tag, attr })
}

function formatInlineHandlerError(violations: readonly InlineHandlerViolation[]): string {
  const preview = violations.slice(0, 8).map(v => `<${v.tag}> 的 ${v.attr}`).join('、')
  const suffix = violations.length > 8 ? ` 等 ${String(violations.length)} 处` : ''
  return `explain: 禁止使用内联事件处理器属性（${preview}${suffix}）；为避免按钮静默失效，请改用内联 <script> 配合 addEventListener 绑定交互，或通过 action:"update" 原地修补。`
}

function validateSvgMarkerOpenTag(
  html: string,
  attrStart: number,
  attrEnd: number,
  inlineHandlers: InlineHandlerViolation[],
  seenInlineHandlers: Set<string>,
): void {
  for (const attr of parseTagAttributesSlice(html, attrStart, attrEnd)) {
    const name = attr.name
    if (EVENT_HANDLER_ATTR_RE.test(name)) {
      recordInlineHandler(inlineHandlers, seenInlineHandlers, 'marker', name)
      continue
    }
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
    if (!isAsciiAlphaCode(html.charCodeAt(i))) return false
  }
  return true
}

function isDangerousMalformedAttrNameSlice(html: string, start: number): boolean {
  const first = html.charCodeAt(start)
  return first === 61 || first === 34 || first === 39 || first === 60
}

function stripDangerousTagAttributesIfChanged(
  html: string,
  tagLt: number,
  tagName: string,
  attrStart: number,
  attrEnd: number,
  hasClosingGt: boolean,
  inlineHandlers: InlineHandlerViolation[],
  seenInlineHandlers: Set<string>,
): string | undefined {
  const removed: Array<{ readonly sepStart: number; readonly rawEnd: number }> = []

  walkHtml5Tag(html, attrStart, attrEnd, (sepStart, nameStart, nameEnd, valStart, valEnd, rawEnd) => {
    if (isEventHandlerAttrSlice(html, nameStart, nameEnd)) {
      recordInlineHandler(inlineHandlers, seenInlineHandlers, tagName, html.slice(nameStart, nameEnd))
      return
    }
    if (isDangerousMalformedAttrNameSlice(html, nameStart)) {
      removed.push({ sepStart, rawEnd })
      return
    }

    const lowerName = html.slice(nameStart, nameEnd).toLowerCase()
    if (CSS_URL_BEARING_ATTRS.has(lowerName)) {
      rejectExternalCssResources(valEnd > valStart ? html.slice(valStart, valEnd) : '')
    }
    if (URL_BEARING_ATTRS.has(lowerName)) {
      assertSafeUrlAttrValue(lowerName, valEnd > valStart ? html.slice(valStart, valEnd) : '', tagName)
    }
  })

  if (removed.length === 0) return undefined
  let keptStart = tagLt
  let out = ''
  for (const { sepStart, rawEnd } of removed) {
    out += html.slice(keptStart, sepStart)
    const needsSeparator = rawEnd < attrEnd
      && !isHtmlAsciiWhitespaceCode(html.charCodeAt(rawEnd))
      && html.charCodeAt(rawEnd) !== 47
    if (needsSeparator && out.length > 0 && !isHtmlAsciiWhitespaceCode(out.charCodeAt(out.length - 1))) {
      out += ' '
    }
    keptStart = rawEnd
  }
  out += html.slice(keptStart, attrEnd)
  return hasClosingGt ? `${out}>` : out
}

function stripUnsafeAttributesOutsideRawBlocks(html: string): string {
  let cursor = 0
  let unchangedStart = 0
  let chunks: string[] | null = null
  let insideMarker = false
  const inlineHandlers: InlineHandlerViolation[] = []
  const seenInlineHandlers = new Set<string>()
  const scopeState: Html5ScopeState = { foreignStack: [], inSelect: false }
  const { foreignStack } = scopeState
  const n = html.length
  while (cursor < n) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) break

    if (html.startsWith('<!--', lt)) {
      const commentEnd = findHtmlCommentEnd(html, lt)
      if (commentEnd === -1) {
        chunks ??= []
        if (lt > unchangedStart) chunks.push(html.slice(unchangedStart, lt))
        unchangedStart = n
        break
      }
      cursor = commentEnd
      continue
    }

    const skippedComment = trySkipHtml5CommentOrBogus(html, lt, isInForeignContent(foreignStack) ? 1 : 0)
    if (skippedComment !== -1) {
      cursor = skippedComment
      continue
    }

    TAG_CLOSE_PREFIX_STICKY_RE.lastIndex = lt
    const closePrefixMatch = TAG_CLOSE_PREFIX_STICKY_RE.exec(html)
    if (closePrefixMatch !== null) {
      const gt = findTagClose(html, TAG_CLOSE_PREFIX_STICKY_RE.lastIndex)
      if (gt !== -1) {
        const closeTagName = closePrefixMatch[1]
        const lowerCloseTag = closeTagName === undefined ? '' : closeTagName.toLowerCase()
        const baseCloseTag = stripNamespacePrefix(lowerCloseTag)
        if (baseCloseTag === 'marker') {
          if (!insideMarker) {
            throw new Error(SVG_SECURITY_MARKER_ERROR)
          }
          insideMarker = false
        } else {
          onHtml5CloseTagScope(scopeState, lowerCloseTag, baseCloseTag)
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
    if (baseTag === 'link') {
      throw new Error(OFFLINE_RESOURCE_ERROR)
    }
    if (NESTED_FRAME_TAGS.has(baseTag)) {
      throw new Error(NESTED_FRAME_ERROR)
    }
    if (LEGACY_MXSS_RAWTEXT_TAGS.has(baseTag)) {
      throw new Error(LEGACY_MXSS_RAWTEXT_ERROR)
    }
    if (baseTag === 'foreignobject') {
      throw new Error(SVG_SECURITY_FOREIGN_OBJECT_ERROR)
    }
    if (SVG_DISALLOWED_SMIL_TAGS.has(baseTag)) {
      throw new Error(SVG_SECURITY_SMIL_ERROR)
    }

    const attrStart = TAG_OPEN_START_STICKY_RE.lastIndex
    const { gt, selfClosing: isSelfClosing } = walkHtml5Tag(html, attrStart, n)
    const hasClosingGt = gt !== -1
    const attrEnd = hasClosingGt ? gt : n
    const tagEnd = hasClosingGt ? gt + 1 : n

    if (baseTag === 'marker') {
      if (insideMarker || !hasClosingGt) {
        throw new Error(SVG_SECURITY_MARKER_ERROR)
      }
      validateSvgMarkerOpenTag(html, attrStart, attrEnd, inlineHandlers, seenInlineHandlers)
      if (!isSelfClosing) {
        insideMarker = true
      }
    } else if (insideMarker && !SVG_MARKER_ALLOWED_CHILD_TAGS.has(baseTag)) {
      throw new Error(SVG_SECURITY_MARKER_ERROR)
    }

    if (attrEnd > attrStart) {
      const cleanedOpen = stripDangerousTagAttributesIfChanged(
        html,
        lt,
        tagName,
        attrStart,
        attrEnd,
        hasClosingGt,
        inlineHandlers,
        seenInlineHandlers,
      )
      if (cleanedOpen !== undefined) {
        chunks ??= []
        if (lt > unchangedStart) chunks.push(html.slice(unchangedStart, lt))
        chunks.push(cleanedOpen)
        unchangedStart = tagEnd
      }
    }

    const lowerTag = tagName.toLowerCase()
    const { wasInForeign, nowInForeign } = onHtml5OpenTagScope(
      scopeState,
      html,
      lowerTag,
      baseTag,
      attrStart,
      attrEnd,
      hasClosingGt,
      isSelfClosing,
    )

    if (hasClosingGt && !wasInForeign && isHtmlRcdataOrRawtextTag(lowerTag)) {
      const closeSpan = findHtml5RawTagEnd(html, tagEnd, lowerTag)
      if (closeSpan !== null) popForeignStack(foreignStack, lowerTag)
      cursor = closeSpan !== null ? closeSpan.end : n
      continue
    }
    if (hasClosingGt && (lowerTag === 'script' || lowerTag === 'style' || (wasInForeign && baseTag === 'script'))) {
      if (wasInForeign && isSelfClosing) {
        cursor = tagEnd
        continue
      }
      if (lowerTag === 'style') {
        if (wasInForeign) {
          const topNs = foreignStack[foreignStack.length - 1]?.ns ?? 'svg'
          const foreignStyle = collectHtml5ForeignStyleContent(html, tagEnd, topNs)
          rejectExternalCssResources(foreignStyle.textContent)
          if (foreignStyle.rawSlice !== foreignStyle.textContent) {
            rejectExternalCssResources(foreignStyle.rawSlice)
          }
        } else {
          const closeSpan = findHtml5StyleEnd(html, tagEnd)
          rejectExternalCssResources(closeSpan !== null ? html.slice(tagEnd, closeSpan.start) : html.slice(tagEnd))
          if (!nowInForeign) {
            if (closeSpan !== null) popForeignStack(foreignStack, lowerTag)
            cursor = closeSpan !== null ? closeSpan.end : n
            continue
          }
        }
      } else if (!wasInForeign) {
        const closeSpan = findHtml5ScriptEnd(html, tagEnd)
        if (closeSpan !== null) popForeignStack(foreignStack, lowerTag)
        cursor = closeSpan !== null ? closeSpan.end : n
        continue
      } else {
        const closeSpan = findHtml5RawTagEnd(html, tagEnd, lowerTag)
        const closeStart = closeSpan !== null ? closeSpan.start : n
        if (FOREIGN_SCRIPT_BODY_TAG_RE.test(html.slice(tagEnd, closeStart))) {
          throw new Error(FOREIGN_SCRIPT_CHILD_ERROR)
        }
        cursor = closeSpan !== null ? closeSpan.end : n
        continue
      }
    }

    cursor = tagEnd
  }
  if (insideMarker) {
    throw new Error(SVG_SECURITY_MARKER_ERROR)
  }
  assertHtml5ScopeClosedAtEof(scopeState)
  if (inlineHandlers.length > 0) {
    throw new Error(formatInlineHandlerError(inlineHandlers))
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
  const scopeState: Html5ScopeState = { foreignStack: [], inSelect: false }
  const { foreignStack } = scopeState

  while (cursor < n) {
    const lt = source.indexOf('<', cursor)
    if (lt === -1) {
      chunks.push(cursor === 0 ? source : source.slice(cursor))
      break
    }
    if (lt > cursor) {
      chunks.push(source.slice(cursor, lt))
    }

    if (source.charCodeAt(lt + 1) === 33) {
      DOCTYPE_PREFIX_STICKY_RE.lastIndex = lt
      if (DOCTYPE_PREFIX_STICKY_RE.exec(source) !== null) {
        const gt = source.indexOf('>', DOCTYPE_PREFIX_STICKY_RE.lastIndex)
        if (gt !== -1) {
          cursor = gt + 1
          continue
        }
      }
      if (source.startsWith('<!--', lt)) {
        const commentEnd = findHtmlCommentEnd(source, lt)
        if (commentEnd === -1) {
          break
        }
        chunks.push(source.slice(lt, commentEnd))
        cursor = commentEnd
        continue
      }
    }

    const skippedComment = trySkipHtml5CommentOrBogus(source, lt, isInForeignContent(foreignStack) ? 1 : 0)
    if (skippedComment !== -1) {
      chunks.push(source.slice(lt, skippedComment))
      cursor = skippedComment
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
    const { gt, selfClosing } = walkHtml5Tag(source, afterName, n)

    let wasInForeign = isInForeignContent(foreignStack)
    if (gt !== -1) {
      if (isClose) {
        onHtml5CloseTagScope(scopeState, lowerTag, baseTag)
      } else {
        wasInForeign = onHtml5OpenTagScope(scopeState, source, lowerTag, baseTag, afterName, gt, true, selfClosing).wasInForeign
      }
    } else if (!isClose && !wasInForeign) {
      onHtml5OpenTagScope(scopeState, source, lowerTag, baseTag, afterName, n, false, selfClosing)
    }

    if (!isClose && gt !== -1 && !wasInForeign && isHtmlRcdataOrRawtextTag(lowerTag)) {
      const closeSpan = findHtml5RawTagEnd(source, gt + 1, lowerTag)
      if (closeSpan !== null) popForeignStack(foreignStack, lowerTag)
      const endIdx = closeSpan === null ? n : closeSpan.end
      chunks.push(source.slice(lt, endIdx))
      cursor = endIdx
      continue
    }

    if (!isClose && gt !== -1 && wasInForeign && !selfClosing && baseTag === 'script') {
      const closeSpan = findHtml5RawTagEnd(source, gt + 1, lowerTag)
      const closeStart = closeSpan === null ? n : closeSpan.start
      if (FOREIGN_SCRIPT_BODY_TAG_RE.test(source.slice(gt + 1, closeStart))) {
        throw new Error(FOREIGN_SCRIPT_CHILD_ERROR)
      }
      const endIdx = closeSpan === null ? n : closeSpan.end
      chunks.push(source.slice(lt, endIdx))
      cursor = endIdx
      continue
    }

    if (!isClose && !wasInForeign && (lowerTag === 'script' || lowerTag === 'style') && gt !== -1) {
      const closeSpan = lowerTag === 'script'
        ? findHtml5ScriptEnd(source, gt + 1)
        : findHtml5StyleEnd(source, gt + 1)
      if (closeSpan !== null) popForeignStack(foreignStack, lowerTag)
      const endIdx = closeSpan === null ? n : closeSpan.end
      chunks.push(source.slice(lt, endIdx))
      cursor = endIdx
      continue
    }

    if (gt !== -1 && (lowerTag === 'html' || lowerTag === 'body' || (!isClose && lowerTag === 'base'))) {
      cursor = gt + 1
      continue
    }

    if (!isClose && lowerTag === 'meta' && gt !== -1) {
      const attrSlice = source.slice(afterName, gt)
      if (HTTP_EQUIV_HINT_RE.test(attrSlice)) {
        const rawHttpEquiv = parseTagAttributesSlice(source, afterName, gt).find(attr => attr.name === 'http-equiv')?.value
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
      const closeSpan = findHtml5HeadEnd(source, gt + 1)
      if (closeSpan !== null) {
        const headInner = source.slice(gt + 1, closeSpan.start)
        extractRawStyleAndScriptFromHead(headInner, preservedHeadTags)
        cursor = closeSpan.end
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

  assertHtml5ScopeClosedAtEof(scopeState)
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
    throw new Error(
      `explain: 微件 HTML 体积（${String(rawByteLength)} 字节）超出上限（${String(safeMaxBytes)} 字节 / 128 KiB）。`,
    )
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

  const normalizedWidgetId = input.widgetId?.trim()

  return {
    kind: EXPLAIN_META_KIND,
    ...(normalizedWidgetId !== undefined && normalizedWidgetId.length > 0 ? { widgetId: normalizedWidgetId } : {}),
    title: normalizedTitle,
    ...(normalizedSummary !== undefined && normalizedSummary.length > 0 ? { summary: normalizedSummary } : {}),
    html,
    ...(preferredHeight === undefined ? {} : { preferredHeight }),
    sizeBytes,
  }
}
