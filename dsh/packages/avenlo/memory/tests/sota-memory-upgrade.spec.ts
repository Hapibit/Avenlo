import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryHost } from '../src/approval.ts'
import { memoryId, parseProceduralSkillSpec } from '../src/durable.ts'
import { distillProceduralSkill, experienceCandidates } from '../src/experience.ts'
import { registerExperienceTools } from '../src/experience-tools.ts'
import { scopeKeyOf } from '../src/ops-log.ts'
import {
  closeRuntimeDb,
  isRecordValidAtTime,
  MAX_STALE_SUSPECT_CLOSURE,
  MemoryRuntimeDb,
} from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { registerMemoryTools } from '../src/tools.ts'
import type { MemoryRecord, MemoryScope, MemoryView, ProceduralSkillSpec } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function makeTempDir(prefix = 'avenlo-memory-sota-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(overrides: Omit<Partial<MemoryRecord>, 'id'> & { readonly id: string; readonly text: string }): MemoryRecord {
  const id = memoryId(overrides.id)
  const createdAt = overrides.createdAt ?? '2026-10-01T00:00:00.000Z'
  return {
    id,
    factId: overrides.factId ?? id,
    category: overrides.category ?? 'user_fact',
    text: overrides.text,
    scope: overrides.scope ?? { kind: 'workspace', workspaceId: WorkspaceId('ws-sota') },
    source: overrides.source ?? {
      sessionId: SessionId('sess-sota'),
      seqs: [1],
      detail: 'unit',
      nature: 'reported',
    },
    createdAt,
    lastUsedAt: overrides.lastUsedAt ?? createdAt,
    useCount: overrides.useCount ?? 0,
    status: overrides.status ?? 'active',
    approvedBy: overrides.approvedBy ?? 'direct',
    ...(overrides.domain === undefined ? { domain: 'project' } : { domain: overrides.domain }),
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
    ...(overrides.topic === undefined ? {} : { topic: overrides.topic }),
    ...(overrides.tags === undefined ? {} : { tags: overrides.tags }),
    ...(overrides.globs === undefined ? {} : { globs: overrides.globs }),
    ...(overrides.derivedFrom === undefined ? {} : { derivedFrom: overrides.derivedFrom }),
    ...(overrides.slotKey === undefined ? {} : { slotKey: overrides.slotKey }),
    ...(overrides.validFrom === undefined ? {} : { validFrom: overrides.validFrom }),
    ...(overrides.validTo === undefined ? {} : { validTo: overrides.validTo }),
    ...(overrides.proceduralSkill === undefined ? {} : { proceduralSkill: overrides.proceduralSkill }),
  }
}

class MockAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function parseRecalledEntries(xml: string): {
  readonly category: string
  readonly scope: string
  readonly text: string
  readonly steps?: readonly string[]
  readonly pitfalls?: readonly string[]
}[] {
  const match = /<recalled_memory>\s*([\s\S]*?)\s*<\/recalled_memory>/u.exec(xml)
  expect(match?.[1]).toBeDefined()
  const parsed: unknown = JSON.parse(match?.[1] ?? '[]')
  expect(Array.isArray(parsed)).toBe(true)
  if (!Array.isArray(parsed)) return []
  const items: {
    readonly category: string
    readonly scope: string
    readonly text: string
    readonly steps?: readonly string[]
    readonly pitfalls?: readonly string[]
  }[] = []
  const isRecord = (value: unknown): value is Record<string, unknown> => (
    typeof value === 'object' && value !== null
  )
  for (const entry of parsed) {
    if (!isRecord(entry)) continue
    const category = entry.category
    const scope = entry.scope
    const text = entry.text
    const steps = entry.steps
    const pitfalls = entry.pitfalls
    if (typeof category !== 'string' || typeof scope !== 'string' || typeof text !== 'string') continue
    items.push({
      category,
      scope,
      text,
      ...(Array.isArray(steps) ? { steps: steps.filter((s): s is string => typeof s === 'string') } : {}),
      ...(Array.isArray(pitfalls) ? { pitfalls: pitfalls.filter((s): s is string => typeof s === 'string') } : {}),
    })
  }
  return items
}

describe('Phase 1A Avenlo memory SOTA upgrades', () => {
  it('prunes expired and not-yet-valid nodes and their 2-hop bridge edges before bipartite PPR', async () => {
    const dir = await makeTempDir('avenlo-sota-ppr-')
    const db = new MemoryRuntimeDb(dir)
    const nowMs = Date.parse('2026-11-15T12:00:00.000Z')
    const ws: MemoryScope = { kind: 'workspace', workspaceId: WorkspaceId('ws-bitemporal') }

    // Subgraph A: 2-hop bridge through an expired node (seed -> expiredBridge -> behindExpiredBridge)
    const seedBridge = makeRecord({
      id: 'card-seed-bridge',
      scope: ws,
      text: '配置构建入口脚本规则',
      tags: ['bridge-entry'],
      validFrom: '2026-10-01T00:00:00.000Z',
    })
    const expiredBridge = makeRecord({
      id: 'card-expired-bridge',
      scope: ws,
      text: '旧构建入口关联遗留垫片',
      tags: ['bridge-entry', 'legacy-shim'],
      validFrom: '2026-08-01T00:00:00.000Z',
      validTo: '2026-11-01T00:00:00.000Z',
    })
    const behindExpiredBridge = makeRecord({
      id: 'card-behind-bridge',
      scope: ws,
      text: '遗留垫片历史提示',
      tags: ['legacy-shim'],
      validFrom: '2026-08-02T00:00:00.000Z',
    })

    // Subgraph B: 1-hop valid neighbor vs not-yet-valid future node
    const seedValid = makeRecord({
      id: 'card-seed-valid',
      scope: ws,
      text: '当前前端热更新开发约定',
      tags: ['dev-hmr'],
      validFrom: '2026-10-01T00:00:00.000Z',
    })
    const validNeighbor = makeRecord({
      id: 'card-valid-neighbor',
      scope: ws,
      text: '模块热替换需保留状态边界',
      tags: ['dev-hmr'],
      validFrom: '2026-10-05T00:00:00.000Z',
    })
    const futureNode = makeRecord({
      id: 'card-future',
      scope: ws,
      text: '未来生效的新热更新规范尚未启用',
      tags: ['dev-hmr'],
      validFrom: '2026-12-20T00:00:00.000Z',
    })

    const all = [seedBridge, expiredBridge, behindExpiredBridge, seedValid, validNeighbor, futureNode]
    db.syncRecords(all, 1)
    const byId = new Map<string, MemoryRecord>(all.map(r => [r.id, r]))
    const visibleIds = new Set<string>(all.map(r => r.id))

    // Sanity check: without bi-temporal filter, expired bridge reaches behindExpiredBridge and futureNode is reachable
    const unfilteredBridge = db.expandWithBipartitePPR(new Map([[seedBridge.id, 1]]), visibleIds)
    expect(unfilteredBridge.has(expiredBridge.id)).toBe(true)
    expect(unfilteredBridge.has(behindExpiredBridge.id)).toBe(true)

    const unfilteredFuture = db.expandWithBipartitePPR(new Map([[seedValid.id, 1]]), visibleIds)
    expect(unfilteredFuture.has(validNeighbor.id)).toBe(true)
    expect(unfilteredFuture.has(futureNode.id)).toBe(true)

    // With predicate filter: expiredBridge & its 2-hop behindExpiredBridge are both pruned
    const prunedBridge = db.expandWithBipartitePPR(
      new Map([[seedBridge.id, 1]]),
      visibleIds,
      (cardId) => {
        const rec = byId.get(cardId)
        return rec !== undefined && isRecordValidAtTime(rec, nowMs)
      },
    )
    expect(prunedBridge.has(expiredBridge.id)).toBe(false)
    expect(prunedBridge.has(behindExpiredBridge.id)).toBe(false)

    // With structured temporal filter: validNeighbor remains reachable while futureNode is pruned
    const prunedFuture = db.expandWithBipartitePPR(new Map([[seedValid.id, 1]]), visibleIds, {
      recordsById: byId,
      nowMs,
    })
    expect(prunedFuture.has(validNeighbor.id)).toBe(true)
    expect(prunedFuture.has(futureNode.id)).toBe(false)
  })

  it('propagates 2-hop stale_suspect closure across derivedFrom and non-super entities while exempting new-entity cards and respecting bounds', async () => {
    const dir = await makeTempDir('avenlo-sota-stale-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const wsId = WorkspaceId('ws-stale-2hop')
    const sid = SessionId('sess-stale-2hop')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    const oldPkg = await store.remember({
      category: 'user_fact',
      text: '本仓库统一使用 pnpm 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [1], detail: 'pkg-old', nature: 'reported' },
    }, view)
    expect(oldPkg.state).toBe('active')
    expect(oldPkg.record?.validFrom).toBe(oldPkg.record?.createdAt)

    const hop1Pitfall = await store.remember({
      category: 'user_fact',
      text: '排查 pnpm 依赖提升异常时优先检查 packages/build/hoist.ts 脚本',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [2], detail: 'hop1', nature: 'reported' },
    }, view)
    expect(hop1Pitfall.state).toBe('active')

    const hop2DerivedExp = await store.remember({
      category: 'shared_experience',
      text: '执行依赖修复前先清理本地构建产物再跑校验',
      domain: 'project',
      kind: 'experience',
      derivedFrom: [hop1Pitfall.record!.id],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [3], detail: 'hop2-derived', nature: 'reported' },
    }, view)
    expect(hop2DerivedExp.state).toBe('active')

    const hop2SharedEntityConv = await store.remember({
      category: 'user_fact',
      text: '修改 packages/build/hoist.ts 后必须运行工作区完整性检查',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [4], detail: 'hop2-entity', nature: 'reported' },
    }, view)
    expect(hop2SharedEntityConv.state).toBe('active')

    const exemptMigrated = await store.remember({
      category: 'user_fact',
      text: '迁移到 bun 后 packages/build/hoist.ts 已完成适配不再需要旧补丁',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [5], detail: 'exempt-bun', nature: 'reported' },
    }, view)
    expect(exemptMigrated.state).toBe('active')

    const unrelated = await store.remember({
      category: 'user_fact',
      text: '界面主题配色遵循统一深色变量约定',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [6], detail: 'unrelated', nature: 'reported' },
    }, view)
    expect(unrelated.state).toBe('active')

    // Switch package manager from pnpm -> bun
    const switched = await store.remember({
      category: 'user_fact',
      text: '本仓库统一改为使用 bun 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [7], detail: 'pkg-new', nature: 'reported' },
    }, view)
    expect(switched.state).toBe('active')
    expect(switched.record?.validFrom).toBe(switched.record?.createdAt)

    // Old superseded record has validTo closed with strict ISO UTC timestamp
    const supersededPage = store.ownerOverview('all', 0, 0, 0, 0, {
      text: '',
      source: 'all',
      historyStatus: 'superseded',
    })
    const closedOld = supersededPage.history.find(row => row.id === oldPkg.record!.id)
    expect(closedOld?.validTo).toBeDefined()
    expect(new Date(closedOld!.validTo!).toISOString()).toBe(closedOld!.validTo)

    // 1-hop pitfall + 2-hop derivedFrom experience + 2-hop shared-entity convention are all marked stale_suspect
    const stalePage = store.ownerOverview('all', 0, 0, 0, 0, {
      text: '',
      source: 'all',
      historyStatus: 'stale_suspect',
    })
    const staleIds = new Set(stalePage.history.map(r => r.id))
    expect(staleIds.has(hop1Pitfall.record!.id)).toBe(true)
    expect(staleIds.has(hop2DerivedExp.record!.id)).toBe(true)
    expect(staleIds.has(hop2SharedEntityConv.record!.id)).toBe(true)

    // Exempt new-entity card and unrelated card stay active
    expect(store.get(exemptMigrated.record!.id, view)?.status).toBe('active')
    expect(store.get(unrelated.record!.id, view)?.status).toBe('active')

    // Verify super-entity degree > 48 protection and <= 32 bounded closure cap on MemoryRuntimeDb
    const graphDir = await makeTempDir('avenlo-sota-bounds-')
    const graphDb = new MemoryRuntimeDb(graphDir)
    const scope: MemoryScope = { kind: 'workspace', workspaceId: WorkspaceId('ws-bounds') }
    const scopeKey = scopeKeyOf(scope)
    const oldRec = makeRecord({ id: 'old-rec', scope, kind: 'convention', text: '项目使用 pnpm' })
    const newRec = makeRecord({ id: 'new-rec', scope, kind: 'convention', text: '项目改用 bun' })
    const hop1 = makeRecord({
      id: 'hop1-hub',
      scope,
      kind: 'pitfall',
      text: 'pnpm 缓存问题',
      tags: ['super-hub', 'small-hub'],
    })
    const records: MemoryRecord[] = [oldRec, newRec, hop1]
    // 52 cards attached only to super-hub (degree 53 > 48) -> must NOT propagate through super-hub
    for (let i = 0; i < 52; i += 1) {
      records.push(makeRecord({
        id: `super-node-${String(i)}`,
        scope,
        kind: 'convention',
        text: `高频共用规范 ${String(i)}`,
        tags: ['super-hub'],
      }))
    }
    // 38 cards attached to small-hub (degree 39 <= 48) -> should propagate, capped at MAX_STALE_SUSPECT_CLOSURE (32)
    for (let i = 0; i < 38; i += 1) {
      records.push(makeRecord({
        id: `small-node-${String(i)}`,
        scope,
        kind: 'experience',
        text: `局部依赖经验 ${String(i)}`,
        tags: ['small-hub'],
      }))
    }
    graphDb.syncRecords(records, 1)
    const boundedSuspects = graphDb.findTwoHopStaleSuspectCardIds(scopeKey, oldRec, newRec, records)
    expect(boundedSuspects.length).toBeLessThanOrEqual(MAX_STALE_SUSPECT_CLOSURE)
    expect(boundedSuspects.length).toBe(MAX_STALE_SUSPECT_CLOSURE)
    expect(new Set(boundedSuspects).size).toBe(boundedSuspects.length)
    expect(boundedSuspects.some(id => id.startsWith('super-node-'))).toBe(false)
    expect(boundedSuspects).toContain(hop1.id)
  })

  it('distills success and failure-recovery tool chains into sanitized bounded ProceduralSkillSpec', async () => {
    const failedCallId = ToolCallId('call-fail-1')
    const okCallId = ToolCallId('call-ok-2')
    const t = 1_766_100_000_000
    const events: SessionEvent[] = [
      { seq: SessionSeq(0), time: t, type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(1),
        time: t + 1,
        type: 'user/message',
        surfaceOp: 'append',
        data: createUserMessage({
          source: { kind: 'user', rpcId: 'owner-1' },
          content: [{ type: 'text', text: '修复构建配置' }],
        }),
      },
      {
        seq: SessionSeq(2),
        time: t + 2,
        type: 'tool/call',
        data: {
          turn: 1,
          step: 1,
          callId: failedCallId,
          name: 'edit_file',
          arguments: '{"secret":"sk-secret1234567890abcdef","raw":"do-not-copy"}',
        },
      },
      {
        seq: SessionSeq(3),
        time: t + 3,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId: failedCallId,
            content: [{ type: 'text', text: 'raw-error-body-ghp_abcdefghijklmnopqrstuvwxyz123456' }],
            isError: true,
          }),
        },
      },
      {
        seq: SessionSeq(4),
        time: t + 4,
        type: 'tool/call',
        data: {
          turn: 1,
          step: 2,
          callId: okCallId,
          name: 'apply_patch',
          arguments: '{"patch":"do-not-copy-patch"}',
        },
      },
      {
        seq: SessionSeq(5),
        time: t + 5,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 2,
          message: createToolResultMessage({
            callId: okCallId,
            content: [{ type: 'text', text: 'ok-raw-output-secret' }],
            isError: false,
          }),
        },
      },
      { seq: SessionSeq(6), time: t + 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]

    const candidates = experienceCandidates(events, 0)
    expect(candidates).toHaveLength(1)
    const recoverySkill = distillProceduralSkill(candidates[0]!, {
      goal: '修改配置失败时切换补丁工具恢复',
      applicability: '单块文本编辑冲突时适用',
    })
    expect(recoverySkill).toBeDefined()
    expect(recoverySkill?.outcome).toBe('failure_recovery')
    expect(recoverySkill?.goal).toBe('修改配置失败时切换补丁工具恢复')
    expect(recoverySkill?.applicability).toBe('单块文本编辑冲突时适用')
    expect(recoverySkill?.steps.length).toBeGreaterThanOrEqual(3)
    expect(recoverySkill?.steps.length).toBeLessThanOrEqual(8)
    expect(recoverySkill?.pitfallCues?.length).toBeGreaterThanOrEqual(1)
    expect(recoverySkill?.pitfallCues?.length).toBeLessThanOrEqual(6)
    const serialized = JSON.stringify(recoverySkill)
    expect(serialized).not.toContain('sk-secret')
    expect(serialized).not.toContain('ghp_')
    expect(serialized).not.toContain('do-not-copy')

    // Success-only tool chain
    const successSkill = distillProceduralSkill({
      id: '10:11:12',
      callId: 'call-success',
      toolName: 'run_vitest',
      text: '我在该会话调用了工具 run_vitest；该工具报告执行成功。',
      seqs: [10, 11, 12],
    })
    expect(successSkill).toBeDefined()
    expect(successSkill?.outcome).toBe('success')
    expect(successSkill?.pitfallCues).toBeUndefined()
    expect(successSkill?.steps.length).toBeGreaterThanOrEqual(1)
    expect(successSkill?.steps.length).toBeLessThanOrEqual(8)

    // Secret in options.goal is dropped safely, falling back to sanitized deterministic goal
    const sanitizedFromSecretOpt = distillProceduralSkill(candidates[0]!, {
      goal: '使用 api_key=sk-supersecret1234567890 登录',
    })
    expect(sanitizedFromSecretOpt?.goal).not.toContain('sk-supersecret')
    expect(sanitizedFromSecretOpt?.goal).toContain('apply_patch')

    // Internal memory tool is excluded
    expect(distillProceduralSkill({
      id: '1:2:3',
      callId: 'c-mem',
      toolName: 'avenlo_memory_search',
      text: 'ignored',
      seqs: [1, 2, 3],
    })).toBeUndefined()

    // Bounded validation rejects steps > 8 and pitfallCues > 6
    expect(() => parseProceduralSkillSpec({
      goal: '超限步骤',
      steps: Array.from({ length: 9 }, (_, i) => `step ${String(i)}`),
      outcome: 'success',
    })).toThrow(/exceeds 8 items/u)
    expect(() => parseProceduralSkillSpec({
      goal: '超限避坑',
      steps: ['step 1'],
      pitfallCues: Array.from({ length: 7 }, (_, i) => `cue ${String(i)}`),
      outcome: 'failure_recovery',
    })).toThrow(/exceeds 6 items/u)

    // Durable round-trip via MemoryStore
    const dir = await makeTempDir('avenlo-sota-skill-persist-')
    const store = await MemoryStore.open(dir)
    const sid = SessionId('sess-skill-rt')
    const written = await store.remember({
      category: 'shared_experience',
      text: '构建配置修改失败后改用 apply_patch 恢复成功',
      domain: 'project',
      kind: 'experience',
      ...(recoverySkill === undefined ? {} : { proceduralSkill: recoverySkill }),
      scope: { kind: 'session', sessionId: sid },
      source: { sessionId: sid, seqs: [1], detail: 'skill-rt', nature: 'reported' },
    }, { sessionId: sid })
    expect(written.state).toBe('active')
    store.close()

    const reopened = await MemoryStore.open(dir)
    cleanups.push(async () => { reopened.close() })
    const loaded = reopened.get(written.record!.id, { sessionId: sid })
    expect(loaded?.proceduralSkill).toEqual(recoverySkill)
  })

  it('reranks procedural skills by MemRL Q-value utility and appends compact skill hints only in <recalled_memory>', async () => {
    const dir = await makeTempDir('avenlo-sota-memrl-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const wsId = WorkspaceId('ws-memrl')
    const originSid = SessionId('sess-memrl-origin')
    const coldSid = SessionId('sess-memrl-cold')
    const originView: MemoryView = { sessionId: originSid, workspaceId: wsId }
    const coldView: MemoryView = { sessionId: coldSid, workspaceId: wsId }

    const highSkillSpec: ProceduralSkillSpec = {
      goal: '灰度回滚脚本失败后使用事务快照恢复',
      applicability: '部署回滚脚本中断时',
      steps: [
        '先校验部署锁与最近快照校验和',
        '调用 snapshot_restore 执行原子回滚',
        '执行健康探针确认服务恢复',
      ],
      pitfallCues: [
        '禁止在未解锁状态下重复执行 deploy_rollback',
      ],
      outcome: 'failure_recovery',
    }
    const lowSkillSpec: ProceduralSkillSpec = {
      goal: '灰度回滚脚本直接强杀重启方案',
      steps: [
        '直接强杀旧进程并重跑部署回滚脚本',
      ],
      pitfallCues: [
        '强杀重启容易遗留脏锁文件',
      ],
      outcome: 'success',
    }

    // Write highSkill first, then lowSkill slightly later (so naive recency favors lowSkill)
    const highRes = await store.remember({
      category: 'shared_experience',
      text: '处理部署回滚脚本故障时优先采用原子快照恢复链路',
      domain: 'project',
      kind: 'experience',
      topic: '部署回滚脚本',
      proceduralSkill: highSkillSpec,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: originSid, seqs: [1], detail: 'high-skill', nature: 'reported' },
    }, originView)
    expect(highRes.state).toBe('active')

    const lowRes = await store.remember({
      category: 'shared_experience',
      text: '处理部署回滚脚本故障时直接强杀重启部署回滚脚本',
      domain: 'project',
      kind: 'experience',
      topic: '部署回滚脚本',
      proceduralSkill: lowSkillSpec,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: originSid, seqs: [2], detail: 'low-skill', nature: 'reported' },
    }, originView)
    expect(lowRes.state).toBe('active')

    // Calibrate Q-values: positive helpful feedback for highSkill, negative dismissal/correction for lowSkill
    for (let i = 0; i < 4; i += 1) {
      store.recordRetrievalFeedback({
        kind: 'hit_helpful',
        domain: 'project',
        recordIds: [highRes.record!.id],
      })
      store.recordRetrievalFeedback({
        kind: 'noise_dismissed',
        domain: 'project',
        recordIds: [lowRes.record!.id],
      })
    }

    // 1. Direct lexical search puts highSkill before lowSkill
    const searched = store.search('部署回滚脚本故障', undefined, 5, coldView)
    expect(searched.length).toBeGreaterThanOrEqual(2)
    expect(searched[0]?.id).toBe(highRes.record!.id)
    expect(searched[1]?.id).toBe(lowRes.record!.id)

    // 2. recallDetailed (readOnly) also puts highSkill before lowSkill
    const recalled = await store.recallDetailed('部署回滚脚本故障', coldView, undefined, 5, undefined, { readOnly: true })
    expect(recalled.records[0]?.id).toBe(highRes.record!.id)
    expect(recalled.records[1]?.id).toBe(lowRes.record!.id)

    // 3. <recalled_memory> places highSkill first AND attaches compact steps/pitfalls hints
    const recalledXml = store.renderRelevantContext(coldSid, new Set(), '部署回滚脚本故障', coldView, new Set(), 2048, 5)
    expect(recalledXml).toContain('<recalled_memory>')
    const recalledItems = parseRecalledEntries(recalledXml)
    expect(recalledItems.length).toBeGreaterThanOrEqual(2)
    expect(recalledItems[0]?.text).toContain('原子快照恢复链路')
    expect(recalledItems[0]?.steps).toContain('调用 snapshot_restore 执行原子回滚')
    expect(recalledItems[0]?.pitfalls).toContain('禁止在未解锁状态下重复执行 deploy_rollback')
    expect(recalledItems[1]?.text).toContain('直接强杀重启')

    // 4. <core_memory> remains strictly untouched (never embeds procedural steps/pitfalls)
    await store.setOwnerPreference(
      highRes.record!.id,
      { pinned: true, importance: 90 },
      null,
      new AbortController().signal,
      coldView,
    )
    const coreXml = store.renderCoreContext(coldSid, new Set(), coldView)
    expect(coreXml).toContain('<core_memory>')
    expect(coreXml).toContain('原子快照恢复链路')
    expect(coreXml).not.toContain('"steps"')
    expect(coreXml).not.toContain('"pitfalls"')
    expect(coreXml).not.toContain('snapshot_restore')
  })

  it('registers all memory tools eagerly when avenloToolDeferral is absent and splits core 4 eager vs auxiliary deferred when present', async () => {
    const dir = await makeTempDir('avenlo-sota-deferral-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const host = new MemoryHost(store, async () => { throw new Error('unused') })
    const lifetime = new AbortController()
    const emptyEvents: readonly SessionEvent[] = []
    const observe = async () => ({
      events: emptyEvents,
      inheritedEventCount: 0,
      [Symbol.dispose]() {},
    })

    // Case 1: Without avenloToolDeferral -> legacy full registration on agent.ctx.tools
    const ctxNoDefer = new Context()
    cleanups.push(() => ctxNoDefer.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxNoDefer, { systemPrompt: { includeHarnessIdentity: false } })
    ctxNoDefer.llm.registerAdapter(['mock'], new MockAdapter())
    const loopNoDefer = await mountAgentLoopTestHarness(ctxNoDefer)
    const agentNoDefer = await loopNoDefer.create(SessionId('sota-no-defer'), { provider: 'mock', model: 'mock' })

    const disposeMem1 = registerMemoryTools(agentNoDefer, store, host, lifetime.signal, observe)
    const disposeExp1 = registerExperienceTools(agentNoDefer, store, host, lifetime.signal, observe)

    const allRootTools = [
      'avenlo_memory_index',
      'avenlo_memory_search',
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_memory_draft',
      'avenlo_memory_review',
      'avenlo_memory_forget',
      'avenlo_recent_note',
      'avenlo_memory_study_review',
      'avenlo_memory_experience',
    ]
    for (const toolName of allRootTools) {
      expect(agentNoDefer.ctx.tools.get(toolName, agentNoDefer)).toBeDefined()
    }
    disposeExp1()
    disposeMem1()
    for (const toolName of allRootTools) {
      expect(agentNoDefer.ctx.tools.get(toolName, agentNoDefer)).toBeUndefined()
    }

    // Case 2: With avenloToolDeferral -> core 4 eager, auxiliary tools deferred with memory category + keywords
    const ctxWithDefer = new Context()
    cleanups.push(() => ctxWithDefer.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxWithDefer, { systemPrompt: { includeHarnessIdentity: false } })
    ctxWithDefer.llm.registerAdapter(['mock'], new MockAdapter())
    const recorded: {
      readonly name: string
      readonly category?: string
      readonly keywords?: readonly string[]
      readonly eager?: boolean
    }[] = []
    let disposedCount = 0
    ctxWithDefer.provide('avenloToolDeferral', {
      registerAgentTool(
        _agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ) {
        recorded.push({
          name: definition.name,
          ...(options?.category === undefined ? {} : { category: options.category }),
          ...(options?.keywords === undefined ? {} : { keywords: options.keywords }),
          ...(options?.eager === undefined ? {} : { eager: options.eager }),
        })
        return () => { disposedCount += 1 }
      },
    })
    const loopWithDefer = await mountAgentLoopTestHarness(ctxWithDefer)
    const agentWithDefer = await loopWithDefer.create(SessionId('sota-with-defer'), { provider: 'mock', model: 'mock' })

    const disposeMem2 = registerMemoryTools(agentWithDefer, store, host, lifetime.signal, observe)
    const disposeExp2 = registerExperienceTools(agentWithDefer, store, host, lifetime.signal, observe)

    // None should bypass avenloToolDeferral directly into agent.ctx.tools
    for (const toolName of allRootTools) {
      expect(agentWithDefer.ctx.tools.get(toolName, agentWithDefer)).toBeUndefined()
    }

    const eagerNames = recorded.filter(item => item.eager === true).map(item => item.name).sort()
    const deferredItems = recorded.filter(item => item.eager !== true)
    const deferredNames = deferredItems.map(item => item.name).sort()

    expect(eagerNames).toEqual([
      'avenlo_memory_correct',
      'avenlo_memory_index',
      'avenlo_memory_remember',
      'avenlo_memory_search',
    ])
    expect(deferredNames).toEqual([
      'avenlo_memory_draft',
      'avenlo_memory_experience',
      'avenlo_memory_forget',
      'avenlo_memory_review',
      'avenlo_memory_study_review',
      'avenlo_recent_note',
    ])
    for (const item of recorded) {
      expect(item.category).toBe('memory')
    }
    for (const item of deferredItems) {
      expect(item.keywords?.length).toBeGreaterThan(0)
    }

    disposeExp2()
    disposeMem2()
    expect(disposedCount).toBe(allRootTools.length)
  })
})
