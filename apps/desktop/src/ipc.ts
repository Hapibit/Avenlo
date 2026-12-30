import type { DesktopFileActions } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Typed preload operations exposed only by the Electron shell. */

export type { DesktopChannelState, DesktopChannelChangeResult } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopChannelBridge, DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import type { DesktopKeyboardApi, DesktopShortcutsApi } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { IpcMainInvokeEvent } from 'electron'
import type { DesktopBrowserBridge } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopFileDrag } from '@deepseek-ai/dsh-util-file-drag'
import type { SharedTextureClientExport } from '@deepseek-ai/dsh-shared-texture/types'
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { SkydiveBridge } from './skydive-protocol.ts'

/** Immutable display geometry bound to a granted `getDisplayMedia()` WebRTC screen video stream. */
export interface WebRtcStreamViewport {
  readonly displayId: string
  readonly physicalBounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly logicalBounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly dpiScale: number
  readonly captureEpoch: number
}

/** IPC channel names kept private to the desktop application bundle. */
export const DESKTOP_IPC = {
  fileSave: 'dsh-desktop:file-save',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  shortcutsInput: 'dsh-desktop:shortcuts-input',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  boot: 'dsh-desktop:boot',
  enterWorkspace: 'dsh-desktop:enter-workspace',
  onboardingActive: 'dsh-desktop:onboarding-active',
  onboardingApiKey: 'dsh-desktop:onboarding-api-key',
  bootFailed: 'dsh-desktop:boot-failed',
  browserAcquire: 'dsh-desktop:browser-acquire',
  browserRelease: 'dsh-desktop:browser-release',
  browserOpenRequested: 'dsh-desktop:browser-open-requested',
  directoryPick: 'dsh-desktop:directory-pick',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
  deviceInfo: 'dsh-desktop:device-info',
  displayMediaViewport: 'dsh-desktop:display-media-viewport',
  localeBootstrap: 'dsh-desktop:locale-bootstrap',
  localeChanged: 'dsh-desktop:locale-changed',
  petLocaleSync: 'dsh-desktop:pet-locale-sync',
  updatesChannelGet: 'dsh-desktop:updates-channel-get',
  updatesChannelSet: 'dsh-desktop:updates-channel-set',
  updatesChannelUnlock: 'dsh-desktop:updates-channel-unlock',
  updatesChannelChanged: 'dsh-desktop:updates-channel-changed',
  updatesStatus: 'dsh-desktop:updates-status',
  updatesOpen: 'dsh-desktop:updates-open',
  updatesPresentation: 'dsh-desktop:updates-presentation',
  nativeThemeSet: 'dsh-desktop:native-theme-set',
  windowFullscreen: 'dsh-desktop:window-fullscreen',
  windowsAppearance: 'dsh-desktop:windows-appearance',
  linuxMaximized: 'dsh-desktop:linux-maximized',
  linuxCaption: 'dsh-desktop:linux-caption',
  windowsMenu: 'dsh-desktop:windows-menu',
  terminalSelectAll: 'dsh-desktop:terminal-select-all',
  sharedTexture: 'dsh-desktop:shared-texture',
  sharedTextureImported: 'dsh-desktop:shared-texture-imported',
  sharedTextureReleased: 'dsh-desktop:shared-texture-released',
} as const

/** Desktop release update state rendered by desktop-owned UI. */
export type DesktopUpdatePreparationFailureKind = 'stop-failed' | 'tasks-unavailable' | 'fullscreen-timeout'

export interface DesktopUpdateState {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly message?: string
  /** Main-owned diagnostics without subprocess output or credentials; hidden until expanded. */
  readonly technicalDetails?: string
  readonly percent?: number
  readonly failedOperation?: 'check' | 'download' | 'install' | 'configuration'
  /** Main-owned preparation cause; UI wording is selected by the active locale. */
  readonly preparationFailure?: DesktopUpdatePreparationFailureKind
  /** Current filesystem failure, independent of previous cache cleanup attempts. */
  readonly downloadFailure?: 'space' | 'permission' | 'busy'
}

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Semantic status content; actions open main-process confirmation dialogs only. */
export interface DesktopUpdatePresentation {
  readonly phase: DesktopUpdateState['phase']
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** Product documents cannot supply update versions, package URLs, or installation authorization. */
export interface DshDesktopProductApi {
  readonly fileActions: DesktopFileActions
  readonly protocolVersion: 1
  readonly pet: PetDesktopApi
  readonly skydive: SkydiveBridge
  readonly browser: DesktopBrowserBridge
  readonly fileDrag: DesktopFileDrag
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  /**
   * Local machine description for the feedback questionnaire.
   * @returns `name=value` fields separated by `; `, with no hostname, user name, or serial number.
   */
  deviceInfo(): Promise<string>
  /** Read the immutable display viewport bound to the latest granted `getDisplayMedia()` screen track. */
  displayMediaViewport?(): Promise<WebRtcStreamViewport | null>
  /**
   * Textures the Desktop Host presents in this window; see {@link SharedTextureClientExport}. Desktop-internal: frame
   * forwarding consumes it for the document's whole life, so plugins use frame forwarding instead.
   */
  readonly textures: SharedTextureClientExport
  readonly updates: {
    readonly channels: DesktopChannelBridge
    status(): Promise<DesktopUpdatePresentation>
    open(): Promise<void>
    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
}

/** Scheme of Desktop-owned application documents. */
export const SCHEME = 'dsh-app'
const SCHEME_PREFIX = `${SCHEME}://`

/** Trusted Desktop Pet document URL. */
export const PET_DOCUMENT_URL = `${SCHEME}://pet/index.html`

/** Supported display locale pushed from Electron main to Desktop Pet windows. */
export type DesktopPetLocaleId = 'zh' | 'en'

/**
 * Determine whether optional companion, desktop pet, and Skydive surfaces should mount in Electron main.
 * Defaults to `true` for backward compatibility; returns `false` when explicitly disabled via env flags.
 */
export function resolveDesktopCompanionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const disableFlag = env.AVENLO_DESKTOP_DISABLE_COMPANION?.trim().toLowerCase()
  if (disableFlag === '1' || disableFlag === 'true' || disableFlag === 'yes') return false
  const enableFlag = env.AVENLO_DESKTOP_COMPANION?.trim().toLowerCase()
  if (enableFlag === '0' || enableFlag === 'false' || enableFlag === 'off' || enableFlag === 'no') return false
  return true
}

/** Availability probe result returned by disabled optional companion/pet/Skydive IPC slots. */
export interface DesktopCompanionSlotAvailability {
  readonly available: boolean
}

/** Locale sync payload routed from Electron main to Desktop Pet windows over `PET_IPC.message`. */
export interface DesktopPetLocaleMessage {
  readonly type: 'locale'
  readonly locale: DesktopPetLocaleId
}

/** Push the active locale to a WebContents when it hosts the trusted Desktop Pet main frame. */
export function syncPetWindowLocale(
  contents: {
    readonly mainFrame?: { readonly url?: string } | null
    readonly getURL?: () => string
    readonly isDestroyed?: () => boolean
    readonly send: (channel: string, message: DesktopPetLocaleMessage) => void
  },
  channel: string,
  locale: DesktopPetLocaleId,
): boolean {
  if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return false
  const url = contents.mainFrame?.url || (typeof contents.getURL === 'function' ? contents.getURL() : '')
  if (url !== PET_DOCUMENT_URL) return false
  contents.send(channel, { type: 'locale', locale })
  return true
}

/** Broadcast the active locale to every open trusted Desktop Pet window. */
export function syncPetWindowsLocale(
  windows: readonly {
    readonly isDestroyed: () => boolean
    readonly webContents: Parameters<typeof syncPetWindowLocale>[0]
  }[],
  channel: string,
  locale: DesktopPetLocaleId,
): void {
  for (const win of windows) {
    if (!win.isDestroyed()) syncPetWindowLocale(win.webContents, channel, locale)
  }
}

/**
 * Reject IPC outside the allowed Desktop document origins.
 * @param event - IPC caller whose frame URL supplies the origin.
 * @param hostnames - Desktop document hosts allowed for this operation.
 */
export function assertDesktopSender(event: IpcMainInvokeEvent, hostnames: readonly string[]): void {
  const senderFrame = event.senderFrame
  if (senderFrame === null) throw new Error('dsh desktop: rejected IPC without a sender frame')
  const rawUrl = senderFrame.url
  if (typeof rawUrl === 'string' && rawUrl.startsWith(SCHEME_PREFIX)) {
    const prefixLen = SCHEME_PREFIX.length
    for (let i = 0; i < hostnames.length; i += 1) {
      const host = hostnames[i]
      if (host !== undefined && host.length > 0) {
        const slashPos = prefixLen + host.length
        if (
          rawUrl.length > slashPos
          && rawUrl.charCodeAt(slashPos) === 47
          && rawUrl.startsWith(host, prefixLen)
        ) {
          return
        }
      }
    }
  }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('dsh desktop: rejected IPC with an invalid sender frame URL')
  }
  if (url.protocol !== `${SCHEME}:` || !hostnames.includes(url.hostname)) {
    throw new Error('dsh desktop: rejected IPC from an unowned renderer')
  }
}

/**
 * Return the owning window when an IPC event originates from its live main frame.
 * @param window - Candidate owning BrowserWindow.
 * @param event - IPC event carrying sender and senderFrame.
 * @returns The live owning window when matched, otherwise `undefined`.
 */
export function isOwnedMainFrame<
  T extends {
    readonly isDestroyed: () => boolean
    readonly webContents: { readonly isDestroyed: () => boolean; readonly mainFrame: unknown }
  },
>(
  window: T | undefined,
  event: { readonly sender: unknown; readonly senderFrame: Electron.WebFrameMain | null },
): T | undefined {
  if (window === undefined || window.isDestroyed() || window.webContents.isDestroyed()
    || event.senderFrame === null || event.sender !== window.webContents
    || event.senderFrame !== window.webContents.mainFrame) return undefined
  return window
}
