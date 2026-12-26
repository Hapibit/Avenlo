/** Typed shell copy for every shipped language owned by the Electron shell. */

import { en, zh, type DesktopMessages } from './locale-en-zh.ts'
import { ja, es } from './locale-ja-es.ts'
import { fr, de } from './locale-fr-de.ts'
import { ru, pt } from './locale-ru-pt.ts'

export { en, zh, ja, es, fr, de, ru, pt, type DesktopMessages }

const dictionaries = { en, zh, ja, es, fr, de, ru, pt }

/** Locale payload exposed to the Desktop-owned renderer. */
export interface DesktopLocale {
  readonly id: 'en' | 'zh-CN' | 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'
  readonly messages: DesktopMessages
}

/** Resolve Electron's locale to one shipped Desktop dictionary. */
export function resolveDesktopLocale(locale: string): DesktopLocale {
  const primary = locale.toLowerCase().split('-')[0]
  if (primary !== undefined && Object.hasOwn(dictionaries, primary)) {
    const id = primary as keyof typeof dictionaries
    return { id: id === 'zh' ? 'zh-CN' : id, messages: dictionaries[id] }
  }
  return { id: 'en', messages: en }
}

/**
 * Choose a built-in dictionary from the shared preference, then ordered OS languages.
 * @param preference - explicit locale.preference, or null when no language was selected.
 * @param languages - operating-system languages in preference order.
 * @returns the supported dictionary, falling back to English.
 */
export function resolveDesktopStartupLocale(preference: string | null, languages: readonly string[]): DesktopLocale {
  const selected = preference?.toLowerCase()
  if (selected !== undefined && Object.hasOwn(dictionaries, selected)) return resolveDesktopLocale(selected)
  for (const language of languages) {
    const primary = language.toLowerCase().split('-')[0]
    if (primary !== undefined && Object.hasOwn(dictionaries, primary)) return resolveDesktopLocale(primary)
  }
  return resolveDesktopLocale('en')
}

/** Replace named placeholders in one locale-owned message. */
export function formatDesktopMessage(
  message: string,
  values: Readonly<Record<string, string>>,
): string {
  return message.replaceAll(/\{([^{}]+)\}/gu, (placeholder, key: string) => values[key] ?? placeholder)
}

/**
 * Select localized copy for an ordinary downloaded-update confirmation.
 * @param messages - Selected Desktop dictionary.
 * @param version - Prepared update version, including any prerelease suffix.
 * @param platform - Operating system presenting the confirmation.
 * @returns The versioned title and installation guidance.
 */
export function desktopUpdateReadyConfirmation(
  messages: DesktopMessages,
  version: string,
  platform: string,
): { message: string; detail: string } {
  return {
    message: formatDesktopMessage(messages.updateDownloadedTitle, { version }),
    detail: platform === 'win32' ? messages.updateDownloadedDetailWindows : messages.updateDownloadedDetail,
  }
}

/**
 * @param messages - Shell translations shared by both update prompts.
 * @param work - Host inspection result, with sessions taking precedence.
 * @returns The interruption warning, or undefined for the normal restart prompt.
 */
export function desktopUpdateWarning(messages: DesktopMessages, work: 'session' | 'background' | null) {
  if (work === null) return undefined
  if (work === 'background') {
    return { message: messages.updateBackgroundTasks, detail: messages.updateBackgroundTasksDetail, primary: messages.updateContinue }
  }
  return { message: messages.updateActiveTasks, detail: messages.updateActiveTasksDetail, primary: messages.updateStopTasks }
}
