/** Shared runtime helpers, live-expression store, and session draft prefill utilities for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  AVENLO_STUDY_PROMPT_EVENT,
  callOptionalMethod,
  getOptionalMethod,
  isClientStudyReactionOutcome,
  isPlainRecord,
  pickDefined,
  sanitizeClientStudySourceRef,
  type StudyPromptEventDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type { MemoryId } from '@deepseek-ai/dsh-avenlo-memory/types'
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
  readonly mutedIds?: readonly MemoryId[] | undefined
}

export interface LiveExpressionPatch {
  readonly silent?: boolean | undefined
  readonly moodLabel?: string | undefined
  readonly pendingCount?: number | undefined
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
  const mutedBySession = new Map<string, readonly MemoryId[]>()
  const snapshotsBySession = new Map<string, LiveExpressionSnapshot>()
  const listeners = new Set<() => void>()

  const buildSnapshot = (sessionId?: string): LiveExpressionSnapshot => {
    const pendingCount = sessionId === undefined ? defaultPendingCount : pendingBySession.get(sessionId)
    const mutedIds = sessionId === undefined ? undefined : mutedBySession.get(sessionId)
    return {
      silent,
      moodLabel,
      ...(pendingCount === undefined ? {} : { pendingCount }),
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
  const sessions: unknown = (ctx as { get(key: string): unknown }).get('sessions')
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

function switchToConversationPanel(ctx: Context): void {
  const layout = optionalService(ctx, 'layout')
  const selectPanel = getOptionalMethod(layout, 'selectPanel')
  if (selectPanel === undefined || layout === undefined) return
  try {
    selectPanel.call(layout, null)
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'layout.selectPanel', error)
  }
}

function submitSessionComposerDraft(ctx: Context, sessionId: SessionId): void {
  try {
    const sessions = optionalService(ctx, 'sessions')
    const scope = getOptionalMethod(sessions, 'scope')?.call(sessions, sessionId)
    if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return
    const conversation = getOptionalMethod(scope, 'get')?.call(scope, 'conversation')
    if (typeof conversation !== 'object' || conversation === null || Array.isArray(conversation)) return
    const rawInput: unknown = Reflect.get(conversation, 'input')
    const input = typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? rawInput : undefined
    const sessionInput = getOptionalMethod(input, 'for')?.call(input, scope)
    const submit = getOptionalMethod(sessionInput, 'submit')
    if (typeof sessionInput === 'object' && sessionInput !== null && submit !== undefined) {
      submit.call(sessionInput, 'send', 'click')
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'conversation.input.submit', error)
  }
}

function hasReadyWorkspaceAvailable(ctx: Context): boolean {
  const workspaces = optionalService(ctx, 'workspaces')
  if (workspaces === undefined) return true
  const list: unknown = Reflect.get(workspaces, 'list')
  const listGetSnapshot = getOptionalMethod(list, 'getSnapshot')
  const directGetSnapshot = getOptionalMethod(workspaces, 'getSnapshot')
  const getSnapshot = listGetSnapshot ?? directGetSnapshot
  if (getSnapshot === undefined) return true
  const target = listGetSnapshot !== undefined ? list : workspaces
  try {
    const snapshot: unknown = getSnapshot.call(target)
    if (!isPlainRecord(snapshot)) return true
    if (typeof snapshot.phase === 'string' && snapshot.phase !== 'ready') return false
    if (!Array.isArray(snapshot.items)) return true
    return snapshot.items.length > 0
  } catch {
    return true
  }
}

/**
 * Deliver a guided study prompt into a fresh dedicated learning session when `detail.agentPreset`
 * is specified (never polluting an active coding/work session), or into the explicitly targeted
 * or active root session composer otherwise, and switch the main pane back to Conversation.
 * @param ctx - Client Cordis context.
 * @param detail - Prompt text and optional target session/preset/send flags.
 * @returns Whether a conversation composer or new session accepted the prompt.
 */
export async function deliverStudyPromptInContext(
  ctx: Context,
  detail: StudyPromptEventDetail,
): Promise<boolean> {
  const basePrompt = nonEmptyString(detail.prompt)
  if (basePrompt === undefined) return false
  const cleanSourceRef = sanitizeClientStudySourceRef(detail.sourceRef)
  const graphFilePath = cleanSourceRef?.graphFilePath
  const graphAnchor = graphFilePath !== undefined && !basePrompt.includes(graphFilePath)
    ? (cleanSourceRef?.nodeId !== undefined
      ? `${graphFilePath}#${cleanSourceRef.nodeId}`
      : graphFilePath)
    : ''
  const prompt = graphAnchor.length > 0 ? `${basePrompt}\n${graphAnchor}` : basePrompt
  const dispatchGraphTabIfAnchored = (): void => {
    if (graphFilePath === undefined || typeof window === 'undefined' || typeof CustomEvent !== 'function') return
    window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
  }
  const explicitSession = nonEmptyString(detail.sessionId) as SessionId | undefined
  const requestedPreset = detail.agentPreset === 'study-scaffold' || detail.agentPreset === 'study-socratic'
    ? detail.agentPreset
    : undefined
  const uiWorkspace = optionalService(ctx, 'uiWorkspace')
  const startSession = getOptionalMethod(uiWorkspace, 'startSession')

  if (requestedPreset !== undefined && explicitSession === undefined && uiWorkspace !== undefined && startSession !== undefined) {
    try {
      const hasWorkspace = hasReadyWorkspaceAvailable(ctx)
      startSession.call(uiWorkspace, undefined, { prompt, agentPreset: requestedPreset, whenDraftExists: 'replace' })
      if (hasWorkspace) dispatchGraphTabIfAnchored()
      return hasWorkspace
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'uiWorkspace.startSession', error)
      return false
    }
  }

  const sessions = readAvailableRootSessions(ctx)
  const fallbackSession = (sessions.find(item => item.live)?.id ?? sessions[0]?.id) as SessionId | undefined
  const targetSessionId = explicitSession ?? fallbackSession
  if (targetSessionId !== undefined) {
    const applied = await Promise.resolve(prefillSessionDraftInContext(ctx, targetSessionId, prompt))
    if (applied) {
      switchToConversationPanel(ctx)
      dispatchGraphTabIfAnchored()
      if (detail.send === true) {
        submitSessionComposerDraft(ctx, targetSessionId)
      }
      return true
    }
  }
  if (uiWorkspace !== undefined && startSession !== undefined) {
    try {
      const hasWorkspace = hasReadyWorkspaceAvailable(ctx)
      startSession.call(uiWorkspace, undefined, {
        prompt,
        whenDraftExists: 'replace',
        ...(requestedPreset === undefined ? {} : { agentPreset: requestedPreset }),
      })
      if (hasWorkspace) dispatchGraphTabIfAnchored()
      return hasWorkspace
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'uiWorkspace.startSession', error)
    }
  }
  return false
}

function parseAnchorSourceDoc(raw: unknown): {
  readonly anchorDoc?: string | { readonly path: string; readonly page?: number }
  readonly explainDoc?: string
} {
  const asString = nonEmptyString(raw)
  if (asString !== undefined) {
    return { anchorDoc: asString, explainDoc: asString }
  }
  if (!isPlainRecord(raw)) return {}
  const docPath = nonEmptyString(raw.path)
  if (docPath === undefined) return {}
  const rawPage = raw.page
  const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : undefined
  return {
    anchorDoc: pickDefined({ path: docPath, page }),
    explainDoc: docPath,
  }
}

/**
 * Bridge `avenlo-explain:reaction` (and Cordis `avenlo/explain-reaction`) into Companion learning
 * signals (anchored when present) and structured Memory FSRS-6 updates, and bridge
 * `avenlo:study-prompt` window events into the active conversation composer.
 * @param ctx - Mounted client Cordis context.
 * @param memoryRemote - Mounted `remote.avenloMemory` proxy.
 * @returns Cleanup disposer removing all event listeners and aborting pending calls.
 */
type ReactionAckResult = { readonly ok: boolean; readonly error?: string }
type ReactionAckCallback = (promise: Promise<ReactionAckResult>) => void
type RecentReactionEntry = { readonly expiresAt: number; ackPromise?: Promise<ReactionAckResult> }

export function registerStudyReactionAndPromptBridge(
  ctx: Context,
  memoryRemote: Context['remote']['avenloMemory'],
): () => void {
  const bridgeAbort = new AbortController()
  const recentSent = new Map<string, RecentReactionEntry>()

  const invokeWithAck = async (
    target: unknown,
    name: string,
    ...args: readonly unknown[]
  ): Promise<ReactionAckResult> => {
    try {
      if (getOptionalMethod(target, name) === undefined) {
        return { ok: false, error: `${name} unavailable` }
      }
      await callOptionalMethod(target, name, ...args)
      return { ok: true }
    } catch (error: unknown) {
      logOptionalError(ctx.logger, `avenloMemory.${name}`, error, bridgeAbort.signal)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const forwardLearningReaction = (raw: unknown): boolean => {
    if (bridgeAbort.signal.aborted || !isPlainRecord(raw)) return false
    const sessionId = nonEmptyString(raw.sessionId) ?? ''
    const kind = raw.kind
    const topic = nonEmptyString(raw.topic) ?? ''
    const escapeHatch = raw.escapeHatch === true ? true : undefined
    if (!topic || (kind !== 'explored' && kind !== 'aha' && kind !== 'confused')) return false
    if (!sessionId && escapeHatch !== true) return false
    const onAck = typeof raw.onAck === 'function' ? (raw.onAck as ReactionAckCallback) : undefined
    const title = nonEmptyString(raw.title)
    const detail = nonEmptyString(raw.detail)
    const callId = nonEmptyString(raw.callId) ?? ''
    const conceptId = nonEmptyString(raw.conceptId)
    const outcome = isClientStudyReactionOutcome(raw.outcome) ? raw.outcome : undefined
    const errorTag = nonEmptyString(raw.errorTag)
    const sourceRef = sanitizeClientStudySourceRef(raw.sourceRef)
    const graphFilePath = nonEmptyString(raw.graphFilePath) ?? sourceRef?.graphFilePath
    const { anchorDoc, explainDoc } = parseAnchorSourceDoc(raw.sourceDoc)

    const now = Date.now()
    for (const [key, entry] of recentSent) {
      if (entry.expiresAt <= now) recentSent.delete(key)
    }
    const dedupKey = `${sessionId}|${callId}|${kind}|${topic}|${detail ?? ''}|${outcome ?? ''}|${errorTag ?? ''}|${escapeHatch ? '1' : '0'}`
    const existing = recentSent.get(dedupKey)
    if (existing !== undefined) {
      if (onAck === undefined) return true
      if (existing.ackPromise !== undefined) {
        onAck(existing.ackPromise)
        return true
      }
    }

    const trackAndAck = (
      entry: RecentReactionEntry,
      target: unknown,
      name: string,
      cb: ReactionAckCallback,
      ...args: readonly unknown[]
    ): void => {
      const ackPromise = invokeWithAck(target, name, ...args).then((result) => {
        if (!result.ok && recentSent.get(dedupKey) === entry) recentSent.delete(dedupKey)
        return result
      })
      entry.ackPromise = ackPromise
      cb(ackPromise)
    }

    if (!sessionId) {
      if (getOptionalMethod(memoryRemote, 'enqueueStudyEscapeHatch') === undefined) return false
      const dedupEntry: RecentReactionEntry = { expiresAt: now + 1500 }
      recentSent.set(dedupKey, dedupEntry)
      const escapeInput = pickDefined({
        topic,
        detail,
        conceptId,
        errorTag,
        sourceRef,
      })
      if (onAck !== undefined) {
        trackAndAck(dedupEntry, memoryRemote, 'enqueueStudyEscapeHatch', onAck, escapeInput, bridgeAbort.signal)
      } else {
        callBestEffort(
          ctx.logger,
          'avenloMemory.enqueueStudyEscapeHatch',
          memoryRemote,
          'enqueueStudyEscapeHatch',
          bridgeAbort.signal,
          escapeInput,
          bridgeAbort.signal,
        )
      }
      return true
    }

    const dedupEntry: RecentReactionEntry = { expiresAt: now + 1500 }
    recentSent.set(dedupKey, dedupEntry)

    const companion = optionalCompanion(ctx)
    const anchor = pickDefined({
      graphFilePath,
      sourceDoc: anchorDoc,
      sourceRef,
    })
    const hasAnchor = Object.keys(anchor).length > 0
    if (hasAnchor && getOptionalMethod(companion, 'recordLearningSignalWithAnchor') !== undefined) {
      callBestEffort(
        ctx.logger,
        'companion.recordLearningSignalWithAnchor',
        companion,
        'recordLearningSignalWithAnchor',
        bridgeAbort.signal,
        sessionId,
        kind,
        topic,
        title,
        detail,
        anchor,
        bridgeAbort.signal,
      )
    } else {
      callBestEffort(
        ctx.logger,
        'companion.recordLearningSignal',
        companion,
        'recordLearningSignal',
        bridgeAbort.signal,
        sessionId,
        kind,
        topic,
        title,
        detail,
        bridgeAbort.signal,
      )
    }

    if (kind === 'aha' || kind === 'confused' || outcome !== undefined || escapeHatch === true) {
      const structuredPayload = pickDefined({
        kind,
        topic,
        title,
        detail,
        conceptId,
        outcome,
        errorTag,
        escapeHatch,
        sourceRef,
        graphFilePath,
        sourceDoc: explainDoc,
      })
      if (onAck !== undefined && escapeHatch === true) {
        trackAndAck(
          dedupEntry,
          memoryRemote,
          'recordExplainReaction',
          onAck,
          sessionId,
          structuredPayload,
          bridgeAbort.signal,
        )
      } else {
        callBestEffort(
          ctx.logger,
          'avenloMemory.recordExplainReaction',
          memoryRemote,
          'recordExplainReaction',
          bridgeAbort.signal,
          sessionId,
          structuredPayload,
          bridgeAbort.signal,
        )
      }
    }
    return true
  }

  const onWindowExplainReaction = (event: Event): void => {
    if (event.defaultPrevented) return
    if (forwardLearningReaction((event as CustomEvent<unknown>).detail)) {
      event.preventDefault()
    }
  }

  const onWindowStudyPrompt = (event: Event): void => {
    if (bridgeAbort.signal.aborted || event.defaultPrevented) return
    const raw = (event as CustomEvent<unknown>).detail
    if (!isPlainRecord(raw)) return
    const prompt = nonEmptyString(raw.prompt)
    if (prompt === undefined) return
    event.preventDefault()
    const parsedPreset: 'study-scaffold' | 'study-socratic' | undefined =
      raw.agentPreset === 'study-scaffold' || raw.agentPreset === 'study-socratic'
        ? raw.agentPreset
        : undefined
    const parsedDetail: StudyPromptEventDetail = {
      prompt,
      ...(parsedPreset === undefined ? {} : { agentPreset: parsedPreset }),
      ...pickDefined({
        send: raw.send === true ? true : undefined,
        sessionId: nonEmptyString(raw.sessionId),
        conceptId: nonEmptyString(raw.conceptId),
        topic: nonEmptyString(raw.topic),
        sourceRef: sanitizeClientStudySourceRef(raw.sourceRef),
      }),
    }
    void deliverStudyPromptInContext(ctx, parsedDetail).catch((error: unknown) => {
      logOptionalError(ctx.logger, 'avenloStudy.deliverPrompt', error, bridgeAbort.signal)
    })
  }

  const offCordis = (ctx.on as (
    eventName: string,
    listener: (payload: unknown) => void,
    options?: { global?: boolean },
  ) => () => void)(
    'avenlo/explain-reaction',
    forwardLearningReaction,
    { global: true },
  )

  if (typeof window !== 'undefined') {
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowExplainReaction)
    window.addEventListener(AVENLO_STUDY_PROMPT_EVENT, onWindowStudyPrompt)
  }

  return () => {
    bridgeAbort.abort()
    recentSent.clear()
    offCordis()
    if (typeof window !== 'undefined') {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onWindowExplainReaction)
      window.removeEventListener(AVENLO_STUDY_PROMPT_EVENT, onWindowStudyPrompt)
    }
  }
}
