/** Cordis mount lifecycle for the voice desktop launcher/bar, unified computer-control settings page, and 12 tool cards. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-observation/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  getOptionalMethod,
  isPlainRecord,
  pickDefined,
  registerAvenloToolViews,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { en, NS, zh } from './locales.ts'
import type { ObservationUiKey } from './locales.ts'
import {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationNavIcon,
  ObservationSettingsPage,
  type ObservationSettingsExtendedCallbacks,
} from './ObservationSettingsPage.tsx'
import {
  ObservationStatusCapsule,
  type ObservationStatusCapsuleInjected,
} from './ObservationStatusCapsule.tsx'
import { unwrapObservationRemote } from './remote.ts'
import type {
  ObservationSessionActions,
  ObservationSettingsInjected,
  SkydiveLauncherInjected,
  SkydiveVoiceBridge,
} from './remote.ts'
import { SkydiveLauncher } from './SkydiveLauncher.tsx'
import { OBSERVATION_TOOLVIEW_NAMES, ObservationToolView } from './observation-toolviews.tsx'
import { desktopBridge } from './skydive-desktop.ts'
import { createControlChannel, createSkydiveSessionActions } from './skydive-session.ts'
import { createSkydiveVoicePreviewSource, watchSkydivePreview } from './skydive-preview.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Computer observation, Skydive voice control, tool card, and settings page copy. */
    avenloObservation: ObservationUiKey
  }
}

/** Required client services injected before mounting `remote.avenloObservation`. */
export const inject = ['remote', 'slots', 'locale']

/**
 * Mount the `avenloObservation` Remote descriptor, inject `remote.avenloObservation`,
 * and register the Skydive launcher, the `avenlo-observation` settings section, and observation tool cards.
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
    const ui = ctx.inject(['remote:avenloObservation'], registerObservationUi)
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

const SILENT_SKYDIVE_CONSENT_QUESTION_IDS = new Set([
  'avenlo-observe-consent',
  'avenlo-control-consent',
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
      isPlainRecord(item) && typeof item.id === 'string' && SILENT_SKYDIVE_CONSENT_QUESTION_IDS.has(item.id),
  )
}

function wrapOptionalRemote<Args extends unknown[], R>(
  fn: ((...args: Args) => Promise<RemoteResult<R>>) | undefined,
): ((...args: Args) => Promise<R>) | undefined {
  return typeof fn === 'function' ? (...args) => unwrapObservationRemote(fn(...args)) : undefined
}

interface LegacySessionStatusObservable {
  getSnapshot(): ReadonlyMap<SessionId, { readonly pendingInteraction?: unknown }>
  subscribe(listener: () => void): () => void
}

function readPendingInteractionFromUiSession(uiSession: unknown, sessionId: string): unknown {
  if (typeof uiSession !== 'object' || uiSession === null) return undefined
  const pendingObs = Reflect.get(uiSession, 'pendingInteractions') as { getSnapshot?(): ReadonlyMap<SessionId, unknown> } | undefined
  if (typeof pendingObs?.getSnapshot === 'function') {
    return pendingObs.getSnapshot().get(sessionId as SessionId)
  }
  const legacyObs = Reflect.get(uiSession, 'sessionStatus') as LegacySessionStatusObservable | undefined
  if (typeof legacyObs?.getSnapshot === 'function') {
    return legacyObs.getSnapshot().get(sessionId as SessionId)?.pendingInteraction
  }
  return undefined
}

function subscribePendingInteractionsFromUiSession(uiSession: unknown, listener: () => void): (() => void) | undefined {
  if (typeof uiSession !== 'object' || uiSession === null) return undefined
  const pendingObs = Reflect.get(uiSession, 'pendingInteractions') as { subscribe?(fn: () => void): () => void } | undefined
  if (typeof pendingObs?.subscribe === 'function') return pendingObs.subscribe(listener)
  const legacyObs = Reflect.get(uiSession, 'sessionStatus') as LegacySessionStatusObservable | undefined
  if (typeof legacyObs?.subscribe === 'function') return legacyObs.subscribe(listener)
  return undefined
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
    if (session === undefined) return undefined
    const snap = isPlainRecord(session.snapshot) ? session.snapshot : undefined
    const phase = typeof snap?.phase === 'string' ? snap.phase : 'idle'
    if (phase !== 'idle') return session.callOwner && session.callOwner !== 'skydive' ? undefined : session
    const errorOwner = typeof snap?.errorOwner === 'string' ? snap.errorOwner : undefined
    if (errorOwner !== undefined) return errorOwner === 'skydive' ? session : undefined
    return session.callOwner && session.callOwner !== 'skydive' ? undefined : session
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
  const setAmbientEnabled: NonNullable<ObservationSessionActions['setAmbientEnabled']> = (enabled, signal) =>
    unwrapObservationRemote(innerCtx.remote.avenloObservation.setAmbientEnabled(enabled, signal))
  const observationRemote: Partial<typeof innerCtx.remote.avenloObservation> = innerCtx.remote.avenloObservation
  const watchSettings = observationRemote.watchSettings
  const setFeatureSettings = observationRemote.setFeatureSettings

  const channel = createControlChannel(innerCtx)
  const removeSource = innerCtx.reflect.provide('avenloSkydiveSession', {
    getSnapshot: channel.activeId, subscribe: (listener: () => void) => channel.subscribe(listener),
  })
  innerCtx.effect(() => removeSource, 'avenlo-observation: control question owner')
  const uiSessionService = innerCtx.get('uiSession')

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
          return next()
        })
      } catch (error) {
        console.warn('[ui-avenlo-observation] failed to register skydive consent guard:', error)
        return () => {}
      }
    }, 'avenlo-observation: skydive-consent-guard')
  }

  const optionalWatchSettings: ObservationSettingsInjected['watchSettings'] =
    typeof watchSettings === 'function' ? signal => watchSettings(signal) : undefined
  const optionalSetFeatureSettings: ObservationSettingsExtendedCallbacks['setFeatureSettings'] =
    typeof setFeatureSettings === 'function'
      ? (patch, signal) => unwrapObservationRemote(setFeatureSettings(patch, signal))
      : undefined
  const optionalListDesktopSkills = wrapOptionalRemote(observationRemote.listDesktopSkills)
  const optionalGetDesktopSkill = wrapOptionalRemote(observationRemote.getDesktopSkill)
  const optionalDeleteDesktopSkill = wrapOptionalRemote(observationRemote.deleteDesktopSkill)

  const provideStatusCapsuleActions = (): ObservationStatusCapsuleInjected => ({
    status: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.status(sessionId, signal)),
    watch: (sessionId, signal) => innerCtx.remote.avenloObservation.watch(sessionId, signal),
    revoke: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.revoke(sessionId, signal)),
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
  })
  innerCtx.slots.inject('conversation.session.header.utilities', () =>
    innerCtx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'avenlo-observation-status',
        order: -12,
        locale: NS,
        inject: provideStatusCapsuleActions,
      },
      ObservationStatusCapsule,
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
  const injectSectionIcon = getOptionalMethod(innerCtx.slots, 'inject')
  const registerSectionIcon = getOptionalMethod(innerCtx.slots, 'register')
  if (injectSectionIcon !== undefined && registerSectionIcon !== undefined) {
    Reflect.apply(injectSectionIcon, innerCtx.slots, [
      'settings.section.icon',
      () => Reflect.apply(registerSectionIcon, innerCtx.slots, [
        { name: 'settings.section.icon', id: OBSERVATION_SETTINGS_SECTION_ID },
        ObservationNavIcon,
      ]),
    ])
  }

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
  const watchDarkTheme = (listener: (dark: boolean) => void): (() => void) => {
    const themeService = innerCtx.get('theme') as {
      getSnapshot?(): { readonly active?: { readonly colorScheme?: string } }
      subscribe?(fn: () => void): () => void
    } | undefined
    if (themeService?.getSnapshot === undefined || themeService.subscribe === undefined) {
      return () => {}
    }
    const publishTheme = (): void => {
      listener(themeService.getSnapshot?.().active?.colorScheme === 'dark')
    }
    publishTheme()
    return themeService.subscribe(publishTheme)
  }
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
          notify(false)
          return
        }
        const rawPending = readPendingInteractionFromUiSession(uiSessionService, current)
        const pending = rawPending !== undefined && !isObservationConsentInteraction(rawPending)
          ? rawPending
          : undefined
        notify(Boolean(pending))
      }
      const offStatus = subscribePendingInteractionsFromUiSession(uiSessionService, sync)
      const offOwner = channel.subscribe(sync)
      sync()
      return () => {
        offStatus?.()
        offOwner()
      }
    },
    prepareControl: async (id, signal) => {
      const oldId = channel.activeId()
      if (oldId) await stopDetached(oldId)
      await channel.prepare(id, signal)
    },
    releaseControl: channel.release,
    detachControl: stopDetached,
    watchPreview: (id, listener) => watchSkydivePreview(innerCtx, id, listener, createSkydiveVoicePreviewSource(
      voice.subscribe,
      () => (innerCtx.get('avenloVoice') as VoiceOwnerView | undefined)?.get?.(id),
    ), {
      viewing: t('skydiveViewing'), controlling: t('skydiveControlling'),
      preparing: { viewing: t('skydivePreparingView'), controlling: t('skydivePreparingControl') },
    }),
    desktop: desktopBridge(),
    watchDarkTheme,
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
  registerAvenloToolViews(
    innerCtx.slots,
    NS,
    OBSERVATION_TOOLVIEW_NAMES.map(key => ({ key, component: ObservationToolView })),
  )
}
