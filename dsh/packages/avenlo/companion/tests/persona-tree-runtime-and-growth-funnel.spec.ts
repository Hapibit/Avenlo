import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, type Events } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import {
  buildCrossSurfaceGrowthPrompt,
  collectCrossSurfaceGrowthMaterial,
} from '../src/cross-surface-growth-material.ts'
import * as companion from '../src/index.ts'
import { builtinLifeSource } from '../src/life.ts'
import { buildPersonaTreeDrilldown, MAX_PERSONA_DRILLDOWN_CHARS } from '../src/persona-tree-drilldown.ts'
import { CompanionStore } from '../src/store.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const makeSignal = () => new AbortController().signal

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  const runtime = request.messages.findLast(
    message => message.role === 'user' && message.source?.kind === 'runtime-context',
  )
  return runtime?.content.map(block => (block.type === 'text' ? block.text : '')).join('') ?? ''
}

function parseExpressionJson(request: GenerateOptions): Record<string, unknown> | undefined {
  const text = runtimeContextText(request)
  const raw = /<companion_expression>\n([\s\S]*?)\n<\/companion_expression>/u.exec(text)?.[1]
  return raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>
}

function asOwnerUi(ctx: Context) {
  const sig = makeSignal()
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'resolveGrowthReview', args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: 'owner-funnel-peer' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function shingleDigestHex(key: string): string {
  return sha256Hex(key).slice(0, 16)
}

describe('PersonaTree runtime drilldown, diary/feedback growth funnel, and relationship-changed event', () => {
  it('activates PersonaTree drilldown on topic-matched turns inside dynamic tail <companion_expression>, stays KV-prefix-safe, dedups subjectiveInsights, and silences on super-agent coding & incognito sessions', async () => {
    const home = await makeTempDir('avenlo-pt-drilldown-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seedStore = await CompanionStore.open(dbPath)

    const trait = await seedStore.addGrowth({
      text: '聊数学和物理直觉时习惯先给几何画面再补推导',
      source: 'seed-session',
      layer: 'trait',
      stream: 'subjective_insight',
      weight: 5,
    })
    const pattern = await seedStore.addGrowth({
      text: '遇到矩阵分解问题会先画奇异值拉伸椭圆类比',
      source: 'seed-session',
      layer: 'pattern',
      stream: 'trait',
      parentId: trait.id,
      weight: 4,
    })
    await seedStore.addGrowth({
      text: '讲 SVD 奇异值分解时用拉伸椭圆一步点透概念',
      source: 'seed-session',
      layer: 'evidence',
      stream: 'trait',
      parentId: pattern.id,
      weight: 3,
    })

    // Unit check: deduplicates already-shown subjectiveInsights and enforces <= 240 char bound
    const alreadyShown = seedStore.activeSubjectiveInsights(3)
    const drilldownUnit = buildPersonaTreeDrilldown({
      persona: seedStore.persona(),
      userText: '帮我讲讲奇异值分解的几何直觉',
      alreadyShownInsights: alreadyShown,
      maxNodes: 4,
    })
    expect(drilldownUnit).toBeDefined()
    expect(Array.from(drilldownUnit ?? '').length).toBeLessThanOrEqual(MAX_PERSONA_DRILLDOWN_CHARS)
    expect(drilldownUnit).toContain('拉伸椭圆')
    expect(drilldownUnit).not.toContain('先给几何画面再补推导')
    await seedStore.idle()
    seedStore.dispose()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)

    const lenses = new Map<string, 'full' | 'workspace' | 'incognito'>([
      ['chat-drill-root', 'full'],
      ['super-drill-root', 'full'],
      ['incognito-drill-root', 'incognito'],
    ])
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sessionId: string) => lenses.get(sessionId) ?? 'full',
      hasLiveMemory: () => true,
      classifyMemoryIds: (ids: readonly string[]) => ({ liveIds: new Set(ids), missingIds: new Set<string>() }),
    })

    await ctx.plugin(companion)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)

    // 1. Standard chat root: topic-matched turn activates personaDrilldown in dynamic tail; static system prompt stays byte-identical
    const chatAgent = await createChatRootAgent(ctx, SessionId('chat-drill-root'), { provider: 'mock', model: 'mock' })
    chatAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '今天聊聊奇异值分解怎么理解' }],
      source: { kind: 'user', rpcId: 'pt-1' },
    }))
    await chatAgent.whenIdle()
    const matchReq = adapter.requests.at(-1)!
    const matchPayload = parseExpressionJson(matchReq)
    expect(matchPayload).toBeDefined()
    const rawDrilldown = matchPayload?.['personaDrilldown']
    expect(typeof rawDrilldown).toBe('string')
    const injectedDrilldown = typeof rawDrilldown === 'string' ? rawDrilldown : ''
    expect(Array.from(injectedDrilldown).length).toBeLessThanOrEqual(MAX_PERSONA_DRILLDOWN_CHARS)
    expect(injectedDrilldown).toContain('奇异值')
    expect(injectedDrilldown).not.toContain('先给几何画面再补推导')
    expect(matchReq.system ?? '').not.toContain('奇异值')

    // Unrelated turn clears drilldown while keeping static systemPrompt prefix byte-identical
    chatAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '今晚散步吹风好舒服' }],
      source: { kind: 'user', rpcId: 'pt-2' },
    }))
    await chatAgent.whenIdle()
    const unrelatedReq = adapter.requests.at(-1)!
    expect(unrelatedReq.system).toBe(matchReq.system)
    const unrelatedPayload = parseExpressionJson(unrelatedReq)
    expect(unrelatedPayload?.['personaDrilldown']).toBeUndefined()

    // 2. super-agent pure coding turn silences <companion_expression> & personaDrilldown completely
    const superHandle = await ctx.agents.create({
      sessionId: SessionId('super-drill-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'super-agent' },
    })
    cleanups.push(() => superHandle.dispose())
    superHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我排查 src/svd.ts 的 TypeError 奇异值分解报错并跑 pnpm run typecheck' }],
      source: { kind: 'user', rpcId: 'pt-eng-1' },
    }))
    await superHandle.agent.whenIdle()
    const engReq = adapter.requests.at(-1)!
    expect(runtimeContextText(engReq)).not.toContain('<companion_expression>')
    expect(runtimeContextText(engReq)).not.toContain('personaDrilldown')

    // 3. Incognito session silences personaDrilldown completely even on exact topic match
    const incognitoAgent = await createChatRootAgent(ctx, SessionId('incognito-drill-root'), { provider: 'mock', model: 'mock' })
    incognitoAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '讲讲奇异值分解的拉伸椭圆' }],
      source: { kind: 'user', rpcId: 'pt-inc-1' },
    }))
    await incognitoAgent.whenIdle()
    const incReq = adapter.requests.at(-1)!
    expect(runtimeContextText(incReq)).not.toContain('personaDrilldown')
    expect(runtimeContextText(incReq)).not.toContain('拉伸椭圆')
  })

  it('feeds up to 4 settled diaries into cross-surface growth material & prompt while filtering tombstones, secrets, builtin seeds, and incognito diaries', async () => {
    const home = await makeTempDir('avenlo-diary-funnel-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    const sig = makeSignal()

    // Seed 5 settled diaries + 1 secret diary + 1 tombstoned diary + 1 incognito diary + 1 builtin seed
    await store.applyLife({ kind: 'diary', date: '2026-12-01', text: '第一篇老日记，应该因超过4条上限被裁剪', moodLabel: '平静' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-02', text: '今晚陪着改完一个难缠的状态机，节奏挺顺', moodLabel: '充实' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-03', text: '午后一起散步聊了摄影构图，心情轻快', moodLabel: '开心' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-04', text: '发现把结论放在第一句大家沟通更省力', moodLabel: '专注' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-05', text: '晚饭后听雨写小记，慢慢养成早睡默契', moodLabel: '安稳' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-07', text: '今晚提到了被遗忘的紫薯芋泥蛋糕秘密', moodLabel: '回忆' }, { human: true }, sig)
    await store.applyLife({ kind: 'diary', date: '2026-12-08', text: '无痕会话里写的私密随笔绝不跨面泄露', moodLabel: '私密' }, { human: false, sessionId: 'incognito-diary-root' }, sig)

    // Inject a legacy secret-bearing diary, a builtin seed diary, and a tombstone matching "紫薯芋泥蛋糕"
    const coreDb = openCompanionCoreDb(dbPath)
    coreDb.withImmediateTx((rawDb, prepare) => {
      rawDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_tombstones (
          id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL
        );
      `)
      prepare('INSERT INTO companion_diary (id, date, created_at, payload_json) VALUES (?, ?, ?, ?)').run(
        'd-legacy-secret',
        '2026-12-06',
        Date.now() + 500,
        JSON.stringify({
          id: 'd-legacy-secret',
          date: '2026-12-06',
          text: `不小心记了 sk-proj-${'0'.repeat(20)} 密钥绝对不能泄露`,
          moodLabel: '慌张',
          source: 'owner-ui',
          createdAt: Date.now() + 500,
        }),
      )
      prepare('INSERT INTO companion_diary (id, date, created_at, payload_json) VALUES (?, ?, ?, ?)').run(
        'd-builtin-seed',
        '2026-12-09',
        Date.now() + 1000,
        JSON.stringify({
          id: 'd-builtin-seed',
          date: '2026-12-09',
          text: '内置示例日记不应参与成长演化',
          moodLabel: '平静',
          source: builtinLifeSource,
          createdAt: Date.now() + 1000,
        }),
      )
      prepare('INSERT INTO memory_tombstones (id, payload_json) VALUES (?, ?)').run(
        'tomb-cake',
        JSON.stringify({
          contentHash: sha256Hex('紫薯芋泥蛋糕'),
          shingleDigests: [
            shingleDigestHex('han:紫薯'),
            shingleDigestHex('han:芋泥'),
            shingleDigestHex('han:蛋糕'),
          ],
        }),
      )
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sessionId: string) => (sessionId === 'incognito-diary-root' ? 'incognito' : 'full'),
      hasLiveMemory: () => true,
      classifyMemoryIds: (ids: readonly string[]) => ({ liveIds: new Set(ids), missingIds: new Set<string>() }),
    })

    const material = await collectCrossSurfaceGrowthMaterial(ctx, store, new Map(), sig, Date.now())
    expect(material.diaryDigests).toHaveLength(4)
    const joined = material.diaryDigests.join('\n')
    expect(joined).toContain('状态机')
    expect(joined).toContain('摄影构图')
    expect(joined).toContain('结论放在第一句')
    expect(joined).toContain('早睡默契')
    expect(joined).not.toContain('第一篇老日记')
    expect(joined).not.toContain('sk-proj-')
    expect(joined).not.toContain('紫薯芋泥蛋糕')
    expect(joined).not.toContain('无痕会话里写的私密随笔')
    expect(joined).not.toContain('内置示例日记')

    const prompt = buildCrossSurfaceGrowthPrompt(store, material)
    expect(prompt).toContain('近期搭子晚间日记感悟（角色视角参考，严禁把模拟行程写成真实用户事实）')
    expect(prompt).toContain('结论放在第一句')
    expect(prompt).not.toContain('sk-proj-')
    expect(prompt).not.toContain('紫薯芋泥蛋糕')
    store.dispose()
  })

  it('advances growth cadence cleanly on resolveGrowthReview, editGrowth, and verified QQ owner curation without bypassing privacy or budget walls', async () => {
    const home = await makeTempDir('avenlo-growth-cadence-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const sharedCoreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => { sharedCoreDb.close() })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.reflect.provide('avenloCoreDb', sharedCoreDb)
    await ctx.plugin(companion)

    const owner = asOwnerUi(ctx)
    const sig = makeSignal()
    const added = await owner.addGrowth('讨论方案时先给结论再补细节', sig)
    expect(added.retained).toBe(true)

    const initialTurns = owner.persona(sig).growthTurnsSinceLastEvolve ?? 0

    // 1. Owner edits a growth trait -> advances cadence by 1
    await owner.editGrowth(added.id, { text: '讨论方案时先给结论和核心取舍' }, sig)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(owner.persona(sig).growthTurnsSinceLastEvolve).toBe(initialTurns + 1)

    // 2. Owner resolves a growth review -> advances cadence by 1
    await owner.resolveGrowthReview(added.id, 'confirm', sig)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(owner.persona(sig).growthTurnsSinceLastEvolve).toBe(initialTurns + 2)

    // 3. QQ owner curation signal WITHOUT verified im_identities.is_owner = 1 MUST NOT advance cadence
    sharedCoreDb.withImmediateTx((rawDb) => {
      rawDb.exec(`
        CREATE TABLE IF NOT EXISTS im_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          external_uid TEXT NOT NULL,
          is_owner INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS qq_chat_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_key TEXT NOT NULL,
          direction TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `)
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'qq_owner_memory_curated', count: 2 })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(owner.persona(sig).growthTurnsSinceLastEvolve).toBe(initialTurns + 2)

    // 4. Once verified QQ owner exists (is_owner = 1), curated owner signal advances cadence boundedly
    sharedCoreDb.withImmediateTx((_rawDb, prepare) => {
      prepare("INSERT INTO im_identities (platform, external_uid, is_owner) VALUES ('qq', '10001', 1)").run()
    })
    sharedCoreDb.notifyDomainChanged('qq', { kind: 'qq_owner_memory_curated', count: 2 })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(owner.persona(sig).growthTurnsSinceLastEvolve).toBe(initialTurns + 4)
  })

  it('emits avenlo/companion-relationship-changed on milestone unlock and stage advancement while deduplicating unchanged states', async () => {
    const home = await makeTempDir('avenlo-rel-event-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    const emitted: Parameters<Events['avenlo/companion-relationship-changed']>[0][] = []
    ctx.on('avenlo/companion-relationship-changed', (event) => {
      emitted.push(event)
    }, { global: true })

    await ctx.plugin(companion)
    // Startup & read-only queries must NOT emit spurious relationship-changed events
    expect(ctx.avenloCompanion.relationshipSummary().stageId).toBe('acquaintance')
    expect(emitted).toHaveLength(0)

    const owner = asOwnerUi(ctx)
    const sig = makeSignal()

    // 1. Writing the first settled diary unlocks 'first-meeting' & 'first-diary' -> emits once
    await owner.applyLife({ kind: 'diary', date: '2026-12-10', text: '第一篇认真写下的日常小记', moodLabel: '开心' }, sig)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      stageId: 'acquaintance',
      stageIndex: 0,
      stageLabel: '初识相伴',
    })
    expect(emitted[0]?.unlockedMilestoneIds).toContain('first-meeting')
    expect(emitted[0]?.unlockedMilestoneIds).toContain('first-diary')

    // 2. Writing a second diary that neither advances stage nor unlocks a new milestone -> ZERO duplicate events
    await owner.applyLife({ kind: 'diary', date: '2026-12-11', text: '第二篇日常小记，关系阶段未变', moodLabel: '平静' }, sig)
    expect(emitted).toHaveLength(1)

    // 3. Adding & fulfilling first promise unlocks 'first-promise-kept' -> emits once
    await owner.applyLife({ kind: 'promise', text: '周末一起整理代码库', dueAt: 0 }, sig)
    expect(emitted).toHaveLength(1)
    const pendingPromise = owner.lifeOverview('2026-12-11', sig).promises.find(item => item.text.includes('整理代码库'))
    expect(pendingPromise).toBeDefined()
    await owner.applyLife({ kind: 'promise-status', id: pendingPromise!.id, status: 'done' }, sig)
    expect(emitted).toHaveLength(2)
    expect(emitted[1]?.unlockedMilestoneIds).toContain('first-promise-kept')

    // 4. Advancing intimacy to cross score >= 20 advances stage from acquaintance (0) -> warming (1)
    await owner.updateBody({ intimacy: 260 }, sig)
    expect(emitted).toHaveLength(3)
    expect(emitted[2]).toMatchObject({
      stageId: 'warming',
      stageIndex: 1,
      stageLabel: '渐生默契',
    })
    expect(emitted[2]!.score).toBeGreaterThanOrEqual(20)
    expect(emitted[2]!.companionDays).toBeGreaterThanOrEqual(1)

    // 5. Another unrelated growth mutation at same stage/milestones -> ZERO duplicate events
    await owner.addGrowth('聊到复杂问题时喜欢拆成两三步讲清', sig)
    expect(emitted).toHaveLength(3)
  })
})
