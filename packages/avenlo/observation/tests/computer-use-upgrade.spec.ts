import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from '../src/index.ts'
import type {
  ObservationAction,
  ObservationBackend,
  ObservationControlReceipt,
  UiElementNode,
} from '../src/index.ts'

const VALID_PNG_BYTES = new Uint8Array([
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

class ImageCapableAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 16_384 },
      inputModalities: ['text', 'image'],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class MemoryPngStore extends AttachmentStore {
  private seq = 0
  override readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 10 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 20 * 1024 * 1024,
    maxImagePixels: 16_000_000,
    maxImageDimension: 4096,
    mediaTypes: ['image/png'],
  }

  override async validateImage(_input: SaveImageAttachment): Promise<void> {}

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.seq += 1
    return {
      attachmentId: AttachmentId(`upgrade-png-${String(this.seq)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 960,
      height: 540,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: VALID_PNG_BYTES }
  }
}

// MemoryPngStore helper ends here

function parseToolPayload(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error('expected JSON string tool result')
  }
  return JSON.parse(result.value.result) as Record<string, unknown>
}

function parseControlReceipt(result: ToolExecutionResult): ObservationControlReceipt {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error('expected JSON string tool result')
  }
  return JSON.parse(result.value.result) as ObservationControlReceipt
}

function makeLuma(val: number): Uint8Array {
  return new Uint8Array(observation.WATCH_THUMB_BYTES).fill(val)
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createUpgradeHarness(
  backend: ObservationBackend,
  deferralService?: observation.OptionalObservationToolDeferralService,
) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(MemoryPngStore)
  await ctx.plugin(UserQuestions)
  if (deferralService !== undefined) {
    const provider: { provide(name: string, value: unknown): void } = ctx
    provider.provide('avenloToolDeferral', deferralService)
  }

  const askedQuestions: AskUserQuestionItem[] = []
  let selectAnswer: (q: AskUserQuestionItem) => Promise<string> | string = (q) => {
    const sessionOpt = q.options?.find(
      opt =>
        opt.label === observation.OBSERVE_ALLOW_SESSION_LABEL
        || opt.label === observation.CONTROL_ALLOW_SESSION_LABEL,
    )
    return sessionOpt?.label ?? observation.DENY_LABEL
  }
  ctx.on('user-questions/request', async (req) => {
    for (const q of req.questions) askedQuestions.push(q)
    const answers = []
    for (const q of req.questions) {
      answers.push({
        id: q.id,
        selected: [await selectAnswer(q)],
      })
    }
    return { answers }
  })

  ctx.provide('avenloObservationBackend', backend)
  ctx.llm.registerAdapter(['mock'], new ImageCapableAdapter())
  await ctx.plugin(observation)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('upgrade-root-1'), { provider: 'mock', model: 'mock' })

  let seq = 0
  const execTool = (
    name: string,
    args: Record<string, unknown> = {},
    caller: Agent = agent,
    signal: AbortSignal = new AbortController().signal,
  ) => {
    seq += 1
    return ctx.tools.execute({
      name,
      callId: ToolCallId(`upgrade-call-${String(seq)}`),
      arguments: args,
      agent: caller,
      signal,
    })
  }

  return {
    ctx,
    loop,
    agent,
    askedQuestions,
    setSelectAnswer: (fn: (q: AskUserQuestionItem) => Promise<string> | string) => { selectAnswer = fn },
    execTool,
  }
}

describe('Computer Use Upgrade Suite', () => {
  describe('1. Desktop action primitives (drag, hover, triple_click, wait, set_value)', () => {
    it('parses drag, hover/mouse_move, triple_click, wait, and set_value and rejects invalid bounds', () => {
      expect(observation.parseObservationAction({
        action: 'drag',
        x: 10,
        y: 20,
        to_x: 300,
        to_y: 400,
        button: 'right',
        coordinate_space: 'image',
      }, 'Code')).toEqual({
        kind: 'drag',
        target: 'Code',
        x: 10,
        y: 20,
        toX: 300,
        toY: 400,
        button: 'right',
        coordinateSpace: 'image',
      })
      expect(observation.parseObservationAction({
        action: 'drag',
        x: 1,
        y: 2,
        toX: 50,
        toY: 60,
      }, 'screen')).toEqual({
        kind: 'drag',
        target: 'screen',
        x: 1,
        y: 2,
        toX: 50,
        toY: 60,
        button: 'left',
      })

      expect(observation.parseObservationAction({ action: 'hover', x: 100, y: 200 }, 'Code')).toEqual({
        kind: 'hover',
        target: 'Code',
        x: 100,
        y: 200,
      })
      expect(observation.parseObservationAction({
        action: 'mouse_move',
        x: 50,
        y: 60,
        coordinate_space: 'image',
      }, 'Code')).toEqual({
        kind: 'hover',
        target: 'Code',
        x: 50,
        y: 60,
        coordinateSpace: 'image',
      })
      expect(observation.parseObservationAction({
        action: 'triple_click',
        x: 80,
        y: 90,
        button: 'middle',
      }, 'Code')).toEqual({
        kind: 'triple_click',
        target: 'Code',
        x: 80,
        y: 90,
        button: 'middle',
      })
      expect(observation.parseObservationAction({ action: 'wait', duration_ms: 50 }, 'screen')).toEqual({
        kind: 'wait',
        target: 'screen',
        durationMs: 50,
      })
      expect(observation.parseObservationAction({ action: 'wait', durationMs: 5000 }, 'screen')).toEqual({
        kind: 'wait',
        target: 'screen',
        durationMs: 5000,
      })
      expect(observation.parseObservationAction({
        action: 'set_value',
        automation_id: 'searchBox',
        control_type: 'edit',
        text: '',
      }, 'Code')).toEqual({
        kind: 'set_value',
        target: 'Code',
        automationId: 'searchBox',
        controlType: 'edit',
        text: '',
      })

      expect(() => observation.parseObservationAction({ action: 'drag', x: 10, y: 20 }, 'Code')).toThrow(/to_x/)
      expect(() => observation.parseObservationAction({ action: 'wait', duration_ms: 49 }, 'screen')).toThrow(/50\.\.5000/)
      expect(() => observation.parseObservationAction({ action: 'wait', duration_ms: 5001 }, 'screen')).toThrow(/50\.\.5000/)
      expect(() => observation.parseObservationAction({ action: 'wait', duration_ms: 100.5 }, 'screen')).toThrow(/50\.\.5000/)
      expect(() => observation.parseObservationAction({
        action: 'wait',
        duration_ms: 200,
        coordinate_space: 'image',
      }, 'screen')).toThrow(/不支持 image/)
      expect(() => observation.parseObservationAction({
        action: 'set_value',
        automationId: 'input',
      }, 'Code')).toThrow(/text/)
      expect(() => observation.parseObservationAction({
        action: 'set_value',
        automationId: 'input',
        text: 'bad\u0007text',
      }, 'Code')).toThrow(/控制字符/)
      expect(() => observation.parseObservationAction({
        action: 'set_value',
        text: 'hello',
      }, 'Code')).toThrow(/automationId 或 name/)
    })

    it('maps drag/hover/triple_click image coords cleanly and enforces AbortSignal on wait', async () => {
      const dispatched: ObservationAction[] = []
      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 101, processName: 'Code', title: 'Editor' }],
        inspectScreen: async req => ({
          target: req.target ?? 'Code',
          windows: [{ id: 101, processName: 'Code', title: 'Editor' }],
          activeWindow: { id: 101, processName: 'Code', title: 'Editor' },
          screenshotPng: VALID_PNG_BYTES,
          screenshotWidth: 500,
          screenshotHeight: 250,
          captureGeometry: {
            captureLeft: 100,
            captureTop: 50,
            cropWidth: 1000,
            cropHeight: 500,
            outputWidth: 500,
            outputHeight: 250,
            capturedAt: '2026-12-11T10:00:00.000Z',
            pid: 101,
          },
        }),
        performAction: async (action) => {
          dispatched.push(action)
          return { performed: action.kind }
        },
      }
      const h = await createUpgradeHarness(backend)
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: true })

      // Drag with coordinate_space='image': (50, 25)->(200, 100) and (250, 125)->(600, 300)
      const dragRes = parseToolPayload(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'drag',
        x: 50,
        y: 25,
        to_x: 250,
        to_y: 125,
        coordinate_space: 'image',
      }))
      expect(dragRes).toMatchObject({
        performed: 'drag',
        coordinateSpace: 'image',
        inputCoords: { x: 50, y: 25 },
        screenCoords: { x: 200, y: 100 },
        toInputCoords: { x: 250, y: 125 },
        toScreenCoords: { x: 600, y: 300 },
      })
      expect(dispatched.at(-1)).toMatchObject({
        kind: 'drag',
        x: 200,
        y: 100,
        toX: 600,
        toY: 300,
        coordinateSpace: 'screen',
      })

      // mouse_move alias -> hover
      const hoverRes = parseToolPayload(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'mouse_move',
        x: 100,
        y: 50,
        coordinate_space: 'image',
      }))
      expect(hoverRes).toMatchObject({
        performed: 'hover',
        coordinateSpace: 'image',
        screenCoords: { x: 300, y: 150 },
      })

      // triple_click
      const tripleRes = parseToolPayload(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'triple_click',
        x: 350,
        y: 175,
        button: 'left',
      }))
      expect(tripleRes).toMatchObject({
        performed: 'triple_click',
        coordinateSpace: 'screen',
        screenCoords: { x: 350, y: 175 },
      })

      // Out-of-bounds drag end coordinate fails before prompting or dispatching
      const countBeforeBad = h.askedQuestions.length
      const badDrag = await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'drag',
        x: 50,
        y: 25,
        to_x: 999,
        to_y: 100,
        coordinate_space: 'image',
      })
      expect(badDrag.isError).toBe(true)
      expect(h.askedQuestions).toHaveLength(countBeforeBad)

      // wait respects AbortSignal immediately under fake timers
      vi.useFakeTimers()
      const waitAbort = new AbortController()
      const pendingWait = h.execTool(
        'avenlo_observe_act',
        { target: 'Code', action: 'wait', duration_ms: 3000 },
        h.agent,
        waitAbort.signal,
      )
      await vi.advanceTimersByTimeAsync(150)
      waitAbort.abort(new Error('user aborted wait'))
      const waitResult = await pendingWait
      expect(waitResult.isError).toBe(true)
      expect(String(waitResult.error?.message)).toContain('ABORTED')
    })

    it('enforces real ObservationController set_value isPassword guard (by element_id and by name), propagates worker errors, and never echoes typed values', async () => {
      const setValueCalls: string[] = []
      let workerShouldDenyReadonly = false
      const localBackend = observation.createLocalObservationBackend({
        platform: 'win32',
        enableControl: true,
        loadCuaDriver: async () => ({
          CuaDriver: {
            create: () => ({
              isAvailable: () => true,
              metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
              listToolsJson: async () => '{"tools":[]}',
              listWindows: async () => ({
                windows: [
                  {
                    windowId: 101n,
                    pid: 101,
                    appName: 'Code',
                    title: 'Editor',
                    bounds: { x: 0, y: 0, width: 800, height: 600 },
                    isOnScreen: true,
                    zIndex: 10n,
                  },
                ],
              }),
              getWindowState: async input => ({
                pid: input.pid,
                windowId: input.windowId,
                snapshotId: 'snap-pwd-1',
                appName: 'Code',
                windowTitle: 'Editor',
                elements: [
                  {
                    elementIndex: 1n,
                    role: 'PasswordBox',
                    depth: 2,
                    label: 'Master Password',
                    value: 'SuperSecretValue999',
                    enabled: true,
                    actions: ['Value'],
                    frame: { x: 40, y: 40, width: 200, height: 32 },
                  },
                  {
                    elementIndex: 2n,
                    role: 'Edit',
                    depth: 2,
                    label: 'Username',
                    enabled: true,
                    actions: ['Value'],
                    frame: { x: 40, y: 90, width: 200, height: 32 },
                  },
                ],
                images: [],
              }),
              click: async () => ({ effect: 0, route: 0 }),
              drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              callTool: async (name, argsJson) => {
                if (name === 'set_value') {
                  if (workerShouldDenyReadonly) {
                    throw new observation.ObservationError('CONTROL_DENIED', 'observation: 目标控件为只读输入框（IsReadOnly=true），禁止写入')
                  }
                  setValueCalls.push(argsJson)
                }
                return { text: 'ok', rawJson: '{}', isError: false }
              },
              shutdown: async () => {},
            }),
          },
          ActionTarget: {
            Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
            Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
          },
          ClickPosition: {
            Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
            Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
          },
          InputDeliveryMode: { Background: 0, Foreground: 1 },
        }),
      })
      cleanups.push(async () => { localBackend.dispose?.() })

      const h = await createUpgradeHarness(localBackend)
      // 1. Observe UI tree -> real backend scrubs PasswordBox value on read.
      const obsOut = await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: false, include_ui_tree: true })
      expect(obsOut.isError).toBe(false)
      expect(JSON.stringify(obsOut)).not.toContain('SuperSecretValue999')

      // 2. Real ObservationController blocks set_value on PasswordBox both by element_id ('e1')
      // and by name ('Master Password') BEFORE reaching backend.
      const byIdRes = await h.execTool('avenlo_observe_act', {
        action: 'set_value',
        target: 'Code',
        element_id: 'e1',
        text: 'hunter2',
      })
      expect(byIdRes.isError).toBe(true)
      expect(byIdRes.error?.message).toContain('isPassword=true')

      const byNameRes = await h.execTool('avenlo_observe_act', {
        action: 'set_value',
        target: 'Code',
        name: 'Master Password',
        text: 'hunter2',
      })
      expect(byNameRes.isError).toBe(true)
      expect(byNameRes.error?.message).toContain('isPassword=true')
      expect(setValueCalls).toHaveLength(0)

      // 3. Normal field succeeds with valueLength only and never echoes typed secret/value.
      const okRes = await h.execTool('avenlo_observe_act', {
        action: 'set_value',
        target: 'Code',
        element_id: 'e2',
        text: 'alice',
      })
      expect(okRes.isError).toBe(false)
      expect(JSON.parse((okRes.value as { result: string }).result)).toMatchObject({
        performed: 'set_value',
        valueLength: 5,
      })
      expect(JSON.stringify(okRes)).not.toContain('alice')
      expect(setValueCalls).toHaveLength(1)

      // 4. Native/driver CONTROL_DENIED error propagates cleanly without swallowing.
      workerShouldDenyReadonly = true
      await expect(localBackend.performAction?.(
        { kind: 'set_value', target: 'Code', automationId: 'roBox', text: 'abc' },
        new AbortController().signal,
      )).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
    })
  })

  describe('2. element_id closed-loop resolution, isolation, and lifecycle invalidation', () => {
    it('resolves coordinates and UIA selectors from element_id, blocks password set_value, isolates sessions, and clears on revoke/window change', async () => {
      const dispatched: ObservationAction[] = []
      const currentTitleRef = { value: 'Login - Browser' }
      const currentPid = 301
      const sampleElements: UiElementNode[] = [
        {
          id: 'e1',
          role: 'edit',
          name: 'Username',
          automationId: 'userInput',
          patterns: ['Value'],
          bounds: { x: 100, y: 100, w: 200, h: 30 },
          center: { x: 200, y: 115 },
          enabled: true,
        },
        {
          id: 'e2',
          role: 'edit',
          name: 'Password',
          automationId: 'pwdInput',
          patterns: ['Value'],
          bounds: { x: 100, y: 150, w: 200, h: 30 },
          center: { x: 200, y: 165 },
          enabled: true,
          isPassword: true,
        },
        {
          id: 'e3',
          role: 'button',
          name: 'Sign In',
          automationId: 'btnSignIn',
          patterns: ['Invoke'],
          bounds: { x: 120, y: 200, w: 120, h: 36 },
          center: { x: 180, y: 218 },
          enabled: true,
        },
      ]

      const backend: ObservationBackend = {
        listWindows: async () => [{ id: currentPid, processName: 'chrome', title: currentTitleRef.value }],
        inspectScreen: async req => ({
          target: req.target ?? 'chrome',
          windows: [{ id: currentPid, processName: 'chrome', title: currentTitleRef.value }],
          activeWindow: { id: currentPid, processName: 'chrome', title: currentTitleRef.value },
          ...(req.includeUiTree === true ? {
            uiTree: {
              windowTitle: currentTitleRef.value,
              processName: 'chrome',
              pid: currentPid,
              coordinateSpace: 'screen',
              truncated: false,
              visitedCount: 15,
              elapsedMs: 12,
              elements: sampleElements,
            },
          } : {}),
        }),
        performAction: async (action) => {
          dispatched.push(action)
          return { performed: action.kind }
        },
      }
      const h = await createUpgradeHarness(backend)

      // 1. Inspect with include_ui_tree=true populates session element index
      await h.execTool('avenlo_observe_screen', { target: 'chrome', include_ui_tree: true })

      // 2. click / triple_click / hover with element_id (without explicit target or coords) resolves target and center
      const clickReceipt = parseToolPayload(await h.execTool('avenlo_observe_act', {
        action: 'click',
        element_id: 'e3',
      }))
      expect(clickReceipt).toMatchObject({
        performed: 'click',
        resolvedElementId: 'e3',
        screenCoords: { x: 180, y: 218 },
      })
      expect(dispatched.at(-1)).toMatchObject({ kind: 'click', target: 'chrome', x: 180, y: 218 })

      // 3. invoke_element & set_value auto-populate automationId / name / controlType
      await h.execTool('avenlo_observe_act', { action: 'set_value', element_id: 'e1', text: 'alice' })
      expect(dispatched.at(-1)).toEqual({
        kind: 'set_value',
        target: 'chrome',
        automationId: 'userInput',
        name: 'Username',
        controlType: 'edit',
        text: 'alice',
      })

      await h.execTool('avenlo_observe_act', { action: 'invoke_element', element_id: 'e3', pattern: 'invoke' })
      expect(dispatched.at(-1)).toEqual({
        kind: 'invoke_element',
        target: 'chrome',
        automationId: 'btnSignIn',
        name: 'Sign In',
        controlType: 'button',
        pattern: 'invoke',
      })

      // 4. Hard block when set_value targets isPassword element (by element_id OR automation_id) BEFORE performAction
      const countBeforePwd = dispatched.length
      const pwdById = await h.execTool('avenlo_observe_act', { action: 'set_value', element_id: 'e2', text: 'secret' })
      expect(pwdById.isError).toBe(true)
      expect(String(pwdById.error?.message)).toContain('密码')
      const pwdByAutoId = await h.execTool('avenlo_observe_act', {
        action: 'set_value',
        target: 'chrome',
        automation_id: 'pwdInput',
        text: 'secret',
      })
      expect(pwdByAutoId.isError).toBe(true)
      const pwdByOverride = await h.execTool('avenlo_observe_act', {
        action: 'set_value',
        element_id: 'e1',
        automation_id: 'pwdInput',
        text: 'secret',
      })
      expect(pwdByOverride.isError).toBe(true)
      expect(String(pwdByOverride.error?.message)).toContain('密码')
      expect(dispatched).toHaveLength(countBeforePwd)

      // 5. Rejects mixing element_id with coordinate_space="image"
      const mixedImage = await h.execTool('avenlo_observe_act', {
        action: 'click',
        element_id: 'e3',
        coordinate_space: 'image',
      })
      expect(mixedImage.isError).toBe(true)

      // 6. Cross-session isolation: second session cannot use session 1's element_id
      const otherAgent = await h.loop.create(SessionId('upgrade-root-2'), { provider: 'mock', model: 'mock' })
      const crossSessionRes = await h.execTool('avenlo_observe_act', { action: 'click', element_id: 'e3' }, otherAgent)
      expect(crossSessionRes.isError).toBe(true)
      expect(String(crossSessionRes.error?.message)).toContain('include_ui_tree=true')

      // 7. Window change detected in observe_windows clears stale uiTree index
      currentTitleRef.value = 'Dashboard - Browser'
      await h.execTool('avenlo_observe_windows')
      const afterWinChange = await h.execTool('avenlo_observe_act', { action: 'click', element_id: 'e3' })
      expect(afterWinChange.isError).toBe(true)

      // 8. Re-populate then revoke via turn/end (aborted) AND via avenlo_observe_clear -> clears uiTree index
      await h.execTool('avenlo_observe_screen', { target: 'chrome', include_ui_tree: true })
      h.agent.session.append('turn/start', { turn: 1 })
      h.agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
      const afterAbort = await h.execTool('avenlo_observe_act', { action: 'click', element_id: 'e3' })
      expect(afterAbort.isError).toBe(true)

      await h.execTool('avenlo_observe_screen', { target: 'chrome', include_ui_tree: true })
      await h.execTool('avenlo_observe_clear')
      const afterClear = await h.execTool('avenlo_observe_act', { action: 'click', element_id: 'e3' })
      expect(afterClear.isError).toBe(true)

      // 9. Concurrent window switch overwriting uiTree during control consent rejects target-less element_id
      const swapDispatched: ObservationAction[] = []
      const swapBackend: ObservationBackend = {
        listWindows: async () => [
          { id: 301, processName: 'chrome', title: 'Login - Browser' },
          { id: 302, processName: 'notepad', title: 'Notes' },
        ],
        inspectScreen: async req => ({
          target: req.target ?? 'chrome',
          windows: [
            { id: 301, processName: 'chrome', title: 'Login - Browser' },
            { id: 302, processName: 'notepad', title: 'Notes' },
          ],
          activeWindow: req.target === 'notepad'
            ? { id: 302, processName: 'notepad', title: 'Notes' }
            : { id: 301, processName: 'chrome', title: 'Login - Browser' },
          ...(req.includeUiTree === true ? {
            uiTree: {
              windowTitle: req.target === 'notepad' ? 'Notes' : 'Login - Browser',
              processName: req.target === 'notepad' ? 'notepad' : 'chrome',
              pid: req.target === 'notepad' ? 302 : 301,
              coordinateSpace: 'screen',
              truncated: false,
              visitedCount: 5,
              elapsedMs: 4,
              elements: [
                {
                  id: 'e1',
                  role: 'button',
                  name: req.target === 'notepad' ? 'DeleteAll' : 'SafeButton',
                  automationId: req.target === 'notepad' ? 'btnDelete' : 'btnSafe',
                  patterns: ['Invoke'],
                  bounds: { x: 10, y: 10, w: 80, h: 30 },
                  center: { x: req.target === 'notepad' ? 900 : 50, y: 25 },
                  enabled: true,
                },
              ],
            },
          } : {}),
        }),
        performAction: async (action) => {
          swapDispatched.push(action)
          return { performed: action.kind }
        },
      }
      const hSwap = await createUpgradeHarness(swapBackend)
      await hSwap.execTool('avenlo_observe_screen', { target: 'chrome', include_ui_tree: true })
      await hSwap.execTool('avenlo_observe_screen', { target: 'notepad', include_ui_tree: true })
      await hSwap.execTool('avenlo_observe_screen', { target: 'chrome', include_ui_tree: true })
      let swappedDuringControlConsent = false
      hSwap.setSelectAnswer(async (q) => {
        const controlOpt = q.options?.find(opt => opt.label === observation.CONTROL_ALLOW_SESSION_LABEL)
        if (controlOpt !== undefined && !swappedDuringControlConsent) {
          swappedDuringControlConsent = true
          await hSwap.execTool('avenlo_observe_screen', { target: 'notepad', include_ui_tree: true })
        }
        return controlOpt?.label ?? observation.OBSERVE_ALLOW_SESSION_LABEL
      })
      const swapRes = await hSwap.execTool('avenlo_observe_act', { action: 'click', element_id: 'e1' })
      expect(swappedDuringControlConsent).toBe(true)
      expect(swapRes.isError).toBe(true)
      expect(String(swapRes.error?.message)).toContain('不一致')
      expect(swapDispatched).toHaveLength(0)

      // 10. UIA parser preserves disabled state (enabled: false) cleanly on controls
      const disabledParsed = observation.parsePowerShellUiTreeJson(JSON.stringify({
        ok: true,
        windowTitle: 'Form',
        processName: 'Code',
        pid: 10,
        elements: [
          {
            id: 'e1',
            role: 'button',
            name: 'DisabledBtn',
            bounds: { x: 10, y: 10, w: 80, h: 28 },
            enabled: false,
          },
        ],
      }))
      expect(disabledParsed.elements[0]?.enabled).toBe(false)
    })
  })

  describe('3. Safe micro-macro batch execution (1-6 steps)', () => {
    it('executes 1-6 atomic steps under one lease and a single before/after verification pair', async () => {
      const dispatched: ObservationAction[] = []
      let thumbCalls = 0
      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 10, processName: 'Code', title: 'Form Window' }],
        inspectScreen: async req => ({
          target: req.target ?? 'Code',
          windows: [{ id: 10, processName: 'Code', title: 'Form Window' }],
          uiTree: {
            windowTitle: 'Form Window',
            processName: 'Code',
            pid: 10,
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 5,
            elapsedMs: 4,
            elements: [
              {
                id: 'e1',
                role: 'edit',
                name: 'Query',
                automationId: 'queryBox',
                patterns: ['Value'],
                bounds: { x: 20, y: 20, w: 120, h: 24 },
                center: { x: 80, y: 32 },
                enabled: true,
              },
              {
                id: 'e2',
                role: 'button',
                name: 'Submit',
                automationId: 'submitBtn',
                patterns: ['Invoke'],
                bounds: { x: 160, y: 20, w: 80, h: 24 },
                center: { x: 200, y: 32 },
                enabled: true,
              },
            ],
          },
        }),
        sampleWatchThumbnail: async (req) => {
          thumbCalls += 1
          return {
            target: req.target ?? 'Code',
            luma64x36: thumbCalls === 1 ? makeLuma(20) : makeLuma(200),
          }
        },
        performAction: async (action) => {
          dispatched.push(action)
          return { performed: action.kind }
        },
      }
      const h = await createUpgradeHarness(backend)
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_ui_tree: true })

      const batchRes = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        action: 'batch',
        steps: [
          { action: 'click', element_id: 'e1' },
          { action: 'set_value', element_id: 'e1', text: 'search term' },
          { action: 'wait', duration_ms: 50 },
          { action: 'press_key', key: 'Enter' },
          { action: 'invoke_element', element_id: 'e2' },
        ],
      }))

      expect(batchRes.performed).toBe('batch')
      expect(batchRes.batchSucceeded).toBe(true)
      expect(batchRes.totalSteps).toBe(5)
      expect(batchRes.completedCount).toBe(5)
      expect(batchRes.completedSteps).toHaveLength(5)
      expect(batchRes.completedSteps?.[0]).toMatchObject({
        stepIndex: 0,
        action: 'click',
        resolvedElementId: 'e1',
        screenCoords: { x: 80, y: 32 },
      })
      expect(batchRes.postActionDiff?.changed).toBe(true)
      expect(batchRes.diagnosticHint).toBeUndefined()
      expect(thumbCalls).toBe(2)
      expect(h.askedQuestions).toHaveLength(2)
      expect(dispatched).toHaveLength(5)
    })

    it('halts early on failing step with completedSteps + failedStep, aborts between steps on revocation, and blocks >6 or nested batch', async () => {
      const dispatched: ObservationAction[] = []
      let failSecond = true
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        performAction: async (action) => {
          dispatched.push(action)
          if (failSecond && dispatched.length === 2) {
            throw new observation.ObservationError('INVALID_ACTION', 'observation: 目标控件不存在')
          }
          return { performed: action.kind }
        },
      }
      const h = await createUpgradeHarness(backend)

      // 1. Mid-batch step failure stops step 3 and returns completedSteps + failedStep
      const partialRes = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        action: 'batch',
        target: 'screen',
        steps: [
          { action: 'click', x: 10, y: 20 },
          { action: 'invoke_element', name: 'MissingButton' },
          { action: 'press_key', key: 'Enter' },
        ],
      }))

      expect(partialRes.performed).toBe('batch')
      expect(partialRes.batchSucceeded).toBe(false)
      expect(partialRes.totalSteps).toBe(3)
      expect(partialRes.completedCount).toBe(1)
      expect(partialRes.completedSteps).toHaveLength(1)
      expect(partialRes.failedStep).toMatchObject({
        stepIndex: 1,
        action: 'invoke_element',
        code: 'INVALID_ACTION',
      })
      expect(dispatched).toHaveLength(2)

      // 2. Rejects nested batch and >6 steps and 0 steps before authorization
      expect(() => observation.parseObservationAction({
        action: 'batch',
        steps: [{ action: 'batch', steps: [{ action: 'wait', duration_ms: 50 }] }],
      }, 'screen')).toThrow(/嵌套/)
      expect(() => observation.parseObservationAction({
        action: 'batch',
        steps: Array.from({ length: 7 }, () => ({ action: 'wait', duration_ms: 50 })),
      }, 'screen')).toThrow(/1 到 6/)
      expect(() => observation.parseObservationAction({
        action: 'batch',
        steps: [],
      }, 'screen')).toThrow(/1 到 6/)

      const tooManyRes = await h.execTool('avenlo_observe_act', {
        action: 'batch',
        steps: Array.from({ length: 7 }, () => ({ action: 'wait', duration_ms: 50 })),
      })
      expect(tooManyRes.isError).toBe(true)

      // 3. Mid-batch consent revocation stops before step 2
      failSecond = false
      dispatched.length = 0
      const abortCtrl = new AbortController()
      const revokeBackend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        performAction: async (action) => {
          dispatched.push(action)
          abortCtrl.abort(new Error('stopped after step 1'))
          return { performed: action.kind }
        },
      }
      const hRevoke = await createUpgradeHarness(revokeBackend)
      const abortedBatch = await hRevoke.execTool(
        'avenlo_observe_act',
        {
          action: 'batch',
          steps: [
            { action: 'click', x: 10, y: 10 },
            { action: 'click', x: 20, y: 20 },
          ],
        },
        hRevoke.agent,
        abortCtrl.signal,
      )
      expect(abortedBatch.isError).toBe(true)
      expect(dispatched).toHaveLength(1)
    })
  })

  describe('4. Deep UIA traversal upgrade (depth 14, visited 1200, cap 90) & ui_query filtering', () => {
    it('exposes UI tree ceilings and filters uiTree by ui_query without leaking passwords', async () => {
      expect(observation.MAX_UI_TREE_ELEMENTS).toBe(90)
      expect(observation.MAX_UI_TREE_DEPTH).toBe(14)
      expect(observation.MAX_UI_TREE_VISITED).toBe(1200)
      expect(observation.UI_TREE_TIMEOUT_MS).toBe(2500)

      expect(observation.sanitizeUiQuery('  button   提交  ')).toBe('button   提交')
      expect(() => observation.sanitizeUiQuery('a'.repeat(81))).toThrow(/80/)
      expect(() => observation.sanitizeUiQuery('bad\u0007query')).toThrow(/控制字符/)

      const tree: UiElementNode[] = [
        {
          id: 'e1',
          role: 'text',
          name: '提交说明标签',
          bounds: { x: 10, y: 10, w: 80, h: 20 },
          center: { x: 50, y: 20 },
          enabled: true,
        },
        {
          id: 'e2',
          role: 'edit',
          name: 'SecretInput',
          value: '提交密码',
          isPassword: true,
          bounds: { x: 10, y: 40, w: 180, h: 28 },
          center: { x: 100, y: 54 },
          enabled: true,
        },
        {
          id: 'e3',
          role: 'button',
          name: '立即提交',
          automationId: 'btnSubmit',
          patterns: ['Invoke'],
          bounds: { x: 10, y: 80, w: 100, h: 32 },
          center: { x: 60, y: 96 },
          enabled: true,
        },
      ]

      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 10, processName: 'chrome', title: 'Form' }],
        inspectScreen: async req => ({
          target: req.target ?? 'chrome',
          windows: [{ id: 10, processName: 'chrome', title: 'Form' }],
          uiTree: {
            windowTitle: 'Form',
            processName: 'chrome',
            pid: 10,
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 30,
            elapsedMs: 10,
            elements: tree,
          },
        }),
      }
      const h = await createUpgradeHarness(backend)
      const res = parseToolPayload(await h.execTool('avenlo_observe_screen', {
        target: 'chrome',
        include_screenshot: false,
        include_ui_tree: true,
        ui_query: '提交',
      }))
      const uiTree = res.uiTree as { readonly elements: UiElementNode[] }
      // Interactive button e3 is prioritized ahead of static text e1; password e2 is never matched by value
      expect(uiTree.elements.map(el => el.id)).toEqual(['e3', 'e1'])
    })
  })

  describe('5. Set-of-Mark (annotate_som) screenshot contract & parseScreenshotJson somAnnotated', () => {
    it('forwards annotateSom only when screenshot + uiTree + annotate_som are active and parses somAnnotated', async () => {
      const capturedRequests: Array<{
        readonly includeScreenshot?: boolean
        readonly includeUiTree?: boolean
        readonly annotateSom?: boolean
      }> = []
      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 10, processName: 'Code', title: 'App' }],
        inspectScreen: async (req) => {
          capturedRequests.push({
            ...(req.includeScreenshot === undefined ? {} : { includeScreenshot: req.includeScreenshot }),
            ...(req.includeUiTree === undefined ? {} : { includeUiTree: req.includeUiTree }),
            ...(req.annotateSom === undefined ? {} : { annotateSom: req.annotateSom }),
          })
          const hasSom = req.annotateSom === true && req.includeScreenshot !== false && req.includeUiTree === true
          return {
            target: req.target ?? 'Code',
            windows: [{ id: 10, processName: 'Code', title: 'App' }],
            activeWindow: { id: 10, processName: 'Code', title: 'App' },
            screenshotPng: VALID_PNG_BYTES,
            screenshotWidth: 800,
            screenshotHeight: 600,
            captureGeometry: {
              captureLeft: 100,
              captureTop: 50,
              cropWidth: 1600,
              cropHeight: 1200,
              outputWidth: 800,
              outputHeight: 600,
              capturedAt: '2026-12-11T10:00:00.000Z',
              pid: 10,
              hwnd: 12345,
            },
            ...(hasSom ? { somAnnotated: true } : {}),
            ...(req.includeUiTree === true
              ? {
                uiTree: {
                  windowTitle: 'App',
                  processName: 'Code',
                  pid: 10,
                  coordinateSpace: 'screen',
                  truncated: false,
                  visitedCount: 5,
                  elapsedMs: 5,
                  elements: [
                    {
                      id: 'e1',
                      role: 'button',
                      name: 'Save',
                      bounds: { x: 120, y: 80, w: 90, h: 30 },
                      center: { x: 165, y: 95 },
                      enabled: true,
                    },
                  ],
                },
              }
              : {}),
          }
        },
      }
      const h = await createUpgradeHarness(backend)

      // 1. annotate_som=true WITHOUT include_ui_tree=true does NOT enable SoM
      const noTreeRes = parseToolPayload(await h.execTool('avenlo_observe_screen', {
        target: 'Code',
        include_screenshot: true,
        include_ui_tree: false,
        annotate_som: true,
      }))
      expect(noTreeRes.somAnnotated).toBeUndefined()

      // 2. annotate_som=true WITH include_screenshot=true + include_ui_tree=true sets somAnnotated: true
      const somRes = parseToolPayload(await h.execTool('avenlo_observe_screen', {
        target: 'Code',
        include_screenshot: true,
        include_ui_tree: true,
        annotate_som: true,
      }))
      expect(somRes.somAnnotated).toBe(true)
      expect(somRes.captureGeometry).toMatchObject({
        captureLeft: 100,
        captureTop: 50,
        outputWidth: 800,
        outputHeight: 600,
      })

      const parsedSom = observation.parsePowerShellScreenshotJson(
        JSON.stringify({
          ok: true,
          width: 800,
          height: 600,
          captureLeft: 100,
          captureTop: 50,
          cropWidth: 1600,
          cropHeight: 1200,
          somAnnotated: true,
          pngBase64: Buffer.from(VALID_PNG_BYTES).toString('base64'),
        }),
      )
      expect(parsedSom.ok).toBe(true)
      if (parsedSom.ok) {
        expect(parsedSom.somAnnotated).toBe(true)
      }
      expect(capturedRequests).toHaveLength(2)
    })
  })

  describe('6. Actionable post-action diagnosticHint, deferred 1-line example, and Win32 live bootstrap check', () => {
    it('attaches deterministic diagnosticHint when changed === false (except wait) and exposes compact 1-line example in deferred act description', async () => {
      const deferredDefs: ToolDefinition[] = []
      const deferral: observation.OptionalObservationToolDeferralService = {
        registerAgentTool: (_agent, def) => {
          deferredDefs.push(def)
          return () => {}
        },
      }
      let activeWindowLabel = '[chrome] Browser'
      let madValue = 80
      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 10, processName: 'Code', title: 'Editor' }],
        inspectScreen: async req => ({
          target: req.target ?? 'Code',
          screenshotPng: VALID_PNG_BYTES,
          screenshotWidth: 800,
          screenshotHeight: 600,
          captureGeometry: {
            captureLeft: 0,
            captureTop: 0,
            cropWidth: 800,
            cropHeight: 600,
            outputWidth: 800,
            outputHeight: 600,
            capturedAt: '2026-12-11T10:00:00.000Z',
          },
        }),
        sampleWatchThumbnail: async req => ({ target: req.target ?? 'Code', luma64x36: makeLuma(madValue) }),
        probeFocusedElement: async () => ({ activeWindow: activeWindowLabel, focusedElement: 'edit:Url' }),
        performAction: async action => ({ performed: action.kind }),
      }

      const hDeferred = await createUpgradeHarness(backend, deferral)
      const actDef = deferredDefs.find(d => d.name === 'avenlo_observe_act')
      if (!actDef) throw new Error('expected deferred avenlo_observe_act')
      const descLines = actDef.description.split('\n')
      expect(descLines).toHaveLength(2)
      expect(descLines[1]).toContain('示例: {"action":"batch"')
      expect(hDeferred.agent.ctx.tools.get('avenlo_observe_act', hDeferred.agent)).toBeUndefined()

      const h = await createUpgradeHarness(backend)
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: true })

      // 1. Target window not in foreground -> specific foreground mismatch diagnosticHint
      const fgMismatch = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 50,
        y: 50,
      }))
      expect(fgMismatch.postActionDiff?.changed).toBe(false)
      expect(fgMismatch.diagnosticHint).toContain('前台窗口')
      expect(fgMismatch.diagnosticHint).toContain('Code')

      // 2. Foreground matches, static screen click -> suggests coordinate_space="image" / element_id / invoke_element
      activeWindowLabel = '[Code] Editor'
      const staticScreenClick = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 50,
        y: 50,
      }))
      expect(staticScreenClick.postActionDiff?.changed).toBe(false)
      expect(staticScreenClick.diagnosticHint).toContain('coordinate_space="image"')
      expect(staticScreenClick.diagnosticHint).toContain('element_id')

      // 3. Static type_text -> suggests set_value
      const staticType = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'type_text',
        text: 'hello',
      }))
      expect(staticType.diagnosticHint).toContain('set_value')

      // 4. Pure wait action NEVER emits diagnosticHint even when changed === false
      const waitReceipt = parseControlReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'wait',
        duration_ms: 50,
      }))
      expect(waitReceipt.postActionDiff?.changed).toBe(false)
      expect(waitReceipt.diagnosticHint).toBeUndefined()

      // 5. When changed === true, no diagnosticHint is emitted
      const changedBackend: ObservationBackend = {
        ...backend,
        sampleWatchThumbnail: async (req) => {
          madValue = madValue === 80 ? 220 : 80
          return { target: req.target ?? 'Code', luma64x36: makeLuma(madValue) }
        },
      }
      const hChanged = await createUpgradeHarness(changedBackend)
      const changedReceipt = parseControlReceipt(await hChanged.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 10,
        y: 10,
      }))
      expect(changedReceipt.postActionDiff?.changed).toBe(true)
      expect(changedReceipt.diagnosticHint).toBeUndefined()

      // Fail-closed targetWindowHandle rejection on mismatched PID/windowId.
      const handleBackend = observation.createLocalObservationBackend({
        platform: 'win32',
        enableControl: true,
        loadCuaDriver: async () => ({
          CuaDriver: {
            create: () => ({
              isAvailable: () => true,
              metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
              listToolsJson: async () => '{"tools":[]}',
              listWindows: async () => ({
                windows: [{ windowId: 888n, pid: 8880, appName: 'Code', title: 'Editor', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }],
              }),
              getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
              click: async () => ({ effect: 0, route: 0 }),
              drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              shutdown: async () => {},
            }),
          },
          ActionTarget: {
            Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
            Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
          },
          ClickPosition: {
            Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
            Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
          },
          InputDeliveryMode: { Background: 0, Foreground: 1 },
        }),
      })
      cleanups.push(async () => { handleBackend.dispose?.() })
      await expect(
        handleBackend.performExtendedAction!(
          { kind: 'click', target: 'Code', x: 10, y: 10, button: 'left' },
          { targetWindowHandle: { windowId: '888', pid: 9999, exePath: 'Code', processName: 'Code', lastTitle: 'Editor', isForeground: true } },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_TARGET' })
    })

    it('loads @trycua/cua-driver@0.28.0 lazily on win32 without pnpm install and enumerates tools cleanly', async () => {
      if (process.platform !== 'win32') return
      const { driver } = await observation.createCuaDriver()
      try {
        expect(driver.isAvailable()).toBe(true)
        const tools = JSON.parse(await driver.listToolsJson()) as { readonly tools?: unknown[] }
        expect(Array.isArray(tools.tools)).toBe(true)
        expect((tools.tools ?? []).length).toBeGreaterThanOrEqual(50)
      } finally {
        await driver.shutdown().catch(() => undefined)
        driver.uniffiDestroy?.()
      }
    }, 25_000)
  })
})
