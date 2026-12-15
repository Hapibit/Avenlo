/**
 * On-demand read-only PTC tool (`avenlo_readonly_ptc`) for `@deepseek-ai/dsh-avenlo-explain`.
 * Exposes only static `planAccess === 'read'` tools inside a strict read-only PTC sandbox,
 * routing every nested call through `ctx.tools.execute` so all guards and sandboxes apply.
 * @module @deepseek-ai/dsh-avenlo-explain/readonly-ptc
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutionInput, ToolRunContext, ToolRuntime } from '@deepseek-ai/dsh-tools'

/** Wire tool name registered on root Agents when `ctx.ptcRuntime` is available. */
export const READONLY_PTC_TOOL_NAME = 'avenlo_readonly_ptc'

/** Maximum UTF-8 byte length accepted for the `code` argument (32 KiB). */
export const MAX_READONLY_PTC_CODE_BYTES = 32 * 1024

/** Maximum UTF-8 byte length retained in the returned output text (16 KiB). */
export const MAX_READONLY_PTC_OUTPUT_BYTES = 16 * 1024

/** Default maximum number of nested tool calls permitted in a single script run. */
export const MAX_READONLY_PTC_TOOL_CALLS = 40

/** Cooperative timeout budget in milliseconds for one read-only PTC execution. */
export const READONLY_PTC_TIMEOUT_MS = 60_000

/** Tools explicitly excluded from the read-only PTC binding namespace to prevent recursion or bypasses. */
export const READONLY_PTC_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  READONLY_PTC_TOOL_NAME,
  'run_code',
  'workflow',
  'web_fetch',
  'web_search',
  'avenlo_observe_act',
  'avenlo_browser_act',
  'avenlo_observe_ptc',
  'avenlo_observe_save_skill',
  'avenlo_observe_replay_skill',
  'avenlo_observe_l1',
  'avenlo_explain_widget',
  'avenlo_tools_search',
])

/** Minimal structural JSON value type matching `@deepseek-ai/dsh-ptc-runtime`. */
export type ReadonlyPtcJsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyPtcJsonValue[]
  | { [key: string]: ReadonlyPtcJsonValue }

/** Minimal structural binding function type matching `@deepseek-ai/dsh-ptc-runtime`. */
export type ReadonlyPtcBindingFunction = (args: unknown) => Promise<ReadonlyPtcJsonValue>

/** Minimal structural binding namespace type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcBindingNamespace {
  readonly global: string
  readonly functions: Record<string, ReadonlyPtcBindingFunction>
  readonly errorClass?: {
    readonly name: string
    readonly memberNameProperty: string
  }
}

/** Minimal structural sandbox policy type matching `@deepseek-ai/dsh-sandbox`. */
export interface ReadonlyPtcSandboxPolicy {
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly workspaceRoot: string
  readonly sessionId?: unknown
  readonly [key: string]: unknown
}

/** Minimal structural run request type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcRunRequest {
  readonly program: string
  readonly bindings: ReadonlyPtcBindingNamespace[]
  readonly cwd?: string
  readonly timeoutMs?: number | null
  readonly sandboxPolicy?: ReadonlyPtcSandboxPolicy
  readonly strictReadOnly?: true
  readonly signal?: AbortSignal
}

/** Minimal structural resolved spec type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcRunSpec extends ReadonlyPtcRunRequest {
  readonly cwd: string
  readonly timeoutMs: number | null
}

/** Minimal structural sandbox result metadata matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcRunSandbox {
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly denied: boolean
  readonly enforcement?: 'full' | 'partial'
}

/** Minimal structural run failure type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcRunFailure {
  readonly kind: string
  readonly message: string
}

/** Minimal structural run result type matching `@deepseek-ai/dsh-ptc-runtime`. */
export interface ReadonlyPtcRunResult {
  readonly sandbox?: ReadonlyPtcRunSandbox
  readonly value?: ReadonlyPtcJsonValue
  readonly logs: readonly string[]
  readonly error?: ReadonlyPtcRunFailure
}

/** Minimal structural `ctx.ptcRuntime` contract used without adding a package dependency. */
export interface ReadonlyPtcRuntimeLike {
  readonly language?: string
  readonly sandboxMode?: string
  readonly supportsStrictReadOnlyProcess?: boolean
  readonly timeout?: { readonly defaultMs: number; readonly maxMs: number }
  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec
  run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult>
}

interface SandboxPolicyServiceLike {
  resolve(request?: { readonly session?: unknown; readonly mode?: 'read-only' }): ReadonlyPtcSandboxPolicy
}

interface WorkingDirectoryServiceLike {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
}

/** Optional limits for {@link registerReadonlyPtcTool}. */
export interface ReadonlyPtcOptions {
  /** Maximum UTF-8 bytes allowed for `code` (default 32 KiB). */
  readonly maxCodeBytes?: number
  /** Maximum UTF-8 bytes allowed for rendered output text (default 16 KiB). */
  readonly maxOutputBytes?: number
  /** Maximum nested tool invocations per script execution (default 40). */
  readonly maxToolCalls?: number
  /** Cooperative timeout budget in milliseconds (default 60_000). */
  readonly timeoutMs?: number
}

/** Canonical output payload returned by `avenlo_readonly_ptc`. */
export interface ReadonlyPtcToolOutput {
  readonly ok: true
  readonly toolCalls: number
  readonly availableTools: string[]
  readonly output: string
  readonly truncated: boolean
  readonly sandbox?: ReadonlyPtcRunSandbox
}

/** Result of UTF-8 byte-bounded truncation. */
export interface Utf8TruncationResult {
  readonly text: string
  readonly truncated: boolean
  readonly originalBytes: number
}

function getOptionalService(ctx: object, name: string): unknown {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  return Reflect.apply(getter, ctx, [name])
}

/**
 * Safely peek `ctx.get('ptcRuntime')` via structural duck-typing without requiring `@deepseek-ai/dsh-ptc-runtime`.
 * @param ctx - Cordis context to inspect.
 * @returns The mounted PTC runtime if present and structurally valid, else `undefined`.
 */
export function peekPtcRuntime(ctx: Context): ReadonlyPtcRuntimeLike | undefined {
  const candidate = getOptionalService(ctx, 'ptcRuntime')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const record = candidate as Record<string, unknown>
  if (typeof record['resolve'] !== 'function' || typeof record['run'] !== 'function') return undefined
  return candidate as ReadonlyPtcRuntimeLike
}

function peekSandboxPolicyService(ctx: Context): SandboxPolicyServiceLike | undefined {
  const candidate = getOptionalService(ctx, 'sandboxPolicy')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const record = candidate as Record<string, unknown>
  if (typeof record['resolve'] !== 'function') return undefined
  return candidate as SandboxPolicyServiceLike
}

interface DeferredReadonlyToolEntryLike {
  readonly name: string
  readonly definition: ToolDefinition
  readonly schema: ReturnType<ToolRuntime['schemas']>[number]
}

interface ToolDeferralReadonlyLookup {
  listReadonlyDeferredTools?(agent: Agent): readonly DeferredReadonlyToolEntryLike[]
  invokeReadonlyDeferredTool?<T>(agent: Agent, toolName: string, runner: () => Promise<T>): Promise<T>
}

/** Read-only tool descriptor collected from active or deferred Agent tools for `avenlo_readonly_ptc`. */
export interface CollectedReadonlyTool {
  readonly name: string
  readonly definition: ToolDefinition
  readonly schema: ReturnType<ToolRuntime['schemas']>[number]
  readonly deferred?: boolean
}

function peekToolDeferralReadonly(ctx: Context): ToolDeferralReadonlyLookup | undefined {
  const candidate = getOptionalService(ctx, 'avenloToolDeferral')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const record = candidate as Record<string, unknown>
  if (typeof record['listReadonlyDeferredTools'] !== 'function') return undefined
  return candidate
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points.
 * @param text - Input text to bound.
 * @param maxBytes - Maximum UTF-8 byte budget (must be >= 0).
 * @returns The bounded string, whether truncation occurred, and the original UTF-8 byte length.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): Utf8TruncationResult {
  const originalBytes = Buffer.byteLength(text, 'utf8')
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes }
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true, originalBytes }
  }

  const notice = `\n...[已按 UTF-8 字节截断，原始 ${String(originalBytes)} 字节，上限 ${String(maxBytes)} 字节]`
  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  const contentBudget = Math.max(0, maxBytes - noticeBytes)

  let used = 0
  const chunks: string[] = []
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > contentBudget) break
    chunks.push(ch)
    used += chBytes
  }

  if (noticeBytes > maxBytes) {
    // Extremely small custom budget: fit as many characters as possible without the notice.
    let rawUsed = 0
    const rawChunks: string[] = []
    for (const ch of text) {
      const chBytes = Buffer.byteLength(ch, 'utf8')
      if (rawUsed + chBytes > maxBytes) break
      rawChunks.push(ch)
      rawUsed += chBytes
    }
    return { text: rawChunks.join(''), truncated: true, originalBytes }
  }

  return {
    text: `${chunks.join('')}${notice}`,
    truncated: true,
    originalBytes,
  }
}

function peekWorkingDirectoryService(ctx: Context): WorkingDirectoryServiceLike | undefined {
  const candidate = getOptionalService(ctx, 'workingDirectory')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const record = candidate as Record<string, unknown>
  if (typeof record['ensure'] !== 'function') return undefined
  return candidate as WorkingDirectoryServiceLike
}

/**
 * Collect the strict read-only tool allowlist visible to `agent`, including approved
 * deferred read-only tools registered on `ctx.avenloToolDeferral` (never exposing write tools).
 * Only tools with static `planAccess === 'read'` outside {@link READONLY_PTC_EXCLUDED_TOOLS} are admitted.
 * @param tools - Tool runtime registry.
 * @param agent - Calling agent scope, if any.
 * @returns Filtered list of read-only tool definitions and their schemas.
 */
export function collectReadonlyTools(
  tools: ToolRuntime,
  agent: Agent | undefined,
): CollectedReadonlyTool[] {
  const admitted: CollectedReadonlyTool[] = []
  const seenNames = new Set<string>()
  for (const schema of tools.schemas(agent)) {
    if (READONLY_PTC_EXCLUDED_TOOLS.has(schema.name)) continue
    const definition = tools.get(schema.name, agent)
    if (definition === undefined) continue
    if (definition.planAccess !== 'read') continue
    seenNames.add(schema.name)
    admitted.push({ name: schema.name, definition, schema })
  }
  if (agent !== undefined) {
    const deferral = peekToolDeferralReadonly(agent.ctx)
    const deferredEntries = deferral?.listReadonlyDeferredTools?.(agent) ?? []
    for (const entry of deferredEntries) {
      if (seenNames.has(entry.name)) continue
      if (READONLY_PTC_EXCLUDED_TOOLS.has(entry.name)) continue
      if (entry.name.startsWith('mcp__')) continue
      if (entry.definition.planAccess !== 'read') continue
      seenNames.add(entry.name)
      admitted.push({
        name: entry.name,
        definition: entry.definition,
        schema: entry.schema,
        deferred: true,
      })
    }
  }
  return admitted
}

function normalizeBindingArgs(rawArgs: unknown): unknown {
  if (rawArgs === undefined) return {}
  let serialized: unknown
  try {
    serialized = JSON.stringify(rawArgs)
  } catch (error: unknown) {
    throw new Error(`工具参数必须为合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof serialized !== 'string') {
    throw new Error('工具参数必须为合法 JSON 对象（例如 `{}`）。')
  }
  const parsed: unknown = JSON.parse(serialized)
  return parsed
}

function formatRunOutput(result: ReadonlyPtcRunResult): string {
  const parts: string[] = []
  if (result.logs.length > 0) {
    parts.push(result.logs.join('\n'))
  }
  if (result.value !== undefined) {
    parts.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2))
  }
  if (result.sandbox?.denied) {
    parts.push(`只读文件沙箱（${result.sandbox.mode}）拒绝了某项越权操作。`)
  }
  return parts.filter(part => part.length > 0).join('\n')
}

async function resolveWorkingDirectory(
  scope: Context,
  exec: ToolRunContext,
  signal: AbortSignal,
): Promise<string> {
  if (exec.agent !== undefined) {
    const workingDir = peekWorkingDirectoryService(scope)
    if (workingDir !== undefined) {
      return await workingDir.ensure(exec.agent, signal)
    }
    const headerCwd = exec.agent.session.header.cwd
    if (typeof headerCwd === 'string' && headerCwd.length > 0) {
      return headerCwd
    }
  }
  return process.cwd()
}

function resolveReadonlySandboxPolicy(
  scope: Context,
  exec: ToolRunContext,
  cwd: string,
): ReadonlyPtcSandboxPolicy {
  const service = peekSandboxPolicyService(scope)
  if (service !== undefined) {
    const standing = service.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
    return { ...standing, mode: 'read-only' }
  }
  return {
    mode: 'read-only',
    workspaceRoot: cwd,
    ...(exec.agent === undefined ? {} : { sessionId: exec.agent.session.id }),
  }
}

/**
 * Register the on-demand read-only PTC tool (`avenlo_readonly_ptc`) on a live root `Agent`.
 * @param agent - Live root Agent owning the tool registration.
 * @param scope - Cordis context providing `tools` and optional `ptcRuntime` / `sandboxPolicy` / `workingDirectory`.
 * @param lifetime - Host plugin lifetime abort signal.
 * @param options - Optional code size, output size, tool-call count, and timeout ceilings.
 * @returns Idempotent disposer removing `avenlo_readonly_ptc` from `agent.ctx.tools`.
 */
export function registerReadonlyPtcTool(
  agent: Agent,
  scope: Context,
  lifetime: AbortSignal,
  options: ReadonlyPtcOptions = {},
): () => void {
  const maxCodeBytes = options.maxCodeBytes ?? MAX_READONLY_PTC_CODE_BYTES
  const maxOutputBytes = Math.min(
    options.maxOutputBytes ?? MAX_READONLY_PTC_OUTPUT_BYTES,
    MAX_READONLY_PTC_OUTPUT_BYTES,
  )
  const maxToolCalls = options.maxToolCalls ?? MAX_READONLY_PTC_TOOL_CALLS
  const timeoutMs = options.timeoutMs ?? READONLY_PTC_TIMEOUT_MS

  const definition = defineTool({
    name: READONLY_PTC_TOOL_NAME,
    description:
      '在严格只读 PTC 沙箱中执行一段 JavaScript 异步代码（async function body，支持顶层 await 与 return），'
      + '用于批量检索、聚合分析或交叉核对信息而无需来回多轮对话。'
      + '脚本内通过 `await tools.<toolName>(args)` 仅可调用当前会话可见的只读工具（`planAccess === "read"`），'
      + '严禁任何写入、Shell 或递归调用；每次子调用均经过完整守卫链与沙箱校验，'
      + `单次最多 ${String(maxToolCalls)} 次工具调用，代码上限 ${String(Math.floor(maxCodeBytes / 1024))} KiB，`
      + `输出按 UTF-8 截断在 ${String(Math.floor(maxOutputBytes / 1024))} KiB 内。`,
    planAccess: 'read',
    isConcurrencySafe: () => true,
    timeoutMs,
    parameters: {
      code: {
        type: 'string',
        required: true,
        description: `待执行的 JavaScript 异步代码片段（async function body，支持顶层 await 和 return，UTF-8 上限 ${String(Math.floor(maxCodeBytes / 1024))} KiB）。`,
      },
      purpose: {
        type: 'string',
        description: '可选。简短说明本次只读脚本的分析目的（用于界面展示）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          toolCalls: { type: 'integer', required: true },
          availableTools: { type: 'array', required: true, items: { type: 'string' } },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          sandbox: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mode: { type: 'string', required: true, enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              denied: { type: 'boolean', required: true },
              enforcement: { type: 'string', enum: ['full', 'partial'] },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.output.length > 0 ? value.output : '(avenlo_readonly_ptc 执行完成，无输出)',
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: args.purpose !== undefined && args.purpose.trim().length > 0
        ? args.purpose.trim()
        : '只读脚本聚合分析',
      kind: 'execute',
      rawInput: args.code,
    }),
    async execute(args, exec): Promise<ReadonlyPtcToolOutput> {
      const agents = agent.ctx.get('agents')
      if (agents === undefined || exec.agent !== agent || agents.get(agent.id) !== agent) {
        throw new Error('avenlo_readonly_ptc: 调用方不是已登记该工具的运行中 Agent。')
      }
      if (!agents.roots().includes(agent)) {
        throw new Error('avenlo_readonly_ptc: 仅根会话 Agent 可调用只读 PTC 工具。')
      }

      const callSignal = AbortSignal.any([lifetime, exec.signal])
      callSignal.throwIfAborted()

      if (args.code.trim().length === 0) {
        throw new Error('avenlo_readonly_ptc: code 不能为空。')
      }
      const codeBytes = Buffer.byteLength(args.code, 'utf8')
      if (codeBytes > maxCodeBytes) {
        throw new Error(`avenlo_readonly_ptc: code 超过上限（${String(codeBytes)} > ${String(maxCodeBytes)} 字节）。`)
      }

      const runtime = peekPtcRuntime(scope)
      if (runtime === undefined) {
        throw new Error('avenlo_readonly_ptc: 当前运行环境未挂载 ptcRuntime。')
      }
      if (runtime.supportsStrictReadOnlyProcess !== true) {
        throw new Error('avenlo_readonly_ptc: 当前 ptcRuntime 不支持严格只读进程沙箱（strictReadOnly）。')
      }

      const tools = agent.ctx.tools
      const deferralLookup = peekToolDeferralReadonly(agent.ctx)
      const readonlyTools = collectReadonlyTools(tools, exec.agent)
      const availableTools = readonlyTools.map(entry => entry.name)

      const runController = new AbortController()
      const onOuterAbort = (): void => { runController.abort(callSignal.reason) }
      callSignal.addEventListener('abort', onOuterAbort, { once: true })
      const runOver = (): boolean => runController.signal.aborted

      let toolCalls = 0
      const functions: Record<string, ReadonlyPtcBindingFunction> = Object.create(null) as Record<string, ReadonlyPtcBindingFunction>

      for (const entry of readonlyTools) {
        const toolName = entry.name
        const toolSchema = entry.schema
        const binding: ReadonlyPtcBindingFunction = async (rawArgs: unknown): Promise<ReadonlyPtcJsonValue> => {
          if (runOver()) {
            throw new Error(`avenlo_readonly_ptc 已结束，已取消对 ${toolName} 的调用。`)
          }
          if (toolCalls >= maxToolCalls) {
            throw new Error(`avenlo_readonly_ptc: 单次脚本工具调用次数超过上限（${String(maxToolCalls)} 次）。`)
          }
          toolCalls += 1
          const callIndex = toolCalls
          const normalizedArgs = normalizeBindingArgs(rawArgs)
          const subCallId = `${String(exec.callId)}:ro-ptc:${String(callIndex)}` as typeof exec.callId
          const subInput: ToolExecutionInput = {
            callId: subCallId,
            rootCallId: exec.rootCallId,
            name: toolName,
            schema: toolSchema,
            arguments: normalizedArgs,
            ...(exec.agent === undefined ? {} : { agent: exec.agent }),
            parent: exec.token,
            signal: runController.signal,
          }
          const subResult = entry.deferred === true
            && exec.agent !== undefined
            && tools.get(toolName, exec.agent) === undefined
            && typeof deferralLookup?.invokeReadonlyDeferredTool === 'function'
            ? await deferralLookup.invokeReadonlyDeferredTool(exec.agent, toolName, () => tools.execute(subInput))
            : await tools.execute(subInput)
          for (const deferred of subResult.additionalContexts ?? []) {
            exec.deferContext(deferred)
          }
          if (runOver()) {
            throw new Error(`avenlo_readonly_ptc 已结束，已丢弃 ${toolName} 的结果。`)
          }
          if (subResult.isError) {
            throw new Error(subResult.error.message)
          }
          return subResult.value
        }
        Object.defineProperty(functions, toolName, { enumerable: true, value: binding })
      }

      try {
        const cwd = await resolveWorkingDirectory(scope, exec, runController.signal)
        runController.signal.throwIfAborted()
        const sandboxPolicy = resolveReadonlySandboxPolicy(scope, exec, cwd)
        const effectiveTimeout = runtime.timeout === undefined
          ? timeoutMs
          : Math.min(timeoutMs, runtime.timeout.maxMs)

        const spec = runtime.resolve({
          program: args.code,
          bindings: [{
            global: 'tools',
            functions,
            errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
          }],
          cwd,
          timeoutMs: effectiveTimeout,
          sandboxPolicy,
          strictReadOnly: true,
          signal: runController.signal,
        })

        const result = await runtime.run(spec)
        if (result.error !== undefined) {
          const logsPart = result.logs.length > 0 ? `\nCaptured output:\n${result.logs.join('\n')}` : ''
          const rawError = `avenlo_readonly_ptc 执行失败 (${result.error.kind}): ${result.error.message}${logsPart}`
          throw new Error(truncateUtf8Bytes(rawError, maxOutputBytes).text)
        }

        const rawOutput = formatRunOutput(result)
        const bounded = truncateUtf8Bytes(rawOutput, maxOutputBytes)
        return {
          ok: true,
          toolCalls,
          availableTools,
          output: bounded.text,
          truncated: bounded.truncated,
          ...(result.sandbox === undefined ? {} : { sandbox: result.sandbox }),
        }
      } finally {
        runController.abort('avenlo_readonly_ptc settled')
        callSignal.removeEventListener('abort', onOuterAbort)
      }
    },
  })

  const deferral = agent.ctx.get('avenloToolDeferral')
  const disposeTool = typeof deferral?.registerAgentTool === 'function'
    ? deferral.registerAgentTool(agent, definition, {
      category: 'explain',
      keywords: ['只读脚本', '批量检索', '聚合', 'ptc', 'readonly', 'script', 'batch'],
    })
    : agent.ctx.tools.register(definition)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeTool()
  }
}
