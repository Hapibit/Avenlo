import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { buildEmergentScenes, deriveMemoryScene } from '../src/emergent-scenes.ts'
import { closeEpisodicTimelineDb, EpisodicTimelineStore, isRecordValidBiTemporal } from '../src/episodic-timeline.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { computeFadeMemStrength, scoreMemorySurprise, shouldPrioritizeMemoryWrite } from '../src/surprise-fade.ts'
import { evaluateEpistemicRecallState, formatEpistemicGateContext, isTombstonedMemoryText, MemoryTombstoneStore } from '../src/tombstone-abstention.ts'
import { runDreamHygieneStaging } from '../src/dream-hygiene.ts'
import { memoryId } from '../src/durable.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryId, MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function makeTempDir(prefix = 'avenlo-mem-v2-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(id: string, text: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text,
    source: { sessionId: SessionId('s1'), seqs: [1], detail: 'test', nature: 'reported' },
    scope: { kind: 'global' },
    status: 'active',
    approvedBy: 'owner',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    ...overrides,
  }
}

describe('Memory 2.0/3.0 SOTA Core Capabilities', () => {
  it('clusters memories into natural Emergent MemScenes without forcing rigid study/work buckets', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const view = { sessionId: SessionId('scene-s1') }
    await store.remember({
      category: 'user_fact',
      text: '对花生和腰果严重过敏，外食必须避开',
      topic: '饮食健康',
      tags: ['过敏', '忌口'],
      source: { sessionId: view.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, view)
    await store.remember({
      category: 'user_fact',
      text: '每天早上习惯喝冰美式不加糖',
      topic: '饮食健康',
      tags: ['咖啡', '习惯'],
      source: { sessionId: view.sessionId, seqs: [2], detail: 'user', nature: 'reported' },
    }, view)
    await store.remember({
      category: 'user_fact',
      text: '前端仓库构建统一用 pnpm exec tsc 检查类型',
      topic: 'TypeScript 工程',
      tags: ['pnpm', 'typescript'],
      source: { sessionId: view.sessionId, seqs: [3], detail: 'user', nature: 'reported' },
    }, view)

    const records = store.listApproved(view)
    const scenes = buildEmergentScenes(records)
    expect(scenes.length).toBeGreaterThanOrEqual(2)
    expect(scenes.some(s => s.label === '饮食健康' && s.count === 2)).toBe(true)
    expect(scenes.some(s => s.label === 'daily' || s.label === 'project' || s.label === 'study')).toBe(false)

    const dietScene = scenes.find(s => s.label === '饮食健康')
    expect(dietScene).toBeDefined()
    const filteredOverview = store.ownerOverview('all', 0, 0, 0, 0, {
      text: '', source: 'all', ...(dietScene ? { scene: dietScene.id } : {}),
    })
    expect(filteredOverview.emergentScenes?.length).toBeGreaterThanOrEqual(2)
    expect(filteredOverview.approved).toHaveLength(2)
    expect(deriveMemoryScene(makeRecord('x', '猫咪小橘喜欢吃三文鱼冻干')).label).not.toBe('daily')
  })

  it('enforces true bi-temporal point-in-time queries (eventAt vs asOf) and persists SQLite episodic timeline cleanly', async () => {
    const dir = await makeTempDir()
    const beijing = makeRecord('m-bj', '用户常驻北京工作', {
      status: 'superseded',
      createdAt: '2025-01-01T00:00:00.000Z',
      occurredFrom: '2022-01-01T00:00:00.000Z',
      occurredTo: '2026-03-01T00:00:00.000Z',
      validFrom: '2025-01-01T00:00:00.000Z',
      validTo: '2026-03-01T00:00:00.000Z',
      supersededAt: '2026-03-01T00:00:00.000Z',
    })
    const shanghai = makeRecord('m-sh', '用户搬到上海定居', {
      createdAt: '2026-03-01T00:00:00.000Z',
      occurredFrom: '2026-03-01T00:00:00.000Z',
      validFrom: '2026-03-01T00:00:00.000Z',
    })

    // Querying real-world truth in 2024: Beijing was true, Shanghai was not
    expect(isRecordValidBiTemporal(beijing, { eventAt: '2024-06-01T00:00:00.000Z' })).toBe(true)
    expect(isRecordValidBiTemporal(shanghai, { eventAt: '2024-06-01T00:00:00.000Z' })).toBe(false)

    // Querying system belief in mid-2025 (asOf): Beijing was believed active, Shanghai wasn't ingested yet
    expect(isRecordValidBiTemporal(beijing, { asOf: '2025-06-01T00:00:00.000Z' })).toBe(true)
    expect(isRecordValidBiTemporal(shanghai, { asOf: '2025-06-01T00:00:00.000Z' })).toBe(false)

    // Current snapshot: Beijing superseded, Shanghai active
    expect(isRecordValidBiTemporal(beijing, {})).toBe(false)
    expect(isRecordValidBiTemporal(shanghai, {})).toBe(true)

    // EpisodicTimelineStore preserves Plan-mode 0 disk write until explicit appendEpisode
    const timeline = new EpisodicTimelineStore(dir)
    expect(timeline.queryEpisodes({ query: '上海' })).toEqual([])
    expect(existsSync(join(dir, 'episodic.sqlite'))).toBe(false)

    const ep1 = timeline.appendEpisode({
      occurredAt: '2026-03-01T10:00:00.000Z',
      workspaceId: 'ws-alpha',
      kind: 'memory_write',
      summary: '用户迁往上海并开启新前端架构项目',
      scene: '城市居住与出行',
      tags: ['上海', '搬家'],
    })
    expect(ep1).toBeDefined()
    // High-risk secret must never hit episodic.sqlite
    expect(timeline.appendEpisode({ kind: 'turn', summary: 'my api_key is sk-ant-secret1234567890abcd' })).toBeUndefined()

    closeEpisodicTimelineDb(dir)
    const reopened = new EpisodicTimelineStore(dir)
    const queried = reopened.queryEpisodes({ workspaceId: 'ws-alpha', query: '上海', since: '2026-03-01T00:00:00.000Z' })
    expect(queried).toHaveLength(1)
    expect(queried[0]?.scene).toBe('城市居住与出行')
    expect(reopened.pruneOldEpisodes({ before: '2026-04-01T00:00:00.000Z' })).toBe(1)
    expect(reopened.countEpisodes()).toBe(0)
  })

  it('scores Nemori surprise and FadeMem decay accurately with T0_OWNER pinned immortality', () => {
    const existing = [makeRecord('e1', '用户喜欢在清晨喝热美式咖啡', { topic: '饮品偏好' })]

    const reversal = scoreMemorySurprise('其实我戒掉美式改喝乌龙茶了', existing, { topic: '饮品偏好' })
    const novel = scoreMemorySurprise('周末经常去徐汇滨江跑五公里', existing)
    const nearDup = scoreMemorySurprise('用户喜欢在清晨喝热美式咖啡', existing)
    const chitchat = scoreMemorySurprise('好的谢谢', existing)

    expect(reversal.score).toBeGreaterThanOrEqual(0.84)
    expect(shouldPrioritizeMemoryWrite(reversal)).toBe(true)
    expect(novel.score).toBeGreaterThan(nearDup.score)
    expect(nearDup.score).toBeLessThan(0.25)
    expect(chitchat.score).toBeLessThan(0.25)
    expect(shouldPrioritizeMemoryWrite(chitchat)).toBe(false)

    const nowMs = Date.parse('2026-09-01T00:00:00.000Z')
    const immortal = {
      ...makeRecord('imm', '核心行为准则', {
        trustTier: 'T0_OWNER', useCount: 1, createdAt: '2025-01-01T00:00:00.000Z', lastUsedAt: '2025-01-01T00:00:00.000Z',
      }),
      pinned: true,
    }
    const staleUntrusted = {
      ...makeRecord('rot', '临时观察偏好', {
        trustTier: 'T3_UNTRUSTED', useCount: 0, createdAt: '2025-01-01T00:00:00.000Z', lastUsedAt: '2025-01-01T00:00:00.000Z',
      }),
      pinned: false,
    }
    const activeVerified = {
      ...makeRecord('ver', '活跃验证工程规范', {
        trustTier: 'T1_CONFIRMED', useCount: 8, tags: ['ts'], topic: 'eng',
        createdAt: '2026-08-25T00:00:00.000Z', lastUsedAt: '2026-08-30T00:00:00.000Z',
      }),
      pinned: false,
    }

    expect(computeFadeMemStrength(immortal, nowMs)).toBe(1.0)
    expect(computeFadeMemStrength(activeVerified, nowMs)).toBeGreaterThan(computeFadeMemStrength(staleUntrusted, nowMs))
  })

  it('prevents forgotten tombstone resurrection with 0-plaintext digests and drives MemR3 abstention & 4-state gate', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const view = { sessionId: SessionId('tomb-s1') }
    const written = await store.remember({
      category: 'user_fact',
      text: '我对花生日料和坚果严重过敏',
      source: { sessionId: view.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, view)
    expect(written.record).toBeDefined()
    const forgottenId = written.record?.id as MemoryId
    await store.forget(forgottenId, undefined, undefined, view)

    expect(existsSync(join(dir, 'tombstones.json'))).toBe(false)
    const tombEntries = store.v3.tombstones.list()
    expect(tombEntries.length).toBeGreaterThan(0)
    const rawTombJson = JSON.stringify(tombEntries)
    expect(rawTombJson).not.toContain('花生')
    expect(rawTombJson).not.toContain('过敏')
    expect(isTombstonedMemoryText('用户对花生和坚果严重过敏', tombEntries)).toBe(true)

    // Auto-Dream hygiene must never stage/resurrect a merged draft matching a tombstone
    const unitTombDir = await makeTempDir()
    const tombStore = new MemoryTombstoneStore(unitTombDir)
    cleanups.push(async () => { tombStore.close() })
    await tombStore.recordForget([makeRecord('del1', '用户住在朝阳区望京SOHO附近')])
    const dupA = makeRecord('d1', '用户住在朝阳区望京SOHO附近工作')
    const dupB = makeRecord('d2', '用户常住朝阳区望京SOHO')
    let stagedCount = 0
    await runDreamHygieneStaging({
      signal: new AbortController().signal,
      sink: {
        inspectHealth: () => ({
          generatedAt: '2026-05-01T00:00:00Z',
          score: 70,
          grade: 'attention',
          summary: {
            activeCount: 2, coreCoveredCount: 2, indexedOverflowCount: 0, topicBucketCount: 1,
            duplicateClusterCount: 1, contradictionCount: 0, attentionCount: 0, rotCandidateCount: 0,
          },
          duplicates: [{
            key: 'dup', canonicalId: dupA.id, memberIds: [dupA.id, dupB.id],
            previews: [{ id: dupA.id, text: dupA.text }, { id: dupB.id, text: dupB.text }],
            similarity: 0.9, reason: 'near-duplicate', suggestedMergedText: '用户住在朝阳区望京SOHO附近',
          }],
          contradictions: [], needsAttention: [], rotCandidates: [], topicBuckets: [],
        }),
        listPendingDrafts: () => [],
        getRecord: id => (id === dupA.id ? dupA : dupB),
        isTombstonedText: (text, scope) => tombStore.isTombstoned(text, scope),
        stageMergeDraft: async () => { stagedCount += 1; return undefined },
      },
    })
    expect(stagedCount).toBe(0)

    // MemR3 4-state epistemic gate
    const forgottenState = evaluateEpistemicRecallState('我对花生过敏吗', [], store.v3.tombstones.list())
    expect(forgottenState.status).toBe('FORGOTTEN_TOMBSTONE')
    expect(formatEpistemicGateContext(forgottenState)).toContain('<memory_forgotten_tombstone>')

    const missingState = evaluateEpistemicRecallState('我的车牌号码是多少', [], store.v3.tombstones.list())
    expect(missingState.status).toBe('LOW_EVIDENCE_ABSTAIN')
    expect(formatEpistemicGateContext(missingState)).toContain('<memory_evidence_gap>')

    const conflictEval = evaluateEpistemicRecallState(
      '我喜欢喝美式还是拿铁',
      [
        makeRecord('c1', '喜欢每日一杯热美式咖啡', { topic: '咖啡偏好' }),
        makeRecord('c2', '不喜欢喝美式咖啡，已戒掉', { topic: '咖啡偏好' }),
      ],
      [],
    )
    expect(conflictEval.status).toBe('CONFLICTING_EVIDENCE')
    expect(formatEpistemicGateContext(conflictEval)).toContain('<memory_conflict_clarify>')

    const generalCodingEval = evaluateEpistemicRecallState('帮我写一个快速排序函数', [], store.v3.tombstones.list())
    expect(generalCodingEval.status).toBe('GROUNDED_HIGH')
  })

  it('automatically records supersededAt, episodic supersession logs, and causal rippleAlerts in store lifecycle', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const view = { sessionId: SessionId('rip-s1') }
    const bj = await store.remember({
      category: 'user_fact',
      text: '用户常驻北京朝阳区工作',
      source: { sessionId: view.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, view)
    await store.remember({
      category: 'user_fact',
      text: '喜欢去北京三里屯的独立咖啡馆工作',
      source: { sessionId: view.sessionId, seqs: [2], detail: 'user', nature: 'reported' },
    }, view)

    expect(bj.record).toBeDefined()
    const oldId = bj.record?.id as MemoryId
    await store.remember({
      category: 'user_fact',
      text: '已从北京搬到上海徐汇定居',
      replaces: oldId,
      source: { sessionId: view.sessionId, seqs: [3], detail: 'user', nature: 'reported' },
    }, view)

    const history = store.history(view)
    const oldEntry = history.find(r => r.id === oldId)
    expect(oldEntry?.status).toBe('superseded')
    expect(oldEntry?.supersededAt).toBeDefined()

    const health = store.inspectHealth(view)
    expect(health.rippleAlerts?.some(a => a.proposals.some(p => p.targetText.includes('三里屯')))).toBe(true)

    const overview = store.ownerOverview('all', 0, 0, 0, 0)
    expect(overview.rippleAlerts?.length).toBeGreaterThanOrEqual(1)
    expect(store.v3.queryEpisodes({ kind: 'supersession' }).length).toBeGreaterThanOrEqual(1)
  })
})
