/**
 * Pure protocol, payload normalization, label formatting, and coordinate geometry helpers
 * shared between the Electron main-process Ghost Spotlight controller and its sandboxed
 * renderer (`dsh-app://pet/spotlight.html`).
 */

export const SPOTLIGHT_DOCUMENT_URL = 'dsh-app://pet/spotlight.html'
export const SPOTLIGHT_UPDATE_CHANNEL = 'spotlight:update'
export const SPOTLIGHT_PADDING_X = 12
export const SPOTLIGHT_PADDING_TOP = 32
export const SPOTLIGHT_PADDING_BOTTOM = 12
export const SPOTLIGHT_MIN_WIDTH = 36
export const SPOTLIGHT_MIN_HEIGHT = 48
export const SPOTLIGHT_POINT_BOX_RADIUS = 24
export const SPOTLIGHT_LABELED_MIN_WINDOW_WIDTH = 220
export const SPOTLIGHT_IDLE_DISPOSE_DELAY_MS = 30_000
export const SPOTLIGHT_DRY_RUN_PREVIEW_TTL_MS = 2_500
export const CODRIVE_PAUSED_HUD_TEXT = '已暂停操作，鼠标交还给你'
export const CODRIVE_DOUBLE_ESC_HUD_TEXT = '双击 Esc 触发全局急停，鼠标交还给你'
export const CODRIVE_CORNER_SLAM_HUD_TEXT = '触发屏幕四角急停保护，鼠标交还给你'
export const SPOTLIGHT_DEFAULT_LABEL = 'Avenlo 协同操作中'
export const SPOTLIGHT_DRY_RUN_PREFIX = '预演：'

/** Lifecycle phase rendered by the Ghost Spotlight overlay window. */
export type GhostSpotlightPhase = 'spotlight' | 'paused'

/** Execution presentation mode: active control highlight vs dashed dry-run preview. */
export type GhostSpotlightMode = 'live' | 'dry_run'

/** Click-through on-screen coach annotation shape rendered over desktop applications. */
export type GhostSpotlightAnnotationShape = 'circle' | 'arrow' | 'box' | 'step_pin'

/** Accent palette token for on-screen coach visual annotations. */
export type GhostSpotlightAnnotationAccent = 'sky' | 'amber' | 'emerald' | 'rose'

/** Click-through visual annotation metadata carried over `CoDriveFrame` and Spotlight view state. */
export interface GhostSpotlightAnnotation {
  readonly shape: GhostSpotlightAnnotationShape
  readonly accent: GhostSpotlightAnnotationAccent
  readonly stepNumber?: number
  readonly note?: string
  readonly fromPoint?: GhostSpotlightPoint
  readonly durationMs?: number
}

/** Axis-aligned rectangle in physical or window-local DIP pixels (`w > 0`, `h > 0`). */
export interface GhostSpotlightRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Point coordinate in physical or window-local DIP pixels. */
export interface GhostSpotlightPoint {
  readonly x: number
  readonly y: number
}

/** Electron-compatible DIP rectangle (`x`, `y`, `width`, `height`). */
export interface DipRectangle {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Input target accepted by `GhostSpotlightHandle.show()`. */
export interface GhostSpotlightTarget {
  /** Only a delivered Windows input with a matching OS cursor readback can undock the pointer. */
  readonly confirmedPointerSession?: string
  readonly rect?: GhostSpotlightRect
  readonly point?: GhostSpotlightPoint
  readonly label?: string
  readonly phase: GhostSpotlightPhase
  readonly mode?: GhostSpotlightMode
  readonly ripple?: boolean
  readonly annotation?: GhostSpotlightAnnotation
}

/** Validated, normalized target geometry and presentation metadata for Spotlight layout. */
export interface NormalizedGhostSpotlightTarget {
  readonly rect: GhostSpotlightRect
  readonly point?: GhostSpotlightPoint
  readonly isPointOnly: boolean
  readonly label?: string
  readonly phase: GhostSpotlightPhase
  readonly mode: GhostSpotlightMode
  readonly ripple: boolean
  readonly annotation?: GhostSpotlightAnnotation
}

/** Serializable view state pushed into `spotlight.html` via `__dshSpotlightUpdate`. */
export interface GhostSpotlightViewState {
  readonly pointerConfirmed?: true
  readonly visible: boolean
  readonly phase: GhostSpotlightPhase
  readonly mode?: GhostSpotlightMode
  readonly label?: string
  readonly frame?: GhostSpotlightRect
  readonly point?: GhostSpotlightPoint
  readonly ripple?: boolean
  readonly rippleSeq?: number
  readonly annotation?: GhostSpotlightAnnotation
}

/** Authoritative Skydive control kernel state emitted by host observation. */
export type CoDriveControlState = 'off' | 'idle' | 'executing' | 'paused' | 'revoked'

/** Normalized CoDrive frame parsed from `ObservationUiRemote.watchCoDrive()`. */
export interface NormalizedCoDriveFrame {
  readonly pointerConfirmed?: true
  readonly requireConfirmedPointer?: true
  readonly takeoverId?: string
  readonly active: boolean
  readonly sessionId: string
  readonly phase: 'background' | 'spotlight' | 'paused'
  readonly controlState?: CoDriveControlState
  readonly targetRect?: GhostSpotlightRect
  readonly point?: GhostSpotlightPoint
  readonly mode: GhostSpotlightMode
  readonly ripple: boolean
  readonly label?: string
  readonly reason?: string
  readonly annotation?: GhostSpotlightAnnotation
}

/** Downlink frame shape emitted by Host `$events` stream. */
export type RemoteEventDownlinkFrame =
  | { readonly type: 'ready'; readonly clientId: string }
  | { readonly type: 'emit'; readonly event: string; readonly args: readonly unknown[] }
  | {
    readonly type: 'waterfall'
    readonly event: string
    readonly eventId: string
    readonly agentId: string
    readonly request: Readonly<Record<string, unknown>>
  }
  | { readonly type: 'cancel'; readonly eventId: string }

/** Narrow unknown value to a plain key-value record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate a finite positive bounding box (`w > 0 && h > 0`). */
export function isValidSpotlightRect(value: unknown): value is GhostSpotlightRect {
  if (!isPlainRecord(value)) return false
  return typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
    && typeof value.w === 'number' && Number.isFinite(value.w) && value.w > 0
    && typeof value.h === 'number' && Number.isFinite(value.h) && value.h > 0
}

/** Validate a finite coordinate point `{ x, y }`. */
export function isValidSpotlightPoint(value: unknown): value is GhostSpotlightPoint {
  if (!isPlainRecord(value)) return false
  return typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
}

/** Validate and normalize an optional on-screen coach visual annotation payload. */
export function normalizeSpotlightAnnotation(value: unknown): GhostSpotlightAnnotation | undefined {
  if (!isPlainRecord(value)) return undefined
  const shape = value.shape
  if (shape !== 'circle' && shape !== 'arrow' && shape !== 'box' && shape !== 'step_pin') return undefined
  const accent = value.accent === 'amber' || value.accent === 'emerald' || value.accent === 'rose' ? value.accent : 'sky'
  const stepNumber = typeof value.stepNumber === 'number' && Number.isInteger(value.stepNumber)
    && value.stepNumber >= 1 && value.stepNumber <= 9 ? value.stepNumber : undefined
  const note = typeof value.note === 'string' && value.note.trim().length > 0 ? value.note.trim().slice(0, 80) : undefined
  const fromPoint = isValidSpotlightPoint(value.fromPoint)
    ? { x: Math.round(value.fromPoint.x), y: Math.round(value.fromPoint.y) }
    : undefined
  const durationMs = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)
    ? Math.max(1_000, Math.min(15_000, Math.round(value.durationMs)))
    : undefined
  return {
    shape,
    accent,
    ...(stepNumber === undefined ? {} : { stepNumber }),
    ...(note === undefined ? {} : { note }),
    ...(fromPoint === undefined ? {} : { fromPoint }),
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

/**
 * Construct a centered physical bounding box around `(point.x, point.y)` for actions
 * that lack an accessibility element bounding rect (`elementNode.bounds`).
 */
export function buildPointTargetRect(
  point: GhostSpotlightPoint,
  radiusPx: number = SPOTLIGHT_POINT_BOX_RADIUS,
): GhostSpotlightRect {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new RangeError('Ghost spotlight point coordinates must be finite numbers')
  }
  if (!Number.isFinite(radiusPx) || radiusPx <= 0) {
    throw new RangeError('Ghost spotlight point box radius must be a positive finite number')
  }
  const radius = Math.max(1, Math.round(radiusPx))
  const cx = Math.round(point.x)
  const cy = Math.round(point.y)
  return {
    x: cx - radius,
    y: cy - radius,
    w: radius * 2,
    h: radius * 2,
  }
}

/**
 * Format the action badge text for live or dry-run Spotlight display, ensuring dry-run
 * actions carry an explicit `预演：` prefix and pure-coordinate targets display `(x, y)`.
 */
export function formatSpotlightLabel(options: {
  readonly label?: string
  readonly mode?: GhostSpotlightMode
  readonly point?: GhostSpotlightPoint
  readonly isPointOnly?: boolean
}): string | undefined {
  const trimmed = typeof options.label === 'string' ? options.label.trim() : ''
  const mode: GhostSpotlightMode = options.mode === 'dry_run' ? 'dry_run' : 'live'
  if (mode === 'dry_run') {
    if (trimmed.length > 0) {
      if (trimmed.startsWith('预演：') || trimmed.startsWith('预演:')) {
        return trimmed
      }
      return `${SPOTLIGHT_DRY_RUN_PREFIX}${trimmed}`
    }
    if (options.point !== undefined) {
      return `${SPOTLIGHT_DRY_RUN_PREFIX}点击 (${Math.round(options.point.x)}, ${Math.round(options.point.y)})`
    }
    return `${SPOTLIGHT_DRY_RUN_PREFIX}目标区域`
  }
  if (trimmed.length > 0) return trimmed
  if (options.isPointOnly === true && options.point !== undefined) {
    return `点击 (${Math.round(options.point.x)}, ${Math.round(options.point.y)})`
  }
  return undefined
}

/**
 * Normalize an incoming Spotlight target. Returns `null` only when neither a valid bounding
 * rect nor a valid physical coordinate point is present so pure-coordinate clicks never hide.
 */
export function normalizeGhostSpotlightTarget(target: GhostSpotlightTarget): NormalizedGhostSpotlightTarget | null {
  const validRect = isValidSpotlightRect(target.rect)
    ? {
      x: Math.round(target.rect.x),
      y: Math.round(target.rect.y),
      w: Math.max(1, Math.round(target.rect.w)),
      h: Math.max(1, Math.round(target.rect.h)),
    }
    : undefined
  const validPoint = isValidSpotlightPoint(target.point)
    ? { x: Math.round(target.point.x), y: Math.round(target.point.y) }
    : undefined

  if (validRect === undefined && validPoint === undefined) return null

  const isPointOnly = validRect === undefined
  const annotation = normalizeSpotlightAnnotation(target.annotation)
  const buildAnnotationRect = (): GhostSpotlightRect | undefined => {
    if (validPoint === undefined) return undefined
    const radius = annotation?.shape === 'circle' || annotation?.shape === 'step_pin' ? 34 : SPOTLIGHT_POINT_BOX_RADIUS
    const base = buildPointTargetRect(validPoint, radius)
    if (annotation?.fromPoint === undefined) return base
    const minX = Math.min(base.x, annotation.fromPoint.x - 16)
    const minY = Math.min(base.y, annotation.fromPoint.y - 16)
    const maxX = Math.max(base.x + base.w, annotation.fromPoint.x + 16)
    const maxY = Math.max(base.y + base.h, annotation.fromPoint.y + 16)
    return { x: minX, y: minY, w: Math.max(24, maxX - minX), h: Math.max(24, maxY - minY) }
  }
  const resolvedRect = validRect ?? buildAnnotationRect()
  if (resolvedRect === undefined) return null

  const mode: GhostSpotlightMode = target.mode === 'dry_run' ? 'dry_run' : 'live'
  const ripple = target.ripple === true
  const label = annotation !== undefined
    ? (typeof target.label === 'string' && target.label.trim().length > 0 ? target.label.trim() : annotation.note)
    : formatSpotlightLabel({
      ...(target.label === undefined ? {} : { label: target.label }),
      mode,
      ...(validPoint === undefined ? {} : { point: validPoint }),
      isPointOnly,
    })

  return {
    rect: resolvedRect,
    ...(validPoint === undefined ? {} : { point: validPoint }),
    isPointOnly,
    phase: target.phase,
    mode,
    ripple,
    ...(label === undefined ? {} : { label }),
    ...(annotation === undefined ? {} : { annotation }),
  }
}

function extractPointCandidate(raw: Record<string, unknown>): GhostSpotlightPoint | undefined {
  for (const key of ['point', 'targetPoint', 'screenCoords'] as const) {
    const candidate = raw[key]
    if (isValidSpotlightPoint(candidate)) {
      return { x: Math.round(candidate.x), y: Math.round(candidate.y) }
    }
  }
  if (
    typeof raw.x === 'number' && Number.isFinite(raw.x)
    && typeof raw.y === 'number' && Number.isFinite(raw.y)
  ) {
    return { x: Math.round(raw.x), y: Math.round(raw.y) }
  }
  return undefined
}

function extractRectCandidate(raw: Record<string, unknown>): GhostSpotlightRect | undefined {
  if (isValidSpotlightRect(raw.targetRect)) return raw.targetRect
  if (isValidSpotlightRect(raw.rect)) return raw.rect
  if (isPlainRecord(raw.elementNode) && isValidSpotlightRect(raw.elementNode.bounds)) {
    return raw.elementNode.bounds
  }
  return undefined
}

/**
 * Parse a `watchCoDrive` stream frame, extracting element rects, coordinate-only points,
 * click ripple flags, and `live | dry_run` preview mode.
 */
export function parseCoDriveFrame(raw: unknown): NormalizedCoDriveFrame | null {
  if (!isPlainRecord(raw)) return null
  const active = raw.active === true
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
  const phase = raw.phase === 'background' || raw.phase === 'spotlight' || raw.phase === 'paused'
    ? raw.phase
    : 'paused'
  const label = typeof raw.label === 'string' && raw.label.trim().length > 0 ? raw.label.trim() : undefined
  const reason = typeof raw.reason === 'string' ? raw.reason : undefined
  const mode: GhostSpotlightMode = raw.mode === 'dry_run' ? 'dry_run' : 'live'
  const ripple = raw.ripple === true
  const targetRect = extractRectCandidate(raw)
  const point = extractPointCandidate(raw)
  const annotation = normalizeSpotlightAnnotation(raw.annotation)
  const confirmed = raw.pointerConfirmed === true && raw.mode === 'live' && active && phase === 'spotlight'
    && isValidSpotlightPoint(raw.point) && targetRect === undefined && sessionId.length > 0
    && typeof raw.takeoverId === 'string' && raw.takeoverId.length > 0
  const requireConfirmedPointer = raw.requireConfirmedPointer === true
  const controlState: CoDriveControlState | undefined = raw.controlState === 'off'
    || raw.controlState === 'idle'
    || raw.controlState === 'executing'
    || raw.controlState === 'paused'
    || raw.controlState === 'revoked'
    ? raw.controlState
    : undefined

  return {
    active,
    sessionId,
    ...(confirmed ? { pointerConfirmed: true as const } : {}),
    ...(requireConfirmedPointer ? { requireConfirmedPointer: true as const } : {}),
    ...(typeof raw.takeoverId === 'string' && raw.takeoverId.length > 0 ? { takeoverId: raw.takeoverId } : {}),
    phase,
    ...(controlState === undefined ? {} : { controlState }),
    ...(targetRect === undefined ? {} : { targetRect }),
    ...(point === undefined ? {} : { point }),
    mode,
    ripple,
    ...(label === undefined ? {} : { label }),
    ...(reason === undefined ? {} : { reason }),
    ...(annotation === undefined ? {} : { annotation }),
  }
}

/**
 * Compute Electron DIP window bounds plus window-local frame and crosshair coordinates.
 * Widens point-only labeled windows so action pills like `预演：点击 (640, 360)` stay readable.
 */
export function resolveOverlayWindowLayout(
  dipTarget: DipRectangle,
  dipPoint: GhostSpotlightPoint | undefined,
  normalized: NormalizedGhostSpotlightTarget,
): {
  readonly dipBounds: DipRectangle
  readonly frame: GhostSpotlightRect
  readonly localPoint?: GhostSpotlightPoint
} {
  const baseWidth = Math.max(SPOTLIGHT_MIN_WIDTH, Math.round(dipTarget.width + SPOTLIGHT_PADDING_X * 2))
  const windowWidth = normalized.isPointOnly && normalized.label !== undefined
    ? Math.max(baseWidth, SPOTLIGHT_LABELED_MIN_WINDOW_WIDTH)
    : baseWidth
  const windowHeight = Math.max(
    SPOTLIGHT_MIN_HEIGHT,
    Math.round(dipTarget.height + SPOTLIGHT_PADDING_TOP + SPOTLIGHT_PADDING_BOTTOM),
  )
  const dipBounds: DipRectangle = {
    x: Math.round(dipTarget.x - SPOTLIGHT_PADDING_X),
    y: Math.round(dipTarget.y - SPOTLIGHT_PADDING_TOP),
    width: windowWidth,
    height: windowHeight,
  }
  const frame: GhostSpotlightRect = {
    x: SPOTLIGHT_PADDING_X,
    y: SPOTLIGHT_PADDING_TOP,
    w: Math.max(12, Math.round(dipTarget.width)),
    h: Math.max(12, Math.round(dipTarget.height)),
  }
  if (dipPoint === undefined) {
    return { dipBounds, frame }
  }
  const clampedX = Math.max(4, Math.min(windowWidth - 4, Math.round(dipPoint.x - dipBounds.x)))
  const clampedY = Math.max(4, Math.min(windowHeight - 4, Math.round(dipPoint.y - dipBounds.y)))
  return {
    dipBounds,
    frame,
    localPoint: { x: clampedX, y: clampedY },
  }
}

/** Extract the trailing `[r2-preview:<token>]` correlation token from an R2 question detail string. */
export function parseR2PreviewToken(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined
  const matches = [...detail.matchAll(/\[r2-preview:([^\]]+)\]/gu)]
  const last = matches.at(-1)?.[1]?.trim()
  return last || undefined
}

/** Validate a Host `$events` downlink frame structure. */
export function isRemoteEventDownlinkFrame(value: unknown): value is RemoteEventDownlinkFrame {
  return isPlainRecord(value) && typeof value.type === 'string'
}

/** Resolve user-facing Pet HUD pause notice text for a CoDrive interrupt reason. */
export function toCoDrivePausedHudText(reason: string | undefined): string {
  if (reason === 'double_escape') return CODRIVE_DOUBLE_ESC_HUD_TEXT
  if (reason === 'corner_slam') return CODRIVE_CORNER_SLAM_HUD_TEXT
  return CODRIVE_PAUSED_HUD_TEXT
}

/** Map local desktop kill-switch reasons onto Host `ObservationUiRemote` interrupt reasons. */
export function toHostCoDriveInterruptReason(reason: string): 'wm_input' | 'esc' | 'panic' {
  if (reason === 'esc' || reason === 'escape') return 'esc'
  if (reason === 'double_escape' || reason === 'corner_slam' || reason === 'panic') return 'panic'
  return 'wm_input'
}

/** Pending `$events` R2 consent waterfall record correlated by preview token. */
export interface PendingR2RemoteEvent {
  readonly eventId: string
  readonly agentId: string
  readonly questionId: string
  readonly token: string
  readonly actionSummary: string
  readonly targetLabel: string
  readonly detail: string
  readonly options: ReadonlyArray<{ readonly label: string }>
}

/** Validate that a streamed or fetched R2 preview carries a non-empty base64 PNG body with PNG signature. */
export function hasValidR2PreviewImage(preview: Record<string, unknown>): boolean {
  return typeof preview.pngBase64 === 'string'
    && preview.pngBase64.length >= 12
    && /^iVBORw0KGgo[A-Za-z0-9+/=]*$/u.test(preview.pngBase64)
}

/** Build a collision-free length-prefixed cache key for `(sessionId, token)` R2 previews. */
export function buildR2PreviewCacheKey(sessionId: string, token: string): string {
  return `${sessionId.length}:${sessionId}:${token}`
}

/** Extract a pending R2 consent record from a `$events` `user-questions/request` waterfall frame. */
export function extractPendingR2Question(frame: {
  readonly eventId: string
  readonly agentId: string
  readonly request?: unknown
}): PendingR2RemoteEvent | null {
  if (!isPlainRecord(frame.request) || !Array.isArray(frame.request.questions)) return null
  const r2Question = frame.request.questions.find(
    (item): item is Record<string, unknown> => isPlainRecord(item) && item.id === 'avenlo-control-r2-consent',
  )
  if (r2Question === undefined) return null

  const questionText = typeof r2Question.question === 'string' ? r2Question.question : '高风险 R2 操作确认'
  const detail = typeof r2Question.detail === 'string' ? r2Question.detail : ''
  const token = parseR2PreviewToken(detail) ?? frame.eventId
  const optionsList: Array<{ readonly label: string }> = Array.isArray(r2Question.options)
    ? r2Question.options.flatMap(opt => (
      isPlainRecord(opt) && typeof opt.label === 'string' ? [{ label: opt.label }] : []
    ))
    : []

  return {
    eventId: frame.eventId,
    agentId: frame.agentId,
    questionId: 'avenlo-control-r2-consent',
    token,
    actionSummary: questionText,
    targetLabel: '',
    detail: detail.replace(/\s*\[r2-preview:[^\]]+\]/gu, '').trim(),
    options: optionsList,
  }
}

/** Resolve the localized Host option label matching a Pet R2 confirmation decision. */
export function resolveR2DecisionAnswerLabel(
  options: ReadonlyArray<{ readonly label: string }>,
  decision: 'allow-once' | 'allow-session' | 'deny',
): string {
  if (decision === 'allow-once') {
    return options.find(opt => /一次|\bonce\b/iu.test(opt.label))?.label ?? '仅此一次允许'
  }
  if (decision === 'allow-session') {
    return options.find(opt => /会话|\bsession\b/iu.test(opt.label))?.label ?? '本会话内允许'
  }
  return options.find(opt => /拒绝|\b(?:deny|reject|cancel|decline)\b|don['’]t\s+allow/iu.test(opt.label))?.label ?? '拒绝'
}

/** Extract a verified Host RPC response payload matching `rpcId`. */
export function parseHostRpcEnvelopeValue(envelope: unknown, rpcId: string): unknown {
  if (
    !isPlainRecord(envelope)
    || envelope.type !== 'server-response'
    || envelope.rpcId !== rpcId
    || !isPlainRecord(envelope.result)
    || envelope.result.ok !== true
  ) {
    return undefined
  }
  return envelope.result.value
}

/** Compare two Spotlight view states without allocating serialized JSON strings. */
export function isSameSpotlightViewState(
  a: GhostSpotlightViewState | undefined,
  b: GhostSpotlightViewState,
): boolean {
  if (a === undefined) return false
  if (
    a.visible !== b.visible
    || a.phase !== b.phase
    || a.mode !== b.mode
    || a.label !== b.label
    || a.pointerConfirmed !== b.pointerConfirmed
    || a.ripple !== b.ripple
    || a.rippleSeq !== b.rippleSeq
  ) return false
  if (a.frame?.x !== b.frame?.x || a.frame?.y !== b.frame?.y || a.frame?.w !== b.frame?.w || a.frame?.h !== b.frame?.h) {
    return false
  }
  if (a.point?.x !== b.point?.x || a.point?.y !== b.point?.y) return false
  const annA = a.annotation
  const annB = b.annotation
  if (annA === undefined || annB === undefined) return annA === annB
  return annA.shape === annB.shape
    && annA.accent === annB.accent
    && annA.stepNumber === annB.stepNumber
    && annA.note === annB.note
    && annA.durationMs === annB.durationMs
    && annA.fromPoint?.x === annB.fromPoint?.x
    && annA.fromPoint?.y === annB.fromPoint?.y
}

/** Extract `cornerFailSafe` boolean updates from an `avenloObservation/watchSettings` stream frame. */
export function parseSettingsCornerFailSafe(raw: unknown): boolean | undefined {
  if (!isPlainRecord(raw)) return undefined
  return typeof raw.cornerFailSafe === 'boolean' ? raw.cornerFailSafe : undefined
}
