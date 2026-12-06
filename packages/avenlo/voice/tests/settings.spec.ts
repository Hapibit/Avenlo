import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALIYUN_CREDENTIAL_KEY,
  LEGACY_ALIYUN_CREDENTIAL_KEY,
  aliyunKeyConfigured,
  readAliyunKey,
  readStoredProviderConfig,
  resolveAliyunConfigFor,
  resolveAliyunKeyState,
  selectLiveProviderKindFor,
  storeAliyunKey,
  writeProviderConfig,
} from '../src/settings.js'

interface FakeCredential {
  kind: 'api-key'
  key: string
}

function fakeContext(
  keys: Map<string, string>,
  overrides: {
    failModify?: boolean
    corruptReadback?: boolean
    failDelete?: boolean
    resolve?: (ref: string) => Promise<{ value: string; source: string } | undefined>
  } = {},
): Context {
  const ctx = new Context()
  const serviceKey: string = 'credentials'
  ctx.provide(serviceKey, {
    resolve: overrides.resolve ?? (async () => undefined),
    readRecord: async (key: string) => {
      const value = keys.get(key)
      return value === undefined ? undefined : { kind: 'api-key', key: value } satisfies FakeCredential
    },
    modifyRecord: async (
      key: string,
      mutate: (current: unknown) => Promise<FakeCredential>,
    ) => {
      if (overrides.failModify) throw new Error('credential write refused')
      const next = await mutate(undefined)
      keys.set(key, overrides.corruptReadback ? 'corrupted-mismatch' : next.key)
      return next
    },
    deleteRecord: async (key: string) => {
      if (overrides.failDelete) throw new Error('credential delete refused')
      keys.delete(key)
    },
  })
  return ctx
}

let home: string
let previousHome: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-settings-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe('live voice settings', () => {
  it('persists non-secret settings and uses the stored credential over the environment', async () => {
    await writeProviderConfig({
      baseUrl: 'https://dashscope-intl.aliyuncs.com',
      model: 'qwen-audio-3.1-realtime',
      voiceId: 'voice-clone-1',
      keyHint: '1234',
    })
    const keys = new Map<string, string>([[String(ALIYUN_CREDENTIAL_KEY), 'sk-stored']])
    const ctx = fakeContext(keys)

    expect(String(ALIYUN_CREDENTIAL_KEY)).toBe('avenlo-voice/aliyun')
    expect(String(LEGACY_ALIYUN_CREDENTIAL_KEY)).toBe('dsh-livevoice/aliyun')
    expect(await readStoredProviderConfig()).toEqual({
      baseUrl: 'https://dashscope-intl.aliyuncs.com',
      model: 'qwen-audio-3.1-realtime',
      voiceId: 'voice-clone-1',
      keyHint: '1234',
    })
    expect(await resolveAliyunConfigFor(ctx, {
      DASHSCOPE_API_KEY: 'sk-env',
      DASHSCOPE_BASE_URL: 'https://dashscope.aliyuncs.com',
      ALIYUN_REALTIME_MODEL: 'env-model',
    })).toMatchObject({
      baseUrl: 'https://dashscope-intl.aliyuncs.com',
      model: 'qwen-audio-3.1-realtime',
      voiceId: 'voice-clone-1',
      apiKey: 'sk-stored',
    })
    expect(await selectLiveProviderKindFor(ctx, {})).toBe('aliyun')
  })

  it('always selects Aliyun and ignores stored legacy Codex provider entries', async () => {
    const dir = join(home, 'avenlo-voice')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'config.json'), JSON.stringify({ provider: 'codex', voiceId: 'Tina' }), 'utf8')
    const keys = new Map<string, string>([[String(ALIYUN_CREDENTIAL_KEY), 'sk-stored']])
    expect(await selectLiveProviderKindFor(fakeContext(keys), { LIVE_PROVIDER: 'codex' })).toBe('aliyun')
    expect(await readStoredProviderConfig()).toEqual({ voiceId: 'Tina' })
  })

  it('defaults to Aliyun without a stored or environment key', async () => {
    const ctx = fakeContext(new Map())
    expect(await selectLiveProviderKindFor(ctx, {})).toBe('aliyun')
    expect(await resolveAliyunConfigFor(ctx, {})).toMatchObject({ apiKey: '' })
  })

  it('shares the named Model Studio key for official endpoints without exposing it to another endpoint', async () => {
    const resolve = vi.fn(async (ref: string) => ref === 'DASHSCOPE_API_KEY'
      ? { value: 'synthetic-named-key', source: 'file' }
      : undefined)
    const keys = new Map<string, string>()
    const ctx = fakeContext(keys, { resolve })
    const official = { baseUrl: 'https://example-workspace.cn-beijing.maas.aliyuncs.com' }
    expect((await resolveAliyunConfigFor(ctx, {}, official)).apiKey).toBe('synthetic-named-key')
    expect(await aliyunKeyConfigured(ctx, {})).toBe(true)
    expect(resolve).toHaveBeenCalledWith('DASHSCOPE_API_KEY')
    resolve.mockClear()
    expect((await resolveAliyunConfigFor(ctx, {}, { baseUrl: 'https://voice.example.com' })).apiKey).toBe('')
    expect(resolve).not.toHaveBeenCalled()
    keys.set(String(ALIYUN_CREDENTIAL_KEY), 'synthetic-voice-key')
    expect((await resolveAliyunConfigFor(ctx, {}, official)).apiKey).toBe('synthetic-voice-key')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('migrates legacy dsh-livevoice/aliyun key after readback verification and deletes old key', async () => {
    const keys = new Map<string, string>([[String(LEGACY_ALIYUN_CREDENTIAL_KEY), 'sk-legacy-secret']])
    const ctx = fakeContext(keys)
    const state = await resolveAliyunKeyState(ctx)

    expect(state).toEqual({ apiKey: 'sk-legacy-secret' })
    expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-legacy-secret')
    expect(keys.has(String(LEGACY_ALIYUN_CREDENTIAL_KEY))).toBe(false)
  })

  it('retains legacy key and emits secret-free warning if migration write or readback fails', async () => {
    const keysWriteFail = new Map<string, string>([[String(LEGACY_ALIYUN_CREDENTIAL_KEY), 'sk-secret-keep-1']])
    const writeFailState = await resolveAliyunKeyState(fakeContext(keysWriteFail, { failModify: true }))
    expect(writeFailState.apiKey).toBe('sk-secret-keep-1')
    expect(writeFailState.migrationWarning).toBeTruthy()
    expect(writeFailState.migrationWarning).not.toContain('sk-secret-keep-1')
    expect(keysWriteFail.get(String(LEGACY_ALIYUN_CREDENTIAL_KEY))).toBe('sk-secret-keep-1')

    const keysMismatch = new Map<string, string>([[String(LEGACY_ALIYUN_CREDENTIAL_KEY), 'sk-secret-keep-2']])
    const mismatchState = await resolveAliyunKeyState(fakeContext(keysMismatch, { corruptReadback: true }))
    expect(mismatchState.apiKey).toBe('sk-secret-keep-2')
    expect(mismatchState.migrationWarning).toBeTruthy()
    expect(mismatchState.migrationWarning).not.toContain('sk-secret-keep-2')
    expect(keysMismatch.get(String(LEGACY_ALIYUN_CREDENTIAL_KEY))).toBe('sk-secret-keep-2')

    const keysDeleteFail = new Map<string, string>([[String(LEGACY_ALIYUN_CREDENTIAL_KEY), 'sk-secret-keep-3']])
    const deleteFailState = await resolveAliyunKeyState(fakeContext(keysDeleteFail, { failDelete: true }))
    expect(deleteFailState.apiKey).toBe('sk-secret-keep-3')
    expect(deleteFailState.migrationWarning).toBeTruthy()
    expect(keysDeleteFail.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-secret-keep-3')
    expect(keysDeleteFail.get(String(LEGACY_ALIYUN_CREDENTIAL_KEY))).toBe('sk-secret-keep-3')
    expect(await readAliyunKey(fakeContext(new Map([[String(ALIYUN_CREDENTIAL_KEY), 'sk-new']])))).toBe('sk-new')
  })

  it('derives the workspace base URL over a stale shared base URL', async () => {
    await writeProviderConfig({
      workspaceId: 'ws-abc',
      region: 'beijing',
      baseUrl: 'https://dashscope.aliyuncs.com',
    })
    const config = await resolveAliyunConfigFor(fakeContext(new Map()), {})
    expect(config.baseUrl).toBe('https://ws-abc.cn-beijing.maas.aliyuncs.com')
    expect(config.workspaceId).toBe('ws-abc')
  })

  it('stores a custom voice id and its user-given name', async () => {
    await writeProviderConfig({
      voiceId: 'voice-clone-1',
      customVoiceId: 'voice-clone-1',
      voiceName: '小鱼',
    })
    expect(await readStoredProviderConfig()).toMatchObject({
      voiceId: 'voice-clone-1',
      customVoiceId: 'voice-clone-1',
      voiceName: '小鱼',
    })
  })

  it('stores an API key through the credential service under avenlo-voice/aliyun', async () => {
    const keys = new Map<string, string>()
    const ctx = fakeContext(keys)
    expect(await storeAliyunKey(ctx, 'sk-new')).toBe(true)
    expect(keys.get(String(ALIYUN_CREDENTIAL_KEY))).toBe('sk-new')
    expect(await selectLiveProviderKindFor(ctx, {})).toBe('aliyun')
  })
})
