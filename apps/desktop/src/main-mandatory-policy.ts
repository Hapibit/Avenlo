/** Mandatory update policy, policy test-auth, and blocking overlay window setup for Electron main. */

import type { DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { fileURLToPath } from 'node:url'
import { app, type BrowserWindow } from 'electron'
import { desktopClientMetadata } from './client-metadata.ts'
import type { DesktopUpdateState } from './ipc.ts'
import type { DesktopLocale } from './locale.ts'
import { DesktopMandatoryUpdatePolicy, resolveDesktopPolicyConfig } from './mandatory-update-policy.ts'
import { DesktopMandatoryUpdateWindow } from './mandatory-update-window.ts'
import { DesktopPolicyTestAuth } from './policy-test-auth.ts'
import type { DesktopUpdateCoordinator } from './update-coordinator.ts'
import type { DesktopUpdateDialog } from './update-dialog.ts'
import type { DesktopUpdateJournal } from './update-journal.ts'
import type { DesktopUpdateOverlays } from './update-overlay.ts'
import type { DesktopUpdateSchedule } from './update-schedule.ts'

/** Dependencies injected into the mandatory update policy installer. */
export interface MainMandatoryPolicyDeps {
  readonly manifest: unknown
  readonly autoUpdateEnabled: boolean
  readonly getLocale: () => DesktopLocale
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly getDialogWindow: () => BrowserWindow | undefined
  readonly isQuitting: () => boolean
  readonly updates: DesktopUpdateCoordinator
  readonly updateSchedule: DesktopUpdateSchedule
  readonly updateOverlays: DesktopUpdateOverlays
  readonly updateDialog: DesktopUpdateDialog
  readonly updateJournal: DesktopUpdateJournal | undefined
  readonly ordinaryDialogs: Set<AbortController>
  readonly readBundledDshVersion: () => string
  readonly suspendSkydive: () => void
  readonly refreshApplicationMenu: () => void
  readonly getChannelState: () => DesktopChannelState | undefined
  readonly showConfigurationError: () => Promise<void>
  readonly checkPolicyManually: () => Promise<unknown>
  readonly downloadUpdate: (version: string, revision?: number) => Promise<DesktopUpdateState>
  readonly queuePolicyAuthentication: () => void
  readonly clearPolicyAuthenticationQueued: () => void
}

/** Optional mandatory-update policy handles created when policy config is present. */
export interface MainMandatoryPolicyHandles {
  readonly mandatoryPolicy: DesktopMandatoryUpdatePolicy | undefined
  readonly mandatoryUI: DesktopMandatoryUpdateWindow | undefined
  readonly policyAuth: DesktopPolicyTestAuth | undefined
}

/** Resolve and initialize mandatory update policy, optional test-auth helper, and blocking overlay window. */
export function installMainMandatoryPolicy(deps: MainMandatoryPolicyDeps): MainMandatoryPolicyHandles {
  if (!deps.autoUpdateEnabled) {
    return { mandatoryPolicy: undefined, mandatoryUI: undefined, policyAuth: undefined }
  }
  if (typeof deps.manifest !== 'object' || deps.manifest === null) {
    throw new Error('desktop policy: invalid application manifest')
  }
  const developmentPolicy = app.isPackaged ? undefined : process.env.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG
  const policyInput: unknown = app.isPackaged
    ? ('dshMandatoryUpdatePolicy' in deps.manifest ? deps.manifest.dshMandatoryUpdatePolicy : undefined)
    : developmentPolicy === undefined ? undefined : JSON.parse(developmentPolicy)
  const policyConfig = resolveDesktopPolicyConfig(policyInput, !app.isPackaged)
  if (policyConfig === undefined) {
    return { mandatoryPolicy: undefined, mandatoryUI: undefined, policyAuth: undefined }
  }

  const mandatoryUIRef: { current?: DesktopMandatoryUpdateWindow } = {}
  let policyAuth: DesktopPolicyTestAuth | undefined
  if (policyConfig.authentication === 'feishu-test') {
    policyAuth = new DesktopPolicyTestAuth(
      policyConfig.origin,
      policyConfig.allowedAuthOrigins,
      deps.getLocale(),
      () => mandatoryUIRef.current?.confirmationWindow ?? deps.getDialogWindow(),
      (event) => {
        console.info(`desktop policy authentication: ${event}`)
        deps.updateJournal?.action(`policy-login-${event}`)
      },
    )
  }
  if ((process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux')
    || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw new Error('desktop policy: unsupported platform')
  }

  let wasBlocking = false
  const mandatoryPolicy = new DesktopMandatoryUpdatePolicy(
    policyConfig,
    {
      platform: process.platform,
      arch: process.arch,
      get channel() { return deps.updates.selectedChannel },
      bundledDshVersion: deps.readBundledDshVersion(),
    },
    (state) => {
      if (state.error !== 'authentication-required') deps.clearPolicyAuthenticationQueued()
      if (state.blocking) {
        if (!wasBlocking) deps.suspendSkydive()
        for (const controller of deps.ordinaryDialogs) controller.abort()
        if (!wasBlocking) deps.updateDialog.cancel()
      }
      mandatoryUIRef.current?.sync()
      if (state.blocking && !wasBlocking) {
        void deps.updateSchedule.check(false, true).catch((error: unknown) => { console.error(error) })
      }
      if (state.blocking !== wasBlocking) {
        wasBlocking = state.blocking
        deps.refreshApplicationMenu()
      }
    },
    policyAuth?.request ?? ((input, init) => fetch(input, init)),
    () => desktopClientMetadata(deps.getLocale().id),
  )

  const mandatoryUI = new DesktopMandatoryUpdateWindow({
    overlays: deps.updateOverlays,
    preload: fileURLToPath(new URL('./preload-mandatory.cjs', import.meta.url)),
    locale: deps.getLocale(),
    allowedPageOrigins: policyConfig.allowedPageOrigins,
    parent: deps.getMainWindow,
    policy: () => mandatoryPolicy.state,
    update: () => deps.updates.state,
    refresh: async () => {
      if (deps.getChannelState()?.error !== undefined) await deps.showConfigurationError()
      if (deps.getChannelState()?.error === undefined) {
        await Promise.all([deps.checkPolicyManually(), deps.updateSchedule.check(true)])
      }
    },
    download: deps.downloadUpdate,
    install: version => deps.updates.install(version),
  })
  mandatoryUIRef.current = mandatoryUI

  void mandatoryPolicy.check('launch').then((state) => {
    if (app.isPackaged && state.error === 'authentication-required' && !deps.isQuitting()) {
      deps.queuePolicyAuthentication()
    }
  }).catch((error: unknown) => { console.error(error) })

  return { mandatoryPolicy, mandatoryUI, policyAuth }
}
