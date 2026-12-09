import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryHost } from '../src/approval.ts'
import { MemoryUiRemote } from '../src/remote.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-study-proposals-'))
  disposers.push(async () => {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-study-proposals-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('study-root-session'))

  const lifetime = new AbortController()
  disposers.push(async () => { lifetime.abort() })
  const store = await MemoryStore.open(directory)
  const host = new MemoryHost(store, async () => { throw new Error('unexpected question') })
  new MemoryUiRemote(ctx, store, host, lifetime.signal)

  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'listOwnerDueStudyReviews', args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: 'study-owner-peer' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'answer',
      signal: new AbortController().signal,
      dispose: async () => {},
    },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const remote = ctx.extend({ invocation }).avenloMemoryUi
  return { remote, store, agent, ctx }
}

const signal = () => new AbortController().signal

describe('MemoryUiRemote study review queue and pending suggestions settlement', () => {
  it('lists owner due study reviews across global and workspace scopes and advances FSRS rating', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-01T08:00:00.000Z')
    vi.setSystemTime(t0)

    const { remote, store } = await fixture()
    const ws = WorkspaceId('ws-study-1')

    const globalStudy = await store.remember({
      category: 'user_fact',
      text: '二分查找闭区间循环条件应写 left <= right，收缩边界需加减 1',
      scope: { kind: 'global' },
      domain: 'study',
      kind: 'mistake',
      topic: '二分查找边界',
      mastery: 'weak',
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'op-1', detail: '手动记录', nature: 'reported' },
    }, { sessionId: SessionId('study-root-session'), workspaceId: ws }, signal(), { confirmed: true, approval: 'test' })

    const wsStudy = await store.remember({
      category: 'user_fact',
      text: 'SQLite WAL 模式下写事务应尽量短小避免长读锁阻塞 checkpoint',
      scope: { kind: 'workspace', workspaceId: ws },
      domain: 'study',
      kind: 'weak_concept',
      topic: 'SQLite WAL',
      mastery: 'weak',
      trustTier: 'T0_OWNER',
      source: { kind: 'owner-ui', operationId: 'op-2', detail: '手动记录', nature: 'reported' },
    }, { sessionId: SessionId('study-root-session'), workspaceId: ws }, signal(), { confirmed: true, approval: 'test' })

    expect(globalStudy.record).toBeDefined()
    expect(wsStudy.record).toBeDefined()

    // Rate both as "Again" at t0, then advance clock 48 hours so both are overdue now.
    for (const rec of [globalStudy.record!, wsStudy.record!]) {
      await store.recordStudyReview(rec.id, 1, undefined, signal())
    }
    vi.setSystemTime(t0 + 48 * 3_600_000)

    const due = await remote.listOwnerDueStudyReviews(10, signal())
    expect(due.map(item => item.record.id)).toEqual(expect.arrayContaining([globalStudy.record!.id, wsStudy.record!.id]))

    // Rating "秒会" (4) schedules the card far into the future so it leaves today's due queue.
    const rated = await remote.recordOwnerStudyReview(globalStudy.record!.id, 4, signal())
    expect(rated.record.fsrs?.reps).toBeGreaterThanOrEqual(2)
    const dueAfter = await remote.listOwnerDueStudyReviews(10, signal())
    expect(dueAfter.some(item => item.record.id === globalStudy.record!.id)).toBe(false)
  })

  it('lists, settles, and dismisses pending subagent memory suggestions cleanly via MemoryUiRemote', async () => {
    const { remote, store, agent } = await fixture()

    store.enqueueSubagentProposal({
      proposalId: 'prop-1',
      rootSessionId: agent.session.id,
      subagentSessionId: 'sub-1',
      baseCommitSeq: 0,
      trustTier: 'T1_CONFIRMED',
      tainted: false,
      payloadJson: JSON.stringify({
        category: 'user_fact',
        text: '测试环境运行 pnpm test 前需先同步类型定义',
        domain: 'project',
        kind: 'pitfall',
        scope: { kind: 'session', sessionId: agent.session.id },
      }),
      createdAt: new Date().toISOString(),
    })

    const listed = await remote.listPendingSubagentProposals(agent, signal())
    expect(listed.count).toBe(1)
    expect(listed.previews).toEqual([
      { id: 'prop-1', text: '测试环境运行 pnpm test 前需先同步类型定义' },
    ])

    const settled = await remote.settleSubagentProposals(agent, signal())
    expect(settled.committed.length + settled.drafts.length).toBeGreaterThanOrEqual(1)
    expect((await remote.listPendingSubagentProposals(agent, signal())).count).toBe(0)

    // Enqueue another suggestion and verify dismiss clears it cleanly.
    store.enqueueSubagentProposal({
      proposalId: 'prop-2',
      rootSessionId: agent.session.id,
      subagentSessionId: 'sub-2',
      baseCommitSeq: 0,
      trustTier: 'T1_CONFIRMED',
      tainted: false,
      payloadJson: JSON.stringify({
        category: 'user_fact',
        text: '一条可以忽略的临时建议',
      }),
      createdAt: new Date().toISOString(),
    })
    expect((await remote.listPendingSubagentProposals(agent, signal())).count).toBe(1)
    const dismissed = await remote.dismissSubagentProposals(agent, signal())
    expect(dismissed).toEqual({ dismissed: 1 })
    expect((await remote.listPendingSubagentProposals(agent, signal())).count).toBe(0)
  })
})
