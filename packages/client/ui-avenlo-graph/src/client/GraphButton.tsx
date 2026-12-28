/** The Session-header entry that opens the graph workbench tab. */
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type * as React from 'react'
import type { GraphKey } from './locales.ts'
import { GraphIcon } from './GraphIcon.tsx'
import css from './GraphTrigger.module.css'

export interface GraphButtonInjected {
  openGraph: () => void
  t: (key: GraphKey) => string
}

/** A small header action; the actual canvas lives in the right sidebar tab. */
export function GraphButton({ openGraph, t }: InjectFace<GraphButtonInjected>): React.JSX.Element {
  return (
    <button
      type="button"
      className={css.trigger}
      data-avenlo-graph-entry=""
      title={t('title')}
      aria-label={t('title')}
      onMouseDown={(event) => { event.preventDefault() }}
      onClick={openGraph}
    >
      <GraphIcon size={16} />
    </button>
  )
}
