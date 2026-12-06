import { renderTexToReact } from '@deepseek-ai/dsh-client-ui-primitives'
import { Fragment, type ReactNode } from 'react'

interface MathSegment {
  readonly kind: 'text' | 'inline' | 'display'
  readonly value: string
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
 * Render plain text interspersed with `$...$` or `$$...$$` TeX expressions via KaTeX.
 * Leaves non-math strings untouched and safely ignores escaped dollar signs.
 */
export function MathInlineText({ text }: { readonly text: string }): ReactNode {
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
          {renderTexToReact(segment.value, true)}
        </span>
      )
    }
    return (
      <span key={index} className="avenlo-math-inline">
        {renderTexToReact(segment.value, false)}
      </span>
    )
  })
}
