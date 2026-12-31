/** Lazy wrapper keeping the full settings page out of the initial client bundle until Settings opens. */
import { Component, lazy, Suspense, useCallback, useMemo, useState } from 'react'
import type * as React from 'react'
import css from './KnowledgeSettingsLazy.module.css'
import type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'

export type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'

function createLazyKnowledgeSettingsPage(): React.LazyExoticComponent<React.ComponentType<KnowledgeSettingsProps>> {
  return lazy(() =>
    import('./KnowledgeSettingsPage.tsx').then(module => ({ default: module.KnowledgeSettings })),
  )
}

let defaultLazyPage = createLazyKnowledgeSettingsPage()

interface ErrorBoundaryProps {
  readonly message: string
  readonly retryLabel: string
  readonly onRetry: () => void
  readonly children: React.ReactNode
}

interface ErrorBoundaryState {
  readonly hasError: boolean
}

class KnowledgeSettingsErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  override componentDidCatch(error: unknown): void {
    console.warn('[ui-avenlo-knowledge] settings view failed to render:', error)
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <section className={css.errorCard} role="alert">
          <p className={css.errorMessage}>{this.props.message}</p>
          <button type="button" className={css.retryBtn} onClick={this.props.onRetry}>
            {this.props.retryLabel}
          </button>
        </section>
      )
    }
    return this.props.children
  }
}

function KnowledgeSettingsSkeleton({ label }: { readonly label: string }): React.JSX.Element {
  return (
    <div className={css.skeleton} role="status" aria-busy="true" aria-label={label}>
      <div className={css.skeletonHeading} aria-hidden="true" />
      <div className={css.skeletonCard} aria-hidden="true">
        <div className={css.skeletonLine} />
        <div className={css.skeletonLine} />
        <div className={`${css.skeletonLine} ${css.skeletonLineShort}`} />
      </div>
    </div>
  )
}

/**
 * Render the deferred workspace knowledge settings section inside an ErrorBoundary and Suspense skeleton.
 * @param props - Runtime settings hooks, localized strings, and workspace actions.
 * @returns Deferred knowledge settings view with loading skeleton and recoverable error state.
 */
export function KnowledgeSettings(props: KnowledgeSettingsProps): React.JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const LazyPage = useMemo(() => (attempt === 0 ? defaultLazyPage : createLazyKnowledgeSettingsPage()), [attempt])
  const handleRetry = useCallback(() => {
    defaultLazyPage = createLazyKnowledgeSettingsPage()
    setAttempt(current => current + 1)
  }, [])
  return (
    <KnowledgeSettingsErrorBoundary
      key={attempt}
      message={props.t('settingsLoadError')}
      retryLabel={props.t('settingsLoadRetry')}
      onRetry={handleRetry}
    >
      <Suspense fallback={<KnowledgeSettingsSkeleton label={props.t('settingsLoading')} />}>
        <LazyPage {...props} />
      </Suspense>
    </KnowledgeSettingsErrorBoundary>
  )
}
