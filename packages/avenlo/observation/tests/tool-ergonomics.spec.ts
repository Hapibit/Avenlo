import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { ObservationConsentManager } from '../src/consent.ts'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import observationPlugin from '../src/index.ts'
import { createPtcGuiBindings } from '../src/ptc-gui-bridge.ts'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController } from '../src/tools.ts'
import { extractBatchStepRaw, isReadOnlyL1Operation, normalizeActToolArgs, normalizeL1ConnectorParams } from '../src/tools-schemas-parse.ts'
import { CONTROL_ALLOW_SESSION_LABEL, OBSERVE_ALLOW_SESSION_LABEL } from '../src/types.ts'
import type { ObservationAction } from '../src/types.ts'

describe('observation tool ergonomics regressions', () => {
  let tempDir = ''
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-obs-ergo-'))
    vi.stubEnv('DSH_HOME', tempDir)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (tempDir.length > 0) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('accepts camelCase step aliases in avenlo_observe_act batch and documents WinCOM targets in avenlo_observe_l1', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      const label = q.id.includes('control') ? CONTROL_ALLOW_SESSION_LABEL : OBSERVE_ALLOW_SESSION_LABEL
      return { answers: [{ id: q.id, selected: [label] }] }
    })

    const receivedActions: ObservationAction[] = []
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 101, processName: 'Editor', title: 'Editor', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({ target: 'Editor' }),
      performAction: async (action: ObservationAction) => {
        receivedActions.push(action)
        return { performed: action.kind }
      },
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const ext = ctx.get('avenloObservationExtensions')!
    ext.registerL1Connector({
      id: 'wincom',
      supports: () => true,
      execute: async () => ({ handled: true, ok: true, data: {} }),
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-ergo-batch'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // camelCase step aliases must pass JSON schema validation (steps.items.additionalProperties: true)
    // and normalize cleanly inside normalizeActToolArgs.
    const batchRes = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('batch-camel-aliases'),
      arguments: {
        action: 'batch',
        target: 'Editor',
        steps: [
          { action: 'click', x: 40, y: 50, coordinateSpace: 'screen' },
          { action: 'wait', durationMs: 60 },
          { action: 'drag', x: 10, y: 20, toX: 80, toY: 90 },
        ],
      },
      agent,
      signal: sig,
    })
    expect(batchRes.isError, JSON.stringify(batchRes)).toBe(false)
    expect(receivedActions.map(a => a.kind)).toEqual(['click', 'wait', 'drag'])
    expect(receivedActions[1]).toMatchObject({ kind: 'wait', durationMs: 60 })
    expect(receivedActions[2]).toMatchObject({ kind: 'drag', toX: 80, toY: 90 })

    // avenlo_observe_l1 schema documents WinCOM target values & core operations, and planAccess gates read-only ops only.
    const l1Tool = ctx.tools.get('avenlo_observe_l1', agent)
    const l1Schema = l1Tool?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(l1Schema?.properties?.target?.description).toMatch(/excel/i)
    expect(l1Schema?.properties?.operation?.description).toMatch(/read_range/i)
    expect(isReadOnlyL1Operation('wincom', 'read_range')).toBe(true)
    expect(isReadOnlyL1Operation('win11_mcp', 'get_auth_token')).toBe(false)
    expect(typeof l1Tool?.planAccess).toBe('function')
    if (typeof l1Tool?.planAccess === 'function') {
      expect(l1Tool.planAccess({ connector: 'wincom', operation: 'read_range' })).toBe('read')
      expect(l1Tool.planAccess({ connector: 'win11_mcp', operation: 'get_auth_token' })).toBeUndefined()
    }

    // Batch rejects non-boolean fromZoom instead of silently ignoring it.
    const badBatchBool = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('batch-bad-bool'),
      arguments: {
        action: 'batch',
        target: 'Editor',
        steps: [{ action: 'click', x: 10, y: 10, fromZoom: 'true' }],
      },
      agent,
      signal: sig,
    })
    expect(badBatchBool.isError).toBe(true)

    // C2: DesktopSkillStore round-trips `open_url` steps cleanly (skillStepJsonSchema shares SKILL_ATOMIC_ACTIONS).
    const skillStore = createDesktopSkillStore({ dshHome: tempDir })
    const nowIso = new Date().toISOString()
    await skillStore.saveSkill({
      id: 'open-docs',
      name: '打开文档',
      description: '打开官方文档站',
      steps: [{ stepIndex: 0, action: 'open_url', riskTier: 'R1', textTemplate: 'https://example.com' }],
      parameters: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }, true)
    const reloaded = await skillStore.getSkill('open-docs')
    expect(reloaded?.steps[0]?.action).toBe('open_url')

    // P2: avenlo_browser_act accepts flat browser_dialog(action:'dismiss') without turning into R2 accept,
    // and rejects browser_dialog with missing action.
    const browserCalls: Array<{ toolName: string; args: Record<string, unknown> }> = []
    const browserConsent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { browserConsent.dispose() })
    ext.registerBrowserLane(createBrowserLaneProvider({
      ctx,
      consent: browserConsent,
      resolveBackend: () => ({
        browserTool: async (toolName, toolArgs) => {
          browserCalls.push({ toolName, args: toolArgs })
          return { ok: true, text: 'ok', rawJson: '{}', isError: false }
        },
      }),
    }))
    const flatDismiss = await ctx.tools.execute({
      name: 'avenlo_browser_act',
      callId: ToolCallId('browser-flat-dismiss'),
      arguments: { tool_name: 'browser_dialog', action: 'dismiss' },
      agent,
      signal: sig,
    })
    expect(flatDismiss.isError, JSON.stringify(flatDismiss)).toBe(false)
    expect(browserCalls[0]).toEqual({ toolName: 'browser_dialog', args: { action: 'dismiss' } })

    const missingDialogAction = await ctx.tools.execute({
      name: 'avenlo_browser_act',
      callId: ToolCallId('browser-empty-dialog'),
      arguments: { tool_name: 'browser_dialog', args: {} },
      agent,
      signal: sig,
    })
    expect(missingDialogAction.isError).toBe(true)
  })

  it('forwards description and query aliases in PTC gui.zoom when instruction is omitted', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('ptc-zoom-alias'), { provider: 'mock', model: 'mock' })

    const states = new ObservationStateRegistry(ctx, 8192)
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(async () => {
      consent.dispose()
      await states.dispose()
    })
    const controller = new ObservationController(ctx, consent, states, () => ({
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
    }))

    const zoomInputs: Array<{ description?: string; query?: string }> = []
    vi.spyOn(controller, 'zoomScreen').mockImplementation(async (_caller, input) => {
      zoomInputs.push({
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.query === undefined ? {} : { query: input.query }),
      })
      return {
        zoomId: 'z-1',
        target: 'screen',
        pid: 1,
        windowId: '1',
        fromZoom: true,
        untrustedUiWarning: 'untrusted',
      }
    })

    const { api } = createPtcGuiBindings({
      agent,
      controller,
      consent,
      signal: new AbortController().signal,
    })

    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, description: '登录按钮' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, query: '搜索框' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, instruction: '   ', description: '空串回退目标' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, instruction: '提交按钮', description: 'fallback' })

    expect(zoomInputs).toEqual([
      { description: '登录按钮' },
      { description: '搜索框' },
      { description: '空串回退目标' },
      { description: '提交按钮' },
    ])
  })

  it('rejects unknown keys and dual alias conflicts in normalizeActToolArgs and normalizes L1 snake_case params', () => {
    expect(() => normalizeActToolArgs({ action: 'click', coordinates: [10, 20] } as never))
      .toThrow('坐标请分别传数值 x 与 y')
    expect(() => normalizeActToolArgs({ action: 'click', selector: '#save' } as never))
      .toThrow('控件定位请传 element_id')
    expect(() => normalizeActToolArgs({ action: 'click', x: 10, y: 20, from_zoom: true, fromZoom: true }))
      .toThrow('请勿同时传入 from_zoom 与别名 fromZoom')

    expect(normalizeL1ConnectorParams({ max_chars: 4000, output_path: 'out.pdf', sheet: 'Sheet1' }))
      .toEqual({ maxChars: 4000, outputPath: 'out.pdf', sheet: 'Sheet1' })
    expect(() => normalizeL1ConnectorParams({ maxChars: 100, max_chars: 200 }))
      .toThrow('请勿同时传入 maxChars 与别名 max_chars')
    expect(() => normalizeL1ConnectorParams({ max_chars: '4000' }))
      .toThrow(ToolArgsError)
    expect(() => normalizeActToolArgs({ action: 'click', elementId: 123 } as never))
      .toThrow(ToolArgsError)
    expect(() => extractBatchStepRaw({ action: 'click', coordinates: [10, 20] }, 0))
      .toThrow(ToolArgsError)
    expect(() => extractBatchStepRaw({ action: 'click', element_id: 'e1', elementId: 'e2' }, 0))
      .toThrow(ToolArgsError)
  })
})
