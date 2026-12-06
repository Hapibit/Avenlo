/** Sidebar-panel graph: the same workbench on the main column, following the selected Session. */
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ReactFlowProvider } from '@xyflow/react'
import { useSyncExternalStore } from 'react'
import type * as React from 'react'
import { GraphCanvas } from './GraphTab.tsx'
import type { GraphSelectionRemote } from './selection-remote.ts'
import css from './GraphTab.module.css'

const noMountedSession = { getSnapshot: () => undefined, subscribe: () => () => {} }

interface GraphPanelInjected {
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
  mountedSession?: { getSnapshot: () => string | undefined; subscribe: (listener: () => void) => () => void }
}

/** Main-column body selected by the sidebar entry; without a Session it explains the prerequisite. */
export function GraphPanel({
  t, useSessions, useWorkspaces, selection, managedWrites, mountedSession = noMountedSession,
}: PropsRuntime<'main'> & PropsLocale<'avenloGraph'> & GraphPanelInjected): React.JSX.Element {
  const mountedId = useSyncExternalStore(mountedSession.subscribe, mountedSession.getSnapshot, mountedSession.getSnapshot)
  const sessionId = useSessions((state) => {
    let newest: (typeof state.byId)[keyof typeof state.byId] | undefined
    for (const row of Object.values(state.byId)) {
      if ((row.retainedBy.mainView ?? 0) <= 0) continue
      if (row.id === mountedId) return row.id
      if (newest === undefined || row.updatedAt > newest.updatedAt) newest = row
    }
    return newest?.id
  })
  if (sessionId === undefined) return <div className={css.panelWaiting}>{t('panelNeedsSession')}</div>
  return (
    <ReactFlowProvider key={sessionId}>
      <GraphCanvas
        t={t}
        sessionId={sessionId}
        useSessions={useSessions}
        useWorkspaces={useWorkspaces}
        selection={selection}
        managedWrites={managedWrites}
      />
    </ReactFlowProvider>
  )
}
