// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { NS, zh } from '../src/client/locales.ts'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import { petFixture } from './fixture.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function unusedGlobalSource(): never {
  throw new Error('PetPage does not read this global runtime source')
}

function makeFile(name: string, size: number, content = '', relativePath?: string): File {
  const file = new File([content], name, { type: name.endsWith('.json') ? 'application/json' : 'video/webm' })
  Object.defineProperty(file, 'size', { configurable: true, value: size })
  if (relativePath !== undefined) {
    Object.defineProperty(file, 'webkitRelativePath', { configurable: true, value: relativePath })
  }
  return file
}

function fixture(overrides?: Partial<PetPageProps>) {
  const view = petFixture()
  const configure = vi.fn<PetPageProps['configure']>(async patch => ({
    ...view,
    revision: view.revision + 1,
    ...(patch.placement === undefined ? {} : { placement: patch.placement }),
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
  }))
  const props: PetPageProps = {
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(async () => view),
    usePanelInfo: unusedGlobalSource,
    useRemoteAccess: unusedGlobalSource,
    useSessions: unusedGlobalSource,
    useSessionStatus: unusedGlobalSource,
    useSessionRetainInfo: unusedGlobalSource,
    useSessionAccess: unusedGlobalSource,
    useWorkspaces: unusedGlobalSource,
    useWorkspaceAccess: unusedGlobalSource,
    useResource: unusedGlobalSource,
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
    importAppearance: vi.fn<PetPageProps['importAppearance']>(async () => view),
    play: vi.fn<PetPageProps['play']>(),
    stop: vi.fn<PetPageProps['stop']>(async () => null),
    ...overrides,
  }
  return { view, props, configure }
}

describe('PetPage & sections Track 4 fixes', () => {
  it('clears failureDetail and restores page scope on direct appearance feedback, resets file inputs, and validates pre-read bounds and manifest JSON', async () => {
    const importAppearance = vi.fn<PetPageProps['importAppearance']>(async () => petFixture())
    const setProactiveSettings = vi.fn(async () => {
      throw new Error('proactive boom detail')
    })
    const { props } = fixture({ importAppearance, setProactiveSettings })
    const rendered = render(<PetPage {...props} />)

    // First trigger a proactive error with failureDetail so proactive scope + detail is active.
    const proactiveCheckbox = screen.getByLabelText(zh.proactiveChatFeature) as HTMLInputElement
    await act(async () => {
      fireEvent.click(proactiveCheckbox)
    })
    await waitFor(() => {
      expect(rendered.container.textContent).toContain(zh.proactiveSaveFailed)
      expect(rendered.container.textContent).toContain('proactive boom detail')
    })

    // Triggering direct page feedback (quickImportStage2 without videos) switches scope to 'page' and clears stale failureDetail.
    const quickInput = screen.getByLabelText(zh.quickImportStage2) as HTMLInputElement
    Object.defineProperty(quickInput, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\folder' })
    const nonVideo = makeFile('readme.txt', 12, 'hello')
    fireEvent.change(quickInput, { target: { files: [nonVideo] } })
    expect(quickInput.value).toBe('')
    expect(rendered.container.textContent).toContain(zh.quickImportNoVideos)
    expect(rendered.container.textContent).not.toContain('proactive boom detail')

    // All 4 file inputs reset value='' on change, and pre-read bounds reject oversized/excess selections without reading files.
    const folderInput = screen.getByLabelText(zh.appearanceFolder) as HTMLInputElement
    const manifestInput = screen.getByLabelText(zh.manifest) as HTMLInputElement
    const videosInput = screen.getByLabelText(zh.videos) as HTMLInputElement

    Object.defineProperty(folderInput, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\dir' })
    fireEvent.change(folderInput, { target: { files: [makeFile('notes.txt', 5)] } })
    expect(folderInput.value).toBe('')
    expect(rendered.container.textContent).toContain(zh.appearanceFolderManifest)

    const oversizedManifest = makeFile('manifest.json', 300 * 1024, '{}')
    Object.defineProperty(manifestInput, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\manifest.json' })
    fireEvent.change(manifestInput, { target: { files: [oversizedManifest] } })
    expect(manifestInput.value).toBe('')
    expect(rendered.container.textContent).toContain(zh.appearanceManifestTooLarge)

    const tooManyVideos = Array.from({ length: 129 }, (_, idx) => makeFile(`clip-${String(idx)}.webm`, 1024, 'v'))
    Object.defineProperty(videosInput, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\clips' })
    fireEvent.change(videosInput, { target: { files: tooManyVideos } })
    expect(videosInput.value).toBe('')
    expect(rendered.container.textContent).toContain(zh.appearanceTooManyFiles)

    const hugeVideo = makeFile('huge.webm', 40 * 1024 * 1024, 'v')
    fireEvent.change(videosInput, { target: { files: [hugeVideo] } })
    expect(rendered.container.textContent).toContain(zh.appearanceFileTooLarge)

    const totalOverflowVideos = Array.from({ length: 5 }, (_, idx) => makeFile(`big-${String(idx)}.webm`, 30 * 1024 * 1024, 'v'))
    fireEvent.change(videosInput, { target: { files: totalOverflowVideos } })
    expect(rendered.container.textContent).toContain(zh.appearanceTotalTooLarge)
    expect(importAppearance).not.toHaveBeenCalled()

    // Valid manifest size but invalid JSON syntax: fails JSON.parse BEFORE reading video file contents.
    const badJsonManifest = makeFile('manifest.json', 14, '{not valid json')
    const validVideo = makeFile('idle.webm', 8, 'webm')
    const videoArrayBufferSpy = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer)
    Object.defineProperty(validVideo, 'arrayBuffer', { configurable: true, value: videoArrayBufferSpy })

    fireEvent.change(manifestInput, { target: { files: [badJsonManifest] } })
    fireEvent.change(videosInput, { target: { files: [validVideo] } })
    const importBtn = screen.getByRole('button', { name: zh.import })
    await act(async () => {
      fireEvent.click(importBtn)
    })
    await waitFor(() => {
      expect(rendered.container.textContent).toContain(zh.appearanceManifestInvalidJson)
    })
    expect(videoArrayBufferSpy).not.toHaveBeenCalled()
    expect(importAppearance).not.toHaveBeenCalled()
  })

  it('displays failureDetail on whisper errors, reconciles setProactiveSettings UI state, and clears placement draft after save', async () => {
    let currentView: PetView = {
      ...petFixture(),
      revision: 3,
      placement: { x: 100, y: 120, width: 280, height: 320 },
      profile: {
        ...petFixture().profile,
        proactiveChat: {
          enabled: false,
          vibePreset: 'quiet-companion',
          voiceEnabled: true,
          voiceHotkey: 'Alt+Space',
        },
      },
    }
    const listeners = new Set<() => void>()
    const subscribe = (cb: () => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    }
    const setProactiveSettings = vi.fn<NonNullable<PetPageProps['setProactiveSettings']>>(async req => ({
      ok: true,
      enabled: req.enabled ?? true,
      vibePreset: 'normal-buddy' as const,
      ambientSightEnabled: false,
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
      dailyTurnsUsed: 0,
      dailyTokensUsed: 0,
      dailyMaxTurns: 10,
      dailyMaxTokens: 20000,
    }))
    const configure = vi.fn<PetPageProps['configure']>(async (patch) => {
      if (patch.placement !== undefined) {
        currentView = { ...currentView, revision: currentView.revision + 1, placement: patch.placement }
        for (const cb of listeners) cb()
        return currentView
      }
      throw new Error('whisper network failed')
    })

    const { props } = fixture({
      configure,
      setProactiveSettings,
      usePetView: (select) => {
        subscribe(() => {})
        return select(currentView)
      },
    })
    const rendered = render(<PetPage {...props} />)

    // 1. setProactiveSettings reconciles UI checkbox state immediately without waiting for watch push.
    const proactiveSwitch = screen.getByLabelText(zh.proactiveChatFeature) as HTMLInputElement
    expect(proactiveSwitch.checked).toBe(false)
    await act(async () => {
      fireEvent.click(proactiveSwitch)
    })
    await waitFor(() => {
      expect(setProactiveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ petId: 'avenlo-pet', enabled: true }),
        expect.any(AbortSignal),
      )
    })
    expect(proactiveSwitch.checked).toBe(true)

    // 2. Whisper save error surfaces failureDetail on the whisper feedback banner.
    const whisperToggle = screen.getByLabelText(zh.whisperFeature) as HTMLInputElement
    await act(async () => {
      fireEvent.click(whisperToggle)
    })
    await waitFor(() => {
      expect(rendered.container.textContent).toContain(zh.whisperSaveFailed)
      expect(rendered.container.textContent).toContain('whisper network failed')
    })

    // 3. Saving placement clears draft placement after update({ placement }) resolves true,
    // so subsequent external placement updates take effect in inputs.
    const xInput = screen.getByLabelText<HTMLInputElement>(zh.x)
    fireEvent.change(xInput, { target: { value: '360' } })
    expect(xInput.value).toBe('360')
    const savePlacementBtn = screen.getByRole('button', { name: zh.savePlacement })
    await act(async () => {
      fireEvent.click(savePlacementBtn)
    })
    await waitFor(() => {
      expect(configure).toHaveBeenCalledWith(
        { placement: { x: 360, y: 120, width: 280, height: 320 } },
        expect.any(Number),
        expect.any(AbortSignal),
      )
    })

    currentView = {
      ...currentView,
      revision: 9,
      placement: { x: 410, y: 120, width: 280, height: 320 },
    }
    rendered.rerender(<PetPage {...props} />)
    expect(screen.getByLabelText<HTMLInputElement>(zh.x).value).toBe('410')
  })

  it('clears followCompanion when editing #pet-name, keeps intervalEdit across unrelated revisions, preserves numeric drafts, and scopes custom appearances per pet', async () => {
    let companionName = '搭子本鱼'
    const nameListeners = new Set<() => void>()
    const companionNameSub = {
      subscribe: (listener: () => void) => {
        nameListeners.add(listener)
        return () => { nameListeners.delete(listener) }
      },
      getSnapshot: () => companionName,
    }

    let petAView: PetView = {
      ...petFixture(),
      revision: 3,
      profile: {
        ...petFixture().profile,
        name: '搭子本鱼',
        sizePx: 220,
        sizePercent: 25,
        offsetX: 12,
        offsetY: 24,
        automaticWhisper: { enabled: false, minMinutes: 60, maxMinutes: 180 },
      },
      placement: { x: 100, y: 120, width: 220, height: 220 },
    }
    const petBView: PetView = {
      ...petFixture(),
      revision: 2,
      profile: { ...petFixture().profile, name: '小猫副宠' },
      placement: { x: 240, y: 160, width: 200, height: 200 },
    }
    let selectedPetId: 'avenlo-pet' | 'pet-b' = 'avenlo-pet'

    const configurePet = vi.fn<PetPageProps['configurePet']>(async (id, patch) => {
      if (id === 'avenlo-pet' && patch.profile !== undefined) {
        petAView = {
          ...petAView,
          revision: petAView.revision + 1,
          profile: { ...petAView.profile, ...patch.profile },
        }
        return petAView
      }
      return petBView
    })

    let resolvePendingCustomList!: (items: { id: string; version: string; bytes: number; used: boolean }[]) => void
    const listCustomAppearances = vi.fn<NonNullable<PetPageProps['listCustomAppearances']>>(() => new Promise((resolve) => {
      resolvePendingCustomList = resolve
    }))
    const removeCustomAppearance = vi.fn<NonNullable<PetPageProps['removeCustomAppearance']>>(async () => {})

    const makeProps = (): PetPageProps => {
      const collection = {
        revision: 1,
        pets: [
          { petId: 'avenlo-pet', name: petAView.profile.name, placement: petAView.placement },
          { petId: 'pet-b', name: petBView.profile.name, placement: petBView.placement },
        ],
      }
      const selected = selectedPetId === 'avenlo-pet'
        ? { petId: 'avenlo-pet', view: petAView }
        : { petId: 'pet-b', view: petBView }
      return {
        ...fixture().props,
        companionName: companionNameSub,
        usePetCollection: select => select(collection),
        useCollectionStatus: select => select('ready'),
        useSelectedPet: select => select(selected),
        selectPet: (id) => { selectedPetId = id === 'pet-b' ? 'pet-b' : 'avenlo-pet' },
        configurePet,
        listCustomAppearances,
        removeCustomAppearance,
      }
    }

    const view = render(<PetPage {...makeProps()} />)

    // 1. Typing into #pet-name unchecks followCompanion so companionName updates no longer overwrite user typing
    const followBox = screen.getByRole<HTMLInputElement>('checkbox', { name: zh.followCompanionName })
    fireEvent.click(followBox)
    expect(followBox.checked).toBe(true)
    const nameInput = screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName })
    fireEvent.change(nameInput, { target: { value: '自定义桌宠' } })
    expect(followBox.checked).toBe(false)
    expect(nameInput.value).toBe('自定义桌宠')
    companionName = '改名后的搭子'
    act(() => {
      for (const listener of nameListeners) listener()
    })
    expect(nameInput.value).toBe('自定义桌宠')

    // 2. Numeric inputs preserve free-form empty / partial strings instead of snapping to 0 mid-keystroke
    const sizeInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.petSize })
    const limitInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.screenLimit })
    const offsetXInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.offsetX })
    const offsetYInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.offsetY })
    const placementXInput = screen.getByLabelText<HTMLInputElement>(zh.x)
    const minWhisperInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMinimum })
    const maxWhisperInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMaximum })

    fireEvent.change(sizeInput, { target: { value: '' } })
    fireEvent.change(limitInput, { target: { value: '' } })
    fireEvent.change(offsetXInput, { target: { value: '' } })
    fireEvent.change(offsetYInput, { target: { value: '' } })
    fireEvent.change(placementXInput, { target: { value: '' } })
    fireEvent.change(minWhisperInput, { target: { value: '' } })
    fireEvent.change(maxWhisperInput, { target: { value: '' } })

    expect(sizeInput.value).toBe('')
    expect(limitInput.value).toBe('')
    expect(offsetXInput.value).toBe('')
    expect(offsetYInput.value).toBe('')
    expect(placementXInput.value).toBe('')
    expect(minWhisperInput.value).toBe('')
    expect(maxWhisperInput.value).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.save }).disabled).toBe(true)

    fireEvent.change(sizeInput, { target: { value: '260' } })
    fireEvent.change(limitInput, { target: { value: '30' } })
    fireEvent.change(offsetXInput, { target: { value: '-8' } })
    fireEvent.change(offsetYInput, { target: { value: '16' } })
    fireEvent.change(placementXInput, { target: { value: '150' } })
    fireEvent.change(minWhisperInput, { target: { value: '45' } })
    fireEvent.change(maxWhisperInput, { target: { value: '120' } })

    // 3. Unrelated data.revision increment preserves intervalEdit anchored against saved min/max
    petAView = {
      ...petAView,
      revision: 8,
      placement: { x: 180, y: 140, width: 220, height: 220 },
    }
    view.rerender(<PetPage {...makeProps()} />)
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMinimum }).value).toBe('45')
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMaximum }).value).toBe('120')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.save }))
    })
    const lastConfigureCall = configurePet.mock.calls.at(-1)
    expect(lastConfigureCall?.[0]).toBe('avenlo-pet')
    expect(lastConfigureCall?.[1]).toMatchObject({
      profile: {
        name: '自定义桌宠',
        sizePx: 260,
        sizePercent: 30,
        offsetX: -8,
        offsetY: 16,
        automaticWhisper: { enabled: false, minMinutes: 45, maxMinutes: 120 },
      },
    })

    // 4. Custom appearances & delete banner are isolated per petId and stale async loads guard against pet switching
    fireEvent.click(screen.getByRole('button', { name: zh.loadCustomAppearances }))
    await act(async () => {
      resolvePendingCustomList([{ id: 'pet-a-skin', version: '1', bytes: 2048, used: false }])
    })
    expect(screen.getByText(/pet-a-skin/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: translate('removeCustomAppearanceNamed', { id: 'pet-a-skin', version: '1' }) }))
    expect(screen.getByRole('button', { name: zh.confirmRemoveCustomAppearance })).toBeTruthy()

    // Switch to pet B -> pet A's list and delete banner must disappear completely
    fireEvent.click(screen.getByRole('button', { name: `${zh.selectPet} 小猫副宠` }))
    view.rerender(<PetPage {...makeProps()} />)
    expect(screen.queryByText(/pet-a-skin/)).toBeNull()
    expect(screen.queryByRole('button', { name: zh.confirmRemoveCustomAppearance })).toBeNull()

    // Async list started on pet B that resolves after switching back to pet A must not leak into pet A
    fireEvent.click(screen.getByRole('button', { name: zh.loadCustomAppearances }))
    fireEvent.click(screen.getByRole('button', { name: `${zh.selectPet} 自定义桌宠` }))
    view.rerender(<PetPage {...makeProps()} />)
    await act(async () => {
      resolvePendingCustomList([{ id: 'pet-b-stale-skin', version: '1', bytes: 1024, used: false }])
    })
    expect(screen.queryByText(/pet-b-stale-skin/)).toBeNull()
    expect(screen.getByText(/pet-a-skin/)).toBeTruthy()
  })

  it('disables proactive checkbox in focus-silent, preserves enabled default on fallback writeProfile, and blocks blank name or cleared physics save', async () => {
    const focusSilentBase = petFixture()
    const focusSilentView: PetView = {
      ...focusSilentBase,
      profile: {
        ...focusSilentBase.profile,
        proactiveChat: { enabled: false, vibePreset: 'focus-silent', voiceEnabled: false },
      },
    }
    const silentFixture = fixture({
      usePetView: select => select(focusSilentView),
    })
    const firstRender = render(<PetPage {...silentFixture.props} />)
    const proactiveCheckbox = screen.getByRole<HTMLInputElement>('checkbox', { name: zh.proactiveChatFeature })
    expect(proactiveCheckbox.disabled).toBe(true)
    firstRender.unmount()

    const fallbackView = petFixture()
    const fallbackFixture = fixture({
      usePetView: select => select(fallbackView),
    })
    const secondRender = render(<PetPage {...fallbackFixture.props} />)
    const voiceCheckbox = screen.getByRole<HTMLInputElement>('checkbox', { name: zh.proactiveVoiceEnabled })
    await act(async () => {
      fireEvent.click(voiceCheckbox)
    })
    const [firstPatch, firstRevision] = fallbackFixture.configure.mock.calls.at(-1) ?? []
    expect(firstRevision).toBe(fallbackView.revision)
    expect(firstPatch).toMatchObject({
      profile: {
        proactiveChat: { enabled: true },
      },
    })

    const gravityInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.gravity })
    fireEvent.change(gravityInput, { target: { value: '' } })
    expect(gravityInput.value).toBe('')
    expect(screen.getAllByRole<HTMLButtonElement>('button', { name: zh.save }).every(btn => btn.disabled)).toBe(true)

    fireEvent.change(gravityInput, { target: { value: '1200' } })
    const nameInput = screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName })
    fireEvent.change(nameInput, { target: { value: '   ' } })
    expect(screen.getAllByRole<HTMLButtonElement>('button', { name: zh.save }).every(btn => btn.disabled)).toBe(true)
    secondRender.unmount()
  })

  it('keeps single save button when dirty, guards warehouseDir IME Enter, syncs setProactiveSettings revision baseline, and does not deadlock after abort', async () => {
    let viewState: PetView = {
      ...petFixture(),
      revision: 10,
      profile: {
        ...petFixture().profile,
        proactiveChat: { enabled: true, vibePreset: 'normal-buddy', voiceEnabled: true },
        desktopInteraction: { desktopWatchEnabled: false, warehouseDir: '' },
      },
    }
    const configure = vi.fn<PetPageProps['configure']>(async (patch, expectedRevision) => {
      if (expectedRevision !== viewState.revision) {
        throw new Error(`revision conflict: expected ${expectedRevision}, got ${viewState.revision}`)
      }
      viewState = {
        ...viewState,
        revision: viewState.revision + 1,
        profile: { ...viewState.profile, ...patch.profile },
      }
      return viewState
    })
    const setProactiveSettings = vi.fn<NonNullable<PetPageProps['setProactiveSettings']>>(async (req) => {
      const currentDesktop = (viewState.profile as PetView['profile'] & {
        desktopInteraction?: Record<string, unknown>
      }).desktopInteraction ?? {}
      viewState = {
        ...viewState,
        revision: viewState.revision + 1,
        profile: {
          ...viewState.profile,
          proactiveChat: {
            enabled: req.enabled ?? true,
            vibePreset: req.vibePreset ?? 'normal-buddy',
            voiceEnabled: req.voiceEnabled ?? true,
          },
          desktopInteraction: {
            ...currentDesktop,
            ...(req.warehouseDir === undefined ? {} : { warehouseDir: req.warehouseDir }),
          },
        },
      }
      return {
        ok: true,
        enabled: req.enabled ?? true,
        vibePreset: req.vibePreset ?? 'normal-buddy',
        ...(req.warehouseDir === undefined ? {} : { warehouseDir: req.warehouseDir }),
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 3,
        dailyMaxTokens: 1500,
      }
    })

    const { props } = fixture({
      usePetView: select => select(viewState),
      configure,
      setProactiveSettings,
    })
    const rendered = render(<PetPage {...props} />)

    const toggle = screen.getByRole('button', { name: viewState.enabled ? zh.hide : zh.show })
    expect(toggle.closest('section')).toBe(screen.getByText(zh.configTitle).closest('section'))
    const save = screen.getByRole('button', { name: zh.save })
    expect(screen.getByText(zh.placementHint).compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Editing keeps the same save button in the footer.
    const nameInput = screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName })
    fireEvent.change(nameInput, { target: { value: '大肥鱼二号' } })
    expect(screen.getByRole('button', { name: zh.save })).toBe(save)

    // 2. Immediate setProactiveSettings bumps server revision; watch updates viewState & baseRevision syncs cleanly
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: zh.proactiveChatFeature }))
    })
    rendered.rerender(<PetPage {...props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.save }))
    })
    expect(configure).toHaveBeenCalledTimes(1)
    expect(configure.mock.calls[0]?.[1]).toBe(11)
    expect(screen.queryByRole('alert')).toBeNull()

    // 3. warehouseDir Enter during IME composition (isComposing / keyCode 229) must not submit
    const warehouseInput = screen.getByPlaceholderText(zh.warehouseDirPlaceholder) as HTMLInputElement
    fireEvent.change(warehouseInput, { target: { value: 'D:\\work\\draft' } })
    const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
    warehouseInput.dispatchEvent(composingEnter)
    const legacyComposingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(legacyComposingEnter, 'keyCode', { value: 229 })
    warehouseInput.dispatchEvent(legacyComposingEnter)
    expect(setProactiveSettings).toHaveBeenCalledTimes(1)

    // 4. Aborted request (e.g. unmount during pending configure) releases ref lock cleanly on remount
    rendered.unmount()
    let rejectPending!: (err: Error) => void
    const hangingConfigure = vi.fn<PetPageProps['configure']>((_patch, _rev, signal) => new Promise((_res, rej) => {
      rejectPending = rej
      signal.addEventListener('abort', () => { rej(new DOMException('Aborted', 'AbortError')) }, { once: true })
    }))
    const abortFixture = fixture({
      usePetView: select => select(viewState),
      configure: hangingConfigure,
    })
    const abortRender = render(<PetPage {...abortFixture.props} />)
    fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '取消保存' } })
    fireEvent.click(screen.getByRole('button', { name: zh.save }))
    abortRender.unmount()
    await act(async () => {
      rejectPending(new DOMException('Aborted', 'AbortError'))
      await Promise.resolve()
    })
    const remountRender = render(<PetPage {...fixture({ usePetView: select => select(viewState), configure }).props} />)
    fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '恢复保存' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.save }))
    })
    expect(configure).toHaveBeenCalledTimes(2)
    remountRender.unmount()
  })
})
