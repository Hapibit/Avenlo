/** Avenlo browser brand occupants: sidebar mark/name, conversation hero mark, and hero headline. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { AvenloBrandMark, AvenloBrandName, AvenloHeroHeadline } from './Brand.tsx'
import { en, zh, type BrandKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'avenlo.brand': BrandKey
  }
}

/** Narrow structural slice of the locale registry so this package avoids a new lockfile edge. */
interface BrandLocaleService {
  register(namespace: string, dictionaries: { zh: Record<BrandKey, string>; en: Record<BrandKey, string> }): () => void
}

/** Required services: the UI slot registry and locale registry. */
export const inject = ['slots', 'locale'] as const

/**
 * Fill the sidebar brand slots, conversation hero brand mark, and hero headline with Avenlo branding.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  const locale = ctx.get('locale') as BrandLocaleService
  ctx.effect(() => locale.register('avenlo.brand', { zh, en }), 'avenlo-brand: dictionaries')
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, AvenloBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, AvenloBrandName)
    }))
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, AvenloBrandMark))
  ctx.slots.inject('conversation.hero.headline', () =>
    ctx.slots.register({
      name: 'conversation.hero.headline',
      id: 'avenlo-headline',
      locale: 'avenlo.brand',
    }, AvenloHeroHeadline))
}
