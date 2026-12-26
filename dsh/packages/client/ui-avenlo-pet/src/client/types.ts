/** Plain authenticated owner callbacks; generated Remote imports stay at the browser entry. */
import type {
  FileOrganizePreviewPlan,
  PetAsset,
  PetCustomAppearance,
  PetImportFile,
  PetOrganizeBatchResult,
  PetOrganizedEntry,
  PetOrganizePreviewItem,
  PetOrganizeUserRules,
  PetPlacement,
  PetUpdate,
  PetView,
  PlaybackRecord,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Status filter accepted by the desktop file organizer history ledger query. */
export type PetOrganizedEntryStatusFilter = 'moved' | 'undone' | 'all'

/** Optional read-only filter parameters for listing organized ledger entries. */
export interface PetListOrganizedEntriesRequest {
  readonly limit?: number | undefined
  readonly status?: PetOrganizedEntryStatusFilter | undefined
  readonly category?: string | undefined
}

/** 最近一次启动招呼的脱敏阶段，不携带台词或提供方错误。 */
export type StartupGreetingStatus = 'selected' | 'displayed' | 'expired' | 'skipped' | 'synthesis' | 'audioReady' | 'playback' | 'completed' | 'cancelled' | 'synthesisFailed' | 'playbackFailed'

/** Only human settings and command writes are exposed to the control page. */
export interface PetPageActions {
  configure(this: void, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView>
  importAppearance(
    this: void, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView>
  play(this: void, name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord>
  stop(this: void, signal: AbortSignal): Promise<PlaybackRecord | null>
}

/** Settings list fields published by the owner for each pet. */
export interface PetCollectionView {
  revision: number
  pets: { petId: string; name: string; placement: PetPlacement }[]
}

/** A pet identity and its view from one atomic owner frame. */
export interface SelectedPetView { petId: string; view: PetView }
/** Whether the collection is unavailable, loading, ready, or interrupted. */
export type PetCollectionStatus = 'legacy' | 'loading' | 'ready' | 'failed'

/** Transient carrier failure is registrant-private; all business data stays in the owner resource. */
export interface PetPageInjected extends PetPageActions {
  previewStartupGreeting(this: void, text: string, signal: AbortSignal, petId: string): Promise<void>
  desktopAvailable: boolean
  isWebCarrier?: boolean
  listCustomAppearances?(this: void, signal: AbortSignal): Promise<PetCustomAppearance[]>
  removeCustomAppearance?(this: void, id: string, version: string, signal: AbortSignal): Promise<void>
  /** 为指定宠物准备内置动作，等待渲染器确认。 */
  importBuiltinPetAppearance(this: void, petId: string, expectedRevision: number, signal: AbortSignal): Promise<PetView>
  /** 读取指定宠物当前形象的动作素材，调用方负责取消。 */
  previewAsset(this: void, petId: string, id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset>
  selectPet(this: void, petId: string): void
  retryCollection(this: void): void
  addPet(this: void, templatePetId: string, name: string, expectedRevision: number, signal: AbortSignal): Promise<{ petId: string }>
  removePet(this: void, petId: string, expectedRevision: number, signal: AbortSignal): Promise<void>
  configurePet(this: void, petId: string, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView>
  importPetAppearance(
    this: void, petId: string, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView>
  playPet(this: void, petId: string, name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord>
  stopPet(this: void, petId: string, signal: AbortSignal): Promise<PlaybackRecord | null>
  setProactiveSettings?(
    this: void,
    request: {
      readonly petId?: string | undefined
      readonly enabled?: boolean | undefined
      readonly vibePreset?: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy' | undefined
      readonly ambientSightEnabled?: boolean | undefined
      readonly voiceEnabled?: boolean | undefined
      readonly voiceHotkey?: string | undefined
      readonly desktopWatchEnabled?: boolean | undefined
      readonly warehouseDir?: string | undefined
      readonly organizeRules?: PetOrganizeUserRules | undefined
      readonly edgePeekEnabled?: boolean | undefined
      readonly windowSupervisorEnabled?: boolean | undefined
    },
    signal: AbortSignal,
  ): Promise<{
    readonly ok: boolean
    readonly enabled?: boolean | undefined
    readonly vibePreset?: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy' | undefined
    readonly ambientSightEnabled?: boolean | undefined
    readonly voiceEnabled?: boolean | undefined
    readonly voiceHotkey?: string | undefined
    readonly desktopWatchEnabled?: boolean | undefined
    readonly warehouseDir?: string | undefined
    readonly organizeRules?: PetOrganizeUserRules | undefined
    readonly edgePeekEnabled?: boolean | undefined
    readonly windowSupervisorEnabled?: boolean | undefined
    readonly dailyTurnsUsed: number
    readonly dailyTokensUsed: number
    readonly dailyMaxTurns: number
    readonly dailyMaxTokens: number
  }>
  /** Dry-run preview of file organizer moves and skips without creating folders or moving files. */
  previewOrganizeFiles?(
    this: void,
    request: {
      readonly petId?: string | undefined
      readonly paths: readonly string[]
      readonly warehouseDir?: string | undefined
      readonly rules?: PetOrganizeUserRules | undefined
    },
    signal: AbortSignal,
  ): Promise<readonly PetOrganizePreviewItem[]>
  /** Structured R1 exact-undo dry-run preview plan without mutating disk. */
  previewOrganizePlan?(
    this: void,
    request: {
      readonly petId?: string | undefined
      readonly paths: readonly string[]
      readonly warehouseDir?: string | undefined
      readonly rules?: PetOrganizeUserRules | undefined
    },
    signal: AbortSignal,
  ): Promise<FileOrganizePreviewPlan>
  /** Organize files into semantic warehouse folders tracked in the reversible SQLite ledger. */
  organizeFiles?(
    this: void,
    request: {
      readonly petId?: string | undefined
      readonly paths: readonly string[]
      readonly warehouseDir?: string | undefined
      readonly rules?: PetOrganizeUserRules | undefined
    },
    signal: AbortSignal,
  ): Promise<PetOrganizeBatchResult>
  /** Read-only query of organized file ledger entries newest-first with optional filters. */
  listOrganizedEntries?(
    this: void,
    request: PetListOrganizedEntriesRequest | undefined,
    signal: AbortSignal,
  ): Promise<readonly PetOrganizedEntry[]>
  /** List built-in semantic archive categories for refiling organized entries. */
  listOrganizeCategories?(this: void, signal: AbortSignal): Promise<readonly string[]>
  /** Reveal an organized file's current location in OS Explorer / Finder. */
  openOrganizedEntry?(
    this: void,
    request: { readonly entryId: string },
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly entry?: PetOrganizedEntry | undefined; readonly error?: string | undefined }>
  /** Move an organized ledger entry into another semantic warehouse category folder. */
  refileOrganizedEntry?(
    this: void,
    request: {
      readonly petId?: string | undefined
      readonly entryId: string
      readonly category: string
      readonly warehouseDir?: string | undefined
    },
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly entry?: PetOrganizedEntry | undefined; readonly error?: string | undefined }>
  /** Restore an organized file safely back to its original folder without overwriting. */
  undoOrganizedEntry?(
    this: void,
    request: { readonly entryId: string },
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly entry?: PetOrganizedEntry | undefined; readonly error?: string | undefined }>
  /** Optional host-projected companion name for opt-in pet naming sync. */
  companionName?: ObservableSnapshot<string | undefined>
  /** Optional reactive state indicating whether global silence currently hides the desktop pet. */
  panicHidden?: ObservableSnapshot<boolean>
  /** Optional action requesting global silence exit so hidden desktop pets become visible again. */
  resumeFromPanicSilence?(this: void): Promise<boolean> | boolean | void
  hooks: {
    startupGreetingStatus: ObservableSnapshot<Readonly<Record<string, StartupGreetingStatus>> >
    desktopError: ObservableSnapshot<boolean>
    petView: ObservableSnapshot<PetView | undefined>
    petCollection: ObservableSnapshot<PetCollectionView | undefined>
    collectionStatus: ObservableSnapshot<PetCollectionStatus>
    selectedPet: ObservableSnapshot<SelectedPetView | undefined>
  }
}
