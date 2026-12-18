import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import {
  buildRagliteQueryPlan,
  closeRagliteDatabases,
  encodeRagliteIndexTokens,
  executeRagliteReplace,
  executeRagliteSearch,
  RAGLITE_SCHEMA_VERSION,
  RagliteSchemaError,
  stripPathBasenameStem,
} from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'

const RAGLITE_APPLICATION_ID = 0x4156524c

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function buildLegacyV1Database(
  dbPath: string,
  docA: { readonly path: string; readonly sha256: string; readonly section: string; readonly body: string; readonly vec: Float32Array },
  docB: { readonly path: string; readonly sha256: string; readonly section: string; readonly body: string; readonly vec: Float32Array },
): { readonly chunkIdA: string; readonly chunkIdB: string } {
  const docIdA = sha256Hex(`${docA.path}\0${docA.sha256}`)
  const docIdB = sha256Hex(`${docB.path}\0${docB.sha256}`)
  const chunkIdA = sha256Hex(`${docIdA}-0`)
  const chunkIdB = sha256Hex(`${docIdB}-0`)
  const chunkHashA = sha256Hex(JSON.stringify([{ startLine: 1, endLine: 2, section: docA.section, text: docA.body }]))
  const chunkHashB = sha256Hex(JSON.stringify([{ startLine: 1, endLine: 2, section: docB.section, text: docB.body }]))

  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA application_id = ${RAGLITE_APPLICATION_ID};
      PRAGMA user_version = 1;

      CREATE TABLE raglite_documents (
        doc_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        format TEXT NOT NULL,
        chunk_hash TEXT NOT NULL,
        UNIQUE (path, sha256)
      ) STRICT;

      CREATE TABLE raglite_chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_id TEXT NOT NULL UNIQUE,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        section TEXT,
        body TEXT NOT NULL,
        page INTEGER,
        start_line INTEGER,
        end_line INTEGER,
        search_tokens TEXT NOT NULL
      ) STRICT;

      CREATE INDEX raglite_chunks_doc_idx ON raglite_chunks(doc_id, chunk_index);

      CREATE VIRTUAL TABLE raglite_chunks_fts USING fts5(
        search_tokens,
        content='raglite_chunks',
        content_rowid='rowid',
        tokenize='unicode61'
      );

      CREATE TRIGGER raglite_chunks_ai AFTER INSERT ON raglite_chunks BEGIN
        INSERT INTO raglite_chunks_fts(rowid, search_tokens)
          VALUES (new.rowid, new.search_tokens);
      END;

      CREATE TRIGGER raglite_chunks_ad AFTER DELETE ON raglite_chunks BEGIN
        INSERT INTO raglite_chunks_fts(raglite_chunks_fts, rowid, search_tokens)
          VALUES ('delete', old.rowid, old.search_tokens);
      END;

      CREATE TABLE raglite_embeddings (
        chunk_id TEXT NOT NULL,
        segment_index INTEGER NOT NULL,
        model_key TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (chunk_id, segment_index)
      ) WITHOUT ROWID, STRICT;

      CREATE INDEX raglite_embeddings_model_idx ON raglite_embeddings(model_key, dimensions);
    `)

    db.prepare(`
      INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash)
      VALUES (?, ?, ?, 'text', ?), (?, ?, ?, 'text', ?)
    `).run(docIdA, docA.path, docA.sha256, chunkHashA, docIdB, docB.path, docB.sha256, chunkHashB)

    db.prepare(`
      INSERT INTO raglite_chunks (
        rowid, chunk_id, doc_id, chunk_index, section, body, start_line, end_line, search_tokens
      ) VALUES
        (10, ?, ?, 0, ?, ?, 1, 2, 'legacyv1tokenalpha'),
        (20, ?, ?, 0, ?, ?, 1, 2, 'legacyv1tokenbeta')
    `).run(chunkIdA, docIdA, docA.section, docA.body, chunkIdB, docIdB, docB.section, docB.body)

    const bytesA = new Uint8Array(docA.vec.buffer, docA.vec.byteOffset, docA.vec.byteLength)
    const bytesB = new Uint8Array(docB.vec.buffer, docB.vec.byteOffset, docB.vec.byteLength)
    db.prepare(`
      INSERT INTO raglite_embeddings (chunk_id, segment_index, model_key, dimensions, vector)
      VALUES (?, 0, 'paid-embed-v1', 2, ?),
             (?, 0, 'paid-embed-v1', 2, ?)
    `).run(chunkIdA, bytesA, chunkIdB, bytesB)
  } finally {
    db.close()
  }
  return { chunkIdA, chunkIdB }
}

describe('RAGLite BM25F 3-field FTS5, isomorphic tokenizer, and v1->v2 vector-preserving migration', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'raglite-bm25f-'))
  })

  afterEach(async () => {
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('migrates schema v1 to v3 atomically in openRagliteDb while preserving 100% of stored embeddings without re-embedding', async () => {
    expect(RAGLITE_SCHEMA_VERSION).toBe(3)
    const workspaceRoot = join(tempDir, 'workspace')
    const stateDir = join(tempDir, 'state')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const pathA = '.avenlo/knowledge/QuarterlyTaxPolicy.md'
    const pathB = '.avenlo/knowledge/general-notes.md'
    const shaA = 'a'.repeat(64)
    const shaB = 'b'.repeat(64)

    const dbPath = join(stateDir, 'raglite-sqlite-v1.sqlite')
    const { chunkIdA, chunkIdB } = buildLegacyV1Database(
      dbPath,
      { path: pathA, sha256: shaA, section: '海外差旅税务', body: '报销凭证需保留原件备查', vec: new Float32Array([1, 0]) },
      { path: pathB, sha256: shaB, section: '日常备忘', body: '这里顺带提到报销凭证归档流程', vec: new Float32Array([0, 1]) },
    )

    const active = [
      { path: pathA, sha256: shaA },
      { path: pathB, sha256: shaB },
    ]

    // Trigger openRagliteDb migration via executeRagliteSearch: backfilled path_tokens matches camelCase 'tax policy'!
    const lexicalByStem = executeRagliteSearch({
      dbPath,
      query: 'tax policy',
      active,
      limit: 5,
    })
    expect(lexicalByStem.hits.map(hit => hit.path)).toEqual([pathA])

    // Preserved v1 embeddings work immediately for vector retrieval without re-embedding!
    const vectorSearch = executeRagliteSearch({
      dbPath,
      query: 'unmatchedsemanticword',
      active,
      embedding: { modelKey: 'paid-embed-v1', vector: [0, 1] },
      limit: 5,
    })
    expect(vectorSearch.retrievalMode).toBe('vector')
    expect(vectorSearch.hits[0]?.path).toBe(pathB)

    closeRagliteDatabases()
    const checkDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const version = checkDb.prepare('PRAGMA user_version').get()?.user_version
      expect(version).toBe(3)
      const chunks = checkDb.prepare(`
        SELECT rowid, chunk_id, path_tokens, section_tokens, search_tokens, table_header
        FROM raglite_chunks ORDER BY rowid ASC
      `).all()
      expect(chunks).toHaveLength(2)
      expect(chunks[0]?.chunk_id).toBe(chunkIdA)
      expect(chunks[1]?.chunk_id).toBe(chunkIdB)
      expect(String(chunks[0]?.path_tokens)).not.toBe('')
      expect(String(chunks[0]?.section_tokens)).not.toBe('')
      const embeddings = checkDb.prepare('SELECT chunk_id, model_key, dimensions FROM raglite_embeddings ORDER BY chunk_id ASC').all()
      expect(embeddings).toHaveLength(2)
      expect(embeddings.map(row => row.chunk_id).sort()).toEqual([chunkIdA, chunkIdB].sort())
    } finally {
      checkDb.close()
    }

    // Verify engine search on migrated DB with paid-embed-v1 only embeds the 1 query string, 0 document re-embeds!
    const embedSpy = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]))
    const engine = createNodeRagliteEngine(stateDir, () => ({
      modelKey: 'paid-embed-v1',
      embed: embedSpy,
    }))
    const store = new RagliteWorkspaceStore(workspaceRoot, computeWorkspaceHash(workspaceRoot), stateDir, engine, {
      workspaceId: 'ws-mig',
    })
    expect(await store.status()).toMatchObject({ raglite: true })
    const engineRes = await engine.searchWithMode?.('报销凭证', active, 5)
    expect(engineRes?.retrievalMode).toBe('hybrid')
    expect(embedSpy).toHaveBeenCalledExactlyOnceWith(['报销凭证'], expect.any(AbortSignal))
  })

  it('indexes basename stem without extension, splits camelCase/snake_case/c++/c#/.net, and filters Chinese stopwords', () => {
    expect(stripPathBasenameStem('.avenlo/knowledge/reports/XMLHttpRequest2_v3.pdf')).toBe('XMLHttpRequest2_v3')
    expect(stripPathBasenameStem('docs/archive.tar.gz')).toBe('archive.tar')

    const dbPath = join(tempDir, 'tokenizer.sqlite')
    const active = [
      { path: '.avenlo/knowledge/reports/XMLHttpRequest2_handler.pdf', sha256: '1'.repeat(64) },
      { path: '.avenlo/knowledge/tea/wuyi-guide.md', sha256: '2'.repeat(64) },
      { path: '.avenlo/knowledge/noise/filler.md', sha256: '3'.repeat(64) },
    ]
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[0]!.path,
        sha256: active[0]!.sha256,
        format: 'pdf',
        chunks: [
          {
            page: 1,
            section: '网络传输层',
            text: '支持 C++20 协程、C# 异步流与 .NET 8 宿主集成。',
          },
        ],
      },
    })
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[1]!.path,
        sha256: active[1]!.sha256,
        format: 'text',
        chunks: [
          {
            startLine: 1,
            endLine: 1,
            section: '冲泡指南',
            text: '武夷岩茶与正山小种红茶适合沸水冲泡。',
          },
        ],
      },
    })
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[2]!.path,
        sha256: active[2]!.sha256,
        format: 'text',
        chunks: [
          {
            startLine: 1,
            endLine: 1,
            section: '杂项说明',
            text: '我在这里说的是什么呢？这是你的还是他的，什么都没有提到饮品。',
          },
        ],
      },
    })

    // Extension ('pdf', 'md') and directory prefixes ('.avenlo', 'knowledge', 'reports') must NOT match path_tokens
    for (const nonStemQuery of ['pdf', 'avenlo', 'reports']) {
      expect(executeRagliteSearch({ dbPath, query: nonStemQuery, active, limit: 5 }).hits).toHaveLength(0)
    }

    // Subword recall on camelCase + digit boundary + snake_case in filename stem
    for (const q of ['http', 'request', 'handler', 'C++', 'C#', '.NET']) {
      expect(executeRagliteSearch({ dbPath, query: q, active, limit: 5 }).hits[0]?.path).toBe(active[0]!.path)
    }

    // Chinese natural question with stopwords ('喝什么茶'): '什' and '么' are filtered out, '茶' recalls tea guide first!
    const teaHits = executeRagliteSearch({ dbPath, query: '喝什么茶', active, limit: 5 }).hits
    expect(teaHits[0]?.path).toBe(active[1]!.path)
    expect(teaHits.some(hit => hit.path === active[2]!.path)).toBe(false)

    // Single non-stopword Han query ('茶') recalls tea guide
    expect(executeRagliteSearch({ dbPath, query: '茶', active, limit: 5 }).hits[0]?.path).toBe(active[1]!.path)

    // Pure Chinese stopword query emits zero single-char u<hex> tokens and single stopword '的' does not match tea guide
    expect([...buildRagliteQueryPlan('的了是在什么呢').weights.keys()].some(key => key.startsWith('u'))).toBe(false)
    expect(encodeRagliteIndexTokens('的了是在').includes(' u')).toBe(false)
    expect(executeRagliteSearch({ dbPath, query: '的', active, limit: 5 }).hits).toHaveLength(0)
  })

  it('scores path stem > section > body under 3-field BM25F saturation', () => {
    const dbPath = join(tempDir, 'bm25f-weights.sqlite')
    const active = [
      { path: 'fixtures/notes-a.md', sha256: 'a'.repeat(64) },
      { path: 'fixtures/notes-b.md', sha256: 'b'.repeat(64) },
      { path: 'fixtures/prismcore.md', sha256: 'c'.repeat(64) },
    ]
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[0]!.path,
        sha256: active[0]!.sha256,
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: '概述', text: '包含关键字 prismcore 的普通正文段落，周围有很多补充描述文字以体现正文长度归一化。' }],
      },
    })
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[1]!.path,
        sha256: active[1]!.sha256,
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: 'prismcore 配置章节', text: '普通正文内容不重复该词。' }],
      },
    })
    executeRagliteReplace({
      dbPath,
      source: {
        path: active[2]!.path,
        sha256: active[2]!.sha256,
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: '简介', text: '普通正文内容。' }],
      },
    })

    const ranked = executeRagliteSearch({ dbPath, query: 'prismcore', active, limit: 5 }).hits
    expect(ranked.map(hit => hit.path)).toEqual([
      'fixtures/prismcore.md',
      'fixtures/notes-b.md',
      'fixtures/notes-a.md',
    ])
  })

  it('migrates schema v2 to v3 atomically, backfilling compound identifier tokens while preserving 100% of stored embeddings', () => {
    const dbPath = join(tempDir, 'v2-to-v3.sqlite')
    const docA = { path: '.avenlo/knowledge/err-guide.md', sha256: 'a'.repeat(64) }
    const docB = { path: '.avenlo/knowledge/distractor.md', sha256: 'b'.repeat(64) }
    const docIdA = sha256Hex(`${docA.path}\0${docA.sha256}`)
    const docIdB = sha256Hex(`${docB.path}\0${docB.sha256}`)
    const chunkIdA = sha256Hex(`${docIdA}-0`)
    const chunkIdB = sha256Hex(`${docIdB}-0`)
    const vecA = new Float32Array([1, 0])
    const vecB = new Float32Array([0, 1])

    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA application_id = ${RAGLITE_APPLICATION_ID};
        PRAGMA user_version = 2;
        CREATE TABLE raglite_documents (
          doc_id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          format TEXT NOT NULL,
          chunk_hash TEXT NOT NULL,
          UNIQUE (path, sha256)
        ) STRICT;
        CREATE TABLE raglite_chunks (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          chunk_id TEXT NOT NULL UNIQUE,
          doc_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          section TEXT,
          table_header TEXT,
          body TEXT NOT NULL,
          page INTEGER,
          start_line INTEGER,
          end_line INTEGER,
          path_tokens TEXT NOT NULL DEFAULT '',
          section_tokens TEXT NOT NULL DEFAULT '',
          search_tokens TEXT NOT NULL
        ) STRICT;
        CREATE VIRTUAL TABLE raglite_chunks_fts USING fts5(
          path_tokens,
          section_tokens,
          search_tokens,
          content='raglite_chunks',
          content_rowid='rowid',
          tokenize='unicode61',
          detail='column'
        );
        CREATE TABLE raglite_embeddings (
          chunk_id TEXT NOT NULL,
          segment_index INTEGER NOT NULL,
          model_key TEXT NOT NULL,
          dimensions INTEGER NOT NULL,
          vector BLOB NOT NULL,
          PRIMARY KEY (chunk_id, segment_index)
        ) WITHOUT ROWID, STRICT;
      `)
      db.prepare('INSERT INTO raglite_documents VALUES (?, ?, ?, ?, ?)').run(docIdA, docA.path, docA.sha256, 'text', 'h1')
      db.prepare('INSERT INTO raglite_documents VALUES (?, ?, ?, ?, ?)').run(docIdB, docB.path, docB.sha256, 'text', 'h2')
      db.prepare(`
        INSERT INTO raglite_chunks (chunk_id, doc_id, chunk_index, section, body, start_line, end_line, path_tokens, section_tokens, search_tokens)
        VALUES (?, ?, 0, ?, ?, 1, 1, 'oldpath', 'oldsec', 'oldbody'),
               (?, ?, 0, ?, ?, 1, 1, 'oldpath', 'oldsec', 'oldbody')
      `).run(
        chunkIdA, docIdA, '第12条第3款', '错误码 ERR-504 触发时请升级到 v2.4.1-rc3。',
        chunkIdB, docIdB, '第12条第1款', '错误码 ERR-502 发生于 504 端口检查与 v2.4.0 分支。',
      )
      db.exec("INSERT INTO raglite_chunks_fts(raglite_chunks_fts) VALUES('rebuild');")
      db.prepare('INSERT INTO raglite_embeddings VALUES (?, 0, ?, 2, ?), (?, 0, ?, 2, ?)').run(
        chunkIdA, 'embed-v1', new Uint8Array(vecA.buffer),
        chunkIdB, 'embed-v1', new Uint8Array(vecB.buffer),
      )
    } finally {
      db.close()
    }

    const active = [docA, docB]
    const errRes = executeRagliteSearch({ dbPath, query: 'ERR-504', active, limit: 5 })
    expect(errRes.hits[0]?.path).toBe(docA.path)
    const verRes = executeRagliteSearch({ dbPath, query: 'v2.4.1-rc3', active, limit: 5 })
    expect(verRes.hits[0]?.path).toBe(docA.path)
    const clauseRes = executeRagliteSearch({ dbPath, query: '第12条第3款', active, limit: 5 })
    expect(clauseRes.hits[0]?.path).toBe(docA.path)

    closeRagliteDatabases()
    const checkDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(checkDb.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
      const embeddings = checkDb.prepare('SELECT chunk_id FROM raglite_embeddings').all()
      expect(embeddings).toHaveLength(2)
    } finally {
      checkDb.close()
    }
  })

  it('retains trailing camelCase/PascalCase English identifiers in long Chinese queries (>128 tokens) without dropping target recall', () => {
    const dbPath = join(tempDir, 'raglite-long-zh-en.sqlite')
    const preamble = [
      '星云网关在高并发流量冲击下需要检查上游健康状态并核对各区域机房容灾切换预案与链路追踪采样率和监控报警阈值',
      '以及分布式事务补偿队列积压情况与数据库连接池最大等待队列长度还有灰度发布流量权重分配规则和审计日志落盘缓冲策略',
      '并且需要校验全链路压测基准水位线与跨可用区双活路由同步延迟以及密钥轮换周期和证书自动续签健康探针状态。',
    ].join('')
    const targetPath = '.avenlo/knowledge/target-rate-limiter.md'
    const targetSha = sha256Hex(targetPath)
    executeRagliteReplace({
      dbPath,
      source: {
        path: targetPath,
        sha256: targetSha,
        format: 'text',
        chunks: [{
          startLine: 1,
          endLine: 2,
          section: '核心流控',
          text: 'RateLimiterConfig 与 TokenBucketQuota 用于控制突发流量的精细配额。',
        }],
      },
    })
    const active = [{ path: targetPath, sha256: targetSha }]
    for (let i = 0; i < 12; i += 1) {
      const noisePath = `.avenlo/knowledge/noise-${String(i)}.md`
      const noiseSha = sha256Hex(noisePath)
      executeRagliteReplace({
        dbPath,
        source: {
          path: noisePath,
          sha256: noiseSha,
          format: 'text',
          chunks: [{
            startLine: 1,
            endLine: 2,
            section: '通用网关文档',
            text: `${preamble} 常规说明条目 ${String(i)}。`,
          }],
        },
      })
      active.push({ path: noisePath, sha256: noiseSha })
    }

    const query = `${preamble} 请问如何配置 RateLimiterConfig 和 TokenBucketQuota？`
    const plan = buildRagliteQueryPlan(query)
    const rateToken = `t${Buffer.from('ratelimiterconfig', 'utf8').toString('hex')}`
    const quotaToken = `t${Buffer.from('tokenbucketquota', 'utf8').toString('hex')}`
    expect(plan.tier1Weights.has(rateToken)).toBe(true)
    expect(plan.weights.has(quotaToken)).toBe(true)

    const result = executeRagliteSearch({ dbPath, query, active, limit: 5 })
    expect(result.hits[0]?.path).toBe(targetPath)
  })

  it('matches synthesized article:N / section:N exact compounds and avoids 3.2 prefix false-matching 3.2.1', () => {
    const dbPath = join(tempDir, 'raglite-exact-compound-boundary.sqlite')
    const articleTarget = '.avenlo/knowledge/article-five.md'
    const articleDistractor = '.avenlo/knowledge/article-distractor.md'
    const versionTarget = '.avenlo/knowledge/section-3-2.md'
    const versionSub = '.avenlo/knowledge/section-3-2-1.md'
    const versionParent = '.avenlo/knowledge/section-1-3-2.md'

    const docs = [
      { path: articleTarget, sha256: sha256Hex(articleTarget), section: 'Compliance', text: 'Under Article 5 every workspace enforces strict retention.' },
      { path: articleDistractor, sha256: sha256Hex(articleDistractor), section: 'General', text: 'This article covers 5 unrelated retention policies and quota checks.' },
      { path: versionTarget, sha256: sha256Hex(versionTarget), section: 'Spec', text: 'Refer to 3.2 for primary configuration parameters.' },
      { path: versionSub, sha256: sha256Hex(versionSub), section: 'Spec', text: 'Refer to 3.2.1 for 3.2.1 sub-clause configuration parameters and 3.2.1 tuning.' },
      { path: versionParent, sha256: sha256Hex(versionParent), section: 'Spec', text: 'Refer to 1.3.2 for parent configuration parameters and 1.3.2 defaults.' },
    ]
    for (const doc of docs) {
      executeRagliteReplace({
        dbPath,
        source: {
          path: doc.path,
          sha256: doc.sha256,
          format: 'text',
          chunks: [{ startLine: 1, endLine: 1, section: doc.section, text: doc.text }],
        },
      })
    }
    const active = docs.map(d => ({ path: d.path, sha256: d.sha256 }))

    const articleSearch = executeRagliteSearch({ dbPath, query: 'article 5', active, limit: 5 })
    expect(articleSearch.hits[0]?.path).toBe(articleTarget)
    expect((articleSearch.hits[0]?.score ?? 0) > (articleSearch.hits[1]?.score ?? 0)).toBe(true)

    const versionSearch = executeRagliteSearch({ dbPath, query: '3.2', active, limit: 5 })
    expect(versionSearch.hits[0]?.path).toBe(versionTarget)
    expect((versionSearch.hits[0]?.score ?? 0) > (versionSearch.hits[1]?.score ?? 0)).toBe(true)
  })

  it('rejects foreign application_id, non-empty appId=0, and higher user_version=99 without mutating database headers or tables', () => {
    const dummyActive = [{ path: 'doc.md', sha256: sha256Hex('doc.md') }]

    // 1. Higher-version RAGLite database (user_version = 99 > RAGLITE_SCHEMA_VERSION)
    const highVerPath = join(tempDir, 'higher-version.sqlite')
    const highDb = new DatabaseSync(highVerPath)
    highDb.exec(`
      PRAGMA application_id = ${RAGLITE_APPLICATION_ID};
      PRAGMA user_version = 99;
      CREATE TABLE future_raglite_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
      INSERT INTO future_raglite_meta (k, v) VALUES ('format', 'v99');
    `)
    highDb.close()

    expect(() => executeRagliteSearch({ dbPath: highVerPath, query: 'test', active: dummyActive, limit: 5 })).toThrow(RagliteSchemaError)
    expect(() => executeRagliteReplace({
      dbPath: highVerPath,
      source: {
        path: 'doc.md',
        sha256: sha256Hex('doc.md'),
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: 's', text: 'hello' }],
      },
    })).toThrow(RagliteSchemaError)
    const verifyHigh = new DatabaseSync(highVerPath, { readOnly: true })
    try {
      expect(verifyHigh.prepare('PRAGMA application_id').get()?.application_id).toBe(RAGLITE_APPLICATION_ID)
      expect(verifyHigh.prepare('PRAGMA user_version').get()?.user_version).toBe(99)
      const tables = verifyHigh.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name)
      expect(tables).toEqual(['future_raglite_meta'])
    } finally {
      verifyHigh.close()
    }
    expect(existsSync(`${highVerPath}-wal`)).toBe(false)

    // 2. Foreign application_id (e.g. Codfish or arbitrary third-party SQLite app id)
    const foreignAppPath = join(tempDir, 'foreign-appid.sqlite')
    const foreignAppId = 0x434f4446
    const foreignDb = new DatabaseSync(foreignAppPath)
    foreignDb.exec(`
      PRAGMA application_id = ${foreignAppId};
      PRAGMA user_version = 2;
      CREATE TABLE app_records (id INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
    `)
    foreignDb.close()

    expect(() => executeRagliteSearch({ dbPath: foreignAppPath, query: 'test', active: dummyActive, limit: 5 })).toThrow(RagliteSchemaError)
    expect(() => executeRagliteReplace({
      dbPath: foreignAppPath,
      source: {
        path: 'doc.md',
        sha256: sha256Hex('doc.md'),
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: 's', text: 'hello' }],
      },
    })).toThrow(RagliteSchemaError)
    const verifyForeign = new DatabaseSync(foreignAppPath, { readOnly: true })
    try {
      expect(verifyForeign.prepare('PRAGMA application_id').get()?.application_id).toBe(foreignAppId)
      expect(verifyForeign.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
      const tables = verifyForeign.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name)
      expect(tables).toEqual(['app_records'])
    } finally {
      verifyForeign.close()
    }
    expect(existsSync(`${foreignAppPath}-wal`)).toBe(false)

    // 3. Populated non-empty SQLite database with application_id = 0 & user_version = 0
    const populatedZeroPath = join(tempDir, 'populated-zero-appid.sqlite')
    const zeroDb = new DatabaseSync(populatedZeroPath)
    zeroDb.exec(`
      CREATE TABLE user_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      INSERT INTO user_notes (body) VALUES ('preserve me untouched');
    `)
    zeroDb.close()

    expect(() => executeRagliteSearch({ dbPath: populatedZeroPath, query: 'preserve', active: dummyActive, limit: 5 })).toThrow(RagliteSchemaError)
    expect(() => executeRagliteReplace({
      dbPath: populatedZeroPath,
      source: {
        path: 'doc.md',
        sha256: sha256Hex('doc.md'),
        format: 'text',
        chunks: [{ startLine: 1, endLine: 1, section: 's', text: 'hello' }],
      },
    })).toThrow(RagliteSchemaError)
    const verifyZero = new DatabaseSync(populatedZeroPath, { readOnly: true })
    try {
      expect(verifyZero.prepare('PRAGMA application_id').get()?.application_id).toBe(0)
      expect(verifyZero.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
      const tables = verifyZero.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name)
      expect(tables).toEqual(['user_notes'])
      expect(verifyZero.prepare('SELECT body FROM user_notes').get()?.body).toBe('preserve me untouched')
    } finally {
      verifyZero.close()
    }
    expect(existsSync(`${populatedZeroPath}-wal`)).toBe(false)
  })

  it('upgrades schema v2 monotonically to RAGLITE_SCHEMA_VERSION v3', () => {
    const dbPath = join(tempDir, 'raglite-v2-to-v3.sqlite')
    const docPath = '.avenlo/knowledge/RateLimiterV2.md'
    const sha = sha256Hex(docPath)
    const docId = sha256Hex(`${docPath}\0${sha}`)
    const chunkId = sha256Hex(`${docId}-0`)

    const v2Db = new DatabaseSync(dbPath)
    try {
      v2Db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA application_id = ${RAGLITE_APPLICATION_ID};
        PRAGMA user_version = 2;
        CREATE TABLE raglite_documents (
          doc_id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          format TEXT NOT NULL,
          chunk_hash TEXT NOT NULL,
          UNIQUE (path, sha256)
        ) STRICT;
        CREATE TABLE raglite_chunks (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          chunk_id TEXT NOT NULL UNIQUE,
          doc_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          section TEXT,
          table_header TEXT,
          body TEXT NOT NULL,
          page INTEGER,
          start_line INTEGER,
          end_line INTEGER,
          path_tokens TEXT NOT NULL DEFAULT '',
          section_tokens TEXT NOT NULL DEFAULT '',
          search_tokens TEXT NOT NULL
        ) STRICT;
        CREATE VIRTUAL TABLE raglite_chunks_fts USING fts5(
          path_tokens,
          section_tokens,
          search_tokens,
          content='raglite_chunks',
          content_rowid='rowid',
          tokenize='unicode61',
          detail='column'
        );
      `)
      v2Db.prepare(`
        INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash)
        VALUES (?, ?, ?, 'text', ?)
      `).run(docId, docPath, sha, sha256Hex('v2'))
      v2Db.prepare(`
        INSERT INTO raglite_chunks (
          rowid, chunk_id, doc_id, chunk_index, section, table_header, body, path_tokens, section_tokens, search_tokens
        ) VALUES (1, ?, ?, 0, 'V2限流', NULL, 'RateLimiterV2 token bucket settings', 'legacy', 'legacy', 'legacy')
      `).run(chunkId, docId)
    } finally {
      v2Db.close()
    }

    const res = executeRagliteSearch({
      dbPath,
      query: 'rate limiter v2',
      active: [{ path: docPath, sha256: sha }],
      limit: 5,
    })
    expect(res.hits[0]?.path).toBe(docPath)

    closeRagliteDatabases(dbPath)
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(verifyDb.prepare('PRAGMA user_version').get()?.user_version).toBe(RAGLITE_SCHEMA_VERSION)
    } finally {
      verifyDb.close()
    }
  })
})
