/** Memory 4.0 shared Remote bindings and workspace graph projection helper. */
import type { Context } from '@deepseek-ai/cordis'
import { callOptionalMethod, getOptionalMethod, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {
  MemoryId,
  MemoryOverview,
  MemoryOwnerCommand,
  MemoryRecord,
  ResolveConflictResult,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EntryActionResult, MemoryCorrectionEvolutionIntent, MemoryEntryInjected, ProspectiveTriggerItem } from './types.ts'

const GRAPH_SNAPSHOT_LIMIT = 200
const OVERVIEW_PAGE_SIZE = 20

/** Pull up to `maxRecords` active records across paginated overview RPCs for complete graph/export projection. */
export function createGraphRecordsLoader(
  memoryRemote: Pick<Context['remote']['avenloMemory'], 'ownerOverview' | 'overview'>,
  sessionId?: SessionId,
): (signal: AbortSignal, maxRecords?: number) => Promise<readonly MemoryRecord[]> {
  return async (signal: AbortSignal, maxRecords = GRAPH_SNAPSHOT_LIMIT) => {
    const cap = Math.max(OVERVIEW_PAGE_SIZE, Math.min(2_000, Math.floor(maxRecords)))
    const fetchPage = async (approvedPage: number): Promise<MemoryOverview> => unwrapDynamicReply(
      sessionId === undefined
        ? await memoryRemote.ownerOverview('all', 0, approvedPage, 0, 0, signal)
        : await memoryRemote.overview(sessionId, 0, approvedPage, 0, 0, signal),
    )
    const first = await fetchPage(0)
    const collected: MemoryRecord[] = []
    const seenIds = new Set<MemoryId>()
    const appendApproved = (records: readonly MemoryRecord[]): void => {
      for (const item of records) {
        if (collected.length >= cap) return
        if (seenIds.has(item.id)) continue
        seenIds.add(item.id)
        collected.push(item)
      }
    }
    appendApproved(first.approved)
    const maxPages = Math.min(first.approvedPages, Math.ceil(cap / OVERVIEW_PAGE_SIZE))
    for (let page = 1; page < maxPages && collected.length < cap && collected.length < first.approvedTotal; page += 1) {
      if (signal.aborted) break
      const next = await fetchPage(page)
      appendApproved(next.approved)
      if (next.approved.length === 0) break
    }
    return collected
  }
}

/**
 * Bind session-scoped intent-aware memory correction with graceful fallback to legacy `correct`
 * when the underlying Remote surface omits `correctWithIntent`.
 */
export function bindSessionCorrectWithIntent(
  memoryRemote: Context['remote']['avenloMemory'],
  sessionId: SessionId,
): NonNullable<MemoryEntryInjected['correctWithIntent']> {
  return async (id, text, expiresAt, evolutionIntent: MemoryCorrectionEvolutionIntent, signal) => {
    if (getOptionalMethod(memoryRemote, 'correctWithIntent') !== undefined) {
      return await callOptionalMethod<EntryActionResult>(
        memoryRemote,
        'correctWithIntent',
        sessionId,
        id,
        text,
        expiresAt,
        evolutionIntent,
        signal,
      ) ?? {}
    }
    return unwrapDynamicReply(await memoryRemote.correct(sessionId, id, text, expiresAt, signal))
  }
}

type OwnerCorrectCommandWithIntent = Extract<MemoryOwnerCommand, { kind: 'correct' }> & {
  readonly evolutionIntent?: MemoryCorrectionEvolutionIntent | undefined
}

/**
 * Construct an owner `correct` command carrying an explicit optional `evolutionIntent` (`change` vs `correct`).
 * @param id - Target memory record id.
 * @param text - Updated memory text.
 * @param expiresAt - Optional normalized expiry ISO timestamp.
 * @param evolutionIntent - Optional semantic update mode (`change` keeps history, `correct` fixes a mistake).
 * @returns Owner command ready for `prepareOwner`.
 */
export function buildOwnerCorrectCommand(
  id: MemoryId,
  text: string,
  expiresAt: string | undefined,
  evolutionIntent?: MemoryCorrectionEvolutionIntent,
): MemoryOwnerCommand {
  const command: OwnerCorrectCommandWithIntent = {
    kind: 'correct',
    id,
    text,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(evolutionIntent === undefined ? {} : { evolutionIntent }),
  }
  return command
}

/**
 * Bind owner-scoped intent-aware memory correction via `prepareOwner` + `commitOwner`,
 * forwarding `evolutionIntent` so full-page owner edits preserve `change` vs `correct` semantics.
 * @param memoryRemote - Memory Remote client exposing `prepareOwner`, `commitOwner`, and `cancelOwner`.
 * @returns Intent-aware correction handler compatible with {@link MemoryEntryInjected.correctWithIntent}.
 */
export function bindOwnerCorrectWithIntent(
  memoryRemote: Pick<Context['remote']['avenloMemory'], 'prepareOwner' | 'commitOwner' | 'cancelOwner'>,
): NonNullable<MemoryEntryInjected['correctWithIntent']> {
  return async (id, text, expiresAt, evolutionIntent: MemoryCorrectionEvolutionIntent, signal) => {
    const plan = unwrapDynamicReply(
      await memoryRemote.prepareOwner(buildOwnerCorrectCommand(id, text, expiresAt, evolutionIntent), signal),
    )
    if (signal.aborted) {
      void memoryRemote.cancelOwner(plan.id, new AbortController().signal).catch((error: unknown) => {
        console.warn('[avenlo-memory] Failed to cancel aborted owner correction plan', error instanceof Error ? error.name : 'unknown')
      })
      signal.throwIfAborted()
    }
    const result = unwrapDynamicReply(await memoryRemote.commitOwner(plan.id, signal))
    return result.write === undefined ? {} : { state: result.write.state }
  }
}

/**
 * Bind Memory 4.0 prospective-snooze, causal-ripple dismiss, graph snapshot loader,
 * 4-level conflict resolution, and intent-aware correction remotes.
 * @param memoryRemote - Memory Remote service proxy.
 * @param sessionId - Optional active session id; omitted in owner full-page views.
 * @returns Memory 4.0 action callbacks for the entry UI.
 */
export function bindMemoryV4EntryActions(
  memoryRemote: Context['remote']['avenloMemory'],
  sessionId?: SessionId,
): Pick<
  MemoryEntryInjected,
  | 'listProspectiveTriggers'
  | 'addProspectiveTrigger'
  | 'resolveProspectiveTrigger'
  | 'snoozeProspectiveTrigger'
  | 'removeProspectiveTrigger'
  | 'dismissRippleAlert'
  | 'resolveConflictPair'
  | 'loadGraphRecords'
  | 'correctWithIntent'
> {
  return {
    listProspectiveTriggers: async (signal, workspaceId) =>
      (await callOptionalMethod<readonly ProspectiveTriggerItem[]>(memoryRemote, 'listProspectiveTriggers', workspaceId, signal)) ?? [],
    addProspectiveTrigger: async (input, signal, workspaceId) => {
      const created = await callOptionalMethod<ProspectiveTriggerItem>(memoryRemote, 'addProspectiveTrigger', input, workspaceId, signal)
      if (created === undefined) throw new Error('Prospective triggers unavailable')
      return created
    },
    resolveProspectiveTrigger: (id, signal, workspaceId) =>
      callOptionalMethod<ProspectiveTriggerItem | undefined>(memoryRemote, 'resolveProspectiveTrigger', id, workspaceId, signal),
    snoozeProspectiveTrigger: (id, snoozeUntil, signal, workspaceId) =>
      callOptionalMethod<ProspectiveTriggerItem | undefined>(memoryRemote, 'snoozeProspectiveTrigger', id, snoozeUntil, workspaceId, signal),
    removeProspectiveTrigger: async (id, signal, workspaceId) =>
      (await callOptionalMethod<boolean>(memoryRemote, 'removeProspectiveTrigger', id, workspaceId, signal)) ?? false,
    dismissRippleAlert: async (alertId, signal, targetRecordId) =>
      (await callOptionalMethod<boolean>(memoryRemote, 'dismissRippleAlert', alertId, targetRecordId, signal)) ?? false,
    resolveConflictPair: async (olderId, newerId, action, signal) => {
      const res = await callOptionalMethod<ResolveConflictResult>(memoryRemote, 'resolveConflictPair', olderId, newerId, action, signal)
      if (res === undefined) throw new Error('Conflict resolution unavailable')
      return res
    },
    loadGraphRecords: createGraphRecordsLoader(memoryRemote, sessionId),
    correctWithIntent: sessionId === undefined
      ? bindOwnerCorrectWithIntent(memoryRemote)
      : bindSessionCorrectWithIntent(memoryRemote, sessionId),
  }
}

/** Dispatch the window events projecting active records into the interactive Memory Graph view. */
export function projectMemoryGraphView(records: readonly MemoryRecord[], title: string): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent('avenlo:project-memory-graph', { detail: { records, title } }))
  window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
}

/** Project full active records (up to 200) when library size exceeds current page and full loader is available. */
export function launchMemoryGraphProjection(params: {
  readonly approvedTotal: number
  readonly fallbackRecords: readonly MemoryRecord[]
  readonly title: string
  readonly loadGraphRecords?: ((signal: AbortSignal) => Promise<readonly MemoryRecord[]>) | undefined
  readonly controllerRef: { current: AbortController | null }
  readonly isMounted: () => boolean
}): void {
  const { approvedTotal, fallbackRecords, title, loadGraphRecords, controllerRef, isMounted } = params
  if (loadGraphRecords === undefined || approvedTotal <= fallbackRecords.length) {
    projectMemoryGraphView(fallbackRecords, title)
    return
  }
  controllerRef.current?.abort()
  const controller = new AbortController()
  controllerRef.current = controller
  void loadGraphRecords(controller.signal).then(
    (fullRecords) => {
      if (controllerRef.current === controller) controllerRef.current = null
      if (controller.signal.aborted || !isMounted()) return
      projectMemoryGraphView(fullRecords.length > 0 ? fullRecords : fallbackRecords, title)
    },
    () => {
      if (controllerRef.current === controller) controllerRef.current = null
      if (controller.signal.aborted || !isMounted()) return
      projectMemoryGraphView(fallbackRecords, title)
    },
  )
}
