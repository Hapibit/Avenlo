/**
 * Avenlo browser brand occupants: sidebar mark/name. The pre-0.4 hero keeps its
 * own fish mark and `ui-conversation` tagline, so this package registers no
 * hero headline or brand dictionaries.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { LegacySidebarBrandMark, LegacySidebarBrandName } from './Brand.tsx'

/** Required services: the UI slot registry. */
export const inject = ['slots'] as const

/**
 * Fill the sidebar brand slots with Avenlo branding; the conversation hero keeps its fish fallback mark and tagline.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, LegacySidebarBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, LegacySidebarBrandName)
    }))
}
