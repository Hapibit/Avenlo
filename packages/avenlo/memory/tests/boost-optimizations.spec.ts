import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { isKnowledgeBaseDuplicateText } from '../src/authority.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryId } from '../src/types.ts'
import { createRuntimeVectorCache, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { VectorCache } from '../src/vector-cache.ts'
import {
  applyRetrievalFeedback,
  DEFAULT_MEMO_HARNESS_KNOBS,
  defaultMemoHarnessState,
  parseMemoHarnessState,
} from '../src/retrieval-harness.ts'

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

class SimpleTestAdapter extends LlmAdapter {
  pendingTool: { readonly name: string; readonly args: () => object } | undefined
  readonly requests: GenerateOptions[] = []
  private serial = 0

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const call = this.pendingTool
    this.pendingTool = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`boost-tc-${++this.serial}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractCoreBlock(req: GenerateOptions): string | undefined {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i]!
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.includes('<core_memory>')) {
        const match = /<core_memory>[\s\S]*?<\/core_memory>/u.exec(block.text)
        if (match !== null) return match[0]
      }
    }
  }
  return undefined
}

describe('memory boost optimizations', () => {
  it('consolidates vectors into memory-index.sqlite without creating memory-vectors.sqlite and supports strictly read-only legacy fallback', async () => {
    const dir = await makeTempDir('avenlo-vec-unify-')
    const legacyPath = join(dir, 'memory-vectors.sqlite')
    const vec1 = Array.from(new Float32Array([0.6, 0.8, 0]))

    const db1 = new MemoryRuntimeDb(dir)
    const cache1 = createRuntimeVectorCache(db1, legacyPath)
    expect(cache1.saveEmbedding('card-1', 'rev-a', 'model-v1', vec1)).toBe(true)
    expect(cache1.load([{ id: 'card-1', revision: 'rev-a' }], 'model-v1').get('card-1')).toEqual(vec1)
    // Revision / model mismatch returns empty
    expect(cache1.load([{ id: 'card-1', revision: 'rev-b' }], 'model-v1').size).toBe(0)
    expect(cache1.load([{ id: 'card-1', revision: 'rev-a' }], 'model-v2').size).toBe(0)
    cache1.close()
    db1.close()

    // memory-index.sqlite MUST exist as a regular file and memory-vectors.sqlite MUST NOT be created
    expect((await stat(join(dir, 'memory-index.sqlite'))).isFile()).toBe(true)
    await expect(stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' })

    // Reopen memory-index.sqlite -> vector persists
    const db2 = new MemoryRuntimeDb(dir)
    const cache2 = createRuntimeVectorCache(db2, legacyPath)
    expect(cache2.load([{ id: 'card-1', revision: 'rev-a' }], 'model-v1').get('card-1')).toEqual(vec1)
    cache2.resetModel('model-v1')
    expect(cache2.load([{ id: 'card-1', revision: 'rev-a' }], 'model-v1').size).toBe(0)
    cache2.close()
    db2.close()

    // Seed a non-WAL (DELETE journal mode) legacy memory-vectors.sqlite and verify read-only load()
    // creates ZERO -wal/-shm sidecars and leaves file mtime/size untouched (Plan-mode zero-disk-write)
    const legacy = new VectorCache(legacyPath)
    expect(legacy.saveEmbedding('legacy-card', 'rev-legacy', 'model-legacy', [1, 0, 0])).toBe(true)
    legacy.close()
    const switchToDelete = new DatabaseSync(legacyPath)
    switchToDelete.exec('PRAGMA journal_mode = DELETE;')
    switchToDelete.close()
    const legacyStatBefore = await stat(legacyPath)

    const db3 = new MemoryRuntimeDb(dir)
    const cache3 = createRuntimeVectorCache(db3, legacyPath)
    expect(cache3.load([{ id: 'legacy-card', revision: 'rev-legacy' }], 'model-legacy').get('legacy-card')).toEqual([1, 0, 0])
    cache3.close()
    db3.close()
    const legacyStatAfter = await stat(legacyPath)
    expect(legacyStatAfter.size).toBe(legacyStatBefore.size)
    expect(legacyStatAfter.mtimeMs).toBe(legacyStatBefore.mtimeMs)
    await expect(stat(`${legacyPath}-wal`)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(`${legacyPath}-shm`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes memories.json write lock from format-2 recall, preserves Plan-mode zero-disk-write, and flushes dirty usage on teardown', async () => {
    const dir = await makeTempDir('avenlo-recall-lockfree-')
    const store = await MemoryStore.open(dir)
    const sessionId = SessionId('sess-lockfree')
    const created = await store.remember({
      category: 'user_fact',
      text: '我每天早上八点喝美式咖啡',
      source: { sessionId, seqs: [1], detail: 'user statement', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId })
    expect(created.record).toBeDefined()
    const recordId = created.record!.id
    const memoriesPath = join(dir, 'memories.json')
    const rawBeforeRecall = await readFile(memoriesPath, 'utf8')

    // Plan Mode (readOnly: true as 6th arg) MUST NOT increment useCount or dirty usage stats
    const planOutcome = await store.recallDetailed('早上喝美式咖啡', { sessionId }, undefined, 5, undefined, { readOnly: true })
    expect(planOutcome.records.map(r => r.id)).toContain(recordId)
    expect(store.get(recordId)?.useCount).toBe(0)

    // Hold the ACTUAL memories.json file lock while running normal recallDetailed:
    // if recall tried to acquire withFileLock(memories.json), this would deadlock!
    const recallOutcome = await withFileLock(memoriesPath, async () => {
      return store.recallDetailed('早上喝美式咖啡', { sessionId })
    })
    expect(recallOutcome.records.map(r => r.id)).toContain(recordId)
    expect(recallOutcome.records[0]?.useCount).toBe(1)
    expect(store.get(recordId)?.useCount).toBe(1)

    // memories.json on disk is STILL untouched (stats stored in memory-index.sqlite)
    expect(await readFile(memoriesPath, 'utf8')).toBe(rawBeforeRecall)

    // Reopening hydrates derived useCount from memory-index.sqlite immediately
    store.close()
    const reopened = await MemoryStore.open(dir)
    expect(reopened.get(recordId)?.useCount).toBe(1)

    // Calling flushDirtyUsageStats when clean is a no-op (does not rewrite memories.json)
    await reopened.flushDirtyUsageStats()
    expect(await readFile(memoriesPath, 'utf8')).toBe(rawBeforeRecall)

    // Trigger another recall (marks dirty), then flushDirtyUsageStats persists into memories.json
    await reopened.recallDetailed('早上喝美式咖啡', { sessionId })
    expect(reopened.get(recordId)?.useCount).toBe(2)
    await reopened.flushDirtyUsageStats()
    const rawAfterFlush = JSON.parse(await readFile(memoriesPath, 'utf8')) as {
      records: { id: string; useCount: number }[]
    }
    expect(rawAfterFlush.records.find(r => r.id === recordId)?.useCount).toBe(2)
    reopened.close()
  })

  it('freezes root-session <core_memory> prefix across pure mid-session additions, purges forgotten plaintext immediately, emits zero-plaintext <memory_invalidation>, and refreshes after compaction', async () => {
    const home = await makeTempDir('avenlo-kv-freeze-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new SimpleTestAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-kv-freeze'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `kv-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }

    // Seed an initial core preference BEFORE the first turn
    const first = await ui.remember(agent, '叫我老陈', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in first || first.record === undefined) throw new Error('expected saved record')
    const firstId = first.record.id

    // Turn 1: freezes <core_memory> prefix
    await sendTurn('你好，开始干活吧')
    const firstReq = adapter.requests.at(-1)!
    const firstReqText = JSON.stringify(firstReq.messages)
    expect(firstReqText).toContain('<core_memory>')
    expect(firstReqText).toContain('叫我老陈')
    expect(firstReqText).not.toContain('<memory_invalidation>')

    const frozenCoreTurn1 = extractCoreBlock(firstReq)
    expect(frozenCoreTurn1).toBeDefined()

    // Pure mid-session addition (without forget) MUST keep <core_memory> prefix 100% byte-identical and emit <memory_update>
    const secondSaved = await ui.remember(agent, '回复时默认用简体中文', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in secondSaved || secondSaved.record === undefined) throw new Error('expected second saved record')
    const secondId = secondSaved.record.id

    await sendTurn('继续')
    const addReq = adapter.requests.at(-1)!
    expect(extractCoreBlock(addReq)).toBe(frozenCoreTurn1)
    const addReqText = JSON.stringify(addReq.messages)
    expect(addReqText).toContain('<memory_update>')
    expect(addReqText).toContain('回复时默认用简体中文')
    expect(addReqText).not.toContain('<memory_invalidation>')

    // Forget firstId: next request MUST immediately rebuild <core_memory> WITHOUT '叫我老陈'
    // AND outbound memory projection + <memory_invalidation> MUST contain ZERO occurrences of '叫我老陈'
    await ui.forget(agent, [firstId], sig)
    await sendTurn('继续')
    const secondReq = adapter.requests.at(-1)!
    const rebuiltCoreAfterForget = extractCoreBlock(secondReq)
    expect(rebuiltCoreAfterForget).toBeDefined()
    expect(rebuiltCoreAfterForget).not.toBe(frozenCoreTurn1)
    expect(rebuiltCoreAfterForget).not.toContain('叫我老陈')
    expect(rebuiltCoreAfterForget).toContain('回复时默认用简体中文')

    const secondOutboundMemory = [
      rebuiltCoreAfterForget,
      ...secondReq.messages
        .filter(m => m.source?.kind === 'avenlo-memory')
        .flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : [])),
    ].join('\n')
    expect(secondOutboundMemory).toContain('<memory_invalidation>')
    expect(secondOutboundMemory).toContain(firstId)
    expect(secondOutboundMemory).toContain('已遗忘')
    expect(secondOutboundMemory).not.toContain('叫我老陈')

    // Mid-session correction of an active core memory rebuilds <core_memory> cleanly and emits corrected text in <memory_invalidation>
    await ui.correct(agent, secondId, '回复时默认用简体中文并尽量简短', undefined, sig)
    await sendTurn('继续')
    const correctedReq = adapter.requests.at(-1)!
    const correctedCore = extractCoreBlock(correctedReq)
    expect(correctedCore).toBeDefined()
    expect(correctedCore).toContain('回复时默认用简体中文并尽量简短')
    expect(correctedCore).not.toContain('叫我老陈')
    const correctedOutboundText = [
      correctedCore,
      ...correctedReq.messages
        .filter(m => m.source?.kind === 'avenlo-memory')
        .flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : [])),
    ].join('\n')
    expect(correctedOutboundText).toContain('<memory_invalidation>')
    expect(correctedOutboundText).toContain('已更正为：「回复时默认用简体中文并尽量简短」')
    expect(correctedOutboundText).not.toContain('叫我老陈')

    // Turn 4 with no new changes emits NO repeat <memory_invalidation> or <memory_update>
    const beforeTurn4Events = agent.session.surface.nodes.length
    await sendTurn('好')
    const newEventsTurn4 = agent.session.surface.nodes.slice(beforeTurn4Events)
      .map(seq => agent.session.eventAt(seq))
    expect(JSON.stringify(newEventsTurn4)).not.toContain('<memory_invalidation>')
    expect(JSON.stringify(newEventsTurn4)).not.toContain('<memory_update>')

    // Simulate compaction advancing session.surface.replaceGeneration
    const nodes = agent.session.surface.nodes
    const nonSystemNode = nodes.find((seq) => {
      return agent.session.eventAt(seq)?.type !== 'system/message'
    })
    if (nonSystemNode !== undefined) {
      agent.session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: { op: 'replace', startSeq: nonSystemNode, endSeq: nonSystemNode }, sourceEventSeqs: [nonSystemNode] },
      )
    }

    // Post-compaction turn keeps clean <core_memory> with zero forgotten plaintext
    await sendTurn('现在记住的偏好是什么？')
    const postCompactCore = extractCoreBlock(adapter.requests.at(-1)!)
    expect(postCompactCore).toBeDefined()
    expect(postCompactCore).not.toBe(frozenCoreTurn1)
    expect(postCompactCore).toContain('回复时默认用简体中文并尽量简短')
    expect(postCompactCore).not.toContain('叫我老陈')
  })

  it('blocks raw workspace knowledge base dumps from entering long-term memory while allowing normal user facts', async () => {
    expect(isKnowledgeBaseDuplicateText('来自 .avenlo/knowledge/handbook.pdf 第 12 页的完整规定')).toBe(true)
    expect(isKnowledgeBaseDuplicateText('verifiedSource revisionId: rev-123456 报销上限为 500 元')).toBe(true)
    expect(isKnowledgeBaseDuplicateText('avenlo_kb_search 返回命中片段 path=kb/api.md')).toBe(true)
    expect(isKnowledgeBaseDuplicateText('expected_sha256=' + 'a'.repeat(64))).toBe(true)
    // Legitimate user preferences/facts mentioning knowledge base stay allowed
    expect(isKnowledgeBaseDuplicateText('回答工作区知识库问题时请优先附带页码')).toBe(false)
    expect(isKnowledgeBaseDuplicateText('我平时习惯用 TypeScript 写前端')).toBe(false)

    // Tool-level guard via avenlo_memory_remember
    const home = await makeTempDir('avenlo-kb-guard-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new SimpleTestAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-kb-guard'), { provider: 'mock', model: 'mock' })

    adapter.pendingTool = {
      name: 'avenlo_memory_remember',
      args: () => ({
        category: 'user_fact',
        text: '从 .avenlo/knowledge/spec.pdf 第 3 页摘录的条款内容',
        detail: '知识库摘录',
        nature: 'reported',
        source_seq: agent.session.snapshotEvents().findLast(e => e.type === 'user/message' && e.data.source.kind === 'user')!.seq,
      }),
    }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '记住从 .avenlo/knowledge/spec.pdf 第 3 页摘录的条款内容' }],
      source: { kind: 'user', rpcId: 'kb-guard-1' },
    }))
    await agent.whenIdle()
    const toolResult = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(toolResult?.isError).toBe(true)
    const toolResultText = JSON.stringify(toolResult)
    expect(toolResultText).toContain('avenlo_kb_search')
    expect(toolResultText).toContain('avenlo_kb_read')
  })

  it('calibrates MemoHarness retrieval knobs boundedly, persists across reopen, and isolates Plan mode', async () => {
    // Pure unit checks for bounds and malformed state recovery
    expect(parseMemoHarnessState('not-json').knobs).toEqual(DEFAULT_MEMO_HARNESS_KNOBS)
    let state = defaultMemoHarnessState()
    for (let i = 0; i < 25; i += 1) {
      state = applyRetrievalFeedback(state, { kind: 'miss_followup_search', at: '2026-11-06T10:00:00.000Z' })
    }
    expect(state.knobs.lexicalNoiseRatio).toBeGreaterThanOrEqual(0.2)
    expect(state.knobs.pprMinScore).toBeGreaterThanOrEqual(0.02)
    expect(state.knobs.recommendedLimit).toBeLessThanOrEqual(5)

    for (let i = 0; i < 40; i += 1) {
      state = applyRetrievalFeedback(state, { kind: 'noise_dismissed', at: '2026-11-06T10:01:00.000Z' })
    }
    expect(state.knobs.lexicalNoiseRatio).toBeLessThanOrEqual(0.48)
    expect(state.knobs.pprMinScore).toBeLessThanOrEqual(0.06)
    expect(state.knobs.recommendedLimit).toBeGreaterThanOrEqual(3)

    // Store persistence + readOnly isolation
    const dir = await makeTempDir('avenlo-memoharness-')
    const store = await MemoryStore.open(dir)
    const before = store.getRetrievalHarnessState()
    expect(before.knobs).toEqual(DEFAULT_MEMO_HARNESS_KNOBS)

    // Plan Mode (readOnly: true) MUST NOT mutate or persist
    const ignored = store.recordRetrievalFeedback(
      { kind: 'miss_followup_search', at: '2026-11-06T10:02:00.000Z' },
      { readOnly: true },
    )
    expect(ignored.knobs).toEqual(DEFAULT_MEMO_HARNESS_KNOBS)
    expect(ignored.stats.misses).toBe(0)

    const afterMiss = store.recordRetrievalFeedback({ kind: 'miss_followup_search', at: '2026-11-06T10:02:01.000Z' })
    expect(afterMiss.knobs.lexicalNoiseRatio).toBeLessThan(DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio)
    expect(afterMiss.stats.misses).toBe(1)

    const afterCorrection = store.recordRetrievalFeedback({ kind: 'correction_after_recall', at: '2026-11-06T10:02:02.000Z' })
    expect(afterCorrection.stats.corrections).toBe(1)
    expect(afterCorrection.knobs.listwiseTriggerCount).toBe(2)

    store.close()
    const reopened = await MemoryStore.open(dir)
    expect(reopened.getRetrievalHarnessState()).toEqual(afterCorrection)
    reopened.close()
  })

  it('preserves concurrent recall increments during flushDirtyUsageStats, prunes ghost stats across instances, applies utilityScore in ranking without faking lastUsedAt, and preserves derived count on duplicate remember', async () => {
    const dir = await makeTempDir('avenlo-stats-concurrency-')
    const storeA = await MemoryStore.open(dir)
    const storeB = await MemoryStore.open(dir)
    const sid = SessionId('sess-stats-edge')

    const c1 = await storeA.remember({
      category: 'user_fact',
      text: '架构评审准备清单需要补充性能压测与容量估算指标',
      source: { sessionId: sid, seqs: [1], detail: 'user', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: sid })
    const c2 = await storeA.remember({
      category: 'user_fact',
      text: '架构评审会议纪要需要列出风险清单与接口变更计划',
      source: { sessionId: sid, seqs: [2], detail: 'user', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: sid })
    const id1 = c1.record!.id
    const id2 = c2.record!.id

    // 1. Utility score affects pre-step ranking AND never fabricates lastUsedAt
    const origLastUsed2 = storeA.get(id2)!.lastUsedAt
    for (let i = 0; i < 6; i += 1) {
      storeA.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [id1] })
      storeA.recordRetrievalFeedback({ kind: 'hit_helpful', recordIds: [id2] })
    }
    expect(storeA.get(id2)!.lastUsedAt).toBe(origLastUsed2)
    const rankedXml = storeA.renderRelevantContext(SessionId('other-sess'), new Set(), '架构评审', { sessionId: SessionId('other-sess') }, new Set(), 2048, 2)
    expect(rankedXml.indexOf('风险清单')).toBeGreaterThan(-1)
    expect(rankedXml.indexOf('性能压测')).toBeGreaterThan(-1)
    expect(rankedXml.indexOf('风险清单')).toBeLessThan(rankedXml.indexOf('性能压测'))

    // 2. Duplicate remember after lock-free recall increments from derived count (1 -> 2), not disk 0 -> 1
    await storeA.recallDetailed('性能压测', { sessionId: sid })
    expect(storeA.get(id1)?.useCount).toBe(1)
    const dup = await storeA.remember({
      category: 'user_fact',
      text: '架构评审准备清单需要补充性能压测与容量估算指标',
      source: { sessionId: sid, seqs: [3], detail: 'user', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: sid })
    expect(dup.duplicate).toBe(true)
    expect(storeA.get(id1)?.useCount).toBe(2)

    // 3. Cross-instance forget + syncIfStaleOnDisk prunes ghost stats cleanly
    await storeB.syncIfStaleOnDisk()
    await storeB.recallDetailed('接口变更计划', { sessionId: sid })
    expect(storeB.get(id2)?.useCount).toBe(1)
    await storeA.forget([id2], undefined, undefined, { sessionId: sid })
    await storeB.syncIfStaleOnDisk()
    expect(storeB.get(id2)).toBeUndefined()
    // Re-flushing storeB should flush 0 (ghost dirty ID was pruned!)
    expect(await storeB.flushDirtyUsageStats()).toBe(0)

    // 4. Concurrent lock-free recall while memories.json lock is held by flushDirtyUsageStats does NOT drop the new dirty increment!
    await storeA.recallDetailed('性能压测', { sessionId: sid }) // count -> 3
    expect(storeA.get(id1)?.useCount).toBe(3)
    const memoriesPath = join(dir, 'memories.json')
    let flushPromise!: Promise<number>
    await withFileLock(memoriesPath, async () => {
      flushPromise = storeA.flushDirtyUsageStats()
      // Give flush a tick to queue on the lock, then perform a concurrent lock-free recall!
      await new Promise(resolve => setTimeout(resolve, 20))
      await storeA.recallDetailed('性能压测', { sessionId: sid }) // count -> 4
    })
    await flushPromise
    // Second flush MUST still persist count = 4 (proving dirty flag was NOT prematurely cleared!)
    await storeA.flushDirtyUsageStats()
    const diskDoc = JSON.parse(await readFile(memoriesPath, 'utf8')) as { records: { id: string; useCount: number }[] }
    expect(diskDoc.records.find(r => r.id === id1)?.useCount).toBe(4)

    storeA.close()
    storeB.close()
  })

  it('preserves Turn 2 <memory_invalidation> and <memory_update> visibility in Turn 3+ requests without duplicating events, resolves chained B -> B2 -> B3, drops added-then-forgotten C, and catches out-of-scope moves via view', async () => {
    const home = await makeTempDir('avenlo-kv-multiturn-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new SimpleTestAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-kv-multiturn'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `kv-mt-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }

    // Seed 3 distinct baseline core facts before Turn 1: A (to forget), B (to chain-correct B -> B2 -> B3), M (to move out of scope)
    const savedA = await ui.remember(agent, '叫我小周', 'user_fact', 'global', undefined, sig)
    const savedB = await ui.remember(agent, '代码缩进用两个空格', 'user_fact', 'global', undefined, sig)
    const savedM = await ui.remember(agent, '周末喜欢去湖边慢跑', 'user_fact', 'global', undefined, sig)
    if (
      'cancelled' in savedA || savedA.record === undefined
      || 'cancelled' in savedB || savedB.record === undefined
      || 'cancelled' in savedM || savedM.record === undefined
    ) {
      throw new Error('expected baseline records')
    }
    const idA = savedA.record.id
    const idB = savedB.record.id
    const idM = savedM.record.id

    // Turn 1: freezes baseline <core_memory>
    await sendTurn('你好，准备开始')
    const req1 = adapter.requests.at(-1)!
    const frozenCoreTurn1 = extractCoreBlock(req1)
    expect(frozenCoreTurn1).toBeDefined()
    expect(frozenCoreTurn1).toContain('叫我小周')
    expect(frozenCoreTurn1).toContain('代码缩进用两个空格')
    expect(frozenCoreTurn1).toContain('周末喜欢去湖边慢跑')

    // Mid-session mutations before Turn 2:
    // 1. Forget A
    await ui.forget(agent, [idA], sig)
    // 2. Chain-correct B -> B2 -> B3
    const b2 = await ui.correct(agent, idB, '代码缩进用四个空格', undefined, sig)
    if ('cancelled' in b2 || b2.record === undefined) throw new Error('expected b2')
    const b3 = await ui.correct(agent, b2.record.id, '代码缩进用制表符', undefined, sig)
    if ('cancelled' in b3 || b3.record === undefined) throw new Error('expected b3')
    // 3. Move M out of current session scope via owner moveOrPromoteOwner
    const ownerCtx = ctx.extend({
      invocation: {
        request: { namespace: 'avenloMemory', method: 'moveOrPromoteOwner', args: {} },
        service: 'avenloMemoryUi',
        peer: { id: 'owner' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      },
    })
    await ownerCtx.avenloMemoryUi.moveOrPromoteOwner(idM, {
      scope: { kind: 'session', sessionId: SessionId('other-isolated-session') },
      text: '仅在隔离会话可见的秘密目标文本',
    }, sig)
    // 4. Add C then immediately forget C before Turn 2 (MUST be dropped cleanly), and add D (stays active)
    const savedC = await ui.remember(agent, '午饭想吃酸菜鱼', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in savedC || savedC.record === undefined) throw new Error('expected C')
    await ui.forget(agent, [savedC.record.id], sig)
    const savedD = await ui.remember(agent, '汇报结论先列三点摘要', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in savedD || savedD.record === undefined) throw new Error('expected D')
    const idD = savedD.record.id

    // Turn 2: <core_memory> immediately purges A, old B, M, and C while including B3 and D;
    // zero-plaintext <memory_invalidation> reports idA forgotten, B -> B3 tip (NOT stale B2),
    // idM out-of-scope WITHOUT leaking cross-scope target text, and C cleanly dropped!
    await sendTurn('继续')
    const req2 = adapter.requests.at(-1)!
    const rebuiltCoreTurn2 = extractCoreBlock(req2)
    expect(rebuiltCoreTurn2).toBeDefined()
    expect(rebuiltCoreTurn2).not.toBe(frozenCoreTurn1)
    expect(rebuiltCoreTurn2).not.toContain('叫我小周')
    expect(rebuiltCoreTurn2).not.toContain('周末喜欢去湖边慢跑')
    expect(rebuiltCoreTurn2).not.toContain('代码缩进用两个空格')
    expect(rebuiltCoreTurn2).not.toContain('午饭想吃酸菜鱼')
    expect(rebuiltCoreTurn2).toContain('代码缩进用制表符')
    expect(rebuiltCoreTurn2).toContain('汇报结论先列三点摘要')
    const req2NoticeText = JSON.stringify(req2.messages.filter(m => m.source?.kind === 'avenlo-memory'))
    expect(req2NoticeText).toContain('<memory_invalidation>')
    expect(req2NoticeText).toContain(`${idA}(已遗忘)`)
    expect(req2NoticeText).not.toContain('叫我小周')
    expect(req2NoticeText).toContain(`${idB}(已更正为：「代码缩进用制表符」)`)
    expect(req2NoticeText).not.toContain('已更正为：「代码缩进用四个空格」')
    expect(req2NoticeText).toContain(`${idM}(已移出当前范围)`)
    expect(req2NoticeText).not.toContain('周末喜欢去湖边慢跑')
    expect(req2NoticeText).not.toContain('仅在隔离会话可见的秘密目标文本')
    expect(req2NoticeText).not.toContain('午饭想吃酸菜鱼')

    // Pure mid-session addition after Turn 2 keeps rebuiltCoreTurn2 byte-identical and injects <memory_update>
    const savedE = await ui.remember(agent, '代码审查前先跑全量单测', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in savedE || savedE.record === undefined) throw new Error('expected E')
    await sendTurn('继续')
    const reqAdd = adapter.requests.at(-1)!
    expect(extractCoreBlock(reqAdd)).toBe(rebuiltCoreTurn2)
    expect(JSON.stringify(reqAdd.messages)).toContain('<memory_update>')
    expect(JSON.stringify(reqAdd.messages)).toContain('代码审查前先跑全量单测')

    // Turn 4 (no new mutations): LLM request STILL sees persisted <memory_invalidation> + <memory_update>
    // while <core_memory> stays byte-identical and appends ZERO duplicate delta events!
    const beforeTurn3Surface = agent.session.surface.nodes.length
    await sendTurn('好')
    const req3 = adapter.requests.at(-1)!
    expect(extractCoreBlock(req3)).toBe(rebuiltCoreTurn2)
    const req3NoticeText = JSON.stringify(req3.messages.filter(m => m.source?.kind === 'avenlo-memory'))
    expect(req3NoticeText).toContain('<memory_invalidation>')
    expect(req3NoticeText).toContain(`${idA}(已遗忘)`)
    expect(req3NoticeText).toContain('已更正为：「代码缩进用制表符」')
    expect(req3NoticeText).toContain(`${idM}(已移出当前范围)`)
    expect(req3NoticeText).toContain('<memory_update>')
    expect(req3NoticeText).toContain('代码审查前先跑全量单测')
    expect(req3NoticeText).not.toContain('午饭想吃酸菜鱼')
    expect(req3NoticeText).not.toContain('叫我小周')
    const newEventsTurn3 = agent.session.surface.nodes.slice(beforeTurn3Surface)
      .map(seq => agent.session.eventAt(seq))
    expect(JSON.stringify(newEventsTurn3)).not.toContain('<memory_invalidation>')
    expect(JSON.stringify(newEventsTurn3)).not.toContain('<memory_update>')

    // Mid-session mutation after Turn 4: forget delivered D and correct delivered B3 -> B4
    await ui.forget(agent, [idD], sig)
    await ui.correct(agent, b3.record.id, '代码缩进改回两个空格', undefined, sig)
    const beforeTurn4Surface = agent.session.surface.nodes.length
    await sendTurn('继续')
    const req4 = adapter.requests.at(-1)!
    const rebuiltCoreTurn4 = extractCoreBlock(req4)
    expect(rebuiltCoreTurn4).toBeDefined()
    expect(rebuiltCoreTurn4).not.toContain('汇报结论先列三点摘要')
    expect(rebuiltCoreTurn4).toContain('代码缩进改回两个空格')
    const newEventsTurn4 = JSON.stringify(
      agent.session.surface.nodes.slice(beforeTurn4Surface).map(seq => agent.session.eventAt(seq)),
    )
    expect(newEventsTurn4).toContain('<memory_invalidation>')
    expect(newEventsTurn4).toContain(`${idD}(已遗忘)`)
    expect(newEventsTurn4).not.toContain('汇报结论先列三点摘要')
    expect(newEventsTurn4).toContain('已更正为：「代码缩进改回两个空格」')

    // Turn 5 after compaction advances replaceGeneration: <core_memory> refreshes cleanly with ZERO stale deltas
    const nonSystemNode = agent.session.surface.nodes.find(
      seq => agent.session.eventAt(seq)?.type !== 'system/message',
    )
    if (nonSystemNode !== undefined) {
      agent.session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '<compacted-summary>checkpoint-mt</compacted-summary>' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: { op: 'replace', startSeq: nonSystemNode, endSeq: nonSystemNode }, sourceEventSeqs: [nonSystemNode] },
      )
    }
    const beforeTurn5Surface = agent.session.surface.nodes.length
    await sendTurn('继续')
    const req5 = adapter.requests.at(-1)!
    const postCompactCore = extractCoreBlock(req5)
    expect(postCompactCore).toBeDefined()
    expect(postCompactCore).not.toBe(frozenCoreTurn1)
    expect(postCompactCore).toContain('代码缩进改回两个空格')
    expect(postCompactCore).not.toContain('叫我小周')
    expect(postCompactCore).not.toContain('汇报结论先列三点摘要')
    expect(postCompactCore).not.toContain('周末喜欢去湖边慢跑')
    const newEventsTurn5 = JSON.stringify(
      agent.session.surface.nodes.slice(beforeTurn5Surface).map(seq => agent.session.eventAt(seq)),
    )
    expect(newEventsTurn5).not.toContain('<memory_invalidation>')
    expect(newEventsTurn5).not.toContain('<memory_update>')
  })

  it('closes legacy read-only SQLite handle per load so deleteEmbedding, resetModel, and Windows file deletion never hit SQLITE_BUSY or EBUSY', async () => {
    const dir = await makeTempDir('avenlo-legacy-handle-')
    const legacyPath = join(dir, 'memory-vectors.sqlite')
    const legacy = new VectorCache(legacyPath)
    expect(legacy.saveEmbedding('legacy-a', 'rev-a', 'model-legacy', [1, 0, 0])).toBe(true)
    expect(legacy.saveEmbedding('legacy-b', 'rev-b', 'model-legacy', [0, 1, 0])).toBe(true)
    legacy.close()
    const switchToDelete = new DatabaseSync(legacyPath)
    switchToDelete.exec('PRAGMA journal_mode = DELETE;')
    switchToDelete.close()
    const statBefore = await stat(legacyPath)

    const runtimeDb = new MemoryRuntimeDb(dir)
    const cache = createRuntimeVectorCache(runtimeDb, legacyPath)
    try {
      // Read-only fallback hits both vectors without mutating legacy DELETE-mode file or spawning sidecars
      const hits = cache.load(
        [{ id: 'legacy-a', revision: 'rev-a' }, { id: 'legacy-b', revision: 'rev-b' }],
        'model-legacy',
      )
      expect(hits.get('legacy-a')).toEqual([1, 0, 0])
      expect(hits.get('legacy-b')).toEqual([0, 1, 0])
      const statAfterRead = await stat(legacyPath)
      expect(statAfterRead.size).toBe(statBefore.size)
      expect(statAfterRead.mtimeMs).toBe(statBefore.mtimeMs)
      await expect(stat(`${legacyPath}-wal`)).rejects.toMatchObject({ code: 'ENOENT' })

      // Without closing cache first, deleteEmbedding MUST succeed (no SQLITE_BUSY from an open legacyReader)
      cache.deleteEmbedding('legacy-a')
      const afterDelete = cache.load(
        [{ id: 'legacy-a', revision: 'rev-a' }, { id: 'legacy-b', revision: 'rev-b' }],
        'model-legacy',
      )
      expect(afterDelete.has('legacy-a')).toBe(false)
      expect(afterDelete.get('legacy-b')).toEqual([0, 1, 0])

      // Without closing cache first, resetModel MUST succeed cleanly
      cache.resetModel('model-legacy')
      expect(cache.load([{ id: 'legacy-b', revision: 'rev-b' }], 'model-legacy').size).toBe(0)

      // Deleting legacy file while cache is still open MUST NOT throw EBUSY on Windows
      await rm(legacyPath, { force: true })
      await rm(`${legacyPath}-wal`, { force: true })
      await rm(`${legacyPath}-shm`, { force: true })
      expect(cache.load([{ id: 'legacy-b', revision: 'rev-b' }], 'model-legacy').size).toBe(0)
    } finally {
      cache.close()
      runtimeDb.close()
    }
  })

  it('does not lose deltas when pre-step is rejected, aligns Turn-1 budget with <recent_memory>, drains >8 invalidations & >6 updates, keeps truncated long deltas recallable, and labels correct->undo accurately', async () => {
    const home = await makeTempDir('avenlo-kv-edge-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)

    // Register an outer agent/pre-step rejector BEFORE memory plugin so memory runs inside next()
    // and produces its delta message BEFORE this listener rejects the step.
    let rejectNextPreStep = false
    let rejectedAfterMemoryDelta = false
    let rejectedAfterUpdateDelta = false
    ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      if (rejectNextPreStep) {
        rejectNextPreStep = false
        if (decision.kind === 'enter') {
          const text = JSON.stringify(decision.messages)
          if (text.includes('<memory_invalidation>')) rejectedAfterMemoryDelta = true
          if (text.includes('<memory_update>')) rejectedAfterUpdateDelta = true
        }
        return { kind: 'reject' as const }
      }
      return decision
    })

    await ctx.plugin(memory, { maxRecentBytes: 2200 })
    const adapter = new SimpleTestAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-kv-edge'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal
    const ownerUi = ctx.extend({
      invocation: {
        request: { namespace: 'avenloMemory', method: 'setOwnerPreference', args: {} },
        service: 'avenloMemoryUi',
        peer: { id: 'owner' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      },
    }).avenloMemoryUi

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `kv-edge-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }

    // 1. Seed 10 pinned baseline core facts BEFORE Turn 1 (exceeds MAX_INVALIDATION_DELTA = 8)
    const baselineIds: MemoryId[] = []
    for (let i = 1; i <= 10; i += 1) {
      const saved = await ui.remember(agent, `核心规范条目-${String(i).padStart(2, '0')}: 统一代码风格约定`, 'user_fact', 'global', undefined, sig)
      if ('cancelled' in saved || saved.record === undefined) throw new Error('expected baseline record')
      await ownerUi.setOwnerPreference(saved.record.id, { pinned: true }, null, sig)
      baselineIds.push(saved.record.id)
    }

    // Also test rejected Turn 1: baseline is NOT prematurely frozen before runtime-context commits
    rejectNextPreStep = true
    await sendTurn('被拦截的首轮')
    expect(adapter.requests).toHaveLength(0)

    // Real Turn 1: commits <core_memory> with ZERO spurious <memory_update>
    await sendTurn('开始正式第一轮')
    expect(adapter.requests).toHaveLength(1)
    const req1 = adapter.requests.at(-1)!
    const frozenCoreTurn1 = extractCoreBlock(req1)
    expect(frozenCoreTurn1).toBeDefined()
    expect(JSON.stringify(req1.messages)).not.toContain('<memory_update>')
    expect(JSON.stringify(req1.messages)).not.toContain('<memory_invalidation>')

    // Verify listActiveCoreCandidates uses the exact same core budget as renderStableContextSnapshot
    // even when <recent_memory> consumes part of maxRecentBytes.
    const storeDir = join(home, 'avenlo', 'memory')
    const directStore = await MemoryStore.open(storeDir)
    try {
      const snapDirect = directStore.renderStableContextSnapshot(agent.session.id, new Set(), { sessionId: agent.session.id }, 1200)
      const candDirect = directStore.listActiveCoreCandidates(agent.session.id, new Set(), { sessionId: agent.session.id }, 1200)
      expect(new Set(candDirect.map(item => item.id))).toEqual(snapDirect.coreIds)
    } finally {
      directStore.close()
    }

    // 2. Add 7 short pinned facts FIRST, then add the >220-char pinned fact LAST (pure additions keep <core_memory> byte-identical!)
    for (let i = 1; i <= 7; i += 1) {
      const added = await ui.remember(agent, `新增偏好条目-${String(i).padStart(2, '0')}: 专项测试约束`, 'user_fact', 'global', undefined, sig)
      if ('cancelled' in added || added.record === undefined) throw new Error('expected added record')
      await ownerUi.setOwnerPreference(added.record.id, { pinned: true }, null, sig)
    }
    const tailKeyword = '量子退火调参秘钥ZZ99'
    const longText = `长篇架构规范：${'严格遵守模块化分层边界与零循环依赖约束。'.repeat(14)}尾部关键约束是${tailKeyword}。`
    expect(longText.length).toBeGreaterThan(220)
    const savedLong = await ui.remember(agent, longText, 'user_fact', 'global', undefined, sig)
    if ('cancelled' in savedLong || savedLong.record === undefined) throw new Error('expected long record')
    await ownerUi.setOwnerPreference(savedLong.record.id, { pinned: true }, null, sig)

    // 3. Reject Turn 2 AFTER memory pre-step produced its delta message:
    //    rootProj MUST NOT commit the mutation until session.append actually fires!
    rejectNextPreStep = true
    await sendTurn('被拦截的第二轮')
    expect(rejectedAfterUpdateDelta).toBe(true)
    expect(adapter.requests).toHaveLength(1)

    // 4. Real Turn 2: emits first 6 updates with longText truncated with '…', keeping <core_memory> byte-identical!
    const beforeRealTurn2 = agent.session.surface.nodes.length
    await sendTurn('继续')
    expect(adapter.requests).toHaveLength(2)
    const req2 = adapter.requests.at(-1)!
    expect(extractCoreBlock(req2)).toBe(frozenCoreTurn1)
    const turn2DeltaText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeRealTurn2).map(seq => agent.session.eventAt(seq)),
    )
    expect(turn2DeltaText).toContain('<memory_update>')
    expect(turn2DeltaText).toContain('长篇架构规范：')
    expect(turn2DeltaText).toContain('…')
    expect(turn2DeltaText).not.toContain(tailKeyword)

    // 5. Real Turn 3: drains overflow updates (#02, #01),
    //    AND querying the ALREADY-DELIVERED-BUT-TRUNCATED >200-char record's tail keyword MUST still recall it via <recalled_memory>!
    const beforeRealTurn3 = agent.session.surface.nodes.length
    await sendTurn(`请确认关于${tailKeyword}的完整尾部关键约束是什么？`)
    expect(adapter.requests).toHaveLength(3)
    const req3 = adapter.requests.at(-1)!
    expect(extractCoreBlock(req3)).toBe(frozenCoreTurn1)
    const turn3NewText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeRealTurn3).map(seq => agent.session.eventAt(seq)),
    )
    expect(turn3NewText).toContain('<memory_update>')
    expect(turn3NewText).toContain('新增偏好条目-01')
    expect(turn3NewText).toContain('<recalled_memory>')
    expect(turn3NewText).toContain(tailKeyword)

    // 6. Correct baseline #10 -> undo (已撤回并恢复为) AND forget 9 baseline facts (total 10 invalidations > MAX_INVALIDATION_DELTA = 8)
    const undoTarget = baselineIds[9]!
    await ui.correct(agent, undoTarget, '临时误改的规范条目', undefined, sig)
    const overviewAfterCorrect = await ui.overview(agent, 0, 0, 0, 0, sig)
    const replaceEvo = overviewAfterCorrect.evolutions.find(e => e.kind === 'replace' && e.before.some(b => b.id === undoTarget))
    if (replaceEvo === undefined) throw new Error('expected replace evolution')
    await ui.undo(agent, replaceEvo.id, sig)
    await ui.forget(agent, baselineIds.slice(0, 9), sig)

    // Reject Turn 4 after <memory_invalidation> was generated: pendingInvalidations MUST survive!
    rejectNextPreStep = true
    await sendTurn('被拦截的失效通告轮')
    expect(rejectedAfterMemoryDelta).toBe(true)
    expect(adapter.requests).toHaveLength(3)

    // Real Turn 4: <core_memory> rebuilds cleanly without forgotten items; first 8 invalidations emitted with zero plaintext echo
    const beforeRealTurn4 = agent.session.surface.nodes.length
    await sendTurn('继续')
    expect(adapter.requests).toHaveLength(4)
    const req4 = adapter.requests.at(-1)!
    const coreAfterForgets = extractCoreBlock(req4)
    expect(coreAfterForgets).toBeDefined()
    expect(coreAfterForgets).not.toBe(frozenCoreTurn1)
    for (let i = 1; i <= 9; i += 1) {
      expect(coreAfterForgets).not.toContain(`核心规范条目-${String(i).padStart(2, '0')}`)
    }
    const turn4DeltaText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeRealTurn4).map(seq => agent.session.eventAt(seq)),
    )
    expect(turn4DeltaText).toContain('<memory_invalidation>')
    expect(turn4DeltaText).toContain('已撤回并恢复为')
    for (let i = 1; i <= 9; i += 1) {
      expect(turn4DeltaText).not.toContain(`核心规范条目-${String(i).padStart(2, '0')}`)
    }

    // Real Turn 5: drains overflow invalidations (>8) cleanly by ID without duplicating Turn 4 invalidations
    const beforeRealTurn5 = agent.session.surface.nodes.length
    await sendTurn('继续')
    expect(adapter.requests).toHaveLength(5)
    expect(extractCoreBlock(adapter.requests.at(-1)!)).toBe(coreAfterForgets)
    const turn5DeltaText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeRealTurn5).map(seq => agent.session.eventAt(seq)),
    )
    expect(turn5DeltaText).toContain('<memory_invalidation>')
    expect(turn5DeltaText).toContain(`${baselineIds[0]}(已遗忘)`)
    expect(turn5DeltaText).toContain(`${baselineIds[1]}(已遗忘)`)

    // 7. Real Turn 6 (after all overflow drained): emits ZERO duplicate <memory_invalidation> or <memory_update>
    const beforeSettledTurn = agent.session.surface.nodes.length
    await sendTurn('好')
    const settledNewText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeSettledTurn).map(seq => agent.session.eventAt(seq)),
    )
    expect(settledNewText).not.toContain('<memory_invalidation>')
    expect(settledNewText).not.toContain('<memory_update>')
  }, 15_000)

  it('invalidates cached listActiveCoreCandidates and renderStableWithFrozenCore on mastery, contextCondition, and expiresAt changes', async () => {
    const dir = await makeTempDir('avenlo-stable-cache-inv-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })

    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
    try {
      const sid = SessionId('cache-inv-sess')
      const view = { sessionId: sid }
      const visible = new Set<number>()

      const studyRes = await store.remember({
        category: 'user_fact',
        text: '薄弱知识点：二分查找边界条件',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [1], detail: 'study', nature: 'reported' },
        domain: 'study',
        mastery: 'weak',
      }, view)
      const condRes = await store.remember({
        category: 'user_fact',
        text: '编码约束：使用严格类型检查',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [2], detail: 'cond', nature: 'reported' },
        contextCondition: 'coding',
      }, view)
      const expRes = await store.remember({
        category: 'user_fact',
        text: '临时会话提醒：稍后清理测试数据',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [3], detail: 'exp', nature: 'reported' },
        expiresAt: new Date(baseNow + 5_000).toISOString(),
      }, view)

      const studyRecord = studyRes.record
      const condRecord = condRes.record
      const expRecord = expRes.record
      if (studyRecord === undefined || condRecord === undefined || expRecord === undefined) {
        throw new Error('expected saved memory records')
      }

      const snap = store.renderStableContextSnapshot(sid, visible, view, 4096)
      const frozenCore = snap.coreText

      // Warm hits return identical cached array/text.
      const candWarm1 = store.listActiveCoreCandidates(sid, visible, view, 4096)
      const candWarm2 = store.listActiveCoreCandidates(sid, visible, view, 4096)
      expect(candWarm2).toBe(candWarm1)
      expect(candWarm1.some(item => item.id === expRecord.id)).toBe(true)
      const frozenWarm1 = store.renderStableWithFrozenCore(sid, visible, view, frozenCore, 4096)
      const frozenWarm2 = store.renderStableWithFrozenCore(sid, visible, view, frozenCore, 4096)
      expect(frozenWarm2).toBe(frozenWarm1)

      // 1. Mastery/review update invalidates cached candidates and frozen stable render.
      await store.recordStudyReview(studyRecord.id, 4, view)
      const candAfterMastery = store.listActiveCoreCandidates(sid, visible, view, 4096)
      expect(candAfterMastery).not.toBe(candWarm1)

      // 2. contextCondition update invalidates cached candidates.
      await store.correct({
        replaces: condRecord.id,
        category: 'user_fact',
        text: '学习约束：先画图再推导边界',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [4], detail: 'cond-update', nature: 'reported' },
        contextCondition: 'study',
      }, view)
      const candAfterCondition = store.listActiveCoreCandidates(sid, visible, view, 4096)
      expect(candAfterCondition).not.toBe(candAfterMastery)

      // 3. expiresAt expiry invalidates both caches and drops expired record deterministically.
      nowSpy.mockReturnValue(baseNow + 10_000)
      const candAfterExpiry = store.listActiveCoreCandidates(sid, visible, view, 4096)
      expect(candAfterExpiry).not.toBe(candAfterCondition)
      expect(candAfterExpiry.some(item => item.id === expRecord.id)).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('probes syncIfStaleOnDisk at most once per pre-step hook when pre-recall runs', async () => {
    const home = await makeTempDir('avenlo-prestep-sync-once-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new SimpleTestAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('prestep-sync-once'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')
    if (ui === undefined) throw new Error('expected avenloMemoryUi')
    await ui.remember(agent, '用户偏好：回归验证使用确定性测试夹具', 'user_fact', 'global', undefined, new AbortController().signal)

    const syncSpy = vi.spyOn(MemoryStore.prototype, 'syncIfStaleOnDisk')
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '请帮我核对确定性测试夹具的偏好记录并给出检查结论' }],
      source: { kind: 'user', rpcId: 'sync-once-turn' },
    }))
    await agent.whenIdle()

    expect(syncSpy).toHaveBeenCalledTimes(1)
  })
})
