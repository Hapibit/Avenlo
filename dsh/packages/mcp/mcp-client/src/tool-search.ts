/**
 * Pure local BM25 tool search index and deterministic text truncation guards
 * for MCP tool bridges. Zero external dependencies.
 *
 * @module @deepseek-ai/dsh-mcp-client
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Default deferred-loading policy: auto-defer servers exposing more than {@link DEFAULT_DEFER_LOADING_THRESHOLD} tools. */
export const DEFAULT_DEFER_LOADING_MODE: DeferLoadingMode = 'auto'

/** Default tool-count threshold above which `'auto'` activates deferred loading. */
export const DEFAULT_DEFER_LOADING_THRESHOLD = 8

/** Default maximum model-facing text characters kept before deterministic head/tail truncation. */
export const DEFAULT_MAX_RESULT_CHARS = 65_536

/** Default maximum number of tool matches returned by the synthetic `search_tools` tool. */
export const DEFAULT_SEARCH_TOP_K = 8

/** Upper bound on matches returned by a single `search_tools` invocation. */
export const MAX_SEARCH_TOP_K = 25

/** Raw tool name reserved for the synthetic per-server BM25 search tool. */
export const SEARCH_TOOLS_RAW_NAME = 'search_tools'

/**
 * Deferred loading policy for one MCP server:
 * - `'auto'`: defer server tools only when tool count exceeds `deferLoadingThreshold`.
 * - `true`: defer every upstream tool not listed in `eagerTools`.
 * - `false`: keep every upstream tool eager.
 */
export type DeferLoadingMode = boolean | 'auto'

/** One registered upstream MCP tool entry indexed for local BM25 search. */
export interface McpToolIndexEntry {
  /** Model-facing ToolRuntime name (`mcp__<serverName>__<rawName>`). */
  publicName: string
  /** Upstream MCP tool name sent on the wire. */
  rawName: string
  /** Upstream tool description. */
  description: string
  /** Upstream JSON input schema. */
  inputSchema: Record<string, unknown>
  /** Whether this tool was registered with `deferLoading: true`. */
  deferred: boolean
}

/** Optional filtering and pagination controls for {@link McpToolSearchIndex.search}. */
export interface McpToolSearchOptions {
  /** Maximum number of matches to return (clamped to `1..MAX_SEARCH_TOP_K`, default 8). */
  limit?: number
  /** When `true`, restrict matches to tools marked `deferred: true`. */
  deferredOnly?: boolean
}

/** One ranked search hit returned by {@link McpToolSearchIndex.search}. */
export interface McpToolSearchMatch {
  /** Model-facing ToolRuntime name (`mcp__<serverName>__<rawName>`). */
  publicName: string
  /** Upstream MCP tool name. */
  rawName: string
  /** Upstream tool description. */
  description: string
  /** Compact summaries of top-level input parameters (e.g. `owner*: string`). */
  parameters: string[]
  /** Whether this tool is currently deferred on the model wire. */
  deferred: boolean
  /** Deterministic BM25 relevance score (rounded to 4 decimal places). */
  score: number
}

/** Outcome of applying the deterministic head/tail truncation guard to one string. */
export interface TruncatedTextResult {
  /** Resulting text, bounded to at most `maxResultChars` characters. */
  text: string
  /** Whether truncation occurred. */
  truncated: boolean
  /** Exact UTF-16 code-unit length of the input before truncation. */
  originalChars: number
  /** Exact number of original characters omitted from the middle. */
  omittedChars: number
}

/** Optional spillover handle metadata embedded into a truncation notice. */
export interface McpTruncationSpilloverHint {
  /** Short handle ID in the server's spillover store (e.g. `r1`). */
  readonly resultId: string
  /** Exact line count of the full stored payload. */
  readonly totalLines: number
  /** Public name of the companion read tool (e.g. `mcp__gh__read_result`). */
  readonly readToolName: string
}

const BM25_K1 = 1.2
const BM25_B = 0.75
const WEIGHT_RAW_NAME = 3.0
const WEIGHT_PUBLIC_NAME = 1.0
const WEIGHT_PARAM_KEY = 2.0
const WEIGHT_DESCRIPTION = 1.0
const EXACT_NAME_BOOST = 10.0
const PREFIX_MATCH_WEIGHT = 0.4
const HEAD_RATIO = 0.6

const TOKEN_PATTERN = /(\p{Script=Han}+)|((?:(?!\p{Script=Han})[\p{L}\p{N}])+)/gu
const ASCII_WORD_PATTERN = /^[a-z0-9]+$/

/** Narrow an unknown JSON-schema value to a plain key-value record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate and resolve `deferLoading` mode, defaulting to {@link DEFAULT_DEFER_LOADING_MODE}.
 * @param mode - Configured mode, or `undefined` to use the default.
 * @param label - Diagnostic prefix for validation errors.
 * @returns The validated deferred-loading mode.
 */
export function resolveDeferLoadingMode(
  mode: DeferLoadingMode | undefined,
  label = 'deferLoading',
): DeferLoadingMode {
  const raw: unknown = mode
  if (raw === undefined) return DEFAULT_DEFER_LOADING_MODE
  if (raw === true || raw === false || raw === 'auto') return raw
  throw new Error(`${label} must be true, false, or "auto"`)
}

/**
 * Validate and resolve `deferLoadingThreshold`, defaulting to {@link DEFAULT_DEFER_LOADING_THRESHOLD}.
 * @param threshold - Configured positive integer threshold, or `undefined` for the default.
 * @param label - Diagnostic prefix for validation errors.
 * @returns A positive safe integer threshold.
 */
export function resolveDeferLoadingThreshold(
  threshold: number | undefined,
  label = 'deferLoadingThreshold',
): number {
  const value = threshold ?? DEFAULT_DEFER_LOADING_THRESHOLD
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`)
  }
  return value
}

/**
 * Validate and resolve `maxResultChars`, defaulting to {@link DEFAULT_MAX_RESULT_CHARS}.
 * @param maxResultChars - Configured positive integer limit, or `undefined` for the default.
 * @param label - Diagnostic prefix for validation errors.
 * @returns A positive safe integer character limit.
 */
export function resolveMaxResultChars(
  maxResultChars: number | undefined,
  label = 'maxResultChars',
): number {
  const value = maxResultChars ?? DEFAULT_MAX_RESULT_CHARS
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`)
  }
  return value
}

/**
 * Decide whether deferred tool loading is active for a server exposing `toolCount` tools.
 * @param toolCount - Number of upstream tools listed by the MCP server.
 * @param mode - Configured deferred-loading mode (defaults to `'auto'`).
 * @param threshold - Tool count above which `'auto'` activates deferral (defaults to 8).
 * @returns `true` when non-eager upstream tools should carry `deferLoading: true`.
 */
export function shouldDeferServerTools(
  toolCount: number,
  mode: DeferLoadingMode | undefined,
  threshold: number | undefined,
): boolean {
  const resolvedMode = resolveDeferLoadingMode(mode)
  const resolvedThreshold = resolveDeferLoadingThreshold(threshold)
  if (toolCount <= 0) return false
  if (resolvedMode === true) return true
  if (resolvedMode === false) return false
  return toolCount > resolvedThreshold
}

/**
 * Tokenize mixed CJK and ASCII/Unicode text for BM25 indexing and querying.
 * Han runs emit both unigrams and adjacent bigrams; camelCase/PascalCase words
 * emit both the lowercased whole word and their split segments.
 * @param text - Raw identifier, description, or search query text.
 * @returns Ordered list of normalized search tokens.
 */
export function tokenizeToolText(text: string): string[] {
  const tokens: string[] = []
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const hanRun = match[1]
    if (hanRun !== undefined) {
      const chars = Array.from(hanRun)
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i]
        if (ch !== undefined) tokens.push(ch)
        const next = chars[i + 1]
        if (ch !== undefined && next !== undefined) tokens.push(`${ch}${next}`)
      }
      continue
    }
    const word = match[2]
    if (word === undefined) continue
    const lower = word.toLowerCase()
    tokens.push(lower)
    const split = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .split(' ')
    if (split.length > 1) {
      for (const part of split) {
        if (part.length > 0 && part !== lower) tokens.push(part)
      }
    }
  }
  return tokens
}

/** Extract top-level JSON Schema `properties` keys safely without assuming schema validity. */
function extractTopLevelPropertyNames(inputSchema: Record<string, unknown>): string[] {
  const properties = inputSchema.properties
  if (!isPlainRecord(properties)) return []
  return Object.keys(properties)
}

/**
 * Build compact, human- and model-readable parameter summaries from a tool's
 * top-level JSON Schema `properties` and `required` fields.
 * @param inputSchema - Upstream MCP tool JSON input schema.
 * @returns Compact descriptors such as `owner*: string` or `limit?: integer`.
 */
export function summarizeInputSchemaParameters(inputSchema: Record<string, unknown>): string[] {
  const properties = inputSchema.properties
  if (!isPlainRecord(properties)) return []
  const required = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  )
  const summaries: string[] = []
  for (const [key, value] of Object.entries(properties)) {
    let typeLabel = 'any'
    if (isPlainRecord(value)) {
      if (typeof value.type === 'string' && value.type.length > 0) {
        typeLabel = value.type
      } else if (Array.isArray(value.type)) {
        const types = value.type.filter((item): item is string => typeof item === 'string' && item.length > 0)
        if (types.length > 0) typeLabel = types.join('|')
      } else if (Array.isArray(value.enum)) {
        typeLabel = 'enum'
      }
    }
    summaries.push(`${key}${required.has(key) ? '*' : '?'}: ${typeLabel}`)
  }
  return summaries
}

/** Internal pre-tokenized document stored inside {@link McpToolSearchIndex}. */
interface IndexedToolDocument {
  readonly entry: McpToolIndexEntry
  readonly parameters: string[]
  readonly rawNameLower: string
  readonly publicNameLower: string
  readonly termFreqs: Map<string, number>
  readonly docLength: number
}

/** Precomputed inverted-index posting for one term in one document. */
interface TermPosting {
  readonly doc: IndexedToolDocument
  readonly tf: number
}

/** Binary search lower bound for prefix lookup over a sorted vocabulary array. */
function lowerBound(vocab: readonly string[], target: string): number {
  let lo = 0
  let hi = vocab.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    // oxlint-disable-next-line typescript/no-non-null-assertion -- mid is strictly within [lo, hi).
    if (vocab[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

/** Add weighted tokens from one field into a document's term-frequency map. */
function accumulateFieldTokens(termFreqs: Map<string, number>, tokens: readonly string[], weight: number): number {
  let addedWeight = 0
  for (const token of tokens) {
    termFreqs.set(token, (termFreqs.get(token) ?? 0) + weight)
    addedWeight += weight
  }
  return addedWeight
}

/**
 * In-memory, zero-dependency BM25 lexical index over one MCP server's
 * registered tools (`publicName`, `rawName`, `description`, and top-level
 * `inputSchema.properties` keys).
 */
export class McpToolSearchIndex {
  private readonly docs: IndexedToolDocument[]
  private readonly postings: Map<string, TermPosting[]>
  private readonly sortedVocab: string[]
  private readonly idfByTerm: Map<string, number>
  private readonly docsByLowerName: Map<string, IndexedToolDocument[]>
  private readonly docsByPublicName: Map<string, IndexedToolDocument[]>
  private readonly avgDocLength: number
  /** Total number of tools indexed. */
  readonly size: number
  private _deferredCount: number

  /** Number of indexed tools still marked `deferred: true`. */
  get deferredCount(): number {
    return this._deferredCount
  }

  /**
   * Mark a previously deferred tool as active after `search_tools` promotes it on the live registry.
   * @param publicName - Model-facing public tool name (`mcp__<server>__<rawName>`).
   * @returns `true` if the tool transitioned from deferred to active.
   */
  markActivated(publicName: string): boolean {
    const matched = this.docsByPublicName.get(publicName)
    if (matched === undefined) return false
    for (const doc of matched) {
      if (doc.entry.deferred) {
        doc.entry.deferred = false
        this._deferredCount = Math.max(0, this._deferredCount - 1)
        return true
      }
    }
    return false
  }

  /**
   * Build a BM25 index from one generation's registered tool entries.
   * @param entries - Upstream tools to index for keyword lookup.
   */
  constructor(entries: readonly McpToolIndexEntry[]) {
    const docs: IndexedToolDocument[] = []
    const docFreq = new Map<string, number>()
    const postings = new Map<string, TermPosting[]>()
    const docsByLowerName = new Map<string, IndexedToolDocument[]>()
    const docsByPublicName = new Map<string, IndexedToolDocument[]>()
    let totalDocLength = 0
    let deferredCount = 0

    const pushMap = (map: Map<string, IndexedToolDocument[]>, key: string, doc: IndexedToolDocument): void => {
      const bucket = map.get(key)
      if (bucket === undefined) map.set(key, [doc])
      else bucket.push(doc)
    }

    for (const entry of entries) {
      if (entry.deferred) deferredCount += 1
      const termFreqs = new Map<string, number>()
      let docLength = 0
      docLength += accumulateFieldTokens(termFreqs, tokenizeToolText(entry.rawName), WEIGHT_RAW_NAME)
      docLength += accumulateFieldTokens(termFreqs, tokenizeToolText(entry.publicName), WEIGHT_PUBLIC_NAME)
      for (const propName of extractTopLevelPropertyNames(entry.inputSchema)) {
        docLength += accumulateFieldTokens(termFreqs, tokenizeToolText(propName), WEIGHT_PARAM_KEY)
      }
      docLength += accumulateFieldTokens(termFreqs, tokenizeToolText(entry.description), WEIGHT_DESCRIPTION)

      totalDocLength += docLength
      const rawNameLower = entry.rawName.toLowerCase()
      const publicNameLower = entry.publicName.toLowerCase()
      const doc: IndexedToolDocument = {
        entry,
        parameters: summarizeInputSchemaParameters(entry.inputSchema),
        rawNameLower,
        publicNameLower,
        termFreqs,
        docLength,
      }
      docs.push(doc)
      pushMap(docsByPublicName, entry.publicName, doc)
      pushMap(docsByLowerName, rawNameLower, doc)
      if (publicNameLower !== rawNameLower) {
        pushMap(docsByLowerName, publicNameLower, doc)
      }

      for (const [term, tf] of termFreqs) {
        docFreq.set(term, (docFreq.get(term) ?? 0) + 1)
        const list = postings.get(term)
        if (list === undefined) postings.set(term, [{ doc, tf }])
        else list.push({ doc, tf })
      }
    }

    const corpusSize = docs.length
    const idfByTerm = new Map<string, number>()
    for (const [term, df] of docFreq) {
      idfByTerm.set(term, Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5)))
    }

    this.docs = docs
    this.postings = postings
    this.sortedVocab = [...docFreq.keys()].sort()
    this.idfByTerm = idfByTerm
    this.docsByLowerName = docsByLowerName
    this.docsByPublicName = docsByPublicName
    this.size = docs.length
    this._deferredCount = deferredCount
    this.avgDocLength = docs.length > 0 && totalDocLength > 0 ? totalDocLength / docs.length : 1
  }

  /**
   * Rank indexed tools against a keyword query using smoothed Okapi BM25 with
   * field weighting, exact-name boosting, and O(log V + hits) sorted-vocabulary
   * ASCII prefix matching.
   * @param query - Free-text keyword query in English, Chinese, or identifier form.
   * @param options - Optional top-K limit and deferred-only filter.
   * @returns Up to `limit` matching tools sorted from highest to lowest relevance.
   */
  search(query: string, options?: McpToolSearchOptions): McpToolSearchMatch[] {
    const rawLimit = options?.limit
    const limit = rawLimit === undefined || !Number.isFinite(rawLimit)
      ? DEFAULT_SEARCH_TOP_K
      : Math.max(1, Math.min(MAX_SEARCH_TOP_K, Math.trunc(rawLimit)))
    const deferredOnly = options?.deferredOnly === true
    if (this.docs.length === 0) return []
    if (deferredOnly && this._deferredCount === 0) return []

    const trimmed = query.trim()
    if (trimmed.length === 0) {
      const candidates = deferredOnly ? this.docs.filter(doc => doc.entry.deferred) : [...this.docs]
      return candidates
        .sort((a, b) => {
          if (a.entry.deferred !== b.entry.deferred) return a.entry.deferred ? -1 : 1
          return a.entry.rawName.localeCompare(b.entry.rawName)
        })
        .slice(0, limit)
        .map(doc => ({
          publicName: doc.entry.publicName,
          rawName: doc.entry.rawName,
          description: doc.entry.description,
          parameters: [...doc.parameters],
          deferred: doc.entry.deferred,
          score: 0,
        }))
    }

    const queryTerms = [...new Set(tokenizeToolText(trimmed))]
    if (queryTerms.length === 0) return []
    const normalizedQuery = trimmed.toLowerCase()

    const docScores = new Map<IndexedToolDocument, number>()
    const lengthNormByDoc = new Map<IndexedToolDocument, number>()
    const getLengthNorm = (doc: IndexedToolDocument): number => {
      let norm = lengthNormByDoc.get(doc)
      if (norm === undefined) {
        norm = BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLength / this.avgDocLength))
        lengthNormByDoc.set(doc, norm)
      }
      return norm
    }

    for (const term of queryTerms) {
      const isPrefixEligible = term.length >= 3 && ASCII_WORD_PATTERN.test(term)
      const exactPostings = this.postings.get(term)
      let exactMatchedDocs: Set<IndexedToolDocument> | undefined
      if (exactPostings !== undefined) {
        const idf = this.idfByTerm.get(term) ?? 0
        for (const posting of exactPostings) {
          const doc = posting.doc
          if (deferredOnly && !doc.entry.deferred) continue
          const lengthNorm = getLengthNorm(doc)
          const contrib = idf * ((posting.tf * (BM25_K1 + 1)) / (posting.tf + lengthNorm))
          docScores.set(doc, (docScores.get(doc) ?? 0) + contrib)
          if (isPrefixEligible) {
            exactMatchedDocs ??= new Set()
            exactMatchedDocs.add(doc)
          }
        }
      }

      if (isPrefixEligible) {
        const bestPrefixByDoc = new Map<IndexedToolDocument, number>()
        const startIdx = lowerBound(this.sortedVocab, term)
        for (let i = startIdx; i < this.sortedVocab.length; i += 1) {
          // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by loop condition.
          const docTerm = this.sortedVocab[i]!
          if (!docTerm.startsWith(term)) break
          if (docTerm === term) continue
          const idf = this.idfByTerm.get(docTerm) ?? 0
          const termPostings = this.postings.get(docTerm)
          if (termPostings === undefined) continue
          for (const posting of termPostings) {
            const doc = posting.doc
            if (deferredOnly && !doc.entry.deferred) continue
            if (exactMatchedDocs?.has(doc) === true) continue
            const lengthNorm = getLengthNorm(doc)
            const partial = PREFIX_MATCH_WEIGHT * idf * ((posting.tf * (BM25_K1 + 1)) / (posting.tf + lengthNorm))
            const prevBest = bestPrefixByDoc.get(doc) ?? 0
            if (partial > prevBest) {
              bestPrefixByDoc.set(doc, partial)
            }
          }
        }
        for (const [doc, bestPrefix] of bestPrefixByDoc) {
          if (bestPrefix > 0) {
            docScores.set(doc, (docScores.get(doc) ?? 0) + bestPrefix)
          }
        }
      }
    }

    const exactNameMatches = this.docsByLowerName.get(normalizedQuery)
    if (exactNameMatches !== undefined) {
      for (const doc of exactNameMatches) {
        if (deferredOnly && !doc.entry.deferred) continue
        docScores.set(doc, (docScores.get(doc) ?? 0) + EXACT_NAME_BOOST)
      }
    }

    const scored: { doc: IndexedToolDocument; score: number }[] = []
    for (const [doc, rawScore] of docScores) {
      if (rawScore > 0) {
        scored.push({ doc, score: Math.round(rawScore * 10_000) / 10_000 })
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.doc.entry.deferred !== b.doc.entry.deferred) return a.doc.entry.deferred ? -1 : 1
      return a.doc.entry.rawName.localeCompare(b.doc.entry.rawName)
    })

    return scored.slice(0, limit).map(({ doc, score }) => ({
      publicName: doc.entry.publicName,
      rawName: doc.entry.rawName,
      description: doc.entry.description,
      parameters: [...doc.parameters],
      deferred: doc.entry.deferred,
      score,
    }))
  }
}

/** Structured canonical output returned by the synthetic `search_tools` tool. */
interface SearchToolsOutput {
  serverName: string
  query: string
  totalIndexed: number
  totalDeferred: number
  activated?: string[]
  matches: {
    name: string
    rawName: string
    description: string
    parameters: string[]
    deferred: boolean
    score: number
  }[]
}

/** Render search matches into compact model-facing text. */
function renderSearchToolsOutput(value: SearchToolsOutput): string {
  if (value.matches.length === 0) {
    return `No tools on MCP server "${value.serverName}" matched "${value.query}" (${value.totalIndexed} indexed, ${value.totalDeferred} deferred).`
  }
  const lines: string[] = [
    `Found ${value.matches.length} tool(s) on MCP server "${value.serverName}" for "${value.query}" (${value.totalDeferred}/${value.totalIndexed} deferred):`,
  ]
  for (const match of value.matches) {
    const desc = match.description.length > 0 ? match.description : '(no description)'
    const params = match.parameters.length > 0 ? match.parameters.join(', ') : '(no parameters)'
    lines.push(`- ${match.name} [raw: ${match.rawName}]: ${desc}`)
    lines.push(`  params: ${params}`)
  }
  if (value.activated !== undefined && value.activated.length > 0) {
    lines.push(`Activated for direct calling: ${value.activated.join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Create the compact eager `search_tools` ToolDefinition registered alongside a
 * server's deferred tools so the model can discover tool names and parameters
 * without paying the full schema token tax upfront.
 * @param serverName - Stable local MCP server namespace.
 * @param searchToolName - Pre-computed public name (`publicToolName(serverName, 'search_tools')`).
 * @param index - Pre-built BM25 index for this server generation.
 * @param onActivate - Optional callback promoting matched deferred tools into active tool declarations.
 * @returns An eager, read-only, concurrency-safe {@link ToolDefinition}.
 */
export function createMcpToolSearchDefinition(
  serverName: string,
  searchToolName: string,
  index: McpToolSearchIndex,
  onActivate?: (matchedPublicNames: readonly string[]) => readonly string[],
): ToolDefinition {
  return defineTool({
    name: searchToolName,
    description: `Search deferred tools exposed by MCP server "${serverName}" by keyword. Returns top matching tool names, descriptions, and compact parameter summaries.`,
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Keywords describing the tool, action, or parameter name (supports English and Chinese).',
      },
      limit: {
        type: 'integer',
        description: `Maximum number of matches to return (1-${MAX_SEARCH_TOP_K}, default ${DEFAULT_SEARCH_TOP_K}).`,
      },
    },
    planAccess: 'read',
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverName: { type: 'string', required: true },
          query: { type: 'string', required: true },
          totalIndexed: { type: 'integer', required: true },
          totalDeferred: { type: 'integer', required: true },
          activated: { type: 'array', items: { type: 'string' } },
          matches: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                rawName: { type: 'string', required: true },
                description: { type: 'string', required: true },
                parameters: { type: 'array', required: true, items: { type: 'string' } },
                deferred: { type: 'boolean', required: true },
                score: { type: 'number', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSearchToolsOutput(value) }],
    },
    execute: (args) => {
      const searchOptions = args.limit === undefined ? undefined : { limit: args.limit }
      const matches = index.search(args.query, searchOptions)
      const deferredHits = matches.filter(match => match.deferred).map(match => match.publicName)
      const activated = deferredHits.length > 0 && onActivate !== undefined
        ? [...onActivate(deferredHits)]
        : []
      const activatedSet = new Set(activated)
      return Promise.resolve({
        serverName,
        query: args.query,
        totalIndexed: index.size,
        totalDeferred: index.deferredCount,
        ...(activated.length > 0 ? { activated } : {}),
        matches: matches.map(match => ({
          name: match.publicName,
          rawName: match.rawName,
          description: match.description,
          parameters: match.parameters,
          deferred: activatedSet.has(match.publicName) ? false : match.deferred,
          score: match.score,
        })),
      })
    },
  })
}

/** Build the explicit middle-truncation marker containing exact original char diagnostics. */
function formatTruncationNotice(
  omittedChars: number,
  originalChars: number,
  maxResultChars: number,
  compact: boolean,
  spillover?: McpTruncationSpilloverHint,
): string {
  if (spillover !== undefined) {
    const lineWord = spillover.totalLines === 1 ? 'line' : 'lines'
    if (compact) {
      return `\n[truncated ${originalChars} chars (${spillover.totalLines}L); result_id=${spillover.resultId} via ${spillover.readToolName}]\n`
    }
    return `\n[... truncated ${omittedChars} of ${originalChars} chars (${spillover.totalLines} ${lineWord}); maxResultChars=${maxResultChars}; result_id=${spillover.resultId} via ${spillover.readToolName} ...]\n`
  }
  if (compact) return `\n[truncated ${originalChars} chars]\n`
  return `\n[... truncated ${omittedChars} of ${originalChars} chars; maxResultChars=${maxResultChars} ...]\n`
}

/** Compute deterministic head and tail character budgets that always fit inside `maxResultChars`. */
function computeTruncationPlan(
  originalChars: number,
  maxResultChars: number,
  spillover?: McpTruncationSpilloverHint,
): { headBudget: number; tailBudget: number; compact: boolean; useSpillover: boolean } {
  if (spillover !== undefined) {
    const fullSpillLen = formatTruncationNotice(originalChars, originalChars, maxResultChars, false, spillover).length
    if (maxResultChars >= fullSpillLen + 2) {
      const bodyBudget = maxResultChars - fullSpillLen
      const headBudget = Math.ceil(bodyBudget * HEAD_RATIO)
      return { headBudget, tailBudget: bodyBudget - headBudget, compact: false, useSpillover: true }
    }
    const compactSpillLen = formatTruncationNotice(originalChars, originalChars, maxResultChars, true, spillover).length
    if (maxResultChars >= compactSpillLen + 2) {
      const bodyBudget = maxResultChars - compactSpillLen
      const headBudget = Math.ceil(bodyBudget * HEAD_RATIO)
      return { headBudget, tailBudget: bodyBudget - headBudget, compact: true, useSpillover: true }
    }
  }
  const fullNoticeMaxLen = formatTruncationNotice(originalChars, originalChars, maxResultChars, false).length
  if (maxResultChars >= fullNoticeMaxLen + 2) {
    const bodyBudget = maxResultChars - fullNoticeMaxLen
    const headBudget = Math.ceil(bodyBudget * HEAD_RATIO)
    return { headBudget, tailBudget: bodyBudget - headBudget, compact: false, useSpillover: false }
  }
  const compactNoticeLen = formatTruncationNotice(originalChars, originalChars, maxResultChars, true).length
  if (maxResultChars >= compactNoticeLen + 2) {
    const bodyBudget = maxResultChars - compactNoticeLen
    const headBudget = Math.ceil(bodyBudget * HEAD_RATIO)
    return { headBudget, tailBudget: bodyBudget - headBudget, compact: true, useSpillover: false }
  }
  return { headBudget: 0, tailBudget: 0, compact: true, useSpillover: false }
}

/** Slice a string prefix of at most `maxLen` UTF-16 code units without splitting a surrogate pair. */
function safeSliceHead(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (maxLen >= text.length) return text
  let end = maxLen
  const trailing = text.charCodeAt(end - 1)
  if (trailing >= 0xd800 && trailing <= 0xdbff) end -= 1
  return text.slice(0, end)
}

/** Slice a string suffix of at most `maxLen` UTF-16 code units without splitting a surrogate pair. */
function safeSliceTail(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (maxLen >= text.length) return text
  let start = text.length - maxLen
  const leading = text.charCodeAt(start)
  if (leading >= 0xdc00 && leading <= 0xdfff) start += 1
  return text.slice(start)
}

/**
 * Deterministically head+tail truncate a text payload that exceeds `maxResultChars`,
 * inserting an explicit truncation notice with the exact original character count
 * and optional spillover handle guidance.
 * @param text - Model-facing text output to guard.
 * @param maxResultChars - Positive integer character limit.
 * @param spillover - Optional spillover handle metadata to embed in the truncation notice.
 * @returns The guarded string plus truncation diagnostics.
 */
export function truncateMcpText(
  text: string,
  maxResultChars: number,
  spillover?: McpTruncationSpilloverHint,
): TruncatedTextResult {
  const limit = resolveMaxResultChars(maxResultChars)
  const originalChars = text.length
  if (originalChars <= limit) {
    return { text, truncated: false, originalChars, omittedChars: 0 }
  }
  const { headBudget, tailBudget, compact, useSpillover } = computeTruncationPlan(originalChars, limit, spillover)
  const noticeSpillover = useSpillover ? spillover : undefined
  if (headBudget === 0 && tailBudget === 0) {
    const notice = formatTruncationNotice(originalChars, originalChars, limit, true, noticeSpillover).trim().slice(0, limit)
    return { text: notice, truncated: true, originalChars, omittedChars: originalChars }
  }
  const head = safeSliceHead(text, headBudget)
  const tail = safeSliceTail(text, tailBudget)
  const omittedChars = originalChars - head.length - tail.length
  const notice = formatTruncationNotice(omittedChars, originalChars, limit, compact, noticeSpillover)
  return {
    text: `${head}${notice}${tail}`,
    truncated: true,
    originalChars,
    omittedChars,
  }
}

/**
 * Enforce `maxResultChars` across the text blocks of a projected MCP content
 * sequence while preserving every non-text block (such as admitted images) in
 * its original position.
 * @param blocks - Projected model-facing content blocks.
 * @param maxResultChars - Positive integer limit across all text blocks combined.
 * @param spillover - Optional spillover handle metadata to embed in the truncation notice.
 * @returns The guarded content blocks, identical when already within budget.
 */
export function truncateMcpContentBlocks(
  blocks: readonly ContentBlock[],
  maxResultChars: number,
  spillover?: McpTruncationSpilloverHint,
): ContentBlock[] {
  const limit = resolveMaxResultChars(maxResultChars)
  let originalChars = 0
  for (const block of blocks) {
    if (block.type === 'text') originalChars += block.text.length
  }
  if (originalChars <= limit) return [...blocks]

  const { headBudget, tailBudget, compact, useSpillover } = computeTruncationPlan(originalChars, limit, spillover)
  const noticeSpillover = useSpillover ? spillover : undefined
  const headEnd = headBudget
  const tailStart = originalChars - tailBudget

  interface TextSlicePlan {
    readonly blockEnd: number
    readonly headPart: string
    readonly tailPart: string
  }

  const slices = new Map<number, TextSlicePlan>()
  let offset = 0
  let keptChars = 0
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'text') continue
    const blockStart = offset
    const blockEnd = offset + block.text.length
    offset = blockEnd

    let headPart = ''
    if (headEnd > blockStart) {
      const headNeed = Math.min(block.text.length, headEnd - blockStart)
      headPart = headNeed >= block.text.length ? block.text : safeSliceHead(block.text, headNeed)
    }

    let tailPart = ''
    if (tailStart < blockEnd) {
      const tailNeed = Math.min(block.text.length, blockEnd - tailStart)
      tailPart = tailNeed >= block.text.length ? block.text : safeSliceTail(block.text, tailNeed)
    }

    keptChars += headPart.length + tailPart.length
    slices.set(index, { blockEnd, headPart, tailPart })
  }

  const omittedChars = originalChars - keptChars
  const rawNotice = formatTruncationNotice(omittedChars, originalChars, limit, compact, noticeSpillover)
  const notice = headBudget === 0 && tailBudget === 0 ? rawNotice.trim().slice(0, limit) : rawNotice

  const output: ContentBlock[] = []
  let noticeEmitted = false
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'text') {
      output.push(block)
      continue
    }
    const plan = slices.get(index)
    if (plan === undefined) continue
    const { blockEnd, headPart, tailPart } = plan

    if (headPart.length > 0 && tailPart.length > 0) {
      output.push({ type: 'text', text: `${headPart}${notice}${tailPart}` })
      noticeEmitted = true
    } else if (headPart.length > 0) {
      if (!noticeEmitted && blockEnd >= headEnd) {
        output.push({ type: 'text', text: `${headPart}${notice}` })
        noticeEmitted = true
      } else {
        output.push({ type: 'text', text: headPart })
      }
    } else if (tailPart.length > 0) {
      if (!noticeEmitted) {
        output.push({ type: 'text', text: `${notice}${tailPart}` })
        noticeEmitted = true
      } else {
        output.push({ type: 'text', text: tailPart })
      }
    } else if (!noticeEmitted) {
      output.push({ type: 'text', text: notice })
      noticeEmitted = true
    }
  }

  if (!noticeEmitted) {
    output.push({ type: 'text', text: notice })
  }
  return output
}
