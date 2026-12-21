import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { PetStore } from '../src/store.ts'
import { readPetStatePayload } from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  replies: string[] = []
  scriptedBlocks: ContentBlock[][] = []
  hold: { started(): void; wait: Promise<void> } | undefined
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const hold = this.hold; this.hold = undefined
    if (hold !== undefined) { hold.started(); await hold.wait }
    const blocks = this.scriptedBlocks.shift() ?? [{ type: 'text' as const, text: this.replies.shift() ?? '合成回应' }]
    for (const [index, block] of blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const cleanup: (() => Promise<void>)[] = []
const legacy = brandString<PetId>('avenlo-pet')
const signal = () => new AbortController().signal
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); closeAllPetCoreDbs() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-whisper-runtime-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-whisper-runtime-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const adapter = new Adapter(); ctx.llm.registerAdapter(['whisper-fixture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('whisper-root'), { provider: 'whisper-fixture', model: 'whisper-fixture' })
  const path = join(root, 'avenlo-core.sqlite'), store = await PetStore.open(path)
  cleanup.push(() => store.close())
  const listeners = [
    ctx.on('agent/inbox/claimed', ({ agent: source, message, turn }) => { store.observeWhisperClaim(source, message, turn) }, { global: true }),
    ctx.on('agent/inbox/discarded', ({ agent: source, message }) => { store.observeWhisperDiscard(source, message) }, { global: true }),
    ctx.on('agent/disposed', ({ agent: source }) => { store.observeWhisperAgentDisposed(source) }, { global: true }),
    ctx.on('session/event', (session, event) => { store.observeWhisperSessionEvent(session, event) }, { global: true }),
  ]
  cleanup.push(async () => { for (const off of listeners) off() })
  const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: Buffer.from('synthetic').toString('base64') }], 0, signal())
  await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal())
  await store.configure({ enabled: true }, store.view().revision, signal())
  store.rendererReadyFor(legacy, null, store.view().renderer.generation)
  const added = await store.addPet(legacy, '第二只', 0, signal())
  store.rendererReadyFor(added.petId, null, store.viewFor(added.petId).renderer.generation)
  const message = (petId: PetId, requestId: string): UserMessage => createUserMessage({
    source: { kind: 'avenlo-pet-whisper', sessionId: agent.session.id, petId, requestId },
    content: [{ type: 'text', text: '请说一句简短的碎碎念。' }],
  })
  const send = (petId: PetId, requestId: string, expiresAt = Date.now() + 60_000): UserMessage => {
    const input = message(petId, requestId)
    store.beginWhisperFor(petId, agent, requestId, input, expiresAt, signal())
    agent.followup(input)
    return input
  }
  return { root, path, ctx, agent, store, adapter, second: added.petId, message, send }
}

function hold(adapter: Adapter): { started: Promise<void>; release(): void } {
  let started!: () => void, release!: () => void
  const ready = new Promise<void>((resolve) => { started = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  adapter.hold = { started, wait }
  return { started: ready, release }
}

it('publishes one completed original-session reply to the requested pet without writing a second history', async () => {
  const h = await fixture(), before = readPetStatePayload(openPetCoreDb(h.path))
  h.adapter.replies.push('合成碎碎念')
  let notices = 0
  const off = h.store.subscribePet(h.second, () => { if (h.store.whisperFor(h.second) !== null) notices++ })
  const input = h.send(h.second, 'request-b')
  await h.agent.whenIdle()
  const output = h.store.whisperFor(h.second)
  expect(output).toMatchObject({ petId: h.second, requestId: 'request-b', sessionId: h.agent.session.id,
    messageId: input.id, generation: h.store.viewFor(h.second).renderer.generation, text: '合成碎碎念' })
  expect(output?.turn).toBeTypeOf('number')
  expect(h.store.whisperFor(legacy)).toBeNull()
  expect(h.agent.session.snapshotEvents().some(event => event.type === 'user/message'
    && event.data.id === input.id && event.data.source.kind === 'avenlo-pet-whisper')).toBe(true)
  const end = h.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')!
  h.store.observeWhisperSessionEvent(h.agent.session, end)
  expect(notices).toBe(1)
  expect(readPetStatePayload(openPetCoreDb(h.path))).toBe(before)
  off()
})

it('publishes only visible text from a reasoning model response without exposing reasoning', async () => {
  const h = await fixture()
  h.adapter.scriptedBlocks.push([
    { type: 'reasoning', text: 'PRIVATE_REASONING_MUST_NOT_APPEAR' },
    { type: 'text', text: '合成的可见短句' },
  ])
  h.send(legacy, 'reasoning-and-text')
  await h.agent.whenIdle()
  const output = h.store.whisperFor(legacy)
  expect(output?.text).toBe('合成的可见短句')
  expect(JSON.stringify(output)).not.toContain('PRIVATE_REASONING_MUST_NOT_APPEAR')
  const reply = h.agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
  expect(reply?.type === 'assistant/message' ? reply.data.message.content.map(block => block.type) : []).toEqual(['reasoning', 'text'])
})

it('does not publish reasoning-only content as a whisper', async () => {
  const h = await fixture()
  h.adapter.scriptedBlocks.push([{ type: 'reasoning', text: 'PRIVATE_REASONING_WITHOUT_VISIBLE_TEXT' }])
  h.send(legacy, 'reasoning-only')
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('does not expose tool names or arguments when the model completes after a tool call', async () => {
  const h = await fixture()
  h.adapter.scriptedBlocks.push([
    { type: 'reasoning', text: 'PRIVATE_TOOL_REASONING' },
    { type: 'tool-call', id: ToolCallId('whisper-fixture-call'), name: 'unavailable_fixture_tool', arguments: '{"private":"tool-input"}' },
  ], [{ type: 'text', text: '工具回合后的可见短句' }])
  h.send(legacy, 'tool-and-final-text')
  await h.agent.whenIdle()
  expect(h.adapter.requests.length).toBeGreaterThan(1)
  const output = h.store.whisperFor(legacy)
  expect(output?.text).toBe('工具回合后的可见短句')
  expect(JSON.stringify(output)).not.toMatch(/PRIVATE_TOOL_REASONING|unavailable_fixture_tool|tool-input/)
})

it('does not send a mixed user steer from the same turn to any pet', async () => {
  const h = await fixture(), gate = hold(h.adapter)
  h.send(h.second, 'mixed-steer')
  try {
    await gate.started
    h.agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '这是其他用户输入' }] }))
  } finally { gate.release() }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(h.second)).toBeNull()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('does not send a result when another input was injected into the same turn', async () => {
  const h = await fixture()
  h.agent.inject(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '另一个输入' }] }))
  h.send(legacy, 'mixed-injection')
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('revokes a canceled request without canceling the root agent or another user followup', async () => {
  const h = await fixture(), gate = hold(h.adapter)
  h.send(legacy, 'canceled')
  const other = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '用户下一条输入' }] })
  try {
    await gate.started
    expect(h.store.cancelWhisperFor(legacy, 'canceled')).toBe(true)
    h.agent.followup(other)
  } finally { gate.release() }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
  expect(h.agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === other.id)).toBe(true)
})

it('rejects output that arrives after its deadline', async () => {
  const h = await fixture(), gate = hold(h.adapter), now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  h.send(legacy, 'expired', now + 1000)
  try { await gate.started; clock.mockReturnValue(now + 1001) }
  finally { gate.release() }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('removes an expired queued request without removing a real user followup', async () => {
  const h = await fixture()
  let entered!: () => void, release!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const releaseGate = new Promise<void>((resolve) => { release = resolve })
  const maintenance = h.agent.runMaintenance(async () => { entered(); await releaseGate })
  await enteredGate
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const other = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '用户自己的消息' }] })
  try {
    const input = h.send(legacy, 'expired-queued', Date.now() + 1000)
    h.agent.followup(other)
    await vi.advanceTimersByTimeAsync(1001)
    expect(h.agent.inbox.nextTurn.some(message => message.id === input.id)).toBe(false)
    expect(h.agent.inbox.nextTurn.some(message => message.id === other.id)).toBe(true)
  } finally {
    vi.useRealTimers()
    release()
    await maintenance
  }
  await h.agent.whenIdle()
  expect(h.agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === other.id)).toBe(true)
  expect(h.agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-pet-whisper')).toBe(false)
})

it('rejects a request whose recorded session does not match the target root session', async () => {
  const h = await fixture(), input = createUserMessage({
    source: { kind: 'avenlo-pet-whisper', sessionId: SessionId('other-session'), petId: legacy, requestId: 'wrong-session' },
    content: [{ type: 'text', text: '请说一句简短的碎碎念。' }],
  })
  expect(() => h.store.beginWhisperFor(legacy, h.agent, 'wrong-session', input, Date.now() + 60_000, signal()))
    .toThrow(/session|identity/i)
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('suppresses an in-flight result when the target pet is hidden', async () => {
  const h = await fixture(), gate = hold(h.adapter)
  h.send(legacy, 'hidden')
  try { await gate.started; await h.store.configureFor(legacy, { enabled: false }, h.store.viewFor(legacy).revision, signal()) }
  finally { gate.release() }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('does not revive a request when another store hides and shows the pet before refresh', async () => {
  const h = await fixture(), second = await PetStore.open(h.path), gate = hold(h.adapter)
  cleanup.push(() => second.close())
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
  const rawRefresh: unknown = Reflect.get(h.store, 'refreshFromDb')
  if (typeof rawRefresh !== 'function') throw new Error('missing refreshFromDb')
  const originalRefresh = (currentSignal: AbortSignal): Promise<void> =>
    Promise.resolve(Reflect.apply(rawRefresh, h.store, [currentSignal]))
  Reflect.set(h.store, 'refreshFromDb', async (currentSignal: AbortSignal) => {
    await refreshGate
    await originalRefresh(currentSignal)
  })
  try {
    h.send(legacy, 'external-hide-show')
    await gate.started
    await second.configureFor(legacy, { enabled: false }, second.viewFor(legacy).revision, signal())
    await second.configureFor(legacy, { enabled: true }, second.viewFor(legacy).revision, signal())
    expect(() => h.store.whisperFor(legacy)).toThrow(/stale/i)
    const hooked: unknown = Reflect.get(h.store, 'refreshFromDb')
    if (typeof hooked !== 'function') throw new Error('missing hooked refreshFromDb')
    const refresh = Promise.resolve(Reflect.apply(hooked, h.store, [signal()]))
    releaseRefresh()
    await refresh
  } finally {
    Reflect.set(h.store, 'refreshFromDb', rawRefresh)
    releaseRefresh()
    gate.release()
  }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})

it('rejects late output after renderer detach or target deletion', async () => {
  const h = await fixture(), first = hold(h.adapter)
  h.send(legacy, 'detached')
  try { await first.started; h.store.rendererDetachedFor(legacy, h.store.view().renderer.generation) }
  finally { first.release() }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
  const second = hold(h.adapter)
  h.send(h.second, 'deleted')
  try { await second.started; await h.store.removePet(h.second, h.store.collectionView().revision, signal()) }
  finally { second.release() }
  await h.agent.whenIdle()
  expect(() => h.store.whisperFor(h.second)).toThrow(/unknown|removed/i)
})

it('does not treat an edited queued message as the original request', async () => {
  const h = await fixture()
  let entered!: () => void, release!: () => void
  const enteredGate = new Promise<void>((resolve) => { entered = resolve })
  const releaseGate = new Promise<void>((resolve) => { release = resolve })
  const maintenance = h.agent.runMaintenance(async () => { entered(); await releaseGate })
  await enteredGate
  try {
    const input = h.send(legacy, 'edited')
    expect(h.agent.inbox.replace(input.id, { ...input, content: [{ type: 'text', text: '被编辑的输入' }] })).toBe(true)
  } finally { release(); await maintenance }
  await h.agent.whenIdle()
  expect(h.store.whisperFor(legacy)).toBeNull()
})
