import { z } from 'zod'
import type { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

type TypertMethodsMap = Parameters<typeof createTypertRemoteInfo>[0]['methods']

type SchemaFactory = () => z.ZodType

const lazySchema = (build: SchemaFactory): SchemaFactory => {
  let cached: z.ZodType | undefined
  return () => (cached ??= build())
}

const optStr = () => z.union([z.undefined(), z.string()]).readonly().optional()
const optBool = () => z.union([z.undefined(), z.literal(false), z.literal(true)]).readonly().optional()
const optNum = () => z.union([z.undefined(), z.number()]).readonly().optional()

const codesOf = (codes: readonly [string, ...string[]]): z.ZodType => (
  codes.length === 1
    ? z.literal(codes[0])
    : z.union(codes.map(code => z.literal(code)))
)

const rpcErr = (codeSchema: z.ZodType) => z.object({
  ok: z.literal(false).readonly(),
  code: codeSchema.readonly(),
  message: z.string().readonly(),
  currentRevision: optNum(),
  fieldErrors: z.union([z.undefined(), z.record(z.string(), z.string())]).readonly().optional(),
})

const rpcResult = (valueSchema: z.ZodType, codeSchema: z.ZodType) => z.union([
  z.object({ ok: z.literal(true).readonly(), value: valueSchema }),
  rpcErr(codeSchema),
])

const JSON_SCHEMA_ERROR = 'typert tool schema: selected dictionaries require string keys and unconstrained JSON values'
const REMOTE_FILE = 'packages/avenlo/qq/src/remote.ts'
const TARGET_TYPE_ENUM = ['private', 'group']
const TRUST_STATUS_ENUM = ['known', 'allowlisted', 'blocked']

const targetTypeSchema = () => z.union([z.literal('private'), z.literal('group')])
const trustStatusSchema = () => z.union([z.literal('known'), z.literal('allowlisted'), z.literal('blocked')])

const conversationSummaryObject = () => z.object({
  scopeKey: z.string().readonly(),
  targetType: targetTypeSchema().readonly(),
  targetId: z.string().readonly(),
  displayName: z.string().readonly(),
  trustStatus: trustStatusSchema().readonly(),
  lastMessage: z.string().readonly(),
  lastAt: z.number().readonly(),
  messageCount: z.number().readonly(),
  isOwner: optBool(),
}).readonly()

const chatMessageObject = () => z.object({
  id: z.string().readonly(),
  scopeKey: z.string().readonly(),
  direction: z.union([z.literal('in'), z.literal('out')]).readonly(),
  senderId: z.string().readonly(),
  senderName: z.string().readonly(),
  text: z.string().readonly(),
  quoteText: optStr(),
  createdAt: z.number().readonly(),
}).readonly()

const contactSyncObject = () => z.object({
  friendsCount: z.number().readonly(),
  groupsCount: z.number().readonly(),
  syncedAt: z.number().readonly(),
  conversations: z.array(conversationSummaryObject()).readonly(),
}).readonly()

const manualSendReceiptObject = () => z.object({
  sent: z.literal(true).readonly(),
  scopeKey: z.string().readonly(),
  messageId: z.string().readonly(),
  sentAt: z.number().readonly(),
}).readonly()

const testPushReceiptObject = () => z.object({
  delivered: z.boolean().readonly(),
  reason: z.string().readonly(),
  targetQq: z.string().readonly(),
  sentAt: z.number().readonly(),
}).readonly()

const listMessagesFields = () => ({
  scopeKey: z.string().readonly(),
  limit: optNum(),
})

const sendManualMessageFields = () => ({
  targetType: targetTypeSchema().readonly(),
  targetId: z.string().readonly(),
  text: z.string().readonly(),
})

const setContactTrustFields = () => ({
  scopeKey: z.string().readonly(),
  trustStatus: trustStatusSchema().readonly(),
})

const pushTestNudgeFields = () => ({
  text: optStr(),
})

const listConversationsResultSchema = lazySchema(() => rpcResult(
  z.array(conversationSummaryObject()).readonly(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))

const listMessagesParamSchema = lazySchema(() => z.object(listMessagesFields()))
const listMessagesParamStrictSchema = lazySchema(() => z.strictObject(listMessagesFields()))
const listMessagesResultSchema = lazySchema(() => rpcResult(
  z.array(chatMessageObject()).readonly(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const syncContactsResultSchema = lazySchema(() => rpcResult(
  contactSyncObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))

const sendManualMessageParamSchema = lazySchema(() => z.object(sendManualMessageFields()))
const sendManualMessageParamStrictSchema = lazySchema(() => z.strictObject(sendManualMessageFields()))
const sendManualMessageResultSchema = lazySchema(() => rpcResult(
  manualSendReceiptObject(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const setContactTrustParamSchema = lazySchema(() => z.object(setContactTrustFields()))
const setContactTrustParamStrictSchema = lazySchema(() => z.strictObject(setContactTrustFields()))
const setContactTrustResultSchema = lazySchema(() => rpcResult(
  z.object({
    scopeKey: z.string().readonly(),
    trustStatus: trustStatusSchema().readonly(),
  }).readonly(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const pushTestNudgeParamSchema = lazySchema(() => z.union([z.undefined(), z.object(pushTestNudgeFields())]))
const pushTestNudgeParamStrictSchema = lazySchema(() => z.union([z.undefined(), z.strictObject(pushTestNudgeFields())]))
const pushTestNudgeResultSchema = lazySchema(() => rpcResult(
  testPushReceiptObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))

const resultSpec = (create: SchemaFactory, description: string) => ({
  mode: 'strict' as const,
  typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#RpcResult',
  create,
  description,
  jsonSchemaError: JSON_SCHEMA_ERROR,
})

/** Typert Remote method descriptors for QQ chat, contact sync, trust management, manual send, and test push. */
export const QQ_CHAT_REMOTE_METHODS: TypertMethodsMap = {
  'avenloQq/listConversations': {
    service: 'avenloQqUi',
    description: 'List synced QQ contacts, groups, and recent conversation summaries.',
    invocation: { kind: 'direct' },
    parameters: [],
    result: resultSpec(listConversationsResultSchema, 'Conversation summary list.'),
    sourceLocation: { file: REMOTE_FILE, line: 810, column: 9 },
  },
  'avenloQq/listMessages': {
    service: 'avenloQqUi',
    description: 'List recent QQ chat messages for one conversation scope.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Conversation scope key and optional message limit.',
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/listMessages:input',
        create: listMessagesParamSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            scopeKey: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['scopeKey'],
          additionalProperties: true,
        },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/listMessages:input',
        create: listMessagesParamStrictSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            scopeKey: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['scopeKey'],
          additionalProperties: false,
        },
      },
    }],
    result: resultSpec(listMessagesResultSchema, 'Recent chat message items.'),
    sourceLocation: { file: REMOTE_FILE, line: 815, column: 9 },
  },
  'avenloQq/pushTestNudge': {
    service: 'avenloQqUi',
    description: 'Send a single test proactive nudge message to the owner QQ.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Optional custom test nudge text.',
      source: 'json',
      acceptsUndefined: true,
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/pushTestNudge:input',
        create: pushTestNudgeParamSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
          },
          required: [],
          additionalProperties: true,
        },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/pushTestNudge:input',
        create: pushTestNudgeParamStrictSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
          },
          required: [],
          additionalProperties: false,
        },
      },
    }],
    result: resultSpec(pushTestNudgeResultSchema, 'Test proactive push receipt.'),
    sourceLocation: { file: REMOTE_FILE, line: 835, column: 9 },
  },
  'avenloQq/sendManualMessage': {
    service: 'avenloQqUi',
    description: 'Send a manual QQ message directly to a private friend or group.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Target type, target QQ or group ID, and message text.',
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/sendManualMessage:input',
        create: sendManualMessageParamSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            targetType: { type: 'string', enum: TARGET_TYPE_ENUM },
            targetId: { type: 'string' },
            text: { type: 'string' },
          },
          required: ['targetType', 'targetId', 'text'],
          additionalProperties: true,
        },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/sendManualMessage:input',
        create: sendManualMessageParamStrictSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            targetType: { type: 'string', enum: TARGET_TYPE_ENUM },
            targetId: { type: 'string' },
            text: { type: 'string' },
          },
          required: ['targetType', 'targetId', 'text'],
          additionalProperties: false,
        },
      },
    }],
    result: resultSpec(sendManualMessageResultSchema, 'Manual send receipt.'),
    sourceLocation: { file: REMOTE_FILE, line: 825, column: 9 },
  },
  'avenloQq/setContactTrust': {
    service: 'avenloQqUi',
    description: 'Update trust status (known, allowlisted, or blocked) for a QQ contact or group scope.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Target scopeKey and new trust status.',
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/setContactTrust:input',
        create: setContactTrustParamSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            scopeKey: { type: 'string' },
            trustStatus: { type: 'string', enum: TRUST_STATUS_ENUM },
          },
          required: ['scopeKey', 'trustStatus'],
          additionalProperties: true,
        },
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq#avenloQq/setContactTrust:input',
        create: setContactTrustParamStrictSchema,
        jsonSchema: {
          type: 'object',
          properties: {
            scopeKey: { type: 'string' },
            trustStatus: { type: 'string', enum: TRUST_STATUS_ENUM },
          },
          required: ['scopeKey', 'trustStatus'],
          additionalProperties: false,
        },
      },
    }],
    result: resultSpec(setContactTrustResultSchema, 'Updated scope trust status.'),
    sourceLocation: { file: REMOTE_FILE, line: 830, column: 9 },
  },
  'avenloQq/syncContacts': {
    service: 'avenloQqUi',
    description: 'Sync friend and group rosters from OneBot into the local QQ conversation index.',
    invocation: { kind: 'direct' },
    parameters: [],
    result: resultSpec(syncContactsResultSchema, 'Synced friend/group counts and conversation summaries.'),
    sourceLocation: { file: REMOTE_FILE, line: 820, column: 9 },
  },
}
