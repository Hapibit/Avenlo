import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  activeKnowledgeWorkerCount,
  disposeAllKnowledgeWorkers,
  disposeKnowledgeWorker,
  runSqliteWorkerTask,
} from '../src/shared/sqlite-worker.ts'
import { createLocalEmbeddingProvider } from '../src/local-embedding.ts'
import { RagflowWorkspaceStore } from '../src/ragflow/store.ts'

const cleanupDirs: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await disposeAllKnowledgeWorkers()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('knowledge backend hardening regressions', () => {
  it('serializes runSqliteWorkerTask behind an in-flight disposeKnowledgeWorker for the same dbPath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-worker-dispose-'))
    cleanupDirs.push(dir)
    const dbPath = join(dir, 'raglite-sqlite-v1.sqlite')

    await runSqliteWorkerTask(dbPath, {
      kind: 'raglite-replace',
      request: {
        dbPath,
        source: {
          path: 'doc.txt',
          sha256: 'a'.repeat(64),
          format: 'text',
          chunks: [{ text: 'hello sqlite worker serialization' }],
        },
      },
    })
    expect(activeKnowledgeWorkerCount()).toBe(1)

    const disposing = disposeKnowledgeWorker(dbPath)
    const searchAfterDispose = runSqliteWorkerTask(dbPath, {
      kind: 'raglite-search',
      request: {
        dbPath,
        query: 'serialization',
        active: [{ path: 'doc.txt', sha256: 'a'.repeat(64) }],
        limit: 5,
      },
    })

    const [, result] = await Promise.all([disposing, searchAfterDispose])
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.path).toBe('doc.txt')
    expect(activeKnowledgeWorkerCount()).toBe(1)
  })

  it('cancels unread HTTP response body when local embedding endpoint returns non-OK status', async () => {
    const cancel = vi.fn(async () => undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 503 })))

    const provider = createLocalEmbeddingProvider({
      endpoint: 'http://127.0.0.1:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })
    await expect(provider.embed(['hello'])).rejects.toThrow('HTTP 503')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('terminates RagflowWorkspaceStore.watchStatus cleanly without throwing when aborted mid-poll', async () => {
    const abort = new AbortController()
    const store = new RagflowWorkspaceStore(
      '/workspace',
      'a'.repeat(24),
      async (signal) => {
        abort.abort(new DOMException('cancelled', 'AbortError'))
        signal?.throwIfAborted()
        throw new Error('unreachable')
      },
      1024 * 1024,
    )

    const snapshots = []
    for await (const snapshot of store.watchStatus(abort.signal)) {
      snapshots.push(snapshot)
    }
    expect(snapshots).toEqual([])
  })
})
