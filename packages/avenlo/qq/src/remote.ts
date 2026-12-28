import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  DAILY_SURF_TOKENS_CAP,
  PANIC_SILENT_EVENT,
  SILENT_CHANGED_EVENT,
  sliceUtf16Safe,
  type QqAgentSessionOption,
  type QqChatMessageItem,
  type QqCompanionUiOverview,
  type QqCompanionUiRemote,
  type QqContactSyncResult,
  type QqContactTrustStatus,
  type QqConversationSummary,
  type QqDeleteMemoryInput,
  type QqExtractMemoriesInput,
  type QqExtractMemoriesResult,
  type QqLearnedMemoryItem,
  type QqListMemoriesInput,
  type QqLocalNapCatImportInput,
  type QqLoginActionInput,
  type QqLoginController,
  type QqLoginStateSnapshot,
  type QqManualSendReceipt,
  type QqOwnerAgentCancelReceipt,
  type QqOwnerAgentTaskStatus,
  type QqPanicSilentReceipt,
  type QqPeerProfile,
  type QqProactiveReachoutReceipt,
  type QqSettingsSaveRequest,
  type QqStickerFilter,
  type QqStickerPatchInput,
  type QqStickerRecord,
  type QqStickerUploadInput,
  type QqSurfItem,
  type QqSurfTriggerInput,
  type QqSurfTriggerResult,
  type QqTestPushReceipt,
  type QqVoiceAuditionInput,
  type RpcResult,
} from './types.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqChatService } from './qq-chat-service.ts'
import type { QqMemoryCurator } from './qq-memory-curator.ts'
import type { QqProactiveReachoutController } from './qq-proactive-reachout.ts'
import {
  applyValidatedSettingsPatch,
  buildQqOverviewSnapshot,
  buildSurfAndSocialLedgerView,
  isIsolatedSocialScopeKey,
  isMaskPlaceholder,
  isValidGroupReplyMode,
  isValidOwnerAgentMode,
  isValidOwnerAgentSessionId,
  isValidQqId,
  isValidSpeechRate,
  isValidVoiceReplyMode,
  isValidWsUrl,
  maskIdentifier,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  parsePositiveRowId,
  SECRET_MASK,
  toneWavBase64,
  toStickerView,
  toSurfItemView,
  validateQqSettingsSaveRequest,
  type QqAuditionSynthRequest,
  type QqRemoteConfigState,
} from './remote-helpers.ts'
import { decodeUploadedStickerInput } from './sticker-upload.ts'
import {
  isArchivedOwnerPrivateSticker,
  MAX_STICKER_PREVIEW_BYTES,
  parseStickerTagsJson,
  type QqStickerVault,
  type StickerRow,
} from './stickers-store.ts'
import type { CompanionSurfLedger } from './video-surf.ts'

export type * from './types.ts'

export {
  DAILY_SURF_TOKENS_CAP,
  isIsolatedSocialScopeKey,
  isMaskPlaceholder,
  isValidGroupReplyMode,
  isValidOwnerAgentMode,
  isValidOwnerAgentSessionId,
  isValidQqId,
  isValidSpeechRate,
  isValidVoiceReplyMode,
  isValidWsUrl,
  maskIdentifier,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  PANIC_SILENT_EVENT,
  parsePositiveRowId,
  SECRET_MASK,
  SILENT_CHANGED_EVENT,
  type QqAuditionSynthRequest,
  type QqRemoteConfigState,
}

/** Dependencies injected into `createQqCompanionUiRemote`. */
export interface QqCompanionUiRemoteDeps {
  config: QqRemoteConfigState
  memory: QqMemoryAdapter
  stickers: QqStickerVault
  surf: CompanionSurfLedger
  chat?: QqChatService | undefined
  login?: QqLoginController | undefined
  proactiveReachout?: QqProactiveReachoutController | undefined
  memoryCurator?: QqMemoryCurator | undefined
  getOwnerAgentTaskStatus?: (() => QqOwnerAgentTaskStatus) | undefined
  listAvailableAgentSessions?: (() => readonly QqAgentSessionOption[]) | undefined
  cancelOwnerAgentTask?: (() => Promise<QqOwnerAgentCancelReceipt>) | undefined
  getSurfRuntimeStatus?: (() => {
    readonly running: boolean
    readonly lastSurfAt: number | null
    readonly lastReason: string | null
  }) | undefined
  triggerSurfNow?: ((input?: QqSurfTriggerInput) => Promise<{
    readonly surfed: boolean
    readonly reason: string
    readonly entryId?: number | undefined
  }>) | undefined
  emitSilentChanged?: ((silent: boolean) => void) | undefined
  emitPanicSilent?: ((silent: boolean) => void) | undefined
  syncCompanionSilent?: ((silent: boolean) => Promise<boolean> | boolean | void) | undefined
  isOwnerAuthenticated?: (() => boolean) | undefined
  nowMs?: (() => number) | undefined
}

/** Create the domain handler backing all owner-authenticated `avenloQq` Remote methods.
 * @param deps - Config state, SQLite stores, and cross-plugin event callbacks.
 * @returns `QqCompanionUiRemote` implementation.
 */
export function createQqCompanionUiRemote(deps: QqCompanionUiRemoteDeps): QqCompanionUiRemote {
  const { config: s, memory, stickers, surf } = deps
  const now = deps.nowMs ?? Date.now
  const checkOwner = () => (deps.isOwnerAuthenticated && !deps.isOwnerAuthenticated()
    ? ({ ok: false, code: 'UNAUTHORIZED', message: 'Owner authentication required.' } as const)
    : null)

  const overview = (): QqCompanionUiOverview => buildQqOverviewSnapshot({
    config: s,
    memory,
    stickers,
    surf,
    runtimeSurf: deps.getSurfRuntimeStatus?.(),
    proactiveStatus: deps.proactiveReachout?.getStatus(now()),
    ownerAgentTask: deps.getOwnerAgentTaskStatus?.(),
    availableAgentSessions: deps.listAvailableAgentSessions?.(),
    nowMs: now(),
  })

  const toStickerViewsAsync = async (rows: readonly StickerRow[]): Promise<QqStickerRecord[]> => {
    const previews = await stickers.readStickerBase64BatchAsync(rows, MAX_STICKER_PREVIEW_BYTES)
    return rows.map((row, idx) => toStickerView(row, { readStickerBase64: () => previews[idx] ?? null }))
  }
  const toStickerViewAsync = async (row: StickerRow): Promise<QqStickerRecord> => {
    const [preview] = await stickers.readStickerBase64BatchAsync([row], MAX_STICKER_PREVIEW_BYTES)
    return toStickerView(row, { readStickerBase64: () => preview ?? null })
  }

  return {
    getOverview() {
      return Promise.resolve(checkOwner() ?? { ok: true, value: overview() })
    },
    async saveSettings(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable') {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          message: s.unavailableReason ?? 'Unavailable',
          currentRevision: s.revision,
        }
      }
      if (input.expectedRevision !== s.revision) {
        return {
          ok: false,
          code: 'REVISION_CONFLICT',
          message: `Expected revision ${input.expectedRevision}, current ${s.revision}`,
          currentRevision: s.revision,
        }
      }

      const validated = validateQqSettingsSaveRequest(input)
      if (Object.keys(validated.fieldErrors).length > 0) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Validation failed.',
          fieldErrors: validated.fieldErrors,
          currentRevision: s.revision,
        }
      }

      const prev = { ...s }
      const rollback = (): void => {
        Object.assign(s, prev)
      }
      const { gatewayDirty, silentChanged, ownerAgentModeChanged } = applyValidatedSettingsPatch(s, input, validated)
      const { validatedOwnerQq } = validated
      s.revision += 1
      try {
        s.onSettingsPersisted?.()
      } catch {
        rollback()
        return {
          ok: false,
          code: 'UNAVAILABLE',
          message: 'Failed to persist settings.',
          currentRevision: s.revision,
        }
      }
      let ownerReboundFrom: { readonly prevOwnerQq: string; readonly nextOwnerQq: string } | null = null
      if (validatedOwnerQq !== null) {
        try {
          const bindTs = now()
          const reboundTx = { changed: false, prevOwnerQq: prev.ownerQq }
          memory.bindVerifiedOwner(
            validatedOwnerQq,
            'Owner',
            bindTs,
            (info) => {
              const effectivePrev = info.prevOwnerQqId ?? prev.ownerQq
              const ownerChanged = info.changedOwner || (prev.ownerQq !== '' && prev.ownerQq !== validatedOwnerQq)
              if (!ownerChanged) return
              reboundTx.changed = true
              reboundTx.prevOwnerQq = effectivePrev
              if (s.onOwnerRebound) s.onOwnerRebound(effectivePrev, validatedOwnerQq, info.prepare)
              else deps.chat?.handleOwnerReboundInTx(info.prepare, effectivePrev, validatedOwnerQq, bindTs)
            },
          )
          if (reboundTx.changed) ownerReboundFrom = { prevOwnerQq: reboundTx.prevOwnerQq, nextOwnerQq: validatedOwnerQq }
        } catch {
          rollback()
          try {
            s.onSettingsPersisted?.()
          } catch (rollbackErr: unknown) {
            console.warn('[avenlo-qq] CRITICAL: rollback settings persist failed after bindVerifiedOwner error:', rollbackErr)
          }
          return {
            ok: false,
            code: 'UNAVAILABLE',
            message: 'Failed to bind verified owner.',
            currentRevision: s.revision,
          }
        }
      }
      if (ownerReboundFrom) s.onOwnerReboundCommitted?.(ownerReboundFrom.prevOwnerQq, ownerReboundFrom.nextOwnerQq)
      if (input.activeDeliveryTarget !== undefined) {
        s.onSilentLatch?.(s.silentLatchActive)
      }
      if (silentChanged) {
        const targetSilent = s.silentLatchActive
        const emittedByCompanion = (await deps.syncCompanionSilent?.(targetSilent)) === true
        const currentSilent = (): boolean => s.silentLatchActive
        if (!emittedByCompanion && currentSilent() === targetSilent) deps.emitSilentChanged?.(targetSilent)
      }
      if (ownerAgentModeChanged) s.onOwnerAgentModeChanged?.(s.ownerAgentMode ?? 'off')
      if (gatewayDirty) s.onGatewayConfigChanged?.()
      return { ok: true, value: overview() }
    },
    async auditionVoice(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable') {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Unavailable' }
      }
      if (!isValidSpeechRate(input.speechRate)) return { ok: false, code: 'VALIDATION_ERROR', message: 'Invalid speech rate' }
      const voiceId = input.voiceId.trim()
      if (!voiceId || voiceId.length > 64) {
        return { ok: false, code: 'VALIDATION_ERROR', message: 'Invalid voice ID', fieldErrors: { voiceId: 'Must be 1-64 characters.' } }
      }
      if (input.backend !== 'edge-whale' && !s.ttsApiKey) return { ok: false, code: 'MISSING_API_KEY', message: 'Missing TTS API key' }
      const text = sliceUtf16Safe(input.sampleText ?? '你好呀，我是你的搭子。', 120)
      if (s.synthesizeAuditionWavBase64) {
        try {
          const res = await s.synthesizeAuditionWavBase64({
            backend: input.backend,
            voiceId,
            speechRate: input.speechRate,
            text,
            apiKey: s.ttsApiKey,
          })
          return { ok: true, value: { ...res, mimeType: 'audio/wav' } }
        } catch (err) {
          return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
        }
      }
      const durationMs = Math.max(240, Math.min(1_200, Math.round((text.length * 60) / input.speechRate)))
      return { ok: true, value: { durationMs, mimeType: 'audio/wav', audioBase64: toneWavBase64(durationMs) } }
    },
    async listStickers(filter) {
      const denied = checkOwner()
      if (denied) return denied
      const q = filter?.query?.trim().toLowerCase() ?? ''
      const tag = filter?.tag?.trim() ?? ''
      const rows = stickers.listAll().filter((row) => {
        if (isArchivedOwnerPrivateSticker(row)) return false
        const tags = parseStickerTagsJson(row.tags_json)
        return (!filter?.onlyPinned || row.source_kind === 'manual')
          && (!filter?.onlyNoRandom || row.no_random === 1)
          && (!tag || tags.includes(tag))
          && (!q || `${row.caption} ${tags.join(' ')}`.toLowerCase().includes(q))
      })
      return { ok: true, value: await toStickerViewsAsync(rows) }
    },
    async uploadSticker(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable') {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Unavailable' }
      }
      const decoded = decodeUploadedStickerInput(input)
      if (!decoded.ok) {
        return { ok: false, code: 'VALIDATION_ERROR', message: decoded.message, fieldErrors: decoded.fieldErrors }
      }
      try {
        const row = await stickers.admitStickerAsync({
          bytes: decoded.bytes,
          sourceKind: 'manual',
          visibility: 'shared',
          scopeKey: '',
          caption: decoded.caption,
          tags: decoded.tags,
          noRandom: decoded.noRandom,
          nowMs: now(),
        })
        return { ok: true, value: await toStickerViewAsync(row) }
      } catch (err) {
        return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    },
    async updateSticker(id, patch) {
      const denied = checkOwner()
      if (denied) return denied
      const rowId = parsePositiveRowId(id)
      if (rowId === null) return { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' }
      const existing = stickers.getById(rowId)
      if (!existing || isArchivedOwnerPrivateSticker(existing)) {
        return { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' }
      }
      if (patch.caption !== undefined && !patch.caption.trim()) {
        return { ok: false, code: 'VALIDATION_ERROR', message: 'Caption required.', fieldErrors: { caption: 'Required' } }
      }
      const updated = stickers.updateById(rowId, patch, now())
      return updated
        ? { ok: true, value: await toStickerViewAsync(updated) }
        : { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' }
    },
    async deleteSticker(id) {
      const denied = checkOwner()
      if (denied) return denied
      const rowId = parsePositiveRowId(id)
      const existing = rowId !== null ? stickers.getById(rowId) : null
      const deleted = rowId !== null
        && existing !== null
        && !isArchivedOwnerPrivateSticker(existing)
        && await stickers.deleteByIdAsync(rowId)
      return deleted
        ? { ok: true, value: { deletedId: `${rowId}` } }
        : { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' }
    },
    listSurfAndSocialLedger() {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      return Promise.resolve({ ok: true, value: buildSurfAndSocialLedgerView(surf, memory) })
    },
    clearSocialScope(scopeKey) {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (!isIsolatedSocialScopeKey(scopeKey)) {
        return Promise.resolve({
          ok: false,
          code: 'FORBIDDEN_SCOPE',
          message: 'Only social_dm:* and social_group:* can be cleared.',
        })
      }
      const cleared = memory.clearIsolatedSocialScope(scopeKey)
      if (cleared) deps.chat?.clearScopeMessages(scopeKey)
      return Promise.resolve(
        cleared
          ? { ok: true, value: { clearedScopeKey: scopeKey, remainingPeers: memory.listIsolatedPeerProfiles().length } }
          : { ok: false, code: 'NOT_FOUND', message: 'Scope not found.' },
      )
    },
    async triggerPanicSilent() {
      const t0 = now()
      const denied = checkOwner()
      if (denied) return denied
      const wasSilent = s.silentLatchActive
      const prevRevision = s.revision
      if (s.activeDeliveryTarget !== 'silent') {
        s.lastNonSilentTarget = s.activeDeliveryTarget
      }
      s.silentLatchActive = true
      s.activeDeliveryTarget = 'silent'
      s.revision += 1
      s.onSilentLatch?.(true)
      try {
        s.onSettingsPersisted?.()
      } catch (err) {
        s.revision = prevRevision
        console.warn(`[avenlo-qq] panic-silent persistence failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      const atMs = now()
      deps.emitPanicSilent?.(true)
      const emittedByCompanion = (await deps.syncCompanionSilent?.(true)) === true
      const currentSilent = (): boolean => s.silentLatchActive
      if (!wasSilent && !emittedByCompanion && currentSilent()) deps.emitSilentChanged?.(true)
      return {
        ok: true,
        value: {
          silent: true,
          activeDeliveryTarget: 'silent',
          triggeredAtMs: atMs,
          elapsedMs: Math.max(0, atMs - t0),
          eventName: SILENT_CHANGED_EVENT,
        },
      }
    },
    async getLoginState() {
      const denied = checkOwner()
      if (denied) return denied
      if (!deps.login) return { ok: false, code: 'UNAVAILABLE', message: 'QQ login coordinator unavailable.' }
      try {
        return { ok: true, value: await deps.login.getLoginState() }
      } catch (err) {
        return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    },
    async performLoginAction(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (!deps.login) return { ok: false, code: 'UNAVAILABLE', message: 'QQ login coordinator unavailable.' }
      try {
        return await deps.login.performLoginAction(input)
      } catch (err) {
        return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    },
    async importLocalNapCat(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable') {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Unavailable' }
      }
      if (!deps.login) return { ok: false, code: 'UNAVAILABLE', message: 'QQ login coordinator unavailable.' }
      try {
        return await deps.login.importLocalNapCat(input)
      } catch (err) {
        return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    },
    async triggerSurfNow(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable') {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Unavailable' }
      }
      if (s.silentLatchActive || s.activeDeliveryTarget === 'silent') {
        return { ok: false, code: 'UNAVAILABLE', message: 'qq.err.surf_silent_active' }
      }
      if (!s.surfEnabled) {
        return { ok: false, code: 'VALIDATION_ERROR', message: 'qq.err.surf_disabled' }
      }
      const rawPlatform: unknown = input?.platform
      if (
        rawPlatform !== undefined
        && rawPlatform !== 'auto'
        && rawPlatform !== 'bilibili'
        && rawPlatform !== 'douyin'
      ) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Surf platform must be auto, bilibili, or douyin.',
          fieldErrors: { platform: 'Must be auto, bilibili, or douyin.' },
        }
      }
      if (!deps.triggerSurfNow) {
        return { ok: false, code: 'UNAVAILABLE', message: 'qq.err.surf_unavailable' }
      }
      try {
        const result = await deps.triggerSurfNow(input)
        const matched = result.entryId !== undefined
          ? surf.listRecentEntries(10).find(item => item.id === result.entryId)
          : undefined
        const currentOv = overview()
        return {
          ok: true,
          value: {
            surfed: result.surfed,
            reason: result.reason,
            ...(matched ? { entry: toSurfItemView(matched) } : {}),
            surfStatus: currentOv.surfStatus,
          },
        }
      } catch (err) {
        return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) }
      }
    },
    listConversations() {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable' || !deps.chat) {
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' })
      }
      return Promise.resolve({ ok: true, value: deps.chat.listConversations() })
    },
    listMessages(input) {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable' || !deps.chat) {
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' })
      }
      return Promise.resolve(deps.chat.listMessages(input))
    },
    async syncContacts() {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.chat) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' }
      }
      return deps.chat.syncContacts()
    },
    async sendManualMessage(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.chat) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' }
      }
      return deps.chat.sendManualMessage(input)
    },
    setContactTrust(input) {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable' || !deps.chat) {
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' })
      }
      return Promise.resolve(deps.chat.setContactTrust(input))
    },
    async pushTestNudge(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.chat) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ chat service unavailable.' }
      }
      return deps.chat.pushTestNudge(input)
    },
    async triggerProactiveReachoutNow() {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.proactiveReachout) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ proactive reachout unavailable.' }
      }
      return { ok: true, value: await deps.proactiveReachout.runTick({ manual: true }) }
    },
    listQqMemories(input) {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable' || !deps.memoryCurator) {
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ memory curator unavailable.' })
      }
      return Promise.resolve(deps.memoryCurator.listQqMemories(input))
    },
    deleteQqMemory(input) {
      const denied = checkOwner()
      if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable' || !deps.memoryCurator) {
        return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ memory curator unavailable.' })
      }
      return Promise.resolve(deps.memoryCurator.deleteQqMemory(input))
    },
    async extractQqMemoriesNow(input) {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.memoryCurator) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'QQ memory curator unavailable.' }
      }
      return deps.memoryCurator.extractQqMemoriesNow(input)
    },
    async cancelOwnerAgentTask() {
      const denied = checkOwner()
      if (denied) return denied
      if (s.availability === 'unavailable' || !deps.cancelOwnerAgentTask) {
        return { ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Owner agent bridge unavailable.' }
      }
      return { ok: true, value: await deps.cancelOwnerAgentTask() }
    },
  }
}

/** Typert `@Remote` Host service exposing `avenloQq` endpoints exclusively to `owner` principals. */
export class QqCompanionUiService extends TypertRemoteService {
  private readonly impl: QqCompanionUiRemote

  /** Register `avenloQq` remote methods on `ctx`.
   * @param ctx - Active Cordis context.
   * @param impl - Underlying `QqCompanionUiRemote` implementation.
   */
  constructor(ctx: Context, impl: QqCompanionUiRemote) {
    super(ctx, 'avenloQqUi', { namespace: 'avenloQq' })
    this.impl = impl
  }

  private requireOwner(): void {
    const kind: string | undefined = this.ctx.invocation?.peer.principal.kind
    if (kind !== 'owner') {
      throw new Error(`avenloQq requires owner principal (received: ${kind ?? 'anonymous'})`)
    }
  }

  /** Read the masked QQ companion overview and active budgets.
   * @returns Masked overview RPC result.
   */
  @Remote
  async getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.getOverview()
  }

  /** Commit CAS-checked QQ gateway, voice, and surf settings.
   * @param input - Settings save request.
   * @returns Updated overview.
   */
  @Remote
  async saveSettings(
    input: QqSettingsSaveRequest,
  ): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.saveSettings(input)
  }

  /** Synthesize a 24 kHz WAV audition clip.
   * @param input - Voice audition params.
   * @returns Base64 WAV audio result.
   */
  @Remote
  async auditionVoice(
    input: QqVoiceAuditionInput,
  ): Promise<RpcResult<{ durationMs: number; mimeType: 'audio/wav'; audioBase64: string }, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.auditionVoice(input)
  }

  /** List stored stickers.
   * @param filter - Optional sticker filter.
   * @returns Filtered sticker records.
   */
  @Remote
  async listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.listStickers(filter)
  }

  /** Validate and store a manually uploaded sticker image.
   * @param input - Uploaded sticker filename, base64 payload, and optional metadata.
   * @returns Stored sticker record with optional inline preview data URL.
   */
  @Remote
  async uploadSticker(
    input: QqStickerUploadInput,
  ): Promise<RpcResult<QqStickerRecord, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.uploadSticker(input)
  }

  /** Update one sticker.
   * @param id - Sticker id.
   * @param patch - Fields to update.
   * @returns Updated sticker record.
   */
  @Remote
  async updateSticker(id: string, patch: QqStickerPatchInput): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.updateSticker(id, patch)
  }

  /** Delete one sticker.
   * @param id - Sticker id.
   * @returns Deleted id receipt.
   */
  @Remote
  async deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.deleteSticker(id)
  }

  /** List recent idle video surfing diary rows and isolated social peer profiles.
   * @returns Surf ledger and peer list.
   */
  @Remote
  async listSurfAndSocialLedger(): Promise<RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.listSurfAndSocialLedger()
  }

  /** Clear one isolated social scope.
   * @param scopeKey - Isolated social scope key.
   * @returns Cleared scope receipt.
   */
  @Remote
  async clearSocialScope(scopeKey: string): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.clearSocialScope(scopeKey)
  }

  /** Engage the `< 10 ms` outbound QQ panic-silent latch.
   * @returns Panic-silent receipt.
   */
  @Remote
  async triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.triggerPanicSilent()
  }

  /** Read the masked QQ NapCat provisioning and Bilibili QR login state.
   * @returns Masked login state RPC result.
   */
  @Remote
  async getLoginState(): Promise<RpcResult<QqLoginStateSnapshot, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.getLoginState()
  }

  /** Perform an owner-authorized QQ NapCat or Bilibili QR login action.
   * @param input - Login action request payload.
   * @returns Updated login state RPC result.
   */
  @Remote
  async performLoginAction(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.performLoginAction(input)
  }

  /** Import a local NapCat `.zip` package or already-extracted NapCat directory into managed storage.
   * @param input - Local source path request payload.
   * @returns Updated login state RPC result.
   */
  @Remote
  async importLocalNapCat(
    input: QqLocalNapCatImportInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.importLocalNapCat(input)
  }

  /** Trigger one read-only Bilibili or Douyin surf check immediately and return the updated surf status.
   * @param input - Optional target platform (`auto`, `bilibili`, or `douyin`).
   * @returns Manual surf trigger result.
   */
  @Remote
  async triggerSurfNow(
    input?: QqSurfTriggerInput,
  ): Promise<RpcResult<QqSurfTriggerResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.triggerSurfNow(input)
  }

  /** List synced friends, groups, and recent QQ conversations.
   * @returns Conversation summary list RPC result.
   */
  @Remote
  async listConversations(): Promise<RpcResult<QqConversationSummary[], 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.listConversations()
  }

  /** List stored chat messages for a QQ conversation scope.
   * @param input - Conversation scope key and optional message limit.
   * @returns Stored chat message items RPC result.
   */
  @Remote
  async listMessages(
    input: { scopeKey: string; limit?: number },
  ): Promise<RpcResult<QqChatMessageItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.listMessages(input)
  }

  /** Sync friends and groups from the connected OneBot v11 gateway.
   * @returns Contact sync counts RPC result.
   */
  @Remote
  async syncContacts(): Promise<RpcResult<QqContactSyncResult, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.syncContacts()
  }

  /** Send a manual QQ message to a friend or group.
   * @param input - Target conversation type, recipient id, and message text.
   * @returns Manual send receipt RPC result.
   */
  @Remote
  async sendManualMessage(
    input: { targetType: 'private' | 'group'; targetId: string; text: string },
  ): Promise<RpcResult<QqManualSendReceipt, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.sendManualMessage(input)
  }

  /** Update contact or group trust status (`known`, `allowlisted`, or `blocked`).
   * @param input - Target scope key and desired trust status.
   * @returns Updated scope key and trust status RPC result.
   */
  @Remote
  async setContactTrust(
    input: { scopeKey: string; trustStatus: QqContactTrustStatus },
  ): Promise<RpcResult<{ scopeKey: string; trustStatus: QqContactTrustStatus }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.setContactTrust(input)
  }

  /** Push a test nudge message to the verified owner QQ DM.
   * @param input - Optional custom nudge text payload.
   * @returns Test push receipt RPC result.
   */
  @Remote
  async pushTestNudge(
    input?: { text?: string },
  ): Promise<RpcResult<QqTestPushReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.pushTestNudge(input)
  }

  /** Trigger a manual proactive reachout message to the verified owner QQ DM.
   * @returns Proactive reachout receipt RPC result.
   */
  @Remote
  async triggerProactiveReachoutNow(): Promise<RpcResult<QqProactiveReachoutReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.triggerProactiveReachoutNow()
  }

  /** List learned QQ memories and social impressions across active scopes.
   * @param input - Optional memory query filter payload.
   * @returns Learned QQ memory items RPC result.
   */
  @Remote
  async listQqMemories(
    input?: QqListMemoriesInput,
  ): Promise<RpcResult<readonly QqLearnedMemoryItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.listQqMemories(input)
  }

  /** Delete one QQ learned memory row and invalidate any linked desktop Memory Book row.
   * @param input - Target memory deletion request payload.
   * @returns Deletion outcome RPC result.
   */
  @Remote
  async deleteQqMemory(
    input: QqDeleteMemoryInput,
  ): Promise<RpcResult<{ readonly deleted: boolean }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.deleteQqMemory(input)
  }

  /** Distill concise memories or social impressions from recent QQ chat messages in one scope.
   * @param input - Scope and extraction options payload.
   * @returns Memory extraction result RPC result.
   */
  @Remote
  async extractQqMemoriesNow(
    input: QqExtractMemoriesInput,
  ): Promise<RpcResult<QqExtractMemoriesResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.extractQqMemoriesNow(input)
  }

  /** Cancel an in-flight QQ-triggered desktop Agent task initiated by the verified owner.
   * @returns Cancellation receipt RPC result.
   */
  @Remote
  async cancelOwnerAgentTask(): Promise<RpcResult<QqOwnerAgentCancelReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    this.requireOwner()
    return this.impl.cancelOwnerAgentTask()
  }
}
