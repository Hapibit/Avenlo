/** Browser entry registering the local Avenlo support launcher onto `settings.launcher`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import { en, zh, type SupportKey } from './locales.ts'
import { SupportMenu, type SupportMenuInjected } from './SupportMenu.tsx'

export type { SupportKey } from './locales.ts'
export type { SupportMenuInjected, SupportMenuProps } from './SupportMenu.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'avenlo.support': SupportKey }
}

/** Services required by the local Avenlo support launcher. */
export const inject = ['slots', 'locale'] as const

/**
 * Register the `'avenlo.support'` dictionaries and contribute `SupportMenu` to `'settings.launcher'`.
 * @param ctx - Client plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('avenlo.support', { en, zh }), 'avenlo-support: dictionaries')
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher',
    locale: 'avenlo.support',
    inject: (): SupportMenuInjected => ({
      hooks: {
        activeLocale: {
          getSnapshot: () => ctx.locale.getSnapshot().active,
          subscribe: listener => ctx.locale.subscribe(listener),
        } satisfies HostObservable<string | undefined>,
      },
    }),
  }, SupportMenu))
}
