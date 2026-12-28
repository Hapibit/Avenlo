// @vitest-environment jsdom
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LiveVoiceSettings, type LiveVoiceSettingsProps } from '../src/client/LiveSettings.js'
import { formatFriendlyLiveError } from '../src/client/live-error.js'
import { errorText } from '../src/client/LiveSettingsConnectionSection.js'
import { en, zh } from '../src/client/locales.js'
import { unusedVoiceGlobalStandardProps } from './test-global-props.client.ts'

let previousHome: string | undefined
const settings = { provider: 'aliyun', baseUrl: 'https://dashscope.aliyuncs.com', voiceId: '', customVoiceId: '', voiceName: '', customVoices: [], workspaceId: '', hasKey: true }
const omniSettings = { ...settings, transportMode: 'omni' }
const translations: LiveVoiceSettingsProps['t'] = (key: string) => (key in zh ? zh[key as keyof typeof zh] : key)
const stubSettingsProps: LiveVoiceSettingsProps = {
  ...unusedVoiceGlobalStandardProps(),
  close: () => {},
  t: translations,
}
beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'avenlo-voice-react-test-'))
})
afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

it('shows failed Omni renames and removes a cloned voice only after confirmation', async () => {
  const voice = { id: 'unexpected', name: 'Unexpected fixture', targetModel: 'qwen3.8-omni' }
  const saved = { ...omniSettings, voiceId: voice.id, customVoiceId: voice.id, customVoices: [voice] }
  const writes: unknown[] = []
  const fakeFetch = vi.fn(async (_input: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') return new Response(JSON.stringify(saved))
    writes.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'))
    if (writes.length === 1) return new Response(JSON.stringify({ error: 'Name write failed' }), { status: 503 })
    return new Response(JSON.stringify(omniSettings))
  })
  vi.stubGlobal('fetch', fakeFetch)
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  // Custom voice card hides inline <Input> until the user clicks Rename.
  const renameBtn = await screen.findByRole('button', { name: zh['settings.voice.renameAction'] })
  expect(screen.queryByRole('textbox', { name: zh['settings.voice.renameVoice'] })).toBeNull()
  fireEvent.click(renameBtn)
  const rename = screen.getByRole('textbox', { name: zh['settings.voice.renameVoice'] })
  fireEvent.change(rename, { target: { value: 'Renamed' } })
  fireEvent.blur(rename)
  expect(await screen.findByText('语音设置请求失败（503）。')).toBeTruthy()
  expect(screen.queryByText('Name write failed')).toBeNull()

  const remove = screen.getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  fireEvent.click(remove)
  const dialog = await screen.findByRole('dialog')
  expect(writes).toHaveLength(1)
  const confirmDeleteBtn = within(dialog).getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  expect(confirmDeleteBtn.hasAttribute('data-danger-confirm')).toBe(true)
  fireEvent.click(confirmDeleteBtn)
  await waitFor(() => { expect(screen.queryByRole('button', { name: zh['settings.voice.renameAction'] })).toBeNull() })
  expect(writes[1]).toEqual({ customVoices: [] })
})

it('keeps API key on first screen and folds workspace, region, and service address under Advanced connection options', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...settings, hasKey: false }))))
  const { container } = render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByLabelText(zh['settings.provider.apiKey'])
  expect(container.querySelectorAll('details')).toHaveLength(0)
  expect(container.querySelectorAll('a[href]')).toHaveLength(0)
  // First screen hides raw ws-xxxxxxxx placeholder and dashscope URL behind collapsed toggle.
  expect(screen.queryByLabelText(zh['settings.connection.workspace'])).toBeNull()
  expect(screen.queryByLabelText(zh['settings.tts.apiUrl'])).toBeNull()
  expect(document.getElementById('live-connection-region')).toBeNull()
  expect(container.textContent).not.toContain('dashscope')
  expect(container.textContent).not.toContain('ws-xxxxxxxx')

  const advancedBtn = screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] })
  expect(advancedBtn.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(advancedBtn)
  expect(advancedBtn.getAttribute('aria-expanded')).toBe('true')

  const url = screen.getByLabelText<HTMLInputElement>(zh['settings.tts.apiUrl'])
  expect(screen.getByLabelText(zh['settings.connection.workspace']).closest('details')).toBeNull()
  expect(screen.getByLabelText(zh['settings.provider.apiKey']).closest('details')).toBeNull()
  expect(document.getElementById('live-connection-region')).toBeTruthy()
  fireEvent.change(url, { target: { value: 'https://dashscope-intl.aliyuncs.com' } })
  expect(url.value).toBe('https://dashscope-intl.aliyuncs.com')
})

it('distinguishes a mode change from saving a workspace and retains unconfirmed edits', async () => {
  const current = { ...settings, workspaceId: 'ws-original', transportMode: 'asr-tts' }
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const patch = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Partial<typeof current>
      writes.push(patch)
      if (patch.transportMode) current.transportMode = patch.transportMode
      if (patch.workspaceId === 'ws-confirmed') current.workspaceId = patch.workspaceId
    }
    return new Response(JSON.stringify(current))
  }))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  fireEvent.click(await screen.findByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  const input = screen.getByLabelText<HTMLInputElement>(zh['settings.connection.workspace'])
  const save = () => fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
  fireEvent.change(input, { target: { value: 'ws-confirmed' } })
  fireEvent.click(screen.getByRole('tab', { name: zh['settings.tts.omni'] }))
  expect(await screen.findByText(zh['settings.connection.modeSaved'])).toBeTruthy()
  expect(writes).toEqual([{ transportMode: 'omni' }])
  expect(screen.getByText(zh['settings.connection.workspacePending'])).toBeTruthy()
  save()
  expect(await screen.findByText(zh['settings.connection.saved'])).toBeTruthy()
  expect(writes[1]).toMatchObject({ workspaceId: 'ws-confirmed' })
  fireEvent.change(input, { target: { value: 'ws-unconfirmed' } })
  expect(screen.queryByText(zh['settings.connection.saved'])).toBeNull()
  save()
  expect(await screen.findByText(zh['settings.connection.workspaceMismatch'])).toBeTruthy()
  expect(input.value).toBe('ws-unconfirmed')
  fireEvent.change(input, { target: { value: '' } })
  save()
  expect(await screen.findByText(zh['settings.connection.workspaceInherited'])).toBeTruthy()
  expect(input.value).toBe('ws-confirmed')
})

it('shows the active connection prerequisite in the settings header', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    ...settings, hasKey: true, transportMode: 'omni', ready: false, errorCode: 'WORKSPACE_ID_REQUIRED',
  }))))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const prerequisite = await screen.findByText(zh['connection.error.WORKSPACE_ID_REQUIRED'])
  expect(prerequisite.closest('header')).toBeTruthy()
  expect(zh['connection.error.WORKSPACE_ID_REQUIRED']).not.toMatch(/qwen3\.8-omni-flash|Omni|独立流式识别/u)
  expect(en['connection.error.WORKSPACE_ID_REQUIRED']).not.toMatch(/qwen3\.8-omni-flash|Omni|Streaming ASR/u)
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  expect(screen.getByText(zh['settings.connection.workspaceHint'])).toBeTruthy()
  expect(zh['settings.connection.workspaceHint']).toBe('控屏与实时语音必填')
  expect(en['settings.connection.workspaceHint']).toBe('Required for desktop control and realtime voice')
  expect(zh['settings.provider.keyConfigured']).toBe('API Key 已配置')
  expect(en['settings.provider.keyConfigured']).toBe('API key configured')
  expect(zh['settings.connection.saved']).toBe('已保存')
  expect(en['settings.connection.saved']).toBe('Saved')
  expect(screen.queryByText(zh['connection.error.API_KEY_REQUIRED'])).toBeNull()
})

it('avoids repeating a configured status badge in the page header and keeps the connection card flat when configured', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    ...settings, hasKey: true, ready: true, workspaceId: 'ws-ready',
  }))))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const connectionCard = document.querySelector<HTMLElement>('[data-voice-card="connection"]')!
  const cardBadge = await within(connectionCard).findByText(zh['settings.provider.keyConfigured'])
  expect(cardBadge.textContent).toBe('API Key 已配置')
  expect(connectionCard.querySelector('details')).toBeNull()
  expect(connectionCard.querySelector('a[href]')).toBeNull()
  expect(within(connectionCard).queryByLabelText(zh['settings.connection.workspace'])).toBeNull()
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  expect(within(connectionCard).getByLabelText(zh['settings.connection.workspace'])).toBeTruthy()
  expect(screen.queryByText(zh['settings.connection.ready'])).toBeNull()
})

it('shows the Classic narration fallback in a saved Singapore setup without V3 voices or card previews', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    ...settings, baseUrl: 'https://dashscope-intl.aliyuncs.com', region: 'singapore', ttsVoiceId: 'longanhuan_v3',
  }))))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])
  expect(Array.from(document.querySelectorAll('[data-voice-card]'), card => card.getAttribute('data-voice-card')))
    .toEqual(['connection', 'tts', 'realtime'])
  const narration = within(screen.getByRole('radiogroup', { name: zh['settings.tts.voice'] }))
  const classic = narration.getByRole('radio', { name: /龙安欢（经典）/u })
  expect(classic.getAttribute('aria-checked')).toBe('true')
  expect(narration.queryByRole('radio', { name: /龙安欢 V3/u })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
  expect(document.querySelector('[data-voice-dot]')).toBeNull()
})

it('uses reusable labels for cloning and narration voice design', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(omniSettings))))
  const { container } = render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])
  expect(screen.getByRole('button', { name: zh['settings.tts.studioSummary'] })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh['settings.voice.cloneSummary'] }))
  expect(screen.getAllByText('复刻声音').length).toBeGreaterThan(0)
  expect(container.textContent).not.toContain('复刻我的声音')
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
  expect(realtimeCard?.textContent).toContain(zh['settings.whale.voiceName'])
  expect(ttsCard?.textContent).toContain(zh['settings.whale.voiceName'])
  expect(document.querySelector('[data-voice-card="builtin-whale"]')).toBeNull()
})

it('lets users refresh an unverified narration voice from its card and select it after approval', async () => {
  const voice = { id: 'cosyvoice-v3-flash-custom', name: '自定义清音', targetModel: 'cosyvoice-v3-flash' }
  const configured = { ...settings, ttsVoiceId: '', customVoices: [voice] }
  let refreshes = 0
  let selectedVoice: string | undefined
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/voices') && init?.method === 'POST') {
      refreshes += 1
      if (refreshes === 1) return new Response('{}', { status: 502 })
      return new Response(JSON.stringify({ status: 'OK' }))
    }
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { ttsVoiceId?: string }
      selectedVoice = body.ttsVoiceId
      return new Response(JSON.stringify({ ...configured, ttsVoiceId: selectedVoice }))
    }
    return new Response(JSON.stringify(configured))
  })
  vi.stubGlobal('fetch', fetchMock)
  const view = render(<LiveVoiceSettings {...stubSettingsProps} />)
  const section = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  const choice = await within(section).findByRole('radio', { name: /自定义清音/ })
  expect(choice).toHaveProperty('disabled', true)

  fireEvent.click(within(section).getByRole('button', { name: '刷新状态' }))
  expect((await within(section).findByRole('alert')).textContent).toBe(zh['settings.tts.statusRefreshFailed'])
  expect(choice).toHaveProperty('disabled', true)

  fireEvent.click(within(section).getByRole('button', { name: '刷新状态' }))
  await waitFor(() => { expect(choice).toHaveProperty('disabled', false) })

  view.unmount()
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const reopened = await screen.findByRole('radio', { name: /自定义清音/ })
  expect(reopened).toHaveProperty('disabled', false)
  expect(reopened.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(reopened)
  await waitFor(() => { expect(reopened.getAttribute('aria-checked')).toBe('true') })
  expect(selectedVoice).toBe(voice.id)
})

it('edits address and key, never displays a returned key, and preserves a blank key', async () => {
  const puts: Record<string, unknown>[] = []
  const fakeFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const rawBody = typeof init.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as Record<string, unknown>
      puts.push(body)
      return new Response(JSON.stringify({ ...settings, baseUrl: body.baseUrl ?? settings.baseUrl, apiKey: 'SHOULD_NOT_DISPLAY' }))
    }
    return new Response(JSON.stringify(settings))
  })
  vi.stubGlobal('fetch', fakeFetch)
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const key = await screen.findByLabelText<HTMLInputElement>('API Key')
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  const address = screen.getByLabelText<HTMLInputElement>(zh['settings.tts.apiUrl'])
  expect(key.type).toBe('password')
  expect(key.value).toBe('')
  fireEvent.change(address, { target: { value: 'https://test-work.cn-beijing.maas.aliyuncs.com' } })
  fireEvent.change(key, { target: { value: 'fake-secret' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
  await waitFor(() => { expect(puts).toHaveLength(1) })
  expect(puts[0]).toMatchObject({ baseUrl: 'https://test-work.cn-beijing.maas.aliyuncs.com', apiKey: 'fake-secret' })
  await waitFor(() => { expect(key.value).toBe('') })
  expect(document.body.textContent).not.toContain('fake-secret')
  expect(document.body.textContent).not.toContain('SHOULD_NOT_DISPLAY')
  const saveBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh['settings.connection.save'] })
  expect(saveBtn.disabled).toBe(true)
  fireEvent.change(address, { target: { value: 'https://test-work-2.cn-beijing.maas.aliyuncs.com' } })
  expect(saveBtn.disabled).toBe(false)
  fireEvent.click(saveBtn)
  await waitFor(() => { expect(puts).toHaveLength(2) })
  expect(puts[1]).not.toHaveProperty('apiKey')
})

it('clears the key and explains a partial save', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === 'PUT'
    ? new Response(JSON.stringify({ error: 'failed to write provider settings', keyUpdated: true, settingsSaved: false }), { status: 500 })
    : new Response(JSON.stringify(settings))))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const key = await screen.findByLabelText<HTMLInputElement>('API Key')
  await screen.findByText(zh['settings.provider.keyConfigured'])
  fireEvent.change(key, { target: { value: 'fake-secret' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
  expect(await screen.findByText(zh['settings.tts.keyPartial'])).toBeTruthy()
  expect(key.value).toBe('')
  expect(document.body.textContent).not.toContain('fake-secret')
})

it('uses DSH Menu without raw select elements, saves CosyVoice TTS voice, and validates Bailian voice design rules', async () => {
  const puts: Record<string, unknown>[] = []
  const voicePosts: { url: string; body: Record<string, unknown> }[] = []
  let currentSettings: Record<string, unknown> = { ...omniSettings }

  const fakeFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : ''
    if (url.endsWith('/voices') && init?.method === 'POST') {
      const rawBody = typeof init.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as Record<string, unknown>
      voicePosts.push({ url, body })
      const voiceLabel = typeof body.name === 'string' && body.name.length > 0 ? body.name : '大肥鱼元气音'
      currentSettings = {
        ...currentSettings,
        customVoices: [{ id: 'cosyvoice-v3-flash-fish01-abc', name: voiceLabel, targetModel: 'cosyvoice-v3-flash' }],
      }
      return new Response(JSON.stringify({
        voiceId: 'cosyvoice-v3-flash-fish01-abc',
        targetModel: 'cosyvoice-v3-flash',
        previewAudio: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=',
      }))
    }
    if (init?.method === 'PUT') {
      const rawBody = typeof init.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as Record<string, unknown>
      puts.push(body)
      currentSettings = { ...currentSettings, ...body }
      return new Response(JSON.stringify(currentSettings))
    }
    return new Response(JSON.stringify(currentSettings))
  })
  vi.stubGlobal('fetch', fakeFetch)

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByLabelText('API Key')

  expect(document.querySelectorAll('select')).toHaveLength(0)

  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
  expect(realtimeCard).not.toBeNull()
  expect(ttsCard).not.toBeNull()
  expect(realtimeCard).not.toBe(ttsCard)
  if (!realtimeCard || !ttsCard) throw new Error('missing separated voice cards')

  // Curated concise voice lists: built-in Whale Girl default + 6 in realtime card, + 4 in TTS card
  expect(within(realtimeCard).getAllByRole('radio')).toHaveLength(7)
  expect(within(ttsCard).getAllByRole('radio')).toHaveLength(5)

  const anyangRadio = within(ttsCard).getByRole('radio', { name: /龙安洋/u })
  fireEvent.click(anyangRadio)
  await waitFor(() => { expect(puts).toHaveLength(1) })
  expect(puts[0]).toMatchObject({ ttsVoiceId: 'longanyang' })

  fireEvent.click(within(ttsCard).getByText(zh['settings.tts.studioSummary']))
  expect(document.querySelectorAll('select')).toHaveLength(0)

  const nameInput = within(ttsCard).getByLabelText<HTMLInputElement>('声音名称')
  const prefixInput = within(ttsCard).getByLabelText<HTMLInputElement>('英文前缀（选填）')
  const previewInput = within(ttsCard).getByLabelText<HTMLInputElement>('试听句子')
  const promptInput = within(ttsCard).getByLabelText<HTMLTextAreaElement>('声音描述')
  const createButton = within(ttsCard).getByRole<HTMLButtonElement>('button', { name: '生成音色' })

  expect(previewInput.value.trim().length).toBeGreaterThanOrEqual(15)
  expect(createButton.disabled).toBe(true)

  fireEvent.change(nameInput, { target: { value: '大肥鱼元气音' } })
  fireEvent.change(promptInput, { target: { value: '青年女性，音色清亮灵动，语速轻快自然，温柔俏皮。' } })
  expect(createButton.disabled).toBe(false)

  fireEvent.change(previewInput, { target: { value: '太短的试听句' } })
  expect(createButton.disabled).toBe(true)
  expect(screen.getByText('试听句子需为 15–200 字。')).toBeTruthy()

  fireEvent.change(previewInput, { target: { value: '你好，我是大肥鱼！今天想一起探索点什么有趣的新东西呀？' } })
  expect(createButton.disabled).toBe(false)

  fireEvent.change(prefixInput, { target: { value: '鱼_bad!' } })
  expect(createButton.disabled).toBe(true)
  expect(screen.getByText('前缀仅支持英文字母与数字，最多 10 位。')).toBeTruthy()

  fireEvent.change(prefixInput, { target: { value: 'fish01' } })
  expect(createButton.disabled).toBe(false)

  fireEvent.click(createButton)
  await waitFor(() => { expect(voicePosts).toHaveLength(1) })
  expect(voicePosts[0]?.url).toBe('plugins/avenlo-voice/voices')
  expect(voicePosts[0]?.body).toEqual({
    ttsKind: 'design',
    prompt: '青年女性，音色清亮灵动，语速轻快自然，温柔俏皮。',
    previewText: '你好，我是大肥鱼！今天想一起探索点什么有趣的新东西呀？',
    prefix: 'fish01',
    name: '大肥鱼元气音',
    consent: true,
  })
  await waitFor(() => { expect(ttsCard.querySelector('audio[controls]')).not.toBeNull() })
  expect(within(ttsCard).queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
})

it('shows TTS save feedback outside the collapsed drawer and renames/deletes custom TTS voices cleanly', async () => {
  const puts: Record<string, unknown>[] = []

  let currentSettings: Record<string, unknown> = {
    ...settings,
    ttsVoiceId: 'cosyvoice-v3-flash-fish01-abc',
    customVoices: [
      { id: 'cosyvoice-v3-flash-fish01-abc', name: '元气小鱼', targetModel: 'cosyvoice-v3-flash', status: 'OK' },
    ],
  }

  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      currentSettings = { ...currentSettings, ...body }
      return new Response(JSON.stringify(currentSettings))
    }
    return new Response(JSON.stringify(currentSettings))
  }))

  const rendered = render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByLabelText('API Key')

  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  expect(ttsCard.querySelector('details')).toBeNull()
  const studioToggle = within(ttsCard).getByRole('button', { name: zh['settings.tts.studioSummary'] })
  expect(studioToggle.getAttribute('aria-expanded')).toBe('false')

  // Selecting a preset TTS voice shows feedback directly in the card without opening custom voice studio
  fireEvent.click(within(ttsCard).getByRole('radio', { name: /龙安洋/u }))
  const outsideNotice = await within(ttsCard).findByText(zh['settings.tts.savedImmediate'])
  expect(outsideNotice).toBeTruthy()
  expect(studioToggle.getAttribute('aria-expanded')).toBe('false')
  expect(within(ttsCard).getByRole('radio', { name: /龙安洋/u }).getAttribute('aria-checked')).toBe('true')
  expect(within(ttsCard).queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
  expect(within(realtimeCard).queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()

  // Custom TTS rename and delete (reverts active ttsVoiceId to default '')
  fireEvent.click(within(ttsCard).getByRole('radio', { name: /元气小鱼/u }))
  await waitFor(() => { expect(currentSettings.ttsVoiceId).toBe('cosyvoice-v3-flash-fish01-abc') })

  expect(within(ttsCard).queryByLabelText(zh['settings.voice.renameVoice'])).toBeNull()
  fireEvent.click(within(ttsCard).getByRole('button', { name: zh['settings.voice.renameAction'] }))
  const renameInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.voice.renameVoice'])
  fireEvent.change(renameInput, { target: { value: '新小鱼' } })
  fireEvent.blur(renameInput)
  await waitFor(() => {
    expect(puts).toContainEqual({ customVoices: [expect.objectContaining({ name: '新小鱼' })] })
  })

  const deleteBtn = within(ttsCard).getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  fireEvent.click(deleteBtn)
  const ttsDeleteDialog = screen.getByRole('dialog')
  fireEvent.click(within(ttsDeleteDialog).getByRole('button', { name: zh['settings.voice.deleteVoice'] }))
  await waitFor(() => {
    expect(puts.some(item => item.ttsVoiceId === '' && Array.isArray(item.customVoices) && item.customVoices.length === 0)).toBe(true)
  })
  expect(within(ttsCard).getAllByRole('radio')).toHaveLength(5)

  rendered.unmount()
})

it('omits radio dots and card preview buttons while enforcing CJK/a11y CSS baselines', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(omniSettings))))

  const tsxSource = await readFile(resolve(import.meta.dirname, '../src/client/LiveSettings.tsx'), 'utf8')
  expect(tsxSource).toContain("import css from './LiveSettings.module.css'")

  const cssSource = await readFile(resolve(import.meta.dirname, '../src/client/LiveSettings.module.css'), 'utf8')
  expect(cssSource).not.toMatch(/font-style:\s*italic/iu)
  expect(cssSource).not.toMatch(/#[0-9a-f]{3,8}\b/iu)
  expect(cssSource).not.toMatch(/light-dark\(\s*color-mix\(/iu)
  const voiceCardBlock = cssSource.match(/\.voiceCard\s*\{([^}]*)\}/u)?.[1]
  expect(voiceCardBlock).toMatch(/border:\s*0\.5px\s+solid\s+transparent;/u)
  expect(voiceCardBlock).toMatch(/background:\s*var\(--dsw-alias-bg-module-platform\);/u)
  for (const [, rawPx] of cssSource.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/gu)) {
    expect(Number(rawPx)).toBeGreaterThanOrEqual(12)
  }
  const voiceIconBlock = cssSource.match(/\.voiceIconBtn\s*\{([^}]*)\}/u)?.[1]
  expect(voiceIconBlock).toMatch(/width:\s*28px;[^}]*min-width:\s*28px;[^}]*height:\s*28px;[^}]*min-height:\s*28px;/u)
  expect(voiceIconBlock).toMatch(/font-variant-numeric:\s*tabular-nums;/u)
  expect(cssSource).toMatch(/transform\s+100ms\s+ease-out/u)
  expect(cssSource).toMatch(/transform:\s*scale\(0\.97\)/u)
  expect(cssSource).toContain('@media (hover: hover) and (pointer: fine)')
  expect(cssSource).not.toMatch(/@media\s*\(\s*hover:\s*hover\s*\)\s*\{/u)
  expect(cssSource).toContain('@media (prefers-reduced-motion: reduce)')
  const disabledSubmitBlock = cssSource.match(/\.submitBtn:disabled:not\(\[data-saving='true'\]\)\s*\{([^}]*)\}/u)?.[1]
  expect(disabledSubmitBlock).toMatch(/background:\s*var\(--dsw-alias-settings-well-fill\);/u)
  expect(disabledSubmitBlock).toMatch(/color:\s*var\(--dsw-alias-label-dimmed\);/u)
  expect(disabledSubmitBlock).toMatch(/box-shadow:\s*inset 0 0 0 0\.5px var\(--dsw-alias-border-l2\);/u)
  expect(disabledSubmitBlock).toMatch(/cursor:\s*not-allowed;/u)

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByLabelText('API Key')

  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  expect(within(realtimeCard).getAllByRole('radio')).toHaveLength(7)
  expect(within(ttsCard).getAllByRole('radio')).toHaveLength(5)

  // Radio dots and card preview buttons are removed; selection highlights the full card directly.
  for (const radio of [...within(realtimeCard).getAllByRole('radio'), ...within(ttsCard).getAllByRole('radio')]) {
    expect(radio.querySelector('[data-voice-dot]')).toBeNull()
  }
  expect(within(ttsCard).queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
  expect(within(realtimeCard).queryByRole('button', { name: zh['settings.preview.play'] })).toBeNull()
  expect(screen.queryByRole('button', { name: zh['settings.preview.unlockWithKey'] })).toBeNull()
})

it('serializes custom voice writes so blur rename never swallows delete, drops stale selection responses, and denoises settings layout', async () => {
  const voice = { id: 'cosyvoice-v3-flash-q1', name: '初始音色', targetModel: 'cosyvoice-v3-flash', status: 'OK' }
  const initial = { ...omniSettings, customVoices: [voice] }
  let releasePut1!: (res: Response) => void
  let releaseSelect1!: (res: Response) => void
  const putBodies: Array<Record<string, unknown>> = []
  let selectPutCount = 0

  vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Promise.resolve(new Response(JSON.stringify(initial)))
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
    putBodies.push(body)
    if (Array.isArray(body.customVoices) && putBodies.length === 1) {
      return new Promise<Response>((resolve) => { releasePut1 = resolve })
    }
    if (typeof body.voiceId === 'string') {
      selectPutCount += 1
      if (selectPutCount === 1) {
        return new Promise<Response>((resolve) => { releaseSelect1 = resolve })
      }
      return Promise.resolve(new Response(JSON.stringify({ ...initial, voiceId: body.voiceId })))
    }
    return Promise.resolve(new Response(JSON.stringify({ ...initial, ...body })))
  }))

  const view = render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  // Removed denoised chrome: orb preview banner, step list, page blurb; transport hint reflects the configured direct call mode.
  expect(screen.queryByText(zh['settings.orbPreview.label'])).toBeNull()
  expect(screen.queryByText(zh['settings.connection.step1'])).toBeNull()
  expect(screen.queryByText(zh['settings.page.blurb'])).toBeNull()
  expect(screen.getByText(zh['settings.tts.omniHint'])).toBeTruthy()
  expect(screen.queryByText(zh['settings.tts.separateHint'])).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh['settings.voice.cloneSummary'] }))
  expect(screen.getAllByText(zh['settings.voice.reqSummary']).length).toBeGreaterThan(0)
  fireEvent.click(screen.getByRole('button', { name: zh['settings.voice.cloneSummary'] }))

  // Blur rename immediately followed by clicking delete must serialize both PUTs without swallowing delete.
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
  if (!ttsCard) throw new Error('missing ttsCard')
  fireEvent.click(within(ttsCard).getByRole('button', { name: zh['settings.voice.renameAction'] }))
  const rename = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.voice.renameVoice'])
  const delBtn = within(ttsCard).getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  fireEvent.change(rename, { target: { value: '改名后' } })
  fireEvent.blur(rename)
  fireEvent.click(delBtn)
  const confirmDialog = screen.getByRole('dialog')
  fireEvent.click(within(confirmDialog).getByRole('button', { name: zh['settings.voice.deleteVoice'] }))

  await waitFor(() => { expect(putBodies).toHaveLength(1) })
  expect(putBodies[0]).toEqual({ customVoices: [expect.objectContaining({ id: voice.id, name: '改名后' })] })
  releasePut1(new Response(JSON.stringify({
    ...initial,
    customVoices: [{ ...voice, name: '改名后' }],
  })))
  await waitFor(() => { expect(putBodies).toHaveLength(2) })
  expect(putBodies[1]).toEqual({ customVoices: [] })
  await waitFor(() => { expect(within(ttsCard).queryByRole('button', { name: zh['settings.voice.renameAction'] })).toBeNull() })

  // Stale selection response must be ignored when a newer voice selection completes first.
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')
  if (!realtimeCard) throw new Error('missing realtimeCard')
  const momo = within(realtimeCard).getByRole('radio', { name: /茉兔/u })
  const qiao = within(realtimeCard).getByRole('radio', { name: /小乔妹/u })
  fireEvent.click(momo)
  fireEvent.click(qiao)
  await waitFor(() => { expect(qiao.getAttribute('aria-checked')).toBe('true') })
  releaseSelect1(new Response(JSON.stringify({ error: 'late failure' }), { status: 500 }))
  await act(async () => { await Promise.resolve() })
  expect(qiao.getAttribute('aria-checked')).toBe('true')
  expect(momo.getAttribute('aria-checked')).toBe('false')
  view.unmount()
})

it('aborts in-flight fetch and pauses designAudioRef on unmount', async () => {
  let capturedSignal: AbortSignal | undefined
  const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.endsWith('/voices') && init?.method === 'POST') {
      return Promise.resolve(new Response(JSON.stringify({
        voiceId: 'cosyvoice-v3-flash-design-1',
        previewAudio: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=',
      })))
    }
    if (init?.method === 'PUT') {
      capturedSignal = init.signal ?? undefined
      return new Promise<Response>(() => {})
    }
    return Promise.resolve(new Response(JSON.stringify(settings)))
  }))

  const view = render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
  if (!ttsCard) throw new Error('missing ttsCard')
  fireEvent.click(within(ttsCard).getByText(zh['settings.tts.studioSummary']))
  fireEvent.change(within(ttsCard).getByLabelText('声音描述'), { target: { value: '温柔清亮女声' } })
  fireEvent.click(within(ttsCard).getByRole('button', { name: '生成音色' }))
  await waitFor(() => { expect(ttsCard.querySelector('audio[controls]')).not.toBeNull() })

  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  fireEvent.change(screen.getByLabelText(zh['settings.connection.workspace']), { target: { value: 'ws-abort' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
  await waitFor(() => { expect(capturedSignal).toBeDefined() })
  expect(capturedSignal?.aborted).toBe(false)
  pauseSpy.mockClear()

  view.unmount()
  expect(capturedSignal?.aborted).toBe(true)
  expect(pauseSpy).toHaveBeenCalled()
})

it('guards Omni/TTS voice cloning synchronously before async audio decode and completes custom voice deletion', async () => {
  const voicePosts: Record<string, unknown>[] = []
  const decodeReleases: Array<(buf: { duration: number; numberOfChannels: number }) => void> = []
  let releaseDeletePut!: (res: Response) => void
  let deleteRequested = false

  class SlowDecodeAudioContext {
    decodeAudioData = vi.fn(() => new Promise<{ duration: number; numberOfChannels: number }>((resolve) => {
      decodeReleases.push(resolve)
    }))
    close = vi.fn(async () => {})
  }
  vi.stubGlobal('AudioContext', SlowDecodeAudioContext)

  const initialWithCustom = {
    ...omniSettings,
    customVoices: [
      { id: 'cosyvoice-v3-flash-del-1', name: '待删音色', targetModel: 'cosyvoice-v3-flash', status: 'OK' },
    ],
  }
  vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.endsWith('/voices') && init?.method === 'POST') {
      voicePosts.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>)
      return Promise.resolve(new Response(JSON.stringify({ voiceId: 'cloned-1', targetModel: 'qwen3.8-omni' })))
    }
    if (init?.method === 'PUT') {
      deleteRequested = true
      return new Promise<Response>((resolve) => { releaseDeletePut = resolve })
    }
    return Promise.resolve(new Response(JSON.stringify(deleteRequested ? settings : initialWithCustom)))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  // 1. Synchronous ref + uploading guard prevents duplicate Omni clone submission while decodeAudioData is pending.
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  fireEvent.click(within(realtimeCard).getByText(zh['settings.voice.cloneSummary']))
  const file = new File([new Uint8Array([1, 2, 3, 4])], 'sample.wav', { type: 'audio/wav' })
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3, 4]).buffer })
  const omniFileInput = within(realtimeCard).getByLabelText<HTMLInputElement>(zh['settings.provider.voiceFile'])
  fireEvent.change(omniFileInput, { target: { files: [file] } })
  fireEvent.click(within(realtimeCard).getByRole('checkbox', { name: zh['settings.voice.consent'] }))
  const omniSubmit = within(realtimeCard).getByRole<HTMLButtonElement>('button', { name: zh['settings.voice.cloneButton'] })
  fireEvent.click(omniSubmit)
  fireEvent.click(omniSubmit)
  expect(omniSubmit.disabled).toBe(true)
  await waitFor(() => { expect(decodeReleases).toHaveLength(1) })
  decodeReleases.shift()?.({ duration: 5, numberOfChannels: 1 })
  await waitFor(() => { expect(voicePosts).toHaveLength(1) })
  await waitFor(() => { expect(omniSubmit.disabled).toBe(true) }) // file cleared after upload

  // 2. Synchronous ref + uploading guard prevents duplicate TTS clone submission while decodeAudioData is pending.
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  fireEvent.click(within(ttsCard).getByText(zh['settings.tts.studioSummary']))
  fireEvent.click(within(ttsCard).getByRole('tab', { name: zh['settings.studio.tabClone'] }))
  const ttsFileInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.provider.voiceFile'])
  fireEvent.change(ttsFileInput, { target: { files: [file] } })
  fireEvent.click(within(ttsCard).getByRole('checkbox', { name: zh['settings.voice.consent'] }))
  const ttsSubmit = within(ttsCard).getByRole<HTMLButtonElement>('button', { name: zh['settings.voice.cloneButton'] })
  fireEvent.click(ttsSubmit)
  fireEvent.click(ttsSubmit)
  expect(ttsSubmit.disabled).toBe(true)
  await waitFor(() => { expect(decodeReleases).toHaveLength(1) })
  decodeReleases.shift()?.({ duration: 5, numberOfChannels: 1 })
  await waitFor(() => { expect(voicePosts).toHaveLength(2) })

  // 3. Deleting a custom TTS voice removes its radio option once PUT resolves.
  const delBtn = within(ttsCard).getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  fireEvent.click(delBtn)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh['settings.voice.deleteVoice'] }))
  await waitFor(() => { expect(deleteRequested).toBe(true) })

  releaseDeletePut(new Response(JSON.stringify(omniSettings)))
  await waitFor(() => { expect(within(ttsCard).queryByRole('radio', { name: /待删音色/u })).toBeNull() })
})

it('confirms TTS custom voice deletion, commits inline rename on Enter while respecting IME composition, and renders keyHint', async () => {
  const ttsVoice = { id: 'cosyvoice-v3-flash-xiaoqing-1', name: '小晴', targetModel: 'cosyvoice-v3-flash', status: 'OK' }
  let currentSettings: Record<string, unknown> = {
    ...settings,
    keyHint: '9876',
    ttsVoiceId: ttsVoice.id,
    customVoices: [ttsVoice],
  }
  const puts: Array<Record<string, unknown>> = []

  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      currentSettings = { ...currentSettings, ...body }
      return new Response(JSON.stringify(currentSettings), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify(currentSettings), { status: 200, headers: { 'content-type': 'application/json' } })
  }))

  const rendered = render(<LiveVoiceSettings {...stubSettingsProps} />)
  const ttsCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
    if (!card) throw new Error('missing ttsCard')
    within(card).getByRole('button', { name: zh['settings.voice.renameAction'] })
    return card
  })

  // 1. keyHint appears in the connection card badge when non-empty.
  expect(screen.getByText(zh['settings.provider.keyConfiguredHint'].replace('{hint}', '9876'))).toBeTruthy()

  // 2. IME-composing Enter is ignored; committed Enter sends rename PUT without blur.
  expect(within(ttsCard).queryByLabelText(zh['settings.voice.renameVoice'])).toBeNull()
  fireEvent.click(within(ttsCard).getByRole('button', { name: zh['settings.voice.renameAction'] }))
  const renameInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.voice.renameVoice'])
  fireEvent.compositionStart(renameInput)
  fireEvent.change(renameInput, { target: { value: '小晴新名' } })
  fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(renameInput, { key: 'Enter', keyCode: 229 })
  await Promise.resolve()
  expect(puts).toHaveLength(0)

  fireEvent.compositionEnd(renameInput)
  fireEvent.keyDown(renameInput, { key: 'Enter' })
  await waitFor(() => {
    expect(puts).toEqual([{ customVoices: [expect.objectContaining({ id: ttsVoice.id, name: '小晴新名' })] }])
  })

  // 3. Clicking TTS trash button opens confirmation modal; cancel aborts delete, confirm deletes.
  const delBtn = within(ttsCard).getByRole('button', { name: zh['settings.voice.deleteVoice'] })
  fireEvent.click(delBtn)
  const cancelDialog = screen.getByRole('dialog')
  const cancelButtons = within(cancelDialog).getAllByRole('button', { name: zh['settings.voice.cancelDelete'] })
  fireEvent.click(cancelButtons[cancelButtons.length - 1]!)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(puts).toHaveLength(1)
  expect(within(ttsCard).getByRole('radio', { name: /小晴新名/u })).toBeTruthy()

  fireEvent.click(delBtn)
  const deleteDialog = screen.getByRole('dialog')
  fireEvent.click(within(deleteDialog).getByRole('button', { name: zh['settings.voice.deleteVoice'] }))
  await waitFor(() => {
    expect(puts).toHaveLength(2)
  })
  expect(within(ttsCard).queryByLabelText(zh['settings.voice.renameVoice'])).toBeNull()
  rendered.unmount()
})

it('serializes onSaveProvider and onRecoverVoiceId with customVoices edits and preserves concurrent TTS status refreshes', async () => {
  const voiceA = { id: 'cosyvoice-v3-flash-a', name: '音色A', targetModel: 'cosyvoice-v3-flash' }
  const voiceB = { id: 'cosyvoice-v3-flash-b', name: '音色B', targetModel: 'cosyvoice-v3-flash' }
  let serverSettings = { ...settings, customVoices: [voiceA, voiceB] }
  const putBodies: Array<Record<string, unknown>> = []
  let releaseDeletePut: ((res: Response) => void) | undefined
  let releaseStatusA: ((res: Response) => void) | undefined
  let releaseStatusB: ((res: Response) => void) | undefined

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : ''
    if (url.endsWith('/voices') && init?.method === 'POST') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { voiceId?: string }
      if (body.voiceId === voiceA.id) {
        return new Promise<Response>((resolve) => { releaseStatusA = resolve })
      }
      if (body.voiceId === voiceB.id) {
        return new Promise<Response>((resolve) => { releaseStatusB = resolve })
      }
      return new Response(JSON.stringify({ status: 'OK' }))
    }
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      putBodies.push(body)
      if (putBodies.length === 1) {
        serverSettings = { ...serverSettings, customVoices: [voiceB] }
        return new Promise<Response>((resolve) => { releaseDeletePut = resolve })
      }
      if (Array.isArray(body.customVoices)) {
        serverSettings = {
          ...serverSettings,
          ...(typeof body.workspaceId === 'string' ? { workspaceId: body.workspaceId } : {}),
          customVoices: body.customVoices as typeof serverSettings.customVoices,
        }
      }
      return new Response(JSON.stringify(serverSettings))
    }
    return new Response(JSON.stringify(serverSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const ttsCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="tts"]')
    if (!card) throw new Error('missing ttsCard')
    expect(within(card).getByRole('radio', { name: /音色A/u })).toBeTruthy()
    return card
  })

  // 1. Concurrent TTS status refreshes do not clobber each other via stale ttsStatuses closure.
  const refreshButtons = within(ttsCard).getAllByRole('button', { name: zh['settings.tts.refresh'] })
  expect(refreshButtons).toHaveLength(2)
  const firstRefresh = refreshButtons[0]
  const secondRefresh = refreshButtons[1]
  if (firstRefresh === undefined || secondRefresh === undefined) throw new Error('expected two refresh buttons')
  act(() => {
    firstRefresh.click()
    secondRefresh.click()
  })
  await waitFor(() => { expect(releaseStatusA).toBeDefined(); expect(releaseStatusB).toBeDefined() })
  releaseStatusA?.(new Response(JSON.stringify({ status: 'OK' })))
  releaseStatusB?.(new Response(JSON.stringify({ status: 'DEPLOYING' })))
  await waitFor(() => {
    expect(within(ttsCard).getByRole('radio', { name: /音色A/u })).toHaveProperty('disabled', false)
    expect(within(ttsCard).getByText(zh['settings.tts.reviewPending'])).toBeTruthy()
  })

  // 2. Delete voiceA (in-flight), then concurrently trigger onSaveProvider and onRecoverVoiceId -> queued in order.
  const deleteButtons = within(ttsCard).getAllByRole('button', { name: zh['settings.voice.deleteVoice'] })
  const firstDelete = deleteButtons[0]
  if (firstDelete === undefined) throw new Error('expected delete button')
  fireEvent.click(firstDelete)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh['settings.voice.deleteVoice'] }))
  await waitFor(() => { expect(releaseDeletePut).toBeDefined() })

  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  const workspaceInput = screen.getByLabelText<HTMLInputElement>(zh['settings.connection.workspace'])
  fireEvent.change(workspaceInput, { target: { value: 'ws-queued' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))

  fireEvent.click(within(ttsCard).getByText(zh['settings.tts.studioSummary']))
  const recoverInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.tts.recover'])
  fireEvent.change(recoverInput, { target: { value: 'cosyvoice-v3-flash-c' } })
  fireEvent.click(within(ttsCard).getByRole('button', { name: zh['settings.tts.addVoice'] }))

  // Neither onSaveProvider nor onRecoverVoiceId has sent PUT while delete is still in-flight!
  expect(putBodies).toHaveLength(1)

  releaseDeletePut?.(new Response(JSON.stringify(serverSettings)))
  await waitFor(() => { expect(putBodies).toHaveLength(3) })

  expect(putBodies[0]).toEqual({ customVoices: [voiceB] })
  expect(putBodies[1]).toMatchObject({ workspaceId: 'ws-queued', customVoices: [voiceB] })
  expect(putBodies[2]).toEqual({
    customVoices: [
      voiceB,
      { id: 'cosyvoice-v3-flash-c', name: 'cosyvoice-v3-flash-c', targetModel: 'cosyvoice-v3-flash' },
    ],
  })
})

it('locks writes with stable placeholder while initial GET is pending, supports reload on GET failure, and only displays the voice picker for direct calls', async () => {
  let resolveFirstGet!: (res: Response) => void
  let getCount = 0
  const puts: unknown[] = []
  const currentSettings: Record<string, unknown> = { ...omniSettings, workspaceId: 'ws-persisted' }

  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const patch = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(patch)
      Object.assign(currentSettings, patch)
      return new Response(JSON.stringify(currentSettings))
    }
    getCount += 1
    if (getCount === 1) {
      return await new Promise<Response>((resolve) => { resolveFirstGet = resolve })
    }
    if (getCount === 2) {
      return new Response('{}', { status: 503 })
    }
    return new Response(JSON.stringify(currentSettings))
  }))

  // 1. While initial GET is pending, loading skeleton is shown and no unhydrated save/radio controls exist.
  const firstView = render(<LiveVoiceSettings {...stubSettingsProps} />)
  expect(document.querySelector('[data-voice-loading]')).not.toBeNull()
  expect(screen.getByRole('status', { name: zh['settings.connection.loading'] }).getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByRole('button', { name: zh['settings.connection.save'] })).toBeNull()
  expect(screen.queryAllByRole('radio')).toHaveLength(0)

  resolveFirstGet(new Response(JSON.stringify(currentSettings)))
  fireEvent.click(await screen.findByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  const workspaceInput = screen.getByLabelText<HTMLInputElement>(zh['settings.connection.workspace'])
  expect(workspaceInput.value).toBe('ws-persisted')
  expect(document.querySelector('[data-voice-loading]')).toBeNull()
  expect(puts).toHaveLength(0)

  // Streaming recognition reuses the narration voice and has no realtime-only fields.
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  fireEvent.click(within(realtimeCard).getByRole('tab', { name: zh['settings.tts.separate'] }))
  await waitFor(() => {
    expect(puts).toContainEqual({ transportMode: 'asr-tts' })
    expect(within(realtimeCard).getByText(zh['settings.tts.separateHint'])).toBeTruthy()
    expect(within(realtimeCard).queryByRole('radiogroup')).toBeNull()
    expect(within(realtimeCard).queryByText(zh['settings.voice.cloneSummary'])).toBeNull()
  })
  fireEvent.click(within(realtimeCard).getByRole('tab', { name: zh['settings.tts.omni'] }))
  expect(within(realtimeCard).getAllByRole('radio')).toHaveLength(7)
  expect(within(realtimeCard).getByText(zh['settings.voice.cloneSummary'])).toBeTruthy()
  await waitFor(() => { expect(puts).toContainEqual({ transportMode: 'omni' }) })
  firstView.unmount()

  // 2. Initial GET failure shows localized error and Reload button which retries and hydrates.
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  expect(await screen.findByRole('alert')).toBeTruthy()
  const reloadBtn = screen.getByRole('button', { name: zh['settings.connection.reload'] })
  fireEvent.click(reloadBtn)
  fireEvent.click(await screen.findByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  expect(screen.getByLabelText<HTMLInputElement>(zh['settings.connection.workspace'])).toHaveProperty('value', 'ws-persisted')
})

it('preserves dirty connection fields and voiceName across submitVoiceEnrollment and guards onDesignVoice/onRecoverTtsVoice/onRefreshTtsVoice synchronously', async () => {
  const unverifiedVoice = { id: 'cosyvoice-v3-flash-pending', name: '待审音色', targetModel: 'cosyvoice-v3-flash' }
  let serverSettings = {
    ...settings,
    region: 'beijing',
    baseUrl: 'https://dashscope.aliyuncs.com',
    workspaceId: 'ws-server',
    customVoices: [unverifiedVoice],
  }
  const voicePosts: Array<Record<string, unknown>> = []
  const putBodies: Array<Record<string, unknown>> = []
  let releaseDesign!: (res: Response) => void
  let releaseRefresh!: (res: Response) => void
  let releaseRecover!: (res: Response) => void

  vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.endsWith('/voices') && init?.method === 'POST') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      voicePosts.push(body)
      if (body.ttsKind === 'design') {
        return new Promise<Response>((resolve) => { releaseDesign = resolve })
      }
      if (body.ttsKind === 'status') {
        return new Promise<Response>((resolve) => { releaseRefresh = resolve })
      }
    }
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      putBodies.push(body)
      return new Promise<Response>((resolve) => { releaseRecover = resolve })
    }
    return Promise.resolve(new Response(JSON.stringify(serverSettings)))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const apiKeyInput = await screen.findByLabelText<HTMLInputElement>(zh['settings.provider.apiKey'])
  fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  const workspaceInput = screen.getByLabelText<HTMLInputElement>(zh['settings.connection.workspace'])
  const urlInput = screen.getByLabelText<HTMLInputElement>(zh['settings.tts.apiUrl'])
  const regionTrigger = document.getElementById('live-connection-region')!

  // Make connection fields dirty (including region -> singapore, workspaceId, baseUrl, apiKey) and voiceName dirty.
  fireEvent.click(regionTrigger)
  fireEvent.click(await screen.findByRole('menuitem', { name: zh['settings.connection.regionSingapore'] }))
  fireEvent.change(workspaceInput, { target: { value: 'ws-unsaved-draft' } })
  fireEvent.change(urlInput, { target: { value: 'https://custom-intl.ap-southeast-1.aliyuncs.com' } })
  fireEvent.change(apiKeyInput, { target: { value: 'sk-unsaved-secret' } })

  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  fireEvent.click(within(ttsCard).getByText(zh['settings.tts.studioSummary']))
  fireEvent.click(within(ttsCard).getByRole('tab', { name: zh['settings.studio.tabClone'] }))
  const cloneNameInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.voice.cloneName'])
  fireEvent.change(cloneNameInput, { target: { value: '未保存音色草稿' } })

  // Switch back to design tab and double-click Generate synchronously -> only 1 POST sent.
  fireEvent.click(within(ttsCard).getByRole('tab', { name: zh['settings.studio.tabDesign'] }))
  fireEvent.change(within(ttsCard).getByLabelText(zh['settings.tts.prompt']), { target: { value: '青年女性，清亮自然。' } })
  const createBtn = within(ttsCard).getByRole<HTMLButtonElement>('button', { name: zh['settings.tts.create'] })
  act(() => {
    createBtn.click()
    createBtn.click()
  })
  await waitFor(() => { expect(voicePosts).toHaveLength(1) })
  expect(createBtn.disabled).toBe(true)

  serverSettings = {
    ...serverSettings,
    customVoices: [
      unverifiedVoice,
      { id: 'cosyvoice-v3-flash-designed', name: '新设计音色', targetModel: 'cosyvoice-v3-flash' },
    ],
  }
  releaseDesign(new Response(JSON.stringify({ voiceId: 'cosyvoice-v3-flash-designed' })))
  await within(ttsCard).findByText(zh['settings.tts.designed'])

  // Dirty connection fields & voiceName must remain intact after submitVoiceEnrollment!
  expect(workspaceInput.value).toBe('ws-unsaved-draft')
  expect(urlInput.value).toBe('https://custom-intl.ap-southeast-1.aliyuncs.com')
  expect(apiKeyInput.value).toBe('sk-unsaved-secret')
  expect(regionTrigger.textContent).toContain(zh['settings.connection.regionSingapore'])
  fireEvent.click(within(ttsCard).getByRole('tab', { name: zh['settings.studio.tabClone'] }))
  expect(within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.voice.cloneName']).value).toBe('未保存音色草稿')

  // Double-clicking same voice's Refresh button synchronously fires only 1 status POST.
  const refreshBtn = within(ttsCard).getAllByRole('button', { name: zh['settings.tts.refresh'] })[0]!
  act(() => {
    refreshBtn.click()
    refreshBtn.click()
  })
  await waitFor(() => { expect(voicePosts).toHaveLength(2) })
  releaseRefresh(new Response(JSON.stringify({ status: 'OK' })))
  await within(ttsCard).findByText(zh['settings.tts.statusRefreshed'])

  // Double-clicking Add (onRecoverTtsVoice) synchronously queues only 1 PUT.
  const recoverInput = within(ttsCard).getByLabelText<HTMLInputElement>(zh['settings.tts.recover'])
  fireEvent.change(recoverInput, { target: { value: 'cosyvoice-v3-flash-recovered' } })
  const addBtn = within(ttsCard).getByRole('button', { name: zh['settings.tts.addVoice'] })
  act(() => {
    addBtn.click()
    addBtn.click()
  })
  await waitFor(() => { expect(putBodies).toHaveLength(1) })
  releaseRecover(new Response(JSON.stringify(serverSettings)))
  await within(ttsCard).findByText(zh['settings.tts.registered'])
})

it('supports WAI-ARIA roving tabIndex and arrow-key navigation in radiogroups while skipping disabled unapproved voices', async () => {
  const unapproved = { id: 'cosyvoice-v3-flash-unapproved', name: '未审核音色', targetModel: 'cosyvoice-v3-flash' }
  const approved = { id: 'cosyvoice-v3-flash-approved', name: '已过审音色', targetModel: 'cosyvoice-v3-flash', status: 'OK' }
  let current = {
    ...omniSettings,
    voiceId: '',
    ttsVoiceId: '',
    customVoices: [unapproved, approved],
  }
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      current = { ...current, ...body }
      return new Response(JSON.stringify(current))
    }
    return new Response(JSON.stringify(current))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  const omniRadios = within(realtimeCard).getAllByRole<HTMLButtonElement>('radio')
  expect(omniRadios[0]!.tabIndex).toBe(0)
  expect(omniRadios.slice(1).every(radio => radio.tabIndex === -1)).toBe(true)

  omniRadios[0]!.focus()
  fireEvent.keyDown(omniRadios[0]!, { key: 'ArrowRight' })
  await waitFor(() => {
    expect(document.activeElement).toBe(omniRadios[1])
    expect(omniRadios[1]!.getAttribute('aria-checked')).toBe('true')
    expect(omniRadios[1]!.tabIndex).toBe(0)
    expect(omniRadios[0]!.tabIndex).toBe(-1)
  })

  // Wrapping backwards from index 0 lands on the last radio.
  fireEvent.keyDown(omniRadios[1]!, { key: 'ArrowLeft' })
  await waitFor(() => { expect(omniRadios[0]!.tabIndex).toBe(0) })
  fireEvent.keyDown(omniRadios[0]!, { key: 'ArrowUp' })
  await waitFor(() => {
    const lastOmni = omniRadios[omniRadios.length - 1]!
    expect(document.activeElement).toBe(lastOmni)
    expect(lastOmni.getAttribute('aria-checked')).toBe('true')
  })

  // In TTS radiogroup, disabled unapproved custom voice is skipped when navigating.
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  const ttsRadios = within(ttsCard).getAllByRole<HTMLButtonElement>('radio')
  const unapprovedRadio = within(ttsCard).getByRole<HTMLButtonElement>('radio', { name: /未审核音色/u })
  const approvedRadio = within(ttsCard).getByRole<HTMLButtonElement>('radio', { name: /已过审音色/u })
  expect(unapprovedRadio.disabled).toBe(true)
  expect(approvedRadio.disabled).toBe(false)

  // First preset radio is selected initially; ArrowUp wraps to the last enabled radio (approvedRadio), skipping disabled unapproved.
  ttsRadios[0]!.focus()
  fireEvent.keyDown(ttsRadios[0]!, { key: 'ArrowUp' })
  await waitFor(() => {
    expect(document.activeElement).toBe(approvedRadio)
    expect(approvedRadio.getAttribute('aria-checked')).toBe('true')
  })
})

it('switches to OpenAI-compatible / local provider, renders its fields, submits PUT cleanly, and clears saved key', async () => {
  const puts: Array<Record<string, unknown>> = []
  let serverSettings: Record<string, unknown> = {
    ...settings,
    aliyunHasKey: true,
    openaiBaseUrl: '',
    openaiAsrModel: 'whisper-1',
    openaiTtsModel: 'tts-1',
    openaiTtsVoice: 'alloy',
    openaiHasKey: false,
  }

  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      if (body.clearOpenaiApiKey === true) {
        serverSettings = {
          ...serverSettings,
          openaiHasKey: false,
          openaiKeyHint: undefined,
          hasKey: false,
          ready: true,
        }
      } else {
        const hasNewKey = typeof body.openaiApiKey === 'string' && body.openaiApiKey.length > 0
        serverSettings = {
          ...serverSettings,
          provider: body.provider ?? serverSettings.provider,
          ...(typeof body.openaiBaseUrl === 'string' ? { openaiBaseUrl: body.openaiBaseUrl } : {}),
          ...(typeof body.openaiAsrModel === 'string' ? { openaiAsrModel: body.openaiAsrModel } : {}),
          ...(typeof body.openaiTtsModel === 'string' ? { openaiTtsModel: body.openaiTtsModel } : {}),
          ...(typeof body.openaiTtsVoice === 'string' ? { openaiTtsVoice: body.openaiTtsVoice } : {}),
          openaiHasKey: hasNewKey ? true : serverSettings.openaiHasKey,
          ...(hasNewKey ? { openaiKeyHint: '9999' } : {}),
          hasKey: hasNewKey ? true : serverSettings.hasKey,
          ready: true,
        }
      }
      return new Response(JSON.stringify(serverSettings))
    }
    return new Response(JSON.stringify(serverSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const connectionCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
    if (!card) throw new Error('missing connection card')
    within(card).getByRole('tab', { name: zh['settings.provider.openaiCompatible'] })
    return card
  })

  // Aliyun API key and Bailian voice sections are visible initially; advanced options expand cleanly before switching.
  expect(within(connectionCard).getByLabelText(zh['settings.provider.apiKey'])).toBeTruthy()
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.connection.advancedToggle'] }))
  expect(within(connectionCard).getByLabelText(zh['settings.tts.apiUrl'])).toBeTruthy()
  expect(document.querySelector('[data-voice-card="tts"]')).not.toBeNull()
  expect(document.querySelector('[data-voice-card="realtime"]')).not.toBeNull()
  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.openaiCompatible'] }))
  expect(document.querySelector('[data-voice-card="tts"]')).toBeNull()
  expect(document.querySelector('[data-voice-card="realtime"]')).toBeNull()

  const baseUrlInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.baseUrl'])
  const keyInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.apiKey'])
  const asrInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.asrModel'])
  const ttsInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.ttsModel'])
  const voiceInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.ttsVoice'])

  expect(baseUrlInput.placeholder).toBe('http://127.0.0.1:8000/v1')
  expect(keyInput.type).toBe('password')
  expect(asrInput.value).toBe('whisper-1')
  expect(ttsInput.value).toBe('tts-1')
  expect(voiceInput.value).toBe('alloy')
  expect(within(connectionCard).queryByLabelText(zh['settings.connection.workspace'])).toBeNull()

  fireEvent.change(baseUrlInput, { target: { value: 'http://127.0.0.1:8000/v1' } })
  expect(within(connectionCard).getByText(zh['settings.openai.localNoKey'])).toBeTruthy()

  fireEvent.change(asrInput, { target: { value: 'whisper-large-v3' } })
  fireEvent.change(ttsInput, { target: { value: 'kokoro' } })
  fireEvent.change(voiceInput, { target: { value: 'af_heart' } })
  fireEvent.change(keyInput, { target: { value: 'sk-openai-secret-9999' } })
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.connection.save'] }))

  await waitFor(() => { expect(puts).toHaveLength(1) })
  expect(puts[0]).toEqual({
    provider: 'openai-compatible',
    openaiBaseUrl: 'http://127.0.0.1:8000/v1',
    openaiAsrModel: 'whisper-large-v3',
    openaiTtsModel: 'kokoro',
    openaiTtsVoice: 'af_heart',
    openaiApiKey: 'sk-openai-secret-9999',
  })
  await waitFor(() => { expect(keyInput.value).toBe('') })
  expect(document.body.textContent).not.toContain('sk-openai-secret-9999')
  expect(within(connectionCard).getByText(zh['settings.provider.keyConfiguredHint'].replace('{hint}', '9999'))).toBeTruthy()

  // Clear saved OpenAI key cleanly.
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.clearKey'] }))
  await waitFor(() => { expect(puts).toHaveLength(2) })
  expect(puts[1]).toEqual({ clearOpenaiApiKey: true })
  expect(await within(connectionCard).findByText(zh['settings.openai.keyCleared'])).toBeTruthy()

  // Switching back to Aliyun restores the Aliyun panel and Bailian voice sections intact.
  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.aliyunShort'] }))
  expect(within(connectionCard).getByLabelText(zh['settings.connection.workspace'])).toBeTruthy()
  expect(document.querySelector('[data-voice-card="tts"]')).not.toBeNull()
  expect(document.querySelector('[data-voice-card="realtime"]')).not.toBeNull()
})

it('tests OpenAI-compatible connection with draft overrides, plays audio WAV, shows latency badge, revokes ObjectURLs, and localizes errors', async () => {
  const previewPosts: Array<Record<string, unknown>> = []
  let previewMode: 'ok' | 'invalid-url' | 'api-key-required' | 'api-key-invalid' = 'ok'
  let previewLatency = '128'
  const serverSettings: Record<string, unknown> = {
    ...settings,
    provider: 'openai-compatible',
    openaiBaseUrl: 'http://127.0.0.1:8000/v1',
    openaiAsrModel: 'whisper-1',
    openaiTtsModel: 'kokoro',
    openaiTtsVoice: 'af_heart',
    openaiHasKey: false,
    ready: true,
  }

  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.endsWith('/voices/preview') && init?.method === 'POST') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      previewPosts.push(body)
      if (previewMode === 'invalid-url') {
        return new Response(JSON.stringify({ error: 'INVALID_BASE_URL', code: 'INVALID_BASE_URL' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (previewMode === 'api-key-required') {
        return new Response(JSON.stringify({ error: 'API_KEY_REQUIRED', code: 'API_KEY_REQUIRED' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (previewMode === 'api-key-invalid') {
        return new Response(JSON.stringify({ error: 'API_KEY_INVALID', code: 'API_KEY_INVALID' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'x-avenlo-voice-latency-ms': previewLatency,
        },
      })
    }
    return new Response(JSON.stringify(serverSettings))
  }))

  let objectUrlSeq = 0
  const createdUrls: string[] = []
  const revokedUrls: string[] = []
  const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const next = `blob:voice-preview-${++objectUrlSeq}`
    createdUrls.push(next)
    return next
  })
  const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url)
  })
  const audioInstances: Array<{ src: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }> = []
  class FakeAudio {
    src: string
    play = vi.fn(async () => {})
    pause = vi.fn()
    addEventListener = vi.fn()
    constructor(src = '') {
      this.src = src
      audioInstances.push(this)
    }
  }
  vi.stubGlobal('Audio', FakeAudio)

  const view = render(<LiveVoiceSettings {...stubSettingsProps} />)
  const connectionCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
    if (!card) throw new Error('missing connection card')
    within(card).getByRole('button', { name: zh['settings.openai.testPreview'] })
    return card
  })
  expect(connectionCard.querySelector('details')).toBeNull()

  // Edit draft fields (without saving) and click Test & Preview -> sends draft payload and plays WAV.
  fireEvent.change(within(connectionCard).getByLabelText(zh['settings.openai.baseUrl']), {
    target: { value: 'http://127.0.0.1:8880/v1' },
  })
  fireEvent.change(within(connectionCard).getByLabelText(zh['settings.openai.ttsModel']), {
    target: { value: 'kokoro-v1' },
  })
  fireEvent.change(within(connectionCard).getByLabelText(zh['settings.openai.ttsVoice']), {
    target: { value: 'zf_xiaobei' },
  })

  const testBtn = within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] })
  fireEvent.click(testBtn)

  await waitFor(() => { expect(previewPosts).toHaveLength(1) })
  expect(previewPosts[0]).toEqual({
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8880/v1',
    ttsModel: 'kokoro-v1',
    ttsVoice: 'zf_xiaobei',
  })
  expect(await within(connectionCard).findByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '128'))).toBeTruthy()
  expect(createdUrls).toEqual(['blob:voice-preview-1'])
  expect(audioInstances[0]?.src).toBe('blob:voice-preview-1')
  expect(audioInstances[0]?.play).toHaveBeenCalledOnce()

  // Typing a draft apiKey includes it in the preview POST and revokes the previous ObjectURL.
  fireEvent.change(within(connectionCard).getByLabelText(zh['settings.openai.apiKey']), {
    target: { value: 'sk-draft-test-key' },
  })
  previewLatency = '94'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  await waitFor(() => { expect(previewPosts).toHaveLength(2) })
  expect(previewPosts[1]).toEqual({
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8880/v1',
    ttsModel: 'kokoro-v1',
    ttsVoice: 'zf_xiaobei',
    apiKey: 'sk-draft-test-key',
  })
  expect(await within(connectionCard).findByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '94'))).toBeTruthy()
  expect(revokedUrls).toContain('blob:voice-preview-1')
  expect(audioInstances[0]?.pause).toHaveBeenCalled()
  expect(createdUrls).toEqual(['blob:voice-preview-1', 'blob:voice-preview-2'])

  // Error responses display OpenAI-compatible copy rather than Aliyun Bailian copy.
  previewMode = 'invalid-url'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  expect(await within(connectionCard).findByRole('alert')).toHaveProperty('textContent', zh['settings.openai.errorInvalidBaseUrl'])

  previewMode = 'api-key-required'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  expect(await within(connectionCard).findByRole('alert')).toHaveProperty('textContent', zh['settings.openai.errorApiKeyRequired'])

  previewMode = 'api-key-invalid'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  expect(await within(connectionCard).findByRole('alert')).toHaveProperty('textContent', zh['settings.openai.errorApiKeyInvalid'])

  // Unmounting cleans up any active ObjectURL cleanly.
  previewMode = 'ok'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  await waitFor(() => { expect(createdUrls).toHaveLength(3) })
  view.unmount()
  expect(revokedUrls).toContain('blob:voice-preview-3')
  expect(createObjectURLSpy).toHaveBeenCalledTimes(3)
  expect(revokeObjectURLSpy).toHaveBeenCalledTimes(3)
})

it('does not kill the second preview playback when an earlier stale audio.play() settles late', async () => {
  let previewCall = 0
  const serverSettings: Record<string, unknown> = {
    ...settings,
    provider: 'openai-compatible',
    openaiBaseUrl: 'http://127.0.0.1:8000/v1',
    openaiAsrModel: 'whisper-1',
    openaiTtsModel: 'kokoro',
    openaiTtsVoice: 'af_heart',
    openaiHasKey: false,
    ready: true,
  }

  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.endsWith('/voices/preview') && init?.method === 'POST') {
      previewCall += 1
      const latency = previewCall === 1 ? '140' : previewCall === 2 ? '88' : '72'
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'x-avenlo-voice-latency-ms': latency,
        },
      })
    }
    return new Response(JSON.stringify(serverSettings))
  }))

  let objectUrlSeq = 0
  const revokedUrls: string[] = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:rapid-preview-${++objectUrlSeq}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url)
  })

  const playResolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
  const audioInstances: Array<{ src: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }> = []
  class DeferredPlayAudio {
    src: string
    play = vi.fn(() => {
      const idx = audioInstances.indexOf(this)
      if (idx === 0 || idx === 2) {
        return new Promise<void>((resolve, reject) => {
          playResolvers.push({ resolve, reject })
        })
      }
      return Promise.resolve()
    })
    pause = vi.fn()
    addEventListener = vi.fn()
    constructor(src = '') {
      this.src = src
      audioInstances.push(this)
    }
  }
  vi.stubGlobal('Audio', DeferredPlayAudio)

  const view = render(<LiveVoiceSettings {...stubSettingsProps} />)
  const connectionCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
    if (!card) throw new Error('missing connection card')
    within(card).getByRole('button', { name: zh['settings.openai.testPreview'] })
    return card
  })
  expect(connectionCard.querySelector('details')).toBeNull()

  // 1. Trigger preview #1 whose audio.play() remains pending.
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  await waitFor(() => { expect(audioInstances).toHaveLength(1) })
  expect(playResolvers).toHaveLength(1)
  const audio1 = audioInstances[0]!

  // 2. Rapidly re-trigger preview #2 while preview #1's audio.play() has not settled yet.
  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.aliyunShort'] }))
  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.openaiCompatible'] }))
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))

  await waitFor(() => { expect(audioInstances).toHaveLength(2) })
  const audio2 = audioInstances[1]!
  expect(await within(connectionCard).findByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '88'))).toBeTruthy()
  expect(audio2.pause).not.toHaveBeenCalled()
  expect(audio2.src).toBe('blob:rapid-preview-2')
  expect(revokedUrls).not.toContain('blob:rapid-preview-2')

  // 3. Stale preview #1's audio.play() resolves late -> must NOT pause audio2 or revoke preview #2's ObjectURL.
  await act(async () => {
    playResolvers[0]!.resolve()
    await Promise.resolve()
  })
  expect(audio1.pause).toHaveBeenCalled()
  expect(audio1.src).toBe('')
  expect(audio2.pause).not.toHaveBeenCalled()
  expect(audio2.src).toBe('blob:rapid-preview-2')
  expect(revokedUrls).toContain('blob:rapid-preview-1')
  expect(revokedUrls).not.toContain('blob:rapid-preview-2')
  expect(within(connectionCard).getByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '88'))).toBeTruthy()

  // 4. Repeat with a stale audio.play() rejecting late while preview #4 is actively playing.
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  await waitFor(() => { expect(audioInstances).toHaveLength(3) })
  expect(playResolvers).toHaveLength(2)
  const audio3 = audioInstances[2]!

  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.aliyunShort'] }))
  fireEvent.click(within(connectionCard).getByRole('tab', { name: zh['settings.provider.openaiCompatible'] }))
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.testPreview'] }))
  await waitFor(() => { expect(audioInstances).toHaveLength(4) })
  const audio4 = audioInstances[3]!
  expect(await within(connectionCard).findByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '72'))).toBeTruthy()

  await act(async () => {
    playResolvers[1]!.reject(new Error('NotAllowedError'))
    await Promise.resolve()
  })
  expect(audio3.pause).toHaveBeenCalled()
  expect(audio4.pause).not.toHaveBeenCalled()
  expect(audio4.src).toBe('blob:rapid-preview-4')
  expect(revokedUrls).not.toContain('blob:rapid-preview-4')
  expect(within(connectionCard).getByText(zh['settings.openai.testPreviewOk'].replace('{ms}', '72'))).toBeTruthy()

  // Unmounting still cleans up the active preview #4.
  view.unmount()
  expect(audio4.pause).toHaveBeenCalledOnce()
  expect(revokedUrls).toContain('blob:rapid-preview-4')
})

it('scans local loopback speech servers directly without nested disclosures, fills Base URL / ASR / TTS models in 1 click, and omits standalone mic self-test', async () => {
  const puts: Array<Record<string, unknown>> = []
  let discoveryMode: 'found' | 'empty' | 'error' = 'found'
  const discoveryUrls: string[] = []
  const serverSettings: Record<string, unknown> = {
    ...settings,
    provider: 'openai-compatible',
    openaiBaseUrl: '',
    openaiAsrModel: 'whisper-1',
    openaiTtsModel: 'tts-1',
    openaiTtsVoice: 'alloy',
    openaiHasKey: false,
    ready: false,
  }

  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : ''
    if (target.includes('/local-discovery')) {
      discoveryUrls.push(target)
      if (discoveryMode === 'error') {
        return new Response(JSON.stringify({ error: 'failed' }), { status: 500 })
      }
      if (discoveryMode === 'empty') {
        return new Response(JSON.stringify({ candidates: [], outcomes: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({
        candidates: [
          {
            baseUrl: 'http://127.0.0.1:8000/v1',
            label: 'Speaches / Faster-Whisper',
            asrModels: ['Systran/faster-whisper-large-v3'],
            ttsModels: ['speaches-ai/Kokoro-82M-v1.0-ONNX'],
            recommendedAsrModel: 'Systran/faster-whisper-large-v3',
            recommendedTtsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX',
            capabilityTags: ['fast-local-asr', 'natural-local-tts'],
          },
          {
            baseUrl: 'http://127.0.0.1:8880/v1',
            label: 'Kokoro-FastAPI',
            asrModels: [],
            ttsModels: ['kokoro', 'tts-1'],
            recommendedTtsModel: 'kokoro',
            capabilityTags: ['natural-local-tts'],
          },
          {
            baseUrl: 'http://127.0.0.1:8080/v1',
            label: 'SenseVoice Local ASR',
            asrModels: ['FunAudioLLM/SenseVoiceSmall'],
            ttsModels: [],
            recommendedAsrModel: 'FunAudioLLM/SenseVoiceSmall',
            capabilityTags: ['fast-local-asr'],
          },
        ],
        outcomes: [],
      }), { status: 200 })
    }
    if (init?.method === 'PUT') {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
      puts.push(body)
      return new Response(JSON.stringify({ ...serverSettings, ...body, ready: true }))
    }
    return new Response(JSON.stringify(serverSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  const connectionCard = await waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
    if (!card) throw new Error('missing connection card')
    within(card).getByRole('button', { name: zh['settings.openai.scanLocal'] })
    return card
  })

  // Redundant standalone microphone self-test card is intentionally omitted from Voice Settings.
  expect(document.querySelector('[data-voice-card="microphone-tester"]')).toBeNull()

  // Local speech discovery renders flat without nested <details> disclosures or external links.
  const discoveryBox = connectionCard.querySelector<HTMLElement>('[data-voice-local-discovery]')
  expect(discoveryBox).not.toBeNull()
  expect(discoveryBox?.tagName).toBe('DIV')
  expect(connectionCard.querySelector('details')).toBeNull()
  expect(connectionCard.querySelector('a[href]')).toBeNull()

  // Click "扫描本机语音服务" -> calls document-relative route and renders clickable candidate pills.
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.scanLocal'] }))
  const speachesPill = await within(connectionCard).findByRole('button', {
    name: zh['settings.openai.scanCandidateAria']
      .replace('{label}', 'Speaches / Faster-Whisper')
      .replace('{url}', 'http://127.0.0.1:8000/v1'),
  })
  expect(discoveryUrls).toEqual(['plugins/avenlo-voice/local-discovery'])
  expect(within(connectionCard).getAllByText(zh['settings.openai.scanCapabilityAsr']).length).toBeGreaterThanOrEqual(1)
  expect(within(connectionCard).getAllByText(zh['settings.openai.scanCapabilityTts']).length).toBeGreaterThanOrEqual(1)

  // Offline voice preset toggle renders directly in plain language and appends includeOnnx=1.
  const onnxToggle = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.scanOnnxPresets'])
  expect(onnxToggle.closest('details')).toBeNull()
  expect(zh['settings.openai.scanHint']).not.toMatch(/环回端口|ONNX/u)
  expect(zh['settings.openai.scanOnnxPresets']).not.toMatch(/ONNX|Kokoro|Sherpa|SenseVoice/u)
  expect(zh['settings.provider.openaiCompatible']).not.toContain('OpenAI')
  expect(zh['settings.openai.baseUrl']).not.toContain('Base URL')
  expect(zh['settings.openai.asrModel']).not.toContain('ASR')
  expect(zh['settings.openai.ttsModel']).not.toContain('TTS')
  expect(zh['settings.voice.reqSummary']).not.toContain('24 kHz')
  fireEvent.click(onnxToggle)
  expect(onnxToggle.checked).toBe(true)
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.scanLocal'] }))
  await waitFor(() => {
    expect(discoveryUrls).toEqual([
      'plugins/avenlo-voice/local-discovery',
      'plugins/avenlo-voice/local-discovery?includeOnnx=1',
    ])
  })

  // Clicking the candidate pill fills Base URL, ASR Model, and TTS Model in 1 click.
  fireEvent.click(speachesPill)
  const baseUrlInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.baseUrl'])
  const asrInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.asrModel'])
  const ttsInput = within(connectionCard).getByLabelText<HTMLInputElement>(zh['settings.openai.ttsModel'])
  expect(baseUrlInput.value).toBe('http://127.0.0.1:8000/v1')
  expect(asrInput.value).toBe('Systran/faster-whisper-large-v3')
  expect(ttsInput.value).toBe('speaches-ai/Kokoro-82M-v1.0-ONNX')

  // Saving persists the auto-filled values.
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.connection.save'] }))
  await waitFor(() => { expect(puts).toHaveLength(1) })
  expect(puts[0]).toMatchObject({
    provider: 'openai-compatible',
    openaiBaseUrl: 'http://127.0.0.1:8000/v1',
    openaiAsrModel: 'Systran/faster-whisper-large-v3',
    openaiTtsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX',
  })

  // Switching to TTS-only Kokoro-FastAPI clears the stale Speaches ASR model instead of leaking it across endpoints.
  const kokoroPill = within(connectionCard).getByRole('button', {
    name: zh['settings.openai.scanCandidateAria']
      .replace('{label}', 'Kokoro-FastAPI')
      .replace('{url}', 'http://127.0.0.1:8880/v1'),
  })
  fireEvent.click(kokoroPill)
  expect(baseUrlInput.value).toBe('http://127.0.0.1:8880/v1')
  expect(asrInput.value).toBe('')
  expect(ttsInput.value).toBe('kokoro')

  // Switching to ASR-only SenseVoice clears the stale Kokoro TTS model instead of leaking it across endpoints.
  const senseVoicePill = within(connectionCard).getByRole('button', {
    name: zh['settings.openai.scanCandidateAria']
      .replace('{label}', 'SenseVoice Local ASR')
      .replace('{url}', 'http://127.0.0.1:8080/v1'),
  })
  fireEvent.click(senseVoicePill)
  expect(baseUrlInput.value).toBe('http://127.0.0.1:8080/v1')
  expect(asrInput.value).toBe('FunAudioLLM/SenseVoiceSmall')
  expect(ttsInput.value).toBe('')

  // Empty scan shows helpful status hint; failed scan shows alert.
  discoveryMode = 'empty'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.scanLocal'] }))
  expect(await within(connectionCard).findByText(zh['settings.openai.scanEmpty'])).toBeTruthy()

  discoveryMode = 'error'
  fireEvent.click(within(connectionCard).getByRole('button', { name: zh['settings.openai.scanLocal'] }))
  expect(await within(connectionCard).findByRole('alert')).toHaveProperty('textContent', zh['settings.openai.scanFailed'])
})

it('renders Omni voice and transport errors inline inside the Omni card instead of burying them in connection settings', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      return new Response(JSON.stringify({ error: 'Omni voice save failed' }), { status: 500 })
    }
    return new Response(JSON.stringify(omniSettings))
  }))

  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])

  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')
  const connectionCard = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
  if (!realtimeCard || !connectionCard) throw new Error('missing realtime or connection card')

  fireEvent.click(within(realtimeCard).getByRole('radio', { name: /茉兔/u }))
  const alert = await within(realtimeCard).findByRole('alert')
  expect(alert.textContent).toBe('语音设置请求失败（500）。')
  expect(within(connectionCard).queryByRole('alert')).toBeNull()
})

it('sanitizes raw voice transport/auth/quota/5xx/URL/runtime errors and removes outline:none and raw hex fallbacks', async () => {
  const fallbackZh = zh['error.friendly.unknown']
  const fallbackEn = en['error.friendly.unknown']

  expect(formatFriendlyLiveError(new Error('ERR_INVALID_URL'), fallbackZh)).toBe('服务地址格式无效，请检查后重试。')
  expect(formatFriendlyLiveError(new Error('API key is not configured'), fallbackZh))
    .toBe('尚未配置语音服务 API Key，请在「设置 → 语音通话」中填写。')
  expect(formatFriendlyLiveError(new Error('401 Unauthorized'), fallbackZh)).toBe(zh['error.friendly.auth'])
  expect(formatFriendlyLiveError(new Error('429 rate limit exceeded'), fallbackZh))
    .toBe('语音额度不足或请求过于频繁，请稍后重试。')
  expect(formatFriendlyLiveError(new Error('request timed out'), fallbackZh))
    .toBe('请求超时，请检查网络后重试。')
  expect(formatFriendlyLiveError(new Error('connect ECONNREFUSED 127.0.0.1:8000'), fallbackZh))
    .toBe(zh['error.friendly.network'])
  expect(formatFriendlyLiveError(new Error('503 Service Unavailable'), fallbackZh)).toBe(fallbackZh)
  expect(formatFriendlyLiveError(new Error('boom\n    at fn (file:///a.ts:1:1)'), fallbackZh)).toBe(fallbackZh)
  expect(formatFriendlyLiveError(new TypeError('undefined is not a function'), fallbackZh)).toBe(fallbackZh)
  expect(formatFriendlyLiveError(new Error('Name write failed'), fallbackZh)).toBe(fallbackZh)
  expect(formatFriendlyLiveError(new Error('自定义音色名称保存失败，请重试。'), fallbackZh))
    .toBe('自定义音色名称保存失败，请重试。')
  expect(formatFriendlyLiveError(new Error(en['settings.connection.workspaceMismatch']), fallbackEn))
    .toBe(en['settings.connection.workspaceMismatch'])
  expect(errorText(new Error('fetch failed'), fallbackEn)).toBe(en['error.friendly.network'])

  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      return new Response(JSON.stringify({ error: 'connect ECONNREFUSED 127.0.0.1:8000' }), { status: 502 })
    }
    return new Response(JSON.stringify(omniSettings))
  }))
  render(<LiveVoiceSettings {...stubSettingsProps} />)
  await screen.findByText(zh['settings.provider.keyConfigured'])
  const realtimeCard = document.querySelector<HTMLElement>('[data-voice-card="realtime"]')!
  fireEvent.click(within(realtimeCard).getByRole('radio', { name: /茉兔/u }))
  const alert = await within(realtimeCard).findByRole('alert')
  expect(alert.textContent).toBe(zh['error.friendly.network'])
  expect(alert.textContent).not.toContain('ECONNREFUSED')

  const liveSettingsCss = await readFile(resolve(import.meta.dirname, '../src/client/LiveSettings.module.css'), 'utf8')
  expect(liveSettingsCss).not.toMatch(/outline:\s*none/iu)
  expect(liveSettingsCss).toContain('@media (pointer: coarse), (max-width: 688px)')
  expect(liveSettingsCss).toMatch(/\.studioDrawerBody\s*\{[^}]*padding:\s*12px 0 0;/u)
  expect(liveSettingsCss).toMatch(/@media\s*\(pointer:\s*coarse\)[^{]*\{[\s\S]*?\.voiceIconBtn\s*\{[^}]*min-height:\s*40px;/u)
  const ttsCard = document.querySelector<HTMLElement>('[data-voice-card="tts"]')!
  const clearCacheBtn = within(ttsCard).getByRole('button', { name: zh['settings.tts.clearCache'] })
  expect(clearCacheBtn.closest('[data-voice-maintenance]')).not.toBeNull()
  expect(clearCacheBtn.closest('div')?.textContent).toContain(zh['settings.tts.cacheHint'])
  const livePanelCss = await readFile(resolve(import.meta.dirname, '../src/client/LivePanel.module.css'), 'utf8')
  expect(livePanelCss).not.toMatch(/#1677ff/iu)
})

it.each(['light', 'dark'] as const)(
  'renders unavailable, unsaved connection draft, and saved states across %s theme',
  async (scheme) => {
    const prevScheme = document.documentElement.style.colorScheme
    document.documentElement.style.colorScheme = scheme
    try {
      // 1. Unavailable state (initial settings GET fails)
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'service down' }), { status: 503 })))
      const unavailableView = render(<LiveVoiceSettings {...stubSettingsProps} />)
      expect(await screen.findByText(zh['settings.connection.loadFailedBadge'])).toBeTruthy()
      expect(document.querySelector('[data-voice-card="load-error"]')).not.toBeNull()
      unavailableView.unmount()

      // 2. Draft + Saved state for Aliyun API key / baseUrl and OpenAI-compatible provider/models
      let savedState: Record<string, unknown> = {
        ...settings,
        provider: 'aliyun',
        workspaceId: 'ws-ready',
        openaiBaseUrl: 'http://127.0.0.1:8000/v1',
        openaiAsrModel: 'whisper-1',
        openaiTtsModel: 'tts-1',
        openaiTtsVoice: 'alloy',
      }
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const patch = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>
          savedState = { ...savedState, ...patch }
          delete savedState.apiKey
          delete savedState.openaiApiKey
        }
        return new Response(JSON.stringify(savedState))
      }))
      render(<LiveVoiceSettings {...stubSettingsProps} />)
      const keyInput = await screen.findByLabelText<HTMLInputElement>(zh['settings.provider.apiKey'])
      const connectionCard = document.querySelector<HTMLElement>('[data-voice-card="connection"]')
      expect(connectionCard?.getAttribute('data-connection-dirty')).toBeNull()

      // Typing an API key surfaces the unsaved-draft notice and dirty attribute.
      fireEvent.change(keyInput, { target: { value: 'sk-draft-secret' } })
      expect(connectionCard?.getAttribute('data-connection-dirty')).toBe('true')
      expect(screen.getByText(zh['settings.connection.unsavedChanges'])).toBeTruthy()

      // Saving transitions to saved state and clears dirty flag.
      fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
      expect(await screen.findByText(zh['settings.connection.saved'])).toBeTruthy()
      expect(connectionCard?.getAttribute('data-connection-dirty')).toBeNull()

      // Switching provider to OpenAI-compatible and editing a model also surfaces unsaved draft until saved.
      fireEvent.click(screen.getByRole('tab', { name: zh['settings.provider.openaiCompatible'] }))
      expect(connectionCard?.getAttribute('data-connection-dirty')).toBe('true')
      expect(screen.getByText(zh['settings.connection.unsavedChanges'])).toBeTruthy()

      const baseUrlInput = screen.getByLabelText<HTMLInputElement>(zh['settings.openai.baseUrl'])
      fireEvent.change(baseUrlInput, { target: { value: 'http://127.0.0.1:8880/v1' } })
      fireEvent.click(screen.getByRole('button', { name: zh['settings.connection.save'] }))
      expect(await screen.findByText(zh['settings.connection.saved'])).toBeTruthy()
      expect(connectionCard?.getAttribute('data-connection-dirty')).toBeNull()
    } finally {
      document.documentElement.style.colorScheme = prevScheme
    }
  },
)
