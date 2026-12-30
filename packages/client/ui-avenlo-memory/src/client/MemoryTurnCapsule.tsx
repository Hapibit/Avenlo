/** Compact in-conversation transparent memory capsule mounted in `conversation.composer.dock`. */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, useAnchoredPosition } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import css from './MemoryTurnCapsule.module.css'

/** One visible recalled or captured memory entry inside the composer capsule. */
export interface TurnCapsuleMemoryItem {
  readonly id: string
  readonly summary: string
  readonly kind: 'recalled' | 'captured'
}

/** Structural view matching `avenloMemoryActivity` session projection payloads. */
export interface TurnCapsuleActivityView {
  readonly recalledCount: number
  readonly writtenCount: number
  readonly recentRecalled?: readonly TurnCapsuleMemoryItem[] | undefined
  readonly recentCaptured?: readonly TurnCapsuleMemoryItem[] | undefined
}

/** Optional reactive hook injected by `mount.ts` for `conversation.composer.dock`. */
export interface MemoryTurnCapsuleHookFace {
  readonly hooks: {
    readonly memoryActivity: ObservableSnapshot<TurnCapsuleActivityView | undefined>
  }
}

/** Props accepted by {@link MemoryTurnCapsule}. */
export interface MemoryTurnCapsuleProps {
  readonly t: TranslateNS<typeof NS>
  readonly sessionId?: string | undefined
  readonly activity?: TurnCapsuleActivityView | undefined
  readonly useMemoryActivity?: (<R>(selector: (value: TurnCapsuleActivityView | undefined) => R) => R) | undefined
  readonly onCorrect?: ((id: string, text: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly onRevert?: ((id: string, kind: 'recalled' | 'captured', signal: AbortSignal) => Promise<void>) | undefined
  readonly onMuteForSession?: ((id: string, signal: AbortSignal) => Promise<void>) | undefined
}

type ItemStatus =
  | { readonly state: 'idle' }
  | { readonly state: 'busy' }
  | { readonly state: 'edited'; readonly text: string }
  | { readonly state: 'muted' }
  | { readonly state: 'failed'; readonly message: string }

const HIDDEN_POPOVER_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
const SYNTHETIC_RECALL_ID_RE = /^recall:\d+:\d+$/u
const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const EMPTY_ACTIVITY_SNAPSHOT = (): TurnCapsuleActivityView | undefined => undefined

function useFallbackMemoryActivity<R>(selector: (value: TurnCapsuleActivityView | undefined) => R): R {
  return useSyncExternalStore(
    NOOP_SUBSCRIBE,
    () => selector(EMPTY_ACTIVITY_SNAPSHOT()),
    () => selector(EMPTY_ACTIVITY_SNAPSHOT()),
  )
}

function isDurableMemoryId(id: string): boolean {
  return id.trim().length > 0 && !SYNTHETIC_RECALL_ID_RE.test(id)
}

function itemCompositeKey(item: Pick<TurnCapsuleMemoryItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`
}

/**
 * Restrained composer-dock pill summarizing saved and recalled memories with inline edit, revert, and mute actions.
 * Returns `null` when the session has no memory activity.
 * @param props - Translator, session activity projection, and memory mutation callbacks.
 * @returns Single-line capsule trigger and portaled popover panel, or `null`.
 */
export function MemoryTurnCapsule({
  t,
  sessionId,
  activity: activityProp,
  useMemoryActivity,
  onCorrect,
  onRevert,
  onMuteForSession,
}: MemoryTurnCapsuleProps): React.JSX.Element | null {
  const hookActivity = (useMemoryActivity ?? useFallbackMemoryActivity)(value => value)
  const activity = activityProp ?? hookActivity
  const [open, setOpen] = useState(false)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [itemStates, setItemStates] = useState<Readonly<Record<string, ItemStatus>>>({})
  const [revertedIds, setRevertedIds] = useState<ReadonlySet<string>>(() => new Set())
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const controllersRef = useRef<Set<AbortController>>(new Set())
  const prevSessionIdRef = useRef(sessionId)
  const panelId = useId()

  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    for (const ctrl of controllersRef.current) ctrl.abort()
    controllersRef.current.clear()
    setOpen(false)
    setEditingKey(null)
    setEditDraft('')
    setItemStates({})
    setRevertedIds(new Set())
  }, [sessionId])

  useEffect(() => () => {
    for (const ctrl of controllersRef.current) ctrl.abort()
    controllersRef.current.clear()
  }, [])

  const closePopover = useCallback((restoreFocus = false): void => {
    setOpen(false)
    setEditingKey(null)
    setEditDraft('')
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  useDismissOnOutsidePointer(rootRef, open, (next) => {
    if (!next) closePopover(false)
  }, panelRef)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      if (editingKey !== null) {
        setEditingKey(null)
        setEditDraft('')
        return
      }
      closePopover(true)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [closePopover, editingKey, open])

  const popoverPosition = useAnchoredPosition({
    open,
    anchorRef: triggerRef,
    panelRef,
    side: 'top',
    align: 'start',
    gap: 8,
    margin: 12,
  })

  const capturedCount = activity?.writtenCount ?? 0
  const recalledCount = activity?.recalledCount ?? 0
  const capturedItems = activity?.recentCaptured ?? []
  const recalledItems = activity?.recentRecalled ?? []

  if (capturedCount <= 0 && recalledCount <= 0 && capturedItems.length === 0 && recalledItems.length === 0) {
    return null
  }

  const runItemAction = (
    key: string,
    task: (signal: AbortSignal) => Promise<void>,
    onSuccess: () => ItemStatus,
    failMessage: string,
  ): void => {
    const controller = new AbortController()
    controllersRef.current.add(controller)
    setItemStates(prev => ({ ...prev, [key]: { state: 'busy' } }))
    void task(controller.signal).then(() => {
      if (controller.signal.aborted) return
      setItemStates(prev => ({ ...prev, [key]: onSuccess() }))
    }, (err: unknown) => {
      if (controller.signal.aborted) return
      const errorName = err instanceof Error ? err.name : typeof err
      console.warn(`[ui-avenlo-memory] memory capsule action failed (${errorName})`)
      setItemStates(prev => ({ ...prev, [key]: { state: 'failed', message: failMessage } }))
    }).finally(() => {
      controllersRef.current.delete(controller)
    })
  }

  const startEdit = (key: string, currentText: string): void => {
    setEditingKey(key)
    setEditDraft(currentText)
  }

  const isItemBusyAcrossGroups = (id: string): boolean => (
    itemStates[`captured:${id}`]?.state === 'busy' || itemStates[`recalled:${id}`]?.state === 'busy'
  )

  const commitEdit = (item: TurnCapsuleMemoryItem, key: string): void => {
    if (onCorrect === undefined || isItemBusyAcrossGroups(item.id) || revertedIds.has(item.id)) return
    const nextText = editDraft.trim()
    if (nextText.length === 0) return
    runItemAction(
      key,
      signal => onCorrect(item.id, nextText, signal),
      () => {
        setEditingKey(current => (current === key ? null : current))
        setEditDraft('')
        return { state: 'edited', text: nextText }
      },
      t('turnCapsuleActionFailed'),
    )
  }

  const handleEditKeyDown = (event: KeyboardEvent<HTMLInputElement>, item: TurnCapsuleMemoryItem, key: string): void => {
    if (event.key === 'Enter' && !isImeComposing(event)) {
      event.preventDefault()
      commitEdit(item, key)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setEditingKey(null)
      setEditDraft('')
    }
  }

  const renderSection = (title: string, items: readonly TurnCapsuleMemoryItem[]) => {
    if (items.length === 0) return null
    return (
      <section className={css.section} aria-label={title}>
        <h4 className={css.sectionTitle}>{title}</h4>
        <ul className={css.list}>
          {items.map((item) => {
            const key = itemCompositeKey(item)
            const entry = itemStates[key] ?? { state: 'idle' }
            const displayedText = entry.state === 'edited' ? entry.text : item.summary
            const siblingBusy = isItemBusyAcrossGroups(item.id)
            const muted = entry.state === 'muted'
            const reverted = revertedIds.has(item.id)
            const durable = isDurableMemoryId(item.id)
            const locked = siblingBusy || reverted || !durable
            const isEditing = editingKey === key
            return (
              <li
                key={key}
                className={css.item}
                data-muted={muted ? 'true' : undefined}
                data-reverted={reverted ? 'true' : undefined}
              >
                {isEditing ? (
                  <div className={css.editForm}>
                    <input
                      type="text"
                      className={css.editInput}
                      value={editDraft}
                      aria-label={t('turnCapsuleEditInputAria')}
                      onChange={(event) => { setEditDraft(event.target.value) }}
                      onKeyDown={(event) => { handleEditKeyDown(event, item, key) }}
                    />
                    <div className={css.actions}>
                      <button
                        type="button"
                        className={css.primaryBtn}
                        disabled={siblingBusy || editDraft.trim().length === 0}
                        onClick={() => { commitEdit(item, key) }}
                      >
                        {t('turnCapsuleSaveEdit')}
                      </button>
                      <button
                        type="button"
                        className={css.actionBtn}
                        disabled={siblingBusy}
                        onClick={() => {
                          setEditingKey(null)
                          setEditDraft('')
                        }}
                      >
                        {t('cancel')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className={css.summary}>{displayedText}</p>
                )}
                {!isEditing && (
                  <div className={css.actions}>
                    {onCorrect !== undefined && (
                      <button
                        type="button"
                        className={css.actionBtn}
                        disabled={locked}
                        title={!durable ? t('turnCapsuleReadOnlyHint') : undefined}
                        onClick={() => { startEdit(key, displayedText) }}
                      >
                        {t('turnCapsuleEdit')}
                      </button>
                    )}
                    {onRevert !== undefined && (
                      <button
                        type="button"
                        className={css.actionBtn}
                        disabled={locked}
                        title={!durable ? t('turnCapsuleReadOnlyHint') : undefined}
                        onClick={() => {
                          runItemAction(
                            key,
                            signal => onRevert(item.id, item.kind, signal),
                            () => {
                              setRevertedIds(prev => (prev.has(item.id) ? prev : new Set(prev).add(item.id)))
                              setEditingKey(current => (
                                current === `captured:${item.id}` || current === `recalled:${item.id}` ? null : current
                              ))
                              return { state: 'idle' }
                            },
                            t('turnCapsuleActionFailed'),
                          )
                        }}
                      >
                        {t(item.kind === 'captured' ? 'turnCapsuleRevert' : 'turnCapsuleForget')}
                      </button>
                    )}
                    {onMuteForSession !== undefined && (
                      <button
                        type="button"
                        className={css.actionBtn}
                        disabled={locked || muted}
                        title={!durable ? t('turnCapsuleReadOnlyHint') : undefined}
                        onClick={() => {
                          runItemAction(
                            key,
                            signal => onMuteForSession(item.id, signal),
                            () => ({ state: 'muted' }),
                            t('turnCapsuleActionFailed'),
                          )
                        }}
                      >
                        {t('memoryAttributionMute')}
                      </button>
                    )}
                  </div>
                )}
                {reverted && <span role="status" className={css.statusText}>{t('turnCapsuleReverted')}</span>}
                {!reverted && entry.state === 'edited' && <span role="status" className={css.statusText}>{t('turnCapsuleEdited')}</span>}
                {!reverted && entry.state === 'muted' && (
                  <span role="status" className={css.statusText}>{t('memoryAttributionMuted')}</span>
                )}
                {!reverted && entry.state === 'failed' && <span role="alert" className={css.errorText}>{entry.message}</span>}
              </li>
            )
          })}
        </ul>
      </section>
    )
  }

  const label = t('turnCapsuleSummary', { saved: capturedCount, used: recalledCount })
  const hasItems = capturedItems.length > 0 || recalledItems.length > 0
  const panelNode = open ? (
    <div
      id={panelId}
      ref={panelRef}
      role="dialog"
      aria-label={t('turnCapsuleTitle')}
      className={css.popover}
      style={popoverPosition ?? HIDDEN_POPOVER_STYLE}
      data-avenlo-memory-turn-popover=""
    >
      <div className={css.header}>
        <h3 className={css.title}>{t('turnCapsuleTitle')}</h3>
        <button
          type="button"
          className={css.closeBtn}
          onClick={() => { closePopover(true) }}
        >
          {t('close')}
        </button>
      </div>
      {hasItems ? (
        <>
          {renderSection(t('turnCapsuleSavedSection', { count: capturedItems.length }), capturedItems)}
          {renderSection(t('turnCapsuleUsedSection', { count: recalledItems.length }), recalledItems)}
        </>
      ) : (
        <p className={css.emptyHint}>{t('turnCapsuleNoSummaries')}</p>
      )}
    </div>
  ) : null

  return (
    <div ref={rootRef} className={css.root} data-avenlo-memory-turn-capsule="">
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => { setOpen(current => !current) }}
      >
        {label}
      </button>
      {panelNode !== null && (typeof document !== 'undefined' ? createPortal(panelNode, document.body) : panelNode)}
    </div>
  )
}
