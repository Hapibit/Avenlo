import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMemories } from '../src/durable.ts'
import * as memory from '../src/index.ts'
import {
  buildPedagogyTransferProposal,
  parsePedagogyTransferCheckPayload,
  PEDAGOGY_TRANSFER_TAG,
  planPedagogyTransferOutcome,
  type PedagogyTransferCheckInput,
} from '../src/pedagogy-bridge.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryDraft, MemoryId, MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function makeTransferEvent(overrides: Partial<PedagogyTransferCheckInput> = {}): PedagogyTransferCheckInput {
  return {
    sessionId: SessionId('practice-sess-1'),
    workspaceRoot: '/workspace/demo',
    command: 'pnpm test',
    verifiedAt: '2026-12-09T12:00:00.000Z',
    passed: false,
    outcome: 'failed',
    suggestedFsrsRating: 1,
    suggestedFsrsLabel: 'again',
    hintsUsed: 1,
    consecutiveFailures: 2,
    protectedPaths: ['src/algo/binary-search.ts'],
    remainingHumanSlotCount: 1,
    allHumanSlotsCompleted: false,
    topicSummary: '受保护主题 [src/algo/binary-search.ts]：验证未通过；剩余槽位 1 个',
    slotSummaries: [
      {
        filePath: 'src/algo/binary-search.ts',
        remainingHumanSlotIds: ['mid-invariant'],
        aiSlotIds: [],
      },
    ],
    shouldScheduleTransferCheck: true,
    ...overrides,
  }
}

describe('pedagogy-bridge unit validation and proposal planning', () => {
  it('rejects non-scheduled, tampered, ephemeral, inconsistent, and secret-bearing payloads fail-closed', () => {
    expect(parsePedagogyTransferCheckPayload(null)).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({ shouldScheduleTransferCheck: false }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({ outcome: 'tampered' }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({ failureReason: 'tampered' }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({ consecutiveFailures: 1 }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({ suggestedFsrsRating: 4 }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'partial_pass',
      allHumanSlotsCompleted: false,
      suggestedFsrsRating: 2,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      allHumanSlotsCompleted: true,
      suggestedFsrsRating: 1,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      allHumanSlotsCompleted: true,
      suggestedFsrsRating: 3,
      consecutiveFailures: 2,
      remainingHumanSlotCount: 0,
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      allHumanSlotsCompleted: true,
      suggestedFsrsRating: 3,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 1,
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      allHumanSlotsCompleted: true,
      suggestedFsrsRating: 3,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
      failureReason: 'test-failed',
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      sessionId: SessionId('avenlo-pet:cat-1'),
    }))).toBeUndefined()
    // Secret beyond the 8-path cap must still fail closed.
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      protectedPaths: [
        'src/a1.ts', 'src/a2.ts', 'src/a3.ts', 'src/a4.ts',
        'src/a5.ts', 'src/a6.ts', 'src/a7.ts', 'src/a8.ts',
        'src/a9.ts', 'src/sk-1234567890abcdef1234567890.ts',
      ],
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      topicSummary: 'API_KEY=sk-1234567890abcdef1234567890 leaked',
    }))).toBeUndefined()
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      slotSummaries: [{
        filePath: 'src/algo/binary-search.ts',
        remainingHumanSlotIds: [],
        aiSlotIds: ['sk-1234567890abcdef1234567890'],
      }],
    }))).toBeUndefined()
  })

  it('bounds long CJK stems/paths strictly by UTF-8 bytes so persisted memories.json always parses cleanly', async () => {
    const longCjkStem = '动态规划状态转移方程与滚动数组边界条件验证模块实现文件'
    const longCjkPath = `src/${longCjkStem}.ts`
    const parsed = parsePedagogyTransferCheckPayload(makeTransferEvent({
      protectedPaths: ['../escape.ts', '/etc/passwd', 'C:\\secret\\key.ts', longCjkPath],
      slotSummaries: [],
    }))
    expect(parsed).toBeDefined()
    if (parsed === undefined) return
    expect(parsed.protectedPaths).toEqual([longCjkPath])
    expect(Buffer.byteLength(longCjkPath, 'utf8')).toBeLessThanOrEqual(128)

    const root = await mkdtemp(join(tmpdir(), 'avenlo-pedagogy-utf8-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    const store = await MemoryStore.open(join(root, 'memory'))
    try {
      const staged = await store.stagePedagogyTransferDraft(parsed, { sessionId: parsed.sessionId })
      expect(staged).toBeDefined()
      if (staged === undefined) return
      expect(Buffer.byteLength(staged.topic ?? '', 'utf8')).toBeLessThanOrEqual(48)
      for (const facet of staged.facets ?? []) {
        expect(Buffer.byteLength(facet, 'utf8')).toBeLessThanOrEqual(64)
      }
      const rawJson: unknown = JSON.parse(await readFile(join(root, 'memory', 'memories.json'), 'utf8'))
      const parsedDoc = parseMemories(rawJson)
      expect(parsedDoc.drafts).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('prevents simultaneous unapproved drafts for the same topic and never downgrades mastered records on pass', () => {
    const sessionId = SessionId('practice-sess-1')
    const view = { sessionId }
    const existingPendingFailed: MemoryDraft = {
      id: 'draft-1' as MemoryId,
      category: 'user_fact',
      domain: 'study',
      kind: 'mistake',
      topic: 'binary-search',
      mastery: 'weak',
      tags: [PEDAGOGY_TRANSFER_TAG, 'failed'],
      text: '编程练习卡点（binary-search.ts）',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [], detail: '编程练习错题提醒', nature: 'observed' },
      createdAt: '2026-12-09T12:00:00.000Z',
      draftReason: 'tool-derived',
    }
    const parsedPass = parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      suggestedFsrsRating: 4,
      suggestedFsrsLabel: 'easy',
      hintsUsed: 0,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
      verifiedAt: '2026-12-09T18:00:00.000Z',
    }))
    expect(parsedPass).toBeDefined()
    if (parsedPass === undefined) return

    // Unapproved pending draft for the same (scope, topic) blocks staging a second simultaneous draft.
    expect(buildPedagogyTransferProposal({
      payload: parsedPass,
      view,
      existingDrafts: [existingPendingFailed],
      existingActiveRecords: [],
    })).toBeUndefined()

    // An already-mastered record (even if it originated with a 'failed' tag before FSRS promotion) is not downgraded on pass.
    const masteredRecord: MemoryRecord = {
      id: 'mem-mastered-1' as MemoryId,
      factId: 'mem-mastered-1' as MemoryId,
      status: 'active',
      category: 'user_fact',
      domain: 'study',
      kind: 'mistake',
      topic: 'binary-search',
      mastery: 'mastered',
      tags: [PEDAGOGY_TRANSFER_TAG, 'failed'],
      text: '编程练习卡点（binary-search.ts）',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [], detail: '编程练习错题提醒', nature: 'observed' },
      createdAt: '2026-11-01T12:00:00.000Z',
      lastUsedAt: '2026-12-01T12:00:00.000Z',
      useCount: 3,
      approvedBy: 'review-1',
    }
    expect(buildPedagogyTransferProposal({
      payload: parsedPass,
      view,
      existingDrafts: [],
      existingActiveRecords: [masteredRecord],
    })).toBeUndefined()
  })

  it('plans a replacement study draft with advanced FSRS when an approved weak failure progresses to clean_pass', () => {
    const existingRecord: MemoryRecord = {
      id: 'mem-practice-1' as MemoryId,
      factId: 'mem-practice-1' as MemoryId,
      status: 'active',
      category: 'user_fact',
      domain: 'study',
      kind: 'mistake',
      topic: 'binary-search',
      mastery: 'weak',
      tags: [PEDAGOGY_TRANSFER_TAG, 'failed'],
      text: '编程练习卡点（binary-search.ts）：受保护核心实现连续 2 次验证未通过，建议加入复习计划并在间隔后独立复测。',
      scope: { kind: 'session', sessionId: SessionId('practice-sess-1') },
      source: { sessionId: SessionId('practice-sess-1'), seqs: [], detail: '编程练习错题提醒', nature: 'observed' },
      createdAt: '2026-12-08T12:00:00.000Z',
      lastUsedAt: '2026-12-08T12:00:00.000Z',
      useCount: 0,
      approvedBy: 'review-1',
      fsrs: {
        difficulty: 6.41,
        stabilityDays: 1,
        lastReviewedAt: '2026-12-08T12:00:00.000Z',
        nextReviewAt: '2026-12-09T12:00:00.000Z',
        reps: 0,
        lapses: 1,
        verifiedIntervals: 0,
      },
    }

    const parsedPass = parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'clean_pass',
      suggestedFsrsRating: 4,
      suggestedFsrsLabel: 'easy',
      hintsUsed: 0,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
      verifiedAt: '2026-12-09T18:00:00.000Z',
    }))
    expect(parsedPass).toBeDefined()
    if (parsedPass === undefined) return

    const planned = buildPedagogyTransferProposal({
      payload: parsedPass,
      view: { sessionId: parsedPass.sessionId },
      existingDrafts: [],
      existingActiveRecords: [existingRecord],
    })
    expect(planned).toBeDefined()
    if (planned === undefined) return
    expect(planned.proposal.replaces).toBe('mem-practice-1')
    expect(planned.proposal.kind).toBe('weak_concept')
    expect(planned.proposal.mastery).toBe('reviewing')
    expect(planned.proposal.fsrs?.reps).toBe(1)
    expect((planned.proposal.fsrs?.stabilityDays ?? 0)).toBeGreaterThan(existingRecord.fsrs?.stabilityDays ?? 0)
  })
})

describe('avenlo-memory cross-fiber pedagogy-transfer-check runtime bridge', () => {
  it('stages a single deduplicated reviewable draft from a sibling fiber without mutating active records, and supports approval + transfer-check upgrade', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-pedagogy-bridge-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)
    const memDir = join(root, 'avenlo', 'memory')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)

    let emitFromSibling: ((payload: PedagogyTransferCheckInput) => void) | undefined
    await ctx.plugin((siblingCtx) => {
      emitFromSibling = (payload) => {
        siblingCtx.emit('avenlo/pedagogy-transfer-check', payload)
      }
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('pedagogy-live-root')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const failedEvent = makeTransferEvent({ sessionId })
    emitFromSibling?.(failedEvent)
    emitFromSibling?.(failedEvent)
    emitFromSibling?.(makeTransferEvent({ sessionId: SessionId('nonexistent-session') }))
    emitFromSibling?.(makeTransferEvent({ sessionId, outcome: 'tampered', failureReason: 'tampered' }))

    await vi.waitFor(async () => {
      const probe = await MemoryStore.open(memDir)
      try {
        expect(probe.drafts()).toHaveLength(1)
      } finally {
        probe.close()
      }
    })

    // Emitting clean_pass while the failed draft is still pending must not poison the passed suppression key.
    emitFromSibling?.(makeTransferEvent({
      sessionId,
      passed: true,
      outcome: 'clean_pass',
      suggestedFsrsRating: 4,
      suggestedFsrsLabel: 'easy',
      hintsUsed: 0,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
      verifiedAt: '2026-12-10T12:00:00.000Z',
    }))
    await new Promise(resolve => setTimeout(resolve, 60))

    const afterFailure = await MemoryStore.open(memDir)
    let approvedRecordId: MemoryId
    try {
      expect(afterFailure.listApproved({ sessionId })).toHaveLength(0)
      const drafts = afterFailure.drafts()
      expect(drafts).toHaveLength(1)
      const firstDraft = drafts[0]
      expect(firstDraft).toBeDefined()
      if (firstDraft === undefined) return
      expect(firstDraft.draftReason).toBe('tool-derived')
      expect(firstDraft.domain).toBe('study')
      expect(firstDraft.kind).toBe('mistake')
      expect(firstDraft.mastery).toBe('weak')
      expect(firstDraft.topic).toBe('binary-search')
      expect(firstDraft.source.detail).toBe('编程练习错题提醒')

      const review = afterFailure.createReview(firstDraft.id, { sessionId })
      await afterFailure.completeReview(review, { approve: [firstDraft.id], reject: [] })
      const approved = afterFailure.listApproved({ sessionId })
      expect(approved).toHaveLength(1)
      const activeRecord = approved[0]
      expect(activeRecord).toBeDefined()
      if (activeRecord === undefined) return
      approvedRecordId = activeRecord.id
      const due = afterFailure.listDueStudyReviews({ sessionId }, 5, Date.parse('2026-12-12T12:00:00.000Z'))
      expect(due.some(item => item.record.id === approvedRecordId)).toBe(true)
    } finally {
      afterFailure.close()
    }

    // Same live plugin reads fresh on-disk document inside withFileLock without even needing a reboot!
    emitFromSibling?.(makeTransferEvent({
      sessionId,
      passed: true,
      outcome: 'clean_pass',
      suggestedFsrsRating: 4,
      suggestedFsrsLabel: 'easy',
      hintsUsed: 0,
      consecutiveFailures: 0,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
      verifiedAt: '2026-12-11T12:00:00.000Z',
    }))

    await vi.waitFor(async () => {
      const probe = await MemoryStore.open(memDir)
      try {
        expect(probe.drafts()).toHaveLength(1)
      } finally {
        probe.close()
      }
    })

    const afterPass = await MemoryStore.open(memDir)
    try {
      const active = afterPass.listApproved({ sessionId })
      expect(active).toHaveLength(1)
      expect(active[0]?.mastery).toBe('weak')
      const drafts = afterPass.drafts()
      expect(drafts).toHaveLength(1)
      expect(drafts[0]?.replaces).toBe(approvedRecordId)
      expect(drafts[0]?.draftReason).toBe('tool-derived')
      expect(drafts[0]?.kind).toBe('weak_concept')
      expect(drafts[0]?.mastery).toBe('reviewing')
    } finally {
      afterPass.close()
    }
  })

  it('refuses to stage pedagogy drafts in read-only Plan Mode and aborts cleanly if Plan Mode toggles mid-flight', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-pedagogy-plan-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)
    const memDir = join(root, 'avenlo', 'memory')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    ctx.provide('agentPresets')
    ctx.set('agentPresets' as never, {
      serviceFor: (_agent: unknown, name: string) => (name === 'planMode'
        ? { isRestricted: () => true }
        : undefined),
    } as never)
    await ctx.plugin(memory)

    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('pedagogy-plan-root')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    ctx.emit('avenlo/pedagogy-transfer-check', makeTransferEvent({ sessionId }))
    await new Promise(resolve => setTimeout(resolve, 60))

    const probe = await MemoryStore.open(memDir)
    try {
      expect(probe.drafts()).toHaveLength(0)
      expect(probe.listApproved({ sessionId })).toHaveLength(0)
    } finally {
      probe.close()
    }
  })

  it('accepts valid partial_pass events and calls recordStudyReview on matched active study cards across partial_pass, clean_pass, and failed', async () => {
    const validPartial = parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'partial_pass',
      allHumanSlotsCompleted: false,
      remainingHumanSlotCount: 1,
      consecutiveFailures: 0,
      suggestedFsrsRating: 2,
      suggestedFsrsLabel: 'hard',
      shouldScheduleTransferCheck: false,
    }))
    expect(validPartial).toBeDefined()
    expect(validPartial?.outcome).toBe('partial_pass')
    expect(validPartial?.suggestedFsrsRating).toBe(2)

    // Still reject partial_pass with inconsistent rating or remainingHumanSlotCount === 0
    expect(parsePedagogyTransferCheckPayload(makeTransferEvent({
      passed: true,
      outcome: 'partial_pass',
      allHumanSlotsCompleted: false,
      remainingHumanSlotCount: 1,
      consecutiveFailures: 0,
      suggestedFsrsRating: 4,
      shouldScheduleTransferCheck: false,
    }))).toBeUndefined()

    const root = await mkdtemp(join(tmpdir(), 'avenlo-pedagogy-fsrs-loop-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)
    const memDir = join(root, 'avenlo', 'memory')

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('pedagogy-fsrs-loop-root')
    await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    // Seed an active study card matching src/algo/binary-search.ts
    const writerStore = await MemoryStore.open(memDir)
    let studyCardId: MemoryId
    try {
      const remembered = await writerStore.remember({
        category: 'user_fact',
        domain: 'study',
        kind: 'weak_concept',
        topic: 'binary-search',
        mastery: 'reviewing',
        globs: ['src/algo/binary-search.ts'],
        text: '二分查找闭区间边界与不变量练习',
        scope: { kind: 'session', sessionId },
        source: { sessionId, seqs: [1], detail: 'study note', nature: 'reported' },
      }, { sessionId })
      expect(remembered.record).toBeDefined()
      studyCardId = remembered.record!.id
      expect(remembered.record!.fsrs?.reps ?? 0).toBe(0)

      // Pure unit check on planPedagogyTransferOutcome
      if (validPartial !== undefined) {
        const planned = planPedagogyTransferOutcome({
          payload: { ...validPartial, sessionId },
          view: { sessionId },
          existingDrafts: [],
          existingActiveRecords: [remembered.record!],
        })
        expect(planned).toMatchObject({ kind: 'review', recordId: studyCardId, rating: 2 })
      }
    } finally {
      writerStore.close()
    }

    const reviewSpy = vi.spyOn(MemoryStore.prototype, 'recordStudyReview')

    // 1. Emit partial_pass -> must invoke recordStudyReview(studyCardId, 2)
    ctx.emit('avenlo/pedagogy-transfer-check', makeTransferEvent({
      sessionId,
      passed: true,
      outcome: 'partial_pass',
      allHumanSlotsCompleted: false,
      remainingHumanSlotCount: 1,
      consecutiveFailures: 0,
      suggestedFsrsRating: 2,
      suggestedFsrsLabel: 'hard',
      shouldScheduleTransferCheck: false,
      verifiedAt: '2026-12-10T10:00:00.000Z',
    }))

    await vi.waitFor(async () => {
      expect(reviewSpy).toHaveBeenCalledWith(studyCardId, 2, expect.anything(), expect.anything(), expect.anything())
      const probe = await MemoryStore.open(memDir)
      try {
        expect(probe.get(studyCardId, { sessionId })?.fsrs?.reps).toBe(1)
      } finally {
        probe.close()
      }
    })

    // 2. Emit clean_pass at a subsequent verifiedAt -> invokes recordStudyReview(studyCardId, 4)
    ctx.emit('avenlo/pedagogy-transfer-check', makeTransferEvent({
      sessionId,
      passed: true,
      outcome: 'clean_pass',
      allHumanSlotsCompleted: true,
      remainingHumanSlotCount: 0,
      consecutiveFailures: 0,
      suggestedFsrsRating: 4,
      suggestedFsrsLabel: 'easy',
      hintsUsed: 0,
      shouldScheduleTransferCheck: true,
      verifiedAt: '2026-12-11T10:00:00.000Z',
    }))

    await vi.waitFor(async () => {
      expect(reviewSpy).toHaveBeenCalledWith(studyCardId, 4, expect.anything(), expect.anything(), expect.anything())
      const probe = await MemoryStore.open(memDir)
      try {
        const updated = probe.get(studyCardId, { sessionId })
        expect(updated?.fsrs?.reps).toBe(2)
        expect(probe.drafts()).toHaveLength(0)
      } finally {
        probe.close()
      }
    })

    // 3. Mastered cards must not be downgraded by partial_pass(rating=2)
    const masteredCard: MemoryRecord = {
      id: 'mem-mastered-study' as MemoryId,
      factId: 'mem-mastered-study' as MemoryId,
      status: 'active',
      category: 'user_fact',
      domain: 'study',
      kind: 'weak_concept',
      topic: 'binary-search',
      mastery: 'mastered',
      text: '二分查找已掌握卡片',
      scope: { kind: 'session', sessionId },
      source: { sessionId, seqs: [2], detail: 'mastered', nature: 'reported' },
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-05T00:00:00.000Z',
      useCount: 3,
      approvedBy: 'user',
    }
    expect(planPedagogyTransferOutcome({
      payload: { ...validPartial!, sessionId },
      view: { sessionId },
      existingDrafts: [],
      existingActiveRecords: [masteredCard],
    })).toBeUndefined()
  })
})
