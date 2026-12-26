import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { MemoryStore } from '../src/store.ts'
import {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  CAUSAL_REGRESSION_DELTA,
  CAUSAL_VERIFIED_PASS_DELTA,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
} from '../src/store-usage.ts'
import { memoryId } from '../src/durable.ts'
import type { MemoryId } from '../src/types.ts'
import { executeSingleTool } from './memory-test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class ControlledAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createMemoryHost(prefix: string, options?: {
  beforeMemoryPlugin?: (ctx: Context, home: string) => void | Promise<void>
  afterMemoryPlugin?: (ctx: Context) => void | Promise<void>
}) {
  const home = await makeTempDir(prefix)
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await options?.beforeMemoryPlugin?.(ctx, home)
  await ctx.plugin(memory)
  await options?.afterMemoryPlugin?.(ctx)
  const adapter = new ControlledAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  return { ctx, adapter, loop, home }
}

function registerWorkspace(
  ctx: Context,
  entries: readonly { readonly id: WorkspaceId; readonly path: string; readonly sessionIds: readonly SessionId[] }[],
): void {
  const registryLike = {
    list: () => entries,
    get: (id: WorkspaceId) => entries.find(entry => entry.id === id),
  }
  ctx.provide('workspaceRegistry', registryLike as never)
}

function extractSearchRecords(value: unknown): readonly { readonly id: string; readonly text: string }[] {
  if (typeof value !== 'object' || value === null || !('records' in value)) return []
  const rawRecords = (value as { readonly records?: unknown }).records
  if (!Array.isArray(rawRecords)) return []
  const out: { readonly id: string; readonly text: string }[] = []
  for (const item of rawRecords) {
    if (typeof item === 'object' && item !== null && 'id' in item && 'text' in item) {
      const id = (item as { readonly id?: unknown }).id
      const text = (item as { readonly text?: unknown }).text
      if (typeof id === 'string' && typeof text === 'string') {
        out.push({ id, text })
      }
    }
  }
  return out
}

function appendAssistantTurnMessage(
  agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>,
  turn: number,
  text: string,
): void {
  agent.session.append('assistant/message', {
    turn,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'mock', model: 'mock' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

function extractTagContent(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'u').exec(text)
  return match?.[0] ?? ''
}

function appendDirectTurnWithRememberCall(
  agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>,
  turn: number,
  rpcId: string,
  userText: string,
  callIdStr: string,
  args: Record<string, unknown>,
) {
  const callId = ToolCallId(callIdStr)
  agent.session.append('turn/start', { turn })
  const userMsg = agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: userText }],
    source: { kind: 'user', rpcId },
  }), { surfaceOp: 'append' })
  agent.session.append('tool/call', {
    turn,
    step: 1,
    callId,
    name: 'avenlo_memory_remember',
    arguments: JSON.stringify({ ...args, source_seq: userMsg.seq }),
  })
  return { userMsg, callId }
}

describe('Memory grounding, slot firewall, causal attribution, and compartment integration', () => {
  it('Code grounding: auto-anchors paths, rejects traversal, hides deleted targets from recall, annotates search, and surfaces health', async () => {
    const wsRoot = await makeTempDir('avenlo-r1-ws-')
    await mkdir(join(wsRoot, 'src', 'auth'), { recursive: true })
    const liveAuthFile = join(wsRoot, 'src', 'auth', 'login.ts')
    const movedFile = join(wsRoot, 'src', 'auth', 'session-guard.ts')
    await writeFile(liveAuthFile, 'export function verifyToken() { return true }\n', 'utf8')
    await writeFile(movedFile, 'export function guardSession() { return true }\n', 'utf8')

    const wsId = WorkspaceId('ws-r1-grounding')
    const rootSessionId = SessionId('root-r1-grounding')
    const { ctx, loop, home } = await createMemoryHost('avenlo-r1-host-', {
      beforeMemoryPlugin: (hostCtx) => {
        registerWorkspace(hostCtx, [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }])
      },
    })
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // 1. Traversal rejection in tool + store (globs, artifact_ref, anchoredPaths)
    const badArgs = {
      category: 'user_fact',
      text: '项目约定：src/auth/login.ts 中的认证校验必须在网关层前置执行',
      detail: '用户明确指出网关认证顺序',
      nature: 'reported',
      scope: 'workspace',
      domain: 'project',
      kind: 'convention',
      globs: ['../secret/**'],
    }
    const badTurn = appendDirectTurnWithRememberCall(
      root,
      1,
      'r1-msg-bad',
      '请记住项目规范：src/auth/login.ts 中的认证校验必须在网关层前置执行',
      'r1-bad-glob',
      badArgs,
    )
    const badToolRes = await executeSingleTool(ctx, {
      name: 'avenlo_memory_remember',
      callId: badTurn.callId,
      arguments: { ...badArgs, source_seq: badTurn.userMsg.seq },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(badToolRes.isError).toBe(true)
    root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const goodArgs = {
      category: 'user_fact',
      text: '项目规范：src/auth/login.ts 中的认证校验必须在网关层前置执行',
      detail: '用户明确指出网关认证顺序',
      nature: 'reported',
      scope: 'workspace',
      domain: 'project',
      kind: 'convention',
    }
    const goodTurn = appendDirectTurnWithRememberCall(
      root,
      2,
      'r1-msg-good',
      '请记住项目规范：src/auth/login.ts 中的认证校验必须在网关层前置执行',
      'r1-good-write',
      goodArgs,
    )
    const okToolRes = await executeSingleTool(ctx, {
      name: 'avenlo_memory_remember',
      callId: goodTurn.callId,
      arguments: { ...goodArgs, source_seq: goodTurn.userMsg.seq },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(okToolRes.isError).toBe(false)
    if (okToolRes.isError) throw new Error('expected remember success')
    const createdId = memoryId((okToolRes.value as { id: string }).id)
    root.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Verify plugin tool auto-extracted anchoredPaths and explicit search returns it cleanly before deletion
    const beforeDeleteSearch = await executeSingleTool(ctx, {
      name: 'avenlo_memory_search',
      callId: ToolCallId('r1-search-live'),
      arguments: { query: '网关层前置执行' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(beforeDeleteSearch.isError).toBe(false)
    if (!beforeDeleteSearch.isError) {
      const recs = extractSearchRecords(beforeDeleteSearch.value)
      const liveRec = recs.find(r => r.id === createdId)
      expect(liveRec?.text.startsWith('[CODE_DRIFTED] ')).toBe(false)
    }

    // Delete anchored file and invalidate plugin liveness via tool/call + tool/result
    await rm(liveAuthFile)
    const delCallId = ToolCallId('r1-del-call')
    root.session.append('turn/start', { turn: 3 })
    root.session.append('tool/call', { turn: 3, step: 1, callId: delCallId, name: 'delete_file', arguments: '{"path":"src/auth/login.ts"}' })
    root.session.append('tool/result', {
      turn: 3,
      step: 1,
      message: createToolResultMessage({
        callId: delCallId,
        content: [{ type: 'text', text: 'deleted' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    root.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // Plugin explicit avenlo_memory_search prefixes [CODE_DRIFTED] idempotently without mutating stored record
    const searchRes = await executeSingleTool(ctx, {
      name: 'avenlo_memory_search',
      callId: ToolCallId('r1-search-drifted'),
      arguments: { query: '网关层前置执行' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)
    if (searchRes.isError) throw new Error('expected search success')
    const driftedDisplay = extractSearchRecords(searchRes.value).find(r => r.id === createdId)
    expect(driftedDisplay?.text.startsWith('[CODE_DRIFTED] ')).toBe(true)
    expect(driftedDisplay?.text.startsWith('[CODE_DRIFTED] [CODE_DRIFTED] ')).toBe(false)

    // Plugin Turn-1 fresh <core_memory> excludes drifted record
    root.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '请检查网关认证顺序' }],
      source: { kind: 'user' },
    }))
    const pluginAssembly = await ctx.systemPrompt.assemble({
      agent: root,
    })
    const pluginRecent = pluginAssembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
    expect(extractTagContent(pluginRecent, 'core_memory')).not.toContain('网关层前置执行')

    // Direct MemoryStore R1 verification (traversal, propose, prepareOwner, moveOrPromote, inspectHealth, recall)
    const directDir = join(home, 'direct-r1-store')
    const store = await MemoryStore.open(directDir)
    cleanups.push(async () => { store.close() })
    store.registerWorkspaceRoot(wsId, wsRoot)
    expect(store.resolveWorkspaceRoot(wsId)).toBe(wsRoot)

    await expect(store.remember({
      category: 'user_fact',
      text: '不要用 ../secret/key.ts 绕过配置检查',
      source: { sessionId: rootSessionId, seqs: [goodTurn.userMsg.seq], detail: 'path traversal guard', nature: 'reported' },
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      artifactRef: '/etc/passwd',
    }, { sessionId: rootSessionId, workspaceId: wsId })).rejects.toThrow()

    await expect(store.propose({
      category: 'user_fact',
      text: '候选路径越界校验',
      source: { sessionId: rootSessionId, seqs: [goodTurn.userMsg.seq], detail: 'propose guard', nature: 'reported' },
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
      anchoredPaths: ['..\\outside.ts'],
    }, undefined, { sessionId: rootSessionId, workspaceId: wsId })).rejects.toThrow()

    const stagedDraft = await store.propose({
      category: 'user_fact',
      text: 'src/auth/session-guard.ts 的会话守卫需要开启严格模式',
      source: { sessionId: rootSessionId, seqs: [goodTurn.userMsg.seq], detail: 'propose auto anchor', nature: 'reported' },
      scope: { kind: 'workspace', workspaceId: wsId },
      domain: 'project',
      kind: 'convention',
    }, undefined, { sessionId: rootSessionId, workspaceId: wsId })
    expect(stagedDraft.anchoredPaths).toEqual(['src/auth/session-guard.ts'])

    const ownerPlan = store.prepareOwner({
      kind: 'remember',
      category: 'user_fact',
      text: 'src/auth/session-guard.ts 需要保持幂等校验',
      scope: { kind: 'workspace', workspaceId: wsId },
    }, new AbortController().signal)
    const committedOwner = await store.commitOwner(ownerPlan.id, new AbortController().signal)
    const ownerRec = committedOwner.write?.record
    expect(ownerRec?.anchoredPaths).toEqual(['src/auth/session-guard.ts'])
    if (ownerRec === undefined) throw new Error('expected owner record')

    const visibleEmpty = new Set<number>()
    expect(store.renderCoreContext(rootSessionId, visibleEmpty, { sessionId: rootSessionId, workspaceId: wsId }))
      .toContain('幂等校验')
    expect(store.renderRelevantContext(rootSessionId, visibleEmpty, 'session-guard 幂等校验', { sessionId: rootSessionId, workspaceId: wsId }))
      .toContain('幂等校验')

    // Move to deleted liveAuthFile -> drifted
    const movedOwner = await store.moveOrPromote(
      ownerRec.id,
      { text: 'src/auth/login.ts 需要保持幂等校验' },
      { sessionId: rootSessionId, workspaceId: wsId },
    )
    expect(movedOwner.anchoredPaths).toEqual(['src/auth/login.ts'])
    expect(store.isRecordCodeDrifted(movedOwner)).toBe(true)
    expect(movedOwner.text.startsWith('[CODE_DRIFTED] ')).toBe(false)

    expect(store.renderCoreContext(rootSessionId, visibleEmpty, { sessionId: rootSessionId, workspaceId: wsId }))
      .not.toContain('幂等校验')
    expect(store.renderRelevantContext(rootSessionId, visibleEmpty, 'login 幂等校验', { sessionId: rootSessionId, workspaceId: wsId }))
      .not.toContain('幂等校验')
    const asyncRecalled = await store.renderRecalledContextAsyncDetailed(
      rootSessionId,
      visibleEmpty,
      'login 幂等校验',
      { sessionId: rootSessionId, workspaceId: wsId },
    )
    expect(asyncRecalled.text).not.toContain('幂等校验')

    const health = store.inspectHealth({ sessionId: rootSessionId, workspaceId: wsId })
    expect(health.summary.codeDriftedCount).toBe(1)
    expect(health.codeDrifted?.some(item => item.id === movedOwner.id && item.missingPaths.includes('src/auth/login.ts'))).toBe(true)
  })

  it('Slot Firewall suppresses conflicting global tech stack on Cargo+TS rewrite while keeping feedback & search', async () => {
    const wsRoot = await makeTempDir('avenlo-r2-ws-')
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf8')
    await writeFile(join(wsRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8')

    const wsId = WorkspaceId('ws-r2-rust')
    const rootSessionId = SessionId('root-r2-rust')

    const { ctx, loop, home } = await createMemoryHost('avenlo-r2-host-', {
      beforeMemoryPlugin: async (hostCtx, hostHome) => {
        registerWorkspace(hostCtx, [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }])
        const seedStore = await MemoryStore.open(join(hostHome, 'avenlo'))
        try {
          seedStore.registerWorkspaceRoot(wsId, wsRoot)
          await seedStore.remember({
            category: 'user_fact',
            text: '使用 CMake 构建 C++20 模块和静态库',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'global cpp rule', nature: 'reported' },
            scope: { kind: 'global' },
            domain: 'project',
            kind: 'convention',
          }, { sessionId: rootSessionId, workspaceId: wsId }, undefined, { confirmed: true })

          await seedStore.remember({
            category: 'user_fact',
            text: '协作时先给结论再列步骤，避免长篇铺垫',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'collaboration feedback', nature: 'reported' },
            scope: { kind: 'global' },
            domain: 'project',
            kind: 'feedback',
          }, { sessionId: rootSessionId, workspaceId: wsId }, undefined, { confirmed: true })

          await seedStore.remember({
            category: 'user_fact',
            text: '当前 Cargo crate 使用 clippy pedantic 检查 Rust 代码',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'workspace rust rule', nature: 'reported' },
            scope: { kind: 'workspace', workspaceId: wsId },
            domain: 'project',
            kind: 'convention',
          }, { sessionId: rootSessionId, workspaceId: wsId })
        } finally {
          seedStore.close()
        }
      },
    })
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // Turn-1 systemPrompt.assemble with pending next-turn input indicating Rust rewrite:
    // fresh <core_memory> suppresses C++ while keeping feedback + Rust.
    root.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '把现有 parser 从 TypeScript 迁移重写成 Rust Cargo crate' }],
      source: { kind: 'user' },
    }))
    const assembly = await ctx.systemPrompt.assemble({
      agent: root,
    })
    const recentBlock = assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
    const coreBlock = extractTagContent(recentBlock, 'core_memory')
    expect(coreBlock).not.toContain('CMake')
    expect(coreBlock).toContain('先给结论再列步骤')
    expect(coreBlock).toContain('Cargo crate')

    // Explicit search via plugin tool remains 100% exempt from firewall suppression
    const toolSearch = await executeSingleTool(ctx, {
      name: 'avenlo_memory_search',
      callId: ToolCallId('r2-explicit-search'),
      arguments: { query: 'CMake' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(toolSearch.isError).toBe(false)
    if (!toolSearch.isError) {
      const records = extractSearchRecords(toolSearch.value)
      expect(records.some(r => r.text.includes('CMake'))).toBe(true)
    }

    // Also verify passive <recalled_memory> suppresses C++ directly on standalone store
    const directStore = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(async () => { directStore.close() })
    directStore.registerWorkspaceRoot(wsId, wsRoot)
    const passiveRecall = directStore.renderRelevantContext(
      rootSessionId,
      new Set<number>(),
      '构建项目模块和静态库需要注意什么检查规则',
      { sessionId: rootSessionId, workspaceId: wsId },
    )
    expect(passiveRecall).not.toContain('CMake')
    expect(passiveRecall).toContain('Cargo crate')
    expect(directStore.search('CMake', undefined, 5, { sessionId: rootSessionId, workspaceId: wsId }).some(r => r.text.includes('CMake')))
      .toBe(true)
  })

  it('CausalOutcomeTracker handles verified passes, idempotency, error regressions, breaker, Plan guard, and pinned/owner-ui', async () => {
    const wsRoot = await makeTempDir('avenlo-r3-ws-')
    const wsId = WorkspaceId('ws-r3-causal')
    const rootSessionId = SessionId('root-r3-causal')
    let planModeRestricted = false
    let pinnedId!: MemoryId
    let ownerId!: MemoryId

    const workspaceEntries: { id: WorkspaceId; path: string; sessionIds: SessionId[] }[] = [
      { id: wsId, path: wsRoot, sessionIds: [rootSessionId] },
    ]
    const { ctx, loop, home } = await createMemoryHost('avenlo-r3-host-', {
      beforeMemoryPlugin: async (hostCtx, hostHome) => {
        registerWorkspace(hostCtx, workspaceEntries)
        hostCtx.provide('planMode', {
          isRestricted: () => planModeRestricted,
        } as never)

        // Seed pinned + owner-ui records BEFORE plugin opens store so live store loads them from disk
        const seedStore = await MemoryStore.open(join(hostHome, 'avenlo'))
        try {
          const pinRes = await seedStore.remember({
            category: 'user_fact',
            text: '始终保留 vitest 覆盖率报告作为置顶策略',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'pinned baseline', nature: 'reported' },
            scope: { kind: 'workspace', workspaceId: wsId },
            domain: 'project',
            kind: 'convention',
          }, { sessionId: rootSessionId, workspaceId: wsId })
          if (pinRes.record === undefined) throw new Error('expected pinned record')
          pinnedId = pinRes.record.id
          await seedStore.setOwnerPreference(pinnedId, { pinned: true }, null, new AbortController().signal, {
            sessionId: rootSessionId,
            workspaceId: wsId,
          })

          const ownerPlan = seedStore.prepareOwner({
            kind: 'remember',
            category: 'user_fact',
            text: 'OwnerUI 配置 vitest 超时基线为 30 秒',
            scope: { kind: 'workspace', workspaceId: wsId },
          }, new AbortController().signal)
          const ownerCommitted = await seedStore.commitOwner(ownerPlan.id, new AbortController().signal)
          if (ownerCommitted.write?.record === undefined) throw new Error('expected owner record')
          ownerId = ownerCommitted.write.record.id
        } finally {
          seedStore.close()
        }
      },
    })
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // Create normal session T0_OWNER memory via live plugin tool
    const normalArgs = {
      category: 'user_fact',
      text: '项目约定：运行 vitest 时使用 --pool=threads 参数防止 worker 泄漏',
      detail: '用户原话约定 vitest 参数',
      nature: 'reported',
      scope: 'workspace',
      domain: 'project',
      kind: 'convention',
    }
    const seedTurn = appendDirectTurnWithRememberCall(
      root,
      1,
      'r3-msg-1',
      '请记住项目规范：运行 vitest 时使用 --pool=threads 参数防止 worker 泄漏',
      'r3-mem-normal',
      normalArgs,
    )
    const rememberNormal = await executeSingleTool(ctx, {
      name: 'avenlo_memory_remember',
      callId: seedTurn.callId,
      arguments: { ...normalArgs, source_seq: seedTurn.userMsg.seq },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(rememberNormal.isError).toBe(false)
    if (rememberNormal.isError) throw new Error('expected normal remember success')
    const normalId = memoryId((rememberNormal.value as { id: string }).id)
    root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const injectViaSearch = async (query: string, suffix: string) => {
      const res = await executeSingleTool(ctx, {
        name: 'avenlo_memory_search',
        callId: ToolCallId(`r3-search-${suffix}`),
        arguments: { query, limit: 10 },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
    }

    // Turn 2: Verified pass (+0.8) + replay idempotency (cite all injected memories so none trigger hit_unadopted)
    root.session.append('turn/start', { turn: 2 })
    await injectViaSearch('vitest', 't2')
    appendAssistantTurnMessage(
      root,
      2,
      '已按记忆配置 vitest --pool=threads 参数、置顶策略 与 OwnerUI vitest 超时基线 并执行测试验证。',
    )
    const passCallId = ToolCallId('r3-verify-pass-2')
    root.session.append('tool/call', {
      turn: 2,
      step: 1,
      callId: passCallId,
      name: 'run_command',
      arguments: JSON.stringify({ command: 'pnpm exec vitest run --pool=threads' }),
    })
    root.session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: passCallId,
        content: [{ type: 'text', text: 'Tests passed' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    root.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Replay same turn/end -> idempotent (no additional boost)
    root.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3: Plan mode guard -> ZERO utility mutation
    planModeRestricted = true
    root.session.append('turn/start', { turn: 3 })
    await injectViaSearch('vitest', 't3-plan')
    appendAssistantTurnMessage(root, 3, '使用 vitest --pool=threads 进行只读验证。')
    const planCallId = ToolCallId('r3-plan-pass')
    root.session.append('tool/call', {
      turn: 3,
      step: 1,
      callId: planCallId,
      name: 'run_command',
      arguments: JSON.stringify({ command: 'pnpm exec vitest run' }),
    })
    root.session.append('tool/result', {
      turn: 3,
      step: 1,
      message: createToolResultMessage({
        callId: planCallId,
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    root.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    planModeRestricted = false

    // Turns 4..11: 8 failed verification turns (including turn/end reason.kind: 'error')
    // Turn 4 (streak=1) emits fallback_surface with helpfulIds=[] (zero reward on verification failure);
    // streak>=2 on turns 5..11 emits 7 * -0.7 = -4.9 -> -4.1 total
    let turnNum = 4
    for (let i = 0; i < 8; i += 1) {
      root.session.append('turn/start', { turn: turnNum })
      await injectViaSearch('vitest', `reg-${i}`)
      appendAssistantTurnMessage(
        root,
        turnNum,
        '遵循 --pool=threads、置顶策略 与 OwnerUI vitest 超时基线 运行测试。',
      )
      const failCallId = ToolCallId(`r3-fail-${turnNum}`)
      root.session.append('tool/call', {
        turn: turnNum,
        step: 1,
        callId: failCallId,
        name: 'run_command',
        arguments: JSON.stringify({ command: 'pnpm exec vitest run --pool=threads' }),
      })
      root.session.append('tool/result', {
        turn: turnNum,
        step: 1,
        message: createToolResultMessage({
          callId: failCallId,
          content: [{ type: 'text', text: 'Test suite failed' }],
          isError: true,
        }),
      }, { surfaceOp: 'append' })
      root.session.append('turn/end', {
        turn: turnNum,
        reason: i === 1
          ? { kind: 'error', error: { code: 'UNKNOWN', message: 'verification crashed' } }
          : { kind: 'completed' },
      })
      turnNum += 1
    }

    // Verify circuit breaker dropped normalId in live plugin prompt assembly while keeping pinnedId & ownerId
    const freshRoot = await loop.create(SessionId('root-r3-after-break'), { provider: 'mock', model: 'mock' })
    workspaceEntries[0]?.sessionIds.push(freshRoot.session.id)
    freshRoot.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'vitest 测试失败了' }],
      source: { kind: 'user' },
    }))
    const postBreakAssembly = await ctx.systemPrompt.assemble({
      agent: freshRoot,
    })
    const postBreakCore = extractTagContent(
      postBreakAssembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? '',
      'core_memory',
    )
    expect(postBreakCore).not.toContain('--pool=threads')
    expect(postBreakCore).toContain('置顶策略')

    // Dispose plugin fiber to flush cleanly, then inspect persisted SQLite scores via MemoryStore.open
    await ctx.fiber.dispose()
    const verifiedStore = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(async () => { verifiedStore.close() })

    const expectedFinalScore = CAUSAL_VERIFIED_PASS_DELTA + 7 * CAUSAL_REGRESSION_DELTA
    expect(verifiedStore.utilityScoreOf(normalId)).toBeCloseTo(expectedFinalScore, 4)
    expect(verifiedStore.utilityScoreOf(normalId)).toBeLessThanOrEqual(CORE_MEMORY_CIRCUIT_BREAK_SCORE)
    expect(verifiedStore.utilityScoreOf(normalId)).toBeLessThan(AUTO_RECALL_CIRCUIT_BREAK_SCORE)
    expect(verifiedStore.utilityScoreOf(pinnedId)).toBeCloseTo(0, 4)
    expect(verifiedStore.utilityScoreOf(ownerId)).toBeCloseTo(CAUSAL_VERIFIED_PASS_DELTA, 4)

    const view = { sessionId: rootSessionId, workspaceId: wsId }
    expect(verifiedStore.renderCoreContext(rootSessionId, new Set<number>(), view)).not.toContain('--pool=threads')
    expect(verifiedStore.renderRelevantContext(rootSessionId, new Set<number>(), 'vitest pool threads', view))
      .not.toContain('--pool=threads')
  })

  it('Turn compartments: routes passive <recalled_memory> by turn compartment while keeping <core_memory> byte-identical across turns', async () => {
    const wsRoot = await makeTempDir('avenlo-r4-ws-')
    const wsId = WorkspaceId('ws-r4-compartments')
    const rootSessionId = SessionId('root-r4-compartments')

    const { ctx, loop, home } = await createMemoryHost('avenlo-r4-host-', {
      beforeMemoryPlugin: async (hostCtx, hostHome) => {
        registerWorkspace(hostCtx, [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }])
        const seedStore = await MemoryStore.open(join(hostHome, 'avenlo'))
        try {
          seedStore.registerWorkspaceRoot(wsId, wsRoot)
          await seedStore.remember({
            category: 'user_fact',
            text: '每天晚上十一点睡前习惯喝一杯热牛奶放松心情',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'daily habit', nature: 'reported' },
            scope: { kind: 'global' },
            domain: 'daily',
            kind: 'life',
          }, { sessionId: rootSessionId, workspaceId: wsId }, undefined, { confirmed: true })

          await seedStore.remember({
            category: 'user_fact',
            text: '前端工程单元测试统一使用 Vitest 框架运行并检查覆盖率',
            source: { sessionId: rootSessionId, seqs: [1], detail: 'project convention', nature: 'reported' },
            scope: { kind: 'workspace', workspaceId: wsId },
            domain: 'project',
            kind: 'convention',
          }, { sessionId: rootSessionId, workspaceId: wsId })
        } finally {
          seedStore.close()
        }
      },
    })
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // Turn 1: capture frozen <core_memory> via systemPrompt.assemble and mark baselineCommitted via runtime-context
    root.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '请用 Vitest 运行单元测试' }],
      source: { kind: 'user' },
    }))
    const turn1Assembly = await ctx.systemPrompt.assemble({
      agent: root,
    })
    const turn1Recent = turn1Assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
    const turn1Core = extractTagContent(turn1Recent, 'core_memory')
    expect(turn1Core.length).toBeGreaterThan(0)

    root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: turn1Recent }],
      source: { kind: 'runtime-context' } as never,
    }), { surfaceOp: 'append' })

    // Turn 2: relational turn -> assemble keeps <core_memory> byte-identical to Turn 1!
    root.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '今晚十一点睡前心情有点累想聊聊天喝点热牛奶' }],
      source: { kind: 'user' },
    }))
    const turn2Assembly = await ctx.systemPrompt.assemble({
      agent: root,
    })
    const turn2Recent = turn2Assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
    const turn2Core = extractTagContent(turn2Recent, 'core_memory')
    expect(turn2Core).toBe(turn1Core)
    expect(Buffer.byteLength(turn2Core, 'utf8')).toBe(Buffer.byteLength(turn1Core, 'utf8'))

    // Passive <recalled_memory> routing across compartments & explicit search exemption
    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(async () => { store.close() })
    store.registerWorkspaceRoot(wsId, wsRoot)

    const view = { sessionId: rootSessionId, workspaceId: wsId }
    const visibleEmpty = new Set<number>()
    const technicalRecall = store.renderRelevantContext(
      rootSessionId,
      visibleEmpty,
      '修复 TypeScript Vitest 覆盖率框架报错',
      view,
    )
    expect(technicalRecall).toContain('Vitest')
    expect(technicalRecall).not.toContain('热牛奶')

    const relationalRecall = store.renderRelevantContext(
      rootSessionId,
      visibleEmpty,
      '今天加班好累想聊聊日常放松和睡前喝热牛奶',
      view,
    )
    expect(relationalRecall).toContain('热牛奶')
    expect(relationalRecall).not.toContain('Vitest')

    // Explicit search stays 100% exempt from compartment filtering
    expect(store.search('热牛奶', undefined, 5, view).some(r => r.text.includes('热牛奶'))).toBe(true)
    expect(store.search('Vitest', undefined, 5, view).some(r => r.text.includes('Vitest'))).toBe(true)
  })
})
