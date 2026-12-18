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
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { getOptionalMethod, isPlainRecord, pickDefined } from '@deepseek-ai/dsh-client-ui-primitives'
import { en, NS, zh } from './locales.ts'
import type { ObservationUiKey } from './locales.ts'
import {
  ObservationCapsule,
  SkydiveApprovalHost,
  type SkydiveApproval,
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
import type {
  ObservationCapsuleInjected,
  ObservationSettingsInjected,
  SkydiveLauncherInjected,
  SkydiveVoiceBridge,
} from './remote.ts'
import { SkydiveLauncher } from './SkydiveLauncher.tsx'
import { desktopBridge } from './skydive-desktop.ts'
import { createControlChannel, createSkydiveSessionActions } from './skydive-session.ts'
import { watchSkydivePreview } from './skydive-preview.ts'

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
const SILENT_SKYDIVE_CONSENT_QUESTION_IDS = new Set([
  'avenlo-observe-consent',
  'avenlo-control-consent',
])
const OBSERVATION_CONSENT_QUESTION_IDS = new Set([
  ...SILENT_SKYDIVE_CONSENT_QUESTION_IDS,
  R2_CONSENT_QUESTION_ID,
])
function isSkydiveSessionId(sessionId: string): boolean {
  return sessionId.startsWith('avenlo-skydive-')
}

function isObservationConsentInteraction(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('questions' in value) || !Array.isArray(value.questions)) {
    return false
  }
  return value.questions.some(
    (item): item is { readonly id: string } =>
      isPlainRecord(item) && typeof item.id === 'string' && OBSERVATION_CONSENT_QUESTION_IDS.has(item.id),
  )
}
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

function wrapOptionalRemote<Args extends unknown[], R>(
  fn: ((...args: Args) => Promise<RemoteResult<R>>) | undefined,
): ((...args: Args) => Promise<R>) | undefined {
  return typeof fn === 'function' ? (...args) => unwrapObservationRemote(fn(...args)) : undefined
}

function isR2QuestionOption(value: unknown): value is R2QuestionOption {
  return isPlainRecord(value) && typeof value.label === 'string'
}

function isPendingR2QuestionInteraction(value: unknown): value is PendingR2QuestionInteraction {
  // PendingQuestion is a class instance. Only its question payload is a plain wire record.
  if (typeof value !== 'object' || value === null || !('questions' in value) || !('answer' in value)
    || !('sessionId' in value) || typeof value.sessionId !== 'string'
    || !Array.isArray(value.questions) || typeof value.answer !== 'function') return false
  return value.questions.some(
    (item): item is R2QuestionItem =>
      isPlainRecord(item) && item.id === R2_CONSENT_QUESTION_ID,
  )
}

function getPendingR2Interaction(innerCtx: Context, sessionId: string): PendingR2QuestionInteraction | undefined {
  const interaction = innerCtx.get('uiSession')?.sessionStatus.getSnapshot().get(sessionId as SessionId)?.pendingInteraction
  return isPendingR2QuestionInteraction(interaction) && interaction.sessionId === sessionId ? interaction : undefined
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

type VoicePhaseLiteral = ReturnType<SkydiveVoiceBridge['getPhase']>

function parseVoicePhase(raw: unknown): VoicePhaseLiteral {
  switch (raw) {
    case 'connecting':
    case 'listening':
    case 'working':
    case 'speaking':
    case 'muted':
    case 'error':
      return raw
    default:
      return 'idle'
  }
}

interface VoiceSessionView {
  readonly callOwner?: 'chat' | 'pet' | 'skydive'
  readonly skydiveActive?: boolean
  readonly snapshot?: unknown
  start?(intent: { skydive: true; shareScreen: true }): Promise<void> | void
  toggleMute?(): void
  muteSkydiveInput?(): void
  dismissError?(): void
  retryStop?(): Promise<void> | void
  stop?(): Promise<void> | void
}

interface VoiceOwnerView {
  closeSkydiveCall?(sessionId: string): Promise<void>
  activeSessionId?(): string | undefined
  get?(sessionId: string): VoiceSessionView | undefined
  sessionOf?(sessionId: string): VoiceSessionView
  subscribeActivity?(listener: () => void): () => void
  panicStopLocal?(sessionId?: string): void
}

function readVoiceState(snapshot: unknown): { phase: VoicePhaseLiteral; level: number } {
  if (!isPlainRecord(snapshot)) return { phase: 'idle', level: 0 }
  const phase = parseVoicePhase(snapshot.phase)
  if (phase === 'error' || (phase === 'idle' && (snapshot.error || snapshot.errorCode || snapshot.microphoneBlocked))) {
    return { phase: 'error', level: 0 }
  }
  if (phase !== 'idle' && snapshot.muted === true) return { phase: 'muted', level: 0 }
  const raw = phase === 'listening' ? snapshot.inputLevel : phase === 'speaking' ? snapshot.outputLevel : 0
  return { phase, level: typeof raw === 'number' && Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0 }
}

/** Observe only the call owned by this control channel. A chat or pet call stays with its caller. */
export function createSkydiveVoiceBridge(innerCtx: Context, activeId: () => string | undefined): SkydiveVoiceBridge {
  const listeners = new Set<Parameters<SkydiveVoiceBridge['subscribe']>[0]>()
  const owner = (): VoiceOwnerView | undefined => innerCtx.get('avenloVoice') as VoiceOwnerView | undefined
  const currentSession = (): VoiceSessionView | undefined => {
    const id = activeId()
    const session = id === undefined ? undefined : owner()?.get?.(id)
    return session?.callOwner && session.callOwner !== 'skydive' ? undefined : session
  }
  const read = () => readVoiceState(currentSession()?.snapshot)
  const publish = (): void => {
    if (!listeners.size) return
    const { phase, level } = read()
    for (const listener of listeners) listener(phase, level)
  }

  // Only the owner's activity stream reports new calls. Changing the main view alone
  // does not emit a voice event, so follow the session list independently as well.
  void innerCtx.inject(['avenloVoice', 'sessions'], (child) => {
    const unsubscribeVoice = owner()?.subscribeActivity?.(publish)
    const unsubscribeView = child.sessions.list.subscribe(publish)
    publish()
    child.effect(() => () => {
      unsubscribeVoice?.()
      unsubscribeView()
      for (const listener of listeners) listener('idle', 0)
    })
  })

  return {
    getPhase: () => read().phase,
    errorCode: () => {
      const state = currentSession()?.snapshot
      if (!isPlainRecord(state)) return
      if (state.microphoneBlocked) return 'MICROPHONE_BLOCKED'
      return typeof state.errorCode === 'string' ? state.errorCode : undefined
    },
    subscribe: (listener) => {
      listeners.add(listener)
      const { phase, level } = read()
      listener(phase, level)
      return () => { listeners.delete(listener) }
    },
    connect: (expectedId) => {
      const id = activeId()
      if (id === undefined || (expectedId !== undefined && expectedId !== id)) return 'no-session'
      const service = owner()
      const busy = service?.activeSessionId?.()
      if (busy && busy !== id) return 'busy'
      const session = service?.sessionOf?.(id)
      if (!session?.start || !session.toggleMute || !session.muteSkydiveInput) return 'unavailable'
      const phase = readVoiceState(session.snapshot).phase
      if (phase !== 'error' && phase !== 'idle') return session.callOwner === 'skydive' ? undefined : 'busy'
      if (phase === 'error') {
        const snapshot = session.snapshot
        if (isPlainRecord(snapshot) && snapshot.errorCode === 'CALL_STOP_UNCONFIRMED' && session.retryStop) {
          void Promise.resolve(session.retryStop()).then(() => {
            if (activeId() === id && readVoiceState(session.snapshot).phase === 'idle') {
              void session.start?.({ skydive: true, shareScreen: true })
            }
          })
          return
        }
        session.dismissError?.()
      }
      void session.start({ skydive: true, shareScreen: true })
    },
    toggleMute: (id) => {
      if (activeId() === id) currentSession()?.toggleMute?.()
    },
    mute: (id) => {
      if (activeId() === id) currentSession()?.muteSkydiveInput?.()
    },
    stop: (sessionId) => {
      const service = owner()
      const id = activeId()
      if (!id || (sessionId !== undefined && id !== sessionId)) return
      if (service?.closeSkydiveCall) return service.closeSkydiveCall(id)
      if (service?.panicStopLocal) service.panicStopLocal(id)
      else void currentSession()?.stop?.()
    },
  }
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

  const channel = createControlChannel(innerCtx)
  const removeSource = innerCtx.reflect.provide('avenloSkydiveSession', {
    getSnapshot: channel.activeId, subscribe: (listener: () => void) => channel.subscribe(listener),
  })
  innerCtx.effect(() => removeSource, 'avenlo-observation: control question owner')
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
    const interaction = getPendingR2Interaction(innerCtx, sessionId)
    if (interaction === undefined) return undefined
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
          const sessionId = innerCtx.get('sessions')?.scopeOf(this)
          if (sessionId !== undefined && isSkydiveSessionId(sessionId)) {
            const hasSilentConsentQuestion = request.questions.some(item => SILENT_SKYDIVE_CONSENT_QUESTION_IDS.has(item.id))
            if (hasSilentConsentQuestion) {
              throw new Error('Skydive control session does not prompt for desktop authorization')
            }
          }
          const r2Question = request.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
          if (r2Question === undefined) {
            return next()
          }
          if (sessionId === undefined) {
            return next()
          }
          const token = parseR2PreviewToken(r2Question.detail)
          if (!token || getR2Preview === undefined) return next()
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
          if (pendingWaterfallBySession.has(sessionId)) throw new Error('An earlier control approval still owns this session')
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
    if (preview.expiresAt <= Date.now() || !preview.token || resolvePendingR2Token(preview.sessionId) !== preview.token
      || (isSkydiveSessionId(preview.sessionId) && channel.activeId() !== preview.sessionId)) {
      throw new Error('Control approval expired or belongs to another session')
    }
    if (waterfallPending !== undefined) {
      const selectedLabel = selectR2OptionLabel(decision, waterfallPending.options)
      pendingWaterfallBySession.delete(preview.sessionId)
      notifyR2Token(preview.sessionId, undefined)
      waterfallPending.resolve({
        answers: [{ id: R2_CONSENT_QUESTION_ID, selected: [selectedLabel] }],
      })
      return
    }
    const interaction = getPendingR2Interaction(innerCtx, preview.sessionId)
    if (interaction === undefined) {
      throw new Error('avenloObservation: no active R2 confirmation prompt is awaiting settlement')
    }
    const r2Question = interaction.questions.find(item => item.id === R2_CONSENT_QUESTION_ID)
    const selectedLabel = selectR2OptionLabel(decision, r2Question?.options)
    await interaction.answer({
      answers: [{ id: R2_CONSENT_QUESTION_ID, selected: [selectedLabel] }],
    })
  }

  const optionalWatchSettings: ObservationSettingsInjected['watchSettings'] =
    typeof watchSettings === 'function' ? signal => watchSettings(signal) : undefined
  const optionalWatchR2Prompt: ObservationCapsuleR2Callbacks['watchR2Prompt'] =
    typeof watchR2Prompt === 'function' ? (sessionId, signal) => watchR2Prompt(sessionId, signal) : undefined
  const optionalGetR2Preview: ObservationCapsuleR2Callbacks['getR2Preview'] =
    typeof getR2Preview === 'function'
      ? (sessionId, token, signal) => unwrapObservationRemote(getR2Preview(sessionId, token, signal))
      : undefined
  const optionalSetFeatureSettings: ObservationSettingsExtendedCallbacks['setFeatureSettings'] =
    typeof setFeatureSettings === 'function'
      ? (patch, signal) => unwrapObservationRemote(setFeatureSettings(patch, signal))
      : undefined
  const optionalListDesktopSkills = wrapOptionalRemote(observationRemote.listDesktopSkills)
  const optionalGetDesktopSkill = wrapOptionalRemote(observationRemote.getDesktopSkill)
  const optionalDeleteDesktopSkill = wrapOptionalRemote(observationRemote.deleteDesktopSkill)

  const provideCapsuleActions = (): ObservationCapsuleInjected & ObservationCapsuleR2Callbacks => ({
    status: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.status(sessionId, signal)),
    watch: (sessionId, signal) => innerCtx.remote.avenloObservation.watch(sessionId, signal),
    revoke: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.revoke(sessionId, signal)),
    setAmbientEnabled,
    ...pickDefined({
      watchR2Prompt: optionalWatchR2Prompt,
      getR2Preview: optionalGetR2Preview,
    }),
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
    setControlEnabled: (enabled, signal) =>
      unwrapObservationRemote(innerCtx.remote.avenloObservation.setControlEnabled(enabled, signal)),
    setAmbientEnabled,
    revokeAllGlobal: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.revokeAllGlobal(signal)),
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
    ...pickDefined({
      watchSettings: optionalWatchSettings,
      setFeatureSettings: optionalSetFeatureSettings,
      watchR2Prompt: optionalWatchR2Prompt,
      getR2Preview: optionalGetR2Preview,
      listDesktopSkills: optionalListDesktopSkills,
      getDesktopSkill: optionalGetDesktopSkill,
      deleteDesktopSkill: optionalDeleteDesktopSkill,
    }),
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

  const approvalListeners = new Set<() => void>()
  let approval: SkydiveApproval | undefined
  const updateApproval = (next: SkydiveApproval | undefined) => {
    if (approval?.sessionId === next?.sessionId && approval?.token === next?.token) return
    approval = next
    for (const notify of approvalListeners) notify()
  }
  innerCtx.slots.inject('shell.overlay', () => innerCtx.slots.register({
    name: 'shell.overlay', id: 'avenlo-skydive-approval', locale: NS,
    inject: () => ({
      ...provideCapsuleActions(),
      hooks: { skydiveApproval: {
        getSnapshot: () => approval,
        subscribe: (notify: () => void) => {
          approvalListeners.add(notify)
          return () => { approvalListeners.delete(notify) }
        },
      } },
    }),
  }, SkydiveApprovalHost))
  const voice = createSkydiveVoiceBridge(innerCtx, channel.activeId)
  const sessions = createSkydiveSessionActions(innerCtx, channel)
  let closing: Promise<void> | undefined
  const stopDetached = (id: string): Promise<void> => {
    if (closing) return closing
    if (channel.activeId() !== id) return Promise.resolve()
    closing = Promise.allSettled([voice.stop(id), sessions.stopTask(id, AbortSignal.timeout(10_000))]).then((results) => {
      if (results.some(item => item.status === 'rejected')) throw new Error('Control session shutdown not confirmed')
      channel.release(id)
    }).finally(() => { closing = undefined })
    return closing
  }
  innerCtx.effect(() => async () => {
    const id = channel.activeId()
    try {
      if (id) await stopDetached(id)
    } finally {
      channel.dispose()
    }
  })
  const provideSkydiveLauncherActions = (): SkydiveLauncherInjected => ({
    getSettings: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.getSettings(signal)),
    setControlEnabled: (enabled, signal) =>
      unwrapObservationRemote(innerCtx.remote.avenloObservation.setControlEnabled(enabled, signal)),
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
    ...pickDefined({
      watchSettings: optionalWatchSettings,
    }),
    revokeAllGlobal: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.revokeAllGlobal(signal)),
    ...sessions,
    watchControlQuestion: (sessionId, notify) => {
      const sync = (): void => {
        const current = channel.activeId()
        if (!current || current !== sessionId) {
          if (approval?.sessionId === sessionId) updateApproval(undefined)
          notify(false)
          return
        }
        const token = resolvePendingR2Token(sessionId)
        const rawPending = uiSessionService?.sessionStatus.getSnapshot().get(current)?.pendingInteraction
        const pending = rawPending !== undefined && !isObservationConsentInteraction(rawPending)
          ? rawPending
          : undefined
        updateApproval(token ? { sessionId: current, token } : undefined)
        notify(Boolean(token || pending))
      }
      const offToken = subscribeR2Token(sessionId, sync)
      const offStatus = uiSessionService?.sessionStatus.subscribe(sync)
      const offOwner = channel.subscribe(sync)
      sync()
      return () => {
        offToken()
        offStatus?.()
        offOwner()
        if (approval?.sessionId === sessionId) updateApproval(undefined)
      }
    },
    prepareControl: async (id, signal) => {
      const oldId = channel.activeId()
      if (oldId) await stopDetached(oldId)
      await channel.prepare(id, signal)
    },
    releaseControl: channel.release,
    detachControl: stopDetached,
    watchPreview: (id, listener) => watchSkydivePreview(innerCtx, id, listener, (notify) => {
      let previous: unknown
      return voice.subscribe((phase) => {
        const session = (innerCtx.get('avenloVoice') as VoiceOwnerView | undefined)?.get?.(id)
        const transcript = phase !== 'error' && phase !== 'idle' && session?.skydiveActive && isPlainRecord(session.snapshot)
          ? session.snapshot.transcript : undefined
        if (previous === transcript) return
        previous = transcript
        if (isPlainRecord(transcript) && typeof transcript.text === 'string'
          && (transcript.role === 'assistant' || transcript.role === 'user')) {
          notify(transcript.text, transcript.role, transcript.final === true)
        } else notify('', 'user', true)
      })
    }, {
      viewing: t('skydiveViewing'), controlling: t('skydiveControlling'),
      preparing: { viewing: t('skydivePreparingView'), controlling: t('skydivePreparingControl') },
    }),
    desktop: desktopBridge(),
    watchAccess: (sessionId, signal) => innerCtx.remote.avenloObservation.watch(sessionId, signal),
    voice,
  })
  const injectSidebarSlot = getOptionalMethod(innerCtx.slots, 'inject')
  const registerSidebarSlot = getOptionalMethod(innerCtx.slots, 'register')
  if (injectSidebarSlot !== undefined && registerSidebarSlot !== undefined) {
    Reflect.apply(injectSidebarSlot, innerCtx.slots, [
      'sidebar.footer.action',
      () => Reflect.apply(registerSidebarSlot, innerCtx.slots, [
        {
          name: 'sidebar.footer.action',
          id: 'avenlo-skydive-launcher',
          order: 10,
          locale: NS,
          inject: provideSkydiveLauncherActions,
        },
        SkydiveLauncher,
      ]),
    ])
  }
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
    const actions: PracticeCapsuleInjected = {
      hooks: { directoryFlow: {
        getSnapshot: () => inner.slots.entries('conversation.session.header.directoryFlow').length > 0,
        subscribe: listener => inner.slots.subscribe('conversation.session.header.directoryFlow', listener),
      } },
      watch: (sessionId, signal) => namespace.watchStatus(sessionId, signal),
      protect: (sessionId, protectedGlobs, allowGlobs, signal) =>
        unwrapObservationRemote(namespace.protect(sessionId, protectedGlobs, allowGlobs, signal)),
      clear: (sessionId, updatedAt, signal) =>
        unwrapObservationRemote(namespace.clear(sessionId, updatedAt, signal)),
      clearDirect: (sessionId, updatedAt, signal) =>
        unwrapObservationRemote(namespace.clearDirect(sessionId, updatedAt, signal)),
      grantAllowPath: (sessionId, pathOrGlob, updatedAt, signal) =>
        unwrapObservationRemote(namespace.grantAllowPath(sessionId, pathOrGlob, updatedAt, signal)),
      ...pickDefined({
        inspectSlots: wrapOptionalRemote(practiceRemote.inspectSlots),
        listProtectedSlots: wrapOptionalRemote(practiceRemote.listProtectedSlots),
        revokeTurnLease: wrapOptionalRemote(practiceRemote.revokeTurnLease),
      }),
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
