import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  MAX_DREAM_HYGIENE_DRAFTS_PER_RUN,
  hasEquivalentPendingMergeDraft,
  runDreamHygieneStaging,
  type DreamHygieneDraftSink,
} from '../src/dream-hygiene.ts'
import type {
  MemoryDraft,
  MemoryDuplicateCluster,
  MemoryHealthReport,
  MemoryId,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
} from '../src/types.ts'

const mid = (raw: string): MemoryId => brandString<MemoryId>(raw)

function makeRecord(overrides: Partial<MemoryRecord> & { readonly id: MemoryId; readonly text: string }): MemoryRecord {
  const { id, text, ...rest } = overrides
  return {
    id,
    factId: id,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: {
      kind: 'owner-ui',
      operationId: 'op-seed',
      detail: 'seed record',
      nature: 'reported',
    },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-01T00:00:00.000Z',
    useCount: 1,
    status: 'active',
    approvedBy: 'owner',
    ...rest,
  }
}

function makeDraft(overrides: Partial<MemoryDraft> & { readonly id: MemoryId }): MemoryDraft {
  const { id, ...rest } = overrides
  return {
    id,
    category: 'user_fact',
    text: '待审合并草稿',
    scope: { kind: 'global' },
    source: {
      kind: 'owner-ui',
      operationId: 'op-draft',
      detail: 'Auto-Dream 记忆冗余合并建议',
      nature: 'reported',
    },
    createdAt: '2026-12-02T00:00:00.000Z',
    draftReason: 'dream-hygiene',
    ...rest,
  }
}

function makeCluster(params: {
  readonly key: string
  readonly memberIds: readonly MemoryId[]
  readonly suggestedMergedText: string
  readonly canonicalId?: MemoryId
  readonly reason?: MemoryDuplicateCluster['reason']
}): MemoryDuplicateCluster {
  const canonicalId = params.canonicalId ?? params.memberIds[0] ?? mid('fallback')
  return {
    key: params.key,
    canonicalId,
    memberIds: params.memberIds,
    previews: params.memberIds.map(id => ({ id, text: `preview:${id}` })),
    similarity: 0.94,
    reason: params.reason ?? 'near-duplicate',
    suggestedMergedText: params.suggestedMergedText,
  }
}

function makeReport(duplicates: readonly MemoryDuplicateCluster[]): MemoryHealthReport {
  return {
    generatedAt: '2026-12-07T00:00:00.000Z',
    score: 82,
    grade: 'attention',
    summary: {
      activeCount: 12,
      coreCoveredCount: 10,
      indexedOverflowCount: 2,
      topicBucketCount: 3,
      duplicateClusterCount: duplicates.length,
      contradictionCount: 0,
      attentionCount: 0,
      rotCandidateCount: 0,
    },
    duplicates,
    contradictions: [],
    needsAttention: [],
    rotCandidates: [],
    topicBuckets: [],
  }
}

function createMemorySink(options: {
  readonly records: readonly MemoryRecord[]
  readonly duplicates: readonly MemoryDuplicateCluster[]
  readonly initialPending?: readonly MemoryDraft[]
  readonly onStage?: (proposal: MemoryProposal, signal: AbortSignal, index: number) => Promise<MemoryDraft> | MemoryDraft
}): {
  readonly sink: DreamHygieneDraftSink
  readonly pending: MemoryDraft[]
  readonly stagedProposals: MemoryProposal[]
} {
  const recordMap = new Map<MemoryId, MemoryRecord>(options.records.map(record => [record.id, record]))
  const pending: MemoryDraft[] = [...(options.initialPending ?? [])]
  const stagedProposals: MemoryProposal[] = []
  const report = makeReport(options.duplicates)

  const sink: DreamHygieneDraftSink = {
    inspectHealth: () => report,
    listPendingDrafts: () => [...pending],
    getRecord: id => recordMap.get(id),
    stageMergeDraft: async (proposal, signal) => {
      signal.throwIfAborted()
      const index = stagedProposals.length
      stagedProposals.push(proposal)
      const draft = options.onStage !== undefined
        ? await options.onStage(proposal, signal, index)
        : {
          ...proposal,
          id: mid(`draft-${String(index + 1)}`),
          createdAt: '2026-12-07T00:00:00.000Z',
          draftReason: 'dream-hygiene' as const,
        }
      pending.push(draft)
      return draft
    },
  }

  return { sink, pending, stagedProposals }
}

describe('hasEquivalentPendingMergeDraft', () => {
  it('returns false when pending drafts or memberIds are empty', () => {
    expect(hasEquivalentPendingMergeDraft([], [mid('a'), mid('b')])).toBe(false)
    expect(hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d1'), merge: [] })], [])).toBe(false)
  })

  it('detects exact set equality regardless of order and >= 2 member overlaps', () => {
    const a = mid('m-a')
    const b = mid('m-b')
    const c = mid('m-c')
    const d = mid('m-d')

    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d1'), merge: [b, a] })], [a, b]),
    ).toBe(true)

    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d2'), merge: [b, c, d] })], [a, b, c]),
    ).toBe(true)

    // 仅重叠 1 项且非完整集合等价，不应误判为等价草稿（包括草稿含重复 ID 的防御情况）。
    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d3'), merge: [a, d] })], [a, b]),
    ).toBe(false)
    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d4'), merge: [a, a] })], [a, b]),
    ).toBe(false)
  })

  it('detects pending replaces targeting any cluster member', () => {
    const a = mid('m-a')
    const b = mid('m-b')
    const c = mid('m-c')

    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d1'), replaces: b })], [a, b]),
    ).toBe(true)
    expect(
      hasEquivalentPendingMergeDraft([makeDraft({ id: mid('d2'), replaces: c })], [a, b]),
    ).toBe(false)
  })
})

describe('runDreamHygieneStaging', () => {
  it('stages merge drafts with canonical metadata and caps at default and clamped maxDrafts', async () => {
    const records: MemoryRecord[] = []
    const clusters: MemoryDuplicateCluster[] = []
    for (let i = 1; i <= 6; i += 1) {
      const firstId = mid(`r-${String(i)}-1`)
      const secondId = mid(`r-${String(i)}-2`)
      records.push(
        makeRecord({
          id: firstId,
          text: `习惯 ${String(i)} 版本一`,
          domain: 'project',
          kind: 'convention',
          topic: `topic-${String(i)}`,
        }),
        makeRecord({
          id: secondId,
          text: `习惯 ${String(i)} 版本二`,
          domain: 'daily',
        }),
      )
      clusters.push(
        makeCluster({
          key: `cluster-${String(i)}`,
          canonicalId: firstId,
          memberIds: [firstId, secondId],
          suggestedMergedText: `合并后的项目约定 ${String(i)}`,
        }),
      )
    }

    // 默认上限为 MAX_DREAM_HYGIENE_DRAFTS_PER_RUN (3)
    const defaultRun = createMemorySink({ records, duplicates: clusters })
    const defaultResult = await runDreamHygieneStaging({
      sink: defaultRun.sink,
      signal: new AbortController().signal,
    })
    expect(MAX_DREAM_HYGIENE_DRAFTS_PER_RUN).toBe(3)
    expect(defaultResult.stagedDrafts).toHaveLength(3)
    expect(defaultResult.skippedExisting).toBe(0)
    expect(defaultResult.stagedDrafts[0]).toEqual({
      id: mid('draft-1'),
      text: '合并后的项目约定 1',
      mergeIds: [mid('r-1-1'), mid('r-1-2')],
    })
    expect(defaultRun.stagedProposals[0]).toMatchObject({
      category: 'user_fact',
      text: '合并后的项目约定 1',
      scope: { kind: 'global' },
      merge: [mid('r-1-1'), mid('r-1-2')],
      trustTier: 'T2_CONSOLIDATED',
      domain: 'project',
      kind: 'convention',
      topic: 'topic-1',
    })

    // 自定义上限钳制：0 -> 1；99 -> 5；NaN -> 3
    const minRun = createMemorySink({ records, duplicates: clusters })
    const minResult = await runDreamHygieneStaging({
      sink: minRun.sink,
      signal: new AbortController().signal,
      maxDrafts: 0,
    })
    expect(minResult.stagedDrafts).toHaveLength(1)

    const maxRun = createMemorySink({ records, duplicates: clusters })
    const maxResult = await runDreamHygieneStaging({
      sink: maxRun.sink,
      signal: new AbortController().signal,
      maxDrafts: 99,
    })
    expect(maxResult.stagedDrafts).toHaveLength(5)

    const nanRun = createMemorySink({ records, duplicates: clusters })
    const nanResult = await runDreamHygieneStaging({
      sink: nanRun.sink,
      signal: new AbortController().signal,
      maxDrafts: Number.NaN,
    })
    expect(nanResult.stagedDrafts).toHaveLength(3)
  })

  it('maintains 100% idempotency across repeated runs and intra-run overlapping clusters', async () => {
    const a = mid('m-a')
    const b = mid('m-b')
    const c = mid('m-c')
    const d = mid('m-d')
    const e = mid('m-e')

    const records = [
      makeRecord({ id: a, text: '我喜欢绿茶' }),
      makeRecord({ id: b, text: '用户平时爱喝绿茶' }),
      makeRecord({ id: c, text: '用户偏爱绿茶' }),
      makeRecord({ id: d, text: '默认使用 pnpm' }),
      makeRecord({ id: e, text: '项目包管理器用 pnpm' }),
    ]

    // 第 2 个聚类与第 1 个聚类重叠 [a, b]（>=2），同轮应幂等跳过；第 3 个聚类已有 replaces 草稿也应跳过。
    const duplicates = [
      makeCluster({ key: 'c1', memberIds: [a, b], suggestedMergedText: '我喜欢喝绿茶' }),
      makeCluster({ key: 'c2', memberIds: [a, b, c], suggestedMergedText: '我一直喜欢喝绿茶' }),
      makeCluster({ key: 'c3', memberIds: [d, e], suggestedMergedText: '项目统一使用 pnpm' }),
    ]

    const { sink } = createMemorySink({
      records,
      duplicates,
      initialPending: [makeDraft({ id: mid('existing-replace'), replaces: e })],
    })

    const first = await runDreamHygieneStaging({
      sink,
      signal: new AbortController().signal,
    })
    expect(first.stagedDrafts).toHaveLength(1)
    expect(first.stagedDrafts[0]?.mergeIds).toEqual([a, b])
    expect(first.skippedExisting).toBe(2)

    // 再次执行同一份健康报告：所有 3 个聚类全部幂等跳过，零新增重复草稿。
    const second = await runDreamHygieneStaging({
      sink,
      signal: new AbortController().signal,
    })
    expect(second.stagedDrafts).toHaveLength(0)
    expect(second.skippedExisting).toBe(3)
  })

  it('rejects cross-scope, cross-category, inactive, oversized, and secret-bearing clusters safely', async () => {
    const ws1: MemoryScope = { kind: 'workspace', workspaceId: WorkspaceId('ws-1') }
    const ws2: MemoryScope = { kind: 'workspace', workspaceId: WorkspaceId('ws-2') }
    const sess1: MemoryScope = { kind: 'session', sessionId: SessionId('sess-1') }
    const sess2: MemoryScope = { kind: 'session', sessionId: SessionId('sess-2') }

    const g1 = mid('g1')
    const w1a = mid('w1a')
    const w2a = mid('w2a')
    const s1a = mid('s1a')
    const s2a = mid('s2a')
    const catUser = mid('cat-user')
    const catShared = mid('cat-shared')
    const inactive = mid('inactive')
    const safe1 = mid('safe-1')
    const safe2 = mid('safe-2')
    const secret1 = mid('secret-1')
    const secret2 = mid('secret-2')
    const big1 = mid('big-1')
    const big2 = mid('big-2')

    const records = [
      makeRecord({ id: g1, text: '全局事实', scope: { kind: 'global' } }),
      makeRecord({ id: w1a, text: '工作区1事实', scope: ws1 }),
      makeRecord({ id: w2a, text: '工作区2事实', scope: ws2 }),
      makeRecord({ id: s1a, text: '会话1事实', scope: sess1 }),
      makeRecord({ id: s2a, text: '会话2事实', scope: sess2 }),
      makeRecord({ id: catUser, text: '用户事实', category: 'user_fact' }),
      makeRecord({ id: catShared, text: '共同经历', category: 'shared_experience' }),
      makeRecord({ id: inactive, text: '已过期记录', status: 'superseded' }),
      makeRecord({ id: secret1, text: '普通文本1' }),
      makeRecord({ id: secret2, text: '普通文本2' }),
      makeRecord({ id: big1, text: '长文本1' }),
      makeRecord({ id: big2, text: '长文本2' }),
      makeRecord({ id: safe1, text: '偏好简洁中文回复' }),
      makeRecord({ id: safe2, text: '平时希望中文回答保持简洁' }),
    ]

    const oversizedChineseText = '中'.repeat(1366) // 1366 * 3 = 4098 UTF-8 bytes > 4096

    const duplicates: MemoryDuplicateCluster[] = [
      // 成员不足 2 或仅重复自身
      makeCluster({ key: 'too-small', memberIds: [safe1], suggestedMergedText: '有效文本' }),
      makeCluster({ key: 'dup-self', memberIds: [safe1, safe1], suggestedMergedText: '有效文本' }),
      // 跨作用域：global + workspace、workspace1 + workspace2、global + session
      makeCluster({ key: 'cross-g-w', memberIds: [g1, w1a], suggestedMergedText: '跨范围合并' }),
      makeCluster({ key: 'cross-w1-w2', memberIds: [w1a, w2a], suggestedMergedText: '跨工作区合并' }),
      makeCluster({ key: 'cross-g-s', memberIds: [g1, s1a], suggestedMergedText: '跨会话合并' }),
      makeCluster({ key: 'cross-s1-s2', memberIds: [s1a, s2a], suggestedMergedText: '不同会话合并' }),
      // 跨类别
      makeCluster({ key: 'cross-cat', memberIds: [catUser, catShared], suggestedMergedText: '跨类别合并' }),
      // 存在缺失或非 active 成员
      makeCluster({ key: 'missing-member', memberIds: [safe1, mid('does-not-exist')], suggestedMergedText: '缺失成员' }),
      makeCluster({ key: 'inactive-member', memberIds: [safe1, inactive], suggestedMergedText: '非活跃成员' }),
      // 空白或超 4096 UTF-8 字节
      makeCluster({ key: 'empty-text', memberIds: [big1, big2], suggestedMergedText: '   \n\t  ' }),
      makeCluster({ key: 'oversized-text', memberIds: [big1, big2], suggestedMergedText: oversizedChineseText }),
      // 含敏感凭据（refuseSecrets 拦截）
      makeCluster({
        key: 'secret-text',
        memberIds: [secret1, secret2],
        suggestedMergedText: '我的 API key 是 sk-1234567890abcdef123456',
      }),
      // 唯一合法聚类
      makeCluster({
        key: 'valid-cluster',
        canonicalId: safe1,
        memberIds: [safe1, safe2],
        suggestedMergedText: '偏好简洁中文回复',
      }),
    ]

    const { sink, stagedProposals } = createMemorySink({ records, duplicates })
    const result = await runDreamHygieneStaging({
      sink,
      signal: new AbortController().signal,
    })

    expect(result.stagedDrafts).toEqual([
      {
        id: mid('draft-1'),
        text: '偏好简洁中文回复',
        mergeIds: [safe1, safe2],
      },
    ])
    expect(result.skippedExisting).toBe(0)
    // 验证未定义的可选元数据不会以 undefined 键出现（严格 exactOptionalPropertyTypes 契约）。
    const proposal = stagedProposals[0]
    expect(proposal).toBeDefined()
    expect('domain' in (proposal ?? {})).toBe(false)
    expect('kind' in (proposal ?? {})).toBe(false)
    expect('topic' in (proposal ?? {})).toBe(false)
  })

  it('constructs owner-ui source by default and session source when sessionId is provided', async () => {
    const a = mid('m-a')
    const b = mid('m-b')
    const records = [
      makeRecord({ id: a, text: '习惯早起' }),
      makeRecord({ id: b, text: '每天早上六点起床' }),
    ]
    const duplicates = [
      makeCluster({ key: 'c1', memberIds: [a, b], suggestedMergedText: '习惯每天早起' }),
    ]

    // owner-ui 来源（使用注入的 operationIdFactory）
    const factory = vi.fn(() => 'op-dream-fixed-01')
    const ownerRun = createMemorySink({ records, duplicates })
    await runDreamHygieneStaging({
      sink: ownerRun.sink,
      signal: new AbortController().signal,
      operationIdFactory: factory,
    })
    expect(factory).toHaveBeenCalledTimes(1)
    expect(ownerRun.stagedProposals[0]?.source).toEqual({
      kind: 'owner-ui',
      operationId: 'op-dream-fixed-01',
      detail: 'Auto-Dream 记忆冗余合并建议',
      nature: 'reported',
    })

    // owner-ui 默认使用 randomUUID
    const defaultOwnerRun = createMemorySink({ records, duplicates })
    await runDreamHygieneStaging({
      sink: defaultOwnerRun.sink,
      signal: new AbortController().signal,
    })
    const defaultSource = defaultOwnerRun.stagedProposals[0]?.source
    expect(defaultSource?.kind).toBe('owner-ui')
    if (defaultSource?.kind === 'owner-ui') {
      expect(defaultSource.operationId.length).toBeGreaterThan(10)
    }

    // session 来源（传入 sessionId 且不调用 operationIdFactory）
    const sessionFactory = vi.fn(() => 'unused-op')
    const sessionId = SessionId('dream-session-42')
    const sessionRun = createMemorySink({ records, duplicates })
    await runDreamHygieneStaging({
      sink: sessionRun.sink,
      signal: new AbortController().signal,
      sessionId,
      operationIdFactory: sessionFactory,
    })
    expect(sessionFactory).not.toHaveBeenCalled()
    expect(sessionRun.stagedProposals[0]?.source).toEqual({
      sessionId,
      seqs: [],
      detail: 'Auto-Dream 记忆冗余合并建议',
      nature: 'reported',
    })
  })

  it('propagates AbortSignal and stops safely without losing receipts on non-abort staging errors', async () => {
    const a1 = mid('a1')
    const a2 = mid('a2')
    const b1 = mid('b1')
    const b2 = mid('b2')
    const c1 = mid('c1')
    const c2 = mid('c2')
    const records = [
      makeRecord({ id: a1, text: '事实 A1' }),
      makeRecord({ id: a2, text: '事实 A2' }),
      makeRecord({ id: b1, text: '事实 B1' }),
      makeRecord({ id: b2, text: '事实 B2' }),
      makeRecord({ id: c1, text: '事实 C1' }),
      makeRecord({ id: c2, text: '事实 C2' }),
    ]
    const duplicates = [
      makeCluster({ key: 'ca', memberIds: [a1, a2], suggestedMergedText: '合并 A' }),
      makeCluster({ key: 'cb', memberIds: [b1, b2], suggestedMergedText: '合并 B' }),
      makeCluster({ key: 'cc', memberIds: [c1, c2], suggestedMergedText: '合并 C' }),
    ]

    // 1. 入口前已中止：不调用 inspectHealth，直接抛出中止异常
    const preAborted = new AbortController()
    preAborted.abort(new DOMException('already cancelled', 'AbortError'))
    const inspectSpy = vi.fn(() => makeReport(duplicates))
    await expect(
      runDreamHygieneStaging({
        sink: {
          inspectHealth: inspectSpy,
          listPendingDrafts: () => [],
          getRecord: () => undefined,
          stageMergeDraft: async () => {
            throw new Error('should not be called')
          },
        },
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(inspectSpy).not.toHaveBeenCalled()

    // 2. 暂存中途触发中止：立即向外传播 AbortError
    const midAbort = new AbortController()
    const abortRun = createMemorySink({
      records,
      duplicates,
      onStage: async (proposal, _signal, index) => {
        if (index === 1) {
          const reason = new DOMException('cancelled during staging', 'AbortError')
          midAbort.abort(reason)
          throw reason
        }
        return {
          ...proposal,
          id: mid(`draft-${String(index + 1)}`),
          createdAt: '2026-12-07T00:00:00.000Z',
          draftReason: 'dream-hygiene',
        }
      },
    })
    await expect(
      runDreamHygieneStaging({
        sink: abortRun.sink,
        signal: midAbort.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // 3. 单条暂存抛出非中止错误（如草稿数量达上限）：安全停止并保留已暂存回执
    const limitRun = createMemorySink({
      records,
      duplicates,
      onStage: async (proposal, _signal, index) => {
        if (index === 1) {
          throw new Error('memory: draft limit reached')
        }
        return {
          ...proposal,
          id: mid(`draft-${String(index + 1)}`),
          createdAt: '2026-12-07T00:00:00.000Z',
          draftReason: 'dream-hygiene',
        }
      },
    })
    const partial = await runDreamHygieneStaging({
      sink: limitRun.sink,
      signal: new AbortController().signal,
    })
    expect(partial.stagedDrafts).toEqual([
      {
        id: mid('draft-1'),
        text: '合并 A',
        mergeIds: [a1, a2],
      },
    ])
    // 第 2 条报错后应立即停止，不再尝试第 3 条
    expect(limitRun.stagedProposals).toHaveLength(2)
  })
})
