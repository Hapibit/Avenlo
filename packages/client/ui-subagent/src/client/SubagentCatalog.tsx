/** Flat subagent activity projection for the Session panel. */
import type {
  SessionListState, SessionProjectionMap, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'

/** Business actions supplied by the slot registrations. */
export type SubagentCatalogInjected = {
  openChild: (address: SubagentAddress) => void
  openChildAside: (address: SubagentAddress) => void
  refreshProjection: (parentSessionId: SessionId) => void
  /** Read this catalog and its direct children after explicit activation or retry. */
  prepareCatalog: (parentSessionId: SessionId) => Promise<void>
}

/** Sum the four disjoint durable provider-usage buckets. */
function tokenTotal(
  usage: SessionProjectionMap['tokenUsage'] | undefined,
): number | undefined {
  return usage === undefined
    ? undefined
    : usage.uncachedInputTokens + usage.outputTokens
      + usage.cacheReadTokens + usage.cacheWriteTokens
}

/**
 * Name a catalog entry when it has no description.
 * @param entry - catalog entry.
 * @returns the entry's display name.
 */
export function entryName(entry: SessionProjectionMap['subagentCatalog'][number]): string {
  return entry.mode === 'continuable' || entry.mode === 'external' ? entry.name ?? entry.id : entry.id
}

/** Whether the child Session's last turn closed and completed normally. */
function lastTurnCompleted(summary: SessionSummary | undefined): boolean {
  return summary?.projectionValues?.subagentTiming?.lastTurnCompleted === true
}

/**
 * Resolve the display labels and mode phrase shared by the tree rows, the flat activity rows, and their controls.
 * @param entry - catalog entry.
 * @param summary - the child's Session list row, when the Client has one.
 * @param t - subagent dictionary translator.
 * @returns the row's primary label, the agent name shown beside a description, and the mode phrase.
 */
export function describeCatalogEntry(
  entry: SessionProjectionMap['subagentCatalog'][number],
  summary: SessionSummary | undefined,
  t: TranslateNS<typeof NS>,
): {
  readonly primaryLabel: string
  readonly secondaryLabel: string | undefined
  readonly modeLabel: string
} {
  const description = entry.label || summary?.title
  const name = entryName(entry)
  let modeLabel: string
  if (entry.mode === 'external') modeLabel = t('mode.external')
  else if (entry.mode === 'unknown') modeLabel = t('mode.unknown')
  else if (entry.mode === 'one-shot') modeLabel = t('mode.oneShot')
  else modeLabel = t('mode.continuable')
  return {
    primaryLabel: description || name,
    secondaryLabel: description ? name : undefined,
    modeLabel,
  }
}

/** Resolve the localized activity label for a subagent row. */
function entryActivityLabel(
  external: boolean,
  running: boolean,
  completed: boolean,
  t: TranslateNS<typeof NS>,
): string | undefined {
  if (external) return undefined
  if (running) return t('activity.running')
  if (completed) return t('activity.completed')
  return t('activity.inactive')
}

/**
 * Whether one catalog entry's Session runs now, by its live status or, without
 * one, its Session-list row.
 * @param summaries - Session list rows by id.
 * @param statuses - live Session statuses.
 * @param id - Session the catalog entry names.
 * @returns whether that Session runs.
 */
function isRunning(summaries: SessionListState['byId'], statuses: SessionStatusSnapshot, id: SessionId): boolean {
  return (statuses.get(id)?.running ?? summaries[id]?.running) === true
}

/**
 * List every reachable subagent descendant of one Session as flat Session
 * activities, by the rules the catalog marks them with: one that runs is
 * `running`, one whose last turn completed is `done`, and any other is
 * `inactive`. Walks already-held descendant catalogs in pre-order (stopping at
 * `external` leaves, `migration-required` branches, and cycles), keeps each
 * descendant's immediate `parentSessionId` for navigation, and marks lineage
 * via `From:` in hover details.
 * @param projections - projection snapshots by Session.
 * @param summaries - Session list rows by id.
 * @param statuses - live Session statuses.
 * @param sessionId - Session whose subagent descendants are listed; external tasks are included as static `inactive` items.
 * @param options - click handler resolver and translator for hover details.
 * @returns one flat activity per reachable descendant subagent, in pre-order catalog traversal.
 */
export function subagentActivities(
  projections: SessionListState['projectionsBySession'],
  summaries: SessionListState['byId'],
  statuses: SessionStatusSnapshot,
  sessionId: SessionId,
  options: {
    readonly openHandler: (address: SubagentAddress) => () => void
    readonly t: TranslateNS<typeof NS>
  },
): SessionPanelActivityItem[] {
  const { openHandler, t } = options
  const items: SessionPanelActivityItem[] = []
  const visited = new Set<SessionId>([sessionId])

  const visit = (parentSessionId: SessionId, ancestors: readonly string[]): void => {
    const entries = projections[parentSessionId]?.values.subagentCatalog ?? []
    for (const entry of entries) {
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      const external = entry.mode === 'external'
      const summary = summaries[entry.id]
      const running = !external && isRunning(summaries, statuses, entry.id)
      const timing = external ? undefined : summary?.projectionValues?.subagentTiming
      let status: SessionPanelActivityItem['status'] = 'inactive'
      let time: number
      if (running) {
        status = 'running'
        time = timing?.active?.since ?? entry.createdAt
      } else if (!external && summary !== undefined && lastTurnCompleted(summary)) {
        status = 'done'
        time = timing?.lastTurnEndedAt ?? summary.updatedAt
      } else {
        time = timing?.lastTurnEndedAt ?? Math.max(summary?.updatedAt ?? 0, entry.createdAt)
      }
      const { primaryLabel, secondaryLabel, modeLabel } = describeCatalogEntry(entry, summary, t)
      const activityLabel = entryActivityLabel(external, running, status === 'done', t)
      let stoppedDurationMs: number | undefined
      if (!running && timing !== undefined) {
        stoppedDurationMs = timing.active === undefined
          ? timing.settledMs
          : timing.settledMs + Math.max(0, timing.active.through - timing.active.since)
      }
      const totalTokens = external ? undefined : tokenTotal(summary?.projectionValues?.tokenUsage)
      const hasUsage = totalTokens !== undefined || stoppedDurationMs !== undefined
      const description: string[] = []
      if (secondaryLabel !== undefined) description.push(t('hover.name', { name: secondaryLabel }))
      if (ancestors.length > 0) description.push(t('hover.from', { path: ancestors.join(' / ') }))
      items.push({
        id: entry.id,
        status,
        text: primaryLabel,
        time,
        action: external
          ? undefined
          : { kind: 'goto', onClick: openHandler({ parentSessionId, childSessionId: entry.id, mode: entry.mode }) },
        details: {
          title: primaryLabel,
          statusText: [activityLabel, modeLabel].filter(value => value !== undefined).join(' · '),
          description: description.length > 0 ? description : undefined,
          usage: hasUsage ? { tokens: totalTokens, durationMs: stoppedDurationMs } : undefined,
        },
      })
      const requiresMigration = summary?.formatStatus === 'migration-required'
        || projections[entry.id]?.state === 'migration-required'
      if (!external && !requiresMigration) {
        const ancestorLabel = entry.mode === 'continuable' && entry.name !== undefined ? entry.name : primaryLabel
        visit(entry.id, [...ancestors, ancestorLabel])
      }
    }
  }

  visit(sessionId, [])
  return items
}
