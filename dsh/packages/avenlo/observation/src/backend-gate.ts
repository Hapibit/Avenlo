/**
 * Lazy default observation backend construction and hot-toggle Tier-2 control masking
 * for `@deepseek-ai/dsh-avenlo-observation`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/backend-gate
 */

import {
  createLocalObservationBackend,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  type ExtendedObservationBackend,
} from './backend.ts'
import type { ObservationExtensionHub } from './tools.ts'
import {
  ObservationError,
  type LocalObservationBackendOptions,
  type ObservationBackend,
  type ObservationLimits,
  type ResolvedFastControlSettings,
} from './types.ts'

/** Options wiring lazy default backend instantiation and live control-flag gating. */
export interface GatedDefaultBackendOptions {
  readonly config: ObservationLimits
  readonly extensions: ObservationExtensionHub
  readonly isControlEnabled: () => boolean
  readonly resolveFastControl: () => ResolvedFastControlSettings
}

/**
 * Create a lazily instantiated {@link ExtendedObservationBackend} whose input-control methods
 * (`performAction`, `performExtendedAction`, `performBatchAction`, `bringToFront`) are exposed
 * strictly while `isControlEnabled()` is `true`.
 * @param options - Limits, extension hub for platform adapters, and live control/fast-control resolvers.
 * @returns Gated {@link ExtendedObservationBackend} proxy safe to register synchronously during `apply()`.
 */
export function createGatedDefaultBackend(options: GatedDefaultBackendOptions): ExtendedObservationBackend {
  let defaultBackend: ExtendedObservationBackend | undefined
  const ensureDefaultBackend = (): ExtendedObservationBackend => {
    if (defaultBackend === undefined) {
      const backendOptions: LocalObservationBackendOptions = {
        windowListLimit: options.config.windowListLimit ?? 30,
        commandTimeoutMs: options.config.commandTimeoutMs ?? 5000,
        screenshotTimeoutMs: options.config.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS,
        enableControl: options.isControlEnabled,
        mouseSpeed: () => options.resolveFastControl().mouseSpeed,
        cornerFailSafe: () => options.resolveFastControl().cornerFailSafe,
      }
      const platformAdapter = options.extensions.getPlatformAdapter(process.platform)
      defaultBackend = platformAdapter !== undefined
        ? platformAdapter(backendOptions)
        : createLocalObservationBackend(backendOptions)
    }
    return defaultBackend
  }

  return {
    get supportsZoom() {
      return ensureDefaultBackend().supportsZoom === true
    },
    listWindows: signal => ensureDefaultBackend().listWindows(signal),
    inspectScreen: (request, signal) => ensureDefaultBackend().inspectScreen(request, signal),
    senseForeground: signal => ensureDefaultBackend().senseForeground?.(signal) ?? Promise.resolve(null),
    sampleWatchThumbnail: (request, signal) =>
      ensureDefaultBackend().sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null),
    probeFocusedElement: (request, signal) =>
      ensureDefaultBackend().probeFocusedElement?.(request, signal) ?? Promise.resolve(null),
    probePointElement: (request, signal) =>
      ensureDefaultBackend().probePointElement?.(request, signal) ?? Promise.resolve(null),
    sampleRoiGrayscale: (x, y, radius, signal) =>
      ensureDefaultBackend().sampleRoiGrayscale?.(x, y, radius, signal) ?? Promise.resolve(null),
    verifyState: (input, signal) =>
      ensureDefaultBackend().verifyState?.(input, signal)
      ?? Promise.resolve({ ok: false, status: 2, stable: false, reason: 'unavailable' }),
    zoomRegion: (request, signal) => {
      const backend = ensureDefaultBackend()
      if (backend.zoomRegion === undefined) {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: zoomRegion unavailable'))
      }
      return backend.zoomRegion(request, signal)
    },
    releaseModifiers: signal =>
      defaultBackend?.releaseModifiers?.(signal)
      ?? Promise.resolve({ released: false, status: defaultBackend ? 'unconfirmed' : 'not_needed', releasedAt: Date.now() }),
    browserTool: (toolName, args, signal) => {
      const backend = ensureDefaultBackend()
      if (backend.browserTool === undefined) {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: browserTool unavailable'))
      }
      return backend.browserTool(toolName, args, signal)
    },
    warmWorker() {
      if (options.isControlEnabled()) ensureDefaultBackend().warmWorker?.()
    },
    workerHealth: (probeDriver, signal) =>
      ensureDefaultBackend().workerHealth?.(probeDriver, signal)
      ?? Promise.resolve({ ok: true, workerPid: process.pid, driverLoaded: false, available: false }),
    hibernate: () => {
      defaultBackend?.hibernate?.()
    },
    dispose: () => {
      defaultBackend?.dispose?.()
      defaultBackend = undefined
    },
    get performAction() {
      return options.isControlEnabled() ? ensureDefaultBackend().performAction : undefined
    },
    get performExtendedAction() {
      return options.isControlEnabled() ? ensureDefaultBackend().performExtendedAction : undefined
    },
    get performBatchAction() {
      return options.isControlEnabled() ? ensureDefaultBackend().performBatchAction : undefined
    },
    get bringToFront() {
      return options.isControlEnabled() ? ensureDefaultBackend().bringToFront : undefined
    },
  }
}

/**
 * Strip Tier-2 control capabilities from an externally provided {@link ObservationBackend}
 * whenever the owner explicitly disabled global desktop control (`enableControl: false`).
 * @param active - Active custom backend to mask into read-only observation mode.
 * @returns Read-only {@link ObservationBackend} facade without `performAction`.
 */
export function maskBackendReadOnly(active: ObservationBackend): ObservationBackend {
  return {
    listWindows: signal => active.listWindows(signal),
    inspectScreen: (request, signal) => active.inspectScreen(request, signal),
    ...(active.senseForeground === undefined
      ? {}
      : { senseForeground: signal => active.senseForeground?.(signal) ?? Promise.resolve(null) }),
    ...(active.sampleWatchThumbnail === undefined
      ? {}
      : {
        sampleWatchThumbnail: (request, signal) =>
          active.sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null),
      }),
    ...(active.probeFocusedElement === undefined
      ? {}
      : {
        probeFocusedElement: (request, signal) =>
          active.probeFocusedElement?.(request, signal) ?? Promise.resolve(null),
      }),
    ...(active.probePointElement === undefined
      ? {}
      : {
        probePointElement: (request, signal) =>
          active.probePointElement?.(request, signal) ?? Promise.resolve(null),
      }),
    ...(active.sampleRoiGrayscale === undefined
      ? {}
      : {
        sampleRoiGrayscale: (x, y, radius, signal) =>
          active.sampleRoiGrayscale?.(x, y, radius, signal) ?? Promise.resolve(null),
      }),
    ...(active.dispose === undefined ? {} : { dispose: () => { active.dispose?.() } }),
  }
}
