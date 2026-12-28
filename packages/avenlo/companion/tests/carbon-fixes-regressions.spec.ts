import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import * as companion from '../src/index.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'
import { renderExpressionContext, renderTutoringAffectDynamicContext } from '../src/context.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import { CrossSurfaceGrowthCoordinator } from '../src/cross-surface-growth.ts'
import {
  buildCrossSurfaceGrowthPrompt,
  collectCrossSurfaceGrowthMaterial,
  parseCrossSurfaceProposals,
} from '../src/cross-surface-growth-material.ts'
import { formatDailyCrossSurfacePromptBlocks, readDailyCrossSurfaceDigest } from '../src/daily-cross-surface-digest.ts'
import { buildStyleCues } from '../src/expression-style-cues.ts'
import { extractExplicitOwnerPromise, inferPromiseDueAt } from '../src/owner-promise-extract.ts'
import { readCrossSurfaceRelationshipMetrics } from '../src/relationship-metrics.ts'
import { isGlobalOwnerCrossSurfacePromise, isGlobalOwnerCrossSurfacePromiseSource, isSafeRoleText } from '../src/shared.ts'
import { CompanionStore } from '../src/store.ts'

class ToolMockAdapter extends LlmAdapter {
  next: ((request: GenerateOptions) => { name: string; arguments: Record<string, unknown> } | undefined) | undefined

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.next?.(request)
    this.next = undefined
    if (call !== undefined) {
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId('carbon-call-1'), name: call.name, arguments: JSON.stringify(call.arguments) },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  closeAllCompanionCoreDbs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function tombstonePayload(text: string): string {
  const norm = text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replace(/[，。！？、；：,.!?;:]+$/u, '')
    .replace(/^(?:用户|我)/u, '')
  return JSON.stringify({ contentHash: sha256Hex(norm), shingleDigests: [] })
}

function localMs(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function asOwnerUi(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'applyLife', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'carbon-owner-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

describe('Carbon-Fix companion regressions', () => {
  it('captures 把 promises, parses weekday anchors, exposes avenlo-voice globally, keeps undated targetDate empty, and emits promise-fulfilled once', async () => {
    expect(extractExplicitOwnerPromise('今晚一定把周报写完')).toBe('今晚一定把周报写完')
    // 2026-11-11 is Wednesday
    const wedMorning = localMs(2026, 11, 11, 10, 0)
    expect(inferPromiseDueAt('本周五交设计稿', wedMorning)).toBe(localMs(2026, 11, 13, 21, 0))
    expect(inferPromiseDueAt('这周四完成联调', wedMorning)).toBe(localMs(2026, 11, 12, 21, 0))
    expect(inferPromiseDueAt('星期日一起散步', wedMorning)).toBe(localMs(2026, 11, 15, 21, 0))
    expect(inferPromiseDueAt('礼拜一早上九点开会', wedMorning)).toBe(localMs(2026, 11, 16, 9, 0))
    expect(inferPromiseDueAt('上周一就已经完成了', wedMorning)).toBe(0)

    expect(isGlobalOwnerCrossSurfacePromiseSource('avenlo-voice')).toBe(true)
    expect(isGlobalOwnerCrossSurfacePromise({ source: 'avenlo-voice', conversation: '' })).toBe(true)
    expect(isGlobalOwnerCrossSurfacePromise({ source: 'avenlo-voice', conversation: 'sess-private' })).toBe(false)

    const dir = await makeTempDir('avenlo-carbon-promise-')
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    await mountAgentLoopTestHarness(ctx)
    const rootAgent = await createChatRootAgent(ctx, SessionId('other-root-session'), { provider: 'mock', model: 'mock' })

    const fulfilled: { readonly id: string; readonly source: string; readonly text: string }[] = []
    ctx.on('avenlo/promise-fulfilled', (info) => { fulfilled.push(info) })

    const sig = new AbortController().signal
    const recorded = await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-global-1',
      callId: 'vc-global-1',
      text: '我答应你认真写复盘',
      at: wedMorning,
      source: 'avenlo-voice',
    }, sig)
    expect(recorded).toBe(true)

    const day = '2026-11-11'
    const voicePromise = ctx.avenloCompanion.lifeOverview?.(day).promises.find(p => p.callId === 'vc-global-1')
    expect(voicePromise).toBeDefined()
    if (voicePromise === undefined) throw new Error('missing voice promise')
    expect(voicePromise.conversation).toBe('')

    // Undated promise keeps dueAt === 0 and omits targetDate in ambientNow
    const ambient = ctx.avenloCompanion.ambientNow('other-root-session', wedMorning)
    const ambientItem = ambient.duePromises.find(p => p.id === voicePromise.id)
    expect(ambientItem).toBeDefined()
    expect(ambientItem?.dueAt).toBe(0)
    expect(ambientItem?.targetDate).toBeUndefined()

    // AI tool cannot settle promises; human owner UI fulfills global voice promise once and emits companion-updated('life')
    const aiAttempt = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('fulfill-ai-blocked'),
      arguments: { action: 'write', command: { kind: 'promise-status', id: voicePromise.id, status: 'done' } },
      agent: rootAgent,
      signal: sig,
    })
    expect(aiAttempt.isError).toBe(true)
    expect(fulfilled).toHaveLength(0)

    const updatedKinds: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { updatedKinds.push(detail.kind) }, { global: true })
    const ownerUi = asOwnerUi(ctx)
    await ownerUi.applyLife({ kind: 'promise-status', id: voicePromise.id, status: 'done' }, sig)
    await ownerUi.applyLife({ kind: 'promise-status', id: voicePromise.id, status: 'done' }, sig)
    expect(fulfilled.map(item => item.id)).toEqual([voicePromise.id])
    expect(updatedKinds).toContain('life')
    // Isolated session cannot create global voice promise
    const lenses = new Map<string, 'full' | 'workspace' | 'incognito'>([['ws-voice', 'workspace']])
    ctx.provide('avenloMemoryContext', { getSessionLens: (id: string) => lenses.get(id) ?? 'full' })
    const blockedVoice = await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'ws-voice',
      callId: 'vc-ws',
      text: '我答应你绝不泄漏工作区约定',
      at: wedMorning,
      source: 'avenlo-voice',
    }, sig)
    expect(blockedVoice).toBe(false)
  })

  it('filters tombstones, blocks stale recalled memories, includes simulated surf videos, and guards workspace lens in growth', async () => {
    const dir = await makeTempDir('avenlo-carbon-tombstone-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const coreDb = openCompanionCoreDb(dbPath)
    cleanups.push(async () => { coreDb.close() })
    const today = '2026-11-13'
    const todayMs = localMs(2026, 11, 13, 15, 0)
    const todayIso = new Date(todayMs).toISOString()
    const oldIso = new Date(localMs(2026, 5, 1, 10, 0)).toISOString()

    coreDb.withImmediateTx((db, prepare) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_recent_notes (id TEXT PRIMARY KEY, scope_kind TEXT, scope_id TEXT, shared INTEGER, updated_at TEXT, payload_json TEXT);
        CREATE TABLE IF NOT EXISTS memory_cues (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, payload_json TEXT);
        CREATE TABLE IF NOT EXISTS memory_tombstones (id TEXT PRIMARY KEY, payload_json TEXT);
        CREATE TABLE IF NOT EXISTS companion_surf_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, video_id TEXT NOT NULL,
          title TEXT NOT NULL, digest TEXT NOT NULL DEFAULT '', mood_tag TEXT NOT NULL DEFAULT 'curious',
          attention_level TEXT NOT NULL DEFAULT 'L2_IDLE_TRANSITION', tokens_used INTEGER NOT NULL DEFAULT 0,
          simulated_surf INTEGER NOT NULL DEFAULT 1, shared_to_owner INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL
        );
      `)
      prepare('INSERT INTO memory_tombstones (id, payload_json) VALUES (?, ?)').run('tb-note', tombstonePayload('被遗忘的桌面笔记'))
      prepare('INSERT INTO memory_tombstones (id, payload_json) VALUES (?, ?)').run('tb-cue', tombstonePayload('被遗忘的线索'))
      prepare('INSERT INTO memory_tombstones (id, payload_json) VALUES (?, ?)').run('tb-surf', tombstonePayload('被遗忘的视频标题'))

      prepare('INSERT INTO memory_recent_notes VALUES (?, ?, ?, ?, ?, ?)').run(
        'n-tb', 'global', null, 1, todayIso, JSON.stringify({ id: 'n-tb', at: todayIso, text: '被遗忘的桌面笔记', sharing: 'shared' }),
      )
      prepare('INSERT INTO memory_recent_notes VALUES (?, ?, ?, ?, ?, ?)').run(
        'n-ok', 'global', null, 1, todayIso, JSON.stringify({ id: 'n-ok', at: todayIso, text: '今天一起调试了跨面摘要', sharing: 'shared' }),
      )
      prepare('INSERT INTO memory_cues VALUES (?, ?, ?, ?)').run(
        'c-tb', 'root-full', todayIso, JSON.stringify({ id: 'c-tb', sessionId: 'root-full', snippet: '被遗忘的线索', at: todayIso }),
      )
      prepare(
        `INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
         VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, 1, NULL, NULL, ?, ?)`,
      ).run('m-stale', '半年前聊过的老习惯', todayIso, JSON.stringify({
        id: 'm-stale', text: '半年前聊过的老习惯', createdAt: oldIso, lastUsedAt: todayIso,
      }))

      const insertSurf = prepare(
        'INSERT INTO companion_surf_log (platform, video_id, title, digest, mood_tag, simulated_surf, shared_to_owner, created_at_ms) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      )
      insertSurf.run('bilibili', 'BV-shared', '共享好视频', '讲解异步编程模型', 'curious', 1, todayMs)
      insertSurf.run('douyin', 'DY-sim', '闲逛刷到的猫猫', '三花猫晒太阳打呼噜', 'relaxed', 0, todayMs + 1_000)
      insertSurf.run('bilibili', 'BV-tb', '被遗忘的视频标题', '不应出现', 'curious', 0, todayMs + 2_000)
    })

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('avenloCoreDb', coreDb)
    ctx.provide('avenloMemoryContext', { getSessionLens: (id: string) => (id === 'root-ws' ? 'workspace' : 'full') })

    const digest = readDailyCrossSurfaceDigest(ctx, today, isSafeRoleText)
    expect(digest.honeycomb).toEqual(['今天一起调试了跨面摘要'])
    expect(digest.sharedVideos).toEqual(['[B站] 共享好视频（讲解异步编程模型 · 情绪:curious）'])
    expect(digest.simulatedSurfVideos).toEqual(['[抖音] 闲逛刷到的猫猫（三花猫晒太阳打呼噜 · 情绪:relaxed）'])
    const blocks = formatDailyCrossSurfacePromptBlocks(digest).join('\n')
    expect(blocks).toContain('今日自己闲逛刷到的视频（模拟闲暇')
    expect(blocks).not.toContain('被遗忘')
    expect(blocks).not.toContain('半年前聊过的老习惯')

    // Cross-surface growth prompt distinguishes trait vs subjective_insight & overlap precision requires >= 3 non-stop tokens
    const store = await CompanionStore.open(coreDb)
    cleanups.push(async () => { store.dispose() })
    const sig = new AbortController().signal
    const material = await collectCrossSurfaceGrowthMaterial(ctx, store, new Map([
      ['root-full', { lines: ['主人: 被遗忘的线索', '主人: 今天调试很顺利'], lastAt: todayMs }],
      ['root-ws', { lines: ['主人: 工作区机密内容'], lastAt: todayMs + 100 }],
    ]), sig, todayMs)
    const prompt = buildCrossSurfaceGrowthPrompt(store, material)
    expect(prompt).toContain('稳定习惯填 trait')
    expect(prompt).toContain('subjective_insight')

    const parsed = parseCrossSurfaceProposals({
      traits: [{ text: '周末晚上写代码保持安静节奏', layer: 'trait', stream: 'trait' }],
    }, {
      ...material,
      memories: [{ id: 'm-stop', text: '用户周末晚上喜欢写代码和聊天', isQq: false, category: 'preference' }],
      allowedMemoryIds: new Set(['m-stop']),
    })
    expect(parsed.proposals[0]?.evidenceMemoryIds).toBeUndefined()

    const parsedStrong = parseCrossSurfaceProposals({
      traits: [{ text: '遇到异步竞态和事务死锁时先画时序图定位', layer: 'trait', stream: 'trait' }],
    }, {
      ...material,
      memories: [{ id: 'm-strong', text: '排查异步竞态与事务死锁偏好先画时序图', isQq: false, category: 'preference' }],
      allowedMemoryIds: new Set(['m-strong']),
    })
    expect(parsedStrong.proposals[0]?.evidenceMemoryIds).toEqual(['m-strong'])

    // Coordinator purges tombstoned snippets on avenlo/memory-changed and blocks workspace lens
    const coord = new CrossSurfaceGrowthCoordinator(ctx, store, sig, () => {})
    cleanups.push(async () => { coord.dispose() })
    const buckets: unknown = Reflect.get(coord, 'recentDesktopBuckets')
    if (buckets instanceof Map) {
      buckets.set('root-full', { lines: ['主人: 被遗忘的线索', '主人: 保留的正常对话'], lastAt: todayMs })
    }
    ctx.emit('avenlo/memory-changed', { kind: 'forget', affectedIds: [brandString<Branded<'AvenloMemoryId'>>('c-tb')] })
    expect((buckets as Map<string, { lines: string[] }>).get('root-full')?.lines).toEqual(['主人: 保留的正常对话'])
  })

  it('wires cross-surface QQ/rhythm/memory/voice metrics into relationship progression and fails closed when tables are missing', async () => {
    const dir = await makeTempDir('avenlo-carbon-rel-')
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })
    const coreDb = store.coreDb()

    expect(readCrossSurfaceRelationshipMetrics(coreDb)).toEqual({
      activeInteractionDays: 0,
      desktopChatTurns: 0,
      qqInteractionCount: 0,
      voiceInteractionCount: 0,
      sharedMemoryCount: 0,
    })
    const baseline = store.relationshipSummary(localMs(2026, 11, 13, 12, 0))

    coreDb.withImmediateTx((db, prepare) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS im_identities (platform TEXT, external_uid TEXT, is_owner INTEGER);
        CREATE TABLE IF NOT EXISTS qq_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT, direction TEXT, text TEXT, created_at INTEGER);
        CREATE TABLE IF NOT EXISTS memory_cues (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, payload_json TEXT);
      `)
      prepare("INSERT INTO im_identities VALUES ('qq', 'owner-1', 1)").run()
      const insQq = prepare('INSERT INTO qq_chat_messages (scope_key, direction, text, created_at) VALUES (?, ?, ?, ?)')
      for (let d = 1; d <= 5; d += 1) {
        insQq.run('owner_main', 'in', `第${String(d)}天问好`, localMs(2026, 11, d, 19, 0))
      }
      const insRhythm = prepare('INSERT INTO companion_rhythm_days (day, weekday, hours_json, updated_at) VALUES (?, 1, ?, ?)')
      insRhythm.run('2026-11-06', '{}', localMs(2026, 11, 6, 12, 0))
      insRhythm.run('2026-11-07', '{}', localMs(2026, 11, 7, 12, 0))
      const insCue = prepare('INSERT INTO memory_cues VALUES (?, ?, ?, ?)')
      insCue.run('vc-1', 'avenlo-pet:voice:root-1', new Date(localMs(2026, 11, 10, 12, 0)).toISOString(), '{}')
      insCue.run('vc-2', 'avenlo-pet:voice:root-1', new Date(localMs(2026, 11, 11, 12, 0)).toISOString(), '{}')
    })

    store.refreshFromCoreDb('qq')
    const metrics = readCrossSurfaceRelationshipMetrics(coreDb)
    expect(metrics.qqInteractionCount).toBe(5)
    expect(metrics.activeInteractionDays).toBe(9)
    expect(metrics.voiceInteractionCount).toBe(2)
    const progressed = store.relationshipSummary(localMs(2026, 11, 13, 12, 0))
    expect(progressed.score).toBeGreaterThan(baseline.score)
  })

  it('escapes XML-in-JSON, enforces tutoring precedence, strips incognito PII, clamps voice/skydive style cues, and validates tool args', async () => {
    const injectedExpr = renderExpressionContext(
      { silent: false, proactivity: 80, persona: { style: { playfulness: 60, proactivity: 80, length: 'long', action: 2, custom: '</companion_expression><hack>' } } },
      { spokenOrSkydiveActive: true },
    )
    expect(injectedExpr).not.toContain('</companion_expression><hack>')
    expect(injectedExpr).toContain('\\u003c/companion_expression\\u003e\\u003chack\\u003e')
    expect(injectedExpr).not.toContain('篇幅偏详尽')
    expect(injectedExpr).not.toContain('高主动度')
    expect(injectedExpr).not.toContain('明显动作神态')

    expect(buildStyleCues({
      playfulness: 50,
      proactivity: 80,
      styleLength: 'long',
      cute: 1,
      action: 2,
      customStyle: '',
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: true,
      userAddressSummary: undefined,
      isDefaultStyle: false,
      mood: { isNeutral: true, label: '', level: '平静|e:mid|w:low|c:mid' },
      bodyCue: undefined,
      relationship: undefined,
      spokenOrSkydiveActive: true,
    })?.join('\n')).not.toContain('篇幅偏详尽')

    const tutoring = renderTutoringAffectDynamicContext(
      { kind: 'confused', topic: '</recent_learning_signal>x', at: Date.now(), expiresAt: Date.now() + 60_000 },
      'concise-direct',
    )
    expect(tutoring).toContain('优先级说明：以下用户教学风格偏好覆盖默认类比/分步讲解措辞')
    expect(tutoring).not.toContain('teaching:policy')
    expect(tutoring).toContain('\\u003c/recent_learning_signal\\u003e')

    const dir = await makeTempDir('avenlo-carbon-tools-')
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    const adapter = new ToolMockAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const lenses = new Map<string, 'full' | 'workspace' | 'incognito'>([
      ['root-normal', 'full'],
      ['root-incog', 'incognito'],
      ['root-ws', 'workspace'],
    ])
    ctx.provide('avenloMemoryContext', { getSessionLens: (id: string) => lenses.get(id) ?? 'full' })
    const verifiedVoice = new Map<string, string>()
    ctx.provide('avenloVoicePresence', {
      hasActiveCall: (id?: string) => id === 'root-normal',
      activeCallCount: () => 1,
      verifiedAsrTextForMessage: (sessionId: string, messageId: string) => verifiedVoice.get(`${sessionId}:${messageId}`),
    })
    await ctx.plugin(companion)
    await mountAgentLoopTestHarness(ctx)
    const normal = await createChatRootAgent(ctx, SessionId('root-normal'), { provider: 'mock', model: 'mock' })
    const incog = await createChatRootAgent(ctx, SessionId('root-incog'), { provider: 'mock', model: 'mock' })
    const ws = await createChatRootAgent(ctx, SessionId('root-ws'), { provider: 'mock', model: 'mock' })

    // Seed custom style & userAddresses via profile tool / store and test incognito stripping
    const store = await CompanionStore.open(join(dir, 'avenlo', 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    await store.updatePersona({
      style: { custom: '私密自定义口吻', userAddresses: [{ name: '私密昵称', scene: 'default' }], length: 'long', proactivity: 85, action: 2 },
    })
    await ctx.avenloCompanion.recordPetInteraction(normal.session.id, 'petting', new AbortController().signal)

    const incogSnap = ctx.avenloCompanion.snapshotFor(incog.session.id)
    expect(incogSnap.persona.style.custom).toBe('')
    expect(incogSnap.persona.style.userAddresses).toBeUndefined()

    const normalSnap = ctx.avenloCompanion.snapshotFor(normal.session.id)
    expect(normalSnap.persona.style.userAddresses?.[0]?.name).toBe('私密昵称')

    // System prompt expression: incognito strips custom/userAddresses/recentPetMoment; active voice clamps long/proactivity/action
    const incogPrompt = await ctx.systemPrompt.assemble(assembleContextFor(incog, new AbortController().signal))
    const incogExpr = incogPrompt.contexts.find(c => c.name === 'avenlo-companion:expression')?.text ?? ''
    expect(incogExpr).not.toContain('私密昵称')
    expect(incogExpr).not.toContain('私密自定义口吻')
    expect(incogExpr).not.toContain('recentPetMoment')

    const voicePrompt = await ctx.systemPrompt.assemble(assembleContextFor(normal, new AbortController().signal))
    const voiceExpr = voicePrompt.contexts.find(c => c.name === 'avenlo-companion:expression')?.text ?? ''
    expect(voiceExpr).not.toContain('篇幅偏详尽')
    expect(voiceExpr).not.toContain('高主动度')
    expect(voiceExpr).not.toContain('明显动作神态')

    // Tools: voice-final with skydive: true & verified avenlo-voice ASR work in avenlo_companion_growth
    adapter.next = () => ({ name: 'avenlo_companion_growth', arguments: { action: 'add', text: '语音里习惯先给要点' } })
    normal.followup(createUserMessage({
      content: [{ type: 'text', text: '以后先说要点' }],
      source: { kind: 'user', form: 'voice-final', skydive: true, callToken: 'tok-1', transcriptId: 'tr-1' },
    }))
    await normal.whenIdle()
    expect(normal.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message.isError).not.toBe(true)

    const voiceMsg = createUserMessage({
      content: [{ type: 'text', text: '[wrapper]' }],
      source: { kind: 'avenlo-voice' },
    })
    verifiedVoice.set(`${normal.session.id}:${voiceMsg.id}`, '帮我记住回答要简短利落')
    adapter.next = () => ({ name: 'avenlo_companion_growth', arguments: { action: 'add', text: '回答偏好简短利落' } })
    normal.followup(voiceMsg)
    await normal.whenIdle()
    expect(normal.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message.isError).not.toBe(true)

    // Tool validation: numeric ranges & UTF-8 limits throw ToolArgsError
    const badProfile = await executeSingleTool(ctx, {
      name: 'avenlo_companion_profile_set',
      callId: ToolCallId('bad-profile'),
      arguments: { sass: 9 },
      agent: normal,
      signal: new AbortController().signal,
    })
    expect(badProfile.isError).toBe(true)
    expect(JSON.stringify(badProfile)).toContain('0–2')

    const badPosture = await executeSingleTool(ctx, {
      name: 'avenlo_companion_posture',
      callId: ToolCallId('bad-posture'),
      arguments: { label: 'a'.repeat(130) },
      agent: normal,
      signal: new AbortController().signal,
    })
    expect(badPosture.isError).toBe(true)
    expect(JSON.stringify(badPosture)).toContain('128')

    // Isolated workspace session cannot mutate owner global promise
    await store.applyLife({ kind: 'promise', text: '全局主人约定' }, { human: true }, new AbortController().signal)
    const ownerProm = store.lifeOverview('2026-11-13').promises.find(p => p.text === '全局主人约定')
    if (ownerProm === undefined) throw new Error('missing owner promise')
    const wsMutate = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('ws-mutate-promise'),
      arguments: { action: 'write', command: { kind: 'promise-status', id: ownerProm.id, status: 'done' } },
      agent: ws,
      signal: new AbortController().signal,
    })
    expect(wsMutate.isError).toBe(true)

    // diary-edit distinguishes missing expectedDate / expectedMoodLabel
    await store.applyLife(
      { kind: 'diary', date: '2026-11-13', text: '初稿日记', moodLabel: '平静' },
      { human: false, sessionId: normal.session.id },
      new AbortController().signal,
    )
    const diaryEntry = store.lifeOverview('2026-11-13').diary.find(d => d.text === '初稿日记')
    if (diaryEntry === undefined) throw new Error('missing diary entry')
    const missingExpDate = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('diary-missing-exp-date'),
      arguments: {
        action: 'write',
        command: { kind: 'diary-edit', id: diaryEntry.id, date: '2026-11-14', text: '改期日记', expectedText: '初稿日记' },
      },
      agent: normal,
      signal: new AbortController().signal,
    })
    expect(missingExpDate.isError).toBe(true)
    expect(JSON.stringify(missingExpDate)).toContain('expectedDate')

    const missingExpMood = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('diary-missing-exp-mood'),
      arguments: {
        action: 'write',
        command: { kind: 'diary-edit', id: diaryEntry.id, date: '2026-11-13', text: '改心情日记', moodLabel: '开心', expectedText: '初稿日记' },
      },
      agent: normal,
      signal: new AbortController().signal,
    })
    expect(missingExpMood.isError).toBe(true)
    expect(JSON.stringify(missingExpMood)).toContain('expectedMoodLabel')

    // dayplan rejects "24:00" as start time
    const badStart = await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('dayplan-bad-start'),
      arguments: {
        action: 'write',
        command: {
          kind: 'dayplan',
          date: '2026-11-13',
          items: [{ start: '24:00', end: '24:00', activity: '非法' }],
        },
      },
      agent: normal,
      signal: new AbortController().signal,
    })
    expect(badStart.isError).toBe(true)
    expect(JSON.stringify(badStart)).toContain('24:00')
  })
})
