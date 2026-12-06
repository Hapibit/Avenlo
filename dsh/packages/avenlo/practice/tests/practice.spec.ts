import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineContentToolFixture, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import UserQuestions, { UserQuestionError, type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import type { PracticeBoundaryState } from '../src/types.ts'

class RecordingAdapter extends LlmAdapter {
  readonly conversation: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const last = options.messages.at(-1)
    const summarizing = last?.content.some(
      block => block.type === 'text' && block.text.includes('acting as a compaction engine'),
    ) === true
    if (summarizing) this.summaries.push(options)
    else this.conversation.push(options)
    const text = summarizing ? 'Compacted earlier turns.' : 'acknowledged'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    .join('\n')
}

function textContent(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

function parseBoundary(result: ToolExecutionResult): PracticeBoundaryState {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  return JSON.parse(textContent(result)) as PracticeBoundaryState
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

interface HarnessOptions {
  readonly withUserQuestions?: boolean
  readonly withPlanMode?: boolean
  readonly workspaceRoot?: string
  readonly withWorkingDirectory?: boolean
  readonly storedProtection?: readonly string[]
}

async function createHarness(options: HarnessOptions = {}) {
  const workspaceRoot = resolve(options.workspaceRoot ?? '/workspace/avenlo-demo')
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-home-'))
  const sessionId = SessionId('practice-root-1')
  const ctx = new Context()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    rmSync(dshHome, { recursive: true, force: true })
  })
  if (options.storedProtection !== undefined) {
    const store = new practice.PracticeBoundaryStore(dshHome)
    await store.write({
      sessionId, mode: 'protected-core', protectedGlobs: options.storedProtection,
      allowGlobs: [], updatedAt: '2026-11-19T00:00:00.000Z',
    })
  }
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    ...(options.withWorkingDirectory === true ? { workingDirectory: true } : {}),
  })
  if (options.withWorkingDirectory !== true) provideWorkingDirectoryFixture(ctx, workspaceRoot)
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  if (options.withPlanMode === true) {
    await ctx.plugin(PlanModeController, { section: 'Plan mode active.' })
  }

  const askedQuestions: AskUserQuestionItem[] = []
  let answerMode:
    | { readonly kind: 'select'; readonly label: (q: AskUserQuestionItem) => string; readonly custom?: string }
    | { readonly kind: 'cancel' }
    | { readonly kind: 'no-provider' } = {
      kind: 'select',
      label: question => question.id === 'avenlo-practice-protect' ? practice.CONFIRM_PROTECT_LABEL : practice.KEEP_BOUNDARY_LABEL,
    }

  if (options.withUserQuestions !== false) {
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (request) => {
      for (const question of request.questions) askedQuestions.push(question)
      if (answerMode.kind === 'cancel') {
        throw new UserQuestionError('cancelled by user', 'ASK_CANCELLED')
      }
      if (answerMode.kind === 'no-provider') {
        throw new UserQuestionError('no provider', 'NO_PROVIDER')
      }
      const mode = answerMode
      return {
        answers: request.questions.map(question => ({
          id: question.id,
          selected: [mode.label(question)],
          ...(mode.custom === undefined ? {} : { custom: mode.custom }),
        })),
      }
    })
  }

  // Register realistic file-reading and file-mutating tools to exercise the guard.
  const executedCalls: Array<{ readonly tool: string; readonly args: unknown; readonly agentId: string }> = []
  for (const toolName of ['read', 'write', 'edit', 'multi_edit', 'apply_patch', 'str_replace_editor']) {
    ctx.tools.register(defineContentToolFixture({
      name: toolName,
      description: `fixture ${toolName}`,
      ...(toolName === 'read' ? { planAccess: 'read' as const } : {}),
      parameters: {},
      execute: (args, exec) => {
        executedCalls.push({ tool: toolName, args, agentId: exec.agent?.id ?? 'none' })
        return Promise.resolve([{ type: 'text', text: `ok:${toolName}` }])
      },
    }))
  }

  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const compaction = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 64 })
  const pluginFiber = await ctx.plugin(practice, { dshHome })
  const loop = await mountAgentLoopTestHarness(ctx)
  const { agent } = await ctx.agents.create({
    sessionId,
    meta: { cwd: workspaceRoot },
    agentOptions: { provider: 'mock', model: 'mock' },
  })

  let callCounter = 0
  const executeTool = (name: string, args: Record<string, unknown> = {}, caller: Agent = agent) =>
    ctx.tools.execute({
      name,
      callId: ToolCallId(`practice-call-${String(++callCounter)}`),
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
    })

  const sendPrompt = async (targetAgent: Agent, text: string): Promise<void> => {
    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await targetAgent.whenIdle()
  }

  return {
    ctx,
    workspaceRoot,
    agent,
    loop,
    adapter,
    compaction,
    pluginFiber,
    askedQuestions,
    executedCalls,
    setAnswer: (label: (q: AskUserQuestionItem) => string, custom?: string) => {
      answerMode = { kind: 'select', label, ...(custom === undefined ? {} : { custom }) }
    },
    setCancelAnswer: () => { answerMode = { kind: 'cancel' } },
    setNoProviderAnswer: () => { answerMode = { kind: 'no-provider' } },
    executeTool,
    sendPrompt,
  }
}

describe('@deepseek-ai/dsh-avenlo-practice', () => {
  it('streams committed state only to the owner and clears only the version confirmed through userQuestions', async () => {
    const h = await createHarness()
    const lifetime = new AbortController()
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPractice', method: 'watchStatus', args: {} },
      service: 'avenloPracticeUi', signal: lifetime.signal,
      peer: {
        id: 'practice-ui-test' as PeerId, ctx: h.ctx, principal: { kind: 'owner' }, interactions: 'none',
        signal: lifetime.signal, dispose: () => Promise.resolve(),
      },
      uplink: async function* <In>(): AsyncIterable<In> { return },
    }
    const owner = h.ctx.extend({ invocation })
    const watch = owner.avenloPracticeUi.watchStatus(h.agent.session.id, lifetime.signal)[Symbol.asyncIterator]()
    try {
      await expect(h.ctx.avenloPracticeUi.watchStatus(h.agent.session.id, lifetime.signal)[Symbol.asyncIterator]().next())
        .rejects.toThrow(/owner/u)
      expect(await watch.next()).toMatchObject({ done: false, value: { active: false, protectedGlobs: [] } })
      const update = watch.next()
      await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'protect', protectedGlobs: ['src/core/**'], note: 'private' })
      const protectedFrame = await update
      if (protectedFrame.done === true) throw new Error('practice watch ended unexpectedly')
      const current = protectedFrame.value
      expect(typeof current.updatedAt).toBe('string')
      expect(current).toEqual({ active: true, protectedGlobs: ['src/core/**'], updatedAt: current.updatedAt })
      await expect(owner.avenloPracticeUi.clear(h.agent.session.id, 'stale', lifetime.signal)).rejects.toThrow(/changed/u)
      expect(h.askedQuestions.map(question => question.id)).toEqual(['avenlo-practice-protect'])

      h.setCancelAnswer()
      const snapshot = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' }))
      if (snapshot.updatedAt === undefined) throw new Error('missing protection version')
      await expect(owner.avenloPracticeUi.clear(h.agent.session.id, snapshot.updatedAt, lifetime.signal)).rejects.toThrow()
      expect(h.askedQuestions.map(question => question.id)).toEqual(['avenlo-practice-protect', 'avenlo-practice-clear'])

      h.setAnswer(() => practice.CONFIRM_CLEAR_LABEL)
      const rawWrite: unknown = Reflect.get(practice.PracticeBoundaryStore.prototype, 'write')
      if (typeof rawWrite !== 'function') throw new Error('practice writer missing')
      const durableWrite = rawWrite as practice.PracticeBoundaryStore['write']
      const request = new AbortController()
      const writer = vi.spyOn(practice.PracticeBoundaryStore.prototype, 'write').mockImplementation(async function (
        this: practice.PracticeBoundaryStore,
        state: PracticeBoundaryState,
      ) {
        await durableWrite.call(this, state)
        if (state.mode === 'free') request.abort(new Error('view closed after durable commit'))
      })
      try {
        await expect(owner.avenloPracticeUi.clear(h.agent.session.id, snapshot.updatedAt, request.signal))
          .rejects.toThrow('view closed after durable commit')
        expect((await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })).value)
          .toMatchObject({ mode: 'free' })
        expect(await watch.next()).toMatchObject({ done: false, value: { active: false } })
      } finally { writer.mockRestore() }
    } finally { lifetime.abort(); await watch.return?.() }
  })

  it('starts protection directly from the owner UI without a model turn', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'dsh-practice-workspace-'))
    const outsideDirectory = mkdtempSync(join(tmpdir(), 'dsh-practice-outside-'))
    cleanups.push(async () => { rmSync(workspaceRoot, { recursive: true, force: true }) })
    cleanups.push(async () => { rmSync(outsideDirectory, { recursive: true, force: true }) })
    const directory = join(workspaceRoot, 'src', 'core')
    mkdirSync(directory, { recursive: true })
    const neighbor = join(workspaceRoot, 'src', 'core-notes')
    mkdirSync(neighbor)
    writeFileSync(join(directory, 'solver.ts'), 'original\n')
    writeFileSync(join(neighbor, 'readme.md'), 'notes\n')
    const h = await createHarness({ workspaceRoot, withWorkingDirectory: true })
    const lifetime = new AbortController()
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPractice', method: 'protect', args: {} },
      service: 'avenloPracticeUi', signal: lifetime.signal,
      peer: {
        id: 'practice-owner-protect' as PeerId, ctx: h.ctx, principal: { kind: 'owner' }, interactions: 'none',
        signal: lifetime.signal, dispose: () => Promise.resolve(),
      },
      uplink: async function* <In>(): AsyncIterable<In> { return },
    }
    const owner = h.ctx.extend({ invocation })
    try {
      await expect(owner.avenloPracticeUi.protect(h.agent.session.id, [outsideDirectory], undefined, lifetime.signal))
        .rejects.toThrow('请选择当前工作区内的目录')
      await expect(owner.avenloPracticeUi.protect(h.agent.session.id, [join(directory, 'solver.ts')], undefined, lifetime.signal))
        .rejects.toThrow('请选择有效的文件夹')
      const status = await owner.avenloPracticeUi.protect(
        h.agent.session.id,
        [directory],
        ['**/*.spec.ts'],
        lifetime.signal,
      )
      expect(status).toMatchObject({ active: true, protectedGlobs: ['src/core/**'] })
      expect(typeof status.updatedAt).toBe('string')
      expect(h.askedQuestions).toHaveLength(0)
      const committed = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' }))
      expect(committed).toMatchObject({
        mode: 'protected-core',
        protectedGlobs: ['src/core/**'],
        allowGlobs: ['**/*.spec.ts'],
      })
      for (const [file, isError] of [
        ['src/core/solver.ts', true], ['src/core/solver.spec.ts', false], ['src/core-notes/readme.md', false],
      ] as const) {
        const write = await h.executeTool('write', { file_path: join(workspaceRoot, file), content: 'example\n' })
        expect(write.isError).toBe(isError)
      }
      await h.ctx.workingDirectory.set(h.agent, join(workspaceRoot, 'src'))
      const protectedAbsolute = await h.executeTool('write', { file_path: join(directory, 'solver.ts'), content: 'changes\n' })
      expect(protectedAbsolute.isError).toBe(true)
      expect(textContent(protectedAbsolute)).toContain('src/core/solver.ts')
      expect((await h.executeTool('write', { file_path: 'core/solver.ts', content: 'changes\n' })).isError).toBe(true)
      expect((await h.executeTool('write', { file_path: 'core-notes/readme.md', content: 'updates\n' })).isError).toBe(false)
    } finally {
      lifetime.abort()
    }
  })

  it('keeps the guard active when the owner closes the UI after protection reaches storage', async () => {
    const h = await createHarness()
    const request = new AbortController(), watcher = new AbortController()
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPractice', method: 'protect', args: {} },
      service: 'avenloPracticeUi', signal: watcher.signal,
      peer: {
        id: 'practice-owner-closes-protect' as PeerId, ctx: h.ctx, principal: { kind: 'owner' }, interactions: 'none',
        signal: watcher.signal, dispose: () => Promise.resolve(),
      },
      uplink: async function* <In>(): AsyncIterable<In> { return },
    }
    const owner = h.ctx.extend({ invocation })
    const watch = owner.avenloPracticeUi.watchStatus(h.agent.session.id, watcher.signal)[Symbol.asyncIterator]()
    const rawWrite: unknown = Reflect.get(practice.PracticeBoundaryStore.prototype, 'write')
    if (typeof rawWrite !== 'function') throw new Error('Practice boundary store has no write method')
    const durableWrite = rawWrite as practice.PracticeBoundaryStore['write']
    const writer = vi.spyOn(practice.PracticeBoundaryStore.prototype, 'write').mockImplementation(async function (
      this: practice.PracticeBoundaryStore, state: PracticeBoundaryState,
    ) {
      await durableWrite.call(this, state)
      if (state.mode === 'protected-core') request.abort(new Error('UI closed after protection commit'))
    })
    try {
      expect(await watch.next()).toMatchObject({ value: { active: false } })
      await expect(owner.avenloPracticeUi.protect(h.agent.session.id, ['src/core/**'], undefined, request.signal))
        .rejects.toThrow('UI closed after protection commit')
      const guarded = await h.executeTool('write', { file_path: join(h.workspaceRoot, 'src/core/solver.ts'), content: 'changes\n' })
      expect(guarded.isError).toBe(true)
      expect(await watch.next()).toMatchObject({ value: { active: true, protectedGlobs: ['src/core/**'] } })
    } finally {
      writer.mockRestore()
      watcher.abort()
      await watch.return?.()
    }
  })

  it('defaults to mode: free with zero friction, zero pluginState entries, and unrestricted edits', async () => {
    const h = await createHarness()

    const status = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' }))
    expect(status).toEqual({
      sessionId: 'practice-root-1',
      mode: 'free',
      protectedGlobs: [],
      allowGlobs: [],
    })

    const initialContext = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    expect(initialContext).not.toContain('avenlo-practice')

    const writeRes = await h.executeTool('write', {
      file_path: resolve(h.workspaceRoot, 'src/core/engine.ts'),
      content: 'export const x = 1\n',
    })
    expect(writeRes.isError).toBe(false)
    expect(h.executedCalls).toHaveLength(1)

    // Calling clear while already in free mode is an idempotent no-op without userQuestions prompt.
    const cleared = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' }))
    expect(cleared.mode).toBe('free')
    expect(h.askedQuestions).toHaveLength(0)
  })

  it('keeps ordinary edits free when the owner declines a model-proposed protection', async () => {
    const h = await createHarness()
    h.setAnswer(() => practice.KEEP_BOUNDARY_LABEL)

    const proposed = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect', protectedGlobs: ['src/core/**'],
    })
    expect(proposed.isError).toBe(true)
    expect(h.askedQuestions).toHaveLength(1)
    const [question] = h.askedQuestions
    expect(question?.id).toBe('avenlo-practice-protect')
    expect(question?.detail).toContain('src/core/**')
    expect(question?.options?.map(option => option.label)).toContain(practice.CONFIRM_PROTECT_LABEL)
    expect(parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })))
      .toMatchObject({ mode: 'free', protectedGlobs: [], allowGlobs: [] })
    const filePath = 'src/core/solver.ts'
    expect((await h.executeTool('write', { file_path: filePath, content: 'ordinary edit' })).isError).toBe(false)
    expect(h.executedCalls).toMatchObject([{ tool: 'write', args: { file_path: filePath } }])
  })

  it('offers a selective allowance and keeps adjacent files protected after the owner grants it', async () => {
    const h = await createHarness()
    const protectedGlobs = ['src/core/**']
    const filePath = 'src/core/solver.ts'
    const adjacent = 'src/core/engine.ts'
    const boundary = { action: 'protect', protectedGlobs }
    const put = (path: string) => h.executeTool('write', { file_path: path, content: 'requested edit' })
    expect(parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, boundary)).mode).toBe('protected-core')
    const initiallyBlocked = await put(filePath)
    expect(initiallyBlocked.isError).toBe(true)

    const release = { ...boundary, allowGlobs: [filePath] }
    h.setAnswer(() => practice.KEEP_BOUNDARY_LABEL)
    expect((await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, release)).isError).toBe(true)
    expect((await put(filePath)).isError).toBe(true)

    h.setAnswer(() => practice.CONFIRM_RELAX_LABEL)
    const changed = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, release))
    expect(changed).toMatchObject({ mode: 'protected-core', protectedGlobs, allowGlobs: [filePath] })
    expect((await put(filePath)).isError).toBe(false)
    expect((await put(adjacent)).isError).toBe(true)
    expect(h.executedCalls).toMatchObject([{ tool: 'write', args: { file_path: filePath } }])
    expect(textContent(initiallyBlocked)).toContain('allowGlobs')
    expect(textContent(initiallyBlocked)).not.toContain('action="clear"')
  })

  it('blocks protected core mutations across write/edit/multi_edit/apply_patch/str_replace_editor while allowing read and allowGlobs tests', async () => {
    const h = await createHarness()

    const protectedState = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'algorithm.ts'],
      allowGlobs: ['**/*.spec.ts', '**/*.test.ts', 'tests/**'],
      note: '核心算法与引擎由我亲手实现，你负责思路讲解和单测。',
    }))
    expect(protectedState.mode).toBe('protected-core')
    expect(protectedState.protectedGlobs).toEqual(['src/core/**', 'algorithm.ts'])
    expect(protectedState.allowGlobs).toEqual(['**/*.spec.ts', '**/*.test.ts', 'tests/**'])
    expect(h.askedQuestions.map(question => question.id)).toEqual(['avenlo-practice-protect'])

    // 1. Protected paths are blocked across all mutating tool shapes with actionable guidance.
    const blockedWrite = await h.executeTool('write', {
      file_path: resolve(h.workspaceRoot, 'src/core/scheduler.ts'),
      content: 'export function schedule() {}',
    })
    expect(blockedWrite.isError).toBe(true)
    expect(textContent(blockedWrite)).toContain('src/core/scheduler.ts')
    expect(textContent(blockedWrite)).toContain('src/core/**')
    expect(textContent(blockedWrite)).toContain('**/*.spec.ts')

    const blockedEdit = await h.executeTool('edit', {
      file_path: 'algorithm.ts',
      old_string: 'a',
      new_string: 'b',
    })
    expect(blockedEdit.isError).toBe(true)
    expect(textContent(blockedEdit)).toContain('algorithm.ts')

    const blockedMultiEdit = await h.executeTool('multi_edit', {
      edits: [
        { file_path: 'src/utils/helper.ts', old_string: '1', new_string: '2' },
        { file_path: 'src/core/hidden.ts', old_string: '1', new_string: '2' },
      ],
    })
    expect(blockedMultiEdit.isError).toBe(true)

    const blockedStarPatch = await h.executeTool('apply_patch', {
      patch: '*** Begin Patch\n*** Update File: src/core/engine.ts\n@@\n-old\n+new\n*** End Patch',
    })
    expect(blockedStarPatch.isError).toBe(true)

    const blockedUnifiedPatch = await h.executeTool('apply_patch', {
      diff: '--- a/algorithm.ts\n+++ b/algorithm.ts\n@@ -1 +1 @@\n-old\n+new',
    })
    expect(blockedUnifiedPatch.isError).toBe(true)

    const blockedStrReplace = await h.executeTool('str_replace_editor', {
      command: 'str_replace',
      path: '/src/core/engine.ts',
      old_str: 'old',
      new_str: 'new',
    })
    expect(blockedStrReplace.isError).toBe(true)

    expect(h.executedCalls).toHaveLength(0)

    // 2. Read-only operations and allowGlobs test/peripheral files succeed!
    const readCore = await h.executeTool('read', {
      file_path: resolve(h.workspaceRoot, 'src/core/scheduler.ts'),
    })
    expect(readCore.isError).toBe(false)

    const viewCore = await h.executeTool('str_replace_editor', {
      command: 'view',
      path: '/src/core/engine.ts',
    })
    expect(viewCore.isError).toBe(false)

    // Nested spec inside src/core/** is allowed because allowGlobs takes priority!
    const allowedCoreSpec = await h.executeTool('write', {
      file_path: resolve(h.workspaceRoot, 'src/core/scheduler.spec.ts'),
      content: 'it("works", () => {})',
    })
    expect(allowedCoreSpec.isError).toBe(false)

    const allowedTestsDir = await h.executeTool('write', {
      file_path: 'tests/algorithm.integration.ts',
      content: 'test()',
    })
    expect(allowedTestsDir.isError).toBe(false)

    const allowedPeripheral = await h.executeTool('edit', {
      file_path: 'src/ui/panel.tsx',
      old_string: 'old',
      new_string: 'new',
    })
    expect(allowedPeripheral.isError).toBe(false)

    expect(h.executedCalls.map(item => item.tool)).toEqual([
      'read',
      'str_replace_editor',
      'write',
      'write',
      'edit',
    ])
  })

  it('enforces the exact same boundary across subagent, subagent_fork, and workflow descendants without leaking to other root sessions', async () => {
    const h = await createHarness()
    await h.ctx.plugin(SubagentRuntime)
    h.ctx.subagents.registerProvider({
      name: 'spawn',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
      inheritsParentContext: false,
      prepareContinuable: () => Promise.resolve({}),
    })
    h.ctx.subagents.registerProvider({
      name: 'fork',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
      inheritsParentContext: true,
      prepareContinuable: ({ parent }) => Promise.resolve({ seed: parent.session.snapshotEvents() }),
    })

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['**/*.test.ts'],
    })

    // Spawned subagent, forked subagent, and workflow-style nested grandchild (even with cwd inside src/core)
    const spawned = await h.ctx.agents.create({
      sessionId: SessionId('child-spawn'),
      parentAgent: h.agent,
      meta: { cwd: resolve(h.workspaceRoot, 'src/core'), parentSession: h.agent.id, origin: 'subagent', delegationDepth: 1 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => spawned.dispose())

    const parentSeed = h.agent.session.snapshotEvents()
    const forked = await h.ctx.agents.create({
      sessionId: SessionId('child-fork'),
      parentAgent: h.agent,
      meta: { cwd: h.workspaceRoot, parentSession: h.agent.id, isSeeded: true, origin: 'subagent', delegationDepth: 1 },
      seed: parentSeed,
      inheritedEventCount: SessionLogOffset(parentSeed.length),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => forked.dispose())

    const workflowGrandchild = await h.ctx.agents.create({
      sessionId: SessionId('workflow-grandchild'),
      parentAgent: spawned.agent,
      meta: { cwd: h.workspaceRoot, parentSession: spawned.agent.id, origin: 'subagent', delegationDepth: 2 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => workflowGrandchild.dispose())

    // Relative write 'index.ts' from child whose cwd is '/workspace/avenlo-demo/src/core' MUST still be caught!
    const subagentRelativeBypass = await h.executeTool('write', {
      file_path: 'index.ts',
      content: 'bypass attempt',
    }, spawned.agent)
    expect(subagentRelativeBypass.isError).toBe(true)
    expect(textContent(subagentRelativeBypass)).toContain('src/core/index.ts')

    const forkWriteBlocked = await h.executeTool('edit', {
      file_path: 'src/core/state.ts',
      old_string: 'a',
      new_string: 'b',
    }, forked.agent)
    expect(forkWriteBlocked.isError).toBe(true)

    const workflowWriteBlocked = await h.executeTool('apply_patch', {
      patch: '*** Update File: src/core/pipeline.ts',
    }, workflowGrandchild.agent)
    expect(workflowWriteBlocked.isError).toBe(true)

    // Allowed test file from subagent works!
    const subagentTestAllowed = await h.executeTool('write', {
      file_path: 'index.test.ts',
      content: 'allowed test',
    }, spawned.agent)
    expect(subagentTestAllowed.isError).toBe(false)

    // Subagent can read inherited status and receives avenlo-practice in runtime-context,
    // but CANNOT clear or modify the root session's boundary!
    for (const descendant of [spawned.agent, forked.agent, workflowGrandchild.agent]) {
      const snapshot = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: descendant }))
      expect(snapshot).toContain('"domain":"avenlo-practice"')
      expect(snapshot).toContain('src/core/**')
    }
    const childStatus = parseBoundary(
      await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' }, workflowGrandchild.agent),
    )
    expect(childStatus.mode).toBe('protected-core')
    expect(childStatus.sessionId).toBe(h.agent.id)

    const childClearAttempt = await h.executeTool(
      practice.PRACTICE_BOUNDARY_TOOL,
      { action: 'clear' },
      spawned.agent,
    )
    expect(childClearAttempt.isError).toBe(true)
    expect(textContent(childClearAttempt)).toContain('无权自行修改或解除')
    expect(h.askedQuestions.map(question => question.id)).toEqual(['avenlo-practice-protect'])

    // Unrelated second root session stays completely in mode: 'free'!
    const otherRoot = await h.ctx.agents.create({
      sessionId: SessionId('practice-root-2'),
      meta: { cwd: h.workspaceRoot },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => otherRoot.dispose())
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: otherRoot.agent }))).not.toContain('avenlo-practice')
    const otherWrite = await h.executeTool('write', {
      file_path: 'src/core/index.ts',
      content: 'free in session 2',
    }, otherRoot.agent)
    expect(otherWrite.isError).toBe(false)
  })

  it('requires confirmation when a model expands, relaxes, or clears the committed protection', async () => {
    const h = await createHarness()

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['**/*.spec.ts'],
    })

    const expanded = {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'src/domain/**'],
      allowGlobs: ['**/*.spec.ts'],
    }
    h.setAnswer(() => practice.KEEP_BOUNDARY_LABEL)
    const deniedExpansion = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, expanded)
    expect(deniedExpansion.isError).toBe(true)
    expect((await h.executeTool('write', { file_path: 'src/domain/model.ts', content: 'x' })).isError).toBe(false)
    expect((await h.executeTool('write', { file_path: 'src/core/model.ts', content: 'x' })).isError).toBe(true)
    h.setAnswer(() => practice.CONFIRM_PROTECT_LABEL)
    const acceptedExpansion = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, expanded))
    expect(acceptedExpansion.protectedGlobs).toEqual(['src/core/**', 'src/domain/**'])
    expect(h.askedQuestions.map(question => question.id)).toEqual(Array<string>(3).fill('avenlo-practice-protect'))

    // Model attempting to sneakily punch a hole via allowGlobs: ['**/*'] is detected as relaxation!
    h.setAnswer(() => practice.KEEP_BOUNDARY_LABEL)
    const deniedHolePunch = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'src/domain/**'],
      allowGlobs: ['**/*.spec.ts', '**/*'],
    })
    expect(deniedHolePunch.isError).toBe(true)
    expect(h.askedQuestions.at(-1)?.id).toBe('avenlo-practice-relax')

    // Cancelled confirmation or custom text override also fails closed!
    h.setCancelAnswer()
    const cancelledClear = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    expect(cancelledClear.isError).toBe(true)

    h.setAnswer(() => practice.CONFIRM_CLEAR_LABEL, 'wait actually keep it')
    const customOverrideClear = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    expect(customOverrideClear.isError).toBe(true)

    // Protection is STILL active!
    expect((await h.executeTool('write', { file_path: 'src/domain/model.ts', content: 'x' })).isError).toBe(true)

    // User approves relaxation first, then approves clear!
    h.setAnswer(() => practice.CONFIRM_RELAX_LABEL)
    const relaxed = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['**/*.spec.ts'],
    }))
    expect(relaxed.protectedGlobs).toEqual(['src/core/**'])
    expect((await h.executeTool('write', { file_path: 'src/domain/model.ts', content: 'x' })).isError).toBe(false)
    expect((await h.executeTool('write', { file_path: 'src/core/model.ts', content: 'x' })).isError).toBe(true)

    h.setAnswer(() => practice.CONFIRM_CLEAR_LABEL)
    const cleared = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' }))
    expect(cleared.mode).toBe('free')
    expect((await h.executeTool('write', { file_path: 'src/core/model.ts', content: 'x' })).isError).toBe(false)

    const ordinaryHeadless = await createHarness({ withUserQuestions: false })
    const unconfirmedProtect = await ordinaryHeadless.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['algorithm.ts'],
    })
    expect(unconfirmedProtect.isError).toBe(true)
    expect((await ordinaryHeadless.executeTool('write', { file_path: 'algorithm.ts', content: 'x' })).isError).toBe(false)

    // An existing boundary remains active if the confirmation provider is unavailable after reopen.
    const headless = await createHarness({ withUserQuestions: false, storedProtection: ['algorithm.ts'] })
    const unconfirmedClear = await headless.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    expect(unconfirmedClear.isError).toBe(true)
    expect((await headless.executeTool('write', { file_path: 'algorithm.ts', content: 'x' })).isError).toBe(true)
  })

  it('projects <= 4 KiB into avenlo-practice pluginState, retains across compaction-basic, allows status and interaction-mode protection in Plan Mode, and cleans up on disposal', async () => {
    const h = await createHarness({ withPlanMode: true })

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'algorithm.ts'],
      allowGlobs: ['**/*.spec.ts'],
      note: '长说明'.repeat(200),
    })

    // Plan Mode allows status and the user-facing protect interaction while writes remain restricted.
    const boundaryTool = h.ctx.tools.get(practice.PRACTICE_BOUNDARY_TOOL, h.agent)
    expect(boundaryTool?.isConcurrencySafe?.({ action: 'status' })).toBe(true)
    expect(boundaryTool?.isConcurrencySafe?.({ action: 'protect' })).toBe(false)
    expect(boundaryTool?.timeoutMs).toBe(15_000)
    h.ctx.planMode.set(h.agent, true)
    const inPlanStatus = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' }))
    expect(inPlanStatus.mode).toBe('protected-core')
    const inPlanProtect = parseBoundary(await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'algorithm.ts', 'plan-protected.ts'],
    }))
    expect(inPlanProtect.mode).toBe('protected-core')
    expect(inPlanProtect.protectedGlobs).toContain('plan-protected.ts')
    h.ctx.planMode.set(h.agent, false)

    // Verify pluginState byte ceiling (<= 4096 UTF-8 bytes) and runtime-context projection across compaction.
    const fitted = practice.fitPracticeSnapshot(h.agent.session.id, inPlanStatus, practice.PRACTICE_MAX_BYTES)
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        domain: practice.PRACTICE_STATE_DOMAIN,
        scope: { kind: 'session', id: h.agent.session.id },
        value: fitted,
      }),
      'utf8',
    )
    expect(envelopeBytes).toBeLessThanOrEqual(practice.PRACTICE_MAX_BYTES)

    await h.sendPrompt(h.agent, `turn 1 ${'context '.repeat(45)}`)
    await h.sendPrompt(h.agent, `turn 2 ${'context '.repeat(45)}`)
    await h.sendPrompt(h.agent, `turn 3 ${'context '.repeat(45)}`)

    const firstContext = runtimeContextText(h.adapter.conversation[0]!)
    expect(firstContext).toContain('<current_plugin_state>')
    expect(firstContext).toContain('"domain":"avenlo-practice"')
    expect(firstContext).toContain('src/core/**')
    expect(firstContext).toContain('教程策略')
    expect(firstContext).toContain('让用户亲手尝试')

    const compacted = await h.compaction.compactNow(h.agent, new AbortController().signal)
    expect(compacted).not.toBeNull()
    expect(compacted?.shadowedSeqs.length).toBeGreaterThan(0)

    await h.sendPrompt(h.agent, 'after compaction')
    const postCompactionContext = runtimeContextText(h.adapter.conversation.at(-1)!)
    expect(postCompactionContext).toContain('<current_plugin_state>')
    expect(postCompactionContext).toContain('"domain":"avenlo-practice"')
    expect(postCompactionContext).toContain('src/core/**')

    // Clearing removes the projected entry from runtime-context.
    h.setAnswer(() => practice.CONFIRM_CLEAR_LABEL)
    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    const clearedContext = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    expect(clearedContext).not.toContain('avenlo-practice')

    // Re-protect, then unload plugin fiber -> releases pluginState ownership cleanly.
    h.setAnswer(() => practice.CONFIRM_PROTECT_LABEL)
    const reprotected = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['algorithm.ts'],
    })
    expect(reprotected.isError).toBe(false)
    await h.pluginFiber.dispose()
    const afterUnloadContext = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    expect(afterUnloadContext).not.toContain('avenlo-practice')
  })
})
