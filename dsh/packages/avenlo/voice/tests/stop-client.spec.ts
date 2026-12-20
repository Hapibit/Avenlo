import { describe, expect, it, vi } from 'vitest'
import {
  cancelLiveSpeech,
  fetchLiveStatus,
  fetchVoicePreview,
  startLiveCall,
  stopLiveCall,
  stopLiveCallConfirmed,
  stopLiveSessionConfirmed,
} from '../src/client/api.ts'

it('resolves HTTP actions beneath the mounted Web application and at the Electron root', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' }))))
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  try {
    await fetchLiveStatus()
    await fetchVoicePreview({ kind: 'tts', voiceId: 'fixture-voice' })
    await startLiveCall({ sessionId: 'session-id', voice: 'Tina' })
    await stopLiveCall('fixture-token')
    await stopLiveCallConfirmed('fixture-token')
    await cancelLiveSpeech('fixture-token')
    const ordinary = fetch.mock.calls[2]?.[1]?.body
    expect(typeof ordinary === 'string' && JSON.parse(ordinary)).toEqual({ sessionId: 'session-id', voice: 'Tina' })
    const endpoints = ['status', 'voices/preview', 'calls', 'stop', 'stop', 'cancel']
    for (const base of ['https://app.example/', 'https://app.example/shell/dsh/', 'dsh-app://app/']) {
      const resolved = fetch.mock.calls.map(([url]) => {
        if (typeof url !== 'string') throw new Error('Voice fetch should use a document-relative route string')
        return new URL(url, base).href
      })
      expect(resolved).toEqual(endpoints.map(endpoint => `${base}plugins/avenlo-voice/${endpoint}`))
    }
    await fetchLiveStatus(undefined, true)
    expect(fetch.mock.lastCall?.[0]).toBe('plugins/avenlo-voice/status?skydive=1')
    await fetchLiveStatus(undefined, false, true)
    expect(fetch.mock.lastCall?.[0]).toBe('plugins/avenlo-voice/status?dial=1')
    await startLiveCall({ sessionId: 'session-id', voice: 'Tina', skydive: true })
    const skydiveBody = fetch.mock.lastCall?.[1]?.body
    expect(typeof skydiveBody === 'string' && JSON.parse(skydiveBody)).toMatchObject({ skydive: true, shareScreen: false })
  } finally {
    fetch.mockRestore()
    vi.unstubAllGlobals()
  }
})

describe('voice-confirm interoperates with old and current hosts', () => {
  it('rejects an old host response that says stopped without the strict confirmation marker', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ stopped: true })))
    try {
      await expect(stopLiveCallConfirmed('fixture-token')).rejects.toThrow(/confirm/i)
      const body = fetch.mock.calls[0]?.[1]?.body
      if (typeof body !== 'string') throw new Error('missing stop request body')
      expect(JSON.parse(body)).toEqual({
        callToken: 'fixture-token', requireConfirmation: true,
      })
    } finally { fetch.mockRestore() }
  })

  it('accepts the current strict marker while preserving the legacy caller', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ stopped: true })))
    try {
      await expect(stopLiveCallConfirmed('fixture-token')).resolves.toBeUndefined()
      await expect(stopLiveCall('fixture-token')).resolves.toBeUndefined()
      const body = fetch.mock.calls[1]?.[1]?.body
      if (typeof body !== 'string') throw new Error('missing stop request body')
      expect(JSON.parse(body)).toEqual({ callToken: 'fixture-token' })
    } finally { fetch.mockRestore() }
  })
})

describe('HTTP timeouts and caller cancellation', () => {
  it('propagates caller AbortSignal to startLiveCall and times out control endpoints cleanly', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })
    })
    try {
      const caller = new AbortController()
      const startReq = startLiveCall({ sessionId: 's-abort', voice: 'Tina', signal: caller.signal })
      caller.abort()
      await expect(startReq).rejects.toThrow(/cancelled/i)

      const statusReq = fetchLiveStatus()
      const statusCheck = expect(statusReq).rejects.toMatchObject({ name: 'LiveCallError', kind: 'network' })
      await vi.advanceTimersByTimeAsync(12_001)
      await statusCheck

      const stopReq = stopLiveCallConfirmed('tok-timeout')
      const stopCheck = expect(stopReq).rejects.toMatchObject({ name: 'LiveCallError', kind: 'network' })
      await vi.advanceTimersByTimeAsync(12_001)
      await stopCheck

      const cancelReq = cancelLiveSpeech('tok-timeout')
      const cancelCheck = expect(cancelReq).rejects.toMatchObject({ name: 'LiveCallError', kind: 'network' })
      await vi.advanceTimersByTimeAsync(12_001)
      await cancelCheck
    } finally {
      vi.useRealTimers()
      fetchSpy.mockRestore()
    }
  })

  it('sets status on HTTP error responses and sets cancelled without status on caller abort', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'session busy', kind: 'session' }), { status: 409 }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    try {
      await expect(startLiveCall({ sessionId: 's-409', voice: 'Tina' })).rejects.toMatchObject({
        name: 'LiveCallError',
        kind: 'session',
        status: 409,
      })
      await expect(startLiveCall({ sessionId: 's-502', voice: 'Tina' })).rejects.toMatchObject({
        name: 'LiveCallError',
        status: 502,
      })

      const preAborted = new AbortController()
      preAborted.abort()
      await expect(startLiveCall({ sessionId: 's-aborted', voice: 'Tina', signal: preAborted.signal })).rejects.toMatchObject({
        name: 'LiveCallError',
        kind: 'network',
        status: undefined,
        cancelled: true,
      })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('stopLiveSessionConfirmed posts sessionId with requireConfirmation and validates marker', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ stopped: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' })))
    try {
      await expect(stopLiveSessionConfirmed('session-recover')).rejects.toThrow(/confirm/i)
      await expect(stopLiveSessionConfirmed('session-recover')).resolves.toBeUndefined()
      const body = fetchSpy.mock.calls[1]?.[1]?.body
      if (typeof body !== 'string') throw new Error('missing session stop request body')
      expect(JSON.parse(body)).toEqual({ sessionId: 'session-recover', requireConfirmation: true })
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
