import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as companion from '../src/index.ts'
import { CompanionStore } from '../src/store.ts'
import type { CompanionLifestyleView, PersonaRecord } from '../src/types.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const signal = () => new AbortController().signal
const pickBase = (persona: PersonaRecord) => ({ name: persona.name, description: persona.description, style: persona.style })
const trackedFiles = ['persona.json', 'mood.json', 'vitals.json', 'body.json', 'physiology.json', 'life-settings.json', 'diary.json', 'promises.json', 'schedule.json']

async function files(directory: string): Promise<[string, string | null][]> {
  return Promise.all(trackedFiles.map(async (name) => {
    try {
      return [name, await readFile(join(directory, name), 'utf8')] as [string, string]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [name, null] as [string, null]
      throw error
    }
  }))
}

function tempRoot(prefix: string, root: string): void {
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
}

async function storeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-growth-baseline-store-'))
  tempRoot('avenlo-growth-baseline-store-', root)
  vi.stubEnv('DSH_HOME', root)
  const directory = join(root, 'avenlo', 'companion'), path = join(directory, 'persona.json')
  return { root, directory, path, baselinePath: join(directory, 'persona-baseline.json'), store: await CompanionStore.open(path) }
}

it('saves, reads and restores a versioned persona baseline without touching growth, mood or vitals', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const h = await storeFixture(), session = SessionId('baseline-root')
  await h.store.attachSession(session)
  await h.store.setMood(session, { label: '专注', deltas: { energy: 0.2 }, reason: '基准保存测试' })
  const original = h.store.persona(), base = pickBase(original), before = await files(h.directory)
  expect(await h.store.personaBaseline()).toBeNull()
  await expect(h.store.restorePersonaBaseline()).rejects.toThrow(/基准|baseline/)
  await h.store.savePersonaBaseline()
  expect(await h.store.personaBaseline()).toEqual(base)
  expect(JSON.parse(await readFile(h.baselinePath, 'utf8'))).toEqual({ format: 1, baseline: base })
  // Saving a baseline must not rewrite the persona or any affect file.
  expect(await files(h.directory)).toEqual(before)

  await h.store.addGrowth({ text: '跨会话时先复述目标', source: '隔离测试的模拟特征' })
  await h.store.updatePersona({ name: '后来名字', description: '后来描述', style: { sass: 2, custom: '后来风格' } })
  await h.store.setGrowthEnabled(false)
  const grown = h.store.persona(), mood = h.store.snapshot().mood, vitals = h.store.snapshot().vitals
  const affect = (await files(h.directory)).filter(([name]) => name !== 'persona.json')
  const restored = await h.store.restorePersonaBaseline()
  expect(restored).toEqual(base)
  const after = h.store.persona()
  expect(pickBase(after)).toEqual(base)
  expect(after.growth).toEqual(grown.growth)
  expect(after.growthEnabled).toBe(false)
  expect(h.store.snapshot().mood).toEqual(mood)
  expect(h.store.snapshot().vitals).toEqual(vitals)
  expect((await files(h.directory)).filter(([name]) => name !== 'persona.json')).toEqual(affect)
  const reopened = await CompanionStore.open(h.path)
  expect(reopened.persona()).toEqual(after)
  expect(await reopened.personaBaseline()).toEqual(base)
})

it('does not let a missing or corrupt baseline block startup or get overwritten', async () => {
  const h = await storeFixture()
  expect(await (await CompanionStore.open(h.path)).personaBaseline()).toBeNull()
  const corrupt = '{"format":1,"baseline":'
  await writeFile(h.baselinePath, corrupt)
  const reopened = await CompanionStore.open(h.path)
  const personaFile = await readFile(h.path, 'utf8')
  await expect(reopened.personaBaseline()).rejects.toThrow()
  await expect(reopened.savePersonaBaseline()).rejects.toThrow()
  await expect(reopened.restorePersonaBaseline()).rejects.toThrow()
  const canceled = new AbortController()
  canceled.abort(new Error('baseline read canceled'))
  await expect(reopened.personaBaseline(canceled.signal)).rejects.toThrow('baseline read canceled')
  expect(await readFile(h.baselinePath, 'utf8')).toBe(corrupt)
  expect(await readFile(h.path, 'utf8')).toBe(personaFile)
  expect(reopened.persona()).toEqual(h.store.persona())
})

it('clears every growth entry while preserving the persona base and other state', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const h = await storeFixture(), session = SessionId('clear-growth-root')
  await h.store.attachSession(session)
  await h.store.setMood(session, { label: '平静', deltas: { calm: 0.1 }, reason: '清空成长前' })
  await h.store.setVitals(session, { event: 'ate' })
  await h.store.addGrowth({ text: '回答前先确认上下文', source: '隔离测试的模拟特征' })
  const before = h.store.persona(), base = pickBase(before), count = before.growth.length
  const mood = h.store.snapshot().mood, vitals = h.store.snapshot().vitals
  const others = (await files(h.directory)).filter(([name]) => name !== 'persona.json')
  expect(await h.store.clearGrowth()).toBe(count)
  const after = h.store.persona()
  expect(after.growth).toEqual([])
  expect(after.growthEnabled).toBe(true)
  expect(pickBase(after)).toEqual(base)
  expect(h.store.snapshot().mood).toEqual(mood)
  expect(h.store.snapshot().vitals).toEqual(vitals)
  expect((await files(h.directory)).filter(([name]) => name !== 'persona.json')).toEqual(others)
  expect((await CompanionStore.open(h.path)).persona().growth).toEqual([])
})

class Adapter extends LlmAdapter {
  private readonly replies: string[] = []
  readonly requests: GenerateOptions[] = []
  private readonly growthReplies = new Map<SessionId | undefined, string>()
  reply(text: string): void { this.replies.push(text) }
  grow(text: string, sessionId?: SessionId): void { this.growthReplies.set(sessionId, text) }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const growthKey = this.growthReplies.has(request.sessionId) ? request.sessionId : undefined
    const growth = this.growthReplies.get(growthKey)
    if (growth !== undefined) {
      this.growthReplies.delete(growthKey)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: ToolCallId(`settings-growth-${this.requests.length}`), name: 'avenlo_companion_growth',
        arguments: JSON.stringify({ action: 'add', text: growth }),
      } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = this.replies.shift() ?? '收到。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'growth-baseline-test-guest': { readonly kind: 'growth-baseline-test-guest' } }
}

function asPrincipal(ctx: Context, principal: Principal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'personaBaseline', args: {} }, service: 'avenloCompanionUi',
    peer: { id: 'growth-baseline-test' as PeerId, ctx, principal, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation })
}

async function remoteFixture(maxGrowthEntries?: number) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-growth-baseline-remote-'))
  tempRoot('avenlo-growth-baseline-remote-', root)
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  const provider = await ctx.plugin(companion, maxGrowthEntries === undefined ? {} : { maxGrowthEntries })
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const first = await loop.create(SessionId('growth-root-a'), { provider: 'mock', model: 'mock' })
  const second = await loop.create(SessionId('growth-root-b'), { provider: 'mock', model: 'mock' })
  const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
  const directory = join(root, 'avenlo', 'companion')
  const send = async (agent: typeof first, text: string, reply: string): Promise<void> => {
    adapter.reply(reply)
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  return { root, directory, ctx, provider, first, second, owner, send, adapter }
}

it('commits settings growth through the selected root turn and returns the persisted revision', async () => {
  const h = await remoteFixture()
  const text = '先复述目标再展开'
  const ephemeral = vi.spyOn(h.first, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: `- ${text}` })
  h.adapter.grow(text)

  const result = await h.owner.requestGrowthEvolution(h.first, 'current', signal())
  const events = h.first.session.snapshotEvents()
  const source = events.find(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-companion-generation')
  const stored = h.owner.persona(signal()).growth.find(trait => trait.text === text)
  if (source?.type !== 'user/message' || source.data.source.kind !== 'avenlo-companion-generation') throw new Error('missing growth source')
  expect(ephemeral).not.toHaveBeenCalled()
  expect(events.some(event => event.type === 'tool/result' && !event.data.message.isError)).toBe(true)
  expect(result).toMatchObject({ added: 1, traits: [text], receipt: {
    sessionId: h.first.session.id, requestId: source.data.source.requestId, turn: events.findLast(event => event.type === 'turn/end')?.data.turn,
    entries: [{ id: stored?.id, sourceSeq: source.seq, revision: stored?.updatedAt }],
  } })
  expect(stored?.source).toContain(`Session ${h.first.session.id}; source ${source?.seq}`)
  expect(h.second.session.snapshotEvents().some(event => event.type === 'tool/call')).toBe(false)
})

it('uses each owning root without copying history and reports the per-root committed receipts', async () => {
  const h = await remoteFixture()
  await h.send(h.first, '甲会话的独有用户消息', '甲会话的独有助手回复')
  await h.send(h.second, '乙会话的独有用户消息', '乙会话的独有助手回复')
  await h.send(h.second, '两个会话都出现的重复消息', '乙会话重复后的回复')
  await h.send(h.first, '两个会话都出现的重复消息', '甲会话重复后的回复')
  h.adapter.requests.length = 0
  h.adapter.grow('跨会话时先确认共同目标', h.first.session.id)
  h.adapter.grow('给建议前先问偏好', h.second.session.id)
  const result = await h.owner.requestGrowthEvolution(h.first, 'all', signal())
  expect(result).toMatchObject({
    added: 2, traits: ['跨会话时先确认共同目标', '给建议前先问偏好'], scope: 'all',
    roots: [
      { status: 'completed', receipt: { sessionId: h.first.session.id, entries: [expect.any(Object)] } },
      { status: 'completed', receipt: { sessionId: h.second.session.id, entries: [expect.any(Object)] } },
    ],
  })
  for (const [root, own, other] of [[h.first, '甲', '乙'], [h.second, '乙', '甲']] as const) {
    const request = h.adapter.requests.find(item => item.sessionId === root.session.id)
    const text = JSON.stringify(request?.messages)
    expect(text).toContain(`${own}会话的独有用户消息`)
    expect(text).not.toContain(`${other}会话的独有用户消息`)
  }
  expect(JSON.stringify(h.first.session.snapshotEvents())).not.toContain('乙会话的独有用户消息')
  expect(JSON.stringify(h.second.session.snapshotEvents())).not.toContain('甲会话的独有用户消息')
  expect(h.owner.persona(signal()).growth.some(item => item.text === '跨会话时先确认共同目标')).toBe(true)
})

it('keeps default growth evolution scoped to the selected root session', async () => {
  const h = await remoteFixture()
  await h.send(h.first, '仅甲会话的用户消息', '仅甲会话的助手回复')
  await h.send(h.second, '仅乙会话的用户消息', '仅乙会话的助手回复')
  h.adapter.requests.length = 0
  h.adapter.grow('当前会话的表达更简洁')
  const result = await h.owner.requestGrowthEvolution(h.first, 'current', signal())
  expect(result.scope).toBe('current')
  expect(result.added).toBe(1)
  const serialized = JSON.stringify(h.adapter.requests[0]?.messages)
  expect(serialized).toContain('仅甲会话的用户消息')
  expect(serialized).not.toContain('仅乙会话的用户消息')
})

it('reports a failed peer without rolling back the selected root receipt', async () => {
  const h = await remoteFixture()
  h.adapter.grow('给建议前先问偏好', h.first.session.id)
  vi.spyOn(h.second, 'followup').mockImplementation(() => { throw new Error('isolated admission failure') })
  const result = await h.owner.requestGrowthEvolution(h.first, 'all', signal())
  expect(result).toMatchObject({
    added: 1,
    roots: [
      { status: 'completed', receipt: { sessionId: h.first.session.id } },
      { status: 'failed', sessionId: h.second.session.id },
    ],
  })
  expect(h.owner.persona(signal()).growth.some(item => item.text === '给建议前先问偏好')).toBe(true)
})

it('rejects disabled growth before using the model and preserves the existing entries', async () => {
  const h = await remoteFixture()
  const saved = h.owner.persona(signal()).growth
  const entry = saved[0]!
  const generate = vi.spyOn(h.first, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: '- 不应写入' })
  await h.owner.setGlobalGrowthEnabled(false, signal())
  await expect(h.owner.requestGrowthEvolution(h.first, 'current', signal())).rejects.toThrow(/growth is disabled/u)
  expect(generate).not.toHaveBeenCalled()
  await expect(h.owner.editGrowth(entry.id, { enabled: true }, signal())).rejects.toThrow(/growth is disabled/u)
  await expect(h.owner.removeGrowth(entry.id, signal())).rejects.toThrow(/growth is disabled/u)
  expect(h.owner.persona(signal()).growth).toEqual(saved)
})

it('reports a generated trait as unretained when the only slot is pinned', async () => {
  const h = await remoteFixture(1)
  const entry = h.owner.persona(signal()).growth[0]!
  await h.owner.editGrowth(entry.id, { pinned: true }, signal())
  h.adapter.grow('对复杂问题先澄清范围')
  expect(await h.owner.requestGrowthEvolution(h.first, 'current', signal())).toMatchObject({
    added: 0, traits: [], scope: 'current', notRetained: 1, receipt: { entries: [] },
  })
  expect(h.owner.persona(signal()).growth.map(value => value.id)).toEqual([entry.id])
})

it('returns a transient style preview without starting a turn, and rejects rapid duplicate requests', async () => {
  const h = await remoteFixture()
  const base = pickBase(h.owner.persona(signal()))
  await h.owner.savePersona({ name: '试说角色', style: { ...base.style, custom: '试说时先打招呼' } }, base, signal())
  const before = h.first.session.snapshotEvents()
  const complete = Promise.withResolvers<Awaited<ReturnType<typeof h.first.tryGenerateEphemeral>>>()
  const generate = vi.spyOn(h.first, 'tryGenerateEphemeral').mockReturnValue(complete.promise)
  const preview = h.owner.enqueueStyleTrial(h.first, signal())
  await expect(h.owner.enqueueStyleTrial(h.first, signal())).rejects.toThrow(/已有试说/u)
  complete.resolve({ kind: 'text', text: '你好，先从今天聊起。' })
  await expect(preview).resolves.toEqual({ text: '你好，先从今天聊起。' })
  expect(generate).toHaveBeenCalledTimes(1)
  expect(generate.mock.calls[0]?.[0].prompt).toContain('试说时先打招呼')
  expect(generate.mock.calls[0]?.[0].prompt).toContain('试说角色')
  expect(h.first.session.snapshotEvents()).toEqual(before)
  expect(h.first.inbox.nextTurn).toHaveLength(0)
})

it('exposes owner-only baseline save, read and restore while preserving growth', async () => {
  const h = await remoteFixture()
  const base = pickBase(h.owner.persona(signal()))
  expect(await h.owner.personaBaseline(signal())).toBeNull()
  await h.owner.addGrowth('先确认目标再给出步骤', signal())
  await h.owner.savePersonaBaseline(signal())
  expect(await h.owner.personaBaseline(signal())).toEqual(base)
  expect(JSON.parse(await readFile(join(h.directory, 'persona-baseline.json'), 'utf8'))).toEqual({ format: 1, baseline: base })
  await h.owner.savePersona({ name: '改名后' }, base, signal())
  await h.owner.setGlobalGrowthEnabled(false, signal())
  const growth = h.owner.persona(signal()).growth
  const stream: AsyncIterator<CompanionLifestyleView> = h.owner.watchLifestyle('2026-11-16', '2026-11', signal())[Symbol.asyncIterator]()
  await stream.next()
  const changed = stream.next()
  await h.owner.restorePersonaBaseline(signal())
  expect(await changed).toMatchObject({ done: false })
  await stream.return?.()
  const restored = h.owner.persona(signal())
  expect(restored.name).toBe(base.name)
  expect(restored.description).toBe(base.description)
  expect(restored.style).toEqual(base.style)
  expect(restored.growth).toEqual(growth)
  expect(restored.growthEnabled).toBe(false)
  expect(await h.owner.personaBaseline(signal())).toEqual(base)
  const reopened = await CompanionStore.open(join(h.directory, 'persona.json'))
  expect(reopened.persona()).toEqual(restored)
  expect(await reopened.personaBaseline()).toEqual(base)
})

it('streams only the companion desktop expression and follows owner silence changes', async () => {
  const h = await remoteFixture()
  const lifetime = new AbortController()
  const stream = h.owner.watchExpression(lifetime.signal)[Symbol.asyncIterator]()
  const first = await stream.next()
  if (first.done) throw new Error('missing expression event')
  const initial = first.value
  const label: unknown = expect.any(String)
  expect(initial).toEqual({ silent: false, moodLabel: label })
  const changed = stream.next()
  await h.owner.setSilent(true, signal())
  expect(await changed).toEqual({ done: false, value: { ...initial, silent: true } })
  const waiting = stream.next()
  lifetime.abort(new Error('expression disconnected'))
  await expect(waiting).rejects.toThrow('expression disconnected')
})

it('clears growth through the owner UI while leaving other companion files intact', async () => {
  const h = await remoteFixture()
  await h.owner.addGrowth('表达前先确认对方意图', signal())
  const before = h.owner.persona(signal()), base = pickBase(before)
  const others = (await files(h.directory)).filter(([name]) => name !== 'persona.json')
  const result = await h.owner.clearGrowth(signal())
  expect(result).toEqual({ removed: before.growth.length })
  const after = h.owner.persona(signal())
  expect(after.growth).toEqual([])
  expect(after.growthEnabled).toBe(true)
  expect(pickBase(after)).toEqual(base)
  expect((await files(h.directory)).filter(([name]) => name !== 'persona.json')).toEqual(others)
  expect((await CompanionStore.open(join(h.directory, 'persona.json'))).persona().growth).toEqual([])
})

it('refuses every new growth and baseline mutation from a real non-owner invocation', async () => {
  const h = await remoteFixture()
  const guest = asPrincipal(h.ctx, { kind: 'growth-baseline-test-guest' }).avenloCompanionUi
  const personaFile = await readFile(join(h.directory, 'persona.json'), 'utf8')
  await expect(guest.personaBaseline(signal())).rejects.toThrow(/拥有者/)
  await expect(guest.savePersonaBaseline(signal())).rejects.toThrow(/拥有者/)
  await expect(guest.restorePersonaBaseline(signal())).rejects.toThrow(/拥有者/)
  await expect(guest.clearGrowth(signal())).rejects.toThrow(/拥有者/)
  await expect(guest.requestGrowthEvolution(h.first, 'all', signal())).rejects.toThrow(/拥有者/)
  expect(await readFile(join(h.directory, 'persona.json'), 'utf8')).toBe(personaFile)
  await expect(readFile(join(h.directory, 'persona-baseline.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})
