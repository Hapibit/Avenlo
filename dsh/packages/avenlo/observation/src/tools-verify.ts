/**
 * Post-action differential verification, UI Automation element matching,
 * password/R2 guard enforcement, and risk-context builders for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { sameCaptureGeometry } from './capture-geometry-utils.ts'
import { filterTargetWindows, MAX_CUA_ELEMENTS } from './backend.ts'
import { classifyObservationRisk, normalizeObservationTarget, PASSWORD_GUARDED_ACTIONS } from './consent.ts'
import type { AuthorizeRiskContext } from './consent.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import {
  isActivationKeyAction,
  isFocusedPasswordProbe,
  isFocusPasswordProtectedAction,
  type PendingBackgroundUiScan,
} from './skydive-security.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  buildCachedWindowIdentity,
  type CachedFallbackWindowMeta,
  type CachedUiTreeEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import {
  doesCachedEntryMatchTarget,
  extractWindowMetaFromCachedEntry,
  isPointInsideBounds,
  isR2SemanticElement,
  nonEmptyGuardText,
  r2ElementDedupKey,
  resolvePasswordGuardScreenPoints,
  type ResolvedTargetWindowMeta,
} from './tools-verify-matchers.ts'
import {
  DIRTY_RECT_HASH_TIMEOUT_MS,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  resolvePostActionDiff,
  sampleActionBaseline,
  type ActionBaselineOptions,
  type ActionVerificationBaseline,
} from './tools-verify-roi.ts'
import { ObservationError } from './types.ts'
import type {
  BatchFailedStep,
  CaptureGeometry,
  CoordinateSpace,
  FocusedElementProbe,
  ObservationAction,
  ObservationErrorCode,
  PostActionDiff,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'

export {
  DIRTY_RECT_HASH_TIMEOUT_MS,
  POST_ACTION_MAD_CHANGE_THRESHOLD,
  resolvePostActionDiff,
  sampleActionBaseline,
}
export type { ActionBaselineOptions, ActionVerificationBaseline, ResolvedTargetWindowMeta }

/** Default timeout for native `@trycua/cua-driver` `verify_state` predicate sampling. */
export const DEFAULT_VERIFY_STATE_TIMEOUT_MS = 250

const TERMINAL_CONTROL_ERROR_CODES = new Set<ObservationErrorCode>([
  'ABORTED',
  'CALLER_NOT_LIVE',
  'SUBAGENT_DENIED',
  'CONSENT_UNAVAILABLE',
  'OBSERVE_DENIED',
  'CONTROL_DENIED',
  'ACTION_DRIVER_UNAVAILABLE',
])

const MAX_GUARD_WINDOWS_PER_SESSION = 16
const MAX_R2_ELEMENTS_PER_WINDOW = 64

/** Short TTL in milliseconds caching per-window security UIA scan coverage across rapid clicks. */
export const SECURITY_UI_SCAN_TTL_MS = 4_000

interface SecurityScanCoverageEntry {
  readonly activeWindowId: string
  readonly expiresAt: number
}

/** Normalized step payload enriched with resolved element ID, handle tokens, and delivery mode. */
export interface ResolvedRawStep {
  readonly raw: RawActionInput
  readonly resolvedElementId?: string
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
  readonly zoomId?: string
  readonly deliveryMode?: 'background' | 'foreground'
  readonly elementNode?: UiElementNode
}

function parseActiveWindowDescriptor(label: string): { readonly processName: string; readonly title: string } | undefined {
  const match = /^\[([^\]]+)\]\s*(.*)$/u.exec(label.trim())
  if (match === null) return undefined
  return {
    processName: match[1] ?? '',
    title: match[2] ?? '',
  }
}

/**
 * Determine whether the observed foreground window mismatches the non-screen target selector.
 * @param targetLabel - Normalized action target label.
 * @param activeWindowAfter - Active window descriptor sampled after dispatch.
 * @returns `true` when `activeWindowAfter` clearly belongs to another window.
 */
export function isWindowNotForeground(targetLabel: string, activeWindowAfter: string | undefined): boolean {
  if (activeWindowAfter === undefined || activeWindowAfter.trim().length === 0) return false
  if (parseScreenScope(targetLabel) !== undefined) return false
  const parsed = parseActiveWindowDescriptor(activeWindowAfter)
  if (parsed === undefined) return false
  const selector = parseWindowTargetSelector(targetLabel)
  if (selector.kind === 'pid') return false
  if (selector.kind === 'process') {
    return normalizeProcessKey(parsed.processName) !== normalizeProcessKey(selector.processName)
  }
  if (selector.kind === 'title') {
    return collapseTargetWhitespace(parsed.title).toLowerCase() !== selector.title.toLowerCase()
  }
  return filterTargetWindows([{ id: 0, processName: parsed.processName, title: parsed.title }], targetLabel).length === 0
}

/**
 * Produce a concise actionable diagnostic hint when a control action failed or produced no visible UI change.
 * @param params - Action kind, target, coordinate space, post-action diff, and optional failed batch step.
 * @returns Diagnostic hint when the caller needs to verify the outcome before further input.
 */
export function resolvePostActionDiagnosticHint(params: {
  readonly actionKind: ObservationAction['kind']
  readonly skydive: boolean
  readonly targetLabel: string
  readonly coordinateSpace: CoordinateSpace
  readonly hasCoordinates: boolean
  readonly usedElementId: boolean
  readonly postActionDiff: PostActionDiff
  readonly failedStep?: BatchFailedStep
}): string | undefined {
  if (params.actionKind === 'wait' || params.postActionDiff.changed) return undefined
  if (params.skydive && !params.failedStep) {
    const status = params.postActionDiff.verificationSource === 'none' ? '缺少可比较的画面' : '未检测到画面变化'
    return `${status}，请先核对最新画面，勿重复执行已发送的操作。`
  }
  if (params.postActionDiff.verificationSource === 'none' && params.failedStep === undefined) return undefined
  if (isWindowNotForeground(params.targetLabel, params.postActionDiff.activeWindowAfter)) {
    return `未检测到视觉或焦点变化：当前前台窗口（${params.postActionDiff.activeWindowAfter ?? ''}）与目标窗口「${params.targetLabel}」不一致（目标窗口可能未前置或被遮挡）；请先点击激活目标窗口，或先采集 avenlo_observe_screen(include_ui_tree=true) 后改用 element_id / invoke_element / set_value。`
  }
  if (params.actionKind === 'batch') {
    if (params.failedStep !== undefined) {
      return `批量步骤在第 ${String(params.failedStep.stepIndex + 1)} 步（${params.failedStep.action}）失败且未检测到视觉/焦点变化：请先调用 avenlo_observe_screen(include_ui_tree=true) 核对界面状态后调整步骤。`
    }
    return '批量步骤已执行但未检测到视觉或焦点变化：请确认目标窗口是否前置、坐标是否误将截图像素当作屏幕坐标（需设 coordinate_space="image"），或改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates && params.coordinateSpace === 'screen' && !params.usedElementId) {
    return '未检测到视觉或焦点变化：当前坐标按物理屏幕 coordinate_space="screen" 派发；若坐标来自截图，请确认是否漏设 coordinate_space="image"，或先调用 avenlo_observe_screen(include_ui_tree=true) 改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates) {
    const modeLabel = params.usedElementId ? 'element_id 物理中心坐标' : 'image 缩放映射坐标'
    return `未检测到视觉或焦点变化（已按 ${modeLabel} 派发）：目标控件可能未前置聚焦、处于禁用态或无视觉反馈；建议刷新 avenlo_observe_screen(include_ui_tree=true) 并改用 invoke_element / set_value 语义直调。`
  }
  if (params.actionKind === 'type_text' || params.actionKind === 'press_key' || params.actionKind === 'hotkey') {
    return '未检测到视觉或焦点变化：按键或文本可能未落入可编辑焦点控件（受窗口未前置或 IME 漂移影响）；建议先点击目标输入框或改用 set_value 配合 element_id / automation_id 直接写入。'
  }
  return '未检测到视觉或焦点变化：UIA 语义操作已派发但界面未产生显著变化（控件可能已处于目标状态或窗口未重绘）；可调用 avenlo_observe_screen(include_ui_tree=true) 核对最新控件状态。'
}

/**
 * Determine whether `err` represents a transient stale UIA snapshot/element error eligible for local re-resolution.
 * @param err - Caught execution error.
 * @returns `true` when safe to re-inspect and re-match the UI element once.
 */
export function isRecoverableStaleElementError(err: unknown): boolean {
  if (!(err instanceof ObservationError)) return false
  if (TERMINAL_CONTROL_ERROR_CODES.has(err.code) || err.code === 'INVALID_TARGET') return false
  return /stale|snapshot|element[_\s]?token|element[_\s]?not[_\s]?found|未能定位|已失效|已过期/iu.test(err.message)
}

/**
 * Determine whether `err` indicates window focus/occlusion mismatch eligible for bounded `bring_to_front` recovery.
 * @param err - Caught execution error.
 * @returns `true` when `bring_to_front` may recover foreground input delivery.
 */
export function isRecoverableFocusError(err: unknown): boolean {
  if (!(err instanceof ObservationError)) return false
  if (TERMINAL_CONTROL_ERROR_CODES.has(err.code) || err.code === 'INVALID_TARGET') return false
  return /foreground|focus|not\s*active|occluded|unfocused|前台|聚焦|焦点/iu.test(err.message)
}

/**
 * Match a refreshed UI Automation node by `automationId`, `role` + `name`, `name`, or compact `elementId`.
 * @param elements - Freshly inspected UI elements.
 * @param criteria - Target selector criteria from the stale step.
 * @returns Matching enabled {@link UiElementNode} or `undefined`.
 */
export function matchFreshUiElementNode(
  elements: readonly UiElementNode[],
  criteria: {
    readonly elementId?: string
    readonly automationId?: string
    readonly name?: string
    readonly role?: string
  },
): UiElementNode | undefined {
  const autoId = criteria.automationId?.trim()
  if (autoId !== undefined && autoId.length > 0) {
    const byAutoId = elements.find(el => el.enabled !== false && el.automationId === autoId)
    if (byAutoId !== undefined) return byAutoId
  }
  const nameLower = criteria.name?.trim().toLowerCase()
  const roleLower = criteria.role?.trim().toLowerCase()
  if (nameLower !== undefined && nameLower.length > 0 && roleLower !== undefined && roleLower.length > 0) {
    const byRoleName = elements.find(
      el => el.enabled !== false && el.role.toLowerCase() === roleLower && el.name.toLowerCase() === nameLower,
    )
    if (byRoleName !== undefined) return byRoleName
  }
  if (nameLower !== undefined && nameLower.length > 0) {
    const byName = elements.find(el => el.enabled !== false && el.name.toLowerCase() === nameLower)
    if (byName !== undefined) return byName
  }
  const elId = criteria.elementId?.trim()
  if (elId !== undefined && elId.length > 0) {
    const byId = elements.find(el => el.enabled !== false && el.id === elId)
    if (byId !== undefined && (roleLower === undefined || roleLower.length === 0 || byId.role.toLowerCase() === roleLower)) {
      return byId
    }
  }
  return undefined
}

/**
 * Persistent session guard store retaining password-field bounds and `R2` semantic elements
 * across `ui_query` misses, window switches, and control revocation.
 */
export class ObservationGuardStore {
  private readonly passwordGuardsBySession = new Map<SessionId, readonly CachedUiTreeEntry[]>()
  private readonly r2SemanticGuardsBySession = new Map<SessionId, readonly CachedUiTreeEntry[]>()
  private readonly securityScanCoveredBySession = new Map<SessionId, Map<string, SecurityScanCoverageEntry>>()
  private readonly securityScanEpochBySession = new Map<SessionId, number>()
  private readonly pendingBgUiScans = new Map<string, PendingBackgroundUiScan>()
  private readonly observedWithoutUiTreeBySession = new Map<SessionId, Set<string>>()

  constructor(private readonly now: () => number = Date.now) {}

  private bumpSecurityScanEpoch(sessionId: SessionId): void {
    this.securityScanEpochBySession.set(sessionId, (this.securityScanEpochBySession.get(sessionId) ?? 0) + 1)
  }

  /** Monotonic invalidation epoch used to discard stale background UIA security scans after clicks or resets. */
  securityScanEpoch(sessionId: SessionId): number {
    return this.securityScanEpochBySession.get(sessionId) ?? 0
  }

  /** Monotonic security generation matching {@link securityScanEpoch} for capability validation. */
  securityGeneration(sessionId: SessionId): number {
    return this.securityScanEpoch(sessionId)
  }

  getPendingBgUiScan(key: string): PendingBackgroundUiScan | undefined {
    return this.pendingBgUiScans.get(key)
  }

  setPendingBgUiScan(key: string, scan: PendingBackgroundUiScan): void {
    this.pendingBgUiScans.set(key, scan)
  }

  deletePendingBgUiScan(key: string, controller?: AbortController): void {
    const existing = this.pendingBgUiScans.get(key)
    if (existing === undefined) return
    if (controller !== undefined && existing.controller !== controller) return
    this.pendingBgUiScans.delete(key)
  }

  cancelPendingBgUiScans(sessionId?: SessionId): void {
    const prefix = sessionId === undefined ? undefined : `${sessionId}\0`
    for (const [key, entry] of this.pendingBgUiScans.entries()) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue
      entry.controller.abort(new Error('background UIA security scan superseded'))
      this.pendingBgUiScans.delete(key)
    }
  }

  /**
   * Clear persistent password-field guard boxes for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionPasswordGuards(sessionId: SessionId): void {
    this.passwordGuardsBySession.delete(sessionId)
    this.securityScanCoveredBySession.delete(sessionId)
    this.bumpSecurityScanEpoch(sessionId)
    this.cancelPendingBgUiScans(sessionId)
    this.observedWithoutUiTreeBySession.delete(sessionId)
  }

  /** Clear persistent password-field guard boxes across all sessions. */
  clearAllPasswordGuards(): void {
    this.passwordGuardsBySession.clear()
    this.securityScanCoveredBySession.clear()
    for (const sid of this.securityScanEpochBySession.keys()) this.bumpSecurityScanEpoch(sid)
    this.cancelPendingBgUiScans()
    this.observedWithoutUiTreeBySession.clear()
  }

  /**
   * Clear persistent `R2` semantic guard boxes for one root session.
   * @param sessionId - Root session identity.
   */
  clearSessionR2SemanticGuards(sessionId: SessionId): void {
    this.r2SemanticGuardsBySession.delete(sessionId)
    this.securityScanCoveredBySession.delete(sessionId)
    this.bumpSecurityScanEpoch(sessionId)
    this.cancelPendingBgUiScans(sessionId)
    this.observedWithoutUiTreeBySession.delete(sessionId)
  }

  /** Clear persistent `R2` semantic guard boxes across all sessions. */
  clearAllR2SemanticGuards(): void {
    this.r2SemanticGuardsBySession.clear()
    this.securityScanCoveredBySession.clear()
    for (const sid of this.securityScanEpochBySession.keys()) this.bumpSecurityScanEpoch(sid)
    this.cancelPendingBgUiScans()
    this.observedWithoutUiTreeBySession.clear()
  }

  /**
   * Record whether `targetKey` was observed with or without a sanitized UIA snapshot for the current frame.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param hasUiTree - Whether a sanitized full UIA tree was inspected.
   */
  markObservedWithoutUiTree(
    sessionId: SessionId,
    targetKey: string,
    hasUiTree: boolean,
    options?: { readonly preserveCoverage?: boolean },
  ): void {
    if (hasUiTree) {
      this.markSecurityUiScanned(sessionId, targetKey)
      return
    }
    if (options?.preserveCoverage !== true) {
      this.invalidateSecurityUiScan(sessionId, targetKey)
    }
    const set = this.observedWithoutUiTreeBySession.get(sessionId) ?? new Set<string>()
    set.add(targetKey)
    this.observedWithoutUiTreeBySession.set(sessionId, set)
  }

  /**
   * Mark `(sessionId, targetKey, activeWindowId)` as having fresh UIA security guard extraction for {@link SECURITY_UI_SCAN_TTL_MS}.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param activeWindowId - Active window identity key at scan time.
   */
  markSecurityUiScanned(sessionId: SessionId, targetKey: string, activeWindowId = 'unknown'): void {
    const covered = this.securityScanCoveredBySession.get(sessionId) ?? new Map<string, SecurityScanCoverageEntry>()
    covered.set(targetKey, {
      activeWindowId,
      expiresAt: this.now() + SECURITY_UI_SCAN_TTL_MS,
    })
    this.securityScanCoveredBySession.set(sessionId, covered)
  }

  /**
   * Invalidate cached security UIA freshness for `(sessionId, targetKey)` on explicit capture, window switch, or revocation.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   */
  invalidateSecurityUiScan(sessionId: SessionId, targetKey: string): void {
    this.bumpSecurityScanEpoch(sessionId)
    const covered = this.securityScanCoveredBySession.get(sessionId)
    if (covered === undefined) return
    covered.delete(targetKey)
    if (covered.size === 0) {
      this.securityScanCoveredBySession.delete(sessionId)
    }
  }

  /** Invalidate cached security UIA freshness across all targets for `sessionId` (e.g. after pointer clicks). */
  invalidateAllSecurityUiScans(sessionId: SessionId): void {
    this.bumpSecurityScanEpoch(sessionId)
    this.securityScanCoveredBySession.delete(sessionId)
  }

  /**
   * Return whether `(sessionId, targetKey, activeWindowId)` holds unexpired UIA security scan coverage.
   * Automatically invalidates on TTL expiry or active window identity change.
   * @param _captureStore - Session capture store.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param activeWindowId - Current active window identity key.
   * @returns `true` when current window still has fresh UIA security coverage.
   */
  hasSecurityUiCoverage(
    _captureStore: ObservationCaptureStore,
    sessionId: SessionId,
    targetKey: string,
    activeWindowId = 'unknown',
  ): boolean {
    const covered = this.securityScanCoveredBySession.get(sessionId)
    const entry = covered?.get(targetKey)
    if (entry === undefined) return false
    if (this.now() >= entry.expiresAt || entry.activeWindowId !== activeWindowId) {
      covered?.delete(targetKey)
      if (covered !== undefined && covered.size === 0) {
        this.securityScanCoveredBySession.delete(sessionId)
      }
      return false
    }
    return true
  }

  /**
   * Return whether `targetKey` was explicitly observed with `include_ui_tree=false` or via fused screenshot.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @returns `true` when a visual-only observation occurred in this session for `targetKey`.
   */
  wasObservedWithoutUiTree(sessionId: SessionId, targetKey: string): boolean {
    return this.observedWithoutUiTreeBySession.get(sessionId)?.has(targetKey) === true
  }

  /**
   * Remove stale password-field guard boxes for a window when a full UIA security scan finds zero password inputs.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param targetLabel - Target label.
   * @param uiTreeMeta - Optional UIA metadata for window matching.
   * @param fallbackWindow - Optional window list entry.
   */
  clearPasswordGuardsForWindow(
    sessionId: SessionId,
    targetKey: string,
    targetLabel: string,
    uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>,
    fallbackWindow?: CachedFallbackWindowMeta,
  ): void {
    const current = this.passwordGuardsBySession.get(sessionId)
    if (current === undefined || current.length === 0) return
    const { windowHandle } = buildCachedWindowIdentity(uiTreeMeta, fallbackWindow)
    const next = current.filter((item) => {
      if (windowHandle !== undefined && item.windowHandle !== undefined) {
        return item.windowHandle.windowId !== windowHandle.windowId || item.windowHandle.pid !== windowHandle.pid
      }
      return item.targetKey !== targetKey && !doesCachedEntryMatchTarget(item, targetKey, targetLabel)
    })
    if (next.length === 0) {
      this.passwordGuardsBySession.delete(sessionId)
    } else if (next.length !== current.length) {
      this.passwordGuardsBySession.set(sessionId, next)
    }
  }

  /**
   * Synchronously verify in memory that a fast-path action does not land on a cached password box
   * or R2 high-risk semantic element (zero I/O, zero async wait).
   */
  checkFastActionGuards(
    captureStore: ObservationCaptureStore,
    sessionId: SessionId,
    targetLabel: string,
    action: import('./types.ts').ObservationAtomicAction,
  ): 'ok' | 'password_blocked' | 'r2_requires_transactional' {
    const targetKey = normalizeObservationTarget(targetLabel).key
    const pointerPoints: Array<{ readonly x: number; readonly y: number }> = []
    if ('x' in action && typeof action.x === 'number' && typeof action.y === 'number') {
      pointerPoints.push({ x: action.x, y: action.y })
    }
    if ('toX' in action && typeof action.toX === 'number' && typeof action.toY === 'number') {
      pointerPoints.push({ x: action.toX, y: action.toY })
    }
    if (pointerPoints.length > 0) {
      const passwordNodes = this.getSessionPasswordNodes(captureStore, sessionId)
      for (const pt of pointerPoints) {
        for (const node of passwordNodes) {
          if (isPointInsideBounds(pt.x, pt.y, node.bounds)) return 'password_blocked'
        }
      }
      const r2Entries = this.r2SemanticGuardsBySession.get(sessionId) ?? []
      for (const entry of r2Entries) {
        if (!doesCachedEntryMatchTarget(entry, targetKey, targetLabel) && parseScreenScope(targetLabel) === undefined) continue
        for (const el of entry.elementsById.values()) {
          for (const pt of pointerPoints) {
            if (isPointInsideBounds(pt.x, pt.y, el.bounds)) return 'r2_requires_transactional'
          }
        }
      }
    }
    if (action.kind === 'type_text' || action.kind === 'press_key' || action.kind === 'hotkey') {
      if (this.hasFocusedPasswordGuard(captureStore, sessionId)) return 'password_blocked'
    }
    return 'ok'
  }

  /** Return `true` when any cached UIA or persistent password guard marks an active focused password control. */
  hasFocusedPasswordGuard(captureStore: ObservationCaptureStore, sessionId: SessionId): boolean {
    for (const el of this.getSessionPasswordNodes(captureStore, sessionId)) {
      if (el.isPassword === true && el.isFocused === true) return true
    }
    return false
  }

  /**
   * Collect all known password-protected {@link UiElementNode} boxes for `sessionId`.
   * @param captureStore - Session capture cache store.
   * @param sessionId - Root session identity.
   * @returns Deduplicated list of password-marked UI elements.
   */
  getSessionPasswordNodes(captureStore: ObservationCaptureStore, sessionId: SessionId): readonly UiElementNode[] {
    const out: UiElementNode[] = []
    const current = captureStore.getUiTree(sessionId)
    if (current !== undefined) {
      for (const el of current.elementsById.values()) {
        if (el.isPassword === true) out.push(el)
      }
    }
    const persisted = this.passwordGuardsBySession.get(sessionId) ?? []
    for (const entry of persisted) {
      for (const el of entry.elementsById.values()) {
        if (el.isPassword === true) out.push(el)
      }
    }
    return out
  }

  private appendBoundedGuardEntry(
    map: Map<SessionId, readonly CachedUiTreeEntry[]>,
    sessionId: SessionId,
    guardEntry: CachedUiTreeEntry,
    matchesReplacedWindow: (item: CachedUiTreeEntry) => boolean,
  ): void {
    const next = (map.get(sessionId) ?? []).filter(item => !matchesReplacedWindow(item))
    next.push(guardEntry)
    if (next.length > MAX_GUARD_WINDOWS_PER_SESSION) {
      next.splice(0, next.length - MAX_GUARD_WINDOWS_PER_SESSION)
    }
    map.set(sessionId, next)
  }

  /**
   * Persist any `isPassword === true` nodes from `entry` so password guards survive `uiTree` eviction.
   * @param sessionId - Root session identity.
   * @param entry - Newly captured {@link CachedUiTreeEntry}.
   */
  recordSessionPasswordGuards(sessionId: SessionId, entry: CachedUiTreeEntry, replaceForWindow = false): void {
    const sameWindow = (item: CachedUiTreeEntry): boolean => {
      if (entry.windowHandle && item.windowHandle) {
        return item.windowHandle.windowId === entry.windowHandle.windowId && item.windowHandle.pid === entry.windowHandle.pid
      }
      return item.targetKey === entry.targetKey
    }
    // IDs such as e1 are local to one snapshot. A partial query may reuse an old ID for a different box.
    const passwordElements = new Map<string, UiElementNode>()
    const add = (el: UiElementNode) => {
      if (!el.isPassword || passwordElements.size >= MAX_CUA_ELEMENTS) return
      const key = r2ElementDedupKey(el)
      if (!passwordElements.has(key)) passwordElements.set(key, el)
    }
    for (const el of entry.elementsById.values()) add(el)
    const previous = this.passwordGuardsBySession.get(sessionId)
    if (!passwordElements.size) {
      if (replaceForWindow && previous) {
        const retained = previous.filter(item => !sameWindow(item))
        if (retained.length) this.passwordGuardsBySession.set(sessionId, retained)
        else this.passwordGuardsBySession.delete(sessionId)
      }
      return
    }
    if (!replaceForWindow) {
      for (const el of previous?.find(sameWindow)?.elementsById.values() ?? []) add(el)
    }
    this.appendBoundedGuardEntry(this.passwordGuardsBySession, sessionId, { ...entry, elementsById: passwordElements }, sameWindow)
  }

  /**
   * Persist `R2` high-risk UIA and OCR nodes per window so coordinate clicks cannot bypass `R2` confirmation.
   * @param options - Session identity, target metadata, candidate elements, and optional merge flag.
   */
  recordSessionR2SemanticGuards(options: {
    readonly sessionId: SessionId
    readonly targetKey: string
    readonly targetLabel: string
    readonly elements: readonly UiElementNode[]
    readonly fallbackWindow?: CachedFallbackWindowMeta
    readonly uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>
    readonly lastScreenshotGeometry?: CaptureGeometry
    readonly mergeExisting?: boolean
  }): void {
    const {
      sessionId,
      targetKey,
      targetLabel,
      elements,
      fallbackWindow,
      uiTreeMeta,
      lastScreenshotGeometry,
      mergeExisting = false,
    } = options
    const r2Candidates = elements.filter(isR2SemanticElement)
    if (r2Candidates.length === 0) return

    const { windowHandle, windowIdentity } = buildCachedWindowIdentity(uiTreeMeta, fallbackWindow)

    const matchesSameWindow = (item: CachedUiTreeEntry): boolean => {
      if (windowHandle !== undefined && item.windowHandle !== undefined) {
        return item.windowHandle.windowId === windowHandle.windowId && item.windowHandle.pid === windowHandle.pid
      }
      if (
        windowIdentity !== undefined
        && item.windowIdentity !== undefined
        && windowIdentity.pid > 0
        && item.windowIdentity.pid > 0
      ) {
        return item.windowIdentity.pid === windowIdentity.pid
          && normalizeProcessKey(item.windowIdentity.processName) === normalizeProcessKey(windowIdentity.processName)
      }
      return item.targetKey === targetKey
    }

    const existing = this.r2SemanticGuardsBySession.get(sessionId) ?? []
    const previousMatch = mergeExisting ? existing.find(matchesSameWindow) : undefined

    const mergedElements = new Map<string, UiElementNode>()
    const seenDedupKeys = new Set<string>()
    let seq = 0
    const addNode = (el: UiElementNode): void => {
      if (mergedElements.size >= MAX_R2_ELEMENTS_PER_WINDOW) return
      const dk = r2ElementDedupKey(el)
      if (seenDedupKeys.has(dk)) return
      seenDedupKeys.add(dk)
      seq += 1
      mergedElements.set(`r2_${String(seq)}`, el)
    }

    for (const el of r2Candidates) {
      addNode(el)
    }
    if (previousMatch !== undefined) {
      for (const prevEl of previousMatch.elementsById.values()) {
        addNode(prevEl)
      }
    }

    const guardEntry: CachedUiTreeEntry = {
      targetKey,
      targetLabel,
      elementsById: mergedElements,
      ...pickDefined({
        windowHandle,
        snapshotId: uiTreeMeta?.snapshotId,
        windowIdentity,
        lastScreenshotGeometry,
      }),
    }

    this.appendBoundedGuardEntry(this.r2SemanticGuardsBySession, sessionId, guardEntry, matchesSameWindow)
  }

  /**
   * Enforce cached password-field protection against pointer coordinates, element tokens, and UIA selectors.
   * @param options - Capture store, session identity, raw step input, target key, and optional resolved element node.
   */
  assertCachedPasswordGuard(options: {
    readonly captureStore: ObservationCaptureStore
    readonly sessionId: SessionId
    readonly raw: RawActionInput
    readonly targetKey: string
    readonly resolvedElementNode?: UiElementNode
    readonly targetLabel?: string
    readonly focusedProbe?: FocusedElementProbe | null | undefined
  }): void {
    const { captureStore, sessionId, raw, targetKey, resolvedElementNode, targetLabel, focusedProbe } = options
    const actionKind = raw.action.trim()
    if (!PASSWORD_GUARDED_ACTIONS.has(actionKind)) return

    if (resolvedElementNode?.isPassword === true) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: 目标控件为密码输入框（isPassword=true），禁止执行 ${actionKind} 操作`,
      )
    }

    const focusProtected = isFocusPasswordProtectedAction(actionKind)
    if (focusProtected && isFocusedPasswordProbe(focusedProbe)) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: 当前焦点位于密码输入框（isPassword=true），禁止执行 ${actionKind} 操作`,
      )
    }

    const candidates: CachedUiTreeEntry[] = []
    const currentTree = captureStore.getUiTree(sessionId)
    if (currentTree !== undefined) candidates.push(currentTree)
    const persistedGuards = this.passwordGuardsBySession.get(sessionId)
    if (persistedGuards !== undefined) candidates.push(...persistedGuards)
    if (candidates.length === 0) return

    const rawToken = (raw.element_token ?? raw.elementToken)?.trim()
    if (rawToken !== undefined && rawToken.length > 0) {
      for (const cached of candidates) {
        for (const node of cached.elementsById.values()) {
          if (node.isPassword !== true) continue
          if (node.elementToken !== undefined && node.elementToken === rawToken) {
            throw new ObservationError(
              'CONTROL_DENIED',
              `observation: 目标控件为密码输入框（isPassword=true），禁止通过 element_token 执行 ${actionKind} 操作`,
            )
          }
        }
      }
    }

    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel ?? targetKey) !== undefined
    const autoId = (raw.automationId ?? raw.automation_id)?.trim()
    const name = raw.name?.trim()
    const ctrlType = (raw.controlType ?? raw.control_type)?.trim().toLowerCase()
    const hasSelector = (autoId !== undefined && autoId.length > 0) || (name !== undefined && name.length > 0)
    const activeWindows = captureStore.getLastWindows(sessionId)
    const activeFgWindow = activeWindows.find(w => w.isForeground === true)
      ?? (isScreenTarget ? activeWindows[0] : undefined)

    for (const cached of candidates) {
      const targetMatches = doesCachedEntryMatchTarget(cached, targetKey, targetLabel)
      const coordTargetMatches = targetMatches || isScreenTarget
      if (coordTargetMatches) {
        const candidatePoints = resolvePasswordGuardScreenPoints(captureStore, sessionId, raw, cached, targetKey)
        if (candidatePoints.length > 0) {
          for (const node of cached.elementsById.values()) {
            if (node.isPassword !== true) continue
            if (candidatePoints.some(pt => isPointInsideBounds(pt.x, pt.y, node.bounds))) {
              throw new ObservationError(
                'CONTROL_DENIED',
                `observation: 目标坐标落入密码输入框（isPassword=true）区域，禁止执行 ${actionKind} 操作`,
              )
            }
          }
        }
        const sameActiveWindow =
          activeFgWindow?.windowId === undefined
          || cached.windowHandle?.windowId === undefined
          || activeFgWindow.windowId === cached.windowHandle.windowId
        if (focusProtected && sameActiveWindow && actionKind !== 'set_value' && actionKind !== 'invoke_element') {
          for (const node of cached.elementsById.values()) {
            if (node.isPassword === true && node.isFocused === true) {
              throw new ObservationError(
                'CONTROL_DENIED',
                `observation: 焦点控件为密码输入框（isPassword=true），禁止执行 ${actionKind} 操作`,
              )
            }
          }
        }
      }

      if (!targetMatches || (actionKind !== 'set_value' && actionKind !== 'invoke_element') || !hasSelector) {
        continue
      }
      for (const node of cached.elementsById.values()) {
        if (node.isPassword !== true) continue
        const idOk = autoId === undefined || autoId.length === 0 || node.automationId === autoId
        const nameOk = name === undefined || name.length === 0 || node.name.toLowerCase() === name.toLowerCase()
        const typeOk = ctrlType === undefined || ctrlType.length === 0 || node.role.toLowerCase() === ctrlType
        if (idOk && nameOk && typeOk) {
          throw new ObservationError(
            'CONTROL_DENIED',
            `observation: 目标控件为密码输入框（isPassword=true），禁止通过 ${actionKind} 操作`,
          )
        }
      }
    }
  }

  /**
   * Resolve window identity metadata (`processName`, `windowTitle`, `windowId`, `pid`, `exePath`) for `targetLabel`.
   * @param options - Capture store, state registry, session ID, target label, and optional cached UI tree.
   * @returns Matched window identity metadata, or `{}` when unknown.
   */
  resolveWindowMetaForTarget(options: {
    readonly captureStore: ObservationCaptureStore
    readonly states: ObservationStateRegistry
    readonly sessionId: SessionId
    readonly targetLabel: string
    readonly cached: CachedUiTreeEntry | undefined
  }): ResolvedTargetWindowMeta {
    const { captureStore, states, sessionId, targetLabel, cached } = options
    const targetKey = normalizeObservationTarget(targetLabel).key
    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel) !== undefined

    if (cached !== undefined && !isScreenTarget && doesCachedEntryMatchTarget(cached, targetKey, targetLabel)) {
      return extractWindowMetaFromCachedEntry(cached)
    }

    const lastWindows = captureStore.getLastWindows(sessionId)
    const stateActiveWindow = states.current(sessionId)?.activeWindow
    let matchedWindow = isScreenTarget
      ? (lastWindows.find(w => w.isForeground === true) ?? stateActiveWindow ?? lastWindows[0])
      : undefined
    if (!isScreenTarget) {
      try {
        const candidates = filterTargetWindows(lastWindows, targetLabel)
        matchedWindow = candidates.find(w => w.isForeground === true) ?? candidates[0]
      } catch {
        matchedWindow = undefined
      }
      if (matchedWindow === undefined && stateActiveWindow !== undefined) {
        try {
          if (filterTargetWindows([stateActiveWindow], targetLabel).length > 0) {
            matchedWindow = stateActiveWindow
          }
        } catch {
          matchedWindow = undefined
        }
      }
    }
    if (matchedWindow !== undefined) {
      return pickDefined({
        processName: nonEmptyGuardText(matchedWindow.processName),
        windowTitle: nonEmptyGuardText(matchedWindow.title),
        windowId: nonEmptyGuardText(matchedWindow.windowId),
        pid: matchedWindow.id > 0 ? matchedWindow.id : undefined,
        exePath: nonEmptyGuardText(matchedWindow.exePath),
      })
    }

    if (isScreenTarget && cached !== undefined) {
      return extractWindowMetaFromCachedEntry(cached)
    }

    const guardEntries = [
      ...(this.r2SemanticGuardsBySession.get(sessionId) ?? []),
      ...(this.passwordGuardsBySession.get(sessionId) ?? []),
    ]
    const matchedGuard = guardEntries.find(entry => doesCachedEntryMatchTarget(entry, targetKey, targetLabel))
    return matchedGuard === undefined ? {} : extractWindowMetaFromCachedEntry(matchedGuard)
  }

  /**
   * Find the tightest matching UI element or persisted `R2` guard node hit by `stepItem` coordinates.
   * @param options - Capture store, session ID, cached UI tree, target label, and resolved step metadata.
   * @returns Smallest hit {@link UiElementNode} (prioritizing `R2` semantic hits) or `undefined`.
   */
  findHitElementForStep(options: {
    readonly captureStore: ObservationCaptureStore
    readonly sessionId: SessionId
    readonly cached: CachedUiTreeEntry | undefined
    readonly targetLabel: string
    readonly stepItem: ResolvedRawStep | undefined
  }): UiElementNode | undefined {
    const { captureStore, sessionId, cached, targetLabel, stepItem } = options
    if (stepItem?.elementNode !== undefined) return stepItem.elementNode
    if (stepItem === undefined) return undefined
    const targetKey = normalizeObservationTarget(targetLabel).key
    const isScreenTarget = targetKey === 'screen' || parseScreenScope(targetLabel) !== undefined

    const candidateEntries: CachedUiTreeEntry[] = []
    if (cached !== undefined && (isScreenTarget || doesCachedEntryMatchTarget(cached, targetKey, targetLabel))) {
      candidateEntries.push(cached)
    }
    for (const guardEntry of this.r2SemanticGuardsBySession.get(sessionId) ?? []) {
      if (isScreenTarget || doesCachedEntryMatchTarget(guardEntry, targetKey, targetLabel)) {
        candidateEntries.push(guardEntry)
      }
    }
    if (candidateEntries.length === 0) return undefined

    const r2Hits: UiElementNode[] = []
    const normalHits: UiElementNode[] = []
    const activationKey = isActivationKeyAction(stepItem.raw)
    for (const entry of candidateEntries) {
      const candidatePoints = resolvePasswordGuardScreenPoints(captureStore, sessionId, stepItem.raw, entry, targetKey)
      if (candidatePoints.length === 0) {
        if (activationKey) {
          for (const node of entry.elementsById.values()) {
            if (node.isFocused === true && isR2SemanticElement(node)) {
              r2Hits.push(node)
            }
          }
        }
        continue
      }
      for (const node of entry.elementsById.values()) {
        if (node.bounds.w <= 0 || node.bounds.h <= 0) continue
        if (candidatePoints.some(pt => isPointInsideBounds(pt.x, pt.y, node.bounds))) {
          if (isR2SemanticElement(node)) {
            r2Hits.push(node)
          } else {
            normalHits.push(node)
          }
        }
      }
    }
    if (r2Hits.length > 0) {
      r2Hits.sort((a, b) => (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h))
      return r2Hits[0]
    }
    if (normalHits.length === 0) return undefined
    normalHits.sort((a, b) => (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h))
    return normalHits[0]
  }

  /**
   * Build the {@link AuthorizeRiskContext} evaluated by `consent.authorize` before dispatching control actions.
   * @param options - Capture store, state registry, session ID, raw action, resolved steps, and fallback target.
   * @returns Aggregated risk context including window handle, OCR/UIA context, and optional R2 preview screenshot.
   */
  buildControlRiskContext(options: {
    readonly captureStore: ObservationCaptureStore
    readonly states: ObservationStateRegistry
    readonly sessionId: SessionId
    readonly raw: RawActionInput
    readonly stepMeta: readonly ResolvedRawStep[]
    readonly fallbackTargetLabel?: string
  }): AuthorizeRiskContext {
    const { captureStore, states, sessionId, raw, stepMeta, fallbackTargetLabel = 'screen' } = options
    const cached = captureStore.getUiTree(sessionId)
    const evaluatedSteps = stepMeta.map((stepItem) => {
      const stepTarget = stepItem.raw.target?.trim() || raw.target?.trim() || fallbackTargetLabel
      const stepTargetKey = normalizeObservationTarget(stepTarget).key
      const isStepScreenTarget = stepTargetKey === 'screen' || parseScreenScope(stepTarget) !== undefined
      const hitNode = this.findHitElementForStep({ captureStore, sessionId, cached, targetLabel: stepTarget, stepItem })
      const windowMeta = this.resolveWindowMetaForTarget({ captureStore, states, sessionId, targetLabel: stepTarget, cached })
      const hasExplicitCoords = typeof stepItem.raw.x === 'number' && typeof stepItem.raw.y === 'number'
      const stepOcrText = !hasExplicitCoords
        && cached !== undefined
        && (isStepScreenTarget || doesCachedEntryMatchTarget(cached, stepTargetKey, stepTarget))
        ? cached.lastOcrText
        : undefined
      const stepName = stepItem.raw.name ?? hitNode?.name
      const stepAutoId = stepItem.raw.automationId ?? stepItem.raw.automation_id ?? hitNode?.automationId
      const risk = classifyObservationRisk({
        tier: 'control',
        rawTarget: stepTarget,
        actionKind: stepItem.raw.action,
        ...pickDefined({
          elementName: stepName,
          automationId: stepAutoId,
          ocrText: stepOcrText,
          windowTitle: windowMeta.windowTitle,
          processName: windowMeta.processName,
          keys: stepItem.raw.keys,
        }),
      })
      return { stepItem, hitNode, stepName, stepAutoId, windowMeta, stepOcrText, risk }
    })

    const r2Step = evaluatedSteps.find(item => item.risk.rule.tier === 'R2')
    const primaryEval = r2Step ?? evaluatedSteps[0]
    const topWindowMeta = primaryEval?.windowMeta
      ?? this.resolveWindowMetaForTarget({
        captureStore,
        states,
        sessionId,
        targetLabel: raw.target?.trim() || fallbackTargetLabel,
        cached,
      })
    const topOcrText = primaryEval?.stepOcrText
    const elementNode = primaryEval?.hitNode
    const rawName = r2Step?.stepName ?? raw.name ?? elementNode?.name
    const rawAutoId = r2Step?.stepAutoId ?? raw.automationId ?? raw.automation_id ?? elementNode?.automationId
    const rawKeys = r2Step?.stepItem.raw.keys
      ?? (raw.action === 'hotkey'
        ? raw.keys
        : (raw.action === 'batch' ? stepMeta.find(s => s.raw.action === 'hotkey')?.raw.keys : undefined))
    const aggregatedNames = evaluatedSteps.map(item => item.stepName ?? '').filter(Boolean).join(' ')
    const aggregatedAutoIds = evaluatedSteps.map(item => item.stepAutoId ?? '').filter(Boolean).join(' ')
    const nonEmptyZoomId = (value: unknown): string | undefined => (
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
    )
    const primaryStep = primaryEval?.stepItem
    const requestedZoomId = nonEmptyZoomId(primaryStep?.zoomId)
      ?? nonEmptyZoomId(primaryStep?.raw.zoom_id)
      ?? nonEmptyZoomId(primaryStep?.raw.zoomId)
      ?? nonEmptyZoomId(raw.zoom_id)
      ?? nonEmptyZoomId(raw.zoomId)
      ?? stepMeta.map(s => nonEmptyZoomId(s.zoomId) ?? nonEmptyZoomId(s.raw.zoom_id) ?? nonEmptyZoomId(s.raw.zoomId)).find(Boolean)
    const usesZoomPreview = requestedZoomId !== undefined
      || raw.fromZoom === true
      || raw.from_zoom === true
      || stepMeta.some(s => s.fromZoom === true || s.raw.fromZoom === true || s.raw.from_zoom === true)
    const previewTargetKey = normalizeObservationTarget(
      primaryStep?.raw.target?.trim() || raw.target?.trim() || fallbackTargetLabel,
    ).key
    const zoomShot = usesZoomPreview ? captureStore.getLastZoomScreenshot(sessionId) : undefined
    const expectedZoomGeo = usesZoomPreview
      ? (requestedZoomId !== undefined
        ? (captureStore.getZoomGeometry(sessionId, previewTargetKey, requestedZoomId)
          ?? captureStore.getZoomGeometryById(sessionId, requestedZoomId))
        : captureStore.getZoomGeometry(sessionId, previewTargetKey))
      : undefined
    const zoomMatches = zoomShot !== undefined
      && (requestedZoomId !== undefined
        ? (expectedZoomGeo !== undefined && zoomShot.geometry !== undefined && sameCaptureGeometry(zoomShot.geometry, expectedZoomGeo))
        : (expectedZoomGeo === undefined || zoomShot.geometry === undefined || sameCaptureGeometry(zoomShot.geometry, expectedZoomGeo)))
    const lastShot = zoomMatches ? zoomShot : captureStore.getLastScreenshot(sessionId)
    const screenshotPng = lastShot?.png
    const screenshotGeometry = lastShot?.geometry ?? cached?.lastScreenshotGeometry
    return {
      riskInput: {
        actionKind: r2Step?.stepItem.raw.action ?? raw.action,
        ...pickDefined({
          skillStepRiskTier: r2Step === undefined ? undefined : ('R2' as const),
          elementName: aggregatedNames.length > 0 ? aggregatedNames : rawName,
          automationId: aggregatedAutoIds.length > 0 ? aggregatedAutoIds : rawAutoId,
          ocrText: topOcrText,
          windowTitle: topWindowMeta.windowTitle,
          processName: topWindowMeta.processName,
          keys: rawKeys,
        }),
      },
      actionSummary: `${raw.action}${rawName ? `「${rawName}」` : ''}`,
      ...pickDefined({
        windowId: topWindowMeta.windowId,
        pid: topWindowMeta.pid,
        exePath: topWindowMeta.exePath,
        controlName: rawName,
        bounds: elementNode?.bounds,
        ocrOrUiaSnippet: topOcrText ?? rawName,
        screenshotPng,
        screenshotGeometry,
      }),
    }
  }
}
