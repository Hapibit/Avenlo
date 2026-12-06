import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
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
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from '../src/index.ts'
import type {
  CaptureGeometry,
  ObservationAction,
  ObservationBackend,
  PersistentPowerShellChild,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  UiElementNode,
} from '../src/index.ts'

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

class FakeHybridPowerShell extends EventEmitter implements PersistentPowerShellChild {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly received: Array<Record<string, unknown>> = []
  killed = false
  private remainder = ''
  private readonly handler: (req: Record<string, unknown>, proc: FakeHybridPowerShell) => void

  constructor(handler: (req: Record<string, unknown>, proc: FakeHybridPowerShell) => void) {
    super()
    this.handler = handler
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      this.remainder += chunk
      let idx = this.remainder.indexOf('\n')
      while (idx >= 0) {
        const line = this.remainder.slice(0, idx).trim()
        this.remainder = this.remainder.slice(idx + 1)
        if (line.length > 0) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.received.push(parsed)
          this.handler(parsed, this)
        }
        idx = this.remainder.indexOf('\n')
      }
    })
  }

  reply(payload: Record<string, unknown>): void {
    if (!this.killed) {
      this.stdout.write(`${JSON.stringify(payload)}\n`)
    }
  }

  kill(): boolean {
    if (!this.killed) {
      this.killed = true
      this.emit('close', null, 'SIGTERM')
    }
    return true
  }
}

class ImageCapableMockAdapter extends LlmAdapter {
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

class TestMemoryPngStore extends AttachmentStore {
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
      attachmentId: AttachmentId(`hybrid-png-${String(this.seq)}`),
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

function parseToolJson(result: ToolExecutionResult): Record<string, unknown> {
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

function readProjectedPluginState(contextText: string): {
  readonly bytes: number
  readonly value: Record<string, unknown>
} {
  const match = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/u.exec(contextText)
  if (match?.[1] === undefined) {
    throw new Error(`missing <current_plugin_state> in: ${contextText}`)
  }
  const list = JSON.parse(match[1]) as Array<Record<string, unknown>>
  const entry = list.find(item => item.domain === observation.OBSERVATION_STATE_DOMAIN)
  if (entry === undefined) {
    throw new Error('missing avenlo-observation pluginState entry')
  }
  return {
    bytes: Buffer.byteLength(JSON.stringify(entry), 'utf8'),
    value: entry.value as Record<string, unknown>,
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createHybridHarness(backend: ObservationBackend) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(TestMemoryPngStore)
  await ctx.plugin(UserQuestions)

  const askedQuestions: AskUserQuestionItem[] = []
  let selectAnswer: (q: AskUserQuestionItem) => string = (q) => {
    const sessionOpt = q.options?.find(
      opt =>
        opt.label === observation.OBSERVE_ALLOW_SESSION_LABEL
        || opt.label === observation.CONTROL_ALLOW_SESSION_LABEL,
    )
    return sessionOpt?.label ?? observation.DENY_LABEL
  }

  ctx.on('user-questions/request', async (req) => {
    for (const q of req.questions) askedQuestions.push(q)
    return {
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [selectAnswer(q)],
      })),
    }
  })

  ctx.provide('avenloObservationBackend', backend)
  ctx.llm.registerAdapter(['mock'], new ImageCapableMockAdapter())
  await ctx.plugin(observation)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('hybrid-root-1'), { provider: 'mock', model: 'mock' })

  let seq = 0
  const execTool = (name: string, args: Record<string, unknown> = {}, caller: Agent = agent) => {
    seq += 1
    return ctx.tools.execute({
      name,
      callId: ToolCallId(`hybrid-call-${String(seq)}`),
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
    })
  }

  return {
    ctx,
    loop,
    agent,
    askedQuestions,
    setSelectAnswer: (fn: (q: AskUserQuestionItem) => string) => { selectAnswer = fn },
    execTool,
  }
}

describe('Direction 6: Computer-Use Hybrid (UIA + Geometry + SendInput)', () => {
  describe('mapImageCoordsToScreen', () => {
    it('maps HiDPI downscaled, negative multi-monitor, and DWM-cropped coordinates accurately', () => {
      const hidpiGeo: CaptureGeometry = {
        captureLeft: 0,
        captureTop: 0,
        cropWidth: 3840,
        cropHeight: 2160,
        outputWidth: 1920,
        outputHeight: 1080,
        capturedAt: '2026-11-24T12:00:00.000Z',
      }
      expect(observation.mapImageCoordsToScreen(0, 0, hidpiGeo)).toEqual({ x: 0, y: 0 })
      expect(observation.mapImageCoordsToScreen(480, 270, hidpiGeo)).toEqual({ x: 960, y: 540 })
      expect(observation.mapImageCoordsToScreen(1920, 1080, hidpiGeo)).toEqual({ x: 3839, y: 2159 })

      // Negative secondary monitor on the left: right edge clamps to -1, never leaking onto primary monitor x=0.
      const leftMonitorGeo: CaptureGeometry = {
        captureLeft: -2560,
        captureTop: -400,
        cropWidth: 2560,
        cropHeight: 1440,
        outputWidth: 1280,
        outputHeight: 720,
        capturedAt: '2026-11-24T12:00:00.000Z',
      }
      expect(observation.mapImageCoordsToScreen(0, 0, leftMonitorGeo)).toEqual({ x: -2560, y: -400 })
      expect(observation.mapImageCoordsToScreen(640, 360, leftMonitorGeo)).toEqual({ x: -1280, y: 320 })
      expect(observation.mapImageCoordsToScreen(1280, 720, leftMonitorGeo)).toEqual({ x: -1, y: 1039 })

      // Window DWM visible crop (7px invisible left border stripped) + 50% downscale.
      const dwmWindowGeo: CaptureGeometry = {
        captureLeft: 207,
        captureTop: 120,
        cropWidth: 1200,
        cropHeight: 900,
        outputWidth: 600,
        outputHeight: 450,
        capturedAt: '2026-11-24T12:00:00.000Z',
        pid: 4321,
        hwnd: 0x00120340,
      }
      expect(observation.mapImageCoordsToScreen(150, 100, dwmWindowGeo)).toEqual({ x: 507, y: 320 })
    })

    it('rejects out-of-bounds or non-finite coordinates with INVALID_ACTION', () => {
      const geo: CaptureGeometry = {
        captureLeft: 100,
        captureTop: 100,
        cropWidth: 800,
        cropHeight: 600,
        outputWidth: 800,
        outputHeight: 600,
        capturedAt: '2026-11-24T12:00:00.000Z',
      }
      const badCoords: ReadonlyArray<readonly [number, number]> = [
        [-1, 50],
        [50, -0.01],
        [801, 100],
        [100, 600.5],
        [Number.NaN, 10],
        [10, Number.POSITIVE_INFINITY],
      ]
      for (const [bx, by] of badCoords) {
        expect(() => observation.mapImageCoordsToScreen(bx, by, geo)).toThrow(
          expect.objectContaining({ code: 'INVALID_ACTION' }),
        )
      }
    })
  })

  describe('parsePowerShellUiTreeJson & parsePowerShellScreenshotJson', () => {
    it('enforces <= 60 cap, strips control chars, omits password values, and scrubs secret patterns', () => {
      const elements = Array.from({ length: 75 }, (_, idx) => {
        if (idx === 0) {
          return {
            id: 'pwd-field',
            role: 'Edit',
            name: 'Password\u0000\u0007Input\nBox',
            value: 'super-secret-raw-password',
            bounds: { x: 100, y: 200, w: 240, h: 32 },
            center: { x: 220, y: 216 },
            enabled: true,
            isPassword: true,
          }
        }
        if (idx === 1) {
          return {
            id: 'env-editor',
            role: 'Document',
            name: 'env\u001bfile',
            value: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl sk-abcdef1234567890',
            bounds: { x: 10, y: 20, w: 300, h: 100 },
            enabled: true,
          }
        }
        if (idx === 2) {
          return {
            id: 'kv-secret',
            role: 'Edit',
            name: 'ConfigField',
            value: 'DASHSCOPE_API_KEY=sk-live987654321 password=myHunter2Pass',
            bounds: { x: 10, y: 140, w: 300, h: 28 },
            enabled: true,
          }
        }
        if (idx === 3) {
          // Tiny 1x1 element must be skipped and not count toward the 60 cap.
          return {
            id: 'tiny-node',
            role: 'Button',
            name: 'Tiny',
            bounds: { x: 0, y: 0, w: 1, h: 20 },
            enabled: true,
          }
        }
        return {
          id: `btn-${String(idx)}`,
          role: 'Button',
          name: `${'名'.repeat(140)}\u0001`,
          value: '普通按钮值'.repeat(30),
          bounds: { x: idx * 10, y: 50, w: 80, h: 28 },
          enabled: idx % 2 === 0,
        }
      })

      const snapshot = observation.parsePowerShellUiTreeJson(
        JSON.stringify({
          ok: true,
          windowTitle: 'Avenlo\u0000 Settings\r\nWindow',
          processName: 'Avenlo\u0007',
          pid: 9001,
          truncated: false,
          visitedCount: 150,
          elapsedMs: 42,
          elements,
        }),
      )

      expect(snapshot.coordinateSpace).toBe('screen')
      expect(snapshot.windowTitle).toBe('Avenlo Settings Window')
      expect(snapshot.processName).toBe('Avenlo')
      expect(snapshot.elements).toHaveLength(60)
      expect(snapshot.truncated).toBe(true)
      expect(snapshot.elements.some(el => el.id === 'tiny-node')).toBe(false)

      const pwdEl = snapshot.elements[0]
      expect(pwdEl).toBeDefined()
      expect(pwdEl?.isPassword).toBe(true)
      expect(pwdEl !== undefined && 'value' in pwdEl).toBe(false)
      expect(pwdEl?.name).toBe('PasswordInput Box')
      expect(/\p{Cc}/u.test(pwdEl?.name ?? '')).toBe(false)

      const bearerEl = snapshot.elements[1]
      expect(bearerEl?.value).toContain('[REDACTED]')
      expect(bearerEl?.value).not.toContain('eyJhbGci')
      expect(bearerEl?.value).not.toContain('sk-abcdef1234567890')

      const kvEl = snapshot.elements[2]
      expect(kvEl?.value).toContain('[REDACTED]')
      expect(kvEl?.value).not.toContain('sk-live987654321')
      expect(kvEl?.value).not.toContain('myHunter2Pass')

      const truncatedEl = snapshot.elements[3]
      expect(Array.from(truncatedEl?.name ?? '').length).toBeLessThanOrEqual(120)
      expect(Array.from(truncatedEl?.value ?? '').length).toBeLessThanOrEqual(120)
      expect(/\p{Cc}/u.test(truncatedEl?.name ?? '')).toBe(false)
    })

    it('keeps parsePowerShellScreenshotJson backward compatible while parsing CaptureGeometry when present', () => {
      const legacy = observation.parsePowerShellScreenshotJson(
        JSON.stringify({
          ok: true,
          width: 1280,
          height: 720,
          pngBase64: Buffer.from(VALID_PNG_BYTES).toString('base64'),
        }),
      )
      expect(legacy.ok).toBe(true)
      if (legacy.ok) {
        expect('geometry' in legacy).toBe(false)
      }

      const withGeo = observation.parsePowerShellScreenshotJson(
        JSON.stringify({
          ok: true,
          width: 960,
          height: 540,
          captureLeft: -1920,
          captureTop: 12,
          cropWidth: 1920,
          cropHeight: 1080,
          pid: 3210,
          hwnd: 65552,
          pngBase64: Buffer.from(VALID_PNG_BYTES).toString('base64'),
        }),
      )
      expect(withGeo.ok).toBe(true)
      if (withGeo.ok) {
        expect(withGeo.geometry).toMatchObject({
          captureLeft: -1920,
          captureTop: 12,
          cropWidth: 1920,
          cropHeight: 1080,
          outputWidth: 960,
          outputHeight: 540,
          pid: 3210,
          hwnd: 65552,
        })
      }
    })
  })

  describe('normalizeHotkeyVirtualKeys & parseObservationAction', () => {
    it('normalizes 1-5 key chords with accurate VK codes and extended flags and rejects invalid combos', () => {
      expect(observation.normalizeHotkeyVirtualKeys(['Ctrl', 'Shift', 'S'])).toEqual([
        { vk: 0x11, extended: false },
        { vk: 0x10, extended: false },
        { vk: 0x53, extended: false },
      ])
      expect(observation.normalizeHotkeyVirtualKeys(['Win', 'ArrowLeft'])).toEqual([
        { vk: 0x5b, extended: true },
        { vk: 0x25, extended: true },
      ])
      expect(observation.normalizeHotkeyVirtualKeys(['Alt', 'F4'])).toEqual([
        { vk: 0x12, extended: false },
        { vk: 0x73, extended: false },
      ])
      expect(observation.normalizeHotkeyVirtualKeys(['Ctrl', 'Alt', 'Delete'])).toEqual([
        { vk: 0x11, extended: false },
        { vk: 0x12, extended: false },
        { vk: 0x2e, extended: true },
      ])
      expect(observation.normalizeHotkeyVirtualKeys(['PgDn'])).toEqual([{ vk: 0x22, extended: true }])
      expect(observation.normalizeHotkeyVirtualKeys(['PgUp'])).toEqual([{ vk: 0x21, extended: true }])
      expect(observation.normalizeHotkeyVirtualKeys(['Home'])).toEqual([{ vk: 0x24, extended: true }])
      expect(observation.normalizeHotkeyVirtualKeys(['End'])).toEqual([{ vk: 0x23, extended: true }])
      expect(observation.normalizeHotkeyVirtualKeys(['Insert'])).toEqual([{ vk: 0x2d, extended: true }])
      expect(observation.normalizeHotkeyVirtualKeys(['Enter'])).toEqual([{ vk: 0x0d, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['Tab'])).toEqual([{ vk: 0x09, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['Esc'])).toEqual([{ vk: 0x1b, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['Space'])).toEqual([{ vk: 0x20, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['Backspace'])).toEqual([{ vk: 0x08, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['9'])).toEqual([{ vk: 0x39, extended: false }])
      expect(observation.normalizeHotkeyVirtualKeys(['F16'])).toEqual([{ vk: 0x7f, extended: false }])

      const invalidChords: ReadonlyArray<readonly string[]> = [
        [],
        ['Ctrl', 'Alt', 'Shift', 'Win', 'A', 'B'],
        ['Ctrl', 'Control'],
        ['UnknownSuperKey'],
        ['Ctrl+S'],
        ['   '],
      ]
      for (const bad of invalidChords) {
        expect(() => observation.normalizeHotkeyVirtualKeys(bad)).toThrow(
          expect.objectContaining({ code: 'INVALID_ACTION' }),
        )
      }
    })

    it('parses all 6 ObservationAction kinds and rejects malformed inputs', () => {
      expect(observation.parseObservationAction({ action: 'click', x: 10, y: 20 }, 'Code')).toEqual({
        kind: 'click',
        target: 'Code',
        x: 10,
        y: 20,
        button: 'left',
      })
      expect(
        observation.parseObservationAction(
          { action: 'double_click', x: 30, y: 40, button: 'right', coordinate_space: 'image' },
          'Code',
        ),
      ).toEqual({
        kind: 'double_click',
        target: 'Code',
        x: 30,
        y: 40,
        button: 'right',
        coordinateSpace: 'image',
      })
      expect(
        observation.parseObservationAction(
          { action: 'scroll', x: 100, y: 200, delta_x: 1, delta_y: -3, coordinate_space: 'screen' },
          'screen',
        ),
      ).toEqual({
        kind: 'scroll',
        target: 'screen',
        x: 100,
        y: 200,
        deltaX: 1,
        deltaY: -3,
        coordinateSpace: 'screen',
      })
      expect(observation.parseObservationAction({ action: 'scroll', delta_y: -2 }, 'screen')).toEqual({
        kind: 'scroll',
        target: 'screen',
        deltaY: -2,
      })
      expect(observation.parseObservationAction({ action: 'type_text', text: '你好😀\n世界' }, 'Code')).toEqual({
        kind: 'type_text',
        target: 'Code',
        text: '你好😀\n世界',
      })
      expect(observation.parseObservationAction({ action: 'press_key', key: ' Escape ' }, 'Code')).toEqual({
        kind: 'press_key',
        target: 'Code',
        key: 'Escape',
      })
      expect(observation.parseObservationAction({ action: 'hotkey', keys: ['Ctrl', 'K'] }, 'Code')).toEqual({
        kind: 'hotkey',
        target: 'Code',
        keys: ['Ctrl', 'K'],
      })

      expect(() => observation.parseObservationAction({ action: 'scroll', x: 10, delta_y: -1 }, 'screen')).toThrow(
        expect.objectContaining({ code: 'INVALID_ACTION' }),
      )
      expect(() => observation.parseObservationAction({ action: 'scroll' }, 'screen')).toThrow(
        expect.objectContaining({ code: 'INVALID_ACTION' }),
      )
      expect(
        () => observation.parseObservationAction({ action: 'scroll', delta_y: -1, coordinate_space: 'image' }, 'screen'),
      ).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }))
      expect(
        () => observation.parseObservationAction({ action: 'click', x: 1, y: 2, coordinate_space: 'auto' }, 'screen'),
      ).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }))
    })
  })

  describe('Bootstrap script invariants & FakePowerShell round-trips', () => {
    it('enforces single Add-Type, STA Thread.Join(2500), SendInput layout, atomic hotkey, and IsProcessElevated', () => {
      const script = observation.buildPersistentPowerShellBootstrapScript()
      expect(script.match(/Add-Type -TypeDefinition/gu)).toHaveLength(1)
      expect(script).toContain('Add-Type -AssemblyName UIAutomationClient')
      expect(script).toContain('Add-Type -AssemblyName UIAutomationTypes')
      expect(script).toContain('AutomationElement.FromHandle')
      expect(script).not.toContain('RootElement')
      expect(script).toContain('ApartmentState.STA')
      expect(script).toContain('thread.Join(2500)')
      expect(script).toContain('LayoutKind.Explicit')
      expect(script).toContain('public struct MOUSEINPUT')
      expect(script).toContain('public struct KEYBDINPUT')
      expect(script).toContain('public struct HARDWAREINPUT')
      expect(script).toContain('KEYEVENTF_UNICODE')
      expect(script).not.toContain('Clipboard')
      expect(script).toContain('IsProcessElevated')
      expect(script).toContain('PROCESS_QUERY_LIMITED_INFORMATION')
      expect(script).toContain('TokenElevation')

      // Password check strictly precedes ValuePattern lookup in C# source.
      const pwdCheckPos = script.indexOf('cur.IsPassword')
      const valuePatternPos = script.indexOf('ValuePattern.Pattern')
      expect(pwdCheckPos).toBeGreaterThan(0)
      expect(valuePatternPos).toBeGreaterThan(pwdCheckPos)

      // SendHotkey submits one atomic SendInput array of length n * 2.
      const sendHotkeySlice = script.slice(script.indexOf('public static void SendHotkey'))
      expect(sendHotkeySlice).toContain('new INPUT[n * 2]')
      expect(sendHotkeySlice).toContain('SendInput((uint)inputs.Length, inputs, cbSize)')

      if (process.platform === 'win32') {
        const typeBootstrap = script.split('function Invoke-AvenloWindows')[0] ?? ''
        const probeCmd = [
          typeBootstrap,
          '[Runtime.InteropServices.Marshal]::SizeOf([type][AvenloWin32Capture+INPUT])',
        ].join('\n')
        const rawSize = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', probeCmd],
          { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
        ).trim()
        expect(Number(rawSize)).toBe(process.arch === 'ia32' ? 28 : 40)
      }
    })

    it('round-trips uia, geometry screenshots, double_click, scroll, type_text, and hotkey over PersistentPowerShellHost', async () => {
      const procs: FakeHybridPowerShell[] = []
      const host = new observation.PersistentPowerShellHost({
        spawnProcess: () => {
          const proc = new FakeHybridPowerShell((req, self) => {
            const id = String(req.id)
            if (req.op === 'uia') {
              self.reply({
                id,
                ok: true,
                stdout: JSON.stringify({
                  ok: true,
                  windowTitle: 'Avenlo - VS Code',
                  processName: 'Code',
                  pid: 101,
                  truncated: false,
                  visitedCount: 12,
                  elapsedMs: 18,
                  elements: [
                    {
                      id: 'e1',
                      role: 'button',
                      name: 'Run',
                      bounds: { x: 400, y: 80, w: 60, h: 28 },
                      center: { x: 430, y: 94 },
                      enabled: true,
                    },
                  ],
                }),
              })
              return
            }
            if (req.op === 'act') {
              const act = req.action as Record<string, unknown>
              self.reply({
                id,
                ok: true,
                receipt: { performed: String(act.kind) },
              })
            }
          })
          procs.push(proc)
          return proc
        },
      })

      const sig = new AbortController().signal
      const uiaRes = await host.execute(
        {
          op: 'uia',
          targetPid: 101,
          scope: { kind: 'primary', label: 'screen' },
          window: { title: 'Avenlo - VS Code', processName: 'Code' },
        },
        5000,
        sig,
      )
      const parsedTree = observation.parsePowerShellUiTreeJson(uiaRes.stdout ?? '')
      expect(parsedTree.elements).toHaveLength(1)
      expect(parsedTree.elements[0]?.center).toEqual({ x: 430, y: 94 })

      await host.execute(
        { op: 'act', action: { kind: 'double_click', target: 'Code', x: 430, y: 94, button: 'left' } },
        5000,
        sig,
      )
      await host.execute(
        { op: 'act', action: { kind: 'scroll', target: 'Code', x: 430, y: 200, deltaY: -3 } },
        5000,
        sig,
      )
      await host.execute(
        { op: 'act', action: { kind: 'type_text', target: 'Code', text: '测试😀\t\r\n' } },
        5000,
        sig,
      )
      await host.execute(
        { op: 'act', action: { kind: 'hotkey', target: 'Code', keys: ['Ctrl', 'Shift', 'P'] } },
        5000,
        sig,
      )

      const firstProc = procs[0]
      expect(firstProc).toBeDefined()
      expect(firstProc?.received).toHaveLength(5)
      const hotkeyWire = firstProc?.received[4]?.action as { readonly hotkeyVks?: unknown } | undefined
      expect(hotkeyWire?.hotkeyVks).toEqual([
        { vk: 0x11, extended: false },
        { vk: 0x10, extended: false },
        { vk: 0x50, extended: false },
      ])
      host.dispose()
    })
  })

  describe('Tools, CaptureGeometry cache lifecycle, untrusted framing, Plan Mode, and subagent isolation', () => {
    it('keeps pluginState summary-only (<= 8192 bytes) when include_ui_tree is true while framing tool JSON output', async () => {
      const sixtyElements: UiElementNode[] = Array.from({ length: 60 }, (_, idx) => ({
        id: `e${String(idx + 1)}`,
        role: 'button',
        name: `ExternalWindowButton_${String(idx + 1)}_${'长标题'.repeat(25)}`,
        value: `ValueText_${String(idx + 1)}_${'内容'.repeat(25)}`,
        bounds: { x: 100 + idx * 5, y: 200, w: 90, h: 30 },
        center: { x: 145 + idx * 5, y: 215 },
        enabled: true,
      }))

      const backend: ObservationBackend = {
        async listWindows() {
          return [{ id: 101, processName: 'Code', title: 'Avenlo Workspace' }]
        },
        async inspectScreen(req: ScreenInspectionRequest): Promise<ScreenInspectionResult> {
          return {
            target: req.target ?? 'screen',
            windows: [{ id: 101, processName: 'Code', title: 'Avenlo Workspace' }],
            activeWindow: { id: 101, processName: 'Code', title: 'Avenlo Workspace' },
            elementsSummary: 'Avenlo Workspace summary',
            ...(req.includeScreenshot === false ? {} : {
              screenshotPng: VALID_PNG_BYTES,
              screenshotWidth: 960,
              screenshotHeight: 540,
              captureGeometry: {
                captureLeft: 107,
                captureTop: 50,
                cropWidth: 1920,
                cropHeight: 1080,
                outputWidth: 960,
                outputHeight: 540,
                capturedAt: '2026-11-24T12:00:00.000Z',
                pid: 101,
                hwnd: 0x10020,
              },
            }),
            ...(req.includeUiTree === true ? {
              uiTree: {
                windowTitle: 'Avenlo Workspace',
                processName: 'Code',
                pid: 101,
                coordinateSpace: 'screen',
                truncated: true,
                visitedCount: 400,
                elapsedMs: 85,
                elements: sixtyElements,
              },
            } : {}),
          }
        },
      }

      const h = await createHybridHarness(backend)
      const res = await h.execTool('avenlo_observe_screen', {
        target: 'Code',
        include_screenshot: true,
        include_ui_tree: true,
      })
      const payload = parseToolJson(res)
      expect(payload.untrustedUiWarning).toBe(observation.UNTRUSTED_UI_WARNING)
      expect(String(payload.untrustedUiWarning)).toContain('外部桌面窗口')
      const uiTree = payload.uiTree as { readonly elements: unknown[]; readonly coordinateSpace: string } | undefined
      expect(uiTree?.coordinateSpace).toBe('screen')
      expect(uiTree?.elements).toHaveLength(60)
      expect(payload.captureGeometry).toMatchObject({
        captureLeft: 107,
        captureTop: 50,
        cropWidth: 1920,
        cropHeight: 1080,
        outputWidth: 960,
        outputHeight: 540,
      })

      const assembled = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
      const projected = readProjectedPluginState(assembled)
      expect(projected.bytes).toBeLessThanOrEqual(observation.OBSERVATION_MAX_BYTES)
      expect('uiTree' in projected.value).toBe(false)
      expect('captureGeometry' in projected.value).toBe(false)
      expect('elements' in projected.value).toBe(false)
      expect(assembled).not.toContain('ExternalWindowButton_1_')
    })

    it('defaults coordinate_space to screen, maps image coords via cached geometry, and invalidates on clear/panic/no-shot', async () => {
      const recordedActions: ObservationAction[] = []
      const backend: ObservationBackend = {
        async listWindows() {
          return [{ id: 501, processName: 'Code', title: 'Avenlo Window' }]
        },
        async inspectScreen(req: ScreenInspectionRequest): Promise<ScreenInspectionResult> {
          return {
            target: req.target ?? 'screen',
            windows: [{ id: 501, processName: 'Code', title: 'Avenlo Window' }],
            activeWindow: { id: 501, processName: 'Code', title: 'Avenlo Window' },
            elementsSummary: 'Ready',
            ...(req.includeScreenshot === false ? {} : {
              screenshotPng: VALID_PNG_BYTES,
              screenshotWidth: 960,
              screenshotHeight: 540,
              captureGeometry: {
                captureLeft: 200,
                captureTop: 100,
                cropWidth: 1920,
                cropHeight: 1080,
                outputWidth: 960,
                outputHeight: 540,
                capturedAt: '2026-11-24T12:00:00.000Z',
                pid: 501,
              },
            }),
          }
        },
        async performAction(action: ObservationAction) {
          recordedActions.push(action)
          return { performed: action.kind }
        },
      }

      const h = await createHybridHarness(backend)

      // 1. Calling coordinate_space='image' BEFORE any screenshot rejects immediately without prompting userQuestions.
      const beforeShot = await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 100,
        y: 100,
        coordinate_space: 'image',
      })
      expect(beforeShot.isError).toBe(true)
      expect(h.askedQuestions).toHaveLength(0)

      // 2. Capture screenshot -> caches CaptureGeometry for target 'Code'.
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: true })
      expect(h.askedQuestions).toHaveLength(1)

      // 3. Omitting coordinate_space MUST still default to 'screen' (NEVER auto-guess 'image'!).
      const defaultScreenClick = parseToolJson(
        await h.execTool('avenlo_observe_act', {
          target: 'Code',
          action: 'click',
          x: 300,
          y: 250,
        }),
      )
      expect(defaultScreenClick).toMatchObject({
        performed: 'click',
        coordinateSpace: 'screen',
        inputCoords: { x: 300, y: 250 },
        screenCoords: { x: 300, y: 250 },
      })
      expect(recordedActions.at(-1)).toMatchObject({ kind: 'click', x: 300, y: 250 })

      // 4. Explicit coordinate_space='image' maps (480, 270) -> (200 + 960, 100 + 540) = (1160, 640).
      const imageDblClick = parseToolJson(
        await h.execTool('avenlo_observe_act', {
          target: 'Code',
          action: 'double_click',
          x: 480,
          y: 270,
          coordinate_space: 'image',
        }),
      )
      expect(imageDblClick).toMatchObject({
        performed: 'double_click',
        coordinateSpace: 'image',
        inputCoords: { x: 480, y: 270 },
        screenCoords: { x: 1160, y: 640 },
      })
      expect(recordedActions.at(-1)).toMatchObject({
        kind: 'double_click',
        x: 1160,
        y: 640,
        coordinateSpace: 'screen',
      })

      // 5. observeScreen with include_screenshot=false explicitly invalidates cached geometry for that target!
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: false })
      const afterNoShot = await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 100,
        y: 100,
        coordinate_space: 'image',
      })
      expect(afterNoShot.isError).toBe(true)

      // 6. Re-capture screenshot, verify scroll in image space works, then clear via avenlo_observe_clear -> invalidated!
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: true })
      const scrollReceipt = parseToolJson(
        await h.execTool('avenlo_observe_act', {
          target: 'Code',
          action: 'scroll',
          x: 100,
          y: 50,
          delta_y: -3,
          coordinate_space: 'image',
        }),
      )
      expect(scrollReceipt).toMatchObject({
        performed: 'scroll',
        coordinateSpace: 'image',
        inputCoords: { x: 100, y: 50 },
        screenCoords: { x: 400, y: 200 },
      })

      await h.execTool('avenlo_observe_clear')
      const afterClear = await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 100,
        y: 50,
        coordinate_space: 'image',
      })
      expect(afterClear.isError).toBe(true)

      // 7. Re-capture screenshot, then emit avenlo/panic-silent(true) -> invalidated!
      await h.execTool('avenlo_observe_screen', { target: 'Code', include_screenshot: true })
      h.ctx.emit('avenlo/panic-silent', true)
      const afterPanic = await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'click',
        x: 100,
        y: 50,
        coordinate_space: 'image',
      })
      expect(afterPanic.isError).toBe(true)
    })

    it('denies avenlo_observe_act in Plan Mode (read-only) and blocks delegated subagents across all hybrid tools', async () => {
      const executed: ObservationAction[] = []
      const backend: ObservationBackend = {
        async listWindows() {
          return [{ id: 10, processName: 'Code', title: 'Editor' }]
        },
        async inspectScreen(req) {
          return {
            target: req.target ?? 'screen',
            windows: [{ id: 10, processName: 'Code', title: 'Editor' }],
            ...(req.includeUiTree === true ? {
              uiTree: {
                windowTitle: 'Editor',
                processName: 'Code',
                pid: 10,
                coordinateSpace: 'screen',
                truncated: false,
                visitedCount: 1,
                elapsedMs: 5,
                elements: [],
              },
            } : {}),
          }
        },
        async performAction(action) {
          executed.push(action)
          return { performed: action.kind }
        },
      }

      const h = await createHybridHarness(backend)

      // Plan Mode contract: screen observe has planAccess='read', while act has planAccess=undefined AND rejects readOnly execution.
      const screenDef = h.agent.ctx.tools.get('avenlo_observe_screen', h.agent)
      const actDef = h.agent.ctx.tools.get('avenlo_observe_act', h.agent)
      expect(screenDef?.planAccess).toBe('read')
      expect(actDef?.planAccess).toBeUndefined()

      const origIsReadOnly = h.agent.ctx.tools.isReadOnly.bind(h.agent.ctx.tools)
      h.agent.ctx.tools.isReadOnly = () => true
      try {
        if (actDef === undefined) throw new Error('missing avenlo_observe_act')
        const callId = ToolCallId('plan-mode-direct-call')
        const readOnlyRunCtx: ToolRunContext = {
          name: 'avenlo_observe_act',
          callId,
          rootCallId: callId,
          token: Symbol('plan-mode') as ToolExecutionToken,
          arguments: { action: 'hotkey', keys: ['Ctrl', 'S'] },
          agent: h.agent,
          signal: new AbortController().signal,
          deferContext() {},
          concludeTurn() {},
        }
        await expect(
          actDef.execute({ action: 'hotkey', keys: ['Ctrl', 'S'] }, readOnlyRunCtx),
        ).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      } finally {
        h.agent.ctx.tools.isReadOnly = origIsReadOnly
      }
      expect(executed).toHaveLength(0)

      // Subagent denial: child agent receives no tools and direct execution fails with SUBAGENT_DENIED before prompting.
      const subHandle = await h.ctx.agents.create({
        sessionId: SessionId('hybrid-subagent-1'),
        parentAgent: h.agent,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      cleanups.push(() => subHandle.dispose())

      expect(subHandle.agent.ctx.tools.get('avenlo_observe_screen', subHandle.agent)).toBeUndefined()
      expect(subHandle.agent.ctx.tools.get('avenlo_observe_act', subHandle.agent)).toBeUndefined()

      const subScreen = await h.execTool('avenlo_observe_screen', { include_ui_tree: true }, subHandle.agent)
      expect(subScreen.isError).toBe(true)
      const subHotkey = await h.execTool(
        'avenlo_observe_act',
        { action: 'hotkey', keys: ['Ctrl', 'S'] },
        subHandle.agent,
      )
      expect(subHotkey.isError).toBe(true)
      expect(h.askedQuestions).toHaveLength(0)
      expect(executed).toHaveLength(0)
    })
  })
})
