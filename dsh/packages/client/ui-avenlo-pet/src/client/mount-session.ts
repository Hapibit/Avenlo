/** Session selection, quick-chat routing, and composer prefill helpers for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetBridgeRemote } from './desktop-bridge.ts'

export interface PetSessionHelpersOptions {
  readonly ctx: Context
  readonly desktop: PetDesktopApi | undefined
  readonly remote: PetBridgeRemote
  readonly ignoreOptional: (scope: string) => (error: unknown) => void
}

export interface PetSessionHelpers {
  readonly currentSession: () => SessionId | undefined
  readonly newSession: () => Promise<SessionId>
  readonly startChat: (text: string, requestId: string, signal: AbortSignal) => Promise<SessionId>
  readonly watchSession: (listener: () => void) => () => void
  readonly openSession: (sessionId: SessionId) => void
  readonly prefillComposer: (targetSession: SessionId | undefined, text: string) => Promise<boolean>
}

function readUrlSessionId(): string | undefined {
  // Node-based source tests and embedded surfaces can have no DOM.
  const pathname = typeof globalThis.location === 'undefined' ? '' : globalThis.location.pathname
  if (typeof pathname === 'string') {
    const match = /\/sessions\/([^/]+)/u.exec(pathname)
    if (match?.[1]) {
      try { return decodeURIComponent(match[1]) } catch { return match[1] }
    }
  }
  if (typeof globalThis.document === 'undefined') return undefined
  const domId = globalThis.document.querySelector('[data-session-id]')?.getAttribute('data-session-id')
  return domId && domId.length > 0 ? domId : undefined
}

export function createPetSessionHelpers({
  ctx,
  desktop,
  remote,
  ignoreOptional,
}: PetSessionHelpersOptions): PetSessionHelpers {
  const sessions = ctx.get('sessions') as ISessions

  const resolveSessionSelection = (): {
    readonly session: SessionId | undefined
    readonly ambiguous: boolean
  } => {
    const roots = Object.values(sessions.list.getSnapshot().byId)
      .filter(session => session.parentId === undefined && session.origin !== 'subagent')
    const matches = roots.filter(session => (session.retainedBy.mainView ?? 0) > 0)
    if (matches.length === 1) return { session: matches[0]?.id, ambiguous: false }
    const focusedId = readUrlSessionId()
    if (matches.length > 1) {
      if (focusedId !== undefined) {
        const matchedByUrl = matches.find(session => String(session.id) === focusedId)
        if (matchedByUrl !== undefined) return { session: matchedByUrl.id, ambiguous: false }
      }
      const [latest, runnerUp] = matches.filter(session => Number.isFinite(session.updatedAt))
        .sort((left, right) => right.updatedAt - left.updatedAt)
      if (latest !== undefined && (runnerUp === undefined || latest.updatedAt > runnerUp.updatedAt)) {
        return { session: latest.id, ambiguous: false }
      }
      return { session: undefined, ambiguous: true }
    }
    if (focusedId !== undefined) {
      const knownRoot = roots.find(session => String(session.id) === focusedId)
      if (knownRoot !== undefined) return { session: knownRoot.id, ambiguous: false }
    }
    return { session: undefined, ambiguous: false }
  }

  const currentSession = (): SessionId | undefined => resolveSessionSelection().session

  const newSession = async (): Promise<SessionId> => {
    const resolved = resolveSessionSelection()
    if (resolved.session !== undefined) return resolved.session
    if (resolved.ambiguous || typeof sessions.create !== 'function') {
      throw new Error('请先选择一个对话。')
    }
    return sessions.create()
  }

  const startChat = async (text: string, requestId: string, signal: AbortSignal): Promise<SessionId> => {
    const target = currentSession() ?? await newSession()
    await remote.sendInput(target, text, requestId, signal)
    return target
  }

  const watchSession = (listener: () => void): (() => void) => sessions.list.subscribe(listener)

  const openSession = (sessionId: SessionId): void => {
    const workspace = ctx.get('uiWorkspace') as { openSession?(target: string): void } | undefined
    workspace?.openSession?.(String(sessionId))
    void desktop?.focusMainWindow?.().catch(ignoreOptional('focusMainWindow degraded'))
  }

  const prefillComposer = async (
    targetSession: SessionId | undefined,
    text: string,
  ): Promise<boolean> => {
    const trimmed = text.trim()
    const resolvedId = targetSession ?? currentSession()
    if (trimmed.length === 0 || resolvedId === undefined) return false
    const sessionId = String(resolvedId)
    try {
      const readService = (name: string): unknown => {
        const getter: unknown = Reflect.get(ctx, 'get')
        return typeof getter === 'function' ? Reflect.apply(getter, ctx, [name]) : undefined
      }
      const sessionsSvc = readService('sessions') as {
        using?: <T>(
          id: string,
          options: { readonly source: string },
          fn: (ref: { readonly binding: { readonly ctx: unknown } }) => Promise<T>,
        ) => Promise<T>
        scope?: (id: string) => { get(name: string): unknown } | undefined
      } | undefined
      const conversation = readService('conversation') as {
        input?: {
          requestDraftInitialization?: (
            binding: unknown,
            options: { readonly prompt: string; readonly whenDraftExists: 'keep' | 'append' | 'replace' },
          ) => string
          for?: (scope: unknown) => {
            setDraft?: (value: string) => void
            focus?: () => void
            state?: { getSnapshot?: () => { readonly draft?: string; readonly phase?: string } }
          } | undefined
        }
      } | undefined
      if (typeof sessionsSvc?.using === 'function' && typeof conversation?.input?.requestDraftInitialization === 'function') {
        const initDraft = conversation.input.requestDraftInitialization.bind(conversation.input)
        const inputFor = conversation.input.for?.bind(conversation.input)
        await sessionsSvc.using(sessionId, { source: 'avenloPet' }, (reference) => {
          initDraft(reference.binding, { prompt: trimmed, whenDraftExists: 'keep' })
          try {
            inputFor?.(reference.binding.ctx)?.focus?.()
          } catch (error) {
            ctx.logger.debug('pet composer focus skipped: %s', error)
          }
          return Promise.resolve()
        })
        return true
      }
      const scope = typeof sessionsSvc?.scope === 'function' ? sessionsSvc.scope(sessionId) : undefined
      const scopedConversation = scope?.get('conversation') as typeof conversation
      const sessionInput = scopedConversation?.input?.for?.(scope)
      if (typeof sessionInput?.setDraft === 'function') {
        const snap = sessionInput.state?.getSnapshot?.()
        if (snap?.phase !== undefined && snap.phase !== 'plain') return true
        if ((snap?.draft ?? '').trim().length === 0) {
          sessionInput.setDraft(trimmed)
        }
        sessionInput.focus?.()
        return true
      }
    } catch (error) {
      ctx.logger.debug('pet composer prefill degraded: %s', error)
    }
    return false
  }

  return { currentSession, newSession, startChat, watchSession, openSession, prefillComposer }
}
