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
import { asFiniteNumber, asNonEmptyString, clampInt, pickDefined } from './internal-utils.ts'
import { isReadOnlyL1Operation, peekObservationToolDeferral } from './tools-schemas.ts'
import { assertNoUnknownObsKeys, normalizeActToolArgs, sanitizeZoomInstruction } from './tools-schemas-parse.ts'
import type { ObservationController, RawActionInput } from './tools.ts'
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
  requiresReadOnlyProcess?(session?: unknown): boolean
}

interface SandboxServiceLike {
  status?(): { readonly enforcement?: string } | undefined
  confine?(argv: readonly string[], policy: PtcGuiSandboxPolicy, signal?: AbortSignal): Promise<{ readonly enforcement?: string }>
}

interface WorkingDirectoryServiceLike {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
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

interface OptionalServiceReader {
  get(name: string): unknown
}

function isOptionalServiceReader(value: unknown): value is OptionalServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function getOptionalService(ctx: object, name: string): unknown {
  return isOptionalServiceReader(ctx) ? ctx.get(name) : undefined
}

function peekMethodContainer(ctx: Context, name: string, ...methods: readonly string[]): object | undefined {
  const candidate = getOptionalService(ctx, name)
  if (typeof candidate !== 'object' || candidate === null) return undefined
  return methods.every(method => typeof Reflect.get(candidate, method) === 'function') ? candidate : undefined
}

const peekPtcRuntime = (ctx: Context): PtcGuiRuntimeLike | undefined => (
  peekMethodContainer(ctx, 'ptcRuntime', 'resolve', 'run') as PtcGuiRuntimeLike | undefined
)
const peekSandboxPolicyService = (ctx: Context) => (
  peekMethodContainer(ctx, 'sandboxPolicy', 'resolve') as SandboxPolicyServiceLike | undefined
)
const peekWorkingDirectoryService = (ctx: Context) => (
  peekMethodContainer(ctx, 'workingDirectory', 'ensure') as WorkingDirectoryServiceLike | undefined
)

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

function isExtendedBackend(backend: ObservationBackend | undefined): backend is ExtendedObservationBackend {
  return backend !== undefined && ('verifyState' in backend || 'zoomRegion' in backend || 'browserTool' in backend)
}

const asOptionalBool = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined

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
  const maxCalls = clampInt(options.maxCalls ?? MAX_PTC_GUI_CALLS, 1, Number.MAX_SAFE_INTEGER)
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

  const runGuarded = async (
    resolveTier: (args: Record<string, unknown>) => { readonly tier: 'observe' | 'control'; readonly methodName: string },
    methodLabel: string,
    rawArgs: unknown,
    task: (args: Record<string, unknown>, guardSignal: AbortSignal) => Promise<unknown>,
  ): Promise<PtcGuiJsonValue> => {
    const args = asRecordArgs(rawArgs, methodLabel)
    const { tier, methodName } = resolveTier(args)
    const guardSignal = assertSyncGuards(tier, methodName)
    if (callCount >= maxCalls) {
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: 单次 PTC 剧本调用次数超过上限（${String(maxCalls)} 次，停止于 gui.${methodName}）`,
      )
    }
    callCount += 1
    const result = await task(args, guardSignal)
    assertSyncGuards(tier, methodName)
    return toJsonSafeValue(result)
  }

  const observeWindows = (rawArgs: unknown = {}) =>
    runGuarded(() => ({ tier: 'observe', methodName: 'observeWindows' }), 'observeWindows', rawArgs, (_args, s) =>
      controller.observeWindows(agent, s),
    )

  const observeScreen = (rawArgs: unknown = {}) =>
    runGuarded(() => ({ tier: 'observe', methodName: 'observeScreen' }), 'observeScreen', rawArgs, async (args, s) => {
      const rawDetail = asNonEmptyString(args.detail)
      const res = await controller.observeScreenWithAttachment(
        agent,
        asNonEmptyString(args.target),
        asOptionalBool(args.include_screenshot ?? args.includeScreenshot),
        s,
        asOptionalBool(args.include_ui_tree ?? args.includeUiTree),
        rawDetail === 'high' || rawDetail === 'standard' ? rawDetail : undefined,
        asNonEmptyString(args.ui_query ?? args.uiQuery),
        asOptionalBool(args.annotate_som ?? args.annotateSom),
        { persistScreenshot: false },
      )
      return {
        snapshot: res.snapshot,
        ...pickDefined({
          uiTree: res.uiTree,
          captureGeometry: res.captureGeometry,
          somAnnotated: res.somAnnotated === true ? true : undefined,
          ocrLines: res.ocrLines,
          capabilityNotice: res.capabilityNotice,
          untrustedUiWarning: res.untrustedUiWarning,
        }),
        hasScreenshot: res.screenshotRef !== undefined,
      }
    })

  const zoom = (rawArgs: unknown) =>
    runGuarded(() => ({ tier: 'observe', methodName: 'zoom' }), 'zoom', rawArgs, async (args, s) => {
      const x1 = asFiniteNumber(args.x1)
      const y1 = asFiniteNumber(args.y1)
      const x2 = asFiniteNumber(args.x2)
      const y2 = asFiniteNumber(args.y2)
      if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
        throw new ObservationError('INVALID_ACTION', 'observation: gui.zoom 需要数值参数 x1, y1, x2, y2')
      }
      const zoomOut = await controller.zoomScreen(
        agent,
        {
          x1,
          y1,
          x2,
          y2,
          ...pickDefined({
            target: asNonEmptyString(args.target),
            fromZoom: asOptionalBool(args.from_zoom ?? args.fromZoom),
            description: sanitizeZoomInstruction([args.instruction, args.description, args.query]),
          }),
          persistScreenshot: false,
        },
        s,
      )
      return {
        zoomId: zoomOut.zoomId,
        target: zoomOut.target,
        pid: zoomOut.pid,
        windowId: zoomOut.windowId,
        ...pickDefined({ captureGeometry: zoomOut.captureGeometry, ocrLines: zoomOut.ocrLines, grounded: zoomOut.grounded }),
        fromZoom: true,
        untrustedUiWarning: zoomOut.untrustedUiWarning,
      }
    })

  const act = (rawArgs: unknown) =>
    runGuarded(() => ({ tier: 'control', methodName: 'act' }), 'act', rawArgs, (args, s) => {
      const actionName = asNonEmptyString(args.action)
      if (actionName === undefined) {
        throw new ObservationError('INVALID_ACTION', 'observation: gui.act 必须提供非空 action 字段')
      }
      const normalized = normalizeActToolArgs({ ...(args as Omit<RawActionInput, 'action'>), action: actionName })
      return controller.performControlAction(agent, normalized, s)
    })

  const verifyState = (rawArgs: unknown) =>
    runGuarded(() => ({ tier: 'observe', methodName: 'verifyState' }), 'verifyState', rawArgs, async (args, s) => {
      const rawTarget = asNonEmptyString(args.target)
      const expectList = Array.isArray(args.expect)
        ? args.expect.filter((item): item is Readonly<Record<string, unknown>> => isPlainObject(item))
        : []
      if (expectList.length === 0) {
        throw new ObservationError('INVALID_ACTION', 'observation: gui.verifyState 必须提供非空 expect 条件数组')
      }
      await consent.authorize(agent, 'observe', normalizeObservationTarget(rawTarget).label, s, { riskInput: { driverOp: 'observe' } })
      assertSyncGuards('observe', 'verifyState')

      const backend = options.resolveBackend?.()
      if (!isExtendedBackend(backend) || backend.verifyState === undefined) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不支持 verifyState')
      }
      let pid = asFiniteNumber(args.pid)
      let windowId = asNonEmptyString(args.windowId ?? args.window_id)
      if (pid === undefined || windowId === undefined) {
        const windows = await backend.listWindows(s)
        assertSyncGuards('observe', 'verifyState')
        const matched = rawTarget !== undefined
          ? filterTargetWindows(windows, rawTarget)[0]
          : (windows.find(w => w.isForeground === true) ?? windows[0])
        if (matched?.windowId === undefined) return { ok: false, status: 2, stable: false, reason: 'target_window_not_found' }
        pid = matched.id
        windowId = matched.windowId
      }
      const timeoutMs = asFiniteNumber(args.timeoutMs ?? args.timeout_ms)
      const stableSamples = asFiniteNumber(args.stableSamples ?? args.stable_samples)
      return backend.verifyState(
        {
          pid: Math.trunc(pid),
          windowId,
          expect: expectList,
          ...pickDefined({
            timeoutMs: timeoutMs === undefined ? undefined : Math.trunc(timeoutMs),
            stableSamples: stableSamples === undefined ? undefined : Math.trunc(stableSamples),
            includeScreenshot: asOptionalBool(args.includeScreenshot ?? args.include_screenshot),
          }),
        },
        s,
      )
    })

  const ocr = (rawArgs: unknown = {}) =>
    runGuarded(() => ({ tier: 'observe', methodName: 'ocr' }), 'ocr', rawArgs, async (args, s) => {
      const ocrProvider = options.ocrProvider ?? controller.getExtensions()?.getOcrProvider()
      if (ocrProvider === undefined) return { ok: false, elapsedMs: 0, fullText: '', lines: [], reason: 'ocr_provider_unavailable' }
      const normalizedTarget = normalizeObservationTarget(asNonEmptyString(args.target))
      await consent.authorize(agent, 'observe', normalizedTarget.label, s, { riskInput: { driverOp: 'observe' } })
      assertSyncGuards('observe', 'ocr')

      const backend = options.resolveBackend?.()
      if (backend === undefined) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前后端不可用，无法采集 RAM 图像执行 OCR')
      }
      const inspection = await backend.inspectScreen({ target: normalizedTarget.label, includeScreenshot: true, includeUiTree: false }, s)
      assertSyncGuards('observe', 'ocr')
      if (inspection.screenshotPng === undefined || inspection.screenshotPng.byteLength === 0) {
        return { ok: false, elapsedMs: 0, fullText: '', lines: [], reason: 'empty_screenshot' }
      }
      return ocrProvider.recognizePng(inspection.screenshotPng, s)
    })

  const browser = (rawArgs: unknown) =>
    runGuarded(
      (args) => {
        const rawToolName = asNonEmptyString(args.toolName ?? args.tool_name)
        if (rawToolName === undefined || !CDP_BROWSER_TOOL_NAMES.has(rawToolName as BrowserLaneRequest['toolName'])) {
          throw new ObservationError('INVALID_ACTION', `observation: gui.browser 不支持或缺少 toolName "${rawToolName ?? ''}"`)
        }
        return { tier: rawToolName === 'get_browser_state' ? 'observe' : 'control', methodName: `browser.${rawToolName}` }
      },
      'browser',
      rawArgs,
      (args, s) => {
        const toolName = asNonEmptyString(args.toolName ?? args.tool_name) as BrowserLaneRequest['toolName']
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
        return browserLane.execute({ toolName, args: nestedArgs, sessionId }, s)
      },
    )

  const l1 = (rawArgs: unknown) =>
    runGuarded(
      (args) => {
        const connectorRaw = asNonEmptyString(args.connector)
        const operation = asNonEmptyString(args.operation)
        if ((connectorRaw !== 'wincom' && connectorRaw !== 'win11_mcp') || operation === undefined) {
          throw new ObservationError('INVALID_ACTION', 'observation: gui.l1 必须提供 connector ("wincom" | "win11_mcp") 与 operation 字段')
        }
        return { tier: isReadOnlyL1Operation(connectorRaw, operation) ? 'observe' : 'control', methodName: 'l1' }
      },
      'l1',
      rawArgs,
      (args, s) => {
        const connector = asNonEmptyString(args.connector) as L1ConnectorAction['connector']
        const operation = asNonEmptyString(args.operation) ?? ''
        const action: L1ConnectorAction = {
          connector,
          operation,
          ...pickDefined({ target: asNonEmptyString(args.target) }),
          params: isPlainObject(args.params) ? args.params : {},
        }
        return controller.executeL1Connector(agent, action, s)
      },
    )

  const replaySkill = (rawArgs: unknown) =>
    runGuarded(() => ({ tier: 'control', methodName: 'replaySkill' }), 'replaySkill', rawArgs, (args, s) => {
      const skillId = asNonEmptyString(args.skillId ?? args.skill_id)
      if (skillId === undefined) {
        throw new ObservationError('INVALID_ACTION', 'observation: gui.replaySkill 必须提供 skillId 字段')
      }
      const rawParams = isPlainObject(args.params) ? args.params : {}
      const stringParams: Record<string, string> = {}
      for (const [k, v] of Object.entries(rawParams)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') stringParams[k] = String(v)
      }
      return controller.replayDesktopSkill(agent, { skillId, params: stringParams }, s)
    })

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

function isSandboxServiceLike(value: unknown): value is SandboxServiceLike {
  return typeof value === 'object' && value !== null
    && (typeof Reflect.get(value, 'status') === 'function' || typeof Reflect.get(value, 'confine') === 'function')
}

async function shouldRequestStrictReadOnly(
  scope: Context, runtime: PtcGuiRuntimeLike, exec: ToolRunContext, sandboxPolicy: PtcGuiSandboxPolicy, signal: AbortSignal,
): Promise<boolean> {
  if (runtime.supportsStrictReadOnlyProcess !== true) return false
  const policyService = peekSandboxPolicyService(scope)
  if (typeof policyService?.requiresReadOnlyProcess === 'function' && policyService.requiresReadOnlyProcess(exec.agent?.session)) return true
  const rawSandbox = getOptionalService(scope, 'sandbox')
  if (!isSandboxServiceLike(rawSandbox)) return true
  if (typeof rawSandbox.status === 'function') return rawSandbox.status()?.enforcement === 'full'
  if (typeof rawSandbox.confine === 'function') {
    try {
      const confined = await rawSandbox.confine([process.execPath, '-e', ''], { ...sandboxPolicy, mode: 'read-only' }, signal)
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      return confined.enforcement === 'full'
    } catch (error: unknown) {
      if (signal.aborted) throw toAbortedObservationError(signal.reason)
      scope.logger.debug(
        'avenlo_observe_ptc: sandbox enforcement probe failed (%s)',
        error instanceof Error ? error.message : String(error),
      )
      return false
    }
  }
  return true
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
      assertNoUnknownObsKeys({ ...args }, ['code', 'purpose'], ['code', 'purpose'], 'avenlo_observe_ptc')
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
      }, { global: true })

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
        const strictReadOnly = await shouldRequestStrictReadOnly(agent.ctx, runtime, exec, sandboxPolicy, runController.signal)
        const effectiveTimeout = runtime.timeout === undefined
          ? timeoutMs
          : Math.min(timeoutMs, runtime.timeout.maxMs)

        const spec = runtime.resolve({
          program: args.code,
          bindings: [bundle.namespace],
          cwd,
          timeoutMs: effectiveTimeout,
          sandboxPolicy,
          ...(strictReadOnly ? { strictReadOnly: true as const } : {}),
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

  const deferral = peekObservationToolDeferral(agent.ctx)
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
