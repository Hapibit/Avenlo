// @vitest-environment jsdom
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { readFileSync } from 'node:fs'
import { URL as FileURL } from 'node:url'
import type { PetDesktopAppearance, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetLayoutController } from '../src/client/pet-document-layout.ts'
import { createPetAudioController } from '../src/client/pet-document-dom.ts'
import { createInitialPetDocumentState, type DesktopPetHudMessage, type Shape } from '../src/client/pet-document-types.ts'
import type { DesktopPetLocaleMessage } from '../src/client/pet-document-protocol.ts'
import { PET_DOCUMENT_URL, syncPetWindowLocale } from '../src/ipc.ts'
import type { PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetPlayer, PetPlayerOptions, PetPlayerReceipt, PetPlayerAppearance, PetPlayerCommand,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/player'
import { mountPetDocument } from '../src/client/pet-document.ts'
import { createPetBubbleTimerController } from '../src/client/pet-bubble-controller.ts'
import {
  createPetBubbleHistoryPanel,
  createPetBubbleHistoryStore,
  resolveDesktopPetLocale,
} from '../src/client/pet-bubble-history.ts'
import { createPetBubbleViewController } from '../src/client/pet-bubble-view.ts'
import { createPetChatOverlayController } from '../src/client/pet-chat-overlay.ts'
import { createPetTactileReactionHelper } from '../src/client/pet-tactile-reactions.ts'
import { createPetTodoPanel } from '../src/client/pet-todo.ts'
import { createPetVoicePackPlayer } from '../src/client/pet-voice-pack.ts'
import { PET_MEMES } from '../src/client/memes.ts'
import { mountScorePopup } from '../src/client/pet-motion/score-popup.ts'

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
const appearance = (generation = 1, appearanceRevision = 1): PetDesktopAppearance => ({
  generation,
  requestId: `prepare-${appearanceRevision}`,
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  appearanceRevision,
  assets: [
    { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('synthetic idle'), digest: '0'.repeat(64) },
    { name: 'wave', role: 'action', mime: 'video/webm', dataBase64: btoa('synthetic wave'), digest: '0'.repeat(64) },
  ],
  catalog: {
    actions: [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'click' },
      { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
      { name: 'sleep-start', role: 'action', pool: 'sleep', sleepPhase: 'start' },
      { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
      { name: 'sleep-end', role: 'action', pool: 'sleep', sleepPhase: 'end' },
    ],
    scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
  },
})
const identity = (): PlaybackIdentity => ({
  sessionId: 's1' as PlaybackIdentity['sessionId'],
  petId: 'p1' as PlaybackIdentity['petId'],
  playbackId: 'b1' as PlaybackIdentity['playbackId'],
  commandId: 'c1' as PlaybackIdentity['commandId'],
  appearanceRevision: 1,
  rendererGeneration: 1,
})
const play = (): PetDesktopMessage => ({
  type: 'command',
  command: {
    kind: 'play',
    generation: 1,
    identity: identity(),
    appearanceId: 'dragon',
    appearanceVersion: 'v1',
    name: 'wave',
  },
})

function setup(owned = true) {
  const container = document.createElement('main')
  document.body.append(container)
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage) => void) | undefined
  const unsubscribe = vi.fn(() => { listener = undefined })
  const api = {
    ready: vi.fn(async () => ({ generation: 1, ...(owned ? { identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } } : {}) })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}), move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((callback: Parameters<PetRendererApi['subscribe']>[0]) => { listener = callback; return unsubscribe }),
  } satisfies PetRendererApi
  const players: {
    options: PetPlayerOptions
    resolve: () => void
    reject: (error: Error) => void
    setAppearance: Mock<(input: PetPlayerAppearance) => Promise<void>>
    play: Mock<PetPlayer['play']>
    cancel: Mock<(commandId: string) => void>
    dispose: Mock<() => void>
  }[] = []
  const mounted = mountPetDocument(container, api, { loadTimeoutMs: 100, createPlayer: (options) => {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const preparing = new Promise<void>((success, failure) => { resolve = success; reject = failure })
    const player = {
      options,
      resolve: () => { resolve() },
      reject: (error: Error) => { reject(error) },
      setAppearance: vi.fn<(input: PetPlayerAppearance) => Promise<void>>(() => preparing),
      play: vi.fn<PetPlayer['play']>(() => ({ accepted: true })),
      cancel: vi.fn<(commandId: string) => void>(),
      dispose: vi.fn<() => void>(),
    }
    players.push(player)
    return player
  } })
  return {
    container, api, players, mounted, unsubscribe, visibility,
    dispatch: (message: PetDesktopMessage) => { listener?.(message) },
  }
}
const cleanups: (() => void)[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function initialized() {
  const fixture = setup()
  cleanups.push(() => { fixture.mounted.dispose() })
  await flush()
  return fixture
}
async function activated(loaded = appearance()) {
  const fixture = await initialized()
  fixture.dispatch({ type: 'appearance', appearance: loaded })
  fixture.players[0]!.resolve()
  await flush()
  fixture.dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  return fixture
}

it('reports initial sleep and visibility facts in a legacy window without an owner epoch', async () => {
  const fixture = setup(false)
  cleanups.push(() => { fixture.mounted.dispose() })
  fixture.visibility.mockReturnValue(true)
  await flush()
  fixture.dispatch({ type: 'appearance', appearance: appearance() })
  fixture.players[0]!.resolve()
  await flush()
  fixture.dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  expect(fixture.api.report).toHaveBeenCalledWith({ type: 'sleep-state', generation: 1, sleeping: false })
  expect(fixture.api.report).toHaveBeenCalledWith({ type: 'visibility-state', generation: 1, visible: false })
})

function dispatchHud(dispatch: (message: PetDesktopMessage) => void, message: DesktopPetHudMessage): void {
  Reflect.apply(dispatch, undefined, [message])
}
function dispatchLocale(dispatch: (message: PetDesktopMessage) => void, message: DesktopPetLocaleMessage): void {
  Reflect.apply(dispatch, undefined, [message])
}

function openMenu(container: HTMLElement): void {
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}
function clickMenu(container: HTMLElement, selector: string): void {
  const element = container.querySelector<HTMLButtonElement>(selector)
  expect(element).not.toBeNull()
  element!.click()
}
const panel = (container: HTMLElement): HTMLElement => {
  const columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  return columns[columns.length - 1]!
}

function whisperRequestId(api: PetRendererApi): string {
  const events = vi.mocked(api.report).mock.calls.map(([event]) => event)
    .filter(event => event.type === 'whisper-request')
  expect(events).toHaveLength(1)
  const event = events[0]
  if (event === undefined || event.type !== 'whisper-request' || event.requestId.length === 0) throw new Error('whisper request id is missing')
  return event.requestId
}

it('omits unavailable display and reload controls while retaining stop', async () => {
  const { container } = await activated()
  openMenu(container)
  expect(container.querySelector('[data-pet-submenu="显示位置"]')).toBeNull()
  expect(container.querySelector('[data-pet-reload]')).toBeNull()
  expect(container.querySelector<HTMLButtonElement>('[data-pet-stop]')?.disabled).toBe(false)
})
it('requests a whisper once from the pet menu while the first request is pending', async () => {
  const { container, api } = await activated()
  openMenu(container)
  const button = container.querySelector<HTMLButtonElement>('[data-pet-whisper]')
  expect(button?.disabled).toBe(false)
  button?.click()
  whisperRequestId(api)
  openMenu(container)
  expect(container.querySelector<HTMLButtonElement>('[data-pet-whisper]')?.disabled).toBe(true)
  container.querySelector<HTMLButtonElement>('[data-pet-whisper]')?.click()
  whisperRequestId(api)
})

it('rejects a late whisper in the renderer after sleep begins, even after waking', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const requestId = whisperRequestId(api)
  openMenu(container); clickMenu(container, '[data-pet-sleep]')
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'sleep-state', generation: 1, sleeping: true }))
  const result: PetDesktopMessage = { type: 'notice', generation: 1, text: '迟到的碎碎念', identity: { petId: 'alpha', ownerEpoch: 'epoch-one' },
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 5000 } }
  dispatch(result)
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('迟到的碎碎念')
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
  expect(container.dataset.petSleepPhase).toBe('awake')
  dispatch(result)
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('迟到的碎碎念')
})

it('cancels a whisper when the actual document is hidden and does not restore its late result', async () => {
  const { container, api, dispatch, visibility } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const requestId = whisperRequestId(api)
  visibility.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'visibility-state', generation: 1, visible: false }))
  const result: PetDesktopMessage = { type: 'notice', generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' }, text: '隐藏后的结果',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 5000 } }
  dispatch(result)
  visibility.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  dispatch(result)
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('隐藏后的结果')
})

it('does not carry a whisper request into a replacement renderer generation', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const requestId = whisperRequestId(api)
  dispatch({ type: 'init', generation: 2, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } })
  dispatch({ type: 'notice', generation: 2, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' }, text: '旧请求',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 5000 } })
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('旧请求')
})

it('displays a matching whisper once, expires it, and suppresses results after hide is requested', async () => {
  const { container, api, dispatch } = await activated()
  vi.useFakeTimers()
  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const requestId = whisperRequestId(api)
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  dispatch({ type: 'notice', generation: 1, identity: { ...identity, petId: 'beta' }, text: '错误宠物',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 1000 } })
  dispatch({ type: 'notice', generation: 1, identity: { ...identity, ownerEpoch: 'old-epoch' }, text: '旧 owner',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 1000 } })
  dispatch({ type: 'notice', generation: 2, identity, text: '旧代次',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 1000 } })
  dispatch({ type: 'notice', generation: 1, identity, text: '已过期',
    whisper: { state: 'result', requestId, expiresAt: Date.now() - 1 } })
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('已过期')
  dispatch({ type: 'notice', generation: 1, identity, text: '<b>今天也一起加油</b>',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 1000 } })
  expect(container.querySelector('.pet-bubble')?.textContent).toBe('<b>今天也一起加油</b>')
  expect(container.querySelector('.pet-bubble b')).toBeNull()
  dispatch({ type: 'notice', generation: 1, identity, text: '重复结果',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 1000 } })
  expect(container.querySelector('.pet-bubble')?.textContent).toBe('<b>今天也一起加油</b>')
  vi.advanceTimersByTime(1001)
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('今天也一起加油')

  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const events = vi.mocked(api.report).mock.calls.map(([event]) => event)
    .filter(event => event.type === 'whisper-request')
  expect(events).toHaveLength(2)
  const second = events[1]
  if (second === undefined || second.type !== 'whisper-request') throw new Error('second whisper request id is missing')
  openMenu(container); clickMenu(container, '[data-pet-hide]')
  dispatch({ type: 'notice', generation: 1, identity, text: '隐藏后的迟到结果',
    whisper: { state: 'result', requestId: second.requestId, expiresAt: Date.now() + 1000 } })
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('隐藏后的迟到结果')
})

it('releases a failed whisper request so the user can retry from the menu', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const requestId = whisperRequestId(api)
  dispatch({ type: 'notice', generation: 1, text: '碎碎念暂不可用', identity: { petId: 'alpha', ownerEpoch: 'epoch-one' },
    whisper: { state: 'failed', requestId } })
  expect(container.querySelector('.pet-bubble')?.textContent).toBe('碎碎念暂不可用')
  openMenu(container)
  expect(container.querySelector<HTMLButtonElement>('[data-pet-whisper]')?.disabled).toBe(false)
})

it('displays a current automatic whisper without a manual request and rejects stale, hidden and duplicate results', async () => {
  const { container, api, dispatch, visibility } = await activated()
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  const send = (text: string, requestId: string, overrides: { generation?: number; expiresAt?: number; ownerEpoch?: string } = {}) => {
    dispatch({ type: 'notice', generation: overrides.generation ?? 1, text,
      identity: { ...identity, ownerEpoch: overrides.ownerEpoch ?? identity.ownerEpoch },
      whisper: { state: 'result', requestId, expiresAt: overrides.expiresAt ?? Date.now() + 5000, automatic: true } })
  }
  const bubble = container.querySelector('.pet-bubble')!
  send('过期气泡', 'expired', { expiresAt: Date.now() - 1 })
  send('旧租约气泡', 'old-owner', { ownerEpoch: 'old' })
  send('旧代次气泡', 'old-generation', { generation: 2 })
  visibility.mockReturnValue(true)
  send('隐藏气泡', 'hidden')
  visibility.mockReturnValue(false)
  send('隐藏后补发气泡', 'hidden')
  expect(bubble.textContent).toBe('')
  send('自动气泡', 'auto-1')
  expect(bubble.textContent).toBe('自动气泡')
  send('重复气泡', 'auto-1')
  expect(bubble.textContent).toBe('自动气泡')

  openMenu(container); clickMenu(container, '[data-pet-whisper]')
  const manualId = whisperRequestId(api)
  send('覆盖手动气泡', 'auto-2')
  expect(bubble.textContent).not.toBe('覆盖手动气泡')
  dispatch({ type: 'notice', generation: 1, text: '手动气泡', identity,
    whisper: { state: 'result', requestId: manualId, expiresAt: Date.now() + 5000 } })
  send('手动完成后补发气泡', 'auto-2')
  expect(bubble.textContent).toBe('手动气泡')

  openMenu(container); clickMenu(container, '[data-pet-sleep]')
  send('睡觉气泡', 'auto-3')
  expect(bubble.textContent).not.toBe('睡觉气泡')
})

it('subscribes before readiness and reports prepared only after the candidate player is ready', async () => {
  const { api, players, dispatch, container } = await initialized()
  expect(vi.mocked(api.subscribe).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.ready).mock.invocationCallOrder[0]!)
  dispatch({ type: 'appearance', appearance: appearance() })
  expect(players).toHaveLength(1)
  const selected = players[0]!.setAppearance.mock.calls[0]?.[0]
  expect(selected).toMatchObject({ id: 'dragon', appearanceRevision: 1 })
  expect(selected?.actions.find(action => action.name === 'wave')?.blob).toBeInstanceOf(Blob)
  expect(vi.mocked(api.report).mock.calls.filter(([event]) => event.type === 'prepared')).toHaveLength(0)
  players[0]!.resolve()
  await flush()
  expect(api.report).toHaveBeenCalledWith({ type: 'prepared', generation: 1, requestId: 'prepare-1', appearanceRevision: 1, ok: true })
  expect(container.querySelectorAll('[data-pet-shape="current"]')).toHaveLength(0)
  expect(container.querySelectorAll('[data-pet-shape="candidate"]')).toHaveLength(1)
  expect(vi.mocked(api.report).mock.calls.filter(([event]) => event.type === 'activated')).toHaveLength(0)
})

it('shows a decoded installed idle preview during full transfer and only activates the full shape', async () => {
  const { api, players, dispatch, container } = await initialized()
  const full = { ...appearance(), requestId: 'resume:1' }
  const { assets, ...header } = full
  const preview = { ...full, assets: [assets[0]!], catalog: { ...full.catalog, actions: [full.catalog.actions[0]!] } }
  dispatch({ type: 'appearance-preview', appearance: preview })
  expect(players).toHaveLength(1)
  expect(container.querySelector('[data-pet-shape="preview"]')).toBeNull()
  expect(players[0]!.setAppearance.mock.calls[0]?.[0].actions.map(item => item.name)).toEqual(['idle'])
  players[0]!.options.front.classList.add('is-front')
  players[0]!.resolve(); await flush()
  expect(container.querySelector('[data-pet-shape="preview"] .is-front')).toBeTruthy()
  expect(api.report.mock.calls.some(([event]) => event.type === 'prepared' || event.type === 'activated')).toBe(false)

  dispatch({ type: 'appearance-begin', appearance: header })
  expect(container.querySelector('[data-pet-shape="preview"] .is-front')).toBeTruthy()
  for (const asset of assets) dispatch({ type: 'appearance-asset', generation: 1, requestId: 'resume:1', appearanceRevision: 1, asset })
  dispatch({ type: 'appearance-finish', generation: 1, requestId: 'resume:1', appearanceRevision: 1 })
  players[1]!.resolve(); await flush()
  expect(container.querySelector('[data-pet-shape="preview"] .is-front')).toBeTruthy()
  dispatch({ type: 'activate', generation: 1, requestId: 'resume:1', appearanceRevision: 1 })
  expect(container.querySelector('[data-pet-shape="preview"]')).toBeNull()
  expect(container.querySelector('[data-pet-shape="current"]')).toBeTruthy()
  expect(players[0]!.dispose).toHaveBeenCalledOnce()
  expect(api.report).toHaveBeenCalledWith({ type: 'activated', generation: 1, requestId: 'resume:1', appearanceRevision: 1 })
  dispatch({ type: 'appearance-preview', appearance: preview })
  expect(players).toHaveLength(2)
})

it.each(['hide', 'generation'] as const)('disposes an installed idle preview when %s wins the decode race', async (event) => {
  const { players, dispatch, container, api } = await initialized()
  const base = appearance()
  dispatch({ type: 'appearance-preview', appearance: { ...base, requestId: 'resume:1', assets: [base.assets[0]!],
    catalog: { ...base.catalog, actions: [base.catalog.actions[0]!] } } })
  expect(players).toHaveLength(1)
  if (event === 'hide') dispatch({ type: 'visibility', visible: false })
  else dispatch({ type: 'init', generation: 2 })
  players[0]!.resolve(); await flush()
  expect(players[0]!.dispose).toHaveBeenCalledOnce()
  expect(container.querySelector('.pet-shape')).toBeNull()
  expect(api.report.mock.calls.some(([packet]) => packet.type === 'prepared' || packet.type === 'activated')).toBe(false)
})

it('disposes a failed candidate and retains the previous usable player and action menu', async () => {
  const { api, dispatch, players, container } = await activated()
  dispatch({ type: 'appearance', appearance: appearance(1, 2) })
  players[1]!.reject(new Error('decode-error C:/private/folder'))
  await flush()
  expect(players[1]!.dispose).toHaveBeenCalledTimes(1)
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'prepared',
    appearanceRevision: 2,
    ok: false,
    reason: 'media-prepare-failed' }))
  expect(container.textContent).not.toContain('C:/private')
  expect(container.querySelector('[data-pet-submenu="动作"]')).not.toBeNull()
})

it('releases a late old-generation candidate without preparing or committing it', async () => {
  const { api, dispatch, players, container } = await initialized()
  dispatch({ type: 'appearance', appearance: appearance() })
  dispatch({ type: 'init', generation: 2 })
  players[0]!.resolve()
  await flush()
  expect(players[0]!.dispose).toHaveBeenCalledTimes(1)
  expect(vi.mocked(api.report).mock.calls.filter(([event]) => event.type === 'prepared')).toHaveLength(0)
  expect(container.querySelector('[data-pet-shape="current"]')).toBeNull()
})

it('retains the visible old form across init when the next generation candidate fails', async () => {
  const { dispatch, players, container } = await activated()
  dispatch({ type: 'init', generation: 2 })
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  dispatch({ type: 'appearance', appearance: appearance(2, 2) })
  players[1]!.reject(new Error('decode-error'))
  await flush()
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  expect(container.querySelectorAll('[data-pet-shape="current"]')).toHaveLength(1)
  dispatch(play())
  expect(players[0]!.play).not.toHaveBeenCalled()
})

it('maps actual player receipts to the full Host identity and sends stop to the current command', async () => {
  const { api, dispatch, players } = await activated()
  dispatch(play())
  const player = players[0]!
  expect(player.play).toHaveBeenCalledWith({ commandId: 'c1',
    appearanceId: 'dragon',
    appearanceVersion: 'v1',
    appearanceRevision: 1,
    rendererGeneration: 1,
    name: 'wave' })
  const receipt: PetPlayerReceipt = { commandId: 'c1',
    appearanceId: 'dragon',
    appearanceVersion: 'v1',
    appearanceRevision: 1,
    rendererGeneration: 1,
    name: 'wave',
    status: 'playing' }
  player.options.onReceipt(receipt)
  expect(api.report).toHaveBeenCalledWith({ type: 'receipt', generation: 1, report: { ...identity(), status: 'playing' } })
  dispatch({ type: 'command', command: { kind: 'stop', generation: 1, commandId: 'c1' } })
  expect(player.cancel).toHaveBeenCalledWith('c1')
  player.options.onReceipt({ ...receipt, status: 'cancelled' })
  player.options.onReceipt({ ...receipt, status: 'ended' })
  expect(vi.mocked(api.report).mock.calls.filter(([event]) => event.type === 'receipt')).toHaveLength(2)
})

it('reports busy rejection as failed without inventing playing or completion', async () => {
  const { api, dispatch, players } = await activated()
  players[0]!.play.mockReturnValue({ accepted: false, reason: 'busy' })
  dispatch(play())
  expect(api.report).toHaveBeenCalledWith({ type: 'receipt', generation: 1, report: { ...identity(), status: 'failed', reason: 'busy' } })
})

it('sends bounded user controls as intents and does not access a microphone', async () => {
  const { api, container } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="点击回应"]')
  container.querySelector<HTMLButtonElement>('[data-action="wave"]')!.click()
  container.querySelector<HTMLButtonElement>('[data-pet-stop]')!.click()
  container.querySelector<HTMLButtonElement>('[data-pet-hide]')!.click()
  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '你好'
  container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  expect(api.report).toHaveBeenCalledWith({ type: 'action-request', generation: 1, name: 'wave' })
  expect(api.report).toHaveBeenCalledWith({ type: 'stop-request', generation: 1 })
  expect(api.report).toHaveBeenCalledWith({ type: 'hide-request', generation: 1 })
  const callRequest = api.report.mock.calls.find(([event]) => event.type === 'call-request')?.[0]
  const inputRequest = api.report.mock.calls.find(([event]) => event.type === 'input-request')?.[0]
  expect(callRequest).toMatchObject({ type: 'call-request', generation: 1 })
  expect(typeof (callRequest && 'requestId' in callRequest ? callRequest.requestId : undefined)).toBe('string')
  expect(inputRequest).toMatchObject({ type: 'input-request', generation: 1, text: '你好' })
  expect(typeof (inputRequest && 'requestId' in inputRequest ? inputRequest.requestId : undefined)).toBe('string')
})

it('releases pointer occupation and unsubscribes once on disposal, ignoring late callbacks', async () => {
  const { mounted, api, unsubscribe, players, container } = await activated()
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, screenX: 30, screenY: 40, button: 0 }))
  expect(api.input).toHaveBeenCalledWith(1, expect.objectContaining({ interactive: true, dragging: false }))
  window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, screenX: 46, screenY: 50, buttons: 1 }))
  expect(api.input).toHaveBeenCalledWith(1, expect.objectContaining({ interactive: true, dragging: true }))
  mounted.dispose()
  mounted.dispose()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(players[0]!.dispose).toHaveBeenCalledTimes(1)
  expect(api.input).toHaveBeenLastCalledWith(1, { interactive: false, dragging: false, menuOpen: false })
  expect(container.childElementCount).toBe(0)
})

it('renders matching notices as text and ignores old-generation notice content', async () => {
  const { dispatch, container } = await activated()
  dispatch({ type: 'notice', generation: 1, text: '<img src=x onerror=alert(1)>无法执行此动作' })
  expect(container.querySelector('[role="status"]')!.textContent).toBe('<img src=x onerror=alert(1)>无法执行此动作')
  expect(container.querySelector('[role="status"] img')).toBeNull()
  dispatch({ type: 'init', generation: 2 })
  dispatch({ type: 'notice', generation: 2, text: '当前代提示' })
  dispatch({ type: 'notice', generation: 1, text: '旧代提示' })
  expect(container.querySelector('[role="status"]')!.textContent).toBe('当前代提示')
})

it('releases drag occupancy when the next pointer move shows a missed pointerup', async () => {
  const { api, container } = await activated()
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('pointerdown',
    { bubbles: true,
      screenX: 30,
      screenY: 40,
      button: 0,
      buttons: 1 }))
  window.dispatchEvent(new MouseEvent('pointermove', { screenX: 80, screenY: 80, buttons: 1 }))
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ interactive: true, dragging: true, menuOpen: false }))
  window.dispatchEvent(new MouseEvent('pointermove', { screenX: 90, screenY: 90, buttons: 0 }))
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ interactive: true, dragging: false, menuOpen: false }))
})

it('keeps A visible and B hidden after preparation, activating B only on an exact Host commit', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  document.head.append(style)
  cleanups.push(() => { style.remove() })
  const { api, dispatch, players, container } = await activated()
  const oldLayer = container.querySelector<HTMLElement>('[data-pet-shape="current"]')!
  dispatch({ type: 'appearance', appearance: appearance(1, 2) })
  players[1]!.resolve()
  await flush()
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  expect(container.querySelector('[data-pet-shape="current"]')).toBe(oldLayer)
  expect(getComputedStyle(container.querySelector('[data-pet-shape="candidate"]')!).opacity).toBe('0')
  expect(getComputedStyle(oldLayer).opacity).toBe('1')
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
  expect(players[0]!.dispose).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[data-pet-shape="current"]')).not.toBe(oldLayer)
  expect(container.querySelectorAll('[data-pet-shape="current"]')).toHaveLength(1)
  expect(container.querySelector('[data-pet-shape="candidate"]')).toBeNull()
  expect(api.report).toHaveBeenCalledWith({ type: 'activated', generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
})

it('discards a prepared B after Host save failure while retaining A and rejecting late activation', async () => {
  const { dispatch, players, container } = await activated()
  const oldLayer = container.querySelector('[data-pet-shape="current"]')
  dispatch({ type: 'appearance', appearance: appearance(1, 2) })
  players[1]!.resolve()
  await flush()
  dispatch({ type: 'discard', generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
  expect(players[1]!.dispose).toHaveBeenCalledTimes(1)
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  expect(container.querySelector('[data-pet-shape="current"]')).toBe(oldLayer)
  expect(container.querySelector('[data-pet-shape="candidate"]')).toBeNull()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
  expect(container.querySelector('[data-pet-shape="current"]')).toBe(oldLayer)
})

it('ignores premature and mismatched decisions without operating on a newer candidate', async () => {
  const { dispatch, players, container, api } = await activated()
  dispatch({ type: 'init', generation: 2 })
  dispatch({ type: 'appearance', appearance: appearance(2, 2) })
  dispatch({ type: 'activate', generation: 2, requestId: 'prepare-2', appearanceRevision: 2 })
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  players[1]!.resolve()
  await flush()
  for (const type of ['activate', 'discard'] as const) {
    for (const mismatch of [{ generation: 1 }, { requestId: 'old-request' }, { appearanceRevision: 1 }]) {
      dispatch({ type, generation: 2, requestId: 'prepare-2', appearanceRevision: 2, ...mismatch })
    }
  }
  expect(players[0]!.dispose).not.toHaveBeenCalled()
  expect(players[1]!.dispose).not.toHaveBeenCalled()
  expect(container.querySelector('[data-pet-shape="candidate"]')).not.toBeNull()
  expect(vi.mocked(api.report).mock.calls.filter(([event]) => event.type === 'activated')).toHaveLength(1)
})

it('executes B commands only after B activation and preserves the full committed revision', async () => {
  const { dispatch, players, api } = await activated()
  dispatch({ type: 'appearance', appearance: appearance(1, 2) })
  players[1]!.resolve()
  await flush()
  const message: PetDesktopMessage = { type: 'command',
    command: { kind: 'play',
      generation: 1,
      identity: { ...identity(),
        appearanceRevision: 2 },
      appearanceId: 'dragon',
      appearanceVersion: 'v1',
      name: 'wave' } }
  dispatch(message)
  expect(players[1]!.play).not.toHaveBeenCalled()
  expect(api.report).toHaveBeenCalledWith({ type: 'receipt',
    generation: 1,
    report: { ...identity(),
      appearanceRevision: 2,
      status: 'failed',
      reason: 'stale-appearance' } })
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
  dispatch(message)
  expect(players[1]!.play).toHaveBeenCalledWith(expect.objectContaining({ appearanceRevision: 2 }))
})

it('treats a non-moving press as a click reaction instead of the drag branch', async () => {
  const { container, players } = await activated()
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  await flush()
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'wave')).toBe(true)
})

it('does not turn a real drag release into a click reaction', async () => {
  const { container, players } = await activated()
  const body = container.querySelector('[data-pet-body]')!
  players[0]!.play.mockClear()
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  container.ownerDocument.defaultView!.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, screenX: 90, screenY: 80, buttons: 1 }))
  container.ownerDocument.defaultView!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, screenX: 90, screenY: 80, button: 0 }))
  await flush()
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'wave')).toBe(false)
})

it('groups consumer-safe configured memes into semantic submenus and omits crude entries', async () => {
  const { container } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="配图"]')
  clickMenu(container, '[data-pet-submenu="日常表情"]')
  const names = [...panel(container).querySelectorAll<HTMLButtonElement>('[data-pet-meme]')].map(item => item.dataset.petMeme)
  expect(names).toHaveLength(11)
  expect(names[0]).toBe('吃白饭的大肥鱼')
  expect(names[10]).toBe('Ciallo')
  clickMenu(panel(container), '[data-pet-menu-back]')
  clickMenu(container, '[data-pet-submenu="趣味玩梗"]')
  const memes = [...panel(container).querySelectorAll<HTMLButtonElement>('[data-pet-meme]')].map(item => item.dataset.petMeme)
  expect(memes).toHaveLength(9)
  expect(memes[0]).toBe('大的要来啦')
  expect(memes[8]).toBe('大师这个区是什么意思')
  const combined = new Set([...names, ...memes])
  expect(combined.size).toBe(20)
  for (const hidden of ['大烧货', '就骚了怎么滴吧', '完蛋了把黄油删了', '鱼片有资源吗', '除了调情没啥用', '要不直接骂他', '死掉了']) {
    expect(combined.has(hidden)).toBe(false)
  }
})

it('requests the chosen image and shows it only with its matching whisper result', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="配图"]')
  clickMenu(container, '[data-pet-submenu="日常表情"]')
  const selected = panel(container).querySelector<HTMLButtonElement>('[data-pet-meme]')!
  const name = selected.dataset.petMeme!
  selected.click()
  const requestId = whisperRequestId(api)
  expect(api.report).toHaveBeenCalledWith({ type: 'whisper-request', generation: 1, requestId, imageName: name })
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  expect(bubble.querySelector('.pet-bubble-img')).toBeNull()
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  dispatch({ type: 'notice', generation: 1, identity, text: 'wrong',
    whisper: { state: 'result', requestId: 'other', expiresAt: Date.now() + 5000 } })
  expect(bubble.querySelector('.pet-bubble-img')).toBeNull()
  dispatch({ type: 'notice', generation: 1, identity, text: '<b>配图的话</b>',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 5000 } })
  expect(bubble.querySelector<HTMLImageElement>('.pet-bubble-img')?.getAttribute('src'))
    .toBe(PET_MEMES.find(item => item.name === name)?.url)
  expect(bubble.querySelector('.pet-bubble-caption')?.textContent).toBe('<b>配图的话</b>')
  expect(bubble.querySelector('b')).toBeNull()
})

it('rejects a selected image result after its request fails', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-submenu="配图"]')
  clickMenu(container, '[data-pet-submenu="趣味玩梗"]')
  panel(container).querySelector<HTMLButtonElement>('[data-pet-meme]')!.click()
  const requestId = whisperRequestId(api)
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  dispatch({ type: 'notice', generation: 1, identity, text: '失败', whisper: { state: 'failed', requestId } })
  dispatch({ type: 'notice', generation: 1, identity, text: '迟到',
    whisper: { state: 'result', requestId, expiresAt: Date.now() + 5000 } })
  expect(container.querySelector('.pet-bubble')?.textContent).not.toContain('迟到')
  expect(container.querySelector('.pet-bubble-img')).toBeNull()
})

it('opens and switches submenu branches on pointer hover', async () => {
  const { container } = await activated()
  openMenu(container)
  container.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 10 }))
  expect(container.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  container.querySelector('[data-pet-submenu="待机"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 20 }))
  expect(container.querySelector('[data-action="idle"]')).not.toBeNull()
  container.querySelector('[data-pet-submenu="点击回应"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 30 }))
  expect(container.querySelector('[data-action="idle"]')).toBeNull()
  expect(container.querySelector('[data-action="wave"]')).not.toBeNull()
  expect(container.querySelector('.pet-submenu-arrow')).toBeNull()
})

it('keeps navigation and focus while switching branches and hovering a leaf', async () => {
  const { container } = await activated()
  openMenu(container)
  const action = container.querySelector<HTMLButtonElement>('[data-pet-submenu="动作"]')!
  action.focus()
  action.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  const back = container.querySelector<HTMLButtonElement>('[data-pet-menu-back]')!
  expect(back.textContent).not.toContain('‹')
  expect(back.textContent).toContain('返回')
  expect(document.activeElement).toBe(action)
  const root = container.querySelector<HTMLElement>('.pet-menu-column')!
  root.scrollTop = 37
  container.querySelector('[data-pet-submenu="配图"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 40 }))
  expect(container.querySelector<HTMLElement>('.pet-menu-column')!.scrollTop).toBe(37)
  expect(document.activeElement).toBe(action)
  container.querySelector('[data-pet-balance]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 50 }))
  expect(container.querySelectorAll('.pet-menu-column')).toHaveLength(1)
  expect(container.querySelector<HTMLElement>('.pet-menu-column')!.scrollTop).toBe(37)
  expect(document.activeElement).toBe(action)
})

it('drills through the action categories and returns to the menu root', async () => {
  const { container, api } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  expect(container.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  expect(container.querySelector('[data-pet-submenu="点击回应"]')).not.toBeNull()
  clickMenu(container, '[data-pet-submenu="点击回应"]')
  clickMenu(container, '[data-action="wave"]')
  expect(api.report).toHaveBeenCalledWith({ type: 'action-request', generation: 1, name: 'wave' })
  expect(container.querySelector<HTMLDetailsElement>('.pet-menu')!.open).toBe(false)
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="待机"]')
  clickMenu(panel(container), '[data-pet-menu-back]')
  expect(container.querySelector('[data-pet-submenu="点击回应"]')).not.toBeNull()
  clickMenu(panel(container), '[data-pet-menu-back]')
  expect(container.querySelector('[data-pet-submenu="动作"]')).not.toBeNull()
})

it('returns from the clicked ancestor column and closes its descendant columns', async () => {
  const { container } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="待机"]')
  const columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(columns).toHaveLength(3)
  clickMenu(columns[1]!, '[data-pet-menu-back]')
  expect(container.querySelectorAll('.pet-menu-column')).toHaveLength(1)
  expect(panel(container).querySelector('[data-pet-submenu="动作"]')).not.toBeNull()
  expect(container.querySelector('[data-action="idle"]')).toBeNull()
})

it('keeps one child column when a previously opened branch is clicked again', async () => {
  const { container } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="动作"]')
  let columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(columns).toHaveLength(2)
  expect(columns[1]!.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  clickMenu(container, '[data-pet-submenu="待机"]')
  clickMenu(container, '[data-pet-submenu="动作"]')
  columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(columns).toHaveLength(2)
  expect(columns[1]!.querySelector('[data-pet-submenu="点击回应"]')).not.toBeNull()
  clickMenu(container, '[data-pet-submenu="配图"]')
  columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(columns).toHaveLength(2)
  expect(columns[1]!.querySelector('[data-pet-submenu="日常表情"]')).not.toBeNull()
})

it('does not start a queued local move while a Host action is playing', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.9)
  const { container, dispatch, players, api } = await initialized()
  const base = appearance()
  const selected: PetDesktopAppearance = { ...base, catalog: { ...base.catalog, actions: [
    ...base.catalog.actions,
    { name: 'walk', role: 'action', pool: 'move',
      movement: { minDist: 60, maxDist: 240, margin: 20, leadSec: 2, tailSec: 2 } },
  ] } }
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1366, height: 768 },
    workArea: { x: 0, y: 0, width: 1366, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 500, y: 200, width: 240, height: 240 },
    viewport: { x: 0, y: 0, width: 1366, height: 768 },
  } })
  dispatch({ type: 'command', command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 100, action: 0 } } })
  dispatch({ type: 'appearance', appearance: selected })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  let hostPlaying = true
  players[0]!.play.mockImplementation(command => command.local && hostPlaying
    ? { accepted: false, reason: 'busy' } : { accepted: true })
  dispatch(play())
  const hostCommand = players[0]!.play.mock.calls.at(-1)![0]
  players[0]!.options.onReceipt({ ...hostCommand, status: 'playing' })
  const receipts = api.report.mock.calls.filter(([event]) => event.type === 'receipt')
  expect(receipts).toHaveLength(1)
  vi.advanceTimersByTime(8500)
  expect(container.dataset.petMotion ?? 'idle').toBe('idle')
  expect(api.report.mock.calls.filter(([event]) => event.type === 'receipt')).toEqual(receipts)
  hostPlaying = false
  players[0]!.options.onReceipt({ ...hostCommand, status: 'ended' })
  players[0]!.options.onReceipt({ ...lastLocalCommand(players), status: 'playing' })
  vi.advanceTimersByTime(8500)
  expect(container.dataset.petMotion).toBe('move')
  expect(api.report.mock.calls.filter(([event]) => event.type === 'receipt')).toHaveLength(2)
})

it('does not move when a scheduled local movement is rejected', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.9)
  const { container, dispatch, players } = await initialized()
  const base = appearance()
  const selected: PetDesktopAppearance = { ...base, catalog: { ...base.catalog, actions: [
    ...base.catalog.actions,
    { name: 'walk', role: 'action', pool: 'move',
      movement: { minDist: 60, maxDist: 240, margin: 20, leadSec: 2, tailSec: 2 } },
  ] } }
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1366, height: 768 },
    workArea: { x: 0, y: 0, width: 1366, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 500, y: 200, width: 240, height: 240 },
    viewport: { x: 0, y: 0, width: 1366, height: 768 },
  } })
  dispatch({ type: 'command', command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 100, action: 0 } } })
  dispatch({ type: 'appearance', appearance: selected })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  players[0]!.play.mockReturnValue({ accepted: false, reason: 'busy' })
  vi.advanceTimersByTime(8500)
  expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'walk' }), { local: true, loop: false })
  expect(container.dataset.petMotion ?? 'idle').toBe('idle')
})

it('rests in a looping idle between weighted random draws even with an all-action profile', async () => {
  vi.useFakeTimers()
  const { container, dispatch, players } = await initialized()
  const rich = appearance()
  rich.catalog = { ...rich.catalog, actions: [...rich.catalog.actions, { name: 'dance', role: 'action', pool: 'category', category: 'play' }] }
  const behavior = homeBehavior()
  dispatch({ type: 'command', command: { ...behavior, frequency: { idle: 0, turn: 0, move: 0, action: 100 } } })
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  const player = players[0]!
  vi.advanceTimersByTime(8499)
  expect(player.play).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  const dance = lastLocalCommand(players)
  expect(dance.name).toBe('dance')
  player.options.onReceipt({ ...dance, status: 'ended' })
  expect(player.play.mock.calls.at(-1)).toEqual([expect.objectContaining({ name: 'idle' }), { local: true, loop: true }])
  const idle = lastLocalCommand(players)
  vi.advanceTimersByTime(6500)
  expect(lastLocalCommand(players)).toBe(idle)
  player.options.onReceipt({ ...idle, status: 'playing' })
  vi.advanceTimersByTime(8499)
  expect(container.dataset.petAction).toBe('idle')
  vi.advanceTimersByTime(1)
  expect(lastLocalCommand(players).name).toBe('dance')
})

it('keeps the ambient schedule alive after a chat composer stays open past the dwell timer', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.9)
  const rich = appearance()
  rich.catalog = { ...rich.catalog, actions: [...rich.catalog.actions, { name: 'dance', role: 'action', pool: 'category', category: 'play' }] }
  const { container, dispatch, players } = await activated(rich)
  dispatch({ type: 'command', command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 0, action: 100 } } })
  const player = players[0]!
  vi.advanceTimersByTime(8500)
  const dance = lastLocalCommand(players)
  expect(dance.name).toBe('dance')
  player.options.onReceipt({ ...dance, status: 'ended' })
  const idle = lastLocalCommand(players)
  expect(player.play.mock.calls.at(-1)).toEqual([expect.objectContaining({ name: 'idle' }), { local: true, loop: true }])
  player.options.onReceipt({ ...idle, status: 'playing' })

  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(false)
  vi.advanceTimersByTime(20_000)
  expect(lastLocalCommand(players)).toBe(idle)

  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(true)
  vi.advanceTimersByTime(2_000)
  expect(lastLocalCommand(players).name).toBe('dance')
})

it('retries the scheduled ambient action after a transient player rejection instead of dropping the dwell chain', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.9)
  const rich = appearance()
  rich.catalog = { ...rich.catalog, actions: [...rich.catalog.actions, { name: 'dance', role: 'action', pool: 'category', category: 'play' }] }
  const { dispatch, players } = await activated(rich)
  dispatch({ type: 'command', command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 0, action: 100 } } })
  const player = players[0]!
  player.play.mockReturnValueOnce({ accepted: false, reason: 'busy' })
  vi.advanceTimersByTime(8500)
  expect(player.play).toHaveBeenCalledTimes(1)
  expect(player.play.mock.calls[0]![0].name).toBe('dance')
  vi.advanceTimersByTime(1_500)
  expect(player.play).toHaveBeenCalledTimes(2)
  expect(lastLocalCommand(players).name).toBe('dance')
})

it.each(['click', 'work', 'speech'] as const)('lets %s interrupt idle immediately and keeps the dwell timer from replacing it', async (event) => {
  vi.useFakeTimers()
  const { container, dispatch, players } = await activated()
  dispatch({ type: 'command', command: homeBehavior() })
  vi.advanceTimersByTime(8500)
  const idle = lastLocalCommand(players)
  expect(idle.name).toBe('idle')
  expect(players[0]!.play.mock.calls.at(-1)?.[1]).toEqual({ local: true, loop: true })
  players[0]!.options.onReceipt({ ...idle, status: 'playing' })
  if (event === 'click') container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
  else if (event === 'work') dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'thinking' } })
  else dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
  const reaction = lastLocalCommand(players)
  expect(reaction.name).toBe(event === 'click' ? 'wave' : 'talk')
  expect(players[0]!.cancel).not.toHaveBeenCalled()
  vi.advanceTimersByTime(8500)
  expect(lastLocalCommand(players)).toBe(reaction)
})

it('shows the pooled and categorized action groups from the catalog', async () => {
  const { container, dispatch, players } = await initialized()
  const rich: PetDesktopAppearance = {
    ...appearance(),
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'wave', role: 'action', pool: 'click' },
        { name: 'turn-left', role: 'action', pool: 'turn' },
        { name: 'drag-loop', role: 'action', pool: 'drag' },
        { name: 'walk', role: 'action', pool: 'move' },
        { name: '小动作A', role: 'action', pool: 'category', category: '小动作' },
        { name: '玩耍A', role: 'action', pool: 'category', category: '玩耍' },
        { name: '吃什么A', role: 'action', pool: 'category', category: '吃什么' },
        { name: '时节A', role: 'action', pool: 'category', category: '时节' },
        { name: '文字A', role: 'action', pool: 'category', category: '文字' },
        { name: '余额A', role: 'action', pool: 'event', category: 'balance' },
        { name: '碎碎念A', role: 'action', pool: 'event', category: 'whisper' },
        { name: '工作A', role: 'action', pool: 'event', category: 'workStatus' },
      ],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: { 小动作: 1, 玩耍: 1, 吃什么: 1, 时节: 1, 文字: 1 } },
    },
  }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  for (const label of ['待机', '转向', '拖拽', '点击回应', '移动',
    '小动作', '玩耍', '吃什么', '时节', '文字', '余额档位', '碎碎念', '工作状态']) {
    expect(container.querySelector(`[data-pet-submenu="${label}"]`)).not.toBeNull()
  }
})

it('offers catalog categories and events omitted from scheduler weights in asset order', async () => {
  const { container, dispatch, players, api } = await initialized()
  const rich: PetDesktopAppearance = {
    ...appearance(),
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'extra-1', role: 'action', pool: 'category', category: '额外分类' },
        { name: 'extra-2', role: 'action', pool: 'category', category: '额外分类' },
        { name: 'event-1', role: 'action', pool: 'event', category: 'custom' },
        { name: 'event-2', role: 'action', pool: 'event', category: 'custom' },
      ],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    },
  }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="额外分类"]')
  expect([...container.querySelectorAll<HTMLElement>('[data-action]')].map(item => item.dataset.action))
    .toEqual(['extra-1', 'extra-2'])
  clickMenu(panel(container), '[data-pet-menu-back]')
  clickMenu(container, '[data-pet-submenu="custom"]')
  expect([...container.querySelectorAll<HTMLElement>('[data-action]')].map(item => item.dataset.action))
    .toEqual(['event-1', 'event-2'])
  clickMenu(container, '[data-action="event-2"]')
  expect(api.report).toHaveBeenCalledWith({ type: 'action-request', generation: 1, name: 'event-2' })
})

it('offers all baifan actions for manual playback in catalog order', async () => {
  const { container, dispatch, players, api } = await initialized()
  const names = ['开心小跑', '侧身急躁跑', '期待开饭', '吃饭·碗饭', '吃饭团']
  const rich: PetDesktopAppearance = {
    ...appearance(),
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        ...names.map(name => ({ name, role: 'action' as const, pool: 'baifan' as const })),
      ],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    },
  }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="吃白饭"]')
  expect([...container.querySelectorAll<HTMLElement>('[data-action]')].map(item => item.dataset.action)).toEqual(names)
  clickMenu(container, '[data-action="吃饭团"]')
  expect(api.report).toHaveBeenCalledWith({ type: 'action-request', generation: 1, name: '吃饭团' })
})

const sleep = async (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate: () => boolean, timeout = 2500): Promise<void> => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('condition not met before timeout')
    await sleep(20)
  }
}
const singleScreen = {
  type: 'displays' as const,
  displays: [{ bounds: { x: 0, y: 0, width: 800, height: 300 }, workArea: { x: 0, y: 0, width: 800, height: 280 } }],
}
const pointer = (type: string, x: number, y: number, buttons: number): MouseEvent =>
  new MouseEvent(type, { bubbles: true, screenX: x, screenY: y, button: 0, buttons })
function dragAppearance(): PetDesktopAppearance {
  const base = appearance()
  return { ...base, assets: [...base.assets, { ...base.assets[1]!, name: 'drag' }],
    catalog: { ...base.catalog, actions: [...base.catalog.actions, { name: 'drag', role: 'action', pool: 'drag' }] } }
}
const dragTo = async (container: HTMLElement, fromX: number, fromY: number, toX: number, toY: number, pause = 30): Promise<void> => {
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', fromX, fromY, 1))
  await sleep(pause)
  window.dispatchEvent(pointer('pointermove', (fromX + toX) / 2, (fromY + toY) / 2, 1))
  await sleep(pause)
  window.dispatchEvent(pointer('pointermove', toX, toY, 1))
  await sleep(pause)
  window.dispatchEvent(pointer('pointerup', toX, toY, 0))
}

it('requires the 5px threshold before entering drag motion or switching the drag animation', async () => {
  const { container, dispatch } = await activated()
  dispatch(singleScreen)
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', 40, 50, 1))
  window.dispatchEvent(pointer('pointermove', 43, 52, 1))
  expect(container.dataset.petMotion).toBe('idle')
  expect(apiMotion(container).dragging).toBe(false)
  window.dispatchEvent(pointer('pointermove', 60, 70, 1))
  expect(container.dataset.petMotion).toBe('drag')
  expect(apiMotion(container).dragging).toBe(true)
  window.dispatchEvent(pointer('pointerup', 60, 70, 0))
})

async function activatePositionedDrag(force: number) {
  vi.useFakeTimers()
  const fixture = await activated(dragAppearance())
  fixture.dispatch(singleScreen)
  fixture.dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 100, y: 60, width: 160, height: 160 }, viewport: singleScreen.displays[0]!.workArea,
  } })
  const behavior = homeBehavior()
  fixture.dispatch({ type: 'command', command: { ...behavior, physics: { ...behavior.physics, force } } })
  vi.advanceTimersToNextFrame()
  fixture.api.move.mockClear()
  return fixture
}

it.each([0, 1, 100])('follows the latest drag target without stalling or overshoot at force %d', async (force) => {
  const { container, api } = await activatePositionedDrag(force)
  container.querySelector('[data-pet-body]')!.dispatchEvent(pointer('pointerdown', 140, 100, 1))
  window.dispatchEvent(pointer('pointermove', 170, 112, 1))
  window.dispatchEvent(pointer('pointermove', 220, 130, 1))
  expect(api.move).not.toHaveBeenCalled()

  vi.advanceTimersToNextFrame()
  await flush()
  expect(api.move).toHaveBeenCalledTimes(1)
  const first = api.move.mock.calls[0]![1]
  expect(first.x).toBeGreaterThan(100)
  expect(first.x).toBeLessThanOrEqual(180)
  expect(first.y).toBeGreaterThan(60)
  expect(first.y).toBeLessThanOrEqual(90)
  if (force === 0) expect(first.x).toBeLessThan(180)
  if (force === 100) expect(first.x).toBe(180)

  for (let frame = 1; frame < 6; frame++) { vi.advanceTimersToNextFrame(); await flush() }
  if (force === 1) expect(api.move.mock.lastCall![1].x).toBeGreaterThanOrEqual(176)
  for (let frame = 6; frame < 20; frame++) { vi.advanceTimersToNextFrame(); await flush() }

  let previous = { x: 100, y: 60 }
  for (const [, position, moveOpts] of api.move.mock.calls) {
    expect(position.x).toBeGreaterThanOrEqual(previous.x)
    expect(position.y).toBeGreaterThanOrEqual(previous.y)
    expect(position.x).toBeLessThanOrEqual(180)
    expect(position.y).toBeLessThanOrEqual(90)
    // While the mouse button stays held, every drag move stays transient (zero mid-drag disk/layout commits)
    expect(moveOpts).toEqual({ transient: true })
    previous = position
  }
  expect(api.move).toHaveBeenLastCalledWith(1, { x: 180, y: 90, width: 160, height: 160 }, { transient: true })
  const count = api.move.mock.calls.length
  vi.advanceTimersToNextFrame()
  await flush()
  expect(api.move).toHaveBeenCalledTimes(count)
  window.dispatchEvent(pointer('pointercancel', 220, 130, 0))
  await flush()
  expect(api.move).toHaveBeenLastCalledWith(1, { x: 180, y: 90, width: 160, height: 160 })
})

it.each(['pointerup', 'pointercancel'] as const)('settles an accepted drag before the next frame on %s', async (event) => {
  const { container, api } = await activatePositionedDrag(0)
  container.querySelector('[data-pet-body]')!.dispatchEvent(pointer('pointerdown', 140, 100, 1))
  window.dispatchEvent(pointer('pointermove', 220, 130, 1))
  expect(api.move).not.toHaveBeenCalled()

  window.dispatchEvent(pointer(event, 220, 130, 0))
  if (event === 'pointerup') {
    expect(api.move).toHaveBeenCalledExactlyOnceWith(1, { x: 180, y: 90, width: 160, height: 160 })
  } else expect(api.move).not.toHaveBeenCalled()
  expect(container.dataset.petMotion).toBe('idle')

  vi.advanceTimersToNextFrame()
  expect(api.move).toHaveBeenCalledTimes(event === 'pointerup' ? 1 : 0)
})

it('keeps a dragged pet inside the starting monitor when screen lock is enabled', async () => {
  const { container, dispatch, api } = await activated(dragAppearance())
  const area = { x: 0, y: 0, width: 400, height: 320 }
  dispatch({ type: 'displays', displays: [
    { bounds: area, workArea: area },
    { bounds: { ...area, x: 400 }, workArea: { ...area, x: 400 } },
  ] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 140, y: 100, width: 160, height: 160 }, viewport: { ...area, width: 800 },
  } })
  const base = homeBehavior()
  dispatch({ type: 'command', command: { ...base, switches: { ...base.switches, lockScreen: true } } })
  container.querySelector('[data-pet-body]')?.dispatchEvent(pointer('pointerdown', 220, 160, 1))
  window.dispatchEvent(pointer('pointermove', 790, 160, 1))
  await sleep(140)
  const placements = api.move.mock.calls.map(([, bounds]) => bounds)
  expect(placements.length).toBeGreaterThan(0)
  expect(placements.every(bounds => bounds.x + bounds.width <= area.width)).toBe(true)
  window.dispatchEvent(pointer('pointercancel', 790, 160, 0))
})

it('places a slow drag without starting flight and ignores the click that follows', async () => {
  const { container, dispatch, players } = await activated()
  dispatch(singleScreen)
  players[0]!.play.mockClear()
  await dragTo(container, 40, 50, 90, 80, 160)
  await sleep(60)
  expect(container.dataset.petMotion).toBe('idle')
  expect(apiMotion(container).kind).toBe('idle')
  players[0]!.play.mockClear()
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click',
    { bubbles: true, screenX: 90, screenY: 80, button: 0 }))
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'wave')).toBe(false)
})

it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'missed-button-release'] as const)(
  'stops the active drag clip and returns to looping idle on %s without waiting for media to end', async (release) => {
    vi.useFakeTimers()
    const { container, dispatch, players } = await activated(dragAppearance())
    dispatch(singleScreen)
    vi.advanceTimersByTime(1000)
    const body = container.querySelector('[data-pet-body]')!
    body.dispatchEvent(pointer('pointerdown', 40, 50, 1))
    window.dispatchEvent(pointer('pointermove', 65, 70, 1))
    const player = players[0]!
    const held = lastLocalCommand(players)
    expect(held.name).toBe('drag')
    player.options.onReceipt({ ...held, status: 'playing' })
    vi.advanceTimersByTime(240)

    const target = release === 'lostpointercapture' ? body : window
    target.dispatchEvent(pointer(release === 'missed-button-release' ? 'pointermove' : release, 65, 70, 0))
    body.dispatchEvent(pointer('pointerleave', 140, 110, 0))
    expect(container.dataset.petMotion).toBe('idle')
    expect(player.cancel).toHaveBeenCalledExactlyOnceWith(held.commandId)
    expect(player.play.mock.calls.at(-1)).toEqual([expect.objectContaining({ name: 'idle' }), { local: true, loop: true }])
    player.options.onReceipt({ ...held, status: 'ended' })
    expect(lastLocalCommand(players).name).toBe('idle')
  },
)

it('advances drag position on the first animation frame even when rAF frameTime precedes pointermove', async () => {
  const { container, api } = await activatePositionedDrag(1)
  const queued: FrameRequestCallback[] = []
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    queued.push(callback)
    return queued.length
  })
  try {
    const startNow = performance.now()
    container.querySelector('[data-pet-body]')!.dispatchEvent(pointer('pointerdown', 140, 100, 1))
    window.dispatchEvent(pointer('pointermove', 220, 130, 1))
    expect(queued).toHaveLength(1)
    queued[0]!(startNow - 4)
    expect(api.move).toHaveBeenCalledTimes(1)
    const moved = api.move.mock.calls[0]![1]
    expect(moved.x).toBeGreaterThan(140)
    expect(moved.y).toBeGreaterThan(75)
    window.dispatchEvent(pointer('pointercancel', 220, 130, 0))
  } finally {
    raf.mockRestore()
  }
})

it('preempts an active host action and loops the drag clip immediately when drag crosses threshold', async () => {
  const { container, dispatch, players } = await activated(dragAppearance())
  dispatch(singleScreen)
  dispatch(play())
  const player = players[0]!
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', 40, 50, 1))
  window.dispatchEvent(pointer('pointermove', 70, 80, 1))
  expect(player.cancel).toHaveBeenCalledWith('c1')
  expect(player.play.mock.calls.at(-1)).toEqual([expect.objectContaining({ name: 'drag' }), { local: true, loop: true }])
  window.dispatchEvent(pointer('pointercancel', 70, 80, 0))
})

it('throws a fast drag into a bounded flight and lands back at rest', async () => {
  const { container, dispatch, players } = await activated(dragAppearance())
  dispatch(singleScreen)
  await dragTo(container, 40, 50, 260, 60, 30)
  expect(container.dataset.petMotion).toBe('flight')
  expect(apiMotion(container).kind).toBe('flight')
  const drag = lastLocalCommand(players)
  expect(drag.name).toBe('drag')
  expect(players[0]!.cancel).not.toHaveBeenCalledWith(drag.commandId)
  await until(() => container.dataset.petMotion === 'idle', 3000)
  expect(players[0]!.cancel).toHaveBeenCalledWith(drag.commandId)
  expect(apiMotion(container).kind).toBe('idle')
})

it('grabs a flying pet without waiting for it to land', async () => {
  const { container, dispatch } = await activated()
  dispatch(singleScreen)
  await dragTo(container, 40, 50, 260, 60, 30)
  expect(container.dataset.petMotion).toBe('flight')
  container.querySelector('[data-pet-body]')!.dispatchEvent(pointer('pointerdown', 300, 80, 1))
  expect(container.dataset.petMotion).toBe('idle')
  expect(apiMotion(container)).toMatchObject({ kind: 'drag', dragging: false })
  window.dispatchEvent(pointer('pointerup', 300, 80, 0))
  await sleep(60)
  expect(container.dataset.petMotion).toBe('idle')
})

it('cancels old motion frames when a new appearance generation starts', async () => {
  const { container, dispatch, api } = await activated()
  dispatch(singleScreen)
  await dragTo(container, 40, 50, 260, 60, 30)
  const calls = api.move.mock.calls.length
  dispatch({ type: 'init', generation: 2 })
  await sleep(120)
  expect(api.move.mock.calls.length).toBe(calls)
  expect(container.dataset.petMotion).toBe('idle')
})

function apiMotion(container: HTMLElement): { kind?: string; dragging?: boolean; x?: number; y?: number } {
  const target = container.ownerDocument.defaultView
  if (!target) return {}
  const raw: unknown = Reflect.get(target, '__avenloPetMotion')
  if (typeof raw !== 'object' || raw === null) return {}
  const kind: unknown = Reflect.get(raw, 'kind')
  const dragging: unknown = Reflect.get(raw, 'dragging')
  const x: unknown = Reflect.get(raw, 'x')
  const y: unknown = Reflect.get(raw, 'y')
  return {
    ...(typeof kind === 'string' ? { kind } : {}),
    ...(typeof dragging === 'boolean' ? { dragging } : {}),
    ...(typeof x === 'number' ? { x } : {}),
    ...(typeof y === 'number' ? { y } : {}),
  }
}


it('shows call connection/speaking states and stops the speaking action on hangup', async () => {
  const { container, dispatch, api, players } = await activated()
  players[0]!.play.mockClear()
  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'call-request', generation: 1 }))
  dispatch({ type: 'notice', generation: 1, text: '正在接通语音…', call: 'connecting' })
  expect(container.querySelector('[data-pet-call-panel]')!.hasAttribute('hidden')).toBe(false)
  expect(container.querySelector('[data-pet-call-state]')!.textContent).toBe('正在接通语音…')
  expect(container.querySelector('.pet-bubble')!.textContent).not.toContain('正在接通语音…')
  dispatch({ type: 'notice', generation: 1, text: '桌宠正在说话…', call: 'speaking' })
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'talk')).toBe(true)
  const talkCalls = players[0]!.play.mock.calls.filter(([command]) => command.name === 'talk')
  const activeTalkId = talkCalls[0]![0].commandId
  // Transient command(speaking: false, level: 0) during an active call speaking phase must not cut off talk animation.
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false, level: 0 } })
  expect(players[0]!.cancel.mock.calls.some(([id]) => id === activeTalkId)).toBe(false)
  expect(container.querySelector<HTMLElement>('[data-pet-shape="current"]')?.dataset.speaking).toBe('true')
  container.querySelector<HTMLButtonElement>('[data-pet-hangup]')!.click()
  expect(api.report).toHaveBeenCalledWith({ type: 'call-control', generation: 1, action: 'hangup' })
  dispatch({ type: 'notice', generation: 1, text: '通话已结束。', call: 'ended' })
  expect(container.querySelector('[data-pet-call-panel]')!.hasAttribute('hidden')).toBe(true)
  expect(players[0]!.cancel.mock.calls.some(([id]) => id === activeTalkId)).toBe(true)
})

it('shows a pet call in its toolbar only and keeps errors visible after the toolbar closes', async () => {
  const { container, dispatch, players } = await activated()
  const callPanel = container.querySelector<HTMLElement>('[data-pet-call-panel]')!
  expect(callPanel.hidden).toBe(true)
  players[0]!.play.mockClear()

  dispatch({ type: 'notice', generation: 1, text: '通话中，点击可静音或挂断', call: 'connected', sessionId: 'main-s1' })
  expect(callPanel.hidden).toBe(false)
  expect(container.querySelector('[data-pet-call-state]')!.textContent).toBe('通话中，点击可静音或挂断')
  expect(container.querySelector('.pet-bubble')!.textContent).not.toContain('通话中')
  openMenu(container)
  expect(container.querySelector('[data-pet-call-item]')?.textContent).toBe('结束通话')

  dispatch({ type: 'notice', generation: 1, text: '桌宠正在说话…', call: 'speaking', sessionId: 'main-s1' })
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'talk')).toBe(true)

  dispatch({ type: 'notice', generation: 1, text: '通话停止未确认，请稍后重试。', call: 'failed', sessionId: 'main-s1' })
  expect(callPanel.hidden).toBe(true)
  expect(container.querySelector('.pet-bubble')!.textContent).toBe('通话停止未确认，请稍后重试。')
  openMenu(container)
  expect(container.querySelector('[data-pet-call-item]')?.textContent).toBe('语音通话')
})

it('pet voice controls reflect mute only after a structured notice for both pets', async () => {
  const alpha = await activated(), beta = await activated()
  for (const fixture of [alpha, beta]) fixture.container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  const a = alpha.container.querySelector<HTMLButtonElement>('[data-pet-mute]')!
  const b = beta.container.querySelector<HTMLButtonElement>('[data-pet-mute]')!
  a.click()
  expect(a.classList.contains('is-active')).toBe(false)
  expect(alpha.api.report).toHaveBeenCalledWith({ type: 'call-control', generation: 1, action: 'mute' })
  for (const fixture of [alpha, beta]) fixture.dispatch({ type: 'notice', generation: 1, text: '通话已静音', call: 'connected', muted: true })
  for (const button of [a, b]) { expect(button.classList.contains('is-active')).toBe(true); expect(button.getAttribute('aria-pressed')).toBe('true') }
  beta.dispatch({ type: 'notice', generation: 1, text: '说话', call: 'speaking' })
  expect(b.classList.contains('is-active')).toBe(true)
  b.click()
  expect(b.classList.contains('is-active')).toBe(true)
  for (const fixture of [alpha, beta]) fixture.dispatch({ type: 'notice', generation: 1, text: '通话中', call: 'connected', muted: false })
  for (const button of [a, b]) { expect(button.classList.contains('is-active')).toBe(false); expect(button.getAttribute('aria-pressed')).toBe('false') }
  alpha.dispatch({ type: 'notice', generation: 0, text: '旧通知', call: 'connected', muted: true })
  expect(a.classList.contains('is-active')).toBe(false)
})

it('keeps a failed chat draft and reuses its requestId so retry cannot duplicate the message', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '第一句'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const first = api.report.mock.calls.find(([event]) => event.type === 'input-request')?.[0] as { requestId: string; attemptId: string }
  dispatch({ type: 'notice', generation: 1, text: '发送失败，可重试。', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  expect(form.hidden).toBe(false)
  expect(input.value).toBe('第一句')
  const failed = container.querySelector<HTMLElement>('[data-pet-failed-inputs]')
  expect(failed?.parentElement).toBe(form.parentElement)
  expect(form.contains(failed ?? null)).toBe(false)
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requestIds = api.report.mock.calls.filter(([event]) => event.type === 'input-request').map(([event]) => (event as { requestId: string }).requestId)
  expect(requestIds).toEqual([first.requestId, first.requestId])
  const retry = api.report.mock.calls.filter(([event]) => event.type === 'input-request').at(-1)![0] as { attemptId: string }
  dispatch({ type: 'notice', generation: 1, text: '已发送到对话。', chat: 'sent', requestId: first.requestId, attemptId: retry.attemptId })
  input.value = '第二句'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const afterSent = api.report.mock.calls.filter(([event]) => event.type === 'input-request').map(([event]) => (event as { requestId: string }).requestId)
  expect(afterSent[2]).not.toBe(first.requestId)
})

it('ignores late chat receipts belonging to an earlier input', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const send = (text: string): { requestId: string; attemptId: string } => {
    input.value = text
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const events = api.report.mock.calls.filter(([event]) => event.type === 'input-request')
    return events[events.length - 1]![0] as { requestId: string; attemptId: string }
  }
  const first = send('第一句')
  const second = send('第二句')
  dispatch({ type: 'notice', generation: 1, text: '旧消息失败', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  expect(form.hidden).toBe(true)
  expect(input.value).toBe('')
  dispatch({ type: 'notice', generation: 1, text: '旧消息成功', chat: 'sent', requestId: first.requestId, attemptId: first.attemptId })
  dispatch({ type: 'notice', generation: 1, text: '发送失败，可重试。', chat: 'failed', requestId: second.requestId, attemptId: second.attemptId })
  expect(form.hidden).toBe(false)
  expect(input.value).toBe('第二句')
  expect(send('第二句').requestId).toBe(second.requestId)
})

it('preserves a failed message while another draft is being edited', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '第一句'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const first = api.report.mock.calls.find(([event]) => event.type === 'input-request')?.[0] as { requestId: string; attemptId: string }
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  input.value = '正在写第二句'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  dispatch({ type: 'notice', generation: 1, text: '发送失败，可重试。', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  expect(input.value).toBe('正在写第二句')
  const recovery = container.querySelector<HTMLButtonElement>('[data-pet-recover-input]')!
  expect(recovery).not.toBeNull()
  expect(recovery.textContent).toContain('第一句')
  recovery.click()
  expect(input.value).toBe('正在写第二句')
  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  recovery.click()
  expect(input.value).toBe('第一句')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const events = api.report.mock.calls.filter(([event]) => event.type === 'input-request')
  expect((events[events.length - 1]![0] as { requestId: string }).requestId).toBe(first.requestId)
})

it('marks a rejected report as recoverable without overwriting a newer draft', async () => {
  const { container, api } = await activated()
  let reject!: (error: Error) => void
  api.report.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail }))
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '消息甲'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const first = api.report.mock.calls.filter(([event]) => event.type === 'input-request').at(-1)![0] as { requestId: string; attemptId: string }
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  input.value = '草稿乙'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  reject(new Error('transport failure'))
  await flush()
  expect(input.value).toBe('草稿乙')
  const recovery = container.querySelector<HTMLButtonElement>('[data-pet-recover-input]')!
  expect(recovery?.textContent).toContain('消息甲')
  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  recovery.click()
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requests = api.report.mock.calls.filter(([event]) => event.type === 'input-request')
  expect((requests.at(-1)![0] as { requestId: string }).requestId).toBe(first.requestId)
})

it('lets the user remove a failed message after editing a recovered copy', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '原消息'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const first = api.report.mock.calls.filter(([event]) => event.type === 'input-request').at(-1)![0] as { requestId: string; attemptId: string }
  dispatch({ type: 'notice', generation: 1, text: '发送失败', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  input.value = '修改后的消息'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  container.querySelector<HTMLButtonElement>('[data-pet-remove-input]')!.click()
  expect(input.value).toBe('修改后的消息')
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requests = api.report.mock.calls.filter(([event]) => event.type === 'input-request')
  expect((requests.at(-1)![0] as { requestId: string }).requestId).not.toBe(first.requestId)
})

it('ignores a late failure from an earlier attempt of the same message', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '重试消息'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requests = () => api.report.mock.calls.filter(([event]) => event.type === 'input-request')
    .map(([event]) => event as { requestId: string; attemptId: string })
  const first = requests()[0]!
  dispatch({ type: 'notice', generation: 1, text: '失败', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const second = requests()[1]!
  expect(second.requestId).toBe(first.requestId)
  expect(second.attemptId).toBeTruthy()
  expect(second.attemptId).not.toBe(first.attemptId)
  dispatch({ type: 'notice', generation: 1, text: '旧失败', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  expect(form.hidden).toBe(true)
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
  dispatch({ type: 'notice', generation: 1, text: '成功', chat: 'sent', requestId: second.requestId, attemptId: second.attemptId })
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
})

it('accepts an earlier attempt success for the same message despite a newer attempt', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '已入队消息'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requests = () => api.report.mock.calls.filter(([event]) => event.type === 'input-request')
    .map(([event]) => event as { requestId: string; attemptId: string })
  const first = requests()[0]!
  dispatch({ type: 'notice', generation: 1, text: '失败', chat: 'failed', requestId: first.requestId, attemptId: first.attemptId })
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const second = requests()[1]!
  dispatch({ type: 'notice', generation: 1, text: '已发送', chat: 'sent', requestId: first.requestId, attemptId: first.attemptId })
  dispatch({ type: 'notice', generation: 1, text: '失败', chat: 'failed', requestId: second.requestId, attemptId: second.attemptId })
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
  expect(form.hidden).toBe(true)
})

it('immediately recovers an unconfirmed current attempt and ignores stale notices', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '等待回执'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const requests = () => api.report.mock.calls.filter(([event]) => event.type === 'input-request').map(([event]) => event as { requestId: string; attemptId: string })
  const first = requests()[0]!
  dispatch({ type: 'notice', generation: 2, text: '旧代', chat: 'unconfirmed', requestId: first.requestId, attemptId: first.attemptId })
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
  dispatch({ type: 'notice', generation: 1, text: '发送未确认', chat: 'unconfirmed', requestId: first.requestId, attemptId: first.attemptId })
  expect(container.querySelector('[data-pet-recover-input]')?.textContent).toContain('发送未确认')
  expect(input.value).toBe('等待回执')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  expect(requests()).toHaveLength(2)
  dispatch({ type: 'notice', generation: 1, text: '迟到', chat: 'unconfirmed', requestId: first.requestId, attemptId: first.attemptId })
  expect(container.querySelector('[data-pet-recover-input]')).toBeNull()
})

it('makes a send without a terminal notice recoverable as unconfirmed', async () => {
  const { container, api } = await activated()
  vi.useFakeTimers()
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.value = '等待回执'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const first = api.report.mock.calls.filter(([event]) => event.type === 'input-request').at(-1)![0] as { requestId: string }
  await vi.advanceTimersByTimeAsync(120_000)
  const recovery = container.querySelector<HTMLButtonElement>('[data-pet-recover-input]')
  expect(recovery?.textContent).toContain('未确认')
  expect(recovery?.textContent).toContain('等待回执')
  expect(container.querySelector('[data-pet-remove-input]')).not.toBeNull()
  expect(input.value).toBe('等待回执')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const last = api.report.mock.calls.filter(([event]) => event.type === 'input-request').at(-1)![0] as { requestId: string }
  expect(last.requestId).toBe(first.requestId)
})

const lastLocalCommand = (players: { play: Mock<PetPlayer['play']> }[]): PetPlayerCommand =>
  players[0]!.play.mock.calls[players[0]!.play.mock.calls.length - 1]![0]
const endLastLocal = (players: Parameters<typeof lastLocalCommand>[0], options: PetPlayerOptions): void => {
  options.onReceipt({ ...lastLocalCommand(players), status: 'ended' })
}

it('runs start → loop → wake → end and returns the menu label to 睡觉', async () => {
  const { container, players, api } = await activated()
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  expect(container.dataset.petSleepPhase).toBe('starting')
  expect(lastLocalCommand(players).name).toBe('sleep-start')
  const loggedInteractions = (): unknown[] => api.report.mock.calls
    .map(([event]) => event)
    .filter(event => event.type === 'sleep-state' && 'interactionId' in event)
  expect(loggedInteractions()).toEqual([])
  now.mockReturnValue(2000)
  endLastLocal(players, players[0]!.options)
  expect(container.dataset.petSleepPhase).toBe('sleeping')
  expect(lastLocalCommand(players).name).toBe('sleep-loop')
  expect(loggedInteractions()).toEqual([
    { type: 'sleep-state', generation: 1, sleeping: true, interactionId: 1, interactionStartedAt: 1000 },
  ])
  expect(players[0]!.play.mock.calls[players[0]!.play.mock.calls.length - 1]![1]).toEqual({ local: true, loop: true })
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  expect(container.dataset.petSleepPhase).toBe('waking')
  expect(lastLocalCommand(players).name).toBe('sleep-end')
  now.mockReturnValue(3000)
  endLastLocal(players, players[0]!.options)
  expect(container.dataset.petSleepPhase).toBe('awake')
  expect(loggedInteractions()).toEqual([
    { type: 'sleep-state', generation: 1, sleeping: true, interactionId: 1, interactionStartedAt: 1000 },
    { type: 'sleep-state', generation: 1, sleeping: false, interactionId: 2, interactionStartedAt: 2000 },
  ])
  openMenu(container)
  expect(container.querySelector('[data-pet-sleep]')!.textContent).toContain('睡觉')
  expect(api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'input-request' }))
})

it('does not enter a sleep phase when the player rejects the start action', async () => {
  const { container, players, api } = await activated()
  players[0]!.play.mockReturnValueOnce({ accepted: false, reason: 'busy' })
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  expect(container.dataset.petSleepPhase).toBe('awake')
  expect(api.report.mock.calls.some(([event]) => event.type === 'sleep-state' && 'interactionId' in event)).toBe(false)
})

it('closes menu and chat overlays on window blur or an outside pointer', async () => {
  const { container } = await activated()
  openMenu(container)
  expect(container.querySelector<HTMLDetailsElement>('.pet-menu')!.open).toBe(true)
  window.dispatchEvent(new Event('blur'))
  expect(container.querySelector<HTMLDetailsElement>('.pet-menu')!.open).toBe(false)
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(false)
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(true)
})

it('keeps the chat draft open through pointer departure and IME focus transitions', async () => {
  const { container, dispatch, api } = await activated()
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')?.click()
  const editor = container.querySelector<HTMLInputElement>('[data-pet-input]')
  const form = editor?.closest('form')
  if (!editor || !form) throw new Error('missing chat editor')
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ menuOpen: false, panelOpen: true }))
  editor.value = '正在选词'
  editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  window.dispatchEvent(new Event('mouseleave'))
  window.dispatchEvent(new Event('blur'))
  dispatch({ type: 'overlay-cancel' })
  editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
  expect(form.hidden).toBe(false)
  expect(editor.value).toBe('正在选词')
  editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(form.hidden).toBe(true)
})

it('keeps the todo draft open through native overlay cancellation and blur', async () => {
  const { container, dispatch, api } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-todo]')
  const draft = container.querySelector<HTMLInputElement>('.pet-todo-panel [name="text"]')
  if (!draft) throw new Error('missing todo editor')
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ menuOpen: false, panelOpen: true }))
  draft.value = '中文待办'
  window.dispatchEvent(new Event('blur'))
  dispatch({ type: 'overlay-cancel' })
  expect(draft.isConnected).toBe(true)
  expect(draft.value).toBe('中文待办')
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  expect(draft.isConnected).toBe(false)
})

it('closes composer and todo panels on overlay-cancel with includePanel: true while preserving them without includePanel', async () => {
  const { container, dispatch, api } = await activated()

  // Open composer with an active IME draft: overlay-cancel without includePanel preserves it, includePanel: true closes it.
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')?.click()
  const editor = container.querySelector<HTMLInputElement>('[data-pet-input]')
  const composer = container.querySelector<HTMLFormElement>('.pet-composer')
  if (!editor || !composer) throw new Error('missing chat composer')
  editor.value = '未发送草稿'
  editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  dispatch({ type: 'overlay-cancel' })
  expect(composer.hidden).toBe(false)
  expect(editor.value).toBe('未发送草稿')

  dispatch({ type: 'overlay-cancel', includePanel: true })
  expect(composer.hidden).toBe(true)
  expect(api.input.mock.calls.at(-1)?.[1].panelOpen).toBeUndefined()

  // Open todo panel: overlay-cancel without includePanel preserves it, includePanel: true closes and detaches it.
  openMenu(container)
  clickMenu(container, '[data-pet-todo]')
  const todoPanel = container.querySelector<HTMLElement>('.pet-todo-panel')
  expect(todoPanel).not.toBeNull()
  dispatch({ type: 'overlay-cancel' })
  expect(todoPanel?.isConnected).toBe(true)

  dispatch({ type: 'overlay-cancel', includePanel: true })
  expect(todoPanel?.isConnected).toBe(false)
  expect(container.querySelector('.pet-todo-panel')).toBeNull()
  expect(api.input.mock.calls.at(-1)?.[1].panelOpen).toBeUndefined()
})

it('shows the catch score popup instead of a click reaction for a fast flying pet', async () => {
  const { container, dispatch, players } = await activated()
  dispatch(singleScreen)
  await dragTo(container, 40, 50, 260, 60, 30)
  expect(container.dataset.petMotion).toBe('flight')
  const playSpy = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', 120, 120, 1))
  const popup = document.querySelector<HTMLElement>('.pet-score')
  expect(popup).not.toBeNull()
  expect(popup!.querySelector('.pet-score-val')!.textContent).toMatch(/^\+\d+$/)
  expect(popup!.querySelector('.pet-score-sub')!.textContent).toContain('速度')
  expect(popup!.querySelector('.pet-score-sub')!.textContent).toContain('大小')
  body.dispatchEvent(pointer('pointerup', 120, 120, 0))
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, screenX: 120, screenY: 120, button: 0 }))
  expect(playSpy).not.toHaveBeenCalled()
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'wave')).toBe(false)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(document.querySelector('.pet-score')).toBeNull()
})

it('opens and closes menu columns without moving or resizing the native window', async () => {
  const { container, api } = await activated()
  api.move.mockClear()
  openMenu(container)
  expect(api.move).not.toHaveBeenCalled()
  expect(container.querySelectorAll('.pet-menu-column')).toHaveLength(1)
  clickMenu(container, '[data-pet-submenu="动作"]')
  expect(container.querySelectorAll('.pet-menu-column')).toHaveLength(2)
  window.dispatchEvent(new Event('blur'))
  expect(api.move).not.toHaveBeenCalled()
})


it('keeps the pet anchor at its normal size when the menu is reopened with another right click', async () => {
  const { container, api } = await activated()
  openMenu(container)
  const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
  const firstWidth = anchor.style.width
  const calls = api.move.mock.calls.length
  openMenu(container)
  expect(anchor.style.width).toBe(firstWidth)
  expect(api.move.mock.calls.length).toBe(calls)
})

it('does not restart the waking animation when the sleeping pet is clicked again', async () => {
  const { container, players } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  endLastLocal(players, players[0]!.options)
  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  const endPlays = players[0]!.play.mock.calls.filter(([command]) => command.name === 'sleep-end').length
  expect(endPlays).toBe(1)
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, screenX: 40, screenY: 50, button: 0 }))
  expect(players[0]!.play.mock.calls.filter(([command]) => command.name === 'sleep-end')).toHaveLength(endPlays)
  expect(container.dataset.petSleepPhase).toBe('waking')
})

it('recovers to awake when the sleep start or loop is cancelled without replaying the cancelled asset', async () => {
  const { container, players } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  const start = lastLocalCommand(players)
  players[0]!.options.onReceipt({ ...start, status: 'cancelled' })
  expect(container.dataset.petSleepPhase).toBe('awake')
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  endLastLocal(players, players[0]!.options)
  const loop = lastLocalCommand(players)
  const beforeCancel = players[0]!.play.mock.calls.length
  players[0]!.options.onReceipt({ ...loop, status: 'cancelled' })
  expect(container.dataset.petSleepPhase).toBe('awake')
  expect(players[0]!.play.mock.calls.length).toBe(beforeCancel)
})

it('refuses host playback while sleeping instead of killing the loop', async () => {
  const { container, players, dispatch, api } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  endLastLocal(players, players[0]!.options)
  dispatch(play())
  const failure: unknown = expect.objectContaining({ status: 'failed', reason: 'sleeping' })
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'receipt', report: failure }))
  expect(container.dataset.petSleepPhase).toBe('sleeping')
})

it('keeps the logical pet position and size when layout is a larger transparent viewport', async () => {
  const { container, dispatch } = await activated()
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 600, y: 200, width: 240, height: 240 },
    viewport: { x: -100, y: -280, width: 1640, height: 1200 },
  } })
  const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
  expect(anchor.style.width).toBe('240px')
  expect(anchor.style.left).toBe('700px')
  expect(anchor.style.top).toBe('480px')
  openMenu(container)
  container.querySelector('[data-pet-body]')!.dispatchEvent(pointer('pointerdown', 720, 300, 1))
  const motion = apiMotion(container)
  expect(motion.x).toBe(600)
  expect(motion.y).toBe(200)
})

it('positions dock and overlays just below the video body at each size and aspect', async () => {
  const { container, dispatch, players, api } = await activated()
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const composer = container.querySelector<HTMLElement>('[data-pet-composer]')!.parentElement!
  const callPanel = container.querySelector<HTMLElement>('[data-pet-call-panel]')!
  const shape = container.querySelector<HTMLElement>('[data-pet-shape="current"]')!
  const video = document.createElement('video')
  video.className = 'is-front'
  let videoWidth = 16, videoHeight = 9
  Object.defineProperties(video, { videoWidth: { get: () => videoWidth }, videoHeight: { get: () => videoHeight } })
  shape.append(video)
  const layout = (size: number): void =>{  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 100, y: 100, width: size, height: size },
    viewport: { x: 0, y: 0, width: 1400, height: 1200 },
  } }) }
  for (const element of [dock, composer, callPanel]) {
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() => new DOMRect(100, 100 + parseFloat(element.style.top), 100, 40))
  }
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  vi.spyOn(form, 'getBoundingClientRect').mockImplementation(() => composer.getBoundingClientRect())
  layout(640)
  for (const element of [dock, composer, callPanel]) expect(parseFloat(element.style.top)).toBeCloseTo(483)
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  const dockBounds: unknown = expect.arrayContaining([expect.objectContaining({ y: 583, height: 40 })])
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ rects: dockBounds }))
  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  expect(callPanel.hidden).toBe(false)
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ rects: dockBounds }))
  layout(320)
  expect(parseFloat(dock.style.top)).toBeCloseTo(245.5)
  dispatch(play())
  expect(players[0]!.play).toHaveBeenCalled()
  videoWidth = 1; videoHeight = 2
  players[0]!.options.onReceipt({ ...lastLocalCommand(players), status: 'playing' })
  expect(parseFloat(dock.style.top)).toBeCloseTo(305.78, 1)
  expect(parseFloat(composer.style.top)).toBeCloseTo(parseFloat(dock.style.top))
  expect(parseFloat(callPanel.style.top)).toBeCloseTo(parseFloat(dock.style.top))
})

it('visually follows actual speech intensity when the active appearance has no speaking clip', async () => {
  const loaded = appearance()
  loaded.catalog.actions = loaded.catalog.actions.filter(action => action.role !== 'speaking')
  loaded.assets = loaded.assets.filter(asset => asset.role !== 'speaking')
  const { container, dispatch } = await activated(loaded)
  const shape = container.querySelector<HTMLElement>('[data-pet-shape="current"]')
  const badge = container.querySelector<HTMLElement>('[data-pet-speaking-badge]')
  if (!shape || !badge) throw new Error('missing active shape or speaking badge')
  expect(badge.hidden).toBe(true)
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true, level: 0.35 } })
  expect(shape.dataset.speaking).toBe('true')
  expect(shape.dataset.speakingFallback).toBe('true')
  expect(shape.style.getPropertyValue('--pet-output-level')).toBe('0.35')
  expect(badge.hidden).toBe(false)
  expect(badge.classList.contains('is-active')).toBe(true)
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 0, speaking: true, level: 0.9 } })
  expect(shape.style.getPropertyValue('--pet-output-level')).toBe('0.35')
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false, level: 0 } })
  expect(shape.dataset.speaking).toBeUndefined()
  expect(shape.dataset.speakingFallback).toBeUndefined()
  expect(shape.style.getPropertyValue('--pet-output-level')).toBe('')
  expect(badge.hidden).toBe(true)
  expect(badge.classList.contains('is-active')).toBe(false)

  // Re-entering speaking without level still activates fallback badge, and entering sleep clears it cleanly.
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
  expect(shape.dataset.speaking).toBe('true')
  expect(shape.dataset.speakingFallback).toBe('true')
  expect(badge.hidden).toBe(false)
  dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: true } })
  expect(shape.dataset.speaking).toBeUndefined()
  expect(shape.dataset.speakingFallback).toBeUndefined()
  expect(shape.style.getPropertyValue('--pet-output-level')).toBe('')
  expect(badge.hidden).toBe(true)
})

it('runs the local balance event only after the user opens the balance action', async () => {
  const base = appearance()
  const idle = base.assets[0]
  if (!idle) throw new Error('missing test appearance')
  const loaded: PetDesktopAppearance = { ...base,
    assets: [...base.assets, { ...idle, name: 'count-coins', role: 'action' }],
    catalog: { ...base.catalog, actions: [...base.catalog.actions, { name: 'count-coins', pool: 'event', category: 'balance', role: 'action' }] },
  }
  const { container, api, players } = await activated(loaded)
  openMenu(container)
  clickMenu(container, '[data-pet-balance]')
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'balance-request' }))
  expect(players[0]?.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'count-coins' }), { local: true, loop: false })
})

it('caps a fallback status bubble above the active control strip', async () => {
  const { container, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const composer = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue(new DOMRect(4, 170, 250, 48))
  Object.defineProperties(bubble, {
    offsetWidth: { value: 230 },
    offsetHeight: { get: () => Math.min(330, parseFloat(bubble.style.maxHeight)) },
  })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 0, y: 0, width: 260, height: 260 }, viewport: { x: 0, y: 0, width: 260, height: 270 },
  } })
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  dispatch({ type: 'notice', generation: 1, text: '请先完成当前输入。' })
  expect(parseFloat(bubble.style.top) + bubble.offsetHeight).toBeLessThanOrEqual(162)
})

it('keeps the status bubble close to the approximate head and moves tall content beside it at the screen top', async () => {
  const { container, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  Object.defineProperties(bubble, { offsetWidth: { value: 230 }, offsetHeight: { value: 60, configurable: true } })
  const layout = (y: number) =>{  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 100, y, width: 462, height: 462 },
    viewport: { x: 0, y: 0, width: 1200, height: 900 },
  } }) }
  layout(100)
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  expect(bubble.style.maxWidth).toBe('410px')
  expect(parseFloat(body.style.top) - (parseFloat(bubble.style.top) + 60)).toBeCloseTo(8)
  expect(bubble.classList.contains('is-off-head')).toBe(false)
  Object.defineProperty(bubble, 'offsetHeight', { value: 180, configurable: true })
  layout(0)
  expect(parseFloat(bubble.style.top)).toBeGreaterThanOrEqual(4)
  expect(parseFloat(bubble.style.left)).toBeGreaterThanOrEqual(parseFloat(body.style.left) + parseFloat(body.style.width))
  expect(bubble.classList.contains('is-off-head')).toBe(true)
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 700, y: 0, width: 462, height: 462 }, viewport: { x: 0, y: 0, width: 1200, height: 900 },
  } })
  expect(parseFloat(bubble.style.left) + 230).toBeLessThanOrEqual(parseFloat(body.style.left))
  expect(bubble.classList.contains('is-off-head')).toBe(true)
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 0, y: 0, width: 462, height: 462 }, viewport: { x: 0, y: 0, width: 462, height: 900 },
  } })
  expect(parseFloat(bubble.style.top)).toBeGreaterThanOrEqual(parseFloat(body.style.top) + parseFloat(body.style.height))
  expect(bubble.classList.contains('is-off-head')).toBe(true)
})

it.each([
  { bodyX: 1100, direction: 'left', ratio: 1 },
  { bodyX: 100, direction: 'right', ratio: 1.5 },
])('aligns the action submenu with its parent near the $direction edge at scale $ratio', async ({ bodyX, direction, ratio }) => {
  const { container, dispatch } = await activated()
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(ratio)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 150 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 300 : 0
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1366, height: 768 }, workArea: { x: 0, y: 0, width: 1366, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: bodyX - 50, y: 200, width: 240, height: 240 },
    viewport: { x: 0, y: 0, width: 1366, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(bodyX, 219, 125, 197))
  openMenu(container)
  const action = container.querySelector<HTMLElement>('[data-pet-submenu="动作"]')!
  const root = container.querySelector<HTMLElement>('.pet-menu-column')!
  vi.spyOn(action, 'getBoundingClientRect').mockImplementation(() => new DOMRect(parseFloat(root.style.left), parseFloat(root.style.top) + 200, 150, 29))
  action.click()
  const [parent, child] = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(parseFloat(child!.style.top)).toBe(parseFloat(parent!.style.top))
  const parentLeft = parseFloat(parent!.style.left)
  const childLeft = parseFloat(child!.style.left)
  expect(direction === 'left' ? childLeft + 154 : parentLeft + 154).toBe(direction === 'left' ? parentLeft : childLeft)
  expect(childLeft).toBeGreaterThanOrEqual(4)
  expect(childLeft + 150).toBeLessThanOrEqual(1362)
  expect(childLeft + 150 <= bodyX || childLeft >= bodyX + 125).toBe(true)
})

it('prefers the right when it fits the root but not two columns, including hover and return', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 212 : 0
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1000, height: 768 }, workArea: { x: 0, y: 0, width: 1000, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 450, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1000, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 219, 100, 197))
  openMenu(container)
  const visible = () => [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)
  expect(parseFloat(visible()[0]!.style.left)).toBe(606)
  container.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 620, clientY: 300 }))
  expect(visible()).toHaveLength(1)
  expect(parseFloat(visible()[0]!.style.left)).toBe(606)
  visible()[0]!.querySelector('[data-pet-submenu="待机"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 620, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  visible()[0]!.querySelector('[data-pet-submenu="待机"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 620, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  visible()[0]!.querySelector('[data-pet-submenu="待机"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 620, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-action="idle"]')).not.toBeNull()
  openMenu(container)
  visible()[0]!.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 620, clientY: 300 }))
  visible()[0]!.querySelector('[data-pet-submenu="待机"]')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 621, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-action="idle"]')).not.toBeNull()
  openMenu(container)
  visible()[0]!.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 620, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  visible()[0]!.querySelector('[data-pet-menu-back]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 621, clientY: 300 }))
  expect(parseFloat(visible()[0]!.style.left)).toBe(606)
  visible()[0]!.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 622, clientY: 300 }))
  expect(visible()[0]!.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  clickMenu(visible()[0]!, '[data-pet-menu-back]')
  const action = visible()[0]!.querySelector<HTMLButtonElement>('[data-pet-submenu="动作"]')!
  action.focus()
  action.click()
  expect(document.activeElement).toBe(visible()[0]!.querySelector('[data-pet-menu-back]'))
  ;(document.activeElement as HTMLButtonElement).click()
  expect(document.activeElement).toBe(action)
})

it('keeps the root menu anchored when action submenus open and return', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 212 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 300 : 0
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1200, height: 768 }, workArea: { x: 0, y: 0, width: 1200, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 450, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 219, 100, 197))
  openMenu(container)
  const rootPosition = () => {
    const root = container.querySelector<HTMLElement>('.pet-menu-column')!
    return { left: parseFloat(root.style.left), top: parseFloat(root.style.top) }
  }
  const initial = rootPosition()
  expect(initial.left).toBe(606)
  clickMenu(container, '[data-pet-submenu="动作"]')
  expect(rootPosition()).toEqual(initial)
  const child = panel(container)
  expect(parseFloat(child.style.left)).toBe(initial.left + 212 + 4)
  expect(parseFloat(child.style.top)).toBe(initial.top)
  expect(parseFloat(child.style.left)).toBeGreaterThanOrEqual(600)
  child.querySelector('[data-pet-menu-back]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 700, clientY: 300 }))
  container.querySelector('[data-pet-submenu="动作"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 700, clientY: 300 }))
  expect(container.querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  clickMenu(container, '[data-pet-submenu="待机"]')
  expect(container.querySelector<HTMLElement>('.pet-menu-column')!.hidden).toBe(true)
  clickMenu(panel(container), '[data-pet-menu-back]')
  expect(rootPosition()).toEqual(initial)
  clickMenu(panel(container), '[data-pet-menu-back]')
  expect(rootPosition()).toEqual(initial)
})

it('prefers the right of the pet when two columns fit even if the left has more space', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 150 : 0
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1200, height: 768 }, workArea: { x: 0, y: 0, width: 1200, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 650, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(700, 219, 100, 197))
  openMenu(container)
  expect(parseFloat(container.querySelector<HTMLElement>('.pet-menu-column')!.style.left)).toBe(806)
  clickMenu(container, '[data-pet-submenu="动作"]')
  const columns = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)
  expect(columns).toHaveLength(2)
  expect(parseFloat(columns[0]!.style.left)).toBe(806)
  expect(parseFloat(columns[1]!.style.left)).toBe(960)
})

it('uses return navigation when three columns cannot fit together on either side of the pet', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hidden || !this.classList.contains('pet-menu-column') ? 0 : 212
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hidden || !this.classList.contains('pet-menu-column') ? 0 : 300
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1200, height: 768 }, workArea: { x: 0, y: 0, width: 1200, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 450, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 219, 100, 197))
  const visibleColumns = () => [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  expect(visibleColumns()).toHaveLength(2)
  clickMenu(container, '[data-pet-submenu="待机"]')
  expect(visibleColumns()).toHaveLength(1)
  const last = visibleColumns()[0]!
  const left = parseFloat(last.style.left)
  expect(left + 212 <= 500 || left >= 600).toBe(true)
  expect(last.querySelector('[data-pet-menu-back]')).not.toBeNull()
  clickMenu(last, '[data-pet-menu-back]')
  expect(visibleColumns()).toHaveLength(2)
  expect(panel(container).querySelector('[data-pet-submenu="待机"]')).not.toBeNull()
  clickMenu(panel(container), '[data-pet-menu-back]')
  expect(visibleColumns()).toHaveLength(1)
  expect(panel(container).querySelector('[data-pet-submenu="动作"]')).not.toBeNull()
})

it('repositions open menu columns and refreshes input regions when the work area changes', async () => {
  const { container, dispatch, api } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 150 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 150 : 0
  })
  const display = (height: number) => ({ type: 'displays' as const, displays: [{
    bounds: { x: 0, y: 0, width: 1366, height: 768 }, workArea: { x: 0, y: 0, width: 1366, height },
  }] })
  dispatch(display(728))
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 500, y: 330, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1366, height: 768 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(550, 350, 125, 197))
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  const [parent, child] = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')]
  expect(parseFloat(parent!.style.top)).toBe(350)
  const inputCalls = vi.mocked(api.input).mock.calls.length
  const moveCalls = vi.mocked(api.move).mock.calls.length
  dispatch(display(480))
  expect(parseFloat(parent!.style.top)).toBe(326)
  expect(parseFloat(child!.style.top)).toBe(326)
  expect(vi.mocked(api.input).mock.calls.length).toBeGreaterThan(inputCalls)
  expect(vi.mocked(api.move).mock.calls.length).toBe(moveCalls)
})

it('places the root menu beside the body and keeps cascades within the visible work area', async () => {
  const { container, dispatch } = await activated()
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1366, height: 768 }, workArea: { x: 0, y: 0, width: 1366, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: 523, y: 200, width: 240, height: 240 },
    viewport: { x: 0, y: 0, width: 1640, height: 1200 },
  } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(580, 219, 125, 197))
  openMenu(container)
  const first = container.querySelector<HTMLElement>('.pet-menu-column')!
  expect(parseFloat(first.style.left)).toBeGreaterThanOrEqual(705)
  expect(parseFloat(first.style.left) - 705).toBeLessThanOrEqual(8)
  expect(parseFloat(first.style.top)).toBeGreaterThanOrEqual(219)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="待机"]')
  for (const column of container.querySelectorAll<HTMLElement>('.pet-menu-column')) {
    expect(parseFloat(column.style.left)).toBeGreaterThanOrEqual(4)
    expect(parseFloat(column.style.left) + (column.offsetWidth || 212)).toBeLessThanOrEqual(1362)
  }
})

it('does not restart the sleep loop when stop synchronously reports cancellation', async () => {
  const { container, players } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  endLastLocal(players, players[0]!.options)
  const loop = lastLocalCommand(players)
  players[0]!.cancel.mockImplementation((id) => { if (id === loop.commandId) players[0]!.options.onReceipt({ ...loop, status: 'cancelled' }) })
  const before = players[0]!.play.mock.calls.length
  openMenu(container)
  clickMenu(container, '[data-pet-stop]')
  expect(players[0]!.play.mock.calls.length).toBe(before)
  expect(container.dataset.petSleepPhase).toBe('awake')
})

it('recovers when a sleep end fails synchronously during play', async () => {
  const { container, players } = await activated()
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  endLastLocal(players, players[0]!.options)
  players[0]!.play.mockImplementation((command) => {
    if (command.name === 'sleep-end') players[0]!.options.onReceipt({ ...command, status: 'failed', reason: 'asset-load' })
    return { accepted: true }
  })
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
  expect(container.dataset.petSleepPhase).toBe('awake')
})

it('measures a portrait appearance when it becomes current without moving the window', async () => {
  const { container, dispatch, players, api } = await initialized()
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 400, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1640, height: 1200 } } })
  dispatch({ type: 'appearance', appearance: appearance() })
  const video = document.createElement('video')
  video.className = 'is-front'
  Object.defineProperties(video, { videoWidth: { value: 100 }, videoHeight: { value: 400 } })
  container.querySelector('.pet-shape')!.append(video)
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  expect(container.querySelector<HTMLElement>('[data-pet-body]')!.style.width).toBe('22.5px')
  expect(api.input.mock.calls.at(-1)![1].body?.width).toBe(22.5)
})

it('restores the reported work action after a sleep asset fails', async () => {
  const { container, dispatch, players } = await activated()
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '仍在执行' } })
  openMenu(container)
  clickMenu(container, '[data-pet-sleep]')
  const start = lastLocalCommand(players)
  players[0]!.options.onReceipt({ ...start, status: 'failed', reason: 'decode-error' })
  expect(container.dataset.petSleepPhase).toBe('awake')
  expect(lastLocalCommand(players).name).toBe('talk')
})

it('keeps visible menu columns separate when the third level requires compact navigation', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('pet-menu-column') ? 150 : 0 })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1366, height: 768 }, workArea: { x: 0, y: 0, width: 1366, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 900, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1640, height: 1200 } } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(900, 219, 90, 197))
  openMenu(container)
  const initialLeft = parseFloat(container.querySelector<HTMLElement>('.pet-menu-column')!.style.left)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="待机"]')
  const visible = () => [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)
  expect(visible()).toHaveLength(1)
  const compactLeft = parseFloat(visible()[0]!.style.left)
  expect(compactLeft + 150 <= 900 || compactLeft >= 990).toBe(true)
  clickMenu(visible()[0]!, '[data-pet-menu-back]')
  const columns = visible().map(column => ({ left: parseFloat(column.style.left), right: parseFloat(column.style.left) + 150 }))
  expect(columns).toHaveLength(2)
  expect(columns[0]!.left).toBe(initialLeft)
  for (const column of columns) expect(column.right <= 900 || column.left >= 990).toBe(true)
  for (let i = 0; i < columns.length; i++) for (let j = i + 1; j < columns.length; j++) {
    expect(columns[i]!.right <= columns[j]!.left || columns[j]!.right <= columns[i]!.left).toBe(true)
  }
})

it('keeps the score popup in the visible screen when the transparent viewport extends above it', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-score') ? new DOMRect(0, 0, 140, 64) : new DOMRect()
  })
  const popup = mountScorePopup({ x: 720, y: 500, score: 8, speed: 600, size: 64,
    clamp: { x: 700, y: 480, width: 1000, height: 720 } })
  cleanups.push(() => { popup.close() })
  expect(parseFloat(popup.el.style.top)).toBeGreaterThanOrEqual(484)
  expect(parseFloat(popup.el.style.left)).toBeGreaterThanOrEqual(704)
})

it('does not alternate forever between two failed local recovery assets', async () => {
  const { container, dispatch, players } = await initialized()
  const rich = appearance()
  rich.catalog = { ...rich.catalog, actions: [...rich.catalog.actions, { name: 'work-a', role: 'action', pool: 'event', category: 'workStatus' }] }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '仍在执行' } })
  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  dispatch({ type: 'notice', generation: 1, text: '说话', call: 'speaking' })
  // Speaking does not interrupt active work animation; failing work falls back to talk, and failing talk stops alternating.
  const working = lastLocalCommand(players)
  expect(working.name).toBe('work-a')
  players[0]!.options.onReceipt({ ...working, status: 'failed', reason: 'decode-error' })
  const talking = lastLocalCommand(players)
  expect(talking.name).toBe('talk')
  const before = players[0]!.play.mock.calls.length
  players[0]!.options.onReceipt({ ...talking, status: 'failed', reason: 'decode-error' })
  expect(players[0]!.play.mock.calls.length).toBe(before)
})

it('updates hit geometry after an internal idle video actually becomes the front frame', async () => {
  const { container, dispatch } = await activated()
  const shape = container.querySelector('.pet-shape')!
  const landscape = document.createElement('video'), portrait = document.createElement('video')
  Object.defineProperties(landscape, { videoWidth: { value: 640 }, videoHeight: { value: 360 } })
  Object.defineProperties(portrait, { videoWidth: { value: 100 }, videoHeight: { value: 400 } })
  landscape.classList.add('is-front')
  shape.append(landscape, portrait)
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 400, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1640, height: 1200 } } })
  expect(container.querySelector<HTMLElement>('[data-pet-body]')!.style.width).toBe('90px')
  landscape.classList.remove('is-front')
  portrait.classList.add('is-front')
  await flush()
  expect(container.querySelector<HTMLElement>('[data-pet-body]')!.style.width).toBe('22.5px')
})

it('keeps return navigation usable when a narrow screen cannot fit every menu column', async () => {
  const { container, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.hidden || !this.classList.contains('pet-menu-column')) return 0
    return this.querySelector('[data-pet-menu-back] .pet-shortcut')?.textContent === '动作' ? 300 : 150
  })
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 800, height: 768 }, workArea: { x: 0, y: 0, width: 800, height: 728 } }] })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 300, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1640, height: 1200 } } })
  vi.spyOn(container.querySelector('[data-pet-body]')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 219, 190, 197))
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  clickMenu(container, '[data-pet-submenu="待机"]')
  const visible = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)
  expect(visible).toHaveLength(1)
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 300, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1640, height: 1200 } } })
  expect([...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(column => !column.hidden)).toHaveLength(1)
  visible[0]!.querySelector<HTMLButtonElement>('[data-pet-menu-back]')!.click()
  expect(container.querySelectorAll('.pet-menu-column')).toHaveLength(2)
})

const petKey = (key: string, options: KeyboardEventInit = {}, target: EventTarget = document): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  target.dispatchEvent(event)
  return event
}

it('pet shortcut D opens the personal todo panel from the open menu', async () => {
  const { container, dispatch } = await activated()
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '校对材料' } })
  openMenu(container)
  const event = petKey('d')
  expect(event.defaultPrevented).toBe(true)
  expect(container.querySelector('.pet-todo-panel')).not.toBeNull()
  expect(container.querySelector<HTMLDetailsElement>('.pet-menu')!.open).toBe(false)
})

it('pet shortcut L opens and focuses the chat while hovering the body', async () => {
  const { container } = await activated()
  container.querySelector('[data-pet-body]')!.dispatchEvent(new Event('pointerenter'))
  const event = petKey('L', { shiftKey: true })
  expect(event.defaultPrevented).toBe(true)
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(false)
  expect(document.activeElement).toBe(container.querySelector('[data-pet-input]'))
})

it('pet shortcut Z toggles sleep without repeated keydown restarting the transition', async () => {
  const { container, players } = await activated()
  container.querySelector('[data-pet-body]')!.dispatchEvent(new Event('pointerenter'))
  expect(petKey('z').defaultPrevented).toBe(true)
  expect(container.dataset.petSleepPhase).toBe('starting')
  expect(lastLocalCommand(players).name).toBe('sleep-start')
  expect(petKey('z', { repeat: true }).defaultPrevented).toBe(false)
  expect(container.dataset.petSleepPhase).toBe('starting')
  endLastLocal(players, players[0]!.options)
  expect(container.dataset.petSleepPhase).toBe('sleeping')
  expect(petKey('z').defaultPrevented).toBe(true)
  expect(container.dataset.petSleepPhase).toBe('waking')
  expect(lastLocalCommand(players).name).toBe('sleep-end')
  const plays = players[0]!.play.mock.calls.length
  petKey('z', { repeat: true })
  expect(players[0]!.play.mock.calls).toHaveLength(plays)
  endLastLocal(players, players[0]!.options)
  expect(container.dataset.petSleepPhase).toBe('awake')
})

it('pet shortcuts do not take typing, IME, modifiers, repeat or keys away from the body', async () => {
  const { container, players } = await activated()
  const body = container.querySelector('[data-pet-body]')!
  expect(petKey('z').defaultPrevented).toBe(false)
  body.dispatchEvent(new Event('pointerenter'))
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const textarea = document.createElement('textarea')
  const select = document.createElement('select')
  const editor = document.createElement('div')
  editor.setAttribute('contenteditable', 'true')
  const child = document.createElement('span')
  editor.append(child)
  container.append(textarea, select, editor)
  for (const target of [input, textarea, select, child]) expect(petKey('z', {}, target).defaultPrevented).toBe(false)
  for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }, { isComposing: true }]) {
    expect(petKey('z', options).defaultPrevented).toBe(false)
  }
  expect(container.dataset.petSleepPhase).toBe('awake')
  expect(players[0]!.play.mock.calls.some(([command]) => command.name === 'sleep-start')).toBe(false)
  body.dispatchEvent(new Event('pointerleave'))
  expect(petKey('l').defaultPrevented).toBe(false)
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(true)
})

it('pet shortcuts ignore an old visible form during the next generation and after hide or disposal', async () => {
  const { container, dispatch, players, mounted } = await activated()
  dispatch({ type: 'init', generation: 2 })
  container.querySelector('[data-pet-body]')!.dispatchEvent(new Event('pointerenter'))
  const before = players[0]!.play.mock.calls.length
  expect(petKey('z').defaultPrevented).toBe(false)
  expect(players[0]!.play.mock.calls).toHaveLength(before)
  dispatch({ type: 'visibility', visible: false })
  expect(petKey('l').defaultPrevented).toBe(false)
  mounted.dispose()
  expect(petKey('d').defaultPrevented).toBe(false)
})

const homeBehavior = (home?: { anchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'; offsetX: number; offsetY: number }) => ({
  kind: 'behavior' as const, generation: 1,
  frequency: { idle: 10, turn: 5, move: 5, action: 80 },
  physics: {
    gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: false,
    collisionShake: false, tiltGravity: false, shakeThrow: false,
  },
  switches: { clickSound: false, notifications: false, lockScreen: false, tray: false },
  fixed: false, ...(home === undefined ? {} : { home }),
})
const homeDisplays = {
  type: 'displays' as const,
  displays: [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { bounds: { x: -1280, y: 0, width: 1280, height: 1024 }, workArea: { x: -1280, y: 20, width: 1280, height: 960 } },
  ],
}

it.each([
  ['top-left', -1250, 60],
  ['top-right', -270, 60],
  ['bottom-left', -1250, 760],
  ['bottom-right', -270, 760],
] as const)('pet home returns to %s on the current negative-coordinate display', async (anchor, x, y) => {
  const { api, container, dispatch } = await activated()
  dispatch(homeDisplays)
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: -900, y: 200, width: 240, height: 180 }, viewport: { x: -1000, y: -100, width: 1640, height: 1200 },
  } })
  dispatch({ type: 'command', command: homeBehavior({ anchor, offsetX: 30, offsetY: 40 }) })
  openMenu(container)
  clickMenu(container, '[data-pet-reset]')
  expect(api.move).toHaveBeenLastCalledWith(1, { x, y, width: 240, height: 180 })
})

it('pet home clamps large offsets to the current work area', async () => {
  const { api, container, dispatch } = await activated()
  dispatch(homeDisplays)
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: -900, y: 200, width: 240, height: 180 }, viewport: { x: -1000, y: -100, width: 1640, height: 1200 },
  } })
  dispatch({ type: 'command', command: homeBehavior({ anchor: 'bottom-right', offsetX: 9000, offsetY: 9000 }) })
  openMenu(container)
  clickMenu(container, '[data-pet-reset]')
  expect(api.move).toHaveBeenLastCalledWith(1, { x: -1280, y: 20, width: 240, height: 180 })
})

it('pet home without configuration preserves the current logical anchor', async () => {
  const { api, container, dispatch } = await activated()
  dispatch(homeDisplays)
  dispatch({ type: 'layout', generation: 1, layout: {
    bounds: { x: -900, y: 200, width: 240, height: 180 }, viewport: { x: -1000, y: -100, width: 1640, height: 1200 },
  } })
  dispatch({ type: 'command', command: homeBehavior() })
  openMenu(container)
  clickMenu(container, '[data-pet-reset]')
  expect(api.move).toHaveBeenLastCalledWith(1, { x: -900, y: 200, width: 240, height: 180 })
})

it('acknowledges each streamed asset and prepares only after finish', async () => {
  const f = setup(); cleanups.push(() =>{  f.mounted.dispose() })
  await flush()
  const full = appearance()
  const { assets, ...header } = full
  f.dispatch({ type: 'appearance-begin', appearance: header })
  for (const item of assets) f.dispatch({ type: 'appearance-asset', generation: 1, requestId: full.requestId, appearanceRevision: 1, asset: item })
  expect(f.api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'asset-ack', name: 'idle' }))
  expect(f.api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'asset-ack', name: 'wave' }))
  expect(f.players).toHaveLength(0)
  f.dispatch({ type: 'appearance-finish', generation: 1, requestId: full.requestId, appearanceRevision: 1 })
  expect(f.players).toHaveLength(1)
  expect(f.players[0]!.setAppearance.mock.calls[0]![0].actions).toHaveLength(2)
  f.players[0]!.resolve(); await flush()
  expect(f.api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'prepared', ok: true }))
})

it('renders real work title and state separately, suppresses single-session workRail, and keeps standalone notices single-line', async () => {
  const { container, dispatch } = await activated()
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'working',
      task: '校对材料',
      sessions: [{ sessionId: 's-only', title: '会话 1', state: 'working', task: '校对材料', updatedAt: Date.now() }],
    },
  })
  expect(container.querySelector('.pet-bubble-title')?.textContent).toBe('校对材料')
  expect(container.querySelector('.pet-bubble-detail')?.textContent).toBe('处理中')
  expect(rail.hidden).toBe(true)
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'result', task: '校对材料' } })
  expect(container.querySelector('.pet-bubble-title')?.textContent).toBe('校对材料')
  expect(container.querySelector('.pet-bubble-detail')?.textContent).toBe('整理结果中')
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'waiting' } })
  expect(container.querySelector('.pet-bubble')?.textContent).toBe('等待处理')
  expect(container.querySelector('.pet-bubble-detail')).toBeNull()
  expect(container.querySelector('.pet-bubble')?.classList.contains('is-work')).toBe(false)
  dispatch({ type: 'notice', generation: 1, text: '余额查询完成' })
  expect(container.querySelector('.pet-bubble')?.textContent).toBe('余额查询完成')
  expect(container.querySelector('.pet-bubble-detail')).toBeNull()
})

it('keeps the dock hittable for two seconds and cancels hiding on re-entry', async () => {
  vi.useFakeTimers()
  const { container, api } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({ x: 5, y: 6, width: 80, height: 40 } as DOMRect)
  body.dispatchEvent(new Event('pointerenter'))
  body.dispatchEvent(new Event('pointerleave'))
  expect(dock.classList.contains('is-visible')).toBe(true)
  expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
  vi.advanceTimersByTime(1900)
  dock.dispatchEvent(new Event('pointerenter'))
  vi.advanceTimersByTime(500)
  expect(dock.classList.contains('is-visible')).toBe(true)
  dock.dispatchEvent(new Event('pointerleave'))
  vi.advanceTimersByTime(2000)
  expect(dock.classList.contains('is-visible')).toBe(false)
  const last = vi.mocked(api.input).mock.calls.at(-1)![1]
  expect(last.rects).not.toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
})

it('shows and hides the dock on two consecutive body hover cycles', async () => {
  vi.useFakeTimers()
  const { container, api } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({ x: 5, y: 6, width: 80, height: 40 } as DOMRect)
  for (let cycle = 0; cycle < 2; cycle++) {
    body.dispatchEvent(new MouseEvent('pointerenter'))
    expect(dock.classList.contains('is-visible')).toBe(true)
    expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
    body.dispatchEvent(new MouseEvent('pointerleave'))
    vi.advanceTimersByTime(1999)
    expect(dock.classList.contains('is-visible')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(dock.classList.contains('is-visible')).toBe(false)
    expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).not.toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
  }
})

it('keeps the remaining dock delay when the window blurs after pointer exit', async () => {
  vi.useFakeTimers()
  const { container, api } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({ x: 5, y: 6, width: 80, height: 40 } as DOMRect)
  for (let cycle = 0; cycle < 2; cycle++) {
    body.dispatchEvent(new MouseEvent('pointerenter'))
    body.dispatchEvent(new MouseEvent('pointerleave'))
    vi.advanceTimersByTime(500)
    window.dispatchEvent(new Event('blur'))
    expect(dock.classList.contains('is-visible')).toBe(true)
    vi.advanceTimersByTime(1499)
    expect(dock.classList.contains('is-visible')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(dock.classList.contains('is-visible')).toBe(false)
    expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).not.toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
  }
})

it('preserves an open menu or focused dock through the delay and cleans timers on disposal', async () => {
  vi.useFakeTimers()
  const { container, api, mounted } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  body.dispatchEvent(new Event('pointerenter'))
  body.dispatchEvent(new Event('pointerleave'))
  openMenu(container)
  vi.advanceTimersByTime(2500)
  expect(dock.classList.contains('is-visible')).toBe(true)
  expect(container.querySelector<HTMLDetailsElement>('.pet-menu')!.open).toBe(true)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  const chat = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  chat.focus()
  vi.advanceTimersByTime(2500)
  expect(dock.classList.contains('is-visible')).toBe(true)
  chat.blur()
  await flush()
  vi.advanceTimersByTime(2000)
  expect(dock.classList.contains('is-visible')).toBe(false)
  body.dispatchEvent(new Event('pointerenter'))
  body.dispatchEvent(new Event('pointerleave'))
  mounted.dispose()
  const calls = api.input.mock.calls.length
  vi.advanceTimersByTime(2500)
  expect(api.input).toHaveBeenCalledTimes(calls)
})

it('keeps the composer open through the dock delay', async () => {
  vi.useFakeTimers()
  const { container } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  body.dispatchEvent(new Event('pointerenter'))
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  body.dispatchEvent(new Event('pointerleave'))
  vi.advanceTimersByTime(3000)
  expect(container.querySelector<HTMLFormElement>('[data-pet-composer]')!.hidden).toBe(false)
  expect(container.querySelector('.pet-dock')!.classList.contains('is-visible')).toBe(true)
})

it('hides after pointer-clicking chat open and closed while the button retains focus', async () => {
  vi.useFakeTimers()
  const { container, api } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const chat = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({ x: 5, y: 6, width: 80, height: 40 } as DOMRect)
  body.dispatchEvent(new Event('pointerenter'))
  chat.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  chat.focus()
  chat.click()
  chat.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  chat.focus()
  chat.click()
  body.dispatchEvent(new Event('pointerleave'))
  vi.advanceTimersByTime(2000)
  expect(dock.classList.contains('is-visible')).toBe(false)
  expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).not.toContainEqual({ x: 5, y: 0, width: 80, height: 46 })
})

it('maps original work states by name despite the packaged catalog order', async () => {
  const { dispatch, players } = await initialized()
  const rich = appearance()
  const filename = new FileURL('../../../packages/avenlo/pet/assets/dsh-pet/manifest.json', import.meta.url)
  const contents: unknown = JSON.parse(readFileSync(filename, 'utf8'))
  if (typeof contents !== 'object' || contents === null || !('manifest' in contents)) throw new Error('Missing built-in manifest fixture')
  const { manifest } = contents
  if (typeof manifest !== 'object' || manifest === null || !('id' in manifest) || typeof manifest.id !== 'string'
    || !('version' in manifest) || typeof manifest.version !== 'string' || !('actions' in manifest) || !Array.isArray(manifest.actions)) {
    throw new Error('Invalid built-in manifest fixture')
  }
  rich.appearanceId = manifest.id
  rich.appearanceVersion = manifest.version
  rich.catalog = { ...rich.catalog, actions: manifest.actions as PetDesktopAppearance['catalog']['actions'] }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  for (const [state, name] of [
    ['thinking', '工作状态-思考冒泡'], ['working', '工作状态-忙碌点按'],
    ['result', '工作状态-清点归档'], ['waiting', '工作状态-原地踱步张望'],
    ['success', '工作状态-雀跃庆祝'], ['error', '工作状态-垂头叹气冒汗'],
  ] as const) {
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state, task: '任务' } })
    expect(lastLocalCommand(players).name).toBe(name)
  }
})

it('shows real work status even when the appearance has no work animation', async () => {
  const { container, dispatch, players } = await initialized()
  const rich = appearance()
  rich.catalog = { ...rich.catalog, actions: rich.catalog.actions.filter(action => action.category !== 'workStatus') }
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '校对材料' } })
  expect(container.querySelector('.pet-bubble-title')?.textContent).toBe('校对材料')
  expect(container.querySelector('.pet-bubble-detail')?.textContent).toBe('处理中')
})

it('opens personal todos, ignores another owner result and cancels on Escape', async () => {
  const { container, api, dispatch } = await activated()
  openMenu(container); clickMenu(container, '[data-pet-todo]')
  await flush()
  const request = api.report.mock.calls.map(([event]) => event).find(event => event.type === 'todo-request')!
  expect(request.type).toBe('todo-request')
  if (request.type !== 'todo-request') throw new Error('missing todo request')
  expect(container.querySelector('.pet-todo-panel')).not.toBeNull()
  dispatch({ type: 'notice', generation: 1, text: '待办', identity: { petId: 'alpha', ownerEpoch: 'old' }, todo: { requestId: request.requestId, ok: true, items: [{ id: 'a', text: '不应出现', done: false, dueAt: null, updatedAt: 1 }] } })
  await flush()
  expect(container.textContent).not.toContain('不应出现')
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(container.querySelector('.pet-todo-panel')).toBeNull()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'todo-cancel', requestId: request.requestId }))
})

it('reports reminder only after visible paint and rejects cancellation, hidden and busy surfaces', async () => {
  const f = await activated(), callbacks: FrameRequestCallback[] = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callbacks.push(callback); return callbacks.length })
  const bubble = f.container.querySelector('.pet-bubble')!
  bubble.classList.remove('is-on')
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  const send = (requestId: string, action: 'show' | 'cancel' = 'show') =>{  f.dispatch({ type: 'notice', generation: 1, identity, text: '提醒事项', reminder: action === 'show' ? { action, requestId, expiresAt: Date.now() + 60_000 } : { action, requestId } }) }
  const pump = () => { const batch = callbacks.splice(0); for (const callback of batch) callback(0) }
  send('one')
  expect(f.api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reminder-receipt', requestId: 'one' }))
  pump(); pump()
  expect(f.api.report).toHaveBeenCalledWith({ type: 'reminder-receipt', generation: 1, requestId: 'one', displayed: true })
  send('busy')
  expect(f.api.report).toHaveBeenCalledWith({ type: 'reminder-receipt', generation: 1, requestId: 'busy', displayed: false })
  bubble.classList.remove('is-on')
  send('cancel'); send('cancel', 'cancel'); pump(); pump()
  expect(f.api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reminder-receipt', requestId: 'cancel' }))
  send('hidden'); f.dispatch({ type: 'visibility', visible: false }); pump(); pump()
  expect(f.api.report).toHaveBeenCalledWith({ type: 'reminder-receipt', generation: 1, requestId: 'hidden', displayed: false })
})

it('does not display an expired reminder or acknowledge one that expires before paint', async () => {
  const f = await activated(), callbacks: FrameRequestCallback[] = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callbacks.push(callback); return callbacks.length })
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  f.container.querySelector('.pet-bubble')!.classList.remove('is-on')
  const identity = { petId: 'alpha', ownerEpoch: 'epoch-one' }
  f.dispatch({ type: 'notice', generation: 1, identity, text: '提醒', reminder: { action: 'show', requestId: 'expired', expiresAt: 999 } })
  expect(f.api.report).toHaveBeenCalledWith({ type: 'reminder-receipt', generation: 1, requestId: 'expired', displayed: false })
  f.dispatch({ type: 'notice', generation: 1, identity, text: '提醒', reminder: { action: 'show', requestId: 'late', expiresAt: 1001 } })
  now.mockReturnValue(1001)
  for (let i = 0; i < 2; i++) { const batch = callbacks.splice(0); for (const callback of batch) callback(0) }
  expect(f.api.report).toHaveBeenCalledWith({ type: 'reminder-receipt', generation: 1, requestId: 'late', displayed: false })
})

it('starts and ends a voice call from the right-click context menu and plays speaking animation on speaking command', async () => {
  const { container, api, dispatch, players } = await initialized()
  const rich = appearance()
  rich.assets = [...rich.assets, { name: 'talk', role: 'speaking', mime: 'video/webm', dataBase64: btoa('synthetic talk'), digest: '0'.repeat(64) }]
  dispatch({ type: 'appearance', appearance: rich })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })

  openMenu(container)
  const callItem = container.querySelector<HTMLButtonElement>('[data-pet-call-item]')!
  expect(callItem.textContent).toBe('语音通话')
  clickMenu(container, '[data-pet-call-item]')
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'call-request', generation: 1 }))

  dispatch({ type: 'notice', generation: 1, text: '通话中', call: 'connected', sessionId: 's-call' })
  openMenu(container)
  expect(container.querySelector('[data-pet-call-item]')?.textContent).toBe('结束通话')
  clickMenu(container, '[data-pet-call-item]')
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'call-control', generation: 1, action: 'hangup' }))

  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
  expect(lastLocalCommand(players).name).toBe('talk')
  const talkCommandId = lastLocalCommand(players).commandId
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
  expect(players[0]!.cancel).toHaveBeenCalledWith(talkCommandId)
})

it('loads protocol-backed dsh-app://pet/assets URLs into Blobs and acknowledges each asset', async () => {
  const { api, players, dispatch } = await initialized()
  const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = url.endsWith('a'.repeat(64)) ? new Uint8Array([1, 2, 3]) : new Uint8Array([4, 5, 6])
    return new Response(body, { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'video/webm' } })
  })

  const full = appearance(1, 3)
  const { assets: _unused, ...header } = full
  dispatch({ type: 'appearance-begin', appearance: header })
  dispatch({
    type: 'appearance-asset',
    generation: 1,
    requestId: 'prepare-3',
    appearanceRevision: 3,
    asset: {
      name: 'idle',
      role: 'idle',
      mime: 'video/webm',
      dataBase64: '',
      assetUrl: `dsh-app://pet/assets/alpha/1/${'a'.repeat(64)}`,
      digest: 'a'.repeat(64),
    },
  })
  await flush()
  expect(api.report).toHaveBeenCalledWith({
    type: 'asset-ack',
    generation: 1,
    requestId: 'prepare-3',
    appearanceRevision: 3,
    name: 'idle',
  })

  dispatch({
    type: 'appearance-asset',
    generation: 1,
    requestId: 'prepare-3',
    appearanceRevision: 3,
    asset: {
      name: 'wave',
      role: 'action',
      mime: 'video/webm',
      dataBase64: '',
      assetUrl: `dsh-app://pet/assets/alpha/1/${'b'.repeat(64)}`,
      digest: 'b'.repeat(64),
    },
  })
  await flush()
  dispatch({ type: 'appearance-finish', generation: 1, requestId: 'prepare-3', appearanceRevision: 3 })
  await flush()

  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect(players).toHaveLength(1)
  players[0]?.resolve()
  await flush()
  expect(api.report).toHaveBeenCalledWith({
    type: 'prepared',
    generation: 1,
    requestId: 'prepare-3',
    appearanceRevision: 3,
    ok: true,
  })
})

it('renders <div class="pet-bubble"> action chips in syncInput rects, locks priority over work transitions, pauses on hover, and emits 3-click petting', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-24T16:00:00Z'))
  const { container, api, dispatch, players } = await activated()

  const bubble = container.querySelector<HTMLElement>('.pet-bubble')
  expect(bubble?.tagName).toBe('DIV')
  expect(bubble?.getAttribute('role')).toBe('status')
  if (!bubble) return

  vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue({
    x: 40,
    y: 12,
    width: 180,
    height: 54,
    top: 12,
    left: 40,
    right: 220,
    bottom: 66,
    toJSON: () => ({}),
  })

  dispatch({
    type: 'notice',
    generation: 1,
    text: '我刚写好了一篇小日记，要一起看看吗？',
    noticeId: 'diary-1',
    priority: 'interactive',
    sessionId: 's-diary',
    actions: [
      { id: 'open-session', label: '去看看', primary: true, sessionId: 's-diary' },
      { id: 'dismiss', label: '晚点看' },
    ],
  })

  expect(bubble.classList.contains('is-on')).toBe(true)
  expect(bubble.classList.contains('has-actions')).toBe(true)
  const chips = bubble.querySelectorAll<HTMLButtonElement>('.pet-bubble-chip')
  expect(chips).toHaveLength(2)

  // syncInput() includes status rect when is-on && has-actions && !is-obscured
  const latestInputCall = api.input.mock.calls.at(-1)?.[1]
  expect(latestInputCall?.rects).toContainEqual({ x: 40, y: 12, width: 180, height: 54 })

  // Hover pauses auto-expiry beyond 12s; transient work command does NOT overwrite active interactive bubble
  bubble.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(bubble.classList.contains('is-on')).toBe(true)
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '整理资料' } })
  expect(bubble.querySelector('.pet-bubble-text')?.textContent).toBe('我刚写好了一篇小日记，要一起看看吗？')
  dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'idle' } })

  // Pointer leave resumes 2500ms timer; clicking chip emits bubble-action without bubbling to body
  bubble.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(bubble.classList.contains('is-on')).toBe(true)
  chips[0]?.click()
  expect(api.report).toHaveBeenCalledWith({
    type: 'bubble-action',
    generation: 1,
    actionId: 'open-session',
    noticeId: 'diary-1',
    sessionId: 's-diary',
  })
  expect(bubble.classList.contains('is-on')).toBe(false)

  // 3 gentle awake clicks within 4s -> plays click pool ('wave'), shows playful bubble, reports petting gesture
  const body = container.querySelector<HTMLElement>('[data-pet-body]')
  expect(body).not.toBeNull()
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))

  expect(players[0]?.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'wave' }), expect.anything())
  expect(bubble.textContent).toMatch(/好痒呀|好安心/u)
  expect(container.querySelector('[data-pet-heart-pulse]')).not.toBeNull()
  expect(api.report).toHaveBeenCalledWith({
    type: 'gesture',
    generation: 1,
    kind: 'petting',
    gestureId: 1,
  })

  // Within 30s cooldown -> no second gesture report
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  body?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  const gestureReports = api.report.mock.calls.filter(([ev]) => ev.type === 'gesture')
  expect(gestureReports).toHaveLength(1)

  // Explain notice with reaction + draft plays reaction clip and pre-fills composer on quick-chat click
  dispatch({
    type: 'notice',
    generation: 1,
    text: '「指针引用」有点绕？我们拆开看~',
    noticeId: 'exp-doc-1',
    priority: 'interactive',
    reaction: 'confused',
    actions: [
      { id: 'quick-chat', label: '聊两句', primary: true, draft: '关于「指针引用」（借用生命周期），能再帮我拆解一下吗？' },
      { id: 'dismiss', label: '继续' },
    ],
  })
  const quickChatChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="quick-chat"]')
  quickChatChip?.click()
  const composerInput = container.querySelector<HTMLInputElement>('[data-pet-input]')
  expect(composerInput?.value).toBe('关于「指针引用」（借用生命周期），能再帮我拆解一下吗？')
})

it('renders hover dock quick buttons for feed, sleep, and switch-action and prefers real eating clips', async () => {
  const rich = appearance()
  rich.assets = [
    ...rich.assets,
    { name: '侧身急躁跑', role: 'action', mime: 'video/webm', dataBase64: btoa('run'), digest: '1'.repeat(64) },
    { name: '吃饭·碗饭', role: 'action', mime: 'video/webm', dataBase64: btoa('rice'), digest: '2'.repeat(64) },
    { name: '哈欠连天', role: 'action', mime: 'video/webm', dataBase64: btoa('yawn'), digest: '3'.repeat(64) },
  ]
  rich.catalog = {
    ...rich.catalog,
    actions: [
      ...rich.catalog.actions,
      { name: '侧身急躁跑', role: 'action', pool: 'baifan' },
      { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
      { name: '哈欠连天', role: 'action', pool: 'category', category: '小动作' },
    ],
  }
  const { container, api, players, dispatch } = await activated(rich)
  const dockEl = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const chatBtnEl = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  const callBtnEl = container.querySelector<HTMLButtonElement>('[data-pet-call]')!
  const talkBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-talk]')
  const feedBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-feed]')
  const sleepBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-sleep]')
  const actionBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-action]')
  expect(dockEl.querySelector('.pet-dock-divider')).not.toBeNull()
  expect(chatBtnEl.title).toBe('打字聊天（L）')
  expect(callBtnEl.title).toBe('点击语音通话 · 长按说话')
  expect(talkBtn?.hidden).toBe(false)
  expect(talkBtn?.textContent).toBe('搭话')
  expect(talkBtn?.title).toBe('让大肥鱼随便聊聊')
  expect(feedBtn?.hidden).toBe(false)
  expect(feedBtn?.title).toBe('给大肥鱼投喂')
  expect(sleepBtn?.hidden).toBe(false)
  expect(sleepBtn?.textContent).toBe('睡觉')
  expect(sleepBtn?.title).toBe('哄去睡觉 / 叫醒')
  expect(actionBtn?.hidden).toBe(false)
  expect(actionBtn?.title).toBe('随机换一个动作')
  expect(container.querySelector('[data-pet-feed-treat="meal"]')?.textContent).toBe('热乎饭')
  expect(container.querySelector('[data-pet-feed-treat="token"]')?.textContent).toBe('能量小零食')

  // Single gentle body tap shows an immediate warm bubble and heart pulse
  const bodyEl = container.querySelector<HTMLElement>('[data-pet-body]')
  const bubbleEl = container.querySelector<HTMLElement>('.pet-bubble')
  bodyEl?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(bubbleEl?.classList.contains('is-on')).toBe(true)
  expect(bubbleEl?.textContent?.trim().length).toBeGreaterThan(0)

  talkBtn?.click()
  expect(api.report).toHaveBeenCalledWith({
    type: 'bubble-action',
    generation: 1,
    actionId: 'spark-chat',
  })

  // Hover status pill stays hidden while a speech bubble is visible, and surfaces companion state once bubble clears
  dispatch({
    type: 'command',
    command: { kind: 'companion-state', generation: 1, activity: '傍晚散步与晚餐', moodLabel: '心情暖洋洋' },
  })
  const statusPill = container.querySelector<HTMLElement>('[data-pet-status-pill]')
  expect(statusPill?.hidden).toBe(true)
  bodyEl?.dispatchEvent(new Event('pointerenter'))
  expect(statusPill?.hidden).toBe(true)
  dispatch({ type: 'notice', generation: 1, text: '' })
  bodyEl?.dispatchEvent(new Event('pointerenter'))
  expect(statusPill?.hidden).toBe(false)
  expect(statusPill?.textContent).toBe('傍晚散步与晚餐 · 心情暖洋洋')
  bodyEl?.dispatchEvent(new Event('pointerleave'))
  expect(statusPill?.hidden).toBe(true)

  // Mini chat log records recent conversation turns and shows above composer when opened
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')
  const composerInputEl = container.querySelector<HTMLInputElement>('[data-pet-input]')
  const composerForm = container.querySelector<HTMLFormElement>('[data-pet-composer]')
  const chatLogEl = container.querySelector<HTMLElement>('[data-pet-chat-log]')
  chatBtn?.click()
  if (composerInputEl && composerForm) {
    composerInputEl.value = '今天在忙什么呀'
    composerForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }
  dispatch({ type: 'notice', generation: 1, text: '在散步等晚饭呢～', noticeId: 'chat-reply-1', priority: 'interactive' })
  chatBtn?.click()
  expect(chatLogEl?.hidden).toBe(false)
  expect(chatLogEl?.textContent).toContain('我：今天在忙什么呀')
  expect(chatLogEl?.textContent).toContain('大肥鱼：在散步等晚饭呢～')

  const feedPlayCallsBefore = players[0]?.play.mock.calls.length ?? 0
  feedBtn?.click()
  expect(players[0]?.play.mock.calls.length ?? 0).toBeGreaterThan(feedPlayCallsBefore)
  expect(api.report).toHaveBeenCalledWith({
    type: 'feeding',
    generation: 1,
    treat: 'meal',
  })

  actionBtn?.click()
  expect(players[0]?.play).toHaveBeenCalled()

  sleepBtn?.click()
  expect(sleepBtn?.textContent).toBe('起来')
})

it('supports 3 interactive bubble actions and voice-reply hold-to-talk vs short-click', async () => {
  const { container, api, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!

  dispatch({
    type: 'notice',
    generation: 1,
    text: '晚上好呀，聊两句？',
    noticeId: 'proactive-voice-1',
    priority: 'interactive',
    actions: [
      { id: 'voice-reply', label: '语音回她', primary: true },
      { id: 'quick-chat', label: '打字回', draft: '嗯嗯' },
      { id: 'start-call', label: '连续通话' },
    ],
  })

  const chips = bubble.querySelectorAll<HTMLButtonElement>('[data-pet-bubble-action]')
  expect(chips).toHaveLength(3)
  const voiceChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!

  // Short click emits bubble-action 'voice-reply'
  voiceChip.click()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'bubble-action',
    generation: 1,
    actionId: 'voice-reply',
    noticeId: 'proactive-voice-1',
  }))

  // Re-open bubble and hold voice-reply >= 180ms -> emits ptt-voice active:true then false on release
  vi.useFakeTimers()
  try {
    dispatch({
      type: 'notice',
      generation: 1,
      text: '按住试试看',
      noticeId: 'proactive-voice-2',
      priority: 'interactive',
      actions: [{ id: 'voice-reply', label: '语音回她', primary: true }],
    })
    const holdChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
    holdChip.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    vi.advanceTimersByTime(190)
    expect(api.report).toHaveBeenCalledWith({
      type: 'ptt-voice',
      generation: 1,
      active: true,
    })
    holdChip.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    expect(api.report).toHaveBeenCalledWith({
      type: 'ptt-voice',
      generation: 1,
      active: false,
    })
  } finally {
    vi.useRealTimers()
  }
})

it('keeps window-level voice-reply hold alive across DOM replacement and lostpointercapture while guarding pointerId and pre-180ms replacement', async () => {
  const { container, api, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  vi.useFakeTimers()
  try {
    // 1. Pre-180ms replacement cancels pending holdTimer cleanly
    dispatch({
      type: 'notice',
      generation: 1,
      text: '聊两句吗？',
      priority: 'interactive',
      actions: [{ id: 'voice-reply', label: '语音回她', primary: true }],
    })
    const earlyChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
    earlyChip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11 }))
    await vi.advanceTimersByTimeAsync(90)
    dispatch({ type: 'notice', generation: 1, text: '被别的消息替换了' })
    await vi.advanceTimersByTimeAsync(200)
    expect(api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ptt-voice' }))

    // 2. Post-180ms hold survives replaceChildren + lostpointercapture when !chip.isConnected and releases on matching window pointerId
    dispatch({
      type: 'notice',
      generation: 1,
      text: '按住说话试试',
      priority: 'interactive',
      actions: [{ id: 'voice-reply', label: '语音回她', primary: true }],
    })
    const holdChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
    expect(holdChip.title).not.toContain('Alt+Space')
    const callBtn = container.querySelector<HTMLButtonElement>('[data-pet-call]')!
    expect(callBtn.title).toContain('点击')
    expect(callBtn.title).toContain('长按')
    expect(callBtn.title).not.toContain('Alt+Space')

    holdChip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 22 }))
    await vi.advanceTimersByTimeAsync(190)
    expect(api.report).toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: true })

    // Simulate desktop-bridge replacing the bubble with voice-reply-cancel (>=50s TTL)
    dispatch({
      type: 'notice',
      generation: 1,
      text: '正在听你说，松开即发送…',
      priority: 'interactive',
      actions: [{ id: 'voice-reply-cancel', label: '取消' }],
    })
    expect(holdChip.isConnected).toBe(false)
    holdChip.dispatchEvent(new Event('lostpointercapture'))
    expect(api.report).not.toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: false })

    // Voice capture bubble survives beyond 12s
    await vi.advanceTimersByTimeAsync(20_000)
    expect(bubble.classList.contains('is-on')).toBe(true)

    // Mismatched pointerId release is ignored; matching pointerId on window ends hold
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 99 }))
    expect(api.report).not.toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: false })
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 22 }))
    expect(api.report).toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: false })
  } finally {
    vi.useRealTimers()
  }
})

it('uses max-content bubble CSS, ignores hidden dock during layoutStatus, and syncs input on bubble transitionend', async () => {
  const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  expect(css).toContain('width: max-content;')

  const { container, api, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const dock = container.querySelector<HTMLElement>('.pet-dock')!
  dock.classList.remove('is-visible')
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 50, top: 50, bottom: 100, left: 0, right: 320, width: 320, height: 50, toJSON: () => ({}),
  })
  bubble.style.left = '99px'
  Object.defineProperty(bubble, 'offsetWidth', { configurable: true, value: 180 })
  Object.defineProperty(bubble, 'offsetHeight', { configurable: true, value: 48 })

  const beforeCalls = api.input.mock.calls.length
  dispatch({ type: 'notice', generation: 1, text: '居中宽度检测' })
  // Hidden dock top=50 should NOT mark a 48px-tall bubble as obscured
  expect(bubble.classList.contains('is-obscured')).toBe(false)
  expect(bubble.style.left).not.toBe('99px')

  bubble.dispatchEvent(new Event('transitionend'))
  await flush()
  expect(api.input.mock.calls.length).toBeGreaterThan(beforeCalls)
})

it('resets statusHovered when rendering non-interactive bubbles, keeps PTT pointer capture regions open, and ignores tickle in poke count', async () => {
  const { container, api, dispatch, players } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const callBtn = container.querySelector<HTMLButtonElement>('[data-pet-call]')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!

  vi.useFakeTimers()
  try {
    // 1. Recall-only replacement keeps hover hold until pointerleave, while plain non-action bubbles reset statusHovered so TTL runs.
    dispatch({
      type: 'notice',
      generation: 1,
      text: '可点提示',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '好的' }],
    })
    bubble.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    dispatch({ type: 'notice', generation: 1, text: '普通提示' })
    expect(bubble.classList.contains('has-actions')).toBe(true)
    await vi.advanceTimersByTimeAsync(6500)
    expect(bubble.classList.contains('is-on')).toBe(true)
    bubble.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(6500)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // Once recall history has cleared, replacing a hovered non-action bubble resets statusHovered so TTL runs
    dispatch({ type: 'notice', generation: 1, text: '第一条普通提示' })
    bubble.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    dispatch({ type: 'notice', generation: 1, text: '纯普通提示' })
    expect(bubble.classList.contains('has-actions')).toBe(false)
    await vi.advanceTimersByTimeAsync(6500)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // 2. Active PTT hold omits body/rects while setting interactive=true, and preserves mic error notice on release.
    callBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 31 }))
    const downState = api.input.mock.calls.at(-1)?.[1]
    expect(downState?.interactive).toBe(true)
    expect(downState?.body).toBeUndefined()
    expect(downState?.rects).toBeUndefined()

    await vi.advanceTimersByTimeAsync(230)
    expect(api.report).toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: true })
    dispatch({ type: 'notice', generation: 1, text: '无法开启麦克风，请检查系统权限' })
    callBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 31 }))
    expect(bubble.textContent).toBe('无法开启麦克风，请检查系统权限')
    const releasedState = api.input.mock.calls.at(-1)?.[1]
    expect(releasedState?.body).toBeDefined()

    // 3. Belly tickle clicks do not advance the 4-click upset counter across rich affect clips.
    const rich = appearance()
    rich.requestId = 'prepare-rich'
    rich.appearanceRevision = 2
    rich.catalog = {
      ...rich.catalog,
      actions: [
        ...rich.catalog.actions,
        { name: '点击回应-挠痒咯咯笑', role: 'action', pool: 'click' },
        { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
      ],
    }
    dispatch({ type: 'appearance', appearance: rich })
    players.at(-1)!.resolve()
    await flush()
    dispatch({ type: 'activate', generation: 1, requestId: 'prepare-rich', appearanceRevision: 2 })
    await flush()
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 100, left: 100, top: 100, width: 120, height: 160, right: 220, bottom: 260, toJSON: () => ({}),
    })
    for (let i = 0; i < 4; i++) {
      body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 150, clientY: 210 }))
    }
    expect(api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'poke' }))
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'tickle' }))

    // 4. Unplugging a secondary monitor during displays update clamps out-of-bounds motion without throwing,
    // and generation upgrade clears callRequested/callPanel.
    dispatch({
      type: 'displays',
      displays: [
        { bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 760 } },
        { bounds: { x: 1280, y: 0, width: 1280, height: 800 }, workArea: { x: 1280, y: 0, width: 1280, height: 760 } },
      ],
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 1400, y: 100, width: 240, height: 180 }, viewport: { x: 1280, y: 0, width: 1280, height: 760 } },
    })
    dispatch({ type: 'notice', generation: 1, text: '通话中', call: 'connected', sessionId: 's1' })
    dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 760 } }] })
    dispatch({ type: 'init', generation: 2, layout: { bounds: { x: 100, y: 100, width: 240, height: 180 }, viewport: { x: 0, y: 0, width: 1280, height: 760 } } })
    const callPanel = container.querySelector<HTMLElement>('.pet-call-panel')
    expect(callPanel?.hidden).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('adapts bubble TTL, holds bubbles while TTS speaks, fires instant barge-in stop-request, and routes notice actionHint cleanly', async () => {
  const rich = appearance()
  rich.catalog = {
    ...rich.catalog,
    actions: [
      ...rich.catalog.actions,
      { name: '动物环绕', role: 'action', pool: 'category', category: '玩耍' },
      { name: '期待开饭', role: 'action', pool: 'baifan' },
    ],
  }
  const { container, api, dispatch, players } = await activated(rich)
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!

  vi.useFakeTimers()
  try {
    // 1. TTS `speaking: true` pauses bubble auto-expiry, and `speaking: false` grants a 4-8s reply window
    dispatch({
      type: 'notice',
      generation: 1,
      text: '长话短说这一句我会陪你慢慢听完的哦～',
      priority: 'interactive',
      actionHint: 'comfort',
    })
    expect(players[0]?.play).toHaveBeenCalledWith(expect.objectContaining({ name: '动物环绕' }), expect.any(Object))
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(bubble.classList.contains('is-on')).toBe(true)

    // Barge-in on body click while speaking immediately reports `stop-request` (<100ms)
    body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(api.report).toHaveBeenCalledWith({ type: 'stop-request', generation: 1 })

    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(bubble.classList.contains('is-on')).toBe(true)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // 2. focus-silent suppresses ambient notice actionHint choreography
    const playCallsBeforeSilent = players[0]?.play.mock.calls.length ?? 0
    dispatch({ type: 'command', command: { kind: 'companion-state', generation: 1, vibePreset: 'focus-silent' } })
    dispatch({ type: 'notice', generation: 1, text: '静默条', actionHint: 'hungry' })
    const silentPlayNames = (players[0]?.play.mock.calls.slice(playCallsBeforeSilent) ?? []).map(call => call[0]?.name)
    expect(silentPlayNames).not.toContain('期待开饭')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps speech bubble visible without obscured class when hovering body/dock, suppresses statusPill, and renders clickable multi-session work pills', async () => {
  const rich = appearance()
  const { container, api, dispatch } = await activated(rich)
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const pill = container.querySelector<HTMLElement>('[data-pet-status-pill]')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!

  vi.useFakeTimers()
  try {
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, activity: '睡前整理', moodLabel: '被安抚好多了' },
    })
    dispatch({
      type: 'notice',
      generation: 1,
      text: '嘿嘿，这颗 Token 脆脆的，谢啦！你也来一口？',
      priority: 'interactive',
    })
    expect(bubble.classList.contains('is-on')).toBe(true)

    dispatch({
      type: 'command',
      command: { kind: 'speaking', generation: 1, speaking: true, level: 0.72 },
    })
    expect(bubble.classList.contains('is-speaking')).toBe(true)
    expect(bubble.querySelector('.pet-bubble-wave')).not.toBeNull()

    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    expect(bubble.classList.contains('is-on')).toBe(true)
    expect(bubble.classList.contains('is-obscured')).toBe(false)
    expect(pill.hidden).toBe(true)

    // Hovering over the pet body pauses bubble auto-expiry so subtitles stay readable.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(bubble.classList.contains('is-on')).toBe(true)

    body.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    dock.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    dispatch({
      type: 'command',
      command: { kind: 'speaking', generation: 1, speaking: false },
    })
    await vi.advanceTimersByTimeAsync(9_000)
    expect(bubble.classList.contains('is-on')).toBe(false)
    expect(bubble.classList.contains('is-speaking')).toBe(false)

    // Multi-session parallel work pills render cleanly and route clicks to open-session.
    dispatch({
      type: 'command',
      command: {
        kind: 'work',
        generation: 1,
        state: 'working',
        task: '编辑文件',
        sessions: [
          { sessionId: 'sess-alpha', title: '修复字幕', state: 'working', task: '编辑文件', updatedAt: Date.now() },
          { sessionId: 'sess-beta', title: '打包检查', state: 'waiting', task: '确认参数', updatedAt: Date.now() },
        ],
      },
    })
    const workPills = container.querySelectorAll<HTMLButtonElement>('.pet-work-pill')
    expect(workPills).toHaveLength(2)
    expect(workPills[0]?.textContent).toContain('修复字幕')
    workPills[1]!.click()
    expect(api.report).toHaveBeenCalledWith({
      type: 'bubble-action',
      generation: 1,
      actionId: 'open-session',
      sessionId: 'sess-beta',
    })
  } finally {
    vi.useRealTimers()
  }
})

it('positions bubble above statusPill without shrinking minY, hides pill only on collision, and preserves body/dock hover keepalive', async () => {
  const { container, dispatch } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const pill = container.querySelector<HTMLElement>('[data-pet-status-pill]')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!

  vi.useFakeTimers()
  try {
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, activity: '正在整理笔记', moodLabel: '心情平静' },
    })
    Object.defineProperties(bubble, { offsetWidth: { value: 200, configurable: true }, offsetHeight: { value: 48, configurable: true } })
    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(140, 206, 140, 22))
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 100, y: 200, width: 320, height: 320 }, viewport: { x: 0, y: 0, width: 1200, height: 900 } },
    })

    // Hovering body hides statusPill while a bubble is open so the bubble never shifts upward
    dispatch({ type: 'notice', generation: 1, text: '我一直在旁边陪你哦～' })
    const initialBubbleTop = parseFloat(bubble.style.top) + 200
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    expect(pill.hidden).toBe(true)
    expect(bubble.classList.contains('is-off-head')).toBe(false)
    expect(bubble.classList.contains('is-obscured')).toBe(false)
    const hoveredBubbleTop = parseFloat(bubble.style.top) + 200
    expect(hoveredBubbleTop).toBe(initialBubbleTop)

    // Plain bubble keepalive persists while hovering body beyond normal TTL
    await vi.advanceTimersByTimeAsync(12_000)
    expect(bubble.classList.contains('is-on')).toBe(true)

    // After the bubble clears while still hovered, statusPill reappears cleanly
    body.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(bubble.classList.contains('is-on')).toBe(false)
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    expect(pill.hidden).toBe(false)
    body.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
    expect(pill.hidden).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('recovers speakingHold on interrupted captions or cleared bubbles, and restores workRail after sleep', async () => {
  const { container, dispatch, players } = await activated()
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!

  vi.useFakeTimers()
  try {
    // 1. speakingHold recovers when speaking:false arrives with a mismatched caption id
    dispatch({ type: 'notice', generation: 1, text: '先说第一句' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    dispatch({ type: 'notice', generation: 1, text: '被新气泡打断了' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false, caption: { id: 'stale-cap' } } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // 2. speakingHold resets when bubble is cleared directly
    dispatch({ type: 'notice', generation: 1, text: '再次开口' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    dispatch({ type: 'notice', generation: 1, text: '' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
    dispatch({ type: 'notice', generation: 1, text: '清完后的新消息' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // 3. workRail clears on soft-sleep and restores cleanly via resumeWork without bogus single-session bubble
    const sessions = [
      { sessionId: 's-1', title: '任务一', state: 'working' as const, task: '跑测试', updatedAt: 100 },
      { sessionId: 's-2', title: '任务二', state: 'waiting' as const, task: '待确认', updatedAt: 90 },
    ]
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '跑测试', sessions } })
    expect(rail.hidden).toBe(false)
    expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(2)

    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: true } })
    expect(rail.hidden).toBe(true)

    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: false } })
    expect(rail.hidden).toBe(false)
    expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(2)
    expect(bubble.classList.contains('is-on')).toBe(false)

    // Local click animation finishing resumes workRail cleanly
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const lastCall = players[0]!.play.mock.calls.at(-1)?.[0]
    if (lastCall) {
      players[0]!.options.onReceipt({ ...lastCall, status: 'ended' })
    }
    expect(rail.hidden).toBe(false)
    expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

it('stacks above-composer chat log above failed-inputs, syncs chatLog on composer.hidden changes, clamps controls, and guards drag-release barge-in', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!
  const failed = container.querySelector<HTMLElement>('[data-pet-failed-inputs]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const callPanel = container.querySelector<HTMLElement>('[data-pet-call-panel]')!
  const stack = form.parentElement!

  // Trigger a failed chat input and a chat turn
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  input.value = '失败的消息'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const req = api.report.mock.calls.find(([ev]) => ev.type === 'input-request')?.[0] as { requestId: string; attemptId: string }
  dispatch({ type: 'notice', generation: 1, text: '发送失败', chat: 'failed', requestId: req.requestId, attemptId: req.attemptId })
  expect(form.hidden).toBe(false)
  expect(failed.hidden).toBe(false)
  expect(chatLog.hidden).toBe(false)

  // When near bottom edge with failed-inputs visible, .is-above offsets above failedInputs without overlapping
  vi.spyOn(stack, 'getBoundingClientRect').mockReturnValue(new DOMRect(960, 740, 220, 40))
  vi.spyOn(failed, 'getBoundingClientRect').mockReturnValue(new DOMRect(960, 680, 220, 54))
  Object.defineProperty(dock, 'offsetWidth', { value: 260, configurable: true })
  Object.defineProperty(callPanel, 'offsetWidth', { value: 220, configurable: true })
  dispatch({
    type: 'layout',
    generation: 1,
    layout: { bounds: { x: 1060, y: 500, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 800 } },
  })
  expect(chatLog.classList.contains('is-above')).toBe(true)
  expect(chatLog.style.getPropertyValue('--pet-chat-log-above-offset')).toBe('66px')

  // Edge-clamped dock stays inside [minX=4, maxX=1196]
  const dockLeft = parseFloat(dock.style.left) + 1060
  expect(dockLeft + 130).toBeLessThanOrEqual(1196)

  // Switching to call panel hides composer and hides chatLog synchronously
  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  expect(form.hidden).toBe(true)
  expect(chatLog.hidden).toBe(true)
  const callLeft = parseFloat(callPanel.style.left) + 1060
  expect(callLeft + 110).toBeLessThanOrEqual(1196)

  // Drag-release click does not fire stop-request while speaking, whereas normal click does
  dispatch({ type: 'notice', generation: 1, text: '通话结束', call: 'ended' })
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', 100, 100, 1))
  window.dispatchEvent(pointer('pointermove', 130, 100, 1))
  window.dispatchEvent(pointer('pointerup', 130, 100, 1))
  body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(api.report).not.toHaveBeenCalledWith({ type: 'stop-request', generation: 1 })
})

it('wires + file staging with mode switch, thinking indicator, expandable 5-session work rail, and bubble progress pause', async () => {
  const { container, api, dispatch } = await activated()
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const plus = container.querySelector<HTMLButtonElement>('[data-pet-attach]')!
  const fileInput = container.querySelector<HTMLInputElement>('[data-pet-file-input]')!
  const stagedBar = container.querySelector<HTMLElement>('[data-pet-staged-files]')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!
  const status = container.querySelector<HTMLElement>('.pet-bubble')!
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!

  // 1. Open composer, stage 2 files, remove 1, toggle mode to kb, submit with question
  chatBtn.click()
  const clickPickerSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {})
  plus.click()
  expect(clickPickerSpy).toHaveBeenCalledTimes(1)

  const docFile = new File(['hello notes'], 'spec.md', { type: 'text/markdown' })
  const extraFile = new File(['extra'], 'draft.txt', { type: 'text/plain' })
  Object.defineProperty(fileInput, 'files', { value: [docFile, extraFile], configurable: true })
  fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  expect(stagedBar.hidden).toBe(false)
  expect(plus.classList.contains('has-files')).toBe(true)
  expect(stagedBar.querySelectorAll('.pet-staged-chip')).toHaveLength(2)

  // Remove second file and switch mode to 存入知识库
  stagedBar.querySelector<HTMLButtonElement>('[data-pet-remove-staged="1"]')!.click()
  expect(stagedBar.querySelectorAll('.pet-staged-chip')).toHaveLength(1)
  stagedBar.querySelector<HTMLButtonElement>('[data-pet-staged-mode="kb"]')!.click()
  expect(stagedBar.querySelector<HTMLButtonElement>('[data-pet-staged-mode="kb"]')?.getAttribute('aria-pressed')).toBe('true')

  input.value = '帮我归档这份文档'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flush()

  expect(stagedBar.hidden).toBe(true)
  expect(plus.classList.contains('has-files')).toBe(false)
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'drop-files',
    generation: 1,
    mode: 'kb',
    inlineText: '帮我归档这份文档\n\nhello notes',
  }))
  expect(chatLog.hidden).toBe(false)
  expect(chatLog.querySelector('.pet-chat-file-pill')?.textContent).toBe('spec.md')
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()

  // Receiving a pet reply clears the thinking indicator and appends pet bubble
  dispatch({ type: 'notice', generation: 1, noticeId: 'drop-reply-1', text: '好嘞，已经收进知识库啦！' })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).toBeNull()
  expect(chatLog.textContent).toContain('大肥鱼：好嘞，已经收进知识库啦！')

  // Clicking 清空 asks for confirmation first; confirming hides and clears local chat log
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear]')!.click()
  expect(chatLog.hidden).toBe(false)
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear-confirm]')!.click()
  expect(chatLog.hidden).toBe(true)

  // 2. Bubble progress bar preserves exact textContent and pauses when speaking
  dispatch({ type: 'notice', generation: 1, text: '纯文字字幕' })
  expect(status.textContent).toBe('纯文字字幕')
  expect(status.querySelector('.pet-bubble-progress')).not.toBeNull()
  expect(status.style.getPropertyValue('--pet-bubble-ttl')).toBe('5000ms')
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
  expect(status.dataset.bubblePaused).toBe('true')
  dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
  expect(status.dataset.bubblePaused).toBeUndefined()

  // 3. Multi-session parallel work rail with 5 sessions shows parallel header, alert badge, and expandable +2 button
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'working',
      task: '修改组件',
      sessions: [
        { sessionId: 's1', state: 'working', title: '前端重构', task: '修改组件', updatedAt: 500 },
        { sessionId: 's2', state: 'waiting', title: '代码审查', task: '等待确认', updatedAt: 400 },
        { sessionId: 's3', state: 'thinking', title: '写单测', task: '', updatedAt: 300 },
        { sessionId: 's4', state: 'result', title: '打包产物', task: '生成校验', updatedAt: 200 },
        { sessionId: 's5', state: 'success', title: '文档同步', task: '', updatedAt: 100 },
      ],
    },
  })
  expect(rail.hidden).toBe(false)
  expect(rail.dataset.multiSession).toBe('true')
  expect(rail.querySelector('.pet-work-rail-count')?.textContent).toBe('5 个会话并行')
  expect(rail.querySelector('.pet-work-rail-alert')?.textContent).toBe('1 待确认')
  expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(3)
  expect(rail.querySelector('.pet-work-state-tag')?.textContent).toBe('处理中')

  const moreBtn = rail.querySelector<HTMLButtonElement>('[data-pet-work-more]')!
  expect(moreBtn.getAttribute('aria-expanded')).toBe('false')
  moreBtn.click()
  expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(5)
  expect(rail.querySelector<HTMLButtonElement>('[data-pet-work-more]')?.getAttribute('aria-expanded')).toBe('true')
  rail.querySelector<HTMLButtonElement>('[data-pet-work-more]')!.click()
  expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(3)
})

it('preserves active sibling sessions after terminal work clip ends, updates pills in-place, clears staged files on call/todo, handles drop-files failure, caps inlineImages at 6, and resyncs bubble progress TTL', async () => {
  const rich = appearance()
  rich.assets = [
    ...rich.assets,
    { name: 'work-err', role: 'action', mime: 'video/webm', dataBase64: btoa('err'), digest: '7'.repeat(64) },
    { name: 'work-run', role: 'action', mime: 'video/webm', dataBase64: btoa('run'), digest: '8'.repeat(64) },
  ]
  rich.catalog = {
    ...rich.catalog,
    actions: [
      ...rich.catalog.actions,
      { name: 'work-run', role: 'action', pool: 'event', category: 'workStatus' },
      { name: 'work-err', role: 'action', pool: 'event', category: 'workStatus' },
    ],
  }
  const { container, api, dispatch, players } = await activated(rich)
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!
  const status = container.querySelector<HTMLElement>('.pet-bubble')!
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const fileInput = container.querySelector<HTMLInputElement>('[data-pet-file-input]')!
  const stagedBar = container.querySelector<HTMLElement>('[data-pet-staged-files]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!

  // 1. Multi-session work: session A fails (error) while session B is still working.
  // When the one-shot error clip ends, workRail MUST NOT be wiped out; session B stays active and pills update in-place.
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'error',
      task: '构建失败',
      sessions: [
        { sessionId: 's-err', title: '构建会话', state: 'error', task: '构建失败', updatedAt: 200 },
        { sessionId: 's-run', title: '测试会话', state: 'working', task: '执行单测', updatedAt: 190 },
      ],
    },
  })
  const firstRunPill = rail.querySelector<HTMLButtonElement>('[data-pet-work-session="s-run"]')!
  expect(firstRunPill).not.toBeNull()
  expect(firstRunPill.classList.contains('is-entering')).toBe(true)

  const errPlayCmd = players[0]!.play.mock.calls.at(-1)?.[0]
  expect(errPlayCmd).toBeDefined()
  players[0]!.options.onReceipt({ ...errPlayCmd!, status: 'ended' })

  expect(rail.hidden).toBe(false)
  expect(rail.querySelectorAll('.pet-work-pill')).toHaveLength(2)
  const sameRunPill = rail.querySelector<HTMLButtonElement>('[data-pet-work-session="s-run"]')!
  expect(sameRunPill).toBe(firstRunPill)

  // Updating session B's task patches the existing pill DOM node in-place without re-entering animation
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'working',
      task: '整理覆盖率',
      sessions: [
        { sessionId: 's-err', title: '构建会话', state: 'error', task: '构建失败', updatedAt: 200 },
        { sessionId: 's-run', title: '测试会话', state: 'working', task: '整理覆盖率', updatedAt: 210 },
      ],
    },
  })
  expect(rail.querySelector<HTMLButtonElement>('[data-pet-work-session="s-run"]')).toBe(firstRunPill)
  expect(firstRunPill.classList.contains('is-entering')).toBe(false)
  expect(firstRunPill.querySelector('.pet-work-sub')?.textContent).toBe('整理覆盖率')

  // Sleeping clears workRail AND immediately invokes api.input so no stale hit rect remains
  const inputCallsBeforeSleep = api.input.mock.calls.length
  dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: true } })
  expect(rail.hidden).toBe(true)
  expect(api.input.mock.calls.length).toBeGreaterThan(inputCallsBeforeSleep)
  dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: false } })

  // 2. Staged files hide cleanly on incoming call notice (no orphaned .pet-staged-files)
  chatBtn.click()
  const f1 = new File(['alpha'], 'a.txt', { type: 'text/plain' })
  const f2 = new File(['beta'], 'b.txt', { type: 'text/plain' })
  Object.defineProperty(fileInput, 'files', { value: [f1, f2], configurable: true })
  fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  expect(stagedBar.hidden).toBe(false)

  dispatch({ type: 'notice', generation: 1, text: '通话中', call: 'connected', sessionId: 's-call' })
  expect(form.hidden).toBe(true)
  expect(stagedBar.hidden).toBe(true)
  dispatch({ type: 'notice', generation: 1, text: '通话结束', call: 'ended' })

  // 3. Submitting 2 pathless text files preserves both, and report rejection clears thinking indicator cleanly
  chatBtn.click()
  expect(stagedBar.hidden).toBe(false)
  api.report.mockRejectedValueOnce(new Error('ipc rejected'))
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => {
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
      type: 'drop-files',
      inlineText: 'alpha\n\nbeta',
    }))
  })
  await vi.waitFor(() => {
    expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).toBeNull()
  })

  // 4. Attaching 7 pathless PNG files caps inlineImages at 6 (matching Host MAX_RICH_INLINE_IMAGES)
  const pngBytes = new Uint8Array([137, 80, 78, 71])
  const sevenImages = Array.from({ length: 7 }, (_, i) => new File([pngBytes], `img-${String(i + 1)}.png`, { type: 'image/png' }))
  Object.defineProperty(fileInput, 'files', { value: sevenImages, configurable: true })
  fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => {
    const dropCall = api.report.mock.calls.findLast(([ev]) => ev.type === 'drop-files')?.[0] as
      | Extract<import('@deepseek-ai/dsh-avenlo-pet/desktop').PetDesktopEvent, { type: 'drop-files' }>
      | undefined
    expect(dropCall?.inlineImages).toHaveLength(6)
  })

  // 5. Speaking end resyncs --pet-bubble-ttl and expiry removes is-speaking & data-bubble-paused
  vi.useFakeTimers()
  try {
    dispatch({ type: 'notice', generation: 1, text: '播报同步测试' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    expect(status.dataset.bubblePaused).toBe('true')
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
    expect(status.dataset.bubblePaused).toBeUndefined()
    expect(status.style.getPropertyValue('--pet-bubble-ttl')).toBe('4000ms')
    await vi.advanceTimersByTimeAsync(4_100)
    expect(status.classList.contains('is-on')).toBe(false)
    expect(status.classList.contains('is-speaking')).toBe(false)
    expect(status.dataset.bubblePaused).toBeUndefined()
    expect(status.style.getPropertyValue('--pet-bubble-ttl')).toBe('')
  } finally {
    vi.useRealTimers()
  }
})

it('uses dynamic companion petName in chat log and drop badge while omitting redundant waiting subtitles', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!
  const dropBadge = container.querySelector<HTMLElement>('.pet-drop-badge')!
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!

  dispatch({ type: 'command', command: { kind: 'companion-state', generation: 1, petName: '小橘' } })
  expect(dropBadge.textContent).toBe('松手喂给小橘阅读')

  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  chatBtn.click()
  input.value = '你好呀'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  const req = api.report.mock.calls.find(([ev]) => ev.type === 'input-request')?.[0] as { requestId: string; attemptId: string }
  dispatch({
    type: 'notice',
    generation: 1,
    text: '我在这里哦～',
    noticeId: `chat-reply-${req.requestId}`,
    priority: 'interactive',
  })
  chatBtn.click()
  expect(chatLog.textContent).toContain('小橘：我在这里哦～')
  expect(chatLog.textContent).not.toContain('大肥鱼：')
  chatBtn.click()

  const dropOverlay = container.querySelector<HTMLElement>('[data-pet-drop-overlay]')!
  const statusBubble = container.querySelector<HTMLElement>('.pet-bubble')!
  dispatch({ type: 'notice', generation: 1, text: '' })
  const dragEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(dragEnter, 'dataTransfer', {
    value: {
      types: ['Files'],
      files: [],
      items: [{ kind: 'file', type: 'text/plain' }],
    },
  })
  container.dispatchEvent(dragEnter)
  expect(dropBadge.textContent).toBe('松手喂给小橘阅读')
  expect(container.dataset.dropActive).toBe('true')
  expect(dropOverlay.hidden).toBe(false)
  expect(statusBubble.classList.contains('is-on')).toBe(false)
  expect(statusBubble.textContent).not.toContain('嗅嗅')
  expect(container.querySelector('[data-pet-drop-mode="ask"]')).not.toBeNull()
  expect(container.querySelector('[data-pet-drop-mode="kb"]')).not.toBeNull()
  expect(container.querySelector('[data-pet-drop-mode="organize"]')).not.toBeNull()
  vi.useFakeTimers()
  try {
    const dragLeaveNull = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperty(dragLeaveNull, 'relatedTarget', { value: null })
    container.dispatchEvent(dragLeaveNull)
    // Defers clear for 60ms over pointer-events: none children; subsequent dragover cancels flicker.
    expect(container.dataset.dropActive).toBe('true')
    expect(dropOverlay.hidden).toBe(false)
    vi.advanceTimersByTime(30)
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: { types: ['Files'], files: [], items: [{ kind: 'file', type: 'text/plain' }], dropEffect: 'none' },
    })
    container.dispatchEvent(dragOver)
    vi.advanceTimersByTime(100)
    expect(container.dataset.dropActive).toBe('true')
    expect(dropOverlay.hidden).toBe(false)

    // Without a follow-up drag event, relatedTarget: null clears after 60ms.
    container.dispatchEvent(dragLeaveNull)
    vi.advanceTimersByTime(59)
    expect(container.dataset.dropActive).toBe('true')
    vi.advanceTimersByTime(1)
    expect(container.dataset.dropActive).toBeUndefined()
    expect(dropOverlay.hidden).toBe(true)

    // A real outside Node clears synchronously without waiting for the 60ms timer.
    container.dispatchEvent(dragEnter)
    expect(container.dataset.dropActive).toBe('true')
    const dragLeaveOutside = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperty(dragLeaveOutside, 'relatedTarget', { value: document.body })
    container.dispatchEvent(dragLeaveOutside)
    expect(container.dataset.dropActive).toBeUndefined()
    expect(dropOverlay.hidden).toBe(true)
  } finally {
    vi.useRealTimers()
  }

  const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  const dropOverlayRule = /\.pet-drop-overlay\s*\{[^}]*\}/u.exec(css)?.[0] ?? ''
  expect(dropOverlayRule).toContain('background: transparent')
  expect(dropOverlayRule).not.toContain('backdrop-filter')
  expect(css).not.toContain('#pet-root[data-drop-active="true"]::before')
  expect(css).toContain('#pet-root[data-drop-active="true"] .pet-anchor::before')
  const dropHideRule = /#pet-root\[data-drop-active="true"\]\s*:is\([\s\S]*?\)\s*\{[^}]*\}/u.exec(css)?.[0] ?? ''
  for (const sel of [
    '.pet-dock', '.pet-status-pill', '.pet-bubble', '.pet-feed-tray', '.pet-work-rail',
    '.pet-composer-stack', '.pet-call-panel', '.pet-skydive-chip', '.pet-todo-panel', '.pet-history-panel',
  ]) {
    expect(dropHideRule).toContain(sel)
  }
  expect(css).toContain('--pet-accent-solid: #1d4ed8;')
  expect(css).toContain('--pet-accent-solid: #2563eb;')
  expect(css).toContain('--pet-on-accent: #ffffff;')
  expect(css).toMatch(
    /\.pet-icon\.is-ptt-active,\s*\.pet-bubble-chip\.is-ptt-active\s*\{[^}]*background:\s*var\(--pet-accent-solid\)/u,
  )
  expect(css).toMatch(
    /\.pet-icon\.is-ptt-active,\s*\.pet-bubble-chip\.is-ptt-active\s*\{[^}]*color:\s*var\(--pet-on-accent\)/u,
  )
  expect(css).toMatch(
    /\.pet-drop-mode-pill\.is-selected\s*\{[^}]*background:\s*var\(--pet-accent-solid\)[^}]*color:\s*var\(--pet-on-accent\)/u,
  )
  expect(css).toMatch(/\.pet-body\s*\{[^}]*left:\s*31\.25%[^}]*width:\s*37\.5%[^}]*top:\s*13\.89%[^}]*height:\s*79\.17%/u)
  expect(css).toMatch(/\.pet-bubble\.has-img\.has-actions\s+\.pet-bubble-img\s*\{[^}]*border:\s*1px solid var\(--pet-border\)/u)
  expect(css).toContain('.pet-bubble[data-danger="true"].has-img.has-actions .pet-bubble-img')

  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'working',
      task: '运行单元测试',
      sessions: [
        { sessionId: 's-wait', title: '审批中', state: 'waiting', task: '等待确认', updatedAt: 200 },
        { sessionId: 's-run', title: '单测会话', state: 'working', task: '运行单元测试', updatedAt: 100 },
      ],
    },
  })
  const waitPill = rail.querySelector('[data-pet-work-session="s-wait"]')!
  const runPill = rail.querySelector('[data-pet-work-session="s-run"]')!
  expect(waitPill.querySelector('.pet-work-sub')).toBeNull()
  expect(runPill.querySelector('.pet-work-sub')?.textContent).toBe('运行单元测试')
})

it('supports terminal work-pill dismiss, interactive bubble recall, and mini-chat sessionStorage + promote-session', async () => {
  window.sessionStorage.clear()
  const { container, api, dispatch } = await activated()
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!
  const status = container.querySelector<HTMLElement>('.pet-bubble')!

  // 1. Multi-session terminal work pill can be dismissed with ×, remains hidden for same version, and reappears on newer updatedAt
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'idle',
      sessions: [
        { sessionId: 's-done', title: '完成测试', state: 'success', task: '全部通过', updatedAt: 100 },
        { sessionId: 's-other', title: '备用会话', state: 'success', task: '已就绪', updatedAt: 90 },
      ],
    },
  })
  const dismissBtn = rail.querySelector<HTMLButtonElement>('[data-pet-work-dismiss="s-done"]')
  expect(dismissBtn).not.toBeNull()
  dismissBtn!.click()
  expect(rail.querySelector('[data-pet-work-session="s-done"]')).toBeNull()

  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'idle',
      sessions: [
        { sessionId: 's-done', title: '完成测试', state: 'success', task: '全部通过', updatedAt: 100 },
        { sessionId: 's-other', title: '备用会话', state: 'success', task: '已就绪', updatedAt: 90 },
      ],
    },
  })
  expect(rail.querySelector('[data-pet-work-session="s-done"]')).toBeNull()

  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'idle',
      sessions: [
        { sessionId: 's-done', title: '完成测试', state: 'success', task: '再次通过', updatedAt: 200 },
        { sessionId: 's-other', title: '备用会话', state: 'success', task: '已就绪', updatedAt: 90 },
      ],
    },
  })
  expect(rail.querySelector('[data-pet-work-session="s-done"]')).not.toBeNull()

  // 2. Interactive bubble overwritten by a normal notice exposes 上条 recall and restores it on click
  dispatch({
    type: 'notice',
    generation: 1,
    text: '待确认的重要交互气泡',
    priority: 'interactive',
    actions: [{ id: 'quick-chat', label: '继续', primary: true }],
  })
  dispatch({
    type: 'notice',
    generation: 1,
    text: '路过的普通提示',
    priority: 'normal',
  })
  const recallBtn = status.querySelector<HTMLButtonElement>('[data-pet-bubble-recall]')
  expect(recallBtn).not.toBeNull()
  recallBtn!.click()
  expect(status.textContent).toContain('待确认的重要交互气泡')

  // 3. Mini-chat persists in sessionStorage and 转主窗 emits promote-session with draft
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  chatBtn.click()
  input.value = '帮我总结这步状态'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flush()
  const rawStored = window.sessionStorage.getItem('avenlo.pet.mini-chat.v1')
  expect(rawStored).toContain('帮我总结这步状态')

  chatBtn.click()
  const promoteBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat-promote]')
  expect(promoteBtn).not.toBeNull()
  promoteBtn!.click()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'bubble-action',
    actionId: 'promote-session',
  }))
})

it('eliminates 4-click dead zone, throttles gestures per kind, protects local reactions from notice cues, handles cursor-gaze stillness, and logs inner/flow-break notices', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-28T14:00:00Z'))
  try {
    const rich = appearance()
    rich.catalog = {
      ...rich.catalog,
      actions: [
        ...rich.catalog.actions,
        { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
        { name: '点击回应-挠痒咯咯笑', role: 'action', pool: 'click' },
        { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '玩耍' },
        { name: '动物环绕', role: 'action', pool: 'category', category: '玩耍' },
      ],
    }
    rich.assets = [
      ...rich.assets,
      { ...rich.assets[1]!, name: '点击回应-傲娇生气' },
      { ...rich.assets[1]!, name: '点击回应-挠痒咯咯笑' },
      { ...rich.assets[1]!, name: '用鲸鱼尾巴拍打地面' },
      { ...rich.assets[1]!, name: '动物环绕' },
    ]
    const { container, api, dispatch, players } = await activated(rich)
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!
    const rigEl = container.querySelector<HTMLElement>('[data-pet-rig]')!
    const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
    const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!

    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 120, 160))
    vi.spyOn(status, 'getBoundingClientRect').mockReturnValue(new DOMRect(110, 40, 160, 44))

    // 1. 3 clicks trigger petting, and 4th click immediately enters L1 warn (zero 4-6 dead zone)
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 170 }))
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 170 }))
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 170 }))
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'petting' }))

    // Belly tickle right after petting is NOT blocked by petting's 30s cooldown
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 210 }))
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'tickle' }))

    // 4th rapid body poke triggers L1 warn clip immediately
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 170 }))
    expect(players[0]!.play).toHaveBeenLastCalledWith(expect.objectContaining({ name: '点击回应-傲娇生气' }), expect.any(Object))

    // 2. While local non-idle reaction clip is actively playing, notice(actionHint) must NOT cut it off
    const playsBeforeNotice = players[0]!.play.mock.calls.length
    dispatch({ type: 'notice', generation: 1, text: '温柔提示', actionHint: 'comfort' })
    expect(players[0]!.play).toHaveBeenCalledTimes(playsBeforeNotice)

    // 3. Preserves has-actions for 上条 recall button in syncInput rects, and clears recallBubble on natural expiration
    dispatch({
      type: 'notice',
      generation: 1,
      text: '重要待办气泡',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '知道了' }],
    })
    dispatch({ type: 'notice', generation: 1, text: '普通覆盖气泡', priority: 'normal' })
    expect(status.querySelector('[data-pet-bubble-recall]')).not.toBeNull()
    expect(status.classList.contains('has-actions')).toBe(true)
    const inputRects = api.input.mock.calls.at(-1)?.[1]?.rects ?? []
    expect(inputRects.length).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(6000)
    expect(status.classList.contains('is-on')).toBe(false)
    dispatch({ type: 'notice', generation: 1, text: '全新普通气泡' })
    expect(status.querySelector('[data-pet-bubble-recall]')).toBeNull()

    // 4. inner-* and flow-break-* notices enter mini-chat log
    dispatch({ type: 'notice', generation: 1, text: '内心OS：想喝奶茶了~', noticeId: 'inner-1', priority: 'normal' })
    dispatch({ type: 'notice', generation: 1, text: '休息一下伸个懒腰吧', noticeId: 'flow-break-1', priority: 'normal' })
    chatBtn.click()
    expect(chatLog.textContent).toContain('内心OS：想喝奶茶了~')
    expect(chatLog.textContent).toContain('休息一下伸个懒腰吧')
    chatBtn.click()

    // 5. cursor-gaze drives rig upright parallax and returns to center after 4s stillness
    dispatch({ type: 'cursor-gaze', generation: 1, nx: 0.9, ny: -0.3 })
    vi.advanceTimersByTime(100)
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).toContain('translate3d(')
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).not.toMatch(/perspective|rotate[XYZ]?/i)
    await vi.advanceTimersByTimeAsync(4100)
    expect(container.querySelector('[data-pet-fx-stage]')?.getAttribute('data-fx-gaze')).toBeNull()

    // 6. Non-listening / non-thinking bubble replacement immediately clears sticky listeningRigActive & noticeThinkActive
    dispatch({ type: 'notice', generation: 1, text: '正在听你说…', actionHint: 'listen' })
    expect(rigEl.dataset.rigListening).toBe('true')
    dispatch({ type: 'notice', generation: 1, text: '普通回复消息' })
    expect(rigEl.dataset.rigListening).toBeUndefined()

    dispatch({ type: 'notice', generation: 1, text: '正在思考…', actionHint: 'think' })
    vi.advanceTimersByTime(50)
    expect(rigEl.dataset.rigPosture).toBe('thinking')
    dispatch({ type: 'notice', generation: 1, text: '思考结束的普通提示' })
    vi.advanceTimersByTime(50)
    expect(rigEl.dataset.rigPosture).toBe('idle')
  } finally {
    vi.useRealTimers()
  }
})

it('records voice-transcript-* notices as user turns with pending reply state in the mini chat overlay', async () => {
  window.sessionStorage.clear()
  const { container, dispatch } = await activated()
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!
  const status = container.querySelector<HTMLElement>('.pet-bubble')!
  const form = container.querySelector('form')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!

  // Whitespace-only voice transcript must be ignored without appending turns, setting pending state, or showing a blank bubble.
  dispatch({ type: 'notice', generation: 1, text: '' })
  expect(status.classList.contains('is-on')).toBe(false)
  dispatch({
    type: 'notice',
    generation: 1,
    text: '   ',
    noticeId: 'voice-transcript-empty',
    actionHint: 'think',
  })
  expect(status.classList.contains('is-on')).toBe(false)
  chatBtn.click()
  expect(chatLog.hidden).toBe(true)
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).toBeNull()
  chatBtn.click()

  // Real voice-transcript-* notice logs as a user turn and keeps pending reply state across think notices.
  dispatch({
    type: 'notice',
    generation: 1,
    text: '帮我总结今天的待办',
    noticeId: 'voice-transcript-v1',
    actionHint: 'think',
  })
  const stored = JSON.parse(window.sessionStorage.getItem('avenlo.pet.mini-chat.v1') ?? '[]') as {
    role: string
    text: string
  }[]
  expect(stored).toEqual([{ role: 'user', text: '帮我总结今天的待办' }])

  chatBtn.click()
  expect(chatLog.hidden).toBe(false)
  const userRows = [...chatLog.querySelectorAll('.pet-chat-log-row.is-user')]
  expect(userRows).toHaveLength(1)
  expect(userRows[0]?.textContent).toBe('我：帮我总结今天的待办')
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()
  expect(chatLog.textContent).not.toContain('大肥鱼：帮我总结今天的待办')

  dispatch({
    type: 'notice',
    generation: 1,
    text: '听到了「帮我总结今天的待办」，正在想…',
    actionHint: 'think',
  })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()

  dispatch({
    type: 'notice',
    generation: 1,
    text: '今天有两件待办需要处理~',
    noticeId: 'chat-reply-v1',
  })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).toBeNull()
  const petRows = [...chatLog.querySelectorAll('.pet-chat-log-row.is-pet')]
  expect(petRows).toHaveLength(1)
  expect(petRows[0]?.textContent).toBe('大肥鱼：今天有两件待办需要处理~')

  // Cancelling a pending voice-transcript-* turn via an explicit empty clear notice clears pending state.
  dispatch({
    type: 'notice',
    generation: 1,
    text: '再查一下明天的日程',
    noticeId: 'voice-transcript-v2',
  })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()
  dispatch({
    type: 'notice',
    generation: 1,
    text: '',
  })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).toBeNull()

  // Typed composer pending state is NOT prematurely cleared by an unrelated empty clear notice.
  expect(form.hidden).toBe(false)
  input.value = '文字消息继续等待'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  chatBtn.click()
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()
  dispatch({
    type: 'notice',
    generation: 1,
    text: '',
  })
  expect(chatLog.querySelector('[data-pet-chat-pending="true"]')).not.toBeNull()
})

const makeSyntheticPetAsset = (name: string, role: 'idle' | 'action' | 'speaking' = 'action') => ({
  name,
  role,
  mime: 'video/webm' as const,
  dataBase64: btoa('synthetic-clip'),
  digest: '0'.repeat(64),
})

it('preserves L3 tail-slap during 4th-poke catch-up, avoids suspended AudioContext bursts, enforces companion silent flag, and holds recall-only bubbles on hover', async () => {
  vi.useFakeTimers()
  const originalAudioContext = window.AudioContext
  const originalAudio = window.Audio
  try {
    let fakeCtxState: AudioContextState = 'suspended'
    const scheduledOscs: { kind: string }[] = []
    const resumeSpy = vi.fn(async () => { fakeCtxState = 'running' })
    const audioPlaySpy = vi.fn(async () => {})
    const audioUrls: string[] = []

    class FakeAudioContext {
      get state() { return fakeCtxState }
      currentTime = 0
      destination = {}
      resume = resumeSpy
      createGain() {
        return {
          connect: () => {},
          gain: {
            setValueAtTime: () => {},
            linearRampToValueAtTime: () => {},
            exponentialRampToValueAtTime: () => {},
          },
        }
      }
      createOscillator() {
        const osc = {
          type: 'sine',
          frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
          connect: () => {},
          start: () => { scheduledOscs.push({ kind: osc.type }) },
          stop: () => {},
        }
        return osc
      }
    }
    class FakeAudio {
      currentTime = 0
      volume = 1
      play = audioPlaySpy
      constructor(public readonly src?: string) {
        if (src !== undefined) audioUrls.push(src)
      }
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: FakeAudio })

    const richAppearance: PetDesktopAppearance = {
      generation: 1,
      requestId: 'prepare-1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      assets: [
        makeSyntheticPetAsset('idle', 'idle'),
        makeSyntheticPetAsset('wave', 'action'),
        makeSyntheticPetAsset('点击回应-傲娇生气', 'action'),
        makeSyntheticPetAsset('用鲸鱼尾巴拍打地面', 'action'),
        makeSyntheticPetAsset('点击回应-害羞惊讶', 'action'),
        makeSyntheticPetAsset('点击回应-挠痒咯咯笑', 'action'),
        makeSyntheticPetAsset('sleep-start', 'action'),
        makeSyntheticPetAsset('sleep-loop', 'action'),
        makeSyntheticPetAsset('sleep-end', 'action'),
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'wave', role: 'action', pool: 'click' },
          { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
          { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '小动作' },
          { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
          { name: '点击回应-挠痒咯咯笑', role: 'action', pool: 'click' },
          { name: 'sleep-start', role: 'action', pool: 'sleep', sleepPhase: 'start' },
          { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
          { name: 'sleep-end', role: 'action', pool: 'sleep', sleepPhase: 'end' },
        ],
        scheduler: { top: { idle: 50, turn: 10, move: 10 }, categories: { 小动作: 30 } },
      },
    }

    const { container, api, dispatch, players } = await activated(richAppearance)
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!
    const stageFxEl = container.querySelector<HTMLElement>('[data-pet-fx-stage]')!
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 100, width: 120, height: 140, top: 100, left: 100, right: 220, bottom: 240, toJSON: () => ({}),
    })

    // 1. Hover head-stroke purr while AudioContext is suspended must NOT schedule oscillators or call resume()
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true, clientX: 110, clientY: 120 }))
    body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 110, clientY: 120 }))
    vi.advanceTimersByTime(100)
    body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 155, clientY: 120 }))
    vi.advanceTimersByTime(100)
    body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 205, clientY: 120 }))
    expect(scheduledOscs).toHaveLength(0)
    expect(resumeSpy).not.toHaveBeenCalled()

    // User-gesture head pat resumes AudioContext and plays click-duck.wav + clickSound without synthetic pat oscillators
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 150, clientY: 120 }))
    await flush()
    expect(resumeSpy).toHaveBeenCalledTimes(1)
    expect(audioPlaySpy).toHaveBeenCalled()
    expect(audioUrls.some(url => url.includes('click-duck.wav'))).toBe(true)
    expect(scheduledOscs).toHaveLength(0)

    // 2. Companion silent:true with normal-buddy suppresses click/tactile sounds, stageFx, sleep zzz, and notice actionHint cues
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, silent: true, vibePreset: 'normal-buddy' },
    })
    dispatch({ type: 'cursor-gaze', generation: 1, nx: 0.8, ny: 0.2 })
    dispatch({ type: 'command', command: { kind: 'chat-affect', generation: 1, mood: 'happy', intensity: 0.8 } })
    expect(stageFxEl.dataset.fxGaze).toBeUndefined()
    expect(stageFxEl.querySelectorAll('[data-pet-fx-emote]').length).toBe(0)
    const playsBeforeSilentHint = players[0]!.play.mock.calls.length
    dispatch({ type: 'notice', generation: 1, text: '静默提示不触发动作', actionHint: 'greet' })
    expect(players[0]!.play.mock.calls.length).toBe(playsBeforeSilentHint)
    audioPlaySpy.mockClear()
    const oscsBeforeSilent = scheduledOscs.length
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 150, clientY: 120 }))
    await flush()
    expect(audioPlaySpy).not.toHaveBeenCalled()
    expect(scheduledOscs).toHaveLength(oscsBeforeSilent)

    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: true } })
    vi.advanceTimersByTime(6000)
    expect(stageFxEl.querySelectorAll('[data-pet-fx-emote]').length).toBe(0)
    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: false } })
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, silent: false, vibePreset: 'normal-buddy', anger: 1, resting: 'nap' },
    })
    dispatch({ type: 'cursor-gaze', generation: 1, nx: 0.8, ny: 0.2 })
    expect(stageFxEl.dataset.fxGaze).toBe('true')

    // 3. Low initial patience (anger=1 + nap) + 4th-poke catch-up preserves L3 triggerTailSlapFx instead of jumping straight to sulking
    // Drain patience gently via 3 body clicks (still normal phase in affect), then 4th click enters catch-up loop
    vi.advanceTimersByTime(4500)
    api.report.mockClear()
    // Lower patience further via a second companion-state sync after decay so 4th poke catch-up crosses < 0.18
    dispatch({
      type: 'command',
      command: {
        kind: 'companion-state',
        generation: 1,
        anger: 1,
        resting: 'nap',
        vitals: { hunger: 1, thirst: 1, sleepiness: 0.9 },
      },
    })
    // Tail-slap overrides an interactive petting bubble so lines never contradict the slap animation
    dispatch({
      type: 'notice',
      generation: 1,
      text: '被摸得心里软乎乎的，刚喝的水都甜了点。',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '好的' }],
    })
    vi.advanceTimersByTime(120_000)
    for (let i = 0; i < 4; i += 1) {
      body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 160 }))
    }
    expect(status.textContent).not.toContain('软乎乎的')
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'tail-slap' }))
    expect(api.report).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'gesture', kind: 'sulking' }))
    vi.advanceTimersByTime(1200)

    // 4. Recall-only ("上条") bubble preserves hover hold without auto-dismissing while hovered
    dispatch({
      type: 'notice',
      generation: 1,
      text: '待回看的交互消息',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '知道了' }],
    })
    status.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    dispatch({ type: 'notice', generation: 1, text: '覆盖后的普通气泡', priority: 'normal' })
    expect(status.querySelector('[data-pet-bubble-recall]')).not.toBeNull()
    expect(status.dataset.bubblePaused).toBe('true')
    vi.advanceTimersByTime(10_000)
    expect(status.classList.contains('is-on')).toBe(true)
  } finally {
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: originalAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: originalAudio })
    vi.useRealTimers()
  }
})

it('filters noMirror clips when facing right on chat-affect and notice reaction, and avoids duplicate pulse on treat feeding fallback', async () => {
  const customAppearance: PetDesktopAppearance = {
    generation: 1,
    requestId: 'prepare-1',
    appearanceId: 'fish',
    appearanceVersion: '1',
    appearanceRevision: 1,
    assets: [
      makeSyntheticPetAsset('idle', 'idle'),
      makeSyntheticPetAsset('点击回应-开心跃动'),
      makeSyntheticPetAsset('工作状态-雀跃庆祝'),
      makeSyntheticPetAsset('工作状态-思考冒泡'),
      makeSyntheticPetAsset('深度思考碎碎念'),
      makeSyntheticPetAsset('期待开饭'),
      makeSyntheticPetAsset('吃西瓜'),
      makeSyntheticPetAsset('点击回应-害羞惊讶'),
    ],
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: '点击回应-开心跃动', role: 'action', pool: 'click', noMirror: true },
        { name: '工作状态-雀跃庆祝', role: 'action', pool: 'event', category: 'workStatus' },
        { name: '工作状态-思考冒泡', role: 'action', pool: 'event', category: 'workStatus', noMirror: true },
        { name: '深度思考碎碎念', role: 'action', pool: 'category', category: '小动作' },
        { name: '期待开饭', role: 'action', pool: 'baifan' },
        { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
        { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
      ],
      scheduler: { top: { idle: 50, turn: 10, move: 10 }, categories: { 小动作: 30, 吃什么: 20 } },
    },
  }
  const { container, dispatch, players } = await activated(customAppearance)
  const player = players[0]!

  // Switch facing to 'right' via primarySide:'right'
  dispatch({ type: 'command', command: { kind: 'companion-state', generation: 1, primarySide: 'right' } })

  // 1. chat-affect('happy') excludes noMirror '点击回应-开心跃动' when facing right and picks '工作状态-雀跃庆祝'
  dispatch({ type: 'command', command: { kind: 'chat-affect', generation: 1, mood: 'happy', intensity: 0.7 } })
  expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ name: '工作状态-雀跃庆祝' }), expect.any(Object))
  const happyCmd = player.play.mock.calls.at(-1)?.[0]
  if (happyCmd) player.options.onReceipt({ ...happyCmd, status: 'ended' })

  // 2. notice(reaction:'confused') excludes noMirror '工作状态-思考冒泡' when facing right and picks '深度思考碎碎念'
  dispatch({ type: 'notice', generation: 1, text: '嗯？让我再看看', reaction: 'confused' })
  expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ name: '深度思考碎碎念' }), expect.any(Object))
  const confusedCmd = player.play.mock.calls.at(-1)?.[0]
  if (confusedCmd) player.options.onReceipt({ ...confusedCmd, status: 'ended' })

  // 3. performTreatFeeding fallback when chosen clip rejects plays fallback without duplicating heart pulse
  for (const existing of container.querySelectorAll('[data-pet-heart-pulse]')) existing.remove()
  dispatch({ type: 'command', command: { kind: 'companion-state', generation: 1, primarySide: 'left' } })
  const originalPlay = player.play.getMockImplementation()
  player.play.mockImplementation((cmd, opts) => {
    if (cmd.name === '吃西瓜') return { accepted: false, reason: 'busy' }
    return originalPlay ? originalPlay(cmd, opts) : { accepted: true }
  })
  const feedBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-feed]')!
  feedBtn.click()
  const drinkBtn = container.querySelector<HTMLButtonElement>('[data-pet-feed-treat="drink"]')!
  drinkBtn.click()
  expect(player.play).toHaveBeenCalledWith(expect.objectContaining({ name: '吃西瓜' }), expect.any(Object))
  expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ name: '点击回应-害羞惊讶' }), expect.any(Object))
  expect(container.querySelectorAll('[data-pet-heart-pulse]')).toHaveLength(1)
})

function createMockMasterGain(masterGainFades: number[]) {
  let isMaster = false
  return {
    connect: (dest: unknown) => {
      if (typeof dest === 'object' && dest !== null && 'isDestination' in dest) isMaster = true
    },
    disconnect: () => {},
    gain: {
      value: 1,
      cancelScheduledValues: () => {},
      setValueAtTime: () => {},
      linearRampToValueAtTime: (val: number) => {
        if (isMaster && val <= 0.001) masterGainFades.push(val)
      },
      exponentialRampToValueAtTime: () => {},
    },
  }
}

it('plays organic speech sfx on pet bubbles and yields immediately to real TTS, silent mode, system notices, and recall swaps', async () => {
  vi.useFakeTimers()
  const originalAudioContext = window.AudioContext
  const originalAudio = window.Audio
  try {
    let fakeCtxState: AudioContextState = 'running'
    const scheduledOscs: { type: OscillatorType; stopped: boolean }[] = []
    const masterGainFades: number[] = []
    const filterFreqs: number[] = []

    class FakeAudioContext {
      get state() { return fakeCtxState }
      currentTime = 0
      destination = { isDestination: true }
      resume = vi.fn(async () => { fakeCtxState = 'running' })
      close = vi.fn(async () => { fakeCtxState = 'closed' })
      createBiquadFilter() {
        return {
          type: 'lowpass' as BiquadFilterType,
          frequency: { setValueAtTime: (hz: number) => { filterFreqs.push(hz) } },
          Q: { setValueAtTime: () => {} },
          connect: () => {},
          disconnect: () => {},
        }
      }
      createGain() {
        return createMockMasterGain(masterGainFades)
      }
      createOscillator() {
        const entry = { type: 'sine' as OscillatorType, stopped: false }
        const osc = {
          get type() { return entry.type },
          set type(next: OscillatorType) { entry.type = next },
          frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
          connect: () => {},
          disconnect: () => {},
          start: () => { scheduledOscs.push(entry) },
          stop: () => { entry.stopped = true },
        }
        return osc
      }
    }
    class FakeAudio {
      currentTime = 0
      volume = 1
      play = vi.fn(async () => {})
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: FakeAudio })

    const { container, dispatch } = await activated()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!

    // Unlock audioCtx once via gesture
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 20, clientY: 20 }))
    await flush()
    scheduledOscs.length = 0
    masterGainFades.length = 0
    filterFreqs.length = 0

    // 1. System status notice and pure punctuation must NOT play speech sfx
    dispatch({ type: 'notice', generation: 1, text: '正在想…' })
    dispatch({ type: 'notice', generation: 1, text: '……！？' })
    expect(scheduledOscs).toHaveLength(0)

    // 2. Normal pet reply bubble defaults speechSfx to 'off' (no water-ripple synth oscillators)
    dispatch({
      type: 'notice',
      generation: 1,
      text: '早安呀，今天也要加油！',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '好的' }],
    })
    expect(scheduledOscs).toHaveLength(0)

    // 3. Real TTS speaking command suppresses overlapping bubble sfx
    dispatch({
      type: 'command',
      command: { kind: 'speaking', generation: 1, speaking: true, caption: { id: 'cap-1', text: '真实语音播报中' } },
    })
    const oscsDuringTts = scheduledOscs.length
    dispatch({ type: 'notice', generation: 1, text: '播报期间不该叠加拟声' })
    expect(scheduledOscs).toHaveLength(oscsDuringTts)
    dispatch({
      type: 'command',
      command: { kind: 'speaking', generation: 1, speaking: false, caption: { id: 'cap-1' } },
    })

    // 4. Recall ("上条") swap must NOT replay speech sfx
    dispatch({
      type: 'notice',
      generation: 1,
      text: '重要消息一',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '知道了' }],
    })
    dispatch({ type: 'notice', generation: 1, text: '普通覆盖气泡' })
    const oscsBeforeRecall = scheduledOscs.length
    const recallBtn = status.querySelector<HTMLButtonElement>('[data-pet-bubble-recall]')!
    expect(recallBtn).not.toBeNull()
    recallBtn.click()
    expect(scheduledOscs).toHaveLength(oscsBeforeRecall)

    // 5. Companion silent mode suppresses speech sfx completely
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, silent: true },
    })
    const oscsBeforeSilent = scheduledOscs.length
    dispatch({ type: 'notice', generation: 1, text: '静默时不发声哦' })
    expect(scheduledOscs).toHaveLength(oscsBeforeSilent)

    // 6. Switching behavior.switches.clickSound to false stays clean without throwing
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, silent: false },
    })
    dispatch({ type: 'notice', generation: 1, text: '马上会被关掉音效哦' })
    dispatch({
      type: 'command',
      command: {
        kind: 'behavior',
        generation: 1,
        frequency: { idle: 30, turn: 10, move: 14, action: 46 },
        physics: {
          gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1,
          topBounce: true, petCollision: true, collisionShake: true, tiltGravity: true, shakeThrow: true,
        },
        switches: { clickSound: false, notifications: true, lockScreen: false, tray: true },
        fixed: false,
      },
    })
    expect(scheduledOscs).toHaveLength(0)
  } finally {
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: originalAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: originalAudio })
    vi.useRealTimers()
  }
})

it('unlocks suspended AudioContext from torso click, dock button, bubble chip, and menu item, and preserves 1.4s chat-affect grace while silencing bubble sfx on speaking:true', async () => {
  vi.useFakeTimers()
  const originalAudioContext = window.AudioContext
  const originalAudio = window.Audio
  try {
    let fakeCtxState: AudioContextState = 'suspended'
    const resumeSpy = vi.fn(async () => { fakeCtxState = 'running' })
    const masterGainFades: number[] = []
    class FakeAudioContext {
      get state() { return fakeCtxState }
      currentTime = 0
      destination = { isDestination: true }
      resume = resumeSpy
      close = vi.fn(async () => { fakeCtxState = 'closed' })
      createGain() {
        return createMockMasterGain(masterGainFades)
      }
      createOscillator() {
        return {
          type: 'sine' as OscillatorType,
          frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
          connect: () => {},
          disconnect: () => {},
          start: () => {},
          stop: () => {},
        }
      }
    }
    class FakeAudio {
      currentTime = 0
      volume = 1
      play = vi.fn(async () => {})
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: FakeAudio })

    const { container, dispatch, players } = await activated({
      ...appearance(),
      assets: [
        { name: '待机', role: 'idle', mime: 'video/webm', dataBase64: btoa('idle'), digest: 'a'.repeat(64) },
        { name: '点击回应-开心跃动', role: 'action', mime: 'video/webm', dataBase64: btoa('happy'), digest: 'b'.repeat(64) },
        { name: '说话-元气开口', role: 'speaking', mime: 'video/webm', dataBase64: btoa('speak'), digest: 'c'.repeat(64) },
      ],
      catalog: {
        actions: [
          { name: '待机', role: 'idle', pool: 'idle' },
          { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
          { name: '说话-元气开口', role: 'speaking', pool: 'event', category: 'workStatus' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!

    // 1. Torso click unlocks suspended AudioContext
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 60, clientY: 80 }))
    expect(resumeSpy).toHaveBeenCalledTimes(1)

    // 2. Dock button unlocks suspended AudioContext
    fakeCtxState = 'suspended'
    chatBtn.click()
    expect(resumeSpy).toHaveBeenCalledTimes(2)

    // 3. Bubble action chip unlocks suspended AudioContext
    fakeCtxState = 'suspended'
    dispatch({
      type: 'notice',
      generation: 1,
      text: '点一下试试呀',
      priority: 'interactive',
      actions: [{ id: 'dismiss', label: '好的' }],
    })
    const chip = status.querySelector<HTMLButtonElement>('[data-pet-bubble-action="dismiss"]')!
    expect(chip).not.toBeNull()
    chip.click()
    expect(resumeSpy).toHaveBeenCalledTimes(3)

    // 4. Context menu item unlocks suspended AudioContext
    fakeCtxState = 'suspended'
    body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 60 }))
    const resetItem = container.querySelector<HTMLButtonElement>('[data-pet-reset]')!
    expect(resetItem).not.toBeNull()
    resetItem.click()
    expect(resumeSpy).toHaveBeenCalledTimes(4)

    // 5. chat-affect + immediate speaking:true never interrupts the active non-idle clip until it ends naturally
    fakeCtxState = 'running'
    const player = players.at(-1)!
    const prevTorsoCall = player.play.mock.calls.at(-1)?.[0]
    if (prevTorsoCall) {
      player.options.onReceipt({ ...prevTorsoCall, status: 'ended' })
    }
    player.play.mockClear()
    dispatch({ type: 'command', command: { kind: 'chat-affect', generation: 1, mood: 'happy', intensity: 0.85 } })
    expect(player.play).toHaveBeenCalledWith(expect.objectContaining({ name: '点击回应-开心跃动' }), expect.any(Object))
    const affectCall = player.play.mock.calls.at(-1)?.[0]
    dispatch({ type: 'notice', generation: 1, text: '好耶，太棒啦！' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    vi.advanceTimersByTime(1450)
    // Speaking clip still must NOT interrupt the ongoing non-idle clip while it is playing
    expect(player.play).not.toHaveBeenCalledWith(expect.objectContaining({ name: '说话-元气开口' }), expect.any(Object))
    // Once the active clip completes naturally, speaking clip takes over seamlessly
    if (affectCall) {
      player.options.onReceipt({ ...affectCall, status: 'ended' })
    }
    expect(player.play).toHaveBeenCalledWith(expect.objectContaining({ name: '说话-元气开口' }), expect.any(Object))
  } finally {
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: originalAudioContext })
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: originalAudio })
    vi.useRealTimers()
  }
})

it('expands truncated pet chat overlay turns, promotes untruncated full text, and requires two-step clear confirmation', () => {
  const chatLog = document.createElement('div')
  const composer = document.createElement('form')
  composer.hidden = false
  document.body.append(chatLog, composer)
  let promoted = false
  const controller = createPetChatOverlayController(
    document,
    chatLog,
    composer,
    6,
    undefined,
    () => '小鲸',
    () => { promoted = true },
  )
  const longText = `开头${'中'.repeat(120)}结尾标记`
  controller.pushChatTurn('pet', longText)

  const msg = chatLog.querySelector('.pet-chat-bubble-msg')
  expect(msg?.textContent).not.toContain('结尾标记')
  const expandBtn = chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-expand]')
  expect(expandBtn?.textContent).toBe('展开')
  expandBtn?.click()
  expect(chatLog.querySelector('.pet-chat-bubble-msg')?.textContent).toContain('结尾标记')
  expect(chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-expand]')?.textContent).toBe('收起')

  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-promote]')?.click()
  expect(promoted).toBe(true)

  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear]')?.click()
  expect(chatLog.hidden).toBe(false)
  expect(chatLog.querySelector('[data-pet-chat-clear-confirm]')).not.toBeNull()
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear-cancel]')?.click()
  expect(chatLog.querySelector('[data-pet-chat-clear]')).not.toBeNull()
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear]')?.click()
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear-confirm]')?.click()
  expect(chatLog.hidden).toBe(true)
  controller.reset()
})

it('preserves scrollTop and restores focus when toggling history expand or clear confirmation in pet chat overlay', () => {
  const chatLog = document.createElement('div')
  const composer = document.createElement('form')
  composer.hidden = false
  document.body.append(chatLog, composer)
  Object.defineProperty(chatLog, 'scrollHeight', { configurable: true, get: () => 420 })

  const controller = createPetChatOverlayController(document, chatLog, composer, 6)
  controller.pushChatTurn('user', `历史长消息${'字'.repeat(120)}末尾`)
  controller.pushChatTurn('pet', '最新一条短回复')
  expect(chatLog.scrollTop).toBe(420)

  chatLog.scrollTop = 48
  const expandBtn = chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-expand]')
  expect(expandBtn).not.toBeNull()
  expandBtn!.click()

  const collapseBtn = chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-expand]')
  expect(chatLog.scrollTop).toBe(48)
  expect(collapseBtn?.textContent).toBe('收起')
  expect(collapseBtn?.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(collapseBtn)

  collapseBtn!.click()
  const reExpandBtn = chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-expand]')
  expect(chatLog.scrollTop).toBe(48)
  expect(reExpandBtn?.textContent).toBe('展开')
  expect(reExpandBtn?.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(reExpandBtn)

  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear]')!.click()
  expect(chatLog.scrollTop).toBe(48)
  chatLog.querySelector<HTMLButtonElement>('[data-pet-chat-clear-cancel]')!.click()
  expect(chatLog.scrollTop).toBe(48)

  controller.pushChatTurn('pet', '又来一条新消息')
  expect(chatLog.scrollTop).toBe(420)
  controller.reset()
})

it('awaits pending assetUrl fetches on appearance-finish before clearing incoming and cleans gaze on visibility false', async () => {
  const container = document.createElement('main')
  document.body.append(container)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage) => void) | undefined
  const api: PetRendererApi = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-1' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((cb: Parameters<PetRendererApi['subscribe']>[0]) => {
      listener = cb
      return () => { listener = undefined }
    }),
  }
  const players: Array<{ setAppearance: ReturnType<typeof vi.fn> }> = []
  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: () => {
      const player = {
        setAppearance: vi.fn(async () => {}),
        play: vi.fn(() => ({ accepted: true as const })),
        cancel: vi.fn(),
        dispose: vi.fn(),
      }
      players.push(player)
      return player
    },
  })
  let resolveFetch: ((response: Response) => void) | undefined
  vi.spyOn(window, 'fetch').mockImplementation(() => new Promise<Response>((resolve) => {
    resolveFetch = resolve
  }))

  try {
    await flush()
    listener?.({
      type: 'layout',
      generation: 1,
      layout: {
        bounds: { x: 200, y: 160, width: 240, height: 240 },
        viewport: { x: 0, y: 0, width: 1280, height: 800 },
      },
    })
    listener?.({
      type: 'appearance-begin',
      appearance: {
        generation: 1,
        requestId: 'req-url-1',
        appearanceId: 'fish',
        appearanceVersion: '1',
        appearanceRevision: 2,
        catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
      },
    })
    listener?.({
      type: 'appearance-asset',
      generation: 1,
      requestId: 'req-url-1',
      appearanceRevision: 2,
      asset: { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: '', digest: 'a'.repeat(64), assetUrl: 'https://pet.local/idle.webm' },
    })
    listener?.({
      type: 'appearance-finish',
      generation: 1,
      requestId: 'req-url-1',
      appearanceRevision: 2,
    })
    await flush()
    expect(players).toHaveLength(0)

    resolveFetch?.(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }))
    await vi.waitFor(() => {
      expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
        type: 'asset-ack',
        requestId: 'req-url-1',
        name: 'idle',
      }))
      expect(players).toHaveLength(1)
    })
    listener?.({ type: 'activate', generation: 1, requestId: 'req-url-1', appearanceRevision: 2 })
    await flush()

    listener?.({ type: 'cursor-gaze', generation: 1, nx: 0.8, ny: -0.5 })
    const fxStage = container.querySelector<HTMLElement>('.pet-fx-stage')
    expect(fxStage?.dataset.fxGaze).toBe('true')
    listener?.({ type: 'visibility', visible: false })
    expect(fxStage?.dataset.fxGaze).toBeUndefined()
  } finally {
    mounted.dispose()
  }
})

it('handles 2D walk-to with taskGuard priority, clip fallback, smooth return, edge-peek, window-supervisor, organize drop mode, and bubble capsule/refile picker', async () => {
  vi.useFakeTimers()
  const rich = appearance()
  rich.assets = [
    ...rich.assets,
    { name: 'walk-clip', role: 'action', mime: 'video/webm', dataBase64: btoa('walk'), digest: '9'.repeat(64) },
  ]
  rich.catalog = {
    ...rich.catalog,
    actions: [
      ...rich.catalog.actions,
      { name: 'walk-clip', role: 'action', pool: 'move' },
    ],
  }
  const { container, api, players, dispatch } = await activated(rich)
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 100, y: 120, width: 320, height: 320 },
      viewport: { x: 0, y: 0, width: 1920, height: 1080 },
    },
  })

  // 1. window-supervisor & edge-peek commands do not crash and toggle dataset/state cleanly
  dispatch({ type: 'command', command: { kind: 'window-supervisor', generation: 1, enabled: true } })
  expect(container.dataset.petWindowSupervisor).toBe('true')
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: true, side: 'auto' } })
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: false } })

  // 2. Foreground walk-to moves in 2D (X and Y), degrades missing clip safely,
  //    ignores lower-priority background walk-to, and returns smoothly
  dispatch({
    type: 'command',
    command: {
      kind: 'walk-to',
      generation: 1,
      x: 900,
      y: 620,
      clip: 'missing-clip-name',
      returnAfterMs: 600,
      taskId: 'fg-task',
      priority: 'foreground',
    },
  })
  expect(players[0]?.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'walk-clip' }), expect.anything())
  expect(Reflect.get(window, '__avenloPetMotion')).toMatchObject({
    kind: 'walk-to',
    priority: 'foreground',
  })

  // Background walk-to must NOT preempt active foreground task
  dispatch({
    type: 'command',
    command: {
      kind: 'walk-to',
      generation: 1,
      x: 200,
      y: 200,
      taskId: 'bg-task',
      priority: 'background',
    },
  })
  expect(Reflect.get(window, '__avenloPetMotion')).toMatchObject({ taskId: 'fg-task' })

  // Advance through outbound travel + returnAfterMs + return travel
  await vi.advanceTimersByTimeAsync(12_000)
  const moveCalls = api.move.mock.calls.map(([, rect]) => rect)
  expect(moveCalls.some(r => r.x > 100 && r.y > 120)).toBe(true)
  expect(moveCalls.at(-1)).toMatchObject({ x: 100, y: 120 })

  // 3. Drop overlay exposes 3rd mode 'organize' ("帮我整理到仓库") and triggers WAAPI paper-fly-in
  const organizePill = container.querySelector<HTMLElement>('[data-pet-drop-mode="organize"]')!
  expect(organizePill).not.toBeNull()
  expect(organizePill.textContent).toBe('帮我整理到仓库')
  Object.assign(api, { getPathForFile: (file: File) => `C:\\Users\\demo\\Desktop\\${file.name}` })
  const docFile = new File(['notes'], 'invoice.txt', { type: 'text/plain' })
  const dt = { types: ['Files'], files: [docFile], items: [{ kind: 'file', type: 'text/plain' }], dropEffect: 'none' }
  const dragEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(dragEnter, 'dataTransfer', { value: dt })
  container.dispatchEvent(dragEnter)
  expect(container.dataset.dropActive).toBe('true')
  const dropEv = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropEv, 'dataTransfer', { value: dt })
  organizePill.dispatchEvent(dropEv)
  expect(container.dataset.dropActive).toBeUndefined()
  await vi.advanceTimersByTimeAsync(10)
  await flush()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'drop-files',
    mode: 'organize',
    paths: ['C:\\Users\\demo\\Desktop\\invoice.txt'],
  }))

  // 4. Bubble capsule (green/dark), inline meme thumbnail (hidden on error), and refile-organized inline category picker
  dispatch({
    type: 'notice',
    generation: 1,
    noticeId: 'org-notice-1',
    text: '已把 invoice.txt 收进「财务票据」',
    priority: 'interactive',
    imageName: 'nonexistent-meme-fallback',
    capsule: { tone: 'green', label: '已归档' },
    actions: [
      { id: 'open-organized', label: '打开目录', primary: true, draft: 'entry-77' },
      { id: 'refile-organized', label: '换个分类', draft: 'entry-77' },
      { id: 'undo-organized', label: '撤回', draft: 'entry-77' },
    ],
  })
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const capsule = bubble.querySelector<HTMLElement>('[data-pet-bubble-capsule]')
  expect(capsule?.dataset.petBubbleCapsule).toBe('green')
  expect(capsule?.textContent).toBe('已归档')
  const thumb = bubble.querySelector<HTMLImageElement>('[data-pet-bubble-meme-thumb]')!
  expect(thumb.getAttribute('src')).toBe('memes/nonexistent-meme-fallback.png')
  thumb.dispatchEvent(new Event('error'))
  expect(thumb.hidden).toBe(true)

  // Top-level action chips remain <= 3; clicking refile-organized opens compact category buttons
  expect(bubble.querySelectorAll('.pet-bubble-chip')).toHaveLength(3)
  bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="refile-organized"]')!.click()
  const picker = bubble.querySelector<HTMLElement>('[data-pet-refile-picker]')!
  expect(picker).not.toBeNull()
  expect(bubble.querySelectorAll('.pet-bubble-chip')).toHaveLength(3)
  picker.querySelector<HTMLButtonElement>('[data-pet-refile-category="工作项目"]')!.click()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'bubble-action',
    noticeId: 'org-notice-1',
    actionId: 'refile-organized',
    draft: 'entry-77|工作项目',
  }))

  // 5. Automatic whisper with message.imageName & capsule renders meme card even without local pendingWhisper
  dispatch({
    type: 'notice',
    generation: 1,
    text: '深夜还在肝呀，先歇会儿~',
    imageName: '深度睡眠',
    capsule: { tone: 'dark', label: '深夜提醒' },
    whisper: { state: 'result', requestId: 'auto-meme-1', expiresAt: Date.now() + 10_000, automatic: true },
    identity: { petId: 'alpha', ownerEpoch: 'epoch-one' },
  })
  expect(bubble.classList.contains('has-img')).toBe(true)
  expect(bubble.querySelector<HTMLImageElement>('.pet-bubble-img')?.getAttribute('src')).toBeTruthy()
  expect(bubble.querySelector<HTMLElement>('[data-pet-bubble-capsule]')?.textContent).toBe('深夜提醒')
})

it('preserves local video file paths in organize drop mode without pushing chat turns, and clicks PEEKING pet to straighten', async () => {
  vi.useFakeTimers()
  const container = document.createElement('main')
  document.body.append(container)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage) => void) | undefined
  const api: PetRendererApi = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((callback: Parameters<PetRendererApi['subscribe']>[0]) => { listener = callback; return () => { listener = undefined } }),
    getPathForFile: (file: File) => `C:\\Users\\demo\\Desktop\\${file.name}`,
  }
  const players: { resolve: () => void }[] = []
  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: () => {
      let resolve!: () => void
      const preparing = new Promise<void>((success) => { resolve = success })
      players.push({ resolve })
      return {
        setAppearance: vi.fn<(input: PetPlayerAppearance) => Promise<void>>(() => preparing),
        play: vi.fn<PetPlayer['play']>(() => ({ accepted: true })),
        cancel: vi.fn<(commandId: string) => void>(),
        dispose: vi.fn<() => void>(),
      }
    },
  })
  cleanups.push(() => { mounted.dispose() })
  const dispatch = (message: PetDesktopMessage): void => { listener?.(message) }
  await flush()
  dispatch({ type: 'appearance', appearance: appearance() })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  dispatch({
    type: 'displays',
    displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  })
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: -100, y: 120, width: 320, height: 320 },
      viewport: { x: 0, y: 0, width: 1920, height: 1080 },
    },
  })

  // Video file dropped onto organize pill keeps its local path instead of losing it to keyframe extraction
  const organizePill = container.querySelector<HTMLElement>('[data-pet-drop-mode="organize"]')!
  const videoFile = new File([new Uint8Array([0, 1, 2, 3])], 'demo-clip.mp4', { type: 'video/mp4' })
  const dt = { types: ['Files'], files: [videoFile], items: [{ kind: 'file', type: 'video/mp4' }], dropEffect: 'none' }
  const dragEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(dragEnter, 'dataTransfer', { value: dt })
  container.dispatchEvent(dragEnter)
  const dropEv = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropEv, 'dataTransfer', { value: dt })
  organizePill.dispatchEvent(dropEv)
  await vi.advanceTimersByTimeAsync(10)
  await flush()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'drop-files',
    mode: 'organize',
    paths: ['C:\\Users\\demo\\Desktop\\demo-clip.mp4'],
  }))

  // Edge-peek at left border: clear lingering bubble/hover first, then clicking straightens to 0deg and sets pivot
  dispatch({ type: 'notice', generation: 1, text: '' })
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: true, side: 'left' } })
  const stage = container.querySelector<HTMLElement>('.pet-stage')!
  await vi.advanceTimersByTimeAsync(450)
  expect(stage.style.transform).toContain('rotateZ(45.00deg)')
  expect(stage.style.transformOrigin.length).toBeGreaterThan(0)

  const body = container.querySelector<HTMLElement>('.pet-body')!
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, screenX: 100, screenY: 200 }))
  window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, screenX: 100, screenY: 200 }))
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 100, clientY: 200 }))
  await vi.advanceTimersByTimeAsync(320)
  expect(stage.style.transform).toBe('')

  // Let engage idle expire back into PEEKING, then verify opening composer suppresses edge-peek & closing restores it
  await vi.advanceTimersByTimeAsync(5_600)
  expect(stage.style.transform).toContain('rotateZ(45.00deg)')

  // Clicking ask-file chip opens composer prefilled with draft and suppresses edge-peek to 0deg
  dispatch({
    type: 'notice',
    generation: 1,
    noticeId: 'desktop-watch-abc',
    text: '桌面上新落了「合同.pdf」，要整理吗？',
    priority: 'interactive',
    actions: [
      { id: 'organize-file', label: '帮我归档', primary: true, draft: 'C:\\Users\\demo\\Desktop\\合同.pdf' },
      { id: 'ask-file', label: '聊聊文件', draft: '桌面上刚新增了「合同.pdf」，帮我看看' },
      { id: 'dismiss', label: '先不管' },
    ],
  })
  const askChip = container.querySelector<HTMLButtonElement>('[data-pet-bubble-action="ask-file"]')!
  expect(askChip).not.toBeNull()
  askChip.click()
  const composer = container.querySelector<HTMLFormElement>('.pet-composer')!
  const input = composer.querySelector<HTMLInputElement>('input:not([type="file"])')!
  expect(composer.hidden).toBe(false)
  expect(input.value).toBe('桌面上刚新增了「合同.pdf」，帮我看看')
  expect(stage.style.transform).toBe('')

  // Staged video file submitted from composer in organize mode preserves local path, bypasses chat log, and keeps draft text
  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
  const stagedVideo = new File([new Uint8Array([1, 2, 3])], 'meeting-rec.mp4', { type: 'video/mp4' })
  Object.defineProperty(fileInput, 'files', { value: [stagedVideo], configurable: true })
  fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  const organizeModeBtn = container.querySelector<HTMLButtonElement>('[data-pet-staged-mode="organize"]')!
  organizeModeBtn.click()
  const chatRowsBefore = container.querySelectorAll('.pet-chat-log-row').length
  composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.advanceTimersByTimeAsync(10)
  await flush()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'drop-files',
    mode: 'organize',
    paths: ['C:\\Users\\demo\\Desktop\\meeting-rec.mp4'],
  }))
  expect(container.querySelectorAll('.pet-chat-log-row').length).toBe(chatRowsBefore)
  expect(input.value).toBe('桌面上刚新增了「合同.pdf」，帮我看看')

  // Video dropped onto kb pill preserves local path instead of extracting keyframes and dropping resolvedPath
  const kbPill = container.querySelector<HTMLElement>('[data-pet-drop-mode="kb"]')!
  const kbVideo = new File([new Uint8Array([9, 8, 7, 6])], 'lecture.mp4', { type: 'video/mp4' })
  const kbDt = { types: ['Files'], files: [kbVideo], items: [{ kind: 'file', type: 'video/mp4' }], dropEffect: 'none' }
  const kbDragEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(kbDragEnter, 'dataTransfer', { value: kbDt })
  container.dispatchEvent(kbDragEnter)
  const kbDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(kbDrop, 'dataTransfer', { value: kbDt })
  kbPill.dispatchEvent(kbDrop)
  await vi.advanceTimersByTimeAsync(10)
  await flush()
  expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
    type: 'drop-files',
    mode: 'kb',
    paths: ['C:\\Users\\demo\\Desktop\\lecture.mp4'],
  }))

  // Closing composer via Escape and clearing any organize status bubble unsuppresses edge-peek back to +45deg
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  dispatch({ type: 'notice', generation: 1, text: '' })
  expect(composer.hidden).toBe(true)
  expect(stage.style.transformOrigin).toBe('50% 50%')
  expect(stage.style.transform).toContain('rotateZ(45.00deg)')
  // Edge-peek rotation must sync the rotated hitbox via api.input
  expect(api.input).toHaveBeenCalled()

  // Dragging directly out of PEEKING must start from the current peek window X without jumping back to stale normalScreen.x
  const moveMock = vi.mocked(api.move)
  const lastPeekMove = moveMock.mock.calls.at(-1)?.[1]
  expect(lastPeekMove).toBeDefined()
  const peekWindowX = lastPeekMove!.x
  moveMock.mockClear()
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, screenX: 100, screenY: 200 }))
  window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, button: 0, buttons: 1, screenX: 120, screenY: 200 }))
  await vi.advanceTimersByTimeAsync(120)
  const dragMoves = moveMock.mock.calls.map(([, rect]) => rect.x)
  expect(dragMoves.length).toBeGreaterThan(0)
  expect(dragMoves[0]).toBeGreaterThanOrEqual(peekWindowX)
  expect(dragMoves.at(-1)).toBeCloseTo(peekWindowX + 20, -1)
  window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, screenX: 120, screenY: 200 }))
})

it('skips reading pathless blobs in organize mode and deduplicates staged files using resolved path and lastModified', async () => {
  const { extractPetFilesPayload } = await import('../src/client/pet-drop-files.ts')
  const imgFile = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
  const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })
  const imgBufSpy = vi.spyOn(imgFile, 'arrayBuffer')
  const txtSpy = vi.spyOn(txtFile, 'text')
  const extracted = await extractPetFilesPayload([imgFile, txtFile], document, window, () => '', 'organize')
  expect(extracted).toEqual({ paths: [], inlineImages: [] })
  expect(imgBufSpy).not.toHaveBeenCalled()
  expect(txtSpy).not.toHaveBeenCalled()

  const { container, api } = await activated()
  const pathMap = new WeakMap<File, string>()
  Object.assign(api, { getPathForFile: (file: File) => pathMap.get(file) ?? '' })
  const f1 = new File(['same'], 'report.txt', { type: 'text/plain', lastModified: 1000 })
  const f2 = new File(['same'], 'report.txt', { type: 'text/plain', lastModified: 1000 })
  const f1Dup = new File(['same'], 'report.txt', { type: 'text/plain', lastModified: 1000 })
  pathMap.set(f1, 'C:\\a\\report.txt')
  pathMap.set(f2, 'C:\\b\\report.txt')
  pathMap.set(f1Dup, 'C:\\a\\report.txt')

  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(fileInput, 'files', { value: [f1, f2, f1Dup], configurable: true })
  fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  expect(container.querySelectorAll('[data-pet-remove-staged]')).toHaveLength(2)
})

it('plays Xiaoyi voice pack with non-repeat rotation/cooldowns, stops on call/silent/hide, and protects tail-slap, workRail, call-end, and todo delete confirmation', async () => {
  vi.useFakeTimers()
  const originalAudio = window.Audio
  const createdAudio: Array<{ src: string; pause: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn> }> = []
  class TrackingAudio {
    src: string
    currentTime = 0
    volume = 1
    pause = vi.fn()
    removeAttribute = vi.fn(() => { this.src = '' })
    load = vi.fn()
    play = vi.fn(async () => {})
    constructor(src: string) {
      this.src = src
      createdAudio.push({ src, pause: this.pause, play: this.play })
    }
  }
  Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: TrackingAudio })

  try {
    // 1. Voice pack unit behavior: round-robin without repeat, per-kind cooldown, stop previous before new, silent error fallback
    let clockMs = 10_000
    let allowed = true
    const vp = createPetVoicePackPlayer({ canPlay: () => allowed, now: () => clockMs })
    expect(vp.play('tap')).toBe(true)
    expect(vp.play('tap')).toBe(false) // within 1200ms cooldown
    clockMs += 1300
    expect(vp.play('tap')).toBe(true)
    clockMs += 1300
    expect(vp.play('tap')).toBe(true)
    expect(createdAudio[0]!.src).not.toBe(createdAudio[1]!.src)
    expect(createdAudio[1]!.src).not.toBe(createdAudio[2]!.src)
    expect(createdAudio[0]!.pause).toHaveBeenCalled()
    allowed = false
    expect(vp.play('feed')).toBe(false)
    vp.dispose()

    // 2. Integrated pet-document checks: tail-slap shields soothe & non-interactive notices,
    // call-end keeps non-call ambient, single-session work clears rail
    createdAudio.length = 0
    const rich = appearance()
    rich.assets = [
      makeSyntheticPetAsset('idle', 'idle'),
      makeSyntheticPetAsset('wave', 'action'),
      makeSyntheticPetAsset('点击回应-傲娇生气', 'action'),
      makeSyntheticPetAsset('用鲸鱼尾巴拍打地面', 'action'),
      makeSyntheticPetAsset('点击回应-开心跃动', 'action'),
      makeSyntheticPetAsset('talk', 'speaking'),
    ]
    rich.catalog = {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'wave', role: 'action', pool: 'click' },
        { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
        { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '小动作' },
        { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
        { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
      ],
      scheduler: { top: { idle: 50, turn: 10, move: 10 }, categories: { 小动作: 30 } },
    }
    const { container, dispatch, players } = await activated(rich)
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!
    const workRail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!
    const player = players[0]!
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 100, width: 120, height: 140, top: 100, left: 100, right: 220, bottom: 240, toJSON: () => ({}),
    })

    // Trigger L3 tail-slap via angry chat-affect -> plays protest clip & voice, blocks hover soothe and non-interactive notice overwrite
    dispatch({ type: 'command', command: { kind: 'chat-affect', generation: 1, mood: 'angry', intensity: 0.95 } })
    expect(createdAudio.some(item => item.src.includes('protest-'))).toBe(true)
    const slapBubble = status.textContent
    // Hover stroke soothe must be blocked during tail-slap
    body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 110, clientY: 115 }))
    vi.advanceTimersByTime(100)
    body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 210, clientY: 115 }))
    expect(status.textContent).toBe(slapBubble)
    // Non-interactive notice and work status must not overwrite tail-slap protest bubble
    dispatch({ type: 'notice', generation: 1, text: '被摸得心里软乎乎的' })
    expect(status.textContent).toBe(slapBubble)
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '执行命令' } })
    expect(status.textContent).toBe(slapBubble)

    // Let tail-slap finish and enter normal state
    vi.advanceTimersByTime(1200)
    const lastPlayCmd = player.play.mock.calls.at(-1)?.[0]
    if (lastPlayCmd) player.options.onReceipt({ ...lastPlayCmd, status: 'ended' })

    // Work success/error voices & single-session workRail clearance
    dispatch({
      type: 'command',
      command: {
        kind: 'work',
        generation: 1,
        state: 'success',
        task: '完成',
        sessions: [{ sessionId: 's1', title: '单会话', state: 'success', task: '完成', updatedAt: Date.now() }],
      },
    })
    expect(createdAudio.some(item => item.src.includes('done-'))).toBe(true)
    const successCmd = player.play.mock.calls.at(-1)?.[0]
    if (successCmd) player.options.onReceipt({ ...successCmd, status: 'ended' })
    expect(workRail.hidden).toBe(true)

    // Chat-reply notice suppresses overlapping 'done' voicePack clip when work transitions to success
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '回复中' } })
    vi.advanceTimersByTime(3500)
    createdAudio.length = 0
    dispatch({ type: 'notice', generation: 1, text: '我来帮你看下这个问题～', noticeId: 'chat-reply-coord-1', priority: 'interactive' })
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'success', task: '完成' } })
    expect(createdAudio.some(item => item.src.includes('done-'))).toBe(false)

    // Stopping call speaking does not interrupt an active non-call ambient clip
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'idle' } })
    player.play.mockClear()
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 150, clientY: 120 }))
    const nonCallClip = player.play.mock.calls.at(-1)?.[0]
    expect(nonCallClip).toBeDefined()
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true } })
    expect(createdAudio.at(-1)!.pause).toHaveBeenCalled()
    player.play.mockClear()
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false } })
    expect(player.play).not.toHaveBeenCalled()

    // Todo panel skips 5s auto-refresh while delete confirmation is active
    const listMock = vi.fn(async () => [
      { id: 't1', text: '测试待办', done: false, dueAt: null, createdAt: 1, updatedAt: 1 },
    ])
    const panel = createPetTodoPanel({
      list: listMock,
      add: async () => ({ id: 't2', text: 'x', done: false, dueAt: null, createdAt: 2, updatedAt: 2 }),
      update: async () => ({ id: 't1', text: '测试待办', done: true, dueAt: null, createdAt: 1, updatedAt: 2 }),
      remove: async () => true,
    })
    document.body.append(panel.el)
    await panel.refresh()
    expect(listMock).toHaveBeenCalledTimes(1)
    panel.el.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click()
    await vi.advanceTimersByTimeAsync(6000)
    expect(listMock).toHaveBeenCalledTimes(1)
    panel.dispose()
  } finally {
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: originalAudio })
    vi.useRealTimers()
  }
})

it('includes above-composer chatLog in blockingControls and preserves non-empty composer on pet body pointerdown', async () => {
  const { container, api, dispatch } = await activated()
  const form = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  const chatLog = container.querySelector<HTMLElement>('[data-pet-chat-log]')!
  const status = container.querySelector<HTMLElement>('.pet-bubble')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const stack = form.parentElement!

  // Open composer, submit one chat turn so chatLog is visible, then type an active draft
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  input.value = '今天怎么样'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flush()
  const req = api.report.mock.calls.find(([ev]) => ev.type === 'input-request')?.[0] as { requestId: string; attemptId: string }
  dispatch({
    type: 'notice',
    generation: 1,
    text: '发送成功',
    chat: 'sent',
    requestId: req.requestId,
    attemptId: req.attemptId,
  })
  dispatch({ type: 'notice', generation: 1, noticeId: 'chat-reply-test-1', text: '我在听呢～' })
  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  expect(chatLog.hidden).toBe(false)
  input.value = '正在输入的内容'

  // Press on pet body while composer has active text -> composer draft stays intact!
  body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
  expect(form.hidden).toBe(false)
  expect(input.value).toBe('正在输入的内容')

  // Layout near bottom edge puts chatLog in .is-above and keeps status bubble floor above chatLog top
  vi.spyOn(stack, 'getBoundingClientRect').mockReturnValue(new DOMRect(960, 740, 220, 40))
  vi.spyOn(chatLog, 'getBoundingClientRect').mockReturnValue(new DOMRect(960, 560, 220, 174))
  Object.defineProperty(status, 'offsetHeight', { value: 60, configurable: true })
  Object.defineProperty(status, 'offsetWidth', { value: 180, configurable: true })
  dispatch({ type: 'notice', generation: 1, text: '思考中…' })
  dispatch({
    type: 'layout',
    generation: 1,
    layout: { bounds: { x: 1060, y: 500, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 800 } },
  })
  expect(chatLog.classList.contains('is-above')).toBe(true)
  expect(Number.parseFloat(status.style.maxHeight)).toBeLessThan(560)
})

it('renders validActions, refile-organized picker, and voice-reply hold even when detail is present without image', () => {
  vi.useFakeTimers()
  try {
    const status = document.createElement('div')
    status.className = 'pet-bubble'
    document.body.append(status)
    const reported: unknown[] = []
    let pttNotice = false
    const bubbleTimer = createPetBubbleTimerController(() => {})
    const bubbleView = createPetBubbleViewController({
      document,
      view: window,
      status,
      bubbleTimer,
      tactileReactions: createPetTactileReactionHelper(),
      isDisposed: () => false,
      getGeneration: () => 1,
      isControlsMounted: () => false,
      isCallSpeaking: () => false,
      isCallRequested: () => false,
      isPttFailureNoticeActive: () => pttNotice,
      setPttFailureNoticeActive: (next) => { pttNotice = next },
      setChipPttCapturing: () => {},
      onResetBubbleMeta: () => {},
      layoutStatus: () => {},
      requestInputSync: () => {},
      openComposerFromBubble: () => {},
      report: (event) => { reported.push(event) },
    })
    cleanups.push(() => {
      bubbleTimer.clearTimer()
      status.remove()
    })

    bubbleView.setStatus('已归档「合同.pdf」', 8000, undefined, '文档 · 合同归档', {
      noticeId: 'org-detail-1',
      priority: 'interactive',
      actions: [
        { id: 'refile-organized', label: '换个分类', draft: 'entry-42' },
        { id: 'voice-reply', label: '按住回复' },
      ],
    })
    expect(status.classList.contains('has-actions')).toBe(true)
    expect(status.classList.contains('has-img')).toBe(false)
    expect(status.querySelector('.pet-bubble-detail')?.textContent).toBe('文档 · 合同归档')
    expect(status.querySelectorAll('.pet-bubble-chip')).toHaveLength(2)

    const voiceChip = status.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
    voiceChip.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    vi.advanceTimersByTime(200)
    expect(reported).toContainEqual({ type: 'ptt-voice', generation: 1, active: true })
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    expect(reported).toContainEqual({ type: 'ptt-voice', generation: 1, active: false })

    bubbleView.setStatus('已归档「合同.pdf」', 8000, undefined, '文档 · 合同归档', {
      noticeId: 'org-detail-2',
      priority: 'interactive',
      actions: [{ id: 'refile-organized', label: '换个分类', draft: 'entry-42' }],
    })
    status.querySelector<HTMLButtonElement>('[data-pet-bubble-action="refile-organized"]')!.click()
    const picker = status.querySelector<HTMLElement>('[data-pet-refile-picker]')
    expect(picker).not.toBeNull()
    picker!.querySelector<HTMLButtonElement>('[data-pet-refile-category="工作项目"]')!.click()
    expect(reported.at(-1)).toEqual({
      type: 'bubble-action',
      generation: 1,
      actionId: 'refile-organized',
      noticeId: 'org-detail-2',
      draft: 'entry-42|工作项目',
    })
  } finally {
    vi.useRealTimers()
  }
})

it('positions dom.anchor via GPU translate3d during transient drag/flight frames, syncs viewport across monitors, coalesces slow move IPC, skips mid-drag layout storms, and disables CSS blur while moving', async () => {
  vi.useFakeTimers()
  let now = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { container, api, dispatch } = await activated(dragAppearance())
  const sendHud = (message: PetDesktopMessage | DesktopPetHudMessage): void => {
    Reflect.apply(dispatch, undefined, [message])
  }
  dispatch({
    type: 'displays',
    displays: [
      { bounds: { x: 0, y: 0, width: 1536, height: 824 }, workArea: { x: 0, y: 0, width: 1536, height: 824 } },
      { bounds: { x: 1536, y: 0, width: 1536, height: 824 }, workArea: { x: 1536, y: 0, width: 1536, height: 824 } },
    ],
  })
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 200, y: 150, width: 240, height: 240 },
      viewport: { x: -92, y: -228, width: 1720, height: 1280 },
    },
  })
  const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
  expect(anchor.style.left).toBe('292px')
  expect(anchor.style.top).toBe('378px')
  expect(anchor.style.transform).toBe('')

  // 1. Coalesce in-flight transient api.move while updating dom.anchor.style.transform synchronously on every frame
  let resolveSlowMove!: () => void
  const slowMovePromise = new Promise<void>((resolve) => { resolveSlowMove = resolve })
  api.move.mockReset()
  api.move.mockImplementationOnce(() => slowMovePromise).mockImplementation(async () => {})

  const body = container.querySelector('[data-pet-body]')!
  body.dispatchEvent(pointer('pointerdown', 300, 250, 1))
  now += 16
  window.dispatchEvent(pointer('pointermove', 380, 290, 1))
  vi.advanceTimersToNextFrame()
  expect(api.move).toHaveBeenCalledTimes(1)
  expect(anchor.style.transform).toMatch(/^translate3d\(-?\d+px, -?\d+px, 0\)$/)

  // While slowMovePromise is pending, intermediate transient frames do NOT backlog IPC
  now += 16
  window.dispatchEvent(pointer('pointermove', 520, 350, 1))
  vi.advanceTimersToNextFrame()
  now += 16
  window.dispatchEvent(pointer('pointermove', 640, 390, 1))
  vi.advanceTimersToNextFrame()
  expect(api.move).toHaveBeenCalledTimes(1)
  const latestMoveTransform = anchor.style.transform
  expect(latestMoveTransform).toMatch(/^translate3d\(-?\d+px, -?\d+px, 0\)$/)

  // Mid-drag layout echo at an earlier point must NOT trigger input sync storm or snap anchor backwards
  api.input.mockClear()
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 260, y: 180, width: 240, height: 240 },
      viewport: { x: -92, y: -228, width: 1720, height: 1280 },
    },
  })
  expect(api.input).not.toHaveBeenCalled()
  expect(anchor.style.left).toBe('352px')
  expect(anchor.style.transform).not.toBe('')

  // Viewport sync across monitors re-anchors transform cleanly without full layout/input sync
  sendHud({
    type: 'viewport',
    generation: 1,
    viewport: { x: 1400, y: -228, width: 1720, height: 1280 },
  })
  expect(api.input).not.toHaveBeenCalled()
  expect(anchor.style.transform).toMatch(/^translate3d\(-?\d+px, -?\d+px, 0\)$/)

  // Resolving in-flight transient move flushes only the latest pending transient position
  resolveSlowMove()
  await flush()
  expect(api.move).toHaveBeenCalledTimes(2)
  expect(api.move.mock.calls[1]?.[2]).toEqual({ transient: true })

  // Non-transient pointerup commit fires immediately and layout at rest resets transform to ''
  window.dispatchEvent(pointer('pointerup', 640, 390, 0))
  await flush()
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 540, y: 290, width: 240, height: 240 },
      viewport: { x: -92, y: -228, width: 1720, height: 1280 },
    },
  })
  expect(anchor.style.transform).toBe('')
  expect(anchor.style.left).toBe('632px')
  expect(anchor.style.top).toBe('518px')

  // 2. Verify pet.css promotes .pet-anchor, disables blur while moving (including score/todo/menu), and hides .pet-dock
  const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  expect(css).toContain('will-change: transform;')
  expect(css).toContain('backdrop-filter: none;')
  const motionBlurRule = /\[data-pet-motion="drag"\][\s\S]*?backdrop-filter:\s*none;/u.exec(css)?.[0] ?? ''
  expect(motionBlurRule).toContain('.pet-score')
  expect(motionBlurRule).toContain('.pet-todo-panel')
  expect(motionBlurRule).toContain('.pet-menu-column')
  expect(motionBlurRule).toContain('~ .pet-score')
  expect(css).toMatch(/\[data-pet-motion="drag"\][\s\S]*?\.pet-dock[\s\S]*?opacity:\s*0;[\s\S]*?pointer-events:\s*none;/)
})

it('preserves live anchor transform during active flight, walk-to, and move when !sizeChanged layout arrives, and defers sizeChanged layout until active motion settles', async () => {
  vi.useFakeTimers()
  try {
    let now = 2000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { container, api, dispatch } = await activated(dragAppearance())
    dispatch({
      type: 'displays',
      displays: [{ bounds: { x: 0, y: 0, width: 1536, height: 824 }, workArea: { x: 0, y: 0, width: 1536, height: 824 } }],
    })
    const baseViewport = { x: -92, y: -228, width: 1720, height: 1280 }
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 200, y: 150, width: 240, height: 240 }, viewport: baseViewport },
    })
    const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
    const body = container.querySelector('[data-pet-body]')!
    const parseVisualPos = (): { x: number; y: number } => {
      const left = parseFloat(anchor.style.left) || 0
      const top = parseFloat(anchor.style.top) || 0
      const m = /^translate3d\((-?\d+)px, (-?\d+)px, 0\)$/.exec(anchor.style.transform)
      return { x: left + (m ? Number(m[1]) : 0), y: top + (m ? Number(m[2]) : 0) }
    }

    // 1. Mid-drag cross-monitor sizePercent layout is deferred until motion settles, preserving live drag size & position
    body.dispatchEvent(pointer('pointerdown', 300, 250, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 420, 310, 1))
    vi.advanceTimersToNextFrame()
    const dragPosBeforeResize = parseVisualPos()
    api.input.mockClear()
    dispatch({
      type: 'layout',
      generation: 1,
      layout: {
        bounds: { x: 310, y: 200, width: 320, height: 320 },
        viewport: { x: -92, y: -228, width: 1720, height: 1280 },
      },
    })
    expect(anchor.style.width).toBe('240px')
    expect(anchor.style.height).toBe('240px')
    expect(parseVisualPos()).toEqual(dragPosBeforeResize)
    expect(api.input).not.toHaveBeenCalled()

    // 2. Fast release enters active flight; stale !sizeChanged layout must NOT snap anchor back to server bounds
    now += 16
    window.dispatchEvent(pointer('pointermove', 620, 310, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 840, 310, 1))
    window.dispatchEvent(pointer('pointerup', 840, 310, 0))
    expect(container.dataset.petMotion).toBe('flight')
    now += 32
    vi.advanceTimersToNextFrame()
    now += 32
    vi.advanceTimersToNextFrame()
    const flightPos = parseVisualPos()
    api.input.mockClear()
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 200, y: 150, width: 240, height: 240 }, viewport: baseViewport },
    })
    expect(container.dataset.petMotion).toBe('flight')
    expect(anchor.style.transform).not.toBe('')
    expect(parseVisualPos()).toEqual(flightPos)
    expect(api.input).not.toHaveBeenCalled()

    // A sizeChanged layout during flight must NOT stop flight mid-air; it applies smoothly once flight settles
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 200, y: 150, width: 320, height: 320 }, viewport: baseViewport },
    })
    expect(container.dataset.petMotion).toBe('flight')
    expect(anchor.style.width).toBe('240px')
    for (let i = 0; i < 600 && container.dataset.petMotion === 'flight'; i++) {
      now += 32
      vi.advanceTimersToNextFrame()
    }
    expect(container.dataset.petMotion).toBe('idle')
    expect(anchor.style.width).toBe('320px')
    expect(anchor.style.height).toBe('320px')

    // Restore 240px size at rest before walk-to test
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 200, y: 150, width: 240, height: 240 }, viewport: baseViewport },
    })
    expect(anchor.style.width).toBe('240px')

    // 3. Active walk-to: stale !sizeChanged layout preserves live walking position without snapback
    dispatch({
      type: 'command',
      command: { kind: 'walk-to', generation: 1, x: 960, y: 420 },
    })
    expect(container.dataset.petMotion).toBe('walk-to')
    for (let i = 0; i < 6; i++) {
      now += 120
      vi.advanceTimersToNextFrame()
    }
    const walkPos = parseVisualPos()
    expect(anchor.style.transform).not.toBe('')
    api.input.mockClear()
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 220, y: 170, width: 240, height: 240 }, viewport: baseViewport },
    })
    expect(container.dataset.petMotion).toBe('walk-to')
    expect(anchor.style.transform).not.toBe('')
    expect(parseVisualPos()).toEqual(walkPos)
    expect(api.input).not.toHaveBeenCalled()

    // 4. Active ambient move: layout controller preserves live anchorScreen/transform when !sizeChanged
    const state = createInitialPetDocumentState()
    const domAnchor = document.createElement('div')
    const domBody = document.createElement('div')
    const domStage = document.createElement('div')
    const domStatus = document.createElement('div')
    const domStatusPill = document.createElement('div')
    const domDock = document.createElement('div')
    const domFeedTray = document.createElement('div')
    const domCallPanel = document.createElement('div')
    const domComposer = document.createElement('form')
    const domComposerStack = document.createElement('div')
    const domChatLog = document.createElement('div')
    const domStagedFilesBar = document.createElement('div')
    const domFailedInputs = document.createElement('div')
    const domWorkRail = document.createElement('div')
    domComposer.hidden = true
    domCallPanel.hidden = true
    domFeedTray.hidden = true
    domWorkRail.hidden = true
    domStatusPill.hidden = true
    const requestInputSync = vi.fn()
    const stopMotion = vi.fn((s: Shape) => { s.motion = undefined })
    const layoutCtrl = createPetLayoutController({
      document,
      view: window,
      container: document.createElement('div'),
      dom: {
        anchor: domAnchor, body: domBody, stage: domStage, status: domStatus, statusPill: domStatusPill,
        dock: domDock, feedTray: domFeedTray, callPanel: domCallPanel, composer: domComposer,
        composerStack: domComposerStack, chatLog: domChatLog, stagedFilesBar: domStagedFilesBar,
        failedInputs: domFailedInputs, workRail: domWorkRail,
      } as Parameters<typeof createPetLayoutController>[0]['dom'],
      state,
      bodyBox: () => ({ width: 240, height: 135, offsetX: 0, offsetY: 52 }),
      motionSpace: () => ({ areas: [], panels: [], bounds: [], size: 240, height: 240, sideAllow: 0 }),
      displayPanels: () => [],
      stopMotion,
      moveWindow: () => {},
      isAffectUpset: () => false,
      syncStatusPill: () => {},
      layoutMenu: () => {},
      requestInputSync,
    })
    layoutCtrl.applyLayout({ bounds: { x: 200, y: 150, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1720, height: 1280 } })
    state.current = {
      motion: { kind: 'move', fromX: 200, fromY: 150, toX: 520, started: 0, lead: 0, tail: 0, nominal: 1500, width: 240, height: 240 },
    } as Shape
    layoutCtrl.positionAnchor(380, 150)
    expect(domAnchor.style.transform).toBe('translate3d(180px, 0px, 0)')
    requestInputSync.mockClear()
    layoutCtrl.applyLayout({ bounds: { x: 230, y: 150, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1720, height: 1280 } })
    expect(domAnchor.style.left).toBe('230px')
    expect(domAnchor.style.transform).toBe('translate3d(150px, 0px, 0)')
    expect(stopMotion).not.toHaveBeenCalled()
    expect(requestInputSync).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('avoids mid-drag non-transient commits, forced reflows, and mid-flight re-grab snapback', async () => {
  vi.useFakeTimers()
  try {
    let now = 5000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { container, api, dispatch } = await activated(dragAppearance())
    dispatch({
      type: 'displays',
      displays: [{ bounds: { x: 0, y: 0, width: 2048, height: 1152 }, workArea: { x: 0, y: 0, width: 2048, height: 1152 } }],
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 400, y: 300, width: 462, height: 462 }, viewport: { x: 186, y: -135, width: 1863, height: 1423 } },
    })
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const stage = container.querySelector<HTMLElement>('.pet-stage')!
    const bodyMeasureSpy = vi.spyOn(body, 'getBoundingClientRect')
    api.move.mockClear()
    api.input.mockClear()
    bodyMeasureSpy.mockClear()

    // 1. Slow/pausing drag stays 100% transient with zero forced body reflows and ignores drag video loadeddata
    body.dispatchEvent(pointer('pointerdown', 600, 500, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 620, 504, 1))
    for (let i = 0; i < 12; i++) {
      now += 16
      vi.advanceTimersToNextFrame()
      await flush()
    }
    stage.dispatchEvent(new Event('loadeddata'))
    vi.advanceTimersToNextFrame()
    await flush()
    expect(bodyMeasureSpy).not.toHaveBeenCalled()
    expect(api.move.mock.calls.length).toBeGreaterThan(0)
    expect(api.move.mock.calls.every(([, , opts]) => opts?.transient === true)).toBe(true)

    // 2. Fast flick into flight, then re-grab mid-flight starts from live anchorScreen without snapping back to 400
    now += 16
    window.dispatchEvent(pointer('pointermove', 860, 504, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 1100, 504, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 1340, 504, 1))
    window.dispatchEvent(pointer('pointerup', 1340, 504, 0))
    expect(container.dataset.petMotion).toBe('flight')
    for (let i = 0; i < 4; i++) {
      now += 16
      vi.advanceTimersToNextFrame()
      await flush()
    }
    const flightX = Math.round(apiMotion(container).x ?? 0)
    expect(flightX).toBeGreaterThan(800)

    api.move.mockClear()
    body.dispatchEvent(pointer('pointerdown', 1340, 504, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 1360, 504, 1))
    vi.advanceTimersToNextFrame()
    await flush()
    const regrabX = api.move.mock.calls[0]?.[1].x ?? 0
    expect(regrabX).toBeGreaterThan(750)
    window.dispatchEvent(pointer('pointerup', 1360, 504, 0))
    await flush()
    expect(api.move.mock.calls.filter(([, , opts]) => opts?.transient !== true)).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it('suppresses shatter tactile SFX while a voice call or PTT session is active', async () => {
  const originalAudioContext = window.AudioContext
  let createdOscillators = 0
  class FakeAudioContext {
    state: AudioContextState = 'running'
    currentTime = 0
    destination = {}
    createGain() {
      return {
        connect: vi.fn(),
        gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      }
    }
    createOscillator() {
      createdOscillators += 1
      return {
        type: 'triangle',
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      }
    }
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {})
  }
  Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext })
  const container = document.createElement('div')
  document.body.append(container)
  const state = createInitialPetDocumentState()
  const baseAppearance = appearance()
  state.current = {
    appearance: baseAppearance,
    catalog: baseAppearance.catalog,
    behavior: { switches: { clickSound: true, notifications: true, lockScreen: false, tray: true } },
    callSpeaking: false,
    sleep: 'awake',
  } as never
  const audio = createPetAudioController({
    view: window,
    document,
    container,
    state,
    isSpeakingHold: () => false,
    getAffectSnapshot: () => ({ affection: 0.5, sleepiness: 0, phase: 'idle' } as never),
  })
  try {
    state.companionState = { voiceCallActive: true }
    audio.playTactileSound('shatter')
    expect(createdOscillators).toBe(0)

    state.companionState = { voiceCallActive: false }
    state.callRequested = true
    audio.playTactileSound('shatter')
    expect(createdOscillators).toBe(0)

    state.callRequested = false
    state.dockPttActive = true
    audio.playTactileSound('shatter')
    expect(createdOscillators).toBe(0)

    state.dockPttActive = false
    audio.playTactileSound('shatter')
    expect(createdOscillators).toBe(1)
  } finally {
    audio.dispose()
    Object.defineProperty(window, 'AudioContext', { configurable: true, writable: true, value: originalAudioContext })
  }
})

it('keeps petMotion idle and dock visible on plain left-click while switching to drag only past DRAG_THRESHOLD', async () => {
  const { container, api, dispatch } = await activated(dragAppearance())
  dispatch(singleScreen)
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!

  body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  expect(dock.classList.contains('is-visible')).toBe(true)

  // Plain left-click press must keep data-pet-motion="idle" and dragging=false until DRAG_THRESHOLD is crossed
  body.dispatchEvent(pointer('pointerdown', 100, 100, 1))
  expect(container.dataset.petMotion).toBe('idle')
  expect(apiMotion(container)).toMatchObject({ kind: 'drag', dragging: false })
  expect(dock.classList.contains('is-visible')).toBe(true)
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ interactive: true, dragging: false }))

  window.dispatchEvent(pointer('pointerup', 100, 100, 0))
  body.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
  expect(container.dataset.petMotion).toBe('idle')
  expect(dock.classList.contains('is-visible')).toBe(true)

  // Real drag past DRAG_THRESHOLD (>= 5px) switches data-pet-motion to "drag" and api.input dragging=true
  body.dispatchEvent(pointer('pointerdown', 100, 100, 1))
  expect(container.dataset.petMotion).toBe('idle')
  window.dispatchEvent(pointer('pointermove', 112, 106, 1))
  expect(container.dataset.petMotion).toBe('drag')
  expect(apiMotion(container)).toMatchObject({ kind: 'drag', dragging: true })
  expect(api.input).toHaveBeenLastCalledWith(1, expect.objectContaining({ interactive: true, dragging: true }))
  window.dispatchEvent(pointer('pointercancel', 112, 106, 0))
  expect(container.dataset.petMotion).toBe('idle')
})

it('extends dock input hit region upward by 14px to eliminate the hover gap below pet-body', async () => {
  const { container, api } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!

  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 50, 120, 285))
  const dockRectSpy = vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 343, 200, 36))

  body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  const lastRects = vi.mocked(api.input).mock.calls.at(-1)![1].rects ?? []
  const bodyBottom = 50 + 285
  const dockHit = lastRects.find(r => r.x === 80 && r.width === 200)
  expect(dockHit).toEqual({ x: 80, y: 329, width: 200, height: 50 })
  expect(dockHit!.y).toBeLessThanOrEqual(bodyBottom)

  // Even at 14px fade-in/DPI rounding offset (335 + 14 = 349), upward bridge still meets body.bottom with zero gap
  dockRectSpy.mockReturnValue(new DOMRect(80, 349, 200, 36))
  dock.dispatchEvent(new Event('transitionend'))
  const fadeRects = vi.mocked(api.input).mock.calls.at(-1)![1].rects ?? []
  expect(fadeRects).toContainEqual({ x: 80, y: 335, width: 200, height: 50 })

  // Near top edge (y < 14), upward padding clamps at y = 0
  dockRectSpy.mockReturnValue(new DOMRect(80, 4, 200, 36))
  dock.dispatchEvent(new Event('transitionend'))
  const clampedRects = vi.mocked(api.input).mock.calls.at(-1)![1].rects ?? []
  expect(clampedRects).toContainEqual({ x: 80, y: 0, width: 200, height: 40 })
})

it('restores dock visibility on body pointermove or click after blur clears bodyHovered without pointerenter', async () => {
  vi.useFakeTimers()
  try {
    const { container, api } = await activated()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!
    vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 343, 200, 36))

    // 0. Pressed pointermove (buttons=1) at startup does not prematurely reveal dock; unpressed pointermove (buttons=0) does
    body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, buttons: 1, clientX: 120, clientY: 160 }))
    expect(dock.classList.contains('is-visible')).toBe(false)

    // 1. After blur + dock hide timer, moving inside .pet-body (buttons=0) restores dock & bodyHovered without leaving/re-entering
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    expect(dock.classList.contains('is-visible')).toBe(true)
    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(2000)
    expect(dock.classList.contains('is-visible')).toBe(false)

    body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, buttons: 0, clientX: 120, clientY: 160 }))
    expect(dock.classList.contains('is-visible')).toBe(true)
    vi.advanceTimersByTime(2500)
    expect(dock.classList.contains('is-visible')).toBe(true)

    // 2. After blur + dock hide timer, clicking inside .pet-body restores dock for a fresh 2s grace window without freezing bubbles
    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(2000)
    expect(dock.classList.contains('is-visible')).toBe(false)

    body.dispatchEvent(pointer('pointerdown', 120, 160, 1))
    window.dispatchEvent(pointer('pointerup', 120, 160, 0))
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 120, clientY: 160 }))
    expect(dock.classList.contains('is-visible')).toBe(true)
    expect(status.dataset.bubblePaused).toBeUndefined()
    expect(vi.mocked(api.input).mock.calls.at(-1)![1].rects).toContainEqual({ x: 80, y: 329, width: 200, height: 50 })
    vi.advanceTimersByTime(1900)
    expect(dock.classList.contains('is-visible')).toBe(true)
    vi.advanceTimersByTime(100)
    expect(dock.classList.contains('is-visible')).toBe(false)

    // 3. During the 2s post-blur grace window, clicking refreshes the 2s window and subsequent pointermove holds it indefinitely
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(1000)
    expect(dock.classList.contains('is-visible')).toBe(true)
    body.dispatchEvent(pointer('pointerdown', 120, 160, 1))
    window.dispatchEvent(pointer('pointerup', 120, 160, 0))
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: 120, clientY: 160 }))
    vi.advanceTimersByTime(1500)
    expect(dock.classList.contains('is-visible')).toBe(true)
    body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, buttons: 0, clientX: 121, clientY: 160 }))
    vi.advanceTimersByTime(2500)
    expect(dock.classList.contains('is-visible')).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('P0-1: restricts menuKeepAlive corridors to narrow adjacent gaps and prevents mouseleave/pointerleave from insta-killing open menus', async () => {
  const { container, api, dispatch } = await activated()
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 212 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pet-menu-column') ? 260 : 0
  })
  // Narrow right space fits root (212px) on right; make room on left for 2nd col so submenu wraps across .pet-body if non-compact,
  // or place root near right edge where child wraps to opposite side of body (wide gap > 16px)
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1200, height: 768 }, workArea: { x: 0, y: 0, width: 1200, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 640, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 768 } } })
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(690, 219, 120, 197))

  openMenu(container)
  const menu = container.querySelector<HTMLDetailsElement>('.pet-menu')!
  expect(menu.open).toBe(true)

  // Adjacent root corridor (6px gap between body.right=810 and root.left=816) is included and narrow (<= 16px)
  const rootOverlayRects = api.input.mock.calls.at(-1)?.[1].overlayRects ?? []
  expect(rootOverlayRects.length).toBeGreaterThan(0)
  expect(rootOverlayRects.every(r => r.width <= 16 || r.height <= 16)).toBe(true)

  // Force a wide gap (>16px) when body is partially off-screen left or child wraps across .pet-body
  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1040, height: 768 }, workArea: { x: 0, y: 0, width: 1040, height: 768 } }] })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 450, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1040, height: 768 } } })
  // Submenu width increases during layout so level-1 wraps across .pet-body (x=500..700) to the left side
  let childReads = 0
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (!this.classList.contains('pet-menu-column')) return 0
    if (this.querySelector('[data-pet-menu-back]') !== null) return ++childReads === 1 ? 160 : 210
    return 160
  })
  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 219, 200, 197))
  openMenu(container)
  clickMenu(container, '[data-pet-submenu="动作"]')
  const cols = [...container.querySelectorAll<HTMLElement>('.pet-menu-column')].filter(c => !c.hidden)
  expect(cols).toHaveLength(2)
  // Verify child genuinely wrapped to opposite (left) side of .pet-body while root remained on right side
  expect(parseFloat(cols[0]!.style.left)).toBeGreaterThanOrEqual(700)
  expect(parseFloat(cols[1]!.style.left) + 210).toBeLessThanOrEqual(500)
  const wrappedOverlayRects = api.input.mock.calls.at(-1)?.[1].overlayRects ?? []
  // Wrapping across .pet-body must NEVER emit a wide screen-blocking corridor (>16px in both dimensions)
  expect(wrappedOverlayRects.every(r => r.width <= 16 || r.height <= 16)).toBe(true)

  // Moving cursor across corridor: dom.menu pointerleave and window mouseleave must NOT insta-kill .pet-menu or drop interactive
  menu.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
  expect(api.input.mock.calls.at(-1)?.[1].interactive).toBe(true)
  window.dispatchEvent(new Event('mouseleave'))
  expect(menu.open).toBe(true)

  // Main-process overlay-cancel (after OVERLAY_OUTSIDE_MS grace) closes .pet-menu cleanly
  dispatch({ type: 'overlay-cancel' })
  expect(menu.open).toBe(false)
})

it('P0-2: clamps floor-resting dock/composer/callPanel/feedTray inside workBottom, drops non-finite rects, and re-layouts todoPanel on layout/viewport', async () => {
  const { container, api, dispatch } = await activated()
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const feedTray = container.querySelector<HTMLElement>('[data-pet-feed-tray]')!
  const composerStack = container.querySelector<HTMLElement>('[data-pet-composer]')!.parentElement!
  const callPanel = container.querySelector<HTMLElement>('[data-pet-call-panel]')!
  const shape = container.querySelector<HTMLElement>('[data-pet-shape="current"]')!
  const video = document.createElement('video')
  video.className = 'is-front'
  Object.defineProperties(video, { videoWidth: { value: 1 }, videoHeight: { value: 2 } })
  shape.append(video)

  vi.spyOn(dock, 'getBoundingClientRect').mockImplementation(() => new DOMRect(420, 480 + parseFloat(dock.style.top), 200, 38))
  vi.spyOn(composerStack, 'getBoundingClientRect').mockImplementation(() => new DOMRect(400, 480 + parseFloat(composerStack.style.top), 224, 42))
  vi.spyOn(callPanel, 'getBoundingClientRect').mockImplementation(() => new DOMRect(420, 480 + parseFloat(callPanel.style.top), 200, 40))
  vi.spyOn(feedTray, 'getBoundingClientRect').mockImplementation(() => new DOMRect(430, 480 + parseFloat(feedTray.style.top), 180, 34))

  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 0, width: 1280, height: 720 } }] })
  // Pet resting directly on bottom floor: y=480, height=240 -> anchor bottom=720, workBottom=716
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 400, y: 480, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1280, height: 720 } } })

  expect(480 + parseFloat(dock.style.top) + 38).toBeLessThanOrEqual(716)
  expect(480 + parseFloat(composerStack.style.top) + 42).toBeLessThanOrEqual(716)
  expect(480 + parseFloat(callPanel.style.top) + 40).toBeLessThanOrEqual(716)
  const dockTopVp = 480 + parseFloat(dock.style.top)
  const feedTopVp = 480 + parseFloat(feedTray.style.top)
  expect(feedTopVp).toBeGreaterThanOrEqual(4)
  expect(feedTopVp + 34).toBeLessThanOrEqual(dockTopVp - 4 + 0.01)

  // Non-finite and non-positive rects must be strictly filtered out before calling api.input
  dock.classList.add('is-visible')
  vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue(new DOMRect(Number.NaN, 100, 200, 38))
  dock.dispatchEvent(new Event('transitionend'))
  const sanitizedRects = api.input.mock.calls.at(-1)?.[1].rects ?? []
  expect(sanitizedRects.every(r =>
    Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height)
    && r.width > 0 && r.height > 0)).toBe(true)

  // Open todoPanel and verify layout & viewport messages re-position it
  openMenu(container)
  clickMenu(container, '[data-pet-todo]')
  const todoEl = container.querySelector<HTMLElement>('.pet-todo-panel')!
  expect(todoEl).not.toBeNull()
  Object.defineProperty(todoEl, 'offsetWidth', { configurable: true, value: 300 })
  Object.defineProperty(todoEl, 'offsetHeight', { configurable: true, value: 200 })
  const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 240, 240))
  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(160, 120, 120, 180))
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 100, y: 100, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1280, height: 720 } } })
  const leftAfterLayout = todoEl.style.left
  expect(leftAfterLayout).not.toBe('')

  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 100, 240, 240))
  vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(360, 120, 120, 180))
  dispatchHud(dispatch, { type: 'viewport', generation: 1, viewport: { x: -200, y: 0, width: 1280, height: 720 } })
  // Clamped to workArea (area.x = 0 -> min viewport x = 208), so screen x stays >= workArea.x + 8 instead of going off-screen.
  const screenLeftAfterShift = -200 + 300 + parseFloat(todoEl.style.left)
  expect(screenLeftAfterShift).toBe(8)
  expect(todoEl.style.left).toBe(leftAfterLayout)
})

it('P0-5: never permanently blacklists idle in failedLocals and avoids double-load thrash when playLocal replaces idle', async () => {
  vi.useFakeTimers()
  const { container, dispatch, players } = await activated()
  dispatch({ type: 'command', command: homeBehavior() })
  vi.advanceTimersByTime(8500)
  const firstIdle = lastLocalCommand(players)
  expect(firstIdle.name).toBe('idle')
  // Failing idle must NOT blacklist idle permanently
  players[0]!.options.onReceipt({ ...firstIdle, status: 'failed', reason: 'decode-error' })
  // Next click -> wave -> wave ends -> enterDwell must still be able to schedule idle again
  container.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
  const waveCmd = lastLocalCommand(players)
  expect(waveCmd.name).toBe('wave')
  // playLocal must NOT call player.cancel(idle) before player.play(wave) (prevents restoreIdle double-load thrash)
  expect(players[0]!.cancel).not.toHaveBeenCalled()
  // Real createPetPlayer integration: replacing running idle via playLocal calls back.load() ONCE (zero double-load thrash)
  // and keeps the old frame .is-front until the replacement commits
  const realContainer = document.createElement('main')
  document.body.append(realContainer)
  let realListener: ((message: PetDesktopMessage) => void) | undefined
  const realApi: PetRendererApi = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((cb: Parameters<PetRendererApi['subscribe']>[0]) => { realListener = cb; return () => { realListener = undefined } }),
  }
  let urlSeq = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:real-${++urlSeq}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const loadCounts = new WeakMap<HTMLVideoElement, number>()
  const pausedState = new WeakMap<HTMLVideoElement, boolean>()
  const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
    if (this instanceof HTMLVideoElement) loadCounts.set(this, (loadCounts.get(this) ?? 0) + 1)
  })
  const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    if (this instanceof HTMLVideoElement) pausedState.set(this, true)
  })
  const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    if (this instanceof HTMLVideoElement) pausedState.set(this, false)
    return Promise.resolve()
  })
  const origPaused = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'paused')
  Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
    configurable: true,
    get(this: HTMLMediaElement) { return this instanceof HTMLVideoElement ? (pausedState.get(this) ?? true) : true },
  })
  const realMounted = mountPetDocument(realContainer, realApi, { loadTimeoutMs: 500 })
  try {
    await flush()
    realListener?.({ type: 'appearance', appearance: appearance() })
    const [frontV, backV] = [...realContainer.querySelectorAll<HTMLVideoElement>('video')]
    expect(frontV).toBeDefined(); expect(backV).toBeDefined()
    backV!.dispatchEvent(new Event('loadeddata'))
    await flush()
    realListener?.({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
    realListener?.({ type: 'command', command: homeBehavior() })
    vi.advanceTimersByTime(8500)
    // Dwell starts local idle on frontV
    frontV!.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(frontV!.classList.contains('is-front')).toBe(true)
    const backLoadsBefore = loadCounts.get(backV!) ?? 0
    // Clicking pet calls playLocal(wave) -> must load backV ONCE (no cancel -> restoreIdle double load!) while keeping frontV visible
    realContainer.querySelector('[data-pet-body]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
    expect((loadCounts.get(backV!) ?? 0) - backLoadsBefore).toBe(1)
    expect(frontV!.classList.contains('is-front')).toBe(true)
    backV!.dispatchEvent(new Event('loadeddata'))
    await flush()
    expect(backV!.classList.contains('is-front')).toBe(true)
  } finally {
    realMounted.dispose()
    loadSpy.mockRestore(); pauseSpy.mockRestore(); playSpy.mockRestore()
    if (origPaused) Object.defineProperty(HTMLMediaElement.prototype, 'paused', origPaused)
  }
})

it('P1-3: prevents dockFeed hover-then-click self-cancel, eliminates focusable ping-pong & refocuses composer, resets PTT flag on cancel/lostpointercapture, and uses CSS translate for tail-shake', async () => {
  vi.useFakeTimers()
  const rich = appearance()
  rich.catalog = {
    ...rich.catalog,
    actions: [
      ...rich.catalog.actions,
      { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
      { name: '吃白饭', role: 'action', pool: 'baifan' },
    ],
  }
  const { container, api, dispatch } = await activated(rich)

  // 1. dockFeed: hover opens feedTray; clicking within 500ms keeps it open instead of immediately toggling it closed
  const feedBtn = container.querySelector<HTMLButtonElement>('[data-pet-dock-feed]')!
  const feedTray = container.querySelector<HTMLElement>('[data-pet-feed-tray]')!
  feedBtn.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  expect(feedTray.hidden).toBe(false)
  vi.advanceTimersByTime(120)
  feedBtn.click()
  expect(feedTray.hidden).toBe(false)
  // Second click toggles closed cleanly
  feedBtn.click()
  expect(feedTray.hidden).toBe(true)

  // 2. Opening chat or todo from an open menu must NEVER ping-pong panelOpen=undefined, and refocuses input after api.input resolves
  let resolveInput!: () => void
  const deferredInput = new Promise<void>((resolve) => { resolveInput = resolve })
  openMenu(container)
  api.input.mockClear()
  api.input.mockImplementationOnce(() => deferredInput).mockImplementation(async () => {})
  const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!
  chatBtn.click()
  const chatTransitions = api.input.mock.calls.map(([, s]) => s)
  expect(chatTransitions.some(s => !s.menuOpen && s.panelOpen !== true)).toBe(false)
  const input = container.querySelector<HTMLInputElement>('[data-pet-input]')!
  input.blur()
  expect(document.activeElement).not.toBe(input)
  resolveInput()
  await flush()
  expect(document.activeElement).toBe(input)

  openMenu(container)
  api.input.mockClear()
  clickMenu(container, '[data-pet-todo]')
  const todoTransitions = api.input.mock.calls.map(([, s]) => s)
  expect(todoTransitions.some(s => !s.menuOpen && s.panelOpen !== true)).toBe(false)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

  // 3. dom.call PTT: pointercancel / lostpointercapture after hold activation must reset suppressNextCallClick so keyboard clicks work
  const callBtn = container.querySelector<HTMLButtonElement>('[data-pet-call]')!
  for (const abortEvent of ['pointercancel', 'lostpointercapture'] as const) {
    api.report.mockClear()
    callBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 44 }))
    await vi.advanceTimersByTimeAsync(240)
    expect(api.report).toHaveBeenCalledWith({ type: 'ptt-voice', generation: 1, active: true })
    callBtn.dispatchEvent(new Event(abortEvent))
    api.report.mockClear()
    callBtn.click()
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ type: 'call-request', generation: 1 }))
    // End call via notice so state.callRequested resets cleanly for next iteration
    dispatch({ type: 'notice', generation: 1, text: '通话已结束', call: 'ended' })
  }

  // 4. pet.css tail-shake keyframe uses independent `translate` property instead of overriding `transform`
  const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  const tailShakeBlock = /@keyframes petAnchorTailShake\s*\{[\s\S]*?\}/u.exec(css)?.[0] ?? ''
  expect(tailShakeBlock).toContain('translate:')
  expect(tailShakeBlock).not.toContain('transform:')
})

it('P1-4: keeps peeking pet clickable on hover without ping-pong, preserves edgePeekWindowX on layout, syncs input on viewport, and clamps onRestore', async () => {
  vi.useFakeTimers()
  const { container, api, dispatch } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!
  const stage = container.querySelector<HTMLElement>('.pet-stage')!
  const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!

  dispatch({
    type: 'displays',
    displays: [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
    ],
  })
  dispatch({
    type: 'layout',
    generation: 1,
    layout: { bounds: { x: -100, y: 120, width: 320, height: 320 }, viewport: { x: -160, y: 0, width: 1920, height: 1080 } },
  })
  dispatch({
    type: 'command',
    command: { kind: 'companion-state', generation: 1, activity: '摸鱼中', moodLabel: '开心' },
  })
  dispatch({ type: 'notice', generation: 1, text: '' })
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: true, side: 'left' } })
  await vi.advanceTimersByTimeAsync(450)
  expect(stage.style.transform).toContain('rotateZ(45.00deg)')
  const peekMove = api.move.mock.calls.at(-1)?.[1]
  expect(peekMove).toBeDefined()

  // 1. Hovering a PEEKING pet reveals dock/statusPill without suppressing edgePeek or teleporting the window away
  body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  expect(dock.classList.contains('is-visible')).toBe(true)
  expect(stage.style.transform).toContain('rotateZ(45.00deg)')

  // 2. Stale !sizeChanged layout while PEEKING preserves edgePeekWindowX transform instead of snapping to normalScreen
  dispatch({
    type: 'layout',
    generation: 1,
    layout: { bounds: { x: -100, y: 120, width: 320, height: 320 }, viewport: { x: -160, y: 0, width: 1920, height: 1080 } },
  })
  expect(anchor.style.transform).toContain(`translate3d(${peekMove!.x - (-100)}px, 0px, 0)`)

  // 3. Viewport shift while PEEKING triggers api.input so main-process hit rect follows the new viewport
  api.input.mockClear()
  dispatchHud(dispatch, { type: 'viewport', generation: 1, viewport: { x: -200, y: 0, width: 1920, height: 1080 } })
  expect(api.input).toHaveBeenCalled()

  // 4. Unplugging monitor 2 while peeking on monitor 2 right edge clamps restoreX strictly inside remaining monitor 1
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: false } })
  body.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }))
  vi.advanceTimersByTime(2500)
  dispatch({
    type: 'layout',
    generation: 1,
    layout: { bounds: { x: 3620, y: 120, width: 320, height: 320 }, viewport: { x: 1920, y: 0, width: 1920, height: 1080 } },
  })
  dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: true, side: 'right' } })
  await vi.advanceTimersByTimeAsync(450)
  expect(stage.style.transform).toContain('rotateZ(-45.00deg)')
  api.move.mockClear()
  dispatch({
    type: 'displays',
    displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  })
  const restoredX = api.move.mock.calls.at(-1)?.[1].x
  expect(restoredX).toBeDefined()
  // Monitor 1 right edge with bodyHitRect (x=100, width=120) -> maxX = 1920 - 220 = 1700
  expect(restoredX!).toBeLessThanOrEqual(1700)
  expect(restoredX!).toBeGreaterThanOrEqual(-100)
})

it('closes open menus/panels, releases hit regions with empty rects on panic-hide(true), and restores live body hits on panic-hide(false)', async () => {
  const { container, dispatch, api } = await activated()
  openMenu(container)
  const menu = container.querySelector<HTMLDetailsElement>('details.pet-menu')!
  expect(menu.open).toBe(true)
  expect(api.input.mock.calls.at(-1)?.[1]).toMatchObject({ menuOpen: true })

  // 1. panic-hide(true) closes menu, sets data-panic-hidden, and sends explicit empty rects with no body/panelOpen/menuOpen.
  api.input.mockClear()
  dispatch({ type: 'command', command: { kind: 'panic-hide', generation: 1, hidden: true } })
  expect(container.dataset.panicHidden).toBe('true')
  expect(menu.open).toBe(false)
  expect(api.input).toHaveBeenLastCalledWith(1, { interactive: false, dragging: false, menuOpen: false, rects: [] })

  // Stray layout/displays syncs while panic-hidden must NOT fabricate a fallback body hit rect.
  api.input.mockClear()
  dispatch({
    type: 'displays',
    displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  })
  expect(api.input).toHaveBeenLastCalledWith(1, { interactive: false, dragging: false, menuOpen: false, rects: [] })
  expect(api.input.mock.calls.at(-1)?.[1].body).toBeUndefined()

  // 2. panic-hide(false) removes data-panic-hidden and immediately syncs a valid live body hit rect.
  api.input.mockClear()
  dispatch({ type: 'command', command: { kind: 'panic-hide', generation: 1, hidden: false } })
  expect(container.dataset.panicHidden).toBeUndefined()
  const restored = api.input.mock.calls.at(-1)?.[1]
  expect(restored?.body).toBeDefined()
  expect(restored?.body?.width).toBeGreaterThan(0)
  expect(restored?.body?.height).toBeGreaterThan(0)
})

it('P3-2a: skips ephemeral bubbles regardless of language across store and mounted pet protocol while preserving legacy placeholder filtering', async () => {
  const store = createPetBubbleHistoryStore(20, () => 10_000)
  expect(store.record({ text: 'Thinking…', ttl: 4500, ephemeral: true })).toBeUndefined()
  expect(store.record({ text: 'Listening…', ttl: 4500, source: 'system', ephemeral: true })).toBeUndefined()
  expect(store.record({ text: '正在想…', ttl: 4500 })).toBeUndefined()
  expect(store.record({ text: 'Ready to help!', ttl: 4500, source: 'reply' })?.text).toBe('Ready to help!')
  expect(store.count()).toBe(1)

  const { container, dispatch } = await activated()
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!

  // Ephemeral thinking, listening, and sending notices (in English) must not pollute history
  dispatch({ type: 'notice', generation: 1, text: 'Thinking…', actionHint: 'think' })
  dispatch({
    type: 'notice',
    generation: 1,
    text: 'Listening…',
    actionHint: 'listen',
    priority: 'interactive',
    actions: [{ id: 'voice-reply-send', label: 'Send', primary: true }],
  })
  // Menu whisper & balance requests also emit ephemeral placeholders
  openMenu(container)
  clickMenu(container, '[data-pet-balance]')
  // Real non-ephemeral reply and proactive notice ARE retained in history
  dispatch({ type: 'notice', generation: 1, noticeId: 'chat-reply-en-1', text: 'Here is your summary.' })
  dispatch({ type: 'notice', generation: 1, noticeId: 'proactive-en-1', text: 'Time to stretch!' })

  body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 120 }))
  container.querySelector<HTMLButtonElement>('[data-pet-history]')!.click()
  const panel = container.querySelector<HTMLElement>('[data-pet-history-panel]')!
  const texts = [...panel.querySelectorAll<HTMLElement>('.pet-history-text')].map(node => node.textContent)
  expect(texts).toEqual(['Time to stretch!', 'Here is your summary.'])
})

it('P3-2a: renders pet-bubble-history in both English and Chinese based on <html lang> and stubbed navigator.language', () => {
  const prevLang = document.documentElement.lang
  try {
    // 1. Explicit <html lang="en-US"> selects English
    document.documentElement.lang = 'en-US'
    expect(resolveDesktopPetLocale(document)).toBe('en')

    const nowMs = 1_700_000_000_000
    const entries = [
      { id: 'e1', text: 'Stand up for a break', timestamp: nowMs - 10_000, source: 'proactive' as const, ttl: 8000 },
      { id: 'e2', text: 'Build finished cleanly', timestamp: nowMs - 5 * 60_000, source: 'reply' as const, ttl: 8000 },
      { id: 'e3', text: 'Soft ocean breeze', timestamp: nowMs - 12 * 60_000, source: 'whisper' as const, ttl: 8000 },
      { id: 'e4', text: 'Design review at 3pm', timestamp: nowMs - 20 * 60_000, source: 'reminder' as const, ttl: 8000 },
      { id: 'e5', text: 'Connected', timestamp: nowMs - 30 * 60_000, source: 'system' as const, ttl: 8000 },
    ]
    let currentEntries = entries
    const panel = createPetBubbleHistoryPanel({
      document,
      getEntries: () => currentEntries,
      onSelect: () => {},
      onClear: () => { currentEntries = [] },
      onClose: () => {},
      now: () => nowMs,
    })
    document.body.append(panel.el)
    cleanups.push(() => { panel.dispose() })

    expect(panel.el.getAttribute('aria-label')).toBe('Recent messages')
    expect(panel.el.querySelector('.pet-history-title')?.textContent).toBe('Recent messages (5)')
    expect(panel.el.querySelector('[data-pet-history-clear]')?.textContent).toBe('Clear')
    expect(panel.el.querySelector('[data-pet-history-clear]')?.getAttribute('aria-label')).toBe('Clear recent messages')
    expect(panel.el.querySelector('[data-pet-history-close]')?.getAttribute('aria-label')).toBe('Close recent messages')
    expect([...panel.el.querySelectorAll('.pet-history-source')].map(n => n.textContent)).toEqual([
      'Reminder', 'Reply', 'Whisper', 'Schedule', 'Status',
    ])
    expect([...panel.el.querySelectorAll('.pet-history-time')].slice(0, 2).map(n => n.textContent)).toEqual([
      'Just now', '5 min ago',
    ])
    expect(panel.el.textContent ?? '').not.toMatch(/[\u4e00-\u9fff]/u)

    currentEntries = []
    panel.refresh()
    expect(panel.el.querySelector('.pet-history-empty')?.textContent).toBe('No recent pet messages yet')
    expect(panel.el.querySelector('.pet-history-title')?.textContent).toBe('Recent messages')

    // 2. Switching <html lang="zh-CN"> renders Chinese copy on refresh
    document.documentElement.lang = 'zh-CN'
    expect(resolveDesktopPetLocale(document)).toBe('zh')
    currentEntries = entries.slice(0, 2)
    panel.refresh()
    expect(panel.el.querySelector('.pet-history-title')?.textContent).toBe('最近消息 (2)')
    expect(panel.el.querySelector('[data-pet-history-clear]')?.textContent).toBe('清空')
    expect([...panel.el.querySelectorAll('.pet-history-source')].map(n => n.textContent)).toEqual([
      '主动提醒', '对话回复',
    ])
    expect([...panel.el.querySelectorAll('.pet-history-time')].map(n => n.textContent)).toEqual([
      '刚刚', '5 分钟前',
    ])
    currentEntries = []
    panel.refresh()
    expect(panel.el.querySelector('.pet-history-empty')?.textContent).toBe('最近还没有桌宠消息～')

    // 3. Empty <html lang=""> honors explicitly stubbed navigator.language
    document.documentElement.lang = ''
    const navSpy = vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('en-GB')
    try {
      expect(resolveDesktopPetLocale(document)).toBe('en')
    } finally {
      navSpy.mockRestore()
    }
  } finally {
    document.documentElement.lang = prevLang
  }
})

it('P3-2b: renders pet-todo panel cleanly in English with zero hardcoded Chinese copy and preserves Chinese in zh-CN', async () => {
  const prevLang = document.documentElement.lang
  try {
    document.documentElement.lang = 'en'
    let failUpdate = false
    let rows = [{ id: 't1', text: 'Buy milk', done: false, dueAt: Date.UTC(2030, 0, 2, 12, 30), updatedAt: 1 }]
    const panelEn = createPetTodoPanel({
      list: async () => rows,
      add: async () => {},
      update: async () => { if (failUpdate) throw 'raw-error' },
      remove: async () => {},
    })
    document.body.append(panelEn.el)
    cleanups.push(() => { panelEn.dispose() })

    expect(panelEn.el.querySelector('h3')?.textContent).toBe('Personal Todos')
    const textInput = panelEn.el.querySelector<HTMLInputElement>('[name="text"]')!
    const dueInput = panelEn.el.querySelector<HTMLInputElement>('[name="due"]')!
    const submitBtn = panelEn.el.querySelector<HTMLButtonElement>('[type="submit"]')!
    const cancelBtn = panelEn.el.querySelector<HTMLButtonElement>('[data-action="cancel"]')!
    const rebaseBtn = panelEn.el.querySelector<HTMLButtonElement>('[data-action="rebase"]')!
    expect(textInput.getAttribute('aria-label')).toBe('Todo text')
    expect(textInput.placeholder).toBe('Add a todo')
    expect(dueInput.getAttribute('aria-label')).toBe('Due time')
    expect(submitBtn.textContent).toBe('Add')
    expect(cancelBtn.textContent).toBe('Cancel edit')
    expect(rebaseBtn.textContent).toBe('Refresh version, keep draft')
    expect(panelEn.el.querySelector('.empty')?.textContent).toBe('Loading…')

    await panelEn.refresh()
    expect(panelEn.el.querySelector<HTMLInputElement>('[type="checkbox"]')?.getAttribute('aria-label')).toBe('Complete Buy milk')
    expect(panelEn.el.querySelector('.todo-content small')?.textContent).toContain('Due:')
    expect(panelEn.el.querySelector('[data-action="edit"]')?.textContent).toBe('Edit')
    expect(panelEn.el.querySelector('[data-action="delete"]')?.textContent).toBe('Delete')

    // Confirm-delete flow & edit/error flow stay 100% English
    panelEn.el.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click()
    expect(panelEn.el.querySelector('[data-action="confirm-delete"]')?.textContent).toBe('Confirm delete')
    expect(panelEn.el.querySelector('[data-action="cancel-delete"]')?.textContent).toBe('Cancel')
    panelEn.el.querySelector<HTMLButtonElement>('[data-action="cancel-delete"]')!.click()

    panelEn.el.querySelector<HTMLButtonElement>('[data-action="edit"]')!.click()
    expect(submitBtn.textContent).toBe('Save')
    failUpdate = true
    panelEn.el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(panelEn.el.querySelector('[role="alert"]')?.textContent).toBe('Operation failed, please retry')
    rebaseBtn.click()
    await flush()
    expect(panelEn.el.querySelector('[role="alert"]')?.textContent).toBe('Version refreshed. Review the list and your draft before saving.')
    cancelBtn.click()

    rows = []
    await panelEn.refresh()
    expect(panelEn.el.querySelector('.empty')?.textContent).toBe('No todos yet')
    expect(panelEn.el.textContent ?? '').not.toMatch(/[\u4e00-\u9fff]/u)

    // Chinese locale keeps Chinese labels
    document.documentElement.lang = 'zh-CN'
    const panelZh = createPetTodoPanel({
      list: async () => [{ id: 't2', text: '喝水', done: false, dueAt: null, updatedAt: 1 }],
      add: async () => {},
      update: async () => {},
      remove: async () => {},
    })
    document.body.append(panelZh.el)
    cleanups.push(() => { panelZh.dispose() })
    await panelZh.refresh()
    expect(panelZh.el.querySelector('h3')?.textContent).toBe('个人待办')
    expect(panelZh.el.querySelector<HTMLInputElement>('[name="text"]')?.getAttribute('aria-label')).toBe('待办内容')
    expect(panelZh.el.querySelector<HTMLInputElement>('[type="checkbox"]')?.getAttribute('aria-label')).toBe('完成 喝水')
  } finally {
    document.documentElement.lang = prevLang
  }
})

it('P1/P2: syncs live locale (zh -> en -> zh) to mounted pet-todo & pet-bubble-history panels and preserves keyboard focus across delete/cancel and locale re-renders', async () => {
  const prevLang = document.documentElement.lang
  try {
    document.documentElement.lang = 'zh-CN'
    const { container, api, dispatch } = await activated()

    // 1. Mount pet-todo panel in zh-CN, populate two rows via Host todo notice
    openMenu(container)
    clickMenu(container, '[data-pet-todo]')
    const todoReq = api.report.mock.calls.find(([event]) => event.type === 'todo-request')?.[0]
    expect(todoReq).toBeDefined()
    if (todoReq === undefined || todoReq.type !== 'todo-request') throw new Error('missing todo-request')
    dispatch({
      type: 'notice',
      generation: 1,
      identity: { petId: 'alpha', ownerEpoch: 'epoch-one' },
      text: '',
      todo: {
        requestId: todoReq.requestId,
        ok: true,
        items: [
          { id: 't1', text: 'Ship release', done: false, dueAt: Date.UTC(2030, 0, 2, 12, 30), updatedAt: 1 },
          { id: 't2', text: 'Review notes', done: false, dueAt: null, updatedAt: 2 },
        ],
      },
    })
    await flush()

    const todoEl = container.querySelector<HTMLElement>('.pet-todo-panel')!
    expect(todoEl.querySelector('h3')?.textContent).toBe('个人待办')
    expect(todoEl.querySelector<HTMLInputElement>('[name="text"]')?.placeholder).toBe('添加一件待办')
    expect(todoEl.querySelector<HTMLInputElement>('[name="text"]')?.getAttribute('aria-label')).toBe('待办内容')
    expect(todoEl.querySelector<HTMLInputElement>('[name="due"]')?.getAttribute('aria-label')).toBe('截止时间')
    expect(todoEl.querySelector('[type="submit"]')?.textContent).toBe('添加')
    expect(todoEl.querySelector('li[data-todo-id="t1"] [data-action="delete"]')?.textContent).toBe('删除')

    // 2. Focus preservation on delete -> confirm-delete -> live locale switch (zh -> en -> zh) -> cancel-delete -> delete
    const deleteBtn1 = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="delete"]')!
    deleteBtn1.focus()
    expect(document.activeElement).toBe(deleteBtn1)
    deleteBtn1.click()
    const confirmBtnZh = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="confirm-delete"]')!
    expect(confirmBtnZh.textContent).toBe('确认删除')
    expect(document.activeElement).toBe(confirmBtnZh)

    // Switch locale zh -> en while confirm-delete is focused: copy updates dynamically AND focus stays on confirm-delete!
    dispatchLocale(dispatch, { type: 'locale', locale: 'en' })
    expect(document.documentElement.lang).toBe('en')
    expect(todoEl.querySelector('h3')?.textContent).toBe('Personal Todos')
    expect(todoEl.querySelector<HTMLInputElement>('[name="text"]')?.placeholder).toBe('Add a todo')
    expect(todoEl.querySelector<HTMLInputElement>('[name="text"]')?.getAttribute('aria-label')).toBe('Todo text')
    expect(todoEl.querySelector<HTMLInputElement>('[name="due"]')?.getAttribute('aria-label')).toBe('Due time')
    expect(todoEl.querySelector('[type="submit"]')?.textContent).toBe('Add')
    expect(todoEl.querySelector('li[data-todo-id="t1"] .todo-content small')?.textContent).toContain('Due:')
    expect(todoEl.querySelector('li[data-todo-id="t2"] [data-action="edit"]')?.textContent).toBe('Edit')
    const confirmBtnEn = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="confirm-delete"]')!
    expect(confirmBtnEn.textContent).toBe('Confirm delete')
    expect(document.activeElement).toBe(confirmBtnEn)

    // Focus cancel-delete, switch en -> zh -> en, then click cancel-delete: focus restores to row t1's delete button!
    const cancelDeleteEn = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="cancel-delete"]')!
    cancelDeleteEn.focus()
    expect(document.activeElement).toBe(cancelDeleteEn)
    dispatchLocale(dispatch, { type: 'locale', locale: 'zh' })
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(todoEl.querySelector('h3')?.textContent).toBe('个人待办')
    const cancelDeleteZh = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="cancel-delete"]')!
    expect(cancelDeleteZh.textContent).toBe('取消')
    expect(document.activeElement).toBe(cancelDeleteZh)
    cancelDeleteZh.click()
    const restoredDeleteBtn = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t1"] [data-action="delete"]')!
    expect(document.activeElement).toBe(restoredDeleteBtn)

    // Focus row t2 edit button and switch zh -> en: focus stays on row t2's edit button!
    const editBtn2Zh = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t2"] [data-action="edit"]')!
    editBtn2Zh.focus()
    dispatchLocale(dispatch, { type: 'locale', locale: 'en' })
    const editBtn2En = todoEl.querySelector<HTMLButtonElement>('li[data-todo-id="t2"] [data-action="edit"]')!
    expect(editBtn2En.textContent).toBe('Edit')
    expect(document.activeElement).toBe(editBtn2En)

    // 3. Mounted pet-bubble-history panel also updates dynamically on live locale switch (en -> zh -> en)
    dispatch({ type: 'notice', generation: 1, noticeId: 'chat-reply-live-locale', text: 'Live sync check' })
    openMenu(container)
    clickMenu(container, '[data-pet-history]')
    const historyPanel = container.querySelector<HTMLElement>('[data-pet-history-panel]')!
    expect(historyPanel.querySelector('.pet-history-title')?.textContent).toBe('Recent messages (1)')
    expect(historyPanel.querySelector('[data-pet-history-clear]')?.textContent).toBe('Clear')
    expect(historyPanel.querySelector('.pet-history-source')?.textContent).toBe('Reply')

    dispatchLocale(dispatch, { type: 'locale', locale: 'zh' })
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(historyPanel.querySelector('.pet-history-title')?.textContent).toBe('最近消息 (1)')
    expect(historyPanel.querySelector('[data-pet-history-clear]')?.textContent).toBe('清空')
    expect(historyPanel.querySelector('.pet-history-source')?.textContent).toBe('对话回复')

    dispatchLocale(dispatch, { type: 'locale', locale: 'en' })
    expect(document.documentElement.lang).toBe('en')
    expect(historyPanel.querySelector('.pet-history-title')?.textContent).toBe('Recent messages (1)')
    expect(historyPanel.querySelector('[data-pet-history-clear]')?.textContent).toBe('Clear')

    // 4. Main-process helper syncPetWindowLocale only targets non-destroyed trusted dsh-app://pet/index.html frames
    const petSend = vi.fn()
    const appSend = vi.fn()
    const destroyedSend = vi.fn()
    expect(syncPetWindowLocale({ mainFrame: { url: PET_DOCUMENT_URL }, isDestroyed: () => false, send: petSend }, 'dsh:pet:message', 'en')).toBe(true)
    expect(petSend).toHaveBeenCalledExactlyOnceWith('dsh:pet:message', { type: 'locale', locale: 'en' })
    expect(syncPetWindowLocale({ mainFrame: { url: 'dsh-app://app/' }, isDestroyed: () => false, send: appSend }, 'dsh:pet:message', 'en')).toBe(false)
    expect(appSend).not.toHaveBeenCalled()
    expect(syncPetWindowLocale({ mainFrame: { url: PET_DOCUMENT_URL }, isDestroyed: () => true, send: destroyedSend }, 'dsh:pet:message', 'zh')).toBe(false)
    expect(destroyedSend).not.toHaveBeenCalled()
  } finally {
    document.documentElement.lang = prevLang
  }
})

it('OPT-R6: syncs data-menu-open/data-panel-open on #pet-root, keeps pet.css selectors keyed, and defines --avenlo-card-shadow in design-platform.css', async () => {
  const petCss = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
  expect(petCss).not.toMatch(/^\*\s*\{/mu)
  expect(petCss).not.toContain(':has(')
  expect(petCss).toContain('#pet-root[data-menu-open="true"] .pet-dock')
  expect(petCss).toContain('#pet-root[data-panel-open="true"] .pet-dock')

  const themeCss = readFileSync(new FileURL('../../../packages/client/ui-theme/src/styles/design-platform.css', import.meta.url), 'utf8')
  expect(themeCss).toContain('--avenlo-card-shadow: 0 2px 8px rgba(20, 30, 45, 0.045);')
  expect(themeCss).toContain('--avenlo-card-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);')

  const { container, dispatch } = await activated()
  expect(container.dataset.menuOpen).toBeUndefined()
  expect(container.dataset.panelOpen).toBeUndefined()

  openMenu(container)
  expect(container.dataset.menuOpen).toBe('true')
  expect(container.dataset.panelOpen).toBeUndefined()

  clickMenu(container, '[data-pet-chat-item]')
  expect(container.dataset.menuOpen).toBeUndefined()
  expect(container.dataset.panelOpen).toBe('true')

  container.querySelector<HTMLButtonElement>('[data-pet-chat]')!.click()
  expect(container.dataset.panelOpen).toBeUndefined()

  container.querySelector<HTMLButtonElement>('[data-pet-call]')!.click()
  expect(container.dataset.panelOpen).toBe('true')

  dispatch({ type: 'notice', generation: 1, text: '通话已结束', call: 'ended' })
  expect(container.dataset.panelOpen).toBeUndefined()
})

it('PetFix-4: aligns viewport-panning moves without double-shift flash, bounds dragStep with bodyBox, filters mixed-DPI spikes, and guards ambient move planning & double-buffer commit', async () => {
  vi.useFakeTimers()
  const originalDpr = window.devicePixelRatio
  try {
    let now = 8000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const base = appearance()
    const moveAppearance: PetDesktopAppearance = {
      ...base,
      assets: [...base.assets, { ...base.assets[1]!, name: 'drag' }, { ...base.assets[1]!, name: 'walk' }],
      catalog: {
        ...base.catalog,
        actions: [
          ...base.catalog.actions,
          { name: 'drag', role: 'action', pool: 'drag' },
          { name: 'walk', role: 'action', pool: 'move', movement: { minDist: 120, maxDist: 120, margin: 20, leadSec: 0, tailSec: 0 } },
        ],
      },
    }
    const { container, api, dispatch, players } = await activated(moveAppearance)
    const sendHud = (message: PetDesktopMessage | DesktopPetHudMessage): void => {
      Reflect.apply(dispatch, undefined, [message])
    }

    // 1. P0-1: pending viewport shift holds old-viewport translate3d until viewport arrives, then aligns synchronously
    dispatch({
      type: 'displays',
      displays: [
        { bounds: { x: 0, y: 0, width: 1536, height: 824 }, workArea: { x: 0, y: 0, width: 1536, height: 824 } },
        { bounds: { x: 1536, y: 0, width: 1536, height: 824 }, workArea: { x: 1536, y: 0, width: 1536, height: 824 } },
      ],
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 1200, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1536, height: 824 } },
    })
    const anchor = container.querySelector<HTMLElement>('[data-pet-anchor]')!
    const body = container.querySelector('[data-pet-body]')!
    let resolvePan!: () => void
    api.move.mockReset()
    api.move.mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePan = resolve }))
      .mockImplementation(async () => {})

    body.dispatchEvent(pointer('pointerdown', 1320, 320, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 1620, 320, 1))
    vi.advanceTimersToNextFrame()
    expect(api.move).toHaveBeenCalledTimes(1)
    // While viewport pan is pending, transform does NOT paint an unconfirmed +300px off-viewport shift
    expect(anchor.style.transform).toBe('')
    sendHud({ type: 'viewport', generation: 1, viewport: { x: 1536, y: 0, width: 1536, height: 824 } })
    expect(anchor.style.transform).toMatch(/^translate3d\(-?\d+px, 0px, 0\)$/)
    resolvePan()
    await flush()
    window.dispatchEvent(pointer('pointercancel', 1620, 320, 0))
    await flush()

    // 2. P0-2: lockScreen=true matches landed bodyBox (no 101px jump), and lockScreen=false clamps to workArea union
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 100, y: 463, width: 462, height: 462 }, viewport: { x: 0, y: -120, width: 1536, height: 1100 } },
    })
    dispatch({
      type: 'command',
      command: { ...homeBehavior(), switches: { ...homeBehavior().switches, lockScreen: true } },
    })
    api.move.mockClear()
    body.dispatchEvent(pointer('pointerdown', 200, 600, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 220, 600, 1))
    vi.advanceTimersToNextFrame()
    await flush()
    // 462x462 with 16:9 body (height 259.875, offsetY 101.0625) in workArea height 824 => maxWinY = 824 - 259.875 - 101.0625 = 463
    const firstLockedMove = api.move.mock.calls[0]?.[1]
    expect(firstLockedMove).toBeDefined()
    expect(firstLockedMove!.y).toBe(463)
    window.dispatchEvent(pointer('pointercancel', 220, 600, 0))
    await flush()

    // lockScreen=false still clamps off-screen drag targets to the multi-screen workArea union
    dispatch({
      type: 'command',
      command: { ...homeBehavior(), switches: { ...homeBehavior().switches, lockScreen: false } },
    })
    api.move.mockClear()
    body.dispatchEvent(pointer('pointerdown', 200, 600, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', -900, 600, 1))
    for (let i = 0; i < 6; i++) {
      now += 16
      vi.advanceTimersToNextFrame()
      await flush()
    }
    expect(api.move.mock.calls.length).toBeGreaterThan(0)
    expect(api.move.mock.calls.every(([, bounds]) => bounds.x >= 0)).toBe(true)
    window.dispatchEvent(pointer('pointercancel', -900, 600, 0))
    await flush()

    // 3. P0-3: mixed-DPI screenX jump spike is filtered and does NOT fling pet into flight on release
    dispatch({
      type: 'command',
      command: { ...homeBehavior(), switches: { ...homeBehavior().switches, lockScreen: false } },
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 1200, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1536, height: 824 } },
    })
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 })
    body.dispatchEvent(pointer('pointerdown', 1320, 320, 1))
    now += 16
    window.dispatchEvent(pointer('pointermove', 1340, 320, 1))
    now += 16
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 })
    // Simulate Chromium DPI switch teleport (+800px in 16ms)
    window.dispatchEvent(pointer('pointermove', 2140, 320, 1))
    window.dispatchEvent(pointer('pointerup', 2140, 320, 0))
    expect(container.dataset.petMotion).toBe('idle')
    const postDragIdle = [...players[0]!.play.mock.calls].reverse().map(([cmd]) => cmd).find(cmd => cmd.name === 'idle')
    if (postDragIdle !== undefined) {
      players[0]!.options.onReceipt({ ...postDragIdle, status: 'playing' })
    }

    // 4. P0-4: narrow screen cancels ambient walk before playLocal; double-buffer waits for new video playing before moving
    dispatch({
      type: 'displays',
      displays: [{ bounds: { x: 0, y: 0, width: 260, height: 824 }, workArea: { x: 0, y: 0, width: 260, height: 824 } }],
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 10, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 260, height: 824 } },
    })
    dispatch({
      type: 'command',
      command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 100, action: 0 } },
    })
    players[0]!.play.mockClear()
    vi.advanceTimersByTime(8500)
    expect(players[0]!.play.mock.calls.some(([cmd]) => cmd.name === 'walk')).toBe(false)
    expect(container.dataset.petMotion).toBe('idle')
    const dwellIdleCmd = players[0]!.play.mock.calls.map(([cmd]) => cmd).find(cmd => cmd.name === 'idle')
    if (dwellIdleCmd !== undefined) {
      players[0]!.options.onReceipt({ ...dwellIdleCmd, status: 'playing' })
    }

    // Double-buffer commit guard: old front video at currentTime=3.8s must NOT advance move before playing receipt commits
    dispatch({
      type: 'displays',
      displays: [{ bounds: { x: 0, y: 0, width: 1536, height: 824 }, workArea: { x: 0, y: 0, width: 1536, height: 824 } }],
    })
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 600, y: 200, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1536, height: 824 } },
    })
    const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video'))
    const oldFront = videos[0]!
    const newBack = videos[1]!
    oldFront.classList.add('is-front')
    oldFront.setAttribute('src', 'blob:old-idle')
    Object.defineProperty(oldFront, 'duration', { configurable: true, value: 4 })
    Object.defineProperty(oldFront, 'currentTime', { configurable: true, value: 3.8 })
    Object.defineProperty(oldFront, 'paused', { configurable: true, value: false })
    api.move.mockClear()
    players[0]!.play.mockClear()
    dispatch({
      type: 'command',
      command: { ...homeBehavior(), frequency: { idle: 0, turn: 0, move: 100, action: 0 } },
    })
    vi.advanceTimersByTime(8500)
    const walkCmd = players[0]!.play.mock.calls.map(([cmd]) => cmd).find(cmd => cmd.name === 'walk')
    expect(walkCmd).toBeDefined()
    expect(container.dataset.petMotion).toBe('move')
    now += 32
    vi.advanceTimersToNextFrame()
    // Must NOT have jumped using oldFront's currentTime=3.8s!
    expect(api.move).not.toHaveBeenCalled()

    // Swap in new back video and emit playing receipt => displacement starts cleanly from 0
    oldFront.classList.remove('is-front')
    newBack.classList.add('is-front')
    newBack.setAttribute('src', 'blob:new-walk')
    Object.defineProperty(newBack, 'duration', { configurable: true, value: 2 })
    Object.defineProperty(newBack, 'currentTime', { configurable: true, value: 0.5 })
    Object.defineProperty(newBack, 'paused', { configurable: true, value: false })
    players[0]!.options.onReceipt({ ...walkCmd!, status: 'playing' })
    now += 32
    vi.advanceTimersToNextFrame()
    expect(api.move).toHaveBeenCalled()
    expect(container.dataset.petMotion).toBe('move')
  } finally {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: originalDpr })
    vi.useRealTimers()
  }
})

it('closes the todo panel via header × button, flips workRail opposite off-head bubbles, keeps feedTray below dock when room permits, and clamps dropOverlay within workArea', async () => {
  const { container, dispatch } = await activated()

  // 1. Todo panel header × button triggers Escape cleanup path and remains enabled while mutating
  let resolveList!: (items: readonly { id: string; text: string; done: boolean; dueAt: null; updatedAt: number }[]) => void
  const standaloneOnClose = vi.fn()
  const standalone = createPetTodoPanel({
    list: () => new Promise((resolve) => { resolveList = resolve }),
    add: async () => {},
    update: async () => {},
    remove: async () => {},
    onClose: standaloneOnClose,
  })
  const pendingRefresh = standalone.refresh()
  const standaloneClose = standalone.el.querySelector<HTMLButtonElement>('[data-pet-todo-close]')!
  expect(standaloneClose.getAttribute('aria-label')).toBe('关闭待办')
  expect(standaloneClose.disabled).toBe(false)
  standaloneClose.click()
  expect(standaloneOnClose).toHaveBeenCalledOnce()
  resolveList([])
  await pendingRefresh
  standalone.dispose()

  openMenu(container)
  clickMenu(container, '[data-pet-todo]')
  const todoPanel = container.querySelector<HTMLElement>('.pet-todo-panel')!
  const todoClose = todoPanel.querySelector<HTMLButtonElement>('[data-pet-todo-close]')!
  expect(todoClose.getAttribute('aria-label')).toBe('关闭待办')
  expect(todoClose.disabled).toBe(false)
  todoClose.click()
  expect(container.querySelector('.pet-todo-panel')).toBeNull()

  // 2. feedTray positions below dock when vertical room permits and blocks bubbles when visible
  const dock = container.querySelector<HTMLElement>('[data-pet-dock]')!
  const feedTray = container.querySelector<HTMLElement>('[data-pet-feed-tray]')!
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const dropOverlay = container.querySelector<HTMLElement>('[data-pet-drop-overlay]')!
  const dropModes = container.querySelector<HTMLElement>('.pet-drop-modes')!
  const dropBadge = container.querySelector<HTMLElement>('.pet-drop-badge')!
  const rail = container.querySelector<HTMLElement>('[data-pet-work-rail]')!
  const body = container.querySelector<HTMLElement>('[data-pet-body]')!

  vi.spyOn(dock, 'getBoundingClientRect').mockImplementation(() => new DOMRect(400, 100 + parseFloat(dock.style.top), 200, 38))
  vi.spyOn(feedTray, 'getBoundingClientRect').mockImplementation(() => new DOMRect(400, 100 + parseFloat(feedTray.style.top), 180, 34))
  Object.defineProperty(dropBadge, 'offsetWidth', { configurable: true, value: 160 })
  Object.defineProperty(dropBadge, 'offsetHeight', { configurable: true, value: 30 })
  Object.defineProperty(dropModes, 'offsetWidth', { configurable: true, value: 260 })
  Object.defineProperty(dropModes, 'offsetHeight', { configurable: true, value: 36 })
  Object.defineProperty(bubble, 'offsetWidth', { configurable: true, value: 230 })
  Object.defineProperty(bubble, 'offsetHeight', { configurable: true, value: 180 })
  Object.defineProperty(rail, 'offsetWidth', { configurable: true, value: 176 })
  Object.defineProperty(rail, 'offsetHeight', { configurable: true, value: 64 })

  dispatch({ type: 'displays', displays: [{ bounds: { x: 0, y: 0, width: 1200, height: 900 }, workArea: { x: 0, y: 0, width: 1200, height: 860 } }] })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 400, y: 100, width: 462, height: 462 }, viewport: { x: 0, y: 0, width: 1200, height: 860 } } })
  expect(parseFloat(feedTray.style.top)).toBeCloseTo(parseFloat(dock.style.top) + 38 + 4)

  // Verify visible feedTray acts as a bubble-blocking control when positioned above dock on floor
  feedTray.hidden = false
  vi.spyOn(feedTray, 'getBoundingClientRect').mockImplementation(() => new DOMRect(400, 770, 180, 34))
  dispatch({ type: 'notice', generation: 1, text: '投喂条避让测试' })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 400, y: 620, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 1200, height: 860 } } })
  expect(parseFloat(bubble.style.maxHeight)).toBeLessThanOrEqual(770 - 8 - 4 + 0.01)
  feedTray.hidden = true
  vi.spyOn(feedTray, 'getBoundingClientRect').mockImplementation(() => new DOMRect(400, 100 + parseFloat(feedTray.style.top), 180, 34))

  // 3. When bubble is is-off-head on the RIGHT side, workRail flips to the LEFT side (no overlap)
  dispatch({
    type: 'command',
    command: {
      kind: 'work',
      generation: 1,
      state: 'working',
      task: '并行任务',
      sessions: [
        { sessionId: 's1', title: '任务一', state: 'working', task: '运行中', updatedAt: 100 },
        { sessionId: 's2', title: '任务二', state: 'waiting', task: '待确认', updatedAt: 90 },
      ],
    },
  })
  dispatch({ type: 'notice', generation: 1, text: '靠右显示的大气泡' })
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 300, y: 0, width: 462, height: 462 }, viewport: { x: 0, y: 0, width: 1200, height: 860 } } })
  expect(bubble.classList.contains('is-off-head')).toBe(true)
  expect(parseFloat(bubble.style.left)).toBeGreaterThanOrEqual(parseFloat(body.style.left) + parseFloat(body.style.width))
  expect(parseFloat(rail.style.left) + 176).toBeLessThanOrEqual(parseFloat(body.style.left))

  // 4. Drop overlay clamps inside [minX, maxX] and [minY, workBottom] when near bottom/left edge on small pet size
  const dragEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(dragEnter, 'dataTransfer', {
    value: { types: ['Files'], files: [], items: [{ kind: 'file', type: 'text/plain' }] },
  })
  container.dispatchEvent(dragEnter)
  dispatch({ type: 'layout', generation: 1, layout: { bounds: { x: 0, y: 700, width: 160, height: 160 }, viewport: { x: 0, y: 0, width: 1200, height: 860 } } })
  expect(dropOverlay.hidden).toBe(false)
  const overlayLeftVp = parseFloat(dropOverlay.style.left)
  const overlayWidth = parseFloat(dropOverlay.style.width)
  const overlayTopVp = 700 + parseFloat(dropOverlay.style.top)
  const overlayHeight = parseFloat(dropOverlay.style.height)
  expect(overlayLeftVp).toBeGreaterThanOrEqual(4)
  expect(overlayLeftVp + overlayWidth).toBeLessThanOrEqual(1196)
  expect(overlayTopVp).toBeGreaterThanOrEqual(4)
  expect(overlayTopVp + overlayHeight).toBeLessThanOrEqual(856)
})

it('handles directory drops cleanly per mode, guides UNC network paths, trims >200-char inline image names, and skips NUL binary text blobs', async () => {
  const container = document.createElement('main')
  document.body.append(container)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage) => void) | undefined
  const reportMock = vi.fn<PetRendererApi['report']>(async () => {})
  const api: PetRendererApi = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } })),
    report: reportMock,
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((callback: Parameters<PetRendererApi['subscribe']>[0]) => { listener = callback; return () => { listener = undefined } }),
    getPathForFile: (file: File) => {
      if (file.name === 'my-project') return 'C:\\Users\\demo\\Desktop\\my-project'
      if (file.name === 'remote.docx') return '\\\\server\\share\\remote.docx'
      return ''
    },
  }
  const players: { resolve: () => void }[] = []
  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: () => {
      let resolve!: () => void
      const preparing = new Promise<void>((success) => { resolve = success })
      players.push({ resolve })
      return {
        setAppearance: vi.fn<(input: PetPlayerAppearance) => Promise<void>>(() => preparing),
        play: vi.fn<PetPlayer['play']>(() => ({ accepted: true })),
        cancel: vi.fn<(commandId: string) => void>(),
        dispose: vi.fn<() => void>(),
      }
    },
  })
  cleanups.push(() => { mounted.dispose() })
  await flush()
  listener?.({ type: 'appearance', appearance: appearance() })
  players[0]!.resolve()
  await flush()
  listener?.({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
  const kbPill = container.querySelector<HTMLElement>('[data-pet-drop-mode="kb"]')!
  const askPill = container.querySelector<HTMLElement>('[data-pet-drop-mode="ask"]')!

  // 1. Directory dropped onto kb pill shows clear Chinese guidance and never fires invalid IPC
  const dirFile = new File([], 'my-project', { type: '' })
  const dirDt = {
    types: ['Files'],
    files: [dirFile],
    items: [{ kind: 'file', type: '', webkitGetAsEntry: () => ({ isDirectory: true }) }],
    dropEffect: 'none',
  }
  const kbEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(kbEnter, 'dataTransfer', { value: dirDt })
  container.dispatchEvent(kbEnter)
  const kbDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(kbDrop, 'dataTransfer', { value: dirDt })
  kbPill.dispatchEvent(kbDrop)
  await flush()
  expect(reportMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'drop-files' }))
  expect(bubble.textContent).toContain('存入知识库仅支持具体文件')

  // 2. Directory dropped onto ask pill forwards mode='ask' with the folder path
  const askEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(askEnter, 'dataTransfer', { value: dirDt })
  container.dispatchEvent(askEnter)
  const askDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(askDrop, 'dataTransfer', { value: dirDt })
  askPill.dispatchEvent(askDrop)
  await vi.waitFor(() => {
    expect(reportMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'drop-files',
      mode: 'ask',
      paths: ['C:\\Users\\demo\\Desktop\\my-project'],
    }))
  })

  // 3. UNC network share path shows actionable local-disk hint instead of generic IPC rejection
  reportMock.mockClear()
  const uncFile = new File(['doc'], 'remote.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  const uncDt = { types: ['Files'], files: [uncFile], items: [{ kind: 'file', type: uncFile.type }], dropEffect: 'none' }
  const uncEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(uncEnter, 'dataTransfer', { value: uncDt })
  container.dispatchEvent(uncEnter)
  const uncDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(uncDrop, 'dataTransfer', { value: uncDt })
  askPill.dispatchEvent(uncDrop)
  await flush()
  expect(reportMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'drop-files' }))
  expect(bubble.textContent).toContain('网络共享或虚拟路径')

  // 4. Pathless image with >200-char filename ending in space at char 200 trims cleanly, and NUL binary blob is skipped
  const longImgName = `${'a'.repeat(199)} extra.png`
  const pngFile = new File([new Uint8Array([137, 80, 78, 71])], longImgName, { type: 'image/png' })
  const binDocx = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x06])], 'raw.docx', { type: '' })
  const mixDt = {
    types: ['Files'],
    files: [pngFile, binDocx],
    items: [{ kind: 'file', type: 'image/png' }, { kind: 'file', type: '' }],
    dropEffect: 'none',
  }
  const mixEnter = new Event('dragenter', { bubbles: true, cancelable: true })
  Object.defineProperty(mixEnter, 'dataTransfer', { value: mixDt })
  container.dispatchEvent(mixEnter)
  const mixDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(mixDrop, 'dataTransfer', { value: mixDt })
  askPill.dispatchEvent(mixDrop)
  await vi.waitFor(() => {
    const call = reportMock.mock.calls.findLast(([ev]) => ev.type === 'drop-files')?.[0] as
      | Extract<import('@deepseek-ai/dsh-avenlo-pet/desktop').PetDesktopEvent, { type: 'drop-files' }>
      | undefined
    expect(call?.inlineImages?.[0]?.name).toBe('a'.repeat(199))
    expect(call?.inlineText).toBeUndefined()
  })
})
