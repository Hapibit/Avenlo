import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryHost } from '../src/approval.ts'
import { MemoryUiRemote } from '../src/remote.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { registerMemoryTools } from '../src/tools.ts'
import { executeSingleTool } from './memory-test-helpers.ts'

const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function createRemoteFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-mem-uifix-'))
  disposers.push(async () => {
    closeRuntimeDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-mem-uifix-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('uifix-root-session'))
  const wsId = WorkspaceId('ws-uifix-1')
  ctx.provide('workspaceRegistry', {
    list: () => [{ id: wsId, sessionIds: [agent.session.id] }],
  } as never)

  const lifetime = new AbortController()
  disposers.push(async () => { lifetime.abort() })
  const store = await MemoryStore.open(directory)
  const host = new MemoryHost(store, async () => { throw new Error('unexpected question') })
  new MemoryUiRemote(ctx, store, host, lifetime.signal)

  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'ownerOverview', args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: 'uifix-owner-peer' as PeerId,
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
  return { remote, store, host, agent, ctx, wsId, lifetime }
}

const signal = () => new AbortController().signal

describe('F-04: YYYY-MM-DD expiry normalization across Host boundaries', () => {
  it('normalizes 2026-12-31 to local end-of-day ISO across remember, correct, and owner commands without throwing', async () => {
    const { remote, agent } = await createRemoteFixture()
    const expectedIso = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()

    // 1. Session remember with YYYY-MM-DD
    const sessionWrite = await remote.remember(
      agent,
      '本次冲刺测试使用本地模拟接口',
      'user_fact',
      'session',
      '2026-12-31',
      signal(),
    )
    expect('cancelled' in sessionWrite).toBe(false)
    if ('cancelled' in sessionWrite) return
    expect(sessionWrite.record?.expiresAt).toBe(expectedIso)

    // 2. Session correct with YYYY-MM-DD
    const nextExpectedIso = new Date(2027, 0, 15, 23, 59, 59, 999).toISOString()
    const corrected = await remote.correct(
      agent,
      sessionWrite.record!.id,
      '本次冲刺测试使用本地模拟接口（更新）',
      '2027-01-15',
      signal(),
    )
    expect('cancelled' in corrected).toBe(false)
    if ('cancelled' in corrected) return
    expect(corrected.record?.expiresAt).toBe(nextExpectedIso)

    // 3. Owner prepareOwner + commitOwner with YYYY-MM-DD
    const plan = await remote.prepareOwner({
      kind: 'remember',
      category: 'user_fact',
      text: '年底前完成文档归档',
      scope: { kind: 'global' },
      expiresAt: '2026-12-31',
    }, signal())
    const committed = await remote.commitOwner(plan.id, signal())
    expect(committed.write?.record?.expiresAt).toBe(expectedIso)
  })

  it('rejects impossible calendar dates such as 2026-02-31', async () => {
    const { remote, agent } = await createRemoteFixture()
    await expect(
      remote.remember(agent, '非法日期测试条目', 'user_fact', 'session', '2026-02-31', signal()),
    ).rejects.toThrow(/ISO/u)
  })
})

describe('F-05: Host backup import preserves full metadata with strict boundary validation', () => {
  it('round-trips domain, kind, topic, tags, pinned, and expiresAt via importOwnerMemory and importMemory', async () => {
    const { remote, agent, wsId } = await createRemoteFixture()
    const expiresAt = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()

    // Owner-scoped import with full metadata + pinned
    const ownerImported = await remote.importOwnerMemory({
      text: '定积分换元时必须同步变换积分上下限',
      category: 'user_fact',
      scope: { kind: 'global' },
      domain: 'study',
      kind: 'mistake',
      topic: '微积分换元',
      tags: ['calculus', 'substitution'],
      pinned: true,
      expiresAt,
    }, signal())
    expect('cancelled' in ownerImported).toBe(false)
    if ('cancelled' in ownerImported) return
    const ownerRecord = ownerImported.record
    expect(ownerRecord).toBeDefined()
    expect(ownerRecord?.domain).toBe('study')
    expect(ownerRecord?.kind).toBe('mistake')
    expect(ownerRecord?.topic).toBe('微积分换元')
    expect(ownerRecord?.tags).toEqual(['calculus', 'substitution'])
    expect(ownerRecord?.expiresAt).toBe(expiresAt)

    const overview = await remote.ownerOverview('all', 0, 0, 0, 0, signal())
    const pref = overview.preferences?.find(item => item.factId === ownerRecord!.factId)
    expect(pref?.pinned).toBe(true)

    // Session-scoped import with workspace scope + full metadata + pinned
    const sessionImported = await remote.importMemory(agent, {
      text: '本项目后端构建严格使用 pnpm --frozen-lockfile',
      category: 'user_fact',
      scopeKind: 'workspace',
      domain: 'project',
      kind: 'convention',
      topic: 'build-pipeline',
      tags: ['pnpm', 'ci'],
      pinned: true,
      expiresAt: '2026-12-31',
    }, signal())
    expect('cancelled' in sessionImported).toBe(false)
    if ('cancelled' in sessionImported) return
    const wsRecord = sessionImported.record
    expect(wsRecord).toBeDefined()
    expect(wsRecord?.scope).toEqual({ kind: 'workspace', workspaceId: wsId })
    expect(wsRecord?.domain).toBe('project')
    expect(wsRecord?.kind).toBe('convention')
    expect(wsRecord?.topic).toBe('build-pipeline')
    expect(wsRecord?.tags).toEqual(['pnpm', 'ci'])
    expect(wsRecord?.expiresAt).toBe(expiresAt)

    const sessionView = await remote.overview(agent, 0, 0, 0, 0, signal())
    const wsPref = sessionView.preferences?.find(item => item.factId === wsRecord!.factId)
    expect(wsPref?.pinned).toBe(true)
  })

  it('rejects malformed domain, kind, pinned, or secret-bearing metadata at Host import boundary', async () => {
    const { remote } = await createRemoteFixture()
    await expect(remote.importOwnerMemory({
      text: '合法正文',
      category: 'user_fact',
      scope: { kind: 'global' },
      domain: 'invalid_domain' as never,
    }, signal())).rejects.toThrow(/domain/u)

    await expect(remote.importOwnerMemory({
      text: '合法正文',
      category: 'user_fact',
      scope: { kind: 'global' },
      kind: 'invalid_kind' as never,
    }, signal())).rejects.toThrow(/kind/u)

    await expect(remote.importOwnerMemory({
      text: '合法正文',
      category: 'user_fact',
      scope: { kind: 'global' },
      pinned: 'yes' as never,
    }, signal())).rejects.toThrow(/pinned/u)

    await expect(remote.importOwnerMemory({
      text: '合法正文',
      category: 'user_fact',
      scope: { kind: 'global' },
      expiresAt: 'not-a-date',
    }, signal())).rejects.toThrow(/ISO/u)
  })
})

describe('F-08a: study mastery downgrade keeps tool output valid JSON with notice/degradedReason', () => {
  it('returns valid JSON with notice and degradedReason inside the object when study mastery=mastered is downgraded', async () => {
    const { store, host, agent, lifetime } = await createRemoteFixture()
    const callId = ToolCallId('call-study-downgrade-1')
    const toolArgs = {
      category: 'user_fact',
      text: '拉格朗日中值定理的证明步骤',
      detail: '用户表示已掌握拉格朗日中值定理的证明步骤',
      nature: 'reported',
      domain: 'study',
      kind: 'template',
      mastery: 'mastered',
    }
    const userText = '我已经完全掌握了拉格朗日中值定理的证明步骤，记下来吧'
    const turnStart = agent.session.append('turn/start', { turn: 1 })
    const userMsg = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user', rpcId: 'rpc-study-1' },
    }), { surfaceOp: 'append' })
    const toolCall = agent.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name: 'avenlo_memory_remember',
      arguments: JSON.stringify(toolArgs),
    })
    const events = [turnStart, userMsg, toolCall]
    const unregister = registerMemoryTools(agent, store, host, lifetime.signal, async () => ({
      events,
      [Symbol.dispose]() {},
    }))
    disposers.push(async () => { unregister() })

    const out = await executeSingleTool(agent.ctx, {
      name: 'avenlo_memory_remember',
      arguments: toolArgs,
      agent,
      callId,
      signal: signal(),
    })

    const firstText = out.content.find((b): b is { type: 'text'; text: string } => b.type === 'text')?.text ?? ''
    expect(out.isError, firstText).toBe(false)
    expect(firstText.length).toBeGreaterThan(0)
    // Must be strictly valid JSON (no trailing Chinese text outside the JSON object)
    const parsed = JSON.parse(firstText) as {
      state?: string
      record?: { id?: string; mastery?: string }
      notice?: string
      degradedReason?: string
    }
    expect(parsed.state).toBe('active')
    expect(parsed.record?.id).toBeTruthy()
    expect(parsed.record?.mastery).toBe('reviewing')
    expect(parsed.notice).toContain('reviewing')
    expect(parsed.degradedReason).toBe('study_mastery_requires_spaced_review')
  })
})

describe('J2 P2-1: remote.correct preserves structured metadata from the replaced record', () => {
  it('keeps domain, kind, topic, tags, and anchoredPaths on remote.correct', async () => {
    const { remote, agent } = await createRemoteFixture()
    const imported = await remote.importMemory(agent, {
      text: '认证守卫入口位于 packages/auth/src/guard.ts',
      category: 'user_fact',
      scopeKind: 'workspace',
      domain: 'project',
      kind: 'convention',
      topic: 'auth-guard',
      tags: ['auth', 'security'],
    }, signal())
    expect('cancelled' in imported).toBe(false)
    if ('cancelled' in imported) return
    const original = imported.record!
    expect(original.anchoredPaths).toEqual(['packages/auth/src/guard.ts'])

    const corrected = await remote.correct(
      agent,
      original.id,
      '认证守卫改为统一校验短期 JWT 签名',
      undefined,
      signal(),
    )
    expect('cancelled' in corrected).toBe(false)
    if ('cancelled' in corrected) return
    expect(corrected.record?.domain).toBe('project')
    expect(corrected.record?.kind).toBe('convention')
    expect(corrected.record?.topic).toBe('auth-guard')
    expect(corrected.record?.tags).toEqual(['auth', 'security'])
    expect(corrected.record?.anchoredPaths).toEqual(['packages/auth/src/guard.ts'])
  })
})

describe('R2-J2 P1/P2: remote.changeScope preserves and shallow-copies structured metadata', () => {
  it('keeps domain, kind, topic, tags, globs, artifactRef, and anchoredPaths without sharing mutable arrays', async () => {
    const { remote, store, agent, wsId } = await createRemoteFixture()
    const seed = await store.remember({
      category: 'user_fact',
      text: '路由限流策略入口位于 src/gateway/rate-limit.ts',
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      topic: 'rate-limit',
      tags: ['gateway', 'quota'],
      globs: ['src/gateway/**'],
      artifactRef: 'notes/rate-limit.md',
      anchoredPaths: ['src/gateway/rate-limit.ts'],
      source: { sessionId: agent.session.id, seqs: [1], detail: 'seed', nature: 'reported' },
    }, { sessionId: agent.session.id, workspaceId: wsId })
    const original = seed.record
    expect(original).toBeDefined()
    if (original === undefined) return

    const oldTags = original.tags as string[]
    const oldGlobs = original.globs as string[]
    const oldAnchored = original.anchoredPaths as string[]
    const correctSpy = vi.spyOn(store, 'correct')

    const changed = await remote.changeScope(agent, original.id, 'session', signal())
    expect('cancelled' in changed).toBe(false)
    if ('cancelled' in changed) return

    const passedProposal = correctSpy.mock.calls[0]?.[0]
    expect(passedProposal).toBeDefined()
    expect(passedProposal?.tags).toEqual(['gateway', 'quota'])
    expect(passedProposal?.globs).toEqual(['src/gateway/**'])
    expect(passedProposal?.anchoredPaths).toEqual(['src/gateway/rate-limit.ts'])
    expect(passedProposal?.tags).not.toBe(oldTags)
    expect(passedProposal?.globs).not.toBe(oldGlobs)
    expect(passedProposal?.anchoredPaths).not.toBe(oldAnchored)

    oldTags.push('mutated-tag')
    oldGlobs.push('mutated/**')
    oldAnchored.push('src/mutated.ts')

    expect(changed.record?.domain).toBe('project')
    expect(changed.record?.kind).toBe('convention')
    expect(changed.record?.topic).toBe('rate-limit')
    expect(changed.record?.tags).toEqual(['gateway', 'quota'])
    expect(changed.record?.globs).toEqual(['src/gateway/**'])
    expect(changed.record?.artifactRef).toBe('notes/rate-limit.md')
    expect(changed.record?.anchoredPaths).toEqual(['src/gateway/rate-limit.ts'])
  })
})
