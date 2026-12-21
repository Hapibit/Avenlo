/** 桌面观察与控制授权变更广播的安全派发辅助，确保外部监听异常不中断已提交主流程。 */
import type { Context } from '@deepseek-ai/cordis'

/** 桌面观察/控制授权变更的只读脱敏事件载荷（绝不包含截图、窗口标题或凭据等敏感内容）。 */
export interface ObservationConsentChangedPayload {
  /** 根会话标识。 */
  readonly sessionId: string
  /** 当前单调递增的控制代次。 */
  readonly controlGeneration: number
  /** 变更原因标记（如 `observe-granted`、`control-revoked`、`session-revoked`）。 */
  readonly reason: string
}

/**
 * 安全向 Cordis 事件总线广播 `avenlo/observation-consent-changed`。
 * @param ctx - 当前插件或调用上下文。
 * @param payload - 仅含脱敏 `sessionId`、`controlGeneration` 与 `reason` 的只读载荷。
 */
interface OptionalDebugLoggerHost {
  readonly logger?: { readonly debug?: (format: string, detail: string) => void }
}

function logObservationDebug(ctx: Context, format: string, detail: string): void {
  const raw: unknown = ctx
  if (typeof raw !== 'object' || raw === null) return
  const host = raw as OptionalDebugLoggerHost
  host.logger?.debug?.(format, detail)
}

export function emitObservationConsentChanged(
  ctx: Context,
  payload: ObservationConsentChangedPayload,
): void {
  try {
    if (typeof ctx.emit === 'function') {
      ctx.emit('avenlo/observation-consent-changed', {
        sessionId: payload.sessionId,
        controlGeneration: payload.controlGeneration,
        reason: payload.reason,
      })
    }
  } catch (emitError: unknown) {
    logObservationDebug(
      ctx,
      '[avenlo-observation] consent-changed emit skipped: %s',
      emitError instanceof Error ? emitError.message : String(emitError),
    )
  }
}
