/**
 * Fast-control resolution (`mouseSpeed`, `dryRun`, `cornerFailSafe`), Dry-Run Spotlight preview,
 * CoDrive bullseye/ripple framing, and shared coordinate/dispatch helpers for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mapImageCoordsToScreen } from './backend.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationCaptureStore } from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import { isMouseSpeedProfile } from './types-fast-control.ts'
import { ObservationError } from './types.ts'
import { waitWithAbortSignal } from './ui-tree-utils.ts'
import type {
  BatchStepReceipt,
  CoDriveEvent,
  CoDriveMode,
  CoordinateSpace,
  ExtendedActionDispatchOptions,
  FastMousePoint,
  MouseSpeedProfile,
  ObservationAtomicAction,
  ObservationControlReceipt,
  ObservationRiskTier,
  ResolvedFastControlSettings,
  StableWindowHandle,
  UiElementNode,
} from './types.ts'

/** Effective per-call fast-control & safety configuration resolved from caller overrides + persistent settings. */
export interface FastControlDispatchSettings {
  readonly dryRun: boolean
  readonly mouseSpeed: MouseSpeedProfile
  readonly cornerFailSafe: boolean
}

/** Coordinates & geometry pre-resolved for one atomic control step prior to dispatch or dry-run preview. */
export interface ResolvedStepDispatchGeometry {
  readonly dispatched: ObservationAtomicAction
  readonly coordinateSpace: CoordinateSpace
  readonly remappedFromZoom: boolean
  readonly inputCoords?: FastMousePoint
  readonly screenCoords?: FastMousePoint
  readonly toInputCoords?: FastMousePoint
  readonly toScreenCoords?: FastMousePoint
}

/** Pre-resolved step entry retained across batch execution and dry-run previews. */
export interface PreparedBatchStepItem {
  readonly step: ObservationAtomicAction
  readonly elementId: string | undefined
  readonly meta: {
    readonly resolvedElementId?: string
    readonly elementToken?: string
    readonly snapshotId?: string
    readonly fromZoom?: boolean
    readonly deliveryMode?: 'background' | 'foreground'
    readonly elementNode?: UiElementNode
  } | undefined
  readonly resolved: ResolvedStepDispatchGeometry
}

/** Parameters governing an active Tier-2 `control` CoDrive lease and spotlight framing. */
export interface ControlGuardedOptions {
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly phase: 'spotlight' | 'background'
  readonly targetRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly point?: FastMousePoint
  readonly mode?: CoDriveMode
  readonly ripple?: boolean
  readonly revokeMessage: string
  readonly beginLease: () => () => void
  readonly publishCoDrive: (event: CoDriveEvent) => void
  readonly assertAuth: (revokeMessage: string) => void
}

/**
 * Validate per-call `dryRun` / `mouseSpeed` overrides and merge them with persistent fast-control settings.
 * @param resolveSettings - Optional callback returning current persisted fast-control defaults.
 * @param raw - Raw `avenlo_observe_act` input payload.
 * @returns Effective `dryRun`, `mouseSpeed`, and `cornerFailSafe` values for this invocation.
 */
export function resolveEffectiveFastControl(
  resolveSettings: (() => ResolvedFastControlSettings) | undefined,
  raw: RawActionInput,
): FastControlDispatchSettings {
  const rawDryRun = raw.dryRun ?? raw.dry_run
  if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
    throw new ObservationError('INVALID_ACTION', 'observation: dry_run 必须是布尔值 (true | false)')
  }
  const rawMouseSpeed = raw.mouseSpeed ?? raw.mouse_speed
  if (rawMouseSpeed !== undefined && !isMouseSpeedProfile(rawMouseSpeed)) {
    throw new ObservationError('INVALID_ACTION', 'observation: mouse_speed 必须是 "instant" | "fast" | "natural"')
  }
  const defaults = resolveSettings?.() ?? {
    mouseSpeed: 'instant' as const,
    dryRunDefault: false,
    cornerFailSafe: true,
  }
  return {
    dryRun: rawDryRun ?? defaults.dryRunDefault,
    mouseSpeed: rawMouseSpeed ?? defaults.mouseSpeed,
    cornerFailSafe: defaults.cornerFailSafe,
  }
}

/**
 * Wrap a Tier-2 control operation (live execution or dry-run spotlight) with lease management,
 * CoDrive bullseye/ripple event publishing, and cancellation/revocation guards.
 * @param options - CoDrive framing and consent/lease hooks.
 * @param fn - Asynchronous control or dry-run callback.
 * @returns Result returned by `fn`.
 */
export async function runControlGuarded<T>(
  options: ControlGuardedOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const releaseLease = options.beginLease()
  options.publishCoDrive({
    active: true,
    sessionId: options.sessionId,
    phase: options.phase,
    ...pickDefined({
      targetRect: options.targetRect,
      point: options.point,
      mode: options.mode,
      ripple: options.ripple,
    }),
    label: options.targetLabel,
  })
  try {
    options.assertAuth(options.revokeMessage)
    return await fn()
  } finally {
    options.publishCoDrive({ active: false, sessionId: options.sessionId, phase: 'paused' })
    releaseLease()
  }
}

/**
 * Return `true` when an atomic action produces a pointer click/hover/scroll ripple at a screen coordinate.
 * @param action - Validated atomic action.
 * @param hasPoint - Whether resolved screen coordinates exist.
 * @returns Whether Spotlight should render an active click/bullseye ripple animation.
 */
export function shouldEmitPointerRipple(action: ObservationAtomicAction, hasPoint: boolean): boolean {
  if (!hasPoint) return false
  return (
    action.kind === 'click'
    || action.kind === 'double_click'
    || action.kind === 'triple_click'
    || action.kind === 'drag'
    || action.kind === 'hover'
    || action.kind === 'scroll'
  )
}

/** Format user-facing hint when background control refused to hijack foreground focus. */
export function buildEscalationHint(target: string, reason: string): string {
  return `后台投递未生效并已返回结构化 ActionEscalation（target=${target}, reason=${reason}），未擅自抢占前台焦点；如需前台键鼠执行请显式传入 delivery_mode="foreground"。`
}

/** Extract structured escalation metadata from a backend receipt record when `escalated === true`. */
export function extractEscalation(
  receipt: Readonly<Record<string, unknown>>,
): { readonly target: string; readonly reason: string } | undefined {
  if (receipt.escalated !== true) return undefined
  return {
    target: typeof receipt.escalationTarget === 'string' ? receipt.escalationTarget : 'foreground',
    reason: typeof receipt.escalationReason === 'string' ? receipt.escalationReason : 'delivery_failed',
  }
}

/** Assemble per-step extended dispatch options carrying delivery mode, UIA tokens, speed profile, and kill-switch policy. */
export function buildStepDispatchOpts(
  deliveryMode: 'background' | 'foreground',
  meta: { readonly elementToken?: string; readonly snapshotId?: string } | undefined,
  fromZoom: boolean,
  multiMonitorConsented: boolean,
  targetWindowHandle: StableWindowHandle | undefined,
  fastControl?: FastControlDispatchSettings,
): ExtendedActionDispatchOptions {
  return {
    deliveryMode,
    ...pickDefined({
      elementToken: meta?.elementToken,
      snapshotId: meta?.snapshotId,
      fromZoom: fromZoom ? true : undefined,
      multiMonitorConsented: multiMonitorConsented ? true : undefined,
      targetWindowHandle,
      mouseSpeed: fastControl?.mouseSpeed,
      cornerFailSafe: fastControl?.cornerFailSafe,
    }),
  }
}

/** Assemble a single completed step entry for `batch` execution or dry-run receipts. */
export function buildCompletedStepReceipt(
  stepIndex: number,
  action: ObservationAtomicAction['kind'],
  performed: string | number | boolean,
  resolved: ResolvedStepDispatchGeometry,
  resolvedElementId: string | undefined,
): BatchStepReceipt {
  return {
    stepIndex,
    action,
    performed,
    coordinateSpace: resolved.coordinateSpace,
    ...pickDefined({ inputCoords: resolved.inputCoords, screenCoords: resolved.screenCoords, resolvedElementId }),
  }
}

/** Compute the center coordinate of a cached UI Automation node. */
export function computeElementCenter(node: {
  readonly center?: FastMousePoint
  readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
}): FastMousePoint {
  return node.center ?? {
    x: node.bounds.x + Math.floor(node.bounds.w / 2),
    y: node.bounds.y + Math.floor(node.bounds.h / 2),
  }
}

/** Extract raw input coordinates (and drag destination) from a validated atomic action when present. */
export function extractInputCoordinates(action: ObservationAtomicAction): {
  readonly inputCoords?: FastMousePoint
  readonly toInputCoords?: FastMousePoint
} {
  if (action.kind === 'drag') {
    return { inputCoords: { x: action.x, y: action.y }, toInputCoords: { x: action.toX, y: action.toY } }
  }
  if (
    action.kind === 'click'
    || action.kind === 'double_click'
    || action.kind === 'triple_click'
    || action.kind === 'hover'
    || (action.kind === 'scroll' && action.x !== undefined && action.y !== undefined)
  ) {
    return action.x !== undefined && action.y !== undefined
      ? { inputCoords: { x: action.x, y: action.y } }
      : {}
  }
  return {}
}

/** Return a shallow copy of `action` with screen-space mapped coordinates replacing image-space inputs. */
export function replaceActionCoordinates(
  action: ObservationAtomicAction,
  screenX: number,
  screenY: number,
  toScreenX?: number,
  toScreenY?: number,
): ObservationAtomicAction {
  if (
    action.kind === 'click'
    || action.kind === 'double_click'
    || action.kind === 'triple_click'
    || action.kind === 'hover'
    || action.kind === 'scroll'
  ) {
    return { ...action, x: screenX, y: screenY, coordinateSpace: 'screen' }
  }
  if (action.kind === 'drag') {
    return {
      ...action,
      x: screenX,
      y: screenY,
      toX: toScreenX ?? action.toX,
      toY: toScreenY ?? action.toY,
      coordinateSpace: 'screen',
    }
  }
  return action
}

/** Resolve one atomic control step's `'image'`/`'zoom'` coordinates into physical `'screen'` pixels. */
export function resolveStepForDispatch(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetLabel: string,
  step: ObservationAtomicAction,
  fromZoom = false,
  zoomId?: string,
): ResolvedStepDispatchGeometry {
  const coordinateSpace: CoordinateSpace = 'coordinateSpace' in step
    ? (step.coordinateSpace ?? 'screen')
    : 'screen'
  const { inputCoords, toInputCoords } = extractInputCoordinates(step)
  if (inputCoords === undefined) {
    return { dispatched: step, coordinateSpace, remappedFromZoom: false }
  }
  const hasZoom = fromZoom || zoomId !== undefined
  if (coordinateSpace === 'image' || hasZoom) {
    const targetKey = normalizeObservationTarget(targetLabel).key
    const geometry = hasZoom
      ? captureStore.getZoomGeometry(sessionId, targetKey, zoomId?.trim())
      : captureStore.getGeometry(sessionId, targetKey)
    if (geometry === undefined) {
      throw new ObservationError('INVALID_ACTION', hasZoom
        ? 'observation: 局部放大图已失效或与目标不匹配，请重新放大目标并使用最新 zoom_id。'
        : 'observation: 使用 image 坐标系前必须先对同一目标采集有效截图（当前目标缺少截图几何缓存）')
    }
    const screenCoords = mapImageCoordsToScreen(inputCoords.x, inputCoords.y, geometry)
    const toScreenCoords = toInputCoords === undefined
      ? undefined
      : mapImageCoordsToScreen(toInputCoords.x, toInputCoords.y, geometry)
    return {
      dispatched: replaceActionCoordinates(step, screenCoords.x, screenCoords.y, toScreenCoords?.x, toScreenCoords?.y),
      coordinateSpace,
      remappedFromZoom: hasZoom,
      inputCoords,
      screenCoords,
      ...(toInputCoords === undefined ? {} : { toInputCoords }),
      ...(toScreenCoords === undefined ? {} : { toScreenCoords }),
    }
  }
  return {
    dispatched: step,
    coordinateSpace,
    remappedFromZoom: false,
    inputCoords,
    screenCoords: { x: Math.round(inputCoords.x), y: Math.round(inputCoords.y) },
    ...(toInputCoords === undefined ? {} : { toInputCoords }),
    ...(toInputCoords === undefined ? {} : { toScreenCoords: { x: Math.round(toInputCoords.x), y: Math.round(toInputCoords.y) } }),
  }
}

function formatSingleTargetSummary(
  targetLabel: string,
  action: ObservationAtomicAction,
  point: FastMousePoint | undefined,
  resolvedElementId: string | undefined,
  elementNode: UiElementNode | undefined,
): string {
  const parts: string[] = [action.kind, `target="${targetLabel}"`]
  if (resolvedElementId !== undefined) {
    const label = elementNode?.name !== undefined && elementNode.name.length > 0
      ? `${resolvedElementId} (${elementNode.name})`
      : resolvedElementId
    parts.push(`element=${label}`)
  }
  if (point !== undefined) {
    parts.push(`at (${String(point.x)}, ${String(point.y)})`)
  } else if (action.kind === 'type_text') {
    parts.push(`text(${String(action.text.length)} chars)`)
  } else if (action.kind === 'press_key') {
    parts.push(`key=${action.key}`)
  } else if (action.kind === 'hotkey') {
    parts.push(`keys=${action.keys.join('+')}`)
  }
  return parts.join(' ')
}

/** Default visible dwell time (ms) keeping Dry-Run Ghost Spotlight overlays visible on screen before pausing. */
export const DEFAULT_DRY_RUN_PREVIEW_DWELL_MS = 650

async function waitDryRunPreviewDwell(
  dwellMsOverride: number | undefined,
  signal: AbortSignal | undefined,
  assertAuth: (revokeMessage: string) => void,
  revokeMessage: string,
): Promise<void> {
  const dwellMs = dwellMsOverride ?? (process.env.VITEST !== undefined ? 0 : DEFAULT_DRY_RUN_PREVIEW_DWELL_MS)
  if (dwellMs > 0) {
    await waitWithAbortSignal(dwellMs, signal ?? new AbortController().signal)
    assertAuth(revokeMessage)
    return
  }
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Execute an atomic control action in Dry-Run preview mode: emits a `mode: 'dry_run'` Spotlight
 * frame carrying bullseye `point` and `ripple: true`, holds the visible preview dwell (or yields
 * microtasks when dwell is `0`), and returns a structured receipt without touching `backend.performAction`.
 * @param params - Resolved dispatch, element geometry, signal, and CoDrive lease hooks.
 * @returns Structured dry-run receipt containing coordinates and element summary.
 */
export async function executeDryRunSingleAction(params: {
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly validated: ObservationAtomicAction
  readonly stepResolved: ResolvedStepDispatchGeometry
  readonly deliveryMode: 'background' | 'foreground'
  readonly riskTier: ObservationRiskTier
  readonly fastControl: FastControlDispatchSettings
  readonly resolvedElementId?: string
  readonly elementNode?: UiElementNode
  readonly signal?: AbortSignal
  readonly dryRunDwellMs?: number
  readonly beginLease: () => () => void
  readonly publishCoDrive: (event: CoDriveEvent) => void
  readonly assertAuth: (revokeMessage: string) => void
}): Promise<ObservationControlReceipt> {
  const {
    sessionId, targetLabel, validated, stepResolved, deliveryMode, riskTier,
    fastControl, resolvedElementId, elementNode, signal, dryRunDwellMs, beginLease, publishCoDrive, assertAuth,
  } = params
  const spotlightPoint = stepResolved.screenCoords
    ?? (elementNode !== undefined ? computeElementCenter(elementNode) : undefined)
  const revokeMessage = 'observation: 控制授权在预演期间已被撤销，已中止 Dry-Run 预演'

  return runControlGuarded(
    {
      sessionId,
      targetLabel,
      phase: 'spotlight',
      ...pickDefined({ targetRect: elementNode?.bounds, point: spotlightPoint }),
      mode: 'dry_run',
      ripple: true,
      revokeMessage,
      beginLease,
      publishCoDrive,
      assertAuth,
    },
    async () => {
      await waitDryRunPreviewDwell(dryRunDwellMs, signal, assertAuth, revokeMessage)
      return {
        dryRun: true,
        performed: 'dry_run',
        plannedAction: validated.kind,
        target: targetLabel,
        targetSummary: formatSingleTargetSummary(targetLabel, validated, spotlightPoint, resolvedElementId, elementNode),
        coordinateSpace: stepResolved.coordinateSpace,
        deliveryMode,
        riskTier,
        mouseSpeed: fastControl.mouseSpeed,
        cornerFailSafe: fastControl.cornerFailSafe,
        ...pickDefined({
          inputCoords: stepResolved.inputCoords,
          screenCoords: stepResolved.screenCoords ?? spotlightPoint,
          toInputCoords: stepResolved.toInputCoords,
          toScreenCoords: stepResolved.toScreenCoords,
          resolvedElementId,
        }),
      }
    },
  )
}

/**
 * Execute a batch control sequence in Dry-Run preview mode without calling hardware backends.
 * @param params - Resolved batch steps, target metadata, and CoDrive lease hooks.
 * @returns Structured batch dry-run receipt listing all planned steps.
 */
export async function executeDryRunBatchAction(params: {
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly preparedSteps: readonly PreparedBatchStepItem[]
  readonly preResolvedFirstBounds?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly deliveryMode: 'background' | 'foreground'
  readonly riskTier: ObservationRiskTier
  readonly fastControl: FastControlDispatchSettings
  readonly signal?: AbortSignal
  readonly dryRunDwellMs?: number
  readonly beginLease: () => () => void
  readonly publishCoDrive: (event: CoDriveEvent) => void
  readonly assertAuth: (revokeMessage: string) => void
}): Promise<ObservationControlReceipt> {
  const {
    sessionId, targetLabel, preparedSteps, preResolvedFirstBounds, deliveryMode,
    riskTier, fastControl, signal, dryRunDwellMs, beginLease, publishCoDrive, assertAuth,
  } = params
  const firstStepWithCoords = preparedSteps.find(item => item.resolved.screenCoords !== undefined)
  const firstElementNode = preparedSteps.find(item => item.meta?.elementNode !== undefined)?.meta?.elementNode
  const spotlightPoint = firstStepWithCoords?.resolved.screenCoords
    ?? (firstElementNode !== undefined ? computeElementCenter(firstElementNode) : undefined)
  const revokeMessage = 'observation: 控制授权在预演期间已被撤销，已中止批量 Dry-Run 预演'

  return runControlGuarded(
    {
      sessionId,
      targetLabel,
      phase: 'spotlight',
      ...pickDefined({ targetRect: preResolvedFirstBounds, point: spotlightPoint }),
      mode: 'dry_run',
      ripple: true,
      revokeMessage,
      beginLease,
      publishCoDrive,
      assertAuth,
    },
    async () => {
      await waitDryRunPreviewDwell(dryRunDwellMs, signal, assertAuth, revokeMessage)
      const completedSteps = preparedSteps.map((item, idx) =>
        buildCompletedStepReceipt(idx, item.step.kind, 'dry_run', item.resolved, item.elementId),
      )
      const pointDesc = spotlightPoint !== undefined ? ` starting at (${String(spotlightPoint.x)}, ${String(spotlightPoint.y)})` : ''
      return {
        dryRun: true,
        performed: 'dry_run',
        plannedAction: 'batch',
        target: targetLabel,
        targetSummary: `batch(${String(preparedSteps.length)}) on target="${targetLabel}"${pointDesc}`,
        coordinateSpace: 'screen',
        deliveryMode,
        riskTier,
        mouseSpeed: fastControl.mouseSpeed,
        cornerFailSafe: fastControl.cornerFailSafe,
        batchSucceeded: true,
        totalSteps: preparedSteps.length,
        completedCount: completedSteps.length,
        completedSteps,
      }
    },
  )
}
