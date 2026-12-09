/** Model-facing observation and split-consent tools registered exclusively on live root Agent scopes. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId, isAttachmentError } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-computer-use'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { classifyForegroundSample, computeLumaMadScore } from './ambient-sense.ts'
import {
  assertWindowScopedHotkeyAllowed,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  filterTargetWindows,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  parsePowerShellUiTreeJson,
  summarizeTargetWindows,
} from './backend.ts'
import { sanitizeUiText } from './win32-ps-input.ts'
import { assertLiveRootAgent, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { ObservationStateRegistry } from './state.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  ObservationError,
  READ_ONLY_ACTION_ERROR_MESSAGE,
  toAbortedObservationError,
  UNTRUSTED_UI_WARNING,
} from './types.ts'
import type {
  CaptureGeometry,
  CoordinateSpace,
  FocusedElementProbe,
  InvokeElementPattern,
  MouseButton,
  ObservationAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationSnapshot,
  PostActionDiff,
  PostActionVerificationSource,
  ScreenInspectionRequest,
  UiTreeSnapshot,
} from './types.ts'

/** Normalized `64x36` luma MAD threshold marking a visible UI change after a control action. */
export const POST_ACTION_MAD_CHANGE_THRESHOLD = 0.015

const POST_ACTION_PROBE_TIMEOUT_MS = 800

/** Bilingual discovery keywords attached to each observation tool when `ctx.avenloToolDeferral` is mounted. */
export const OBSERVATION_TOOL_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  avenlo_observe_windows: ['看屏', '窗口', '桌面', 'window', 'windows', 'screen', 'list'],
  avenlo_observe_screen: ['看屏', '截屏', '屏幕', '窗口', '控件树', 'screen', 'screenshot', 'window', 'uia'],
  avenlo_observe_clear: ['看屏', '清空', '撤销授权', '观察', 'screen', 'window', 'clear', 'revoke'],
  avenlo_observe_act: ['操控', '点击', '键鼠', '看屏', '窗口', 'click', 'uia', 'invoke', 'screen', 'window', 'control'],
} as const

/** Optional deferred tool registration contract satisfied by `ctx.avenloToolDeferral`. */
export interface OptionalObservationToolDeferralService {
  /**
   * Register a root-agent tool either eagerly or in that agent's deferred BM25 catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition.
   * @param options - Optional domain category, keywords, and eager override.
   * @returns Idempotent disposer removing the registration.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: {
      readonly category?: string
      readonly keywords?: readonly string[]
      readonly eager?: boolean
    },
  ): () => void
}

interface OptionalObservationServiceReader {
  get(name: string, strict?: boolean): unknown
}

function peekObservationToolDeferral(ctx: Context): OptionalObservationToolDeferralService | undefined {
  const reader: OptionalObservationServiceReader = ctx
  const raw = reader.get('avenloToolDeferral')
  if (typeof raw !== 'object' || raw === null) return undefined
  const registerFn: unknown = Reflect.get(raw, 'registerAgentTool')
  if (typeof registerFn !== 'function') return undefined
  return {
    registerAgentTool: (agent, definition, options) => {
      const disposer: unknown = Reflect.apply(registerFn, raw, [agent, definition, options])
      return typeof disposer === 'function'
        ? () => { Reflect.apply(disposer, undefined, []) }
        : () => {}
    },
  }
}

/** Screenshot resolution tier for `avenlo_observe_screen`. */
export type ScreenshotDetail = 'standard' | 'high'

const JSON_TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

const OPTIONAL_IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

const SCREEN_OBSERVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    result: { type: 'string', required: true },
    image: OPTIONAL_IMAGE_VALUE_SCHEMA,
  },
} as const

type ScreenObserveOutputValue = InferValue<typeof SCREEN_OBSERVE_OUTPUT_SCHEMA>

function copyOptionalImageFields(image: {
  readonly mediaType: ImageAttachmentRef['mediaType']
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}) {
  return {
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name === undefined ? {} : { name: image.name }),
    ...(image.originalDimensions === undefined ? {} : {
      originalDimensions: { ...image.originalDimensions },
    }),
  }
}

const SCREEN_OBSERVE_OUTPUT = {
  schema: SCREEN_OBSERVE_OUTPUT_SCHEMA,
  render: (_args: object, value: ScreenObserveOutputValue): ContentBlock[] => {
    const blocks: ContentBlock[] = [{ type: 'text', text: value.result }]
    if (value.image !== undefined) {
      blocks.push({
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(value.image.attachmentId),
          ...copyOptionalImageFields(value.image),
        },
      })
    }
    return blocks
  },
} as const

/** Outcome of {@link ObservationController.observeScreenWithAttachment} pairing bounded state with tool-only metadata. */
export interface ObserveScreenResult {
  /** Bounded JSON snapshot written to `pluginState`, carrying any screenshot omission reason. */
  readonly snapshot: ObservationSnapshot
  /** Persisted durable PNG attachment reference when the active model accepts image input. */
  readonly screenshotRef?: ImageAttachmentRef
  /** Sanitized UI Automation tree snapshot kept exclusively in tool output (never stored in `pluginState`). */
  readonly uiTree?: UiTreeSnapshot
  /** Screenshot crop and downscale geometry enabling deterministic `'image'` coordinate mapping. */
  readonly captureGeometry?: CaptureGeometry
  /** Framing note warning the model that external desktop UI text is untrusted input. */
  readonly untrustedUiWarning?: string
}

/** Raw tool or programmatic input parameters accepted by {@link parseObservationAction}. */
export interface RawActionInput {
  readonly action: string
  readonly target?: string
  readonly x?: number
  readonly y?: number
  readonly button?: string
  readonly delta_x?: number
  readonly delta_y?: number
  readonly deltaX?: number
  readonly deltaY?: number
  readonly text?: string
  readonly key?: string
  readonly keys?: readonly string[]
  readonly coordinate_space?: string
  readonly coordinateSpace?: string
  readonly automation_id?: string
  readonly automationId?: string
  readonly name?: string
  readonly control_type?: string
  readonly controlType?: string
  readonly pattern?: string
}

const VALID_INVOKE_PATTERNS = new Set<InvokeElementPattern>(['invoke', 'toggle', 'select', 'expand'])

function parseInvokeSelectorField(fieldName: string, raw: string | undefined, maxCodepoints: number): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', `observation: invoke_element 参数 ${fieldName} 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new ObservationError('INVALID_ACTION', `observation: invoke_element 参数 ${fieldName} 不能为空`)
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new ObservationError('INVALID_ACTION', `observation: invoke_element 参数 ${fieldName} 不能包含控制字符`)
  }
  if (Array.from(trimmed).length > maxCodepoints) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: invoke_element 参数 ${fieldName} 长度不能超过 ${String(maxCodepoints)} 个字符`,
    )
  }
  return trimmed
}

function parseInvokePattern(raw: string | undefined): InvokeElementPattern | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new ObservationError('INVALID_ACTION', 'observation: invoke_element 参数 pattern 必须是字符串')
  }
  const normalized = raw.trim().toLowerCase()
  for (const allowed of VALID_INVOKE_PATTERNS) {
    if (allowed === normalized) return allowed
  }
  throw new ObservationError(
    'INVALID_ACTION',
    `observation: invoke_element 不支持的 pattern "${raw}"（仅支持 invoke / toggle / select / expand）`,
  )
}

function parseMouseButton(button: string | undefined): MouseButton {
  if (button === undefined || button === 'left') return 'left'
  if (button === 'right' || button === 'middle') return button
  throw new ObservationError('INVALID_ACTION', `observation: 不支持的鼠标按键 "${button}"`)
}

function parseOptionalCoordinateSpace(rawSpace: string | undefined): CoordinateSpace | undefined {
  if (rawSpace === undefined) return undefined
  if (rawSpace === 'screen' || rawSpace === 'image') return rawSpace
  throw new ObservationError('INVALID_ACTION', `observation: 不支持的坐标系 "${rawSpace}"（仅支持 "screen" 或 "image"）`)
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
}

/**
 * Validate raw model tool parameters into a strictly typed {@link ObservationAction}.
 * @param raw - Raw parameters passed to `avenlo_observe_act`.
 * @param targetLabel - Normalized target label resolved during consent.
 * @returns Validated action ready for backend dispatch.
 */
export function parseObservationAction(raw: RawActionInput, targetLabel: string): ObservationAction {
  const coordSpace = parseOptionalCoordinateSpace(raw.coordinate_space ?? raw.coordinateSpace)
  switch (raw.action) {
    case 'click': {
      if (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || typeof raw.y !== 'number' || !Number.isFinite(raw.y)) {
        throw new ObservationError('INVALID_ACTION', 'observation: click 动作必须提供有限数值坐标 x 和 y')
      }
      return {
        kind: 'click',
        target: targetLabel,
        x: raw.x,
        y: raw.y,
        button: parseMouseButton(raw.button),
        ...(coordSpace === undefined ? {} : { coordinateSpace: coordSpace }),
      }
    }
    case 'double_click': {
      if (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || typeof raw.y !== 'number' || !Number.isFinite(raw.y)) {
        throw new ObservationError('INVALID_ACTION', 'observation: double_click 动作必须提供有限数值坐标 x 和 y')
      }
      return {
        kind: 'double_click',
        target: targetLabel,
        x: raw.x,
        y: raw.y,
        button: parseMouseButton(raw.button),
        ...(coordSpace === undefined ? {} : { coordinateSpace: coordSpace }),
      }
    }
    case 'scroll': {
      const hasX = raw.x !== undefined
      const hasY = raw.y !== undefined
      if (hasX !== hasY) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作若指定坐标，必须同时提供有限数值 x 和 y')
      }
      if (hasX && (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || typeof raw.y !== 'number' || !Number.isFinite(raw.y))) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作坐标 x 和 y 必须是有限数值')
      }
      if (coordSpace === 'image' && !hasX) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 使用 image 坐标系时必须提供 x 和 y 坐标')
      }
      const rawDeltaX = raw.delta_x ?? raw.deltaX
      const rawDeltaY = raw.delta_y ?? raw.deltaY
      if (rawDeltaX !== undefined && (typeof rawDeltaX !== 'number' || !Number.isFinite(rawDeltaX))) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作 delta_x 必须是有限数值')
      }
      if (rawDeltaY !== undefined && (typeof rawDeltaY !== 'number' || !Number.isFinite(rawDeltaY))) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作 delta_y 必须是有限数值')
      }
      if ((rawDeltaX ?? 0) === 0 && (rawDeltaY ?? 0) === 0) {
        throw new ObservationError('INVALID_ACTION', 'observation: scroll 动作必须提供非零的 delta_x 或 delta_y')
      }
      return {
        kind: 'scroll',
        target: targetLabel,
        ...(typeof raw.x === 'number' && typeof raw.y === 'number' ? { x: raw.x, y: raw.y } : {}),
        ...(rawDeltaX === undefined ? {} : { deltaX: rawDeltaX }),
        ...(rawDeltaY === undefined ? {} : { deltaY: rawDeltaY }),
        ...(coordSpace === undefined ? {} : { coordinateSpace: coordSpace }),
      }
    }
    case 'type_text': {
      if (coordSpace === 'image') {
        throw new ObservationError('INVALID_ACTION', 'observation: type_text 动作不支持 image 坐标系')
      }
      if (typeof raw.text !== 'string' || raw.text.length === 0) {
        throw new ObservationError('INVALID_ACTION', 'observation: type_text 动作必须提供非空 text')
      }
      return {
        kind: 'type_text',
        target: targetLabel,
        text: raw.text,
      }
    }
    case 'press_key': {
      if (coordSpace === 'image') {
        throw new ObservationError('INVALID_ACTION', 'observation: press_key 动作不支持 image 坐标系')
      }
      if (typeof raw.key !== 'string' || (raw.key !== ' ' && raw.key.trim().length === 0)) {
        throw new ObservationError('INVALID_ACTION', 'observation: press_key 动作必须提供非空 key')
      }
      const keyValue = raw.key === ' ' ? ' ' : raw.key.trim()
      normalizeSinglePressKey(keyValue)
      return {
        kind: 'press_key',
        target: targetLabel,
        key: keyValue,
      }
    }
    case 'hotkey': {
      if (coordSpace === 'image') {
        throw new ObservationError('INVALID_ACTION', 'observation: hotkey 动作不支持 image 坐标系')
      }
      const rawKeys: readonly unknown[] | undefined = Array.isArray(raw.keys) ? raw.keys : undefined
      if (rawKeys === undefined) {
        throw new ObservationError('INVALID_ACTION', 'observation: hotkey 动作必须提供非空字符串数组 keys')
      }
      const normalizedKeys: string[] = []
      for (const item of rawKeys) {
        if (typeof item !== 'string') {
          throw new ObservationError('INVALID_ACTION', 'observation: hotkey 按键名称必须是字符串')
        }
        normalizedKeys.push(item.trim())
      }
      const resolvedVks = normalizeHotkeyVirtualKeys(normalizedKeys)
      if (parseScreenScope(targetLabel) === undefined) {
        assertWindowScopedHotkeyAllowed(resolvedVks)
      }
      return {
        kind: 'hotkey',
        target: targetLabel,
        keys: normalizedKeys,
      }
    }
    case 'invoke_element': {
      if (coordSpace === 'image') {
        throw new ObservationError('INVALID_ACTION', 'observation: invoke_element 动作不支持 image 坐标系')
      }
      const automationId = parseInvokeSelectorField(
        'automationId',
        raw.automationId ?? raw.automation_id,
        MAX_UI_IDENTIFIER_CODEPOINTS,
      )
      const name = parseInvokeSelectorField('name', raw.name, MAX_UI_IDENTIFIER_CODEPOINTS)
      if (automationId === undefined && name === undefined) {
        throw new ObservationError(
          'INVALID_ACTION',
          'observation: invoke_element 动作至少需要提供 automationId 或 name 之一',
        )
      }
      const controlType = parseInvokeSelectorField(
        'controlType',
        raw.controlType ?? raw.control_type,
        64,
      )
      const pattern = parseInvokePattern(raw.pattern)
      return {
        kind: 'invoke_element',
        target: targetLabel,
        ...(automationId === undefined ? {} : { automationId }),
        ...(name === undefined ? {} : { name }),
        ...(controlType === undefined ? {} : { controlType }),
        ...(pattern === undefined ? {} : { pattern }),
      }
    }
    default:
      throw new ObservationError('INVALID_ACTION', `observation: 未知控制动作 "${raw.action}"`)
  }
}

async function runWithAbortSignal<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toAbortedObservationError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(task)
      .then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) {
            reject(toAbortedObservationError(signal.reason))
          } else {
            resolve(value)
          }
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) {
            reject(toAbortedObservationError(signal.reason))
          } else {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        },
      )
  })
}

function extractInputCoordinates(action: ObservationAction): { readonly x: number; readonly y: number } | undefined {
  if (action.kind === 'click' || action.kind === 'double_click') {
    return { x: action.x, y: action.y }
  }
  if (action.kind === 'scroll' && action.x !== undefined && action.y !== undefined) {
    return { x: action.x, y: action.y }
  }
  return undefined
}

function resolveEffectiveCoordinateSpace(action: ObservationAction): CoordinateSpace {
  if (
    (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'scroll')
    && action.coordinateSpace !== undefined
  ) {
    return action.coordinateSpace
  }
  return 'screen'
}

function replaceActionCoordinates(
  action: ObservationAction,
  screenX: number,
  screenY: number,
  explicitScreenTag: boolean,
): ObservationAction {
  switch (action.kind) {
    case 'click':
      return {
        kind: 'click',
        target: action.target,
        x: screenX,
        y: screenY,
        button: action.button,
        ...(explicitScreenTag ? { coordinateSpace: 'screen' } : {}),
      }
    case 'double_click':
      return {
        kind: 'double_click',
        target: action.target,
        x: screenX,
        y: screenY,
        ...(action.button === undefined ? {} : { button: action.button }),
        ...(explicitScreenTag ? { coordinateSpace: 'screen' } : {}),
      }
    case 'scroll':
      return {
        kind: 'scroll',
        target: action.target,
        x: screenX,
        y: screenY,
        ...(action.deltaX === undefined ? {} : { deltaX: action.deltaX }),
        ...(action.deltaY === undefined ? {} : { deltaY: action.deltaY }),
        ...(explicitScreenTag ? { coordinateSpace: 'screen' } : {}),
      }
    case 'type_text':
    case 'press_key':
    case 'hotkey':
    case 'invoke_element':
      return action
  }
}

interface ActionVerificationBaseline {
  readonly luma?: Uint8Array
  readonly activeWindow?: string
  readonly focusedElement?: string
}

async function runBoundedProbe<T>(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number,
  task: (probeSignal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (outerSignal?.aborted) return undefined
  const timeoutController = new AbortController()
  const onOuterAbort = (): void => {
    timeoutController.abort(outerSignal?.reason)
  }
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('post-action probe timed out'))
  }, timeoutMs)
  timer.unref()
  try {
    return await runWithAbortSignal(timeoutController.signal, () => task(timeoutController.signal))
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

async function probeUiaOrForegroundState(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal | undefined,
): Promise<FocusedElementProbe | undefined> {
  if (backend.probeFocusedElement !== undefined) {
    const probed = await runBoundedProbe(
      outerSignal,
      POST_ACTION_PROBE_TIMEOUT_MS,
      probeSignal => backend.probeFocusedElement?.({ target: targetLabel }, probeSignal) ?? Promise.resolve(null),
    )
    if (probed !== undefined && probed !== null) {
      const activeWindow = probed.activeWindow === undefined ? undefined : sanitizeUiText(probed.activeWindow, 160)
      const focusedElement = probed.focusedElement === undefined ? undefined : sanitizeUiText(probed.focusedElement, 160)
      if ((activeWindow !== undefined && activeWindow.length > 0) || (focusedElement !== undefined && focusedElement.length > 0)) {
        return {
          ...(activeWindow !== undefined && activeWindow.length > 0 ? { activeWindow } : {}),
          ...(focusedElement !== undefined && focusedElement.length > 0 ? { focusedElement } : {}),
        }
      }
    }
  }
  if (backend.senseForeground !== undefined) {
    const sample = await runBoundedProbe(
      outerSignal,
      POST_ACTION_PROBE_TIMEOUT_MS,
      probeSignal => backend.senseForeground?.(probeSignal) ?? Promise.resolve(null),
    )
    if (sample !== undefined && sample !== null) {
      const classified = classifyForegroundSample(sample)
      if (!classified.paused) {
        const proc = sanitizeUiText(sample.processName, 80)
        const title = sanitizeUiText(sample.title, 120)
        const label = proc.length > 0 && title.length > 0
          ? `[${proc}] ${title}`
          : (title.length > 0 ? title : proc)
        if (label.length > 0) {
          return { activeWindow: label }
        }
      }
    }
  }
  return undefined
}

async function sampleActionBaseline(
  backend: ObservationBackend,
  targetLabel: string,
  outerSignal: AbortSignal,
): Promise<ActionVerificationBaseline> {
  const canThumb = backend.sampleWatchThumbnail !== undefined
  const canUia = backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined
  if (!canThumb && !canUia) return {}
  const [thumb, uia] = await Promise.all([
    canThumb
      ? runBoundedProbe(
        outerSignal,
        POST_ACTION_PROBE_TIMEOUT_MS,
        probeSignal => backend.sampleWatchThumbnail?.({ target: targetLabel, includeFrame: false }, probeSignal) ?? Promise.resolve(null),
      )
      : Promise.resolve(undefined),
    canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
  ])
  const luma = thumb !== undefined && thumb !== null && thumb.luma64x36.byteLength > 0 ? thumb.luma64x36 : undefined
  return {
    ...(luma === undefined ? {} : { luma }),
    ...(uia?.activeWindow === undefined ? {} : { activeWindow: uia.activeWindow }),
    ...(uia?.focusedElement === undefined ? {} : { focusedElement: uia.focusedElement }),
  }
}

async function resolvePostActionDiff(
  backend: ObservationBackend,
  targetLabel: string,
  baseline: ActionVerificationBaseline,
  outerSignal: AbortSignal,
): Promise<PostActionDiff> {
  try {
    const canThumb = baseline.luma !== undefined && backend.sampleWatchThumbnail !== undefined
    const canUia = backend.probeFocusedElement !== undefined || backend.senseForeground !== undefined
    if ((!canThumb && !canUia) || outerSignal.aborted) {
      return { changed: false, verificationSource: 'none' }
    }
    const [afterThumb, afterUia] = await Promise.all([
      canThumb
        ? runBoundedProbe(
          outerSignal,
          POST_ACTION_PROBE_TIMEOUT_MS,
          probeSignal => backend.sampleWatchThumbnail?.({ target: targetLabel, includeFrame: false }, probeSignal) ?? Promise.resolve(null),
        )
        : Promise.resolve(undefined),
      canUia ? probeUiaOrForegroundState(backend, targetLabel, outerSignal) : Promise.resolve(undefined),
    ])

    let visualDiffMad: number | undefined
    if (
      baseline.luma !== undefined
      && afterThumb !== undefined
      && afterThumb !== null
      && afterThumb.luma64x36.byteLength === baseline.luma.byteLength
      && afterThumb.luma64x36.byteLength > 0
    ) {
      visualDiffMad = Number(computeLumaMadScore(baseline.luma, afterThumb.luma64x36).toFixed(4))
    }

    const activeWindowAfter = afterUia?.activeWindow
    const focusedElementAfter = afterUia?.focusedElement
    const hasMad = visualDiffMad !== undefined
    const hasUia = activeWindowAfter !== undefined || focusedElementAfter !== undefined

    let verificationSource: PostActionVerificationSource
    if (hasMad && hasUia) verificationSource = 'mad-and-uia'
    else if (hasUia) verificationSource = 'uia'
    else if (hasMad) verificationSource = 'mad'
    else verificationSource = 'none'

    const madChanged = visualDiffMad !== undefined && visualDiffMad >= POST_ACTION_MAD_CHANGE_THRESHOLD
    const windowChanged = baseline.activeWindow !== undefined
      && activeWindowAfter !== undefined
      && baseline.activeWindow !== activeWindowAfter
    const focusChanged = baseline.focusedElement !== undefined
      && focusedElementAfter !== undefined
      && baseline.focusedElement !== focusedElementAfter
    const changed = verificationSource === 'none' ? false : (madChanged || windowChanged || focusChanged)

    return {
      changed,
      ...(visualDiffMad === undefined ? {} : { visualDiffMad }),
      ...(activeWindowAfter === undefined ? {} : { activeWindowAfter }),
      ...(focusedElementAfter === undefined ? {} : { focusedElementAfter }),
      verificationSource,
    }
  } catch {
    return { changed: false, verificationSource: 'none' }
  }
}

/** Coordinates consent checks, backend calls, `CaptureGeometry` caching, PNG attachment persistence, and `pluginState` updates. */
export class ObservationController {
  private readonly geometryBySession = new Map<SessionId, Map<string, CaptureGeometry>>()

  /**
   * Construct an observation controller.
   * @param ctx - Host plugin context.
   * @param consent - Two-tier consent manager.
   * @param states - Session-scoped `pluginState` registry.
   * @param resolveBackend - Resolver returning the active {@link ObservationBackend}.
   */
  constructor(
    private readonly ctx: Context,
    private readonly consent: ObservationConsentManager,
    private readonly states: ObservationStateRegistry,
    private readonly resolveBackend: () => ObservationBackend,
  ) {}

  /**
   * Read the cached screenshot {@link CaptureGeometry} for a session and target, if available.
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional target window/screen selector (defaults to `'screen'`).
   * @returns Cached capture geometry or `undefined`.
   */
  getSessionGeometry(sessionId: SessionId, rawTarget?: string): CaptureGeometry | undefined {
    const key = normalizeObservationTarget(rawTarget).key
    return this.geometryBySession.get(sessionId)?.get(key)
  }

  /**
   * Clear cached {@link CaptureGeometry} entries for one root session (or a single target within that session).
   * @param sessionId - Root session identity.
   * @param rawTarget - Optional specific target selector; when omitted, clears every target in the session.
   */
  clearSessionGeometry(sessionId: SessionId, rawTarget?: string): void {
    if (rawTarget === undefined) {
      this.geometryBySession.delete(sessionId)
      return
    }
    const sessionMap = this.geometryBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(normalizeObservationTarget(rawTarget).key)
    if (sessionMap.size === 0) {
      this.geometryBySession.delete(sessionId)
    }
  }

  /**
   * Clear cached {@link CaptureGeometry} entries across all root sessions (for example on global panic silence).
   */
  clearAllGeometry(): void {
    this.geometryBySession.clear()
  }

  private setTargetGeometry(sessionId: SessionId, targetKey: string, geometry: CaptureGeometry): void {
    const sessionMap = this.geometryBySession.get(sessionId) ?? new Map<string, CaptureGeometry>()
    sessionMap.set(targetKey, geometry)
    this.geometryBySession.set(sessionId, sessionMap)
  }

  private deleteTargetGeometry(sessionId: SessionId, targetKey: string): void {
    const sessionMap = this.geometryBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(targetKey)
    if (sessionMap.size === 0) {
      this.geometryBySession.delete(sessionId)
    }
  }

  /**
   * Return whether the active backend provides an input-capable `performAction` implementation.
   * @returns `true` when `avenlo_observe_act` can be dispatched against the backend.
   */
  supportsControlActions(): boolean {
    return this.resolveBackend().performAction !== undefined
  }

  /**
   * Request Tier 1 `observe` consent, list visible windows, and update `avenlo-observation` `pluginState`.
   * @param agent - Live root Agent.
   * @param signal - Cancellation signal.
   * @returns Written bounded snapshot.
   */
  async observeWindows(agent: Agent, signal: AbortSignal): Promise<ObservationSnapshot> {
    assertLiveRootAgent(this.ctx, agent)
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', 'screen', combinedSignal)
    assertNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在确认期间撤销或清空，已拦截窗口读取')
    }
    assertLiveRootAgent(this.ctx, agent)
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    try {
      const windows = await runWithAbortSignal(
        combinedSignal,
        () => this.resolveBackend().listWindows(combinedSignal),
      )
      assertNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)
      const activeProvider = this.ctx.get('computerUse')?.providerName
      const summaryPrefix = activeProvider === undefined ? '' : `[computerUse:${activeProvider}] `
      const elementsSummary = windows.length === 0
        ? `${summaryPrefix}当前未检测到可见窗口。`
        : `${summaryPrefix}共检测到 ${String(windows.length)} 个可见窗口。`
      return this.states.write(
        sessionId,
        {
          observedAt: new Date().toISOString(),
          target: target.label,
          windows,
          ...(windows[0] === undefined ? {} : { activeWindow: windows[0] }),
          elementsSummary,
        },
        expectedGeneration,
      )
    } finally {
      releaseLease()
    }
  }

  private async isModelImageCapable(agent: Agent, signal: AbortSignal): Promise<boolean> {
    const routed = agent.session.requestHeader()?.config
    const provider = routed?.provider ?? agent.options.provider
    const model = routed?.model ?? agent.options.model
    const llm = this.ctx.get('llm')
    if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0 || llm === undefined) {
      return false
    }
    try {
      const info = await runWithAbortSignal(
        signal,
        () => llm.resolveModelInfo(provider, model, signal),
      )
      return info.inputModalities?.includes('image') === true
    } catch {
      assertNotAborted(signal)
      return false
    }
  }

  private async tryPersistScreenshot(
    pngBytes: Uint8Array,
    sessionId: Agent['session']['id'],
    expectedGeneration: number,
    signal: AbortSignal,
  ): Promise<{ readonly ref?: ImageAttachmentRef; readonly omittedReason?: string }> {
    assertNotAborted(signal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
    }
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) {
      return { omittedReason: 'attachments_unavailable' }
    }
    if (pngBytes.byteLength === 0) {
      return { omittedReason: 'empty_screenshot' }
    }
    const { maxImageBytes, maxMessageImageBytes, maxImagesPerMessage, mediaTypes } = attachments.imageLimits
    if (maxImagesPerMessage < 1) {
      return { omittedReason: 'screenshot_exceeds_max_images_per_message' }
    }
    if (!mediaTypes.includes('image/png')) {
      return { omittedReason: 'unsupported_image_media_type' }
    }
    if (pngBytes.byteLength > maxImageBytes) {
      return { omittedReason: 'screenshot_exceeds_max_image_bytes' }
    }
    if (pngBytes.byteLength > maxMessageImageBytes) {
      return { omittedReason: 'screenshot_exceeds_max_message_image_bytes' }
    }
    try {
      const ref = await runWithAbortSignal(
        signal,
        () => attachments.saveImage({
          data: pngBytes,
          mediaType: 'image/png',
          name: 'avenlo-observation.png',
        }),
      )
      assertNotAborted(signal)
      if (this.states.generation(sessionId) !== expectedGeneration) {
        throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
      }
      return { ref }
    } catch (error: unknown) {
      assertNotAborted(signal)
      if (isAttachmentError(error)) {
        return { omittedReason: `attachment_error:${error.code}` }
      }
      throw error
    }
  }

  /**
   * Request Tier 1 `observe` consent for the target, inspect UI/screen metadata (and optional UIA tree),
   * persist any PNG screenshot only when the active model route supports image input and deployment attachment
   * limits permit, update the `CaptureGeometry` cache, and project summary-only state into `pluginState`.
   * @param agent - Live root Agent.
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param includeScreenshot - Whether to request a screenshot when supported by the backend and model route.
   * @param signal - Cancellation signal.
   * @param includeUiTree - Whether to request a bounded Windows UI Automation control tree in tool output.
   * @param detail - Screenshot resolution tier (`'standard'` defaults to 1568px; `'high'` allows 4096px).
   * @returns Written bounded snapshot alongside optional image attachment, UIA tree, and capture geometry.
   */
  async observeScreenWithAttachment(
    agent: Agent,
    rawTarget: string | undefined,
    includeScreenshot: boolean | undefined,
    signal: AbortSignal,
    includeUiTree?: boolean,
    detail?: ScreenshotDetail,
  ): Promise<ObserveScreenResult> {
    assertLiveRootAgent(this.ctx, agent)
    const sessionId = agent.session.id
    const combinedSignal = AbortSignal.any([this.consent.getSessionSignal(sessionId), signal])
    assertNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const target = await this.consent.authorize(agent, 'observe', rawTarget, combinedSignal)
    assertNotAborted(combinedSignal)
    if (this.states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在确认期间撤销或清空，已拦截界面读取')
    }
    assertLiveRootAgent(this.ctx, agent)
    const releaseLease = this.consent.beginActiveLease(sessionId, 'observe', target.label)
    try {
      const imageCapable = includeScreenshot === false
        ? false
        : await this.isModelImageCapable(agent, combinedSignal)
      assertNotAborted(combinedSignal)
      const requestScreenshot = includeScreenshot === false
        ? false
        : (imageCapable ? includeScreenshot : false)
      const maxDimension = requestScreenshot === false
        ? undefined
        : (detail === 'high' ? MAX_SCREENSHOT_DIMENSION : DEFAULT_STANDARD_SCREENSHOT_DIMENSION)
      const inspectionRequest: ScreenInspectionRequest = {
        target: target.label,
        ...(requestScreenshot === undefined ? {} : { includeScreenshot: requestScreenshot }),
        ...(includeUiTree === undefined ? {} : { includeUiTree }),
        ...(maxDimension === undefined ? {} : { maxDimension }),
      }
      const inspection = await runWithAbortSignal(
        combinedSignal,
        () => this.resolveBackend().inspectScreen(inspectionRequest, combinedSignal),
      )
      assertNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)

      const isScreenScope = parseScreenScope(target.label) !== undefined
      const reportedTarget = inspection.target.trim().toLowerCase()
      if (isScreenScope && (target.label !== 'screen' || reportedTarget.startsWith('screen:')) && reportedTarget !== target.label) {
        throw new ObservationError('BACKEND_FAILED', 'observation: 后端返回的屏幕范围与已授权范围不一致')
      }
      const scopedWindows = isScreenScope || inspection.windows === undefined
        ? inspection.windows
        : filterTargetWindows(inspection.windows, target.label)
      const scopedActiveWindow = isScreenScope
        ? inspection.activeWindow
        : (
          inspection.activeWindow !== undefined
          && filterTargetWindows([inspection.activeWindow], target.label).length > 0
        )
          ? inspection.activeWindow
          : scopedWindows?.[0]

      let scopedElementsSummary = inspection.elementsSummary
      if (!isScreenScope && inspection.windows !== undefined && scopedElementsSummary !== undefined) {
        const excludedWindows = inspection.windows.filter(
          win => filterTargetWindows([win], target.label).length === 0,
        )
        if (excludedWindows.some(win => win.title.length > 0 && scopedElementsSummary?.includes(win.title) === true)) {
          scopedElementsSummary = summarizeTargetWindows(scopedWindows ?? [], target.label)
        }
      }

      let scopedUiTree: UiTreeSnapshot | undefined
      if (inspection.uiTree !== undefined && includeUiTree !== false) {
        const sanitizedTree = parsePowerShellUiTreeJson(JSON.stringify(inspection.uiTree))
        if (
          !isScreenScope
          && (sanitizedTree.windowTitle.length > 0 || sanitizedTree.processName.length > 0 || sanitizedTree.pid > 0)
          && filterTargetWindows(
            [{ id: sanitizedTree.pid, processName: sanitizedTree.processName, title: sanitizedTree.windowTitle || target.label }],
            target.label,
          ).length === 0
        ) {
          scopedUiTree = {
            windowTitle: '',
            processName: '',
            pid: 0,
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 0,
            elapsedMs: sanitizedTree.elapsedMs,
            elements: [],
            omittedReason: 'target_mismatch',
          }
        } else {
          scopedUiTree = sanitizedTree
        }
      }

      let screenshotRef: ImageAttachmentRef | undefined
      let screenshotOmittedReason: string | undefined
      if (includeScreenshot !== false) {
        if (!imageCapable) {
          if (includeScreenshot === true || inspection.screenshotPng !== undefined) {
            screenshotOmittedReason = 'model_not_image_capable'
          }
        } else if (inspection.screenshotPng !== undefined) {
          const outcome = await this.tryPersistScreenshot(
            inspection.screenshotPng,
            sessionId,
            expectedGeneration,
            combinedSignal,
          )
          screenshotRef = outcome.ref
          screenshotOmittedReason = outcome.omittedReason
        }
      }
      assertNotAborted(combinedSignal)
      assertLiveRootAgent(this.ctx, agent)

      let activeGeometry: CaptureGeometry | undefined
      if (includeScreenshot === false) {
        this.deleteTargetGeometry(sessionId, target.key)
      } else if (
        inspection.captureGeometry !== undefined
        && (screenshotRef !== undefined || inspection.screenshotPng === undefined)
        && screenshotOmittedReason === undefined
      ) {
        activeGeometry = inspection.captureGeometry
        this.setTargetGeometry(sessionId, target.key, activeGeometry)
      } else {
        this.deleteTargetGeometry(sessionId, target.key)
      }

      const persisted = this.states.write(
        sessionId,
        {
          observedAt: new Date().toISOString(),
          target: target.label,
          ...(scopedWindows === undefined ? {} : { windows: scopedWindows }),
          ...(scopedActiveWindow === undefined ? {} : { activeWindow: scopedActiveWindow }),
          ...(scopedElementsSummary === undefined ? {} : { elementsSummary: scopedElementsSummary }),
          ...(screenshotRef === undefined ? {} : { screenshotAttachmentId: screenshotRef.attachmentId }),
        },
        expectedGeneration,
      )
      const snapshot: ObservationSnapshot = screenshotOmittedReason === undefined
        ? persisted
        : { ...persisted, screenshotOmittedReason }
      return {
        snapshot,
        ...(screenshotRef === undefined ? {} : { screenshotRef }),
        ...(scopedUiTree === undefined ? {} : { uiTree: scopedUiTree }),
        ...(activeGeometry === undefined ? {} : { captureGeometry: activeGeometry }),
        untrustedUiWarning: UNTRUSTED_UI_WARNING,
      }
    } finally {
      releaseLease()
    }
  }

  /**
   * Request Tier 1 `observe` consent for the target, inspect UI/screen metadata, persist any PNG screenshot, and update `pluginState`.
   * @param agent - Live root Agent.
   * @param rawTarget - Optional target window/application or `'screen'`.
   * @param includeScreenshot - Whether to request a screenshot when supported by the backend.
   * @param signal - Cancellation signal.
   * @param includeUiTree - Optional UIA control-tree flag.
   * @param detail - Optional screenshot resolution tier (`'standard'` or `'high'`).
   * @returns Written bounded snapshot.
   */
  async observeScreen(
    agent: Agent,
    rawTarget: string | undefined,
    includeScreenshot: boolean | undefined,
    signal: AbortSignal,
    includeUiTree?: boolean,
    detail?: ScreenshotDetail,
  ): Promise<ObservationSnapshot> {
    const { snapshot } = await this.observeScreenWithAttachment(agent, rawTarget, includeScreenshot, signal, includeUiTree, detail)
    return snapshot
  }

  /**
   * Revoke all observation/control grants for the root session, wipe cached screenshot geometry, and clear `pluginState`.
   * @param agent - Live root Agent.
   * @returns Confirmation payload naming the cleared session.
   */
  clearSession(agent: Agent): { readonly cleared: true; readonly sessionId: string } {
    assertLiveRootAgent(this.ctx, agent)
    this.clearSessionGeometry(agent.session.id)
    this.consent.revokeSession(agent.session.id)
    this.states.clear(agent.session.id)
    return { cleared: true, sessionId: agent.session.id }
  }

  /**
   * Request explicit Tier 2 `control` consent (never satisfied by `observe` grants), verify that neither
   * session revocation nor turn cancellation occurred while awaiting user confirmation, resolve any `'image'`
   * coordinates against cached {@link CaptureGeometry}, and dispatch one desktop input action.
   * @param agent - Live root Agent.
   * @param raw - Raw tool arguments describing the requested input action.
   * @param signal - Cancellation signal.
   * @returns Backend execution receipt including `coordinateSpace` and mapped coordinates.
   */
  async performControlAction(
    agent: Agent,
    raw: RawActionInput,
    signal: AbortSignal,
  ): Promise<ObservationControlReceipt> {
    assertLiveRootAgent(this.ctx, agent)
    if (this.resolveBackend().performAction === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    const sessionId = agent.session.id
    // Validate parameters (and cached image geometry when coordinate_space === 'image') before prompting userQuestions.
    const preliminary = parseObservationAction(raw, (raw.target ?? '').trim() || 'screen')
    const preliminarySpace = resolveEffectiveCoordinateSpace(preliminary)
    const preliminaryCoords = extractInputCoordinates(preliminary)
    if (preliminarySpace === 'image') {
      const preGeo = this.getSessionGeometry(sessionId, preliminary.target)
      if (preGeo === undefined) {
        throw new ObservationError(
          'INVALID_ACTION',
          'observation: 使用 image 坐标系前必须先对同一目标采集有效截图（当前目标缺少截图几何缓存）',
        )
      }
      if (preliminaryCoords !== undefined) {
        mapImageCoordsToScreen(preliminaryCoords.x, preliminaryCoords.y, preGeo)
      }
    }

    const combinedSignal = AbortSignal.any([
      this.consent.getSessionSignal(sessionId),
      this.consent.getControlSignal(sessionId),
      signal,
    ])
    assertNotAborted(combinedSignal)
    const expectedGeneration = this.states.generation(sessionId)
    const expectedControlGen = this.consent.controlGeneration(sessionId)

    const target = await this.consent.authorize(agent, 'control', preliminary.target, combinedSignal)
    assertNotAborted(combinedSignal)
    if (
      this.states.generation(sessionId) !== expectedGeneration
      || this.consent.controlGeneration(sessionId) !== expectedControlGen
    ) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 控制授权在确认期间已被撤销或轮次已中止，已拒绝执行键鼠操作',
      )
    }
    assertLiveRootAgent(this.ctx, agent)

    const validated = parseObservationAction(raw, target.label)
    const coordinateSpace = resolveEffectiveCoordinateSpace(validated)
    const inputCoords = extractInputCoordinates(validated)
    let screenCoords: { readonly x: number; readonly y: number } | undefined
    let dispatchedAction = validated
    if (inputCoords !== undefined) {
      if (coordinateSpace === 'image') {
        const geometry = this.getSessionGeometry(sessionId, target.label)
        if (geometry === undefined) {
          throw new ObservationError(
            'INVALID_ACTION',
            'observation: 当前目标的截图几何缓存已被清空或不存在，已拒绝执行 image 坐标操作',
          )
        }
        screenCoords = mapImageCoordsToScreen(inputCoords.x, inputCoords.y, geometry)
        dispatchedAction = replaceActionCoordinates(validated, screenCoords.x, screenCoords.y, true)
      } else {
        screenCoords = { x: Math.round(inputCoords.x), y: Math.round(inputCoords.y) }
      }
    }

    const backend = this.resolveBackend()
    if (backend.performAction === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    const releaseLease = this.consent.beginActiveLease(sessionId, 'control', target.label)
    try {
      assertNotAborted(combinedSignal)
      if (
        this.states.generation(sessionId) !== expectedGeneration
        || this.consent.controlGeneration(sessionId) !== expectedControlGen
      ) {
        throw new ObservationError(
          'CONTROL_DENIED',
          'observation: 控制授权在执行前已被撤销，已拦截键鼠操作',
        )
      }
      const baseline = await sampleActionBaseline(backend, target.label, combinedSignal)
      assertNotAborted(combinedSignal)
      const backendReceipt = await runWithAbortSignal(combinedSignal, () => {
        if (backend.performAction === undefined) {
          throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
        }
        return backend.performAction(dispatchedAction, combinedSignal)
      })
      const postActionDiff = await resolvePostActionDiff(backend, target.label, baseline, combinedSignal)
      return {
        ...backendReceipt,
        performed: backendReceipt.performed ?? validated.kind,
        coordinateSpace,
        ...(inputCoords === undefined ? {} : { inputCoords }),
        ...(screenCoords === undefined ? {} : { screenCoords }),
        postActionDiff,
      }
    } finally {
      releaseLease()
    }
  }
}

/**
 * Register observation tools on one root Agent's scoped tool registry (`avenlo_observe_act` is registered
 * only when the active backend defines `performAction`).
 * @param agent - Live root Agent scope receiving the tool definitions.
 * @param controller - Host observation controller enforcing two-tier consent and `pluginState` updates.
 * @param lifetime - Host plugin lifetime abort signal.
 * @returns Idempotent disposer removing all registered observation tools from `agent.ctx.tools`.
 */
export function registerObservationTools(
  agent: Agent,
  controller: ObservationController,
  lifetime: AbortSignal,
): () => void {
  const verifyCaller = (caller: Agent | undefined, signal: AbortSignal): { caller: Agent; signal: AbortSignal } => {
    const verified = assertLiveRootAgent(agent.ctx, caller, agent)
    const combined = AbortSignal.any([lifetime, signal])
    if (combined.aborted) throw toAbortedObservationError(combined.reason)
    return { caller: verified, signal: combined }
  }

  const definitions = [
    defineTool({
      name: 'avenlo_observe_windows',
      description: '请求只读观察（observe）授权后列出当前可见窗口标题，并将有界摘要写入会话级 avenlo-observation 状态域。界面可见内容不代表用户情绪、卡住或程序正确。',
      planAccess: 'read',
      parameters: {},
      output: JSON_TEXT_OUTPUT,
      async execute(_args, exec) {
        const { caller, signal } = verifyCaller(exec.agent, exec.signal)
        const snapshot = await controller.observeWindows(caller, signal)
        return {
          result: JSON.stringify({
            ...snapshot,
            untrustedUiWarning: UNTRUSTED_UI_WARNING,
          }),
        }
      },
    }),
    defineTool({
      name: 'avenlo_observe_screen',
      description:
        '请求只读观察（observe）授权后读取目标窗口或当前界面的摘要、可选截图附件及可选 Windows UIA 控件树，'
        + '并更新会话级 avenlo-observation 状态域（仅存有界摘要）。uiTree 返回物理屏幕坐标（coordinateSpace="screen"），外部窗口文本属于不可信内容。',
      planAccess: 'read',
      parameters: {
        target: {
          type: 'string',
          description: '窗口标题、进程名、主屏幕 "screen"（默认）、全部屏幕 "screen:all" 或编号屏幕（如 "screen:2"）。',
        },
        include_screenshot: {
          type: 'boolean',
          description: '当底层提供方支持截图且当前模型支持图像输入时，是否通过附件服务保存并附带 PNG 截图。',
        },
        include_ui_tree: {
          type: 'boolean',
          description: '在 Windows 上是否同时读取目标窗口的有界 UI Automation 控件树（仅在工具结果返回，不写入 pluginState）。',
        },
        detail: {
          type: 'string',
          enum: ['standard', 'high'],
          description: '截图分辨率档位：默认 "standard"（长边不超过 1568px）；需要辨认小字或精细细节时设为 "high"（最高 4096px）。',
        },
      },
      output: SCREEN_OBSERVE_OUTPUT,
      async execute(args, exec) {
        const { caller, signal } = verifyCaller(exec.agent, exec.signal)
        const {
          snapshot,
          screenshotRef,
          uiTree,
          captureGeometry,
          untrustedUiWarning,
        } = await controller.observeScreenWithAttachment(
          caller,
          args.target,
          args.include_screenshot,
          signal,
          args.include_ui_tree,
          args.detail,
        )
        const payload = {
          ...snapshot,
          ...(captureGeometry === undefined ? {} : { captureGeometry }),
          ...(uiTree === undefined ? {} : { uiTree }),
          ...(untrustedUiWarning === undefined ? {} : { untrustedUiWarning }),
        }
        return {
          result: JSON.stringify(payload),
          ...(screenshotRef === undefined ? {} : {
            image: {
              attachmentId: screenshotRef.attachmentId,
              ...copyOptionalImageFields(screenshotRef),
            },
          }),
        }
      },
    }),
    defineTool({
      name: 'avenlo_observe_clear',
      description: '撤销当前根会话已授予的界面观察与控制授权，并清空 avenlo-observation 插件状态域。',
      timeoutMs: 10_000,
      parameters: {},
      output: JSON_TEXT_OUTPUT,
      execute(_args, exec) {
        const { caller } = verifyCaller(exec.agent, exec.signal)
        return Promise.resolve({ result: JSON.stringify(controller.clearSession(caller)) })
      },
    }),
    ...(controller.supportsControlActions()
      ? [
        defineTool({
          name: 'avenlo_observe_act',
          description:
            '请求独立的键鼠控制（control）授权后执行点击、双击、滚轮、Unicode 文本输入、单键、原子组合键或 UIA 语义直调（invoke_element）操作。'
            + '默认坐标系为物理屏幕 "screen"；若依据截图图像像素定位，必须显式传入 coordinate_space="image"。计划模式（Plan Mode）下不可用。',
          parameters: {
            action: {
              type: 'string',
              required: true,
              enum: ['click', 'double_click', 'scroll', 'type_text', 'press_key', 'hotkey', 'invoke_element'],
              description: '桌面控制动作类型（invoke_element 通过 UIA AutomationId/name 与 Pattern 直接触发控件）。',
            },
            target: {
              type: 'string',
              description: '目标窗口标题、进程名或 "screen"（默认 "screen"）。',
            },
            x: {
              type: 'number',
              description: 'click、double_click 或定点 scroll 动作的横坐标。',
            },
            y: {
              type: 'number',
              description: 'click、double_click 或定点 scroll 动作的纵坐标。',
            },
            coordinate_space: {
              type: 'string',
              enum: ['screen', 'image'],
              description: '输入坐标所在坐标系：默认 "screen"（物理屏幕坐标，对应 UIA bounds/center）；若使用截图 PNG 像素坐标须显式设为 "image"。',
            },
            button: {
              type: 'string',
              enum: ['left', 'right', 'middle'],
              description: 'click 或 double_click 动作的鼠标按键，默认 left。',
            },
            delta_x: {
              type: 'number',
              description: 'scroll 动作的水平滚轮格数（每格 120 单位）。',
            },
            delta_y: {
              type: 'number',
              description: 'scroll 动作的垂直滚轮格数（正数向上，负数向下，每格 120 单位）。',
            },
            text: {
              type: 'string',
              description: 'type_text 动作通过 Unicode SendInput 直接输入的文本（不触碰系统剪贴板）。',
            },
            key: {
              type: 'string',
              description: 'press_key 动作要按下的按键名称。',
            },
            keys: {
              type: 'array',
              items: { type: 'string' },
              description: 'hotkey 动作按顺序按下并反向原子释放的 1–5 个按键数组（如 ["Ctrl", "Shift", "S"]）。',
            },
            automation_id: {
              type: 'string',
              description: 'invoke_element 动作目标控件的 UIA AutomationId（<= 120 字符，与 name 至少提供一个）。',
            },
            automationId: {
              type: 'string',
              description: 'automation_id 的驼峰别名（<= 120 字符）。',
            },
            name: {
              type: 'string',
              description: 'invoke_element 动作目标控件的可访问名称（<= 120 字符，与 automation_id 至少提供一个）。',
            },
            control_type: {
              type: 'string',
              description: 'invoke_element 动作可选控件角色过滤（如 "button"、"checkbox"、"menuitem"）。',
            },
            controlType: {
              type: 'string',
              description: 'control_type 的驼峰别名。',
            },
            pattern: {
              type: 'string',
              enum: ['invoke', 'toggle', 'select', 'expand'],
              description: 'invoke_element 动作显式指定的 UIA 交互 Pattern（invoke / toggle / select / expand）。',
            },
          },
          output: JSON_TEXT_OUTPUT,
          async execute(args, exec) {
            const { caller, signal } = verifyCaller(exec.agent, exec.signal)
            if (agent.ctx.tools.isReadOnly(exec)) {
              throw new ObservationError('CONTROL_DENIED', 'observation: 计划模式（Plan Mode）下禁止执行键鼠控制操作')
            }
            const receipt = await controller.performControlAction(
              caller,
              {
                action: args.action,
                ...(args.target === undefined ? {} : { target: args.target }),
                ...(args.x === undefined ? {} : { x: args.x }),
                ...(args.y === undefined ? {} : { y: args.y }),
                ...(args.coordinate_space === undefined ? {} : { coordinate_space: args.coordinate_space }),
                ...(args.button === undefined ? {} : { button: args.button }),
                ...(args.delta_x === undefined ? {} : { delta_x: args.delta_x }),
                ...(args.delta_y === undefined ? {} : { delta_y: args.delta_y }),
                ...(args.text === undefined ? {} : { text: args.text }),
                ...(args.key === undefined ? {} : { key: args.key }),
                ...(args.keys === undefined ? {} : { keys: args.keys }),
                ...(args.automation_id === undefined ? {} : { automation_id: args.automation_id }),
                ...(args.automationId === undefined ? {} : { automationId: args.automationId }),
                ...(args.name === undefined ? {} : { name: args.name }),
                ...(args.control_type === undefined ? {} : { control_type: args.control_type }),
                ...(args.controlType === undefined ? {} : { controlType: args.controlType }),
                ...(args.pattern === undefined ? {} : { pattern: args.pattern }),
              },
              signal,
            )
            return { result: JSON.stringify(receipt) }
          },
        }),
      ]
      : []),
  ]

  const deferral = peekObservationToolDeferral(agent.ctx)
  const disposers = definitions.map(definition => (
    deferral !== undefined
      ? deferral.registerAgentTool(agent, definition, {
        category: 'observation',
        keywords: OBSERVATION_TOOL_KEYWORDS[definition.name] ?? ['看屏', '截屏', '窗口', '操控', 'screen', 'window', 'uia', 'click'],
      })
      : agent.ctx.tools.register(definition)
  ))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) dispose()
  }
}
