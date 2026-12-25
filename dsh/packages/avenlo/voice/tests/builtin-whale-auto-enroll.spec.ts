import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AliyunConfig } from '../src/aliyun/config.js'
import { invalidateAliyunTtsVoiceCache } from '../src/aliyun/voices.js'
import {
  builtinWhaleKeyHash,
  describeBuiltinWhaleTtsState,
  disposeBuiltinWhaleWarmupTimers,
  ensureBuiltinWhaleOmniVoice,
  ensureBuiltinWhaleTtsVoice,
  isBuiltinWhaleBindingCurrent,
  resetBuiltinWhaleStateForTests,
  resolveBuiltinWhaleOmniVoiceForDial,
  resolveBuiltinWhaleTtsVoiceForPlayback,
} from '../src/builtin-whale.js'
import { readStoredProviderConfig, writeProviderConfig } from '../src/settings.js'

let previousHome: string | undefined
let previousAutoEnroll: string | undefined
let tempHome = ''

const baseConfig: AliyunConfig = {
  apiKey: 'sk-test-whale-auto-1234',
  baseUrl: 'https://dashscope.aliyuncs.com',
  region: 'beijing',
  workspaceId: 'ws-whale-01',
  model: 'qwen3.8-omni-flash-realtime',
}

beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  previousAutoEnroll = process.env.AVENLO_VOICE_TEST_AUTO_ENROLL
  tempHome = await mkdtemp(join(tmpdir(), 'avenlo-whale-auto-'))
  process.env.DSH_HOME = tempHome
  process.env.AVENLO_VOICE_TEST_AUTO_ENROLL = '1'
  resetBuiltinWhaleStateForTests()
  invalidateAliyunTtsVoiceCache()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetBuiltinWhaleStateForTests()
  invalidateAliyunTtsVoiceCache()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousAutoEnroll === undefined) delete process.env.AVENLO_VOICE_TEST_AUTO_ENROLL
  else process.env.AVENLO_VOICE_TEST_AUTO_ENROLL = previousAutoEnroll
  if (tempHome) await rm(tempHome, { recursive: true, force: true })
})

describe('builtin Whale Girl silent auto-enrollment and default playback resolution', () => {
  it('enrolls CosyVoice TTS and Qwen-Omni silently without polluting customVoices and deduplicates in-flight calls', async () => {
    let ttsCalls = 0
    let omniCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        model?: string
        input?: { action?: string; target_model?: string }
      }
      if (body.model === 'voice-enrollment' && body.input?.action === 'create_voice') {
        ttsCalls += 1
        return new Response(JSON.stringify({
          output: { voice_id: 'cosyvoice-v3-flash-whaletts-auto1', target_model: 'cosyvoice-v3-flash' },
        }), { status: 200 })
      }
      if (body.model === 'qwen-voice-enrollment' && body.input?.action === 'create') {
        omniCalls += 1
        return new Response(JSON.stringify({
          output: { voice: 'qwen-omni-whale-auto1', target_model: 'qwen3.8-omni-flash-realtime' },
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    const [ttsA, ttsB] = await Promise.all([
      ensureBuiltinWhaleTtsVoice(baseConfig, {}),
      ensureBuiltinWhaleTtsVoice(baseConfig, {}),
    ])
    expect(ttsA).toBe('cosyvoice-v3-flash-whaletts-auto1')
    expect(ttsB).toBe('cosyvoice-v3-flash-whaletts-auto1')
    expect(ttsCalls).toBe(1)

    const omni = await ensureBuiltinWhaleOmniVoice(baseConfig, await readStoredProviderConfig())
    expect(omni).toBe('qwen-omni-whale-auto1')
    expect(omniCalls).toBe(1)

    const persisted = await readStoredProviderConfig()
    expect(persisted.customVoices).toBeUndefined()
    expect(persisted.builtinWhale).toEqual({
      ttsVoiceId: 'cosyvoice-v3-flash-whaletts-auto1',
      omniVoiceId: 'qwen-omni-whale-auto1',
      region: 'beijing',
      workspaceId: 'ws-whale-01',
      keyHash: builtinWhaleKeyHash(baseConfig.apiKey),
    })
    expect(isBuiltinWhaleBindingCurrent(persisted.builtinWhale, baseConfig)).toBe(true)
    expect(isBuiltinWhaleBindingCurrent(persisted.builtinWhale, { ...baseConfig, apiKey: 'sk-other-key' })).toBe(false)
  })

  it('uses enrolled Whale Girl TTS once status is OK and falls back cleanly while DEPLOYING', async () => {
    let reviewStatus: 'DEPLOYING' | 'OK' = 'DEPLOYING'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      output: {
        voice_id: 'cosyvoice-v3-flash-whaletts-ready',
        target_model: 'cosyvoice-v3-flash',
        status: reviewStatus,
      },
    }), { status: 200 })))

    await writeProviderConfig({
      builtinWhale: {
        ttsVoiceId: 'cosyvoice-v3-flash-whaletts-ready',
        omniVoiceId: 'qwen-omni-whale-ready',
        region: 'beijing',
        workspaceId: 'ws-whale-01',
        keyHash: builtinWhaleKeyHash(baseConfig.apiKey),
      },
    })
    const stored = await readStoredProviderConfig()

    // While Alibaba Cloud review is DEPLOYING, returns undefined so caller falls back to system voice.
    expect(await resolveBuiltinWhaleTtsVoiceForPlayback(baseConfig, stored)).toBeUndefined()

    // Once approved (OK), resolves directly to the cloned Whale Girl TTS voice.
    reviewStatus = 'OK'
    expect(await resolveBuiltinWhaleTtsVoiceForPlayback(baseConfig, stored)).toBe('cosyvoice-v3-flash-whaletts-ready')

    // Omni dial immediately reuses persisted binding without extra enrollment calls.
    expect(await resolveBuiltinWhaleOmniVoiceForDial(baseConfig, stored)).toBe('qwen-omni-whale-ready')
  })

  it('reuses an existing OK cloud whaletts voice via list_voice without duplicate create_voice calls', async () => {
    let createCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        model?: string
        input?: { action?: string }
      }
      if (body.model === 'voice-enrollment' && body.input?.action === 'list_voice') {
        return new Response(JSON.stringify({
          output: {
            voice_list: [
              { voice_id: 'cosyvoice-v3-flash-whaletts-reused1', target_model: 'cosyvoice-v3-flash', status: 'OK' },
            ],
          },
        }), { status: 200 })
      }
      if (body.model === 'voice-enrollment' && body.input?.action === 'create_voice') {
        createCalls += 1
      }
      return new Response('{}', { status: 404 })
    }))

    const voiceId = await ensureBuiltinWhaleTtsVoice(baseConfig, {})
    expect(voiceId).toBe('cosyvoice-v3-flash-whaletts-reused1')
    expect(createCalls).toBe(0)
    const persisted = await readStoredProviderConfig()
    expect(persisted.builtinWhale?.ttsVoiceId).toBe('cosyvoice-v3-flash-whaletts-reused1')
    expect(describeBuiltinWhaleTtsState(baseConfig, persisted)).toEqual({ bound: true, state: 'ready' })
  })

  it('reuses an existing OK cloud Omni whale voice via list_voice without duplicate create calls and skips whaletts or UNDEPLOYED entries', async () => {
    let createCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        model?: string
        input?: { action?: string }
      }
      if (body.model === 'voice-enrollment' && body.input?.action === 'list_voice') {
        return new Response(JSON.stringify({
          output: {
            voice_list: [
              { voice_id: 'cosyvoice-v3-flash-whaletts-wrong', target_model: 'cosyvoice-v3-flash', status: 'OK' },
              { voice_id: 'qwen3.8-omni-flash-realtime-whale-bad', target_model: 'qwen3.8-omni-flash-realtime', status: 'UNDEPLOYED' },
              { voice_id: 'qwen3.8-omni-flash-realtime-whale-reused', target_model: 'qwen3.8-omni-flash-realtime', status: 'OK' },
            ],
          },
        }), { status: 200 })
      }
      if (body.model === 'qwen-voice-enrollment' && body.input?.action === 'create') {
        createCalls += 1
      }
      return new Response('{}', { status: 404 })
    }))

    const omniVoiceId = await ensureBuiltinWhaleOmniVoice(baseConfig, {})
    expect(omniVoiceId).toBe('qwen3.8-omni-flash-realtime-whale-reused')
    expect(createCalls).toBe(0)
    const persisted = await readStoredProviderConfig()
    expect(persisted.builtinWhale?.omniVoiceId).toBe('qwen3.8-omni-flash-realtime-whale-reused')
  })

  it('polls a DEPLOYING voice into OK within budget and supports forceRetry after transient failure', async () => {
    let queryCount = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        input?: { action?: string }
      }
      if (body.input?.action === 'query_voice') {
        queryCount += 1
        return new Response(JSON.stringify({
          output: {
            target_model: 'cosyvoice-v3-flash',
            status: queryCount >= 2 ? 'OK' : 'DEPLOYING',
          },
        }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }))

    await writeProviderConfig({
      builtinWhale: {
        ttsVoiceId: 'cosyvoice-v3-flash-whaletts-poll',
        region: 'beijing',
        workspaceId: 'ws-whale-01',
        keyHash: builtinWhaleKeyHash(baseConfig.apiKey),
      },
    })
    const stored = await readStoredProviderConfig()
    const resolved = await resolveBuiltinWhaleTtsVoiceForPlayback(baseConfig, stored, undefined, {
      pollBudgetMs: 300,
      pollIntervalMs: 15,
    })
    expect(resolved).toBe('cosyvoice-v3-flash-whaletts-poll')
    expect(queryCount).toBe(2)

    // Verify failure cooldown and forceRetry recovery on a fresh config.
    await writeProviderConfig({})
    const failedConfig: AliyunConfig = { ...baseConfig, apiKey: 'sk-test-retry-whale' }
    expect(await ensureBuiltinWhaleTtsVoice(failedConfig, {})).toBeUndefined()
    expect(describeBuiltinWhaleTtsState(failedConfig, {})).toEqual({ bound: false, state: 'failed' })

    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        input?: { action?: string }
      }
      if (body.input?.action === 'list_voice') {
        return new Response(JSON.stringify({ output: { voice_list: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({
        output: { voice_id: 'cosyvoice-v3-flash-whaletts-recovered', target_model: 'cosyvoice-v3-flash' },
      }), { status: 200 })
    }))
    // Blocked by cooldown without forceRetry, succeeds immediately with forceRetry.
    expect(await ensureBuiltinWhaleTtsVoice(failedConfig, {})).toBeUndefined()
    expect(await ensureBuiltinWhaleTtsVoice(failedConfig, {}, { forceRetry: true }))
      .toBe('cosyvoice-v3-flash-whaletts-recovered')
  })

  it('A9 regression: reports state=failed (never ready) in describeBuiltinWhaleTtsState when runtimeState is failed for a bound voice', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        input?: { action?: string }
      }
      if (body.input?.action === 'query_voice') {
        return new Response(JSON.stringify({
          output: { target_model: 'cosyvoice-v3-flash', status: 'UNDEPLOYED' },
        }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }))

    await writeProviderConfig({
      builtinWhale: {
        ttsVoiceId: 'cosyvoice-v3-flash-whaletts-undeployed',
        region: 'beijing',
        workspaceId: 'ws-whale-01',
        keyHash: builtinWhaleKeyHash(baseConfig.apiKey),
      },
    })
    const staleSnapshot = await readStoredProviderConfig()
    expect(await resolveBuiltinWhaleTtsVoiceForPlayback(baseConfig, staleSnapshot)).toBeUndefined()
    // Even with a stale bound snapshot (or cloned whale voice), failed runtimeState must not report ready.
    expect(describeBuiltinWhaleTtsState(baseConfig, staleSnapshot)).toEqual({ bound: true, state: 'failed' })
    expect(describeBuiltinWhaleTtsState(baseConfig, {
      customVoices: [{ id: 'cosyvoice-v3-flash-whaletts-custom', name: '鲸鱼娘测试', targetModel: 'cosyvoice-v3-flash' }],
    })).toEqual({ bound: true, state: 'failed' })
  })

  it('does not re-arm warmup readiness poll timers after disposeBuiltinWhaleWarmupTimers()', async () => {
    const prevVitest = process.env.VITEST
    vi.useFakeTimers()
    let queryCalls = 0
    let releaseQuery!: () => void
    const queryGate = new Promise<void>((resolve) => { releaseQuery = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        input?: { action?: string }
      }
      if (body.input?.action === 'query_voice') {
        queryCalls += 1
        if (queryCalls === 2) await queryGate
        return new Response(JSON.stringify({
          output: { target_model: 'cosyvoice-v3-flash', status: 'DEPLOYING' },
        }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }))

    try {
      process.env.VITEST = 'false'
      await writeProviderConfig({
        builtinWhale: {
          ttsVoiceId: 'cosyvoice-v3-flash-whaletts-dispose',
          region: 'beijing',
          workspaceId: 'ws-whale-01',
          keyHash: builtinWhaleKeyHash(baseConfig.apiKey),
        },
      })
      const stored = await readStoredProviderConfig()
      expect(await resolveBuiltinWhaleTtsVoiceForPlayback(baseConfig, stored, undefined, {
        pollBudgetMs: 0,
        pollIntervalMs: 10,
      })).toBeUndefined()
      expect(queryCalls).toBe(1)

      // Advance past first warmup delay (3s) so the poll query starts and stays in-flight.
      await vi.advanceTimersByTimeAsync(3_100)
      expect(queryCalls).toBe(2)

      // Dispose while poll query is in-flight, then resolve query as DEPLOYING and advance past later delays.
      disposeBuiltinWhaleWarmupTimers()
      releaseQuery()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(queryCalls).toBe(2)
    } finally {
      if (prevVitest === undefined) delete process.env.VITEST
      else process.env.VITEST = prevVitest
      vi.useRealTimers()
    }
  })
})
