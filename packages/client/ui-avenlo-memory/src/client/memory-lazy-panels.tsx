/**
 * React.lazy code-split wrappers for secondary memory, companion, QQ, and token-usage panels.
 * Keeps initial `client.js` lean by deferring heavy tabs and modals until first visit.
 */
import type React from 'react'
import { lazy, Suspense, type ComponentProps } from 'react'
import type { CompanionLifeHero } from './CompanionLifeHero.tsx'
import type { CompanionLifestyle } from './CompanionLifestyle.tsx'
import type { CompanionPromises } from './CompanionPromises.tsx'
import type { CompanionSettings } from './CompanionSettings.tsx'
import type { MemoryHealthPanel } from './MemoryHealthPanel.tsx'
import type { MemoryHistoryTabPanel } from './MemoryHistoryTabPanel.tsx'
import type { MemoryProspectivePanel } from './MemoryProspectivePanel.tsx'
import type { MemorySettingsPage } from './MemorySettingsPage.tsx'
import type { PersonalTodos } from './PersonalTodos.tsx'
import type { StudyReviewModal } from './StudyReviewModal.tsx'
import type { QqCompanionPane } from './qq/QqCompanionPane.tsx'
import type { TokenUsagePage } from './usage/TokenUsagePage.tsx'
import type { StudyWorkbenchPageProps } from './contract/study-contract.ts'
import css from './MemoryEntry.module.css'

const PANEL_LOADERS = {
  qq: () => import('./qq/QqCompanionPane.tsx').then(m => ({ default: m.QqCompanionPane })),
  tokenUsage: () => import('./usage/TokenUsagePage.tsx').then(m => ({ default: m.TokenUsagePage })),
  studyWorkbench: () => import('./study/StudyWorkbenchPage.tsx').then(m => ({ default: m.StudyWorkbenchPage })),
  memorySettings: () => import('./MemorySettingsPage.tsx').then(m => ({ default: m.MemorySettingsPage })),
  companionLifestyle: () => import('./CompanionLifestyle.tsx').then(m => ({ default: m.CompanionLifestyle })),
  companionLifeHero: () => import('./CompanionLifeHero.tsx').then(m => ({ default: m.CompanionLifeHero })),
  companionSettings: () => import('./CompanionSettings.tsx').then(m => ({ default: m.CompanionSettings })),
  memoryHealth: () => import('./MemoryHealthPanel.tsx').then(m => ({ default: m.MemoryHealthPanel })),
  memoryHistory: () => import('./MemoryHistoryTabPanel.tsx').then(m => ({ default: m.MemoryHistoryTabPanel })),
  personalTodos: () => import('./PersonalTodos.tsx').then(m => ({ default: m.PersonalTodos })),
  companionPromises: () => import('./CompanionPromises.tsx').then(m => ({ default: m.CompanionPromises })),
  studyReview: () => import('./StudyReviewModal.tsx').then(m => ({ default: m.StudyReviewModal })),
  memoryProspective: () => import('./MemoryProspectivePanel.tsx').then(m => ({ default: m.MemoryProspectivePanel })),
} as const

/** Identifier for a code-split secondary memory or companion panel. */
export type LazyMemoryPanelKey = keyof typeof PANEL_LOADERS

const preloadedPanels = new Map<LazyMemoryPanelKey, Promise<unknown>>()

/**
 * Preload a specific lazy memory/companion chunk so tab switches resolve immediately.
 * Safe to invoke multiple times; concurrent calls share the same import promise.
 */
export function preloadMemoryLazyPanel(panel: LazyMemoryPanelKey): Promise<unknown> {
  const existing = preloadedPanels.get(panel)
  if (existing !== undefined) return existing
  const pending = PANEL_LOADERS[panel]().catch((error: unknown) => {
    if (preloadedPanels.get(panel) === pending) {
      preloadedPanels.delete(panel)
    }
    console.warn('[ui-avenlo-memory] panel preload failed:', panel, error)
  })
  preloadedPanels.set(panel, pending)
  return pending
}

/** Prewarm primary companion/memory tab chunks in the background. */
export function preloadMemoryTabPanels(): void {
  const tabKeys: readonly LazyMemoryPanelKey[] = [
    'companionLifeHero',
    'companionLifestyle',
    'companionSettings',
    'memoryHistory',
    'memoryHealth',
    'personalTodos',
    'companionPromises',
  ]
  for (const key of tabKeys) {
    void preloadMemoryLazyPanel(key)
  }
}

type LazySkeletonVariant = 'page' | 'hero' | 'modal' | 'todos'

/** Tokenized lightweight placeholder rendered while a lazy memory/companion chunk loads. */
export function MemoryLazyFallback({
  variant = 'page',
  loadingLabel,
}: {
  readonly variant?: LazySkeletonVariant
  readonly loadingLabel?: string | undefined
}): React.JSX.Element {
  if (variant === 'todos') {
    return (
      <div
        className={`${css.lazySkeleton} ${css.lazySkeletonTodos}`}
        role="status"
        aria-busy="true"
        data-memory-lazy-skeleton="todos"
      >
        {loadingLabel !== undefined && loadingLabel.length > 0 && (
          <span className={css.lazySkeletonCaption}>{loadingLabel}</span>
        )}
        <div className={css.lazySkeletonComposer} aria-hidden="true" />
        <div className={css.lazySkeletonRows} aria-hidden="true">
          <div className={css.lazySkeletonRow}>
            <span className={css.lazySkeletonDot} />
            <span className={`${css.lazySkeletonBar} ${css.lazySkeletonRowWide}`} />
          </div>
          <div className={css.lazySkeletonRow}>
            <span className={css.lazySkeletonDot} />
            <span className={`${css.lazySkeletonBar} ${css.lazySkeletonRowMid}`} />
          </div>
          <div className={css.lazySkeletonRow}>
            <span className={css.lazySkeletonDot} />
            <span className={`${css.lazySkeletonBar} ${css.lazySkeletonRowShort}`} />
          </div>
        </div>
      </div>
    )
  }
  const variantClass = variant === 'hero'
    ? css.lazySkeletonHero
    : variant === 'modal'
      ? css.lazySkeletonModal
      : undefined
  const className = variantClass !== undefined ? `${css.lazySkeleton} ${variantClass}` : css.lazySkeleton
  return (
    <div className={className} role="status" aria-busy="true" data-memory-lazy-skeleton={variant}>
      <div className={`${css.lazySkeletonBar} ${css.lazySkeletonTitle}`} aria-hidden="true" />
      <div className={`${css.lazySkeletonBar} ${css.lazySkeletonLine}`} aria-hidden="true" />
      <div className={`${css.lazySkeletonBar} ${css.lazySkeletonShort}`} aria-hidden="true" />
    </div>
  )
}

const QqCompanionPaneLazy = lazy(PANEL_LOADERS.qq)
const TokenUsagePageLazy = lazy(PANEL_LOADERS.tokenUsage)
const StudyWorkbenchPageLazy = lazy(PANEL_LOADERS.studyWorkbench)
const MemorySettingsPageLazy = lazy(PANEL_LOADERS.memorySettings)
const CompanionLifestyleLazy = lazy(PANEL_LOADERS.companionLifestyle)
const CompanionLifeHeroLazy = lazy(PANEL_LOADERS.companionLifeHero)
const CompanionSettingsLazy = lazy(PANEL_LOADERS.companionSettings)
const MemoryHealthPanelLazy = lazy(PANEL_LOADERS.memoryHealth)
const MemoryHistoryTabPanelLazy = lazy(PANEL_LOADERS.memoryHistory)
const PersonalTodosLazy = lazy(PANEL_LOADERS.personalTodos)
const CompanionPromisesLazy = lazy(PANEL_LOADERS.companionPromises)
const StudyReviewModalLazy = lazy(PANEL_LOADERS.studyReview)
const MemoryProspectivePanelLazy = lazy(PANEL_LOADERS.memoryProspective)

/** Lazy-loaded wrapper for {@link QqCompanionPane}. */
export function LazyQqCompanionPane(props: ComponentProps<typeof QqCompanionPane>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><QqCompanionPaneLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link TokenUsagePage}. */
export function LazyTokenUsagePage(props: ComponentProps<typeof TokenUsagePage>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><TokenUsagePageLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for `StudyWorkbenchPage`. */
export function LazyStudyWorkbenchPage(props: StudyWorkbenchPageProps): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><StudyWorkbenchPageLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemorySettingsPage}. */
export function LazyMemorySettingsPage(props: ComponentProps<typeof MemorySettingsPage>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><MemorySettingsPageLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionLifestyle}. */
export function LazyCompanionLifestyle(props: ComponentProps<typeof CompanionLifestyle>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><CompanionLifestyleLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionLifeHero}. */
export function LazyCompanionLifeHero(props: ComponentProps<typeof CompanionLifeHero>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="hero" />}><CompanionLifeHeroLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionSettings}. */
export function LazyCompanionSettings(props: ComponentProps<typeof CompanionSettings>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><CompanionSettingsLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryHealthPanel}. */
export function LazyMemoryHealthPanel(props: ComponentProps<typeof MemoryHealthPanel>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><MemoryHealthPanelLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryHistoryTabPanel}. */
export function LazyMemoryHistoryTabPanel(props: ComponentProps<typeof MemoryHistoryTabPanel>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><MemoryHistoryTabPanelLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link PersonalTodos}. */
export function LazyPersonalTodos(props: ComponentProps<typeof PersonalTodos>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="todos" loadingLabel={props.t('loading')} />}><PersonalTodosLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionPromises}. */
export function LazyCompanionPromises(props: ComponentProps<typeof CompanionPromises>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="todos" loadingLabel={props.t('loading')} />}><CompanionPromisesLazy {...props} /></Suspense>
}

/** Unified Suspense wrapper for the personal to-dos tab so initial load shows one structural skeleton. */
export function LazyTodosTabPanels({
  todosProps,
  promisesProps,
}: {
  readonly todosProps: ComponentProps<typeof PersonalTodos>
  readonly promisesProps: ComponentProps<typeof CompanionPromises>
}): React.JSX.Element {
  return (
    <Suspense fallback={<MemoryLazyFallback variant="todos" loadingLabel={todosProps.t('loading')} />}>
      <PersonalTodosLazy {...todosProps} />
      <CompanionPromisesLazy {...promisesProps} />
    </Suspense>
  )
}

/** Lazy-loaded wrapper for {@link StudyReviewModal}. */
export function LazyStudyReviewModal(props: ComponentProps<typeof StudyReviewModal>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="modal" />}><StudyReviewModalLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryProspectivePanel}. */
export function LazyMemoryProspectivePanel(props: ComponentProps<typeof MemoryProspectivePanel>): React.JSX.Element {
  return <Suspense fallback={<MemoryLazyFallback variant="page" />}><MemoryProspectivePanelLazy {...props} /></Suspense>
}
