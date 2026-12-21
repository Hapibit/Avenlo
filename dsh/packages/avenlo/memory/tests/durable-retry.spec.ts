import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAllCoreDbs, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { loadCoreMemoryState } from '../src/core-memory-dao.ts'
import { corruptCoreDbFile } from './core-sqlite-test-helpers.ts'

const dirs: string[] = []

afterEach(async () => {
  closeAllCoreDbs()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('core-db durable read fail-closed and zero-disk-write contracts', () => {
  it('returns empty state without creating avenlo-core.sqlite on missing file and fails closed on corrupt bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-core-durable-'))
    dirs.push(dir)
    const coreDb = openCoreDb(dir)

    // Missing database file returns empty state with ZERO disk writes
    const emptyState = loadCoreMemoryState(coreDb)
    expect(emptyState.memories.records).toEqual([])
    expect(emptyState.recent.notes).toEqual([])
    expect(emptyState.preferences.items).toEqual([])
    expect(existsSync(resolveCoreDbPath(dir))).toBe(false)

    // Corrupt database bytes throw immediately (Fail-Closed) without silently wiping
    await corruptCoreDbFile(dir, '{broken non-sqlite payload')
    expect(() => loadCoreMemoryState(coreDb)).toThrow()
    coreDb.close()
  })

  it('configures WAL mode with busy_timeout >= 5000 for resilient concurrent readers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-core-wal-'))
    dirs.push(dir)
    const coreDb = openCoreDb(dir)
    const pragmas = coreDb.withImmediateTx((_db, prepare) => ({
      journalMode: (prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode,
      busyTimeout: (prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined)?.timeout,
      foreignKeys: (prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined)?.foreign_keys,
    }))
    expect(pragmas.journalMode?.toLowerCase()).toBe('wal')
    expect(pragmas.busyTimeout).toBeGreaterThanOrEqual(5000)
    expect(pragmas.foreignKeys).toBe(1)
    coreDb.close()
  })
})
