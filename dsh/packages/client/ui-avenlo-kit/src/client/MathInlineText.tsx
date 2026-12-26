/**
 * Inline and display TeX segment splitter and React renderer backed by lazy {@link TexMath}.
 * Reuses the KaTeX stylesheet shipped by `@deepseek-ai/dsh-client-ui-primitives` (no `katex.min.css` import).
 * @module @deepseek-ai/dsh-client-ui-avenlo-kit/client/MathInlineText
 */

import { Fragment, type ReactNode } from 'react'
import { TexMath } from './katex.tsx'

/** One parsed text or TeX segment produced by {@link splitMathSegments}. */
export interface MathSegment {
  /** Segment kind: plain text, inline `$...$`, or display `$$...$$`. */
  readonly kind: 'text' | 'inline' | 'display'
  /** Raw text content or trimmed TeX body. */
  readonly value: string
}

/** Props for {@link MathInlineText}. */
export interface MathInlineTextProps {
  /** Plain text optionally interspersed with `$...$` or `$$...$$` TeX expressions. */
  readonly text: string
}

function findUnescapedDollar(input: string, start: number, doubleDollar: boolean): number {
  let index = start
  while (index < input.length) {
    if (input[index] === '\\') {
      index += 2
      continue
    }
    if (input[index] === '$') {
      if (doubleDollar) {
        if (input[index + 1] === '$') return index
      } else {
        return index
      }
    }
    index += 1
  }
  return -1
}

/**
 * Split plain text containing `$...$` inline math and `$$...$$` display math into ordered segments.
 * Preserves escaped dollar signs (`\$`) and ignores currency-like sequences such as `$5 $10`.
 * @param input - Source string to split.
 * @returns Ordered array of plain text, inline TeX, and display TeX segments.
 */
export function splitMathSegments(input: string): readonly MathSegment[] {
  if (!input.includes('$')) {
    return [{ kind: 'text', value: input }]
  }
  const out: MathSegment[] = []
  let cursor = 0
  let plainStart = 0

  while (cursor < input.length) {
    if (input[cursor] === '\\' && input[cursor + 1] === '$') {
      cursor += 2
      continue
    }
    if (input[cursor] !== '$') {
      cursor += 1
      continue
    }

    if (input[cursor + 1] === '$') {
      const closeIdx = findUnescapedDollar(input, cursor + 2, true)
      if (closeIdx > cursor + 2) {
        const body = input.slice(cursor + 2, closeIdx).trim()
        if (body.length > 0) {
          if (cursor > plainStart) out.push({ kind: 'text', value: input.slice(plainStart, cursor) })
          out.push({ kind: 'display', value: body })
          cursor = closeIdx + 2
          plainStart = cursor
          continue
        }
      }
      cursor += 2
      continue
    }

    const nextChar = input[cursor + 1]
    if (nextChar === undefined || /\s/u.test(nextChar)) {
      cursor += 1
      continue
    }
    const closeIdx = findUnescapedDollar(input, cursor + 1, false)
    if (closeIdx > cursor + 1) {
      const prevChar = input[closeIdx - 1]
      const afterChar = input[closeIdx + 1]
      const looksLikeCurrency = afterChar !== undefined && /\d/u.test(afterChar)
      if (prevChar !== undefined && !/\s/u.test(prevChar) && !looksLikeCurrency) {
        const body = input.slice(cursor + 1, closeIdx).trim()
        if (body.length > 0) {
          if (cursor > plainStart) out.push({ kind: 'text', value: input.slice(plainStart, cursor) })
          out.push({ kind: 'inline', value: body })
          cursor = closeIdx + 1
          plainStart = cursor
          continue
        }
      }
    }
    cursor += 1
  }

  if (plainStart < input.length) {
    out.push({ kind: 'text', value: input.slice(plainStart) })
  }
  return out
}

/**
 * Render plain text interspersed with `$...$` or `$$...$$` TeX expressions via lazy {@link TexMath}.
 * Leaves non-math strings untouched and safely ignores escaped dollar signs.
 * @param props - Component props containing the source text.
 * @returns Plain text or fragment sequence with inline/display {@link TexMath} spans.
 */
export function MathInlineText({ text }: MathInlineTextProps): ReactNode {
  if (!text.includes('$')) return text
  const segments = splitMathSegments(text)
  if (segments.length === 1 && segments[0]?.kind === 'text') {
    return text
  }
  return segments.map((segment, index) => {
    if (segment.kind === 'text') {
      return <Fragment key={index}>{segment.value}</Fragment>
    }
    if (segment.kind === 'display') {
      return (
        <span key={index} className="avenlo-math-block" style={{ display: 'block', margin: '4px 0', overflowX: 'auto' }}>
          <TexMath value={segment.value} displayMode />
        </span>
      )
    }
    return (
      <span key={index} className="avenlo-math-inline">
        <TexMath value={segment.value} displayMode={false} />
      </span>
    )
  })
}
