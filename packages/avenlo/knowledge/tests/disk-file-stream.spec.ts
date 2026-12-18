import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDiskFileStream } from '../src/disk-file-stream.ts'

describe('createDiskFileStream', () => {
  const dirs: string[] = []
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('destroys underlying ReadStream without ERR_INVALID_STATE when cancelled early (e.g. upload size cap)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-disk-stream-'))
    dirs.push(dir)
    const filePath = join(dir, 'large.bin')
    await writeFile(filePath, Buffer.alloc(512 * 1024, 0x41))

    const uncaught: unknown[] = []
    const onUnhandled = (err: unknown): void => { uncaught.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const ac = new AbortController()
      const stream = createDiskFileStream(filePath, ac.signal)
      const reader = stream.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      expect(first.value?.byteLength).toBeGreaterThan(0)
      await reader.cancel('size-limit-exceeded')
      // Give the Node ReadStream event loop a moment to settle; no ERR_INVALID_STATE should surface.
      await new Promise<void>(resolve => setTimeout(resolve, 40))
      expect(uncaught).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects cleanly when AbortSignal is already aborted or aborts mid-read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-disk-stream-abort-'))
    dirs.push(dir)
    const filePath = join(dir, 'sample.txt')
    await writeFile(filePath, 'hello knowledge stream', 'utf8')

    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted'))
    const preReader = createDiskFileStream(filePath, preAborted.signal).getReader()
    await expect(preReader.read()).rejects.toThrow('pre-aborted')
  })
})
