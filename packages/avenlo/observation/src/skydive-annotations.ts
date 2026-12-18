/**
 * Click-through on-screen visual annotation engine for Skydive Coach Mode.
 * Draws animated luminous circles, directional arrows, highlight boxes, numbered step pins,
 * and floating instructional callouts directly over Windows applications via `CoDriveEvent`
 * without stealing window focus or injecting any OS mouse/keyboard input.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-annotations
 */
import type { CaptureGeometry, CoDriveEvent, FastMousePoint } from './types.ts'
import { clampInt } from './internal-utils.ts'
import { ObservationError } from './types.ts'
import { isPlainObject, sanitizeUiText } from './ui-tree-utils.ts'

/** Supported visual annotation shapes rendered by the click-through desktop overlay. */
export type SkydiveAnnotationShape = 'circle' | 'arrow' | 'box' | 'step_pin'

/** High-contrast visual accent token for on-screen coach annotations. */
export type SkydiveAnnotationAccent = 'sky' | 'amber' | 'emerald' | 'rose'

/** Click-through visual annotation payload riding over `CoDriveEvent` into Ghost Spotlight. */
export interface CoDriveAnnotation {
  readonly shape: SkydiveAnnotationShape
  readonly accent: SkydiveAnnotationAccent
  readonly stepNumber?: number
  readonly note?: string
  readonly fromPoint?: FastMousePoint
  readonly durationMs?: number
}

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

function mapCoordinate(
  x: number,
  y: number,
  coordinateSpace: string | undefined,
  geometry: CaptureGeometry | undefined,
): FastMousePoint {
  if (coordinateSpace === 'image' && geometry !== undefined && geometry.outputWidth > 0 && geometry.outputHeight > 0) {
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
    throw new ObservationError('INVALID_ACTION', 'observation: annotate 动作必须提供有效的 x、y 坐标')
  }
  const space = typeof args.coordinate_space === 'string'
    ? args.coordinate_space
    : (typeof args.coordinateSpace === 'string' ? args.coordinateSpace : undefined)
  const point = mapCoordinate(x, y, space, geometry)

  const rawShape = typeof args.annotation_shape === 'string' ? args.annotation_shape.trim().toLowerCase() : 'circle'
  const shape = parseAnnotationShape(rawShape)
  const rawAccent = typeof args.annotation_accent === 'string' ? args.annotation_accent.trim().toLowerCase() : 'sky'
  const accent = parseAnnotationAccent(rawAccent)
  const rawStep = typeof args.annotation_step === 'number' && Number.isFinite(args.annotation_step)
    ? clampInt(args.annotation_step, 1, 9)
    : undefined
  const rawNote = typeof args.annotation_note === 'string'
    ? sanitizeUiText(args.annotation_note, 80).trim()
    : (typeof args.text === 'string' ? sanitizeUiText(args.text, 80).trim() : '')
  const fromX = typeof args.from_x === 'number' && Number.isFinite(args.from_x) ? args.from_x : undefined
  const fromY = typeof args.from_y === 'number' && Number.isFinite(args.from_y) ? args.from_y : undefined
  const fromPoint = fromX !== undefined && fromY !== undefined ? mapCoordinate(fromX, fromY, space, geometry) : undefined
  const durationMs = typeof args.duration_ms === 'number' && Number.isFinite(args.duration_ms)
    ? clampInt(args.duration_ms, 1_000, 15_000)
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
