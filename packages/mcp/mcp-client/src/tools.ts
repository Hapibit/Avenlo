/**
 * Tool bridge: discovers MCP tools, registers them on the harness ToolRuntime
 * under deterministic server-qualified public names, and handles re-sync when
 * the server's tool list changes.
 *
 * Naming contract (see the mcp-client Agent Note "Naming invariants"): every MCP tool
 * has the stable identity `(serverName, rawName)`; the model-facing public name
 * is `mcp__<serverName>__<rawName>`, normalized to the DeepSeek function-name
 * constraints. The raw name is only ever sent on the wire (`tools/call`); the
 * public name is never parsed to recover it.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { specTypeSchemas, type Client, type ImageContent } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import { isImageAdmissionError } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  McpToolSearchIndex,
  SEARCH_TOOLS_RAW_NAME,
  createMcpToolSearchDefinition,
  resolveDeferLoadingMode,
  resolveDeferLoadingThreshold,
  resolveMaxResultChars,
  shouldDeferServerTools,
  truncateMcpContentBlocks,
  truncateMcpText,
  type DeferLoadingMode,
  type McpToolIndexEntry,
  type McpTruncationSpilloverHint,
} from './tool-search.ts'
import { compactToolInputSchema } from './schema-compact.ts'
import {
  McpResultStore,
  READ_RESULT_RAW_NAME,
  createMcpReadResultDefinition,
} from './result-store.ts'
import {
  McpReadCache,
  canonicalReadCacheKey,
  resolveReadCacheTtlMs,
} from './read-cache.ts'

/** Minimal model/UI-facing summary of one synchronized MCP tool. */
export interface McpToolSummary {
  /** Upstream MCP tool name. */
  readonly name: string
  /** Harness ToolRuntime public name (`mcp__<serverName>__<rawName>`). */
  readonly publicName: string
  /** Short tool description reported by the MCP server. */
  readonly description: string
}

/** Resolved options relevant to tool bridging. */
export interface ToolBridgeOptions {
  /** Whether a registry conflict is contained or rejects this synchronization. */
  registrationFailure: 'contain' | 'throw'
  /** Stable local namespace for this server's model-facing tool names. */
  serverName: string
  /** Timeout per tool call in milliseconds. */
  toolCallTimeoutMs: number
  /** Deferred tool loading mode: `'auto'`, `true`, or `false` (default `'auto'`). */
  deferLoading?: DeferLoadingMode
  /** Tool count threshold above which `'auto'` activates deferral (integer >= 1, default 8). */
  deferLoadingThreshold?: number
  /** Raw upstream MCP tool names kept eager even when deferred loading is active. */
  eagerTools?: readonly string[]
  /** Maximum model-facing text characters before deterministic head/tail truncation (default 65536). */
  maxResultChars?: number
  /** Strip non-semantic JSON Schema metadata noise before registering tool definitions (default `true`). */
  compactSchemas?: boolean
  /** Short-TTL memoization window in ms for `readOnlyHint: true` tools (`0` disables caching, default 15000). */
  readCacheTtlMs?: number
  /** Optional observer invoked after a generation swaps in with its discovered upstream tool summaries. */
  onSynced?: (tools: readonly McpToolSummary[]) => void
}

/** State for one sync generation: the current set of disposers keyed by public name. */
export type ToolDisposers = Map<string, () => void>

/** Generation-scoped teardown hooks paired with each {@link ToolDisposers} map. */
const generationCleanups = new WeakMap<ToolDisposers, () => void>()

/**
 * Unregister every tool owned by one sync generation (including any lazily
 * registered `read_result` tool) and clear its per-generation result spillover
 * store and read-only call cache.
 * @param disposers - Live disposer map returned by {@link syncTools}.
 */
export function disposeToolGeneration(disposers: ToolDisposers): void {
  const cleanup = generationCleanups.get(disposers)
  if (cleanup !== undefined) {
    generationCleanups.delete(disposers)
    cleanup()
  }
  for (const dispose of [...disposers.values()]) dispose()
  disposers.clear()
}

/** Whether a raw upstream MCP response is a valid non-error CallToolResult safe to memoize. */
function isCacheableRawMcpResult(raw: unknown): boolean {
  const parsed = specTypeSchemas.CallToolResult['~standard'].validate(raw)
  return parsed.issues === undefined && parsed.value.isError !== true
}

/** Callback seam allowing {@link createMcpToolDefinition} to spill oversized text outputs. */
export interface McpToolSpilloverHandler {
  /**
   * Persist one full raw text payload and lazily expose the server's companion reader tool.
   * @param rawText - Complete un-truncated text output.
   * @param toolName - Public or raw tool name recorded alongside the stored entry.
   * @returns Spillover handle metadata for the truncation notice, or `undefined` if unavailable.
   */
  spill(rawText: string, toolName: string): McpTruncationSpilloverHint | undefined
}

/** Canonical MCP result exposed to PTC mode without discarding protocol blocks. */
export type McpResult<Structured extends JsonValue = JsonValue> = {
  content: JsonValue[]
  structuredContent?: Structured
}

/**
 * DeepSeek function-name contract: at most 64 characters. Wire-protocol
 * constant, not configuration.
 */
const MAX_PUBLIC_NAME_LENGTH = 64

/** DeepSeek function-name contract: only `[A-Za-z0-9_-]` is allowed. */
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g

/** Hex chars of the SHA-256 identity hash appended on lossy normalization. */
const HASH_LENGTH = 12

/** Raster formats supported by the durable attachment vocabulary. */
const IMAGE_MEDIA_TYPES: readonly ImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]

/** Canonical RFC 4648 base64, excluding whitespace and URL-safe aliases. */
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * Derive the model-facing public name for one MCP tool.
 *
 * Deterministic pure function of `(serverName, rawName)`: the clean case is
 * `mcp__<serverName>__<rawName>` verbatim. When character replacement or
 * truncation to the DeepSeek function-name contract (64 chars,
 * `[A-Za-z0-9_-]`) changes the name, a 12-hex-char SHA-256 hash of the
 * identity is appended so distinct MCP identities never collapse into the
 * same public name.
 *
 * @param serverName - Stable local namespace from plugin config.
 * @param rawName - The MCP server's own tool name.
 * @returns The globally unique, model-facing ToolRuntime name.
 */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}

/**
 * Sync the MCP server's tool list into the harness ToolRuntime.
 *
 * Two phases keep the swap safe:
 *
 * 1. Fetch: let the SDK aggregate `tools/list` and build the full next
 *    generation of `ToolDefinition`s under public names. Any failure here
 *    (network error or duplicate raw name) rejects
 *    and leaves the previous generation registered untouched.
 * 2. Swap: dispose the previous generation, register the new one. A registry
 *    conflict here can only mean a foreign registration squats on this
 *    server's `mcp__<serverName>__` namespace — the partial generation is
 *    rolled back (zero tools from this server) and logged. Initial strict
 *    synchronization may propagate the conflict so its parent transaction
 *    rejects; ordinary clients and later re-syncs return an empty map.
 *
 * @param client - Connected MCP Client instance used to list and call tools.
 * @param ctx - Cordis context providing the `tools` service for registration.
 * @param opts - Bridge options: server namespace and per-call timeout.
 * @param previous - Disposer map from the prior sync generation; disposed
 *   during the swap phase (only after the fetch phase succeeded).
 * @returns A map of registered public tool names to their unregister
 *   disposers — the exact set of live registrations owned by this server.
 */
export async function syncTools(
  client: Client,
  ctx: Context,
  opts: ToolBridgeOptions,
  previous: ToolDisposers,
): Promise<ToolDisposers> {
  const deferMode = resolveDeferLoadingMode(opts.deferLoading, `mcp-client(${opts.serverName}): deferLoading`)
  const deferThreshold = resolveDeferLoadingThreshold(
    opts.deferLoadingThreshold,
    `mcp-client(${opts.serverName}): deferLoadingThreshold`,
  )
  const maxResultChars = resolveMaxResultChars(
    opts.maxResultChars,
    `mcp-client(${opts.serverName}): maxResultChars`,
  )
  const readCacheTtlMs = resolveReadCacheTtlMs(
    opts.readCacheTtlMs,
    `mcp-client(${opts.serverName}): readCacheTtlMs`,
  )
  const compactSchemas = opts.compactSchemas ?? true
  const eagerTools = new Set(opts.eagerTools ?? [])

  // Phase 1: fetch and build the next generation without touching the registry.
  const definitions = new Map<string, ToolDefinition>()
  const response = client.getServerCapabilities()?.tools === undefined
    ? { tools: [] }
    : await client.listTools(undefined, { cacheMode: 'refresh' })
  const deferActive = shouldDeferServerTools(response.tools.length, deferMode, deferThreshold)
  const searchToolName = publicToolName(opts.serverName, SEARCH_TOOLS_RAW_NAME)
  const readResultToolName = publicToolName(opts.serverName, READ_RESULT_RAW_NAME)
  const indexEntries: McpToolIndexEntry[] = []
  let deferredCount = 0
  let hasUpstreamSearchTools = false
  let hasUpstreamReadResult = false

  for (const tool of response.tools) {
    const publicName = publicToolName(opts.serverName, tool.name)
    if (tool.name === SEARCH_TOOLS_RAW_NAME || publicName === searchToolName) {
      hasUpstreamSearchTools = true
    }
    if (tool.name === READ_RESULT_RAW_NAME || publicName === readResultToolName) {
      hasUpstreamReadResult = true
    }
  }

  const resultStore = new McpResultStore()
  const readCache = readCacheTtlMs > 0 ? new McpReadCache({ ttlMs: readCacheTtlMs }) : undefined
  const disposers: ToolDisposers = new Map()
  let generationDisposed = false
  let readResultDisposer: (() => void) | undefined
  let stopContextEffect: (() => Promise<void>) | undefined

  const cleanupGeneration = (): void => {
    if (generationDisposed) return
    generationDisposed = true
    const unregisterReadResult = readResultDisposer
    readResultDisposer = undefined
    if (unregisterReadResult !== undefined) {
      unregisterReadResult()
    }
    resultStore.dispose()
    readCache?.dispose()
    const stopEffect = stopContextEffect
    stopContextEffect = undefined
    if (stopEffect !== undefined) void stopEffect()
  }

  const spillover: McpToolSpilloverHandler | undefined = hasUpstreamReadResult
    ? undefined
    : {
      spill(rawText: string, toolName: string): McpTruncationSpilloverHint | undefined {
        if (generationDisposed) return undefined
        if (readResultDisposer === undefined) {
          try {
            const rawUnregister = ctx.tools.register(
              createMcpReadResultDefinition(opts.serverName, readResultToolName, resultStore),
            )
            let unregistered = false
            const wrappedUnregister = (): void => {
              if (unregistered) return
              unregistered = true
              readResultDisposer = undefined
              disposers.delete(readResultToolName)
              rawUnregister()
            }
            readResultDisposer = wrappedUnregister
            disposers.set(readResultToolName, wrappedUnregister)
          } catch (error) {
            ctx.logger.warn(`mcp-client(${opts.serverName}): lazy read_result registration skipped: ${String(error)}`)
            return undefined
          }
        }
        const saved = resultStore.save(rawText, { toolName })
        return {
          resultId: saved.id,
          totalLines: saved.totalLines,
          readToolName: readResultToolName,
        }
      },
    }

  const eagerAlternatives = new Map<string, ToolDefinition>()
  const activeUnregisters = new Map<string, () => void>()
  for (const tool of response.tools) {
    const publicName = publicToolName(opts.serverName, tool.name)
    if (definitions.has(publicName)) {
      throw new Error(
        `mcp-client(${opts.serverName}): server listed tool "${tool.name}" more than once — invalid tool list`,
      )
    }
    const deferred = deferActive && !eagerTools.has(tool.name)
    if (deferred) deferredCount += 1
    const description = tool.description ?? ''
    const isReadOnly = tool.annotations?.readOnlyHint === true
    const definition = createMcpToolDefinition(ctx, {
      name: publicName,
      rawName: tool.name,
      description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      taskRequired: tool.execution?.taskSupport === 'required',
      ...deferred ? { deferLoading: true } : {},
      timeoutMs: opts.toolCallTimeoutMs + 5_000,
      maxResultChars,
      compactSchemas,
      ...spillover === undefined ? {} : { spillover },
      call: (args, execution) => {
        if (readCache === undefined) {
          return client.callTool(
            { name: tool.name, arguments: args },
            { signal: execution.signal, timeout: opts.toolCallTimeoutMs, toolDefinition: tool },
          )
        }
        if (isReadOnly) {
          const cacheKey = canonicalReadCacheKey(tool.name, args)
          return readCache.getOrLoad(
            cacheKey,
            execution.signal,
            flightSignal => client.callTool(
              { name: tool.name, arguments: args },
              { signal: flightSignal, timeout: opts.toolCallTimeoutMs, toolDefinition: tool },
            ),
            { shouldCache: isCacheableRawMcpResult },
          )
        }
        readCache.clear()
        return client.callTool(
          { name: tool.name, arguments: args },
          { signal: execution.signal, timeout: opts.toolCallTimeoutMs, toolDefinition: tool },
        )
      },
    })
    definitions.set(publicName, definition)
    if (deferred) {
      const { deferLoading: _omitDeferred, ...activeDefinition } = definition
      eagerAlternatives.set(publicName, activeDefinition)
    }
    indexEntries.push({
      publicName,
      rawName: tool.name,
      description,
      inputSchema: tool.inputSchema,
      deferred,
    })
  }

  if (deferredCount > 0 && !hasUpstreamSearchTools && !definitions.has(searchToolName)) {
    const index = new McpToolSearchIndex(indexEntries)
    const activateMatchedTools = (matchedPublicNames: readonly string[]): string[] => {
      if (!disposers.has(searchToolName)) return []
      const promoted: string[] = []
      for (const publicName of matchedPublicNames) {
        const activeDef = eagerAlternatives.get(publicName)
        const currentUnregister = activeUnregisters.get(publicName)
        if (activeDef === undefined || currentUnregister === undefined) continue
        currentUnregister()
        try {
          const nextUnregister = ctx.tools.register(activeDef)
          activeUnregisters.set(publicName, nextUnregister)
          eagerAlternatives.delete(publicName)
          index.markActivated(publicName)
          promoted.push(publicName)
        } catch {
          const fallbackDef = definitions.get(publicName)
          if (fallbackDef !== undefined) {
            try {
              activeUnregisters.set(publicName, ctx.tools.register(fallbackDef))
            } catch {
              activeUnregisters.delete(publicName)
            }
          }
        }
      }
      return promoted
    }
    definitions.set(searchToolName, createMcpToolSearchDefinition(opts.serverName, searchToolName, index, activateMatchedTools))
  }

  // Phase 2: swap generations.
  disposeToolGeneration(previous)
  let remainingBaseRegistrations = 0
  try {
    for (const [publicName, definition] of definitions) {
      const unregister = ctx.tools.register(definition)
      activeUnregisters.set(publicName, unregister)
      remainingBaseRegistrations += 1
      let disposedSelf = false
      disposers.set(publicName, () => {
        if (disposedSelf) return
        disposedSelf = true
        disposers.delete(publicName)
        const currentUnregister = activeUnregisters.get(publicName)
        activeUnregisters.delete(publicName)
        eagerAlternatives.delete(publicName)
        currentUnregister?.()
        remainingBaseRegistrations -= 1
        if (remainingBaseRegistrations <= 0) cleanupGeneration()
      })
    }
  } catch (error) {
    // A conflict on an `mcp__<serverName>__`-qualified name means a foreign
    // registration occupies this server's namespace. Roll back so the model
    // sees either the full generation or none of it — never a partial set.
    cleanupGeneration()
    for (const dispose of [...disposers.values()]) dispose()
    disposers.clear()
    ctx.logger.error(`mcp-client(${opts.serverName}): tool registration failed, no tools registered: ${String(error)}`)
    opts.onSynced?.([])
    if (opts.registrationFailure === 'throw') throw error
    return new Map()
  }
  generationCleanups.set(disposers, cleanupGeneration)
  stopContextEffect = ctx.effect(() => () => { cleanupGeneration() }, `mcp-client.generation:${opts.serverName}`)
  opts.onSynced?.(indexEntries.map(entry => ({
    name: entry.rawName,
    publicName: entry.publicName,
    description: entry.description,
  })))
  return disposers
}

/** Fields read from canonical content, including policy-owned value replacements. */
interface McpContentBlock {
  type: string
  text?: string
  mimeType?: string
  data?: string
  name?: string
  uri?: string
}

/** Async rich projection staged for one exact ToolRuntime execution. */
interface PreparedProjection {
  /** Canonical MCP value returned by execute before registry materialization. */
  value: McpResult
  /** Synchronous output.render projection expected before finalization. */
  fallback: ContentBlock[]
  /** Image-enriched or explicit-refusal projection prepared during execute. */
  content: ContentBlock[]
}

/** Keep a supported advertised schema; unsupported MCP vocabulary falls back to JsonValue. */
function supportedOutputSchema(candidate: unknown): JsonSchemaNode | undefined {
  if (candidate === undefined) return undefined
  try {
    assertSupportedJsonSchema(candidate)
    return candidate
  } catch {
    return undefined
  }
}

/** One upstream MCP tool and the callback that obtains its raw protocol result. */
export interface McpToolDefinitionOptions {
  /** ToolRuntime name presented to the model. */
  name: string
  /** Upstream name used in result diagnostics. */
  rawName: string
  /** Upstream model-facing description. */
  description: string
  /** Upstream JSON input schema. */
  inputSchema: Record<string, unknown>
  /** Advertised structured output schema, when present. */
  outputSchema?: unknown
  /** Whether the upstream tool requires the unsupported task execution extension. */
  taskRequired?: boolean
  /** Request deferred loading of this tool definition on the model wire. */
  deferLoading?: boolean
  /** Optional ToolRuntime execution timeout in milliseconds. */
  timeoutMs?: number
  /** Optional maximum model-facing text characters before deterministic head/tail truncation. */
  maxResultChars?: number
  /** Strip non-semantic JSON Schema metadata noise from `parameters` (default `true`). */
  compactSchemas?: boolean
  /** Optional spillover handler retaining oversized text payloads for lazy `read_result` slicing. */
  spillover?: McpToolSpilloverHandler
  /**
   * Obtain one raw MCP result from the provider.
   * @param args - model arguments admitted by the ToolRuntime.
   * @param execution - exact ToolRuntime invocation, including its Agent and cancellation.
   * @returns the external result object, validated before content projection.
   */
  call(args: Record<string, unknown>, execution: ToolExecution): Promise<unknown>
}

/**
 * Adapt an upstream MCP tool to canonical values and durable image content.
 * Registration, provider lifetime, deadlines, and transport belong to the caller.
 * @param ctx - plugin context carrying optional attachment and model services.
 * @param options - upstream tool fields and its raw-result callback.
 * @returns the unregistered ToolRuntime definition.
 */
export function createMcpToolDefinition(
  ctx: Context,
  options: McpToolDefinitionOptions,
): ToolDefinition {
  const { name, rawName, description, inputSchema } = options
  const compactSchemas = options.compactSchemas ?? true
  const parameters = compactSchemas ? compactToolInputSchema(inputSchema) : inputSchema
  const maxResultChars = options.maxResultChars === undefined
    ? undefined
    : resolveMaxResultChars(options.maxResultChars, `createMcpToolDefinition(${name}): maxResultChars`)
  const projections = new WeakMap<ToolExecution, PreparedProjection>()
  return {
    name,
    description,
    parameters,
    ...options.deferLoading === true ? { deferLoading: true as const } : {},
    ...options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? { timeoutMs: Math.trunc(options.timeoutMs) }
      : {},
    output: createOutput(rawName, supportedOutputSchema(options.outputSchema), maxResultChars),
    execute: createExecutor(ctx, options, projections, maxResultChars),
    projectContent(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) {
      const projection = projections.get(exec)
      if (projection === undefined) return undefined
      projections.delete(exec)
      if (result.isError) return undefined
      if (!isDeepStrictEqual(result.value, projection.value)) return undefined
      if (!isDeepStrictEqual(result.content, projection.fallback)) return undefined
      return projection.content
    },
  }
}

/** Build the canonical result schema and existing Native text projection. */
function createOutput(
  rawName: string,
  structuredSchema: JsonSchemaNode | undefined,
  maxResultChars: number | undefined,
): ToolDefinition['output'] {
  return {
    schema: {
      type: 'object',
      properties: {
        content: { type: 'array', items: {} },
        structuredContent: structuredSchema ?? {},
      },
      required: structuredSchema === undefined ? ['content'] : ['content', 'structuredContent'],
      additionalProperties: false,
    },
    render(_args: unknown, value: JsonValue) {
      const result = value as McpResult
      const rawText = extractText(result.content, rawName)
      const text = maxResultChars === undefined ? rawText : truncateMcpText(rawText, maxResultChars).text
      return [{ type: 'text', text }]
    },
  }
}

/**
 * Invoke the caller-owned raw-result callback and prepare canonical content.
 * MCP isError results reject before image storage so ToolRuntime records failure.
 */
function createExecutor(
  ctx: Context,
  options: McpToolDefinitionOptions,
  projections: WeakMap<ToolExecution, PreparedProjection>,
  maxResultChars: number | undefined,
): ToolDefinition['execute'] {
  const { rawName, taskRequired } = options
  return async (args: unknown, exec: ToolExecution) => {
    if (taskRequired) {
      throw new Error(`Tool "${rawName}" requires task-based execution, which this bridge does not support`)
    }
    // The agent loop passes `JSON.parse(model_arguments)` which is usually an
    // object, but models occasionally double-encode JSON objects as a string or
    // emit non-object JSON values. Rescue JSON-encoded plain objects; reject
    // arrays and unparseable primitives down to {} so the MCP server returns a
    // specific "missing required param" error the model can learn from.
    let argsObj: Record<string, unknown> = {}
    if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
      argsObj = args as Record<string, unknown>
    } else if (typeof args === 'string') {
      const trimmed = args.trim()
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const rescued: unknown = JSON.parse(trimmed)
          if (typeof rescued === 'object' && rescued !== null && !Array.isArray(rescued)) {
            argsObj = rescued as Record<string, unknown>
          }
        } catch {
          // Keep {} fallback for unparseable strings.
        }
      }
    }
    const parsed = specTypeSchemas.CallToolResult['~standard'].validate(await options.call(argsObj, exec))
    if (parsed.issues !== undefined) {
      throw new Error(`Tool "${rawName}" returned an invalid MCP result: ${parsed.issues.map(issue => issue.message).join('; ')}`)
    }
    const result = parsed.value

    const content = result.content as unknown as JsonValue[]
    const text = extractText(content, rawName)
    const boundedText = maxResultChars === undefined ? text : truncateMcpText(text, maxResultChars).text

    // MCP isError → throw so ToolRuntime produces an isError result for the model.
    if (result.isError === true) {
      if (maxResultChars !== undefined && text.length > maxResultChars && options.spillover !== undefined) {
        const hint = options.spillover.spill(text, options.name)
        if (hint !== undefined) {
          throw new Error(truncateMcpText(text, maxResultChars, hint).text)
        }
      }
      throw new Error(boundedText)
    }

    const value: McpResult = {
      content,
      ...result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent as JsonValue }
        : {},
    }
    if (containsImage(content)) {
      const fallback: ContentBlock[] = [{ type: 'text', text: boundedText }]
      const rawProjected = await prepareImageProjection(ctx, exec, content, rawName)
      let projected: ContentBlock[]
      if (maxResultChars === undefined) {
        projected = rawProjected
      } else {
        let projectedTextChars = 0
        for (const block of rawProjected) {
          if (block.type === 'text') projectedTextChars += block.text.length
        }
        let hint: McpTruncationSpilloverHint | undefined
        if (projectedTextChars > maxResultChars && options.spillover !== undefined) {
          const fullProjectedText = rawProjected
            .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
            .map(block => block.text)
            .join('\n')
          hint = options.spillover.spill(fullProjectedText, options.name)
        }
        projected = truncateMcpContentBlocks(rawProjected, maxResultChars, hint)
      }
      projections.set(exec, { value, fallback, content: projected })
    } else if (maxResultChars !== undefined && text.length > maxResultChars && options.spillover !== undefined) {
      const hint = options.spillover.spill(text, options.name)
      if (hint !== undefined) {
        const fallback: ContentBlock[] = [{ type: 'text', text: boundedText }]
        const spilled = truncateMcpText(text, maxResultChars, hint)
        projections.set(exec, { value, fallback, content: [{ type: 'text', text: spilled.text }] })
      }
    }
    return value
  }
}

/** Whether an untrusted MCP content array contains a declared image block. */
function containsImage(content: JsonValue[]): boolean {
  return content.some(value => isRecord(value) && value.type === 'image')
}

/** Narrow one JSON value to a string-keyed object. */
function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrow a declared MIME string to the durable image vocabulary. */
function isImageMediaType(value: string): value is ImageMediaType {
  return IMAGE_MEDIA_TYPES.includes(value as ImageMediaType)
}

/** Decode one projected image without accepting base64 aliases. */
function decodeImage(block: ImageContent): SaveImageAttachment {
  if (!isImageMediaType(block.mimeType)) {
    throw new Error('the declared media type is not PNG, JPEG, WebP, or GIF')
  }
  if (!CANONICAL_BASE64.test(block.data)) {
    throw new Error('the image data is not canonical base64')
  }
  const data = Buffer.from(block.data, 'base64')
  if (data.toString('base64') !== block.data) {
    throw new Error('the image data is not canonical base64')
  }
  return { data, mediaType: block.mimeType }
}

/**
 * Resolve the active model route and durable store for an image-bearing result.
 * @param ctx - plugin context with optional services.
 * @param exec - exact tool execution whose agent supplies the latest route.
 * @returns the attachment store after exact positive image-capability proof.
 */
async function resolveImageAdmission(ctx: Context, exec: ToolExecution): Promise<AttachmentStore> {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) throw new Error('no attachment store is mounted')
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new Error('the current model route could not be resolved')
  }
  let info: Awaited<ReturnType<typeof llm.resolveModelInfo>>
  try {
    info = await llm.resolveModelInfo(provider, model, exec.signal)
  } catch {
    throw new Error('the current model route could not be verified')
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    throw new Error(`model "${model}" does not declare image input`)
  }
  if (exec.signal.aborted) throw new Error('the tool call was canceled before image storage')
  return attachments
}

/** Stable diagnostic text for an image block that was not admitted. */
function imageDiagnostic(block: McpContentBlock, reason: string): string {
  const mediaType = block.mimeType ?? 'unknown media type'
  return `[image unavailable: ${mediaType}; ${reason}; raw image data remains available to programmatic callers]`
}

/**
 * Decode, preflight, and durably save one MCP result's ordered image batch.
 * Any refusal projects every image as text while retaining the canonical raw
 * value for programmatic callers.
 */
async function prepareImageProjection(
  ctx: Context,
  exec: ToolExecution,
  content: JsonValue[],
  toolName: string,
): Promise<ContentBlock[]> {
  const decoded: SaveImageAttachment[] = []
  const validationErrors = new Map<number, string>()
  const imageIndexes: number[] = []
  for (const [index, value] of content.entries()) {
    if (!isRecord(value) || value.type !== 'image') continue
    imageIndexes.push(index)
    try {
      decoded.push(decodeImage(value as unknown as ImageContent))
    } catch (error: unknown) {
      // decodeImage owns every throw above and always produces Error.
      validationErrors.set(index, (error as Error).message)
    }
  }
  if (validationErrors.size > 0) {
    return projectContent(content, toolName, (block, index) => ({
      type: 'text',
      text: imageDiagnostic(
        block,
        validationErrors.get(index) ?? 'another image in the same result was invalid',
      ),
    }))
  }

  let attachments: AttachmentStore
  try {
    attachments = await resolveImageAdmission(ctx, exec)
  } catch (error: unknown) {
    // resolveImageAdmission contains provider failures and throws Error only.
    const reason = (error as Error).message
    return projectContent(content, toolName, block => ({ type: 'text', text: imageDiagnostic(block, reason) }))
  }

  try {
    const refs = await attachments.saveImages(decoded)
    const byIndex = new Map(imageIndexes.map((index, offset) => [index, refs[offset] as ImageAttachmentRef] as const))
    return projectContent(content, toolName, (_block, index) => ({
      type: 'image',
      attachment: byIndex.get(index) as ImageAttachmentRef,
    }))
  } catch (error: unknown) {
    const reason = isImageAdmissionError(error)
      ? `image admission rejected the result: ${error.message}`
      : 'durable image storage rejected the result'
    return projectContent(content, toolName, block => ({
      type: 'text',
      text: imageDiagnostic(block, reason),
    }))
  }
}

/**
 * Extract text from an MCP content array into a single string.
 * - text blocks: join with '\n'
 * - image/audio/resource blocks: replaced with a placeholder
 *
 * Policy-owned canonical-value replacements may omit fields required on the MCP wire.
 */
function extractText(mcpContent: JsonValue[], toolName: string): string {
  const content = projectContent(mcpContent, toolName)
  // The default image projector below also returns text, so this local call
  // cannot produce a core image block.
  return content.map(block => (block as Extract<ContentBlock, { type: 'text' }>).text).join('\n')
}

/**
 * Project ordered MCP blocks into the core content vocabulary.
 * Text-like runs are newline-coalesced; admitted images split those runs at
 * their original position.
 */
function projectContent(
  mcpContent: JsonValue[],
  toolName: string,
  image: (block: McpContentBlock, index: number) => ContentBlock = block => ({
    type: 'text',
    text: imageDiagnostic(block, 'this result was not admitted to durable model context'),
  }),
): ContentBlock[] {
  const projected: ContentBlock[] = []
  const text: string[] = []
  const flushText = (): void => {
    if (text.length === 0) return
    projected.push({ type: 'text', text: text.splice(0).join('\n') })
  }

  for (const [index, value] of mcpContent.entries()) {
    if (!isRecord(value)) {
      text.push('[unsupported MCP content block: expected an object]')
      continue
    }
    const block = value as unknown as McpContentBlock
    switch (block.type) {
      case 'text':
        if (block.text !== undefined) text.push(block.text)
        break
      case 'image':
        flushText()
        projected.push(image(block, index))
        break
      case 'resource_link':
        if (block.name === undefined || block.uri === undefined) {
          text.push('[resource link unavailable: the MCP block is missing its name or URI]')
        } else {
          text.push(`Resource link: ${block.name} (${block.uri})`)
        }
        break
      case 'audio':
        text.push(`[audio result unsupported: ${block.mimeType ?? 'unknown media type'}; raw audio data remains available to programmatic callers]`)
        break
      case 'resource':
        text.push('[embedded resource unsupported; raw resource data remains available to programmatic callers]')
        break
      default:
        text.push(`[unsupported MCP content type: ${block.type}]`)
    }
  }
  flushText()
  return projected.length > 0
    ? projected
    : [{ type: 'text', text: `(${toolName} returned no model-visible content)` }]
}
