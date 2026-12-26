/** Pure validation, event-parsing, and optimistic view-patching helpers used by `mount.ts`. */
import { isPlainRecord, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetOrganizeUserRules, PetVibePreset, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetExplainReactionInput } from './desktop-bridge-types.ts'
import type { PetPageInjected } from './types.ts'

/** Type guard for supported companion proactive vibe presets. */
export function isPetVibePreset(value: unknown): value is PetVibePreset {
  return value === 'focus-silent'
    || value === 'quiet-companion'
    || value === 'normal-buddy'
    || value === 'chatty-clingy'
}

/** Type guard for structured desktop file-organization user rules. */
export function isOrganizeUserRules(value: unknown): value is PetOrganizeUserRules {
  if (!isPlainRecord(value)) return false
  if (value.excludePatterns !== undefined && !Array.isArray(value.excludePatterns)) return false
  if (value.extensionOverrides !== undefined && !isPlainRecord(value.extensionOverrides)) return false
  if (value.keywordOverrides !== undefined && !Array.isArray(value.keywordOverrides)) return false
  return true
}

function sanitizeExplainText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  let cleaned = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  const normalized = Array.from(cleaned.replace(/\s+/g, ' ').trim()).slice(0, maxChars).join('')
  return normalized.length > 0 ? normalized : undefined
}

/** Parse and sanitize an `avenlo-explain:reaction` CustomEvent payload into a bridge input. */
export function parseExplainReaction(event: Event): PetExplainReactionInput | undefined {
  const raw: unknown = (event as CustomEvent<unknown>).detail
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const kind = record.kind
  if (kind !== 'explored' && kind !== 'aha' && kind !== 'confused') return undefined
  const normalizedTopic = sanitizeExplainText(record.topic, 32)
  if (normalizedTopic === undefined) return undefined
  const normalizedTitle = sanitizeExplainText(record.title, 48)
  const normalizedDetail = sanitizeExplainText(record.detail, 96)
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim().length > 0
    ? record.sessionId.trim()
    : undefined
  const callId = typeof record.callId === 'string' && record.callId.trim().length > 0
    ? record.callId.trim()
    : undefined
  return {
    kind,
    topic: normalizedTopic,
    ...(normalizedTitle === undefined ? {} : { title: normalizedTitle }),
    ...(normalizedDetail === undefined ? {} : { detail: normalizedDetail }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(callId === undefined ? {} : { callId }),
  }
}

type SetProactiveSettingsFn = NonNullable<PetPageInjected['setProactiveSettings']>
type ProactiveSettingsRequest = Parameters<SetProactiveSettingsFn>[0]
type ProactiveSettingsReply = Awaited<ReturnType<SetProactiveSettingsFn>>

/** Apply confirmed proactive/desktop-interaction RPC results onto a cached {@link PetView}. */
export function patchViewProactive(
  view: PetView,
  request: ProactiveSettingsRequest,
  result: ProactiveSettingsReply,
): PetView {
  const prevProactive = view.profile.proactiveChat
  const nextVibe = isPetVibePreset(result.vibePreset)
    ? result.vibePreset
    : request.vibePreset ?? prevProactive?.vibePreset
  const nextEnabled = typeof result.enabled === 'boolean'
    ? result.enabled
    : request.enabled ?? prevProactive?.enabled ?? false
  const nextVoice = typeof result.voiceEnabled === 'boolean'
    ? result.voiceEnabled
    : request.vibePreset === 'focus-silent'
      ? false
      : request.voiceEnabled ?? prevProactive?.voiceEnabled
  const nextVoiceHotkey = typeof result.voiceHotkey === 'string'
    ? result.voiceHotkey
    : request.voiceHotkey ?? prevProactive?.voiceHotkey
  const nextAmbient = typeof result.ambientSightEnabled === 'boolean'
    ? result.ambientSightEnabled
    : request.ambientSightEnabled ?? view.profile.ambientSightEnabled
  const prevDesktop = view.profile.desktopInteraction
  const desktopPatch = pickDefined({
    desktopWatchEnabled: typeof result.desktopWatchEnabled === 'boolean'
      ? result.desktopWatchEnabled
      : request.desktopWatchEnabled ?? prevDesktop?.desktopWatchEnabled,
    warehouseDir: typeof result.warehouseDir === 'string'
      ? result.warehouseDir
      : request.warehouseDir ?? prevDesktop?.warehouseDir,
    organizeRules: isOrganizeUserRules(result.organizeRules)
      ? result.organizeRules
      : request.organizeRules ?? prevDesktop?.organizeRules,
    edgePeekEnabled: typeof result.edgePeekEnabled === 'boolean'
      ? result.edgePeekEnabled
      : request.edgePeekEnabled ?? prevDesktop?.edgePeekEnabled,
    windowSupervisorEnabled: typeof result.windowSupervisorEnabled === 'boolean'
      ? result.windowSupervisorEnabled
      : request.windowSupervisorEnabled ?? prevDesktop?.windowSupervisorEnabled,
  })
  return {
    ...view,
    profile: pickDefined({
      ...view.profile,
      ambientSightEnabled: nextAmbient,
      desktopInteraction: prevDesktop !== undefined || Object.keys(desktopPatch).length > 0
        ? { ...(prevDesktop ?? {}), ...desktopPatch }
        : undefined,
      proactiveChat: pickDefined({
        ...(prevProactive ?? {}),
        enabled: nextEnabled,
        vibePreset: nextVibe ?? 'normal-buddy',
        voiceEnabled: nextVoice,
        voiceHotkey: nextVoiceHotkey,
        dailyMaxTurns: typeof result.dailyMaxTurns === 'number' ? result.dailyMaxTurns : undefined,
        dailyMaxTokens: typeof result.dailyMaxTokens === 'number' ? result.dailyMaxTokens : undefined,
      }),
    }),
  }
}
