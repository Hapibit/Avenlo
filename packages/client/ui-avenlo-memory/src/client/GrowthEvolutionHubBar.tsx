/** Transparent Persona Growth Evolution Hub Bar and unified Evolutions tab panel for MemoryEntry. */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { GrowthEvolutionResult, GrowthEvolutionScope } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { GrowthEvolutionOutcomeLine, GrowthTraitMetaRow } from './GrowthEvolutionControlBar.tsx'
import { MemoryEvolutionCard, type MemoryEvolutionEntry } from './MemoryEvolutionCard.tsx'
import { detectLocaleFromCopy } from './companion-persona-locales.ts'
import {
  filterRealGrowthTraits,
  formatGrowthTimestamp,
  readGrowthAutoEvolution,
  resolveGlobalGrowthEvolve,
  type GrowthEvolutionStatusState,
  type PersonaRecordWithGrowthMeta,
} from './growth-evolution-helpers.ts'
import type { NS } from './locales.ts'
import { FilteredEmpty, Pagination } from './memory-entry-parts.tsx'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'
import evo from './GrowthEvolution.module.css'

/** Props for {@link GrowthEvolutionHubBar}. */
export interface GrowthEvolutionHubBarProps {
  readonly persona: PersonaRecordWithGrowthMeta
  readonly t: PropsLocale<typeof NS>['t']
  readonly ready: boolean
  readonly compact?: boolean | undefined
  readonly onEvolveGlobal?: ((signal: AbortSignal) => Promise<GrowthEvolutionResult>) | undefined
  readonly onEvolved: () => void
  readonly onManageGrowth?: (() => void) | undefined
}

const MAX_PREVIEW_PAGE = 4
const MAX_PREVIEW_COMPACT = 3

/**
 * Surfaces cross-device persona growth evolution telemetry, real evolved impressions preview,
 * and a one-click global evolution trigger directly inside `History & Evolution -> Evolution`.
 */
export function GrowthEvolutionHubBar({
  persona,
  t,
  ready,
  compact = false,
  onEvolveGlobal,
  onEvolved,
  onManageGrowth,
}: GrowthEvolutionHubBarProps): React.JSX.Element {
  const [evolving, setEvolving] = useState(false)
  const [status, setStatus] = useState<GrowthEvolutionStatusState>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const locale = detectLocaleFromCopy(t('close'))

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [])

  const realGrowth = useMemo(() => filterRealGrowthTraits(persona.growth), [persona.growth])
  const autoState = readGrowthAutoEvolution(persona)
  const lastRunAt = formatGrowthTimestamp(autoState.lastEvolvedAt)
  const previewLimit = compact ? MAX_PREVIEW_COMPACT : MAX_PREVIEW_PAGE
  const previewItems = realGrowth.slice(0, previewLimit)
  const hiddenCount = Math.max(0, realGrowth.length - previewItems.length)
  const hasSoftMeta = !persona.growthEnabled || lastRunAt !== null || autoState.lastSummary !== undefined || status !== null

  const handleEvolveGlobal = useCallback((): void => {
    if (onEvolveGlobal === undefined || evolving || !ready || !persona.growthEnabled) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setEvolving(true)
    setStatus(null)
    void onEvolveGlobal(controller.signal).then(
      (result) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current) return
        setEvolving(false)
        setStatus({ kind: 'done', ...result })
        onEvolved()
      },
      (cause: unknown) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current) return
        setEvolving(false)
        setStatus({
          kind: 'failed',
          detail: formatFriendlyMemoryError(cause, t('growthEvolveFailed')),
        })
      },
    )
  }, [evolving, onEvolveGlobal, onEvolved, persona.growthEnabled, ready, t])

  return (
    <section
      className={evo.hubCard}
      aria-label={t('growthHubRegionAria')}
      data-growth-evolution-hub="true"
      data-compact={compact ? 'true' : undefined}
    >
      <div className={evo.hubHeader}>
        <div className={evo.hubTitleGroup}>
          <div className={evo.hubTitleRow}>
            <h3 className={evo.hubTitle}>{t('growthHubTitle')}</h3>
            {realGrowth.length > 0 && (
              <span className={evo.hubCount}>
                {t('growthHubCountStat', { count: realGrowth.length })}
              </span>
            )}
          </div>
          <p className={evo.hubSubtitle}>{t('growthHubSubtitle')}</p>
        </div>

        <div className={evo.hubActions}>
          <Button
            size="sm"
            variant="primary"
            className={evo.hubPrimaryBtn}
            disabled={!ready || evolving || !persona.growthEnabled || onEvolveGlobal === undefined}
            onClick={handleEvolveGlobal}
          >
            {evolving ? t('growthHubEvolvingBtn') : t('growthHubEvolveGlobalBtn')}
          </Button>
          {onManageGrowth !== undefined && (
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={onManageGrowth}
            >
              {t('growthHubManageBtn')}
            </Button>
          )}
        </div>
      </div>

      {hasSoftMeta && (
        <div className={evo.hubTelemetryStrip}>
          {(!persona.growthEnabled || lastRunAt !== null) && (
            <div className={evo.hubTelemetryRow}>
              {!persona.growthEnabled && (
                <span className={evo.statusReadout} data-state="disabled">{t('growthHubDisabledBadge')}</span>
              )}
              {lastRunAt !== null && (
                <span className={evo.lastRunMeta}>{t('growthHubLastRun', { at: lastRunAt })}</span>
              )}
            </div>
          )}
          {autoState.lastSummary !== undefined && (
            <p className={evo.lastSummaryLine}>{autoState.lastSummary}</p>
          )}
          {status !== null && <GrowthEvolutionOutcomeLine status={status} t={t} />}
        </div>
      )}

      <div className={evo.hubPreviewBlock}>
        <h4 className={evo.hubPreviewHeading}>{t('growthHubPreviewHeading')}</h4>
        {previewItems.length > 0 ? (
          <>
            <ul className={evo.hubPreviewList}>
              {previewItems.map(item => (
                <li
                  key={item.id}
                  className={evo.hubPreviewItem}
                  data-pinned={item.pinned ? 'true' : undefined}
                  data-enabled={item.enabled ? 'true' : 'false'}
                >
                  <p className={evo.hubPreviewText}>{item.text}</p>
                  <GrowthTraitMetaRow trait={item} t={t} locale={locale} />
                </li>
              ))}
            </ul>
            {hiddenCount > 0 && (
              onManageGrowth !== undefined ? (
                <button type="button" className={evo.hubMoreLink} onClick={onManageGrowth}>
                  {t('growthHubPreviewMore', { count: hiddenCount })}
                </button>
              ) : (
                <p className={evo.hubMoreText}>{t('growthHubPreviewMore', { count: hiddenCount })}</p>
              )
            )}
          </>
        ) : (
          <p className={evo.hubEmptyHint}>
            {t(persona.growthEnabled ? 'growthHubPreviewEmpty' : 'growthDisabledEmptyHint')}
          </p>
        )}
      </div>
    </section>
  )
}

/** Props for {@link MemoryEvolutionsTabPanel}. */
export interface MemoryEvolutionsTabPanelProps {
  readonly panelId: string
  readonly tabLabelId: string
  readonly page: boolean
  readonly persona?: PersonaRecordWithGrowthMeta | undefined
  readonly evolutions: readonly MemoryEvolutionEntry[]
  readonly evolutionTotal: number
  readonly evolutionPage: number
  readonly evolutionPages: number
  readonly evolutionRecordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly historyFiltered: boolean
  readonly ready: boolean
  readonly confirmContextKey: string
  readonly t: PropsLocale<typeof NS>['t']
  readonly onClearFilters: () => void
  readonly onEvolutionPage: (page: number) => void
  readonly onUndo: (id: string) => void
  readonly onRollbackCausalClosure?: ((targetId: string) => void) | undefined
  readonly companionActions?: {
    readonly evolveGrowthGlobal?: ((signal: AbortSignal) => Promise<GrowthEvolutionResult>) | undefined
    readonly evolveGrowth?: (
      (sessionId: SessionId, signal: AbortSignal, scope?: GrowthEvolutionScope) => Promise<GrowthEvolutionResult>
    ) | undefined
  } | undefined
  readonly sessionId?: SessionId | undefined
  readonly onEvolved: () => void
  readonly onManageGrowth?: (() => void) | undefined
  readonly filterMeta?: React.ReactNode
  readonly maintenanceTools?: React.ReactNode
  readonly maintenanceOpen?: boolean | undefined
}

/**
 * Combined `History & Evolution -> Evolution` tabpanel keeping Persona Growth Evolution front and center,
 * showing the memory maintenance log only when entries exist (or filtered), and tucking raw maintenance tools into a collapsed disclosure.
 */
export function MemoryEvolutionsTabPanel({
  panelId,
  tabLabelId,
  page,
  persona,
  evolutions,
  evolutionTotal,
  evolutionPage,
  evolutionPages,
  evolutionRecordById,
  historyFiltered,
  ready,
  confirmContextKey,
  t,
  onClearFilters,
  onEvolutionPage,
  onUndo,
  onRollbackCausalClosure,
  companionActions,
  sessionId,
  onEvolved,
  onManageGrowth,
  filterMeta,
  maintenanceTools,
  maintenanceOpen = false,
}: MemoryEvolutionsTabPanelProps): React.JSX.Element {
  const onEvolveGlobal = resolveGlobalGrowthEvolve(companionActions, sessionId)
  const showLogSection = persona === undefined || evolutions.length > 0 || evolutionTotal > 0 || historyFiltered
  return (
    <div
      role="tabpanel"
      id={panelId}
      aria-labelledby={tabLabelId}
      className={evo.evolutionsStack}
    >
      {persona !== undefined && (
        <GrowthEvolutionHubBar
          persona={persona}
          t={t}
          ready={ready}
          compact={!page}
          {...(onEvolveGlobal === undefined ? {} : { onEvolveGlobal })}
          onEvolved={onEvolved}
          {...(onManageGrowth === undefined ? {} : { onManageGrowth })}
        />
      )}
      {filterMeta}
      {showLogSection && (
        <section
          className={`${css.memorySection} ${page ? css.sheetSection : ''}`}
          aria-label={t('growthHubLogDividerHeading')}
        >
          <div className={evo.logHeader}>
            <div className={evo.hubTitleRow}>
              <h3 className={evo.hubTitle}>{t('growthHubLogDividerHeading')}</h3>
              {evolutionTotal > 0 && <span className={evo.hubCount}>{evolutionTotal}</span>}
            </div>
            <p className={evo.hubSubtitle}>{t('growthHubLogDividerHint')}</p>
          </div>
          {evolutions.length === 0 ? (
            historyFiltered
              ? <FilteredEmpty t={t} onClear={onClearFilters} />
              : <small className={management.emptyHint}>{t('evolutionsEmpty')}</small>
          ) : (
            <ul className={`${css.list} ${management.timeline}`}>
              {evolutions.map(entry => (
                <MemoryEvolutionCard
                  key={entry.id}
                  entry={entry}
                  recordById={evolutionRecordById}
                  t={t}
                  ready={ready}
                  confirmContextKey={confirmContextKey}
                  onUndo={onUndo}
                  {...(onRollbackCausalClosure === undefined ? {} : { onRollbackCausalClosure })}
                />
              ))}
            </ul>
          )}
          <Pagination label={t('evolutions')} page={evolutionPage} pages={evolutionPages} onPage={onEvolutionPage} t={t} />
        </section>
      )}
      {maintenanceTools !== undefined && maintenanceTools !== null && (
        <details
          className={evo.maintenanceFold}
          open={maintenanceOpen || undefined}
          data-avenlo-evolution-maintenance=""
        >
          <summary className={evo.maintenanceSummary}>{t('growthHubMaintenanceSummary')}</summary>
          <div className={evo.maintenanceBody}>{maintenanceTools}</div>
        </details>
      )}
    </div>
  )
}
