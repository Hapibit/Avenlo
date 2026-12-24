/** Desktop media permissions exclude external pages, subframes and camera requests. */
import type { DesktopCapturerSource, Session, WebContents } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { installDisplayMediaPermissions, installMicrophonePermissions } from '../src/microphone-permissions.ts'

const access = vi.hoisted(() => ({ getMediaAccessStatus: vi.fn(() => 'granted'), askForMediaAccess: vi.fn(async () => true) }))
vi.mock('electron', () => ({ systemPreferences: access }))
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks() })
function fixture(platform: NodeJS.Platform = 'darwin') {
  vi.stubGlobal('process', { ...process, platform })
  const setPermissionCheckHandler = vi.fn<Session['setPermissionCheckHandler']>()
  const setPermissionRequestHandler = vi.fn<Session['setPermissionRequestHandler']>()
  const primary = {} as WebContents
  installMicrophonePermissions({ setPermissionCheckHandler, setPermissionRequestHandler }, () => primary)
  return { primary, check: setPermissionCheckHandler.mock.calls[0]![0]!, request: setPermissionRequestHandler.mock.calls[0]![0]! }
}
it('allows only audio checks from the owned primary application frame', () => {
  const f = fixture(), details = { isMainFrame: true, mediaType: 'audio' as const }
  expect(f.check(f.primary, 'media', 'dsh-app://app', details)).toBe(true)
  expect(f.check(null, 'media', 'dsh-app://app', details)).toBe(false)
  expect(f.check({} as WebContents, 'media', 'dsh-app://app', details)).toBe(false)
  expect(f.check(f.primary, 'media', 'https://example.com', details)).toBe(false)
  expect(f.check(f.primary, 'media', 'invalid', details)).toBe(false)
  expect(f.check(f.primary, 'media', 'dsh-app://app', { ...details, isMainFrame: false })).toBe(false)
  expect(f.check(f.primary, 'media', 'dsh-app://app', { ...details, mediaType: 'video' })).toBe(false)
  expect(f.check(f.primary, 'clipboard-sanitized-write', 'dsh-app://app', details)).toBe(true)
})

it('denies unlisted permissions and prevents other frames from using the application clipboard grant', () => {
  const f = fixture('win32')
  const details = { isMainFrame: true, requestingUrl: 'dsh-app://app/' }
  for (const permission of ['geolocation', 'serial', 'clipboard-read'] as const) {
    const result = vi.fn<(granted: boolean) => void>()
    expect(f.check(f.primary, permission, 'dsh-app://app/', details)).toBe(false)
    f.request(f.primary, permission, result, details)
    expect(result).toHaveBeenCalledExactlyOnceWith(false)
  }
  expect(f.check(f.primary, 'clipboard-sanitized-write', 'dsh-app://app/', { isMainFrame: false })).toBe(false)
  expect(f.check(f.primary, 'clipboard-sanitized-write', 'https://example.invalid/', details)).toBe(false)
})
it.each(['not-determined', 'granted', 'denied', 'restricted', 'unknown'] as const)(
  'reports existing macOS microphone authorization for %s', (status) => {
    const f = fixture()
    access.getMediaAccessStatus.mockReturnValueOnce(status)
    expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true, mediaType: 'audio' })).toBe(status === 'granted')
    expect(access.getMediaAccessStatus).toHaveBeenCalledExactlyOnceWith('microphone')
    expect(access.askForMediaAccess).not.toHaveBeenCalled()
  },
)
it.each([true, false])('waits for the first macOS authorization decision: %s', async (allowed) => {
  const f = fixture(), decision = Promise.withResolvers<boolean>(), done = vi.fn()
  access.getMediaAccessStatus.mockReturnValue('not-determined')
  access.askForMediaAccess.mockReturnValueOnce(decision.promise)
  try {
    f.request(f.primary, 'media', done, { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] })
    expect(access.askForMediaAccess).toHaveBeenCalledExactlyOnceWith('microphone')
    expect(done).not.toHaveBeenCalled()
  } finally { decision.resolve(allowed); await decision.promise }
  expect(done).toHaveBeenCalledExactlyOnceWith(allowed)
})
it('requests macOS microphone access and reports operating-system rejection', async () => {
  const f = fixture(), done = vi.fn(), details = { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] }
  f.request(f.primary, 'media', done, details)
  await vi.waitFor(() => { expect(done).toHaveBeenLastCalledWith(true) })
  expect(access.askForMediaAccess).toHaveBeenCalledWith('microphone')
  access.askForMediaAccess.mockRejectedValueOnce(new Error('permission denied'))
  f.request(f.primary, 'media', done, details)
  await vi.waitFor(() => { expect(done).toHaveBeenLastCalledWith(false) })
  for (const denied of [{ ...details, mediaTypes: ['audio', 'video'] }, { ...details, mediaTypes: [] },
    { ...details, isMainFrame: false }, { isMainFrame: true, requestingUrl: 'dsh-app://app/' }]) {
    f.request(f.primary, 'media', done, denied); expect(done).toHaveBeenLastCalledWith(false)
  }
  f.request(f.primary, 'clipboard-sanitized-write', done, details)
  expect(done).toHaveBeenLastCalledWith(true)
})
it.each(['win32', 'linux'] as const)('leaves system authorization to Chromium on %s', (platform) => {
  const f = fixture(platform), done = vi.fn()
  expect(f.check(f.primary, 'media', 'dsh-app://app', { isMainFrame: true, mediaType: 'audio' })).toBe(true)
  f.request(f.primary, 'media', done, { isMainFrame: true, requestingUrl: 'dsh-app://app/', mediaTypes: ['audio'] })
  expect(done).toHaveBeenCalledWith(true)
  expect(access.askForMediaAccess).not.toHaveBeenCalled()
})

it('grants display-media screen video strictly to the owned primary dsh-app://app main frame', async () => {
  const setDisplayMediaRequestHandler = vi.fn<Session['setDisplayMediaRequestHandler']>()
  const mainFrame = { url: 'dsh-app://app/' } as { url: string; top?: unknown }
  mainFrame.top = mainFrame
  const primary = { mainFrame } as WebContents
  const screenSource = { id: 'screen:0:0', name: 'Entire Screen' } as DesktopCapturerSource
  const getSources = vi.fn(async () => [screenSource])
  installDisplayMediaPermissions({ setDisplayMediaRequestHandler }, () => primary, getSources)
  const handler = setDisplayMediaRequestHandler.mock.calls[0]![0]!

  const allowedCb = vi.fn()
  handler({ frame: mainFrame as never, videoRequested: true, audioRequested: false, securityOrigin: 'dsh-app://app', userGesture: true }, allowedCb)
  await vi.waitFor(() => { expect(allowedCb).toHaveBeenCalledExactlyOnceWith({ video: screenSource }) })

  // Reject untrusted origin, subframe, and non-video requests immediately.
  for (const denied of [
    { frame: { url: 'https://evil.example/', top: undefined }, videoRequested: true },
    { frame: { url: 'dsh-app://app/', top: {} }, videoRequested: true },
    { frame: mainFrame, videoRequested: false },
  ]) {
    const deniedCb = vi.fn()
    handler({ frame: denied.frame as never, videoRequested: denied.videoRequested, audioRequested: false, securityOrigin: '', userGesture: true }, deniedCb)
    expect(deniedCb).toHaveBeenCalledExactlyOnceWith({})
  }
})

it('selects the active/primary display_id on asymmetric dual-monitor setups even when DXGI enumerates Monitor 2 first', async () => {
  const setDisplayMediaRequestHandler = vi.fn<Session['setDisplayMediaRequestHandler']>()
  const mainFrame = { url: 'dsh-app://app/' } as { url: string; top?: unknown }
  mainFrame.top = mainFrame
  const primary = { mainFrame } as WebContents
  const externalSecondary = { id: 'screen:2:0', display_id: '2528732444', name: 'Display 2' } as DesktopCapturerSource
  const laptopPrimary = { id: 'screen:1:0', display_id: '2779098405', name: 'Display 1' } as DesktopCapturerSource
  const getSources = vi.fn(async () => [externalSecondary, laptopPrimary])
  installDisplayMediaPermissions({ setDisplayMediaRequestHandler }, () => primary, getSources, () => 2779098405)
  const handler = setDisplayMediaRequestHandler.mock.calls[0]![0]!
  const cb = vi.fn()
  handler({ frame: mainFrame as never, videoRequested: true, audioRequested: false, securityOrigin: 'dsh-app://app', userGesture: true }, cb)
  await vi.waitFor(() => { expect(cb).toHaveBeenCalledExactlyOnceWith({ video: laptopPrimary }) })

  // DM-1 & DM-2: throwing getPreferredDisplayId() or undefined source.display_id still falls back cleanly to first screen source
  const waylandSource: DesktopCapturerSource = { id: 'screen:0:0', display_id: undefined, name: 'PipeWire' } as never
  const setHandler2 = vi.fn<Session['setDisplayMediaRequestHandler']>()
  installDisplayMediaPermissions(
    { setDisplayMediaRequestHandler: setHandler2 },
    () => primary,
    async () => [waylandSource],
    () => { throw new Error('screen unavailable') },
  )
  const cbThrow = vi.fn()
  setHandler2.mock.calls[0]![0]!({ frame: mainFrame as never, videoRequested: true, audioRequested: false, securityOrigin: 'dsh-app://app', userGesture: true }, cbThrow)
  await vi.waitFor(() => { expect(cbThrow).toHaveBeenCalledExactlyOnceWith({ video: waylandSource }) })

  const setHandler3 = vi.fn<Session['setDisplayMediaRequestHandler']>()
  installDisplayMediaPermissions({ setDisplayMediaRequestHandler: setHandler3 }, () => primary, async () => [waylandSource], () => 999)
  const cbUndefDisplayId = vi.fn()
  setHandler3.mock.calls[0]![0]!({ frame: mainFrame as never, videoRequested: true, audioRequested: false, securityOrigin: 'dsh-app://app', userGesture: true }, cbUndefDisplayId)
  await vi.waitFor(() => { expect(cbUndefDisplayId).toHaveBeenCalledExactlyOnceWith({ video: waylandSource }) })
})
