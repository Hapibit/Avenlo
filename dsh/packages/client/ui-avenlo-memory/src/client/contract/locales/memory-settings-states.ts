/** 记忆查找设置加载、超时与存放位置异常状态的双语词条。 */

export const memorySettingsStatesZh = {
  memorySettingsUnavailable: '记忆查找设置当前不可用。',
  memorySettingsReadOnly: '当前设置是只读的，无法在这里修改。',
  memorySettingsLoading: '正在加载记忆查找设置…',
  memorySettingsPendingTimeout: '记忆查找设置仍在加载，或服务还没准备好。',
  memorySettingsPendingHint: '请稍等一下，或点击重试重新获取。',
  memorySettingsRetry: '重试',
  memoryStoragePendingTimeout: '本机存放位置仍在读取中，服务可能还没准备好。',
  memoryStorageReadFailed: '暂时无法读取本机存放位置。',
  memoryStorageReadAborted: '已停止读取本机存放位置。',
} as const

export const memorySettingsStatesEn: Record<keyof typeof memorySettingsStatesZh, string> = {
  memorySettingsUnavailable: 'Memory search settings are currently unavailable.',
  memorySettingsReadOnly: 'These settings are read-only and cannot be changed here.',
  memorySettingsLoading: 'Loading memory search settings…',
  memorySettingsPendingTimeout: 'Memory search settings are still loading or the service is not ready yet.',
  memorySettingsPendingHint: 'Wait a moment or retry to check again.',
  memorySettingsRetry: 'Retry',
  memoryStoragePendingTimeout: 'Local storage folder is still loading; the service may not be ready yet.',
  memoryStorageReadFailed: 'Could not read the local storage folder.',
  memoryStorageReadAborted: 'Stopped reading the local storage folder.',
}
