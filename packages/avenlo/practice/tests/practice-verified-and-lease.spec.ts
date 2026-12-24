import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import { defineContentToolFixture, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import { resolveWorkspaceFileStatus } from '../src/tools-patch.ts'
import type { PracticeVerifiedEvent } from '../src/types.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

function textContent(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

async function createVerificationHarness(options: {
  readonly onBash?: (args: unknown) => Promise<void> | void
} = {}) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-verify-ws-'))
  cleanups.push(() => { rmSync(workspaceDir, { recursive: true, force: true }) })
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-verify-home-'))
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

  const sessionId = SessionId('practice-verify-root')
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
      callId: ToolCallId(`verify-call-${counter}`),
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

describe('practice verification events, slot listing, and turn lease revocation', () => {
  it('emits structured avenlo/practice-verified events on pass, test failure, and tamper rollback', async () => {
    let behavior: 'pass' | 'throw' | 'tamper' = 'pass'
    let workspaceDirRef = ''
    const h = await createVerificationHarness({
      onBash: () => {
        if (behavior === 'throw') {
          throw new Error('vitest assertion failed')
        }
        if (behavior === 'tamper') {
          writeFileSync(join(workspaceDirRef, 'src', 'core', 'solver.ts'), 'export const solve = () => 999\n', 'utf8')
        }
      },
    })
    workspaceDirRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    const solverPath = join(h.workspaceDir, 'src', 'core', 'solver.ts')
    writeFileSync(
      solverPath,
      'export function solve(x: number): number {\n  // TODO(human): implement formula\n  return x\n}\n',
      'utf8',
    )

    const verifiedEvents: PracticeVerifiedEvent[] = []
    h.ctx.on('avenlo/practice-verified', (event) => {
      verifiedEvents.push(event)
    })

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/core/**'], undefined, new AbortController().signal)

    // 1. Passing run while human slot is still pending
    const passWithSlot = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(passWithSlot.isError).toBe(false)
    expect(verifiedEvents).toHaveLength(1)
    expect(verifiedEvents[0]).toMatchObject({
      sessionId: h.sessionId,
      command: 'vitest run tests/solver.spec.ts',
      passed: true,
      protectedPaths: ['src/core/solver.ts'],
      tamperedPaths: [],
      remainingHumanSlotCount: 1,
      allHumanSlotsCompleted: false,
    })
    expect(verifiedEvents[0]?.slots[0]).toMatchObject({
      filePath: 'src/core/solver.ts',
      hasMarkers: true,
      remainingHumanSlotIds: ['todo-human-1'],
    })

    // 2. Failing test run (tool throws / returns error)
    behavior = 'throw'
    const failedRun = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(failedRun.isError).toBe(true)
    expect(verifiedEvents).toHaveLength(2)
    expect(verifiedEvents[1]).toMatchObject({
      passed: false,
      failureReason: 'test-failed',
      tamperedPaths: [],
      remainingHumanSlotCount: 1,
    })

    // 3. Tampered protected file rolls back and emits failureReason: 'tampered'
    behavior = 'tamper'
    const tamperedRun = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(tamperedRun.isError).toBe(true)
    expect(textContent(tamperedRun)).toContain('篡改')
    expect(readFileSync(solverPath, 'utf8')).toContain('TODO(human)')
    expect(verifiedEvents).toHaveLength(3)
    expect(verifiedEvents[2]).toMatchObject({
      passed: false,
      failureReason: 'tampered',
      tamperedPaths: ['src/core/solver.ts'],
    })

    // 4. User finishes the TODO(human) slot -> passing test reports allHumanSlotsCompleted: true
    writeFileSync(solverPath, 'export function solve(x: number): number {\n  return x * 2\n}\n', 'utf8')
    behavior = 'pass'
    const completedRun = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(completedRun.isError).toBe(false)
    expect(verifiedEvents).toHaveLength(4)
    expect(verifiedEvents[3]).toMatchObject({
      passed: true,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
    })
  })

  it('lists pending human slots across protected globs and revokes active turn leases immediately', async () => {
    const h = await createVerificationHarness()
    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(
      join(h.workspaceDir, 'src', 'core', 'algo.ts'),
      '// TODO(human): step 1\n// AVENLO:HUMAN-START part2\n// AVENLO:HUMAN-END part2\n',
      'utf8',
    )
    writeFileSync(
      join(h.workspaceDir, 'src', 'core', 'done.ts'),
      'export const done = true\n',
      'utf8',
    )
    writeFileSync(
      join(h.workspaceDir, 'src', 'core', 'allowed.ts'),
      '// TODO(human): allowed override should be skipped\n',
      'utf8',
    )
    writeFileSync(
      join(h.workspaceDir, 'node_modules', 'pkg', 'ignored.ts'),
      '// TODO(human): ignored dir\n',
      'utf8',
    )

    const owner = h.ownerContext('listProtectedSlots')
    await owner.avenloPracticeUi.protect(
      h.sessionId,
      ['src/core/**'],
      ['src/core/allowed.ts'],
      new AbortController().signal,
    )

    const listed = await owner.avenloPracticeUi.listProtectedSlots(h.sessionId, new AbortController().signal)
    expect(listed).toEqual([
      {
        filePath: 'src/core/algo.ts',
        hasMarkers: true,
        humanSlotIds: ['todo-human-1', 'part2'],
        aiSlotIds: [],
        malformed: [],
      },
    ])

    // Exercise controller.revokeTurnLease + PracticeUiRemote.revokeTurnLease on a fresh context
    const ctx2 = new Context()
    cleanups.push(() => ctx2.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx2, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    provideWorkingDirectoryFixture(ctx2, h.workspaceDir)
    await ctx2.plugin(PluginState)
    await mountAgentLoopTestHarness(ctx2)
    const session2Id = SessionId('practice-lease-revoke-session')
    const handle2 = await ctx2.agents.create({
      sessionId: session2Id,
      meta: { cwd: h.workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => handle2.dispose())

    const states2 = new practice.PracticeStateRegistry(ctx2, 4096)
    cleanups.push(() => states2.dispose())
    const store2 = new practice.PracticeBoundaryStore(h.dshHome)
    const ctrl2 = new practice.PracticeBoundaryController(ctx2, states2, store2)
    cleanups.push(() => { ctrl2.dispose() })
    const lifetime2 = new AbortController()
    cleanups.push(() => { lifetime2.abort() })
    const remote2 = new practice.PracticeUiRemote(ctx2, ctrl2, lifetime2.signal)

    await ctrl2.protect(handle2.agent, { protectedGlobs: ['src/core/**'] }, new AbortController().signal, 'owner-ui')
    const granted = await ctrl2.grantTurnLease(handle2.agent, 120_000, ['src/core/algo.ts'])
    expect(granted?.active).toBe(true)
    expect(ctrl2.activeTurnLease(session2Id)?.active).toBe(true)

    let notified = 0
    const unsub = ctrl2.subscribeBoundary(session2Id, () => { notified += 1 })
    cleanups.push(unsub)

    const owner2 = ctx2.extend({
      invocation: {
        peer: { id: 'owner-peer-2' as PeerId, principal: { kind: 'owner', id: 'owner' } },
        method: 'avenloPractice/revokeTurnLease',
        mode: 'unary',
        signal: new AbortController().signal,
      },
    })
    const remoteRevoked = await owner2.avenloPracticeUi.revokeTurnLease(session2Id, new AbortController().signal)
    expect(remote2).toBeDefined()
    expect(remoteRevoked.active).toBe(true)
    expect(remoteRevoked.turnLease).toBeUndefined()
    expect(ctrl2.activeTurnLease(session2Id)).toBeUndefined()
    expect(notified).toBe(1)
    expect(ctrl2.boundaryForSession(session2Id).mode).toBe('protected-core')
  })

  it('prunes unrelated directories, short-circuits unchanged files via (mtimeMs, size), and detects same-length tamper or additions', async () => {
    let behavior: 'pass' | 'same-size-tamper' | 'add-file' = 'pass'
    let workspaceDirRef = ''
    const h = await createVerificationHarness({
      onBash: () => {
        if (behavior === 'same-size-tamper') {
          writeFileSync(join(workspaceDirRef, 'src', 'core', 'f00.ts'), 'export const v = 999;\n', 'utf8')
        } else if (behavior === 'add-file') {
          writeFileSync(join(workspaceDirRef, 'src', 'core', 'sneaky.ts'), 'export const bad = true\n', 'utf8')
        }
      },
    })
    workspaceDirRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src', 'core', 'nested'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'docs', 'guides'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'packages', 'other'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'node_modules', 'dep'), { recursive: true })

    for (let i = 0; i < 16; i += 1) {
      const target = i === 0
        ? join(h.workspaceDir, 'src', 'core', 'f00.ts')
        : join(h.workspaceDir, 'src', 'core', i % 2 === 0 ? 'nested' : '', `f${String(i).padStart(2, '0')}.ts`)
      writeFileSync(target, 'export const v = 100;\n', 'utf8')
    }
    for (let i = 0; i < 15; i += 1) {
      writeFileSync(join(h.workspaceDir, 'docs', 'guides', `doc-${String(i)}.md`), `# Doc ${String(i)}\n`, 'utf8')
      writeFileSync(join(h.workspaceDir, 'packages', 'other', `pkg-${String(i)}.ts`), `export const p = ${String(i)}\n`, 'utf8')
      writeFileSync(join(h.workspaceDir, 'node_modules', 'dep', `nm-${String(i)}.js`), 'module.exports = 1\n', 'utf8')
    }

    const verifiedEvents: PracticeVerifiedEvent[] = []
    h.ctx.on('avenlo/practice-verified', (event) => {
      verifiedEvents.push(event)
    })

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/core/**'], undefined, new AbortController().signal)

    // Clean pass: post-test verification short-circuits all 16 unchanged files via (mtimeMs, size) and prunes unrelated dirs
    const passRes = await h.executeTool('bash', { command: 'vitest run tests/core.spec.ts' })
    expect(passRes.isError).toBe(false)
    const cleanStats = verifiedEvents[0]?.snapshotDiagnostics
    expect(cleanStats).toBeDefined()
    expect(cleanStats?.mtimeCacheHits).toBe(16)
    expect(cleanStats?.hashedFiles).toBe(0)
    expect(cleanStats?.dirsVisited).toBeLessThanOrEqual(4)
    expect(cleanStats?.lstatCount).toBe(16)

    // Same-byte-length tamper must still miss cache, recompute SHA-256, reject run, and restore original bytes
    behavior = 'same-size-tamper'
    const tamperedRes = await h.executeTool('bash', { command: 'vitest run tests/core.spec.ts' })
    expect(tamperedRes.isError).toBe(true)
    expect(textContent(tamperedRes)).toContain('篡改')
    expect(readFileSync(join(h.workspaceDir, 'src', 'core', 'f00.ts'), 'utf8')).toBe('export const v = 100;\n')
    const tamperStats = verifiedEvents[1]?.snapshotDiagnostics
    expect(tamperStats?.hashedFiles).toBeGreaterThanOrEqual(1)

    // Newly created unauthorized file under src/core/ must still be detected and removed
    behavior = 'add-file'
    const addRes = await h.executeTool('bash', { command: 'vitest run tests/core.spec.ts' })
    expect(addRes.isError).toBe(true)
    expect(() => readFileSync(join(h.workspaceDir, 'src', 'core', 'sneaky.ts'), 'utf8')).toThrow()
  }, 15_000)

  it('guards non-finite turn-lease TTLs and rejects Windows reserved DOS device segments', async () => {
    const h = await createVerificationHarness()
    const states = new practice.PracticeStateRegistry(h.ctx, 4096)
    cleanups.push(() => states.dispose())
    const store = new practice.PracticeBoundaryStore(h.dshHome)
    const ctrl = new practice.PracticeBoundaryController(h.ctx, states, store)
    cleanups.push(() => { ctrl.dispose() })

    await ctrl.protect(h.agent, { protectedGlobs: ['src/**'] }, new AbortController().signal, 'owner-ui')
    const lease = await ctrl.grantTurnLease(h.agent, Number.NaN)
    expect(lease?.active).toBe(true)
    expect(Number.isFinite(lease?.expiresAt)).toBe(true)

    const infLease = await ctrl.grantTurnLease(h.agent, Number.POSITIVE_INFINITY)
    expect(infLease?.active).toBe(true)
    expect(Number.isFinite(infLease?.expiresAt)).toBe(true)

    for (const reserved of [
      'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'COM0', 'COM1', 'LPT0', 'LPT9',
      'COM\u00b9', 'COM\u00b2', 'COM\u00b3', 'LPT\u00b9', 'LPT\u00b2', 'LPT\u00b3',
      'NUL.ts', 'sub/nul.log', 'com1 .ts', 'com\u00b9.ts', 'sub/lpt\u00b3.log', 'COM\u00b2 .txt',
    ]) {
      expect(resolveWorkspaceFileStatus(h.workspaceDir, undefined, reserved), reserved).toBeUndefined()
    }
    for (const valid of ['config.ts', 'null.ts', 'com10.ts', 'ok.ts']) {
      expect(resolveWorkspaceFileStatus(h.workspaceDir, undefined, valid), valid).toBeDefined()
    }
  })
})
