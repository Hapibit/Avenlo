import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolArgsError, type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import UserQuestions, { type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryHost } from '../src/approval.ts'
import { prepareBM25Tokens } from '../src/bm25.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { assertSafeWorkspaceMetadataPaths, normalizeWorkspaceRelativePath } from '../src/code-grounding.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import * as memory from '../src/index.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { rankCrossWorkspaceRecords } from '../src/store-overview.ts'
import { MAX_TOKEN_CACHE, MemoryRecallEngine } from '../src/store-recall.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryId, MemoryRecord, MemoryView } from '../src/types.ts'
import { seedCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool, getOwnerMemoryUi } from './memory-test-helpers.ts'

class NoopAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeRecord(overrides: Omit<Partial<MemoryRecord>, 'id'> & { readonly id: string; readonly text: string }): MemoryRecord {
  const id = memoryId(overrides.id)
  return {
    factId: overrides.factId ?? id,
    category: 'user_fact',
    scope: { kind: 'global' },
    source: { sessionId: SessionId('s-r3'), seqs: [1], detail: 'seed', nature: 'reported' },
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
    id,
  }
}

function makeDoc(records: readonly MemoryRecord[]): MemoryDocument {
  return { format: 2, drafts: [], records: [...records], approvals: [], evolutions: [], cautious: false }
}

function makeToolRunContext(input: {
  readonly name: string
  readonly callId: ToolCallId
  readonly agent: Agent
  readonly signal: AbortSignal
  readonly arguments: unknown
}): ToolRunContext {
  return {
    name: input.name,
    callId: input.callId,
    rootCallId: input.callId,
    token: Symbol(input.name) as ToolExecutionToken,
    arguments: input.arguments,
    agent: input.agent,
    signal: input.signal,
    deferContext() {},
    concludeTurn() {},
  }
}

describe('R3-W4: session lens policy unification, bi-temporal guards, ToolArgsError, path safety, UTF-16 truncation, bounded tokenCache', () => {
  it('enforces incognito, workspace lens, and mutedIds across write/draft/review/forget/recent/study/experience tools while preserving explicit overrides', async () => {
    const home = await makeTempDir('avenlo-r3-lens-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    await mountAgentLoopTestHarness(ctx)
    const agent = await createChatRootAgent(ctx, SessionId('r3-lens-root'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    const globalFact = await ui.remember(agent, '我平时喜欢用深色主题写代码', 'user_fact', 'global', undefined, sig)
    const studyFact = await ui.remember(agent, '红黑树旋转维持黑高平衡', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in globalFact || globalFact.record === undefined || 'cancelled' in studyFact || studyFact.record === undefined) {
      throw new Error('expected seeded records')
    }
    const globalId = globalFact.record.id
    const studyId = studyFact.record.id

    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我改为使用浅色主题写代码，忘记深色主题，另外红黑树旋转我复习记住了' }],
      source: { kind: 'user', rpcId: 'r3-u1' },
    }), { surfaceOp: 'append' })

    // 1. Incognito lens blocks ALL mutating memory tools
    await ui.setSessionLens(agent, 'incognito', sig)
    const remInc = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-inc-rem'),
      name: 'avenlo_memory_remember',
      arguments: { category: 'user_fact', text: '改为使用浅色主题写代码', detail: '口述', nature: 'reported' },
      agent,
      signal: sig,
    })
    expect(remInc.isError).toBe(true)
    expect(JSON.stringify(remInc)).toContain('无痕模式')

    const draftInc = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-inc-draft'),
      name: 'avenlo_memory_draft',
      arguments: { category: 'user_fact', text: '改为使用浅色主题写代码', detail: '口述', nature: 'reported' },
      agent,
      signal: sig,
    })
    expect(draftInc.isError).toBe(true)
    expect(JSON.stringify(draftInc)).toContain('无痕模式')

    const forgetInc = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-inc-forget'),
      name: 'avenlo_memory_forget',
      arguments: { ids: [globalId] },
      agent,
      signal: sig,
    })
    expect(forgetInc.isError).toBe(true)
    expect(JSON.stringify(forgetInc)).toContain('无痕模式')

    const recentInc = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-inc-recent'),
      name: 'avenlo_recent_note',
      arguments: { text: '切到浅色主题', detail: '口述', sharing: 'session' },
      agent,
      signal: sig,
    })
    expect(recentInc.isError).toBe(true)
    expect(JSON.stringify(recentInc)).toContain('无痕模式')

    const studyInc = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-inc-study'),
      name: 'avenlo_memory_study_review',
      arguments: { id: studyId, rating: 3 },
      agent,
      signal: sig,
    })
    expect(studyInc.isError).toBe(true)
    expect(JSON.stringify(studyInc)).toContain('无痕模式')

    // 2. Workspace lens blocks mutating/forgetting/reviewing global records
    await ui.setSessionLens(agent, 'workspace', sig)
    const forgetGlobalInWs = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-ws-forget'),
      name: 'avenlo_memory_forget',
      arguments: { ids: [globalId] },
      agent,
      signal: sig,
    })
    expect(forgetGlobalInWs.isError).toBe(true)

    const correctGlobalInWs = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-ws-correct'),
      name: 'avenlo_memory_correct',
      arguments: { category: 'user_fact', text: '改为使用浅色主题写代码', detail: '口述', nature: 'reported', replaces: globalId },
      agent,
      signal: sig,
    })
    expect(correctGlobalInWs.isError).toBe(true)

    // 3. Full lens + per-record mute blocks forget/correct/study_review/recent_note on muted IDs
    await ui.setSessionLens(agent, 'full', sig)
    await ui.muteRecordForSession(agent, globalId, sig)
    await ui.muteRecordForSession(agent, studyId, sig)

    const forgetMuted = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-muted-forget'),
      name: 'avenlo_memory_forget',
      arguments: { ids: [globalId] },
      agent,
      signal: sig,
    })
    expect(forgetMuted.isError).toBe(true)

    const recentMuted = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-muted-recent'),
      name: 'avenlo_recent_note',
      arguments: { text: '切到浅色主题', detail: '口述', sharing: 'session', memory_ids: [globalId] },
      agent,
      signal: sig,
    })
    expect(recentMuted.isError).toBe(true)

    const studyMuted = await executeSingleTool(ctx, {
      callId: ToolCallId('r3-muted-study'),
      name: 'avenlo_memory_study_review',
      arguments: { id: studyId, rating: 3 },
      agent,
      signal: sig,
    })
    expect(studyMuted.isError).toBe(true)

    // 4. Standalone store + experience tool checks
    const expDir = await makeTempDir('avenlo-r3-exp-')
    const expStore = await MemoryStore.open(expDir)
    cleanups.push(async () => { expStore.close() })
    expStore.setSessionLens(agent.session.id, 'incognito')

    // applySessionPolicyToView preserves explicit overrides while filling omitted fields
    const explicitFull = expStore.applySessionPolicyToView({ sessionId: agent.session.id, lens: 'full' })
    expect(explicitFull.lens).toBe('full')
    const inheritedIncognito = expStore.applySessionPolicyToView({ sessionId: agent.session.id })
    expect(inheritedIncognito.lens).toBe('incognito')

    agent.session.append('turn/start', { turn: 1 })
    const expCallId = ToolCallId('exp-tc-1')
    const callEv = agent.session.append('tool/call', { turn: 1, step: 1, callId: expCallId, name: 'read_file', arguments: '{}' })
    const resultEv = agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: expCallId, isError: false, content: [{ type: 'text', text: 'ok' }] }),
    }, { surfaceOp: 'append' })
    const endEv = agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const candidateId = `${callEv.seq}:${resultEv.seq}:${endEv.seq}`

    await ui.setSessionLens(agent, 'incognito', sig)
    const expTool = agent.ctx.tools.get('avenlo_memory_experience', agent)
    expect(expTool).toBeDefined()
    if (expTool === undefined) return
    const expIncArgs = { action: 'remember', candidate_id: candidateId, category: 'ai_background' }
    await expect(expTool.execute(
      expIncArgs,
      makeToolRunContext({
        name: 'avenlo_memory_experience',
        callId: ToolCallId('exp-exec-1'),
        agent,
        signal: sig,
        arguments: expIncArgs,
      }),
    )).rejects.toThrow(/无痕模式/u)
    const expBadArgs = { action: 'remember', candidate_id: 'bad-id', category: 'ai_background' }
    await expect(expTool.execute(
      expBadArgs,
      makeToolRunContext({
        name: 'avenlo_memory_experience',
        callId: ToolCallId('exp-exec-2'),
        agent,
        signal: sig,
        arguments: expBadArgs,
      }),
    )).rejects.toThrow(ToolArgsError)
  })

  it('enforces bi-temporal validity, lens, and mutedIds in rankCrossWorkspaceRecords and transaction validity in store.get/listApproved', async () => {
    const wsA = WorkspaceId('ws-r3-a')
    const wsB = WorkspaceId('ws-r3-b')
    const sess = SessionId('sess-r3-cross')
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z')
    const pastIso = '2026-06-01T00:00:00.000Z'
    const futureIso = '2026-12-01T00:00:00.000Z'

    const validForeign = makeRecord({
      id: 'cw-valid',
      scope: { kind: 'workspace', workspaceId: wsB },
      text: 'pnpm workspace build cache tuning',
      validFrom: pastIso,
      validTo: futureIso,
    })
    const futureValidFrom = makeRecord({
      id: 'cw-future',
      scope: { kind: 'workspace', workspaceId: wsB },
      text: 'pnpm workspace build cache future',
      validFrom: futureIso,
    })
    const expiredValidTo = makeRecord({
      id: 'cw-validto-expired',
      scope: { kind: 'workspace', workspaceId: wsB },
      text: 'pnpm workspace build cache old validTo',
      validTo: pastIso,
    })
    const closedOccurredTo = makeRecord({
      id: 'cw-closed-event',
      scope: { kind: 'workspace', workspaceId: wsB },
      text: 'pnpm workspace build cache closed ghost',
      occurredTo: pastIso,
    })
    const expiredAt = makeRecord({
      id: 'cw-expiresAt',
      scope: { kind: 'workspace', workspaceId: wsB },
      text: 'pnpm workspace build cache expired',
      expiresAt: pastIso,
    })
    const doc = makeDoc([validForeign, futureValidFrom, expiredValidTo, closedOccurredTo, expiredAt])

    const fullView: MemoryView = { sessionId: sess, workspaceId: wsA }
    const hits = rankCrossWorkspaceRecords({
      memories: doc,
      query: 'pnpm workspace build cache',
      resolvedView: fullView,
      tokensFor: item => prepareBM25Tokens(item.text),
      limit: 10,
      nowMs,
    })
    expect(hits.map(h => h.record.id)).toEqual([validForeign.id])

    expect(rankCrossWorkspaceRecords({
      memories: doc,
      query: 'pnpm workspace build cache',
      resolvedView: { ...fullView, lens: 'incognito' },
      tokensFor: item => prepareBM25Tokens(item.text),
      limit: 10,
      nowMs,
    })).toEqual([])

    expect(rankCrossWorkspaceRecords({
      memories: doc,
      query: 'pnpm workspace build cache',
      resolvedView: { ...fullView, lens: 'workspace' },
      tokensFor: item => prepareBM25Tokens(item.text),
      limit: 10,
      nowMs,
    })).toEqual([])

    expect(rankCrossWorkspaceRecords({
      memories: doc,
      query: 'pnpm workspace build cache',
      resolvedView: { ...fullView, mutedIds: new Set([validForeign.id]) },
      tokensFor: item => prepareBM25Tokens(item.text),
      limit: 10,
      nowMs,
    })).toEqual([])

    // Store-level get(), listApproved(), and recallCrossWorkspace() checks
    const dir = await makeTempDir('avenlo-r3-bitemp-')
    const futureRec = makeRecord({
      id: 'bitemp-future-validfrom',
      text: 'Future validFrom schedule item',
      scope: { kind: 'workspace', workspaceId: wsB },
      source: { sessionId: sess, seqs: [2], detail: 'seed', nature: 'reported' },
      validFrom: '2099-01-01T00:00:00.000Z',
    })
    const expiredValidToRec = makeRecord({
      id: 'bitemp-past-validto',
      text: 'Expired validTo schedule item',
      scope: { kind: 'workspace', workspaceId: wsB },
      source: { sessionId: sess, seqs: [3], detail: 'seed', nature: 'reported' },
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2026-01-02T00:00:00.000Z',
    })
    seedCoreMemoryDoc(dir, { records: [futureRec, expiredValidToRec] })
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const viewB: MemoryView = { sessionId: sess, workspaceId: wsB }
    const savedForeign = (await store.remember({
      category: 'user_fact',
      text: 'Cross workspace pnpm cache strategy',
      scope: { kind: 'workspace', workspaceId: wsB },
      source: { sessionId: sess, seqs: [1], detail: 'seed', nature: 'reported' },
    }, viewB)).record!

    // Future validFrom and expired validTo are filtered by get() and listApproved(), while history() preserves them for audit
    expect(store.get(futureRec.id, viewB)).toBeUndefined()
    expect(store.get(expiredValidToRec.id, viewB)).toBeUndefined()
    expect(store.listApproved(viewB).map(r => r.id)).not.toContain(futureRec.id)
    expect(store.listApproved(viewB).map(r => r.id)).not.toContain(expiredValidToRec.id)
    expect(store.history(viewB).map(r => r.id)).toContain(futureRec.id)
    expect(store.history(viewB).map(r => r.id)).toContain(expiredValidToRec.id)

    // recallCrossWorkspace automatically honors registered session lens & mutedIds even with bare view
    expect(store.recallCrossWorkspace('pnpm cache', fullView, 5).map(h => h.record.id)).toEqual([savedForeign.id])
    store.setSessionLens(sess, 'workspace')
    expect(store.recallCrossWorkspace('pnpm cache', fullView, 5)).toEqual([])
    store.setSessionLens(sess, 'full')
    store.muteRecordForSession(sess, savedForeign.id)
    expect(store.recallCrossWorkspace('pnpm cache', fullView, 5)).toEqual([])
  })

  it('throws ToolArgsError with actionable self-correction guidance on invalid tool arguments', async () => {
    const home = await makeTempDir('avenlo-r3-args-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    await mountAgentLoopTestHarness(ctx)
    const agent = await createChatRootAgent(ctx, SessionId('r3-args-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我每天晚上十点准时散步' }],
      source: { kind: 'user', rpcId: 'r3-args-u1' },
    }), { surfaceOp: 'append' })

    const execDirect = async (toolName: string, args: Record<string, unknown>) => {
      const tool = agent.ctx.tools.get(toolName, agent)
      if (tool === undefined) throw new Error(`missing tool ${toolName}`)
      return tool.execute(args, makeToolRunContext({
        name: toolName,
        callId: ToolCallId(`call-${toolName}`),
        agent,
        signal: sig,
        arguments: args,
      }))
    }

    await expect(execDirect('avenlo_memory_search', { query: '散步', limit: 99 })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_memory_correct', {
      category: 'user_fact', text: '我每天晚上十点准时散步', detail: '口述', nature: 'reported', replaces: '   ',
    })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_memory_draft', {
      category: 'user_fact', text: '我每天晚上十点准时散步', detail: '口述', nature: 'reported', replaces: 'missing-id',
    })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_memory_forget', { ids: [''] })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_recent_note', {
      text: '我每天晚上十点准时散步', detail: '口述', sharing: 'session',
    })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_recent_note', {
      text: '晚十点散步', detail: '口述', sharing: 'session', memory_ids: ['nonexistent-id'],
    })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_memory_study_review', { id: 'm-1', rating: 9 })).rejects.toThrow(ToolArgsError)
    await expect(execDirect('avenlo_memory_study_review', { id: '   ', rating: 3 })).rejects.toThrow(ToolArgsError)
  })

  it('blocks Windows NT device path prefixes, truncates approval text surrogate-safely, and enforces bounded LRU tokenCache', async () => {
    const wsRoot = await makeTempDir('avenlo-r3-bounds-')

    // 1. Windows NT device prefixes blocked in normalizeWorkspaceRelativePath and assertSafeWorkspaceMetadataPaths
    const devicePaths = [
      '\\\\.\\C:\\ws\\src\\a.ts',
      '//./C:/ws/src/a.ts',
      '\\\\?\\C:\\ws\\src\\a.ts',
      '//?/C:/ws/src/a.ts',
      '\\??\\C:\\ws\\src\\a.ts',
      '/??/C:/ws/src/a.ts',
      '\\\\.\\pipe\\avenlo',
    ]
    for (const devPath of devicePaths) {
      expect(normalizeWorkspaceRelativePath(devPath, wsRoot)).toEqual({ ok: false, reason: 'outside-workspace' })
      expect(() => { assertSafeWorkspaceMetadataPaths({ anchoredPaths: [devPath] }, wsRoot) }).toThrow()
      expect(() => { assertSafeWorkspaceMetadataPaths({ globs: [devPath] }, wsRoot) }).toThrow()
      expect(() => { assertSafeWorkspaceMetadataPaths({ artifactRef: devPath }, wsRoot) }).toThrow()
    }

    // 2. UTF-16 surrogate-pair safe truncation in MemoryHost review descriptions
    const store = await MemoryStore.open(wsRoot)
    cleanups.push(async () => { store.close() })
    const view: MemoryView = { sessionId: SessionId('r3-utf16') }
    const source = { sessionId: view.sessionId, seqs: [1], detail: 'seed', nature: 'reported' as const }
    const boundaryText = `${'a'.repeat(59)}🚀尾随内容不会被截成孤立高代理`
    const derivedSourceRec = (await store.remember({ category: 'user_fact', text: boundaryText, scope: { kind: 'global' }, source }, view)).record!
    const parentRec = (await store.remember({ category: 'user_fact', text: '旧的待替换父事实', scope: { kind: 'global' }, source }, view)).record!
    const derivedChild = (await store.remember({
      category: 'user_fact', text: `${'b'.repeat(59)}🎉派生子项正文`, scope: { kind: 'global' }, source, derivedFrom: [parentRec.id],
    }, view)).record!
    expect(derivedChild).toBeDefined()
    const draft = await store.propose({
      category: 'user_fact',
      text: '更新后的父事实',
      scope: { kind: 'global' },
      source,
      replaces: parentRec.id,
      derivedFrom: [derivedSourceRec.id],
    }, undefined, view)

    const captured: AskUserQuestionRequest[] = []
    const host = new MemoryHost(store, async (req) => {
      captured.push(req)
      return { answers: req.questions.map(q => ({ id: q.id, selected: ['保留草稿'] })) }
    })
    await host.confirm(draft.id, { view })
    const desc = captured[0]?.questions[0]?.options?.[0]?.description ?? ''
    expect(desc).toContain('派生自：')
    expect(desc).toContain('连带影响派生条目')
    expect(desc.isWellFormed()).toBe(true)

    // 3. Bounded LRU tokenCache eviction & archive/invalidation cleanup
    const engine = new MemoryRecallEngine()
    const records: MemoryRecord[] = []
    for (let i = 0; i < MAX_TOKEN_CACHE + 10; i += 1) {
      const rec = makeRecord({ id: `tok-${String(i)}`, text: `memory token sample ${String(i)}` })
      records.push(rec)
      if (i === MAX_TOKEN_CACHE - 1) {
        // Touch tok-0 right before overflow so tok-0 stays hot and tok-1 is evicted instead
        const first = records[0]
        if (first !== undefined) engine.tokensFor(first)
      }
      engine.tokensFor(rec)
    }
    expect(engine.tokenCacheSize()).toBe(MAX_TOKEN_CACHE)
    const id0: MemoryId = memoryId('tok-0')
    const id1: MemoryId = memoryId('tok-1')
    expect(engine.tokenCacheHas(id0)).toBe(true)
    expect(engine.tokenCacheHas(id1)).toBe(false)

    // Archiving/superseding records cleans them from tokenCache on onContentChanged
    const keepActive = records[MAX_TOKEN_CACHE]
    const archived = records[MAX_TOKEN_CACHE + 1]
    if (keepActive === undefined || archived === undefined) throw new Error('expected boundary records')
    engine.onContentChanged(makeDoc([keepActive, { ...archived, status: 'superseded' }]))
    expect(engine.tokenCacheHas(keepActive.id)).toBe(true)
    expect(engine.tokenCacheHas(archived.id)).toBe(false)

    engine.purgeCardIds([keepActive.id])
    expect(engine.tokenCacheHas(keepActive.id)).toBe(false)
  })
})
