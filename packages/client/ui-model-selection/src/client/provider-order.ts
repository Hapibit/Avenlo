/** Display names and selectable model metadata shared by chat and settings. */
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'

/**
 * Group models for a picker without dropping provider-advertised effort choices.
 * @param groups - Host catalog with each model's advertised reasoning levels.
 * @param accountName - Localized account label in the current UI language.
 * @returns Configured/available providers first, then stable alphabetical order by provider id with zero vendor pinning.
 */
export function pickerGroups(groups: readonly ModelProviderGroup[], accountName: string): ModelProviderGroup[] {
  return groups
    .toSorted((a, b) => {
      const availDiff = (a.models.length > 0 ? 0 : 1) - (b.models.length > 0 ? 0 : 1)
      if (availDiff !== 0) return availDiff
      return a.id.localeCompare(b.id)
    })
    .map(group => group.id === 'deepseek-account' ? { ...group, name: accountName } : group)
}
