/** Status overview and manual sync trigger card for one workspace or library knowledge scope. */
import type { ReactNode } from 'react'
import type {
  KnowledgeStatus,
  KnowledgeSyncSummary,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import {
  Button,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeSettingsPage.module.css'
import type { NS } from './locales.ts'

type Translator = PropsLocale<typeof NS>['t']

function indexState(status: KnowledgeStatus, syncing: boolean, error: string | null): StateDotState {
  if (syncing) return 'ongoing'
  if (error !== null || status.errorFiles.length > 0) return 'error'
  if (status.ocrRequiredFiles.length > 0 || status.skippedLargeFiles > 0
    || (status.ragflow !== undefined && status.ragflow.state !== 'ready')) return 'warning'
  return status.indexedFileCount > 0 || status.lastSyncedAt !== null ? 'done' : 'idle'
}

function formatSyncTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

/** Props for the knowledge index overview card. */
export interface KnowledgeIndexOverviewCardProps {
  readonly isLibrary: boolean
  readonly status: KnowledgeStatus | null
  readonly statusError: string | null
  readonly syncing: boolean
  readonly accessible: boolean
  readonly summary: KnowledgeSyncSummary | null
  readonly syncNotice: string | null
  readonly syncError: string | null
  readonly onSync: () => void
  readonly onRetryStatus: () => void
  readonly onDismissStatusError: () => void
  readonly onDismissSyncError: () => void
  /** Optional search disclosure rendered inside the card under the overview header. */
  readonly search?: ReactNode
  readonly t: Translator
}

/** Render index counts, remote status, sync errors, and manual refresh trigger. */
export function KnowledgeIndexOverviewCard(props: KnowledgeIndexOverviewCardProps) {
  const {
    isLibrary,
    status,
    statusError,
    syncing,
    accessible,
    summary,
    syncNotice,
    syncError,
    onSync,
    onRetryStatus,
    onDismissStatusError,
    onDismissSyncError,
    search,
    t,
  } = props
  const remote = isLibrary ? undefined : status?.ragflow
  const lastSyncedLine = status === null
    ? null
    : status.lastSyncedAt === null
      ? t('neverSynced')
      : t('lastSyncedLabel', { time: formatSyncTime(status.lastSyncedAt) })

  return (
    <section className={css.card} aria-label={t('indexOverview')}>
      <div className={css.cardHeader}>
        <h3>{t('indexOverview')}</h3>
        {status !== null && (
          <div className={css.overviewSummary} role="status">
            <StateDot state={indexState(status, syncing, statusError)} size={8} />
            {isLibrary ? (
              <>
                {status.indexedFileCount > 0 && (
                  <p className={css.overviewPrimary}>
                    {t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}
                  </p>
                )}
                <p className={css.hint}>{lastSyncedLine}</p>
              </>
            ) : remote === undefined ? (
              <>
                <p className={css.hint}>{t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}</p>
                <p className={css.hint}>{lastSyncedLine}</p>
              </>
            ) : remote.state === 'ready' ? (
              <>
                <p className={css.hint}>
                  {t('ragflowCounts', {
                    files: remote.documentCount ?? 0,
                    parsed: remote.parsedDocumentCount ?? 0,
                    chunks: status.totalChunks,
                  })}
                </p>
                {remote.embeddingModel && <p className={css.hint}>{t('ragflowModel', { model: remote.embeddingModel })}</p>}
                {remote.embeddingProvider === 'other' && <p className={css.hint}>{t('ragflowOtherModel')}</p>}
              </>
            ) : (
              <p role="status" className={css.hint}>
                {t(
                  remote.state === 'unconfigured'
                    ? 'ragflowUnconfigured'
                    : remote.state === 'unbound'
                      ? 'ragflowUnbound'
                      : 'ragflowUnavailable',
                )}
              </p>
            )}
            {status.ocrRequiredFiles.length > 0 && (
              <p className={css.hint}>{t('ocrSectionTitle', { count: status.ocrRequiredFiles.length })}</p>
            )}
            {status.errorFiles.length > 0 && <p className={css.hint}>{t('indexErrors', { count: status.errorFiles.length })}</p>}
            {status.skippedLargeFiles > 0 && (
              <p className={css.hint}>{t('skippedLargeLabel', { count: status.skippedLargeFiles })}</p>
            )}
          </div>
        )}
        <Button variant="outline" size="sm" disabled={syncing || !accessible} onClick={onSync}>
          {t(syncing ? 'syncingButton' : 'syncButton')}
        </Button>
      </div>
      {search}
      {status === null && statusError === null && <p role="status" className={css.hint}>{t('loadingIndex')}</p>}
      {statusError !== null && (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{statusError === '' ? t('statusUnavailable') : statusError}</p>
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={onRetryStatus}>{t('retryStatus')}</Button>
            <Button variant="ghost" size="sm" onClick={onDismissStatusError}>{t('dismissError')}</Button>
          </div>
        </div>
      )}
      {syncNotice !== null && <p role="status" className={css.hint}>{syncNotice}</p>}
      {summary?.bailianEmbeddingFailed === true && <p role="alert" className={css.error}>{t('embeddingBailianFailed')}</p>}
      {syncError !== null && (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{syncError}</p>
          <Button variant="ghost" size="sm" onClick={onDismissSyncError}>{t('dismissError')}</Button>
        </div>
      )}
    </section>
  )
}
