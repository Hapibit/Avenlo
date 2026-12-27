import { copyFileSync, existsSync, renameSync, unlinkSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { closeAllPetCoreDbs, closePetCoreDb, openPetCoreDb } from '../src/core-db-client.ts'
import * as petPlugin from '../src/index.ts'
import { readCompanionAngerSnapshot } from '../src/runtime-helpers.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
const dirs: string[] = []
const signal = () => new AbortController().signal

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  closeAllPetCoreDbs()
  for (const dir of dirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-hardening-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-hardening-'))
  dirs.push(dir)
  return dir
}

function ownerRemoteFor(ctx: Context): petPlugin.PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = signal()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'recordNoticeFeedback', args: {} },
    service: 'avenloPetUi',
    peer: {
      id: brandString<PeerId>('pet-hardening-owner'),
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloPetUi
}

describe('pet reliability & caching hardening', () => {
  it('reads pet_state cleanly from avenlo-core.sqlite on hot view calls while catching external SQLite edits', async () => {
    const dir = await makeTempDir()
    const path = join(dir, 'avenlo-core.sqlite')
    const store = await PetStore.open(path)
    cleanups.push(() => store.close())

    for (let i = 0; i < 6; i++) {
      expect(store.collectionView().revision).toBe(0)
      expect(store.view().revision).toBe(0)
      await expect(store.readCollectionView(signal())).resolves.toMatchObject({ revision: 0 })
    }

    const db = openPetCoreDb(path)
    const raw = JSON.parse(readPetStatePayload(db) ?? '{}') as { revision: number; pets: Record<string, { revision: number; profile: { name: string } }> }
    const petEntry = raw.pets['avenlo-pet']
    if (petEntry !== undefined) {
      petEntry.revision += 1
      petEntry.profile.name = '外部修改触发校验'
    }
    writePetStatePayload(db, raw.revision, JSON.stringify(raw))

    expect(() => store.collectionView()).toThrow(/stale|refresh|同步/iu)
  })

  it('fast-paths hot view/readPetView/readPetWhisper via PRAGMA data_version while immediately detecting cross-connection writes and close/replace', async () => {
    const dir = await makeTempDir()
    const path = join(dir, 'avenlo-core.sqlite')
    const coreDb = openPetCoreDb(path)
    cleanups.push(async () => { coreDb.close() })
    const store = await PetStore.open(coreDb)
    cleanups.push(() => store.close())

    const withReadSpy = vi.spyOn(coreDb, 'withRead')
    const legacyId = brandString<PetId>('avenlo-pet')
    for (let i = 0; i < 10; i++) {
      store.setWork('s-fast', 'working', `Step ${String(i)}`)
      expect(store.view().work.state).toBe('working')
      expect((await store.readPetView(legacyId, signal()))?.work.state).toBe('working')
      expect((await store.readPetWhisper(legacyId, signal()))).toMatchObject({ exists: true, value: null })
      store.clearWork('s-fast')
      expect(store.view().work.state).toBe('idle')
    }
    expect(withReadSpy).not.toHaveBeenCalled()

    // Cross-connection raw SQLite commit increments PRAGMA data_version without PetCoreDb involvement -> detected immediately!
    const rawExternal = new DatabaseSync(path)
    try {
      const current = rawExternal.prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get() as { payload_json: string }
      const parsed = JSON.parse(current.payload_json) as {
        revision: number
        pets: Record<string, { revision: number; profile: { name: string } }>
      }
      const pet = parsed.pets['avenlo-pet']
      if (pet !== undefined) {
        pet.revision += 1
        pet.profile.name = '跨进程SQLite直写'
      }
      rawExternal.prepare('UPDATE pet_state SET payload_json = ?, updated_at = ? WHERE singleton = 1').run(
        JSON.stringify(parsed),
        Date.now(),
      )
    } finally {
      rawExternal.close()
    }
    expect(() => store.view()).toThrow(/stale|refresh|同步/iu)
    await vi.waitFor(() => { expect(store.view().profile.name).toBe('跨进程SQLite直写') }, { timeout: 2000, interval: 10 })

    // Closing pooled handle and writing externally is also detected immediately on next view().
    withReadSpy.mockClear()
    expect(store.view().profile.name).toBe('跨进程SQLite直写')
    expect(withReadSpy).not.toHaveBeenCalled()
    closePetCoreDb(path)
    const rawExternal2 = new DatabaseSync(path)
    try {
      const current = rawExternal2.prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get() as { payload_json: string }
      const parsed = JSON.parse(current.payload_json) as {
        revision: number
        pets: Record<string, { revision: number; profile: { name: string } }>
      }
      const pet = parsed.pets['avenlo-pet']
      if (pet !== undefined) {
        pet.revision += 1
        pet.profile.name = '重开句柄直写'
      }
      rawExternal2.prepare('UPDATE pet_state SET payload_json = ?, updated_at = ? WHERE singleton = 1').run(
        JSON.stringify(parsed),
        Date.now(),
      )
    } finally {
      rawExternal2.close()
    }
    expect(() => store.collectionView()).toThrow(/stale|refresh|同步/iu)
  })

  it('immediately detects external avenlo-core.sqlite file replacement within <50ms (zero blind window)', async () => {
    const dir = await makeTempDir()
    const path = join(dir, 'avenlo-core.sqlite')
    const replacementPath = join(dir, 'replacement.sqlite')

    // Initialize a clean checkpointed database on disk, then build a replacement DB copy with modified pet_state.
    const seedStore = await PetStore.open(path)
    await seedStore.close()
    copyFileSync(path, replacementPath)
    const replacementDb = new DatabaseSync(replacementPath)
    try {
      const row = replacementDb.prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get() as { payload_json: string }
      const parsed = JSON.parse(row.payload_json) as {
        revision: number
        pets: Record<string, { revision: number; profile: { name: string } }>
      }
      const pet = parsed.pets['avenlo-pet']
      if (pet !== undefined) {
        pet.revision += 1
        pet.profile.name = '外部替换零盲窗检测'
      }
      replacementDb.prepare('UPDATE pet_state SET payload_json = ?, updated_at = ? WHERE singleton = 1').run(
        JSON.stringify(parsed),
        Date.now(),
      )
    } finally {
      replacementDb.close()
    }

    const store = await PetStore.open(path)
    cleanups.push(() => store.close())

    // Prime version stamp on hot view() path.
    const beforeName = store.view().profile.name
    expect(beforeName).not.toBe('外部替换零盲窗检测')
    const warmedAt = Date.now()

    // Externally replace avenlo-core.sqlite immediately (<50ms): use unlink+rename on POSIX and overwrite-copy on Windows handle locks.
    if (process.platform === 'win32') {
      copyFileSync(replacementPath, path)
    } else {
      unlinkSync(path)
      renameSync(replacementPath, path)
    }

    expect(Date.now() - warmedAt).toBeLessThan(50)
    expect(() => store.view()).toThrow(/stale|refresh|同步/iu)
    await vi.waitFor(() => {
      expect(store.view().profile.name).toBe('外部替换零盲窗检测')
    }, { timeout: 2000, interval: 10 })
  })

  it('persists proactive feedback to pet_proactive_feedback in avenlo-core.sqlite and flushes on shutdown', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new SilentAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(petPlugin)

    const owner = ownerRemoteFor(ctx)
    owner.recordNoticeFeedback({ outcome: 'dismissed', noticeId: 'proactive-lock-1' }, signal())
    owner.recordNoticeFeedback({ outcome: 'replied', noticeId: 'proactive-lock-2' }, signal())
    await ctx.fiber.dispose()

    const coreDbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    expect(existsSync(coreDbPath)).toBe(true)
    expect(existsSync(join(home, 'avenlo', 'pet', 'proactive-feedback.json'))).toBe(false)

    const db = openPetCoreDb(coreDbPath)
    const row = db.withRead(tx =>
      tx.prepare('SELECT payload_json FROM pet_proactive_feedback WHERE singleton = 1').get(),
    undefined) as { payload_json?: string } | undefined
    const persisted = JSON.parse(row?.payload_json ?? '{}') as {
      version: number
      calibration: readonly { kind: string; dismissed: number; replied: number }[]
    }
    expect(persisted.version).toBe(1)
    expect(persisted.calibration[0]).toMatchObject({ dismissed: 1, replied: 1 })
  })

  it('uses lightweight anger() and moodLabel() without calling snapshot() or bodyOverview() in readCompanionAngerSnapshot', async () => {
    const dir = await makeTempDir()
    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(() => store.close())

    const angerSpy = vi.fn(() => 0.42)
    const moodLabelSpy = vi.fn(() => '舒心')
    const snapshotSpy = vi.fn(() => ({ mood: { label: '兜底' }, anger: 0.99 }))
    const bodyOverviewSpy = vi.fn(() => ({ state: [{ key: 'anger', value: 99 }] }))

    const companionKey: string = 'avenloCompanion'
    const ctxLight = new Context()
    cleanups.push(() => ctxLight.fiber.dispose())
    ctxLight.provide(companionKey, {
      anger: angerSpy,
      moodLabel: moodLabelSpy,
      snapshot: snapshotSpy,
      bodyOverview: bodyOverviewSpy,
    })

    expect(readCompanionAngerSnapshot(ctxLight, store)).toEqual({
      anger: 0.42,
      moodLabel: '舒心',
    })
    expect(angerSpy).toHaveBeenCalledTimes(1)
    expect(moodLabelSpy).toHaveBeenCalledTimes(1)
    expect(snapshotSpy).not.toHaveBeenCalled()
    expect(bodyOverviewSpy).not.toHaveBeenCalled()

    // Legacy mock without moodLabel falls back to snapshot() once while still never triggering heavy whole-month bodyOverview().
    const ctxFallback = new Context()
    cleanups.push(() => ctxFallback.fiber.dispose())
    const legacyAngerMissing = vi.fn(() => undefined)
    const legacySnapshot = vi.fn(() => ({ mood: { label: '微醺' }, anger: 0.25 }))
    const legacyBodyOverview = vi.fn(() => ({ state: [{ key: 'anger', value: 88 }] }))
    ctxFallback.provide(companionKey, {
      anger: legacyAngerMissing,
      snapshot: legacySnapshot,
      bodyOverview: legacyBodyOverview,
    })

    expect(readCompanionAngerSnapshot(ctxFallback, store)).toEqual({
      anger: 0.25,
      moodLabel: '微醺',
    })
    expect(legacySnapshot).toHaveBeenCalledTimes(1)
    expect(legacyBodyOverview).not.toHaveBeenCalled()
  })

  it('wires readCompanionAngerSnapshot through petPlugin proactive tick without calling bodyOverview()', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new SilentAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('pet-anger-root'), { provider: 'mock', model: 'mock' })

    const angerSpy = vi.fn(() => 0.42)
    const moodLabelSpy = vi.fn(() => '舒心')
    const snapshotSpy = vi.fn(() => ({ mood: { label: '兜底' }, anger: 0.99 }))
    const bodyOverviewSpy = vi.fn(() => ({ state: [{ key: 'anger', value: 99 }] }))
    let triggerDigestTick: (() => void) | undefined

    const companionKey: string = 'avenloCompanion'
    const digestKey: string = 'avenloMemoryDigest'
    ctx.provide(companionKey, {
      silent: () => false,
      proactivity: () => 50,
      anger: angerSpy,
      moodLabel: moodLabelSpy,
      snapshot: snapshotSpy,
      bodyOverview: bodyOverviewSpy,
    })
    ctx.provide(digestKey, {
      getPetDigest: () => [],
      subscribe: (cb: () => void) => {
        triggerDigestTick = cb
        return () => {}
      },
    })

    await ctx.plugin(petPlugin)
    rootAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }))
    await rootAgent.whenIdle()
    angerSpy.mockClear()
    moodLabelSpy.mockClear()
    bodyOverviewSpy.mockClear()

    triggerDigestTick?.()
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))

    expect(angerSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(moodLabelSpy.mock.calls.length).toBe(angerSpy.mock.calls.length)
    expect(bodyOverviewSpy).not.toHaveBeenCalled()
  })
})
