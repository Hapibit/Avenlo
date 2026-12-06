import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readStoredProviderConfig } from '../src/settings.js'

it('preserves old settings and validates TTS selection from isolated config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-voice-test-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    await mkdir(join(dir, 'avenlo-voice'))
    const path = join(dir, 'avenlo-voice', 'config.json')
    await writeFile(path, JSON.stringify({ voiceId: 'Tina', customVoices: [{ id: 'x', name: 'X', targetModel: 'omni' }] }))
    let result = await readStoredProviderConfig()
    expect(result.voiceId).toBe('Tina')
    expect(result.transportMode ?? 'omni').toBe('omni')
    await writeFile(path, JSON.stringify({ voiceId: 'Tina', transportMode: 'asr-tts', ttsVoiceId: 'x', customVoices: [{ id: 'x', name: 'X', targetModel: 'omni' }] }))
    result = await readStoredProviderConfig()
    expect(result.ttsVoiceId).toBeUndefined()
    expect(result.voiceId).toBe('Tina')
    await writeFile(path, JSON.stringify({ transportMode: 'asr-tts', ttsVoiceId: 'ok', customVoices: [{ id: 'ok', name: 'X', targetModel: 'cosyvoice-v3-flash' }] }))
    result = await readStoredProviderConfig()
    expect(result.transportMode).toBe('asr-tts')
    expect(result.ttsVoiceId).toBe('ok')
    for (const systemVoice of ['longanhuan_v3', 'longanyang', 'longhuhu_v3', 'longanhuan']) {
      await writeFile(path, JSON.stringify({ transportMode: 'asr-tts', ttsVoiceId: systemVoice }))
      result = await readStoredProviderConfig()
      expect(result.ttsVoiceId).toBe(systemVoice)
    }
    await writeFile(path, JSON.stringify({ transportMode: 'asr-tts', ttsVoiceId: 'longanlingxin_v3.1' }))
    result = await readStoredProviderConfig()
    expect(result.ttsVoiceId).toBeUndefined()
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    await rm(dir, { recursive: true, force: true })
  }
})
