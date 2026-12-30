/** Structured memory digest card displaying consolidation timestamps, conversation source spans, and per-item actions. */
import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import type { MemoryCategory } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { formatMemoryTime } from './MemoryRecordRow.tsx'
import type { MemoryKey, NS } from './locales.ts'
import css from './MemoryDigestCard.module.css'

/** One newly consolidated memory write that can be reverted with one click. */
export interface MemoryDigestCommittedItem {
  readonly id: string
  readonly text: string
  readonly summarizedAt?: string | undefined
  readonly sourceRefs: readonly string[]
}

/** One pending memory draft presented with its summary timestamp and conversation source spans. */
export interface MemoryDigestDraftItem {
  readonly id: string
  readonly text: string
  readonly category?: MemoryCategory | undefined
  readonly createdAt?: string | undefined
  readonly seqs?: readonly number[] | undefined
  readonly isManualSource?: boolean | undefined
  readonly sourceDetail?: string | undefined
  readonly sourceRefs?: readonly string[] | undefined
  readonly reason?: string | undefined
}

/** Buffered unconsolidated cue counter and last dream consolidation date. */
export interface MemoryDigestCueInfo {
  readonly count: number
  readonly shouldPrompt: boolean
  readonly lastDreamDay?: string | undefined
}

/** Props accepted by {@link MemoryDigestCard}. */
export interface MemoryDigestCardProps {
  readonly t: TranslateNS<typeof NS>
  readonly cueInfo?: MemoryDigestCueInfo | undefined
  readonly committedItems?: readonly MemoryDigestCommittedItem[] | undefined
  readonly draftItems?: readonly MemoryDigestDraftItem[] | undefined
  readonly skippedReason?: string | undefined
  readonly busy?: boolean | undefined
  readonly selectedDraftIds?: ReadonlySet<string> | undefined
  readonly onToggleSelectDraft?: ((id: string, checked: boolean) => void) | undefined
  readonly onApproveDraft?: ((id: string) => void | Promise<void>) | undefined
  readonly onRejectDraft?: ((id: string) => void | Promise<void>) | undefined
  readonly onUndoCommitted?: ((id: string) => void | Promise<void>) | undefined
  readonly onDismissCue?: (() => void | Promise<void>) | undefined
  readonly emptyHintKey?: MemoryKey | undefined
  readonly hideChrome?: boolean | undefined
}

const SKIPPED_REASON_KEYS: ReadonlyMap<string, MemoryKey> = new Map<string, MemoryKey>([
  ['in-flight', 'digestSkipInFlight'],
  ['empty', 'digestSkipEmpty'],
  ['no-unconsolidated-cues', 'digestSkipEmpty'],
  ['parse-failed', 'digestSkipParseFailed'],
  ['llm-failed', 'digestSkipLlmFailed'],
  ['candidates-rejected', 'digestSkipCandidatesRejected'],
  ['no-model', 'digestSkipNoModel'],
  ['model-unavailable', 'digestSkipNoModel'],
  ['agent-busy', 'digestSkipAgentBusy'],
  ['missing-session-id', 'digestSkipMissingSession'],
  ['missing-root-session', 'digestSkipMissingSession'],
  ['silent', 'digestSkipSilent'],
  ['voice-active', 'digestSkipVoiceActive'],
  ['no-verified-user-sources', 'digestSkipNoVerifiedSources'],
  ['session-query-unavailable', 'digestSkipSessionQueryUnavailable'],
  ['already-dreamed-today', 'digestSkipAlreadyDreamed'],
  ['stale-write-gate', 'digestSkipStaleWriteGate'],
  ['parse-failed-backoff', 'digestSkipParseFailedBackoff'],
])

/**
 * 将记忆整理跳过原因代码映射为友好的本地化中文/英文说明；未知自由文本按原样收敛返回。
 * @param t - 记忆模块本地化翻译函数。
 * @param rawReason - 后端或降级路径返回的跳过原因。
 * @returns 可直接呈现给用户的友好说明。
 */
export function formatConsolidationSkippedReason(t: TranslateNS<typeof NS>, rawReason: string): string {
  const trimmed = rawReason.trim()
  if (trimmed === '') return t('digestSkipEmpty')
  const mappedKey = SKIPPED_REASON_KEYS.get(trimmed)
  return mappedKey === undefined ? trimmed : t(mappedKey)
}

function formatWhen(t: TranslateNS<typeof NS>, rawTimestamp?: string): string {
  if (rawTimestamp === undefined || rawTimestamp.trim() === '') return t('digestJustNow')
  return t('digestTimeAt', { time: formatMemoryTime(rawTimestamp) })
}

function formatOriginSpan(
  t: TranslateNS<typeof NS>,
  options: {
    readonly seqs?: readonly number[] | undefined
    readonly sourceRefs?: readonly string[] | undefined
    readonly isManualSource?: boolean | undefined
  },
): string {
  const validSeqs = options.seqs?.filter(seq => Number.isFinite(seq)) ?? []
  if (validSeqs.length === 1) {
    return t('digestFromSeqSingle', { seq: validSeqs[0] ?? 0 })
  }
  if (validSeqs.length > 1) {
    const start = Math.min(...validSeqs)
    const end = Math.max(...validSeqs)
    return t('digestFromSeqRange', { start, end, count: validSeqs.length })
  }
  const refs = options.sourceRefs?.map(ref => ref.trim()).filter(Boolean) ?? []
  if (refs.length > 0) {
    return t('digestFromRefs', { count: refs.length, refs: refs.slice(0, 3).join(', ') })
  }
  if (options.isManualSource === true) {
    return t('digestFromManual')
  }
  return t('digestFromConversation')
}

/**
 * Render consolidated memories and pending drafts with explicit consolidation timing,
 * source conversation references, and non-nested action buttons.
 * @param props - Digest items, cue counters, and human review/undo callbacks.
 * @returns Structured digest card or inline list.
 */
export function MemoryDigestCard({
  t,
  cueInfo,
  committedItems = [],
  draftItems = [],
  skippedReason,
  busy = false,
  selectedDraftIds,
  onToggleSelectDraft,
  onApproveDraft,
  onRejectDraft,
  onUndoCommitted,
  onDismissCue,
  emptyHintKey = 'digestEmpty',
  hideChrome = false,
}: MemoryDigestCardProps): React.JSX.Element {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [undoneIds, setUndoneIds] = useState<ReadonlySet<string>>(() => new Set())
  const [actionFailed, setActionFailed] = useState(false)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runItemAction = async (id: string, operation: () => void | Promise<void>, markUndone = false): Promise<void> => {
    if (busy || inFlightRef.current || busyId !== null) return
    inFlightRef.current = true
    setBusyId(id)
    setActionFailed(false)
    try {
      await operation()
      if (!mountedRef.current) return
      if (markUndone) {
        setUndoneIds((prev) => {
          const next = new Set(prev)
          next.add(id)
          return next
        })
      }
    } catch (error) {
      if (mountedRef.current && !(error instanceof Error && error.name === 'AbortError')) {
        setActionFailed(true)
      }
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) {
        setBusyId(current => (current === id ? null : current))
      }
    }
  }

  const hasCuePrompt = cueInfo !== undefined && cueInfo.count > 0 && cueInfo.shouldPrompt
  const hasLastDream = typeof cueInfo?.lastDreamDay === 'string' && cueInfo.lastDreamDay.trim().length > 0
  const isEmpty = committedItems.length === 0 && draftItems.length === 0
  const controlsDisabled = busy || busyId !== null

  const bodyContent = (
    <>
      {!hideChrome && (
        <header className={css.header}>
          <div className={css.headingGroup}>
            <h4 className={css.heading}>{t('digestCardHeading')}</h4>
          </div>
          {hasLastDream && (
            <small className={css.dreamMeta}>{t('digestLastDream', { day: cueInfo.lastDreamDay ?? '' })}</small>
          )}
        </header>
      )}

      {hasCuePrompt && (
        <div className={css.cueBanner} data-avenlo-cue-prompt="">
          <span className={css.cueText}>{t('digestCuePrompt', { count: cueInfo.count })}</span>
          {onDismissCue !== undefined && (
            <button
              type="button"
              className={css.dismissBtn}
              disabled={controlsDisabled}
              onClick={() => { void runItemAction('__dismiss_cue__', () => onDismissCue()) }}
            >
              {t('digestDismissCue')}
            </button>
          )}
        </div>
      )}

      {actionFailed && (
        <div className={css.cueBanner} role="alert">
          <span>{t('digestActionFailed')}</span>
          <button
            type="button"
            className={css.dismissBtn}
            onClick={() => { setActionFailed(false) }}
          >
            {t('close')}
          </button>
        </div>
      )}

      {skippedReason !== undefined && skippedReason.trim() !== '' && isEmpty && (
        <p className={css.emptyLine}>
          {SKIPPED_REASON_KEYS.has(skippedReason.trim())
            ? formatConsolidationSkippedReason(t, skippedReason)
            : t('digestSkipped', { reason: skippedReason.trim() })}
        </p>
      )}

      {isEmpty && (skippedReason === undefined || skippedReason.trim() === '') && (
        <p className={css.emptyLine}>{t(emptyHintKey)}</p>
      )}

      {!isEmpty && (
        <ul className={css.list}>
          {committedItems.map((item) => {
            const undone = undoneIds.has(item.id)
            const whenStr = formatWhen(t, item.summarizedAt)
            const originStr = formatOriginSpan(t, { sourceRefs: item.sourceRefs })
            return (
              <li key={`committed-${item.id}`} className={css.itemRow} data-digest-item="committed">
                <div className={css.itemTop}>
                  <span className={css.itemBody}>{item.text}</span>
                </div>
                <div className={css.itemFooter}>
                  <div className={css.originMeta}>
                    <span className={css.stateBadge} data-kind={undone ? 'undone' : 'committed'}>
                      {t(undone ? 'digestUndone' : 'digestCommittedBadge')}
                    </span>
                    <span>{whenStr} · {originStr}</span>
                  </div>
                  {onUndoCommitted !== undefined && !undone && (
                    <div className={css.itemActions}>
                      <button
                        type="button"
                        className={css.undoBtn}
                        disabled={controlsDisabled}
                        onClick={() => { void runItemAction(item.id, () => onUndoCommitted(item.id), true) }}
                      >
                        {t('digestUndo')}
                      </button>
                    </div>
                  )}
                </div>
              </li>
            )
          })}

          {draftItems.map((draft) => {
            const whenStr = formatWhen(t, draft.createdAt)
            const originStr = formatOriginSpan(t, {
              seqs: draft.seqs,
              sourceRefs: draft.sourceRefs,
              isManualSource: draft.isManualSource,
            })
            const selectable = onToggleSelectDraft !== undefined && selectedDraftIds !== undefined
            return (
              <li key={`draft-${draft.id}`} className={css.itemRow} data-digest-item="draft">
                <div className={css.itemTop}>
                  {selectable ? (
                    <label className={css.checkLabel}>
                      <input
                        className={css.checkbox}
                        type="checkbox"
                        aria-label={t('select', { text: draft.text })}
                        checked={selectedDraftIds.has(draft.id)}
                        disabled={controlsDisabled}
                        onChange={(event) => {
                          onToggleSelectDraft(draft.id, event.currentTarget.checked)
                        }}
                      />
                      <span className={css.itemBody}>{draft.text}</span>
                    </label>
                  ) : (
                    <span className={css.itemBody}>{draft.text}</span>
                  )}
                </div>
                <div className={css.itemFooter}>
                  <div className={css.originMeta}>
                    <span className={css.stateBadge} data-kind="draft">{t('digestDraftBadge')}</span>
                    {draft.category !== undefined && <span>{t(draft.category)}</span>}
                    <span>{whenStr} · {originStr}</span>
                    {draft.sourceDetail !== undefined && draft.sourceDetail.trim() !== '' && (
                      <span>· {t('source', { source: draft.sourceDetail })}</span>
                    )}
                    {draft.reason !== undefined && draft.reason.trim() !== '' && (
                      <span>· {draft.reason.trim()}</span>
                    )}
                  </div>
                  {(onApproveDraft !== undefined || onRejectDraft !== undefined) && (
                    <div className={css.itemActions}>
                      {onApproveDraft !== undefined && (
                        <button
                          type="button"
                          className={css.approveBtn}
                          disabled={controlsDisabled}
                          onClick={() => { void runItemAction(draft.id, () => onApproveDraft(draft.id)) }}
                        >
                          {t('digestApprove')}
                        </button>
                      )}
                      {onRejectDraft !== undefined && (
                        <button
                          type="button"
                          className={css.rejectBtn}
                          disabled={controlsDisabled}
                          onClick={() => { void runItemAction(draft.id, () => onRejectDraft(draft.id)) }}
                        >
                          {t('digestReject')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )

  if (hideChrome) {
    return <div className={css.inlineListHost} data-avenlo-memory-digest="inline">{bodyContent}</div>
  }
  return (
    <section className={css.card} aria-label={t('digestCardHeading')} data-avenlo-memory-digest="card">
      {bodyContent}
    </section>
  )
}
