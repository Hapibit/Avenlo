/**
 * Tier-2 control action resolution, coordinate mapping, batch/atomic dispatch,
 * and bounded local self-healing orchestration for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mapImageCoordsToScreen, waitWithAbortSignal } from './backend.ts'
import { assertLiveRootAgent, classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import { parseScreenScope } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import { isExtendedBackend, runWithAbortSignal, type ObservationCaptureStore } from './tools-capture.ts'
import { extractBatchStepRaw, parseObservationAction, parseOptionalDeliveryMode, type RawActionInput } from './tools-schemas.ts'
import {
  isRecoverableFocusError,
  isRecoverableStaleElementError,
  isWindowNotForeground,
  matchFreshUiElementNode,
  resolvePostActionDiagnosticHint,
  resolvePostActionDiff,
  sampleActionBaseline,
  type ObservationGuardStore,
  type ResolvedRawStep,
} from './tools-verify.ts'
import {
  ObservationError,
  READ_ONLY_ACTION_ERROR_MESSAGE,
  toAbortedObservationError,
} from './types.ts'
import type {
  BatchFailedStep,
  BatchStepReceipt,
  CoDriveEvent,
  CoordinateSpace,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationControlReceipt,
  ObservationRiskTier,
  PostActionDiff,
  ScreenInspectionResult,
  StableWindowHandle,
} from './types.ts'
import { assertSignalNotAborted, isPlainObject, sanitizeUiTreeSnapshot } from './ui-tree-utils.ts'

interface ActionCoordinates {
  readonly inputCoords?: { readonly x: number; readonly y: number }
  readonly toInputCoords?: { readonly x: number; readonly y: number }
}

/** Runtime dependencies supplied by {@link ObservationController} for control action execution. */
export interface ControlExecutionRuntime {
  /** Host Cordis context. */
  readonly ctx: Context
  /** Two-tier consent manager. */
  readonly consent: ObservationConsentManager
  /** Session-scoped `pluginState` registry. */
  readonly states: ObservationStateRegistry
  /** Resolver returning the active observation backend. */
  readonly resolveBackend: () => ObservationBackend
  /** Session capture geometry and UI tree cache store. */
  readonly captureStore: ObservationCaptureStore
  /** Session password and R2 semantic guard store. */
  readonly guardStore: ObservationGuardStore
  /** CoDrive state publisher callback. */
  readonly publishCoDrive: (event: CoDriveEvent) => void
}

function extractInputCoordinates(action: ObservationAtomicAction): ActionCoordinates {
  if (
    action.kind === 'click'
    || action.kind === 'double_click'
    || action.kind === 'triple_click'
    || action.kind === 'hover'
  ) {
    return { inputCoords: { x: action.x, y: action.y } }
  }
  if (action.kind === 'drag') {
    return {
      inputCoords: { x: action.x, y: action.y },
      toInputCoords: { x: action.toX, y: action.toY },
    }
  }
  if (action.kind === 'scroll' && action.x !== undefined && action.y !== undefined) {
    return { inputCoords: { x: action.x, y: action.y } }
  }
  return {}
}

function resolveEffectiveCoordinateSpace(action: ObservationAtomicAction): CoordinateSpace {
  if (
    (
      action.kind === 'click'
      || action.kind === 'double_click'
      || action.kind === 'triple_click'
      || action.kind === 'hover'
      || action.kind === 'drag'
      || action.kind === 'scroll'
    )
    && action.coordinateSpace !== undefined
  ) {
    return action.coordinateSpace
  }
  return 'screen'
}

function replaceActionCoordinates(
  action: ObservationAtomicAction,
  screenX: number,
  screenY: number,
  explicitScreenTag: boolean,
  toScreenX?: number,
  toScreenY?: number,
): ObservationAtomicAction {
  switch (action.kind) {
    case 'click':
    case 'double_click':
    case 'triple_click':
      return {
        kind: action.kind,
        target: action.target,
        x: screenX,
        y: screenY,
        ...(action.button === undefined ? {} : { button: action.button }),
        ...(explicitScreenTag ? { coordinateSpace: 'screen' } : {}),
      }
    case 'hover':
      return {
        kind: 'hover',
        target: action.target,
        x: screenX,
        y: screenY,
        ...(explicitScreenTag ? { coordinateSpace: 'screen' } : {}),
      }
    case 'drag':
      return {
        kind: 'drag',
        target: action.target,
        x: screenX,
        y: screenY,
        toX: toScreenX ?? action.toX,
        toY: toScreenY ?? action.toY,
        button: action.button,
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
    case 'set_value':
    case 'wait':
      return action
  }
}

function resolveSingleStepWithElementIndex(
  runtime: ControlExecutionRuntime,
  sessionId: SessionId,
  raw: RawActionInput,
  expectedTargetLabel?: string,
): ResolvedRawStep {
  const { captureStore, guardStore } = runtime
  const explicitElementToken = raw.element_token ?? raw.elementToken
  const explicitSnapshotId = raw.snapshot_id ?? raw.snapshotId
  const explicitFromZoom = raw.from_zoom ?? raw.fromZoom
  const explicitZoomId = (raw.zoom_id ?? raw.zoomId)?.trim()
  const explicitDeliveryMode = parseOptionalDeliveryMode(raw.delivery_mode ?? raw.deliveryMode)
  const rawElId = raw.element_id ?? raw.elementId
  if (rawElId === undefined) {
    const effTarget = expectedTargetLabel ?? ((raw.target ?? '').trim() || 'screen')
    guardStore.assertCachedPasswordGuard({
      captureStore,
      sessionId,
      raw,
      targetKey: normalizeObservationTarget(effTarget).key,
      targetLabel: effTarget,
    })
    return {
      raw,
      ...(explicitElementToken === undefined ? {} : { elementToken: explicitElementToken }),
      ...(explicitSnapshotId === undefined ? {} : { snapshotId: explicitSnapshotId }),
      ...(explicitFromZoom === true ? { fromZoom: true } : {}),
      ...(explicitZoomId !== undefined && explicitZoomId.length > 0 ? { zoomId: explicitZoomId } : {}),
      ...(explicitDeliveryMode === undefined ? {} : { deliveryMode: explicitDeliveryMode }),
    }
  }
  if (typeof rawElId !== 'string' || rawElId.trim().length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: element_id 必须是非空字符串（如 "e1"）')
  }
  const elementId = rawElId.trim()
  const cached = captureStore.getUiTree(sessionId)
  if (cached === undefined) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: 当前会话没有可用的 uiTree 元素缓存（element_id="${elementId}" 已过期、已清空或未采集），请先调用 avenlo_observe_screen(include_ui_tree=true)`,
    )
  }
  const explicitTarget = raw.target?.trim()
  const checkTarget = explicitTarget !== undefined && explicitTarget.length > 0
    ? explicitTarget
    : expectedTargetLabel
  if (checkTarget !== undefined && normalizeObservationTarget(checkTarget).key !== cached.targetKey) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: element_id "${elementId}" 属于窗口「${cached.targetLabel}」，与当前目标「${checkTarget}」不一致，请先对目标重新调用 avenlo_observe_screen(include_ui_tree=true)`,
    )
  }
  const node = cached.elementsById.get(elementId)
  if (node === undefined) {
    throw new ObservationError(
      'INVALID_ACTION',
      `observation: 未找到或已过期的 element_id "${elementId}"，请先调用 avenlo_observe_screen(include_ui_tree=true) 刷新元素索引`,
    )
  }
  const rawCoordSpace = raw.coordinate_space ?? raw.coordinateSpace
  if (rawCoordSpace === 'image') {
    throw new ObservationError(
      'INVALID_ACTION',
      'observation: 使用 element_id 时直接解析为物理屏幕坐标，不能同时指定 coordinate_space="image"',
    )
  }
  const effectiveTarget = explicitTarget !== undefined && explicitTarget.length > 0
    ? explicitTarget
    : cached.targetLabel
  const effectiveTargetKey = normalizeObservationTarget(effectiveTarget).key
  guardStore.assertCachedPasswordGuard({
    captureStore,
    sessionId,
    raw,
    targetKey: effectiveTargetKey,
    resolvedElementNode: node,
    targetLabel: effectiveTarget,
  })
  const elementToken = explicitElementToken ?? node.elementToken
  const snapshotId = explicitSnapshotId ?? node.snapshotId ?? cached.snapshotId

  switch (raw.action) {
    case 'click':
    case 'double_click':
    case 'triple_click':
    case 'hover':
    case 'mouse_move':
    case 'scroll':
    case 'drag':
      return {
        resolvedElementId: node.id,
        ...(elementToken === undefined ? {} : { elementToken }),
        ...(snapshotId === undefined ? {} : { snapshotId }),
        ...(explicitFromZoom === true ? { fromZoom: true } : {}),
        ...(explicitZoomId !== undefined && explicitZoomId.length > 0 ? { zoomId: explicitZoomId } : {}),
        ...(explicitDeliveryMode === undefined ? {} : { deliveryMode: explicitDeliveryMode }),
        elementNode: node,
        raw: {
          ...raw,
          target: effectiveTarget,
          x: node.center?.x ?? (node.bounds.x + Math.floor(node.bounds.w / 2)),
          y: node.center?.y ?? (node.bounds.y + Math.floor(node.bounds.h / 2)),
          coordinate_space: 'screen',
        },
      }
    case 'set_value':
    case 'invoke_element': {
      const resolvedAutoId = raw.automationId ?? raw.automation_id ?? node.automationId
      const resolvedName = raw.name ?? (node.name.length > 0 ? node.name : undefined)
      const resolvedControlType = raw.controlType ?? raw.control_type ?? (node.role.length > 0 ? node.role : undefined)
      const mergedRaw: RawActionInput = {
        ...raw,
        target: effectiveTarget,
        ...(resolvedAutoId === undefined ? {} : { automationId: resolvedAutoId }),
        ...(resolvedName === undefined ? {} : { name: resolvedName }),
        ...(resolvedControlType === undefined ? {} : { controlType: resolvedControlType }),
      }
      guardStore.assertCachedPasswordGuard({
        captureStore,
        sessionId,
        raw: mergedRaw,
        targetKey: effectiveTargetKey,
        resolvedElementNode: node,
        targetLabel: effectiveTarget,
      })
      return {
        resolvedElementId: node.id,
        ...(elementToken === undefined ? {} : { elementToken }),
        ...(snapshotId === undefined ? {} : { snapshotId }),
        ...(explicitFromZoom === true ? { fromZoom: true } : {}),
        ...(explicitZoomId !== undefined && explicitZoomId.length > 0 ? { zoomId: explicitZoomId } : {}),
        ...(explicitDeliveryMode === undefined ? {} : { deliveryMode: explicitDeliveryMode }),
        elementNode: node,
        raw: mergedRaw,
      }
    }
    default:
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: 动作 "${raw.action}" 不支持 element_id 定位，请改用 click / double_click / triple_click / hover / invoke_element / set_value`,
      )
  }
}

function inferRawTargetLabel(captureStore: ObservationCaptureStore, sessionId: SessionId, raw: RawActionInput): string {
  const explicit = raw.target?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    return explicit
  }
  const cached = captureStore.getUiTree(sessionId)
  if (cached === undefined) {
    return 'screen'
  }
  if ((raw.element_id ?? raw.elementId) !== undefined) {
    return cached.targetLabel
  }
  if (raw.action === 'batch' && Array.isArray(raw.steps)) {
    for (const step of raw.steps) {
      if (isPlainObject(step) && (step.element_id !== undefined || step.elementId !== undefined)) {
        return cached.targetLabel
      }
    }
  }
  return 'screen'
}

function resolveBatchOrSingleRaw(
  runtime: ControlExecutionRuntime,
  sessionId: SessionId,
  raw: RawActionInput,
  targetLabel: string,
): {
  readonly resolvedRaw: RawActionInput
  readonly resolvedElementId?: string
  readonly stepElementIds: readonly (string | undefined)[]
  readonly stepMeta: readonly ResolvedRawStep[]
} {
  if (raw.action !== 'batch') {
    const hasExplicitTargetOrElement = Boolean(raw.target?.trim()) || (raw.element_id ?? raw.elementId) !== undefined
    const resolved = resolveSingleStepWithElementIndex(
      runtime,
      sessionId,
      raw,
      hasExplicitTargetOrElement ? targetLabel : undefined,
    )
    return {
      resolvedRaw: resolved.raw,
      ...(resolved.resolvedElementId === undefined ? {} : { resolvedElementId: resolved.resolvedElementId }),
      stepElementIds: [resolved.resolvedElementId],
      stepMeta: [resolved],
    }
  }
  const rawSteps: readonly unknown[] | undefined = Array.isArray(raw.steps) ? raw.steps : undefined
  if (rawSteps === undefined || rawSteps.length < 1 || rawSteps.length > 6) {
    throw new ObservationError(
      'INVALID_ACTION',
      'observation: batch 动作必须提供 1 到 6 个原子步骤的 steps 数组',
    )
  }
  const resolvedSteps: RawActionInput[] = []
  const stepElementIds: Array<string | undefined> = []
  const stepMeta: ResolvedRawStep[] = []
  for (let idx = 0; idx < rawSteps.length; idx += 1) {
    const stepRaw = extractBatchStepRaw(rawSteps[idx], idx)
    if (stepRaw.action === 'batch') {
      throw new ObservationError('INVALID_ACTION', 'observation: batch 动作禁止嵌套 batch')
    }
    const resolvedStep = resolveSingleStepWithElementIndex(runtime, sessionId, stepRaw, targetLabel)
    resolvedSteps.push(resolvedStep.raw)
    stepElementIds.push(resolvedStep.resolvedElementId)
    stepMeta.push(resolvedStep)
  }
  return {
    resolvedRaw: {
      ...raw,
      target: targetLabel,
      steps: resolvedSteps,
    },
    stepElementIds,
    stepMeta,
  }
}

function resolveStepForDispatch(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetLabel: string,
  step: ObservationAtomicAction,
  fromZoom = false,
  zoomId?: string,
): {
  readonly dispatched: ObservationAtomicAction
  readonly coordinateSpace: CoordinateSpace
  readonly remappedFromZoom: boolean
  readonly inputCoords?: { readonly x: number; readonly y: number }
  readonly screenCoords?: { readonly x: number; readonly y: number }
  readonly toInputCoords?: { readonly x: number; readonly y: number }
  readonly toScreenCoords?: { readonly x: number; readonly y: number }
} {
  const coordinateSpace = resolveEffectiveCoordinateSpace(step)
  const { inputCoords, toInputCoords } = extractInputCoordinates(step)
  if (inputCoords === undefined) {
    return { dispatched: step, coordinateSpace, remappedFromZoom: false }
  }
  const normalizedZoomId = zoomId?.trim()
  const hasZoom = fromZoom || (normalizedZoomId !== undefined && normalizedZoomId.length > 0)
  if (coordinateSpace === 'image' || hasZoom) {
    const targetKey = normalizeObservationTarget(targetLabel).key
    const zoomGeomById = normalizedZoomId !== undefined && normalizedZoomId.length > 0
      ? captureStore.getZoomGeometryById(sessionId, normalizedZoomId)
      : undefined
    const geometry = hasZoom
      ? (zoomGeomById ?? captureStore.getZoomGeometry(sessionId, targetKey) ?? captureStore.getGeometry(sessionId, targetKey))
      : captureStore.getGeometry(sessionId, targetKey)
    if (geometry === undefined) {
      if (coordinateSpace === 'image') {
        throw new ObservationError(
          'INVALID_ACTION',
          'observation: 使用 image 坐标系前必须先对同一目标采集有效截图（当前目标缺少截图几何缓存）',
        )
      }
    } else {
      const screenCoords = mapImageCoordsToScreen(inputCoords.x, inputCoords.y, geometry)
      const toScreenCoords = toInputCoords === undefined
        ? undefined
        : mapImageCoordsToScreen(toInputCoords.x, toInputCoords.y, geometry)
      const dispatched = replaceActionCoordinates(
        step,
        screenCoords.x,
        screenCoords.y,
        true,
        toScreenCoords?.x,
        toScreenCoords?.y,
      )
      return {
        dispatched,
        coordinateSpace: coordinateSpace === 'image' ? 'image' : 'screen',
        remappedFromZoom: hasZoom,
        inputCoords,
        screenCoords,
        ...(toInputCoords === undefined ? {} : { toInputCoords }),
        ...(toScreenCoords === undefined ? {} : { toScreenCoords }),
      }
    }
  }
  const screenCoords = { x: Math.round(inputCoords.x), y: Math.round(inputCoords.y) }
  const toScreenCoords = toInputCoords === undefined
    ? undefined
    : { x: Math.round(toInputCoords.x), y: Math.round(toInputCoords.y) }
  return {
    dispatched: step,
    coordinateSpace,
    remappedFromZoom: false,
    inputCoords,
    screenCoords,
    ...(toInputCoords === undefined ? {} : { toInputCoords }),
    ...(toScreenCoords === undefined ? {} : { toScreenCoords }),
  }
}

async function dispatchAtomicStep(
  backend: ObservationBackend,
  dispatched: ObservationAtomicAction,
  signal: AbortSignal,
  meta?: {
    readonly deliveryMode?: 'background' | 'foreground'
    readonly elementToken?: string
    readonly snapshotId?: string
    readonly fromZoom?: boolean
    readonly multiMonitorConsented?: boolean
    readonly targetWindowHandle?: StableWindowHandle
  },
): Promise<Readonly<Record<string, ObservationActionScalar>>> {
  const invokeBackend = (): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
    if (backend.performAction === undefined) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    if (isExtendedBackend(backend) && backend.performExtendedAction !== undefined) {
      return backend.performExtendedAction(dispatched, meta ?? {}, signal)
    }
    return backend.performAction(dispatched, signal)
  }

  if (dispatched.kind === 'wait') {
    const startedAt = Date.now()
    const receipt = await runWithAbortSignal(signal, invokeBackend)
    const remaining = dispatched.durationMs - (Date.now() - startedAt)
    if (remaining > 0) {
      await waitWithAbortSignal(remaining, signal)
    }
    return {
      ...receipt,
      performed: receipt.performed ?? 'wait',
    }
  }
  return runWithAbortSignal(signal, invokeBackend)
}

function resolveWindowHandleForTarget(
  runtime: ControlExecutionRuntime,
  sessionId: SessionId,
  targetLabel: string,
  preferredHandle?: StableWindowHandle,
): { readonly pid: number; readonly windowId: string } | undefined {
  if (preferredHandle !== undefined && preferredHandle.pid > 0 && preferredHandle.windowId.length > 0) {
    return { pid: preferredHandle.pid, windowId: preferredHandle.windowId }
  }
  const meta = runtime.guardStore.resolveWindowMetaForTarget({
    captureStore: runtime.captureStore,
    states: runtime.states,
    sessionId,
    targetLabel,
    cached: runtime.captureStore.getUiTree(sessionId),
  })
  if (meta.pid !== undefined && meta.pid > 0 && meta.windowId !== undefined && meta.windowId.length > 0) {
    return { pid: meta.pid, windowId: meta.windowId }
  }
  return undefined
}

async function tryResolveFreshUiaDispatch(
  runtime: ControlExecutionRuntime,
  options: {
    readonly sessionId: SessionId
    readonly backend: ObservationBackend
    readonly targetLabel: string
    readonly action: ObservationAtomicAction
    readonly currentMeta: ResolvedRawStep | undefined
    readonly resolvedElementId: string | undefined
    readonly expectedGeneration: number
    readonly expectedControlGen: number
    readonly signal: AbortSignal
    readonly currentHandle: StableWindowHandle | undefined
    readonly requireChangedNode: boolean
  },
): Promise<{
  readonly action: ObservationAtomicAction
  readonly meta: ResolvedRawStep
  readonly screenCoords?: { readonly x: number; readonly y: number }
  readonly handle?: StableWindowHandle
} | undefined> {
  const { sessionId, backend, targetLabel, action, currentMeta, resolvedElementId, signal, currentHandle } = options
  let inspection: ScreenInspectionResult
  try {
    inspection = await runWithAbortSignal(signal, () =>
      backend.inspectScreen(
        {
          target: targetLabel,
          includeScreenshot: false,
          includeUiTree: true,
        },
        signal,
      ),
    )
  } catch {
    assertSignalNotAborted(signal)
    return undefined
  }
  assertSignalNotAborted(signal)
  if (
    runtime.states.generation(sessionId) !== options.expectedGeneration
    || runtime.consent.controlGeneration(sessionId) !== options.expectedControlGen
  ) {
    throw new ObservationError('CONTROL_DENIED', 'observation: 控制授权在本地自愈期间被撤销，已拦截重放操作')
  }
  const freshTree = inspection.uiTree !== undefined
    ? sanitizeUiTreeSnapshot(inspection.uiTree)
    : undefined
  if (freshTree === undefined || freshTree.elements.length === 0) {
    return undefined
  }
  if (
    currentHandle !== undefined
    && freshTree.windowId !== undefined
    && (freshTree.windowId !== currentHandle.windowId || freshTree.pid !== currentHandle.pid)
  ) {
    return undefined
  }

  const targetAutomationId = currentMeta?.elementNode?.automationId ?? ('automationId' in action ? action.automationId : undefined)
  const targetName = currentMeta?.elementNode?.name ?? ('name' in action ? action.name : undefined)
  const targetRole = currentMeta?.elementNode?.role ?? ('controlType' in action ? action.controlType : undefined)
  const matchedNode = matchFreshUiElementNode(freshTree.elements, {
    ...(resolvedElementId === undefined ? {} : { elementId: resolvedElementId }),
    ...(targetAutomationId === undefined ? {} : { automationId: targetAutomationId }),
    ...(targetName === undefined ? {} : { name: targetName }),
    ...(targetRole === undefined ? {} : { role: targetRole }),
  })
  if (matchedNode === undefined) {
    return undefined
  }

  if (matchedNode.isPassword === true) {
    throw new ObservationError(
      'CONTROL_DENIED',
      `observation: 重解析 UIA 控件为密码输入框（isPassword=true），禁止执行 ${action.kind} 操作`,
    )
  }
  const reRisk = classifyObservationRisk({
    tier: 'control',
    rawTarget: targetLabel,
    actionKind: action.kind,
    ...(matchedNode.name.length > 0 ? { elementName: matchedNode.name } : {}),
    ...(matchedNode.automationId === undefined ? {} : { automationId: matchedNode.automationId }),
    ...(freshTree.windowTitle.length > 0 ? { windowTitle: freshTree.windowTitle } : {}),
    ...(freshTree.processName.length > 0 ? { processName: freshTree.processName } : {}),
  })
  if (reRisk.rule.tier === 'R2') {
    throw new ObservationError(
      'CONTROL_DENIED',
      `observation: 重解析 UIA 控件「${matchedNode.name || matchedNode.id}」命中 R2 高风险操作边界，已中止自动重试并要求显式确认`,
    )
  }

  const prevNode = currentMeta?.elementNode
  const freshToken = matchedNode.elementToken
  const freshSnapshotId = matchedNode.snapshotId ?? freshTree.snapshotId
  const freshCenter = matchedNode.center ?? {
    x: matchedNode.bounds.x + Math.floor(matchedNode.bounds.w / 2),
    y: matchedNode.bounds.y + Math.floor(matchedNode.bounds.h / 2),
  }
  if (options.requireChangedNode) {
    const tokenSame = freshToken === currentMeta?.elementToken
    const snapSame = freshSnapshotId === currentMeta?.snapshotId
    const coordsSame = prevNode !== undefined
      && (prevNode.center?.x ?? (prevNode.bounds.x + Math.floor(prevNode.bounds.w / 2))) === freshCenter.x
      && (prevNode.center?.y ?? (prevNode.bounds.y + Math.floor(prevNode.bounds.h / 2))) === freshCenter.y
    if (tokenSame && snapSame && coordsSame) {
      return undefined
    }
  }

  const targetNorm = normalizeObservationTarget(targetLabel)
  const storedEntry = runtime.captureStore.setSessionUiTree(
    sessionId,
    targetNorm.key,
    targetLabel,
    freshTree,
    inspection.activeWindow,
  )
  if (storedEntry !== undefined) {
    runtime.guardStore.recordSessionPasswordGuards(sessionId, storedEntry)
  }
  const updatedHandle = runtime.captureStore.getUiTree(sessionId)?.windowHandle ?? currentHandle

  const nextMeta: ResolvedRawStep = {
    ...(currentMeta ?? { raw: { action: action.kind, target: targetLabel } }),
    resolvedElementId: matchedNode.id,
    ...(freshToken === undefined ? {} : { elementToken: freshToken }),
    ...(freshSnapshotId === undefined ? {} : { snapshotId: freshSnapshotId }),
    elementNode: matchedNode,
  }

  let nextAction: ObservationAtomicAction = action
  let nextScreenCoords: { readonly x: number; readonly y: number } | undefined
  switch (action.kind) {
    case 'click':
    case 'double_click':
    case 'triple_click':
    case 'hover':
      nextAction = { ...action, x: freshCenter.x, y: freshCenter.y, coordinateSpace: 'screen' }
      nextScreenCoords = freshCenter
      break
    case 'invoke_element':
    case 'set_value':
      nextAction = {
        ...action,
        ...(matchedNode.automationId === undefined ? {} : { automationId: matchedNode.automationId }),
        ...(matchedNode.name.length > 0 ? { name: matchedNode.name } : {}),
        ...(matchedNode.role.length > 0 ? { controlType: matchedNode.role } : {}),
      }
      break
    default:
      break
  }

  return {
    action: nextAction,
    meta: nextMeta,
    ...(nextScreenCoords === undefined ? {} : { screenCoords: nextScreenCoords }),
    ...(updatedHandle === undefined ? {} : { handle: updatedHandle }),
  }
}

async function executeBatchControlAction(
  runtime: ControlExecutionRuntime,
  options: {
    readonly sessionId: SessionId
    readonly backend: ObservationBackend
    readonly targetLabel: string
    readonly steps: readonly ObservationAtomicAction[]
    readonly postResolved: ReturnType<typeof resolveBatchOrSingleRaw>
    readonly preResolvedFirstBounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | undefined
    readonly preFromZoom: boolean
    readonly preZoomId: string | undefined
    readonly topDeliveryMode: 'background' | 'foreground'
    readonly multiMonitorConsented: boolean
    readonly isScreenScope: boolean
    readonly riskTier: ObservationRiskTier
    readonly cachedHandle: StableWindowHandle | undefined
    readonly expectedGeneration: number
    readonly expectedControlGen: number
    readonly combinedSignal: AbortSignal
  },
): Promise<ObservationControlReceipt> {
  const {
    sessionId,
    backend,
    targetLabel,
    steps,
    postResolved,
    preResolvedFirstBounds,
    preFromZoom,
    preZoomId,
    topDeliveryMode,
    multiMonitorConsented,
    isScreenScope,
    riskTier,
    cachedHandle,
    expectedGeneration,
    expectedControlGen,
    combinedSignal,
  } = options

  const preparedSteps = steps.map((step, idx) => {
    const meta = postResolved.stepMeta[idx]
    const stepZoom = meta?.fromZoom === true || preFromZoom
    const stepZoomId = meta?.zoomId ?? preZoomId
    return {
      step,
      elementId: postResolved.stepElementIds[idx],
      meta,
      resolved: resolveStepForDispatch(runtime.captureStore, sessionId, targetLabel, step, stepZoom, stepZoomId),
    }
  })

  const releaseLease = runtime.consent.beginActiveLease(sessionId, 'control', targetLabel)
  runtime.publishCoDrive({
    active: true,
    sessionId,
    phase: topDeliveryMode === 'foreground' ? 'spotlight' : 'background',
    ...(preResolvedFirstBounds === undefined ? {} : { targetRect: preResolvedFirstBounds }),
    label: targetLabel,
  })
  try {
    assertSignalNotAborted(combinedSignal)
    if (
      runtime.states.generation(sessionId) !== expectedGeneration
      || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
    ) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 控制授权在执行前已被撤销，已拦截批量键鼠操作',
      )
    }
    const baseline = await sampleActionBaseline(backend, targetLabel, combinedSignal)
    assertSignalNotAborted(combinedSignal)

    const completedSteps: BatchStepReceipt[] = []
    let failedStep: BatchFailedStep | undefined
    let batchEscalation: { readonly target: string; readonly reason: string } | undefined
    const canUseSingleHopBatch =
      isExtendedBackend(backend)
      && backend.performBatchAction !== undefined
      && preparedSteps.every(
        item => (item.meta?.deliveryMode ?? topDeliveryMode) === topDeliveryMode,
      )

    if (canUseSingleHopBatch && backend.performBatchAction !== undefined) {
      const stepDispatchOptions = preparedSteps.map((item) => {
        const forwardStepFromZoom = !item.resolved.remappedFromZoom && (item.meta?.fromZoom === true || preFromZoom)
        return {
          ...(item.meta?.elementToken === undefined ? {} : { elementToken: item.meta.elementToken }),
          ...(item.meta?.snapshotId === undefined ? {} : { snapshotId: item.meta.snapshotId }),
          ...(forwardStepFromZoom ? { fromZoom: true } : {}),
        }
      })
      const hasStepMeta = stepDispatchOptions.some(
        opt => opt.elementToken !== undefined || opt.snapshotId !== undefined || opt.fromZoom === true,
      )
      const batchDispatchOpts = {
        deliveryMode: topDeliveryMode,
        ...(multiMonitorConsented ? { multiMonitorConsented: true } : {}),
        ...(cachedHandle === undefined ? {} : { targetWindowHandle: cachedHandle }),
        ...(hasStepMeta ? { stepDispatchOptions } : {}),
      }
      let batchRes = await backend.performBatchAction(
        preparedSteps.map(p => p.resolved.dispatched),
        batchDispatchOpts,
        combinedSignal,
      )
      if (
        !batchRes.batchSucceeded
        && batchRes.completedCount === 0
        && topDeliveryMode === 'foreground'
        && riskTier !== 'R2'
        && !isScreenScope
        && backend.bringToFront !== undefined
        && batchRes.failedStep !== undefined
        && /foreground|focus|not\s*active|occluded|unfocused|前台|聚焦|焦点/iu.test(batchRes.failedStep.error)
      ) {
        const winHandle = resolveWindowHandleForTarget(runtime, sessionId, targetLabel, cachedHandle)
        if (winHandle !== undefined) {
          const brought = await backend.bringToFront(winHandle, combinedSignal)
          if (brought) {
            assertSignalNotAborted(combinedSignal)
            batchRes = await backend.performBatchAction(
              preparedSteps.map(p => p.resolved.dispatched),
              batchDispatchOpts,
              combinedSignal,
            )
          }
        }
      }
      for (let i = 0; i < batchRes.completedSteps.length; i += 1) {
        const rawStepReceipt = batchRes.completedSteps[i]
        const item = preparedSteps[i]
        if (item === undefined) break
        const rawPerf = rawStepReceipt?.performed
        const performed = typeof rawPerf === 'string' || typeof rawPerf === 'number' || typeof rawPerf === 'boolean'
          ? rawPerf
          : item.step.kind
        completedSteps.push({
          stepIndex: i,
          action: item.step.kind,
          performed,
          coordinateSpace: item.resolved.coordinateSpace,
          ...(item.resolved.inputCoords === undefined ? {} : { inputCoords: item.resolved.inputCoords }),
          ...(item.resolved.screenCoords === undefined ? {} : { screenCoords: item.resolved.screenCoords }),
          ...(item.elementId === undefined ? {} : { resolvedElementId: item.elementId }),
        })
      }
      if (!batchRes.batchSucceeded && batchRes.failedStep !== undefined) {
        failedStep = batchRes.failedStep
        if (
          batchRes.failedStep.code === 'CONTROL_DENIED'
          && /升级为前台输入|ActionEscalation|route_unavailable/iu.test(batchRes.failedStep.error)
        ) {
          const reasonMatch = /\(([^)]+)\)\s*$/u.exec(batchRes.failedStep.error)
          batchEscalation = {
            target: 'foreground',
            reason: reasonMatch?.[1]?.trim() || 'route_unavailable',
          }
        }
      }
    } else {
      for (let idx = 0; idx < preparedSteps.length; idx += 1) {
        assertSignalNotAborted(combinedSignal)
        if (
          runtime.states.generation(sessionId) !== expectedGeneration
          || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
        ) {
          throw new ObservationError(
            'CONTROL_DENIED',
            `observation: 控制授权已在批量执行第 ${String(idx + 1)} 步前被撤销，已停止后续步骤`,
          )
        }
        const item = preparedSteps[idx]
        if (item === undefined) continue
        try {
          const stepDeliveryMode = item.meta?.deliveryMode ?? topDeliveryMode
          const forwardStepFromZoom = !item.resolved.remappedFromZoom && (item.meta?.fromZoom === true || preFromZoom)
          const stepBackendReceipt = await dispatchAtomicStep(
            backend,
            item.resolved.dispatched,
            combinedSignal,
            {
              deliveryMode: stepDeliveryMode,
              ...(item.meta?.elementToken === undefined ? {} : { elementToken: item.meta.elementToken }),
              ...(item.meta?.snapshotId === undefined ? {} : { snapshotId: item.meta.snapshotId }),
              ...(forwardStepFromZoom ? { fromZoom: true } : {}),
              ...(multiMonitorConsented ? { multiMonitorConsented: true } : {}),
              ...(cachedHandle === undefined ? {} : { targetWindowHandle: cachedHandle }),
            },
          )
          if (stepBackendReceipt.escalated === true) {
            const escalationTarget = typeof stepBackendReceipt.escalationTarget === 'string'
              ? stepBackendReceipt.escalationTarget
              : 'foreground'
            const escalationReason = typeof stepBackendReceipt.escalationReason === 'string'
              ? stepBackendReceipt.escalationReason
              : 'delivery_failed'
            batchEscalation = { target: escalationTarget, reason: escalationReason }
            failedStep = {
              stepIndex: idx,
              action: item.step.kind,
              code: 'CONTROL_DENIED',
              error: `observation: 后台控制未送达，需要升级为前台输入 (${escalationReason})`,
            }
            break
          }
          completedSteps.push({
            stepIndex: idx,
            action: item.step.kind,
            performed: stepBackendReceipt.performed ?? item.step.kind,
            coordinateSpace: item.resolved.coordinateSpace,
            ...(item.resolved.inputCoords === undefined ? {} : { inputCoords: item.resolved.inputCoords }),
            ...(item.resolved.screenCoords === undefined ? {} : { screenCoords: item.resolved.screenCoords }),
            ...(item.elementId === undefined ? {} : { resolvedElementId: item.elementId }),
          })
        } catch (error: unknown) {
          if (combinedSignal.aborted) {
            throw toAbortedObservationError(combinedSignal.reason)
          }
          if (
            runtime.states.generation(sessionId) !== expectedGeneration
            || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
          ) {
            throw new ObservationError(
              'CONTROL_DENIED',
              'observation: 控制授权已在批量执行期间被撤销，已中止后续步骤',
              { cause: error },
            )
          }
          const obsErr = error instanceof ObservationError
            ? error
            : new ObservationError('BACKEND_FAILED', error instanceof Error ? error.message : String(error), { cause: error })
          failedStep = {
            stepIndex: idx,
            action: item.step.kind,
            code: obsErr.code,
            error: obsErr.message,
          }
          break
        }
      }
    }

    const postActionDiff = await resolvePostActionDiff(backend, targetLabel, baseline, combinedSignal)
    const allWait = steps.every(step => step.kind === 'wait')
    const diagnosticHint = batchEscalation !== undefined
      ? `后台投递未生效并已返回结构化 ActionEscalation（target=${batchEscalation.target}, reason=${batchEscalation.reason}），未擅自抢占前台焦点；如需前台键鼠执行请显式传入 delivery_mode="foreground"。`
      : (allWait
        ? undefined
        : resolvePostActionDiagnosticHint({
          actionKind: 'batch',
          targetLabel,
          coordinateSpace: 'screen',
          hasCoordinates: false,
          usedElementId: false,
          postActionDiff,
          ...(failedStep === undefined ? {} : { failedStep }),
        }))
    return {
      performed: 'batch',
      coordinateSpace: 'screen',
      deliveryMode: topDeliveryMode,
      riskTier,
      batchSucceeded: failedStep === undefined,
      totalSteps: steps.length,
      completedCount: completedSteps.length,
      completedSteps,
      ...(failedStep === undefined ? {} : { failedStep }),
      ...(batchEscalation === undefined ? {} : { escalated: true, escalation: batchEscalation }),
      postActionDiff,
      ...(diagnosticHint === undefined ? {} : { diagnosticHint }),
    }
  } finally {
    runtime.publishCoDrive({ active: false, sessionId, phase: 'paused' })
    releaseLease()
  }
}

async function executeSingleControlAction(
  runtime: ControlExecutionRuntime,
  options: {
    readonly sessionId: SessionId
    readonly backend: ObservationBackend
    readonly targetLabel: string
    readonly validated: ObservationAtomicAction
    readonly postResolved: ReturnType<typeof resolveBatchOrSingleRaw>
    readonly preFromZoom: boolean
    readonly preZoomId: string | undefined
    readonly topDeliveryMode: 'background' | 'foreground'
    readonly multiMonitorConsented: boolean
    readonly isScreenScope: boolean
    readonly riskTier: ObservationRiskTier
    readonly cachedHandle: StableWindowHandle | undefined
    readonly expectedGeneration: number
    readonly expectedControlGen: number
    readonly combinedSignal: AbortSignal
  },
): Promise<ObservationControlReceipt> {
  const {
    sessionId,
    backend,
    targetLabel,
    validated,
    postResolved,
    preFromZoom,
    preZoomId,
    topDeliveryMode,
    multiMonitorConsented,
    isScreenScope,
    riskTier,
    cachedHandle,
    expectedGeneration,
    expectedControlGen,
    combinedSignal,
  } = options

  const singleMeta = postResolved.stepMeta[0]
  const singleFromZoom = singleMeta?.fromZoom === true || preFromZoom
  const singleZoomId = singleMeta?.zoomId ?? preZoomId
  const singleDeliveryMode = singleMeta?.deliveryMode ?? topDeliveryMode
  const stepResolved = resolveStepForDispatch(runtime.captureStore, sessionId, targetLabel, validated, singleFromZoom, singleZoomId)
  const forwardSingleFromZoom = !stepResolved.remappedFromZoom && singleFromZoom
  const releaseLease = runtime.consent.beginActiveLease(sessionId, 'control', targetLabel)
  runtime.publishCoDrive({
    active: true,
    sessionId,
    phase: singleDeliveryMode === 'foreground' ? 'spotlight' : 'background',
    ...(singleMeta?.elementNode?.bounds === undefined ? {} : { targetRect: singleMeta.elementNode.bounds }),
    label: targetLabel,
  })
  try {
    assertSignalNotAborted(combinedSignal)
    if (
      runtime.states.generation(sessionId) !== expectedGeneration
      || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
    ) {
      throw new ObservationError(
        'CONTROL_DENIED',
        'observation: 控制授权在执行前已被撤销，已拦截键鼠操作',
      )
    }
    let currentAction = stepResolved.dispatched
    let currentMeta = singleMeta
    let currentScreenCoords = stepResolved.screenCoords
    const currentToScreenCoords = stepResolved.toScreenCoords
    let currentHandle = cachedHandle
    let selfHealed: 'bring_to_front' | 'uia_re_resolve' | undefined
    const canSelfHeal = validated.kind !== 'wait' && riskTier !== 'R2' && !isScreenScope
    const isUiaTargetedStep =
      postResolved.resolvedElementId !== undefined
      || singleMeta?.elementToken !== undefined
      || singleMeta?.snapshotId !== undefined
      || validated.kind === 'invoke_element'
      || validated.kind === 'set_value'

    const executeSingleAttempt = async (
      attemptAction: ObservationAtomicAction,
      attemptMeta: ResolvedRawStep | undefined,
      attemptHandle: StableWindowHandle | undefined,
      useZoomForward: boolean,
    ): Promise<{
      readonly receipt: Readonly<Record<string, ObservationActionScalar>>
      readonly diff: PostActionDiff
    }> => {
      assertSignalNotAborted(combinedSignal)
      if (
        runtime.states.generation(sessionId) !== expectedGeneration
        || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
      ) {
        throw new ObservationError(
          'CONTROL_DENIED',
          'observation: 控制授权在执行前已被撤销，已拦截键鼠操作',
        )
      }
      const baseline = await sampleActionBaseline(backend, targetLabel, combinedSignal)
      assertSignalNotAborted(combinedSignal)
      const receipt = await dispatchAtomicStep(
        backend,
        attemptAction,
        combinedSignal,
        {
          deliveryMode: singleDeliveryMode,
          ...(attemptMeta?.elementToken === undefined ? {} : { elementToken: attemptMeta.elementToken }),
          ...(attemptMeta?.snapshotId === undefined ? {} : { snapshotId: attemptMeta.snapshotId }),
          ...(useZoomForward ? { fromZoom: true } : {}),
          ...(multiMonitorConsented ? { multiMonitorConsented: true } : {}),
          ...(attemptHandle === undefined ? {} : { targetWindowHandle: attemptHandle }),
        },
      )
      const diff = await resolvePostActionDiff(backend, targetLabel, baseline, combinedSignal)
      return { receipt, diff }
    }

    let backendReceipt: Readonly<Record<string, ObservationActionScalar>>
    let postActionDiff: PostActionDiff
    try {
      const firstOutcome = await executeSingleAttempt(currentAction, currentMeta, currentHandle, forwardSingleFromZoom)
      backendReceipt = firstOutcome.receipt
      postActionDiff = firstOutcome.diff
    } catch (firstErr: unknown) {
      if (combinedSignal.aborted) {
        throw toAbortedObservationError(combinedSignal.reason)
      }
      if (!canSelfHeal) {
        throw firstErr
      }
      if (
        singleDeliveryMode === 'foreground'
        && isExtendedBackend(backend)
        && backend.bringToFront !== undefined
        && isRecoverableFocusError(firstErr)
      ) {
        const winHandle = resolveWindowHandleForTarget(runtime, sessionId, targetLabel, currentHandle)
        if (winHandle !== undefined && await backend.bringToFront(winHandle, combinedSignal)) {
          selfHealed = 'bring_to_front'
          const retryOutcome = await executeSingleAttempt(currentAction, currentMeta, currentHandle, forwardSingleFromZoom)
          backendReceipt = retryOutcome.receipt
          postActionDiff = retryOutcome.diff
        } else {
          throw firstErr
        }
      } else if (isUiaTargetedStep && isRecoverableStaleElementError(firstErr)) {
        const refreshed = await tryResolveFreshUiaDispatch(runtime, {
          sessionId,
          backend,
          targetLabel,
          action: currentAction,
          currentMeta,
          resolvedElementId: postResolved.resolvedElementId,
          expectedGeneration,
          expectedControlGen,
          signal: combinedSignal,
          currentHandle,
          requireChangedNode: false,
        })
        if (refreshed !== undefined) {
          currentAction = refreshed.action
          currentMeta = refreshed.meta
          if (refreshed.screenCoords !== undefined) currentScreenCoords = refreshed.screenCoords
          if (refreshed.handle !== undefined) currentHandle = refreshed.handle
          selfHealed = 'uia_re_resolve'
          const retryOutcome = await executeSingleAttempt(currentAction, currentMeta, currentHandle, false)
          backendReceipt = retryOutcome.receipt
          postActionDiff = retryOutcome.diff
        } else {
          throw firstErr
        }
      } else {
        throw firstErr
      }
    }

    if (
      canSelfHeal
      && selfHealed === undefined
      && backendReceipt.escalated !== true
      && !postActionDiff.changed
      && postActionDiff.verificationSource !== 'none'
    ) {
      if (
        singleDeliveryMode === 'foreground'
        && isWindowNotForeground(targetLabel, postActionDiff.activeWindowAfter)
        && isExtendedBackend(backend)
        && backend.bringToFront !== undefined
      ) {
        const winHandle = resolveWindowHandleForTarget(runtime, sessionId, targetLabel, currentHandle)
        if (winHandle !== undefined && await backend.bringToFront(winHandle, combinedSignal)) {
          selfHealed = 'bring_to_front'
          const retryOutcome = await executeSingleAttempt(currentAction, currentMeta, currentHandle, forwardSingleFromZoom)
          backendReceipt = retryOutcome.receipt
          postActionDiff = retryOutcome.diff
        }
      } else if (
        isUiaTargetedStep
        && !isWindowNotForeground(targetLabel, postActionDiff.activeWindowAfter)
      ) {
        const refreshed = await tryResolveFreshUiaDispatch(runtime, {
          sessionId,
          backend,
          targetLabel,
          action: currentAction,
          currentMeta,
          resolvedElementId: postResolved.resolvedElementId,
          expectedGeneration,
          expectedControlGen,
          signal: combinedSignal,
          currentHandle,
          requireChangedNode: true,
        })
        if (refreshed !== undefined) {
          currentAction = refreshed.action
          currentMeta = refreshed.meta
          if (refreshed.screenCoords !== undefined) currentScreenCoords = refreshed.screenCoords
          if (refreshed.handle !== undefined) currentHandle = refreshed.handle
          selfHealed = 'uia_re_resolve'
          const retryOutcome = await executeSingleAttempt(currentAction, currentMeta, currentHandle, false)
          backendReceipt = retryOutcome.receipt
          postActionDiff = retryOutcome.diff
        }
      }
    }

    const escalated = backendReceipt.escalated === true
    const escalation = escalated
      ? {
        target: typeof backendReceipt.escalationTarget === 'string' ? backendReceipt.escalationTarget : 'foreground',
        reason: typeof backendReceipt.escalationReason === 'string' ? backendReceipt.escalationReason : 'delivery_failed',
      }
      : undefined
    const diagnosticHint = escalated
      ? `后台投递未生效并已返回结构化 ActionEscalation（target=${escalation?.target ?? 'foreground'}, reason=${escalation?.reason ?? 'delivery_failed'}），未擅自抢占前台焦点；如需前台键鼠执行请显式传入 delivery_mode="foreground"。`
      : resolvePostActionDiagnosticHint({
        actionKind: validated.kind,
        targetLabel,
        coordinateSpace: stepResolved.coordinateSpace,
        hasCoordinates: stepResolved.inputCoords !== undefined,
        usedElementId: postResolved.resolvedElementId !== undefined,
        postActionDiff,
      })
    return {
      ...backendReceipt,
      performed: backendReceipt.performed ?? validated.kind,
      coordinateSpace: stepResolved.coordinateSpace,
      deliveryMode: singleDeliveryMode,
      riskTier,
      ...(selfHealed === undefined ? {} : { selfHealed }),
      ...(escalation === undefined ? {} : { escalation }),
      ...(stepResolved.inputCoords === undefined ? {} : { inputCoords: stepResolved.inputCoords }),
      ...(currentScreenCoords === undefined ? {} : { screenCoords: currentScreenCoords }),
      ...(stepResolved.toInputCoords === undefined ? {} : { toInputCoords: stepResolved.toInputCoords }),
      ...(currentToScreenCoords === undefined ? {} : { toScreenCoords: currentToScreenCoords }),
      ...(postResolved.resolvedElementId === undefined ? {} : { resolvedElementId: postResolved.resolvedElementId }),
      postActionDiff,
      ...(diagnosticHint === undefined ? {} : { diagnosticHint }),
    }
  } finally {
    runtime.publishCoDrive({ active: false, sessionId, phase: 'paused' })
    releaseLease()
  }
}

/**
 * Validate parameters and cached geometry prior to requesting Tier 2 `control` consent,
 * guard against mid-confirmation revocation, and dispatch atomic or batch desktop input actions.
 * @param runtime - Host runtime dependencies supplied by {@link ObservationController}.
 * @param agent - Live root Agent owning the session.
 * @param raw - Raw tool parameters describing the requested input action.
 * @param signal - Caller cancellation signal.
 * @returns Backend execution receipt with coordinate mapping and post-action verification details.
 */
export async function executeControlActionFlow(
  runtime: ControlExecutionRuntime,
  agent: Agent,
  raw: RawActionInput,
  signal: AbortSignal,
): Promise<ObservationControlReceipt> {
  assertLiveRootAgent(runtime.ctx, agent)
  if (runtime.resolveBackend().performAction === undefined) {
    throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
  }
  const sessionId = agent.session.id
  const inferredTarget = inferRawTargetLabel(runtime.captureStore, sessionId, raw)
  // Validate parameters, element_id cache, and cached image geometry BEFORE prompting userQuestions.
  const preResolved = resolveBatchOrSingleRaw(runtime, sessionId, raw, inferredTarget)
  const preliminary = parseObservationAction(preResolved.resolvedRaw, inferredTarget)
  const preliminaryTarget = preliminary.target ?? inferredTarget
  const preFromZoom = raw.from_zoom === true || raw.fromZoom === true
  const preZoomId = (raw.zoom_id ?? raw.zoomId)?.trim()
  if (preliminary.kind === 'batch') {
    for (const [idx, step] of preliminary.steps.entries()) {
      const stepZoom = preResolved.stepMeta[idx]?.fromZoom === true || preFromZoom
      const stepZoomId = preResolved.stepMeta[idx]?.zoomId ?? preZoomId
      resolveStepForDispatch(runtime.captureStore, sessionId, preliminaryTarget, step, stepZoom, stepZoomId)
    }
  } else {
    const singleZoomId = preResolved.stepMeta[0]?.zoomId ?? preZoomId
    resolveStepForDispatch(runtime.captureStore, sessionId, preliminaryTarget, preliminary, preFromZoom, singleZoomId)
  }

  const combinedSignal = AbortSignal.any([
    runtime.consent.getSessionSignal(sessionId),
    runtime.consent.getControlSignal(sessionId),
    signal,
  ])
  assertSignalNotAborted(combinedSignal)
  const expectedGeneration = runtime.states.generation(sessionId)
  const expectedControlGen = runtime.consent.controlGeneration(sessionId)

  const riskContext = runtime.guardStore.buildControlRiskContext({
    captureStore: runtime.captureStore,
    states: runtime.states,
    sessionId,
    raw,
    stepMeta: preResolved.stepMeta,
    fallbackTargetLabel: preliminaryTarget,
  })
  const classifiedRisk = classifyObservationRisk({
    tier: 'control',
    rawTarget: preliminary.target ?? preliminaryTarget,
    ...riskContext.riskInput,
  })

  const target = await runtime.consent.authorize(agent, 'control', preliminary.target, combinedSignal, riskContext)
  assertSignalNotAborted(combinedSignal)
  if (
    runtime.states.generation(sessionId) !== expectedGeneration
    || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
  ) {
    throw new ObservationError(
      'CONTROL_DENIED',
      'observation: 控制授权在确认期间已被撤销或轮次已中止，已拒绝执行键鼠操作',
    )
  }
  assertLiveRootAgent(runtime.ctx, agent)

  const postResolved = resolveBatchOrSingleRaw(runtime, sessionId, raw, target.label)
  const validated = parseObservationAction(postResolved.resolvedRaw, target.label)
  const isScreenScope = parseScreenScope(target.label) !== undefined
  const multiMonitorConsented = isScreenScope && parseScreenScope(target.label)?.kind !== 'primary'
  const topDeliveryMode = parseOptionalDeliveryMode(raw.delivery_mode ?? raw.deliveryMode)
    ?? (isScreenScope ? 'foreground' : 'background')
  const cachedTree = runtime.captureStore.getUiTree(sessionId)
  const cachedHandle = cachedTree?.targetKey === normalizeObservationTarget(target.label).key
    ? cachedTree.windowHandle
    : undefined

  const backend = runtime.resolveBackend()
  if (backend.performAction === undefined) {
    throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
  }

  if (validated.kind === 'batch') {
    return executeBatchControlAction(runtime, {
      sessionId,
      backend,
      targetLabel: target.label,
      steps: validated.steps,
      postResolved,
      preResolvedFirstBounds: preResolved.stepMeta[0]?.elementNode?.bounds,
      preFromZoom,
      preZoomId,
      topDeliveryMode,
      multiMonitorConsented,
      isScreenScope,
      riskTier: classifiedRisk.rule.tier,
      cachedHandle,
      expectedGeneration,
      expectedControlGen,
      combinedSignal,
    })
  }

  return executeSingleControlAction(runtime, {
    sessionId,
    backend,
    targetLabel: target.label,
    validated,
    postResolved,
    preFromZoom,
    preZoomId,
    topDeliveryMode,
    multiMonitorConsented,
    isScreenScope,
    riskTier: classifiedRisk.rule.tier,
    cachedHandle,
    expectedGeneration,
    expectedControlGen,
    combinedSignal,
  })
}
