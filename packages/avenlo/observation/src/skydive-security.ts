/**
 * Lightweight background UIA scan coverage tracking for Skydive fast-path readiness.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-security
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, MAX_CUA_ELEMENTS } from './backend.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined, runWithAbortSignal } from './internal-utils.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  scopeScreenInspection,
  type CachedFallbackWindowMeta,
  type CachedUiTreeEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  ObservationBackend,
  ObservedWindow,
  OcrTextLine,
  UiTreeSnapshot,
} from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Relaxed timeout in milliseconds for asynchronous background UIA scans started right after screenshots. */
export const SKYDIVE_BACKGROUND_UI_SCAN_TIMEOUT_MS = 1_800

/** Per-session in-flight background UIA scan record hosted on the guard store instance. */
export interface PendingBackgroundUiScan {
  readonly epoch: number
  readonly controller: AbortController
  readonly promise: Promise<void>
}

function bgScanKey(sessionId: SessionId, targetKey: string): string {
  return `${sessionId}\0${targetKey}`
}

/** Abort and drop any in-flight background UIA scans for `sessionId` (called on clicks or resets). */
export function cancelBackgroundSecurityUiScans(guardStore: SkydiveSecurityGuardSink, sessionId: SessionId): void {
  guardStore.cancelPendingBgUiScans?.(sessionId)
}

/** Minimal debug logger surface accepted by Skydive scan probes. */
export interface SkydiveSecurityLogger {
  debug(message: string, ...args: unknown[]): void
}

/** Minimum store interface required by Skydive background scan helpers. */
export interface SkydiveSecurityGuardSink {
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
 * UIA scan caching without triggering an extra UIA tree crawl.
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

function matchesWindow(tree: UiTreeSnapshot, win?: CachedFallbackWindowMeta, geometry?: CaptureGeometry): boolean {
  const pid = tree.pid || win?.id
  const handle = tree.windowId ?? win?.windowId
  return !!pid && pid > 0 && (!win?.id || win.id === pid)
    && (!win?.windowId || win.windowId === handle)
    && (!geometry?.pid || geometry.pid === pid)
    && (!geometry?.hwnd || String(geometry.hwnd) === handle)
}

/** Update per-window UIA scan coverage after an inspection or fused post-action frame. */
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
    guardStore, sessionId, targetKey, targetLabel, sanitizedTree, scopedUiTree,
    targetMismatch, activeWindow, captureGeometry, hasUiQuery = false, activeWindowId,
    preserveSecurityCoverage = false,
  } = options

  if (targetMismatch || (sanitizedTree && !matchesWindow(sanitizedTree, activeWindow, captureGeometry))) {
    guardStore.markObservedWithoutUiTree?.(sessionId, targetKey, false)
    return
  }

  const uiTreeMeta = scopedUiTree ?? sanitizedTree
  const complete = !hasUiQuery && sanitizedTree !== undefined
    && !sanitizedTree.truncated && sanitizedTree.omittedReason === undefined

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

/** Start a deduplicated background UIA scan immediately after a screenshot to warm capability coverage. */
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
    existing.controller.abort(new Error('background UIA scan superseded'))
    guardStore.deletePendingBgUiScan?.(key, existing.controller)
  }

  const controller = new AbortController()
  const timeoutTimer = setTimeout(() => {
    controller.abort(new Error(`background UIA scan timed out after ${String(SKYDIVE_BACKGROUND_UI_SCAN_TIMEOUT_MS)}ms`))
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
      ...pickDefined({ observedWindow: scannedWindow, uiTreeMeta: tree }),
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
