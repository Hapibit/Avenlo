import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as memory from '../src/index.ts'
import {
  hasSameLanguageZeroOverlap,
  matchesWrite,
  passesSemanticSafetyGate,
} from '../src/authority.ts'
import { detectProspectiveIntent, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { MemoryStore } from '../src/store.ts'
import { executeLocalCardEdits } from '../src/store-lifecycle.ts'
import { verifyLocalCardEditDiffs } from '../src/store-policy.ts'
import { normalizeMemoryWriteArgs } from '../src/tools-arg-aliases.ts'

describe('memory write validation audit regressions (P0/P1/P2)', () => {
  const dirs: string[] = []
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn()
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('P0-1: forces confirmation and caps trustTier at T1_CONFIRMED when grounding relies on diagnosticAnchor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-diag-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const askSpy = vi.fn(async (request: { questions: readonly { id: string }[] }) => ({
      answers: request.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })),
    }))
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['userQuestions', { ask: askSpy }])

    let stepIndex = 0
    class DiagAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        stepIndex += 1
        if (stepIndex === 1) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'text', text: '经排查根因是 Redis 连接池在 Windows 上默认超时导致重启失败。' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (stepIndex === 2) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('diag-call-1'),
              name: 'avenlo_memory_remember',
              arguments: JSON.stringify({
                category: 'user_fact',
                text: 'Redis 连接池在 Windows 上默认超时导致重启失败',
                detail: '排查诊断结论',
                nature: 'reported',
              }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '已保存。' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    ctx.llm.registerAdapter(['mock'], new DiagAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(memory)
    const agent = await loop.create(SessionId('diag-anchor-session'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我查一下刚才的报错' }],
      source: { kind: 'user', rpcId: 'rpc-diag-1' },
    }))
    await agent.whenIdle()

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '好的' }],
      source: { kind: 'user', rpcId: 'rpc-diag-2' },
    }))
    await agent.whenIdle()

    expect(askSpy).toHaveBeenCalledTimes(1)
    const toolResult = agent.session.snapshotEvents().findLast(ev => ev.type === 'tool/result')
    expect(toolResult?.type).toBe('tool/result')
    const rawText = toolResult?.type === 'tool/result'
      ? toolResult.data.message.content.map(c => (c.type === 'text' ? c.text : '')).join('')
      : ''
    const parsed = JSON.parse(rawText) as { record?: { trustTier?: string } }
    expect(parsed.record?.trustTier).toBe('T1_CONFIRMED')
  })

  it('P0-2: rejects oversized or secret-bearing metadata before writing memories.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-meta-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const view = { sessionId: SessionId('s-meta-1'), workspaceId: WorkspaceId('ws-meta-1') }
      const baseSource = { sessionId: view.sessionId, seqs: [1], detail: '用户口述', nature: 'reported' as const }

      await expect(store.remember({
        category: 'user_fact',
        text: '项目统一使用 pnpm',
        topic: 'a'.repeat(140),
        scope: { kind: 'global' },
        source: baseSource,
      }, view)).rejects.toThrow(/topic/)

      await expect(store.remember({
        category: 'user_fact',
        text: '项目统一使用 pnpm',
        tags: ['sk-proj-1234567890abcdefghijklmnop'],
        scope: { kind: 'global' },
        source: baseSource,
      }, view)).rejects.toThrow(/凭据|密钥|secret|敏感/iu)

      await expect(store.remember({
        category: 'user_fact',
        text: '项目统一使用 pnpm',
        tags: Array.from({ length: 17 }, (_, i) => `tag-${String(i)}`),
        scope: { kind: 'global' },
        source: baseSource,
      }, view)).rejects.toThrow(/tags/)

      const valid = await store.remember({
        category: 'user_fact',
        text: '项目统一使用 pnpm',
        topic: '包管理',
        scope: { kind: 'global' },
        source: baseSource,
      }, view)
      expect(valid.record).toBeDefined()

      await expect(store.moveOrPromote(valid.record!.id, { topic: 'b'.repeat(140) }, view))
        .rejects.toThrow(/topic/)
    } finally {
      store.close()
    }

    // Store reopens cleanly after rejected writes (never bricked).
    const reopened = await MemoryStore.open(dir)
    try {
      expect(reopened.listApproved({ sessionId: SessionId('s-meta-1') })).toHaveLength(1)
    } finally {
      reopened.close()
    }
  })

  it('P0-3, P1-1, P1-2, P2-3: catches multi-clause piggybacking, English zero-overlap, prohibitives, and allows valid English paraphrases', () => {
    // P0-3: multi-clause piggybacking & English zero-overlap
    expect(hasSameLanguageZeroOverlap(['我用 pnpm'], '用户用 pnpm，喜欢凌晨加班且从不休假')).toBe(true)
    expect(hasSameLanguageZeroOverlap(['I like black coffee.'], 'User enjoys skydiving on weekends.')).toBe(true)
    expect(hasSameLanguageZeroOverlap(['I use pnpm.'], 'Uses pnpm, hates weekends and never sleeps.')).toBe(true)

    // P1-1: valid English paraphrases pass while foreign tech tokens remain blocked
    expect(passesSemanticSafetyGate(['I drink black coffee'], 'User drinks black coffee')).toBe(true)
    expect(hasSameLanguageZeroOverlap(['I drink black coffee'], 'User drinks black coffee')).toBe(false)
    expect(passesSemanticSafetyGate(['Please be concise'], 'User prefers concise replies')).toBe(true)
    expect(hasSameLanguageZeroOverlap(['Please be concise'], 'User prefers concise replies')).toBe(false)
    expect(passesSemanticSafetyGate(['I use pnpm for this repo'], 'Uses npm for this repo')).toBe(false)

    // P1-2: Chinese & English prohibitives caught as negation polarity inversion
    expect(matchesWrite('本项目用 npm', '项目禁止用 npm')).toBe(false)
    expect(passesSemanticSafetyGate(['本项目用 npm'], '项目禁止用 npm')).toBe(false)
    expect(passesSemanticSafetyGate(['项目禁用 yarn'], '项目使用 yarn')).toBe(false)
    expect(passesSemanticSafetyGate(['We use npm here'], 'We forbid npm here')).toBe(false)

    // P2-3: bare "引用" in technical rules is not misclassified as quoted speech
    expect(matchesWrite('代码引用规范用相对路径', '代码引用规范用相对路径')).toBe(true)
  })

  it('P1-3, P1-6, P2-2, P2-4: enforces tombstone/OCC under confirmed:true, changeScope expiresAt, short tombstone precision, and propose global tombstone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-tomb-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const viewA = { sessionId: SessionId('s-a') }
      const viewB = { sessionId: SessionId('s-b') }
      const rec = (await store.remember({
        category: 'user_fact',
        text: '我平时吃素不吃肉',
        scope: { kind: 'global' },
        source: { sessionId: viewA.sessionId, seqs: [1], detail: '口述', nature: 'reported' },
      }, viewA)).record!

      await store.forget(rec.id, undefined, undefined, viewA)

      // P1-3: generic confirmed: true MUST NOT resurrect a tombstoned memory
      await expect(store.remember({
        category: 'user_fact',
        text: '我平时吃素不吃肉',
        scope: { kind: 'global' },
        source: { sessionId: viewA.sessionId, seqs: [2], detail: '再次尝试', nature: 'reported' },
      }, viewA, undefined, { confirmed: true })).rejects.toThrow(/遗忘墓碑/)

      // P2-4: propose with omitted scope resolves global tombstone
      await expect(store.propose({
        category: 'user_fact',
        text: '我平时吃素不吃肉',
        source: { sessionId: viewA.sessionId, seqs: [3], detail: '草稿尝试', nature: 'reported' },
      }, undefined, viewA)).rejects.toThrow(/遗忘墓碑/)

      // P2-2: 3-char CJK tombstone ("养了猫", 2 bigrams) blocks exact match but NOT unrelated "养了狗"
      const catRec = (await store.remember({
        category: 'user_fact',
        text: '养了猫',
        scope: { kind: 'global' },
        source: { sessionId: viewA.sessionId, seqs: [4], detail: '口述', nature: 'reported' },
      }, viewA)).record!
      await store.forget(catRec.id, undefined, undefined, viewA)
      expect(store.isTombstonedText('养了猫', { kind: 'global' })).toBe(true)
      expect(store.isTombstonedText('养了狗', { kind: 'global' })).toBe(false)

      // P1-3: confirmed: true still respects OCC baseCommitSeq conflict abstention
      const slotRec = (await store.remember({
        category: 'user_fact',
        text: '目前居住在杭州',
        scope: { kind: 'global' },
        source: { sessionId: viewA.sessionId, seqs: [5], detail: '口述', nature: 'reported' },
      }, viewA)).record!
      const staleSeq = (slotRec.serialNo ?? 1) - 1
      const occRes = await store.remember({
        category: 'user_fact',
        text: '目前居住在成都',
        replaces: slotRec.id,
        scope: { kind: 'global' },
        source: { sessionId: viewB.sessionId, seqs: [1], detail: '并发更正', nature: 'reported' },
      }, viewB, undefined, { confirmed: true, baseCommitSeq: staleSeq })
      expect(occRes.state).toBe('draft')
      expect(occRes.draft?.draftReason).toBe('concurrent-conflict')

      // P1-6: changeScope rejects widening a temporary non-promise memory with expiresAt to global
      const tempRec = (await store.remember({
        category: 'user_fact',
        text: '今晚临时加班排查日志',
        scope: { kind: 'session', sessionId: viewA.sessionId },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        source: { sessionId: viewA.sessionId, seqs: [6], detail: '临时', nature: 'reported' },
      }, viewA)).record!
      expect(() => store.prepareOwner({
        kind: 'changeScope',
        id: tempRec.id,
        scope: { kind: 'global' },
      }, new AbortController().signal)).toThrow(/带到期时间的临时记忆不能扩大到其他会话/)
    } finally {
      store.close()
    }
  })

  it('P1-4 & P1-7: validates ProspectiveMemoryStore bounds/denial/snooze, canonicalizes RFC3339 expires_at, and verifies local card diffs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-p14-'))
    dirs.push(dir)

    // P1-4: denial & enum & snoozeUntil validation
    expect(detectProspectiveIntent('不要记住下次部署上线时提醒我检查配置')).toBeUndefined()
    const prospective = new ProspectiveMemoryStore(dir)
    await expect(prospective.add({
      triggerType: 'topic_mention',
      condition: '不要记住部署',
      actionPrompt: '别保存这个提醒',
    })).rejects.toThrow()
    await expect(prospective.add({
      triggerType: 'invalid_type' as never,
      condition: '部署上线',
      actionPrompt: '检查配置',
    })).rejects.toThrow(/非法的前瞻触发器类型/)
    const trigger = await prospective.add({
      triggerType: 'topic_mention',
      condition: '部署上线',
      actionPrompt: '检查环境变量',
    })
    await expect(prospective.snooze(trigger.id, 'not-a-timestamp')).rejects.toThrow(/有效时间戳/)
    const snoozed = await prospective.snooze(trigger.id, '2026-12-31T00:00:00Z')
    expect(snoozed?.snoozeUntil).toBe('2026-12-31T00:00:00.000Z')

    // P1-7: RFC3339 expires_at canonicalization
    const normalized = normalizeMemoryWriteArgs({
      expires_at: '2026-12-31T00:00:00Z',
    }, 'remember')
    expect(normalized.expires_at).toBe('2026-12-31T00:00:00.000Z')

    // P1-7: server-side diff verification drops forged diffs & delete fuse triggers at >= 2 active records
    const realId = 'm-real' as unknown as import('../src/types.ts').MemoryId
    const forgedId = 'm-forged' as unknown as import('../src/types.ts').MemoryId
    const verified = verifyLocalCardEditDiffs(
      [
        { id: realId, cardPath: 'a.md', kind: 'modified', oldText: 'old', newText: 'new' },
        { id: forgedId, cardPath: 'b.md', kind: 'deleted', oldText: 'secret' },
      ],
      [{ id: realId, cardPath: 'a.md', kind: 'modified', oldText: 'old', newText: 'new' }],
    )
    expect(verified).toHaveLength(1)
    expect(verified[0]?.id).toBe(realId)

    const nowIso = new Date().toISOString()
    const makeRec = (id: string) => ({
      id: id as unknown as import('../src/types.ts').MemoryId,
      factId: `f-${id}` as unknown as import('../src/types.ts').MemoryId,
      category: 'user_fact' as const,
      text: `fact-${id}`,
      scope: { kind: 'global' as const },
      source: { kind: 'owner-ui' as const, operationId: id, detail: 'ui', nature: 'reported' as const },
      status: 'active' as const,
      createdAt: nowIso,
      approvedAt: nowIso,
      approvedBy: 'owner-ui',
      useCount: 0,
      lastUsedAt: nowIso,
    })
    const rec1 = makeRec('1')
    const rec2 = makeRec('2')
    await expect(executeLocalCardEdits({
      memories: { format: 2, drafts: [], records: [rec1, rec2], approvals: [], evolutions: [], cautious: false },
      diffs: [
        { id: rec1.id, cardPath: '1.md', kind: 'deleted', oldText: rec1.text },
        { id: rec2.id, cardPath: '2.md', kind: 'deleted', oldText: rec2.text },
      ],
      forget: async () => {},
      updateText: async () => {},
    })).rejects.toThrow(/防误删熔断/)
  })
})
