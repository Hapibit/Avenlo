/**
 * macOS (`darwin`) {@link ExtendedObservationBackend} adapter built on `CuaWorkerClient` / `@trycua/cua-driver`
 * (`Platform.Macos`, 64-bit `CGWindowID` string preservation) with dynamic `@trycua/cua-driver/electron`
 * TCC (`Accessibility` + `Screen Recording`) permission guarding so non-darwin hosts never load Electron/macOS bindings.
 */
import type { MacOSPermissionStatus } from '@trycua/cua-driver/electron'
import type { CuaWorkerClient, CuaWorkerClientOptions } from './backend-cua-worker.ts'
import { createCuaWorkerObservationBackend, type ExtendedObservationBackend } from './backend.ts'
import { nonEmptyErrorMessage } from './internal-utils.ts'
import { ObservationError, type LocalObservationBackendOptions } from './types.ts'
import { assertSignalNotAborted } from './ui-tree-utils.ts'

/** Dynamic subset of `@trycua/cua-driver/electron` used for macOS TCC permission checks. */
export interface MacOsElectronTccModule {
  readonly hasRequiredMacOSPermissions: (status: MacOSPermissionStatus) => boolean
  readonly requestMacOSPermissions: () => MacOSPermissionStatus
  readonly openMacOSScreenRecordingSettings: () => Promise<void>
}

/** Structured outcome returned by {@link checkMacOsTccPermissions}. */
export interface MacOsTccCheckResult {
  readonly granted: boolean
  readonly accessibility: boolean
  readonly screenRecording: boolean
  readonly requested: boolean
  readonly openedSettings: boolean
  readonly reason?: string
}

/** Options configuring {@link checkMacOsTccPermissions}. */
export interface MacOsTccCheckOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Injectable `@trycua/cua-driver/electron` module loader for unit tests. */
  readonly loadElectronTcc?: () => Promise<MacOsElectronTccModule>
  /** Optional non-prompting pre-check callback returning current TCC status. */
  readonly currentPermissionStatus?: () => MacOSPermissionStatus | Promise<MacOSPermissionStatus>
  /** When `true` (default), calls `requestMacOSPermissions()` if permissions are missing. */
  readonly autoRequestPermissions?: boolean
  /** When `true`, opens System Settings Screen Recording pane if Screen Recording remains denied. */
  readonly openScreenRecordingSettingsOnDeny?: boolean
}

/** Options configuring {@link createMacOsObservationBackend}. */
export interface CreateMacOsObservationBackendOptions extends LocalObservationBackendOptions, MacOsTccCheckOptions {
  /** Optional custom `CuaWorkerClient` instance (for tests). */
  readonly workerClient?: CuaWorkerClient
  /** Optional worker spawn options (for tests). */
  readonly workerOptions?: Omit<CuaWorkerClientOptions, 'loadCuaDriver' | 'idleTimeoutMs'>
}

async function loadMacOsElectronTccModule(
  customLoader?: () => Promise<MacOsElectronTccModule>,
): Promise<MacOsElectronTccModule> {
  if (customLoader !== undefined) return customLoader()
  const mod = await import('@trycua/cua-driver/electron')
  return {
    hasRequiredMacOSPermissions: mod.hasRequiredMacOSPermissions,
    requestMacOSPermissions: mod.requestMacOSPermissions,
    openMacOSScreenRecordingSettings: mod.openMacOSScreenRecordingSettings,
  }
}

/**
 * Verify macOS TCC permissions (`Accessibility` and `Screen Recording`) via dynamically loaded
 * `@trycua/cua-driver/electron` (never loaded on non-`darwin` hosts).
 * @param options - Platform guard and mockable TCC checker seams.
 * @returns Structured TCC status summary.
 */
export async function checkMacOsTccPermissions(
  options: MacOsTccCheckOptions = {},
): Promise<MacOsTccCheckResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return {
      granted: false,
      accessibility: false,
      screenRecording: false,
      requested: false,
      openedSettings: false,
      reason: 'non_darwin_platform',
    }
  }

  let tcc: MacOsElectronTccModule
  try {
    tcc = await loadMacOsElectronTccModule(options.loadElectronTcc)
  } catch (err: unknown) {
    const detail = nonEmptyErrorMessage(err, '')
    return {
      granted: false,
      accessibility: false,
      screenRecording: false,
      requested: false,
      openedSettings: false,
      reason: detail.length > 0 ? `electron_tcc_unavailable:${detail}` : 'electron_tcc_unavailable',
    }
  }

  let requested = false
  let openedSettings = false
  let status: MacOSPermissionStatus
  if (options.currentPermissionStatus !== undefined) {
    status = await options.currentPermissionStatus()
    if (!tcc.hasRequiredMacOSPermissions(status) && options.autoRequestPermissions !== false) {
      status = tcc.requestMacOSPermissions()
      requested = true
    }
  } else if (options.autoRequestPermissions !== false) {
    status = tcc.requestMacOSPermissions()
    requested = true
  } else {
    status = { accessibility: false, screenRecording: false }
  }

  const granted = tcc.hasRequiredMacOSPermissions(status)
  if (!granted && !status.screenRecording && options.openScreenRecordingSettingsOnDeny === true) {
    try {
      await tcc.openMacOSScreenRecordingSettings()
      openedSettings = true
    } catch (error: unknown) {
      openedSettings = false
      console.warn('[avenlo-observation] failed to open macOS Screen Recording settings:', error)
    }
  }

  return {
    granted,
    accessibility: status.accessibility,
    screenRecording: status.screenRecording,
    requested,
    openedSettings,
    ...(granted
      ? {}
      : {
        reason: !status.accessibility && !status.screenRecording
          ? 'tcc_accessibility_and_screen_recording_denied'
          : (!status.accessibility ? 'tcc_accessibility_denied' : 'tcc_screen_recording_denied'),
      }),
  }
}

/**
 * Create the macOS (`darwin`) {@link ExtendedObservationBackend} adapter on top of `CuaWorkerClient`
 * (`@trycua/cua-driver` `Platform.Macos` / `CGWindowID` 64-bit string IDs) guarded by TCC checks.
 * @param options - Platform guard, TCC seams, worker client overrides, and control flags.
 * @returns Configured {@link ExtendedObservationBackend}.
 */
export function createMacOsObservationBackend(
  options: CreateMacOsObservationBackendOptions = {},
): ExtendedObservationBackend {
  const platform = options.platform ?? process.platform

  const assertTccGranted = async (purpose: 'observe' | 'control', signal: AbortSignal): Promise<void> => {
    assertSignalNotAborted(signal)
    const tcc = await checkMacOsTccPermissions({
      platform,
      ...(options.loadElectronTcc === undefined ? {} : { loadElectronTcc: options.loadElectronTcc }),
      ...(options.currentPermissionStatus === undefined ? {} : { currentPermissionStatus: options.currentPermissionStatus }),
      ...(options.autoRequestPermissions === undefined ? {} : { autoRequestPermissions: options.autoRequestPermissions }),
      ...(options.openScreenRecordingSettingsOnDeny === undefined
        ? {}
        : { openScreenRecordingSettingsOnDeny: options.openScreenRecordingSettingsOnDeny }),
    })
    assertSignalNotAborted(signal)
    if (!tcc.granted) {
      const code = tcc.reason?.startsWith('electron_tcc_unavailable')
        ? 'ACTION_DRIVER_UNAVAILABLE'
        : (purpose === 'control' ? 'CONTROL_DENIED' : 'OBSERVE_DENIED')
      throw new ObservationError(
        code,
        `observation: macOS TCC 权限不足（accessibility=${String(tcc.accessibility)}, screenRecording=${String(tcc.screenRecording)}, reason=${tcc.reason ?? 'denied'}）`,
      )
    }
  }

  return createCuaWorkerObservationBackend(options, {
    targetPlatform: 'darwin',
    defaultElementRole: 'axelement',
    emptyFrameReason: 'macOS 桌面会话未返回图像帧',
    driverFailedReason: 'macos_driver_failed',
    unsupportedZoomMessage: 'observation: 非 macOS 平台不支持区域放大采集',
    zoomNotFoundMessage: 'observation: 未找到可放大观察的 macOS 目标窗口',
    unsupportedControlMessage: 'observation: 非 macOS 平台不支持 macOS 控制通道',
    windowNotFoundMessage: 'observation: 未找到已授权的 macOS 控制目标窗口',
    unsupportedBrowserToolMessage: 'observation: 非 macOS 平台不支持 macOS browserTool',
    unsupportedPlatformSummary: '当前运行平台非 macOS (darwin)，已安全降级为空窗口摘要。',
    useDelegateStrictControl: true,
    guardUnsupportedPlatformHealth: true,
    guardOperation: assertTccGranted,
    formatCaptureSummary: (baseSummary, capture) =>
      capture.ok
        ? `${baseSummary}（已采集 macOS 屏幕图像 ${String(capture.width)}x${String(capture.height)} PNG）`
        : `${baseSummary}（未能采集 macOS 屏幕图像：${capture.reason}）`,
    extraControlReceipt: () => ({ platform: 'darwin' }),
  })
}
