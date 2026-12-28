/**
 * Post-action differential verification, UI Automation element matching,
 * password/R2 guard enforcement, and risk-context builders for `@deepseek-ai/dsh-avenlo-observation`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { sameCaptureGeometry } from './capture-geometry-utils.ts'
import { filterTargetWindows } from './backend.ts'
import { classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { AuthorizeRiskContext } from './consent.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import type { PendingBackgroundUiScan } from './skydive-security.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationStateRegistry } from './state.ts'
import {
  type CachedUiTreeEntry,
  type ObservationCaptureStore,
} from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import {
  doesCachedEntryMatchTarget,
  extractWindowMetaFromCachedEntry,
  isPointInsideBounds,
  nonEmptyGuardText,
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
  CoordinateSpace,
  ObservationAction,
  ObservationControlReceipt,
  ObservationErrorCode,
  PostActionDiff,
  UiElementNode,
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

/** Short TTL in milliseconds caching per-window UIA scan coverage across rapid clicks. */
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

/** Consecutive `unchanged` verification threshold triggering the Skydive anti-loop directive. */
export const SKYDIVE_UNCHANGED_LOOP_THRESHOLD = 2

/** Classify one {@link PostActionDiff} into `'changed' | 'unchanged' | 'unknown'`. */
export function resolveVerifyStatus(postActionDiff: PostActionDiff | undefined): 'changed' | 'unchanged' | 'unknown' {
  if (postActionDiff === undefined || postActionDiff.verificationSource === 'none') return 'unknown'
  return postActionDiff.changed ? 'changed' : 'unchanged'
}

/** Build the unmistakable anti-loop directive appended after `>= 2` consecutive `unchanged` Skydive actions. */
export function formatSkydiveUnchangedLoopDirective(consecutiveUnchanged: number): string {
  return `【连续 ${String(consecutiveUnchanged)} 次无画面变化】立即停止重复点击同一位置或重复相同操作！只允许换一种策略尝试一次（如改用键盘快捷键或点击明显不同的区域），否则立刻停止并简短说明阻塞原因。`
}

function normalizeDiagnosticActionKind(action: string): ObservationAction['kind'] {
  switch (action.trim().toLowerCase()) {
    case 'click': return 'click'
    case 'double_click': return 'double_click'
    case 'triple_click': return 'triple_click'
    case 'hover':
    case 'mouse_move': return 'hover'
    case 'drag': return 'drag'
    case 'scroll': return 'scroll'
    case 'type_text': return 'type_text'
    case 'press_key': return 'press_key'
    case 'hotkey': return 'hotkey'
    case 'invoke_element': return 'invoke_element'
    case 'set_value': return 'set_value'
    case 'wait': return 'wait'
    case 'open_url': return 'open_url'
    case 'batch': return 'batch'
    default: return 'click'
  }
}

/**
 * Produce a concise actionable diagnostic hint when a control action failed or produced no visible UI change.
 * @param params - Action kind, target, coordinate space, post-action diff, fused-screenshot status, and optional failed batch step.
 * @returns Diagnostic hint when the caller needs to verify or adjust strategy before further input.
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
  readonly hasFusedScreenshot?: boolean
  readonly consecutiveUnchanged?: number
}): string | undefined {
  if (params.actionKind === 'wait' || params.postActionDiff.changed) return undefined
  if (params.skydive) {
    const fusedAttached = params.hasFusedScreenshot !== false
    let baseHint: string | undefined
    if (params.failedStep !== undefined) {
      const stepLabel = `第 ${String(params.failedStep.stepIndex + 1)} 步（${params.failedStep.action}）`
      if (fusedAttached && isWindowNotForeground(params.targetLabel, params.postActionDiff.activeWindowAfter)) {
        baseHint = `批量步骤在${stepLabel}失败，当前前台窗口（${params.postActionDiff.activeWindowAfter ?? ''}）与目标「${params.targetLabel}」不一致：请直接查看已附带的操作后截图，调整坐标或改用快捷键激活目标窗口；仅当目标窗口不可见时再调用 avenlo_observe_screen(target="screen", include_ui_tree=false)。`
      } else if (fusedAttached) {
        baseHint = `批量步骤在${stepLabel}失败且未检测到画面变化：本次结果已附带操作后最新截图，请直接查看附图调整坐标或改用快捷键，勿重复执行已发送的操作。`
      } else {
        baseHint = `批量步骤在${stepLabel}失败且未检测到画面变化（本次未附带截图）：勿重复执行已发送的操作；如需核对界面可调用 avenlo_observe_screen(target="screen", include_ui_tree=false) 后调整坐标或改用快捷键。`
      }
    } else {
      const isClick = params.actionKind === 'click' || params.actionKind === 'double_click' || params.actionKind === 'triple_click'
      if (isClick && params.postActionDiff.roiDiff !== undefined) {
        baseHint = fusedAttached
          ? '未检测到画面变化：本次结果已附带操作后最新截图，请直接查看附图调整坐标或改用快捷键，勿重复执行已发送的操作。'
          : '未检测到画面变化且本次未附带截图：勿重复执行已发送的操作；如需核对当前画面或目标窗口不可见，可调用 avenlo_observe_screen(target="screen", include_ui_tree=false) 后调整坐标或改用快捷键。'
      }
    }
    const loopCount = params.consecutiveUnchanged ?? 0
    if (loopCount >= SKYDIVE_UNCHANGED_LOOP_THRESHOLD && params.postActionDiff.verificationSource !== 'none') {
      const directive = formatSkydiveUnchangedLoopDirective(loopCount)
      return baseHint === undefined ? directive : `${baseHint} ${directive}`
    }
    return baseHint
  }
  if (params.postActionDiff.verificationSource === 'none' && params.failedStep === undefined) return undefined
  const fusedAttached = params.hasFusedScreenshot === true
  if (isWindowNotForeground(params.targetLabel, params.postActionDiff.activeWindowAfter)) {
    return fusedAttached
      ? `未检测到视觉或焦点变化：当前前台窗口（${params.postActionDiff.activeWindowAfter ?? ''}）与目标窗口「${params.targetLabel}」不一致（目标窗口可能未前置或被遮挡）；请直接查看本次已附带的操作后截图调整坐标或快捷键激活目标窗口，仅当目标窗口不可见时再重新看屏。`
      : `未检测到视觉或焦点变化：当前前台窗口（${params.postActionDiff.activeWindowAfter ?? ''}）与目标窗口「${params.targetLabel}」不一致（目标窗口可能未前置或被遮挡）；请先点击激活目标窗口，或先采集 avenlo_observe_screen(include_ui_tree=true) 后改用 element_id / invoke_element / set_value。`
  }
  if (params.actionKind === 'batch') {
    if (params.failedStep !== undefined) {
      return fusedAttached
        ? `批量步骤在第 ${String(params.failedStep.stepIndex + 1)} 步（${params.failedStep.action}）失败且未检测到视觉/焦点变化：请直接查看本次已附带的操作后截图调整坐标或改用快捷键继续。`
        : `批量步骤在第 ${String(params.failedStep.stepIndex + 1)} 步（${params.failedStep.action}）失败且未检测到视觉/焦点变化：请先调用 avenlo_observe_screen(include_ui_tree=true) 核对界面状态后调整步骤。`
    }
    return '批量步骤已执行但未检测到视觉或焦点变化：请确认目标窗口是否前置、坐标是否误将截图像素当作屏幕坐标（需设 coordinate_space="image"），或改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates && params.coordinateSpace === 'screen' && !params.usedElementId) {
    return fusedAttached
      ? '未检测到视觉或焦点变化：当前坐标按物理屏幕 coordinate_space="screen" 派发；请直接查看本次已附带的操作后截图，确认是否漏设 coordinate_space="image" 并调整坐标或改用快捷键。'
      : '未检测到视觉或焦点变化：当前坐标按物理屏幕 coordinate_space="screen" 派发；若坐标来自截图，请确认是否漏设 coordinate_space="image"，或先调用 avenlo_observe_screen(include_ui_tree=true) 改用 element_id / invoke_element / set_value。'
  }
  if (params.hasCoordinates) {
    const modeLabel = params.usedElementId ? 'element_id 物理中心坐标' : 'image 缩放映射坐标'
    return fusedAttached
      ? `未检测到视觉或焦点变化（已按 ${modeLabel} 派发）：目标控件可能未前置聚焦、处于禁用态或无视觉反馈；请直接查看本次已附带的操作后截图调整坐标或改用快捷键。`
      : `未检测到视觉或焦点变化（已按 ${modeLabel} 派发）：目标控件可能未前置聚焦、处于禁用态或无视觉反馈；建议刷新 avenlo_observe_screen(include_ui_tree=true) 并改用 invoke_element / set_value 语义直调。`
  }
  if (params.actionKind === 'type_text' || params.actionKind === 'press_key' || params.actionKind === 'hotkey') {
    return '未检测到视觉或焦点变化：按键或文本可能未落入可编辑焦点控件（受窗口未前置或 IME 漂移影响）；建议先点击目标输入框或改用 set_value 配合 element_id / automation_id 直接写入。'
  }
  return fusedAttached
    ? '未检测到视觉或焦点变化：操作已派发但界面未产生显著变化（控件可能已处于目标状态或窗口未重绘）；请直接查看本次已附带的操作后截图核对状态。'
    : '未检测到视觉或焦点变化：UIA 语义操作已派发但界面未产生显著变化（控件可能已处于目标状态或窗口未重绘）；可调用 avenlo_observe_screen(include_ui_tree=true) 核对最新控件状态。'
}

/**
 * Reconcile a Skydive control receipt with final fused-screenshot attachment state and per-turn
 * consecutive-unchanged tracking so every execution path emits consistent, non-redundant hints.
 */
export function finalizeSkydiveControlReceipt(params: {
  readonly receipt: ObservationControlReceipt
  readonly actionKind: string
  readonly targetLabel: string
  readonly hasFusedScreenshot: boolean
  readonly recordVerifyOutcome?: (verifyStatus: 'changed' | 'unchanged' | 'unknown') => number
}): ObservationControlReceipt {
  const { receipt, targetLabel, hasFusedScreenshot, recordVerifyOutcome } = params
  const actionKind = normalizeDiagnosticActionKind(params.actionKind)
  if (actionKind === 'wait' || receipt.dryRun || receipt.redirected || receipt.escalated) return receipt
  const postActionDiff = receipt.postActionDiff
  const verifyStatus = resolveVerifyStatus(postActionDiff)
  const consecutiveUnchanged = recordVerifyOutcome?.(verifyStatus) ?? 0
  if (postActionDiff === undefined) return receipt

  let diagnosticHint: string | undefined
  if (receipt.stopReason === 'no_visual_change' || receipt.stopReason === 'verification_unavailable') {
    const baseStopHint = receipt.stopReason === 'no_visual_change'
      ? (hasFusedScreenshot
        ? '未检测到画面变化，已停止剩余步骤。请直接查看本次已附带的操作后截图调整坐标或改用快捷键，勿重复执行已发送的操作。'
        : '未检测到画面变化，已停止剩余步骤。先核对当前画面，勿重复执行已发送的操作。')
      : '无法核验画面变化，已停止剩余步骤。先检查当前画面，勿重复执行已发送的操作。'
    diagnosticHint = consecutiveUnchanged >= SKYDIVE_UNCHANGED_LOOP_THRESHOLD && verifyStatus === 'unchanged'
      ? `${baseStopHint} ${formatSkydiveUnchangedLoopDirective(consecutiveUnchanged)}`
      : baseStopHint
  } else {
    diagnosticHint = resolvePostActionDiagnosticHint({
      actionKind,
      skydive: true,
      targetLabel,
      coordinateSpace: receipt.coordinateSpace,
      hasCoordinates: receipt.inputCoords !== undefined,
      usedElementId: receipt.resolvedElementId !== undefined,
      postActionDiff,
      ...(receipt.failedStep === undefined ? {} : { failedStep: receipt.failedStep }),
      hasFusedScreenshot,
      consecutiveUnchanged,
    })
  }
  if (diagnosticHint === receipt.diagnosticHint) return receipt
  if (diagnosticHint === undefined) {
    const { diagnosticHint: _dropped, ...rest } = receipt
    return rest
  }
  return { ...receipt, diagnosticHint }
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

/** Per-session UIA scan coverage cache used by Skydive capability tracking. */
export class ObservationGuardStore {
  private readonly securityScanCoveredBySession = new Map<SessionId, Map<string, SecurityScanCoverageEntry>>()
  private readonly securityScanEpochBySession = new Map<SessionId, number>()
  private readonly pendingBgUiScans = new Map<string, PendingBackgroundUiScan>()
  private readonly observedWithoutUiTreeBySession = new Map<SessionId, Set<string>>()

  constructor(private readonly now: () => number = Date.now) {}

  private bumpSecurityScanEpoch(sessionId: SessionId): void {
    this.securityScanEpochBySession.set(sessionId, (this.securityScanEpochBySession.get(sessionId) ?? 0) + 1)
  }

  /** Monotonic invalidation epoch used to discard stale background UIA scans after clicks or resets. */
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
      entry.controller.abort(new Error('background UIA scan superseded'))
      this.pendingBgUiScans.delete(key)
    }
  }

  /** Clear cached UIA scan coverage for one root session. */
  clearSessionSecurityScans(sessionId: SessionId): void {
    this.securityScanCoveredBySession.delete(sessionId)
    this.bumpSecurityScanEpoch(sessionId)
    this.cancelPendingBgUiScans(sessionId)
    this.observedWithoutUiTreeBySession.delete(sessionId)
  }

  /** Clear cached UIA scan coverage across all sessions. */
  clearAllSecurityScans(): void {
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
    return {}
  }

  /** Find the tightest matching UI element hit by `stepItem` coordinates. */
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

    if (cached === undefined || (!isScreenTarget && !doesCachedEntryMatchTarget(cached, targetKey, targetLabel))) {
      return undefined
    }
    const candidatePoints = resolvePasswordGuardScreenPoints(captureStore, sessionId, stepItem.raw, cached, targetKey)
    if (candidatePoints.length === 0) return undefined
    const hits: UiElementNode[] = []
    for (const node of cached.elementsById.values()) {
      if (node.bounds.w <= 0 || node.bounds.h <= 0) continue
      if (candidatePoints.some(pt => isPointInsideBounds(pt.x, pt.y, node.bounds))) {
        hits.push(node)
      }
    }
    if (hits.length === 0) return undefined
    hits.sort((a, b) => (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h))
    return hits[0]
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
