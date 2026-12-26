import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { mutateStoredProviderConfig, resolveAliyunConfigFor, StoredProviderConfig, writeProviderConfig } from '../src/settings.js'

const spies = vi.hoisted(() => ({
  write: vi.fn<typeof writeProviderConfig>(),
  key: vi.fn(),
  openaiKey: vi.fn(),
  read: vi.fn<() => Promise<StoredProviderConfig | undefined>>(),
  query: vi.fn(),
}))
vi.mock('../src/settings.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/settings.js')>(),
  readStoredProviderConfig: spies.read,
  writeProviderConfig: spies.write,
  mutateStoredProviderConfig: async (mutator: Parameters<typeof mutateStoredProviderConfig>[0]): Promise<StoredProviderConfig> => {
    const draft: StoredProviderConfig = structuredClone(await spies.read()) ?? {}
    const result = await mutator(draft)
    const next: StoredProviderConfig = result ?? draft
    await spies.write(next)
    return next
  },
  storeAliyunKey: spies.key,
  storeOpenAiCompatibleKey: spies.openaiKey,
  resolveAliyunConfigFor: vi.fn<typeof resolveAliyunConfigFor>(async (_ctx, _env, candidate) => ({ baseUrl: candidate?.baseUrl ?? 'https://dashscope.aliyuncs.com', apiKey: 'old-fake-key', model: 'omni' })),
}))
vi.mock('../src/aliyun/voices.js', async importOriginal => ({ ...await importOriginal<typeof import('../src/aliyun/voices.js')>(), queryAliyunTtsVoice: spies.query }))
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { createHttpExchange, createTestRegistry, mountRouteRegistry } from './test-doubles.ts'

it('persists an official workspace URL and key only in credential service', async () => {
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'avenlo-voice-config-test-'))
  spies.read.mockResolvedValue({ voiceId: 'old', workspaceId: 'old', region: 'beijing', keyHint: 'OLD' })
  spies.write.mockResolvedValue(undefined)
  spies.key.mockResolvedValue(true)
  spies.query.mockResolvedValue('OK')
  const { ctx, routes } = await mountRouteRegistry(createTestRegistry(), registerLiveVoiceRoutes)
  const handler = [...routes.entries()].find(([path]) => path.endsWith('/settings'))?.[1]
  if (!handler) throw new Error('missing settings route')
  const invoke = async (body: object) => {
    const exchange = createHttpExchange({ method: 'PUT', body: JSON.stringify(body) })
    await handler(exchange.req, exchange.res)
    return exchange
  }
  try {
    const res = await invoke({ baseUrl: 'https://new-work.ap-southeast-1.maas.aliyuncs.com', apiKey: 'fake-secret' })
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200)
    const saved = spies.write.mock.calls[0]?.[0]
    expect(saved).toMatchObject({ voiceId: 'old', workspaceId: 'new-work', region: 'singapore' })
    expect(JSON.stringify(saved)).not.toContain('fake-secret')
    expect(res.bodyText()).not.toMatch(/fake-secret|OLD/)
    expect(spies.key).toHaveBeenCalledTimes(1)
    await invoke({ apiKey: '' })
    expect(spies.key).toHaveBeenCalledTimes(1)
    spies.write.mockRejectedValueOnce(new Error('fake-secret'))
    const partial = await invoke({ apiKey: 'fake-secret' })
    expect(partial.writeHead.mock.calls[0]?.[0]).toBe(500)
    expect(JSON.parse(partial.bodyText())).toMatchObject({ keyUpdated: true, settingsSaved: false })
    expect(partial.bodyText()).not.toContain('fake-secret')
    spies.write.mockClear()
    spies.key.mockRejectedValueOnce(new Error('fake-secret'))
    const failed = await invoke({ apiKey: 'fake-secret' })
    expect(failed.writeHead.mock.calls[0]?.[0]).toBe(503)
    expect(JSON.parse(failed.bodyText())).toMatchObject({ keyUpdateUnknown: true, settingsSaved: false })
    expect(spies.write).not.toHaveBeenCalled()
    spies.read.mockResolvedValue({ customVoices: [{ id: 'custom', name: 'custom', targetModel: 'cosyvoice-v3-flash' }] })
    const candidate = await invoke({ ttsVoiceId: 'custom', baseUrl: 'https://new-work.ap-southeast-1.maas.aliyuncs.com', apiKey: 'new-fake-key' })
    expect(candidate.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(spies.query).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: 'https://new-work.ap-southeast-1.maas.aliyuncs.com', apiKey: 'new-fake-key' }), 'custom')
    spies.query.mockClear()
    const existingKey = await invoke({ ttsVoiceId: 'custom', baseUrl: 'https://new-work.ap-southeast-1.maas.aliyuncs.com', apiKey: '' })
    expect(existingKey.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(spies.query).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: 'https://new-work.ap-southeast-1.maas.aliyuncs.com', apiKey: 'old-fake-key' }), 'custom')
    spies.query.mockClear()
    spies.query.mockRejectedValueOnce(new Error('old voice is unavailable'))
    spies.read.mockResolvedValue({
      ttsVoiceId: 'custom', customVoices: [{ id: 'custom', name: 'custom', targetModel: 'cosyvoice-v3-flash' }],
    })
    const connectionOnly = await invoke({ baseUrl: 'https://dashscope-intl.aliyuncs.com', apiKey: 'new-fake-key' })
    expect(connectionOnly.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(spies.query).not.toHaveBeenCalled()
    spies.read.mockResolvedValue({
      baseUrl: 'https://dashscope.aliyuncs.com', region: 'beijing',
    })
    const changeRegion = await invoke({ region: 'singapore', workspaceId: '' })
    expect(changeRegion.writeHead.mock.calls[0]?.[0]).toBe(200)
    expect(spies.write.mock.lastCall?.[0]).not.toHaveProperty('baseUrl')
    spies.query.mockClear(); spies.key.mockClear(); spies.write.mockClear()
    const invalid = await invoke({ ttsVoiceId: 'custom', baseUrl: 'https://evil.test', apiKey: 'new-fake-key' })
    expect(invalid.writeHead.mock.calls[0]?.[0]).toBe(400)
    expect(spies.query).not.toHaveBeenCalled(); expect(spies.key).not.toHaveBeenCalled(); expect(spies.write).not.toHaveBeenCalled()
    const invalidOther = await invoke({ ttsVoiceId: 'custom', apiKey: 'new-fake-key', model: 4 })
    expect(invalidOther.writeHead.mock.calls[0]?.[0]).toBe(400)
    expect(spies.query).not.toHaveBeenCalled(); expect(spies.key).not.toHaveBeenCalled(); expect(spies.write).not.toHaveBeenCalled()
    const bad = await invoke({ baseUrl: 'https://evil.test' })
    expect(bad.writeHead.mock.calls[0]?.[0]).toBe(400)
    spies.key.mockResolvedValueOnce(true)
    spies.openaiKey.mockRejectedValueOnce(new Error('openai store failed'))
    const partialOpenAiThrow = await invoke({ apiKey: 'aliyun-ok-key', openaiApiKey: 'oai-fail-key' })
    expect(partialOpenAiThrow.writeHead.mock.calls[0]?.[0]).toBe(503)
    expect(JSON.parse(partialOpenAiThrow.bodyText())).toMatchObject({ keyUpdated: true, keyUpdateUnknown: true, settingsSaved: false })
    spies.key.mockResolvedValueOnce(true)
    spies.openaiKey.mockResolvedValueOnce(false)
    const partialOpenAiFalse = await invoke({ apiKey: 'aliyun-ok-key', openaiApiKey: 'oai-fail-key' })
    expect(partialOpenAiFalse.writeHead.mock.calls[0]?.[0]).toBe(503)
    expect(JSON.parse(partialOpenAiFalse.bodyText())).toMatchObject({ keyUpdated: true, settingsSaved: false })
  } finally {
    await ctx.fiber.dispose()
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})
