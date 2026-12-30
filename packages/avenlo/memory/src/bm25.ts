/**
 * Mneme BM25 词法检索移植；不依赖其后端，不提供语义检索。
 * Source: slow-stack/mneme d9947ec81907e4c9feb6fb1ce1d5b22e970ba4d5,
 * dsh-mneme/src/search/bm25.js. Copyright (c) 2026 Modusensus, MIT.
 * 完整许可见包内 THIRD_PARTY_NOTICES.md；此处增加类型、NFKC/Han 扩展、中文停用虚词过滤与最低相关性门槛。
 */

/** 带权重的词法切分项。 */
export interface WeightedToken {
  /** 归一化词项（中文单字带 `u:` 前缀）。 */
  readonly term: string
  /** 词项参与 BM25 的权重。 */
  readonly weight: number
}

/** 高频中文停用虚词集合；多字中文查询与索引单字回退时剔除，防止纯虚词碰撞污染排名。 */
export const STOP_HAN_CHARS: ReadonlySet<string> = new Set(
  Array.from('的了是在我有你他她它这那和与或都也就还把被让给向从到对为着过吗呢吧啊哦呀什怎哪谁几多少很太更最不没别么'),
)

/** 文档进入词法排序前的最低原始 BM25 得分门槛（不含偏好加权），拦截纯虚词或极弱偶然单字碰撞。 */
export const MIN_BM25_SCORE = 0.35

/** 高频英文停用词集合（供 BM25 切分与总览词法查询共享，防止纯功能词污染排名）。 */
export const STOP_EN_WORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as',
  'it', 'its', 'this', 'that', 'these', 'those', 'my', 'your', 'our',
  'we', 'me', 'you', 'what', 'how', 'why', 'when', 'where', 'which', 'who',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'have', 'has', 'had', 'and', 'or', 'but', 'if', 'then', 'about', 'into',
])

const SYNONYMS: Readonly<Record<string, string>> = {
  k8s: 'kubernetes',
  ts: 'typescript',
  js: 'javascript',
  py: 'python',
  golang: 'go',
  postgres: 'postgresql',
  nvim: 'neovim',
  prefs: 'preference',
  pref: 'preference',
  dp: '动态规划',
  api: '接口',
}

const HAN_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  美式: ['咖啡'],
  拿铁: ['咖啡'],
  黑咖: ['咖啡'],
  深色: ['暗黑', '暗色'],
  暗黑: ['深色'],
  暗色: ['深色'],
  亮色: ['浅色'],
  浅色: ['亮色'],
  偏好: ['喜欢'],
  喜欢: ['偏好'],
  错题: ['错因', '薄弱'],
  错因: ['错题'],
  规范: ['约定', '规则'],
  接口: ['api', '路由'],
  积分: ['微积分'],
}

const FULLWIDTH_OR_COMPAT_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u
const HAS_MATH_OR_CODE_SYM_RE = /[α-ωΑ-Ω∫∑∏√∞≤≥≠≈]|=>|->|::/u
const HAS_HAN_RE = /\p{Script_Extensions=Han}/u

function pushSynonymTokens(tokens: WeightedToken[], syn: string, weight: number, isQuery: boolean): void {
  if (!HAS_HAN_RE.test(syn)) {
    tokens.push({ term: syn, weight })
    return
  }
  for (const run of syn.match(/\p{Script_Extensions=Han}+/gu) ?? []) {
    const chars = Array.from(run)
    if (chars.length === 1) {
      const ch = chars[0]
      if (ch !== undefined && !STOP_HAN_CHARS.has(ch)) {
        tokens.push({ term: `u:${ch}`, weight: weight * (isQuery ? 1.0 : 0.35) })
      }
      continue
    }
    const bigrams: string[] = []
    for (let i = 0; i < chars.length - 1; i += 1) {
      const first = chars[i]
      const second = chars[i + 1]
      if (first === undefined || second === undefined) continue
      if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) continue
      bigrams.push(`${first}${second}`)
    }
    const scale = bigrams.length > 1 ? weight / Math.sqrt(bigrams.length) : weight
    const uniWeight = scale * (isQuery ? 0.25 : 0.35)
    for (const ch of chars) {
      if (!STOP_HAN_CHARS.has(ch)) tokens.push({ term: `u:${ch}`, weight: uniWeight })
    }
    for (const bigram of bigrams) tokens.push({ term: bigram, weight: scale })
  }
}

function tokenizeWeighted(rawText: string, isQuery: boolean): WeightedToken[] {
  const text = FULLWIDTH_OR_COMPAT_RE.test(rawText) ? rawText.normalize('NFKC') : rawText
  const tokens: WeightedToken[] = []
  const normalized = (text.includes('+') || text.includes('#') || text.includes('.'))
    ? text
      .replace(/(?<![a-z0-9_])c\+\+/giu, ' cpp cplusplus ')
      .replace(/(?<![a-z0-9_])c#/giu, ' csharp ')
      .replace(/(?<![a-z0-9_])f#/giu, ' fsharp ')
      .replace(/\.net\b/giu, ' dotnet ')
    : text

  for (const rawRun of normalized.match(/[A-Za-z0-9_.+-]+/gu) ?? []) {
    const cleaned = rawRun.replace(/^[.+-]+|[.+-]+$/gu, '')
    if (!cleaned) continue
    const lower = cleaned.toLowerCase()
    if (STOP_EN_WORDS.has(lower)) continue
    tokens.push({ term: lower, weight: 1.0 })
    const syn = SYNONYMS[lower]
    if (syn !== undefined) pushSynonymTokens(tokens, syn, 0.7, isQuery)

    const parts = cleaned
      .replace(/([a-z])([A-Z])/gu, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
      .replace(/([A-Za-z])([0-9])/gu, '$1 $2')
      .replace(/([0-9])([A-Za-z])/gu, '$1 $2')
      .split(/[_.\s+-]+/gu)
      .map(part => part.toLowerCase())
      .filter(part => part.length > 0 && !STOP_EN_WORDS.has(part))
    if (parts.length > 1) {
      for (const part of parts) {
        if (part !== lower) {
          tokens.push({ term: part, weight: 0.85 })
          const partSyn = SYNONYMS[part]
          if (partSyn !== undefined) pushSynonymTokens(tokens, partSyn, 0.65, isQuery)
        }
      }
    }
  }

  // 保留数学希腊字母与关键运算/代码符号，支持高数/算法/C++/Rust 精确检索。
  if (HAS_MATH_OR_CODE_SYM_RE.test(text)) {
    for (const sym of text.match(/[α-ωΑ-Ω∫∑∏√∞≤≥≠≈]|=>|->|::/gu) ?? []) {
      tokens.push({ term: `sym:${sym}`, weight: 0.9 })
    }
  }

  for (const run of text.match(/\p{Script_Extensions=Han}+/gu) ?? []) {
    const chars = Array.from(run)
    if (chars.length === 1) {
      const ch = chars[0]
      if (ch !== undefined && !STOP_HAN_CHARS.has(ch)) {
        tokens.push({ term: `u:${ch}`, weight: isQuery ? 1.0 : 0.35 })
      }
      continue
    }
    const unigramWeight = isQuery ? 0.25 : 0.35
    for (const ch of chars) {
      if (!STOP_HAN_CHARS.has(ch)) {
        tokens.push({ term: `u:${ch}`, weight: unigramWeight })
      }
    }
    for (let i = 0; i < chars.length - 1; i++) {
      const first = chars[i]
      const second = chars[i + 1]
      if (first === undefined || second === undefined) continue
      if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) continue
      const bigram = `${first}${second}`
      tokens.push({ term: bigram, weight: 1.0 })
      const hanSyns = HAN_SYNONYMS[bigram]
      if (hanSyns !== undefined) {
        for (const syn of hanSyns) {
          pushSynonymTokens(tokens, syn, 0.7, isQuery)
        }
      }
    }
  }
  return tokens
}

/**
 * 预计算单条记忆正文的文档侧加权 BM25 词项数组（含 NFKC 归一化、英文子词、汉字二元词与去停用虚词单字）。
 * @param text - 待索引的记忆正文。
 * @returns 只读加权词项切片，可按记忆版本安全缓存复用。
 */
export function prepareBM25Tokens(text: string): readonly WeightedToken[] {
  return Object.freeze(tokenizeWeighted(text, false))
}

const K1 = 1.5 // Mneme term-frequency saturation
const B = 0.75 // Mneme length normalization

/**
 * 计算指定有效语料规模下单个唯一词项（`occurrences = 1`）的平滑 BM25 IDF 上界，
 * 与 {@link createBM25ScoredIndex} 共享 `smoothedDocs = Math.max(count, occurrences + 2)` 公式。
 * @param corpusSize - 当前可见有效记忆条数。
 * @returns 单唯一词项 IDF 值。
 */
export function computeBM25SingleTermIdf(corpusSize: number): number {
  const count = Number.isFinite(corpusSize) && corpusSize > 0 ? Math.trunc(corpusSize) : 0
  const smoothedDocs = Math.max(count, 3)
  return Math.log((smoothedDocs - 1 + 0.5) / (1 + 0.5) + 1)
}

/**
 * 按调用方提供的当前快照建立带原始得分的加权 BM25 检索器（供 MemGAS 得分比/熵门控与 2-hop PPR 融合使用）。
 * @param documents - 参与倒排索引构建的加权文档集合。
 * @returns 接收查询字符串并返回按综合得分降序排列结果的检索函数。
 */
export function createBM25ScoredIndex<T extends { content: string; boost?: number; tokens?: readonly WeightedToken[] }>(
  documents: readonly T[],
): (query: string) => { readonly document: T; readonly score: number; readonly lexicalScore: number }[] {
  const count = documents.length
  const postings = new Map<string, { readonly docIdx: number; readonly tf: number }[]>()
  const docLengths = new Float64Array(count)
  const docBoostBonus = new Float64Array(count)
  let totalLength = 0

  for (let docIdx = 0; docIdx < count; docIdx += 1) {
    const document = documents[docIdx]
    if (document === undefined) continue
    const tokens = document.tokens ?? tokenizeWeighted(document.content, false)
    const frequency = new Map<string, number>()
    let nonUniLength = 0
    let allLength = 0
    for (const token of tokens) {
      const prev = frequency.get(token.term)
      frequency.set(token.term, prev === undefined ? token.weight : prev + token.weight)
      allLength += token.weight
      if (!token.term.startsWith('u:')) nonUniLength += token.weight
    }
    const docLength = nonUniLength || allLength
    docLengths[docIdx] = docLength
    totalLength += docLength

    const boost = Math.max(0, document.boost ?? 0)
    if (boost > 0) docBoostBonus[docIdx] = Math.log1p(boost) * 0.25

    for (const [term, tf] of frequency.entries()) {
      let list = postings.get(term)
      if (list === undefined) {
        list = []
        postings.set(term, list)
      }
      list.push({ docIdx, tf })
    }
  }

  const averageLength = (count ? totalLength / count : 0) || 1
  const docNorms = new Float64Array(count)
  for (let i = 0; i < count; i += 1) {
    const len = docLengths[i] ?? 0
    docNorms[i] = len ? K1 * (1 - B + B * (len / averageLength)) : K1
  }

  const scores = new Float64Array(count)
  const seenStamp = new Uint32Array(count)
  let currentStamp = 0

  return (query) => {
    const queryTokens = tokenizeWeighted(query, true)
    if (!queryTokens.length || !count) return []
    const uniqueQuery = new Map<string, number>()
    for (const qt of queryTokens) {
      const prev = uniqueQuery.get(qt.term)
      uniqueQuery.set(qt.term, prev === undefined ? qt.weight : Math.max(prev, qt.weight))
    }

    currentStamp += 1
    if (currentStamp === 0xffffffff) {
      seenStamp.fill(0)
      currentStamp = 1
    }

    const touched: number[] = []
    for (const [term, queryWeight] of uniqueQuery) {
      const postingList = postings.get(term)
      if (postingList === undefined) continue
      const occurrences = postingList.length
      const smoothedDocs = Math.max(count, occurrences + 2)
      const idf = Math.log((smoothedDocs - occurrences + 0.5) / (occurrences + 0.5) + 1)
      const queryIdf = queryWeight * idf
      for (const posting of postingList) {
        const tf = posting.tf
        if (!tf) continue
        const docIdx = posting.docIdx
        if (seenStamp[docIdx] !== currentStamp) {
          seenStamp[docIdx] = currentStamp
          scores[docIdx] = 0
          touched.push(docIdx)
        }
        const norm = docNorms[docIdx] ?? K1
        scores[docIdx] = (scores[docIdx] ?? 0) + queryIdf * ((tf * (K1 + 1)) / (tf + norm))
      }
    }

    if (touched.length === 0) return []
    const results: { readonly document: T; readonly score: number; readonly lexicalScore: number; readonly docIdx: number }[] = []
    for (const docIdx of touched) {
      const lexicalScore = scores[docIdx] ?? 0
      scores[docIdx] = 0
      if (lexicalScore < MIN_BM25_SCORE) continue
      const document = documents[docIdx]
      if (document === undefined) continue
      results.push({
        document,
        score: lexicalScore + (docBoostBonus[docIdx] ?? 0),
        lexicalScore,
        docIdx,
      })
    }
    results.sort((a, b) => b.score - a.score || a.docIdx - b.docIdx)
    return results.map(({ document, score, lexicalScore }) => ({ document, score, lexicalScore }))
  }
}

/**
 * 按调用方提供的当前快照建立加权 BM25 检索器，支持传入预计算的 `tokens` 避免重复分词。
 * @param documents - 已过滤的有效文档；`content` 为参与分词的正文，`boost` 为可选偏好加权，`tokens` 为可选预分词缓存。
 * @returns 按 BM25 融合偏好权重降序检索的函数；同分保留输入顺序，仅返回原始 BM25 得分达到 `MIN_BM25_SCORE` 的文档。
 */
export function createBM25Index<T extends { content: string; boost?: number; tokens?: readonly WeightedToken[] }>(
  documents: readonly T[],
): (query: string) => T[] {
  const scoredSearch = createBM25ScoredIndex(documents)
  return query => scoredSearch(query).map(row => row.document)
}
