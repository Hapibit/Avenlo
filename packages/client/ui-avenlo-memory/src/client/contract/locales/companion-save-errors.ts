/** 搭子设置保存校验错误（UTF-8 字节与数量上限）双语词条。 */

/** 搭子设置保存校验错误中文词条。 */
export const companionSaveErrZh = {
  companionSaveErrNameBytes: '搭子名称不能为空，且不能超过 128 字节（约 42 个中文字）。',
  companionSaveErrDescriptionBytes: '基础设定超出 2048 字节上限（约 680 个中文字），请精简后重试。',
  companionSaveErrCustomStyleBytes: '自定义口吻超出 1200 字节上限（约 400 个中文字），请精简后重试。',
  companionSaveErrTooManyStyleWords: '词表最多支持 12 个词语，请精简后重试。',
  companionSaveErrStyleWordBytes: '词表单个词语不能超过 64 字节（约 21 个中文字），请精简后重试。',
  companionSaveErrTooManyUserAddresses: '自定义称呼最多支持 8 个。',
  companionSaveErrUserAddressBytes: '单个称呼不能超过 32 字节（约 10 个中文字）。',
  companionSaveErrRecordBytes: '当前人设与成长记录总大小超出存储上限，请精简基础设定、自定义口吻或部分成长记录后重试。',
  errLlmNoApiKey: '你未配置 API Key',
  errLlmAuth: '你未配置 API Key',
  errLlmQuota: '模型额度或余额不足，请充值或更换可用模型后重试。',
  errLlmRateLimit: '模型请求过于频繁，已触发限流，请稍等片刻后重试。',
  errLlmServer: '模型服务暂时不可用，请稍后重试。',
  errLlmTimeout: '请求超时，请检查网络连接或稍后重试。',
  errLlmTransport: '模型服务或网络连接失败，请检查模型配置后重试。',
} as const

/** 搭子设置保存校验错误英文词条。 */
export const companionSaveErrEn: Record<keyof typeof companionSaveErrZh, string> = {
  companionSaveErrNameBytes: 'Companion name cannot be empty and must be at most 128 bytes.',
  companionSaveErrDescriptionBytes: 'Base description exceeds the 2048-byte limit. Shorten it and try again.',
  companionSaveErrCustomStyleBytes: 'Custom style exceeds the 1200-byte limit. Shorten it and try again.',
  companionSaveErrTooManyStyleWords: 'Style vocabulary supports at most 12 words. Trim the list and try again.',
  companionSaveErrStyleWordBytes: 'Each style word must be at most 64 bytes. Shorten it and try again.',
  companionSaveErrTooManyUserAddresses: 'You can add at most 8 custom nicknames.',
  companionSaveErrUserAddressBytes: 'Each nickname must be at most 32 bytes.',
  companionSaveErrRecordBytes: 'Total persona and growth data exceeds the storage limit. Trim the base description, custom style, or some growth notes and try again.',
  errLlmNoApiKey: 'API key is not configured.',
  errLlmAuth: 'Model authentication failed. Check that your API key is valid and active.',
  errLlmQuota: 'Model quota or balance is exhausted. Top up or switch to another model and retry.',
  errLlmRateLimit: 'Model request rate limit reached. Wait a moment and try again.',
  errLlmServer: 'The model service is temporarily unavailable. Try again shortly.',
  errLlmTimeout: 'The request timed out. Check your connection and try again.',
  errLlmTransport: 'Model or network request failed. Check your model settings and retry.',
}
