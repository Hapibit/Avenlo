import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'

/** 单测只提供组装所需的身份；真实 Loop 请求在集成测试覆盖。 */
export function logicalContext(
  ctx: Context,
  id: SessionId,
  meta?: { readonly origin?: 'subagent'; readonly parentSession?: SessionId },
) {
  const base = Session.create(id)
  const session = meta === undefined
    ? base
    : Session.create(id, undefined, {
      ...base.header,
      ...(meta.origin === undefined ? {} : { origin: meta.origin }),
      ...(meta.parentSession === undefined ? {} : { parentSession: meta.parentSession }),
    })
  return assembleContextFor({ id, ctx, session } as Agent)
}
