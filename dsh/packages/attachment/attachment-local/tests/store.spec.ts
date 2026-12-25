import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { NormalizationPolicy } from '../src/normalization.ts'
import {
  commitPreparedImageFile,
  prepareImageFile,
  publishImmutableAlias,
  publishImmutableObject,
  readImageFile,
  saveImageFile,
} from '../src/store.ts'

const fsControl = vi.hoisted(() => ({
  readSignals: [] as AbortSignal[],
  syncedDirectories: [] as string[],
  linkImpl: undefined as ((existingPath: string, newPath: string) => Promise<void>) | undefined,
  openImpl: undefined as ((
    actual: typeof import('node:fs/promises').open,
    ...args: Parameters<typeof import('node:fs/promises').open>
  ) => ReturnType<typeof import('node:fs/promises').open>) | undefined,
  renameImpl: undefined as ((
    actual: typeof import('node:fs/promises').rename,
    oldPath: string,
    newPath: string,
  ) => Promise<void>) | undefined,
  unlinkImpl: undefined as ((path: string) => Promise<void>) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link(...args: Parameters<typeof actual.link>): ReturnType<typeof actual.link> {
      if (fsControl.linkImpl !== undefined) return fsControl.linkImpl(String(args[0]), String(args[1]))
      return actual.link(...args)
    },
    rename(...args: Parameters<typeof actual.rename>): ReturnType<typeof actual.rename> {
      if (fsControl.renameImpl !== undefined) return fsControl.renameImpl(actual.rename, String(args[0]), String(args[1]))
      return actual.rename(...args)
    },
    unlink(...args: Parameters<typeof actual.unlink>): ReturnType<typeof actual.unlink> {
      if (fsControl.unlinkImpl !== undefined) return fsControl.unlinkImpl(String(args[0]))
      return actual.unlink(...args)
    },
    readFile(...args: Parameters<typeof actual.readFile>): ReturnType<typeof actual.readFile> {
      const options = args[1]
      if (typeof options === 'object' && options !== null) {
        const signal = (options as { signal?: AbortSignal }).signal
        if (signal !== undefined) fsControl.readSignals.push(signal)
      }
      return actual.readFile(...args)
    },
    async open(...args: Parameters<typeof actual.open>): ReturnType<typeof actual.open> {
      if (args[1] === constants.O_RDONLY) fsControl.syncedDirectories.push(String(args[0]))
      if (fsControl.openImpl !== undefined) return fsControl.openImpl(actual.open, ...args)
      return actual.open(...args)
    },
  }
})

const PNG = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
  'base64',
))

const POLICY: NormalizationPolicy = { maxPixels: 2048 * 2048, maxDimension: 8192, maxBytes: 1024 * 1024 }

const LIMITS: ImageAttachmentLimits = {
  maxImageBytes: 1024,
  maxImagesPerMessage: 2,
  maxMessageImageBytes: 2048,
  maxImagePixels: 16,
  maxImageDimension: 2000,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

const roots: string[] = []

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'dsh-attachment-'))
  roots.push(value)
  return join(value, 'attachments', 'v1')
}

function parentChainToRoot(path: string): string[] {
  const parents: string[] = []
  let level = resolve(path)
  const root = parse(level).root
  while (level !== root) {
    level = dirname(level)
    parents.push(level)
  }
  return parents
}

afterEach(async () => {
  fsControl.linkImpl = undefined
  fsControl.openImpl = undefined
  fsControl.renameImpl = undefined
  fsControl.unlinkImpl = undefined
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('local attachment store', () => {
  it.skipIf(process.platform === 'win32')('syncs every object ancestor up to the durable boundary before returning', async () => {
    const storageRoot = await root()
    const base = join(storageRoot, '..', '..')
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const objects = join(storageRoot, 'objects')
    const bucket = join(objects, sha256.slice(0, 2))
    fsControl.syncedDirectories.length = 0

    await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    // Each process first proves DSH_HOME durable all the way to the filesystem
    // root; existence alone cannot vouch for a concurrent creator's fsync.
    // Later directory creation can then stop at that process-proven boundary.
    expect(fsControl.syncedDirectories).toEqual([
      ...parentChainToRoot(base),
      // Staging precedes publication because the streamed digest selects the
      // target bucket only after every byte has been written.
      storageRoot,
      join(storageRoot, '..'),
      base,
      // bucket chain: every parent entry between the bucket and the boundary.
      objects,
      storageRoot,
      join(storageRoot, '..'),
      base,
      // publication: the settled object's bucket and its parent for the rename.
      bucket,
      objects,
    ])
  })

  it('creates and persists a missing nested home directory against the filesystem root', async () => {
    const storageRoot = join(await root(), 'home', 'attachments', 'v1')

    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    await expect(readImageFile(storageRoot, ref)).resolves.toEqual({ ref, data: PNG })
  })

  it('publishes one private content-addressed object and deduplicates equal bytes', async () => {
    const storageRoot = await root()
    const first = await saveImageFile(storageRoot, {
      data: PNG, mediaType: 'image/png', name: '/private/tmp/pixel.png',
    }, LIMITS, POLICY)
    const second = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const object = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)

    expect(first).toEqual({
      attachmentId: `sha256:${sha256}`,
      mediaType: 'image/png',
      bytes: PNG.byteLength,
      width: 1,
      height: 1,
      name: 'pixel.png',
    })
    expect(second.attachmentId).toBe(first.attachmentId)
    expect(new Uint8Array(await readFile(object))).toEqual(PNG)
    if (process.platform !== 'win32') {
      expect((await stat(object)).mode & 0o777).toBe(0o400)
      expect((await stat(join(storageRoot, 'objects', sha256.slice(0, 2)))).mode & 0o777).toBe(0o700)
    }
    await chmod(object, 0o600)
    await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    if (process.platform !== 'win32') expect((await stat(object)).mode & 0o777).toBe(0o400)
    await expect(readImageFile(storageRoot, first)).resolves.toEqual({ ref: first, data: PNG })
  })

  it('rejects publication when the supplied digest does not match the staged bytes', async () => {
    const storageRoot = await root()
    const target = join(storageRoot, 'objects', '00', 'mismatch')
    await expect(publishImmutableObject(storageRoot, target, Uint8Array.of(1), '0'.repeat(64)))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
    expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('publishes a new object on Windows', async () => {
    const storageRoot = await root()

    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    await expect(readImageFile(storageRoot, ref)).resolves.toEqual({ ref, data: PNG })
  })

  it('stores the normalized image of an oversized source and reads it back verified', async () => {
    const storageRoot = await root()
    const oversized = new Uint8Array(await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 9, g: 9, b: 9 } },
    }).png().toBuffer())

    const saved = await saveImageFile(storageRoot, {
      data: oversized, mediaType: 'image/png', name: 'big.png',
    }, { ...LIMITS, maxImagePixels: 64 }, { maxPixels: POLICY.maxPixels, maxDimension: 2, maxBytes: 1024 * 1024 })

    expect(saved).toMatchObject({
      mediaType: 'image/jpeg',
      width: 2,
      height: 2,
      name: 'big.png',
      originalDimensions: { width: 4, height: 4 },
    })
    expect(saved.bytes).not.toBe(oversized.byteLength)
    const read = await readImageFile(storageRoot, saved)
    expect(read.data.byteLength).toBe(saved.bytes)
    expect(String(saved.attachmentId)).toBe(`sha256:${createHash('sha256').update(read.data).digest('hex')}`)
  })

  it('keeps admitted history readable after deployment limits become stricter', async () => {
    const storageRoot = await root()
    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    await expect(readImageFile(storageRoot, ref)).resolves.toEqual({ ref, data: PNG })
  })

  it('forwards read cancellation to the filesystem and preserves its reason', async () => {
    const storageRoot = await root()
    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const controller = new AbortController()
    fsControl.readSignals.length = 0

    await expect(readImageFile(storageRoot, ref, controller.signal)).resolves.toEqual({ ref, data: PNG })
    expect(fsControl.readSignals).toEqual([controller.signal])

    const cancellation = new Error('attachment read cancelled')
    controller.abort(cancellation)
    await expect(readImageFile(storageRoot, ref, controller.signal)).rejects.toBe(cancellation)
  })

  it('rejects malformed bytes, mismatched declarations, byte limits, and decoded-pixel limits', async () => {
    const storageRoot = await root()
    await expect(saveImageFile(storageRoot, {
      data: new Uint8Array(0), mediaType: 'image/png',
    }, LIMITS, POLICY)).rejects.toMatchObject({ code: 'INVALID_IMAGE' })
    await expect(saveImageFile(storageRoot, {
      data: Uint8Array.of(1, 2, 3), mediaType: 'image/png',
    }, LIMITS, POLICY)).rejects.toMatchObject({ code: 'INVALID_IMAGE' })
    await expect(saveImageFile(storageRoot, {
      data: PNG, mediaType: 'image/jpeg',
    }, LIMITS, POLICY)).rejects.toMatchObject({ code: 'IMAGE_TYPE_MISMATCH' })
    await expect(saveImageFile(storageRoot, {
      data: PNG, mediaType: 'image/png',
    }, { ...LIMITS, maxImageBytes: 1 }, POLICY)).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' })

    const wide = new Uint8Array(await sharp({
      create: { width: 5, height: 5, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    }).png().toBuffer())
    await expect(saveImageFile(storageRoot, {
      data: wide, mediaType: 'image/png',
    }, LIMITS, POLICY)).rejects.toMatchObject({ code: 'IMAGE_TOO_MANY_PIXELS' })
    await expect(saveImageFile(storageRoot, {
      data: wide, mediaType: 'image/png',
    }, { ...LIMITS, maxImagePixels: 25, maxImageDimension: 4 }, POLICY)).rejects.toMatchObject({ code: 'IMAGE_DIMENSION_TOO_LARGE' })
    const unnamed = await saveImageFile(storageRoot, {
      data: PNG, mediaType: 'image/png', name: '\u0000',
    }, LIMITS, POLICY)
    expect(unnamed).not.toHaveProperty('name')
  })

  it('fails closed when an object is missing, corrupted, or addressed by an invalid reference', async () => {
    const storageRoot = await root()
    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    const sha256 = String(ref.attachmentId).slice('sha256:'.length)
    const object = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    await chmod(object, 0o600)
    await writeFile(object, Uint8Array.of(1, 2, 3))
    await expect(readImageFile(storageRoot, ref))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
    await expect(readImageFile(storageRoot, { ...ref, attachmentId: 'bad' as never }))
      .rejects.toMatchObject({ code: 'INVALID_ATTACHMENT_REF' })

    const missingRoot = await root()
    await mkdir(missingRoot, { recursive: true })
    await expect(readImageFile(missingRoot, ref))
      .rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })

    const unreadableRoot = await root()
    const target = join(unreadableRoot, 'objects', sha256.slice(0, 2), sha256)
    await mkdir(target, { recursive: true })
    await expect(readImageFile(unreadableRoot, ref))
      .rejects.toMatchObject({ code: 'ATTACHMENT_READ_FAILED' })
  })

  it('rejects conflicting existing objects and reference metadata mismatches', async () => {
    const storageRoot = await root()
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    await mkdir(join(storageRoot, 'objects', sha256.slice(0, 2)), { recursive: true })
    await writeFile(target, Uint8Array.of(1, 2, 3))
    await expect(saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })

    await writeFile(target, PNG)
    const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
    await expect(readImageFile(storageRoot, { ...ref, width: ref.width + 1 }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
  })

  it('maps unexpected publication failures to a stable storage error', async () => {
    const storageRoot = await root()
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    await mkdir(target, { recursive: true })

    await expect(saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
  })

  it('rejects prepared bytes that no longer match their content-addressed reference', async () => {
    const storageRoot = await root()
    const prepared = await prepareImageFile({ data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)

    await expect(commitPreparedImageFile(storageRoot, {
      ...prepared,
      data: Uint8Array.of(...prepared.data, 0),
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
  })

  it.each(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'] as const)(
    'falls back to exclusive copyFile for staged objects and aliases when link fails with %s while preserving EEXIST race semantics',
    async (code) => {
      const storageRoot = await root()
      const sha256 = createHash('sha256').update(PNG).digest('hex')
      fsControl.linkImpl = async () => {
        throw Object.assign(new Error(`hardlink unsupported: ${code}`), { code })
      }

      const ref = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
      await expect(readImageFile(storageRoot, ref)).resolves.toEqual({ ref, data: PNG })
      expect(await readdir(join(storageRoot, 'tmp'))).toEqual([])

      // Concurrent EEXIST race during exclusive copy deduplicates equal bytes without clobbering.
      const deduped = await saveImageFile(storageRoot, { data: PNG, mediaType: 'image/png' }, LIMITS, POLICY)
      expect(deduped.attachmentId).toBe(ref.attachmentId)

      // Alias publication also succeeds via exclusive copy and preserves EEXIST integrity checks.
      const source = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
      const alias = join(storageRoot, 'files', sha256.slice(0, 2), `${sha256}.png`)
      await publishImmutableAlias(storageRoot, source, alias, sha256)
      expect(new Uint8Array(await readFile(alias))).toEqual(PNG)

      await publishImmutableAlias(storageRoot, source, alias, sha256)
      await chmod(alias, 0o600)
      await writeFile(alias, Uint8Array.of(9, 9, 9))
      await expect(publishImmutableAlias(storageRoot, source, alias, sha256))
        .rejects.toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
      // Corrupted pre-existing alias must never be silently clobbered.
      expect(new Uint8Array(await readFile(alias))).toEqual(Uint8Array.of(9, 9, 9))
    },
  )

  it('stages fallback copy into a temp file before atomic rename, cleans up temp files on failure, and refuses fallback on non-hardlink link errors', async () => {
    const storageRoot = await root()
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    const targetDir = dirname(target)
    const exclFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
    const isFallbackTempOpen = (path: unknown, flags: unknown): boolean =>
      dirname(String(path)) === targetDir && String(path) !== target && flags === exclFlags

    // Non-hardlink errors (e.g., EACCES or codeless errors) must not fall back to exclusive copy.
    let fallbackOpenCalled = false
    fsControl.linkImpl = async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      if (dirname(String(path)) === targetDir && flags === exclFlags) fallbackOpenCalled = true
      return actualOpen(path, flags, mode)
    }
    await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    expect(fallbackOpenCalled).toBe(false)

    fsControl.linkImpl = async () => { throw new Error('codeless link error') }
    await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    expect(fallbackOpenCalled).toBe(false)

    // Mid-copy ENOSPC writes only to tempTarget (never directly to target) and cleans up tempTarget.
    let directTargetWriteOpened = false
    let tempWriteIntercepted = false
    fsControl.linkImpl = async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }) }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      if (String(path) === target && flags === exclFlags) directTargetWriteOpened = true
      const handle = await actualOpen(path, flags, mode)
      if (isFallbackTempOpen(path, flags)) {
        tempWriteIntercepted = true
        const origWrite = handle.write.bind(handle)
        handle.write = async () => {
          await origWrite(Buffer.from([1, 2]), 0, 2)
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        }
      }
      return handle
    }
    await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    expect(directTargetWriteOpened).toBe(false)
    expect(tempWriteIntercepted).toBe(true)
    expect(await readdir(targetDir)).toEqual([])

    // Error on open before creating tempTarget does not leave temp files and cleanly surfaces failure.
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      if (isFallbackTempOpen(path, flags)) throw Object.assign(new Error('io error'), { code: 'EIO' })
      return actualOpen(path, flags, mode)
    }
    await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    expect(await readdir(targetDir)).toEqual([])

    // Unexpected tempTarget cleanup failure (e.g. Defender lock) warns to stderr, surfaces original write error,
    // and NEVER leaves a partial corrupt file at the final content-addressed target path.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let leakedTempPath: string | undefined
    try {
      fsControl.openImpl = async (actualOpen, path, flags, mode) => {
        const handle = await actualOpen(path, flags, mode)
        if (isFallbackTempOpen(path, flags)) {
          leakedTempPath = String(path)
          handle.write = async () => {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
          }
        }
        return handle
      }
      fsControl.unlinkImpl = async (path) => {
        if (leakedTempPath !== undefined && path === leakedTempPath) {
          throw Object.assign(new Error('unlink denied'), { code: 'EACCES' })
        }
        await rm(path, { force: true })
      }
      await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
        .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
      expect(warnSpy).toHaveBeenCalled()
      expect(await readdir(targetDir)).not.toContain(sha256)
    } finally {
      warnSpy.mockRestore()
      fsControl.unlinkImpl = undefined
      if (leakedTempPath !== undefined) await rm(leakedTempPath, { force: true })
    }

    // Existing directory at target is preserved and rejects cleanly with ATTACHMENT_WRITE_FAILED.
    fsControl.openImpl = undefined
    await mkdir(target, { recursive: true })
    await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
      .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    expect((await stat(target)).isDirectory()).toBe(true)
  })

  it('never exposes partial bytes at target during non-hardlink fallback copy and publishes atomically via rename', async () => {
    const storageRoot = await root()
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    const targetDir = dirname(target)
    const exclFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY

    let targetEntriesDuringWrite: string[] | undefined
    let renameSourcePath: string | undefined
    let syncedTemp = false

    fsControl.linkImpl = async () => { throw Object.assign(new Error('hardlink unsupported'), { code: 'EXDEV' }) }
    fsControl.openImpl = async (actualOpen, path, flags, mode) => {
      const handle = await actualOpen(path, flags, mode)
      if (dirname(String(path)) === targetDir && flags === exclFlags) {
        expect(String(path)).not.toBe(target)
        const origWrite = handle.write.bind(handle)
        const origSync = handle.sync.bind(handle)
        handle.write = (async (...args: Parameters<typeof origWrite>) => {
          const res = await origWrite(...args)
          // Final content-addressed target MUST NOT exist while tempTarget is mid-write.
          targetEntriesDuringWrite = await readdir(targetDir)
          return res
        }) as typeof handle.write
        handle.sync = async () => {
          syncedTemp = true
          return origSync()
        }
      }
      return handle
    }
    fsControl.renameImpl = async (actualRename, oldPath, newPath) => {
      renameSourcePath = oldPath
      expect(newPath).toBe(target)
      expect(syncedTemp).toBe(true)
      return actualRename(oldPath, newPath)
    }

    await publishImmutableObject(storageRoot, target, PNG, sha256)
    expect(targetEntriesDuringWrite).toBeDefined()
    expect(targetEntriesDuringWrite).not.toContain(sha256)
    expect(renameSourcePath).toBeDefined()
    expect(renameSourcePath).not.toBe(target)
    expect(await readdir(targetDir)).toEqual([sha256])
    expect(new Uint8Array(await readFile(target))).toEqual(PNG)
  })

  it.each(['EACCES', 'EBUSY'] as const)(
    'never unlinks an existing target file when fallback temp open fails with %s',
    async (openCode) => {
      const storageRoot = await root()
      const sha256 = createHash('sha256').update(PNG).digest('hex')
      const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
      const targetDir = dirname(target)
      const exclFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
      await mkdir(targetDir, { recursive: true })
      await writeFile(target, PNG)

      fsControl.linkImpl = async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }) }
      fsControl.openImpl = async (actualOpen, path, flags, mode) => {
        if (dirname(String(path)) === targetDir && flags === exclFlags) {
          throw Object.assign(new Error(`open failed: ${openCode}`), { code: openCode })
        }
        return actualOpen(path, flags, mode)
      }

      // Existing target short-circuits to dedup verification without opening/unlinking target.
      await expect(publishImmutableObject(storageRoot, target, PNG, sha256)).resolves.toBeUndefined()
      expect(new Uint8Array(await readFile(target))).toEqual(PNG)

      // When target does not exist and temp open fails with EACCES/EBUSY, error propagates without leaving files.
      await chmod(target, 0o600)
      await rm(target)
      await expect(publishImmutableObject(storageRoot, target, PNG, sha256))
        .rejects.toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
      expect(await readdir(targetDir)).toEqual([])
    },
  )

  it('retries transient partial target reads on concurrent EEXIST until the writer flushes full bytes', async () => {
    const storageRoot = await root()
    const sha256 = createHash('sha256').update(PNG).digest('hex')
    const target = join(storageRoot, 'objects', sha256.slice(0, 2), sha256)
    const alias = join(storageRoot, 'files', sha256.slice(0, 2), `${sha256}.png`)
    await mkdir(dirname(target), { recursive: true })
    // Simulate a concurrent non-hardlink writer that just opened target exclusively (empty/partial)
    await writeFile(target, PNG.subarray(0, 4))

    fsControl.linkImpl = async () => { throw Object.assign(new Error('hardlink unsupported'), { code: 'EXDEV' }) }
    const flushTimer = setTimeout(() => { void writeFile(target, PNG) }, 20)
    try {
      await expect(publishImmutableObject(storageRoot, target, PNG, sha256)).resolves.toBeUndefined()
      expect(new Uint8Array(await readFile(target))).toEqual(PNG)
    } finally {
      clearTimeout(flushTimer)
    }

    // Same bounded retry protects publishImmutableAlias on concurrent EEXIST partial flush
    await mkdir(dirname(alias), { recursive: true })
    await writeFile(alias, new Uint8Array(0))
    const aliasFlushTimer = setTimeout(() => { void writeFile(alias, PNG) }, 20)
    try {
      await expect(publishImmutableAlias(storageRoot, target, alias, sha256)).resolves.toBeUndefined()
      expect(new Uint8Array(await readFile(alias))).toEqual(PNG)
    } finally {
      clearTimeout(aliasFlushTimer)
    }
  })
})
