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

const QqCompanionPaneLazy = lazy(() => import('./qq/QqCompanionPane.tsx').then(m => ({ default: m.QqCompanionPane })))
const TokenUsagePageLazy = lazy(() => import('./usage/TokenUsagePage.tsx').then(m => ({ default: m.TokenUsagePage })))
const MemorySettingsPageLazy = lazy(() => import('./MemorySettingsPage.tsx').then(m => ({ default: m.MemorySettingsPage })))
const CompanionLifestyleLazy = lazy(() => import('./CompanionLifestyle.tsx').then(m => ({ default: m.CompanionLifestyle })))
const CompanionLifeHeroLazy = lazy(() => import('./CompanionLifeHero.tsx').then(m => ({ default: m.CompanionLifeHero })))
const CompanionSettingsLazy = lazy(() => import('./CompanionSettings.tsx').then(m => ({ default: m.CompanionSettings })))
const MemoryHealthPanelLazy = lazy(() => import('./MemoryHealthPanel.tsx').then(m => ({ default: m.MemoryHealthPanel })))
const MemoryHistoryTabPanelLazy = lazy(() => import('./MemoryHistoryTabPanel.tsx').then(m => ({ default: m.MemoryHistoryTabPanel })))
const PersonalTodosLazy = lazy(() => import('./PersonalTodos.tsx').then(m => ({ default: m.PersonalTodos })))
const CompanionPromisesLazy = lazy(() => import('./CompanionPromises.tsx').then(m => ({ default: m.CompanionPromises })))
const StudyReviewModalLazy = lazy(() => import('./StudyReviewModal.tsx').then(m => ({ default: m.StudyReviewModal })))
const MemoryProspectivePanelLazy = lazy(() => import('./MemoryProspectivePanel.tsx').then(m => ({ default: m.MemoryProspectivePanel })))

/** Lazy-loaded wrapper for {@link QqCompanionPane}. */
export function LazyQqCompanionPane(props: ComponentProps<typeof QqCompanionPane>): React.JSX.Element {
  return <Suspense fallback={null}><QqCompanionPaneLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link TokenUsagePage}. */
export function LazyTokenUsagePage(props: ComponentProps<typeof TokenUsagePage>): React.JSX.Element {
  return <Suspense fallback={null}><TokenUsagePageLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemorySettingsPage}. */
export function LazyMemorySettingsPage(props: ComponentProps<typeof MemorySettingsPage>): React.JSX.Element {
  return <Suspense fallback={null}><MemorySettingsPageLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionLifestyle}. */
export function LazyCompanionLifestyle(props: ComponentProps<typeof CompanionLifestyle>): React.JSX.Element {
  return <Suspense fallback={null}><CompanionLifestyleLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionLifeHero}. */
export function LazyCompanionLifeHero(props: ComponentProps<typeof CompanionLifeHero>): React.JSX.Element {
  return <Suspense fallback={null}><CompanionLifeHeroLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionSettings}. */
export function LazyCompanionSettings(props: ComponentProps<typeof CompanionSettings>): React.JSX.Element {
  return <Suspense fallback={null}><CompanionSettingsLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryHealthPanel}. */
export function LazyMemoryHealthPanel(props: ComponentProps<typeof MemoryHealthPanel>): React.JSX.Element {
  return <Suspense fallback={null}><MemoryHealthPanelLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryHistoryTabPanel}. */
export function LazyMemoryHistoryTabPanel(props: ComponentProps<typeof MemoryHistoryTabPanel>): React.JSX.Element {
  return <Suspense fallback={null}><MemoryHistoryTabPanelLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link PersonalTodos}. */
export function LazyPersonalTodos(props: ComponentProps<typeof PersonalTodos>): React.JSX.Element {
  return <Suspense fallback={null}><PersonalTodosLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link CompanionPromises}. */
export function LazyCompanionPromises(props: ComponentProps<typeof CompanionPromises>): React.JSX.Element {
  return <Suspense fallback={null}><CompanionPromisesLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link StudyReviewModal}. */
export function LazyStudyReviewModal(props: ComponentProps<typeof StudyReviewModal>): React.JSX.Element {
  return <Suspense fallback={null}><StudyReviewModalLazy {...props} /></Suspense>
}

/** Lazy-loaded wrapper for {@link MemoryProspectivePanel}. */
export function LazyMemoryProspectivePanel(props: ComponentProps<typeof MemoryProspectivePanel>): React.JSX.Element {
  return <Suspense fallback={null}><MemoryProspectivePanelLazy {...props} /></Suspense>
}
