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

/** 暴露可选 `recentUserText` 或 0.4 `deriveMessages` 方法的会话只读表面接口。 */
interface DerivedSurfaceMessage {
  readonly role?: string
  readonly source?: { readonly kind?: string }
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
}

export interface RecentUserTextSession {
  readonly id: Session['id']
  readonly seq: Session['seq']
  readonly surface: Pick<Session['surface'], 'contentGeneration'>
  recentUserText?(this: RecentUserTextSession): Partial<SessionRecentUserTextResult> | null
  deriveMessages?(this: RecentUserTextSession): readonly DerivedSurfaceMessage[]
}

function projectRecentUserTextsFromSurface(session: RecentUserTextSession): string[] | null {
  if (typeof session.deriveMessages !== 'function') return null
  const messages: readonly DerivedSurfaceMessage[] = session.deriveMessages()
  const texts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    if (message.source?.kind === 'avenlo-pet-whisper') continue
    const parts: string[] = []
    for (const block of message.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
        parts.push(block.text.trim())
      }
    }
    const joined = parts.join('\n').trim()
    if (joined.length === 0) continue
    const chars = Array.from(joined)
    texts.push(chars.length > 400 ? chars.slice(0, 400).join('') : joined)
  }
  return texts.slice(-4)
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
    const origin = (agent.session as { header?: { origin?: string } } | undefined)?.header?.origin
    return !signal.aborted && agents?.get(agent.id) === agent && origin !== 'subagent'
      && agent.session === session && session.id === sessionId && session.seq === sequence
      && session.surface.contentGeneration === generation
  }
  if (!isCurrent()) return Promise.resolve(null)
  try {
    if (typeof session.recentUserText === 'function') {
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
    }
    const derived = projectRecentUserTextsFromSurface(session)
    if (derived === null || !isCurrent()) return Promise.resolve(null)
    return Promise.resolve({ recent: derived.map(text => ({ role: 'user', text })), mode: 'user-only', isCurrent })
  } catch {
    return Promise.resolve(null)
  }
}
