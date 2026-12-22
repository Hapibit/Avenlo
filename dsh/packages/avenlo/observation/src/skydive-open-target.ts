/**
 * Zero-LLM Skydive named-target direct resolver ("打开/点击 X").
 * Resolves only strictly-unique exact matches (running window -> current-screen element ->
 * desktop icon via `Win+D` -> Start search for known app aliases), verifies foreground arrival,
 * and returns a delegable non-dispatch reason (`target_not_found` / `target_ambiguous`) otherwise.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-open-target
 */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ObservationCaptureStore } from './capture-store.ts'
import type { ObservationConsentManager } from './consent.ts'
import { parseScreenScope } from './screen-target.ts'
import { fetchSkydiveElements } from './skydive-elements.ts'
import { resolveFastActionHardBudgetMs } from './skydive-fast-input.ts'
import type { SkydiveThreePlaneRuntime } from './skydive-three-plane.ts'
import type { SkydiveTraceWriter } from './skydive-trace.ts'
import { isExtendedBackend } from './tools-capture.ts'
import { computeElementCenter } from './tools-fast-control.ts'
import type {
  ObservationAtomicAction,
  ObservationBackend,
  ObservedWindow,
  SkydiveReflexKeyRequest,
  SkydiveReflexKeyResult,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import { waitWithAbortSignal } from './ui-tree-utils.ts'
import { isAvenloOwnedPid } from './win32-focus.ts'

interface AppAliasEntry {
  readonly names: readonly string[]
  readonly processes: readonly string[]
  readonly windowTitles?: readonly string[]
  readonly search: string
}

const APP_ALIASES: readonly AppAliasEntry[] = [
  { names: ['谷歌浏览器', '谷歌', 'chrome', 'google chrome'], processes: ['chrome'], search: 'chrome' },
  { names: ['edge', '微软浏览器', 'microsoft edge'], processes: ['msedge'], search: 'edge' },
  { names: ['火狐', '火狐浏览器', 'firefox', 'mozilla firefox'], processes: ['firefox'], search: 'firefox' },
  { names: ['记事本', 'notepad'], processes: ['notepad'], search: 'notepad' },
  { names: ['计算器', 'calculator'], processes: ['calculatorapp'], windowTitles: ['计算器', 'calculator'], search: 'calculator' },
  { names: ['微信', 'wechat', 'weixin'], processes: ['weixin', 'wechat'], search: 'wechat' },
  { names: ['qq'], processes: ['qq'], search: 'qq' },
  { names: ['vscode', 'vs code', 'code', 'visual studio code'], processes: ['code'], search: 'code' },
  { names: ['画图', 'paint'], processes: ['mspaint'], search: 'mspaint' },
  { names: ['设置', 'settings'], processes: ['systemsettings'], windowTitles: ['设置', 'settings'], search: 'settings' },
]

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button', 'pushbutton', 'togglebutton', 'menubutton', 'edit', 'textbox',
  'tabitem', 'menuitem', 'hyperlink', 'link', 'checkbox', 'combobox',
  'listitem', 'dataitem', 'radiobutton', 'slider', 'spinner', 'splitbutton',
  'treeitem', 'switch', 'toggle',
])

const START_SEARCH_HOSTS: ReadonlySet<string> = new Set([
  'searchhost',
  'startmenuexperiencehost',
  'searchapp',
  'shellexperiencehost',
  'searchui',
])

const CAPABILITY_REFRESH_LEAD_MS = 2_000
const SCREEN_ELEMENT_BUDGET_MS = 450
const DESKTOP_ELEMENT_BUDGET_MS = 700
const BRING_TO_FRONT_WAIT_MS = 150
const DESKTOP_MINIMIZE_WAIT_MS = 300
const START_OPEN_POLL_MS = 100
const START_OPEN_TIMEOUT_MS = 600
const START_SEARCH_WAIT_MS = 500
const VERIFY_POLL_MS = 250
const VERIFY_TIMEOUT_MS = 4_000

/** Dependencies wiring {@link runSkydiveNamedTarget} into the observation plugin instance. */
export interface SkydiveNamedTargetDeps {
  readonly threePlane: SkydiveThreePlaneRuntime
  readonly consent: Pick<ObservationConsentManager, 'getControlSignal' | 'hasSessionGrant' | 'grantTarget'>
  readonly resolveBackend: () => ObservationBackend
  readonly trace: SkydiveTraceWriter
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly isPaused?: (sessionId: SessionId) => boolean
  readonly beginPlan?: (sessionId: SessionId) => { readonly signal: AbortSignal; readonly done: () => void }
  readonly subscribeInterrupt?: (sessionId: SessionId, listener: () => void) => () => void
  readonly waitTakeoverReady?: (sessionId: SessionId, signal: AbortSignal) => Promise<boolean>
}

function normalizeRole(role: string): string {
  return role.trim().toLowerCase().replace(/^controltype\./u, '').replace(/control$/u, '')
}

/** Normalize app/control labels for strict exact comparison (case, width, punctuation, `.exe`, shortcut suffix). */
export function normalizeTargetName(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.exe$/iu, '')
    .replace(/[-_\s]*(?:快捷方式|shortcut)$/iu, '')
    .replace(/(?![+#])[\s\p{P}\p{S}]/gu, '')
}

function resolveAlias(rawName: string): AppAliasEntry | undefined {
  const norm = normalizeTargetName(rawName)
  if (norm.length === 0) return undefined
  return APP_ALIASES.find(entry => entry.names.some(alias => normalizeTargetName(alias) === norm))
}

function buildCandidates(rawName: string, alias: AppAliasEntry | undefined): Set<string> {
  const set = new Set<string>()
  const base = normalizeTargetName(rawName)
  if (base.length > 0) set.add(base)
  if (alias !== undefined) {
    for (const candidate of alias.names) {
      const norm = normalizeTargetName(candidate)
      if (norm.length > 0) set.add(norm)
    }
  }
  return set
}

function findUniqueElement(
  tree: UiTreeSnapshot | undefined,
  candidates: ReadonlySet<string>,
  onlyListItem = false,
): { readonly status: 'unique'; readonly node: UiElementNode } | { readonly status: 'none' | 'ambiguous' } {
  if (tree === undefined || candidates.size === 0) return { status: 'none' }
  let matched: UiElementNode | undefined
  for (const node of tree.elements) {
    if (node.enabled === false || node.isPassword === true) continue
    if (node.bounds.w < 4 || node.bounds.h < 4) continue
    const role = normalizeRole(node.role)
    if (onlyListItem ? role !== 'listitem' : !INTERACTIVE_ROLES.has(role)) continue
    const norm = normalizeTargetName(node.name)
    if (norm.length === 0 || !candidates.has(norm)) continue
    if (matched !== undefined) return { status: 'ambiguous' }
    matched = node
  }
  return matched === undefined ? { status: 'none' } : { status: 'unique', node: matched }
}

function isAvenloWindow(win: ObservedWindow): boolean {
  return isAvenloOwnedPid(win.id) || win.processName.toLowerCase().includes('avenlo')
}

function isDesktopWindow(win: ObservedWindow | undefined): boolean {
  if (win === undefined) return false
  const proc = win.processName.toLowerCase().replace(/\.exe$/iu, '')
  const title = win.title.trim().toLowerCase()
  return proc === 'explorer' && title === 'program manager'
}

function isStartSearchWindow(win: ObservedWindow | undefined): boolean {
  if (win === undefined) return false
  const proc = win.processName.toLowerCase().replace(/\.exe$/iu, '')
  return START_SEARCH_HOSTS.has(proc)
}

function matchesTargetWindow(win: ObservedWindow, alias: AppAliasEntry | undefined, normName: string): boolean {
  if (isAvenloWindow(win)) return false
  if (alias !== undefined) {
    const proc = win.processName.toLowerCase().replace(/\.exe$/iu, '')
    if (alias.processes.includes(proc)) return true
    if (alias.windowTitles !== undefined && proc === 'applicationframehost') {
      const winTitle = normalizeTargetName(win.title)
      return winTitle.length > 0 && alias.windowTitles.some(t => normalizeTargetName(t) === winTitle)
    }
    return false
  }
  return normName.length > 0 && normalizeTargetName(win.title) === normName
}

function pickOrderedTargetWindows(
  windows: readonly ObservedWindow[],
  alias: AppAliasEntry | undefined,
  normName: string,
  candidates: ReadonlySet<string>,
): readonly ObservedWindow[] {
  const matched = windows.filter(win => matchesTargetWindow(win, alias, normName))
  if (matched.length <= 1) return matched
  const score = (win: ObservedWindow): number => {
    let s = 0
    if (win.isForeground === true) s += 100
    const proc = win.processName.toLowerCase().replace(/\.exe$/iu, '')
    // Windows 11 hosts UWP apps (Settings, Calculator) in ApplicationFrameHost; focusing the frame host works when core is cloaked.
    if (alias?.windowTitles !== undefined && proc === 'applicationframehost') s += 40
    const normTitle = normalizeTargetName(win.title)
    if (normTitle.length > 0 && normTitle === normName) s += 30
    else if (normTitle.length > 0 && candidates.has(normTitle)) s += 20
    return s
  }
  return [...matched].sort((a, b) => score(b) - score(a))
}

function checkAborted(signal: AbortSignal, isPaused: ((sid: SessionId) => boolean) | undefined, sessionId: SessionId): boolean {
  return signal.aborted || isPaused?.(sessionId) === true
}

async function waitMs(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  try {
    await waitWithAbortSignal(ms, signal)
    return !signal.aborted
  } catch {
    return false
  }
}

async function safeListWindows(backend: ObservationBackend, signal: AbortSignal): Promise<readonly ObservedWindow[]> {
  if (signal.aborted) return []
  try {
    return await backend.listWindows(signal)
  } catch {
    return []
  }
}

async function safeFetchElements(backend: ObservationBackend, signal: AbortSignal, budgetMs: number): Promise<UiTreeSnapshot | undefined> {
  if (signal.aborted) return undefined
  try {
    return await fetchSkydiveElements(backend, signal, budgetMs)
  } catch {
    return undefined
  }
}

async function safeBringToFront(
  backend: ObservationBackend,
  window: { readonly pid: number; readonly windowId: string },
  signal: AbortSignal,
): Promise<boolean> {
  if (!isExtendedBackend(backend) || backend.bringToFront === undefined) return false
  try {
    return await backend.bringToFront(window, signal)
  } catch {
    return false
  }
}

/**
 * Execute a strictly-unique voice `"打开/点击 X"` command without calling the main LLM.
 * Returns `{ handled: false, reason: 'target_not_found' | 'target_ambiguous' }` when zero OS input
 * was sent so voice can cleanly delegate to the model.
 */
export async function runSkydiveNamedTarget(
  deps: SkydiveNamedTargetDeps,
  sessionId: SessionId,
  req: SkydiveReflexKeyRequest,
): Promise<SkydiveReflexKeyResult> {
  const rawName = (req.name ?? '').trim()
  const normName = normalizeTargetName(rawName)
  if (normName.length === 0) return { handled: false, reason: 'target_not_found' }
  const alias = resolveAlias(rawName)
  const candidates = buildCandidates(rawName, alias)
  const controlSignal = deps.consent.getControlSignal(sessionId)
  if (checkAborted(controlSignal, deps.isPaused, sessionId)) return { handled: false, reason: 'control_stopped' }
  const plan = deps.beginPlan?.(sessionId)
  const flowCtrl = new AbortController()
  const unsubscribeInterrupt = deps.subscribeInterrupt?.(sessionId, () => { flowCtrl.abort() })
  const flowSignal = AbortSignal.any([controlSignal, flowCtrl.signal, ...(plan ? [plan.signal] : [])])
  const backend = deps.resolveBackend()
  let mutatedOs = false

  const isStopped = (): boolean => {
    if (flowSignal.aborted) return true
    if (deps.isPaused?.(sessionId) === true) {
      flowCtrl.abort()
      return true
    }
    return false
  }

  const failNonDelegable = (): SkydiveReflexKeyResult => ({
    handled: false,
    reason: isStopped() ? 'control_stopped' : 'unconfirmed_input',
  })

  const finalize = (result: SkydiveReflexKeyResult): SkydiveReflexKeyResult => {
    if (result.handled || !mutatedOs) return result
    if (result.reason === 'control_stopped' || result.reason === 'unconfirmed_input') return result
    return failNonDelegable()
  }

  const dispatch = async (
    action: ObservationAtomicAction,
    verifyBeforeSend?: () => Promise<boolean>,
    verifyOnlyIfAsyncPrep = false,
  ): Promise<SkydiveReflexKeyResult> => {
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    let didAsyncPrep = false
    if (deps.waitTakeoverReady !== undefined) {
      didAsyncPrep = true
      const ready = await deps.waitTakeoverReady(sessionId, flowSignal)
      if (!ready) {
        return mutatedOs ? failNonDelegable() : { handled: false, reason: isStopped() ? 'control_stopped' : 'lease_not_armed' }
      }
      if (isStopped()) return { handled: false, reason: 'control_stopped' }
    }
    if (!deps.consent.hasSessionGrant(sessionId, 'control', 'screen')) {
      deps.consent.grantTarget(sessionId, 'control', 'screen')
    }
    const curGen = deps.getCaptureStore()?.perceptionGeneration(sessionId)
    let cap = deps.threePlane.capabilities.get(sessionId)
    const capExpiring = cap !== undefined && cap.expiresAt <= Date.now() + CAPABILITY_REFRESH_LEAD_MS
    if (
      !cap
      || capExpiring
      || parseScreenScope(cap.targetLabel) === undefined
      || (curGen !== undefined && cap.perceptionGeneration !== curGen)
    ) {
      cap = deps.threePlane.capabilities.prepare(sessionId, { targetLabel: 'screen' })
      if (!cap) {
        didAsyncPrep = true
        const actionPoint = 'x' in action && typeof action.x === 'number' && 'y' in action && typeof action.y === 'number'
          ? { x: action.x, y: action.y }
          : undefined
        const point = await deps.threePlane.capabilities.preparePointVerified(
          sessionId,
          { targetLabel: 'screen', actionKind: action.kind, ...(actionPoint === undefined ? {} : { point: actionPoint }) },
          flowSignal,
        )
        if (!point.ok) return mutatedOs ? failNonDelegable() : { handled: false, reason: point.reason }
        cap = point.capability
      }
    }
    if (verifyBeforeSend !== undefined && (!verifyOnlyIfAsyncPrep || didAsyncPrep) && !await verifyBeforeSend()) {
      return { handled: false, reason: isStopped() ? 'control_stopped' : 'unconfirmed_input' }
    }
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    const wasMutated = mutatedOs
    mutatedOs = true
    const res = await deps.threePlane.fastInput.dispatchFast({
      requestId: randomUUID(), sessionId, leaseId: cap.leaseId, targetLabel: cap.targetLabel,
      targetIdentity: cap.target, perceptionGeneration: cap.perceptionGeneration,
      securityGeneration: cap.securityGeneration, action, riskTier: 'R0',
      deadlineAt: performance.now() + resolveFastActionHardBudgetMs(action.kind), source: 'voice-reflex', requiresVerification: false,
    }, cap)
    if (res.status === 'input_ack') {
      const traceId = req.traceId ?? deps.trace.getActiveTraceId(sessionId)
      if (traceId) {
        const dur = res.timings.native_input_ack_at !== undefined && res.timings.native_dispatch_start_at !== undefined
          ? Math.max(0, Math.round((res.timings.native_input_ack_at - res.timings.native_dispatch_start_at) * 100) / 100)
          : undefined
        deps.trace.write({
          traceId, sessionId, stage: 'input_ack', route: 'local_reflex', action: action.kind,
          ts: Date.now(), ...(dur === undefined ? {} : { durationMs: dur }),
        })
      }
      return { handled: true, fastKeyboard: res.fastKeyboard === true }
    }
    if (res.status === 'fast_path_unavailable') {
      if (!wasMutated) {
        mutatedOs = false
        return { handled: false, reason: res.reason }
      }
      return failNonDelegable()
    }
    if (res.preInputFailed === true && !wasMutated) {
      mutatedOs = false
      return { handled: false, reason: 'requires_control_review' }
    }
    return failNonDelegable()
  }

  const verifyForeground = async (): Promise<SkydiveReflexKeyResult> => {
    const deadline = Date.now() + VERIFY_TIMEOUT_MS
    while (true) {
      if (isStopped()) return { handled: false, reason: 'control_stopped' }
      const wins = await safeListWindows(backend, flowSignal)
      if (isStopped()) return { handled: false, reason: 'control_stopped' }
      const fg = wins.find(win => win.isForeground === true)
      if (fg !== undefined && matchesTargetWindow(fg, alias, normName)) return { handled: true }
      if (Date.now() >= deadline) return { handled: false, reason: 'unconfirmed_input' }
      if (!await waitMs(VERIFY_POLL_MS, flowSignal)) return { handled: false, reason: 'control_stopped' }
    }
  }

  const waitForStartForeground = async (timeoutMs: number): Promise<'ok' | 'aborted' | 'missing'> => {
    const deadline = Date.now() + timeoutMs
    while (true) {
      if (isStopped()) return 'aborted'
      const wins = await safeListWindows(backend, flowSignal)
      if (isStopped()) return 'aborted'
      const fg = wins.find(win => win.isForeground === true)
      if (isStartSearchWindow(fg)) return 'ok'
      if (Date.now() >= deadline) return 'missing'
      if (!await waitMs(START_OPEN_POLL_MS, flowSignal)) return 'aborted'
    }
  }

  const clickNode = async (node: UiElementNode, forceDouble: boolean): Promise<SkydiveReflexKeyResult> => {
    const center = computeElementCenter(node)
    const kind = forceDouble ? 'double_click' : 'click'
    return dispatch({ kind, target: 'screen', x: center.x, y: center.y, button: 'left', coordinateSpace: 'screen' })
  }

  const runOpenFlow = async (checkScreen: boolean): Promise<SkydiveReflexKeyResult> => {
    // O1: running window -> bringToFront
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    const windows = await safeListWindows(backend, flowSignal)
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    const ordered = pickOrderedTargetWindows(windows, alias, normName, candidates)
    const existing = ordered[0]
    if (existing !== undefined) {
      if (existing.isForeground === true) return { handled: true }
      const focusable = ordered.filter(win => win.windowId !== undefined && win.windowId.length > 0)
      if (focusable.length > 0) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const candidate = focusable[Math.min(attempt, focusable.length - 1)]
          if (candidate?.windowId === undefined) break
          if (isStopped()) return { handled: false, reason: 'control_stopped' }
          mutatedOs = true
          const brought = await safeBringToFront(backend, { pid: candidate.id, windowId: candidate.windowId }, flowSignal)
          if (isStopped()) return { handled: false, reason: 'control_stopped' }
          if (brought) {
            if (!await waitMs(BRING_TO_FRONT_WAIT_MS, flowSignal)) return { handled: false, reason: 'control_stopped' }
            const after = await safeListWindows(backend, flowSignal)
            if (isStopped()) return { handled: false, reason: 'control_stopped' }
            const fg = after.find(win => win.isForeground === true)
            if (fg !== undefined && matchesTargetWindow(fg, alias, normName)) return { handled: true }
          } else if (attempt === 0) {
            if (!await waitMs(BRING_TO_FRONT_WAIT_MS, flowSignal)) return { handled: false, reason: 'control_stopped' }
          }
        }
        return failNonDelegable()
      }
    }
    if (isStopped()) return { handled: false, reason: 'control_stopped' }

    // O2: current screen unique element
    if (checkScreen) {
      const screenTree = await safeFetchElements(backend, flowSignal, SCREEN_ELEMENT_BUDGET_MS)
      if (isStopped()) return { handled: false, reason: 'control_stopped' }
      const hit = findUniqueElement(screenTree, candidates)
      if (hit.status === 'ambiguous') return { handled: false, reason: 'target_ambiguous' }
      if (hit.status === 'unique') {
        const res = await clickNode(hit.node, normalizeRole(hit.node.role) === 'listitem')
        if (!res.handled) return res
        return alias !== undefined ? verifyForeground() : { handled: true }
      }
    }
    if (alias === undefined) return { handled: false, reason: 'target_not_found' }
    if (isStopped()) return { handled: false, reason: 'control_stopped' }

    // O3: minimize to desktop via Win+D and double-click matching desktop icon
    const fgNow = (await safeListWindows(backend, flowSignal)).find(win => win.isForeground === true)
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    if (!isDesktopWindow(fgNow)) {
      const minRes = await dispatch({ kind: 'hotkey', target: 'screen', keys: ['Win', 'd'] })
      if (!minRes.handled) return minRes
      if (!await waitMs(DESKTOP_MINIMIZE_WAIT_MS, flowSignal)) return { handled: false, reason: 'control_stopped' }
    }
    const desktopTree = await safeFetchElements(backend, flowSignal, DESKTOP_ELEMENT_BUDGET_MS)
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    const desktopHit = findUniqueElement(desktopTree, candidates, true)
    if (desktopHit.status === 'ambiguous') return mutatedOs ? failNonDelegable() : { handled: false, reason: 'target_ambiguous' }
    if (desktopHit.status === 'unique') {
      const res = await clickNode(desktopHit.node, true)
      if (!res.handled) return res
      return verifyForeground()
    }
    if (isStopped()) return { handled: false, reason: 'control_stopped' }

    // O4: Start menu search fallback for known app aliases
    const winKey = await dispatch({ kind: 'hotkey', target: 'screen', keys: ['Win'] })
    if (!winKey.handled) return winKey
    const startReady = await waitForStartForeground(START_OPEN_TIMEOUT_MS)
    if (startReady === 'aborted') return { handled: false, reason: 'control_stopped' }
    if (startReady === 'missing') return { handled: false, reason: 'unconfirmed_input' }
    const startStillForeground = async (): Promise<boolean> => {
      const fg = (await safeListWindows(backend, flowSignal)).find(win => win.isForeground === true)
      return !isStopped() && isStartSearchWindow(fg)
    }
    const typed = await dispatch({ kind: 'type_text', target: 'screen', text: alias.search }, startStillForeground, true)
    if (!typed.handled) return typed
    if (!await waitMs(START_SEARCH_WAIT_MS, flowSignal)) return { handled: false, reason: 'control_stopped' }
    const enter = await dispatch({ kind: 'press_key', target: 'screen', key: 'Enter' }, startStillForeground)
    if (!enter.handled) return enter
    return verifyForeground()
  }

  try {
    if (isStopped()) return { handled: false, reason: 'control_stopped' }
    if (req.kind === 'click') {
      const screenTree = await safeFetchElements(backend, flowSignal, SCREEN_ELEMENT_BUDGET_MS)
      if (isStopped()) return { handled: false, reason: 'control_stopped' }
      const hit = findUniqueElement(screenTree, candidates)
      if (hit.status === 'unique') return finalize(await clickNode(hit.node, false))
      if (hit.status === 'ambiguous') return finalize({ handled: false, reason: 'target_ambiguous' })
      if (alias !== undefined) return finalize(await runOpenFlow(false))
      return finalize({ handled: false, reason: 'target_not_found' })
    }
    return finalize(await runOpenFlow(true))
  } finally {
    unsubscribeInterrupt?.()
    plan?.done()
  }
}
