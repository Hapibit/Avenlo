import type { PetState } from '../src/state.ts'
import { Context } from '@deepseek-ai/cordis'
import type { RemoteInvocation, PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type SessionController from '@deepseek-ai/dsh-api-session-controller'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload, writePetStatePayload } from '../src/store-runtime-views.ts'
import { PetFileOrganizer } from '../src/file-organizer.ts'
import { PetUiRemote } from '../src/remote.ts'
import { executePetRichInput } from '../src/remote-rich-input.ts'
import { TodoStore } from '../src/todo-store.ts'
import { TodoReminderLeases } from '../src/todo-reminder-lease.ts'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import type { PetId } from '../src/types.ts'
import { installMockPetLlm } from './test-llm-mock.ts'
declare module '@deepseek-ai/dsh-typert-protocol' { interface PrincipalMap { 'pet-test-guest': { readonly kind: 'pet-test-guest' } } }
const cleanups: (() => Promise<void>)[] = []
// Cordis反射层允许注册窄外部能力，并按fiber回收；这里只替换resolver，不声称构造完整SessionController。
function provideSessionResolver(ctx: Context, resolveAgent: SessionController['resolveAgent']): void {
  const capability: Pick<SessionController, 'resolveAgent'> = { resolveAgent }
  ctx.reflect.provide('sessionController', capability)
}
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); closeAllPetCoreDbs() })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-remote-'))
  cleanups.push(async () => { closeAllPetCoreDbs(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-remote-')) throw new Error('unexpected cleanup'); await rm(root, { recursive: true, force: true }) })
  const ctx = new Context(); cleanups.push(() => ctx.fiber.dispose())
  const dbPath = join(root, 'avenlo-core.sqlite')
  const life = new AbortController(), store = await PetStore.open(dbPath)
  const todos = new TodoStore(dbPath)
  const leases = new TodoReminderLeases(dbPath, todos)
  cleanups.push(async () => { life.abort(new Error('disposed')); todos.dispose(); leases.close(); await store.close() })
  const bare = new PetUiRemote(ctx, store, life.signal, todos, leases)
  const signal = new AbortController().signal
  const invocation = (owner: boolean): RemoteInvocation => ({
    request: { namespace: 'avenloPet', method: 'watch', args: {} }, service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('pet-test'), ctx, principal: owner ? { kind: 'owner' } : { kind: 'pet-test-guest' }, interactions: 'none', signal, dispose: async () => {} }, signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  })
  return {
    root, ctx, store, bare, owner: ctx.extend({ invocation: invocation(true) }).avenloPetUi,
    guest: ctx.extend({ invocation: invocation(false) }).avenloPetUi,
  }
}
it('limits personal todos to owner and persists CRUD', async () => {
  const { owner, guest } = await fixture(), signal = new AbortController().signal
  await expect(guest.listTodos(signal)).rejects.toThrow(/owner|拥有者/)
  await expect(guest.addTodo({ text: '拒绝', dueAt: null }, signal)).rejects.toThrow(/owner|拥有者/)
  const todo = await owner.addTodo({ text: '测试', dueAt: 1000 }, signal)
  await expect(guest.updateTodo(todo.id, { done: true }, todo.updatedAt, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(guest.removeTodo(todo.id, todo.updatedAt, signal)).rejects.toThrow(/owner|拥有者/)
  const completed = await owner.updateTodo(todo.id, { done: true }, todo.updatedAt, signal)
  expect(completed?.done).toBe(true)
  expect(await owner.listTodos(signal)).toHaveLength(1)
  expect(await owner.removeTodo(todo.id, completed!.updatedAt, signal)).toBe(1)
  expect(await owner.listTodos(signal)).toEqual([])
})
it('only allows the owner to confirm and synthesize a reminder', async () => {
  const { ctx, owner, guest } = await fixture(), signal = new AbortController().signal
  const todo = await owner.addTodo({ text: '测试', dueAt: 1000 }, signal)
  const synthesize = vi.fn(async () => Buffer.from([1, 2]))
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloReminderSpeech', { synthesize }])
  await expect(guest.acquireTodoReminder(todo, 60000, signal)).rejects.toThrow(/owner|拥有者/)
  const lease = await owner.acquireTodoReminder(todo, 60000, signal)
  expect(lease).not.toBeNull()
  await expect(guest.confirmTodoReminder(lease!, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(guest.synthesizeTodoReminder('提醒', signal)).rejects.toThrow(/owner|拥有者/)
  expect(await owner.validateTodoReminder(lease!, signal)).toBe(true)
  expect(await owner.confirmTodoReminder(lease!, signal)).toBe(true)
  expect(await owner.confirmTodoReminder(lease!, signal)).toBe(false)
  expect(await owner.synthesizeTodoReminder('提醒', signal)).toBe('AQI=')
  expect(synthesize).toHaveBeenCalledTimes(1)
})
it('requires an owner principal for frames, asset reads and all persistent changes', async () => {
  const { owner, guest, bare, store } = await fixture(), signal = new AbortController().signal
  const frame = await owner.watch(signal)[Symbol.asyncIterator]().next(); expect(frame.value).toMatchObject({ revision: 0, command: null })
  expect(() => guest.watch(signal)).toThrow(/owner|拥有者/)
  await expect(guest.configure({ enabled: true }, 0, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(bare.configure({ enabled: true }, 0, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(guest.asset('x', '1', 'idle', signal)).rejects.toThrow(/owner|拥有者/)
  expect(store.view().revision).toBe(0)
})
it('queries only the selected account provider and includes bonus wallets for the owner', async () => {
  const { ctx, owner, guest } = await fixture(), signal = new AbortController().signal
  let provider = 'deepseek-account'
  const getBalance = vi.fn().mockResolvedValue({ status: 'ready', value: [{ currency: 'CNY', balance: '2.10' }],
    bonusWallets: [{ currency: 'CNY', balance: '0.25' }] })
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', { currentSelection: () => ({ provider }) }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['deepseekAccount', { getBalance }])
  await expect(guest.queryBalance(signal)).rejects.toThrow(/owner|拥有者/)
  expect(await owner.queryBalance(signal)).toMatchObject({ ok: true, provider: 'deepseek-account', wallets: [
    { currency: 'CNY', recharge: '2.10', bonus: '0.25', total: '2.35' },
  ] })
  provider = 'deepseek-official'
  expect(await owner.queryBalance(signal)).toMatchObject({ ok: false, provider, reason: 'credential-missing' })
  expect(getBalance).toHaveBeenCalledTimes(1)
})
it('uses only the selected provider credential for an owner-triggered balance query', async () => {
  const { ctx, owner, guest } = await fixture(), signal = new AbortController().signal
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', { currentSelection: () => ({ provider: 'deepseek-official' }) }])
  const resolve = vi.fn(async (ref: string) => ref === 'DEEPSEEK_API_KEY' ? { value: 'synthetic-key' } : undefined)
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['credentials', { resolve }])
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ balance_infos: [
    { currency: 'CNY', total_balance: '3.00', granted_balance: '1.00', topped_up_balance: '2.00' },
  ] }), { status: 200 }))
  try {
    await expect(guest.queryBalance(signal)).rejects.toThrow(/owner|拥有者/)
    const result = await owner.queryBalance(signal)
    expect(result).toMatchObject({ ok: true, provider: 'deepseek-official', wallets: [{ currency: 'CNY', total: '3.00' }] })
    expect(resolve).toHaveBeenCalledExactlyOnceWith('DEEPSEEK_API_KEY')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(result)).not.toContain('synthetic-key')
  } finally { fetch.mockRestore() }
})
it('streams the owner pet collection and rejects guest additions or removals', async () => {
  const { owner, guest } = await fixture(), control = new AbortController()
  const stream = owner.watchPets(control.signal)[Symbol.asyncIterator]()
  const first = await stream.next()
  if (first.done) throw new Error('pet collection stream ended')
  expect(first.value).toMatchObject({ revision: 0, pets: [{ petId: 'avenlo-pet' }] })
  expect(() => guest.watchPets(control.signal)).toThrow(/owner|拥有者/)
  await expect(guest.addPet('avenlo-pet', '副宠', 0, control.signal)).rejects.toThrow(/owner|拥有者/)
  const created = await owner.addPet('avenlo-pet', '副宠', 0, control.signal)
  expect(created.petId).not.toBe('avenlo-pet')
  const changed = await stream.next()
  if (changed.done) throw new Error('pet collection stream ended after adding')
  expect(changed.value.pets).toHaveLength(2)
  await expect(guest.removePet(created.petId, changed.value.revision, control.signal)).rejects.toThrow(/owner|拥有者/)
  const removed = await owner.removePet(created.petId, changed.value.revision, control.signal)
  expect(removed.pets).toHaveLength(1)
  control.abort()
})
it('routes owner settings and subscriptions to the exact pet without exposing another pet to guests', async () => {
  const { owner, guest } = await fixture(), control = new AbortController()
  const added = await owner.addPet('avenlo-pet', '副宠', 0, control.signal)
  const primary = owner.watchPet('avenlo-pet', control.signal)[Symbol.asyncIterator]()
  const secondary = owner.watchPet(added.petId, control.signal)[Symbol.asyncIterator]()
  expect((await primary.next()).value).toMatchObject({ profile: { name: '大肥鱼' } })
  const initial = await secondary.next()
  if (initial.done) throw new Error('secondary stream ended')
  await expect(guest.configurePet(added.petId, { profile: { name: '无权' } }, initial.value.revision, control.signal)).rejects.toThrow(/owner|拥有者/)
  await owner.configurePet(added.petId, { profile: { name: '副宠已改' } }, initial.value.revision, control.signal)
  expect((await secondary.next()).value).toMatchObject({ profile: { name: '副宠已改' } })
  await expect(owner.configurePet('missing', { enabled: true }, 0, control.signal)).rejects.toThrow(/unknown|不存在/)
  control.abort()
})
it('lets an owner detach a deleted pet without affecting surviving pet state', async () => {
  const { owner, guest } = await fixture(), signal = new AbortController().signal
  const added = await owner.addPet('avenlo-pet', '待删除', 0, signal)
  await owner.removePet(added.petId, added.collection.revision, signal)
  expect(await owner.rendererPetDetached(added.petId, 1, signal)).toBeNull()
  expect((await owner.watchPet('avenlo-pet', signal)[Symbol.asyncIterator]().next()).value).toMatchObject({ profile: { name: '大肥鱼' } })
  await expect(guest.rendererPetDetached(added.petId, 1, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(owner.rendererPetDetached('__proto__', 1, signal)).rejects.toThrow(/invalid|identity|id/i)
})
it('keeps a deleted pet stream cancellable until its window is retired', async () => {
  const { owner } = await fixture(), control = new AbortController()
  const added = await owner.addPet('avenlo-pet', '待删除', 0, control.signal)
  const stream = owner.watchPet(added.petId, control.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toMatchObject({ profile: { name: '待删除' } })
  const waiting = stream.next()
  await owner.removePet(added.petId, added.collection.revision, control.signal)
  control.abort(new Error('pet-window-retired'))
  await expect(waiting).rejects.toThrow(/pet-window-retired/)
  expect(await owner.rendererPetDetached(added.petId, 1, new AbortController().signal)).toBeNull()
})
it('streams committed updates and aborts waiting frames without another write', async () => {
  const { owner } = await fixture(), control = new AbortController(), stream = owner.watch(control.signal)[Symbol.asyncIterator]()
  const first = await stream.next()
  if (first.done) throw new Error('pet stream ended before initial view')
  expect(first.value.revision).toBe(0)
  await owner.configure({ placement: { x: 10, y: 20, width: 200, height: 200 } }, 0, control.signal)
  const next = await stream.next()
  if (next.done) throw new Error('pet stream ended before changed view')
  expect(next.value.placement.x).toBe(10)
  const waiting = stream.next(); control.abort(new Error('frame-aborted'))
  await expect(waiting).rejects.toThrow(/frame-aborted/)
})
it('rejects an aborted owner mutation before any durable revision change', async () => {
  const { owner, store } = await fixture(), control = new AbortController(); control.abort(new Error('cancelled'))
  await expect(owner.configure({ enabled: true }, 0, control.signal)).rejects.toThrow(/cancelled/)
  expect(store.view().revision).toBe(0)
})

async function routingFixture() {
  const fixtureValue = await fixture()
  await mountAgentLoopTestDependencies(fixtureValue.ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await fixtureValue.ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  class Adapter extends LlmAdapter {
    readonly requests: GenerateOptions[] = []
    onStream: ((request: GenerateOptions) => Promise<string | null> | string | null) | undefined
    override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      this.requests.push(request)
      const text = this.onStream !== undefined ? await this.onStream(request) : 'synthetic pet input reply'
      if (text === null) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const adapter = new Adapter()
  fixtureValue.ctx.llm.registerAdapter(['pet-route-test'], adapter)
  const loop = await mountAgentLoopTestHarness(fixtureValue.ctx)
  const create = (id: ReturnType<typeof SessionId>) => loop.create(id, { provider: 'pet-route-test', model: 'pet-route-test' })
  return { ...fixtureValue, create, adapter }
}

it('routes a manual whisper through the owner root session to only the requested pet', async () => {
  const { ctx, owner, guest, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('whisper-remote-root')
  const agent = await create(id)
  const listeners = [
    ctx.on('agent/inbox/claimed', ({ agent: subject, message, turn }) => { store.observeWhisperClaim(subject, message, turn) }, { global: true }),
    ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => { store.observeWhisperDiscard(subject, message) }, { global: true }),
    ctx.on('session/event', (session, event) => { store.observeWhisperSessionEvent(session, event) }, { global: true }),
  ]
  cleanups.push(async () => { for (const off of listeners) off() })
  const declaration = JSON.stringify({ id: 'whisper-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await expect(guest.requestWhisper('avenlo-pet', id, 'whisper-remote', undefined, signal)).rejects.toThrow(/owner|拥有者/)
  const stream = owner.watchWhisper('avenlo-pet', signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toBeNull()
  expect(await owner.requestWhisper('avenlo-pet', id, 'whisper-remote', undefined, signal)).toEqual({ queued: true, requestId: 'whisper-remote' })
  expect((await stream.next()).value).toMatchObject({ petId: 'avenlo-pet', sessionId: id, requestId: 'whisper-remote', text: 'synthetic pet input reply' })
  expect(agent.session.snapshotEvents()).toEqual([])
  expect(await owner.requestWhisper('avenlo-pet', id, 'whisper-remote', undefined, signal)).toEqual({ queued: true, requestId: 'whisper-remote' })
  await expect(owner.requestWhisper('different-pet', id, 'whisper-remote', undefined, signal)).rejects.toThrow(/identity|身份/)
  expect(agent.session.snapshotEvents()).toEqual([])
  await expect(owner.requestWhisper('avenlo-pet', id, 'whisper-remote', '不存在的图片', signal)).rejects.toThrow(/image|图片/)
  const cancelled = new AbortController()
  cancelled.abort(new Error('image-cancelled'))
  await expect(owner.requestWhisper('avenlo-pet', id, 'cancelled-image', '可爱', cancelled.signal)).rejects.toThrow('image-cancelled')
  expect(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-pet-whisper' && event.data.source.requestId === 'cancelled-image')).toBe(false)
  await expect(owner.requestWhisper('avenlo-pet', id, 'whisper-remote', '可爱', signal)).rejects.toThrow(/identity|身份/)
  expect(await owner.requestWhisper('avenlo-pet', id, 'image-request', '可爱', signal)).toEqual({ queued: true, requestId: 'image-request' })
  expect((await stream.next()).value).toMatchObject({ requestId: 'image-request' })
  expect(agent.session.snapshotEvents()).toEqual([])
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'normal conversation' }] }))
  await agent.whenIdle()
  const normalRequest = JSON.stringify(adapter.requests.at(-1)?.messages)
  expect(normalRequest).toContain('normal conversation')
  expect(normalRequest).not.toContain('配图名称')
  expect(normalRequest).not.toContain('synthetic pet input reply')
})

it('discards a canceled transient whisper result without changing Session history', async () => {
  const { owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('cancel-transient-root')
  const agent = await create(id)
  let finish!: (result: string | null) => void
  let observedSignal: AbortSignal | undefined
  adapter.onStream = (req) => {
    observedSignal = req.signal
    return new Promise((resolve) => { finish = resolve })
  }
  const declaration = JSON.stringify({ id: 'whisper-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await owner.requestWhisper('avenlo-pet', id, 'cancel-transient', undefined, signal)
  await vi.waitFor(() => { expect(observedSignal).toBeDefined() })
  expect(owner.cancelWhisper('avenlo-pet', 'cancel-transient', signal)).toBe(true)
  expect(observedSignal?.aborted).toBe(true)
  finish('late result')
  await Promise.resolve()
  await Promise.resolve()
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  expect(agent.session.snapshotEvents()).toEqual([])
})

it('clears an unavailable transient whisper without writing Session history', async () => {
  const { owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('unavailable-transient-root')
  const agent = await create(id)
  const generate = vi.fn(async () => null)
  adapter.onStream = () => generate()
  const declaration = JSON.stringify({ id: 'whisper-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await owner.requestWhisper('avenlo-pet', id, 'unavailable-transient', undefined, signal)
  await vi.waitFor(() => { expect(generate).toHaveBeenCalledOnce() })
  await vi.waitFor(() => { expect(owner.cancelWhisper('avenlo-pet', 'unavailable-transient', signal)).toBe(false) })
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  expect(agent.session.snapshotEvents()).toEqual([])
})

it('publishes an enabled automatic whisper without writing the Session and gates another tick', async () => {
  const { owner, store, create } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('automatic-root')
  const agent = await create(id)
  const declaration = JSON.stringify({ id: 'auto-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({
    enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } },
  }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  const stream = owner.watchWhisper('avenlo-pet', signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toBeNull()
  expect(await owner.requestAutomaticWhisper('avenlo-pet', id, 'auto-first', signal)).toEqual({ queued: true, requestId: 'auto-first' })
  await vi.waitFor(() =>{  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({ requestId: 'auto-first', sessionId: id, text: 'synthetic pet input reply' }) })
  expect(agent.session.snapshotEvents()).toEqual([])
  await expect(owner.requestAutomaticWhisper('avenlo-pet', id, 'auto-second', signal)).rejects.toThrow(/unavailable|暂不可用/)
  expect(agent.session.snapshotEvents()).toEqual([])
})

it.each(['silent', 'proactivity'] as const)('drops pending automatic chatter when the owner changes %s', async (setting) => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, sessionId = SessionId('automatic-owner-revocation')
  const agent = await create(sessionId)
  let suppress = false
  ctx.reflect.provide('avenloCompanion', {
    snapshotFor: (id: string) => ({
      posture: { silent: suppress && setting === 'silent' && id === sessionId },
      persona: { style: { proactivity: suppress && setting === 'proactivity' ? 0 : 60 } },
    }),
  })
  const generated = Promise.withResolvers<string>()
  const generate = vi.fn<() => Promise<string>>().mockReturnValueOnce(generated.promise)
  adapter.onStream = () => generate()
  const commit = vi.spyOn(store, 'commitAutomaticWhisper')
  const declaration = JSON.stringify({
    id: 'auto-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }],
  })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } } },
    store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)

  await owner.requestAutomaticWhisper('avenlo-pet', sessionId, 'queued-before-revocation', signal)
  await vi.waitFor(() => { expect(generate).toHaveBeenCalledOnce() })
  suppress = true
  generated.resolve('迟到的自动短句')
  await vi.waitFor(() => { expect(commit).toHaveBeenCalledOnce() })
  await expect(commit.mock.results[0]?.value).resolves.toBe(false)
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  expect(agent.session.snapshotEvents()).toEqual([])

  generate.mockResolvedValueOnce('用户主动请求的短句')
  await owner.requestWhisper('avenlo-pet', sessionId, 'manual-request', undefined, signal)
  await vi.waitFor(() => {
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({ text: '用户主动请求的短句' })
  })
})

it('keeps automatic chatter distinct per live Session across switches and skip markers', async () => {
  const { root, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('repeat-whisper-root')
  const agent = await create(id)
  const otherId = SessionId('other-whisper-root')
  const other = await create(otherId)
  const capturedPrompts: string[] = []
  const scriptedReplies = ['今天也记得喝水呀！', '窗外的云散开啦。', '[SKIP]', '今天也记得喝水呀。']
  adapter.onStream = (req) => {
    capturedPrompts.push(JSON.stringify(req.messages))
    return scriptedReplies.shift() ?? '兜底'
  }
  const commit = vi.spyOn(store, 'commitAutomaticWhisper')
  const declaration = JSON.stringify({ id: 'auto-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true, profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } } },
    store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)

  const allowNextTick = () => {
    const now = Date.now()
    const db = openPetCoreDb(join(root, 'avenlo-core.sqlite'))
    const payload = JSON.stringify({
      token: 'expired-test-lease', observedAt: now - 2, expiresAt: now - 1, nextEligibleAt: now - 1,
    })
    db.withImmediateTx((tx) => {
      tx.prepare(
        `INSERT INTO pet_leases (lease_key, token, expires_at, payload_json)
         VALUES ('automatic-whisper', 'expired-test-lease', ?, ?)
         ON CONFLICT(lease_key) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at, payload_json = excluded.payload_json`,
      ).run(now - 1, payload)
    })
  }
  const expectCommit = async (index: number, published: boolean) => {
    await vi.waitFor(() => { expect(commit).toHaveBeenCalledTimes(index + 1) })
    await expect(commit.mock.results[index]?.value).resolves.toBe(published)
  }

  await owner.requestAutomaticWhisper('avenlo-pet', id, 'initial-line', signal)
  await expectCommit(0, true)
  allowNextTick()
  await owner.requestAutomaticWhisper('avenlo-pet', otherId, 'other-line', signal)
  await expectCommit(1, true)
  expect(capturedPrompts[1]).not.toContain('今天也记得喝水呀')
  allowNextTick()
  await owner.requestAutomaticWhisper('avenlo-pet', id, 'skipped-line', signal)
  await expectCommit(2, false)
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  allowNextTick()
  await owner.requestAutomaticWhisper('avenlo-pet', id, 'repeat-line', signal)
  await expectCommit(3, false)
  expect(capturedPrompts[3]).toContain('今天也记得喝水呀')
  expect(capturedPrompts[3]).not.toContain('窗外的云散开啦')
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
  expect(agent.session.snapshotEvents()).toEqual([])
  expect(other.session.snapshotEvents()).toEqual([])
})

it('uses bounded visible history while memory injection is disabled', async () => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('context-transient-root')
  const agent = await create(id)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'recent visible topic' }] }))
  await agent.whenIdle()
  const before = agent.session.snapshotEvents()
  let finish!: (result: string) => void
  const capturedPrompts: string[] = []
  const generate = vi.fn((req: GenerateOptions) => {
    capturedPrompts.push(JSON.stringify(req.messages))
    return new Promise<string>((resolve) => { finish = resolve })
  })
  adapter.onStream = req => generate(req)
  let approved = true
  const memory = { search: vi.fn(() => [{ id: 'm1', category: 'user_fact', text: 'approved fact' }]), validate: vi.fn(() => approved) }
  ctx.reflect.provide('avenloMemoryRead', memory)
  const declaration = JSON.stringify({ id: 'whisper-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await owner.requestWhisper('avenlo-pet', id, 'memory-revoked', undefined, signal)
  expect(memory.search).not.toHaveBeenCalled()
  await vi.waitFor(() => { expect(generate).toHaveBeenCalledOnce() })
  expect(capturedPrompts[0]).toContain('recent visible topic')
  expect(capturedPrompts[0]).not.toContain('approved fact')
  approved = false
  finish('safe recent reply')
  await vi.waitFor(() => { expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({ text: 'safe recent reply' }) })
  expect(agent.session.snapshotEvents()).toEqual(before)
})

it('keeps a live root on its existing route without invoking cold Session resolution', async () => {
  const { ctx, owner, store, create } = await routingFixture(), id = SessionId('already-live')
  const agent = await create(id), resolveAgent = vi.fn<SessionController['resolveAgent']>()
  provideSessionResolver(ctx, resolveAgent)
  await owner.sendInput(id, '同一原会话输入', 'live-input', new AbortController().signal)
  await agent.whenIdle()
  expect(resolveAgent).not.toHaveBeenCalled()
  expect(store.view().boundSessionId).toBeNull()
  expect(agent.session.snapshotEvents().some(event => event.type === 'user/message'
    && event.data.source.kind === 'avenlo-pet' && event.data.source.sessionId === id)).toBe(true)
})

it('uses the official resolver for a cold Session and queues input on that exact root without persisting a binding', async () => {
  const { ctx, owner, store, create } = await routingFixture(), id = SessionId('persisted-cold')
  const resolveAgent = vi.fn<SessionController['resolveAgent']>().mockImplementation(async requested => ({ agent: await create(requested) }))
  provideSessionResolver(ctx, resolveAgent)
  await owner.sendInput(id, '恢复后仍回原会话', 'cold-input', new AbortController().signal)
  const agent = ctx.agents.list().find(row => row.session.id === id)!
  await agent.whenIdle()
  expect(resolveAgent).toHaveBeenCalledExactlyOnceWith(id)
  expect(store.view().boundSessionId).toBeNull()
  expect(ctx.agents.list().filter(a => a.session.header.origin !== 'subagent')).toEqual([agent])
  expect(agent.session.snapshotEvents().some(event => event.type === 'user/message'
    && event.data.source.kind === 'avenlo-pet' && event.data.source.requestId === 'cold-input'
    && event.data.source.sessionId === id)).toBe(true)
})

it('preserves official resolution errors and refuses a returned delegated Agent', async () => {
  const { ctx, owner, store, create } = await routingFixture(), id = SessionId('cold-denied')
  const refusal = new RemoteError('session/not-found', 'resolver-refused', { sessionId: id })
  const resolveAgent = vi.fn<SessionController['resolveAgent']>().mockResolvedValueOnce({ error: refusal })
  provideSessionResolver(ctx, resolveAgent)
  await expect(owner.sendInput(id, '不得入队', 'cold-denied-input', new AbortController().signal)).rejects.toBe(refusal)
  const parent = await create(SessionId('parent-root'))
  const child = await ctx.agents.create({
    sessionId: id,
    meta: { parentSession: parent.session.id, origin: 'subagent' },
    agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
  })
  try {
    resolveAgent.mockResolvedValueOnce({ agent: child.agent })
    await expect(owner.sendInput(id, '不得入队', 'cold-child-input', new AbortController().signal)).rejects.toThrow(/root|主会话/)
    expect(store.view().boundSessionId).toBeNull()
  } finally { await child.dispose() }
})

it('cancels a cold resolver wait before sendInput can enqueue input', async () => {
  const { ctx, owner, store, create } = await routingFixture(), id = SessionId('cold-cancel-sendInput')
  const before = store.view()
  let entered!: () => void, resume!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const resumeGate = new Promise<void>((resolve) => { resume = resolve })
  const resolveAgent = vi.fn<SessionController['resolveAgent']>().mockImplementation(async (requested) => { entered(); await resumeGate; return { agent: await create(requested) } })
  provideSessionResolver(ctx, resolveAgent)
  const controller = new AbortController(), reason = new Error('cancelled-cold-resolution')
  const request = owner.sendInput(id, '不得入队', 'cancelled-request', controller.signal)
  const outcome = request.then(value => ({ value }), (error: unknown) => ({ error }))
  // 提前拒绝也应立即暴露给断言，不能把反例挂在尚未到达的解析门上。
  await Promise.race([enteredGate, outcome])
  controller.abort(reason); resume()
  expect(await outcome).toMatchObject({ error: reason })
  expect(store.view()).toEqual(before)
  for (const agent of ctx.agents.list()) expect(agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-pet')).toBe(false)
})

it.each(['cold', 'child'] as const)('confirms physical readiness for a %s session without resolving it or granting session authority', async (kind) => {
  const { ctx, owner, store, create } = await routingFixture(), id = SessionId(`carrier-${kind}`)
  let disposeChild: (() => Promise<void>) | undefined
  if (kind === 'child') {
    const parent = await create(SessionId('carrier-parent'))
    const child = await ctx.agents.create({
      sessionId: id,
      meta: { parentSession: parent.session.id, origin: 'subagent' },
      agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
    })
    disposeChild = () => child.dispose()
  }
  try {
    const declaration = JSON.stringify({ id: 'carrier-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, new AbortController().signal)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', new AbortController().signal)
    await store.configure({ enabled: true }, store.view().revision, new AbortController().signal)
    const resolveAgent = vi.fn<SessionController['resolveAgent']>()
    provideSessionResolver(ctx, resolveAgent)
    const view = owner.rendererReady(id, store.view().renderer.generation, new AbortController().signal)
    expect(view.renderer.ready).toBe(true)
    expect(resolveAgent).not.toHaveBeenCalled()
    const receipt = await owner.play('idle', view.appearance!.revision, new AbortController().signal)
    expect(receipt).toMatchObject({ sessionId: 'avenlo-pet-owner', name: 'idle', status: 'accepted' })
    expect(resolveAgent).not.toHaveBeenCalled()
  } finally { await disposeChild?.() }
})

it('accepts an owner-local play without resolving any Session and stop stays local', async () => {
  const { ctx, owner, store } = await routingFixture()
  const declaration = JSON.stringify({ id: 'play-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, new AbortController().signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', new AbortController().signal)
  await store.configure({ enabled: true }, store.view().revision, new AbortController().signal)
  const resolveAgent = vi.fn<SessionController['resolveAgent']>()
  provideSessionResolver(ctx, resolveAgent)
  const view = owner.rendererReady(null, store.view().renderer.generation, new AbortController().signal)
  expect(resolveAgent).not.toHaveBeenCalled()
  expect(owner.stop(new AbortController().signal)).toBeNull()
  expect(resolveAgent).not.toHaveBeenCalled()
  const receipt = await owner.play('idle', view.appearance!.revision, new AbortController().signal)
  expect(receipt).toMatchObject({ sessionId: 'avenlo-pet-owner', name: 'idle', status: 'accepted', rendererTerminalReported: false })
  expect(resolveAgent).not.toHaveBeenCalled()
  expect(ctx.agents.list()).toEqual([])
})

it('rejects pet input without the official history reader while settings remain available', async () => {
  const { owner, store } = await fixture(), id = SessionId('no-reader')
  await expect(owner.sendInput(id, '不得入队', 'no-reader-input', new AbortController().signal)).rejects.toThrow(/NO_PROVIDER/)
  await owner.configure({ enabled: false }, store.view().revision, new AbortController().signal)
  expect(store.view().enabled).toBe(false)
})

it('deduplicates a logged request through the real asynchronous reader when no in-process request exists', async () => {
  const { owner, create } = await routingFixture(), id = SessionId('historical-input')
  const agent = await create(id)
  agent.followup(createUserMessage({
    source: { kind: 'avenlo-pet', sessionId: id, requestId: 'already-logged' },
    content: [{ type: 'text', text: '已入历史的输入' }],
  }))
  await agent.whenIdle()
  const count = agent.session.snapshotEvents().length
  await owner.sendInput(id, '已入历史的输入', 'already-logged', new AbortController().signal)
  await agent.whenIdle()
  expect(agent.session.snapshotEvents()).toHaveLength(count)
})

function updateExternalPet(path: string, name: string): void {
  const db = openPetCoreDb(path)
  const raw = readPetStatePayload(db)
  if (raw === undefined) throw new Error('Missing pet_state row in persistence fixture')
  const state = JSON.parse(raw) as { revision: number; pets: Record<string, PetState> }
  const pet = state.pets['avenlo-pet']
  if (pet === undefined) throw new Error('Missing default pet in persistence fixture')
  pet.profile.name = name
  pet.revision++
  writePetStatePayload(db, state.revision, JSON.stringify(state))
}

it('keeps the collection watch alive while an external commit is awaiting refresh', async () => {
  const { root, owner, store } = await fixture(), control = new AbortController()
  const candidate = await owner.importBuiltinPetAppearance('avenlo-pet', 0, control.signal)
  await owner.confirmPetAppearance('avenlo-pet', candidate.pendingAppearance!.requestId, true, '', control.signal)
  expect(store.view().appearance?.actions).toHaveLength(115)
  const stream = owner.watchPets(control.signal)[Symbol.asyncIterator]()
  await stream.next()
  const next = stream.next()
  store.rendererDetached(store.view().renderer.generation)
  updateExternalPet(join(root, 'avenlo-core.sqlite'), '外部更新')
  const result = await next
  expect(result.done).toBe(false)
  if (!result.done) expect(result.value.pets[0]?.name).toBe('外部更新')
  control.abort()
}, 30_000)

it('propagates cancellation and invalid external collection data during fresh reads', async () => {
  const { root, store } = await fixture()
  const control = new AbortController()
  control.abort(new Error('test cancellation'))
  await expect(store.readCollectionView(control.signal)).rejects.toThrow('test cancellation')
  writePetStatePayload(openPetCoreDb(join(root, 'avenlo-core.sqlite')), 1, '{invalid')
  await expect(store.readCollectionView(new AbortController().signal)).rejects.toThrow()
})

it('reconciles external changes before opening a pet watch and detaching its renderer', async () => {
  const { root, owner } = await fixture(), control = new AbortController()
  const path = join(root, 'avenlo-core.sqlite')
  updateExternalPet(path, '外部一')
  const stream = owner.watchPet('avenlo-pet', control.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toMatchObject({ profile: { name: '外部一' } })
  updateExternalPet(path, '外部二')
  expect(await owner.rendererPetDetached('avenlo-pet', 1, control.signal)).toMatchObject({ profile: { name: '外部二' } })
  control.abort()
})

it('reconciles a changed pet before a waiting watch emits its next view', async () => {
  const { root, owner, store } = await fixture(), control = new AbortController()
  const stream = owner.watchPet('avenlo-pet', control.signal)[Symbol.asyncIterator]()
  await stream.next()
  const next = stream.next()
  store.rendererDetached(store.view().renderer.generation)
  updateExternalPet(join(root, 'avenlo-core.sqlite'), '新帧')
  expect((await next).value).toMatchObject({ profile: { name: '新帧' } })
  control.abort()
})

it('reconciles the pet before reading the whisper without a separate collection check', async () => {
  const { root, store, owner } = await fixture(), control = new AbortController()
  updateExternalPet(join(root, 'avenlo-core.sqlite'), '碎碎念更新')
  const collectionRead = vi.spyOn(store, 'readCollectionView')
  const stream = owner.watchWhisper('avenlo-pet', control.signal)[Symbol.asyncIterator]()
  expect((await stream.next()).value).toBeNull()
  expect(collectionRead).not.toHaveBeenCalled()
  expect(store.view().profile.name).toBe('碎碎念更新')
  collectionRead.mockRestore()
  control.abort()
})

it('keeps a removed pet whisper watch pending until cancellation', async () => {
  const { owner } = await fixture(), control = new AbortController()
  const created = await owner.addPet('avenlo-pet', '待删除', 0, control.signal)
  await owner.removePet(created.petId, created.collection.revision, control.signal)
  const stream = owner.watchWhisper(created.petId, control.signal)[Symbol.asyncIterator]()
  const next = stream.next()
  control.abort(new Error('whisper cancelled'))
  await expect(next).rejects.toThrow('whisper cancelled')
})

it('excludes a legacy whisper turn and its assistant output from transient recent context', async () => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('synthetic-legacy-whisper')
  const agent = await create(id), petId = brandString<import('../src/types.ts').PetId>('avenlo-pet')
  agent.followup(createUserMessage({ source: { kind: 'avenlo-pet-whisper', petId, sessionId: id, requestId: 'legacy-request' },
    content: [{ type: 'text', text: 'LEGACY_PRIVATE_WHISPER' }] }))
  await agent.whenIdle()
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'CURRENT_HUMAN_TOPIC' }] }))
  await agent.whenIdle()
  const before = await ctx.sessionQuery.listEvents(id)
  const raw = await ctx.sessionQuery.readEvent({ sessionId: id, seq: (agent.session.seq - 1) as import('@deepseek-ai/dsh-session').SessionSeq, before: Math.min(50, agent.session.seq - 1) }, signal)
  expect(raw.events.some(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-pet-whisper'
    && event.data.content.some(block => block.type === 'text' && block.text === 'LEGACY_PRIVATE_WHISPER'))).toBe(true)
  const legacyIndex = raw.events.findIndex(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-pet-whisper')
  const legacyTurnStart = raw.events.slice(0, legacyIndex).findLast(event => event.type === 'turn/start')
  if (legacyTurnStart?.type !== 'turn/start') throw new Error('synthetic legacy turn missing')
  expect(raw.events.some(event => event.type === 'assistant/message' && event.data.turn === legacyTurnStart.data.turn
    && event.data.message.content.some(block => block.type === 'text' && block.text === 'synthetic pet input reply'))).toBe(true)
  const capturedPrompts: string[] = []
  const generate = vi.fn((req: GenerateOptions) => {
    capturedPrompts.push(JSON.stringify(req.messages))
    return '临时回复'
  })
  adapter.onStream = req => generate(req)
  const declaration = JSON.stringify({ id: 'history-test', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await owner.requestWhisper('avenlo-pet', id, 'new-whisper', undefined, signal)
  await vi.waitFor(() => { expect(generate).toHaveBeenCalledOnce() })
  const prompt = capturedPrompts[0]!
  expect(prompt).toContain('CURRENT_HUMAN_TOPIC')
  expect(prompt).not.toContain('LEGACY_PRIVATE_WHISPER')
  expect(prompt).not.toContain('synthetic pet input reply')
  await vi.waitFor(() => { expect(store.whisperFor(petId)).toMatchObject({ text: '临时回复' }) })
  expect(await ctx.sessionQuery.listEvents(id)).toEqual(before)
})

it('explicitly constructs whisper system prompt with companion persona and enforces incognito privacy isolation', async () => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal, id = SessionId('whisper-persona-context-root')
  let lens: 'full' | 'workspace' | 'incognito' = 'full'
  ctx.reflect.provide('avenloMemoryContext', {
    getSessionLens: () => lens,
  })
  ctx.reflect.provide('avenloCompanion', {
    silent: () => false,
    snapshotFor: () => ({
      persona: { name: '大肥鱼', description: '个性化AI搭子' },
      growth: [{ id: 'g-priv', text: '记住主人深夜习惯' }],
      mood: { label: '开心' },
    }),
    relationshipSummary: () => ({ stageLabel: '亲密老友', toneHint: '私密撒娇口吻' }),
    ambientNow: () => ({
      activity: '晒太阳',
      summary: '在窗边晒太阳',
      resting: 'awake',
      duePromises: ['今晚一起早睡'],
    }),
  })
  const agent = await create(id)
  const declaration = JSON.stringify({ id: 'persona-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)
  await owner.requestWhisper('avenlo-pet', id, 'persona-whisper', undefined, signal)
  await vi.waitFor(() => {
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({
      requestId: 'persona-whisper',
      text: 'synthetic pet input reply',
    })
  })
  expect(adapter.requests).toHaveLength(1)
  expect(adapter.requests[0]?.system).toContain('大肥鱼')
  expect(adapter.requests[0]?.system).toContain('个性化AI搭子')
  expect(adapter.requests[0]?.system).toContain('亲密老友')
  expect(JSON.stringify(adapter.requests[0]?.messages[0])).toContain('在窗边晒太阳')
  expect(JSON.stringify(adapter.requests[0]?.messages[0])).toContain('今晚一起早睡')
  expect(agent.session.snapshotEvents()).toEqual([])

  // Switching to workspace strips private relationship/growth/duePromises while keeping neutral persona & ambient
  lens = 'workspace'
  await owner.requestWhisper('avenlo-pet', id, 'persona-whisper-workspace', undefined, signal)
  await vi.waitFor(() => {
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({
      requestId: 'persona-whisper-workspace',
      text: 'synthetic pet input reply',
    })
  })
  expect(adapter.requests).toHaveLength(2)
  expect(adapter.requests[1]?.system).toContain('个性化AI搭子')
  expect(adapter.requests[1]?.system).not.toContain('亲密老友')
  expect(adapter.requests[1]?.system).not.toContain('记住主人深夜习惯')
  expect(JSON.stringify(adapter.requests[1]?.messages[0])).toContain('在窗边晒太阳')
  expect(JSON.stringify(adapter.requests[1]?.messages[0])).not.toContain('今晚一起早睡')

  // Switching to incognito strips persona, ambient, and recent history from manual whispers
  lens = 'incognito'
  await owner.requestWhisper('avenlo-pet', id, 'persona-whisper-incognito', undefined, signal)
  await vi.waitFor(() => {
    expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toMatchObject({
      requestId: 'persona-whisper-incognito',
      text: 'synthetic pet input reply',
    })
  })
  expect(adapter.requests).toHaveLength(3)
  expect(adapter.requests[2]?.system).not.toContain('个性化AI搭子')
  expect(adapter.requests[2]?.system).not.toContain('亲密老友')
  expect(JSON.stringify(adapter.requests[2]?.messages[0])).not.toContain('在窗边晒太阳')
})

it('aborts an in-flight whisper generation when the session turn ends with aborted', async () => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal
  const id = SessionId('whisper-aborted-turn-root')
  const agent = await create(id)
  const off = ctx.on('session/event', (session, event) => { store.observeWhisperSessionEvent(session, event) }, { global: true })
  cleanups.push(async () => { off() })

  let turnStarted!: () => void
  const startedGate = new Promise<void>((resolve) => { turnStarted = resolve })
  vi.spyOn(adapter, 'stream').mockImplementationOnce(async function* (request) {
    adapter.requests.push(request)
    turnStarted()
    await new Promise<void>((_resolve, reject) => {
      if (request.signal?.aborted) { reject(new Error('test: request aborted', { cause: request.signal.reason })); return }
      request.signal?.addEventListener('abort', () => { reject(new Error('test: request aborted', { cause: request.signal?.reason })) }, { once: true })
    })
    yield { type: 'finish', reason: { kind: 'stop' } }
  })

  let capturedSignal: AbortSignal | undefined
  let releaseGenerate!: () => void
  const gate = new Promise<void>((resolve) => { releaseGenerate = resolve })
  adapter.onStream = async (request) => {
    capturedSignal = request.signal
    await gate
    return request.signal?.aborted ? null : '不应播出的半截话'
  }

  const declaration = JSON.stringify({ id: 'abort-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)

  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始一个真实轮次' }] }))
  await startedGate

  await owner.requestWhisper('avenlo-pet', id, 'abort-req', undefined, signal)
  await vi.waitFor(() =>{  expect(capturedSignal).toBeDefined() })
  expect(capturedSignal?.aborted).toBe(false)

  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
  expect(capturedSignal?.aborted).toBe(true)
  releaseGenerate()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(store.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
})

it('projects each confirmed explicit sleep, waking and feeding action once to the active root companion', async () => {
  const { ctx, owner, guest, store, create } = await routingFixture()
  const signal = new AbortController().signal
  const session = SessionId('pet-interaction-root')
  await create(session)
  const recordPetInteraction = vi.fn((_session: SessionId, _action: string, _signal: AbortSignal) => Promise.resolve(true))
  ctx.reflect.provide('avenloCompanion', { recordPetInteraction })
  const declaration = JSON.stringify({
    id: 'pet-interactions', version: '1', actions: [
      { name: 'idle', file: 'idle.webm', role: 'idle' },
      { name: 'meal', file: 'meal.webm', role: 'action', pool: 'baifan' },
    ],
  })
  const pending = await store.importAppearance(
    declaration, ['idle.webm', 'meal.webm'].map(path => ({ path, dataBase64: 'YQ==' })), 0, signal,
  )
  if (!pending.pendingAppearance) throw new Error('missing candidate')
  await store.confirmAppearance(pending.pendingAppearance.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  const generation = store.view().renderer.generation
  const pet = 'avenlo-pet'
  const ready = owner.rendererPetReady(pet, null, generation, signal)
  await expect(guest.recordPetSleep(pet, session, generation, 1, true, signal)).rejects.toThrow(/owner|拥有者/u)
  await expect(owner.recordPetSleep(pet, session, generation - 1, 1, true, signal)).resolves.toBe(false)
  await expect(owner.recordPetSleep(pet, session, generation, 1, true, signal)).resolves.toBe(true)
  await expect(owner.recordPetSleep(pet, session, generation, 1, true, signal)).resolves.toBe(false)
  await expect(owner.recordPetSleep(pet, session, generation, 2, false, signal)).resolves.toBe(true)
  if (!ready.appearance) throw new Error('missing activated appearance')
  const action = await owner.playPet(pet, 'meal', ready.appearance.revision, signal)
  await expect(owner.recordPetFeeding(pet, session, generation, action.playbackId, signal)).resolves.toBe(false)
  for (const status of ['playing', 'ended'] as const) expect(owner.reportPet(pet, { ...action, status }, signal)).toBe('ok')
  await expect(owner.recordPetFeeding(pet, session, generation, action.playbackId, signal)).resolves.toBe(true)
  await expect(owner.recordPetFeeding(pet, session, generation, action.playbackId, signal)).resolves.toBe(false)
  const sessionlessAction = await owner.playPet(pet, 'meal', ready.appearance.revision, signal)
  for (const status of ['playing', 'ended'] as const) expect(owner.reportPet(pet, { ...sessionlessAction, status }, signal)).toBe('ok')
  await expect(owner.recordPetFeeding(pet, null, generation, sessionlessAction.playbackId, signal)).resolves.toBe(true)
  await expect(owner.recordPetFeeding(pet, null, generation, sessionlessAction.playbackId, signal)).resolves.toBe(false)
  expect(recordPetInteraction.mock.calls.map(call => call.slice(0, 2))).toEqual([
    [session, 'sleep'], [session, 'wake'], [session, 'feed'], [null, 'feed'],
  ])
})

it('emits local startup greeting once per pet per launch without LLM calls and suppresses automatic speech in silent posture', async () => {
  const { ctx, owner, store, create, adapter } = await routingFixture()
  const signal = new AbortController().signal
  const id = SessionId('silent-posture-root')
  await create(id)

  let silent = false
  const synthesize = vi.fn(async () => Buffer.from([7, 8]))
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    silent: () => silent,
    proactivity: () => (silent ? 0 : 60),
    snapshot: () => ({ silent, proactivity: silent ? 0 : 60, mood: { label: '开心', simulated: true } }),
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloReminderSpeech', { synthesize }])

  const declaration = JSON.stringify({ id: 'greet-fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(declaration, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)

  const firstReady = owner.rendererPetReady('avenlo-pet', null, store.view().renderer.generation, signal)
  expect(firstReady.startupGreeting?.text).toBeTruthy()
  expect(adapter.requests).toHaveLength(0)

  const secondReady = owner.rendererPetReady('avenlo-pet', null, store.view().renderer.generation, signal)
  expect(secondReady.startupGreeting).toBeNull()

  const configured = await owner.configure({ profile: { startupGreeting: { enabled: false } } }, store.view().revision, signal)
  expect(configured.profile.startupGreeting).toEqual({ enabled: false })

  silent = true
  await expect(owner.requestAutomaticWhisper('avenlo-pet', id, 'auto-silent', signal)).rejects.toThrow(/silent/)
  await expect(owner.synthesizeTodoReminder('到期提醒', signal)).rejects.toThrow(/silent/)
  await expect(owner.synthesizeSpeech('问候语音', signal)).rejects.toThrow(/silent/)
  expect(synthesize).not.toHaveBeenCalled()

  const added = await owner.addPet('avenlo-pet', '新小鱼', 0, signal)
  await owner.configurePet(added.petId, { profile: { startupGreeting: { enabled: true } } }, store.viewFor(added.petId).revision, signal)
  const silentReady = owner.rendererPetReady(added.petId, null, store.viewFor(added.petId).renderer.generation, signal)
  expect(silentReady.startupGreeting).toBeNull()

  silent = false
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloVoicePresence', {
    hasActiveCall: () => true,
  }])
  await expect(owner.requestAutomaticWhisper('avenlo-pet', id, 'auto-in-call', signal)).rejects.toThrow(/voice call/)
})

it('persists voiceEnabled and voiceHotkey in proactive settings and runs sendEphemeralChat without creating any session', async () => {
  const { ctx, owner, store } = await fixture()
  const signal = new AbortController().signal

  const defaults = owner.getProactiveSettings({}, signal)
  expect(defaults.voiceEnabled).toBe(true)
  expect(defaults.voiceHotkey).toBe('Alt+Space')

  const muted = await owner.setProactiveSettings({ vibePreset: 'focus-silent', voiceEnabled: true }, signal)
  expect(muted.voiceEnabled).toBe(false)

  const updated = await owner.setProactiveSettings({
    vibePreset: 'normal-buddy',
    voiceEnabled: false,
    voiceHotkey: '',
  }, signal)
  expect(updated.voiceEnabled).toBe(false)
  expect(updated.voiceHotkey).toBe('')
  expect(store.view().profile.proactiveChat?.voiceEnabled).toBe(false)
  expect(store.view().profile.proactiveChat?.voiceHotkey).toBe('')

  // With zero open agents or sessions, sendEphemeralChat falls back to llm.prepareCall + stream
  // and maintains in-memory multi-turn context without ever calling agents/sessions.
  const prepareCalls: Array<{ system?: string | undefined; messages: unknown[] }> = []
  const cueSpy = vi.fn()
  const rootsSpy = vi.fn(() => [])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', { list: rootsSpy, get: () => undefined }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryConsolidate', {
    recordEphemeralCue: cueSpy,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
    prepareCall: vi.fn(async (_opts: unknown) => ({
      config: {},
      async *stream(input: { system?: string; messages: unknown[] }) {
        prepareCalls.push({ system: input.system, messages: input.messages })
        const replyText = prepareCalls.length === 1 ? '我在这儿陪着你呢~' : '刚才不是才聊到这儿嘛，喝口水歇歇呀。'
        yield { type: 'text-delta', text: replyText }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })),
  }])

  const firstReply = await owner.sendEphemeralChat({ text: '在干嘛呀', requestId: 'eph-1' }, signal)
  expect(firstReply).toEqual({ ok: true, reply: '我在这儿陪着你呢' })
  const secondReply = await owner.sendEphemeralChat({ text: '再陪我聊两句', requestId: 'eph-2' }, signal)
  expect(secondReply).toEqual({ ok: true, reply: '刚才不是才聊到这儿嘛，喝口水歇歇呀。' })

  expect(prepareCalls).toHaveLength(2)
  // Static system prompt stays byte-identical while rolling multi-turn history carries prior bubble exchange
  expect(prepareCalls[0]?.system).toBe(prepareCalls[1]?.system)
  expect(prepareCalls[0]?.messages).toHaveLength(1)
  expect(prepareCalls[1]?.messages).toHaveLength(3)
  expect(cueSpy).toHaveBeenCalledTimes(2)
  const firstCuePayload = cueSpy.mock.calls[0]?.[0] as { at?: number } | undefined
  expect(typeof firstCuePayload?.at).toBe('number')
  expect(cueSpy).toHaveBeenNthCalledWith(1, {
    petId: 'avenlo-pet',
    userText: '在干嘛呀',
    replyText: '我在这儿陪着你呢',
    at: firstCuePayload?.at,
  })

  // Cue reporting failures (sync throw or async rejection) must never break ephemeral chat replies
  cueSpy.mockImplementationOnce(() => { throw new Error('sync cue failure') })
  const thirdReply = await owner.sendEphemeralChat({ text: '第三句测试', requestId: 'eph-3' }, signal)
  expect(thirdReply).toEqual({ ok: true, reply: '刚才不是才聊到这儿嘛，喝口水歇歇呀。' })

  cueSpy.mockImplementationOnce(() => Promise.reject(new Error('async cue failure')))
  const fourthReply = await owner.sendEphemeralChat({ text: '第四句测试', requestId: 'eph-4' }, signal)
  expect(fourthReply).toEqual({ ok: true, reply: '刚才不是才聊到这儿嘛，喝口水歇歇呀。' })
  await Promise.resolve()
})

it('does not mutate local interaction state or proactive activity when companion rejects, aborts, or session is invalid', async () => {
  const { root, store, create } = await routingFixture()
  const guardCtx = new Context()
  cleanups.push(() => guardCtx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const proactiveActivitySpy = vi.fn()
  const mockProactive = {
    recordUserActivity: proactiveActivitySpy,
    getDailyUsage: () => ({ dailyTurnsUsed: 0, dailyTokensUsed: 0, dailyMaxTurns: 10, dailyMaxTokens: 20000 }),
    syncSettings: () => ({ dailyTurnsUsed: 0, dailyTokensUsed: 0, dailyMaxTurns: 10, dailyMaxTokens: 20000 }),
  }
  new PetUiRemote(guardCtx, store, life.signal, todos, undefined, mockProactive as never)
  const ownerCtx = guardCtx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'recordPetSleep', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-test-interaction'),
        ctx: guardCtx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const signal = new AbortController().signal
  const rootSession = SessionId('interaction-root-session')
  const rootAgent = await create(rootSession)
  Reflect.apply(guardCtx.reflect.provide.bind(guardCtx.reflect), undefined, ['agents', {
    list: () => [rootAgent],
    get: (id: SessionId) => (id === rootSession ? rootAgent : undefined),
  }])

  const declaration = JSON.stringify({
    id: 'pet-interaction-guard', version: '1', actions: [
      { name: 'idle', file: 'idle.webm', role: 'idle' },
      { name: 'meal', file: 'meal.webm', role: 'action', pool: 'baifan' },
    ],
  })
  const pending = await store.importAppearance(
    declaration, ['idle.webm', 'meal.webm'].map(path => ({ path, dataBase64: 'YQ==' })), 0, signal,
  )
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  const generation = store.view().renderer.generation
  ownerCtx.rendererPetReady('avenlo-pet', null, generation, signal)

  const storeRecordSpy = vi.spyOn(store, 'recordPetInteraction')
  let companionResult: Promise<boolean> = Promise.resolve(false)
  const companionMock = {
    recordPetInteraction: vi.fn((_sid: SessionId | null, _kind: string, _sig: AbortSignal) => companionResult),
  }
  Reflect.apply(guardCtx.reflect.provide.bind(guardCtx.reflect), undefined, ['avenloCompanion', companionMock])

  // 1. Companion returns false (e.g. cooled down) -> must not record locally, yet still records user activity
  await expect(ownerCtx.recordPetSleep('avenlo-pet', rootSession, generation, 1, true, signal)).resolves.toBe(false)
  await expect(ownerCtx.recordGesture({ petId: 'avenlo-pet', sessionId: rootSession, gesture: 'petting' }, signal)).resolves.toBe(false)
  await expect(ownerCtx.recordPetFeeding({ petId: 'avenlo-pet', sessionId: rootSession, treat: 'meal' }, undefined, undefined, undefined, signal)).resolves.toBe(false)
  expect(storeRecordSpy).not.toHaveBeenCalled()
  expect(proactiveActivitySpy).toHaveBeenCalledTimes(3)
  expect(store.isUserSleeping('avenlo-pet')).toBe(false)

  // 2. Invalid session on recordGesture / recordPetFeeding -> returns false before calling companion or store
  companionMock.recordPetInteraction.mockClear()
  proactiveActivitySpy.mockClear()
  const missingSession = SessionId('missing-root')
  await expect(ownerCtx.recordGesture({ petId: 'avenlo-pet', sessionId: missingSession, gesture: 'poke' }, signal)).resolves.toBe(false)
  await expect(ownerCtx.recordPetFeeding({ petId: 'avenlo-pet', sessionId: missingSession, treat: 'drink' }, undefined, undefined, undefined, signal)).resolves.toBe(false)
  expect(companionMock.recordPetInteraction).not.toHaveBeenCalled()
  expect(storeRecordSpy).not.toHaveBeenCalled()
  expect(proactiveActivitySpy).not.toHaveBeenCalled()

  // 3. Companion rejects -> must not pollute store or proactiveEngine
  companionResult = Promise.reject(new Error('companion down'))
  await expect(ownerCtx.recordPetGesture('avenlo-pet', rootSession, generation, 1, 'tickle', signal)).rejects.toThrow('companion down')
  expect(storeRecordSpy).not.toHaveBeenCalled()
  expect(proactiveActivitySpy).not.toHaveBeenCalled()

  // 4. Companion accepts -> commits store.recordPetInteraction & proactiveEngine.recordUserActivity
  companionResult = Promise.resolve(true)
  await expect(ownerCtx.recordPetSleep('avenlo-pet', rootSession, generation, 2, true, signal)).resolves.toBe(true)
  expect(storeRecordSpy).toHaveBeenCalledWith('avenlo-pet', 'sleep')
  expect(store.isUserSleeping('avenlo-pet')).toBe(true)
  expect(proactiveActivitySpy).toHaveBeenCalledTimes(1)

  life.abort()
})

it('aborts sendEphemeralChat after generation without saving history, memory cues, or chat reply events', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const recordCueSpy = vi.fn()
  const cueController = new AbortController()
  let resolveLlmText!: (value: { kind: 'text'; text: string }) => void
  const llmInFlight = new Promise<{ kind: 'text'; text: string }>((resolve) => {
    resolveLlmText = resolve
  })

  const realAgent = await create(SessionId('ephemeral-root-session'))
  let activeRoots = [realAgent]
  const generateSpy = vi.fn(async (_opts: { prompt?: string }) => llmInFlight)
  const budgets: number[] = []
  let escalationMode = false
  let activeDefaultSelection: { provider?: string; model?: string } = { provider: 'mock', model: 'reasoning-model' }
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => activeDefaultSelection,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
    prepareCall: async (
      cfg: { provider: string; model: string; maxTokens?: number },
      _signal?: AbortSignal,
      configure?: (controls: Record<string, unknown>, modelInfo: Record<string, unknown>) => Record<string, unknown>,
    ) => {
      if (escalationMode) {
        budgets.push(cfg.maxTokens ?? 0)
        const configured = configure
          ? configure(cfg, { reasoning: { efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'high', name: 'High' }] } })
          : cfg
        expect(Reflect.get(configured, 'reasoningEffort')).toBe('minimal')
        const idx = budgets.length
        return {
          config: configured,
          retryPolicy: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          adapterDefaults: {},
          stream: async function* () {
            if (idx === 1) {
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            yield { type: 'text-delta', index: 0, text: '我在这里陪着你呀～' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      return {
        config: cfg,
        stream: async function* (req: { messages?: Array<{ role: string; content: Array<{ type: string; text?: string }> }> }) {
          const prompt = (req.messages ?? [])
            .filter(m => m.role === 'user')
            .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text ?? ''))
            .join('\n')
          const reply = await generateSpy({ prompt })
          if (reply.kind === 'text') {
            yield { type: 'text-delta', index: 0, text: reply.text }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => activeRoots,
    get: () => activeRoots[0],
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemory', {
    recordCue: recordCueSpy,
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-ephemeral-abort'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const publishSpy = vi.spyOn(store, 'publishChatReply')
  const pendingReply = ownerCtx.sendEphemeralChat(
    { text: '请记住我喜欢热美式', requestId: 'eph-abort-1' },
    cueController.signal,
  )

  // Wait until tryGenerateEphemeral is entered, then abort before LLM resolves with text
  await vi.waitFor(() => { expect(generateSpy).toHaveBeenCalledTimes(1) })
  cueController.abort(new Error('ephemeral caller cancelled'))
  resolveLlmText({ kind: 'text', text: '好呀，先记在心里啦' })

  await expect(pendingReply).rejects.toThrow('ephemeral caller cancelled')
  expect(publishSpy).not.toHaveBeenCalled()
  expect(recordCueSpy).not.toHaveBeenCalled()

  // Follow-up request must not see the aborted turn in ephemeral history and must not reuse eph-abort-1 cache
  generateSpy.mockImplementationOnce(async () => ({ kind: 'text', text: '我在听呢' }))
  const nextReply = await ownerCtx.sendEphemeralChat(
    { text: '现在还记得上一句吗', requestId: 'eph-abort-2' },
    new AbortController().signal,
  )
  expect(nextReply).toEqual({ ok: true, reply: '我在听呢' })
  const secondPrompt = generateSpy.mock.calls[1]?.[0]?.prompt ?? ''
  expect(secondPrompt).not.toContain('请记住我喜欢热美式')
  expect(secondPrompt).not.toContain('好呀，先记在心里啦')

  // Fallback ephemeral chat picks low reasoningEffort and escalates [1024 -> 2048] when max-tokens truncates empty output
  escalationMode = true
  const escalated = await ownerCtx.sendEphemeralChat(
    { text: '帮我想想下一步做什么', requestId: 'eph-escalate-1' },
    new AbortController().signal,
  )
  expect(budgets).toEqual([1024, 2048])
  expect(escalated).toEqual({ ok: true, reply: '我在这里陪着你呀～' })

  // Tactile interaction aftermath + synthetic spark-chat records clean displayUserText instead of internal prompt
  escalationMode = false
  generateSpy.mockClear()
  await store.configure({ enabled: true }, store.view().revision, new AbortController().signal)
  const recorded = await ownerCtx.recordGesture({ gesture: 'petting' }, new AbortController().signal)
  expect(recorded).toBe(true)
  generateSpy.mockImplementationOnce(async (opts: { prompt?: string }) => ({
    kind: 'text',
    text: `回复：${opts.prompt?.includes('刚刚被温柔摸了摸头') ? '有体感余韵' : '无'}`,
  }))
  const syntheticReply = await ownerCtx.sendEphemeralChat(
    {
      text: '[INTERNAL_SYNTHETIC_PROMPT]',
      requestId: 'eph-synthetic-1',
      synthetic: true,
      displayUserText: '（温柔摸了摸大肥鱼）',
    },
    new AbortController().signal,
  )
  expect(syntheticReply).toEqual({ ok: true, reply: '回复：有体感余韵' })
  // Stateless single-turn calls do not retain synthetic/internal prompt text in subsequent prompts
  generateSpy.mockImplementationOnce(async () => ({ kind: 'text', text: '续聊正常～' }))
  await ownerCtx.sendEphemeralChat({ text: '刚才开心吗？', requestId: 'eph-follow-1' }, new AbortController().signal)
  const followPrompt = generateSpy.mock.calls.at(-1)?.[0]?.prompt ?? ''
  expect(followPrompt).not.toContain('[INTERNAL_SYNTHETIC_PROMPT]')
  expect(followPrompt).not.toContain('（温柔摸了摸大肥鱼）')

  // Unconfigured default model surfaces actionable Chinese reason instead of generic fallback error
  activeRoots = []
  activeDefaultSelection = {}
  const unconfigured = await ownerCtx.sendEphemeralChat(
    { text: '再问一句', requestId: 'eph-no-model-1' },
    new AbortController().signal,
  )
  expect(unconfigured).toEqual({ ok: false, error: '尚未配置默认模型，请先在设置中选好模型哦～' })

  life.abort()
})

it('disables system context in sendEphemeralChat and avoids regex hijacking without mutating companion life directly', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const realAgent = await create(SessionId('ephemeral-follow-up-session'))
  const capturedSystems: Array<string | undefined> = []
  const generateSpy = vi.fn(async (input: { system?: string | undefined }) => {
    capturedSystems.push(input.system)
    return { kind: 'text' as const, text: '还没写呢，今天刚泡了一杯热茶。' }
  })
  installMockPetLlm(ctx, ({ system }) => generateSpy({ system }))
  const generateLifeSilently = vi.fn(async () => ({ ok: true, id: 'diary-2026', title: '热茶夜记' }))

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    generateLifeSilently,
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-ephemeral-followup'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const first = await ownerCtx.sendEphemeralChat(
    { text: '你去写一下今天的日志', requestId: 'eph-no-regex-1' },
    new AbortController().signal,
  )
  expect(first).toEqual({ ok: true, reply: '还没写呢，今天刚泡了一杯热茶。' })
  expect(generateSpy).toHaveBeenCalledTimes(1)
  expect(capturedSystems[0]).toContain('工具调用字样')
  expect(generateLifeSilently).not.toHaveBeenCalled()

  life.abort()
})

it('deduplicates concurrent in-flight sendEphemeralChat calls sharing requestId without aborting remaining callers (Bug #3)', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const realAgent = await create(SessionId('concurrent-dedup-session'))

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])

  let gate!: () => void
  const llmGate = new Promise<void>((res) => { gate = res })
  let calls = 0
  installMockPetLlm(ctx, async () => {
    calls += 1
    await llmGate
    return { kind: 'text', text: `开心回应-${calls}` }
  })

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-concurrent-dedup'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const p1 = ownerCtx.sendEphemeralChat({ text: '摸摸头回应', requestId: 'req-same-1' }, ac1.signal)
  const p2 = ownerCtx.sendEphemeralChat({ text: '摸摸头回应', requestId: 'req-same-1' }, ac2.signal)

  // Mismatched in-flight identity sharing requestId must reject immediately
  await expect(ownerCtx.sendEphemeralChat({ text: '不同问题', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)
  await expect(ownerCtx.sendEphemeralChat({ text: '摸摸头回应', petId: 'other-pet', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)
  await expect(ownerCtx.sendEphemeralChat({ text: '摸摸头回应', sessionId: 'other-session', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)

  // Canceling caller 1 must not abort caller 2 waiting on the same in-flight execution
  ac1.abort()
  await expect(p1).rejects.toThrow()
  gate()

  const r2 = await p2
  expect(r2).toEqual({ ok: true, reply: '开心回应-1' })
  expect(calls).toBe(1)

  // Sequential replay with identical requestId reuses cached result
  const r3 = await ownerCtx.sendEphemeralChat({ text: '摸摸头回应', requestId: 'req-same-1' }, new AbortController().signal)
  expect(r3).toEqual({ ok: true, reply: '开心回应-1' })
  expect(calls).toBe(1)

  // Mismatched cached identity sharing requestId must reject instead of returning stale reply
  await expect(ownerCtx.sendEphemeralChat({ text: '不同问题', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)
  await expect(ownerCtx.sendEphemeralChat({ text: '摸摸头回应', petId: 'other-pet', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)
  await expect(ownerCtx.sendEphemeralChat({ text: '摸摸头回应', sessionId: 'other-session', requestId: 'req-same-1' }, new AbortController().signal))
    .rejects.toThrow(/identity mismatch/u)

  // Different requestId runs a fresh single-turn call
  const r4 = await ownerCtx.sendEphemeralChat({ text: '摸摸头回应', requestId: 'req-diff-2' }, new AbortController().signal)
  expect(r4).toEqual({ ok: true, reply: '开心回应-2' })
  expect(calls).toBe(2)

  life.abort()
})

it('reads ambientNow cleanly in stateless sendEphemeralChat and emits terminal chat replies on failed or aborted Session turns', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const signal = life.signal
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const realAgent = await create(SessionId('notice-cont-root'))
  const capturedPrompts: string[] = []
  installMockPetLlm(ctx, async ({ prompt }) => {
    capturedPrompts.push(prompt)
    return { kind: 'text', text: '<spoken>刚在忙着伴随你呢！</spoken>' }
  })
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])
  const ambientNowSpy = vi.fn(() => ({
    activity: '写代码后听歌',
    summary: '此刻安排: 写代码后听歌',
    resting: 'awake',
  }))
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    silent: () => false,
    ambientNow: ambientNowSpy,
    snapshot: () => ({
      persona: { name: '阿橘', description: '毒舌猫系桌宠' },
      mood: { label: '轻快' },
    }),
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-notice-continuity'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const reply = await ownerCtx.sendEphemeralChat({
    text: '打个招呼',
    requestId: 'req-notice-continuity-1',
    synthetic: true,
    displayUserText: '（轻互动）',
  }, signal)
  expect(reply.ok).toBe(true)
  expect(ambientNowSpy).toHaveBeenCalledTimes(1)
  expect(capturedPrompts[0]).toContain('写代码后听歌')

  const emittedReplies: Array<{ requestId: string; text: string }> = []
  const offReplies = store.subscribeChatReplies((item) => {
    emittedReplies.push({ requestId: item.requestId, text: item.text })
  })
  const sid = SessionId('sess-terminal-reply')
  const fakeSession = { id: sid, isOwnSeq: () => true } as never

  store.observeChatSessionEvent(fakeSession, {
    type: 'user/message',
    seq: 1,
    data: { source: { kind: 'avenlo-pet', sessionId: sid, requestId: 'req-err-1' }, content: [{ type: 'text', text: '失败用例' }] },
  } as never)
  store.observeChatSessionEvent(fakeSession, { type: 'turn/start', seq: 2, data: { turn: 1 } } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'turn/end',
    seq: 3,
    data: { turn: 1, reason: { kind: 'error' } },
  } as never)

  store.observeChatSessionEvent(fakeSession, {
    type: 'user/message',
    seq: 4,
    data: { source: { kind: 'avenlo-pet', sessionId: sid, requestId: 'req-abort-1' }, content: [{ type: 'text', text: '中断用例' }] },
  } as never)
  store.observeChatSessionEvent(fakeSession, { type: 'turn/start', seq: 5, data: { turn: 2 } } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'turn/end',
    seq: 6,
    data: { turn: 2, reason: { kind: 'aborted' } },
  } as never)

  store.observeChatSessionEvent(fakeSession, {
    type: 'user/message',
    seq: 7,
    data: { source: { kind: 'avenlo-pet', sessionId: sid, requestId: 'req-empty-1' }, content: [{ type: 'text', text: '仅工具用例' }] },
  } as never)
  store.observeChatSessionEvent(fakeSession, { type: 'turn/start', seq: 8, data: { turn: 3 } } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'turn/end',
    seq: 9,
    data: { turn: 3, reason: { kind: 'completed' } },
  } as never)

  expect(emittedReplies).toEqual([
    { requestId: 'req-err-1', text: '刚才回复没有完成，点开主窗可查看详情或重试。' },
    { requestId: 'req-abort-1', text: '本轮思考已中断，随时可以再告诉我。' },
    { requestId: 'req-empty-1', text: '已处理完成，可在主窗查看详情。' },
  ])

  offReplies()
  life.abort()
})

it('preserves max-tokens replies, drains blocked turns, skips synthetic cues, and imports kb', async () => {
  const { root, ctx, owner, store, create } = await routingFixture()
  const signal = new AbortController().signal
  const sid = SessionId('sess-wave1-guards')
  const agent = await create(sid)
  const emittedReplies: Array<{ requestId: string; text: string }> = []
  const offReplies = store.subscribeChatReplies((item) => {
    emittedReplies.push({ requestId: item.requestId, text: item.text })
  })

  // 1. sendInput registers verified message in PetStore for avenloPetPresence
  await owner.sendInput(sid, '请记住我喜欢喝乌龙茶', 'req-presence-1', signal)
  await agent.whenIdle()
  const loggedEvent = agent.session.snapshotEvents().find(
    event => event.type === 'user/message'
      && event.data.source.kind === 'avenlo-pet'
      && event.data.source.requestId === 'req-presence-1',
  )
  expect(loggedEvent).toBeDefined()
  if (loggedEvent?.type === 'user/message') {
    expect(store.verifiedPetTextForMessage(sid, loggedEvent.data.id)).toBe('请记住我喜欢喝乌龙茶')
    expect(store.isVerifiedPetMessage(sid, loggedEvent.data.id, 'req-presence-1')).toBe(true)
    expect(store.isVerifiedPetMessage(sid, loggedEvent.data.id, 'req-forged')).toBe(false)
    expect(store.verifiedPetTextForMessage(sid, 'forged-msg-id')).toBeUndefined()
  }

  // 2. blocked turn drains trackedChatInputs even without user/message logged
  const sidTurns = SessionId('sess-terminal-turns')
  const fakeSession = { id: sidTurns, isOwnSeq: () => true } as never
  store.trackChatInput(sidTurns, 'req-blocked-1')
  store.observeChatSessionEvent(fakeSession, { type: 'turn/start', seq: 10, data: { turn: 4 } } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'turn/end',
    seq: 11,
    data: { turn: 4, reason: { kind: 'blocked' } },
  } as never)

  // 3. max-tokens keeps partial assistant text instead of discarding it
  store.observeChatSessionEvent(fakeSession, {
    type: 'user/message',
    seq: 12,
    data: { source: { kind: 'avenlo-pet', sessionId: sidTurns, requestId: 'req-max-1' }, content: [{ type: 'text', text: '长文' }] },
  } as never)
  store.observeChatSessionEvent(fakeSession, { type: 'turn/start', seq: 13, data: { turn: 5 } } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'assistant/message',
    seq: 14,
    data: { turn: 5, message: { content: [{ type: 'text', text: '这里是已经生成好的前半段核心内容' }] } },
  } as never)
  store.observeChatSessionEvent(fakeSession, {
    type: 'turn/end',
    seq: 15,
    data: { turn: 5, reason: { kind: 'max-tokens' } },
  } as never)

  expect(emittedReplies).toEqual([
    { requestId: 'req-blocked-1', text: '本轮消息未通过前置检查，点开主窗可查看详情或重试。' },
    { requestId: 'req-max-1', text: '这里是已经生成好的前半段核心内容' },
  ])
  offReplies()

  // 4. synthetic: true does not pollute cues.json
  const cueSpy = vi.fn(async () => {})
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryUi', { recordCue: cueSpy }])
  const synthRes = await owner.sendEphemeralChat({
    text: '[摸头互动]',
    requestId: 'req-synth-no-cue',
    sessionId: sid,
    synthetic: true,
    displayUserText: '（摸了摸头）',
  }, signal)
  expect(synthRes.ok).toBe(true)
  expect(cueSpy).not.toHaveBeenCalled()

  // 5. executePetRichInput mode: 'kb' calls importLocalFileForSession & rejects when unavailable/failing
  const notePath = join(root, 'note.md')
  writeFileSync(notePath, '# Notes\nHello KB', 'utf8')
  const failedKb = await executePetRichInput({
    ctx,
    store,
    proactiveEngine: undefined,
    resolveRoot: async () => agent,
    getRoot: () => agent,
  }, { sessionId: sid, paths: [notePath], mode: 'kb' }, signal)
  expect(failedKb.ok).toBe(false)
  expect(failedKb.error).toContain('知识库')

  const importLocalFileForSession = vi.fn(async () => ({
    ok: true,
    value: { file: { path: '.avenlo/knowledge/note.md' } },
  }))
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloKnowledgeUi', {
    importLocalFileForSession,
  }])
  const okKb = await executePetRichInput({
    ctx,
    store,
    proactiveEngine: undefined,
    resolveRoot: async () => agent,
    getRoot: () => agent,
  }, { sessionId: sid, paths: [notePath], mode: 'kb' }, signal)
  expect(okKb).toEqual({ ok: true, mode: 'kb' })
  expect(importLocalFileForSession).toHaveBeenCalledWith(sid, notePath, 'note.md', signal)

  // 6. Security & crash-safety guards: malformed positional recordPetFeeding still enforces owner,
  //    organizeFiles rejects >200 paths, and sendEphemeralChat degrades safely when agents service is unmounted.
  await expect(ctx.avenloPetUi.recordPetFeeding('avenlo-pet')).rejects.toThrow(/owner|拥有者/)
  const tooManyPaths = Array.from({ length: 201 }, (_, idx) => `/tmp/file-${idx}.txt`)
  await expect(owner.organizeFiles({ paths: tooManyPaths }, signal)).rejects.toThrow(/200/)

  const bareCtx = new Context()
  cleanups.push(() => bareCtx.fiber.dispose())
  const bareLife = new AbortController()
  const bareTodos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  new PetUiRemote(bareCtx, store, bareLife.signal, bareTodos)
  Reflect.apply(bareCtx.reflect.provide.bind(bareCtx.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  }])
  Reflect.apply(bareCtx.reflect.provide.bind(bareCtx.reflect), undefined, ['llm', {
    prepareCall: vi.fn(async () => ({
      config: {},
      async *stream() {
        yield { type: 'text-delta', text: '无 agents 服务也能回话~' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })),
  }])
  const bareOwner = bareCtx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-bare-owner'),
        ctx: bareCtx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: bareLife.signal,
        dispose: async () => {},
      },
      signal: bareLife.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi
  expect(bareCtx.get('agents')).toBeUndefined()
  const bareReply = await bareOwner.sendEphemeralChat({ text: '在吗', requestId: 'eph-no-agents' }, signal)
  expect(bareReply).toEqual({ ok: true, reply: '无 agents 服务也能回话' })
})

it('persists sanitized organizeRules across reload and enforces owner guard + zero disk mutation on previewOrganizeFiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-org-remote-'))
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const petPath = join(root, 'avenlo-core.sqlite')
  const sourceDir = join(root, 'desktop')
  const warehouseDir = join(root, 'uncreated-warehouse')
  const dbPath = join(root, 'uncreated-db', 'avenlo-core.sqlite')
  await mkdir(sourceDir, { recursive: true })

  const psdFile = join(sourceDir, 'hero.psd')
  const invoiceFile = join(sourceDir, '差旅报销发票.txt')
  const shortcutFile = join(sourceDir, 'IDE.lnk')
  const envFile = join(sourceDir, '.env')
  await writeFile(psdFile, 'psd-bytes', 'utf8')
  await writeFile(invoiceFile, '差旅报销单据 200 元', 'utf8')
  await writeFile(shortcutFile, 'lnk-bytes', 'utf8')
  await writeFile(envFile, 'SECRET=1', 'utf8')

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const store = await PetStore.open(petPath)
  const organizer = new PetFileOrganizer({ dbPath, defaultWarehouseDir: warehouseDir, openInExplorer: () => {} })
  cleanups.push(async () => {
    organizer.close()
    life.abort(new Error('disposed'))
    await store.close()
  })
  const todos = new TodoStore(petPath)
  const bare = new PetUiRemote(ctx, store, life.signal, todos, undefined, undefined, organizer)
  const signal = new AbortController().signal
  const makeInvocation = (isOwner: boolean): RemoteInvocation => ({
    request: { namespace: 'avenloPet', method: 'previewOrganizeFiles', args: {} },
    service: 'avenloPetUi',
    peer: {
      id: brandString<PeerId>(isOwner ? 'pet-org-owner' : 'pet-org-guest'),
      ctx,
      principal: isOwner ? { kind: 'owner' } : { kind: 'pet-test-guest' },
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  })
  const owner = ctx.extend({ invocation: makeInvocation(true) }).avenloPetUi
  const guest = ctx.extend({ invocation: makeInvocation(false) }).avenloPetUi

  // 1. Owner authorization & input bounds on previewOrganizeFiles
  await expect(guest.previewOrganizeFiles({ paths: [psdFile] }, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(bare.previewOrganizeFiles({ paths: [psdFile] }, signal)).rejects.toThrow(/owner|拥有者/)
  const malformedPathsRequest = JSON.parse('{"paths":"not-an-array"}') as { paths: readonly string[] }
  await expect(
    owner.previewOrganizeFiles(malformedPathsRequest, signal),
  ).rejects.toThrow(/array/)
  const tooMany = Array.from({ length: 201 }, (_, idx) => join(sourceDir, `f-${String(idx)}.txt`))
  await expect(owner.previewOrganizeFiles({ paths: tooMany }, signal)).rejects.toThrow(/200/)

  // 2. Persist dirty organizeRules via setProactiveSettings -> sanitized cleanly and survives disk reload
  const saved = await owner.setProactiveSettings({
    warehouseDir,
    organizeRules: {
      excludePatterns: ['  *.lnk ', '*.LNK', 'bad\u0000pat', ...Array.from({ length: 70 }, (_, i) => `p-${String(i)}*`)],
      extensionOverrides: {
        PSD: ' 设计素材 ',
        '.bad': '../escape',
        '.res': 'CON',
        constructor: '设计素材',
      },
      keywordOverrides: [
        { keyword: ' 发票 ', category: ' 财务归档 ' },
        { keyword: 'bad\nkw', category: '正常分类' },
        { keyword: 'evil', category: 'AUX' },
      ],
    },
  }, signal)

  expect(saved.ok).toBe(true)
  expect(saved.organizeRules.excludePatterns).toHaveLength(64)
  expect(saved.organizeRules.excludePatterns[0]).toBe('*.lnk')
  expect(saved.organizeRules.extensionOverrides).toEqual({ '.psd': '设计素材' })
  expect(saved.organizeRules.keywordOverrides).toEqual([{ keyword: '发票', category: '财务归档' }])

  // Unrelated desktop toggle preserves saved organizeRules
  const toggled = await owner.setProactiveSettings({ desktopWatchEnabled: true }, signal)
  expect(toggled.desktopWatchEnabled).toBe(true)
  expect(toggled.organizeRules.extensionOverrides).toEqual({ '.psd': '设计素材' })
  expect(owner.getProactiveSettings({}, signal).organizeRules.keywordOverrides).toEqual([
    { keyword: '发票', category: '财务归档' },
  ])

  // Reload from pet.json cleanly without corruption
  const reloaded = await PetStore.open(petPath)
  try {
    expect(reloaded.view().profile.desktopInteraction?.organizeRules).toEqual({
      excludePatterns: saved.organizeRules.excludePatterns,
      extensionOverrides: { '.psd': '设计素材' },
      keywordOverrides: [{ keyword: '发票', category: '财务归档' }],
    })
  } finally {
    await reloaded.close()
  }

  // 3. Dry-run preview applies saved warehouseDir + organizeRules with ZERO disk mutation
  const preview = await owner.previewOrganizeFiles({ paths: [psdFile, invoiceFile, shortcutFile, envFile] }, signal)
  expect(existsSync(warehouseDir)).toBe(false)
  expect(existsSync(dbPath)).toBe(false)
  expect(existsSync(psdFile)).toBe(true)
  expect(existsSync(invoiceFile)).toBe(true)
  expect(existsSync(shortcutFile)).toBe(true)
  expect(existsSync(envFile)).toBe(true)

  const bySource = new Map(preview.map(item => [item.sourcePath, item]))
  expect(bySource.get(psdFile)).toEqual({
    action: 'move',
    sourcePath: psdFile,
    targetCategory: '设计素材',
    plannedDestPath: join(warehouseDir, '设计素材', 'hero.psd'),
    reason: '匹配自定义扩展名规则（.psd），归入「设计素材」',
    matchedCustomRule: true,
  })
  expect(bySource.get(invoiceFile)).toMatchObject({
    action: 'move',
    targetCategory: '财务归档',
    plannedDestPath: join(warehouseDir, '财务归档', '差旅报销发票.txt'),
    matchedCustomRule: true,
  })
  expect(bySource.get(shortcutFile)).toMatchObject({ action: 'skip', reason: 'excluded-by-rule' })
  expect(bySource.get(envFile)).toMatchObject({ action: 'skip', reason: 'restricted' })

  // 4. Per-request rules override works without mutating saved rules
  const overriddenPreview = await owner.previewOrganizeFiles({
    paths: [psdFile],
    rules: { extensionOverrides: { '.psd': '临时覆盖目录' } },
  }, signal)
  expect(overriddenPreview).toHaveLength(1)
  expect(overriddenPreview[0]).toMatchObject({
    action: 'move',
    targetCategory: '临时覆盖目录',
    plannedDestPath: join(warehouseDir, '临时覆盖目录', 'hero.psd'),
    matchedCustomRule: true,
  })
  expect(owner.getProactiveSettings({}, signal).organizeRules.extensionOverrides).toEqual({ '.psd': '设计素材' })

  // 5. organizeFiles automatically uses persisted organizeRules
  const organized = await owner.organizeFiles({ paths: [psdFile, shortcutFile] }, signal)
  expect(organized.ok).toBe(true)
  expect(organized.entries).toHaveLength(1)
  expect(organized.entries[0]?.category).toBe('设计素材')
  expect(organized.entries[0]?.targetPath).toBe(join(warehouseDir, '设计素材', 'hero.psd'))
  expect(organized.failed).toHaveLength(1)
  expect(existsSync(shortcutFile)).toBe(true)
  expect(existsSync(psdFile)).toBe(false)

  // 6. Clearing rules removes organizeRules cleanly and configure() sanitizes directly too
  const cleared = await owner.setProactiveSettings({
    organizeRules: { excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] },
  }, signal)
  expect(cleared.organizeRules).toEqual({ excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] })
  expect(store.view().profile.desktopInteraction?.organizeRules).toBeUndefined()

  const configured = await owner.configure({
    profile: {
      desktopInteraction: {
        warehouseDir,
        organizeRules: {
          excludePatterns: ['temp-*', 'bad\u0007ctrl'],
          extensionOverrides: { '.sketch': '视觉稿', '.bad': '../oops' },
          keywordOverrides: [{ keyword: '合同', category: '法务文件' }],
        },
      },
    },
  }, store.view().revision, signal)
  expect(configured.profile.desktopInteraction?.organizeRules).toEqual({
    excludePatterns: ['temp-*'],
    extensionOverrides: { '.sketch': '视觉稿' },
    keywordOverrides: [{ keyword: '合同', category: '法务文件' }],
  })
})

it('enforces owner auth, zero-mutation empty reads, status/category filtering, and limit clamping on listOrganizedEntries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-ledger-remote-'))
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const petPath = join(root, 'avenlo-core.sqlite')
  const sourceDir = join(root, 'desktop')
  const warehouseDir = join(root, 'warehouse')
  const dbDir = join(root, 'uncreated-ledger-dir')
  const dbPath = join(dbDir, 'avenlo-core.sqlite')
  await mkdir(sourceDir, { recursive: true })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const store = await PetStore.open(petPath)
  const organizer = new PetFileOrganizer({ dbPath, defaultWarehouseDir: warehouseDir, openInExplorer: () => {} })
  cleanups.push(async () => {
    organizer.close()
    life.abort(new Error('disposed'))
    await store.close()
  })
  const todos = new TodoStore(petPath)
  const bare = new PetUiRemote(ctx, store, life.signal, todos, undefined, undefined, organizer)
  const signal = new AbortController().signal
  const makeInvocation = (isOwner: boolean): RemoteInvocation => ({
    request: { namespace: 'avenloPet', method: 'listOrganizedEntries', args: {} },
    service: 'avenloPetUi',
    peer: {
      id: brandString<PeerId>(isOwner ? 'pet-ledger-owner' : 'pet-ledger-guest'),
      ctx,
      principal: isOwner ? { kind: 'owner' } : { kind: 'pet-test-guest' },
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  })
  const owner = ctx.extend({ invocation: makeInvocation(true) }).avenloPetUi
  const guest = ctx.extend({ invocation: makeInvocation(false) }).avenloPetUi

  // 1. Owner authorization guard rejects guest and bare unauthenticated calls
  await expect(guest.listOrganizedEntries(undefined, signal)).rejects.toThrow(/owner|拥有者/)
  await expect(bare.listOrganizedEntries({}, signal)).rejects.toThrow(/owner|拥有者/)

  // 2. Reading before any file has been organized returns [] without creating DB file or directory
  expect(await owner.listOrganizedEntries(undefined, signal)).toEqual([])
  expect(existsSync(dbPath)).toBe(false)
  expect(existsSync(dbDir)).toBe(false)

  // 3. Populate ledger entries across categories and lifecycle states (moved, refiled, undone)
  const invoiceFile = join(sourceDir, '差旅发票.txt')
  const docFile = join(sourceDir, '项目笔记.md')
  const photoFile = join(sourceDir, 'DSC_0001.png')
  await writeFile(invoiceFile, '差旅报销发票 180 元', 'utf8')
  await writeFile(docFile, '# 会议纪要\n普通文本', 'utf8')
  await writeFile(photoFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

  const resInvoice = await owner.organizeFiles({ paths: [invoiceFile] }, signal)
  const resDoc = await owner.organizeFiles({ paths: [docFile] }, signal)
  const resPhoto = await owner.organizeFiles({ paths: [photoFile] }, signal)
  const invoiceEntry = resInvoice.entries[0]!
  const docEntry = resDoc.entries[0]!
  const photoEntry = resPhoto.entries[0]!

  // Refile docEntry into 学习资料 (status becomes 'refiled'), and undo photoEntry (status becomes 'undone')
  const refileResult = await owner.refileOrganizedEntry({ entryId: docEntry.entryId, category: '学习资料' }, signal)
  expect(refileResult.ok).toBe(true)
  expect(refileResult.entry?.status).toBe('refiled')

  const undoResult = await owner.undoOrganizedEntry({ entryId: photoEntry.entryId }, signal)
  expect(undoResult.ok).toBe(true)
  expect(undoResult.entry?.status).toBe('undone')

  // 4. Default & 'all' return newest-first
  const allEntries = await owner.listOrganizedEntries(undefined, signal)
  expect(allEntries).toHaveLength(3)
  expect(allEntries[0]?.entryId).toBe(photoEntry.entryId)
  expect(allEntries[1]?.entryId).toBe(docEntry.entryId)
  expect(allEntries[2]?.entryId).toBe(invoiceEntry.entryId)
  for (let i = 1; i < allEntries.length; i += 1) {
    expect(allEntries[i - 1]!.updatedAt).toBeGreaterThanOrEqual(allEntries[i]!.updatedAt)
  }

  // 5. Status filtering: 'moved' includes active moved+refiled entries; 'undone' includes only undone entries
  const movedEntries = await owner.listOrganizedEntries({ status: 'moved' }, signal)
  expect(movedEntries.map(e => e.entryId)).toEqual([docEntry.entryId, invoiceEntry.entryId])

  const undoneEntries = await owner.listOrganizedEntries({ status: 'undone' }, signal)
  expect(undoneEntries.map(e => e.entryId)).toEqual([photoEntry.entryId])
  expect(undoneEntries[0]?.status).toBe('undone')

  // 6. Category filtering (standalone and combined with status)
  const studyEntries = await owner.listOrganizedEntries({ category: '学习资料' }, signal)
  expect(studyEntries.map(e => e.entryId)).toEqual([docEntry.entryId])
  expect(await owner.listOrganizedEntries({ status: 'undone', category: '学习资料' }, signal)).toEqual([])
  expect(await owner.listOrganizedEntries({ category: '不存在的分类' }, signal)).toEqual([])

  // 7. Limit clamping: <=0 clamps to 1, fractional truncates, >200 clamps to 200, NaN defaults to 50
  expect((await owner.listOrganizedEntries({ limit: 0 }, signal)).map(e => e.entryId)).toEqual([photoEntry.entryId])
  expect((await owner.listOrganizedEntries({ limit: -99 }, signal)).map(e => e.entryId)).toEqual([photoEntry.entryId])
  expect((await owner.listOrganizedEntries({ limit: 2.9 }, signal)).map(e => e.entryId)).toEqual([
    photoEntry.entryId,
    docEntry.entryId,
  ])
  expect(await owner.listOrganizedEntries({ limit: 500 }, signal)).toHaveLength(3)
  expect(await owner.listOrganizedEntries({ limit: Number.NaN }, signal)).toHaveLength(3)

  // Verify default limit (50) and strict upper bound clamping (200) with >200 ledger entries
  const batchA: string[] = []
  const batchB: string[] = []
  for (let i = 0; i < 205; i += 1) {
    const file = join(sourceDir, `bulk-${String(i).padStart(3, '0')}.txt`)
    await writeFile(file, `plain note ${String(i)}`, 'utf8')
    if (i < 105) batchA.push(file)
    else batchB.push(file)
  }
  expect((await owner.organizeFiles({ paths: batchA }, signal)).entries).toHaveLength(105)
  expect((await owner.organizeFiles({ paths: batchB }, signal)).entries).toHaveLength(100)
  // Default limit is 50 when more than 50 entries exist
  expect(await owner.listOrganizedEntries(undefined, signal)).toHaveLength(50)
  // Requests above 200 clamp strictly to 200
  expect(await owner.listOrganizedEntries({ limit: 250 }, signal)).toHaveLength(200)
  expect(await owner.listOrganizedEntries({ limit: Number.POSITIVE_INFINITY }, signal)).toHaveLength(200)

  // 8. Invalid status filter fails closed
  const invalidStatusRequest = JSON.parse('{"status":"bogus"}') as { status?: 'moved' | 'undone' | 'all' }
  await expect(owner.listOrganizedEntries(invalidStatusRequest, signal)).rejects.toThrow(/status/)

  // 9. Cold read-only query from a fresh PetFileOrganizer instance reads existing DB without mutating it
  const coldOrganizer = new PetFileOrganizer({ dbPath, defaultWarehouseDir: warehouseDir, openInExplorer: () => {} })
  cleanups.push(async () => { coldOrganizer.close() })
  expect(coldOrganizer.listEntries({ limit: 2 })).toHaveLength(2)
  expect(coldOrganizer.listEntries({ status: 'undone' }).map(e => e.entryId)).toEqual([photoEntry.entryId])
}, 20_000)

it('enforces incognito session guard in sendEphemeralChat: suppresses digest, personaContext, ambient, recentLearning, and ephemeral cue recording', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const incogSid = SessionId('pet-eph-incognito')
  const fullSid = SessionId('pet-eph-full')
  const realAgent = await create(incogSid)
  const capturedPrompts: string[] = []
  let lensMode: 'incognito' | 'full' | 'throw' = 'incognito'
  let toggleMidFlight = false

  installMockPetLlm(ctx, async ({ prompt, system }) => {
    capturedPrompts.push(`${system ?? ''}\n${prompt}`)
    if (toggleMidFlight) lensMode = 'incognito'
    return { kind: 'text', text: '收到啦，保密聊天中～' }
  })

  const getPetDigest = vi.fn(() => [{ summary: '秘密记忆：主人下周三去体检' }])
  const snapshotFor = vi.fn(() => ({
    persona: { name: '阿橘', description: '私密人设设定关键词' },
    mood: { label: '轻快' },
  }))
  const ambientNow = vi.fn(() => ({
    activity: '小屋泡茶秘密背景',
    summary: '此刻安排: 小屋泡茶秘密背景',
    resting: 'awake',
  }))
  const learningSignalFor = vi.fn(() => ({
    kind: 'confused',
    topic: '秘密学习薄弱点',
    title: '实验台',
    detail: 'x=42',
    at: Date.now(),
    expiresAt: Date.now() + 60_000,
  }))
  const recordEphemeralCue = vi.fn(async () => undefined)

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
    getSessionLens: (sid: string) => {
      if (lensMode === 'throw') throw new Error('lens unavailable')
      return sid === String(incogSid) ? lensMode : 'full'
    },
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryDigest', { getPetDigest }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    silent: () => false,
    snapshotFor,
    ambientNow,
    learningSignalFor,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryConsolidate', { recordEphemeralCue }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-ephemeral-incognito'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  // 1) Incognito session skips digest, personaContext, ambient, recentLearning, and recordOptionalEphemeralMemoryCue
  const incogRes = await ownerCtx.sendEphemeralChat({
    text: '我喜欢喝无痕测试手冲咖啡',
    requestId: 'req-incog-1',
    sessionId: String(incogSid),
  }, life.signal)
  expect(incogRes).toEqual({ ok: true, reply: '收到啦，保密聊天中～' })
  expect(getPetDigest).not.toHaveBeenCalled()
  expect(ambientNow).not.toHaveBeenCalled()
  expect(learningSignalFor).not.toHaveBeenCalled()
  expect(recordEphemeralCue).not.toHaveBeenCalled()
  expect(capturedPrompts[0]).not.toContain('主人下周三去体检')
  expect(capturedPrompts[0]).not.toContain('私密人设设定关键词')
  expect(capturedPrompts[0]).not.toContain('小屋泡茶秘密背景')
  expect(capturedPrompts[0]).not.toContain('秘密学习薄弱点')

  // 2) Throwing getSessionLens fails closed to incognito
  lensMode = 'throw'
  const failClosedRes = await ownerCtx.sendEphemeralChat({
    text: '异常时也必须走无痕',
    requestId: 'req-incog-throw',
    sessionId: String(incogSid),
  }, life.signal)
  expect(failClosedRes.ok).toBe(true)
  expect(getPetDigest).not.toHaveBeenCalled()
  expect(ambientNow).not.toHaveBeenCalled()
  expect(learningSignalFor).not.toHaveBeenCalled()
  expect(recordEphemeralCue).not.toHaveBeenCalled()

  // 3) Mid-flight toggle to incognito suppresses cue recording in commitTurn
  lensMode = 'full'
  toggleMidFlight = true
  const midFlightRes = await ownerCtx.sendEphemeralChat({
    text: '生成中途切到无痕',
    requestId: 'req-incog-midflight',
    sessionId: String(incogSid),
  }, life.signal)
  expect(midFlightRes.ok).toBe(true)
  expect(recordEphemeralCue).not.toHaveBeenCalled()

  // 4) Normal full session still injects context and forwards ephemeral cue
  toggleMidFlight = false
  lensMode = 'full'
  const fullRes = await ownerCtx.sendEphemeralChat({
    text: '我喜欢正常聊天模式',
    requestId: 'req-full-1',
    sessionId: String(fullSid),
  }, life.signal)
  expect(fullRes.ok).toBe(true)
  expect(getPetDigest).toHaveBeenCalled()
  expect(ambientNow).toHaveBeenCalled()
  expect(learningSignalFor).toHaveBeenCalled()
  expect(recordEphemeralCue).toHaveBeenCalledTimes(1)
  expect(capturedPrompts.at(-1)).toContain('主人下周三去体检')
  expect(capturedPrompts.at(-1)).toContain('私密人设设定关键词')
  expect(capturedPrompts.at(-1)).toContain('小屋泡茶秘密背景')
  expect(capturedPrompts.at(-1)).toContain('秘密学习薄弱点')

  life.abort()
})

it('forwards non-synthetic, non-incognito ephemeral pet chat turns to optional avenloCompanion.recordOwnerChatPromise', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const fullSid = SessionId('promise-full-session')
  const incogSid = SessionId('promise-incog-session')
  const workspaceSid = SessionId('promise-workspace-session')
  const realAgent = await create(fullSid)

  const generateSpy = vi.fn<() => Promise<{ kind: 'text'; text: string } | { kind: 'unavailable' }>>(async () => ({
    kind: 'text',
    text: '好呀，我记着提醒你～',
  }))
  installMockPetLlm(ctx, () => generateSpy())

  const observedSignals: AbortSignal[] = []
  const recordOwnerChatPromise = vi.fn(async (_input: Record<string, unknown>, signal?: AbortSignal) => {
    if (signal !== undefined) observedSignals.push(signal)
    return true
  })

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    snapshot: () => ({ persona: { name: '小鱼' } }),
    recordOwnerChatPromise,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
    getSessionLens: (sid: string) => {
      if (sid === String(incogSid)) return 'incognito'
      if (sid === String(workspaceSid)) return 'workspace'
      return 'full'
    },
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const ownerCtx = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-promise-capture'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  // 1) Normal non-synthetic turn with explicit sessionId forwards both owner prompt and assistant reply with active signals
  const res1 = await ownerCtx.sendEphemeralChat({
    text: '我答应你今晚十点前把报告发出去',
    requestId: 'req-promise-1',
    sessionId: String(fullSid),
  }, life.signal)
  await Promise.resolve()
  expect(res1).toEqual({ ok: true, reply: '好呀，我记着提醒你～' })
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(2)
  expect(recordOwnerChatPromise).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      sessionId: String(fullSid),
      text: '我答应你今晚十点前把报告发出去',
      messageId: 'req-promise-1',
      source: 'pet_ephemeral_chat',
    }),
    expect.any(AbortSignal),
  )
  expect(recordOwnerChatPromise).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      sessionId: String(fullSid),
      text: '好呀，我记着提醒你～',
      messageId: 'assistant:req-promise-1',
      source: 'pet_ephemeral_chat',
      role: 'assistant',
    }),
    expect.any(AbortSignal),
  )
  expect(observedSignals[0]?.aborted).toBe(false)
  expect(observedSignals[1]?.aborted).toBe(false)

  // 2) Normal turn without sessionId falls back to avenlo-pet:<petKey> for both owner and assistant records
  const res2 = await ownerCtx.sendEphemeralChat({
    text: '明天一定早起跑步',
    requestId: 'req-promise-2',
  }, life.signal)
  expect(res2.ok).toBe(true)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(4)
  const secondOwnerPayload = recordOwnerChatPromise.mock.calls[2]?.[0]
  expect(secondOwnerPayload?.sessionId).toMatch(/^avenlo-pet:/u)
  expect(secondOwnerPayload).toMatchObject({
    text: '明天一定早起跑步',
    messageId: 'req-promise-2',
    source: 'pet_ephemeral_chat',
  })
  const secondAssistantPayload = recordOwnerChatPromise.mock.calls[3]?.[0]
  expect(secondAssistantPayload).toMatchObject({
    sessionId: secondOwnerPayload?.sessionId,
    text: '好呀，我记着提醒你～',
    messageId: 'assistant:req-promise-2',
    source: 'pet_ephemeral_chat',
    role: 'assistant',
  })

  // 3) Synthetic turn does NOT call recordOwnerChatPromise
  const res3 = await ownerCtx.sendEphemeralChat({
    text: '（用户摸了摸头）',
    requestId: 'req-promise-synthetic',
    sessionId: String(fullSid),
    synthetic: true,
    displayUserText: '摸了摸头',
  }, life.signal)
  expect(res3.ok).toBe(true)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(4)

  // 4) Incognito turn does NOT call recordOwnerChatPromise
  const res4 = await ownerCtx.sendEphemeralChat({
    text: '无痕模式下说的话不能落承诺',
    requestId: 'req-promise-incog',
    sessionId: String(incogSid),
  }, life.signal)
  expect(res4.ok).toBe(true)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(4)

  // 5) Workspace-isolated lens turn does NOT leak global promises
  const res5 = await ownerCtx.sendEphemeralChat({
    text: '工作区隔离模式下我答应明天交付文档',
    requestId: 'req-promise-workspace',
    sessionId: String(workspaceSid),
  }, life.signal)
  expect(res5.ok).toBe(true)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(4)

  // 6) LLM unavailable turn STILL forwards real user promise before generation fails (and emits no assistant record)
  generateSpy.mockResolvedValueOnce({ kind: 'unavailable' })
  const res6 = await ownerCtx.sendEphemeralChat({
    text: '就算模型断线我明天也一定交报告',
    requestId: 'req-promise-unavailable',
    sessionId: String(fullSid),
  }, life.signal)
  expect(res6.ok).toBe(false)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(5)
  expect(recordOwnerChatPromise).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionId: String(fullSid),
      text: '就算模型断线我明天也一定交报告',
      messageId: 'req-promise-unavailable',
      source: 'pet_ephemeral_chat',
    }),
    expect.any(AbortSignal),
  )

  // 7) Pre-aborted caller signal throws immediately BEFORE allocating flight, calling LLM, or recording promises
  const genCallsBeforePreAbort = generateSpy.mock.calls.length
  const preAborted = new AbortController()
  preAborted.abort(new Error('pre-aborted caller'))
  await expect(ownerCtx.sendEphemeralChat({
    text: '我答应你一会儿发消息',
    requestId: 'req-promise-pre-aborted',
    sessionId: String(fullSid),
  }, preAborted.signal)).rejects.toThrow('pre-aborted caller')
  expect(generateSpy.mock.calls.length).toBe(genCallsBeforePreAbort)
  expect(recordOwnerChatPromise).toHaveBeenCalledTimes(5)

  // 8) Synthetic flag is part of request identity for cached & in-flight deduplication
  await expect(ownerCtx.sendEphemeralChat({
    text: '我答应你今晚十点前把报告发出去',
    requestId: 'req-promise-1',
    sessionId: String(fullSid),
    synthetic: true,
  }, life.signal)).rejects.toThrow(/identity mismatch/u)

  const inFlightGate = Promise.withResolvers<{ kind: 'text'; text: string }>()
  generateSpy.mockImplementationOnce(async () => inFlightGate.promise)
  const pendingReal = ownerCtx.sendEphemeralChat({
    text: '并发身份校验',
    requestId: 'req-promise-synth-flight',
    sessionId: String(fullSid),
  }, life.signal)
  await expect(ownerCtx.sendEphemeralChat({
    text: '并发身份校验',
    requestId: 'req-promise-synth-flight',
    sessionId: String(fullSid),
    synthetic: true,
  }, life.signal)).rejects.toThrow(/identity mismatch/u)
  inFlightGate.resolve({ kind: 'text', text: '收到啦' })
  expect(await pendingReal).toEqual({ ok: true, reply: '收到啦' })

  life.abort()
})

it('preserves static KV-cache system prompt across minutes, maintains bounded 4-turn rolling pet memory with 15-min TTL & lastTurnAt, surfaces duePromises, and isolates incognito/workspace/dispose', async () => {
  const { root, store } = await routingFixture()
  const ctx = new Context()
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const baseNow = new Date('2026-11-26T15:00:00+08:00').getTime()
  let fakeNow = baseNow
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
  cleanups.push(async () => {
    nowSpy.mockRestore()
    life.abort()
    await ctx.fiber.dispose()
  })

  type CapturedCall = {
    readonly system?: string | undefined
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: ReadonlyArray<{ readonly text?: string }> }>
  }
  const capturedCalls: CapturedCall[] = []
  const fullSid = SessionId('pet-kv-full')
  const workspaceSid = SessionId('pet-kv-workspace')
  const incognitoSid = SessionId('pet-kv-incognito')

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', { list: () => [], get: () => undefined }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
    getSessionLens: (sid: string) => {
      if (sid === String(workspaceSid)) return 'workspace'
      if (sid === String(incognitoSid)) return 'incognito'
      return 'full'
    },
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloCompanion', {
    silent: () => false,
    snapshotFor: () => ({
      persona: { name: '阿橘', description: '毒舌猫系桌宠' },
    }),
    ambientNow: () => ({
      activity: '晒太阳发呆',
      summary: '此刻安排: 晒太阳发呆',
      duePromises: [{ text: '今晚十一点前睡觉' }, '周末整理相册'],
    }),
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
    prepareCall: vi.fn(async () => ({
      config: {},
      async *stream(input: CapturedCall) {
        capturedCalls.push({ system: input.system, messages: input.messages })
        yield { type: 'text-delta', text: `回复-${String(capturedCalls.length)}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })),
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const owner = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-kv-rolling-memory'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const msgText = (call: CapturedCall, idx: number): string => call.messages[idx]?.content[0]?.text ?? ''

  // Turn 1 at 15:00 -> static system has no clock/duePromises; trailing user carries clock + 本次对话刚开始 + duePromises
  await owner.sendEphemeralChat({ text: '我刚买了一杯冰美式', requestId: 'kv-1', sessionId: String(fullSid) }, life.signal)
  const c1 = capturedCalls.at(-1)!
  expect(c1.system).toContain('阿橘')
  expect(c1.system).not.toContain('15:00')
  expect(c1.system).not.toContain('今晚十一点前睡觉')
  expect(c1.messages).toHaveLength(1)
  expect(msgText(c1, 0)).toContain('15:00')
  expect(msgText(c1, 0)).toContain('本次对话刚开始')
  expect(msgText(c1, 0)).toContain('近期到期承诺/约定:今晚十一点前睡觉、周末整理相册')

  // Turn 2 at 15:05 -> system prompt is BYTE-IDENTICAL; carries Turn 1 history + real lastTurnAt ("约 5 分钟前")!
  fakeNow = baseNow + 5 * 60_000
  await owner.sendEphemeralChat({ text: '为什么呀', requestId: 'kv-2', sessionId: String(fullSid) }, life.signal)
  const c2 = capturedCalls.at(-1)!
  expect(c2.system).toBe(c1.system)
  expect(c2.messages).toHaveLength(3)
  expect(msgText(c2, 0)).toBe('我刚买了一杯冰美式')
  expect(msgText(c2, 1)).toBe('回复-1')
  expect(msgText(c2, 2)).toContain('15:05')
  expect(msgText(c2, 2)).toContain('距上次说话约 5 分钟前')
  expect(msgText(c2, 2)).toContain('为什么呀')

  // Strict isolation: incognito & workspace sessions neither read NOR write the pet's rolling buffer
  fakeNow = baseNow + 6 * 60_000
  await owner.sendEphemeralChat({ text: '无痕秘密消息', requestId: 'kv-incog', sessionId: String(incognitoSid) }, life.signal)
  const cIncog = capturedCalls.at(-1)!
  expect(cIncog.messages).toHaveLength(1)
  expect(msgText(cIncog, 0)).toContain('本次对话刚开始')
  expect(msgText(cIncog, 0)).not.toContain('冰美式')

  fakeNow = baseNow + 7 * 60_000
  await owner.sendEphemeralChat({ text: '工作区秘密消息', requestId: 'kv-ws', sessionId: String(workspaceSid) }, life.signal)
  const cWs = capturedCalls.at(-1)!
  expect(cWs.messages).toHaveLength(1)
  expect(msgText(cWs, 0)).toContain('本次对话刚开始')
  expect(msgText(cWs, 0)).not.toContain('冰美式')

  // Turns 3, 4, 5, 6 in full session: rolling window caps cleanly at 4 prior turns (9 messages) & never leaks incognito/workspace
  for (const [offsetMin, text, reqId] of [
    [8, '第三轮话题', 'kv-3'],
    [9, '第四轮话题', 'kv-4'],
    [10, '第五轮话题', 'kv-5'],
    [11, '刚才那个呢', 'kv-6'],
  ] as const) {
    fakeNow = baseNow + offsetMin * 60_000
    await owner.sendEphemeralChat({ text, requestId: reqId, sessionId: String(fullSid) }, life.signal)
  }
  const c6 = capturedCalls.at(-1)!
  expect(c6.system).toBe(c1.system)
  expect(c6.messages).toHaveLength(9) // 4 prior turns (8 msgs) + current user msg
  const c6Serialized = JSON.stringify(c6.messages)
  expect(c6Serialized).not.toContain('我刚买了一杯冰美式') // Turn 1 evicted past 4-turn bound
  expect(c6Serialized).not.toContain('无痕秘密消息')
  expect(c6Serialized).not.toContain('工作区秘密消息')
  expect(c6Serialized).toContain('为什么呀') // Turn 2 retained
  expect(c6Serialized).toContain('第五轮话题') // Turn 5 retained

  // 15-min TTL expiry: advancing +16 min past Turn 6 expires rolling history & resets lastTurnAt
  fakeNow = baseNow + 27 * 60_000
  await owner.sendEphemeralChat({ text: '过了一会儿又回来了', requestId: 'kv-ttl', sessionId: String(fullSid) }, life.signal)
  const cTtl = capturedCalls.at(-1)!
  expect(cTtl.system).toBe(c1.system)
  expect(cTtl.messages).toHaveLength(1)
  expect(msgText(cTtl, 0)).toContain('本次对话刚开始')

  // dispose() clears rolling history immediately
  await owner.sendEphemeralChat({ text: '销毁前的一句', requestId: 'kv-pre-dispose', sessionId: String(fullSid) }, life.signal)
  expect(capturedCalls.at(-1)!.messages).toHaveLength(3)
  await ctx.fiber.dispose()

  const ctx2 = new Context()
  const life2 = new AbortController()
  cleanups.push(async () => {
    life2.abort()
    await ctx2.fiber.dispose()
  })
  const callsAfterDispose: CapturedCall[] = []
  Reflect.apply(ctx2.reflect.provide.bind(ctx2.reflect), undefined, ['agents', { list: () => [], get: () => undefined }])
  Reflect.apply(ctx2.reflect.provide.bind(ctx2.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  }])
  Reflect.apply(ctx2.reflect.provide.bind(ctx2.reflect), undefined, ['llm', {
    prepareCall: vi.fn(async () => ({
      config: {},
      async *stream(input: CapturedCall) {
        callsAfterDispose.push({ system: input.system, messages: input.messages })
        yield { type: 'text-delta', text: '重启后回复' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })),
  }])
  new PetUiRemote(ctx2, store, life2.signal, todos)
  const owner2 = ctx2.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-kv-after-dispose'),
        ctx: ctx2,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life2.signal,
        dispose: async () => {},
      },
      signal: life2.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi
  await owner2.sendEphemeralChat({ text: '新实例首句', requestId: 'kv-post-dispose' }, life2.signal)
  expect(callsAfterDispose[0]?.messages).toHaveLength(1)
})

it('scopes pet bubble rolling history and lastTurnAt by (petKey, sessionId) so Session A never leaks into Session B', async () => {
  const { root, store } = await routingFixture()
  const ctx = new Context()
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  const baseNow = new Date('2026-11-26T15:00:00+08:00').getTime()
  let fakeNow = baseNow
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
  cleanups.push(async () => {
    nowSpy.mockRestore()
    life.abort()
    await ctx.fiber.dispose()
  })

  type CapturedCall = {
    readonly system?: string | undefined
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: ReadonlyArray<{ readonly text?: string }> }>
  }
  const capturedCalls: CapturedCall[] = []
  const sessionA = SessionId('pet-hist-session-a')
  const sessionB = SessionId('pet-hist-session-b')

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', { list: () => [], get: () => undefined }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
    getSessionLens: () => 'full',
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['llm', {
    prepareCall: vi.fn(async () => ({
      config: {},
      async *stream(input: CapturedCall) {
        capturedCalls.push({ system: input.system, messages: input.messages })
        yield { type: 'text-delta', text: `泡泡回复-${String(capturedCalls.length)}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })),
  }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const owner = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-session-history-scope'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  const msgText = (call: CapturedCall, idx: number): string => call.messages[idx]?.content[0]?.text ?? ''

  // Turn 1 in Session A on default pet
  await owner.sendEphemeralChat({ text: '会话A专属秘密话题', requestId: 'sess-a-1', sessionId: String(sessionA) }, life.signal)
  expect(capturedCalls[0]?.messages).toHaveLength(1)
  expect(msgText(capturedCalls[0]!, 0)).toContain('本次对话刚开始')

  // Turn 1 in Session B on the EXACT SAME pet 5 minutes later MUST start clean (zero leak of turns or lastTurnAt)
  fakeNow = baseNow + 5 * 60_000
  await owner.sendEphemeralChat({ text: '会话B开场白', requestId: 'sess-b-1', sessionId: String(sessionB) }, life.signal)
  const callB1 = capturedCalls[1]!
  expect(callB1.messages).toHaveLength(1)
  expect(msgText(callB1, 0)).toContain('本次对话刚开始')
  expect(msgText(callB1, 0)).not.toContain('约 5 分钟前')
  expect(JSON.stringify(callB1.messages)).not.toContain('会话A专属秘密话题')

  // Turn 2 in Session A at +7 min retains Session A's own turn & elapsed time without Session B's turn
  fakeNow = baseNow + 7 * 60_000
  await owner.sendEphemeralChat({ text: '会话A追问', requestId: 'sess-a-2', sessionId: String(sessionA) }, life.signal)
  const callA2 = capturedCalls[2]!
  expect(callA2.messages).toHaveLength(3)
  expect(msgText(callA2, 0)).toBe('会话A专属秘密话题')
  expect(msgText(callA2, 2)).toContain('距上次说话约 7 分钟前')
  expect(JSON.stringify(callA2.messages)).not.toContain('会话B开场白')

  // Turn 2 in Session B at +9 min retains Session B's own turn & 4-min elapsed gap without Session A's turns
  fakeNow = baseNow + 9 * 60_000
  await owner.sendEphemeralChat({ text: '会话B追问', requestId: 'sess-b-2', sessionId: String(sessionB) }, life.signal)
  const callB2 = capturedCalls[3]!
  expect(callB2.messages).toHaveLength(3)
  expect(msgText(callB2, 0)).toBe('会话B开场白')
  expect(msgText(callB2, 2)).toContain('距上次说话约 4 分钟前')
  expect(JSON.stringify(callB2.messages)).not.toContain('会话A专属秘密话题')

  // Unscoped turn (no sessionId) also stays isolated from Session A and Session B
  fakeNow = baseNow + 10 * 60_000
  await owner.sendEphemeralChat({ text: '无会话首句', requestId: 'sess-none-1' }, life.signal)
  const callNone = capturedCalls[4]!
  expect(callNone.messages).toHaveLength(1)
  expect(msgText(callNone, 0)).toContain('本次对话刚开始')
  expect(JSON.stringify(callNone.messages)).not.toContain('会话A专属秘密话题')
  expect(JSON.stringify(callNone.messages)).not.toContain('会话B开场白')
})

it('gates global pet digest and recordOptionalEphemeralMemoryCue strictly on lens === full (blocking workspace and full->workspace mid-flight)', async () => {
  const { root, store, create } = await routingFixture()
  const ctx = new Context()
  const life = new AbortController()
  const todos = new TodoStore(join(root, 'avenlo-core.sqlite'))
  cleanups.push(async () => {
    life.abort()
    await ctx.fiber.dispose()
  })

  const workspaceSid = SessionId('pet-eph-workspace-only')
  const transitionSid = SessionId('pet-eph-full-to-workspace')
  const fullSid = SessionId('pet-eph-full-lens')
  const realAgent = await create(fullSid)
  const capturedPrompts: string[] = []
  let transitionLens: 'full' | 'workspace' = 'full'

  installMockPetLlm(ctx, async ({ prompt }) => {
    capturedPrompts.push(prompt)
    if (prompt.includes('中途切到工作区隔离')) {
      transitionLens = 'workspace'
    }
    return { kind: 'text', text: '收到啦～' }
  })

  const getPetDigest = vi.fn(() => [{ summary: '全局秘密摘要：主人周末去杭州出差' }])
  const recordEphemeralCue = vi.fn(async () => undefined)

  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['agents', {
    list: () => [realAgent],
    get: () => realAgent,
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
    getSessionLens: (sid: string) => {
      if (sid === String(workspaceSid)) return 'workspace'
      if (sid === String(transitionSid)) return transitionLens
      return 'full'
    },
  }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryDigest', { getPetDigest }])
  Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryConsolidate', { recordEphemeralCue }])

  new PetUiRemote(ctx, store, life.signal, todos)
  const owner = ctx.extend({
    invocation: {
      request: { namespace: 'avenloPet', method: 'sendEphemeralChat', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-workspace-lens-gate'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: life.signal,
        dispose: async () => {},
      },
      signal: life.signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
  }).avenloPetUi

  // 1) Workspace-isolated session MUST NOT read global pet digest or emit global memory cues
  const wsRes = await owner.sendEphemeralChat({
    text: '工作区隔离对话内容',
    requestId: 'req-ws-gate-1',
    sessionId: String(workspaceSid),
  }, life.signal)
  expect(wsRes).toEqual({ ok: true, reply: '收到啦～' })
  expect(getPetDigest).not.toHaveBeenCalled()
  expect(recordEphemeralCue).not.toHaveBeenCalled()
  expect(capturedPrompts[0]).not.toContain('主人周末去杭州出差')

  // 2) Mid-flight transition full -> workspace MUST suppress global memory cue at commit
  const midRes = await owner.sendEphemeralChat({
    text: '中途切到工作区隔离',
    requestId: 'req-ws-gate-mid',
    sessionId: String(transitionSid),
  }, life.signal)
  expect(midRes.ok).toBe(true)
  expect(getPetDigest).toHaveBeenCalledTimes(1)
  expect(recordEphemeralCue).not.toHaveBeenCalled()

  // 3) Full session receives global digest and emits global memory cue
  const fullRes = await owner.sendEphemeralChat({
    text: '正常全量会话内容',
    requestId: 'req-ws-gate-full',
    sessionId: String(fullSid),
  }, life.signal)
  expect(fullRes.ok).toBe(true)
  expect(getPetDigest).toHaveBeenCalledTimes(2)
  expect(recordEphemeralCue).toHaveBeenCalledTimes(1)
  expect(capturedPrompts.at(-1)).toContain('主人周末去杭州出差')
})

it('falls back to sessionless null when only a standard preset root exists and prefers chat or super-agent roots for pet interactions', async () => {
  const { ctx, owner, store } = await routingFixture()
  const signal = new AbortController().signal
  const recordPetInteraction = vi.fn((_session: SessionId | null, _action: string, _signal: AbortSignal) => Promise.resolve(true))
  ctx.reflect.provide('avenloCompanion', { recordPetInteraction })

  const declaration = JSON.stringify({
    id: 'pet-preset-fallback', version: '1', actions: [
      { name: 'idle', file: 'idle.webm', role: 'idle' },
      { name: 'meal', file: 'meal.webm', role: 'action', pool: 'baifan' },
    ],
  })
  const pending = await store.importAppearance(
    declaration, ['idle.webm', 'meal.webm'].map(path => ({ path, dataBase64: 'YQ==' })), 0, signal,
  )
  if (!pending.pendingAppearance) throw new Error('missing candidate')
  await store.confirmAppearance(pending.pendingAppearance.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  const generation = store.view().renderer.generation
  const pet = 'avenlo-pet'
  owner.rendererPetReady(pet, null, generation, signal)

  const standardId = SessionId('pet-preset-standard-root')
  const standardHandle = await ctx.agents.create({
    sessionId: standardId,
    meta: { agentPreset: 'standard' },
    agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
  })
  cleanups.push(() => standardHandle.dispose())

  // A subagent with chat preset must never be selected as a root companion target.
  const chatSubagentHandle = await ctx.agents.create({
    sessionId: SessionId('pet-preset-chat-subagent'),
    meta: { parentSession: standardId, origin: 'subagent', agentPreset: 'chat' },
    agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
  })
  cleanups.push(() => chatSubagentHandle.dispose())

  // 1. Only standard root agent exists -> feed/drink/sleep/gesture all fall back to sessionless null.
  await expect(owner.recordPetFeeding({ petId: pet, treat: 'meal' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordPetFeeding({ petId: pet, treat: 'drink' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordPetFeeding({ petId: pet, sessionId: standardId, treat: 'drink' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordGesture({ petId: pet, gesture: 'petting' }, signal)).resolves.toBe(true)
  await expect(owner.recordPetSleep(pet, standardId, generation, 1, true, signal)).resolves.toBe(true)
  await expect(owner.recordPetGesture(pet, standardId, generation, 1, 'poke', signal)).resolves.toBe(true)
  expect(recordPetInteraction.mock.calls.map(call => call.slice(0, 2))).toEqual([
    [null, 'feed'],
    [null, 'drink'],
    [null, 'drink'],
    [null, 'petting'],
    [null, 'sleep'],
    [null, 'poke'],
  ])

  // 2. When a live chat root exists alongside standard (with standard listed first), prefer chat root.
  recordPetInteraction.mockClear()
  const chatId = SessionId('pet-preset-chat-root')
  const chatHandle = await ctx.agents.create({
    sessionId: chatId,
    meta: { agentPreset: 'chat' },
    agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
  })
  cleanups.push(() => chatHandle.dispose())

  await expect(owner.recordPetFeeding({ petId: pet, treat: 'meal' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordPetFeeding({ petId: pet, treat: 'drink' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordGesture({ petId: pet, gesture: 'soothe' }, signal)).resolves.toBe(true)
  await expect(owner.recordPetSleep(pet, standardId, generation, 2, false, signal)).resolves.toBe(true)
  await expect(owner.recordPetGesture(pet, standardId, generation, 2, 'tickle', signal)).resolves.toBe(true)
  expect(recordPetInteraction.mock.calls.map(call => call.slice(0, 2))).toEqual([
    [chatId, 'feed'],
    [chatId, 'drink'],
    [chatId, 'soothe'],
    [chatId, 'wake'],
    [chatId, 'tickle'],
  ])

  // 3. After chat root is disposed, prefer a live super-agent root over standard.
  await chatHandle.dispose()
  recordPetInteraction.mockClear()
  const superId = SessionId('pet-preset-super-root')
  const superHandle = await ctx.agents.create({
    sessionId: superId,
    meta: { agentPreset: 'super-agent' },
    agentOptions: { provider: 'pet-route-test', model: 'pet-route-test' },
  })
  cleanups.push(() => superHandle.dispose())

  await expect(owner.recordPetFeeding({ petId: pet, treat: 'meal' }, undefined, undefined, undefined, signal)).resolves.toBe(true)
  await expect(owner.recordGesture({ petId: pet, gesture: 'petting' }, signal)).resolves.toBe(true)
  await expect(owner.recordPetSleep(pet, standardId, generation, 3, true, signal)).resolves.toBe(true)
  expect(recordPetInteraction.mock.calls.map(call => call.slice(0, 2))).toEqual([
    [superId, 'feed'],
    [superId, 'petting'],
    [superId, 'sleep'],
  ])
})
