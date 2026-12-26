import type React from 'react'
import type { MemoryDraft, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import { IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconClockOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import type { MemoryPageView } from './types.ts'
import { pendingDraftReasonKey } from './ui-helpers.ts'
import { Pagination } from './memory-entry-parts.tsx'
import { formatMemoryTime } from './MemoryRecordRow.tsx'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'

/** Show the complete proposal and any replacement or conflict before an approval is offered. */
export function PendingMemoryUpdates({ data, t, expanded, ready, onToggle, onApprove, onReject, onPage }: PropsLocale<typeof NS> & {
  data: MemoryPageView
  expanded: boolean
  ready: boolean
  onToggle: () => void
  onApprove: (draft: MemoryDraft) => void
  onReject: ((draft: MemoryDraft) => void) | undefined
  onPage: (page: number) => void
}): React.JSX.Element {
  const recordLookup = new Map([...data.history, ...data.approved].map(record => [record.id, record]))
  return (
    <section className={management.pendingUpdatesCard} aria-label={t('pendingUpdatesTitle')}>
      <div className={management.pendingUpdatesHeader}>
        <div className={management.pendingUpdatesTitleGroup}>
          <IconClockOutlineRegular size={16} />
          <h3 className={management.sectionTitle}>{t('memoryPendingHeading')}</h3>
          <span className={css.count}>{data.pendingTotal}</span>
        </div>
        <button
          type="button"
          className={management.pendingUpdatesToggle}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {t(expanded ? 'pendingUpdatesCollapse' : 'pendingUpdatesExpand')}
          <IconChevronDownOutlineRegular size={14} />
        </button>
      </div>
      {expanded && (
        <>
          <ul className={`${css.list} ${management.pendingUpdatesList}`}>
            {data.pending.map((draft) => {
              const reasonKey = pendingDraftReasonKey(draft)
              const replacedRecord = draft.replaces === undefined ? undefined : recordLookup.get(draft.replaces)
              const conflictPeers = (draft.conflictPeerIds ?? [])
                .map(peerId => recordLookup.get(peerId))
                .filter((peer): peer is MemoryRecord => peer !== undefined)
              return (
                <li key={draft.id} className={management.pendingDraftItem}>
                  <p className={management.pendingDraftText}>{draft.text}</p>
                  {replacedRecord !== undefined && (
                    <p className={management.pendingReplaceHint}>
                      {t('pendingReplacesPreview', { text: replacedRecord.text })}
                    </p>
                  )}
                  {conflictPeers.map(peer => (
                    <p key={peer.id} className={management.pendingReplaceHint}>
                      {t('pendingConflictPeers', { text: peer.text })}
                    </p>
                  ))}
                  <div className={management.pendingDraftFooter}>
                    <div className={management.pendingMetaLine}>
                      <span>{t(reasonKey === 'pendingReasonReview' ? draft.category : reasonKey)}</span>
                      {draft.trustTier === 'T3_UNTRUSTED' && <Tag tone="warning">{t('trustUntrustedBadge')}</Tag>}
                      <span aria-hidden="true">·</span>
                      <span>{t(draft.scope?.kind ?? 'global')}</span>
                      <details className={management.pendingDetails}>
                        <summary>{t('pendingDetails')}<IconChevronDownOutlineRegular size={13} /></summary>
                        <div>{[reasonKey === 'pendingReasonReview' ? '' : t(draft.category),
                          formatMemoryTime(draft.createdAt), draft.source.detail.trim()].filter(Boolean).join(' · ')}</div>
                      </details>
                    </div>
                    <div className={management.rowActions}>
                      {onReject !== undefined && (
                        <button
                          type="button"
                          disabled={!ready}
                          onClick={() => { onReject(draft) }}
                        >
                          {t('pendingRejectAction')}
                        </button>
                      )}
                      <button type="button" className={management.pendingApproveButton}
                        disabled={!ready} onClick={() => { onApprove(draft) }}>
                        <IconCheckOutlineRegular size={14} />{t('pendingApproveAction')}
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
          <Pagination label={t('pendingUpdatesTitle')} page={data.pendingPage} pages={data.pendingPages} onPage={onPage} t={t} />
        </>
      )}
    </section>
  )
}
