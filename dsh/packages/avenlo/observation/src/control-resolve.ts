/**
 * Control action target inference, cached UIA element-index resolution, and password-guard
 * pre-checks extracted from `tools-control.ts` to keep control orchestration cohesive and bounded.
 * @module @deepseek-ai/dsh-avenlo-observation/src/control-resolve
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { computeElementCenter } from './tools-fast-control.ts'
import { extractBatchStepRaw, parseOptionalDeliveryMode, type RawActionInput } from './tools-schemas.ts'
import type { ObservationGuardStore, ResolvedRawStep } from './tools-verify.ts'
import { ObservationError } from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

const POINTER_COORD_ACTIONS = new Set(['click', 'double_click', 'triple_click', 'hover', 'mouse_move', 'scroll', 'drag'])

/** Minimal runtime stores required to resolve control step element indices. */
export interface ControlResolveRuntime {
  /** Session capture geometry and UI tree cache store. */
  readonly captureStore: ObservationCaptureStore
  /** Session security scan store. */
  readonly guardStore: ObservationGuardStore
}

function resolveSingleStepWithElementIndex(
  runtime: ControlResolveRuntime,
  sessionId: SessionId,
  raw: RawActionInput,
  expectedTargetLabel?: string,
  skydive = false,
): ResolvedRawStep {
  const { captureStore } = runtime
  const explicitElementToken = raw.element_token ?? raw.elementToken
  const explicitSnapshotId = raw.snapshot_id ?? raw.snapshotId
  const explicitFromZoom = (raw.from_zoom ?? raw.fromZoom) === true ? true : undefined
  const explicitZoomId = (raw.zoom_id ?? raw.zoomId)?.trim()
  if (explicitZoomId === '') throw new ObservationError('INVALID_ACTION', 'observation: zoom_id 不能为空。')
  const explicitDeliveryMode = parseOptionalDeliveryMode(raw.delivery_mode ?? raw.deliveryMode)
  const baseStepMeta = pickDefined({
    elementToken: explicitElementToken,
    snapshotId: explicitSnapshotId,
    fromZoom: explicitFromZoom,
    zoomId: explicitZoomId,
    deliveryMode: explicitDeliveryMode,
  })

  const rawElId = raw.element_id ?? raw.elementId
  if (rawElId === undefined) {
    return { raw, ...baseStepMeta }
  }
  if (typeof rawElId !== 'string' || rawElId.trim().length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: element_id 必须是非空字符串（如 "e1"）')
  }
  const elementId = rawElId.trim()
  const cached = captureStore.getUiTree(sessionId)
  if (cached === undefined) {
    throw new ObservationError(
      'INVALID_ACTION',
      skydive
        ? `observation: 当前截图没有可用的 element_id="${elementId}" 索引，请直接根据最新截图改用 coordinate_space="image" 像素坐标或快捷键操作。`
        : `observation: 当前会话没有可用的 uiTree 元素缓存（element_id="${elementId}" 已过期、已清空或未采集），请先调用 avenlo_observe_screen(include_ui_tree=true)`,
    )
  }
  const explicitTarget = raw.target?.trim()
  const checkTarget = explicitTarget !== undefined && explicitTarget.length > 0 ? explicitTarget : expectedTargetLabel
  if (checkTarget !== undefined && normalizeObservationTarget(checkTarget).key !== cached.targetKey) {
    throw new ObservationError(
      'INVALID_ACTION',
      skydive
        ? `observation: element_id "${elementId}" 属于窗口「${cached.targetLabel}」，与当前目标「${checkTarget}」不一致，请直接根据最新截图改用 coordinate_space="image" 坐标或使用 target="${cached.targetLabel}"。`
        : `observation: element_id "${elementId}" 属于窗口「${cached.targetLabel}」，与当前目标「${checkTarget}」不一致，请先对目标重新调用 avenlo_observe_screen(include_ui_tree=true)`,
    )
  }
  const node = cached.elementsById.get(elementId)
  if (node === undefined) {
    throw new ObservationError(
      'INVALID_ACTION',
      skydive
        ? `observation: element_id "${elementId}" 已过期或不在当前元素列表中，请直接根据最新截图改用当前列表中的 element_id 或 coordinate_space="image" 像素坐标。`
        : `observation: 未找到或已过期的 element_id "${elementId}"，请先调用 avenlo_observe_screen(include_ui_tree=true) 刷新元素索引`,
    )
  }
  const rawCoordSpace = raw.coordinate_space ?? raw.coordinateSpace
  const hasExplicitCoords =
    raw.x !== undefined || raw.y !== undefined
    || raw.to_x !== undefined || raw.toX !== undefined
    || raw.to_y !== undefined || raw.toY !== undefined
  const isPointerCoordAction = typeof raw.action === 'string' && POINTER_COORD_ACTIONS.has(raw.action)
  if (rawCoordSpace !== undefined && rawCoordSpace !== 'screen' && rawCoordSpace !== 'image') {
    throw new ObservationError('INVALID_ACTION', `observation: 不支持的坐标系 "${rawCoordSpace}"（仅支持 "screen" 或 "image"）`)
  }
  if (
    (rawCoordSpace === 'image' && (hasExplicitCoords || !isPointerCoordAction))
    || explicitFromZoom
    || explicitZoomId !== undefined
  ) {
    throw new ObservationError(
      'INVALID_ACTION',
      'observation: 使用 element_id 时直接解析为物理屏幕坐标，不能同时指定 coordinate_space="image"、from_zoom 或 zoom_id。',
    )
  }
  const normalizedRaw: RawActionInput = rawCoordSpace === 'image' && !hasExplicitCoords && isPointerCoordAction
    ? Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'coordinate_space' && k !== 'coordinateSpace')) as RawActionInput
    : raw
  const effectiveTarget = explicitTarget !== undefined && explicitTarget.length > 0 ? explicitTarget : cached.targetLabel
  const resolvedMeta = pickDefined({
    ...baseStepMeta,
    elementToken: explicitElementToken ?? node.elementToken,
    snapshotId: explicitSnapshotId ?? node.snapshotId ?? cached.snapshotId,
  })

  switch (raw.action) {
    case 'click':
    case 'double_click':
    case 'triple_click':
    case 'hover':
    case 'mouse_move':
    case 'scroll':
    case 'drag': {
      const center = computeElementCenter(node)
      return {
        resolvedElementId: node.id,
        ...resolvedMeta,
        elementNode: node,
        raw: { ...normalizedRaw, target: effectiveTarget, x: center.x, y: center.y, coordinate_space: 'screen' },
      }
    }
    case 'set_value':
    case 'invoke_element': {
      const mergedRaw: RawActionInput = {
        ...normalizedRaw,
        target: effectiveTarget,
        ...pickDefined({
          automationId: raw.automationId ?? raw.automation_id ?? node.automationId,
          name: raw.name ?? (node.name.length > 0 ? node.name : undefined),
          controlType: raw.controlType ?? raw.control_type ?? (node.role.length > 0 ? node.role : undefined),
        }),
      }
      return { resolvedElementId: node.id, ...resolvedMeta, elementNode: node, raw: mergedRaw }
    }
    default:
      throw new ObservationError(
        'INVALID_ACTION',
        `observation: 动作 "${raw.action}" 不支持 element_id 定位，请改用 click / double_click / triple_click / hover / invoke_element / set_value`,
      )
  }
}

/**
 * Resolve the exact default target label shared by input dispatch and its optional verification frame.
 * @param captureStore - Session capture cache store holding any cached UI tree target.
 * @param sessionId - Root session identity.
 * @param raw - Raw control action arguments.
 * @returns Effective target label (`raw.target`, cached UI tree target, or `'screen'`).
 */
export function inferRawTargetLabel(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  raw: RawActionInput,
): string {
  const explicit = raw.target?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const cached = captureStore.getUiTree(sessionId)
  if (cached === undefined) return 'screen'
  if ((raw.element_id ?? raw.elementId) !== undefined) return cached.targetLabel
  if (raw.action === 'batch' && Array.isArray(raw.steps)) {
    for (const step of raw.steps) {
      if (isPlainObject(step) && (step.element_id !== undefined || step.elementId !== undefined)) {
        return cached.targetLabel
      }
    }
  }
  return 'screen'
}

/**
 * Resolve element indices, zoom inheritance, and cached password guards for a single or `batch` control payload.
 * @param runtime - Capture and guard stores backing resolution.
 * @param sessionId - Root session identity.
 * @param raw - Raw single or batch action payload.
 * @param targetLabel - Inferred or authorized target label.
 * @param focusedProbe - Optional live focused-element probe for password guarding.
 * @param skipPasswordGuard - When `true`, skips password checks during preliminary parameter validation.
 * @returns Normalized raw payload, resolved element IDs, and per-step metadata.
 */
export function resolveBatchOrSingleRaw(
  runtime: ControlResolveRuntime,
  sessionId: SessionId,
  raw: RawActionInput,
  targetLabel: string,
  skydive = false,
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
      skydive,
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
    throw new ObservationError('INVALID_ACTION', 'observation: batch 动作必须提供 1 到 6 个原子步骤的 steps 数组')
  }
  const resolvedSteps: RawActionInput[] = []
  const stepElementIds: Array<string | undefined> = []
  const stepMeta: ResolvedRawStep[] = []
  const batchZoomId = raw.zoom_id ?? raw.zoomId
  const batchFromZoom = raw.from_zoom === true || raw.fromZoom === true
  const batchCoordSpace = raw.coordinate_space ?? raw.coordinateSpace
  for (let idx = 0; idx < rawSteps.length; idx += 1) {
    const step = extractBatchStepRaw(rawSteps[idx], idx)
    const hasStepElement = step.element_id !== undefined || step.elementId !== undefined
    const inheritCoord = hasStepElement && batchCoordSpace !== undefined
      && step.coordinate_space === undefined && step.coordinateSpace === undefined
    const stepRaw = batchZoomId === undefined && !batchFromZoom && !inheritCoord ? step : {
      ...step,
      ...pickDefined({
        from_zoom: batchFromZoom || undefined,
        zoom_id: step.zoom_id ?? step.zoomId ?? batchZoomId,
        coordinate_space: inheritCoord ? batchCoordSpace : undefined,
      }),
    }
    if (stepRaw.action === 'batch') {
      throw new ObservationError('INVALID_ACTION', 'observation: batch 动作禁止嵌套 batch')
    }
    const resolvedStep = resolveSingleStepWithElementIndex(runtime, sessionId, stepRaw, targetLabel, skydive)
    resolvedSteps.push(resolvedStep.raw)
    stepElementIds.push(resolvedStep.resolvedElementId)
    stepMeta.push(resolvedStep)
  }
  return {
    resolvedRaw: { ...raw, target: targetLabel, steps: resolvedSteps },
    stepElementIds,
    stepMeta,
  }
}
