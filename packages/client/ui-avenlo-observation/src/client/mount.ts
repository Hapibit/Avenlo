/** Cordis mount lifecycle for the computer observation privacy capsule and unified settings page. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-observation/remote'
import type { R2ConfirmationPreview } from '@deepseek-ai/dsh-avenlo-observation/types'
import type {} from '@deepseek-ai/dsh-avenlo-practice/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { en, NS, zh } from './locales.ts'
import type { ObservationUiKey } from './locales.ts'
import {
  ObservationCapsule,
  type ObservationCapsuleR2Callbacks,
  type ObservationR2Decision,
} from './ObservationCapsule.tsx'
import {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationSettingsPage,
  type ObservationSettingsExtendedCallbacks,
} from './ObservationSettingsPage.tsx'
import { PracticeCapsule, type PracticeCapsuleInjected } from './PracticeCapsule.tsx'
import { unwrapObservationRemote } from './remote.ts'
import type { ObservationCapsuleInjected, ObservationSettingsInjected } from './remote.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Computer observation privacy capsule and settings page copy. */
    avenloObservation: ObservationUiKey
  }
}

/** Required client services injected before mounting `remote.avenloObservation`. */
export const inject = ['remote', 'slots', 'locale']

/**
 * Mount the `avenloObservation` Remote descriptor, inject `remote.avenloObservation`,
 * and register both the header privacy capsule and the `avenlo-observation` settings section.
 * @param ctx - Client plugin context.
 * @param contribution - Generated `avenloObservation` Remote descriptor.
 * @returns Reverse-order async teardown function.
 */
export async function mountObservationUi(
  ctx: Context,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  try {
    const ui = ctx.inject(['remote.avenloObservation'], registerObservationUi)
    try {
      await ui
    } catch (error) {
      await ui.dispose()
      throw error
    }
    return async () => {
      await ui.dispose()
      await disposeRemote()
    }
  } catch (error) {
    await disposeRemote()
    throw error
  }
}

const R2_CONSENT_QUESTION_ID = 'avenlo-control-r2-consent'
const R2_OPTION_ALLOW_ONCE = '允许本次操作 (Allow this action)'
const R2_OPTION_ALLOW_SESSION = '允许本会话操作该窗口 (Allow control in this session)'
const R2_OPTION_DENY = '拒绝 (Deny)'

interface R2QuestionOption {
  readonly label: string
}

interface R2QuestionItem {
  readonly id: string
  readonly detail?: string
  readonly options?: ReadonlyArray<R2QuestionOption>
}

interface PendingR2QuestionInteraction {
  readonly sessionId: SessionId
  readonly questions: ReadonlyArray<R2QuestionItem>
  answer(answer: {
    readonly answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[] }>
  }): Promise<void>
}

interface PendingR2WaterfallEntry {
  readonly token: string | undefined
  readonly options: ReadonlyArray<R2QuestionOption>
  resolve(answer: { answers: Array<{ id: string; selected: string[] }> }): void
  reject(error: unknown): void
}

function parseR2PreviewToken(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined
  const match = /\[r2-preview:([^\]]+)\]/u.exec(detail)
  const token = match?.[1]?.trim()
  return token !== undefined && token.length > 0 ? token : undefined
}

function isR2QuestionOption(value: unknown): value is R2QuestionOption {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'label') === 'string'
}

function isPendingR2QuestionInteraction(value: unknown): value is PendingR2QuestionInteraction {
  if (typeof value !== 'object' || value === null) return false
  const questions: unknown = Reflect.get(value, 'questions')
  const answer: unknown = Reflect.get(value, 'answer')
  if (!Array.isArray(questions) || typeof answer !== 'function') return false
  return questions.some(
    (item): item is R2QuestionItem =>
      typeof item === 'object' && item !== null && Reflect.get(item, 'id') === R2_CONSENT_QUESTION_ID,
  )
}

function selectR2OptionLabel(
  decision: ObservationR2Decision,
  options: ReadonlyArray<R2QuestionOption> | undefined,
): string {
  const labels = (options ?? []).map(opt => opt.label)
  if (decision === 'allow-once') {
    return labels.find(label =>
      label === R2_OPTION_ALLOW_ONCE || label.includes('本次') || label.includes('一次'))
      ?? R2_OPTION_ALLOW_ONCE
  }
  if (decision === 'allow-session') {
    return labels.find(label =>
      label === R2_OPTION_ALLOW_SESSION || label.includes('会话'))
      ?? R2_OPTION_ALLOW_SESSION
  }
  return labels.find(label => label === R2_OPTION_DENY || label.includes('拒绝')) ?? R2_OPTION_DENY
}

function registerObservationUi(innerCtx: Context): void {
  innerCtx.effect(() => innerCtx.locale.register(NS, { zh, en }), 'avenlo-observation: dictionaries')
  const t = innerCtx.locale.bind(NS)
  const setAmbientEnabled: NonNullable<ObservationCapsuleInjected['setAmbientEnabled']> = (enabled, signal) =>
    unwrapObservationRemote(innerCtx.remote.avenloObservation.setAmbientEnabled(enabled, signal))
  const observationRemote: Partial<typeof innerCtx.remote.avenloObservation> = innerCtx.remote.avenloObservation
  const watchSettings = observationRemote.watchSettings
  const setFeatureSettings = observationRemote.setFeatureSettings
  const watchR2Prompt = observationRemote.watchR2Prompt
  const getR2Preview = observationRemote.getR2Preview

  const r2TokenListeners = new Map<string, Set<(token: string | undefined) => void>>()
  const lastNotifiedR2Token = new Map<string, string | undefined>()
  const pendingWaterfallBySession = new Map<string, PendingR2WaterfallEntry>()

  const notifyR2Token = (sessionId: string, token: string | undefined): void => {
    if (lastNotifiedR2Token.get(sessionId) === token) return
    lastNotifiedR2Token.set(sessionId, token)
    const listeners = r2TokenListeners.get(sessionId)
    if (listeners === undefined) return
    for (const listener of [...listeners]) {
      listener(token)
    }
  }

  const resolvePendingR2Token = (sessionId: string): string | undefined => {
    const waterfallPending = pendingWaterfallBySession.get(sessionId)
    if (waterfallPending !== undefined) return waterfallPending.token
    const interaction = innerCtx.get('uiSession')?.sessionStatus.getSnapshot().get(sessionId as SessionId)?.pendingInteraction
    if (!isPendingR2QuestionInteraction(interaction)) return undefined
    const q = interaction.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
    return parseR2PreviewToken(q?.detail)
  }

  const uiSessionService = innerCtx.get('uiSession')
  if (uiSessionService !== undefined) {
    innerCtx.effect(() => {
      const syncTokens = (): void => {
        const snapshot = uiSessionService.sessionStatus.getSnapshot()
        for (const sessionId of r2TokenListeners.keys()) {
          const interaction = snapshot.get(sessionId as SessionId)?.pendingInteraction
          if (isPendingR2QuestionInteraction(interaction)) {
            const q = interaction.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
            notifyR2Token(sessionId, parseR2PreviewToken(q?.detail))
          } else if (!pendingWaterfallBySession.has(sessionId)) {
            notifyR2Token(sessionId, undefined)
          }
        }
      }
      syncTokens()
      return uiSessionService.sessionStatus.subscribe(syncTokens)
    }, 'avenlo-observation: r2-session-status')
  }

  const remotePartial: Partial<typeof innerCtx.remote> = innerCtx.remote
  if (typeof remotePartial.$on === 'function') {
    innerCtx.effect(() => {
      try {
        return innerCtx.remote.$on('user-questions/request', async function (request, next) {
          const r2Question = request.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
          if (r2Question === undefined) {
            return next()
          }
          const sessionId = innerCtx.get('sessions')?.scopeOf(this)
          if (sessionId === undefined) {
            return next()
          }
          const token = parseR2PreviewToken(r2Question.detail)
          const options = Array.isArray(r2Question.options)
            ? r2Question.options.filter(isR2QuestionOption)
            : []
          const deferred = Promise.withResolvers<{ answers: Array<{ id: string; selected: string[] }> }>()
          const entry: PendingR2WaterfallEntry = {
            token,
            options,
            resolve: deferred.resolve,
            reject: deferred.reject,
          }
          pendingWaterfallBySession.set(sessionId, entry)
          notifyR2Token(sessionId, token)
          const onAbort = (): void => {
            const reason: unknown = request.signal?.reason
            deferred.reject(reason instanceof Error ? reason : new Error('ask_user_question was aborted before the user answered'))
          }
          if (request.signal !== undefined) {
            if (request.signal.aborted) onAbort()
            else request.signal.addEventListener('abort', onAbort, { once: true })
          }
          try {
            return await deferred.promise
          } finally {
            request.signal?.removeEventListener('abort', onAbort)
            if (pendingWaterfallBySession.get(sessionId) === entry) {
              pendingWaterfallBySession.delete(sessionId)
              notifyR2Token(sessionId, resolvePendingR2Token(sessionId))
            }
          }
        })
      } catch {
        return () => {}
      }
    }, 'avenlo-observation: r2-user-questions')
  }

  const subscribeR2Token: NonNullable<ObservationCapsuleR2Callbacks['subscribeR2Token']> = (sessionId, listener) => {
    let listeners = r2TokenListeners.get(sessionId)
    if (listeners === undefined) {
      listeners = new Set()
      r2TokenListeners.set(sessionId, listeners)
    }
    listeners.add(listener)
    const initialToken = resolvePendingR2Token(sessionId)
    lastNotifiedR2Token.set(sessionId, initialToken)
    if (initialToken !== undefined) {
      listener(initialToken)
    }
    return () => {
      const current = r2TokenListeners.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) {
        r2TokenListeners.delete(sessionId)
        lastNotifiedR2Token.delete(sessionId)
      }
    }
  }

  const onR2Decision = async (
    decision: ObservationR2Decision,
    preview: R2ConfirmationPreview,
  ): Promise<void> => {
    const waterfallPending = pendingWaterfallBySession.get(preview.sessionId)
    if (waterfallPending !== undefined) {
      const selectedLabel = selectR2OptionLabel(decision, waterfallPending.options)
      pendingWaterfallBySession.delete(preview.sessionId)
      notifyR2Token(preview.sessionId, undefined)
      waterfallPending.resolve({
        answers: [{ id: R2_CONSENT_QUESTION_ID, selected: [selectedLabel] }],
      })
      return
    }
    const interaction = innerCtx.get('uiSession')?.sessionStatus
      .getSnapshot()
      .get(preview.sessionId as SessionId)
      ?.pendingInteraction
    if (!isPendingR2QuestionInteraction(interaction)) {
      throw new Error('avenloObservation: no active R2 confirmation prompt is awaiting settlement')
    }
    const r2Question = interaction.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
    const selectedLabel = selectR2OptionLabel(decision, r2Question?.options)
    await interaction.answer({
      answers: [{ id: R2_CONSENT_QUESTION_ID, selected: [selectedLabel] }],
    })
  }

  const provideCapsuleActions = (): ObservationCapsuleInjected & ObservationCapsuleR2Callbacks => ({
    status: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.status(sessionId, signal)),
    watch: (sessionId, signal) => innerCtx.remote.avenloObservation.watch(sessionId, signal),
    revoke: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.revoke(sessionId, signal)),
    setAmbientEnabled,
    ...(typeof watchR2Prompt === 'function'
      ? { watchR2Prompt: (sessionId, signal) => watchR2Prompt(sessionId, signal) }
      : {}),
    ...(typeof getR2Preview === 'function'
      ? {
        getR2Preview: (sessionId, token, signal) =>
          unwrapObservationRemote(getR2Preview(sessionId, token, signal)),
      }
      : {}),
    onR2Decision,
    subscribeR2Token,
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
  })
  innerCtx.slots.inject('conversation.session.header.utilities', () =>
    innerCtx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'avenlo-observation-capsule',
        order: -12,
        locale: NS,
        inject: provideCapsuleActions,
      },
      ObservationCapsule,
    ))

  const provideSettingsActions = (): ObservationSettingsInjected & ObservationSettingsExtendedCallbacks => ({
    getSettings: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.getSettings(signal)),
    ...(typeof watchSettings === 'function'
      ? { watchSettings: signal => watchSettings(signal) }
      : {}),
    setControlEnabled: (enabled, signal) =>
      unwrapObservationRemote(innerCtx.remote.avenloObservation.setControlEnabled(enabled, signal)),
    setAmbientEnabled,
    ...(typeof setFeatureSettings === 'function'
      ? {
        setFeatureSettings: (patch, signal) =>
          unwrapObservationRemote(setFeatureSettings(patch, signal)),
      }
      : {}),
    ...(typeof watchR2Prompt === 'function'
      ? { watchR2Prompt: (sessionId, signal) => watchR2Prompt(sessionId, signal) }
      : {}),
    ...(typeof getR2Preview === 'function'
      ? {
        getR2Preview: (sessionId, token, signal) =>
          unwrapObservationRemote(getR2Preview(sessionId, token, signal)),
      }
      : {}),
    revokeAllGlobal: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.revokeAllGlobal(signal)),
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
  })
  innerCtx.slots.inject('settings.section', () =>
    innerCtx.slots.register(
      {
        name: 'settings.section',
        id: OBSERVATION_SETTINGS_SECTION_ID,
        order: OBSERVATION_SETTINGS_SECTION_ORDER,
        locale: NS,
        label: () => t('settingsNavigation'),
        inject: provideSettingsActions,
      },
      ObservationSettingsPage,
    ))
}

/**
 * Mount the existing practice Host's owner Remote and header capsule.
 * @param ctx - Client plugin context.
 * @param contribution - Generated practice owner Remote descriptor.
 * @returns Disposer for the capsule and Remote registration.
 */
export async function mountPracticeUi(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const withdraw = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.avenloPractice'], (inner) => {
    const namespace = inner.remote.avenloPractice
    const practiceRemote: Partial<typeof namespace> = namespace
    const inspectSlotsFn = practiceRemote.inspectSlots
    const listProtectedSlotsFn = practiceRemote.listProtectedSlots
    const revokeTurnLeaseFn = practiceRemote.revokeTurnLease
    const actions: PracticeCapsuleInjected = {
      hooks: { directoryFlow: {
        getSnapshot: () => inner.slots.entries('conversation.session.header.directoryFlow').length > 0,
        subscribe: listener => inner.slots.subscribe('conversation.session.header.directoryFlow', listener),
      } },
      watch: (sessionId, signal) => namespace.watchStatus(sessionId, signal),
      protect: async (sessionId, protectedGlobs, allowGlobs, signal) => {
        const result = await namespace.protect(sessionId, protectedGlobs, allowGlobs, signal)
        if (!result.ok) throw result.error
        return result.value
      },
      clear: async (sessionId, updatedAt, signal) => {
        const result = await namespace.clear(sessionId, updatedAt, signal)
        if (!result.ok) throw result.error
        return result.value
      },
      clearDirect: async (sessionId, updatedAt, signal) => {
        const result = await namespace.clearDirect(sessionId, updatedAt, signal)
        if (!result.ok) throw result.error
        return result.value
      },
      grantAllowPath: async (sessionId, pathOrGlob, updatedAt, signal) => {
        const result = await namespace.grantAllowPath(sessionId, pathOrGlob, updatedAt, signal)
        if (!result.ok) throw result.error
        return result.value
      },
      ...(typeof inspectSlotsFn === 'function'
        ? {
          inspectSlots: async (sessionId, filePath, signal) => {
            const result = await inspectSlotsFn(sessionId, filePath, signal)
            if (!result.ok) throw result.error
            return result.value
          },
        }
        : {}),
      ...(typeof listProtectedSlotsFn === 'function'
        ? {
          listProtectedSlots: async (sessionId, signal) => {
            const result = await listProtectedSlotsFn(sessionId, signal)
            if (!result.ok) throw result.error
            return result.value
          },
        }
        : {}),
      ...(typeof revokeTurnLeaseFn === 'function'
        ? {
          revokeTurnLease: async (sessionId, signal) => {
            const result = await revokeTurnLeaseFn(sessionId, signal)
            if (!result.ok) throw result.error
            return result.value
          },
        }
        : {}),
      subscribeReset: listener => inner.on('connection/reset', listener),
    }
    inner.slots.inject('conversation.session.header.utilities', () => inner.slots.register(
      {
        name: 'conversation.session.header.utilities', id: 'avenlo-practice-capsule', order: -11, locale: NS,
        children: { 'conversation.session.header.directoryFlow': { kind: 'single', scope: 'root' } },
        inject: () => actions,
      },
      PracticeCapsule,
    ))
  })
  try { await ui }
  catch (error) {
    try { await ui.dispose() }
    finally { await withdraw() }
    throw error
  }
  return async () => {
    try { await ui.dispose() }
    finally { await withdraw() }
  }
}
