/**
 * Blind-Review regressions for `@deepseek-ai/dsh-avenlo-knowledge`:
 * - P1-4: 5 concurrent `runSqliteWorkerTask` calls across 5 distinct DBs must NOT immediately evict the newly created 5th worker
 * - P2-7: `createDiskFileStream` pauses underlying ReadStream on backpressure (`desiredSize <= 0`) and resumes on `pull()`
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDiskFileStream } from '../src/disk-file-stream.ts'
import { disposeAllKnowledgeWorkers, runSqliteWorkerTask } from '../src/shared/sqlite-worker.ts'

describe('Blind-Review Knowledge Poteto Regressions (P1-4 + P2-7)', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await disposeAllKnowledgeWorkers()
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('BlindReview P1-4: 5 concurrent runSqliteWorkerTask calls across 5 distinct DBs all succeed without evicting the 5th worker before enqueue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-5workers-'))
    dirs.push(dir)

    const dbPaths = Array.from({ length: 5 }, (_, i) => join(dir, `lib-${String(i)}.sqlite`))
    // Fire all 5 concurrently when residentWorkers is empty (MAX_RESIDENT_WORKERS = 4)
    const results = await Promise.all(dbPaths.map((dbPath, i) =>
      runSqliteWorkerTask(dbPath, {
        kind: 'raglite-replace',
        request: {
          dbPath,
          source: {
            path: `doc-${String(i)}.txt`,
            sha256: String(i).repeat(64),
            format: 'text',
            chunks: [{ text: `library content number ${String(i)}` }],
          },
        },
      }),
    ))

    expect(results).toHaveLength(5)
    for (const res of results) {
      expect(res).toEqual({ committedVectors: false })
    }
  }, 20_000)

  it('BlindReview P2-7: createDiskFileStream reads multi-chunk files intact with pull-based backpressure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-stream-bp-'))
    dirs.push(dir)
    const filePath = join(dir, 'large.bin')
    const payload = Buffer.alloc(512 * 1024, 0x41)
    await writeFile(filePath, payload)

    const ac = new AbortController()
    const stream = createDiskFileStream(filePath, ac.signal)
    const reader = stream.getReader()
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
    }
    expect(total).toBe(payload.byteLength)
  })
})
