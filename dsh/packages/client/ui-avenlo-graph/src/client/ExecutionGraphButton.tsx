/** Session-header utility button opening the real-time Execution Graph right-sidebar tab. */
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type * as React from 'react'
import type { ExecutionGraphKey } from './execution-graph-locales.ts'
import css from './GraphTrigger.module.css'

export interface ExecutionGraphButtonInjected {
  openExecutionGraph: () => void
  t: (key: ExecutionGraphKey) => string
}

/** Compact header action mirroring `GraphButton`; opens the `avenlo-execution-graph` tab. */
export function ExecutionGraphButton({
  openExecutionGraph,
  t,
}: InjectFace<ExecutionGraphButtonInjected>): React.JSX.Element {
  return (
    <button
      type="button"
      className={css.trigger}
      data-avenlo-execution-graph-entry=""
      title={t('headerButtonTitle')}
      aria-label={t('headerButtonTitle')}
      onMouseDown={(event) => { event.preventDefault() }}
      onClick={openExecutionGraph}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="8" cy="3" r="1.6" />
        <circle cx="3.8" cy="12.2" r="1.6" />
        <circle cx="12.2" cy="12.2" r="1.6" />
        <path d="M8 4.6v2.7M8 7.3 4.7 10.9M8 7.3l3.3 3.6" />
      </svg>
    </button>
  )
}
