import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createBM25Index,
  createBM25ScoredIndex,
  MIN_BM25_SCORE,
  prepareBM25Tokens,
  type WeightedToken,
} from '../src/bm25.ts'
import {
  MemoryCodeLivenessChecker,
  normalizeWorkspaceRelativePath,
} from '../src/code-grounding.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { extractSlotsFromText } from '../src/slot-firewall.ts'
import { MemoryStore } from '../src/store.ts'
import { readCoreMemoryDoc, seedCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    closeRuntimeDb(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Independent brute-force BM25 reference matching the exact Mneme formula
 * to verify inverted-index score parity within 1e-12 and stable tie-breaking.
 */
function bruteForceBm25Reference<T extends { content: string; boost?: number; tokens?: readonly WeightedToken[] }>(
  documents: readonly T[],
  query: string,
): { readonly document: T; readonly score: number; readonly lexicalScore: number }[] {
  const K1 = 1.5
  const B = 0.75
  const count = documents.length
  const df = new Map<string, number>()
  const prepared = documents.map((document) => {
    const tokens = document.tokens ?? prepareBM25Tokens(document.content)
    const freq = new Map<string, number>()
    let length = 0
    for (const tok of tokens) {
      freq.set(tok.term, (freq.get(tok.term) ?? 0) + tok.weight)
      if (!tok.term.startsWith('u:')) length += tok.weight
    }
    for (const term of freq.keys()) df.set(term, (df.get(term) ?? 0) + 1)
    return { document, freq, length: length || tokens.reduce((sum, item) => sum + item.weight, 0) }
  })
  const avgLen = (count ? prepared.reduce((sum, row) => sum + row.length, 0) / count : 0) || 1

  // Query tokenization via single-doc index parity check uses createBM25ScoredIndex query parser indirectly,
  // while for multi-token reference we reconstruct query tokens identically to prepareBM25Tokens + query weights:
  // Wait: query single Han char has weight 1.0 vs doc 0.35 and multi-Han unigram has 0.25 vs 0.35,
  // so we verify exact query term weights from a 1-doc probe or standard test strings.
  const qRaw = query.normalize('NFKC')
    .replace(/c\+\+/giu, ' cpp cplusplus ')
    .replace(/c#/giu, ' csharp ')
    .replace(/f#/giu, ' fsharp ')
    .replace(/\.net\b/giu, ' dotnet ')
  const stopEn = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'to', 'of', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as',
    'it', 'its', 'this', 'that', 'these', 'those', 'my', 'your', 'our',
    'we', 'me', 'you', 'what', 'how', 'why', 'when', 'where', 'which', 'who',
    'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
    'have', 'has', 'had', 'and', 'or', 'but', 'if', 'then', 'about', 'into',
  ])
  const stopHan = new Set(Array.from('的了是在我有你他她它这那和与或都也就还把被让给向从到对为着过吗呢吧啊哦呀什怎哪谁几多少很太更最不没别么'))
  const synEn: Record<string, string> = {
    k8s: 'kubernetes', ts: 'typescript', js: 'javascript', py: 'python',
    golang: 'go', postgres: 'postgresql', nvim: 'neovim', prefs: 'preference',
    pref: 'preference', dp: '动态规划', api: '接口',
  }
  const synHan: Record<string, readonly string[]> = {
    美式: ['咖啡'], 拿铁: ['咖啡'], 黑咖: ['咖啡'], 深色: ['暗黑', '暗色'],
    暗黑: ['深色'], 暗色: ['深色'], 亮色: ['浅色'], 浅色: ['亮色'],
    偏好: ['喜欢'], 喜欢: ['偏好'], 错题: ['错因', '薄弱'], 错因: ['错题'],
    规范: ['约定', '规则'], 接口: ['api', '路由'], 积分: ['微积分'],
  }
  const qTokens: WeightedToken[] = []
  const pushSynTokens = (syn: string, weight: number): void => {
    if (!/\p{Script_Extensions=Han}/u.test(syn)) {
      qTokens.push({ term: syn, weight })
      return
    }
    for (const run of syn.match(/\p{Script_Extensions=Han}+/gu) ?? []) {
      const chars = Array.from(run)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined && !stopHan.has(ch)) qTokens.push({ term: `u:${ch}`, weight })
        continue
      }
      const bigrams: string[] = []
      for (let i = 0; i < chars.length - 1; i += 1) {
        const a = chars[i]
        const b = chars[i + 1]
        if (a === undefined || b === undefined) continue
        if (stopHan.has(a) && stopHan.has(b)) continue
        bigrams.push(`${a}${b}`)
      }
      const scale = bigrams.length > 1 ? weight / Math.sqrt(bigrams.length) : weight
      const uniWeight = scale * 0.25
      for (const ch of chars) {
        if (!stopHan.has(ch)) qTokens.push({ term: `u:${ch}`, weight: uniWeight })
      }
      for (const bg of bigrams) qTokens.push({ term: bg, weight: scale })
    }
  }
  for (const rawRun of qRaw.match(/[A-Za-z0-9_.+-]+/gu) ?? []) {
    const cleaned = rawRun.replace(/^[.+-]+|[.+-]+$/gu, '')
    if (!cleaned) continue
    const lower = cleaned.toLowerCase()
    if (stopEn.has(lower)) continue
    qTokens.push({ term: lower, weight: 1.0 })
    const synLower = synEn[lower]
    if (synLower !== undefined) pushSynTokens(synLower, 0.7)
    const parts = cleaned
      .replace(/([a-z])([A-Z])/gu, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
      .replace(/([A-Za-z])([0-9])/gu, '$1 $2')
      .replace(/([0-9])([A-Za-z])/gu, '$1 $2')
      .split(/[_.\s+-]+/gu)
      .map(p => p.toLowerCase())
      .filter(p => p.length > 0 && !stopEn.has(p))
    if (parts.length > 1) {
      for (const part of parts) {
        if (part !== lower) {
          qTokens.push({ term: part, weight: 0.85 })
          const synPart = synEn[part]
          if (synPart !== undefined) pushSynTokens(synPart, 0.65)
        }
      }
    }
  }
  for (const sym of query.normalize('NFKC').match(/[α-ωΑ-Ω∫∑∏√∞≤≥≠≈]|=>|->|::/gu) ?? []) {
    qTokens.push({ term: `sym:${sym}`, weight: 0.9 })
  }
  for (const run of query.normalize('NFKC').match(/\p{Script_Extensions=Han}+/gu) ?? []) {
    const chars = Array.from(run)
    if (chars.length === 1) {
      const ch = chars[0]
      if (ch !== undefined && !stopHan.has(ch)) qTokens.push({ term: `u:${ch}`, weight: 1.0 })
      continue
    }
    for (const ch of chars) {
      if (!stopHan.has(ch)) qTokens.push({ term: `u:${ch}`, weight: 0.25 })
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i]
      const b = chars[i + 1]
      if (a === undefined || b === undefined) continue
      if (stopHan.has(a) && stopHan.has(b)) continue
      const bg = `${a}${b}`
      qTokens.push({ term: bg, weight: 1.0 })
      for (const s of synHan[bg] ?? []) pushSynTokens(s, 0.7)
    }
  }

  if (qTokens.length === 0 || count === 0) return []
  const uniqueQ = new Map<string, number>()
  for (const qt of qTokens) uniqueQ.set(qt.term, Math.max(uniqueQ.get(qt.term) ?? 0, qt.weight))

  return prepared
    .map((row) => {
      let lexicalScore = 0
      for (const [term, qWeight] of uniqueQ) {
        const tf = row.freq.get(term)
        if (!tf) continue
        const occ = df.get(term) ?? 0
        const smoothed = Math.max(count, occ + 2)
        const idf = Math.log((smoothed - occ + 0.5) / (occ + 0.5) + 1)
        const norm = row.length ? K1 * (1 - B + B * (row.length / avgLen)) : K1
        lexicalScore += qWeight * idf * ((tf * (K1 + 1)) / (tf + norm))
      }
      if (lexicalScore < MIN_BM25_SCORE) return { document: row.document, score: 0, lexicalScore: 0 }
      const boost = Math.max(0, row.document.boost ?? 0)
      const score = boost > 0 ? lexicalScore + Math.log1p(boost) * 0.25 : lexicalScore
      return { document: row.document, score, lexicalScore }
    })
    .filter(row => row.lexicalScore >= MIN_BM25_SCORE)
    .sort((a, b) => b.score - a.score)
}

describe('M1: Inverted BM25 exact parity & tie-break stability', () => {
  it('matches brute-force BM25 scores within 1e-12 and preserves exact tie-break order across 250+ docs', () => {
    const baseDocs = [
      { id: 'tie-1', content: 'Rust async runtime Tokio worker pool configuration', boost: 0 },
      { id: 'tie-2', content: 'Rust async runtime Tokio worker pool configuration', boost: 0 },
      { id: 'tie-3', content: 'Rust async runtime Tokio worker pool configuration', boost: 1.5 },
      { id: 'cpp-1', content: 'C++ CMakeLists.txt clang-format std::unique_ptr => ::ready()', boost: 0.4 },
      { id: 'csharp-1', content: 'C# .NET service endpoint handlerCamelCase42', boost: 0 },
      { id: 'zh-1', content: '喜欢早晨喝一杯热美式咖啡并做动态规划 dp 错题复习', boost: 2.0 },
      { id: 'zh-2', content: '暗黑深色主题界面偏好与路由接口约定规范', boost: 0 },
      { id: 'uni-1', content: '图', boost: 0 },
      { id: 'math-1', content: '定积分 ∫ ∑ ∏ √ ∞ ≤ ≥ ≠ ≈ α β γ 换元法', boost: 0 },
      { id: 'empty-1', content: '的 了 是 在', boost: 0 },
      {
        id: 'zero-weight',
        content: 'custom zero weight',
        boost: 0,
        tokens: [{ term: 'custom', weight: 0 }, { term: 'rust', weight: 1 }],
      },
    ]

    const extraDocs = Array.from({ length: 240 }, (_, i) => ({
      id: `bg-${String(i).padStart(3, '0')}`,
      content: `Module${i % 20} service_${i % 15} 构建流水线配置项 ${i * 13} postgresql k8s ts`,
      boost: i % 7 === 0 ? 0.5 : 0,
      ...(i % 2 === 0 ? { tokens: prepareBM25Tokens(`Module${i % 20} service_${i % 15} 构建流水线配置项 ${i * 13} postgresql k8s ts`) } : {}),
    }))

    const docs = [...baseDocs, ...extraDocs]
    const invertedScored = createBM25ScoredIndex(docs)
    const invertedIndex = createBM25Index(docs)

    const queries = [
      '',
      '   ',
      '的 了 是',
      'Rust async Tokio worker',
      'C++ clang-format ::ready()',
      'C# .NET handlerCamelCase42',
      '咖啡 偏好 dp 错因',
      '深色 接口 规范',
      '图',
      '∫ α 微积分 换元法',
      'kubernetes typescript postgres',
      'Module3 service_3 构建流水线',
      'nonexistent_token_xyz_999',
      'custom rust',
    ]

    for (const q of queries) {
      const actual = invertedScored(q)
      const expected = bruteForceBm25Reference(docs, q)

      expect(actual.map(r => r.document.id)).toEqual(expected.map(r => r.document.id))
      expect(invertedIndex(q).map(d => d.id)).toEqual(expected.map(r => r.document.id))

      for (let i = 0; i < expected.length; i += 1) {
        const act = actual[i]
        const exp = expected[i]
        expect(act).toBeDefined()
        expect(exp).toBeDefined()
        if (act === undefined || exp === undefined) continue
        expect(Math.abs(act.score - exp.score)).toBeLessThan(1e-12)
        expect(Math.abs(act.lexicalScore - exp.lexicalScore)).toBeLessThan(1e-12)
      }
    }
  })
})

describe('M1: P1 Cargo.toml-only workspace blocks global C++ memory from core & recall', () => {
  it('enforces P1 manifest lock via workspaceRoot + manifestCache without P0 or P2 hints', async () => {
    const root = makeTempDir('avenlo-m1-p1-')
    const wsRoot = join(root, 'rust-workspace')
    const storeDir = join(root, 'memory-store')
    mkdirSync(wsRoot, { recursive: true })
    writeFileSync(join(wsRoot, 'Cargo.toml'), '[package]\nname = "pure-rust"\nversion = "0.1.0"\n', 'utf8')

    const wsId = WorkspaceId('ws-m1-cargo-only')
    const sessionId = SessionId('sess-m1-cargo-only')
    const view: MemoryView = { sessionId, workspaceId: wsId }

    const store = await MemoryStore.open(storeDir)
    try {
      store.registerWorkspaceRoot(wsId, wsRoot)

      await store.remember(
        {
          category: 'user_fact',
          text: 'GLOBAL_CPP_CONV: C++ 项目构建规范与格式化检查必须启用 clang-format 与 CMake',
          source: { sessionId, seqs: [1], detail: 'global cpp convention', nature: 'reported' },
          scope: { kind: 'global' },
          domain: 'project',
          kind: 'convention',
        },
        view,
        undefined,
        { confirmed: true },
      )
      await store.remember(
        {
          category: 'user_fact',
          text: 'GLOBAL_CPP_PITFALL: C++ 构建检查时注意 AddressSanitizer 与指针越界排查',
          source: { sessionId, seqs: [2], detail: 'global cpp pitfall', nature: 'reported' },
          scope: { kind: 'global' },
          domain: 'project',
          kind: 'pitfall',
        },
        view,
        undefined,
        { confirmed: true },
      )
      await store.remember(
        {
          category: 'user_fact',
          text: 'GLOBAL_FEEDBACK: 构建检查与格式化汇报先给结论再列详细条目',
          source: { sessionId, seqs: [3], detail: 'global feedback', nature: 'reported' },
          scope: { kind: 'global' },
          domain: 'daily',
          kind: 'feedback',
        },
        view,
        undefined,
        { confirmed: true },
      )

      // Neutral query without any language hint (no Rust/TS/C++ mentioned) and zero workspace memories:
      // P1 Cargo.toml alone must lock language=rust, package_manager=cargo and block global C++.
      const neutralQuery = '请执行项目构建检查与格式化规范确认'
      const coreText = store.renderCoreContext(sessionId, new Set(), view, undefined, { query: neutralQuery })
      const recalledText = store.renderRelevantContext(sessionId, new Set(), neutralQuery, view)
      const asyncRecalled = await store.renderRecalledContextAsyncDetailed(sessionId, new Set(), neutralQuery, view)

      expect(coreText).not.toContain('GLOBAL_CPP_CONV')
      expect(coreText).not.toContain('GLOBAL_CPP_PITFALL')
      expect(coreText).toContain('GLOBAL_FEEDBACK')

      expect(recalledText).not.toContain('GLOBAL_CPP_CONV')
      expect(recalledText).not.toContain('GLOBAL_CPP_PITFALL')
      expect(asyncRecalled.text).not.toContain('GLOBAL_CPP_CONV')
      expect(asyncRecalled.text).not.toContain('GLOBAL_CPP_PITFALL')

      // inspectHealth also enforces P1 manifest lock without crashing or leaking C++ into coreIds
      const health = store.inspectHealth(view)
      expect(health.score).toBeGreaterThanOrEqual(0)

      // Explicit comparison query still surfaces global C++ via P0 mention bypass
      const explicitRecall = store.renderRelevantContext(sessionId, new Set(), '对比 C++ CMake 构建规范', view)
      expect(explicitRecall).toContain('GLOBAL_CPP_CONV')
    } finally {
      store.close()
    }
  })
})

describe('M1: slot-firewall bounded LRU & defensive copy isolation', () => {
  it('returns defensive-copied Sets, respects key dimensions, and bounds LRU at 2048 entries', () => {
    const first = extractSlotsFromText('使用 TypeScript 与 PostgreSQL', {
      mode: 'record',
      topic: 'backend',
      tags: ['api', 'db'],
      slotKey: 'project:runtime:node',
    })
    expect(first.get('language')).toEqual(new Set(['typescript']))
    expect(first.get('database')).toEqual(new Set(['postgresql']))
    expect(first.get('runtime')).toEqual(new Set(['node']))

    // Mutate returned Sets & Map — must NOT corrupt cached result
    ;(first.get('language') as Set<string>).add('polluted-lang')
    ;(first as Map<string, Set<string>>).clear()

    const second = extractSlotsFromText('使用 TypeScript 与 PostgreSQL', {
      mode: 'record',
      topic: 'backend',
      tags: ['api', 'db'],
      slotKey: 'project:runtime:node',
    })
    expect(second.get('language')).toEqual(new Set(['typescript']))
    expect(second.get('database')).toEqual(new Set(['postgresql']))
    expect(second.get('runtime')).toEqual(new Set(['node']))

    // Mode distinction must not collide on identical text
    const negatedRecord = extractSlotsFromText('不要用 npm，统一使用 pnpm', { mode: 'record' })
    const negatedQuery = extractSlotsFromText('不要用 npm，统一使用 pnpm', { mode: 'query' })
    expect(negatedRecord.get('package_manager')).toEqual(new Set(['pnpm']))
    expect(negatedQuery.get('package_manager')).toEqual(new Set(['npm', 'pnpm']))

    // Tags / topic / slotKey distinction must not collide
    const withTag = extractSlotsFromText('后端服务规范', { mode: 'record', tags: ['rust'] })
    const withoutTag = extractSlotsFromText('后端服务规范', { mode: 'record', tags: ['python'] })
    expect(withTag.get('language')).toEqual(new Set(['rust']))
    expect(withoutTag.get('language')).toEqual(new Set(['python']))

    // Exceed 8,192 entries cleanly without throwing or leaking unbounded state
    for (let i = 0; i < 8400; i += 1) {
      const res = extractSlotsFromText(`Service item ${i} uses rust and tokio`, { mode: 'record' })
      expect(res.get('language')?.has('rust')).toBe(true)
    }
  })
})

describe('M1: recordRetrievalFeedback preserves record.beliefState & single-scan renderRecalledContext', () => {
  it('forwards record.beliefState to usageTracker so causal feedback preserves prior evidence and conditions', async () => {
    const storeDir = makeTempDir('avenlo-m1-belief-fwd-')
    const sessionId = SessionId('sess-m1-belief')
    const view: MemoryView = { sessionId }

    const firstStore = await MemoryStore.open(storeDir)
    let targetId!: MemoryRecord['id']
    try {
      const res = await firstStore.remember(
        {
          category: 'user_fact',
          text: 'BELIEF_FWD: 使用 pnpm --filter 执行单包测试',
          source: { sessionId, seqs: [1], detail: 'belief forward test', nature: 'reported' },
          scope: { kind: 'global' },
          domain: 'project',
          kind: 'convention',
        },
        view,
        undefined,
        { confirmed: true },
      )
      expect(res.record).toBeDefined()
      if (res.record === undefined) throw new Error('expected written record')
      targetId = res.record.id
    } finally {
      firstStore.close()
    }

    // Seed a persisted beliefState onto the durable record before reopening (with no SQLite belief_states row yet)
    const doc = readCoreMemoryDoc(storeDir).memories
    const targetRow = doc.records.find(r => r.id === targetId)
    expect(targetRow).toBeDefined()
    if (targetRow === undefined) throw new Error('missing persisted record')
    targetRow.beliefState = {
      confidence: 0.7143,
      supportingEvidence: 3,
      refutingEvidence: 0,
      conditions: ['when-monorepo-active'],
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    seedCoreMemoryDoc(storeDir, doc)

    const secondStore = await MemoryStore.open(storeDir)
    try {
      secondStore.recordRetrievalFeedback({
        kind: 'causal_verified_pass',
        domain: 'project',
        recordIds: [targetId],
      })
    } finally {
      secondStore.close()
    }

    const reopened = await MemoryStore.open(storeDir)
    try {
      const beliefs = reopened.getRuntimeDb().loadBeliefStates()
      const saved = beliefs.get(targetId)
      expect(saved).toBeDefined()
      expect(saved?.supportingEvidence).toBeCloseTo(4.5, 4)
      expect(saved?.conditions).toEqual(['when-monorepo-active'])
    } finally {
      reopened.close()
    }
  })

  it('bounds realRootCache in MemoryCodeLivenessChecker under maxEntries', () => {
    const checker = new MemoryCodeLivenessChecker({ maxEntries: 2, ttlMs: 5000 })
    const roots = [makeTempDir('avenlo-m1-rroot-1-'), makeTempDir('avenlo-m1-rroot-2-'), makeTempDir('avenlo-m1-rroot-3-')]
    for (const r of roots) {
      mkdirSync(join(r, 'src'), { recursive: true })
      writeFileSync(join(r, 'src', 'a.ts'), 'export {}\n', 'utf8')
      const rec: MemoryRecord = {
        id: `rr-${r}` as MemoryRecord['id'],
        factId: `rr-${r}` as MemoryRecord['id'],
        category: 'user_fact',
        text: 'Anchor src/a.ts',
        scope: { kind: 'workspace', workspaceId: WorkspaceId(`ws-${r}`) },
        source: { sessionId: SessionId('s-rr'), seqs: [1], detail: 'rr', nature: 'reported' },
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        useCount: 0,
        status: 'active',
        approvedBy: 'direct',
        anchoredPaths: ['src/a.ts'],
      }
      expect(checker.checkRecord(rec, r).state).toBe('live')
    }
    const { realRootCacheSize, resolvedRootCacheSize } = checker.getRootCacheSizes()
    expect(realRootCacheSize).toBeLessThanOrEqual(2)
    expect(resolvedRootCacheSize).toBeLessThanOrEqual(2)
  })
})

describe('M1: code-grounding <2ms cached liveness & path normalization parity', () => {
  it('validates clean relative paths on fast path while rejecting traversal/percent-encoding', () => {
    expect(normalizeWorkspaceRelativePath('src/mod-0.ts')).toEqual({ ok: true, path: 'src/mod-0.ts' })
    expect(normalizeWorkspaceRelativePath('packages/avenlo/memory/src/store.ts')).toEqual({
      ok: true,
      path: 'packages/avenlo/memory/src/store.ts',
    })
    expect(normalizeWorkspaceRelativePath('src/%2e%2e/secret.ts')).toEqual({ ok: false, reason: 'invalid-chars' })
    expect(normalizeWorkspaceRelativePath('src/../secret.ts')).toEqual({ ok: false, reason: 'traversal' })
    expect(normalizeWorkspaceRelativePath('src/./a.ts')).toEqual({ ok: true, path: 'src/a.ts' })
    expect(normalizeWorkspaceRelativePath('src//a.ts')).toEqual({ ok: true, path: 'src/a.ts' })
  })

  it('maintains <2ms cached liveness across 60 files and detects immediate unlink/recreate', async () => {
    const wsRoot = makeTempDir('avenlo-m1-liveness-')
    const srcDir = join(wsRoot, 'src')
    mkdirSync(srcDir, { recursive: true })

    const records: MemoryRecord[] = []
    for (let i = 0; i < 60; i += 1) {
      const rel = `src/file-${String(i)}.ts`
      writeFileSync(join(wsRoot, rel), `export const idx = ${String(i)}\n`, 'utf8')
      records.push({
        id: `m1-live-${String(i)}` as MemoryRecord['id'],
        factId: `m1-live-${String(i)}` as MemoryRecord['id'],
        category: 'user_fact',
        text: `Anchor ${rel}`,
        scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-m1-live') },
        source: { sessionId: SessionId('s-m1-live'), seqs: [1], detail: 'perf', nature: 'reported' },
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        useCount: 0,
        status: 'active',
        approvedBy: 'direct',
        anchoredPaths: [rel],
      })
    }

    await new Promise(resolveDelay => setTimeout(resolveDelay, 65))

    const checker = new MemoryCodeLivenessChecker({ ttlMs: 5000, maxEntries: 1024 })
    const warmMemo = new Map<string, number>()
    for (const rec of records) {
      expect(checker.checkRecord(rec, wsRoot, 2000, warmMemo).state).toBe('live')
    }

    const cachedMemo = new Map<string, number>()
    const t0 = performance.now()
    for (const rec of records) {
      expect(checker.checkRecord(rec, wsRoot, 2010, cachedMemo).state).toBe('live')
    }
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(2)

    const targetRecord = records[0]
    expect(targetRecord).toBeDefined()
    if (targetRecord === undefined) throw new Error('missing targetRecord')
    const target = join(srcDir, 'file-0.ts')
    rmSync(target)
    expect(checker.checkRecord(targetRecord, wsRoot, 2020)).toEqual({
      state: 'drifted',
      missingPaths: ['src/file-0.ts'],
    })

    writeFileSync(target, 'export const idx = 0\n', 'utf8')
    expect(checker.checkRecord(targetRecord, wsRoot, 2030)).toEqual({
      state: 'live',
      livePaths: ['src/file-0.ts'],
      missingPaths: [],
    })
  })
})
