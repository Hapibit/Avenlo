/** A current record editor; drafts remain local until the Host commits the action. */
import { useState } from 'react'
import type React from 'react'
import type { MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import type { MemoryEntryInjected, EntryActionResult, MemoryEditDraft } from './types.ts'
import type { MemoryKey } from './locales.ts'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'
import type { MemoryPreference } from '@deepseek-ai/dsh-avenlo-memory/types'

type Props = Pick<MemoryEntryProps, 't'> & Pick<MemoryEntryInjected, 'correct' | 'forget' | 'changeScope' | 'promoteToGlobal' | 'recordStudyReview'> & {
  preference?: MemoryPreference | undefined
  importanceDraft?: string | undefined
  changeImportance?: (value: string) => void
  clearImportance?: (submitted: string) => void
  setPreference?: MemoryEntryInjected['setPreference']
  record: MemoryRecord
  ready: boolean
  owner?: boolean
  currentSessionId?: import('@deepseek-ai/dsh-session/types').SessionId | undefined
  actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId']
  draft: MemoryEditDraft | undefined
  edit: () => void
  changeDraft: (patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry'>>) => void
  cancelDraft: () => void
  perform: (
    operation: (signal: AbortSignal) => Promise<EntryActionResult>, success: MemoryKey, question?: boolean,
  ) => Promise<EntryActionResult | undefined>
}

/**
 * Render a persisted ISO timestamp for compact human reading.
 * @param value - Stored ISO timestamp; malformed values stay verbatim.
 * @returns A locale-aware date and time, or the original string.
 */
export function formatMemoryTime(value: string): string {
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return value
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp)
}

/** Render correction, forgetting and safe scope controls across both session and owner views. */
export function MemoryRecordRow({
  record, ready, draft, edit, changeDraft, cancelDraft, t, correct, forget, changeScope, promoteToGlobal, recordStudyReview, perform,
  owner = false, currentSessionId, actionWorkspaceId, preference, importanceDraft, changeImportance, clearImportance, setPreference,
}: Props): React.JSX.Element {
  const [confirmingForget, setConfirmingForget] = useState(false)
  const [confirmingPromote, setConfirmingPromote] = useState(false)
  const conflict = draft !== undefined && (draft.baseText !== record.text || draft.baseExpiry !== (record.expiresAt ?? ''))
  const importance = importanceDraft ?? String(preference?.importance ?? 0)
  const validImportance = importance.trim() !== '' && Number.isInteger(Number(importance)) && Number(importance) >= 0 && Number(importance) <= 100
  const scopeBadgeKey: MemoryKey = record.scope.kind === 'global'
    ? (owner ? 'global' : 'filterScopeGlobal')
    : record.scope.kind === 'workspace' ? 'workspaceMemories' : 'sessionMemories'
  const domainBadgeKey: MemoryKey | undefined = record.domain === 'daily'
    ? 'domainDaily'
    : record.domain === 'project'
      ? 'domainProject'
      : record.domain === 'study'
        ? 'domainStudy'
        : undefined
  const masteryBadgeKey: MemoryKey | undefined = record.mastery === 'weak'
    ? 'masteryWeak'
    : record.mastery === 'reviewing'
      ? 'masteryReviewing'
      : record.mastery === 'mastered'
        ? 'masteryMastered'
        : record.mastery === 'resolved'
          ? 'masteryResolved'
          : undefined
  const showStudyReview = recordStudyReview !== undefined
    && record.domain === 'study'
    && (record.kind === 'mistake' || record.kind === 'weak_concept')
    && record.mastery !== 'mastered'
    && record.mastery !== 'resolved'
  return <li className={management.record}>
    <p className={management.recordText}>{record.text}</p>
    <div className={management.recordHeading}>
      <div className={management.badges}><Tag>{t(record.category)}</Tag>
        <Tag tone={record.scope.kind === 'global' ? 'neutral' : 'info'}>{t(scopeBadgeKey)}</Tag>
        {domainBadgeKey !== undefined && <Tag tone="neutral">{t(domainBadgeKey)}</Tag>}
        {masteryBadgeKey !== undefined && <Tag tone={record.mastery === 'weak' ? 'warning' : record.mastery === 'mastered' ? 'success' : 'info'}>{t(masteryBadgeKey)}</Tag>}
        {record.trustTier === 'T3_UNTRUSTED' && <Tag tone="warning">{t('trustUntrustedBadge')}</Tag>}
        {preference?.pinned && <Tag tone="info">{t('pinMemory')}</Tag>}
      </div>
      <div className={management.rowActions}>
        {draft === undefined && <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingForget(false); setConfirmingPromote(false); edit() }}>{t('edit')}</Button>}
        {promoteToGlobal !== undefined && record.scope.kind !== 'global' && (confirmingPromote ? <>
          <Button size="sm" variant="primary" disabled={!ready} onClick={() => {
            setConfirmingPromote(false)
            void perform(signal => promoteToGlobal(record.id, signal), 'promotedGlobal')
          }}>{t('confirmPromoteGlobal')}</Button>
          <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingPromote(false) }}>{t('cancelSettings')}</Button>
        </> : <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingForget(false); setConfirmingPromote(true) }}>{t('promoteToGlobal')}</Button>)}
        {setPreference !== undefined && <Button size="sm" variant="outline" aria-pressed={preference?.pinned ?? false} disabled={!ready} onClick={() => {
          void perform(signal => setPreference(record.id, { pinned: !preference?.pinned }, preference ?? null, signal).then(() => ({})), 'preferenceSaved')
        }}>{t(preference?.pinned ? 'unpinMemory' : 'pinMemory')}</Button>}
        {confirmingForget ? <>
          <Button size="sm" variant="ghost" className={management.dangerButton} disabled={!ready} onClick={() => {
            setConfirmingForget(false)
            void perform(signal => forget([record.id], signal), 'forgotten')
          }}>{t('confirmForget')}</Button>
          <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingForget(false) }}>{t('cancelSettings')}</Button>
        </> : <Button size="sm" variant="ghost" className={management.dangerButton} disabled={!ready} onClick={() => { setConfirmingPromote(false); setConfirmingForget(true) }}>{t('forget')}</Button>}
      </div>
    </div>
    <div className={management.recordMeta}>
      <span>{t('importance')} {preference?.importance ?? 0}</span>
      <span>{t('useCount', { count: record.useCount })}</span>
      <span>{t('lastUsed', { at: formatMemoryTime(record.lastUsedAt) })}</span>
    </div>
    {showStudyReview && <div className={management.rowActions} role="group" aria-label={t('studyReviewLabel')}>
      <span>{t('studyReviewLabel')}</span>
      {([
        [1, 'studyRateAgain'],
        [2, 'studyRateHard'],
        [3, 'studyRateGood'],
        [4, 'studyRateEasy'],
      ] as const).map(([rating, labelKey]) => (
        <Button key={rating} size="sm" variant="outline" disabled={!ready} onClick={() => {
          void perform(async (signal) => {
            const res = await recordStudyReview(record.id, rating, signal)
            return res.promotedToMastered ? { state: 'active', feedbackKey: 'studyPromotedMastered' } : {}
          }, 'studyReviewSaved')
        }}>{t(labelKey)}</Button>
      ))}
    </div>}
    {draft !== undefined && <div className={`${css.editor} ${management.recordEditor}`}>
      <label className={management.editorField}><span>{t('memoryText')}</span><textarea className={css.textareaInput} aria-label={t('memoryText')} value={draft.text} onChange={(event) => { changeDraft({ text: event.currentTarget.value }) }} disabled={!ready} /></label>
      <label className={management.editorField}><span>{t('expiry')}</span><input className={css.textInput} aria-label={t('expiry')} placeholder={t('expiryPlaceholder')} value={draft.expiry} onChange={(event) => { changeDraft({ expiry: event.currentTarget.value }) }} disabled={!ready} /></label>
      {conflict && <p className={css.alert} role="alert">{t('editConflict')}</p>}
      <div className={management.formActions}><Button variant="primary" size="sm" disabled={!ready || conflict || draft.text.trim() === ''} onClick={() => {
        void perform(signal => correct(record.id, draft.text, draft.expiry.trim() || undefined, signal),
          'corrected', !owner && needsSensitiveConfirmation(draft.text)).then((result) => {
          if (result !== undefined && !result.cancelled) cancelDraft()
        })
      }}>{t('saveCorrection')}</Button>
      <Button size="sm" variant="outline" disabled={!ready} onClick={cancelDraft}>{t('cancel')}</Button></div>
    </div>}
    <AnimatedDisclosure className={management.disclosure ?? ''} summaryClassName={management.disclosureTrigger ?? ''} label={t('memoryDetails')}>
      <div className={management.recordSettings}>
        <p className={management.source}>{t('source', { source: record.source.detail })}</p>
        {record.bodyRef !== undefined && <p className={management.source}>{t('cardPathLabel', { path: `files/${record.bodyRef}` })}</p>}
        {record.expiresAt !== undefined && <p className={management.source}>{t('expiry')} · {record.expiresAt}</p>}
        {setPreference !== undefined && <div className={management.importanceRow}>
          <label>{t('importance')} <input className={`${css.textInput} ${css.numberInput}`} type="number" min={0} max={100} step={1} aria-label={t('importance')} value={importance} disabled={!ready}
            onChange={(event) => { changeImportance?.(event.currentTarget.value) }} /></label>
          <Button variant="outline" size="sm" disabled={!ready || !validImportance || Number(importance) === (preference?.importance ?? 0)} onClick={() => {
            void perform(signal => setPreference(record.id, { importance: Number(importance) }, preference ?? null, signal).then(() => ({})), 'preferenceSaved').then((result) => {
              if (result !== undefined && !result.cancelled) clearImportance?.(importance)
            })
          }}>{t('saveImportance')}</Button>
        </div>}
        {owner ? <div className={management.scopeRow}>
          <span>{t('scope')}</span>
          {/* biome-ignore lint/a11y/useSemanticElements: role="group" preserves inline flex layout without fieldset box quirks. */}
          <div className={management.scopeGroup} role="group" aria-label={t('scope')}>
            {(['global', 'workspace', 'session'] as const).map((kind) => {
              const workspaceUnavailable = kind === 'workspace' && actionWorkspaceId === undefined
              const selected = record.scope.kind === kind
              && (record.scope.kind !== 'workspace' || actionWorkspaceId === undefined || record.scope.workspaceId === actionWorkspaceId)
              return <span key={kind} title={workspaceUnavailable ? t('workspaceNeedsTarget') : undefined}>
                <Button size="sm" variant={selected ? 'primary' : 'outline'} aria-pressed={selected}
                  disabled={!ready || selected || workspaceUnavailable} onClick={() => {
                    void perform(signal => changeScope(record.id, kind, signal, record), 'scoped')
                  }}>{t(kind === 'global' ? 'filterScopeGlobal' : kind)}</Button>
              </span>
            })}
          </div>
        </div> : <label className={management.scopeSelectRow}>{t('scope')} <select className={css.selectInput} aria-label={t('scope')} value={record.scope.kind} disabled={!ready} onChange={(event) => {
          const kind = event.currentTarget.value as MemoryScope['kind']
          const crossSessionDowngrade = kind === 'session'
          && record.scope.kind === 'global'
          && (record.source.kind === 'owner-ui' || record.source.kind === 'subagent-proposal' || (currentSessionId !== undefined && record.source.sessionId !== currentSessionId))
          void perform(signal => changeScope(record.id, kind, signal), 'scoped', kind === 'global' || crossSessionDowngrade)
        }}>
          <option value="global">{t('global')}</option>
          <option value="workspace">{t('workspace')}</option>
          <option value="session">{t('session')}</option>
        </select></label>}
      </div>
    </AnimatedDisclosure>
  </li>
}
