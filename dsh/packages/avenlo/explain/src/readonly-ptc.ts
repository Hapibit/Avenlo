/**
 * On-demand read-only PTC tool (`avenlo_readonly_ptc`) for `@deepseek-ai/dsh-avenlo-explain`.
 * Exposes only static `planAccess === 'read'` tools inside a strict read-only PTC sandbox,
 * routing every nested call through `ctx.tools.execute` so all guards and sandboxes apply.
 * @module @deepseek-ai/dsh-avenlo-explain/readonly-ptc
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutionInput, ToolRunContext, ToolRuntime } from '@deepseek-ai/dsh-tools'
import { enrichInvalidToolArgsContent } from './tool-call-diagnostics.ts'

/** Wire tool name registered on root Agents when `ctx.ptcRuntime` is available. */
export const READONLY_PTC_TOOL_NAME = 'avenlo_readonly_ptc'

/** Maximum UTF-8 byte length accepted for the `code` argument (32 KiB). */
export const MAX_READONLY_PTC_CODE_BYTES = 32 * 1024

/** Maximum UTF-8 byte length retained in the returned output text (16 KiB). */
export const MAX_READONLY_PTC_OUTPUT_BYTES = 16 * 1024

/** Default maximum number of nested tool calls permitted in a single script run. */
export const MAX_READONLY_PTC_TOOL_CALLS = 40

/** Maximum concurrent in-flight nested sub-tool calls allowed within one script run. */
export const MAX_READONLY_PTC_CONCURRENCY = 4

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
  'avenlo_voice_hangup',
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

interface OptionalServiceReader {
  get(name: string): unknown
}

function isOptionalServiceReader(value: unknown): value is OptionalServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function getOptionalService(ctx: object, name: string): unknown {
  return isOptionalServiceReader(ctx) ? ctx.get(name) : undefined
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

/**
 * Probe whether a mounted `ctx.sandbox` provides `enforcement === 'full'` for strict read-only
 * process execution (preventing broken `avenlo_readonly_ptc` registration on Windows `windows-acl`
 * or partial Landlock hosts). Returns `true` when no `sandbox` service is mounted so isolated
 * unit tests using a mock `ptcRuntime` continue to rely on `supportsStrictReadOnlyProcess`.
 * @param scope - Cordis context to inspect for an optional `sandbox` service.
 * @param signal - Optional lifetime abort signal cancelling any confinement probe.
 * @returns `true` when full read-only confinement is available or no `sandbox` service is mounted.
 */
export async function supportsFullReadonlySandbox(
  scope: Context,
  signal?: AbortSignal,
): Promise<boolean> {
  const candidate = getOptionalService(scope, 'sandbox')
  if (typeof candidate !== 'object' || candidate === null) return true
  const record = candidate as Record<string, unknown>
  if (typeof record['status'] === 'function') {
    const status: unknown = (record['status'] as () => unknown).call(candidate)
    if (typeof status !== 'object' || status === null) return false
    return (status as Record<string, unknown>)['enforcement'] === 'full'
  }
  if (typeof record['confine'] === 'function') {
    try {
      const confine = record['confine'] as (
        argv: readonly string[],
        policy: { readonly mode: 'read-only'; readonly workspaceRoot: string },
        probeSignal?: AbortSignal,
      ) => Promise<unknown>
      const confined = await confine.call(
        candidate,
        [process.execPath, '-e', ''],
        { mode: 'read-only', workspaceRoot: process.cwd() },
        signal,
      )
      if (typeof confined !== 'object' || confined === null) return false
      return (confined as Record<string, unknown>)['enforcement'] === 'full'
    } catch (error: unknown) {
      if (signal?.aborted) return false
      console.warn(
        `explain: skipping ${READONLY_PTC_TOOL_NAME} because read-only sandbox probe failed (${error instanceof Error ? error.message : String(error)})`,
      )
      return false
    }
  }
  return true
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

function sliceUtf8Prefix(text: string, byteBudget: number): string {
  const len = text.length
  let used = 0
  let i = 0
  while (i < len) {
    const code = text.charCodeAt(i)
    let step = 1
    let bytes: number
    if (code <= 0x7f) {
      bytes = 1
    } else if (code <= 0x7ff) {
      bytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes = 4
        step = 2
      } else {
        bytes = 3
      }
    } else {
      bytes = 3
    }
    if (used + bytes > byteBudget) break
    used += bytes
    i += step
  }
  return i === len ? text : text.slice(0, i)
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
  if (noticeBytes > maxBytes) {
    // Extremely small custom budget: fit as many characters as possible without the notice.
    return { text: sliceUtf8Prefix(text, maxBytes), truncated: true, originalBytes }
  }

  const contentBudget = maxBytes - noticeBytes
  return {
    text: `${sliceUtf8Prefix(text, contentBudget)}${notice}`,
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
    if (schema.name.startsWith('mcp__')) continue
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
      + `输出按 UTF-8 截断在 ${String(Math.floor(maxOutputBytes / 1024))} KiB 内。`
      + '要求宿主提供完整只读进程沙箱（Linux bwrap / macOS Seatbelt）；若当前运行环境（如 Windows 部分 ACL 沙箱）提示不可用，请直接并行调用对应的只读工具，勿重复重试。',
    planAccess: 'read',
    isConcurrencySafe: () => false,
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

      const rawPtcArgs: Record<string, unknown> = { ...args }
      const unknownPtcKeys = Object.keys(rawPtcArgs).filter(k => rawPtcArgs[k] !== undefined && k !== 'code' && k !== 'purpose')
      if (unknownPtcKeys.length > 0) {
        throw new ToolArgsError([`avenlo_readonly_ptc: 不支持的参数字段 ${unknownPtcKeys.join(', ')}（可用：code, purpose）。`])
      }

      if (args.code.trim().length === 0) {
        throw new ToolArgsError(['avenlo_readonly_ptc: code 不能为空。'])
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
      let activeSubCalls = 0
      const waitQueue: Array<() => void> = []
      const wakeAllWaiters = (): void => {
        while (waitQueue.length > 0) {
          waitQueue.shift()?.()
        }
      }
      runController.signal.addEventListener('abort', wakeAllWaiters, { once: true })
      const acquireSubCallSlot = async (): Promise<boolean> => {
        while (!runOver()) {
          if (activeSubCalls < MAX_READONLY_PTC_CONCURRENCY) {
            activeSubCalls += 1
            return true
          }
          await new Promise<void>((resolve) => {
            waitQueue.push(resolve)
          })
        }
        return false
      }
      const releaseSubCallSlot = (): void => {
        activeSubCalls = Math.max(0, activeSubCalls - 1)
        if (!runOver() && activeSubCalls < MAX_READONLY_PTC_CONCURRENCY) {
          waitQueue.shift()?.()
        }
      }
      const functions: Record<string, ReadonlyPtcBindingFunction> = Object.create(null) as Record<string, ReadonlyPtcBindingFunction>

      for (const entry of readonlyTools) {
        const toolName = entry.name
        const toolSchema = entry.schema
        const binding: ReadonlyPtcBindingFunction = async (rawArgs: unknown): Promise<ReadonlyPtcJsonValue> => {
          if (runOver()) {
            throw new Error(`avenlo_readonly_ptc 已结束，已取消对 ${toolName} 的调用。`)
          }
          const normalizedArgs = normalizeBindingArgs(rawArgs)
          if (!await acquireSubCallSlot()) {
            throw new Error(`avenlo_readonly_ptc 已结束，已取消对 ${toolName} 的调用。`)
          }
          let subResult: Awaited<ReturnType<ToolRuntime['execute']>>
          try {
            if (runOver()) {
              throw new Error(`avenlo_readonly_ptc 已结束，已取消对 ${toolName} 的调用。`)
            }
            if (toolCalls >= maxToolCalls) {
              throw new Error(`avenlo_readonly_ptc: 单次脚本工具调用次数超过上限（${String(maxToolCalls)} 次）。`)
            }
            toolCalls += 1
            const callIndex = toolCalls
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
            subResult = entry.deferred === true
              && exec.agent !== undefined
              && typeof deferralLookup?.invokeReadonlyDeferredTool === 'function'
              ? await deferralLookup.invokeReadonlyDeferredTool(exec.agent, toolName, () => tools.execute(subInput))
              : await tools.execute(subInput)
          } finally {
            releaseSubCallSlot()
          }
          if (runOver()) {
            throw new Error(`avenlo_readonly_ptc 已结束，已丢弃 ${toolName} 的结果。`)
          }
          for (const deferred of subResult.additionalContexts ?? []) {
            exec.deferContext(deferred)
          }
          if (subResult.isError) {
            const errCode = subResult.error.info?.code
            const isInvalidArgsCode = errCode === 'INVALID_ARGS'
              || errCode === 'TOOL_ARGS_INVALID'
              || errCode === 'JSON_SCHEMA_INVALID'
            const enriched = isInvalidArgsCode
              ? enrichInvalidToolArgsContent(toolName, toolSchema.parameters, normalizedArgs, subResult.error.message)
              : undefined
            throw new Error(enriched ?? subResult.error.message)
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
          const fallbackHint = result.error.kind === 'sandbox-unavailable'
            ? '\n下一步建议：当前环境沙箱不支持严格只读进程隔离，请直接并行调用对应只读工具（如 read / glob / grep / avenlo_kb_*），勿重复调用 avenlo_readonly_ptc。'
            : ''
          const rawError = `avenlo_readonly_ptc 执行失败 (${result.error.kind}): ${result.error.message}${logsPart}${fallbackHint}`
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
