/**
 * Phase A Wave 3A L4 verification:
 * 1. Single authoritative `avenlo-core.sqlite` (zero legacy JSON / secondary `organizer.sqlite`).
 * 2. Unified causal `commitments` (`kind = 'todo'`) + `commitment_tombstones` zombie shield (`0%` zombies) & cross-domain pub/sub.
 * 3. Unified event-driven `AttentionArbiter`: `L0_CODING_FLOW` silence, `allowReasoningModels: false`, and zero 60s `setInterval` spin.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { AttentionArbiter } from '../../companion/src/attention-arbiter.ts'
import { AutomaticWhisperLease } from '../src/automatic-whisper-lease.ts'
import { closeAllPetCoreDbs, openPetCoreDb, PetCoreDb } from '../src/core-db-client.ts'
import { checkPetBackgroundLlmPermit } from '../src/ephemeral-chat.ts'
import { PetFileOrganizer } from '../src/file-organizer.ts'
import { FlowBreakTracker } from '../src/flow-break.ts'
import * as petPlugin from '../src/index.ts'
import { InnerStateNoticeScheduler } from '../src/inner-state-notices.ts'
import { ProactiveEngine } from '../src/proactive-engine.ts'
import { PetUiRemote } from '../src/remote.ts'
import { isMandatoryReasoningModel, type AvenloCoreDbPort } from '../src/service-contracts.ts'
import { initialState } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import { normalizeCommitmentKey, TodoStore } from '../src/todo-store.ts'
import type { PetId, PetProfile } from '../src/types.ts'
import { installMockPetAuxiliaryModel } from './test-llm-mock.ts'

class CountingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  onStream: ((request: GenerateOptions) => Promise<string | null> | string | null) | undefined
  afterFinish: ((request: GenerateOptions) => void) | undefined
  constructor(public replyText = '轻声陪你写代码呀～') { super() }
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const custom = this.onStream !== undefined ? await this.onStream(request) : this.replyText
    if (custom === null) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      this.afterFinish?.(request)
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: custom }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: custom } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    this.afterFinish?.(request)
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

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {})
  closeAllPetCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-w3a-')) throw new Error('unexpected cleanup dir')
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-w3a-'))
  tempDirs.push(dir)
  return dir
}

async function listAllFilesRecursive(root: string): Promise<string[]> {
  const results: string[] = []
  if (!existsSync(root)) return results
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else results.push(full)
    }
  }
  return results
}

function ownerRemoteFor(ctx: Context): PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'listTodos', args: {} },
    service: 'avenloPetUi',
    peer: {
      id: brandString<PeerId>('w3a-owner-peer'),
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

function makeProfile(overrides: Partial<PetProfile> = {}): PetProfile {
  return { ...initialState().profile, ...overrides }
}

describe('Wave 3A: single avenlo-core.sqlite, causal commitments/tombstones, and AttentionArbiter', () => {
  it('stores ALL 6 pet disk stores in single avenlo-core.sqlite with ZERO legacy JSON or organizer.sqlite files', async () => {
    const home = await makeTempDir()
    vi.stubEnv('DSH_HOME', home)
    const sig = new AbortController().signal

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['mock'], new CountingAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(petPlugin)

    const owner = ownerRemoteFor(ctx)
    await owner.configure({ profile: { name: '核心库大肥鱼' } }, 0, sig)
    const todo = await owner.addTodo({ text: '验证统一 SQLite 架构', dueAt: Date.now() + 60_000 }, sig)
    const reminderLease = await owner.acquireTodoReminder(todo, 60_000, sig)
    expect(reminderLease).not.toBeNull()
    expect(await owner.confirmTodoReminder(reminderLease!, sig)).toBe(true)
    owner.recordNoticeFeedback({ outcome: 'replied', noticeId: 'proactive-w3a-1' }, sig)

    const coreDbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const whisperLease = new AutomaticWhisperLease(coreDbPath)
    cleanups.push(async () => { whisperLease.close() })
    const leaseToken = await whisperLease.acquire(sig, 3_600_000)
    expect(leaseToken).not.toBeNull()
    expect(await whisperLease.commit(leaseToken!, sig, () => 'committed')).toBe('committed')

    const desktopDir = join(home, 'desktop-src')
    const warehouseDir = join(home, 'warehouse-dst')
    await mkdir(desktopDir, { recursive: true })
    await mkdir(warehouseDir, { recursive: true })
    await writeFile(join(desktopDir, 'spec.pdf'), 'pdf-bytes', 'utf8')
    const organizer = new PetFileOrganizer({
      coreDb: openPetCoreDb(coreDbPath),
      defaultWarehouseDir: warehouseDir,
    })
    cleanups.push(async () => { organizer.close() })
    const organized = await organizer.organizeFiles([join(desktopDir, 'spec.pdf')], {
      petId: 'avenlo-pet',
      warehouseDir,
      signal: sig,
    })
    expect(organized.entries).toHaveLength(1)

    await ctx.fiber.dispose()

    const db = openPetCoreDb(coreDbPath)
    const counts = db.withRead(tx => ({
      petState: (tx.prepare('SELECT COUNT(*) AS c FROM pet_state').get() as { c: number }).c,
      petLeases: (tx.prepare('SELECT COUNT(*) AS c FROM pet_leases').get() as { c: number }).c,
      petFeedback: (tx.prepare('SELECT COUNT(*) AS c FROM pet_proactive_feedback').get() as { c: number }).c,
      petOrganized: (tx.prepare('SELECT COUNT(*) AS c FROM pet_organized_entries').get() as { c: number }).c,
      commitments: (tx.prepare("SELECT COUNT(*) AS c FROM commitments WHERE kind = 'todo'").get() as { c: number }).c,
    }), { petState: 0, petLeases: 0, petFeedback: 0, petOrganized: 0, commitments: 0 })

    expect(counts.petState).toBe(1)
    expect(counts.petLeases).toBe(2) // 'automatic-whisper' + 'todo-reminder'
    expect(counts.petFeedback).toBe(1)
    expect(counts.petOrganized).toBe(1)
    expect(counts.commitments).toBe(1)

    const allFiles = await listAllFilesRecursive(join(home, 'avenlo'))
    const lowerNames = allFiles.map(p => p.toLowerCase())
    expect(lowerNames.some(p => p.endsWith('avenlo-core.sqlite'))).toBe(true)
    expect(lowerNames.some(p => p.endsWith('pet.json'))).toBe(false)
    expect(lowerNames.some(p => p.endsWith('todos.json'))).toBe(false)
    expect(lowerNames.some(p => p.endsWith('todo-reminder-leases.json'))).toBe(false)
    expect(lowerNames.some(p => p.endsWith('proactive-feedback.json'))).toBe(false)
    expect(lowerNames.some(p => p.endsWith('automatic-whisper-lease'))).toBe(false)
    expect(lowerNames.some(p => p.endsWith('organizer.sqlite'))).toBe(false)
  })

  it('uses unified commitments + commitment_tombstones to block zombie resurrection (0% zombies) and syncs cross-domain updates', async () => {
    const dir = await makeTempDir()
    const coreDbPath = join(dir, 'avenlo-core.sqlite')
    let clock = 1_000
    const todos = new TodoStore(coreDbPath, () => clock)
    cleanups.push(async () => { todos.dispose() })

    // 1. Create todo -> stored in unified `commitments` (`kind = 'todo'`) readable directly by companion/memory
    const t1 = await todos.create({ text: '提交季度复盘文档', dueAt: 50_000, utteranceStartedAt: 900 })
    expect(t1).not.toBeNull()
    const db = openPetCoreDb(coreDbPath)
    const row1 = db.withRead(
      tx => tx.prepare('SELECT id, kind, status, text, resolved_at FROM commitments WHERE id = ?').get(t1!.id),
      undefined,
    ) as { id: string; kind: string; status: string; text: string; resolved_at: number | null } | undefined
    expect(row1).toEqual({
      id: t1!.id,
      kind: 'todo',
      status: 'open',
      text: '提交季度复盘文档',
      resolved_at: null,
    })

    // 2. Completing todo atomically sets resolved_at AND inserts commitment_tombstones row
    clock = 2_000
    const completed = await todos.update(t1!.id, { done: true }, t1!.updatedAt)
    expect(completed?.done).toBe(true)
    const tombCountAfterDone = db.withRead(
      tx => (tx.prepare('SELECT COUNT(*) AS c FROM commitment_tombstones WHERE commitment_id = ? AND resolved_at = 2000')
        .get(t1!.id) as { c: number }).c,
      0,
    )
    expect(tombCountAfterDone).toBe(1)

    // 3. Late extraction with utteranceStartedAt <= resolved_at (1500 <= 2000) is BLOCKED (0% zombies!)
    clock = 2_500
    const zombieAfterDone = await todos.create({ text: '提交季度复盘文档', dueAt: 60_000, utteranceStartedAt: 1_500 })
    expect(zombieAfterDone).toBeNull()
    expect((await todos.list()).filter(item => !item.done)).toHaveLength(0)

    // 4. Deleting a todo also inserts commitment_tombstones atomically and blocks late resurrection
    clock = 3_000
    const t2 = await todos.create({ text: '预约牙科复查', dueAt: 80_000, utteranceStartedAt: 2_900 })
    expect(t2).not.toBeNull()
    clock = 4_000
    expect(await todos.remove(t2!.id, t2!.updatedAt)).toBe(1)
    const zombieAfterDelete = await todos.create({ text: '预约牙科复查', dueAt: 90_000, utteranceStartedAt: 3_500 })
    expect(zombieAfterDelete).toBeNull()
    expect((await todos.list()).some(item => item.text === '预约牙科复查')).toBe(false)

    // 5. Genuinely fresh utterance AFTER resolution (4500 > 4000) IS allowed
    clock = 4_500
    const freshAfterResolve = await todos.create({ text: '预约牙科复查', dueAt: 95_000, utteranceStartedAt: 4_500 })
    expect(freshAfterResolve).not.toBeNull()
    expect(freshAfterResolve?.done).toBe(false)

    // 6. External writer inserting directly into `commitments` + notifying `'commitments'` refreshes `cachedUpcoming()`
    db.withImmediateTx((tx) => {
      tx.prepare(
        `INSERT INTO commitments (
           id, kind, status, text, normalized_key, source, session_id, workspace_id,
           due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
         ) VALUES ('ext-todo-1', 'todo', 'open', '外部服务同步待办', '外部服务同步待办', 'companion', NULL, NULL, 10000, NULL, NULL, 4600, 4600, NULL, NULL, '{}')`,
      ).run()
    })
    db.notifyDomainChanged('commitments', { action: 'external-insert' })
    expect(todos.cachedUpcoming(5).some(item => item.text === '外部服务同步待办')).toBe(true)
  })

  it('enforces L0_CODING_FLOW 100% silence, allowReasoningModels: false hard-lock, and zero 60s setInterval polling', async () => {
    let now = new Date('2026-11-10T10:00:00+08:00').getTime()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')

    const arbiter = new AttentionArbiter({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })
    const registerWakeupSpy = vi.spyOn(arbiter, 'registerWakeupTask')

    const pushedProactive: string[] = []
    const pushedInner: string[] = []
    const pushedFlow: string[] = []
    const tryGenerateSpy = vi.fn(async () => ({ kind: 'text' as const, text: '不该被调用' }))

    let currentModelId = 'deepseek-reasoner'
    let currentModelInfo: { reasoning?: boolean; reasoningEfforts?: readonly string[] } = {
      reasoning: true,
      reasoningEfforts: ['high'],
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new CountingAdapter('非推理模型陪伴消息')
    adapter.onStream = async () => (await tryGenerateSpy()).text
    ctx.llm.registerAdapter(['w3a-provider'], adapter)
    const arbiterKey: string = 'avenloAttentionArbiter'
    ctx.provide(arbiterKey, arbiter)
    const defaultModelKey: string = 'agentDefaultModel'
    ctx.provide(defaultModelKey, {
      currentSelection: () => ({ provider: 'w3a-provider', model: currentModelId }),
    })
    installMockPetAuxiliaryModel(ctx)
    const llmOrigResolve = ctx.llm.resolveModelInfo?.bind(ctx.llm)
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(async (provider, model, signal) => {
      if (provider === 'w3a-provider') {
        return {
          provider,
          id: model,
          name: model,
          inputModalities: ['text'],
          defaultMaxTokens: 4096,
          ...currentModelInfo,
        } as never
      }
      return llmOrigResolve ? llmOrigResolve(provider, model, signal) : undefined as never
    })

    // 1. Instantiate ProactiveEngine + InnerStateNoticeScheduler with AttentionArbiter -> ZERO setInterval calls!
    const proactive = new ProactiveEngine({
      ctx,
      now: () => now,
      rng: () => 0.5,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => ({
        status: 'idle',
        session: { id: SessionId('w3a-proactive-root') },
        options: { provider: 'w3a-provider', model: currentModelId },
      } as never),
      isSilent: () => false,
      attentionGate: () => arbiter,
      pushNotice: (_s, text) => { pushedProactive.push(text); return true },
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { proactive.dispose() })

    const inner = new InnerStateNoticeScheduler({
      now: () => now,
      isSilent: () => false,
      allRootsIdle: () => true,
      proactivity: () => 85,
      readCompanionState: () => ({ hunger: 0.9, thirst: 0.9, sleepiness: 0.9, resting: 'awake' }),
      attentionGate: () => arbiter,
      pushNotice: (_s, text) => { pushedInner.push(text); return true },
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { inner.dispose() })
    inner.attachWakeupSchedule()

    const flow = new FlowBreakTracker({
      now: () => now,
      allRootsIdle: () => true,
      isSilent: () => false,
      proactivity: () => 85,
      attentionGate: () => arbiter,
      pushNotice: (_s, text) => { pushedFlow.push(text); return true },
    })
    cleanups.push(async () => { flow.dispose() })

    // Also instantiate standalone without arbiter to verify fallback uses setTimeout, never setInterval!
    const standaloneProactive = new ProactiveEngine({
      now: () => now,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'normal-buddy' } }),
      allRootsIdle: () => true,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      pushNotice: () => true,
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { standaloneProactive.dispose() })

    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(registerWakeupSpy.mock.calls.length).toBeGreaterThanOrEqual(2)

    // 2. L0_CODING_FLOW = 100% silence across ProactiveEngine, InnerStateNoticeScheduler, and FlowBreakTracker
    arbiter.updateFocusSignal({
      desktopCategory: 'coding',
      desktopPaused: false,
      continuousMinutes: 12,
      nowMs: now,
    })
    expect(arbiter.getFocusLevel(now)).toBe('L0_CODING_FLOW')

    expect(await proactive.evaluateTick()).toBe(false)
    expect(inner.evaluateNow()).toBe(false)
    flow.observeDesktopPulse({
      enabled: true,
      paused: false,
      category: 'coding',
      idleMs: 1_000,
      continuousCategoryMs: 60 * 60_000,
    })
    expect(pushedProactive).toHaveLength(0)
    expect(pushedInner).toHaveLength(0)
    expect(pushedFlow).toHaveLength(0)
    expect(tryGenerateSpy).not.toHaveBeenCalled()

    // 3. Relax focus to L2_IDLE_TRANSITION -> verify allowReasoningModels: false blocks ALL reasoning models (0 LLM calls, 0 tokens!)
    now += 10 * 60_000
    arbiter.updateFocusSignal({
      desktopCategory: 'browser',
      desktopPaused: false,
      continuousMinutes: 0,
      nowMs: now,
    })
    expect(arbiter.getFocusLevel(now)).not.toBe('L0_CODING_FLOW')

    for (const [modelId, modelInfo] of [
      ['deepseek-reasoner', { reasoning: true, reasoningEfforts: ['high'] }],
      ['o3-mini', { reasoning: true, reasoningEfforts: ['medium'] }],
      ['deepseek-r1', { reasoning: true }],
      ['custom-thinking-model', { reasoning: true, reasoningEfforts: ['low', 'high'] }],
    ] as const) {
      currentModelId = modelId
      currentModelInfo = { ...modelInfo }
      await proactive.evaluateTick()
    }
    expect(tryGenerateSpy).not.toHaveBeenCalled()
    expect(adapter.requests).toHaveLength(0)
    expect(arbiter.getBackgroundLlmBudget(now).usedTokens).toBe(0)
    expect(arbiter.getBackgroundLlmBudget(now).usedCalls).toBe(0)

    // Also verify PetUiRemote.requestAutomaticWhisper blocks reasoning models BEFORE invoking LLM
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSid = SessionId('w3a-whisper-root')
    currentModelId = 'deepseek-reasoner'
    currentModelInfo = { reasoning: true, reasoningEfforts: ['high'] }
    await loop.create(rootSid, { provider: 'w3a-provider', model: 'deepseek-reasoner' })
    const sig = new AbortController().signal
    const manifest = JSON.stringify({ id: 'w3a-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, sig)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', sig)
    await store.configure(
      { enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } } },
      store.view().revision,
      sig,
    )
    store.rendererReady(null, store.view().renderer.generation)
    const life = new AbortController()
    cleanups.push(async () => { life.abort() })
    new PetUiRemote(ctx, store, life.signal, todos)
    const owner = ownerRemoteFor(ctx)
    await expect(
      owner.requestAutomaticWhisper('avenlo-pet', rootSid, 'auto-blocked-reasoning', sig),
    ).rejects.toThrow(/blocked/iu)
    expect(tryGenerateSpy).not.toHaveBeenCalled()
    expect(adapter.requests).toHaveLength(0)
    expect(arbiter.getBackgroundLlmBudget(now).usedTokens).toBe(0)

    // 4. Switching to a non-reasoning model after cooldown allows Tier B proactive generation and records budget usage!
    now += 60 * 60_000
    arbiter.updateFocusSignal({
      desktopCategory: 'browser',
      desktopPaused: false,
      continuousMinutes: 0,
      nowMs: now,
    })
    currentModelId = 'deepseek-chat'
    currentModelInfo = { reasoning: false }
    tryGenerateSpy.mockResolvedValueOnce({ kind: 'text', text: '非推理模型早安问候～' })
    expect(await proactive.evaluateTick()).toBe(true)
    expect(tryGenerateSpy).toHaveBeenCalledTimes(1)
    expect(pushedProactive).toContain('非推理模型早安问候～')
    expect(arbiter.getBackgroundLlmBudget(now).usedCalls).toBeGreaterThanOrEqual(1)
    expect(arbiter.getBackgroundLlmBudget(now).usedTokens).toBeGreaterThan(0)
  })

  it('fires ProactiveEngine.evaluateTick() and InnerStateNoticeScheduler.evaluateNow() via AttentionArbiter without 0ms spin', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-11T10:00:00+08:00'))

    const arbiter = new AttentionArbiter({
      now: () => Date.now(),
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    let allowEmit = false
    const pushedInner: string[] = []
    const proactive = new ProactiveEngine({
      now: () => Date.now(),
      rng: () => 0.5,
      pollIntervalMs: 60_000,
      readProfile: () => makeProfile({ proactiveChat: { enabled: true, vibePreset: 'chatty-clingy' } }),
      allRootsIdle: () => allowEmit,
      resolveRootAgent: () => undefined,
      isSilent: () => false,
      attentionGate: () => arbiter,
      pushNotice: () => false,
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { proactive.dispose() })

    const inner = new InnerStateNoticeScheduler({
      now: () => Date.now(),
      pollIntervalMs: 60_000,
      isSilent: () => false,
      allRootsIdle: () => allowEmit,
      proactivity: () => 85,
      readCompanionState: () => ({ vitals: { hunger: 0.9, thirst: 0.2, sleepiness: 0.2 }, resting: 'awake' }),
      attentionGate: () => arbiter,
      pushNotice: (_s, text) => { pushedInner.push(text); return true },
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { inner.dispose() })

    const proactiveSpy = vi.spyOn(proactive, 'evaluateTick')
    const innerSpy = vi.spyOn(inner, 'evaluateNow')

    // 1. First 60s tick MUST actually invoke both callbacks even when both return false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(proactiveSpy).toHaveBeenCalledTimes(1)
    expect(innerSpy).toHaveBeenCalledTimes(1)

    // 2. Next 1s MUST NOT trigger a 0ms spin loop after false return
    await vi.advanceTimersByTimeAsync(1_000)
    expect(proactiveSpy).toHaveBeenCalledTimes(1)
    expect(innerSpy).toHaveBeenCalledTimes(1)

    // 3. Advancing another 60s fires a second clean wakeup and emits an inner-state notice once idle
    allowEmit = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(proactiveSpy).toHaveBeenCalledTimes(2)
    expect(innerSpy).toHaveBeenCalledTimes(2)
    expect(pushedInner.length).toBeGreaterThanOrEqual(1)

    // 4. Standalone mode (no arbiter) uses the exact same stateful nextWakeupDueAt cleanly without spin
    const standalone = new InnerStateNoticeScheduler({
      now: () => Date.now(),
      pollIntervalMs: 60_000,
      isSilent: () => false,
      allRootsIdle: () => false,
      proactivity: () => 85,
      readCompanionState: () => ({ vitals: { hunger: 0.1, thirst: 0.1, sleepiness: 0.1 }, resting: 'awake' }),
      pushNotice: () => false,
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { standalone.dispose() })
    const standaloneSpy = vi.spyOn(standalone, 'evaluateNow')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(standaloneSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(standaloneSpy).toHaveBeenCalledTimes(1)
  })

  it('does not poison PetCoreDb.schemaEnsuredOnPort when the first transaction on a bare port rolls back', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'bare-port.sqlite')
    const rawDb = new DatabaseSync(dbPath)
    cleanups.push(async () => { rawDb.close() })

    const barePort: AvenloCoreDbPort = {
      dbPath,
      withRead: (fn, fallback) => {
        try { return fn(rawDb, sql => rawDb.prepare(sql)) }
        catch { return fallback }
      },
      withImmediateTx: (fn) => {
        rawDb.exec('BEGIN IMMEDIATE')
        try {
          const value = fn(rawDb, sql => rawDb.prepare(sql))
          rawDb.exec('COMMIT')
          return value
        } catch (error: unknown) {
          rawDb.exec('ROLLBACK')
          throw error
        }
      },
      getSqliteDataVersion: () => 1,
      notifyDomainChanged: () => {},
      subscribeDomainChanged: () => () => {},
      close: () => {},
    }

    const petDb = new PetCoreDb(barePort)
    cleanups.push(async () => { petDb.close() })

    expect(() => petDb.withImmediateTx((_db, prepare: (sql: string) => StatementSync) => {
      prepare('INSERT INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, 1, ?, 100)').run('{}')
      throw new Error('simulated rollback on first tx')
    })).toThrow('simulated rollback on first tx')

    // Confirm DDL was genuinely rolled back by SQLite
    const tableAfterRollback = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pet_state'").get()
    expect(tableAfterRollback).toBeUndefined()

    // Second tx MUST re-run PET_CORE_SCHEMA_SQL and commit cleanly (no `no such table: pet_state`!)
    const committed = petDb.withImmediateTx((_db, prepare: (sql: string) => StatementSync) => {
      prepare('INSERT INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, 1, ?, 200)').run('{"ok":true}')
      const row = prepare('SELECT revision, payload_json FROM pet_state WHERE singleton = 1').get() as {
        revision: number
        payload_json: string
      }
      return { revision: row.revision, payload_json: row.payload_json }
    })
    expect(committed).toEqual({ revision: 1, payload_json: '{"ok":true}' })
  })

  it('blocks deepseek-r1:14b, o3_mini, and providerless deepseek-reasoner with 0 whisper lease burn and re-checks focus on commit', async () => {
    expect(isMandatoryReasoningModel({ modelId: 'deepseek-r1:14b' })).toBe(true)
    expect(isMandatoryReasoningModel({ modelId: 'deepseek-r1:70b' })).toBe(true)
    expect(isMandatoryReasoningModel({ modelId: 'o3_mini' })).toBe(true)
    expect(isMandatoryReasoningModel({ modelId: 'deepseek_r1' })).toBe(true)
    expect(isMandatoryReasoningModel({ modelId: 'deepseek-chat' })).toBe(false)
    expect(isMandatoryReasoningModel({ modelId: 'gpt-4o-mini' })).toBe(false)

    // Providerless model MUST still be blocked by checkPetBackgroundLlmPermit
    const providerlessPermit = await checkPetBackgroundLlmPermit({
      agent: { options: { model: 'deepseek-reasoner' } } as never,
      kind: 'pet-whisper',
    })
    expect(providerlessPermit.allowed).toBe(false)
    expect(providerlessPermit.reason).toBe('reasoning_model_blocked')

    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })

    const now = new Date('2026-11-12T10:00:00+08:00').getTime()
    const arbiter = new AttentionArbiter({
      now: () => now,
      isSilent: () => false,
      hasActiveCall: () => false,
      readProactivity: () => 85,
    })
    cleanups.push(async () => { arbiter.dispose() })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new CountingAdapter('非推理自动碎碎念～')
    ctx.llm.registerAdapter(['w3a-provider'], adapter)
    const arbiterKey: string = 'avenloAttentionArbiter'
    ctx.provide(arbiterKey, arbiter)

    let defaultSelection: { provider?: string; model?: string } = { provider: 'w3a-provider', model: 'deepseek-r1:14b' }
    const defaultModelKey: string = 'agentDefaultModel'
    ctx.provide(defaultModelKey, { currentSelection: () => defaultSelection })
    installMockPetAuxiliaryModel(ctx)

    const loop = await mountAgentLoopTestHarness(ctx)
    const sig = new AbortController().signal
    const manifest = JSON.stringify({ id: 'w3a-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, sig)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', sig)
    await store.configure(
      { enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } } },
      store.view().revision,
      sig,
    )
    store.rendererReady(null, store.view().renderer.generation)
    const life = new AbortController()
    cleanups.push(async () => { life.abort() })
    new PetUiRemote(ctx, store, life.signal, todos)
    const owner = ownerRemoteFor(ctx)

    // 1. Denied reasoning models (`deepseek-r1:14b`, `o3_mini`, providerless `deepseek-reasoner`) burn ZERO leases!
    const rootR1 = SessionId('w3a-r1-14b-root')
    await loop.create(rootR1, { provider: 'w3a-provider', model: 'deepseek-r1:14b' })
    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootR1, 'auto-r1-14b', sig)).rejects.toThrow(/blocked/iu)

    const rootO3 = SessionId('w3a-o3-mini-root')
    defaultSelection = { provider: 'w3a-provider', model: 'o3_mini' }
    await loop.create(rootO3, { provider: 'w3a-provider', model: 'o3_mini' })
    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootO3, 'auto-o3-mini', sig)).rejects.toThrow(/blocked/iu)

    const rootProviderless = SessionId('w3a-providerless-root')
    defaultSelection = { model: 'deepseek-reasoner' }
    const providerlessAgent = await loop.create(rootProviderless, { provider: 'w3a-provider', model: 'deepseek-chat' })
    Object.defineProperty(providerlessAgent, 'options', { value: { model: 'deepseek-reasoner' }, configurable: true })
    await expect(
      owner.requestAutomaticWhisper('avenlo-pet', rootProviderless, 'auto-providerless-reasoner', sig),
    ).rejects.toThrow(/blocked/iu)

    const db = openPetCoreDb(dbPath)
    const leaseCount = db.withRead(
      tx => (tx.prepare("SELECT COUNT(*) AS c FROM pet_leases WHERE lease_key = 'automatic-whisper'").get() as { c: number }).c,
      -1,
    )
    expect(leaseCount).toBe(0)

    // 2. Switching to non-reasoning `deepseek-chat` immediately acquires the unburned lease,
    //    AND entering `L0_CODING_FLOW` before commit blocks publishing via `automaticAllowed()`!
    const rootChat = SessionId('w3a-chat-focus-root')
    defaultSelection = { provider: 'w3a-provider', model: 'deepseek-chat' }
    await loop.create(rootChat, { provider: 'w3a-provider', model: 'deepseek-chat' })
    const deferred = Promise.withResolvers<string>()
    const genSpy = vi.fn(() => deferred.promise)
    adapter.onStream = () => genSpy()
    const commitSpy = vi.spyOn(store, 'commitAutomaticWhisper')

    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootChat, 'auto-chat-focus', sig)).resolves.toEqual({
      queued: true,
      requestId: 'auto-chat-focus',
    })
    await vi.waitFor(() => { expect(genSpy).toHaveBeenCalledOnce() })
    arbiter.updateFocusSignal({ desktopCategory: 'coding', desktopPaused: false, continuousMinutes: 15, nowMs: now })
    expect(arbiter.getFocusLevel(now)).toBe('L0_CODING_FLOW')
    deferred.resolve('进入心流后不该发出的碎碎念')
    await vi.waitFor(() => { expect(commitSpy).toHaveBeenCalledOnce() })
    await expect(commitSpy.mock.results[0]?.value).resolves.toBe(false)
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  })

  it('blocks late TodoStore.create when a cancelled prospective tombstone or commitment exists (canonical normalizeCommitmentKey)', async () => {
    expect(normalizeCommitmentKey('  Review PR #42!  ')).toBe('reviewpr42')
    expect(normalizeCommitmentKey('下午三点，交周报！')).toBe('下午三点交周报')

    const dir = await makeTempDir()
    const coreDbPath = join(dir, 'avenlo-core.sqlite')
    let clock = 5_000
    const todos = new TodoStore(coreDbPath, () => clock)
    cleanups.push(async () => { todos.dispose() })

    // Seed table and write a cancelled `prospective` tombstone + cancelled `prospective` commitment row
    const db = openPetCoreDb(coreDbPath)
    db.withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO commitment_tombstones (
           id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
         ) VALUES ('ct-prosp-1', 'prosp-1', 'prospective', ?, '下午三点，交周报！', 5000, 'cancelled', 'memory-prospective')`,
      ).run(normalizeCommitmentKey('下午三点，交周报！'))
      prepare(
        `INSERT INTO commitments (
           id, kind, status, text, normalized_key, source, session_id, workspace_id,
           due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
         ) VALUES ('prosp-2', 'prospective', 'cancelled', 'Review PR #42!', ?, 'memory-prospective', NULL, NULL, NULL, NULL, NULL, 4000, 6000, 6000, 3900, '{}')`,
      ).run(normalizeCommitmentKey('Review PR #42!'))
    })

    // Late extraction referencing utterance before cancellation MUST be blocked (0% zombies)
    clock = 6_500
    expect(await todos.create({ text: '下午三点 交周报', dueAt: 90_000, utteranceStartedAt: 4_500 })).toBeNull()
    expect(await todos.create({ text: 'review pr 42', dueAt: 95_000, utteranceStartedAt: 5_500 })).toBeNull()
    expect(await todos.list()).toHaveLength(0)

    // Fresh utterance AFTER cancellation succeeds
    clock = 7_000
    const fresh = await todos.create({ text: '下午三点 交周报', dueAt: 99_000, utteranceStartedAt: 6_800 })
    expect(fresh).not.toBeNull()
    expect(fresh?.text).toBe('下午三点 交周报')
  })

  it('late-binds standalone PetCoreDb to host avenloCoreDb and migrates domain listeners cleanly', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const petDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { petDb.close() })
    expect(petDb.isSharedPort()).toBe(false)

    const seen: string[] = []
    const unsub = petDb.subscribeDomainChanged((event) => { seen.push(event.domain) })
    petDb.notifyDomainChanged('pet')
    expect(seen).toEqual(['pet'])

    const { openCoreDb } = await import('../../memory/src/core-db.ts')
    const hostDb = openCoreDb(dbPath)
    cleanups.push(async () => { hostDb.close() })

    expect(petDb.attachExternalPort(hostDb)).toBe(true)
    expect(petDb.isSharedPort()).toBe(true)
    expect(petDb.attachExternalPort(hostDb)).toBe(true)
    hostDb.notifyDomainChanged('memory')
    expect(seen).toEqual(['pet', 'memory'])

    petDb.detachExternalPort(hostDb)
    expect(petDb.isSharedPort()).toBe(false)
    petDb.notifyDomainChanged('companion')
    expect(seen).toEqual(['pet', 'memory', 'companion'])
    unsub()
    petDb.notifyDomainChanged('pet')
    expect(seen).toEqual(['pet', 'memory', 'companion'])

    expect(petDb.attachExternalPort(hostDb)).toBe(true)
    petDb.close()
    expect(petDb.isClosed()).toBe(true)
    expect(hostDb.isClosed()).toBe(false)
    // Detaching after close() must NOT resurrect the client or register new listeners on hostDb
    petDb.detachExternalPort(hostDb)
    expect(() => petDb.withImmediateTx(() => 1)).toThrow(/closed/iu)
    const afterCloseSeen: string[] = []
    petDb.subscribeDomainChanged((event) => { afterCloseSeen.push(event.domain) })
    hostDb.notifyDomainChanged('memory')
    expect(afterCloseSeen).toEqual([])
  })

  it('P0 BackgroundLlmPermit: 10 consecutive fallback proactives & 10 fallback whispers consume exactly 1 permit each, and failed/aborted calls release back to 0 used', async () => {
    class FallbackOnlyAdapter extends LlmAdapter {
      readonly requests: GenerateOptions[] = []
      mode: 'ok' | 'error' | 'empty' = 'ok'
      reply = '轻声陪你写代码呀～'
      onStream: ((request: GenerateOptions) => Promise<string | null> | string | null) | undefined
      override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        this.requests.push(request)
        if (this.onStream !== undefined) {
          const custom = await this.onStream(request)
          if (custom === null) {
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: custom }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: custom } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (this.mode === 'error') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'provider_error', message: 'simulated failure' } } }
          return
        }
        if (this.mode === 'empty') {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: this.reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    // --- Part A: 10 consecutive fallback ProactiveEngine.triggerTierB calls + failed/aborted release ---
    let now = new Date(2026, 10, 15, 8, 0, 0).getTime()
    const proactiveArbiter = new AttentionArbiter({
      now: () => now,
      maxDailyNotices: 20,
      minGapMs: 0,
      categoryCooldownMs: 0,
      maxDailyBackgroundCalls: 10,
      maxDailyBackgroundTokens: 100_000,
      readProactivity: () => 95,
    })
    cleanups.push(async () => { proactiveArbiter.dispose() })
    const pAcquireSpy = vi.spyOn(proactiveArbiter, 'acquireBackgroundLlmPermit')
    const pUsageSpy = vi.spyOn(proactiveArbiter, 'recordBackgroundLlmUsage')
    const pReleaseSpy = vi.spyOn(proactiveArbiter, 'releaseBackgroundLlmPermit')

    const ctxP = new Context()
    cleanups.push(() => ctxP.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxP, { systemPrompt: { includeHarnessIdentity: false } })
    const pAdapter = new FallbackOnlyAdapter()
    ctxP.llm.registerAdapter(['w4-provider'], pAdapter)
    ctxP.provide('avenloAttentionArbiter' as string, proactiveArbiter)
    ctxP.provide('agentDefaultModel' as string, {
      currentSelection: () => ({ provider: 'w4-provider', model: 'deepseek-chat' }),
    })
    installMockPetAuxiliaryModel(ctxP)
    const unavailableAgent = {
      status: 'idle' as const,
      session: { id: SessionId('w4-proactive-root') },
      options: { provider: 'w4-provider', model: 'deepseek-chat' },
    } as never

    const pushedProactive: string[] = []
    const engine = new ProactiveEngine({
      ctx: ctxP,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => proactiveArbiter,
      readProfile: () => makeProfile({
        proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 20, dailyMaxTokens: 100_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => unavailableAgent,
      isSilent: () => false,
      pushNotice: (_s, text) => { pushedProactive.push(text); return true },
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { engine.dispose() })

    // 1. Failed fallback Tier B releases reservation back to 0 used!
    pAdapter.mode = 'error'
    expect(await engine.evaluateTick()).toBe(false)
    expect(pAcquireSpy).toHaveBeenCalledTimes(1)
    expect(pReleaseSpy).toHaveBeenCalledTimes(1)
    expect(pUsageSpy).not.toHaveBeenCalled()
    expect(proactiveArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 0, usedTokens: 0 })

    // 2. Aborted Tier B mid-flight releases reservation back to 0 used!
    pAdapter.mode = 'ok'
    now += 30 * 60_000
    const abortRef: { engine?: ProactiveEngine } = {}
    pAdapter.onStream = (req) => {
      abortRef.engine?.onDesktopPulse({
        enabled: true,
        paused: true,
        category: 'meeting',
        idleMs: 0,
        continuousCategoryMs: 0,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: now,
      })
      return req.signal?.aborted ? null : '迟到响应'
    }
    const abortingAgent = {
      status: 'idle' as const,
      session: { id: SessionId('w4-proactive-root') },
      options: { provider: 'w4-provider', model: 'deepseek-chat' },
    } as never
    const abortEngine = new ProactiveEngine({
      ctx: ctxP,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => proactiveArbiter,
      readProfile: () => makeProfile({
        proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 20, dailyMaxTokens: 100_000 },
      }),
      allRootsIdle: () => true,
      resolveRootAgent: () => abortingAgent,
      isSilent: () => false,
      pushNotice: () => true,
      clearNotices: vi.fn(),
    })
    abortRef.engine = abortEngine
    cleanups.push(async () => { abortEngine.dispose() })
    expect(await abortEngine.evaluateTick()).toBe(false)
    pAdapter.onStream = undefined
    expect(pReleaseSpy).toHaveBeenCalledTimes(2)
    expect(proactiveArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 0, usedTokens: 0 })
    pAcquireSpy.mockClear()
    pUsageSpy.mockClear()
    pReleaseSpy.mockClear()

    // 3. 10 consecutive fallback Tier B proactives on the SAME day consume EXACTLY 1 permit each (not 2-3!)
    for (let i = 0; i < 10; i += 1) {
      now += 35 * 60_000
      pAdapter.reply = `第${String(i + 1)}次轻声陪伴呀～`
      expect(await engine.evaluateTick()).toBe(true)
      now += 1_000
      engine.recordUserActivity()
    }
    expect(pushedProactive).toHaveLength(10)
    expect(pAcquireSpy).toHaveBeenCalledTimes(10)
    expect(pUsageSpy).toHaveBeenCalledTimes(10)
    expect(pReleaseSpy).not.toHaveBeenCalled()
    expect(proactiveArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 10, maxCalls: 10 })
    // 11th call is cleanly blocked from invoking Tier B LLM by the exact 10/10 daily call budget (0 new LLM requests!)
    const llmRequestsBefore11th = pAdapter.requests.length
    now += 35 * 60_000
    await engine.evaluateTick()
    expect(pAdapter.requests.length).toBe(llmRequestsBefore11th)
    expect(pUsageSpy).toHaveBeenCalledTimes(10)
    expect(proactiveArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 10, maxCalls: 10 })

    // --- Part B: 10 consecutive fallback PetUiRemote.requestAutomaticWhisper calls + failed/aborted release ---
    vi.useFakeTimers()
    const whisperBase = new Date(2026, 10, 16, 10, 0, 0).getTime()
    vi.setSystemTime(whisperBase)
    const whisperArbiter = new AttentionArbiter({
      now: () => Date.now(),
      maxDailyBackgroundCalls: 10,
      maxDailyBackgroundTokens: 100_000,
      readProactivity: () => 95,
    })
    cleanups.push(async () => { whisperArbiter.dispose() })
    const wAcquireSpy = vi.spyOn(whisperArbiter, 'acquireBackgroundLlmPermit')
    const wUsageSpy = vi.spyOn(whisperArbiter, 'recordBackgroundLlmUsage')
    const wReleaseSpy = vi.spyOn(whisperArbiter, 'releaseBackgroundLlmPermit')

    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })
    const ctxW = new Context()
    cleanups.push(() => ctxW.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxW, { systemPrompt: { includeHarnessIdentity: false } })
    const wAdapter = new FallbackOnlyAdapter()
    ctxW.llm.registerAdapter(['w4-provider'], wAdapter)
    ctxW.provide('avenloAttentionArbiter' as string, whisperArbiter)
    ctxW.provide('agentDefaultModel' as string, {
      currentSelection: () => ({ provider: 'w4-provider', model: 'deepseek-chat' }),
    })
    installMockPetAuxiliaryModel(ctxW)
    const loop = await mountAgentLoopTestHarness(ctxW)
    const sig = new AbortController().signal
    const manifest = JSON.stringify({ id: 'w4-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, sig)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', sig)
    await store.configure(
      { enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 2, maxMinutes: 3 } } },
      store.view().revision,
      sig,
    )
    store.rendererReady(null, store.view().renderer.generation)
    const life = new AbortController()
    cleanups.push(async () => { life.abort() })
    new PetUiRemote(ctxW, store, life.signal, todos)
    const owner = ownerRemoteFor(ctxW)
    const rootSid = SessionId('w4-whisper-root')
    await loop.create(rootSid, { provider: 'w4-provider', model: 'deepseek-chat' })

    // 1. Failed fallback whisper (provider error) releases reservation back to 0 used!
    wAdapter.mode = 'error'
    await owner.requestAutomaticWhisper('avenlo-pet', rootSid, 'auto-fail-1', sig)
    await vi.waitFor(() => { expect(wReleaseSpy).toHaveBeenCalledTimes(1) })
    expect(wAcquireSpy).toHaveBeenCalledTimes(1)
    expect(wUsageSpy).not.toHaveBeenCalled()
    expect(whisperArbiter.getBackgroundLlmBudget(Date.now())).toMatchObject({ usedCalls: 0, usedTokens: 0 })

    // 2. Lease-unavailable automatic whisper releases reservation back to 0 used!
    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootSid, 'auto-lease-busy', sig)).rejects.toThrow(/unavailable/iu)
    expect(wReleaseSpy).toHaveBeenCalledTimes(2)
    expect(whisperArbiter.getBackgroundLlmBudget(Date.now())).toMatchObject({ usedCalls: 0, usedTokens: 0 })

    wAcquireSpy.mockClear()
    wUsageSpy.mockClear()
    wReleaseSpy.mockClear()
    wAdapter.mode = 'ok'

    // 3. 10 consecutive fallback automatic whispers consume EXACTLY 1 permit each (NOT 3-4!)
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(4 * 60_000)
      wAdapter.reply = `第${String(i + 1)}句自动碎碎念～`
      await owner.requestAutomaticWhisper('avenlo-pet', rootSid, `auto-ok-${String(i + 1)}`, sig)
      await vi.waitFor(() => { expect(wUsageSpy).toHaveBeenCalledTimes(i + 1) })
    }
    expect(wAcquireSpy).toHaveBeenCalledTimes(10)
    expect(wUsageSpy).toHaveBeenCalledTimes(10)
    expect(wReleaseSpy).not.toHaveBeenCalled()
    expect(whisperArbiter.getBackgroundLlmBudget(Date.now())).toMatchObject({ usedCalls: 10, maxCalls: 10 })

    // 11th call is cleanly blocked by the exact 10/10 daily budget
    vi.advanceTimersByTime(4 * 60_000)
    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootSid, 'auto-blocked-11', sig)).rejects.toThrow(/blocked/iu)
  })

  it('TodoStore never mutates in-memory cachedUpcoming() before SQLite COMMIT succeeds', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const petDb = openPetCoreDb(dbPath)
    cleanups.push(async () => { petDb.close() })
    let now = 5_000
    const todos = new TodoStore(petDb, () => now)
    cleanups.push(async () => { todos.dispose() })

    const seeded = await todos.create({ text: '原始待办事项', dueAt: 10_000 })
    const beforeCached = todos.cachedUpcoming(10)
    expect(beforeCached.map(item => item.text)).toEqual(['原始待办事项'])

    const origWithTx = petDb.withImmediateTx.bind(petDb)
    vi.spyOn(petDb, 'withImmediateTx').mockImplementation(fn =>
      origWithTx((rawDb, prepare) => {
        fn(rawDb, prepare)
        throw new Error('SQLITE_FULL: simulated TodoStore COMMIT failure')
      }))

    now = 6_000
    const commitErrRe = /simulated TodoStore COMMIT failure/iu
    await expect(todos.create({ text: '不该出现在缓存的新待办', dueAt: 8_000 })).rejects.toThrow(commitErrRe)
    await expect(todos.update(seeded.id, { text: '不该被篡改的标题' }, seeded.updatedAt)).rejects.toThrow(commitErrRe)
    await expect(todos.remove(seeded.id, seeded.updatedAt)).rejects.toThrow(commitErrRe)
    await expect(todos.markReminded(seeded.id, seeded.updatedAt, null, 6_000, undefined, 20_000)).rejects.toThrow(commitErrRe)

    vi.restoreAllMocks()
    expect(todos.cachedUpcoming(10)).toEqual(beforeCached)
    const fromDb = await todos.list()
    expect(fromDb).toHaveLength(1)
    expect(fromDb[0]?.text).toBe('原始待办事项')
    expect(fromDb[0]?.lastRemindedAt).toBeNull()
  })

  it('AR2 P1 BackgroundLlmPermit: bills completed LLM generation (usedCalls === 1, releaseCalls === 0) even when preempted or cancelled before display', async () => {
    // 1. ProactiveEngine.triggerTierB: tryGenerateEphemeral flips agent.status = 'running' and returns text -> MUST bill!
    const now = new Date(2026, 10, 18, 9, 0, 0).getTime()
    const arbiter = new AttentionArbiter({
      now: () => now,
      maxDailyNotices: 10,
      minGapMs: 0,
      categoryCooldownMs: 0,
      maxDailyBackgroundCalls: 5,
      maxDailyBackgroundTokens: 50_000,
      readProactivity: () => 95,
    })
    cleanups.push(async () => { arbiter.dispose() })
    const usageSpy = vi.spyOn(arbiter, 'recordBackgroundLlmUsage')
    const releaseSpy = vi.spyOn(arbiter, 'releaseBackgroundLlmPermit')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const ar2Adapter = new CountingAdapter()
    ctx.llm.registerAdapter(['ar2-provider'], ar2Adapter)
    ctx.provide('avenloAttentionArbiter' as string, arbiter)
    ctx.provide('agentDefaultModel' as string, {
      currentSelection: () => ({ provider: 'ar2-provider', model: 'deepseek-chat' }),
    })
    installMockPetAuxiliaryModel(ctx)

    const mutableAgent = {
      status: 'idle' as 'idle' | 'running',
      session: { id: SessionId('ar2-preempted-root') },
      options: { provider: 'ar2-provider', model: 'deepseek-chat' },
    }
    ar2Adapter.onStream = () => '写累了记得起身活动一下呀～'
    ar2Adapter.afterFinish = () => {
      mutableAgent.status = 'running'
    }
    const pushed: string[] = []
    const engine = new ProactiveEngine({
      ctx,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      attentionGate: () => arbiter,
      readProfile: () => makeProfile({
        proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 10, dailyMaxTokens: 50_000 },
      }),
      allRootsIdle: () => mutableAgent.status === 'idle',
      resolveRootAgent: () => mutableAgent as never,
      isSilent: () => false,
      pushNotice: (_s, text) => { pushed.push(text); return true },
      clearNotices: vi.fn(),
    })
    cleanups.push(async () => { engine.dispose() })

    expect(await engine.evaluateTick()).toBe(false)
    expect(pushed).toEqual([])
    expect(usageSpy).toHaveBeenCalledTimes(1)
    expect(releaseSpy).toHaveBeenCalledTimes(0)
    expect(arbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 1 })
    expect(arbiter.getBackgroundLlmBudget(now).usedTokens).toBeGreaterThan(0)

    // 2. PetUiRemote.requestAutomaticWhisper: cancelled mid-flight right as LLM returns text -> MUST bill!
    const wArbiter = new AttentionArbiter({
      now: () => now,
      maxDailyBackgroundCalls: 5,
      maxDailyBackgroundTokens: 50_000,
      readProactivity: () => 95,
    })
    cleanups.push(async () => { wArbiter.dispose() })
    const wUsageSpy = vi.spyOn(wArbiter, 'recordBackgroundLlmUsage')
    const wReleaseSpy = vi.spyOn(wArbiter, 'releaseBackgroundLlmPermit')

    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await PetStore.open(dbPath)
    cleanups.push(() => store.close())
    const todos = new TodoStore(dbPath)
    cleanups.push(async () => { todos.dispose() })
    const ctxW = new Context()
    cleanups.push(() => ctxW.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxW, { systemPrompt: { includeHarnessIdentity: false } })
    const ar2WhisperAdapter = new CountingAdapter()
    ctxW.llm.registerAdapter(['ar2-provider'], ar2WhisperAdapter)
    ctxW.provide('avenloAttentionArbiter' as string, wArbiter)
    ctxW.provide('agentDefaultModel' as string, {
      currentSelection: () => ({ provider: 'ar2-provider', model: 'deepseek-chat' }),
    })
    installMockPetAuxiliaryModel(ctxW)
    const loop = await mountAgentLoopTestHarness(ctxW)
    const sig = new AbortController().signal
    const manifest = JSON.stringify({ id: 'ar2-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, sig)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', sig)
    await store.configure(
      { enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 2, maxMinutes: 3 } } },
      store.view().revision,
      sig,
    )
    store.rendererReady(null, store.view().renderer.generation)
    const life = new AbortController()
    cleanups.push(async () => { life.abort() })
    new PetUiRemote(ctxW, store, life.signal, todos)
    const owner = ownerRemoteFor(ctxW)
    const rootSid = SessionId('ar2-whisper-preempted')
    await loop.create(rootSid, { provider: 'ar2-provider', model: 'deepseek-chat' })
    ar2WhisperAdapter.onStream = () => '被取消但已实际生成的碎碎念～'
    ar2WhisperAdapter.afterFinish = () => {
      owner.cancelWhisper('avenlo-pet', 'auto-preempted-1', sig)
    }

    await owner.requestAutomaticWhisper('avenlo-pet', rootSid, 'auto-preempted-1', sig)
    await vi.waitFor(() => { expect(wUsageSpy).toHaveBeenCalledTimes(1) })
    expect(wReleaseSpy).toHaveBeenCalledTimes(0)
    expect(wArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 1 })
    expect(wArbiter.getBackgroundLlmBudget(now).usedTokens).toBeGreaterThan(0)
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  })
})
