import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AttentionArbiter,
  createCompanionKvBackgroundBudgetStorage,
  isReasoningModelBlockedForBackground,
} from '../src/attention-arbiter.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { CompanionGenerationBridge, CompanionGenerationFailure } from '../src/generation.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { registerPersonalTodoTool } from '../src/personal-todo-tool.ts'
import { CompanionStore } from '../src/store.ts'
import { UserRhythmStore } from '../src/user-rhythm-store.ts'
import { normalizeCommitmentKey } from '../src/voice-commitment.ts'
import { executeSingleTool } from './fixtures/test-helpers.ts'

const cleanupDirs: string[] = []
const cleanupFns: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  closeAllCompanionCoreDbs()
  for (const dir of cleanupDirs.splice(0)) {
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-comp-l4-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `avenlo-comp-l4-${tag}-`))
  cleanupDirs.push(dir)
  return dir
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) out.push(...await listFilesRecursive(full))
    else out.push(entry.name)
  }
  return out
}

describe('Phase A L4: avenlo-core.sqlite single-source, physical cascade, causal tombstones & AttentionArbiter', () => {
  it('1. persists persona, mood, vitals, body, physiology, life, dayplan, rhythm, and promises in single avenlo-core.sqlite with ZERO legacy .json files', async () => {
    const dir = await makeTempDir('single-sqlite')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const sig = new AbortController().signal
    const sid = SessionId('l4-single-sqlite-session')

    const store = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { store.dispose() })
    await store.attachSession(sid)
    await store.updatePersona({ name: '星澜', description: '单一权威 SQLite 搭子' })
    await store.savePersonaBaseline()
    await store.setMood(sid, { label: '轻快', reason: 'L4 验证', deltas: { warmth: 0.1 } }, sig)
    await store.setVitals(sid, { event: 'ate' }, sig)
    await store.updateBody({ enabled: true, note: '状态良好' }, sig)
    await store.actBody('comfort', '2026-08-12', sig, sid)
    await store.applyLife({ kind: 'diary', date: '2026-08-12', text: '今天全部数据统一写入 avenlo-core.sqlite。', moodLabel: '轻快' }, { human: true }, sig)
    await store.applyLife({ kind: 'promise', text: '晚饭后散步二十分钟', dueAt: Date.UTC(2026, 7, 12, 20, 0) }, { human: true }, sig)
    await store.applyLife({
      kind: 'dayplan',
      date: '2026-08-13',
      title: '清爽日常',
      mood: '安稳',
      items: [
        { start: '00:00', end: '08:00', activity: '睡觉', location: '卧室', detail: '安稳休息', with: '' },
        { start: '08:00', end: '24:00', activity: '学习与散步', location: '书桌', detail: '稳步推进', with: '' },
      ],
    }, { human: true }, sig)

    const rhythm = await UserRhythmStore.open(store.coreDb())
    cleanupFns.push(() => rhythm.dispose())
    expect(rhythm.recordPulseSample({ enabled: true, paused: false, category: 'coding', sampledAt: Date.UTC(2026, 7, 11, 10, 0) })).toBe(true)
    await rhythm.flush()

    const allFiles = await listFilesRecursive(dir)
    expect(allFiles.some(name => name.endsWith('.json'))).toBe(false)
    expect(allFiles).toContain('avenlo-core.sqlite')

    // Reopen fresh instance and verify full durability from SQLite alone
    const reopened = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { reopened.dispose() })
    expect(reopened.persona().name).toBe('星澜')
    expect((await reopened.personaBaseline())?.name).toBe('星澜')
    expect(reopened.snapshot().mood.label).toBe('暖洋洋')
    expect(reopened.lifeOverview('2026-08-12').diary).toHaveLength(1)
    expect(reopened.lifeOverview('2026-08-12').promises.map(p => p.text)).toEqual(['晚饭后散步二十分钟'])
    expect((await reopened.readDayPlan('2026-08-13', sig))?.title).toBe('清爽日常')
  })

  it('2. cascades memories status=deleted/DELETE by clearing orphan evidence, protecting pinned=1 & hierarchy, demoting unpinned orphans, and propagating parent needs_review', async () => {
    const dir = await makeTempDir('cascade')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { store.dispose() })

    // Clear builtin traits so assertions are exact
    await store.clearGrowth()

    // Seed two objective memories in the shared `memories` table
    store.coreDb().withImmediateTx((_db, prepare) => {
      const insertMem = prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, updated_at, payload_json)
         VALUES (?, 'active', 'preference', 'fact', 'global', NULL, ?, ?, '{}')`,
      )
      insertMem.run('mem-1', '用户喜欢清晨喝手冲咖啡', '2026-08-12T08:00:00.000Z')
      insertMem.run('mem-2', '用户偏好简洁直接的沟通节奏', '2026-08-12T08:05:00.000Z')
    })

    const parentTrait = await store.addGrowth({
      text: '晨间沟通结合生活细节与节奏感',
      source: 'memory-derived',
      layer: 'trait',
      weight: 5,
    })
    const pinnedSingle = await store.addGrowth({
      text: '置顶保护：清晨手冲咖啡话题锚点',
      source: 'owner-pinned',
      stream: 'subjective_insight',
      pinned: true,
      weight: 5,
      evidenceMemoryIds: ['mem-1'],
    })
    const singleEvidence = await store.addGrowth({
      text: '聊到咖啡时会顺手聊聊手冲风味',
      source: 'memory-derived',
      stream: 'subjective_insight',
      parentId: parentTrait.id,
      weight: 3,
      evidenceMemoryIds: ['mem-1'],
    })
    const dualEvidence = await store.addGrowth({
      text: '晨间交流保持简短轻快节奏',
      source: 'memory-derived',
      stream: 'subjective_insight',
      weight: 4,
      evidenceMemoryIds: ['mem-1', 'mem-2'],
    })
    const manualTrait = await store.addGrowth({
      text: '用户手写保留的通用沟通偏好',
      source: 'owner-ui',
    })
    expect(singleEvidence.retained).toBe(true)

    // Soft-delete mem-1 in memories -> SQLite trigger clears evidence & marks states WITHOUT deleting persona_insights!
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare("UPDATE memories SET status = 'deleted' WHERE id = ?").run('mem-1')
    })

    // Inspect raw SQLite tables: 0% orphan evidence, 0 deleted persona_insights, pinned=1 protected as needs_review
    const db = new DatabaseSync(dbPath, { readOnly: true })
    cleanupFns.push(() => { db.close() })
    const remainingInsights = db.prepare('SELECT id, pinned, evidence_status, weight FROM persona_insights').all() as {
      id: string
      pinned: number
      evidence_status: string | null
      weight: number
    }[]
    const remainingEvidence = db.prepare('SELECT insight_id, memory_id FROM persona_insight_evidence').all() as { insight_id: string; memory_id: string }[]
    const byId = new Map(remainingInsights.map(r => [r.id, r]))
    expect(remainingInsights.map(r => r.id).sort()).toEqual(
      [parentTrait.id, pinnedSingle.id, singleEvidence.id, dualEvidence.id, manualTrait.id].sort(),
    )
    expect(byId.get(pinnedSingle.id)).toMatchObject({ pinned: 1, evidence_status: 'needs_review', weight: 5 })
    expect(byId.get(singleEvidence.id)).toMatchObject({ pinned: 0, evidence_status: 'demoted', weight: 0.5 })
    expect(byId.get(dualEvidence.id)).toMatchObject({ pinned: 0, evidence_status: 'needs_review' })
    expect(remainingEvidence).toEqual([{ insight_id: dualEvidence.id, memory_id: 'mem-2' }])

    // Store mirror reconciles cleanly: pinned stays visible with needs_review, unpinned orphan demoted & propagates needs_review to parent!
    expect(store.refreshFromCoreDb('memory')).toBe(true)
    const snap1 = store.snapshot()
    expect(snap1.growth.some(g => g.id === pinnedSingle.id)).toBe(true)
    expect(snap1.growth.some(g => g.id === singleEvidence.id)).toBe(false)
    expect(snap1.growth.some(g => g.id === dualEvidence.id)).toBe(true)

    const growth1 = store.persona().growth
    expect(growth1.find(g => g.id === pinnedSingle.id)).toMatchObject({
      pinned: true,
      evidenceStatus: 'needs_review',
      evidenceMemoryIds: ['mem-1'],
      invalidatedEvidenceIds: ['mem-1'],
    })
    expect(growth1.find(g => g.id === singleEvidence.id)).toMatchObject({
      evidenceStatus: 'demoted',
      weight: 0.5,
      evidenceMemoryIds: ['mem-1'],
      invalidatedEvidenceIds: ['mem-1'],
    })
    expect(growth1.find(g => g.id === parentTrait.id)?.evidenceStatus).toBe('needs_review')
    expect(growth1.find(g => g.id === dualEvidence.id)).toMatchObject({
      evidenceStatus: 'needs_review',
      evidenceMemoryIds: ['mem-1', 'mem-2'],
      invalidatedEvidenceIds: ['mem-1'],
    })

    // Persist first partial forget, then hard DELETE mem-2 -> dualEvidence cleanly transitions from needs_review to demoted!
    await store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['mem-1'] })
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare('DELETE FROM memories WHERE id = ?').run('mem-2')
    })
    const afterSecondEvidence = db.prepare('SELECT * FROM persona_insight_evidence').all()
    expect(afterSecondEvidence).toEqual([])
    expect(store.refreshFromCoreDb('memory')).toBe(true)
    expect(store.snapshot().growth.some(g => g.id === dualEvidence.id)).toBe(false)
    expect(store.snapshot().growth.some(g => g.id === pinnedSingle.id)).toBe(true)
    expect(store.persona().growth.find(g => g.id === dualEvidence.id)).toMatchObject({
      evidenceStatus: 'demoted',
      weight: 0.5,
      evidenceMemoryIds: ['mem-1', 'mem-2'],
      invalidatedEvidenceIds: ['mem-1', 'mem-2'],
    })
    expect(store.persona().growth.find(g => g.id === manualTrait.id)?.evidenceStatus).toBeUndefined()
  })

  it('3. blocks late voice-hangup zombie resurrection via unified commitments + commitment_tombstones (0% zombies) and supports direct SQLite personal todo fallback', async () => {
    const dir = await makeTempDir('tombstones')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const sig = new AbortController().signal
    const store = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { store.dispose() })

    const t0 = Date.UTC(2026, 7, 12, 14, 0, 0)
    // User mentions commitment during call at t0; voice records it
    const firstRecorded = await store.recordVoiceCommitment({
      sessionId: 'voice-root-1',
      text: '晚上把周报发给组长',
      callId: 'call-100',
      utteranceStartedAt: t0,
      at: t0 + 5_000,
    }, sig)
    expect(firstRecorded).toBe(true)
    const createdPromise = store.lifeOverview('2026-08-12').promises[0]!
    expect(createdPromise.status).toBe('pending')

    // User removes/completes the promise before a late hangup summary arrives
    await store.applyLife({ kind: 'promise-remove', id: createdPromise.id }, { human: true }, sig)
    expect(store.lifeOverview('2026-08-12').promises).toEqual([])

    // Verify tombstone persisted in commitment_tombstones with resolved_at >= utteranceStartedAt
    const tombstones = store.coreDb().withRead((_db, prepare) => (
      prepare('SELECT commitment_id, kind, resolved_at, reason FROM commitment_tombstones').all() as {
        commitment_id: string
        kind: string
        resolved_at: number
        reason: string
      }[]
    ), [])
    expect(tombstones).toHaveLength(1)
    expect(tombstones[0]).toMatchObject({ commitment_id: createdPromise.id, kind: 'promise', reason: 'removed' })
    expect(tombstones[0]!.resolved_at).toBeGreaterThanOrEqual(t0)

    // Late voice hangup arrives with another callId & varied phrasing, but utteranceStartedAt <= resolved_at -> 0% zombie!
    const zombieAttempt = await store.recordVoiceCommitment({
      sessionId: 'voice-root-1',
      text: '别忘了晚上把周报发给组长',
      callId: 'call-late-summary-101',
      utteranceStartedAt: t0,
      at: tombstones[0]!.resolved_at + 12_000,
    }, sig)
    expect(zombieAttempt).toBe(false)
    expect(store.lifeOverview('2026-08-12').promises).toEqual([])

    // Direct SQLite personal todo fallback (when pet is unmounted) writes to unified commitments & commitment_tombstones
    const ctx = new Context()
    cleanupFns.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('todo-fallback-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    cleanupFns.push(() => { lifetime.abort() })
    registerPersonalTodoTool(agent.ctx, agent, lifetime.signal, store.coreDb())
    const todoTool = agent.ctx.tools.get('avenlo_companion_todo', agent)
    expect(todoTool).toBeDefined()
    const addedExec = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'add', text: '买牛奶' },
      agent,
      callId: ToolCallId('c1'),
      signal: sig,
    })
    expect(addedExec.isError).toBe(false)
    const added = JSON.parse((addedExec.value as { result: string }).result) as {
      id: string
      text: string
      updatedAt: number
      done: boolean
    }
    expect(added).toMatchObject({ text: '买牛奶', done: false })

    const updatedExec = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'update', id: added.id, done: true, expected_updated_at: added.updatedAt },
      agent,
      callId: ToolCallId('c2'),
      signal: sig,
    })
    expect(updatedExec.isError).toBe(false)
    const updated = JSON.parse((updatedExec.value as { result: string }).result) as { id: string; done: boolean; updatedAt: number }
    expect(updated.done).toBe(true)

    const todoRows = store.coreDb().withRead((_db, prepare) => (
      prepare("SELECT id, kind, status, text FROM commitments WHERE kind = 'todo'").all()
    ), [])
    expect(todoRows).toEqual([{ id: added.id, kind: 'todo', status: 'done', text: '买牛奶' }])
  })

  it('4. AttentionArbiter enforces L0_CODING_FLOW 100% silence, reasoning model hard lock, daily budget caps, and coalesced event-driven wakeup (0 blind 5m polling)', async () => {
    vi.useFakeTimers()
    const baseTime = new Date(2026, 7, 12, 10, 0, 0).getTime()
    vi.setSystemTime(baseTime)

    let nowMs = baseTime
    const arbiter = new AttentionArbiter({
      now: () => nowMs,
      maxDailyBackgroundTokens: 3_000,
      maxDailyBackgroundCalls: 2,
      readProactivity: () => 80,
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // A. L0_CODING_FLOW = 100% silence for ambient & background LLM & wakeup timer
    expect(arbiter.updateFocusSignal({ desktopCategory: 'coding', desktopPaused: false, nowMs })).toBe('L0_CODING_FLOW')
    expect(arbiter.canEmitAmbient('stretch', nowMs)).toBe(false)
    expect(arbiter.evaluateAmbientGate('stretch', nowMs)).toMatchObject({ allowed: false, reason: 'l0_coding_flow', focusLevel: 'L0_CODING_FLOW' })
    expect(arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', nowMs })).toMatchObject({
      allowed: false,
      reason: 'l0_coding_flow',
    })

    // Register a wakeup task due in 60s -> MUST NOT arm timer while in L0_CODING_FLOW
    let wakeupHits = 0
    let targetDueAt: number | null = nowMs + 60_000
    arbiter.registerWakeupTask('test-task', () => targetDueAt, () => {
      wakeupHits += 1
      targetDueAt = null
    })
    expect(arbiter.hasArmedWakeupTimer()).toBe(false)

    // Exit coding flow -> L2_IDLE_TRANSITION arms ONE coalesced timer for the exact deadline
    expect(arbiter.updateFocusSignal({ desktopCategory: 'browser', nowMs })).toBe('L2_IDLE_TRANSITION')
    expect(arbiter.hasArmedWakeupTimer()).toBe(true)
    expect(arbiter.nextWakeupAt()).toBe(baseTime + 60_000)

    nowMs = baseTime + 60_000
    await vi.advanceTimersByTimeAsync(60_000)
    expect(wakeupHits).toBe(1)
    expect(arbiter.hasArmedWakeupTimer()).toBe(false)

    // B. Hard lock allowReasoningModels: false
    expect(isReasoningModelBlockedForBackground({ modelId: 'deepseek-reasoner' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'o3-mini' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'o1-preview' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'qwq-32b' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'gemini-2.5-flash-thinking' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'custom-model', hasReasoningCapability: true, reasoningEfforts: ['low', 'high'] })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'deepseek-chat', hasReasoningCapability: false })).toBe(false)
    expect(isReasoningModelBlockedForBackground({ modelId: 'claude-sonnet-4', hasReasoningCapability: true, reasoningEfforts: ['off', 'medium'] })).toBe(false)
    expect(isReasoningModelBlockedForBackground({ modelId: 'gpt-5', hasReasoningCapability: true, reasoningEfforts: ['none', 'low'] })).toBe(false)

    expect(arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-reasoner', nowMs })).toMatchObject({
      allowed: false,
      reason: 'reasoning_model_blocked',
    })

    // C. Daily token & call budget caps
    const firstPermit = arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 1_500, nowMs })
    expect(firstPermit.allowed).toBe(true)
    arbiter.recordBackgroundLlmUsage(1_500, nowMs, firstPermit.reservationId)
    expect(arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 2_000, nowMs })).toMatchObject({
      allowed: false,
      reason: 'daily_token_budget_exceeded',
    })
    const secondPermit = arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 1_000, nowMs })
    expect(secondPermit.allowed).toBe(true)
    arbiter.recordBackgroundLlmUsage(1_000, nowMs, secondPermit.reservationId)
    expect(arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 100, nowMs })).toMatchObject({
      allowed: false,
      reason: 'daily_call_budget_exceeded',
    })

    // D. CompanionLifeScheduler registers event-driven wakeup with AttentionArbiter (ZERO setInterval!)
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const dir = await makeTempDir('scheduler-wakeup')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanupFns.push(() => { store.dispose() })
    const ctx = new Context()
    cleanupFns.push(() => ctx.fiber.dispose())
    const lifetime = new AbortController()
    cleanupFns.push(() => { lifetime.abort() })
    const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal, undefined, { arbiter })
    cleanupFns.push(async () => { await scheduler.dispose(); generation.dispose() })
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(scheduler.computeNextWakeupAt(nowMs)).not.toBeNull()
  })

  it('5. prevents 0ms wakeup spin in AttentionArbiter & CompanionLifeScheduler when diaryHour passed with missing model or exhausted daily budget', async () => {
    vi.useFakeTimers()
    const baseTime = new Date(2026, 7, 12, 22, 30, 0).getTime()
    vi.setSystemTime(baseTime)

    const nowMs = baseTime
    const arbiter = new AttentionArbiter({ now: () => nowMs, readProactivity: () => 80 })
    cleanupFns.push(() => { arbiter.dispose() })

    // A. AttentionArbiter enforces >= 1000ms rearm floor even when a buggy task keeps returning due <= nowMs
    let spinHits = 0
    const offSpin = arbiter.registerWakeupTask('always-due', () => nowMs - 10, () => {
      spinHits += 1
    })
    cleanupFns.push(() => { offSpin() })
    await vi.advanceTimersByTimeAsync(10)
    expect(spinHits).toBe(1)
    expect(arbiter.nextWakeupAt()).toBeGreaterThanOrEqual(baseTime + 1_000)
    await vi.advanceTimersByTimeAsync(500)
    expect(spinHits).toBe(1)
    offSpin()

    // B. CompanionLifeScheduler sets explicit cooldown on missing default model & next local midnight on DAILY_BUDGET_EXCEEDED
    const dir = await makeTempDir('no-spin')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanupFns.push(() => { store.dispose() })
    const sig = new AbortController().signal
    await store.applyLife(
      { kind: 'settings', settings: { diaryEnabled: true, diaryHour: 21, dayplanEnabled: false, reviewEnabled: false, scheduleEnabled: false } },
      { human: true },
      sig,
    )
    const ctx = new Context()
    cleanupFns.push(() => ctx.fiber.dispose())
    const lifetime = new AbortController()
    cleanupFns.push(() => { lifetime.abort() })
    const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal, undefined, { arbiter })
    cleanupFns.push(async () => { await scheduler.dispose(); generation.dispose() })

    // Missing model -> explicit >= 60s cooldown instead of safeNow spin
    await scheduler.runSilentBackgroundCheck(baseTime)
    const nextAfterMissingModel = scheduler.computeNextWakeupAt(baseTime)
    expect(nextAfterMissingModel).not.toBeNull()
    expect(nextAfterMissingModel!).toBeGreaterThanOrEqual(baseTime + 60_000)

    // DAILY_BUDGET_EXCEEDED -> explicit cooldown until next local midnight
    await scheduler.sync()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    class StubDiaryAdapter extends LlmAdapter {
      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: '{"text":"stub","moodLabel":"平静"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const offAdapter = ctx.llm.registerAdapter(['mock'], new StubDiaryAdapter())
    cleanupFns.push(() => { offAdapter() })
    ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock' }) })
    vi.spyOn(generation, 'generateSilently').mockRejectedValue(
      new CompanionGenerationFailure('daily cap reached', 'DAILY_BUDGET_EXCEEDED'),
    )
    await scheduler.runSilentBackgroundCheck(baseTime)
    const expectedMidnight = new Date(2026, 7, 13, 0, 0, 0, 0).getTime()
    expect(scheduler.computeNextWakeupAt(baseTime)).toBeGreaterThanOrEqual(expectedMidnight)
  })

  it('6. blocks late voice promise via cancelled prospective tombstone, rejects out-of-range todo dueAt, and clears last_reminded_at on reschedule/reopen', async () => {
    const dir = await makeTempDir('prospective-and-todo')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const sig = new AbortController().signal
    const store = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { store.dispose() })

    // A. Cancelled 'prospective' tombstone blocks late recordVoiceCommitment resurrection
    const t0 = Date.UTC(2026, 7, 12, 16, 0, 0)
    const text = '明天早上给客户发报价单'
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO commitment_tombstones (
           id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
         ) VALUES (?, ?, 'prospective', ?, ?, ?, 'cancelled', 'memory-prospective')`,
      ).run('ct-prosp-1', 'prosp-1', normalizeCommitmentKey(text), text, t0 + 3_000)
    })
    const zombieProspective = await store.recordVoiceCommitment({
      sessionId: 'voice-root-2',
      text: '别忘了明天早上给客户发报价单！',
      callId: 'call-prosp-late',
      utteranceStartedAt: t0,
      at: t0 + 10_000,
    }, sig)
    expect(zombieProspective).toBe(false)
    expect(store.lifeOverview('2026-08-12').promises).toEqual([])

    // B. Personal todo SQLite fallback rejects out-of-range dueAt (9e15) and clears last_reminded_at on reschedule & reopen
    const ctx = new Context()
    cleanupFns.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('todo-validate-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    cleanupFns.push(() => { lifetime.abort() })
    registerPersonalTodoTool(agent.ctx, agent, lifetime.signal, store.coreDb())

    const badAdd = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'add', text: '非法时间待办', due_at: 9e15 },
      agent,
      callId: ToolCallId('bad-due-1'),
      signal: sig,
    })
    expect(badAdd.isError).toBe(true)

    const validDue = Date.UTC(2026, 7, 15, 9, 0, 0)
    const okAdd = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'add', text: '复核发票', due_at: validDue },
      agent,
      callId: ToolCallId('ok-due-1'),
      signal: sig,
    })
    expect(okAdd.isError).toBe(false)
    const created = JSON.parse((okAdd.value as { result: string }).result) as { id: string; updatedAt: number }

    const badUpdate = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'update', id: created.id, due_at: 9e15, expected_updated_at: created.updatedAt },
      agent,
      callId: ToolCallId('bad-due-2'),
      signal: sig,
    })
    expect(badUpdate.isError).toBe(true)

    const readReminded = () => store.coreDb().withRead((_db, prepare) => (
      prepare('SELECT last_reminded_at FROM commitments WHERE id = ?').get(created.id) as { last_reminded_at: number | null } | undefined
    ), undefined)?.last_reminded_at

    // Seed last_reminded_at -> reschedule due_at MUST clear it to NULL
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare('UPDATE commitments SET last_reminded_at = ? WHERE id = ?').run(validDue - 60_000, created.id)
    })
    expect(readReminded()).toBe(validDue - 60_000)

    const rescheduled = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'update', id: created.id, due_at: validDue + 3_600_000, expected_updated_at: created.updatedAt },
      agent,
      callId: ToolCallId('resched-1'),
      signal: sig,
    })
    expect(rescheduled.isError).toBe(false)
    expect(readReminded()).toBeNull()
    const afterResched = JSON.parse((rescheduled.value as { result: string }).result) as { updatedAt: number }

    // Mark done, seed last_reminded_at, then reopen (done: false) -> MUST clear last_reminded_at to NULL
    const markedDone = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'update', id: created.id, done: true, expected_updated_at: afterResched.updatedAt },
      agent,
      callId: ToolCallId('done-1'),
      signal: sig,
    })
    const afterDone = JSON.parse((markedDone.value as { result: string }).result) as { updatedAt: number }
    store.coreDb().withImmediateTx((_db, prepare) => {
      prepare('UPDATE commitments SET last_reminded_at = ? WHERE id = ?').run(validDue, created.id)
    })
    expect(readReminded()).toBe(validDue)

    const reopened = await executeSingleTool(ctx, {
      name: 'avenlo_companion_todo',
      arguments: { action: 'update', id: created.id, done: false, expected_updated_at: afterDone.updatedAt },
      agent,
      callId: ToolCallId('reopen-1'),
      signal: sig,
    })
    expect(reopened.isError).toBe(false)
    expect(readReminded()).toBeNull()
  })

  it('7. blocks broadened reasoning model IDs, agent.ctx mandatory-reasoning models in generateSilently, and dream consolidation during L0_CODING_FLOW', async () => {
    expect(isReasoningModelBlockedForBackground({ modelId: 'deepseek-r1:14b' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'deepseek-r1:70b' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'o3_mini' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'deepseek_r1' })).toBe(true)
    expect(isReasoningModelBlockedForBackground({ modelId: 'qwen2.5:14b' })).toBe(false)

    const dir = await makeTempDir('reasoning-and-l0')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanupFns.push(() => { store.dispose() })
    const ctx = new Context()
    cleanupFns.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('reasoning-root'), { provider: 'custom-prov', model: 'opaque-smart-v2' })
    const arbiter = new AttentionArbiter({ readProactivity: () => 80 })
    cleanupFns.push(() => { arbiter.dispose() })
    ctx.reflect.provide('avenloAttentionArbiter', arbiter)

    // agent.ctx provides mandatory-reasoning metadata (no 'off'/'none') on a non-matching model ID -> MUST block!
    const agentScopedLlm = {
      available: true,
      resolveModelInfo: async () => ({ id: 'opaque-smart-v2', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
    }
    vi.spyOn(agent.ctx, 'get').mockImplementation((key: string) => {
      if (key === 'llm') return agentScopedLlm
      return undefined
    })

    const lifetime = new AbortController()
    cleanupFns.push(() => { lifetime.abort() })
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanupFns.push(() => { bridge.dispose() })

    await expect(
      bridge.generateSilently('diary', '2026-08-12', lifetime.signal, { preferredAgent: agent, scheduled: true }),
    ).rejects.toMatchObject({ code: 'BACKGROUND_PERMIT_DENIED' })

    // Dream consolidation MUST be blocked in L0_CODING_FLOW even when diary is already written after diaryHour
    let dreamCalls = 0
    ctx.reflect.provide('avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async () => {
        dreamCalls += 1
        return { committed: [], drafts: [] }
      },
    })
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal, undefined, { arbiter })
    cleanupFns.push(async () => { await scheduler.dispose() })

    const lateNight = new Date(2026, 7, 12, 22, 30, 0).getTime()
    await store.applyLife({ kind: 'diary', date: '2026-08-12', text: '今天写了不少代码。', moodLabel: '专注' }, { human: true }, lifetime.signal)
    arbiter.updateFocusSignal({ desktopCategory: 'coding', desktopPaused: false, nowMs: lateNight })
    expect(arbiter.getFocusLevel(lateNight)).toBe('L0_CODING_FLOW')
    await scheduler.runSilentBackgroundCheck(lateNight)
    expect(dreamCalls).toBe(0)
  })

  it('8. live CompanionStore refreshes immediately on external SQLite cascade and reconciles partial forget (needs_review + weight drop + parent propagation)', async () => {
    const dir = await makeTempDir('live-partial-forget')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { store.dispose() })
    await store.clearGrowth()

    // Seed two memories via separate external SQLite connection (simulating MemoryStore handle)
    const extDb = new DatabaseSync(dbPath)
    cleanupFns.push(() => { extDb.close() })
    extDb.exec('PRAGMA foreign_keys = ON;')
    extDb.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, updated_at, payload_json)
       VALUES (?, 'active', 'preference', 'fact', 'global', NULL, ?, ?, '{}')`,
    ).run('ext-mem-1', '喜欢喝冰美式', '2026-08-12T08:00:00.000Z')
    extDb.prepare(
      `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, updated_at, payload_json)
       VALUES (?, 'active', 'preference', 'fact', 'global', NULL, ?, ?, '{}')`,
    ).run('ext-mem-2', '上午偏爱安静写代码', '2026-08-12T08:05:00.000Z')

    const parent = await store.addGrowth({
      text: '尊重用户的晨间专注习惯',
      source: 'memory-derived',
      layer: 'trait',
      weight: 5,
    })
    const singleParent = await store.addGrowth({
      text: '尊重用户的饮品口味偏好',
      source: 'memory-derived',
      layer: 'trait',
      weight: 5,
    })
    const pinnedSingle = await store.addGrowth({
      text: '置顶保护：冰美式提神小习惯',
      source: 'owner-pinned',
      stream: 'subjective_insight',
      pinned: true,
      weight: 5,
      evidenceMemoryIds: ['ext-mem-1'],
    })
    const single = await store.addGrowth({
      text: '上午会顺口聊到冰美式',
      source: 'memory-derived',
      stream: 'subjective_insight',
      parentId: singleParent.id,
      weight: 4,
      evidenceMemoryIds: ['ext-mem-1'],
    })
    const dual = await store.addGrowth({
      text: '晨间沟通简短克制并照顾咖啡节奏',
      source: 'memory-derived',
      stream: 'subjective_insight',
      parentId: parent.id,
      weight: 4,
      evidenceMemoryIds: ['ext-mem-1', 'ext-mem-2'],
    })

    // External handle soft-deletes ext-mem-1 WITHOUT calling store.refreshFromCoreDb()!
    extDb.prepare("UPDATE memories SET status = 'deleted' WHERE id = ?").run('ext-mem-1')

    // Live CompanionStore synchronous read accessors MUST immediately:
    // 1. hide demoted unpinned single-evidence insight from snapshot().growth while preserving it for parent propagation
    // 2. keep pinnedSingle visible with needs_review
    // 3. keep dual.evidenceMemoryIds aligned with invalidatedEvidenceIds (without liveIds clobbering)
    // 4. propagate needs_review upward to BOTH parent and singleParent!
    const snap = store.snapshot()
    expect(snap.growth.some(g => g.id === single.id)).toBe(false)
    expect(snap.growth.some(g => g.id === pinnedSingle.id)).toBe(true)
    const livePersona = store.persona()
    expect(livePersona.growth.find(g => g.id === single.id)).toMatchObject({
      evidenceStatus: 'demoted',
      weight: 0.5,
      evidenceMemoryIds: ['ext-mem-1'],
      invalidatedEvidenceIds: ['ext-mem-1'],
    })
    expect(livePersona.growth.find(g => g.id === singleParent.id)?.evidenceStatus).toBe('needs_review')
    expect(livePersona.growth.find(g => g.id === pinnedSingle.id)).toMatchObject({
      pinned: true,
      evidenceStatus: 'needs_review',
      evidenceMemoryIds: ['ext-mem-1'],
      invalidatedEvidenceIds: ['ext-mem-1'],
    })
    const liveDual = livePersona.growth.find(g => g.id === dual.id)
    expect(liveDual?.evidenceMemoryIds).toEqual(['ext-mem-1', 'ext-mem-2'])
    expect(liveDual?.evidenceStatus).toBe('needs_review')
    expect(liveDual?.weight).toBeLessThan(4)
    expect(liveDual?.invalidatedEvidenceIds).toEqual(['ext-mem-1'])
    const liveParent = livePersona.growth.find(g => g.id === parent.id)
    expect(liveParent?.evidenceStatus).toBe('needs_review')

    // Subsequent reconcileMemoryChange persists the reconciled needs_review + weight + parent propagation to SQLite
    const outcome = await store.reconcileMemoryChange({ kind: 'forget', affectedIds: ['ext-mem-1'] })
    expect(outcome.demotedIds).toContain(single.id)
    expect(outcome.flaggedIds).toContain(dual.id)
    expect(outcome.flaggedIds).toContain(parent.id)
    expect(outcome.flaggedIds).toContain(singleParent.id)
    expect(outcome.flaggedIds).toContain(pinnedSingle.id)
    const row = extDb.prepare('SELECT evidence_status, weight FROM persona_insights WHERE id = ?').get(dual.id) as {
      evidence_status: string | null
      weight: number
    }
    expect(row.evidence_status).toBe('needs_review')
    expect(row.weight).toBeLessThan(4)
    const survivingEvidence = extDb.prepare('SELECT memory_id FROM persona_insight_evidence WHERE insight_id = ?').all(dual.id) as {
      memory_id: string
    }[]
    expect(survivingEvidence.map(r => r.memory_id)).toEqual(['ext-mem-2'])
    const persistedSingleParent = extDb.prepare('SELECT evidence_status FROM persona_insights WHERE id = ?').get(singleParent.id) as {
      evidence_status: string | null
    }
    expect(persistedSingleParent.evidence_status).toBe('needs_review')
  })

  it('9. idempotently upgrades legacy destructive cascade triggers when standalone CompanionStore opens an existing SQLite DB', async () => {
    const dir = await makeTempDir('legacy-companion-trigger-upgrade')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const initial = await CompanionStore.open(dbPath)
    await initial.clearGrowth()
    initial.coreDb().withImmediateTx((db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_memories_cascade_persona_evidence_update;
        CREATE TRIGGER trg_memories_cascade_persona_evidence_update
        AFTER UPDATE OF status ON memories
        WHEN NEW.status IN ('deleted', 'invalidated')
        BEGIN
          DELETE FROM persona_insight_evidence WHERE memory_id = NEW.id;
          DELETE FROM persona_insights WHERE has_memory_evidence = 1;
        END;
        DROP TRIGGER IF EXISTS trg_memories_cascade_persona_evidence_delete;
        CREATE TRIGGER trg_memories_cascade_persona_evidence_delete
        AFTER DELETE ON memories
        BEGIN
          DELETE FROM persona_insight_evidence WHERE memory_id = OLD.id;
          DELETE FROM persona_insights WHERE has_memory_evidence = 1;
        END;
      `)
    })
    initial.dispose()
    closeAllCompanionCoreDbs()

    // Reopening standalone CompanionStore must upgrade triggers before any subsequent memory forget
    const reopened = await CompanionStore.open(dbPath)
    cleanupFns.push(() => { reopened.dispose() })
    reopened.coreDb().withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, updated_at, payload_json)
         VALUES ('m-legacy', 'active', 'user_fact', 'profile', 'global', NULL, 'legacy fact', ?, '{}')`,
      ).run('2026-08-12T09:00:00.000Z')
    })
    const pinned = await reopened.addGrowth({
      text: '置顶老库特质不可物理删除',
      source: 'owner-pinned',
      pinned: true,
      weight: 5,
      evidenceMemoryIds: ['m-legacy'],
    })
    reopened.coreDb().withImmediateTx((_db, prepare) => {
      prepare("UPDATE memories SET status = 'deleted' WHERE id = 'm-legacy'").run()
    })
    expect(reopened.snapshot().growth.some(g => g.id === pinned.id)).toBe(true)
    expect(reopened.persona().growth.find(g => g.id === pinned.id)?.evidenceStatus).toBe('needs_review')
  })

  it('late-binds standalone CompanionCoreDb to host avenloCoreDb and migrates domain listeners cleanly', async () => {
    const dir = await makeTempDir('late-bind')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const companionDb = openCompanionCoreDb(dbPath)
    cleanupFns.push(() => { companionDb.close() })
    expect(companionDb.isSharedPort()).toBe(false)

    const seen: string[] = []
    const unsub = companionDb.subscribeDomainChanged((event) => { seen.push(event.domain) })
    // Standalone event flows locally
    companionDb.notifyDomainChanged('companion')
    expect(seen).toEqual(['companion'])

    const { openCoreDb } = await import('../../memory/src/core-db.ts')
    const hostDb = openCoreDb(dbPath)
    cleanupFns.push(() => { hostDb.close() })

    expect(companionDb.attachExternalPort(hostDb)).toBe(true)
    expect(companionDb.isSharedPort()).toBe(true)
    // Idempotent re-attach returns true without duplicating listeners
    expect(companionDb.attachExternalPort(hostDb)).toBe(true)
    hostDb.notifyDomainChanged('memory')
    expect(seen).toEqual(['companion', 'memory'])

    // close() on attached client must not close hostDb
    companionDb.detachExternalPort(hostDb)
    expect(companionDb.isSharedPort()).toBe(false)
    companionDb.notifyDomainChanged('pet')
    expect(seen).toEqual(['companion', 'memory', 'pet'])
    unsub()
    companionDb.notifyDomainChanged('companion')
    expect(seen).toEqual(['companion', 'memory', 'pet'])

    expect(companionDb.attachExternalPort(hostDb)).toBe(true)
    companionDb.close()
    expect(companionDb.isClosed()).toBe(true)
    expect(hostDb.isClosed()).toBe(false)
    // Detaching after close() must NOT resurrect the client or register new listeners on hostDb
    companionDb.detachExternalPort(hostDb)
    expect(() => companionDb.withImmediateTx(() => 1)).toThrow(/closed/iu)
    const afterCloseSeen: string[] = []
    companionDb.subscribeDomainChanged((event) => { afterCloseSeen.push(event.domain) })
    hostDb.notifyDomainChanged('memory')
    expect(afterCloseSeen).toEqual([])
  })

  it('atomically reserves background LLM call/token slots in acquireBackgroundLlmPermit and reconciles or refunds cleanly', () => {
    const nowMs = new Date(2026, 7, 15, 11, 0, 0).getTime()
    const arbiter = new AttentionArbiter({
      now: () => nowMs,
      maxDailyBackgroundCalls: 2,
      maxDailyBackgroundTokens: 3_000,
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // Concurrent permit #1 immediately reserves 1 call + 2000 estimated tokens
    const p1 = arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 2_000, nowMs })
    expect(p1.allowed).toBe(true)
    expect(typeof p1.reservationId).toBe('string')
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 1, usedTokens: 2_000 })

    // Concurrent permit #2 before #1 settles MUST fail token budget (no TOCTOU over-admission)
    expect(
      arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 1_500, nowMs }),
    ).toMatchObject({ allowed: false, reason: 'daily_token_budget_exceeded' })

    // Concurrent permit #3 fits remaining 1 call + 1000 tokens
    const p3 = arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 500, nowMs })
    expect(p3.allowed).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 2, usedTokens: 2_500 })

    // Concurrent permit #4 MUST fail call budget immediately
    expect(
      arbiter.acquireBackgroundLlmPermit({ kind: 'companion-life', modelId: 'deepseek-chat', estimatedTokens: 100, nowMs }),
    ).toMatchObject({ allowed: false, reason: 'daily_call_budget_exceeded' })

    // Reconciling p1 with lower actual tokens frees unused estimated tokens
    arbiter.recordBackgroundLlmUsage(800, nowMs, p1.reservationId)
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 2, usedTokens: 1_300 })

    // Refunding p3 (when dispatch never started) releases both reserved call & estimated tokens
    expect(arbiter.releaseBackgroundLlmPermit(p3.reservationId!, nowMs)).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 1, usedTokens: 800 })
    expect(arbiter.releaseBackgroundLlmPermit(p3.reservationId!, nowMs)).toBe(false)
  })

  it('never evicts an unrelated active reservation when recordBackgroundLlmUsage omits reservationId, and enforces monotonic day transitions', () => {
    const day1Late = Date.UTC(2026, 7, 15, 23, 59, 50)
    const day2Early = Date.UTC(2026, 7, 16, 0, 0, 10)
    let clock = day2Early
    const arbiter = new AttentionArbiter({
      now: () => clock,
      maxDailyBackgroundCalls: 4,
      maxDailyBackgroundTokens: 4_000,
      readProactivity: () => 80,
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // 1. Live reservation on Day 2 MUST NOT be evicted by an unreserved recordBackgroundLlmUsage call
    const livePermit = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 1_500,
      nowMs: day2Early,
    })
    expect(livePermit.allowed).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({ usedCalls: 1, usedTokens: 1_500 })

    arbiter.recordBackgroundLlmUsage(400, day2Early)
    // Both the live reservation (1 call / 1500 tokens) AND the unreserved usage (1 call / 400 tokens) are accounted
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({ usedCalls: 2, usedTokens: 1_900 })

    // 2. Monotonic refreshDay/refreshBackgroundDay: stale Day 1 timestamp never regresses Day 2 or wipes counters
    arbiter.recordAmbientEmitted('checkin', day2Early)
    expect(arbiter.ambientDailyCount(day2Early)).toBe(1)

    // Pass stale Day 1 timestamp into ambient & background APIs -> Day 2 state stays intact!
    expect(arbiter.evaluateAmbientGate('other', day1Late, { maxDailyNotices: 1 })).toMatchObject({
      allowed: false,
      reason: 'daily_cap',
    })
    expect(arbiter.ambientDailyCount(day1Late)).toBe(1)
    expect(arbiter.getBackgroundLlmBudget(day1Late)).toMatchObject({
      day: '2026-08-16',
      usedCalls: 2,
      usedTokens: 1_900,
    })
    // Active Day 2 reservation survived the stale Day 1 timestamp and can still be released cleanly
    expect(arbiter.releaseBackgroundLlmPermit(livePermit.reservationId!, day1Late)).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-16',
      usedCalls: 1,
      usedTokens: 400,
    })

    // Advancing strictly forward to Day 3 resets counters as expected
    clock = Date.UTC(2026, 7, 17, 0, 1, 0)
    expect(arbiter.ambientDailyCount(clock)).toBe(0)
    expect(arbiter.getBackgroundLlmBudget(clock)).toMatchObject({
      day: '2026-08-17',
      usedCalls: 0,
      usedTokens: 0,
    })
  })

  it('13. settles and releases midnight-crossing AttentionArbiter reservations against their creation day without eating next-day budget', () => {
    const day1Late = Date.UTC(2026, 7, 20, 23, 59, 50)
    const day2Early = Date.UTC(2026, 7, 21, 0, 0, 10)
    let clock = day1Late
    const arbiter = new AttentionArbiter({
      now: () => clock,
      maxDailyBackgroundCalls: 3,
      maxDailyBackgroundTokens: 3_000,
      readProactivity: () => 80,
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // Acquire two permits right before midnight on Day 1
    const pSettle = arbiter.acquireBackgroundLlmPermit({
      kind: 'pet-whisper',
      modelId: 'deepseek-chat',
      estimatedTokens: 600,
      nowMs: day1Late,
    })
    const pRelease = arbiter.acquireBackgroundLlmPermit({
      kind: 'pet-proactive',
      modelId: 'deepseek-chat',
      estimatedTokens: 500,
      nowMs: day1Late,
    })
    expect(pSettle.allowed).toBe(true)
    expect(pRelease.allowed).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(day1Late)).toMatchObject({
      day: '2026-08-20',
      usedCalls: 2,
      usedTokens: 1_100,
    })

    // Cross midnight into Day 2 while both Day 1 calls are still in flight
    clock = day2Early
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-21',
      usedCalls: 0,
      usedTokens: 0,
    })

    // Settling Day 1's reservation on Day 2 MUST settle against Day 1 and NOT charge Day 2!
    arbiter.recordBackgroundLlmUsage(650, day2Early, pSettle.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-21',
      usedCalls: 0,
      usedTokens: 0,
    })

    // Releasing Day 1's second reservation after midnight still finds and cleans it up (not lost to blind .clear())
    expect(arbiter.releaseBackgroundLlmPermit(pRelease.reservationId!, day2Early)).toBe(true)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-21',
      usedCalls: 0,
      usedTokens: 0,
    })

    // Fresh Day 2 call charges Day 2 normally
    const day2Permit = arbiter.acquireBackgroundLlmPermit({
      kind: 'pet-whisper',
      modelId: 'deepseek-chat',
      estimatedTokens: 300,
      nowMs: day2Early,
    })
    expect(day2Permit.allowed).toBe(true)
    arbiter.recordBackgroundLlmUsage(280, day2Early, day2Permit.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-21',
      usedCalls: 1,
      usedTokens: 280,
    })
  })

  it('14. mutatePersonaDb never invokes onCommitted or updates CompanionStore memory when SQLite COMMIT fails', async () => {
    const dir = await makeTempDir('persona-commit-fail')
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanupFns.push(() => { store.dispose() })
    const sig = new AbortController().signal
    const beforeName = store.persona().name

    const db = store.coreDb()
    const origWithTx = db.withImmediateTx.bind(db)
    vi.spyOn(db, 'withImmediateTx').mockImplementation((fn) => {
      try {
        return origWithTx((rawDb, prepare) => {
          fn(rawDb, prepare)
          throw new Error('SQLITE_FULL: simulated COMMIT failure')
        })
      } catch (err) {
        throw err
      }
    })

    await expect(
      store.updatePersona({ name: '绝不该留在内存的新名字' }, sig),
    ).rejects.toThrow(/simulated COMMIT failure/iu)

    vi.restoreAllMocks()
    expect(store.persona().name).toBe(beforeName)
    const reopened = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanupFns.push(() => { reopened.dispose() })
    expect(reopened.persona().name).toBe(beforeName)
  })

  it('15. enforces AttentionArbiter reservation idempotency & embedded creation-day guards (1a double-settle, 1b settle-after-release, 1c midnight double-settle, 1d 49h stale-settle)', () => {
    const day1 = Date.UTC(2026, 7, 20, 10, 0, 0)
    const day1Late = Date.UTC(2026, 7, 20, 23, 59, 50)
    const day2Early = Date.UTC(2026, 7, 21, 0, 0, 10)
    const day2Mid = Date.UTC(2026, 7, 21, 10, 0, 0)
    const day4After49h = day2Mid + 49 * 60 * 60_000
    let clock = day1
    const arbiter = new AttentionArbiter({
      now: () => clock,
      maxDailyBackgroundCalls: 5,
      maxDailyBackgroundTokens: 5_000,
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // 1a. Double-settle on the same day charges exactly once
    const p1 = arbiter.acquireBackgroundLlmPermit({
      kind: 'pet-proactive',
      modelId: 'deepseek-chat',
      estimatedTokens: 500,
      nowMs: day1,
    })
    expect(p1.allowed).toBe(true)
    expect(p1.reservationId).toMatch(/^bg-2026-08-20-/u)
    arbiter.recordBackgroundLlmUsage(400, day1, p1.reservationId)
    arbiter.recordBackgroundLlmUsage(400, day1, p1.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day1)).toMatchObject({
      day: '2026-08-20',
      usedCalls: 1,
      usedTokens: 400,
    })

    // 1b. Settle-after-release on the same day is a no-op
    const p2 = arbiter.acquireBackgroundLlmPermit({
      kind: 'pet-whisper',
      modelId: 'deepseek-chat',
      estimatedTokens: 300,
      nowMs: day1,
    })
    expect(p2.allowed).toBe(true)
    expect(arbiter.releaseBackgroundLlmPermit(p2.reservationId!, day1)).toBe(true)
    arbiter.recordBackgroundLlmUsage(300, day1, p2.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day1)).toMatchObject({
      day: '2026-08-20',
      usedCalls: 1,
      usedTokens: 400,
    })

    // 1c. Midnight double-settle never charges Day 2 even after the reservation is deleted on the first call
    clock = day1Late
    const p3 = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 600,
      nowMs: day1Late,
    })
    expect(p3.allowed).toBe(true)
    clock = day2Early
    arbiter.recordBackgroundLlmUsage(650, day2Early, p3.reservationId)
    arbiter.recordBackgroundLlmUsage(650, day2Early, p3.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day2Early)).toMatchObject({
      day: '2026-08-21',
      usedCalls: 0,
      usedTokens: 0,
    })

    // 1d. 49h stale-settle after 48h activeBackgroundReservations eviction still checks embedded day and never charges Day 4
    clock = day2Mid
    const p4 = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 700,
      nowMs: day2Mid,
    })
    expect(p4.allowed).toBe(true)
    expect(p4.reservationId).toMatch(/^bg-2026-08-21-/u)
    clock = day4After49h
    arbiter.recordBackgroundLlmUsage(700, day4After49h, p4.reservationId)
    expect(arbiter.getBackgroundLlmBudget(day4After49h)).toMatchObject({
      day: '2026-08-23',
      usedCalls: 0,
      usedTokens: 0,
    })
  })

  it('14. persists AttentionArbiter daily background LLM budget in companion_kv across app restarts and rolls over cleanly on next day', async () => {
    const dir = await makeTempDir('persisted-bg-budget')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const day1 = Date.UTC(2026, 7, 25, 10, 0, 0)
    const day1Later = Date.UTC(2026, 7, 25, 18, 0, 0)
    const day2 = Date.UTC(2026, 7, 26, 9, 0, 0)

    // Process 1: consumes 2 calls & 2500 tokens, hitting daily cap = 2 calls
    const db1 = openCompanionCoreDb(dbPath)
    const arbiter1 = new AttentionArbiter({
      now: () => day1,
      maxDailyBackgroundCalls: 2,
      maxDailyBackgroundTokens: 4_000,
      backgroundBudgetStorage: createCompanionKvBackgroundBudgetStorage(db1),
    })
    const permit1 = arbiter1.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 1_200,
      nowMs: day1,
    })
    expect(permit1.allowed).toBe(true)
    arbiter1.recordBackgroundLlmUsage(1_200, day1, permit1.reservationId)

    const permit2 = arbiter1.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 1_300,
      nowMs: day1 + 60_000,
    })
    expect(permit2.allowed).toBe(true)
    arbiter1.recordBackgroundLlmUsage(1_300, day1 + 60_000, permit2.reservationId)
    arbiter1.dispose()
    db1.close()
    closeAllCompanionCoreDbs()

    // Process 2 (same day restart): MUST hydrate persisted 2 calls / 2500 tokens and deny further calls!
    const db2 = openCompanionCoreDb(dbPath)
    cleanupFns.push(() => { db2.close() })
    const arbiter2 = new AttentionArbiter({
      now: () => day1Later,
      maxDailyBackgroundCalls: 2,
      maxDailyBackgroundTokens: 4_000,
      backgroundBudgetStorage: createCompanionKvBackgroundBudgetStorage(db2),
    })
    cleanupFns.push(() => { arbiter2.dispose() })
    expect(arbiter2.getBackgroundLlmBudget(day1Later)).toEqual({
      day: '2026-08-25',
      usedCalls: 2,
      maxCalls: 2,
      usedTokens: 2_500,
      maxTokens: 4_000,
    })
    expect(arbiter2.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 500,
      nowMs: day1Later,
    })).toMatchObject({ allowed: false, reason: 'daily_call_budget_exceeded' })

    // Next local calendar day -> resets cleanly to 0/0 and allows fresh permits
    expect(arbiter2.getBackgroundLlmBudget(day2)).toEqual({
      day: '2026-08-26',
      usedCalls: 0,
      maxCalls: 2,
      usedTokens: 0,
      maxTokens: 4_000,
    })
    expect(arbiter2.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 500,
      nowMs: day2,
    })).toMatchObject({ allowed: true })

    // Verify single SQLite `am_budget` windows (`bg:aux:YYYY-MM-DD` & `bg:aux-companion:YYYY-MM-DD`) and zero `companion_kv` split counter
    const kvRow = db2.readKvRaw('attention_arbiter_bg_budget')
    expect(kvRow).toBeUndefined()
    const auxWindow = `bg:aux:${new Date(day1).toISOString().slice(0, 10)}`
    const companionWindow = `bg:aux-companion:${new Date(day1).toISOString().slice(0, 10)}`
    const sharedRow = db2.withRead(
      (_raw, prepare) => prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(auxWindow) as
        | { granted: number; used: number }
        | undefined,
      undefined,
    )
    const companionRow = db2.withRead(
      (_raw, prepare) => prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(companionWindow) as
        | { granted: number; used: number }
        | undefined,
      undefined,
    )
    expect(sharedRow).toEqual({ granted: 150_000, used: 2_500 })
    expect(companionRow).toEqual({ granted: 4_000, used: 2_500 })
  })

  it('16. atomically separates companion 24k sub-quota from shared 150k bg:aux pool and aligns budget day keys to UTC', async () => {
    const dir = await makeTempDir('shared-pool-utc-atomic')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const db = openCompanionCoreDb(dbPath)
    cleanupFns.push(() => { db.close() })

    // (c) 2026-12-17T16:30:00.000Z is 2026-12-18 00:30:00 in UTC+8; UTC day & window keys MUST align to 2026-12-17.
    const beijingAfterMidnight = Date.parse('2026-12-17T16:30:00.000Z')
    const expectedDay = '2026-12-17'
    const auxWindow = `bg:aux:${expectedDay}`
    const companionWindow = `bg:aux-companion:${expectedDay}`
    const callsWindow = `bg:aux-calls:${expectedDay}`

    const readWindow = (window: string) => db.withRead(
      (_raw, prepare) => prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window) as
        | { granted: number; used: number }
        | undefined,
      undefined,
    )

    // Seed am_budget as memory module would after consuming 30,000 tokens from the shared 150k pool
    db.withImmediateTx((rawDb, prepare) => {
      rawDb.exec(
        'CREATE TABLE IF NOT EXISTS am_budget (window TEXT PRIMARY KEY, granted INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0);',
      )
      prepare('INSERT INTO am_budget (window, granted, used) VALUES (?, 150000, 30000)').run(auxWindow)
    })

    // Wrap db to verify CREATE TABLE DDL is never re-executed on repeated reserve/reconcile calls
    const ddlExecCount = { value: 0 }
    const trackedDb = {
      readKvRaw: (key: string) => db.readKvRaw(key),
      writeKvRaw: (key: string, valueJson: string, now?: number) => { db.writeKvRaw(key, valueJson, now) },
      withRead: <T>(fn: (rawDb: DatabaseSync, prepare: (sql: string) => ReturnType<DatabaseSync['prepare']>) => T, fallback: T): T => (
        db.withRead(fn, fallback)
      ),
      withImmediateTx: <T>(fn: (rawDb: DatabaseSync, prepare: (sql: string) => ReturnType<DatabaseSync['prepare']>) => T): T => (
        db.withImmediateTx((rawDb, prepare) => {
          const origExec = rawDb.exec.bind(rawDb)
          rawDb.exec = (sql: string) => {
            if (/CREATE\s+TABLE/iu.test(sql)) ddlExecCount.value += 1
            origExec(sql)
          }
          try {
            return fn(rawDb, prepare)
          } finally {
            rawDb.exec = origExec
          }
        })
      ),
    }

    const arbiter = new AttentionArbiter({
      now: () => beijingAfterMidnight,
      maxDailyBackgroundCalls: 12,
      maxDailyBackgroundTokens: 24_000,
      backgroundBudgetStorage: createCompanionKvBackgroundBudgetStorage(trackedDb),
    })
    cleanupFns.push(() => { arbiter.dispose() })

    // (a) Memory spent 30,000 in bg:aux (> 24k companion sub-quota), yet companion MUST still reserve & accumulate into bg:aux
    expect(arbiter.getBackgroundLlmBudget(beijingAfterMidnight)).toEqual({
      day: expectedDay,
      usedCalls: 0,
      maxCalls: 12,
      usedTokens: 0,
      maxTokens: 24_000,
    })
    const p1 = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 2_000,
      nowMs: beijingAfterMidnight,
    })
    expect(p1.allowed).toBe(true)
    expect(p1.reservationId).toMatch(/^bg-2026-12-17-/u)
    expect(p1.remainingCalls).toBe(11)
    expect(p1.remainingTokens).toBe(22_000)
    expect(readWindow(auxWindow)).toEqual({ granted: 150_000, used: 32_000 })
    expect(readWindow(companionWindow)).toEqual({ granted: 24_000, used: 2_000 })
    expect(readWindow(callsWindow)).toEqual({ granted: 12, used: 1 })

    // Reconcile lower actual usage (800) atomically across both companion and shared windows
    arbiter.recordBackgroundLlmUsage(800, beijingAfterMidnight, p1.reservationId)
    expect(readWindow(auxWindow)).toEqual({ granted: 150_000, used: 30_800 })
    expect(readWindow(companionWindow)).toEqual({ granted: 24_000, used: 800 })
    expect(readWindow(callsWindow)).toEqual({ granted: 12, used: 1 })

    // Refund path restores companion, shared, and call windows atomically
    const pRefund = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 1_000,
      nowMs: beijingAfterMidnight,
    })
    expect(pRefund.allowed).toBe(true)
    expect(readWindow(callsWindow)).toEqual({ granted: 12, used: 2 })
    expect(arbiter.releaseBackgroundLlmPermit(pRefund.reservationId!, beijingAfterMidnight)).toBe(true)
    expect(readWindow(auxWindow)).toEqual({ granted: 150_000, used: 30_800 })
    expect(readWindow(companionWindow)).toEqual({ granted: 24_000, used: 800 })
    expect(readWindow(callsWindow)).toEqual({ granted: 12, used: 1 })

    // (b) Global 150k hard cap exhausted -> atomic rejection without charging bg:aux-calls or bg:aux-companion
    db.withImmediateTx((_rawDb, prepare) => {
      prepare('UPDATE am_budget SET used = 150000 WHERE window = ?').run(auxWindow)
    })
    expect(arbiter.getBackgroundLlmBudget(beijingAfterMidnight)).toEqual({
      day: expectedDay,
      usedCalls: 1,
      maxCalls: 12,
      usedTokens: 800,
      maxTokens: 800,
    })
    const denied = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'deepseek-chat',
      estimatedTokens: 100,
      nowMs: beijingAfterMidnight,
    })
    expect(denied).toMatchObject({
      allowed: false,
      reason: 'daily_token_budget_exceeded',
      remainingCalls: 11,
      remainingTokens: 0,
    })
    expect(readWindow(callsWindow)).toEqual({ granted: 12, used: 1 })
    expect(readWindow(companionWindow)).toEqual({ granted: 24_000, used: 800 })
    expect(readWindow(auxWindow)).toEqual({ granted: 150_000, used: 150_000 })

    // Since am_budget already existed when readWindow checked sqlite_master, zero CREATE TABLE DDL ran
    expect(ddlExecCount.value).toBe(0)
  })
})
