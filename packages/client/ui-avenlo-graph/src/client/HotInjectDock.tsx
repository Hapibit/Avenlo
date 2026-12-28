/**
 * HotInject steering & honest revocable queue dock mounted on `conversation.composer.dock`.
 *
 * Honesty & concurrency invariants:
 * - Zero ambient clutter: renders `null` when the session is idle AND the `inbox` projection is empty.
 * - Synchronous `sendingRef` & `revokingIdsRef` locks prevent same-frame double-submit / double-revoke.
 * - `sessionEpochRef` guards all async continuations and timers against `A -> B -> A` ABA races & unmount leaks.
 * - Revocation calls native `session.updateQueue(itemId, { kind: 'remove' })`, disables the button as
 *   "Revoking…" while in flight / awaiting host confirmation, and NEVER optimistically deletes rows;
 *   rows disappear strictly when `session.projections.faceOf('inbox')` publishes the updated list
 *   (with a conservative timeout fallback that unlocks retry without deleting the row).
 */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import {
  formatExecutionGraphTemplate,
  type ExecutionGraphKey,
} from './execution-graph-locales.ts'
import {
  canSubmitHotInject,
  HOT_INJECT_ACK_MS,
  HOT_INJECT_MAX_CHARS,
  HOT_INJECT_REVOKE_TIMEOUT_MS,
  isAlreadyClaimedQueueError,
  parseInboxProjection,
  reconcileRevokeMap,
  shouldShowHotInjectDock,
  type HotInjectQueueItemId,
  type HotInjectRevokeMap,
  type HotInjectSendState,
} from './hot-inject-state.ts'
import css from './HotInjectDock.module.css'

/** Minimal observable face matching `ProjectionsFace.faceOf('inbox')`. */
export interface HotInjectObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Session operations injected by `src/client/index.ts` or tests. */
export interface HotInjectDockInjected {
  readonly resolveSession?: ((sessionId: SessionId) => SessionFace | undefined) | undefined
  readonly session?: SessionFace | undefined
  readonly inboxSource?: HotInjectObservable<unknown> | undefined
  readonly sendSteer?: ((sessionId: SessionId, text: string) => Promise<RemoteResult<{ accepted: true }>>) | undefined
  readonly revokeItem?: (
    (sessionId: SessionId, itemId: HotInjectQueueItemId) => Promise<RemoteResult<{ accepted: true }>>
  ) | undefined
}

export type HotInjectDockProps =
  PropsRuntime<'conversation.composer.dock'>
  & PropsLocale<'avenloExecutionGraph'>
  & HotInjectDockInjected

type TranslateFn = (key: ExecutionGraphKey, params?: Readonly<Record<string, string | number>>) => string

const ABSENT_INBOX_SOURCE: HotInjectObservable<unknown> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

function localize(
  t: HotInjectDockProps['t'],
  key: ExecutionGraphKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const raw = t(key, params)
  return params === undefined ? raw : formatExecutionGraphTemplate(raw, params)
}

/** Compact HotInject bar & honest inbox-queue revoke dock for the active Session. */
export function HotInjectDock({
  t,
  sessionId,
  useSession,
  resolveSession,
  session,
  inboxSource,
  sendSteer,
  revokeItem,
}: HotInjectDockProps): React.JSX.Element | null {
  const tr = useCallback<TranslateFn>((key, params) => localize(t, key, params), [t])
  const inputId = useId()
  const running = useSession(snapshot => snapshot.running)

  const liveSession = session ?? resolveSession?.(sessionId)
  const effectiveInboxSource = inboxSource ?? liveSession?.projections.faceOf('inbox') ?? ABSENT_INBOX_SOURCE
  const subscribeInbox = useCallback(
    (listener: () => void) => effectiveInboxSource.subscribe(listener),
    [effectiveInboxSource],
  )
  const readInbox = useCallback(
    () => effectiveInboxSource.getSnapshot(),
    [effectiveInboxSource],
  )
  const rawInbox = useSyncExternalStore(subscribeInbox, readInbox, readInbox)
  // Native QueueDock owns `next-turn` items; HotInjectDock renders strictly `next-step` steering items.
  const items = useMemo(
    () => parseInboxProjection(rawInbox).filter(item => item.lane === 'next-step'),
    [rawInbox],
  )

  const [draft, setDraft] = useState('')
  const [sendState, setSendState] = useState<HotInjectSendState>({ kind: 'idle' })
  const [revokeMap, setRevokeMap] = useState<HotInjectRevokeMap>({})
  const [queueOpen, setQueueOpen] = useState(true)

  const sessionEpochRef = useRef(0)
  const sendingRef = useRef(false)
  const revokingIdsRef = useRef<Set<string>>(new Set())
  const ackTimerRef = useRef<number | undefined>(undefined)
  const revokeTimersRef = useRef<Map<string, number>>(new Map())

  const clearAllRevokeTimers = useCallback(() => {
    for (const timerId of revokeTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    revokeTimersRef.current.clear()
  }, [])

  useEffect(() => {
    sessionEpochRef.current += 1
    sendingRef.current = false
    revokingIdsRef.current.clear()
    window.clearTimeout(ackTimerRef.current)
    ackTimerRef.current = undefined
    clearAllRevokeTimers()
    setDraft('')
    setSendState({ kind: 'idle' })
    setRevokeMap({})
    setQueueOpen(true)

    return () => {
      sessionEpochRef.current += 1
      sendingRef.current = false
      revokingIdsRef.current.clear()
      window.clearTimeout(ackTimerRef.current)
      ackTimerRef.current = undefined
      clearAllRevokeTimers()
    }
  }, [clearAllRevokeTimers, sessionId])

  useEffect(() => {
    const liveIds = new Set<string>(items.map(item => item.id))
    for (const id of [...revokingIdsRef.current]) {
      if (!liveIds.has(id)) {
        revokingIdsRef.current.delete(id)
      }
    }
    for (const [id, timerId] of [...revokeTimersRef.current.entries()]) {
      if (!liveIds.has(id)) {
        window.clearTimeout(timerId)
        revokeTimersRef.current.delete(id)
      }
    }
    setRevokeMap(current => reconcileRevokeMap(current, items))
  }, [items])

  const scheduleAckClear = useCallback((epoch: number) => {
    window.clearTimeout(ackTimerRef.current)
    ackTimerRef.current = window.setTimeout(() => {
      ackTimerRef.current = undefined
      if (sessionEpochRef.current !== epoch) return
      setSendState(current => (current.kind === 'sent' || current.kind === 'failed' ? { kind: 'idle' } : current))
    }, HOT_INJECT_ACK_MS)
  }, [])

  const scheduleRevokeTimeout = useCallback((itemId: HotInjectQueueItemId, epoch: number) => {
    const existingTimer = revokeTimersRef.current.get(itemId)
    if (existingTimer !== undefined) window.clearTimeout(existingTimer)
    const timerId = window.setTimeout(() => {
      revokeTimersRef.current.delete(itemId)
      if (sessionEpochRef.current !== epoch) return
      revokingIdsRef.current.delete(itemId)
      setRevokeMap((current) => {
        if (current[itemId]?.kind !== 'awaiting_projection') return current
        return {
          ...current,
          [itemId]: { kind: 'failed', code: 'timeout', message: tr('hotInjectRevokeTimeout') },
        }
      })
    }, HOT_INJECT_REVOKE_TIMEOUT_MS)
    revokeTimersRef.current.set(itemId, timerId)
  }, [tr])

  const submitSteer = useCallback(async () => {
    if (sendingRef.current) return
    const trimmed = draft.trim()
    if (!canSubmitHotInject(sendState, sessionId, draft, running)) return

    const epoch = sessionEpochRef.current
    const targetSessionId = sessionId
    sendingRef.current = true
    setSendState({ kind: 'sending' })
    window.clearTimeout(ackTimerRef.current)
    ackTimerRef.current = undefined

    const dispatch = sendSteer
      ?? (liveSession !== undefined
        ? (id: SessionId, text: string) => {
          void id
          return liveSession.prompt([{ type: 'text', text }], 'steer')
        }
        : undefined)

    if (dispatch === undefined) {
      sendingRef.current = false
      setSendState({ kind: 'failed', message: tr('hotInjectUnavailable') })
      scheduleAckClear(epoch)
      return
    }

    try {
      const result = await dispatch(targetSessionId, trimmed)
      if (sessionEpochRef.current !== epoch) return
      sendingRef.current = false
      if (result.ok) {
        setDraft('')
        setSendState({ kind: 'sent' })
      } else {
        const message = result.error.message.trim() !== ''
          ? result.error.message
          : tr('hotInjectFailedFallback')
        setSendState({ kind: 'failed', message })
      }
      scheduleAckClear(epoch)
    } catch (error: unknown) {
      if (sessionEpochRef.current !== epoch) return
      sendingRef.current = false
      const message = error instanceof Error && error.message.trim() !== ''
        ? error.message
        : tr('hotInjectFailedFallback')
      setSendState({ kind: 'failed', message })
      scheduleAckClear(epoch)
    }
  }, [draft, liveSession, running, scheduleAckClear, sendState, sendSteer, sessionId, tr])

  const handleRevoke = useCallback(async (itemId: HotInjectQueueItemId) => {
    if (revokingIdsRef.current.has(itemId)) return
    const existing = revokeMap[itemId]
    if (existing?.kind === 'revoking' || existing?.kind === 'awaiting_projection') return

    const epoch = sessionEpochRef.current
    const targetSessionId = sessionId
    revokingIdsRef.current.add(itemId)
    setRevokeMap(current => ({ ...current, [itemId]: { kind: 'revoking' } }))

    const dispatch = revokeItem
      ?? (liveSession !== undefined
        ? (id: SessionId, targetItemId: HotInjectQueueItemId) => {
          void id
          return liveSession.updateQueue(targetItemId, { kind: 'remove' })
        }
        : undefined)

    if (dispatch === undefined) {
      revokingIdsRef.current.delete(itemId)
      setRevokeMap(current => ({
        ...current,
        [itemId]: { kind: 'failed', code: undefined, message: tr('hotInjectUnavailable') },
      }))
      return
    }

    try {
      const result = await dispatch(targetSessionId, itemId)
      if (sessionEpochRef.current !== epoch) return
      if (result.ok) {
        // Keep the item locked & visible until the host inbox projection drops it (or recovery timeout fires).
        setRevokeMap(current => ({ ...current, [itemId]: { kind: 'awaiting_projection' } }))
        scheduleRevokeTimeout(itemId, epoch)
      } else {
        revokingIdsRef.current.delete(itemId)
        const code = result.error.code
        const rawMessage = result.error.message.trim()
        const message = isAlreadyClaimedQueueError(code, rawMessage)
          ? tr('hotInjectRevokeAlreadyClaimed')
          : rawMessage !== ''
            ? tr('hotInjectRevokeFailed', { reason: rawMessage })
            : tr('hotInjectRevokeFailedGeneric')
        setRevokeMap(current => ({
          ...current,
          [itemId]: { kind: 'failed', code, message },
        }))
      }
    } catch (error: unknown) {
      if (sessionEpochRef.current !== epoch) return
      revokingIdsRef.current.delete(itemId)
      const rawMessage = error instanceof Error ? error.message.trim() : ''
      const message = isAlreadyClaimedQueueError(undefined, rawMessage)
        ? tr('hotInjectRevokeAlreadyClaimed')
        : rawMessage !== ''
          ? tr('hotInjectRevokeFailed', { reason: rawMessage })
          : tr('hotInjectRevokeFailedGeneric')
      setRevokeMap(current => ({
        ...current,
        [itemId]: { kind: 'failed', code: undefined, message },
      }))
    }
  }, [liveSession, revokeItem, revokeMap, scheduleRevokeTimeout, sessionId, tr])

  if (!shouldShowHotInjectDock(running, items)) return null

  const canSend = canSubmitHotInject(sendState, sessionId, draft, running)
  const sending = sendState.kind === 'sending'

  return (
    <section
      className={css.dock}
      aria-label={tr('hotInjectRegionLabel')}
      data-avenlo-hot-inject-dock=""
      data-running={running ? 'true' : 'false'}
    >
      <form
        className={css.formRow}
        onSubmit={(event) => {
          event.preventDefault()
          void submitSteer()
        }}
      >
        <label className={css.srOnly} htmlFor={inputId}>{tr('hotInjectInputLabel')}</label>
        <input
          id={inputId}
          type="text"
          className={css.input}
          data-hot-inject-input=""
          value={draft}
          maxLength={HOT_INJECT_MAX_CHARS}
          placeholder={tr('hotInjectPlaceholder')}
          disabled={!running || sending}
          onChange={(event) => { setDraft(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isImeComposing(event)) {
              event.preventDefault()
            }
          }}
        />
        <button
          type="submit"
          className={css.sendBtn}
          data-hot-inject-send=""
          disabled={!canSend}
        >
          {sending ? tr('hotInjectSending') : tr('hotInjectSend')}
        </button>
        {items.length > 0 && (
          <button
            type="button"
            className={css.queueToggleBtn}
            aria-expanded={queueOpen}
            onClick={() => { setQueueOpen(open => !open) }}
          >
            {tr('hotInjectQueueToggle', { count: items.length })}
          </button>
        )}
      </form>

      {(sendState.kind === 'sent' || sendState.kind === 'failed') && (
        <div
          className={css.ack}
          data-kind={sendState.kind}
          data-hot-inject-ack=""
          role="status"
          aria-live="polite"
        >
          {sendState.kind === 'sent' ? tr('hotInjectSent') : sendState.message}
        </div>
      )}

      {items.length > 0 && queueOpen && (
        <ul
          className={css.queueList}
          role="list"
          aria-label={tr('hotInjectQueueListLabel')}
          data-hot-inject-queue=""
        >
          {items.map((item) => {
            const revokeState = revokeMap[item.id]
            const revoking = revokeState?.kind === 'revoking' || revokeState?.kind === 'awaiting_projection'
            const displayText = item.text !== '' ? item.text : tr('hotInjectAttachmentOnly')
            const statusText = item.status === 'steering'
              ? tr('hotInjectStatusSteering')
              : tr('hotInjectStatusPending')
            return (
              <li
                key={item.id}
                className={css.queueRow}
                data-hot-inject-item={item.id}
                data-inbox-status={item.status}
              >
                <div className={css.queueMain}>
                  <span className={css.statusReadout} data-status={item.status}>
                    <span className={css.statusDot} aria-hidden="true" />
                    <span>{statusText}</span>
                  </span>
                  <span className={css.queueText} title={displayText}>{displayText}</span>
                  <button
                    type="button"
                    className={css.revokeBtn}
                    data-hot-inject-revoke={item.id}
                    disabled={revoking}
                    aria-label={tr('hotInjectRevokeAria', { text: displayText })}
                    onClick={() => { void handleRevoke(item.id) }}
                  >
                    {revoking ? tr('hotInjectRevoking') : tr('hotInjectRevoke')}
                  </button>
                </div>
                {revokeState?.kind === 'failed' && (
                  <div
                    className={css.rowError}
                    data-hot-inject-revoke-error={item.id}
                    role="status"
                    aria-live="polite"
                  >
                    {revokeState.message}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
