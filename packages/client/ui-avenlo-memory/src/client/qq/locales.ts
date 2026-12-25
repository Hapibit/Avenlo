import type {
  QqBiliLoginPhase,
  QqDeliveryTarget,
  QqInstallJobState,
  QqTtsBackend,
  QqVoiceReplyMode,
} from './qq-contract.ts'
import {
  translateInstallStage,
  translateQqErrorCode,
  type QqFieldErrorKey,
  type QqLocale,
} from './locales/errors.ts'
import { formatSurfResultNotice } from './locales/surf.ts'

export { translateQqErrorCode, type QqFieldErrorKey, type QqLocale }

/** Structured notice state owned by `QqUiState` and formatted at render time via `locales.ts`. */
export type QqNoticeState =
  | { readonly kind: 'reloaded_baseline'; readonly revision: number }
  | { readonly kind: 'saved' }
  | { readonly kind: 'panic_locked' }
  | { readonly kind: 'audition_ready'; readonly durationMs: number }
  | { readonly kind: 'sticker_uploaded'; readonly count: number; readonly hiddenByFilter?: boolean | undefined }
  | {
    readonly kind: 'surf_result'
    readonly surfed: boolean
    readonly title?: string | undefined
    readonly platform?: 'bilibili' | 'douyin' | undefined
    readonly reason: string
  }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'error'; readonly codeOrDetail: string }

/** Built-in sticker filter chips mapping canonical Host tag values (`''` = all) to localized labels. */
export const QQ_STICKER_TAG_CHIPS: ReadonlyArray<{
  readonly filterValue: string
  readonly zh: string
  readonly en: string
}> = [
  { filterValue: '', zh: '全部', en: 'All' },
  { filterValue: '开心', zh: '开心', en: 'Happy' },
  { filterValue: '卖萌', zh: '卖萌', en: 'Cute' },
  { filterValue: '生气', zh: '生气', en: 'Angry' },
  { filterValue: '委屈', zh: '委屈', en: 'Wronged' },
  { filterValue: '无语', zh: '无语', en: 'Speechless' },
  { filterValue: '嘲讽', zh: '嘲讽', en: 'Tease' },
  { filterValue: '疑惑', zh: '疑惑', en: 'Puzzled' },
  { filterValue: '早晚安', zh: '早晚安', en: 'Greeting' },
]

/**
 * Infer `'zh'` or `'en'` from an already-translated sibling tab string (such as `t('lifeQqCompanion')`).
 * @param sampleCopy - Optional translated tab label passed down from `LifestylePanels`.
 * @returns Resolved `QqLocale`.
 */
export function resolveQqLocale(sampleCopy?: string): QqLocale {
  if (!sampleCopy) return 'zh'
  return /[\u3400-\u9fff]/u.test(sampleCopy) ? 'zh' : 'en'
}

/**
 * Format a structured `QqNoticeState` banner string for the active locale.
 * @param notice - Current reducer notice object or `null`.
 * @param locale - Active UI locale.
 * @returns Localized notice text or `null`.
 */
export function formatQqNotice(notice: QqNoticeState | null, locale: QqLocale): string | null {
  if (!notice) return null
  if (locale === 'en') {
    switch (notice.kind) {
      case 'reloaded_baseline': return 'Refreshed latest settings (your unsaved edits were kept).'
      case 'saved': return 'Settings saved.'
      case 'panic_locked': return 'Do Not Disturb enabled: outbound QQ reminders are paused.'
      case 'audition_ready': return `Preview ready (${(notice.durationMs / 1000).toFixed(1)}s).`
      case 'sticker_uploaded': {
        const unit = notice.count === 1 ? 'sticker' : 'stickers'
        return notice.hiddenByFilter
          ? `Uploaded ${notice.count} ${unit} (hidden by the current filter; switch to All to view).`
          : `Uploaded ${notice.count} ${unit}.`
      }
      case 'surf_result': return formatSurfResultNotice(notice, 'en')
      case 'conflict': return 'Settings changed elsewhere; refresh first so your current edits are preserved.'
      case 'error': return translateQqErrorCode(notice.codeOrDetail, 'en')
    }
  }
  switch (notice.kind) {
    case 'reloaded_baseline': return '已同步最新设置（未保存的修改已保留）'
    case 'saved': return '设置已保存'
    case 'panic_locked': return '已开启免打扰，QQ 主动消息已暂停'
    case 'audition_ready': return `试听已就绪（${(notice.durationMs / 1000).toFixed(1)} 秒）`
    case 'sticker_uploaded':
      return notice.hiddenByFilter
        ? `已上传 ${notice.count} 张表情包（当前筛选下未显示，可切回「全部」查看）`
        : `已上传 ${notice.count} 张表情包`
    case 'surf_result': return formatSurfResultNotice(notice, 'zh')
    case 'conflict': return '设置已在别处更新，请先刷新再保存，当前修改不会丢失。'
    case 'error': return translateQqErrorCode(notice.codeOrDetail, 'zh')
  }
}

/** Typed localized copy seat consumed by `QqLoginCard` and its Bilibili / NapCat helpers. */
export interface QqLoginCopy {
  readonly qqCardTitle: string
  readonly qqCardSubtitle: string
  readonly statusLoggedIn: string
  readonly statusWaitingQr: string
  readonly statusScanned: string
  readonly statusGeneratingQr: string
  readonly statusInitializing: string
  readonly statusReconnecting: string
  readonly statusOffline: string
  readonly statusNeedProvision: string
  readonly statusIdle: string
  readonly safetyAckLabel: string
  readonly safetyAckHint: string
  readonly stepsAria: string
  readonly stepRisk: string
  readonly stepBridge: string
  readonly stepScan: string
  readonly platformUnsupportedNote: string
  readonly offlineWarning: string
  readonly qqRunningTitle: string
  readonly qqRunningFallback: string
  readonly killQqAndContinueButton: string
  readonly installProgressAria: string
  readonly cancelInstallButton: string
  readonly installLogSummary: string
  readonly qqQrAlt: string
  readonly qrScannedOverlay: string
  readonly qrPlaceholderNeedAck: string
  readonly qrPlaceholderGenerating: string
  readonly qrPlaceholderInstalling: string
  readonly qrPlaceholderNeedBridge: string
  readonly qrPlaceholderIdle: string
  readonly phoneStepsTitle: string
  readonly phoneStep1: string
  readonly phoneStep2: string
  readonly phoneStep3: string
  readonly installAndScanButton: string
  readonly startAndScanButton: string
  readonly refreshQrButton: string
  readonly getQrButton: string
  readonly downloadBundledQqButton: string
  readonly switchToStandaloneNodeButton: string
  readonly switchToStandaloneNodeHint: string
  readonly cancelStartButton: string
  readonly stopBridgeButton: string
  readonly switchAccountButton: string
  readonly quickLoginTitle: string
  readonly quickLoginButton: string
  readonly quickAccountFallback: string
  readonly externalSectionHeading: string
  readonly externalHint: string
  readonly externalWebuiUrlField: string
  readonly externalWebuiUrlPlaceholder: string
  readonly externalWebuiTokenField: string
  readonly webuiTokenSavedPlaceholder: string
  readonly clearWebuiTokenCheck: string
  readonly mirrorBaseField: string
  readonly mirrorBasePlaceholder: string
  readonly useExternalButton: string
  readonly switchToManagedButton: string
  readonly saveMirrorButton: string
  readonly resetMirrorButton: string
  readonly localImportSummary: string
  readonly localImportHint: string
  readonly localImportPathLabel: string
  readonly localImportPathPlaceholder: string
  readonly localImportButton: string
  readonly localImportingButton: string
  readonly loadingLoginState: string
  readonly retryLoadLoginButton: string
  readonly biliSectionTitle: string
  readonly biliStatusLoggedIn: string
  readonly biliStatusGuest: string
  readonly biliReadOnlyLockNote: string
  readonly biliStartQrButton: string
  readonly biliLogoutButton: string
  readonly biliQrAlt: string
  readonly biliPhaseWaiting: string
  readonly biliPhaseScanned: string
  readonly biliPhaseExpired: string
  readonly biliPhaseIdle: string
  readonly manageBiliLink: string
  installStageLabel(state: QqInstallJobState, stage: string): string
  installPercent(percent: number): string
  loggedInSummary(nickname: string, maskedUin: string): string
  bridgeStatusSummary(mode: 'managed' | 'external', running: boolean, version: string, onebotPort: number): string
  bridgeMetaHint(
    mode: 'managed' | 'external',
    installed: boolean,
    running: boolean,
    version: string,
    webuiPort: number,
    onebotPort: number,
    qqInstalled: boolean,
  ): string
  biliPhaseText(phase: QqBiliLoginPhase): string
  biliLoggedInSummary(uname: string, maskedUid: string): string
  biliInlineStatus(loggedIn: boolean, uname: string): string
}

/** Typed localized copy seat consumed by `QqStickersPanel`. */
export interface QqStickersCopy {
  readonly uploadButton: string
  readonly uploadingButton: string
  readonly uploadInputAria: string
  readonly uploadTagsHint: string
  readonly uploadTagsClear: string
  readonly uploadTagsGroupAria: string
  readonly filterGroupAria: string
  readonly dropHintInline: string
  readonly dropOverlayText: string
  readonly emptyTitle: string
  readonly emptyBody: string
  readonly emptyFormatHint: string
  readonly emptyUploadButton: string
  readonly showAllButton: string
  readonly noPreviewLabel: string
  readonly editButton: string
  readonly editCaptionLabel: string
  readonly editCaptionPlaceholder: string
  readonly editTagsLabel: string
  readonly editTagsPlaceholder: string
  readonly editSaveButton: string
  readonly editSavingButton: string
  readonly editCancelButton: string
  readonly editFormAria: string
  uploadTagsSummary(selectedLabels: readonly string[]): string
  filteredEmptyBody(tagLabel: string): string
  summarySubtitle(visibleCount: number, pinnedCount: number, totalCount: number, filtered: boolean): string
  uploadPartialSummary(uploadedCount: number, failedCount: number, firstError: string): string
  fileErrorPrefix(fileName: string, reason: string): string
}

/** Typed localized copy seat consumed by `QqCompanionPane`. */
export interface QqTranslator {
  readonly login: QqLoginCopy
  readonly stickers: QqStickersCopy
  readonly phaseUnavailable: string
  readonly phaseDraft: string
  readonly phaseSaved: string
  readonly reloadBaselineButton: string
  readonly navAria: string
  readonly expandList: (remaining: number) => string
  readonly collapseList: string
  readonly tabGateway: string
  readonly unavailableCardTitle: string
  readonly unavailableCardSubtitle: string
  readonly unavailableFallbackNote: string
  readonly gatewayCardTitle: string
  readonly gatewayCardSubtitle: string
  readonly latchLockedTag: string
  readonly latchRoutingTag: string
  readonly deliverySectionTitle: string
  readonly deliveryGroupTitle: string
  readonly manualOneBotHeading: string
  readonly advancedGatewayHint: string
  readonly wsUrlField: string
  readonly botQqField: string
  readonly ownerQqField: string
  readonly ownerQqPlaceholder: string
  readonly oneBotTokenField: string
  readonly clearOneBotTokenCheck: string
  readonly surfEnableCheck: string
  readonly voiceCardTitle: string
  readonly voiceReplyModeLabel: string
  readonly voiceReplyModeHint: string
  readonly ttsEngineGroupTitle: string
  readonly voiceIdField: string
  readonly speechRateField: string
  readonly ttsApiKeyField: string
  readonly clearTtsApiKeyCheck: string
  readonly auditionButton: string
  readonly auditioningButton: string
  readonly discardDraftButton: string
  readonly saveSettingsButton: string
  readonly stickersCardTitle: string
  readonly unnamedSticker: string
  readonly pinnedTag: string
  readonly unpinButton: string
  readonly pinButton: string
  readonly noRandomLockedButton: string
  readonly allowRandomButton: string
  readonly deleteButton: string
  readonly surfCardTitle: string
  readonly surfLockedTag: string
  readonly surfStatusRunning: string
  readonly surfStatusDisabled: string
  readonly surfStatusWaitingIdle: string
  readonly surfTriggerButton: string
  readonly surfTriggeringButton: string
  readonly emptySurfNote: string
  readonly socialCardTitle: string
  readonly socialIsolatedTag: string
  readonly emptyPeersNote: string
  readonly clearScopeButton: string
  surfStatusCooldown(hhmm: string): string
  surfLastReason(reasonText: string): string
  conflictBanner(revision: number): string
  advancedSettingsSummary(mode: 'managed' | 'external'): string
  voiceCardSubtitle(nativeSilkAvailable?: boolean): string
  tabStickers(count: number): string
  tabLedger(count: number): string
  deliveryChoice(target: QqDeliveryTarget): string
  voiceReplyModeChoice(mode: QqVoiceReplyMode): string
  ttsBackendChoice(backend: QqTtsBackend): string
  stickerChip(chip: { readonly zh: string; readonly en: string }): string
  stickerMeta(tags: readonly string[], sizeBytes: number, usageCount: number): string
  surfBudget(used: number, cap: number): string
  surfEntryTitle(platform: 'bilibili' | 'douyin', title: string): string
  peerHeader(displayName: string, maskedId: string): string
  peerMeta(scopeType: 'social_dm' | 'social_group', count: number, memo: string): string
}

/**
 * Create a complete localized copy seat (`zh` or `en`) for `QqCompanionPane`.
 * @param locale - Target UI locale.
 * @returns Typed `QqTranslator` copy dictionary and formatters.
 */
export function createQqTranslator(locale: QqLocale): QqTranslator {
  if (locale === 'en') {
    const login: QqLoginCopy = {
      qqCardTitle: 'Connect QQ',
      qqCardSubtitle: 'Scan with mobile QQ to link a dedicated alt account; local bridge setup runs automatically.',
      statusLoggedIn: 'Connected',
      statusWaitingQr: 'Waiting for scan',
      statusScanned: 'Confirm on phone',
      statusGeneratingQr: 'Preparing QR',
      statusInitializing: 'Starting',
      statusReconnecting: 'Reconnecting',
      statusOffline: 'Offline',
      statusNeedProvision: 'Setup needed',
      statusIdle: 'Not connected',
      safetyAckLabel: 'I will only connect a dedicated QQ alt account',
      safetyAckHint: 'Avoid using your primary QQ account or logging in repeatedly in a short period.',
      stepsAria: 'QQ connection steps',
      stepRisk: 'Confirm alt account',
      stepBridge: 'Start QQ bridge',
      stepScan: 'Scan QR on phone',
      platformUnsupportedNote: 'Automatic setup is only supported on Windows. Expand Advanced below to connect an existing NapCat instance.',
      offlineWarning: 'QQ session went offline. Refresh the QR code and scan again.',
      qqRunningTitle: 'Desktop QQ is currently open',
      qqRunningFallback: 'Close the open desktop QQ process first so the local bridge can sign in cleanly.',
      killQqAndContinueButton: 'Close QQ & Continue',
      installProgressAria: 'QQ bridge installation progress',
      cancelInstallButton: 'Cancel',
      installLogSummary: 'Install details',
      qqQrAlt: 'QQ login QR code',
      qrScannedOverlay: 'Scanned! Confirm login on your phone',
      qrPlaceholderNeedAck: 'Confirm alt account above',
      qrPlaceholderGenerating: 'Preparing QR code…',
      qrPlaceholderInstalling: 'Installing bridge…',
      qrPlaceholderNeedBridge: 'Click button to install',
      qrPlaceholderIdle: 'Click to get QR code',
      phoneStepsTitle: 'How to scan',
      phoneStep1: '1. Open mobile QQ → tap "+" → Scan',
      phoneStep2: '2. Scan the QR code on the left',
      phoneStep3: '3. Tap "Confirm Login" on your phone',
      installAndScanButton: 'Install & Scan to Connect',
      startAndScanButton: 'Start Bridge & Scan',
      refreshQrButton: 'Refresh QR Code',
      getQrButton: 'Get QR Code',
      downloadBundledQqButton: 'Download Bundled Package',
      switchToStandaloneNodeButton: 'Switch to Standalone QR Mode',
      switchToStandaloneNodeHint: 'A legacy desktop-QQ injection package is installed and would launch your desktop QQ. Click above to switch automatically to the standalone no-injection edition and scan with your alt QQ without touching desktop QQ.',
      cancelStartButton: 'Cancel Start',
      stopBridgeButton: 'Stop Bridge',
      switchAccountButton: 'Switch Account',
      quickLoginTitle: 'Recent accounts',
      quickLoginButton: 'Sign In',
      quickAccountFallback: 'Previous QQ account',
      externalSectionHeading: 'External NapCat & Download Mirror',
      externalHint: 'Connect an existing NapCat WebUI or specify a custom HTTPS download mirror prefix.',
      externalWebuiUrlField: 'NapCat WebUI URL',
      externalWebuiUrlPlaceholder: 'http://127.0.0.1:6099',
      externalWebuiTokenField: 'NapCat WebUI Token',
      webuiTokenSavedPlaceholder: 'Saved (leave blank to keep)',
      clearWebuiTokenCheck: 'Clear saved WebUI token',
      mirrorBaseField: 'Download mirror prefix (optional)',
      mirrorBasePlaceholder: 'Leave blank for automatic mirror fallback',
      useExternalButton: 'Use External NapCat',
      switchToManagedButton: 'Use Built-in Setup',
      saveMirrorButton: 'Save Mirror',
      resetMirrorButton: 'Use Built-in Mirrors',
      localImportSummary: 'Network restricted? Import local NapCat package or folder',
      localImportHint: 'Paste the absolute path to a downloaded NapCat.Shell.zip or already-extracted NapCat folder to validate, import, and start.',
      localImportPathLabel: 'Local .zip or folder path',
      localImportPathPlaceholder: 'e.g. D:\\Downloads\\NapCat.Shell.zip',
      localImportButton: 'Import & Start',
      localImportingButton: 'Importing…',
      loadingLoginState: 'Checking QQ connection…',
      retryLoadLoginButton: 'Retry',
      biliSectionTitle: 'Bilibili Account (Optional)',
      biliStatusLoggedIn: 'Signed in',
      biliStatusGuest: 'Guest mode',
      biliReadOnlyLockNote: 'Browse only; never posts comments, likes, or messages.',
      biliStartQrButton: 'Scan to Sign In',
      biliLogoutButton: 'Sign Out',
      biliQrAlt: 'Bilibili login QR code',
      biliPhaseWaiting: 'Scan with the Bilibili app',
      biliPhaseScanned: 'Scanned; confirm on your phone',
      biliPhaseExpired: 'QR code expired; refresh to retry',
      biliPhaseIdle: 'Scan with the Bilibili app to sign in',
      manageBiliLink: 'Bilibili account ›',
      installStageLabel: (state, stage) => {
        const clean = translateInstallStage(stage, 'en')
        if (state !== 'failed') return `Installing: ${clean || 'Preparing…'}`
        return clean && clean !== 'Install failed'
          ? `Install stopped at ${clean}`
          : 'Installation could not complete'
      },
      installPercent: percent => `${percent}%`,
      loggedInSummary: (nickname, maskedUin) => {
        if (nickname && maskedUin) return `${nickname} (${maskedUin})`
        return nickname || maskedUin || 'QQ Account'
      },
      bridgeStatusSummary: (mode, running, version, onebotPort) => {
        if (!running) return 'Bridge stopped'
        if (mode === 'external') return 'Connected via external NapCat'
        return version ? `NapCat ${version} · local port ${onebotPort}` : `Local bridge active · port ${onebotPort}`
      },
      bridgeMetaHint: (mode, installed, running, version, webuiPort, onebotPort, _qqInstalled) => {
        if (mode === 'external') return 'Using your external NapCat instance'
        if (installed) {
          const ver = version ? `NapCat ${version}` : 'QQ bridge'
          const stateText = running ? 'running' : 'stopped'
          return `${ver} (${stateText}) · local ports ${webuiPort} / ${onebotPort}`
        }
        return 'First-time setup downloads the standalone no-injection package (~124 MB), independent of desktop QQ.'
      },
      biliPhaseText: (phase) => {
        if (phase === 'waiting') return 'Scan with the Bilibili app'
        if (phase === 'scanned') return 'Scanned; confirm on your phone'
        if (phase === 'expired') return 'QR code expired; refresh to retry'
        return 'Scan with the Bilibili app to sign in'
      },
      biliLoggedInSummary: (uname, maskedUid) => {
        if (uname && maskedUid) return `${uname} (${maskedUid})`
        return uname || maskedUid || 'Bilibili account'
      },
      biliInlineStatus: (loggedIn, uname) =>
        (loggedIn ? (uname ? `Bilibili: ${uname}` : 'Bilibili signed in') : 'Bilibili guest mode'),
    }
    const stickers: QqStickersCopy = {
      uploadButton: 'Upload Stickers',
      uploadingButton: 'Uploading…',
      uploadInputAria: 'Choose sticker images to upload',
      uploadTagsHint: 'Pick one or more preset mood tags before uploading, or leave blank.',
      uploadTagsClear: 'Clear',
      uploadTagsGroupAria: 'Preset tags applied to uploaded stickers',
      filterGroupAria: 'Filter stickers by tag',
      dropHintInline: 'Drop images here · PNG / JPG / GIF / WebP · ≤ 8 MB',
      dropOverlayText: 'Release to upload stickers',
      emptyTitle: 'No stickers yet',
      emptyBody: 'Drop images here or choose files to add them to your collection.',
      emptyFormatHint: 'Supports PNG, JPG, GIF, and WebP · up to 8 MB each',
      emptyUploadButton: 'Choose Images',
      showAllButton: 'Show All',
      noPreviewLabel: 'No preview',
      editButton: 'Edit',
      editCaptionLabel: 'Caption',
      editCaptionPlaceholder: 'Enter sticker caption',
      editTagsLabel: 'Tags (comma or space separated)',
      editTagsPlaceholder: 'Happy, Cute',
      editSaveButton: 'Save',
      editSavingButton: 'Saving…',
      editCancelButton: 'Cancel',
      editFormAria: 'Edit sticker caption and tags',
      uploadTagsSummary: selectedLabels =>
        (selectedLabels.length > 0 ? `Upload tags: ${selectedLabels.join(', ')}` : 'Upload tags (optional)'),
      filteredEmptyBody: tagLabel =>
        `No stickers tagged "${tagLabel}" yet. Switch to All or upload one now.`,
      summarySubtitle: (visibleCount, pinnedCount, totalCount, filtered) => {
        if (filtered) {
          return `Showing ${visibleCount} of ${Math.max(visibleCount, totalCount)} stickers · Pinned stickers are kept permanently.`
        }
        if (visibleCount === 0) {
          return 'Stickers collected during chats or uploaded manually. Pinned stickers are kept permanently.'
        }
        return `${visibleCount} stickers · ${pinnedCount} pinned · Pinned stickers are kept permanently.`
      },
      uploadPartialSummary: (uploadedCount, failedCount, firstError) =>
        `Uploaded ${uploadedCount}; ${failedCount} failed: ${firstError}`,
      fileErrorPrefix: (fileName, reason) => `${fileName}: ${reason}`,
    }
    return {
      login,
      stickers,
      phaseUnavailable: 'Service unavailable',
      phaseDraft: 'Unsaved changes',
      phaseSaved: 'Saved',
      reloadBaselineButton: 'Refresh Latest',
      navAria: 'QQ Companion sections',
      expandList: remaining => `Show ${remaining} more`,
      collapseList: 'Show less',
      tabGateway: 'Connection & Settings',
      unavailableCardTitle: 'QQ Companion Not Ready',
      unavailableCardSubtitle: 'The QQ companion service is currently offline.',
      unavailableFallbackNote: 'Try again after the service finishes starting.',
      gatewayCardTitle: 'Preferences & Voice',
      gatewayCardSubtitle: 'Choose who she recognizes as you, where proactive messages go, and how voice replies sound.',
      latchLockedTag: 'Do Not Disturb',
      latchRoutingTag: 'Reminders active',
      deliverySectionTitle: 'Messaging & Preferences',
      deliveryGroupTitle: 'Where to reach you',
      manualOneBotHeading: 'Manual OneBot Connection',
      advancedGatewayHint: 'Automatically filled after QR login; only edit if you manage OneBot manually.',
      wsUrlField: 'OneBot WebSocket URL',
      botQqField: 'Bot QQ Number',
      ownerQqField: 'Your QQ Number',
      ownerQqPlaceholder: 'Enter your own QQ number so she recognizes you',
      oneBotTokenField: 'Connection Token',
      clearOneBotTokenCheck: 'Clear saved connection token on save',
      surfEnableCheck: 'Browse Bilibili when idle (read-only, never comments)',
      voiceCardTitle: 'QQ Voice Messages',
      voiceReplyModeLabel: 'Text vs. Voice Replies',
      voiceReplyModeHint: 'Controls how often she sends voice replies; falls back to text if synthesis fails, and honors explicit voice requests unless Text Only is selected.',
      ttsEngineGroupTitle: 'Voice provider',
      voiceIdField: 'Voice',
      speechRateField: 'Speed (0.75–1.50)',
      ttsApiKeyField: 'API Key',
      clearTtsApiKeyCheck: 'Clear saved API key on save',
      auditionButton: 'Preview Voice',
      auditioningButton: 'Previewing…',
      discardDraftButton: 'Reset',
      saveSettingsButton: 'Save Changes',
      stickersCardTitle: 'Stickers',
      unnamedSticker: 'Untitled sticker',
      pinnedTag: 'Pinned',
      unpinButton: 'Unpin',
      pinButton: 'Pin',
      noRandomLockedButton: 'Manual',
      allowRandomButton: 'Random',
      deleteButton: 'Delete',
      surfCardTitle: 'Video Watching & Bilibili Account',
      surfLockedTag: 'Browse only',
      surfStatusRunning: 'Browsing now',
      surfStatusDisabled: 'Off',
      surfStatusWaitingIdle: 'Waiting for idle',
      surfTriggerButton: 'Browse Bilibili',
      surfTriggeringButton: 'Browsing Bilibili…',
      emptySurfNote: 'No watched videos recorded yet.',
      socialCardTitle: 'Groups & Friends',
      socialIsolatedTag: 'Kept separate from private memory',
      emptyPeersNote: 'No group or external chat records yet.',
      clearScopeButton: 'Clear History',
      surfStatusCooldown: hhmm => `Cooling down until ${hhmm}`,
      surfLastReason: reasonText => `Last skipped: ${reasonText}`,
      conflictBanner: () => 'Settings were updated elsewhere. Refresh to sync while keeping your current edits.',
      advancedSettingsSummary: mode =>
        (mode === 'external'
          ? 'Advanced: Manual OneBot, External NapCat (active) & mirror'
          : 'Advanced: Manual OneBot, External NapCat & download mirror'),
      voiceCardSubtitle: nativeSilkAvailable =>
        (nativeSilkAvailable
          ? 'Native SILK voice messages enabled; pick a voice and preview locally (never sent to QQ).'
          : 'Pick a voice for QQ voice messages and preview locally (never sent to QQ).'),
      tabStickers: count => `Stickers (${count})`,
      tabLedger: count => `Activity & Friends (${count})`,
      deliveryChoice: target =>
        (target === 'desktop_pet' ? 'Desktop Pet First' : target === 'qq_owner_dm' ? 'QQ When Away' : 'Do Not Disturb'),
      voiceReplyModeChoice: mode =>
        (mode === 'text_only'
          ? 'Text Only'
          : mode === 'rare'
            ? 'Rare Voice'
            : mode === 'balanced'
              ? 'Balanced'
              : mode === 'frequent'
                ? 'Mostly Voice'
                : 'Voice First'),
      ttsBackendChoice: b =>
        (b === 'edge-whale'
          ? 'Xiaoyi · Built-in'
          : b === 'breeze'
            ? 'Breeze'
            : b === 'bailian'
              ? 'Bailian · CosyVoice'
              : 'Doubao · Seed-TTS'),
      stickerChip: chip => chip.en,
      stickerMeta: (tags, bytes, uses) => `${tags.join(' · ') || 'Untagged'} · ${(bytes / 1024).toFixed(1)} KB · Used ${uses}x`,
      surfBudget: (used, cap) => `Daily budget: ${used} / ${cap} tokens`,
      surfEntryTitle: (platform, title) => `[${platform === 'bilibili' ? 'Bilibili' : 'Douyin'}] ${title}`,
      peerHeader: (name, masked) => `${name} (${masked})`,
      peerMeta: (scopeType, count, memo) =>
        `${scopeType === 'social_group' ? 'Group' : 'Direct chat'} · ${count} messages · ${memo || 'No notes'}`,
    }
  }
  const login: QqLoginCopy = {
    qqCardTitle: '连接 QQ',
    qqCardSubtitle: '用手机 QQ 扫一扫接上专用小号，自动完成本机连接服务安装与配置。',
    statusLoggedIn: '已登录',
    statusWaitingQr: '等待扫码',
    statusScanned: '请在手机确认',
    statusGeneratingQr: '正在生成二维码',
    statusInitializing: '正在启动',
    statusReconnecting: '正在重连',
    statusOffline: '已掉线',
    statusNeedProvision: '待安装',
    statusIdle: '未连接',
    safetyAckLabel: '我仅使用专用 QQ 小号连接，已了解账号使用注意事项',
    safetyAckHint: '建议使用单独的小号，不要短时间内反复重新登录。',
    stepsAria: 'QQ 连接步骤',
    stepRisk: '确认小号',
    stepBridge: '启动连接服务',
    stepScan: '手机扫码',
    platformUnsupportedNote: '自动安装仅支持 Windows，请展开下方「高级连接设置」接入已有的 NapCat。',
    offlineWarning: 'QQ 已掉线，请刷新二维码重新扫码。',
    qqRunningTitle: '检测到电脑上的 QQ 正在运行',
    qqRunningFallback: '需要先关闭当前打开的桌面 QQ，再继续启动扫码登录。',
    killQqAndContinueButton: '关闭本机 QQ 并继续',
    installProgressAria: '连接服务安装进度',
    cancelInstallButton: '取消',
    installLogSummary: '安装详情',
    qqQrAlt: 'QQ 登录二维码',
    qrScannedOverlay: '已扫描，请在手机上点「确认登录」',
    qrPlaceholderNeedAck: '请先勾选上方小号确认',
    qrPlaceholderGenerating: '正在获取二维码…',
    qrPlaceholderInstalling: '正在安装连接服务…',
    qrPlaceholderNeedBridge: '点右侧按钮安装并扫码',
    qrPlaceholderIdle: '点右侧按钮获取二维码',
    phoneStepsTitle: '手机扫码步骤',
    phoneStep1: '1. 打开手机 QQ，点右上角「+」→ 扫一扫',
    phoneStep2: '2. 扫描左侧二维码',
    phoneStep3: '3. 在手机上点「确认登录」，页面会自动更新',
    installAndScanButton: '一键安装并扫码登录',
    startAndScanButton: '启动并扫码登录',
    refreshQrButton: '刷新二维码',
    getQrButton: '获取二维码',
    downloadBundledQqButton: '下载自带 QQ 完整包',
    switchToStandaloneNodeButton: '切换免注入独立版并扫码',
    switchToStandaloneNodeHint: '当前已装的是旧版桌面 QQ 注入包，启动会拉起你的电脑 QQ；点击上方按钮自动切换为免注入独立版，仅通过手机扫码登录专用小号，不碰桌面 QQ。',
    cancelStartButton: '取消启动',
    stopBridgeButton: '停止运行',
    switchAccountButton: '切换账号',
    quickLoginTitle: '最近登录的账号',
    quickLoginButton: '一键登录',
    quickAccountFallback: '上次登录的账号',
    externalSectionHeading: '外部 NapCat 与下载镜像',
    externalHint: '如果你自己部署了 NapCat，或需要指定 GitHub 下载加速镜像，可以在这里配置。',
    externalWebuiUrlField: 'NapCat WebUI 地址',
    externalWebuiUrlPlaceholder: 'http://127.0.0.1:6099',
    externalWebuiTokenField: 'NapCat WebUI 密钥',
    webuiTokenSavedPlaceholder: '已保存（留空保持不变）',
    clearWebuiTokenCheck: '清除已保存的 WebUI 密钥',
    mirrorBaseField: '下载镜像地址（可选）',
    mirrorBasePlaceholder: '留空自动选择可用加速镜像',
    useExternalButton: '使用外部 NapCat',
    switchToManagedButton: '切回自动托管',
    saveMirrorButton: '保存镜像设置',
    resetMirrorButton: '恢复默认镜像',
    localImportSummary: '网络受限？导入本地 NapCat 安装包或目录',
    localImportHint: '如果你已手动下载 NapCat.Shell.zip 或解压好 NapCat 目录，填入本地绝对路径即可校验导入并启动。',
    localImportPathLabel: '本地安装包或目录路径',
    localImportPathPlaceholder: '例如 D:\\Downloads\\NapCat.Shell.zip',
    localImportButton: '导入并启动',
    localImportingButton: '正在导入…',
    loadingLoginState: '正在检查 QQ 连接状态…',
    retryLoadLoginButton: '重试',
    biliSectionTitle: 'B 站账号（可选）',
    biliStatusLoggedIn: '已登录',
    biliStatusGuest: '免登录浏览',
    biliReadOnlyLockNote: '仅浏览推荐与视频内容，绝不发表评论、点赞或私信。',
    biliStartQrButton: '扫码登录 B 站',
    biliLogoutButton: '退出登录',
    biliQrAlt: 'B 站登录二维码',
    biliPhaseWaiting: '请用 B 站 App 扫一扫',
    biliPhaseScanned: '已扫码，请在手机确认登录',
    biliPhaseExpired: '二维码已过期，请刷新重试',
    biliPhaseIdle: '用 B 站 App 扫一扫即可登录',
    manageBiliLink: '管理 B 站账号 ›',
    installStageLabel: (state, stage) => {
      const clean = translateInstallStage(stage, 'zh')
      if (state !== 'failed') return `正在安装：${clean || '准备下载中…'}`
      return clean && clean !== '安装失败' && clean !== '安装中断'
        ? `安装中断 · ${clean}`
        : '安装未完成'
    },
    installPercent: percent => `${percent}%`,
    loggedInSummary: (nickname, maskedUin) => {
      if (nickname && maskedUin) return `${nickname}（${maskedUin}）`
      return nickname || maskedUin || 'QQ 账号'
    },
    bridgeStatusSummary: (mode, running, version, onebotPort) => {
      if (!running) return '连接服务未启动'
      if (mode === 'external') return '已连接外部 NapCat'
      return version ? `NapCat ${version} · 本地端口 ${onebotPort}` : `本地连接服务运行中 · 端口 ${onebotPort}`
    },
    bridgeMetaHint: (mode, installed, running, version, webuiPort, onebotPort, _qqInstalled) => {
      if (mode === 'external') return '当前使用外部 NapCat 服务'
      if (installed) {
        const ver = version ? `NapCat ${version}` : '连接服务'
        const stateText = running ? '运行中' : '未启动'
        return `${ver}（${stateText}）· 本地端口 ${webuiPort} / ${onebotPort}`
      }
      return '首次安装将下载免注入独立版（约 124 MB），不依赖也不冲突桌面 QQ。'
    },
    biliPhaseText: (phase) => {
      if (phase === 'waiting') return '请用 B 站 App 扫一扫'
      if (phase === 'scanned') return '已扫码，请在手机确认登录'
      if (phase === 'expired') return '二维码已过期，请刷新重试'
      return '用 B 站 App 扫一扫即可登录'
    },
    biliLoggedInSummary: (uname, maskedUid) => {
      if (uname && maskedUid) return `${uname}（${maskedUid}）`
      return uname || maskedUid || 'B 站账号'
    },
    biliInlineStatus: (loggedIn, uname) =>
      (loggedIn ? (uname ? `B 站已登录：${uname}` : 'B 站已登录') : 'B 站免登录浏览'),
  }
  const stickers: QqStickersCopy = {
    uploadButton: '上传表情包',
    uploadingButton: '上传中…',
    uploadInputAria: '选择要上传的表情包图片',
    uploadTagsHint: '上传前可先勾选 1 个或多个情绪标签，留空则直接入库。',
    uploadTagsClear: '清空',
    uploadTagsGroupAria: '上传时预设标签',
    filterGroupAria: '按标签筛选表情包',
    dropHintInline: '支持拖拽图片 · PNG / JPG / GIF / WebP · ≤ 8 MB',
    dropOverlayText: '松开鼠标即可上传表情包',
    emptyTitle: '还没有表情包',
    emptyBody: '把图片拖到这里，或点击下方按钮添加表情包',
    emptyFormatHint: '支持 PNG、JPG、GIF、WebP · 单张不超过 8 MB',
    emptyUploadButton: '选择图片上传',
    showAllButton: '查看全部',
    noPreviewLabel: '暂无预览',
    editButton: '编辑',
    editCaptionLabel: '备注',
    editCaptionPlaceholder: '输入表情备注',
    editTagsLabel: '标签（逗号或空格分隔）',
    editTagsPlaceholder: '开心, 卖萌',
    editSaveButton: '保存',
    editSavingButton: '保存中…',
    editCancelButton: '取消',
    editFormAria: '编辑表情包备注与标签',
    uploadTagsSummary: selectedLabels =>
      (selectedLabels.length > 0 ? `上传标签：${selectedLabels.join('、')}` : '上传标签（可选）'),
    filteredEmptyBody: tagLabel =>
      `「${tagLabel}」分类下还没有表情包，可切回全部或直接上传。`,
    summarySubtitle: (visibleCount, pinnedCount, totalCount, filtered) => {
      if (filtered) {
        return `当前筛选 ${visibleCount} 张（共 ${Math.max(visibleCount, totalCount)} 张）· 设为常用后不会被自动清理`
      }
      if (visibleCount === 0) {
        return '聊天中攒下或手动上传的表情包，设为常用后不会被自动清理。'
      }
      return `共 ${visibleCount} 张 · 常用 ${pinnedCount} 张 · 设为常用后不会被自动清理`
    },
    uploadPartialSummary: (uploadedCount, failedCount, firstError) =>
      `已上传 ${uploadedCount} 张，另有 ${failedCount} 张未成功：${firstError}`,
    fileErrorPrefix: (fileName, reason) => `${fileName}：${reason}`,
  }
  return {
    login,
    stickers,
    phaseUnavailable: '服务暂不可用',
    phaseDraft: '有未保存更改',
    phaseSaved: '已保存',
    reloadBaselineButton: '刷新最新设置',
    navAria: 'QQ 分身功能导航',
    expandList: remaining => `展开其余 ${remaining} 条`,
    collapseList: '收起列表',
    tabGateway: '连接与设置',
    unavailableCardTitle: 'QQ 分身暂未就绪',
    unavailableCardSubtitle: '请等待本地服务启动完成后再试。',
    unavailableFallbackNote: '当前暂时无法连接本地 QQ 服务。',
    gatewayCardTitle: '偏好与语音',
    gatewayCardSubtitle: '设置主人 QQ、消息提醒去向与 QQ 语音条音色。',
    latchLockedTag: '免打扰中',
    latchRoutingTag: '提醒已开启',
    deliverySectionTitle: '消息与日常',
    deliveryGroupTitle: '消息提醒方式',
    manualOneBotHeading: '手动配置 OneBot',
    advancedGatewayHint: '扫码登录后会自动填好，无需手动修改；仅在自建 OneBot 时填写。',
    wsUrlField: 'OneBot 连接地址',
    botQqField: '小号 QQ 号',
    ownerQqField: '你的 QQ 号',
    ownerQqPlaceholder: '填写你自己的 QQ 号，用于识别主人身份',
    oneBotTokenField: '连接密钥',
    clearOneBotTokenCheck: '保存时清除已保存的连接密钥',
    surfEnableCheck: '空闲时逛逛 B 站（只看不评论）',
    voiceCardTitle: 'QQ 语音消息',
    voiceReplyModeLabel: '打字 vs 发语音',
    voiceReplyModeHint: '控制平时打字与发语音的比例；语音合成失败会自动退回文字，对方明说要听语音时优先发语音（仅打字除外）。',
    ttsEngineGroupTitle: '声音来源',
    voiceIdField: '音色',
    speechRateField: '语速 (0.75–1.50)',
    ttsApiKeyField: 'API Key',
    clearTtsApiKeyCheck: '保存时清除已保存的 API Key',
    auditionButton: '试听声音',
    auditioningButton: '生成中…',
    discardDraftButton: '还原更改',
    saveSettingsButton: '保存设置',
    stickersCardTitle: '表情包',
    unnamedSticker: '未命名表情',
    pinnedTag: '常用',
    unpinButton: '取消常用',
    pinButton: '常用',
    noRandomLockedButton: '不随机',
    allowRandomButton: '可随机',
    deleteButton: '删除',
    surfCardTitle: '闲时看视频与 B 站账号',
    surfLockedTag: '只看不评论',
    surfStatusRunning: '运行中',
    surfStatusDisabled: '未开启',
    surfStatusWaitingIdle: '等待空闲',
    surfTriggerButton: '逛一次 B 站',
    surfTriggeringButton: '正在逛 B 站…',
    emptySurfNote: '还没有看视频的记录。',
    socialCardTitle: '群聊与好友记录',
    socialIsolatedTag: '与私人记忆分开保存',
    emptyPeersNote: '暂无群聊或其他好友的聊天记录。',
    clearScopeButton: '清空记录',
    surfStatusCooldown: hhmm => `冷却至 ${hhmm}`,
    surfLastReason: reasonText => `上次跳过：${reasonText}`,
    conflictBanner: () => '设置在别处被更新过，刷新后可保留你当前的修改继续保存。',
    advancedSettingsSummary: mode =>
      (mode === 'external'
        ? '高级连接设置：手动 OneBot、外部 NapCat（当前启用）与镜像'
        : '高级连接设置：手动 OneBot、外部 NapCat 与下载镜像'),
    voiceCardSubtitle: nativeSilkAvailable =>
      (nativeSilkAvailable
        ? '支持原生 SILK 语音条发送，选一个喜欢的声音可在本地试听（不会发到 QQ）。'
        : '用于 QQ 语音条发送，选一个喜欢的声音可在本地试听（不会发到 QQ）。'),
    tabStickers: count => `表情包 (${count})`,
    tabLedger: count => `动态与群友 (${count})`,
    deliveryChoice: target =>
      (target === 'desktop_pet' ? '优先在桌宠提醒' : target === 'qq_owner_dm' ? '离开电脑发 QQ' : '暂时免打扰'),
    voiceReplyModeChoice: mode =>
      (mode === 'text_only'
        ? '仅打字'
        : mode === 'rare'
          ? '偶尔语音'
          : mode === 'balanced'
            ? '自然混用'
            : mode === 'frequent'
              ? '多发语音'
              : '尽量全语音'),
    ttsBackendChoice: b =>
      (b === 'edge-whale'
        ? '晓伊 · 免配置'
        : b === 'breeze'
          ? 'Breeze · 大肥鱼'
          : b === 'bailian'
            ? '百炼 · CosyVoice'
            : '豆包 · Seed-TTS'),
    stickerChip: chip => chip.zh,
    stickerMeta: (tags, bytes, uses) => `${tags.join(' · ') || '未分类'} · ${(bytes / 1024).toFixed(1)} KB · 用过 ${uses} 次`,
    surfBudget: (used, cap) => `今日已用约 ${used} / ${cap} token`,
    surfEntryTitle: (platform, title) => `[${platform === 'bilibili' ? 'B站' : '抖音'}] ${title}`,
    peerHeader: (name, masked) => `${name}（${masked}）`,
    peerMeta: (scopeType, count, memo) =>
      `${scopeType === 'social_group' ? '群聊' : '私聊'} · ${count} 轮互动 · ${memo || '暂无备注'}`,
  }
}
