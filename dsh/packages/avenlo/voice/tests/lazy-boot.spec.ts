import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as aliyunClientModule from '../src/aliyun/client.js'
import * as broadcastCacheModule from '../src/broadcast-cache.js'
import * as liveVoicePlugin from '../src/index.ts'
import * as settingsModule from '../src/settings.js'
import { provideOwnerAdmission } from './test-doubles.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

describe('avenlo-voice lazy boot & synchronous service surface', () => {
  it('provides voice services synchronously while deferring key probe, AliyunVoiceProvider, and broadcast cache construction', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-lazy-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)

    const keyStateSpy = vi.spyOn(settingsModule, 'resolveAliyunKeyState')
    const cacheSpy = vi.spyOn(broadcastCacheModule, 'createBroadcastAudioCache')
    const omniSpy = vi.spyOn(aliyunClientModule, 'AliyunVoiceProvider')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    provideOwnerAdmission(ctx)
    ctx.provide('agents', { roots: () => [] })
    ctx.provide('commands', { register: () => () => {} })
    ctx.provide('sessions', {})
    ctx.provide('credentials', {
      resolve: async () => undefined,
      readRecord: async () => undefined,
    })

    await ctx.plugin(liveVoicePlugin)

    expect(ctx.get('avenloReminderSpeech')).toBeDefined()
    expect(ctx.get('avenloVoicePresence')).toBeDefined()
    expect(ctx.get('avenloVoiceAsr')).toBeDefined()
    expect(ctx.avenloVoicePresence.hasActiveCall()).toBe(false)
    expect(keyStateSpy).not.toHaveBeenCalled()
    expect(cacheSpy).not.toHaveBeenCalled()
    expect(omniSpy).not.toHaveBeenCalled()
  })
})
