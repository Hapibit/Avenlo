import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { closeCodfishDatabases } from '../src/codfish/index.ts'
import { rankCodfishChunks } from '../src/codfish/search.ts'
import { termFrequency, terms } from '../src/codfish/tokenize.ts'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function createInMemoryCodfishCorpus(entries: ReadonlyArray<{ path: string; body: string }>): {
  db: DatabaseSync
  workspaceKey: string
} {
  const workspaceKey = 'ws-pruning-regression'
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE codfish_index_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      engine TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      snapshot_json TEXT NOT NULL,
      embedding_model TEXT
    ) STRICT;
    CREATE TABLE codfish_chunks (
      workspace_key TEXT NOT NULL,
      source_path TEXT NOT NULL,
      chunk_number INTEGER NOT NULL,
      source_sha TEXT NOT NULL,
      title TEXT NOT NULL,
      heading TEXT NOT NULL,
      body TEXT NOT NULL,
      raw_text TEXT,
      term_frequency TEXT NOT NULL CHECK (json_valid(term_frequency)),
      unique_terms INTEGER NOT NULL,
      model_vector BLOB,
      PRIMARY KEY (workspace_key, source_path, chunk_number)
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE codfish_document_frequency (
      workspace_key TEXT NOT NULL,
      term TEXT NOT NULL,
      document_count INTEGER NOT NULL CHECK (document_count >= 0),
      PRIMARY KEY (workspace_key, term)
    ) WITHOUT ROWID, STRICT;
    CREATE TRIGGER codfish_add_terms AFTER INSERT ON codfish_chunks BEGIN
      INSERT INTO codfish_document_frequency (workspace_key, term, document_count)
        SELECT new.workspace_key, key, 1 FROM json_each(new.term_frequency) WHERE true
        ON CONFLICT (workspace_key, term) DO UPDATE SET document_count = document_count + 1;
    END;
  `)

  const insert = db.prepare(`
    INSERT INTO codfish_chunks (
      workspace_key, source_path, chunk_number, source_sha,
      title, heading, body, raw_text, term_frequency, unique_terms, model_vector
    ) VALUES (?, ?, 0, ?, ?, '', ?, ?, ?, ?, NULL)
  `)
  for (const item of entries) {
    const normalizedBody = item.body.normalize('NFKC').toLowerCase()
    const tf = termFrequency(terms(normalizedBody))
    insert.run(
      workspaceKey,
      item.path,
      sha(item.body),
      item.path,
      normalizedBody,
      item.body,
      JSON.stringify(Object.fromEntries(tf)),
      tf.size,
    )
  }
  db.prepare(`
    INSERT INTO codfish_index_state (id, engine, workspace_key, revision, snapshot_json, embedding_model)
    VALUES (1, 'CodfishYao/dsh-knowledge-base-local@1.2.6', ?, 1, '{}', NULL)
  `).run(workspaceKey)

  return { db, workspaceKey }
}

describe('codfish candidate-pruning regressions', () => {
  const openDbs: DatabaseSync[] = []

  afterEach(() => {
    for (const db of openDbs.splice(0)) db.close()
    closeCodfishDatabases()
  })

  it('recalls symbol-suffixed literal queries such as c++ and c# despite tokenizer punctuation stripping', () => {
    const { db, workspaceKey } = createInMemoryCodfishCorpus([
      { path: 'cpp.md', body: 'Modern c++ memory safety guide.' },
      { path: 'csharp.md', body: 'Desktop c# interop notes.' },
      { path: 'other.md', body: 'General TypeScript compiler flags.' },
    ])
    openDbs.push(db)

    const cpp = rankCodfishChunks(db, workspaceKey, 'c++', 10, undefined, undefined)
    expect(cpp.total).toBe(1)
    expect(cpp.hits.map(hit => hit.path)).toEqual(['cpp.md'])

    const csharp = rankCodfishChunks(db, workspaceKey, 'c#', 10, undefined, undefined)
    expect(csharp.total).toBe(1)
    expect(csharp.hits.map(hit => hit.path)).toEqual(['csharp.md'])
  })

  it('recalls multi-stopword CJK + short ASCII literal queries even when >= 64 chunks contain the CJK char', () => {
    const entries: Array<{ path: string; body: string }> = []
    for (let i = 0; i < 70; i += 1) {
      entries.push({
        path: `doc_${i}.md`,
        body: i === 66
          ? `第 ${i} 条说明：的 的 a 命中目标。`
          : `第 ${i} 条通用文档：的 普通内容条目 item_${i}。`,
      })
    }
    const { db, workspaceKey } = createInMemoryCodfishCorpus(entries)
    openDbs.push(db)

    const res = rankCodfishChunks(db, workspaceKey, '的 的 a', 10, undefined, undefined)
    expect(res.total).toBe(1)
    expect(res.hits.map(hit => hit.path)).toEqual(['doc_66.md'])
  })
})
