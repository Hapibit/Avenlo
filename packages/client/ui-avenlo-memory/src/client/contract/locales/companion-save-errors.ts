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
}
