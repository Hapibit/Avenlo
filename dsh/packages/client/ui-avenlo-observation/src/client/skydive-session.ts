/** Bind desktop input to its own retained root. The selected conversation only supplies model settings. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SkydiveLauncherInjected, SkydiveTarget } from './remote.ts'
import { unwrapObservationRemote } from './remote.ts'

/** Only an unambiguous main view may supply the control root’s initial model. */
export function resolveMainSessionId(ctx: Context): SessionId | undefined {
  const rows = ctx.get('sessions')?.list.getSnapshot().byId
  if (!rows) return undefined
  const selected = Object.values(rows).filter(row => (row.retainedBy.mainView ?? 0) > 0)
  return selected.length === 1 ? selected[0]?.id : undefined
}

type Actions = Required<Pick<SkydiveLauncherInjected, 'watchTarget' | 'stopTask'>>

/** The desktop origin and plain-HTTP LAN clients both support getRandomValues. */
function controllerId(): SessionId {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const hex = Array.from(bytes, (byte, index) => {
    const value = index === 6 ? (byte & 15) | 64 : index === 8 ? (byte & 63) | 128 : byte
    return value.toString(16).padStart(2, '0')
  }).join('')
  return `avenlo-skydive-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as SessionId
}

/** Allocate the root on the user's gesture. Never fall back to sending to the visible chat. */
export function createControlChannel(ctx: Context) {
  const listeners = new Set<() => void>()
  const reserve = (anchor?: SessionId) => ({
    id: controllerId(), anchor,
  })
  let target = reserve(resolveMainSessionId(ctx))
  let retained: ReturnType<Context['sessions']['retain']> | undefined
  let disposed = false
  const notify = () => { for (const listener of listeners) listener() }
  const currentId = (): SessionId => {
    if (retained) return retained.sessionId
    const anchor = resolveMainSessionId(ctx)
    if (target.anchor !== anchor) target = reserve(anchor)
    return target.id
  }
  const canOpen = (id: string) => !disposed && currentId() === id && !retained
  const release = (id: string) => {
    const old = retained?.sessionId === id ? retained : undefined
    if (!old && target.id !== id) return
    if (old) retained = undefined
    // A timed-out create can still finish on the host. Never reuse that ID on retry.
    if (target.id === id) target = reserve(resolveMainSessionId(ctx))
    old?.release()
    notify()
  }
  return {
    dispose() {
      disposed = true
      listeners.clear()
      retained?.release()
      retained = undefined
    },
    currentId,
    activeId: (): SessionId | undefined => retained?.sessionId,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async prepare(id: string, signal: AbortSignal) {
      const sessions = ctx.get('sessions')
      if (!sessions || !canOpen(id)) throw new Error('Control session unavailable')
      const opening = target
      signal.throwIfAborted()
      const created = await sessions.create({
        sessionId: opening.id,
        ...(opening.anchor ? { inheritModelFrom: opening.anchor } : {}),
      })
      signal.throwIfAborted()
      if (created !== opening.id || !canOpen(id)) throw new Error('Control session changed')
      const reference = sessions.retain(created, { source: 'controllerOperation', signal })
      try {
        const binding = await reference.ready
        signal.throwIfAborted()
        if (!canOpen(id) || binding.sessionId !== created) throw new Error('Control session changed')
        retained = reference
        notify()
      } catch (error) {
        reference.release()
        throw error
      }
    },
    release,
  }
}

/** Voice commands enter on the host. This client can only observe and stop its retained task. */
export function createSkydiveSessionActions(
  ctx: Context,
  channel: Pick<ReturnType<typeof createControlChannel>, 'currentId' | 'activeId' | 'subscribe'>,
): Actions {
  const bindingOf = (id: SessionId) => ctx.get('sessions')?.binding(id)
  return {
    watchTarget(listener) {
      let last: SkydiveTarget | undefined
      let current: ReturnType<typeof bindingOf>
      let unsubscribeSession: (() => void) | undefined
      const publish = (): void => {
        const id = channel.currentId()
        const session = channel.activeId() === id ? bindingOf(id)?.session : undefined
        const snapshot = session?.getSnapshot()
        const running = Boolean(snapshot?.running && !snapshot.removed)
        if (last?.id === id && last.running === running) return
        last = { id, running }
        listener(last)
      }
      const select = (): void => {
        const id = channel.currentId()
        const binding = channel.activeId() === id ? bindingOf(id) : undefined
        if (binding !== current) {
          unsubscribeSession?.()
          current = binding
          unsubscribeSession = binding?.session.subscribe(publish)
        }
        publish()
      }
      const unsubscribe = ctx.get('sessions')?.list.subscribe(select)
      const unsubscribeChannel = channel.subscribe(select)
      select()
      return () => { unsubscribeChannel(); unsubscribe?.(); unsubscribeSession?.() }
    },

    async stopTask(sessionId, signal) {
      const id = channel.activeId()
      if (!id || id !== sessionId) throw new Error('Control session changed')
      const session = bindingOf(id)?.session
      const revoke = async (): Promise<void> => {
        const grants = await unwrapObservationRemote(ctx.remote.avenloObservation.revoke(id, signal))
        if (grants.active) throw new Error('Skydive access still active')
      }
      // A final voice segment can reach the host before the running projection reaches this client.
      const cancel = async (): Promise<void> => {
        if (!session || session.getSnapshot().removed) return
        const receipt = await session.cancel()
        if (!receipt.ok || session.getSnapshot().promptError?.op === 'stop') throw new Error('Skydive stop not confirmed')
      }
      await Promise.all([revoke(), cancel()])
    },
  }
}
