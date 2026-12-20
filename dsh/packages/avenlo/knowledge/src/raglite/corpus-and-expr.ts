/**
 * Pure boolean AST parser and bounded postings-intersection evaluator for in-memory `corpusIndex` `andFtsExpr`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/corpus-and-expr
 */

/** Parsed boolean AST node representing an FTS5 `AND`/`OR` expression over hex-encoded tokens. */
export type CorpusAndExprNode =
  | { readonly kind: 'term'; readonly term: string }
  | { readonly kind: 'and'; readonly children: readonly CorpusAndExprNode[] }
  | { readonly kind: 'or'; readonly children: readonly CorpusAndExprNode[] }

/** Evaluation result for an `andFtsExpr` query over in-memory corpus postings. */
export interface CorpusAndExprEvalResult<TChunk> {
  /** Deduplicated active chunks matching the boolean expression. */
  readonly matches: readonly TChunk[]
  /** Distinct token keys referenced by the expression for BM25 pre-scoring. */
  readonly terms: readonly string[]
}

function tokenizeAndExpr(expr: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr.charAt(i)
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch)
      i += 1
      continue
    }
    let end = i + 1
    while (end < expr.length) {
      const next = expr.charAt(end)
      if (next === ' ' || next === '\t' || next === '\n' || next === '\r' || next === '(' || next === ')') break
      end += 1
    }
    tokens.push(expr.slice(i, end))
    i = end
  }
  return tokens
}

/**
 * Parse an `andFtsExpr` string (`AND`, `OR`, parentheses, and encoded tokens) into a boolean AST.
 * @param expr - Raw FTS5 boolean expression string.
 * @returns Parsed AST root, or `undefined` when empty or syntactically invalid.
 */
export function parseAndFtsExpr(expr: string): CorpusAndExprNode | undefined {
  const tokens = tokenizeAndExpr(expr)
  if (tokens.length === 0) return undefined
  let pos = 0

  const parseOr = (): CorpusAndExprNode | undefined => {
    const first = parseAnd()
    if (first === undefined) return undefined
    const children: CorpusAndExprNode[] = [first]
    while (tokens[pos] === 'OR') {
      pos += 1
      const next = parseAnd()
      if (next === undefined) return undefined
      children.push(next)
    }
    return children.length === 1 ? first : { kind: 'or', children }
  }

  const parseAnd = (): CorpusAndExprNode | undefined => {
    const first = parsePrimary()
    if (first === undefined) return undefined
    const children: CorpusAndExprNode[] = [first]
    while (tokens[pos] === 'AND') {
      pos += 1
      const next = parsePrimary()
      if (next === undefined) return undefined
      children.push(next)
    }
    return children.length === 1 ? first : { kind: 'and', children }
  }

  const parsePrimary = (): CorpusAndExprNode | undefined => {
    const token = tokens[pos]
    if (token === undefined) return undefined
    if (token === '(') {
      pos += 1
      const inner = parseOr()
      if (inner === undefined || tokens[pos] !== ')') return undefined
      pos += 1
      return inner
    }
    if (token === ')' || token === 'AND' || token === 'OR') return undefined
    pos += 1
    return { kind: 'term', term: token }
  }

  const root = parseOr()
  return root !== undefined && pos === tokens.length ? root : undefined
}

function collectExprTerms(node: CorpusAndExprNode, seen: Set<string>): void {
  if (node.kind === 'term') {
    seen.add(node.term)
    return
  }
  for (const child of node.children) collectExprTerms(child, seen)
}

/**
 * Evaluate `queryPlan.andFtsExpr` against an in-memory postings index using smallest-branch-first
 * intersection and per-chunk predicate checks on remaining conjuncts.
 * @param expr - Raw `andFtsExpr` string from `RagliteQueryPlan`.
 * @param postings - Token-to-chunks inverted postings map.
 * @param isActive - Predicate restricting candidates to active document revisions.
 * @param hasToken - O(1) per-chunk token presence check matching how `postings` was indexed.
 * @returns Active matching chunks and all referenced terms.
 */
export function evaluateCorpusAndExpression<TChunk>(
  expr: string,
  postings: ReadonlyMap<string, readonly TChunk[]>,
  isActive: (chunk: TChunk) => boolean,
  hasToken: (chunk: TChunk, token: string) => boolean,
): CorpusAndExprEvalResult<TChunk> {
  const ast = parseAndFtsExpr(expr)
  if (ast === undefined) return { matches: [], terms: [] }

  const termSet = new Set<string>()
  collectExprTerms(ast, termSet)

  const estimateCount = (node: CorpusAndExprNode): number => {
    if (node.kind === 'term') return postings.get(node.term)?.length ?? 0
    if (node.kind === 'and') {
      let minCount = Number.POSITIVE_INFINITY
      for (const child of node.children) {
        const count = estimateCount(child)
        if (count < minCount) minCount = count
        if (minCount === 0) return 0
      }
      return Number.isFinite(minCount) ? minCount : 0
    }
    let sum = 0
    for (const child of node.children) sum += estimateCount(child)
    return sum
  }

  const matchesAst = (chunk: TChunk, node: CorpusAndExprNode): boolean => {
    if (node.kind === 'term') return hasToken(chunk, node.term)
    if (node.kind === 'and') return node.children.every(child => matchesAst(chunk, child))
    return node.children.some(child => matchesAst(chunk, child))
  }

  const evaluateNode = (node: CorpusAndExprNode): TChunk[] => {
    if (estimateCount(node) === 0) return []
    if (node.kind === 'term') {
      const list = postings.get(node.term)
      return list === undefined ? [] : list.filter(isActive)
    }
    if (node.kind === 'or') {
      const unique = new Set<TChunk>()
      for (const child of node.children) {
        for (const chunk of evaluateNode(child)) unique.add(chunk)
      }
      return [...unique]
    }
    const ordered = [...node.children]
      .map((child, index) => ({ child, index, est: estimateCount(child) }))
      .sort((a, b) => a.est - b.est || a.index - b.index)
    const first = ordered[0]
    if (first === undefined || first.est === 0) return []
    const seed = evaluateNode(first.child)
    if (seed.length === 0 || ordered.length === 1) return seed
    const rest = ordered.slice(1).map(entry => entry.child)
    return seed.filter(chunk => rest.every(conjunct => matchesAst(chunk, conjunct)))
  }

  return { matches: evaluateNode(ast), terms: [...termSet] }
}

/** Minimal cached chunk shape required to run in-memory BM25 corpus collection and scoring. */
export interface CorpusLexicalChunk {
  readonly rid: number
  readonly row: { readonly docId: string }
  readonly pathStats: { readonly dl: number; readonly tf: ReadonlyMap<string, number> }
  readonly sectionStats: { readonly dl: number; readonly tf: ReadonlyMap<string, number> }
  readonly bodyStats: { readonly dl: number; readonly tf: ReadonlyMap<string, number> }
}

/** Minimal in-memory postings index interface consumed by {@link collectCorpusLexicalHits}. */
export interface CorpusLexicalIndex<TChunk extends CorpusLexicalChunk> {
  readonly totalChunks: number
  readonly avgTotalDl: number
  readonly postings: ReadonlyMap<string, readonly TChunk[]>
}

/**
 * Evaluate `andFtsExpr` FIRST (to populate `andHitCount` and seed AND hits before Tier-1/Tier-2),
 * collect Tier-1 and conditional Tier-2 hits, and rank candidate rows by BM25 when exceeding `tier1Limit`.
 */
export function collectCorpusLexicalHits<TChunk extends CorpusLexicalChunk>(params: {
  readonly corpusIndex: CorpusLexicalIndex<TChunk>
  readonly chunkByRid: ReadonlyMap<number, TChunk>
  readonly allDocsActive: boolean
  readonly activeDocIds: ReadonlySet<string>
  readonly andFtsExpr?: string | undefined
  readonly tier1Keys: readonly string[]
  readonly tier2Keys: readonly string[]
  readonly tier1Limit: number
  readonly recordFtsHit: (rid: number, ftsBm25: number, docId: string | undefined) => void
  readonly setAndHitCount: (count: number) => void
  readonly shouldScanTier2: () => boolean
  readonly ftsHits: Array<{ readonly rid: number; readonly ftsBm25: number }>
}): Array<{ readonly rid: number; readonly ftsBm25: number }> {
  const {
    corpusIndex, chunkByRid, allDocsActive, activeDocIds, andFtsExpr,
    tier1Keys, tier2Keys, tier1Limit, recordFtsHit, setAndHitCount, shouldScanTier2, ftsHits,
  } = params
  const scoreTerms = new Set<string>()
  const isChunkActive = (chunk: TChunk): boolean => allDocsActive || activeDocIds.has(chunk.row.docId)
  const hasChunkToken = (chunk: TChunk, tok: string): boolean =>
    chunk.pathStats.tf.has(tok) || chunk.sectionStats.tf.has(tok) || chunk.bodyStats.tf.has(tok)

  if (andFtsExpr !== undefined) {
    const andOutcome = evaluateCorpusAndExpression(andFtsExpr, corpusIndex.postings, isChunkActive, hasChunkToken)
    for (const tok of andOutcome.terms) scoreTerms.add(tok)
    setAndHitCount(andOutcome.matches.length)
    for (const chunk of andOutcome.matches) {
      recordFtsHit(chunk.rid, 0, chunk.row.docId)
    }
  }

  const collect = (tokens: readonly string[]): void => {
    for (const tok of tokens) {
      scoreTerms.add(tok)
      for (const chunk of corpusIndex.postings.get(tok) ?? []) {
        if (isChunkActive(chunk)) recordFtsHit(chunk.rid, 0, chunk.row.docId)
      }
    }
  }

  collect(tier1Keys)
  if (shouldScanTier2() && tier2Keys.length > 0) collect(tier2Keys)

  if (ftsHits.length === 0) return ftsHits
  const termIdfs = [...scoreTerms].flatMap((tok) => {
    const dfVal = corpusIndex.postings.get(tok)?.length ?? 0
    return dfVal === 0 ? [] : [{ tok, idf: Math.max(1e-6, Math.log((corpusIndex.totalChunks - dfVal + 0.5) / (dfVal + 0.5))) }]
  })
  for (let i = 0; i < ftsHits.length; i += 1) {
    const hit = ftsHits[i]
    const chunk = hit === undefined ? undefined : chunkByRid.get(hit.rid)
    if (hit === undefined || chunk === undefined) continue
    const totalDocLen = Math.max(1, chunk.pathStats.dl + chunk.sectionStats.dl + chunk.bodyStats.dl)
    const dlNorm = 1 - 0.75 + 0.75 * (totalDocLen / corpusIndex.avgTotalDl)
    let bm25Score = 0
    for (const { tok, idf } of termIdfs) {
      const f = 3.0 * (chunk.pathStats.tf.get(tok) ?? 0)
        + 2.0 * (chunk.sectionStats.tf.get(tok) ?? 0)
        + (chunk.bodyStats.tf.get(tok) ?? 0)
      if (f > 0) bm25Score += idf * ((f * 2.2) / (f + 1.2 * dlNorm))
    }
    ftsHits[i] = { rid: hit.rid, ftsBm25: -bm25Score }
  }
  return ftsHits.length > tier1Limit
    ? ftsHits.sort((a, b) => a.ftsBm25 - b.ftsBm25 || a.rid - b.rid).slice(0, tier1Limit)
    : ftsHits
}
