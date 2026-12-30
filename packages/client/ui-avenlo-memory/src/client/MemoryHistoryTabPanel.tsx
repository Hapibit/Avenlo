/** History & evolution sub-tab panel extracted from {@link MemoryEntry}. */
import type React from 'react'
import {
  Button,
  IconClockOutlineRegular,
  IconSearchOutlineRegular,
  Input,
  SegmentedControl,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  MemoryId,
  MemoryLedgerReport,
  MemoryOwnerQuery,
  MemoryRecord,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryEvolutionCard } from './MemoryEvolutionCard.tsx'
import type { NS } from './locales.ts'
import { formatMemoryTime } from './MemoryRecordRow.tsx'
import {
  FilteredEmpty,
  HISTORY_STATUS_FILTERS,
  HISTORY_STATUS_LABELS,
  Pagination,
} from './memory-entry-parts.tsx'
import type { MemoryPageView } from './types.ts'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'
import evo from './GrowthEvolution.module.css'

type TranslateFn = PropsLocale<typeof NS>['t']

function formatTabLabel(label: string, count: number): string {
  return count > 0 ? `${label} ${count}` : label
}

/** Props for {@link MemoryHistoryTabPanel}. */
export interface MemoryHistoryTabPanelProps {
  readonly t: TranslateFn
  readonly tabId: string
  readonly owner: boolean
  readonly page: boolean
  readonly ready: boolean
  readonly data: MemoryPageView
  readonly historyFiltered: boolean
  readonly historySection: 'changes' | 'evolutions'
  readonly historyStatusFilter: NonNullable<MemoryOwnerQuery['historyStatus']>
  readonly inheritedFilters: readonly (string | null)[]
  readonly searchText: string
  readonly reviewSessionId: SessionId | undefined
  readonly hasRequestReview: boolean
  readonly hasVerifyLedger: boolean
  readonly hasReverifyRecord: boolean
  readonly ledgerReport: MemoryLedgerReport | null
  readonly reviewResult: string | null
  readonly confirmingObsoleteId: MemoryId | null
  readonly confirmContextKey: string
  readonly evolutionRecordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly hasRollbackCausalClosure: boolean
  readonly onSearchInputChange: React.ChangeEventHandler<HTMLInputElement>
  readonly onRequestReviewClick: () => void
  readonly onVerifyLedgerClick: () => void
  readonly onCloseLedgerReport: () => void
  readonly onCloseReviewResult: () => void
  readonly onSelectHistoryStatus: (status: NonNullable<MemoryOwnerQuery['historyStatus']>) => void
  readonly onClearFilters: () => void
  readonly onHistorySectionChange: (next: 'changes' | 'evolutions') => void
  readonly onHistoryPage: (page: number) => void
  readonly onEvolutionPage: (page: number) => void
  readonly onReverifyHistoryClick: (event: React.MouseEvent<HTMLButtonElement>) => void
  readonly onConfirmObsoleteClick: (event: React.MouseEvent<HTMLButtonElement>) => void
  readonly onCancelObsoleteClick: () => void
  readonly onRequestObsoleteClick: (event: React.MouseEvent<HTMLButtonElement>) => void
  readonly onUndoEvolution: (id: string) => void
  readonly onRollbackCausalClosure: (targetId: string) => void
}

/** Render the Memory History tab (changes timeline + evolutions sub-panel + review/ledger tools). */
export function MemoryHistoryTabPanel({
  t,
  tabId,
  owner,
  page,
  ready,
  data,
  historyFiltered,
  historySection,
  historyStatusFilter,
  inheritedFilters,
  searchText,
  reviewSessionId,
  hasRequestReview,
  hasVerifyLedger,
  hasReverifyRecord,
  ledgerReport,
  reviewResult,
  confirmingObsoleteId,
  confirmContextKey,
  evolutionRecordById,
  hasRollbackCausalClosure,
  onSearchInputChange,
  onRequestReviewClick,
  onVerifyLedgerClick,
  onCloseLedgerReport,
  onCloseReviewResult,
  onSelectHistoryStatus,
  onClearFilters,
  onHistorySectionChange,
  onHistoryPage,
  onEvolutionPage,
  onReverifyHistoryClick,
  onConfirmObsoleteClick,
  onCancelObsoleteClick,
  onRequestObsoleteClick,
  onUndoEvolution,
  onRollbackCausalClosure,
}: MemoryHistoryTabPanelProps): React.JSX.Element {
  if (!owner && data.historyTotal === 0 && data.evolutionTotal === 0 && !historyFiltered) {
    return (
      <div className={management.emptyState}>
        <p className={management.emptyTitle}>{t('emptyHistory')}</p>
        <p className={management.emptyHint}>{t('emptyHistoryHint')}</p>
      </div>
    )
  }

  const filterMeta = historyFiltered ? (
    <div className={css.filterMeta}>
      {inheritedFilters.length > 0 && (
        <span className={css.filterOrigin}>
          {t('memoryAppliedFilters')} · {inheritedFilters.join(' · ')}
        </span>
      )}
      <span>{t('filteredResultCount', { count: historySection === 'changes' ? data.historyTotal : data.evolutionTotal })}</span>
      {(historySection === 'changes' ? data.history.length > 0 : data.evolutions.length > 0)
        && <button type="button" className={css.filterClear} onClick={onClearFilters}>{t('clearFilters')}</button>}
    </div>
  ) : null

  const maintenanceButtons = (
    <>
      <Tooltip
        label={reviewSessionId === undefined ? t('memoryReviewNeedSession') : t('memoryReviewHint')}
        side="bottom"
        portal
        openOnClick={reviewSessionId === undefined}
      >
        <span tabIndex={reviewSessionId === undefined ? 0 : undefined}>
          <Button
            size="sm"
            variant="outline"
            className={css.reviewButton}
            title={reviewSessionId === undefined ? t('memoryReviewNeedSession') : t('memoryReviewHint')}
            disabled={!ready || !hasRequestReview || reviewSessionId === undefined}
            onClick={onRequestReviewClick}
          >
            {t('memoryReviewAction')}
          </Button>
        </span>
      </Tooltip>
      <Button
        size="sm"
        variant="outline"
        className={css.reviewButton}
        title={t('ledgerHint')}
        disabled={!ready || !hasVerifyLedger}
        onClick={onVerifyLedgerClick}
      >
        {t('ledgerAction')}
      </Button>
    </>
  )

  const maintenanceReports = (
    <>
      {ledgerReport !== null && (
        <section className={css.reviewResult} aria-label={t('ledgerTitle')}>
          <header>
            <strong>{t('ledgerTitle')}</strong>
            <button type="button" className={css.inlineActionButton} onClick={onCloseLedgerReport}>
              {t('memoryReviewClose')}
            </button>
          </header>
          {ledgerReport.ok
            ? <p>{t('ledgerOk', { records: ledgerReport.records, drafts: ledgerReport.drafts, evolutions: ledgerReport.evolutions })}</p>
            : <><p>{t('ledgerIssues', { count: ledgerReport.issues.length })}</p><ul>{ledgerReport.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></>}
        </section>
      )}
      {reviewResult !== null && (
        <section className={css.reviewResult} aria-label={t('memoryReviewTitle')}>
          <header>
            <strong>{t('memoryReviewTitle')}</strong>
            <button type="button" className={css.inlineActionButton} onClick={onCloseReviewResult}>
              {t('memoryReviewClose')}
            </button>
          </header>
          <small className={css.muted}>{t('memoryReviewScopeNote')}</small>
          {reviewResult === '' ? <p>{t('memoryReviewEmpty')}</p> : <pre>{reviewResult}</pre>}
        </section>
      )}
    </>
  )

  const historyTools = (
    <>
      {owner && (
        <div className={`${css.memoryTools} ${page ? css.toolsSurface : ''}`}>
          <div className={css.homeSearch}>
            <div className={css.searchField}>
              <Input
                className={css.searchInput ?? ''}
                icon={<IconSearchOutlineRegular size={16} />}
                type="search"
                aria-label={t('searchMemory')}
                placeholder={t('searchMemory')}
                maxLength={256}
                value={searchText}
                onChange={onSearchInputChange}
              />
            </div>
            {maintenanceButtons}
          </div>
          {maintenanceReports}
          <div className={css.filterRow}>
            <span className={css.filterLabel}>{t('historyStatus')}</span>
            <fieldset className={management.statusFilterGroup} aria-label={t('historyStatus')}>
              {HISTORY_STATUS_FILTERS.map(status => (
                <button
                  key={status}
                  type="button"
                  className={management.statusFilterChip}
                  aria-pressed={historyStatusFilter === status}
                  onClick={() => { onSelectHistoryStatus(status) }}
                >
                  {t(HISTORY_STATUS_LABELS[status])}
                </button>
              ))}
            </fieldset>
          </div>
          {filterMeta}
        </div>
      )}
      {!owner && filterMeta}
    </>
  )

  const evolutionMaintenanceTools = owner ? (
    <div className={css.memoryTools}>
      <div className={css.homeSearch}>{maintenanceButtons}</div>
      {maintenanceReports}
    </div>
  ) : null

  const isChangesTrulyEmpty = data.historyTotal === 0 && !historyFiltered
  const maintenanceOpen = ledgerReport !== null || reviewResult !== null

  return (
    <div className={css.historyGroups}>
      <SegmentedControl
        id={tabId}
        label={t('historyTab')}
        className={management.historySegmented}
        value={historySection}
        onChange={onHistorySectionChange}
        options={[
          { value: 'changes', label: formatTabLabel(t('changesTab'), data.historyTotal) },
          { value: 'evolutions', label: formatTabLabel(t('evolutionTab'), data.evolutionTotal) },
        ]}
      />
      {historySection === 'changes' && !isChangesTrulyEmpty && historyTools}
      {historySection === 'changes'
        ? (
          <div role="tabpanel" id={`${tabId}-changes-panel`} aria-labelledby={`${tabId}-changes`} className={evo.evolutionsStack}>
            <section className={`${css.memorySection} ${page ? css.sheetSection : ''}`}>
              <div className={management.sectionHeading}><h3 className={management.sectionTitle}>{t('history')}</h3></div>
              {data.history.length === 0 ? (historyFiltered
                ? <FilteredEmpty t={t} onClear={onClearFilters} />
                : (
                  <div className={css.historyEmpty}>
                    <IconClockOutlineRegular size={26} />
                    <p className={management.emptyTitle}>{t('historyEmpty')}</p>
                    <p className={management.emptyHint}>{t('emptyHistoryHint')}</p>
                  </div>
                )) : (
                <ul className={`${css.list} ${management.timeline}`}>
                  {data.history.map(record => (
                    <li key={record.id} className={management.timelineItem} data-status={record.status}>
                      <p className={management.timelineText}>{record.text}</p>
                      <div className={management.historyMeta}>
                        <Tag>{t(record.category)}</Tag>
                        {record.proceduralSkill !== undefined && (
                          <Tag tone={record.proceduralSkill.outcome === 'failure_recovery' ? 'warning' : 'success'}>
                            {t(record.proceduralSkill.outcome === 'failure_recovery' ? 'skillBadgeRecovery' : 'skillBadgeSuccess')}
                          </Tag>
                        )}
                        <span>{t(record.status)}</span>
                        <span>{t(record.scope.kind)}</span>
                        <span>{formatMemoryTime(record.createdAt)}</span>
                        {record.validFrom !== undefined && <span>{t('validFromLabel', { at: formatMemoryTime(record.validFrom) })}</span>}
                        {record.validTo !== undefined && <span>{t('validToLabel', { at: formatMemoryTime(record.validTo) })}</span>}
                        <span>{t('useCount', { count: record.useCount })}</span>
                      </div>
                      <p className={management.source}>{t('source', { source: record.source.detail })}</p>
                      {(record.status === 'stale_suspect' || record.status === 'needs_reverify') && (
                        <div className={management.rowActions}>
                          {hasReverifyRecord && confirmingObsoleteId !== record.id && (
                            <Button size="sm" variant="primary" disabled={!ready} data-record-id={record.id} onClick={onReverifyHistoryClick}>
                              {t('confirmStillValid')}
                            </Button>
                          )}
                          {confirmingObsoleteId === record.id ? (
                            <>
                              <Button size="sm" variant="primary" disabled={!ready} data-record-id={record.id} onClick={onConfirmObsoleteClick}>
                                {t('confirmMarkObsolete')}
                              </Button>
                              <Button size="sm" variant="outline" disabled={!ready} onClick={onCancelObsoleteClick}>
                                {t('cancelSettings')}
                              </Button>
                            </>
                          ) : (
                            <Button size="sm" variant="outline" disabled={!ready} data-record-id={record.id} onClick={onRequestObsoleteClick}>
                              {t('markObsolete')}
                            </Button>
                          )}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <Pagination label={t('history')} page={data.historyPage} pages={data.historyPages} onPage={onHistoryPage} t={t} />
            </section>
            {isChangesTrulyEmpty && evolutionMaintenanceTools !== null && (
              <details
                className={evo.maintenanceFold}
                open={maintenanceOpen || undefined}
                data-avenlo-changes-maintenance=""
              >
                <summary className={evo.maintenanceSummary}>{t('growthHubMaintenanceSummary')}</summary>
                <div className={evo.maintenanceBody}>{evolutionMaintenanceTools}</div>
              </details>
            )}
          </div>
        )
        : (
          <div
            role="tabpanel"
            id={`${tabId}-evolutions-panel`}
            aria-labelledby={`${tabId}-evolutions`}
            className={evo.evolutionsStack}
          >
            {filterMeta}
            <section
              className={`${css.memorySection} ${page ? css.sheetSection : ''}`}
              aria-label={t('growthHubLogDividerHeading')}
            >
              <div className={evo.logHeader}>
                <div className={evo.hubTitleRow}>
                  <h3 className={evo.hubTitle}>{t('growthHubLogDividerHeading')}</h3>
                  {data.evolutionTotal > 0 && <span className={evo.hubCount}>{data.evolutionTotal}</span>}
                </div>
                <p className={evo.hubSubtitle}>{t('growthHubLogDividerHint')}</p>
              </div>
              {data.evolutions.length === 0 ? (
                historyFiltered
                  ? <FilteredEmpty t={t} onClear={onClearFilters} />
                  : (
                    <div className={css.historyEmpty}>
                      <IconClockOutlineRegular size={26} />
                      <p className={management.emptyTitle}>{t('evolutionsEmpty')}</p>
                      <p className={management.emptyHint}>{t('emptyHistoryHint')}</p>
                    </div>
                  )
              ) : (
                <ul className={`${css.list} ${management.timeline}`}>
                  {data.evolutions.map(entry => (
                    <MemoryEvolutionCard
                      key={entry.id}
                      entry={entry}
                      recordById={evolutionRecordById}
                      t={t}
                      ready={ready}
                      confirmContextKey={confirmContextKey}
                      onUndo={onUndoEvolution}
                      {...(hasRollbackCausalClosure ? { onRollbackCausalClosure } : {})}
                    />
                  ))}
                </ul>
              )}
              <Pagination label={t('evolutions')} page={data.evolutionPage} pages={data.evolutionPages} onPage={onEvolutionPage} t={t} />
            </section>
            {evolutionMaintenanceTools !== null && (
              <details
                className={evo.maintenanceFold}
                open={maintenanceOpen || undefined}
                data-avenlo-evolution-maintenance=""
              >
                <summary className={evo.maintenanceSummary}>{t('growthHubMaintenanceSummary')}</summary>
                <div className={evo.maintenanceBody}>{evolutionMaintenanceTools}</div>
              </details>
            )}
          </div>
        )}
    </div>
  )
}
