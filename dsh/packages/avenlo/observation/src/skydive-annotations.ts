/**
 * Click-through on-screen visual annotation engine for Skydive Coach Mode.
 * Draws animated luminous circles, directional arrows, highlight boxes, numbered step pins,
 * and floating instructional callouts directly over Windows applications via `CoDriveEvent`
 * without stealing window focus or injecting any OS mouse/keyboard input.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-annotations
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { CaptureGeometry, CoDriveEvent, FastMousePoint } from './types.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget } from './consent.ts'
import { clampInt } from './internal-utils.ts'
import { computeElementCenter } from './tools-fast-control.ts'
import { assertNoUnknownObsKeys } from './tools-schemas-parse.ts'
import { ObservationError } from './types.ts'
import type {
  CoDriveAnnotation,
  SkydiveAnnotationAccent,
  SkydiveAnnotationShape,
} from './types-settings-ui.ts'
import { isPlainObject, sanitizeUiText } from './ui-tree-utils.ts'

export type { CoDriveAnnotation, SkydiveAnnotationAccent, SkydiveAnnotationShape }

function parseAnnotationShape(raw: string): SkydiveAnnotationShape {
  switch (raw) {
    case 'arrow':
    case 'box':
    case 'step_pin':
      return raw
    default:
      return 'circle'
  }
}

function parseAnnotationAccent(raw: string): SkydiveAnnotationAccent {
  switch (raw) {
    case 'amber':
    case 'emerald':
    case 'rose':
      return raw
    default:
      return 'sky'
  }
}
const DEFAULT_ANNOTATION_DURATION_MS = 5_500

const ANNOTATE_ALIAS_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['element_id', 'elementId'],
  ['from_zoom', 'fromZoom'],
  ['zoom_id', 'zoomId'],
  ['coordinate_space', 'coordinateSpace'],
  ['annotation_shape', 'annotationShape'],
  ['annotation_accent', 'annotationAccent'],
  ['annotation_step', 'annotationStep'],
  ['annotation_note', 'annotationNote'],
  ['from_x', 'fromX'],
  ['from_y', 'fromY'],
  ['duration_ms', 'durationMs'],
  ['dry_run', 'dryRun'],
  ['return_screenshot', 'returnScreenshot'],
]

const ANNOTATE_ALLOWED_KEYS: readonly string[] = [
  'action', 'target', 'x', 'y', 'text',
  ...ANNOTATE_ALIAS_PAIRS.flatMap(([snake, camel]) => [snake, camel]),
]

const ANNOTATE_CANONICAL_KEYS: readonly string[] = [
  'action', 'target', 'element_id', 'from_zoom', 'zoom_id', 'x', 'y', 'from_x', 'from_y',
  'coordinate_space', 'annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note',
  'duration_ms', 'dryRun', 'return_screenshot',
]

/**
 * Validate keys and fold camelCase aliases for `avenlo_observe_act({ action: "annotate" })` and `gui.act`.
 * @param raw - Raw annotate argument object.
 * @returns Normalized argument record using canonical snake_case keys.
 */
export function normalizeAnnotateArgs(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...raw }
  assertNoUnknownObsKeys(copy, ANNOTATE_ALLOWED_KEYS, ANNOTATE_CANONICAL_KEYS, 'avenlo_observe_act')
  for (const [snake, camel] of ANNOTATE_ALIAS_PAIRS) {
    const hasSnake = copy[snake] !== undefined
    const hasCamel = copy[camel] !== undefined
    if (hasSnake && hasCamel) {
      throw new ToolArgsError([`observation (avenlo_observe_act): 请勿同时传入 ${snake} 与别名 ${camel}`])
    }
    if (!hasSnake && hasCamel) {
      copy[snake] = copy[camel]
      Reflect.deleteProperty(copy, camel)
    }
  }
  return copy
}

function readAlias(args: Readonly<Record<string, unknown>>, snake: string, camel: string): unknown {
  return args[snake] !== undefined ? args[snake] : args[camel]
}

function mapCoordinate(
  x: number,
  y: number,
  coordinateSpace: string | undefined,
  requireGeometry: boolean,
  geometry: CaptureGeometry | undefined,
): FastMousePoint {
  if (coordinateSpace === 'image' || requireGeometry) {
    if (geometry === undefined || geometry.outputWidth <= 0 || geometry.outputHeight <= 0) {
      throw new ObservationError(
        'INVALID_ACTION',
        'observation: annotate 使用 image/zoom 坐标系但当前无可用的截图几何缓存，请先调用 avenlo_observe_screen 或 avenlo_observe_zoom',
      )
    }
    return {
      x: Math.round(geometry.captureLeft + (x / geometry.outputWidth) * geometry.cropWidth),
      y: Math.round(geometry.captureTop + (y / geometry.outputHeight) * geometry.cropHeight),
    }
  }
  return { x: Math.round(x), y: Math.round(y) }
}

/**
 * Validate and convert a raw `avenlo_observe_act(action="annotate")` tool call into a
 * click-through {@link CoDriveEvent} carrying zero OS input side effects.
 */
export function buildAnnotationCoDriveEvent(params: {
  readonly sessionId: string
  readonly args: Readonly<Record<string, unknown>>
  readonly geometry?: CaptureGeometry
}): { readonly event: CoDriveEvent; readonly point: FastMousePoint; readonly annotation: CoDriveAnnotation } {
  const { sessionId, args, geometry } = params
  const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined
  const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined
  if (x === undefined || y === undefined) {
    throw new ObservationError('INVALID_ACTION', 'observation: annotate 动作必须提供有效的 x、y 坐标（或有效 element_id）')
  }
  const rawSpace = readAlias(args, 'coordinate_space', 'coordinateSpace')
  const space = typeof rawSpace === 'string' ? rawSpace : undefined
  const fromZoom = readAlias(args, 'from_zoom', 'fromZoom') === true
  const rawZoomId = readAlias(args, 'zoom_id', 'zoomId')
  const hasZoom = fromZoom || (typeof rawZoomId === 'string' && rawZoomId.trim().length > 0)
  const point = mapCoordinate(x, y, space, hasZoom, geometry)

  const rawShapeVal = readAlias(args, 'annotation_shape', 'annotationShape')
  const rawShape = typeof rawShapeVal === 'string' ? rawShapeVal.trim().toLowerCase() : 'circle'
  const shape = parseAnnotationShape(rawShape)
  const rawAccentVal = readAlias(args, 'annotation_accent', 'annotationAccent')
  const rawAccent = typeof rawAccentVal === 'string' ? rawAccentVal.trim().toLowerCase() : 'sky'
  const accent = parseAnnotationAccent(rawAccent)
  const rawStepVal = readAlias(args, 'annotation_step', 'annotationStep')
  const rawStep = typeof rawStepVal === 'number' && Number.isFinite(rawStepVal)
    ? clampInt(rawStepVal, 1, 9)
    : undefined
  const rawNoteVal = readAlias(args, 'annotation_note', 'annotationNote')
  const rawNote = typeof rawNoteVal === 'string'
    ? sanitizeUiText(rawNoteVal, 80).trim()
    : (typeof args.text === 'string' ? sanitizeUiText(args.text, 80).trim() : '')
  const rawFromX = readAlias(args, 'from_x', 'fromX')
  const rawFromY = readAlias(args, 'from_y', 'fromY')
  const fromX = typeof rawFromX === 'number' && Number.isFinite(rawFromX) ? rawFromX : undefined
  const fromY = typeof rawFromY === 'number' && Number.isFinite(rawFromY) ? rawFromY : undefined
  const fromPoint = fromX !== undefined && fromY !== undefined ? mapCoordinate(fromX, fromY, space, hasZoom, geometry) : undefined
  const rawDuration = readAlias(args, 'duration_ms', 'durationMs')
  const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration)
    ? clampInt(rawDuration, 1_000, 15_000)
    : DEFAULT_ANNOTATION_DURATION_MS

  const annotation: CoDriveAnnotation = {
    shape,
    accent,
    ...(rawStep === undefined ? {} : { stepNumber: rawStep }),
    ...(rawNote.length === 0 ? {} : { note: rawNote }),
    ...(fromPoint === undefined ? {} : { fromPoint }),
    durationMs,
  }
  const label = rawNote.length > 0
    ? (rawStep !== undefined ? `步骤 ${String(rawStep)} · ${rawNote}` : rawNote)
    : (rawStep !== undefined ? `步骤 ${String(rawStep)}` : '屏幕标注提示')

  const event: CoDriveEvent = {
    active: true,
    sessionId,
    phase: 'spotlight',
    point,
    mode: 'dry_run',
    ripple: shape === 'circle' || shape === 'step_pin',
    label,
    annotation,
  }
  return { event, point, annotation }
}

/**
 * Resolve optional `element_id` center or `from_zoom`/`zoom_id` geometry before constructing an annotation event.
 * @param captureStore - Session UI tree and geometry cache store.
 * @param sessionId - Root session identifier.
 * @param rawArgs - Raw or normalized annotate arguments.
 * @returns Built {@link CoDriveEvent} and tool response payload.
 */
export function resolveVisualAnnotation(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  rawArgs: Readonly<Record<string, unknown>>,
): { readonly event: CoDriveEvent; readonly response: Record<string, unknown> } {
  const args = normalizeAnnotateArgs(rawArgs)
  const explicitTarget = typeof args.target === 'string' && args.target.trim().length > 0 ? args.target.trim() : undefined
  const rawElId = typeof args.element_id === 'string' ? args.element_id.trim() : undefined
  const fromZoom = args.from_zoom === true
  const rawZoomId = typeof args.zoom_id === 'string' ? args.zoom_id.trim() : undefined
  if (args.zoom_id !== undefined && rawZoomId === '') {
    throw new ObservationError('INVALID_ACTION', 'observation: zoom_id 不能为空。')
  }
  const rawSpace = typeof args.coordinate_space === 'string' ? args.coordinate_space : undefined
  let resolvedTarget = explicitTarget ?? 'screen'
  let resolvedArgs: Record<string, unknown> = { ...args }
  if (rawElId !== undefined && rawElId.length > 0) {
    if (rawSpace === 'image' || fromZoom || rawZoomId !== undefined) {
      throw new ObservationError('INVALID_ACTION', 'observation: annotate 使用 element_id 时直接解析为物理屏幕坐标，不能同时指定 coordinate_space="image"、from_zoom 或 zoom_id。')
    }
    const cached = captureStore.getUiTree(sessionId)
    if (cached === undefined) {
      throw new ObservationError('INVALID_ACTION', `observation: 当前会话没有可用的 uiTree 元素缓存（element_id="${rawElId}"），请先调用 avenlo_observe_screen(include_ui_tree=true)`)
    }
    if (explicitTarget !== undefined && normalizeObservationTarget(explicitTarget).key !== cached.targetKey) {
      throw new ObservationError('INVALID_ACTION', `observation: element_id "${rawElId}" 属于窗口「${cached.targetLabel}」，与当前目标「${explicitTarget}」不一致`)
    }
    const node = cached.elementsById.get(rawElId)
    if (node === undefined) {
      throw new ObservationError('INVALID_ACTION', `observation: 未找到或已过期的 element_id "${rawElId}"`)
    }
    const center = computeElementCenter(node)
    resolvedTarget = explicitTarget ?? cached.targetLabel
    resolvedArgs = { ...resolvedArgs, target: resolvedTarget, x: center.x, y: center.y, coordinate_space: 'screen' }
  }
  const targetKey = normalizeObservationTarget(resolvedTarget).key
  const geometry = fromZoom || rawZoomId !== undefined
    ? captureStore.getZoomGeometry(sessionId, targetKey, rawZoomId)
    : captureStore.getGeometry(sessionId, targetKey)
  const built = buildAnnotationCoDriveEvent({ sessionId, args: resolvedArgs, ...(geometry ? { geometry } : {}) })
  return {
    event: built.event,
    response: { performed: 'annotate', dryRun: true, target: resolvedTarget, point: built.point, annotation: built.annotation },
  }
}

/** Compare two optional {@link CoDriveAnnotation} payloads for structural equality. */
export function sameCoDriveAnnotation(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const leftFrom = isPlainObject(left.fromPoint) ? left.fromPoint : undefined
  const rightFrom = isPlainObject(right.fromPoint) ? right.fromPoint : undefined
  return left.shape === right.shape
    && left.accent === right.accent
    && left.stepNumber === right.stepNumber
    && left.note === right.note
    && left.durationMs === right.durationMs
    && leftFrom?.x === rightFrom?.x
    && leftFrom?.y === rightFrom?.y
}
