/** Startup policy for optional Electron shell preferences, independent of the Host. */
import { DesktopSettingsFile, type DesktopUpdatePreferences } from './settings-file.ts'

/** Startup preferences for the Linux tray and optional test-auth popup. */
export interface DesktopSettings {
  readonly linuxTrayEnabled: boolean
  readonly updates: Pick<DesktopUpdatePreferences, 'allowTestAuthPopupWindow'>
}

function emitSettingsWarning(message: string, detail?: unknown): boolean {
  try {
    if (detail === undefined) console.warn(message)
    else console.warn(message, detail)
    return true
  } catch {
    return false
  }
}

/**
 * Initialize the shared document explicitly at startup, then resolve shell preferences independently.
 * @param userData - Electron userData, independent of DSH_HOME.
 * @param defaultChannel - Package default for installations without a saved channel.
 * @returns Resolved startup preferences. The Linux tray defaults on and the test-auth popup defaults off.
 */
export async function readDesktopSettings(userData: string, defaultChannel: 'stable' | 'develop' = 'stable'): Promise<DesktopSettings> {
  const file = new DesktopSettingsFile(userData)
  const initialized = await file.initialize(defaultChannel)
  const writeError = initialized.kind === 'error' && initialized.error.problem.kind === 'write' ? initialized.error : undefined
  const result = writeError ? await file.read() : initialized
  if (writeError) {
    emitSettingsWarning(`desktop settings: initialization failed for ${file.path}, will recheck on next startup`, writeError)
  }
  const preference = result.kind === 'ready' ? result.fields.allowTestAuthPopupWindow : undefined
  const tray = result.kind === 'ready' ? result.fields.linuxTrayEnabled : undefined
  if (tray?.kind === 'invalid') {
    emitSettingsWarning(`desktop settings: ${file.path}: linuxTrayEnabled must be a boolean`)
  }
  const linuxTrayEnabled = tray?.kind === 'valid' ? tray.value : true
  if (preference?.kind === 'valid') return { linuxTrayEnabled, updates: { allowTestAuthPopupWindow: preference.value } }
  const error = result.kind === 'error' ? result.error : preference?.kind === 'invalid' ? preference.error : undefined
  if (error) {
    emitSettingsWarning(`desktop settings: ${file.path}: using defaults because settings could not be loaded`, error)
  }
  return { linuxTrayEnabled, updates: { allowTestAuthPopupWindow: false } }
}
