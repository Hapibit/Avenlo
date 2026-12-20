import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const atomicWriteCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return {
    ...actual,
    async writeFileAtomic(...args: Parameters<typeof actual.writeFileAtomic>) {
      atomicWriteCalls.count += 1
      return actual.writeFileAtomic(...args)
    },
  }
})

import {
  COMPANION_IO_CACHE_MAX_ENTRIES,
  clearCompanionIoCache,
  getCompanionIoCacheStats,
  invalidateCompanionIoCachePath,
  readTextStatCached,
  writeUtf8IfChanged,
} from '../src/json-io-cache.ts'
import { createMood, createVitals } from '../src/model.ts'
import {
  defaultPersona,
  readMood,
  readPersonaDocument,
  readVitals,
  writeMood,
  writePersona,
  writeVitals,
} from '../src/store-persistence.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-iocache-'))
  tempDirs.push(dir)
  return dir
}

async function waitPastWindowsRacyTick(): Promise<void> {
  if (process.platform !== 'win32') return
  const start = process.hrtime.bigint()
  while (process.hrtime.bigint() - start <= 26_000_000n) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

beforeEach(() => {
  clearCompanionIoCache()
  atomicWriteCalls.count = 0
})

afterEach(async () => {
  clearCompanionIoCache()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-iocache-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

describe('companion json-io-cache', () => {
  it('elides byte-identical atomic rewrites for both cached and uncached files while committing diffs', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'state.json')
    const payloadV1 = `${JSON.stringify({ format: 1, label: 'calm' }, null, 2)}\n`
    const payloadV2 = `${JSON.stringify({ format: 1, label: 'warm' }, null, 2)}\n`

    // First write creates the file via writeFileAtomic and seeds the cache.
    expect(await writeUtf8IfChanged(filePath, payloadV1, { mode: 0o600, dirMode: 0o700 })).toBe(true)
    expect(atomicWriteCalls.count).toBe(1)
    const statAfterFirst = await stat(filePath, { bigint: true })

    // Second identical write MUST skip writeFileAtomic completely.
    expect(await writeUtf8IfChanged(filePath, payloadV1, { mode: 0o600, dirMode: 0o700 })).toBe(false)
    expect(atomicWriteCalls.count).toBe(1)
    const statAfterElided = await stat(filePath, { bigint: true })
    expect(statAfterElided.ino).toBe(statAfterFirst.ino)
    expect(statAfterElided.mtimeNs).toBe(statAfterFirst.mtimeNs)

    // Clearing the cache still detects identical on-disk bytes and skips writeFileAtomic.
    clearCompanionIoCache()
    expect(await writeUtf8IfChanged(filePath, payloadV1, { mode: 0o600, dirMode: 0o700 })).toBe(false)
    expect(atomicWriteCalls.count).toBe(1)
    expect(getCompanionIoCacheStats()).toMatchObject({
      size: 1,
      writesElided: 1,
      writesCommitted: 0,
    })

    // A changed payload commits via writeFileAtomic and refreshes cache.
    expect(await writeUtf8IfChanged(filePath, payloadV2, { mode: 0o600, dirMode: 0o700 })).toBe(true)
    expect(atomicWriteCalls.count).toBe(2)
    expect(await readFile(filePath, 'utf8')).toBe(payloadV2)
    await waitPastWindowsRacyTick()
    expect(await readTextStatCached(filePath)).toBe(payloadV2)
    expect(getCompanionIoCacheStats()).toMatchObject({
      size: 1,
      readHits: 1,
      readMisses: 0,
      writesElided: 1,
      writesCommitted: 1,
    })
  })

  it('invalidates read cache cleanly on external edits, timestamp changes, and file removal', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'external.json')
    const initial = '{"value":1}\n'
    await writeUtf8IfChanged(filePath, initial, { mode: 0o600, dirMode: 0o700 })

    // Repeated reads hit cache after the Windows racy-stat window closes.
    await waitPastWindowsRacyTick()
    expect(await readTextStatCached(filePath)).toBe(initial)
    expect(await readTextStatCached(filePath)).toBe(initial)
    expect(getCompanionIoCacheStats()).toMatchObject({ readHits: 2, readMisses: 0 })

    // External edit changing byte size invalidates immediately.
    const externalSizeChanged = '{"value":1000}\n'
    await writeFile(filePath, externalSizeChanged, 'utf8')
    expect(await readTextStatCached(filePath)).toBe(externalSizeChanged)
    expect(getCompanionIoCacheStats()).toMatchObject({ readHits: 2, readMisses: 1 })

    // External edit with identical length and bumped mtime invalidates immediately.
    const sameLengthChanged = '{"value":2000}\n'
    const currentStat = await stat(filePath)
    await writeFile(filePath, sameLengthChanged, 'utf8')
    const bumpedSec = Math.floor(currentStat.mtimeMs / 1000) + 5
    await utimes(filePath, bumpedSec, bumpedSec)
    expect(await readTextStatCached(filePath)).toBe(sameLengthChanged)
    expect(getCompanionIoCacheStats()).toMatchObject({ readHits: 2, readMisses: 2 })

    // Even if an external same-length write lands within the same Windows NTFS tick,
    // writeUtf8IfChanged verifies bytes and never skips restoring target content.
    await writeFile(filePath, '{"value":3000}\n', 'utf8')
    expect(await writeUtf8IfChanged(filePath, sameLengthChanged, { mode: 0o600, dirMode: 0o700 })).toBe(true)
    expect(await readFile(filePath, 'utf8')).toBe(sameLengthChanged)

    // Explicit removal causes readTextStatCached to return undefined and evict entry.
    await rm(filePath, { force: true })
    expect(await readTextStatCached(filePath)).toBeUndefined()
    expect(getCompanionIoCacheStats().size).toBe(0)

    // Explicit path invalidation drops entry immediately.
    await writeUtf8IfChanged(filePath, initial, { mode: 0o600, dirMode: 0o700 })
    expect(getCompanionIoCacheStats().size).toBe(1)
    invalidateCompanionIoCachePath(filePath)
    expect(getCompanionIoCacheStats().size).toBe(0)
  })

  it('bounds cache capacity at 64 entries with LRU eviction', async () => {
    const dir = await makeTempDir()
    expect(COMPANION_IO_CACHE_MAX_ENTRIES).toBe(64)

    const totalFiles = 80
    for (let index = 0; index < totalFiles; index += 1) {
      const target = join(dir, `entry-${index}.json`)
      await writeUtf8IfChanged(target, `{"index":${index}}\n`, { mode: 0o600, dirMode: 0o700 })
      expect(getCompanionIoCacheStats().size).toBeLessThanOrEqual(COMPANION_IO_CACHE_MAX_ENTRIES)
    }

    const statsAfterFill = getCompanionIoCacheStats()
    expect(statsAfterFill.size).toBe(COMPANION_IO_CACHE_MAX_ENTRIES)
    expect(statsAfterFill.maxEntries).toBe(COMPANION_IO_CACHE_MAX_ENTRIES)

    // Most recent file stays hot in cache, while oldest file was evicted and must miss.
    const newestPath = join(dir, `entry-${totalFiles - 1}.json`)
    const oldestPath = join(dir, 'entry-0.json')
    await waitPastWindowsRacyTick()
    expect(await readTextStatCached(newestPath)).toBe(`{"index":${totalFiles - 1}}\n`)
    expect(getCompanionIoCacheStats().readHits).toBe(1)
    expect(getCompanionIoCacheStats().readMisses).toBe(0)

    expect(await readTextStatCached(oldestPath)).toBe('{"index":0}\n')
    expect(getCompanionIoCacheStats().readMisses).toBe(1)
    expect(getCompanionIoCacheStats().size).toBe(COMPANION_IO_CACHE_MAX_ENTRIES)
  })

  it('wires write elision and stat-validated read caching through companion store persistence helpers', async () => {
    const dir = await makeTempDir()
    const personaPath = join(dir, 'persona.json')
    const moodPath = join(dir, 'mood.json')
    const vitalsPath = join(dir, 'vitals.json')

    const persona = defaultPersona(12)
    const mood = createMood(1_800_000_000_000)
    const vitals = createVitals(1_800_000_000_000)

    await writePersona(personaPath, persona)
    await writeMood(moodPath, mood)
    await writeVitals(vitalsPath, vitals)
    expect(atomicWriteCalls.count).toBe(3)

    // Re-writing identical persona/mood/vitals skips writeFileAtomic completely.
    await writePersona(personaPath, persona)
    await writeMood(moodPath, mood)
    await writeVitals(vitalsPath, vitals)
    expect(atomicWriteCalls.count).toBe(3)
    expect(getCompanionIoCacheStats().writesElided).toBe(3)

    // Subsequent reads hit the stat-validated cache once past the Windows racy-stat window.
    await waitPastWindowsRacyTick()
    expect((await readPersonaDocument(personaPath))?.persona).toEqual(persona)
    expect(await readMood(moodPath)).toEqual(mood)
    expect(await readVitals(vitalsPath)).toEqual(vitals)
    expect(getCompanionIoCacheStats().readHits).toBe(3)
    expect(getCompanionIoCacheStats().readMisses).toBe(0)
  })
})
