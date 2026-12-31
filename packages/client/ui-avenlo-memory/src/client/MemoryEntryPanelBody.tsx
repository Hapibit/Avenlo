/** Presentational body for the MemoryEntry page and header popover, preserving lazy panel code-splitting. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  IconListPenOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  Input,
  isDarwinDesktop,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SelectMenu } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryId,
  MemoryOwnerFilter,
  MemoryOwnerQuery,
  MemoryRecord,
  MemoryScope,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  CompanionAttentionEscalation,
  CompanionEditDrafts,
  CompanionHumanActions,
  CompanionLifestyleTab,
  CompanionLifestyleTabRequest,
  CompanionRelationshipMilestone,
  CompanionRootSessionOption,
  MemoryChangeSubscription,
  MemoryPageView,
  PersonalTodoActions,
} from './types.ts'
import type { MemoryKey, NS } from './locales.ts'
import type { CompanionCapsuleRuntime, CompanionPendingCounts } from './CompanionCapsule.tsx'
import { ConversationPendingStrip } from './ConversationPendingStrip.tsx'
import { visibleBookTabs, type BookTab } from './CompanionNavigation.tsx'
import { HomeTabs } from './HomeCard.tsx'
import {
  CATEGORY_FILTERS,
  DOMAIN_FILTER_LABELS,
  DOMAIN_FILTERS,
  MemoryImportPreviewModal,
  SCOPE_FILTER_LABELS,
  SCOPE_FILTERS,
} from './memory-entry-parts.tsx'
import {
  LazyCompanionLifeHero,
  LazyCompanionLifestyle,
  LazyCompanionSettings,
  LazyMemoryHealthPanel,
  LazyMemoryHistoryTabPanel,
  LazyStudyReviewModal,
  LazyTodosTabPanels,
} from './memory-lazy-panels.tsx'
import type { MemoryEntryActionsState } from './useMemoryEntryActions.ts'
import type { MemoryBackupActionsState } from './useMemoryBackupActions.ts'
import { filterUserFacingMoodReason } from './ui-helpers.ts'
import {
  MemoryEntryCurrentTab,
  type MemoryEntryCapabilities,
  type MemoryEntryManualSlice,
  type MemoryEntryPaginationSlice,
} from './MemoryEntryCurrentTab.tsx'
import css from './MemoryEntry.module.css'

const PAGE_TAB_LABELS = {
  companion: 'companionTab',
  lifestyle: 'lifeLifestyleTab',
  qq: 'lifeQqCompanion',
  current: 'currentTab',
  history: 'historyTab',
  todo: 'todoTab',
} as const satisfies Record<BookTab, MemoryKey>

export interface MemoryEscalationStripProps {
  readonly t: TranslateNS<typeof NS>
  readonly page: boolean
  readonly escalations: readonly CompanionAttentionEscalation[]
  readonly ackingEscalations: ReadonlySet<string>
  readonly canAcknowledge: boolean
  readonly onAcknowledge: (id: string) => void
}

export function MemoryEscalationStrip({
  t, page, escalations, ackingEscalations, canAcknowledge, onAcknowledge,
}: MemoryEscalationStripProps): React.JSX.Element | null {
  if (escalations.length === 0) return null
  return (
    <div
      className={page ? css.escalationStripPage : css.escalationStrip}
      role="region"
      aria-label={t('escalationRegionLabel')}
    >
      {escalations.map((item) => {
        const acking = ackingEscalations.has(item.id)
        return (
          <div key={item.id} className={css.escalationItem} data-severity={item.severity} role="status">
            <div className={css.escalationText}>
              <strong className={css.escalationTitle}>
                {item.title}
                {item.occurrences > 1 ? t('escalationCountSuffix', { count: item.occurrences }) : ''}
              </strong>
              {item.detail !== undefined && item.detail.trim() !== '' && (
                <span className={css.escalationDetail}>{item.detail}</span>
              )}
            </div>
            <button
              type="button"
              className={css.escalationAckBtn}
              disabled={acking || !canAcknowledge}
              onClick={() => { onAcknowledge(item.id) }}
            >
              {t(acking ? 'escalationAcking' : 'escalationAck')}
            </button>
          </div>
        )
      })}
    </div>
  )
}

export interface MemoryEntryFilterSlice {
  readonly searchText: string
  readonly sourceFilter: MemoryOwnerQuery['source']
  readonly categoryFilter: NonNullable<MemoryOwnerQuery['category']>
  readonly domainFilter: NonNullable<MemoryOwnerQuery['domain']>
  readonly scopeFilter: MemoryOwnerFilter
  readonly historyStatusFilter: NonNullable<MemoryOwnerQuery['historyStatus']>
  readonly historySection: 'changes' | 'evolutions'
  readonly filtersOpen: boolean
  readonly setFiltersOpen: React.Dispatch<React.SetStateAction<boolean>>
  readonly searchInputRef: React.RefObject<HTMLInputElement | null>
  readonly memoryFiltered: boolean
  readonly historyFiltered: boolean
  readonly inheritedFilters: readonly string[]
  readonly onSearchInputChange: (event: React.ChangeEvent<HTMLInputElement>) => void
  readonly onSourceFilterChange: (id: NonNullable<MemoryOwnerQuery['source']>) => void
  readonly onDomainFilterSelect: (domain: NonNullable<MemoryOwnerQuery['domain']>) => void
  readonly onCategoryFilterSelect: (category: NonNullable<MemoryOwnerQuery['category']>) => void
  readonly onScopeFilterSelect: (scope: MemoryOwnerFilter) => void
  readonly onClearFilters: () => void
  readonly onJumpToSearch: (queryText: string) => void
  readonly onSelectHistoryStatus: (status: NonNullable<MemoryOwnerQuery['historyStatus']>) => void
  readonly onHistorySectionChange: (value: 'changes' | 'evolutions') => void
}

export interface MemoryEntryPanelBodyProps {
  readonly t: TranslateNS<typeof NS>
  readonly activeLocale: string
  readonly useResource: PropsRuntime<'conversation.session.header.utilities'>['useResource']
  readonly page: boolean
  readonly owner: boolean
  readonly ready: boolean
  readonly tab: BookTab
  readonly tabId: string
  readonly tabNavDir: 'none' | 'forward' | 'backward'
  readonly visitedTabs: ReadonlySet<BookTab>
  readonly hasCompanion: boolean
  readonly hasCompanionService?: boolean | undefined
  readonly hasQq: boolean
  readonly settingsOpen: boolean
  readonly memoryOnlyPopover: boolean
  readonly heading: string
  readonly revision: number
  readonly resourceStatus: string
  readonly data: MemoryPageView | undefined
  readonly emptyLibrary: boolean
  readonly reviewSessionId: SessionId | undefined
  readonly currentSessionId: SessionId | undefined
  readonly actionSessionId: SessionId | undefined
  readonly actionWorkspaceId: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] | undefined
  readonly sessionOptions: readonly CompanionRootSessionOption[] | undefined
  readonly companionActions: Partial<CompanionHumanActions> | undefined
  readonly mergedHeroActions: Partial<CompanionHumanActions>
  readonly todoActions: PersonalTodoActions | undefined
  readonly subscribeChanges: MemoryChangeSubscription | undefined
  readonly capsuleRuntime: CompanionCapsuleRuntime | undefined
  /** Conversation-scoped cue and draft counts read for the header badge; omitted when unavailable. */
  readonly conversationPending: CompanionPendingCounts | undefined
  readonly heroMilestones: readonly CompanionRelationshipMilestone[] | undefined
  readonly companionDrafts: CompanionEditDrafts
  readonly setCompanionDrafts: React.Dispatch<React.SetStateAction<CompanionEditDrafts>>
  readonly lifestyleRequest: CompanionLifestyleTabRequest | undefined
  readonly showPending: boolean
  readonly canRejectDraft: boolean
  readonly preferenceByFactId: ReadonlyMap<MemoryId, NonNullable<MemoryPageView['preferences']>[number]>
  readonly evolutionRecordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly exportableRecords: readonly MemoryRecord[]
  readonly confirmContextKey: string
  readonly actions: MemoryEntryActionsState
  readonly backup: MemoryBackupActionsState
  readonly filters: MemoryEntryFilterSlice
  readonly manual: MemoryEntryManualSlice
  readonly pagination: MemoryEntryPaginationSlice
  readonly capabilities: MemoryEntryCapabilities
  readonly hasStudyItems?: boolean | undefined
  readonly onClearActionFailed: () => void
  readonly onBumpRevision: () => void
  readonly onToggleSettings: () => void
  readonly onOpenDiary: () => void
  readonly onOpenLifestyleTab: (targetTab: CompanionLifestyleTab) => void
  readonly onOpenQqTab: () => void
  readonly onNavigateWithScrollTop: (nextTab: BookTab) => void
  readonly onClosePopover: () => void
  readonly onCompactTabChange: (value: BookTab) => void
  readonly onTogglePendingUpdates: () => void
  readonly onOpenMemoryTab: () => void
  readonly onOpenTodosTab: () => void
}

export function MemoryEntryPanelBody(props: MemoryEntryPanelBodyProps): React.JSX.Element {
  const {
    t, activeLocale, useResource, page, owner, ready, tab, tabId, tabNavDir, visitedTabs,
    hasCompanion, hasCompanionService = hasCompanion, hasQq, settingsOpen, memoryOnlyPopover, heading, revision, resourceStatus,
    data, emptyLibrary, reviewSessionId, currentSessionId, actionSessionId,
    actionWorkspaceId, sessionOptions, companionActions, mergedHeroActions, todoActions,
    subscribeChanges, capsuleRuntime, conversationPending, heroMilestones, companionDrafts, setCompanionDrafts,
    lifestyleRequest, showPending, canRejectDraft,
    preferenceByFactId, evolutionRecordById, exportableRecords, confirmContextKey,
    actions, backup, filters, manual, pagination, capabilities, hasStudyItems = false,
    onClearActionFailed, onBumpRevision, onToggleSettings, onOpenDiary,
    onOpenLifestyleTab, onOpenQqTab, onNavigateWithScrollTop, onClosePopover,
    onCompactTabChange, onTogglePendingUpdates, onOpenMemoryTab, onOpenTodosTab,
  } = props

  const [refreshSpin, setRefreshSpin] = useState(false)
  const [manualRefreshKey, setManualRefreshKey] = useState(0)
  const refreshTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
  }, [])
  const triggerRefresh = useCallback((): void => {
    onBumpRevision()
    setManualRefreshKey(value => value + 1)
    setRefreshSpin(true)
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
    refreshTimer.current = window.setTimeout(() => { setRefreshSpin(false); refreshTimer.current = null }, 540)
  }, [onBumpRevision])
  const refreshControl = (
    <Tooltip label={t('refresh')} side="bottom" portal>
      <Button size="sm" variant="ghost" aria-label={t('refresh')} className={css.refreshButton}
        data-spinning={refreshSpin || resourceStatus === 'loading' ? 'true' : undefined} onClick={triggerRefresh}>
        <IconRefreshOutlineRegular size={16} />
      </Button>
    </Tooltip>
  )

  const recallBadge: { readonly label: string; readonly warning?: boolean } | null =
    data === undefined || (page && tab !== 'current' && tab !== 'history') ? null
      : data.embeddingMode === 'bailian'
        ? (data.bailianAuthorized === false ? { label: t('memoryBadgeBailianNoScope'), warning: true } : { label: t('memoryBadgeBailian') })
        : data.embeddingMode === 'remote'
          ? (data.remoteAuthorized === false ? { label: t('memoryBadgeRemoteNoScope'), warning: true } : { label: t('memoryBadgeRemote') })
          : data.embeddingMode === 'local' || data.embeddingMode === 'builtin-local' || data.recallMode === 'hybrid-configured'
            ? { label: t('memoryBadgeLocal') }
            : data.embeddingMode === 'lexical' || data.recallMode === 'keyword' ? { label: t('memoryBadgeLexical') } : null
  const recallStatus = recallBadge !== null && (
    <span className={css.recallStatusGroup} data-tone={recallBadge.warning ? 'warning' : undefined}>
      <span className={css.recallStatusLabel}>{t('memoryEmbeddingModeLabel')}</span>
      <span className={css.recallStatus} data-tone={recallBadge.warning ? 'warning' : undefined}>{recallBadge.label}</span>
    </span>
  )
  const subtitleFiltered = (tab === 'current' && filters.memoryFiltered) || (tab === 'history' && filters.historyFiltered)
  const conversationPendingDrafts = !page && !owner && !filters.memoryFiltered
    ? Math.max(0, Math.floor(conversationPending?.drafts ?? data?.pendingTotal ?? 0))
    : 0
  const conversationPendingCues = !page && !owner && !filters.memoryFiltered
    ? Math.max(0, Math.floor(conversationPending?.cues ?? 0))
    : 0
  const showConversationPending = !page && !owner && (tab === 'current' || tab === 'history') && data !== undefined
    && (conversationPendingCues > 0 || conversationPendingDrafts > 0)
  const pageSubtitle = data !== undefined && (tab === 'history' || tab === 'current')
    && (subtitleFiltered || data.historyTotal > 0 || data.evolutionTotal > 0)
    ? t(subtitleFiltered ? 'summaryLineFiltered' : 'summaryLine', { approved: data.approvedTotal, history: data.historyTotal, evolution: data.evolutionTotal })
    : null
  const activeFilterCount = [
    filters.sourceFilter, filters.domainFilter, filters.categoryFilter, filters.scopeFilter,
  ].filter(item => item !== 'all').length

  const companionDirty = companionDrafts.identity !== null || companionDrafts.style !== null
    || companionDrafts.trait !== '' || companionDrafts.traitEdit !== null
  const pageTitle = owner
    ? (hasCompanionService ? t('companionNavigation') : t('memoryNavigation'))
    : (tab === 'current' && data !== undefined ? t('title') : heading)
  const navTabLabel = owner
    ? (hasCompanionService ? t('companionNavigation') : t('memoryNavigation'))
    : t('title')
  const pageTabItems = visibleBookTabs(owner, hasCompanion, hasQq, hasCompanionService)
    .map(key => ({
      value: key,
      label: t(PAGE_TAB_LABELS[key]),
      id: `${tabId}-${key}`,
      panelId: `${tabId}-${key}-panel`,
    }))
  const handleOpenStudyWorkbench = useCallback(() => {
    capabilities.openStudyWorkbench?.()
  }, [capabilities])
  const dueStudyCount = actions.dueStudyReviews.length
  const showStudyReviewBanner = tab === 'current' && dueStudyCount > 0 && capabilities.hasRecordStudyReview
  const nonDueWeakCount = (() => {
    if (!showStudyReviewBanner || data === undefined) return 0
    const dueIds = new Set(actions.dueStudyReviews.map(item => item.record.id))
    return data.approved.filter(
      record => record.domain === 'study'
        && (record.mastery === 'weak' || record.mastery === 'reviewing')
        && !dueIds.has(record.id),
    ).length
  })()

  return (
    <>
      {page ? (
        <header className={css.homeNavBar}>
          <div className={css.homeNavInner}>
            <div className={css.homeTitleBar}>
              <h1>{pageTitle}</h1>
              <div className={css.homeHeaderActions}>
                {owner && hasCompanion && tab === 'companion' && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-settings-open={settingsOpen ? 'true' : undefined}
                    aria-label={t(settingsOpen ? 'backToCompanion' : 'openCompanionSettings')}
                    aria-description={!settingsOpen && companionDirty ? t('homeUnsaved') : undefined}
                    icon={settingsOpen ? <IconChevronLeftOutlineRegular size={16} /> : <IconSettingsOutlineRegular size={16} />}
                    onClick={onToggleSettings}
                  >
                    {t(settingsOpen ? 'backToCompanion' : 'openCompanionSettings')}
                    {!settingsOpen && companionDirty && <span className={css.unsavedMark} aria-hidden="true" />}
                  </Button>
                )}
                {owner && hasCompanion && tab === 'companion' && settingsOpen && (
                  <Button size="sm" variant="outline" icon={<IconListPenOutlineRegular size={16} />} onClick={onOpenDiary}>
                    {t('viewDiary')}
                  </Button>
                )}
                {owner && hasStudyItems && capabilities.openStudyWorkbench !== undefined && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-avenlo-open-study-workbench=""
                    onClick={handleOpenStudyWorkbench}
                  >
                    {t('openStudyWorkbench')}
                  </Button>
                )}
                {refreshControl}
              </div>
            </div>
            <HomeTabs
              className={css.studioTabs}
              label={navTabLabel}
              value={settingsOpen ? null : tab}
              onChange={onNavigateWithScrollTop}
              items={pageTabItems}
            />
          </div>
        </header>
      ) : (
        <header className={css.header}>
          <div className={css.headerTop}>
            <div className={css.headerTitleGroup}>
              <strong>{t('title')}</strong>
              {recallBadge?.warning && recallStatus}
            </div>
            <div className={css.homeHeaderActions}>
              {refreshControl}
              <Tooltip label={t('close')} side="bottom" portal>
                <Button size="sm" variant="ghost" aria-label={t('close')} className={css.popoverCloseButton} onClick={onClosePopover}>
                  <IconCloseOutlineRegular size={17} />
                </Button>
              </Tooltip>
            </div>
          </div>
          <HomeTabs
            className={css.compactTabs}
            label={navTabLabel}
            value={tab}
            onChange={onCompactTabChange}
            items={[
              { value: 'current', label: t('currentTab'), id: `${tabId}-current`, panelId: `${tabId}-current-panel` },
              { value: 'history', label: t('historyTab'), id: `${tabId}-history`, panelId: `${tabId}-history-panel` },
              ...!memoryOnlyPopover && hasCompanion
                ? [{ value: 'companion' as const, label: t('companionTab'), id: `${tabId}-companion`, panelId: `${tabId}-companion-panel` }]
                : [],
            ]}
          />
        </header>
      )}
      <div className={page ? css.homeContent : css.popoverContent}>
        {showConversationPending && (
          <ConversationPendingStrip
            t={t}
            ready={ready}
            approvedTotal={data.approvedTotal}
            drafts={conversationPendingDrafts}
            cues={conversationPendingCues}
            sessionId={reviewSessionId}
            consolidateNow={capsuleRuntime?.consolidateNow}
            onConsolidated={onBumpRevision}
          />
        )}
        {page && (!owner || pageSubtitle !== null || recallBadge?.warning) && (
          <div className={css.pageMeta}>
            {!owner && <Tag tone="info">{t('global')}</Tag>}
            {pageSubtitle}
            {recallBadge?.warning && recallStatus}
          </div>
        )}
        {page && (
          <MemoryEscalationStrip
            t={t}
            page={page}
            escalations={actions.escalations}
            ackingEscalations={actions.ackingEscalations}
            canAcknowledge={capabilities.canAcknowledgeEscalation}
            onAcknowledge={actions.handleAcknowledgeEscalation}
          />
        )}
        {actions.actionFailed && (
          <div className={css.alert} role="alert">
            <span>{t(actions.actionFailed.title)} {actions.actionFailed.detail}</span>
            <button type="button" className={css.inlineActionButton} onClick={onClearActionFailed}>{t('close')}</button>
          </div>
        )}
        {tab === 'current' && !emptyLibrary && (
          <div className={`${css.memoryTools} ${page ? css.toolsSurface : ''}`} data-filters-open={filters.filtersOpen ? 'true' : undefined}>
            <div className={css.homeSearch}>
              <div className={css.searchField}>
                <Input
                  ref={filters.searchInputRef}
                  className={css.searchInput ?? ''}
                  icon={<IconSearchOutlineRegular size={16} />}
                  type="search"
                  aria-keyshortcuts={page ? '/' : undefined}
                  aria-label={t('searchMemory')}
                  placeholder={t('searchMemory')}
                  maxLength={256}
                  value={filters.searchText}
                  onChange={filters.onSearchInputChange}
                />
                {page && filters.searchText.length === 0 && (
                  <kbd className={css.searchShortcut} aria-hidden="true">
                    {t(isDarwinDesktop() ? 'searchShortcutHint' : 'searchShortcutCtrl')}
                  </kbd>
                )}
              </div>
              {owner && (
                <SelectMenu
                  ariaLabel={t('memorySource')}
                  value={filters.sourceFilter}
                  options={[
                    { value: 'all', label: t('sourceAll') },
                    { value: 'conversation', label: t('sourceConversation') },
                    { value: 'manual', label: t('sourceManual') },
                  ]}
                  className={css.sourceField}
                  triggerClassName={css.sourceTrigger}
                  listClassName={css.sourceMenu}
                  onChange={filters.onSourceFilterChange}
                />
              )}
              <button type="button" className={css.mobileFilterToggle} aria-label={t('mobileFiltersLabel')}
                aria-expanded={filters.filtersOpen} aria-controls={`${tabId}-filters`}
                onClick={() => { filters.setFiltersOpen(value => !value) }}>
                <IconSlidersTwoOutlineRegular size={16} />
                <span>{t('mobileFiltersLabel')}</span>
                {activeFilterCount > 0 && <span className={css.filterCount}>{activeFilterCount}</span>}
              </button>
              <Tooltip label={t('viewMemoryGraphHint')} side="bottom" portal>
                <Button size="sm" variant="outline" disabled={!ready} className={css.graphButton} aria-label={t('viewMemoryGraphBtn')} data-avenlo-view-memory-graph=""
                  onClick={actions.handleLaunchMemoryGraph}>
                  <IconWorkspaceTreeOutlineRegular size={16} />
                  <span>{t('memoryGraphShort')}</span>
                </Button>
              </Tooltip>
            </div>
            <div className={css.filterMetaInline}>
              {page && data?.epistemicStatus !== undefined && data.epistemicStatus !== 'GROUNDED_HIGH' && (
                <Tag tone={data.epistemicStatus === 'CONFLICTING_EVIDENCE' ? 'warning' : 'info'}>
                  {t(data.epistemicStatus === 'CONFLICTING_EVIDENCE'
                    ? 'epistemicConflicting'
                    : data.epistemicStatus === 'FORGOTTEN_TOMBSTONE' ? 'epistemicForgotten' : 'epistemicLowEvidence')}
                </Tag>
              )}
              {filters.memoryFiltered && data !== undefined && data.approved.length > 0 && (
                <button type="button" className={css.filterClear} onClick={filters.onClearFilters}>{t('clearFilters')}</button>
              )}
            </div>
            <div id={`${tabId}-filters`} role="group" aria-label={t('filterCurrent')} className={css.filterRibbonCollapse} data-open={filters.filtersOpen}>
              <div className={css.filterRibbonInner}>
                <div className={css.filterRibbon}>
                  <fieldset className={css.segmentedGroup} aria-label={t('filterDomain')}>
                    {DOMAIN_FILTERS.map(domain => (
                      <button key={domain} type="button" className={css.filterChip} aria-pressed={filters.domainFilter === domain}
                        onClick={() => { filters.onDomainFilterSelect(domain) }}>{t(DOMAIN_FILTER_LABELS[domain])}</button>
                    ))}
                  </fieldset>
                  <fieldset className={css.segmentedGroup} aria-label={t('memoryCategory')}>
                    {CATEGORY_FILTERS.map(category => (
                      <button key={category} type="button" className={css.filterChip} aria-pressed={filters.categoryFilter === category}
                        onClick={() => { filters.onCategoryFilterSelect(category) }}>{category === 'all' ? t('filterCategoryAll') : t(category)}</button>
                    ))}
                  </fieldset>
                  <fieldset className={css.segmentedGroup} aria-label={t('memoryFilter')}>
                    {SCOPE_FILTERS.map(scope => (
                      <button key={scope} type="button" className={css.filterChip} aria-pressed={filters.scopeFilter === scope}
                        onClick={() => { filters.onScopeFilterSelect(scope) }}>{t(SCOPE_FILTER_LABELS[scope])}</button>
                    ))}
                  </fieldset>
                </div>
              </div>
            </div>
          </div>
        )}

        {page && tab === 'current' && data !== undefined && capabilities.hasInspectHealth && (!emptyLibrary || actions.healthError !== null) && (
          <LazyMemoryHealthPanel t={t} report={actions.healthReport} loading={actions.healthLoading}
            staging={actions.healthStaging} busy={actions.busy}
            stagedNotice={actions.healthStagedNotice} errorDetail={actions.healthError}
            onRefresh={actions.handleRefreshHealth}
            {...(capabilities.hasRunDreamHygiene ? { onStageHygiene: actions.handleStageHygiene } : {})}
            {...(capabilities.hasReverifyRecord ? { onReverifyRecord: actions.handleReverifyRecord } : {})}
            onResolveConflictKeepNewer={actions.handleResolveConflictKeepNewer}
            {...(capabilities.hasResolveConflictPair ? { onResolveConflict: actions.handleResolveConflict } : {})}
            onFilterTopic={filters.onJumpToSearch} />
        )}
        {showStudyReviewBanner && (
          <section className={css.studyReviewBanner} aria-label={t('studyReviewModalTitle')} data-avenlo-study-review-entry="">
            <div className={css.studyReviewBannerCopy}>
              <strong className={css.studyReviewBannerTitle}>
                {t('studyReviewEntryBtn', { count: dueStudyCount })}
              </strong>
              <span className={css.studyReviewBannerHint}>
                {nonDueWeakCount > 0
                  ? t('studyReviewEntryWithMoreHint', { due: dueStudyCount, other: nonDueWeakCount })
                  : t('studyReviewEntryHint')}
              </span>
            </div>
            <Button size="sm" variant="primary" disabled={!ready} onClick={actions.handleOpenStudyReview}>
              {t('studyReviewStartBtn')}
            </Button>
          </section>
        )}
        {tab === 'current' && actions.pendingSuggestions.count > 0 && reviewSessionId !== undefined && (
          <section
            className={css.suggestionsBanner}
            aria-label={t('suggestionsBannerTitle', { count: actions.pendingSuggestions.count })}
            data-avenlo-memory-suggestions=""
          >
            <div className={css.suggestionsCopy}>
              <strong className={css.suggestionsTitle}>
                {t('suggestionsBannerTitle', { count: actions.pendingSuggestions.count })}
              </strong>
              <span className={css.suggestionsHint}>{t('suggestionsBannerHint')}</span>
              {actions.pendingSuggestions.previews.length > 0 && (
                <ul className={css.suggestionsPreviewList}>
                  {actions.pendingSuggestions.previews.slice(0, 2).map(item => (
                    item.text.trim().length > 0
                      ? <li key={item.id} className={css.suggestionsPreviewItem}>{item.text}</li>
                      : null
                  ))}
                  {actions.pendingSuggestions.count > 2 && (
                    <li className={css.suggestionsPreviewMore}>
                      {t('suggestionsMoreCount', { count: actions.pendingSuggestions.count - 2 })}
                    </li>
                  )}
                </ul>
              )}
            </div>
            <div className={css.suggestionsActions}>
              {capabilities.hasSettlePendingSuggestions && (
                <Button size="sm" variant="primary" disabled={!ready || actions.suggestionsBusy} onClick={actions.handleAdoptSuggestions}>
                  {t(actions.suggestionsBusy ? 'suggestionsAdoptingBtn' : 'suggestionsAdoptBtn')}
                </Button>
              )}
              {capabilities.hasDismissPendingSuggestions && (
                <Button size="sm" variant="outline" disabled={!ready || actions.suggestionsBusy} onClick={actions.handleDismissSuggestions}>
                  {t('suggestionsDismissBtn')}
                </Button>
              )}
            </div>
          </section>
        )}
        {actions.feedback && (
          <p className={css.feedback} role="status">
            {actions.feedback === 'memoryImported' && backup.importReceipt !== null
              ? backup.importReceipt.drafts > 0
                ? t('memoryImportedSummary', { imported: backup.importReceipt.imported, drafts: backup.importReceipt.drafts })
                : t('memoryImportedCount', { count: backup.importReceipt.imported })
              : t(actions.feedback)}
          </p>
        )}
        {resourceStatus === 'failed' && (
          <p className={css.alert} role="alert">
            <span>{t('failed')}</span>{' '}
            <button type="button" className={css.inlineActionButton} onClick={onBumpRevision}>{t('retry')}</button>
          </p>
        )}
        {data?.memoryError !== undefined && (tab === 'current' || tab === 'history') && (
          <p className={css.alert} role="alert">
            <span>{t('memoryPartialFailed')}</span> {data.memoryError}{' '}
            <button type="button" className={css.inlineActionButton} onClick={onBumpRevision}>{t('retry')}</button>
          </p>
        )}
        {data === undefined && resourceStatus !== 'failed' && <p className={css.statusLine} role="status">{t('loading')}</p>}
        {data !== undefined && tab !== 'lifestyle' && tab !== 'todo' && tab !== 'qq' && (
          <div key={tab} role="tabpanel" id={`${tabId}-${tab}-panel`} aria-labelledby={`${tabId}-${tab}`} data-nav-dir={tabNavDir}>
            {tab === 'current' && (
              <MemoryEntryCurrentTab
                t={t}
                tabId={tabId}
                page={page}
                owner={owner}
                ready={ready}
                revision={revision}
                data={data}
                emptyLibrary={emptyLibrary}
                memoryFiltered={filters.memoryFiltered}
                showPending={showPending}
                canRejectDraft={canRejectDraft}
                actionWorkspaceId={actionWorkspaceId}
                currentSessionId={currentSessionId}
                preferenceByFactId={preferenceByFactId}
                exportableRecords={exportableRecords}
                actions={actions}
                backup={backup}
                manual={manual}
                pagination={pagination}
                capabilities={capabilities}
                secondaryManualCta={showStudyReviewBanner}
                onClearFilters={filters.onClearFilters}
                onTogglePendingUpdates={onTogglePendingUpdates}
              />
            )}
            {tab === 'history' && (
              <LazyMemoryHistoryTabPanel
                t={t}
                tabId={tabId}
                owner={owner}
                page={page}
                ready={ready}
                data={data}
                historyFiltered={filters.historyFiltered}
                historySection={filters.historySection}
                historyStatusFilter={filters.historyStatusFilter}
                inheritedFilters={filters.inheritedFilters}
                searchText={filters.searchText}
                reviewSessionId={reviewSessionId}
                hasRequestReview={capabilities.hasRequestReview}
                hasVerifyLedger={capabilities.hasVerifyLedger}
                hasReverifyRecord={capabilities.hasReverifyRecord}
                ledgerReport={actions.ledgerReport}
                reviewResult={actions.reviewResult}
                confirmingObsoleteId={actions.confirmingObsoleteId}
                confirmContextKey={confirmContextKey}
                evolutionRecordById={evolutionRecordById}
                hasRollbackCausalClosure={capabilities.hasRollbackCausalClosure}
                onSearchInputChange={filters.onSearchInputChange}
                onRequestReviewClick={actions.handleRequestReviewClick}
                onVerifyLedgerClick={actions.handleVerifyLedgerClick}
                onCloseLedgerReport={actions.handleCloseLedgerReport}
                onCloseReviewResult={actions.handleCloseReviewResult}
                onSelectHistoryStatus={filters.onSelectHistoryStatus}
                onClearFilters={filters.onClearFilters}
                onHistorySectionChange={filters.onHistorySectionChange}
                onHistoryPage={pagination.setHistoryPage}
                onEvolutionPage={pagination.setEvolutionPage}
                onReverifyHistoryClick={actions.handleReverifyHistoryClick}
                onConfirmObsoleteClick={actions.handleConfirmObsoleteClick}
                onCancelObsoleteClick={actions.handleCancelObsoleteClick}
                onRequestObsoleteClick={actions.handleRequestObsoleteClick}
                onUndoEvolution={actions.handleUndoEvolution}
                onRollbackCausalClosure={actions.handleRollbackCausalClosure}
              />
            )}
            {tab === 'companion' && data.persona !== undefined && data.current !== undefined && (
              <>
                {page && !settingsOpen && (
                  <LazyCompanionLifeHero
                    t={t}
                    locale={activeLocale}
                    persona={data.persona}
                    current={data.current}
                    approvedMemories={data.approved}
                    recentNotes={data.recent}
                    sessionId={reviewSessionId}
                    sessionOptions={sessionOptions}
                    actions={mergedHeroActions}
                    {...(todoActions === undefined ? {} : { todoActions })}
                    dueStudyReviewCount={actions.dueStudyReviews.length}
                    {...(capabilities.hasRecordStudyReview ? { onOpenStudyReview: actions.handleOpenStudyReview } : {})}
                    {...(subscribeChanges === undefined ? {} : { subscribeChanges })}
                    refreshToken={revision}
                    onDataMutated={onBumpRevision}
                    onOpenMemory={onOpenMemoryTab}
                    {...(data.current.moodEnabled !== false && filterUserFacingMoodReason(data.current.mood.reason) !== ''
                      ? { moodReason: filterUserFacingMoodReason(data.current.mood.reason) }
                      : {})}
                    {...(owner ? {
                      onOpenLifestyle: onOpenDiary,
                      onOpenLifestyleTab,
                      onOpenTodos: onOpenTodosTab,
                    } : {})}
                  />
                )}
                {(!page || !owner || settingsOpen) && (
                  <LazyCompanionSettings persona={data.persona} current={data.current} t={t} ready={ready}
                    trialSessionId={reviewSessionId}
                    evolutionSessionId={reviewSessionId}
                    hideSilentCard={page} hideMood={page} hideVitals={page}
                    {...(!page ? { onRefreshTelemetry: onBumpRevision } : {})}
                    drafts={companionDrafts} setDrafts={setCompanionDrafts}
                    {...companionActions === undefined ? {} : { actions: companionActions }}
                    onCommitted={onBumpRevision}
                    {...capabilities.hasSetGrowthEnabled ? { onGrowthEnabled: actions.handleGrowthEnabledChange } : {}} />
                )}
              </>
            )}
          </div>
        )}
        {page && owner && hasCompanionService && (
          <div hidden={tab !== 'lifestyle'} role="tabpanel" id={`${tabId}-lifestyle-panel`}
            aria-labelledby={`${tabId}-lifestyle`} data-nav-dir={tab === 'lifestyle' ? tabNavDir : undefined}>
            {(tab === 'lifestyle' || visitedTabs.has('lifestyle')) && (
              <LazyCompanionLifestyle active={tab === 'lifestyle' && data !== undefined} useResource={useResource} t={t} locale={activeLocale}
                refreshKey={manualRefreshKey}
                requestedTab={lifestyleRequest}
                {...hasQq ? { onOpenQq: onOpenQqTab } : {}}
                {...heroMilestones === undefined ? {} : { milestones: heroMilestones }}
                {...actionSessionId !== undefined ? { actionSessionId } : {}}
                {...sessionOptions === undefined ? {} : { sessionOptions }}
                {...companionActions === undefined ? {} : { companionActions }} />
            )}
          </div>
        )}
        {page && owner && hasQq && companionActions?.qqPane !== undefined && (
          <div hidden={tab !== 'qq'} role="tabpanel" id={`${tabId}-qq-panel`}
            aria-labelledby={`${tabId}-qq`} data-nav-dir={tab === 'qq' ? tabNavDir : undefined}>
            {(tab === 'qq' || visitedTabs.has('qq')) && (
              <companionActions.qqPane
                remote={companionActions.qqRemote}
                active={tab === 'qq' && data !== undefined}
                sampleTabLabel={t('lifeQqCompanion')}
              />
            )}
          </div>
        )}
        {page && owner && hasCompanionService && (
          <div hidden={tab !== 'todo'} role="tabpanel" id={`${tabId}-todo-panel`}
            aria-labelledby={`${tabId}-todo`} data-nav-dir={tab === 'todo' ? tabNavDir : undefined}>
            {(tab === 'todo' || visitedTabs.has('todo')) && (
              <LazyTodosTabPanels
                todosProps={{
                  active: tab === 'todo',
                  t,
                  locale: activeLocale,
                  refreshKey: revision,
                  ...(subscribeChanges === undefined ? {} : { subscribeChanges }),
                  ...(todoActions === undefined ? {} : { actions: todoActions }),
                }}
                promisesProps={{
                  active: tab === 'todo',
                  useResource,
                  t,
                  locale: activeLocale,
                  companionActions,
                  ...(subscribeChanges === undefined ? {} : { subscribeChanges }),
                  onPromisesChanged: onBumpRevision,
                  onManagePromises: onOpenDiary,
                }}
              />
            )}
          </div>
        )}
        {!owner && tab === 'current' && manual.manualOpen && <p className={css.hint}>{t('hint')}</p>}
        <MemoryImportPreviewModal importPreview={backup.importPreview} busy={actions.busy} ready={ready} t={t}
          onClose={backup.handleCloseImportPreview} onConfirm={backup.confirmImportMemories} />
        {capabilities.hasRecordStudyReview && actions.studyReviewOpen && (
          <LazyStudyReviewModal open={actions.studyReviewOpen} t={t} items={actions.dueStudyReviews}
            onRate={actions.handleStudyRate} onCompleted={actions.handleStudyCompleted} onClose={actions.handleStudyClose} />
        )}
      </div>
    </>
  )
}
