/**
 * Linux (`linux`) {@link ExtendedObservationBackend} adapter built on `CuaWorkerClient` / `@trycua/cua-driver`
 * (`Platform.Linux`), probing X11/Wayland + AT-SPI2 capabilities and returning structured
 * `ActionEscalation` whenever a Wayland compositor or missing AT-SPI2 route blocks background delivery.
 */
import type { CuaWorkerClient, CuaWorkerClientOptions } from './backend-cua-worker.ts'
import { createCuaWorkerObservationBackend, type ExtendedObservationBackend } from './backend.ts'
import { toAbortedObservationError, type LocalObservationBackendOptions, type ObservationAction } from './types.ts'
import { sanitizeUiText } from './ui-tree-utils.ts'

/** Linux display protocol detected for desktop observation and input delivery. */
export type LinuxDisplayServer = 'wayland' | 'x11' | 'headless' | 'unknown'

/** Runtime capability probe snapshot for Linux X11 / Wayland and AT-SPI2 accessibility. */
export interface LinuxDesktopCapabilities {
  readonly displayServer: LinuxDisplayServer
  readonly atSpi2Available: boolean
  readonly xwaylandAvailable: boolean
  readonly compositor: string
  readonly backgroundDeliverySupported: boolean
}

/** Options configuring {@link probeLinuxDesktopCapabilities}. */
export interface LinuxCapabilityProbeOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Optional environment map override (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Optional async capability probe override (for deterministic unit tests). */
  readonly probeCapabilities?: (signal: AbortSignal) => Promise<LinuxDesktopCapabilities>
}

/** Options configuring {@link createLinuxObservationBackend}. */
export interface CreateLinuxObservationBackendOptions
  extends LocalObservationBackendOptions, LinuxCapabilityProbeOptions {
  /** Optional custom `CuaWorkerClient` instance (for tests). */
  readonly workerClient?: CuaWorkerClient
  /** Optional worker spawn options (for tests). */
  readonly workerOptions?: Omit<CuaWorkerClientOptions, 'loadCuaDriver' | 'idleTimeoutMs'>
}

const AT_SPI_SEMANTIC_KINDS = new Set<ObservationAction['kind']>(['invoke_element', 'set_value'])

/**
 * Probe Linux display server (`wayland` / `x11` / `headless`) and AT-SPI2 availability
 * without spawning heavy UI processes or mutating window focus.
 * @param options - Platform, environment, and injectable probe seam.
 * @param signal - Cancellation signal.
 * @returns Structured {@link LinuxDesktopCapabilities}.
 */
export async function probeLinuxDesktopCapabilities(
  options: LinuxCapabilityProbeOptions = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<LinuxDesktopCapabilities> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  const platform = options.platform ?? process.platform
  if (platform !== 'linux') {
    return {
      displayServer: 'unknown',
      atSpi2Available: false,
      xwaylandAvailable: false,
      compositor: 'non-linux',
      backgroundDeliverySupported: false,
    }
  }
  if (options.probeCapabilities !== undefined) {
    return options.probeCapabilities(signal)
  }

  const env = options.env ?? process.env
  const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase()
  const waylandDisplay = (env.WAYLAND_DISPLAY ?? '').trim()
  const xDisplay = (env.DISPLAY ?? '').trim()
  const dbusAddress = (env.DBUS_SESSION_BUS_ADDRESS ?? '').trim()
  const atSpiBus = (env.AT_SPI_BUS_ADDRESS ?? '').trim()
  const desktop = (env.XDG_CURRENT_DESKTOP ?? '').trim().toLowerCase()

  let displayServer: LinuxDisplayServer = 'headless'
  if (sessionType === 'wayland' || waylandDisplay.length > 0) {
    displayServer = 'wayland'
  } else if (sessionType === 'x11' || xDisplay.length > 0) {
    displayServer = 'x11'
  }

  const atSpi2Available = atSpiBus.length > 0 || (dbusAddress.length > 0 && env.NO_AT_BRIDGE !== '1')
  const xwaylandAvailable = displayServer === 'wayland' && xDisplay.length > 0
  const compositor = desktop.length > 0 ? sanitizeUiText(desktop, 64) : (displayServer === 'x11' ? 'xorg' : displayServer)

  return {
    displayServer,
    atSpi2Available,
    xwaylandAvailable,
    compositor,
    backgroundDeliverySupported: displayServer === 'x11',
  }
}

function resolveLinuxBackgroundEscalationReason(
  caps: LinuxDesktopCapabilities,
  actionKind: ObservationAction['kind'],
): string | undefined {
  if (caps.displayServer === 'headless' || caps.displayServer === 'unknown') return 'route_unavailable'
  if (AT_SPI_SEMANTIC_KINDS.has(actionKind)) {
    return caps.atSpi2Available ? undefined : 'at_spi2_unavailable'
  }
  if (caps.displayServer === 'wayland' && !caps.backgroundDeliverySupported) {
    return 'wayland_compositor_blocked'
  }
  return caps.backgroundDeliverySupported ? undefined : 'route_unavailable'
}

/**
 * Create the Linux (`linux`) {@link ExtendedObservationBackend} adapter on top of `CuaWorkerClient`
 * (`@trycua/cua-driver` `Platform.Linux`) with X11/Wayland + AT-SPI2 probing and structured
 * `ActionEscalation` when a Wayland compositor blocks background delivery.
 * @param options - Platform guard, capability probe seam, worker overrides, and control flags.
 * @returns Configured {@link ExtendedObservationBackend}.
 */
export function createLinuxObservationBackend(
  options: CreateLinuxObservationBackendOptions = {},
): ExtendedObservationBackend {
  const platform = options.platform ?? process.platform
  const readCaps = (signal: AbortSignal): Promise<LinuxDesktopCapabilities> =>
    probeLinuxDesktopCapabilities(
      {
        platform,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.probeCapabilities === undefined ? {} : { probeCapabilities: options.probeCapabilities }),
      },
      signal,
    )

  return createCuaWorkerObservationBackend<LinuxDesktopCapabilities>(options, {
    targetPlatform: 'linux',
    defaultElementRole: 'atspi-node',
    emptyFrameReason: 'Linux 桌面会话未返回图像帧',
    driverFailedReason: 'linux_driver_failed',
    unsupportedZoomMessage: 'observation: 非 Linux 平台不支持区域放大采集',
    zoomNotFoundMessage: 'observation: 未找到可放大观察的 Linux 目标窗口',
    unsupportedControlMessage: 'observation: 非 Linux 平台不支持 Linux 控制通道',
    windowNotFoundMessage: 'observation: 未找到已授权的 Linux 控制目标窗口',
    unsupportedBrowserToolMessage: 'observation: 非 Linux 平台不支持 Linux browserTool',
    unsupportedPlatformSummary: '当前运行平台非 Linux，已安全降级为空窗口摘要。',
    useDelegateStrictControl: true,
    guardUnsupportedPlatformHealth: true,
    prepareEnv: readCaps,
    canReadWindowsEnv: caps => caps.displayServer !== 'headless' && caps.displayServer !== 'unknown',
    earlyInspectResult: (resolvedTarget, request, caps) => {
      if (caps.displayServer !== 'headless' && caps.displayServer !== 'unknown') return undefined
      return {
        target: resolvedTarget,
        windows: [],
        elementsSummary: 'Linux 无可用 X11/Wayland 显示服务（headless），已降级为空摘要。',
        ...(request.includeUiTree === true
          ? {
            uiTree: {
              windowTitle: '',
              processName: '',
              pid: 0,
              coordinateSpace: 'screen' as const,
              truncated: false,
              visitedCount: 0,
              elapsedMs: 0,
              elements: [],
              omittedReason: 'linux_display_unavailable',
            },
          }
          : {}),
      }
    },
    formatNoWorkSummary: (baseSummary, caps) =>
      `${baseSummary}（display=${caps.displayServer}, atSpi2=${String(caps.atSpi2Available)}）`,
    shouldInspectAccessibilityTree: (requested, caps) => requested && caps.atSpi2Available,
    omittedUiTreeReason: (caps, state) =>
      !caps.atSpi2Available && (state.elements?.length ?? 0) === 0 ? 'at_spi2_unavailable' : undefined,
    formatCaptureSummary: (baseSummary, capture, caps) =>
      capture.ok
        ? `${baseSummary}（已采集 Linux ${caps.displayServer} 屏幕图像 ${String(capture.width)}x${String(capture.height)} PNG）`
        : `${baseSummary}（未能采集 Linux 屏幕图像：${capture.reason}）`,
    checkBackgroundEscalation: (action, caps) => {
      const reason = resolveLinuxBackgroundEscalationReason(caps, action.kind)
      if (reason === undefined) return undefined
      return {
        reason,
        extraReceipt: {
          platform: 'linux',
          displayServer: caps.displayServer,
          atSpi2Available: caps.atSpi2Available,
        },
      }
    },
    extraControlReceipt: caps => ({
      platform: 'linux',
      displayServer: caps.displayServer,
      atSpi2Available: caps.atSpi2Available,
    }),
  })
}
