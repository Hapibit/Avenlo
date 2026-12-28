import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetStore } from '../src/store.ts'
import { registerPetTools } from '../src/tools.ts'
import type { PetId, PlaybackRecord } from '../src/types.ts'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { executePetToolCall } from './test-llm-mock.ts'

class Adapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'synthetic' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose() })
const signal = () => new AbortController().signal
const legacy = brandString<PetId>('avenlo-pet')

function parsed(result: ToolExecutionResult): unknown {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value) || typeof result.value.result !== 'string') throw new Error('missing tool result')
  return JSON.parse(result.value.result)
}

async function fixture(withAppearance = false) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-tool-routing-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-tool-routing-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  ctx.llm.registerAdapter(['pet-tool-fixture'], new Adapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('pet-tool-root'), { provider: 'pet-tool-fixture', model: 'pet-tool-fixture' })
  const store = await PetStore.open(join(root, 'pet.json'), { actionWaitMs: 250 })
  const lifetime = new AbortController()
  cleanup.push(async () => { lifetime.abort(); await store.close() })
  await agent.ctx.inject(['tools'], (owner) => { registerPetTools(owner, agent, store, lifetime.signal) })
  if (withAppearance) {
    const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [
      { name: 'idle', file: 'idle.webm', role: 'idle' },
      { name: 'wave', file: 'wave.webm', role: 'action' },
      { name: 'jump', file: 'jump.webm', role: 'action' },
    ] })
    const files = ['idle.webm', 'wave.webm', 'jump.webm'].map(path => ({ path, dataBase64: Buffer.from(`synthetic-${path}`).toString('base64') }))
    const pending = await store.importAppearance(manifest, files, store.view().revision, signal())
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
    await store.configure({ enabled: true }, store.view().revision, signal())
  }
  let sequence = 0
  const call = (name: string, args: object) => executePetToolCall(ctx, {
    name,
    arguments: args,
    agent,
    callId: `pet-tool-${++sequence}`,
    signal: signal(),
  })
  return { ctx, agent, store, call }
}

it('routes explicit pet IDs through real scoped tools and rejects omitted IDs for all tools when multiple pets exist', async () => {
  const { ctx, agent, store, call } = await fixture()
  expect(ctx.tools.get('avenlo_pet_get', agent)?.isConcurrencySafe?.({})).toBe(true)
  expect(ctx.tools.get('avenlo_pet_get', agent)?.timeoutMs).toBe(10_000)
  expect(ctx.tools.get('avenlo_pet_catalog', agent)?.isConcurrencySafe?.({})).toBe(true)
  expect(ctx.tools.get('avenlo_pet_catalog', agent)?.timeoutMs).toBe(10_000)
  expect(parsed(await call('avenlo_pet_get', {}))).toMatchObject({ petId: 'avenlo-pet', profile: { name: '大肥鱼' } })
  const added = await store.addPet(legacy, '第二只', 0, signal())
  expect(parsed(await call('avenlo_pet_get', { pet_id: 'avenlo-pet' }))).toMatchObject({ petId: 'avenlo-pet', profile: { name: '大肥鱼' } })
  expect(parsed(await call('avenlo_pet_get', { pet_id: added.petId }))).toMatchObject({ petId: added.petId, profile: { name: '第二只' } })
  expect(parsed(await call('avenlo_pet_get', { petId: added.petId }))).toMatchObject({ petId: added.petId, profile: { name: '第二只' } })
  expect(parsed(await call('avenlo_pet_catalog', { pet_id: added.petId }))).toMatchObject({ petId: added.petId, id: null })
  const actionParams = ctx.tools.get('avenlo_pet_action', agent)?.parameters as { properties?: Record<string, { description?: string }> } | undefined
  const growParams = ctx.tools.get('avenlo_pet_grow', agent)?.parameters as { properties?: Record<string, { description?: string }> } | undefined
  expect(actionParams?.properties?.appearance_revision?.description).toContain('avenlo_pet_get')
  expect(growParams?.properties?.expected_revision?.description).toContain('avenlo_pet_get')
  expect(growParams?.properties?.expected_revision?.description).not.toContain('growth.revision')
  expect((await call('avenlo_pet_get', { petId: 123 })).isError).toBe(true)
  expect((await call('avenlo_pet_get', { pet_id: added.petId, petId: added.petId })).isError).toBe(true)
  const before = store.collectionView()
  for (const [name, args] of [
    ['avenlo_pet_get', {}], ['avenlo_pet_catalog', {}], ['avenlo_pet_stop', {}],
    ['avenlo_pet_action', { name: 'wave', appearance_revision: 1 }],
    ['avenlo_pet_grow', { target_stage_id: 'grown', event_id: 'event', expected_revision: 0 }],
  ] as const) {
    const result = await call(name, args)
    expect(result.isError, name).toBe(true)
    expect(JSON.stringify(result.content), name).toMatch(/pet_id|指定/i)
  }
  expect(store.collectionView()).toEqual(before)
  const unknown = await call('avenlo_pet_get', { pet_id: 'pet-not-found' })
  expect(unknown.isError).toBe(true)
})

it('delivers a selected pet action through the original root and accepts only its own renderer receipts', async () => {
  const { agent, store, call } = await fixture(true)
  const added = await store.addPet(legacy, '第二只', 0, signal())
  const first = store.view(), second = store.viewFor(added.petId)
  store.rendererReadyFor(legacy, null, first.renderer.generation)
  store.rendererReadyFor(added.petId, null, second.renderer.generation)
  let off = () => {}
  const accepted = new Promise<PlaybackRecord>((resolve) => {
    off = store.subscribePet(added.petId, () => {
      const command = store.viewFor(added.petId).command
      if (command !== null) { off(); resolve(command) }
    })
  })
  const callResult = call('avenlo_pet_action', { pet_id: added.petId, name: 'wave', appearance_revision: second.appearance!.revision })
  const outcome = await Promise.race([accepted.then(record => ({ record })), callResult.then(result => ({ early: result }))])
  if ('early' in outcome) { off(); throw new Error(`tool finished before renderer receipt: ${JSON.stringify(outcome.early)}`) }
  const command = outcome.record
  expect(command).toMatchObject({ petId: added.petId, sessionId: agent.session.id, status: 'accepted' })
  expect(store.view().command).toBeNull()
  expect(store.reportFor(legacy, { ...command, status: 'ended' })).toBe('identity-mismatch')
  expect(store.viewFor(added.petId).command?.status).toBe('accepted')
  expect(store.reportFor(added.petId, { ...command, status: 'playing' })).toBe('ok')
  expect(store.reportFor(added.petId, { ...command, status: 'ended' })).toBe('ok')
  expect(parsed(await callResult)).toMatchObject({ petId: added.petId, sessionId: agent.session.id, status: 'ended', rendererTerminalReported: true })
})

it('routes growth to one selected pet without altering the other', async () => {
  const { store, call } = await fixture(true)
  const added = await store.addPet(legacy, '第二只', 0, signal())
  const staged = await store.configureFor(added.petId, { growth: { enabled: true, stages: [
    { id: 'grown', label: '成长', appearanceId: 'fish', appearanceVersion: '1' },
  ] } }, 0, signal())
  const result = await call('avenlo_pet_grow', { pet_id: added.petId, target_stage_id: 'grown', event_id: 'event-1', expected_revision: staged.revision })
  expect(parsed(result)).toMatchObject({ petId: added.petId, growth: { currentStageId: 'grown' } })
  expect(store.view().growth.currentStageId).toBeNull()
})

it('rechecks an omitted growth target after another pet is added before the write lock', async () => {
  const { store, call } = await fixture(true)
  const staged = await store.configure({ growth: { enabled: true, stages: [
    { id: 'grown', label: '成长', appearanceId: 'fish', appearanceVersion: '1' },
  ] } }, store.view().revision, signal())
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const original = store.growFor.bind(store)
  vi.spyOn(store, 'growFor').mockImplementationOnce(async (...args) => { entered(); await resumeGate; return original(...args) })
  const growth = call('avenlo_pet_grow', { target_stage_id: 'grown', event_id: 'racing-event', expected_revision: staged.revision })
  await enteredGate
  try { await store.addPet(legacy, '并发添加', 0, signal()) }
  finally { resume() }
  const result = await growth
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toMatch(/pet_id|指定/i)
  expect(store.view().growth.currentStageId).toBeNull()
})

it('requires an explicit pet ID when the formerly unique legacy target is removed before growth runs', async () => {
  const { store, call } = await fixture(true)
  const staged = await store.configure({ growth: { enabled: true, stages: [
    { id: 'grown', label: '成长', appearanceId: 'fish', appearanceVersion: '1' },
  ] } }, store.view().revision, signal())
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const original = store.growFor.bind(store)
  vi.spyOn(store, 'growFor').mockImplementationOnce(async (...args) => { entered(); await resumeGate; return original(...args) })
  const growth = call('avenlo_pet_grow', { target_stage_id: 'grown', event_id: 'deleted-event', expected_revision: staged.revision })
  await enteredGate
  let survivor: PetId | undefined
  try {
    const added = await store.addPet(legacy, '存续宠', 0, signal()); survivor = added.petId
    await store.removePet(legacy, added.collection.revision, signal())
  } finally { resume() }
  const result = await growth
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toMatch(/pet_id|指定/i)
  expect(survivor).toBeDefined()
  expect(store.viewFor(survivor).growth.currentStageId).toBeNull()
})

it('uses per-invocation callId so two PTC avenlo_pet_action calls sharing rootCallId succeed while same callId stays idempotent', async () => {
  const { ctx, agent, store } = await fixture(true)
  const view = store.view()
  store.rendererReadyFor(legacy, null, view.renderer.generation)
  const appearanceRev = view.appearance!.revision

  // Auto-acknowledge every accepted pet command from the renderer so sequential PTC calls settle immediately.
  const off = store.subscribePet(legacy, () => {
    const cmd = store.view().command
    if (cmd?.status === 'accepted') {
      store.reportFor(legacy, { ...cmd, status: 'playing' })
      store.reportFor(legacy, { ...cmd, status: 'ended' })
    }
  })
  cleanup.push(async () => { off() })

  const firstCallId = ToolCallId('ptc-run-code-root-1:ptc:1')
  const secondCallId = ToolCallId('ptc-run-code-root-1:ptc:2')

  const firstRes = await executePetToolCall(ctx, {
    name: 'avenlo_pet_action',
    arguments: { name: 'wave', appearance_revision: appearanceRev },
    agent,
    callId: firstCallId,
    signal: signal(),
  })
  const firstRecord = parsed(firstRes) as PlaybackRecord
  expect(firstRecord).toMatchObject({
    name: 'wave',
    commandId: firstCallId,
    status: 'ended',
    rendererTerminalReported: true,
  })

  // Second PTC sub-call has a distinct callId and different action name -> MUST NOT collide!
  const secondRes = await executePetToolCall(ctx, {
    name: 'avenlo_pet_action',
    arguments: { name: 'jump', appearance_revision: appearanceRev },
    agent,
    callId: secondCallId,
    signal: signal(),
  })
  const secondRecord = parsed(secondRes) as PlaybackRecord
  expect(secondRecord).toMatchObject({
    name: 'jump',
    commandId: secondCallId,
    status: 'ended',
    rendererTerminalReported: true,
  })
  expect(secondRecord.playbackId).not.toBe(firstRecord.playbackId)

  // Replaying the exact same callId remains idempotent and returns the same playback record.
  const replayRes = await executePetToolCall(ctx, {
    name: 'avenlo_pet_action',
    arguments: { name: 'jump', appearance_revision: appearanceRev },
    agent,
    callId: secondCallId,
    signal: signal(),
  })
  const replayRecord = parsed(replayRes) as PlaybackRecord
  expect(replayRecord.playbackId).toBe(secondRecord.playbackId)
  expect(replayRecord.commandId).toBe(secondCallId)
})

it('blocks mutating pet tools under 0.4 read-only planMode while keeping read-only pet tools available', async () => {
  const { ctx, store, call } = await fixture(true)
  const view = store.view()
  store.rendererReadyFor(legacy, null, view.renderer.generation)
  let planActive = true
  ctx.reflect.provide('planMode', {
    get: () => ({ active: planActive, pending: false }),
    isRestricted: () => planActive,
  })

  // Read-only tools continue working in plan mode.
  expect(parsed(await call('avenlo_pet_get', {}))).toMatchObject({ petId: 'avenlo-pet' })
  expect(parsed(await call('avenlo_pet_catalog', {}))).toMatchObject({ petId: 'avenlo-pet' })

  // Every mutating tool is rejected in plan mode.
  for (const [name, args] of [
    ['avenlo_pet_action', { name: 'wave', appearance_revision: view.appearance!.revision }],
    ['avenlo_pet_stop', {}],
    ['avenlo_pet_grow', { target_stage_id: 'grown', event_id: 'plan-blocked', expected_revision: view.revision }],
  ] as const) {
    const res = await call(name, args)
    expect(res.isError, name).toBe(true)
    expect(JSON.stringify(res.content), name).toContain('只读计划模式')
  }

  // Exiting plan mode restores mutating tools cleanly.
  planActive = false
  expect(parsed(await call('avenlo_pet_stop', {}))).toBeNull()
})

it('returns self-repairable available pet IDs, valid actions, growth stages, and current revisions on pet tool errors (P0-1)', async () => {
  const { store, call } = await fixture(true)
  const firstView = store.view()
  store.rendererReadyFor(legacy, null, firstView.renderer.generation)
  const staged = await store.configure({
    growth: { enabled: true, stages: [{ id: 'grown', label: '成长', appearanceId: 'fish', appearanceVersion: '1' }] },
  }, firstView.revision, signal())
  const added = await store.addPet(legacy, '二号鱼', 0, signal())

  // 1) Missing pet_id in multi-pet mode lists available pet IDs + names with INVALID_ARGS info.
  const omitted = await call('avenlo_pet_get', {})
  expect(omitted.isError).toBe(true)
  expect(omitted.isError && omitted.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  const omittedText = JSON.stringify(omitted.content)
  expect(omittedText).toContain('avenlo-pet')
  expect(omittedText).toContain(added.petId)

  // 2) Unknown or malformed pet_id lists available pet IDs.
  const missing = await call('avenlo_pet_get', { pet_id: 'pet-not-found' })
  expect(missing.isError).toBe(true)
  expect(missing.isError && missing.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  expect(JSON.stringify(missing.content)).toContain(added.petId)

  const malformed = await call('avenlo_pet_get', { pet_id: 'bad id!' })
  expect(malformed.isError).toBe(true)
  expect(malformed.isError && malformed.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  expect(JSON.stringify(malformed.content)).toContain('avenlo-pet')

  // 3) Invalid action name lists valid actions; stale appearance_revision includes current appearance_revision.
  const appRev = store.view().appearance!.revision
  const badAction = await call('avenlo_pet_action', { pet_id: legacy, name: 'backflip', appearance_revision: appRev })
  expect(badAction.isError).toBe(true)
  const badActionText = JSON.stringify(badAction.content)
  expect(badActionText).toContain('wave')
  expect(badActionText).toContain('jump')

  const staleAction = await call('avenlo_pet_action', { pet_id: legacy, name: 'wave', appearance_revision: appRev + 9 })
  expect(staleAction.isError).toBe(true)
  expect(JSON.stringify(staleAction.content)).toContain(`current appearance_revision: ${String(appRev)}`)

  // 4) Stale expected_revision includes current revision; unknown stage lists available stages.
  const staleGrow = await call('avenlo_pet_grow', {
    pet_id: legacy, target_stage_id: 'grown', event_id: 'ev-stale', expected_revision: staged.revision + 5,
  })
  expect(staleGrow.isError).toBe(true)
  expect(JSON.stringify(staleGrow.content)).toContain(`current revision: ${String(staged.revision)}`)

  const badStage = await call('avenlo_pet_grow', {
    pet_id: legacy, target_stage_id: 'mega', event_id: 'ev-stage', expected_revision: staged.revision,
  })
  expect(badStage.isError).toBe(true)
  expect(JSON.stringify(badStage.content)).toContain('grown')
})
