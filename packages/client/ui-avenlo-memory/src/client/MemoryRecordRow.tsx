/** A current record editor; drafts remain local until the Host commits the action. */
import { memo, useId, useState } from 'react'
import type React from 'react'
import type { MemoryId, MemoryPreference, MemoryRecord, MemoryReusableKind, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import type { MemoryEntryInjected, EntryActionResult, MemoryEditDraft } from './types.ts'
import type { MemoryKey } from './locales.ts'
import {
  ActionMenu, Button, IconChevronDownOutlineRegular, IconEditOutlineRegular, IconEllipsisOutlineMedium,
  IconGlobeOutlineRegular, IconPinFillRegular, IconPinOutlineRegular, IconTrashOutlineRegular, Tag, Tooltip, type ActionMenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives'
import row from './MemoryRecordRow.module.css'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'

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
  const [confirmation, setConfirmation] = useState<'forget' | 'promote' | undefined>()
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
  const skill = record.proceduralSkill
  const promote = record.scope.kind !== 'global' ? promoteToGlobal : undefined
  const actions: ActionMenuItem[] = []
  if (setPreference !== undefined) {
    actions.push({
      id: 'pin', label: t(preference?.pinned ? 'unpinMemory' : 'pinMemory'),
      icon: preference?.pinned ? <IconPinFillRegular /> : <IconPinOutlineRegular />,
      run: () => {
        setConfirmation(undefined)
        void perform(signal => setPreference(record.id, { pinned: !preference?.pinned }, preference ?? null, signal).then(() => ({})), 'preferenceSaved')
      },
    })
  }
  if (promote !== undefined) {
    actions.push({
      id: 'promote', label: t('promoteToGlobal'), icon: <IconGlobeOutlineRegular />,
      run: () => { setConfirmation('promote') },
    })
  }
  actions.push({
    id: 'forget', label: t('forget'), icon: <IconTrashOutlineRegular />, danger: true,
    run: () => { setConfirmation('forget') },
  })
  const confirmChange = confirmation === 'forget'
    ? () => perform(signal => forget([record.id], signal), 'forgotten')
    : confirmation === 'promote' && promote !== undefined
      ? () => perform(signal => promote(record.id, signal), 'promotedGlobal')
      : undefined

  return <li className={row.record} data-pinned={preference?.pinned ? 'true' : undefined}>
    <div className={row.content}>
      <p className={row.text}>{record.text}</p>
      <div className={row.meta}>
        {preference?.pinned && <span className={row.pinned}><IconPinFillRegular size={12} />{t('pinMemory')}</span>}
        <span>{skill ? t(skill.outcome === 'failure_recovery' ? 'skillBadgeRecovery' : 'skillBadgeSuccess') : t(record.category)}</span>
        <span>{t(scopeBadgeKey)}</span>
        {masteryBadgeKey !== undefined && <span>{t(masteryBadgeKey)}</span>}
        {record.trustTier === 'T3_UNTRUSTED' && <Tag tone="warning">{t('trustUntrustedBadge')}</Tag>}
      </div>
    </div>
    <div className={row.controls}>
      <Tooltip label={t('memoryDetails')} side="top" portal>
        <Button
          size="sm"
          aria-label={t('memoryDetails')}
          className={row.details}
          aria-expanded={detailsOpen}
          aria-controls={detailsPanelId}
          onClick={() => { setDetailsOpen(value => !value) }}
        >
          <span>{t('memoryDetails')}</span>
          <IconChevronDownOutlineRegular size={14} />
        </Button>
      </Tooltip>
      {draft === undefined && <Tooltip label={t('edit')} side="top" portal>
        <Button size="sm" className={row.iconButton} disabled={!ready} aria-label={t('edit')} onClick={() => {
          setConfirmation(undefined)
          handleEdit()
        }}><IconEditOutlineRegular size={16} /></Button>
      </Tooltip>}
      <ActionMenu
        size="sm"
        compact
        chevron={false}
        triggerClassName={row.iconButton}
        ariaLabel={t('recordUiMoreActions')}
        label={<Tooltip label={t('recordUiMoreActions')} side="top" portal>
          <span className={row.moreIcon}><IconEllipsisOutlineMedium size={16} /></span>
        </Tooltip>}
        disabled={!ready}
        actions={actions}
      />
    </div>
    {confirmChange && <div className={row.confirmation}>
      <Button size="sm" variant="outline" disabled={!ready} onClick={() => { setConfirmation(undefined) }}>{t('cancelSettings')}</Button>
      <Button
        size="sm"
        variant={confirmation === 'forget' ? 'ghost' : 'primary'}
        className={confirmation === 'forget' ? row.danger : undefined}
        disabled={!ready}
        onClick={() => {
          setConfirmation(undefined)
          void confirmChange()
        }}
      >{t(confirmation === 'forget' ? 'confirmForget' : 'confirmPromoteGlobal')}</Button>
    </div>}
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
          <div className={row.facts}>
            {skill && <span>{t(record.category)}</span>}
            {domainBadgeKey !== undefined && <span>{t(domainBadgeKey)}</span>}
            {record.tier !== undefined && <span>{t(record.tier === 'short_term' ? 'tierShortTerm' : 'tierLongTerm')}</span>}
            {reusableBadgeKey !== undefined && <span>{t(reusableBadgeKey)}</span>}
            {importanceScore > 0 && <span>{t('importance')} {importanceScore}</span>}
            {record.reuseCount !== undefined && record.reuseCount > 0 && <span>{t('reuseCountBadge', { count: record.reuseCount })}</span>}
            <span>{t('useCount', { count: record.useCount })}</span>
            <span>{t('lastUsed', { at: formatMemoryTime(record.lastUsedAt) })}</span>
          </div>
          <p className={management.source}>{t('source', { source: record.source.detail })}</p>
          {record.bodyRef !== undefined && <p className={management.source}>{t('cardPathLabel', { path: formatFriendlyCardRef(record.bodyRef) })}</p>}
          {record.validFrom !== undefined && <p className={management.source}>{t('validFromLabel', { at: formatMemoryTime(record.validFrom) })}</p>}
          {record.validTo !== undefined && <p className={management.source}>{t('validToLabel', { at: formatMemoryTime(record.validTo) })}</p>}
          {record.expiresAt !== undefined && <p className={management.source}>{t('expiry')} · {formatMemoryTime(record.expiresAt)}</p>}
          {record.valueScore !== undefined && <p className={management.source}>{t('valueScoreLabel', { score: Math.round(record.valueScore) })}</p>}
          {skill !== undefined && (
            <div className={management.skillCard} data-avenlo-procedural-skill="">
              <p className={management.skillGoal}>{t('skillGoalLabel', { goal: skill.goal })}</p>
              {skill.applicability !== undefined && skill.applicability.trim() !== '' && (
                <p className={management.source}>{t('skillApplicabilityLabel', { text: skill.applicability })}</p>
              )}
              {skill.steps.length > 0 && (
                <div className={management.skillSection}>
                  <span className={management.skillSectionLabel}>{t('skillStepsLabel')}</span>
                  <ol className={management.skillStepList}>
                    {skill.steps.map((step, idx) => <li key={`${String(idx)}:${step}`}>{step}</li>)}
                  </ol>
                </div>
              )}
              {skill.pitfallCues !== undefined && skill.pitfallCues.length > 0 && (
                <div className={management.skillSection}>
                  <span className={management.skillSectionLabel}>{t('skillPitfallsLabel')}</span>
                  <ul className={management.skillPitfallList}>
                    {skill.pitfallCues.map((cue, idx) => <li key={`${String(idx)}:${cue}`}>{cue}</li>)}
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
