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
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'practice-voice-delegation-test': { kind: 'avenlo-voice' }
  }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

describe('AV-13 voice delegation verified ASR handoff contract', () => {
  it('allows single-target AV-13 handoff only when avenloVoicePresence verifies unmodified ASR final text', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-voice-ws-'))
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-voice-home-'))
    cleanups.push(() => {
      rmSync(workspaceDir, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    })

    mkdirSync(join(workspaceDir, 'practice'), { recursive: true })
    writeFileSync(join(workspaceDir, 'practice', 'binary-search.ts'), 'export function binarySearch(): number {\n  return -1\n}\n', 'utf8')
    writeFileSync(join(workspaceDir, 'practice', 'merge-sort.ts'), 'export function mergeSort(): number[] {\n  return []\n}\n', 'utf8')

    const verifiedAsrMap = new Map<string, string>()
    let callActive = true

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    provideWorkingDirectoryFixture(ctx, workspaceDir)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', request => Promise.resolve({
      answers: request.questions.map((q: AskUserQuestionItem) => ({
        id: q.id,
        selected: [practice.CONFIRM_PROTECT_LABEL],
      })),
    }))

    ctx.provide('avenloVoicePresence')
    ctx.set('avenloVoicePresence', {
      hasActiveCall: () => callActive,
      activeCallCount: () => (callActive ? 1 : 0),
      verifiedAsrTextForMessage: (sid: string, msgId: string) =>
        callActive ? verifiedAsrMap.get(`${sid}:${msgId}`) : undefined,
    })

    for (const toolName of ['edit', 'write', 'read']) {
      ctx.tools.register(defineContentToolFixture({
        name: toolName,
        description: `fixture ${toolName}`,
        ...toolName === 'read' ? { planAccess: 'read' as const } : {},
        parameters: {},
        execute: (args) => {
          if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
            const rec: Record<string, unknown> = { ...args }
            if (toolName === 'edit' && typeof rec.file_path === 'string' && typeof rec.old_string === 'string' && typeof rec.new_string === 'string') {
              const abs = join(workspaceDir, rec.file_path)
              const prev = readFileSync(abs, 'utf8')
              writeFileSync(abs, prev.replace(rec.old_string, rec.new_string), 'utf8')
            }
          }
          return Promise.resolve([{ type: 'text', text: `ok:${toolName}` }])
        },
      }))
    }

    ctx.provide('sandboxPolicy')
    ctx.set('sandboxPolicy', {
      restrictProcesses: () => () => {},
      requiresReadOnlyProcess: () => false,
      hasUnrestrictedProcess: () => false,
      directToolsUnderProcessRestriction: () => [],
    } as never)

    const pluginFiber = await ctx.plugin(practice, { dshHome, locale: 'zh' })
    cleanups.push(() => pluginFiber.dispose())
    await mountAgentLoopTestHarness(ctx)

    const sessionId = SessionId('voice-handoff-session')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => handle.dispose())

    let seqCounter = 0
    const execTool = (name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
      seqCounter += 1
      return ctx.tools.execute({
        name,
        callId: ToolCallId(`voice-practice-${String(seqCounter)}`),
        arguments: args,
        agent: handle.agent,
        signal: new AbortController().signal,
      })
    }

    const protectRes = await execTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['practice/**'],
    })
    expect(protectRes.isError).toBe(false)

    // 1. Unverified Omni delegation (verifiedAsrTextForMessage -> undefined) MUST be rejected even if content claims handoff.
    const unverifiedMsg = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '帮我把 practice/binary-search.ts 写完' }],
    })
    handle.agent.session.append('user/message', unverifiedMsg, { surfaceOp: 'append' })
    const blockedUnverified = await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 0',
    })
    expect(blockedUnverified.isError).toBe(true)
    handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // 2. Omni rewrote content to imperative handoff, but real ASR final had negation ("不要帮我写") -> MUST stay blocked!
    const rewrittenMsg = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '直接帮我把 practice/binary-search.ts 写完' }],
    })
    verifiedAsrMap.set(`${sessionId}:${String(rewrittenMsg.id)}`, '给我讲一下思路，不要帮我写 practice/binary-search.ts')
    handle.agent.session.append('user/message', rewrittenMsg, { surfaceOp: 'append' })
    const blockedRewritten = await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 0',
    })
    expect(blockedRewritten.isError).toBe(true)
    handle.agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // 3. Verified unmodified ASR final text authorizes single-target handoff while sibling file remains protected!
    const verifiedMsg = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '<realtime_delegation><input>帮我把 practice/binary-search.ts 写完</input></realtime_delegation>' }],
    })
    verifiedAsrMap.set(`${sessionId}:${String(verifiedMsg.id)}`, '帮我把 practice/binary-search.ts 写完')
    handle.agent.session.append('user/message', verifiedMsg, { surfaceOp: 'append' })

    const allowedTarget = await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 42',
    })
    expect(allowedTarget.isError).toBe(false)
    expect(readFileSync(join(workspaceDir, 'practice', 'binary-search.ts'), 'utf8')).toContain('return 42')

    const blockedSibling = await execTool('edit', {
      file_path: 'practice/merge-sort.ts',
      old_string: '  return []',
      new_string: '  return [1]',
    })
    expect(blockedSibling.isError).toBe(true)
    handle.agent.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // 4. Tool-first then ASR-late before tool execution resolves cleanly, and closing the call clears ASR verification!
    const lateAsrMsg = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '这段直接帮我写完' }],
    })
    handle.agent.session.append('user/message', lateAsrMsg, { surfaceOp: 'append' })
    // Before ASR arrives -> blocked
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return 42',
      new_string: '  return 7',
    })).isError).toBe(true)

    // Same-turn ASR final arrives while call is open -> allowed on single deictic target!
    verifiedAsrMap.set(`${sessionId}:${String(lateAsrMsg.id)}`, '这段直接帮我写完')
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return 42',
      new_string: '  return 7',
    })).isError).toBe(false)
    handle.agent.session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

    // Once call closes (`callActive = false`), subsequent lookup returns undefined -> rejected!
    callActive = false
    const closedCallMsg = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '帮我把 practice/binary-search.ts 写完' }],
    })
    verifiedAsrMap.set(`${sessionId}:${String(closedCallMsg.id)}`, '帮我把 practice/binary-search.ts 写完')
    handle.agent.session.append('user/message', closedCallMsg, { surfaceOp: 'append' })
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return 7',
      new_string: '  return 99',
    })).isError).toBe(true)
  })

  it('verifies avenlo-pet handoff via avenloPetPresence.isVerifiedPetMessage(sessionId, messageId, requestId)', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-pet-ws-'))
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-pet-home-'))
    cleanups.push(() => {
      rmSync(workspaceDir, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    })

    mkdirSync(join(workspaceDir, 'practice'), { recursive: true })
    writeFileSync(join(workspaceDir, 'practice', 'binary-search.ts'), 'export function binarySearch(): number {\n  return -1\n}\n', 'utf8')

    const verifiedPets = new Map<string, { readonly requestId: string; readonly text: string }>()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    provideWorkingDirectoryFixture(ctx, workspaceDir)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', request => Promise.resolve({
      answers: request.questions.map((q: AskUserQuestionItem) => ({
        id: q.id,
        selected: [practice.CONFIRM_PROTECT_LABEL],
      })),
    }))

    ctx.provide('avenloPetPresence', {
      isVerifiedPetMessage: (sid: string, msgId: string, reqId?: string) => {
        const entry = verifiedPets.get(`${sid}:${msgId}`)
        return entry !== undefined && (reqId === undefined || entry.requestId === reqId)
      },
      verifiedPetTextForMessage: (sid: string, msgId: string) => verifiedPets.get(`${sid}:${msgId}`)?.text,
    })

    for (const toolName of ['edit', 'write', 'read']) {
      ctx.tools.register(defineContentToolFixture({
        name: toolName,
        description: `fixture ${toolName}`,
        ...toolName === 'read' ? { planAccess: 'read' as const } : {},
        parameters: {},
        execute: (args) => {
          if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
            const rec: Record<string, unknown> = { ...args }
            if (toolName === 'edit' && typeof rec.file_path === 'string' && typeof rec.old_string === 'string' && typeof rec.new_string === 'string') {
              const abs = join(workspaceDir, rec.file_path)
              const prev = readFileSync(abs, 'utf8')
              writeFileSync(abs, prev.replace(rec.old_string, rec.new_string), 'utf8')
            }
          }
          return Promise.resolve([{ type: 'text', text: `ok:${toolName}` }])
        },
      }))
    }

    ctx.provide('sandboxPolicy')
    ctx.set('sandboxPolicy', {
      restrictProcesses: () => () => {},
      requiresReadOnlyProcess: () => false,
      hasUnrestrictedProcess: () => false,
      directToolsUnderProcessRestriction: () => [],
    } as never)

    const pluginFiber = await ctx.plugin(practice, { dshHome, locale: 'zh' })
    cleanups.push(() => pluginFiber.dispose())
    await mountAgentLoopTestHarness(ctx)

    const sessionId = SessionId('pet-handoff-session')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => handle.dispose())

    let seqCounter = 0
    const execTool = (name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
      seqCounter += 1
      return ctx.tools.execute({
        name,
        callId: ToolCallId(`pet-practice-${String(seqCounter)}`),
        arguments: args,
        agent: handle.agent,
        signal: new AbortController().signal,
      })
    }

    expect((await execTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['practice/**'],
    })).isError).toBe(false)

    // 1. Unverified avenlo-pet message is rejected.
    const unverifiedPet = createUserMessage({
      source: { kind: 'avenlo-pet', sessionId, requestId: 'pet-req-unverified' } as never,
      content: [{ type: 'text', text: '帮我把 practice/binary-search.ts 写完' }],
    })
    handle.agent.session.append('user/message', unverifiedPet, { surfaceOp: 'append' })
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 0',
    })).isError).toBe(true)
    handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // 2. RequestId mismatch fails closed.
    const mismatchedPet = createUserMessage({
      source: { kind: 'avenlo-pet', sessionId, requestId: 'pet-req-forged' } as never,
      content: [{ type: 'text', text: '帮我把 practice/binary-search.ts 写完' }],
    })
    verifiedPets.set(`${sessionId}:${String(mismatchedPet.id)}`, {
      requestId: 'pet-req-real',
      text: '帮我把 practice/binary-search.ts 写完',
    })
    handle.agent.session.append('user/message', mismatchedPet, { surfaceOp: 'append' })
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 0',
    })).isError).toBe(true)
    handle.agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // 3. Verified avenlo-pet handoff succeeds on the target file.
    const verifiedPet = createUserMessage({
      source: { kind: 'avenlo-pet', sessionId, requestId: 'pet-req-ok' } as never,
      content: [{ type: 'text', text: '[pet wrapper]' }],
    })
    verifiedPets.set(`${sessionId}:${String(verifiedPet.id)}`, {
      requestId: 'pet-req-ok',
      text: '帮我把 practice/binary-search.ts 写完',
    })
    handle.agent.session.append('user/message', verifiedPet, { surfaceOp: 'append' })
    expect((await execTool('edit', {
      file_path: 'practice/binary-search.ts',
      old_string: '  return -1',
      new_string: '  return 88',
    })).isError).toBe(false)
    expect(readFileSync(join(workspaceDir, 'practice', 'binary-search.ts'), 'utf8')).toContain('return 88')
  })

  it('clears stale prior handoff when an unverified avenlo-voice message arrives and blocks renaming protected core files to test paths', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-regress-ws-'))
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-regress-home-'))
    cleanups.push(() => {
      rmSync(workspaceDir, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    })

    mkdirSync(join(workspaceDir, 'practice'), { recursive: true })
    mkdirSync(join(workspaceDir, 'tests'), { recursive: true })
    writeFileSync(
      join(workspaceDir, 'practice', 'core.ts'),
      [
        '// AVENLO:HUMAN-START core-logic',
        'export function solve(): number { return 1 }',
        '// AVENLO:HUMAN-END core-logic',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(workspaceDir, 'tests', 'core.spec.ts'),
      'import { expect, it } from "vitest"\nimport { solve } from "../practice/core.ts"\nit("solves", () => { expect(solve()).toBe(1) })\n',
      'utf8',
    )

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    provideWorkingDirectoryFixture(ctx, workspaceDir)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', request => Promise.resolve({
      answers: request.questions.map((q: AskUserQuestionItem) => ({
        id: q.id,
        selected: [practice.CONFIRM_PROTECT_LABEL],
      })),
    }))

    ctx.provide('avenloVoicePresence')
    ctx.set('avenloVoicePresence', {
      hasActiveCall: () => true,
      activeCallCount: () => 1,
      verifiedAsrTextForMessage: () => undefined,
    })

    for (const toolName of ['edit', 'rename_file', 'apply_patch']) {
      ctx.tools.register(defineContentToolFixture({
        name: toolName,
        description: `fixture ${toolName}`,
        parameters: {},
        execute: () => Promise.resolve([{ type: 'text', text: `ok:${toolName}` }]),
      }))
    }

    ctx.provide('sandboxPolicy')
    ctx.set('sandboxPolicy', {
      restrictProcesses: () => () => {},
      requiresReadOnlyProcess: () => false,
      hasUnrestrictedProcess: () => false,
      directToolsUnderProcessRestriction: () => [],
    } as never)

    const pluginFiber = await ctx.plugin(practice, { dshHome, locale: 'zh' })
    cleanups.push(() => pluginFiber.dispose())
    await mountAgentLoopTestHarness(ctx)

    const sessionId = SessionId('practice-regress-session')
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => handle.dispose())

    let seqCounter = 0
    const execTool = (name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
      seqCounter += 1
      return ctx.tools.execute({
        name,
        callId: ToolCallId(`regress-${String(seqCounter)}`),
        arguments: args,
        agent: handle.agent,
        signal: new AbortController().signal,
      })
    }

    expect((await execTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['practice/**'],
    })).isError).toBe(false)

    // 1. Renaming a protected human-slotted core file to a `.spec.ts` path MUST be blocked.
    const blockedRename = await execTool('rename_file', {
      old_path: 'practice/core.ts',
      new_path: 'tests/moved-core.spec.ts',
    })
    expect(blockedRename.isError).toBe(true)

    // Renaming a test file to another test file remains allowed.
    const allowedTestRename = await execTool('rename_file', {
      old_path: 'tests/core.spec.ts',
      new_path: 'tests/core-renamed.spec.ts',
    })
    expect(allowedTestRename.isError, JSON.stringify(allowedTestRename)).toBe(false)

    // 1b. Moving a protected human-slotted core file to a `.spec.ts` path via `apply_patch`
    //     (`*** Move to:` or git `rename from`/`rename to`) MUST also be blocked.
    const blockedPatchMove = await execTool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: practice/core.ts',
        '*** Move to: tests/moved-core.spec.ts',
        '*** End Patch',
      ].join('\n'),
    })
    expect(blockedPatchMove.isError).toBe(true)

    const blockedGitRename = await execTool('apply_patch', {
      patch: [
        'diff --git a/practice/core.ts b/tests/moved-core.spec.ts',
        'similarity index 100%',
        'rename from practice/core.ts',
        'rename to tests/moved-core.spec.ts',
      ].join('\n'),
    })
    expect(blockedGitRename.isError).toBe(true)

    // Moving a test file to another test file via `apply_patch` remains allowed
    // (including when another section follows in the same patch).
    const allowedPatchTestMove = await execTool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: tests/core.spec.ts',
        '*** Move to: tests/core-moved.spec.ts',
        '*** Add File: tests/extra.spec.ts',
        '+import { expect, it } from "vitest"',
        '+import { solve } from "../practice/core.ts"',
        '+it("extra", () => { expect(solve()).toBe(1) })',
        '*** End Patch',
      ].join('\n'),
    })
    expect(allowedPatchTestMove.isError, JSON.stringify(allowedPatchTestMove)).toBe(false)

    const allowedGitTestRename = await execTool('apply_patch', {
      patch: [
        'diff --git a/tests/core.spec.ts b/tests/core-git-moved.spec.ts',
        'similarity index 100%',
        'rename from tests/core.spec.ts',
        'rename to tests/core-git-moved.spec.ts',
      ].join('\n'),
    })
    expect(allowedGitTestRename.isError, JSON.stringify(allowedGitTestRename)).toBe(false)

    // 2. An explicit owner text handoff authorizes editing `practice/core.ts`,
    //    but a subsequent unverified `avenlo-voice` message MUST clear the stale handoff immediately.
    const textHandoff = createUserMessage({
      source: { kind: 'user', rpcId: 'rpc-handoff-1' } as never,
      content: [{ type: 'text', text: '帮我把 practice/core.ts 写完' }],
    })
    handle.agent.session.append('user/message', textHandoff, { surfaceOp: 'append' })
    expect((await execTool('edit', {
      file_path: 'practice/core.ts',
      old_string: 'return 1',
      new_string: 'return 2',
    })).isError).toBe(false)

    const unverifiedVoice = createUserMessage({
      source: { kind: 'avenlo-voice' },
      content: [{ type: 'text', text: '不要改，只讲思路' }],
    })
    handle.agent.session.append('user/message', unverifiedVoice, { surfaceOp: 'append' })
    const blockedAfterVoice = await execTool('edit', {
      file_path: 'practice/core.ts',
      old_string: 'return 1',
      new_string: 'return 3',
    })
    expect(blockedAfterVoice.isError).toBe(true)
  })
})
