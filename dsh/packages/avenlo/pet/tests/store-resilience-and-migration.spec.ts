import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { remoteErrorOf, type PeerId, type Principal, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import * as companion from '../../companion/src/index.ts'
import { closeAllCoreDbs, getCoreDbPoolStats, openCoreDb } from '../../memory/src/core-db.ts'
import { PetAssets } from '../src/assets.ts'
import { LEGACY_PET_ID } from '../src/collection.ts'
import { resolveLimits } from '../src/config.ts'
import { closeAllPetCoreDbs, openPetCoreDb, PET_CORE_SCHEMA_SQL, PetCoreDb } from '../src/core-db-client.ts'
import type { AvenloCoreDbPort } from '../src/service-contracts.ts'
import { DesktopFileWatcher } from '../src/desktop-watcher.ts'
import * as petPlugin from '../src/index.ts'
import type { ProactivePulseView } from '../src/proactive-engine.ts'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import type { PetCommandId, PetId } from '../src/types.ts'

class SilentAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: { provider, id: model, name: model, inputModalities: ['text'], defaultMaxTokens: 4096 },
      stream: req => this.stream(req),
    }
  }
}

const cleanups: (() => Promise<void>)[] = []
const tempDirs: string[] = []
const signal = () => new AbortController().signal
const manifest = (id: string) => JSON.stringify({
  id,
  version: '1',
  actions: [
    { name: 'idle', file: 'idle.webm', role: 'idle' },
    { name: 'wave', file: 'wave.webm', role: 'action' },
  ],
})
const syntheticFiles = () => ['idle.webm', 'wave.webm'].map(filePath => ({
  path: filePath,
  dataBase64: Buffer.from(`synthetic-${filePath}`).toString('base64'),
}))

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: unknown) => { console.warn('test cleanup warning:', error) })
  }
  closeAllPetCoreDbs()
  closeAllCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-resilience-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-resilience-'))
  tempDirs.push(dir)
  return dir
}

function ownerRemoteFor(ctx: Context): petPlugin.PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = signal()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'watch', args: {} },
    service: 'avenloPetUi',
    peer: {
      id: brandString<PeerId>('pet-resilience-owner'),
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

describe('P1-7A: concurrent first-run PetStore.open conflict recovery', () => {
  it('adopts the winning pet_state row when another process seeds pet_state during initial builtin install', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const winnerState = initialState()
    winnerState.profile.name = '并发首发赢家'
    winnerState.enabled = false
    const winnerPayload = JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: winnerState } })

    let injected = false
    const spy = vi.spyOn(PetAssets.prototype, 'installBuiltin').mockImplementation(async function (this: PetAssets, sig: AbortSignal) {
      spy.mockRestore()
      const appearance = await this.installBuiltin(sig)
      injected = true
      const externalDb = openPetCoreDb(dbPath)
      writePetStatePayload(externalDb, 0, winnerPayload)
      return appearance
    })

    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: true })
    cleanups.push(() => store.close())

    expect(injected).toBe(true)
    expect(store.view().profile.name).toBe('并发首发赢家')
    expect(readPetStatePayload(openPetCoreDb(dbPath))).toBe(winnerPayload)
  }, 30_000)

  it('adopts the winning pet_state row instead of crashing with collection revision conflict during untouched-default auto-provisioning', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')

    // Seed an untouched default row in DB first.
    const untouched = initialState()
    const initialPayload = JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: untouched } })
    const seedDb = openPetCoreDb(dbPath)
    writePetStatePayload(seedDb, 0, initialPayload)
    seedDb.close()

    const winnerState = initialState()
    winnerState.revision = 1
    winnerState.profile.name = '并发抢先完成鱼'
    winnerState.enabled = false
    const winnerPayload = JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: winnerState } })

    let injected = false
    const spy = vi.spyOn(PetAssets.prototype, 'installBuiltin').mockImplementation(async function (this: PetAssets, sig: AbortSignal) {
      spy.mockRestore()
      const appearance = await this.installBuiltin(sig)
      injected = true
      writePetStatePayload(openPetCoreDb(dbPath), 0, winnerPayload)
      return appearance
    })

    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: true })
    cleanups.push(() => store.close())

    expect(injected).toBe(true)
    expect(store.view().profile.name).toBe('并发抢先完成鱼')
    expect(store.view().revision).toBe(1)
    expect(store.view().enabled).toBe(false)
    expect(readPetStatePayload(openPetCoreDb(dbPath))).toBe(winnerPayload)
  }, 30_000)

  it('adopts the winning pet_state row when another process updates pet_state during stage-1 upgrade', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const assets = new PetAssets(join(dir, 'assets'), resolveLimits({}))
    const builtin = await assets.installBuiltin(signal())

    const untouchedWithBuiltin = initialState()
    untouchedWithBuiltin.enabled = true
    untouchedWithBuiltin.appearance = { id: builtin.id, version: builtin.version, revision: 1 }
    const seedDb = openPetCoreDb(dbPath)
    writePetStatePayload(seedDb, 0, JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: untouchedWithBuiltin } }))
    seedDb.close()

    const winnerState = structuredClone(untouchedWithBuiltin)
    winnerState.revision = 1
    winnerState.profile.name = '阶段升级赢家'
    const winnerPayload = JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: winnerState } })

    let injected = false
    const spy = vi.spyOn(PetAssets.prototype, 'load').mockImplementation(async function (this: PetAssets, id: string, version: string) {
      spy.mockRestore()
      const loaded = await this.load(id, version)
      injected = true
      writePetStatePayload(openPetCoreDb(dbPath), 0, winnerPayload)
      return loaded
    })

    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: true })
    cleanups.push(() => store.close())

    expect(injected).toBe(true)
    expect(store.view().profile.name).toBe('阶段升级赢家')
    expect(store.view().revision).toBe(1)
    expect(readPetStatePayload(openPetCoreDb(dbPath))).toBe(winnerPayload)
  }, 30_000)
})

describe('P1-7B: transient refreshFromDb self-healing without wedging reads or interactions', () => {
  it('self-heals inline on view/playFor/claimUserInteraction/reportFor after a single transient SQLITE_BUSY refresh error', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb)
    cleanups.push(() => store.close())
    const pending = await store.importAppearance(manifest('fish'), syntheticFiles(), 0, signal())
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
    await store.configure({ enabled: true }, store.view().revision, signal())
    const readyView = store.rendererReady(null, store.view().renderer.generation)
    const rev = readyView.appearance!.revision
    const gen = readyView.renderer.generation

    // Inject a single transient SQLITE_BUSY error on the next read triggered by a domain notification.
    const origWithRead = coreDb.withRead.bind(coreDb)
    let failNextRead = true
    vi.spyOn(coreDb, 'withRead').mockImplementation((fn, fallback) => {
      if (failNextRead) {
        failNextRead = false
        throw new Error('SQLITE_BUSY: database is locked')
      }
      return origWithRead(fn, fallback)
    })

    let failedNotified = 0
    const off = store.subscribe(() => { failedNotified += 1 })
    cleanups.push(async () => { off() })

    coreDb.notifyDomainChanged('pet', { revision: 0 })
    await vi.waitFor(() => { expect(failedNotified).toBeGreaterThanOrEqual(1) }, { timeout: 2000, interval: 10 })

    // DB lock has cleared; immediate synchronous operations must self-heal instead of staying wedged.
    expect(store.view().enabled).toBe(true)
    expect(store.collectionView().revision).toBe(0)
    expect(store.claimUserInteraction(LEGACY_PET_ID, gen, { gestureOrdinal: 1 })).toBe(true)
    const playback = store.playFor(LEGACY_PET_ID, SessionId('transient-heal-root'), 'wave', rev, brandString<PetCommandId>('heal-cmd-1'))
    expect(playback.status).toBe('accepted')
    expect(store.reportFor(LEGACY_PET_ID, { ...playback, status: 'ended' })).toBe('ok')
  })

  it('recovers via bounded background retry when a transient SQLITE_BUSY overlaps with a valid external update', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb)
    cleanups.push(() => store.close())

    const updated = JSON.parse(readPetStatePayload(coreDb) ?? '{}') as {
      format: 2
      revision: number
      pets: Record<string, ReturnType<typeof initialState>>
    }
    updated.pets[LEGACY_PET_ID]!.revision += 1
    updated.pets[LEGACY_PET_ID]!.profile.name = '锁解除后自动同步'
    writePetStatePayload(coreDb, updated.revision, JSON.stringify(updated))

    const origWithRead = coreDb.withRead.bind(coreDb)
    let remainingBusy = 1
    vi.spyOn(coreDb, 'withRead').mockImplementation((fn, fallback) => {
      if (remainingBusy > 0) {
        remainingBusy -= 1
        throw new Error('SQLITE_BUSY: database is locked')
      }
      return origWithRead(fn, fallback)
    })

    let observerUpdates = 0
    const off = store.subscribe(() => { observerUpdates += 1 })
    cleanups.push(async () => { off() })

    coreDb.notifyDomainChanged('pet', { revision: 0 })

    // Notification #1 is initial refresh failure; #2 is automatic background retry recovery without polling view().
    await vi.waitFor(() => {
      expect(observerUpdates).toBeGreaterThanOrEqual(2)
    }, { timeout: 2000, interval: 20 })
    expect(store.view().profile.name).toBe('锁解除后自动同步')
  })

  it('keeps failing closed on persistent corruption without notification loops, then recovers once DB is repaired', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb)
    cleanups.push(() => store.close())
    const validPayload = readPetStatePayload(coreDb)
    if (validPayload === undefined) throw new Error('missing initial payload')

    let notifications = 0
    const off = store.subscribe(() => {
      notifications += 1
      try {
        store.collectionView()
      } catch (_corruptSnapshot) {
        // Corrupt external row throws during observer check; test asserts no retry loop and explicit throw.
      }
    })
    cleanups.push(async () => { off() })

    writePetStatePayload(coreDb, 1, '{broken')
    coreDb.notifyDomainChanged('pet', { revision: 1 })
    await vi.waitFor(() => { expect(notifications).toBeGreaterThan(0) }, { timeout: 2000, interval: 10 })
    const settled = notifications
    await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 150) })
    expect(notifications - settled).toBe(0)
    expect(() => store.view()).toThrow('pet: external synchronization failed')

    // Repair DB back to valid payload -> store recovers cleanly.
    writePetStatePayload(coreDb, 0, validPayload)
    expect(store.view().revision).toBe(0)
  })
})

describe('P1-7C: idempotent legacy pet.json -> avenlo-core.sqlite pet_state migration', () => {
  it('migrates legacy format-2 pet.json (profile, enabled, placement, proactiveChat, multi-pet) into pet_state and stays idempotent', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const petJsonPath = join(dir, 'pet.json')

    const primary = initialState()
    primary.revision = 4
    primary.enabled = true
    primary.profile.name = '老版大肥鱼'
    primary.profile.sizePx = 380
    primary.profile.anchor = 'top-left'
    primary.profile.proactiveChat = {
      enabled: true,
      vibePreset: 'quiet-companion',
      dailyMaxTurns: 5,
      dailyMaxTokens: 2000,
      voiceEnabled: false,
      voiceHotkey: 'Ctrl+Alt+P',
    }
    primary.placement = { x: 240, y: 180, width: 380, height: 380 }

    const buddy = initialState()
    buddy.revision = 1
    buddy.enabled = false
    buddy.profile.name = '老版小副宠'

    await writeFile(petJsonPath, JSON.stringify({
      format: 2,
      revision: 2,
      pets: {
        [LEGACY_PET_ID]: primary,
        'pet-buddy-1': buddy,
      },
    }), 'utf8')

    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: true })
    cleanups.push(() => store.close())

    expect(store.collectionView().revision).toBe(2)
    expect(store.collectionView().pets.map(p => p.petId)).toEqual([LEGACY_PET_ID, 'pet-buddy-1'])
    expect(store.view()).toMatchObject({
      revision: 4,
      enabled: true,
      placement: { x: 240, y: 180, width: 380, height: 380 },
      profile: {
        name: '老版大肥鱼',
        sizePx: 380,
        anchor: 'top-left',
        proactiveChat: {
          enabled: true,
          vibePreset: 'quiet-companion',
          dailyMaxTurns: 5,
          dailyMaxTokens: 2000,
          voiceEnabled: false,
          voiceHotkey: 'Ctrl+Alt+P',
        },
      },
    })
    expect(store.viewFor(brandString<PetId>('pet-buddy-1')).profile.name).toBe('老版小副宠')

    // Mutate in SQLite and reopen -> must NOT re-import legacy pet.json even though it still exists on disk!
    await store.configure({ profile: { name: '升级后新名字' }, enabled: false }, store.view().revision, signal())
    await store.close()

    expect(existsSync(petJsonPath)).toBe(true)
    const reopened = await PetStore.open(dbPath, { autoProvisionBuiltin: true })
    cleanups.push(() => reopened.close())
    expect(reopened.view().profile.name).toBe('升级后新名字')
    expect(reopened.view().enabled).toBe(false)
  })

  it('migrates legacy format-1 pet.json under production <home>/avenlo/pet/pet.json layout into format-2 pet_state', async () => {
    const dir = await makeTempDir()
    const avenloDir = join(dir, 'avenlo')
    const petDir = join(avenloDir, 'pet')
    const assetsDir = join(petDir, 'assets')
    await mkdir(assetsDir, { recursive: true })

    const legacySingle = initialState()
    legacySingle.revision = 3
    legacySingle.enabled = true
    legacySingle.profile.name = '初代格式一鱼'
    legacySingle.profile.proactiveChat = { enabled: true, vibePreset: 'chatty-clingy' }
    legacySingle.placement = { x: 512, y: 300, width: 420, height: 420 }
    await writeFile(join(petDir, 'pet.json'), JSON.stringify(legacySingle), 'utf8')

    const coreDb = openPetCoreDb(join(avenloDir, 'avenlo-core.sqlite'))
    cleanups.push(async () => { coreDb.close() })
    const store = await PetStore.open(coreDb, { autoProvisionBuiltin: false }, assetsDir)
    cleanups.push(() => store.close())

    expect(store.view()).toMatchObject({
      revision: 3,
      enabled: true,
      placement: { x: 512, y: 300, width: 420, height: 420 },
      profile: {
        name: '初代格式一鱼',
        proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' },
      },
    })
    const persisted = JSON.parse(readPetStatePayload(coreDb) ?? '{}') as { format: number }
    expect(persisted.format).toBe(2)
  })

  it('falls back cleanly to initialCollection with a stderr warning when legacy pet.json is corrupt', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    await writeFile(join(dir, 'pet.json'), '{not-valid-json', 'utf8')

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: false })
    cleanups.push(() => store.close())

    expect(store.view().profile.name).toBe('大肥鱼')
    expect(store.view().revision).toBe(0)
    expect(warnSpy).toHaveBeenCalled()
    expect(readPetStatePayload(openPetCoreDb(dbPath))).toBeDefined()
  })

  it('preserves user profile/placement/proactive config with a warning when legacy pet.json references a missing custom appearance', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')

    const legacy = initialState()
    legacy.revision = 2
    legacy.enabled = true
    legacy.profile.name = '保留配置鱼'
    legacy.profile.proactiveChat = { enabled: true, vibePreset: 'quiet-companion' }
    legacy.placement = { x: 333, y: 222, width: 400, height: 400 }
    legacy.appearance = { id: 'deleted-custom-pack', version: '9.9.9', revision: 5 }
    await writeFile(join(dir, 'pet.json'), JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: legacy } }), 'utf8')

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = await PetStore.open(dbPath, { autoProvisionBuiltin: false })
    cleanups.push(() => store.close())

    expect(warnSpy).toHaveBeenCalled()
    expect(store.view()).toMatchObject({
      revision: 2,
      enabled: true,
      appearance: null,
      placement: { x: 333, y: 222, width: 400, height: 400 },
      profile: {
        name: '保留配置鱼',
        proactiveChat: { enabled: true, vibePreset: 'quiet-companion' },
      },
    })
  })
})

describe('P1-7D: silence transitions and focus-silent startup lifecycle', () => {
  it('resets panicSilent and resumes desktopWatcher, pulse posture, and wakeups on both avenlo/panic-silent(false) and avenlo/silent-changed(false)', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)

    const watcherStates: boolean[] = []
    vi.spyOn(DesktopFileWatcher.prototype, 'setEnabled').mockImplementation(async (enabled: boolean) => {
      watcherStates.push(enabled)
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new SilentAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await loop.create(SessionId('silence-lifecycle-root'), { provider: 'mock', model: 'mock' })

    const focusSignals: { dnd?: boolean }[] = []
    const wakeupComputes = new Map<string, (nowMs: number) => number | null>()
    const arbiterKey: string = 'avenloAttentionArbiter'
    ctx.provide(arbiterKey, {
      canEmitAmbient: () => true,
      recordAmbientEmitted: () => {},
      updateFocusSignal: (sigInput: { dnd?: boolean }) => { focusSignals.push({ ...sigInput }) },
      registerWakeupTask: (id: string, computeNextDueAt: (nowMs: number) => number | null) => {
        wakeupComputes.set(id, computeNextDueAt)
        return () => { wakeupComputes.delete(id) }
      },
      rescheduleWakeups: () => {},
    })

    let companionSilent = false
    const companionKey: string = 'avenloCompanion'
    ctx.provide(companionKey, {
      silent: () => companionSilent,
      proactivity: () => 70,
      snapshot: () => ({ silent: companionSilent, mood: { label: '平静' } }),
    })

    const pulseListeners = new Set<(snap: ProactivePulseView) => void>()
    const currentPulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 1_000,
      continuousCategoryMs: 60_000,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: Date.now(),
    }
    const pulseKey: string = 'avenloDesktopPulse'
    ctx.provide(pulseKey, {
      isEnabled: () => currentPulse.enabled,
      current: () => currentPulse,
      subscribe: (listener: (snap: ProactivePulseView) => void) => {
        pulseListeners.add(listener)
        return () => { pulseListeners.delete(listener) }
      },
    })

    await ctx.plugin(petPlugin)
    const owner = ownerRemoteFor(ctx)
    await owner.configure({ enabled: true }, 0, signal())
    await owner.setProactiveSettings({ desktopWatchEnabled: true, enabled: true, vibePreset: 'normal-buddy' }, signal())
    await vi.waitFor(() => {
      expect(watcherStates.at(-1)).toBe(true)
      expect(wakeupComputes.size).toBeGreaterThanOrEqual(2)
    })

    const hasActiveProactiveWakeup = () => [...wakeupComputes.entries()]
      .filter(([id]) => id.startsWith('pet-proactive-') || id.startsWith('pet-inner-state-'))
      .every(([, compute]) => compute(Date.now()) !== null)

    expect(hasActiveProactiveWakeup()).toBe(true)

    // 1. Panic silent true -> disables watcher, sets dnd=true, halts wakeups.
    watcherStates.length = 0
    ctx.emit('avenlo/panic-silent', true)
    await vi.waitFor(() => { expect(watcherStates.at(-1)).toBe(false) })
    expect(focusSignals.at(-1)?.dnd).toBe(true)
    expect(hasActiveProactiveWakeup()).toBe(false)

    // 2. Panic silent false -> resets panicSilent, clears dnd, resumes watcher & wakeups.
    watcherStates.length = 0
    ctx.emit('avenlo/panic-silent', false)
    await vi.waitFor(() => { expect(watcherStates.at(-1)).toBe(true) })
    expect(focusSignals.at(-1)?.dnd).toBe(false)
    expect(hasActiveProactiveWakeup()).toBe(true)

    // 3. Panic silent true -> unmute via avenlo/silent-changed(false) -> also resets panicSilent & resumes everything.
    companionSilent = true
    ctx.emit('avenlo/panic-silent', true)
    await vi.waitFor(() => { expect(watcherStates.at(-1)).toBe(false) })
    expect(hasActiveProactiveWakeup()).toBe(false)

    companionSilent = false
    watcherStates.length = 0
    ctx.emit('avenlo/silent-changed', false)
    await vi.waitFor(() => { expect(watcherStates.at(-1)).toBe(true) })
    expect(focusSignals.at(-1)?.dnd).toBe(false)
    expect(hasActiveProactiveWakeup()).toBe(true)
  })

  it('suppresses proactive chatter on startup with vibePreset focus-silent without forcing panic-hide or companion silent=true', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)
    const sig = signal()

    // Seed pet_state with enabled: true and vibePreset: 'focus-silent' before startup.
    const coreDbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seeded = initialState()
    seeded.revision = 1
    seeded.enabled = true
    seeded.profile.proactiveChat = { enabled: false, vibePreset: 'focus-silent', voiceEnabled: false }
    const seedDb = openPetCoreDb(coreDbPath)
    writePetStatePayload(seedDb, 0, JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: seeded } }))
    seedDb.close()

    // Case A: Full companion plugin mounted (compSvc.setVibePreset supports preserveSilent: true).
    const ctx1 = new Context()
    cleanups.push(() => ctx1.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx1, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx1.plugin(PluginState)
    ctx1.llm.registerAdapter(['mock'], new SilentAdapter())
    const loop1 = await mountAgentLoopTestHarness(ctx1)
    await loop1.create(SessionId('focus-silent-boot-1'), { provider: 'mock', model: 'mock' })

    const panicEvents: boolean[] = []
    const silentEvents: boolean[] = []
    ctx1.on('avenlo/panic-silent', (value) => { panicEvents.push(value) })
    ctx1.on('avenlo/silent-changed', (value) => { silentEvents.push(value) })

    await ctx1.plugin(companion)
    await ctx1.plugin(petPlugin)
    await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 40) })

    const owner1 = ownerRemoteFor(ctx1)
    expect(ctx1.avenloCompanion.silent()).toBe(false)
    expect(panicEvents).toEqual([])
    expect(silentEvents).toEqual([])
    const settings1 = owner1.getProactiveSettings({}, sig)
    expect(settings1.vibePreset).toBe('focus-silent')
    expect(settings1.enabled).toBe(false)
    const watch1 = new AbortController()
    const iter1 = owner1.watchPets(watch1.signal)[Symbol.asyncIterator]()
    const firstFrame1 = await iter1.next()
    watch1.abort()
    expect(firstFrame1.done).toBe(false)
    if (!firstFrame1.done) expect(firstFrame1.value.pets[0]?.enabled).toBe(true)
    await ctx1.fiber.dispose()

    // Case B: Legacy compUi-only fallback (no compSvc.setVibePreset) must NOT invoke compUi.setVibePreset('focus-silent').
    const ctx2 = new Context()
    cleanups.push(() => ctx2.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx2.plugin(PluginState)
    ctx2.llm.registerAdapter(['mock'], new SilentAdapter())
    const loop2 = await mountAgentLoopTestHarness(ctx2)
    await loop2.create(SessionId('focus-silent-boot-2'), { provider: 'mock', model: 'mock' })

    const compUiSetVibe = vi.fn(async () => {})
    const companionKey: string = 'avenloCompanion'
    const companionUiKey: string = 'avenloCompanionUi'
    ctx2.provide(companionKey, {
      silent: () => false,
      proactivity: () => 50,
    })
    ctx2.provide(companionUiKey, {
      setVibePreset: compUiSetVibe,
    })

    await ctx2.plugin(petPlugin)
    await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 40) })

    expect(compUiSetVibe).not.toHaveBeenCalled()
    const owner2 = ownerRemoteFor(ctx2)
    expect(owner2.getProactiveSettings({}, sig).vibePreset).toBe('focus-silent')
    expect(owner2.getProactiveSettings({}, sig).enabled).toBe(false)
    const watch2 = new AbortController()
    const iter2 = owner2.watchPets(watch2.signal)[Symbol.asyncIterator]()
    const firstFrame2 = await iter2.next()
    watch2.abort()
    expect(firstFrame2.done).toBe(false)
    if (!firstFrame2.done) expect(firstFrame2.value.pets[0]?.enabled).toBe(true)
  })

  it('throws structured RemoteError(pet/revision-conflict) while preserving legacy diagnostic messages', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb)
    cleanups.push(() => store.close())

    const expectConflict = (error: unknown, expectedMessage: string) => {
      const remote = remoteErrorOf(error)
      expect(remote?.code).toBe('pet/revision-conflict')
      expect(remote?.message).toBe(expectedMessage)
    }

    await expect(
      store.configure({ profile: { name: '冲突测试' } }, store.view().revision + 99, signal()),
    ).rejects.toSatisfy((error: unknown) => {
      expectConflict(error, 'pet: revision conflict')
      return true
    })

    await expect(
      store.addPet(LEGACY_PET_ID, '二号鱼', store.collectionView().revision + 99, signal()),
    ).rejects.toSatisfy((error: unknown) => {
      expectConflict(error, 'pet: collection revision conflict')
      return true
    })

    let dbConflict: unknown
    try {
      writePetStatePayload(coreDb, 0, '{}', '{"stale":true}')
    } catch (error) {
      dbConflict = error
    }
    expectConflict(dbConflict, 'pet: collection revision conflict')
  })

  it('detects external file replacement within <50ms in shared-port mode without waiting on port data_version cache', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const replacementPath = join(dir, 'avenlo-core.replacement.sqlite')
    await writeFile(dbPath, Buffer.alloc(4096, 1))

    const getSqliteDataVersion = vi.fn(() => 1)
    const sharedPort: AvenloCoreDbPort & { getLocalWriteSeq(): number } = {
      dbPath,
      withRead: (_fn, fallback) => fallback,
      withImmediateTx: () => { throw new Error('not used in stamp test') },
      getSqliteDataVersion,
      getLocalWriteSeq: () => 7,
      notifyDomainChanged: () => {},
      subscribeDomainChanged: () => () => {},
      close: () => {},
    }

    const petDb = new PetCoreDb(sharedPort)
    cleanups.push(async () => { petDb.close() })

    const stamp = petDb.captureVersionStamp()
    expect(stamp?.source).toBe('port')
    expect(stamp?.fileIdentity).toBeDefined()
    if (stamp === undefined) throw new Error('expected port version stamp')

    expect(petDb.isVersionStampCurrent(stamp)).toBe(true)
    const callsBeforeReplace = getSqliteDataVersion.mock.calls.length

    const startedAt = performance.now()
    await writeFile(replacementPath, Buffer.alloc(8192, 2))
    await rename(replacementPath, dbPath)
    const stillCurrent = petDb.isVersionStampCurrent(stamp)
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(50)
    expect(stillCurrent).toBe(false)
    // File identity mismatch must short-circuit before calling port.getSqliteDataVersion().
    expect(getSqliteDataVersion).toHaveBeenCalledTimes(callsBeforeReplace)
  })

  it('returns undefined from captureVersionStamp when port fileIdentity or localSeq changes mid-capture', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const replacementPath = join(dir, 'avenlo-core.mid-race.sqlite')
    await writeFile(dbPath, Buffer.alloc(4096, 1))

    let localSeq = 10
    let raceMode: 'replace-file' | 'bump-seq' | 'stable' = 'replace-file'
    const sharedPort: AvenloCoreDbPort & { getLocalWriteSeq(): number } = {
      dbPath,
      withRead: (_fn, fallback) => fallback,
      withImmediateTx: () => { throw new Error('not used in race test') },
      getSqliteDataVersion: () => {
        if (raceMode === 'replace-file') {
          writeFileSync(replacementPath, Buffer.alloc(8192, 2))
          renameSync(replacementPath, dbPath)
        } else if (raceMode === 'bump-seq') {
          localSeq += 1
        }
        return 3
      },
      getLocalWriteSeq: () => localSeq,
      notifyDomainChanged: () => {},
      subscribeDomainChanged: () => () => {},
      close: () => {},
    }

    const petDb = new PetCoreDb(sharedPort)
    cleanups.push(async () => { petDb.close() })

    expect(petDb.captureVersionStamp()).toBeUndefined()

    raceMode = 'bump-seq'
    expect(petDb.captureVersionStamp()).toBeUndefined()

    raceMode = 'stable'
    const stableStamp = petDb.captureVersionStamp()
    expect(stableStamp).toBeDefined()
    expect(stableStamp?.dataVersion).toBe(3)
    expect(stableStamp?.localSeq).toBe(localSeq)
  })

  it('evicts AvenloCoreDbService cached handle and stat TTL on external file replacement within <50ms without persistedStamp poisoning', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const replacementPath = join(dir, 'avenlo-core.replacement.sqlite')

    const initialPet = initialState()
    initialPet.revision = 1
    initialPet.profile.name = '旧版初始鱼'
    const initialPayload = JSON.stringify({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: initialPet } })

    const seedDb = new DatabaseSync(dbPath)
    try {
      seedDb.exec('PRAGMA journal_mode = DELETE;')
      seedDb.exec(PET_CORE_SCHEMA_SQL)
      seedDb.prepare('INSERT INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, ?, ?, ?)').run(0, initialPayload, Date.now())
    } finally {
      seedDb.close()
    }

    const replacedPet = initialState()
    replacedPet.revision = 4
    replacedPet.profile.name = '外部热替换新鱼'
    const replacedPayload = JSON.stringify({ format: 2, revision: 1, pets: { [LEGACY_PET_ID]: replacedPet } })

    const replacementDb = new DatabaseSync(replacementPath)
    try {
      replacementDb.exec('PRAGMA journal_mode = DELETE;')
      replacementDb.exec(PET_CORE_SCHEMA_SQL)
      replacementDb.prepare('INSERT INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, ?, ?, ?)').run(1, replacedPayload, Date.now())
      replacementDb.prepare('INSERT INTO core_meta (key, value) VALUES (?, ?)').run('size_padding', 'x'.repeat(16_384))
    } finally {
      replacementDb.close()
    }

    const replacementBytes = await readFile(replacementPath)
    const coreDb = openCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb, { autoProvisionBuiltin: false })
    cleanups.push(() => store.close())

    // Warm AvenloCoreDbService pooled handle and 250ms readStatCache right before replacement.
    const beforeView = await store.readPetView(LEGACY_PET_ID, signal())
    expect(beforeView?.profile.name).toBe('旧版初始鱼')
    expect(beforeView?.revision).toBe(1)
    expect(store.view().profile.name).toBe('旧版初始鱼')

    const statsBeforeReplace = getCoreDbPoolStats()
    const startedAt = performance.now()
    if (process.platform === 'win32') {
      await writeFile(dbPath, replacementBytes)
    } else {
      await rename(replacementPath, dbPath)
    }
    const nextView = await store.readPetView(LEGACY_PET_ID, signal())
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(50)
    expect(nextView?.profile.name).toBe('外部热替换新鱼')
    expect(nextView?.revision).toBe(4)
    expect(store.view().profile.name).toBe('外部热替换新鱼')
    expect(store.collectionView().revision).toBe(1)
    expect(getCoreDbPoolStats().identityEvictions).toBeGreaterThan(statsBeforeReplace.identityEvictions)

    // Subsequent reads stay consistent (zero persistedStamp poisoning).
    const confirmedView = await store.readPetView(LEGACY_PET_ID, signal())
    expect(confirmedView?.profile.name).toBe('外部热替换新鱼')
    expect(confirmedView?.revision).toBe(4)
  })

  it('detects external WAL update after AvenloCoreDbService idle handle reopen when new handle reports data_version === 1', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openCoreDb(dbPath, { idleCloseMs: 25 })
    cleanups.push(async () => { coreDb.close() })

    const store = await PetStore.open(coreDb, { autoProvisionBuiltin: false })
    cleanups.push(() => store.close())
    expect((await store.readPetView(LEGACY_PET_ID, signal()))?.profile.name).toBe('大肥鱼')

    // Wait for AvenloCoreDbService pooled handle to idle-evict without bumping localWriteSeq.
    await new Promise<void>((resolveWait) => { setTimeout(resolveWait, 80) })

    const updatedPet = initialState()
    updatedPet.revision = 2
    updatedPet.profile.name = '空闲重开后新鱼'
    const updatedPayload = JSON.stringify({ format: 2, revision: 1, pets: { [LEGACY_PET_ID]: updatedPet } })

    // Keep an external WAL connection open with wal_autocheckpoint = 0 so main .sqlite file stat stays unchanged.
    const externalWriter = new DatabaseSync(dbPath)
    try {
      externalWriter.exec('PRAGMA wal_autocheckpoint = 0;')
      externalWriter.prepare(
        'UPDATE pet_state SET revision = ?, payload_json = ?, updated_at = ? WHERE singleton = 1',
      ).run(1, updatedPayload, Date.now())

      const refreshed = await store.readPetView(LEGACY_PET_ID, signal())
      expect(refreshed?.profile.name).toBe('空闲重开后新鱼')
      expect(refreshed?.revision).toBe(2)
      expect(store.view().profile.name).toBe('空闲重开后新鱼')
    } finally {
      externalWriter.close()
    }
  })
})
