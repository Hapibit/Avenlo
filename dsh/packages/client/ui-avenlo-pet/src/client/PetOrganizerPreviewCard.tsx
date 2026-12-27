/** R1 preview-before-apply card displaying grouped folder plans, collision badges, and 1-click apply/undo actions. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  FileOrganizePreviewPlan,
  FileOrganizePreviewPlanItem,
  PetOrganizeBatchResult,
  PetOrganizePreviewItem,
  PetOrganizePreviewSkipItem,
  PetOrganizeSkipReason,
  PetOrganizedEntry,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { formatFriendlyPetError } from './pet-error.ts'
import cardCss from './PetOrganizerPreviewCard.module.css'

const SKIP_REASON_KEYS: Readonly<Record<PetOrganizeSkipReason, PetKey>> = {
  restricted: 'organizerSkipReasonRestricted',
  'excluded-by-rule': 'organizerSkipReasonExcluded',
  missing: 'organizerSkipReasonMissing',
  'not-a-file': 'organizerSkipReasonNotAFile',
  'too-large': 'organizerSkipReasonTooLarge',
  'already-in-warehouse': 'organizerSkipReasonAlreadyInWarehouse',
  transient: 'organizerSkipReasonTransient',
  'invalid-path': 'organizerSkipReasonInvalidPath',
}

/** Props consumed by {@link PetOrganizerPreviewCard}. */
export interface PetOrganizerPreviewCardProps {
  readonly plan: FileOrganizePreviewPlan
  readonly ready: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onApply?: ((paths: readonly string[]) => Promise<PetOrganizeBatchResult>) | undefined
  readonly onUndoEntry?: ((
    entryId: string,
  ) => Promise<{
    readonly ok: boolean
    readonly entry?: PetOrganizedEntry | undefined
    readonly error?: string | undefined
  }>) | undefined
  readonly onBusyChange?: ((busy: boolean) => void) | undefined
  readonly onCancel: () => void
}

function pathBaseName(filePath: string): string {
  const parts = filePath.split(/[/\\]/u)
  return parts[parts.length - 1] ?? filePath
}

function stemAndExt(fileName: string): { readonly stem: string; readonly ext: string } {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0) return { stem: fileName, ext: '' }
  return { stem: fileName.slice(0, dot), ext: fileName.slice(dot) }
}

/**
 * Normalize flat legacy `PetOrganizePreviewItem[]` results into a structured R1 preview plan
 * for browser environments where only `previewOrganizeFiles` is available.
 */
export function previewItemsToR1Plan(
  previewItems: readonly PetOrganizePreviewItem[],
  warehouseDir: string,
): FileOrganizePreviewPlan {
  const items: FileOrganizePreviewPlanItem[] = []
  const skippedItems: PetOrganizePreviewSkipItem[] = []
  const summaryByCategory: Record<string, number> = {}
  const seenPreferredDest = new Set<string>()
  let conflictCount = 0

  for (const item of previewItems) {
    if (item.action === 'skip') {
      skippedItems.push(item)
      continue
    }
    const sourceName = pathBaseName(item.sourcePath)
    const plannedName = pathBaseName(item.plannedDestPath)
    const { stem, ext } = stemAndExt(sourceName)
    const preferredLower = `${item.targetCategory.toLowerCase()}/${sourceName.toLowerCase()}`
    const suffixedByRename = plannedName !== sourceName && plannedName.startsWith(`${stem} (`) && plannedName.endsWith(`)${ext}`)
    const conflict = suffixedByRename || seenPreferredDest.has(preferredLower)
    seenPreferredDest.add(preferredLower)
    if (conflict) conflictCount += 1

    summaryByCategory[item.targetCategory] = (summaryByCategory[item.targetCategory] ?? 0) + 1
    items.push({
      sourcePath: item.sourcePath,
      fileName: sourceName,
      category: item.targetCategory,
      targetRelativePath: `${item.targetCategory}/${plannedName}`,
      plannedDestPath: item.plannedDestPath,
      conflict,
      reason: item.reason,
      matchedCustomRule: item.matchedCustomRule,
    })
  }

  return {
    warehouseDir,
    items,
    skippedItems,
    summaryByCategory,
    reversibility: 'R1_EXACT_UNDO',
    skippedCount: skippedItems.length,
    conflictCount,
    totalCount: items.length + skippedItems.length,
  }
}

export function PetOrganizerPreviewCard({
  plan,
  ready,
  t,
  onApply,
  onUndoEntry,
  onBusyChange,
  onCancel,
}: PetOrganizerPreviewCardProps): React.JSX.Element {
  const [applying, setApplying] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const [appliedEntries, setAppliedEntries] = useState<readonly PetOrganizedEntry[] | null>(null)
  const [appliedFailed, setAppliedFailed] = useState<readonly { readonly path: string; readonly reason: string }[]>([])
  const [undoneSummary, setUndoneSummary] = useState<{ readonly undone: number; readonly failed: number } | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const busyCallbackRef = useRef(onBusyChange)
  busyCallbackRef.current = onBusyChange

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      busyCallbackRef.current?.(false)
    }
  }, [])

  const groupedEntries = useMemo(
    () => Object.entries(plan.summaryByCategory),
    [plan.summaryByCategory],
  )
  const itemsByCategory = useMemo(() => {
    const map = new Map<string, FileOrganizePreviewPlanItem[]>()
    for (const item of plan.items) {
      const bucket = map.get(item.category) ?? []
      bucket.push(item)
      map.set(item.category, bucket)
    }
    return map
  }, [plan.items])

  const handleApply = async (): Promise<void> => {
    if (!ready || applying || undoing || onApply === undefined || plan.items.length === 0) return
    setApplying(true)
    busyCallbackRef.current?.(true)
    setErrorMessage(null)
    setUndoneSummary(null)
    try {
      const result = await onApply(plan.items.map(item => item.sourcePath))
      if (!mountedRef.current) return
      setAppliedEntries(result.entries)
      setAppliedFailed(result.failed)
      if (!result.ok && result.entries.length === 0) {
        const rawReason = result.failed[0]?.reason ?? result.reason
        setErrorMessage(rawReason === undefined ? t('organizerPreviewApplyFailed') : formatFriendlyPetError(rawReason, t('organizerPreviewApplyFailed')))
      }
    } catch (error) {
      if (!mountedRef.current) return
      setErrorMessage(formatFriendlyPetError(error, t('organizerPreviewApplyFailed')))
    } finally {
      if (mountedRef.current) {
        setApplying(false)
      }
      busyCallbackRef.current?.(false)
    }
  }

  const handleUndoAll = async (): Promise<void> => {
    if (!ready || applying || undoing || onUndoEntry === undefined || appliedEntries === null || appliedEntries.length === 0) {
      return
    }
    setUndoing(true)
    busyCallbackRef.current?.(true)
    setErrorMessage(null)
    let undone = 0
    let failed = 0
    let firstError: string | undefined
    const remainingEntries: PetOrganizedEntry[] = []
    try {
      for (const entry of appliedEntries) {
        const res = await onUndoEntry(entry.entryId)
        if (res.ok) {
          undone += 1
        } else {
          failed += 1
          remainingEntries.push(entry)
          firstError ??= res.error
        }
      }
      if (!mountedRef.current) return
      setAppliedEntries(remainingEntries)
      setUndoneSummary({ undone, failed })
      if (failed > 0) {
        setErrorMessage(firstError === undefined ? t('organizerPreviewUndoFailed') : formatFriendlyPetError(firstError, t('organizerPreviewUndoFailed')))
      }
    } catch (error) {
      if (!mountedRef.current) return
      setErrorMessage(formatFriendlyPetError(error, t('organizerPreviewUndoFailed')))
    } finally {
      if (mountedRef.current) {
        setUndoing(false)
      }
      busyCallbackRef.current?.(false)
    }
  }

  const actionsRef = useRef({ handleApply, handleUndoAll })
  actionsRef.current = { handleApply, handleUndoAll }
  const handleApplyClick = useCallback(() => { void actionsRef.current.handleApply() }, [])
  const handleUndoAllClick = useCallback(() => { void actionsRef.current.handleUndoAll() }, [])

  return (
    <section className={cardCss.card} data-pet-organizer-r1-card="">
      <div className={cardCss.header}>
        <span className={cardCss.title}>{t('organizerPreviewR1Title')}</span>
        <span className={cardCss.r1Badge} data-reversibility={plan.reversibility}>
          <StateDot state="done" size={7} />
          <span>{t('organizerPreviewR1Badge')}</span>
        </span>
      </div>

      <p role="status" className={cardCss.summary}>
        {t('organizerPreviewSummary', {
          total: plan.totalCount,
          moveCount: plan.items.length,
          skipCount: plan.skippedCount,
        })}
        {plan.conflictCount > 0 ? t('organizerPreviewConflictCount', { count: plan.conflictCount }) : ''}
      </p>

      {groupedEntries.length > 0 && (
        <div className={cardCss.groups}>
          {groupedEntries.map(([category, count]) => {
            const categoryItems = itemsByCategory.get(category) ?? []
            return (
              <div key={category} className={cardCss.group} data-preview-folder-group={category}>
                <div className={cardCss.groupHeader}>
                  <span className={cardCss.groupName}>{category}</span>
                  <span className={cardCss.groupCount}>{t('organizerPreviewGroupCount', { count })}</span>
                </div>
                <ul className={cardCss.list} aria-label={category}>
                  {categoryItems.map((item, index) => (
                    <li
                      key={`${item.sourcePath}:${String(index)}`}
                      className={cardCss.item}
                      data-preview-action="move"
                      data-preview-conflict={item.conflict ? 'true' : undefined}
                    >
                      <div className={cardCss.badges}>
                        <span className={cardCss.badgeMove}>{t('organizerPreviewActionMove')}</span>
                        {item.matchedCustomRule && (
                          <span className={cardCss.badgeCustom}>{t('organizerPreviewCustomRuleBadge')}</span>
                        )}
                        {item.conflict && (
                          <span className={cardCss.badgeConflict}>{t('organizerPreviewConflictBadge')}</span>
                        )}
                      </div>
                      <code className={cardCss.path} title={item.plannedDestPath}>
                        {`${item.sourcePath} → ${item.targetRelativePath}`}
                      </code>
                      <small className={cardCss.hint}>{`${item.reason} · ${item.plannedDestPath}`}</small>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </div>
      )}

      {plan.skippedItems.length > 0 && (
        <div className={cardCss.group} data-preview-skip-group="">
          <div className={cardCss.groupHeader}>
            <span className={cardCss.groupName}>{t('organizerPreviewSkippedGroup')}</span>
            <span className={cardCss.groupCount}>
              {t('organizerPreviewGroupCount', { count: plan.skippedItems.length })}
            </span>
          </div>
          <ul className={cardCss.list} aria-label={t('organizerPreviewSkippedGroup')}>
            {plan.skippedItems.map((item, index) => (
              <li
                key={`skip:${item.sourcePath}:${String(index)}`}
                className={cardCss.item}
                data-preview-action="skip"
              >
                <div className={cardCss.badges}>
                  <span className={cardCss.badgeSkip}>{t('organizerPreviewActionSkip')}</span>
                  <span className={cardCss.meta}>{t(SKIP_REASON_KEYS[item.reason])}</span>
                </div>
                <code className={cardCss.path}>{item.sourcePath}</code>
                {item.detail.trim().length > 0 && <small className={cardCss.hint}>{item.detail}</small>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {appliedEntries !== null && (
        <p role="status" className={cardCss.feedback}>
          {t('organizerPreviewAppliedStatus', {
            moved: appliedEntries.length,
            failed: appliedFailed.length,
          })}
        </p>
      )}
      {appliedFailed.length > 0 && (
        <div className={cardCss.group} data-preview-failed-details="">
          <div className={cardCss.groupHeader}>
            <span className={cardCss.groupName}>{t('organizerPreviewFailedListTitle')}</span>
            <span className={cardCss.groupCount}>{t('organizerPreviewGroupCount', { count: appliedFailed.length })}</span>
          </div>
          <ul className={cardCss.failedList}>
            {appliedFailed.map(item => (
              <li key={item.path} className={cardCss.failedItem}>
                <code className={cardCss.path}>{item.path}</code>
                <small className={cardCss.feedback} data-tone="error">{formatFriendlyPetError(item.reason, t('organizerPreviewApplyFailed'))}</small>
              </li>
            ))}
          </ul>
        </div>
      )}
      {undoneSummary !== null && (
        <p role="status" className={cardCss.feedback}>
          {t('organizerPreviewUndoneStatus', {
            undone: undoneSummary.undone,
            failed: undoneSummary.failed,
          })}
        </p>
      )}
      {errorMessage !== null && (
        <p role="alert" className={cardCss.feedback} data-tone="error">
          {errorMessage}
        </p>
      )}

      <div className={cardCss.actions}>
        {plan.items.length > 0 && appliedEntries === null && onApply !== undefined && (
          <Button
            size="sm"
            variant="primary"
            disabled={!ready || applying || undoing}
            data-preview-apply=""
            onClick={handleApplyClick}
          >
            {t(applying ? 'organizerPreviewApplying' : 'organizerPreviewApply', { count: plan.items.length })}
          </Button>
        )}
        {appliedEntries !== null && appliedEntries.length > 0 && onUndoEntry !== undefined && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || applying || undoing}
            data-preview-undo=""
            onClick={handleUndoAllClick}
          >
            {t(undoing ? 'organizerPreviewUndoing' : 'organizerPreviewUndoAll')}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={applying || undoing}
          data-preview-cancel=""
          onClick={onCancel}
        >
          {t('organizerPreviewCancel')}
        </Button>
      </div>
    </section>
  )
}
