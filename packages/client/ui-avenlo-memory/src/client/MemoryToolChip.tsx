/** Inline `tool.call.toolview` card for memory search recall attribution and memory write/forget actions. */
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  IconEditOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  AvenloActionChip,
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryKey } from './locales.ts'
import {
  detectToolViewLocale,
  extractToolErrorMessage,
  formatCategoryLabel,
  formatScopeLabel,
  lifecycleStatusLabel,
  readToolArgString,
  readToolArgValue,
  resolveBaseToolStatus,
  translateToolView,
  useSafeToolDisclosure,
  type ToolBlockLike,
  type ToolViewLocale,
  type UseDisclosureLike,
} from './toolview-locales.ts'
import css from './MemoryToolChip.module.css'

interface RecalledItemSummary {
  readonly id: string
  readonly text: string
}

interface ParsedWritePayload {
  readonly state?: string | undefined
  readonly id?: string | undefined
  readonly duplicate?: boolean | undefined
  readonly discarded?: boolean | undefined
  readonly cancelled?: boolean | undefined
  readonly text?: string | undefined
  readonly category?: string | undefined
  readonly scope?: unknown
  readonly forgottenCount?: number | undefined
  readonly reasons?: readonly string[] | undefined
  readonly notice?: string | undefined
  readonly degradedReason?: string | undefined
}

interface ParsedSearchPayload {
  readonly items: readonly RecalledItemSummary[]
  readonly note?: string | undefined
}

/** Runtime shape passed by `ui-tool` to `tool.call.toolview` plus injected undo and session-mute callbacks. */
export interface MemoryToolChipProps {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly toolName: string
  readonly block: ToolBlockLike
  readonly sessionId: SessionId
  readonly t: (key: MemoryKey, params?: Record<string, string | number>) => string
  readonly undoMemoryWrite: (sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>
  readonly muteMemoryForSession?: ((sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly unmuteMemoryForSession?: ((sessionId: SessionId, memoryId: string, signal: AbortSignal) => Promise<void>) | undefined
  readonly initialMutedIds?: readonly string[] | undefined
  readonly getMutedIds?: (() => readonly string[]) | undefined
  readonly subscribeMutedIds?: ((listener: () => void) => () => void) | undefined
  readonly hydrateMutedIds?: ((signal: AbortSignal) => Promise<void>) | undefined
  readonly openMemoryPanel?: ((sessionId: SessionId) => void) | undefined
  readonly useDisclosure?: UseDisclosureLike | undefined
  readonly inspect?: (() => void) | undefined
  readonly callId?: string | undefined
}

const EMPTY_SEARCH_PAYLOAD: ParsedSearchPayload = { items: [] }
const EMPTY_WRITE_PAYLOAD: ParsedWritePayload = {}
const EMPTY_MUTED_IDS: readonly string[] = []
const subscribeMutedNoop = (): (() => void) => () => {}
const getEmptyMutedIds = (): readonly string[] => EMPTY_MUTED_IDS

function readNonEmptyId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function cleanRecalledCopy(raw: string): string {
  return raw
    .replace(/^\[CODE_DRIFTED\]\s*/u, '')
    .replace(/^\[OTHER_WORKSPACE_REFERENCE:[^\]]*\]\s*/u, '')
    .trim()
}

function extractNestedRecord(parsed: Record<string, unknown>, state: unknown): Record<string, unknown> | undefined {
  const keys = state === 'draft' ? (['draft', 'record'] as const) : (['record', 'draft'] as const)
  for (const key of keys) {
    const candidate = parsed[key]
    if (isPlainRecord(candidate)) return candidate
  }
  return undefined
}

function parseWritePayload(block: ToolBlockLike): ParsedWritePayload {
  const rawText = extractFirstTextContent(block.content)
  if (rawText.length === 0) return EMPTY_WRITE_PAYLOAD
  const parsed = parseToolJsonObject(rawText)
  if (parsed === null) return EMPTY_WRITE_PAYLOAD

  const state = typeof parsed.state === 'string' ? parsed.state : undefined
  const nested = extractNestedRecord(parsed, state)
  const id = readNonEmptyId(parsed.id) ?? (nested !== undefined ? readNonEmptyId(nested.id) : undefined)
  const nestedText = nested !== undefined && typeof nested.text === 'string' && nested.text.trim().length > 0
    ? nested.text.trim()
    : undefined
  const text = typeof parsed.text === 'string' && parsed.text.trim().length > 0
    ? parsed.text.trim()
    : nestedText
  const nestedCategory = nested !== undefined && typeof nested.category === 'string' ? nested.category : undefined
  const category = typeof parsed.category === 'string' ? parsed.category : nestedCategory
  const scope = parsed.scope ?? nested?.scope
  const forgottenCount = Array.isArray(parsed.forgotten) ? parsed.forgotten.length : undefined
  const reasons = Array.isArray(parsed.reasons)
    ? parsed.reasons.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : undefined
  const notice = typeof parsed.notice === 'string' && parsed.notice.trim().length > 0 ? parsed.notice.trim() : undefined
  const degradedReason = typeof parsed.degradedReason === 'string' && parsed.degradedReason.trim().length > 0
    ? parsed.degradedReason.trim()
    : undefined

  return {
    state,
    id,
    duplicate: typeof parsed.duplicate === 'boolean' ? parsed.duplicate : undefined,
    discarded: parsed.discarded === true || state === 'discarded',
    cancelled: parsed.cancelled === true || state === 'cancelled',
    text,
    category,
    scope,
    forgottenCount,
    reasons,
    notice,
    degradedReason,
  }
}

function parseSearchPayload(block: ToolBlockLike): ParsedSearchPayload {
  const rawText = extractFirstTextContent(block.content)
  if (rawText.length === 0) return EMPTY_SEARCH_PAYLOAD
  const parsed = parseToolJsonObject(rawText)
  if (parsed === null) return EMPTY_SEARCH_PAYLOAD

  const note = typeof parsed.note === 'string' && parsed.note.trim().length > 0 ? parsed.note.trim() : undefined
  if (!Array.isArray(parsed.records)) return { items: [], note }

  const items: RecalledItemSummary[] = []
  const seen = new Set<string>()
  for (const entry of parsed.records) {
    if (!isPlainRecord(entry)) continue
    const id = readNonEmptyId(entry.id)
    const text = typeof entry.text === 'string' ? cleanRecalledCopy(entry.text) : ''
    if (id === undefined || text.length === 0 || seen.has(id)) continue
    seen.add(id)
    items.push({ id, text })
  }
  return { items, note }
}

function readArgIdsCount(block: ToolBlockLike): number | undefined {
  const ids = readToolArgValue(block, 'ids')
  if (!Array.isArray(ids)) return undefined
  return ids.length
}

function formatForgetSummary(locale: ToolViewLocale, count: number, isRunning: boolean): string {
  if (isRunning) return translateToolView(locale, 'memoryForgetPreparing', { count })
  if (count === 1) return translateToolView(locale, 'memoryForgetSingle')
  return translateToolView(locale, 'memoryForgetCount', { count })
}

function resolveWriteActionKey(toolName: string): MemoryKey {
  if (toolName === 'avenlo_memory_correct') return 'memoryChipCorrect'
  if (toolName === 'avenlo_memory_forget') return 'memoryChipForget'
  return 'memoryChipRemember'
}

function renderMemoryIcon(toolName: string) {
  if (toolName === 'avenlo_memory_search') return <IconSearchOutlineRegular size={16} />
  if (toolName === 'avenlo_memory_correct') return <IconEditOutlineRegular size={16} />
  if (toolName === 'avenlo_memory_forget') return <IconTrashOutlineRegular size={16} />
  return <IconSparkleRegular size={16} />
}

/**
 * Compact inline chip rendered inside conversation turns for `avenlo_memory_search`,
 * `avenlo_memory_remember`, `avenlo_memory_correct`, and `avenlo_memory_forget`.
 * @param props - Tool call stage props and injected Session undo/mute handlers.
 * @returns Disclosure-backed action chip with full lifecycle handling, recall attribution, and `[撤销]`.
 */
export const MemoryToolChip = memo(function MemoryToolChip({
  phase,
  toolName,
  block,
  sessionId,
  t,
  undoMemoryWrite,
  muteMemoryForSession,
  unmuteMemoryForSession,
  initialMutedIds,
  getMutedIds,
  subscribeMutedIds,
  hydrateMutedIds,
  openMemoryPanel,
  useDisclosure,
  inspect,
}: MemoryToolChipProps) {
  const disclosure = useSafeToolDisclosure(useDisclosure)
  const [undoEntry, setUndoEntry] = useState<{ readonly id: string; readonly status: 'busy' | 'undone' | 'failed' } | null>(null)
  const [mutedMap, setMutedMap] = useState<Readonly<Record<string, 'idle' | 'muting' | 'muted' | 'mute_failed' | 'unmuting' | 'unmute_failed'>>>({})
  const controllerRef = useRef<AbortController | null>(null)
  const muteControllersRef = useRef<Set<AbortController>>(new Set())
  const subscribedMutedIds = useSyncExternalStore(
    subscribeMutedIds ?? subscribeMutedNoop,
    getMutedIds ?? getEmptyMutedIds,
    getEmptyMutedIds,
  )

  useEffect(() => {
    if (toolName !== 'avenlo_memory_search' || hydrateMutedIds === undefined) return
    const controller = new AbortController()
    void hydrateMutedIds(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        console.warn('[avenlo-memory] Failed to hydrate session muted ids', error instanceof Error ? error.name : 'unknown')
      }
    })
    return () => { controller.abort() }
  }, [toolName, sessionId, hydrateMutedIds])

  const externalMutedSet = useMemo(() => {
    const next = new Set<string>(subscribedMutedIds)
    if (initialMutedIds !== undefined) {
      for (const id of initialMutedIds) next.add(id)
    }
    return next
  }, [initialMutedIds, subscribedMutedIds])

  useEffect(() => () => {
    controllerRef.current?.abort()
    for (const ctrl of muteControllersRef.current) ctrl.abort()
    muteControllersRef.current.clear()
  }, [])

  const locale = useMemo(() => detectToolViewLocale(t('close')), [t])
  const baseStatus = resolveBaseToolStatus(phase, block)
  const inspectLabel = translateToolView(locale, 'inspectCall')

  const searchPayload = useMemo(
    () => (toolName === 'avenlo_memory_search' && baseStatus === 'done'
      ? parseSearchPayload(block)
      : EMPTY_SEARCH_PAYLOAD),
    [toolName, baseStatus, block],
  )
  const writePayload = useMemo(
    () => (toolName !== 'avenlo_memory_search' && baseStatus === 'done'
      ? parseWritePayload(block)
      : EMPTY_WRITE_PAYLOAD),
    [toolName, baseStatus, block],
  )

  const argQuery = useMemo(
    () => (toolName === 'avenlo_memory_search' ? readToolArgString(block, 'query') : undefined),
    [toolName, block],
  )
  const argText = useMemo(
    () => (toolName === 'avenlo_memory_remember' || toolName === 'avenlo_memory_correct'
      ? readToolArgString(block, 'text')
      : undefined),
    [toolName, block],
  )
  const argIdsCount = useMemo(
    () => (toolName === 'avenlo_memory_forget' ? readArgIdsCount(block) : undefined),
    [toolName, block],
  )

  if (toolName === 'avenlo_memory_search') {
    const querySummary = argQuery !== undefined ? truncateInline(argQuery, 56) : undefined
    if (baseStatus === 'preparing' || baseStatus === 'running') {
      return (
        <AvenloActionChip
          toolName={toolName}
          icon={renderMemoryIcon(toolName)}
          title={translateToolView(locale, 'memorySearchTitle')}
          summary={querySummary}
          status={baseStatus}
          statusLabel={lifecycleStatusLabel(locale, baseStatus)}
          open={disclosure.expanded}
          onToggle={disclosure.toggle}
          inspect={inspect}
          inspectLabel={inspectLabel}
        />
      )
    }
    if (baseStatus === 'error' || baseStatus === 'stopped') {
      const fallbackKey = baseStatus === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'
      return (
        <AvenloActionChip
          toolName={toolName}
          icon={renderMemoryIcon(toolName)}
          title={translateToolView(locale, 'memorySearchTitle')}
          summary={querySummary}
          status={baseStatus}
          statusLabel={lifecycleStatusLabel(locale, baseStatus)}
          errorText={extractToolErrorMessage(block, translateToolView(locale, fallbackKey))}
          open={disclosure.expanded}
          onToggle={disclosure.toggle}
          inspect={inspect}
          inspectLabel={inspectLabel}
        />
      )
    }

    const recalledItems = searchPayload.items
    if (recalledItems.length === 0) {
      return (
        <AvenloActionChip
          toolName={toolName}
          icon={renderMemoryIcon(toolName)}
          title={translateToolView(locale, 'memorySearchTitle')}
          summary={querySummary}
          status="done"
          statusLabel={translateToolView(locale, 'memorySearchEmpty')}
          open={disclosure.expanded}
          onToggle={disclosure.toggle}
          inspect={inspect}
          inspectLabel={inspectLabel}
        >
          {searchPayload.note !== undefined && <p className={css.detailNote}>{searchPayload.note}</p>}
        </AvenloActionChip>
      )
    }

    const isItemMuted = (memoryId: string): boolean => {
      const local = mutedMap[memoryId]
      if (local === 'muted' || local === 'unmuting' || local === 'unmute_failed') return true
      if (local === 'idle' || local === 'muting' || local === 'mute_failed') return false
      return externalMutedSet.has(memoryId)
    }

    const handleMute = (memoryId: string): void => {
      if (muteMemoryForSession === undefined) return
      const existingState = mutedMap[memoryId]
      if (existingState === 'muting' || existingState === 'unmuting' || isItemMuted(memoryId)) return
      const controller = new AbortController()
      muteControllersRef.current.add(controller)
      setMutedMap(prev => ({ ...prev, [memoryId]: 'muting' }))
      void muteMemoryForSession(sessionId, memoryId, controller.signal).then(() => {
        if (!controller.signal.aborted) {
          setMutedMap((prev) => {
            if (subscribeMutedIds !== undefined) {
              const { [memoryId]: _removed, ...rest } = prev
              return rest
            }
            return { ...prev, [memoryId]: 'muted' }
          })
        }
      }, () => {
        if (!controller.signal.aborted) {
          setMutedMap(prev => ({ ...prev, [memoryId]: 'mute_failed' }))
        }
      }).finally(() => {
        muteControllersRef.current.delete(controller)
      })
    }

    const handleUnmute = (memoryId: string): void => {
      if (unmuteMemoryForSession === undefined) return
      const existingState = mutedMap[memoryId]
      if (existingState === 'muting' || existingState === 'unmuting' || !isItemMuted(memoryId)) return
      const controller = new AbortController()
      muteControllersRef.current.add(controller)
      setMutedMap(prev => ({ ...prev, [memoryId]: 'unmuting' }))
      void unmuteMemoryForSession(sessionId, memoryId, controller.signal).then(() => {
        if (!controller.signal.aborted) {
          setMutedMap((prev) => {
            if (subscribeMutedIds !== undefined) {
              const { [memoryId]: _removed, ...rest } = prev
              return rest
            }
            return { ...prev, [memoryId]: 'idle' }
          })
        }
      }, () => {
        if (!controller.signal.aborted) {
          setMutedMap(prev => ({ ...prev, [memoryId]: 'unmute_failed' }))
        }
      }).finally(() => {
        muteControllersRef.current.delete(controller)
      })
    }

    return (
      <AvenloActionChip
        toolName={toolName}
        icon={renderMemoryIcon(toolName)}
        title={t('memoryAttributionSummary', { count: recalledItems.length })}
        summary={querySummary}
        status="done"
        open={disclosure.expanded}
        onToggle={disclosure.toggle}
        inspect={inspect}
        inspectLabel={inspectLabel}
      >
        <ul className={css.attributionList}>
          {recalledItems.map((item) => {
            const muteStatus = mutedMap[item.id]
            const isMutedVisual = isItemMuted(item.id)
            return (
              <li key={item.id} className={css.attributionItem} data-muted={isMutedVisual ? 'true' : undefined}>
                <span className={css.attributionText}>{item.text}</span>
                <span className={css.attributionActions}>
                  {muteMemoryForSession !== undefined && !isMutedVisual && (
                    <button
                      type="button"
                      className={css.inlineActionBtn}
                      disabled={muteStatus === 'muting'}
                      aria-label={t('memoryAttributionMuteAria', { text: item.text })}
                      onClick={() => { handleMute(item.id) }}
                    >
                      {t('memoryAttributionMute')}
                    </button>
                  )}
                  {isMutedVisual && (
                    <span className={css.status}>{t('memoryAttributionMuted')}</span>
                  )}
                  {unmuteMemoryForSession !== undefined && isMutedVisual && (
                    <button
                      type="button"
                      className={css.inlineActionBtn}
                      disabled={muteStatus === 'unmuting'}
                      aria-label={t('memoryAttributionUnmuteAria', { text: item.text })}
                      onClick={() => { handleUnmute(item.id) }}
                    >
                      {t('memoryAttributionUnmute')}
                    </button>
                  )}
                  {muteStatus === 'mute_failed' && <span className={css.status} role="alert">{t('memoryAttributionMuteFailed')}</span>}
                  {muteStatus === 'unmute_failed' && <span className={css.status} role="alert">{t('memoryAttributionUnmuteFailed')}</span>}
                  {openMemoryPanel !== undefined && (
                    <button
                      type="button"
                      className={css.inlineActionBtn}
                      aria-label={t('memoryAttributionOpenAria')}
                      onClick={() => { openMemoryPanel(sessionId) }}
                    >
                      {t('memoryAttributionEdit')}
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      </AvenloActionChip>
    )
  }

  const actionTitle = t(resolveWriteActionKey(toolName))
  const isForget = toolName === 'avenlo_memory_forget'
  const effectiveText = writePayload.text ?? argText ?? ''
  const forgetCount = writePayload.forgottenCount ?? argIdsCount
  const isRunning = baseStatus === 'preparing' || baseStatus === 'running'

  let summary: string | undefined
  if (isForget) {
    if (forgetCount !== undefined && forgetCount > 0) {
      summary = formatForgetSummary(locale, forgetCount, isRunning)
    }
  } else if (effectiveText.length > 0) {
    summary = truncateInline(effectiveText, 72)
  }

  const memoryId = writePayload.id
  const canUndo = baseStatus === 'done'
    && (toolName === 'avenlo_memory_remember' || toolName === 'avenlo_memory_correct')
    && memoryId !== undefined
    && writePayload.duplicate !== true
    && writePayload.discarded !== true
    && writePayload.cancelled !== true
    && writePayload.state !== 'draft'
    && writePayload.state !== 'cancelled'
  const undoState = memoryId !== undefined && undoEntry !== null && undoEntry.id === memoryId
    ? undoEntry.status
    : 'idle'

  let status: AvenloToolStatus = baseStatus
  let statusLabel = lifecycleStatusLabel(locale, baseStatus)
  let errorText: string | undefined

  if (baseStatus === 'error' || baseStatus === 'stopped') {
    const fallbackKey = baseStatus === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'
    errorText = extractToolErrorMessage(block, translateToolView(locale, fallbackKey))
  } else if (baseStatus === 'done') {
    if (writePayload.discarded === true) {
      status = 'stopped'
      statusLabel = translateToolView(locale, 'statusDiscarded')
    } else if (writePayload.cancelled === true) {
      status = 'stopped'
      statusLabel = translateToolView(locale, 'statusCancelled')
    } else if (writePayload.state === 'draft') {
      statusLabel = t('memoryChipDraft')
    } else if (writePayload.duplicate === true) {
      statusLabel = t('memoryChipDuplicate')
    } else if (canUndo && undoState === 'undone') {
      statusLabel = t('memoryChipUndone')
    }
  }

  const handleUndo = (): void => {
    if (!canUndo || undoState === 'busy' || undoState === 'undone') return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const targetId = memoryId
    setUndoEntry({ id: targetId, status: 'busy' })
    void undoMemoryWrite(sessionId, targetId, controller.signal).then(() => {
      if (!controller.signal.aborted) setUndoEntry({ id: targetId, status: 'undone' })
    }, () => {
      if (!controller.signal.aborted) setUndoEntry({ id: targetId, status: 'failed' })
    })
  }

  const showUndoButton = canUndo && undoState !== 'undone'
  const inlineActions = showUndoButton || undoState === 'failed'
    ? (
      <>
        {showUndoButton && (
          <button
            type="button"
            className={css.undoButton}
            disabled={undoState === 'busy'}
            onClick={handleUndo}
          >
            {t('memoryChipUndo')}
          </button>
        )}
        {undoState === 'failed' && <span className={css.status} role="alert">{t('memoryChipUndoFailed')}</span>}
      </>
    )
    : undefined

  let detailBody: ReactNode = null
  if (baseStatus === 'done') {
    if (isForget) {
      if (writePayload.cancelled === true) {
        detailBody = <p className={css.detailNote}>{translateToolView(locale, 'memoryForgetCancelledDetail')}</p>
      } else if (forgetCount !== undefined && forgetCount > 0) {
        detailBody = (
          <p className={css.detailNote}>
            {translateToolView(locale, 'memoryForgetDetailCount', { count: forgetCount })}
          </p>
        )
      }
    } else if (writePayload.discarded === true) {
      const reasonText = writePayload.reasons !== undefined && writePayload.reasons.length > 0
        ? writePayload.reasons.join(' · ')
        : translateToolView(locale, 'memoryDiscardedDetail')
      detailBody = <p className={css.detailNote}>{reasonText}</p>
    } else if (writePayload.cancelled === true) {
      detailBody = <p className={css.detailNote}>{translateToolView(locale, 'memoryCancelledDetail')}</p>
    } else {
      const catLabel = formatCategoryLabel(writePayload.category ?? readToolArgString(block, 'category'), locale)
      const scopeLabel = formatScopeLabel(writePayload.scope ?? readToolArgString(block, 'scope'), locale)
      const isTruncated = summary !== undefined && effectiveText.length > summary.length
      const noticeText = writePayload.notice ?? writePayload.degradedReason
      const hasDetailRows = isTruncated || catLabel.length > 0 || scopeLabel.length > 0
      if (hasDetailRows || noticeText !== undefined) {
        detailBody = (
          <>
            {noticeText !== undefined && (
              <p className={css.detailNote} data-degraded-reason={writePayload.degradedReason}>
                {noticeText}
              </p>
            )}
            {hasDetailRows && (
              <dl className={css.detailList}>
                {effectiveText.length > 0 && (
                  <div className={css.detailRow}>
                    <dt className={css.detailLabel}>{translateToolView(locale, 'memoryContentLabel')}</dt>
                    <dd className={css.detailValue}>{effectiveText}</dd>
                  </div>
                )}
                {catLabel.length > 0 && (
                  <div className={css.detailRow}>
                    <dt className={css.detailLabel}>{translateToolView(locale, 'memoryCategoryLabel')}</dt>
                    <dd className={css.detailValue}>{catLabel}</dd>
                  </div>
                )}
                {scopeLabel.length > 0 && (
                  <div className={css.detailRow}>
                    <dt className={css.detailLabel}>{translateToolView(locale, 'memoryScopeLabel')}</dt>
                    <dd className={css.detailValue}>{scopeLabel}</dd>
                  </div>
                )}
              </dl>
            )}
          </>
        )
      }
    }
  }

  return (
    <AvenloActionChip
      toolName={toolName}
      icon={renderMemoryIcon(toolName)}
      title={actionTitle}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      actions={inlineActions}
      errorText={errorText}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={inspect}
      inspectLabel={inspectLabel}
    >
      {detailBody}
    </AvenloActionChip>
  )
})
