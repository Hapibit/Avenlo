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
import { projectLifeForModel } from '../src/context.ts'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { extractAssistantPromise, extractExplicitOwnerPromise, inferPromiseDueAt } from '../src/owner-promise-extract.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'
import { maybeCaptureDesktopOwnerPromise } from '../src/index-runtime-helpers.ts'
import {
  DESKTOP_OWNER_PROMISE_SOURCE,
  PET_OWNER_PROMISE_SOURCE,
  isCompanionPromiseVisible,
  isGlobalOwnerCrossSurfacePromise,
  localDay,
} from '../src/shared.ts'
import { CompanionStore } from '../src/store.ts'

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

function asOwner(ctx: Context) {
  const sig = makeSignal()
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'lifeOverview', args: {} },
    service: 'avenloCompanionUi',
    peer: { id: 'desktop-promise-peer' as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

class RecordingChatAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好嘞，记下啦。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for async condition')
}

function runtimeContextText(request: GenerateOptions): string {
  return request.messages
    .filter(m => m.role === 'user')
    .flatMap(m => m.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

describe('extractExplicitOwnerPromise (pure leaf)', () => {
  it('recognizes explicit Chinese and English owner promises and preserves clean UTF-16 output', () => {
    const positives = [
      '我答应你明天一定十一点前睡觉',
      '答应你这周末一起去逛公园',
      '之前答应你的那个功能我下周补上',
      '我保证今晚不再熬夜写代码了',
      '我发誓以后按时吃早饭',
      '我承诺这周把遗留问题都收尾',
      '说好了周末一起看电影',
      '一言为定，明天早上七点起床跑步',
      '拉钩上吊，今晚准时休息',
      '明天一定陪你复盘今天的内容',
      '今晚一定会早睡不刷手机',
      '下周一定完成这个版本的重构',
      '一定按时吃饭不饿肚子',
      'I promise to go to bed before midnight tonight',
      "I promise I'll finish the release notes tomorrow",
      'I promise I will drink more water today',
      "I promise we'll take a break after this task",
    ]
    for (const sample of positives) {
      expect(extractExplicitOwnerPromise(sample)).toBe(sample)
    }

    // Strips invisible control characters and normalizes whitespace
    const withInvisible = '我答应你\u200B明天\uFEFF一定   早点睡觉\u{E0001}'
    expect(extractExplicitOwnerPromise(withInvisible)).toBe('我答应你明天一定 早点睡觉')

    // Truncates surrogate-safely at 280 Unicode code points without splitting emoji surrogate pairs
    const emojiTail = '🐟'.repeat(280)
    const longPromise = `我答应你明天早睡${emojiTail}`
    const truncated = extractExplicitOwnerPromise(longPromise)
    expect(truncated).not.toBeNull()
    expect(Array.from(truncated!).length).toBe(280)
    expect(truncated!.startsWith('我答应你明天早睡')).toBe(true)
    expect(() => encodeURIComponent(truncated!)).not.toThrow()
  })

  it('rejects questions, negations, secrets, code/markup dumps, and short fragments', () => {
    const negatives = [
      // Questions
      '我答应你明天早睡好不好？',
      '明天一定陪你去吗',
      '说好了周末一起看电影呢',
      '我保证今晚早睡行不行',
      'I promise to finish tonight?',
      '答应你明天去可以吗？',
      // Negations
      '我不答应你明天早睡',
      '我没答应你周末出去玩',
      '我不会答应这种要求',
      '别答应我明天早起',
      '我不敢保证今晚能写完',
      '我没保证明天一定完成',
      '别保证明天一定去',
      '刚才拉钩不算数啦',
      '咱俩可没说好明天早起',
      '我明天不会陪你加班',
      '别承诺做不到的事情',
      '我可不承诺今晚早睡',
      "I don't promise to finish this tonight",
      "I won't promise I'll be free tomorrow",
      'I cannot promise to wake up early',
      "I can't promise to come tomorrow",
      'I never promise things I might miss',
      'I am not promising I will finish tonight',
      // Secrets & credentials
      '我答应你明天换掉 sk-proj-1234567890abcdef',
      '我保证把 Bearer eyJhbGciOiJIUzI1NiJ9 清理干净',
      '我答应你明天轮换 api_key=abc123456789',
      'I promise to rotate password=supersecretvalue tomorrow',
      '我保证明天删掉 token=ghp_1234567890abcdef',
      '-----BEGIN RSA PRIVATE KEY-----\n我答应你妥善保管',
      // Code & markup dumps
      '```ts\n// 我答应你明天重构这段代码\nexport const x = 1\n```',
      'Error: boom\n    at runTask (D:\\project\\app.ts:42:13)\n我答应你明天修好',
      'function syncPromise() { return "我答应你明天写完" }',
      'import { foo } from "./bar"\nconst cfg = { note: "我答应你明天修" }',
      '<div>我答应你明天调整样式</div>',
      'def helper():\n  x = 1\n  y = 2\n  return x + y\n# 我答应你明天补测试',
      // Short fragments (< 6 meaningful chars)
      '说好了！',
      '一言为定',
      '拉钩！',
      '我保证！',
      '\u200B\u200C说好了\uFEFF',
      // Retention refusal
      '别记这条，我答应你明天早睡',
      // Tag-question confirmation after promise clause
      '我答应你明天早睡，好不好？',
      '说好了周末去公园，行不行？',
    ]
    for (const sample of negatives) {
      expect(extractExplicitOwnerPromise(sample), `should reject: ${sample}`).toBeNull()
    }

    // Clause-scoped question filtering preserves valid promise clauses before unrelated questions
    expect(extractExplicitOwnerPromise('我答应你今晚十一点前早睡，你今晚准备干嘛？')).toBe('我答应你今晚十一点前早睡')
    expect(extractExplicitOwnerPromise('今晚早睡绝不熬夜，你今天累不累？')).toBe('今晚早睡绝不熬夜')
    expect(extractExplicitOwnerPromise('周末去公园散步')).toBe('周末去公园散步')
    expect(extractExplicitOwnerPromise('上周末去公园散步')).toBeNull()
    expect(extractExplicitOwnerPromise('他答应我明天去吃火锅')).toBeNull()
    expect(extractExplicitOwnerPromise('他答应你明天去吃火锅')).toBeNull()
  })

  it('extracts high-confidence assistant promises while rejecting chitchat, short exclamations, questions, and secrets', () => {
    expect(extractAssistantPromise('我答应你明天早上八点准时提醒你背单词')).toBe('我答应你明天早上八点准时提醒你背单词')
    expect(extractAssistantPromise('一言为定，明天一起看电影！')).toBe('一言为定，明天一起看电影')
    expect(extractAssistantPromise('放心吧，回头帮你记住带伞这件事。')).toBe('回头帮你记住带伞这件事')
    expect(extractAssistantPromise('好呀，明天提醒你吃药，记得多喝水？')).toBe('明天提醒你吃药')

    for (const ignored of [
      '拉钩盖章！',
      '说好了！',
      '好的收到啦',
      '你答应我明天早睡的哦',
      '他明天一定会陪你',
      '明天提醒你吃药好不好？',
      '我不保证明天能提醒你',
      '我答应你记住 password=supersecret',
      '```ts\n// 我答应你明天提醒你\n```',
    ]) {
      expect(extractAssistantPromise(ignored), `assistant should ignore: ${ignored}`).toBeNull()
    }
  })
})

describe('Desktop Honeycomb & cross-surface owner promise auto-capture (L4)', () => {
  it('auto-captures Chinese & English promises from real desktop root turns into SQLite commitments and surfaces them globally across Harness Agent sessions', async () => {
    const home = await makeTempHome('avenlo-desktop-promise-e2e-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const today = localDay()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const adapter = new RecordingChatAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)

    const updatedKinds: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => { updatedKinds.push(detail.kind) }, { global: true })

    await mountAgentLoopTestHarness(ctx)
    const rootA = await createChatRootAgent(ctx, SessionId('desktop-root-a'), { provider: 'mock', model: 'mock' })
    const rootB = await createChatRootAgent(ctx, SessionId('desktop-root-b'), { provider: 'mock', model: 'mock' })
    const owner = asOwner(ctx)

    // 1. Real desktop root turn with explicit Chinese promise
    rootA.followup(createUserMessage({
      content: [{ type: 'text', text: '我答应你今晚十一点前一定睡觉' }],
      source: { kind: 'user' },
    }))
    await rootA.whenIdle()
    await waitForCondition(() => (
      owner.lifeOverview(today, makeSignal()).promises.some(p => p.text === '我答应你今晚十一点前一定睡觉')
    ))

    // 2. Pet ephemeral chat promise via recordOwnerChatPromise Cordis API (2 total -> both within ambient top-2 cap)
    const petRecorded = await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'avenlo-pet:main',
      text: '说好了一起整理相册',
      messageId: 'pet-msg-1',
      source: PET_OWNER_PROMISE_SOURCE,
    })
    expect(petRecorded).toBe(true)
    expect(updatedKinds).toContain('life')

    // Ambient view & live second root Harness Agent (`rootB`) immediately surface BOTH desktop & pet promises globally,
    // with tonight's dated promise sorted ahead of the undated promise!
    const ambient = ctx.avenloCompanion.ambientNow('another-session-id')
    expect(ambient.duePromises.map(p => p.text)).toEqual([
      '我答应你今晚十一点前一定睡觉',
      '说好了一起整理相册',
    ])
    adapter.requests.length = 0
    rootB.followup(createUserMessage({
      content: [{ type: 'text', text: '今天有什么待办或约定吗' }],
      source: { kind: 'user' },
    }))
    await rootB.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    const rootBContext = runtimeContextText(adapter.requests[0]!)
    expect(rootBContext).toContain('我答应你今晚十一点前一定睡觉')
    expect(rootBContext).toContain('说好了一起整理相册')

    // 3. Real desktop root turn with explicit English promise
    rootA.followup(createUserMessage({
      content: [{ type: 'text', text: "I promise I'll walk outside for 20 minutes tomorrow" }],
      source: { kind: 'user' },
    }))
    await rootA.whenIdle()
    await waitForCondition(() => (
      owner.lifeOverview(today, makeSignal()).promises.some(p => p.text === "I promise I'll walk outside for 20 minutes tomorrow")
    ))

    // Verify physical SQLite commitments rows
    const checkDb = openCompanionCoreDb(dbPath)
    try {
      const rows = checkDb.withRead((_db, prepare) => (
        prepare("SELECT kind, status, text, source, session_id FROM commitments WHERE kind = 'promise' ORDER BY created_at ASC").all() as {
          kind: string
          status: string
          text: string
          source: string
          session_id: string | null
        }[]
      ), [])
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'promise',
          status: 'open',
          text: '我答应你今晚十一点前一定睡觉',
          source: DESKTOP_OWNER_PROMISE_SOURCE,
          session_id: null,
        }),
        expect.objectContaining({
          kind: 'promise',
          status: 'open',
          text: "I promise I'll walk outside for 20 minutes tomorrow",
          source: DESKTOP_OWNER_PROMISE_SOURCE,
          session_id: null,
        }),
        expect.objectContaining({
          kind: 'promise',
          status: 'open',
          text: '说好了一起整理相册',
          source: PET_OWNER_PROMISE_SOURCE,
          session_id: null,
        }),
      ]))
    } finally {
      checkDb.close()
    }

    // Verify cross-surface & cross-session visibility on BOTH desktop_owner_chat and pet_ephemeral_chat
    const overview = owner.lifeOverview(today, makeSignal())
    const desktopPromise = overview.promises.find(p => p.text === '我答应你今晚十一点前一定睡觉')
    const englishPromise = overview.promises.find(p => p.text === "I promise I'll walk outside for 20 minutes tomorrow")
    const petPromise = overview.promises.find(p => p.text === '说好了一起整理相册')
    expect(desktopPromise).toMatchObject({ source: DESKTOP_OWNER_PROMISE_SOURCE, conversation: '', status: 'pending' })
    expect(desktopPromise!.dueAt).toBeGreaterThan(0)
    expect(englishPromise).toMatchObject({ source: DESKTOP_OWNER_PROMISE_SOURCE, conversation: '', status: 'pending' })
    expect(petPromise).toMatchObject({ source: PET_OWNER_PROMISE_SOURCE, conversation: '', status: 'pending', dueAt: 0 })

    expect(isGlobalOwnerCrossSurfacePromise(desktopPromise!)).toBe(true)
    expect(isGlobalOwnerCrossSurfacePromise(englishPromise!)).toBe(true)
    expect(isGlobalOwnerCrossSurfacePromise(petPromise!)).toBe(true)
    expect(isCompanionPromiseVisible(desktopPromise!, 'another-session-id')).toBe(true)
    expect(isCompanionPromiseVisible(englishPromise!, 'another-session-id')).toBe(true)
    expect(isCompanionPromiseVisible(petPromise!, 'another-session-id')).toBe(true)

    // Model life projection (`projectLifeForModel`) in ANOTHER session surfaces ALL three globally
    const projectedForOther = projectLifeForModel(overview, 'another-session-id', today)
    expect(projectedForOther.promises.items.map(p => p.text)).toEqual(expect.arrayContaining([
      '我答应你今晚十一点前一定睡觉',
      "I promise I'll walk outside for 20 minutes tomorrow",
      '说好了一起整理相册',
    ]))
  })

  it('blocks false positives, incognito & workspace lenses, silent mode, promiseEnabled=false, and non-desktop/subagent sources', async () => {
    const home = await makeTempHome('avenlo-desktop-promise-guards-')
    vi.stubEnv('DSH_HOME', home)
    const today = localDay()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new RecordingChatAdapter())
    ctx.reflect.provide('avenloMemoryContext', {
      getSessionLens: (sessionId: string) => {
        if (sessionId === 'incognito-root') return 'incognito'
        if (sessionId === 'workspace-root') return 'workspace'
        return 'full'
      },
    })

    await mountAgentLoopTestHarness(ctx)
    const normalRoot = await createChatRootAgent(ctx, SessionId('normal-root'), { provider: 'mock', model: 'mock' })
    const incognitoRoot = await createChatRootAgent(ctx, SessionId('incognito-root'), { provider: 'mock', model: 'mock' })
    const workspaceRoot = await createChatRootAgent(ctx, SessionId('workspace-root'), { provider: 'mock', model: 'mock' })
    const subHandle = await ctx.agents.create({
      sessionId: SessionId('sub-child-1'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: normalRoot.session.id },
    })
    cleanups.push(() => subHandle.dispose())

    const owner = asOwner(ctx)
    const send = async (
      agent: typeof normalRoot,
      text: string,
      source: Parameters<typeof createUserMessage>[0]['source'] = { kind: 'user' },
    ): Promise<void> => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
      await agent.whenIdle()
    }

    // 1. False-positive messages on normal root
    await send(normalRoot, '我答应你明天早睡好不好？')
    await send(normalRoot, '我不答应你明天早起')
    await send(normalRoot, '我保证换掉 sk-test-1234567890abcdef')
    await send(normalRoot, '```ts\n// 我答应你明天重构\nconst a = 1\n```')
    await send(normalRoot, '说好了！')

    // 2. Incognito & workspace-isolated sessions MUST NOT leak global cross-surface promises
    await send(incognitoRoot, '我答应你无痕会话里明天早睡')
    expect(await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'incognito-root',
      text: '我答应你无痕直调也不应落盘',
    })).toBe(false)
    await send(workspaceRoot, '我答应你工作区隔离会话里明天早睡')
    expect(await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'workspace-root',
      text: '我答应你工作区隔离直调也不应落盘',
    })).toBe(false)

    // 3. Non-desktop / non-human / subagent sources
    const qqBridgeSource: { readonly kind: 'user'; readonly origin: 'avenlo-qq-owner'; readonly qqMessageId: string } = {
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-msg-99',
    }
    const skydiveSource: { readonly kind: 'user'; readonly skydiveContinuation: true } = {
      kind: 'user',
      skydiveContinuation: true,
    }
    const voiceFinalSource: { readonly kind: 'user'; readonly form: 'voice-final'; readonly callToken: string; readonly transcriptId: string } = {
      kind: 'user',
      form: 'voice-final',
      callToken: 'call-tok-1',
      transcriptId: 'tx-1',
    }
    await send(normalRoot, '我答应你 QQ 桥接消息不要重复捕获', qqBridgeSource)
    await send(normalRoot, '我答应你 Skydive 续步不要捕获', skydiveSource)
    await send(normalRoot, '我答应你语音转写不要重复捕获', voiceFinalSource)
    await send(normalRoot, '我答应你内部生成指令不要捕获', {
      kind: 'avenlo-companion-generation',
      requestId: 'gen-1',
      purpose: 'generation',
    })
    await send(subHandle.agent, '我答应你子代理里明天早睡')

    // 4. Silent mode
    await ctx.avenloCompanion.setSilent?.(true, makeSignal())
    await send(normalRoot, '我答应你静默期间按时睡觉')
    expect(await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'normal-root',
      text: '我答应你静默直调按时睡觉',
    })).toBe(false)
    await ctx.avenloCompanion.setSilent?.(false, makeSignal())

    // 5. promiseEnabled: false
    const currentSettings = owner.lifeOverview(today, makeSignal()).settings
    await owner.applyLife({ kind: 'settings', settings: { ...currentSettings, promiseEnabled: false } }, makeSignal())
    await send(normalRoot, '我答应你关闭承诺开关后也明天早睡')
    expect(await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'normal-root',
      text: '我答应你关闭承诺开关后直调也明天早睡',
    })).toBe(false)

    // Allow any microtasks/serialized store ops to settle
    await new Promise(r => setTimeout(r, 80))
    expect(owner.lifeOverview(today, makeSignal()).promises).toEqual([])
  })

  it('deduplicates repeated promises and blocks resurrection via commitment_tombstones after done or missed', async () => {
    const home = await makeTempHome('avenlo-desktop-promise-tombstone-')
    vi.stubEnv('DSH_HOME', home)
    const today = localDay()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    ctx.llm.registerAdapter(['mock'], new RecordingChatAdapter())

    await mountAgentLoopTestHarness(ctx)
    const root = await createChatRootAgent(ctx, SessionId('desktop-tombstone-root'), { provider: 'mock', model: 'mock' })
    const owner = asOwner(ctx)

    const sendPromise = async (text: string): Promise<void> => {
      root.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await root.whenIdle()
    }

    // 1. Send identical promise twice on desktop + once via pet recordOwnerChatPromise -> strictly 1 row
    await sendPromise('我答应你明天一定按时吃早饭')
    await waitForCondition(() => owner.lifeOverview(today, makeSignal()).promises.length === 1)
    await sendPromise('我答应你明天一定按时吃早饭')
    expect(await ctx.avenloCompanion.recordOwnerChatPromise?.({
      sessionId: 'avenlo-pet:main',
      text: '我答应你明天一定按时吃早饭',
      source: PET_OWNER_PROMISE_SOURCE,
    })).toBe(false)
    await new Promise(r => setTimeout(r, 60))
    const afterDup = owner.lifeOverview(today, makeSignal()).promises
    expect(afterDup).toHaveLength(1)
    const firstId = afterDup[0]!.id

    // 2. Mark promise 'done' -> writes commitment_tombstones -> re-sending MUST NOT resurrect
    await owner.applyLife({ kind: 'promise-status', id: firstId, status: 'done' }, makeSignal())
    await sendPromise('我答应你明天一定按时吃早饭')
    await new Promise(r => setTimeout(r, 60))
    const afterDone = owner.lifeOverview(today, makeSignal()).promises
    expect(afterDone).toHaveLength(1)
    expect(afterDone[0]).toMatchObject({ id: firstId, status: 'done' })

    // 3. Second promise marked 'missed' -> re-sending MUST NOT resurrect either
    await sendPromise('我保证今晚一定整理完书桌')
    await waitForCondition(() => owner.lifeOverview(today, makeSignal()).promises.length === 2)
    const second = owner.lifeOverview(today, makeSignal()).promises.find(p => p.text === '我保证今晚一定整理完书桌')!
    await owner.applyLife({ kind: 'promise-status', id: second.id, status: 'missed' }, makeSignal())
    await sendPromise('我保证今晚一定整理完书桌')
    await new Promise(r => setTimeout(r, 60))
    const afterMissed = owner.lifeOverview(today, makeSignal()).promises
    expect(afterMissed).toHaveLength(2)
    expect(afterMissed.find(p => p.id === second.id)?.status).toBe('missed')
  })

  it('scopes fallback desktop callId by sessionId when event.data.id is absent and truncates voice commitments surrogate-safely while updating lastDbStamp', async () => {
    const home = await makeTempHome('avenlo-promise-surrogate-callid-')
    const store = await CompanionStore.open(home)
    cleanups.push(async () => { store.dispose() })
    const today = localDay()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    // 1. Missing event.data.id -> fallback callId MUST include sessionId (`desktop:<sessionId>:<seq>`)
    const sig = makeSignal()
    const recordedEvents: number[] = []
    const dispatchNoIdEvent = (sessionId: string, seq: number, text: string) => {
      maybeCaptureDesktopOwnerPromise({
        ctx,
        store,
        session: { id: sessionId, header: {} },
        event: {
          seq,
          type: 'user/message',
          data: {
            id: '',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text }],
          },
        } as never,
        signal: sig,
        onRecorded: () => { recordedEvents.push(seq) },
      })
    }
    dispatchNoIdEvent('sess-alpha', 7, '我答应你明天去公园跑步')
    dispatchNoIdEvent('sess-beta', 7, '我保证后天整理好读书笔记')
    await waitForCondition(() => recordedEvents.length === 2)

    const overviewAfterFallback = store.lifeOverview(today)
    const alphaPromise = overviewAfterFallback.promises.find(p => p.text === '我答应你明天去公园跑步')
    const betaPromise = overviewAfterFallback.promises.find(p => p.text === '我保证后天整理好读书笔记')
    expect(alphaPromise?.callId).toBe('desktop:sess-alpha:7')
    expect(betaPromise?.callId).toBe('desktop:sess-beta:7')

    // 2. Surrogate-safe truncation in CompanionStore.recordVoiceCommitment + lastDbStamp sync
    const emojiPayload = `我答应你a${'🎉'.repeat(200)}`
    const recorded = await store.recordVoiceCommitment({
      sessionId: 'voice-surrogate-sess',
      callId: 'voice-surrogate-call-1',
      text: emojiPayload,
      at: Date.now(),
      source: 'avenlo-voice',
    }, sig)
    expect(recorded).toBe(true)

    const db: unknown = Reflect.get(store, 'db')
    const changeStamp = typeof db === 'object' && db !== null && 'getChangeStamp' in db && typeof db.getChangeStamp === 'function'
      ? (db.getChangeStamp as () => string)()
      : undefined
    expect(Reflect.get(store, 'lastDbStamp')).toBe(changeStamp)

    const emojiPromise = store.lifeOverview(today).promises.find(p => p.callId === 'voice-surrogate-call-1')
    expect(emojiPromise).toBeDefined()
    expect(emojiPromise!.text.length).toBeLessThanOrEqual(300)
    expect(emojiPromise!.text.isWellFormed()).toBe(true)
    expect(emojiPromise!.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
    expect(emojiPromise!.text).toBe(`我答应你a${'🎉'.repeat(147)}`)
    expect(() => encodeURIComponent(emojiPromise!.text)).not.toThrow()
  })

  it('infers local dueAt anchors, prioritizes dated promises over undated ones in ambientNow, and warms mood when kept', async () => {
    // 2026-11-11 is Wednesday
    const wedMorning = new Date(2026, 10, 11, 10, 0, 0, 0).getTime()
    const wedLateNight = new Date(2026, 10, 11, 22, 45, 0, 0).getTime()

    expect(inferPromiseDueAt('我保证今晚一定整理书桌', wedMorning))
      .toBe(new Date(2026, 10, 11, 23, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我保证今晚早点睡觉', wedLateNight))
      .toBe(wedLateNight + 2 * 3_600_000)
    expect(inferPromiseDueAt('我答应你今晚21:30前交稿', wedMorning))
      .toBe(new Date(2026, 10, 11, 21, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今晚九点半复盘', wedMorning))
      .toBe(new Date(2026, 10, 11, 21, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你明早按时吃早饭', wedMorning))
      .toBe(new Date(2026, 10, 12, 9, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你明晨七点半跑步', wedMorning))
      .toBe(new Date(2026, 10, 12, 7, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你明天写完报告', wedMorning))
      .toBe(new Date(2026, 10, 12, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你明天下午3点复盘', wedMorning))
      .toBe(new Date(2026, 10, 12, 15, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我保证后天把照片整理好', wedMorning))
      .toBe(new Date(2026, 10, 13, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我保证大后天一起看电影', wedMorning))
      .toBe(new Date(2026, 10, 14, 21, 0, 0, 0).getTime())
    // Wednesday 2026-11-11 -> Saturday is 2026-11-14, Sunday is 2026-11-15, next Monday is 2026-11-16, next Friday is 2026-11-20
    expect(inferPromiseDueAt('说好了周末去公园', wedMorning))
      .toBe(new Date(2026, 10, 14, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('说好了周六去逛展', wedMorning))
      .toBe(new Date(2026, 10, 14, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('说好了周日一起做饭', wedMorning))
      .toBe(new Date(2026, 10, 15, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('下周一一定把文档补齐', wedMorning))
      .toBe(new Date(2026, 10, 16, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('下周五18:00前提交总结', wedMorning))
      .toBe(new Date(2026, 10, 20, 18, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我发誓一定认真对待这件事', wedMorning)).toBe(0)
    // Non-clock "早一点" must not override tomorrow's default 21:00
    expect(inferPromiseDueAt('我答应你今天写完总结', wedMorning))
      .toBe(new Date(2026, 10, 11, 21, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今天下午3点提交', wedMorning))
      .toBe(new Date(2026, 10, 11, 15, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你明天早一点休息', wedMorning))
      .toBe(new Date(2026, 10, 12, 21, 0, 0, 0).getTime())

    // End-to-end store: two old undated promises must NOT crowd out tonight's dated promise;
    // explicit dueAt on recordVoicePromise is preserved; marking done warms mood + bumps moodRevision.
    vi.spyOn(Date, 'now').mockReturnValue(wedMorning)
    const home = await makeTempHome('avenlo-promise-lifecycle-')
    const store = await CompanionStore.open(join(home, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    const sig = makeSignal()

    await store.recordVoiceCommitment({
      sessionId: 'life-s1',
      text: '说好了一起整理旧书架',
      at: wedMorning - 10_000,
      source: DESKTOP_OWNER_PROMISE_SOURCE,
    }, sig)
    await store.recordVoiceCommitment({
      sessionId: 'life-s1',
      text: '说好了下次一起学吉他',
      at: wedMorning - 5_000,
      source: DESKTOP_OWNER_PROMISE_SOURCE,
    }, sig)
    await store.recordVoiceCommitment({
      sessionId: 'life-s1',
      text: '我答应你今晚十点前关电脑休息',
      at: wedMorning,
      source: DESKTOP_OWNER_PROMISE_SOURCE,
    }, sig)

    const explicitDueAt = new Date(2026, 10, 15, 21, 0, 0, 0).getTime()
    await store.recordVoiceCommitment({
      sessionId: 'avenlo-qq:owner_main',
      text: '我答应你这事一定办好',
      at: wedMorning,
      dueAt: explicitDueAt,
      source: 'qq_owner_dm',
    } as never, sig)

    const todayStr = localDay(wedMorning)
    const promises = store.lifeOverview(todayStr).promises
    const explicitDuePromise = promises.find(p => p.text === '我答应你这事一定办好')!
    expect(explicitDuePromise.dueAt).toBe(explicitDueAt)
    const tonightPromise = promises.find(p => p.text === '我答应你今晚十点前关电脑休息')!
    expect(tonightPromise.dueAt).toBe(new Date(2026, 10, 11, 22, 0, 0, 0).getTime())

    const ambient = store.ambientNow(undefined, wedMorning)
    expect(ambient.duePromises).toHaveLength(2)
    expect(ambient.duePromises[0]?.id).toBe(tonightPromise.id)

    const beforeMood = store.snapshot(undefined, wedMorning).mood
    const beforeMoodRev = store.contextRevisions().mood
    await store.applyLife({ kind: 'promise-status', id: tonightPromise.id, status: 'done' }, { human: true }, sig)
    const afterMood = store.snapshot(undefined, wedMorning).mood
    expect(afterMood.current.warmth).toBeCloseTo(Math.min(1, beforeMood.current.warmth + 0.08), 5)
    expect(afterMood.current.calm).toBeCloseTo(Math.min(1, beforeMood.current.calm + 0.05), 5)
    expect(store.contextRevisions().mood).toBe(beforeMoodRev + 1)

    // Re-applying 'done' to an already-done promise does not double-boost mood
    await store.applyLife({ kind: 'promise-status', id: tonightPromise.id, status: 'done' }, { human: true }, sig)
    expect(store.snapshot(undefined, wedMorning).mood.current.warmth).toBeCloseTo(afterMood.current.warmth, 5)
  })

  it('[Post-Arch Fix 4] rolls forward after-midnight 今晚/今夜 hours (0:xx-4:xx) when today target is already in the past', () => {
    const wedEvening = new Date(2026, 10, 11, 21, 0, 0, 0).getTime()
    const wedAfterMidnight = new Date(2026, 10, 11, 0, 15, 0, 0).getTime()

    // At 21:00 -> after-midnight hours 0:xx..4:xx roll forward to tomorrow
    expect(inferPromiseDueAt('我答应你今晚1点睡', wedEvening))
      .toBe(new Date(2026, 10, 12, 1, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今晚0:30一定早点睡', wedEvening))
      .toBe(new Date(2026, 10, 12, 0, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我保证今夜两点半前躺下', wedEvening))
      .toBe(new Date(2026, 10, 12, 2, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今晚一点睡', wedEvening))
      .toBe(new Date(2026, 10, 12, 1, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今天晚上4:15前提交', wedEvening))
      .toBe(new Date(2026, 10, 12, 4, 15, 0, 0).getTime())

    // Evening hours (>= 5 -> 17:00..23:59) remain on the same calendar day
    expect(inferPromiseDueAt('我答应你今晚21:30前交稿', wedEvening))
      .toBe(new Date(2026, 10, 11, 21, 30, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今晚八点前吃饭', wedEvening))
      .toBe(new Date(2026, 10, 11, 20, 0, 0, 0).getTime())

    // Already after midnight (00:15) -> 00:30 and 01:00 are still in the future today, do NOT roll forward 24h
    expect(inferPromiseDueAt('我答应你今晚1点睡', wedAfterMidnight))
      .toBe(new Date(2026, 10, 11, 1, 0, 0, 0).getTime())
    expect(inferPromiseDueAt('我答应你今晚0:30一定早点睡', wedAfterMidnight))
      .toBe(new Date(2026, 10, 11, 0, 30, 0, 0).getTime())

    // Non-clock "晚一点" remains ignored so tomorrow default 21:00 is preserved
    expect(inferPromiseDueAt('我答应你明天晚一点休息', wedEvening))
      .toBe(new Date(2026, 10, 12, 21, 0, 0, 0).getTime())
  })

  it('[Post-Arch Fix 5] uses transactional previousPromiseStatus to prevent cross-instance double mood boost and syncs lifeRevision/lastDbStamp in finally if commitMood throws', async () => {
    const fixedNow = new Date(2026, 10, 11, 14, 0, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const home = await makeTempHome('avenlo-fix5-promise-tx-')
    const dbPath = join(home, 'avenlo-core.sqlite')
    const storeA = await CompanionStore.open(dbPath)
    const storeB = await CompanionStore.open(dbPath)
    cleanups.push(async () => { storeA.dispose(); storeB.dispose() })
    const sig = makeSignal()
    const todayStr = localDay(fixedNow)

    // 5a. Two instances both cache promise as 'pending'; storeB marks 'done' first, then stale storeA marks 'done' -> NO double mood boost
    await storeA.applyLife({ kind: 'promise', text: '跨进程幂等兑现的约定' }, { human: true }, sig)
    const storeC = await CompanionStore.open(dbPath)
    cleanups.push(async () => { storeC.dispose() })
    const promiseId = storeA.lifeOverview(todayStr).promises[0]!.id
    expect(storeC.lifeOverview(todayStr).promises.find(p => p.id === promiseId)?.status).toBe('pending')

    await storeC.applyLife({ kind: 'promise-status', id: promiseId, status: 'done' }, { human: true }, sig)
    const moodAfterFirstDone = storeC.snapshot(undefined, fixedNow).mood.current
    const storeAMoodRevBefore = storeA.contextRevisions().mood

    // storeA still has stale in-memory status === 'pending', but SQLite inside withImmediateTx has previousPromiseStatus === 'done'
    await storeA.applyLife({ kind: 'promise-status', id: promiseId, status: 'done' }, { human: true }, sig)
    expect(storeA.contextRevisions().mood).toBe(storeAMoodRevBefore)
    const storeCheck = await CompanionStore.open(dbPath)
    cleanups.push(async () => { storeCheck.dispose() })
    expect(storeCheck.snapshot(undefined, fixedNow).mood.current.warmth).toBeCloseTo(moodAfterFirstDone.warmth, 5)
    expect(storeCheck.snapshot(undefined, fixedNow).mood.current.calm).toBeCloseTo(moodAfterFirstDone.calm, 5)

    // 5b. If commitMood throws AFTER life.apply commits (e.g. signal aborts right after commit),
    // lifeRevision & lastDbStamp MUST still update in finally.
    await storeB.applyLife({ kind: 'promise', text: '提交后心情写入中断也要同步水位线' }, { human: true }, sig)
    const secondPromiseId = storeB.lifeOverview(todayStr).promises.find(p => p.text === '提交后心情写入中断也要同步水位线')!.id
    const beforeLifeRev = storeB.contextRevisions().life
    const abortCtrl = new AbortController()
    const dbRef: unknown = Reflect.get(storeB, 'db')
    expect(typeof dbRef === 'object' && dbRef !== null && 'subscribeDomainChanged' in dbRef && 'getChangeStamp' in dbRef).toBe(true)
    const dbPort = dbRef as {
      subscribeDomainChanged: (fn: (event: { readonly domain: string }) => void) => () => void
      getChangeStamp: () => string
    }
    const unsub = dbPort.subscribeDomainChanged((event) => {
      if (event.domain === 'commitments') {
        unsub()
        abortCtrl.abort(new Error('abort before commitMood'))
      }
    })

    await expect(
      storeB.applyLife({ kind: 'promise-status', id: secondPromiseId, status: 'done' }, { human: true }, abortCtrl.signal),
    ).rejects.toThrow()
    expect(storeB.lifeOverview(todayStr).promises.find(p => p.id === secondPromiseId)?.status).toBe('done')
    expect(storeB.contextRevisions().life).toBe(beforeLifeRev + 1)
    expect(Reflect.get(storeB, 'lastDbStamp')).toBe(dbPort.getChangeStamp())
  })

  it('[R4 P0-1] preserves humanPromiseTurns across same-turn runtime-context auxiliary user/message so desktop assistant promises are captured', async () => {
    class AssistantPromiseAdapter extends LlmAdapter {
      nextReply = '我答应你明天早上八点准时提醒你背单词'
      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: this.nextReply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const home = await makeTempHome('avenlo-desktop-aux-promise-')
    vi.stubEnv('DSH_HOME', home)
    const today = localDay()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    // Keep runtime-context enabled so harness appends auxiliary runtime-context user/message in the same turn
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: true } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const adapter = new AssistantPromiseAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)

    const root = await createChatRootAgent(ctx, SessionId('desktop-aux-promise-root'), { provider: 'mock', model: 'mock' })
    const owner = asOwner(ctx)

    // 1. Human desktop message followed in-turn by runtime-context auxiliary user/message -> assistant promise MUST be captured
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '明天背单词怕睡过头' }],
      source: { kind: 'user' },
    }))
    await root.whenIdle()
    await waitForCondition(() => (
      owner.lifeOverview(today, makeSignal()).promises.some(p => p.text === '我答应你明天早上八点准时提醒你背单词')
    ))

    // 2. Non-auxiliary non-desktop user/message (e.g. QQ bridge) MUST clear humanPromiseTurns so assistant reply is NOT captured
    adapter.nextReply = '我答应你后天提醒你寄快递'
    root.followup(createUserMessage({
      content: [{ type: 'text', text: 'QQ 桥接转述消息' }],
      source: { kind: 'user', origin: 'avenlo-qq-owner', qqMessageId: 'qq-aux-guard-1' } as never,
    }))
    await root.whenIdle()
    await new Promise(r => setTimeout(r, 80))
    expect(owner.lifeOverview(today, makeSignal()).promises.some(p => p.text === '我答应你后天提醒你寄快递')).toBe(false)
  })

  it('[R2 P0] clears stale 一起兑现了约定 mood reason when reverting or deleting the last fulfilled promise, while preserving non-stale mood and remaining fulfilled promises', async () => {
    const fixedNow = new Date(2026, 10, 11, 15, 0, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const home = await makeTempHome('avenlo-promise-mood-stale-')
    const store = await CompanionStore.open(join(home, 'avenlo-core.sqlite'))
    cleanups.push(async () => { store.dispose() })
    const sig = makeSignal()
    const todayStr = localDay(fixedNow)
    const neutralReason = store.snapshot(undefined, fixedNow).mood.reason

    // 1. Complete a promise -> mood.reason becomes '一起兑现了约定'; revert to 'pending' -> clears back to neutral reason
    await store.applyLife({ kind: 'promise', text: '今晚按时复盘' }, { human: true }, sig)
    const p1Id = store.lifeOverview(todayStr).promises[0]!.id
    const baselineWarmth = store.snapshot(undefined, fixedNow).mood.current.warmth
    await store.applyLife({ kind: 'promise-status', id: p1Id, status: 'done' }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe('一起兑现了约定')
    expect(store.lifeHeroSnapshot(undefined, fixedNow).relationship.milestones.find(m => m.id === 'first-promise-kept')?.achieved).toBe(true)

    const revBeforeUndo = store.contextRevisions().mood
    await store.applyLife({ kind: 'promise-status', id: p1Id, status: 'pending' }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe(neutralReason)
    expect(store.snapshot(undefined, fixedNow).mood.current.warmth).toBeCloseTo(baselineWarmth, 5)
    expect(store.contextRevisions().mood).toBe(revBeforeUndo + 1)
    expect(store.lifeHeroSnapshot(undefined, fixedNow).relationship.milestones.find(m => m.id === 'first-promise-kept')?.achieved).toBe(false)

    // 2. Complete two promises -> deleting one preserves reason; deleting the last clears reason
    await store.applyLife({ kind: 'promise', text: '明天早起散步' }, { human: true }, sig)
    const p2Id = store.lifeOverview(todayStr).promises.find(p => p.text === '明天早起散步')!.id
    await store.applyLife({ kind: 'promise-status', id: p1Id, status: 'done' }, { human: true }, sig)
    await store.applyLife({ kind: 'promise-status', id: p2Id, status: 'done' }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe('一起兑现了约定')

    await store.applyLife({ kind: 'promise-remove', id: p1Id }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe('一起兑现了约定')

    await store.applyLife({ kind: 'promise-remove', id: p2Id }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe(neutralReason)

    // 3. If mood reason was overwritten by another event, deleting the last fulfilled promise must NOT overwrite it
    const sessId = SessionId('mood-preserve-sess')
    await store.attachSession(sessId)
    await store.applyLife({ kind: 'promise', text: '周末一起做饭' }, { human: true }, sig)
    const p3Id = store.lifeOverview(todayStr).promises.find(p => p.text === '周末一起做饭')!.id
    await store.applyLife({ kind: 'promise-status', id: p3Id, status: 'done' }, { human: true }, sig)
    await store.setMood(sessId, { label: '开心', reason: '刚解决了一个难题', deltas: { energy: 0.1 } }, sig)
    await store.applyLife({ kind: 'promise-remove', id: p3Id }, { human: true }, sig)
    expect(store.snapshot(undefined, fixedNow).mood.reason).toBe('刚解决了一个难题')
  })
})
