import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  asQqUserId,
  DAILY_SURF_TOKENS_CAP,
  PANIC_SILENT_EVENT,
  SILENT_CHANGED_EVENT,
  sliceUtf16Safe,
  type QqCompanionUiOverview,
  type QqCompanionUiRemote,
  type QqDeliveryTarget,
  type QqGatewayStatus,
  type QqPanicSilentReceipt,
  type QqPeerProfile,
  type QqSettingsSaveRequest,
  type QqStickerFilter,
  type QqStickerPatchInput,
  type QqStickerRecord,
  type QqSurfItem,
  type QqTtsBackend,
  type QqVoiceAuditionInput,
  type RpcResult,
} from './types.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import { parseStickerTagsJson, type QqStickerVault, type StickerRow } from './stickers-store.ts'
import { PUBLIC_COMMENT_DISABLED, type CompanionSurfLedger } from './video-surf.ts'

export type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqDeliveryTarget,
  QqGatewayStatus,
  QqPanicSilentReceipt,
  QqPeerProfile,
  QqSettingsSaveRequest,
  QqStickerFilter,
  QqStickerPatchInput,
  QqStickerRecord,
  QqSurfItem,
  QqTtsBackend,
  QqVoiceAuditionInput,
  RpcResult,
}

export { DAILY_SURF_TOKENS_CAP, PANIC_SILENT_EVENT, SILENT_CHANGED_EVENT }

/** Masked secret placeholder rendered in UI password fields without echoing real credentials. */
export const SECRET_MASK = '••••••••' as const
/** Minimum permitted TTS speech rate multiplier. */
export const MIN_SPEECH_RATE = 0.75 as const
/** Maximum permitted TTS speech rate multiplier. */
export const MAX_SPEECH_RATE = 1.5 as const

/** Mask a QQ user or group identifier for safe display (`12****56`).
 * @param raw - Unmasked identifier string.
 * @returns Masked display identifier.
 */
export const maskIdentifier = (raw: string): string => {
  const s = raw.trim()
  return !s ? '' : s.length <= 4 ? '****' : `${s.slice(0, 2)}****${s.slice(-2)}`
}

/** Check whether an input string is a masked secret placeholder (`••••••••` or `****`).
 * @param v - Candidate field value.
 * @returns `true` when `v` is a mask placeholder.
 */
export const isMaskPlaceholder = (v?: string): boolean => typeof v === 'string' && (v.trim() === SECRET_MASK || /^[•*]+$/u.test(v.trim()))

/** Validate a numeric QQ identifier (`5..18` digits).
 * @param v - Candidate QQ id string.
 * @returns `true` when valid.
 */
export const isValidQqId = (v: string): boolean => /^\d{5,18}$/u.test(v.trim())

/** Validate that a speech rate multiplier falls within `[0.75, 1.5]`.
 * @param r - Speech rate multiplier.
 * @returns `true` when finite and in range.
 */
export const isValidSpeechRate = (r: number): boolean => Number.isFinite(r) && r >= MIN_SPEECH_RATE && r <= MAX_SPEECH_RATE

/** Verify that `k` names an isolated `social_dm:*` or `social_group:*` partition (never `owner_main`).
 * @param k - Scope key string.
 * @returns `true` when isolated from `owner_main`.
 */
export const isIsolatedSocialScopeKey = (k: string): boolean => k.startsWith('social_dm:') || k.startsWith('social_group:')

/** Parse a strictly positive decimal SQLite row primary key, rejecting empty, float, exponential, or unsafe integers.
 * @param raw - Candidate sticker id string.
 * @returns Positive safe integer row id or `null`.
 */
export function parsePositiveRowId(raw: string): number | null {
  const s = raw.trim()
  if (!/^[1-9]\d*$/u.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

/** Validate an OneBot v11 `ws://` or `wss://` endpoint URL.
 * @param url - Candidate WebSocket URL.
 * @returns `true` when well-formed with `ws:` or `wss:` protocol.
 */
export function isValidWsUrl(url: string): boolean {
  try { const p = new URL(url.trim()); return (p.protocol === 'ws:' || p.protocol === 'wss:') && p.hostname.length > 0 }
  catch { return false }
}

function toneWavBase64(durationMs: number): string {
  const rate = 24_000; const samples = Math.floor((rate * Math.max(120, Math.min(durationMs, 1_500))) / 1_000)
  const buf = Buffer.allocUnsafe(44 + samples * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i += 1) {
    const env = Math.min(1, i / 480, (samples - i) / 480)
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 523.25 * i) / rate) * 4_200 * env), 44 + i * 2)
  }
  return buf.toString('base64')
}

const toStickerView = (r: StickerRow): QqStickerRecord => ({
  id: `${r.id}`, caption: r.caption, tags: parseStickerTagsJson(r.tags_json),
  noRandom: r.no_random === 1, pinManual: r.source_kind === 'manual',
  sizeBytes: r.byte_size, usageCount: r.use_count, updatedAtMs: r.last_used_at_ms,
})

/** Mutable Host state backing `createQqCompanionUiRemote`. */
export interface QqRemoteConfigState {
  availability: 'available' | 'unavailable'; unavailableReason?: string | undefined; revision: number
  gatewayStatus: () => QqGatewayStatus; botQq: string; ownerQq: string; wsUrl: string; oneBotToken: string | null
  activeDeliveryTarget: QqDeliveryTarget; silentLatchActive: boolean
  ttsBackend: QqTtsBackend; ttsVoiceId: string; ttsSpeechRate: number; ttsApiKey: string | null; surfEnabled: boolean
  onSilentLatch?: ((silent: boolean) => void) | undefined
  onGatewayConfigChanged?: (() => void) | undefined
  synthesizeAuditionWavBase64?: ((req: { backend: QqTtsBackend; voiceId: string; speechRate: number; text: string; apiKey: string | null }) => Promise<{ durationMs: number; audioBase64: string }>) | undefined
}

/** Create the domain handler backing all 9 owner-authenticated `avenloQq` Remote methods.
 * @param deps - Config state, SQLite stores, and cross-plugin event callbacks.
 * @returns `QqCompanionUiRemote` implementation.
 */
export function createQqCompanionUiRemote(deps: {
  config: QqRemoteConfigState; memory: QqMemoryAdapter; stickers: QqStickerVault; surf: CompanionSurfLedger
  emitSilentChanged?: ((silent: boolean) => void) | undefined; isOwnerAuthenticated?: (() => boolean) | undefined; nowMs?: (() => number) | undefined
}): QqCompanionUiRemote {
  const { config: s, memory, stickers, surf } = deps
  const now = deps.nowMs ?? Date.now
  const checkOwner = () => (deps.isOwnerAuthenticated && !deps.isOwnerAuthenticated()
    ? ({ ok: false, code: 'UNAUTHORIZED', message: 'Owner authentication required.' } as const)
    : null)
  const overview = (): QqCompanionUiOverview => {
    const t = now()
    return {
      availability: s.availability, ...(s.unavailableReason !== undefined ? { unavailableReason: s.unavailableReason } : {}),
      revision: s.revision, gatewayStatus: s.gatewayStatus(),
      maskedBotQq: maskIdentifier(s.botQq), maskedOwnerQq: maskIdentifier(memory.getVerifiedOwnerQqId() ?? s.ownerQq),
      wsUrl: s.wsUrl, hasOneBotToken: Boolean(s.oneBotToken),
      activeDeliveryTarget: s.silentLatchActive ? 'silent' : s.activeDeliveryTarget, silentLatchActive: s.silentLatchActive,
      ttsConfig: { backend: s.ttsBackend, voiceId: s.ttsVoiceId, speechRate: s.ttsSpeechRate, hasApiKey: Boolean(s.ttsApiKey) },
      surfConfig: {
        enabled: s.surfEnabled, publicCommentLockedOff: PUBLIC_COMMENT_DISABLED,
        biliPausedUntilMs: surf.getPausedUntilMs('bilibili'), dailyTokensUsed: surf.tokensUsedSince(t - 86_400_000), dailyTokensCap: DAILY_SURF_TOKENS_CAP,
      },
      counts: {
        stickersTotal: stickers.listAll().length, peersTotal: memory.listIsolatedPeerProfiles().length,
        surfLogsToday: surf.listRecentEntries(50).filter(e => e.createdAtMs >= t - 86_400_000).length,
      },
    }
  }
  return {
    getOverview() { return Promise.resolve(checkOwner() ?? { ok: true, value: overview() }) },
    saveSettings(input) {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      if (s.availability === 'unavailable') return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: s.unavailableReason ?? 'Unavailable', currentRevision: s.revision })
      if (input.expectedRevision !== s.revision) {
        return Promise.resolve({ ok: false, code: 'REVISION_CONFLICT', message: `Expected revision ${input.expectedRevision}, current ${s.revision}`, currentRevision: s.revision })
      }
      const errs: Record<string, string> = {}
      if (input.wsUrl !== undefined && !isValidWsUrl(input.wsUrl)) errs.wsUrl = 'Invalid ws:// or wss:// URL.'
      if (input.botQq && !isMaskPlaceholder(input.botQq) && !input.botQq.includes('****') && !isValidQqId(input.botQq)) errs.botQq = 'Bot QQ must be 5-18 digits.'
      if (input.ownerQq && !isMaskPlaceholder(input.ownerQq) && !input.ownerQq.includes('****') && !isValidQqId(input.ownerQq)) errs.ownerQq = 'Owner QQ must be 5-18 digits.'
      if (input.ttsSpeechRate !== undefined && !isValidSpeechRate(input.ttsSpeechRate)) errs.ttsSpeechRate = 'Speech rate out of bounds.'
      if (Object.keys(errs).length) return Promise.resolve({ ok: false, code: 'VALIDATION_ERROR', message: 'Validation failed.', fieldErrors: errs, currentRevision: s.revision })
      let gatewayDirty = false
      if (input.wsUrl !== undefined && input.wsUrl.trim() !== s.wsUrl) { s.wsUrl = input.wsUrl.trim(); gatewayDirty = true }
      if (input.botQq && !isMaskPlaceholder(input.botQq) && !input.botQq.includes('****') && input.botQq.trim() !== s.botQq) { s.botQq = input.botQq.trim(); gatewayDirty = true }
      if (input.ownerQq && !isMaskPlaceholder(input.ownerQq) && !input.ownerQq.includes('****')) { s.ownerQq = input.ownerQq.trim(); memory.bindVerifiedOwner(asQqUserId(s.ownerQq), 'Owner', now()) }
      if (input.clearOneBotToken && s.oneBotToken !== null) { s.oneBotToken = null; gatewayDirty = true }
      else if (input.oneBotToken?.trim() && !isMaskPlaceholder(input.oneBotToken) && input.oneBotToken.trim() !== s.oneBotToken) { s.oneBotToken = input.oneBotToken.trim(); gatewayDirty = true }
      if (input.clearTtsApiKey) s.ttsApiKey = null
      else if (input.ttsApiKey?.trim() && !isMaskPlaceholder(input.ttsApiKey)) s.ttsApiKey = input.ttsApiKey.trim()
      if (input.ttsBackend !== undefined) s.ttsBackend = input.ttsBackend
      if (input.ttsVoiceId !== undefined) s.ttsVoiceId = sliceUtf16Safe(input.ttsVoiceId.trim(), 64)
      if (input.ttsSpeechRate !== undefined) s.ttsSpeechRate = input.ttsSpeechRate
      if (input.surfEnabled !== undefined) s.surfEnabled = input.surfEnabled
      if (input.activeDeliveryTarget !== undefined) {
        const prevSilent = s.silentLatchActive
        s.activeDeliveryTarget = input.activeDeliveryTarget; s.silentLatchActive = input.activeDeliveryTarget === 'silent'
        s.onSilentLatch?.(s.silentLatchActive)
        if (s.silentLatchActive !== prevSilent) deps.emitSilentChanged?.(s.silentLatchActive)
      }
      s.revision += 1; if (gatewayDirty) s.onGatewayConfigChanged?.()
      return Promise.resolve({ ok: true, value: overview() })
    },
    async auditionVoice(input) {
      const denied = checkOwner(); if (denied) return denied
      if (!isValidSpeechRate(input.speechRate)) return { ok: false, code: 'VALIDATION_ERROR', message: 'Invalid speech rate' }
      if (input.backend !== 'edge-whale' && !s.ttsApiKey) return { ok: false, code: 'MISSING_API_KEY', message: 'Missing TTS API key' }
      const text = sliceUtf16Safe(input.sampleText ?? '你好呀，我是你的搭子。', 120)
      if (s.synthesizeAuditionWavBase64) {
        try {
          const res = await s.synthesizeAuditionWavBase64({ backend: input.backend, voiceId: input.voiceId, speechRate: input.speechRate, text, apiKey: s.ttsApiKey })
          return { ok: true, value: { ...res, mimeType: 'audio/wav' } }
        } catch (err) { return { ok: false, code: 'UNAVAILABLE', message: err instanceof Error ? err.message : String(err) } }
      }
      const durationMs = Math.max(240, Math.min(1_200, Math.round((text.length * 60) / input.speechRate)))
      return { ok: true, value: { durationMs, mimeType: 'audio/wav', audioBase64: toneWavBase64(durationMs) } }
    },
    listStickers(filter) {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      const q = filter?.query?.trim().toLowerCase() ?? ''; const tag = filter?.tag?.trim() ?? ''
      const list = stickers.listAll().map(toStickerView).filter(item =>
        (!filter?.onlyPinned || item.pinManual) && (!filter?.onlyNoRandom || item.noRandom)
        && (!tag || item.tags.includes(tag)) && (!q || `${item.caption} ${item.tags.join(' ')}`.toLowerCase().includes(q)),
      )
      return Promise.resolve({ ok: true, value: list })
    },
    updateSticker(id, patch) {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      const rowId = parsePositiveRowId(id)
      if (rowId === null) return Promise.resolve({ ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' })
      if (patch.caption !== undefined && !patch.caption.trim()) return Promise.resolve({ ok: false, code: 'VALIDATION_ERROR', message: 'Caption required.', fieldErrors: { caption: 'Required' } })
      const updated = stickers.updateById(rowId, patch, now())
      return Promise.resolve(updated ? { ok: true, value: toStickerView(updated) } : { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' })
    },
    deleteSticker(id) {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      const rowId = parsePositiveRowId(id)
      return Promise.resolve(rowId !== null && stickers.deleteById(rowId) ? { ok: true, value: { deletedId: `${rowId}` } } : { ok: false, code: 'NOT_FOUND', message: 'Sticker not found.' })
    },
    listSurfAndSocialLedger() {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      return Promise.resolve({
        ok: true,
        value: {
          surfItems: surf.listRecentEntries(30).map(i => ({
            id: `${i.id}`, platform: i.platform, title: i.title, summary: i.digest, moodTag: i.moodTag,
            createdAtMs: i.createdAtMs, tokensUsed: i.tokensUsed, simulatedSurf: true, publicCommentSent: false,
          })),
          peerProfiles: memory.listIsolatedPeerProfiles().map(p => ({
            scopeKey: p.scopeKey, scopeType: p.surface === 'group' ? 'social_group' : 'social_dm',
            displayName: p.nicknameOrTitle || maskIdentifier(p.externalId), maskedPeerId: maskIdentifier(p.externalId),
            interactionCount: p.interactionCount, lastActiveAtMs: p.updatedAtMs, summaryNote: p.summaryMemo, isolatedFromOwnerMain: true,
          })),
        },
      })
    },
    clearSocialScope(scopeKey) {
      const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      if (!isIsolatedSocialScopeKey(scopeKey)) return Promise.resolve({ ok: false, code: 'FORBIDDEN_SCOPE', message: 'Only social_dm:* and social_group:* can be cleared.' })
      return Promise.resolve(
        memory.clearIsolatedSocialScope(scopeKey)
          ? { ok: true, value: { clearedScopeKey: scopeKey, remainingPeers: memory.listIsolatedPeerProfiles().length } }
          : { ok: false, code: 'NOT_FOUND', message: 'Scope not found.' },
      )
    },
    triggerPanicSilent() {
      const t0 = now(); const denied = checkOwner(); if (denied) return Promise.resolve(denied)
      const wasSilent = s.silentLatchActive
      s.silentLatchActive = true; s.activeDeliveryTarget = 'silent'; s.revision += 1; s.onSilentLatch?.(true)
      const atMs = now()
      if (!wasSilent) deps.emitSilentChanged?.(true)
      return Promise.resolve({ ok: true, value: { silent: true, activeDeliveryTarget: 'silent', triggeredAtMs: atMs, elapsedMs: Math.max(0, atMs - t0), eventName: SILENT_CHANGED_EVENT } })
    },
  }
}

/** Typert `@Remote` Host service exposing `avenloQq` endpoints exclusively to `owner` principals. */
export class QqCompanionUiService extends TypertRemoteService {
  readonly #impl: QqCompanionUiRemote
  /** Register `avenloQq` remote methods on `ctx`.
   * @param ctx - Active Cordis context.
   * @param impl - Underlying `QqCompanionUiRemote` implementation.
   */
  constructor(ctx: Context, impl: QqCompanionUiRemote) { super(ctx, 'avenloQqUi', { namespace: 'avenloQq' }); this.#impl = impl }
  private requireOwner(): void {
    const kind = this.ctx.invocation?.peer.principal.kind
    if (kind !== 'owner') throw new Error(`avenloQq requires owner principal (received: ${kind ?? 'anonymous'})`)
  }
  /** Read the masked QQ companion overview and active budgets.
   * @returns Masked overview RPC result.
   */
  @Remote
  async getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.getOverview() }
  /** Commit CAS-checked QQ gateway, voice, and surf settings.
   * @param input - Settings save request.
   * @returns Updated overview.
   */
  @Remote
  async saveSettings(input: QqSettingsSaveRequest): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.saveSettings(input) }
  /** Synthesize a 24 kHz WAV audition clip.
   * @param input - Voice audition params.
   * @returns Base64 WAV audio result.
   */
  @Remote
  async auditionVoice(input: QqVoiceAuditionInput): Promise<RpcResult<{ durationMs: number; mimeType: 'audio/wav'; audioBase64: string }, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.auditionVoice(input) }
  /** List stored stickers.
   * @param filter - Optional sticker filter.
   * @returns Filtered sticker records.
   */
  @Remote
  async listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.listStickers(filter) }
  /** Update one sticker.
   * @param id - Sticker id.
   * @param patch - Fields to update.
   * @returns Updated sticker record.
   */
  @Remote
  async updateSticker(id: string, patch: QqStickerPatchInput): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.updateSticker(id, patch) }
  /** Delete one sticker.
   * @param id - Sticker id.
   * @returns Deleted id receipt.
   */
  @Remote
  async deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.deleteSticker(id) }
  /** List recent idle video surfing diary rows and isolated social peer profiles.
   * @returns Surf ledger and peer list.
   */
  @Remote
  async listSurfAndSocialLedger(): Promise<RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.listSurfAndSocialLedger() }
  /** Clear one isolated social scope.
   * @param scopeKey - Isolated social scope key.
   * @returns Cleared scope receipt.
   */
  @Remote
  async clearSocialScope(scopeKey: string): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.clearSocialScope(scopeKey) }
  /** Engage the `< 10 ms` outbound QQ panic-silent latch.
   * @returns Panic-silent receipt.
   */
  @Remote
  async triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>> { this.requireOwner(); return this.#impl.triggerPanicSilent() }
}
