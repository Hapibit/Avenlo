/** Transparent memory evolution timeline card surfacing both produced (`after`) and prior (`before`) records. */
import type React from 'react'
import { useMemo, useState } from 'react'
import type { MemoryEvolutionView, MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import { formatMemoryTime } from './MemoryRecordRow.tsx'
import management from './MemoryManagement.module.css'

/** Evolution view structurally extended with optional backend-materialized `after` records. */
export type MemoryEvolutionEntry = MemoryEvolutionView & {
  readonly after?: readonly MemoryRecord[] | undefined
}

/** Props for {@link MemoryEvolutionCard}. */
export interface MemoryEvolutionCardProps {
  readonly entry: MemoryEvolutionEntry
  readonly recordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly t: MemoryEntryProps['t']
  readonly ready: boolean
  readonly confirmContextKey?: string | undefined
  readonly onUndo: (evolutionId: string) => void
  readonly onRollbackCausalClosure?: ((targetId: MemoryId) => void) | undefined
}

/**
 * Build a lookup table from `approved` and `history` snapshots for fallback resolution of `entry.newIds`.
 * @param approved - Active memory records on the current view (take precedence on duplicate IDs).
 * @param history - Historical memory records on the current view.
 * @returns Read-only lookup map keyed by {@link MemoryId}.
 */
export function buildEvolutionRecordLookup(
  approved: readonly MemoryRecord[] | undefined,
  history: readonly MemoryRecord[] | undefined,
): Map<MemoryId, MemoryRecord> {
  const map = new Map<MemoryId, MemoryRecord>()
  if (approved !== undefined) {
    for (const record of approved) {
      map.set(record.id, record)
    }
  }
  if (history !== undefined) {
    for (const record of history) {
      if (!map.has(record.id)) map.set(record.id, record)
    }
  }
  return map
}

/**
 * Resolve evolved output records produced by an evolution entry.
 * Prefers backend-materialized `entry.after`; falls back to lookup by `entry.newIds` across `approved` and `history`.
 * @param entry - Evolution entry carrying `newIds` and optional `after` records.
 * @param recordById - Fallback record lookup map built from current `approved` and `history` slices.
 * @returns Deduplicated produced records in stable order.
 */
export function resolveEvolutionAfterRecords(
  entry: Pick<MemoryEvolutionEntry, 'after' | 'newIds'>,
  recordById: ReadonlyMap<MemoryId, MemoryRecord>,
): readonly MemoryRecord[] {
  const resolved: MemoryRecord[] = []
  const seen = new Set<MemoryId>()
  if (entry.after !== undefined) {
    for (const record of entry.after) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      resolved.push(record)
    }
  }
  if (resolved.length > 0) return resolved
  for (const id of entry.newIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const found = recordById.get(id)
    if (found !== undefined) resolved.push(found)
  }
  return resolved
}

/**
 * Render one memory evolution audit row with directly visible produced output, prior records, and undo/rollback controls.
 * @param props - Evolution entry, fallback record map, translator, readiness, and mutation callbacks.
 * @returns Flush editorial hairline timeline item.
 */
export function MemoryEvolutionCard({
  entry,
  recordById,
  t,
  ready,
  confirmContextKey,
  onUndo,
  onRollbackCausalClosure,
}: MemoryEvolutionCardProps): React.JSX.Element {
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const effectiveContextKey = confirmContextKey ?? entry.id
  const confirmingRollback = confirmingKey === effectiveContextKey

  const resolvedAfter = useMemo(
    () => resolveEvolutionAfterRecords(entry, recordById),
    [entry, recordById],
  )
  const firstNewId = entry.newIds[0]
  const canRollback = entry.kind !== 'undo' && onRollbackCausalClosure !== undefined && firstNewId !== undefined

  return (
    <li className={management.timelineItem} data-evolution-kind={entry.kind}>
      <div className={management.evolutionHeading}>
        <p className={management.timelineText}>
          {t(entry.kind === 'undo' ? 'undoKind' : entry.kind)} · {entry.summary}
        </p>
        {entry.kind !== 'undo' && (
          <div className={management.evolutionActions}>
            <button
              type="button"
              className={management.undoButton}
              disabled={!ready || entry.undone || entry.undoBlocked}
              title={entry.undone ? t('undoKind') : entry.undoBlocked ? t('undoBlocked') : undefined}
              onClick={() => { onUndo(entry.id) }}
            >
              {t('undo')}
            </button>
            {canRollback && (
              confirmingRollback ? (
                <>
                  <button
                    type="button"
                    className={management.undoButton}
                    disabled={!ready || entry.undone}
                    onClick={() => {
                      setConfirmingKey(null)
                      onRollbackCausalClosure(firstNewId)
                    }}
                  >
                    {t('confirmCausalRollback')}
                  </button>
                  <button
                    type="button"
                    className={management.undoButton}
                    disabled={!ready}
                    onClick={() => { setConfirmingKey(null) }}
                  >
                    {t('cancelSettings')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={management.undoButton}
                  disabled={!ready || entry.undone}
                  onClick={() => { setConfirmingKey(effectiveContextKey) }}
                >
                  {t('causalRollbackAction')}
                </button>
              )
            )}
          </div>
        )}
      </div>

      <div className={management.evolutionMeta}>
        <span>{formatMemoryTime(entry.at)}</span>
        <span>{t('evolutionImpact', { old: entry.oldIds.length, new: entry.newIds.length })}</span>
      </div>

      <div
        className={management.evolutionAfterBlock}
        data-evolution-section="after"
        data-empty={resolvedAfter.length === 0 ? 'true' : undefined}
      >
        <span className={management.evolutionBlockLabel}>{t('evolutionProduced')}</span>
        {resolvedAfter.length > 0 ? (
          <ul className={management.evolutionRecordList}>
            {resolvedAfter.map(record => (
              <li key={record.id} className={management.evolutionRecordItem}>
                <p className={management.evolutionRecordText}>{record.text}</p>
                <div className={management.evolutionRecordMeta}>
                  <span>{t(record.category)}</span>
                  <span className={management.evolutionStatus} data-status={record.status}>
                    {t(record.status)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className={management.evolutionEmptyNote}>
            {entry.newIds.length === 0
              ? t('evolutionNoNewRecords')
              : t('evolutionUnresolvedRecords', { count: entry.newIds.length })}
          </p>
        )}
      </div>

      {entry.before.length > 0 && (
        <div className={management.evolutionBeforeBlock} data-evolution-section="before">
          <span className={management.evolutionBlockLabel}>{t('evolutionBefore')}</span>
          <ul className={management.beforeList}>
            {entry.before.map(record => <li key={record.id}>{record.text}</li>)}
          </ul>
        </div>
      )}
    </li>
  )
}
