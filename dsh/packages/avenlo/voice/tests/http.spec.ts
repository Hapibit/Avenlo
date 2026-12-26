import { describe, expect, it, vi } from 'vitest'
import { errorMessage, trustedRequest } from '../src/http.ts'
import * as ids from '../src/ids.ts'
import { registerLiveVoiceRoutes } from '../src/routes.ts'
import { createHttpExchange, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'

describe('errorMessage', () => {
  it('appends the fetch cause when undici only says fetch failed', () => {
    const error = new Error('fetch failed')
    error.cause = new Error('connect ECONNREFUSED 127.0.0.1:45678')
    expect(errorMessage(error)).toBe('fetch failed: connect ECONNREFUSED 127.0.0.1:45678')
  })

  it('does not duplicate a cause already in the message', () => {
    const error = new Error('fetch failed: timeout')
    error.cause = new Error('timeout')
    expect(errorMessage(error)).toBe('fetch failed: timeout')
  })
})

it('normalizes explicit HTTPS default ports without accepting mismatched origins', () => {
  const exchange = (origin: string) => createHttpExchange({ method: 'GET', headers: { host: 'localhost:443', origin } })
  expect(trustedRequest(exchange('https://localhost').req)).toBe(true)
  expect(trustedRequest(exchange('https://localhost:444').req)).toBe(false)
  expect(trustedRequest(exchange('https://other.test').req)).toBe(false)
  expect(trustedRequest(exchange('ftp://localhost:443').req)).toBe(false)
})

it('requires an authenticated peer for every voice HTTP route and the exact media upgrade', async () => {
  const admit = vi.fn(() => ({ rejection: 401 }))
  const { fiber, routes, upgrades } = await mountRouteRegistry(createTestRegistry(), (pluginCtx, registry) => {
    const service: string = 'connection'
    pluginCtx.provide(service, { admit })
    registerLiveVoiceRoutes(pluginCtx, registry)
  }, { defaultAdmission: false })
  try {
    for (const [path, method] of [
      [ids.LIVE_STATUS_PATH, 'GET'], [ids.LIVE_SETTINGS_PATH, 'GET'], [ids.LIVE_SETTINGS_PATH, 'PUT'],
      [ids.LIVE_VOICES_PATH, 'POST'], [ids.LIVE_VOICES_PREVIEW_PATH, 'POST'], [ids.LIVE_CALLS_PATH, 'POST'],
      [ids.LIVE_EVENTS_PATH, 'GET'], [ids.LIVE_STOP_PATH, 'POST'], [ids.LIVE_CANCEL_PATH, 'POST'],
      [ids.LIVE_MICROPHONE_SETTINGS_PATH, 'POST'], [ids.LIVE_LOCAL_DISCOVERY_PATH, 'GET'],
    ] as const) {
      const exchange = createHttpExchange({ method, headers: { [ids.LIVE_ACTION_HEADER]: 'microphone-settings' } })
      await routes.get(path)?.(exchange.req, exchange.res)
      expect(exchange.writeHead, path).toHaveBeenCalledWith(401, expect.anything())
    }
    expect([...upgrades.keys()]).toEqual([ids.LIVE_AUDIO_PATH])
    const exchange = createHttpExchange({ method: 'GET' })
    const response = vi.spyOn(exchange.socket, 'end').mockReturnValue(exchange.socket)
    upgrades.get(ids.LIVE_AUDIO_PATH)?.(exchange.req, exchange.socket, Buffer.alloc(0))
    expect(response).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 401 Unauthorized/u))
  } finally {
    await fiber.dispose()
  }
})
