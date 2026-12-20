/**
 * Linear-time Thompson NFA glob compiler and brace/globstar helpers for patterns whose
 * brace expansion exceeds the finite-branch ceiling in `glob-engine.ts`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/glob-nfa
 */

/** Parsed top-level `{a,b,...}` brace group slice. */
export interface BraceGroupMatch {
  readonly closeIndex: number
  readonly parts: readonly string[]
}

/** Find a balanced top-level `{a,b}` brace group starting at `openIndex`. */
export function findMatchingBraceGroup(pattern: string, openIndex: number): BraceGroupMatch | null {
  if (pattern.charAt(openIndex) !== '{') return null
  const parts: string[] = []
  let partStart = openIndex + 1
  let depth = 1
  let hasTopLevelComma = false
  for (let i = openIndex + 1; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i)
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        if (!hasTopLevelComma) return null
        parts.push(pattern.slice(partStart, i))
        return { closeIndex: i, parts }
      }
    } else if (ch === ',' && depth === 1) {
      hasTopLevelComma = true
      parts.push(pattern.slice(partStart, i))
      partStart = i + 1
    }
  }
  return null
}

/** Collapse adjacent redundant `**` segments and runs of three or more `*`. */
export function collapseRedundantGlobStars(normalized: string): string {
  let prev = ''
  let collapsed = normalized
  while (collapsed !== prev) {
    prev = collapsed
    collapsed = collapsed
      .replace(/(?:^|\/)\*\*(?:\/\*\*)+(?=\/|$)/gu, match => (match.startsWith('/') ? '/**' : '**'))
      .replace(/(^|\/)\*\*\/((?:\*\/)+)\*\*(?=\/|$)/gu, '$1$2**')
  }
  if (collapsed.includes('***')) {
    collapsed = collapsed.replace(/\*{3,}/gu, '**')
  }
  return collapsed
}

type NfaEdgeKind =
  | { readonly kind: 'lit'; readonly code: number }
  | { readonly kind: 'not-slash' }
  | { readonly kind: 'any' }

interface NfaTransition {
  readonly edge: NfaEdgeKind
  readonly to: number
}

interface NfaState {
  readonly eps: number[]
  readonly trans: NfaTransition[]
}

/** Compiled linear-time Thompson NFA for workspace-relative glob matching. */
export interface CompiledGlobNfa {
  readonly states: readonly NfaState[]
  readonly start: number
  readonly accept: number
}

type NfaSlashMode = 'start' | 'mid' | 'slash'

interface NfaCursor {
  readonly state: number
  readonly mode: NfaSlashMode
}

class GlobNfaBuilder {
  readonly states: NfaState[] = []

  addState(): number {
    const id = this.states.length
    this.states.push({ eps: [], trans: [] })
    return id
  }

  addEps(from: number, to: number): void {
    if (from !== to) this.states[from]?.eps.push(to)
  }

  addEdge(from: number, edge: NfaEdgeKind, to: number): void {
    this.states[from]?.trans.push({ edge, to })
  }
}

function mergeNfaCursors(builder: GlobNfaBuilder, cursors: readonly NfaCursor[]): NfaCursor[] {
  const buckets: Record<NfaSlashMode, number[]> = { start: [], mid: [], slash: [] }
  for (const cur of cursors) {
    if (!buckets[cur.mode].includes(cur.state)) buckets[cur.mode].push(cur.state)
  }
  const merged: NfaCursor[] = []
  for (const mode of ['start', 'mid', 'slash'] as const) {
    const list = buckets[mode]
    if (list.length === 1 && list[0] !== undefined) {
      merged.push({ state: list[0], mode })
    } else if (list.length > 1) {
      const hub = builder.addState()
      for (const state of list) builder.addEps(state, hub)
      merged.push({ state: hub, mode })
    }
  }
  return merged
}

function flushNfaCursorsForContent(builder: GlobNfaBuilder, cursors: readonly NfaCursor[]): number {
  const entry = builder.addState()
  for (const cur of cursors) {
    if (cur.mode === 'slash') {
      const afterSlash = builder.addState()
      builder.addEdge(cur.state, { kind: 'lit', code: 47 }, afterSlash)
      builder.addEps(afterSlash, entry)
    } else {
      builder.addEps(cur.state, entry)
    }
  }
  return entry
}

function compileNfaSequence(
  builder: GlobNfaBuilder,
  text: string,
  from: number,
  to: number,
  inputCursors: readonly NfaCursor[],
  followedBySlash: boolean,
): NfaCursor[] {
  let cursors = mergeNfaCursors(builder, inputCursors)
  let i = from
  while (i < to) {
    const ch = text.charAt(i)
    if (ch === '/') {
      cursors = mergeNfaCursors(
        builder,
        cursors.map(cur => (cur.mode === 'mid' ? { state: cur.state, mode: 'slash' } : cur)),
      )
      i += 1
      continue
    }
    if (ch === '*') {
      if (i + 1 < to && text.charAt(i + 1) === '*') {
        const nextIdx = i + 2
        const nextIsSlash = nextIdx < to && text.charAt(nextIdx) === '/'
        const nextIsEndWithSlash = nextIdx === to && followedBySlash
        const hasSlashBefore = cursors.some(cur => cur.mode === 'start' || cur.mode === 'slash')
        const hasMidBefore = cursors.some(cur => cur.mode === 'mid')

        if ((nextIsSlash || nextIsEndWithSlash) && hasSlashBefore) {
          const next: NfaCursor[] = []
          const slashEntries: number[] = []
          for (const cur of cursors) {
            if (cur.mode === 'start') {
              slashEntries.push(cur.state)
            } else if (cur.mode === 'slash') {
              const s = builder.addState()
              builder.addEdge(cur.state, { kind: 'lit', code: 47 }, s)
              slashEntries.push(s)
            }
          }
          if (slashEntries.length > 0) {
            const loopStart = builder.addState()
            for (const s of slashEntries) builder.addEps(s, loopStart)
            const inSeg = builder.addState()
            builder.addEdge(loopStart, { kind: 'not-slash' }, inSeg)
            builder.addEdge(inSeg, { kind: 'not-slash' }, inSeg)
            builder.addEdge(inSeg, { kind: 'lit', code: 47 }, loopStart)
            next.push({ state: loopStart, mode: 'start' })
          }
          if (hasMidBefore) {
            const midEntry = builder.addState()
            for (const cur of cursors) {
              if (cur.mode === 'mid') builder.addEps(cur.state, midEntry)
            }
            builder.addEdge(midEntry, { kind: 'any' }, midEntry)
            next.push({ state: midEntry, mode: nextIsSlash ? 'slash' : 'mid' })
          }
          cursors = mergeNfaCursors(builder, next)
          i = nextIsSlash ? nextIdx + 1 : nextIdx
          continue
        }

        const next: NfaCursor[] = []
        const anyEntries: number[] = []
        for (const cur of cursors) {
          if (cur.mode === 'slash') {
            next.push(cur)
            const s = builder.addState()
            builder.addEdge(cur.state, { kind: 'lit', code: 47 }, s)
            anyEntries.push(s)
          } else {
            anyEntries.push(cur.state)
          }
        }
        if (anyEntries.length > 0) {
          const anyLoop = builder.addState()
          for (const s of anyEntries) builder.addEps(s, anyLoop)
          builder.addEdge(anyLoop, { kind: 'any' }, anyLoop)
          next.push({ state: anyLoop, mode: 'mid' })
        }
        cursors = mergeNfaCursors(builder, next)
        i = nextIdx
        continue
      }
      const entry = flushNfaCursorsForContent(builder, cursors)
      const starLoop = builder.addState()
      builder.addEps(entry, starLoop)
      builder.addEdge(starLoop, { kind: 'not-slash' }, starLoop)
      cursors = [{ state: starLoop, mode: 'mid' }]
      i += 1
      continue
    }
    if (ch === '?') {
      const entry = flushNfaCursorsForContent(builder, cursors)
      const out = builder.addState()
      builder.addEdge(entry, { kind: 'not-slash' }, out)
      cursors = [{ state: out, mode: 'mid' }]
      i += 1
      continue
    }
    if (ch === '{') {
      const group = findMatchingBraceGroup(text, i)
      if (group !== null && group.closeIndex < to) {
        const afterIsSlash = group.closeIndex + 1 < to
          ? text.charAt(group.closeIndex + 1) === '/'
          : followedBySlash
        const branchExits: NfaCursor[] = []
        for (const part of group.parts) {
          const collapsedPart = collapseRedundantGlobStars(part)
          for (const ex of compileNfaSequence(builder, collapsedPart, 0, collapsedPart.length, cursors, afterIsSlash)) {
            branchExits.push(ex)
          }
        }
        cursors = mergeNfaCursors(builder, branchExits)
        i = group.closeIndex + 1
        continue
      }
    }
    const entry = flushNfaCursorsForContent(builder, cursors)
    const out = builder.addState()
    builder.addEdge(entry, { kind: 'lit', code: text.charCodeAt(i) }, out)
    cursors = [{ state: out, mode: 'mid' }]
    i += 1
  }
  return cursors
}

/** Compile a collapsed glob pattern into a ReDoS-immune Thompson NFA. */
export function compileGlobNfa(collapsed: string, caseInsensitive: boolean): CompiledGlobNfa {
  const cased = caseInsensitive ? collapsed.toLowerCase() : collapsed
  const builder = new GlobNfaBuilder()
  const start = builder.addState()
  const exits = compileNfaSequence(builder, cased, 0, cased.length, [{ state: start, mode: 'start' }], false)
  const accept = builder.addState()
  for (const ex of exits) builder.addEps(ex.state, accept)
  return { states: builder.states, start, accept }
}

/** Match a normalized, pre-cased path against a compiled Thompson NFA in linear time. */
export function matchGlobNfa(nfa: CompiledGlobNfa, casedText: string): boolean {
  const stateCount = nfa.states.length
  const seen = new Uint32Array(stateCount)
  let gen = 1
  let current: number[] = []
  let next: number[] = []
  const stack: number[] = []

  const addWithClosure = (initial: number, out: number[]): void => {
    if (seen[initial] === gen) return
    seen[initial] = gen
    stack.push(initial)
    while (stack.length > 0) {
      const id = stack.pop()
      if (id === undefined) continue
      out.push(id)
      const st = nfa.states[id]
      if (st === undefined) continue
      for (const target of st.eps) {
        if (seen[target] !== gen) {
          seen[target] = gen
          stack.push(target)
        }
      }
    }
  }

  addWithClosure(nfa.start, current)
  for (let i = 0; i < casedText.length; i += 1) {
    if (current.length === 0) return false
    const code = casedText.charCodeAt(i)
    gen += 1
    next.length = 0
    for (const id of current) {
      const st = nfa.states[id]
      if (st === undefined) continue
      for (const tr of st.trans) {
        const matches = tr.edge.kind === 'any'
          || (tr.edge.kind === 'not-slash' && code !== 47)
          || (tr.edge.kind === 'lit' && code === tr.edge.code)
        if (matches) addWithClosure(tr.to, next)
      }
    }
    const tmp = current
    current = next
    next = tmp
  }
  return current.includes(nfa.accept)
}
