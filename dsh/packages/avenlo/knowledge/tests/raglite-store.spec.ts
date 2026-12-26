import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkerTaskAbortedError } from '../src/shared/abort.ts'
import { disposeKnowledgeWorker, runSqliteWorkerTask } from '../src/shared/sqlite-worker.ts'
import {
  closeRagliteDatabases,
  executeRagliteRemove,
  executeRagliteReplace,
  executeRagliteSearch,
  ragliteVectorCacheStats,
} from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, type RagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf } from './fixtures.ts'

const reportPath = '.avenlo/knowledge/guide.pdf'
const document = (amount: number) => buildTestPdf(['Allowance terms', `Monthly allowance\n${amount}`])
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function upload(bytes: Uint8Array, expectedSha256?: string, name = 'guide.pdf'): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }),
    signal: new AbortController().signal,
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    validateWorkspace: vi.fn(async () => {}),
    reportIncomplete: vi.fn(),
  }
}

function engineFixture() {
  type Revision = Parameters<RagliteEngine['replace']>[0]
  const revisions = new Map<string, Revision>()
  const replace = vi.fn<RagliteEngine['replace']>(async (revision) => {
    revisions.set(revision.path, revision)
  })
  const search = vi.fn<RagliteEngine['search']>(async query => [...revisions.values()].flatMap(revision =>
    revision.chunks.filter(chunk => chunk.text.includes(query)).map(chunk => ({
      ...chunk, path: revision.path, format: revision.format, sha256: revision.sha256, score: 1, snippet: chunk.text,
    })),
  ))
  return { replace, search }
}

describe('RAGLite workspace originals and revisions', () => {
  let temp: string
  let root: string
  let engine: ReturnType<typeof engineFixture>

  const store = (workspaceId = 'workspace-a', directory = join(temp, workspaceId), index: RagliteEngine = engine) =>
    new RagliteWorkspaceStore(root, computeWorkspaceHash(root), directory, index, { workspaceId })

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'raglite-workspace-'))
    root = join(temp, 'workdir')
    await mkdir(root)
    engine = engineFixture()
  })

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true })
  })

  it('protects same-name uploads and opens exact physical pages across a failed revision attempt and restart', async () => {
    const old = document(460)
    const next = document(620)
    const kb = store()
    expect(await kb.importOriginal(upload(old))).toMatchObject({ path: reportPath, file: { sha256: sha256(old), status: 'indexed' } })
    expect(await kb.status()).toMatchObject({ raglite: true, indexedFileCount: 1 })
    expect(await kb.search('460')).toMatchObject({ hits: [{ path: reportPath, sha256: sha256(old), page: 2, format: 'pdf' }] })
    await expect(kb.importOriginal(upload(next))).rejects.toMatchObject({ code: 'knowledge/name-conflict' })
    expect(await kb.read(reportPath, { page: 2, expectedSha256: sha256(old) })).toMatchObject({ content: 'Monthly allowance\n460' })

    engine.replace.mockRejectedValueOnce(new Error('injected index failure'))
    expect(await kb.importOriginal(upload(next, sha256(old)))).toMatchObject({ file: { sha256: sha256(next), status: 'error' } })
    const restarted = store()
    await expect(restarted.search('460')).rejects.toThrow(/更新失败/u)
    expect(await restarted.read(reportPath, { page: 2, expectedSha256: sha256(old) })).toMatchObject({ stale: true, content: '' })
    expect(await restarted.original(reportPath, sha256(old))).toEqual({ bytes: old, format: 'pdf' })
    expect(await restarted.sync()).toMatchObject({ updated: [reportPath], errors: [], indexedFileCount: 1 })
    expect(await restarted.search('460')).toMatchObject({ hits: [] })
    expect(await restarted.search('620')).toMatchObject({ hits: [{ path: reportPath, sha256: sha256(next), page: 2, format: 'pdf' }] })
    expect(await restarted.read(reportPath, { page: 2, expectedSha256: sha256(next) })).toMatchObject({ content: 'Monthly allowance\n620' })
  })

  it('accepts one competing revision and makes a repeated upload of that revision idempotent', async () => {
    const old = document(460)
    const contenders = [document(620), document(700)]
    await store().importOriginal(upload(old))
    const outcomes = await Promise.allSettled(contenders.map(bytes => store().importOriginal(upload(bytes, sha256(old)))))
    const winner = outcomes.findIndex(result => result.status === 'fulfilled')
    expect(winner).toBeGreaterThanOrEqual(0)
    expect(outcomes[1 - winner]).toMatchObject({ status: 'rejected', reason: { code: 'knowledge/version-conflict' } })
    const acceptedBytes = contenders[winner]!
    expect(await store().importOriginal(upload(acceptedBytes, sha256(old)))).toMatchObject({ file: { sha256: sha256(acceptedBytes) } })
    expect(engine.replace).toHaveBeenCalledTimes(2)
  })

  it('revokes all old originals on removal and never serves unmanaged workspace files', async () => {
    const old = document(460)
    const next = document(620)
    const kb = store()
    await writeFile(join(root, 'unmanaged.pdf'), old)
    await kb.importOriginal(upload(old))
    await kb.importOriginal(upload(next, sha256(old)))
    await expect(kb.removeOriginal(reportPath, sha256(old))).rejects.toMatchObject({ code: 'knowledge/version-conflict' })
    await expect(kb.read('unmanaged.pdf')).rejects.toThrow()
    await expect(kb.original('../unmanaged.pdf', sha256(old))).rejects.toThrow()
    await kb.removeOriginal(reportPath, sha256(next))
    const restarted = store()
    expect(await restarted.files(0, 100)).toMatchObject({ total: 0, items: [] })
    expect(await restarted.search('620')).toMatchObject({ hits: [] })
    for (const bytes of [old, next]) {
      await expect(restarted.original(reportPath, sha256(bytes))).rejects.toThrow()
    }
  })

  it('reopens same-byte reuploads with a new revision ID without reauthorizing old citations', async () => {
    const remove = vi.fn<NonNullable<RagliteEngine['remove']>>().mockRejectedValueOnce(new Error('retry old cleanup'))
    const kb = store('workspace-a', join(temp, 'workspace-a'), { ...engine, remove })
    const bytes = document(460)
    const digest = sha256(bytes)
    const first = await kb.importOriginal(upload(bytes))
    const oldRevisionId = first.file?.revisionId
    expect(oldRevisionId).toMatch(/^[0-9a-f-]{36}$/u)
    await kb.removeOriginal(reportPath, digest, undefined, undefined, oldRevisionId)
    const second = await kb.importOriginal(upload(bytes))
    const newRevisionId = second.file?.revisionId
    expect(newRevisionId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(newRevisionId).not.toBe(oldRevisionId)
    await expect(kb.original(reportPath, digest, undefined, oldRevisionId)).rejects.toThrow()
    await expect(kb.original(reportPath, digest, undefined, newRevisionId)).resolves.toEqual({ bytes, format: 'pdf' })
    await expect(kb.removeOriginal(reportPath, digest, undefined, undefined, oldRevisionId)).rejects.toMatchObject({
      code: 'knowledge/version-conflict',
    })
    await expect(kb.importOriginal({ ...upload(document(620), digest), expectedRevisionId: oldRevisionId! })).rejects.toMatchObject({
      code: 'knowledge/version-conflict',
    })
    expect(await kb.sync()).toMatchObject({ errors: [] })
    expect(remove).toHaveBeenCalledTimes(1)
    const stale = await kb.read(reportPath, { page: 2, expectedSha256: digest, expectedRevisionId: oldRevisionId! })
    expect(stale).toMatchObject({ stale: true })
    expect(await kb.read(reportPath, { page: 2, expectedSha256: digest })).toMatchObject({
      revisionId: newRevisionId, content: 'Monthly allowance\n460',
    })
  })

  it('isolates registered workspace identities even at one root and bounds file pagination', async () => {
    const a = store()
    const b = store('workspace-b', join(temp, 'workspace-b'), engineFixture())
    await a.importOriginal(upload(document(460)))
    await a.importOriginal(upload(document(700), undefined, 'policy.pdf'))
    await b.importOriginal(upload(document(375)))
    expect(await a.files(1, 1)).toMatchObject({ total: 2, offset: 1, items: [{ path: '.avenlo/knowledge/policy.pdf' }] })
    expect(await b.search('375')).toMatchObject({ hits: [{ path: reportPath, page: 2 }] })
    await expect(b.original(reportPath, sha256(document(460)))).rejects.toThrow()
    await expect(store('workspace-b', join(temp, 'workspace-a')).status()).rejects.toThrow()
  })

  it('rechecks workspace authorization before indexing or authorizing a new original', async () => {
    const kb = store()
    const bytes = document(460)
    const request = upload(bytes)
    let enabled = true
    const validateWorkspace = vi.fn(async () => { if (!enabled) throw new Error('workspace changed') })
    const body = new ReadableStream<Uint8Array>({ pull(controller) { enabled = false; controller.enqueue(bytes); controller.close() } })
    await expect(kb.importOriginal({ ...request, body, validateWorkspace })).rejects.toThrow('workspace changed')
    expect(engine.replace).not.toHaveBeenCalled()
    await expect(kb.original(reportPath, sha256(bytes))).rejects.toThrow()
  })

  it('discards a late retrieval when matching bytes now belong to a different original revision', async () => {
    const initial = document(460)
    const kb = store()
    await kb.importOriginal(upload(initial))
    const started = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const validateWorkspace = vi.fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        started.resolve(undefined)
        await resume.promise
      })
    const late = kb.search('460', { validateWorkspace })
    await started.promise
    await kb.removeOriginal(reportPath, sha256(initial))
    await kb.importOriginal(upload(initial))
    resume.resolve(undefined)
    await expect(late).resolves.toMatchObject({ hits: [] })
    expect(await kb.search('460')).toMatchObject({ hits: [{ path: reportPath, sha256: sha256(initial) }] })
  })

  it('keeps the current lexical index and repairs missing or changed model vectors during sync', async () => {
    const firstModel = vi.fn<NonNullable<RagliteEngine['replaceWithMode']>>(async (source) => {
      await engine.replace(source)
      return undefined
    })
    firstModel.mockResolvedValueOnce(undefined).mockResolvedValueOnce('first-model')
    const first = store('workspace-a', join(temp, 'workspace-a'), {
      ...engine, embeddingModelKey: 'first-model', replaceWithMode: firstModel,
    })
    const initial = document(460)
    expect(await first.importOriginal(upload(initial))).toMatchObject({ file: { status: 'indexed', sha256: sha256(initial) } })
    expect(await first.sync()).toMatchObject({ updated: [reportPath], indexedFileCount: 1, errors: [] })
    expect(await first.sync()).toMatchObject({ updated: [], unchangedCount: 1 })
    expect(firstModel).toHaveBeenCalledTimes(2)

    const changedModel = vi.fn<NonNullable<RagliteEngine['replaceWithMode']>>().mockResolvedValue('changed-model')
    const changed = store('workspace-a', join(temp, 'workspace-a'), {
      ...engine, embeddingModelKey: 'changed-model', replaceWithMode: changedModel,
    })
    expect(await changed.sync()).toMatchObject({ updated: [reportPath], indexedFileCount: 1 })
    expect(changedModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: reportPath, sha256: sha256(initial) }), undefined)
  })

  it('leaves failed revocation cleanup inaccessible and retries it on sync', async () => {
    const remove = vi.fn<NonNullable<RagliteEngine['remove']>>().mockRejectedValue(new Error('index removal failed'))
    const kb = store('workspace-a', join(temp, 'workspace-a'), { ...engine, remove })
    const bytes = document(460)
    await kb.importOriginal(upload(bytes))
    await kb.removeOriginal(reportPath, sha256(bytes))
    await expect(kb.original(reportPath, sha256(bytes))).rejects.toThrow()
    expect(await kb.sync()).toMatchObject({ errors: [{ path: reportPath }] })
    remove.mockResolvedValue(undefined)
    expect(await kb.sync()).toMatchObject({ errors: [] })
    expect(remove).toHaveBeenCalledTimes(3)
    expect(await kb.search('460')).toMatchObject({ hits: [] })
  })

  it('discards old-model rankings when the active embedding settings change during search', async () => {
    let modelKey = 'old-model'
    const started = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const searchWithMode = vi.fn<NonNullable<RagliteEngine['searchWithMode']>>()
      .mockImplementationOnce(async () => {
        started.resolve(undefined)
        await resume.promise
        return { hits: [], retrievalMode: 'vector' }
      })
      .mockImplementationOnce(async query => ({ hits: await engine.search(query, [], 6), retrievalMode: 'lexical' }))
    const kb = store('workspace-a', join(temp, 'workspace-a'), {
      ...engine,
      get embeddingModelKey() { return modelKey },
      searchWithMode,
    })
    await kb.importOriginal(upload(document(460)))
    const searching = kb.search('460')
    await started.promise
    modelKey = 'new-model'
    resume.resolve(undefined)
    expect(await searching).toMatchObject({ hits: [{ snippet: 'Monthly allowance\n460' }], retrievalMode: 'lexical' })
    expect(searchWithMode).toHaveBeenCalledTimes(2)
  })

  it('applies the file quota to new paths and keeps accepting explicit revisions at capacity', async () => {
    const kb = new RagliteWorkspaceStore(root, computeWorkspaceHash(root), join(temp, 'workspace-a'), engine, {
      workspaceId: 'workspace-a', maxIndexedFiles: 1,
    })
    const initial = document(460)
    const replacement = document(620)
    await kb.importOriginal(upload(initial))
    await expect(kb.importOriginal(upload(initial, undefined, 'new-guide.pdf'))).rejects.toThrow(/数量/u)
    await expect(kb.importOriginal(upload(replacement, sha256(initial)))).resolves.toMatchObject({ file: { status: 'indexed' } })
    expect(await kb.files(0, 10)).toMatchObject({ total: 1, items: [{ sha256: sha256(replacement) }] })
  })

  it('keeps an oversized upload out of both the original registry and the retrieval engine', async () => {
    const original = document(460)
    const kb = new RagliteWorkspaceStore(root, computeWorkspaceHash(root), join(temp, 'workspace-a'), engine, {
      workspaceId: 'workspace-a', maxFileBytes: original.byteLength - 1,
    })
    await expect(kb.importOriginal(upload(original))).rejects.toMatchObject({ code: 'knowledge/file-too-large' })
    expect(await kb.files(0, 10)).toMatchObject({ total: 0, items: [] })
    expect(engine.replace).not.toHaveBeenCalled()
  })

  it('lists only current indexed revision IDs and revokes a same-size external original replacement', async () => {
    const kb = store()
    const initial = document(460)
    const replacement = document(620)
    const accepted = await kb.importOriginal(upload(initial))
    const id = accepted.file?.revisionId
    if (id === undefined) throw new Error('missing revision identity')
    expect(await kb.currentRevisionIds()).toEqual(new Set([id]))
    await expect(readFile(join(root, reportPath))).rejects.toMatchObject({ code: 'ENOENT' })

    expect(initial.byteLength).toBe(replacement.byteLength)
    await writeFile(join(temp, 'workspace-a', `.original-${id}`, reportPath), replacement)
    await expect(kb.original(reportPath, sha256(initial), undefined, id)).rejects.toThrow(/内容已变化/u)
    await expect(kb.read(reportPath, { expectedRevisionId: id, page: 2 })).rejects.toThrow(/内容已变化/u)
    expect(await kb.search('460')).toMatchObject({ hits: [] })
    expect(await kb.sync()).toMatchObject({ removed: [reportPath], indexedFileCount: 0 })
    expect(await kb.currentRevisionIds()).toEqual(new Set())
  })

  it('reports unavailable updates while continuing to search healthy originals', async () => {
    const kb = store()
    const original = document(460)
    const healthyPath = '.avenlo/knowledge/other.pdf'
    await kb.importOriginal(upload(original))
    await kb.importOriginal(upload(document(375), undefined, 'other.pdf'))
    engine.replace.mockRejectedValueOnce(new Error('update index unavailable'))
    await kb.importOriginal(upload(document(620), sha256(original)))
    const healthy = await kb.search('375')
    expect(healthy).toMatchObject({ hits: [{ path: healthyPath }], unavailableUpdates: [{ path: reportPath }] })
    expect(healthy.unavailableUpdates?.[0]?.diagnostic).toContain('更新失败')
    expect(await kb.search('460')).toMatchObject({ hits: [], unavailableUpdates: [{ path: reportPath }] })
    await expect(kb.search('460', { pathPrefix: reportPath })).rejects.toThrow(/更新失败/u)
  })

  it('indexes Chinese/English revisions, dense sentence segments, supporting pages, and disposes its SQLite worker', async () => {
    const sizes: number[] = []
    let activeModel = 'fixture-v1'
    const realEngine = createNodeRagliteEngine(join(temp, 'sqlite-raglite'), () => ({
      modelKey: activeModel,
      documentScope: 'knowledge-directory' as const,
      async embed(texts: readonly string[]) {
        sizes.push(...texts.map(text => Array.from(text).length))
        return texts.map(text => (text.includes('620') || text.includes('台风') ? [1, 0] : [0, 1]))
      },
    }))
    try {
      const longClause = '差旅住宿管理细则与审批留痕要求。'.repeat(50)
      const current = {
        path: reportPath,
        sha256: sha256(Buffer.from('v2')),
        format: 'pdf' as const,
        chunks: [
          { page: 1, section: '差旅总则', text: `东港住宿每人每晚报销标准460元。台风改签例外见下一页。${longClause}` },
          { page: 2, section: '例外条款', text: '每晚报销上限调整为620元，须由财务值班经理书面确认。' },
        ],
      }
      const obsolete = {
        path: reportPath,
        sha256: sha256(Buffer.from('v1')),
        format: 'pdf' as const,
        chunks: [{ page: 1, text: '东港住宿旧版报销标准999元。' }],
      }
      await expect(realEngine.replaceWithMode?.(obsolete)).resolves.toBe('fixture-v1')
      await expect(realEngine.replaceWithMode?.(current)).resolves.toBe('fixture-v1')
      expect(sizes.length).toBeGreaterThan(2)
      expect(sizes.every(len => len <= 512)).toBe(true)

      const hybrid = await realEngine.searchWithMode?.('东港住宿报销标准和台风改签例外分别如何办理？', [current], 2)
      expect(hybrid?.retrievalMode).toBe('hybrid')
      expect(hybrid?.hits.every(hit => hit.sha256 === current.sha256)).toBe(true)
      expect(hybrid?.hits.some(hit => hit.snippet.includes('620'))).toBe(true)

      activeModel = 'fixture-v2'
      const lexicalFallback = await realEngine.searchWithMode?.('东港住宿报销标准以及例外条款', [current], 1)
      expect(lexicalFallback?.retrievalMode).toBe('lexical')
      expect(lexicalFallback?.hits[0]?.page).toBe(1)
      expect(lexicalFallback?.supportingHits?.[0]).toMatchObject({ path: reportPath, page: 2, score: 0 })

      await realEngine.remove?.(obsolete.path, obsolete.sha256)
      expect(await realEngine.search('999', [obsolete], 5)).toEqual([])
    } finally {
      await realEngine.close?.()
    }
  })

  it('reuses the dense vector matrix LRU cache across active subsets, patches incrementally, and clears on model change or close', () => {
    const dbPath = join(temp, 'vector-cache', 'raglite-sqlite-v1.sqlite')
    const revA = { path: '.avenlo/knowledge/a.md', sha256: sha256(Buffer.from('doc-a')) }
    const revB = { path: '.avenlo/knowledge/b.md', sha256: sha256(Buffer.from('doc-b')) }
    try {
      executeRagliteReplace({
        dbPath,
        source: { ...revA, format: 'text', chunks: [{ text: 'alpha clause' }] },
        vectorModel: 'model-1',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [1, 0] }],
      })
      executeRagliteReplace({
        dbPath,
        source: { ...revB, format: 'text', chunks: [{ text: 'beta clause' }] },
        vectorModel: 'model-1',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 1] }],
      })
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 0, totalBytes: 0 })

      const first = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [revA, revB],
        limit: 2,
        embedding: { modelKey: 'model-1', vector: [1, 0] },
      })
      expect(first.retrievalMode).toBe('vector')
      expect(first.hits.map(hit => hit.path)).toEqual([revA.path])
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 1, totalBytes: 16 })

      const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare')
      try {
        const subsetHit = executeRagliteSearch({
          dbPath,
          query: 'unmatched_lexical_probe',
          active: [revB],
          limit: 2,
          embedding: { modelKey: 'model-1', vector: [0, 1] },
        })
        expect(subsetHit.hits.map(hit => hit.path)).toEqual([revB.path])
        const matrixQueries = prepareSpy.mock.calls.filter(
          ([sql]) => typeof sql === 'string' && sql.includes('e.vector'),
        )
        expect(matrixQueries).toHaveLength(0)
      } finally {
        prepareSpy.mockRestore()
      }

      for (let idx = 2; idx <= 9; idx++) {
        const modelKey = `model-${idx}`
        executeRagliteReplace({
          dbPath,
          source: {
            path: `.avenlo/knowledge/m-${idx}.md`,
            sha256: sha256(Buffer.from(`m-${idx}`)),
            format: 'text',
            chunks: [{ text: `extra ${idx}` }],
          },
          vectorModel: modelKey,
          segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [1, 0] }],
        })
      }
      for (let idx = 1; idx <= 9; idx++) {
        executeRagliteSearch({
          dbPath,
          query: 'probe',
          active: [revA],
          limit: 1,
          embedding: { modelKey: `model-${idx}`, vector: [1, 0] },
        })
      }
      expect(ragliteVectorCacheStats(dbPath).entries).toBe(8)

      // Replace revA with model-9 while multiple models are cached: model conflict resets cache and reflects [0, 1].
      executeRagliteReplace({
        dbPath,
        source: { ...revA, format: 'text', chunks: [{ text: 'alpha clause' }] },
        vectorModel: 'model-9',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 1] }],
      })
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 0, totalBytes: 0 })

      const afterReplace = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [revA],
        limit: 1,
        embedding: { modelKey: 'model-9', vector: [0, 1] },
      })
      expect(afterReplace.hits.map(hit => hit.path)).toEqual([revA.path])
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 1, totalBytes: 16 })

      // Removing unrelated revB (model-1) keeps model-9 cached; removing revA shrinks model-9 in place to m-9 only.
      executeRagliteRemove({ dbPath, path: revB.path, sha256: revB.sha256 })
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 1, totalBytes: 16 })

      executeRagliteRemove({ dbPath, path: revA.path, sha256: revA.sha256 })
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 1, totalBytes: 8 })

      const afterRemove = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [revA],
        limit: 1,
        embedding: { modelKey: 'model-9', vector: [0, 1] },
      })
      expect(afterRemove.hits).toEqual([])
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 1, totalBytes: 8 })

      closeRagliteDatabases(dbPath)
      expect(ragliteVectorCacheStats(dbPath)).toEqual({ entries: 0, totalBytes: 0 })
    } finally {
      closeRagliteDatabases()
    }
  })

  it('cooperatively aborts RAGLite searches via SharedArrayBuffer without discarding cached handles or crashing the worker', async () => {
    const dbPath = join(temp, 'sab-abort', 'raglite-sqlite-v1.sqlite')
    const rev = { path: '.avenlo/knowledge/dense.md', sha256: sha256(Buffer.from('dense-doc')) }
    const segments = Array.from({ length: 1_200 }, (_, segmentIndex) => ({
      chunkIndex: 0,
      segmentIndex,
      vector: [1, segmentIndex % 3],
    }))
    try {
      executeRagliteReplace({
        dbPath,
        source: { ...rev, format: 'text', chunks: [{ text: 'dense cooperative cancellation fixture' }] },
        vectorModel: 'sab-model',
        segments,
      })
      executeRagliteSearch({
        dbPath,
        query: 'fixture',
        active: [rev],
        limit: 3,
        embedding: { modelKey: 'sab-model', vector: [1, 0] },
      })
      expect(ragliteVectorCacheStats(dbPath).entries).toBe(1)

      const cancelBuffer = new SharedArrayBuffer(4)
      Atomics.store(new Int32Array(cancelBuffer), 0, 1)
      expect(() => executeRagliteSearch({
        dbPath,
        query: 'fixture',
        active: [rev],
        limit: 3,
        embedding: { modelKey: 'sab-model', vector: [1, 0] },
        cancelBuffer,
      })).toThrow(WorkerTaskAbortedError)
      // Cooperative abort rolls back the read transaction cleanly without discarding the vector cache!
      expect(ragliteVectorCacheStats(dbPath).entries).toBe(1)
      closeRagliteDatabases(dbPath)

      const controller = new AbortController()
      const inflight = runSqliteWorkerTask(
        dbPath,
        {
          kind: 'raglite-search',
          request: {
            dbPath,
            query: 'fixture',
            active: [rev],
            limit: 5,
            embedding: { modelKey: 'sab-model', vector: [1, 0] },
          },
        },
        { signal: controller.signal },
      )
      controller.abort(new Error('raglite cooperative cancel'))
      await expect(inflight).rejects.toThrow('raglite cooperative cancel')

      const healthy = await runSqliteWorkerTask(dbPath, {
        kind: 'raglite-search',
        request: {
          dbPath,
          query: 'fixture',
          active: [rev],
          limit: 5,
          embedding: { modelKey: 'sab-model', vector: [1, 0] },
        },
      })
      expect(healthy.retrievalMode).toBe('hybrid')
      expect(healthy.hits).toHaveLength(1)
    } finally {
      await disposeKnowledgeWorker(dbPath)
      closeRagliteDatabases()
    }
  })

  it('scores single-doc FTS5 hits above 0 and wakes watchStatus promptly on upload/remove', async () => {
    const dir = join(temp, 'single-doc-watch')
    const realEngine = createNodeRagliteEngine(dir)
    const kb = store('workspace-a', dir, realEngine)
    const ac = new AbortController()
    const observed: Array<number> = []
    const watching = (async () => {
      for await (const next of kb.watchStatus(ac.signal)) {
        observed.push(next.indexedFileCount)
        if (observed.length >= 3) break
      }
    })()
    try {
      await vi.waitFor(() => { expect(observed).toEqual([0]) })
      const pdfBytes = document(888)
      const started = performance.now()
      await kb.importOriginal(upload(pdfBytes))
      await vi.waitFor(() => { expect(observed.slice(0, 2)).toEqual([0, 1]) }, { timeout: 600 })
      expect(performance.now() - started).toBeLessThan(800)

      const hit = await kb.search('888')
      expect(hit.hits).toHaveLength(1)
      expect(hit.hits[0]?.score).toBeGreaterThanOrEqual(0.0001)

      await kb.removeOriginal(reportPath, sha256(pdfBytes))
      await vi.waitFor(() => { expect(observed).toEqual([0, 1, 0]) }, { timeout: 600 })
      await watching
    } finally {
      ac.abort()
      await kb.close()
    }
  })

  it('tracks activeReads in isEvictable(), awaits read drain in close(), and rejects post-close SQLite tasks', async () => {
    const base = await mkdtemp(join(tmpdir(), 'avenlo-raglite-drain-'))
    const work = join(base, 'work')
    const storeDir = join(base, 'store')
    await mkdir(work)
    try {
      const pdfBytes = document(4200)
      const engine = createNodeRagliteEngine(storeDir)
      const store = new RagliteWorkspaceStore(work, computeWorkspaceHash(work), storeDir, engine, {
        workspaceId: 'ws-drain',
      })
      await store.importOriginal(upload(pdfBytes))
      expect(store.isEvictable()).toBe(true)

      let releaseSearch!: () => void
      let searchEntered!: () => void
      const entered = new Promise<void>((resolve) => { searchEntered = resolve })
      const gate = new Promise<void>((resolve) => { releaseSearch = resolve })
      const pendingSearch = store.search('Monthly allowance', {
        validateWorkspace: async () => {
          searchEntered()
          await gate
        },
      })
      await entered
      expect(store.isEvictable()).toBe(false)

      let closeFinished = false
      const closing = store.close().then(() => { closeFinished = true })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(closeFinished).toBe(false)

      await expect(store.status()).rejects.toThrow('已关闭')
      await expect(store.read(reportPath)).rejects.toThrow('已关闭')

      releaseSearch()
      await pendingSearch
      await closing
      expect(closeFinished).toBe(true)
      expect(store.isEvictable()).toBe(true)

      await expect(engine.searchWithMode?.('allowance', [{ path: reportPath, sha256: sha256(pdfBytes) }], 5)).rejects.toThrow('已关闭')
      await expect(engine.remove?.(reportPath, sha256(pdfBytes))).rejects.toThrow('已关闭')
    } finally {
      await disposeKnowledgeWorker(join(storeDir, 'raglite-sqlite-v1.sqlite')).catch(() => undefined)
      closeRagliteDatabases()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('propagates bailianEmbeddingFailed: true when Bailian query embedding fails during search', async () => {
    const base = await mkdtemp(join(tmpdir(), 'avenlo-raglite-bailian-'))
    const work = join(base, 'work')
    const storeDir = join(base, 'store')
    await mkdir(work)
    try {
      const pdfBytes = document(8800)
      const embed = vi.fn(async (texts: readonly string[]) => {
        if (texts[0]?.includes('Monthly allowance')) {
          return [[1, 0, 0]]
        }
        throw new Error('bailian query embed failed')
      })
      const engine = createNodeRagliteEngine(storeDir, {
        modelKey: 'bailian:text-embedding-v4',
        documentScope: 'knowledge-directory',
        embed,
      })
      const store = new RagliteWorkspaceStore(work, computeWorkspaceHash(work), storeDir, engine, {
        workspaceId: 'ws-bailian',
      })
      await store.importOriginal(upload(pdfBytes))
      const res = await store.search('allowance')
      expect(res.bailianEmbeddingFailed).toBe(true)
      expect(res.hits.length).toBeGreaterThan(0)
      await store.close()
    } finally {
      await disposeKnowledgeWorker(join(storeDir, 'raglite-sqlite-v1.sqlite')).catch(() => undefined)
      closeRagliteDatabases()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('sync() repairs pending sources with bounded concurrency while keeping deterministic manifest ordering', async () => {
    const dir = join(temp, 'sync-concurrency')
    let shouldFailReplace = true
    let inFlight = 0
    let maxInFlight = 0
    const completionOrder: string[] = []
    const indexedRevisions = new Map<string, Parameters<RagliteEngine['replace']>[0]>()

    const timedEngine: RagliteEngine = {
      replace: vi.fn<RagliteEngine['replace']>(async (revision) => {
        if (shouldFailReplace) {
          throw new Error('simulated initial failure')
        }
        const match = /(\d+)\.txt$/.exec(revision.path)
        const fileNum = match === null ? 1 : Number(match[1])
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          // Reverse-stagger delays so higher-numbered files resolve first under concurrency.
          await new Promise(resolve => setTimeout(resolve, (9 - fileNum) * 10))
          indexedRevisions.set(revision.path, revision)
          completionOrder.push(revision.path)
        } finally {
          inFlight -= 1
        }
      }),
      search: engine.search,
    }

    const kb = store('ws-sync-concurrency', dir, timedEngine)
    // Import doc-08 cleanly first so sync() sees a mix of unchanged + pending files.
    shouldFailReplace = false
    const steadyBytes = new Uint8Array(Buffer.from('Steady indexed knowledge file 08', 'utf8'))
    await kb.importOriginal(upload(steadyBytes, undefined, 'doc-08.txt'))

    // Fail initial replace for doc-01..doc-07 so all 7 remain pendingIndex in manifest.
    shouldFailReplace = true
    for (let idx = 1; idx <= 7; idx += 1) {
      const name = `doc-0${idx}.txt`
      const body = new Uint8Array(Buffer.from(`Concurrent knowledge body ${idx}`, 'utf8'))
      await kb.importOriginal(upload(body, undefined, name))
    }

    shouldFailReplace = false
    maxInFlight = 0
    completionOrder.length = 0
    const firstSync = await kb.sync()
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(firstSync.added).toEqual([
      '.avenlo/knowledge/doc-01.txt',
      '.avenlo/knowledge/doc-02.txt',
      '.avenlo/knowledge/doc-03.txt',
      '.avenlo/knowledge/doc-04.txt',
      '.avenlo/knowledge/doc-05.txt',
      '.avenlo/knowledge/doc-06.txt',
      '.avenlo/knowledge/doc-07.txt',
    ])
    expect(firstSync.updated).toEqual([])
    expect(firstSync.removed).toEqual([])
    expect(firstSync.unchangedCount).toBe(1)
    expect(completionOrder.length).toBe(7)

    const secondSync = await kb.sync()
    expect(secondSync.added).toEqual([])
    expect(secondSync.updated).toEqual([])
    expect(secondSync.removed).toEqual([])
    expect(secondSync.unchangedCount).toBe(8)
  })
})
