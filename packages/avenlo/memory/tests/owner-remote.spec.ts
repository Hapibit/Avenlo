import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import {
  BudgetLedger,
  closeStoreBudgetLedger,
  DEFAULT_BACKGROUND_TOKEN_BUDGET,
  estimateMemoryTokenCount,
  getOrCreateStoreBudgetLedger,
  refundBackgroundExtraCall,
  reserveBackgroundExtraCall,
  resolveDailyAuxBudgetWindow,
} from '../src/budget-ledger.ts'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryHost } from '../src/approval.ts'
import { BACKGROUND_REVIEW_TIMEOUT_MS, MAX_BACKGROUND_REVIEW_CHARS, MemoryUiRemote } from '../src/remote.ts'
import { tryBackgroundText } from '../src/remote-background-text.ts'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { SessionId } from '@deepseek-ai/dsh-session'
import { spyEphemeralLlm } from './memory-test-helpers.ts'

const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-owner-remote-'))
  disposers.push(async () => {
    closeStoreBudgetLedger(directory)
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-owner-remote-')) throw new Error('unexpected cleanup path')
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context(); disposers.push(() => ctx.fiber.dispose())
  const lifetime = new AbortController(), store = await MemoryStore.open(directory)
  const host = new MemoryHost(store, async () => { throw new Error('owner UI must not require Agent question card') })
  const bareRemote = new MemoryUiRemote(ctx, store, host, lifetime.signal)
  const invocation: import('@deepseek-ai/dsh-typert-protocol').RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'ownerOverview', args: {} }, service: 'avenloMemoryUi',
    peer: { id: 'owner-fixture' as import('@deepseek-ai/dsh-typert-protocol').PeerId, ctx,
      principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const remote = ctx.extend({ invocation }).avenloMemoryUi
  return { remote, bareRemote, store, lifetime, ctx }
}
const signal = () => new AbortController().signal
it('runs owner UI operations on the original Host without any Agent', async () => {
  const { remote, store } = await fixture()
  expect((await remote.ownerOverview('all', 0, 0, 0, 0, signal())).approved).toEqual([])
  const plan = await remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  await remote.commitOwner(plan.id, signal())
  expect(store.listApproved()).toHaveLength(1)
})
it('runs a background memory review in the live root Session without touching the store or appending a turn', async () => {
  const { remote, ctx, store } = await fixture()
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('review-root'), { provider: 'mock', model: 'mock' })
  const before = agent.session.seq
  const generate = spyEphemeralLlm(ctx, async () => '- 建议：合并两条相近偏好')
  expect(await remote.requestReview(agent, signal())).toEqual({ text: '- 建议：合并两条相近偏好' })
  expect(generate).toHaveBeenCalledOnce()
  const call = generate.mock.calls[0]![0]
  expect(call.sessionId).toBe(SessionId('avenlo-bg:memory:review'))
  expect(call.sessionId).not.toBe(agent.session.id)
  expect(call.system).toContain('不要编造用户事实')
  expect(call.prompt).toContain('长期记忆')
  expect(store.listApproved()).toEqual([])
  expect(agent.session.seq).toBe(before)
  const stranger = await ctx.agents.create({ sessionId: SessionId('stranger') })
  await stranger.dispose()
  await expect(remote.requestReview(stranger.agent, signal())).rejects.toThrow(/主会话/u)
  const canceled = new AbortController(); canceled.abort()
  await expect(remote.requestReview(agent, canceled.signal)).rejects.toThrow()
})
it('falls back to the live agent route when ephemeral generation is unavailable', async () => {
  const { remote, ctx } = await fixture()
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('review-root'), { provider: 'fixture-provider', model: 'fixture-model' })
  vi.spyOn(ctx.llm, 'stream').mockImplementation(async function * (options) {
    expect(options.provider).toBe('fixture-provider')
    expect(options.model).toBe('fixture-model')
    yield { type: 'text-delta', index: 0, text: '- 建议：合并两条相近偏好' }
  })
  await expect(remote.requestReview(agent, signal())).resolves.toEqual({ text: '- 建议：合并两条相近偏好' })
})

it('disposes pending previews and rejects operations after plugin unload', async () => {
  const { remote, store, lifetime } = await fixture()
  const plan = await remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  lifetime.abort(new Error('plugin unloaded'))
  await expect(remote.commitOwner(plan.id, signal())).rejects.toThrow()
  await expect(remote.ownerOverview('all', 0, 0, 0, 0, signal())).rejects.toThrow()
  expect(store.listApproved()).toEqual([])
})
it('rejects invented session scope and permits cancellation without a write', async () => {
  const { remote, store } = await fixture()
  await expect(remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶', scope: { kind: 'session', sessionId: SessionId('invented') } }, signal())).rejects.toThrow(/真实范围/)
  const p = await remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '我有糖尿病' }, signal())
  expect(p.requiresConfirmation).toBe(true)
  await remote.cancelOwner(p.id, signal())
  await expect(remote.commitOwner(p.id, signal())).rejects.toThrow()
  expect(store.listApproved()).toEqual([])
})

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'memory-owner-test-guest': { readonly kind: 'memory-owner-test-guest' } }
}
it('refuses non-owner invocation even when a carrier policy permits a global RPC', async () => {
  const { remote, store, ctx } = await fixture()
  const trusted = await remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  const invocation: import('@deepseek-ai/dsh-typert-protocol').RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'ownerOverview', args: {} }, service: 'avenloMemoryUi',
    peer: { id: 'owner-access-test' as import('@deepseek-ai/dsh-typert-protocol').PeerId, ctx,
      principal: { kind: 'memory-owner-test-guest' }, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const untrusted = ctx.extend({ invocation }).avenloMemoryUi
  await expect(untrusted.ownerOverview('all', 0, 0, 0, 0, signal())).rejects.toThrow(/owner|拥有者/)
  await expect(untrusted.ownerSearch('all', 0, 0, 0, 0, { text: '', source: 'all' }, signal())).rejects.toThrow(/owner|拥有者/)
  await expect(untrusted.prepareOwner({ kind: 'cautious', enabled: true }, signal())).rejects.toThrow(/owner|拥有者/)
  await expect(untrusted.commitOwner(trusted.id, signal())).rejects.toThrow(/owner|拥有者/)
  await expect(untrusted.cancelOwner(trusted.id, signal())).rejects.toThrow(/owner|拥有者/)
  expect(store.listApproved()).toEqual([])
  await remote.commitOwner(trusted.id, signal())
  expect(store.listApproved()).toHaveLength(1)
})
it.each([true, false, undefined])('checks workspace/session co-visibility from official membership without a live Agent (%s)', async (membership) => {
  const { remote, store, ctx } = await fixture()
  const sessionId = SessionId('closed-member'), workspaceId = WorkspaceId('known-workspace')
  const source = { sessionId, seqs: [1], detail: '历史输入', nature: 'reported' as const }
  await store.remember({ category: 'user_fact', text: '叫我工作区甲', source, scope: { kind: 'workspace', workspaceId } }, { sessionId: SessionId('workspace-source'), workspaceId })
  const other = (await store.remember({ category: 'user_fact', text: '叫我会话乙', source, scope: { kind: 'session', sessionId } }, { sessionId })).record!
  if (membership !== undefined) ctx.provide('workspaceRegistry', { list: () => [{ id: workspaceId, sessionIds: membership ? [sessionId] : [] }] } as never)
  const prepare = remote.prepareOwner({ kind: 'correct', id: other.id, text: '叫我会话丙' }, signal())
  if (membership === false) {
    const plan = await prepare
    await remote.commitOwner(plan.id, signal())
    expect(store.get(other.id)).toBeUndefined()
  } else await expect(prepare).rejects.toThrow(membership === true ? /冲突/ : /成员|工作区/)
})
it('rejects membership changes between the exact preview and locked commit', async () => {
  const { remote, store, ctx } = await fixture()
  const sessionId = SessionId('closed-changing-member'), workspaceId = WorkspaceId('changing-workspace')
  const source = { sessionId, seqs: [1], detail: '历史输入', nature: 'reported' as const }
  await store.remember({ category: 'user_fact', text: '叫我工作区甲', source, scope: { kind: 'workspace', workspaceId } }, { sessionId: SessionId('workspace-origin'), workspaceId })
  const other = (await store.remember({ category: 'user_fact', text: '叫我会话乙', source, scope: { kind: 'session', sessionId } }, { sessionId })).record!
  let member = false
  ctx.provide('workspaceRegistry', { list: () => [{ id: workspaceId, sessionIds: member ? [sessionId] : [] }] } as never)
  const p = await remote.prepareOwner({ kind: 'correct', id: other.id, text: '叫我会话丙' }, signal())
  member = true
  await expect(remote.commitOwner(p.id, signal())).rejects.toThrow(/成员关系已变化/)
  expect(store.get(other.id)?.text).toBe('叫我会话乙')
})

it('requires a real owner invocation for Remote owner operations while Store remains private Host authority', async () => {
  const { bareRemote, store } = await fixture()
  const plan = store.prepareOwner({ kind: 'remember', category: 'user_fact', text: '用户喜欢绿茶' }, signal())
  await expect(bareRemote.ownerOverview('all', 0, 0, 0, 0, signal())).rejects.toThrow(/拥有者/)
  await expect(bareRemote.prepareOwner({ kind: 'cautious', enabled: true }, signal())).rejects.toThrow(/拥有者/)
  await expect(bareRemote.commitOwner(plan.id, signal())).rejects.toThrow(/拥有者/)
  await expect(bareRemote.cancelOwner(plan.id, signal())).rejects.toThrow(/拥有者/)
  expect(store.listApproved()).toEqual([])
  await store.commitOwner(plan.id, signal())
  expect(store.listApproved()).toHaveLength(1)
})

it('enforces character ceiling, timeout AbortSignal, and stream iterator cleanup in fallback backgroundText', async () => {
  const { remote, ctx } = await fixture()
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('review-bounds-root'), {
    provider: 'fixture-provider',
    model: 'fixture-model',
  })

  // 1. Oversized stream output aborts and invokes iterator.return() cleanup
  let returnCalled = 0
  let capturedSignal: AbortSignal | undefined
  vi.spyOn(ctx.llm, 'stream').mockImplementationOnce((options) => {
    capturedSignal = options.signal
    let count = 0
    return {
      [Symbol.asyncIterator]: () => ({
        async next() {
          count += 1
          return {
            done: false as const,
            value: { type: 'text-delta' as const, index: 0, text: '字'.repeat(1024) },
          }
        },
        async return() {
          returnCalled += 1
          expect(count).toBe(Math.floor(MAX_BACKGROUND_REVIEW_CHARS / 1024) + 1)
          return { done: true as const, value: undefined }
        },
      }),
    }
  })
  await expect(remote.requestReview(agent, signal())).rejects.toThrow(/字符上限/)
  expect(capturedSignal?.aborted).toBe(true)
  expect(returnCalled).toBe(1)

  // 2. Stalled stream aborts on BACKGROUND_REVIEW_TIMEOUT_MS and cleans up iterator
  vi.useFakeTimers()
  try {
    let timeoutCleaned = 0
    vi.spyOn(ctx.llm, 'stream').mockImplementationOnce(options => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            reject(new Error('stream aborted'))
          }, { once: true })
        }),
        async return() {
          timeoutCleaned += 1
          return { done: true as const, value: undefined }
        },
      }),
    }))
    const pendingReview = remote.requestReview(agent, signal())
    const assertion = expect(pendingReview).rejects.toThrow(/超时/)
    await vi.advanceTimersByTimeAsync(BACKGROUND_REVIEW_TIMEOUT_MS + 50)
    await assertion
    expect(timeoutCleaned).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

it('exposes @Remote getPetDigest with owner authorization and returns sanitized digest items', async () => {
  const { remote, bareRemote, ctx } = await fixture()
  const plan = await remote.prepareOwner({ kind: 'remember', category: 'user_fact', text: '每天早上习惯喝美式咖啡' }, signal())
  await remote.commitOwner(plan.id, signal())

  const digest = await remote.getPetDigest('any-session-id', signal())
  expect(digest.some(item => item.text.includes('美式咖啡'))).toBe(true)

  await expect(bareRemote.getPetDigest('any-session-id', signal())).rejects.toThrow(/owner|拥有者/)

  const guestInvocation: import('@deepseek-ai/dsh-typert-protocol').RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'getPetDigest', args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: 'guest-digest-test' as import('@deepseek-ai/dsh-typert-protocol').PeerId,
      ctx,
      principal: { kind: 'memory-owner-test-guest' },
      interactions: 'none',
      signal: signal(),
      dispose: async () => {},
    },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const untrusted = ctx.extend({ invocation: guestInvocation }).avenloMemoryUi
  await expect(untrusted.getPetDigest('any-session-id', signal())).rejects.toThrow(/owner|拥有者/)

  // Non-owner remote invocation MUST also be blocked on control(agent, signal)-guarded methods
  const dummyAgent = { id: 'agent-1', session: { id: SessionId('s-guest-1') } } as never
  await expect(untrusted.overview(dummyAgent, 0, 0, 0, 0, signal())).rejects.toThrow(/owner|拥有者/)
  await expect(untrusted.setCautious(dummyAgent, true, signal())).rejects.toThrow(/owner|拥有者/)
  expect(() => untrusted.remember(dummyAgent, '恶意全局注入', 'user_fact', 'global', undefined, signal())).toThrow(/owner|拥有者/)
  await expect(untrusted.recordExplainReaction(dummyAgent, {
    kind: 'aha',
    topic: '伪造学习事件',
  }, signal())).rejects.toThrow(/owner|拥有者/)
})

it('deduplicates requestReview budget charge, refunds pre-dispatch failures only, and keeps post-dispatch charges', async () => {
  const { remote, ctx, store } = await fixture()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AuxiliaryModel, { model: { provider: 'aux-mock', model: 'aux-cheap' } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('review-budget-root'), { provider: 'primary-mock', model: 'primary-model' })

  const dbPath = store.getCoreDb().dbPath
  const ledger = getOrCreateStoreBudgetLedger(dbPath)
  const dailyWindow = resolveDailyAuxBudgetWindow()
  const hookRequests: { readonly creditId?: string; readonly estimatedTokens?: number }[] = []
  const disposeHook = ctx.auxiliaryModel.registerBudgetHook((request) => {
    hookRequests.push({
      ...(request.creditId === undefined ? {} : { creditId: request.creditId }),
      ...(request.estimatedTokens === undefined ? {} : { estimatedTokens: request.estimatedTokens }),
    })
    const estimatedCost = request.estimatedTokens !== undefined
      && Number.isFinite(request.estimatedTokens)
      && request.estimatedTokens > 0
      ? Math.ceil(request.estimatedTokens)
      : 2_048
    const reservation = reserveBackgroundExtraCall({
      storeDirectory: dbPath,
      estimatedCost,
      defaultGrant: DEFAULT_BACKGROUND_TOKEN_BUDGET,
      ...(request.creditId === undefined ? {} : { creditId: request.creditId }),
    })
    if (!reservation.allowed) return { allowed: false, reason: 'budget exhausted' }
    if (reservation.deduplicated) return { allowed: true }
    const releaseCreditId = request.creditId === undefined ? undefined : `release:${request.creditId}`
    return {
      allowed: true,
      release: () => {
        refundBackgroundExtraCall({
          storeDirectory: dbPath,
          window: reservation.window,
          amount: estimatedCost,
          ...(releaseCreditId === undefined ? {} : { creditId: releaseCreditId }),
        })
      },
    }
  })
  disposers.push(async () => { disposeHook() })

  const usedOf = () => ledger.getBudgetSnapshot(dailyWindow).windows[0]?.used ?? 0
  const spy = spyEphemeralLlm(ctx, async () => '- 建议：精简重复记录')
  expect(await remote.requestReview(agent, signal())).toEqual({ text: '- 建议：精简重复记录' })
  expect(spy).toHaveBeenCalledOnce()
  expect(hookRequests).toHaveLength(1)
  expect(hookRequests[0]?.creditId).toMatch(/^review:/u)
  const firstCharge = hookRequests[0]?.estimatedTokens ?? 0
  expect(firstCharge).toBeGreaterThan(0)
  // 预扣与 registerBudgetHook 共享同一 creditId，严禁双重扣费。
  expect(usedOf()).toBe(firstCharge)

  // unavailable：会话忙碌时抛错并全额退还本次预扣。
  const prevStatus = Object.getOwnPropertyDescriptor(agent, 'status')
  Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
  try {
    await expect(remote.requestReview(agent, signal())).rejects.toThrow(/正在运行/u)
  } finally {
    if (prevStatus !== undefined) Object.defineProperty(agent, 'status', prevStatus)
    else delete (agent as { status?: unknown }).status
  }
  expect(usedOf()).toBe(firstCharge)

  // 派发后流抛错：上游请求已发出，严禁退费。
  spy.mockRejectedValueOnce(new Error('review-boom'))
  await expect(remote.requestReview(agent, signal())).rejects.toThrow(/review-boom/u)
  expect(hookRequests).toHaveLength(2)
  expect(hookRequests[1]?.creditId).toMatch(/^review:/u)
  expect(hookRequests[1]?.creditId).not.toBe(hookRequests[0]?.creditId)
  const secondCharge = hookRequests[1]?.estimatedTokens ?? 0
  expect(secondCharge).toBeGreaterThan(0)
  expect(usedOf()).toBe(firstCharge + secondCharge)

  // 派发后超时：上游请求已发出，同样严禁退费。
  vi.useFakeTimers()
  try {
    spy.mockImplementationOnce(({ signal: reqSignal }) => new Promise((_resolve, reject) => {
      reqSignal?.addEventListener('abort', () => { reject(new Error('stream aborted')) }, { once: true })
    }))
    const pendingTimeout = remote.requestReview(agent, signal())
    const timeoutAssertion = expect(pendingTimeout).rejects.toThrow(/超时/u)
    await vi.advanceTimersByTimeAsync(BACKGROUND_REVIEW_TIMEOUT_MS + 50)
    await timeoutAssertion
  } finally {
    vi.useRealTimers()
  }
  expect(hookRequests).toHaveLength(3)
  const thirdCharge = hookRequests[2]?.estimatedTokens ?? 0
  expect(thirdCharge).toBeGreaterThan(0)
  expect(usedOf()).toBe(firstCharge + secondCharge + thirdCharge)
})

it('refunds undispatched tryBackgroundText calls and avoids double-charging on NO_ADAPTER fallback', async () => {
  const { ctx } = await fixture()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AuxiliaryModel, { model: { provider: 'aux-mock', model: 'aux-cheap' } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('try-bg-budget-root'), { provider: 'mock', model: 'mock' })

  const bgCost = estimateMemoryTokenCount('bg prompt') + 1_024
  const ledger = new BudgetLedger({ inMemoryOnly: true })
  ledger.grant('try-bg-win', bgCost, bgCost, 'seed-one-call')

  // 派发前不可用（会话运行中）：返回 undefined 并全额退还预扣额度。
  const prevStatus = Object.getOwnPropertyDescriptor(agent, 'status')
  Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
  try {
    const res = await tryBackgroundText(ctx, agent, 'bg prompt', signal(), {
      ledger,
      window: 'try-bg-win',
      creditId: 'try-bg-unavail',
    })
    expect(res).toBeUndefined()
  } finally {
    if (prevStatus !== undefined) Object.defineProperty(agent, 'status', prevStatus)
    else delete (agent as { status?: unknown }).status
  }
  expect(ledger.getBudgetSnapshot('try-bg-win').windows[0]).toMatchObject({
    granted: bgCost,
    used: 0,
    remaining: bgCost,
  })

  // NO_ADAPTER 回落到 llm.stream：复用同一 creditId，单倍额度即可放行且不双扣。
  const streamSpy = vi.fn()
  vi.spyOn(ctx.llm, 'prepareCall').mockRejectedValueOnce(Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' }))
  vi.spyOn(ctx.llm, 'stream').mockImplementationOnce(() => {
    streamSpy()
    return (async function * () {
      yield { type: 'text-delta', index: 0, text: 'fallback-ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })
  const fallbackRes = await tryBackgroundText(ctx, agent, 'bg prompt', signal(), {
    ledger,
    window: 'try-bg-win',
    creditId: 'try-bg-fallback',
  })
  expect(fallbackRes).toBe('fallback-ok')
  expect(streamSpy).toHaveBeenCalledTimes(1)
  expect(ledger.getBudgetSnapshot('try-bg-win').windows[0]).toMatchObject({
    granted: bgCost,
    used: bgCost,
    remaining: 0,
  })
})
