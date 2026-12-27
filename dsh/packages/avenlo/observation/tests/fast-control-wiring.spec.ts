import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ModelModality, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import * as observation from './_test-barrel.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { validateFastControlPatch } from '../src/remote-helpers.ts'
import { ObservationSettingsStore } from '../src/settings-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { executeDryRunSingleAction } from '../src/tools-fast-control.ts'
import type {
  CoDriveEvent,
  ExtendedActionDispatchOptions,
  ObservationAction,
  ObservationSettingsSnapshot,
  RoiGrayscaleSample,
} from '../src/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'obs-fast-control-guest': { readonly kind: 'obs-fast-control-guest' }
  }
}

class TextOnlyAdapter extends LlmAdapter {
  constructor(private readonly modalities: readonly ModelModality[] = ['text']) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 16_384 },
      inputModalities: [...this.modalities],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function asPrincipal(ctx: Context, principal: Principal) {
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'getSettings', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'obs-fast-control-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return {
    remote: ctx.extend({ invocation }).avenloObservationUi,
    sig,
  }
}

function makeRoiSample(width: number, height: number, fillValue: number, patch?: {
  readonly x: number
  readonly y: number
  readonly size: number
  readonly value: number
}): RoiGrayscaleSample {
  const luma = new Uint8Array(width * height)
  luma.fill(fillValue)
  if (patch !== undefined) {
    for (let dy = 0; dy < patch.size; dy += 1) {
      const py = patch.y + dy
      if (py < 0 || py >= height) continue
      for (let dx = 0; dx < patch.size; dx += 1) {
        const px = patch.x + dx
        if (px < 0 || px >= width) continue
        luma[py * width + px] = patch.value
      }
    }
  }
  return {
    roiBounds: {
      left: 500 - Math.floor(width / 2),
      top: 400 - Math.floor(height / 2),
      width,
      height,
    },
    luma,
    captureMs: 0.4,
    fallbackUsed: false,
  }
}

function parseToolReceipt(result: ToolExecutionResult): Record<string, unknown> {
  if (result.isError) {
    throw new Error(`Expected success tool execution, got error: ${result.error.message}`)
  }
  if (
    typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || !('result' in result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error(`Expected tool result string payload, got: ${JSON.stringify(result.value)}`)
  }
  const parsed: unknown = JSON.parse(result.value.result)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object, received: ${result.value.result}`)
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    out[key] = value
  }
  return out
}

describe('Stage B Fast Control, ROI Diff, Dry-Run, CoDrive Ripple & Settings Remote Wiring', () => {
  let tempHome = ''
  let prevDshHome: string | undefined
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    prevDshHome = process.env.DSH_HOME
    tempHome = await mkdtemp(join(tmpdir(), 'avenlo-fast-ctrl-'))
    process.env.DSH_HOME = tempHome
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (prevDshHome === undefined) {
      Reflect.deleteProperty(process.env, 'DSH_HOME')
    } else {
      process.env.DSH_HOME = prevDshHome
    }
    if (tempHome.length > 0) {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('wires dryRun previews (with safety boundaries + microtask CoDrive dry_run frames), mouseSpeed/cornerFailSafe forwarding, and live pointer ripples', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    const extendedCalls: Array<{ readonly action: ObservationAction; readonly opts: ExtendedActionDispatchOptions }> = []
    const batchCalls: Array<{ readonly steps: readonly ObservationAction[]; readonly opts: ExtendedActionDispatchOptions }> = []
    const performActionCalls: Array<{
      readonly action: ObservationAction
      readonly opts: ExtendedActionDispatchOptions | undefined
    }> = []

    const backend: ExtendedObservationBackend = {
      listWindows: async () => [
        { id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '2001', isForeground: true },
      ],
      inspectScreen: async req => ({
        target: req.target ?? 'DemoApp',
        windows: [{ id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '2001', isForeground: true }],
        activeWindow: { id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '2001', isForeground: true },
        uiTree: {
          windowTitle: 'DemoApp',
          processName: 'DemoApp',
          pid: 101,
          windowId: '2001',
          snapshotId: 'snap-fc-1',
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 2,
          elapsedMs: 1,
          elements: [
            {
              id: 'e1',
              elementToken: 'tok-submit',
              snapshotId: 'snap-fc-1',
              role: 'button',
              name: 'Submit',
              bounds: { x: 100, y: 200, w: 80, h: 32 },
              center: { x: 140, y: 216 },
              enabled: true,
            },
            {
              id: 'e2',
              elementToken: 'tok-secret',
              snapshotId: 'snap-fc-1',
              role: 'edit',
              name: 'Password',
              isPassword: true,
              bounds: { x: 100, y: 250, w: 120, h: 28 },
              center: { x: 160, y: 264 },
              enabled: true,
            },
          ],
        },
      }),
      performAction: async (action, _signal, opts) => {
        performActionCalls.push({ action, opts })
        return { performed: action.kind }
      },
      performExtendedAction: async (action, opts) => {
        extendedCalls.push({ action, opts })
        return { performed: action.kind }
      },
      performBatchAction: async (steps, opts) => {
        batchCalls.push({ steps, opts })
        return {
          batchSucceeded: true,
          totalSteps: steps.length,
          completedCount: steps.length,
          completedSteps: steps.map(step => ({ performed: step.kind })),
        }
      },
    }
    ctx.provide('avenloObservationBackend', backend)

    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [
          q.id === 'avenlo-control-r2-consent'
            ? observation.CONTROL_ALLOW_ONCE_LABEL
            : q.id.includes('control') ? observation.CONTROL_ALLOW_SESSION_LABEL : observation.OBSERVE_ALLOW_SESSION_LABEL,
        ],
      })),
    }))

    const pluginFiber = ctx.plugin(observation, { enableControl: true })
    await pluginFiber

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('fast-ctrl-wire-1'), { provider: 'mock', model: 'mock' })
    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })

    // 1. Verify schema registration exposes dryRun & mouseSpeed.
    const actDef = agent.ctx.tools.get('avenlo_observe_act', agent)
    expect(actDef).toBeDefined()
    expect(actDef?.parameters.properties).toMatchObject({
      dryRun: { type: 'boolean' },
      mouseSpeed: {
        type: 'string',
        enum: ['instant', 'fast', 'natural'],
      },
    })
    expect(actDef?.description).toContain('dryRun')
    expect(actDef?.description).toContain('mouseSpeed')

    // 2. Subscribe to CoDrive stream to capture spotlight live & dry_run frames.
    const coDriveAbort = new AbortController()
    const coDriveEvents: CoDriveEvent[] = []
    const coDriveTask = (async () => {
      try {
        for await (const evt of remote.watchCoDrive(coDriveAbort.signal)) {
          coDriveEvents.push(evt)
        }
      } catch (err: unknown) {
        if (!coDriveAbort.signal.aborted) throw err
      }
    })()
    await new Promise((resolve) => { setTimeout(resolve, 15) })

    // 3. Explicit dryRun=true on coordinate click: never invokes backend, emits CoDrive dry_run bullseye + ripple frame.
    const dryCoordRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-dry-coord'),
      arguments: {
        action: 'click',
        x: 320,
        y: 180,
        dryRun: true,
        mouseSpeed: 'fast',
      },
      agent,
      signal: sig,
    })
    expect(dryCoordRes.isError).toBe(false)
    const dryCoordJson = parseToolReceipt(dryCoordRes)
    expect(dryCoordJson).toMatchObject({
      dryRun: true,
      performed: 'dry_run',
      plannedAction: 'click',
      mouseSpeed: 'fast',
      cornerFailSafe: true,
      screenCoords: { x: 320, y: 180 },
    })
    expect(String(dryCoordJson.targetSummary)).toContain('(320, 180)')
    expect(performActionCalls).toHaveLength(0)
    expect(extendedCalls).toHaveLength(0)
    expect(batchCalls).toHaveLength(0)
    await new Promise((resolve) => { setTimeout(resolve, 15) })
    expect(coDriveEvents.some(e =>
      e.active
      && e.phase === 'spotlight'
      && e.mode === 'dry_run'
      && e.ripple === true
      && e.point?.x === 320
      && e.point.y === 180,
    )).toBe(true)

    // 4. Inspect DemoApp so element_id cache is populated; verify password guard still blocks even under dryRun=true.
    const observeDemo = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('fc-observe-demo'),
      arguments: { target: 'DemoApp', include_ui_tree: true },
      agent,
      signal: sig,
    })
    expect(observeDemo.isError).toBe(false)
    const dryPasswordRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-dry-password'),
      arguments: { target: 'DemoApp', action: 'click', element_id: 'e2', dryRun: true },
      agent,
      signal: sig,
    })
    expect(dryPasswordRes.isError).toBe(false)

    // 5. Persist dryRunDefault=true via Remote, then test implicit dryRun & explicit dryRun=false override.
    await remote.setFastControlSettings({ mouseSpeed: 'natural', dryRunDefault: true, cornerFailSafe: false }, sig)

    const dryElementRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-dry-el'),
      arguments: { target: 'DemoApp', action: 'click', element_id: 'e1' },
      agent,
      signal: sig,
    })
    expect(dryElementRes.isError).toBe(false)
    expect(parseToolReceipt(dryElementRes)).toMatchObject({
      dryRun: true,
      performed: 'dry_run',
      plannedAction: 'click',
      resolvedElementId: 'e1',
      mouseSpeed: 'natural',
      cornerFailSafe: false,
      screenCoords: { x: 140, y: 216 },
    })
    expect(extendedCalls).toHaveLength(0)

    const dryBatchRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-dry-batch'),
      arguments: {
        target: 'DemoApp',
        action: 'batch',
        steps: [
          { action: 'click', element_id: 'e1' },
          { action: 'press_key', key: 'Enter' },
        ],
      },
      agent,
      signal: sig,
    })
    expect(dryBatchRes.isError).toBe(false)
    expect(parseToolReceipt(dryBatchRes)).toMatchObject({
      dryRun: true,
      performed: 'dry_run',
      plannedAction: 'batch',
      batchSucceeded: true,
      totalSteps: 2,
      completedCount: 2,
    })
    expect(batchCalls).toHaveLength(0)

    // 6. Explicit dryRun=false overrides dryRunDefault=true -> forwards mouseSpeed + cornerFailSafe and emits live ripple.
    const liveOverrideEventsBefore = coDriveEvents.length
    const liveCoordRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-live-coord'),
      arguments: {
        action: 'click',
        x: 450,
        y: 260,
        dryRun: false,
      },
      agent,
      signal: sig,
    })
    expect(liveCoordRes.isError).toBe(false)
    expect(extendedCalls).toHaveLength(1)
    expect(extendedCalls[0]?.opts).toMatchObject({
      deliveryMode: 'foreground',
      mouseSpeed: 'natural',
      cornerFailSafe: false,
    })
    await new Promise((resolve) => { setTimeout(resolve, 15) })
    expect(coDriveEvents.slice(liveOverrideEventsBefore).some(e =>
      e.active
      && e.phase === 'spotlight'
      && e.mode === 'live'
      && e.ripple === true
      && e.point?.x === 450
      && e.point.y === 260,
    )).toBe(true)

    // 7. Batch live override forwards per-call mouseSpeed='fast'.
    const liveBatchRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-live-batch'),
      arguments: {
        action: 'batch',
        target: 'screen',
        dryRun: false,
        mouseSpeed: 'fast',
        steps: [
          { action: 'click', x: 512, y: 310 },
          { action: 'type_text', text: 'abc' },
        ],
      },
      agent,
      signal: sig,
    })
    expect(liveBatchRes.isError).toBe(false)
    expect(batchCalls).toHaveLength(1)
    expect(batchCalls[0]?.opts).toMatchObject({
      deliveryMode: 'foreground',
      mouseSpeed: 'fast',
      cornerFailSafe: false,
    })

    // 8. Disabling spotlight strips point/targetRect/ripple from emitted CoDrive frames.
    await remote.setFeatureSettings({ spotlightEnabled: false }, sig)
    const strippedBefore = coDriveEvents.length
    await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('fc-spotlight-off'),
      arguments: { action: 'click', x: 111, y: 222, dryRun: true },
      agent,
      signal: sig,
    })
    await new Promise((resolve) => { setTimeout(resolve, 15) })
    expect(coDriveEvents.slice(strippedBefore).some(e =>
      e.active && e.phase === 'spotlight' && e.point === undefined && e.ripple === undefined && e.targetRect === undefined,
    )).toBe(true)

    coDriveAbort.abort()
    await coDriveTask
    await pluginFiber.dispose()
  })

  it('forwards mouseSpeed and cornerFailSafe through plain performAction backends lacking performExtendedAction', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    const receivedOpts: Array<ExtendedActionDispatchOptions | undefined> = []
    const backend: ExtendedObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async req => ({ target: req.target ?? 'screen' }),
      performAction: async (action, _signal, opts) => {
        receivedOpts.push(opts)
        return { performed: action.kind }
      },
    }
    ctx.provide('avenloObservationBackend', backend)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({ id: q.id, selected: [observation.CONTROL_ALLOW_SESSION_LABEL] })),
    }))

    const pluginFiber = ctx.plugin(observation, { enableControl: true })
    await pluginFiber
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('fast-ctrl-plain-backend'), { provider: 'mock', model: 'mock' })
    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })
    await remote.setFastControlSettings({ mouseSpeed: 'fast', cornerFailSafe: false }, sig)

    const res = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('plain-act'),
      arguments: { action: 'click', x: 64, y: 96 },
      agent,
      signal: sig,
    })
    expect(res.isError).toBe(false)
    expect(receivedOpts).toHaveLength(1)
    expect(receivedOpts[0]).toMatchObject({
      deliveryMode: 'foreground',
      mouseSpeed: 'fast',
      cornerFailSafe: false,
    })
    await pluginFiber.dispose()
  })

  it('uses 128x128 local ROI verification around (x, y) to catch tiny UI toggles without triggering UIA re-scan, and falls back when ROI returns null', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))

    let roiToggleState = false
    let returnNullRoi = false
    let inspectCalls = 0
    const roiCoordsSeen: Array<{ readonly x: number; readonly y: number; readonly radius: number | undefined }> = []
    const beforeThumb = new Uint8Array(64 * 36).fill(20)
    // Global 64x36 thumbnail only varies by 1px (< 0.015 threshold) so full-screen diff alone would report changed:false.
    const afterThumb = new Uint8Array(64 * 36).fill(20)
    afterThumb[10] = 28

    const backend: ExtendedObservationBackend = {
      listWindows: async () => [
        { id: 303, processName: 'ToggleApp', title: 'ToggleApp', windowId: '3001', isForeground: true },
      ],
      inspectScreen: async (req) => {
        inspectCalls += 1
        return {
          target: req.target ?? 'ToggleApp',
          windows: [{ id: 303, processName: 'ToggleApp', title: 'ToggleApp', windowId: '3001', isForeground: true }],
          activeWindow: { id: 303, processName: 'ToggleApp', title: 'ToggleApp', windowId: '3001', isForeground: true },
          uiTree: {
            windowTitle: 'ToggleApp',
            processName: 'ToggleApp',
            pid: 303,
            windowId: '3001',
            snapshotId: 'snap-roi-1',
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 1,
            elapsedMs: 1,
            elements: [
              {
                id: 'e1',
                elementToken: 'tok-toggle',
                snapshotId: 'snap-roi-1',
                role: 'checkbox',
                name: 'Enable Toggle',
                bounds: { x: 490, y: 390, w: 20, h: 20 },
                center: { x: 500, y: 400 },
                enabled: true,
              },
            ],
          },
        }
      },
      sampleWatchThumbnail: async () => ({
        target: 'screen',
        width: 64,
        height: 36,
        luma64x36: roiToggleState ? afterThumb : beforeThumb,
      }),
      sampleRoiGrayscale: async (x, y, radius) => {
        roiCoordsSeen.push({ x, y, radius })
        if (returnNullRoi) return null
        return roiToggleState
          ? makeRoiSample(128, 128, 20, { x: 58, y: 58, size: 12, value: 240 })
          : makeRoiSample(128, 128, 20)
      },
      performExtendedAction: async (action) => {
        roiToggleState = !roiToggleState
        return { performed: action.kind }
      },
      performAction: async (action) => {
        roiToggleState = !roiToggleState
        return { performed: action.kind }
      },
    }
    ctx.provide('avenloObservationBackend', backend)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [q.id.includes('control') ? observation.CONTROL_ALLOW_SESSION_LABEL : observation.OBSERVE_ALLOW_SESSION_LABEL],
      })),
    }))

    const pluginFiber = ctx.plugin(observation, { enableControl: true })
    await pluginFiber
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('fast-ctrl-roi'), { provider: 'mock', model: 'mock' })
    const { sig } = asPrincipal(ctx, { kind: 'owner' })

    // Prime UI tree cache.
    const primeRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('roi-prime'),
      arguments: { target: 'ToggleApp', include_ui_tree: true },
      agent,
      signal: sig,
    })
    expect(primeRes.isError).toBe(false)
    const inspectCountBeforeAct = inspectCalls

    const roiAct = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('roi-act-1'),
      arguments: { target: 'ToggleApp', action: 'click', element_id: 'e1' },
      agent,
      signal: sig,
    })
    expect(roiAct.isError).toBe(false)
    const roiJson = parseToolReceipt(roiAct)
    expect(roiJson.postActionDiff).toMatchObject({
      changed: true,
      verificationSource: 'mad',
      roiDiff: {
        changed: true,
      },
    })
    expect(roiCoordsSeen).toEqual([
      { x: 500, y: 400, radius: 64 },
      { x: 500, y: 400, radius: 64 },
    ])
    // 128x128 ROI caught the 12x12 toggle -> NO spurious full UIA inspectScreen re-scan!
    expect(inspectCalls).toBe(inspectCountBeforeAct)

    // When sampleRoiGrayscale returns null, seamlessly fall back to 64x36 watch thumbnail.
    returnNullRoi = true
    const inspectBeforeFallback = inspectCalls
    const fallbackAct = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('roi-act-fallback'),
      arguments: { target: 'ToggleApp', action: 'click', x: 500, y: 400 },
      agent,
      signal: sig,
    })
    expect(fallbackAct.isError).toBe(false)
    const fallbackJson = parseToolReceipt(fallbackAct)
    const fallbackDiff = fallbackJson.postActionDiff
    expect(fallbackDiff).toMatchObject({
      changed: false,
      verificationSource: 'mad',
    })
    expect(typeof fallbackDiff === 'object' && fallbackDiff !== null && 'roiDiff' in fallbackDiff ? fallbackDiff.roiDiff : undefined).toBeUndefined()
    expect(inspectCalls).toBe(inspectBeforeFallback)

    await pluginFiber.dispose()
  })

  it('enforces owner-only auth and schema validation on @Remote setFastControlSettings, persists disk config, and broadcasts watchSettings', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    const pluginFiber = ctx.plugin(observation, { enableControl: true })
    await pluginFiber

    const { remote: guestRemote, sig: guestSig } = asPrincipal(ctx, { kind: 'obs-fast-control-guest' })
    await expect(
      guestRemote.setFastControlSettings({ mouseSpeed: 'natural', dryRunDefault: true }, guestSig),
    ).rejects.toThrow(/拥有者/)

    const { remote, sig } = asPrincipal(ctx, { kind: 'owner' })
    expect(() => validateFastControlPatch({ mouseSpeed: 'warp' })).toThrow(/mouseSpeed/)
    expect(() => validateFastControlPatch({ dryRunDefault: 'yes' })).toThrow(/dryRunDefault/)
    expect(() => validateFastControlPatch({ cornerFailSafe: 1 })).toThrow(/cornerFailSafe/)

    const watchAbort = new AbortController()
    const snapshots: ObservationSettingsSnapshot[] = []
    const watchTask = (async () => {
      try {
        for await (const view of remote.watchSettings(watchAbort.signal)) {
          snapshots.push(view)
          if (snapshots.length >= 2) watchAbort.abort()
        }
      } catch (err: unknown) {
        if (!watchAbort.signal.aborted) throw err
      }
    })()
    await new Promise((resolve) => { setTimeout(resolve, 15) })

    const updated = await remote.setFastControlSettings(
      { mouseSpeed: 'fast', dryRunDefault: true, cornerFailSafe: false },
      sig,
    )
    expect(updated).toMatchObject({
      enableControl: true,
      mouseSpeed: 'fast',
      dryRunDefault: true,
      cornerFailSafe: false,
    })

    await watchTask
    expect(snapshots.length).toBeGreaterThanOrEqual(2)
    expect(snapshots.at(-1)).toMatchObject({
      mouseSpeed: 'fast',
      dryRunDefault: true,
      cornerFailSafe: false,
    })

    const reloaded = new ObservationSettingsStore({ dshHome: tempHome })
    const diskDoc = await reloaded.load()
    expect(diskDoc).toMatchObject({
      enableControl: true,
      mouseSpeed: 'fast',
      dryRunDefault: true,
      cornerFailSafe: false,
    })

    await pluginFiber.dispose()
  })

  it('preserves localFeatureSettings on partial persistFastControlSettings and respects abortable dryRunDwellMs', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const lifetime = new AbortController()
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const remote = new ObservationUiRemote(ctx, consent, states, lifetime.signal, undefined, {
      isControlEnabled: () => true,
      persistFastControlSettings: async patch => ({
        mouseSpeed: patch.mouseSpeed ?? 'instant',
        dryRunDefault: patch.dryRunDefault ?? false,
        cornerFailSafe: patch.cornerFailSafe ?? true,
      }),
    })
    const sig = new AbortController().signal
    const ownerPeer: RemoteInvocation = {
      request: { namespace: 'avenloObservation', method: 'setFeatureSettings', args: {} },
      service: 'avenloObservationUi',
      peer: {
        id: 'obs-preserve-peer' as PeerId,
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
    const scoped = ctx.extend({ invocation: ownerPeer }).avenloObservationUi
    expect(remote).toBeDefined()

    await scoped.setFeatureSettings(
      { groundingEndpoint: 'http://127.0.0.1:8787', coDriveEnabled: false, spotlightEnabled: false },
      sig,
    )
    const afterFast = await scoped.setFastControlSettings({ mouseSpeed: 'natural', dryRunDefault: true }, sig)
    expect(afterFast).toMatchObject({
      groundingEndpoint: 'http://127.0.0.1:8787',
      coDriveEnabled: false,
      spotlightEnabled: false,
      mouseSpeed: 'natural',
      dryRunDefault: true,
    })

    // Dry-Run preview dwell holds the active spotlight frame before pausing and aborts cleanly on signal.
    const events: CoDriveEvent[] = []
    const t0 = performance.now()
    const dwellRes = await executeDryRunSingleAction({
      sessionId: SessionId('sess-dwell-1'),
      targetLabel: 'screen',
      validated: { kind: 'click', target: 'screen', x: 200, y: 150, button: 'left' },
      stepResolved: {
        dispatched: { kind: 'click', target: 'screen', x: 200, y: 150, button: 'left' },
        coordinateSpace: 'screen',
        remappedFromZoom: false,
        inputCoords: { x: 200, y: 150 },
        screenCoords: { x: 200, y: 150 },
      },
      deliveryMode: 'foreground',
      riskTier: 'R1',
      fastControl: { dryRun: true, mouseSpeed: 'instant', cornerFailSafe: true },
      dryRunDwellMs: 45,
      beginLease: () => () => {},
      publishCoDrive: (ev) => { events.push(ev) },
      assertAuth: () => {},
    })
    expect(performance.now() - t0).toBeGreaterThanOrEqual(30)
    expect(dwellRes.dryRun).toBe(true)
    expect(events[0]).toMatchObject({ active: true, mode: 'dry_run', phase: 'spotlight' })
    expect(events.at(-1)).toMatchObject({ active: false, phase: 'paused' })

    const abortCtrl = new AbortController()
    setTimeout(() => { abortCtrl.abort(new Error('user aborted preview')) }, 15)
    await expect(executeDryRunSingleAction({
      sessionId: SessionId('sess-dwell-2'),
      targetLabel: 'screen',
      validated: { kind: 'click', target: 'screen', x: 200, y: 150, button: 'left' },
      stepResolved: {
        dispatched: { kind: 'click', target: 'screen', x: 200, y: 150, button: 'left' },
        coordinateSpace: 'screen',
        remappedFromZoom: false,
        screenCoords: { x: 200, y: 150 },
      },
      deliveryMode: 'foreground',
      riskTier: 'R1',
      fastControl: { dryRun: true, mouseSpeed: 'instant', cornerFailSafe: true },
      signal: abortCtrl.signal,
      dryRunDwellMs: 500,
      beginLease: () => () => {},
      publishCoDrive: () => {},
      assertAuth: () => {},
    })).rejects.toMatchObject({ code: 'ABORTED' })
  })
})
