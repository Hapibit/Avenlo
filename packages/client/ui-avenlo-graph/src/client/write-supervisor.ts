/** Follow opened root Sessions independently of the graph tab's React lifecycle. */
import type { Context } from '@deepseek-ai/cordis'
import type { GraphFileWriteEvent } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GraphSelectionRemote } from './selection-remote.ts'
import { getGraphSessionStore, type GraphSessionStore } from './session-store.ts'

interface GraphWatch {
  readonly store: GraphSessionStore
  readonly release: () => void
  running: boolean
}

/** Supervise graph writes for the plugin's opened root Sessions.
 * @param ctx - Client with Session and right-sidebar state.
 * @param remote - Mounted graph Remote.
 * @param fallbackFileName - Localized default for an empty canvas.
 * @param reveal - Open the graph tab for the current right-sidebar Session.
 * @returns Cancels all watches and state subscriptions owned by this effect.
 */
export function superviseGraphWrites(
  ctx: Context, remote: GraphSelectionRemote, fallbackFileName: () => string, reveal: () => void,
): () => void {
  const list = ctx.sessions.list, mounted = ctx.sidebarRight.mounted
  const watches = new Map<SessionId, GraphWatch>()
  const reconcile = () => {
    const foreground = mounted.getSnapshot()
    const desired = new Set<SessionId>()
    for (const row of Object.values(list.getSnapshot().byId)) {
      if (row.origin === 'subagent') continue
      const entry = watches.get(row.id)
      if (row.id !== foreground && (row.retainedBy.mainView ?? 0) === 0 && !(entry !== undefined && row.running)) continue
      desired.add(row.id)
      if (entry !== undefined) {
        if (!entry.running && row.running) entry.store.resumeWriteWatch()
        entry.running = row.running
        continue
      }
      const id = row.id, store = getGraphSessionStore(id, fallbackFileName())
      const release = store.attachWriteWatch(remote, (event?: GraphFileWriteEvent) => {
        if (event?.openInCanvas === false) return
        if (!watches.has(id) || mounted.getSnapshot() !== id) return
        try { reveal() }
        catch (error: unknown) {
          ctx.logger.warn('图已更新，右侧图页签暂不可打开: %s', error instanceof Error ? error.message : String(error))
        }
      })
      watches.set(id, { store, release, running: row.running })
    }
    for (const [id, entry] of watches) {
      if (desired.has(id)) continue
      watches.delete(id)
      entry.release()
    }
  }
  const offList = list.subscribe(reconcile)
  const offMounted = mounted.subscribe(reconcile)
  const offReset = ctx.on('connection/reset', () => {
    for (const { store } of watches.values()) store.resumeWriteWatch(true)
  })
  reconcile()
  return () => {
    offList(); offMounted(); offReset()
    for (const entry of watches.values()) entry.release()
    watches.clear()
  }
}
