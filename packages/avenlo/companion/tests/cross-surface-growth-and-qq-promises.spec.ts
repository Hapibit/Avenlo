import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { projectLifeForModel } from '../src/context.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { isCompanionPromiseVisible } from '../src/shared.ts'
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
    expect(legacyItem).toMatchObject({ source: 'avenlo-qq:owner_main', conversation: 'avenlo-qq:owner_main' })

    // 1. Visibility helper: visible globally (undefined) AND in any Honeycomb desktop session
    expect(isCompanionPromiseVisible(newItem!)).toBe(true)
    expect(isCompanionPromiseVisible(newItem!, 'honeycomb-root-1')).toBe(true)
    expect(isCompanionPromiseVisible(legacyItem!)).toBe(true)
    expect(isCompanionPromiseVisible(legacyItem!, 'honeycomb-root-1')).toBe(true)

    // 2. Ambient / Desktop Pet view: BOTH new and legacy QQ promises are visible (while other desktop session promise is hidden)
    const petAmbient = owner.ambientOverview(makeSignal())
    expect(petAmbient.duePromises.map(p => p.text)).toEqual(expect.arrayContaining([
      '旧库 QQ 约定：周末一起整理照片',
      '新 QQ 约定：明天下午一起看发布复盘',
    ]))
    expect(petAmbient.duePromises.some(p => p.text.includes('仅限其他桌面会话'))).toBe(false)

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
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    provideDefaultModel(ctx)
    expect(ctx.get('agents')?.roots() ?? []).toEqual([])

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

  it('counts desktop non-incognito turns + QQ inbound messages and auto-evolves in background once threshold is reached', async () => {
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
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new SimpleChatAdapter())
    provideDefaultModel(ctx)

    // Provide a mock memory context lens where 'incognito-root' is incognito
    ctx.reflect.provide('avenloMemoryContext', {
      getSessionLens: (sessionId: string) => (sessionId === 'incognito-root' ? 'incognito' : 'full'),
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const normalRoot = await loop.create(SessionId('desktop-root'), { provider: 'mock', model: 'mock' })
    const incognitoRoot = await loop.create(SessionId('incognito-root'), { provider: 'mock', model: 'mock' })

    const owner = asPrincipal(ctx, { kind: 'owner' }).avenloCompanionUi
    await owner.setGlobalGrowthAutoEvolution(true, 10, makeSignal())

    const sendChat = async (agent: typeof normalRoot, text: string): Promise<void> => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }

    // 3 normal desktop turns + 2 incognito desktop turns -> counter must be 3
    for (let i = 1; i <= 3; i += 1) await sendChat(normalRoot, `桌面正常对话第 ${i} 轮，先给我简短方案`)
    for (let i = 1; i <= 2; i += 1) await sendChat(incognitoRoot, `无痕对话第 ${i} 轮不应被计数`)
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
    const ephemSpy = vi.spyOn(normalRoot, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: autoJson })

    // Emit 'avenlo/memory-updated' -> syncs 6 new QQ inbound messages -> 4 + 6 = 10 >= 10 -> triggers background auto-evolution!
    ctx.emit('avenlo/memory-updated', { kind: 'remember' })

    await waitForCondition(() => owner.persona(makeSignal()).growth.length === 1)
    expect(ephemSpy).toHaveBeenCalledTimes(1)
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
})
