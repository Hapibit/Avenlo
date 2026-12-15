import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, expect, test } from 'vitest'
import { detectKnowledgeFormat, parseDocumentBytes, readDocumentSlice } from '../src/codfish/import.ts'
import { WorkspaceKnowledgeStore as CodfishWorkspaceStore } from '../src/codfish/backend.ts'
import {
  activeKnowledgeWorkerCount,
  closeCodfishDatabases,
  CodfishIndexIdentityError,
  disposeAllKnowledgeWorkers,
  disposeKnowledgeWorker,
  pathsMissingEmbeddingsAsync,
  publishKnowledgeSnapshot,
  readCommittedSnapshot,
  readCommittedSnapshotAsync,
  readCommittedSnapshotWorker,
  runSqliteWorkerTask,
  searchCodfishIndex,
  searchCodfishIndexAsync,
  WorkerTaskAbortedError,
} from '../src/codfish/index.ts'
import { WorkspaceKnowledgeStore } from '../src/store.ts'
import type { KnowledgeFileEntry, KnowledgeIndexDocument, KnowledgePdfOcr } from '../src/types.ts'
import { canonicalWorkspaceRoot, computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf } from './fixtures.ts'

afterEach(() => {
  closeCodfishDatabases()
})

function file(relativePath: string, text: string, revision: string, section?: string): KnowledgeFileEntry {
  return {
    relativePath,
    format: 'text',
    size: text.length,
    mtimeMs: 1,
    sha256: revision.repeat(64),
    status: 'indexed',
    chunks: [{ text, ...(section === undefined ? {} : { section }) }],
  }
}

function snapshot(workspaceRoot: string, entries: readonly KnowledgeFileEntry[]): KnowledgeIndexDocument {
  return {
    version: 1,
    workspaceRoot,
    workspaceHash: 'test-codfish-workspace',
    lastSyncedAt: null,
    files: Object.fromEntries(entries.map(entry => [entry.relativePath, entry])),
  }
}

async function measureEventLoop<T>(work: () => Promise<T>) {
  const start = performance.now()
  let lastTick = start
  let maxLagMs = 0
  const intervalMs = 5
  const sampler = setInterval(() => {
    const now = performance.now()
    maxLagMs = Math.max(maxLagMs, now - lastTick - intervalMs)
    lastTick = now
  }, intervalMs)
  try {
    const result = await work()
    const elapsedMs = performance.now() - start
    await wait(intervalMs)
    return { result, elapsedMs, maxLagMs }
  } finally {
    clearInterval(sampler)
  }
}

test('imports and replaces a 9.8 MiB CSV through the Codfish workspace store without a long event loop stall', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-large-csv-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(directory, 'dsh-home')
  let indexPathToDispose: string | undefined
  try {
    const workspacePath = join(directory, 'workspace')
    await mkdir(workspacePath)
    const workspace = await canonicalWorkspaceRoot(workspacePath)
    const path = 'large-metrics.csv'
    const sourcePath = join(workspace, path)
    const row = 'component_gateway,owner_platform,status_healthy,detail_padding_0123456789abcdef\n'
    const rowCount = Math.floor((9.8 * 1024 * 1024) / row.length)
    const body = `component,owner,status,detail\n${row.repeat(rowCount)}`
    const publication: { elapsedMs: number; maxLagMs: number }[] = []
    const store = new WorkspaceKnowledgeStore(workspace, computeWorkspaceHash(workspace), {
      indexFilename: 'codfish-v1.2.6.sqlite',
      detectKnowledgeFormat,
      parseDocumentBytes,
      readDocumentSlice,
      readCommittedSnapshot,
      readCommittedSnapshotAsync,
      async publishKnowledgeSnapshot(...args) {
        publication.push(await measureEventLoop(() => publishKnowledgeSnapshot(...args)))
      },
      searchIndex: (indexPath, query, generation, limit, pathPrefix, queryVector, expectedWorkspaceHash) =>
        searchCodfishIndex(indexPath, query, generation, limit, pathPrefix, queryVector, expectedWorkspaceHash),
    })
    indexPathToDispose = store.indexFilePath

    await writeFile(sourcePath, `${body}final_row,终检,passed,original4059\n`)
    const first = await measureEventLoop(() => store.sync())
    const initial = searchCodfishIndex(store.indexFilePath, 'original4059', 1, 1)
    expect(first.result.added).toEqual([path])
    expect(first.result.totalChunks).toBeGreaterThan(1000)
    expect(initial.hits).toHaveLength(1)

    await writeFile(sourcePath, `${body}final_row,终检,passed,replaced4059\n`)
    const next = await measureEventLoop(() => store.sync())
    const updated = searchCodfishIndex(store.indexFilePath, 'replaced4059', 2, 1)
    expect(next.result.updated).toEqual([path])
    expect(next.result.totalChunks).toBe(first.result.totalChunks)
    expect(updated.hits).toMatchObject([{ path }])
    expect(updated.hits[0]?.sha256).not.toBe(initial.hits[0]?.sha256)
    expect(searchCodfishIndex(store.indexFilePath, 'original4059', 2, 1).total).toBe(0)

    const timings = [first, next].map(({ elapsedMs, maxLagMs }) => ({ elapsedMs, maxLagMs }))
    for (const measurement of [...timings, ...publication]) {
      expect(measurement.maxLagMs, JSON.stringify({ fullSync: timings, publication })).toBeLessThan(100)
    }
  } finally {
    if (indexPathToDispose !== undefined) {
      closeCodfishDatabases(indexPathToDispose)
      await disposeKnowledgeWorker(indexPathToDispose)
    }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

test('ranks heading and filename matches with local Codfish scoring and confines top K to literal paths', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-rank-'))
  try {
    const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
    const body = file('notes/a.md', '冷却系统\n步', 'a')
    const heading = file('notes[old]/b.md', '步', 'b', '冷却系统')
    const title = file('notes[old]/冷却系统.md', 'topic29', 'c')
    await publishKnowledgeSnapshot(indexPath, snapshot(directory, [body, heading, title]), [], new Map(), async () => {}, null)

    const ranked = searchCodfishIndex(indexPath, '冷却', 1, 10)
    expect(ranked).toMatchObject({
      total: 3,
      retrievalMode: 'lexical',
      hits: [
        { path: heading.relativePath, sha256: heading.sha256, index: 0 },
        { path: body.relativePath, sha256: body.sha256, index: 0 },
        { path: title.relativePath, sha256: title.sha256, index: 0 },
      ],
    })
    expect(ranked.hits[0]!.score - ranked.hits[1]!.score).toBeCloseTo(0.04, 6)
    expect(ranked.hits[2]!.score).toBeCloseTo(0.1, 6)
    expect(searchCodfishIndex(indexPath, '冷', 1, 1, 'notes')).toMatchObject({
      total: 1,
      hits: [{ path: body.relativePath }],
    })
    expect(searchCodfishIndex(indexPath, '冷却', 1, 1, 'notes[old]')).toMatchObject({
      total: 2,
      hits: [{ path: heading.relativePath }],
    })
    // topic106 and topic29 hash to the same signed bucket in Codfish 1.2.6.
    expect(searchCodfishIndex(indexPath, 'topic106', 1, 10)).toEqual({ total: 0, hits: [], retrievalMode: 'lexical' })

    const db = new DatabaseSync(indexPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT engine FROM codfish_index_state WHERE id = 1').get())
        .toMatchObject({ engine: 'CodfishYao/dsh-knowledge-base-local@1.2.6' })
      expect(db.prepare('SELECT document_count FROM codfish_document_frequency WHERE term = ?').get('冷却'))
        .toMatchObject({ document_count: 2 })
    } finally {
      db.close()
    }
  } finally {
    closeCodfishDatabases()
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps one committed workspace generation while it validates, and reopens revised SHA and model vectors together', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-commit-'))
  try {
    const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
    const original = file('notes/a.md', 'refrigeration', 'a')
    const removed = file('notes/b.md', 'chlorophyll', 'b')
    const document = { ...snapshot(directory, [original, removed]), embeddingModel: 'local-model' }
    const vectors = new Map([[original.relativePath, [[3, 0]]], [removed.relativePath, [[0, 7]]]])
    await publishKnowledgeSnapshot(indexPath, document, [], vectors, async () => {
      expect(readCommittedSnapshot(indexPath)).toBeUndefined()
    }, null)

    const first = readCommittedSnapshot(indexPath)
    expect(first?.generation).toBe(1)
    expect(readCommittedSnapshot(indexPath, first)).toBe(first)
    expect(() => readCommittedSnapshot(indexPath, first, 'different-workspace')).toThrow(CodfishIndexIdentityError)
    expect(() => searchCodfishIndex(indexPath, 'refrigeration', 1, 10, undefined, undefined, 'different-workspace'))
      .toThrow(CodfishIndexIdentityError)
    expect(searchCodfishIndex(indexPath, 'cooling', 1, 10, undefined, [1, 0])).toMatchObject({
      total: 1,
      retrievalMode: 'vector',
      hits: [{ path: original.relativePath, sha256: original.sha256 }],
    })
    expect(searchCodfishIndex(indexPath, 'refrigeration', 1, 10, undefined, [0, 1])).toMatchObject({
      total: 2,
      retrievalMode: 'hybrid',
    })
    expect(searchCodfishIndex(indexPath, 'cooling', 1, 1, removed.relativePath, [1, 0])).toEqual({
      total: 0, hits: [], retrievalMode: 'lexical',
    })

    const revised = file(original.relativePath, 'cyan', 'c')
    const next = snapshot(directory, [revised])
    const changes = [original.relativePath, removed.relativePath]
    await expect(publishKnowledgeSnapshot(indexPath, next, changes, new Map(), async () => {
      expect(readCommittedSnapshot(indexPath)).toEqual(first)
      expect(searchCodfishIndex(indexPath, 'chlorophyll', 1, 10).total).toBe(1)
      throw new Error('workspace was revoked')
    }, 1)).rejects.toThrow('workspace was revoked')
    expect(readCommittedSnapshot(indexPath)).toEqual(first)

    await expect(publishKnowledgeSnapshot(indexPath, { ...next, workspaceHash: 'foreign' }, changes, new Map(), async () => {}, 1))
      .rejects.toThrow('归属不匹配')
    await publishKnowledgeSnapshot(indexPath, next, changes, new Map(), async () => {}, 1)
    await expect(publishKnowledgeSnapshot(indexPath, document, changes, vectors, async () => {}, 1))
      .rejects.toThrow('已由其他操作更新')
    expect(readCommittedSnapshot(indexPath)?.generation).toBe(2)
    expect(searchCodfishIndex(indexPath, 'refrigeration', 1, 10).total).toBe(0)
    expect(searchCodfishIndex(indexPath, 'chlorophyll', 2, 10).total).toBe(0)
    expect(searchCodfishIndex(indexPath, 'cyan', 2, 10, original.relativePath, [1, 0])).toMatchObject({
      total: 1,
      retrievalMode: 'lexical',
      hits: [{ path: revised.relativePath, sha256: revised.sha256, index: 0 }],
    })
  } finally {
    closeCodfishDatabases()
    await rm(directory, { recursive: true, force: true })
  }
})

test('retains separate source citations and corpus counts for identical file content', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-identical-'))
  try {
    const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
    const first = file('a/notes.md', 'blueprint', 'a')
    const other = { ...first, relativePath: 'b/notes.md' }
    await publishKnowledgeSnapshot(indexPath, snapshot(directory, [first, other]), [], new Map(), async () => {}, null)
    expect(searchCodfishIndex(indexPath, 'blueprint', 1, 2)).toMatchObject({
      total: 2, hits: [{ path: first.relativePath, sha256: first.sha256 }, { path: other.relativePath, sha256: first.sha256 }],
    })

    await publishKnowledgeSnapshot(indexPath, snapshot(directory, [other]), [first.relativePath], new Map(), async () => {}, 1)
    expect(searchCodfishIndex(indexPath, 'blueprint', 2, 2)).toMatchObject({
      total: 1, hits: [{ path: other.relativePath, sha256: other.sha256 }],
    })
    const db = new DatabaseSync(indexPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT document_count FROM codfish_document_frequency WHERE term = ?').get('blueprint'))
        .toMatchObject({ document_count: 1 })
    } finally {
      db.close()
    }
  } finally {
    closeCodfishDatabases()
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects old and foreign database identities without touching their contents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-foreign-'))
  try {
    for (const [identity, version] of [['0', 0], ['0x41564b42', 1], ['0x41564346', 19]]) {
      const indexPath = join(directory, `${identity}.sqlite`)
      const foreign = new DatabaseSync(indexPath)
      foreign.exec(`PRAGMA application_id = ${identity}; PRAGMA user_version = ${version};
        CREATE TABLE confidential (data TEXT); INSERT INTO confidential VALUES ('foreign source')`)
      foreign.close()
      const before = await readFile(indexPath)
      expect(() => readCommittedSnapshot(indexPath)).toThrow(CodfishIndexIdentityError)
      expect(() => searchCodfishIndex(indexPath, 'foreign source', 1, 10)).toThrow(CodfishIndexIdentityError)
      await expect(publishKnowledgeSnapshot(indexPath, snapshot(directory, []), [], new Map(), async () => {}, null))
        .rejects.toThrow(CodfishIndexIdentityError)
      expect(await readFile(indexPath)).toEqual(before)
    }

    const invalidPath = join(directory, 'not-sqlite.sqlite')
    const invalidBytes = Buffer.from('foreign document with a misleading file suffix')
    await writeFile(invalidPath, invalidBytes)
    expect(() => readCommittedSnapshot(invalidPath)).toThrow(CodfishIndexIdentityError)
    await expect(publishKnowledgeSnapshot(invalidPath, snapshot(directory, []), [], new Map(), async () => {}, null))
      .rejects.toThrow(CodfishIndexIdentityError)
    expect(await readFile(invalidPath)).toEqual(invalidBytes)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('serializes subsequent worker tasks and disposal after an aborted in-flight worker request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-worker-abort-serial-'))
  const dbPath = join(directory, 'raglite.sqlite')
  try {
    const rev = { path: 'notes/a.md', sha256: 'a'.repeat(64) }
    await runSqliteWorkerTask(dbPath, {
      kind: 'raglite-replace',
      request: {
        dbPath,
        source: {
          ...rev,
          format: 'text',
          chunks: [{ text: 'alpha beta gamma worker serialization test' }],
        },
      },
    })

    const controller = new AbortController()
    const abortedSearch = runSqliteWorkerTask(
      dbPath,
      {
        kind: 'raglite-search',
        request: { dbPath, query: 'alpha', active: [rev], limit: 5 },
      },
      { signal: controller.signal },
    )
    controller.abort(new Error('caller cancelled search'))
    await expect(abortedSearch).rejects.toThrow('caller cancelled search')

    const followUp = await runSqliteWorkerTask(dbPath, {
      kind: 'raglite-search',
      request: { dbPath, query: 'alpha', active: [rev], limit: 5 },
    })
    expect(followUp.hits).toHaveLength(1)
  } finally {
    await disposeKnowledgeWorker(dbPath)
    await rm(directory, { recursive: true, force: true })
  }
})

test('executes searchCodfishIndexAsync inside the resident worker pool instead of opening SQLite synchronously', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-async-worker-'))
  const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
  try {
    const entry = file('notes/guide.md', 'worker_offload_token verified inside worker', 'd')
    await publishKnowledgeSnapshot(indexPath, snapshot(directory, [entry]), [], new Map(), async () => {}, null)
    await disposeAllKnowledgeWorkers()
    expect(activeKnowledgeWorkerCount()).toBe(0)

    const result = await searchCodfishIndexAsync(indexPath, 'worker_offload_token', 1, 5)
    expect(result.hits).toMatchObject([{ path: entry.relativePath, sha256: entry.sha256 }])
    expect(activeKnowledgeWorkerCount()).toBe(1)
  } finally {
    closeCodfishDatabases()
    await disposeKnowledgeWorker(indexPath)
    await rm(directory, { recursive: true, force: true })
  }
})

test('offloads snapshot and missing-embedding reads to the resident worker with unchanged fast path and live OCR source', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-snapshot-worker-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(directory, 'dsh-home')
  const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
  try {
    const withVec = file('notes/with-vec.md', 'alpha vector content', 'a')
    const withoutVec = file('notes/missing-vec.md', 'beta lexical content', 'b')
    const doc = { ...snapshot(directory, [withVec, withoutVec]), embeddingModel: 'local-embed-v1' }
    await publishKnowledgeSnapshot(
      indexPath,
      doc,
      [],
      new Map([[withVec.relativePath, [[1, 0]]]]),
      async () => {},
      null,
    )
    await disposeAllKnowledgeWorkers()
    expect(activeKnowledgeWorkerCount()).toBe(0)

    const loaded = await readCommittedSnapshotAsync(indexPath, undefined, 'test-codfish-workspace')
    expect(loaded?.generation).toBe(1)
    expect(activeKnowledgeWorkerCount()).toBe(1)

    // Unchanged fast path returns status-only without cloning snapshot_json and preserves cached object identity.
    const rawUnchanged = readCommittedSnapshotWorker({
      indexPath,
      expectedGeneration: 1,
      expectedWorkspaceHash: 'test-codfish-workspace',
    })
    expect(rawUnchanged).toEqual({ status: 'unchanged' })
    const reused = await readCommittedSnapshotAsync(indexPath, loaded, 'test-codfish-workspace')
    expect(reused).toBe(loaded)

    await expect(readCommittedSnapshotAsync(indexPath, loaded, 'wrong-workspace'))
      .rejects.toThrow(CodfishIndexIdentityError)

    const missing = await pathsMissingEmbeddingsAsync(indexPath, 'test-codfish-workspace', 1, 'local-embed-v1')
    expect(missing).toEqual([withoutVec.relativePath])

    // Dynamic WorkspacePdfOcrSource getter lets enabling OCR later index previously ocr_required PDFs on sync.
    const workspaceDir = join(directory, 'ocr-workspace')
    await mkdir(workspaceDir)
    const canonicalRoot = await canonicalWorkspaceRoot(workspaceDir)
    await writeFile(join(canonicalRoot, 'scan.pdf'), buildTestPdf(['']))
    let liveOcr: KnowledgePdfOcr | undefined
    const store = new CodfishWorkspaceStore(
      canonicalRoot,
      computeWorkspaceHash(canonicalRoot),
      {},
      undefined,
      () => liveOcr,
    )
    try {
      const initialSync = await store.sync()
      expect(initialSync.ocrRequired.map(item => item.path)).toEqual(['scan.pdf'])

      liveOcr = {
        key: 'local-ppocr-v5',
        async recognizePages(_bytes, pages) {
          return pages.map(page => ({ page, text: `recognized_scan_page_${page}_token` }))
        },
      }
      const ocrSync = await store.sync()
      expect(ocrSync.updated).toEqual(['scan.pdf'])
      expect(ocrSync.ocrRequired).toEqual([])
      const searchRes = await store.search('recognized_scan_page_1_token', { autoSync: false })
      expect(searchRes.hits).toMatchObject([{ path: 'scan.pdf', page: 1, ocr: true }])
    } finally {
      await store.close()
    }
  } finally {
    closeCodfishDatabases()
    await disposeAllKnowledgeWorkers()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(directory, { recursive: true, force: true })
  }
})

test('cooperatively cancels codfish-search via SharedArrayBuffer and keeps the resident worker reusable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-codfish-cancel-'))
  const indexPath = join(directory, 'codfish-v1.2.6.sqlite')
  try {
    const chunks = Array.from({ length: 300 }, (_, idx) => ({
      text: `shared_cancel_probe chunk number ${idx} with distinct term_${idx}`,
    }))
    const largeEntry: KnowledgeFileEntry = {
      relativePath: 'notes/large.md',
      format: 'text',
      size: 16_384,
      mtimeMs: 1,
      sha256: 'e'.repeat(64),
      status: 'indexed',
      chunks,
    }
    await publishKnowledgeSnapshot(indexPath, snapshot(directory, [largeEntry]), [], new Map(), async () => {}, null)

    const cancelBuffer = new SharedArrayBuffer(4)
    Atomics.store(new Int32Array(cancelBuffer), 0, 1)
    expect(() => searchCodfishIndex(indexPath, 'shared_cancel_probe', 1, 10, undefined, undefined, undefined, cancelBuffer))
      .toThrow(WorkerTaskAbortedError)

    const controller = new AbortController()
    const aborted = searchCodfishIndexAsync(
      indexPath,
      'shared_cancel_probe',
      1,
      10,
      undefined,
      undefined,
      'test-codfish-workspace',
      controller.signal,
    )
    controller.abort(new Error('codfish search cancelled'))
    await expect(aborted).rejects.toThrow('codfish search cancelled')

    const followUp = await searchCodfishIndexAsync(
      indexPath,
      'shared_cancel_probe',
      1,
      5,
      undefined,
      undefined,
      'test-codfish-workspace',
    )
    expect(followUp.total).toBe(300)
    expect(followUp.hits).toHaveLength(5)
    expect(activeKnowledgeWorkerCount()).toBe(1)

    await disposeAllKnowledgeWorkers()
    expect(() => runSqliteWorkerTask(
      indexPath,
      { kind: 'codfish-search', request: { indexPath, query: 'shared_cancel_probe', generation: 1, limit: 1 } },
      { signal: AbortSignal.abort(new Error('pre-aborted worker call')) },
    )).toThrow('pre-aborted worker call')
    expect(activeKnowledgeWorkerCount()).toBe(0)
  } finally {
    closeCodfishDatabases()
    await disposeKnowledgeWorker(indexPath)
    await rm(directory, { recursive: true, force: true })
  }
})
