/**
 * Shared contract types for the Study Workbench (`avenlo-study` main workspace).
 * Lives in `contract/` so top-level lazy loaders and the `study/` domain stay acyclic.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  StudyPedagogyMode,
  StudyPromptEventDetail,
  StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryId,
  StudyEscapeHatchInput,
  StudyEscapeHatchResult,
  StudyWorkbenchOverview,
} from '@deepseek-ai/dsh-avenlo-memory/types'

/** Cordis locale namespace owned by the Study Workbench UI. */
export const STUDY_WORKBENCH_NS = 'avenlo-study' as const

/** Injected Remote actions and cross-panel bridges supplied by `registerStudyWorkbenchUi`. */
export interface StudyWorkbenchPageInjected {
  readonly available: boolean
  readonly getAvailable?: () => boolean
  readonly subscribeAvailable?: (listener: () => void) => () => void
  readonly loadOverview: (
    limit: number | undefined,
    signal: AbortSignal,
  ) => Promise<StudyWorkbenchOverview>
  readonly getStudyMode: (signal: AbortSignal) => Promise<StudyPedagogyMode | undefined>
  readonly setStudyMode: (mode: StudyPedagogyMode, signal: AbortSignal) => Promise<void>
  readonly recordReview: (
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal: AbortSignal,
  ) => Promise<{ readonly promotedToMastered?: boolean }>
  readonly enqueueEscapeHatch: (
    input: StudyEscapeHatchInput,
    signal: AbortSignal,
  ) => Promise<StudyEscapeHatchResult>
  readonly openKnowledgeSource: (sourceRef: StudySourceRef, fallbackQuery?: string) => boolean
  readonly openMemoryBook?: (query?: string) => boolean
  readonly openGraphFile?: (graphFilePath: string, nodeId?: string) => boolean | Promise<boolean>
  readonly startStudyPrompt: (detail: StudyPromptEventDetail) => boolean | Promise<boolean>
  readonly triggerVoiceTeachBack?: (prompt: string) => boolean | Promise<boolean>
  readonly subscribeChanges: (onChanged: () => void, signal: AbortSignal) => void
}

/** Complete props passed to `StudyWorkbenchPage` and `LazyStudyWorkbenchPage`. */
export type StudyWorkbenchPageProps =
  PropsRuntime<'main'>
  & PropsLocale<typeof STUDY_WORKBENCH_NS>
  & StudyWorkbenchPageInjected
