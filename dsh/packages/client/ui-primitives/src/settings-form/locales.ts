/** English fallback feedback copy for SettingsForm when callers omit `labels.saved`. */
export const en = {
  saved: 'Saved',
} as const

/** Chinese fallback feedback copy for SettingsForm when callers omit `labels.saved`. */
export const zh = {
  saved: '已保存',
} as const

/**
 * Pick the fallback saved-confirmation copy matching the language of the caller's labels.
 * @param saveLabel - caller-supplied localized Save button label.
 * @param savingLabel - caller-supplied localized Saving button label.
 * @returns localized saved confirmation text.
 */
export function defaultSavedCopy(saveLabel: string, savingLabel: string): string {
  if (/\p{Script=Han}/u.test(saveLabel) || /\p{Script=Han}/u.test(savingLabel)) return zh.saved
  if (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')) {
    return zh.saved
  }
  return en.saved
}
