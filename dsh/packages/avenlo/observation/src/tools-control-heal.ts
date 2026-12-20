/**
 * Bounded local self-healing helpers (`bring_to_front` and UIA element re-resolution)
 * extracted from `tools-control.ts` to keep control orchestration modular and within line limits.
 * @module @deepseek-ai/dsh-avenlo-observation/src/tools-control-heal
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyObservationRisk, normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import type { ObservationStateRegistry } from './state.ts'
import { isExtendedBackend, runWithAbortSignal, type ObservationCaptureStore } from './tools-capture.ts'
import { computeElementCenter } from './tools-fast-control.ts'
import { matchFreshUiElementNode, type ObservationGuardStore, type ResolvedRawStep } from './tools-verify.ts'
import { ObservationError } from './types.ts'
import type {
  ObservationAtomicAction,
  ObservationBackend,
  ScreenInspectionResult,
  StableWindowHandle,
} from './types.ts'
import { assertSignalNotAborted, sanitizeUiTreeSnapshot } from './ui-tree-utils.ts'

/** Subset of control runtime dependencies required for bounded self-healing recovery. */
export interface ControlHealRuntime {
  readonly consent: ObservationConsentManager
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly guardStore: ObservationGuardStore
}

/**
 * Verify that session `pluginState` and `controlGeneration` have not changed since consent acquisition.
 * @param runtime - Consent & state registries.
 * @param sessionId - Root session identity.
 * @param expectedGeneration - Captured `states.generation(sessionId)`.
 * @param expectedControlGen - Captured `consent.controlGeneration(sessionId)`.
 * @param message - Denial message thrown when authorization changed.
 * @param cause - Optional underlying error cause.
 */
export function assertControlAuthUnchanged(
  runtime: Pick<ControlHealRuntime, 'consent' | 'states'>,
  sessionId: SessionId,
  expectedGeneration: number,
  expectedControlGen: number,
  message: string,
  cause?: unknown,
): void {
  if (
    runtime.states.generation(sessionId) !== expectedGeneration
    || runtime.consent.controlGeneration(sessionId) !== expectedControlGen
  ) {
    throw new ObservationError('CONTROL_DENIED', message, cause === undefined ? undefined : { cause })
  }
}

/**
 * Attempt to raise the verified target window to the foreground for bounded focus-recovery retries.
 * @param runtime - Guard, capture, and state registries.
 * @param sessionId - Root session identity.
 * @param targetLabel - Normalized target selector.
 * @param backend - Active observation backend.
 * @param preferredHandle - Optional pre-resolved window handle.
 * @param signal - Cancellation signal.
 * @returns `true` when `bringToFront` reported success.
 */
export async function tryBringTargetToFront(
  runtime: Pick<ControlHealRuntime, 'captureStore' | 'guardStore' | 'states'>,
  sessionId: SessionId,
  targetLabel: string,
  backend: ObservationBackend,
  preferredHandle: StableWindowHandle | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isExtendedBackend(backend) || backend.bringToFront === undefined) return false
  let handle: { readonly pid: number; readonly windowId: string } | undefined
  if (preferredHandle !== undefined && preferredHandle.pid > 0 && preferredHandle.windowId.length > 0) {
    handle = { pid: preferredHandle.pid, windowId: preferredHandle.windowId }
  } else {
    const meta = runtime.guardStore.resolveWindowMetaForTarget({
      captureStore: runtime.captureStore,
      states: runtime.states,
      sessionId,
      targetLabel,
      cached: runtime.captureStore.getUiTree(sessionId),
    })
    if (meta.pid !== undefined && meta.pid > 0 && meta.windowId !== undefined && meta.windowId.length > 0) {
      handle = { pid: meta.pid, windowId: meta.windowId }
    }
  }
  return handle !== undefined ? await backend.bringToFront(handle, signal) : false
}

/**
 * Re-inspect the target window's UIA tree once and re-resolve stale `element_id` / coordinates
 * while enforcing password and R2 risk boundaries.
 * @param runtime - Host consent, state, capture, and guard registries.
 * @param options - Current stale dispatch details and session generations.
 * @returns Refreshed action, step metadata, optional coordinates, and handle; or `undefined` if unresolved.
 */
export async function tryResolveFreshUiaDispatch(
  runtime: ControlHealRuntime,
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
      backend.inspectScreen({ target: targetLabel, includeScreenshot: false, includeUiTree: true }, signal),
    )
  } catch {
    assertSignalNotAborted(signal)
    return undefined
  }
  assertSignalNotAborted(signal)
  assertControlAuthUnchanged(
    runtime,
    sessionId,
    options.expectedGeneration,
    options.expectedControlGen,
    'observation: 控制授权在本地自愈期间被撤销，已拦截重放操作',
  )
  const freshTree = inspection.uiTree !== undefined ? sanitizeUiTreeSnapshot(inspection.uiTree) : undefined
  if (freshTree === undefined || freshTree.elements.length === 0) return undefined
  if (
    currentHandle !== undefined
    && freshTree.windowId !== undefined
    && (freshTree.windowId !== currentHandle.windowId || freshTree.pid !== currentHandle.pid)
  ) {
    return undefined
  }

  const matchedNode = matchFreshUiElementNode(freshTree.elements, {
    ...pickDefined({
      elementId: resolvedElementId,
      automationId: currentMeta?.elementNode?.automationId ?? ('automationId' in action ? action.automationId : undefined),
      name: currentMeta?.elementNode?.name ?? ('name' in action ? action.name : undefined),
      role: currentMeta?.elementNode?.role ?? ('controlType' in action ? action.controlType : undefined),
    }),
  })
  if (matchedNode === undefined) return undefined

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
  const freshCenter = computeElementCenter(matchedNode)
  if (options.requireChangedNode) {
    const prevCenter = prevNode === undefined ? undefined : computeElementCenter(prevNode)
    if (
      prevCenter !== undefined
      && freshToken === currentMeta?.elementToken
      && freshSnapshotId === currentMeta?.snapshotId
      && prevCenter.x === freshCenter.x
      && prevCenter.y === freshCenter.y
    ) {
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
  if (storedEntry !== undefined) runtime.guardStore.recordSessionPasswordGuards(sessionId, storedEntry)
  const updatedHandle = runtime.captureStore.getUiTree(sessionId)?.windowHandle ?? currentHandle

  const nextMeta: ResolvedRawStep = {
    ...(currentMeta ?? { raw: { action: action.kind, target: targetLabel } }),
    resolvedElementId: matchedNode.id,
    ...pickDefined({ elementToken: freshToken, snapshotId: freshSnapshotId }),
    elementNode: matchedNode,
  }

  let nextAction: ObservationAtomicAction = action
  let nextScreenCoords: { readonly x: number; readonly y: number } | undefined
  if (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'triple_click' || action.kind === 'hover') {
    nextAction = { ...action, x: freshCenter.x, y: freshCenter.y, coordinateSpace: 'screen' }
    nextScreenCoords = freshCenter
  } else if (action.kind === 'invoke_element' || action.kind === 'set_value') {
    nextAction = {
      ...action,
      ...(matchedNode.automationId === undefined ? {} : { automationId: matchedNode.automationId }),
      ...(matchedNode.name.length > 0 ? { name: matchedNode.name } : {}),
      ...(matchedNode.role.length > 0 ? { controlType: matchedNode.role } : {}),
    }
  }

  return {
    action: nextAction,
    meta: nextMeta,
    ...(nextScreenCoords === undefined ? {} : { screenCoords: nextScreenCoords }),
    ...(updatedHandle === undefined ? {} : { handle: updatedHandle }),
  }
}
