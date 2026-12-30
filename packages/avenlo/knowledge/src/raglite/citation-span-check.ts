/**
 * Contextual sentence-level verification for numeric, date, version, and code claims against evidence.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/citation-span-check
 */

import {
  ANAPHORIC_SENTENCE_START_RE,
  ASCII_CONTEXT_WORD_RE,
  CLAUSE_SPLIT_RE,
  CONTEXT_EN_STOPWORDS,
  CONTEXT_HAN_SKIP_PATTERN,
  CONTEXT_HAN_SKIP_WORDS,
  CONTEXT_HAN_STOPCHARS,
  expandCanonicalDateSubKeys,
  extractAnswerSpanTokens,
  type ExtractedSpanToken,
  GFM_DELIM_LINE_RE,
  HAN_CONTEXT_RUN_RE,
  isTokenSupportedByEvidence,
  MD_HEADING_LINE_RE,
  type PreparedEvidenceText,
  prepareEvidenceText,
  primaryDateKey,
  SKIP_CITATION_LOCATOR_PATTERNS,
  type SpanTokenKind,
  splitTextIntoSentences,
  type TextSentenceSpan,
} from './citation-span-check-tokens.ts'

import type { CitationSpanCheckResult } from '../types.ts'
export type { CitationSpanCheckResult }

interface ContextTerm {
  readonly term: string
  readonly strong: boolean
}

interface PreparedEvidenceSentence {
  readonly strictPrepared: PreparedEvidenceText
  readonly contextTerms: ReadonlySet<string>
  readonly strongContextTerms: ReadonlySet<string>
}

function isSurrogatePairAt(source: string, highIndex: number): boolean {
  if (highIndex < 0 || highIndex + 1 >= source.length) return false
  const high = source.charCodeAt(highIndex)
  const low = source.charCodeAt(highIndex + 1)
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff
}

function maskRangesWithSpaces(source: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0 || source.length === 0) return source
  const normalized: Array<[number, number]> = []
  for (const [rawStart, rawEnd] of ranges) {
    let s = Math.max(0, Math.min(source.length, rawStart))
    let e = Math.max(0, Math.min(source.length, rawEnd))
    if (e <= s) continue
    if (s > 0 && isSurrogatePairAt(source, s - 1)) s -= 1
    if (e < source.length && isSurrogatePairAt(source, e - 1)) e += 1
    normalized.push([s, e])
  }
  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const first = normalized[0]
  if (first === undefined) return source
  let out = ''
  let cursor = 0
  let [curStart, curEnd] = first
  for (let i = 1; i < normalized.length; i += 1) {
    const next = normalized[i]
    if (next === undefined) continue
    const [nextStart, nextEnd] = next
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd
    } else {
      out += source.slice(cursor, curStart) + ' '.repeat(curEnd - curStart)
      cursor = curEnd
      curStart = nextStart
      curEnd = nextEnd
    }
  }
  out += source.slice(cursor, curStart) + ' '.repeat(curEnd - curStart) + source.slice(curEnd)
  return out
}

type AnchorTokenKind = 'date' | 'clause' | 'version' | 'code'

interface ContextAnalysis {
  readonly terms: readonly ContextTerm[]
  readonly lexicalTerms: readonly ContextTerm[]
  readonly entityStrongTerms: ReadonlySet<string>
  readonly anchorsByKind: Readonly<Record<AnchorTokenKind, ReadonlySet<string>>>
  readonly hasMeasuredValue: boolean
  readonly tokens: readonly ExtractedSpanToken[]
}

const ANCHOR_TOKEN_KINDS: readonly AnchorTokenKind[] = ['date', 'clause', 'version', 'code']

const PLAIN_CODE_ANCHOR_PATTERNS: readonly RegExp[] = [
  /^[A-Za-z]{2,16}(?:[-/][A-Za-z0-9]{1,16}){0,4}[-/]\d[A-Za-z0-9.-]{0,24}$/u,
  /^[A-Z]{1,4}-\d{2,12}[A-Za-z0-9.-]{0,24}$/u,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u,
  /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u,
  /^(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)$/u,
  /^[A-Z]{3,}$/u,
]

function isAnchorTokenKind(kind: SpanTokenKind): kind is AnchorTokenKind {
  return kind === 'date' || kind === 'clause' || kind === 'version' || kind === 'code'
}

function isMeasuredValueKind(kind: SpanTokenKind): boolean {
  return kind === 'money' || kind === 'percent' || kind === 'number'
}

function canonicalAnchorTerm(token: ExtractedSpanToken): string | undefined {
  switch (token.kind) {
    case 'date': {
      const key = primaryDateKey(token.raw)
      return key === undefined ? undefined : `\u001fdate:${key}`
    }
    case 'clause':
      return `\u001fclause:${token.raw.replace(/\s+/gu, '').toLowerCase()}`
    case 'version': {
      const lowered = token.raw.toLowerCase()
      const core = lowered.startsWith('v') ? lowered.slice(1) : lowered
      return `\u001fver:${core}`
    }
    case 'code':
      return PLAIN_CODE_ANCHOR_PATTERNS.some(pattern => pattern.test(token.raw))
        ? token.raw.toLowerCase()
        : undefined
    case 'money':
    case 'percent':
    case 'number':
      return undefined
  }
}

function analyzeContextTerms(
  rawSlice: string,
  options?: {
    readonly extraExclude?: readonly [number, number]
    readonly includeDateSubKeys?: boolean
  },
): ContextAnalysis {
  const extraExclude = options?.extraExclude
  const includeDateSubKeys = options?.includeDateSubKeys === true
  const tokens = extractAnswerSpanTokens(rawSlice)
  const maskRanges: Array<readonly [number, number]> = []

  for (const skipPattern of SKIP_CITATION_LOCATOR_PATTERNS) {
    skipPattern.lastIndex = 0
    for (const match of rawSlice.matchAll(skipPattern)) {
      maskRanges.push([match.index, match.index + match[0].length])
    }
  }

  const seen = new Map<string, boolean>()
  const lexicalSeen = new Map<string, boolean>()
  const entityStrongTerms = new Set<string>()
  const anchorsByKind: Record<AnchorTokenKind, Set<string>> = {
    date: new Set(),
    clause: new Set(),
    version: new Set(),
    code: new Set(),
  }
  const addTerm = (target: Map<string, boolean>, term: string, strong: boolean): void => {
    const prev = target.get(term)
    if (prev === undefined || (strong && !prev)) {
      target.set(term, strong)
    }
  }

  let hasMeasuredValue = false
  for (const token of tokens) {
    const overlapsExclude = extraExclude !== undefined
      && token.start < extraExclude[1]
      && token.end > extraExclude[0]
    if (isMeasuredValueKind(token.kind)) {
      maskRanges.push([token.start, token.end])
      if (!overlapsExclude) hasMeasuredValue = true
      continue
    }
    if (isAnchorTokenKind(token.kind)) {
      const anchorTerm = canonicalAnchorTerm(token)
      if (anchorTerm === undefined) continue
      maskRanges.push([token.start, token.end])
      if (overlapsExclude) continue
      addTerm(seen, anchorTerm, true)
      anchorsByKind[token.kind].add(anchorTerm)
      if (token.kind === 'code') entityStrongTerms.add(anchorTerm)
      if (token.kind === 'date' && includeDateSubKeys) {
        const key = primaryDateKey(token.raw)
        if (key !== undefined) {
          for (const subKey of expandCanonicalDateSubKeys(key)) {
            addTerm(seen, `\u001fdate:${subKey}`, false)
          }
        }
      }
    }
  }

  if (extraExclude !== undefined) maskRanges.push(extraExclude)
  const masked = maskRangesWithSpaces(rawSlice, maskRanges)

  const addLexicalTerm = (term: string, strong: boolean): void => {
    addTerm(seen, term, strong)
    addTerm(lexicalSeen, term, strong)
    if (strong) entityStrongTerms.add(term)
  }

  ASCII_CONTEXT_WORD_RE.lastIndex = 0
  for (const match of masked.matchAll(ASCII_CONTEXT_WORD_RE)) {
    const rawWord = match[0]
    if (rawWord.length === 1) {
      if (rawWord >= 'A' && rawWord <= 'Z') {
        addLexicalTerm(rawWord.toLowerCase(), true)
      }
      continue
    }
    const lower = rawWord.toLowerCase()
    if (CONTEXT_EN_STOPWORDS.has(lower)) continue
    const strong = /[A-Z]/u.test(rawWord) || /[_-]|\d/u.test(rawWord)
    addLexicalTerm(lower, strong)
  }

  HAN_CONTEXT_RUN_RE.lastIndex = 0
  for (const match of masked.matchAll(HAN_CONTEXT_RUN_RE)) {
    const strippedRun = match[0].replace(CONTEXT_HAN_SKIP_PATTERN, ' ')
    for (const piece of strippedRun.split(' ')) {
      if (piece.length === 0) continue
      const chars = Array.from(piece)
      const standaloneSingleRun = chars.length === 1 && Array.from(match[0]).length === 1
      let segment: string[] = []
      const flushSegment = (): void => {
        if (segment.length === 1 && standaloneSingleRun) {
          const ch = segment[0]
          if (ch !== undefined && !'元页条款项年月日号时分秒次个名位倍折'.includes(ch)) {
            addLexicalTerm(ch, false)
          }
        } else if (segment.length >= 2) {
          const full = segment.join('')
          if (!CONTEXT_HAN_SKIP_WORDS.has(full)) {
            for (let i = 0; i + 1 < segment.length; i += 1) {
              const bg = `${segment[i] ?? ''}${segment[i + 1] ?? ''}`
              if (!CONTEXT_HAN_SKIP_WORDS.has(bg)) {
                addLexicalTerm(bg, false)
              }
            }
          }
        }
        segment = []
      }
      for (const ch of chars) {
        if (CONTEXT_HAN_STOPCHARS.has(ch)) {
          flushSegment()
        } else {
          segment.push(ch)
        }
      }
      flushSegment()
    }
  }

  return {
    terms: [...seen.entries()].map(([term, strong]) => ({ term, strong })),
    lexicalTerms: [...lexicalSeen.entries()].map(([term, strong]) => ({ term, strong })),
    entityStrongTerms,
    anchorsByKind,
    hasMeasuredValue,
    tokens,
  }
}

function isBareAnchorFragment(analysis: ContextAnalysis): boolean {
  return analysis.tokens.length === 1
    && !analysis.hasMeasuredValue
    && analysis.lexicalTerms.length === 0
    && analysis.tokens[0] !== undefined
    && isAnchorTokenKind(analysis.tokens[0].kind)
}

function isSentenceScopePreamble(firstClause: string, restClauses: readonly string[]): boolean {
  const firstAnalysis = analyzeContextTerms(firstClause)
  if (firstAnalysis.hasMeasuredValue || firstAnalysis.tokens.length === 0) return false
  if (!firstAnalysis.tokens.every(token => token.kind === 'clause' || token.kind === 'date')) return false
  const restAnalyses = restClauses.map(clause => analyzeContextTerms(clause))
  for (const kind of ['clause', 'date'] as const) {
    if (firstAnalysis.anchorsByKind[kind].size === 0) continue
    if (restAnalyses.some(analysis => analysis.anchorsByKind[kind].size > 0)) return false
  }
  return true
}

function areKeySetsDistinct(sets: ReadonlyArray<ReadonlySet<string>>): boolean {
  const first = sets[0]
  if (first === undefined) return false
  const firstKey = [...first].sort().join('\0')
  return sets.some(set => [...set].sort().join('\0') !== firstKey)
}

function shouldSplitEvidenceSubClauses(subClauses: readonly string[]): boolean {
  if (subClauses.length < 2) return false
  const analyses = subClauses.map(clause => analyzeContextTerms(clause))

  if (analyses.every(item => item.entityStrongTerms.size > 0)) {
    if (areKeySetsDistinct(analyses.map(item => item.entityStrongTerms))) {
      return true
    }
  }

  for (const kind of ANCHOR_TOKEN_KINDS) {
    const allSubstantiveWithKind = analyses.every(
      item => item.anchorsByKind[kind].size > 0 && !isBareAnchorFragment(item),
    )
    if (allSubstantiveWithKind && areKeySetsDistinct(analyses.map(item => item.anchorsByKind[kind]))) {
      return true
    }
    const valueBoundWithKind = analyses.filter(
      item => item.anchorsByKind[kind].size > 0 && item.hasMeasuredValue,
    )
    if (
      valueBoundWithKind.length >= 2
      && areKeySetsDistinct(valueBoundWithKind.map(item => item.anchorsByKind[kind]))
    ) {
      return true
    }
  }

  const clauseTokenKinds = analyses.map(item => new Set(item.tokens.map(token => token.kind)))
  const firstKinds = clauseTokenKinds[0]
  const allSingleSameKind = firstKinds !== undefined
    && firstKinds.size === 1
    && clauseTokenKinds.every(set => set.size === 1 && [...set][0] === [...firstKinds][0])
  if (allSingleSameKind) {
    const termSets = analyses.map(item => new Set(item.terms.map(term => term.term)))
    if (termSets.every(set => set.size > 0) && areKeySetsDistinct(termSets)) {
      return true
    }
  }

  const termSets = analyses.map(item => new Set(item.terms.map(term => term.term)))
  for (let a = 0; a < termSets.length; a += 1) {
    const setA = termSets[a]
    if (setA === undefined || setA.size === 0) continue
    for (let b = a + 1; b < termSets.length; b += 1) {
      const setB = termSets[b]
      if (setB === undefined || setB.size === 0) continue
      let shared = false
      let diffA = false
      for (const term of setA) {
        if (setB.has(term)) shared = true
        else diffA = true
      }
      let diffB = false
      for (const term of setB) {
        if (!setA.has(term)) {
          diffB = true
          break
        }
      }
      if (shared && diffA && diffB) return true
    }
  }

  return false
}

function buildPreparedEvidenceSentences(evidenceTexts: readonly string[]): {
  readonly sentences: readonly PreparedEvidenceSentence[]
  readonly allTerms: ReadonlySet<string>
} {
  const sentences: PreparedEvidenceSentence[] = []
  const allTerms = new Set<string>()

  for (const raw of evidenceTexts) {
    const rawSentences = splitTextIntoSentences(raw)
    const headingStack: Array<{ readonly level: number; readonly title: string }> = []
    let activeTableHeader: string | undefined

    for (let i = 0; i < rawSentences.length; i += 1) {
      const span = rawSentences[i]
      if (span === undefined) continue
      const headingMatch = MD_HEADING_LINE_RE.exec(span.text)
      if (headingMatch?.[1] !== undefined) {
        const level = headingMatch[1].length
        const title = (headingMatch[2] ?? '').trim()
        while ((headingStack.at(-1)?.level ?? 0) >= level) headingStack.pop()
        if (title.length > 0) headingStack.push({ level, title })
        activeTableHeader = undefined
      }
      const nextText = rawSentences[i + 1]?.text
      if (span.text.includes('|') && nextText !== undefined && GFM_DELIM_LINE_RE.test(nextText)) {
        activeTableHeader = span.text
      } else if (!span.text.includes('|') && !GFM_DELIM_LINE_RE.test(span.text)) {
        activeTableHeader = undefined
      }

      const sharedContextParts: string[] = []
      for (const h of headingStack) sharedContextParts.push(h.title)
      if (activeTableHeader !== undefined && activeTableHeader !== span.text) {
        sharedContextParts.push(activeTableHeader)
      }
      if (i > 0 && ANAPHORIC_SENTENCE_START_RE.test(span.text)) {
        const prev = rawSentences[i - 1]
        if (prev !== undefined) sharedContextParts.push(prev.text)
      }

      const spanTokens = extractAnswerSpanTokens(span.text)
      const subClauses: string[] = []
      if (spanTokens.length >= 2) {
        CLAUSE_SPLIT_RE.lastIndex = 0
        let lastCut = 0
        for (const m of span.text.matchAll(CLAUSE_SPLIT_RE)) {
          const splitAt = m.index
          const splitAfter = splitAt + m[0].length
          if (spanTokens.some(t => t.start < splitAfter && t.end > splitAt)) continue
          const hasLeft = spanTokens.some(t => t.start >= lastCut && t.end <= splitAt)
          const hasRight = spanTokens.some(t => t.start >= splitAfter)
          if (hasLeft && hasRight) {
            const left = span.text.slice(lastCut, splitAt).trim()
            if (left.length === 0 || isBareAnchorFragment(analyzeContextTerms(left))) continue
            subClauses.push(left)
            lastCut = splitAfter
          }
        }
        if (lastCut > 0) {
          const tail = span.text.slice(lastCut).trim()
          if (tail.length > 0) subClauses.push(tail)
        }
      }

      const splitIntoClauses = shouldSplitEvidenceSubClauses(subClauses)
      const targets = splitIntoClauses ? subClauses : [span.text]
      const preambleContext = splitIntoClauses
        && subClauses.length >= 2
        && subClauses[0] !== undefined
        && isSentenceScopePreamble(subClauses[0], subClauses.slice(1))
        ? subClauses[0]
        : undefined
      for (let unitIdx = 0; unitIdx < targets.length; unitIdx += 1) {
        const unitText = targets[unitIdx]
        if (unitText === undefined) continue
        const unitSharedParts = preambleContext !== undefined && unitIdx > 0
          ? [preambleContext, ...sharedContextParts]
          : sharedContextParts
        const { terms } = analyzeContextTerms([unitText, ...unitSharedParts].join('\n'), {
          includeDateSubKeys: true,
        })
        const contextTerms = new Set<string>()
        const strongContextTerms = new Set<string>()
        for (const item of terms) {
          contextTerms.add(item.term)
          allTerms.add(item.term)
          if (item.strong) strongContextTerms.add(item.term)
        }

        sentences.push({
          strictPrepared: prepareEvidenceText(unitText),
          contextTerms,
          strongContextTerms,
        })
      }
    }
  }

  return { sentences, allTerms }
}

function resolveTokenClauseText(
  answerText: string,
  sent: TextSentenceSpan,
  token: ExtractedSpanToken,
  sentenceTokens: readonly ExtractedSpanToken[],
): { readonly slice: string; readonly tokenStartInSlice: number; readonly tokenEndInSlice: number } {
  const sentSlice = answerText.slice(sent.start, sent.end)
  const localTokenStart = token.start - sent.start
  const localTokenEnd = token.end - sent.start
  if (sentenceTokens.length <= 1) {
    return { slice: sentSlice, tokenStartInSlice: localTokenStart, tokenEndInSlice: localTokenEnd }
  }
  CLAUSE_SPLIT_RE.lastIndex = 0
  let clauseStart = 0
  let clauseEnd = sentSlice.length
  for (const match of sentSlice.matchAll(CLAUSE_SPLIT_RE)) {
    const splitAt = sent.start + match.index
    const splitAfter = splitAt + match[0].length
    if (sentenceTokens.some(item => item.start < splitAfter && item.end > splitAt)) continue
    const hasLeftToken = sentenceTokens.some(item => item.start >= sent.start + clauseStart && item.end <= splitAt)
    const hasRightToken = sentenceTokens.some(item => item.start >= splitAfter)
    if (!hasLeftToken || !hasRightToken) continue
    const leftText = sentSlice.slice(clauseStart, match.index).trim()
    if (leftText.length > 0 && isBareAnchorFragment(analyzeContextTerms(leftText))) continue
    if (splitAfter <= token.start) {
      clauseStart = match.index + match[0].length
    } else if (splitAt >= token.end) {
      const rightText = sentSlice.slice(match.index + match[0].length).trim()
      if (rightText.length > 0 && isBareAnchorFragment(analyzeContextTerms(rightText))) continue
      clauseEnd = match.index
      break
    }
  }
  return {
    slice: sentSlice.slice(clauseStart, clauseEnd),
    tokenStartInSlice: localTokenStart - clauseStart,
    tokenEndInSlice: localTokenEnd - clauseStart,
  }
}

function isOccurrenceSupportedInContext(
  token: ExtractedSpanToken,
  clauseTerms: readonly ContextTerm[],
  evSentence: PreparedEvidenceSentence,
  allEvidenceTerms: ReadonlySet<string>,
): boolean {
  if (!isTokenSupportedByEvidence(token, evSentence.strictPrepared)) {
    return false
  }
  if (clauseTerms.length === 0) return true

  const matched = clauseTerms.filter(item => evSentence.contextTerms.has(item.term))
  if (matched.length === 0) return false

  const inCorpus = clauseTerms.filter(item => allEvidenceTerms.has(item.term))
  if (inCorpus.length > 0) {
    if (inCorpus.some(item => item.strong && !evSentence.contextTerms.has(item.term))) {
      return false
    }
    const matchedInCorpus = inCorpus.filter(item => evSentence.contextTerms.has(item.term))
    if (matchedInCorpus.length / inCorpus.length < 0.8) {
      return false
    }
  }

  if (token.kind !== 'code' && inCorpus.length < 2) {
    const clauseTermSet = new Set(clauseTerms.map(item => item.term))
    const hasUnmatchedStrong = clauseTerms.some(item => item.strong && !allEvidenceTerms.has(item.term))
    const evHasDistinctStrong = [...evSentence.strongContextTerms].some(term => !clauseTermSet.has(term))
    if (hasUnmatchedStrong && evHasDistinctStrong) {
      return false
    }
  }

  return true
}

/**
 * Deterministically verify that critical numeric values (percentages, dates, versions, monetary amounts, numbers)
 * and code/clause identifiers in an answer are supported by matching entity/sentence context in evidence passages.
 * Runs in milliseconds with zero LLM calls or external dependencies.
 * @param answerText - Candidate answer text to inspect for grounded facts.
 * @param evidenceTexts - Retrieved source evidence passages to verify against.
 * @returns Grounding verification flag along with matched and unsupported distinct tokens.
 */
export function verifyCitationSpans(
  answerText: string,
  evidenceTexts: readonly string[],
): CitationSpanCheckResult {
  const occurrences = extractAnswerSpanTokens(answerText)
  if (occurrences.length === 0) {
    return { verified: true, matchedTokens: [], unsupportedTokens: [] }
  }

  const { sentences: evSentences, allTerms: allEvidenceTerms } = buildPreparedEvidenceSentences(evidenceTexts)
  const answerSentences = splitTextIntoSentences(answerText)
  const orderedKeys: string[] = []
  const rawByKey = new Map<string, string>()
  const supportedByKey = new Map<string, boolean>()

  for (const token of occurrences) {
    const key = `${token.kind}\0${token.raw}`
    if (!rawByKey.has(key)) {
      orderedKeys.push(key)
      rawByKey.set(key, token.raw)
    }
    const containingSentence = answerSentences.find(
      sent => token.start >= sent.start && token.start < sent.end,
    ) ?? { start: 0, end: answerText.length, text: answerText }
    const siblingTokens = occurrences.filter(
      item => item.start >= containingSentence.start && item.start < containingSentence.end,
    )
    const { slice, tokenStartInSlice, tokenEndInSlice } = resolveTokenClauseText(
      answerText,
      containingSentence,
      token,
      siblingTokens,
    )
    const { terms: clauseTerms } = analyzeContextTerms(slice, {
      extraExclude: [tokenStartInSlice, tokenEndInSlice],
    })
    const supported = evSentences.some(evSent =>
      isOccurrenceSupportedInContext(token, clauseTerms, evSent, allEvidenceTerms),
    )
    const prev = supportedByKey.get(key)
    supportedByKey.set(key, prev === undefined ? supported : (prev && supported))
  }

  const matchedTokens: string[] = []
  const unsupportedTokens: string[] = []
  for (const key of orderedKeys) {
    const raw = rawByKey.get(key)
    if (raw === undefined) continue
    if (supportedByKey.get(key) === true) {
      matchedTokens.push(raw)
    } else {
      unsupportedTokens.push(raw)
    }
  }

  return {
    verified: unsupportedTokens.length === 0,
    matchedTokens,
    unsupportedTokens,
  }
}
