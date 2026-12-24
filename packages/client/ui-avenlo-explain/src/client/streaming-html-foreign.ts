/**
 * WHATWG HTML5 13.2.6.5 foreign-content (`<svg>` / `<math>`) and HTML integration-point
 * stack tracker for {@link prepareStreamingPreviewHtml} and {@link trimStreamingScripts}.
 *
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/streaming-html-foreign
 */

const MATHML_TEXT_INTEGRATION_TAGS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])

const SVG_HTML_INTEGRATION_TAGS = new Set(['foreignobject', 'desc', 'title'])

const MATHML_NAMESPACE_STAY_TAGS = new Set(['mglyph', 'malignmark'])

/** Tags that are only meaningful as MathML/SVG namespace bridges and enable serialize/reparse mXSS. */
export const FOREIGN_MXSS_STRIP_TAGS = new Set(['mglyph', 'malignmark', 'annotation-xml', 'mtext', 'desc'])

/** Standalone closing tags that are never valid without an emitted matching opener from the scanner. */
export const ORPHANED_STRIPPED_CLOSE_TAGS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'noscript',
  'mglyph',
  'malignmark',
  'annotation-xml',
  'mtext',
  'desc',
])

/** WHATWG HTML5 13.2.6.5 start tags that immediately break out of foreign content. */
const FOREIGN_HTML_BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt',
  'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li',
  'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span',
  'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
])

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param',
  'source', 'track', 'wbr',
])

export type ForeignFrameKind = 'svg' | 'math' | 'mathml-text-ip' | 'html-ip' | 'html-sub'

export interface ForeignStackEntry {
  readonly kind: ForeignFrameKind
  readonly tag: string
}

/** Whether the next start tag is processed in WHATWG foreign content rather than HTML mode. */
export function isInForeignContent(stack: readonly ForeignStackEntry[], nextStartTag?: string): boolean {
  const top = stack[stack.length - 1]
  if (top === undefined) return false
  if (top.kind === 'svg' || top.kind === 'math') return true
  if (top.kind === 'mathml-text-ip') {
    return nextStartTag !== undefined && MATHML_NAMESPACE_STAY_TAGS.has(nextStartTag)
  }
  return false
}

/** Update the foreign-content / integration-point stack after scanning a start tag. */
export function updateForeignStackOnStartTag(
  stack: ForeignStackEntry[],
  baseTag: string,
  selfClosing: boolean,
  breaksOutFont: boolean,
): void {
  if (baseTag === 'svg' || baseTag === 'math') {
    if (!selfClosing) stack.push({ kind: baseTag, tag: baseTag })
    return
  }
  const top = stack[stack.length - 1]
  if (top === undefined) return

  if (top.kind === 'svg' || top.kind === 'math') {
    if (FOREIGN_HTML_BREAKOUT_TAGS.has(baseTag) || (baseTag === 'font' && breaksOutFont)) {
      while (stack.length > 0) {
        const cur = stack[stack.length - 1]
        if (cur === undefined || cur.kind === 'mathml-text-ip' || cur.kind === 'html-ip' || cur.kind === 'html-sub') {
          break
        }
        stack.pop()
      }
      if (stack.length > 0 && !selfClosing && !HTML_VOID_TAGS.has(baseTag)) {
        stack.push({ kind: 'html-sub', tag: baseTag })
      }
      return
    }
    if (!selfClosing) {
      if (top.kind === 'math' && MATHML_TEXT_INTEGRATION_TAGS.has(baseTag)) {
        stack.push({ kind: 'mathml-text-ip', tag: baseTag })
      } else if (
        (top.kind === 'svg' && SVG_HTML_INTEGRATION_TAGS.has(baseTag))
        || (top.kind === 'math' && baseTag === 'annotation-xml')
      ) {
        stack.push({ kind: 'html-ip', tag: baseTag })
      }
    }
    return
  }

  if (top.kind === 'mathml-text-ip' && MATHML_NAMESPACE_STAY_TAGS.has(baseTag)) {
    if (!selfClosing) stack.push({ kind: 'math', tag: baseTag })
    return
  }

  if (!selfClosing && !HTML_VOID_TAGS.has(baseTag)) {
    stack.push({ kind: 'html-sub', tag: baseTag })
  }
}

/** Pop matching foreign-content or nested HTML frames on an end tag. Returns whether a frame matched. */
export function popForeignStackOnEndTag(stack: ForeignStackEntry[], baseClose: string): boolean {
  if (stack.length === 0) return false
  if (baseClose === 'svg' || baseClose === 'math') {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const entry = stack[i]
      if (entry !== undefined && entry.kind === baseClose && entry.tag === baseClose) {
        stack.length = i
        return true
      }
    }
    return false
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i]
    if (entry === undefined) break
    if (entry.tag === baseClose) {
      stack.length = i
      return true
    }
    if ((entry.kind === 'svg' || entry.kind === 'math') && entry.tag === entry.kind) {
      break
    }
  }
  return false
}

/** Return true if a `<style>` body under a foreign ancestor contains mXSS-capable delimiters or entities. */
export function hasUnsafeForeignStyleChar(text: string): boolean {
  return text.includes('<') || text.includes('>') || text.includes('&')
}
