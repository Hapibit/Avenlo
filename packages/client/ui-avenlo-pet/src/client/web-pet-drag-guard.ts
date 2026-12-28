/** Drag selection locking, safe pointer capture helpers, live drag bounds, and carrier window/theme bridges. */
import type { PetDesktopCommand } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta, PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import { isCompactMobileViewport } from './web-pet-carrier-geometry.ts'
import { computeWebThrowBounds, type WebThrowBounds } from './web-pet-physics.ts'

/** Handle controlling document-wide text-selection suppression during active pet drag gestures. */
export interface DragSelectionLock {
  acquire(): void
  release(): void
}

interface SelectionSnapshot {
  readonly rootUserSelect: string
  readonly rootUserSelectPriority: string
  readonly rootWebkitUserSelect: string
  readonly rootWebkitUserSelectPriority: string
  readonly bodyUserSelect: string
  readonly bodyUserSelectPriority: string
  readonly bodyWebkitUserSelect: string
  readonly bodyWebkitUserSelectPriority: string
}

/**
 * Create an idempotent document selection lock that blocks accidental text highlighting while dragging.
 * @param isActive Predicate indicating whether a drag gesture is currently active.
 * @returns Lock with `acquire()` and `release()` methods.
 */
export function createDragSelectionLock(isActive: () => boolean): DragSelectionLock {
  let snapshot: SelectionSnapshot | null = null

  const onSelectStart = (event: Event): void => {
    if (isActive()) {
      event.preventDefault()
    }
  }

  return {
    acquire() {
      if (snapshot !== null || typeof document === 'undefined') return
      const docEl = document.documentElement
      const bodyEl = document.body
      snapshot = {
        rootUserSelect: docEl.style.getPropertyValue('user-select'),
        rootUserSelectPriority: docEl.style.getPropertyPriority('user-select'),
        rootWebkitUserSelect: docEl.style.getPropertyValue('-webkit-user-select'),
        rootWebkitUserSelectPriority: docEl.style.getPropertyPriority('-webkit-user-select'),
        bodyUserSelect: bodyEl.style.getPropertyValue('user-select'),
        bodyUserSelectPriority: bodyEl.style.getPropertyPriority('user-select'),
        bodyWebkitUserSelect: bodyEl.style.getPropertyValue('-webkit-user-select'),
        bodyWebkitUserSelectPriority: bodyEl.style.getPropertyPriority('-webkit-user-select'),
      }
      docEl.style.setProperty('user-select', 'none', 'important')
      docEl.style.setProperty('-webkit-user-select', 'none', 'important')
      bodyEl.style.setProperty('user-select', 'none', 'important')
      bodyEl.style.setProperty('-webkit-user-select', 'none', 'important')
      document.addEventListener('selectstart', onSelectStart, true)
      if (typeof window !== 'undefined') {
        window.getSelection()?.removeAllRanges()
        window.addEventListener('selectstart', onSelectStart, true)
      }
    },
    release() {
      if (snapshot === null) return
      const saved = snapshot
      snapshot = null
      if (typeof document !== 'undefined') {
        const docEl = document.documentElement
        const bodyEl = document.body
        const restore = (style: CSSStyleDeclaration, prop: string, val: string, priority: string): void => {
          if (val === '') style.removeProperty(prop)
          else style.setProperty(prop, val, priority)
        }
        restore(docEl.style, 'user-select', saved.rootUserSelect, saved.rootUserSelectPriority)
        restore(docEl.style, '-webkit-user-select', saved.rootWebkitUserSelect, saved.rootWebkitUserSelectPriority)
        restore(bodyEl.style, 'user-select', saved.bodyUserSelect, saved.bodyUserSelectPriority)
        restore(bodyEl.style, '-webkit-user-select', saved.bodyWebkitUserSelect, saved.bodyWebkitUserSelectPriority)
        document.removeEventListener('selectstart', onSelectStart, true)
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('selectstart', onSelectStart, true)
      }
    },
  }
}

/**
 * Capture a pointer safely on `target` (falling back to `fallback`) without throwing on partial DOM shims.
 * @param target Preferred pointer capture element.
 * @param fallback Secondary container element.
 * @param pointerId Active pointer identifier.
 * @returns The captured element, or `null` if capture is unsupported or rejected.
 */
export function acquirePointerCaptureSafe(
  target: HTMLElement,
  fallback: HTMLElement,
  pointerId: number,
): HTMLElement | null {
  const tryCapture = (el: HTMLElement): boolean => {
    if (typeof el.setPointerCapture !== 'function') return false
    el.setPointerCapture(pointerId)
    return true
  }
  try {
    if (tryCapture(target)) return target
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] drag hitbox setPointerCapture fallback:', error)
    }
  }
  if (fallback !== target) {
    try {
      if (tryCapture(fallback)) return fallback
    } catch (error) {
      if (!(error instanceof DOMException)) {
        console.debug('[ui-avenlo-pet] drag setPointerCapture fallback to window:', error)
      }
    }
  }
  return null
}

/**
 * Release pointer capture only when the element supports `hasPointerCapture` and holds `pointerId`.
 * @param el Previously captured element, or `null`.
 * @param pointerId Active pointer identifier.
 */
export function releasePointerCaptureSafe(el: HTMLElement | null, pointerId: number): void {
  if (el === null) return
  if (typeof el.hasPointerCapture !== 'function' || typeof el.releasePointerCapture !== 'function') return
  try {
    if (el.hasPointerCapture(pointerId)) {
      el.releasePointerCapture(pointerId)
    }
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] drag releasePointerCapture fallback:', error)
    }
  }
}

/** Measure viewport drag bounds from live stage geometry with safe fallbacks for collapsed badges and jsdom. */
export function measureLiveDragBounds(
  slot: {
    readonly root: HTMLElement
    readonly stage: HTMLElement
    readonly bounds: { readonly width: number; readonly height: number }
  },
  leftSidebarWidth = 0,
): WebThrowBounds {
  const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1280
  const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
    ? window.innerHeight
    : 800
  const compact = isCompactMobileViewport()
  const stageRect = slot.stage.getBoundingClientRect()
  const isNarrowBadge = slot.root.dataset.narrowCollapsed === 'true'
  const fallbackH = isNarrowBadge ? 40 : slot.bounds.height
  const stageW = slot.stage.offsetWidth > 0
    ? slot.stage.offsetWidth
    : (stageRect.width > 0 ? stageRect.width : slot.bounds.width)
  const stageH = slot.stage.offsetHeight > 0
    ? slot.stage.offsetHeight
    : (stageRect.height > 0 ? stageRect.height : fallbackH)
  const rootWidth = slot.root.offsetWidth > 0 ? slot.root.offsetWidth : stageW
  const offsetLeft = slot.stage.offsetParent === slot.root && slot.stage.offsetLeft > 0
    ? slot.stage.offsetLeft
    : 0
  const offsetTop = slot.stage.offsetParent === slot.root && slot.stage.offsetTop > 0
    ? slot.stage.offsetTop
    : 0
  const minLeftPx = !compact && Number.isFinite(leftSidebarWidth) && leftSidebarWidth > 0
    ? Math.round(leftSidebarWidth) + 16
    : 0
  return computeWebThrowBounds(stageW, stageH, vw, vh, compact, offsetLeft, offsetTop, minLeftPx, rootWidth)
}

/** Clamp a 2D point strictly within `bounds`, replacing non-finite values with the minimum edge. */
export function clampPointToBounds(
  x: number,
  y: number,
  bounds: WebThrowBounds,
): { readonly x: number; readonly y: number } {
  return {
    x: Math.max(bounds.minX, Math.min(bounds.maxX, Number.isFinite(x) ? x : bounds.minX)),
    y: Math.max(bounds.minY, Math.min(bounds.maxY, Number.isFinite(y) ? y : bounds.minY)),
  }
}

/**
 * Observe theme subscription, root `style` attribute mutations, and system dark-mode media query changes.
 * @param options Disposer predicate, scheme reader, optional host subscription, and change callback.
 * @returns Cleanup function disconnecting all theme observers.
 */
export function bindCarrierThemeWatcher(options: {
  readonly isDisposed: () => boolean
  readonly getScheme: () => 'light' | 'dark'
  readonly subscribeTheme?: ((listener: (scheme: 'light' | 'dark') => void) => () => void) | undefined
  readonly onSchemeChange: (scheme: 'light' | 'dark') => void
}): () => void {
  const unsubscribeTheme = options.subscribeTheme?.((scheme) => {
    if (!options.isDisposed()) options.onSchemeChange(scheme)
  })
  let rootStyleObserver: MutationObserver | undefined
  if (typeof MutationObserver === 'function') {
    rootStyleObserver = new MutationObserver(() => {
      if (!options.isDisposed()) options.onSchemeChange(options.getScheme())
    })
    rootStyleObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
  }
  const darkMediaQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : undefined
  const onMediaSchemeChange = (): void => {
    if (!options.isDisposed()) options.onSchemeChange(options.getScheme())
  }
  darkMediaQuery?.addEventListener('change', onMediaSchemeChange)
  return () => {
    unsubscribeTheme?.()
    rootStyleObserver?.disconnect()
    darkMediaQuery?.removeEventListener('change', onMediaSchemeChange)
  }
}

/**
 * Attach carrier-level window event bridges (`panic-hide-pet`, `pet-speech-phase`, and `resize`).
 * @param options Event callbacks and disposal predicate.
 * @returns Cleanup function removing all window listeners.
 */
export function bindCarrierWindowBridge(options: {
  readonly isDisposed: () => boolean
  readonly defaultPetKey: string
  readonly onPanicHide: (hidden: boolean) => void
  readonly onSpeechPhase: (payload: {
    readonly petId: string
    readonly generation: number | undefined
    readonly phase: 'preparing' | 'speaking' | 'idle'
    readonly text: string | undefined
    readonly canReplay: boolean
  }) => void
  readonly onResize: () => void
}): () => void {
  const onPanicHidePet = (event: Event): void => {
    const detail = (event as CustomEvent<{ hidden?: unknown } | null | undefined>).detail
    if (detail !== null && detail !== undefined && typeof detail === 'object' && typeof detail.hidden === 'boolean') {
      options.onPanicHide(detail.hidden)
    }
  }
  const onSpeechPhase = (event: Event): void => {
    if (options.isDisposed()) return
    const raw: unknown = (event as CustomEvent<unknown>).detail
    if (typeof raw !== 'object' || raw === null) return
    const detail = raw as {
      petId?: unknown
      generation?: unknown
      phase?: unknown
      text?: unknown
      canReplay?: unknown
    }
    const phase = detail.phase
    if (phase !== 'preparing' && phase !== 'speaking' && phase !== 'idle') return
    options.onSpeechPhase({
      petId: typeof detail.petId === 'string' && detail.petId.length > 0 ? detail.petId : options.defaultPetKey,
      generation: typeof detail.generation === 'number' ? detail.generation : undefined,
      phase,
      text: typeof detail.text === 'string' ? detail.text : undefined,
      canReplay: detail.canReplay === true,
    })
  }
  const onWindowResize = (): void => {
    options.onResize()
  }
  window.addEventListener('avenlo:panic-hide-pet', onPanicHidePet)
  window.addEventListener('avenlo:pet-speech-phase', onSpeechPhase)
  window.addEventListener('resize', onWindowResize)
  return () => {
    window.removeEventListener('avenlo:panic-hide-pet', onPanicHidePet)
    window.removeEventListener('avenlo:pet-speech-phase', onSpeechPhase)
    window.removeEventListener('resize', onWindowResize)
  }
}

/** Pick a stationary, mirror-safe random action clip while avoiding recently played names. */
export function pickRandomStationaryAction(input: {
  readonly actions: readonly PetActionMeta[]
  readonly actionNames: readonly string[]
  readonly hasAsset: (name: string) => boolean
  readonly facing: 'left' | 'right'
  readonly recentActionNames: readonly string[]
}): { readonly name: string; readonly trackRecent: boolean } | undefined {
  const stationary = input.actions.filter(
    action => action.role === 'action'
      && action.pool !== 'sleep'
      && action.pool !== 'drag'
      && action.pool !== 'move'
      && action.pool !== 'turn'
      && input.hasAsset(action.name),
  )
  const mirrorSafe = stationary.filter(action => input.facing === 'left' || action.noMirror !== true)
  const candidates = mirrorSafe.length > 0 ? mirrorSafe : stationary
  if (candidates.length === 0) {
    if (input.actionNames.length === 0) return undefined
    const fallbackName = input.actionNames[Math.floor(Math.random() * input.actionNames.length)]
    return fallbackName === undefined ? undefined : { name: fallbackName, trackRecent: false }
  }
  const recent = new Set(input.recentActionNames)
  const filtered = candidates.filter(action => !recent.has(action.name))
  const pool = filtered.length > 0 ? filtered : candidates
  const picked = pool[Math.floor(Math.random() * pool.length)]
  return picked === undefined ? undefined : { name: picked.name, trackRecent: true }
}

/** Merge an incoming `companion-state` desktop command onto the slot's existing state snapshot. */
export function mergeCompanionStateCommand(
  prev: PetCompanionState | undefined,
  cmd: Extract<PetDesktopCommand, { kind: 'companion-state' }>,
): PetCompanionState {
  return {
    ...(prev ?? {}),
    ...(cmd.petName !== undefined ? { petName: cmd.petName } : {}),
    ...(cmd.mood !== undefined ? { mood: { ...cmd.mood } } : {}),
    ...(cmd.vitals !== undefined ? { vitals: { ...cmd.vitals } } : {}),
    ...(cmd.moodLabel !== undefined ? { moodLabel: cmd.moodLabel } : {}),
    ...(cmd.anger !== undefined ? { anger: cmd.anger } : {}),
    ...(cmd.activity !== undefined ? { activity: cmd.activity } : {}),
    ...(cmd.primarySide !== undefined ? { primarySide: cmd.primarySide } : {}),
    ...(cmd.vibePreset !== undefined ? { vibePreset: cmd.vibePreset } : {}),
    ...(cmd.fullscreenSuppressed !== undefined ? { fullscreenSuppressed: cmd.fullscreenSuppressed } : {}),
    ...(cmd.silent !== undefined ? { silent: cmd.silent } : {}),
    ...(cmd.voiceCallActive !== undefined ? { voiceCallActive: cmd.voiceCallActive } : {}),
    ...(cmd.resting !== undefined ? { resting: cmd.resting } : {}),
  }
}
