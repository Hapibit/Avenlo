/** Resource ownership for the user-only memory/persona view. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import { RemoteError, remoteErrorOf, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type { MemoryPageView } from './types.ts'
import type { MemoryOverview, MemoryOwnerFilter, MemoryOwnerQuery } from '@deepseek-ai/dsh-avenlo-memory/types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'avenlo-memory/invalid-address': Record<string, never>
    'avenlo-memory/read-failed': Record<string, never>
    'avenlo-companion/invalid-address': Record<string, never>
    'avenlo-companion/read-failed': Record<string, never>
  }
}

const scopeFilters = ['all', 'global', 'workspace', 'session'] as const
const sources = ['all', 'conversation', 'manual'] as const
const categories = ['all', 'user_fact', 'ai_background', 'shared_experience'] as const
const domains = ['all', 'daily', 'project', 'study'] as const
const statuses = ['all', 'active', 'superseded', 'deleted', 'invalidated', 'expired', 'needs_reverify', 'stale_suspect'] as const

function splitAddress(address: string): { pathname: string; params: URLSearchParams } {
  const separator = address.indexOf('?')
  return separator < 0
    ? { pathname: address, params: new URLSearchParams() }
    : { pathname: address.slice(0, separator), params: new URLSearchParams(address.slice(separator + 1)) }
}

function parseQuery(params: URLSearchParams): MemoryOwnerQuery | undefined {
  const text = params.get('text') ?? ''
  const source = sources.find(value => value === (params.get('source') ?? 'all'))
  const category = categories.find(value => value === (params.get('category') ?? 'all'))
  const domain = domains.find(value => value === (params.get('domain') ?? 'all'))
  const historyStatus = statuses.find(value => value === (params.get('historyStatus') ?? 'all'))
  const scene = params.get('scene') ?? undefined
  if (
    text.length > 256
    || source === undefined
    || category === undefined
    || domain === undefined
    || historyStatus === undefined
    || (scene !== undefined && scene.length > 128)
  ) return undefined
  return {
    text, source, category,
    ...(domain === 'all' ? {} : { domain }),
    ...(scene && scene !== 'all' ? { scene } : {}),
    historyStatus,
  }
}

function parsePages(captures: readonly string[]): { pages: [number, number, number, number]; revision: number } | undefined {
  const [pending, approved, history, evolution, revision] = captures.map(Number)
  if (pending === undefined || approved === undefined || history === undefined || evolution === undefined || revision === undefined) {
    return undefined
  }
  if (![pending, approved, history, evolution, revision].every(page => Number.isSafeInteger(page) && page >= 0)) return undefined
  return { pages: [pending, approved, history, evolution], revision }
}

const LIFESTYLE_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const

function isActive(signal: AbortSignal): boolean { return !signal.aborted }

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(!signal.aborted)
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError')
    || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ABORT_ERR')
}

/** A memory-free overview for a partial read; only companion data is authoritative. */
function emptyMemoryOverview(): MemoryOverview {
  return {
    pending: [], approved: [], history: [], evolutions: [], recent: [], cautious: false,
    pendingTotal: 0, approvedTotal: 0, historyTotal: 0, evolutionTotal: 0,
    pendingPage: 0, approvedPage: 0, historyPage: 0, evolutionPage: 0,
    pendingPages: 0, approvedPages: 0, historyPages: 0, evolutionPages: 0,
  }
}

function failureText(error: unknown): string {
  return remoteErrorOf(error)?.message ?? (error instanceof Error ? error.message : String(error))
}

/**
 * Address the existing global owner without selecting or inventing a Session.
 * @param filter - Scope category to include in the result.
 * @param pending - Zero-based draft page.
 * @param approved - Zero-based page of current facts.
 * @param history - Zero-based change history page.
 * @param evolution - Zero-based evolution history page.
 * @param revision - Explicit refresh generation.
 * @param query - Optional search text, source, category and status filters.
 * @returns The read-only global companion resource address.
 */
export function ownerMemoryAddress(filter: MemoryOwnerFilter, pending: number, approved: number, history: number, evolution: number, revision: number, query: MemoryOwnerQuery = { text: '', source: 'all' }): string {
  const address = `dsh-resource://avenloowner/${filter}/${pending}/${approved}/${history}/${evolution}/${revision}`
  const category = query.category ?? 'all', domain = query.domain ?? 'all'
  const historyStatus = query.historyStatus ?? 'all', scene = query.scene ?? 'all'
  if (!query.text && query.source === 'all' && category === 'all' && domain === 'all' && historyStatus === 'all' && scene === 'all') {
    return address
  }
  const params = new URLSearchParams({ text: query.text, source: query.source, category, historyStatus })
  if (domain !== 'all') params.set('domain', domain)
  if (scene !== 'all' && scene.length > 0) params.set('scene', scene)
  return `${address}?${params}`
}

/**
 * Project one global read through the standard resource carrier.
 * @param remote - The existing companion owner's user-only read method.
 * @returns A finite resource provider; it does not call a model or mutate state.
 */
export function ownerMemoryResourceProvider(remote: { avenloMemory: Pick<Context['remote']['avenloMemory'], 'ownerOverview'> & Partial<Pick<Context['remote']['avenloMemory'], 'ownerSearch'>>; avenloCompanion?: Pick<Context['remote']['avenloCompanion'], 'globalCurrent'> | undefined }): ResourceProvider<'avenloowner'> {
  let cachedCompanion: Awaited<ReturnType<NonNullable<typeof remote.avenloCompanion>['globalCurrent']>> extends infer R
    ? (R extends { ok: true; value: infer V } ? V | undefined : undefined)
    : undefined
  let cachedCompanionRevision: number | undefined
  return { protocol: 'avenloowner', async *open(address, { signal }): AsyncIterable<RemoteResult<MemoryPageView>> {
    if (signal.aborted) return
    const { pathname, params } = splitAddress(address)
    const query = parseQuery(params)
    const match = /^dsh-resource:\/\/avenloowner\/(all|global|workspace|session)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/u.exec(pathname)
    const filter = scopeFilters.find(value => value === match?.[1])
    const parsed = parsePages(match?.slice(2) ?? [])
    if (filter === undefined || parsed === undefined || query === undefined) {
      yield { ok: false, error: new RemoteError('avenlo-companion/invalid-address', 'Invalid companion resource address.', {}) }
      return
    }
    const { pages, revision } = parsed
    try {
      const searching = query.text.length > 0 || query.source !== 'all' || query.category !== 'all'
        || (query.domain !== undefined && query.domain !== 'all') || query.historyStatus !== 'all'
        || (query.scene !== undefined && query.scene !== 'all')
      const search = remote.avenloMemory.ownerSearch
      if (searching && search === undefined) throw new Error('Memory search is unavailable. Reload the current client.')
      const memoryRead = searching && search !== undefined
        ? search.call(remote.avenloMemory, filter, ...pages, query, signal)
        : remote.avenloMemory.ownerOverview(filter, ...pages, signal)
      const needCompanionRead = !searching || cachedCompanion === undefined || cachedCompanionRevision !== revision
      const companionRead = needCompanionRead && remote.avenloCompanion !== undefined
        ? remote.avenloCompanion.globalCurrent(signal)
        : Promise.resolve(undefined)
      const [memoryResult, companionResult] = await Promise.allSettled([memoryRead, companionRead])
      if (!isActive(signal)) return
      const freshCompanion = companionResult.status === 'fulfilled' && companionResult.value?.ok ? companionResult.value.value : undefined
      if (freshCompanion !== undefined) {
        cachedCompanion = freshCompanion
        cachedCompanionRevision = revision
      }
      const companion = freshCompanion ?? (searching ? cachedCompanion : undefined)
      if (memoryResult.status === 'rejected') {
        if (companion === undefined) yield { ok: false, error: remoteErrorOf(memoryResult.reason) ?? new RemoteError('avenlo-memory/read-failed', 'Memory view could not be read.', {}) }
        else yield { ok: true, value: { ...emptyMemoryOverview(), ...companion, memoryError: failureText(memoryResult.reason) } }
        return
      }
      const memory = memoryResult.value
      if (!memory.ok) {
        if (companion === undefined) yield memory
        else yield { ok: true, value: { ...emptyMemoryOverview(), ...companion, memoryError: memory.error.message } }
        return
      }
      yield { ok: true, value: { ...memory.value, ...companion } }
    } catch (error) {
      if (isActive(signal)) yield { ok: false, error: remoteErrorOf(error) ?? new RemoteError('avenlo-companion/read-failed', 'Companion state could not be read.', {}) }
    }
  } }
}

/**
 * Build an address whose identity carries the local page, optional filters, and explicit refresh.
 * @param sessionId - Human's selected Session, used to isolate browser entries.
 * @param pendingPage - Pending page from zero.
 * @param approvedPage - Approved page from zero.
 * @param historyPage - Independent history page from zero.
 * @param evolutionPage - Independent evolution page from zero.
 * @param revision - Explicit read/retry generation owned by the entry.
 * @param filter - Optional scope filter kind.
 * @param query - Optional search text and category/status filter.
 * @returns a resource URL; it does not create a Session or call a model.
 */
export function memoryAddress(
  sessionId: SessionId,
  pendingPage: number,
  approvedPage: number,
  historyPage: number,
  evolutionPage: number,
  revision: number,
  filter: MemoryOwnerFilter = 'all',
  query: MemoryOwnerQuery = { text: '', source: 'all' },
): string {
  const base = `dsh-resource://avenlomemory/${encodeURIComponent(sessionId)}/${pendingPage}/${approvedPage}/${historyPage}/${evolutionPage}/${revision}`
  const category = query.category ?? 'all'
  const domain = query.domain ?? 'all'
  const historyStatus = query.historyStatus ?? 'all', scene = query.scene ?? 'all'
  if (filter === 'all' && !query.text && query.source === 'all' && category === 'all'
    && domain === 'all' && historyStatus === 'all' && scene === 'all') return base
  const params = new URLSearchParams({ filter, text: query.text, source: query.source, category, historyStatus })
  if (domain !== 'all') params.set('domain', domain)
  if (scene !== 'all' && scene.length > 0) params.set('scene', scene)
  return `${base}?${params}`
}

/** 为已有搭子存储构造生活页资源地址。
 * @param day - 生活记录的 YYYY-MM-DD 锚点。
 * @param month - 身体日历显示的 YYYY-MM。
 * @param revision - 手动刷新或重试代次。
 * @returns 包含当前日、月及刷新代次的资源地址。
 */
export function lifestyleAddress(day: string, month: string, revision: number): string { return `dsh-resource://avenlolifestyle/${day}/${month}/${revision}` }

/** 将搭子的生活状态流接到官方资源生命周期。
 * @param remote - 唯一搭子 Host 暴露的生活状态订阅。
 * @returns 视图关闭时撤回监听的生活资源提供者。
 */
export function lifestyleResourceProvider(remote: Pick<Context['remote']['avenloCompanion'], 'watchLifestyle'>): ResourceProvider<'avenlolifestyle'> {
  return { protocol: 'avenlolifestyle', async *open(address, { signal }) {
    if (signal.aborted) return
    const match = /^dsh-resource:\/\/avenlolifestyle\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2})\/\d+$/u.exec(address)
    const [, day, month] = match ?? []
    if (day === undefined || month === undefined) { yield { ok: false, error: new RemoteError('avenlo-companion/invalid-address', 'Invalid lifestyle address.', {}) }; return }
    let hasReceivedFrame = false
    let consecutiveFailures = 0
    while (isActive(signal)) {
      try {
        for await (const frame of remote.watchLifestyle(day, month, signal)) {
          if (!isActive(signal)) return
          hasReceivedFrame = true
          consecutiveFailures = 0
          yield { ok: true, value: frame }
        }
        return
      } catch (error) {
        if (!isActive(signal)) return
        const remoteError = remoteErrorOf(error) ?? new RemoteError('avenlo-companion/read-failed', 'Lifestyle could not be read.', {})
        if (!hasReceivedFrame || consecutiveFailures >= LIFESTYLE_RECONNECT_DELAYS_MS.length) {
          yield { ok: false, error: remoteError }
          return
        }
        const delayMs = LIFESTYLE_RECONNECT_DELAYS_MS[consecutiveFailures] ?? 15_000
        consecutiveFailures += 1
        if (!await waitWithAbort(delayMs, signal)) return
      }
    }
  } }
}

/**
 * Read original Host owners through the existing Remote transport.
 * @param remote - Only the read methods needed by this provider.
 * @returns the finite resource stream, with carrier errors published as failures.
 */
export function memoryResourceProvider(remote: {
  avenloMemory: Pick<Context['remote']['avenloMemory'], 'overview'> & Partial<Pick<Context['remote']['avenloMemory'], 'sessionSearch'>>
  avenloCompanion?: Pick<Context['remote']['avenloCompanion'], 'current'> | undefined
}): ResourceProvider<'avenlomemory'> {
  type SessionCompanionValue = Awaited<ReturnType<NonNullable<typeof remote.avenloCompanion>['current']>> extends infer R
    ? (R extends { ok: true; value: infer V } ? V : never)
    : never
  const cachedBySession = new Map<SessionId, { readonly value: SessionCompanionValue; readonly revision: number }>()
  return { protocol: 'avenlomemory',
    async *open(address, { signal }): AsyncIterable<RemoteResult<MemoryPageView>> {
      if (signal.aborted) return
      const { pathname, params } = splitAddress(address)
      const filter = scopeFilters.find(value => value === (params.get('filter') ?? 'all'))
      const query = parseQuery(params)
      const match = /^dsh-resource:\/\/avenlomemory\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(pathname)
      const encodedSession = match?.[1]
      const parsed = parsePages(match?.slice(2) ?? [])
      if (encodedSession === undefined || parsed === undefined || filter === undefined || query === undefined) {
        yield { ok: false, error: new RemoteError('avenlo-memory/invalid-address', 'Invalid memory resource address.', {}) }
        return
      }
      const { pages, revision } = parsed
      try {
        const sessionId = decodeURIComponent(encodedSession) as SessionId
        const searching = filter !== 'all' || query.text.length > 0 || query.source !== 'all'
          || query.category !== 'all' || (query.domain !== undefined && query.domain !== 'all')
          || query.historyStatus !== 'all' || (query.scene !== undefined && query.scene !== 'all')
        const cached = cachedBySession.get(sessionId)
        const needCompanionRead = !searching || cached === undefined || cached.revision !== revision
        const companionRead = needCompanionRead && remote.avenloCompanion !== undefined
          ? remote.avenloCompanion.current(sessionId, signal).catch((error: unknown) => {
            if (!signal.aborted && !isAbortError(error)) {
              console.warn('[ui-avenlo-memory] companion current read failed:', error)
            }
            return undefined
          })
          : Promise.resolve(undefined)
        const [memory, companionReply] = await Promise.all([
          searching && remote.avenloMemory.sessionSearch !== undefined
            ? remote.avenloMemory.sessionSearch(sessionId, filter, ...pages, query, signal)
            : remote.avenloMemory.overview(sessionId, ...pages, signal),
          companionRead,
        ])
        if (!isActive(signal)) return
        if (!memory.ok) { yield memory; return }
        const freshCompanion = companionReply?.ok ? companionReply.value : undefined
        if (freshCompanion !== undefined) cachedBySession.set(sessionId, { value: freshCompanion, revision })
        const companion = freshCompanion ?? (searching ? cached?.value : undefined)
        yield { ok: true, value: { ...memory.value, ...companion } }
      } catch (error) {
        if (isActive(signal)) yield { ok: false, error: remoteErrorOf(error) ?? new RemoteError('avenlo-memory/read-failed', 'Memory view could not be read.', {}) }
      }
    },
  }
}
