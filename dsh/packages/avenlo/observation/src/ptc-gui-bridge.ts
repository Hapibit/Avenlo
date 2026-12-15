/**
 * Structural PTC multi-step GUI folding bridge (`avenlo_observe_ptc`) for `@deepseek-ai/dsh-avenlo-observation`.
 * Peeks `ctx.get('ptcRuntime')` via structural duck-typing (never importing `@deepseek-ai/dsh-ptc-runtime`
 * or `@deepseek-ai/dsh-experimental-*`) and folds multi-step `observe -> click -> type -> verify_state -> browser`
 * loops into a single LLM turn while synchronously re-checking `controlGeneration`, `AbortSignal`, and `R0`/`R1`/`R2` consent.
 * @module @deepseek-ai/dsh-avenlo-observation/src/ptc-gui-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { filterTargetWindows } from './backend.ts'
import type { ExtendedObservationBackend } from './backend.ts'
import { CDP_BROWSER_TOOL_NAMES } from './browser-lane.ts'
import { assertLiveRootAgent, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { ObservationController, RawActionInput, ScreenshotDetail } from './tools.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  BrowserLaneProvider,
  BrowserLaneRequest,
  L1ConnectorAction,
  ObservationBackend,
  OcrProvider,
  VisionGrounderProvider,
} from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Wire tool name registered on live root Agents when `ctx.ptcRuntime` is mounted. */
export const PTC_GUI_TOOL_NAME = 'avenlo_observe_ptc'

/** Global namespace injected into PTC GUI folding scripts. */
const PTC_GUI_BINDING_GLOBAL = 'gui'

/** Maximum UTF-8 byte length accepted for the `code` argument (32 KiB). */
const MAX_PTC_GUI_CODE_BYTES = 32 * 1024

/** Maximum UTF-8 byte length retained in the returned output text (16 KiB). */
const MAX_PTC_GUI_OUTPUT_BYTES = 16 * 1024

/** Default maximum number of GUI/browser binding calls permitted in one folded PTC turn. */
const MAX_PTC_GUI_CALLS = 40

/** Cooperative timeout budget in milliseconds for one folded PTC GUI execution. */
const PTC_GUI_TIMEOUT_MS = 60_000

/** Structural JSON value type matching `@deepseek-ai/dsh-ptc-runtime`. */
export type PtcGuiJsonValue =
  | null
  | boolean
  | number
  | string
  | PtcGuiJsonValue[]
  | { [key: string]: PtcGuiJsonValue }

/** Structural binding function type matching `@deepseek-ai/dsh-ptc-runtime`. */
export type PtcGuiBindingFunction = (args: unknown) => Promise<PtcGuiJsonValue>

/** Structural binding namespace type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface PtcGuiBindingNamespace {
  readonly global: string
  readonly functions: Record<string, PtcGuiBindingFunction>
  readonly errorClass?: {
    readonly name: string
    readonly memberNameProperty: string
  }
}

/** Structural sandbox policy type matching `@deepseek-ai/dsh-sandbox`. */
interface PtcGuiSandboxPolicy {
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly workspaceRoot: string
  readonly sessionId?: unknown
  readonly [key: string]: unknown
}

/** Structural PTC run request matching `@deepseek-ai/dsh-ptc-runtime`. */
interface PtcGuiRunRequest {
  readonly program: string
  readonly bindings: PtcGuiBindingNamespace[]
  readonly cwd?: string
  readonly timeoutMs?: number | null
  readonly sandboxPolicy?: PtcGuiSandboxPolicy
  readonly strictReadOnly?: true
  readonly signal?: AbortSignal
}

/** Structural resolved PTC run spec matching `@deepseek-ai/dsh-ptc-runtime`. */
interface PtcGuiRunSpec extends PtcGuiRunRequest {
  readonly cwd: string
  readonly timeoutMs: number | null
}

/** Structural PTC run failure matching `@deepseek-ai/dsh-ptc-runtime`. */
interface PtcGuiRunFailure {
  readonly kind: string
  readonly message: string
}

/** Structural sandbox status returned inside {@link PtcGuiRunResult}. */
interface PtcGuiRunSandbox {
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly denied: boolean
  readonly enforcement?: 'full' | 'partial'
}

/** Structural PTC run result matching `@deepseek-ai/dsh-ptc-runtime`. */
interface PtcGuiRunResult {
  readonly sandbox?: PtcGuiRunSandbox
  readonly value?: PtcGuiJsonValue
  readonly logs: readonly string[]
  readonly error?: PtcGuiRunFailure
}

/** Minimal structural `ctx.ptcRuntime` contract duck-typed without adding a package dependency. */
interface PtcGuiRuntimeLike {
  readonly language?: string
  readonly sandboxMode?: string
  readonly supportsStrictReadOnlyProcess?: boolean
  readonly timeout?: { readonly defaultMs: number; readonly maxMs: number }
  resolve(request: PtcGuiRunRequest): PtcGuiRunSpec
  run(spec: PtcGuiRunSpec): Promise<PtcGuiRunResult>
}

interface SandboxPolicyServiceLike {
  resolve(request?: { readonly session?: unknown; readonly mode?: 'read-only' }): PtcGuiSandboxPolicy
}

interface WorkingDirectoryServiceLike {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
}

interface OptionalObservationToolDeferralLike {
  registerAgentTool(
    agent: Agent,
    definition: ReturnType<typeof defineTool>,
    options?: { readonly category?: string; readonly keywords?: readonly string[] },
  ): () => void
}

/** Options configuring {@link createPtcGuiBindings}. */
export interface PtcGuiBindingsOptions {
  /** Live root Agent owning the session. */
  readonly agent: Agent
  /** Host observation controller managing consent, `pluginState`, and `CuaDriver` dispatch. */
  readonly controller: ObservationController
  /** Two-tier + R0/R1/R2 consent manager. */
  readonly consent: ObservationConsentManager
  /** Combined execution cancellation signal. */
  readonly signal: AbortSignal
  /** Optional backend resolver for `verifyState` and RAM-only `ocr`. */
  readonly resolveBackend?: () => ObservationBackend
  /** Optional CDP browser lane override (defaults to `controller.getExtensions()?.getBrowserLane()`). */
  readonly browserLane?: BrowserLaneProvider
  /** Optional dual-layer OCR provider override (defaults to `controller.getExtensions()?.getOcrProvider()`). */
  readonly ocrProvider?: OcrProvider
  /** Optional Vision Grounder provider override (defaults to `controller.getExtensions()?.getVisionGrounder()`). */
  readonly visionGrounder?: VisionGrounderProvider
  /** Maximum binding calls permitted in one folded PTC turn (default 40). */
  readonly maxCalls?: number
  /** Whether the agent is currently restricted by Plan Mode (`isReadOnly`). */
  readonly isReadOnlyPlanMode?: boolean
  /** Optional live panic-silent check forcing immediate halt. */
  readonly isPanicSilent?: () => boolean
  /** Optional hook invoked when `controlGeneration` or panic-silent aborts execution. */
  readonly onAbortRun?: (reason: unknown) => void
}

/** Ergonomic typed GUI binding surface exposed inside `avenlo_observe_ptc` scripts and direct tests. */
export interface PtcGuiBindingApi {
  observeWindows(args?: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  observeScreen(args?: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  zoom(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  act(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  verifyState(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  ocr(args?: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  browser(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  l1(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
  replaySkill(args: Readonly<Record<string, unknown>>): Promise<PtcGuiJsonValue>
}

/** Bundle returned by {@link createPtcGuiBindings}. */
export interface PtcGuiBindingBundle {
  readonly namespace: PtcGuiBindingNamespace
  readonly api: PtcGuiBindingApi
  getCallCount(): number
  getInitialControlGeneration(): number
}

/** Optional limits for {@link registerPtcGuiTool}. */
export interface PtcGuiToolOptions {
  readonly resolveBackend?: () => ObservationBackend
  readonly maxCodeBytes?: number
  readonly maxOutputBytes?: number
  readonly maxToolCalls?: number
  readonly timeoutMs?: number
  readonly isPanicSilent?: () => boolean
}

/** Canonical JSON result returned by `avenlo_observe_ptc`. */
interface PtcGuiToolOutput {
  readonly ok: true
  readonly toolCalls: number
  readonly output: string
  readonly truncated: boolean
  readonly sandbox?: PtcGuiRunSandbox
}

function getOptionalService(ctx: object, name: string): unknown {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  return Reflect.apply(getter, ctx, [name])
}

/**
 * Safely peek `ctx.get('ptcRuntime')` via structural duck-typing without importing `@deepseek-ai/dsh-ptc-runtime`.
 * @param ctx - Cordis context to inspect.
 * @returns Mounted PTC runtime if structurally valid, else `undefined`.
 */
function peekPtcRuntime(ctx: Context): PtcGuiRuntimeLike | undefined {
  const candidate = getOptionalService(ctx, 'ptcRuntime')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const resolveFn: unknown = Reflect.get(candidate, 'resolve')
  const runFn: unknown = Reflect.get(candidate, 'run')
  if (typeof resolveFn !== 'function' || typeof runFn !== 'function') return undefined
  return candidate as PtcGuiRuntimeLike
}

function peekSandboxPolicyService(ctx: Context): SandboxPolicyServiceLike | undefined {
  const candidate = getOptionalService(ctx, 'sandboxPolicy')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (typeof Reflect.get(candidate, 'resolve') !== 'function') return undefined
  return candidate as SandboxPolicyServiceLike
}

function peekWorkingDirectoryService(ctx: Context): WorkingDirectoryServiceLike | undefined {
  const candidate = getOptionalService(ctx, 'workingDirectory')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (typeof Reflect.get(candidate, 'ensure') !== 'function') return undefined
  return candidate as WorkingDirectoryServiceLike
}

function peekToolDeferral(ctx: Context): OptionalObservationToolDeferralLike | undefined {
  const candidate = getOptionalService(ctx, 'avenloToolDeferral')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (typeof Reflect.get(candidate, 'registerAgentTool') !== 'function') return undefined
  return candidate as OptionalObservationToolDeferralLike
}

function truncateUtf8Bytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const originalBytes = Buffer.byteLength(text, 'utf8')
  if (originalBytes <= maxBytes) {
    return { text, truncated: false }
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true }
  }
  const notice = `\n...[已按 UTF-8 字节截断，原始 ${String(originalBytes)} 字节，上限 ${String(maxBytes)} 字节]`
  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  const budget = Math.max(0, maxBytes - noticeBytes)
  let used = 0
  const chunks: string[] = []
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > budget) break
    chunks.push(ch)
    used += chBytes
  }
  return { text: `${chunks.join('')}${notice}`, truncated: true }
}

function toJsonSafeValue(value: unknown, depth = 0): PtcGuiJsonValue {
  if (depth > 10 || value === undefined || value === null) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) {
    return value.map(item => toJsonSafeValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, PtcGuiJsonValue> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      if (v instanceof Uint8Array || Buffer.isBuffer(v)) continue
      out[k] = toJsonSafeValue(v, depth + 1)
    }
    return out
  }
  return typeof value === 'symbol' ? value.toString() : null
}

function asRecordArgs(rawArgs: unknown, methodName: string): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) return {}
  if (!isPlainObject(rawArgs)) {
    throw new ObservationError('INVALID_ACTION', `observation: gui.${methodName} 参数必须是 JSON 对象`)
  }
  return rawArgs
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isExtendedBackend(backend: ObservationBackend | undefined): backend is ExtendedObservationBackend {
  return backend !== undefined && ('verifyState' in backend || 'zoomRegion' in backend || 'browserTool' in backend)
}

/**
 * Create the guarded `gui` PTC binding namespace (`observeWindows`, `observeScreen`, `zoom`, `act`,
 * `verifyState`, `ocr`, `browser`) enforcing synchronous `controlGeneration`, `AbortSignal`,
 * and `R0`/`R1`/`R2` consent on every binding call.
 * @param options - Agent, controller, consent manager, cancellation signal, and optional extension providers.
 * @returns Binding namespace ready for `ctx.ptcRuntime.resolve({ bindings: [namespace], ... })` plus direct API.
 */
export function createPtcGuiBindings(options: PtcGuiBindingsOptions): PtcGuiBindingBundle {
  const { agent, controller, consent, signal } = options
  const sessionId = agent.session.id
  const initialControlGeneration = consent.controlGeneration(sessionId)
  const maxCalls = Math.max(1, Math.trunc(options.maxCalls ?? MAX_PTC_GUI_CALLS))
  let callCount = 0

  const assertSyncGuards = (tier: 'observe' | 'control', methodName: string): AbortSignal => {
    if (options.isPanicSilent?.() === true) {
      const err = new ObservationError('ABORTED', `observation: 已触发静默中断（panic-silent），终止 gui.${methodName}`)
      options.onAbortRun?.(err)
      throw err
    }
    const currentGen = consent.controlGeneration(sessionId)
    if (currentGen !== initialControlGeneration) {
      const err = new ObservationError(
        'CONTROL_DENIED',
        `observation: 控制代际（controlGeneration）已变更（${String(initialControlGeneration)} -> ${String(currentGen)}），立即中止 gui.${methodName}`,
      )
      options.onAbortRun?.(err)
      throw err
    }
    const sessionSignal = consent.getSessionSignal(sessionId)
    const combined = tier === 'control'
      ? AbortSignal.any([signal, sessionSignal, consent.getControlSignal(sessionId)])
      : AbortSignal.any([signal, sessionSignal])
    if (combined.aborted) {
      const err = toAbortedObservationError(combined.reason)
      options.onAbortRun?.(err)
      throw err
    }
    assertLiveRootAgent(agent.ctx, agent)
    if (tier === 'control' && options.isReadOnlyPlanMode === true) {
      throw new ObservationError('CONTROL_DENIED', `observation: 计划模式（Plan Mode）下禁止执行 gui.${methodName}`)
    }
    return combined
  }

  const nextCallBudget = (methodName: string): void => {
    if (callCount >= maxCalls) {
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: 单次 PTC 剧本调用次数超过上限（${String(maxCalls)} 次，停止于 gui.${methodName}）`,
      )
    }
    callCount += 1
  }

  const observeWindows = async (rawArgs: unknown = {}): Promise<PtcGuiJsonValue> => {
    asRecordArgs(rawArgs, 'observeWindows')
    const guardSignal = assertSyncGuards('observe', 'observeWindows')
    nextCallBudget('observeWindows')
    const snapshot = await controller.observeWindows(agent, guardSignal)
    assertSyncGuards('observe', 'observeWindows')
    return toJsonSafeValue(snapshot)
  }

  const observeScreen = async (rawArgs: unknown = {}): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'observeScreen')
    const guardSignal = assertSyncGuards('observe', 'observeScreen')
    nextCallBudget('observeScreen')
    const target = asOptionalString(args.target)
    const includeScreenshot = asOptionalBoolean(args.include_screenshot ?? args.includeScreenshot)
    const includeUiTree = asOptionalBoolean(args.include_ui_tree ?? args.includeUiTree)
    const rawDetail = asOptionalString(args.detail)
    const detail: ScreenshotDetail | undefined = rawDetail === 'high' || rawDetail === 'standard' ? rawDetail : undefined
    const uiQuery = asOptionalString(args.ui_query ?? args.uiQuery)
    const annotateSom = asOptionalBoolean(args.annotate_som ?? args.annotateSom)
    const res = await controller.observeScreenWithAttachment(
      agent,
      target,
      includeScreenshot,
      guardSignal,
      includeUiTree,
      detail,
      uiQuery,
      annotateSom,
      { persistScreenshot: false },
    )
    assertSyncGuards('observe', 'observeScreen')
    return toJsonSafeValue({
      snapshot: res.snapshot,
      ...(res.uiTree === undefined ? {} : { uiTree: res.uiTree }),
      ...(res.captureGeometry === undefined ? {} : { captureGeometry: res.captureGeometry }),
      ...(res.somAnnotated === true ? { somAnnotated: true } : {}),
      ...(res.ocrLines === undefined ? {} : { ocrLines: res.ocrLines }),
      ...(res.capabilityNotice === undefined ? {} : { capabilityNotice: res.capabilityNotice }),
      ...(res.untrustedUiWarning === undefined ? {} : { untrustedUiWarning: res.untrustedUiWarning }),
      hasScreenshot: res.screenshotRef !== undefined,
    })
  }

  const zoom = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'zoom')
    const guardSignal = assertSyncGuards('observe', 'zoom')
    nextCallBudget('zoom')
    const x1 = asOptionalNumber(args.x1)
    const y1 = asOptionalNumber(args.y1)
    const x2 = asOptionalNumber(args.x2)
    const y2 = asOptionalNumber(args.y2)
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
      throw new ObservationError('INVALID_ACTION', 'observation: gui.zoom 需要数值参数 x1, y1, x2, y2')
    }
    const target = asOptionalString(args.target)
    const fromZoom = asOptionalBoolean(args.from_zoom ?? args.fromZoom)
    const instruction = asOptionalString(args.instruction)

    const zoomOut = await controller.zoomScreen(
      agent,
      {
        ...(target === undefined ? {} : { target }),
        x1,
        y1,
        x2,
        y2,
        ...(fromZoom === undefined ? {} : { fromZoom }),
        ...(instruction === undefined ? {} : { description: instruction }),
        persistScreenshot: false,
      },
      guardSignal,
    )
    assertSyncGuards('observe', 'zoom')

    return toJsonSafeValue({
      zoomId: zoomOut.zoomId,
      target: zoomOut.target,
      pid: zoomOut.pid,
      windowId: zoomOut.windowId,
      ...(zoomOut.captureGeometry === undefined ? {} : { captureGeometry: zoomOut.captureGeometry }),
      ...(zoomOut.ocrLines === undefined ? {} : { ocrLines: zoomOut.ocrLines }),
      ...(zoomOut.grounded === undefined ? {} : { grounded: zoomOut.grounded }),
      fromZoom: true,
      untrustedUiWarning: zoomOut.untrustedUiWarning,
    })
  }

  const act = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'act')
    const guardSignal = assertSyncGuards('control', 'act')
    nextCallBudget('act')
    const actionName = asOptionalString(args.action)
    if (actionName === undefined) {
      throw new ObservationError('INVALID_ACTION', 'observation: gui.act 必须提供非空 action 字段')
    }
    const rawInput: RawActionInput = {
      ...(args as Omit<RawActionInput, 'action'>),
      action: actionName,
    }
    const receipt = await controller.performControlAction(agent, rawInput, guardSignal)
    assertSyncGuards('control', 'act')
    return toJsonSafeValue(receipt)
  }

  const verifyState = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'verifyState')
    const guardSignal = assertSyncGuards('observe', 'verifyState')
    nextCallBudget('verifyState')

    const rawTarget = asOptionalString(args.target)
    const expectList = Array.isArray(args.expect)
      ? args.expect.filter((item): item is Readonly<Record<string, unknown>> => isPlainObject(item))
      : []
    if (expectList.length === 0) {
      throw new ObservationError('INVALID_ACTION', 'observation: gui.verifyState 必须提供非空 expect 条件数组')
    }
    const normalizedTarget = normalizeObservationTarget(rawTarget)
    await consent.authorize(agent, 'observe', normalizedTarget.label, guardSignal, {
      riskInput: { driverOp: 'observe' },
    })
    assertSyncGuards('observe', 'verifyState')

    const backend = options.resolveBackend?.()
    if (!isExtendedBackend(backend) || backend.verifyState === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不支持 verifyState')
    }

    let pid = asOptionalNumber(args.pid)
    let windowId = asOptionalString(args.windowId ?? args.window_id)
    if (pid === undefined || windowId === undefined) {
      const windows = await backend.listWindows(guardSignal)
      assertSyncGuards('observe', 'verifyState')
      const matched = rawTarget !== undefined
        ? filterTargetWindows(windows, rawTarget)[0]
        : (windows.find(w => w.isForeground === true) ?? windows[0])
      if (matched === undefined || matched.windowId === undefined) {
        return toJsonSafeValue({ ok: false, status: 2, stable: false, reason: 'target_window_not_found' })
      }
      pid = matched.id
      windowId = matched.windowId
    }

    const timeoutMs = asOptionalNumber(args.timeoutMs ?? args.timeout_ms)
    const stableSamples = asOptionalNumber(args.stableSamples ?? args.stable_samples)
    const includeScreenshot = asOptionalBoolean(args.includeScreenshot ?? args.include_screenshot)
    const res = await backend.verifyState(
      {
        pid: Math.trunc(pid),
        windowId,
        expect: expectList,
        ...(timeoutMs === undefined ? {} : { timeoutMs: Math.trunc(timeoutMs) }),
        ...(stableSamples === undefined ? {} : { stableSamples: Math.trunc(stableSamples) }),
        ...(includeScreenshot === undefined ? {} : { includeScreenshot }),
      },
      guardSignal,
    )
    assertSyncGuards('observe', 'verifyState')
    return toJsonSafeValue(res)
  }

  const ocr = async (rawArgs: unknown = {}): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'ocr')
    const guardSignal = assertSyncGuards('observe', 'ocr')
    nextCallBudget('ocr')

    const ocrProvider = options.ocrProvider ?? controller.getExtensions()?.getOcrProvider()
    if (ocrProvider === undefined) {
      return toJsonSafeValue({ ok: false, elapsedMs: 0, fullText: '', lines: [], reason: 'ocr_provider_unavailable' })
    }
    const rawTarget = asOptionalString(args.target)
    const normalizedTarget = normalizeObservationTarget(rawTarget)
    await consent.authorize(agent, 'observe', normalizedTarget.label, guardSignal, {
      riskInput: { driverOp: 'observe' },
    })
    assertSyncGuards('observe', 'ocr')

    const backend = options.resolveBackend?.()
    if (backend === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不可用，无法采集 RAM 图像执行 OCR')
    }
    const inspection = await backend.inspectScreen(
      { target: normalizedTarget.label, includeScreenshot: true, includeUiTree: false },
      guardSignal,
    )
    assertSyncGuards('observe', 'ocr')
    if (inspection.screenshotPng === undefined || inspection.screenshotPng.byteLength === 0) {
      return toJsonSafeValue({ ok: false, elapsedMs: 0, fullText: '', lines: [], reason: 'empty_screenshot' })
    }
    const ocrOut = await ocrProvider.recognizePng(inspection.screenshotPng, guardSignal)
    assertSyncGuards('observe', 'ocr')
    return toJsonSafeValue(ocrOut)
  }

  const browser = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'browser')
    const rawToolName = asOptionalString(args.toolName ?? args.tool_name)
    if (rawToolName === undefined || !CDP_BROWSER_TOOL_NAMES.has(rawToolName as BrowserLaneRequest['toolName'])) {
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: gui.browser 不支持或缺少 toolName "${rawToolName ?? ''}"`,
      )
    }
    const toolName = rawToolName as BrowserLaneRequest['toolName']
    const tier: 'observe' | 'control' = toolName === 'get_browser_state' ? 'observe' : 'control'
    const guardSignal = assertSyncGuards(tier, `browser.${toolName}`)
    nextCallBudget(`browser.${toolName}`)

    const browserLane = options.browserLane ?? controller.getExtensions()?.getBrowserLane()
    if (browserLane === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前未挂载 CDP browserLane 驱动')
    }

    const nestedArgs = isPlainObject(args.args)
      ? args.args
      : Object.fromEntries(
        Object.entries(args).filter(
          ([k]) => k !== 'toolName' && k !== 'tool_name' && k !== 'profileAttachConfirmed' && k !== 'profile_attach_confirmed',
        ),
      )
    const result = await browserLane.execute(
      {
        toolName,
        args: nestedArgs,
        sessionId,
      },
      guardSignal,
    )
    assertSyncGuards(tier, `browser.${toolName}`)
    return toJsonSafeValue(result)
  }

  const l1 = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'l1')
    const connectorRaw = asOptionalString(args.connector)
    const operation = asOptionalString(args.operation)
    if (
      (connectorRaw !== 'wincom' && connectorRaw !== 'win11_mcp')
      || operation === undefined
    ) {
      throw new ObservationError(
        'INVALID_ACTION',
        'observation: gui.l1 必须提供 connector ("wincom" | "win11_mcp") 与 operation 字段',
      )
    }
    const isReadOnly = new Set([
      'read_range',
      'list_sheets',
      'get_workbook_info',
      'read_document_text',
      'get_document_info',
    ]).has(operation) || (connectorRaw === 'win11_mcp' && /^(?:read|get|list)_/iu.test(operation))
    const guardSignal = assertSyncGuards(isReadOnly ? 'observe' : 'control', 'l1')
    nextCallBudget('l1')
    const rawTarget = asOptionalString(args.target)
    const rawParams = isPlainObject(args.params) ? args.params : {}
    const action: L1ConnectorAction = {
      connector: connectorRaw,
      operation,
      ...(rawTarget === undefined ? {} : { target: rawTarget }),
      params: rawParams,
    }
    const outcome = await controller.executeL1Connector(agent, action, guardSignal)
    assertSyncGuards(isReadOnly ? 'observe' : 'control', 'l1')
    return toJsonSafeValue(outcome)
  }

  const replaySkill = async (rawArgs: unknown): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, 'replaySkill')
    const guardSignal = assertSyncGuards('control', 'replaySkill')
    nextCallBudget('replaySkill')
    const skillId = asOptionalString(args.skillId ?? args.skill_id)
    if (skillId === undefined) {
      throw new ObservationError('INVALID_ACTION', 'observation: gui.replaySkill 必须提供 skillId 字段')
    }
    const rawParams = isPlainObject(args.params) ? args.params : {}
    const stringParams: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawParams)) {
      if (typeof v === 'string') stringParams[k] = v
      else if (typeof v === 'number' || typeof v === 'boolean') stringParams[k] = String(v)
    }
    const result = await controller.replayDesktopSkill(agent, { skillId, params: stringParams }, guardSignal)
    assertSyncGuards('control', 'replaySkill')
    return toJsonSafeValue(result)
  }

  const functions: Record<string, PtcGuiBindingFunction> = Object.create(null) as Record<string, PtcGuiBindingFunction>
  const entries: ReadonlyArray<readonly [string, PtcGuiBindingFunction]> = [
    ['observeWindows', observeWindows],
    ['observeScreen', observeScreen],
    ['zoom', zoom],
    ['act', act],
    ['verifyState', verifyState],
    ['ocr', ocr],
    ['browser', browser],
    ['l1', l1],
    ['replaySkill', replaySkill],
  ]
  for (const [name, fn] of entries) {
    Object.defineProperty(functions, name, { enumerable: true, value: fn })
  }

  return {
    namespace: {
      global: PTC_GUI_BINDING_GLOBAL,
      functions,
      errorClass: { name: 'GuiCallError', memberNameProperty: 'methodName' },
    },
    api: {
      observeWindows,
      observeScreen,
      zoom,
      act,
      verifyState,
      ocr,
      browser,
      l1,
      replaySkill,
    },
    getCallCount: () => callCount,
    getInitialControlGeneration: () => initialControlGeneration,
  }
}

async function resolveWorkingDirectory(scope: Context, exec: ToolRunContext, signal: AbortSignal): Promise<string> {
  if (exec.agent !== undefined) {
    const workingDir = peekWorkingDirectoryService(scope)
    if (workingDir !== undefined) {
      return await workingDir.ensure(exec.agent, signal)
    }
    const headerCwd = exec.agent.session.header.cwd
    if (typeof headerCwd === 'string' && headerCwd.length > 0) {
      return headerCwd
    }
  }
  return process.cwd()
}

function resolveGuiSandboxPolicy(scope: Context, exec: ToolRunContext, cwd: string): PtcGuiSandboxPolicy {
  const service = peekSandboxPolicyService(scope)
  if (service !== undefined) {
    const standing = service.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
    return { ...standing, mode: 'read-only' }
  }
  return {
    mode: 'read-only',
    workspaceRoot: cwd,
    ...(exec.agent === undefined ? {} : { sessionId: exec.agent.session.id }),
  }
}

function formatRunOutput(result: PtcGuiRunResult): string {
  const parts: string[] = []
  if (result.logs.length > 0) {
    parts.push(result.logs.join('\n'))
  }
  if (result.value !== undefined) {
    parts.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2))
  }
  if (result.sandbox?.denied) {
    parts.push(`沙箱（${result.sandbox.mode}）拒绝了越权本地访问。`)
  }
  return parts.filter(part => part.length > 0).join('\n')
}

/**
 * Check whether a PTC runtime is currently mounted on `ctx`.
 * @param ctx - Cordis context to inspect.
 * @returns `true` when `ctx.get('ptcRuntime')` satisfies {@link PtcGuiRuntimeLike}.
 */
export function isPtcGuiAvailable(ctx: Context): boolean {
  return peekPtcRuntime(ctx) !== undefined
}

/**
 * Register the single-turn multi-step GUI folding tool (`avenlo_observe_ptc`) on a live root `Agent`
 * using structural duck-typing on `ctx.get('ptcRuntime')`.
 * @param agent - Live root Agent receiving the tool registration.
 * @param controller - Host observation controller.
 * @param consent - Two-tier + R0/R1/R2 consent manager.
 * @param lifetime - Host plugin lifetime abort signal.
 * @param options - Optional execution limits, backend resolver, and panic-silent check.
 * @returns Idempotent disposer removing `avenlo_observe_ptc` from `agent.ctx.tools`.
 */
export function registerPtcGuiTool(
  agent: Agent,
  controller: ObservationController,
  consent: ObservationConsentManager,
  lifetime: AbortSignal,
  options: PtcGuiToolOptions = {},
): () => void {
  const maxCodeBytes = options.maxCodeBytes ?? MAX_PTC_GUI_CODE_BYTES
  const maxOutputBytes = Math.min(options.maxOutputBytes ?? MAX_PTC_GUI_OUTPUT_BYTES, MAX_PTC_GUI_OUTPUT_BYTES)
  const maxToolCalls = options.maxToolCalls ?? MAX_PTC_GUI_CALLS
  const timeoutMs = options.timeoutMs ?? PTC_GUI_TIMEOUT_MS

  const definition = defineTool({
    name: PTC_GUI_TOOL_NAME,
    description:
      '在单轮 PTC 沙箱中执行 TypeScript 异步 GUI 折叠脚本（支持顶层 await 与 return），'
      + '通过 `await gui.observeWindows({})`、`await gui.observeScreen(...)`、`await gui.zoom(...)`、`await gui.ocr(...)`、'
      + '`await gui.act(...)`、`await gui.verifyState(...)`、`await gui.browser(...)`、`await gui.l1(...)`、`await gui.replaySkill(...)` 将多步“观察->L1/技能->点击->输入->状态校验->浏览器”'
      + '折叠为单次模型回合；每次绑定调用实时核验 controlGeneration、AbortSignal 与 R0/R1/R2 授权（遇 WM_INPUT 或静默立即中止）。',
    timeoutMs,
    parameters: {
      code: {
        type: 'string',
        required: true,
        description: `待执行的 TypeScript 异步代码片段（UTF-8 上限 ${String(Math.floor(maxCodeBytes / 1024))} KiB）。`,
      },
      purpose: {
        type: 'string',
        description: '可选。简短说明本次多步 GUI 折叠任务目的。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          toolCalls: { type: 'integer', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          sandbox: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: { type: 'string', required: true, enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              denied: { type: 'boolean', required: true },
              enforcement: { type: 'string', enum: ['full', 'partial'] },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.output.length > 0 ? value.output : '(avenlo_observe_ptc 执行完成，无输出)',
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: args.purpose !== undefined && args.purpose.trim().length > 0
        ? args.purpose.trim()
        : 'GUI 多步脚本折叠执行',
      kind: 'execute',
      rawInput: args.code,
    }),
    async execute(args, exec): Promise<PtcGuiToolOutput> {
      const verifiedAgent = assertLiveRootAgent(agent.ctx, exec.agent, agent)
      const sessionId = verifiedAgent.session.id
      const callSignal = AbortSignal.any([lifetime, exec.signal, consent.getSessionSignal(sessionId)])
      if (callSignal.aborted) {
        throw toAbortedObservationError(callSignal.reason)
      }
      if (args.code.trim().length === 0) {
        throw new ObservationError('INVALID_ACTION', 'avenlo_observe_ptc: code 不能为空')
      }
      const codeBytes = Buffer.byteLength(args.code, 'utf8')
      if (codeBytes > maxCodeBytes) {
        throw new ObservationError(
          'INVALID_ACTION',
          `avenlo_observe_ptc: code 超过上限（${String(codeBytes)} > ${String(maxCodeBytes)} 字节）`,
        )
      }

      const runtime = peekPtcRuntime(agent.ctx)
      if (runtime === undefined) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'avenlo_observe_ptc: 当前环境未挂载 ptcRuntime')
      }

      const runController = new AbortController()
      const onOuterAbort = (): void => {
        runController.abort(toAbortedObservationError(callSignal.reason))
      }
      callSignal.addEventListener('abort', onOuterAbort, { once: true })

      let panicActive = options.isPanicSilent?.() === true
      if (panicActive) {
        runController.abort(new ObservationError('ABORTED', 'observation: panic-silent active'))
      }
      const unsubPanic = agent.ctx.on('avenlo/panic-silent', (silent) => {
        if (silent) {
          panicActive = true
          runController.abort(new ObservationError('ABORTED', 'observation: panic-silent triggered'))
        }
      })

      const bundle = createPtcGuiBindings({
        agent: verifiedAgent,
        controller,
        consent,
        signal: runController.signal,
        ...(options.resolveBackend === undefined ? {} : { resolveBackend: options.resolveBackend }),
        maxCalls: maxToolCalls,
        isReadOnlyPlanMode: agent.ctx.tools.isReadOnly(exec),
        isPanicSilent: () => panicActive || options.isPanicSilent?.() === true,
        onAbortRun: (reason) => {
          if (!runController.signal.aborted) {
            runController.abort(reason)
          }
        },
      })

      const initialGen = bundle.getInitialControlGeneration()
      const unsubConsent = consent.subscribe(sessionId, () => {
        if (consent.controlGeneration(sessionId) !== initialGen && !runController.signal.aborted) {
          runController.abort(new ObservationError('CONTROL_DENIED', 'observation: controlGeneration revoked'))
        }
      })

      try {
        const cwd = await resolveWorkingDirectory(agent.ctx, exec, runController.signal)
        if (runController.signal.aborted) {
          throw toAbortedObservationError(runController.signal.reason)
        }
        const sandboxPolicy = resolveGuiSandboxPolicy(agent.ctx, exec, cwd)
        const effectiveTimeout = runtime.timeout === undefined
          ? timeoutMs
          : Math.min(timeoutMs, runtime.timeout.maxMs)

        const spec = runtime.resolve({
          program: args.code,
          bindings: [bundle.namespace],
          cwd,
          timeoutMs: effectiveTimeout,
          sandboxPolicy,
          ...(runtime.supportsStrictReadOnlyProcess === true ? { strictReadOnly: true as const } : {}),
          signal: runController.signal,
        })

        const result = await runtime.run(spec)
        if (result.error !== undefined) {
          const logsPart = result.logs.length > 0 ? `\nCaptured output:\n${result.logs.join('\n')}` : ''
          const rawError = `avenlo_observe_ptc 执行失败 (${result.error.kind}): ${result.error.message}${logsPart}`
          throw new ObservationError('BACKEND_FAILED', truncateUtf8Bytes(rawError, maxOutputBytes).text)
        }

        const bounded = truncateUtf8Bytes(formatRunOutput(result), maxOutputBytes)
        return {
          ok: true,
          toolCalls: bundle.getCallCount(),
          output: bounded.text,
          truncated: bounded.truncated,
          ...(result.sandbox === undefined ? {} : { sandbox: result.sandbox }),
        }
      } finally {
        unsubPanic()
        unsubConsent()
        runController.abort('avenlo_observe_ptc settled')
        callSignal.removeEventListener('abort', onOuterAbort)
      }
    },
  })

  const deferral = peekToolDeferral(agent.ctx)
  const disposeTool = deferral !== undefined
    ? deferral.registerAgentTool(agent, definition, {
      category: 'observation',
      keywords: ['桌面脚本', '批量操控', 'ptc', 'gui', 'observe', 'act', 'browser'],
    })
    : agent.ctx.tools.register(definition)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeTool()
  }
}
