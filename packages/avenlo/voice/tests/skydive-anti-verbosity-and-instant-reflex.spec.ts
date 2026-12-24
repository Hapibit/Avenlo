import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ALIYUN_DESKTOP_ACTION_TOOL, ALIYUN_TOOL_NAME } from '../src/aliyun/protocol.js'
import { LiveCallRegistry } from '../src/controller.js'
import { SpokenPlaybackCoordinator } from '../src/controller-spoken.js'
import { SKYDIVE_WORKER_HANDOFF_PREFACE } from '../src/handoff.js'
import * as voicePlugin from '../src/index.js'
import {
  renderAgentFinalMessage,
  renderLiveInstructions,
  renderSkydiveAgentFinalMessage,
  SKYDIVE_BASE_INSTRUCTIONS_TEMPLATE,
  SKYDIVE_LIVE_INSTRUCTIONS,
} from '../src/prompts.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.js'
import {
  classifySkydiveInstantKeyOrScroll,
  shouldSpeakSkydiveToolReply,
} from '../src/skydive-reflex.js'
import { createTestAgent, provideOwnerAdmission } from './test-doubles.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve()
}

describe('Skydive natural anti-verbosity', () => {
  it('balances quiet routine execution with natural companion answers without rigid 15-char chokes', () => {
    expect(SKYDIVE_BASE_INSTRUCTIONS_TEMPLATE).not.toContain('<= 15 Chinese characters')
    expect(SKYDIVE_BASE_INSTRUCTIONS_TEMPLATE).not.toContain('COMPLETELY SILENT')
    expect(SKYDIVE_LIVE_INSTRUCTIONS).not.toContain('<= 15 Chinese characters')
    expect(SKYDIVE_LIVE_INSTRUCTIONS).toContain('Skip speaking (stay quiet) for routine single-step actions')
    expect(SKYDIVE_LIVE_INSTRUCTIONS).toContain('还有什么需要吗')
    expect(SKYDIVE_WORKER_HANDOFF_PREFACE).toContain('"好了"')
    expect(SKYDIVE_WORKER_HANDOFF_PREFACE).not.toContain('<= 15 Chinese characters')

    const skydiveFinal = renderSkydiveAgentFinalMessage('游戏结束')
    expect(skydiveFinal).not.toContain('<= 15 Chinese characters')
    expect(skydiveFinal).toContain('zero filler')
    expect(skydiveFinal).toContain('游戏结束')
    expect(renderAgentFinalMessage('游戏结束', { skydive: true })).toBe(skydiveFinal)
    expect(renderAgentFinalMessage('普通回复')).not.toBe(skydiveFinal)

    const rendered = renderLiveInstructions('', { skydive: true, shareScreen: true })
    expect(rendered).not.toContain('<companion>\n')
    expect(rendered).not.toContain('<memory>')
    expect(rendered).not.toContain('<recent_conversation>')
  })

  it('uses renderSkydiveAgentFinalMessage in SpokenPlaybackCoordinator when skydive or suppressRoutineSpeech is active', () => {
    const channels: Array<{ text: string; channel: string }> = []
    const coordinator = new SpokenPlaybackCoordinator({
      callId: 'c-anti-verbose',
      t0: Date.now(),
      provider: { kind: 'aliyun', callId: 'c-anti-verbose', transport: 'aliyun-webrtc', sessionOwned: false } as never,
      agent: {} as never,
      isTerminated: () => false,
      syncSilentState: () => false,
      hasActiveWork: () => false,
      hasActiveDelegations: () => false,
      getPhase: () => 'listening',
      emitPhase: () => {},
      emitReplyTextOnly: () => {},
      getAudioSocket: () => undefined,
      detachAudio: () => {},
      fail: () => {},
      canStreamOwnedTurn: () => undefined,
      markSessionTurnWithTools: () => {},
      hasSessionTurnWithTools: () => true,
      markToolsDone: () => {},
      settleOwnedIdlePhase: () => {},
    })
    coordinator.coordinateDelegationTurnEnd({
      turn: 1,
      reasonKind: 'completed',
      usedTools: true,
      skydive: true,
      suppressRoutineSpeech: true,
      trace: undefined,
      results: [
        { liveId: 'd-routine', text: '已向下滚动。' },
        { liveId: 'd-answer', text: '当前有3条未读消息。' },
      ],
      receipts: [],
      spokenLogicalResults: new Set(),
      getDelegationGeneration: () => coordinator.speechCancellationGeneration,
      emitReceipt: () => {},
      fanout: (_ids, text, channel) => { channels.push({ text, channel }) },
    })
    expect(channels).toHaveLength(2)
    expect(channels[0]?.channel).toBe('commentary')
    expect(channels[1]?.channel).toBe('speakable')
    expect(channels[1]?.text).toContain('Skydive desktop control')
    expect(channels[1]?.text).toContain('当前有3条未读消息')
  })

  it('silences bare acks and trivial mechanical nav confirmations in shouldSpeakSkydiveToolReply while allowing natural completions, answers, milestones, errors, and questions', () => {
    for (const silent of [
      '',
      '   ',
      '好了',
      '好的。',
      'ok',
      '点击完成了',
      '操作完成',
      '操作完成了！',
      '点好了',
      '已向下滚动',
      '已翻到下一页',
      '已向左移动一步',
      'done',
      'scrolled down',
    ]) {
      expect(shouldSpeakSkydiveToolReply(silent), `must stay silent: ${silent}`).toBe(false)
    }

    for (const spoken of [
      '已打开记事本。',
      '已经帮你把消息发给小王了。',
      '应用已关闭。',
      '页面顶部显示当前状态为已连接。',
      '已打开记事本，里面写着明天十点开会。',
      '已合成 2048 方块',
      '游戏结束了',
      '目标已达成，停止操作。',
      '找不到这个按钮。',
      '打开微信失败',
      '当前窗口不支持自动操作',
      '需要你手动确认登录',
      '要继续吗？',
      'Failed to open Settings',
    ]) {
      expect(shouldSpeakSkydiveToolReply(spoken), `must speak: ${spoken}`).toBe(true)
    }
  })

  it('keeps lightweight companion name/tone in Skydive instructions while stripping simulated cabin routines, memory, and chat history', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-nopersona-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)

    const seenInstructions: Array<{ skydive: boolean; instructions: string }> = []
    const built = createTestAgent('sess-persona-check')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    cleanups.push(() => built.ctx.fiber.dispose())
    provideOwnerAdmission(ctx)

    // Spy on LiveCallRegistry.prototype.start to inspect the instructions builder wired by apply(ctx).
    let capturedBuilder: ((sessionId: string, options?: { readonly skydive?: boolean }) => string | Promise<string>) | undefined
    const origRegister = vi.spyOn(LiveCallRegistry.prototype, 'start')
    ctx.provide('agents', { roots: () => [built.agent] } as never)
    ctx.provide('commands', { register: () => () => {} } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('avenloCompanion', {
      snapshotFor: () => ({
        persona: { name: '小鲸鱼', description: '喜欢在虚拟小屋煮茶聊天的搭子' },
        ambientNow: () => ({ activity: '在虚拟小屋泡茶', location: '书房' }),
      }),
      ambientNow: () => ({ activity: '在虚拟小屋泡茶', location: '书房' }),
    } as never)
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '- 用户喜欢喝美式咖啡',
    } as never)

    // Capture the LiveCallRegistry instance via routes registration spy isn't needed; call instructions directly through prototype hook.
    const routesMod = await import('../src/routes.js')
    vi.spyOn(routesMod, 'registerLiveVoiceRoutes').mockImplementation((_ctx, registry) => {
      const opts = Reflect.get(registry, 'opts') as {
        instructions?: (sessionId: string, options?: { readonly skydive?: boolean }) => string | Promise<string>
      }
      capturedBuilder = opts.instructions
    })

    await ctx.plugin(voicePlugin)
    origRegister.mockRestore()
    expect(capturedBuilder).toBeTypeOf('function')

    const normalPrompt = await capturedBuilder!('sess-persona-check')
    const skydivePrompt = await capturedBuilder!('sess-persona-check', { skydive: true })
    seenInstructions.push({ skydive: false, instructions: normalPrompt }, { skydive: true, instructions: skydivePrompt })

    expect(normalPrompt).toContain('<companion>')
    expect(normalPrompt).toContain('小鲸鱼')
    expect(normalPrompt).toContain('<memory>')
    expect(normalPrompt).toContain('美式咖啡')

    expect(skydivePrompt).toContain('<companion>')
    expect(skydivePrompt).toContain('小鲸鱼')
    expect(skydivePrompt).not.toContain('Now (simulated)')
    expect(skydivePrompt).not.toContain('在虚拟小屋泡茶')
    expect(skydivePrompt).not.toContain('<memory>')
    expect(skydivePrompt).not.toContain('美式咖啡')
    expect(skydivePrompt).not.toContain('<recent_conversation>')
    expect(skydivePrompt).toContain('<skydive-desktop-control>')
  })
})

describe('Skydive instant local_reflex fast-path & Omni already_claimed dedup', () => {
  it('classifies ONLY ultra-safe directional/page/scroll/Esc utterances in classifySkydiveInstantKeyOrScroll', () => {
    expect(classifySkydiveInstantKeyOrScroll('上')).toEqual({ kind: 'key', key: 'ArrowUp', label: '上' })
    expect(classifySkydiveInstantKeyOrScroll('往下')).toEqual({ kind: 'key', key: 'ArrowDown', label: '下' })
    expect(classifySkydiveInstantKeyOrScroll('往左按')).toEqual({ kind: 'key', key: 'ArrowLeft', label: '左' })
    expect(classifySkydiveInstantKeyOrScroll('right')).toEqual({ kind: 'key', key: 'ArrowRight', label: '右' })
    expect(classifySkydiveInstantKeyOrScroll('下一页')).toEqual({ kind: 'key', key: 'PageDown', label: '下一页' })
    expect(classifySkydiveInstantKeyOrScroll('上一页')).toEqual({ kind: 'key', key: 'PageUp', label: '上一页' })
    expect(classifySkydiveInstantKeyOrScroll('Esc')).toEqual({ kind: 'key', key: 'Escape', label: 'Esc' })
    expect(classifySkydiveInstantKeyOrScroll('往下滚')).toEqual({ kind: 'scroll', deltaY: -4, label: '向下滚动' })
    expect(classifySkydiveInstantKeyOrScroll('向上滚动')).toEqual({ kind: 'scroll', deltaY: 4, label: '向上滚动' })
    expect(classifySkydiveInstantKeyOrScroll('scroll down')).toEqual({ kind: 'scroll', deltaY: -4, label: '向下滚动' })

    for (const rejected of [
      '打开记事本',
      '点击设置',
      '上？',
      '往下滚？',
      '别按上',
      '不要往下滚',
      '不要按上，按一下下',
      '回车',
      'Enter',
      'Space',
      'Delete',
      '撤回',
      '停',
      '帮我看看屏幕上写了什么',
      '先往下滚再打开记事本',
    ]) {
      expect(classifySkydiveInstantKeyOrScroll(rejected), `must reject: ${rejected}`).toBeUndefined()
    }
  })

  it('claims local_reflex immediately on directional/scroll ASR final, deduplicates both early and late Omni tool calls, and keeps open/click Omni-led', async () => {
    const built = createTestAgent('sess-instant-reflex')
    const hostCtx = new Context()
    cleanups.push(() => built.ctx.fiber.dispose())
    cleanups.push(() => hostCtx.fiber.dispose())

    let epoch = 1
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, verified: true }))
    const traces: Array<{ stage: string; route?: string; reason?: string }> = []
    hostCtx.on('avenlo/skydive-trace', (ev) => {
      traces.push({ stage: ev.stage, ...(ev.route ? { route: ev.route } : {}), ...(ev.reason ? { reason: ev.reason } : {}) })
    })
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: true, category: 'coding', paused: false, continuousCategoryMs: 0 }),
      currentSkydiveControlEpoch: () => epoch,
      dispatchSkydiveReflexKey,
      prewarmSkydivePerception: vi.fn(),
      releaseSkydiveLease: vi.fn(),
    } as never)

    let events!: VoiceProviderEvents
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        events = ev
        return {
          kind: 'aliyun',
          callId: 'call-instant-reflex',
          transport: 'aliyun-webrtc',
          sessionOwned: false,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech,
          close: async () => {},
        }
      },
    }

    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 300 })
    const call = await registry.start({ sessionId: 'sess-instant-reflex', skydive: true })
    cleanups.push(() => call.close())

    // 1. ASR final arrives FIRST for "往下滚" -> executes immediately via local_reflex; late Omni tool call rejected with already_claimed.
    events.onEvent({ type: 'user.speech.started', itemId: 'u-scroll' })
    events.onSpeechStopped?.('u-scroll')
    events.onFinalTranscript?.('u-scroll', '往下滚')
    await flushMicrotasks()
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)
    expect(dispatchSkydiveReflexKey).toHaveBeenLastCalledWith(
      'sess-instant-reflex',
      expect.objectContaining({ kind: 'scroll', deltaY: -4, label: '向下滚动' }),
    )
    expect(traces.some(t => t.stage === 'route' && t.route === 'local_reflex' && t.reason === 'scroll')).toBe(true)
    expect(cancelSpeech).toHaveBeenCalled()

    const lateOmni = await events.onSkydiveToolCall?.({
      callId: 'tc-late-scroll',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"scroll","direction":"down"}',
      speechItemId: 'u-scroll',
    })
    expect(lateOmni).toEqual({ output: '{"status":"rejected","reason":"already_claimed"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1)

    // 2. Omni tool call arrives BEFORE ASR final for "下一页" -> waiter wakes on ASR final and rejects already_claimed (zero double action!).
    events.onEvent({ type: 'user.speech.started', itemId: 'u-pgdn' })
    const earlyOmniPromise = events.onSkydiveToolCall?.({
      callId: 'tc-early-pgdn',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"key","key":"PageDown"}',
      speechItemId: 'u-pgdn',
    })
    events.onFinalTranscript?.('u-pgdn', '下一页')
    await flushMicrotasks()
    await expect(earlyOmniPromise).resolves.toEqual({
      output: '{"status":"rejected","reason":"already_claimed"}',
      continue: false,
    })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2)
    expect(dispatchSkydiveReflexKey).toHaveBeenLastCalledWith(
      'sess-instant-reflex',
      expect.objectContaining({ kind: 'key', key: 'PageDown', label: '下一页' }),
    )

    // 3. Open & click remain 100% Omni-led (zero local_reflex dispatch).
    events.onEvent({ type: 'user.speech.started', itemId: 'u-open' })
    events.onSpeechStopped?.('u-open')
    events.onFinalTranscript?.('u-open', '打开记事本')
    await flushMicrotasks()
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(2)
    const openRes = await events.onSkydiveToolCall?.({
      callId: 'tc-open',
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      args: '{"action":"open","name":"记事本"}',
      speechItemId: 'u-open',
    })
    expect(openRes).toEqual({ output: '{"status":"verified"}', continue: false })
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(3)

    // 4. Stale controlEpoch after hard-revoke blocks instant local_reflex with zero OS input.
    events.onEvent({ type: 'user.speech.started', itemId: 'u-stale-key' })
    epoch = 2
    events.onFinalTranscript?.('u-stale-key', '上')
    await flushMicrotasks()
    expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(3)
    const staleOmni = await events.onSkydiveToolCall?.({
      callId: 'tc-stale-key',
      name: ALIYUN_TOOL_NAME,
      args: '{"text":"上"}',
      speechItemId: 'u-stale-key',
    })
    expect(JSON.parse(staleOmni?.output ?? '{}')).toMatchObject({ status: 'rejected', reason: 'interrupted' })
    expect(built.followup).not.toHaveBeenCalled()
  })
})
