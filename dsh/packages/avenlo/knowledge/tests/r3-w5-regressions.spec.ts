import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceKnowledgeAccess } from '../src/access.ts'
import type { KnowledgeEmbeddingProvider } from '../src/local-embedding.ts'
import type { KnowledgeStatus } from '../src/types.ts'
import { readCitationPreview } from '../src/raglite/citation-grounding.ts'
import { createNodeRagliteEngine, ragliteSearchBatchScope } from '../src/raglite/engine.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { buildTestPdf } from './fixtures.ts'

const cleanupDirs: string[] = []
const openEngines: Array<ReturnType<typeof createNodeRagliteEngine>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.allSettled(openEngines.splice(0).map(engine => Promise.resolve(engine.close?.())))
  await disposeAllKnowledgeWorkers()
  closeRagliteDatabases()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeMinimalPdfStore(options: {
  readonly path: string
  readonly sha256: string
  readonly pdfBytes: Uint8Array
  readonly readImpl: NonNullable<WorkspaceKnowledgeAccess['read']>
}): WorkspaceKnowledgeAccess {
  const emptyStatus: KnowledgeStatus = {
    workspaceRoot: '',
    workspaceHash: 'h'.repeat(24),
    indexedFileCount: 1,
    ocrRequiredFiles: [],
    errorFiles: [],
    skippedLargeFiles: 0,
    totalChunks: 1,
    lastSyncedAt: null,
  }
  return {
    status: async () => emptyStatus,
    watchStatus: async function* () {
      yield emptyStatus
    },
    sync: async () => ({
      workspaceRoot: '',
      workspaceHash: 'h'.repeat(24),
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 0,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      totalChunks: 1,
      syncedAt: new Date().toISOString(),
    }),
    files: async () => ({
      total: 1,
      offset: 0,
      undocumentedOversizedCount: 0,
      items: [{
        path: options.path,
        sha256: options.sha256,
        revisionId: 'rev-pdf-1',
        libraryId: 'lib-pdf',
        format: 'pdf',
        size: options.pdfBytes.byteLength,
        status: 'indexed',
        chunkCount: 1,
      }],
    }),
    search: async () => ({ workspaceRoot: '', autoSynced: false, hits: [], totalHits: 0 }),
    importOriginal: async () => ({ path: options.path, size: options.pdfBytes.byteLength, file: null }),
    original: async () => ({ bytes: options.pdfBytes, format: 'pdf' }),
    read: options.readImpl,
  }
}

describe('R3-W5 knowledge concurrency & citation grounding regressions', () => {
  it('isolates per-caller aborts inside ragliteSearchBatchScope and never caches aborted or rejected embeds', async () => {
    const base = await mkdtemp(join(tmpdir(), 'avenlo-kb-batch-abort-'))
    cleanupDirs.push(base)
    const dirA = join(base, 'lib-a')
    const dirB = join(base, 'lib-b')
    await Promise.all([mkdir(dirA, { recursive: true }), mkdir(dirB, { recursive: true })])

    const shaA = createHash('sha256').update('doc-a').digest('hex')
    const shaB = createHash('sha256').update('doc-b').digest('hex')
    const embedCalls: Array<{ readonly signal: AbortSignal | undefined }> = []
    let firstGate = Promise.withResolvers<readonly (readonly number[])[]>()
    let mode: 'deferred' | 'reject' | 'resolve' = 'resolve'

    const provider: KnowledgeEmbeddingProvider = {
      modelKey: 'test-batch-embed-v1',
      async embed(texts, signal) {
        embedCalls.push({ signal })
        if (mode === 'resolve') {
          return texts.map(() => [0.6, 0.8])
        }
        if (mode === 'reject') {
          throw new Error('transient upstream embed 503')
        }
        return firstGate.promise
      },
    }

    const engineA = createNodeRagliteEngine(dirA, provider)
    const engineB = createNodeRagliteEngine(dirB, provider)
    openEngines.push(engineA, engineB)

    await engineA.replace({
      path: 'a.md',
      sha256: shaA,
      format: 'text',
      chunks: [{ text: 'Shared batch abort isolation alpha document.' }],
    })
    await engineB.replace({
      path: 'b.md',
      sha256: shaB,
      format: 'text',
      chunks: [{ text: 'Shared batch abort isolation beta document.' }],
    })
    embedCalls.length = 0

    // 1. Single waiter abort must NOT cancel the shared upstream embed for sibling libraries in the same batch.
    mode = 'deferred'
    const scope1 = { embedCache: new Map<string, Promise<readonly number[] | undefined>>() }
    await ragliteSearchBatchScope.run(scope1, async () => {
      const ctrlA = new AbortController()
      const ctrlB = new AbortController()
      const searchA = engineA.searchWithMode?.('shared batch isolation', [{ path: 'a.md', sha256: shaA }], 5, ctrlA.signal)
      const searchB = engineB.searchWithMode?.('shared batch isolation', [{ path: 'b.md', sha256: shaB }], 5, ctrlB.signal)
      await vi.waitFor(() => {
        expect(embedCalls).toHaveLength(1)
      })
      const sharedSignal = embedCalls[0]?.signal
      expect(sharedSignal?.aborted).toBe(false)

      ctrlA.abort(new DOMException('caller A cancelled', 'AbortError'))
      await expect(searchA).rejects.toThrow()
      expect(sharedSignal?.aborted).toBe(false)

      firstGate.resolve([[0.6, 0.8]])
      const outcomeB = await searchB
      expect(outcomeB?.hits.length).toBeGreaterThanOrEqual(1)
      expect(embedCalls).toHaveLength(1)
    })

    // 2. When ALL waiters abort, upstream aborts AND the batch cache stays clean so a retry succeeds.
    embedCalls.length = 0
    firstGate = Promise.withResolvers<readonly (readonly number[])[]>()
    const scope2 = { embedCache: new Map<string, Promise<readonly number[] | undefined>>() }
    await ragliteSearchBatchScope.run(scope2, async () => {
      const ctrlA = new AbortController()
      const ctrlB = new AbortController()
      const searchA = engineA.searchWithMode?.('all abort query', [{ path: 'a.md', sha256: shaA }], 5, ctrlA.signal)
      const searchB = engineB.searchWithMode?.('all abort query', [{ path: 'b.md', sha256: shaB }], 5, ctrlB.signal)
      await vi.waitFor(() => {
        expect(embedCalls).toHaveLength(1)
      })
      const sharedSignal = embedCalls[0]?.signal
      ctrlA.abort(new DOMException('A cancelled', 'AbortError'))
      expect(sharedSignal?.aborted).toBe(false)
      ctrlB.abort(new DOMException('B cancelled', 'AbortError'))
      await Promise.allSettled([searchA, searchB])
      expect(sharedSignal?.aborted).toBe(true)
      expect(scope2.embedCache.size).toBe(0)

      mode = 'resolve'
      const retryOutcome = await engineB.searchWithMode?.('all abort query', [{ path: 'b.md', sha256: shaB }], 5)
      expect(retryOutcome).toBeDefined()
      expect(embedCalls).toHaveLength(2)
    })

    // 3. A transient rejection must NOT poison batchScope.embedCache for a subsequent library call.
    embedCalls.length = 0
    mode = 'reject'
    const scope3 = { embedCache: new Map<string, Promise<readonly number[] | undefined>>() }
    await ragliteSearchBatchScope.run(scope3, async () => {
      const degraded = await engineA.searchWithMode?.('transient fail query', [{ path: 'a.md', sha256: shaA }], 5)
      expect(degraded).toBeDefined()
      expect(scope3.embedCache.size).toBe(0)

      mode = 'resolve'
      const recovered = await engineB.searchWithMode?.('transient fail query', [{ path: 'b.md', sha256: shaB }], 5)
      expect(recovered).toBeDefined()
      expect(embedCalls).toHaveLength(2)
      expect(scope3.embedCache.size).toBe(1)
    })
  })

  it('degrades gracefully when readStorePage throws plain OCR/range errors and locates quotes past page 500 via targetPage', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 1. Plain Error from parsers-pdf (missing OCR / out of range) must warn & degrade cleanly instead of crashing.
    const scannedPdf = buildTestPdf(['', 'Fallback native page two quote.'])
    const scannedSha = createHash('sha256').update(scannedPdf).digest('hex')
    const failingReadStore = makeMinimalPdfStore({
      path: '.avenlo/knowledge/scanned.pdf',
      sha256: scannedSha,
      pdfBytes: scannedPdf,
      readImpl: async () => {
        throw new Error('knowledge: 扫描 PDF 没有可提取的正文，请先配置本地 OCR（.avenlo/knowledge/scanned.pdf）')
      },
    })

    const degraded = await readCitationPreview(
      {
        resolveStoreTarget: async () => ({ store: failingReadStore, validate: async () => {}, libraryId: 'lib-pdf' }),
      },
      {
        libraryId: 'lib-pdf',
        path: '.avenlo/knowledge/scanned.pdf',
        page: 1,
        quote: 'Fallback native page two quote.',
        expectedSha256: scannedSha,
      },
      AbortSignal.timeout(10_000),
    )
    expect(degraded.found).toBe(true)
    expect(degraded.page).toBe(2)
    expect(degraded.excerpt).toContain('Fallback native page two quote.')
    expect(warnSpy).toHaveBeenCalled()

    // 2. Preserves cached OCR page text when native PDF layer is blank and quote does not match verbatim.
    const blankPdf = buildTestPdf([''])
    const blankSha = createHash('sha256').update(blankPdf).digest('hex')
    const ocrCachedStore = makeMinimalPdfStore({
      path: '.avenlo/knowledge/ocr-cached.pdf',
      sha256: blankSha,
      pdfBytes: blankPdf,
      readImpl: async () => ({
        path: '.avenlo/knowledge/ocr-cached.pdf',
        format: 'pdf',
        page: 1,
        stale: false,
        currentSha256: blankSha,
        content: 'OCR recognized paragraph on scanned page one.',
      }),
    })
    const ocrFallback = await readCitationPreview(
      {
        resolveStoreTarget: async () => ({ store: ocrCachedStore, validate: async () => {}, libraryId: 'lib-pdf' }),
      },
      {
        libraryId: 'lib-pdf',
        path: '.avenlo/knowledge/ocr-cached.pdf',
        page: 1,
        quote: 'nonexistent verbatim sentence',
        expectedSha256: blankSha,
      },
      AbortSignal.timeout(10_000),
    )
    expect(ocrFallback.page).toBe(1)
    expect(ocrFallback.excerpt).toContain('OCR recognized paragraph on scanned page one.')

    // 3. >500-page PDF resolves targetPage = 505 even when store.read fails with plain Error.
    const longPages = Array.from({ length: 505 }, (_, idx) =>
      idx === 504 ? 'Authoritative clause on page 505 beyond 500-page index cap.' : '',
    )
    const longPdf = buildTestPdf(longPages)
    const longSha = createHash('sha256').update(longPdf).digest('hex')
    const longStore = makeMinimalPdfStore({
      path: '.avenlo/knowledge/handbook-505.pdf',
      sha256: longSha,
      pdfBytes: longPdf,
      readImpl: async () => {
        throw new Error('knowledge: 此页没有可提取的正文，请对第 505 页进行 OCR：.avenlo/knowledge/handbook-505.pdf')
      },
    })
    const page505 = await readCitationPreview(
      {
        resolveStoreTarget: async () => ({ store: longStore, validate: async () => {}, libraryId: 'lib-pdf' }),
      },
      {
        libraryId: 'lib-pdf',
        path: '.avenlo/knowledge/handbook-505.pdf',
        page: 505,
        quote: 'Authoritative clause on page 505 beyond 500-page index cap.',
        expectedSha256: longSha,
      },
      AbortSignal.timeout(15_000),
    )
    expect(page505.found).toBe(true)
    expect(page505.page).toBe(505)
    expect(page505.excerpt).toContain('Authoritative clause on page 505 beyond 500-page index cap.')
  })
})
