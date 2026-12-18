/** A current record editor; drafts remain local until the Host commits the action. */
import { memo, useId, useState } from 'react'
import type React from 'react'
import type { MemoryId, MemoryRecord, MemoryReusableKind, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import type { MemoryEntryInjected, EntryActionResult, MemoryEditDraft } from './types.ts'
import type { MemoryKey } from './locales.ts'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'
import type { MemoryPreference } from '@deepseek-ai/dsh-avenlo-memory/types'

type Props = Pick<MemoryEntryProps, 't'> & Pick<MemoryEntryInjected, 'correct' | 'correctWithIntent' | 'forget' | 'changeScope' | 'promoteToGlobal' | 'recordStudyReview'> & {
  preference?: MemoryPreference | undefined
  importanceDraft?: string | undefined
  changeImportance?: ((value: string) => void) | undefined
  clearImportance?: ((submitted: string) => void) | undefined
  onChangeImportance?: ((factId: MemoryId, value: string) => void) | undefined
  onClearImportance?: ((factId: MemoryId, submitted: string) => void) | undefined
  setPreference?: MemoryEntryInjected['setPreference']
  record: MemoryRecord
  ready: boolean
  owner?: boolean
  currentSessionId?: import('@deepseek-ai/dsh-session/types').SessionId | undefined
  actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId']
  draft: MemoryEditDraft | undefined
  edit?: (() => void) | undefined
  changeDraft?: ((patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry' | 'evolutionIntent'>>) => void) | undefined
  cancelDraft?: (() => void) | undefined
  onEdit?: ((record: MemoryRecord) => void) | undefined
  onChangeDraft?: ((id: MemoryId, patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry' | 'evolutionIntent'>>) => void) | undefined
  onCancelDraft?: ((id: MemoryId) => void) | undefined
  perform: (
    operation: (signal: AbortSignal) => Promise<EntryActionResult>, success: MemoryKey, question?: boolean,
  ) => Promise<EntryActionResult | undefined>
}

const MEMORY_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const REUSABLE_KIND_KEYS: Readonly<Record<MemoryReusableKind, MemoryKey>> = {
  preference: 'reusablePreference',
  constraint: 'reusableConstraint',
  procedure: 'reusableProcedure',
  identity: 'reusableIdentity',
  ephemeral: 'reusableEphemeral',
}

/**
 * Render a persisted ISO timestamp for compact human reading.
 * @param value - Stored ISO timestamp; malformed values stay verbatim.
 * @returns A locale-aware date and time, or the original string.
 */
export function formatMemoryTime(value: string): string {
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return value
  return MEMORY_TIME_FORMATTER.format(timestamp)
}

function formatFriendlyCardRef(bodyRef: string): string {
  const normalized = bodyRef.trim().replace(/^\/+/u, '').replace(/^files\//u, '').replace(/^cards\//u, '')
  const segments = normalized.split('/').filter(Boolean)
  const fileName = segments.at(-1) ?? normalized
  return fileName.replace(/\.md$/iu, '')
}

/** Render correction, forgetting and safe scope controls across both session and owner views. */
export const MemoryRecordRow = memo(function MemoryRecordRow({
  record, ready, draft, edit, changeDraft, cancelDraft, onEdit, onChangeDraft, onCancelDraft,
  t, correct, correctWithIntent, forget, changeScope, promoteToGlobal, recordStudyReview, perform,
  owner = false, currentSessionId, actionWorkspaceId, preference, importanceDraft,
  changeImportance, clearImportance, onChangeImportance, onClearImportance, setPreference,
}: Props): React.JSX.Element {
  const handleEdit = (): void => {
    if (onEdit !== undefined) onEdit(record)
    else edit?.()
  }
  const handleChangeDraft = (patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry' | 'evolutionIntent'>>): void => {
    if (onChangeDraft !== undefined) onChangeDraft(record.id, patch)
    else changeDraft?.(patch)
  }
  const handleCancelDraft = (): void => {
    if (onCancelDraft !== undefined) onCancelDraft(record.id)
    else cancelDraft?.()
  }
  const handleChangeImportance = (value: string): void => {
    if (onChangeImportance !== undefined) onChangeImportance(record.factId, value)
    else changeImportance?.(value)
  }
  const handleClearImportance = (submitted: string): void => {
    if (onClearImportance !== undefined) onClearImportance(record.factId, submitted)
    else clearImportance?.(submitted)
  }
  const reusableBadgeKey = record.reusableKind !== undefined ? REUSABLE_KIND_KEYS[record.reusableKind] : undefined
  const [confirmingForget, setConfirmingForget] = useState(false)
  const [confirmingPromote, setConfirmingPromote] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsPanelId = useId()
  const conflict = draft !== undefined && (draft.baseText !== record.text || draft.baseExpiry !== (record.expiresAt ?? ''))
  const importanceScore = preference?.importance ?? 0
  const importance = importanceDraft ?? String(importanceScore)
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
  return <li className={management.record} data-pinned={preference?.pinned ? 'true' : undefined}>
    <p className={management.recordText}>{record.text}</p>
    <div className={`${management.rowActions} ${management.recordActions}`}>
      {draft === undefined && <Button size="sm" variant="ghost" disabled={!ready} onClick={() => { setConfirmingForget(false); setConfirmingPromote(false); handleEdit() }}>{t('edit')}</Button>}
      {promoteToGlobal !== undefined && record.scope.kind !== 'global' && (confirmingPromote ? <>
        <Button size="sm" variant="primary" disabled={!ready} onClick={() => {
          setConfirmingPromote(false)
          void perform(signal => promoteToGlobal(record.id, signal), 'promotedGlobal')
        }}>{t('confirmPromoteGlobal')}</Button>
        <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingPromote(false) }}>{t('cancelSettings')}</Button>
      </> : <Button size="sm" variant="ghost" disabled={!ready} onClick={() => { setConfirmingForget(false); setConfirmingPromote(true) }}>{t('promoteToGlobal')}</Button>)}
      {setPreference !== undefined && <Button size="sm" variant="ghost" aria-pressed={preference?.pinned ?? false} disabled={!ready} onClick={() => {
        void perform(signal => setPreference(record.id, { pinned: !preference?.pinned }, preference ?? null, signal).then(() => ({})), 'preferenceSaved')
      }}>{t(preference?.pinned ? 'unpinMemory' : 'pinMemory')}</Button>}
      {confirmingForget ? <>
        <Button size="sm" variant="ghost" data-confirm="true" className={management.dangerButton} disabled={!ready} onClick={() => {
          setConfirmingForget(false)
          void perform(signal => forget([record.id], signal), 'forgotten')
        }}>{t('confirmForget')}</Button>
        <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmingForget(false) }}>{t('cancelSettings')}</Button>
      </> : <Button size="sm" variant="ghost" className={management.dangerButton} disabled={!ready} onClick={() => { setConfirmingPromote(false); setConfirmingForget(true) }}>{t('forget')}</Button>}
    </div>
    <div className={management.recordMeta}>
      {preference?.pinned && <span className={management.pinnedChip}>{t('pinMemory')}</span>}
      {record.proceduralSkill !== undefined && (
        <Tag tone={record.proceduralSkill.outcome === 'failure_recovery' ? 'warning' : 'success'}>
          {t(record.proceduralSkill.outcome === 'failure_recovery' ? 'skillBadgeRecovery' : 'skillBadgeSuccess')}
        </Tag>
      )}
      {masteryBadgeKey !== undefined && <Tag tone={record.mastery === 'weak' ? 'warning' : record.mastery === 'mastered' ? 'success' : 'info'}>{t(masteryBadgeKey)}</Tag>}
      {record.trustTier === 'T3_UNTRUSTED' && <Tag tone="warning">{t('trustUntrustedBadge')}</Tag>}
      {record.tier !== undefined && (
        <span className={management.tierChip} data-tier={record.tier}>
          {t(record.tier === 'short_term' ? 'tierShortTerm' : 'tierLongTerm')}
        </span>
      )}
      {reusableBadgeKey !== undefined && (
        <span className={management.reusableChip}>
          {t(reusableBadgeKey)}
        </span>
      )}
      {record.reuseCount !== undefined && record.reuseCount > 0 && (
        <span>{t('reuseCountBadge', { count: record.reuseCount })}</span>
      )}
      <span className={management.metaKind} data-category={record.category}>{t(record.category)}</span>
      <span>{t(scopeBadgeKey)}</span>
      {domainBadgeKey !== undefined && <span className={management.metaDomain} data-domain={record.domain}>{t(domainBadgeKey)}</span>}
      {importanceScore > 0 && <span>{t('importance')} {importanceScore}</span>}
      <span>{t('useCount', { count: record.useCount })}</span>
      <span>{t('lastUsed', { at: formatMemoryTime(record.lastUsedAt) })}</span>
    </div>
    <button
      type="button"
      className={management.inlineDetailsToggle}
      aria-expanded={detailsOpen}
      aria-controls={detailsPanelId}
      onClick={() => { setDetailsOpen(value => !value) }}
    >
      <svg className={management.inlineDetailsChevron} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M4.5 6L8 9.5L11.5 6"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span>{t('memoryDetails')}</span>
    </button>
    {showStudyReview && <div className={`${management.rowActions} ${management.studyReviewRow}`} role="group" aria-label={t('studyReviewLabel')}>
      <span className={management.studyReviewLabel}>{t('studyReviewLabel')}</span>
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
      <label className={management.editorField}><span>{t('memoryText')}</span><textarea className={css.textareaInput} aria-label={t('memoryText')} value={draft.text} onChange={(event) => { handleChangeDraft({ text: event.currentTarget.value }) }} disabled={!ready} /></label>
      <label className={management.editorField}><span>{t('expiry')}</span><input className={css.textInput} aria-label={t('expiry')} placeholder={t('expiryPlaceholder')} value={draft.expiry} onChange={(event) => { handleChangeDraft({ expiry: event.currentTarget.value }) }} disabled={!ready} /></label>
      {correctWithIntent !== undefined && (
        <div className={management.intentRow}>
          <span className={css.filterLabel}>{t('correctionIntentLabel')}</span>
          <div className={css.segmentedGroup} role="group" aria-label={t('correctionIntentLabel')}>
            {(['change', 'correct'] as const).map(intent => (
              <button
                key={intent}
                type="button"
                className={css.filterChip}
                aria-pressed={(draft.evolutionIntent ?? 'change') === intent}
                disabled={!ready}
                onClick={() => { handleChangeDraft({ evolutionIntent: intent }) }}
              >
                {t(intent === 'change' ? 'correctionIntentChange' : 'correctionIntentCorrect')}
              </button>
            ))}
          </div>
        </div>
      )}
      {conflict && <p className={css.alert} role="alert">{t('editConflict')}</p>}
      <div className={management.formActions}><Button variant="primary" size="sm" disabled={!ready || conflict || draft.text.trim() === ''} onClick={() => {
        const intent = draft.evolutionIntent ?? 'change'
        void perform(
          signal => (correctWithIntent !== undefined
            ? correctWithIntent(record.id, draft.text, draft.expiry.trim() || undefined, intent, signal)
            : correct(record.id, draft.text, draft.expiry.trim() || undefined, signal)),
          'corrected',
          !owner && needsSensitiveConfirmation(draft.text),
        ).then((result) => {
          if (result !== undefined && !result.cancelled) handleCancelDraft()
        })
      }}>{t('saveCorrection')}</Button>
      <Button size="sm" variant="outline" disabled={!ready} onClick={handleCancelDraft}>{t('cancel')}</Button></div>
    </div>}
    <div
      id={detailsPanelId}
      className={management.inlineDetailsBody}
      data-open={detailsOpen ? 'true' : 'false'}
      aria-hidden={!detailsOpen}
    >
      <div className={management.inlineDetailsInner}>
        <div className={management.recordSettings}>
          <p className={management.source}>{t('source', { source: record.source.detail })}</p>
          {record.bodyRef !== undefined && <p className={management.source}>{t('cardPathLabel', { path: formatFriendlyCardRef(record.bodyRef) })}</p>}
          {record.validFrom !== undefined && <p className={management.source}>{t('validFromLabel', { at: formatMemoryTime(record.validFrom) })}</p>}
          {record.validTo !== undefined && <p className={management.source}>{t('validToLabel', { at: formatMemoryTime(record.validTo) })}</p>}
          {record.expiresAt !== undefined && <p className={management.source}>{t('expiry')} · {record.expiresAt}</p>}
          {record.valueScore !== undefined && <p className={management.source}>{t('valueScoreLabel', { score: Math.round(record.valueScore) })}</p>}
          {record.proceduralSkill !== undefined && (
            <div className={management.skillCard} data-avenlo-procedural-skill="">
              <p className={management.skillGoal}>{t('skillGoalLabel', { goal: record.proceduralSkill.goal })}</p>
              {record.proceduralSkill.applicability !== undefined && record.proceduralSkill.applicability.trim() !== '' && (
                <p className={management.source}>{t('skillApplicabilityLabel', { text: record.proceduralSkill.applicability })}</p>
              )}
              {record.proceduralSkill.steps.length > 0 && (
                <div className={management.skillSection}>
                  <span className={management.skillSectionLabel}>{t('skillStepsLabel')}</span>
                  <ol className={management.skillStepList}>
                    {record.proceduralSkill.steps.map((step, idx) => <li key={`${String(idx)}:${step}`}>{step}</li>)}
                  </ol>
                </div>
              )}
              {record.proceduralSkill.pitfallCues !== undefined && record.proceduralSkill.pitfallCues.length > 0 && (
                <div className={management.skillSection}>
                  <span className={management.skillSectionLabel}>{t('skillPitfallsLabel')}</span>
                  <ul className={management.skillPitfallList}>
                    {record.proceduralSkill.pitfallCues.map((cue, idx) => <li key={`${String(idx)}:${cue}`}>{cue}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
          {setPreference !== undefined && <div className={management.importanceRow}>
            <label>{t('importance')} <input className={`${css.textInput} ${css.numberInput}`} type="number" min={0} max={100} step={1} aria-label={t('importance')} value={importance} disabled={!ready}
              onChange={(event) => { handleChangeImportance(event.currentTarget.value) }} /></label>
            <Button variant="outline" size="sm" disabled={!ready || !validImportance || Number(importance) === importanceScore} onClick={() => {
              void perform(signal => setPreference(record.id, { importance: Number(importance) }, preference ?? null, signal).then(() => ({})), 'preferenceSaved').then((result) => {
                if (result !== undefined && !result.cancelled) handleClearImportance(importance)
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
      </div>
    </div>
  </li>
})
