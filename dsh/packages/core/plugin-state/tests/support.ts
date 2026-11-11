import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'

/** 单测只提供组装所需的身份；真实 Loop 请求在集成测试覆盖。 */
export function logicalContext(ctx: Context, id: SessionId) {
  return assembleContextFor({ id, ctx, session: Session.create(id) } as Agent)
}
