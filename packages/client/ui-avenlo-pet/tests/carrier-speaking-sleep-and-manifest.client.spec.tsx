// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { PetPage, synthesizeStage2Manifest, type PetPageProps } from '../src/client/PetPage.tsx'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { NS, zh } from '../src/client/locales.ts'
import { createBrowserPetCarrier, type BrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import { petFixture } from './fixture.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

describe('ui-avenlo-pet carrier speaking states, soft-sleep, and Stage-2 manifest', () => {
  let activeCarrier: BrowserPetCarrier | undefined

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (!this.getAttribute('src')) return
      Object.defineProperties(this, { videoWidth: { value: 320 }, videoHeight: { value: 180 } })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })
  })

  afterEach(() => {
    cleanup()
    activeCarrier?.dispose()
    activeCarrier = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
    document.getElementById('avenlo-web-pet-styles')?.remove()
  })

  it('keeps speaking and callSpeaking states independent and toggles panic mask without config writes', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avenlo-pet-wave1a')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier).toBeDefined()
    if (!carrier) return

    const events: PetDesktopEvent[] = []
    const unsub = carrier.subscribe((event) => { events.push(event) })
    const claimed = await carrier.claimOwner!({ expectedOwner: null })

    await carrier.open({
      petId: 'avenlo-pet',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
      bounds: { x: 800, y: 500, width: 220, height: 220 },
    })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'req-1',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      ownerToken: claimed.ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('webm') },
      ],
      catalog: {
        actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'req-1',
      appearanceRevision: 1,
      ownerToken: claimed.ownerToken,
    })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')
    const video = root?.querySelector<HTMLVideoElement>('video')
    expect(root).not.toBeNull()
    expect(video).not.toBeNull()

    // Start both command speaking (0.8) and call speaking (0.45+)
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      kind: 'speaking',
      speaking: true,
      level: 0.8,
    })
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      call: 'speaking',
      text: '通话发言中',
    })
    expect(video?.dataset.speaking).toBe('true')
    expect(video?.style.getPropertyValue('--pet-output-level')).toBe('0.8')

    // Stopping command speaking leaves call speaking visual active
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      kind: 'speaking',
      speaking: false,
      level: 0,
    })
    expect(video?.dataset.speaking).toBe('true')
    expect(video?.style.getPropertyValue('--pet-output-level')).toBe('0.45')

    // Ending call clears speaking visual cleanly
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      call: 'ended',
      text: '已挂断',
    })
    expect(video?.dataset.speaking).toBeUndefined()
    expect(video?.style.getPropertyValue('--pet-output-level')).toBe('')

    // Panic hide applies transient dataset mask without emitting hide/visibility-state persistence events
    const eventCountBeforePanic = events.length
    window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
    expect(root?.dataset.panicHidden).toBe('true')
    expect(root?.dataset.hidden).toBe('false')
    expect(events.length).toBe(eventCountBeforePanic)

    window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: false } }))
    expect(root?.dataset.panicHidden).toBeUndefined()
    expect(root?.dataset.hidden).toBe('false')

    // P1-6: command({ kind: 'panic-hide' }) must update carrier-level panicHidden so new slots and chat-affect never get stuck.
    window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
    expect(root?.dataset.panicHidden).toBe('true')
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      kind: 'panic-hide',
      hidden: false,
    })
    expect(root?.dataset.panicHidden).toBeUndefined()
    await carrier.open({
      petId: 'pet-second',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
      bounds: { x: 400, y: 400, width: 220, height: 220 },
    })
    const secondRoot = document.querySelector<HTMLElement>('[data-avenlo-web-pet="pet-second"]')
    expect(secondRoot?.dataset.panicHidden).toBeUndefined()

    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken: claimed.ownerToken,
      kind: 'panic-hide',
      hidden: true,
    })
    await carrier.open({
      petId: 'pet-third',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
      bounds: { x: 200, y: 200, width: 220, height: 220 },
    })
    const thirdRoot = document.querySelector<HTMLElement>('[data-avenlo-web-pet="pet-third"]')
    expect(thirdRoot?.dataset.panicHidden).toBe('true')
    expect(secondRoot?.dataset.panicHidden).toBe('true')
    unsub()
  })

  it('tracks idle eligibility, triggers soft-sleep without recordSleep, and fires wake override callback', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'))

    const view = petFixture()
    view.enabled = true
    view.appearance = { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
    view.work = { state: 'idle', task: null }

    let listener: ((event: PetDesktopEvent) => void) | undefined
    const commands: unknown[] = []
    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
        listener?.({ type: 'ready', generation })
        listener?.({ type: 'sleep-state', generation, sleeping: false })
        listener?.({ type: 'visibility-state', generation, visible: true })
        return { generation }
      }),
      hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async ({ generation, requestId }) => {
        listener?.({ type: 'prepared', generation, requestId, appearanceRevision: 1, ok: true })
      }),
      command: vi.fn<PetDesktopApi['command']>(async (cmd) => { commands.push(cmd) }),
      activate: vi.fn<PetDesktopApi['activate']>(async ({ generation, requestId }) => {
        listener?.({ type: 'activated', generation, requestId, appearanceRevision: 1 })
      }),
      discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
      notice: vi.fn<PetDesktopApi['notice']>(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => { listener = handler; return () => {} }),
    }
    const recordSleep = vi.fn(async () => true)
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        yield view
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      },
      asset: vi.fn<PetBridgeRemote['asset']>(async () => ({
        name: 'idle', mime: 'video/webm' as const, digest: 'a'.repeat(64), dataBase64: btoa('webm'),
      })),
      catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
        id: 'fish',
        version: '1',
        revision: 1,
        actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      })),
      configure: vi.fn(async () => view),
      importAppearance: vi.fn(async () => view),
      play: vi.fn(),
      stop: vi.fn(async () => null),
      confirmAppearance: vi.fn(async () => view),
      rendererReady: vi.fn(async () => ({ ...view, renderer: { generation: view.renderer.generation, ready: true } })),
      rendererDetached: vi.fn(async () => null),
      report: vi.fn(async () => 'ok' as const),
      recordSleep,
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    }
    const onSoftSleepWake = vi.fn()
    const handle = startPetDesktopBridge({
      desktop,
      remote,
      isSilent: () => false,
      onSoftSleepWake,
      failureText: 'fail',
      actionFailedText: 'action-fail',
      sessionFailedText: 'session-fail',
      startChat: vi.fn(async () => 's1' as never),
      newSession: vi.fn(async () => 's1' as never),
      queryBalance: vi.fn(async () => null),
      onError: vi.fn(),
    })

    await flushMicrotasks()
    listener?.({ type: 'visibility-state', generation: view.renderer.generation, visible: true })
    await flushMicrotasks()
    expect(handle.isIdleEligible?.(Date.now())).toBe(false)

    // Advance past 10 minutes idle threshold
    vi.advanceTimersByTime(10 * 60_000 + 1000)
    expect(handle.isIdleEligible?.(Date.now())).toBe(true)

    handle.setSoftSleep?.(true)
    expect(commands).toContainEqual(expect.objectContaining({ kind: 'soft-sleep', sleeping: true }))
    expect(recordSleep).not.toHaveBeenCalled()

    // User click wakes pet from soft-sleep without interactionId, so recordSleep stays uncalled
    listener?.({ type: 'sleep-state', generation: view.renderer.generation, sleeping: false })
    await flushMicrotasks()
    expect(onSoftSleepWake).toHaveBeenCalledTimes(1)
    expect(recordSleep).not.toHaveBeenCalled()

    const disposePromise = handle.dispose()
    await flushMicrotasks()
    await disposePromise
  })

  it('synthesizes Stage-2 manifest without overwriting dsh-pet-original and renders follow-companion & unsaved bar', async () => {
    const synthesized = synthesizeStage2Manifest([
      { name: 'talk_line.webm', webkitRelativePath: 'stage2-pack/talk_line.webm' },
      { name: 'nap_loop.mov', webkitRelativePath: 'stage2-pack/nap_loop.mov' },
      { name: 'wave.webm', webkitRelativePath: 'stage2-pack/wave.webm' },
    ])
    expect(synthesized.videoFiles).toBe(3)
    const parsed = JSON.parse(synthesized.manifestJson) as {
      id: string
      version: string
      actions: Array<{ name: string; file: string; role: string; pool: string }>
    }
    expect(parsed.id).toBe('custom-stage-2')
    expect(parsed.id).not.toBe('dsh-pet-original')
    expect(parsed.actions).toHaveLength(3)
    // First clip gets promoted to idle when no idle clip exists, while preserving speaking & sleep roles/pools
    expect(parsed.actions.filter(a => a.role === 'idle')).toHaveLength(1)
    expect(parsed.actions[0]).toMatchObject({ file: 'talk_line.webm', role: 'idle', pool: 'idle' })
    expect(parsed.actions[1]).toMatchObject({ file: 'nap_loop.mov', role: 'action', pool: 'sleep' })

    // Multiple idle files keep exactly one idle role
    const multiIdle = synthesizeStage2Manifest([
      { name: 'idle_main.webm', webkitRelativePath: 'pack/idle_main.webm' },
      { name: 'idle_alt.webm', webkitRelativePath: 'pack/idle_alt.webm' },
      { name: 'speak.webm', webkitRelativePath: 'pack/speak.webm' },
    ])
    const multiParsed = JSON.parse(multiIdle.manifestJson) as {
      actions: Array<{ name: string; file: string; role: string; pool: string }>
    }
    expect(multiParsed.actions.filter(a => a.role === 'idle')).toHaveLength(1)
    expect(multiParsed.actions[0]).toMatchObject({ file: 'idle_main.webm', role: 'idle', pool: 'idle' })
    expect(multiParsed.actions[1]).toMatchObject({ file: 'idle_alt.webm', role: 'action', pool: 'category' })
    expect(multiParsed.actions[2]).toMatchObject({ file: 'speak.webm', role: 'speaking', pool: 'event' })

    // PetPage unsaved-changes bar and companionName follow sync
    const view = petFixture()
    const companionName = createSnapshotStore<string | undefined>('星野')
    const configure = vi.fn<PetPageProps['configure']>(async update => ({
      ...view,
      revision: view.revision + 1,
      profile: { ...view.profile, ...update.profile },
    }))
    const props: PetPageProps = {
      desktopAvailable: false,
      companionName,
      previewAsset: vi.fn(),
      importBuiltinPetAppearance: vi.fn(async () => view),
      usePanelInfo: () => { throw new Error('unused') },
      useRemoteAccess: () => { throw new Error('unused') },
      useSessions: () => { throw new Error('unused') },
      useSessionStatus: () => { throw new Error('unused') },
      useSessionRetainInfo: () => { throw new Error('unused') },
      useSessionAccess: () => { throw new Error('unused') },
      useWorkspaces: () => { throw new Error('unused') },
      useWorkspaceAccess: () => { throw new Error('unused') },
      useResource: () => { throw new Error('unused') },
      close: vi.fn(),
      usePetView: select => select(view),
      useDesktopError: select => select(false),
      useStartupGreetingStatus: select => select({}),
      previewStartupGreeting: vi.fn(async () => {}),
      usePetCollection: select => select(undefined),
      useCollectionStatus: select => select('legacy'),
      useSelectedPet: select => select(undefined),
      selectPet: vi.fn(),
      retryCollection: vi.fn(),
      addPet: vi.fn(async () => ({ petId: 'pet-new' })),
      removePet: vi.fn(async () => {}),
      configurePet: vi.fn(async () => view),
      importPetAppearance: vi.fn(async () => view),
      playPet: vi.fn(),
      stopPet: vi.fn(async () => null),
      t: translate,
      configure,
      importAppearance: vi.fn(async () => view),
      play: vi.fn(),
      stop: vi.fn(async () => null),
    }
    render(<PetPage {...props} />)

    const followBox = screen.getByRole('checkbox', { name: zh.followCompanionName })
    await act(async () => { fireEvent.click(followBox) })
    expect(screen.getByRole('textbox', { name: zh.petName })).toHaveProperty('value', '星野')

    const unsavedRegion = screen.getByRole('region', { name: zh.unsavedChangesTitle })
    expect(unsavedRegion).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.discardChanges })) })
    expect(screen.queryByRole('region', { name: zh.unsavedChangesTitle })).toBeNull()
  })
})
