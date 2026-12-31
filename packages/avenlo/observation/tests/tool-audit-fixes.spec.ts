import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ObservationConsentManager } from '../src/consent.ts'
import * as observationPlugin from './_test-barrel.ts'
import { PTC_GUI_TOOL_NAME, registerPtcGuiTool } from '../src/ptc-gui-bridge.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController, ObservationExtensionHub } from '../src/tools.ts'
import { buildObservationToolDefinitions, parseObservationAction, type ObservationToolControllerContract } from '../src/tools-schemas.ts'
import type { ObservationBackend } from '../src/types.ts'

const SHARED_ATOMIC_FIELD_NAMES = [
  'target', 'element_id', 'element_token', 'snapshot_id', 'from_zoom', 'zoom_id',
  'delivery_mode', 'x', 'y', 'to_x', 'to_y', 'coordinate_space', 'button',
  'delta_x', 'delta_y', 'text', 'key', 'keys', 'url', 'duration_ms',
  'automation_id', 'name', 'control_type', 'pattern',
] as const

interface SchemaNodeLike {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly items?: SchemaNodeLike
  readonly properties?: Record<string, SchemaNodeLike>
  readonly required?: readonly string[]
  readonly description?: string
}

function provideOptionalService(ctx: Context, name: string, value: unknown): void {
  const provideFn: unknown = Reflect.get(ctx, 'provide')
  const setFn: unknown = Reflect.get(ctx, 'set')
  if (typeof provideFn === 'function') Reflect.apply(provideFn, ctx, [name])
  if (typeof setFn === 'function') Reflect.apply(setFn, ctx, [name, value])
}

function asOwnerRemote(ctx: Context) {
  const sig = new AbortController().signal
  const invocation = {
    peer: { principal: { kind: 'owner' as const } },
    signal: sig,
    emit() {},
  }
  return {
    remote: ctx.extend({ invocation }).avenloObservationUi,
    sig,
  }
}

function makeStubController(): ObservationToolControllerContract {
  return {
    supportsZoom: () => true,
    supportsControlActions: () => true,
    getExtensions: () => ({
      registerOcrProvider: () => () => {},
      registerBrowserLane: () => () => {},
      registerVisionGrounder: () => () => {},
      registerL1Connector: () => () => {},
      registerPlatformAdapter: () => () => {},
      registerSkillStore: () => () => {},
      getBrowserLane: () => ({ id: 'stub-cdp', execute: vi.fn(), clearSession: vi.fn(), dispose: vi.fn() }),
      getSkillStore: () => ({ listSkills: vi.fn(), getSkill: vi.fn(), saveSkill: vi.fn(), deleteSkill: vi.fn() }),
      getL1Connectors: () => [],
    }),
    observeWindows: vi.fn(async () => ({
      observedAt: new Date().toISOString(),
      target: 'screen',
      windows: [],
      epistemicNote: '仅代表当时可见界面，不自动证明用户情绪、卡住或程序正确' as const,
    })),
    observeScreenWithAttachment: vi.fn(async () => ({
      snapshot: {
        observedAt: new Date().toISOString(),
        target: 'screen',
        windows: [],
        epistemicNote: '仅代表当时可见界面，不自动证明用户情绪、卡住或程序正确' as const,
      },
    })),
    zoomScreen: vi.fn(async () => ({
      zoomId: 'z1',
      target: 'screen',
      pid: 1,
      windowId: '1',
      fromZoom: true as const,
      untrustedUiWarning: 'untrusted',
    })),
    clearSession: vi.fn(() => ({ cleared: true as const, sessionId: 's' })),
    performControlAction: vi.fn<ObservationToolControllerContract['performControlAction']>(async (_agent, raw) => ({
      performed: raw.action,
      target: raw.target ?? 'screen',
      coordinateSpace: 'screen',
      executedAt: new Date().toISOString(),
      ok: true,
    })),
    performBrowserAction: vi.fn<ObservationToolControllerContract['performBrowserAction']>(async (_agent, req) => ({
      toolName: req.toolName,
      ok: true,
      output: {},
    })),
    listDesktopSkills: vi.fn(async () => ({ count: 0, skills: [] })),
    saveDesktopSkill: vi.fn(async () => ({
      id: 'sk',
      name: 'sk',
      description: 'sk',
      steps: [],
      parameters: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })),
    replayDesktopSkill: vi.fn<ObservationToolControllerContract['replayDesktopSkill']>(async (_agent, input) => ({
      ok: true,
      skillId: input.skillId,
      completedSteps: 1,
      totalSteps: 1,
      status: 'completed' as const,
      stepResults: [],
      elapsedMs: 1,
    })),
    executeL1Connector: vi.fn(async () => ({ lane: 'gui_fallback' as const })),
  }
}

describe('observation tool audit P0/P1 regressions', () => {
  let tempHome = ''
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'avenlo-obs-audit-'))
    vi.stubEnv('DSH_HOME', tempHome)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const fn of cleanups.splice(0).reverse()) await fn()
    if (tempHome.length > 0) {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('trims duplicated 24-field descriptions from avenlo_observe_act steps.items while retaining all types and enums', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-audit-schema-trim'), { provider: 'mock', model: 'mock' })
    const controller = makeStubController()
    for (const def of buildObservationToolDefinitions(agent, controller, new AbortController().signal)) {
      agent.ctx.tools.register(def)
    }

    const actSchema = ctx.tools.getAll(agent).find(s => s.name === 'avenlo_observe_act')
    expect(actSchema).toBeDefined()
    const serializedBytes = Buffer.byteLength(
      JSON.stringify({ name: actSchema?.name, description: actSchema?.description, parameters: actSchema?.parameters }),
      'utf8',
    )
    expect(serializedBytes).toBeLessThan(7_200)

    const params = actSchema?.parameters as SchemaNodeLike | undefined
    const topProps = params?.properties ?? {}
    const stepsSchema = topProps['steps']
    expect(stepsSchema?.description).toContain('顶层同名参数')
    const stepProps = stepsSchema?.items?.properties ?? {}

    expect(stepProps['action']?.type).toBe('string')
    expect(stepProps['action']?.enum).toContain('click')
    expect(stepsSchema?.items?.required).toContain('action')
    expect(topProps['mouseSpeed']?.enum).toEqual(['instant', 'fast', 'natural'])
    expect(Object.hasOwn(stepProps, 'mouseSpeed')).toBe(false)

    for (const field of SHARED_ATOMIC_FIELD_NAMES) {
      const topField = topProps[field]
      const stepField = stepProps[field]
      expect(topField, `missing top-level ${field}`).toBeDefined()
      expect(typeof topField?.description, `top-level ${field} must keep description`).toBe('string')
      expect((topField?.description ?? '').length).toBeGreaterThan(0)

      expect(stepField, `missing steps.items.properties.${field}`).toBeDefined()
      expect(stepField?.description, `steps.items.properties.${field} must omit duplicated description`).toBeUndefined()
      expect(stepField?.type).toBe(topField?.type)
      if (topField?.enum !== undefined) {
        expect(stepField?.enum).toEqual(topField.enum)
      }
      if (topField?.items !== undefined) {
        expect(stepField?.items).toEqual(topField.items)
      }
    }

    // Schema validation still enforces child step constraints (e.g. enum on coordinate_space).
    const sig = new AbortController().signal
    const validBatch = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('audit-batch-ok'),
      arguments: {
        action: 'batch',
        steps: [{ action: 'click', x: 10, y: 20, coordinate_space: 'screen' }],
      },
      agent,
      signal: sig,
    })
    expect(validBatch.isError).toBe(false)

    const invalidBatch = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('audit-batch-bad-enum'),
      arguments: {
        action: 'batch',
        steps: [{ action: 'click', x: 10, y: 20, coordinate_space: 'bogus_space' }],
      },
      agent,
      signal: sig,
    })
    expect(invalidBatch.isError).toBe(true)
  })

  it('does not force strictReadOnly -> sandbox-unavailable on partial sandbox enforcement while failing closed under requiresReadOnlyProcess', async () => {
    interface CapturedPtcRequest {
      readonly strictReadOnly?: true
      readonly sandboxPolicy?: { readonly mode: string }
    }

    async function runPtcScenario(options: {
      readonly sessionId: string
      readonly sandbox?: unknown
      readonly requiresReadOnlyProcess?: boolean
      readonly failOnStrictReadOnly?: boolean
    }) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)

      const capturedRequests: CapturedPtcRequest[] = []
      provideOptionalService(ctx, 'ptcRuntime', {
        language: 'typescript',
        supportsStrictReadOnlyProcess: true,
        timeout: { defaultMs: 10_000, maxMs: 30_000 },
        resolve: (req: CapturedPtcRequest & { readonly program: string; readonly bindings: unknown[] }) => {
          capturedRequests.push({
            ...(req.strictReadOnly === undefined ? {} : { strictReadOnly: req.strictReadOnly }),
            ...(req.sandboxPolicy === undefined ? {} : { sandboxPolicy: req.sandboxPolicy }),
          })
          return { ...req, cwd: tempHome, timeoutMs: 10_000 }
        },
        run: async (spec: CapturedPtcRequest) => {
          if (options.failOnStrictReadOnly === true && spec.strictReadOnly === true) {
            return {
              logs: [],
              sandbox: { mode: 'read-only', denied: false, enforcement: 'partial' },
              error: {
                kind: 'sandbox-unavailable',
                message: 'This program requires a runner that provides full read-only enforcement.',
              },
            }
          }
          return {
            logs: ['ok'],
            value: { ok: true },
            sandbox: {
              mode: 'read-only',
              denied: false,
              enforcement: spec.strictReadOnly === true ? 'full' : 'partial',
            },
          }
        },
      })

      if (options.sandbox !== undefined) {
        provideOptionalService(ctx, 'sandbox', options.sandbox)
      }
      if (options.requiresReadOnlyProcess !== undefined) {
        provideOptionalService(ctx, 'sandboxPolicy', {
          resolve: () => ({ mode: 'workspace-write', workspaceRoot: tempHome }),
          requiresReadOnlyProcess: () => options.requiresReadOnlyProcess === true,
        })
      }

      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen' }),
        performAction: async action => ({ performed: action.kind }),
      }
      const consent = new ObservationConsentManager(ctx)
      const states = new ObservationStateRegistry(ctx)
      const controller = new ObservationController(ctx, consent, states, () => backend, new ObservationExtensionHub())
      const loop = await mountChatAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId(options.sessionId), { provider: 'mock', model: 'mock' })
      await states.attach(agent.session.id)
      const lifetime = new AbortController()
      const disposePtc = registerPtcGuiTool(agent, controller, consent, lifetime.signal, { resolveBackend: () => backend })
      cleanups.push(async () => {
        disposePtc()
        lifetime.abort()
        consent.dispose()
        await states.dispose()
      })

      const res = await executeSingleTool(ctx, {
        name: PTC_GUI_TOOL_NAME,
        callId: ToolCallId(`call-${options.sessionId}`),
        arguments: { code: 'return { ok: true }' },
        agent,
        signal: new AbortController().signal,
      })
      return { res, capturedRequests }
    }

    // 1. status().enforcement === 'partial' -> omits strictReadOnly, keeps mode: 'read-only', succeeds on Windows!
    const partialStatus = await runPtcScenario({
      sessionId: 'ptc-partial-status',
      sandbox: { status: () => ({ enforcement: 'partial' }) },
      failOnStrictReadOnly: true,
    })
    expect(partialStatus.res.isError).toBe(false)
    expect(partialStatus.capturedRequests).toHaveLength(1)
    expect(partialStatus.capturedRequests[0]?.sandboxPolicy?.mode).toBe('read-only')
    expect(partialStatus.capturedRequests[0]?.strictReadOnly).toBeUndefined()

    // 2. status().enforcement === 'none' -> omits strictReadOnly, keeps mode: 'read-only'.
    const noneStatus = await runPtcScenario({
      sessionId: 'ptc-none-status',
      sandbox: { status: () => ({ enforcement: 'none' }) },
      failOnStrictReadOnly: true,
    })
    expect(noneStatus.res.isError).toBe(false)
    expect(noneStatus.capturedRequests[0]?.strictReadOnly).toBeUndefined()

    // 3. status().enforcement === 'full' -> requests strictReadOnly: true.
    const fullStatus = await runPtcScenario({
      sessionId: 'ptc-full-status',
      sandbox: { status: () => ({ enforcement: 'full' }) },
    })
    expect(fullStatus.res.isError).toBe(false)
    expect(fullStatus.capturedRequests[0]?.strictReadOnly).toBe(true)

    // 4. Real LocalSandboxProvider shape (confine() without status(), Windows ACL enforcement: 'partial') -> succeeds!
    const confinePartial = await runPtcScenario({
      sessionId: 'ptc-confine-partial',
      sandbox: {
        confine: async (argv: readonly string[]) => ({
          argv: [...argv],
          enforcement: 'partial',
          denialSignatures: [],
          runnerFailureRules: [],
        }),
      },
      failOnStrictReadOnly: true,
    })
    expect(confinePartial.res.isError).toBe(false)
    expect(confinePartial.capturedRequests[0]?.strictReadOnly).toBeUndefined()

    // 5. Real LocalSandboxProvider shape on macOS/Linux (confine() returning 'full') -> requests strictReadOnly: true.
    const confineFull = await runPtcScenario({
      sessionId: 'ptc-confine-full',
      sandbox: {
        confine: async (argv: readonly string[]) => ({
          argv: [...argv],
          enforcement: 'full',
          denialSignatures: [],
          runnerFailureRules: [],
        }),
      },
    })
    expect(confineFull.res.isError).toBe(false)
    expect(confineFull.capturedRequests[0]?.strictReadOnly).toBe(true)

    // 6. Security invariant: requiresReadOnlyProcess(session) === true STILL enforces strictReadOnly: true -> fail-closed!
    const restrictedPractice = await runPtcScenario({
      sessionId: 'ptc-practice-strict',
      sandbox: { status: () => ({ enforcement: 'partial' }) },
      requiresReadOnlyProcess: true,
      failOnStrictReadOnly: true,
    })
    expect(restrictedPractice.res.isError).toBe(true)
    expect(restrictedPractice.capturedRequests[0]?.strictReadOnly).toBe(true)

    // 7. No sandbox mounted (test stub) -> preserves strictReadOnly: true when runtime advertises it.
    const noSandbox = await runPtcScenario({
      sessionId: 'ptc-no-sandbox',
    })
    expect(noSandbox.res.isError).toBe(false)
    expect(noSandbox.capturedRequests[0]?.strictReadOnly).toBe(true)
  })

  it('gates control-mutating extension tools behind enableControl and hot-toggles cleanly', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    provideOptionalService(ctx, 'ptcRuntime', {
      language: 'typescript',
      supportsStrictReadOnlyProcess: true,
      timeout: { defaultMs: 10_000, maxMs: 30_000 },
      resolve: (req: Record<string, unknown>) => ({ ...req, cwd: tempHome, timeoutMs: 10_000 }),
      run: async () => ({ logs: [], value: { ok: true } }),
    })

    const customBackend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
      performAction: async action => ({ performed: action.kind }),
    }
    ctx.provide('avenloObservationBackend', customBackend)
    await ctx.plugin(observationPlugin, { enableControl: false })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-audit-ctrl-gate'), { provider: 'mock', model: 'mock' })

    const controlTools = [
      'avenlo_observe_act',
      'avenlo_browser_act',
      'avenlo_observe_save_skill',
      'avenlo_observe_replay_skill',
      'avenlo_observe_ptc',
    ] as const
    const readOnlyTools = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_clear',
      'avenlo_observe_list_skills',
      'avenlo_observe_l1',
    ] as const

    // Static Startup Tool Trim (KV-Cache frozen): sessions started while enableControl=false
    // MUST omit mutating control tools while retaining read-only observation tools.
    const initialNames = ctx.tools.getAll(agent).map(s => s.name)
    for (const toolName of readOnlyTools) {
      expect(initialNames, `read-only tool ${toolName} should remain registered`).toContain(toolName)
    }
    for (const toolName of controlTools) {
      expect(initialNames, `control tool ${toolName} must be omitted when enableControl=false`).not.toContain(toolName)
    }

    const sigCall = new AbortController().signal
    const blockedAct = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-audit-disabled-act'),
      arguments: { action: 'press_key', key: 'Enter' },
      agent,
      signal: sigCall,
    })
    expect(blockedAct.isError).toBe(true)

    const blockedPtc = await executeSingleTool(ctx, {
      name: 'avenlo_observe_ptc',
      callId: ToolCallId('obs-audit-disabled-ptc'),
      arguments: { code: 'return 1' },
      agent,
      signal: sigCall,
    })
    expect(blockedPtc.isError).toBe(true)

    // Hot-enabling control keeps the existing session frozen (zero runtime tools[] mutation),
    // while a newly created session registers all control tools and can execute them.
    const { remote, sig } = asOwnerRemote(ctx)
    await remote.setControlEnabled(true, sig)
    expect(ctx.tools.getAll(agent).map(s => s.name)).toEqual(initialNames)

    const enabledAgent = await loop.create(SessionId('obs-audit-ctrl-enabled'), { provider: 'mock', model: 'mock' })
    const enabledNames = ctx.tools.getAll(enabledAgent).map(s => s.name)
    for (const toolName of [...readOnlyTools, ...controlTools]) {
      expect(enabledNames, `tool ${toolName} should register for sessions started with enableControl=true`).toContain(toolName)
    }

    const allowedAct = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-audit-enabled-act'),
      arguments: { action: 'press_key', key: 'Enter' },
      agent: enabledAgent,
      signal: sigCall,
    })
    expect(allowedAct.isError, JSON.stringify(allowedAct)).toBe(false)

    // Hot-disabling control immediately blocks mutating calls while keeping static tool list frozen.
    await remote.setControlEnabled(false, sig)
    expect(ctx.tools.getAll(enabledAgent).map(s => s.name)).toEqual(enabledNames)

    const blockedAgain = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-audit-disabled-again'),
      arguments: { action: 'press_key', key: 'Enter' },
      agent: enabledAgent,
      signal: sigCall,
    })
    expect(blockedAgain.isError).toBe(true)
  })

  it('keeps avenlo_observe_act steps.items.properties 100% accepted by parseObservationAction (no mouseSpeed or schema-parser drift)', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-w45-step-parity'), { provider: 'mock', model: 'mock' })
    const controller = makeStubController()
    const actDef = buildObservationToolDefinitions(agent, controller, new AbortController().signal)
      .find(d => d.name === 'avenlo_observe_act')
    expect(actDef).toBeDefined()

    const params = actDef?.parameters as SchemaNodeLike | undefined
    const stepProps = params?.properties?.['steps']?.items?.properties ?? {}
    expect(Object.hasOwn(stepProps, 'mouseSpeed')).toBe(false)

    // Build a valid step exercising EVERY declared key in steps.items.properties and assert parseObservationAction accepts it.
    const sampleStepForKey: Record<string, Record<string, unknown>> = {
      action: { action: 'click', x: 10, y: 20 },
      target: { action: 'click', target: 'Code', x: 10, y: 20 },
      element_id: { action: 'click', element_id: 'e1', x: 10, y: 20 },
      element_token: { action: 'click', element_token: 'tok-1', snapshot_id: 'snap-1', x: 10, y: 20 },
      snapshot_id: { action: 'click', element_token: 'tok-1', snapshot_id: 'snap-1', x: 10, y: 20 },
      from_zoom: { action: 'click', x: 10, y: 20, from_zoom: true, coordinate_space: 'image' },
      zoom_id: { action: 'click', x: 10, y: 20, from_zoom: true, zoom_id: 'z-1', coordinate_space: 'image' },
      delivery_mode: { action: 'click', x: 10, y: 20, delivery_mode: 'foreground' },
      x: { action: 'click', x: 10, y: 20 },
      y: { action: 'click', x: 10, y: 20 },
      to_x: { action: 'drag', x: 10, y: 20, to_x: 80, to_y: 90 },
      to_y: { action: 'drag', x: 10, y: 20, to_x: 80, to_y: 90 },
      coordinate_space: { action: 'click', x: 10, y: 20, coordinate_space: 'screen' },
      button: { action: 'click', x: 10, y: 20, button: 'right' },
      delta_x: { action: 'scroll', x: 10, y: 20, delta_x: 1, delta_y: 0 },
      delta_y: { action: 'scroll', x: 10, y: 20, delta_x: 0, delta_y: -3 },
      text: { action: 'type_text', text: 'hello' },
      key: { action: 'press_key', key: 'Enter' },
      keys: { action: 'hotkey', keys: ['Ctrl', 'S'] },
      url: { action: 'open_url', url: 'https://example.com' },
      duration_ms: { action: 'wait', duration_ms: 100 },
      automation_id: { action: 'invoke_element', automation_id: 'btnOk' },
      name: { action: 'invoke_element', name: 'OK' },
      control_type: { action: 'invoke_element', name: 'OK', control_type: 'button' },
      pattern: { action: 'invoke_element', name: 'OK', pattern: 'invoke' },
    }

    for (const key of Object.keys(stepProps)) {
      const sample = sampleStepForKey[key]
      expect(sample, `schema key "${key}" must have an explicit parser parity sample`).toBeDefined()
      const targetLabel = typeof sample?.target === 'string' ? sample.target : 'screen'
      expect(
        () => parseObservationAction(
          { action: 'batch', target: targetLabel, steps: [sample as never] },
          targetLabel,
        ),
        `parseObservationAction must accept declared steps.items key "${key}"`,
      ).not.toThrow()
    }

    // Confirm step-level mouseSpeed is rejected by parser (must only live at top-level).
    expect(() =>
      parseObservationAction({ action: 'batch', steps: [{ action: 'click', x: 10, y: 20, mouseSpeed: 'fast' }] }, 'screen'),
    ).toThrow(/mouseSpeed/)
  })

  it('excludes annotate from Skydive narrowed batch steps.items.properties.action.enum', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    const capturedCalls: GenerateOptions[] = []
    let blockedBatchError: boolean | undefined
    class SkydiveCaptureAdapter extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        capturedCalls.push(options)
        if (blockedBatchError === undefined) {
          const res = await executeSingleTool(ctx, {
            name: 'avenlo_observe_act',
            callId: ToolCallId('w45-skydive-batch-annotate'),
            arguments: { action: 'batch', steps: [{ action: 'annotate', x: 10, y: 20 }] },
            agent,
            signal: new AbortController().signal,
          })
          blockedBatchError = res.isError
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '好了' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new SkydiveCaptureAdapter())
    const skydiveBackend: ObservationBackend = {
      listWindows: async () => [{ id: 101, processName: 'Code', title: 'Code', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async action => ({ performed: action.kind }),
    }
    ctx.provide('avenloObservationBackend', skydiveBackend)
    await ctx.plugin(observationPlugin, { enableControl: true })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-w45-skydive-schema'), { provider: 'mock', model: 'mock' })
    const skydiveMsg = createUserMessage({
      source: { kind: 'avenlo-voice', callToken: 'audit-tok-1', transcriptId: 'audit-tr-1', skydive: true },
      content: [{ type: 'text', text: '帮我点一下确定' }],
    })
    ctx.provide('avenloVoicePresence', {
      hasActiveCall: () => true,
      activeCallCount: () => 1,
      currentSkydiveInstruction: (s: string, msgId: string) => (s === agent.session.id && msgId === skydiveMsg.id ? '帮我点一下确定' : undefined),
    } as never)
    agent.followup(skydiveMsg)
    await agent.whenIdle()

    expect(capturedCalls).toHaveLength(1)
    const actTool = capturedCalls[0]?.tools?.find(t => t.name === 'avenlo_observe_act')
    expect(actTool).toBeDefined()

    const params = actTool?.parameters as SchemaNodeLike | undefined
    const topActionEnum = params?.properties?.['action']?.enum ?? []
    const stepProps = params?.properties?.['steps']?.items?.properties ?? {}
    const stepActionEnum = stepProps['action']?.enum ?? []

    expect(topActionEnum).toContain('annotate')
    expect(topActionEnum).toContain('batch')
    expect(stepActionEnum).not.toContain('annotate')
    expect(stepActionEnum).not.toContain('batch')
    expect(stepActionEnum).toContain('click')
    expect(stepActionEnum).toContain('type_text')
    expect(Object.hasOwn(stepProps, 'mouseSpeed')).toBe(false)
    expect(blockedBatchError).toBe(true)
  })

  it('aborts running avenlo_observe_ptc immediately when host emits global avenlo/panic-silent from sibling/root scope', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    let siblingCtx!: Context
    await ctx.plugin({
      name: 'panic-broadcaster',
      apply(inner: Context) {
        siblingCtx = inner
      },
    })

    let startedResolve!: () => void
    const runStarted = new Promise<void>((resolve) => { startedResolve = resolve })
    let observedAbort = false
    let observedReason: unknown

    provideOptionalService(ctx, 'ptcRuntime', {
      language: 'typescript',
      supportsStrictReadOnlyProcess: true,
      timeout: { defaultMs: 10_000, maxMs: 30_000 },
      resolve: (req: Record<string, unknown>) => ({ ...req, cwd: tempHome, timeoutMs: 10_000 }),
      run: async (spec: { readonly signal?: AbortSignal }) => {
        startedResolve()
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_500)
          spec.signal?.addEventListener('abort', () => {
            observedAbort = true
            observedReason = spec.signal?.reason
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
        return observedAbort
          ? { logs: [], error: { kind: 'abort', message: 'panic-silent aborted run' } }
          : { logs: [], value: { ok: true } }
      },
    })

    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
      performAction: async action => ({ performed: action.kind }),
    }
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const controller = new ObservationController(ctx, consent, states, () => backend, new ObservationExtensionHub())
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-w45-ptc-panic'), { provider: 'mock', model: 'mock' })
    await states.attach(agent.session.id)
    const lifetime = new AbortController()
    const disposePtc = registerPtcGuiTool(agent, controller, consent, lifetime.signal, { resolveBackend: () => backend })
    cleanups.push(async () => {
      disposePtc()
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })

    const onSpy = vi.spyOn(agent.ctx, 'on')
    const pending = executeSingleTool(ctx, {
      name: PTC_GUI_TOOL_NAME,
      callId: ToolCallId('w45-ptc-panic-call'),
      arguments: { code: 'return await gui.observeWindows({})' },
      agent,
      signal: new AbortController().signal,
    })

    await runStarted
    const panicReg = onSpy.mock.calls.find(call => call[0] === 'avenlo/panic-silent')
    expect(panicReg?.[2]).toEqual({ global: true })
    // Emit from a scoped child context (simulating companion Remote / isolated plugin fiber).
    siblingCtx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).emit('avenlo/panic-silent', true)
    const result = await pending

    expect(observedAbort).toBe(true)
    expect(observedReason).toMatchObject({ code: 'ABORTED' })
    expect(result.isError).toBe(true)
  })
})
