/** Shared filter constants, pagination, empty states, and import preview modal extracted from {@link MemoryEntry}. */
import type React from 'react'
import { useCallback } from 'react'
import { Button, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryOwnerFilter, MemoryOwnerQuery } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { MemoryKey, NS } from './locales.ts'
import type {
  ImportedMemoryCandidate,
  MemoryBackupParseErrorCode,
  MemoryImportScopeSkipReason,
} from './memory-export.ts'
import css from './MemoryEntry.module.css'

type TranslateFn = PropsLocale<typeof NS>['t']

/** Number of recent memory notes displayed per disclosure section. */
export const RECENT_PAGE_SIZE = 10

/** Category filter choices displayed in the Memory Book toolbar. */
export const CATEGORY_FILTERS: readonly NonNullable<MemoryOwnerQuery['category']>[] = [
  'all', 'user_fact', 'ai_background', 'shared_experience',
]

/** Domain filter choices displayed in the Memory Book toolbar. */
export const DOMAIN_FILTERS: readonly NonNullable<MemoryOwnerQuery['domain']>[] = ['all', 'daily', 'project', 'study']

/** Locale keys for domain filter chips. */
export const DOMAIN_FILTER_LABELS: Record<NonNullable<MemoryOwnerQuery['domain']>, MemoryKey> = {
  all: 'domainAll', daily: 'domainDaily', project: 'domainProject', study: 'domainStudy',
}

/** Scope filter choices displayed in the Memory Book toolbar. */
export const SCOPE_FILTERS: readonly MemoryOwnerFilter[] = ['all', 'global', 'workspace', 'session']

/** History record status filter choices. */
export const HISTORY_STATUS_FILTERS: readonly NonNullable<MemoryOwnerQuery['historyStatus']>[] = [
  'all', 'active', 'superseded', 'deleted', 'invalidated', 'expired', 'needs_reverify', 'stale_suspect',
]

/** Locale keys for scope filter chips. */
export const SCOPE_FILTER_LABELS: Record<MemoryOwnerFilter, MemoryKey> = {
  all: 'filterScopeAll', global: 'filterScopeGlobal', workspace: 'filterScopeWorkspace', session: 'filterScopeSession',
}

/** Locale keys for history status filter chips. */
export const HISTORY_STATUS_LABELS: Record<NonNullable<MemoryOwnerQuery['historyStatus']>, MemoryKey> = {
  all: 'filterAll',
  active: 'statusActive',
  superseded: 'statusSuperseded',
  deleted: 'statusDeleted',
  invalidated: 'statusInvalidated',
  expired: 'statusExpired',
  needs_reverify: 'statusNeedsReverify',
  stale_suspect: 'statusStaleSuspect',
}

/** Locale keys for JSON backup import validation errors. */
export const MEMORY_IMPORT_ERROR_KEYS: Readonly<Record<MemoryBackupParseErrorCode, MemoryKey>> = {
  'too-large': 'memoryImportErrorTooLarge',
  'invalid-json': 'memoryImportErrorInvalidJson',
  'unsupported-version': 'memoryImportErrorUnsupportedVersion',
  'invalid-items': 'memoryImportErrorInvalidItems',
  'too-many-items': 'memoryImportErrorTooManyItems',
}

const MEMORY_IMPORT_PREVIEW_CAP = 20

/** One preview entry annotated with optional pre-confirmation scope skip reason. */
export interface MemoryImportPreviewEntry {
  readonly item: ImportedMemoryCandidate
  readonly skipReason?: MemoryImportScopeSkipReason | undefined
}

/** Pending JSON backup import summary awaiting confirmation. */
export interface MemoryImportPreviewState {
  readonly filename: string
  readonly unique: readonly ImportedMemoryCandidate[]
  readonly entries?: readonly MemoryImportPreviewEntry[] | undefined
  readonly actionableCount?: number | undefined
  readonly skippedWorkspaceCount?: number | undefined
  readonly skippedSessionCount?: number | undefined
  readonly duplicateCount: number
  readonly skippedInvalidCount: number
}

/** Compact previous/next pager shared across approved, pending, and history lists. */
export function Pagination({ label, page, pages, onPage, t }: {
  label: string
  page: number
  pages: number
  onPage: (page: number) => void
  t: TranslateFn
}): React.JSX.Element | null {
  const handlePrev = useCallback(() => { onPage(page - 1) }, [onPage, page])
  const handleNext = useCallback(() => { onPage(page + 1) }, [onPage, page])
  if (pages <= 1) return null
  return <nav className={css.pages} aria-label={label}>
    <Button size="sm" variant="outline" disabled={page === 0} onClick={handlePrev}>{t('previous')}</Button>
    <span>{t('page', { page: page + 1, pages })}</span>
    <Button size="sm" variant="outline" disabled={page + 1 >= pages} onClick={handleNext}>{t('next')}</Button>
  </nav>
}

/** Distinguish an empty filtered result from an empty library and offer the shared reset. */
export function FilteredEmpty({ t, onClear }: { t: TranslateFn; onClear: () => void }): React.JSX.Element {
  return <p className={css.filteredEmpty}>{t('filteredEmpty')}
    <button type="button" className={css.filterClear} onClick={onClear}>{t('clearFilters')}</button>
  </p>
}

/** Confirmation modal previewing deduplicated JSON backup memories before import. */
export function MemoryImportPreviewModal({
  importPreview,
  busy,
  ready,
  t,
  onClose,
  onConfirm,
}: {
  importPreview: MemoryImportPreviewState | null
  busy: boolean
  ready: boolean
  t: TranslateFn
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const sensitiveCount = importPreview === null
    ? 0
    : importPreview.unique.filter(item => needsSensitiveConfirmation(item.body)).length
  const allEntries: readonly MemoryImportPreviewEntry[] = importPreview === null
    ? []
    : (importPreview.entries ?? importPreview.unique.map(item => ({ item })))
  const previewEntries = allEntries.slice(0, MEMORY_IMPORT_PREVIEW_CAP)
  const hiddenCount = importPreview === null ? 0 : allEntries.length - previewEntries.length
  const skippedWorkspaceCount = importPreview?.skippedWorkspaceCount ?? 0
  const skippedSessionCount = importPreview?.skippedSessionCount ?? 0

  return (
    <Modal
      open={importPreview !== null}
      title={t('memoryImportModalTitle')}
      closeLabel={t('close')}
      description={importPreview === null ? '' : t('memoryImportModalDesc', { file: importPreview.filename })}
      className={css.confirmModal ?? ''}
      onClose={onClose}
      footer={<>
        <Button data-modal-autofocus disabled={busy} onClick={onClose}>
          {t('cancelSettings')}
        </Button>
        <Button
          variant="primary"
          disabled={!ready || importPreview === null || importPreview.unique.length === 0}
          onClick={onConfirm}
        >
          {t('memoryImportConfirmAction', { count: importPreview?.unique.length ?? 0 })}
        </Button>
      </>}
    >
      {importPreview !== null && (
        <div className={css.importPreviewBody}>
          <p className={css.importSummaryLine}>
            {t('memoryImportSummaryCounts', {
              count: importPreview.unique.length,
              duplicates: importPreview.duplicateCount,
            })}
          </p>
          {importPreview.skippedInvalidCount > 0 && (
            <p className={css.importHintLine}>
              {t('memoryImportSkippedInvalid', { count: importPreview.skippedInvalidCount })}
            </p>
          )}
          {skippedWorkspaceCount > 0 && (
            <p className={css.alert} role="note">
              {t('memoryImportMissingWorkspaceNotice', { count: skippedWorkspaceCount })}
            </p>
          )}
          {skippedSessionCount > 0 && (
            <p className={css.alert} role="note">
              {t('memoryImportMissingSessionNotice', { count: skippedSessionCount })}
            </p>
          )}
          {sensitiveCount > 0 && (
            <p className={css.alert} role="note">
              {t('memoryImportSensitiveNotice', { count: sensitiveCount })}
            </p>
          )}
          {importPreview.unique.length === 0 ? (
            <p className={css.muted}>{t('memoryImportNothingNew')}</p>
          ) : (
            <>
              <ul className={`${css.list} ${css.importPreviewList}`} aria-label={t('memoryImportPreviewListLabel')}>
                {previewEntries.map((entry, idx) => (
                  <li key={`${String(idx)}-${entry.item.category}-${entry.item.scopeKind}`} className={css.importPreviewItem}>
                    <div className={css.importPreviewMeta}>
                      <Tag>{t(entry.item.category)}</Tag>
                      <Tag>{t(entry.item.scopeKind)}</Tag>
                      {entry.skipReason === 'missing-workspace-context' && (
                        <Tag tone="warning">{t('memoryImportSkipWorkspaceTag')}</Tag>
                      )}
                      {entry.skipReason === 'missing-session-context' && (
                        <Tag tone="warning">{t('memoryImportSkipSessionTag')}</Tag>
                      )}
                      {needsSensitiveConfirmation(entry.item.body) && (
                        <Tag tone="warning">{t('memoryImportSensitiveTag')}</Tag>
                      )}
                    </div>
                    <p className={css.importPreviewText}>{entry.item.body}</p>
                  </li>
                ))}
              </ul>
              {hiddenCount > 0 && (
                <p className={css.importHintLine}>{t('memoryImportMoreItems', { count: hiddenCount })}</p>
              )}
            </>
          )}
        </div>
      )}
    </Modal>
  )
}
