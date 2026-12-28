import type React from 'react'

/** OneBot v11 WebSocket connection lifecycle status. */
export type QqGatewayStatus = 'connected' | 'reconnecting' | 'disconnected' | 'disabled'
/** Active proactive delivery target selected by the owner. */
export type QqDeliveryTarget = 'desktop_pet' | 'qq_owner_dm' | 'silent'
/** Cloud TTS backend identifier exposed in Companion settings. */
export type QqTtsBackend = 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'
/** Group auto-reply trigger policy. */
export type QqGroupReplyMode = 'mention' | 'smart' | 'all'
/** Outbound QQ text-vs-voice reply frequency preference. */
export type QqVoiceReplyMode = 'text_only' | 'rare' | 'balanced' | 'frequent' | 'voice_first'
/** Owner QQ-to-Desktop Agent remote task trigger mode (`'off'` by default). */
export type QqOwnerAgentMode = 'off' | 'explicit' | 'auto'
/** Lifecycle status of the latest owner QQ-triggered desktop Agent task. */
export type QqOwnerAgentTaskState = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout'
/** Live task snapshot exposed to the QQ settings UI for remote desktop Agent execution. */
export interface QqOwnerAgentTaskStatus {
  readonly status: QqOwnerAgentTaskState
  readonly taskId?: string | undefined
  readonly sessionId?: string | undefined
  readonly summary?: string | undefined
  readonly startedAtMs?: number | undefined
  readonly updatedAtMs?: number | undefined
}
/** Selectable live desktop root session option exposed to the QQ settings UI. */
export interface QqAgentSessionOption {
  readonly id: string
  readonly label: string
}
/** Receipt returned by `cancelOwnerAgentTask`. */
export interface QqOwnerAgentCancelReceipt {
  readonly cancelled: boolean
  readonly reason: string
  readonly task: QqOwnerAgentTaskStatus
}
/** Per-contact or per-group access trust classification. */
export type QqContactTrustStatus = 'known' | 'allowlisted' | 'blocked'
/** How a video surf entry was watched or parsed. */
export type QqSurfWatchMode = 'frames_vision' | 'videoshot_only' | 'metadata_only' | 'chat_link'

/** Optional platform selector passed to `triggerSurfNow`. */
export interface QqSurfTriggerInput {
  readonly platform?: 'auto' | 'bilibili' | 'douyin' | undefined
}

/** Structured RPC result envelope returned across `avenloQq` `@Remote` methods. */
export type RpcResult<T, C extends string = string> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly code: C
    readonly message: string
    readonly currentRevision?: number | undefined
    readonly fieldErrors?: Record<string, string> | undefined
  }

/** Masked overview snapshot rendered by the QQ Companion workbench tab. */
export interface QqCompanionUiOverview {
  readonly availability: 'available' | 'unavailable'
  readonly unavailableReason?: string | undefined
  readonly revision: number
  readonly gatewayStatus: QqGatewayStatus
  readonly maskedBotQq: string
  readonly maskedOwnerQq: string
  readonly wsUrl: string
  readonly hasOneBotToken: boolean
  readonly activeDeliveryTarget: QqDeliveryTarget
  readonly silentLatchActive: boolean
  readonly ttsConfig: {
    readonly backend: QqTtsBackend
    readonly voiceId: string
    readonly speechRate: number
    readonly hasApiKey: boolean
    readonly nativeSilkAvailable?: boolean | undefined
  }
  readonly surfConfig: {
    readonly enabled: boolean
    readonly publicCommentLockedOff: true
    readonly biliPausedUntilMs: number | null
    readonly dailyTokensUsed: number
    readonly dailyTokensCap: 12000
    readonly frameCount?: number | undefined
  }
  readonly surfStatus: QqSurfRuntimeStatus
  readonly counts: {
    readonly stickersTotal: number
    readonly peersTotal: number
    readonly surfLogsToday: number
  }
  readonly autoReplyEnabled?: boolean | undefined
  readonly groupReplyMode?: QqGroupReplyMode | undefined
  readonly voiceReplyMode?: QqVoiceReplyMode | undefined
  readonly allowStrangerPrivate?: boolean | undefined
  readonly pokeBackEnabled?: boolean | undefined
  readonly biliShareToOwnerEnabled?: boolean | undefined
  readonly bubbleHumanizeEnabled?: boolean | undefined
  readonly proactiveReachoutEnabled?: boolean | undefined
  readonly proactiveMinIntervalMinutes?: number | undefined
  readonly proactiveQuietStartHour?: number | undefined
  readonly proactiveQuietEndHour?: number | undefined
  readonly proactiveThreshold?: number | undefined
  readonly proactiveRate?: number | undefined
  readonly proactiveStatus?: QqProactiveReachoutStatus | undefined
  readonly ownerAgentMode?: QqOwnerAgentMode | undefined
  readonly ownerAgentSessionId?: string | null | undefined
  readonly ownerAgentTask?: QqOwnerAgentTaskStatus | undefined
  readonly availableAgentSessions?: readonly QqAgentSessionOption[] | undefined
}

/** Runtime status snapshot for idle Bilibili surfing exposed in `QqCompanionUiOverview`. */
export interface QqSurfRuntimeStatus {
  readonly enabled: boolean
  readonly pausedUntilMs: number | null
  readonly lastSurfAt: number | null
  readonly lastReason: string | null
  readonly running: boolean
}

/** Result payload returned by `triggerSurfNow`. */
export interface QqSurfTriggerResult {
  readonly surfed: boolean
  readonly reason: string
  readonly entry?: QqSurfItem | undefined
  readonly surfStatus: QqSurfRuntimeStatus
}

/** Input payload passed to `importLocalNapCat`. */
export interface QqLocalNapCatImportInput {
  readonly sourcePath: string
}

/** CAS-guarded settings mutation payload submitted from `QqCompanionPane`. */
export interface QqSettingsSaveRequest {
  readonly expectedRevision: number
  readonly wsUrl?: string | undefined
  readonly botQq?: string | undefined
  readonly ownerQq?: string | undefined
  readonly oneBotToken?: string | undefined
  readonly clearOneBotToken?: boolean | undefined
  readonly activeDeliveryTarget?: QqDeliveryTarget | undefined
  readonly ttsBackend?: QqTtsBackend | undefined
  readonly ttsVoiceId?: string | undefined
  readonly ttsSpeechRate?: number | undefined
  readonly ttsApiKey?: string | undefined
  readonly clearTtsApiKey?: boolean | undefined
  readonly surfEnabled?: boolean | undefined
  readonly surfFrameCount?: number | undefined
  readonly autoReplyEnabled?: boolean | undefined
  readonly groupReplyMode?: QqGroupReplyMode | undefined
  readonly voiceReplyMode?: QqVoiceReplyMode | undefined
  readonly allowStrangerPrivate?: boolean | undefined
  readonly pokeBackEnabled?: boolean | undefined
  readonly biliShareToOwnerEnabled?: boolean | undefined
  readonly bubbleHumanizeEnabled?: boolean | undefined
  readonly proactiveReachoutEnabled?: boolean | undefined
  readonly proactiveMinIntervalMinutes?: number | undefined
  readonly proactiveQuietStartHour?: number | undefined
  readonly proactiveQuietEndHour?: number | undefined
  readonly proactiveThreshold?: number | undefined
  readonly proactiveRate?: number | undefined
  readonly ownerAgentMode?: QqOwnerAgentMode | undefined
  readonly ownerAgentSessionId?: string | null | undefined
}

/** Query filter passed to `listStickers`. */
export interface QqStickerFilter {
  readonly query?: string | undefined
  readonly tag?: string | undefined
  readonly onlyPinned?: boolean | undefined
  readonly onlyNoRandom?: boolean | undefined
}

/** Browser-safe sticker card projection. */
export interface QqStickerRecord {
  readonly id: string
  readonly caption: string
  readonly tags: readonly string[]
  readonly noRandom: boolean
  readonly pinManual: boolean
  readonly sizeBytes: number
  readonly usageCount: number
  readonly updatedAtMs: number
  readonly previewDataUrl?: string | undefined
}

/** Browser-safe idle video surfing log item. */
export interface QqSurfItem {
  readonly id: string
  readonly platform: 'bilibili' | 'douyin'
  readonly title: string
  readonly summary: string
  readonly moodTag: string
  readonly createdAtMs: number
  readonly tokensUsed: number
  readonly simulatedSurf: true
  readonly publicCommentSent: false
  readonly videoId?: string | undefined
  readonly url?: string | undefined
  readonly author?: string | undefined
  readonly durationSec?: number | undefined
  readonly watchMode?: QqSurfWatchMode | undefined
  readonly framesSampled?: number | undefined
  readonly frameTimestampsSec?: readonly number[] | undefined
  readonly sharedToOwner?: boolean | undefined
}

/** Browser-safe isolated social DM/group profile summary. */
export interface QqPeerProfile {
  readonly scopeKey: string
  readonly scopeType: 'social_dm' | 'social_group'
  readonly displayName: string
  readonly maskedPeerId: string
  readonly interactionCount: number
  readonly lastActiveAtMs: number
  readonly summaryNote: string
  readonly isolatedFromOwnerMain: true
}

/** Synced friend, group, or recent QQ conversation summary row. */
export interface QqConversationSummary {
  readonly scopeKey: string
  readonly targetType: 'private' | 'group'
  readonly targetId: string
  readonly displayName: string
  readonly trustStatus: QqContactTrustStatus
  readonly lastMessage: string
  readonly lastAt: number
  readonly messageCount: number
  readonly isOwner?: boolean | undefined
}

/** Persisted inbound or outbound QQ chat message row. */
export interface QqChatMessageItem {
  readonly id: string
  readonly scopeKey: string
  readonly direction: 'in' | 'out'
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly quoteText?: string | undefined
  readonly createdAt: number
}

/** Result payload returned by `syncContacts`. */
export interface QqContactSyncResult {
  readonly friendsCount: number
  readonly groupsCount: number
  readonly syncedAt: number
  readonly conversations: readonly QqConversationSummary[]
}

/** Receipt returned after manually sending a QQ message from the desktop workbench. */
export interface QqManualSendReceipt {
  readonly sent: true
  readonly scopeKey: string
  readonly messageId: string
  readonly sentAt: number
}

/** Receipt returned after triggering a test proactive nudge to the owner QQ. */
export interface QqTestPushReceipt {
  readonly delivered: boolean
  readonly reason: string
  readonly targetQq: string
  readonly sentAt: number
}

/** Live status and tension telemetry for scheduled QQ proactive owner reachouts. */
export interface QqProactiveReachoutStatus {
  readonly enabled: boolean
  readonly tension: number
  readonly threshold: number
  readonly ratePerMin: number
  readonly minIntervalMinutes: number
  readonly quietStartHour: number
  readonly quietEndHour: number
  readonly inQuietHours: boolean
  readonly lastSentAtMs: number | null
  readonly lastReason: string | null
}

/** Outcome returned by `triggerProactiveReachoutNow` and scheduled proactive ticks. */
export interface QqProactiveReachoutReceipt {
  readonly sent: boolean
  readonly reason: string
  readonly text?: string | undefined
  readonly sentAtMs?: number | undefined
  readonly status: QqProactiveReachoutStatus
}

/** Transparent view of a learned QQ memory or social impression row. */
export interface QqLearnedMemoryItem {
  readonly id: number
  readonly scopeKey: string
  readonly scopeType: 'owner_main' | 'social_dm' | 'social_group'
  readonly displayName: string
  readonly content: string
  readonly originTrust: string
  readonly tags: readonly string[]
  readonly bridgedToCore: boolean
  readonly createdAtMs: number
}

/** Filter input passed to `listQqMemories`. */
export interface QqListMemoriesInput {
  readonly scopeKey?: string | undefined
  readonly query?: string | undefined
  readonly limit?: number | undefined
}

/** Input payload passed to `deleteQqMemory`. */
export interface QqDeleteMemoryInput {
  readonly id: number
}

/** Input payload passed to `extractQqMemoriesNow`. */
export interface QqExtractMemoriesInput {
  readonly scopeKey: string
}

/** Result returned by `extractQqMemoriesNow`. */
export interface QqExtractMemoriesResult {
  readonly extracted: number
  readonly items: readonly QqLearnedMemoryItem[]
  readonly reason: string
}

/** Input payload for `auditionVoice`. */
export interface QqVoiceAuditionInput {
  readonly backend: QqTtsBackend
  readonly voiceId: string
  readonly speechRate: number
  readonly sampleText?: string | undefined
}

/** Patch payload for `updateSticker`. */
export interface QqStickerPatchInput {
  readonly caption?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly noRandom?: boolean | undefined
  readonly pinManual?: boolean | undefined
}

/** Input payload for `uploadSticker`. */
export interface QqStickerUploadInput {
  readonly fileName: string
  readonly dataBase64: string
  readonly caption?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly noRandom?: boolean | undefined
}

/** Panic-silent receipt payload returned by `triggerPanicSilent`. */
export interface QqPanicSilentReceipt {
  readonly silent: true
  readonly activeDeliveryTarget: 'silent'
  readonly triggeredAtMs: number
  readonly elapsedMs: number
  readonly eventName: 'avenlo/silent-changed'
}

/** Audition clip response payload. */
export interface QqVoiceAuditionOutput {
  readonly durationMs: number
  readonly mimeType: 'audio/wav'
  readonly audioBase64: string
}

/** QQ QR login and managed NapCat lifecycle phase. */
export type QqLoginPhase =
  | 'idle'
  | 'need_provision'
  | 'generating_qrcode'
  | 'waiting_qrcode'
  | 'qrcode_scanned'
  | 'initializing'
  | 'reconnecting'
  | 'offline'
  | 'ready'

/** Managed NapCat installer job state. */
export type QqInstallJobState = 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
/** Bilibili QR login lifecycle phase. */
export type QqBiliLoginPhase = 'idle' | 'waiting' | 'scanned' | 'expired' | 'ok'

/** Previously logged-in QQ account available for one-click quick login. */
export interface QqQuickLoginItem {
  readonly uin: string
  readonly maskedUin: string
  readonly nickname: string
}

/** Combined QQ NapCat provisioning, QQ QR login, and optional Bilibili QR login snapshot. */
export interface QqLoginStateSnapshot {
  readonly safetyAcknowledged: boolean
  readonly mode: 'managed' | 'external'
  readonly platformSupported: boolean
  readonly qq: {
    readonly installed: boolean
    readonly running: boolean | null
  }
  readonly napcat: {
    readonly installed: boolean
    readonly running: boolean
    readonly version: string
    readonly assetKind?: 'shell' | 'node' | undefined
    readonly webuiPort: number
    readonly onebotPort: number
    readonly webuiUrl: string
    readonly mirrorBase: string
    readonly hasWebuiToken: boolean
    readonly lastError: string
    readonly lastErrorCode: string
  }
  readonly installJob: {
    readonly state: QqInstallJobState
    readonly stage: string
    readonly percent: number
    readonly log: string
  }
  readonly login: {
    readonly phase: QqLoginPhase
    readonly isLogin: boolean
    readonly qrDataUrl: string
    readonly error: string
    readonly maskedUin: string
    readonly nickname: string
    readonly quickList: readonly QqQuickLoginItem[]
  }
  readonly bili: {
    readonly loggedIn: boolean
    readonly maskedUid: string
    readonly uname: string
    readonly phase: QqBiliLoginPhase
    readonly qrDataUrl: string
    readonly qrKey: string
    readonly error: string
  }
}

/** Supported login and managed NapCat lifecycle action kinds. */
export type QqLoginActionKind =
  | 'ack_safety'
  | 'qq_connect'
  | 'qq_install_cancel'
  | 'qq_start'
  | 'qq_stop'
  | 'qq_kill_and_start'
  | 'qq_switch_account'
  | 'qq_qr_refresh'
  | 'qq_poll'
  | 'qq_quick_login'
  | 'qq_set_mode'
  | 'bili_qr_start'
  | 'bili_qr_poll'
  | 'bili_logout'

/** Action dispatch payload for `performLoginAction`. */
export interface QqLoginActionInput {
  readonly action: QqLoginActionKind
  readonly acknowledged?: boolean | undefined
  readonly asset?: 'shell' | 'node' | undefined
  readonly forceReinstall?: boolean | undefined
  readonly uin?: string | undefined
  readonly mode?: 'managed' | 'external' | undefined
  readonly webuiUrl?: string | undefined
  readonly webuiToken?: string | undefined
  readonly clearWebuiToken?: boolean | undefined
  readonly mirrorBase?: string | undefined
  readonly clearMirrorBase?: boolean | undefined
  readonly qrKey?: string | undefined
}

/** Client-side RPC contract mirror for `remote.avenloQq`. */
export interface QqCompanionUiRemote {
  getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  getLoginState(): Promise<RpcResult<QqLoginStateSnapshot, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  performLoginAction(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  importLocalNapCat(
    input: QqLocalNapCatImportInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  triggerSurfNow(
    input?: QqSurfTriggerInput,
  ): Promise<RpcResult<QqSurfTriggerResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  saveSettings(
    input: QqSettingsSaveRequest,
  ): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  auditionVoice(
    input: QqVoiceAuditionInput,
  ): Promise<RpcResult<QqVoiceAuditionOutput, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  uploadSticker(
    input: QqStickerUploadInput,
  ): Promise<RpcResult<QqStickerRecord, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  updateSticker(
    id: string,
    patch: QqStickerPatchInput,
  ): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>>
  deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>>
  listSurfAndSocialLedger(): Promise<
    RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>
  >
  clearSocialScope(
    scopeKey: string,
  ): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>>
  triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>>
  listConversations(): Promise<RpcResult<QqConversationSummary[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listMessages(
    input: { readonly scopeKey: string; readonly limit?: number | undefined },
  ): Promise<RpcResult<QqChatMessageItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  syncContacts(): Promise<RpcResult<QqContactSyncResult, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  sendManualMessage(
    input: { readonly targetType: 'private' | 'group'; readonly targetId: string; readonly text: string },
  ): Promise<RpcResult<QqManualSendReceipt, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  setContactTrust(
    input: { readonly scopeKey: string; readonly trustStatus: QqContactTrustStatus },
  ): Promise<RpcResult<{ scopeKey: string; trustStatus: QqContactTrustStatus }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  pushTestNudge(
    input?: { readonly text?: string | undefined },
  ): Promise<RpcResult<QqTestPushReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  triggerProactiveReachoutNow(): Promise<RpcResult<QqProactiveReachoutReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listQqMemories(
    input?: QqListMemoriesInput,
  ): Promise<RpcResult<readonly QqLearnedMemoryItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  deleteQqMemory(
    input: QqDeleteMemoryInput,
  ): Promise<RpcResult<{ readonly deleted: boolean }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  extractQqMemoriesNow(
    input: QqExtractMemoriesInput,
  ): Promise<RpcResult<QqExtractMemoriesResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  cancelOwnerAgentTask(): Promise<RpcResult<QqOwnerAgentCancelReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
}

/** Props accepted by `QqCompanionPane`. */
export interface QqCompanionPaneProps {
  readonly remote?: QqCompanionUiRemote | undefined
  readonly active?: boolean | undefined
  readonly sampleTabLabel?: string | undefined
}

/** Component signature for the QQ Companion workbench pane assembled at the package entry. */
export type QqCompanionPaneComponent = (props: QqCompanionPaneProps) => React.JSX.Element

/** Factory binding an optional `remote.avenloQq` bridge from a client context or test record. */
export type CreateQqRemoteBridge = (
  remoteOrCtx: unknown,
  onPanicSynced?: () => void,
) => QqCompanionUiRemote | undefined

/** QQ domain hooks assembled at Layer 2 (`index.ts`) and injected into Layer 1 (`mount.ts`). */
export interface QqUiAssembly {
  readonly createQqRemoteBridge?: CreateQqRemoteBridge | undefined
  readonly QqCompanionPane?: QqCompanionPaneComponent | undefined
}
