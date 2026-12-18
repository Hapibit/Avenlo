/**
 * Ultra-low-latency Skydive direct execution engine:
 * 1. Tier-1 `< 50 ms` zero-LLM named UIA/OCR button click (`dispatchDirectNamedTargetClick`).
 * 2. Tier-2 `~300–500 ms` single-brain WebRTC H.264 Omni fast action (`dispatchOmniFastAction`)
 *    with 40 px magnetic UIA/OCR center-snapping, click-through coach annotations, and instant Win32 mouse.
 * 3. Tier-3 `0 ms` fresh verified frame reuse (`peekFreshSkydiveSnapshot`) for streaming DeepSeek plans.
 * All paths strictly preserve Tier-2 consent, password protection, R2 confirmation boundaries,
 * and Win32 `skydivePointer` command-surface guards.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-direct-reflex
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, type ExtendedObservationBackend } from './backend.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { classifyObservationRisk, normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { parseScreenScope } from './screen-target.ts'
import { buildAnnotationCoDriveEvent } from './skydive-annotations.ts'
import type { SkydiveCapabilityService } from './skydive-capability.ts'
import {
  FAST_PATH_HARD_DEADLINE_MS,
  type ActionEnvelopeSource,
  type FastInputDispatcher,
} from './skydive-fast-input.ts'
import {
  isCommandSurfaceTarget as isCommandSurfaceText,
  isFocusedPasswordProbe,
  isFocusPasswordProtectedAction,
} from './skydive-security.ts'
import type {
  CaptureGeometry,
  CoDriveEvent,
  FastMousePoint,
  ObservationAction,
  ObservationBackend,
  OcrTextLine,
  ScreenInspectionResult,
  UiElementNode,
} from './types.ts'
import type {
  SkydiveDirectActionResult,
  SkydiveOmniFastActionRequest,
  SkydiveReflexTargetRequest,
} from './types-skydive-direct.ts'
import { reportObservationUnexpectedFallback, sanitizeUiText } from './ui-tree-utils.ts'

export type { SkydiveDirectActionResult, SkydiveOmniFastActionRequest, SkydiveReflexTargetRequest }

/** Dependencies wiring direct Skydive execution into the observation host runtime. */
export interface SkydiveDirectReflexDeps {
  readonly consent: Pick<ObservationConsentManager, 'activeTargets' | 'getControlSignal' | 'hasSessionGrant' | 'isSkydiveAutoSuppressed'>
  readonly captureStore: ObservationCaptureStore
  readonly resolveBackend: () => ObservationBackend
  readonly redirector: Pick<InFlightControlRedirector, 'begin' | 'isInFlight'> & { readonly hasUnsettled?: (sessionId: string) => boolean }
  readonly isHeld: (sessionId: SessionId) => boolean
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly publishCoDrive?: (event: CoDriveEvent) => void
  readonly waitCoDriveReady?: (sessionId: SessionId, signal: AbortSignal) => Promise<void>
  readonly capabilities?: SkydiveCapabilityService
  readonly fastInput?: FastInputDispatcher
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
}

const PASSWORD_LABEL_RE = /(?:password|passcode|passwd|pwd|pin|密码|口令|密钥)/iu

function isCommandSurfaceTarget(target: string, windowTitle?: string, processName?: string): boolean {
  return isCommandSurfaceText(target)
    || isCommandSurfaceText(windowTitle)
    || isCommandSurfaceText(processName)
}
const QUOTE_EDGE_RE = /^[\s"'`“”‘’「」『』【】《》()（）]+|[\s"'`“”‘’「」『』【】《》()（）]+$/gu
const GENERIC_SUFFIX_RE = /(?:按钮|图标|菜单|标签|选项|链接|键|按键|\s+button|\s+icon|\s+tab|\s+menu)$/iu
const DEDUP_RADIUS_PX = 24
const MAGNETIC_SNAP_RADIUS_PX = 40
const MAX_DIRECT_CACHE_AGE_MS = 12_000
const DEFAULT_FRESH_SNAPSHOT_AGE_MS = 1_500
const PREWARM_UI_CACHE_FRESH_MS = 4_000
const PREWARM_UI_TIMEOUT_MS = 1_500
const FALLBACK_ANNOTATE_WIDTH = 1920
const FALLBACK_ANNOTATE_HEIGHT = 1080

interface ResolvedCandidate {
  readonly point: FastMousePoint
  readonly label: string
  readonly automationId?: string
  readonly source: 'uia' | 'ocr'
}

function normalizeTargetPhrase(raw: string): string {
  const cleaned = sanitizeUiText(raw, 64)
    .replace(QUOTE_EDGE_RE, '')
    .replace(GENERIC_SUFFIX_RE, '')
    .replace(QUOTE_EDGE_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.toLowerCase()
}

function distancePx(a: FastMousePoint, b: FastMousePoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function isPointInsideBounds(
  point: FastMousePoint,
  bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): boolean {
  return bounds.w > 0 && bounds.h > 0
    && point.x >= bounds.x && point.x <= bounds.x + bounds.w
    && point.y >= bounds.y && point.y <= bounds.y + bounds.h
}

function mapOcrBoundsToScreen(
  line: OcrTextLine,
  geometry: CaptureGeometry,
): {
  readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly center: FastMousePoint
} | undefined {
  if (geometry.outputWidth <= 0 || geometry.outputHeight <= 0 || line.bounds.w < 4 || line.bounds.h < 4) return undefined
  const scaleX = geometry.cropWidth / geometry.outputWidth
  const scaleY = geometry.cropHeight / geometry.outputHeight
  const x = Math.round(geometry.captureLeft + line.bounds.x * scaleX)
  const y = Math.round(geometry.captureTop + line.bounds.y * scaleY)
  const w = Math.max(1, Math.round(line.bounds.w * scaleX))
  const h = Math.max(1, Math.round(line.bounds.h * scaleY))
  return {
    bounds: { x, y, w, h },
    center: {
      x: Math.round(geometry.captureLeft + (line.bounds.x + line.bounds.w / 2) * scaleX),
      y: Math.round(geometry.captureTop + (line.bounds.y + line.bounds.h / 2) * scaleY),
    },
  }
}

function mapOcrCenterToScreen(line: OcrTextLine, geometry: CaptureGeometry): FastMousePoint | undefined {
  return mapOcrBoundsToScreen(line, geometry)?.center
}

function mapNorm1000ToScreen(x: number, y: number, geometry: CaptureGeometry): FastMousePoint {
  return {
    x: Math.round(geometry.captureLeft + (x / 1000) * geometry.cropWidth),
    y: Math.round(geometry.captureTop + (y / 1000) * geometry.cropHeight),
  }
}

function isRiskyControlTarget(
  rawTarget: string,
  label: string | undefined,
  automationId?: string,
  windowTitle?: string,
  processName?: string,
): boolean {
  const evaluated = classifyObservationRisk({
    tier: 'control',
    rawTarget,
    actionKind: 'click',
    ...(label ? { elementName: label, ocrText: label } : {}),
    ...(automationId ? { automationId } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(processName ? { processName } : {}),
  })
  return evaluated.rule.tier === 'R2'
}

/**
 * Resolve an exact or unique substring named target from cached UIA elements and WinRT OCR lines.
 * Strictly rejects password controls, R2 high-risk controls, and ambiguous multi-match labels.
 */
export function resolveUniqueNamedTarget(input: {
  readonly targetLabel: string
  readonly rawTarget: string
  readonly geometry: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
}):
  | { readonly ok: true; readonly point: FastMousePoint; readonly label: string; readonly source: 'uia' | 'ocr' }
  | { readonly ok: false; readonly reason: 'no_unique_match' | 'password_blocked' | 'r2_requires_confirm' } {
  const query = normalizeTargetPhrase(input.targetLabel)
  if (query.length === 0) return { ok: false, reason: 'no_unique_match' }
  if (PASSWORD_LABEL_RE.test(input.targetLabel) || PASSWORD_LABEL_RE.test(query)) {
    return { ok: false, reason: 'password_blocked' }
  }
  if (input.allowR2 !== true && isRiskyControlTarget(input.rawTarget, input.targetLabel, undefined, input.windowTitle, input.processName)) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }

  const exact: ResolvedCandidate[] = []
  const partial: ResolvedCandidate[] = []
  const pushUnique = (bucket: ResolvedCandidate[], candidate: ResolvedCandidate): void => {
    if (bucket.some(existing => distancePx(existing.point, candidate.point) <= DEDUP_RADIUS_PX)) return
    bucket.push(candidate)
  }

  if (input.uiElements !== undefined) {
    for (const node of input.uiElements) {
      if (node.enabled === false || node.bounds.w < 4 || node.bounds.h < 4) continue
      const displayLabel = sanitizeUiText(node.name || node.automationId || '', 64).trim()
      if (displayLabel.length === 0) continue
      const normName = normalizeTargetPhrase(displayLabel)
      if (normName.length === 0) continue
      const isExact = normName === query
      const isPartial = !isExact && query.length >= 2 && normName.includes(query)
      if (!isExact && !isPartial) continue
      if (node.isPassword === true || PASSWORD_LABEL_RE.test(displayLabel)) {
        return { ok: false, reason: 'password_blocked' }
      }
      const candidate: ResolvedCandidate = {
        point: {
          x: Math.round(node.bounds.x + node.bounds.w / 2),
          y: Math.round(node.bounds.y + node.bounds.h / 2),
        },
        label: displayLabel,
        ...(node.automationId ? { automationId: node.automationId } : {}),
        source: 'uia',
      }
      pushUnique(isExact ? exact : partial, candidate)
    }
  }

  if (input.ocrLines !== undefined) {
    for (const line of input.ocrLines) {
      const displayLabel = sanitizeUiText(line.text, 64).trim()
      if (displayLabel.length === 0) continue
      const normText = normalizeTargetPhrase(displayLabel)
      if (normText.length === 0) continue
      const isExact = normText === query
      const isPartial = !isExact && query.length >= 2 && normText.includes(query)
      if (!isExact && !isPartial) continue
      if (PASSWORD_LABEL_RE.test(displayLabel)) {
        return { ok: false, reason: 'password_blocked' }
      }
      const point = mapOcrCenterToScreen(line, input.geometry)
      if (point === undefined) continue
      pushUnique(isExact ? exact : partial, { point, label: displayLabel, source: 'ocr' })
    }
  }

  const chosenBucket = exact.length > 0 ? exact : partial
  if (chosenBucket.length !== 1) return { ok: false, reason: 'no_unique_match' }
  const winner = chosenBucket[0]
  if (winner === undefined) return { ok: false, reason: 'no_unique_match' }
  if (
    input.allowR2 !== true
    && isRiskyControlTarget(input.rawTarget, winner.label, winner.automationId, input.windowTitle, input.processName)
  ) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }
  return { ok: true, point: winner.point, label: winner.label, source: winner.source }
}

/**
 * Project normalized `[0..1000]` coordinates into screen space and magnetically snap within 40 px
 * to the closest cached UIA/OCR control center while enforcing full-bounds password and R2 risk guards
 * across both UIA elements and OCR lines, plus consented window containment checks.
 */
export function snapNormPointToUiTarget(input: {
  readonly normX: number
  readonly normY: number
  readonly rawTarget: string
  readonly targetName?: string
  readonly geometry: CaptureGeometry
  readonly projectionGeometry?: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
}):
  | { readonly ok: true; readonly point: FastMousePoint; readonly snappedTo?: string }
  | { readonly ok: false; readonly reason: 'password_blocked' | 'r2_requires_confirm' | 'outside_target_window' } {
  if (input.targetName !== undefined && PASSWORD_LABEL_RE.test(input.targetName)) {
    return { ok: false, reason: 'password_blocked' }
  }
  if (input.allowR2 !== true && isRiskyControlTarget(input.rawTarget, input.targetName, undefined, input.windowTitle, input.processName)) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }

  const rawPoint = mapNorm1000ToScreen(input.normX, input.normY, input.projectionGeometry ?? input.geometry)
  const targetWindowBounds = {
    x: input.geometry.captureLeft,
    y: input.geometry.captureTop,
    w: input.geometry.cropWidth,
    h: input.geometry.cropHeight,
  }
  if (!isPointInsideBounds(rawPoint, targetWindowBounds)) {
    return { ok: false, reason: 'outside_target_window' }
  }

  let bestUia: { readonly point: FastMousePoint; readonly label: string; readonly automationId?: string; readonly dist: number } | undefined
  let bestOcr: { readonly point: FastMousePoint; readonly label: string; readonly dist: number } | undefined

  if (input.uiElements !== undefined) {
    for (const node of input.uiElements) {
      if (node.enabled === false || node.bounds.w < 4 || node.bounds.h < 4) continue
      const center: FastMousePoint = {
        x: Math.round(node.bounds.x + node.bounds.w / 2),
        y: Math.round(node.bounds.y + node.bounds.h / 2),
      }
      const dist = distancePx(rawPoint, center)
      const inside = isPointInsideBounds(rawPoint, node.bounds)
      if (!inside && dist > MAGNETIC_SNAP_RADIUS_PX) continue
      const label = sanitizeUiText(node.name || node.automationId || '', 64).trim()
      if (node.isPassword === true || (label.length > 0 && PASSWORD_LABEL_RE.test(label))) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(input.rawTarget, label || undefined, node.automationId, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
      if (
        dist <= MAGNETIC_SNAP_RADIUS_PX
        && isPointInsideBounds(center, targetWindowBounds)
        && (bestUia === undefined || dist < bestUia.dist)
      ) {
        bestUia = { point: center, label, ...(node.automationId ? { automationId: node.automationId } : {}), dist }
      }
    }
  }

  if (input.ocrLines !== undefined) {
    for (const line of input.ocrLines) {
      const mapped = mapOcrBoundsToScreen(line, input.geometry)
      if (mapped === undefined) continue
      const dist = distancePx(rawPoint, mapped.center)
      const inside = isPointInsideBounds(rawPoint, mapped.bounds)
      if (!inside && dist > MAGNETIC_SNAP_RADIUS_PX) continue
      const label = sanitizeUiText(line.text, 64).trim()
      if (label.length > 0 && PASSWORD_LABEL_RE.test(label)) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(input.rawTarget, label || undefined, undefined, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
      if (
        dist <= MAGNETIC_SNAP_RADIUS_PX
        && isPointInsideBounds(mapped.center, targetWindowBounds)
        && (bestOcr === undefined || dist < bestOcr.dist)
      ) {
        bestOcr = { point: mapped.center, label, dist }
      }
    }
  }

  const best = bestUia ?? bestOcr
  return best === undefined
    ? { ok: true, point: rawPoint }
    : { ok: true, point: best.point, ...(best.label.length > 0 ? { snappedTo: best.label } : {}) }
}

/**
 * Reuse an already verified standard-resolution cached screenshot when fresher than `maxAgeMs`
 * for the exact authorized target, avoiding a redundant Round-1 capture round-trip (`0 ms`).
 */
export function peekFreshSkydiveSnapshot(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  rawTarget: string,
  maxAgeMs = DEFAULT_FRESH_SNAPSHOT_AGE_MS,
): { readonly image: ImageAttachmentRef; readonly geometry: CaptureGeometry; readonly at: number } | undefined {
  const targetKey = normalizeObservationTarget(rawTarget).key
  const isScreen = parseScreenScope(rawTarget) !== undefined
  const geometry = captureStore.getGeometry(sessionId, targetKey)
  const lastShot = captureStore.getLastScreenshot(sessionId)
  if (!geometry || (!isScreen && (!geometry.pid || !geometry.hwnd)) || !lastShot || lastShot.targetKey !== targetKey) return undefined
  if (lastShot.fused?.mode !== 'standard') return undefined
  const image = lastShot.fused.ref
  if (image.width !== geometry.outputWidth || image.height !== geometry.outputHeight) return undefined
  if (lastShot.geometry !== undefined && !isDeepStrictEqual(lastShot.geometry, geometry)) return undefined
  const age = Date.now() - Date.parse(geometry.capturedAt)
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return undefined
  return { image, geometry, at: performance.now() - age }
}

async function runVerifiedForegroundAction(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  target: string,
  action: ObservationAction,
  expectedPerformed: string,
  extra: { readonly point?: FastMousePoint; readonly snappedTo?: string; readonly source?: ActionEnvelopeSource } = {},
): Promise<SkydiveDirectActionResult> {
  if (deps.fastInput !== undefined && deps.capabilities !== undefined && action.kind !== 'batch') {
    const cap = deps.capabilities.get(sessionId)
    if (cap === undefined) {
      return { handled: false, delegate: true, reason: 'capability_missing' }
    }
    const deadlineAt = performance.now() + FAST_PATH_HARD_DEADLINE_MS
    const res = await deps.fastInput.dispatchFast({
      requestId: randomUUID(),
      sessionId,
      leaseId: cap.leaseId,
      targetLabel: target,
      targetIdentity: cap.target,
      perceptionGeneration: cap.perceptionGeneration,
      securityGeneration: cap.securityGeneration,
      action,
      riskTier: action.kind === 'scroll' || action.kind === 'hover' ? 'R0' : 'R1',
      deadlineAt,
      source: extra.source ?? 'voice-reflex',
      requiresVerification: true,
      mouseSpeed: 'instant',
    }, cap)
    if (res.status === 'input_ack') {
      return {
        handled: true,
        delegate: false,
        performed: res.performed,
        ...(extra.point ? { point: extra.point } : {}),
        ...(extra.snappedTo ? { snappedTo: extra.snappedTo } : {}),
      }
    }
    if (res.status === 'fast_path_unavailable') {
      return { handled: false, delegate: true, reason: res.reason }
    }
    return { handled: false, delegate: false, reason: res.reason }
  }
  const backend: ObservationBackend & Partial<ExtendedObservationBackend> = deps.resolveBackend()
  const execute = backend.performExtendedAction
  if (!execute || !('verifiedPointer' in execute) || execute.verifiedPointer !== true) {
    return { handled: false, delegate: false, reason: 'driver_unavailable' }
  }
  const controlSignal = deps.consent.getControlSignal(sessionId)
  const inflight = deps.redirector.begin(sessionId)
  try {
    const signal = AbortSignal.any([controlSignal, inflight.signal])
    await deps.waitCoDriveReady?.(sessionId, signal)
    signal.throwIfAborted()
    if (deps.isHeld(sessionId) || deps.isUnavailable(sessionId) || !deps.consent.hasSessionGrant(sessionId, 'control', target)) {
      return { handled: false, delegate: false, reason: 'control_stopped' }
    }
    const fgWin = deps.captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
    if (isCommandSurfaceTarget(target, fgWin?.title, fgWin?.processName) || isCommandSurfaceText(fgWin?.exePath)) {
      return { handled: false, delegate: false, reason: 'blocked_command_surface' }
    }
    if (isFocusPasswordProtectedAction(action.kind)) {
      const ui = deps.captureStore.getUiTree(sessionId)
      if (ui && [...ui.elementsById.values()].some(el => el.isPassword === true && el.isFocused === true)) {
        return { handled: false, delegate: false, reason: 'password_blocked' }
      }
      if (backend.probeFocusedElement && isFocusedPasswordProbe(await backend.probeFocusedElement({ target }, signal).catch(() => null))) {
        return { handled: false, delegate: false, reason: 'password_blocked' }
      }
    }
    const options = { deliveryMode: 'foreground' as const, mouseSpeed: 'instant' as const, skydivePointer: true }
    const delivered = await execute(action, options, signal)
    const { observedCursorX: cursorX, observedCursorY: cursorY, ...result } = delivered
    if (signal.aborted || result.performed !== expectedPerformed || result.escalated === true) {
      return { handled: false, delegate: false, reason: 'unconfirmed_input' }
    }
    deps.captureStore.invalidateSessionScreenshotOcr(sessionId)
    if (
      (deps.platform ?? process.platform) === 'win32'
      && result.fastMouse === true
      && result.deliveryMode === 'foreground'
      && typeof cursorX === 'number' && typeof cursorY === 'number'
      && Number.isSafeInteger(cursorX) && Number.isSafeInteger(cursorY)
      && !deps.isHeld(sessionId)
    ) {
      deps.publishCoDrive?.({
        active: true,
        sessionId,
        phase: 'spotlight',
        mode: 'live',
        point: { x: cursorX, y: cursorY },
        pointerConfirmed: true,
        ripple: action.kind === 'click' || action.kind === 'double_click',
      })
    }
    deps.snapLiveVision(sessionId)
    return {
      handled: true,
      delegate: false,
      performed: expectedPerformed,
      ...(extra.point ? { point: extra.point } : {}),
      ...(extra.snappedTo ? { snappedTo: extra.snappedTo } : {}),
    }
  } catch (error: unknown) {
    return { handled: false, delegate: false, reason: error instanceof Error ? error.message : 'unconfirmed_input' }
  } finally {
    inflight.done()
  }
}

function readCachedPerception(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  target: string,
  nowMs: number,
): {
  readonly geometry: CaptureGeometry
  readonly projectionGeometry?: CaptureGeometry
  readonly uiElements?: readonly UiElementNode[]
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
} | undefined {
  const targetKey = normalizeObservationTarget(target).key
  const geometry = captureStore.getGeometry(sessionId, targetKey)
  if (!geometry) return undefined
  const age = nowMs - Date.parse(geometry.capturedAt)
  if (!Number.isFinite(age) || age < 0 || age > MAX_DIRECT_CACHE_AGE_MS) return undefined
  const screenGeometry = targetKey !== 'screen' ? captureStore.getGeometry(sessionId, 'screen') : undefined
  const cachedUi = captureStore.getUiTree(sessionId)
  const lastShot = captureStore.getLastScreenshot(sessionId)
  const uiElements = cachedUi?.targetKey === targetKey && cachedUi.elementsById.size > 0
    ? [...cachedUi.elementsById.values()]
    : undefined
  const ocrLines = lastShot?.targetKey === targetKey && lastShot.localOcr && lastShot.localOcr.lines.length > 0
    ? lastShot.localOcr.lines
    : undefined
  const cachedWindows = captureStore.getLastWindows(sessionId)
  const matchedWindow = cachedUi?.targetKey === targetKey && cachedUi.windowIdentity
    ? cachedUi.windowIdentity
    : (geometry.hwnd !== undefined ? cachedWindows.find(w => w.windowId === String(geometry.hwnd)) : undefined)
      ?? (geometry.pid !== undefined ? cachedWindows.find(w => w.id === geometry.pid) : undefined)
  return {
    geometry,
    ...(screenGeometry && screenGeometry.cropWidth > 0 && screenGeometry.cropHeight > 0 ? { projectionGeometry: screenGeometry } : {}),
    ...(uiElements ? { uiElements } : {}),
    ...(ocrLines ? { ocrLines } : {}),
    ...(matchedWindow?.title ? { windowTitle: matchedWindow.title } : {}),
    ...(matchedWindow?.processName ? { processName: matchedWindow.processName } : {}),
  }
}

/**
 * Resolve one authorized control target for zero-LLM Skydive shortcuts and prewarm.
 * When multiple targets are granted, selects the granted target matching the current foreground
 * window (falling back to a granted primary `'screen'` scope) instead of disabling all shortcuts.
 */
export function resolveActiveReflexTarget(
  consent: Pick<ObservationConsentManager, 'activeTargets' | 'hasSessionGrant'>,
  captureStore: ObservationCaptureStore | undefined,
  sessionId: SessionId,
):
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly reason: 'no_control_consent' | 'requires_control_review' } {
  const granted = consent.activeTargets(sessionId, 'control')
    .filter(target => consent.hasSessionGrant(sessionId, 'control', target))
  const [firstGranted] = granted
  if (firstGranted === undefined) return { ok: false, reason: 'no_control_consent' }
  if (granted.length === 1) return { ok: true, target: firstGranted }
  const windows = captureStore?.getLastWindows(sessionId) ?? []
  const cachedUi = captureStore?.getUiTree(sessionId)
  const fgWindow = windows.find(w => w.isForeground === true)
    ?? (cachedUi?.windowIdentity?.pid
      ? {
        id: cachedUi.windowIdentity.pid,
        processName: cachedUi.windowIdentity.processName,
        title: cachedUi.windowIdentity.title,
        ...(cachedUi.windowHandle?.windowId ? { windowId: cachedUi.windowHandle.windowId } : {}),
        isForeground: true,
      }
      : undefined)
  if (fgWindow !== undefined) {
    const specificMatches = granted.filter(
      target => parseScreenScope(target) === undefined && filterTargetWindows([fgWindow], target).length > 0,
    )
    const [firstMatch] = specificMatches
    if (firstMatch !== undefined) {
      if (specificMatches.length === 1) return { ok: true, target: firstMatch }
      const uiMatch = cachedUi
        ? specificMatches.find(target => normalizeObservationTarget(target).key === cachedUi.targetKey)
        : undefined
      return { ok: true, target: uiMatch ?? firstMatch }
    }
  }
  const screenGrant = granted.find(target => parseScreenScope(target)?.kind === 'primary')
    ?? granted.find(target => parseScreenScope(target) !== undefined)
  if (screenGrant !== undefined) return { ok: true, target: screenGrant }
  return { ok: false, reason: 'requires_control_review' }
}

/**
 * Tier-1 `< 50 ms` zero-LLM click against an already-consented foreground window using cached Windows UIA/OCR.
 * Returns `{ delegate: true }` strictly when no input was dispatched so callers fall back seamlessly.
 */
export async function dispatchDirectNamedTargetClick(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  request: SkydiveReflexTargetRequest,
): Promise<SkydiveDirectActionResult> {
  if (deps.isHeld(sessionId) || deps.isUnavailable(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_stopped' }
  }
  const activeTarget = resolveActiveReflexTarget(deps.consent, deps.captureStore, sessionId)
  if (!activeTarget.ok) {
    return { handled: false, delegate: true, reason: activeTarget.reason }
  }
  const target = activeTarget.target
  if ((deps.platform ?? process.platform) !== 'win32') {
    return { handled: false, delegate: true, reason: 'requires_control_review' }
  }
  if (deps.redirector.hasUnsettled?.(sessionId) ?? deps.redirector.isInFlight(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_busy' }
  }
  const perception = readCachedPerception(deps.captureStore, sessionId, target, (deps.now ?? Date.now)())
  if (!perception || (!perception.uiElements && !perception.ocrLines)) {
    return { handled: false, delegate: true, reason: 'stale_cache' }
  }
  if (isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
    return { handled: false, delegate: false, reason: 'blocked_command_surface' }
  }
  const resolved = resolveUniqueNamedTarget({
    targetLabel: request.targetLabel,
    rawTarget: target,
    geometry: perception.geometry,
    allowR2: false,
    ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
    ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
    ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
    ...(perception.processName ? { processName: perception.processName } : {}),
  })
  if (!resolved.ok) {
    return { handled: false, delegate: true, reason: resolved.reason }
  }
  const action: ObservationAction = request.doubleClick === true
    ? { kind: 'double_click', target, x: resolved.point.x, y: resolved.point.y, button: 'left', coordinateSpace: 'screen' }
    : { kind: 'click', target, x: resolved.point.x, y: resolved.point.y, button: request.button ?? 'left', coordinateSpace: 'screen' }
  return runVerifiedForegroundAction(deps, sessionId, target, action, action.kind, {
    point: resolved.point,
    snappedTo: resolved.label,
    source: 'voice-reflex',
  })
}

/**
 * Tier-2 single-brain fast action directly executed from a live H.264/WebRTC model tool call
 * (`skydive_fast_action`) with 40 px magnetic UIA/OCR center-snapping and instant Win32 execution.
 */
export async function dispatchOmniFastAction(
  deps: SkydiveDirectReflexDeps,
  sessionId: SessionId,
  request: SkydiveOmniFastActionRequest,
): Promise<SkydiveDirectActionResult> {
  if (deps.isUnavailable(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_stopped' }
  }

  if (request.action === 'annotate') {
    if (typeof request.x !== 'number' || !Number.isFinite(request.x) || request.x < 0 || request.x > 1000
      || typeof request.y !== 'number' || !Number.isFinite(request.y) || request.y < 0 || request.y > 1000) {
      return { handled: false, delegate: true, reason: 'invalid_coordinates' }
    }
    if ((request.fromX !== undefined && (typeof request.fromX !== 'number' || !Number.isFinite(request.fromX) || request.fromX < 0 || request.fromX > 1000))
      || (request.fromY !== undefined && (typeof request.fromY !== 'number' || !Number.isFinite(request.fromY) || request.fromY < 0 || request.fromY > 1000))) {
      return { handled: false, delegate: true, reason: 'invalid_coordinates' }
    }
    const target = deps.consent.activeTargets(sessionId, 'control')[0]
      ?? deps.consent.activeTargets(sessionId, 'observe')[0]
    if (!target) return { handled: false, delegate: true, reason: 'no_control_consent' }
    const targetKey = normalizeObservationTarget(target).key
    const geometry = deps.captureStore.getGeometry(sessionId, 'screen') ?? deps.captureStore.getGeometry(sessionId, targetKey)
    const width = geometry?.cropWidth && geometry.cropWidth > 0 ? geometry.cropWidth : FALLBACK_ANNOTATE_WIDTH
    const height = geometry?.cropHeight && geometry.cropHeight > 0 ? geometry.cropHeight : FALLBACK_ANNOTATE_HEIGHT
    const left = geometry?.captureLeft ?? 0
    const top = geometry?.captureTop ?? 0
    const screenX = Math.round(left + (request.x / 1000) * width)
    const screenY = Math.round(top + (request.y / 1000) * height)
    const fromX = request.fromX !== undefined ? Math.round(left + (request.fromX / 1000) * width) : undefined
    const fromY = request.fromY !== undefined ? Math.round(top + (request.fromY / 1000) * height) : undefined
    const built = buildAnnotationCoDriveEvent({
      sessionId,
      args: {
        x: screenX,
        y: screenY,
        ...(fromX === undefined ? {} : { from_x: fromX }),
        ...(fromY === undefined ? {} : { from_y: fromY }),
        ...(request.annotationShape ? { annotation_shape: request.annotationShape } : {}),
        ...(request.annotationNote ? { annotation_note: request.annotationNote } : {}),
        ...(request.annotationStep === undefined ? {} : { annotation_step: request.annotationStep }),
        ...(request.annotationAccent ? { annotation_accent: request.annotationAccent } : {}),
      },
    })
    deps.publishCoDrive?.(built.event)
    return { handled: true, delegate: false, performed: 'annotate', point: built.point }
  }

  if (deps.isHeld(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_stopped' }
  }
  const activeTarget = resolveActiveReflexTarget(deps.consent, deps.captureStore, sessionId)
  if (!activeTarget.ok) {
    return { handled: false, delegate: true, reason: activeTarget.reason }
  }
  const target = activeTarget.target
  if ((deps.platform ?? process.platform) !== 'win32') {
    return { handled: false, delegate: true, reason: 'requires_control_review' }
  }
  if (deps.redirector.hasUnsettled?.(sessionId) ?? deps.redirector.isInFlight(sessionId)) {
    return { handled: false, delegate: false, reason: 'control_busy' }
  }

  if (request.action === 'scroll') {
    const fgWin = deps.captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
    if (isCommandSurfaceTarget(target, fgWin?.title, fgWin?.processName) || isCommandSurfaceText(fgWin?.exePath)) {
      return { handled: false, delegate: false, reason: 'blocked_command_surface' }
    }
    const deltaY = request.deltaY
    if (typeof deltaY !== 'number' || !Number.isInteger(deltaY) || deltaY === 0 || Math.abs(deltaY) > 12) {
      return { handled: false, delegate: true, reason: 'invalid_scroll' }
    }
    return runVerifiedForegroundAction(deps, sessionId, target, { kind: 'scroll', target, deltaY }, 'scroll', { source: 'omni' })
  }

  if (typeof request.x !== 'number' || !Number.isFinite(request.x) || request.x < 0 || request.x > 1000
    || typeof request.y !== 'number' || !Number.isFinite(request.y) || request.y < 0 || request.y > 1000) {
    return { handled: false, delegate: true, reason: 'invalid_coordinates' }
  }
  const perception = readCachedPerception(deps.captureStore, sessionId, target, (deps.now ?? Date.now)())
  if (!perception) {
    return { handled: false, delegate: true, reason: 'stale_cache' }
  }
  if (isCommandSurfaceTarget(target, perception.windowTitle, perception.processName)) {
    return { handled: false, delegate: false, reason: 'blocked_command_surface' }
  }
  if (!perception.uiElements && !perception.ocrLines) {
    return { handled: false, delegate: true, reason: 'no_perception_guard' }
  }
  const snapped = snapNormPointToUiTarget({
    normX: request.x,
    normY: request.y,
    rawTarget: target,
    allowR2: false,
    ...(request.targetName ? { targetName: request.targetName } : {}),
    geometry: perception.geometry,
    ...(perception.projectionGeometry ? { projectionGeometry: perception.projectionGeometry } : {}),
    ...(perception.uiElements ? { uiElements: perception.uiElements } : {}),
    ...(perception.ocrLines ? { ocrLines: perception.ocrLines } : {}),
    ...(perception.windowTitle ? { windowTitle: perception.windowTitle } : {}),
    ...(perception.processName ? { processName: perception.processName } : {}),
  })
  if (!snapped.ok) {
    return { handled: false, delegate: true, reason: snapped.reason }
  }

  const action: ObservationAction = request.action === 'double_click'
    ? { kind: 'double_click', target, x: snapped.point.x, y: snapped.point.y, button: 'left', coordinateSpace: 'screen' }
    : {
      kind: 'click',
      target,
      x: snapped.point.x,
      y: snapped.point.y,
      button: request.action === 'right_click' ? 'right' : 'left',
      coordinateSpace: 'screen',
    }
  return runVerifiedForegroundAction(deps, sessionId, target, action, action.kind, {
    point: snapped.point,
    ...(snapped.snappedTo ? { snappedTo: snapped.snappedTo } : {}),
    source: 'omni',
  })
}

/**
 * Create a scoped runner wrapping direct Skydive Tier-1/Tier-2 dispatches with agent lookup,
 * read-only/dry-run guards, and standalone Ghost Spotlight CoDrive session lifecycle.
 */
export function createDirectSkydiveRunner(host: {
  readonly findAgent: (sessionId: SessionId) => { readonly isReadOnly: boolean; readonly isSkydiveTurn: () => boolean } | undefined
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly signal: AbortSignal
  readonly isDryRunDefault: () => boolean
  readonly isContinuousRunning: (sessionId: SessionId) => boolean
  readonly beginCoDrive: (sessionId: SessionId) => void
  readonly endCoDrive: (sessionId: SessionId) => void
  readonly baseDeps: Omit<SkydiveDirectReflexDeps, 'captureStore'>
}) {
  const execute = async (
    sid: SessionId,
    skipReadOnly: boolean,
    run: (deps: SkydiveDirectReflexDeps) => Promise<SkydiveDirectActionResult>,
  ): Promise<SkydiveDirectActionResult> => {
    const agent = host.findAgent(sid)
    const captureStore = host.getCaptureStore()
    if (!agent || !captureStore || host.signal.aborted) {
      return { handled: false, delegate: false, reason: 'control_stopped' }
    }
    if (!skipReadOnly && (host.isDryRunDefault() || agent.isReadOnly)) {
      return { handled: false, delegate: false, reason: 'read_only' }
    }
    const usesFastPlane = host.baseDeps.fastInput !== undefined && host.baseDeps.capabilities !== undefined
    const standalone = !usesFastPlane && !skipReadOnly && !agent.isSkydiveTurn() && !host.isContinuousRunning(sid)
    if (standalone) host.beginCoDrive(sid)
    try {
      return await run({ ...host.baseDeps, captureStore })
    } finally {
      if (standalone && !agent.isSkydiveTurn() && !host.baseDeps.redirector.isInFlight(sid)) {
        host.endCoDrive(sid)
      }
    }
  }
  const prewarm = (sid: SessionId): void => {
    if (host.baseDeps.capabilities !== undefined) {
      host.baseDeps.capabilities.prewarm(sid, {
        onInspected: (inspected) => {
          mirrorInspectedWindowToCaptureStore(host.getCaptureStore(), sid, inspected)
        },
      })
      return
    }
    prewarmDirectSkydivePerception({
      resolveBackend: host.baseDeps.resolveBackend,
      getCaptureStore: host.getCaptureStore,
      consent: host.baseDeps.consent,
      snapLiveVision: host.baseDeps.snapLiveVision,
      isUnavailable: host.baseDeps.isUnavailable,
      signal: host.signal,
    }, sid)
  }
  return Object.assign(execute, { prewarm })
}

/**
 * Mirror verified `LiveVisionStreamManager` window inspection geometry, window metadata, UI tree,
 * and raw PNG bytes into `ObservationCaptureStore` so Turn-1 direct reflex & Omni fast actions have
 * warm target perception before the first LLM tool turn.
 */
export function mirrorInspectedWindowToCaptureStore(
  captureStore: ObservationCaptureStore | undefined,
  sessionId: SessionId,
  inspected: ScreenInspectionResult,
): void {
  if (!captureStore) return
  const targetKey = normalizeObservationTarget(inspected.target).key
  if (inspected.captureGeometry) captureStore.setTargetGeometry(sessionId, targetKey, inspected.captureGeometry)
  if (inspected.activeWindow || (inspected.windows && inspected.windows.length > 0)) {
    captureStore.mergeLastWindows(sessionId, inspected.windows, inspected.activeWindow)
  }
  if (inspected.uiTree && inspected.uiTree.elements.length > 0) {
    captureStore.setSessionUiTree(sessionId, targetKey, inspected.target, inspected.uiTree, inspected.activeWindow, {
      ...(inspected.captureGeometry ? { lastScreenshotGeometry: inspected.captureGeometry } : {}),
    })
  }
  if (inspected.screenshotPng && inspected.screenshotPng.byteLength > 0
    && !captureStore.matchScreenshot(sessionId, targetKey, inspected.screenshotPng)) {
    captureStore.setLastScreenshot(sessionId, {
      png: inspected.screenshotPng, targetKey,
      ...(inspected.captureGeometry ? { geometry: inspected.captureGeometry } : {}),
      expiresAt: Date.now() + 60_000,
    })
  }
}

export function prewarmDirectSkydivePerception(deps: {
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly consent: Pick<ObservationConsentManager, 'activeTargets' | 'hasSessionGrant'>
  readonly snapLiveVision: (sessionId: SessionId) => void
  readonly isUnavailable: (sessionId: SessionId) => boolean
  readonly signal: AbortSignal
  readonly now?: () => number
}, sessionId: SessionId): void {
  if (deps.signal.aborted || deps.isUnavailable(sessionId)) return
  const backend: ObservationBackend & Partial<ExtendedObservationBackend> = deps.resolveBackend()
  try { backend.warmWorker?.() } catch (error: unknown) { reportObservationUnexpectedFallback('Skydive worker prewarm', error, 'process') }
  if (deps.consent.activeTargets(sessionId, 'control').length > 0 || deps.consent.activeTargets(sessionId, 'observe').length > 0) {
    deps.snapLiveVision(sessionId)
  }
  const captureStore = deps.getCaptureStore()
  if (!captureStore) return
  const activeTarget = resolveActiveReflexTarget(deps.consent, captureStore, sessionId)
  if (!activeTarget.ok) return
  const target = activeTarget.target
  const targetKey = normalizeObservationTarget(target).key
  const cachedUi = captureStore.getUiTree(sessionId)
  const cachedGeo = captureStore.getGeometry(sessionId, targetKey)
  const geoAge = cachedGeo ? (deps.now ?? Date.now)() - Date.parse(cachedGeo.capturedAt) : Number.POSITIVE_INFINITY
  if (cachedUi?.targetKey === targetKey && cachedUi.elementsById.size > 0
    && Number.isFinite(geoAge) && geoAge >= 0 && geoAge <= PREWARM_UI_CACHE_FRESH_MS) return
  const prewarmSignal = AbortSignal.any([deps.signal, AbortSignal.timeout(PREWARM_UI_TIMEOUT_MS)])
  void backend.inspectScreen({ target, includeScreenshot: false, includeUiTree: true }, prewarmSignal)
    .then((inspected) => {
      if (deps.signal.aborted || deps.isUnavailable(sessionId) || !deps.consent.hasSessionGrant(sessionId, 'control', target)) return
      if (normalizeObservationTarget(inspected.target).key !== targetKey) return
      mirrorInspectedWindowToCaptureStore(captureStore, sessionId, inspected)
    })
    .catch((error: unknown) => {
      if (!deps.signal.aborted) reportObservationUnexpectedFallback('Skydive UIA prewarm', error, 'process')
    })
}
