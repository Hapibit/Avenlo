/** Browser entry registering the computer observation privacy capsule and unified permission settings page. */
import type { Context } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import practiceRemote from '@deepseek-ai/dsh-avenlo-practice/remote'
import { mountObservationUi, mountPracticeUi } from './mount.ts'

export { inject, mountObservationUi, mountPracticeUi } from './mount.ts'
export { ObservationCapsule } from './ObservationCapsule.tsx'
export type { ObservationCapsuleProps } from './ObservationCapsule.tsx'
export { SkydiveFloatingBar } from './SkydiveFloatingBar.tsx'
export type { SkydiveFloatingBarProps, SkydiveVoicePhase } from './SkydiveFloatingBar.tsx'
export { SkydiveLauncher } from './SkydiveLauncher.tsx'
export type { SkydiveLauncherProps } from './SkydiveLauncher.tsx'
export {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationSettingsPage,
} from './ObservationSettingsPage.tsx'
export type {
  ObservationSettingsPageProps,
  ObservationSettingsSectionOwnerProps,
} from './ObservationSettingsPage.tsx'
export { ObservationSkillsPanel } from './ObservationSkillsPanel.tsx'
export type { ObservationSkillsPanelProps } from './ObservationSkillsPanel.tsx'
export { NS, en, zh } from './locales.ts'
export type { ObservationUiKey } from './locales.ts'
export {
  MAX_PRACTICE_GLOB_BRACE_EXPANSIONS,
  evaluatePracticePathProtection,
  expandPracticeGlobBraces,
  isWindowsPracticeClient,
  matchPracticeGlob,
  normalizePracticeRelativePath,
  previewPracticePathProtection,
} from './practice-path-preview.ts'
export type {
  PracticeClientNavigator,
  PracticePathMatchOptions,
  PracticePathPreviewResult,
  PracticePathVerdict,
} from './practice-path-preview.ts'
export { unwrapObservationRemote } from './remote.ts'
export type {
  ObservationCapsuleInjected,
  ObservationRemoteNamespace,
  ObservationSettingsInjected,
  SkydiveLauncherInjected,
  SkydiveVoiceBridge,
} from './remote.ts'

/**
 * Mount the observation and practice header utilities and settings section for this Client plugin fiber.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(async () => {
    const disposeObservation = await mountObservationUi(ctx, observationRemote)
    try {
      const disposePractice = await mountPracticeUi(ctx, practiceRemote)
      return async () => {
        try { await disposePractice() }
        finally { await disposeObservation() }
      }
    } catch (error) {
      await disposeObservation()
      throw error
    }
  }, 'Avenlo header utilities')
}
