/** Active-memory tab body: pending updates, manual composer, approved ledger, recent notes, prospective triggers, and backup bar. */
import type React from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconPlusOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ActionMenu } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MemoryCategory, MemoryId, MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryEntryInjected, MemoryPageView } from './types.ts'
import type { NS } from './locales.ts'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { PendingMemoryUpdates } from './PendingMemoryUpdates.tsx'
import { MemoryRecordRow } from './MemoryRecordRow.tsx'
import { FilteredEmpty, Pagination, RECENT_PAGE_SIZE } from './memory-entry-parts.tsx'
import { LazyMemoryProspectivePanel } from './memory-lazy-panels.tsx'
import type { MemoryEntryActionsState } from './useMemoryEntryActions.ts'
import type { MemoryBackupActionsState } from './useMemoryBackupActions.ts'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'

export interface MemoryEntryManualSlice {
  readonly manualOpen: boolean
  readonly manualTextRef: React.RefObject<HTMLTextAreaElement | null>
  readonly newText: string
  readonly setNewText: React.Dispatch<React.SetStateAction<string>>
  readonly newExpiry: string
  readonly setNewExpiry: React.Dispatch<React.SetStateAction<string>>
  readonly newCategory: MemoryCategory
  readonly setNewCategory: React.Dispatch<React.SetStateAction<MemoryCategory>>
  readonly newScope: MemoryScope['kind'] | 'auto'
  readonly setNewScope: React.Dispatch<React.SetStateAction<MemoryScope['kind'] | 'auto'>>
  readonly onToggleManualOpen: () => void
  readonly onSubmitManualForm: (event: React.SyntheticEvent<HTMLFormElement>) => void
}

export interface MemoryEntryPaginationSlice {
  readonly recentPage: number
  readonly setRecentPage: React.Dispatch<React.SetStateAction<number>>
  readonly setPendingPage: React.Dispatch<React.SetStateAction<number>>
  readonly setApprovedPage: React.Dispatch<React.SetStateAction<number>>
  readonly setHistoryPage: React.Dispatch<React.SetStateAction<number>>
  readonly setEvolutionPage: React.Dispatch<React.SetStateAction<number>>
}

export interface MemoryEntryCapabilities {
  readonly canAcknowledgeEscalation: boolean
  readonly hasInspectHealth: boolean
  readonly hasRunDreamHygiene: boolean
  readonly hasReverifyRecord: boolean
  readonly hasResolveConflictPair: boolean
  readonly hasRequestReview: boolean
  readonly hasVerifyLedger: boolean
  readonly hasRollbackCausalClosure: boolean
  readonly hasSetGrowthEnabled: boolean
  readonly hasRemoveRecent: boolean
  readonly hasUnshareRecent: boolean
  readonly hasSettlePendingSuggestions: boolean
  readonly hasDismissPendingSuggestions: boolean
  readonly hasRecordStudyReview: boolean
  readonly setPreference: MemoryEntryInjected['setPreference']
  readonly correct: MemoryEntryInjected['correct']
  readonly correctWithIntent: MemoryEntryInjected['correctWithIntent']
  readonly unmuteForSession: MemoryEntryInjected['unmuteForSession']
  readonly forget: MemoryEntryInjected['forget']
  readonly changeScope: MemoryEntryInjected['changeScope']
  readonly promoteToGlobal: MemoryEntryInjected['promoteToGlobal']
  readonly recordStudyReview: MemoryEntryInjected['recordStudyReview']
  readonly openStudyWorkbench?: MemoryEntryInjected['openStudyWorkbench']
  readonly listProspectiveTriggers: MemoryEntryInjected['listProspectiveTriggers']
  readonly addProspectiveTrigger: MemoryEntryInjected['addProspectiveTrigger']
  readonly resolveProspectiveTrigger: MemoryEntryInjected['resolveProspectiveTrigger']
  readonly snoozeProspectiveTrigger: MemoryEntryInjected['snoozeProspectiveTrigger']
  readonly removeProspectiveTrigger: MemoryEntryInjected['removeProspectiveTrigger']
}

export interface MemoryEntryCurrentTabProps {
  readonly t: TranslateNS<typeof NS>
  readonly tabId: string
  readonly page: boolean
  readonly owner: boolean
  readonly ready: boolean
  readonly revision: number
  readonly data: MemoryPageView
  readonly emptyLibrary: boolean
  readonly memoryFiltered: boolean
  readonly showPending: boolean
  readonly canRejectDraft: boolean
  readonly actionWorkspaceId: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] | undefined
  readonly currentSessionId: SessionId | undefined
  readonly preferenceByFactId: ReadonlyMap<MemoryId, NonNullable<MemoryPageView['preferences']>[number]>
  readonly exportableRecords: readonly MemoryRecord[]
  readonly actions: MemoryEntryActionsState
  readonly backup: MemoryBackupActionsState
  readonly manual: MemoryEntryManualSlice
  readonly pagination: MemoryEntryPaginationSlice
  readonly capabilities: MemoryEntryCapabilities
  readonly secondaryManualCta?: boolean | undefined
  readonly onClearFilters: () => void
  readonly onTogglePendingUpdates: () => void
}

export function MemoryEntryCurrentTab(props: MemoryEntryCurrentTabProps): React.JSX.Element {
  const {
    t, tabId, page, owner, ready, revision, data, emptyLibrary, memoryFiltered,
    showPending, canRejectDraft, actionWorkspaceId, currentSessionId,
    preferenceByFactId, exportableRecords, actions, backup, manual, pagination, capabilities,
    secondaryManualCta = false,
    onClearFilters, onTogglePendingUpdates,
  } = props

  const importBackup = page && (
    <Button size="sm" variant={emptyLibrary ? 'outline' : 'ghost'} className={css.portabilityButton}
      disabled={!ready} title={t('memoryImportHint')} onClick={backup.handleTriggerImportClick}>
      {t('memoryImportAction')}
    </Button>
  )

  const manualForm = (
    <form className={`${css.composerForm} ${management.manualForm}`} onSubmit={manual.onSubmitManualForm}>
      <div className={css.homeChoices} data-disabled={!ready || undefined}>
        <div className={css.composerLegend}>{t('memoryCategory')}</div>
        <div className={css.homeChoiceRow} role="radiogroup" aria-label={t('memoryCategory')}>
          {(['user_fact', 'ai_background', 'shared_experience'] as const).map(category => (
            <label className={css.homeChoiceItem} data-selected={manual.newCategory === category} key={category}>
              <input
                type="radio"
                name={`${tabId}-memory-category`}
                checked={manual.newCategory === category}
                disabled={!ready}
                onChange={() => { manual.setNewCategory(category) }}
              />
              {t(category)}
            </label>
          ))}
        </div>
      </div>
      <label className={css.homeField}>
        <span>{t('memoryText')}</span>
        <textarea ref={manual.manualTextRef} className={css.textareaInput} rows={3}
          aria-label={`${t('manual')} · ${t('memoryText')}`} value={manual.newText}
          onChange={(event) => { manual.setNewText(event.currentTarget.value) }} disabled={!ready} />
      </label>
      <label className={css.homeField}>
        <span>{t('expiry')}</span>
        <input
          className={css.textInput}
          aria-label={`${t('manual')} · ${t('expiry')}`}
          placeholder={t('expiryPlaceholder')}
          value={manual.newExpiry}
          onChange={(event) => { manual.setNewExpiry(event.currentTarget.value) }}
          disabled={!ready}
        />
      </label>
      <div className={`${css.composerActions} ${management.formActions}`}>
        {!owner && (
          <label className={css.scopeSelectLabel}>
            {t('scope')}{' '}
            <select className={css.selectInput} aria-label={t('manualScopeLabel')} value={manual.newScope} disabled={!ready}
              onChange={(event) => { manual.setNewScope(event.currentTarget.value as MemoryScope['kind'] | 'auto') }}>
              <option value="auto">{t('automaticScope')}</option>
              <option value="global">{t('global')}</option>
              <option value="workspace">{t('workspace')}</option>
              <option value="session">{t('session')}</option>
            </select>
          </label>
        )}
        <Button type="submit" variant="primary" disabled={!ready || manual.newText.trim() === ''}>{t('save')}</Button>
      </div>
    </form>
  )

  const recentPages = Math.ceil(data.recent.length / RECENT_PAGE_SIZE)
  const safeRecentPage = recentPages === 0 ? 0 : Math.min(pagination.recentPage, recentPages - 1)
  const visibleRecent = data.recent.slice(safeRecentPage * RECENT_PAGE_SIZE, (safeRecentPage + 1) * RECENT_PAGE_SIZE)
  const recentContent = data.recent.length === 0 ? <p className={css.muted}>{t('emptyRecent')}</p> : (
    <>
      <ul className={css.list}>
        {visibleRecent.map(note => (
          <li key={note.id} className={management.recentRow}>
            <div className={management.recentContent}>
              <span>{note.text}</span>
              {note.sharing === 'shared' && <Tag tone="info">{t('recentShared')}</Tag>}
            </div>
            {(capabilities.hasRemoveRecent || (note.sharing === 'shared' && capabilities.hasUnshareRecent)) && (
              <div className={management.rowActions}>
                {note.sharing === 'shared' && capabilities.hasUnshareRecent && (
                  <Button size="sm" variant="outline" disabled={!ready} data-note-id={note.id} onClick={actions.handleUnshareRecentClick}>{t('unshareRecent')}</Button>
                )}
                {capabilities.hasRemoveRecent && (
                  <Button size="sm" variant="outline" disabled={!ready} data-note-id={note.id} onClick={actions.handleRemoveRecentClick}>{t('removeRecent')}</Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      <Pagination label={t('recent')} page={safeRecentPage} pages={recentPages} onPage={pagination.setRecentPage} t={t} />
    </>
  )

  return (
    <>
      {data.pending.length > 0 && (
        <PendingMemoryUpdates
          data={data} t={t} ready={ready} expanded={showPending}
          onToggle={onTogglePendingUpdates}
          onApprove={actions.approveDraftItem} onReject={canRejectDraft ? actions.rejectDraftItem : undefined}
          onPage={pagination.setPendingPage}
        />
      )}
      <section
        className={`${css.memorySection} ${page ? css.sheetSection : ''}`}
        data-empty={emptyLibrary ? 'true' : undefined}
        data-composing={emptyLibrary && manual.manualOpen ? 'true' : undefined}
        aria-label={t('approved')}
      >
        <div className={`${management.sectionHeading} ${css.emptySectionHeading}`}>
          <div className={css.ledgerTitle}>
            <h3 className={management.sectionTitle}>{t(emptyLibrary ? 'memoryFirstTitle' : 'memorySavedHeading')}</h3>
            {!emptyLibrary && (
              <span className={css.count}>
                {t(memoryFiltered ? 'filteredResultCount' : page ? 'resultCount' : 'savedCount', { count: data.approvedTotal })}
              </span>
            )}
          </div>
          {page && emptyLibrary && !manual.manualOpen && (
            <p className={`${css.muted} ${css.emptyLead}`}>{t('emptyApproved')}</p>
          )}
          <div className={css.firstActions}>
            {emptyLibrary && !manual.manualOpen && importBackup}
            <Button
              size="sm"
              variant={manual.manualOpen ? 'ghost' : secondaryManualCta ? 'outline' : 'primary'}
              className={management.manualCta}
              aria-expanded={manual.manualOpen}
              onClick={manual.onToggleManualOpen}
            >
              {!manual.manualOpen && <IconPlusOutlineRegular size={15} />}
              {manual.manualOpen ? t('cancelSettings') : t('manual')}
            </Button>
          </div>
        </div>
        {manual.manualOpen && <div className={`${management.inlineManualWrap} ${css.emptyComposerWrap}`}>{manualForm}</div>}
        {data.approved.length === 0 ? (emptyLibrary && (page || manual.manualOpen) ? null : memoryFiltered
          ? <FilteredEmpty t={t} onClear={onClearFilters} />
          : <p className={css.muted}>{t('emptyApproved')}</p>) : (
          <ul className={`${css.list} ${management.records}`}>
            {data.approved.map(record => (
              <MemoryRecordRow key={record.id} record={record} ready={ready} draft={actions.drafts.get(record.id)}
                preference={preferenceByFactId.get(record.factId)}
                {...capabilities.setPreference === undefined ? {} : { setPreference: capabilities.setPreference }}
                onEdit={actions.edit}
                onChangeDraft={actions.changeDraft}
                onCancelDraft={actions.cancelDraft}
                t={t} correct={capabilities.correct}
                {...capabilities.correctWithIntent === undefined ? {} : { correctWithIntent: capabilities.correctWithIntent }}
                {...!owner && data.sessionPolicy !== undefined ? { sessionPolicy: data.sessionPolicy } : {}}
                {...!owner && capabilities.unmuteForSession !== undefined ? { onUnmuteFromSession: capabilities.unmuteForSession } : {}}
                forget={capabilities.forget} changeScope={capabilities.changeScope} perform={actions.performStable} owner={owner}
                {...capabilities.promoteToGlobal === undefined ? {} : { promoteToGlobal: capabilities.promoteToGlobal }}
                {...capabilities.recordStudyReview === undefined ? {} : { recordStudyReview: capabilities.recordStudyReview }}
                {...capabilities.openStudyWorkbench === undefined ? {} : { openStudyWorkbench: capabilities.openStudyWorkbench }}
                {...actionWorkspaceId === undefined ? {} : { actionWorkspaceId }}
                {...currentSessionId === undefined ? {} : { currentSessionId }} />
            ))}
          </ul>
        )}
        <Pagination label={t('approved')} page={data.approvedPage} pages={data.approvedPages} onPage={pagination.setApprovedPage} t={t} />
      </section>
      {data.recent.length > 0 && (page
        ? (
          <section className={`${management.recent} ${css.sheetSection}`} aria-label={t('recent')}>
            <div className={management.sectionHeading}><h3 className={management.sectionTitle}>{t('recent')}</h3></div>
            {recentContent}
          </section>
        )
        : (
          <AnimatedDisclosure
            className={management.recent ?? ''}
            summaryClassName={management.sectionDisclosureTrigger ?? management.disclosureTrigger ?? ''}
            label={t('recent')}
          >
            {recentContent}
          </AnimatedDisclosure>
        ))}
      {page && capabilities.listProspectiveTriggers !== undefined && capabilities.addProspectiveTrigger !== undefined
        && capabilities.resolveProspectiveTrigger !== undefined && capabilities.removeProspectiveTrigger !== undefined && (
        <LazyMemoryProspectivePanel t={t} revision={revision} hideWhenEmpty={emptyLibrary}
          {...(actionWorkspaceId === undefined ? {} : { workspaceId: actionWorkspaceId })}
          listTriggers={capabilities.listProspectiveTriggers} addTrigger={capabilities.addProspectiveTrigger}
          resolveTrigger={capabilities.resolveProspectiveTrigger}
          {...(capabilities.snoozeProspectiveTrigger === undefined ? {} : { snoozeTrigger: capabilities.snoozeProspectiveTrigger })}
          removeTrigger={capabilities.removeProspectiveTrigger} />
      )}
      {page && !emptyLibrary && (
        <div className={css.portabilityBar}>
          <ActionMenu
            label={t('memoryExportMenu')}
            disabled={!ready || exportableRecords.length === 0}
            triggerClassName={css.menuTrigger}
            actions={[
              { id: 'document', label: t('memoryExportAction'), run: backup.exportMemoriesBackup },
              { id: 'backup', label: t('memoryExportJsonAction'), run: backup.exportMemoriesJsonBackup },
            ]}
          />
          {importBackup}
        </div>
      )}
      {page && (
        <input
          ref={backup.memoryImportInputRef}
          className={css.hiddenFileInput}
          type="file"
          accept=".json,application/json"
          tabIndex={-1}
          aria-label={t('memoryImportInputAria')}
          onChange={(event) => { void backup.handleImportMemoryFile(event) }}
        />
      )}
    </>
  )
}
