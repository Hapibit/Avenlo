import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeCoreDb } from '../../memory/src/core-db.ts'
import { MemoryTombstoneStore } from '../../memory/src/tombstone-abstention.ts'
import { projectLifeForModel } from '../src/context.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { extractSnippetsFromEvents } from '../src/cross-surface-growth-material.ts'
import { readDailyCrossSurfaceDigest } from '../src/daily-cross-surface-digest.ts'
import * as companion from '../src/index.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { isCompanionPromiseVisible, isSafeRoleText } from '../src/shared.ts'
import { CompanionStore } from '../src/store.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'cross-surface-growth-guest': { readonly kind: 'cross-surface-growth-guest' }
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const makeSignal = () => new AbortController().signal

async function makeTempHome(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  return root
}

function asPrincipal(ctx: Context, principal: Principal) {
  const sig = makeSignal()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'requestGlobalGrowthEvolution', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'cross-surface-growth-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation })
}

function provideDefaultModel(ctx: Context, provider = 'mock', model = 'mock'): void {
  ctx.reflect.provide('agentDefaultModel', {
    currentSelection: () => ({ provider, model }),
  })
}

function seedQqAndMemoriesTables(
  dbPath: string,
  options: {
    readonly verifiedOwner?: boolean
    readonly qqMessages?: readonly {
      readonly scopeKey?: string
      readonly direction: 'in' | 'out'
      readonly text: string
      readonly createdAt: number
    }[]
    readonly memories?: readonly {
      readonly id: string
      readonly text: string
      readonly category?: string
      readonly tags?: readonly string[]
    }[]
  },
): void {
  const db = openCompanionCoreDb(dbPath)
  try {
    db.withImmediateTx((rawDb, prepare) => {
      rawDb.exec(`
        CREATE TABLE IF NOT EXISTS im_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          external_uid TEXT NOT NULL,
          lens_tier TEXT NOT NULL,
          is_owner INTEGER NOT NULL DEFAULT 0,
          display_alias TEXT NOT NULL DEFAULT '',
          trust_status TEXT NOT NULL DEFAULT 'verified',
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS qq_chat_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_key TEXT NOT NULL,
          direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL,
          quote_text TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );
      `)
      const now = Date.now()
      if (options.verifiedOwner !== undefined) {
        prepare(
          `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
           VALUES ('qq', '10001', 'owner_main', ?, '主人', 'verified', ?, ?)`,
        ).run(options.verifiedOwner ? 1 : 0, now, now)
      }
      for (const msg of options.qqMessages ?? []) {
        prepare(
          `INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at)
           VALUES (?, ?, '10001', '主人', ?, '', ?)`,
        ).run(msg.scopeKey ?? 'owner_main', msg.direction, msg.text, msg.createdAt)
      }
      for (const mem of options.memories ?? []) {
        const nowIso = new Date(now).toISOString()
        const payload = {
          id: mem.id,
          category: mem.category ?? 'shared_experience',
          text: mem.text,
          source: { kind: 'owner-ui', nature: 'reported' },
          scope: { kind: 'global' },
          createdAt: nowIso,
          lastUsedAt: nowIso,
          status: 'active',
          tags: mem.tags ?? [],
        }
        prepare(
          `INSERT OR REPLACE INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
           VALUES (?, 'active', ?, 'life', 'global', NULL, ?, NULL, ?, NULL, ?, ?)`,
        ).run(mem.id, mem.category ?? 'shared_experience', mem.text, nowIso, nowIso, JSON.stringify(payload))
      }
    })
  } finally {
    db.close()
  }
}

class SimpleChatAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到啦。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class EchoChatAdapter extends LlmAdapter {
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const promptText = [...request.messages]
      .reverse()
      .filter(m => m.role === 'user')
      .map(m => m.content.map(block => (block.type === 'text' ? block.text : '')).join(' ').trim())
      .find(text =>
        text.length > 0
        && !text.startsWith('Current runtime context')
        && !text.includes('The following information describes your current session:')) ?? ''
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `回复:${promptText}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function mockPrepareCallReturningJson(ctx: Context, getResponse: (prompt: string) => Record<string, unknown>) {
  const capturedPrompts: string[] = []
  const spy = vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
    config: {},
    stream: (input: { messages: readonly { content: readonly { type: string; text?: string }[] }[] }) => {
      const prompt = input.messages.at(-1)?.content.map(c => (c.type === 'text' ? (c.text ?? '') : '')).join('') ?? ''
      capturedPrompts.push(prompt)
      const json = JSON.stringify(getResponse(prompt))
      return (async function* () {
        yield { type: 'text-delta' as const, text: json }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    },
  })) as never)
  return { spy, capturedPrompts }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for async condition')
}

describe('P1: QQ owner DM promises are visible across all surfaces (new writes & legacy rows)', () => {
  it('stores qq_owner_dm commitments globally and projects both new and legacy avenlo-qq:owner_main rows to diary, pet, Honeycomb, and promises panel', async () => {
    const home = await makeTempHome('avenlo-qq-promise-vis-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const now = new Date(2026, 11, 20, 14, 0, 0).getTime()
    const today = '2026-12-20'

    // Pre-seed legacy QQ owner promise (locked in avenlo-qq:owner_main) AND an unrelated desktop session promise
    const seedStore = await CompanionStore.open(dbPath)
    seedStore.coreDb().withImmediateTx((_db, prepare) => {
      prepare(
        `INSERT INTO commitments (
           id, kind, status, text, normalized_key, source, session_id, workspace_id,
           due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
         ) VALUES (?, 'promise', 'open', ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?)`,
      ).run(
        'p-legacy-qq',
        '旧库 QQ 约定：周末一起整理照片',
        '旧库qq约定周末一起整理照片',
        'avenlo-qq:owner_main',
        'avenlo-qq:owner_main',
        now - 120_000,
        now - 120_000,
        JSON.stringify({ conversation: 'avenlo-qq:owner_main', doneAt: 0, remindedAt: 0 }),
      )
    })
    await seedStore.applyLife(
      { kind: 'promise', text: '仅限其他桌面会话的私密约定' },
      { human: false, sessionId: 'other-desktop-session' },
      makeSignal(),
    )
    seedStore.dispose()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    provideDefaultModel(ctx)

    // Write a new QQ owner promise via the live companion Cordis API (exact shape from packages/avenlo/qq)
    const recorded = await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'avenlo-qq:owner_main',
      text: '新 QQ 约定：明天下午一起看发布复盘',
      callId: 'qq:m-1001',
      at: now,
      source: 'qq_owner_dm',
    })
    expect(recorded).toBe(true)

    // Duplicate replay (even without callId) must be suppressed
    const dupRecorded = await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'avenlo-qq:owner_main',
      text: '新 QQ 约定：明天下午一起看发布复盘',
      at: now + 1_000,
      source: 'qq_owner_dm',
    })
    expect(dupRecorded).toBe(false)

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    const overview = owner.lifeOverview(today, makeSignal())
    const newItem = overview.promises.find(item => item.text === '新 QQ 约定：明天下午一起看发布复盘')
    const legacyItem = overview.promises.find(item => item.id === 'p-legacy-qq')
    expect(newItem).toMatchObject({ source: 'qq_owner_dm', conversation: '', status: 'pending' })
    expect(newItem!.dueAt).toBeGreaterThan(now)
    expect(legacyItem).toMatchObject({ source: 'avenlo-qq:owner_main', conversation: 'avenlo-qq:owner_main' })

    // 1. Visibility helper: visible globally (undefined) AND in any Honeycomb desktop session
    expect(isCompanionPromiseVisible(newItem!)).toBe(true)
    expect(isCompanionPromiseVisible(newItem!, 'honeycomb-root-1')).toBe(true)
    expect(isCompanionPromiseVisible(legacyItem!)).toBe(true)
    expect(isCompanionPromiseVisible(legacyItem!, 'honeycomb-root-1')).toBe(true)

    // 2. Ambient / Desktop Pet view: today shows undated legacy QQ promise (hides other desktop session),
    //    and tomorrow's ambient surfaces the inferred-tomorrow QQ promise!
    const petAmbient = owner.ambientOverview(makeSignal())
    expect(petAmbient.duePromises.map(p => p.text)).toContain('旧库 QQ 约定：周末一起整理照片')
    expect(petAmbient.duePromises.some(p => p.text.includes('仅限其他桌面会话'))).toBe(false)
    const tomorrowAmbient = ctx.avenloCompanion.ambientNow(undefined, now + 86_400_000)
    expect(tomorrowAmbient.duePromises.map(p => p.text)).toEqual(expect.arrayContaining([
      '旧库 QQ 约定：周末一起整理照片',
      '新 QQ 约定：明天下午一起看发布复盘',
    ]))

    // 3. Honeycomb model context (`projectLifeForModel`): BOTH new and legacy QQ promises visible; other/forged remain blocked
    const withForged = {
      ...overview,
      promises: [
        ...overview.promises,
        {
          id: 'p-forged', text: '伪造跨会话约定', dueAt: 0, status: 'pending' as const,
          source: 'honeycomb-root-1', conversation: 'other-desktop-session', createdAt: now, doneAt: 0, remindedAt: 0,
        },
      ],
    }
    const projected = projectLifeForModel(withForged, 'honeycomb-root-1', today)
    expect(projected.promises.items.map(p => p.text)).toEqual(expect.arrayContaining([
      '旧库 QQ 约定：周末一起整理照片',
      '新 QQ 约定：明天下午一起看发布复盘',
    ]))
    expect(projected.promises.items.some(p => p.text.includes('仅限其他桌面会话'))).toBe(false)
    expect(projected.promises.items.some(p => p.text.includes('伪造跨会话约定'))).toBe(false)

    // 4. Silent diary generation prompt includes BOTH new and legacy QQ owner promises
    const { capturedPrompts } = mockPrepareCallReturningJson(ctx, () => ({
      text: '今天收到主人在 QQ 上说好的两个约定，心里很踏实。',
      moodLabel: '踏实',
    }))
    await owner.generateLifeSilently('diary', today, makeSignal())
    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).toContain('旧库 QQ 约定：周末一起整理照片')
    expect(capturedPrompts[0]).toContain('新 QQ 约定：明天下午一起看发布复盘')
    expect(capturedPrompts[0]).not.toContain('仅限其他桌面会话')
  })
})

describe('Feature + P2: Cross-surface global growth evolution & auto-evolution backend', () => {
  it('enforces owner auth, clamps/persists setGlobalGrowthAutoEvolution, and handles empty materials honestly without fabricating traits', async () => {
    const home = await makeTempHome('avenlo-global-growth-config-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    provideDefaultModel(ctx)

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    const guest = asPrincipal(ctx, { kind: 'cross-surface-growth-guest' }).avenloCompanionUi

    // Non-owner must be rejected on both new @Remote endpoints
    await expect(guest.setGlobalGrowthAutoEvolution(false, 20, makeSignal())).rejects.toThrow(/拥有者|owner/u)
    await expect(guest.requestGlobalGrowthEvolution(makeSignal())).rejects.toThrow(/拥有者|owner/u)

    // Clamping 10..500 and persistence
    expect(await owner.setGlobalGrowthAutoEvolution(true, 3, makeSignal())).toEqual({
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 10,
    })
    expect(await owner.setGlobalGrowthAutoEvolution(false, 999, makeSignal())).toEqual({
      growthAutoEvolveEnabled: false,
      growthAutoEvolveEvery: 500,
    })
    expect(await owner.setGlobalGrowthAutoEvolution(true, 42, makeSignal())).toEqual({
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 42,
    })
    expect(owner.persona(makeSignal())).toMatchObject({
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 42,
      growthTurnsSinceLastEvolve: 0,
    })

    // Empty materials: ZERO sessions, ZERO QQ, ZERO memories -> no LLM call, honest summary, 0 traits
    const { spy } = mockPrepareCallReturningJson(ctx, () => ({ traits: [{ text: '绝不应被调用' }] }))
    const emptyRes = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(emptyRes).toEqual({ added: 0, traits: [], scope: 'all' })
    expect(spy).not.toHaveBeenCalled()
    const afterEmpty = owner.persona(makeSignal())
    expect(afterEmpty.growth).toEqual([])
    expect(typeof afterEmpty.growthLastEvolvedAt).toBe('number')
    expect(afterEmpty.growthLastEvolveSummary).toContain('暂无可用')

    // Disabled growth must reject before calling LLM
    await owner.setGlobalGrowthEnabled(false, makeSignal())
    await expect(owner.requestGlobalGrowthEvolution(makeSignal())).rejects.toThrow(/growth is disabled/u)

    // Reopen DB directly and confirm persisted config & summary survived
    const reopened = await CompanionStore.open(join(home, 'avenlo', 'avenlo-core.sqlite'))
    expect(reopened.persona()).toMatchObject({
      growthAutoEvolveEnabled: true,
      growthAutoEvolveEvery: 42,
      growthLastEvolveSummary: afterEmpty.growthLastEvolveSummary,
    })
    reopened.dispose()
  })

  it('evolves grounded traits with real evidenceMemoryIds from QQ + global memories even when agents.roots() is empty, while blocking unverified QQ', async () => {
    const home = await makeTempHome('avenlo-global-growth-sessionless-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const now = Date.now()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    provideDefaultModel(ctx)
    expect(ctx.get('agents')?.list() ?? []).toEqual([])

    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: [
        { direction: 'in', text: '晚上写代码的时候直接给我关键步骤就行，别绕弯子', createdAt: now - 30_000 },
        { direction: 'out', text: '好嘞，先列核心步骤，细节你问再展开。', createdAt: now - 20_000 },
        { scopeKey: 'group:999', direction: 'in', text: '群聊无关消息绝不应泄露', createdAt: now - 10_000 },
      ],
      memories: [
        { id: 'qq-owner:e1:11', text: '在 QQ 沟通复杂安排时倾向先看三点提纲', tags: ['qq_owner_dm'] },
        { id: 'mem-desktop-22', text: '熬夜排查故障时习惯先看复现步骤和最小改动方案' },
      ],
    })

    const updatedKinds: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { updatedKinds.push(detail.kind) }, { global: true })

    const { capturedPrompts } = mockPrepareCallReturningJson(ctx, () => ({
      traits: [
        {
          text: '面对复杂排查或晚间协作时先给精炼步骤清单，再按追问展开细节',
          layer: 'trait',
          stream: 'subjective_insight',
          evidenceMemoryIds: ['qq-owner:e1:11', 'mem-desktop-22', 'hallucinated-mem-999'],
          weight: 1.5,
        },
        {
          text: '主人喜欢喝拿铁',
          evidenceMemoryIds: ['qq-owner:e1:11'],
        },
      ],
      summary: '结合 QQ 私聊与桌面记忆提炼了简洁协作习惯',
    }))

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    const res = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(res).toEqual({
      added: 1,
      traits: ['面对复杂排查或晚间协作时先给精炼步骤清单，再按追问展开细节'],
      scope: 'all',
      notRetained: 1,
    })
    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).toContain('直接给我关键步骤就行')
    expect(capturedPrompts[0]).toContain('[memory_id=qq-owner:e1:11]')
    expect(capturedPrompts[0]).toContain('[memory_id=mem-desktop-22]')
    expect(capturedPrompts[0]).not.toContain('群聊无关消息绝不应泄露')

    const persona = owner.persona(makeSignal())
    expect(persona.growth).toHaveLength(1)
    expect(persona.growth[0]).toMatchObject({
      text: '面对复杂排查或晚间协作时先给精炼步骤清单，再按追问展开细节',
      source: '跨端相处演化（QQ + 电脑）',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['qq-owner:e1:11', 'mem-desktop-22'],
      evidenceStatus: 'grounded',
    })
    expect(persona.growthTurnsSinceLastEvolve).toBe(0)
    expect(typeof persona.growthLastEvolvedAt).toBe('number')
    expect(persona.growthLastEvolveSummary).toContain('QQ + 电脑')
    expect(updatedKinds).toContain('growth')

    // Verify physical SQLite persona_insight_evidence rows & PersonaTree grounding
    const checkDb = openCompanionCoreDb(dbPath)
    try {
      const evidenceRows = checkDb.withRead((_db, prepare) => (
        prepare('SELECT memory_id FROM persona_insight_evidence ORDER BY memory_id ASC').all() as { memory_id: string }[]
      ), [])
      expect(evidenceRows.map(r => r.memory_id)).toEqual(['mem-desktop-22', 'qq-owner:e1:11'])
    } finally {
      checkDb.close()
    }
    const tree = owner.getPersonaTree(makeSignal())
    expect(tree.subjectiveInsights).toHaveLength(1)
    expect(tree.subjectiveInsights[0]?.evidenceMemoryIds).toEqual(['qq-owner:e1:11', 'mem-desktop-22'])
    expect(tree.needsReviewCount).toBe(0)
    expect(tree.demotedCount).toBe(0)

    // Repeat identical run deduplicates cleanly (`added: 0`, no duplicate growth trait)
    const repeat = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(repeat.added).toBe(0)
    expect(owner.persona(makeSignal()).growth).toHaveLength(1)

    // Revoke QQ owner verification -> QQ messages must no longer enter prompt
    const revokeDb = openCompanionCoreDb(dbPath)
    try {
      revokeDb.withImmediateTx((_db, prepare) => {
        prepare("UPDATE im_identities SET is_owner = 0 WHERE platform = 'qq'").run()
      })
    } finally {
      revokeDb.close()
    }
    capturedPrompts.length = 0
    await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).not.toContain('直接给我关键步骤就行')
  })

  it('counts desktop turns + QQ inbound messages and auto-evolves in background once threshold is reached', async () => {
    const home = await makeTempHome('avenlo-auto-growth-trigger-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx)

    await mountAgentLoopTestHarness(ctx)
    const normalRoot = await createChatRootAgent(ctx, SessionId('desktop-root'), { provider: 'mock', model: 'mock' })

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    const sendChat = async (agent: typeof normalRoot, text: string): Promise<void> => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }

    // 3 normal desktop turns -> counter must be 3
    for (let i = 1; i <= 3; i += 1) await sendChat(normalRoot, `桌面正常对话第 ${i} 轮，先给我简短方案`)
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 3)

    // Regression: emitting avenlo/memory-updated alongside 1 QQ inbound message + domain notify counts STRICTLY +1 (never +2)
    const now = Date.now()
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: [{
        direction: 'in' as const,
        text: 'QQ 私聊第 1 条：一起整理下周的节奏安排',
        createdAt: now,
      }],
      memories: [
        { id: 'qq-owner:e1:77', text: '经常在 QQ 上快速同步日程并期待一句直白回应', tags: ['qq_owner_dm'] },
      ],
    })
    sharedCoreDb.notifyDomainChanged('memory', { kind: 'remember' })
    ctx.emit('avenlo/memory-updated', { kind: 'remember' })
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 4)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(owner.persona(makeSignal()).growthTurnsSinceLastEvolve).toBe(4)

    // Seed 6 more inbound QQ messages -> 4 + 6 = 10 >= 10 -> triggers background auto-evolution!
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 6 }, (_, idx) => ({
        direction: 'in' as const,
        text: `QQ 私聊第 ${idx + 2} 条：一起整理下周的节奏安排`,
        createdAt: now + (idx + 1) * 1_000,
      })),
    })

    const updatedEvents: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { updatedEvents.push(detail.kind) }, { global: true })
    const usageSpy = vi.spyOn(ctx.avenloAttentionArbiter, 'recordBackgroundLlmUsage')

    // Spy on ephemeral / prepareCall to capture auto-evolution LLM call
    const autoJson = JSON.stringify({
      traits: [{
        text: '同步节奏安排时保持直接利落并顺手给出下一小步',
        layer: 'trait',
        stream: 'subjective_insight',
        evidenceMemoryIds: ['qq-owner:e1:77'],
      }],
      summary: '达到 10 轮跨端对话自动提炼 1 条同步习惯',
    })
    const { spy: ephemSpy } = mockPrepareCallReturningJson(ctx, () => JSON.parse(autoJson) as Record<string, unknown>)

    // Emit 'avenlo/memory-updated' -> syncs 6 new QQ inbound messages -> 4 + 6 = 10 >= 10 -> triggers background auto-evolution!
    ctx.emit('avenlo/memory-updated', { kind: 'remember' })

    await waitForCondition(() => owner.persona(makeSignal()).growth.length === 1)
    expect(ephemSpy).toHaveBeenCalledTimes(1)
    expect(usageSpy).toHaveBeenCalledTimes(1)
    expect(usageSpy.mock.calls[0]?.[0]).toBeGreaterThan(0)
    expect(ctx.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(1)
    expect(ctx.avenloAttentionArbiter.getBackgroundLlmBudget().usedTokens).toBeGreaterThan(0)
    const afterAuto = owner.persona(makeSignal())
    expect(afterAuto.growthTurnsSinceLastEvolve).toBe(0)
    expect(typeof afterAuto.growthLastEvolvedAt).toBe('number')
    expect(afterAuto.growthLastEvolveSummary).toContain('自动跨端演化')
    expect(afterAuto.growth[0]).toMatchObject({
      text: '同步节奏安排时保持直接利落并顺手给出下一小步',
      source: '跨端相处演化（QQ + 电脑）',
      evidenceMemoryIds: ['qq-owner:e1:77'],
      evidenceStatus: 'grounded',
    })
    expect(updatedEvents).toContain('growth')

    // Silent mode guard: reaching threshold again with 10 real QQ inbound turns while silent must NOT trigger LLM evolution
    await owner.setSilent(true, makeSignal())
    ephemSpy.mockClear()
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `静默期 QQ 私聊第 ${idx + 1} 条`,
        createdAt: now + 20_000 + idx * 1_000,
      })),
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => (owner.persona(makeSignal()).growthTurnsSinceLastEvolve ?? 0) === 10)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(ephemSpy).not.toHaveBeenCalled()
  })

  it('prevents non-human generation, growth-evolution, skydiveContinuation, and QQ-bridged assistant monologues from leaking into live or cold-read snippets', async () => {
    // 1. Direct cold-read `extractSnippetsFromEvents` verification (including interleaved runtime-context)
    const skydiveSource: { readonly kind: 'user'; readonly skydiveContinuation: true } = {
      kind: 'user',
      skydiveContinuation: true,
    }
    const qqBridgeSource: { readonly kind: 'user'; readonly origin: 'avenlo-qq-owner'; readonly qqMessageId: string } = {
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-msg-cold-1',
    }
    const baseTime = Date.now()
    const makeAsst = (text: string) => createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'mock', model: 'mock' },
    })
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: baseTime, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: baseTime + 1,
        surfaceOp: 'append',
        data: createUserMessage({ content: [{ type: 'text', text: '桌面真实需求：整理本周发布清单' }], source: { kind: 'user' } }),
      },
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: baseTime + 2,
        surfaceOp: 'append',
        data: createUserMessage({
          content: [{ type: 'text', text: 'Runtime snapshot: 15:00' }],
          source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'time', text: '15:00' }] },
        }),
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(3),
        time: baseTime + 3,
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: makeAsst('好的，先列核心发布检查项。'), stream: [] },
      },
      { type: 'turn/end', seq: SessionSeq(4), time: baseTime + 4, data: { turn: 1, reason: { kind: 'completed' } } },
      // Non-human generation turn
      { type: 'turn/start', seq: SessionSeq(5), time: baseTime + 5, data: { turn: 2 } },
      {
        type: 'user/message',
        seq: SessionSeq(6),
        time: baseTime + 6,
        surfaceOp: 'append',
        data: createUserMessage({
          content: [{ type: 'text', text: '后台日记生成指令' }],
          source: { kind: 'avenlo-companion-generation', requestId: 'req-gen-1', purpose: 'generation' },
        }),
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(7),
        time: baseTime + 7,
        surfaceOp: 'append',
        data: { turn: 2, step: 1, message: makeAsst('COLD_GEN_MONOLOGUE_LEAK'), stream: [] },
      },
      { type: 'turn/end', seq: SessionSeq(8), time: baseTime + 8, data: { turn: 2, reason: { kind: 'completed' } } },
      // Non-human growth-evolution turn
      {
        type: 'user/message',
        seq: SessionSeq(9),
        time: baseTime + 9,
        surfaceOp: 'append',
        data: createUserMessage({
          content: [{ type: 'text', text: '成长演化系统指令' }],
          source: { kind: 'avenlo-companion-generation', requestId: 'req-evo-1', purpose: 'growth-evolution' },
        }),
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(10),
        time: baseTime + 10,
        surfaceOp: 'append',
        data: { turn: 3, step: 1, message: makeAsst('COLD_EVO_MONOLOGUE_LEAK'), stream: [] },
      },
      { type: 'turn/end', seq: SessionSeq(11), time: baseTime + 11, data: { turn: 3, reason: { kind: 'completed' } } },
      // Skydive continuation turn
      {
        type: 'user/message',
        seq: SessionSeq(12),
        time: baseTime + 12,
        surfaceOp: 'append',
        data: createUserMessage({ content: [{ type: 'text', text: 'COLD_SKYDIVE_CONT' }], source: skydiveSource }),
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(13),
        time: baseTime + 13,
        surfaceOp: 'append',
        data: { turn: 4, step: 1, message: makeAsst('COLD_SKYDIVE_ASST_LEAK'), stream: [] },
      },
      { type: 'turn/end', seq: SessionSeq(14), time: baseTime + 14, data: { turn: 4, reason: { kind: 'completed' } } },
      // QQ-bridged desktop turn (already read cleanly from qq_chat_messages)
      {
        type: 'user/message',
        seq: SessionSeq(15),
        time: baseTime + 15,
        surfaceOp: 'append',
        data: createUserMessage({ content: [{ type: 'text', text: 'COLD_QQ_BRIDGE_PROMPT' }], source: qqBridgeSource }),
      },
      {
        type: 'assistant/message',
        seq: SessionSeq(16),
        time: baseTime + 16,
        surfaceOp: 'append',
        data: { turn: 5, step: 1, message: makeAsst('COLD_QQ_BRIDGE_ASST_LEAK'), stream: [] },
      },
      { type: 'turn/end', seq: SessionSeq(17), time: baseTime + 17, data: { turn: 5, reason: { kind: 'completed' } } },
    ]

    expect(extractSnippetsFromEvents(events)).toEqual([
      '主人: 桌面真实需求：整理本周发布清单',
      '我: 好的，先列核心发布检查项。',
    ])

    // 2. Live coordinator: recentDesktopBuckets, turn counting, arbiter usage, and metadata-only audit log
    const home = await makeTempHome('avenlo-growth-echo-guard-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new EchoChatAdapter())
    provideDefaultModel(ctx)

    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('desktop-echo-root'), { provider: 'mock', model: 'mock' })
    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(false, 50, makeSignal())
    const diaryText = '今天在日记里记下了只供成长参考的对话感悟'
    await owner.applyLife({ kind: 'diary', date: '2026-12-01', text: diaryText, moodLabel: '平静' }, makeSignal())

    const runTurn = async (text: string, source: Parameters<typeof createUserMessage>[0]['source']): Promise<void> => {
      root.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
      await root.whenIdle()
    }

    await runTurn('LIVE_HUMAN_DESKTOP_PROMPT', { kind: 'user' })
    await runTurn('LIVE_GEN_MONOLOGUE_PROMPT', {
      kind: 'avenlo-companion-generation',
      requestId: 'live-gen-1',
      purpose: 'generation',
    })
    await runTurn('LIVE_EVO_MONOLOGUE_PROMPT', {
      kind: 'avenlo-companion-generation',
      requestId: 'live-evo-1',
      purpose: 'growth-evolution',
    })
    await runTurn('LIVE_SKYDIVE_CONT_PROMPT', skydiveSource)
    await runTurn('LIVE_QQ_BRIDGE_PROMPT', qqBridgeSource)

    // Only the single genuine desktop human turn increments the desktop turn counter
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 1)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(owner.persona(makeSignal()).growthTurnsSinceLastEvolve).toBe(1)

    const capturedPrompts: string[] = []
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: { provider: 'mock', model: 'mock' },
      async *stream(req: { messages: readonly { content: readonly { type: string; text?: string }[] }[] }) {
        const text = req.messages[0]?.content[0]?.text ?? ''
        capturedPrompts.push(text)
        yield {
          type: 'text-delta' as const,
          text: JSON.stringify({
            traits: [{ text: '梳理发布清单时先给关键核对项再按追问展开', layer: 'trait', stream: 'subjective_insight' }],
            summary: '提炼桌面协作表达习惯',
          }),
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    })) as never)
    const usageSpy = vi.spyOn(ctx.avenloAttentionArbiter, 'recordBackgroundLlmUsage')
    const infoSpy = vi.spyOn(ctx.logger, 'info')

    const res = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(res.added).toBe(1)
    expect(capturedPrompts).toHaveLength(1)
    const prompt = capturedPrompts[0] ?? ''
    expect(prompt).toContain('主人: LIVE_HUMAN_DESKTOP_PROMPT')
    expect(prompt).toContain('我: 回复:LIVE_HUMAN_DESKTOP_PROMPT')
    expect(prompt).toContain(diaryText)
    expect(prompt).not.toContain('LIVE_GEN_MONOLOGUE_PROMPT')
    expect(prompt).not.toContain('LIVE_EVO_MONOLOGUE_PROMPT')
    expect(prompt).not.toContain('LIVE_SKYDIVE_CONT_PROMPT')
    expect(prompt).not.toContain('LIVE_QQ_BRIDGE_PROMPT')

    // Manual trigger does NOT drain background AttentionArbiter budget, and still emits metadata-only audit line (zero private text)
    expect(usageSpy).not.toHaveBeenCalled()
    expect(ctx.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(0)
    const auditCall = infoSpy.mock.calls.find(args => typeof args[0] === 'string' && args[0].includes('cross-surface growth evolution completed'))
    expect(auditCall).toEqual([
      'companion: cross-surface growth evolution completed trigger=%s surface=%s qq=%d diary=%d mem=%d desktop=%d added=%d',
      'manual', '电脑 + 日记', 0, 1, 0, 2, 1,
    ])
    const serializedAudit = JSON.stringify(auditCall)
    expect(serializedAudit).not.toContain('LIVE_HUMAN_DESKTOP_PROMPT')
    expect(serializedAudit).not.toContain('梳理发布清单')
    expect(serializedAudit).not.toContain(diaryText)
  })

  it('P1-1a: blocks auto cross-surface growth when AttentionArbiter denies (budget exhausted or reasoning model), while preserving manual trigger', async () => {
    const home = await makeTempHome('avenlo-growth-permit-gate-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx, 'mock', 'mock')

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    const { spy: prepareSpy } = mockPrepareCallReturningJson(ctx, () => ({
      traits: [{ text: '处理任务时先确认核心目标再分步推进', layer: 'trait', stream: 'subjective_insight' }],
      summary: '手动演化提炼协作节奏',
    }))
    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    const permitSpy = vi.spyOn(ctx.avenloAttentionArbiter, 'acquireBackgroundLlmPermit')

    // Case 1: Exhaust daily background call budget (12 calls) -> auto evolution MUST be denied without LLM dispatch
    const now = Date.now()
    for (let i = 0; i < 12; i += 1) {
      ctx.avenloAttentionArbiter.recordBackgroundLlmUsage(100, now)
    }
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `预算耗尽期 QQ 私聊第 ${idx + 1} 条：一起核对计划`,
        createdAt: now + idx * 1_000,
      })),
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => warnSpy.mock.calls.some(args => String(args[1] ?? '').includes('daily_call_budget_exceeded')))
    expect(permitSpy).toHaveBeenCalled()
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(owner.persona(makeSignal()).growthTurnsSinceLastEvolve).toBe(10)
    expect(ctx.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(12)

    // Manual trigger STILL works as user-initiated WITHOUT draining background budget or evicting live background reservations
    const manualRes = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(manualRes.added).toBe(1)
    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(ctx.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(12)

    // Case 2: Mandatory reasoning model metadata -> auto evolution MUST be blocked fail-closed
    const home2 = await makeTempHome('avenlo-growth-permit-reasoning-')
    vi.stubEnv('DSH_HOME', home2)
    const dbPath2 = join(home2, 'avenlo', 'avenlo-core.sqlite')
    const ctx2 = new Context()
    const sharedCoreDb2 = openCompanionCoreDb(dbPath2)
    cleanups.push(async () => {
      await ctx2.fiber.dispose()
      sharedCoreDb2.close()
    })
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx2.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx2.plugin(PluginState)
    ctx2.reflect.provide('avenloCoreDb', sharedCoreDb2)
    await ctx2.plugin(companion)
    ctx2.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx2, 'mock', 'opaque-reasoning-model')
    vi.spyOn(ctx2.llm, 'resolveModelInfo').mockResolvedValue({
      id: 'opaque-reasoning-model',
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    } as never)

    const owner2 = asPrincipal(ctx2, { kind: 'owner' }).avenloCompanionUi
    await owner2.setGlobalGrowthAutoEvolution(true, 10, makeSignal())
    const { spy: prepareSpy2 } = mockPrepareCallReturningJson(ctx2, () => ({ traits: [] }))
    const warnSpy2 = vi.spyOn(ctx2.logger, 'warn')
    seedQqAndMemoriesTables(dbPath2, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `推理模型测试 QQ 私聊第 ${idx + 1} 条：整理需求`,
        createdAt: now + idx * 1_000,
      })),
    })
    sharedCoreDb2.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => warnSpy2.mock.calls.some(args => String(args[1] ?? '').includes('reasoning_model_blocked')))
    expect(prepareSpy2).not.toHaveBeenCalled()
    expect(owner2.persona(makeSignal()).growthTurnsSinceLastEvolve).toBe(10)
    expect(ctx2.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(0)
  })

  it('P1-1b: manual evolveGlobal never drains budget or evicts live reservations, while auto evolution bills in finally on MAX_TOKENS_TRUNCATED and JSON parse failure', async () => {
    const now = Date.now()

    // 1. Manual evolveGlobal while another background task holds a live reservation MUST NOT bill or evict it
    const homeManual = await makeTempHome('avenlo-growth-manual-no-drain-')
    vi.stubEnv('DSH_HOME', homeManual)
    const dbPathManual = join(homeManual, 'avenlo', 'avenlo-core.sqlite')
    const ctxManual = new Context()
    cleanups.push(() => ctxManual.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxManual, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctxManual.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctxManual.plugin(PluginState)
    await ctxManual.plugin(companion)
    provideDefaultModel(ctxManual)
    seedQqAndMemoriesTables(dbPathManual, {
      verifiedOwner: true,
      qqMessages: [{ direction: 'in', text: '晚上写代码喜欢直接看结论', createdAt: now }],
    })
    const livePermit = ctxManual.avenloAttentionArbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      modelId: 'mock',
      estimatedTokens: 1_500,
      nowMs: now,
    })
    expect(livePermit.allowed).toBe(true)
    const manualUsageSpy = vi.spyOn(ctxManual.avenloAttentionArbiter, 'recordBackgroundLlmUsage')
    const manualReleaseSpy = vi.spyOn(ctxManual.avenloAttentionArbiter, 'releaseBackgroundLlmPermit')
    mockPrepareCallReturningJson(ctxManual, () => ({
      traits: [{ text: '写代码时先直接给出核心结论再补细节', layer: 'trait', stream: 'subjective_insight' }],
      summary: '手动演化完成',
    }))
    const ownerManual = asPrincipal(ctxManual, { kind: 'owner' }).avenloCompanionUi
    const manualOutcome = await ownerManual.requestGlobalGrowthEvolution(makeSignal())
    expect(manualOutcome.added).toBe(1)
    expect(manualUsageSpy).not.toHaveBeenCalled()
    expect(manualReleaseSpy).not.toHaveBeenCalled()
    expect(ctxManual.avenloAttentionArbiter.getBackgroundLlmBudget(now)).toMatchObject({ usedCalls: 1, usedTokens: 1_500 })
    expect(ctxManual.avenloAttentionArbiter.releaseBackgroundLlmPermit?.(livePermit.reservationId!, now)).toBe(true)

    // 2. Auto evolution truncated stream (2048/4096 budgets hit max-tokens) STILL bills in finally and clears reservation
    const homeTrunc = await makeTempHome('avenlo-growth-failed-billing-trunc-')
    vi.stubEnv('DSH_HOME', homeTrunc)
    const dbPathTrunc = join(homeTrunc, 'avenlo', 'avenlo-core.sqlite')
    const ctxTrunc = new Context()
    const coreDbTrunc = openCompanionCoreDb(dbPathTrunc)
    cleanups.push(async () => {
      await ctxTrunc.fiber.dispose()
      coreDbTrunc.close()
    })
    await mountAgentLoopTestDependencies(ctxTrunc, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctxTrunc.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctxTrunc.plugin(PluginState)
    ctxTrunc.reflect.provide('avenloCoreDb', coreDbTrunc)
    await ctxTrunc.plugin(companion)
    ctxTrunc.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctxTrunc)
    const ownerTrunc = asPrincipal(ctxTrunc, { kind: 'owner' }).avenloCompanionUi
    await ownerTrunc.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    const usageSpyTrunc = vi.spyOn(ctxTrunc.avenloAttentionArbiter, 'recordBackgroundLlmUsage')
    const warnSpyTrunc = vi.spyOn(ctxTrunc.logger, 'warn')
    const prepareSpyTrunc = vi.spyOn(ctxTrunc.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: () => (async function* () {
        yield { type: 'text-delta' as const, text: '{"traits":[{"text":"被截断的输出' }
        yield { type: 'finish' as const, reason: { kind: 'max-tokens' as const } }
      })(),
    })) as never)
    seedQqAndMemoriesTables(dbPathTrunc, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `截断测试消息 ${idx + 1}：晚上写代码喜欢直接看结论`,
        createdAt: now + idx * 1_000,
      })),
    })
    coreDbTrunc.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => warnSpyTrunc.mock.calls.some(args => String(args[1] ?? '').includes('截断')))
    expect(prepareSpyTrunc).toHaveBeenCalledTimes(2)
    expect(usageSpyTrunc).toHaveBeenCalledTimes(1)
    expect(usageSpyTrunc.mock.calls[0]?.[0]).toBeGreaterThan(0)
    expect(typeof usageSpyTrunc.mock.calls[0]?.[2]).toBe('string')
    expect(ctxTrunc.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(1)
    expect(ctxTrunc.avenloAttentionArbiter.getBackgroundLlmBudget().usedTokens).toBeGreaterThan(0)

    // 3. Auto evolution malformed JSON output (throws JSON parse error) STILL bills usage in finally and clears its reservation
    const homeJson = await makeTempHome('avenlo-growth-failed-billing-json-')
    vi.stubEnv('DSH_HOME', homeJson)
    const dbPathJson = join(homeJson, 'avenlo', 'avenlo-core.sqlite')
    const ctxJson = new Context()
    const coreDbJson = openCompanionCoreDb(dbPathJson)
    cleanups.push(async () => {
      await ctxJson.fiber.dispose()
      coreDbJson.close()
    })
    await mountAgentLoopTestDependencies(ctxJson, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctxJson.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctxJson.plugin(PluginState)
    ctxJson.reflect.provide('avenloCoreDb', coreDbJson)
    await ctxJson.plugin(companion)
    ctxJson.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctxJson)
    const ownerJson = asPrincipal(ctxJson, { kind: 'owner' }).avenloCompanionUi
    await ownerJson.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    const usageSpyJson = vi.spyOn(ctxJson.avenloAttentionArbiter, 'recordBackgroundLlmUsage')
    const warnSpyJson = vi.spyOn(ctxJson.logger, 'warn')
    vi.spyOn(ctxJson.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: () => (async function* () {
        yield { type: 'text-delta' as const, text: 'NOT_A_JSON_OBJECT_AT_ALL' }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })(),
    })) as never)
    seedQqAndMemoriesTables(dbPathJson, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `解析失败消息 ${idx + 1}：晚上写代码喜欢直接看结论`,
        createdAt: now + idx * 1_000,
      })),
    })
    coreDbJson.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => warnSpyJson.mock.calls.some(args => String(args[0] ?? '').includes('auto cross-surface growth evolution failed')))
    expect(usageSpyJson).toHaveBeenCalledTimes(1)
    expect(usageSpyJson.mock.calls[0]?.[0]).toBeGreaterThan(0)
    expect(typeof usageSpyJson.mock.calls[0]?.[2]).toBe('string')
    expect(ctxJson.avenloAttentionArbiter.getBackgroundLlmBudget().usedCalls).toBe(1)
    expect(ctxJson.avenloAttentionArbiter.getBackgroundLlmBudget().usedTokens).toBeGreaterThan(0)
  })

  it('P1-2: filters tombstoned/forgotten QQ facts from BOTH cross-surface growth and daily diary', async () => {
    const home = await makeTempHome('avenlo-growth-diary-tombstone-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const targetDate = '2026-11-18'
    const dayBaseMs = new Date(2026, 10, 18, 19, 0, 0, 0).getTime()

    // Write real zero-plaintext tombstone via MemoryTombstoneStore
    const tombStore = new MemoryTombstoneStore(dbPath)
    cleanups.push(async () => {
      tombStore.close()
      closeCoreDb(dbPath)
    })
    await tombStore.recordForget([
      {
        id: 'mem-forgotten-allergy' as never,
        text: '我对花生过敏',
        scope: { kind: 'global' },
        category: 'user_fact',
      },
    ], 'user_forget')
    tombStore.close()

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    provideDefaultModel(ctx)

    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: [
        { direction: 'in', text: '我对花生过敏', createdAt: dayBaseMs + 1_000 },
        { direction: 'in', text: '顺便提醒一下，我对花生过敏，点外卖记得备注', createdAt: dayBaseMs + 2_000 },
        { direction: 'out', text: '记下了你对花生过敏，以后外卖一定提醒避开！', createdAt: dayBaseMs + 3_000 },
        { direction: 'in', text: '今晚散步买了热栗子，晚风很舒服', createdAt: dayBaseMs + 4_000 },
        { direction: 'out', text: '热栗子配晚风太治愈啦！', createdAt: dayBaseMs + 5_000 },
      ],
    })

    // 1. Cross-surface growth (`readVerifiedQqMessages`) MUST exclude all tombstoned QQ messages
    const { capturedPrompts } = mockPrepareCallReturningJson(ctx, () => ({
      traits: [],
      summary: '无新增',
    }))
    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).toContain('热栗子')
    expect(capturedPrompts[0]).not.toContain('花生过敏')

    // 2. Daily diary (`readQqOwnerConversations`) MUST also exclude all tombstoned QQ messages
    const digest = readDailyCrossSurfaceDigest(ctx, targetDate, isSafeRoleText)
    expect(digest.qqOwner.some(line => line.includes('热栗子'))).toBe(true)
    expect(digest.qqOwner.some(line => line.includes('花生过敏'))).toBe(false)
  })

  it('P1-3: preserves concurrent enqueueTurnSync desktop and QQ turns arriving while executeEvolution LLM call is in-flight', async () => {
    const home = await makeTempHome('avenlo-growth-concurrent-counter-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx)

    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('concurrent-counter-root'), { provider: 'mock', model: 'mock' })
    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(false, 20, makeSignal())

    const sendChat = async (text: string): Promise<void> => {
      root.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await root.whenIdle()
    }

    // Build up 4 initial desktop turns before triggering evolution
    for (let i = 1; i <= 4; i += 1) await sendChat(`演化前桌面对话第 ${i} 轮`)
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 4)

    // Suspend the LLM call mid-flight so concurrent turns arrive while executeEvolution is running
    let releaseLlm!: () => void
    let llmStarted!: () => void
    const llmStartedPromise = new Promise<void>((resolve) => { llmStarted = resolve })
    const llmGate = new Promise<void>((resolve) => { releaseLlm = resolve })
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementationOnce((async () => ({
      config: { provider: 'mock', model: 'mock' },
      async *stream() {
        llmStarted()
        await llmGate
        yield {
          type: 'text-delta' as const,
          text: JSON.stringify({
            traits: [{ text: '协作沟通时保持节奏清晰、先给重点', layer: 'trait', stream: 'subjective_insight' }],
            summary: '并发计数测试演化完成',
          }),
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    })) as never)

    const evolving = owner.requestGlobalGrowthEvolution(makeSignal())
    await llmStartedPromise

    // While executeEvolution is in-flight: 2 new desktop turns + 1 new QQ inbound message arrive (+3 total)
    await sendChat('演化进行中的桌面新对话 1')
    await sendChat('演化进行中的桌面新对话 2')
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: [{ direction: 'in', text: '演化进行中的 QQ 新消息', createdAt: Date.now() }],
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 7)

    // Release LLM -> evolution finishes and subtracts consumedTurns (4) from 7 -> MUST preserve 3!
    releaseLlm()
    const res = await evolving
    expect(res.added).toBe(1)
    expect(owner.persona(makeSignal()).growthTurnsSinceLastEvolve).toBe(3)
  })

  it('P2-4a: returns explicit QQ remote-bridge denial message on avenlo_companion_growth for origin avenlo-qq-owner', async () => {
    class GrowthToolCallAdapter extends LlmAdapter {
      pendingCall = true
      private seq = 0

      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        if (this.pendingCall) {
          this.pendingCall = false
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId(`qq-growth-call-${String(++this.seq)}`),
              name: 'avenlo_companion_growth',
              arguments: JSON.stringify({ action: 'add', text: '写方案时先给精炼清单' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '好的。' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const home = await makeTempHome('avenlo-qq-origin-tool-denial-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const adapter = new GrowthToolCallAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    provideDefaultModel(ctx)

    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('qq-origin-growth-tool'), { provider: 'mock', model: 'mock' })
    const toolResults: Array<{ readonly isError: boolean; readonly text: string }> = []
    ctx.on('session/event', (session, event) => {
      if (session.id !== root.session.id || event.type !== 'tool/result') return
      const text = event.data.message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')
      toolResults.push({ isError: event.data.message.isError === true, text })
    }, { global: true })

    // 1. Bridged QQ owner turn -> specific remote-QQ denial message (NOT '无法确认用户入口来源')
    const qqBridgeSource: { readonly kind: 'user'; readonly origin: 'avenlo-qq-owner'; readonly qqMessageId: string } = {
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-msg-42',
    }
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我把这个习惯写进成长附录' }],
      source: qqBridgeSource,
    }))
    await root.whenIdle()
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.isError).toBe(true)
    expect(toolResults[0]?.text).toContain('QQ 远程桥接轮次不支持直接修改成长附录，请在桌面端对话中操作。')
    expect(toolResults[0]?.text).not.toContain('无法确认用户入口来源')

    // 2. Unverified generic user source without rpcId -> retains original unverified-entry denial
    const root2 = await createChatRootAgent(ctx, SessionId('unverified-origin-growth-tool'), { provider: 'mock', model: 'mock' })
    const toolResults2: Array<{ readonly isError: boolean; readonly text: string }> = []
    ctx.on('session/event', (session, event) => {
      if (session.id !== root2.session.id || event.type !== 'tool/result') return
      const text = event.data.message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')
      toolResults2.push({ isError: event.data.message.isError === true, text })
    }, { global: true })
    adapter.pendingCall = true
    root2.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我把这个习惯写进成长附录' }],
      source: { kind: 'user' },
    }))
    await root2.whenIdle()
    expect(toolResults2).toHaveLength(1)
    expect(toolResults2[0]?.isError).toBe(true)
    expect(toolResults2[0]?.text).toContain('无法确认用户入口来源')

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    expect(owner.persona(makeSignal()).growth).toEqual([])
  })

  it('falls back to root ctx llm service in CrossSurfaceGrowthCoordinator when preferredAgent.ctx.get("llm") is null or non-record', async () => {
    const home = await makeTempHome('avenlo-growth-null-child-llm-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const now = Date.now()

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx, 'mock', 'mock')

    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('growth-null-llm-root'), { provider: 'mock', model: 'mock' })
    const origGet = root.ctx.get.bind(root.ctx)
    let badValue: unknown = null
    vi.spyOn(root.ctx, 'get').mockImplementation(((name: string, strict?: boolean): unknown => {
      if (name === 'llm') return badValue
      const result: unknown = Reflect.apply(origGet, root.ctx, [name, strict])
      return result
    }) as never)

    const { spy: prepareSpy } = mockPrepareCallReturningJson(ctx, () => ({
      traits: [{ text: '遇到复杂问题先拆分最小验证步骤再推进', layer: 'trait', stream: 'subjective_insight' }],
      summary: '根上下文回退演化成功',
    }))

    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: [{ direction: 'in', text: '以后查问题直接先列最小复现步骤', createdAt: now }],
    })

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    // 1) Manual evolveGlobal with null child llm -> falls back to root ctx llm
    const manualRes = await owner.requestGlobalGrowthEvolution(makeSignal())
    expect(manualRes.added).toBe(1)
    expect(prepareSpy).toHaveBeenCalledTimes(1)

    // 2) Auto evolution with non-record child llm falls back to root ctx llm on both permit & generation paths
    badValue = 'invalid-child-llm'
    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `跨端自动回退验证第 ${idx + 1} 条：先给结论再展开细节`,
        createdAt: now + (idx + 2) * 1_000,
      })),
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(() => prepareSpy.mock.calls.length === 2)
    await waitForCondition(() => owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 0)
  })

  it('unblocks auto cross-surface growth when AuxiliaryModel resolves a non-reasoning model and emits token-usage-recorded only on real output/usage', async () => {
    const home = await makeTempHome('avenlo-growth-aux-and-usage-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const now = Date.now()

    const ctx = new Context()
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      sharedCoreDb.close()
    })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(AuxiliaryModel)
    const offPref = ctx.get('auxiliaryModel')?.registerPreference('avenlo-companion-growth', () => ({
      model: { provider: 'mock', model: 'fast-aux' },
    }))
    cleanups.push(async () => { offPref?.() })
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx, 'mock', 'opaque-reasoning-model')

    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation((async (_provider: string, model: string) => {
      if (model === 'opaque-reasoning-model') {
        return { id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
      }
      return { id: model }
    }) as never)

    const recordedSamples: Array<Record<string, unknown>> = []
    const offUsage = (ctx as { on(event: string, cb: (payload: Record<string, unknown>) => void): () => void }).on(
      'avenlo/token-usage-recorded',
      (payload) => { recordedSamples.push(payload) },
    )
    cleanups.push(async () => { offUsage() })

    let shouldFailEmpty = false
    const prepareSpy = vi.spyOn(ctx.llm, 'prepareCall').mockImplementation((async () => ({
      config: {},
      stream: () => (async function* () {
        if (shouldFailEmpty) {
          yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'TRANSIENT', message: 'boom' } } }
          return
        }
        yield {
          type: 'text-delta' as const,
          text: JSON.stringify({
            traits: [{ text: '写技术文档时偏爱结构清晰的要点列表', layer: 'trait', stream: 'subjective_insight' }],
            summary: '辅助模型自动跨端演化成功',
          }),
        }
        yield {
          type: 'usage' as const,
          usage: { inputTokens: 320, outputTokens: 80, totalTokens: 400 },
        }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })(),
    })) as never)

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    seedQqAndMemoriesTables(dbPath, {
      verifiedOwner: true,
      qqMessages: Array.from({ length: 10 }, (_, idx) => ({
        direction: 'in' as const,
        text: `辅助模型演化测试消息 ${idx + 1}：写文档尽量用要点列表`,
        createdAt: now + idx * 1_000,
      })),
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'chat' })
    await waitForCondition(
      () => prepareSpy.mock.calls.length >= 1
        && recordedSamples.length >= 1
        && owner.persona(makeSignal()).growthTurnsSinceLastEvolve === 0,
    )
    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(recordedSamples).toHaveLength(1)
    expect(recordedSamples[0]).toMatchObject({
      source: 'companion',
      provider: 'mock',
      model: 'fast-aux',
      inputTokens: 320,
      outputTokens: 80,
      totalTokens: 400,
      callCount: 1,
      estimated: false,
    })

    // Zero-output failure MUST NOT emit fabricated token usage
    shouldFailEmpty = true
    await expect(owner.requestGlobalGrowthEvolution(makeSignal())).rejects.toThrow()
    expect(recordedSamples).toHaveLength(1)
  })
})
