/**
 * Collaboration slot parser and structural scaffold/anti-ghostwriting validator for
 * protected practice files (`AVENLO:HUMAN-START/END`, `AVENLO:AI-START/END`, and `TODO(human)`).
 *
 * @module @deepseek-ai/dsh-avenlo-practice/slots
 */

/** Maximum non-blank/non-comment logic lines allowed inside a scaffolded function or AI slot. */
export const MAX_SCAFFOLD_FUNCTION_LOGIC_LINES = 3

/** Maximum characters allowed per single logic line inside a scaffolded function or AI slot. */
export const MAX_SCAFFOLD_LINE_CHARS = 120

/** Maximum total lines allowed for an outer AI-authored Go function wrapping or scaffolding a slot. */
export const MAX_GO_OUTER_FUNCTION_LINES = 25

/** Parsed contiguous collaboration slot inside a source file. */
export interface FileSlotRegion {
  readonly kind: 'human' | 'ai'
  readonly id: string
  readonly startOffset: number
  readonly endOffset: number
  readonly startLine: number
  readonly endLine: number
  readonly rawSlice: string
}

/** Result of inspecting a source file for human/AI collaboration slots. */
export interface FileSlotInspection {
  readonly hasMarkers: boolean
  readonly humanSlots: readonly FileSlotRegion[]
  readonly aiSlots: readonly FileSlotRegion[]
  readonly malformed: readonly string[]
}

/** Structured verdict returned by {@link validateProtectedFileEdit}. */
export interface ProtectedEditValidation {
  readonly valid: boolean
  readonly reason?:
    | 'unmarked-protected-file'
    | 'malformed-slots'
    | 'human-slot-modified'
    | 'outside-ai-slot-modified'
    | 'missing-human-slot'
    | 'scaffold-too-dense'
    | 'scaffold-line-too-long'
    | 'scaffold-control-flow'
    | 'go-outer-function-too-long'
    | 'proxy-helper-forbidden'
  readonly detail?: string
  readonly slotIds: readonly string[]
}

interface LineSpan {
  readonly index: number
  readonly lineNumber: number
  readonly startOffset: number
  readonly endOffset: number
  readonly text: string
  readonly canCarryDirective: boolean
}

type LexerMode =
  | 'normal'
  | 'block-comment'
  | 'html-comment'
  | 'single-quote'
  | 'double-quote'
  | 'template'
  | 'triple-single'
  | 'triple-double'

type ParsedLineDirective =
  | { readonly type: 'avenlo'; readonly slotKind: 'human' | 'ai'; readonly edge: 'start' | 'end'; readonly id?: string }
  | { readonly type: 'todo-human' }

const LINE_COMMENT_AVENLO = /^\s*(?:\/\/|#|--)\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*$/u
const BLOCK_COMMENT_AVENLO = /^\s*\/\*+\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*\*+\/\s*$/u
const HTML_COMMENT_AVENLO = /^\s*<!--\s*AVENLO:(HUMAN|AI)-(START|END)(?:\s+([A-Za-z0-9_.:-]+))?\s*-->\s*$/u

const LINE_COMMENT_TODO = /^\s*(?:\/\/|#|--)\s*(?:TODO|FIXME)\(\s*human\s*\)(?:\s*[:：-]?\s*(.*))?$/iu
const BLOCK_COMMENT_TODO = /^\s*\/\*+\s*(?:TODO|FIXME)\(\s*human\s*\)(?:\s*[:：-]?\s*((?:(?!\*\/).)*?))?\s*\*+\/\s*$/iu
const HTML_COMMENT_TODO = /^\s*<!--\s*(?:TODO|FIXME)\(\s*human\s*\)(?:\s*[:：-]?\s*((?:(?!-->).)*?))?\s*-->\s*$/iu

const REGEX_PRECEDING_KEYWORDS = /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|typeof|void|delete|in|of)$/u
const REGEX_PRECEDING_CHARS = new Set([
  '=', '(', '[', '{', ',', ':', ';', '!', '&', '|', '?', '+', '-', '~', '^', '%', '<', '>',
])

function parseLineDirective(text: string): ParsedLineDirective | null {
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
  if (
    LINE_COMMENT_TODO.test(text)
    || BLOCK_COMMENT_TODO.test(text)
    || HTML_COMMENT_TODO.test(text)
  ) {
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

function advanceLexerAcrossLine(
  line: string,
  state: { mode: LexerMode; readonly templateExprBraces: number[] },
  onCodeChar?: (ch: string) => void,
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
    if (state.mode === 'block-comment') {
      if (ch === '*' && line[col + 1] === '/') {
        state.mode = 'normal'
        onCodeChar?.(' ')
        col += 1
      }
      continue
    }
    if (state.mode === 'html-comment') {
      if (line.startsWith('-->', col)) {
        state.mode = 'normal'
        onCodeChar?.(' ')
        col += 2
      }
      continue
    }
    if (state.mode === 'triple-double') {
      if (ch === '\\') {
        col += 1
        continue
      }
      if (line.startsWith('"""', col)) {
        state.mode = 'normal'
        onCodeChar?.(' ')
        col += 2
      }
      continue
    }
    if (state.mode === 'triple-single') {
      if (ch === '\\') {
        col += 1
        continue
      }
      if (line.startsWith("'''", col)) {
        state.mode = 'normal'
        onCodeChar?.(' ')
        col += 2
      }
      continue
    }
    if (state.mode === 'template') {
      if (ch === '\\') {
        col += 1
        continue
      }
      if (ch === '`') {
        state.mode = 'normal'
        onCodeChar?.(' ')
        continue
      }
      if (ch === '$' && line[col + 1] === '{') {
        state.templateExprBraces.push(0)
        state.mode = 'normal'
        onCodeChar?.(' ')
        col += 1
      }
      continue
    }
    if (state.mode === 'double-quote') {
      if (ch === '\\') {
        if (col + 1 >= line.length) break
        col += 1
        continue
      }
      if (ch === '"') {
        state.mode = 'normal'
        onCodeChar?.(' ')
      }
      continue
    }
    if (state.mode === 'single-quote') {
      if (ch === '\\') {
        if (col + 1 >= line.length) {
          continuedSingle = true
          break
        }
        col += 1
        continue
      }
      if (ch === '\'') {
        state.mode = 'normal'
        onCodeChar?.(' ')
      }
      continue
    }

    // state.mode === 'normal'
    if (state.templateExprBraces.length > 0) {
      const topIdx = state.templateExprBraces.length - 1
      const currentDepth = state.templateExprBraces[topIdx] ?? 0
      if (ch === '{') {
        state.templateExprBraces[topIdx] = currentDepth + 1
        onCodeChar?.('{')
        continue
      }
      if (ch === '}') {
        if (currentDepth === 0) {
          state.templateExprBraces.pop()
          state.mode = 'template'
          onCodeChar?.(' ')
        } else {
          state.templateExprBraces[topIdx] = currentDepth - 1
          onCodeChar?.('}')
        }
        continue
      }
    }

    if (ch === '/' && line[col + 1] === '/') break
    if (ch === '/' && line[col + 1] === '*') {
      state.mode = 'block-comment'
      onCodeChar?.(' ')
      col += 1
      continue
    }
    if (line.startsWith('<!--', col)) {
      state.mode = 'html-comment'
      onCodeChar?.(' ')
      col += 3
      continue
    }
    if (ch === '#' && isHashCommentAt(line, col, firstNonWs)) break
    if (ch === '-' && line[col + 1] === '-' && isDoubleDashCommentAt(line, col, firstNonWs)) break

    if (ch === '/' && canStartRegexLiteral(line, col, firstNonWs)) {
      const regexEnd = tryFindRegexEnd(line, col)
      if (regexEnd !== undefined) {
        onCodeChar?.(' ')
        col = regexEnd
        continue
      }
    }

    if (line.startsWith('"""', col)) {
      state.mode = 'triple-double'
      onCodeChar?.(' ')
      col += 2
      continue
    }
    if (line.startsWith("'''", col)) {
      state.mode = 'triple-single'
      onCodeChar?.(' ')
      col += 2
      continue
    }
    if (ch === '`') {
      state.mode = 'template'
      onCodeChar?.(' ')
      continue
    }
    if (ch === '"') {
      state.mode = 'double-quote'
      onCodeChar?.(' ')
      continue
    }
    if (ch === '\'') {
      const lifetimeMatch = /^'[A-Za-z_][A-Za-z0-9_]*(?!')/u.exec(line.slice(col))
      if (lifetimeMatch !== null) {
        if (onCodeChar !== undefined) {
          for (const ltChar of lifetimeMatch[0]) onCodeChar(ltChar)
        }
        col += lifetimeMatch[0].length - 1
        continue
      }
      state.mode = 'single-quote'
      onCodeChar?.(' ')
      continue
    }
    if (ch !== undefined) onCodeChar?.(ch)
  }

  if (state.mode === 'single-quote' && !continuedSingle) {
    state.mode = 'normal'
  }
  return canCarryDirective
}

function splitLineSpans(content: string): LineSpan[] {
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
      const canCarryDirective = advanceLexerAcrossLine(text, lexState)
      spans.push({
        index: lineIndex,
        lineNumber: lineIndex + 1,
        startOffset: lineStart,
        endOffset: i + 1,
        text,
        canCarryDirective,
      })
      lineStart = i + 1
      lineIndex += 1
    }
  }
  if (lineStart <= content.length) {
    const tail = content.slice(lineStart).replace(/\r$/u, '')
    if (lineStart < content.length || spans.length === 0) {
      const canCarryDirective = advanceLexerAcrossLine(tail, lexState)
      spans.push({
        index: lineIndex,
        lineNumber: lineIndex + 1,
        startOffset: lineStart,
        endOffset: content.length,
        text: tail,
        canCarryDirective,
      })
    }
  }
  return spans
}

function stripSingleLineStringsAndComments(line: string): string {
  let out = ''
  let quote: '\'' | '"' | '`' | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ''
    if (quote !== null) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && line[i + 1] === '/') break
    if (ch === '/' && line[i + 1] === '*') {
      const closeIdx = line.indexOf('*/', i + 2)
      if (closeIdx === -1) break
      i = closeIdx + 1
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

function lineIndent(text: string): number {
  let count = 0
  for (const ch of text) {
    if (ch === ' ') count += 1
    else if (ch === '\t') count += 2
    else break
  }
  return count
}

function findTodoRegionEndLine(
  spans: readonly LineSpan[],
  todoIndex: number,
  multiStatementTodo: boolean,
): number {
  const markerSpan = spans[todoIndex]
  if (markerSpan === undefined) return todoIndex
  const baseIndent = lineIndent(markerSpan.text)
  let braceBalance = 0
  let lastIndex = todoIndex

  for (let i = todoIndex; i < spans.length; i += 1) {
    const span = spans[i]
    if (span === undefined) break
    const trimmed = span.text.trim()
    if (i > todoIndex && span.canCarryDirective) {
      const directive = parseLineDirective(span.text)
      if (
        directive !== null
        && (directive.type === 'todo-human' || directive.edge === 'start')
      ) {
        return lastIndex
      }
    }
    if (i > todoIndex && braceBalance === 0 && trimmed === '') {
      if (lastIndex > todoIndex) return lastIndex
      continue
    }
    if (
      i > todoIndex
      && braceBalance === 0
      && lineIndent(span.text) < baseIndent
      && trimmed.length > 0
      && !trimmed.startsWith('}')
    ) {
      return lastIndex
    }
    const codeOnly = i === todoIndex ? '' : stripSingleLineStringsAndComments(span.text)
    for (const ch of codeOnly) {
      if (ch === '{') {
        braceBalance += 1
      } else if (ch === '}') {
        if (braceBalance === 0) {
          return i === todoIndex ? todoIndex : i - 1
        }
        braceBalance -= 1
        if (braceBalance === 0) {
          return i
        }
      }
    }
    if (!multiStatementTodo && i > todoIndex && braceBalance > 0) {
      return todoIndex
    }
    lastIndex = i
    if (braceBalance === 0 && trimmed.length > 0 && !trimmed.startsWith('//') && !trimmed.startsWith('#') && !trimmed.startsWith('--')) {
      const next = spans[i + 1]
      const stopsAtNext = next === undefined
        || next.text.trim() === ''
        || (multiStatementTodo
          ? (baseIndent > 0 ? lineIndent(next.text) < baseIndent : lineIndent(next.text) <= 0)
          : lineIndent(next.text) <= baseIndent)
      if (stopsAtNext && !trimmed.endsWith('{') && !trimmed.endsWith(':')) {
        return i
      }
    }
  }
  return lastIndex
}

function lineCoveredByExplicitHumanSlot(lineNumber: number, explicitHuman: readonly FileSlotRegion[]): boolean {
  return explicitHuman.some(slot => lineNumber >= slot.startLine && lineNumber <= slot.endLine)
}

/**
 * Inspect a workspace source file for explicit `AVENLO:HUMAN-*`, `AVENLO:AI-*`,
 * and `TODO(human)` / `FIXME(human)` collaboration markers, ignoring forged markers
 * placed inside string literals, template literals, or multiline block comments.
 * @param content - UTF-8 source text of the file.
 * @param options - Optional parsing flags (`multiStatementTodo` expands same-indent existing user implementations).
 * @returns Parsed slot regions and any malformed marker diagnostics.
 */
export function inspectFileSlots(
  content: string,
  options: { readonly multiStatementTodo?: boolean } = {},
): FileSlotInspection {
  const spans = splitLineSpans(content)
  const humanSlots: FileSlotRegion[] = []
  const aiSlots: FileSlotRegion[] = []
  const malformed: string[] = []
  let active: { kind: 'human' | 'ai'; id: string; startLine: number; startOffset: number } | undefined
  let autoId = 0

  for (const span of spans) {
    if (!span.canCarryDirective) continue
    const directive = parseLineDirective(span.text)
    if (directive === null || directive.type !== 'avenlo') continue

    if (directive.slotKind === 'human') {
      if (directive.edge === 'start') {
        if (active !== undefined) {
          malformed.push(`Nested AVENLO:${active.kind.toUpperCase()} / HUMAN-START at line ${String(span.lineNumber)}`)
          continue
        }
        autoId += 1
        active = {
          kind: 'human',
          id: directive.id ?? `human-${String(autoId)}`,
          startLine: span.lineNumber,
          startOffset: span.startOffset,
        }
        continue
      }

      const endId = directive.id
      if (active === undefined || active.kind !== 'human') {
        malformed.push(`Unexpected AVENLO:HUMAN-END at line ${String(span.lineNumber)}`)
        continue
      }
      if (endId !== undefined && endId !== active.id && !active.id.startsWith('human-')) {
        malformed.push(`Mismatched AVENLO:HUMAN-END id "${endId}" for "${active.id}" at line ${String(span.lineNumber)}`)
        active = undefined
        continue
      }
      humanSlots.push({
        kind: 'human',
        id: active.id,
        startOffset: active.startOffset,
        endOffset: span.endOffset,
        startLine: active.startLine,
        endLine: span.lineNumber,
        rawSlice: content.slice(active.startOffset, span.endOffset),
      })
      active = undefined
      continue
    }

    if (directive.edge === 'start') {
      if (active !== undefined) {
        malformed.push(`Nested AVENLO:AI-START inside "${active.id}" at line ${String(span.lineNumber)}`)
        continue
      }
      autoId += 1
      active = {
        kind: 'ai',
        id: directive.id ?? `ai-${String(autoId)}`,
        startLine: span.lineNumber,
        startOffset: span.startOffset,
      }
      continue
    }

    const endId = directive.id
    if (active === undefined || active.kind !== 'ai') {
      malformed.push(`Unexpected AVENLO:AI-END at line ${String(span.lineNumber)}`)
      continue
    }
    if (endId !== undefined && endId !== active.id && !active.id.startsWith('ai-')) {
      malformed.push(`Mismatched AVENLO:AI-END id "${endId}" for "${active.id}" at line ${String(span.lineNumber)}`)
      active = undefined
      continue
    }
    aiSlots.push({
      kind: 'ai',
      id: active.id,
      startOffset: active.startOffset,
      endOffset: span.endOffset,
      startLine: active.startLine,
      endLine: span.lineNumber,
      rawSlice: content.slice(active.startOffset, span.endOffset),
    })
    active = undefined
  }

  if (active !== undefined) {
    malformed.push(`Unclosed AVENLO:${active.kind.toUpperCase()}-START "${active.id}" at line ${String(active.startLine)}`)
  }

  const todoSpans = [...humanSlots]
  let todoIndex = 0
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span === undefined || !span.canCarryDirective) continue
    const directive = parseLineDirective(span.text)
    if (directive === null || directive.type !== 'todo-human') continue
    if (lineCoveredByExplicitHumanSlot(span.lineNumber, humanSlots)) continue
    todoIndex += 1
    const endIdx = findTodoRegionEndLine(spans, i, options.multiStatementTodo === true)
    const endSpan = spans[endIdx] ?? span
    todoSpans.push({
      kind: 'human',
      id: `todo-human-${String(todoIndex)}`,
      startOffset: span.startOffset,
      endOffset: endSpan.endOffset,
      startLine: span.lineNumber,
      endLine: endSpan.lineNumber,
      rawSlice: content.slice(span.startOffset, endSpan.endOffset),
    })
    i = Math.max(i, endIdx)
  }

  todoSpans.sort((a, b) => a.startOffset - b.startOffset)
  return {
    hasMarkers: todoSpans.length > 0 || aiSlots.length > 0,
    humanSlots: todoSpans,
    aiSlots,
    malformed,
  }
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/gu, '\n')
}

function replaceRangesWithTokens(content: string, ranges: readonly FileSlotRegion[], prefix: string): string {
  if (ranges.length === 0) return content
  const sorted = [...ranges].sort((a, b) => a.startOffset - b.startOffset)
  let out = ''
  let cursor = 0
  for (const region of sorted) {
    if (region.startOffset < cursor) continue
    out += content.slice(cursor, region.startOffset)
    out += `<<${prefix}:${region.id}>>`
    cursor = region.endOffset
  }
  out += content.slice(cursor)
  return out
}

function extractAiSlotInner(rawSlice: string): string {
  const lines = rawSlice.split(/\r?\n/u)
  if (lines.length <= 2) return ''
  return lines.slice(1, -1).join('\n')
}

function isCommentOrMarkerLine(trimmed: string): boolean {
  if (trimmed === '') return true
  return (
    trimmed.startsWith('//')
    || trimmed.startsWith('#')
    || trimmed.startsWith('--')
    || trimmed.startsWith('/*')
    || trimmed.startsWith('*')
    || trimmed.startsWith('<!--')
  )
}

function isPurePunctuationOrCloser(trimmed: string): boolean {
  return /^[{}()[\];,]+$/u.test(trimmed)
}

const STRUCTURAL_DECLARATION_RE = new RegExp(
  '^(?:import|package|from\\s+|use\\s+|using\\s+|'
    + '(?:export\\s+(?:default\\s+)?)?(?:declare\\s+|abstract\\s+)?(?:type|interface|class|enum|struct|trait|impl|mod|namespace)\\b)',
  'u',
)

function isStructuralDeclarationLine(trimmed: string): boolean {
  return STRUCTURAL_DECLARATION_RE.test(trimmed)
}

function isStubThrowOrPass(trimmed: string): boolean {
  return (
    /^throw\s+new\s+Error\([^)]*TODO\(human\)/iu.test(trimmed)
    || /^panic\([^)]*TODO\(human\)/iu.test(trimmed)
    || /^raise\s+NotImplementedError/u.test(trimmed)
    || /^todo!\(/u.test(trimmed)
    || /^pass\b/u.test(trimmed)
    || /^return\s+(?:undefined\s+as\s+never|null|undefined|0|false|""|''|\[\]|\{\});?$/u.test(trimmed)
  )
}

function hasControlFlowKeyword(sanitized: string): boolean {
  if (/\b(?:if|else|for|while|switch|case|match|try|catch)\b/u.test(sanitized)) return true
  if (/\?\s*[^:?]+\?\s*[^:]+:/u.test(sanitized)) return true
  return false
}

interface FunctionBlockSummary {
  readonly name: string
  readonly startLine: number
  readonly endLine: number
  readonly totalLines: number
  readonly bodyLines: readonly string[]
  readonly containsHumanToken: boolean
  readonly isGoFunc: boolean
}

const TS_OR_GO_FN_HEADER = new RegExp(
  '^\\s*(?:export\\s+(?:default\\s+)?)?(?:pub\\s+)?(?:async\\s+)?(?:'
    + 'function\\s+([A-Za-z0-9_$]+)'
    + '|func\\s+(?:\\([^)]*\\)\\s*)?([A-Za-z0-9_]+)'
    + '|fn\\s+([A-Za-z0-9_]+)'
    + '|(?:const|let)\\s+([A-Za-z0-9_$]+)\\s*=\\s*(?:async\\s+)?\\([^)]*\\)'
    + ')',
  'u',
)
const METHOD_HEADER_PATTERN = new RegExp(
  '^\\s*(?:(?:export|public|private|protected|static|readonly|override|async|'
    + 'abstract|final|virtual|suspend|inline)\\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?:<[^>\\n]*>\\s*)?\\(',
  'u',
)
const NON_FUNCTION_START_KEYWORDS =
  /^(?:if|else|for|while|switch|catch|try|do|finally|return|throw|await|yield|new|typeof|delete|void|import|from|case|default)\b/u
const PY_FN_HEADER = /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/u
const MAX_SIGNATURE_LOOKAHEAD_LINES = 8

function findBraceSignatureOpen(
  spans: readonly LineSpan[],
  startIdx: number,
): { readonly headerEndIdx: number; readonly openBraceOffset: number } | undefined {
  let parenDepth = 0
  let angleDepth = 0
  const maxIdx = Math.min(spans.length - 1, startIdx + MAX_SIGNATURE_LOOKAHEAD_LINES)
  for (let idx = startIdx; idx <= maxIdx; idx += 1) {
    const line = spans[idx]?.text ?? ''
    const trimmed = line.trim()
    if (idx > startIdx && isCommentOrMarkerLine(trimmed)) continue
    let inSingle = false
    let inDouble = false
    let escaped = false
    for (let chIdx = 0; chIdx < line.length; chIdx += 1) {
      const ch = line[chIdx]
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (!inDouble && ch === '\'') {
        inSingle = !inSingle
        continue
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble
        continue
      }
      if (inSingle || inDouble) continue
      if (ch === '/' && line[chIdx + 1] === '/') break
      if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (ch === '<' && parenDepth === 0) angleDepth += 1
      else if (ch === '>' && parenDepth === 0 && line[chIdx - 1] !== '=') angleDepth = Math.max(0, angleDepth - 1)
      else if (ch === ';' && parenDepth === 0 && angleDepth === 0) return undefined
      else if (ch === '{' && parenDepth === 0) {
        return { headerEndIdx: idx, openBraceOffset: chIdx }
      }
    }
  }
  return undefined
}

function findPythonSignatureColon(spans: readonly LineSpan[], startIdx: number): number | undefined {
  let parenDepth = 0
  const maxIdx = Math.min(spans.length - 1, startIdx + MAX_SIGNATURE_LOOKAHEAD_LINES)
  for (let idx = startIdx; idx <= maxIdx; idx += 1) {
    const line = spans[idx]?.text ?? ''
    const stripped = line.replace(/#.*$/u, '').trimEnd()
    for (const ch of stripped) {
      if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    }
    if (parenDepth === 0 && stripped.endsWith(':')) return idx
    if (idx > startIdx && PY_FN_HEADER.test(line)) return undefined
  }
  return undefined
}

function extractFunctionBlocks(text: string): FunctionBlockSummary[] {
  const spans = splitLineSpans(text)
  const blocks: FunctionBlockSummary[] = []
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span === undefined) continue
    const trimmed = span.text.trim()
    if (!span.canCarryDirective && trimmed !== '') continue
    if (isCommentOrMarkerLine(trimmed) || isStructuralDeclarationLine(trimmed)) continue

    const tsOrGo = TS_OR_GO_FN_HEADER.exec(span.text)
    const methodMatch = tsOrGo === null && !NON_FUNCTION_START_KEYWORDS.test(trimmed)
      ? METHOD_HEADER_PATTERN.exec(span.text)
      : null
    const methodName = methodMatch?.[1]
    const isValidMethod = methodName !== undefined && !NON_FUNCTION_START_KEYWORDS.test(methodName)
      && !/^(?:const|let|var)\b/u.test(trimmed)

    if (tsOrGo !== null || isValidMethod) {
      const open = findBraceSignatureOpen(spans, i)
      if (open !== undefined) {
        const name = tsOrGo?.[1] ?? tsOrGo?.[2] ?? tsOrGo?.[3] ?? tsOrGo?.[4] ?? methodName ?? 'anonymous'
        const isGoFunc = /^\s*func\b/u.test(span.text)
        let depth = 0
        let started = false
        let endIdx = open.headerEndIdx
        let singleLineInner: string | undefined
        for (let j = open.headerEndIdx; j < spans.length; j += 1) {
          const cur = spans[j]
          if (cur === undefined) break
          const startCol = j === open.headerEndIdx ? open.openBraceOffset : 0
          for (let col = startCol; col < cur.text.length; col += 1) {
            const ch = cur.text[col]
            if (ch === '{') {
              depth += 1
              started = true
            } else if (ch === '}') {
              depth -= 1
              if (started && depth <= 0 && j === open.headerEndIdx) {
                singleLineInner = cur.text.slice(open.openBraceOffset + 1, col)
              }
            }
          }
          endIdx = j
          if (started && depth <= 0) break
        }
        const bodyLines = singleLineInner !== undefined
          ? [singleLineInner]
          : spans.slice(open.headerEndIdx + 1, endIdx).map(item => item.text)
        const joined = spans.slice(i, endIdx + 1).map(item => item.text).join('\n')
        blocks.push({
          name,
          startLine: span.lineNumber,
          endLine: spans[endIdx]?.lineNumber ?? span.lineNumber,
          totalLines: endIdx - i + 1,
          bodyLines,
          containsHumanToken: joined.includes('<<HUMAN:'),
          isGoFunc,
        })
        i = endIdx
        continue
      }
    }

    const py = PY_FN_HEADER.exec(span.text)
    if (py !== null) {
      const headerEndIdx = findPythonSignatureColon(spans, i)
      if (headerEndIdx !== undefined) {
        const baseIndent = lineIndent(span.text)
        let endIdx = headerEndIdx
        for (let j = headerEndIdx + 1; j < spans.length; j += 1) {
          const cur = spans[j]
          if (cur === undefined) break
          const curTrimmed = cur.text.trim()
          if (curTrimmed.length > 0 && !curTrimmed.startsWith('#') && lineIndent(cur.text) <= baseIndent) {
            break
          }
          endIdx = j
        }
        const bodyLines = spans.slice(headerEndIdx + 1, endIdx + 1).map(item => item.text)
        const joined = spans.slice(i, endIdx + 1).map(item => item.text).join('\n')
        blocks.push({
          name: py[1] ?? 'anonymous',
          startLine: span.lineNumber,
          endLine: spans[endIdx]?.lineNumber ?? span.lineNumber,
          totalLines: endIdx - i + 1,
          bodyLines,
          containsHumanToken: joined.includes('<<HUMAN:'),
          isGoFunc: false,
        })
        i = endIdx
      }
    }
  }
  return blocks
}

interface CollectedLogicLine {
  readonly raw: string
  readonly sanitized: string
}

function collectLogicLines(lines: readonly string[]): CollectedLogicLine[] {
  const logic: CollectedLogicLine[] = []
  const lexState: { mode: LexerMode; readonly templateExprBraces: number[] } = {
    mode: 'normal',
    templateExprBraces: [],
  }
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    let code = ''
    advanceLexerAcrossLine(rawLine, lexState, (ch) => { code += ch })
    const sanitized = code.trim()
    if (trimmed === '' || sanitized === '' || isPurePunctuationOrCloser(sanitized)) continue
    if (trimmed.startsWith('<<HUMAN:') && trimmed.endsWith('>>')) continue
    logic.push({ raw: trimmed, sanitized })
  }
  return logic
}

function checkAiScaffoldSegment(
  segmentText: string,
  filePath: string,
  slotIds: readonly string[],
  checkTopLevelStatements: boolean,
): ProtectedEditValidation {
  const isGo = /\.go$/iu.test(filePath)
  const rawLines = segmentText.split(/\r?\n/u)
  for (const raw of rawLines) {
    const trimmed = raw.trim()
    if (isCommentOrMarkerLine(trimmed) || isPurePunctuationOrCloser(trimmed)) continue
    if (trimmed.includes('<<HUMAN:')) continue
    if (trimmed.length > MAX_SCAFFOLD_LINE_CHARS) {
      return {
        valid: false,
        reason: 'scaffold-line-too-long',
        detail: `AI scaffold/slot line exceeds ${String(MAX_SCAFFOLD_LINE_CHARS)} characters (${String(trimmed.length)}).`,
        slotIds,
      }
    }
  }

  const blocks = extractFunctionBlocks(segmentText)
  for (const block of blocks) {
    if ((isGo || block.isGoFunc) && block.totalLines > MAX_GO_OUTER_FUNCTION_LINES) {
      return {
        valid: false,
        reason: 'go-outer-function-too-long',
        detail: `Go outer function "${block.name}" has ${String(block.totalLines)} lines (limit ${String(MAX_GO_OUTER_FUNCTION_LINES)}).`,
        slotIds,
      }
    }

    const logic = collectLogicLines(block.bodyLines)
    for (const line of logic) {
      if (hasControlFlowKeyword(line.sanitized)) {
        return {
          valid: false,
          reason: block.containsHumanToken ? 'scaffold-control-flow' : 'proxy-helper-forbidden',
          detail: block.containsHumanToken
            ? `AI scaffold in "${block.name}" must not add control-flow logic.`
            : `Helper function "${block.name}" outside human slots must not implement control-flow logic.`,
          slotIds,
        }
      }
    }

    const nonStubLogic = logic.filter(line => !isStubThrowOrPass(line.raw))
    if (logic.length > MAX_SCAFFOLD_FUNCTION_LOGIC_LINES && nonStubLogic.length > 0) {
      return {
        valid: false,
        reason: block.containsHumanToken ? 'scaffold-too-dense' : 'proxy-helper-forbidden',
        detail: `Function "${block.name}" has ${String(logic.length)} AI logic lines (limit ${String(MAX_SCAFFOLD_FUNCTION_LOGIC_LINES)}).`,
        slotIds,
      }
    }
  }

  const coveredLines = new Set<number>()
  for (const block of blocks) {
    for (let ln = block.startLine; ln <= block.endLine; ln += 1) {
      coveredLines.add(ln)
    }
  }
  const uncoveredLines = rawLines.filter((_, idx) => !coveredLines.has(idx + 1))
  const uncoveredLogic = collectLogicLines(uncoveredLines)
    .filter(line => !isStructuralDeclarationLine(line.raw))
    .filter(line => !/^(?:export\s+)?(?:async\s+)?function\b|^(?:export\s+)?(?:async\s+)?def\b|^func\b/u.test(line.sanitized))
    .filter(line => !isStubThrowOrPass(line.raw))
  for (const line of uncoveredLogic) {
    if (hasControlFlowKeyword(line.sanitized)) {
      return {
        valid: false,
        reason: 'scaffold-control-flow',
        detail: checkTopLevelStatements
          ? 'AI slot must not contain control-flow logic.'
          : 'AI scaffold must not contain top-level control-flow logic.',
        slotIds,
      }
    }
  }
  if (uncoveredLogic.length > MAX_SCAFFOLD_FUNCTION_LOGIC_LINES) {
    return {
      valid: false,
      reason: 'scaffold-too-dense',
      detail: `${checkTopLevelStatements ? 'AI slot' : 'Top-level AI scaffold'} exceeds `
        + `${String(MAX_SCAFFOLD_FUNCTION_LOGIC_LINES)} logic lines (${String(uncoveredLogic.length)}).`,
      slotIds,
    }
  }

  return { valid: true, slotIds }
}

/**
 * Validate whether an AI write/edit on a protected file complies with 4-D collaborative
 * human-slot preservation, AI-slot boundary containment, and scaffold density rules.
 * @param oldContent - Existing file text on disk, or `undefined` when creating a new protected file.
 * @param newContent - Proposed candidate UTF-8 text of the protected file.
 * @param options - Context options including whether creating scaffolds is permitted and target file path.
 * @returns Validation verdict and machine-readable reason when blocked.
 */
export function validateProtectedFileEdit(
  oldContent: string | undefined,
  newContent: string,
  options: { readonly allowScaffold: boolean; readonly filePath: string },
): ProtectedEditValidation {
  const multiTodo = oldContent !== undefined
  const nextSlots = inspectFileSlots(newContent, { multiStatementTodo: multiTodo })
  const slotIds = nextSlots.humanSlots.map(slot => slot.id)

  if (nextSlots.malformed.length > 0) {
    const firstMalformed = nextSlots.malformed[0]
    return {
      valid: false,
      reason: 'malformed-slots',
      ...(firstMalformed === undefined ? {} : { detail: firstMalformed }),
      slotIds,
    }
  }

  if (oldContent === undefined) {
    if (!options.allowScaffold) {
      return {
        valid: false,
        reason: 'unmarked-protected-file',
        detail: 'Protected file creation requires collaboration scaffold permission.',
        slotIds,
      }
    }
    if (nextSlots.humanSlots.length === 0) {
      return {
        valid: false,
        reason: 'missing-human-slot',
        detail: 'New protected file scaffold must declare at least one TODO(human) or AVENLO:HUMAN-START slot.',
        slotIds,
      }
    }
    const aiOnlySkeleton = replaceRangesWithTokens(newContent, nextSlots.humanSlots, 'HUMAN')
    return checkAiScaffoldSegment(aiOnlySkeleton, options.filePath, slotIds, false)
  }

  const prevSlots = inspectFileSlots(oldContent, { multiStatementTodo: true })
  const prevSlotIds = prevSlots.humanSlots.map(slot => slot.id)
  if (!prevSlots.hasMarkers || prevSlots.malformed.length > 0) {
    return {
      valid: false,
      reason: prevSlots.malformed.length > 0 ? 'malformed-slots' : 'unmarked-protected-file',
      detail: prevSlots.malformed[0] ?? 'Existing protected file has no collaboration slot markers (fail-closed).',
      slotIds: prevSlotIds,
    }
  }

  if (nextSlots.humanSlots.length !== prevSlots.humanSlots.length) {
    return {
      valid: false,
      reason: 'human-slot-modified',
      detail: 'Human collaboration slot count changed; human slots cannot be deleted, added over, or re-tagged.',
      slotIds: prevSlotIds,
    }
  }

  for (let i = 0; i < prevSlots.humanSlots.length; i += 1) {
    const before = prevSlots.humanSlots[i]
    const after = nextSlots.humanSlots[i]
    if (
      before === undefined
      || after === undefined
      || before.id !== after.id
      || normalizeLineEndings(before.rawSlice) !== normalizeLineEndings(after.rawSlice)
    ) {
      return {
        valid: false,
        reason: 'human-slot-modified',
        detail: `Human slot "${before?.id ?? 'unknown'}" must remain byte-for-byte identical.`,
        slotIds: prevSlotIds,
      }
    }
  }

  const prevOutsideAi = replaceRangesWithTokens(oldContent, prevSlots.aiSlots, 'AI')
  const nextOutsideAi = replaceRangesWithTokens(newContent, nextSlots.aiSlots, 'AI')
  if (normalizeLineEndings(prevOutsideAi) !== normalizeLineEndings(nextOutsideAi)) {
    return {
      valid: false,
      reason: 'outside-ai-slot-modified',
      detail: 'AI edits to an existing protected file are only allowed inside AVENLO:AI-START..END slots.',
      slotIds: prevSlotIds,
    }
  }

  const prevAiById = new Map(prevSlots.aiSlots.map(slot => [slot.id, extractAiSlotInner(slot.rawSlice)]))
  for (const nextAi of nextSlots.aiSlots) {
    const nextInner = extractAiSlotInner(nextAi.rawSlice)
    if (prevAiById.get(nextAi.id) === nextInner) continue
    const check = checkAiScaffoldSegment(nextInner, options.filePath, prevSlotIds, true)
    if (!check.valid) return check
  }

  return { valid: true, slotIds: prevSlotIds }
}
