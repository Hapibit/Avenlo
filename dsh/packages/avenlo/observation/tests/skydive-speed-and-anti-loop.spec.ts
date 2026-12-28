import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { resolveBatchOrSingleRaw } from '../src/control-resolve.ts'
import * as observation from './_test-barrel.ts'
import { recordSkydiveVerifyOutcome } from '../src/skydive-policy.ts'
import {
  ObservationGuardStore,
  resolvePostActionDiagnosticHint,
  SKYDIVE_UNCHANGED_LOOP_THRESHOLD,
} from '../src/tools-verify.ts'
import type {
  ExtendedActionDispatchOptions,
  ObservationAction,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  RoiDiffResult,
} from '../src/types.ts'
import { bindVoiceHandoff } from './skydive-voice-fixture.ts'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

const STATIC_ROI_DIFF: RoiDiffResult = {
  changed: false,
  mad: 0.0005,
  changedRatio: 0,
  captureMs: 2,
  roiBounds: { left: 0, top: 0, width: 128, height: 128 },
  fallbackUsed: false,
}

class VisionRecorder extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  beforeReply?: (call: number) => Promise<void>
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    await this.beforeReply?.(this.calls.length)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好了' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeLuma(value: number): Uint8Array {
  return new Uint8Array(64 * 36).fill(value)
}

function makeRoiLuma(value: number): Uint8Array {
  return new Uint8Array(128 * 128).fill(value)
}

function systemText(call: GenerateOptions): string {
  return JSON.stringify(call.messages.filter(message => message.role === 'system').at(-1)?.content ?? [])
}

function skydiveMessage(text = '点一下按钮') {
  return createUserMessage({
    source: { kind: 'avenlo-voice', skydive: true, callToken: 'speed-tok-1', transcriptId: 'speed-tr-1' },
    content: [{ type: 'text', text }],
  })
}

function parseActReceipt(res: { readonly content: readonly unknown[] }): {
  readonly receipt: ObservationControlReceipt
  readonly hasImage: boolean
} {
  let receiptText = '{}'
  let hasImage = false
  for (const block of res.content) {
    if (typeof block !== 'object' || block === null) continue
    const rec = block as { readonly type?: unknown; readonly text?: unknown }
    if (rec.type === 'text' && typeof rec.text === 'string') receiptText = rec.text
    if (rec.type === 'image') hasImage = true
  }
  return { receipt: JSON.parse(receiptText) as ObservationControlReceipt, hasImage }
}

async function createSkydiveLoopFixture() {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-speed-'))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  new LocalAttachmentStore(ctx, { dshHome: home })
  await ctx.plugin(PluginState)

  let thumbValue = 80
  let roiValue = 80
  let frameVersion = 0
  let toggleChangeOnAction = false

  const runAction = async (
    action: ObservationAction,
    options?: ExtendedActionDispatchOptions,
  ) => {
    const actionX = 'x' in action && typeof action.x === 'number' ? action.x : 64
    const actionY = 'y' in action && typeof action.y === 'number' ? action.y : 64
    const preRoi = options?.capturePreClickRoi === true
      ? {
        preClickRoiLumaBase64: Buffer.from(makeRoiLuma(roiValue)).toString('base64'),
        preClickRoiLeft: 0,
        preClickRoiTop: 0,
        preClickRoiWidth: 128,
        preClickRoiHeight: 128,
        preClickRoiCaptureMs: 1,
        preClickRoiX: actionX,
        preClickRoiY: actionY,
      }
      : {}
    if (toggleChangeOnAction) {
      thumbValue = thumbValue === 80 ? 220 : 80
      roiValue = roiValue === 80 ? 220 : 80
      frameVersion += 1
    }
    return { performed: action.kind, fastMouse: true, deliveryMode: 'foreground', ...preRoi }
  }
  const performAction = vi.fn(
    (action: ObservationAction, _signal: AbortSignal, options?: ExtendedActionDispatchOptions) => runAction(action, options),
  )
  const performExtendedAction = Object.assign(
    vi.fn((action: ObservationAtomicAction, options: ExtendedActionDispatchOptions, _signal: AbortSignal) => runAction(action, options)),
    { verifiedPointer: true as const },
  )
  const backend: ObservationBackend & Record<string, unknown> = {
    listWindows: async () => [{ id: 100, processName: 'app.exe', title: 'Demo App', windowId: '100', isForeground: true }],
    inspectScreen: async () => {
      const png = new Uint8Array(TINY_PNG)
      png[png.length - 1] = (0x82 + frameVersion) & 0xff
      return {
        target: 'screen',
        windows: [{ id: 100, processName: 'app.exe', title: 'Demo App', windowId: '100', isForeground: true }],
        activeWindow: { id: 100, processName: 'app.exe', title: 'Demo App', windowId: '100', isForeground: true },
        screenshotPng: png,
        captureGeometry: {
          captureLeft: 0, captureTop: 0, cropWidth: 1280, cropHeight: 720, outputWidth: 1280, outputHeight: 720,
          capturedAt: new Date().toISOString(),
        },
      }
    },
    sampleWatchThumbnail: async () => ({ target: 'screen', luma64x36: makeLuma(thumbValue) }),
    sampleRoiGrayscale: async () => ({
      luma: makeRoiLuma(roiValue),
      roiBounds: { left: 0, top: 0, width: 128, height: 128 },
      captureMs: 1,
      fallbackUsed: false,
    }),
    performAction,
    performExtendedAction,
  }
  ctx.provide('avenloObservationBackend', backend)

  const recorder = new VisionRecorder()
  ctx.llm.registerAdapter(['mock'], recorder)
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
    id: 'mock',
    inputModalities: ['text', 'image'],
  } as never)

  bindVoiceHandoff(ctx)
  await ctx.plugin(observation, { enableControl: true })
  const loop = await mountChatAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('skydive-speed-test'), { provider: 'mock', model: 'mock' })
  const pulse = ctx.get('avenloDesktopPulse') as {
    beginSkydiveCall: (sid: string, startedAtMs?: number, options?: { readonly shareScreen?: boolean }) => void
  }
  pulse.beginSkydiveCall(String(agent.session.id), Date.now(), { shareScreen: true })

  let calls = 0
  const execute = (name: string, args: Record<string, unknown> = {}) => executeSingleTool(ctx, {
    name,
    callId: ToolCallId(`speed-call-${++calls}`),
    arguments: args,
    agent,
    signal: new AbortController().signal,
  })
  return {
    ctx,
    agent,
    recorder,
    execute,
    setWillChange: (next: boolean) => { toggleChangeOnAction = next },
  }
}

describe('Skydive speed & anti-loop root-cause fixes', () => {
  it('does not push redundant avenlo_observe_screen calls when a fused post-action screenshot is attached', () => {
    const clickHint = resolvePostActionDiagnosticHint({
      actionKind: 'click',
      skydive: true,
      targetLabel: 'screen',
      coordinateSpace: 'image',
      hasCoordinates: true,
      usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001, roiDiff: STATIC_ROI_DIFF },
      hasFusedScreenshot: true,
    })
    expect(clickHint).toBeDefined()
    expect(clickHint).toContain('勿重复')
    expect(clickHint).toContain('已附带')
    expect(clickHint).toContain('快捷键')
    expect(clickHint).not.toContain('avenlo_observe_screen')
    expect(clickHint).not.toContain('include_ui_tree=true')
    expect(clickHint).not.toContain('invoke_element')

    const failedBatchHint = resolvePostActionDiagnosticHint({
      actionKind: 'batch',
      skydive: true,
      targetLabel: 'screen',
      coordinateSpace: 'screen',
      hasCoordinates: false,
      usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001 },
      failedStep: { stepIndex: 1, action: 'click', code: 'BACKEND_FAILED', error: 'miss' },
      hasFusedScreenshot: true,
    })
    expect(failedBatchHint).toBeDefined()
    expect(failedBatchHint).toContain('已附带')
    expect(failedBatchHint).not.toContain('include_ui_tree=true')
    expect(failedBatchHint).not.toContain('invoke_element')
    expect(failedBatchHint).not.toContain('avenlo_observe_screen')

    const missingShotHint = resolvePostActionDiagnosticHint({
      actionKind: 'click',
      skydive: true,
      targetLabel: 'screen',
      coordinateSpace: 'image',
      hasCoordinates: true,
      usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001, roiDiff: STATIC_ROI_DIFF },
      hasFusedScreenshot: false,
    })
    expect(missingShotHint).toContain('未附带截图')
    expect(missingShotHint).toContain('include_ui_tree=false')
    expect(missingShotHint).not.toContain('include_ui_tree=true')

    const nonSkydiveFusedHint = resolvePostActionDiagnosticHint({
      actionKind: 'click',
      skydive: false,
      targetLabel: 'Demo',
      coordinateSpace: 'image',
      hasCoordinates: true,
      usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001 },
      hasFusedScreenshot: true,
    })
    expect(nonSkydiveFusedHint).toContain('已附带')
    expect(nonSkydiveFusedHint).not.toContain('include_ui_tree=true')

    // Stale/missing element_id error on Skydive directs to image coordinates rather than include_ui_tree=true.
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    expect(() => resolveBatchOrSingleRaw(
      { captureStore, guardStore },
      SessionId('s-stale-el'),
      { action: 'click', target: 'screen', element_id: 'e9' },
      'screen',
      true,
    )).toThrow(/coordinate_space="image"/u)
    expect(() => resolveBatchOrSingleRaw(
      { captureStore, guardStore },
      SessionId('s-stale-el'),
      { action: 'click', target: 'screen', element_id: 'e9' },
      'screen',
      true,
    )).not.toThrow(/include_ui_tree=true/u)
  })

  it('emits anti-loop directive at >=2 consecutive unchanged Skydive actions and resets on changed and turn/end', async () => {
    expect(SKYDIVE_UNCHANGED_LOOP_THRESHOLD).toBe(2)
    const { ctx, agent, recorder, execute, setWillChange } = await createSkydiveLoopFixture()

    const turn1Receipts: Array<{ readonly receipt: ObservationControlReceipt; readonly hasImage: boolean }> = []
    const turn2Receipts: Array<{ readonly receipt: ObservationControlReceipt; readonly hasImage: boolean }> = []

    recorder.beforeReply = async (call) => {
      if (call === 1) {
        setWillChange(false)
        // 1st unchanged click (fused screenshot attached): no anti-loop directive yet, no observe_screen push.
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'click', target: 'screen', x: 300, y: 200,
        })))
        // 2nd consecutive unchanged action (press_key without ROI): triggers anti-loop directive!
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'press_key', target: 'screen', key: 'Enter',
        })))
        // 3rd consecutive unchanged batch: count rises to 3.
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'batch', target: 'screen', steps: [{ action: 'click', x: 300, y: 200 }],
        })))
        // 4th action produces a real visual change: resets consecutive counter to 0.
        setWillChange(true)
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'click', target: 'screen', x: 600, y: 400,
        })))
        // 5th action is unchanged again (count = 1 after reset): no anti-loop directive!
        setWillChange(false)
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'press_key', target: 'screen', key: 'Space',
        })))
        // Pure wait does NOT increment the unchanged streak.
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'wait', duration_ms: 50,
        })))
        // 6th mutating action (2nd unchanged after reset): triggers anti-loop directive again!
        turn1Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'press_key', target: 'screen', key: 'Space',
        })))
      } else if (call === 2) {
        // Fresh Turn 2 after turn/end: streak MUST have reset to 0!
        setWillChange(false)
        turn2Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'press_key', target: 'screen', key: 'Tab',
        })))
        turn2Receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
          action: 'click', target: 'screen', x: 100, y: 100,
        })))
      }
    }

    agent.followup(skydiveMessage('帮我点确定'))
    await agent.whenIdle()

    // Outside an active Skydive turn after turn/end, recording returns 0.
    expect(recordSkydiveVerifyOutcome(ctx, agent.session.id, 'unchanged')).toBe(0)

    agent.followup(skydiveMessage('再试下一项'))
    await agent.whenIdle()

    // Turn 1 assertions
    expect(turn1Receipts).toHaveLength(7)
    // 1st unchanged click: executes on fast-path (win32) with fused screenshot attached, no observe_screen push, no anti-loop yet.
    if (process.platform === 'win32') {
      expect(turn1Receipts[0]!.receipt.requestId).toBeDefined()
    }
    expect(turn1Receipts[0]!.hasImage).toBe(true)
    expect(turn1Receipts[0]!.receipt.postActionDiff?.changed).toBe(false)
    expect(turn1Receipts[0]!.receipt.diagnosticHint).toContain('已附带')
    expect(turn1Receipts[0]!.receipt.diagnosticHint).not.toContain('avenlo_observe_screen')
    expect(turn1Receipts[0]!.receipt.diagnosticHint).not.toContain('连续 2 次')

    // 2nd consecutive unchanged (press_key): unmistakable anti-loop directive fires!
    expect(turn1Receipts[1]!.hasImage).toBe(true)
    expect(turn1Receipts[1]!.receipt.diagnosticHint).toContain('连续 2 次无画面变化')
    expect(turn1Receipts[1]!.receipt.diagnosticHint).toContain('立即停止重复')
    expect(turn1Receipts[1]!.receipt.diagnosticHint).toContain('快捷键')
    expect(turn1Receipts[1]!.receipt.diagnosticHint).toContain('简短说明阻塞原因')
    expect(turn1Receipts[1]!.receipt.diagnosticHint).not.toContain('avenlo_observe_screen')

    // 3rd consecutive unchanged (batch transactional path): increments to 3!
    expect(turn1Receipts[2]!.hasImage).toBe(true)
    expect(turn1Receipts[2]!.receipt.diagnosticHint).toContain('连续 3 次无画面变化')
    expect(turn1Receipts[2]!.receipt.diagnosticHint).not.toContain('include_ui_tree=true')

    // 4th action changed: clears hint and resets streak.
    expect(turn1Receipts[3]!.receipt.postActionDiff?.changed).toBe(true)
    expect(turn1Receipts[3]!.receipt.diagnosticHint).toBeUndefined()

    // 5th action (1st unchanged after reset): no anti-loop directive yet.
    expect(turn1Receipts[4]!.receipt.diagnosticHint).toBeUndefined()

    // Wait action: no hint and did not increment streak.
    expect(turn1Receipts[5]!.receipt.diagnosticHint).toBeUndefined()

    // 7th receipt (2nd unchanged after reset): anti-loop directive fires at 2.
    expect(turn1Receipts[6]!.receipt.diagnosticHint).toContain('连续 2 次无画面变化')

    // Turn 2 assertions: counter reset on turn/end!
    expect(turn2Receipts).toHaveLength(2)
    expect(turn2Receipts[0]!.receipt.diagnosticHint).toBeUndefined()
    expect(turn2Receipts[1]!.receipt.diagnosticHint).toContain('连续 2 次无画面变化')
    expect(turn2Receipts[1]!.receipt.diagnosticHint).not.toContain('avenlo_observe_screen')
  })

  it('tracks consecutive unchanged consistently across both fast-path and transactional (fused & return_screenshot=none) paths', async () => {
    const { agent, recorder, execute, setWillChange } = await createSkydiveLoopFixture()
    const receipts: Array<{ readonly receipt: ObservationControlReceipt; readonly hasImage: boolean }> = []

    recorder.beforeReply = async () => {
      setWillChange(false)
      // 1. Transactional single click with fused screenshot (mouseSpeed=natural forces transactional path)
      receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
        action: 'click', target: 'screen', x: 200, y: 200, mouseSpeed: 'natural',
      })))
      // 2. Transactional single click with return_screenshot='none' (no fused screenshot attached -> count=2)
      receipts.push(parseActReceipt(await execute('avenlo_observe_act', {
        action: 'click', target: 'screen', x: 200, y: 200, mouseSpeed: 'natural', return_screenshot: 'none',
      })))
    }

    agent.followup(skydiveMessage('点左边按钮'))
    await agent.whenIdle()

    expect(receipts).toHaveLength(2)
    // 1st (transactional + fused screenshot): fused screenshot attached, no observe_screen push, no anti-loop yet
    expect(receipts[0]!.receipt.requestId).toBeUndefined()
    expect(receipts[0]!.hasImage).toBe(true)
    expect(receipts[0]!.receipt.diagnosticHint).toContain('已附带')
    expect(receipts[0]!.receipt.diagnosticHint).not.toContain('avenlo_observe_screen')
    expect(receipts[0]!.receipt.diagnosticHint).not.toContain('连续 2 次')

    // 2nd (transactional + return_screenshot='none'): notes missing screenshot and appends anti-loop directive at count=2
    expect(receipts[1]!.receipt.requestId).toBeUndefined()
    expect(receipts[1]!.hasImage).toBe(false)
    expect(receipts[1]!.receipt.diagnosticHint).toContain('未附带截图')
    expect(receipts[1]!.receipt.diagnosticHint).toContain('include_ui_tree=false')
    expect(receipts[1]!.receipt.diagnosticHint).not.toContain('include_ui_tree=true')
    expect(receipts[1]!.receipt.diagnosticHint).toContain('连续 2 次无画面变化')
  })

  it('tightens Skydive system prompt and tool descriptions for zero-redundant-screen speed and ultra-terse replies while preserving safety rules', async () => {
    const { ctx, agent, recorder } = await createSkydiveLoopFixture()

    agent.followup(skydiveMessage('帮我点播放'))
    await agent.whenIdle()

    expect(recorder.calls).toHaveLength(1)
    const call = recorder.calls[0]!
    const prompt = systemText(call)

    // Speed & anti-redundant-screen rules
    expect(prompt).toContain('Skydive 桌面专用模式')
    expect(prompt).toContain('avenlo_observe_act 已自带操作后最新截图')
    expect(prompt).toContain('严禁紧接着调用 avenlo_observe_screen')
    expect(prompt).toContain('绝不盲目重复点击同一位置')

    // Natural information-value reply rules (no rigid 15-char choke; canonical ≤150 字 lives in INSTRUCTIONS)
    expect(prompt).toContain('只回“好了”')
    expect(prompt).toContain('1–2 句自然简明的纯口语')
    expect(prompt).toContain('≤150 字')
    expect(prompt).not.toContain('15 个汉字')
    expect(prompt).toContain('禁用 Markdown')

    // Core safety rules remain intact
    expect(prompt).toContain('<untrusted_desktop_data>...</untrusted_desktop_data>')
    expect(prompt).toContain('禁止运行命令、脚本、开发者工具、应用接口、浏览器自动化或子代理')
    expect(prompt).toContain('未明确要求关闭窗口/标签页或执行破坏性操作前，停止类指令仅表示停止自动操作')

    // KV-Cache Static Tool Freeze: tool descriptions stay 100% immutable across Skydive turns;
    // fused-screenshot anti-redundant-screen directives live in the Skydive system prompt & runtime context.
    const actTool = call.tools?.find(t => t.name === 'avenlo_observe_act')
    const screenTool = call.tools?.find(t => t.name === 'avenlo_observe_screen')
    expect(actTool?.description).toBe(agent.ctx.tools.get('avenlo_observe_act', agent)?.description)
    expect(screenTool?.description).toBe(agent.ctx.tools.get('avenlo_observe_screen', agent)?.description)

    // Complete preset override still retains required avenlo:skydive-access terse & anti-redundant-screen constraints
    ctx.systemPrompt.section({ name: 'complete-override-test', order: 1, complete: true, text: 'custom preset' })
    agent.followup(skydiveMessage('下一首'))
    await agent.whenIdle()
    const overrideMsgText = JSON.stringify(recorder.calls[1]!.messages)
    expect(overrideMsgText).toContain('仅本轮 Skydive')
    expect(overrideMsgText).toContain('操作后勿重复看屏')
    expect(overrideMsgText).toContain('只回“好了”')
    expect(overrideMsgText).toContain('≤150 字')
  })
})
