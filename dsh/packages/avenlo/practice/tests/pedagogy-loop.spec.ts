import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture, type ToolDefinition, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import type { PedagogyTransferCheckEvent, PracticeVerifiedEvent } from '../src/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

function makeVerifiedEvent(overrides: Partial<PracticeVerifiedEvent> = {}): PracticeVerifiedEvent {
  return {
    sessionId: SessionId('pedagogy-unit-session'),
    workspaceRoot: '/workspace/demo',
    command: 'vitest run tests/solver.spec.ts',
    passed: true,
    protectedGlobs: ['src/core/**'],
    protectedPaths: ['src/core/solver.ts'],
    tamperedPaths: [],
    slots: [
      {
        filePath: 'src/core/solver.ts',
        hasMarkers: false,
        remainingHumanSlotIds: [],
        aiSlotIds: [],
        malformed: [],
      },
    ],
    remainingHumanSlotCount: 0,
    allHumanSlotsCompleted: true,
    verifiedAt: '2026-12-09T05:00:00.000Z',
    ...overrides,
  }
}

async function createPedagogyHarness(options: {
  readonly onBash?: (args: unknown) => Promise<void> | void
  readonly deferralService?: practice.OptionalPracticeToolDeferralService
} = {}) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-pedagogy-ws-'))
  cleanups.push(() => { rmSync(workspaceDir, { recursive: true, force: true }) })
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-pedagogy-home-'))
  cleanups.push(() => { rmSync(dshHome, { recursive: true, force: true }) })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  provideWorkingDirectoryFixture(ctx, workspaceDir)
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', request => Promise.resolve({
    answers: request.questions.map((question: AskUserQuestionItem) => ({
      id: question.id,
      selected: [question.id === 'avenlo-practice-protect' ? practice.CONFIRM_PROTECT_LABEL : practice.CONFIRM_CLEAR_LABEL],
    })),
  }))

  if (options.deferralService !== undefined) {
    const provider: { provide(name: string, value: unknown): void } = ctx
    provider.provide('avenloToolDeferral', options.deferralService)
  }

  ctx.tools.register(defineContentToolFixture({
    name: 'bash',
    description: 'fixture bash',
    parameters: {},
    execute: async (args) => {
      await options.onBash?.(args)
      return [{ type: 'text', text: 'ok:bash' }]
    },
  }))

  const restrictions: Array<(session: import('@deepseek-ai/dsh-session').Session) => boolean> = []
  ctx.provide('sandboxPolicy')
  ctx.set('sandboxPolicy', {
    restrictProcesses: (fn: (session: import('@deepseek-ai/dsh-session').Session) => boolean) => {
      restrictions.push(fn)
      return () => {}
    },
    requiresReadOnlyProcess: (session: import('@deepseek-ai/dsh-session').Session) => restrictions.some(fn => fn(session)),
    hasUnrestrictedProcess: () => false,
    directToolsUnderProcessRestriction: () => [],
  } as never)

  const pluginFiber = await ctx.plugin(practice, { dshHome, locale: 'zh' })
  cleanups.push(() => pluginFiber.dispose())
  await mountAgentLoopTestHarness(ctx)

  const sessionId = SessionId('pedagogy-root-1')
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: workspaceDir },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  cleanups.push(() => handle.dispose())

  let counter = 0
  const executeTool = (name: string, args: Record<string, unknown>, caller: Agent = handle.agent): Promise<ToolExecutionResult> => {
    counter += 1
    return ctx.tools.execute({
      callId: ToolCallId(`pedagogy-call-${String(counter)}`),
      name,
      arguments: args,
      signal: new AbortController().signal,
      agent: caller,
    })
  }

  const ownerContext = (method: string): Context => {
    const lifetime = new AbortController()
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPractice', method, args: {} },
      service: 'avenloPracticeUi',
      signal: lifetime.signal,
      peer: {
        id: 'owner-peer' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: lifetime.signal,
        dispose: () => Promise.resolve(),
      },
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    return ctx.extend({ invocation })
  }

  return { ctx, workspaceDir, dshHome, sessionId, agent: handle.agent, executeTool, ownerContext }
}

describe('Phase 2A: Diagnostic 4-tier scaffolding loop, transfer-check events, and tool deferral', () => {
  describe('diagnoseLearnerBlocker', () => {
    it('classifies misconception, recall_gap, syntax_friction, and overwhelmed deterministically', () => {
      const misconception = practice.diagnoseLearnerBlocker({
        recentAttempts: 1,
        consecutiveFailures: 1,
        errorSignals: ['AssertionError: expected 4 to equal 5 (off-by-one boundary)'],
      })
      expect(misconception.blocker).toBe('misconception')
      expect(misconception.recommendedMinTier).toBe(1)
      expect(misconception.evidence.length).toBeGreaterThan(0)

      const syntax = practice.diagnoseLearnerBlocker({
        recentAttempts: 1,
        consecutiveFailures: 1,
        errorSignals: ['TS2322: Type string is not assignable to type number'],
      })
      expect(syntax.blocker).toBe('syntax_friction')
      expect(syntax.recommendedMinTier).toBe(2)

      const recall = practice.diagnoseLearnerBlocker({
        recentAttempts: 0,
        confusionSignals: ['我忘了 Array.prototype.reduce 的参数顺序叫什么来着'],
      })
      expect(recall.blocker).toBe('recall_gap')
      expect(recall.recommendedMinTier).toBe(2)

      const overwhelmed = practice.diagnoseLearnerBlocker({
        recentAttempts: 4,
        consecutiveFailures: 3,
        confusionSignals: ['完全不会，大脑空白无从下手'],
      })
      expect(overwhelmed.blocker).toBe('overwhelmed')
      expect(overwhelmed.recommendedMinTier).toBe(3)
      expect(overwhelmed.confidence).toBe('high')
    })
  })

  describe('resolveNextHintStep', () => {
    it('escalates 1 -> 2 -> 3 -> 4 across stalled attempts, fades on success, and keeps anti-ghostwriting locked', () => {
      let state = practice.createInitialPedagogyState()

      // First conceptual failure holds at Tier 1 (conceptual_question) to diagnose before escalating.
      const step1 = practice.resolveNextHintStep(state, {
        outcome: 'failed',
        errorSignals: ['AssertionError: expected 10 to equal 12'],
        protectedPaths: ['src/core/solver.ts'],
        remainingSlotIds: ['human-1'],
      })
      expect(step1.tier).toBe(1)
      expect(step1.tierKind).toBe('conceptual_question')
      expect(step1.transition).toBe('maintained')
      expect(step1.antiGhostwritingLocked).toBe(true)
      expect(step1.modelGuidance).toContain('严禁替写受保护槽位')
      expect(step1.modelGuidance).toContain('先诊断再提示')
      state = step1.nextState

      // Second consecutive failure escalates to Tier 2 (targeted_clue).
      const step2 = practice.resolveNextHintStep(state, {
        outcome: 'failed',
        errorSignals: ['AssertionError: expected 10 to equal 12'],
      })
      expect(step2.tier).toBe(2)
      expect(step2.tierKind).toBe('targeted_clue')
      expect(step2.transition).toBe('escalated')
      state = step2.nextState

      // Third consecutive failure escalates to Tier 3 (structural_outline).
      const step3 = practice.resolveNextHintStep(state, {
        outcome: 'failed',
        confusionSignals: ['还是没跑通，边界条件老是错'],
      })
      expect(step3.tier).toBe(3)
      expect(step3.tierKind).toBe('structural_outline')
      expect(step3.transition).toBe('escalated')
      state = step3.nextState

      // Fourth failure / stuck escalates to Tier 4 (worked_micro_example) and caps at 4.
      const step4 = practice.resolveNextHintStep(state, {
        outcome: 'stuck',
        confusionSignals: ['太难了无从下手'],
        locale: 'en',
      })
      expect(step4.tier).toBe(4)
      expect(step4.tierKind).toBe('worked_micro_example')
      expect(step4.transition).toBe('escalated')
      expect(step4.modelGuidance).toContain('Never ghostwrite')
      state = step4.nextState

      // Learner explains correctly -> fades down from Tier 4 to Tier 3.
      const fade1 = practice.resolveNextHintStep(state, {
        outcome: 'explained_correctly',
      })
      expect(fade1.tier).toBe(3)
      expect(fade1.tierKind).toBe('structural_outline')
      expect(fade1.transition).toBe('deescalated')
      expect(fade1.nextState.consecutiveFailures).toBe(0)

      // Anti-ghostwriting hard lock in slots.ts remains strictly enforced.
      const existingFile = [
        'export function solve(n: number): number {',
        '  // AVENLO:HUMAN-START core',
        '  throw new Error("TODO(human)")',
        '  // AVENLO:HUMAN-END core',
        '}',
      ].join('\n')
      const ghostwritten = [
        'export function solve(n: number): number {',
        '  // AVENLO:HUMAN-START core',
        '  return n * 2',
        '  // AVENLO:HUMAN-END core',
        '}',
      ].join('\n')
      const slotVerdict = practice.validateProtectedFileEdit(existingFile, ghostwritten, {
        allowScaffold: true,
        filePath: 'src/core/solver.ts',
      })
      expect(slotVerdict.valid).toBe(false)
      expect(slotVerdict.reason).toBe('human-slot-modified')
    })
  })

  describe('buildTransferCheckEvent', () => {
    it('maps clean pass -> good(3), zero-hint pass -> easy(4), assisted/partial -> hard(2), and failure -> again(1)', () => {
      const cleanGood = practice.buildTransferCheckEvent(makeVerifiedEvent())
      expect(cleanGood.suggestedFsrsLabel).toBe('good')
      expect(cleanGood.suggestedFsrsRating).toBe(3)
      expect(cleanGood.outcome).toBe('clean_pass')
      expect(cleanGood.shouldScheduleTransferCheck).toBe(true)
      expect(cleanGood.topicSummary).toContain('src/core/solver.ts')

      const zeroHintEasy = practice.buildTransferCheckEvent(makeVerifiedEvent(), {
        hintsUsed: 0,
        priorFailures: 0,
      })
      expect(zeroHintEasy.suggestedFsrsLabel).toBe('easy')
      expect(zeroHintEasy.suggestedFsrsRating).toBe(4)
      expect(zeroHintEasy.outcome).toBe('clean_pass')

      const assistedHard = practice.buildTransferCheckEvent(makeVerifiedEvent(), {
        hintsUsed: 2,
        priorFailures: 1,
      })
      expect(assistedHard.suggestedFsrsLabel).toBe('hard')
      expect(assistedHard.suggestedFsrsRating).toBe(2)
      expect(assistedHard.outcome).toBe('assisted_pass')

      const partialPass = practice.buildTransferCheckEvent(makeVerifiedEvent({
        remainingHumanSlotCount: 1,
        allHumanSlotsCompleted: false,
        slots: [{
          filePath: 'src/core/solver.ts',
          hasMarkers: true,
          remainingHumanSlotIds: ['todo-human-1'],
          aiSlotIds: [],
          malformed: [],
        }],
      }))
      expect(partialPass.suggestedFsrsLabel).toBe('hard')
      expect(partialPass.suggestedFsrsRating).toBe(2)
      expect(partialPass.outcome).toBe('partial_pass')
      expect(partialPass.shouldScheduleTransferCheck).toBe(false)

      const failedAgain = practice.buildTransferCheckEvent(makeVerifiedEvent({
        passed: false,
        failureReason: 'test-failed',
      }), { consecutiveFailures: 2 })
      expect(failedAgain.suggestedFsrsLabel).toBe('again')
      expect(failedAgain.suggestedFsrsRating).toBe(1)
      expect(failedAgain.outcome).toBe('failed')
      expect(failedAgain.consecutiveFailures).toBe(2)
      expect(failedAgain.shouldScheduleTransferCheck).toBe(true)
    })
  })

  describe('avenlo/pedagogy-transfer-check Cordis event integration', () => {
    it('broadcasts read-only transfer-check events on protected-core pass and consecutive failures without touching external stores', async () => {
      let shouldFail = false
      const h = await createPedagogyHarness({
        onBash: () => {
          if (shouldFail) {
            throw new Error('AssertionError: solver output mismatch')
          }
        },
      })

      mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
      const solverPath = join(h.workspaceDir, 'src', 'core', 'solver.ts')
      writeFileSync(solverPath, 'export function solve(x: number): number { return x * 2 }\n', 'utf8')

      const transferEvents: PedagogyTransferCheckEvent[] = []
      h.ctx.on('avenlo/pedagogy-transfer-check', (event) => {
        transferEvents.push(event)
      })

      const owner = h.ownerContext('protect')
      const protectedStatus = await owner.avenloPracticeUi.protect(h.sessionId, ['src/core/**'], undefined, new AbortController().signal)

      // 1. Clean first pass -> good (3)
      const passRes = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
      expect(passRes.isError).toBe(false)
      expect(transferEvents).toHaveLength(1)
      expect(transferEvents[0]).toMatchObject({
        sessionId: h.sessionId,
        passed: true,
        suggestedFsrsLabel: 'good',
        suggestedFsrsRating: 3,
        allHumanSlotsCompleted: true,
        shouldScheduleTransferCheck: true,
        protectedPaths: ['src/core/solver.ts'],
      })

      // 2. Two consecutive failures -> again (1), second reaches consecutive threshold,
      // and live avenlo-practice pluginState projects escalating 4-tier diagnostic scaffolding.
      shouldFail = true
      await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
      await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
      await new Promise(resolve => setTimeout(resolve, 25))
      const assembledFail = JSON.stringify(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
      expect(assembledFail).toContain('\\"scaffolding\\"')
      expect(assembledFail).toContain('\\"consecutiveFailures\\":2')
      expect(transferEvents).toHaveLength(3)
      expect(transferEvents[1]).toMatchObject({
        passed: false,
        suggestedFsrsLabel: 'again',
        suggestedFsrsRating: 1,
        consecutiveFailures: 1,
        shouldScheduleTransferCheck: false,
      })
      expect(transferEvents[2]).toMatchObject({
        passed: false,
        suggestedFsrsLabel: 'again',
        suggestedFsrsRating: 1,
        consecutiveFailures: 2,
        shouldScheduleTransferCheck: true,
      })

      // 3. Recovery pass after 2 prior failures -> hard (2), scaffolding de-escalates
      shouldFail = false
      await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
      await new Promise(resolve => setTimeout(resolve, 25))
      const assembledPass = JSON.stringify(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
      expect(assembledPass).toContain('\\"scaffolding\\"')
      expect(assembledPass).toContain('\\"consecutiveFailures\\":0')
      expect(transferEvents).toHaveLength(4)
      expect(transferEvents[3]).toMatchObject({
        passed: true,
        suggestedFsrsLabel: 'hard',
        suggestedFsrsRating: 2,
        outcome: 'assisted_pass',
        consecutiveFailures: 0,
      })

      // 4. Clearing boundary resets scaffolding & verification tracker so re-protecting starts fresh
      await owner.avenloPracticeUi.clearDirect(h.sessionId, protectedStatus.updatedAt ?? '', new AbortController().signal)
      await owner.avenloPracticeUi.protect(h.sessionId, ['src/core/**'], undefined, new AbortController().signal)
      shouldFail = true
      await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(transferEvents).toHaveLength(5)
      expect(transferEvents[4]).toMatchObject({
        passed: false,
        consecutiveFailures: 1,
        shouldScheduleTransferCheck: false,
      })
      const afterReprotect = JSON.stringify(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
      expect(afterReprotect).toContain('\\"consecutiveFailures\\":1')
    })
  })

  describe('optional ctx.avenloToolDeferral integration', () => {
    it('registers avenlo_practice_boundary as a deferred tool with practice keywords when ctx.avenloToolDeferral is mounted', async () => {
      const deferredCalls: Array<{
        readonly agent: Agent
        readonly definition: ToolDefinition
        readonly options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        }
      }> = []
      const disposeSpy = vi.fn()
      const deferralService: practice.OptionalPracticeToolDeferralService = {
        registerAgentTool: (agent, definition, options) => {
          deferredCalls.push({ agent, definition, ...(options === undefined ? {} : { options }) })
          return disposeSpy
        },
      }

      const h = await createPedagogyHarness({ deferralService })
      expect(deferredCalls).toHaveLength(1)
      expect(deferredCalls[0]?.agent).toBe(h.agent)
      expect(deferredCalls[0]?.definition.name).toBe(practice.PRACTICE_BOUNDARY_TOOL)
      expect(deferredCalls[0]?.options?.category).toBe('practice')
      expect(deferredCalls[0]?.options?.keywords).toEqual(['实践保护', '防代写', 'practice', 'protect', 'boundary'])

      // Turn-1 tool list stays clean until deferral activates the tool.
      expect(h.agent.ctx.tools.get(practice.PRACTICE_BOUNDARY_TOOL, h.agent)).toBeUndefined()

      // Activating the deferred definition makes the tool callable immediately.
      const activateDispose = h.agent.ctx.tools.register(deferredCalls[0]!.definition)
      cleanups.push(activateDispose)
      const statusRes = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })
      expect(statusRes.isError).toBe(false)
      expect(statusRes.value).toMatchObject({ mode: 'free', sessionId: h.sessionId })
    })

    it('falls back cleanly to agent.ctx.tools.register when ctx.avenloToolDeferral is absent', async () => {
      const h = await createPedagogyHarness()
      expect(h.agent.ctx.tools.get(practice.PRACTICE_BOUNDARY_TOOL, h.agent)).toBeDefined()
      const statusRes = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })
      expect(statusRes.isError).toBe(false)
      expect(statusRes.value).toMatchObject({ mode: 'free', sessionId: h.sessionId })

      // Accepts snake_case protected_globs / allow_globs aliases instead of silently dropping to [].
      const protectRes = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
        action: 'protect',
        protected_globs: ['src/core/**'],
        allow_globs: ['src/core/types.ts'],
      })
      expect(protectRes.isError).toBe(false)
      expect(protectRes.value).toMatchObject({
        mode: 'protected-core',
        protectedGlobs: ['src/core/**'],
        allowGlobs: ['src/core/types.ts'],
      })

      // B3: Non-array allow_globs, non-string array entries, and dual-key conflicts MUST fail without wiping allowGlobs.
      const badAllowString = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
        action: 'protect',
        protected_globs: ['src/core/**'],
        allow_globs: 'src/core/types.ts',
      })
      expect(badAllowString.isError).toBe(true)
      const badAllowElement = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
        action: 'protect',
        protected_globs: ['src/core/**'],
        allow_globs: [123],
      })
      expect(badAllowElement.isError).toBe(true)
      const dualConflict = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
        action: 'protect',
        protectedGlobs: ['src/core/**'],
        protected_globs: ['src/other/**'],
      })
      expect(dualConflict.isError).toBe(true)
      const afterBad = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })
      expect(afterBad.value).toMatchObject({ allowGlobs: ['src/core/types.ts'] })
    })
  })
})
