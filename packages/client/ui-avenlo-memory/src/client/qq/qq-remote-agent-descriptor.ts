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

/** Enum values for `QqOwnerAgentMode` in JSON Schema descriptors. */
export const OWNER_AGENT_MODE_ENUM = ['off', 'explicit', 'auto']

/** Zod schema matching `QqOwnerAgentMode`. */
export const ownerAgentModeSchema = () => z.union([
  z.literal('off'),
  z.literal('explicit'),
  z.literal('auto'),
])

/** Zod schema matching nullable optional `ownerAgentSessionId`. */
export const ownerAgentSessionIdSchema = () => z.union([
  z.undefined(),
  z.literal(null),
  z.string(),
]).readonly().optional()

const ownerAgentTaskStateSchema = () => z.union([
  z.literal('idle'),
  z.literal('running'),
  z.literal('completed'),
  z.literal('failed'),
  z.literal('cancelled'),
  z.literal('timeout'),
])

/** Zod schema matching `QqOwnerAgentTaskStatus`. */
export const ownerAgentTaskStatusObject = () => z.object({
  status: ownerAgentTaskStateSchema().readonly(),
  taskId: optStr(),
  sessionId: optStr(),
  summary: optStr(),
  startedAtMs: optNum(),
  updatedAtMs: optNum(),
}).readonly()

/** Zod schema matching `QqAgentSessionOption`. */
export const agentSessionOptionObject = () => z.object({
  id: z.string().readonly(),
  label: z.string().readonly(),
}).readonly()

const cancelOwnerAgentTaskResultSchema = lazySchema(() => rpcResult(
  z.object({
    cancelled: z.boolean().readonly(),
    reason: z.string().readonly(),
    task: ownerAgentTaskStatusObject(),
  }).readonly(),
  codesOf(['UNAVAILABLE', 'UNAUTHORIZED']),
))

const resultSpec = (create: SchemaFactory, description: string) => ({
  mode: 'strict' as const,
  typeSymbol: '@deepseek-ai/dsh-avenlo-qq/types#RpcResult',
  create,
  description,
  jsonSchemaError: JSON_SCHEMA_ERROR,
})

/** Typert Remote method descriptors for owner QQ-to-Desktop Agent task control. */
export const QQ_AGENT_REMOTE_METHODS: TypertMethodsMap = {
  'avenloQq/cancelOwnerAgentTask': {
    service: 'avenloQqUi',
    description: 'Cancel an in-flight QQ-triggered desktop Agent task initiated by the verified owner.',
    invocation: { kind: 'direct' },
    parameters: [],
    result: resultSpec(cancelOwnerAgentTaskResultSchema, 'Task cancellation receipt and latest task snapshot.'),
    sourceLocation: { file: REMOTE_FILE, line: 848, column: 9 },
  },
}
