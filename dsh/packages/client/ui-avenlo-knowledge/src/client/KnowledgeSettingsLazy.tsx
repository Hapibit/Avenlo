/** Lazy wrapper keeping the full settings page out of the initial client bundle until Settings opens. */
import { lazy, Suspense } from 'react'
import type * as React from 'react'
import type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'

export type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'

const LazyKnowledgeSettingsPage = lazy(() =>
  import('./KnowledgeSettingsPage.tsx').then(module => ({ default: module.KnowledgeSettings })),
)

/**
 * Render the deferred workspace knowledge settings section inside a Suspense boundary.
 * @param props - Runtime settings hooks, localized strings, and workspace actions.
 * @returns Deferred knowledge settings view.
 */
export function KnowledgeSettings(props: KnowledgeSettingsProps): React.JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyKnowledgeSettingsPage {...props} />
    </Suspense>
  )
}
