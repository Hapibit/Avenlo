/**
 * W3C CSS Syntax Level 3 §4.3 single-pass lexical comment stripper and external-resource
 * (`@import`, `url()`, `src()`, `image-set()`) tokenizer for `@deepseek-ai/dsh-avenlo-explain`.
 * @module @deepseek-ai/dsh-avenlo-explain/src/css-scanner
 */

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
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

function skipCssWhitespace(css: string, start: number): number {
  let i = start
  while (i < css.length && isCssWhitespaceCode(css.charCodeAt(i))) i += 1
  return i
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

function retainCssWhitespaceDropComments(css: string, start: number, end: number): string {
  let kept = ''
  let i = start
  while (i < end) {
    if (css.charCodeAt(i) === 0x2f && css.charCodeAt(i + 1) === 0x2a) {
      const close = css.indexOf('*/', i + 2)
      i = close === -1 ? end : Math.min(end, close + 2)
      continue
    }
    kept += css[i] ?? ''
    i += 1
  }
  return kept
}

/**
 * Strip CSS block comments strictly outside single/double-quoted CSS string tokens
 * and W3C CSS Syntax Level 3 §4.3.6 unquoted `url(...)` / `src(...)` token interiors.
 */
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
    if (code === 0x5c || isCssIdentCode(code)) {
      const identStart = i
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
      if (i === identStart) {
        out += css[i] ?? ''
        i += 1
        continue
      }
      out += css.slice(identStart, i)
      const lower = ident.toLowerCase()
      if (lower === 'url' || lower === 'src') {
        const openParen = skipCssSpaceAndComments(css, i)
        if (openParen < css.length && css.charCodeAt(openParen) === 0x28) {
          out += `${retainCssWhitespaceDropComments(css, i, openParen)}(`
          i = openParen + 1
          const argStart = skipCssSpaceAndComments(css, i)
          out += retainCssWhitespaceDropComments(css, i, argStart)
          i = argStart
          const argCode = i < css.length ? css.charCodeAt(i) : 0
          if (argCode !== 0 && argCode !== 0x22 && argCode !== 0x27 && argCode !== 0x29) {
            const urlStart = i
            while (i < css.length && css.charCodeAt(i) !== 0x29) {
              if (css.charCodeAt(i) === 0x5c) {
                i = consumeCssEscape(css, i).next
              } else {
                i += 1
              }
            }
            if (i < css.length && css.charCodeAt(i) === 0x29) i += 1
            out += css.slice(urlStart, i)
          }
        }
      }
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
          const argStart = lower === 'url' ? skipCssWhitespace(css, i) : skipCssSpaceAndComments(css, i)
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
