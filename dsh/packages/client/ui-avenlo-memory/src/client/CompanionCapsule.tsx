/** Unified session-header companion life-status capsule and quick-control deck. */
import type React from 'react'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { MemoryId, SessionMemoryLens } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  MemoryDigestCard,
  type MemoryDigestCommittedItem,
  type MemoryDigestCueInfo,
  type MemoryDigestDraftItem,
} from './MemoryDigestCard.tsx'
import { StudyReviewModal } from './StudyReviewModal.tsx'
import type { MemoryKey, NS } from './locales.ts'
import type { CompanionTeachingStyle, MemoryDueStudyReviewItem } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './CompanionCapsule.module.css'

/** Browser event synchronized bidirectionally across hero, capsule deck, and explanation cards when teaching style changes. */
export const COMPANION_TEACHING_STYLE_CHANGED_EVENT = 'avenlo-companion:teaching-style-changed'

function isCompanionTeachingStyle(value: unknown): value is CompanionTeachingStyle {
  return value === 'balanced'
    || value === 'analogy-first'
    || value === 'hands-on-lab'
    || value === 'concise-direct'
}

/** Orthogonal 4-tier companion presence presets shared across Companion and Pet owners. */
export type CompanionVibePreset = 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'

/** Proactive initiation, voice playback, and hotkey preferences displayed inside the capsule deck & hero. */
export interface CompanionProactiveBudget {
  readonly enabled: boolean
  readonly vibePreset: CompanionVibePreset
  readonly ambientSightEnabled?: boolean | undefined
  readonly voiceEnabled?: boolean | undefined
  readonly voiceHotkey?: string | undefined
  readonly ambientPaused?: boolean | undefined
  readonly dailyTurnsUsed?: number | undefined
  readonly dailyTokensUsed?: number | undefined
  readonly dailyMaxTurns: number
  readonly dailyMaxTokens: number
}

/** Structured consolidation payload returned by `avenloMemoryUi.consolidateNow`. */
export interface CompanionConsolidateResult {
  readonly committed: readonly { readonly id: string; readonly text: string; readonly sourceRefs: readonly string[] }[]
  readonly drafts: readonly { readonly id: string; readonly text: string; readonly reason: string }[]
  readonly skippedReason?: string | undefined
}

/** Live expression snapshot shared between the companion stream and the header capsule. */
export interface CompanionLiveExpression {
  readonly silent: boolean
  readonly moodLabel: string
  readonly pendingCount?: number | undefined
  readonly sessionLens?: SessionMemoryLens | undefined
}

/** Optional live runtime hooks and Remote actions supplied to {@link CompanionCapsule} and {@link MemoryEntry}. */
export interface CompanionCapsuleRuntime {
  readonly getLiveExpression?: (() => CompanionLiveExpression) | undefined
  readonly subscribeLiveExpression?: ((listener: () => void) => () => void) | undefined
  readonly readCapsuleStatus?: ((
    sessionId: SessionId | undefined,
    signal: AbortSignal,
  ) => Promise<{
    readonly cueStatus?: MemoryDigestCueInfo | undefined
    readonly pendingDraftsCount?: number | undefined
    readonly dueStudyReviewCount?: number | undefined
    readonly proactive?: Partial<CompanionProactiveBudget> | undefined
    readonly teachingStyle?: CompanionTeachingStyle | undefined
    readonly sessionLens?: SessionMemoryLens | undefined
  }>) | undefined
  readonly setSessionLens?: ((
    sessionId: SessionId,
    lens: SessionMemoryLens,
    signal: AbortSignal,
  ) => Promise<void>) | undefined
  readonly listDueStudyReviews?: ((
    sessionId: SessionId | undefined,
    signal: AbortSignal,
  ) => Promise<readonly MemoryDueStudyReviewItem[]>) | undefined
  readonly recordStudyReview?: ((
    sessionId: SessionId | undefined,
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal: AbortSignal,
  ) => Promise<{ promotedToMastered?: boolean }>) | undefined
  readonly setVibePreset?: ((preset: CompanionVibePreset, signal: AbortSignal) => Promise<void>) | undefined
  readonly setTeachingStyle?: ((style: CompanionTeachingStyle, signal: AbortSignal) => Promise<void>) | undefined
  readonly prefillSessionDraft?: ((sessionId: SessionId, text: string) => boolean | Promise<boolean>) | undefined
  readonly setProactiveSettings?: ((
    patch: {
      readonly enabled?: boolean | undefined
      readonly vibePreset?: CompanionVibePreset | undefined
      readonly ambientSightEnabled?: boolean | undefined
      readonly voiceEnabled?: boolean | undefined
      readonly voiceHotkey?: string | undefined
    },
    signal: AbortSignal,
  ) => Promise<Partial<CompanionProactiveBudget> | void>) | undefined
  readonly setAmbientSight?: ((
    enabled: boolean,
    signal: AbortSignal,
  ) => Promise<{ readonly ambientEnabled?: boolean | undefined; readonly ambientPaused?: boolean | undefined } | void>) | undefined
  readonly consolidateNow?: ((
    sessionId: SessionId,
    trigger: 'manual' | 'compaction',
    signal: AbortSignal,
  ) => Promise<CompanionConsolidateResult>) | undefined
  readonly dismissCuePrompt?: ((sessionId: SessionId | undefined, signal: AbortSignal) => Promise<void>) | undefined
  readonly approveDraft?: ((id: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly rejectDraft?: ((id: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly revertMemoryWrite?: ((id: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly openStudio?: (() => boolean) | undefined
}

/** Props for the session-header pill button {@link CompanionCapsuleTrigger}. */
export interface CompanionCapsuleTriggerProps {
  readonly t: TranslateNS<typeof NS>
  readonly triggerRef?: RefObject<HTMLButtonElement | null> | undefined
  readonly open: boolean
  readonly busy?: boolean | undefined
  readonly companionName?: string | undefined
  readonly silent?: boolean | undefined
  readonly moodValue?: string | undefined
  readonly badgeCount?: number | undefined
  readonly runtime?: CompanionCapsuleRuntime | undefined
  readonly onToggle: () => void
}

const subscribeNoop = (): (() => void) => () => {}
const DEFAULT_EXPRESSION = { silent: false, moodLabel: '' } as const

const VIBE_OPTIONS: readonly { readonly preset: CompanionVibePreset; readonly key: MemoryKey }[] = [
  { preset: 'focus-silent', key: 'capsuleVibeFocusSilent' },
  { preset: 'quiet-companion', key: 'capsuleVibeQuietCompanion' },
  { preset: 'normal-buddy', key: 'capsuleVibeNormalBuddy' },
  { preset: 'chatty-clingy', key: 'capsuleVibeChattyClingy' },
]

const VIBE_DESC_KEYS: Readonly<Record<CompanionVibePreset, MemoryKey>> = {
  'focus-silent': 'capsuleVibeDescFocusSilent',
  'quiet-companion': 'capsuleVibeDescQuietCompanion',
  'normal-buddy': 'capsuleVibeDescNormalBuddy',
  'chatty-clingy': 'capsuleVibeDescChattyClingy',
}

const MEMORY_LENS_OPTIONS: readonly { readonly lens: SessionMemoryLens; readonly key: MemoryKey }[] = [
  { lens: 'full', key: 'capsuleMemoryLensFull' },
  { lens: 'workspace', key: 'capsuleMemoryLensWorkspace' },
  { lens: 'incognito', key: 'capsuleMemoryLensIncognito' },
]

const MEMORY_LENS_DESC_KEYS: Readonly<Record<SessionMemoryLens, MemoryKey>> = {
  full: 'capsuleMemoryLensDescFull',
  workspace: 'capsuleMemoryLensDescWorkspace',
  incognito: 'capsuleMemoryLensDescIncognito',
}

const TEACHING_STYLE_OPTIONS: readonly { readonly style: CompanionTeachingStyle; readonly key: MemoryKey }[] = [
  { style: 'balanced', key: 'heroTeachingStyleBalanced' },
  { style: 'analogy-first', key: 'heroTeachingStyleAnalogy' },
  { style: 'hands-on-lab', key: 'heroTeachingStyleHandsOn' },
  { style: 'concise-direct', key: 'heroTeachingStyleConcise' },
]

const STUDY_INTENT_CHIPS: readonly { readonly id: 'lab' | 'graph' | 'practice'; readonly labelKey: MemoryKey; readonly draftKey: MemoryKey }[] = [
  { id: 'lab', labelKey: 'capsuleIntentLab', draftKey: 'capsuleIntentLabDraft' },
  { id: 'graph', labelKey: 'capsuleIntentGraph', draftKey: 'capsuleIntentGraphDraft' },
  { id: 'practice', labelKey: 'capsuleIntentPractice', draftKey: 'capsuleIntentPracticeDraft' },
]

const DEFAULT_BUDGET: CompanionProactiveBudget = {
  enabled: true,
  vibePreset: 'normal-buddy',
  ambientSightEnabled: false,
  voiceEnabled: true,
  voiceHotkey: 'Alt+Space',
  dailyMaxTurns: 3,
  dailyMaxTokens: 1500,
}

const getDefaultExpression = (): CompanionLiveExpression => DEFAULT_EXPRESSION

/** Props for the compact per-session memory lens switcher {@link SessionMemoryLensBar}. */
export interface SessionMemoryLensBarProps {
  readonly t: TranslateNS<typeof NS>
  readonly sessionId: SessionId
  readonly runtime: CompanionCapsuleRuntime
  readonly onDataMutated?: (() => void) | undefined
  readonly onError?: ((detail: string | null) => void) | undefined
}

/**
 * Render the ephemeral per-session memory mode segmented bar (`懂我 / 仅本项目 / 无痕`).
 * Shared between {@link CompanionCapsuleDeck} and the session Memory Popover opened from the aggregate card.
 * @param props - Translator, target session id, capsule runtime, and optional mutation/error hooks.
 * @returns Compact segmented bar with keyboard arrow navigation and live lens feedback.
 */
export function SessionMemoryLensBar({
  t,
  sessionId,
  runtime,
  onDataMutated,
  onError,
}: SessionMemoryLensBarProps): React.JSX.Element {
  const liveExpr = useSyncExternalStore(
    runtime.subscribeLiveExpression ?? subscribeNoop,
    runtime.getLiveExpression ?? getDefaultExpression,
    getDefaultExpression,
  )
  const [localLens, setLocalLens] = useState<SessionMemoryLens | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const unmountControllerRef = useRef<AbortController | null>(null)
  const lensRefs = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    mountedRef.current = true
    const ctrl = new AbortController()
    unmountControllerRef.current = ctrl
    return () => {
      mountedRef.current = false
      ctrl.abort()
      unmountControllerRef.current = null
    }
  }, [])

  const activeLens: SessionMemoryLens = localLens ?? liveExpr.sessionLens ?? 'full'

  const selectSessionLens = (nextLens: SessionMemoryLens): void => {
    const opController = unmountControllerRef.current
    if (
      runtime.setSessionLens === undefined
      || busy
      || opController === null
      || opController.signal.aborted
      || !mountedRef.current
    ) return
    const previous = localLens
    setLocalLens(nextLens)
    setBusy(true)
    setLocalError(null)
    onError?.(null)
    const setLensFn = runtime.setSessionLens
    void setLensFn(sessionId, nextLens, opController.signal).then(
      () => {
        if (!opController.signal.aborted && mountedRef.current) {
          if (runtime.subscribeLiveExpression !== undefined) setLocalLens(undefined)
          onDataMutated?.()
        }
      },
      (error: unknown) => {
        if (!opController.signal.aborted && mountedRef.current) {
          setLocalLens(previous)
          const detail = formatFriendlyMemoryError(error, t('digestActionFailed'))
          setLocalError(detail)
          onError?.(detail)
        }
      },
    ).finally(() => {
      if (mountedRef.current) setBusy(false)
    })
  }

  const activeLensIndex = Math.max(0, MEMORY_LENS_OPTIONS.findIndex(option => option.lens === activeLens))

  return (
    <div className={css.lensSection} data-avenlo-capsule-memory-lens="">
      <span className={css.studyTitle}>{t('capsuleMemoryLensTitle')}</span>
      <fieldset
        className={css.lensRow}
        aria-label={t('capsuleMemoryLensTitle')}
        data-has-sliding-pill="true"
        style={{ '--seg-index': activeLensIndex, '--seg-count': MEMORY_LENS_OPTIONS.length } as CSSProperties}
      >
        <span className={css.slidingPill} aria-hidden="true" />
        {MEMORY_LENS_OPTIONS.map((option, index) => {
          const active = activeLens === option.lens
          return (
            <button
              key={option.lens}
              ref={(node) => { lensRefs.current[index] = node }}
              type="button"
              className={css.vibePill}
              aria-pressed={active}
              disabled={busy}
              onClick={() => { selectSessionLens(option.lens) }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                event.preventDefault()
                const delta = event.key === 'ArrowRight' ? 1 : -1
                const nextIndex = (index + delta + MEMORY_LENS_OPTIONS.length) % MEMORY_LENS_OPTIONS.length
                lensRefs.current[nextIndex]?.focus()
              }}
            >
              {t(option.key)}
            </button>
          )
        })}
      </fieldset>
      <p className={css.vibeDesc}>{t(MEMORY_LENS_DESC_KEYS[activeLens])}</p>
      {onError === undefined && localError !== null && (
        <p className={css.errorText} role="alert">{localError}</p>
      )}
    </div>
  )
}

/**
 * Render the compact session-header companion pill with breathing dot, name/short state, and pending badge.
 * Full mood and status details live in the `title` tooltip and the expanded popover deck.
 * Preserves `aria-label={t('trigger')}` so existing header button selectors remain 100% compatible.
 * @param props - Trigger state, live expression hooks, and toggle callback.
 * @returns Accessible `<button type="button">` trigger pill.
 */
export function CompanionCapsuleTrigger({
  t,
  triggerRef,
  open,
  busy = false,
  companionName,
  silent,
  moodValue,
  badgeCount = 0,
  runtime,
  onToggle,
}: CompanionCapsuleTriggerProps): React.JSX.Element {
  const liveExpr = useSyncExternalStore(
    runtime?.subscribeLiveExpression ?? subscribeNoop,
    runtime?.getLiveExpression ?? (() => DEFAULT_EXPRESSION),
    () => DEFAULT_EXPRESSION,
  )
  const effectiveSilent = silent ?? liveExpr.silent
  const resolvedName = (companionName ?? '').trim() || t('capsuleCompanionDefault')
  const trimmedMood = (moodValue ?? liveExpr.moodLabel).trim()
  const shortLabel = effectiveSilent
    ? t('capsuleTriggerSilent', { name: resolvedName })
    : resolvedName
  const fullMood = effectiveSilent
    ? t('capsuleMoodSilent')
    : trimmedMood.length > 0
      ? trimmedMood
      : t('capsuleMoodFallback')
  const tooltip = busy ? t('busy') : t('capsuleStatusHeadline', { name: resolvedName, mood: fullMood })
  const totalBadge = badgeCount > 0 ? badgeCount : (liveExpr.pendingCount ?? 0)
  const activeLens = liveExpr.sessionLens ?? 'full'

  return (
    <button
      ref={triggerRef as RefObject<HTMLButtonElement>}
      className={css.capsuleTrigger}
      type="button"
      aria-label={t('trigger')}
      aria-haspopup="dialog"
      aria-expanded={open}
      disabled={busy}
      title={tooltip}
      data-avenlo-companion-capsule={effectiveSilent ? 'silent' : 'alive'}
      data-memory-lens={activeLens !== 'full' ? activeLens : undefined}
      onClick={onToggle}
    >
      <span className={css.breathDot} data-state={effectiveSilent ? 'silent' : 'alive'} aria-hidden="true" />
      <span className={css.moodLabel}>{shortLabel}</span>
      {activeLens !== 'full' && (
        <span className={css.lensTag} data-lens={activeLens}>
          {t(activeLens === 'incognito' ? 'capsuleLensTagIncognito' : 'capsuleLensTagWorkspace')}
        </span>
      )}
      {totalBadge > 0 && (
        <span className={css.countBadge} title={t('capsuleBadgeAria', { count: totalBadge })}>
          {totalBadge > 99 ? '99+' : String(totalBadge)}
        </span>
      )}
    </button>
  )
}

/** Props for the popover quick-control deck {@link CompanionCapsuleDeck}. */
export interface CompanionCapsuleDeckProps {
  readonly t: TranslateNS<typeof NS>
  readonly sessionId?: SessionId | undefined
  readonly companionName?: string | undefined
  readonly moodValue?: string | undefined
  readonly silent?: boolean | undefined
  readonly initialTeachingStyle?: CompanionTeachingStyle | undefined
  readonly pendingDrafts?: readonly MemoryDigestDraftItem[] | undefined
  readonly hidePendingInDigest?: boolean | undefined
  readonly runtime?: CompanionCapsuleRuntime | undefined
  readonly onDataMutated?: (() => void) | undefined
  readonly onOpenStudioFallback?: (() => void) | undefined
  readonly onClosePopover?: (() => void) | undefined
  readonly onModalOpenChange?: ((open: boolean) => void) | undefined
}

/**
 * Render the lightweight popover control deck: 4-tier vibe presets, proactive & L0 0-Token sight switches,
 * daily budget indicator, one-click memory consolidation, nested {@link MemoryDigestCard}, and studio link.
 * @param props - Session context, companion state, pending drafts, and Remote runtime callbacks.
 * @returns Popover quick-control deck section.
 */
export function CompanionCapsuleDeck({
  t,
  sessionId,
  companionName,
  moodValue,
  silent,
  initialTeachingStyle = 'balanced',
  pendingDrafts = [],
  hidePendingInDigest = false,
  runtime,
  onDataMutated,
  onOpenStudioFallback,
  onClosePopover,
  onModalOpenChange,
}: CompanionCapsuleDeckProps): React.JSX.Element {
  const controlId = useId()
  const [budget, setBudget] = useState<CompanionProactiveBudget>(() => ({
    ...DEFAULT_BUDGET,
    ...(silent === true ? { vibePreset: 'focus-silent' as const } : {}),
  }))
  const [teachingStyle, setTeachingStyle] = useState<CompanionTeachingStyle>(initialTeachingStyle)
  const [teachingStyleBusy, setTeachingStyleBusy] = useState(false)
  const [cueInfo, setCueInfo] = useState<MemoryDigestCueInfo | undefined>(undefined)
  const [dueStudyReviews, setDueStudyReviews] = useState<readonly MemoryDueStudyReviewItem[]>([])
  const [dueStudyCount, setDueStudyCount] = useState(0)
  const [studyReviewOpen, setStudyReviewOpen] = useState(false)
  const [committedItems, setCommittedItems] = useState<readonly MemoryDigestCommittedItem[]>([])
  const [extraDrafts, setExtraDrafts] = useState<readonly MemoryDigestDraftItem[]>([])
  const [skippedReason, setSkippedReason] = useState<string | undefined>(undefined)
  const [deckBusy, setDeckBusy] = useState(false)
  const [consolidating, setConsolidating] = useState(false)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const unmountControllerRef = useRef<AbortController | null>(null)
  const pendingDeckOpRef = useRef(false)
  const pendingTeachingOpRef = useRef(false)
  const mutationSeqRef = useRef(0)
  const teachingSeqRef = useRef(0)
  const vibeRefs = useRef<(HTMLButtonElement | null)[]>([])
  const teachingRefs = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    mountedRef.current = true
    const ctrl = new AbortController()
    unmountControllerRef.current = ctrl
    return () => {
      mountedRef.current = false
      ctrl.abort()
      unmountControllerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStyleChanged = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      const next = detail !== null && typeof detail === 'object' && 'style' in detail
        ? Reflect.get(detail, 'style')
        : undefined
      if (!isCompanionTeachingStyle(next)) return
      teachingSeqRef.current += 1
      setTeachingStyle(next)
    }
    window.addEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    return () => {
      window.removeEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }
  }, [])

  useEffect(() => {
    const fetchController = new AbortController()
    const seqAtStart = mutationSeqRef.current
    const teachingSeqAtStart = teachingSeqRef.current
    if (runtime?.readCapsuleStatus !== undefined) {
      void runtime.readCapsuleStatus(sessionId, fetchController.signal)
        .then((snapshot) => {
          if (fetchController.signal.aborted || !mountedRef.current || mutationSeqRef.current !== seqAtStart) return
          if (snapshot.cueStatus !== undefined) setCueInfo(snapshot.cueStatus)
          if (typeof snapshot.dueStudyReviewCount === 'number' && Number.isFinite(snapshot.dueStudyReviewCount)) {
            setDueStudyCount(Math.max(0, Math.floor(snapshot.dueStudyReviewCount)))
          }
          if (snapshot.proactive !== undefined) {
            setBudget(prev => ({
              ...prev,
              ...snapshot.proactive,
              ...(silent === true
                ? { vibePreset: 'focus-silent' as const }
                : {}),
            }))
          }
          if (
            snapshot.teachingStyle !== undefined
            && isCompanionTeachingStyle(snapshot.teachingStyle)
            && teachingSeqRef.current === teachingSeqAtStart
          ) {
            setTeachingStyle(snapshot.teachingStyle)
          }
        })
        .catch(() => {
          // Optional status hydration degrades gracefully when companion/pet/observation remotes are absent.
        })
    }
    if (runtime?.listDueStudyReviews !== undefined) {
      void runtime.listDueStudyReviews(sessionId, fetchController.signal)
        .then((items) => {
          if (fetchController.signal.aborted || !mountedRef.current) return
          setDueStudyReviews(items)
          setDueStudyCount(items.length)
        })
        .catch(() => {
          // Optional study review queue degrades silently when unsupported.
        })
    }
    return () => {
      fetchController.abort()
    }
  }, [runtime, sessionId, silent])

  const runDeckOperation = async (work: (signal: AbortSignal) => Promise<void>, isConsolidate = false): Promise<void> => {
    const opController = unmountControllerRef.current
    if (pendingDeckOpRef.current || deckBusy || opController === null || opController.signal.aborted || !mountedRef.current) return
    pendingDeckOpRef.current = true
    mutationSeqRef.current += 1
    setDeckBusy(true)
    if (isConsolidate) setConsolidating(true)
    setErrorDetail(null)
    const isMounted = (): boolean => mountedRef.current
    const isOpAborted = (): boolean => opController.signal.aborted
    try {
      await work(opController.signal)
    } catch (error) {
      if (isMounted() && !isOpAborted()) {
        setErrorDetail(formatFriendlyMemoryError(error, t('digestActionFailed')))
      }
    } finally {
      pendingDeckOpRef.current = false
      if (isMounted()) {
        setDeckBusy(false)
        if (isConsolidate) setConsolidating(false)
      }
    }
  }

  const selectVibe = (preset: CompanionVibePreset): void => {
    void runDeckOperation(async (signal) => {
      let nextPatch: Partial<CompanionProactiveBudget> | void
      if (runtime?.setProactiveSettings !== undefined) {
        nextPatch = await runtime.setProactiveSettings({ vibePreset: preset }, signal)
      } else if (runtime?.setVibePreset !== undefined) {
        await runtime.setVibePreset(preset, signal)
      }
      if (!mountedRef.current || signal.aborted) return
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        vibePreset: preset,
      }))
      onDataMutated?.()
    })
  }

  const toggleProactive = (): void => {
    if (silent === true || budget.vibePreset === 'focus-silent') return
    const nextEnabled = !budget.enabled
    void runDeckOperation(async (signal) => {
      const nextPatch = runtime?.setProactiveSettings !== undefined
        ? await runtime.setProactiveSettings({ enabled: nextEnabled, vibePreset: budget.vibePreset }, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        enabled: nextPatch?.enabled ?? nextEnabled,
      }))
      onDataMutated?.()
    })
  }

  const toggleVoiceEnabled = (): void => {
    if (silent === true || budget.vibePreset === 'focus-silent') return
    const nextVoice = !(budget.voiceEnabled ?? true)
    void runDeckOperation(async (signal) => {
      const nextPatch = runtime?.setProactiveSettings !== undefined
        ? await runtime.setProactiveSettings({ voiceEnabled: nextVoice }, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        voiceEnabled: nextPatch?.voiceEnabled ?? nextVoice,
      }))
      onDataMutated?.()
    })
  }

  const handleConsolidateNow = (): void => {
    if (sessionId === undefined || runtime?.consolidateNow === undefined) return
    const consolidateNow = runtime.consolidateNow
    void runDeckOperation(async (signal) => {
      const isActive = () => mountedRef.current && !signal.aborted
      const nowIso = new Date().toISOString()
      const outcome = await consolidateNow(sessionId, 'manual', signal)
      if (!isActive()) return
      setCommittedItems(outcome.committed.map(item => ({
        id: item.id,
        text: item.text,
        summarizedAt: nowIso,
        sourceRefs: item.sourceRefs,
      })))
      setExtraDrafts(outcome.drafts.map(item => ({
        id: item.id,
        text: item.text,
        createdAt: nowIso,
        reason: item.reason,
      })))
      setSkippedReason(outcome.skippedReason)
      const hasOutput = outcome.committed.length > 0 || outcome.drafts.length > 0
      const skippedWithoutOutput = outcome.skippedReason !== undefined && !hasOutput
      if (!skippedWithoutOutput) {
        setCueInfo(prev => (prev === undefined ? undefined : { ...prev, count: 0, shouldPrompt: false }))
      } else if (runtime.readCapsuleStatus !== undefined) {
        try {
          const refreshed = await runtime.readCapsuleStatus(sessionId, signal)
          if (isActive() && refreshed.cueStatus !== undefined) {
            setCueInfo(refreshed.cueStatus)
          }
        } catch {
          // 跳过整理且可选状态刷新失败时保留原 cueInfo，避免误清零待整理线索数。
        }
      }
      onDataMutated?.()
    }, true)
  }

  const handleStudioClick = (): void => {
    const navigated = runtime?.openStudio?.() ?? false
    if (navigated) {
      onClosePopover?.()
      return
    }
    onOpenStudioFallback?.()
  }

  const selectTeachingStyle = (nextStyle: CompanionTeachingStyle): void => {
    const opController = unmountControllerRef.current
    if (pendingTeachingOpRef.current || opController === null || opController.signal.aborted || !mountedRef.current) return
    pendingTeachingOpRef.current = true
    teachingSeqRef.current += 1
    setTeachingStyleBusy(true)
    const signal = opController.signal
    void (async () => {
      try {
        if (runtime?.setTeachingStyle !== undefined) {
          await runtime.setTeachingStyle(nextStyle, signal)
        }
        if (!mountedRef.current || signal.aborted) return
        setTeachingStyle(nextStyle)
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(COMPANION_TEACHING_STYLE_CHANGED_EVENT, {
            detail: { style: nextStyle },
          }))
        }
        onDataMutated?.()
      } catch {
        // 教学风格快切失败时静默降级，不中断胶囊面板交互。
      } finally {
        pendingTeachingOpRef.current = false
        if (mountedRef.current) {
          setTeachingStyleBusy(false)
        }
      }
    })()
  }

  const canPrefillIntent = sessionId !== undefined && runtime?.prefillSessionDraft !== undefined

  const triggerStudyIntent = (draftKey: MemoryKey): void => {
    if (sessionId === undefined || runtime?.prefillSessionDraft === undefined) return
    const result = runtime.prefillSessionDraft(sessionId, t(draftKey))
    const finish = (applied: boolean): void => {
      if (applied && mountedRef.current) {
        onClosePopover?.()
      }
    }
    if (typeof result === 'boolean') {
      finish(result)
      return
    }
    void Promise.resolve(result)
      .then(finish)
      .catch(() => {})
  }

  const knownPendingIds = new Set(pendingDrafts.map(item => item.id))
  const uniqueExtraDrafts = extraDrafts.filter(item => !knownPendingIds.has(item.id))
  const visibleDigestDrafts = hidePendingInDigest
    ? uniqueExtraDrafts
    : [...uniqueExtraDrafts, ...pendingDrafts]
  const showDigestCard = !hidePendingInDigest
    || committedItems.length > 0
    || uniqueExtraDrafts.length > 0
    || skippedReason !== undefined
    || (cueInfo !== undefined && (cueInfo.count > 0 || (cueInfo.lastDreamDay ?? '').trim() !== ''))

  const effectiveSilent = silent === true || budget.vibePreset === 'focus-silent'
  const displayVibePreset: CompanionVibePreset = effectiveSilent ? 'focus-silent' : budget.vibePreset
  const proactiveChecked = !effectiveSilent && budget.enabled
  const voiceChecked = !effectiveSilent && (budget.voiceEnabled ?? true)
  const resolvedName = (companionName ?? '').trim() || t('capsuleCompanionDefault')
  const resolvedMood = effectiveSilent
    ? t('capsuleMoodSilent')
    : (moodValue ?? '').trim() || t('capsuleMoodFallback')

  const activeVibeIndex = Math.max(0, VIBE_OPTIONS.findIndex(option => option.preset === displayVibePreset))
  const activeTeachingIndex = Math.max(0, TEACHING_STYLE_OPTIONS.findIndex(option => option.style === teachingStyle))

  return (
    <section className={css.deck} aria-label={t('capsuleTitle')} data-avenlo-companion-deck="">
      <div className={css.deckHeader}>
        <div className={css.statusCluster}>
          <span className={css.breathDot} data-state={effectiveSilent ? 'silent' : 'alive'} aria-hidden="true" />
          <span className={css.companionName}>
            {t('capsuleStatusHeadline', { name: resolvedName, mood: resolvedMood })}
          </span>
        </div>
        <button
          type="button"
          className={css.studioBtn}
          title={t('capsuleOpenStudioHint')}
          onClick={handleStudioClick}
        >
          {t('capsuleOpenStudio')}
        </button>
      </div>

      <fieldset
        className={css.vibeRow}
        aria-label={t('capsuleVibeGroup')}
        data-has-sliding-pill="true"
        style={{ '--seg-index': activeVibeIndex, '--seg-count': VIBE_OPTIONS.length } as CSSProperties}
      >
        <span className={css.slidingPill} aria-hidden="true" />
        {VIBE_OPTIONS.map((option, index) => {
          const active = displayVibePreset === option.preset
          return (
            <button
              key={option.preset}
              ref={(node) => { vibeRefs.current[index] = node }}
              type="button"
              className={css.vibePill}
              aria-pressed={active}
              disabled={deckBusy}
              onClick={() => { selectVibe(option.preset) }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                event.preventDefault()
                const delta = event.key === 'ArrowRight' ? 1 : -1
                const nextIndex = (index + delta + VIBE_OPTIONS.length) % VIBE_OPTIONS.length
                vibeRefs.current[nextIndex]?.focus()
              }}
            >
              {t(option.key)}
            </button>
          )
        })}
      </fieldset>
      <p className={css.vibeDesc} data-avenlo-vibe-desc="">{t(VIBE_DESC_KEYS[displayVibePreset])}</p>

      <div className={css.toggleStack}>
        <div className={css.toggleRow}>
          <div className={css.toggleCopy}>
            <span id={`${controlId}-proactive-label`} className={css.toggleTitle}>
              {t('capsuleProactiveToggle')}
            </span>
            <small className={css.toggleHint}>{t('capsuleProactiveHint')}</small>
          </div>
          <button
            type="button"
            role="switch"
            className={css.switchBtn}
            aria-checked={proactiveChecked}
            aria-labelledby={`${controlId}-proactive-label`}
            disabled={deckBusy || effectiveSilent}
            onClick={toggleProactive}
          >
            <span className={css.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <div className={css.toggleRow}>
          <div className={css.toggleCopy}>
            <span id={`${controlId}-voice-label`} className={css.toggleTitle}>
              {t('capsuleVoiceToggle')}
            </span>
            <small className={css.toggleHint}>{t('capsuleVoiceHint')}</small>
          </div>
          <button
            type="button"
            role="switch"
            className={css.switchBtn}
            aria-checked={voiceChecked}
            aria-labelledby={`${controlId}-voice-label`}
            disabled={deckBusy || effectiveSilent}
            onClick={toggleVoiceEnabled}
          >
            <span className={css.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </div>

      {sessionId !== undefined && runtime?.setSessionLens !== undefined && (
        <SessionMemoryLensBar
          t={t}
          sessionId={sessionId}
          runtime={runtime}
          onDataMutated={onDataMutated}
          onError={setErrorDetail}
        />
      )}

      <details className={css.studyDisclosure} data-avenlo-capsule-study="">
        <summary className={css.studyDisclosureSummary}>
          <span className={css.studyTitle}>{t('capsuleStudyDisclosureTitle')}</span>
        </summary>
        <div className={css.studyDisclosureBody}>
          <fieldset
            className={css.vibeRow}
            aria-label={t('heroTeachingStyleGroup')}
            data-avenlo-capsule-teaching-style=""
            data-has-sliding-pill="true"
            style={{ '--seg-index': activeTeachingIndex, '--seg-count': TEACHING_STYLE_OPTIONS.length } as CSSProperties}
          >
            <span className={css.slidingPill} aria-hidden="true" />
            {TEACHING_STYLE_OPTIONS.map((option, index) => {
              const active = teachingStyle === option.style
              return (
                <button
                  key={option.style}
                  ref={(node) => { teachingRefs.current[index] = node }}
                  type="button"
                  className={css.vibePill}
                  aria-pressed={active}
                  disabled={teachingStyleBusy}
                  onClick={() => { selectTeachingStyle(option.style) }}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                    event.preventDefault()
                    const delta = event.key === 'ArrowRight' ? 1 : -1
                    const nextIndex = (index + delta + TEACHING_STYLE_OPTIONS.length) % TEACHING_STYLE_OPTIONS.length
                    teachingRefs.current[nextIndex]?.focus()
                  }}
                >
                  {t(option.key)}
                </button>
              )
            })}
          </fieldset>
          <fieldset className={css.intentChipRow} aria-label={t('capsuleIntentGroupAria')} data-avenlo-capsule-study-intents="">
            {STUDY_INTENT_CHIPS.map(chip => (
              <button
                key={chip.id}
                type="button"
                className={css.intentChip}
                disabled={!canPrefillIntent}
                title={canPrefillIntent ? undefined : t('heroLearningNeedSession')}
                onClick={() => { triggerStudyIntent(chip.draftKey) }}
              >
                {t(chip.labelKey)}
              </button>
            ))}
          </fieldset>
        </div>
      </details>

      <div className={css.budgetRow}>
        <div className={css.consolidateCluster}>
          {dueStudyCount > 0 && runtime?.recordStudyReview !== undefined && (
            <button
              type="button"
              className={css.studyReviewPillBtn}
              disabled={deckBusy}
              onClick={() => {
                setStudyReviewOpen(true)
                onModalOpenChange?.(true)
              }}
              data-avenlo-capsule-study-review=""
            >
              {t('studyReviewEntryBtn', { count: dueStudyCount })}
            </button>
          )}
          {cueInfo !== undefined && cueInfo.count > 0 && (
            <span className={css.cuePill}>{t('capsuleCueBadge', { count: cueInfo.count })}</span>
          )}
          <button
            type="button"
            className={css.consolidateBtn}
            disabled={deckBusy || sessionId === undefined || runtime?.consolidateNow === undefined}
            onClick={handleConsolidateNow}
          >
            {t(consolidating ? 'capsuleConsolidatingBtn' : 'capsuleConsolidateBtn')}
          </button>
        </div>
      </div>

      {errorDetail !== null && (
        <div className={css.errorBanner} role="alert">
          <span>{errorDetail}</span>
          <button type="button" className={css.errorDismissBtn} onClick={() => { setErrorDetail(null) }}>
            {t('close')}
          </button>
        </div>
      )}

      {showDigestCard && (
        <MemoryDigestCard
          t={t}
          cueInfo={cueInfo}
          committedItems={committedItems}
          draftItems={visibleDigestDrafts}
          skippedReason={skippedReason}
          busy={deckBusy}
          {...(runtime?.dismissCuePrompt === undefined ? {} : {
            onDismissCue: async () => {
              const signal = unmountControllerRef.current?.signal ?? new AbortController().signal
              await runtime.dismissCuePrompt?.(sessionId, signal)
              if (!mountedRef.current || signal.aborted) return
              setCueInfo(prev => (prev === undefined ? undefined : { ...prev, shouldPrompt: false }))
            },
          })}
          {...(runtime?.approveDraft === undefined ? {} : {
            onApproveDraft: async (id) => {
              const signal = unmountControllerRef.current?.signal ?? new AbortController().signal
              await runtime.approveDraft?.(id, signal)
              if (!mountedRef.current || signal.aborted) return
              setExtraDrafts(prev => prev.filter(item => item.id !== id))
              onDataMutated?.()
            },
          })}
          {...(runtime?.rejectDraft === undefined ? {} : {
            onRejectDraft: async (id) => {
              const signal = unmountControllerRef.current?.signal ?? new AbortController().signal
              await runtime.rejectDraft?.(id, signal)
              if (!mountedRef.current || signal.aborted) return
              setExtraDrafts(prev => prev.filter(item => item.id !== id))
              onDataMutated?.()
            },
          })}
          {...(runtime?.revertMemoryWrite === undefined ? {} : {
            onUndoCommitted: async (id) => {
              const signal = unmountControllerRef.current?.signal ?? new AbortController().signal
              await runtime.revertMemoryWrite?.(id, signal)
              if (!mountedRef.current || signal.aborted) return
              onDataMutated?.()
            },
          })}
        />
      )}
      {runtime?.recordStudyReview !== undefined && (
        <StudyReviewModal
          open={studyReviewOpen}
          t={t}
          items={dueStudyReviews}
          onRate={async (id, rating, signal) => {
            const rateFn = runtime.recordStudyReview
            if (rateFn === undefined) return {}
            const res = await rateFn(sessionId, id, rating, signal)
            if (!signal.aborted && mountedRef.current) {
              setDueStudyReviews(prev => prev.filter(item => item.record.id !== id))
              setDueStudyCount(prev => Math.max(0, prev - 1))
              onDataMutated?.()
            }
            return res
          }}
          onCompleted={() => {
            if (mountedRef.current) {
              setDueStudyReviews([])
              setDueStudyCount(0)
              onDataMutated?.()
            }
          }}
          onClose={() => {
            setStudyReviewOpen(false)
            onModalOpenChange?.(false)
          }}
        />
      )}
    </section>
  )
}

/** Props for standalone {@link CompanionCapsule} usage. */
export interface CompanionCapsuleProps {
  readonly t: TranslateNS<typeof NS>
  readonly sessionId?: SessionId | undefined
  readonly companionName?: string | undefined
  readonly moodValue?: string | undefined
  readonly silent?: boolean | undefined
  readonly initialTeachingStyle?: CompanionTeachingStyle | undefined
  readonly pendingDrafts?: readonly MemoryDigestDraftItem[] | undefined
  readonly cueCount?: number | undefined
  readonly runtime?: CompanionCapsuleRuntime | undefined
  readonly onDataMutated?: (() => void) | undefined
}

/**
 * Standalone session-header companion life-status capsule combining {@link CompanionCapsuleTrigger}
 * and a portal-anchored {@link CompanionCapsuleDeck} popover.
 * @param props - Localized dictionary, companion state, pending drafts, and Remote runtime actions.
 * @returns Header capsule trigger and portal popover.
 */
export function CompanionCapsule({
  t,
  sessionId,
  companionName,
  moodValue,
  silent,
  initialTeachingStyle,
  pendingDrafts = [],
  cueCount = 0,
  runtime,
  onDataMutated,
}: CompanionCapsuleProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const position = useAnchoredPosition({ open, anchorRef: triggerRef, panelRef, side: 'bottom', gap: 6, margin: 16 })
  useDismissOnOutsidePointer(rootRef, open && !modalOpen, setOpen, panelRef)

  useEffect(() => {
    if (!open) return
    panelRef.current?.focus()
    const node = panelRef.current
    if (node === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposing(event)) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    node.addEventListener('keydown', onKeyDown)
    return () => { node.removeEventListener('keydown', onKeyDown) }
  }, [open])

  const hiddenStyle: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
  const badgeCount = pendingDrafts.length + cueCount

  return (
    <div ref={rootRef} className={css.root}>
      <CompanionCapsuleTrigger
        t={t}
        triggerRef={triggerRef}
        open={open}
        companionName={companionName}
        silent={silent}
        moodValue={moodValue}
        badgeCount={badgeCount}
        runtime={runtime}
        onToggle={() => { setOpen(prev => !prev) }}
      />
      {open && createPortal(
        <div
          ref={panelRef}
          className={css.popover}
          role="dialog"
          aria-label={t('capsuleTitle')}
          tabIndex={-1}
          style={position ?? hiddenStyle}
        >
          <CompanionCapsuleDeck
            t={t}
            sessionId={sessionId}
            companionName={companionName}
            moodValue={moodValue}
            silent={silent}
            initialTeachingStyle={initialTeachingStyle}
            pendingDrafts={pendingDrafts}
            runtime={runtime}
            onDataMutated={onDataMutated}
            onClosePopover={() => { setOpen(false); triggerRef.current?.focus() }}
            onModalOpenChange={setModalOpen}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}
