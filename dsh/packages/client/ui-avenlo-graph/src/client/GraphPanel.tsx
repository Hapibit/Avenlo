/** Sidebar-panel graph: the same workbench on the main column, following the selected Session. */
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ReactFlowProvider } from '@xyflow/react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import { GraphCanvas, type GraphUseThemeHook } from './GraphTab.tsx'
import {
  hasPendingMemoryGraphs,
  hasStandaloneMemoryGraph,
  markStandaloneMemoryGraphActive,
  subscribePendingMemoryGraphs,
} from './memory-graph-queue.ts'
import type { GraphSelectionRemote } from './selection-remote.ts'
import css from './GraphTab.module.css'

const noMountedSession = { getSnapshot: () => undefined, subscribe: () => () => {} }
const STANDALONE_MEMORY_GRAPH_SESSION_ID = '__avenlo_memory_graph__'

interface GraphPanelInjected {
  selection?: GraphSelectionRemote | undefined
  managedWrites?: boolean | undefined
  useTheme?: GraphUseThemeHook | undefined
  getThemeColorScheme?: (() => 'light' | 'dark' | undefined) | undefined
  mountedSession?: { getSnapshot: () => string | undefined; subscribe: (listener: () => void) => () => void }
}

/** Main-column body selected by the sidebar entry; without a Session it explains the prerequisite. */
export function GraphPanel({
  t, useSessions, useWorkspaces, selection, managedWrites, useTheme, getThemeColorScheme, mountedSession = noMountedSession,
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
  const [standaloneMemory, setStandaloneMemory] = useState(
    () => hasPendingMemoryGraphs() || hasStandaloneMemoryGraph(),
  )
  useEffect(() => {
    if (sessionId !== undefined) return
    if (standaloneMemory) {
      markStandaloneMemoryGraphActive()
    }
    const sync = (): void => {
      if (hasPendingMemoryGraphs() || hasStandaloneMemoryGraph()) {
        markStandaloneMemoryGraphActive()
        setStandaloneMemory(true)
      }
    }
    sync()
    return subscribePendingMemoryGraphs(sync)
  }, [sessionId, standaloneMemory])
  const effectiveSessionId = sessionId ?? (standaloneMemory ? STANDALONE_MEMORY_GRAPH_SESSION_ID : undefined)
  if (effectiveSessionId === undefined) {
    return <div className={css.panelWaiting}>{t('panelNeedsSession')}</div>
  }
  return (
    <ReactFlowProvider key={effectiveSessionId}>
      <GraphCanvas
        t={t}
        sessionId={effectiveSessionId}
        useSessions={useSessions}
        useWorkspaces={useWorkspaces}
        selection={sessionId === undefined ? undefined : selection}
        managedWrites={managedWrites}
        useTheme={useTheme}
        getThemeColorScheme={getThemeColorScheme}
      />
    </ReactFlowProvider>
  )
}
