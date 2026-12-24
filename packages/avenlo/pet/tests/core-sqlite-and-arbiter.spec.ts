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

class CountingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly replyText = '轻声陪你写代码呀～') { super() }
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.replyText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.replyText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: { provider, id: model, name: model, inputModalities: ['text'], defaultMaxTokens: 4096 },
      stream: req => this.stream(req),
      streamEphemeral: req => this.stream(req),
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
    ctx.llm.registerAdapter(['w3a-provider'], adapter)
    const arbiterKey: string = 'avenloAttentionArbiter'
    ctx.provide(arbiterKey, arbiter)
    const defaultModelKey: string = 'agentDefaultModel'
    ctx.provide(defaultModelKey, {
      currentSelection: () => ({ provider: 'w3a-provider', model: currentModelId }),
    })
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
        tryGenerateEphemeral: tryGenerateSpy,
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
    const whisperAgent = await loop.create(rootSid, { provider: 'w3a-provider', model: 'deepseek-reasoner' })
    const whisperSpy = vi.spyOn(whisperAgent, 'tryGenerateEphemeral')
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
    expect(whisperSpy).not.toHaveBeenCalled()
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
    const chatAgent = await loop.create(rootChat, { provider: 'w3a-provider', model: 'deepseek-chat' })
    const deferred = Promise.withResolvers<{ kind: 'text'; text: string }>()
    const genSpy = vi.spyOn(chatAgent, 'tryGenerateEphemeral').mockReturnValueOnce(deferred.promise)
    const commitSpy = vi.spyOn(store, 'commitAutomaticWhisper')

    await expect(owner.requestAutomaticWhisper('avenlo-pet', rootChat, 'auto-chat-focus', sig)).resolves.toEqual({
      queued: true,
      requestId: 'auto-chat-focus',
    })
    await vi.waitFor(() => { expect(genSpy).toHaveBeenCalledOnce() })
    arbiter.updateFocusSignal({ desktopCategory: 'coding', desktopPaused: false, continuousMinutes: 15, nowMs: now })
    expect(arbiter.getFocusLevel(now)).toBe('L0_CODING_FLOW')
    deferred.resolve({ kind: 'text', text: '进入心流后不该发出的碎碎念' })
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
})
