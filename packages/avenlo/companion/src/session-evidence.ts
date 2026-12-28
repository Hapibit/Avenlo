import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'

/**
 * Read the current committed events of the exact attached Agent Session.
 * @param agent - Agent whose active Session owns the tool call under review.
 * @param signal - Tool and plugin lifetime cancellation.
 * @param inspect - Synchronous check over the exact event cut.
 * @returns The check result. Historical writes fail when live evidence cannot be read.
 */
export async function inspectCompanionSession<T>(
  agent: Agent,
  signal: AbortSignal,
  inspect: (events: readonly SessionEvent[]) => T,
): Promise<T> {
  signal.throwIfAborted()
  const session = agent.session
  const sessions = agent.ctx.get('sessions')
  const query = agent.ctx.get('sessionQuery')
  if (query === undefined) throw new Error('companion: Session 查询服务不可用，无法核验写入所依据的本轮记录。')
  if (sessions?.get(session.id) !== session) throw new Error('companion: 本会话已失去活动身份，无法核验写入来源。')

  using observation = await query.observeSession(session.id, { signal, projectionMode: 'none' })
  signal.throwIfAborted()
  if (observation.source !== 'live' || sessions.get(session.id) !== session) {
    throw new Error('companion: 本会话已失去活动身份，无法核验写入来源。')
  }
  const snapshot = await query.readSession(session.id)
  signal.throwIfAborted()
  if (sessions.get(session.id) !== session) {
    throw new Error('companion: 本会话已失去活动身份，无法核验写入来源。')
  }
  return inspect(snapshot.events)
}
