/** 知识库修订变更广播的安全派发辅助，确保外部监听异常不中断已提交主流程。 */
import type { Context } from '@deepseek-ai/cordis'

/** 知识库修订变更的只读脱敏事件载荷（仅含脱敏 ID 与原因，绝不包含文档正文或路径敏感信息）。 */
export interface KnowledgeRevisionChangedPayload {
  /** 受影响的已登记工作区标识（可选）。 */
  readonly workspaceId?: string
  /** 受影响的独立资料库标识（可选）。 */
  readonly libraryId?: string
  /** 变更原因标记（如 `workspace-libraries-updated`、`document-imported`、`document-replaced`、`document-removed`）。 */
  readonly reason: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast after workspace library bindings, document imports/replacements,
     * document removals, or index synchronizations commit cleanly.
     * Payload contains only sanitized identifiers and reason (never file paths or document contents).
     * @param payload - Affected workspace/library identifier(s) and change reason.
     * @mode emit
     */
    'avenlo/knowledge-revision-changed'(payload: {
      readonly workspaceId?: string
      readonly libraryId?: string
      readonly reason: string
    }): void
  }
}

/**
 * 安全向 Cordis 事件总线广播 `avenlo/knowledge-revision-changed`。
 * @param ctx - 当前插件或调用上下文。
 * @param payload - 仅含脱敏 `workspaceId`、`libraryId` 与 `reason` 的只读载荷。
 */
export function emitKnowledgeRevisionChanged(
  ctx: Context,
  payload: KnowledgeRevisionChangedPayload,
): void {
  const sanitized: KnowledgeRevisionChangedPayload = {
    ...(payload.workspaceId !== undefined && payload.workspaceId.length > 0
      ? { workspaceId: payload.workspaceId }
      : {}),
    ...(payload.libraryId !== undefined && payload.libraryId.length > 0
      ? { libraryId: payload.libraryId }
      : {}),
    reason: payload.reason,
  }
  try {
    if (typeof ctx.emit === 'function') {
      ctx.emit('avenlo/knowledge-revision-changed', sanitized)
    }
  } catch (emitError: unknown) {
    debugKnowledgeOptionalError(ctx, 'revision-event-emit', emitError)
  }
}

function formatKnowledgeError(error: unknown, nameOnly = false): string {
  if (nameOnly) return error instanceof Error ? error.name : typeof error
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError'
}

/**
 * Emit optional diagnostic telemetry through Cordis `ctx.logger.debug` when available,
 * falling back to stderr `console.warn` only when no logger is attached.
 */
export function debugKnowledgeOptionalError(
  ctx: Context | undefined,
  scope: string,
  error: unknown,
  nameOnly = false,
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  if (ctx !== undefined) {
    const logger = Reflect.get(ctx, 'logger') as { debug?: (msg: string, ...args: unknown[]) => void } | undefined
    if (typeof logger?.debug === 'function') {
      logger.debug('knowledge: optional %s fallback (%s)', scope, formatKnowledgeError(error, nameOnly))
      return
    }
  }
  console.warn(`knowledge: optional ${scope} fallback (${formatKnowledgeError(error, nameOnly)})`)
}

/**
 * Report truly unexpected fallback errors in `ctx`-less knowledge storage/parser helpers
 * while keeping benign abort and allowed errno teardown paths quiet.
 */
export function reportKnowledgeUnexpectedFallback(
  scope: string,
  error: unknown,
  allowedCodes?: ReadonlySet<string>,
  nameOnly = false,
): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  if (code !== undefined && allowedCodes?.has(code) === true) return
  console.warn(`knowledge: unexpected ${scope} fallback (${formatKnowledgeError(error, nameOnly)})`)
}

/**
 * Report an unexpected promise rejection via `reportKnowledgeUnexpectedFallback` with `nameOnly = true`
 * while ignoring expected abort signals.
 * @param scope - Short diagnostic scope identifier.
 * @param error - Rejection reason caught from a promise chain.
 * @param signal - Optional abort signal whose active abort makes the rejection expected.
 */
export function ignoreKnowledgeFallbackError(
  scope: string,
  error: unknown,
  signal?: AbortSignal,
): void {
  if (isAbortLikeError(error, signal)) return
  reportKnowledgeUnexpectedFallback(scope, error, undefined, true)
}

/**
 * Cancel an optional `ReadableStream` or reader without propagating teardown failures,
 * reporting non-abort errors via `reportKnowledgeUnexpectedFallback` with `nameOnly = true`.
 * @param stream - Optional stream or stream reader to cancel.
 * @param scope - Short diagnostic scope identifier.
 * @param signal - Optional abort signal whose active abort suppresses teardown warnings.
 */
export function cancelKnowledgeStream(
  stream: { cancel(): Promise<unknown> } | null | undefined,
  scope: string,
  signal?: AbortSignal,
): void {
  if (stream === null || stream === undefined) return
  void stream.cancel().catch((error: unknown) => {
    if (isAbortLikeError(error, signal)) return
    reportKnowledgeUnexpectedFallback(scope, error, undefined, true)
  })
}
