import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsControl = vi.hoisted(() => ({
  renameImpl: undefined as ((
    actual: typeof import('node:fs/promises').rename,
    oldPath: string,
    newPath: string,
  ) => Promise<void>) | undefined,
  chmodImpl: undefined as ((
    actual: typeof import('node:fs/promises').chmod,
    path: string,
    mode: number,
  ) => Promise<void>) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename(...args: Parameters<typeof actual.rename>): ReturnType<typeof actual.rename> {
      if (fsControl.renameImpl !== undefined) {
        return fsControl.renameImpl(actual.rename, String(args[0]), String(args[1]))
      }
      return actual.rename(...args)
    },
    chmod(...args: Parameters<typeof actual.chmod>): ReturnType<typeof actual.chmod> {
      if (fsControl.chmodImpl !== undefined) {
        return fsControl.chmodImpl(actual.chmod, String(args[0]), Number(args[1]))
      }
      return actual.chmod(...args)
    },
  }
})

import { disposeProtectedSnapshot, snapshotProtectedFiles } from '../src/snapshot.ts'

const dirs: string[] = []
afterEach(() => {
  fsControl.renameImpl = undefined
  fsControl.chmodImpl = undefined
  for (const dir of dirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function listSnapDirs(): Set<string> {
  return new Set(readdirSync(tmpdir()).filter(name => name.startsWith('avenlo-practice-snap-')))
}

describe('snapshot concurrent backup deduplication and early chmod failure cleanup', () => {
  it('deduplicates 16 concurrent identical spilled files through a single in-flight rename promise', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-practice-snap-race-'))
    dirs.push(ws)
    const assetsDir = join(ws, 'assets')
    mkdirSync(assetsDir, { recursive: true })
    const payload = Buffer.alloc(256, 0x42)
    const expectedHash = createHash('sha256').update(payload).digest('hex')
    for (let i = 0; i < 16; i += 1) {
      writeFileSync(join(assetsDir, `dup-${String(i).padStart(2, '0')}.bin`), payload)
    }

    let renameCalls = 0
    fsControl.renameImpl = async (actualRename, oldPath, newPath) => {
      renameCalls += 1
      const backupDir = join(oldPath, '..')
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const stages = readdirSync(backupDir).filter(name => name.startsWith('stage-') && name.endsWith('.tmp'))
        if (stages.length >= 16) break
        await new Promise((resolve) => { setTimeout(resolve, 5) })
      }
      await new Promise((resolve) => { setTimeout(resolve, 15) })
      await actualRename(oldPath, newPath)
    }

    const snap = await snapshotProtectedFiles(ws, ['assets/**'], [], {
      maxFileBytes: 64,
      maxTotalBytes: 0,
    })
    try {
      expect(snap.backupDir).toBeDefined()
      expect(snap.entries.size).toBe(16)
      expect(renameCalls).toBe(1)
      const expectedBackupPath = join(snap.backupDir!, `${expectedHash}.bak`)
      for (const entry of snap.entries.values()) {
        expect(entry.sha256).toBe(expectedHash)
        expect(entry.backupPath).toBe(expectedBackupPath)
      }
      const files = readdirSync(snap.backupDir!)
      expect(files).toEqual([`${expectedHash}.bak`])
    } finally {
      await disposeProtectedSnapshot(snap)
    }
    expect(existsSync(snap.backupDir!)).toBe(false)
  })

  it('cleans up the temp backup directory immediately when chmod fails right after mkdtemp', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-practice-snap-chmod-'))
    dirs.push(ws)
    writeFileSync(join(ws, 'big.bin'), Buffer.alloc(128, 0x7a))

    const beforeDirs = listSnapDirs()
    const failedDirs: string[] = []
    fsControl.chmodImpl = async (actualChmod, path, mode) => {
      if (basename(path).startsWith('avenlo-practice-snap-')) {
        failedDirs.push(path)
        throw Object.assign(new Error('simulated chmod failure'), { code: 'EPERM' })
      }
      return actualChmod(path, mode)
    }

    const snap = await snapshotProtectedFiles(ws, ['big.bin'], [], {
      maxFileBytes: 32,
      maxTotalBytes: 0,
    })
    expect(failedDirs).toHaveLength(1)
    expect(snap.backupDir).toBeUndefined()
    expect(existsSync(failedDirs[0]!)).toBe(false)
    const leaked = [...listSnapDirs()].filter(name => !beforeDirs.has(name))
    expect(leaked).toEqual([])
  })
})
