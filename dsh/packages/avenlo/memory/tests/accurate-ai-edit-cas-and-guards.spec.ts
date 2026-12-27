import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { MemoryHost } from '../src/approval.ts'
import { isRelatedReplacementTarget } from '../src/authority.ts'
import { assertExpectedMemoryRevMatches, resolveMemoryRecordRev } from '../src/authority-replacement-guards.ts'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { bumpMemoryDocRevInTx, loadMemoryRecordById, upsertMemoryRecordInTx } from '../src/core-memory-dao.ts'
import { memoryId } from '../src/durable.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/types.ts'
import { resolveWriteGateFromOptions } from '../src/write-gate.ts'
import { executeSingleTool } from './memory-test-helpers.ts'

class SingleCallDriver extends LlmAdapter {
  pending: { readonly name: string; readonly args: () => object } | undefined
  private serial = 0

  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.pending
    this.pending = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`cas-guard-${String(++this.serial)}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function createCasFixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-cas-guards-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-cas-guards-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(question => ({ id: question.id, selected: ['取消'] })),
  }))

  await ctx.plugin(memory)
  const adapter = new SingleCallDriver()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('cas-guard-root'), { provider: 'mock', model: 'mock' })

  const send = async (text: string, toolName: string, args: object) => {
    const msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `rpc-${String(agent.session.seq)}` },
    })
    adapter.pending = { name: toolName, args: () => args }
    agent.followup(msg)
    await agent.whenIdle()
    return agent.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message
  }

  const openStore = async () => {
    const store = await MemoryStore.open(join(root, 'avenlo'))
    cleanups.push(async () => { store.close() })
    return store
  }

  return { ctx, agent, send, openStore, view: { sessionId: agent.session.id } }
}

function makeRecord(overrides: Partial<MemoryRecord> & { readonly text: string }): MemoryRecord {
  return {
    id: memoryId('rec-unslotted'),
    factId: memoryId('fact-unslotted'),
    category: 'user_fact',
    scope: { kind: 'global' },
    source: { sessionId: SessionId('s-cas'), seqs: [1], detail: '原话', nature: 'reported' },
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
  }
}

interface SearchRecordShape {
  readonly id: string
  readonly text: string
  readonly rev?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSearchRecordShape(value: unknown): value is SearchRecordShape {
  if (!isPlainRecord(value)) return false
  const id = value['id']
  const text = value['text']
  const rev = value['rev']
  return typeof id === 'string' && typeof text === 'string' && (rev === undefined || typeof rev === 'string')
}

function extractSearchRecords(toolValue: unknown): {
  readonly structured: readonly SearchRecordShape[]
  readonly rendered: readonly SearchRecordShape[]
} {
  if (!isPlainRecord(toolValue)) {
    throw new Error('expected search tool value object')
  }
  const rawRecords = toolValue['records']
  const rawResult = toolValue['result']
  if (!Array.isArray(rawRecords) || typeof rawResult !== 'string') {
    throw new Error('expected records array and result string on search tool output')
  }
  const parsed: unknown = JSON.parse(rawResult)
  const renderedRaw = isPlainRecord(parsed) ? parsed['records'] : undefined
  if (!Array.isArray(renderedRaw)) {
    throw new Error('expected records array inside rendered search JSON')
  }
  return {
    structured: rawRecords.filter(isSearchRecordShape),
    rendered: renderedRaw.filter(isSearchRecordShape),
  }
}

describe('OPT-R10-P4: search rev CAS and unslotted replacement guards', () => {
  it('emits rev on avenlo_memory_search, fails closed on stale expected_rev without mutating, and succeeds on matching rev or bodySha256', async () => {
    const h = await createCasFixture()

    const saved = await h.send('记住前端 React 用 Zustand 管理状态', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: 'React 用 Zustand',
      detail: '状态管理选型',
      nature: 'reported',
      scope: 'global',
    })
    expect(saved?.isError).not.toBe(true)

    const initialStore = await h.openStore()
    const stored = initialStore.listApproved(h.view).find(row => row.text === 'React 用 Zustand')
    expect(stored).toBeDefined()
    if (stored === undefined) return
    expect(stored.serialNo).toBeDefined()
    expect(stored.bodySha256).toBeTruthy()
    const expectedSerialRev = String(stored.serialNo)

    const searched = await executeSingleTool(h.ctx, {
      name: 'avenlo_memory_search',
      callId: ToolCallId('cas-search-1'),
      arguments: { query: 'Zustand', limit: 5 },
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(searched.isError).toBe(false)
    const { structured, rendered } = extractSearchRecords(searched.value)
    const hitStructured = structured.find(row => row.id === stored.id)
    const hitRendered = rendered.find(row => row.id === stored.id)
    expect(hitStructured?.rev).toBe(expectedSerialRev)
    expect(hitRendered?.rev).toBe(expectedSerialRev)

    // 1. Stale expected_rev MUST fail closed and leave the target untouched.
    const staleAttempt = await h.send('改一下，React 状态管理换用 Jotai', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: 'React 改用 Jotai',
      detail: '陈旧版本尝试',
      nature: 'reported',
      scope: 'global',
      replaces: stored.id,
      expected_rev: '999999',
    })
    expect(staleAttempt?.isError).toBe(true)
    expect(JSON.stringify(staleAttempt?.content)).toContain('avenlo_memory_search')

    // 2. Empty expected_rev MUST also fail closed without mutating.
    const emptyRevAttempt = await h.send('改一下，React 状态管理换用 Jotai', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: 'React 改用 Jotai',
      detail: '空版本尝试',
      nature: 'reported',
      scope: 'global',
      replaces: stored.id,
      expected_rev: '',
    })
    expect(emptyRevAttempt?.isError).toBe(true)
    expect(JSON.stringify(emptyRevAttempt?.content)).toContain('avenlo_memory_search')

    const afterRejected = (await h.openStore()).listApproved(h.view)
    expect(afterRejected.map(row => row.text)).toContain('React 用 Zustand')
    expect(afterRejected.map(row => row.text)).not.toContain('React 改用 Jotai')

    // 3. Matching expected_rev from avenlo_memory_search MUST succeed.
    const matchingAttempt = await h.send('改一下，React 状态管理换用 Jotai', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: 'React 改用 Jotai',
      detail: '携带最新 rev 更正',
      nature: 'reported',
      scope: 'global',
      replaces: stored.id,
      expected_rev: hitStructured?.rev,
    })
    expect(matchingAttempt?.isError).not.toBe(true)

    const afterFirstCorrect = (await h.openStore()).listApproved(h.view)
    const jotaiRow = afterFirstCorrect.find(row => row.text === 'React 改用 Jotai')
    expect(jotaiRow).toBeDefined()
    expect(afterFirstCorrect.map(row => row.text)).not.toContain('React 用 Zustand')
    if (jotaiRow === undefined) return
    expect(jotaiRow.serialNo).toBeGreaterThan(stored.serialNo ?? 0)
    expect(jotaiRow.bodySha256).toBeTruthy()

    // 4. Matching expected_rev via target.bodySha256 MUST also succeed.
    const shaCorrect = await h.send('改一下，React 状态管理换用 Redux Toolkit', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: 'React 改用 Redux Toolkit',
      detail: '携带 bodySha256 更正',
      nature: 'reported',
      scope: 'global',
      replaces: jotaiRow.id,
      expected_rev: jotaiRow.bodySha256,
    })
    expect(shaCorrect?.isError).not.toBe(true)
    const finalTexts = (await h.openStore()).listApproved(h.view).map(row => row.text)
    expect(finalTexts).toContain('React 改用 Redux Toolkit')
    expect(finalTexts).not.toContain('React 改用 Jotai')
  })

  it('rejects unknown expected_rev on avenlo_memory_remember and verifies helper edge cases', async () => {
    const h = await createCasFixture()
    const badRemember = await h.send('记住团队周三代码评审', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '团队周三代码评审',
      detail: '约定',
      nature: 'reported',
      expected_rev: '1',
    })
    expect(badRemember?.isError).toBe(true)

    expect(resolveMemoryRecordRev({ serialNo: 4, bodySha256: 'abc123' })).toBe('4')
    expect(resolveMemoryRecordRev({ bodySha256: 'abc123' })).toBe('abc123')
    expect(resolveMemoryRecordRev({})).toBeUndefined()
    expect(() => { assertExpectedMemoryRevMatches('4', { id: memoryId('r1'), serialNo: 4 }) }).not.toThrow()
    expect(() => { assertExpectedMemoryRevMatches('abc123', { id: memoryId('r1'), serialNo: 4, bodySha256: 'abc123' }) }).not.toThrow()
    expect(() => { assertExpectedMemoryRevMatches('3', { id: memoryId('r1'), serialNo: 4, bodySha256: 'abc123' }) }).toThrow(/avenlo_memory_search/u)
    expect(() => { assertExpectedMemoryRevMatches('1', { id: memoryId('r1') }) }).toThrow(/avenlo_memory_search/u)

    const invokeRevCheck = (
      rawExpectedRev: unknown,
      target: Parameters<typeof assertExpectedMemoryRevMatches>[1],
    ): void => {
      Reflect.apply(assertExpectedMemoryRevMatches, undefined, [rawExpectedRev, target])
    }
    const targetRev = { id: memoryId('r1'), serialNo: 4, bodySha256: 'abc123' }
    for (const invalidRev of [123, null, { rev: '4' }, true, ['4']]) {
      let caught: unknown
      try {
        invokeRevCheck(invalidRev, targetRev)
      } catch (error: unknown) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(TypeError)
      expect(caught instanceof Error ? caught.message : '').toContain('expected_rev 必须为有效的非空修订令牌')
    }
  })

  it('fails closed in resolveWriteGateFromOptions when only expectedRev or policyEpoch is provided or values are invalid', async () => {
    expect(resolveWriteGateFromOptions(undefined)).toBeUndefined()
    expect(resolveWriteGateFromOptions({})).toBeUndefined()
    expect(resolveWriteGateFromOptions({ expectedRev: 2, policyEpoch: 1 })).toMatchObject({
      expectedRev: 2,
      policyEpoch: 1,
    })
    expect(() => resolveWriteGateFromOptions({ expectedRev: 2 })).toThrow(/requires both expectedRev and policyEpoch/u)
    expect(() => resolveWriteGateFromOptions({ policyEpoch: 1 })).toThrow(/requires both expectedRev and policyEpoch/u)
    expect(() => resolveWriteGateFromOptions({ expectedRev: -1, policyEpoch: 0 })).toThrow(/non-negative safe integers/u)
    expect(() => resolveWriteGateFromOptions({ expectedRev: Number.NaN, policyEpoch: 0 })).toThrow(/non-negative safe integers/u)

    const h = await createCasFixture()
    const store = await h.openStore()
    await expect(store.remember({
      category: 'user_fact',
      text: '部分写门控参数不得静默绕过',
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [1], detail: 'partial-gate', nature: 'reported' },
    }, h.view, undefined, { expectedRev: 0 })).rejects.toThrow(/requires both expectedRev and policyEpoch/u)
    expect(store.listApproved(h.view).some(row => row.text.includes('部分写门控参数'))).toBe(false)
  })

  it('rejects generic-verb replacement of unrelated unslotted records while preserving anchored unslotted updates', async () => {
    const reactZustand = makeRecord({ id: memoryId('rec-react'), text: 'React 用 Zustand' })
    const reactEn = makeRecord({ id: memoryId('rec-react-en'), text: 'React uses Zustand' })
    const changelogRule = makeRecord({ id: memoryId('rec-changelog'), text: '发布前需要更新 CHANGELOG' })
    const hometown = makeRecord({ id: memoryId('rec-home'), text: '老家在成都' })
    const authTimeout = makeRecord({ id: memoryId('rec-auth'), text: '单次超时设为 30 秒', topic: '认证模块' })
    const directOpts = { directOwnerUtterance: true, proposedCategory: 'user_fact' as const }

    // Unrelated unslotted replacements with generic verbs MUST be rejected.
    expect(isRelatedReplacementTarget('改一下', 'PostgreSQL 端口 5432', reactZustand, directOpts)).toBe(false)
    expect(isRelatedReplacementTarget('改一下，PostgreSQL 端口 5432', 'PostgreSQL 端口 5432', reactZustand, directOpts)).toBe(false)
    expect(isRelatedReplacementTarget('改一下，PostgreSQL 用 5432', 'PostgreSQL 用 5432', reactZustand, directOpts)).toBe(false)
    expect(isRelatedReplacementTarget('update it, PostgreSQL uses port 5432', 'PostgreSQL uses port 5432', reactEn, directOpts)).toBe(false)
    expect(isRelatedReplacementTarget('更新一下，PostgreSQL 端口 5432', 'PostgreSQL 端口 5432', changelogRule, directOpts)).toBe(false)

    // Anchored unslotted replacements sharing >= 1 meaningful token/entity/topic MUST remain allowed.
    expect(isRelatedReplacementTarget('改一下，React 改用 Jotai', 'React 改用 Jotai', reactZustand, directOpts)).toBe(true)
    expect(isRelatedReplacementTarget('修改一下，老家其实是重庆', '老家在重庆', hometown, directOpts)).toBe(true)
    expect(isRelatedReplacementTarget('改一下认证模块，超时调成 60 秒', '认证模块超时调成 60 秒', authTimeout, directOpts)).toBe(true)

    // End-to-end tool execution blocks unrelated unslotted overwrite with generic verb.
    const h = await createCasFixture()
    const seed = await h.send('记住 React 用 Zustand', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: 'React 用 Zustand',
      detail: '架构选型',
      nature: 'reported',
      scope: 'global',
    })
    expect(seed?.isError).not.toBe(true)
    const reactRec = (await h.openStore()).listApproved(h.view).find(row => row.text === 'React 用 Zustand')
    expect(reactRec).toBeDefined()
    if (reactRec === undefined) return

    const badReplace = await h.send('改一下，PostgreSQL 端口 5432', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: 'PostgreSQL 端口 5432',
      detail: '误替换无关 unslotted 条目',
      nature: 'reported',
      scope: 'global',
      replaces: reactRec.id,
      expected_rev: String(reactRec.serialNo),
    })
    expect(badReplace?.isError).toBe(true)
    expect(JSON.stringify(badReplace?.content)).toContain('无主题关联')

    const surviving = (await h.openStore()).listApproved(h.view).map(row => row.text)
    expect(surviving).toContain('React 用 Zustand')
    expect(surviving).not.toContain('PostgreSQL 端口 5432')
  })

  it('atomically rejects TOCTOU concurrent mutations inside BEGIN IMMEDIATE via expectedRecordRev CAS', async () => {
    const h = await createCasFixture()
    const storeA = await h.openStore()
    const storeB = await h.openStore()

    const seeded = await storeA.remember({
      category: 'user_fact',
      text: '前端状态管理采用 Zustand',
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
    }, h.view)
    const rec = seeded.record
    expect(rec).toBeDefined()
    if (rec === undefined || rec.serialNo === undefined) throw new Error('expected seeded record with serialNo')
    const capturedRev = String(rec.serialNo)

    // 1. Concurrent correction supersedes R after caller read rev -> atomic reject inside BEGIN IMMEDIATE
    const winner = await storeB.correct({
      category: 'user_fact',
      text: '前端状态管理改用 Redux Toolkit',
      replaces: rec.id,
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [2], detail: 'winner', nature: 'reported' },
    }, h.view)
    expect(winner.state).toBe('active')

    await expect(storeA.correct({
      category: 'user_fact',
      text: '前端状态管理改用 Jotai',
      replaces: rec.id,
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [3], detail: 'stale-loser', nature: 'reported' },
    }, h.view, undefined, {
      expectedRecordRev: { recordId: rec.id, expectedRev: capturedRev },
    })).rejects.toThrow(/更正版本校验失败[\s\S]*avenlo_memory_search/u)

    await storeA.syncIfStaleOnDisk()
    expect(storeA.listApproved(h.view).map(row => row.text)).toContain('前端状态管理改用 Redux Toolkit')
    expect(storeA.listApproved(h.view).map(row => row.text)).not.toContain('前端状态管理改用 Jotai')

    // 2. Cross-process in-place serialNo bump while record stays active -> stale storeA MUST still reject atomically inside BEGIN IMMEDIATE
    const activeTarget = storeA.listApproved(h.view).find(row => row.text === '前端状态管理改用 Redux Toolkit')
    expect(activeTarget).toBeDefined()
    if (activeTarget === undefined || activeTarget.serialNo === undefined) throw new Error('expected activeTarget')
    const staleRev = String(activeTarget.serialNo)
    const coreDb = openCoreDb(resolveCoreDbPath(storeA.getCoreDb().dbPath))
    coreDb.withImmediateTx((_db, prepare) => {
      const live = loadMemoryRecordById(coreDb, activeTarget.id)
      if (live === undefined) throw new Error('expected live row in sqlite')
      upsertMemoryRecordInTx(prepare, { ...live, serialNo: (live.serialNo ?? 0) + 50, bodySha256: 'concurrent-sha-bump' })
      bumpMemoryDocRevInTx(prepare)
    })

    await expect(storeA.correct({
      category: 'user_fact',
      text: '前端状态管理改用 Pinia',
      replaces: activeTarget.id,
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [4], detail: 'stale-serial', nature: 'reported' },
    }, h.view, undefined, {
      expectedRecordRev: { recordId: activeTarget.id, expectedRev: staleRev },
    })).rejects.toThrow(/更正版本校验失败[\s\S]*avenlo_memory_search/u)

    // 3. MemoryHost.write confirmation-window TOCTOU: concurrent mutation while confirmation dialog is open rejects inside BEGIN IMMEDIATE
    const confirmSeed = await storeA.remember({
      category: 'user_fact',
      text: '数据库引擎采用 PostgreSQL 16',
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [5], detail: 'db-seed', nature: 'reported' },
    }, h.view)
    const dbRec = confirmSeed.record
    expect(dbRec).toBeDefined()
    if (dbRec === undefined || dbRec.serialNo === undefined) throw new Error('expected dbRec with serialNo')
    const capturedDbRev = String(dbRec.serialNo)
    const host = new MemoryHost(storeA, async (request) => {
      await storeB.syncIfStaleOnDisk()
      await storeB.correct({
        category: 'user_fact',
        text: '数据库引擎改用 PostgreSQL 17',
        replaces: dbRec.id,
        scope: { kind: 'global' },
        source: { sessionId: h.view.sessionId, seqs: [6], detail: 'racer-during-confirm', nature: 'reported' },
      }, h.view)
      return { answers: request.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })) }
    })
    await expect(host.write({
      category: 'user_fact',
      text: '数据库引擎改用 MySQL 8',
      replaces: dbRec.id,
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [7], detail: 'confirm-toctou', nature: 'reported' },
    }, h.view, {
      view: h.view,
      verifiedSourceText: '数据库引擎改用 MySQL 8',
      expectedRecordRev: { recordId: dbRec.id, expectedRev: capturedDbRev },
    }, true)).rejects.toThrow(/更正版本校验失败[\s\S]*avenlo_memory_search/u)
    await storeA.syncIfStaleOnDisk()
    expect(storeA.listApproved(h.view).map(row => row.text)).toContain('数据库引擎改用 PostgreSQL 17')
    expect(storeA.listApproved(h.view).map(row => row.text)).not.toContain('数据库引擎改用 MySQL 8')

    closeCoreDb(coreDb.dbPath)
  })
})
