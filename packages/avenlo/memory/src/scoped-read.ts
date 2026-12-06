/** 受信 Host 的记忆读取暂不提供内容：跨 Host 撤权可能与模型发送并发。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MemoryCategory, MemoryId } from './types.ts'
import type { MemoryStore } from './store.ts'
import { isLiveNonSubagentRoot } from './subagent-bridge.ts'
import { memoryView } from './workspace.ts'

/** 临时生成可使用的最小事实。 */
export interface ScopedMemoryItem { id: MemoryId; category: MemoryCategory; text: string }
/** 受信 Host 的读取能力；无法保证新鲜度时拒绝提供记忆。 */
export interface ScopedMemoryRead {
  search(agent: Agent, query: string, signal: AbortSignal): ScopedMemoryItem[]
  validate(agent: Agent, items: readonly ScopedMemoryItem[], signal: AbortSignal): boolean
}

/** 创建失败关闭的记忆读取入口。
 * 当前 Host 的内存快照无法证明跨 Host 撤权与模型发送的顺序；不得返回记忆内容。
 * @param ctx 原 Host 上下文。
 * @param _store 已打开的唯一记忆存储。
 * @param lifetime 记忆拥有者生命周期。
 * @returns 在授权顺序无法证明时拒绝读取的接口。
 */
export function createScopedMemoryRead(ctx: Context, _store: MemoryStore, lifetime: AbortSignal): ScopedMemoryRead {
  function check(agent: Agent, signal: AbortSignal): void {
    lifetime.throwIfAborted(); signal.throwIfAborted()
    const agents = ctx.get('agents')
    if (!isLiveNonSubagentRoot(agents, agent)) throw new Error('memory: live root session required')
    memoryView(ctx, agent.session.id)
  }
  return {
    search(agent, query, signal) {
      check(agent, signal)
      if (typeof query !== 'string' || query.length > 1000) throw new TypeError('memory: invalid scoped query')
      if (!query.trim()) return []
      throw new Error('memory: scoped read unavailable; cross-host freshness cannot be guaranteed')
    },
    validate(agent, items, signal) {
      check(agent, signal)
      if (!Array.isArray(items) || items.length !== 0) throw new Error('memory: scoped read unavailable; cross-host freshness cannot be guaranteed')
      return true
    },
  }
}
