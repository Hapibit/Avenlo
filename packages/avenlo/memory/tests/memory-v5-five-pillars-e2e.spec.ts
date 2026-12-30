/**
 * End-to-end integration test suite exercising the REAL `MemoryStore`, `AvenloMemory` plugin
 * (`registerMemoryPreStepHook` + `registerMemoryTools`), `consolidateCues`, and `MemoryRuntimeDb`
 * across all 5 Core Memory Intelligence Pillars.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import { createBM25ScoredIndex } from '../src/bm25.ts'
import { isUserCorrectionOrDissatisfaction } from '../src/confirmation-policy.ts'
import { closeCoreDb } from '../src/core-db.ts'
import { classifyUserCue } from '../src/cues.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { evaluateMemoryAdmission } from '../src/memory-admission.ts'
import { resolveMemoryConflict } from '../src/memory-governance.ts'
import { consolidateCues } from '../src/remote-ops.ts'
import { closeRuntimeDb, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { renderCoreContextFromRecords } from '../src/store-context.ts'
import {
  archiveAbandonedStaleSuspectRecordsInDocument,
  selectAbandonedStaleSuspectIds,
} from '../src/store-health.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import { evaluateEpistemicRecallState } from '../src/tombstone-abstention.ts'
import type { MemoryPreference, MemoryRecord, MemoryView } from '../src/types.ts'
import { spyEphemeralLlm } from './memory-test-helpers.ts'

const DAY_MS = 86_400_000
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

class RecordingToolAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  pending: { readonly name: string; readonly args: () => object } | undefined
  private serial = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 128_000 } })
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (String(request.sessionId ?? '').startsWith('avenlo-bg:')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"facts":[],"conflicts":[],"pitfalls":[]}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.requests.push(request)
    const call = this.pending
    this.pending = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`v5-tool-${String(++this.serial)}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好的，已处理。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function makeTempDir(prefix = 'avenlo-v5-pillars-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeCoreDb(dir)
    closeCoreDb(join(dir, 'avenlo'))
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  })
  return dir
}

async function createE2eHost(options: {
  readonly sessionId: string
  readonly workspaceId?: string
  readonly seed?: (store: MemoryStore, view: MemoryView) => Promise<void>
}) {
  const home = await makeTempDir('avenlo-v5-host-')
  const sessionId = SessionId(options.sessionId)
  const workspaceId = options.workspaceId === undefined ? undefined : WorkspaceId(options.workspaceId)
  const view: MemoryView = {
    sessionId,
    ...(workspaceId === undefined ? {} : { workspaceId }),
  }

  if (options.seed !== undefined) {
    const seedStore = await MemoryStore.open(join(home, 'avenlo'))
    try {
      await options.seed(seedStore, view)
    } finally {
      seedStore.close()
    }
  }

  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(q => ({ id: q.id, selected: [q.options?.[0]?.label ?? '保存记忆'] })),
  }))

  if (workspaceId !== undefined) {
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: workspaceId, sessionIds: [sessionId] }],
      get: (id: WorkspaceId) => (id === workspaceId ? { id: workspaceId, sessionIds: [sessionId] } : undefined),
    } as never)
  }

  await ctx.plugin(memoryPlugin, { recallStrategy: 'lexical' })
  const adapter = new RecordingToolAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })

  const sendTurn = async (text: string) => {
    const beforeNodes = agent.session.surface.nodes.length
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `v5-turn-${String(agent.session.seq)}` },
    }))
    await agent.whenIdle()
    const newEventsText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeNodes).map(seq => agent.session.eventAt(seq)),
    )
    const requestText = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    return { newEventsText, requestText }
  }

  const sendTool = async (text: string, toolName: string, args: object) => {
    adapter.pending = { name: toolName, args: () => args }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `v5-tool-rpc-${String(agent.session.seq)}` },
    }))
    await agent.whenIdle()
    const resultMsg = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    const raw = resultMsg?.content.map(c => (c.type === 'text' ? c.text : '')).join('') ?? ''
    return {
      isError: resultMsg?.isError === true,
      raw,
      parsed: raw.startsWith('{') ? JSON.parse(raw) as Record<string, unknown> : undefined,
    }
  }

  const openStore = async () => {
    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(async () => { store.close() })
    return store
  }

  return { home, ctx, agent, adapter, sessionId, workspaceId, view, sendTurn, sendTool, openStore }
}

function makeSeedRecord(id: string, text: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const recId = memoryId(id)
  return {
    id: recId,
    factId: memoryId(`fact-${id}`),
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { kind: 'session', sessionId: SessionId('v5-seed'), seqs: [1], detail: 'seed', nature: 'reported' },
    createdAt: '2026-06-01T00:00:00.000Z',
    lastUsedAt: '2026-06-01T00:00:00.000Z',
    useCount: 1,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
  }
}

describe('Memory v5 Five-Pillars End-to-End Integration Suite', () => {
  it('Pillar 1 (判断哪条有用): recalls personal name & dining allergy in workspace, abstains without Turn-1 tech bleed, and matches dp <-> 动态规划', async () => {
    const seedSid = SessionId('v5-p1-seed')
    const host = await createE2eHost({
      sessionId: 'v5-p1-ws-session',
      workspaceId: 'ws-v5-p1',
      seed: async (store, view) => {
        await store.remember({
          category: 'user_fact',
          text: '称呼用户为阿哲',
          domain: 'daily',
          kind: 'profile',
          scope: { kind: 'global' },
          source: { sessionId: seedSid, seqs: [1], detail: 'owner name', nature: 'reported' },
        }, view)
        await store.remember({
          category: 'user_fact',
          text: '用户对花生严重过敏',
          domain: 'daily',
          kind: 'profile',
          reusableKind: 'constraint',
          scope: { kind: 'global' },
          source: { sessionId: seedSid, seqs: [2], detail: 'allergy', nature: 'reported' },
        }, view)
        // Fill <core_memory> with pinned workspace technical conventions so personal & allergy facts must survive passive recall
        for (let i = 1; i <= 12; i += 1) {
          const saved = await store.remember({
            category: 'user_fact',
            text: `工作区工程约定编号 ${String(i)}：编译流水线模块 M${String(i)} 必须启用严格模式与增量缓存检查`,
            domain: 'project',
            kind: 'convention',
            scope: { kind: 'workspace', workspaceId: view.workspaceId! },
            source: { sessionId: seedSid, seqs: [i + 10], detail: 'ws conv', nature: 'reported' },
          }, view)
          if (i <= 8 && saved.record !== undefined) {
            await store.setOwnerPreference(saved.record.id, { pinned: true, importance: 90 }, null, new AbortController().signal, view)
          }
        }
      },
    })

    // 1. Workspace session asking "我叫什么名字？" recalls "称呼用户为阿哲" (not suppressed by technical compartment)
    const nameTurn = await host.sendTurn('我叫什么名字？')
    expect(nameTurn.requestText).toContain('称呼用户为阿哲')
    expect(nameTurn.newEventsText).not.toContain('<memory_evidence_gap>')

    // 2. Workspace dining query "今晚聚餐点什么菜？" recalls "用户对花生严重过敏"
    const diningTurn = await host.sendTurn('今晚聚餐点什么菜？')
    expect(diningTurn.requestText).toContain('用户对花生严重过敏')

    // 3. Separate workspace session with NO name stored: Turn-1 tech query -> Turn-2 "我叫什么名字？"
    //    MUST NOT inject Turn-1 tech memory and MUST trigger LOW_EVIDENCE_ABSTAIN (<memory_evidence_gap>)
    const abstainHost = await createE2eHost({
      sessionId: 'v5-p1-abstain-session',
      workspaceId: 'ws-v5-p1-abstain',
      seed: async (store, view) => {
        await store.remember({
          category: 'user_fact',
          text: 'package.json 的 vitest timeout 默认需要设置为 30000ms 以避免 Windows 并发超时',
          domain: 'project',
          kind: 'pitfall',
          scope: { kind: 'workspace', workspaceId: view.workspaceId! },
          source: { sessionId: SessionId('v5-p1-abstain-seed'), seqs: [1], detail: 'vitest pitfall', nature: 'reported' },
        }, view)
        for (let i = 1; i <= 12; i += 1) {
          const saved = await store.remember({
            category: 'user_fact',
            text: `基础服务规约 ${String(i)}：日志采样率按模块 ${String(i)} 独立配置`,
            domain: 'project',
            kind: 'convention',
            scope: { kind: 'workspace', workspaceId: view.workspaceId! },
            source: { sessionId: SessionId('v5-p1-abstain-seed'), seqs: [i + 10], detail: 'conv', nature: 'reported' },
          }, view)
          if (i <= 8 && saved.record !== undefined) {
            await store.setOwnerPreference(saved.record.id, { pinned: true, importance: 90 }, null, new AbortController().signal, view)
          }
        }
      },
    })

    const techTurn = await abstainHost.sendTurn('帮我修 package.json 的 vitest timeout')
    expect(techTurn.newEventsText).toContain('vitest timeout')

    const missingNameTurn = await abstainHost.sendTurn('我叫什么名字？')
    expect(missingNameTurn.newEventsText).toContain('<memory_evidence_gap>')
    expect(missingNameTurn.newEventsText).not.toContain('vitest timeout')
    expect(missingNameTurn.newEventsText).not.toContain('<recalled_memory>')

    // 4. Bidirectional BM25 synonym matching: "dp" <-> "动态规划"
    const search = createBM25ScoredIndex([
      { id: 'doc-zh', content: '状态压缩与背包问题优先考虑动态规划求解' },
      { id: 'doc-en', content: 'Solve knapsack transitions with dp table memoization' },
      { id: 'doc-noise', content: '周末去公园散步晒太阳' },
    ])
    expect(search('dp').map(r => r.document.id)).toEqual(expect.arrayContaining(['doc-zh', 'doc-en']))
    expect(search('dp').map(r => r.document.id)).not.toContain('doc-noise')
    expect(search('动态规划').map(r => r.document.id)).toEqual(expect.arrayContaining(['doc-zh', 'doc-en']))
    expect(search('动态规划').map(r => r.document.id)).not.toContain('doc-noise')
  }, 25_000)

  it('Pillar 2 (怎么存储): extracts mixed-clause cues, rejects filler noise, reinforces alias dupes, and preserves CJK refinements', () => {
    // 1. Declarative allergy clause captured cleanly from comma-attached question
    const allergyCue = classifyUserCue('我对海鲜过敏，今晚吃什么好？')
    expect(allergyCue?.kind).toBe('experience')
    expect(allergyCue?.snippet).toBe('我对海鲜过敏')

    // 2. Project tooling decision captured cleanly
    const stackCue = classifyUserCue('这个项目统一用 pnpm，数据库是 PostgreSQL')
    expect(stackCue?.kind).toBe('experience')
    expect(stackCue?.snippet).toContain('pnpm')
    expect(stackCue?.snippet).toContain('PostgreSQL')

    // 3. Filler & bare mood rejected as noise
    expect(classifyUserCue('好累')).toBeUndefined()
    expect(evaluateMemoryAdmission({ text: '好的，谢谢你', trustTier: 'T0_OWNER', sourceKind: 'session' }, []).decision)
      .toBe('discard_noise')
    expect(evaluateMemoryAdmission({ text: 'no problem', trustTier: 'T0_OWNER', sourceKind: 'session' }, []).decision)
      .toBe('discard_noise')

    // 4. Tech alias reinforces existing while substantive CJK refinement is preserved as admit_long_term
    const existingTs = makeSeedRecord('p2-ts', '喜欢 TypeScript')
    const tsAliasRes = evaluateMemoryAdmission(
      { text: '喜欢 TS', category: 'user_fact', trustTier: 'T2_CONSOLIDATED' },
      [existingTs],
    )
    expect(tsAliasRes.decision).toBe('reinforce_existing')
    expect(tsAliasRes.matchedRecordId).toBe(existingTs.id)

    const wsScope: MemoryRecord['scope'] = { kind: 'workspace', workspaceId: WorkspaceId('ws-v5-p2') }
    const existingPnpm = makeSeedRecord('p2-pnpm', '本项目统一使用 pnpm 管理依赖', {
      scope: wsScope,
      domain: 'project',
      kind: 'convention',
    })
    const cjkRefinementRes = evaluateMemoryAdmission(
      {
        text: '本项目统一使用 pnpm 管理依赖并开启严格锁文件校验',
        category: 'user_fact',
        scope: wsScope,
        domain: 'project',
        kind: 'convention',
        trustTier: 'T1_CONFIRMED',
      },
      [existingPnpm],
    )
    expect(cjkRefinementRes.decision).toBe('admit_long_term')
    expect(cjkRefinementRes.matchedRecordId).toBeUndefined()
  })

  it('Pillar 3 (怎么更新): defaults correct to change/superseded, auto-supersedes Redux->Zustand, evolves T0_OWNER in verified consolidation, and archives >30d stale_suspect', async () => {
    const host = await createE2eHost({
      sessionId: 'v5-p3-session',
      workspaceId: 'ws-v5-p3',
    })

    // 1. avenlo_memory_correct defaults to evolutionIntent='change' -> old fact becomes 'superseded' (history preserved)
    const city1 = await host.sendTool('我住在上海', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '我住在上海',
      detail: '居住城市',
      nature: 'reported',
    })
    expect(city1.isError).toBe(false)
    const city1Id = (city1.parsed?.record as { id?: string } | undefined)?.id
    expect(city1Id).toBeTruthy()
    if (city1Id === undefined) return

    const city2 = await host.sendTool('我现在搬到杭州了', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: '我现在搬到杭州了',
      detail: '居住城市更新',
      nature: 'reported',
      replaces: city1Id,
    })
    expect(city2.isError).toBe(false)
    const city2Id = (city2.parsed?.record as { id?: string } | undefined)?.id
    expect(city2Id).toBeTruthy()

    // 2. "项目使用 Redux" -> "项目改用 Zustand，不再用 Redux" auto-supersedes
    const reduxRes = await host.sendTool('项目使用 Redux', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '项目使用 Redux',
      detail: '前端状态管理',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(reduxRes.isError).toBe(false)
    const reduxId = (reduxRes.parsed?.record as { id?: string } | undefined)?.id
    expect(reduxId).toBeTruthy()

    const zustandRes = await host.sendTool('项目改用 Zustand，不再用 Redux', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '项目改用 Zustand，不再用 Redux',
      detail: '前端状态管理演进',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(zustandRes.isError).toBe(false)

    const store = await host.openStore()
    const oldCityAfter = store.getVisibleRecordIncludingHistorical(memoryId(city1Id), host.view)
    expect(oldCityAfter?.status).toBe('superseded')
    if (city2Id !== undefined) {
      expect(oldCityAfter?.supersededBy).toBe(memoryId(city2Id))
    }
    if (reduxId !== undefined) {
      expect(store.getVisibleRecordIncludingHistorical(memoryId(reduxId), host.view)?.status).toBe('superseded')
    }
    expect(store.listApproved(host.view).some(r => r.text.includes('Zustand'))).toBe(true)
    expect(store.listApproved(host.view).some(r => r.text === '项目使用 Redux')).toBe(false)

    // 3. Verified user-utterance consolidation evolves T0_OWNER "我住在上海" -> "我现在搬到深圳了" directly (not stuck in draft)
    const consolHost = await createE2eHost({
      sessionId: 'v5-p3-consol-session',
      workspaceId: 'ws-v5-p3-consol',
    })
    const consolStore = await consolHost.openStore()
    const seededOwnerCity = await consolStore.remember({
      category: 'user_fact',
      text: '我住在上海',
      scope: { kind: 'global' },
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'v5-seed-city', detail: 'owner', nature: 'reported' },
    }, consolHost.view, undefined, { confirmed: true, approval: 'owner-ui' })
    expect(seededOwnerCity.state).toBe('active')

    await consolHost.sendTurn('我现在搬到深圳了，平时住在深圳南山')
    const moveEvent = consolHost.agent.session.snapshotEvents().findLast(
      e => e.type === 'user/message' && e.data.source.kind === 'user',
    )
    const moveSeq = moveEvent?.seq ?? 1
    await consolStore.recordUserCue(consolHost.sessionId, moveSeq, '我现在搬到深圳了，平时住在深圳南山')
    expect(consolStore.listUnconsolidatedCues(consolHost.sessionId).some(c => c.seq === moveSeq)).toBe(true)

    spyEphemeralLlm(consolHost.ctx, () => JSON.stringify([{
      category: 'user_fact',
      text: '我现在搬到深圳了',
      seqs: [moveSeq],
      scope: 'global',
    }]))

    const consolidated = await consolidateCues({
      ctx: consolHost.ctx,
      store: consolStore,
      sessionId: String(consolHost.sessionId),
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({
        events: consolHost.agent.session.snapshotEvents(),
        [Symbol.dispose]() {},
      }),
    })
    expect(consolidated.committed.some(c => c.text === '我现在搬到深圳了')).toBe(true)
    expect(consolidated.drafts.some(d => d.text === '我现在搬到深圳了')).toBe(false)
    if (seededOwnerCity.record !== undefined) {
      expect(consolStore.getVisibleRecordIncludingHistorical(seededOwnerCity.record.id, consolHost.view)?.status).toBe('superseded')
    }

    // 4. >30d untouched stale_suspect archives to 'expired' while sparing pinned, T0_OWNER, and recent records
    const nowMs = Date.parse('2026-07-01T00:00:00.000Z')
    const staleOld = makeSeedRecord('v5-stale-old', '过时临时脚本备注', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      useCount: 0,
      createdAt: '2026-05-01T00:00:00.000Z',
      lastUsedAt: '2026-05-01T00:00:00.000Z',
    })
    const staleOwner = makeSeedRecord('v5-stale-owner', '主人长期规则', {
      status: 'stale_suspect',
      trustTier: 'T0_OWNER',
      createdAt: '2026-05-01T00:00:00.000Z',
      lastUsedAt: '2026-05-01T00:00:00.000Z',
    })
    const staleRecent = makeSeedRecord('v5-stale-recent', '近期标记待核验条目', {
      status: 'stale_suspect',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: '2026-06-20T00:00:00.000Z',
      lastUsedAt: '2026-06-20T00:00:00.000Z',
    })
    const staleIds = selectAbandonedStaleSuspectIds([staleOld, staleOwner, staleRecent], nowMs)
    expect(staleIds).toEqual([staleOld.id])

    const doc: MemoryDocument = {
      format: 2,
      drafts: [],
      records: [staleOld, staleOwner, staleRecent],
      approvals: [],
      evolutions: [],
      cautious: false,
    }
    const archived = archiveAbandonedStaleSuspectRecordsInDocument(doc, staleIds, () => false, nowMs)
    expect(archived).toEqual([staleOld.id])
    expect(staleOld.status).toBe('expired')
    expect(staleOwner.status).toBe('stale_suspect')
    expect(staleRecent.status).toBe('stale_suspect')
  }, 25_000)

  it('Pillar 4 (冲突怎么解决): enforces L3 scoped_coexist, exempts conditional coffee coexistence, detects corrections, and returns empty zero-hit episodic history', async () => {
    const host = await createE2eHost({
      sessionId: 'v5-p4-session',
      workspaceId: 'ws-v5-p4',
    })

    // 1. Global "我用 pnpm" + Workspace "本项目改用 bun" cleanly coexist (L3 scoped_coexist, no crash)
    const globalPkg = await host.sendTool('我用 pnpm', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '我用 pnpm',
      detail: '全局包管理器',
      nature: 'reported',
      scope: 'global',
    })
    expect(globalPkg.isError).toBe(false)

    const wsPkg = await host.sendTool('本项目改用 bun', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '本项目改用 bun',
      detail: '工作区包管理器',
      nature: 'reported',
      scope: 'workspace',
    })
    expect(wsPkg.isError).toBe(false)

    const store = await host.openStore()
    const active = store.listApproved(host.view)
    const globalRec = active.find(r => r.scope.kind === 'global' && r.text === '我用 pnpm')
    const wsRec = active.find(r => r.scope.kind === 'workspace' && r.text === '本项目改用 bun')
    expect(globalRec).toBeDefined()
    expect(wsRec).toBeDefined()
    if (globalRec !== undefined && wsRec !== undefined) {
      const arb = resolveMemoryConflict(wsRec, globalRec)
      expect(arb.level).toBe(3)
      expect(arb.decision).toBe('scoped_coexist')
    }

    // 2. "喜欢喝咖啡" + "晚上不喝咖啡" exempt from false CONFLICTING_EVIDENCE
    const likeCoffee = makeSeedRecord('v5-coffee-like', '喜欢喝咖啡', { topic: '咖啡' })
    const noNightCoffee = makeSeedRecord('v5-coffee-night', '晚上不喝咖啡', { topic: '咖啡' })
    const dislikeCoffee = makeSeedRecord('v5-coffee-dislike', '不喜欢喝咖啡', { topic: '咖啡' })
    expect(evaluateEpistemicRecallState('我喜欢喝咖啡吗', [likeCoffee, noNightCoffee], []).status)
      .toBe('GROUNDED_HIGH')
    expect(evaluateEpistemicRecallState('我喜欢喝咖啡吗', [likeCoffee, dislikeCoffee], []).status)
      .toBe('CONFLICTING_EVIDENCE')

    // 3. "不是，我现在不喝咖啡了" triggers correction detection
    expect(isUserCorrectionOrDissatisfaction('不是，我现在不喝咖啡了')).toBe(true)

    // 4. Zero-hit <episodic_timeline_history> returns empty instead of leaking unrelated episodes
    store.v3.episodic.appendEpisode({
      kind: 'turn',
      sessionId: String(host.sessionId),
      workspaceId: String(host.workspaceId),
      summary: '今天讨论了 Vite 构建插件与增量打包调优',
      tags: ['vite', 'build'],
      occurredAt: '2026-06-10T10:00:00.000Z',
    })
    const enrichment = await store.v3.buildPreStepEnrichment({
      userText: '去年我们讨论的火星火箭推进方案是什么？',
      hits: [],
      readOnly: true,
      sessionId: String(host.sessionId),
      workspaceId: String(host.workspaceId),
      view: host.view,
      nowIso: '2026-12-20T00:00:00.000Z',
    })
    expect(enrichment.historicalEpisodes).toEqual([])
    expect(enrichment.block).not.toContain('<episodic_timeline_history>')
    expect(enrichment.block).not.toContain('Vite 构建插件')
  }, 20_000)

  it('Pillar 5 (判断如何有价值): persists 30-day MemRL utility decay across restart without passive-read reset and circuit-breaks strongly refuted non-pinned <core_memory>', async () => {
    // 1. 30-day MemRL utility decay persists last_utility_update_at across restart and is NOT reset by passive recall reads
    const dir = await makeTempDir('avenlo-v5-p5-utility-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    const nowIso = '2026-10-01T00:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const thirtyDaysAgoIso = new Date(nowMs - 30 * DAY_MS).toISOString()

    const rec = makeSeedRecord('v5-p5-decay', '项目脚本统一检查退出码')
    const tracker = new MemoryUsageTracker()
    for (let i = 0; i < 4; i += 1) {
      tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [rec.id], at: thirtyDaysAgoIso })
    }
    expect(tracker.utilityScoreOf(rec.id)).toBe(2.0)

    // Passive recall read at nowIso MUST update lastRetrievedAt while preserving lastUtilityUpdateAt
    tracker.recordDerivedUsage(runtimeDb, [rec], nowIso)
    const row = runtimeDb.loadRetrievalStats([rec.id]).get(rec.id)
    expect(row?.lastRetrievedAt).toBe(nowIso)
    expect(row?.lastUtilityUpdateAt).toBe(thirtyDaysAgoIso)

    // Restart simulation: rehydrate fresh tracker from SQLite
    const restarted = new MemoryUsageTracker()
    restarted.hydrateFromRuntimeDb(runtimeDb)
    expect(restarted.utilityScoreOf(rec.id)).toBe(2.0)
    const decayedScore = restarted.utilityScoreOf(rec.id, nowMs)
    expect(decayedScore).toBeGreaterThan(0.95)
    expect(decayedScore).toBeLessThan(1.05)
    runtimeDb.close()

    // 2. Strongly refuted non-pinned records are circuit-broken out of <core_memory> while pinned & healthy records remain
    const refutedNonPinned = makeSeedRecord('v5-refuted-np', '已被证伪的过时构建命令：使用 Gulp 打包项目', {
      beliefState: { confidence: 0.3333, supportingEvidence: 0, refutingEvidence: 2 },
    })
    const refutedPinned = makeSeedRecord('v5-refuted-pin', '置顶安全基线规则不可自动熔断', {
      beliefState: { confidence: 0.3333, supportingEvidence: 0, refutingEvidence: 2 },
    })
    const healthyRec = makeSeedRecord('v5-healthy', '仓库默认使用 pnpm 与 TypeScript 严格模式', {
      beliefState: { confidence: 0.9, supportingEvidence: 4, refutingEvidence: 0 },
    })
    const preferences: MemoryPreference[] = [
      { factId: refutedPinned.factId, pinned: true, importance: 80, updatedAt: nowIso },
    ]
    const core = renderCoreContextFromRecords({
      approvedRecords: [refutedNonPinned, refutedPinned, healthyRec],
      preferences,
      maxBytesCap: 4096,
      sessionId: SessionId('v5-p5-core-reader'),
      visible: new Set(),
      now: nowMs,
    })
    expect(core.ids.has(refutedNonPinned.id)).toBe(false)
    expect(core.text).not.toContain('Gulp 打包项目')
    expect(core.ids.has(refutedPinned.id)).toBe(true)
    expect(core.ids.has(healthyRec.id)).toBe(true)
  })
})
