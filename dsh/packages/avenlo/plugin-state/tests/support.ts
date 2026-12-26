import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { buildSessionHeader } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'

/** 单测只提供组装所需的身份与会话头；真实 Loop 请求在集成测试覆盖。 */
export function logicalContext(
  ctx: Context,
  id: SessionId,
  meta?: Pick<SessionHeaderMeta, 'origin' | 'parentSession' | 'agentPreset'>,
) {
  const header = buildSessionHeader(id, meta)
  const sessionPartial: Pick<Session, 'id' | 'header' | 'snapshotEvents'> = {
    id,
    header,
    snapshotEvents: () => [],
  }
  const session = sessionPartial as Session
  const agent: Pick<Agent, 'id' | 'ctx' | 'session'> = { id, ctx, session }
  return assembleContextFor(agent as Agent)
}
