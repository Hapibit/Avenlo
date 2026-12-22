export * from './types.ts'
export * from './memory-lens.ts'
export * from './voice-queue.ts'
export * from './vision-router.ts'
export * from './stickers-store.ts'
export * from './media-guard.ts'
export * from './video-surf.ts'
export * from './onebot-client.ts'
export * from './remote.ts'

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  asQqUserId,
  PANIC_SILENT_EVENT,
  SILENT_CHANGED_EVENT,
  type DshHostContextLike,
  type InboundQqMessage,
  type QqCompanionUiRemote,
  type QqGroupId,
  type QqTtsBackend,
  type QqTurnPrincipal,
} from './types.ts'
import { GroupBatchCoalescer, QqMemoryAdapter, resolveQqTurnPrincipal } from './memory-lens.ts'
import { QqStickerVault } from './stickers-store.ts'
import { CompanionSurfLedger } from './video-surf.ts'
import { QqOneBotClient } from './onebot-client.ts'
import {
  createQqVoiceQueue,
  decodeMp3ToPcm24k,
  DEFAULT_VOICE,
  encodePcm16LeToWavBase64,
  synthesizeBailianPcm24k,
  synthesizeBreezeMp3,
  synthesizeDoubaoSeed2Pcm24k,
  synthesizeEdgeWhalePcm24k,
  TARGET_SILK_SAMPLE_RATE,
  type QqVoiceQueue,
  type SaySegment,
} from './voice-queue.ts'
import {
  createQqCompanionUiRemote,
  QqCompanionUiService,
  type QqRemoteConfigState,
} from './remote.ts'

export const name = 'avenlo-qq'

/** Deployment configuration accepted by `@deepseek-ai/dsh-avenlo-qq`. */
export interface AvenloQqPluginConfig {
  /** OneBot v11 WebSocket endpoint URL (`ws://` or `wss://`). */
  readonly onebotWsUrl?: string
  /** Optional Bearer token authenticating the OneBot v11 WebSocket connection. */
  readonly onebotToken?: string
  /** Bot's own QQ user identifier used for self-echo suppression and `@bot` detection. */
  readonly botQqId?: string
  /** Verified owner QQ user identifier bound to the `owner_main` trust partition. */
  readonly ownerQqId?: string
  /** Active cloud TTS synthesis backend (`'edge-whale'` zero-key default). */
  readonly ttsBackend?: 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'
  /** Cloud TTS API key (or `appId:accessToken` pair for Doubao Seed-TTS 2.0). */
  readonly ttsApiKey?: string
  /** Optional explicit Doubao Seed-TTS 2.0 AppID when `ttsApiKey` holds only the AccessToken. */
  readonly doubaoAppId?: string
  /** Default speaker or cloned voice identifier for outbound QQ voice bars. */
  readonly defaultVoice?: string
  /** Speech rate multiplier clamped to `[0.75, 1.50]`. */
  readonly speechRate?: number
  /** Whether `L2/L3` idle Bilibili and Douyin read-only surfing is enabled. */
  readonly surfEnabled?: boolean
}

/** Programmatic runtime hooks and clock/coalescer overrides for `createAvenloQqRuntime`. */
export interface AvenloQqRuntimeOptions {
  readonly groupQuietMs?: number | undefined
  readonly groupMaxWaitMs?: number | undefined
  readonly reconnectDelayMs?: number | undefined
  readonly nowMs?: (() => number) | undefined
  readonly onReadyBatch?: ((messages: readonly InboundQqMessage[], principal: QqTurnPrincipal) => void) | undefined
}

/** Runtime handle returned by `createAvenloQqRuntime`. */
export interface AvenloQqRuntime {
  readonly memory: QqMemoryAdapter
  readonly stickers: QqStickerVault
  readonly surf: CompanionSurfLedger
  readonly coalescer: GroupBatchCoalescer
  readonly voiceQueue: QqVoiceQueue
  readonly remote: QqCompanionUiRemote
  connectGateway(): Promise<void>
  syncExternalSilent(silent: boolean): void
  dispose(): void
}

export const Config: Schema<AvenloQqPluginConfig> = Schema.object({
  onebotWsUrl: Schema.string().default('ws://127.0.0.1:3001'),
  onebotToken: Schema.string(),
  botQqId: Schema.string(),
  ownerQqId: Schema.string().default(''),
  ttsBackend: Schema.union(['edge-whale', 'breeze', 'bailian', 'doubao-seed-2'] as const).default('edge-whale'),
  ttsApiKey: Schema.string(),
  doubaoAppId: Schema.string(),
  defaultVoice: Schema.string().default(DEFAULT_VOICE),
  speechRate: Schema.number().min(0.75).max(1.5).default(1.15),
  surfEnabled: Schema.boolean().default(false),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloQqUi: QqCompanionUiService
  }
}

/**
 * Construct the Avenlo QQ runtime over `ctx.avenloCoreDb`, wiring OneBot v11, TTS queue, group coalescer, and UI Remote.
 * @param ctx - Host Cordis context providing `avenloCoreDb` and optional speech/LLM services.
 * @param cfg - Validated plugin configuration.
 * @param runtimeOpts - Optional programmatic batch listener, clock, and coalescer timing overrides.
 * @returns Initialized `AvenloQqRuntime` handle.
 */
export function createAvenloQqRuntime(
  ctx: DshHostContextLike,
  cfg: AvenloQqPluginConfig = {},
  runtimeOpts: AvenloQqRuntimeOptions = {},
): AvenloQqRuntime {
  const log = ctx.logger?.('avenlo-qq')
  if (!ctx.avenloCoreDb) {
    throw new Error('avenlo-qq requires ctx.avenloCoreDb ($DSH_HOME/avenlo/avenlo-core.sqlite)')
  }
  const nowFn = runtimeOpts.nowMs ?? Date.now
  const memory = new QqMemoryAdapter(ctx.avenloCoreDb)
  const stickers = new QqStickerVault(ctx.avenloCoreDb)
  const surf = new CompanionSurfLedger(ctx.avenloCoreDb)
  const coalescer = new GroupBatchCoalescer({
    ...(runtimeOpts.groupQuietMs !== undefined ? { minQuietMs: runtimeOpts.groupQuietMs } : {}),
    ...(runtimeOpts.groupMaxWaitMs !== undefined ? { maxWaitMs: runtimeOpts.groupMaxWaitMs } : {}),
  })
  const groupTimers = new Map<QqGroupId, ReturnType<typeof setTimeout>>()

  if (cfg.ownerQqId?.trim()) {
    memory.bindVerifiedOwner(asQqUserId(cfg.ownerQqId.trim()), 'Owner')
  }

  let client: QqOneBotClient | null = null
  let disposed = false
  let nonSilentTarget: 'desktop_pet' | 'qq_owner_dm' = 'desktop_pet'

  const clearGroupTimers = (): void => {
    for (const timer of groupTimers.values()) clearTimeout(timer)
    groupTimers.clear()
  }

  const handleReadyBatch = (batch: readonly InboundQqMessage[]): void => {
    const first = batch[0]
    if (!first || disposed) return
    const principal = resolveQqTurnPrincipal({ messages: batch, verifiedOwnerQqId: memory.getVerifiedOwnerQqId() })
    if (principal.scopeKey !== 'owner_main') {
      memory.upsertPeerProfile({
        scopeKey: principal.scopeKey,
        surface: principal.surface === 'qq_group' ? 'group' : 'dm',
        externalId: principal.groupId ?? first.senderId,
        nicknameOrTitle: first.senderNickname,
        nowMs: first.receivedAtMs,
      })
    }
    runtimeOpts.onReadyBatch?.(batch, principal)
  }

  const scheduleGroupPoll = (groupId: QqGroupId): void => {
    const prev = groupTimers.get(groupId)
    if (prev) clearTimeout(prev)
    const delay = coalescer.nextDueDelayMs(groupId, nowFn())
    if (delay === null) {
      groupTimers.delete(groupId)
      return
    }
    groupTimers.set(
      groupId,
      setTimeout(() => {
        groupTimers.delete(groupId)
        if (disposed) return
        const now = nowFn()
        const polled = coalescer.pollDue(groupId, now)
        if (polled.ready) handleReadyBatch(polled.ready)
        else if (coalescer.nextDueDelayMs(groupId, now) !== null) scheduleGroupPoll(groupId)
      }, delay + 10),
    )
  }

  const synthesizePcm = async (req: {
    backend: QqTtsBackend
    voiceId: string
    speechRate: number
    seg: SaySegment
    apiKey: string | null
    context?: string | undefined
  }): Promise<Buffer> => {
    if (req.backend === 'breeze') {
      const mp3 = await synthesizeBreezeMp3({
        apiKey: req.apiKey ?? '',
        voice: req.voiceId,
        text: req.seg.text,
        speed: req.speechRate,
      })
      return decodeMp3ToPcm24k(mp3)
    }
    if (req.backend === 'bailian') {
      return synthesizeBailianPcm24k({
        apiKey: req.apiKey ?? '',
        voice: req.voiceId,
        text: req.seg.text,
        instruction: req.seg.tone,
      })
    }
    if (req.backend === 'doubao-seed-2') {
      const rawKey = req.apiKey ?? ''
      const colonIdx = rawKey.indexOf(':')
      const appId = cfg.doubaoAppId?.trim() || (colonIdx > 0 ? rawKey.slice(0, colonIdx) : '')
      const accessToken = colonIdx > 0 ? rawKey.slice(colonIdx + 1) : rawKey
      return synthesizeDoubaoSeed2Pcm24k({
        appId,
        accessToken,
        speaker: req.voiceId,
        text: req.seg.text,
        tone: req.seg.tone,
        context: req.context,
      })
    }
    if (ctx.avenloReminderSpeech && req.voiceId === DEFAULT_VOICE) {
      return ctx.avenloReminderSpeech.synthesize(req.seg.text, AbortSignal.timeout(20_000))
    }
    return synthesizeEdgeWhalePcm24k({ text: req.seg.text, voice: req.voiceId, speechRate: req.speechRate })
  }

  const rebuildGateway = (connectNow: boolean): void => {
    client?.dispose()
    client = null
    if (disposed || !configState.botQq || !configState.wsUrl) return
    client = new QqOneBotClient({
      wsUrl: configState.wsUrl,
      token: configState.oneBotToken,
      selfQqId: configState.botQq,
      ...(runtimeOpts.reconnectDelayMs !== undefined ? { reconnectDelayMs: runtimeOpts.reconnectDelayMs } : {}),
      onMessage: (msg) => {
        const pushed = coalescer.push(msg)
        if (pushed.ready) {
          if (msg.groupId) {
            const t = groupTimers.get(msg.groupId)
            if (t) {
              clearTimeout(t)
              groupTimers.delete(msg.groupId)
            }
          }
          handleReadyBatch(pushed.ready)
        } else if (msg.groupId) {
          scheduleGroupPoll(msg.groupId)
        }
      },
      log,
    })
    client.setSilentLatch(configState.silentLatchActive)
    if (connectNow) {
      void client.connect().then(undefined, (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        log?.warn?.(`[avenlo-qq] gateway connect warning: ${msg}`)
      })
    }
  }

  const configState: QqRemoteConfigState = {
    availability: 'available',
    revision: 1,
    gatewayStatus: () => (client ? client.status : 'disconnected'),
    botQq: cfg.botQqId?.trim() ?? '',
    ownerQq: cfg.ownerQqId?.trim() ?? '',
    wsUrl: cfg.onebotWsUrl?.trim() ?? 'ws://127.0.0.1:3001',
    oneBotToken: cfg.onebotToken?.trim() || null,
    activeDeliveryTarget: 'desktop_pet',
    silentLatchActive: false,
    ttsBackend: cfg.ttsBackend ?? 'edge-whale',
    ttsVoiceId: cfg.defaultVoice ?? DEFAULT_VOICE,
    ttsSpeechRate: typeof cfg.speechRate === 'number' && Number.isFinite(cfg.speechRate) ? cfg.speechRate : 1.15,
    ttsApiKey: cfg.ttsApiKey?.trim() || null,
    surfEnabled: cfg.surfEnabled ?? false,
    onSilentLatch: (silent) => {
      if (!silent && configState.activeDeliveryTarget !== 'silent') nonSilentTarget = configState.activeDeliveryTarget
      client?.setSilentLatch(silent)
    },
    onGatewayConfigChanged: () => {
      rebuildGateway(true)
    },
    synthesizeAuditionWavBase64: async (req) => {
      const pcm = await synthesizePcm({
        backend: req.backend,
        voiceId: req.voiceId,
        speechRate: req.speechRate,
        seg: { text: req.text },
        apiKey: req.apiKey,
      })
      const durationMs = Math.max(120, Math.round(((pcm.byteLength / 2) / TARGET_SILK_SAMPLE_RATE) * 1_000))
      return { durationMs, audioBase64: encodePcm16LeToWavBase64(pcm, TARGET_SILK_SAMPLE_RATE) }
    },
  }

  rebuildGateway(false)

  const voiceQueue = createQqVoiceQueue({
    log,
    now: nowFn,
    voiceSignature: () => `${configState.ttsBackend}:${configState.ttsVoiceId}:${configState.ttsSpeechRate}`,
    synthesizeSegmentToPcm24k: (seg, context) => synthesizePcm({
      backend: configState.ttsBackend,
      voiceId: configState.ttsVoiceId,
      speechRate: configState.ttsSpeechRate,
      seg,
      apiKey: configState.ttsApiKey,
      context,
    }),
  })

  const remote: QqCompanionUiRemote = createQqCompanionUiRemote({
    config: configState,
    memory,
    stickers,
    surf,
    nowMs: nowFn,
    emitSilentChanged: (silent) => {
      ctx.emit?.(SILENT_CHANGED_EVENT, silent)
    },
  })

  return {
    memory,
    stickers,
    surf,
    coalescer,
    voiceQueue,
    remote,
    connectGateway: () => client?.connect() ?? Promise.resolve(),
    syncExternalSilent(silent: boolean): void {
      if (configState.silentLatchActive === silent) return
      if (silent && configState.activeDeliveryTarget !== 'silent') nonSilentTarget = configState.activeDeliveryTarget
      configState.silentLatchActive = silent
      configState.activeDeliveryTarget = silent ? 'silent' : nonSilentTarget
      configState.revision += 1
      client?.setSilentLatch(silent)
    },
    dispose: () => {
      disposed = true
      clearGroupTimers()
      client?.dispose()
      client = null
    },
  }
}

function parseSilentEventPayload(payload: unknown): boolean | null {
  if (typeof payload === 'boolean') return payload
  if (typeof payload === 'object' && payload !== null && 'silent' in payload && typeof payload.silent === 'boolean') {
    return payload.silent
  }
  return null
}

/**
 * Mount `@deepseek-ai/dsh-avenlo-qq` on a Host Cordis context when `ctx.avenloCoreDb` is available.
 * @param ctx - Host Cordis context.
 * @param cfg - Validated plugin configuration.
 */
export function apply(ctx: Context & DshHostContextLike, cfg: AvenloQqPluginConfig = {}): void {
  if (!ctx.avenloCoreDb) return
  const runtime = createAvenloQqRuntime(ctx, cfg)
  const service = new QqCompanionUiService(ctx, runtime.remote)
  void runtime.connectGateway().then(undefined, (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    ctx.logger('avenlo-qq').warn(`[avenlo-qq] connect skipped: ${msg}`)
  })
  const onSilentChanged = (payload: unknown): void => {
    const nextSilent = parseSilentEventPayload(payload)
    if (nextSilent !== null) runtime.syncExternalSilent(nextSilent)
  }
  const onPanicSilent = (payload: unknown): void => {
    const nextSilent = parseSilentEventPayload(payload)
    if (nextSilent !== false) runtime.syncExternalSilent(true)
  }
  const offSilent = ctx.on(SILENT_CHANGED_EVENT, onSilentChanged)
  const offPanic = ctx.on(PANIC_SILENT_EVENT, onPanicSilent)
  ctx.effect(() => () => {
    void service
    offSilent()
    offPanic()
    runtime.dispose()
  })
}
