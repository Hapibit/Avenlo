/** Grant the owned application frame only the desktop permissions used by first-party controls. */
import * as electron from 'electron'
import { desktopCapturer, systemPreferences, type DesktopCapturerSource, type Session, type WebContents } from 'electron'
import type { WebRtcStreamViewport } from './ipc.ts'

export type { WebRtcStreamViewport }

function applicationFrame(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'dsh-app:' && parsed.host === 'app' && parsed.username === '' && parsed.password === ''
  } catch (_error) { return false /* Invalid frame URLs are rejected for all desktop permissions. */ }
}

function readElectronScreen(override?: Partial<Electron.Screen>): Partial<Electron.Screen> | undefined {
  if (override !== undefined) return override
  try {
    const mod: unknown = Reflect.get(electron, 'screen')
    return typeof mod === 'object' && mod !== null ? mod : undefined
  } catch {
    return undefined
  }
}

function defaultPreferredDisplayId(): string | number | undefined {
  try {
    const screenMod = readElectronScreen()
    if (!screenMod) return undefined
    if (typeof screenMod.getCursorScreenPoint === 'function' && typeof screenMod.getDisplayNearestPoint === 'function') {
      const nearest = screenMod.getDisplayNearestPoint(screenMod.getCursorScreenPoint())
      if (Number.isFinite(nearest.id)) return nearest.id
    }
    if (typeof screenMod.getPrimaryDisplay === 'function') {
      const primary = screenMod.getPrimaryDisplay()
      if (Number.isFinite(primary.id)) return primary.id
    }
    return undefined
  } catch {
    return undefined
  }
}

function normalizeSourceDisplayId(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(Math.trunc(raw))
  return undefined
}

/**
 * Resolve an immutable {@link WebRtcStreamViewport} for a chosen `DesktopCapturerSource`
 * using Electron's live display metrics so `[0..1000]` WebRTC coordinates map onto the exact captured monitor.
 */
export function resolveViewportForDisplaySource(
  source: Pick<DesktopCapturerSource, 'id' | 'display_id'>,
  captureEpoch: number,
  screenOverride?: Partial<Electron.Screen>,
): WebRtcStreamViewport | undefined {
  const screenMod = readElectronScreen(screenOverride)
  const sourceDisplayId = normalizeSourceDisplayId(source.display_id)
  let matched: Electron.Display | undefined
  try {
    if (sourceDisplayId !== undefined && typeof screenMod?.getAllDisplays === 'function') {
      matched = screenMod.getAllDisplays().find(d => String(d.id) === sourceDisplayId)
    }
    if (matched === undefined && typeof screenMod?.getPrimaryDisplay === 'function') {
      matched = screenMod.getPrimaryDisplay()
    }
  } catch (screenErr: unknown) {
    if (!(screenErr instanceof Error)) throw screenErr
    matched = undefined
  }
  if (matched === undefined) return undefined
  const dpiScale = typeof matched.scaleFactor === 'number' && Number.isFinite(matched.scaleFactor) && matched.scaleFactor > 0
    ? matched.scaleFactor
    : 1
  const logicalBounds = {
    x: Math.trunc(matched.bounds.x),
    y: Math.trunc(matched.bounds.y),
    width: Math.max(1, Math.trunc(matched.bounds.width)),
    height: Math.max(1, Math.trunc(matched.bounds.height)),
  }
  let physicalBounds = {
    x: Math.round(logicalBounds.x * dpiScale),
    y: Math.round(logicalBounds.y * dpiScale),
    width: Math.max(1, Math.round(logicalBounds.width * dpiScale)),
    height: Math.max(1, Math.round(logicalBounds.height * dpiScale)),
  }
  if (typeof screenMod?.dipToScreenRect === 'function') {
    try {
      const converted = screenMod.dipToScreenRect(null, matched.bounds)
      if (
        Number.isFinite(converted.x) && Number.isFinite(converted.y)
        && Number.isFinite(converted.width) && converted.width > 0
        && Number.isFinite(converted.height) && converted.height > 0
      ) {
        physicalBounds = {
          x: Math.round(converted.x),
          y: Math.round(converted.y),
          width: Math.max(1, Math.round(converted.width)),
          height: Math.max(1, Math.round(converted.height)),
        }
      }
    } catch (dipErr: unknown) {
      if (!(dipErr instanceof Error)) throw dipErr
      console.warn('[avenlo-desktop] dipToScreenRect fallback:', dipErr.message)
    }
  }
  return {
    displayId: sourceDisplayId ?? String(matched.id),
    physicalBounds,
    logicalBounds,
    dpiScale,
    captureEpoch,
  }
}

/**
 * Allow microphone access and sanitized clipboard writes for the owned primary frame. Deny other permissions.
 * @param session - application's browser session.
 * @param primary - current primary window contents, absent while no window is open.
 */
export function installMicrophonePermissions(session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>, primary: () => WebContents | undefined): void {
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (contents === null || contents !== primary() || !details.isMainFrame || !applicationFrame(origin)) return false
    if (permission === 'clipboard-sanitized-write') return true
    return permission === 'media' && details.mediaType === 'audio'
      && (process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('microphone') === 'granted')
  })
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const trusted = contents === primary() && details.isMainFrame && applicationFrame(details.requestingUrl)
    if (trusted && permission === 'clipboard-sanitized-write') { callback(true); return }
    const allowed = trusted && permission === 'media' && 'mediaTypes' in details
      && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
    if (!allowed) { callback(false); return }
    if (process.platform !== 'darwin') { callback(true); return }
    void systemPreferences.askForMediaAccess('microphone').then(callback, () => { callback(false) })
  })
}

/**
 * Enable `navigator.mediaDevices.getDisplayMedia()` strictly for the owned primary application main frame
 * so Skydive continuous H.264 WebRTC desktop streaming can capture hardware-accelerated screen video
 * without exposing screen capture to external frames or guest views.
 * @param session - Application's default Electron session.
 * @param primary - Current primary window WebContents, absent when closed.
 * @param getSources - Optional `desktopCapturer.getSources` override for hermetic testing.
 * @param getPreferredDisplayId - Optional active/primary display ID resolver aligning dual-monitor WebRTC capture with OS focus.
 * @param onViewportBound - Optional callback receiving the immutable {@link WebRtcStreamViewport} bound to the chosen source.
 */
export function installDisplayMediaPermissions(
  session: Partial<Pick<Session, 'setDisplayMediaRequestHandler'>>,
  primary: () => WebContents | undefined,
  getSources: () => Promise<readonly DesktopCapturerSource[]> = () =>
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
  getPreferredDisplayId: () => string | number | undefined = defaultPreferredDisplayId,
  onViewportBound?: (viewport: WebRtcStreamViewport) => void,
): void {
  if (typeof session.setDisplayMediaRequestHandler !== 'function') return
  let captureEpochSeq = 0
  session.setDisplayMediaRequestHandler((request, callback) => {
    const frame = request.frame
    const owner = primary()
    const isPrimaryMainFrame = owner !== undefined
      && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())
      && frame !== null
      && frame.top === frame
      && frame === owner.mainFrame
      && applicationFrame(frame.url)
    const osScreenAllowed = process.platform !== 'darwin'
      || systemPreferences.getMediaAccessStatus('screen') === 'granted'
    if (!isPrimaryMainFrame || !request.videoRequested || !osScreenAllowed) {
      callback({})
      return
    }
    let preferredRaw: string | number | undefined
    try {
      preferredRaw = getPreferredDisplayId()
    } catch (error: unknown) {
      console.warn('desktop display media: preferred display lookup failed; falling back to first screen source', error instanceof Error ? error.name : typeof error)
      preferredRaw = undefined
    }
    const preferredId = normalizeSourceDisplayId(preferredRaw)
    void getSources()
      .then((sources) => {
        const matchedDisplay = preferredId !== undefined
          ? sources.find(source => source.id.startsWith('screen:') && normalizeSourceDisplayId(source.display_id) === preferredId)
          : undefined
        const chosen = matchedDisplay ?? sources.find(source => source.id.startsWith('screen:')) ?? sources[0]
        if (chosen === undefined) {
          callback({})
          return
        }
        const viewport = resolveViewportForDisplaySource(chosen, ++captureEpochSeq)
        if (viewport !== undefined) {
          onViewportBound?.(viewport)
        }
        callback({ video: chosen })
      })
      .catch(() => {
        callback({})
      })
  })
}
