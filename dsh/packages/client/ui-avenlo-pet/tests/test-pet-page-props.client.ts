import { vi } from 'vitest'
import type { GlobalStandardProps, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { NS, zh } from '../src/client/locales.ts'
import type { PetPageProps } from '../src/client/PetPage.tsx'

const unusedHook = (): never => {
  throw new Error('PetPage does not read this global runtime source')
}

const defaultThemeSnapshot = {
  active: { colorScheme: 'light' as const },
}

function stubUseTheme<T>(selector: (snapshot: never) => T): T {
  return selector(defaultThemeSnapshot as never)
}

const defaultMessages: Readonly<Record<string, string>> = { ...commonZh, ...zh }

export const defaultPetTranslate: TranslateNS<typeof NS> = (key, params) => {
  const message = defaultMessages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

/**
 * Provide stubs for all framework-injected `GlobalStandardProps` hooks across both standalone
 * package builds and the client aggregate typecheck. `useTheme` returns a light theme snapshot
 * because `PetPage` calls `useTheme` whenever present.
 */
export function unusedPetGlobalStandardProps(): GlobalStandardProps {
  const stubs = {
    usePanelInfo: unusedHook,
    useRemoteAccess: unusedHook,
    useSessions: unusedHook,
    useSessionStatus: unusedHook,
    useSessionRetainInfo: unusedHook,
    useSessionAccess: unusedHook,
    useWorkspaces: unusedHook,
    useWorkspaceAccess: unusedHook,
    useResource: unusedHook,
    useContextMenu: unusedHook,
    useDocumentPortal: unusedHook,
    useDocumentViewport: unusedHook,
    useMediaQuery: unusedHook,
    useMobile: unusedHook,
    useTheme: stubUseTheme,
  }
  return stubs
}

/**
 * Merge partial overrides onto a base object while skipping keys whose value is `undefined`,
 * keeping compatibility with `exactOptionalPropertyTypes: true`.
 */
export function mergeDefinedProps<T extends object>(base: T, overrides?: Partial<T>): T {
  if (overrides === undefined) return base
  const merged = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) Reflect.set(merged, key, value)
  }
  return merged
}

/** Build a complete `PetPageProps` test fixture compatible with strict 0.4 aggregate checks. */
export function createTestPetPageProps(
  view: PetView,
  overrides?: Partial<PetPageProps>,
): PetPageProps {
  const base: PetPageProps = {
    ...unusedPetGlobalStandardProps(),
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(async () => view),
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
    t: defaultPetTranslate,
    configure: vi.fn<PetPageProps['configure']>(async () => view),
    importAppearance: vi.fn<PetPageProps['importAppearance']>(async () => view),
    play: vi.fn<PetPageProps['play']>(),
    stop: vi.fn<PetPageProps['stop']>(async () => null),
  }
  return mergeDefinedProps(base, overrides)
}
