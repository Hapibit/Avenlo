import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

const open = vi.hoisted(() => vi.fn())
vi.mock('../src/microphone-host.js', () => ({ openMicrophoneSettings: open, describeHostMicrophone: vi.fn() }))

import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_PATH } from '../src/ids.js'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { createHttpExchange, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
let handler: Handler
let routeCtx: Context | undefined

beforeEach(async () => {
  open.mockReset().mockResolvedValue(undefined)
  const mounted = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
  routeCtx = mounted.ctx
  const found = mounted.routes.get(LIVE_MICROPHONE_SETTINGS_PATH)
  if (!found) throw new Error('missing microphone-settings route')
  handler = found
})

afterEach(async () => {
  await routeCtx?.fiber.dispose()
  routeCtx = undefined
})

async function invoke(method = 'POST', headers: Record<string, string> = { [LIVE_ACTION_HEADER]: 'microphone-settings' }) {
  const exchange = createHttpExchange({ method, headers: { host: '127.0.0.1:1234', ...headers } })
  await handler(exchange.req, exchange.res)
  return exchange.writeHead.mock.calls[0]?.[0]
}

it('opens the fixed settings pane only on an explicit same-origin POST', async () => {
  expect(await invoke()).toBe(200)
  expect(await invoke('POST', { 'x-dsh-livevoice-action': 'microphone-settings' })).toBe(200)
  expect(open).toHaveBeenCalledTimes(2)
})

it('rejects GET, cross-site and missing action headers before opening anything', async () => {
  expect(await invoke('GET')).toBe(405)
  expect(await invoke('POST', {})).toBe(403)
  expect(await invoke('POST', { [LIVE_ACTION_HEADER]: 'microphone-settings', origin: 'https://evil.example' })).toBe(403)
  expect(await invoke('POST', { [LIVE_ACTION_HEADER]: 'microphone-settings', 'sec-fetch-site': 'cross-site' })).toBe(403)
  expect(open).not.toHaveBeenCalled()
})

it('reports opening failure instead of pretending to have opened settings', async () => {
  open.mockRejectedValueOnce(new Error('open failed'))
  expect(await invoke()).toBe(503)
})
