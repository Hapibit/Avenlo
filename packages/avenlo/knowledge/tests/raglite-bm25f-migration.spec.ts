import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { disposeAllKnowledgeWorkers } from '../src/codfish/index.ts'
import {
  buildRagliteQueryPlan,
  closeRagliteDatabases,
  encodeRagliteIndexTokens,
  executeRagliteReplace,
  executeRagliteSearch,
  RAGLITE_SCHEMA_VERSION,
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

  it('migrates schema v1 to v2 atomically in openRagliteDb while preserving 100% of stored embeddings without re-embedding', async () => {
    expect(RAGLITE_SCHEMA_VERSION).toBe(2)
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
      expect(version).toBe(2)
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
})
