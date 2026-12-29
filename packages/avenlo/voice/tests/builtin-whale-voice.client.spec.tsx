// @vitest-environment jsdom
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { arrayBufferToBase64 } from '../src/client/builtin-whale-voice.js'
import { LiveVoiceSettings, type LiveVoiceSettingsProps } from '../src/client/LiveSettings.js'
import { zh } from '../src/client/locales.js'
import { unusedVoiceGlobalStandardProps } from './test-global-props.client.ts'

const baseSettings = {
  provider: 'aliyun',
  baseUrl: 'https://dashscope.aliyuncs.com',
  voiceId: '',
  ttsVoiceId: '',
  customVoiceId: '',
  voiceName: '',
  customVoices: [] as Array<{ id: string; name: string; targetModel?: string; status?: string }>,
  workspaceId: 'ws-test',
  hasKey: false,
}

const translations: LiveVoiceSettingsProps['t'] = (key: string) => (key in zh ? zh[key as keyof typeof zh] : key)

const stubSettingsProps: LiveVoiceSettingsProps = {
  ...unusedVoiceGlobalStandardProps(),
  close: () => {},
  t: translations,
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

it('ships bigfish-whale-ref.mp3 (> 40 KB) and converts multi-chunk audio buffers to base64', async () => {
  const assetPath = resolve(import.meta.dirname, '../src/client/assets/bigfish-whale-ref.mp3')
  const info = await stat(assetPath)
  expect(info.size).toBeGreaterThan(40_000)

  const lengths = [0, 1, 2, 3, 4, 32_767, 32_768, 32_769, 1_920_000]
  const NodeBuffer = globalThis.Buffer
  for (const len of lengths) {
    const sample = new Uint8Array(len)
    for (let i = 0; i < len; i += 1) sample[i] = (i * 31 + 7) & 0xff
    const expected = NodeBuffer.from(sample).toString('base64')
    expect(arrayBufferToBase64(sample.buffer)).toBe(expected)

    // Verify pure-browser lookup-table fallback matches byte-for-byte when global Buffer is absent.
    vi.stubGlobal('Buffer', undefined)
    try {
      expect(arrayBufferToBase64(sample.buffer)).toBe(expected)
    } finally {
      vi.stubGlobal('Buffer', NodeBuffer)
    }
  }
})

it('hides unavailable Bailian TTS presets without key, keeps Whale Girl selectable, exposes speech rate & cache clear without preview/volume controls', async () => {
  const puts: Array<Record<string, unknown>> = []
  let cacheClearCalls = 0
  let currentSettings = { ...baseSettings, hasKey: false, speechRate: 1 }

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/cache/clear') && init?.method === 'POST') {
      cacheClearCalls += 1
      return new Response(JSON.stringify({ ok: true, removed: 3 }))
    }
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      currentSettings = { ...currentSettings, ...body }
      return new Response(JSON.stringify(currentSettings))
    }
    return new Response(JSON.stringify(currentSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyMissing'])
  expect(Array.from(document.querySelectorAll('[data-voice-card]'), card => card.getAttribute('data-voice-card')))
    .toEqual(['connection', 'tts', 'realtime'])
  expect(screen.queryByText(zh['settings.connection.unready'])).toBeNull()

  // Standalone whale player card, manual clone buttons, radio dots, preview buttons, and volume sliders are gone.
  expect(document.querySelector('[data-voice-card="builtin-whale"]')).toBeNull()
  expect(document.querySelector('audio[controls]')).toBeNull()
  expect(document.querySelector('[data-voice-dot]')).toBeNull()
  expect(document.querySelector('input[type="range"]')).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.whale.cloneBothButton'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.whale.drawerQuickClone'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.preview.stop'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.preview.unlockWithKey'] })).toBeNull()

  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!

  // Whale Girl is first and selected by default; a single section-level hint explains cloud unlock instead of repeating per card.
  expect(within(ttsCard).getByText(zh['settings.tts.unlockHint'])).toBeTruthy()
  const ttsRadios = within(ttsCard).getAllByRole<HTMLButtonElement>('radio')
  expect(ttsRadios[0]?.textContent).toContain(zh['settings.whale.voiceName'])
  expect(ttsRadios[0]?.textContent).toContain(zh['settings.voice.defaultTag'])
  expect(ttsRadios[0]?.textContent?.split(zh['settings.voice.defaultTag']).length).toBe(2)
  expect(ttsRadios[0]?.getAttribute('aria-checked')).toBe('true')
  expect(ttsRadios[0]?.disabled).toBe(false)
  expect(ttsRadios).toHaveLength(1)
  expect(within(ttsCard).queryByText('龙安欢 V3')).toBeNull()
  expect(puts).toHaveLength(0)

  expect(realtimeCard.tagName).toBe('DETAILS')
  expect(realtimeCard.hasAttribute('open')).toBe(false)
  fireEvent.click(within(realtimeCard).getByText(zh['settings.voice.cardTitle']))
  expect(realtimeCard.hasAttribute('open')).toBe(true)
  expect(within(realtimeCard).queryByRole('radio')).toBeNull()
  expect(within(realtimeCard).getByText(zh['settings.tts.separateHint'])).toBeTruthy()
  fireEvent.click(within(realtimeCard).getByRole('tab', { name: zh['settings.tts.omni'] }))
  await waitFor(() => { expect(puts).toContainEqual({ transportMode: 'omni' }) })
  const directCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  const omniRadios = within(directCard).getAllByRole('radio')
  expect(omniRadios[0]?.textContent).toContain(zh['settings.whale.voiceName'])
  expect(omniRadios[0]?.textContent).toContain(zh['settings.voice.defaultTag'])
  expect(omniRadios[0]?.textContent?.split(zh['settings.voice.defaultTag']).length).toBe(2)
  expect(omniRadios[0]?.textContent?.split(zh['settings.whale.voiceName']).length).toBe(2)
  expect(omniRadios[0]?.getAttribute('aria-checked')).toBe('true')
  expect(omniRadios[1]?.textContent).toContain('甜甜')
  expect(omniRadios[1]?.textContent).not.toContain(zh['settings.voice.defaultTag'])

  // Speech rate and cache clearing work without cloud credentials.

  fireEvent.click(within(ttsCard).getByRole('tab', { name: '1.15×' }))
  await waitFor(() => { expect(puts).toContainEqual({ speechRate: 1.15 }) })

  fireEvent.click(within(ttsCard).getByRole('button', { name: zh['settings.tts.clearCache'] }))
  await waitFor(() => { expect(cacheClearCalls).toBe(1) })
  await screen.findByText('已清理 3 条本地语音缓存。')

  fireEvent.click(omniRadios[1]!)
  await waitFor(() => { expect(puts).toContainEqual({ voiceId: 'Tina' }) })
  fireEvent.click(omniRadios[0]!)
  await waitFor(() => { expect(puts).toContainEqual({ voiceId: '' }) })
})

it('unlocks Bailian TTS presets once an API key is configured and persists switching away and back', async () => {
  const puts: Array<Record<string, unknown>> = []
  let currentSettings = { ...baseSettings, hasKey: true, speechRate: 1 }

  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      currentSettings = { ...currentSettings, ...body }
      return new Response(JSON.stringify(currentSettings))
    }
    return new Response(JSON.stringify(currentSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  expect(within(ttsCard).queryByText(zh['settings.tts.unlockHint'])).toBeNull()
  const ttsRadios = within(ttsCard).getAllByRole<HTMLButtonElement>('radio')
  expect(ttsRadios[1]?.disabled).toBe(false)
  expect(ttsRadios[1]?.textContent).not.toContain(zh['settings.tts.requiresBailianKey'])

  fireEvent.click(ttsRadios[1]!)
  await waitFor(() => { expect(puts).toContainEqual({ ttsVoiceId: 'longanhuan_v3' }) })
  fireEvent.click(ttsRadios[0]!)
  await waitFor(() => { expect(puts).toContainEqual({ ttsVoiceId: '' }) })
})
