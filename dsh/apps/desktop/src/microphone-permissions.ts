/** Grant the owned application frame only the desktop permissions used by first-party controls. */
import * as electron from 'electron'
import { desktopCapturer, systemPreferences, type DesktopCapturerSource, type Session, type WebContents } from 'electron'

function applicationFrame(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'dsh-app:' && parsed.host === 'app' && parsed.username === '' && parsed.password === ''
  } catch (_error) { return false /* Invalid frame URLs cannot request microphone access. */ }
}

function defaultPreferredDisplayId(): string | number | undefined {
  try {
    const screenMod = Reflect.get(electron, 'screen') as Partial<Electron.Screen> | undefined
    if (!screenMod) return undefined
    if (typeof screenMod.getCursorScreenPoint === 'function' && typeof screenMod.getDisplayNearestPoint === 'function') {
      const nearest = screenMod.getDisplayNearestPoint(screenMod.getCursorScreenPoint())
      if (Number.isFinite(nearest.id)) return nearest.id
    }
    return typeof screenMod.getPrimaryDisplay === 'function' ? screenMod.getPrimaryDisplay().id : undefined
  } catch {
    return undefined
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
 * @param getPreferredDisplayId - Optional active/primary display ID resolver aligning dual-monitor WebRTC capture with Win32 focus.
 */
export function installDisplayMediaPermissions(
  session: Partial<Pick<Session, 'setDisplayMediaRequestHandler'>>,
  primary: () => WebContents | undefined,
  getSources: () => Promise<readonly DesktopCapturerSource[]> = () =>
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
  getPreferredDisplayId: () => string | number | undefined = defaultPreferredDisplayId,
): void {
  if (typeof session.setDisplayMediaRequestHandler !== 'function') return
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
    const preferredId = preferredRaw !== undefined && String(preferredRaw).trim().length > 0
      ? String(preferredRaw).trim()
      : undefined
    void getSources()
      .then((sources) => {
        const matchedDisplay = preferredId !== undefined
          ? sources.find(source => source.id.startsWith('screen:') && typeof source.display_id === 'string' && source.display_id.trim() === preferredId)
          : undefined
        const chosen = matchedDisplay ?? sources.find(source => source.id.startsWith('screen:')) ?? sources[0]
        if (chosen === undefined) {
          callback({})
          return
        }
        callback({ video: chosen })
      })
      .catch(() => {
        callback({})
      })
  })
}
