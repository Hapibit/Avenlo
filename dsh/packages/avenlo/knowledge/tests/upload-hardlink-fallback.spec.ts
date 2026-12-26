import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsControl = vi.hoisted(() => ({
  linkImpl: undefined as ((existingPath: string, newPath: string) => Promise<void>) | undefined,
  openImpl: undefined as ((
    actual: typeof import('node:fs/promises').open,
    ...args: Parameters<typeof import('node:fs/promises').open>
  ) => ReturnType<typeof import('node:fs/promises').open>) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link(...args: Parameters<typeof actual.link>): ReturnType<typeof actual.link> {
      if (fsControl.linkImpl !== undefined) return fsControl.linkImpl(String(args[0]), String(args[1]))
      return actual.link(...args)
    },
    open(...args: Parameters<typeof actual.open>): ReturnType<typeof actual.open> {
      if (fsControl.openImpl !== undefined) return fsControl.openImpl(actual.open, ...args)
      return actual.open(...args)
    },
  }
})

import { KnowledgeUploadError, publishKnowledgeOriginal } from '../src/upload.ts'

const dirs: string[] = []

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-hardlink-'))
  dirs.push(dir)
  return dir
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

afterEach(async () => {
  fsControl.linkImpl = undefined
  fsControl.openImpl = undefined
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('publishKnowledgeOriginal non-hardlink fallback', () => {
  it.each(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'] as const)(
    'falls back to exclusive copyFile when link fails with %s and preserves EEXIST deduplication and conflict protection',
    async (code) => {
      const workspace = await makeWorkspace()
      const reportIncomplete = vi.fn()
      const content = 'knowledge fallback content'
      const expectedSha = createHash('sha256').update(content).digest('hex')

      fsControl.linkImpl = async () => {
        throw Object.assign(new Error(`hardlink unsupported: ${code}`), { code })
      }

      const first = await publishKnowledgeOriginal(workspace, 4096, {
        name: 'guide.md',
        body: streamOf(content),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })
      expect(first).toEqual({
        path: '.avenlo/knowledge/guide.md',
        size: Buffer.byteLength(content),
        sha256: expectedSha,
        created: true,
      })
      const kbDir = join(workspace, '.avenlo', 'knowledge')
      expect(await readdir(kbDir)).toEqual(['guide.md'])
      expect(await readFile(join(kbDir, 'guide.md'), 'utf8')).toBe(content)

      // Concurrent identical retry hits EEXIST in copyFile(COPYFILE_EXCL) and succeeds idempotently.
      const retry = await publishKnowledgeOriginal(workspace, 4096, {
        name: 'guide.md',
        body: streamOf(content),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })
      expect(retry).toEqual({
        path: '.avenlo/knowledge/guide.md',
        size: Buffer.byteLength(content),
        sha256: expectedSha,
        created: false,
      })

      // Different content with same name hits EEXIST and fails with name-conflict WITHOUT clobbering!
      await expect(publishKnowledgeOriginal(workspace, 4096, {
        name: 'guide.md',
        body: streamOf('conflicting overwrite attempt'),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })).rejects.toThrow(KnowledgeUploadError)
      expect(await readFile(join(kbDir, 'guide.md'), 'utf8')).toBe(content)
      expect(await readdir(kbDir)).toEqual(['guide.md'])
      expect(reportIncomplete).not.toHaveBeenCalled()
    },
  )

  it('cleans up a partially created destination on fallback write failure and does not fall back on EACCES', async () => {
    const workspace = await makeWorkspace()
    const reportIncomplete = vi.fn()
    const kbDir = join(workspace, '.avenlo', 'knowledge')
    const exclFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY

    // EACCES from link must NOT fall back to exclusive open on destination.
    let fallbackOpenCalled = false
    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      if (String(path) === join(kbDir, 'denied.md') && flags === exclFlags) fallbackOpenCalled = true
      return actualOpen(path, flags, mode)
    }
    await expect(publishKnowledgeOriginal(workspace, 4096, {
      name: 'denied.md',
      body: streamOf('secret'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete,
    })).rejects.toMatchObject({ code: 'EACCES' })
    expect(fallbackOpenCalled).toBe(false)
    expect(await readdir(kbDir)).toEqual([])

    // Non-EEXIST write failure after exclusive open succeeds unlinks partial destination and cleans staging file.
    const partialPath = join(kbDir, 'partial.md')
    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
    }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      const handle = await actualOpen(path, flags, mode)
      if (String(path) === partialPath && flags === exclFlags) {
        const origWrite = handle.write.bind(handle)
        handle.write = async () => {
          await origWrite(Buffer.from('partial-bytes'), 0, 13)
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        }
      }
      return handle
    }
    await expect(publishKnowledgeOriginal(workspace, 4096, {
      name: 'partial.md',
      body: streamOf('full payload'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete,
    })).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await readdir(kbDir)).toEqual([])
    expect(reportIncomplete).not.toHaveBeenCalled()
  })

  it.each(['EACCES', 'EBUSY'] as const)(
    'never unlinks an existing destination file when exclusive fallback open fails with %s',
    async (openCode) => {
      const workspace = await makeWorkspace()
      const reportIncomplete = vi.fn()
      const kbDir = join(workspace, '.avenlo', 'knowledge')
      const existingPath = join(kbDir, 'keep.md')
      const exclFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY
      await mkdir(kbDir, { recursive: true })
      await writeFile(existingPath, 'existing original bytes', 'utf8')

      fsControl.linkImpl = async () => {
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
      }
      fsControl.openImpl = async (actualOpen, path, flags, mode) => {
        if (String(path) === existingPath && flags === exclFlags) {
          throw Object.assign(new Error(`open failed: ${openCode}`), { code: openCode })
        }
        return actualOpen(path, flags, mode)
      }

      await expect(publishKnowledgeOriginal(workspace, 4096, {
        name: 'keep.md',
        body: streamOf('incoming replacement'),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })).rejects.toMatchObject({ code: openCode })
      expect(await readFile(existingPath, 'utf8')).toBe('existing original bytes')
      expect(await readdir(kbDir)).toEqual(['keep.md'])
    },
  )

  it('retries transient partial destination reads on concurrent EEXIST until the writer flushes full bytes', async () => {
    const workspace = await makeWorkspace()
    const reportIncomplete = vi.fn()
    const kbDir = join(workspace, '.avenlo', 'knowledge')
    const targetPath = join(kbDir, 'race.md')
    const content = 'full concurrently flushed knowledge document'
    const expectedSha = createHash('sha256').update(content).digest('hex')
    await mkdir(kbDir, { recursive: true })
    // Concurrent non-hardlink writer created destination exclusively and has only flushed prefix so far.
    await writeFile(targetPath, content.slice(0, 6), 'utf8')

    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('hardlink unsupported'), { code: 'EXDEV' })
    }
    const flushTimer = setTimeout(() => { void writeFile(targetPath, content, 'utf8') }, 20)
    try {
      const result = await publishKnowledgeOriginal(workspace, 4096, {
        name: 'race.md',
        body: streamOf(content),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })
      expect(result).toEqual({
        path: '.avenlo/knowledge/race.md',
        size: Buffer.byteLength(content),
        sha256: expectedSha,
        created: false,
      })
      expect(await readFile(targetPath, 'utf8')).toBe(content)
      expect(reportIncomplete).not.toHaveBeenCalled()
    } finally {
      clearTimeout(flushTimer)
    }
  })

  it('tolerates slower (>60ms) concurrent non-hardlink fallback copies within the ~500ms bounded backoff without spurious name-conflict', async () => {
    const workspace = await makeWorkspace()
    const reportIncomplete = vi.fn()
    const kbDir = join(workspace, '.avenlo', 'knowledge')
    const targetPath = join(kbDir, 'slow-race.md')
    const content = 'slower concurrent non-hardlink fallback copy exceeding old 60ms window'
    const expectedSha = createHash('sha256').update(content).digest('hex')
    await mkdir(kbDir, { recursive: true })
    await writeFile(targetPath, content.slice(0, 8), 'utf8')

    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('hardlink unsupported'), { code: 'EXDEV' })
    }
    const flushTimer = setTimeout(() => { void writeFile(targetPath, content, 'utf8') }, 150)
    try {
      const result = await publishKnowledgeOriginal(workspace, 4096, {
        name: 'slow-race.md',
        body: streamOf(content),
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete,
      })
      expect(result).toEqual({
        path: '.avenlo/knowledge/slow-race.md',
        size: Buffer.byteLength(content),
        sha256: expectedSha,
        created: false,
      })
      expect(await readFile(targetPath, 'utf8')).toBe(content)
      expect(reportIncomplete).not.toHaveBeenCalled()
    } finally {
      clearTimeout(flushTimer)
    }
  })

  it('cleans up the staging temp file when target.stat fails before stagedIdentity is captured', async () => {
    const workspace = await makeWorkspace()
    const reportIncomplete = vi.fn()
    const kbDir = join(workspace, '.avenlo', 'knowledge')
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      const handle = await actualOpen(path, flags, mode)
      if (String(path).includes('.upload-') && String(path).endsWith('.tmp')) {
        handle.stat = async () => {
          throw Object.assign(new Error('simulated stat failure'), { code: 'EIO' })
        }
      }
      return handle
    }

    await expect(publishKnowledgeOriginal(workspace, 4096, {
      name: 'stat-fail.md',
      body: streamOf('orphan payload'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete,
    })).rejects.toMatchObject({ code: 'EIO' })
    expect(await readdir(kbDir)).toEqual([])
    expect(reportIncomplete).not.toHaveBeenCalled()
  })
})
