import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearProviderConfigCache, readStoredProviderConfig, writeProviderConfig } from '../src/settings.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>()
  return {
    ...original,
    readFile: vi.fn(original.readFile),
  }
})

let home = ''
let previousHome: string | undefined

beforeEach(async () => {
  clearProviderConfigCache()
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-settings-cache-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(async () => {
  clearProviderConfigCache()
  vi.restoreAllMocks()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (!resolve(home).startsWith(resolve(tmpdir()) + sep + 'avenlo-voice-settings-cache-')) {
    throw new Error('unexpected cleanup path')
  }
  await rm(home, { recursive: true, force: true })
})

describe('voice provider settings (mtimeMs, size) cache', () => {
  it('reuses cached config without redundant readFile calls and isolates caller mutations', async () => {
    const dir = join(home, 'avenlo-voice')
    const file = join(dir, 'config.json')
    await mkdir(dir, { recursive: true })
    await writeFile(file, JSON.stringify({ voiceId: 'Tina', transportMode: 'omni', speechRate: 1.15 }), 'utf8')

    const readSpy = vi.mocked(fsPromises.readFile)
    readSpy.mockClear()

    const first = await readStoredProviderConfig()
    expect(first).toEqual({ voiceId: 'Tina', transportMode: 'omni', speechRate: 1.15 })
    expect(readSpy).toHaveBeenCalledTimes(1)

    first.voiceId = 'mutated-by-caller'
    const second = await readStoredProviderConfig()
    const third = await readStoredProviderConfig()
    expect(second).toEqual({ voiceId: 'Tina', transportMode: 'omni', speechRate: 1.15 })
    expect(third).toEqual({ voiceId: 'Tina', transportMode: 'omni', speechRate: 1.15 })
    expect(readSpy).toHaveBeenCalledTimes(1)
  })

  it('refreshes cache on writeProviderConfig and invalidates on external disk edits', async () => {
    const readSpy = vi.mocked(fsPromises.readFile)
    readSpy.mockClear()

    await writeProviderConfig({
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen-audio-turbo',
      voiceId: 'Momo',
      speechRate: 1.25,
    })

    const cachedAfterWrite = await readStoredProviderConfig()
    expect(cachedAfterWrite).toMatchObject({ voiceId: 'Momo', speechRate: 1.25 })
    expect(readSpy).not.toHaveBeenCalled()

    const file = join(home, 'avenlo-voice', 'config.json')
    await writeFile(
      file,
      JSON.stringify({
        baseUrl: 'https://dashscope.aliyuncs.com',
        model: 'qwen-audio-turbo',
        voiceId: 'UpdatedExternalVoiceName',
        speechRate: 0.9,
      }),
      'utf8',
    )

    const reloaded = await readStoredProviderConfig()
    expect(reloaded).toMatchObject({ voiceId: 'UpdatedExternalVoiceName', speechRate: 0.9 })
    expect(readSpy).toHaveBeenCalledTimes(1)

    await readStoredProviderConfig()
    expect(readSpy).toHaveBeenCalledTimes(1)
  })
})
