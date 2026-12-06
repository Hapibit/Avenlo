/** 只使用原 Session 当前表面的有界用户文字生成临时碎碎念。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'

/** 原会话的一条用户来源文字。 */
export interface WhisperRecentText { role: 'user'; text: string }
/** 捕获的文字及其仍属于同一原会话的校验。 */
export interface WhisperRecentSnapshot { recent: WhisperRecentText[]; mode: 'user-only'; isCurrent(): boolean }

/** `Session.recentUserText()` 返回的有界用户文字投影结构。 */
export interface SessionRecentUserTextResult {
  readonly seq: number
  readonly contentGeneration: number
  readonly texts: readonly string[]
}

/** 暴露可选 `recentUserText` 方法的会话只读表面接口。 */
export interface RecentUserTextSession {
  readonly id: Session['id']
  readonly seq: Session['seq']
  readonly surface: Pick<Session['surface'], 'contentGeneration'>
  recentUserText?(this: RecentUserTextSession): Partial<SessionRecentUserTextResult> | null
}

/**
 * 读取原 Session 的有界用户文字，不读取原始日志或助手/工具正文。
 * @param ctx 原 Host 上下文。
 * @param agent 原 Session 的精确 live root。
 * @param signal 调用方生命周期取消信号。
 * @returns 可校验快照；能力缺失、取消或身份变化时返回 null。
 */
export function readWhisperRecent(ctx: Context, agent: Agent, signal: AbortSignal): Promise<WhisperRecentSnapshot | null> {
  const session: RecentUserTextSession = agent.session
  const sessionId = session.id
  const sequence = session.seq
  const generation = session.surface.contentGeneration
  const isCurrent = (): boolean => {
    const agents = ctx.get('agents')
    return !signal.aborted && agents?.get(agent.id) === agent && agents.roots().includes(agent)
      && agent.session === session && session.id === sessionId && session.seq === sequence
      && session.surface.contentGeneration === generation
  }
  if (!isCurrent()) return Promise.resolve(null)
  try {
    if (typeof session.recentUserText !== 'function') return Promise.resolve(null)
    const result = session.recentUserText()
    if (result === null || typeof result !== 'object') return Promise.resolve(null)
    const { seq, contentGeneration: revision, texts } = result
    if (seq !== sequence || revision !== generation || !Array.isArray(texts) || texts.length > 4) {
      return Promise.resolve(null)
    }
    const rows: readonly unknown[] = texts
    if (!rows.every((value): value is string => typeof value === 'string' && value.length <= 400) || !isCurrent()) {
      return Promise.resolve(null)
    }
    return Promise.resolve({ recent: rows.map(text => ({ role: 'user', text })), mode: 'user-only', isCurrent })
  } catch {
    return Promise.resolve(null)
  }
}
