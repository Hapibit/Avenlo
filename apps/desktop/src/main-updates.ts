/** Update prompts, channel switching, settings-error recovery, and mandatory policy authentication for Electron main. */

import type { DesktopChannelChangeResult, DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import type { DesktopUpdateState } from './ipc.ts'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import type { DesktopMandatoryUpdatePolicy, DesktopPolicyState } from './mandatory-update-policy.ts'
import type { DesktopMandatoryUpdateWindow } from './mandatory-update-window.ts'
import type { DesktopPolicyTestAuth } from './policy-test-auth.ts'
import { isDesktopUpdateChannel } from './settings-file.ts'
import { desktopErrorState } from './startup-error.ts'
import { channelSaveFailure, configurationFailure, configurationMessage } from './update-configuration.ts'
import type { DesktopUpdateCoordinator } from './update-coordinator.ts'
import type { DesktopUpdateDialog, UpdateDialogOptions } from './update-dialog.ts'
import type { DesktopUpdateJournal } from './update-journal.ts'
import { desktopUpdateErrorSummary } from './update-presentation.ts'
import type { DesktopUpdateSchedule } from './update-schedule.ts'
import type { DesktopUpdateConfigVersion, DesktopUpdateSettings } from './update-settings.ts'

/** Dependencies injected from the Electron main process into the update orchestrator. */
export interface MainUpdateOrchestratorDeps {
  readonly getUpdates: () => DesktopUpdateCoordinator
  readonly getUpdateSchedule: () => DesktopUpdateSchedule
  readonly getDownloadUpdate: () => (version: string, revision?: number) => Promise<DesktopUpdateState>
  readonly channelSettings: DesktopUpdateSettings
  readonly updateDialog: DesktopUpdateDialog
  readonly ordinaryDialogs: Set<AbortController>
  readonly ordinaryMessageBox: (options: UpdateDialogOptions, parent?: BrowserWindow) => Promise<Electron.MessageBoxReturnValue>
  readonly updateJournal: DesktopUpdateJournal | undefined
  readonly allowTestAuthPopupWindow: boolean
  readonly getLocale: () => DesktopLocale
  readonly isMandatory: () => boolean
  readonly isQuitting: () => boolean
  readonly getDialogWindow: () => BrowserWindow | undefined
  readonly getMandatoryPolicy: () => DesktopMandatoryUpdatePolicy | undefined
  readonly getMandatoryUI: () => DesktopMandatoryUpdateWindow | undefined
  readonly getPolicyAuth: () => DesktopPolicyTestAuth | undefined
  readonly getChannelState: () => DesktopChannelState | undefined
  readonly setChannelState: (state: DesktopChannelState) => void
  readonly publishChannel: (state: DesktopChannelState) => DesktopChannelState
  readonly setConfigVersion: (version: DesktopUpdateConfigVersion) => void
}

/** Update prompt, channel selection, and policy-auth controls exposed to Electron main. */
export interface MainUpdateOrchestrator {
  readonly showUpdateFailure: (state: DesktopUpdateState) => Promise<void>
  readonly changeChannel: (channel: unknown, unlock: boolean) => Promise<DesktopChannelChangeResult>
  readonly showConfigurationError: () => Promise<void>
  readonly openUpdatePrompt: (manual?: boolean) => Promise<void>
  readonly checkPolicyManually: (authentication?: 'immediate' | 'deferred') => Promise<DesktopPolicyState | undefined>
  readonly queuePolicyAuthentication: () => void
  readonly clearPolicyAuthenticationQueued: () => void
}

/** Create the update prompt, channel-change, and mandatory-policy auth orchestrator. */
export function createMainUpdateOrchestrator(deps: MainUpdateOrchestratorDeps): MainUpdateOrchestrator {
  const updateErrors = new WeakMap<DesktopUpdateState, Promise<void>>()
  let channelRequests = 0
  let configurationPrompt: Promise<void> | undefined
  let promptOperation: Promise<void> | undefined
  let policyAuthenticationQueued = false
  let authenticationOperation: Promise<DesktopPolicyState | undefined> | undefined

  const showUpdateFailure = (state: DesktopUpdateState): Promise<void> => {
    if (state.phase !== 'error') return Promise.resolve()
    if (deps.isMandatory()) { deps.getMandatoryUI()?.sync(); return Promise.resolve() }
    let shown = updateErrors.get(state)
    if (shown === undefined) {
      const locale = deps.getLocale()
      shown = deps.ordinaryMessageBox({
        type: 'error',
        title: locale.messages.updateFailedTitle,
        message: desktopUpdateErrorSummary(state, locale.messages),
        technicalDetails: state.technicalDetails ?? state.message ?? '',
      }).then(() => {})
      updateErrors.set(state, shown)
    }
    return shown
  }

  const changeChannel = async (channel: unknown, unlock: boolean): Promise<DesktopChannelChangeResult> => {
    const initialChannelState = deps.getChannelState()
    if (!isDesktopUpdateChannel(channel)) throw new Error('desktop update: unsupported channel')
    if (initialChannelState === undefined) throw new Error('desktop update: settings are not initialized')
    if (channel === 'nightly' && !initialChannelState.unlocked && !unlock) {
      throw new Error('desktop update: nightly requires explicit confirmation')
    }
    const updates = deps.getUpdates()
    channelRequests++
    deps.publishChannel({ ...initialChannelState, changing: true })
    try {
      const kind = await updates.switchChannel(channel, async () => {
        try {
          const currentState = deps.getChannelState()
          const unlocked = currentState?.unlocked === true || unlock
          await deps.channelSettings.save(channel, unlocked)
          deps.setConfigVersion('1')
          if (currentState !== undefined) deps.setChannelState({ ...currentState, unlocked })
        } catch (error) {
          if (channelSaveFailure(error) === 'uncertain') {
            deps.setConfigVersion('0')
            updates.suspendConfiguration('desktop update: settings save outcome is unknown')
            deps.publishChannel({
              channel: updates.selectedChannel,
              unlocked: deps.getChannelState()?.unlocked ?? false,
              changing: true,
              error: 'read',
            })
          }
          throw error
        }
      })
      if (kind === 'applied') {
        void deps.getMandatoryPolicy()?.check('channel-change', true).catch((error: unknown) => { console.error(error) })
      }
      const currentState = deps.getChannelState() ?? initialChannelState
      return {
        kind,
        state: deps.publishChannel({
          channel: updates.selectedChannel,
          unlocked: currentState.unlocked,
          changing: --channelRequests > 0,
        }),
      }
    } catch (error) {
      console.error('desktop update: channel change failed', error)
      const currentState = deps.getChannelState() ?? initialChannelState
      const state = deps.publishChannel({
        ...currentState,
        changing: --channelRequests > 0,
        ...(updates.configurationFailure === 'cleanup' ? { error: 'cleanup' as const } : {}),
      })
      return { kind: 'failed', state, reason: channelSaveFailure(error) }
    }
  }

  const showConfigurationError = (): Promise<void> => {
    configurationPrompt ??= Promise.resolve().then(async () => {
      const updates = deps.getUpdates()
      while (deps.getChannelState()?.error !== undefined) {
        const errorCode = deps.getChannelState()?.error
        if (errorCode === undefined) return
        const locale = deps.getLocale()
        const result = await deps.ordinaryMessageBox({
          type: 'error',
          title: locale.messages.updateFailedTitle,
          message: configurationMessage(errorCode, locale.messages),
          detail: deps.channelSettings.path,
          buttons: [locale.messages.updateReloadSettings, locale.messages.updateShowSettingsFile, locale.messages.updateClose],
          defaultId: 0,
          cancelId: 2,
          keepOpenAction: { index: 1, run: () => { shell.showItemInFolder(deps.channelSettings.path) } },
          action: {
            index: 0,
            run: async () => {
              const current = deps.getChannelState()
              if (channelRequests > 0 || current === undefined) return false
              channelRequests++
              deps.publishChannel({ ...current, changing: true })
              try {
                const loaded = await deps.channelSettings.load()
                if (loaded.kind === 'error') {
                  deps.setConfigVersion('0')
                  deps.publishChannel({ ...current, changing: true, error: configurationFailure(loaded.error) })
                  return false
                }
                deps.setConfigVersion(loaded.configVersion)
                deps.setChannelState({ ...current, unlocked: loaded.unlocked })
                await updates.switchChannel(loaded.channel, async () => {})
                deps.publishChannel({
                  channel: updates.selectedChannel,
                  unlocked: loaded.unlocked,
                  changing: true,
                })
                return true
              } catch (error) {
                console.error('desktop update: settings reload failed', error)
                const latest = deps.getChannelState() ?? current
                deps.publishChannel({
                  ...latest,
                  ...(updates.configurationFailure === 'cleanup' ? { error: 'cleanup' as const } : {}),
                })
                return false
              } finally {
                const latest = deps.getChannelState() ?? current
                deps.publishChannel({ ...latest, changing: --channelRequests > 0 })
              }
            },
          },
        }, deps.getMandatoryUI()?.confirmationWindow ?? deps.getDialogWindow())
        if (result.response !== 0) return
      }
    }).finally(() => { configurationPrompt = undefined })
    return configurationPrompt
  }

  const runPolicyAuthentication = async (): Promise<DesktopPolicyState | undefined> => {
    const policyAuth = deps.getPolicyAuth()
    const mandatoryPolicy = deps.getMandatoryPolicy()
    if (!deps.allowTestAuthPopupWindow || policyAuth === undefined || mandatoryPolicy === undefined || deps.isQuitting()) {
      return undefined
    }
    const parent = deps.getMandatoryUI()?.confirmationWindow ?? deps.getDialogWindow()
    if (parent === undefined) return undefined
    const locale = deps.getLocale()
    const consent = await deps.updateDialog.show(parent, {
      type: 'info',
      title: locale.messages.policyLoginTitle,
      message: locale.messages.policyLoginRequired,
      buttons: [locale.messages.policyLogin, locale.messages.later],
      cancelId: 1,
    })
    if (consent.response !== 0 || deps.isQuitting()) return undefined
    const outcome = await policyAuth.login()
    if (deps.isQuitting() || outcome === 'cancelled') return undefined
    if (outcome === 'failed') {
      await deps.updateDialog.show(parent, {
        type: 'error',
        title: locale.messages.policyLoginTitle,
        message: locale.messages.policyLoginFailed,
        buttons: [locale.messages.updateAcknowledge],
        cancelId: 0,
      })
      return undefined
    }
    // Drain a pre-login request before asking the server to evaluate the new cookies.
    await mandatoryPolicy.check('login-return')
    if (deps.isQuitting()) return undefined
    return mandatoryPolicy.check('login-return', true)
  }

  const authenticatePolicy = (): Promise<DesktopPolicyState | undefined> => {
    if (authenticationOperation !== undefined) {
      deps.getPolicyAuth()?.focus()
      deps.updateDialog.focus()
    }
    authenticationOperation ??= runPolicyAuthentication().finally(() => { authenticationOperation = undefined })
    return authenticationOperation
  }

  const flushQueuedPolicyAuthentication = (): void => {
    if (!policyAuthenticationQueued || promptOperation !== undefined || authenticationOperation !== undefined
      || deps.isMandatory() || deps.isQuitting()) return
    policyAuthenticationQueued = false
    void authenticatePolicy().catch((error: unknown) => { console.error(error) })
  }

  const queuePolicyAuthentication = (): void => {
    if (!deps.allowTestAuthPopupWindow) return
    if (authenticationOperation !== undefined) {
      deps.getPolicyAuth()?.focus()
      deps.updateDialog.focus()
      return
    }
    policyAuthenticationQueued = true
    flushQueuedPolicyAuthentication()
  }

  const checkPolicyManually = async (
    authentication: 'immediate' | 'deferred' = 'immediate',
  ): Promise<DesktopPolicyState | undefined> => {
    if (authenticationOperation !== undefined) return authenticatePolicy()
    const policy = await deps.getMandatoryPolicy()?.check('manual', true)
    if (policy?.error !== 'authentication-required' || !deps.allowTestAuthPopupWindow) return policy
    if (authentication === 'immediate') return authenticatePolicy()
    queuePolicyAuthentication()
    return policy
  }

  /** Present check results only while their captured channel revision remains current. */
  const openUpdatePrompt = (manual = false): Promise<void> => {
    if (deps.getChannelState()?.error !== undefined) {
      return showConfigurationError()
    }
    if (authenticationOperation !== undefined) {
      deps.getPolicyAuth()?.focus()
      deps.updateDialog.focus()
    }
    const updates = deps.getUpdates()
    const updateSchedule = deps.getUpdateSchedule()
    if (!deps.isMandatory() && (updates.state.phase === 'downloading' || updates.state.phase === 'verifying')) {
      if (deps.updateDialog.isOpen) {
        deps.updateDialog.focus()
        return Promise.resolve()
      }
      const locale = deps.getLocale()
      const options = {
        type: 'info' as const,
        title: locale.messages.updateCheckTitle,
        message: updates.state.phase === 'downloading' ? locale.messages.updateDownloadInProgress : locale.messages.updateVerifying,
        detail: updates.state.phase === 'downloading' ? locale.messages.updateDownloadDetail : '',
        buttons: [locale.messages.updateClose],
        cancelId: 0,
      }
      return deps.ordinaryMessageBox(options).then(() => {}).catch(async (error: unknown) => {
        console.error(error)
        try { await dialog.showMessageBox(options) }
        catch (nativeError) { console.error(nativeError) }
      })
    }
    let failedOperation: 'check' | 'download' | 'install' = 'check'
    promptOperation ??= Promise.resolve().then(async () => {
      if (manual) deps.updateJournal?.action('check-requested')
      const joinedPolicyAuthentication = authenticationOperation !== undefined
      if (joinedPolicyAuthentication) await authenticatePolicy()
      if (deps.isMandatory()) {
        deps.getMandatoryUI()?.focus()
        if (manual) await Promise.all([checkPolicyManually(), updateSchedule.check(true)])
        return
      }
      let controller: AbortController | undefined
      let progress: Promise<unknown> | undefined
      try {
        let state = updates.state
        const revision = updates.revision
        if (manual || state.phase === 'idle' || (state.phase === 'error' && state.failedOperation === 'check')) {
          controller = new AbortController()
          deps.ordinaryDialogs.add(controller)
          const parent = deps.getDialogWindow()
          const locale = deps.getLocale()
          progress = parent === undefined ? Promise.resolve() : deps.updateDialog.show(parent, {
            type: 'info',
            title: locale.messages.updateCheckTitle,
            message: locale.messages.updateChecking,
            buttons: [locale.messages.later],
            cancelId: 0,
            signal: controller.signal,
          })
          if (!joinedPolicyAuthentication) {
            void checkPolicyManually('deferred').catch((error: unknown) => { console.error(error) })
          }
          state = await updateSchedule.check(true)
        }
        if (revision !== updates.revision) return
        if (deps.isMandatory()) { deps.getMandatoryUI()?.focus(); return }
        if (state.phase === 'error' && state.failedOperation === 'check') { await showUpdateFailure(state); return }
        const locale = deps.getLocale()
        if (state.phase === 'idle') {
          await deps.ordinaryMessageBox({
            type: 'info',
            title: locale.messages.updateCheckTitle,
            message: locale.messages.updateCurrent,
            detail: formatDesktopMessage(locale.messages.updateCurrentDetail, { version: app.getVersion() }),
          })
          return
        }
        if (state.phase === 'ready' || (state.phase === 'error' && state.failedOperation === 'install')) {
          if (state.version !== undefined) {
            failedOperation = 'install'
            await showUpdateFailure(await updates.install(state.version, revision))
          }
          return
        }
        if (state.phase !== 'available' && !(state.phase === 'error' && state.failedOperation === 'download')) return
        if (manual) {
          const result = await deps.ordinaryMessageBox({
            title: locale.messages.updateCheckTitle,
            message: formatDesktopMessage(locale.messages.updateAvailable, { version: state.version ?? '' }),
            detail: locale.messages.updateDetail,
            buttons: [locale.messages.updateDownload],
            cancelId: 1,
          })
          if (result.response !== 0) return
        }
        if (!deps.isMandatory() && state.version !== undefined) {
          controller?.abort()
          failedOperation = 'download'
          await showUpdateFailure(await deps.getDownloadUpdate()(state.version, revision))
        }
      } finally {
        controller?.abort()
        if (controller !== undefined) deps.ordinaryDialogs.delete(controller)
        await progress
      }
    }).catch((error: unknown) => showUpdateFailure({
      phase: 'error',
      failedOperation,
      message: desktopErrorState(error).message,
    }))
      .finally(() => { promptOperation = undefined; flushQueuedPolicyAuthentication() })
    return promptOperation
  }

  return {
    showUpdateFailure,
    changeChannel,
    showConfigurationError,
    openUpdatePrompt,
    checkPolicyManually,
    queuePolicyAuthentication,
    clearPolicyAuthenticationQueued(): void { policyAuthenticationQueued = false },
  }
}
