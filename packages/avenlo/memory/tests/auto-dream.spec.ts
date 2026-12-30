import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryHost } from '../src/approval.ts'
import * as memory from '../src/index.ts'
import {
  CONSOLIDATE_INSTRUCTION,
  consolidateCues,
  MemoryUiRemote,
  parseConsolidatedCandidates,
  PET_CONSOLIDATE_INSTRUCTION,
} from '../src/remote.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { getOwnerMemoryUi, spyEphemeralLlm } from './memory-test-helpers.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'wave12-dream-guest': { readonly kind: 'wave12-dream-guest' }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeInvocation(
  ctx: Context,
  principal: RemoteInvocation['peer']['principal'],
  method: string,
): RemoteInvocation {
  const signal = new AbortController().signal
  return {
    request: { namespace: 'avenloMemory', method, args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: `peer-${method}` as PeerId,
      ctx,
      principal,
      interactions: 'answer',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
}

describe('Auto-Dream consolidation prompt/parser, 0-cue sleep hygiene, and @Remote guards', () => {
  it('upgrades CONSOLIDATE_INSTRUCTION / PET_CONSOLIDATE_INSTRUCTION and parses optional topic & mutually-exclusive merge cleanly', () => {
    expect(CONSOLIDATE_INSTRUCTION).toContain('宁缺毋滥，提取 0 到 5 条值得长期或阶段性记住的候选记忆（没有高价值长期信息则直接输出 []）')
    expect(CONSOLIDATE_INSTRUCTION).not.toContain('提取 2 到 5 条')
    expect(CONSOLIDATE_INSTRUCTION).toContain('"topic"')
    expect(CONSOLIDATE_INSTRUCTION).toContain('"merge"')
    expect(CONSOLIDATE_INSTRUCTION).toContain('严禁反转否定极性')

    expect(PET_CONSOLIDATE_INSTRUCTION).toContain('宁缺毋滥，提取 0 到 5 条')
    expect(PET_CONSOLIDATE_INSTRUCTION).toContain('严禁输出 "scope":"session"')
    expect(PET_CONSOLIDATE_INSTRUCTION).toContain('"topic"')
    expect(PET_CONSOLIDATE_INSTRUCTION).toContain('"merge"')

    // Empty array is a valid zero-extraction result
    expect(parseConsolidatedCandidates('[]')).toEqual({ ok: true, candidates: [] })

    // Topic trimming, <= 48 char enforcement, merge >= 2 distinct non-empty IDs, and mutual exclusion with replaces
    const parsed = parseConsolidatedCandidates(JSON.stringify([
      {
        category: 'user_fact',
        text: '平时手冲咖啡偏好浅烘耶加雪菲',
        seqs: [1],
        scope: 'global',
        topic: '  咖啡   冲煮  ',
        merge: ['id-a', ' id-b ', 'id-a', '   '],
      },
      {
        category: 'user_fact',
        text: '已改用 pnpm 管理工作区依赖',
        seqs: [2],
        scope: 'workspace',
        topic: '超'.repeat(49),
        replaces: 'id-old',
        merge: ['id-1', 'id-2'],
      },
      {
        category: 'shared_experience',
        text: '一起完成了分布式追踪压测',
        seqs: [3],
        merge: ['only-one-id', 'only-one-id'],
      },
    ]))
    expect(parsed.ok).toBe(true)
    expect(parsed.candidates).toEqual([
      {
        category: 'user_fact',
        text: '平时手冲咖啡偏好浅烘耶加雪菲',
        seqs: [1],
        scope: 'global',
        topic: '咖啡 冲煮',
        merge: ['id-a', 'id-b'],
      },
      {
        category: 'user_fact',
        text: '已改用 pnpm 管理工作区依赖',
        seqs: [2],
        scope: 'workspace',
        replaces: 'id-old',
      },
      {
        category: 'shared_experience',
        text: '一起完成了分布式追踪压测',
        seqs: [3],
      },
    ])
  })

  it('routes consolidateCues merge candidates to human review drafts with topic propagation and never silently overwrites', async () => {
    const home = await makeTempDir('avenlo-w12-merge-cue-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(SessionId('w12-merge-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const memoryDir = join(home, 'avenlo')
    const store = await MemoryStore.open(memoryDir)
    cleanups.push(async () => { store.close() })
    const view = { sessionId: root.session.id }

    const first = await store.remember({
      category: 'user_fact',
      text: '写 TypeScript 后端服务优先用 zod 校验外部接口参数',
      source: { sessionId: root.session.id, seqs: [1], detail: 'seed-1', nature: 'reported' },
      scope: { kind: 'global' },
    }, view)
    const second = await store.remember({
      category: 'user_fact',
      text: '写 TypeScript 后端服务接口校验失败时返回清晰错误码',
      source: { sessionId: root.session.id, seqs: [2], detail: 'seed-2', nature: 'reported' },
      scope: { kind: 'global' },
    }, view)
    const id1 = first.record!.id
    const id2 = second.record!.id

    const msg1 = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖' }],
      source: { kind: 'user', rpcId: 'w12-u1' },
    }), { surfaceOp: 'append' })
    const msg2 = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我习惯以后写 TypeScript 后端服务统一用 zod 校验参数并返回清晰错误码' }],
      source: { kind: 'user', rpcId: 'w12-u2' },
    }), { surfaceOp: 'append' })
    const msg3 = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时每周三晚上固定去游泳馆游一公里自由泳' }],
      source: { kind: 'user', rpcId: 'w12-u3' },
    }), { surfaceOp: 'append' })

    await store.recordUserCue(root.session.id, msg1.seq, '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖')
    await store.recordUserCue(root.session.id, msg2.seq, '我习惯以后写 TypeScript 后端服务统一用 zod 校验参数并返回清晰错误码')
    await store.recordUserCue(root.session.id, msg3.seq, '我平时每周三晚上固定去游泳馆游一公里自由泳')
    await store.idle()

    spyEphemeralLlm(ctx).mockResolvedValueOnce(
      JSON.stringify([
        {
          category: 'user_fact',
          text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
          seqs: [msg1.seq],
          scope: 'global',
          topic: '咖啡偏好',
        },
        {
          category: 'user_fact',
          text: '写 TypeScript 后端服务统一用 zod 校验参数并返回清晰错误码',
          seqs: [msg2.seq],
          scope: 'global',
          topic: '后端规范',
          merge: [id1, id2],
        },
        {
          category: 'user_fact',
          text: '每周三晚上固定去游泳馆游一公里自由泳',
          seqs: [msg3.seq],
          scope: 'global',
          merge: [id1, 'non-existent-id'],
        },
      ]),
    )

    const res = await consolidateCues({
      ctx,
      store,
      sessionId: root.session.id,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: root.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })

    expect(res.skippedReason).toBeUndefined()
    // Safe new topic memory commits directly with explicit topic
    expect(res.committed).toHaveLength(1)
    expect(res.committed[0]?.text).toBe('平时手冲咖啡偏好浅烘耶加雪菲，不加糖')
    const committedRecord = store.listApproved(view).find(r => r.text === '平时手冲咖啡偏好浅烘耶加雪菲，不加糖')
    expect(committedRecord?.topic).toBe('咖啡偏好')

    // Valid merge AND invalid-second-id merge BOTH go to drafts[] with reason 'conflict'
    expect(res.drafts).toHaveLength(2)
    expect(res.drafts.every(d => d.reason === 'conflict')).toBe(true)

    const mergeDraft = store.drafts().find(d => d.text === '写 TypeScript 后端服务统一用 zod 校验参数并返回清晰错误码')
    expect(mergeDraft).toBeDefined()
    expect(mergeDraft?.merge).toEqual([id1, id2])
    expect(mergeDraft?.topic).toBe('后端规范')

    const partialInvalidMergeDraft = store.drafts().find(d => d.text === '每周三晚上固定去游泳馆游一公里自由泳')
    expect(partialInvalidMergeDraft).toBeDefined()
    expect(partialInvalidMergeDraft?.merge).toBeUndefined()

    // Original memories MUST remain active untouched until explicit user approval
    expect(store.get(id1, view)?.status).toBe('active')
    expect(store.get(id2, view)?.status).toBe('active')
  })

  it('executes Auto-Dream 2.0 0-cue sleep-time hygiene safely, stays backward-compatible when clean, and runs hygiene after cue dream', async () => {
    const home = await makeTempDir('avenlo-w12-dream-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(SessionId('w12-dream-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const ui = getOwnerMemoryUi(ctx)

    const ephSpy = spyEphemeralLlm(ctx)

    // 1. 0 cues + clean healthy store -> backward-compatible 'no-unconsolidated-cues' WITHOUT consuming dreamDay!
    const cleanDream = await ctx.avenloMemoryConsolidate.consolidateDream(root.session.id, '2026-12-07', sig)
    expect(cleanDream.skippedReason).toBe('no-unconsolidated-cues')
    expect(cleanDream.committed).toEqual([])
    expect(cleanDream.drafts).toEqual([])
    expect(cleanDream.hygieneSummary).toEqual({
      score: 100,
      stagedMergeDrafts: 0,
      duplicateClusters: 0,
      contradictions: 0,
      attentionItems: 0,
    })
    expect(ephSpy).not.toHaveBeenCalled()

    // 2. Seed two near-duplicate memories -> 0-cue dream MUST stage 1 merge draft with 0 LLM calls and mark dreamDay!
    const dupA = await ui.remember(
      root,
      '平时写 TypeScript 后端接口优先使用 zod 做入参校验并输出结构化错误',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    const dupB = await ui.remember(
      root,
      '平时写 TypeScript 后端接口优先使用 zod 做入参校验并输出清晰结构化错误',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in dupA || dupA.record === undefined || 'cancelled' in dupB || dupB.record === undefined) {
      throw new Error('expected two active duplicate records')
    }
    expect(dupA.record.id).not.toBe(dupB.record.id)

    const zeroCueHygieneDream = await ctx.avenloMemoryConsolidate.consolidateDream(root.session.id, '2026-12-07', sig)
    expect(ephSpy).not.toHaveBeenCalled()
    expect(zeroCueHygieneDream.skippedReason).toBeUndefined()
    expect(zeroCueHygieneDream.committed).toEqual([])
    expect(zeroCueHygieneDream.drafts).toHaveLength(1)
    expect(zeroCueHygieneDream.drafts[0]?.reason).toBe('dream-hygiene')
    expect(zeroCueHygieneDream.hygieneSummary).toMatchObject({
      stagedMergeDrafts: 1,
      duplicateClusters: 1,
      contradictions: 0,
      attentionItems: 0,
    })

    // Same day re-run is blocked by daily dream gate ('already-dreamed-today')
    const sameDaySecond = await ctx.avenloMemoryConsolidate.consolidateDream(root.session.id, '2026-12-07', sig)
    expect(sameDaySecond.skippedReason).toBe('already-dreamed-today')

    // Next day re-run with 0 cues is 100% idempotent (equivalent draft already pending -> 0 new drafts)
    const nextDayIdempotent = await ctx.avenloMemoryConsolidate.consolidateDream(root.session.id, '2026-12-08', sig)
    expect(nextDayIdempotent.skippedReason).toBe('no-unconsolidated-cues')
    expect(nextDayIdempotent.drafts).toEqual([])
    expect(nextDayIdempotent.hygieneSummary?.stagedMergeDrafts).toBe(0)
    expect(nextDayIdempotent.hygieneSummary?.duplicateClusters).toBe(1)

    // Verify original records were NEVER silently deleted or overwritten
    const checkStore1 = await MemoryStore.open(join(home, 'avenlo'))
    try {
      expect(checkStore1.get(dupA.record.id)?.status).toBe('active')
      expect(checkStore1.get(dupB.record.id)?.status).toBe('active')
      const staged = checkStore1.drafts().filter(d => d.draftReason === 'dream-hygiene')
      expect(staged).toHaveLength(1)
      expect(staged[0]?.merge).toEqual(expect.arrayContaining([dupA.record.id, dupB.record.id]))
    } finally {
      checkStore1.close()
    }

    // 3. Dream with BOTH unconsolidated cues AND a brand-new duplicate cluster -> commits cue AND appends dream-hygiene draft!
    const dupC = await ui.remember(
      root,
      '周末慢跑习惯沿着西湖苏堤跑十公里并在中途补充电解质水',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    const dupD = await ui.remember(
      root,
      '周末慢跑习惯沿着西湖苏堤跑十公里并在中途补充温和电解质水',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in dupC || dupC.record === undefined || 'cancelled' in dupD || dupD.record === undefined) {
      throw new Error('expected second duplicate pair')
    }

    const cueEvent = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时习惯睡前看半小时历史书放松' }],
      source: { kind: 'user', rpcId: 'w12-dream-cue-1' },
    }), { surfaceOp: 'append' })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id)).toBe(true)

    ephSpy.mockResolvedValueOnce(
      JSON.stringify([
        {
          category: 'user_fact',
          text: '平时习惯睡前看半小时历史书放松',
          seqs: [cueEvent.seq],
          scope: 'global',
          topic: '睡前阅读',
        },
      ]),
    )

    const combinedDream = await ctx.avenloMemoryConsolidate.consolidateDream(root.session.id, '2026-12-09', sig)
    expect(combinedDream.skippedReason).toBeUndefined()
    expect(combinedDream.committed.map(c => c.text)).toEqual(['平时习惯睡前看半小时历史书放松'])
    expect(combinedDream.drafts).toEqual([
      expect.objectContaining({ reason: 'dream-hygiene' }),
    ])
    expect(combinedDream.hygieneSummary).toMatchObject({
      stagedMergeDrafts: 1,
      duplicateClusters: 2,
    })
  })

  it('supports MemoryStore owner/session health, topic directory, idempotent runDreamHygiene + review approval, and enforces @Remote owner/session guards', async () => {
    const dir = await makeTempDir('avenlo-w12-remote-guards-')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const harness = await mountAgentLoopTestHarness(ctx)

    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const lifetime = new AbortController()
    const host = new MemoryHost(store, async () => { throw new Error('unexpected question card') })
    const bareRemote = new MemoryUiRemote(ctx, store, host, lifetime.signal)
    const ownerRemote = ctx.extend({
      invocation: makeInvocation(ctx, { kind: 'owner' }, 'inspectOwnerHealth'),
    }).avenloMemoryUi
    const guestRemote = ctx.extend({
      invocation: makeInvocation(ctx, { kind: 'wave12-dream-guest' }, 'inspectOwnerHealth'),
    }).avenloMemoryUi

    const rootA = await harness.create(SessionId('w12-guard-root-a'))
    const wsA = WorkspaceId('w12-ws-a')
    const wsB = WorkspaceId('w12-ws-b')
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: wsA, sessionIds: [rootA.session.id] },
        { id: wsB, sessionIds: [] },
      ],
    } as never)

    const sig = new AbortController().signal
    const srcA = (seq: number) => ({ sessionId: rootA.session.id, seqs: [seq], detail: 'seed-a', nature: 'reported' as const })
    const srcB = (seq: number) => ({ sessionId: SessionId('other-session'), seqs: [seq], detail: 'seed-b', nature: 'reported' as const })

    // Global duplicate pair (visible to both rootA and owner)
    const g1 = await store.remember({
      category: 'user_fact',
      domain: 'daily',
      topic: '饮食习惯',
      text: '平时午饭喜欢吃番茄炒蛋配杂粮米饭和紫菜蛋花汤',
      source: srcA(1),
      scope: { kind: 'global' },
    }, { sessionId: rootA.session.id, workspaceId: wsA })
    const g2 = await store.remember({
      category: 'user_fact',
      domain: 'daily',
      topic: '饮食习惯',
      text: '平时午饭喜欢吃番茄炒蛋配杂粮米饭和鲜美紫菜蛋花汤',
      source: srcA(2),
      scope: { kind: 'global' },
    }, { sessionId: rootA.session.id, workspaceId: wsA })

    // Workspace B duplicate pair (visible ONLY to owner, NOT to rootA!)
    const w1 = await store.remember({
      category: 'user_fact',
      domain: 'project',
      topic: '部署规范',
      text: '生产环境容器镜像必须使用多阶段构建并锁定基础镜像摘要',
      source: srcB(1),
      scope: { kind: 'workspace', workspaceId: wsB },
    }, { sessionId: SessionId('other-session'), workspaceId: wsB })
    const w2 = await store.remember({
      category: 'user_fact',
      domain: 'project',
      topic: '部署规范',
      text: '生产环境容器镜像必须使用多阶段构建并严格锁定基础镜像摘要',
      source: srcB(2),
      scope: { kind: 'workspace', workspaceId: wsB },
    }, { sessionId: SessionId('other-session'), workspaceId: wsB })

    expect(g1.record && g2.record && w1.record && w2.record).toBeTruthy()

    // 1. listTopicDirectory reflects view isolation
    const rootBuckets = store.listTopicDirectory({ sessionId: rootA.session.id, workspaceId: wsA })
    expect(rootBuckets.map(b => b.bucket)).toEqual(['daily/饮食习惯'])

    // 2. Session @Remote inspectHealth sees ONLY global pair (activeCount 2, duplicateClusters 1)
    const sessionHealth = await ownerRemote.inspectHealth(rootA, sig)
    expect(sessionHealth.summary.activeCount).toBe(2)
    expect(sessionHealth.summary.duplicateClusterCount).toBe(1)

    // 3. Owner @Remote inspectOwnerHealth sees BOTH global + wsB pairs (activeCount 4, duplicateClusters 2)
    const ownerHealth = await ownerRemote.inspectOwnerHealth(sig)
    expect(ownerHealth.summary.activeCount).toBe(4)
    expect(ownerHealth.summary.duplicateClusterCount).toBe(2)

    // 4. Session @Remote runDreamHygiene stages ONLY the global duplicate pair and stays idempotent
    const sessionHygiene1 = await ownerRemote.runDreamHygiene(rootA, sig)
    expect(sessionHygiene1.stagedDrafts).toHaveLength(1)
    expect(sessionHygiene1.skippedExisting).toBe(0)
    const sessionHygiene2 = await ownerRemote.runDreamHygiene(rootA, sig)
    expect(sessionHygiene2.stagedDrafts).toHaveLength(0)
    expect(sessionHygiene2.skippedExisting).toBe(1)

    // 5. Owner @Remote runOwnerDreamHygiene skips already-staged global pair and stages the wsB pair with owner-ui source!
    const ownerHygiene = await ownerRemote.runOwnerDreamHygiene(sig)
    expect(ownerHygiene.stagedDrafts).toHaveLength(1)
    expect(ownerHygiene.skippedExisting).toBe(1)
    const wsDraftId = ownerHygiene.stagedDrafts[0]!.id
    const wsDraft = store.drafts().find(d => d.id === wsDraftId)
    expect(wsDraft?.source.kind).toBe('session')
    expect(wsDraft?.draftReason).toBe('dream-hygiene')
    expect(wsDraft?.scope).toEqual({ kind: 'workspace', workspaceId: wsB })

    // Approving the owner-staged workspace merge draft via prepareOwner/commitOwner works cleanly!
    const plan = await ownerRemote.prepareOwner({ kind: 'review', approveIds: [wsDraftId], rejectIds: [] }, sig)
    const committed = await ownerRemote.commitOwner(plan.id, sig)
    expect(committed.decision?.approve).toEqual([wsDraftId])
    expect(store.get(w1.record!.id)).toBeUndefined()
    expect(store.get(w2.record!.id)).toBeUndefined()

    // 6. Security guards: bareRemote & guest principal & non-live/subagent callers MUST be rejected!
    await expect(bareRemote.inspectOwnerHealth(sig)).rejects.toThrow(/owner|拥有者/u)
    await expect(bareRemote.runOwnerDreamHygiene(sig)).rejects.toThrow(/owner|拥有者/u)

    await expect(guestRemote.inspectHealth(rootA, sig)).rejects.toThrow(/owner|拥有者/u)
    await expect(guestRemote.inspectOwnerHealth(sig)).rejects.toThrow(/owner|拥有者/u)
    await expect(guestRemote.runDreamHygiene(rootA, sig)).rejects.toThrow(/owner|拥有者/u)
    await expect(guestRemote.runOwnerDreamHygiene(sig)).rejects.toThrow(/owner|拥有者/u)

    const disposedHandle = await ctx.agents.create({ sessionId: SessionId('w12-disposed-root') })
    await disposedHandle.dispose()
    await expect(ownerRemote.inspectHealth(disposedHandle.agent, sig)).rejects.toThrow(/主会话/u)
    await expect(ownerRemote.runDreamHygiene(disposedHandle.agent, sig)).rejects.toThrow(/主会话/u)

    const subHandle = await ctx.agents.create({
      sessionId: SessionId('w12-guard-sub'),
      meta: { parentSession: rootA.session.id, origin: 'subagent' },
    })
    cleanups.push(() => subHandle.dispose())
    await expect(ownerRemote.inspectHealth(subHandle.agent, sig)).rejects.toThrow(/主会话/u)
    await expect(ownerRemote.runDreamHygiene(subHandle.agent, sig)).rejects.toThrow(/主会话/u)

    const aborted = new AbortController()
    aborted.abort()
    await expect(ownerRemote.inspectOwnerHealth(aborted.signal)).rejects.toThrow()
    await expect(ownerRemote.runOwnerDreamHygiene(aborted.signal)).rejects.toThrow()
  })

  it('deduplicates concurrent runDreamHygiene calls under the write lock and fences expired leases before commit', async () => {
    const dir = await makeTempDir('avenlo-w12-dream-race-')
    const store = await MemoryStore.open(dir)
    const sig = new AbortController().signal
    const s1 = SessionId('w12-race-s1')

    await store.remember({
      category: 'user_fact',
      domain: 'daily',
      text: '平时写作习惯先列结构提纲再补充细节案例',
      source: { sessionId: s1, seqs: [1], detail: 'seed-1', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: s1 })
    await store.remember({
      category: 'user_fact',
      domain: 'daily',
      text: '写作平时习惯先列结构提纲再补充细节与案例',
      source: { sessionId: s1, seqs: [2], detail: 'seed-2', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: s1 })

    // 1. Pre-commit lease fence aborts before writing any draft to disk
    await expect(store.runDreamHygiene({
      signal: sig,
      beforeCommit: () => { throw new Error('memory: consolidation lease expired') },
    })).rejects.toThrow(/consolidation lease expired/u)
    expect(store.drafts()).toHaveLength(0)

    // 2. Concurrent runDreamHygiene calls stage exactly ONE dream-hygiene draft across both callers
    const [first, second] = await Promise.all([
      store.runDreamHygiene({ signal: sig }),
      store.runDreamHygiene({ signal: sig }),
    ])
    expect(first.stagedDrafts.length + second.stagedDrafts.length).toBe(1)
    expect(first.skippedExisting + second.skippedExisting).toBe(1)
    expect(store.drafts().filter(d => d.draftReason === 'dream-hygiene')).toHaveLength(1)

    // 3. validateReferences rejects inactive/forgotten merge targets under lock; ownerOverview search matches topic & tags
    const tagged = await store.remember({
      category: 'user_fact',
      domain: 'project',
      topic: 'auth-flow',
      tags: ['jwt-rotation'],
      text: '登录态刷新策略已升级为双令牌轮换',
      source: { sessionId: s1, seqs: [3], detail: 'seed-3', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: s1 })
    const topicOverview = store.ownerOverview('all', 0, 0, 0, 0, { text: 'auth-flow', source: 'all' })
    expect(topicOverview.approved.some(r => r.id === tagged.record!.id)).toBe(true)
    const tagOverview = store.ownerOverview('all', 0, 0, 0, 0, { text: 'jwt-rotation', source: 'all' })
    expect(tagOverview.approved.some(r => r.id === tagged.record!.id)).toBe(true)

    const forgottenCandidate = await store.remember({
      category: 'user_fact',
      domain: 'daily',
      text: '周末早上偏好慢跑五公里热身',
      source: { sessionId: s1, seqs: [4], detail: 'seed-4', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: s1 })
    await store.forget(forgottenCandidate.record!.id, sig)
    await expect(store.propose({
      category: 'user_fact',
      text: '合并测试',
      merge: [forgottenCandidate.record!.id, tagged.record!.id],
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-stale-merge', detail: 'stale merge', nature: 'reported' },
    }, sig)).rejects.toThrow(/merge target is no longer active/u)

    store.close()
  })
})
