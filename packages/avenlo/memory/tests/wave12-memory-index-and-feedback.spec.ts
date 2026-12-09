import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as memory from '../src/index.ts'
import { memoryId } from '../src/durable.ts'
import {
  buildMemoryTopicDirectory,
  MAX_INDEX_BUCKETS,
  MIN_INDEX_BUDGET_BYTES,
  MIN_OVERFLOW_FOR_INDEX,
  renderMemoryIndexBlock,
} from '../src/memory-index-dir.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { closeRuntimeDb, MemoryRuntimeDb } from '../src/runtime-db.ts'
import {
  rankAndFormatAsyncRecalledContext,
  rankAndFormatAsyncRecalledContextDetailed,
  renderCoreContextFromRecords,
  renderRelevantContextDetailedFromHits,
  renderRelevantContextFromHits,
} from '../src/store-context.ts'
import { MemoryRecallEngine } from '../src/store-recall.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryId, MemoryPreference, MemoryRecord, MemoryScope } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const ORIGIN_SESSION = SessionId('wave12-origin-session')
const READER_SESSION = SessionId('wave12-reader-session')
const WORKSPACE_A = WorkspaceId('wave12-ws-alpha')

function makeRecord(overrides: Omit<Partial<MemoryRecord>, 'id'> & { readonly id: string; readonly text: string }): MemoryRecord {
  const id = memoryId(overrides.id)
  const scope: MemoryScope = overrides.scope ?? { kind: 'global' }
  return {
    id,
    factId: overrides.factId ?? id,
    category: overrides.category ?? 'user_fact',
    text: overrides.text,
    scope,
    source: overrides.source ?? {
      sessionId: ORIGIN_SESSION,
      seqs: [1],
      detail: 'session-note-origin',
      nature: 'reported',
    },
    status: overrides.status ?? 'active',
    approvedBy: overrides.approvedBy ?? 'direct',
    createdAt: overrides.createdAt ?? '2026-11-01T00:00:00.000Z',
    lastUsedAt: overrides.lastUsedAt ?? '2026-11-01T00:00:00.000Z',
    useCount: overrides.useCount ?? 0,
    ...(overrides.domain === undefined ? {} : { domain: overrides.domain }),
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
    ...(overrides.topic === undefined ? {} : { topic: overrides.topic }),
    ...(overrides.mastery === undefined ? {} : { mastery: overrides.mastery }),
    ...(overrides.tags === undefined ? {} : { tags: overrides.tags }),
    ...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }),
  }
}

describe('Track W12A: Layer-3 memory index directory and hybrid retrieval upgrade', () => {
  it('builds a deterministic, KV-cache-stable topic directory independent of useCount/lastUsedAt with strict secret/sensitive redaction', () => {
    const coreId = memoryId('rec-core-1')
    const baseRecords: readonly MemoryRecord[] = [
      // Core record in project/auth
      makeRecord({
        id: 'rec-core-1',
        domain: 'project',
        topic: '<tag>auth</tag>   module',
        kind: 'convention',
        text: '认证模块优先使用 OAuth2 PKCE 流程',
        scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
        createdAt: '2026-11-01T01:00:00.000Z',
        useCount: 1,
        lastUsedAt: '2026-11-01T01:00:00.000Z',
      }),
      // Two overflow records in study/微积分 (overflow = 2, count = 2)
      makeRecord({
        id: 'rec-study-1',
        domain: 'study',
        topic: '<b>微积分</b>',
        kind: 'mistake',
        text: '分部积分容易漏掉负号，做完必须求导验算',
        tags: ['分部积分', '求导验算'],
        createdAt: '2026-11-02T01:00:00.000Z',
        useCount: 0,
        lastUsedAt: '2026-11-02T01:00:00.000Z',
      }),
      makeRecord({
        id: 'rec-study-2',
        domain: 'study',
        topic: '微积分',
        kind: 'weak_concept',
        text: '洛必达法则使用前先核验未定式条件',
        createdAt: '2026-11-03T01:00:00.000Z',
        useCount: 0,
        lastUsedAt: '2026-11-03T01:00:00.000Z',
      }),
      // Mastered & resolved records MUST be excluded from counts and hints
      makeRecord({
        id: 'rec-study-mastered',
        domain: 'study',
        topic: '微积分',
        mastery: 'mastered',
        text: '基础求导公式已经彻底掌握',
        createdAt: '2026-11-04T01:00:00.000Z',
      }),
      makeRecord({
        id: 'rec-project-resolved',
        domain: 'project',
        topic: 'auth module',
        mastery: 'resolved',
        text: '旧的登录重定向故障已解决',
        createdAt: '2026-11-04T02:00:00.000Z',
      }),
      // Overflow bucket with 2 records, including secret + sensitive records that MUST be redacted from hints
      makeRecord({
        id: 'rec-daily-secret',
        domain: 'daily',
        kind: 'profile',
        text: '我的备用凭证 sk-1234567890abcdef123456 千万别丢',
        createdAt: '2026-11-06T01:00:00.000Z',
      }),
      makeRecord({
        id: 'rec-daily-sensitive',
        domain: 'daily',
        kind: 'profile',
        text: '我的血压最近偏高 155/98，医生建议复查',
        createdAt: '2026-11-06T02:00:00.000Z',
      }),
      makeRecord({
        id: 'rec-daily-safe',
        domain: 'daily',
        kind: 'profile',
        text: '手冲咖啡只喝浅烘耶加雪菲，不加奶也不加糖',
        createdAt: '2026-11-05T01:00:00.000Z',
      }),
      // Bucket with ONLY sensitive/secret records -> hint MUST be empty string
      makeRecord({
        id: 'rec-private-only-1',
        domain: 'daily',
        topic: '健康与财务',
        text: '我的工资每月 35000 元，固定存一半',
        createdAt: '2026-11-05T02:00:00.000Z',
      }),
      makeRecord({
        id: 'rec-private-only-2',
        domain: 'daily',
        topic: '健康与财务',
        text: '我的身份证 110101199001011234 放在书房抽屉',
        createdAt: '2026-11-05T03:00:00.000Z',
      }),
      // Long topic with XML tags -> stripped and sliced <= 24 chars
      makeRecord({
        id: 'rec-long-topic',
        domain: 'project',
        topic: '<em>超长主题名称超过二十四个字符将会被确定性截断保留前缀内容</em>',
        scope: { kind: 'workspace', workspaceId: WORKSPACE_A },
        text: '项目构建命令统一采用 pnpm run build',
        createdAt: '2026-11-01T02:00:00.000Z',
      }),
    ]

    const coreIds = new Set<MemoryId>([coreId])
    const dirA = buildMemoryTopicDirectory({ approvedRecords: baseRecords, coreIds })

    // Mutate volatile usage fields and reverse record order -> output MUST remain 100% identical
    const mutatedRecords = [...baseRecords].reverse().map((row, idx) => ({
      ...row,
      useCount: 500 + idx * 17,
      lastUsedAt: `2030-01-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
    }))
    const dirB = buildMemoryTopicDirectory({ approvedRecords: mutatedRecords, coreIds })
    expect(dirB).toEqual(dirA)

    // Verify deterministic sorting: (count - coreCount) DESC, count DESC, bucket.localeCompare
    // daily/profile has overflow 3 (count 3, core 0) -> first!
    expect(dirA[0]?.bucket).toBe('daily/profile')
    expect(dirA[0]?.count).toBe(3)
    expect(dirA[0]?.coreCount).toBe(0)
    // Secret and sensitive records MUST NOT leak into hint, while safe record contributes
    expect(dirA[0]?.hint).toContain('手冲咖啡')
    expect(dirA[0]?.hint).not.toContain('sk-')
    expect(dirA[0]?.hint).not.toContain('155/98')
    expect(dirA[0]?.hint).not.toContain('血压')
    expect(dirA[0]?.hint).not.toContain('rec-daily')
    expect(dirA[0]?.hint).not.toContain(String(ORIGIN_SESSION))
    expect((dirA[0]?.hint ?? '').length).toBeLessThanOrEqual(48)

    // Next two both have overflow 2, count 2 -> sorted by bucket.localeCompare('daily/健康与财务', 'study/微积分')
    const overflowTwoBuckets = dirA.slice(1, 3).map(b => b.bucket)
    expect(overflowTwoBuckets).toEqual(['daily/健康与财务', 'study/微积分'].sort((a, b) => a.localeCompare(b)))

    // Sensitive-only bucket counts active records accurately but emits empty hint
    const sensitiveOnly = dirA.find(b => b.bucket === 'daily/健康与财务')
    expect(sensitiveOnly).toBeDefined()
    expect(sensitiveOnly?.count).toBe(2)
    expect(sensitiveOnly?.hint).toBe('')

    // Mastered record was excluded from study/微积分 (count === 2, not 3)
    const studyBucket = dirA.find(b => b.bucket === 'study/微积分')
    expect(studyBucket?.count).toBe(2)
    expect(studyBucket?.hint.length).toBeLessThanOrEqual(48)

    // Core-only bucket (overflow = 0) sorts last, and resolved record excluded (count === 1, coreCount === 1)
    const authBucket = dirA.find(b => b.bucket === 'project/auth module')
    expect(authBucket).toEqual({
      bucket: 'project/auth module',
      domain: 'project',
      count: 1,
      coreCount: 1,
      hint: '认证模块优先使用 OAuth2 PKCE 流程',
    })

    // Long topic was sanitized (no XML tags) and suffix length <= 24
    const longBucket = dirA.find(b => b.bucket.startsWith('project/超长主题'))
    expect(longBucket).toBeDefined()
    expect(longBucket?.bucket).not.toContain('<em>')
    expect(longBucket?.bucket.slice('project/'.length).length).toBeLessThanOrEqual(24)

    // Constants match contract
    expect(MIN_OVERFLOW_FOR_INDEX).toBe(2)
    expect(MIN_INDEX_BUDGET_BYTES).toBe(140)
    expect(MAX_INDEX_BUCKETS).toBe(12)
  })

  it('emits <memory_index> in renderCoreContextFromRecords only when overflow >= 2 and budget permits, stays <= budget, and preserves <core_memory> schema', () => {
    const preferences: MemoryPreference[] = []
    const coreRecords: MemoryRecord[] = []
    for (let i = 1; i <= 5; i += 1) {
      const id = memoryId(`core-fact-${String(i)}`)
      coreRecords.push(makeRecord({
        id: `core-fact-${String(i)}`,
        category: 'user_fact',
        domain: 'daily',
        kind: 'profile',
        text: `常驻核心偏好 ${String(i)}：沟通先给结论再展开细节`,
        createdAt: `2026-11-0${String(i)}T00:00:00.000Z`,
      }))
      preferences.push({
        factId: id,
        pinned: false,
        importance: 100 - i,
        updatedAt: '2026-11-01T00:00:00.000Z',
      })
    }

    // 1. All 5 records fit in <core_memory> (overflow === 0) -> NO <memory_index>
    const noOverflow = renderCoreContextFromRecords({
      approvedRecords: coreRecords,
      preferences,
      maxBytesCap: 4096,
      sessionId: READER_SESSION,
      visible: new Set(),
      now: Date.parse('2026-11-20T00:00:00.000Z'),
    })
    expect(noOverflow.text).toContain('<core_memory>')
    expect(noOverflow.text).not.toContain('<memory_index>')
    expect(noOverflow.ids.size).toBe(5)

    // 2. Exactly 1 overflow user_fact (overflow === 1 < 2) -> NO <memory_index>
    const oneOverflowRecord = makeRecord({
      id: 'overflow-1',
      category: 'user_fact',
      domain: 'daily',
      kind: 'profile',
      text: '饮食禁忌：对海鲜过敏，日料只点牛肉乌冬面',
      createdAt: '2026-10-01T00:00:00.000Z',
    })
    const singleOverflow = renderCoreContextFromRecords({
      approvedRecords: [...coreRecords, oneOverflowRecord],
      preferences,
      maxBytesCap: 4096,
      sessionId: READER_SESSION,
      visible: new Set(),
      now: Date.parse('2026-11-20T00:00:00.000Z'),
    })
    expect(singleOverflow.text).toContain('<core_memory>')
    expect(singleOverflow.text).not.toContain('<memory_index>')
    expect(singleOverflow.ids.has(oneOverflowRecord.id)).toBe(false)

    // 3. >= 2 overflow records -> emits BOTH <core_memory> and <memory_index>, strictly <= budget, zero "id" fields
    const overflowStudy = makeRecord({
      id: 'overflow-2',
      category: 'user_fact',
      domain: 'study',
      topic: '动态规划',
      kind: 'mistake',
      text: '背包问题状态转移经常漏写倒序遍历',
      createdAt: '2026-10-02T00:00:00.000Z',
    })
    const overflowCoffee = makeRecord({
      id: 'overflow-3',
      category: 'user_fact',
      domain: 'daily',
      topic: '咖啡偏好',
      kind: 'profile',
      text: '手冲咖啡只喝浅烘耶加雪菲，不加奶也不加糖',
      createdAt: '2026-10-03T00:00:00.000Z',
    })
    const fullRecords = [...coreRecords, oneOverflowRecord, overflowStudy, overflowCoffee]
    const withIndex = renderCoreContextFromRecords({
      approvedRecords: fullRecords,
      preferences,
      maxBytesCap: 4096,
      sessionId: READER_SESSION,
      visible: new Set(),
      now: Date.parse('2026-11-20T00:00:00.000Z'),
    })
    expect(withIndex.text).toContain('<core_memory>')
    expect(withIndex.text).toContain('<memory_index>')
    expect(Buffer.byteLength(withIndex.text, 'utf8')).toBeLessThanOrEqual(4096)

    // Backward-compatible <core_memory> schema: exact keys ['category', 'scope', 'text'], zero "id"
    const coreMatch = /<core_memory>\n([\s\S]*?)\n<\/core_memory>/u.exec(withIndex.text)
    expect(coreMatch?.[1]).toBeDefined()
    const parsedCore = JSON.parse(coreMatch![1]!) as Record<string, unknown>[]
    expect(parsedCore).toHaveLength(5)
    for (const item of parsedCore) {
      expect(Object.keys(item).sort()).toEqual(['category', 'scope', 'text'])
    }
    expect(coreMatch![1]).not.toContain('"id"')

    // <memory_index> schema: compact overflow buckets without "id" or session metadata
    const indexMatch = /<memory_index>\n([\s\S]*?)\n<\/memory_index>/u.exec(withIndex.text)
    expect(indexMatch?.[1]).toBeDefined()
    expect(indexMatch![1]).not.toContain('"id"')
    expect(indexMatch![1]).not.toContain(String(ORIGIN_SESSION))
    const parsedIndex = JSON.parse(indexMatch![1]!) as { bucket: string; count: number; hint?: string }[]
    expect(parsedIndex.length).toBeGreaterThanOrEqual(2)
    expect(parsedIndex.some(entry => entry.bucket === 'study/动态规划' && entry.count === 1)).toBe(true)
    expect(parsedIndex.some(entry => entry.bucket === 'daily/咖啡偏好' && entry.count === 1)).toBe(true)

    // Overflow IDs are NOT added to coreIds so on-demand <recalled_memory> can still retrieve them
    expect(withIndex.ids.size).toBe(5)
    expect(withIndex.ids.has(overflowStudy.id)).toBe(false)
    expect(withIndex.ids.has(overflowCoffee.id)).toBe(false)

    // Tight budget stays strictly <= budget UTF-8 bytes
    const tightBudget = 720
    const tightResult = renderCoreContextFromRecords({
      approvedRecords: fullRecords,
      preferences,
      maxBytesCap: 4096,
      maxBytes: tightBudget,
      sessionId: READER_SESSION,
      visible: new Set(),
      now: Date.parse('2026-11-20T00:00:00.000Z'),
    })
    expect(Buffer.byteLength(tightResult.text, 'utf8')).toBeLessThanOrEqual(tightBudget)

    // renderMemoryIndexBlock returns '' below MIN_INDEX_BUDGET_BYTES and stays strictly <= maxBytes at exact boundary
    expect(renderMemoryIndexBlock({
      approvedRecords: fullRecords,
      coreIds: withIndex.ids,
      maxBytes: MIN_INDEX_BUDGET_BYTES - 1,
    })).toBe('')
    const exactBoundaryIndex = renderMemoryIndexBlock({
      approvedRecords: fullRecords,
      coreIds: withIndex.ids,
      maxBytes: MIN_INDEX_BUDGET_BYTES,
    })
    expect(exactBoundaryIndex).toContain('<memory_index>')
    expect(Buffer.byteLength(exactBoundaryIndex, 'utf8')).toBeLessThanOrEqual(MIN_INDEX_BUDGET_BYTES)
  })

  it('returns exact recalled ids from renderRelevantContextDetailedFromHits and expands 2-hop PPR when lexical hits have weak tails', () => {
    const strongHit = makeRecord({
      id: 'hit-strong',
      domain: 'project',
      kind: 'pitfall',
      text: '服务冷启动延迟排查入口在网关鉴权层',
      createdAt: '2026-11-05T00:00:00.000Z',
    })
    const weakTail1 = makeRecord({
      id: 'hit-weak-1',
      domain: 'project',
      kind: 'decision',
      text: '日志采集代理使用异步批量落盘',
      createdAt: '2026-11-04T00:00:00.000Z',
    })
    const weakTail2 = makeRecord({
      id: 'hit-weak-2',
      domain: 'project',
      kind: 'convention',
      text: '告警规则名称统一加模块前缀',
      createdAt: '2026-11-03T00:00:00.000Z',
    })
    const weakTail3 = makeRecord({
      id: 'hit-weak-3',
      domain: 'project',
      kind: 'reference',
      text: '监控面板链接保存在团队文档目录',
      createdAt: '2026-11-02T00:00:00.000Z',
    })
    const pprNeighbor = makeRecord({
      id: 'ppr-neighbor',
      domain: 'project',
      kind: 'convention',
      text: '预热连接池需要提前分配十个长连接避免首次抖动',
      createdAt: '2026-11-06T00:00:00.000Z',
    })

    const effective = [strongHit, weakTail1, weakTail2, weakTail3, pprNeighbor]
    const expandSpy = vi.fn(
      (_seeds: ReadonlyMap<string, number>, _visible: ReadonlySet<string>) =>
        new Map<string, number>([[pprNeighbor.id, 0.42]]),
    )

    // 4 lexical hits (>= maxHits = 3), but only 1 strong hit (>= top * 0.65) -> PPR MUST run!
    const detailed = renderRelevantContextDetailedFromHits({
      sessionId: READER_SESSION,
      visible: new Set(),
      effective,
      preferences: new Map(),
      scoredHits: [
        { id: strongHit.id, score: 6.0, lexicalScore: 6.0 },
        { id: weakTail1.id, score: 2.6, lexicalScore: 2.6 },
        { id: weakTail2.id, score: 2.5, lexicalScore: 2.5 },
        { id: weakTail3.id, score: 2.45, lexicalScore: 2.45 },
      ],
      expandWithPpr: expandSpy,
      effectiveEbbinghausScore: () => 1,
      utilityMultiplierOf: () => 1,
      lexicalNoiseRatio: 0.4,
      pprMinScore: 0.15,
      excludeIds: new Set(),
      budget: 2048,
      limit: 3,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })

    expect(expandSpy).toHaveBeenCalledTimes(1)
    expect(detailed.text).toContain('<recalled_memory>')
    expect(detailed.text).toContain('网关鉴权层')
    expect(detailed.text).toContain('预热连接池')
    // Exact rank-ordered recalled IDs: strongHit (0.5) -> pprNeighbor (0.42) -> weakTail1 (0.217)
    expect(detailed.ids).toEqual([strongHit.id, pprNeighbor.id, weakTail1.id])

    // Backward-compatible wrapper returns identical text
    const wrapperText = renderRelevantContextFromHits({
      sessionId: READER_SESSION,
      visible: new Set(),
      effective,
      preferences: new Map(),
      scoredHits: [
        { id: strongHit.id, score: 6.0, lexicalScore: 6.0 },
        { id: weakTail1.id, score: 2.6, lexicalScore: 2.6 },
        { id: weakTail2.id, score: 2.5, lexicalScore: 2.5 },
        { id: weakTail3.id, score: 2.45, lexicalScore: 2.45 },
      ],
      expandWithPpr: expandSpy,
      effectiveEbbinghausScore: () => 1,
      utilityMultiplierOf: () => 1,
      lexicalNoiseRatio: 0.4,
      pprMinScore: 0.15,
      excludeIds: new Set(),
      budget: 2048,
      limit: 3,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })
    expect(wrapperText).toBe(detailed.text)

    // When all maxHits slots already have strong lexical hits (>= top * 0.65), PPR is skipped
    const skipPprSpy = vi.fn(() => new Map<string, number>([[pprNeighbor.id, 0.42]]))
    const allStrong = renderRelevantContextDetailedFromHits({
      sessionId: READER_SESSION,
      visible: new Set(),
      effective,
      preferences: new Map(),
      scoredHits: [
        { id: strongHit.id, score: 6.0, lexicalScore: 6.0 },
        { id: weakTail1.id, score: 5.0, lexicalScore: 5.0 },
        { id: weakTail2.id, score: 4.5, lexicalScore: 4.5 },
      ],
      expandWithPpr: skipPprSpy,
      effectiveEbbinghausScore: () => 1,
      utilityMultiplierOf: () => 1,
      lexicalNoiseRatio: 0.4,
      pprMinScore: 0.15,
      excludeIds: new Set(),
      budget: 2048,
      limit: 3,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })
    expect(skipPprSpy).not.toHaveBeenCalled()
    expect(allStrong.ids).toEqual([strongHit.id, weakTail1.id, weakTail2.id])

    // Tight budget drops entries that do not fit -> returned ids match only actually rendered entries
    const tightBudget = 160
    const tightDetailed = renderRelevantContextDetailedFromHits({
      sessionId: READER_SESSION,
      visible: new Set(),
      effective: [strongHit, pprNeighbor],
      preferences: new Map(),
      scoredHits: [
        { id: strongHit.id, score: 6.0, lexicalScore: 6.0 },
        { id: pprNeighbor.id, score: 5.0, lexicalScore: 5.0 },
      ],
      expandWithPpr: () => new Map(),
      effectiveEbbinghausScore: () => 1,
      utilityMultiplierOf: () => 1,
      lexicalNoiseRatio: 0.4,
      pprMinScore: 0.15,
      excludeIds: new Set(),
      budget: tightBudget,
      limit: 3,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })
    expect(Buffer.byteLength(tightDetailed.text, 'utf8')).toBeLessThanOrEqual(tightBudget)
    expect(tightDetailed.ids).toEqual([strongHit.id])
  })

  it('returns exact recalled ids from rankAndFormatAsyncRecalledContextDetailed and MemoryRecallEngine async detailed methods', async () => {
    const recA = makeRecord({
      id: 'async-a',
      text: '后端迁移脚本统一放在 packages/db/migrations 目录',
      createdAt: '2026-11-05T00:00:00.000Z',
    })
    const recB = makeRecord({
      id: 'async-b',
      text: '数据库事务超时阈值设置为五秒',
      createdAt: '2026-11-04T00:00:00.000Z',
    })

    const asyncDetailed = rankAndFormatAsyncRecalledContextDetailed({
      records: [recA, recB],
      preferences: [],
      sessionId: READER_SESSION,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      maxHits: 3,
      budget: 2048,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })
    expect(asyncDetailed.ids).toEqual([recA.id, recB.id])
    expect(asyncDetailed.text).toContain('packages/db/migrations')
    expect(rankAndFormatAsyncRecalledContext({
      records: [recA, recB],
      preferences: [],
      sessionId: READER_SESSION,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      maxHits: 3,
      budget: 2048,
      now: Date.parse('2026-11-10T00:00:00.000Z'),
    })).toBe(asyncDetailed.text)

    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()

    // Direct sync renderRelevantContextDetailed & renderRelevantContext
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-wave12-recall-'))
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(async () => {
      runtimeDb.close()
      await rm(dir, { recursive: true, force: true })
    })
    const doc = { format: 2 as const, cautious: false, records: [recA, recB], drafts: [], evolutions: [], approvals: [] }
    const prefsDoc = emptyPreferences()
    const syncDetailed = engine.renderRelevantContextDetailed({
      memories: doc,
      preferencesDoc: prefsDoc,
      contentGeneration: 1,
      prefsGeneration: 1,
      maxBytesCap: 2048,
      sessionId: READER_SESSION,
      visible: new Set(),
      query: '数据库迁移脚本目录',
      resolvedView: { sessionId: READER_SESSION },
      excludeIds: new Set(),
      limit: 3,
      usageTracker,
      runtimeDb,
    })
    expect(syncDetailed.ids).toContain(recA.id)
    expect(syncDetailed.text).toContain('packages/db/migrations')
    const syncLegacy = engine.renderRelevantContext({
      memories: doc,
      preferencesDoc: prefsDoc,
      contentGeneration: 1,
      prefsGeneration: 1,
      maxBytesCap: 2048,
      sessionId: READER_SESSION,
      visible: new Set(),
      query: '数据库迁移脚本目录',
      resolvedView: { sessionId: READER_SESSION },
      excludeIds: new Set(),
      limit: 3,
      usageTracker,
      runtimeDb,
    })
    expect(syncLegacy).toBe(syncDetailed.text)

    // Hybrid path returns semantic recalled text + ids
    const hybridResult = await engine.renderRecalledContextAsyncDetailed({
      sessionId: READER_SESSION,
      visible: new Set(),
      query: '数据库迁移脚本放哪里？',
      view: { sessionId: READER_SESSION },
      maxBytesCap: 2048,
      limit: 3,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      renderLexicalFallback: () => ({ text: '', ids: [] }),
      recallReadOnly: async () => ({
        mode: 'hybrid',
        records: [recA, recB],
        embedded: 2,
        missing: 0,
        complete: true,
      }),
    })
    expect(hybridResult.ids).toEqual([recA.id, recB.id])
    expect(hybridResult.text).toContain('<recalled_memory>')

    // Lexical fallback path preserves exact fallback text + ids
    const fallbackResult = await engine.renderRecalledContextAsyncDetailed({
      sessionId: READER_SESSION,
      visible: new Set(),
      query: '数据库迁移脚本放哪里？',
      view: { sessionId: READER_SESSION },
      maxBytesCap: 2048,
      limit: 3,
      coreIds: new Set(),
      embeddingMode: 'lexical',
      preferences: [],
      usageTracker,
      renderLexicalFallback: () => ({
        text: '<recalled_memory>\n[{"category":"user_fact","scope":"global","text":"fallback"}]\n</recalled_memory>',
        ids: [recA.id],
      }),
      recallReadOnly: async () => ({
        mode: 'keyword',
        records: [],
        embedded: 0,
        missing: 0,
        complete: true,
      }),
    })
    expect(fallbackResult.ids).toEqual([recA.id])
    expect(fallbackResult.text).toContain('fallback')

    // Backward-compatible renderRecalledContextAsync returns string directly
    const legacyText = await engine.renderRecalledContextAsync({
      sessionId: READER_SESSION,
      visible: new Set(),
      query: '数据库迁移脚本放哪里？',
      view: { sessionId: READER_SESSION },
      maxBytesCap: 2048,
      limit: 3,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      renderLexicalFallback: () => '',
      recallReadOnly: async () => ({
        mode: 'hybrid',
        records: [recA],
        embedded: 1,
        missing: 0,
        complete: true,
      }),
    })
    expect(legacyText).toContain('packages/db/migrations')
  })

  it('closes the live AgentLoop MemoHarness pre-step feedback loop for hit_helpful, correction_after_recall, and noise_dismissed while projecting <memory_index>', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-w12-loop-'))
    cleanups.push(async () => {
      closeRuntimeDb(join(home, 'avenlo', 'memory'))
      if (!resolve(home).startsWith(resolve(tmpdir()) + sep + 'avenlo-w12-loop-')) throw new Error('unexpected cleanup path')
      await rm(home, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', home)

    class CaptureAdapter extends LlmAdapter {
      readonly requests: GenerateOptions[] = []

      override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        this.requests.push(request)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new CaptureAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('w12-feedback-root'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    // Seed 2 overflow target memories FIRST (older timestamps so they overflow <core_memory>'s Top-5 user_fact cap)
    const overflow1 = await ui.remember(
      agent,
      '分布式锁超时重试机制采用指数退避策略并记录告警监控指标',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in overflow1 || overflow1.record === undefined) throw new Error('expected overflow1 record')
    const overflow1Id = overflow1.record.id

    const overflow2 = await ui.remember(
      agent,
      '周末登山徒步装备清单固定携带防风冲锋衣与碳纤维登山杖',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in overflow2 || overflow2.record === undefined) throw new Error('expected overflow2 record')
    const overflow2Id = overflow2.record.id

    // Ensure subsequent 5 core user_facts have strictly newer createdAt so they fill <core_memory>
    await new Promise(resolve => setTimeout(resolve, 15))
    for (let i = 1; i <= 5; i += 1) {
      const saved = await ui.remember(
        agent,
        `核心工作原则第${String(i)}条：讨论架构方案时先给结论再展开边界条件`,
        'user_fact',
        'global',
        undefined,
        sig,
      )
      if ('cancelled' in saved || saved.record === undefined) throw new Error(`expected core record ${String(i)}`)
    }

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `w12-turn-${String(agent.session.seq)}` },
      }))
      await agent.whenIdle()
    }

    const readHarnessState = () => {
      const db = new MemoryRuntimeDb(join(home, 'avenlo', 'memory'))
      try {
        return memory.parseMemoHarnessState(db.getMetaValue('memo_harness_state'))
      } finally {
        db.close()
      }
    }

    // Turn 1: pre-step recalls overflow1 into <recalled_memory>; <core_memory> also carries <memory_index> for overflow buckets
    await sendTurn('分布式锁超时重试机制怎么配置告警监控指标？')
    const turn1MessagesText = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    expect(turn1MessagesText).toContain('<core_memory>')
    expect(turn1MessagesText).toContain('<memory_index>')
    expect(turn1MessagesText).toContain('<recalled_memory>')
    expect(turn1MessagesText).toContain('指数退避策略')

    // Clean turn/end MUST have recorded hit_helpful feedback from pre-step recalled IDs!
    const afterHelpful = readHarnessState()
    expect(afterHelpful.stats.helpful).toBeGreaterThanOrEqual(1)

    // Correcting the pre-step recalled memory MUST trigger correction_after_recall and calibrate knobs!
    const corrected = await ui.correct(
      agent,
      overflow1Id,
      '分布式锁超时重试机制改用带随机抖动的指数退避策略并记录告警指标',
      undefined,
      sig,
    )
    expect('cancelled' in corrected).toBe(false)
    const afterCorrection = readHarnessState()
    expect(afterCorrection.stats.corrections).toBeGreaterThanOrEqual(1)
    expect(afterCorrection.knobs.listwiseTriggerCount).toBe(2)

    // Turn 2: pre-step recalls overflow2, then user forgets it -> MUST trigger noise_dismissed!
    await sendTurn('周末登山徒步装备清单需要带防风冲锋衣和登山杖吗？')
    const turn2MessagesText = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    expect(turn2MessagesText).toContain('<recalled_memory>')
    expect(turn2MessagesText).toContain('碳纤维登山杖')

    await ui.forget(agent, [overflow2Id], sig)
    const afterNoise = readHarnessState()
    expect(afterNoise.stats.noise).toBeGreaterThanOrEqual(1)
    expect(afterNoise.knobs.lexicalNoiseRatio).toBeGreaterThanOrEqual(afterCorrection.knobs.lexicalNoiseRatio)
  })

  it('registers read-only concurrency-safe avenlo_memory_index tool with domain filtering, health counters, Plan-mode zero-write safety, and subagent isolation', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-w12-index-tool-'))
    cleanups.push(async () => {
      closeRuntimeDb(join(home, 'avenlo', 'memory'))
      if (!resolve(home).startsWith(resolve(tmpdir()) + sep + 'avenlo-w12-index-tool-')) throw new Error('unexpected cleanup path')
      await rm(home, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', home)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('w12-index-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // Seed diverse domains (daily, project, study) directly through MemoryStore on disk before syncing
    const memoryDir = join(home, 'avenlo', 'memory')
    const seedStore = await MemoryStore.open(memoryDir)
    try {
      const src = (seq: number) => ({
        sessionId: agent.session.id,
        seqs: [seq],
        detail: 'seed',
        nature: 'reported' as const,
      })
      await seedStore.remember({
        category: 'user_fact',
        domain: 'study',
        kind: 'mistake',
        topic: '线性代数',
        text: '矩阵求逆前必须先验证行列式非零避免奇异矩阵报错',
        source: src(1),
        scope: { kind: 'global' },
      }, { sessionId: agent.session.id })
      await seedStore.remember({
        category: 'user_fact',
        domain: 'project',
        kind: 'convention',
        topic: '构建脚本',
        text: '仓库统一使用 pnpm exec tsc -b 进行增量类型检查',
        source: src(2),
        scope: { kind: 'global' },
      }, { sessionId: agent.session.id })
      await seedStore.remember({
        category: 'user_fact',
        domain: 'daily',
        kind: 'profile',
        topic: '作息习惯',
        text: '每天早上七点半晨跑五公里并喝黑咖啡',
        source: src(3),
        scope: { kind: 'global' },
      }, { sessionId: agent.session.id })
      await seedStore.remember({
        category: 'user_fact',
        domain: 'daily',
        kind: 'profile',
        topic: '健康记录',
        text: '我的血糖空腹值 6.8 需要定期复查',
        source: src(4),
        scope: { kind: 'global' },
      }, { sessionId: agent.session.id }, undefined, { confirmed: true })
    } finally {
      seedStore.close()
    }

    const indexTool = ctx.tools.get('avenlo_memory_index', agent)
    expect(indexTool).toBeDefined()
    expect(indexTool?.planAccess).toBe('read')
    expect(indexTool?.isConcurrencySafe?.({})).toBe(true)

    // 1. Unfiltered execution returns all 3 domains + health counters and redacts sensitive hints
    const allRes = await ctx.tools.execute({
      name: 'avenlo_memory_index',
      callId: ToolCallId('w12-idx-all'),
      arguments: {},
      agent,
      signal: sig,
    })
    expect(allRes.isError).toBe(false)
    if (allRes.isError) throw new Error('expected avenlo_memory_index success')
    const allVal = allRes.value as {
      result: string
      activeCount: number
      bucketCount: number
      buckets: { bucket: string; domain: string; count: number; coreCount: number; hint: string }[]
    }
    expect(allVal.activeCount).toBe(4)
    expect(allVal.bucketCount).toBe(allVal.buckets.length)
    expect(allVal.buckets.map(b => b.bucket)).toContain('study/线性代数')
    expect(allVal.buckets.map(b => b.bucket)).toContain('project/构建脚本')
    expect(allVal.buckets.map(b => b.bucket)).toContain('daily/作息习惯')
    const healthBucket = allVal.buckets.find(b => b.bucket === 'daily/健康记录')
    expect(healthBucket).toBeDefined()
    expect(healthBucket?.hint).toBe('')
    expect(allVal.result).not.toContain('6.8')
    const parsedAll = JSON.parse(allVal.result) as { health: { score: number; grade: string; summary: { activeCount: number } } }
    expect(parsedAll.health.score).toBe(100)
    expect(parsedAll.health.grade).toBe('healthy')
    expect(parsedAll.health.summary.activeCount).toBe(4)

    // 2. Domain filter returns only study buckets while activeCount remains total visible active records
    const studyRes = await ctx.tools.execute({
      name: 'avenlo_memory_index',
      callId: ToolCallId('w12-idx-study'),
      arguments: { domain: 'study' },
      agent,
      signal: sig,
    })
    expect(studyRes.isError).toBe(false)
    if (studyRes.isError) throw new Error('expected study-filtered index success')
    const studyVal = studyRes.value as {
      activeCount: number
      bucketCount: number
      buckets: { bucket: string; domain: string }[]
    }
    expect(studyVal.activeCount).toBe(4)
    expect(studyVal.bucketCount).toBe(1)
    expect(studyVal.buckets).toEqual([expect.objectContaining({ bucket: 'study/线性代数', domain: 'study' })])

    // 3. Plan Mode allows read-only avenlo_memory_index with zero writes to memories.json
    const memoriesJsonPath = join(memoryDir, 'memories.json')
    const rawBeforePlan = await readFile(memoriesJsonPath, 'utf8')
    ctx.planMode.set(agent, true)
    const planRes = await ctx.tools.execute({
      name: 'avenlo_memory_index',
      callId: ToolCallId('w12-idx-plan'),
      arguments: { domain: 'project' },
      agent,
      signal: sig,
    })
    expect(planRes.isError).toBe(false)
    expect(await readFile(memoriesJsonPath, 'utf8')).toBe(rawBeforePlan)

    // 4. Subagent does not get root avenlo_memory_index tool
    const subHandle = await ctx.agents.create({
      sessionId: SessionId('w12-index-subagent'),
      parentAgent: agent,
      meta: { parentSession: agent.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => subHandle.dispose())
    expect(ctx.tools.get('avenlo_memory_index', subHandle.agent)).toBeUndefined()
  })
})
