/** Grant the owned application frame only the desktop permissions used by first-party controls. */
import { systemPreferences, type Session, type WebContents } from 'electron'

function applicationFrame(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'dsh-app:' && parsed.host === 'app' && parsed.username === '' && parsed.password === ''
  } catch (_error) { return false /* Invalid frame URLs cannot request microphone access. */ }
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
