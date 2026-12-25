import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineContentToolFixture, type ToolExecutionResult, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import type { AttentionGateEscalationRecord } from '../src/index.ts'

function textContent(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

async function createMandateHarness(options: { readonly locale?: 'zh' | 'en' } = {}) {
  const workspaceRoot = resolve('/workspace/avenlo-mandate-demo')
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-mandate-'))
  const ctx = new Context()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dshHome, { recursive: true, force: true })
  })

  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  provideWorkingDirectoryFixture(ctx, workspaceRoot)
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)

  let approveConfirmations = true
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map((question: AskUserQuestionItem) => ({
      id: question.id,
      selected: [
        approveConfirmations
          ? (question.options?.[0]?.label ?? practice.KEEP_BOUNDARY_LABEL)
          : practice.KEEP_BOUNDARY_LABEL,
      ],
    })),
  }))

  const executedCalls: Array<{ readonly tool: string; readonly agentId: string }> = []
  for (const toolName of ['read', 'avenlo_observe_capture', 'avenlo_kb_search']) {
    ctx.tools.register(defineContentToolFixture({
      name: toolName,
      description: `fixture ${toolName}`,
      parameters: {},
      execute: (_args, exec) => {
        executedCalls.push({ tool: toolName, agentId: exec.agent?.id ?? 'none' })
        return Promise.resolve([{ type: 'text', text: `ok:${toolName}` }])
      },
    }))
  }

  await ctx.plugin(practice, {
    dshHome,
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  })
  await mountAgentLoopTestHarness(ctx)

  const rootSessionId = SessionId('mandate-root-1')
  const { agent: rootAgent } = await ctx.agents.create({
    sessionId: rootSessionId,
    meta: { cwd: workspaceRoot },
    agentOptions: { provider: 'mock', model: 'mock' },
  })

  const secondRootSessionId = SessionId('mandate-root-2')
  const { agent: secondRootAgent } = await ctx.agents.create({
    sessionId: secondRootSessionId,
    meta: { cwd: workspaceRoot },
    agentOptions: { provider: 'mock', model: 'mock' },
  })

  let subSeq = 0
  const createSubagent = async (parentSession: SessionId = rootSessionId, depth = 1) => {
    subSeq += 1
    const subId = SessionId(`mandate-sub-${subSeq}`)
    const { agent } = await ctx.agents.create({
      sessionId: subId,
      meta: {
        cwd: workspaceRoot,
        parentSession,
        origin: 'subagent',
        delegationDepth: depth,
      },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    return agent
  }

  let callSeq = 0
  const invokeTool = (agent: typeof rootAgent, name: string, args: Record<string, unknown> = {}) => {
    callSeq += 1
    return ctx.tools.execute({
      callId: ToolCallId(`mandate-call-${callSeq}`),
      name,
      arguments: args,
      agent,
      signal: new AbortController().signal,
    })
  }

  return {
    ctx,
    workspaceRoot,
    dshHome,
    rootSessionId,
    rootAgent,
    secondRootSessionId,
    secondRootAgent,
    executedCalls,
    createSubagent,
    invokeTool,
    setApproveConfirmations(value: boolean) {
      approveConfirmations = value
    },
  }
}

describe('Phase 1A: PolicyRevision tracking and three-stage subagent TaskMandate recheck', () => {
  it('emits read-only avenlo/practice-boundary-changed on committed protect, relax, grantAllowPath, and clear', async () => {
    const h = await createMandateHarness()
    const observed: Array<{ readonly sessionId: string }> = []
    h.ctx.on('avenlo/practice-boundary-changed', (payload) => {
      observed.push(payload)
    })

    // 1. protect (free -> protected-core)
    const protectRes = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
    })
    expect(protectRes.isError).toBe(false)
    expect(observed).toEqual([{ sessionId: h.rootSessionId }])

    // 2. relax (add allowGlobs via protect)
    const relaxRes = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['src/core/helper.ts'],
    })
    expect(relaxRes.isError).toBe(false)
    expect(observed).toHaveLength(2)

    // 3. rejected clear must NOT emit
    h.setApproveConfirmations(false)
    const deniedClear = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'clear',
    })
    expect(deniedClear.isError).toBe(true)
    expect(observed).toHaveLength(2)

    // 4. approved clear emits
    h.setApproveConfirmations(true)
    const clearRes = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'clear',
    })
    expect(clearRes.isError).toBe(false)
    expect(observed).toHaveLength(3)

    // 5. idempotent clear when already free does NOT emit
    const idempotentClear = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'clear',
    })
    expect(idempotentClear.isError).toBe(false)
    expect(observed).toHaveLength(3)
  })

  it('tracks 4-domain PolicyRevisionVector per rootSessionId and isolates cross-session revisions', () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    const tracker = new practice.PolicyRevisionTracker()
    const unbind = tracker.bindEvents(ctx)
    cleanups.push(async () => { unbind(); tracker.dispose() })

    const s1 = SessionId('root-a')
    const s2 = SessionId('root-b')
    const initial = tracker.snapshot(s1)
    expect(initial).toEqual({ practice: 0, observation: 0, knowledge: 0, silent: 0 })
    expect(Object.isFrozen(initial)).toBe(true)

    ctx.emit('avenlo/practice-boundary-changed', { sessionId: s1 })
    ctx.emit('avenlo/observation-consent-changed', { sessionId: s1, controlGeneration: 1, reason: 'control-revoked' })
    ctx.emit('avenlo/knowledge-revision-changed', { reason: 'document-replaced' })
    ctx.emit('avenlo/panic-silent', true)
    ctx.emit('avenlo/silent-changed', false)

    expect(tracker.snapshot(s1)).toEqual({
      practice: 1,
      observation: 1,
      knowledge: 1,
      silent: 2,
    })
    // s2 only receives global knowledge & silent increments, not s1's practice/observation.
    expect(tracker.snapshot(s2)).toEqual({
      practice: 0,
      observation: 0,
      knowledge: 1,
      silent: 2,
    })

    // Global observation revocation (empty sessionId) advances all sessions.
    ctx.emit('avenlo/observation-consent-changed', { sessionId: '', controlGeneration: 2, reason: 'session-revoked' })
    expect(tracker.snapshot(s1).observation).toBe(2)
    expect(tracker.snapshot(s2).observation).toBe(1)
  })

  it('issues immutable TaskMandate for subagents (including nested grandchildren) and skips root agents', async () => {
    const h = await createMandateHarness()
    const tracker = new practice.PolicyRevisionTracker()
    tracker.bumpPractice(h.rootSessionId)
    tracker.bumpSilent()
    const registry = new practice.TaskMandateRegistry(h.ctx, tracker)

    expect(registry.issueForSubagent(h.rootAgent)).toBeUndefined()

    const child = await h.createSubagent(h.rootSessionId, 1)
    const grandChild = await h.createSubagent(child.session.id, 2)

    const childMandate = registry.issueForSubagent(child)
    const grandMandate = registry.issueForSubagent(grandChild)

    expect(childMandate).toBeDefined()
    expect(Object.isFrozen(childMandate)).toBe(true)
    expect(Object.isFrozen(childMandate?.revisionSnapshot)).toBe(true)
    expect(childMandate?.rootSessionId).toBe(h.rootSessionId)
    expect(childMandate?.revisionSnapshot).toEqual({
      practice: 1,
      observation: 0,
      knowledge: 0,
      silent: 1,
    })
    expect(grandMandate?.rootSessionId).toBe(h.rootSessionId)
    expect(grandMandate?.mandateId).not.toBe(childMandate?.mandateId)
  })

  it('blocks stale subagents at initial stage across practice, observation, knowledge, and silent without affecting root sessions', async () => {
    const h = await createMandateHarness()
    const sub1 = await h.createSubagent(h.rootSessionId, 1)
    const subOtherRoot = await h.createSubagent(h.secondRootSessionId, 1)

    // Before any policy revision change, sub1 can run all tools.
    expect((await h.invokeTool(sub1, 'read')).isError).toBe(false)
    expect((await h.invokeTool(sub1, 'avenlo_observe_capture')).isError).toBe(false)
    expect((await h.invokeTool(sub1, 'avenlo_kb_search')).isError).toBe(false)
    expect(h.executedCalls).toHaveLength(3)

    // 1. observation consent change for root-1 blocks ONLY avenlo_observe_* on sub1.
    h.ctx.emit('avenlo/observation-consent-changed', {
      sessionId: h.rootSessionId,
      controlGeneration: 1,
      reason: 'control-revoked',
    })
    const obsDenied = await h.invokeTool(sub1, 'avenlo_observe_capture')
    expect(obsDenied.isError).toBe(true)
    expect(textContent(obsDenied)).toContain('observation')
    expect(textContent(obsDenied)).toContain('主会话重新核验授权')
    // read and avenlo_kb_search on sub1, plus avenlo_observe_capture on another root's subagent, remain allowed.
    expect((await h.invokeTool(sub1, 'read')).isError).toBe(false)
    expect((await h.invokeTool(sub1, 'avenlo_kb_search')).isError).toBe(false)
    expect((await h.invokeTool(subOtherRoot, 'avenlo_observe_capture')).isError).toBe(false)

    // 2. knowledge revision change blocks ONLY avenlo_kb_* on existing subagents.
    h.ctx.emit('avenlo/knowledge-revision-changed', { reason: 'document-replaced' })
    const kbDenied = await h.invokeTool(sub1, 'avenlo_kb_search')
    expect(kbDenied.isError).toBe(true)
    expect(textContent(kbDenied)).toContain('knowledge')
    expect((await h.invokeTool(sub1, 'read')).isError).toBe(false)

    // 3. practice boundary change on root-1 blocks ALL tools on sub1, but NOT on subOtherRoot.
    const protectRes = await h.invokeTool(h.rootAgent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
    })
    expect(protectRes.isError).toBe(false)
    const practiceDenied = await h.invokeTool(sub1, 'read')
    expect(practiceDenied.isError).toBe(true)
    expect(textContent(practiceDenied)).toContain('practice')
    expect((await h.invokeTool(subOtherRoot, 'read')).isError).toBe(false)

    // 4. global silent change blocks ALL existing subagents across roots.
    h.ctx.emit('avenlo/panic-silent', true)
    const silentDenied = await h.invokeTool(subOtherRoot, 'read')
    expect(silentDenied.isError).toBe(true)
    expect(textContent(silentDenied)).toContain('silent')

    // 5. Ordinary root sessions are NEVER blocked by subagent TaskMandate guard.
    expect((await h.invokeTool(h.rootAgent, 'read')).isError).toBe(false)
    expect((await h.invokeTool(h.rootAgent, 'avenlo_observe_capture')).isError).toBe(false)
    expect((await h.invokeTool(h.rootAgent, 'avenlo_kb_search')).isError).toBe(false)

    // 6. A newly spawned subagent after all changes receives a fresh mandate and succeeds.
    const freshSub = await h.createSubagent(h.rootSessionId, 1)
    expect((await h.invokeTool(freshSub, 'read')).isError).toBe(false)
    expect((await h.invokeTool(freshSub, 'avenlo_observe_capture')).isError).toBe(false)
    expect((await h.invokeTool(freshSub, 'avenlo_kb_search')).isError).toBe(false)
  })

  it('blocks stale subagent at dispatch stage when policy changes after initial check but before tool body runs', async () => {
    const h = await createMandateHarness()
    const sub = await h.createSubagent(h.rootSessionId, 1)
    let bodyRan = false

    h.ctx.tools.register(defineContentToolFixture({
      name: 'dispatch_probe',
      description: 'probes dispatch stage recheck',
      parameters: {},
      execute: () => {
        bodyRan = true
        return Promise.resolve([{ type: 'text', text: 'dispatched' }])
      },
    }))

    // Mutate silent revision inside tools/execute middleware (runs after initial guard, before dispatchToolBody).
    const offMiddleware = h.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'dispatch_probe') {
        h.ctx.emit('avenlo/silent-changed', true)
      }
      return next()
    }, { global: true })
    cleanups.push(async () => { offMiddleware() })

    const res = await h.invokeTool(sub, 'dispatch_probe')
    expect(bodyRan).toBe(false)
    expect(res.isError).toBe(true)
    expect(textContent(res)).toContain('silent')
  })

  it('flags output stage read-only via recheckBeforeOutput when policy changes mid-execution', async () => {
    const h = await createMandateHarness()
    const sub = await h.createSubagent(h.rootSessionId, 1)
    const readOnlyStates: { before?: boolean; after?: boolean } = {}

    h.ctx.tools.register(defineContentToolFixture({
      name: 'avenlo_observe_stream',
      description: 'checks isReadOnly before and after mid-flight observation consent change',
      parameters: {},
      execute: (_args, exec) => {
        readOnlyStates.before = h.ctx.tools.isReadOnly(exec)
        h.ctx.emit('avenlo/observation-consent-changed', {
          sessionId: h.rootSessionId,
          controlGeneration: 1,
          reason: 'control-revoked',
        })
        readOnlyStates.after = h.ctx.tools.isReadOnly(exec)
        return Promise.resolve([{ type: 'text', text: 'checked' }])
      },
    }))

    const res = await h.invokeTool(sub, 'avenlo_observe_stream')
    expect(res.isError).toBe(false)
    expect(readOnlyStates.before).toBe(false)
    expect(readOnlyStates.after).toBe(true)
  })

  it('captures all 5 cross-plugin policy revision events emitted from sibling/child fibers via global listeners', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    const tracker = new practice.PolicyRevisionTracker()
    cleanups.push(async () => { tracker.dispose() })

    await ctx.plugin((listenerCtx) => {
      listenerCtx.effect(() => tracker.bindEvents(listenerCtx))
    })

    const s1 = SessionId('fiber-root-1')
    const s2 = SessionId('fiber-root-2')

    await ctx.plugin((emitterCtx) => {
      emitterCtx.emit('avenlo/practice-boundary-changed', { sessionId: s1 })
      emitterCtx.emit('avenlo/observation-consent-changed', {
        sessionId: s1,
        controlGeneration: 1,
        reason: 'control-revoked',
      })
      emitterCtx.emit('avenlo/knowledge-revision-changed', {
        workspaceId: 'ws-1',
        reason: 'document-replaced',
      })
      emitterCtx.emit('avenlo/panic-silent', true)
      emitterCtx.emit('avenlo/silent-changed', false)
    })

    expect(tracker.snapshot(s1)).toEqual({
      practice: 1,
      observation: 1,
      knowledge: 1,
      silent: 2,
    })
    expect(tracker.snapshot(s2)).toEqual({
      practice: 0,
      observation: 0,
      knowledge: 1,
      silent: 2,
    })
  })

  it('delivers escalation payload to optional avenloAttentionGate.raiseEscalation on denial and tolerates gate failures', async () => {
    const h = await createMandateHarness()
    const sub = await h.createSubagent(h.rootSessionId, 1)
    const escalations: AttentionGateEscalationRecord[] = []

    const raiseEscalation = vi.fn((item: AttentionGateEscalationRecord) => {
      escalations.push(item)
      return {
        id: 'esc-1',
        sessionId: item.sessionId,
        kind: item.kind,
        dedupeKey: item.dedupeKey,
        title: item.title,
        detail: item.detail,
        severity: item.severity,
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        occurrences: 1,
        suspended: false,
        metadata: item.metadata,
      }
    })
    const provideService = (name: string): void => {
      const fn: unknown = Reflect.get(h.ctx, 'provide')
      if (typeof fn === 'function') Reflect.apply(fn, h.ctx, [name])
    }
    const setService = (name: string, value: unknown): void => {
      const fn: unknown = Reflect.get(h.ctx, 'set')
      if (typeof fn === 'function') Reflect.apply(fn, h.ctx, [name, value])
    }
    provideService('avenloAttentionGate')
    setService('avenloAttentionGate', { raiseEscalation })

    h.ctx.emit('avenlo/panic-silent', true)
    const denied = await h.invokeTool(sub, 'read')
    expect(denied.isError).toBe(true)
    expect(raiseEscalation).toHaveBeenCalledTimes(1)
    expect(escalations[0]).toMatchObject({
      sessionId: h.rootSessionId,
      kind: 'mandate-stale',
      severity: 'warning',
      metadata: {
        source: 'avenlo-practice',
        subagentSessionId: sub.session.id,
        toolName: 'read',
        staleDomains: ['silent'],
      },
    })
    expect(typeof escalations[0]?.createdAt).toBe('number')
    expect(Number.isFinite(escalations[0]?.createdAt)).toBe(true)
    expect(escalations[0]?.title).toContain('read')
    expect(escalations[0]?.detail).toContain('silent')
    expect(escalations[0]?.metadata.mandateId).toBeTruthy()
    expect(escalations[0]?.dedupeKey).toBe(`mandate:${escalations[0]?.metadata.mandateId}:read`)

    // Even if avenloAttentionGate throws synchronously or rejects, guard denial must still succeed cleanly.
    setService('avenloAttentionGate', {
      raiseEscalation: () => { throw new Error('gate exploded') },
    })
    const deniedWithSyncThrow = await h.invokeTool(sub, 'read')
    expect(deniedWithSyncThrow.isError).toBe(true)
    expect(textContent(deniedWithSyncThrow)).toContain('silent')

    setService('avenloAttentionGate', {
      raiseEscalation: () => Promise.reject(new Error('gate async failure')),
    })
    const deniedWithAsyncReject = await h.invokeTool(sub, 'read')
    expect(deniedWithAsyncReject.isError).toBe(true)
  })

  it('clears disposed mandate tombstone on reopenSession so reopened historical sessions block stale subagents', async () => {
    const h = await createMandateHarness()
    const reopenId = SessionId('mandate-reopen-root')
    const firstRoot = await h.ctx.agents.create({
      sessionId: reopenId,
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const firstSub = await h.createSubagent(reopenId, 1)
    expect((await h.invokeTool(firstSub, 'read')).isError).toBe(false)

    // Dispose the first root session -> records reopenId in disposedMandateSessions.
    await firstRoot.dispose()

    // Reopen the exact same SessionId -> restoreSession calls reopenSession(reopenId).
    const reopenedRoot = await h.ctx.agents.create({
      sessionId: reopenId,
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const subPractice = await h.createSubagent(reopenId, 1)
    const subSilent = await h.createSubagent(reopenId, 1)
    expect((await h.invokeTool(subPractice, 'read')).isError).toBe(false)

    // 1. Practice boundary change on reopened root blocks stale subPractice.
    const protectRes = await h.invokeTool(reopenedRoot.agent, practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
    })
    expect(protectRes.isError).toBe(false)
    const practiceDenied = await h.invokeTool(subPractice, 'read')
    expect(practiceDenied.isError).toBe(true)
    expect(textContent(practiceDenied)).toContain('practice')

    // 2. Global panic-silent blocks stale subSilent on reopened root too.
    h.ctx.emit('avenlo/panic-silent', true)
    const silentDenied = await h.invokeTool(subSilent, 'read')
    expect(silentDenied.isError).toBe(true)
    expect(textContent(silentDenied)).toContain('silent')

    await reopenedRoot.dispose()
  })

  it('revokes all subagent mandates on root session disposal so stale mandates never resurrect after 4,096+ disposed-session evictions', async () => {
    const h = await createMandateHarness({ locale: 'en' })
    const tracker = new practice.PolicyRevisionTracker()
    const registry = new practice.TaskMandateRegistry(h.ctx, tracker)
    const guard = practice.createMandateToolGuard(h.ctx, tracker, registry, 'en')
    cleanups.push(async () => { tracker.dispose() })

    const victimRootId = SessionId('mandate-evict-victim')
    const victimRoot = await h.ctx.agents.create({
      sessionId: victimRootId,
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const victimChild = await h.createSubagent(victimRootId, 1)
    const victimGrandchild = await h.createSubagent(victimChild.session.id, 2)
    const survivorChild = await h.createSubagent(h.secondRootSessionId, 1)

    expect(registry.issueForSubagent(victimChild)).toBeDefined()
    expect(registry.issueForSubagent(victimGrandchild)).toBeDefined()
    expect(registry.issueForSubagent(survivorChild)).toBeDefined()

    // 1. Disposing victimRoot via tracker.deleteSession revokes all subagent mandates for victimRootId immediately.
    tracker.deleteSession(victimRootId)
    expect(registry.get(victimChild.session.id)).toBeUndefined()
    expect(registry.get(victimGrandchild.session.id)).toBeUndefined()
    expect(registry.get(survivorChild.session.id)).toBeDefined()

    // 2. Churn 4,200 other disposed sessions (> 4,096 bounded set cap) to evict victimRootId from disposedMandateSessions.
    for (let i = 0; i < 4_200; i += 1) {
      const churnId = SessionId(`mandate-churn-${String(i)}`)
      tracker.noteMandateIssued(churnId)
      tracker.deleteSession(churnId)
    }
    expect(tracker.snapshot(victimRootId)).toEqual({ practice: 0, observation: 0, knowledge: 0, silent: 0 })

    // Even after tombstone eviction, stale child & grandchild mandates MUST NEVER resurrect in createMandateToolGuard.
    const makeExec = (agent: typeof victimChild) => {
      const callId = ToolCallId('evict-probe')
      return {
        callId,
        rootCallId: callId,
        token: Symbol('evict-probe') as ToolExecutionToken,
        name: 'read',
        arguments: {},
        agent,
        signal: new AbortController().signal,
      }
    }
    expect(guard(makeExec(victimChild), undefined)).toContain('missing a valid TaskMandate')
    expect(guard(makeExec(victimGrandchild), undefined)).toContain('missing a valid TaskMandate')
    expect(guard(makeExec(survivorChild), undefined)).toBeUndefined()

    // 3. End-to-end plugin teardownRootSession: disposing & reopening victimRoot keeps prior subagents blocked fail-closed.
    await victimRoot.dispose()
    const reopened = await h.ctx.agents.create({
      sessionId: victimRootId,
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const staleChildRes = await h.invokeTool(victimChild, 'read')
    expect(staleChildRes.isError).toBe(true)
    expect(textContent(staleChildRes)).toContain('missing a valid TaskMandate')
    const staleGrandRes = await h.invokeTool(victimGrandchild, 'read')
    expect(staleGrandRes.isError).toBe(true)
    expect(textContent(staleGrandRes)).toContain('missing a valid TaskMandate')

    // Newly spawned subagent under the reopened root and unrelated active root's subagent both succeed.
    const freshChild = await h.createSubagent(victimRootId, 1)
    expect((await h.invokeTool(freshChild, 'read')).isError).toBe(false)
    expect((await h.invokeTool(survivorChild, 'read')).isError).toBe(false)
    await reopened.dispose()
  })

  it('refuses to issue an immortal MAX_SAFE_INTEGER mandate to a racing subagent under a disposed root and normalizes snapshot keys', async () => {
    const h = await createMandateHarness({ locale: 'en' })
    const tracker = new practice.PolicyRevisionTracker()
    const registry = new practice.TaskMandateRegistry(h.ctx, tracker)
    const guard = practice.createMandateToolGuard(h.ctx, tracker, registry, 'en')
    cleanups.push(async () => { tracker.dispose() })

    const racingRootId = SessionId('mandate-disposed-race')
    const racingRoot = await h.ctx.agents.create({
      sessionId: racingRootId,
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const initialSub = await h.createSubagent(racingRootId, 1)
    const racingSub = await h.createSubagent(racingRootId, 1)

    expect(registry.issueForSubagent(initialSub)).toBeDefined()
    tracker.deleteSession(racingRootId)
    expect(tracker.isDisposed(racingRootId)).toBe(true)

    // Racing subagent spawning under an already-disposed root MUST receive undefined (fail-closed),
    // never an immortal Number.MAX_SAFE_INTEGER mandate.
    expect(registry.issueForSubagent(racingSub)).toBeUndefined()
    expect(registry.get(racingSub.session.id)).toBeUndefined()

    const callId = ToolCallId('disposed-race-probe')
    expect(guard({
      callId,
      rootCallId: callId,
      token: Symbol('disposed-race-probe') as ToolExecutionToken,
      name: 'read',
      arguments: {},
      agent: racingSub,
      signal: new AbortController().signal,
    }, undefined)).toContain('missing a valid TaskMandate')

    // Defense in depth: findStaleMandateDomains still flags MAX_SAFE_INTEGER disposed snapshots as stale.
    const maxedVector = Object.freeze({
      practice: Number.MAX_SAFE_INTEGER,
      observation: Number.MAX_SAFE_INTEGER,
      knowledge: Number.MAX_SAFE_INTEGER,
      silent: Number.MAX_SAFE_INTEGER,
    })
    expect(practice.findStaleMandateDomains('read', {
      mandateId: 'synthetic',
      rootSessionId: racingRootId,
      revisionSnapshot: maxedVector,
      createdAt: new Date().toISOString(),
    }, maxedVector)).toEqual(['practice', 'silent'])

    // Whitespace-padded sessionId normalizes identically across bumpPractice, snapshot, deleteSession, isDisposed, and reopenSession.
    tracker.bumpPractice(' padded-root ')
    expect(tracker.snapshot('padded-root').practice).toBe(1)
    expect(tracker.snapshot(' padded-root ').practice).toBe(1)
    tracker.noteMandateIssued(' padded-root ')
    tracker.deleteSession('padded-root')
    expect(tracker.isDisposed(' padded-root ')).toBe(true)
    expect(tracker.snapshot(' padded-root ').practice).toBe(Number.MAX_SAFE_INTEGER)
    tracker.reopenSession(' padded-root ')
    expect(tracker.isDisposed('padded-root')).toBe(false)
    expect(tracker.snapshot(' padded-root ').practice).toBe(0)

    await racingRoot.dispose()
  })

  it('invalidates avenlo_browser_* tools when the observation policy revision advances', () => {
    const mandate = {
      mandateId: 'browser-mandate',
      rootSessionId: SessionId('browser-root'),
      revisionSnapshot: { practice: 1, observation: 2, knowledge: 0, silent: 0 },
      createdAt: new Date().toISOString(),
    }
    expect(practice.findStaleMandateDomains('avenlo_browser_click', mandate, {
      practice: 1, observation: 3, knowledge: 0, silent: 0,
    })).toEqual(['observation'])
    expect(practice.findStaleMandateDomains('avenlo_browser_navigate', mandate, {
      practice: 1, observation: 2, knowledge: 0, silent: 0,
    })).toEqual([])
    expect(practice.findStaleMandateDomains('read', mandate, {
      practice: 1, observation: 3, knowledge: 0, silent: 0,
    })).toEqual([])
  })
})
