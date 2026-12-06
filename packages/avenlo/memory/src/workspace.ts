/** 复用官方工作区成员关系，缺失身份不制造替代 id。 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-workspace'
import type { MemoryView } from './types.ts'

/**
 * 取得当前会话已登记的工作区；未就绪或 Ungrouped 只保留 session/global 能力。
 * @param ctx - Host 所属上下文。
 * @param sessionId - 官方 Agent 的真实 Session 身份。
 * @returns 唯一成员身份；workspace 写入在缺失时显式拒绝。
 */
export function memoryView(ctx: Context, sessionId: SessionId): MemoryView {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return { sessionId }
  const matches = registry.list().filter(workspace => workspace.sessionIds.includes(sessionId))
  if (matches.length > 1) throw new Error('memory: 当前会话具有多个官方工作区成员关系。')
  return { sessionId, ...(matches[0] === undefined ? {} : { workspaceId: matches[0].id }) }
}
