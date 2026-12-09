import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, expect, it, vi } from 'vitest'
import * as memory from '../src/index.ts'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

async function tempStore(maxRecentBytes = 2048) {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-ctx-opt-'))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-ctx-opt-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, store: await MemoryStore.open(dir, { maxRecentBytes, maxRecentItems: 8 }) }
}

class CaptureAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 1_000_000 } })
  }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('strips internal tracking metadata from <recent_memory> and <core_memory> projections', async () => {
  const { store } = await tempStore()
  const origin = SessionId('origin-s')
  const reader = SessionId('reader-s')

  await store.appendRecent({
    text: '用户刚完成 Windows 安装包构建',
    source: { sessionId: origin, seqs: [7], detail: '近期会话观察', nature: 'reported' },
    sharing: 'shared',
  })
  await store.remember({
    category: 'user_fact',
    text: '平时偏好使用 TypeScript 和深色主题',
    source: { sessionId: origin, seqs: [8], detail: '直接表达', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: origin })

  const recentXml = store.renderRecent(reader, new Set(), { sessionId: reader })
  expect(recentXml).toContain('<recent_memory>')
  const recentJson = /<recent_memory>\n([\s\S]*?)\n<\/recent_memory>/.exec(recentXml)?.[1]
  expect(recentJson).toBeDefined()
  const parsedRecent = JSON.parse(recentJson!) as Record<string, unknown>[]
  expect(parsedRecent).toHaveLength(1)
  expect(Object.keys(parsedRecent[0]!).sort()).toEqual(['at', 'text'])
  expect(recentJson).not.toContain('origin-s')
  expect(recentJson).not.toContain('shadowedSeqs')
  expect(recentJson).not.toContain('sharing')

  const coreXml = store.renderCoreContext(reader, new Set(), { sessionId: reader })
  expect(coreXml).toContain('<core_memory>')
  const coreJson = /<core_memory>\n([\s\S]*?)\n<\/core_memory>/.exec(coreXml)?.[1]
  expect(coreJson).toBeDefined()
  const parsedCore = JSON.parse(coreJson!) as Record<string, unknown>[]
  expect(parsedCore).toHaveLength(1)
  expect(Object.keys(parsedCore[0]!).sort()).toEqual(['category', 'scope', 'text'])
  expect(coreJson).not.toContain('"id"')
})

it('pre-recalls long-tail relevant memories offline without duplicating visible or core items and respects scopes/expiry/budget', async () => {
  const { store } = await tempStore(2048)
  const origin = SessionId('seed-s')
  const reader = SessionId('reader-s')
  const wsA = WorkspaceId('ws-alpha')
  const wsB = WorkspaceId('ws-beta')

  // Seed 6 global user_facts so only top-5 appear in <core_memory>; the long-tail item falls outside <core_memory>.
  for (let i = 1; i <= 5; i += 1) {
    const res = await store.remember({
      category: 'user_fact',
      text: `常驻核心偏好 ${String(i)}：沟通保持条理清晰`,
      source: { sessionId: origin, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: origin, workspaceId: wsA })
    await store.setOwnerPreference(
      res.record!.id,
      { importance: 100 - i },
      null,
      new AbortController().signal,
      { sessionId: origin, workspaceId: wsA },
    )
  }

  // Long-tail facts beyond Top-5 core facts:
  await store.remember({
    category: 'user_fact',
    text: '个人饮食禁忌：对海鲜过敏，日料只点熟牛肉乌冬面',
    source: { sessionId: origin, seqs: [20], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: origin, workspaceId: wsA })

  // Visible in current session window -> must NOT be pre-recalled again when seqs [30] is visible
  await store.remember({
    category: 'user_fact',
    text: '正在排查的海鲜冷链配送工单编号是 SC-902',
    source: { sessionId: reader, seqs: [30], detail: 'current', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: reader, workspaceId: wsA })

  // Foreign workspace & expired & draft & private-session items -> must remain isolated
  await store.remember({
    category: 'shared_experience',
    text: 'wsB 专属海鲜过敏应急预案',
    source: { sessionId: origin, seqs: [21], detail: 'wsB', nature: 'reported' },
    scope: { kind: 'workspace', workspaceId: wsB },
  }, { sessionId: origin, workspaceId: wsB })

  await store.remember({
    category: 'user_fact',
    text: '上周短暂海鲜戒口计划已结束',
    source: { sessionId: origin, seqs: [22], detail: 'expired', nature: 'reported' },
    scope: { kind: 'global' },
    expiresAt: '2020-01-01T00:00:00.000Z',
  }, { sessionId: origin, workspaceId: wsA })

  await store.remember({
    category: 'user_fact',
    text: 'origin 会话私有海鲜采购清单',
    source: { sessionId: origin, seqs: [23], detail: 'private', nature: 'reported' },
    scope: { kind: 'session', sessionId: origin },
  }, { sessionId: origin, workspaceId: wsA })

  await store.propose({
    category: 'user_fact',
    text: '未批准的海鲜偏好草稿',
    source: { sessionId: origin, seqs: [24], detail: 'draft', nature: 'reported' },
    scope: { kind: 'global' },
  })

  // Empty, 1-char, or pure stop-word queries produce no noise.
  expect(store.renderRelevantContext(reader, new Set([30]), '', { sessionId: reader, workspaceId: wsA })).toBe('')
  expect(store.renderRelevantContext(reader, new Set([30]), '好', { sessionId: reader, workspaceId: wsA })).toBe('')
  expect(store.renderRelevantContext(reader, new Set([30]), '的是了吗', { sessionId: reader, workspaceId: wsA })).toBe('')

  // Matching query surfaces the long-tail allergy in <recalled_memory> while filtering core, visible, foreign, expired, and draft items.
  const combined = store.renderTurnContext(reader, new Set([30]), { sessionId: reader, workspaceId: wsA }, '今晚去吃日料，海鲜能吃吗？')
  expect(combined).toContain('<core_memory>')
  expect(combined).toContain('<recalled_memory>')
  const recalledSection = /<recalled_memory>\n([\s\S]*?)\n<\/recalled_memory>/.exec(combined)?.[1]
  expect(recalledSection).toBeDefined()
  expect(recalledSection).toContain('熟牛肉乌冬面')
  expect(recalledSection).not.toContain('常驻核心偏好')
  expect(recalledSection).not.toContain('SC-902')
  expect(recalledSection).not.toContain('wsB')
  expect(recalledSection).not.toContain('2020')
  expect(recalledSection).not.toContain('采购清单')
  expect(recalledSection).not.toContain('草稿')
  expect(Buffer.byteLength(combined, 'utf8')).toBeLessThanOrEqual(2048)

  // Query matching only an item already inside <core_memory> must not duplicate it inside <recalled_memory>.
  const coreOnlyCombined = store.renderTurnContext(reader, new Set([30]), { sessionId: reader, workspaceId: wsA }, '常驻核心偏好 沟通条理清晰')
  expect(coreOnlyCombined).toContain('<core_memory>')
  expect(coreOnlyCombined).not.toContain('<recalled_memory>')
})

it('injects <recalled_memory> from recent user message during a live AgentLoop turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-memory-turn-ctx-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-turn-ctx-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)

  // Seed 6 memories so the allergy fact is strictly outside top-5 <core_memory>.
  const seed = await MemoryStore.open(join(root, 'avenlo', 'memory'))
  const seedSession = SessionId('seed-turn')
  for (let i = 1; i <= 5; i += 1) {
    const res = await seed.remember({
      category: 'user_fact',
      text: `核心习惯 ${String(i)}：直接给代码结果`,
      source: { sessionId: seedSession, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: seedSession })
    await seed.setOwnerPreference(res.record!.id, { importance: 90 - i }, null, new AbortController().signal, { sessionId: seedSession })
  }
  await seed.remember({
    category: 'user_fact',
    text: '对花生和芒果严重过敏，点餐时必须避开',
    source: { sessionId: seedSession, seqs: [10], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  seed.close()

  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)

  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['capture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('live-reader'), { provider: 'capture', model: 'mock' })

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '晚上订餐厅，芒果甜品适合我吗？' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(1)
  const firstMessages = adapter.requests[0]!.messages
  const runtimeMsg = firstMessages.findLast(
    item => item.role === 'user' && item.source?.kind === 'runtime-context',
  )
  const runtimeText = runtimeMsg?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  expect(runtimeText).toContain('<core_memory>')
  expect(runtimeText).not.toContain('<recalled_memory>')

  const recallMsgs = firstMessages.filter(
    item => item.role === 'user' && item.source?.kind === 'avenlo-memory',
  )
  expect(recallMsgs).toHaveLength(1)
  expect(recallMsgs[0]!.source).toEqual({ kind: 'avenlo-memory', form: 'recall' })
  const recallText = recallMsgs[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
  expect(recallText).toContain('<recalled_memory>')
  expect(recallText).toContain('花生和芒果')
})

it('keeps runtime-context prefix stable across multi-turn topic shifts without polluting cues or user source attribution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-memory-kv-stable-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-kv-stable-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)

  // Seed 5 core facts + 2 distinct long-tail facts strictly outside Top-5 <core_memory>.
  const seed = await MemoryStore.open(join(root, 'avenlo', 'memory'))
  const seedSession = SessionId('seed-kv')
  for (let i = 1; i <= 5; i += 1) {
    const res = await seed.remember({
      category: 'user_fact',
      text: `核心习惯 ${String(i)}：回答简洁明了`,
      source: { sessionId: seedSession, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: seedSession })
    await seed.setOwnerPreference(res.record!.id, { importance: 95 - i }, null, new AbortController().signal, { sessionId: seedSession })
  }
  await seed.remember({
    category: 'user_fact',
    text: '对花生和芒果严重过敏，点餐时必须避开',
    source: { sessionId: seedSession, seqs: [10], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  await seed.remember({
    category: 'user_fact',
    text: '手冲咖啡只喝浅烘耶加雪菲，不加奶也不加糖',
    source: { sessionId: seedSession, seqs: [11], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  seed.close()

  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)

  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['capture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const sessionId = SessionId('live-kv-reader')
  const agent = await loop.create(sessionId, { provider: 'capture', model: 'mock' })

  // Turn 1: topic A (芒果过敏)
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '晚上订餐厅，芒果甜品适合我吗？' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  // Turn 2: topic B (手冲咖啡)
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '帮我推荐一款手冲咖啡豆吧' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  // Turn 3: unrelated topic (no recall hit)
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '今天天气不错，随便聊聊' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(3)
  const req1 = adapter.requests[0]!.messages
  const req2 = adapter.requests[1]!.messages
  const req3 = adapter.requests[2]!.messages

  // Prefix of req1 must remain byte-for-byte identical at the head of req2 and req3 (KV-Cache prefix preserved).
  expect(req2.slice(0, req1.length)).toEqual(req1)
  expect(req3.slice(0, req2.length)).toEqual(req2)

  // Session log must contain exactly ONE runtime-context snapshot across all 3 turns.
  const runtimeEvents = agent.session.snapshotEvents().filter(
    event => event.type === 'user/message' && event.data.source.kind === 'runtime-context',
  )
  expect(runtimeEvents).toHaveLength(1)
  const runtimeText = runtimeEvents[0]!.type === 'user/message'
    ? runtimeEvents[0]!.data.content.map(block => block.type === 'text' ? block.text : '').join('')
    : ''
  expect(runtimeText).toContain('<core_memory>')
  expect(runtimeText).not.toContain('<recalled_memory>')

  // Both topic turns delivered their targeted <recalled_memory>; Turn 3 appended none.
  const recallMsgsInReq1 = req1.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  const recallMsgsInReq2 = req2.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  const recallMsgsInReq3 = req3.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  expect(recallMsgsInReq1).toHaveLength(1)
  expect(recallMsgsInReq2).toHaveLength(2)
  expect(recallMsgsInReq3).toHaveLength(2)

  const recall1Text = recallMsgsInReq1[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
  const recall2Text = recallMsgsInReq2[1]!.content.map(block => block.type === 'text' ? block.text : '').join('')
  expect(recall1Text).toContain('<recalled_memory>')
  expect(recall1Text).toContain('花生和芒果')
  expect(recall2Text).toContain('<recalled_memory>')
  expect(recall2Text).toContain('耶加雪菲')

  // Injected recall messages must never be counted as source.kind === 'user' or written into cues.
  const allEvents = agent.session.snapshotEvents()
  const userEvents = allEvents.filter(
    event => event.type === 'user/message' && event.data.source.kind === 'user',
  )
  const recallEventSeqs = new Set(
    allEvents
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-memory')
      .map(event => Number(event.seq)),
  )
  expect(userEvents).toHaveLength(3)
  expect(recallEventSeqs.size).toBe(2)

  await ctx.fiber.dispose()
  const inspectStore = await MemoryStore.open(join(root, 'avenlo', 'memory'))
  try {
    const cues = inspectStore.listUnconsolidatedCues(sessionId)
    expect(cues.some(cue => recallEventSeqs.has(cue.seq))).toBe(false)
    expect(cues.some(
      cue => cue.snippet.includes('<recalled_memory>')
        || cue.snippet.includes('耶加雪菲')
        || cue.snippet.includes('花生和芒果'),
    )).toBe(false)
  } finally {
    inspectStore.close()
  }
})

it('pre-recalls verified avenlo-voice ASR queries via append-only recall without rewriting runtime-context, and skips unverified voice messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-memory-voice-recall-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-voice-recall-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)

  // Seed 5 core facts + 1 long-tail fact strictly outside Top-5 <core_memory>.
  const seed = await MemoryStore.open(join(root, 'avenlo', 'memory'))
  const seedSession = SessionId('seed-voice-recall')
  for (let i = 1; i <= 5; i += 1) {
    const res = await seed.remember({
      category: 'user_fact',
      text: `核心习惯 ${String(i)}：语音回复尽量简短`,
      source: { sessionId: seedSession, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: seedSession })
    await seed.setOwnerPreference(res.record!.id, { importance: 95 - i }, null, new AbortController().signal, { sessionId: seedSession })
  }
  await seed.remember({
    category: 'user_fact',
    text: '对花生和芒果严重过敏，点餐时必须避开',
    source: { sessionId: seedSession, seqs: [10], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  seed.close()

  const verifiedMap = new Map<string, string>()
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  ctx.provide('avenloVoicePresence', {
    hasActiveCall: () => true,
    verifiedAsrTextForMessage: (sid: string, messageId: string) => verifiedMap.get(`${sid}:${messageId}`),
  })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)

  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['capture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const sessionId = SessionId('live-voice-reader')
  const agent = await loop.create(sessionId, { provider: 'capture', model: 'mock' })

  // Turn 1: Unverified avenlo-voice message whose wrapper text mentions 芒果 MUST NOT trigger pre-recall.
  const unverifiedVoiceMsg = createUserMessage({
    content: [{ type: 'text', text: '[voice handoff] 芒果甜品适合我吗？' }],
    source: { kind: 'avenlo-voice' },
  })
  agent.followup(unverifiedVoiceMsg)
  await agent.whenIdle()

  // Turn 2: Verified avenlo-voice message with opaque wrapper text -> verified ASR text triggers append-only <recalled_memory>.
  const verifiedVoiceMsg = createUserMessage({
    content: [{ type: 'text', text: '[voice handoff wrapper]' }],
    source: { kind: 'avenlo-voice' },
  })
  verifiedMap.set(`${sessionId}:${verifiedVoiceMsg.id}`, '晚上订餐厅，芒果甜品适合我吗？')
  agent.followup(verifiedVoiceMsg)
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(2)
  const req1 = adapter.requests[0]!.messages
  const req2 = adapter.requests[1]!.messages

  // Prefix of req1 remains byte-for-byte identical at the head of req2 (runtime-context is not rewritten).
  expect(req2.slice(0, req1.length)).toEqual(req1)

  const runtimeEvents = agent.session.snapshotEvents().filter(
    event => event.type === 'user/message' && event.data.source.kind === 'runtime-context',
  )
  expect(runtimeEvents).toHaveLength(1)
  const runtimeText = runtimeEvents[0]!.type === 'user/message'
    ? runtimeEvents[0]!.data.content.map(block => block.type === 'text' ? block.text : '').join('')
    : ''
  expect(runtimeText).toContain('<core_memory>')
  expect(runtimeText).not.toContain('<recalled_memory>')

  // Turn 1 (unverified) appended no recall; Turn 2 (verified) appended exactly one <recalled_memory>.
  const recallMsgsInReq1 = req1.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  const recallMsgsInReq2 = req2.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  expect(recallMsgsInReq1).toHaveLength(0)
  expect(recallMsgsInReq2).toHaveLength(1)
  expect(recallMsgsInReq2[0]!.source).toEqual({ kind: 'avenlo-memory', form: 'recall' })
  const recallText = recallMsgsInReq2[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
  expect(recallText).toContain('<recalled_memory>')
  expect(recallText).toContain('花生和芒果')
})

it('triggers pre-step <recalled_memory> for unified avenlo-pet messages and keeps stable cache identical across new surface seqs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-pet-recall-'))
  cleanups.push(async () => rm(dir, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', dir)

  const seedStore = await MemoryStore.open(join(dir, 'avenlo', 'memory'), { maxRecentBytes: 4096, maxRecentItems: 8 })
  const seedSession = SessionId('pet-seed-s')
  for (let i = 1; i <= 5; i += 1) {
    const res = await seedStore.remember({
      category: 'user_fact',
      text: `核心准则 ${String(i)}：尽量先给出结论`,
      source: { sessionId: seedSession, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: seedSession })
    const seededId = res.record?.id
    if (seededId !== undefined) {
      await seedStore.setOwnerPreference(seededId, { importance: 90 - i }, null, new AbortController().signal, { sessionId: seedSession })
    }
  }
  await seedStore.remember({
    category: 'user_fact',
    text: '桌面宠物偏好：晚上讨论旅行时偏爱京都温泉旅馆',
    source: { sessionId: seedSession, seqs: [40], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  await seedStore.appendRecent({
    text: '今天刚整理完旅行攻略清单',
    source: { sessionId: seedSession, seqs: [41], detail: 'seed', nature: 'reported' },
    sharing: 'shared',
  })

  const stableA = seedStore.renderStableContext(SessionId('pet-live-s'), new Set([1, 2]), { sessionId: SessionId('pet-live-s') })
  const stableB = seedStore.renderStableContext(SessionId('pet-live-s'), new Set([1, 2, 3, 4]), { sessionId: SessionId('pet-live-s') })
  expect(stableA).toBe(stableB)
  expect(stableA).toContain('<recent_memory>')

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)

  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['capture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const petSession = SessionId('pet-live-s')
  const agent = await loop.create(petSession, { provider: 'capture', model: 'mock' })

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '晚上看看京都温泉旅馆推荐哪家？' }],
    source: { kind: 'avenlo-pet', sessionId: petSession, requestId: 'pet-req-1' } as never,
  }))
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(1)
  const firstReq = adapter.requests[0]
  expect(firstReq).toBeDefined()
  if (firstReq === undefined) return
  const recallMsgs = firstReq.messages.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  expect(recallMsgs).toHaveLength(1)
  const recallText = recallMsgs[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  expect(recallText).toContain('<recalled_memory>')
  expect(recallText).toContain('京都温泉旅馆')
})

it('deduplicates <recalled_memory> across consecutive turns via session.surface.nodes and allows 2-char queries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-dedup-turns-'))
  cleanups.push(async () => rm(dir, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', dir)

  const seedStore = await MemoryStore.open(join(dir, 'avenlo', 'memory'), { maxRecentBytes: 4096, maxRecentItems: 8 })
  const seedSession = SessionId('dedup-seed-s')
  for (let i = 1; i <= 5; i += 1) {
    const res = await seedStore.remember({
      category: 'user_fact',
      text: `核心准则 ${String(i)}：保持回答简明直接`,
      source: { sessionId: seedSession, seqs: [i], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: seedSession })
    const seededId = res.record?.id
    if (seededId !== undefined) {
      await seedStore.setOwnerPreference(seededId, { importance: 90 - i }, null, new AbortController().signal, { sessionId: seedSession })
    }
  }
  await seedStore.remember({
    category: 'user_fact',
    text: '饮食忌口：对海鲜和花生严重过敏',
    source: { sessionId: seedSession, seqs: [42], detail: 'seed', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: seedSession })
  seedStore.close()

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)

  const adapter = new CaptureAdapter()
  ctx.llm.registerAdapter(['capture'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('dedup-live-s'), { provider: 'capture', model: 'mock' })

  // Turn 1: 2-char query ("海鲜？") triggers pre-recall and injects <recalled_memory> into session surface.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '海鲜？' }],
    source: { kind: 'user', rpcId: 'turn-1-short' },
  }))
  await agent.whenIdle()

  // Turn 2: follow-up on the same topic ("海鲜过敏") should see Turn 1 recall via surface.nodes + eventAt and deduplicate.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: '再说说海鲜过敏的事' }],
    source: { kind: 'user', rpcId: 'turn-2-same-topic' },
  }))
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(2)
  const req1 = adapter.requests[0]
  const req2 = adapter.requests[1]
  expect(req1).toBeDefined()
  expect(req2).toBeDefined()
  if (req1 === undefined || req2 === undefined) return

  const recallInReq1 = req1.messages.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  expect(recallInReq1).toHaveLength(1)
  const recallText1 = recallInReq1[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
  expect(recallText1).toContain('<recalled_memory>')
  expect(recallText1).toContain('对海鲜和花生严重过敏')

  // Verify surface.nodes + eventAt recorded Turn 1's recall message.
  const surfaceRecalls = agent.session.surface.nodes
    .map(seq => agent.session.eventAt(seq))
    .filter(event => event?.type === 'user/message' && event.data.source.kind === 'avenlo-memory')
  expect(surfaceRecalls).toHaveLength(1)

  // Turn 2 must NOT re-inject the same <recalled_memory> entry (only Turn 1's recall exists in req2).
  const recallInReq2 = req2.messages.filter(item => item.role === 'user' && item.source?.kind === 'avenlo-memory')
  expect(recallInReq2).toHaveLength(1)
})
