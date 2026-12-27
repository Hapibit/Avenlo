/** Memoized ledger item row for {@link PetOrganizerLedgerSection}. */
import { memo, useCallback } from 'react'
import { ActionMenu } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetOrganizedEntry } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import css from './PetPage.module.css'

export interface LedgerCategoryOption {
  readonly value: string
  readonly label: string
}

export interface PetOrganizerLedgerRowProps {
  readonly entry: PetOrganizedEntry
  readonly ready: boolean
  readonly isRowBusy: boolean
  readonly isConfirmingUndo: boolean
  readonly isPickerOpen: boolean
  readonly refileCategory: string
  readonly categoriesLoading: boolean
  readonly categoryOptions: readonly LedgerCategoryOption[]
  readonly canReveal: boolean
  readonly canRefile: boolean
  readonly canUndo: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onReveal: (entry: PetOrganizedEntry) => void
  readonly onToggleRefile: (entry: PetOrganizedEntry) => void
  readonly onStartUndoConfirm: (entryId: string) => void
  readonly onConfirmUndo: (entry: PetOrganizedEntry) => void
  readonly onCancelUndo: () => void
  readonly onRefileCategoryChange: (nextCategory: string) => void
  readonly onConfirmRefile: (entry: PetOrganizedEntry) => void
  readonly onCancelRefile: () => void
}

function statusBadgeKey(status: PetOrganizedEntry['status']): PetKey {
  if (status === 'undone') return 'organizerLedgerStatusUndone'
  if (status === 'refiled') return 'organizerLedgerStatusRefiled'
  return 'organizerLedgerStatusMoved'
}

function destinationFolder(entry: PetOrganizedEntry): string {
  const folders = entry.targetPath.split(/[\\/]/u).slice(0, -1)
  return folders.at(-1) || entry.category
}

let shortSameYearFmt: Intl.DateTimeFormat | null | undefined
let shortOtherYearFmt: Intl.DateTimeFormat | null | undefined
let fullFmt: Intl.DateTimeFormat | null | undefined
let cachedCurrentYear = -1
let cachedCurrentYearStart = 0
let cachedCurrentYearEnd = 0

function getCurrentYear(): number {
  const now = Date.now()
  if (now < cachedCurrentYearStart || now >= cachedCurrentYearEnd) {
    const current = new Date(now)
    cachedCurrentYear = current.getFullYear()
    cachedCurrentYearStart = new Date(cachedCurrentYear, 0, 1).getTime()
    cachedCurrentYearEnd = new Date(cachedCurrentYear + 1, 0, 1).getTime()
  }
  return cachedCurrentYear
}

function getLedgerFormatters(): {
  readonly shortSameYear: Intl.DateTimeFormat
  readonly shortOtherYear: Intl.DateTimeFormat
  readonly full: Intl.DateTimeFormat
} | null {
  if (shortSameYearFmt === undefined) {
    try {
      shortSameYearFmt = new Intl.DateTimeFormat(undefined, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
      shortOtherYearFmt = new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
      fullFmt = new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })
    } catch {
      shortSameYearFmt = null
      shortOtherYearFmt = null
      fullFmt = null
    }
  }
  if (!shortSameYearFmt || !shortOtherYearFmt || !fullFmt) return null
  return {
    shortSameYear: shortSameYearFmt,
    shortOtherYear: shortOtherYearFmt,
    full: fullFmt,
  }
}

function formatLedgerTimestamp(timestamp: number): {
  readonly iso: string
  readonly short: string
  readonly full: string
} | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return null
  const iso = date.toISOString()
  const includeYear = date.getFullYear() !== getCurrentYear()
  const formatters = getLedgerFormatters()
  if (formatters === null) {
    return { iso, short: iso.slice(0, 16).replace('T', ' '), full: iso }
  }
  try {
    const short = (includeYear ? formatters.shortOtherYear : formatters.shortSameYear).format(date)
    const full = formatters.full.format(date)
    return { iso, short, full }
  } catch {
    return { iso, short: iso.slice(0, 16).replace('T', ' '), full: iso }
  }
}

export const PetOrganizerLedgerRow = memo(function PetOrganizerLedgerRow({
  entry,
  ready,
  isRowBusy,
  isConfirmingUndo,
  isPickerOpen,
  refileCategory,
  categoriesLoading,
  categoryOptions,
  canReveal,
  canRefile,
  canUndo,
  t,
  onReveal,
  onToggleRefile,
  onStartUndoConfirm,
  onConfirmUndo,
  onCancelUndo,
  onRefileCategoryChange,
  onConfirmRefile,
  onCancelRefile,
}: PetOrganizerLedgerRowProps): React.JSX.Element {
  const isActiveMoved = entry.status !== 'undone'
  const timestamp = formatLedgerTimestamp(entry.updatedAt || entry.createdAt)
  const handleConfirmUndoClick = useCallback(() => { onConfirmUndo(entry) }, [entry, onConfirmUndo])
  const handleConfirmRefileClick = useCallback(() => { onConfirmRefile(entry) }, [entry, onConfirmRefile])

  return (
    <li
      className={css.organizerLedgerItem}
      data-ledger-entry-id={entry.entryId}
      data-ledger-status={entry.status}
    >
      <div className={css.organizerLedgerItemHead}>
        <div className={css.organizerLedgerIdentity}>
          <span
            className={css.organizerLedgerFileName}
            role="group"
            title={entry.sourcePath}
            aria-label={t('organizerLedgerSourcePathAria', { path: entry.sourcePath })}
          >
            {entry.fileName}
          </span>
          <span
            className={css.organizerLedgerDestination}
            role="group"
            title={entry.targetPath}
            aria-label={t('organizerLedgerTargetPathAria', { path: entry.targetPath })}
          >
            {destinationFolder(entry)}
          </span>
        </div>
        <span className={css.organizerLedgerStatus}>
          <StateDot state={isActiveMoved ? 'done' : 'idle'} size={7} />
          {t(statusBadgeKey(entry.status))}
        </span>
        {timestamp !== null && (
          <time className={css.organizerLedgerTime} dateTime={timestamp.iso} title={timestamp.full}>
            {timestamp.short}
          </time>
        )}
        {isActiveMoved && (
          <ActionMenu
            label={t('organizerLedgerMore')}
            ariaLabel={t('organizerLedgerMoreLabel', { fileName: entry.fileName })}
            disabled={!ready || isRowBusy}
            variant="ghost"
            size="sm"
            chevron={false}
            actions={[
              {
                id: 'reveal',
                label: t('organizerLedgerActionReveal'),
                disabled: !canReveal,
                run: () => { onReveal(entry) },
              },
              {
                id: 'refile',
                label: t('organizerLedgerActionRefile'),
                disabled: !canRefile,
                run: () => { onToggleRefile(entry) },
              },
              {
                id: 'undo',
                label: t('organizerLedgerActionUndo'),
                disabled: !canUndo,
                danger: true,
                run: () => { onStartUndoConfirm(entry.entryId) },
              },
            ]}
          />
        )}
      </div>

      {isActiveMoved && isConfirmingUndo && (
        <div className={css.organizerLedgerActions} role="group" aria-label={t('organizerLedgerActionUndo')}>
          <span className={css.hint}>{t('organizerLedgerSourcePathAria', { path: entry.sourcePath })}</span>
          <Button
            size="sm"
            variant="outline"
            className={css.dangerButton}
            data-danger-confirm=""
            disabled={!ready || isRowBusy || !canUndo}
            onClick={handleConfirmUndoClick}
          >
            {t('organizerLedgerActionUndoConfirm')}
          </Button>
          <Button size="sm" variant="outline" disabled={isRowBusy} onClick={onCancelUndo}>
            {t('cancel')}
          </Button>
        </div>
      )}

      {isPickerOpen && (
        <div className={css.organizerLedgerRefileBar} data-ledger-refile-picker={entry.entryId}>
          {categoryOptions.length === 0
            ? <small className={css.hint}>{t('organizerLedgerRefileNoCategories')}</small>
            : (
              <>
                <div className={css.organizerLedgerRefileSelect}>
                  <PetSelectMenu
                    label={t('organizerLedgerRefileSelectLabel')}
                    value={refileCategory || entry.category}
                    options={categoryOptions}
                    disabled={!ready || isRowBusy || categoriesLoading}
                    onChange={onRefileCategoryChange}
                  />
                </div>
                <div className={css.organizerLedgerRefileBtns}>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={
                      !ready
                      || isRowBusy
                      || refileCategory.trim().length === 0
                      || refileCategory.trim() === entry.category
                    }
                    title={
                      (refileCategory.trim().length === 0 || refileCategory.trim() === entry.category)
                        ? t('disabledHintSelectDifferentCategory')
                        : undefined
                    }
                    onClick={handleConfirmRefileClick}
                  >
                    {t('organizerLedgerRefileConfirm')}
                  </Button>
                  <Button size="sm" variant="outline" disabled={isRowBusy} onClick={onCancelRefile}>
                    {t('cancel')}
                  </Button>
                </div>
              </>
            )}
        </div>
      )}
    </li>
  )
})
