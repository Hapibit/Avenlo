import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs } from '../src/core-db.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import { experienceCandidates } from '../src/experience.ts'
import {
  LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD,
  resolveLowEvidenceLexicalThreshold,
  resolvePreStepAbstainScore,
} from '../src/index-prestep-helpers.ts'
import { consolidateCues } from '../src/remote.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { evaluateEpistemicRecallState, formatEpistemicGateContext } from '../src/tombstone-abstention.ts'
import { STANDARD_CORE_MEMORY_TOOLS } from '../src/tools.ts'
import type { MemoryId, MemoryView } from '../src/types.ts'
import { getOwnerMemoryUi, spyEphemeralLlm } from './memory-test-helpers.ts'

const cleanups: (() => Promise<void> | void)[] = []
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    closeStoreBudgetLedger(dir)
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-p0-mem-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

class ReplyAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '已确认，我会记住并据此回答你。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已确认，我会记住并据此回答你。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractAvenloMemoryTexts(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.source?.kind === 'avenlo-memory')
    .flatMap(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])))
    .join('\n')
}

function makeRecoveryEvents(turn: number): SessionEvent[] {
  const call1 = ToolCallId(`rec-fail-${String(turn)}`)
  const call2 = ToolCallId(`rec-ok-${String(turn)}`)
  return [
    { seq: SessionSeq(1), time: 1000, type: 'turn/start', data: { turn } },
    {
      seq: SessionSeq(2),
      time: 1010,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: '帮我读取项目配置' }], source: { kind: 'user' } }),
    },
    {
      seq: SessionSeq(3),
      time: 1020,
      type: 'tool/call',
      data: { turn, step: 1, callId: call1, name: 'pwsh', arguments: '{"command":"cat missing.json"}' },
    },
    {
      seq: SessionSeq(4),
      time: 1030,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId: call1,
          content: [{ type: 'text', text: 'ENOENT: missing file' }],
          isError: true,
        }),
        error: { name: 'Error', code: 'ENOENT', reason: 'missing file' },
      },
    },
    {
      seq: SessionSeq(5),
      time: 1040,
      type: 'tool/call',
      data: { turn, step: 2, callId: call2, name: 'read_file', arguments: '{"path":"package.json"}' },
    },
    {
      seq: SessionSeq(6),
      time: 1050,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn,
        step: 2,
        message: createToolResultMessage({
          callId: call2,
          content: [{ type: 'text', text: '{"name":"avenlo"}' }],
          isError: false,
        }),
      },
    },
    { seq: SessionSeq(7), time: 1060, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  ]
}

describe('Long-Term Memory Full-Stack Host Fixes (P0-1/P0-2/P0-3/P0-5/P1-2/P2)', () => {
  it('[P0-1a] same-session turn-1 personal statement -> turn-2 question does NOT emit <memory_evidence_gap> and softens empty-store copy', async () => {
    const emptyGate = evaluateEpistemicRecallState('我对什么过敏？', [], [])
    expect(emptyGate.status).toBe('LOW_EVIDENCE_ABSTAIN')
    expect(emptyGate.guidance).toContain('没有记录')
    expect(emptyGate.guidance).toContain('当前对话')
    expect(emptyGate.guidance).toContain('切勿否认')
    expect(formatEpistemicGateContext(emptyGate)).toContain('<memory_evidence_gap>')

    const home = await makeTempDir('avenlo-p0-mem-same-session-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('sess-p0-same-window')
    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })

    // Turn 1: user states a personal allergy fact in the current conversation window
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我对花生严重过敏，外出吃饭一定要避开花生' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    // Save the fact with source.seqs pointing to the Turn-1 visible seq (so inCurrentWindow === true)
    const visibleSeqs = [...agent.session.surface.nodes].map(Number)
    expect(visibleSeqs.length).toBeGreaterThan(0)
    const memStore = await MemoryStore.open(join(home, 'avenlo'))
    try {
      await memStore.remember({
        category: 'user_fact',
        text: '用户对花生严重过敏，外出吃饭一定要避开花生',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: visibleSeqs, detail: 'same-session turn 1', nature: 'reported' },
      }, { sessionId: sid })
    } finally {
      memStore.close()
    }

    // Turn 2: user asks about the allergy fact stated in Turn 1
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我对什么过敏？' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    const turn2Req = adapter.requests.at(-1)
    expect(turn2Req).toBeDefined()
    const turn2Injected = turn2Req === undefined ? '' : extractAvenloMemoryTexts(turn2Req)
    expect(turn2Injected).not.toContain('<memory_evidence_gap>')
    expect(turn2Injected).not.toContain('<recalled_memory>')
  })

  it('[P0-1b] follow-up question after Turn-1 recalled memory does NOT emit <memory_evidence_gap> or duplicate <recalled_memory>', async () => {
    const home = await makeTempDir('avenlo-p0-mem-followup-recall-')
    vi.stubEnv('DSH_HOME', home)
    const seedSid = SessionId('sess-p0-prior-seed')
    const seedStore = await MemoryStore.open(join(home, 'avenlo'))
    try {
      // Seed the allergy record first so newer global facts fill <core_memory> and keep allergy in <recalled_memory>
      await seedStore.remember({
        category: 'user_fact',
        text: '用户对花生和坚果严重过敏，外出就餐必须避开花生制品',
        scope: { kind: 'global' },
        source: { sessionId: seedSid, seqs: [1], detail: 'allergy', nature: 'reported' },
      }, { sessionId: seedSid })
      for (let i = 0; i < 12; i += 1) {
        const res = await seedStore.remember({
          category: 'user_fact',
          text: `用户日常习惯记录编号${String(i + 1)}：偏好清晨散步并保持规律作息，每天固定安排半小时阅读`,
          scope: { kind: 'global' },
          source: { sessionId: seedSid, seqs: [i + 2], detail: `habit-${String(i)}`, nature: 'reported' },
        }, { sessionId: seedSid })
        if (i < 6 && res.record !== undefined) {
          await seedStore.setOwnerPreference(res.record.id, { pinned: true, importance: 90 }, null, new AbortController().signal)
        }
      }
    } finally {
      seedStore.close()
    }

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-p0-followup-live'), { provider: 'mock', model: 'mock' })

    // Turn 1 recalls the allergy memory via <recalled_memory>
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我对什么过敏？' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    const turn1Injected = extractAvenloMemoryTexts(adapter.requests[0]!)
    expect(turn1Injected).not.toContain('<memory_evidence_gap>')

    // Turn 2 asks a follow-up; excludeTexts skips duplicate <recalled_memory>, epistemic gate still stays grounded
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我之前说我对花生过敏吗？' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    const turn2NewMessages = adapter.requests[1]!.messages.slice(adapter.requests[0]!.messages.length)
    const turn2AddedInjected = turn2NewMessages
      .filter(message => message.source?.kind === 'avenlo-memory')
      .flatMap(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])))
      .join('\n')
    const turn2FullInjected = extractAvenloMemoryTexts(adapter.requests[1]!)
    expect(turn2FullInjected).not.toContain('<memory_evidence_gap>')
    expect(turn2AddedInjected).not.toContain('<recalled_memory>')
    expect(turn2FullInjected.match(/<recalled_memory>/gu)?.length ?? 0).toBe(1)
  })

  it('[P0-2] small memory store (N <= 4) recalls non-hardcoded personal facts without LOW_EVIDENCE_ABSTAIN wipe, and <core_memory> beats weak non-core hit', async () => {
    // Part A: dynamic lexical threshold scales smoothly for small stores and caps at 1.2 for larger stores
    expect(resolveLowEvidenceLexicalThreshold(2)).toBeLessThan(0.8)
    expect(resolveLowEvidenceLexicalThreshold(4)).toBeLessThan(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD)
    expect(resolveLowEvidenceLexicalThreshold(10)).toBe(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD)
    expect(resolveLowEvidenceLexicalThreshold(undefined)).toBe(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD)

    const dir = await makeTempDir('avenlo-p0-mem-small-store-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sid = SessionId('sess-p0-small-recall')
    const seedSid = SessionId('sess-p0-small-seed')
    const view: MemoryView = { sessionId: sid }

    await store.remember({
      category: 'user_fact',
      text: 'Lives in Shanghai',
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [1], detail: 'loc', nature: 'reported' },
    }, { sessionId: seedSid })
    const allergy = (await store.remember({
      category: 'user_fact',
      text: 'Allergic to peanuts and tree nuts when eating out at restaurants',
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [2], detail: 'allergy', nature: 'reported' },
    }, { sessionId: seedSid })).record
    expect(allergy).toBeDefined()

    const recalled = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), 'What am I allergic to?', view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(recalled.ids).toEqual([allergy!.id])
    // Exact single-term BM25 score on N=2 is < 1.2 (would have been wiped by static 1.2)
    expect(recalled.topRawLexicalScore ?? 0).toBeGreaterThan(0.75)
    expect(recalled.topRawLexicalScore ?? 99).toBeLessThan(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD)

    const smallCorpusAbstain = resolvePreStepAbstainScore(recalled, { corpusSize: 2 })
    const smallCorpusGate = evaluateEpistemicRecallState('What am I allergic to?', [allergy!], [], smallCorpusAbstain)
    expect(smallCorpusGate.status).toBe('GROUNDED_HIGH')

    // Weak noise score still abstains even on small store
    const weakNoiseAbstain = resolvePreStepAbstainScore({ ids: [allergy!.id], topRawLexicalScore: 0.35 }, { corpusSize: 2 })
    expect(evaluateEpistemicRecallState('What am I allergic to?', [allergy!], [], weakNoiseAbstain).status)
      .toBe('LOW_EVIDENCE_ABSTAIN')

    // Part B: live pre-step — grounded <core_memory> hit beats a weak non-core hit for non-hardcoded personal fact (allergy)
    const home = await makeTempDir('avenlo-p0-mem-core-beats-weak-')
    vi.stubEnv('DSH_HOME', home)
    const seedLive = await MemoryStore.open(join(home, 'avenlo'))
    let weakRecId: MemoryId
    try {
      await seedLive.remember({
        category: 'user_fact',
        text: '用户对花生严重过敏，绝不能吃含花生的菜品',
        scope: { kind: 'global' },
        source: { sessionId: seedSid, seqs: [10], detail: 'core-allergy', nature: 'reported' },
      }, { sessionId: seedSid })
      weakRecId = (await seedLive.remember({
        category: 'user_fact',
        text: '平时偶尔会在阳台上养几盆多肉植物',
        scope: { kind: 'global' },
        source: { sessionId: seedSid, seqs: [11], detail: 'weak-noncore', nature: 'reported' },
      }, { sessionId: seedSid })).record!.id
    } finally {
      seedLive.close()
    }

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-p0-core-beats-weak'), { provider: 'mock', model: 'mock' })

    vi.spyOn(MemoryStore.prototype, 'renderRecalledContextAsyncDetailed').mockResolvedValueOnce({
      text: '<recalled_memory>\n[{"category":"user_fact","scope":"global","text":"平时偶尔会在阳台上养几盆多肉植物"}]\n</recalled_memory>',
      ids: [weakRecId],
      topScore: 0.45,
      topRawLexicalScore: 0.4,
    })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我对什么过敏？' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    const injected = extractAvenloMemoryTexts(adapter.requests[0]!)
    expect(injected).not.toContain('<memory_evidence_gap>')
    expect(injected).not.toContain('多肉植物')
  })

  it('[P0-3] incognito lens blocks cues, prospective triggers, tool cues, autonomous recovery drafts, consolidateCues, and Pet Digest; workspace lens blocks global promotion', async () => {
    const dir = await makeTempDir('avenlo-p0-mem-incognito-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const incSid = SessionId('sess-p0-incognito')
    const leakedSid = SessionId('sess-p0-turned-incognito')

    // Pre-seed a promise cue BEFORE switching leakedSid to incognito -> Pet Digest & consolidateCues must still block it
    const preCue = await store.recordUserCue(leakedSid, 1, '我们约定周末一起去爬山，下周记得提醒我准备装备')
    expect(preCue).toBeDefined()
    expect(store.getPetDigest().some(item => item.id === `cue:${preCue!.id}`)).toBe(true)

    store.setSessionLens(leakedSid, 'incognito')
    expect(store.getPetDigest().some(item => item.id === `cue:${preCue!.id}`)).toBe(false)

    // Active incognito session blocks user cues, tool cues, and autonomous recovery drafts
    store.setSessionLens(incSid, 'incognito')
    expect(await store.recordUserCue(incSid, 1, '我每天早上都喜欢喝手冲咖啡，以后请记住')).toBeUndefined()
    expect(await store.recordToolCue(incSid, 2, 'avenlo_explain_card', { title: 'secret-topic' })).toBeUndefined()
    expect(store.listUnconsolidatedCues(incSid)).toEqual([])

    const cand = experienceCandidates(makeRecoveryEvents(1), 0, 10)[0]
    expect(cand).toBeDefined()
    const staged = await store.stageAutonomousRecoveryDraft(
      { candidate: cand!, userTexts: ['帮我读取项目配置'] },
      { sessionId: incSid },
    )
    expect(staged).toBeUndefined()
    expect(store.drafts()).toEqual([])

    // Live lifecycle + consolidateCues under incognito & workspace lens
    const home = await makeTempDir('avenlo-p0-mem-incognito-live-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)

    const wsId = WorkspaceId('ws-p0-lens-boundary')
    const wsSid = SessionId('sess-p0-workspace-lens')
    const incLiveSid = SessionId('sess-p0-incognito-live')
    ctx.provide('workspaceRegistry')
    ctx.set('workspaceRegistry' as never, {
      list: () => [{ id: wsId, path: home, sessionIds: [wsSid] }],
      get: (id: WorkspaceId) => (id === wsId ? { id: wsId, path: home, sessionIds: [wsSid] } : undefined),
    } as never)

    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const incAgent = await loop.create(incLiveSid, { provider: 'mock', model: 'mock' })
    const wsAgent = await loop.create(wsSid, { provider: 'mock', model: 'mock' })
    const ownerUi = getOwnerMemoryUi(ctx)

    // Switch incAgent to incognito -> user message must NOT capture cues or prospective triggers
    await ownerUi.setSessionLens(incAgent, 'incognito', new AbortController().signal)
    incAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '我以后只喝乌龙茶，下次打开项目记得提醒我提交周报' }],
      source: { kind: 'user' },
    }))
    await incAgent.whenIdle()

    const liveStore = await MemoryStore.open(join(home, 'avenlo'))
    try {
      expect(liveStore.listUnconsolidatedCues(incLiveSid)).toEqual([])
      expect(liveStore.v3.prospective.list()).toEqual([])
    } finally {
      liveStore.close()
    }

    // consolidateCues skips incognito sessions without calling LLM
    const wsSeq = wsAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我以后都偏好使用极简风格回答问题' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const llmSpy = spyEphemeralLlm(ctx, () => JSON.stringify([{
      category: 'user_fact',
      text: '用户以后偏好使用极简风格回答',
      seqs: [wsSeq],
      quote: '我以后都偏好使用极简风格回答问题',
      scope: 'global',
    }]))
    const incStore = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(() => { incStore.close() })
    await incStore.recordUserCue(wsSid, wsSeq, '我以后都偏好使用极简风格回答问题')
    incStore.setSessionLens(incLiveSid, 'incognito')
    const incRes = await consolidateCues({
      ctx, store: incStore, sessionId: incLiveSid, trigger: 'manual', signal: new AbortController().signal,
    })
    expect(incRes.skippedReason).toBe('incognito')
    expect(llmSpy).not.toHaveBeenCalled()

    // Workspace lens prevents consolidation from promoting cues to scope: 'global'
    incStore.setSessionLens(wsSid, 'workspace')
    const wsEvents = wsAgent.session.snapshotEvents()
    const wsRes = await consolidateCues({
      ctx,
      store: incStore,
      sessionId: wsSid,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({
        events: wsEvents,
        [Symbol.dispose]() {},
      }),
    })
    expect(wsRes.skippedReason).toBeUndefined()
    const createdScopes = [
      ...incStore.listApproved({ sessionId: wsSid, workspaceId: wsId }).map(r => r.scope.kind),
      ...incStore.drafts().map(d => d.scope?.kind),
    ]
    expect(createdScopes.length).toBeGreaterThan(0)
    expect(createdScopes).not.toContain('global')
    expect(createdScopes).toContain('workspace')
    expect(wsAgent.session.id).toBe(wsSid)
  })

  it('[P0-5] standard and super-agent preset tool filter includes forget, index, study_review, and review', () => {
    for (const expectedTool of [
      'avenlo_memory_search',
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_memory_forget',
      'avenlo_memory_index',
      'avenlo_memory_study_review',
      'avenlo_memory_review',
    ]) {
      expect(STANDARD_CORE_MEMORY_TOOLS.has(expectedTool), expectedTool).toBe(true)
    }
    expect(STANDARD_CORE_MEMORY_TOOLS.has('avenlo_memory_draft')).toBe(false)
    expect(STANDARD_CORE_MEMORY_TOOLS.has('avenlo_recent_note')).toBe(false)
  })

  it('[P1-2 & P2-1/P2-2] SessionPolicyRegistry notifies watchChanges, overview/sessionSearch include sessionPolicy, and owner correct honors evolutionIntent', async () => {
    const home = await makeTempDir('avenlo-p0-mem-owner-policy-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    ctx.llm.registerAdapter(['mock'], new ReplyAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('sess-p0-policy-ui')
    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
    const ownerUi = getOwnerMemoryUi(ctx)

    // Watch revision bumps on setSessionLens / muteRecordForSession / unmuteRecordForSession
    const watchCtrl = new AbortController()
    const watchIter = ownerUi.watchChanges(watchCtrl.signal)[Symbol.asyncIterator]()
    const nextRev = async (): Promise<number> => {
      const step = await watchIter.next()
      expect(step.done).toBe(false)
      return Number(step.value)
    }
    const rev0 = await nextRev()

    const saved = await ownerUi.remember(agent, '用户平时习惯使用 pnpm 管理依赖', 'user_fact', 'global', undefined, new AbortController().signal)
    if (!('record' in saved) || saved.record === undefined) throw new Error('expected saved memory record')
    const recId = saved.record.id
    const revAfterRemember = await nextRev()
    expect(revAfterRemember).toBeGreaterThan(rev0)

    await ownerUi.setSessionLens(agent, 'workspace', new AbortController().signal)
    const revAfterLens = await nextRev()
    expect(revAfterLens).toBeGreaterThan(revAfterRemember)

    await ownerUi.muteRecordForSession(agent, recId, new AbortController().signal)
    const revAfterMute = await nextRev()
    expect(revAfterMute).toBeGreaterThan(revAfterLens)

    // overview() and sessionSearch() both populate sessionPolicy
    const ov = await ownerUi.overview(agent, 0, 0, 0, 0, new AbortController().signal)
    expect(ov.sessionPolicy).toEqual({ lens: 'workspace', mutedIds: [recId] })
    const searched = await ownerUi.sessionSearch(agent, 'all', 0, 0, 0, 0, { text: '', source: 'all' }, new AbortController().signal)
    expect(searched.sessionPolicy).toEqual({ lens: 'workspace', mutedIds: [recId] })

    await ownerUi.unmuteRecordForSession(agent, recId, new AbortController().signal)
    const revAfterUnmute = await nextRev()
    expect(revAfterUnmute).toBeGreaterThan(revAfterMute)
    watchCtrl.abort()
    await watchIter.next()

    // Owner prepareOwner + commitOwner honors evolutionIntent: 'correct' vs 'change'
    const dir = await makeTempDir('avenlo-p0-mem-owner-intent-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const seedView: MemoryView = { sessionId: SessionId('sess-p0-intent') }

    const first = (await store.remember({
      category: 'user_fact',
      text: '用户住在南京',
      scope: { kind: 'global' },
      source: { sessionId: seedView.sessionId, seqs: [1], detail: 'seed-1', nature: 'reported' },
    }, seedView)).record!
    expect(store.v3.queryEpisodes().some(ep => ep.memoryIds.includes(first.id))).toBe(true)

    // Invalid evolutionIntent is rejected
    expect(() => store.prepareOwner({
      kind: 'correct',
      id: first.id,
      text: '用户住在杭州',
      evolutionIntent: 'invalid' as never,
    }, new AbortController().signal)).toThrow(/evolutionIntent/)

    // evolutionIntent: 'correct' invalidates old record and purges erroneous episodic trace
    const correctPlan = store.prepareOwner({
      kind: 'correct',
      id: first.id,
      text: '用户住在杭州',
      evolutionIntent: 'correct',
    }, new AbortController().signal)
    const correctRes = await store.commitOwner(correctPlan.id, new AbortController().signal)
    expect(correctRes.write?.record?.evolutionIntent).toBe('correct')
    const invalidatedOld = store.ownerOverview('all', 0, 0, 0, 0).history.find(row => row.id === first.id)
    expect(invalidatedOld?.status).toBe('invalidated')
    expect(invalidatedOld?.invalidatedBy).toBe(correctRes.write?.record?.id)
    expect(store.v3.queryEpisodes().some(ep => ep.memoryIds.includes(first.id))).toBe(false)

    // evolutionIntent: 'change' supersedes previous record as state evolution
    const secondId = correctRes.write!.record!.id
    const changePlan = store.prepareOwner({
      kind: 'correct',
      id: secondId,
      text: '用户搬到深圳工作',
      evolutionIntent: 'change',
    }, new AbortController().signal)
    const changeRes = await store.commitOwner(changePlan.id, new AbortController().signal)
    expect(changeRes.write?.record?.evolutionIntent).toBe('change')
    const supersededOld = store.ownerOverview('all', 0, 0, 0, 0).history.find(row => row.id === secondId)
    expect(supersededOld?.status).toBe('superseded')
    expect(supersededOld?.supersededBy).toBe(changeRes.write?.record?.id)
  })
})
