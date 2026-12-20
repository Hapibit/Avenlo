/**
 * Lightweight pre-action and post-inspection security helpers ensuring Skydive visual loops
 * (`include_ui_tree=false`, `imageCapable=true`, and fused post-action frames) never bypass
 * `R2` high-risk confirmation or password-field focus/pointer guards.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-security
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, MAX_CUA_ELEMENTS } from './backend.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined, runWithAbortSignal } from './internal-utils.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  buildCachedWindowIdentity,
  ocrLineToUiElement,
  scopeScreenInspection,
  type CachedFallbackWindowMeta,
  type CachedUiTreeEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  ObservationAction,
  ObservationAtomicAction,
  ObservationBackend,
  ObservedWindow,
  OcrTextLine,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import { ObservationError } from './types.ts'
import { assertSignalNotAborted, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Relaxed timeout in milliseconds for asynchronous background UIA security scans started right after screenshots. */
export const SKYDIVE_BACKGROUND_UI_SCAN_TIMEOUT_MS = 1_800

/** Per-session in-flight background UIA security scan record hosted on the guard store instance. */
export interface PendingBackgroundUiScan {
  readonly epoch: number
  readonly controller: AbortController
  readonly promise: Promise<void>
}

function bgScanKey(sessionId: SessionId, targetKey: string): string {
  return `${sessionId}\0${targetKey}`
}

/** Abort and drop any in-flight background UIA security scans for `sessionId` (called on clicks or resets). */
export function cancelBackgroundSecurityUiScans(guardStore: SkydiveSecurityGuardSink, sessionId: SessionId): void {
  guardStore.cancelPendingBgUiScans?.(sessionId)
}

const COMMAND_SURFACE_TARGET_RE = new RegExp(
  '(?:^|[\\s\\\\/:：()\\[\\]{}"\'`“”‘’「」『』【】—–-])'
  + '(?:cmd|powershell|pwsh|powershell_ise|windowsterminal|conhost|openconsole|wt|wsl|bash|mintty)(?:\\.exe)?'
  + '(?:$|[\\s:：()\\[\\]{}"\'`“”‘’「」『』【】—–-])'
  + '|\\b(?:command\\s+prompt|windows\\s+terminal|windows\\s+powershell)\\b'
  + '|命令提示符'
  + '|^(?:管理员\\s*[:：]\\s*)?(?:运行|run|终端|terminal)(?:$|[\\s()（）:：—–-])',
  'iu',
)

/** Single shared predicate blocking Skydive fast-path input on command-line/Run surfaces. */
export function isCommandSurfaceTarget(text: string | undefined): boolean {
  const trimmed = text?.trim()
  return trimmed !== undefined && trimmed.length > 0 && COMMAND_SURFACE_TARGET_RE.test(trimmed)
}

/** Minimal debug logger surface accepted by Skydive security probes. */
export interface SkydiveSecurityLogger {
  debug(message: string, ...args: unknown[]): void
}

const PASSWORD_FOCUS_TEXT_RE = /\b(?:password|passcode|passphrase|pin|pwd)\b|密码|口令|密保|支付密码|确认密码/iu
const R2_ACTIVATION_KEY_RE = /^(?:enter|return|space)$/iu

/** Minimum guard-store interface required by Skydive security helpers (breaks circular imports cleanly). */
export interface SkydiveSecurityGuardSink {
  recordSessionR2SemanticGuards(options: {
    readonly sessionId: SessionId
    readonly targetKey: string
    readonly targetLabel: string
    readonly elements: readonly UiElementNode[]
    readonly fallbackWindow?: CachedFallbackWindowMeta
    readonly uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>
    readonly lastScreenshotGeometry?: CaptureGeometry
    readonly mergeExisting?: boolean
  }): void
  recordSessionPasswordGuards(sessionId: SessionId, entry: CachedUiTreeEntry, replaceForWindow?: boolean): void
  clearPasswordGuardsForWindow?(
    sessionId: SessionId,
    targetKey: string,
    targetLabel: string,
    uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>,
    fallbackWindow?: CachedFallbackWindowMeta,
  ): void
  markObservedWithoutUiTree?(
    sessionId: SessionId,
    targetKey: string,
    hasUiTree: boolean,
    options?: { readonly preserveCoverage?: boolean },
  ): void
  markSecurityUiScanned?(sessionId: SessionId, targetKey: string, activeWindowId?: string): void
  hasSecurityUiCoverage?(
    captureStore: ObservationCaptureStore,
    sessionId: SessionId,
    targetKey: string,
    activeWindowId?: string,
  ): boolean
  hasFocusedPasswordGuard?(captureStore: ObservationCaptureStore, sessionId: SessionId): boolean
  securityScanEpoch?(sessionId: SessionId): number
  securityGeneration?(sessionId: SessionId): number
  invalidateAllSecurityUiScans?(sessionId: SessionId): void
  getPendingBgUiScan?(key: string): PendingBackgroundUiScan | undefined
  setPendingBgUiScan?(key: string, scan: PendingBackgroundUiScan): void
  deletePendingBgUiScan?(key: string, controller?: AbortController): void
  cancelPendingBgUiScans?(sessionId?: SessionId): void
  wasObservedWithoutUiTree?(sessionId: SessionId, targetKey: string): boolean
}

function sanitizeSecurityError(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''
    return `${error.name}${code}`
  }
  return typeof error
}

function parseProbeProcessName(activeWindow: string | undefined): string | undefined {
  if (activeWindow === undefined) return undefined
  const match = /^\[([A-Za-z0-9][A-Za-z0-9._-]{0,63})\](?:\s+|$)/u.exec(activeWindow.trim())
  const raw = match?.[1]?.trim()
  return raw !== undefined && raw.length > 0 ? raw : undefined
}

/**
 * Derive a lightweight, stable active window identifier for `(sessionId, targetKey, activeWindowId)`
 * security UIA scan caching without triggering an extra UIA tree crawl.
 * @param options - Capture store, state registry, target metadata, and optional probe/window snapshots.
 * @returns Stable window identity key string (never empty).
 */
export function resolveSecurityWindowIdentity(options: {
  readonly captureStore?: ObservationCaptureStore
  readonly states?: ObservationStateRegistry
  readonly sessionId: SessionId
  readonly targetKey: string
  readonly targetLabel: string
  readonly observedWindow?: CachedFallbackWindowMeta | ObservedWindow
  readonly uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId'>
  readonly focusedProbe?: FocusedElementProbe | null
}): string {
  const { captureStore, states, sessionId, targetKey, targetLabel, observedWindow, uiTreeMeta, focusedProbe } = options
  const isScreen = targetKey === 'screen' || parseScreenScope(targetLabel) !== undefined
  let pid = 0
  let windowId: string | undefined
  let processName = ''

  if (observedWindow !== undefined) {
    pid = observedWindow.id
    windowId = observedWindow.windowId
    processName = observedWindow.processName
  } else if (uiTreeMeta !== undefined) {
    pid = uiTreeMeta.pid
    windowId = uiTreeMeta.windowId
    processName = uiTreeMeta.processName
  } else if (captureStore !== undefined) {
    const lastWindows = captureStore.getLastWindows(sessionId)
    const stateWin = states?.current(sessionId)?.activeWindow
    let matched: ObservedWindow | undefined
    if (isScreen) {
      matched = lastWindows.find(w => w.isForeground === true) ?? stateWin ?? lastWindows[0]
    } else {
      try {
        const candidates = filterTargetWindows(lastWindows, targetLabel)
        matched = candidates.find(w => w.isForeground === true) ?? candidates[0]
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('skydive-security filterTargetWindows failed', sanitizeSecurityError(error))
        matched = undefined
      }
      if (matched === undefined && stateWin !== undefined) {
        try {
          if (filterTargetWindows([stateWin], targetLabel).length > 0) matched = stateWin
        } catch (error: unknown) {
          reportObservationUnexpectedFallback('skydive-security filterTargetWindows stateWin failed', sanitizeSecurityError(error))
          matched = undefined
        }
      }
    }
    if (matched !== undefined) {
      pid = matched.id
      windowId = matched.windowId
      processName = matched.processName
    } else {
      const tree = captureStore.getUiTree(sessionId)
      if (tree !== undefined && tree.targetKey === targetKey) {
        pid = tree.windowHandle?.pid ?? tree.windowIdentity?.pid ?? 0
        windowId = tree.windowHandle?.windowId
        processName = tree.windowHandle?.processName ?? tree.windowIdentity?.processName ?? ''
      }
    }
  }

  const probeProc = parseProbeProcessName(focusedProbe?.activeWindow)
  if (
    isScreen
    && probeProc !== undefined
    && processName.length > 0
    && normalizeProcessKey(probeProc) !== normalizeProcessKey(processName)
  ) {
    return `probe:${collapseTargetWhitespace(focusedProbe?.activeWindow ?? '').toLowerCase()}`
  }

  if (windowId !== undefined && windowId.length > 0) {
    return `win:${String(pid)}:${windowId}`
  }
  const geom = captureStore?.getGeometry(sessionId, targetKey)
  if (geom?.hwnd !== undefined && geom.hwnd > 0) {
    return `hwnd:${String(geom.pid ?? pid)}:${String(geom.hwnd)}`
  }
  if (pid > 0 || processName.length > 0) {
    return `pid:${String(pid)}:${normalizeProcessKey(processName)}`
  }
  if (probeProc !== undefined) {
    return `probe:${normalizeProcessKey(probeProc)}`
  }
  return 'unknown'
}

/**
 * Determine whether a live focus probe indicates an active password/secret field.
 * @param probe - Lightweight foreground/focus probe snapshot.
 * @returns `true` when Win32 `ES_PASSWORD` style or sanitized focus descriptor indicates a password field.
 */
export function isFocusedPasswordProbe(probe: FocusedElementProbe | null | undefined): boolean {
  if (probe === null || probe === undefined) return false
  if (probe.isPassword === true) return true
  return probe.focusedElement !== undefined && PASSWORD_FOCUS_TEXT_RE.test(probe.focusedElement)
}

/**
 * Determine whether a raw action can type into, submit, or trigger shortcuts on a focused password input.
 * @param actionKind - Raw action name.
 * @returns `true` when focused-password checks must run.
 */
export function isFocusPasswordProtectedAction(actionKind: string): boolean {
  return actionKind === 'type_text'
    || actionKind === 'press_key'
    || actionKind === 'hotkey'
    || actionKind === 'set_value'
    || actionKind === 'invoke_element'
}

/**
 * Determine whether a raw step can trigger a focused `R2` control via keyboard activation (`Enter` / `Space` / `hotkey`).
 * @param raw - Raw step parameters.
 * @returns `true` when focused `R2` semantic elements should be matched during risk classification.
 */
export function isActivationKeyAction(raw: RawActionInput): boolean {
  if (raw.action === 'hotkey') return true
  if (raw.action !== 'press_key' || typeof raw.key !== 'string') return false
  const trimmed = raw.key.trim()
  return trimmed === ' ' || R2_ACTIVATION_KEY_RE.test(trimmed)
}

function clampCoord(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function ocrLineToScreenGuardElement(line: OcrTextLine, geometry?: CaptureGeometry): UiElementNode {
  const base = ocrLineToUiElement(line)
  if (
    geometry === undefined
    || geometry.outputWidth <= 0
    || geometry.outputHeight <= 0
    || geometry.cropWidth <= 0
    || geometry.cropHeight <= 0
  ) {
    return base
  }
  const { x, y, w, h } = line.bounds
  const fitsImageSpace = x >= 0 && y >= 0 && x + w <= geometry.outputWidth + 1 && y + h <= geometry.outputHeight + 1
  if (!fitsImageSpace) return base
  const left = geometry.captureLeft + Math.round((clampCoord(x, 0, geometry.outputWidth) / geometry.outputWidth) * geometry.cropWidth)
  const top = geometry.captureTop + Math.round((clampCoord(y, 0, geometry.outputHeight) / geometry.outputHeight) * geometry.cropHeight)
  const rightX = clampCoord(x + w, 0, geometry.outputWidth)
  const bottomY = clampCoord(y + h, 0, geometry.outputHeight)
  const right = geometry.captureLeft + Math.round((rightX / geometry.outputWidth) * geometry.cropWidth)
  const bottom = geometry.captureTop + Math.round((bottomY / geometry.outputHeight) * geometry.cropHeight)
  const mappedW = Math.max(1, right - left)
  const mappedH = Math.max(1, bottom - top)
  return {
    ...base,
    bounds: { x: left, y: top, w: mappedW, h: mappedH },
    center: { x: left + Math.floor(mappedW / 2), y: top + Math.floor(mappedH / 2) },
  }
}

function buildSyntheticPasswordGuardEntry(options: {
  readonly targetKey: string
  readonly targetLabel: string
  readonly sanitizedTree: UiTreeSnapshot
  readonly fallbackWindow?: CachedFallbackWindowMeta
  readonly captureGeometry?: CaptureGeometry
}): CachedUiTreeEntry | undefined {
  const { targetKey, targetLabel, sanitizedTree, fallbackWindow, captureGeometry } = options
  const elementsById = new Map<string, UiElementNode>()
  for (const el of sanitizedTree.elements) {
    if (el.isPassword === true) {
      elementsById.set(el.id, el)
    }
  }
  if (elementsById.size === 0) return undefined
  const { windowHandle, windowIdentity } = buildCachedWindowIdentity(sanitizedTree, fallbackWindow)
  return {
    targetKey,
    targetLabel,
    elementsById,
    ...pickDefined({
      windowHandle,
      snapshotId: sanitizedTree.snapshotId,
      windowIdentity,
      lastScreenshotGeometry: captureGeometry,
    }),
  }
}

function matchesWindow(tree: UiTreeSnapshot, win?: CachedFallbackWindowMeta, geometry?: CaptureGeometry): boolean {
  const pid = tree.pid || win?.id
  const handle = tree.windowId ?? win?.windowId
  return !!pid && pid > 0 && (!win?.id || win.id === pid)
    && (!win?.windowId || win.windowId === handle)
    && (!geometry?.pid || geometry.pid === pid)
    && (!geometry?.hwnd || String(geometry.hwnd) === handle)
}

/**
 * Record `R2` semantic bounds and password-field guards from every inspection or fused post-action screenshot,
 * even when `include_ui_tree=false` or `imageCapable=true`.
 * @param options - Guard store, inspection artifacts, OCR lines, and target metadata.
 */
export function recordInspectionSecurityGuards(options: {
  readonly guardStore: SkydiveSecurityGuardSink
  readonly sessionId: SessionId
  readonly targetKey: string
  readonly targetLabel: string
  readonly sanitizedTree?: UiTreeSnapshot
  readonly scopedUiTree?: UiTreeSnapshot
  readonly storedEntry?: CachedUiTreeEntry
  readonly targetMismatch: boolean
  readonly ocrLines?: readonly OcrTextLine[]
  readonly activeWindow?: CachedFallbackWindowMeta
  readonly captureGeometry?: CaptureGeometry
  readonly hasUiQuery?: boolean
  readonly activeWindowId?: string
  readonly preserveSecurityCoverage?: boolean
}): void {
  const {
    guardStore,
    sessionId,
    targetKey,
    targetLabel,
    sanitizedTree,
    scopedUiTree,
    storedEntry,
    targetMismatch,
    ocrLines,
    activeWindow,
    captureGeometry,
    hasUiQuery = false,
    activeWindowId,
    preserveSecurityCoverage = false,
  } = options

  if (targetMismatch || (sanitizedTree && !matchesWindow(sanitizedTree, activeWindow, captureGeometry))) {
    guardStore.markObservedWithoutUiTree?.(sessionId, targetKey, false)
    return
  }
  const r2CandidateElements: UiElementNode[] = []
  const ocrPasswordElements = new Map<string, UiElementNode>()
  if (sanitizedTree !== undefined) {
    r2CandidateElements.push(...sanitizedTree.elements)
  }
  if (scopedUiTree !== undefined && scopedUiTree !== sanitizedTree) {
    r2CandidateElements.push(...scopedUiTree.elements)
  }
  if (ocrLines !== undefined && ocrLines.length > 0) {
    for (const line of ocrLines) {
      const mapped = ocrLineToScreenGuardElement(line, captureGeometry)
      r2CandidateElements.push(mapped)
      if (PASSWORD_FOCUS_TEXT_RE.test(mapped.name)) {
        ocrPasswordElements.set(mapped.id, { ...mapped, isPassword: true })
      }
    }
  }

  const uiTreeMeta = scopedUiTree ?? sanitizedTree
  const complete = !hasUiQuery && sanitizedTree !== undefined
    && !sanitizedTree.truncated && sanitizedTree.omittedReason === undefined
  guardStore.recordSessionR2SemanticGuards({
    sessionId,
    targetKey,
    targetLabel,
    elements: r2CandidateElements,
    ...pickDefined({
      fallbackWindow: activeWindow,
      uiTreeMeta,
      lastScreenshotGeometry: captureGeometry,
    }),
    mergeExisting: !complete || scopedUiTree === undefined,
  })

  if (storedEntry !== undefined) {
    guardStore.recordSessionPasswordGuards(sessionId, storedEntry, complete)
  } else if (sanitizedTree !== undefined) {
    const synthetic = buildSyntheticPasswordGuardEntry({
      targetKey,
      targetLabel,
      sanitizedTree,
      ...pickDefined({ fallbackWindow: activeWindow, captureGeometry }),
    })
    if (synthetic !== undefined) {
      guardStore.recordSessionPasswordGuards(sessionId, synthetic, complete)
    } else if (complete) {
      guardStore.clearPasswordGuardsForWindow?.(sessionId, targetKey, targetLabel, uiTreeMeta, activeWindow)
    }
  }
  if (ocrPasswordElements.size > 0) {
    const { windowHandle, windowIdentity } = buildCachedWindowIdentity(uiTreeMeta, activeWindow)
    guardStore.recordSessionPasswordGuards(sessionId, {
      targetKey,
      targetLabel,
      elementsById: ocrPasswordElements,
      ...pickDefined({
        windowHandle,
        windowIdentity,
        lastScreenshotGeometry: captureGeometry,
      }),
    }, false)
  }

  if (complete) {
    const resolvedWindowId = activeWindowId ?? resolveSecurityWindowIdentity({
      sessionId,
      targetKey,
      targetLabel,
      ...pickDefined({ observedWindow: activeWindow, uiTreeMeta }),
    })
    guardStore.markSecurityUiScanned?.(sessionId, targetKey, resolvedWindowId)
  } else {
    guardStore.markObservedWithoutUiTree?.(
      sessionId,
      targetKey,
      false,
      preserveSecurityCoverage ? { preserveCoverage: true } : undefined,
    )
  }
}

function stepNeedsFocusProbe(step: ObservationAtomicAction): boolean {
  return step.kind === 'type_text'
    || step.kind === 'press_key'
    || step.kind === 'hotkey'
    || step.kind === 'set_value'
    || step.kind === 'invoke_element'
}

/**
 * Check whether an atomic control step can shift OS keyboard focus onto another control.
 * @param step - Executed atomic control action.
 * @returns `true` when subsequent keyboard steps should re-probe focus before dispatch.
 */
export function stepMayChangeFocus(step: ObservationAtomicAction): boolean {
  return step.kind === 'click'
    || step.kind === 'double_click'
    || step.kind === 'triple_click'
    || step.kind === 'drag'
    || step.kind === 'press_key'
    || step.kind === 'hotkey'
    || step.kind === 'scroll'
}

/**
 * Re-probe the active OS focused element mid-batch before keyboard actions so focus transitions
 * into a Win32 password input (`ES_PASSWORD` / `isPassword=true`) cannot bypass password guards.
 * @param backend - Active observation backend.
 * @param targetLabel - Normalized/requested observation target label.
 * @param step - Upcoming atomic step in the batch.
 * @param signal - Combined cancellation signal.
 */
export async function assertMidBatchFocusedNotPassword(
  backend: ObservationBackend,
  targetLabel: string,
  step: ObservationAtomicAction,
  signal: AbortSignal,
  logger?: SkydiveSecurityLogger,
): Promise<void> {
  if (backend.probeFocusedElement === undefined || !stepNeedsFocusProbe(step)) return
  let probe: FocusedElementProbe | null | undefined
  try {
    probe = await backend.probeFocusedElement({ target: targetLabel }, signal)
  } catch (error: unknown) {
    assertSignalNotAborted(signal)
    if (logger !== undefined) {
      logger.debug('skydive-security: mid-batch focus probe failed: %s', error instanceof Error ? error.message : String(error))
    } else {
      reportObservationUnexpectedFallback('skydive mid-batch focus probe failed', error, 'policy')
    }
  }
  assertSignalNotAborted(signal)
  if (isFocusedPasswordProbe(probe)) {
    throw new ObservationError(
      'CONTROL_DENIED',
      `observation: 批量执行期间焦点已移入密码输入框（isPassword=true），已阻止后续 ${step.kind} 操作`,
    )
  }
}

/**
 * Start a deduplicated background UIA security scan immediately after a screenshot so the next click
 * hits warm `guardStore` coverage instead of blocking or timing out on a cold synchronous scan.
 */
export function scheduleBackgroundSecurityUiScan(options: {
  readonly backend: ObservationBackend
  readonly captureStore: ObservationCaptureStore
  readonly guardStore: SkydiveSecurityGuardSink
  readonly states?: ObservationStateRegistry
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly signal: AbortSignal
  readonly onScanned?: (sessionId: SessionId, targetLabel: string) => void
  readonly logger?: SkydiveSecurityLogger
}): void {
  const { backend, captureStore, guardStore, states, sessionId, targetLabel, signal, onScanned, logger } = options
  if (signal.aborted || guardStore.setPendingBgUiScan === undefined) return
  const targetKey = normalizeObservationTarget(targetLabel).key
  const key = bgScanKey(sessionId, targetKey)
  const epoch = guardStore.securityScanEpoch?.(sessionId) ?? 0
  const existing = guardStore.getPendingBgUiScan?.(key)
  if (existing !== undefined) {
    if (existing.epoch === epoch && !existing.controller.signal.aborted) return
    existing.controller.abort(new Error('background UIA security scan superseded'))
    guardStore.deletePendingBgUiScan?.(key, existing.controller)
  }

  const controller = new AbortController()
  const timeoutTimer = setTimeout(() => {
    controller.abort(new Error(`background UIA security scan timed out after ${String(SKYDIVE_BACKGROUND_UI_SCAN_TIMEOUT_MS)}ms`))
  }, SKYDIVE_BACKGROUND_UI_SCAN_TIMEOUT_MS)
  timeoutTimer.unref()
  const scanSignal = AbortSignal.any([signal, controller.signal])
  const isScreen = parseScreenScope(targetLabel) !== undefined

  const promise = runWithAbortSignal(scanSignal, () =>
    backend.inspectScreen({ target: targetLabel, includeScreenshot: false, includeUiTree: true }, scanSignal),
  ).then((inspection) => {
    if (scanSignal.aborted || (guardStore.securityScanEpoch?.(sessionId) ?? 0) !== epoch) return
    const windows: readonly ObservedWindow[] = Array.isArray(inspection.windows) ? inspection.windows : []
    const scoped = scopeScreenInspection({
      targetLabel,
      includeUiTree: false,
      normalizedUiQuery: undefined,
      inspection,
    })
    const scannedWindow = scoped.scopedActiveWindow ?? (isScreen
      ? windows.find(win => win.isForeground) ?? windows[0] : undefined)
    const geometry = captureStore.getGeometry(sessionId, targetKey)
    const tree = scoped.sanitizedTree
    if (!tree || !Array.isArray(inspection.uiTree?.elements)
      || scoped.targetMismatch || normalizeObservationTarget(inspection.target).key !== targetKey
      || !matchesWindow(tree, scannedWindow, geometry) || !matchesWindow(tree, inspection.activeWindow, inspection.captureGeometry)) {
      return
    }
    const scannedWindowId = resolveSecurityWindowIdentity({
      captureStore,
      ...(states === undefined ? {} : { states }),
      sessionId,
      targetKey,
      targetLabel,
      ...pickDefined({
        observedWindow: scannedWindow,
        uiTreeMeta: tree,
      }),
    })
    if (windows.length > 0 || inspection.activeWindow !== undefined) {
      captureStore.mergeLastWindows(sessionId, windows, inspection.activeWindow)
    }
    recordInspectionSecurityGuards({
      guardStore,
      sessionId,
      targetKey,
      targetLabel,
      activeWindowId: scannedWindowId,
      ...pickDefined({
        sanitizedTree: inspection.securityUiOverflow?.length
          ? {
            ...tree,
            elements: tree.elements.concat(inspection.securityUiOverflow.slice(0, Math.max(0, MAX_CUA_ELEMENTS - tree.elements.length))),
            truncated: inspection.securityUiComplete === true ? false : true,
          }
          : tree,
        ocrLines: inspection.ocrLines,
        activeWindow: scannedWindow,
        captureGeometry: inspection.captureGeometry ?? geometry,
      }),
      targetMismatch: scoped.targetMismatch,
      hasUiQuery: false,
    })
    onScanned?.(sessionId, targetLabel)
  }).catch((error: unknown) => {
    if (!signal.aborted && !controller.signal.aborted) {
      logger?.debug('skydive-security: background UIA pre-scan failed: %s', error instanceof Error ? error.message : String(error))
    }
  }).finally(() => {
    clearTimeout(timeoutTimer)
    guardStore.deletePendingBgUiScan?.(key, controller)
  })

  guardStore.setPendingBgUiScan(key, { epoch, controller, promise })
}

/**
 * Perform zero-wait pure focus password-field checks prior to keyboard/value input dispatch.
 * Never performs blocking UIA tree scans or rejects normal apps on UIA timeout/degraded/HWND mismatch.
 * @param options - Backend, stores, parsed preliminary action, and cancellation signal.
 * @returns Optional live {@link FocusedElementProbe} collected before dispatch.
 */
export async function runPreActionSecurityChecks(options: {
  readonly backend: ObservationBackend
  readonly captureStore: ObservationCaptureStore
  readonly guardStore: SkydiveSecurityGuardSink
  readonly states: ObservationStateRegistry
  readonly sessionId: SessionId
  readonly targetLabel: string
  readonly preliminary: ObservationAction
  readonly skydive: boolean
  readonly signal: AbortSignal
  readonly logger?: SkydiveSecurityLogger
}): Promise<{ readonly focusedProbe?: FocusedElementProbe | null }> {
  const { backend, captureStore, guardStore, sessionId, targetLabel, preliminary, signal, logger } = options
  const steps: readonly ObservationAtomicAction[] = preliminary.kind === 'batch' ? preliminary.steps : [preliminary]
  const firstProtected = steps.find(stepNeedsFocusProbe)
  if (firstProtected === undefined) return {}

  if (guardStore.hasFocusedPasswordGuard?.(captureStore, sessionId) === true) {
    throw new ObservationError(
      'CONTROL_DENIED',
      `observation: 当前焦点位于密码输入框（isPassword=true），禁止执行 ${firstProtected.kind} 操作`,
    )
  }

  let focusedProbe: FocusedElementProbe | null | undefined
  if (backend.probeFocusedElement !== undefined) {
    try {
      focusedProbe = await backend.probeFocusedElement({ target: targetLabel }, signal)
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (logger !== undefined) {
        logger.debug('skydive-security: pre-action focus probe failed: %s', error instanceof Error ? error.message : String(error))
      } else {
        reportObservationUnexpectedFallback('skydive pre-action focus probe failed', error, 'policy')
      }
    }
    assertSignalNotAborted(signal)
    if (isFocusedPasswordProbe(focusedProbe)) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: 当前焦点位于密码输入框（isPassword=true），禁止执行 ${firstProtected.kind} 操作`,
      )
    }
  }

  return focusedProbe === undefined ? {} : { focusedProbe }
}
