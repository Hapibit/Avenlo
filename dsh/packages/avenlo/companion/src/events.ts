/** 搭子变更广播的安全派发辅助，确保外部监听异常不中断已提交主流程。 */
import type { Context } from '@deepseek-ai/cordis'
import type { AvenloCompanionUpdatedKind } from '@deepseek-ai/dsh-plugin-state'
import type { CompanionRelationshipChangedEvent } from './types.ts'

/**
 * 安全向 Cordis 事件总线广播 `avenlo/companion-updated`。
 * @param ctx - 当前插件或调用上下文。
 * @param kind - 变更类别（如 `persona`、`mood`、`growth`、`vibe`、`vitals`、`learning`）。
 */
export function emitCompanionUpdated(ctx: Context, kind: AvenloCompanionUpdatedKind): void {
  try {
    ctx.emit('avenlo/companion-updated', { kind })
  } catch (emitError: unknown) {
    ctx.logger.debug('companion: emit companion-updated skipped: %s', emitError)
  }
}

/**
 * 安全向 Cordis 事件总线广播 `avenlo/companion-relationship-changed`。
 * @param ctx - 当前插件或调用上下文。
 * @param event - 关系阶段或共同里程碑进阶后的只读快照载荷。
 */
export function emitRelationshipChanged(ctx: Context, event: CompanionRelationshipChangedEvent): void {
  try {
    ctx.emit('avenlo/companion-relationship-changed', event)
  } catch (emitError: unknown) {
    ctx.logger.debug('companion: emit companion-relationship-changed skipped: %s', emitError)
  }
}
