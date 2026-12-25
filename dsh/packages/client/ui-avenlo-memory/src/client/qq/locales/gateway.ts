import type { QqLocale } from './errors.ts'

/** Typed localized copy for Connection & Settings guidance callout and progressive disclosure labels. */
export interface QqGatewayCopy {
  readonly ownerQqCalloutTitle: string
  readonly ownerQqCalloutBody: string
  readonly ownerQqCalloutButton: string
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
      ownerQqCalloutBody: 'Proactive check-ins, test nudges, remote desktop tasks, and video sharing all need your Owner QQ number saved first.',
      ownerQqCalloutButton: 'Add QQ number',
      proactiveDetailsSummary: 'Threshold, pace & quiet hours',
      voiceDetailsSummary: 'Voice frequency, backend, voice ID & key',
      surfGatewayManagedNote: 'Idle watching toggle and frame sampling live in Activity & Friends (saves immediately).',
    }
  }
  return {
    ownerQqCalloutTitle: '还差一步：填写你的 QQ 号',
    ownerQqCalloutBody: '主动找我、测试推送、远程干活与视频分享都需要先填写并保存你的主人 QQ 号，才能识别身份。',
    ownerQqCalloutButton: '去填写 QQ 号',
    proactiveDetailsSummary: '阈值、涨速与安静时段',
    voiceDetailsSummary: '语音比例、声音来源、音色与密钥',
    surfGatewayManagedNote: '闲时看视频开关与抽帧数统一在「动态与群友」中即时生效。',
  }
}
