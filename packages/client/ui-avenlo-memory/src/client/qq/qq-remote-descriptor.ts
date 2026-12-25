import { z } from 'zod'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import { QQ_CHAT_REMOTE_METHODS } from './qq-remote-chat-descriptor.ts'
import {
  agentSessionOptionObject,
  OWNER_AGENT_MODE_ENUM,
  ownerAgentModeSchema,
  ownerAgentSessionIdSchema,
  ownerAgentTaskStatusObject,
  QQ_AGENT_REMOTE_METHODS,
} from './qq-remote-agent-descriptor.ts'
import {
  proactiveReachoutStatusObject,
  QQ_PROACTIVE_AND_MEMORIES_REMOTE_METHODS,
} from './qq-remote-proactive-descriptor.ts'

type SchemaFactory = () => z.ZodType

const lazySchema = (build: SchemaFactory): SchemaFactory => {
  let cached: z.ZodType | undefined
  return () => (cached ??= build())
}

const optStr = () => z.union([z.undefined(), z.string()]).readonly().optional()
const optBool = () => z.union([z.undefined(), z.literal(false), z.literal(true)]).readonly().optional()
const optNum = () => z.union([z.undefined(), z.number()]).readonly().optional()
const optNullableNum = () => z.union([z.undefined(), z.literal(null), z.number()]).readonly().optional()

const deliveryTarget = () => z.union([
  z.literal('desktop_pet'),
  z.literal('qq_owner_dm'),
  z.literal('silent'),
])
const ttsBackend = () => z.union([
  z.literal('bailian'),
  z.literal('edge-whale'),
  z.literal('breeze'),
  z.literal('doubao-seed-2'),
])
const gatewayStatus = () => z.union([
  z.literal('connected'),
  z.literal('reconnecting'),
  z.literal('disconnected'),
  z.literal('disabled'),
])
const groupReplyMode = () => z.union([
  z.literal('mention'),
  z.literal('smart'),
  z.literal('all'),
])
const voiceReplyMode = () => z.union([
  z.literal('text_only'),
  z.literal('rare'),
  z.literal('balanced'),
  z.literal('frequent'),
  z.literal('voice_first'),
])
const surfPlatformSchema = () => z.union([
  z.literal('auto'),
  z.literal('bilibili'),
  z.literal('douyin'),
])
const surfWatchModeSchema = () => z.union([
  z.literal('frames_vision'),
  z.literal('videoshot_only'),
  z.literal('metadata_only'),
  z.literal('chat_link'),
])

const surfStatusObject = () => z.object({
  enabled: z.boolean().readonly(),
  pausedUntilMs: z.union([z.literal(null), z.number()]).readonly(),
  douyinPausedUntilMs: optNullableNum(),
  lastSurfAt: z.union([z.literal(null), z.number()]).readonly(),
  lastReason: z.union([z.literal(null), z.string()]).readonly(),
  running: z.boolean().readonly(),
}).readonly()

const surfItemObject = () => z.object({
  id: z.string().readonly(),
  platform: z.union([z.literal('bilibili'), z.literal('douyin')]).readonly(),
  title: z.string().readonly(),
  summary: z.string().readonly(),
  moodTag: z.string().readonly(),
  createdAtMs: z.number().readonly(),
  tokensUsed: z.number().readonly(),
  simulatedSurf: z.literal(true).readonly(),
  publicCommentSent: z.literal(false).readonly(),
  videoId: optStr(),
  url: optStr(),
  author: optStr(),
  durationSec: optNum(),
  watchMode: z.union([z.undefined(), surfWatchModeSchema()]).readonly().optional(),
  framesSampled: optNum(),
  frameTimestampsSec: z.union([z.undefined(), z.array(z.number())]).readonly().optional(),
  sharedToOwner: optBool(),
})

const overviewObject = () => z.object({
  availability: z.union([z.literal('unavailable'), z.literal('available')]).readonly(),
  unavailableReason: optStr(),
  revision: z.number().readonly(),
  gatewayStatus: gatewayStatus().readonly(),
  maskedBotQq: z.string().readonly(),
  maskedOwnerQq: z.string().readonly(),
  wsUrl: z.string().readonly(),
  hasOneBotToken: z.boolean().readonly(),
  activeDeliveryTarget: deliveryTarget().readonly(),
  silentLatchActive: z.boolean().readonly(),
  ttsConfig: z.object({
    backend: ttsBackend().readonly(),
    voiceId: z.string().readonly(),
    speechRate: z.number().readonly(),
    hasApiKey: z.boolean().readonly(),
    nativeSilkAvailable: optBool(),
  }).readonly(),
  surfConfig: z.object({
    enabled: z.boolean().readonly(),
    publicCommentLockedOff: z.literal(true).readonly(),
    biliPausedUntilMs: z.union([z.literal(null), z.number()]).readonly(),
    douyinPausedUntilMs: optNullableNum(),
    dailyTokensUsed: z.number().readonly(),
    dailyTokensCap: z.literal(12000).readonly(),
    frameCount: optNum(),
  }).readonly(),
  surfStatus: surfStatusObject(),
  counts: z.object({
    stickersTotal: z.number().readonly(),
    peersTotal: z.number().readonly(),
    surfLogsToday: z.number().readonly(),
  }).readonly(),
  autoReplyEnabled: optBool(),
  groupReplyMode: z.union([z.undefined(), groupReplyMode()]).readonly().optional(),
  voiceReplyMode: z.union([z.undefined(), voiceReplyMode()]).readonly().optional(),
  allowStrangerPrivate: optBool(),
  pokeBackEnabled: optBool(),
  biliShareToOwnerEnabled: optBool(),
  bubbleHumanizeEnabled: optBool(),
  proactiveReachoutEnabled: optBool(),
  proactiveMinIntervalMinutes: optNum(),
  proactiveQuietStartHour: optNum(),
  proactiveQuietEndHour: optNum(),
  proactiveThreshold: optNum(),
  proactiveRate: optNum(),
  proactiveStatus: z.union([z.undefined(), proactiveReachoutStatusObject()]).readonly().optional(),
  ownerAgentMode: z.union([z.undefined(), ownerAgentModeSchema()]).readonly().optional(),
  ownerAgentSessionId: ownerAgentSessionIdSchema(),
  ownerAgentTask: z.union([z.undefined(), ownerAgentTaskStatusObject()]).readonly().optional(),
  availableAgentSessions: z.union([z.undefined(), z.array(agentSessionOptionObject()).readonly()]).readonly().optional(),
}).readonly()

const stickerObject = () => z.object({
  id: z.string().readonly(),
  caption: z.string().readonly(),
  tags: z.array(z.string()).readonly(),
  noRandom: z.boolean().readonly(),
  pinManual: z.boolean().readonly(),
  sizeBytes: z.number().readonly(),
  usageCount: z.number().readonly(),
  updatedAtMs: z.number().readonly(),
  previewDataUrl: optStr(),
}).readonly()

const rpcErr = (codeSchema: z.ZodType) => z.object({
  ok: z.literal(false).readonly(),
  code: codeSchema.readonly(),
  message: z.string().readonly(),
  currentRevision: optNum(),
  fieldErrors: z.union([z.undefined(), z.record(z.string(), z.string())]).readonly().optional(),
})

const rpcResult = (valueSchema: z.ZodType, codeSchema: z.ZodType, errorFirst = false) => (
  errorFirst
    ? z.union([rpcErr(codeSchema), z.object({ ok: z.literal(true).readonly(), value: valueSchema })])
    : z.union([z.object({ ok: z.literal(true).readonly(), value: valueSchema }), rpcErr(codeSchema)])
)

const codesOf = (codes: readonly [string, ...string[]]): z.ZodType => (
  codes.length === 1
    ? z.literal(codes[0])
    : z.union(codes.map(code => z.literal(code)))
)

const JSON_SCHEMA_ERROR = 'typert tool schema: selected dictionaries require string keys and unconstrained JSON values'
const REMOTE_FILE = 'packages/avenlo/qq/src/remote.ts'
const TTS_BACKEND_ENUM = ['bailian', 'edge-whale', 'breeze', 'doubao-seed-2']
const DELIVERY_ENUM = ['desktop_pet', 'qq_owner_dm', 'silent']
const GROUP_REPLY_MODE_ENUM = ['mention', 'smart', 'all']
const VOICE_REPLY_MODE_ENUM = ['text_only', 'rare', 'balanced', 'frequent', 'voice_first']
const SURF_PLATFORM_ENUM = ['auto', 'bilibili', 'douyin']
const LOGIN_PHASE_ENUM: readonly [string, ...string[]] = [
  'idle',
  'need_provision',
  'generating_qrcode',
  'waiting_qrcode',
  'qrcode_scanned',
  'initializing',
  'reconnecting',
  'offline',
  'ready',
]
const INSTALL_JOB_STATE_ENUM: readonly [string, ...string[]] = ['idle', 'running', 'done', 'failed', 'cancelled']
const BILI_LOGIN_PHASE_ENUM: readonly [string, ...string[]] = ['idle', 'waiting', 'scanned', 'expired', 'ok']
const LOGIN_ACTION_ENUM: readonly [string, ...string[]] = [
  'ack_safety',
  'qq_connect',
  'qq_install_cancel',
  'qq_start',
  'qq_stop',
  'qq_kill_and_start',
  'qq_switch_account',
  'qq_qr_refresh',
  'qq_poll',
  'qq_quick_login',
  'qq_set_mode',
  'bili_qr_start',
  'bili_qr_poll',
  'bili_logout',
]
const LOGIN_ASSET_ENUM = ['shell', 'node']
const LOGIN_MODE_ENUM = ['managed', 'external']

const loginStateObject = () => z.object({
  safetyAcknowledged: z.boolean().readonly(),
  mode: z.union([z.literal('managed'), z.literal('external')]).readonly(),
  platformSupported: z.boolean().readonly(),
  qq: z.object({
    installed: z.boolean().readonly(),
    running: z.union([z.literal(null), z.boolean()]).readonly(),
  }).readonly(),
  napcat: z.object({
    installed: z.boolean().readonly(),
    running: z.boolean().readonly(),
    version: z.string().readonly(),
    assetKind: z.union([z.undefined(), z.literal('shell'), z.literal('node')]).readonly().optional(),
    webuiPort: z.number().readonly(),
    onebotPort: z.number().readonly(),
    webuiUrl: z.string().readonly(),
    mirrorBase: z.string().readonly(),
    hasWebuiToken: z.boolean().readonly(),
    lastError: z.string().readonly(),
    lastErrorCode: z.string().readonly(),
  }).readonly(),
  installJob: z.object({
    state: codesOf(INSTALL_JOB_STATE_ENUM).readonly(),
    stage: z.string().readonly(),
    percent: z.number().readonly(),
    log: z.string().readonly(),
  }).readonly(),
  login: z.object({
    phase: codesOf(LOGIN_PHASE_ENUM).readonly(),
    isLogin: z.boolean().readonly(),
    qrDataUrl: z.string().readonly(),
    error: z.string().readonly(),
    maskedUin: z.string().readonly(),
    nickname: z.string().readonly(),
    quickList: z.array(z.object({
      uin: z.string().readonly(),
      maskedUin: z.string().readonly(),
      nickname: z.string().readonly(),
    }).readonly()).readonly(),
  }).readonly(),
  bili: z.object({
    loggedIn: z.boolean().readonly(),
    maskedUid: z.string().readonly(),
    uname: z.string().readonly(),
    phase: codesOf(BILI_LOGIN_PHASE_ENUM).readonly(),
    qrDataUrl: z.string().readonly(),
    qrKey: z.string().readonly(),
    error: z.string().readonly(),
  }).readonly(),
}).readonly()

const loginActionFields = () => ({
  action: codesOf(LOGIN_ACTION_ENUM).readonly(),
  acknowledged: optBool(),
  asset: z.union([z.undefined(), z.literal('shell'), z.literal('node')]).readonly().optional(),
  forceReinstall: optBool(),
  uin: optStr(),
  mode: z.union([z.undefined(), z.literal('managed'), z.literal('external')]).readonly().optional(),
  webuiUrl: optStr(),
  webuiToken: optStr(),
  clearWebuiToken: optBool(),
  mirrorBase: optStr(),
  clearMirrorBase: optBool(),
  qrKey: optStr(),
})

const loginActionJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    action: { type: 'string', enum: [...LOGIN_ACTION_ENUM] },
    acknowledged: { type: 'boolean', enum: [false, true] },
    asset: { type: 'string', enum: LOGIN_ASSET_ENUM },
    forceReinstall: { type: 'boolean', enum: [false, true] },
    uin: { type: 'string' },
    mode: { type: 'string', enum: LOGIN_MODE_ENUM },
    webuiUrl: { type: 'string' },
    webuiToken: { type: 'string' },
    clearWebuiToken: { type: 'boolean', enum: [false, true] },
    mirrorBase: { type: 'string' },
    clearMirrorBase: { type: 'boolean', enum: [false, true] },
    qrKey: { type: 'string' },
  },
  required: ['action'],
  additionalProperties,
})

const auditionParamFields = () => ({
  backend: ttsBackend().readonly(),
  voiceId: z.string().readonly(),
  speechRate: z.number().readonly(),
  sampleText: optStr(),
})

const stickerFilterFields = () => ({
  query: optStr(),
  tag: optStr(),
  onlyPinned: optBool(),
  onlyNoRandom: optBool(),
})

const saveSettingsFields = () => ({
  expectedRevision: z.number().readonly(),
  wsUrl: optStr(),
  botQq: optStr(),
  ownerQq: optStr(),
  oneBotToken: optStr(),
  clearOneBotToken: optBool(),
  activeDeliveryTarget: z.union([z.undefined(), deliveryTarget()]).readonly().optional(),
  ttsBackend: z.union([z.undefined(), ttsBackend()]).readonly().optional(),
  ttsVoiceId: optStr(),
  ttsSpeechRate: optNum(),
  ttsApiKey: optStr(),
  clearTtsApiKey: optBool(),
  surfEnabled: optBool(),
  surfFrameCount: optNum(),
  autoReplyEnabled: optBool(),
  groupReplyMode: z.union([z.undefined(), groupReplyMode()]).readonly().optional(),
  voiceReplyMode: z.union([z.undefined(), voiceReplyMode()]).readonly().optional(),
  allowStrangerPrivate: optBool(),
  pokeBackEnabled: optBool(),
  biliShareToOwnerEnabled: optBool(),
  bubbleHumanizeEnabled: optBool(),
  proactiveReachoutEnabled: optBool(),
  proactiveMinIntervalMinutes: optNum(),
  proactiveQuietStartHour: optNum(),
  proactiveQuietEndHour: optNum(),
  proactiveThreshold: optNum(),
  proactiveRate: optNum(),
  ownerAgentMode: z.union([z.undefined(), ownerAgentModeSchema()]).readonly().optional(),
  ownerAgentSessionId: ownerAgentSessionIdSchema(),
})

const stickerPatchFields = () => ({
  caption: optStr(),
  tags: z.union([z.undefined(), z.array(z.string())]).readonly().optional(),
  noRandom: optBool(),
  pinManual: optBool(),
})

const stickerUploadFields = () => ({
  fileName: z.string().readonly(),
  dataBase64: z.string().readonly(),
  caption: optStr(),
  tags: z.union([z.undefined(), z.array(z.string())]).readonly().optional(),
  noRandom: optBool(),
})

const auditionParamSchema = lazySchema(() => z.object(auditionParamFields()))
const auditionParamStrictSchema = lazySchema(() => z.strictObject(auditionParamFields()))
const auditionResultSchema = lazySchema(() => rpcResult(
  z.object({ durationMs: z.number(), mimeType: z.literal('audio/wav'), audioBase64: z.string() }).readonly(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED', 'VALIDATION_ERROR', 'MISSING_API_KEY']),
))

const stringParamSchema = lazySchema(() => z.string())
const clearScopeResultSchema = lazySchema(() => rpcResult(
  z.object({ clearedScopeKey: z.string(), remainingPeers: z.number() }).readonly(),
  codesOf(['UNAUTHORIZED', 'NOT_FOUND', 'FORBIDDEN_SCOPE']),
))
const deleteStickerResultSchema = lazySchema(() => rpcResult(
  z.object({ deletedId: z.string() }).readonly(),
  codesOf(['UNAUTHORIZED', 'NOT_FOUND']),
))
const overviewResultSchema = lazySchema(() => rpcResult(
  overviewObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))
const loginStateResultSchema = lazySchema(() => rpcResult(
  loginStateObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))
const loginActionParamSchema = lazySchema(() => z.object(loginActionFields()))
const loginActionParamStrictSchema = lazySchema(() => z.strictObject(loginActionFields()))
const loginActionResultSchema = lazySchema(() => rpcResult(
  loginStateObject(),
  codesOf(['SAFETY_REQUIRED', 'VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const localImportFields = () => ({
  sourcePath: z.string().readonly(),
})
const localImportParamSchema = lazySchema(() => z.object(localImportFields()))
const localImportParamStrictSchema = lazySchema(() => z.strictObject(localImportFields()))
const localImportResultSchema = lazySchema(() => rpcResult(
  loginStateObject(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const saveSettingsJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    expectedRevision: { type: 'number' },
    wsUrl: { type: 'string' },
    botQq: { type: 'string' },
    ownerQq: { type: 'string' },
    oneBotToken: { type: 'string' },
    clearOneBotToken: { type: 'boolean', enum: [false, true] },
    activeDeliveryTarget: { type: 'string', enum: DELIVERY_ENUM },
    ttsBackend: { type: 'string', enum: TTS_BACKEND_ENUM },
    ttsVoiceId: { type: 'string' },
    ttsSpeechRate: { type: 'number' },
    ttsApiKey: { type: 'string' },
    clearTtsApiKey: { type: 'boolean', enum: [false, true] },
    surfEnabled: { type: 'boolean', enum: [false, true] },
    surfFrameCount: { type: 'number' },
    autoReplyEnabled: { type: 'boolean', enum: [false, true] },
    groupReplyMode: { type: 'string', enum: GROUP_REPLY_MODE_ENUM },
    voiceReplyMode: { type: 'string', enum: VOICE_REPLY_MODE_ENUM },
    allowStrangerPrivate: { type: 'boolean', enum: [false, true] },
    pokeBackEnabled: { type: 'boolean', enum: [false, true] },
    biliShareToOwnerEnabled: { type: 'boolean', enum: [false, true] },
    bubbleHumanizeEnabled: { type: 'boolean', enum: [false, true] },
    proactiveReachoutEnabled: { type: 'boolean', enum: [false, true] },
    proactiveMinIntervalMinutes: { type: 'number' },
    proactiveQuietStartHour: { type: 'number' },
    proactiveQuietEndHour: { type: 'number' },
    proactiveThreshold: { type: 'number' },
    proactiveRate: { type: 'number' },
    ownerAgentMode: { type: 'string', enum: OWNER_AGENT_MODE_ENUM },
    ownerAgentSessionId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: ['expectedRevision'],
  additionalProperties,
})

const triggerSurfFields = () => ({
  platform: z.union([z.undefined(), surfPlatformSchema()]).readonly().optional(),
})
const triggerSurfParamSchema = lazySchema(() => z.union([z.undefined(), z.object(triggerSurfFields())]))
const triggerSurfParamStrictSchema = lazySchema(() => z.union([z.undefined(), z.strictObject(triggerSurfFields())]))
const triggerSurfJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    platform: { type: 'string', enum: SURF_PLATFORM_ENUM },
  },
  required: [],
  additionalProperties,
})

const triggerSurfResultSchema = lazySchema(() => rpcResult(
  z.object({
    surfed: z.boolean().readonly(),
    reason: z.string().readonly(),
    entry: z.union([z.undefined(), surfItemObject()]).readonly().optional(),
    surfStatus: surfStatusObject(),
  }).readonly(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const stickerFilterSchema = lazySchema(() => z.union([z.undefined(), z.object(stickerFilterFields())]))
const stickerFilterStrictSchema = lazySchema(() => z.union([z.undefined(), z.strictObject(stickerFilterFields())]))
const listStickersResultSchema = lazySchema(() => rpcResult(
  z.array(stickerObject()).readonly(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
  true,
))

const ledgerResultSchema = lazySchema(() => rpcResult(
  z.object({
    surfItems: z.array(surfItemObject()),
    peerProfiles: z.array(z.object({
      scopeKey: z.string().readonly(),
      scopeType: z.union([z.literal('social_dm'), z.literal('social_group')]).readonly(),
      displayName: z.string().readonly(),
      maskedPeerId: z.string().readonly(),
      interactionCount: z.number().readonly(),
      lastActiveAtMs: z.number().readonly(),
      summaryNote: z.string().readonly(),
      isolatedFromOwnerMain: z.literal(true).readonly(),
    })),
  }).readonly(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
  true,
))

const saveSettingsParamSchema = lazySchema(() => z.object(saveSettingsFields()))
const saveSettingsParamStrictSchema = lazySchema(() => z.strictObject(saveSettingsFields()))
const saveSettingsResultSchema = lazySchema(() => rpcResult(
  overviewObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED', 'REVISION_CONFLICT', 'VALIDATION_ERROR']),
))

const panicResultSchema = lazySchema(() => rpcResult(
  z.object({
    silent: z.literal(true).readonly(),
    activeDeliveryTarget: z.literal('silent').readonly(),
    triggeredAtMs: z.number().readonly(),
    elapsedMs: z.number().readonly(),
    eventName: z.literal('avenlo/silent-changed').readonly(),
  }).readonly(),
  codesOf(['UNAUTHORIZED']),
))

const stickerPatchSchema = lazySchema(() => z.object(stickerPatchFields()))
const stickerPatchStrictSchema = lazySchema(() => z.strictObject(stickerPatchFields()))
const updateStickerResultSchema = lazySchema(() => rpcResult(
  stickerObject(),
  codesOf(['UNAUTHORIZED', 'VALIDATION_ERROR', 'NOT_FOUND']),
))

const stickerUploadSchema = lazySchema(() => z.object(stickerUploadFields()))
const stickerUploadStrictSchema = lazySchema(() => z.strictObject(stickerUploadFields()))
const uploadStickerResultSchema = lazySchema(() => rpcResult(
  stickerObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED', 'VALIDATION_ERROR']),
))

const stringParamSpec = (name: string, description: string, typeSymbol: string) => ({
  name,
  description,
  source: 'json' as const,
  codec: { mode: 'strict' as const, typeSymbol, create: stringParamSchema, jsonSchema: { type: 'string' } },
  strictCodec: { mode: 'strict' as const, typeSymbol, create: stringParamSchema, jsonSchema: { type: 'string' } },
})

const resultSpec = (create: SchemaFactory, description: string) => ({
  mode: 'strict' as const,
  typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#RpcResult',
  create,
  description,
  jsonSchemaError: JSON_SCHEMA_ERROR,
})

/** Client-side Typert Remote descriptor mirroring `@deepseek-ai/dsh-avenlo-qq/lib/typert.remote-client.js`. */
export const QQ_TYPERT_REMOTE: TypertRemoteContribution = createTypertRemoteInfo({
  package: '@deepseek-ai/dsh-avenlo-qq',
  methods: {
    'avenloQq/auditionVoice': {
      service: 'avenloQqUi',
      description: 'Synthesize a 24 kHz WAV audition clip.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Voice audition params.',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqVoiceAuditionInput',
          create: auditionParamSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              backend: { type: 'string', enum: TTS_BACKEND_ENUM },
              voiceId: { type: 'string' },
              speechRate: { type: 'number' },
              sampleText: { type: 'string' },
            },
            required: ['backend', 'voiceId', 'speechRate'],
            additionalProperties: true,
          },
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqVoiceAuditionInput',
          create: auditionParamStrictSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              backend: { type: 'string', enum: TTS_BACKEND_ENUM },
              voiceId: { type: 'string' },
              speechRate: { type: 'number' },
              sampleText: { type: 'string' },
            },
            required: ['backend', 'voiceId', 'speechRate'],
            additionalProperties: false,
          },
        },
      }],
      result: resultSpec(auditionResultSchema, 'Base64 WAV audio result.'),
      sourceLocation: { file: REMOTE_FILE, line: 306, column: 9 },
    },
    'avenloQq/clearSocialScope': {
      service: 'avenloQqUi',
      description: 'Clear one isolated social scope.',
      invocation: { kind: 'direct' },
      parameters: [
        stringParamSpec('scopeKey', 'Isolated social scope key.', '@deepseek-ai/dsh-avenlo-qq#avenloQq/clearSocialScope:scopeKey'),
      ],
      result: resultSpec(clearScopeResultSchema, 'Cleared scope receipt.'),
      sourceLocation: { file: REMOTE_FILE, line: 336, column: 9 },
    },
    'avenloQq/deleteSticker': {
      service: 'avenloQqUi',
      description: 'Delete one sticker.',
      invocation: { kind: 'direct' },
      parameters: [
        stringParamSpec('id', 'Sticker id.', '@deepseek-ai/dsh-avenlo-qq#avenloQq/deleteSticker:id'),
      ],
      result: resultSpec(deleteStickerResultSchema, 'Deleted id receipt.'),
      sourceLocation: { file: REMOTE_FILE, line: 325, column: 9 },
    },
    'avenloQq/getLoginState': {
      service: 'avenloQqUi',
      description: 'Read managed NapCat provisioning, QQ QR login, and optional Bilibili QR login state.',
      invocation: { kind: 'direct' },
      parameters: [],
      result: resultSpec(loginStateResultSchema, 'QQ and Bilibili login state snapshot.'),
      sourceLocation: { file: REMOTE_FILE, line: 290, column: 9 },
    },
    'avenloQq/getOverview': {
      service: 'avenloQqUi',
      description: 'Read the masked QQ companion overview and active budgets.',
      invocation: { kind: 'direct' },
      parameters: [],
      result: resultSpec(overviewResultSchema, 'Masked overview RPC result.'),
      sourceLocation: { file: REMOTE_FILE, line: 294, column: 9 },
    },
    'avenloQq/importLocalNapCat': {
      service: 'avenloQqUi',
      description: 'Import a local NapCat .zip package or already-extracted NapCat directory into managed storage.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Local source path request payload.',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqLocalNapCatImportInput',
          create: localImportParamSchema,
          jsonSchema: {
            type: 'object',
            properties: { sourcePath: { type: 'string' } },
            required: ['sourcePath'],
            additionalProperties: true,
          },
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqLocalNapCatImportInput',
          create: localImportParamStrictSchema,
          jsonSchema: {
            type: 'object',
            properties: { sourcePath: { type: 'string' } },
            required: ['sourcePath'],
            additionalProperties: false,
          },
        },
      }],
      result: resultSpec(localImportResultSchema, 'Updated login state snapshot after local NapCat import.'),
      sourceLocation: { file: REMOTE_FILE, line: 790, column: 9 },
    },
    'avenloQq/listStickers': {
      service: 'avenloQqUi',
      description: 'List stored stickers.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'filter',
        description: 'Optional sticker filter.',
        source: 'json',
        acceptsUndefined: true,
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerFilter',
          create: stickerFilterSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              tag: { type: 'string' },
              onlyPinned: { type: 'boolean', enum: [false, true] },
              onlyNoRandom: { type: 'boolean', enum: [false, true] },
            },
            required: [],
            additionalProperties: true,
          },
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerFilter',
          create: stickerFilterStrictSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              tag: { type: 'string' },
              onlyPinned: { type: 'boolean', enum: [false, true] },
              onlyNoRandom: { type: 'boolean', enum: [false, true] },
            },
            required: [],
            additionalProperties: false,
          },
        },
      }],
      result: resultSpec(listStickersResultSchema, 'Filtered sticker records.'),
      sourceLocation: { file: REMOTE_FILE, line: 312, column: 9 },
    },
    'avenloQq/listSurfAndSocialLedger': {
      service: 'avenloQqUi',
      description: 'List recent idle video surfing diary rows and isolated social peer profiles.',
      invocation: { kind: 'direct' },
      parameters: [],
      result: resultSpec(ledgerResultSchema, 'Surf ledger and peer list.'),
      sourceLocation: { file: REMOTE_FILE, line: 330, column: 9 },
    },
    'avenloQq/performLoginAction': {
      service: 'avenloQqUi',
      description: 'Execute a managed NapCat, QQ QR login, or Bilibili QR login lifecycle action.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Login or managed NapCat action payload.',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqLoginActionInput',
          create: loginActionParamSchema,
          jsonSchema: loginActionJsonSchema(true),
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqLoginActionInput',
          create: loginActionParamStrictSchema,
          jsonSchema: loginActionJsonSchema(false),
        },
      }],
      result: resultSpec(loginActionResultSchema, 'Updated login state snapshot.'),
      sourceLocation: { file: REMOTE_FILE, line: 292, column: 9 },
    },
    'avenloQq/saveSettings': {
      service: 'avenloQqUi',
      description: 'Commit CAS-checked QQ gateway, voice, and surf settings.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Settings save request.',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqSettingsSaveRequest',
          create: saveSettingsParamSchema,
          jsonSchema: saveSettingsJsonSchema(true),
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqSettingsSaveRequest',
          create: saveSettingsParamStrictSchema,
          jsonSchema: saveSettingsJsonSchema(false),
        },
      }],
      result: resultSpec(saveSettingsResultSchema, 'Updated overview.'),
      sourceLocation: { file: REMOTE_FILE, line: 300, column: 9 },
    },
    'avenloQq/triggerPanicSilent': {
      service: 'avenloQqUi',
      description: 'Engage the `< 10 ms` outbound QQ panic-silent latch.',
      invocation: { kind: 'direct' },
      parameters: [],
      result: resultSpec(panicResultSchema, 'Panic-silent receipt.'),
      sourceLocation: { file: REMOTE_FILE, line: 341, column: 9 },
    },
    'avenloQq/triggerSurfNow': {
      service: 'avenloQqUi',
      description: 'Trigger one read-only Bilibili or Douyin surf check immediately and return the updated surf status.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Optional surf target platform (auto, bilibili, or douyin).',
        source: 'json',
        acceptsUndefined: true,
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqSurfTriggerInput',
          create: triggerSurfParamSchema,
          jsonSchema: triggerSurfJsonSchema(true),
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqSurfTriggerInput',
          create: triggerSurfParamStrictSchema,
          jsonSchema: triggerSurfJsonSchema(false),
        },
      }],
      result: resultSpec(triggerSurfResultSchema, 'Manual surf trigger result.'),
      sourceLocation: { file: REMOTE_FILE, line: 800, column: 9 },
    },
    'avenloQq/updateSticker': {
      service: 'avenloQqUi',
      description: 'Update one sticker.',
      invocation: { kind: 'direct' },
      parameters: [
        stringParamSpec('id', 'Sticker id.', '@deepseek-ai/dsh-avenlo-qq#avenloQq/updateSticker:id'),
        {
          name: 'patch',
          description: 'Fields to update.',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerPatchInput',
            create: stickerPatchSchema,
            jsonSchema: {
              type: 'object',
              properties: {
                caption: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                noRandom: { type: 'boolean', enum: [false, true] },
                pinManual: { type: 'boolean', enum: [false, true] },
              },
              required: [],
              additionalProperties: true,
            },
          },
          strictCodec: {
            mode: 'strict',
            typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerPatchInput',
            create: stickerPatchStrictSchema,
            jsonSchema: {
              type: 'object',
              properties: {
                caption: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                noRandom: { type: 'boolean', enum: [false, true] },
                pinManual: { type: 'boolean', enum: [false, true] },
              },
              required: [],
              additionalProperties: false,
            },
          },
        },
      ],
      result: resultSpec(updateStickerResultSchema, 'Updated sticker record.'),
      sourceLocation: { file: REMOTE_FILE, line: 319, column: 9 },
    },
    'avenloQq/uploadSticker': {
      service: 'avenloQqUi',
      description: 'Upload a manual sticker image.',
      invocation: { kind: 'direct' },
      parameters: [{
        name: 'input',
        description: 'Sticker upload payload.',
        source: 'json',
        codec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerUploadInput',
          create: stickerUploadSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              fileName: { type: 'string' },
              dataBase64: { type: 'string' },
              caption: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              noRandom: { type: 'boolean', enum: [false, true] },
            },
            required: ['fileName', 'dataBase64'],
            additionalProperties: true,
          },
        },
        strictCodec: {
          mode: 'strict',
          typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqStickerUploadInput',
          create: stickerUploadStrictSchema,
          jsonSchema: {
            type: 'object',
            properties: {
              fileName: { type: 'string' },
              dataBase64: { type: 'string' },
              caption: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              noRandom: { type: 'boolean', enum: [false, true] },
            },
            required: ['fileName', 'dataBase64'],
            additionalProperties: false,
          },
        },
      }],
      result: resultSpec(uploadStickerResultSchema, 'Uploaded sticker record.'),
      sourceLocation: { file: REMOTE_FILE, line: 318, column: 9 },
    },
    ...QQ_CHAT_REMOTE_METHODS,
    ...QQ_PROACTIVE_AND_MEMORIES_REMOTE_METHODS,
    ...QQ_AGENT_REMOTE_METHODS,
  },
}, z)

export default QQ_TYPERT_REMOTE
