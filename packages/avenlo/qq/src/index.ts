export * from './types.ts'
export * from './config-store.ts'
export * from './memory-lens.ts'
export * from './owner-memory-bridge.ts'
export * from './scope-turn-queue.ts'
export * from './media-preprocess.ts'
export * from './voice-queue.ts'
export * from './vision-router.ts'
export * from './stickers-store.ts'
export * from './media-guard.ts'
export * from './video-surf.ts'
export {
  createQqSurfOrchestrator,
  runDouyinIdleSurfTick,
  watchBiliVideoFrames,
  type BiliFrameWatchResult,
  type QqSurfOrchestrator,
  type SurfTickResult,
} from './bili-frame-watcher.ts'
export * from './onebot-client.ts'
export * from './qq-onebot-codec.ts'
export * from './qq-humanize.ts'
export * from './qq-chat-service.ts'
export * from './qq-history.ts'
export * from './qq-memory-curator.ts'
export * from './qq-proactive-reachout.ts'
export * from './qq-promise-capture.ts'
export * from './qq-agent-bridge.ts'
export * from './qq-tools.ts'
export * from './qr-svg.ts'
export * from './napcat-webui.ts'
export * from './napcat-provisioner.ts'
export * from './napcat-local-import.ts'
export * from './bili-qr-login.ts'
export * from './login-coordinator.ts'
export * from './remote.ts'
export * from './turn-pipeline.ts'

import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { BiliQrLoginService } from './bili-qr-login.ts'
import { QqLoginCoordinator } from './login-coordinator.ts'
import {
  asQqUserId,
  DAILY_SURF_TOKENS_CAP,
  PANIC_SILENT_EVENT,
  SILENT_CHANGED_EVENT,
  type AttentionFocusState,
  type DshAttachmentsServiceLike,
  type DshHostContextLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type InboundQqPokeEvent,
  type QqCompanionUiRemote,
  type QqGatewayStatus,
  type QqGroupId,
  type QqTurnPrincipal,
  type VoiceAsrServiceLike,
} from './types.ts'
import { createQqSurfOrchestrator, isDouyinOffscreenDriver } from './bili-frame-watcher.ts'
import { QqConfigStore } from './config-store.ts'
import { GroupBatchCoalescer, QqMemoryAdapter, resolveQqTurnPrincipal } from './memory-lens.ts'
import { QqStickerVault } from './stickers-store.ts'
import { CompanionSurfLedger, runIdleSurfTick } from './video-surf.ts'
import { QqOneBotClient, type WebSocketLike } from './onebot-client.ts'
import { QqChatService } from './qq-chat-service.ts'
import { readDesktopOwnerMemories } from './qq-history.ts'
import {
  createQqPokeHandler,
  pickPrimaryOwnerAddress,
  QqOutboundRateLimiter,
  readCompanionLiveContext,
  type QqBehaviorConfig,
  type QqPokeOutcome,
} from './qq-humanize.ts'
import { createQqMemoryCurator } from './qq-memory-curator.ts'
import {
  createQqProactiveReachoutController,
} from './qq-proactive-reachout.ts'
import {
  createCompanionPromiseRecorder,
  type CompanionPromiseHost,
} from './qq-promise-capture.ts'
import { createQqOwnerAgentBridge, type QqOwnerAgentBridge } from './qq-agent-bridge.ts'
import { attachQqDesktopTools } from './qq-tools.ts'
import {
  createQqProactiveDeliveryController,
  isAttentionArbiterLike,
  isOptionalArbiterInjector,
  type OptionalArbiterInjector,
} from './proactive-delivery.ts'
import { createQqTurnPipeline, type QqTurnPipeline } from './turn-pipeline.ts'
import { selectConfiguredModelPreference } from './vision-router.ts'
import {
  createQqVoiceQueue,
  DEFAULT_VOICE,
  encodePcm16LeToWavBase64,
  synthesizeQqTtsPcm,
  TARGET_SILK_SAMPLE_RATE,
  type QqVoiceQueue,
} from './voice-queue.ts'
import {
  createQqCompanionUiRemote,
  QqCompanionUiService,
  type QqRemoteConfigState,
} from './remote.ts'
import {
  buildInitialRemoteConfigState,
  parseSilentEventPayload,
  readProactiveReachoutConfig,
  subscribeGlobalEvent,
  toPersistedSettingsInput,
} from './remote-helpers.ts'

export const name = 'avenlo-qq'
export const inject = ['avenloCoreDb']

const DEFAULT_MODEL_PROVIDER = 'deepseek-official'
const DEFAULT_MODEL_NAME = 'deepseek-flash'
const IDLE_SURF_INTERVAL_MS = 15 * 60_000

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
  readonly stateDir?: string | undefined
  readonly groupQuietMs?: number | undefined
  readonly groupMaxWaitMs?: number | undefined
  readonly reconnectDelayMs?: number | undefined
  readonly nowMs?: (() => number) | undefined
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined
  readonly createSocket?: ((url: string, headers: Record<string, string>) => Promise<WebSocketLike>) | undefined
  readonly surfFetchImpl?: typeof fetch | undefined
  readonly surfResolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly deferArbiterAttach?: boolean | undefined
  readonly agentSlowNoticeMs?: number | undefined
  readonly agentTaskTimeoutMs?: number | undefined
  readonly onReadyBatch?: ((messages: readonly InboundQqMessage[], principal: QqTurnPrincipal) => void) | undefined
}

/** Runtime handle returned by `createAvenloQqRuntime`. */
export interface AvenloQqRuntime {
  readonly memory: QqMemoryAdapter
  readonly stickers: QqStickerVault
  readonly surf: CompanionSurfLedger
  readonly chat: QqChatService
  readonly rateLimiter: QqOutboundRateLimiter
  readonly coalescer: GroupBatchCoalescer
  readonly voiceQueue: QqVoiceQueue
  readonly login: QqLoginCoordinator
  readonly biliLogin: BiliQrLoginService
  readonly agentBridge: QqOwnerAgentBridge
  readonly remote: QqCompanionUiRemote
  getGatewayStatus(): QqGatewayStatus
  isSilent(): boolean
  connectGateway(): Promise<void>
  handlePoke(event: InboundQqPokeEvent): Promise<QqPokeOutcome>
  attachAttentionArbiter(arbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']>): () => void
  deliverProactiveNudge(input: {
    readonly eventKey: string
    readonly category: string
    readonly text: string
    readonly focusState?: AttentionFocusState | undefined
    readonly afkMinutes?: number | undefined
    readonly hasActiveVoiceCall?: boolean | undefined
    readonly nowMs?: number | undefined
  }): Promise<{
    readonly delivered: boolean
    readonly surface: 'desktop_pet' | 'qq_owner_dm' | 'suppressed'
    readonly eventKey: string
    readonly reason?: string | undefined
  }>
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
  const configStore = new QqConfigStore(ctx.avenloCoreDb)
  const persisted = configStore.load()
  const persistedLastNonSilent = persisted?.lastNonSilentTarget ?? null
  const dbPathRaw = 'dbPath' in ctx.avenloCoreDb && typeof ctx.avenloCoreDb.dbPath === 'string'
    ? ctx.avenloCoreDb.dbPath.trim()
    : ''
  const hasDurableStateRoot = Boolean(runtimeOpts.stateDir?.trim()) || (Boolean(dbPathRaw) && dbPathRaw !== ':memory:')
  const stateDir = runtimeOpts.stateDir?.trim()
    || (dbPathRaw && dbPathRaw !== ':memory:' ? join(dirname(dbPathRaw), 'qq') : join(tmpdir(), 'avenlo-qq-state'))
  const memory = new QqMemoryAdapter(ctx.avenloCoreDb)
  const stickers = new QqStickerVault(
    ctx.avenloCoreDb,
    hasDurableStateRoot ? { blobDir: join(stateDir, 'stickers') } : undefined,
  )
  const surf = new CompanionSurfLedger(ctx.avenloCoreDb)
  const coalescer = new GroupBatchCoalescer({
    ...(runtimeOpts.groupQuietMs !== undefined ? { minQuietMs: runtimeOpts.groupQuietMs } : {}),
    ...(runtimeOpts.groupMaxWaitMs !== undefined ? { maxWaitMs: runtimeOpts.groupMaxWaitMs } : {}),
  })
  const groupTimers = new Map<QqGroupId, ReturnType<typeof setTimeout>>()

  interface CompanionSilentHost extends CompanionPromiseHost {
    silent?(): boolean
    setSilent?(nextSilent: boolean, signal?: AbortSignal): Promise<unknown>
  }
  interface OptionalServiceMap {
    avenloAttentionArbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']>
    avenloVoicePresence: NonNullable<DshHostContextLike['avenloVoicePresence']>
    llm: DshLlmServiceLike
    attachments: DshAttachmentsServiceLike
    avenloVoiceAsr: VoiceAsrServiceLike
    avenloMemoryDigest: NonNullable<DshHostContextLike['avenloMemoryDigest']>
    agentDefaultModel: NonNullable<DshHostContextLike['agentDefaultModel']>
    avenloCompanion: CompanionSilentHost
    avenloDouyinOffscreen: unknown
  }
  const readService = <K extends keyof OptionalServiceMap>(key: K): OptionalServiceMap[K] | undefined => {
    if (typeof ctx.get === 'function') {
      const lookedUp = ctx.get(key)
      if (lookedUp !== undefined) return lookedUp as OptionalServiceMap[K]
      const desc = Object.getOwnPropertyDescriptor(ctx, key)
      if (desc && 'value' in desc && desc.value !== undefined) return desc.value as OptionalServiceMap[K]
      return undefined
    }
    const direct: unknown = Reflect.get(ctx, key)
    return direct !== undefined ? (direct as OptionalServiceMap[K]) : undefined
  }

  const initialOwnerQq = persisted?.ownerQq.trim() || cfg.ownerQqId?.trim() || ''
  if (initialOwnerQq) {
    try {
      memory.bindVerifiedOwner(asQqUserId(initialOwnerQq), 'Owner', nowFn())
    } catch (err) {
      log?.warn?.(`[avenlo-qq] skipped invalid ownerQqId on startup: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  let client: QqOneBotClient | null = null
  let disposed = false
  let emittingSilentEvent = false
  let nonSilentTarget: 'desktop_pet' | 'qq_owner_dm' = persisted?.activeDeliveryTarget && persisted.activeDeliveryTarget !== 'silent'
    ? persisted.activeDeliveryTarget
    : (persistedLastNonSilent ?? 'desktop_pet')
  let turnPipeline: QqTurnPipeline | null = null
  let agentBridge: QqOwnerAgentBridge | null = null
  let ownerDispatchChain: Promise<void> = Promise.resolve()

  const clearGroupTimers = (): void => {
    for (const timer of groupTimers.values()) clearTimeout(timer)
    groupTimers.clear()
  }

  const runTurnPipeline = (batch: readonly InboundQqMessage[], principal: QqTurnPrincipal): void => {
    if (!turnPipeline) return
    void turnPipeline.processBatch(batch, principal).then(undefined, (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      const causeDetail = err instanceof Error && err.cause instanceof Error ? ` (cause: ${err.cause.message})` : ''
      log?.warn?.(`[avenlo-qq] turn pipeline error: ${msg}${causeDetail}`)
    })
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
    if (principal.scopeKey === 'owner_main' && agentBridge) {
      const bridge = agentBridge
      ownerDispatchChain = ownerDispatchChain.then(async () => {
        if (disposed) return
        const outcome = await bridge.tryHandleOwnerBatch(batch, principal)
        if (!outcome.handled) runTurnPipeline(batch, principal)
      }).then(undefined, (err: unknown) => {
        log?.warn?.(`[avenlo-qq] owner agent dispatch warning: ${err instanceof Error ? err.message : String(err)}`)
      })
      return
    }
    runTurnPipeline(batch, principal)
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

  const readCompanionContext = () => readCompanionLiveContext(readService('avenloCompanion'), nowFn(), log)
  const getPrimaryOwnerAddress = () => pickPrimaryOwnerAddress(readCompanionContext(), nowFn())
  const rateLimiter = new QqOutboundRateLimiter({ nowMs: nowFn })
  const getBehaviorConfig = (): QqBehaviorConfig => ({
    autoReplyEnabled: configState.autoReplyEnabled ?? true,
    groupReplyMode: configState.groupReplyMode ?? 'smart',
    voiceReplyMode: configState.voiceReplyMode ?? 'balanced',
    allowStrangerPrivate: configState.allowStrangerPrivate ?? true,
    pokeBackEnabled: configState.pokeBackEnabled ?? true,
    biliShareToOwnerEnabled: configState.biliShareToOwnerEnabled ?? true,
    bubbleHumanizeEnabled: configState.bubbleHumanizeEnabled ?? true,
  })
  const chat = new QqChatService({
    sql: ctx.avenloCoreDb,
    memory,
    rateLimiter,
    getClient: () => client,
    getBotQq: () => configState.botQq,
    getOwnerQqFallback: () => configState.ownerQq,
    getSelfName: () => readCompanionContext()?.name || 'Avenlo',
    getOwnerAddress: getPrimaryOwnerAddress,
    isSilent: () => configState.silentLatchActive,
    nowMs: nowFn,
    log,
  })
  const handlePoke = createQqPokeHandler({
    memory,
    rateLimiter,
    chat,
    getClient: () => client,
    getBotQq: () => configState.botQq,
    getBehaviorConfig,
    getCompanionContext: readCompanionContext,
    isSilent: () => configState.silentLatchActive,
    isDisposed: () => disposed,
    nowMs: nowFn,
    log,
  })

  const rebuildGateway = (connectNow: boolean): void => {
    client?.dispose()
    client = null
    if (disposed || !configState.botQq || !configState.wsUrl) return
    client = new QqOneBotClient({
      wsUrl: configState.wsUrl,
      token: configState.oneBotToken,
      selfQqId: configState.botQq,
      ...(runtimeOpts.reconnectDelayMs !== undefined ? { reconnectDelayMs: runtimeOpts.reconnectDelayMs } : {}),
      ...(runtimeOpts.createSocket !== undefined ? { createSocket: runtimeOpts.createSocket } : {}),
      onMessage: (msg) => {
        const principalPreview = resolveQqTurnPrincipal({
          messages: [msg],
          verifiedOwnerQqId: memory.getVerifiedOwnerQqId(),
        })
        if (msg.messageId.trim() && memory.hasProcessedMessageId(principalPreview.scopeKey, msg.messageId)) {
          return
        }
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
      onPoke: (poke) => {
        void handlePoke(poke).then(undefined, (err: unknown) => {
          log?.warn?.(`[avenlo-qq] poke handler warning: ${err instanceof Error ? err.message : String(err)}`)
        })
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

  let safetyAcknowledged = persisted?.safetyAcknowledged ?? false
  let onebotMode: 'managed' | 'external' = persisted?.onebotMode ?? 'managed'
  let webuiUrl = persisted?.webuiUrl ?? ''
  let webuiToken: string | null = persisted?.webuiToken ?? null
  let mirrorBase = persisted?.mirrorBase ?? ''

  const persistConfig = (): void => {
    const resolvedLastNonSilent: 'desktop_pet' | 'qq_owner_dm' = configState.activeDeliveryTarget !== 'silent'
      ? configState.activeDeliveryTarget
      : (configState.lastNonSilentTarget ?? nonSilentTarget)
    nonSilentTarget = resolvedLastNonSilent
    configState.lastNonSilentTarget = resolvedLastNonSilent
    configStore.save(toPersistedSettingsInput(configState, {
      lastNonSilentTarget: resolvedLastNonSilent,
      safetyAcknowledged,
      onebotMode,
      webuiUrl,
      webuiToken,
      mirrorBase,
    }), nowFn())
  }

  const configState: QqRemoteConfigState = buildInitialRemoteConfigState({
    persisted,
    cfg,
    initialOwnerQq,
    nonSilentTarget,
    callbacks: {
      gatewayStatus: () => (client ? client.status : 'disconnected'),
      onSilentLatch: (silent) => {
        if (silent) {
          turnPipeline?.cancelInFlight()
          agentBridge?.handlePanicSilent()
        }
        if (!silent && configState.activeDeliveryTarget !== 'silent') {
          nonSilentTarget = configState.activeDeliveryTarget
          configState.lastNonSilentTarget = nonSilentTarget
        }
        client?.setSilentLatch(silent)
      },
      onOwnerRebound: (prevOwnerQq, nextOwnerQq) => {
        chat.handleOwnerRebound(prevOwnerQq, nextOwnerQq)
        turnPipeline?.cancelScope('owner_main')
        agentBridge?.handleOwnerRebound()
      },
      onOwnerAgentModeChanged: (nextMode) => {
        agentBridge?.handleModeChanged(nextMode)
      },
      onGatewayConfigChanged: () => {
        rebuildGateway(true)
      },
      onSettingsPersisted: () => {
        persistConfig()
      },
      synthesizeAuditionWavBase64: async (req) => {
        const pcm = await synthesizeQqTtsPcm({
          backend: req.backend,
          voiceId: req.voiceId,
          speechRate: req.speechRate,
          seg: { text: req.text },
          apiKey: req.apiKey,
          doubaoAppId: configState.doubaoAppId,
        })
        const durationMs = Math.max(120, Math.round(((pcm.byteLength / 2) / TARGET_SILK_SAMPLE_RATE) * 1_000))
        return { durationMs, audioBase64: encodePcm16LeToWavBase64(pcm, TARGET_SILK_SAMPLE_RATE) }
      },
    },
  })

  rebuildGateway(false)

  const voiceQueue = createQqVoiceQueue({
    log,
    now: nowFn,
    voiceSignature: () => `${configState.ttsBackend}:${configState.ttsVoiceId}:${configState.ttsSpeechRate}`,
    synthesizeSegmentToPcm24k: (seg, context) => synthesizeQqTtsPcm({
      backend: configState.ttsBackend,
      voiceId: configState.ttsVoiceId,
      speechRate: configState.ttsSpeechRate,
      seg,
      apiKey: configState.ttsApiKey,
      doubaoAppId: configState.doubaoAppId,
      context,
    }),
  })

  const proactive = createQqProactiveDeliveryController({
    memory,
    getClient: () => client,
    getActiveDeliveryTarget: () => configState.activeDeliveryTarget,
    isSilentLatchActive: () => configState.silentLatchActive,
    isDisposed: () => disposed,
    getArbiterFromCtx: () => readService('avenloAttentionArbiter'),
    getVoicePresence: () => readService('avenloVoicePresence'),
    nowMs: nowFn,
    log,
  })
  const getFocusState = (): AttentionFocusState => proactive.getFocusState()

  const getModelSelection = () => selectConfiguredModelPreference(
    readService('agentDefaultModel')?.currentSelection(),
    readService('llm'),
    DEFAULT_MODEL_PROVIDER,
    DEFAULT_MODEL_NAME,
    log,
  )

  const recordOwnerPromise = createCompanionPromiseRecorder(() => readService('avenloCompanion'), log)
  turnPipeline = createQqTurnPipeline({
    memory,
    stickers,
    surf,
    voiceQueue,
    chat,
    rateLimiter,
    getBehaviorConfig,
    getCompanionContext: readCompanionContext,
    recallDesktopOwnerMemories: (query, limit) => readDesktopOwnerMemories(readService('avenloMemoryDigest'), query, limit, log),
    recordOwnerPromise,
    getBotQq: () => configState.botQq,
    ...(runtimeOpts.sleep !== undefined ? { sleep: runtimeOpts.sleep } : {}),
    getClient: () => client,
    getLlm: () => readService('llm'),
    getAttachments: () => readService('attachments'),
    getVoiceAsr: () => readService('avenloVoiceAsr'),
    getBiliCookie: () => biliLogin.getCookieHeader(),
    getDouyinOffscreenDriver: () => {
      const drv = readService('avenloDouyinOffscreen')
      return isDouyinOffscreenDriver(drv) ? drv : undefined
    },
    getFocusState,
    stateDir,
    getModelSelection,
    isSilent: () => configState.silentLatchActive, isDisposed: () => disposed,
    onTokenUsage: (provider, model, usage) => { try { ctx.emit?.('avenlo/token-usage-recorded', { source: 'qq', provider, model, ...usage, callCount: 1, estimated: false, occurredAtMs: nowFn() }) } catch (err: unknown) { log?.warn?.(`[avenlo-qq] token usage emit skipped: ${err instanceof Error ? err.message : String(err)}`) } },
    nowMs: nowFn,
    log,
  })

  const biliLogin = new BiliQrLoginService(ctx.avenloCoreDb, { nowMs: nowFn, log })
  const login = new QqLoginCoordinator({
    stateDir,
    sql: ctx.avenloCoreDb,
    bili: biliLogin,
    nowMs: nowFn,
    log,
    getConfig: () => ({
      safetyAcknowledged,
      onebotMode,
      webuiUrl,
      webuiToken,
      mirrorBase,
      wsUrl: configState.wsUrl,
      botQq: configState.botQq,
      oneBotToken: configState.oneBotToken,
    }),
    updateConfig: (patch) => {
      if (patch.safetyAcknowledged !== undefined) safetyAcknowledged = patch.safetyAcknowledged
      if (patch.onebotMode !== undefined) onebotMode = patch.onebotMode
      if (patch.webuiUrl !== undefined) webuiUrl = patch.webuiUrl
      if (patch.webuiToken !== undefined) webuiToken = patch.webuiToken
      if (patch.mirrorBase !== undefined) mirrorBase = patch.mirrorBase
      configState.revision += 1
      persistConfig()
    },
    onQqAuthenticated: ({ wsUrl, oneBotToken, botQq }) => {
      configState.wsUrl = wsUrl
      configState.oneBotToken = oneBotToken
      configState.botQq = botQq
      configState.revision += 1
      persistConfig()
      rebuildGateway(true)
    },
    onDisconnectGateway: () => {
      client?.dispose()
      client = null
    },
    isGatewayConnected: () => client?.status === 'connected',
  })

  const surfOrchestrator = createQqSurfOrchestrator({
    surf,
    memory,
    chat,
    rateLimiter,
    runBiliTick: opts => runIdleSurfTick({
      surf,
      focusState: opts.focusState,
      manualTrigger: opts.manualTrigger,
      dailyTokensCap: DAILY_SURF_TOKENS_CAP,
      frameCount: configState.surfFrameCount ?? 4,
      llm: readService('llm'),
      attachments: readService('attachments'),
      preferredSelection: getModelSelection(),
      nowMs: opts.nowMs,
      fetchImpl: runtimeOpts.surfFetchImpl,
      resolveHostIps: runtimeOpts.surfResolveHostIps,
      getBiliCookie: () => biliLogin.getCookieHeader(),
      shareToOwner: opts.shareToOwner,
      log,
    }),
    getClient: () => client,
    getFocusState,
    getBotQq: () => configState.botQq,
    getSelfName: () => readCompanionContext()?.name || 'Avenlo',
    getOwnerAddress: getPrimaryOwnerAddress,
    getCompanionContext: readCompanionContext,
    getQuietHours: () => readProactiveReachoutConfig(configState),
    isSurfEnabled: () => configState.surfEnabled,
    isShareToOwnerEnabled: () => configState.biliShareToOwnerEnabled ?? true,
    isSilent: () => configState.silentLatchActive,
    isDisposed: () => disposed,
    fetchImpl: runtimeOpts.surfFetchImpl,
    resolveHostIps: runtimeOpts.surfResolveHostIps,
    nowMs: nowFn,
    log,
  })
  const idleSurfTimer = setInterval(() => { surfOrchestrator.runIdleTickIfEligible() }, IDLE_SURF_INTERVAL_MS)
  idleSurfTimer.unref()

  const pendingCompanionSyncs = new Set<{ readonly target: boolean; echoSeen: boolean }>()

  const emitSilentEvent = (eventName: string, silent: boolean): void => {
    emittingSilentEvent = true
    try {
      ctx.emit?.(eventName, silent)
    } finally {
      emittingSilentEvent = false
    }
  }

  const syncCompanionSilent = async (silent: boolean): Promise<boolean> => {
    const comp = readService('avenloCompanion')
    if (typeof comp?.setSilent !== 'function') return false
    if (typeof comp.silent === 'function' && comp.silent() === silent) return false
    const entry = { target: silent, echoSeen: false }
    pendingCompanionSyncs.add(entry)
    const offProbe = subscribeGlobalEvent(ctx, SILENT_CHANGED_EVENT, (payload) => {
      if (parseSilentEventPayload(payload) === silent) entry.echoSeen = true
    })
    try {
      await comp.setSilent(silent)
    } catch (err) {
      log?.warn?.(`[avenlo-qq] sync companion.setSilent(${String(silent)}) failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      pendingCompanionSyncs.delete(entry)
      offProbe?.()
    }
    return entry.echoSeen
  }

  const proactiveReachout = createQqProactiveReachoutController({
    sql: ctx.avenloCoreDb,
    memory,
    chat,
    surf,
    rateLimiter,
    getConfig: () => readProactiveReachoutConfig(configState),
    getClient: () => client,
    getLlm: () => readService('llm'),
    getModelSelection,
    getCompanionContext: readCompanionContext,
    recallDesktopOwnerMemories: (query, limit) => readDesktopOwnerMemories(readService('avenloMemoryDigest'), query, limit, log),
    getBotQq: () => configState.botQq,
    getFocusLevel: getFocusState,
    isSilent: () => configState.silentLatchActive,
    isDisposed: () => disposed,
    nowMs: nowFn,
    log,
  })
  const memoryCurator = createQqMemoryCurator({
    sql: ctx.avenloCoreDb,
    memory,
    chat,
    getLlm: () => readService('llm'),
    getModelSelection,
    getOwnerAddress: getPrimaryOwnerAddress,
    nowMs: nowFn,
    log,
  })

  agentBridge = createQqOwnerAgentBridge({
    ctx,
    memory,
    chat,
    getClient: () => client,
    getMode: () => configState.ownerAgentMode ?? 'off',
    getPreferredSessionId: () => configState.ownerAgentSessionId ?? null,
    getBotQq: () => configState.botQq,
    getSelfName: () => readCompanionContext()?.name || 'Avenlo',
    recordOwnerPromise,
    isSilent: () => configState.silentLatchActive,
    isDisposed: () => disposed,
    ...(runtimeOpts.agentSlowNoticeMs !== undefined ? { slowNoticeMs: runtimeOpts.agentSlowNoticeMs } : {}),
    ...(runtimeOpts.agentTaskTimeoutMs !== undefined ? { taskTimeoutMs: runtimeOpts.agentTaskTimeoutMs } : {}),
    nowMs: nowFn,
    log,
  })
  const liveAgentBridge = agentBridge

  const remote: QqCompanionUiRemote = createQqCompanionUiRemote({
    config: configState,
    memory,
    stickers,
    surf,
    chat,
    login,
    proactiveReachout,
    memoryCurator,
    getOwnerAgentTaskStatus: () => liveAgentBridge.getTaskStatus(),
    listAvailableAgentSessions: () => liveAgentBridge.listAvailableSessions(),
    cancelOwnerAgentTask: () => liveAgentBridge.cancelOwnerAgentTask(),
    getSurfRuntimeStatus: () => surfOrchestrator.getRuntimeStatus(),
    triggerSurfNow: input => surfOrchestrator.triggerNow(input),
    nowMs: nowFn,
    emitSilentChanged: (silent) => {
      emitSilentEvent(SILENT_CHANGED_EVENT, silent)
    },
    emitPanicSilent: (silent) => {
      emitSilentEvent(PANIC_SILENT_EVENT, silent)
    },
    syncCompanionSilent,
  })

  if (!runtimeOpts.deferArbiterAttach) {
    const arbiterForChannel = readService('avenloAttentionArbiter')
    if (arbiterForChannel) proactive.attachAttentionArbiter(arbiterForChannel)
  }

  return {
    memory,
    stickers,
    surf,
    chat,
    rateLimiter,
    coalescer,
    voiceQueue,
    login,
    biliLogin,
    agentBridge: liveAgentBridge,
    remote,
    getGatewayStatus: () => (client ? client.status : 'disconnected'),
    isSilent: () => configState.silentLatchActive,
    connectGateway: () => client?.connect() ?? Promise.resolve(),
    handlePoke,
    attachAttentionArbiter: arbiter => proactive.attachAttentionArbiter(arbiter),
    deliverProactiveNudge: input => proactive.deliverProactiveNudge(input),
    syncExternalSilent(silent: boolean): void {
      if (emittingSilentEvent) return
      let isOwnSyncEcho = false
      for (const entry of pendingCompanionSyncs) {
        if (entry.target === silent) isOwnSyncEcho = true
      }
      if (isOwnSyncEcho || configState.silentLatchActive === silent) return
      if (silent && configState.activeDeliveryTarget !== 'silent') {
        nonSilentTarget = configState.activeDeliveryTarget
        configState.lastNonSilentTarget = nonSilentTarget
      }
      configState.silentLatchActive = silent
      configState.activeDeliveryTarget = silent ? 'silent' : (configState.lastNonSilentTarget ?? nonSilentTarget)
      configState.revision += 1
      client?.setSilentLatch(silent)
      if (silent) {
        turnPipeline.cancelInFlight()
        liveAgentBridge.handlePanicSilent()
      }
      persistConfig()
    },
    dispose: () => {
      disposed = true
      proactive.dispose()
      proactiveReachout.dispose()
      memoryCurator.dispose()
      clearInterval(idleSurfTimer)
      clearGroupTimers()
      liveAgentBridge.dispose()
      turnPipeline.dispose()
      login.dispose()
      client?.dispose()
      client = null
    },
  }
}

/**
 * Mount `@deepseek-ai/dsh-avenlo-qq` on a Host Cordis context when `ctx.avenloCoreDb` is available.
 * @param ctx - Host Cordis context.
 * @param cfg - Validated plugin configuration.
 */
export function apply(ctx: Context & DshHostContextLike, cfg: AvenloQqPluginConfig = {}): void {
  if (!ctx.avenloCoreDb) return
  const hasInjector = isOptionalArbiterInjector(ctx)
  const runtime = createAvenloQqRuntime(ctx, cfg, { deferArbiterAttach: hasInjector })
  const service = new QqCompanionUiService(ctx, runtime.remote)
  if (hasInjector) {
    const injector: OptionalArbiterInjector = ctx
    injector.inject(['avenloAttentionArbiter'], (arbScope) => {
      const rawArbiter = arbScope.get('avenloAttentionArbiter')
      if (!isAttentionArbiterLike(rawArbiter)) return
      const unregister = runtime.attachAttentionArbiter(rawArbiter)
      arbScope.effect(() => () => { unregister() })
    })
    const directArbiter: unknown = typeof ctx.get === 'function'
      ? (ctx.get('avenloAttentionArbiter') ?? ((): unknown => {
        const desc = Object.getOwnPropertyDescriptor(ctx, 'avenloAttentionArbiter')
        if (!desc || !('value' in desc)) return undefined
        const value: unknown = desc.value
        return value
      })())
      : Reflect.get(ctx, 'avenloAttentionArbiter')
    if (isAttentionArbiterLike(directArbiter)) {
      runtime.attachAttentionArbiter(directArbiter)
    }
  }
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
    runtime.syncExternalSilent(nextSilent !== false)
  }
  const offSilent = subscribeGlobalEvent(ctx, SILENT_CHANGED_EVENT, onSilentChanged) ?? (() => {})
  const offPanic = subscribeGlobalEvent(ctx, PANIC_SILENT_EVENT, onPanicSilent) ?? (() => {})
  let applyDisposed = false
  const disposeTools = attachQqDesktopTools(ctx, {
    chat: runtime.chat,
    surf: runtime.surf,
    getGatewayStatus: () => runtime.getGatewayStatus(),
    isSilent: () => runtime.isSilent(),
    isDisposed: () => applyDisposed,
    log: ctx.logger('avenlo-qq'),
  })
  ctx.effect(() => () => {
    void service
    applyDisposed = true
    disposeTools()
    offSilent()
    offPanic()
    runtime.dispose()
  })
}
