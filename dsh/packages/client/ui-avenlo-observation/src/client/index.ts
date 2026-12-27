/** Browser entry registering the Skydive launcher/bar, unified observation settings page, and 12 tool cards. */
import type { Context } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import { mountObservationUi } from './mount.ts'

export { inject, mountObservationUi } from './mount.ts'
export { SkydiveFloatingBar } from './SkydiveFloatingBar.tsx'
export type { SkydiveFloatingBarProps, SkydiveVoicePhase } from './SkydiveFloatingBar.tsx'
export { SkydiveLauncher } from './SkydiveLauncher.tsx'
export type { SkydiveLauncherProps } from './SkydiveLauncher.tsx'
export { createCloudField, mountVoiceCloud } from './voice-cloud.ts'
export {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationNavIcon,
  ObservationSettingsPage,
} from './ObservationSettingsPage.tsx'
export { ObservationStatusCapsule } from './ObservationStatusCapsule.tsx'
export type {
  ObservationStatusCapsuleInjected,
  ObservationStatusCapsuleProps,
} from './ObservationStatusCapsule.tsx'
export type {
  ObservationSettingsPageProps,
  ObservationSettingsSectionOwnerProps,
} from './ObservationSettingsPage.tsx'
export { ObservationSkillsPanel } from './ObservationSkillsPanel.tsx'
export type { ObservationSkillsPanelProps } from './ObservationSkillsPanel.tsx'
export { OBSERVATION_TOOLVIEW_NAMES, ObservationToolView } from './observation-toolviews.tsx'
export type { ObservationToolName, ObservationToolUseDisclosure, ObservationToolViewProps } from './observation-toolviews.tsx'
export { NS, en, zh } from './locales.ts'
export type { ObservationUiKey } from './locales.ts'
export { toolViewEn, toolViewZh } from './observation-toolview-locales.ts'
export type { ObservationToolViewKey } from './observation-toolview-locales.ts'
export { unwrapObservationRemote } from './remote.ts'
export type {
  ObservationSessionActions,
  ObservationRemoteNamespace,
  ObservationSettingsInjected,
  SkydiveLauncherInjected,
  SkydiveVoiceBridge,
} from './remote.ts'

/**
 * Mount the observation header utilities and settings section for this Client plugin fiber.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(async () => {
    const disposeObservation = await mountObservationUi(ctx, observationRemote)
    return async () => {
      await disposeObservation()
    }
  }, 'Avenlo observation utilities')
}
