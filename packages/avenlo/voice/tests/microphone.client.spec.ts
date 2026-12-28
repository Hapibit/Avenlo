import { afterEach, expect, it, vi } from 'vitest'
import { captureMicrophone } from '../src/client/microphone.js'
import { MicrophoneAccessError } from '../src/client/microphone-error.js'
import { testMicrophone } from '../src/client/MicrophoneRecovery.js'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
function media(getUserMedia: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
}
it('does not blame the user or prescribe a restart on NotAllowedError', async () => {
  media(vi.fn().mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError')))
  await expect(captureMicrophone()).rejects.toBeInstanceOf(MicrophoneAccessError)
})
it('permission-only test stops every track and never contacts a model', async () => {
  const stop = vi.fn(), fetch = vi.fn()
  const track = { readyState: 'live', muted: false, stop }
  media(vi.fn().mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] }))
  vi.stubGlobal('fetch', fetch)
  await testMicrophone()
  expect(stop).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
})
it('stops muted tracks even when local detection fails', async () => {
  const stop = vi.fn(), track = { readyState: 'live', muted: true, stop }
  media(vi.fn().mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] }))
  await expect(testMicrophone()).rejects.toThrow('没有提供可用音轨')
  expect(stop).toHaveBeenCalledOnce()
})
it('stops late microphone capture after the permission view is dismissed', async () => {
  const capture = Promise.withResolvers<Pick<MediaStream, 'getTracks'>>(), stop = vi.fn()
  media(vi.fn().mockReturnValue(capture.promise))
  const abort = new AbortController(), request = captureMicrophone(abort.signal)
  abort.abort()
  await expect(request).rejects.toThrow('cancelled')
  const track: Pick<MediaStreamTrack, 'stop'> = { stop }
  capture.resolve({ getTracks: () => [track as MediaStreamTrack] })
  await Promise.resolve(); await Promise.resolve()
  expect(stop).toHaveBeenCalledOnce()
})
