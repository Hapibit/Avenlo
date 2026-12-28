/** Shared host theme and postMessage frame-routing singleton stores for `ExplainWidgetCard`. */
import { EXPLAIN_SANDBOX_DARK_THEME_ATTR } from './frame-constants.ts'
import { createExplainThemeMessage, resolveHostExplainTheme } from './frame.ts'
import type { ExplainResolvedTheme, ExplainThemeMessage } from './frame.ts'

/** Cached host theme bundle shared across mounted widget cards on identical DOM state. */
export interface SharedHostThemeSnapshot {
  readonly theme: ExplainResolvedTheme
  readonly payload: ExplainThemeMessage
  readonly payloadJson: string
}

function readHostThemeDomSignature(): string {
  if (typeof document === 'undefined') return 'ssr'
  const root = document.documentElement
  const body = document.querySelector('body')
  return [
    root.getAttribute('data-theme') ?? '',
    root.className,
    root.getAttribute('style') ?? '',
    body === null ? '' : `${body.hasAttribute(EXPLAIN_SANDBOX_DARK_THEME_ATTR) ? '1' : '0'}:${body.getAttribute('style') ?? ''}:${body.className}`,
  ].join('\0')
}

/** Reference-counted store observing host theme attribute and `prefers-color-scheme` mutations. */
export class HostThemeStoreImpl {
  private version = 0
  private readonly listeners = new Set<() => void>()
  private observer: MutationObserver | null = null
  private media: MediaQueryList | null = null
  private cachedVersion = -1
  private cachedSignature = ''
  private cachedSnapshot: SharedHostThemeSnapshot | null = null

  private readonly bump = (): void => {
    this.version += 1
    this.cachedSnapshot = null
    for (const listener of this.listeners) {
      listener()
    }
  }

  private start(): void {
    if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
      const themeAttributeFilter = [EXPLAIN_SANDBOX_DARK_THEME_ATTR, 'data-theme', 'class', 'style']
      const obs = new MutationObserver(this.bump)
      obs.observe(document.documentElement, { attributes: true, attributeFilter: themeAttributeFilter })
      const bodyEl = document.querySelector('body')
      if (bodyEl !== null) {
        obs.observe(bodyEl, { attributes: true, attributeFilter: themeAttributeFilter })
      }
      this.observer = obs
    }
    if (typeof matchMedia === 'function') {
      const mq = matchMedia('(prefers-color-scheme: dark)')
      mq.addEventListener('change', this.bump)
      this.media = mq
    }
  }

  private stop(): void {
    this.observer?.disconnect()
    this.observer = null
    this.media?.removeEventListener('change', this.bump)
    this.media = null
    this.cachedSnapshot = null
  }

  /**
   * Subscribe to host theme mutations with reference-counted `MutationObserver` and `matchMedia` listeners.
   * @param listener - External store change callback.
   * @returns Cleanup callback detaching the listener and disconnecting observers when count drops to zero.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    const wasEmpty = this.listeners.size === 0
    this.listeners.add(listener)
    if (wasEmpty) {
      this.start()
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.stop()
      }
    }
  }

  /**
   * Read the monotonic theme revision counter for `useSyncExternalStore`.
   * @returns Monotonic theme version integer.
   */
  readonly getSnapshot = (): number => this.version

  /**
   * Resolve and memoize the host theme tokens + wire payload JSON once per host DOM theme revision
   * across all concurrently mounted explanation widget cards.
   */
  getSharedSnapshot(version: number = this.version): SharedHostThemeSnapshot {
    const signature = readHostThemeDomSignature()
    if (
      this.cachedSnapshot !== null
      && this.cachedVersion === version
      && this.cachedSignature === signature
    ) {
      return this.cachedSnapshot
    }
    const theme = resolveHostExplainTheme()
    const payload = createExplainThemeMessage(theme)
    const snapshot: SharedHostThemeSnapshot = {
      theme,
      payload,
      payloadJson: JSON.stringify(payload),
    }
    if (this.listeners.size > 0) {
      this.cachedVersion = version
      this.cachedSignature = signature
      this.cachedSnapshot = snapshot
    }
    return snapshot
  }

  /**
   * Read the active subscriber count for diagnostics and tests.
   * @returns Number of mounted subscribers sharing the singleton theme observer.
   */
  subscriberCount(): number {
    return this.listeners.size
  }
}

/** Reference-counted module singleton tracking host theme attribute and `prefers-color-scheme` changes. */
export const HostThemeStore = new HostThemeStoreImpl()

/** Reference-counted `window` `'message'` router indexing widget frame subscriptions by `frameToken`. */
export class ExplainFrameMessageRouter {
  private readonly routes = new Map<string, Set<(event: MessageEvent) => void>>()
  private totalSubscribers = 0

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    const rawData: unknown = event.data
    if (rawData === null || typeof rawData !== 'object' || Array.isArray(rawData)) return
    const token = 'token' in rawData && typeof rawData.token === 'string' ? rawData.token : null
    if (token === null || token.length === 0) return
    const bucket = this.routes.get(token)
    if (bucket === undefined) return
    for (const callback of [...bucket]) {
      callback(event)
    }
  }

  /**
   * Subscribe a card callback to `window` `'message'` events routed in O(1) by `frameToken`.
   * @param frameToken - Exact per-card correlation token embedded in the iframe `srcDoc`.
   * @param handler - Callback invoked only when `event.data.token === frameToken`.
   * @returns Cleanup callback removing the route and detaching the single `window` listener when empty.
   */
  subscribe(frameToken: string, handler: (event: MessageEvent) => void): () => void {
    const wasEmpty = this.totalSubscribers === 0
    let bucket = this.routes.get(frameToken)
    if (bucket === undefined) {
      bucket = new Set()
      this.routes.set(frameToken, bucket)
    }
    let active = true
    if (!bucket.has(handler)) {
      bucket.add(handler)
      this.totalSubscribers += 1
      if (wasEmpty && typeof window !== 'undefined') {
        window.addEventListener('message', this.handleWindowMessage)
      }
    }
    return () => {
      if (!active) return
      active = false
      const currentBucket = this.routes.get(frameToken)
      if (currentBucket?.delete(handler) === true) {
        this.totalSubscribers -= 1
        if (currentBucket.size === 0) {
          this.routes.delete(frameToken)
        }
        if (this.totalSubscribers === 0 && typeof window !== 'undefined') {
          window.removeEventListener('message', this.handleWindowMessage)
        }
      }
    }
  }

  /**
   * Read the active routed subscriber count for diagnostics and tests.
   * @returns Number of active `frameToken` subscriptions.
   */
  subscriberCount(): number {
    return this.totalSubscribers
  }
}

/** Reference-counted singleton routing widget `postMessage` frames by `frameToken`. */
export const explainFrameMessageRouter = new ExplainFrameMessageRouter()
