/** OneBot v11 WebSocket connection lifecycle status. */
export type QqGatewayStatus = 'connected' | 'reconnecting' | 'disconnected' | 'disabled'
/** Active proactive delivery target selected by the owner. */
export type QqDeliveryTarget = 'desktop_pet' | 'qq_owner_dm' | 'silent'
/** Cloud TTS backend identifier exposed in Companion settings. */
export type QqTtsBackend = 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'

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
  }
  readonly surfConfig: {
    readonly enabled: boolean
    readonly publicCommentLockedOff: true
    readonly biliPausedUntilMs: number | null
    readonly dailyTokensUsed: number
    readonly dailyTokensCap: 12000
  }
  readonly counts: {
    readonly stickersTotal: number
    readonly peersTotal: number
    readonly surfLogsToday: number
  }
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

/** Client-side RPC contract mirror for `remote.avenloQq`. */
export interface QqCompanionUiRemote {
  getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  saveSettings(
    input: QqSettingsSaveRequest,
  ): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  auditionVoice(
    input: QqVoiceAuditionInput,
  ): Promise<RpcResult<QqVoiceAuditionOutput, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>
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
}
