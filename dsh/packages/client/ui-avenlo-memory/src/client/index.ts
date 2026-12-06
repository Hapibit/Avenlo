/** Generated Remote imports remain at the browser artifact boundary. */
import type { Context } from '@deepseek-ai/cordis'
import memoryRemote from '@deepseek-ai/dsh-avenlo-memory/remote'
import companionRemote from '@deepseek-ai/dsh-avenlo-companion/remote'
import { mountMemoryUi } from './mount.ts'

export { inject } from './mount.ts'

/**
 * Contribute the user entry and release both namespaces with its fiber.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => mountMemoryUi(ctx, [memoryRemote, companionRemote]))
}
