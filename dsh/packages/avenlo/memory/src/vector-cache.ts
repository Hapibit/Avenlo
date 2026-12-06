/**
 * Mneme d9947ec vector_meta and embedding reads/writes, adapted for Avenlo's derived vectors.
 * MIT, Copyright (c) 2026 Modusensus.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS vector_meta (
    model_hash TEXT PRIMARY KEY,
    dimension INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS embedding (
    id TEXT PRIMARY KEY,
    revision_hash TEXT NOT NULL,
    embedding_model TEXT NOT NULL,
    vector TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS embedding_v2 (
    id TEXT NOT NULL,
    revision_hash TEXT NOT NULL,
    embedding_model TEXT NOT NULL,
    vector TEXT NOT NULL,
    PRIMARY KEY (id, embedding_model)
  );
  CREATE INDEX IF NOT EXISTS idx_embedding_v2_model ON embedding_v2(embedding_model);
`

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function decodeVector(value: unknown, dimension: unknown): number[] | undefined {
  if (typeof value !== 'string' || typeof dimension !== 'number') return undefined
  const values: unknown = JSON.parse(value)
  if (!Array.isArray(values) || values.length !== dimension
    || !values.every((item: unknown): item is number => typeof item === 'number' && Number.isFinite(item))
    || !values.some(value => value !== 0)) return undefined
  const compact = new Float32Array(values)
  return compact.every(Number.isFinite) && compact.some(value => value !== 0) ? Array.from(compact) : values
}

/** Derived vector cache contract shared by standalone {@link VectorCache} and unified `memory-index.sqlite` storage. */
export interface VectorCacheLike {
  load(keys: readonly { id: string; revision: string }[], fingerprint: string): Map<string, number[]>
  saveEmbeddings(entries: readonly { id: string; revision: string; vector: readonly number[] }[], fingerprint: string): boolean
  saveEmbedding(id: string, revision: string, fingerprint: string, vector: readonly number[]): boolean
  deleteEmbedding(id: string): void
  resetModel(fingerprint: string): void
  close(): void
}

/** Rebuildable SQLite cache reusing one lazy WAL connection per owner instance. */
export class VectorCache implements VectorCacheLike {
  private db: DatabaseSync | undefined
  private closed = false
  private readonly readOnly: boolean

  constructor(private readonly path: string, options?: { readonly readOnly?: boolean }) {
    this.readOnly = options?.readOnly === true
  }

  private ensureDb(createIfMissing: boolean): DatabaseSync | undefined {
    if (this.closed) return undefined
    if (this.db !== undefined) return this.db
    if (this.readOnly && createIfMissing) return undefined
    if (!createIfMissing && !existsSync(this.path)) return undefined
    if (this.readOnly) {
      const opened = new DatabaseSync(this.path, { readOnly: true })
      try {
        opened.exec('PRAGMA busy_timeout = 5000;')
        this.db = opened
        return opened
      } catch (error) {
        try { opened.close() } catch { /* Ignore cleanup failure on damaged SQLite file. */ }
        throw error
      }
    }
    const opened = new DatabaseSync(this.path)
    try {
      opened.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;')
      opened.exec(SCHEMA)
      this.db = opened
      return opened
    } catch (error) {
      try { opened.close() } catch { /* Ignore cleanup failure on damaged SQLite file. */ }
      throw error
    }
  }

  private rollbackQuietly(db: DatabaseSync): void {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* Transaction may already have rolled back automatically. */
    }
  }

  /**
   * Read only the requested current revisions; a missing, malformed, or inaccessible cache is a miss.
   * @param keys - Already authorized record ID and revision pairs.
   * @param fingerprint - Embedding space identity.
   * @returns Parsed vectors by record ID.
   */
  load(keys: readonly { id: string; revision: string }[], fingerprint: string): Map<string, number[]> {
    const result = new Map<string, number[]>()
    if (keys.length === 0) return result
    try {
      const db = this.ensureDb(false)
      if (db === undefined) return result
      const model = hash(fingerprint)
      const metaRow = db.prepare('SELECT dimension FROM vector_meta WHERE model_hash = ?').get(model) as { dimension?: number } | undefined
      const dimension = metaRow?.dimension
      if (typeof dimension !== 'number') return result
      const expectedRevById = new Map(keys.map(k => [k.id, hash(k.revision)]))
      const chunkSize = 200
      for (let offset = 0; offset < keys.length; offset += chunkSize) {
        const chunk = keys.slice(offset, offset + chunkSize)
        const placeholders = chunk.map(() => '?').join(', ')
        const ids = chunk.map(k => k.id)
        const rows = db.prepare(
          `SELECT id, revision_hash, vector FROM embedding_v2 WHERE embedding_model = ? AND id IN (${placeholders})`,
        ).all(model, ...ids) as { id: string; revision_hash: string; vector: string }[]
        for (const row of rows) {
          if (expectedRevById.get(row.id) !== row.revision_hash) continue
          try {
            const vector = decodeVector(row.vector, dimension)
            if (vector !== undefined) result.set(row.id, vector)
          } catch { /* A damaged vector is a cache miss. */ }
        }
        // 兼容旧单主键表读取尚未迁移的既有条目
        const missingIds = ids.filter(id => !result.has(id))
        if (missingIds.length > 0) {
          const legacyPlaceholders = missingIds.map(() => '?').join(', ')
          const legacyRows = db.prepare(
            `SELECT id, revision_hash, vector FROM embedding WHERE embedding_model = ? AND id IN (${legacyPlaceholders})`,
          ).all(model, ...missingIds) as { id: string; revision_hash: string; vector: string }[]
          for (const row of legacyRows) {
            if (expectedRevById.get(row.id) !== row.revision_hash) continue
            try {
              const vector = decodeVector(row.vector, dimension)
              if (vector !== undefined) result.set(row.id, vector)
            } catch { /* A damaged vector is a cache miss. */ }
          }
        }
      }
    } catch { /* Derived cache access does not alter fact availability. */ }
    return result
  }

  /**
   * Persist a batch of derived vectors and their model dimension in one immediate transaction.
   * @param entries - Validated current record ID, revision, and finite nonzero vector tuples.
   * @param fingerprint - Embedding space identity.
   * @returns Whether the batch transaction committed durably.
   */
  saveEmbeddings(
    entries: readonly { id: string; revision: string; vector: readonly number[] }[],
    fingerprint: string,
  ): boolean {
    if (this.closed || this.readOnly) return false
    if (entries.length === 0) return true
    const first = entries[0]
    if (first === undefined || first.vector.length === 0) return false
    const dimension = first.vector.length
    if (entries.some(entry => entry.vector.length !== dimension)) return false
    let db: DatabaseSync | undefined
    let inTransaction = false
    try {
      db = this.ensureDb(true)
      if (db === undefined) return false
      const model = hash(fingerprint)
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      db.prepare(`
        INSERT INTO vector_meta(model_hash, dimension) VALUES (?, ?)
        ON CONFLICT(model_hash) DO UPDATE SET dimension = excluded.dimension
      `).run(model, dimension)
      const upsert = db.prepare(`
        INSERT INTO embedding_v2(id, revision_hash, embedding_model, vector) VALUES (?, ?, ?, ?)
        ON CONFLICT(id, embedding_model) DO UPDATE SET revision_hash = excluded.revision_hash,
        vector = excluded.vector
      `)
      for (const entry of entries) {
        upsert.run(entry.id, hash(entry.revision), model, JSON.stringify(Array.from(entry.vector)))
      }
      db.exec('COMMIT')
      inTransaction = false
      return true
    } catch {
      if (inTransaction && db !== undefined) this.rollbackQuietly(db)
      return false
    }
  }

  /**
   * Store one derived vector and its model dimension in the same transaction.
   * @param id - Still-live record ID.
   * @param revision - Revision checked after embedding.
   * @param fingerprint - Embedding space identity.
   * @param vector - Finite, nonzero candidate vector.
   * @returns Whether the derived vector was durably committed.
   */
  saveEmbedding(id: string, revision: string, fingerprint: string, vector: readonly number[]): boolean {
    return this.saveEmbeddings([{ id, revision, vector }], fingerprint)
  }

  /**
   * Remove a fact's cache entry after a committed correction or forget.
   * @param id - Record whose derived vector is no longer valid.
   */
  deleteEmbedding(id: string): void {
    if (this.closed || this.readOnly) return
    try {
      const db = this.ensureDb(false)
      if (db === undefined) return
      db.prepare('DELETE FROM embedding_v2 WHERE id = ?').run(id)
      db.prepare('DELETE FROM embedding WHERE id = ?').run(id)
    } catch { /* Subsequent lookups still require a current fact revision. */ }
  }

  /**
   * Discard vectors for an embedding space whose query and candidate dimensions disagree.
   * @param fingerprint - Identity of the affected embedding space.
   */
  resetModel(fingerprint: string): void {
    if (this.closed || this.readOnly) return
    let db: DatabaseSync | undefined
    let inTransaction = false
    try {
      db = this.ensureDb(false)
      if (db === undefined) return
      const model = hash(fingerprint)
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      db.prepare('DELETE FROM vector_meta WHERE model_hash = ?').run(model)
      db.prepare('DELETE FROM embedding_v2 WHERE embedding_model = ?').run(model)
      db.prepare('DELETE FROM embedding WHERE embedding_model = ?').run(model)
      db.exec('COMMIT')
      inTransaction = false
    } catch {
      if (inTransaction && db !== undefined) this.rollbackQuietly(db)
    }
  }

  /**
   * Close the resident SQLite connection when the owning memory plugin unloads.
   */
  close(): void {
    this.closed = true
    const db = this.db
    this.db = undefined
    if (db !== undefined) {
      try {
        db.close()
      } catch {
        /* Ignore SQLite close errors during shutdown. */
      }
    }
  }
}
