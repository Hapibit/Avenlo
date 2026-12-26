import type { QqSurfWatchMode } from '../qq-contract.ts'
import { translateQqErrorCode, type QqLocale } from './errors.ts'

/** Supported platform filter options for the watched-video list. */
export type QqSurfPlatformFilter = 'all' | 'bilibili' | 'douyin'

/** Typed localized copy seat consumed by `QqLedgerPanel` video-watching controls and list. */
export interface QqSurfCopy {
  readonly enableWatchCheck: string
  readonly frameCountLabel: string
  readonly bilibiliTriggerButton: string
  readonly bilibiliTriggeringButton: string
  readonly douyinTriggerButton: string
  readonly douyinTriggeringButton: string
  readonly refreshButton: string
  readonly refreshingButton: string
  readonly filterGroupAria: string
  readonly openOriginalLink: string
  readonly sharedToOwnerLabel: string
  readonly listAria: string
  readonly douyinCooldownPrefix: string
  frameCountOption(count: number): string
  methodReadout(frameCount: number): string
  filterOptionLabel(filter: QqSurfPlatformFilter, count: number): string
  emptyFilteredNote(filter: QqSurfPlatformFilter): string
  platformLabel(platform: 'bilibili' | 'douyin'): string
  authorLabel(platform: 'bilibili' | 'douyin', author: string): string
  moodLabel(moodTag: string): string
  watchModeLabel(mode: QqSurfWatchMode | undefined, framesSampled: number | undefined): string
  sampledFramesLine(formattedTimes: string): string
}

/**
 * Format a duration or video timestamp in seconds into `M:SS` or `H:MM:SS`.
 * @param totalSeconds - Non-negative time in seconds.
 * @returns Compact tabular clock string.
 */
export function formatSurfDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00'
  const whole = Math.floor(totalSeconds)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const seconds = whole % 60
  const secStr = String(seconds).padStart(2, '0')
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${secStr}`
  }
  return `${minutes}:${secStr}`
}

/**
 * Format a watch timestamp in milliseconds into compact `MM-DD HH:MM` local time.
 * @param timestampMs - Unix epoch timestamp in milliseconds.
 * @returns Formatted `MM-DD HH:MM` string, or empty string when non-positive.
 */
export function formatSurfWatchTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const d = new Date(timestampMs)
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const dy = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${mo}-${dy} ${hh}:${mm}`
}

/**
 * Format sampled frame timestamps (in seconds) into a ` · `-separated sequence (`0:18 · 0:42`).
 * @param timestampsSec - Optional array of frame timestamps in seconds.
 * @returns Formatted timestamp sequence or empty string when none are valid.
 */
export function formatSurfTimestamps(timestampsSec: readonly number[] | undefined): string {
  if (!timestampsSec || timestampsSec.length === 0) return ''
  const valid = timestampsSec.filter(sec => Number.isFinite(sec) && sec >= 0)
  if (valid.length === 0) return ''
  return valid.map(formatSurfDuration).join(' · ')
}

const SURF_REASON_LABELS: Readonly<Record<QqLocale, Readonly<Record<string, string>>>> = {
  zh: {
    surfed_popular_bilibili: '已逛完 B 站热门',
    surfed_trending_douyin: '已逛完抖音热榜',
    no_unseen_douyin_trend: '抖音热榜暂时没有还没看过的新话题',
  },
  en: {
    surfed_popular_bilibili: 'Browsed Bilibili popular feed',
    surfed_trending_douyin: 'Browsed Douyin trending feed',
    no_unseen_douyin_trend: 'No unseen Douyin trending topics right now',
  },
}

/**
 * Translate a Bilibili/Douyin surf result or skip reason into localized plain language.
 * @param reason - Raw surf reason code from Host.
 * @param locale - Active UI locale.
 * @returns Localized human-readable surf reason text.
 */
export function translateSurfReason(reason: string, locale: QqLocale): string {
  const clean = reason.trim()
  const direct = SURF_REASON_LABELS[locale][clean]
  if (direct !== undefined) return direct
  return translateQqErrorCode(clean, locale)
}

/**
 * Format a manual video-surf completion or skip banner notice in the active locale.
 * @param notice - Surf result payload with optional platform and title.
 * @param locale - Active UI locale.
 * @returns Localized status banner text.
 */
export function formatSurfResultNotice(
  notice: {
    readonly surfed: boolean
    readonly title?: string | undefined
    readonly platform?: 'bilibili' | 'douyin' | undefined
    readonly reason: string
  },
  locale: QqLocale,
): string {
  const platformName = notice.platform === 'douyin'
    ? (locale === 'en' ? 'Douyin' : '抖音')
    : notice.platform === 'bilibili'
      ? (locale === 'en' ? 'Bilibili' : 'B 站')
      : null
  if (locale === 'en') {
    if (notice.surfed) {
      const target = platformName ?? 'videos'
      return `Browsed ${target}: ${notice.title ?? '1 new entry logged'}.`
    }
    const target = platformName ? `${platformName} browse` : 'video browse'
    return `Skipped ${target}: ${translateSurfReason(notice.reason, 'en')}.`
  }
  if (notice.surfed) {
    const prefix = notice.platform === 'bilibili'
      ? '逛完 B 站啦'
      : notice.platform === 'douyin'
        ? '逛完抖音啦'
        : '逛完啦'
    return `${prefix}：${notice.title ?? '已记录 1 条看视频动态'}`
  }
  const prefix = notice.platform === 'bilibili'
    ? '本次未逛 B 站'
    : notice.platform === 'douyin'
      ? '本次未逛抖音'
      : '本次未浏览'
  return `${prefix}：${translateSurfReason(notice.reason, 'zh')}`
}

/**
 * Create a localized copy dictionary for transparent Bilibili & Douyin video watching in `QqLedgerPanel`.
 * @param locale - Active UI locale (`'zh'` or `'en'`).
 * @returns Typed `QqSurfCopy` dictionary.
 */
export function createQqSurfTranslator(locale: QqLocale): QqSurfCopy {
  if (locale === 'en') {
    return {
      enableWatchCheck: 'Watch videos when idle',
      frameCountLabel: 'Frames per video',
      bilibiliTriggerButton: 'Browse Bilibili',
      bilibiliTriggeringButton: 'Browsing Bilibili…',
      douyinTriggerButton: 'Browse Douyin',
      douyinTriggeringButton: 'Browsing Douyin…',
      refreshButton: 'Refresh',
      refreshingButton: 'Refreshing…',
      filterGroupAria: 'Filter watched videos by platform',
      openOriginalLink: 'Open video ↗',
      sharedToOwnerLabel: 'Shared to owner',
      listAria: 'Watched videos history',
      douyinCooldownPrefix: 'Douyin: ',
      frameCountOption: (count) => {
        if (count === 0) return '0 frames · summary only'
        if (count === 4) return '4 frames (default)'
        return `${count} frames`
      },
      methodReadout: (frameCount) => {
        if (frameCount <= 0) {
          return 'Current mode: 0 frames, reading Bilibili title & summary only (no vision tokens); Douyin supports read-only hot feed browsing and chat link logs.'
        }
        return `Current mode: samples ${frameCount} Bilibili preview frames for your active vision model to write impressions (set 0 for title & summary only); Douyin supports read-only hot feed browsing and chat link logs.`
      },
      filterOptionLabel: (filter, count) => {
        const name = filter === 'bilibili' ? 'Bilibili' : filter === 'douyin' ? 'Douyin' : 'All'
        return `${name} ${count}`
      },
      emptyFilteredNote: filter => (
        filter === 'douyin'
          ? 'No Douyin videos watched yet. Try Browse Douyin above or share a Douyin link in chat.'
          : 'No Bilibili videos watched yet. Click Browse Bilibili above to try one.'
      ),
      platformLabel: platform => (platform === 'douyin' ? 'Douyin' : 'Bilibili'),
      authorLabel: (_platform, author) => `By ${author}`,
      moodLabel: moodTag => `Mood: ${moodTag}`,
      watchModeLabel: (mode, framesSampled) => {
        const count = Math.max(0, Math.round(framesSampled ?? 0))
        switch (mode) {
          case 'frames_vision': return `${count} frames · vision watched`
          case 'videoshot_only': return `${count} frames · summary only (no vision model)`
          case 'chat_link': return 'Chat link parsed'
          default: return 'Title & summary only (0 frames)'
        }
      },
      sampledFramesLine: formattedTimes => `Sampled frames: ${formattedTimes}`,
    }
  }
  return {
    enableWatchCheck: '开启闲时看视频',
    frameCountLabel: '每次抽帧数',
    bilibiliTriggerButton: '逛一次 B 站',
    bilibiliTriggeringButton: '正在逛 B 站…',
    douyinTriggerButton: '逛一次抖音',
    douyinTriggeringButton: '正在逛抖音…',
    refreshButton: '刷新',
    refreshingButton: '刷新中…',
    filterGroupAria: '按平台筛选看过的视频',
    openOriginalLink: '打开原视频 ↗',
    sharedToOwnerLabel: '已分享给主人',
    listAria: '看过的视频记录',
    douyinCooldownPrefix: '抖音：',
    frameCountOption: (count) => {
      if (count === 0) return '0 帧 · 仅读简介'
      if (count === 4) return '4 帧（默认）'
      return `${count} 帧`
    },
    methodReadout: (frameCount) => {
      if (frameCount <= 0) {
        return '当前方式：0 帧模式，仅读 B 站标题简介写观后感（不消耗视觉模型额度）；抖音支持只读热榜逛一逛与聊天链接记录。'
      }
      return `当前方式：抽取 ${frameCount} 帧 B 站视频画面截图交给当前视觉模型看画面写观后感（设 0 帧仅看标题简介）；抖音支持只读热榜逛一逛与聊天链接记录。`
    },
    filterOptionLabel: (filter, count) => {
      const name = filter === 'bilibili' ? 'B 站' : filter === 'douyin' ? '抖音' : '全部'
      return `${name} ${count}`
    },
    emptyFilteredNote: filter => (
      filter === 'douyin'
        ? '还没有看过抖音视频，可点上方「逛一次抖音」或在聊天里分享抖音链接。'
        : '还没有看过 B 站视频，可点上方「逛一次 B 站」试试看。'
    ),
    platformLabel: platform => (platform === 'douyin' ? '抖音' : 'B站'),
    authorLabel: (platform, author) => (platform === 'bilibili' ? `UP主 ${author}` : `作者 ${author}`),
    moodLabel: moodTag => `心情：${moodTag}`,
    watchModeLabel: (mode, framesSampled) => {
      const count = Math.max(0, Math.round(framesSampled ?? 0))
      switch (mode) {
        case 'frames_vision': return `抽帧 ${count} 张 · 视觉观看`
        case 'videoshot_only': return `抽帧 ${count} 张 · 仅简介（无视觉模型）`
        case 'chat_link': return '聊天链接解析'
        default: return '仅标题简介（0 帧）'
      }
    },
    sampledFramesLine: formattedTimes => `采样帧：${formattedTimes}`,
  }
}
