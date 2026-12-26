/** Electron displays the call. The primary renderer owns the microphone, task and approvals. */
import { useEffect, useRef, useState } from 'react'

export type SkydiveVoicePhase = 'idle' | 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error'
export type SkydiveMediaState = 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'

function quantizeVoiceLevel(phase: SkydiveVoicePhase, level: number): number {
  if (phase !== 'listening' && phase !== 'speaking') return 0
  if (!Number.isFinite(level)) return 0
  return Math.round(Math.min(1, Math.max(0, level)) * 100) / 100
}

export type DesktopAction =
  | { readonly type: 'toggle' | 'exit' | 'emergency' | 'unavailable' | 'pending' | 'ready' }
  | { readonly type: 'stop' | 'voice'; readonly sessionId: string }

export interface DesktopState {
  readonly enabled: boolean
  readonly sessionId: string
  readonly caption?: string
  readonly feedback?: string
  readonly feedbackKind?: 'success' | 'error'
  readonly questionPending?: boolean
  readonly running: boolean
  readonly voicePhase: SkydiveVoicePhase
  readonly voiceLevel: number
  readonly controlling: boolean
  readonly liveVision: boolean
  readonly mediaState?: SkydiveMediaState
  readonly busy: boolean
}

export interface SkydiveDesktopBridge {
  subscribe(listener: (action: DesktopAction) => void): () => void
  sync(state: DesktopState & { dark: boolean; locale: 'en' | 'zh' }): Promise<{ available: boolean; shortcut: boolean }>
}

// Keep shortcut registration alive without forwarding unrelated chat or
// microphone changes to the satellite while desktop control is closed.
const idle: DesktopState = {
  enabled: false, sessionId: '', running: false,
  voicePhase: 'idle', voiceLevel: 0, controlling: false, liveVision: false, busy: false,
}

/** Locate only the constrained preload API on the current shell. */
export function desktopBridge(): SkydiveDesktopBridge | undefined {
  const shell: unknown = Reflect.get(globalThis, 'dshDesktop')
  if (typeof shell !== 'object' || shell === null) return undefined
  const bridge: unknown = Reflect.get(shell, 'skydive')
  if (typeof bridge !== 'object' || bridge === null) return undefined
  const subscribe: unknown = Reflect.get(bridge, 'subscribe')
  const sync: unknown = Reflect.get(bridge, 'sync')
  if (typeof subscribe !== 'function' || typeof sync !== 'function') return undefined
  return {
    subscribe: listener => Reflect.apply(subscribe, bridge, [listener]) as () => void,
    sync: state => Reflect.apply(sync, bridge, [state]) as Promise<{ available: boolean; shortcut: boolean }>,
  }
}

/** Restore the web bar if the satellite terminates or declines a sync. */
export function useSkydiveDesktop(
  bridge: SkydiveDesktopBridge | undefined,
  state: DesktopState,
  onAction: (action: DesktopAction) => void,
  darkTheme?: boolean,
): { available: boolean; shortcut: boolean } {
  const [status, setStatus] = useState({ available: false, shortcut: false })
  const [nativePending, setNativePending] = useState(false)
  const [appearance, setAppearance] = useState(0)
  const suspendedAtEnabled = useRef<boolean | null>(null)
  const latestEnabled = useRef(state.enabled)
  latestEnabled.current = state.enabled
  const handler = useRef(onAction)
  handler.current = onAction
  useEffect(() => {
    if (!bridge) return
    suspendedAtEnabled.current = null
    setNativePending(false)
    const unsubscribe = bridge.subscribe((action) => {
      if (action.type === 'unavailable') {
        suspendedAtEnabled.current = latestEnabled.current
        setNativePending(false)
        setStatus({ available: false, shortcut: false })
      } else if (action.type === 'pending') {
        setNativePending(true)
      } else if (action.type === 'ready') {
        setNativePending(false)
      } else handler.current(action)
    })
    const bumpAppearance = (): void => { setAppearance(value => value + 1) }
    const observer = new MutationObserver(bumpAppearance)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
    const colorSchemeQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : undefined
    colorSchemeQuery?.addEventListener('change', bumpAppearance)
    return () => {
      unsubscribe()
      observer.disconnect()
      colorSchemeQuery?.removeEventListener('change', bumpAppearance)
    }
  }, [bridge])
  const current = state.enabled ? state : idle
  const { enabled, sessionId, running, voicePhase, voiceLevel, controlling, liveVision, mediaState,
    busy, feedback, feedbackKind, caption, questionPending } = current
  const quantizedLevel = quantizeVoiceLevel(voicePhase, voiceLevel)
  useEffect(() => {
    if (!bridge) return
    // Recover automatically once Skydive's enabled state transitions after a transient unavailable signal.
    if (suspendedAtEnabled.current !== null) {
      if (suspendedAtEnabled.current === enabled) return
      suspendedAtEnabled.current = null
    }
    let disposed = false
    const dark = darkTheme ?? (
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : false
    )
    const locale = (document.documentElement.lang || navigator.language).startsWith('zh') ? 'zh' : 'en'
    void bridge.sync({ ...current, voiceLevel: quantizedLevel, dark, locale }).then((next) => {
      if (!disposed && suspendedAtEnabled.current === null) setStatus(prev =>
        prev.available === next.available && prev.shortcut === next.shortcut ? prev : next)
    }).catch(() => {
      if (!disposed) {
        setNativePending(false)
        setStatus({ available: false, shortcut: false })
      }
    })
    return () => { disposed = true }
  }, [bridge, appearance, darkTheme, enabled, sessionId, running, voicePhase, quantizedLevel,
    controlling, liveVision, mediaState, busy, feedback, feedbackKind, caption, questionPending])
  return { available: status.available && !nativePending, shortcut: status.shortcut }
}
