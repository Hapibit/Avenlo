/** Shared runtime helpers, live-expression store, and session draft prefill utilities for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import { callOptionalMethod, getOptionalMethod, isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type { MemoryId, SessionMemoryLens } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionVibePreset } from './CompanionCapsule.tsx'
import type { CompanionRootSessionOption } from './types.ts'

export const VIBE_PROACTIVITY_FALLBACK: Readonly<Record<CompanionVibePreset, number>> = {
  'focus-silent': 0,
  'quiet-companion': 25,
  'normal-buddy': 55,
  'chatty-clingy': 85,
}

export type DebugLogger = { debug(message: string, ...args: unknown[]): void }

export interface LiveExpressionSnapshot {
  readonly silent: boolean
  readonly moodLabel: string
  readonly pendingCount?: number | undefined
  readonly sessionLens?: SessionMemoryLens | undefined
  readonly mutedIds?: readonly MemoryId[] | undefined
}

export interface LiveExpressionPatch {
  readonly silent?: boolean | undefined
  readonly moodLabel?: string | undefined
  readonly pendingCount?: number | undefined
  readonly sessionLens?: SessionMemoryLens | undefined
  readonly mutedIds?: readonly MemoryId[] | undefined
}

export interface LiveExpressionTracker {
  getSnapshot(sessionId?: string): LiveExpressionSnapshot
  update(patch: LiveExpressionPatch, sessionId?: string): void
  subscribe(listener: () => void): () => void
}

export function isVibePreset(value: unknown): value is CompanionVibePreset {
  return value === 'focus-silent' || value === 'quiet-companion' || value === 'normal-buddy' || value === 'chatty-clingy'
}

export function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Extract validated non-empty {@link MemoryId} strings from an optional remote policy reply.
 * @param raw - Unknown payload returned by `getSessionPolicy` / `muteRecordForSession` / `unmuteRecordForSession`.
 * @returns Deduplicated immutable list of memory ids, or `undefined` when absent.
 */
export function extractSessionMutedIds(raw: unknown): readonly MemoryId[] | undefined {
  if (!isPlainRecord(raw) || !Array.isArray(raw.mutedIds)) return undefined
  const seen = new Set<MemoryId>()
  const next: MemoryId[] = []
  for (const entry of raw.mutedIds) {
    const trimmed = nonEmptyString(entry)
    if (trimmed === undefined) continue
    const id = trimmed as MemoryId
    if (seen.has(id)) continue
    seen.add(id)
    next.push(id)
  }
  return next
}

function sameMemoryIdList(a: readonly MemoryId[] | undefined, b: readonly MemoryId[]): boolean {
  if (a === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
}

export function logOptionalError(logger: DebugLogger | undefined, context: string, error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || isAbortError(error)) return
  logger?.debug('%s: %s', context, error instanceof Error ? error.message : String(error))
}

export function callBestEffort(
  logger: DebugLogger | undefined,
  label: string,
  target: unknown,
  name: string,
  signal: AbortSignal | undefined,
  ...args: readonly unknown[]
): void {
  void callOptionalMethod(target, name, ...args).catch((error: unknown) => {
    logOptionalError(logger, label, error, signal)
  })
}

export function optionalCompanion(ctx: Context): Context['remote']['avenloCompanion'] | undefined {
  const installed: unknown = ctx.get('remote:avenloCompanion')
  return installed === null || installed === undefined ? undefined : installed as Context['remote']['avenloCompanion']
}

export function optionalService(ctx: Context, name: string): object | undefined {
  try {
    const target: unknown = (ctx.get as (key: string) => unknown)(name)
    return typeof target === 'object' && target !== null && !Array.isArray(target) ? target : undefined
  } catch (error: unknown) {
    logOptionalError(ctx.logger, `optionalService(${name})`, error)
    return undefined
  }
}

export function localCalendarDay(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function createLiveExpressionTracker(): LiveExpressionTracker {
  let silent = false
  let moodLabel = ''
  let defaultPendingCount: number | undefined
  let defaultSnapshot: LiveExpressionSnapshot = {
    silent: false,
    moodLabel: '',
  }
  const pendingBySession = new Map<string, number>()
  const lensBySession = new Map<string, SessionMemoryLens>()
  const mutedBySession = new Map<string, readonly MemoryId[]>()
  const snapshotsBySession = new Map<string, LiveExpressionSnapshot>()
  const listeners = new Set<() => void>()

  const buildSnapshot = (sessionId?: string): LiveExpressionSnapshot => {
    const pendingCount = sessionId === undefined ? defaultPendingCount : pendingBySession.get(sessionId)
    const sessionLens = sessionId === undefined ? undefined : lensBySession.get(sessionId)
    const mutedIds = sessionId === undefined ? undefined : mutedBySession.get(sessionId)
    return {
      silent,
      moodLabel,
      ...(pendingCount === undefined ? {} : { pendingCount }),
      ...(sessionLens === undefined ? {} : { sessionLens }),
      ...(mutedIds === undefined ? {} : { mutedIds }),
    }
  }

  return {
    getSnapshot(sessionId) {
      if (sessionId === undefined) return defaultSnapshot
      const cached = snapshotsBySession.get(sessionId)
      if (cached !== undefined) return cached
      const next = buildSnapshot(sessionId)
      snapshotsBySession.set(sessionId, next)
      if (snapshotsBySession.size > 64) {
        const oldest = snapshotsBySession.keys().next()
        if (!oldest.done) snapshotsBySession.delete(oldest.value)
      }
      return next
    },
    update(patch, sessionId) {
      let changed = false
      if (patch.silent !== undefined && patch.silent !== silent) {
        silent = patch.silent
        changed = true
      }
      if (patch.moodLabel !== undefined && patch.moodLabel !== moodLabel) {
        moodLabel = patch.moodLabel
        changed = true
      }
      if (changed) {
        defaultSnapshot = buildSnapshot()
        snapshotsBySession.clear()
      }
      if (patch.pendingCount !== undefined) {
        if (sessionId === undefined) {
          if (patch.pendingCount !== defaultPendingCount) {
            defaultPendingCount = patch.pendingCount
            defaultSnapshot = buildSnapshot()
            changed = true
          }
        } else if (pendingBySession.get(sessionId) !== patch.pendingCount) {
          pendingBySession.set(sessionId, patch.pendingCount)
          if (pendingBySession.size > 64) {
            const oldest = pendingBySession.keys().next()
            if (!oldest.done) pendingBySession.delete(oldest.value)
          }
          snapshotsBySession.delete(sessionId)
          changed = true
        }
      }
      if (patch.sessionLens !== undefined && sessionId !== undefined) {
        if (lensBySession.get(sessionId) !== patch.sessionLens) {
          lensBySession.set(sessionId, patch.sessionLens)
          if (lensBySession.size > 64) {
            const oldest = lensBySession.keys().next()
            if (!oldest.done) lensBySession.delete(oldest.value)
          }
          snapshotsBySession.delete(sessionId)
          changed = true
        }
      }
      if (patch.mutedIds !== undefined && sessionId !== undefined) {
        const nextMuted = [...patch.mutedIds]
        if (!sameMemoryIdList(mutedBySession.get(sessionId), nextMuted)) {
          mutedBySession.set(sessionId, nextMuted)
          if (mutedBySession.size > 64) {
            const oldest = mutedBySession.keys().next()
            if (!oldest.done) mutedBySession.delete(oldest.value)
          }
          snapshotsBySession.delete(sessionId)
          changed = true
        }
      }
      if (!changed) return
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function readAvailableRootSessions(ctx: Context): readonly CompanionRootSessionOption[] {
  const sessions: unknown = Reflect.get(ctx, 'sessions')
  if (sessions === null || typeof sessions !== 'object') return []
  const list: unknown = Reflect.get(sessions, 'list')
  const listGetSnapshot: unknown = list !== null && typeof list === 'object' ? Reflect.get(list, 'getSnapshot') : undefined
  const directGetSnapshot: unknown = Reflect.get(sessions, 'getSnapshot')
  const target = typeof listGetSnapshot === 'function' ? list : sessions
  const getSnapshot = typeof listGetSnapshot === 'function' ? listGetSnapshot : directGetSnapshot
  if (typeof getSnapshot !== 'function') return []
  try {
    const snapshot: unknown = Reflect.apply(getSnapshot, target, [])
    if (snapshot === null || typeof snapshot !== 'object') return []
    const byId: unknown = Reflect.get(snapshot, 'byId')
    if (byId === null || typeof byId !== 'object') return []
    const items: { id: string; label: string; updatedAt: number; live?: boolean }[] = []
    for (const entry of Object.values(byId)) {
      if (entry === null || typeof entry !== 'object') continue
      const id: unknown = Reflect.get(entry, 'id')
      const parentId: unknown = Reflect.get(entry, 'parentId')
      const origin: unknown = Reflect.get(entry, 'origin')
      if (typeof id !== 'string' || id.trim().length === 0 || parentId !== undefined || origin === 'subagent') continue
      const displayTitle: unknown = Reflect.get(entry, 'displayTitle')
      const updatedAt: unknown = Reflect.get(entry, 'updatedAt')
      const retainedBy: unknown = Reflect.get(entry, 'retainedBy')
      const hasRetainedMeta = retainedBy !== null && typeof retainedBy === 'object'
      const mainView: unknown = hasRetainedMeta ? Reflect.get(retainedBy, 'mainView') : undefined
      const live = hasRetainedMeta ? (typeof mainView === 'number' && mainView > 0) : undefined
      const label = typeof displayTitle === 'string' && displayTitle.trim().length > 0
        ? `${displayTitle.trim()} (${id})`
        : id
      items.push({
        id,
        label,
        updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0,
        ...(live === undefined ? {} : { live }),
      })
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    return items.map(({ id, label, live }) => (
      live === undefined ? { id, label } : { id, label, live }
    ))
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.getSnapshot', error)
    return []
  }
}

function openSessionInWorkspace(ctx: Context, sessionId: SessionId): void {
  const uiWorkspace = optionalService(ctx, 'uiWorkspace')
  const openSession = getOptionalMethod(uiWorkspace, 'openSession')
  if (openSession === undefined || uiWorkspace === undefined) return
  try {
    openSession.call(uiWorkspace, String(sessionId))
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'uiWorkspace.openSession', error)
  }
}

function focusSessionInput(ctx: Context, sessionInput: unknown): void {
  const focus = getOptionalMethod(sessionInput, 'focus')
  if (focus === undefined || typeof sessionInput !== 'object' || sessionInput === null) return
  try {
    focus.call(sessionInput)
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'conversation.input.focus', error)
  }
}

function prefillSessionDraftViaScope(ctx: Context, sessionId: SessionId, text: string): boolean {
  try {
    const sessions = optionalService(ctx, 'sessions')
    const scope = getOptionalMethod(sessions, 'scope')?.call(sessions, sessionId)
    if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return false
    const conversation = getOptionalMethod(scope, 'get')?.call(scope, 'conversation')
    if (typeof conversation !== 'object' || conversation === null || Array.isArray(conversation)) return false
    const rawInput: unknown = Reflect.get(conversation, 'input')
    const input = typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? rawInput : undefined
    const sessionInput = getOptionalMethod(input, 'for')?.call(input, scope)
    const setDraft = getOptionalMethod(sessionInput, 'setDraft')
    if (typeof sessionInput !== 'object' || sessionInput === null || Array.isArray(sessionInput) || setDraft === undefined) return false
    const rawState: unknown = Reflect.get(sessionInput, 'state')
    const stateObj = typeof rawState === 'object' && rawState !== null && !Array.isArray(rawState) ? rawState : undefined
    const snap = getOptionalMethod(stateObj, 'getSnapshot')?.call(stateObj)
    const currentDraft = isPlainRecord(snap) && typeof snap.draft === 'string' ? snap.draft : ''
    const phase = isPlainRecord(snap) && typeof snap.phase === 'string' ? snap.phase : undefined
    if (phase !== undefined && phase !== 'plain') return false
    setDraft.call(sessionInput, currentDraft.trim().length === 0 ? text : `${currentDraft.replace(/\s+$/u, '')}\n\n${text}`)
    focusSessionInput(ctx, sessionInput)
    openSessionInWorkspace(ctx, sessionId)
    return true
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.scope.prefill', error)
    return false
  }
}

export function prefillSessionDraftInContext(ctx: Context, sessionId: SessionId, rawText: string): boolean | Promise<boolean> {
  const text = rawText.trim()
  if (text.length === 0) return false
  try {
    const sessions = optionalService(ctx, 'sessions')
    const usingFn = getOptionalMethod(sessions, 'using')
    const conversation = optionalService(ctx, 'conversation')
    const rawInput: unknown = conversation !== undefined ? Reflect.get(conversation, 'input') : undefined
    const input = typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? rawInput : undefined
    const requestInit = getOptionalMethod(input, 'requestDraftInitialization')
    if (usingFn !== undefined && sessions !== undefined && requestInit !== undefined && input !== undefined) {
      const inputFor = getOptionalMethod(input, 'for')
      return Promise.resolve(
        usingFn.call(
          sessions,
          sessionId,
          { source: 'avenloCompanion' },
          (reference: unknown) => {
            if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) return false
            const binding: unknown = Reflect.get(reference, 'binding')
            if (typeof binding !== 'object' || binding === null || Array.isArray(binding)) return false
            if (requestInit.call(input, binding, { prompt: text, whenDraftExists: 'append' }) === 'blocked') {
              return false
            }
            if (inputFor !== undefined && 'ctx' in binding) {
              focusSessionInput(ctx, inputFor.call(input, Reflect.get(binding, 'ctx')))
            }
            openSessionInWorkspace(ctx, sessionId)
            return true
          },
        ),
      )
        .then(applied => Boolean(applied))
        .catch((error: unknown) => {
          logOptionalError(ctx.logger, 'sessions.using.prefill', error)
          return prefillSessionDraftViaScope(ctx, sessionId, text)
        })
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.using.prefillSetup', error)
  }
  return prefillSessionDraftViaScope(ctx, sessionId, text)
}
