/** Cordis mount lifecycle for the computer observation privacy capsule and unified settings page. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-observation/remote'
import type {} from '@deepseek-ai/dsh-avenlo-practice/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { en, NS, zh } from './locales.ts'
import type { ObservationUiKey } from './locales.ts'
import { ObservationCapsule } from './ObservationCapsule.tsx'
import {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationSettingsPage,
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

function registerObservationUi(innerCtx: Context): void {
  innerCtx.effect(() => innerCtx.locale.register(NS, { zh, en }), 'avenlo-observation: dictionaries')
  const t = innerCtx.locale.bind(NS)
  const setAmbientEnabled: NonNullable<ObservationCapsuleInjected['setAmbientEnabled']> = (enabled, signal) =>
    unwrapObservationRemote(innerCtx.remote.avenloObservation.setAmbientEnabled(enabled, signal))
  const provideCapsuleActions = (): ObservationCapsuleInjected => ({
    status: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.status(sessionId, signal)),
    watch: (sessionId, signal) => innerCtx.remote.avenloObservation.watch(sessionId, signal),
    revoke: (sessionId, signal) => unwrapObservationRemote(innerCtx.remote.avenloObservation.revoke(sessionId, signal)),
    setAmbientEnabled,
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

  const observationRemote: Partial<typeof innerCtx.remote.avenloObservation> = innerCtx.remote.avenloObservation
  const watchSettings = observationRemote.watchSettings
  const provideSettingsActions = (): ObservationSettingsInjected => ({
    getSettings: signal => unwrapObservationRemote(innerCtx.remote.avenloObservation.getSettings(signal)),
    ...(typeof watchSettings === 'function'
      ? { watchSettings: signal => watchSettings(signal) }
      : {}),
    setControlEnabled: (enabled, signal) =>
      unwrapObservationRemote(innerCtx.remote.avenloObservation.setControlEnabled(enabled, signal)),
    setAmbientEnabled,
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
