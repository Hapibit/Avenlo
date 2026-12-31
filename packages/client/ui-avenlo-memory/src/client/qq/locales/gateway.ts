import type { QqLocale } from './errors.ts'

/** Typed localized copy for Connection & Settings guidance callout and progressive disclosure labels. */
export interface QqGatewayCopy {
  readonly ownerQqCalloutTitle: string
  readonly ownerQqCalloutBody: string
  readonly ownerQqCalloutButton: string
  readonly ownerQqUnsavedCalloutTitle: string
  readonly ownerQqUnsavedCalloutBody: string
  readonly saveOwnerQqButton: string
  readonly ownerQqUnsavedHint: string
  readonly prefsLockedNotice: string
  readonly proactiveDetailsSummary: string
  readonly voiceDetailsSummary: string
  readonly surfGatewayManagedNote: string
}

/**
 * Create a localized copy dictionary (`zh` or `en`) for gateway callouts and disclosure summaries.
 * @param locale - Active UI locale.
 * @returns Typed `QqGatewayCopy` dictionary.
 */
export function createQqGatewayTranslator(locale: QqLocale): QqGatewayCopy {
  if (locale === 'en') {
    return {
      ownerQqCalloutTitle: 'One step left: add your QQ number',
      ownerQqCalloutBody: 'Proactive check-ins, test nudges, and remote desktop tasks all need your Owner QQ number saved first.',
      ownerQqCalloutButton: 'Add QQ number',
      ownerQqUnsavedCalloutTitle: 'Your QQ number is filled in, not saved yet',
      ownerQqUnsavedCalloutBody: 'Finish editing and click Save Settings below so proactive check-ins and remote tasks can recognize you.',
      saveOwnerQqButton: 'Save QQ Number',
      ownerQqUnsavedHint: 'Entered but not saved yet. Click Save to apply.',
      prefsLockedNotice: 'Connect QQ to configure chat frequency and interaction preferences here.',
      proactiveDetailsSummary: 'Frequency, pace & quiet hours',
      voiceDetailsSummary: 'Voice frequency, backend, voice ID & key',
      surfGatewayManagedNote: 'Idle watching toggle and snapshot count live in Activity & Friends (saves immediately).',
    }
  }
  return {
    ownerQqCalloutTitle: '还差一步：填写你的 QQ 号',
    ownerQqCalloutBody: '主动找我、测试推送和远程干活都需要先填写并保存你的主人 QQ 号，才能识别身份。',
    ownerQqCalloutButton: '去填写 QQ 号',
    ownerQqUnsavedCalloutTitle: '已填写你的 QQ 号，尚未保存',
    ownerQqUnsavedCalloutBody: '填完后点击下方「保存设置」即可生效，用于识别主人身份。',
    saveOwnerQqButton: '保存 QQ 号',
    ownerQqUnsavedHint: '已填写但尚未保存，点击保存后生效',
    prefsLockedNotice: '连接 QQ 后可在这里设置聊天频率与互动偏好',
    proactiveDetailsSummary: '频率、速度与安静时段',
    voiceDetailsSummary: '语音比例、声音来源、音色与密钥',
    surfGatewayManagedNote: '闲时看视频开关与每次看几张画面统一在「动态与群友」中即时生效。',
  }
}
