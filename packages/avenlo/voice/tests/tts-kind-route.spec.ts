import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { createHttpExchange, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'
vi.mock('../src/settings.js', async importOriginal => ({ ...await importOriginal<typeof import('../src/settings.js')>(), resolveAliyunConfigFor: vi.fn(async () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test', model: 'omni' })), readStoredProviderConfig: vi.fn(async () => ({})), writeProviderConfig: vi.fn(async () => {}) }))

it('rejects unknown or mistyped ttsKind before any provider request', async () => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'avenlo-voice-kind-test-'))
  const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
  const handler = [...routes.entries()].find(([path]) => path.endsWith('/voices'))?.[1]
  if (!handler) throw new Error('missing voices route')
  const fetchFake = vi.fn(async () => new Response(JSON.stringify({ output: { voice: 'unexpected' } })))
  vi.stubGlobal('fetch', fetchFake)
  try {
    for (const ttsKind of ['cloen', '', null, 42]) {
      const exchange = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({ ttsKind, consent: true, data: 'AA==', mime: 'audio/wav' }),
      })
      await handler(exchange.req, exchange.res)
      expect(exchange.writeHead.mock.calls[0]?.[0]).toBe(400)
    }
    expect(fetchFake).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})
