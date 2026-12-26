import { z } from 'zod'
import type { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

type TypertMethodsMap = Parameters<typeof createTypertRemoteInfo>[0]['methods']
type SchemaFactory = () => z.ZodType

const lazySchema = (build: SchemaFactory): SchemaFactory => {
  let cached: z.ZodType | undefined
  return () => (cached ??= build())
}

const optStr = () => z.union([z.undefined(), z.string()]).readonly().optional()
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

/** Zod schema matching `QqProactiveReachoutStatus` in `@deepseek-ai/dsh-avenlo-qq/types`. */
export const proactiveReachoutStatusObject = () => z.object({
  enabled: z.boolean().readonly(),
  tension: z.number().readonly(),
  threshold: z.number().readonly(),
  ratePerMin: z.number().readonly(),
  minIntervalMinutes: z.number().readonly(),
  quietStartHour: z.number().readonly(),
  quietEndHour: z.number().readonly(),
  inQuietHours: z.boolean().readonly(),
  lastSentAtMs: z.union([z.literal(null), z.number()]).readonly(),
  lastReason: z.union([z.literal(null), z.string()]).readonly(),
}).readonly()

const proactiveReachoutReceiptObject = () => z.object({
  sent: z.boolean().readonly(),
  reason: z.string().readonly(),
  text: optStr(),
  sentAtMs: optNum(),
  status: proactiveReachoutStatusObject(),
}).readonly()

const memoryScopeTypeSchema = () => z.union([
  z.literal('owner_main'),
  z.literal('social_dm'),
  z.literal('social_group'),
])

const learnedMemoryItemObject = () => z.object({
  id: z.number().readonly(),
  scopeKey: z.string().readonly(),
  scopeType: memoryScopeTypeSchema().readonly(),
  displayName: z.string().readonly(),
  content: z.string().readonly(),
  originTrust: z.string().readonly(),
  tags: z.array(z.string()).readonly(),
  bridgedToCore: z.boolean().readonly(),
  createdAtMs: z.number().readonly(),
}).readonly()

const extractMemoriesResultObject = () => z.object({
  extracted: z.number().readonly(),
  items: z.array(learnedMemoryItemObject()).readonly(),
  reason: z.string().readonly(),
}).readonly()

const listMemoriesFields = () => ({
  scopeKey: optStr(),
  query: optStr(),
  limit: optNum(),
})
const listMemoriesParamSchema = lazySchema(() => z.union([z.undefined(), z.object(listMemoriesFields())]))
const listMemoriesParamStrictSchema = lazySchema(() => z.union([z.undefined(), z.strictObject(listMemoriesFields())]))
const listMemoriesJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    scopeKey: { type: 'string' },
    query: { type: 'string' },
    limit: { type: 'number' },
  },
  required: [],
  additionalProperties,
})

const deleteMemoryFields = () => ({
  id: z.number().readonly(),
})
const deleteMemoryParamSchema = lazySchema(() => z.object(deleteMemoryFields()))
const deleteMemoryParamStrictSchema = lazySchema(() => z.strictObject(deleteMemoryFields()))
const deleteMemoryJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    id: { type: 'number' },
  },
  required: ['id'],
  additionalProperties,
})

const extractMemoriesFields = () => ({
  scopeKey: z.string().readonly(),
})
const extractMemoriesParamSchema = lazySchema(() => z.object(extractMemoriesFields()))
const extractMemoriesParamStrictSchema = lazySchema(() => z.strictObject(extractMemoriesFields()))
const extractMemoriesJsonSchema = (additionalProperties: boolean) => ({
  type: 'object',
  properties: {
    scopeKey: { type: 'string' },
  },
  required: ['scopeKey'],
  additionalProperties,
})

const triggerProactiveResultSchema = lazySchema(() => rpcResult(
  proactiveReachoutReceiptObject(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))

const listMemoriesResultSchema = lazySchema(() => rpcResult(
  z.array(learnedMemoryItemObject()).readonly(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const deleteMemoryResultSchema = lazySchema(() => rpcResult(
  z.object({ deleted: z.boolean().readonly() }).readonly(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const extractMemoriesResultSchema = lazySchema(() => rpcResult(
  extractMemoriesResultObject(),
  codesOf(['VALIDATION_ERROR', 'UNAVAILABLE', 'UNAUTHORIZED']),
))

const resultSpec = (create: SchemaFactory, description: string) => ({
  mode: 'strict' as const,
  typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#RpcResult',
  create,
  description,
  jsonSchemaError: JSON_SCHEMA_ERROR,
})

/** Typert Remote method descriptors for proactive QQ reachouts and QQ learned memory management. */
export const QQ_PROACTIVE_AND_MEMORIES_REMOTE_METHODS: TypertMethodsMap = {
  'avenloQq/deleteQqMemory': {
    service: 'avenloQqUi',
    description: 'Delete one learned QQ memory or social impression row by numeric ID.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Memory ID deletion payload.',
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqDeleteMemoryInput',
        create: deleteMemoryParamSchema,
        jsonSchema: deleteMemoryJsonSchema(true),
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqDeleteMemoryInput',
        create: deleteMemoryParamStrictSchema,
        jsonSchema: deleteMemoryJsonSchema(false),
      },
    }],
    result: resultSpec(deleteMemoryResultSchema, 'Memory deletion outcome.'),
    sourceLocation: { file: REMOTE_FILE, line: 865, column: 9 },
  },
  'avenloQq/extractQqMemoriesNow': {
    service: 'avenloQqUi',
    description: 'Extract new learned memories from recent QQ conversation turns for one scope.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Target conversation scope key for memory extraction.',
      source: 'json',
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqExtractMemoriesInput',
        create: extractMemoriesParamSchema,
        jsonSchema: extractMemoriesJsonSchema(true),
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqExtractMemoriesInput',
        create: extractMemoriesParamStrictSchema,
        jsonSchema: extractMemoriesJsonSchema(false),
      },
    }],
    result: resultSpec(extractMemoriesResultSchema, 'Memory extraction receipt and newly extracted rows.'),
    sourceLocation: { file: REMOTE_FILE, line: 875, column: 9 },
  },
  'avenloQq/listQqMemories': {
    service: 'avenloQqUi',
    description: 'List learned QQ memories and social impressions with optional scope and search filters.',
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'input',
      description: 'Optional scope key, query string, and result limit.',
      source: 'json',
      acceptsUndefined: true,
      codec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqListMemoriesInput',
        create: listMemoriesParamSchema,
        jsonSchema: listMemoriesJsonSchema(true),
      },
      strictCodec: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#QqListMemoriesInput',
        create: listMemoriesParamStrictSchema,
        jsonSchema: listMemoriesJsonSchema(false),
      },
    }],
    result: resultSpec(listMemoriesResultSchema, 'Learned QQ memory rows.'),
    sourceLocation: { file: REMOTE_FILE, line: 855, column: 9 },
  },
  'avenloQq/triggerProactiveReachoutNow': {
    service: 'avenloQqUi',
    description: 'Trigger one proactive QQ reachout to the verified owner immediately and return updated tension telemetry.',
    invocation: { kind: 'direct' },
    parameters: [],
    result: resultSpec(triggerProactiveResultSchema, 'Proactive reachout receipt and telemetry.'),
    sourceLocation: { file: REMOTE_FILE, line: 845, column: 9 },
  },
}
