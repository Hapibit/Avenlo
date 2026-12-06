import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAliyunTtsVoice } from '../src/aliyun/voices.js'
import { LIVE_SETTINGS_PATH, LIVE_VOICES_PATH } from '../src/ids.js'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { ALIYUN_CREDENTIAL_KEY, readStoredProviderConfig, storeAliyunKey } from '../src/settings.js'
import { provideOwnerAdmission, createHttpExchange, createTestRegistry } from './test-doubles.ts'

interface FakeCredential {
  kind: 'api-key'
  key: string
}

async function mountRoutesWithCredentials(initialKey?: string) {
  const keys = new Map<string, string>()
  if (initialKey !== undefined) {
    keys.set(String(ALIYUN_CREDENTIAL_KEY), initialKey)
  }
  const routes = new Map<string, (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void>>()
  const ctx = new Context()
  provideOwnerAdmission(ctx)
  const credentialsKey: string = 'credentials'
  ctx.provide(credentialsKey, {
    resolve: async () => undefined,
    readRecord: async (key: string) => {
      const value = keys.get(key)
      return value === undefined ? undefined : { kind: 'api-key', key: value } satisfies FakeCredential
    },
    modifyRecord: async (key: string, mutate: (current: unknown) => Promise<FakeCredential>) => {
      const next = await mutate(undefined)
      keys.set(key, next.key)
      return next
    },
  })
  const webServerKey: string = 'webServer'
  ctx.provide(webServerKey, {
    register: (route: { path: string; handler: (req: ReturnType<typeof createHttpExchange>['req'], res: ReturnType<typeof createHttpExchange>['res']) => void | Promise<void> }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
    registerUpgrade: () => () => {},
  })
  const registry = createTestRegistry()
  await ctx.plugin({
    apply(pluginCtx) {
      registerLiveVoiceRoutes(pluginCtx, registry)
    },
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  return { ctx, routes, keys }
}

let home: string
let previousHome: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'avenlo-aliyun-voice-spec-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe('Aliyun DashScope voice-enrollment and settings specification', () => {
  it('sends official create_voice parameters for design and enforces prefix and preview_text bounds', async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requests.push({ url, body })
      return new Response(JSON.stringify({
        output: {
          voice_id: 'cosyvoice-v3-flash-dafeiyu01-voice',
          target_model: 'cosyvoice-v3-flash',
          preview_audio: { data: 'UklGRg==', response_format: 'wav' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const config = {
      baseUrl: 'https://ws-demo123.cn-beijing.maas.aliyuncs.com',
      apiKey: 'sk-test',
      model: 'qwen3.8-omni-flash-realtime',
    }
    const previewText = '大家好，欢迎来到今天的课程，我们一起开始学习吧！'
    const created = await createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu_01_extra!',
      prompt: '温柔清晰、语速适中的年轻女声',
      previewText,
    })

    expect(created).toEqual({
      voiceId: 'cosyvoice-v3-flash-dafeiyu01-voice',
      targetModel: 'cosyvoice-v3-flash',
      previewAudio: 'UklGRg==',
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('https://ws-demo123.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization')
    expect(requests[0]?.body).toEqual({
      model: 'voice-enrollment',
      input: {
        action: 'create_voice',
        target_model: 'cosyvoice-v3-flash',
        prefix: 'dafeiyu01e',
        voice_prompt: '温柔清晰、语速适中的年轻女声',
        preview_text: previewText,
      },
      parameters: {
        sample_rate: 24000,
        response_format: 'wav',
      },
    })

    // Enforce trimmed preview_text 15..200 chars and voice_prompt 1..500 chars
    await expect(createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu01',
      prompt: '温柔女声',
      previewText: '太短的试听文本',
    })).rejects.toThrow(/invalid length/)

    await expect(createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu01',
      prompt: '温柔女声',
      previewText: `   短文本   ${' '.repeat(15)}`,
    })).rejects.toThrow(/invalid length/)

    await expect(createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu01',
      prompt: '温柔女声',
      previewText: '字'.repeat(201),
    })).rejects.toThrow(/invalid length/)

    await expect(createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu01',
      prompt: '   ',
      previewText,
    })).rejects.toThrow(/invalid length/)

    await expect(createAliyunTtsVoice(config, {
      kind: 'design',
      prefix: 'dafeiyu01',
      prompt: '声'.repeat(501),
      previewText,
    })).rejects.toThrow(/invalid length/)
  })

  it('preserves workspaceId and region when baseUrl is sent alongside them, and clears workspaceId when generic baseUrl is sent alone', async () => {
    const { ctx, routes } = await mountRoutesWithCredentials('sk-test')
    try {
      const settingsHandler = routes.get(LIVE_SETTINGS_PATH)
      if (!settingsHandler) throw new Error('missing settings route')

      const putWithWorkspace = createHttpExchange({
        method: 'PUT',
        body: JSON.stringify({
          workspaceId: 'ws-demo123',
          region: 'singapore',
          baseUrl: 'https://dashscope.aliyuncs.com',
        }),
      })
      await settingsHandler(putWithWorkspace.req, putWithWorkspace.res)
      expect(putWithWorkspace.writeHead.mock.calls[0]?.[0]).toBe(200)

      const storedAfterCombo = await readStoredProviderConfig()
      expect(storedAfterCombo.workspaceId).toBe('ws-demo123')
      expect(storedAfterCombo.region).toBe('singapore')

      const comboResponse = JSON.parse(putWithWorkspace.bodyText()) as Record<string, unknown>
      expect(comboResponse.workspaceId).toBe('ws-demo123')
      expect(comboResponse.region).toBe('singapore')
      expect(comboResponse.baseUrl).toBe('https://ws-demo123.ap-southeast-1.maas.aliyuncs.com')
      expect(comboResponse.model).toBe('qwen3.8-omni-flash-realtime')
      expect(comboResponse.ttsModel).toBe('cosyvoice-v3-flash')
      expect(Array.isArray(comboResponse.voices)).toBe(true)
      expect(Array.isArray(comboResponse.omniVoices)).toBe(true)

      // Sending generic baseUrl alone without workspaceId clears the previously stored workspaceId
      const putGenericOnly = createHttpExchange({
        method: 'PUT',
        body: JSON.stringify({
          baseUrl: 'https://dashscope.aliyuncs.com',
        }),
      })
      await settingsHandler(putGenericOnly.req, putGenericOnly.res)
      expect(putGenericOnly.writeHead.mock.calls[0]?.[0]).toBe(200)

      const storedAfterClear = await readStoredProviderConfig()
      expect(storedAfterClear.workspaceId).toBeUndefined()
      expect(storedAfterClear.region).toBe('beijing')

      const clearResponse = JSON.parse(putGenericOnly.bodyText()) as Record<string, unknown>
      expect(clearResponse.workspaceId).toBe('')
      expect(clearResponse.region).toBe('beijing')
      expect(clearResponse.baseUrl).toBe('https://dashscope.aliyuncs.com')

      // Even if a legacy payload passes another model/targetModel, routes lock to fixed built-in models
      const putLockedModels = createHttpExchange({
        method: 'PUT',
        body: JSON.stringify({
          model: 'legacy-model',
          targetModel: 'legacy-target',
          ttsVoiceId: 'longanhuan_v3',
        }),
      })
      await settingsHandler(putLockedModels.req, putLockedModels.res)
      expect(putLockedModels.writeHead.mock.calls[0]?.[0]).toBe(200)
      const lockedResponse = JSON.parse(putLockedModels.bodyText()) as Record<string, unknown>
      expect(lockedResponse.model).toBe('qwen3.8-omni-flash-realtime')
      expect(lockedResponse.targetModel).toBe('qwen3.8-omni-flash-realtime')
      expect(lockedResponse.ttsModel).toBe('cosyvoice-v3-flash')
      expect(lockedResponse.ttsVoiceId).toBe('longanhuan_v3')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('accepts valid explicit prefix and rejects non-ASCII or overlong prefix on POST /voices', async () => {
    const { ctx, routes } = await mountRoutesWithCredentials()
    await storeAliyunKey(ctx, 'sk-test')
    const outboundBodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        outboundBodies.push(JSON.parse(init.body) as Record<string, unknown>)
      }
      return new Response(JSON.stringify({
        output: {
          voice_id: 'cosyvoice-v3-flash-dafeiyu01-created',
          target_model: 'cosyvoice-v3-flash',
          preview_audio: { data: 'UklGRg==', response_format: 'wav' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    try {
      const voicesHandler = routes.get(LIVE_VOICES_PATH)
      if (!voicesHandler) throw new Error('missing voices route')

      const invalidChinese = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          ttsKind: 'design',
          consent: true,
          prefix: '中文前缀!',
          prompt: '温暖知性的女声',
          previewText: '大家好，欢迎来到今天的分享，希望这段内容对你有帮助。',
        }),
      })
      await voicesHandler(invalidChinese.req, invalidChinese.res)
      expect(invalidChinese.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(JSON.parse(invalidChinese.bodyText())).toEqual({
        error: 'prefix must be 1–10 ASCII letters or digits',
      })

      const invalidTooLong = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          ttsKind: 'design',
          consent: true,
          prefix: 'dafeiyu0123',
          prompt: '温暖知性的女声',
          previewText: '大家好，欢迎来到今天的分享，希望这段内容对你有帮助。',
        }),
      })
      await voicesHandler(invalidTooLong.req, invalidTooLong.res)
      expect(invalidTooLong.writeHead.mock.calls[0]?.[0]).toBe(400)

      const invalidPreviewTrim = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          ttsKind: 'design',
          consent: true,
          prefix: 'dafeiyu01',
          prompt: '温暖知性的女声',
          previewText: `   太短了   ${' '.repeat(12)}`,
        }),
      })
      await voicesHandler(invalidPreviewTrim.req, invalidPreviewTrim.res)
      expect(invalidPreviewTrim.writeHead.mock.calls[0]?.[0]).toBe(400)
      expect(outboundBodies).toHaveLength(0)

      const validExchange = createHttpExchange({
        method: 'POST',
        body: JSON.stringify({
          ttsKind: 'design',
          consent: true,
          prefix: 'dafeiyu01',
          name: '大飞鱼定制音色',
          prompt: '温暖知性的女声',
          previewText: '大家好，欢迎来到今天的分享，希望这段内容对你有帮助。',
        }),
      })
      await voicesHandler(validExchange.req, validExchange.res)
      expect(validExchange.writeHead.mock.calls[0]?.[0]).toBe(200)
      expect(outboundBodies).toHaveLength(1)
      expect(outboundBodies[0]).toEqual({
        model: 'voice-enrollment',
        input: {
          action: 'create_voice',
          target_model: 'cosyvoice-v3-flash',
          prefix: 'dafeiyu01',
          voice_prompt: '温暖知性的女声',
          preview_text: '大家好，欢迎来到今天的分享，希望这段内容对你有帮助。',
        },
        parameters: {
          sample_rate: 24000,
          response_format: 'wav',
        },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
