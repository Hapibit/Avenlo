import { constants as fsConstants } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

import { ensureHmacCacheKey } from '../src/host-utils.ts'
import { logVoiceController } from '../src/controller-call-helpers.ts'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-voice-host-utils-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  fsControl.linkImpl = undefined
  fsControl.openImpl = undefined
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('ensureHmacCacheKey non-hardlink fallback', () => {
  it.each(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'] as const)(
    'falls back to exclusive wx writeFile when link fails with %s and removes temporary key file',
    async (code) => {
      const dir = await makeTempDir()
      fsControl.linkImpl = async () => {
        throw Object.assign(new Error(`hardlink unsupported: ${code}`), { code })
      }

      const key = await ensureHmacCacheKey(dir, 'preview')
      expect(key).toHaveLength(32)
      expect(await readdir(dir)).toEqual(['.cache-key-v1'])
      expect(await readFile(join(dir, '.cache-key-v1'))).toEqual(key)

      const second = await ensureHmacCacheKey(dir, 'preview')
      expect(second).toEqual(key)
    },
  )

  it('preserves concurrent EEXIST race during wx fallback without clobbering the winning key', async () => {
    const dir = await makeTempDir()
    const keyFile = join(dir, '.cache-key-v1')
    const winnerKey = Buffer.alloc(32, 0xab)

    fsControl.linkImpl = async () => {
      // Simulate another concurrent writer creating .cache-key-v1 right before our wx fallback runs.
      await writeFile(keyFile, winnerKey, { flag: 'wx', mode: 0o600 })
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }

    const resolved = await ensureHmacCacheKey(dir, 'preview')
    expect(resolved).toEqual(winnerKey)
    expect(await readFile(keyFile)).toEqual(winnerKey)
    expect(await readdir(dir)).toEqual(['.cache-key-v1'])
  })

  it('does not fall back on EACCES from link and cleans partial key file on non-EEXIST fallback write failure', async () => {
    const dir = await makeTempDir()
    const keyFile = join(dir, '.cache-key-v1')
    const exclFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY

    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    }
    await expect(ensureHmacCacheKey(dir, 'preview')).rejects.toMatchObject({ code: 'EACCES' })
    expect(await readdir(dir)).toEqual([])

    fsControl.linkImpl = async () => {
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
    }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      const handle = await actualOpen(path, flags, mode)
      if (String(path) === keyFile && flags === exclFlags) {
        const origWriteFile = handle.writeFile.bind(handle)
        handle.writeFile = (async () => {
          await origWriteFile(Buffer.alloc(4))
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
        }) as typeof handle.writeFile
      }
      return handle
    }
    await expect(ensureHmacCacheKey(dir, 'preview')).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await readdir(dir)).toEqual([])
  })

  it.each(['EACCES', 'EBUSY'] as const)(
    'never unlinks an existing key file when exclusive fallback open fails with %s',
    async (openCode) => {
      const dir = await makeTempDir()
      const keyFile = join(dir, '.cache-key-v1')
      const existingKey = Buffer.alloc(32, 0xcd)
      const exclFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY

      fsControl.linkImpl = async () => {
        // Another writer created .cache-key-v1 right before our fallback open executes.
        await writeFile(keyFile, existingKey, { flag: 'wx', mode: 0o600 })
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
      }
      fsControl.openImpl = async (actualOpen, path, flags, mode) => {
        if (String(path) === keyFile && flags === exclFlags) {
          throw Object.assign(new Error(`open failed: ${openCode}`), { code: openCode })
        }
        return actualOpen(path, flags, mode)
      }

      await expect(ensureHmacCacheKey(dir, 'preview')).rejects.toMatchObject({ code: openCode })
      expect(await readFile(keyFile)).toEqual(existingKey)
      expect(await readdir(dir)).toEqual(['.cache-key-v1'])
    },
  )

  it('retries transient short reads on concurrent EEXIST until the winning writer flushes all 32 key bytes', async () => {
    const dir = await makeTempDir()
    const keyFile = join(dir, '.cache-key-v1')
    const winnerKey = Buffer.alloc(32, 0xef)
    let flushTimer: ReturnType<typeof setTimeout> | undefined

    fsControl.linkImpl = async () => {
      // Simulate concurrent non-hardlink writer that opened .cache-key-v1 exclusively (empty/short) and flushes shortly after.
      await writeFile(keyFile, winnerKey.subarray(0, 4), { flag: 'wx', mode: 0o600 })
      flushTimer = setTimeout(() => { void writeFile(keyFile, winnerKey, { mode: 0o600 }) }, 20)
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }

    try {
      const resolved = await ensureHmacCacheKey(dir, 'preview')
      expect(resolved).toEqual(winnerKey)
      expect(await readFile(keyFile)).toEqual(winnerKey)
      expect(await readdir(dir)).toEqual(['.cache-key-v1'])
    } finally {
      if (flushTimer !== undefined) clearTimeout(flushTimer)
    }
  })
})

describe('logVoiceController stdio safety', () => {
  it('routes info and warn fallback logs to stderr console.warn without calling stdout console.log', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    logVoiceController(undefined, 'info', '[avenlo-voice] info fallback', 'detail')
    logVoiceController(undefined, 'warn', '[avenlo-voice] warn fallback')
    logVoiceController(undefined, 'debug', '[avenlo-voice] debug silent without ctx')

    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenNthCalledWith(1, '[avenlo-voice] info fallback', 'detail')
    expect(warnSpy).toHaveBeenNthCalledWith(2, '[avenlo-voice] warn fallback')
  })
})
