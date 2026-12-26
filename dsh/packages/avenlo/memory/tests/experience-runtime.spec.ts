import { z } from 'zod'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryHost } from '../src/approval.ts'
import { registerExperienceTools } from '../src/experience-tools.ts'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { executeSingleTool } from './memory-test-helpers.ts'

class Adapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function observedEvents(): SessionEvent[] {
  const callId = ToolCallId('call-one')
  return [
    { seq: SessionSeq(0), time: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: SessionSeq(1), time: 2, type: 'user/message', surfaceOp: 'append', data: createUserMessage({ source: { kind: 'user', rpcId: 'human-one' }, content: [{ type: 'text', text: 'synthetic-user-private' }] }) },
    { seq: SessionSeq(2), time: 3, type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'synthetic_check', arguments: '{"private":"synthetic-argument-private"}' } },
    { seq: SessionSeq(3), time: 4, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'synthetic-result-private' }] }) } },
    { seq: SessionSeq(4), time: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: SessionSeq(5), time: 6, type: 'turn/start', data: { turn: 2 } },
  ]
}

function parsed(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value) || typeof result.value.result !== 'string') throw new Error('missing JSON result')
  return z.record(z.string(), z.unknown()).parse(JSON.parse(result.value.result))
}

function parsedList(result: ToolExecutionResult) {
  return z.object({ candidates: z.array(z.object({
    id: z.string(), callId: z.string(), toolName: z.string(), text: z.string(), allowsShared: z.boolean(),
  })) }).parse(parsed(result))
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-experience-'))
  cleanup.push(async () => {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-experience-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  ctx.llm.registerAdapter(['mock'], new Adapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('experience-owner'), { provider: 'mock', model: 'mock' })
  const store = await MemoryStore.open(directory)
  cleanup.push(async () => { store.close() })
  let choice = '保存记忆'
  let onQuestion: ((request: AskUserQuestionRequest) => Promise<void>) | undefined
  const requests: AskUserQuestionRequest[] = []
  const host = new MemoryHost(store, async (request) => {
    requests.push(request)
    await onQuestion?.(request)
    return { answers: request.questions.map(question => ({ id: question.id, selected: [choice] })) }
  })
  let current = observedEvents()
  let inheritedEventCount = 0
  let disposed = 0
  let onObserve: ((signal: AbortSignal) => Promise<void>) | undefined
  const lifetime = new AbortController()
  const observe = async (id: SessionId, signal: AbortSignal) => {
    expect(id).toBe(agent.session.id)
    signal.throwIfAborted()
    await onObserve?.(signal)
    return { events: structuredClone(current), inheritedEventCount, [Symbol.dispose]: () => { disposed++ } }
  }
  const unregister = registerExperienceTools(agent, store, host, lifetime.signal, observe)
  const call = (args: object, signal = new AbortController().signal, caller: Agent = agent) => executeSingleTool(ctx, { name: 'avenlo_memory_experience', callId: ToolCallId('experience-tool'), arguments: args, agent: caller, signal })
  const definition = agent.ctx.tools.get('avenlo_memory_experience', agent)!
  const direct = (args: object, caller: Agent = agent) => {
    const callId = ToolCallId('direct-experience')
    const execution: ToolRunContext = { name: 'avenlo_memory_experience', callId, rootCallId: callId,
      token: Symbol('direct') as ToolExecutionToken, arguments: args, agent: caller, signal: new AbortController().signal,
      deferContext() {}, concludeTurn() {} }
    return definition.execute(args, execution)
  }
  const reopen = () => MemoryStore.open(directory)
  return { ctx, agent, store, host, lifetime, call, direct, observe, reopen, unregister, requests,
    setChoice: (value: string) => { choice = value },
    setQuestion: (value: (request: AskUserQuestionRequest) => Promise<void>) => { onQuestion = value },
    setObserve: (value: (signal: AbortSignal) => Promise<void>) => { onObserve = value },
    setEvents: (events: SessionEvent[]) => { current = events },
    setInherited: (count: number) => { inheritedEventCount = count },
    disposed: () => disposed,
  }
}

it('lists a completed tool report and persists the host-selected source without copying inputs or outputs', async () => {
  const h = await fixture()
  const list = parsedList(await h.call({ action: 'list' }))
  expect(list.candidates).toHaveLength(1)
  expect(list.candidates[0]).toMatchObject({ id: '2:3:4', callId: 'call-one', toolName: 'synthetic_check', allowsShared: true })
  expect(Object.keys(list.candidates[0]!).sort()).toEqual(['allowsShared', 'callId', 'id', 'text', 'toolName'])
  const written = parsed(await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'shared_experience' }))
  expect(written.state).toBe('active')
  const rows = (await h.reopen()).listApproved({ sessionId: h.agent.session.id })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ category: 'shared_experience', scope: { kind: 'session', sessionId: h.agent.session.id }, source: { sessionId: h.agent.session.id, seqs: [1, 2, 3, 4], nature: 'observed' } })
  expect(rows[0]!.text).toContain('同一回合')
  expect(rows[0]!.text).toContain('不证明业务整体完成或用户掌握')
  expect(JSON.stringify({ list, rows })).not.toContain('synthetic-user-private')
  expect(JSON.stringify({ list, rows })).not.toContain('synthetic-argument-private')
  expect(JSON.stringify({ list, rows })).not.toContain('synthetic-result-private')
  expect(h.disposed()).toBe(2)
})

it('does not save a stale candidate after the next observation no longer supports it', async () => {
  const h = await fixture()
  expect(parsedList(await h.call({ action: 'list' })).candidates).toHaveLength(1)
  const failed = observedEvents()
  const result = failed.find(event => event.type === 'tool/result')!
  if (result.type !== 'tool/result') throw new Error('fixture has no result')
  result.data.message = { ...result.data.message, isError: true }
  h.setEvents(failed)
  expect((await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })).isError).toBe(true)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
  expect(h.disposed()).toBe(2)
})

it('retains distinct invocations of the same tool as separate experiences while deduplicating the same event', async () => {
  const h = await fixture(), events = observedEvents(), secondId = ToolCallId('call-two')
  events.push({ type: 'tool/call', seq: SessionSeq(6), time: 7,
    data: { turn: 2, step: 1, callId: secondId, name: 'synthetic_check', arguments: '{}' } })
  events.push({ type: 'tool/result', seq: SessionSeq(7), time: 8, surfaceOp: 'append',
    data: { turn: 2, step: 1, message: createToolResultMessage({ callId: secondId, isError: false, content: [] }) } })
  events.push({ type: 'turn/end', seq: SessionSeq(8), time: 9, data: { turn: 2, reason: { kind: 'completed' } } })
  h.setEvents(events)
  for (const candidate_id of ['2:3:4', '6:7:8']) {
    expect(parsed(await h.call({ action: 'remember', candidate_id, category: 'ai_background' })).state).toBe('active')
  }
  const duplicate = parsed(await h.call({ action: 'remember', candidate_id: '6:7:8', category: 'ai_background' }))
  expect(duplicate.duplicate).toBe(true)
  const records = (await h.reopen()).listApproved({ sessionId: h.agent.session.id })
  expect(records).toHaveLength(2)
  expect(records.map(row => row.source.kind === 'owner-ui' || row.source.kind === 'subagent-proposal' ? [] : row.source.seqs).sort()).toEqual([[2, 3, 4], [6, 7, 8]])
})

it('does not save an experience when the owner explicitly declines retention', async () => {
  const h = await fixture()
  for (const turn of ['source', 'current'] as const) {
    const events = observedEvents()
    if (turn === 'source') {
      const input = events.find(event => event.type === 'user/message')!
      if (input.type !== 'user/message') throw new Error('fixture has no input')
      input.data = createUserMessage({ source: { kind: 'user', rpcId: 'human-one' }, content: [{ type: 'text', text: '请检查，但不要保存这次记录。' }] })
    } else {
      events.push({ type: 'user/message', seq: SessionSeq(6), time: 7, surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user', rpcId: 'human-two' }, content: [{ type: 'text', text: '不要保存刚才的工具记录。' }] }) })
      events.push({ type: 'tool/call', seq: SessionSeq(7), time: 8,
        data: { turn: 2, step: 1, callId: ToolCallId('experience-tool'), name: 'avenlo_memory_experience', arguments: '{}' } })
    }
    h.setEvents(events)
    const outcome = await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })
    expect(outcome.isError, turn).toBe(true)
    expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id }), turn).toEqual([])
  }
})

it('does not recreate a forgotten experience from its still-existing Session events', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const request = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }
  expect(parsed(await h.call(request)).state).toBe('active')
  const old = h.store.listApproved(view)[0]!
  await h.store.forget([old.id], new AbortController().signal, [old], view)
  expect((await h.reopen()).listApproved(view)).toEqual([])
  expect((await h.call(request)).isError).toBe(true)
  expect((await h.reopen()).listApproved(view)).toEqual([])
})

it('filters inherited, unfinished, failed and memory-tool events before offering candidates', async () => {
  const h = await fixture()
  const scenarios: { events: SessionEvent[]; inherited: number }[] = []
  scenarios.push({ events: observedEvents(), inherited: 5 })
  scenarios.push({ events: observedEvents().filter(event => event.type !== 'turn/end'), inherited: 0 })
  const failed = observedEvents()
  const result = failed.find(event => event.type === 'tool/result')!
  if (result.type !== 'tool/result') throw new Error('fixture has no result')
  result.data.message = { ...result.data.message, isError: true }
  scenarios.push({ events: failed, inherited: 0 })
  for (const name of ['avenlo_memory_experience', 'avenlo_recent_note']) {
    const memoryCall = observedEvents()
    const call = memoryCall.find(event => event.type === 'tool/call')!
    if (call.type !== 'tool/call') throw new Error('fixture has no call')
    call.data.name = name
    scenarios.push({ events: memoryCall, inherited: 0 })
  }
  for (const scenario of scenarios) {
    h.setEvents(scenario.events); h.setInherited(scenario.inherited)
    expect(parsedList(await h.call({ action: 'list' })).candidates).toEqual([])
    expect((await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })).isError).toBe(true)
  }
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('does not allow recent memory-tool results to crowd real work out of the bounded candidate list', async () => {
  const h = await fixture(), events = observedEvents().slice(0, 4)
  for (let index = 0; index < 11; index++) {
    const callId = ToolCallId(`memory-${index}`), seq = 4 + index * 2
    events.push({ type: 'tool/call', seq: SessionSeq(seq), time: seq + 1,
      data: { turn: 1, step: index + 2, callId, name: index === 0 ? 'avenlo_recent_note' : 'avenlo_memory_search', arguments: '{}' } })
    events.push({ type: 'tool/result', seq: SessionSeq(seq + 1), time: seq + 2, surfaceOp: 'append',
      data: { turn: 1, step: index + 2, message: createToolResultMessage({ callId, isError: false, content: [] }) } })
  }
  events.push({ type: 'turn/end', seq: SessionSeq(26), time: 27, data: { turn: 1, reason: { kind: 'completed' } } })
  h.setEvents(events)
  const list = parsedList(await h.call({ action: 'list' }))
  expect(list.candidates).toEqual([expect.objectContaining({ id: '2:3:26', toolName: 'synthetic_check' })])
  expect(parsed(await h.call({ action: 'remember', candidate_id: '2:3:26', category: 'ai_background' })).state).toBe('active')
})

it('requires a real owner RPC input for shared experience and still permits AI-only experience', async () => {
  const h = await fixture()
  for (const source of [{ kind: 'user' as const }, { kind: 'user' as const, rpcId: '' },
    { kind: 'user' as const, rpcId: 'guest-id', principal: { kind: 'guest' as const } }]) {
    const events = observedEvents(), input = events.find(event => event.type === 'user/message')!
    if (input.type !== 'user/message') throw new Error('fixture has no input')
    input.data = createUserMessage({ source, content: [{ type: 'text', text: 'private' }] })
    h.setEvents(events)
    expect(parsedList(await h.call({ action: 'list' })).candidates[0]?.allowsShared).toBe(false)
    expect((await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'shared_experience' })).isError).toBe(true)
  }
  const written = parsed(await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }))
  expect(written.state).toBe('active')
  const row = (await h.reopen()).listApproved({ sessionId: h.agent.session.id })[0]!
  expect(row.source).toMatchObject({ sessionId: h.agent.session.id, seqs: [2, 3, 4], nature: 'observed' })
  expect(row.text).not.toContain('用户与我在同一回合互动')
})

it('rejects extra authority fields and invalid categories even through the definition executor', async () => {
  const h = await fixture()
  const base = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }
  for (const extra of [
    { text: 'forged' }, { source: {} }, { sessionId: 'elsewhere' }, { workspaceId: 'elsewhere' }, { approved: true },
    { replaces: 'other' }, { merge: ['other'] }, { derived_from: ['other'] },
  ]) {
    expect((await h.call({ ...base, ...extra })).isError).toBe(true)
    await expect(h.direct({ ...base, ...extra })).rejects.toThrow()
  }
  for (const args of [{ ...base, category: 'user_fact' }, { ...base, category: 'forged' },
    { ...base, candidate_id: '999:999:999' }, { action: 'list', scope: 'global' }]) {
    expect((await h.call(args)).isError).toBe(true)
    await expect(h.direct(args)).rejects.toThrow()
  }
  expect(h.requests).toHaveLength(0)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('resolves explicit and default experience scopes from the official workspace', async () => {
  const h = await fixture()
  const request = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }
  expect((await h.call({ ...request, scope: 'workspace' })).isError).toBe(true)
  const workspaceId = WorkspaceId('experience-workspace')
  const colleagueSessionId = SessionId('colleague')
  h.ctx.provide('workspaceRegistry', { list: () => [{ id: workspaceId, sessionIds: [h.agent.session.id, colleagueSessionId] }] } as never)
  expect(parsed(await h.call({ ...request, scope: 'workspace' })).state).toBe('active')
  const view = { sessionId: h.agent.session.id, workspaceId }
  const row = (await h.reopen()).listApproved(view)[0]!
  expect(row.scope).toEqual({ kind: 'workspace', workspaceId })
  expect(h.requests).toHaveLength(0)
  expect((await h.reopen()).listApproved({ sessionId: SessionId('another') })).toEqual([])
  const written = parsed(await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'shared_experience' }))
  expect(written.state).toBe('active')
  const reopened = await h.reopen()
  expect(reopened.listApproved({ sessionId: colleagueSessionId, workspaceId }).map(item => item.category).sort()).toEqual(['ai_background', 'shared_experience'])
  expect(reopened.listApproved({ sessionId: SessionId('different-project'), workspaceId: WorkspaceId('unrelated-workspace') })).toEqual([])
  expect(h.requests).toHaveLength(0)
})

it('requires the Host confirmation for global scope and preserves storage on cancellation', async () => {
  const h = await fixture()
  const request = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background', scope: 'global' }
  h.setChoice('取消')
  expect(parsed(await h.call(request))).toEqual({ cancelled: true })
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
  expect(h.requests).toHaveLength(1)
  expect(JSON.stringify(h.requests[0]?.questions)).toContain('synthetic_check')
  h.setChoice('保存记忆')
  expect(parsed(await h.call(request)).state).toBe('active')
  const rows = (await h.reopen()).listApproved({ sessionId: SessionId('other') })
  expect(rows).toHaveLength(1)
  expect(rows[0]!.scope).toEqual({ kind: 'global' })
  expect(h.requests).toHaveLength(2)
})

it('retains a cautious experience as a draft without making it visible as approved', async () => {
  const h = await fixture()
  await h.store.setCautious(true)
  const written = parsed(await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }))
  expect(written.state).toBe('draft')
  const reopened = await h.reopen()
  expect(reopened.listApproved({ sessionId: h.agent.session.id })).toEqual([])
  expect(reopened.drafts()).toHaveLength(1)
  expect(reopened.drafts()[0]).toMatchObject({ category: 'ai_background', source: { sessionId: h.agent.session.id, seqs: [2, 3, 4], nature: 'observed' } })
  expect(h.requests).toHaveLength(0)
})

it('refuses a different root, a child root registration, and a caller that is no longer live', async () => {
  const h = await fixture()
  const request = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }
  const other = await h.ctx.agents.create({ sessionId: SessionId('different-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  await expect(h.direct(request, other.agent)).rejects.toThrow(/live Agent/u)
  const child = await h.ctx.agents.create({ sessionId: SessionId('experience-child'), meta: { parentSession: h.agent.session.id, origin: 'subagent' }, agentOptions: { provider: 'mock', model: 'mock' } })
  const removeChildTool = registerExperienceTools(child.agent, h.store, h.host, h.lifetime.signal, h.observe)
  const childResult = await h.call(request, new AbortController().signal, child.agent)
  expect(childResult.isError).toBe(true)
  expect(JSON.stringify(childResult)).toContain('子任务')
  removeChildTool()
  await other.dispose()
  await expect(h.direct(request, other.agent)).rejects.toThrow(/live Agent/u)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('refuses a formerly registered root after its live handle is disposed, even through its retained executor', async () => {
  const h = await fixture()
  const handle = await h.ctx.agents.create({ sessionId: SessionId('expired-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  registerExperienceTools(handle.agent, h.store, h.host, h.lifetime.signal, h.observe)
  const tool = handle.agent.ctx.tools.get('avenlo_memory_experience', handle.agent)!
  const callId = ToolCallId('expired-executor')
  const request = { action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }
  const execution: ToolRunContext = { name: 'avenlo_memory_experience', callId, rootCallId: callId,
    token: Symbol('expired') as ToolExecutionToken, arguments: request, agent: handle.agent, signal: new AbortController().signal,
    deferContext() {}, concludeTurn() {} }
  await handle.dispose()
  await expect(tool.execute(request, execution)).rejects.toThrow(/live Agent/u)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('aborts during observation and removes the registered tool on disposal', async () => {
  const h = await fixture()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  h.setObserve(async () => { entered.resolve(undefined); await release.promise })
  const pending = h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })
  await entered.promise
  h.lifetime.abort()
  release.resolve(undefined)
  expect((await pending).isError).toBe(true)
  expect(h.disposed()).toBe(1)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
  h.unregister()
  expect((await h.call({ action: 'list' })).isError).toBe(true)
})

it('does not commit if its Host is unloaded while a global confirmation is pending', async () => {
  const h = await fixture()
  const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  h.setQuestion(async () => { entered.resolve(undefined); await release.promise })
  const pending = h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background', scope: 'global' })
  await entered.promise
  h.lifetime.abort()
  release.resolve(undefined)
  expect((await pending).isError).toBe(true)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('allows listing experience candidates in plan mode while blocking remember', async () => {
  const h = await fixture()
  await h.ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
  h.ctx.planMode.set(h.agent, true)

  const listed = parsedList(await h.call({ action: 'list' }))
  expect(listed.candidates).toHaveLength(1)
  expect(listed.candidates[0]?.id).toBe('2:3:4')

  const remembered = await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })
  expect(remembered.isError).toBe(true)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])

  h.ctx.planMode.set(h.agent, false)
  const afterExit = parsed(await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' }))
  expect(afterExit.state).toBe('active')
})

it('enforces refuseDeniedWrite on verified avenlo-pet and avenlo-voice messages in the same turn', async () => {
  const h = await fixture()
  const verifiedPet = new Map<string, string>()
  const verifiedVoice = new Map<string, string>()
  h.ctx.provide('avenloPetPresence', {
    verifiedPetTextForMessage: (sid, msgId) => verifiedPet.get(`${sid}:${msgId}`),
    isVerifiedPetMessage: (sid, msgId) => verifiedPet.has(`${sid}:${msgId}`),
  })
  h.ctx.provide('avenloVoicePresence', {
    hasActiveCall: () => true,
    activeCallCount: () => 1,
    verifiedAsrTextForMessage: (sid, msgId) => verifiedVoice.get(`${sid}:${msgId}`),
  })

  const petDenyMsg = createUserMessage({
    source: { kind: 'avenlo-pet', sessionId: h.agent.session.id, requestId: 'pet-deny' } as never,
    content: [{ type: 'text', text: '[harmless wrapper]' }],
  })
  verifiedPet.set(`${h.agent.session.id}:${petDenyMsg.id}`, '别记这次操作')
  const callId = ToolCallId('experience-tool')
  h.setEvents([
    ...observedEvents(),
    { seq: SessionSeq(6), time: 7, type: 'user/message', surfaceOp: 'append', data: petDenyMsg },
    { seq: SessionSeq(7), time: 8, type: 'tool/call', data: { turn: 2, step: 1, callId, name: 'avenlo_memory_experience', arguments: '{}' } },
  ])
  const petDenied = await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'shared_experience' })
  expect(petDenied.isError).toBe(true)

  const voiceDenyMsg = createUserMessage({
    source: { kind: 'avenlo-voice' },
    content: [{ type: 'text', text: '[voice wrapper]' }],
  })
  verifiedVoice.set(`${h.agent.session.id}:${voiceDenyMsg.id}`, '不要保存这次经历')
  h.setEvents([
    ...observedEvents(),
    { seq: SessionSeq(6), time: 7, type: 'user/message', surfaceOp: 'append', data: voiceDenyMsg },
    { seq: SessionSeq(7), time: 8, type: 'tool/call', data: { turn: 2, step: 1, callId, name: 'avenlo_memory_experience', arguments: '{}' } },
  ])
  const voiceDenied = await h.call({ action: 'remember', candidate_id: '2:3:4', category: 'ai_background' })
  expect(voiceDenied.isError).toBe(true)
  expect((await h.reopen()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('does not attach a fixed timeoutMs to avenlo_memory_experience so interactive user confirmation cards never abort prematurely', async () => {
  const h = await fixture()
  const definition = h.agent.ctx.tools.get('avenlo_memory_experience', h.agent)
  expect(definition).toBeDefined()
  expect(definition?.timeoutMs).toBeUndefined()
})
