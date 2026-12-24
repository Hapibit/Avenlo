/**
 * Multi-language line-directive and string/comment/regex/template lexical scanner
 * for `@deepseek-ai/dsh-avenlo-practice/slots`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/slots-lexer
 */

export interface CodeCharAt {
  readonly ch: string
  readonly col: number
}

export interface LineSpan {
  readonly index: number
  readonly lineNumber: number
  readonly startOffset: number
  readonly endOffset: number
  readonly text: string
  readonly canCarryDirective: boolean
  readonly codeChars: readonly CodeCharAt[]
}

export type LexerMode =
  | 'normal'
  | 'block-comment'
  | 'html-comment'
  | 'single-quote'
  | 'double-quote'
  | 'template'
  | 'triple-single'
  | 'triple-double'

export type ParsedLineDirective =
  | { readonly type: 'avenlo'; readonly slotKind: 'human' | 'ai'; readonly edge: 'start' | 'end'; readonly id?: string }
  | { readonly type: 'todo-human' }

const LINE_COMMENT_AVENLO = /^\s*(?:\/\/|#|--)\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*$/u
const BLOCK_COMMENT_AVENLO = /^\s*\/\*+\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*\*+\/\s*$/u
const HTML_COMMENT_AVENLO = /^\s*<!--\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*-->\s*$/u

const LINE_COMMENT_TODO = /^\s*(?:\/\/|#|--)\s*(?:TODO|FIXME)\(\s*human\s*\)(?:\s*[:：-]?\s*(.*))?$/iu

function startsWithHumanTodoMarker(trimmedBody: string): boolean {
  const lower = trimmedBody.toLowerCase()
  const restStart = lower.startsWith('todo(') ? 5 : (lower.startsWith('fixme(') ? 6 : -1)
  if (restStart === -1) return false
  let i = restStart
  while (i < trimmedBody.length && /\s/u.test(trimmedBody[i] ?? '')) i += 1
  if (lower.slice(i, i + 5) !== 'human') return false
  i += 5
  while (i < trimmedBody.length && /\s/u.test(trimmedBody[i] ?? '')) i += 1
  return trimmedBody[i] === ')'
}

function matchesWrappedTodoHumanComment(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.startsWith('/*')) {
    let bodyStart = 2
    while (bodyStart < trimmed.length && trimmed[bodyStart] === '*') bodyStart += 1
    if (!trimmed.endsWith('*/') || trimmed.length - 2 < bodyStart) return false
    let bodyEnd = trimmed.length - 2
    while (bodyEnd > bodyStart && trimmed[bodyEnd - 1] === '*') bodyEnd -= 1
    const body = trimmed.slice(bodyStart, bodyEnd)
    return !body.includes('*/') && startsWithHumanTodoMarker(body.trim())
  }
  if (trimmed.startsWith('<!--')) {
    if (!trimmed.endsWith('-->') || trimmed.length < 7) return false
    const body = trimmed.slice(4, trimmed.length - 3)
    return !body.includes('-->') && startsWithHumanTodoMarker(body.trim())
  }
  return false
}

const REGEX_PRECEDING_KEYWORDS = /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|typeof|void|delete|in|of)$/u
const REGEX_PRECEDING_CHARS = new Set([
  '=', '(', '[', '{', ',', ':', ';', '!', '&', '|', '?', '+', '-', '~', '^', '%', '<', '>',
])

/** Parse an `AVENLO:(HUMAN|AI)-(START|END)` or `TODO(human)` directive from a single line. */
export function parseLineDirective(text: string): ParsedLineDirective | null {
  const avenloMatch =
    LINE_COMMENT_AVENLO.exec(text)
    ?? BLOCK_COMMENT_AVENLO.exec(text)
    ?? HTML_COMMENT_AVENLO.exec(text)
  if (avenloMatch !== null) {
    const slotKind = avenloMatch[1] === 'HUMAN' ? 'human' : 'ai'
    const edge = avenloMatch[2] === 'START' ? 'start' : 'end'
    const rawId = avenloMatch[3]?.trim()
    return {
      type: 'avenlo',
      slotKind,
      edge,
      ...(rawId !== undefined && rawId.length > 0 ? { id: rawId } : {}),
    }
  }
  if (LINE_COMMENT_TODO.test(text) || matchesWrappedTodoHumanComment(text)) {
    return { type: 'todo-human' }
  }
  return null
}

function firstNonWhitespaceIndex(line: string): number {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\f' && ch !== '\v') return i
  }
  return -1
}

function canStartRegexLiteral(line: string, slashIdx: number, firstNonWs: number): boolean {
  if (slashIdx === firstNonWs) return true
  const prefix = line.slice(0, slashIdx).trimEnd()
  if (prefix.length === 0) return true
  const lastChar = prefix[prefix.length - 1]
  if (lastChar !== undefined && REGEX_PRECEDING_CHARS.has(lastChar)) return true
  return REGEX_PRECEDING_KEYWORDS.test(prefix)
}

function tryFindRegexEnd(line: string, slashIdx: number): number | undefined {
  let inCharClass = false
  for (let k = slashIdx + 1; k < line.length; k += 1) {
    const ch = line[k]
    if (ch === '\\') {
      k += 1
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === ']') {
      inCharClass = false
      continue
    }
    if (ch === '/' && !inCharClass) {
      if (k === slashIdx + 1) return undefined
      let end = k
      while (end + 1 < line.length && /[dgimsuvy]/u.test(line[end + 1] ?? '')) {
        end += 1
      }
      return end
    }
  }
  return undefined
}

function isHashCommentAt(line: string, col: number, firstNonWs: number): boolean {
  if (col === firstNonWs) {
    if (line[col + 1] === '[') return false
    if (/^#[A-Za-z_$][A-Za-z0-9_$]*\s*[=(]/u.test(line.slice(col))) return false
    return true
  }
  const prev = line[col - 1] ?? ''
  const next = line[col + 1] ?? ''
  return /\s/u.test(prev) && (next === '' || /\s|#/u.test(next))
}

function isDoubleDashCommentAt(line: string, col: number, firstNonWs: number): boolean {
  if (col === firstNonWs) return true
  const prev = line[col - 1] ?? ''
  const next = line[col + 2] ?? ''
  return /\s/u.test(prev) && (next === '' || /\s|-/u.test(next))
}

const LEXER_CLOSERS: Readonly<
  Partial<Record<LexerMode, { readonly token: string; readonly backslash?: boolean; readonly singleContinue?: boolean }>>
> = {
  'block-comment': { token: '*/' },
  'html-comment': { token: '-->' },
  'triple-double': { token: '"""', backslash: true },
  'triple-single': { token: "'''", backslash: true },
  'double-quote': { token: '"', backslash: true },
  'single-quote': { token: "'", backslash: true, singleContinue: true },
}

const LEXER_OPENERS: ReadonlyArray<{ readonly token: string; readonly mode: LexerMode }> = [
  { token: '/*', mode: 'block-comment' },
  { token: '<!--', mode: 'html-comment' },
  { token: '"""', mode: 'triple-double' },
  { token: "'''", mode: 'triple-single' },
  { token: '`', mode: 'template' },
  { token: '"', mode: 'double-quote' },
]

function hasLeadingGoPackageDecl(content: string): boolean {
  const stripped = content.replace(/^(?:\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)+/u, '')
  return /^package\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:$|;|\/\/|\/\*|\r|\n)/u.test(stripped)
}

/** Return whether backticks should be lexed as Go raw string literals instead of JS template strings. */
export function usesGoRawBackticks(content: string, filePath?: string): boolean {
  const trimmedPath = filePath?.trim() ?? ''
  if (trimmedPath.length > 0) return /\.go$/iu.test(trimmedPath)
  return hasLeadingGoPackageDecl(content)
}

/** Return whether single-quote identifiers should be lexed as Rust lifetimes (`'a`, `'static`). */
export function usesRustLifetimes(filePath?: string): boolean {
  const trimmedPath = filePath?.trim() ?? ''
  return /\.rs$/iu.test(trimmedPath)
}

export function advanceLexerAcrossLine(
  line: string,
  state: { mode: LexerMode; readonly templateExprBraces: number[] },
  onCodeChar?: (ch: string, col: number) => void,
  rawBackticks = false,
  rustLifetimes = false,
): boolean {
  const firstNonWs = firstNonWhitespaceIndex(line)
  if (firstNonWs === -1) {
    if (state.mode === 'single-quote') state.mode = 'normal'
    return false
  }
  const canCarryDirective = state.mode === 'normal' && state.templateExprBraces.length === 0
  let continuedSingle = false

  for (let col = 0; col < line.length; col += 1) {
    const ch = line[col]
    const closer = LEXER_CLOSERS[state.mode]
    if (closer !== undefined) {
      if (closer.backslash && ch === '\\') {
        if (closer.singleContinue && col + 1 >= line.length) {
          continuedSingle = true
          break
        }
        if (state.mode === 'double-quote' && col + 1 >= line.length) break
        col += 1
        continue
      }
      if (line.startsWith(closer.token, col)) {
        state.mode = 'normal'
        onCodeChar?.(' ', col)
        col += closer.token.length - 1
      }
      continue
    }
    if (state.mode === 'template') {
      if (!rawBackticks && ch === '\\') { col += 1; continue }
      if (ch === '`') { state.mode = 'normal'; onCodeChar?.(' ', col); continue }
      if (!rawBackticks && ch === '$' && line[col + 1] === '{') {
        state.templateExprBraces.push(0)
        state.mode = 'normal'
        onCodeChar?.(' ', col)
        col += 1
      }
      continue
    }

    if (state.templateExprBraces.length > 0) {
      const topIdx = state.templateExprBraces.length - 1
      const currentDepth = state.templateExprBraces[topIdx] ?? 0
      if (ch === '{') { state.templateExprBraces[topIdx] = currentDepth + 1; onCodeChar?.('{', col); continue }
      if (ch === '}') {
        if (currentDepth === 0) {
          state.templateExprBraces.pop()
          state.mode = 'template'
          onCodeChar?.(' ', col)
        } else {
          state.templateExprBraces[topIdx] = currentDepth - 1
          onCodeChar?.('}', col)
        }
        continue
      }
    }

    if (ch === '/' && line[col + 1] === '/') break
    if (ch === '#' && isHashCommentAt(line, col, firstNonWs)) break
    if (ch === '-' && line[col + 1] === '-' && isDoubleDashCommentAt(line, col, firstNonWs)) break
    if (ch === '/' && canStartRegexLiteral(line, col, firstNonWs)) {
      const regexEnd = tryFindRegexEnd(line, col)
      if (regexEnd !== undefined) { onCodeChar?.(' ', col); col = regexEnd; continue }
    }
    const opener = LEXER_OPENERS.find(entry => line.startsWith(entry.token, col))
    if (opener !== undefined) {
      state.mode = opener.mode
      onCodeChar?.(' ', col)
      col += opener.token.length - 1
      continue
    }
    if (ch === '\'') {
      if (rustLifetimes) {
        const lifetimeMatch = /^'[A-Za-z_][A-Za-z0-9_]*(?!')/u.exec(line.slice(col))
        if (lifetimeMatch !== null) {
          if (onCodeChar !== undefined) {
            for (let offset = 0; offset < lifetimeMatch[0].length; offset += 1) {
              const ltChar = lifetimeMatch[0][offset]
              if (ltChar !== undefined) onCodeChar(ltChar, col + offset)
            }
          }
          col += lifetimeMatch[0].length - 1
          continue
        }
      }
      state.mode = 'single-quote'
      onCodeChar?.(' ', col)
      continue
    }
    if (ch !== undefined) onCodeChar?.(ch, col)
  }

  if (state.mode === 'single-quote' && !continuedSingle) state.mode = 'normal'
  return canCarryDirective
}

/** Lex `content` line-by-line into `LineSpan` entries carrying code character positions and directive eligibility. */
export function splitLineSpans(
  content: string,
  rawBackticks = usesGoRawBackticks(content),
  rustLifetimes = false,
): LineSpan[] {
  const spans: LineSpan[] = []
  const lexState: { mode: LexerMode; readonly templateExprBraces: number[] } = {
    mode: 'normal',
    templateExprBraces: [],
  }
  let lineStart = 0
  let lineIndex = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') {
      const text = content.slice(lineStart, i).replace(/\r$/u, '')
      const codeChars: CodeCharAt[] = []
      const canCarryDirective = advanceLexerAcrossLine(text, lexState, (ch, col) => {
        codeChars.push({ ch, col })
      }, rawBackticks, rustLifetimes)
      spans.push({
        index: lineIndex,
        lineNumber: lineIndex + 1,
        startOffset: lineStart,
        endOffset: i + 1,
        text,
        canCarryDirective,
        codeChars,
      })
      lineStart = i + 1
      lineIndex += 1
    }
  }
  if (lineStart <= content.length) {
    const tail = content.slice(lineStart).replace(/\r$/u, '')
    if (lineStart < content.length || spans.length === 0) {
      const codeChars: CodeCharAt[] = []
      const canCarryDirective = advanceLexerAcrossLine(tail, lexState, (ch, col) => {
        codeChars.push({ ch, col })
      }, rawBackticks, rustLifetimes)
      spans.push({
        index: lineIndex,
        lineNumber: lineIndex + 1,
        startOffset: lineStart,
        endOffset: content.length,
        text: tail,
        canCarryDirective,
        codeChars,
      })
    }
  }
  return spans
}
