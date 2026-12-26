/** Avenlo browser brand occupants: sidebar mark/name and conversation hero mark. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AvenloBrandMark, AvenloBrandName } from './Brand.tsx'

/** Required services: the UI slot registry. */
export const inject = ['slots'] as const

/**
 * Fill the sidebar brand slots and conversation hero brand mark with Avenlo artwork.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, AvenloBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, AvenloBrandName)
    }))
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, AvenloBrandMark))
}
