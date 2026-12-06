import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { PetStore } from '../src/store.ts'
import { PetUiRemote } from '../src/remote.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { PetId } from '../src/types.ts'

class Adapter extends LlmAdapter {
  calls = 0
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls++
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '合成回答' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-whisper-reentrancy-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-whisper-reentrancy-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['whisper-reentrancy'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const sessionId = SessionId('reentrant-root')
  const agent = await loop.create(sessionId, { provider: 'whisper-reentrancy', model: 'whisper-reentrancy' })
  const store = await PetStore.open(join(root, 'pet.json')), lifetime = new AbortController()
  cleanup.push(async () => { lifetime.abort(); await store.close() })
  new PetUiRemote(ctx, store, lifetime.signal, new TodoStore(join(root, 'todos.json')))
  const signal = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'requestWhisper', args: {} }, service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('reentrant-owner'), ctx, principal: { kind: 'owner' }, interactions: 'none', signal, dispose: async () => {} },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const owner = ctx.extend({ invocation }).avenloPetUi
  const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
  await store.configure({ enabled: true }, store.view().revision, signal)
  store.rendererReady(null, store.view().renderer.generation)

  return { store, owner, agent, adapter, signal, sessionId, petId: brandString<PetId>('avenlo-pet') }
}

it('does not enqueue or invoke the model when a subscriber cancels synchronously during registration', async () => {
  const { store, owner, agent, adapter, signal, sessionId, petId } = await fixture()
  const requestId = 'cancel-during-registration'
  let called = false, cancelled = false
  const off = store.subscribePet(petId, () => {
    if (called) return
    called = true
    cancelled = store.cancelWhisperFor(petId, requestId)
  })
  const outcome = await owner.requestWhisper(petId, sessionId, requestId, undefined, signal)
    .then(value => ({ value }), (error: unknown) => ({ error }))
  off()
  await agent.whenIdle()

  expect(cancelled).toBe(true)
  const inserted = agent.session.snapshotEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
  expect(inserted.filter(message => message.source.kind === 'avenlo-pet-whisper')).toEqual([])
  expect(agent.inbox.nextTurn.filter(message => message.source.kind === 'avenlo-pet-whisper')).toEqual([])
  expect(adapter.calls).toBe(0)
  expect(outcome).toHaveProperty('error')
})

it('does not enqueue a revoked lease when the identical message is synchronously registered again', async () => {
  const { store, owner, agent, adapter, signal, sessionId, petId } = await fixture()
  const requestId = 'cancel-and-replace-lease'
  const begin = store.beginWhisperFor.bind(store)
  let args: Parameters<PetStore['beginWhisperFor']> | undefined
  vi.spyOn(store, 'beginWhisperFor').mockImplementation((...input) => { args = input; return begin(...input) })
  let called = false, cancelled = false, registeredAgain = false
  const off = store.subscribePet(petId, () => {
    if (called) return
    called = true
    cancelled = store.cancelWhisperFor(petId, requestId)
    if (args === undefined) throw new Error('missing original registration arguments')
    begin(...args)
    registeredAgain = true
  })
  const outcome = await owner.requestWhisper(petId, sessionId, requestId, undefined, signal)
    .then(value => ({ value }), (error: unknown) => ({ error }))
  off()
  await agent.whenIdle()

  expect(cancelled).toBe(true)
  expect(registeredAgain).toBe(true)
  const inserted = agent.session.snapshotEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
  expect(inserted.filter(message => message.source.kind === 'avenlo-pet-whisper')).toEqual([])
  expect(agent.inbox.nextTurn.filter(message => message.source.kind === 'avenlo-pet-whisper')).toEqual([])
  expect(adapter.calls).toBe(0)
  expect(outcome).toHaveProperty('error')
})
