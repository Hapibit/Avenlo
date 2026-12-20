import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as raglitePlugin from '../src/raglite.ts'
import { readCitationPreview } from '../src/raglite/citation-grounding.ts'
import { fuseMultiLibraryHits } from '../src/raglite/multi-fusion.ts'
import {
  linkedFolderTag,
  normalizePathKey,
  validateLinkedFolderPath,
} from '../src/raglite/folder-validation.ts'
import { syncLinkedFolder, type LinkedFolderStoreTarget } from '../src/raglite/folder-sync.ts'
import { createLinkedFolderLibraryHandlers, LibraryFolderWatcher, reconcileStartupLibraryWatchers } from '../src/raglite/folder-watcher.ts'
import {
  closeRagliteDatabases,
  executeRagliteRemove,
  executeRagliteReplace,
  executeRagliteSearch,
  getRagliteSq8VectorCacheStats,
  getRagliteVectorCacheStats,
  invalidateRagliteVectorCache,
} from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { KNOWLEDGE_ORIGINAL_DIRECTORY, type WorkspaceKnowledgeUpload } from '../src/upload.ts'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeUpload(name: string, content: string | Uint8Array, extra?: Partial<WorkspaceKnowledgeUpload>): WorkspaceKnowledgeUpload {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  return {
    name,
    body: Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>,
    signal: AbortSignal.timeout(30_000),
    validateWorkspace: async () => {},
    reportIncomplete: () => {},
    ...extra,
  }
}

describe('Knowledge Base 2.0 Wave 2 performance, quantization, and security invariants', () => {
  const tempDirs: string[] = []
  const openStores: RagliteWorkspaceStore[] = []
  const openWatchers: LibraryFolderWatcher[] = []
  const openContexts: Context[] = []

  const makeTemp = async (prefix: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await Promise.allSettled(openWatchers.splice(0).map(w => w.dispose()))
    await Promise.allSettled(openStores.splice(0).map(s => s.close()))
    await Promise.allSettled(openContexts.splice(0).map(c => c.fiber.dispose()))
    closeRagliteDatabases()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects Windows \\\\?\\ system paths, UNC network shares, and normalizes drive letter tags', async () => {
    await expect(validateLinkedFolderPath('\\\\?\\C:\\Windows')).rejects.toThrow(/系统目录|不能关联/u)
    await expect(validateLinkedFolderPath('\\\\?\\C:\\Windows\\System32')).rejects.toThrow(/系统目录|不能关联/u)
    await expect(validateLinkedFolderPath('\\\\localhost\\c$\\Windows')).rejects.toThrow(/网络共享|UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\?\\UNC\\localhost\\c$\\Windows')).rejects.toThrow(/网络共享|UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\.\\PhysicalDrive0')).rejects.toThrow(/网络共享|UNC|设备路径/u)

    expect(normalizePathKey('\\\\?\\C:\\Docs\\Note\\')).toBe(normalizePathKey('c:/docs/note'))
    expect(linkedFolderTag('C:\\Work\\Docs')).toBe(linkedFolderTag('c:\\work\\docs\\'))
    expect(linkedFolderTag('\\\\?\\D:\\Work\\Docs')).toBe(linkedFolderTag('d:\\work\\docs'))
  })

  it('batches linked-folder sync in O(N) with 1 save and preserves indexed docs when scan hits maxFiles (truncated: true)', async () => {
    const base = await makeTemp('avenlo-wave2-batch-trunc-')
    const workspaceRoot = join(base, 'ws')
    const stateDir = join(base, 'state')
    const linkedDir = join(base, 'linked')
    await Promise.all([
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(linkedDir, { recursive: true }),
    ])

    const store = new RagliteWorkspaceStore(workspaceRoot, 'a'.repeat(24), stateDir, createNodeRagliteEngine(stateDir), {
      workspaceId: 'ws-batch',
      allowCrossWorkspace: true,
    })
    openStores.push(store)

    // Create 30 files and sync cleanly first via importOriginalsBatch.
    await Promise.all(Array.from({ length: 30 }, (_, i) =>
      writeFile(join(linkedDir, `doc-${String(i).padStart(3, '0')}.md`), `# Document ${i}\nBatch content token batch-${i}.`, 'utf8')))
    const target: LinkedFolderStoreTarget = { libraryId: 'lib-1', libraryDir: stateDir, store, maxFiles: 30 }
    const syncOnce = await syncLinkedFolder(target, linkedDir, AbortSignal.timeout(30_000))
    expect(syncOnce.added).toHaveLength(30)
    expect(syncOnce.truncated).toBeUndefined()

    // Now add one more file so scan hits maxFiles = 20 -> truncated: true and MUST NOT delete the 10 excluded docs!
    const skippedNotices: unknown[] = []
    await writeFile(join(linkedDir, 'doc-999.md'), '# Overflow doc', 'utf8')
    const truncatedSync = await syncLinkedFolder({ ...target, maxFiles: 20 }, linkedDir, AbortSignal.timeout(30_000), (_p, err) => {
      skippedNotices.push(err)
    })
    expect(truncatedSync.truncated).toBe(true)
    expect(truncatedSync.removed).toEqual([])
    expect(skippedNotices.length).toBeGreaterThanOrEqual(1)
    expect((await store.indexedFileRefs()).size).toBe(30)

    const batchDir = join(base, 'state-batch')
    await mkdir(batchDir, { recursive: true })
    const batchStore = new RagliteWorkspaceStore('', 'b'.repeat(24), batchDir, createNodeRagliteEngine(batchDir), {
      workspaceId: '',
      allowCrossWorkspace: true,
    })
    openStores.push(batchStore)
    const batchNotifies: number[] = []
    const batchWatchAbort = new AbortController()
    const batchWatchLoop = (async () => {
      for await (const s of batchStore.watchStatus(batchWatchAbort.signal)) batchNotifies.push(s.indexedFileCount)
    })()
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))

    const startBatchMs = performance.now()
    await batchStore.importOriginalsBatch(
      Array.from({ length: 40 }, (_, i) => () => makeUpload(`item-${i}.md`, `# Batch ${i}\nPayload ${i}`)),
      AbortSignal.timeout(30_000),
    )
    const batchMs = performance.now() - startBatchMs
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))
    batchWatchAbort.abort()
    await Promise.allSettled([batchWatchLoop])

    expect(batchNotifies.at(-1)).toBe(40)
    expect(batchNotifies.length).toBeLessThanOrEqual(3)
    expect(batchMs).toBeLessThan(5_000)

    await batchStore.close()
    await store.close()
  })

  it('uses stat-fingerprint fast path (checkStoredOriginal) + manifest memory cache in RagliteWorkspaceStore.search', async () => {
    const base = await makeTemp('avenlo-wave2-store-fastpath-')
    const workspaceRoot = join(base, 'ws')
    const stateDir = join(base, 'state')
    await Promise.all([mkdir(workspaceRoot, { recursive: true }), mkdir(stateDir, { recursive: true })])

    const store = new RagliteWorkspaceStore(workspaceRoot, 'c'.repeat(24), stateDir, createNodeRagliteEngine(stateDir), {
      workspaceId: 'ws-fast',
    })
    openStores.push(store)
    const payload = [
      '# Latency Benchmark Doc',
      'alpha_unique_anchor_phrase is verified via stat fingerprint cache.',
      ...Array.from({ length: 15_000 }, (_, i) => `Padding line ${i} keeping original slot large for read benchmark.`),
    ].join('\n')
    await store.importOriginal(makeUpload('large-bench.md', payload))

    const coldStart = performance.now()
    const res1 = await store.search('alpha_unique_anchor_phrase', { topK: 3 })
    const coldMs = performance.now() - coldStart
    expect(res1.hits).toHaveLength(1)

    const warmStart = performance.now()
    for (let i = 0; i < 10; i += 1) {
      expect((await store.search('alpha_unique_anchor_phrase', { topK: 3 })).hits).toHaveLength(1)
    }
    const warmAvgMs = (performance.now() - warmStart) / 10
    expect(warmAvgMs).toBeLessThan(40)
    console.info(`[STORE_SEARCH_CACHE] coldMs=${coldMs.toFixed(2)} warmAvgMs=${warmAvgMs.toFixed(2)}`)

    expect((await store.status()).indexedFileCount).toBe(1)

    const manifestRaw = JSON.parse(await readFile(join(stateDir, 'originals.json'), 'utf8')) as {
      readonly files: ReadonlyArray<{ readonly current: { readonly slot: string } }>
    }
    const slotDir = manifestRaw.files[0]?.current.slot
    expect(slotDir).toBeDefined()
    if (slotDir !== undefined) {
      await writeFile(join(stateDir, slotDir, '.avenlo', 'knowledge', 'large-bench.md'), Buffer.alloc(Buffer.byteLength(payload, 'utf8'), 0x20))
      expect((await store.search('alpha_unique_anchor_phrase', { topK: 3 })).hits).toHaveLength(0)
    }
    await store.close()
  })

  it('activates SQ8 quantized vector cache past 32 MiB Float32 budget with 100% Top-5 accuracy, coarse Top-max(4K,64), and incremental sync', async () => {
    const base = await makeTemp('avenlo-wave2-sq8-')
    const dbPath = join(base, 'raglite-sqlite-v1.sqlite')
    const dims = 4096
    const totalChunks = 2120 // 2120 * 4096 * 4 = 34,734,080 bytes (> 32 MiB Float32); SQ8 ~= 8.7 MiB (< 32 MiB)
    const docsCount = 20
    const chunksPerDoc = totalChunks / docsCount

    const basisCache = new Map<number, number[]>()
    const makeVec = (hotSlot: number): number[] => {
      const existing = basisCache.get(hotSlot)
      if (existing !== undefined) return existing
      const v = Array.from({ length: dims }, (_, d) => (d === hotSlot ? 1 : (d % 17 === 0 ? 0.01 : 0)))
      basisCache.set(hotSlot, v)
      return v
    }

    const docPayloads: Array<{ readonly path: string; readonly sha256: string }> = []
    for (let d = 0; d < docsCount; d += 1) {
      const docPath = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/sq8-doc-${d}.md`
      const docSha = sha256(`sq8-${d}-v1`)
      docPayloads.push({ path: docPath, sha256: docSha })
      const chunks = Array.from({ length: chunksPerDoc }, (_, c) => ({
        text: `unmatched_sq8_marker chunk-${d}-${c}`,
      }))
      const segments = Array.from({ length: chunksPerDoc }, (_, c) => ({
        chunkIndex: c,
        segmentIndex: 0,
        vector: makeVec(d * chunksPerDoc + c),
      }))
      executeRagliteReplace({
        dbPath,
        source: { path: docPath, sha256: docSha, format: 'text', chunks },
        vectorModel: 'sq8-4k-test',
        segments,
      })
    }

    expect(getRagliteVectorCacheStats(dbPath).totalBytes).toBe(0)

    const coldStart = performance.now()
    const first = executeRagliteSearch({
      dbPath,
      query: 'qzxwvut_absent_probe',
      active: docPayloads,
      limit: 5,
      embedding: { modelKey: 'sq8-4k-test', vector: makeVec(1234) },
    })
    const coldSq8LoadMs = performance.now() - coldStart
    expect(first.retrievalMode).toBe('vector')
    expect(first.hits[0]?.snippet).toContain(`chunk-${Math.floor(1234 / chunksPerDoc)}-${1234 % chunksPerDoc}`)
    expect(getRagliteVectorCacheStats(dbPath).totalBytes).toBe(0)

    const statsAfterFirst = getRagliteSq8VectorCacheStats(dbPath)
    expect(statsAfterFirst.entries).toBe(1)
    expect(statsAfterFirst.vectorCount).toBe(totalChunks)
    expect(statsAfterFirst.coarseSelections).toBe(64) // max(5 * 4, 64) = 64
    expect(statsAfterFirst.totalBytes).toBeGreaterThan(8 * 1024 * 1024)
    expect(statsAfterFirst.totalBytes).toBeLessThan(10 * 1024 * 1024)

    const targetSlots = [42, 333, 777, 1024, 1555, 1999, 2111, 505, 888, 1777]
    let top1Matches = 0
    const warmStart = performance.now()
    for (const slot of targetSlots) {
      const res = executeRagliteSearch({
        dbPath,
        query: 'qzxwvut_absent_probe',
        active: docPayloads,
        limit: 5,
        embedding: { modelKey: 'sq8-4k-test', vector: makeVec(slot) },
      })
      const expectedMarker = `chunk-${Math.floor(slot / chunksPerDoc)}-${slot % chunksPerDoc}`
      if (res.hits[0]?.snippet.includes(expectedMarker)) top1Matches += 1
    }
    const warmSq8AvgMs = (performance.now() - warmStart) / targetSlots.length
    expect(top1Matches).toBe(targetSlots.length)

    const statsWarm = getRagliteSq8VectorCacheStats(dbPath)
    expect(statsWarm.cacheHits).toBe(targetSlots.length)
    console.info(
      `[SQ8_METRICS] vectors=${totalChunks} sq8Bytes=${statsWarm.totalBytes} coldLoadMs=${coldSq8LoadMs.toFixed(2)} warmAvgMs=${warmSq8AvgMs.toFixed(2)}`,
    )

    // Incremental update & remove keep SQ8 cache coherent without full invalidation.
    const extraPath = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/sq8-extra.md`
    const extraSha = sha256('sq8-extra-v1')
    executeRagliteReplace({
      dbPath,
      source: { path: extraPath, sha256: extraSha, format: 'text', chunks: [{ text: 'incremental sq8 chunk 3999' }] },
      vectorModel: 'sq8-4k-test',
      segments: [{ chunkIndex: 0, segmentIndex: 0, vector: makeVec(3999) }],
    })
    const activeWithExtra = [...docPayloads, { path: extraPath, sha256: extraSha }]
    const extraHit = executeRagliteSearch({
      dbPath,
      query: 'qzxwvut_absent_probe',
      active: activeWithExtra,
      limit: 3,
      embedding: { modelKey: 'sq8-4k-test', vector: makeVec(3999) },
    })
    expect(extraHit.hits[0]?.path).toBe(extraPath)
    expect(getRagliteSq8VectorCacheStats(dbPath).incrementalUpdates).toBe(1)

    executeRagliteRemove({ dbPath, path: extraPath, sha256: extraSha })
    expect(getRagliteSq8VectorCacheStats(dbPath).incrementalRemovals).toBe(1)
    invalidateRagliteVectorCache(dbPath)
    expect(getRagliteSq8VectorCacheStats(dbPath).entries).toBe(0)
  }, 30_000)

  it('coalesces concurrent watcher syncs via inFlight+pending, revalidates startup folders, and rolls back failed linkLibraryFolder', async () => {
    const base = await makeTemp('avenlo-wave2-watcher-coalesce-')
    const validFolder = join(base, 'valid-docs')
    const stateDir = join(base, 'state')
    await Promise.all([mkdir(validFolder, { recursive: true }), mkdir(stateDir, { recursive: true })])
    await writeFile(join(validFolder, 'notes.md'), '# Notes\nCoalescing check.', 'utf8')

    // 1. Startup reconciliation revalidates paths and skips invalid system/missing paths with warning.
    const errors: unknown[] = []
    const watcher = new LibraryFolderWatcher({
      debounceMs: 20,
      onError: (_lib, _folder, err) => { errors.push(err) },
    })
    const store = new RagliteWorkspaceStore('', 'd'.repeat(24), stateDir, createNodeRagliteEngine(stateDir), {
      workspaceId: '',
      allowCrossWorkspace: true,
    })
    openStores.push(store)
    openWatchers.push(watcher)
    const target: LinkedFolderStoreTarget = { libraryId: 'lib-coalesce', libraryDir: stateDir, store }
    await writeFile(join(base, 'registry.json'), '{}', 'utf8')

    await reconcileStartupLibraryWatchers({
      watcher,
      ragliteRootDir: base,
      listRecords: async () => [{ id: 'lib-coalesce', linkedFolders: ['\\\\?\\C:\\Windows', validFolder] }],
      isDeleted: () => false,
      buildTarget: () => target,
      onSyncError: (err) => { errors.push(err) },
      signal: AbortSignal.timeout(10_000),
    })
    expect(watcher.activeSlotCount).toBe(1)
    expect(errors.length).toBeGreaterThanOrEqual(1)
    await watcher.dispose()

    // 2. Coalescing: 6 concurrent syncFolderNow calls while 1st sync is running compress into 2 executions total (1 inFlight + 1 pending).
    const coalescingWatcher = new LibraryFolderWatcher({ debounceMs: 20 })
    openWatchers.push(coalescingWatcher)
    let slowStarted = false
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const slowStore: LinkedFolderStoreTarget['store'] = {
      files: (...args) => store.files(...args),
      indexedFileRefs: async (sig) => {
        if (!slowStarted) {
          slowStarted = true
          await firstGate
        }
        return store.indexedFileRefs(sig)
      },
      importOriginal: upload => store.importOriginal(upload),
      importOriginalsBatch: (uploads, sig) => store.importOriginalsBatch(uploads, sig),
      removeOriginal: (path, sha256, sig, validate, rev) => store.removeOriginal(path, sha256, sig, validate, rev),
    }
    const slowTarget: LinkedFolderStoreTarget = { libraryId: 'lib-coalesce-only', libraryDir: stateDir, store: slowStore }
    const refsSpy = vi.spyOn(slowStore, 'indexedFileRefs')

    const calls = Array.from({ length: 6 }, () => coalescingWatcher.syncFolderNow(slowTarget, validFolder))
    await vi.waitFor(() => { expect(slowStarted).toBe(true) })
    releaseFirst()
    await Promise.all(calls)
    expect(refsSpy).toHaveBeenCalledTimes(2) // 1 initial + 1 coalesced pending (NOT 6!)
    await coalescingWatcher.dispose()

    // 3. linkLibraryFolder transactional rollback on initial sync failure leaves linkedFolders empty.
    let folderList: readonly string[] = []
    const failingHandlers = createLinkedFolderLibraryHandlers({
      listFolders: async () => folderList,
      updateFolders: async (_id, transform) => {
        folderList = transform(folderList)
        return folderList
      },
      resolveTarget: async () => ({
        libraryId: 'lib-rollback',
        libraryDir: stateDir,
        store: {
          files: async () => ({ offset: 0, total: 0, undocumentedOversizedCount: 0, items: [] }),
          indexedFileRefs: async () => { throw new Error('boom-sync-failed') },
          importOriginal: async () => { throw new Error('boom') },
          removeOriginal: async () => {},
        },
      }),
    })
    const rollbackFolder = join(base, 'rollback-dir')
    await mkdir(rollbackFolder, { recursive: true })
    await expect(failingHandlers.linkLibraryFolder('lib-rollback', rollbackFolder)).rejects.toThrow('boom-sync-failed')
    expect(folderList).toEqual([])

    await watcher.dispose()
    await store.close()
  })

  it('bounds 64 MiB text citation previews without OOM, allows valid intra-folder symlinks, and fixes multi-fusion dedup & lexical discrimination', async () => {
    const base = await makeTemp('avenlo-wave2-oom-fusion-')
    const folder = join(base, 'linked')
    const symFolder = join(base, 'sym-linked')
    const subDir = join(symFolder, 'real-sub')
    const libDir = join(base, 'lib')
    await Promise.all([mkdir(folder, { recursive: true }), mkdir(subDir, { recursive: true }), mkdir(libDir, { recursive: true })])

    // Write 64 MiB text file (4 MiB batches) with target quote near line 1,048,577 and measure bounded heap delta.
    const hugePath = join(folder, 'huge-log.txt')
    const fillerBlock = Buffer.from(`${'x'.repeat(63)}\n`.repeat(65_536), 'utf8')
    const handle = await open(hugePath, 'w')
    let currentLine = 1
    try {
      for (let m = 0; m < 16; m += 1) {
        await handle.write(fillerBlock)
        currentLine += 65_536
      }
      await handle.write(Buffer.from('Target huge log quote: zero-oom streaming line window locates this exact sentence.\n', 'utf8'))
    } finally {
      await handle.close()
    }
    const targetLine = currentLine

    await writeFile(join(subDir, 'linked-note.md'), 'Intra-folder symlink quote: allowed safely inside root.', 'utf8')
    let symCreated = false
    try {
      await symlink(subDir, join(symFolder, 'alias-sub'), process.platform === 'win32' ? 'junction' : 'dir')
      symCreated = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EPERM') throw err
    }

    const store = new RagliteWorkspaceStore('', 'e'.repeat(24), libDir, createNodeRagliteEngine(libDir), {
      workspaceId: '', allowCrossWorkspace: true,
    })
    openStores.push(store)

    const heapBefore = process.memoryUsage().heapUsed
    const preview = await readCitationPreview(
      {
        resolveStoreTarget: async () => ({ store, validate: async () => {}, libraryId: 'lib-huge' }),
        resolveLibraryStorage: async () => ({ libraryDir: libDir, linkedFolders: [folder, symFolder] }),
      },
      {
        libraryId: 'lib-huge',
        path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/linked/${linkedFolderTag(folder)}/huge-log.txt`,
        quote: 'zero-oom streaming line window locates this exact sentence.',
        startLine: targetLine,
        endLine: targetLine,
      },
      AbortSignal.timeout(30_000),
    )
    expect(preview.found).toBe(true)
    expect(preview.startLine).toBe(targetLine)
    expect(preview.excerpt.slice(preview.highlightStart, preview.highlightEnd)).toContain('zero-oom streaming line window')
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(32 * 1024 * 1024)

    if (symCreated) {
      const synced = await syncLinkedFolder({ libraryId: 'lib-huge', libraryDir: libDir, store }, symFolder, AbortSignal.timeout(15_000))
      expect(synced.added.some(p => p.includes('alias-sub/linked-note.md'))).toBe(true)
      const symPreview = await readCitationPreview(
        {
          resolveStoreTarget: async () => ({ store, validate: async () => {}, libraryId: 'lib-huge' }),
          resolveLibraryStorage: async () => ({ libraryDir: libDir, linkedFolders: [folder, symFolder] }),
        },
        {
          libraryId: 'lib-huge',
          path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/linked/${linkedFolderTag(symFolder)}/alias-sub/linked-note.md`,
          quote: 'allowed safely inside root.',
        },
        AbortSignal.timeout(10_000),
      )
      expect(symPreview.found).toBe(true)
    }

    const dupSha = sha256('dup-doc')
    const fused = fuseMultiLibraryHits([{
      workspaceRoot: '',
      autoSynced: false,
      retrievalMode: 'lexical',
      hits: [
        { libraryId: 'lib-1', path: '.avenlo/knowledge/a.md', format: 'text', sha256: dupSha, startLine: 10, score: 12.0, snippet: 'top bm25' },
        { libraryId: 'lib-1', path: '.avenlo/knowledge/a.md', format: 'text', sha256: dupSha, startLine: 10, score: 3.0, snippet: 'top bm25' },
        { libraryId: 'lib-2', path: '.avenlo/knowledge/b.md', format: 'text', sha256: sha256('b'), startLine: 5, score: 2.0, snippet: 'lower bm25' },
      ],
      totalHits: 3,
    }], 5)
    expect(fused).toHaveLength(2)
    expect(fused[0]?.path).toBe('.avenlo/knowledge/a.md')
    expect(fused[1]?.path).toBe('.avenlo/knowledge/b.md')
    expect((fused[0]?.score ?? 0)).toBeGreaterThanOrEqual(fused[1]?.score ?? 0)
    await store.close()
  }, 30_000)

  it('emits non-PDF avenloKnowledgePreviewCitations in presentationMeta from avenlo_kb_search and avenlo_kb_read without leaking into JSON text', async () => {
    const base = await makeTemp('avenlo-wave2-preview-meta-')
    const home = join(base, 'home')
    const wsDir = join(base, 'workspace')
    const linkedDir = join(base, 'linked')
    await Promise.all([mkdir(home, { recursive: true }), mkdir(wsDir, { recursive: true }), mkdir(linkedDir, { recursive: true })])
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('DSH_HOME', join(home, '.dsh'))

    await writeFile(join(linkedDir, 'runbook.md'), [
      '# Operations Runbook', '', 'Paragraph before anchor.',
      'Critical directive: KINETIC-889 timeout must stay at 120 seconds in production.',
      'Paragraph after anchor.',
    ].join('\n'), 'utf8')

    const ctx = new Context()
    openContexts.push(ctx)
    const sid = SessionId('wave2-preview-sess')
    const wsRecord: Workspace = {
      id: WorkspaceId('ws-wave2-preview'), path: wsDir, title: 'Wave2 Preview', createdAt: '', updatedAt: '', sessionIds: [sid],
      async setTitle() {}, async attachSession() {}, async insertSessionBefore() {}, async detachSession() {}, async status() { return 'ok' },
    }
    ctx.provide('workspaceRegistry', {
      list: () => [wsRecord], get: (id: WorkspaceId) => (id === wsRecord.id ? wsRecord : undefined),
    } as Context['workspaceRegistry'])

    await ctx.plugin((scope) => {
      new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
    }).await()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(raglitePlugin, { embeddingMode: 'lexical' }).await()

    const ownerRemote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
    const lib = await ownerRemote.createLibrary('Runbook Lib', AbortSignal.timeout(10_000))
    await ownerRemote.linkLibraryFolder(lib.id, linkedDir, AbortSignal.timeout(15_000))
    await ownerRemote.setWorkspaceLibraries('ws-wave2-preview', [lib.id], lib.id, AbortSignal.timeout(10_000))

    const agent = await ctx.agentLoop.create(sid, { provider: 'mock', model: 'mock' }, { cwd: wsDir })
    const searchRes = await ctx.tools.execute({
      name: 'avenlo_kb_search', arguments: { query: 'KINETIC-889 timeout' }, agent, signal: AbortSignal.timeout(15_000), callId: ToolCallId('avenlo_kb_search'),
    })
    expect(searchRes.isError).toBe(false)
    const searchMeta = searchRes.meta as {
      readonly avenloKnowledgeCitations?: readonly unknown[]
      readonly avenloKnowledgePreviewCitations?: ReadonlyArray<{
        readonly workspaceId: string
        readonly libraryId?: string
        readonly path: string
        readonly format: string
        readonly startLine?: number
        readonly quote: string
      }>
    } | undefined
    expect(searchMeta?.avenloKnowledgeCitations).toEqual([])
    expect(searchMeta?.avenloKnowledgePreviewCitations?.length).toBeGreaterThanOrEqual(1)
    const expectedPath = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/linked/${linkedFolderTag(linkedDir)}/runbook.md`
    expect(searchMeta?.avenloKnowledgePreviewCitations?.[0]).toMatchObject({
      workspaceId: 'ws-wave2-preview', libraryId: lib.id, path: expectedPath, format: 'text',
    })
    expect(typeof searchMeta?.avenloKnowledgePreviewCitations?.[0]?.startLine).toBe('number')
    expect(searchMeta?.avenloKnowledgePreviewCitations?.[0]?.quote).toContain('KINETIC-889')
    expect(searchRes.content.map(c => (c.type === 'text' ? c.text : '')).join('')).not.toContain('avenloKnowledgePreviewCitations')

    const readRes = await ctx.tools.execute({
      name: 'avenlo_kb_read', arguments: { path: expectedPath, start_line: 3, end_line: 5 }, agent, signal: AbortSignal.timeout(15_000), callId: ToolCallId('avenlo_kb_read'),
    })
    expect(readRes.isError).toBe(false)
    const readMeta = readRes.meta as {
      readonly avenloKnowledgePreviewCitations?: ReadonlyArray<{ readonly path: string; readonly format: string }>
    } | undefined
    expect(readMeta?.avenloKnowledgePreviewCitations?.[0]).toMatchObject({ path: expectedPath, format: 'text' })
  }, 30_000)

  it('rolls back staged .original-* slots and uncommitted SQLite chunks/vectors when importOriginalsBatch fails or aborts mid-batch', async () => {
    const base = await makeTemp('avenlo-wave2-batch-rollback-')
    const workspaceRoot = join(base, 'ws')
    const stateDir = join(base, 'state')
    await Promise.all([mkdir(workspaceRoot, { recursive: true }), mkdir(stateDir, { recursive: true })])

    const store = new RagliteWorkspaceStore(
      workspaceRoot,
      'f'.repeat(24),
      stateDir,
      createNodeRagliteEngine(stateDir, () => ({
        modelKey: 'rollback-embed-v1',
        embed: async texts => texts.map(text => (
          text.includes('keep') ? [1, 0, 0, 0] : [0, 1, 0, 0]
        )),
      })),
      { workspaceId: 'ws-rollback' },
    )
    openStores.push(store)

    const baselineText = 'Kept baseline document content alpha_keep_anchor.'
    const keepSha = sha256(baselineText)
    await store.importOriginal(makeUpload('keep.md', baselineText))
    expect((await store.status()).indexedFileCount).toBe(1)

    const listSlots = async () => (await readdir(stateDir)).filter(name => name.startsWith('.original-'))
    expect(await listSlots()).toHaveLength(1)

    // 1. Mid-batch failure on item 2 inside indexSource after staging item 2's slot & committing item 1 to SQLite.
    let item2Validations = 0
    await expect(
      store.importOriginalsBatch([
        makeUpload('batch-1.md', 'Uncommitted batch one token_orphan_one.'),
        makeUpload('batch-2.md', 'Uncommitted batch two token_orphan_two.', {
          validateWorkspace: async () => {
            item2Validations += 1
            if (item2Validations >= 3) throw new Error('simulated-mid-index-failure')
          },
        }),
      ]),
    ).rejects.toThrow('simulated-mid-index-failure')

    expect(await listSlots()).toHaveLength(1)
    expect((await store.status()).indexedFileCount).toBe(1)
    expect((await store.search('token_orphan_one')).hits).toHaveLength(0)
    expect((await store.search('alpha_keep_anchor')).hits).toHaveLength(1)

    const dbPath = join(stateDir, 'raglite-sqlite-v1.sqlite')
    const checkDbClean = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const docs = db.prepare('SELECT doc_id, path, sha256 FROM raglite_documents').all() as Array<{
          readonly doc_id: string
          readonly path: string
          readonly sha256: string
        }>
        expect(docs).toHaveLength(1)
        expect(docs[0]).toMatchObject({ path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/keep.md`, sha256: keepSha })
        const keepDocId = docs[0]?.doc_id ?? ''
        const orphanChunks = db.prepare('SELECT COUNT(*) AS cnt FROM raglite_chunks WHERE doc_id != ?').get(keepDocId) as {
          readonly cnt: number
        }
        const orphanVecs = db.prepare(
          'SELECT COUNT(*) AS cnt FROM raglite_embeddings WHERE chunk_id NOT IN (SELECT chunk_id FROM raglite_chunks WHERE doc_id = ?)',
        ).get(keepDocId) as { readonly cnt: number }
        expect(orphanChunks.cnt).toBe(0)
        expect(orphanVecs.cnt).toBe(0)
      } finally {
        db.close()
      }
    }
    checkDbClean()

    // 2. AbortSignal cancellation while item 1 updates keep.md to v2 and item 2 aborts mid-index.
    const batchAbort = new AbortController()
    let abortValidations = 0
    await expect(
      store.importOriginalsBatch([
        makeUpload('keep.md', 'Updated keep v2 token_orphan_v2.', { expectedSha256: keepSha }),
        makeUpload('batch-3.md', 'Uncommitted batch three token_orphan_three.', {
          validateWorkspace: async () => {
            abortValidations += 1
            if (abortValidations >= 3) batchAbort.abort()
          },
        }),
      ], batchAbort.signal),
    ).rejects.toThrow()

    expect(await listSlots()).toHaveLength(1)
    checkDbClean()
    expect((await store.files(0, 10)).items.map(item => ({ path: item.path, sha256: item.sha256 }))).toEqual([
      { path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/keep.md`, sha256: keepSha },
    ])
    expect((await store.search('token_orphan_v2')).hits).toHaveLength(0)
    expect((await store.search('alpha_keep_anchor')).hits).toHaveLength(1)

    await store.close()
  }, 30_000)

  it('invalidates Float32 and SQ8 vector caches when openRagliteDb evicts oldest handles at MAX_OPEN_RAGLITE_DBS', async () => {
    const base = await makeTemp('avenlo-wave2-lru-evict-')
    const dbFloat = join(base, 'db-float.sqlite')
    const dbFloatReplacement = join(base, 'db-float-replacement.sqlite')
    const dbSq8 = join(base, 'db-sq8.sqlite')

    const floatVec0 = [1, 0, 0, 0, 0, 0, 0, 0]
    const floatVec1 = [0, 1, 0, 0, 0, 0, 0, 0]
    const floatPath = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/float.md`
    const floatSha = sha256('float-doc-v1')
    const floatChunks = [{ text: 'float_alpha_marker' }, { text: 'float_beta_marker' }]

    executeRagliteReplace({
      dbPath: dbFloat,
      source: { path: floatPath, sha256: floatSha, format: 'text', chunks: floatChunks },
      vectorModel: 'lru-float-8d',
      segments: [
        { chunkIndex: 0, segmentIndex: 0, vector: floatVec0 },
        { chunkIndex: 1, segmentIndex: 0, vector: floatVec1 },
      ],
    })
    const floatHitBefore = executeRagliteSearch({
      dbPath: dbFloat,
      query: 'absent_query_token',
      active: [{ path: floatPath, sha256: floatSha }],
      limit: 2,
      embedding: { modelKey: 'lru-float-8d', vector: floatVec0 },
    })
    expect(floatHitBefore.hits[0]?.snippet).toContain('float_alpha_marker')
    expect(getRagliteVectorCacheStats(dbFloat).entries).toBe(1)
    expect(getRagliteVectorCacheStats(dbFloat).totalBytes).toBeGreaterThan(0)

    // Prepare an external replacement DB with identical doc/chunk count & data_version=1, but swapped vector polarity.
    executeRagliteReplace({
      dbPath: dbFloatReplacement,
      source: {
        path: floatPath,
        sha256: floatSha,
        format: 'text',
        chunks: [{ text: 'float_replaced_alpha' }, { text: 'float_replaced_beta' }],
      },
      vectorModel: 'lru-float-8d',
      segments: [
        { chunkIndex: 0, segmentIndex: 0, vector: floatVec1 },
        { chunkIndex: 1, segmentIndex: 0, vector: floatVec0 },
      ],
    })
    closeRagliteDatabases(dbFloatReplacement)

    // Populate SQ8 cache (> 32 MiB Float32 threshold: 2050 * 4096 * 4 = 33.59 MiB).
    const sq8Dims = 4096
    const sq8Count = 2050
    const sq8Path = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/sq8-lru.md`
    const sq8Sha = sha256('sq8-lru-v1')
    const makeSq8Vec = (hotIdx: number): number[] => Array.from({ length: sq8Dims }, (_, d) => (d === hotIdx ? 1 : 0))
    executeRagliteReplace({
      dbPath: dbSq8,
      source: {
        path: sq8Path,
        sha256: sq8Sha,
        format: 'text',
        chunks: Array.from({ length: sq8Count }, (_, i) => ({ text: `sq8_lru_chunk_${i}` })),
      },
      vectorModel: 'lru-sq8-4k',
      segments: Array.from({ length: sq8Count }, (_, i) => ({ chunkIndex: i, segmentIndex: 0, vector: makeSq8Vec(i) })),
    })
    const sq8HitBefore = executeRagliteSearch({
      dbPath: dbSq8,
      query: 'absent_query_token',
      active: [{ path: sq8Path, sha256: sq8Sha }],
      limit: 3,
      embedding: { modelKey: 'lru-sq8-4k', vector: makeSq8Vec(77) },
    })
    expect(sq8HitBefore.hits[0]?.snippet).toContain('sq8_lru_chunk_77')
    expect(getRagliteSq8VectorCacheStats(dbSq8).entries).toBe(1)
    expect(getRagliteSq8VectorCacheStats(dbSq8).totalBytes).toBeGreaterThan(0)

    // Open 16 other DB handles to evict both dbFloat and dbSq8 from openDatabases via LRU (MAX_OPEN_RAGLITE_DBS = 16).
    for (let i = 0; i < 16; i += 1) {
      executeRagliteReplace({
        dbPath: join(base, `evict-${i}.sqlite`),
        source: { path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/e.md`, sha256: sha256(`evict-${i}`), format: 'text', chunks: [{ text: `e-${i}` }] },
      })
    }

    expect(getRagliteVectorCacheStats(dbFloat).entries).toBe(0)
    expect(getRagliteVectorCacheStats(dbFloat).totalBytes).toBe(0)
    expect(getRagliteSq8VectorCacheStats(dbSq8).entries).toBe(0)
    expect(getRagliteSq8VectorCacheStats(dbSq8).totalBytes).toBe(0)

    // Overwrite dbFloat externally while evicted; reopening must read the new vectors, never stale cache.
    await rm(`${dbFloat}-wal`, { force: true })
    await rm(`${dbFloat}-shm`, { force: true })
    await copyFile(dbFloatReplacement, dbFloat)
    const floatHitAfter = executeRagliteSearch({
      dbPath: dbFloat,
      query: 'absent_query_token',
      active: [{ path: floatPath, sha256: floatSha }],
      limit: 2,
      embedding: { modelKey: 'lru-float-8d', vector: floatVec0 },
    })
    expect(floatHitAfter.hits[0]?.snippet).toContain('float_replaced_beta')
  }, 30_000)
})
