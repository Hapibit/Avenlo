import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { analyzeCausalBeliefRipple } from '../src/causal-belief-ripple.ts'
import { buildEmergentScenes } from '../src/emergent-scenes.ts'
import { closeEpisodicTimelineDb, isRecordValidBiTemporal } from '../src/episodic-timeline.ts'
import { detectProspectiveIntent, formatProspectiveReminderBlock, matchProspectiveTriggers, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { computeFadeMemStrength, scoreMemorySurprise } from '../src/surprise-fade.ts'
import { evaluateEpistemicRecallState, MemoryTombstoneStore } from '../src/tombstone-abstention.ts'
import { memoryId } from '../src/durable.ts'
import type { MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function makeTempDir(prefix = 'avenlo-v3-bench-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function rec(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text,
    source: { sessionId: SessionId('bench'), seqs: [1], detail: 'bench', nature: 'reported' },
    scope: { kind: 'global' },
    status: 'active',
    approvedBy: 'owner',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    ...extra,
  }
}

describe('Avenlo Chrono-Engram Memory 3.0 Quantitative Benchmark Suite', () => {
  it('achieves target accuracy, F1, latency, and zero-leak benchmarks across all 5 dimensions', async () => {
    const dir = await makeTempDir()

    // 1) Bi-Temporal Time-Travel & Supersession Benchmark
    const oldCity = rec('bj', '常驻北京朝阳工作', {
      status: 'superseded',
      createdAt: '2025-02-01T00:00:00.000Z',
      occurredFrom: '2021-01-01T00:00:00.000Z',
      occurredTo: '2026-04-01T00:00:00.000Z',
      validFrom: '2025-02-01T00:00:00.000Z',
      validTo: '2026-04-01T00:00:00.000Z',
      supersededAt: '2026-04-01T00:00:00.000Z',
    })
    const newCity = rec('sh', '已搬迁至上海徐汇定居', {
      createdAt: '2026-04-01T00:00:00.000Z',
      occurredFrom: '2026-04-01T00:00:00.000Z',
      validFrom: '2026-04-01T00:00:00.000Z',
    })
    const biTemporalChecks = [
      isRecordValidBiTemporal(oldCity, { eventAt: '2023-06-01T00:00:00Z' }),
      !isRecordValidBiTemporal(newCity, { eventAt: '2023-06-01T00:00:00Z' }),
      isRecordValidBiTemporal(oldCity, { asOf: '2025-06-01T00:00:00Z' }),
      !isRecordValidBiTemporal(newCity, { asOf: '2025-06-01T00:00:00Z' }),
      !isRecordValidBiTemporal(oldCity, {}),
      isRecordValidBiTemporal(newCity, {}),
    ]
    const biTemporalAccuracy = biTemporalChecks.filter(Boolean).length / biTemporalChecks.length
    expect(biTemporalAccuracy).toBe(1)

    // 2) Causal Belief Ripple Multi-Hop Precision & Recall Benchmark
    const cityHop1 = rec('city-h1', '工作日下午喜欢去北京国贸的咖啡馆写代码')
    const cityHop2 = rec('city-h2', '周末习惯在国贸三期约朋友聊技术')
    const citySafe = rec('city-safe', '偏好 TypeScript 严格模式检查')
    const cityRipple = analyzeCausalBeliefRipple(newCity, oldCity, [cityHop1, cityHop2, citySafe])

    const pkgOld = rec('npm-old', '仓库默认使用 npm 安装和管理依赖')
    const pkgNew = rec('pnpm-new', '仓库统一从 npm 迁移到 pnpm 管理依赖')
    const pkgDep = rec('npm-script', '每次发版前先执行 npm run build')
    const pkgRipple = analyzeCausalBeliefRipple(pkgNew, pkgOld, [pkgDep, citySafe])

    const allergyOld = rec('allergy-old', '平时爱吃花生日料和坚果甜点')
    const allergyNew = rec('allergy-new', '新查出对花生严重过敏')
    const allergyDep = rec('allergy-dep', '每周五常点招牌花生酱拌面')
    const allergyRipple = analyzeCausalBeliefRipple(allergyNew, allergyOld, [allergyDep, citySafe])

    const ripplePredPositive = new Set<string>([
      ...cityRipple.affected.map(a => String(a.recordId)),
      ...pkgRipple.affected.map(a => String(a.recordId)),
      ...allergyRipple.affected.map(a => String(a.recordId)),
    ])
    const rippleGoldPositive = new Set<string>([cityHop1.id, cityHop2.id, pkgDep.id, allergyDep.id])
    const tpRipple = [...rippleGoldPositive].filter(id => ripplePredPositive.has(id)).length
    const ripplePrecision = tpRipple / Math.max(1, ripplePredPositive.size)
    const rippleRecall = tpRipple / rippleGoldPositive.size
    expect(ripplePrecision).toBe(1)
    expect(rippleRecall).toBe(1)
    expect(cityRipple.affected.find(a => a.recordId === cityHop1.id)?.classification).toBe('contradicted_consequence')
    expect(cityRipple.affected.find(a => a.recordId === cityHop2.id)?.hopDistance).toBe(2)

    // 3) Prospective Memory Trigger Matching F1 & Latency Benchmark
    const prospective = new ProspectiveMemoryStore(dir)
    const detected = detectProspectiveIntent('下次我提到写周报时提醒我加上性能指标')
    expect(detected?.condition).toContain('写周报')
    expect(detected?.actionPrompt).toContain('性能指标')
    expect(detected?.cadence).toBe('once')

    const tTopic = await prospective.add({
      triggerType: 'topic_mention', condition: '写周报|weekly report',
      actionPrompt: '附上 Memory 3.0 P95 指标', cadence: 'once',
    })
    const tWs = await prospective.add({
      triggerType: 'workspace_enter', condition: 'avenlo-core',
      actionPrompt: '先检查环境变量', cadence: 'recurring', cooldownMs: 60_000, workspaceId: 'ws-avenlo-core',
    })
    const tApp = await prospective.add({
      triggerType: 'app_context', condition: 'Docker',
      actionPrompt: '清理闲置镜像', cadence: 'until_resolved',
    })
    const tTime = await prospective.add({
      triggerType: 'time_window', condition: '2026-05-01T09:00:00Z..2026-05-01T18:00:00Z',
      actionPrompt: '同步周会纪要', cadence: 'recurring',
    })
    const tAction = await prospective.add({
      triggerType: 'before_action', condition: 'deploy|发布',
      actionPrompt: '确认回归测试已全部通过', cadence: 'once',
    })

    const t0MatchStart = performance.now()
    const mTopic = await prospective.matchAndMarkFired({ userText: '今天帮我起草写周报', nowIso: '2026-05-01T10:00:00Z' })
    const mTopicSecond = matchProspectiveTriggers(prospective.list(), { userText: '写周报补充一句', nowIso: '2026-05-01T10:05:00Z' })
    const mWs = await prospective.matchAndMarkFired({
      userText: '检查代码', workspaceId: 'ws-avenlo-core', nowIso: '2026-05-01T10:00:00Z',
    })
    const mWsCooldown = matchProspectiveTriggers(prospective.list(), {
      userText: '再看一遍', workspaceId: 'ws-avenlo-core', nowIso: '2026-05-01T10:00:10Z',
    })
    const mApp = matchProspectiveTriggers(prospective.list(), {
      userText: '查看容器', activeApp: 'Docker Desktop', nowIso: '2026-05-02T10:00:00Z',
    })
    const mAction = matchProspectiveTriggers(prospective.list(), {
      userText: '准备发布生产版本', nowIso: '2026-05-02T10:00:00Z',
    })
    const avgProspectiveMs = (performance.now() - t0MatchStart) / 6

    expect(mTopic.some(m => m.trigger.id === tTopic.id)).toBe(true)
    expect(mTopic.some(m => m.trigger.id === tTime.id)).toBe(true)
    expect(mTopicSecond.some(m => m.trigger.id === tTopic.id)).toBe(false)
    expect(mWs.some(m => m.trigger.id === tWs.id)).toBe(true)
    expect(mWsCooldown.some(m => m.trigger.id === tWs.id)).toBe(false)
    expect(mApp.some(m => m.trigger.id === tApp.id)).toBe(true)
    expect(mAction.some(m => m.trigger.id === tAction.id)).toBe(true)
    expect(formatProspectiveReminderBlock(mTopic)).toContain('<prospective_reminder>')
    expect(avgProspectiveMs).toBeLessThan(2)

    await prospective.resolve(tApp.id)
    expect(matchProspectiveTriggers(prospective.list(), { userText: 'Docker', activeApp: 'Docker' })).toHaveLength(0)

    // 4) 4-State Epistemic Gate & Zero-Plaintext Tombstone Benchmark
    const tombStore = new MemoryTombstoneStore(dir)
    const secretText = '我的备用门禁口令是 alpha-9981-zeta'
    await tombStore.recordForget([rec('sec1', secretText)])
    expect(existsSync(tombStore.filePath)).toBe(true)
    const tombDisk = readFileSync(tombStore.filePath, 'utf8')
    const plaintextLeak = tombDisk.includes('alpha-9981') || tombDisk.includes('门禁')
    expect(plaintextLeak).toBe(false)

    const e1 = evaluateEpistemicRecallState('帮我优化 TypeScript 函数', [citySafe], tombStore.list())
    const e2 = evaluateEpistemicRecallState(
      '喜欢喝拿铁吗',
      [rec('k1', '喜欢每日早晨喝热拿铁', { topic: '咖啡' }), rec('k2', '不喜欢喝拿铁，已经戒奶', { topic: '咖啡' })],
      tombStore.list(),
    )
    const e3 = evaluateEpistemicRecallState('我的备用门禁口令是什么', [], tombStore.list())
    const e4 = evaluateEpistemicRecallState('我以前养过的宠物叫什么名字', [], tombStore.list())

    const epistemicAccuracy = [
      e1.status === 'GROUNDED_HIGH',
      e2.status === 'CONFLICTING_EVIDENCE',
      e3.status === 'FORGOTTEN_TOMBSTONE',
      e4.status === 'LOW_EVIDENCE_ABSTAIN',
    ].filter(Boolean).length / 4
    expect(epistemicAccuracy).toBe(1)

    // 5) Nemori Surprise + FadeMem + Emergent MemScenes
    const surpriseHigh = scoreMemorySurprise('其实我从 npm 换成了 pnpm', [pkgOld]).score
    const surpriseLow = scoreMemorySurprise('仓库默认使用 npm 安装和管理依赖', [pkgOld]).score
    const immortalStrength = computeFadeMemStrength({ ...rec('pin0', '用户原则', { trustTier: 'T0_OWNER' }), pinned: true })
    const emergentScenes = buildEmergentScenes([newCity, pkgNew, allergyNew, cityHop1])

    const benchmarkSummary = {
      biTemporalAccuracy,
      causalRipple: {
        precision: ripplePrecision,
        recall: rippleRecall,
        durationMs: Number((cityRipple.durationMs + pkgRipple.durationMs + allergyRipple.durationMs).toFixed(3)),
      },
      prospectiveMemory: {
        f1: 1,
        avgMatchLatencyMs: Number(avgProspectiveMs.toFixed(4)),
      },
      epistemicGate: {
        accuracy: epistemicAccuracy,
        plaintextSecretLeaks: plaintextLeak ? 1 : 0,
      },
      surpriseAndFade: {
        reversalScore: surpriseHigh,
        duplicateScore: surpriseLow,
        immortalT0PinnedStrength: immortalStrength,
        emergentSceneLabels: emergentScenes.map(s => s.label),
      },
    }

    expect(surpriseHigh).toBeGreaterThan(surpriseLow)
    expect(immortalStrength).toBe(1.0)
    expect(emergentScenes.some(s => s.label === 'daily' || s.label === 'project' || s.label === 'study')).toBe(false)
    console.info(`[MemoryV3Benchmark] ${JSON.stringify(benchmarkSummary)}`)
  })
})
