// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import { PetSelectMenu } from '../src/client/PetSelectMenu.tsx'
import { NS, zh } from '../src/client/locales.ts'
import { petFixture } from './fixture.ts'

const translate: TranslateNS<typeof NS> = key => (
  key in zh ? zh[key as keyof typeof zh] : commonZh[key as keyof typeof commonZh] ?? key
)

function unusedGlobalSource(): never {
  throw new Error('PetPage does not read this global runtime source')
}

function createPetPageProps(view: PetView): PetPageProps {
  return {
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(() => Promise.resolve(view)),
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
    usePetView: selector => selector(view),
    useDesktopError: selector => selector(false),
    useStartupGreetingStatus: selector => selector({}),
    previewStartupGreeting: vi.fn(async () => {}),
    usePetCollection: selector => selector(undefined),
    useCollectionStatus: selector => selector('legacy'),
    useSelectedPet: selector => selector(undefined),
    selectPet: vi.fn(),
    retryCollection: vi.fn(),
    addPet: vi.fn(() => Promise.resolve({ petId: 'pet-new' })),
    removePet: vi.fn(() => Promise.resolve()),
    configurePet: vi.fn(() => Promise.resolve(view)),
    importPetAppearance: vi.fn(() => Promise.resolve(view)),
    playPet: vi.fn(),
    stopPet: vi.fn(() => Promise.resolve(null)),
    t: translate,
    configure: vi.fn(() => Promise.resolve(view)),
    importAppearance: vi.fn(() => Promise.resolve(view)),
    play: vi.fn(),
    stop: vi.fn(() => Promise.resolve(null)),
  }
}

describe('Pet settings voice boundary & PetSelectMenu', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('omits ASR/TTS configuration and action previews from pet settings', () => {
    const view = petFixture()
    view.profile.automaticWhisper = { enabled: true, minMinutes: 60, maxMinutes: 180 }
    view.appearance = {
      id: 'dsh-pet-original',
      version: 'c253868-1',
      revision: 1,
      actions: Array.from({ length: 20 }, (_, idx) => ({
        name: `动作-${String(idx + 1)}`,
        role: 'action' as const,
      })),
    }
    render(<PetPage {...createPetPageProps(view)} />)

    expect(document.querySelector('[data-pet-voice-config]')).toBeNull()
    expect(screen.queryByText(zh.voiceCardTitle)).toBeNull()
    expect(screen.getByRole('button', { name: zh.startupGreetingFeature })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: zh.startupGreetingLines })).toBeTruthy()
    expect(screen.queryByText('人设（可选）')).toBeNull()
    expect(zh.voiceBroadcastHint).toContain('语音通话')
    expect(screen.getByText(zh.voiceBroadcastHint)).toBeTruthy()

    expect(screen.queryByRole('button', { name: '动作-1' })).toBeNull()
    expect(screen.queryByText(/展开全部分组动作/)).toBeNull()
  })

  it('opens DSH portaled role="menu" popover in PetSelectMenu and invokes onChange when a menuitem is clicked', async () => {
    const onChange = vi.fn<(value: 'top-left' | 'bottom-right') => void>()
    render(
      <PetSelectMenu
        label={zh.positionCorner}
        value="bottom-right"
        onChange={onChange}
        options={[
          { value: 'top-left', label: zh.topLeft },
          { value: 'bottom-right', label: zh.bottomRight },
        ]}
      />,
    )

    expect(document.querySelectorAll('select').length).toBe(0)

    const trigger = screen.getByRole('button', { name: zh.positionCorner })
    fireEvent.click(trigger)

    const menu = await screen.findByRole('menu')
    expect(menu).toBeTruthy()

    const topLeftOption = await screen.findByRole('menuitem', { name: zh.topLeft })
    fireEvent.click(topLeftOption)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('top-left')
  })
})
