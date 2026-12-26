/** Generated Remote values enter only at the browser artifact boundary. */
import type { Context } from '@deepseek-ai/cordis'
import petRemote from '@deepseek-ai/dsh-avenlo-pet/remote'
import { desktopApi, mountPetUi } from './mount.ts'
import { createBrowserPetCarrier } from './web-pet-carrier.ts'
export { inject } from './mount.ts'

interface OptionalThemeSnapshot {
  readonly active?: { readonly colorScheme?: 'light' | 'dark' } | undefined
}

interface OptionalThemeHost {
  get(name: 'theme'): { getTheme?: () => OptionalThemeSnapshot | undefined } | undefined
  on(event: 'theme/changed', fn: (snapshot: OptionalThemeSnapshot | undefined) => void): () => void
}

function isOptionalThemeHost(value: unknown): value is OptionalThemeHost {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, 'get') === 'function' && typeof Reflect.get(value, 'on') === 'function'
}

function readCtxColorScheme(ctx: Context): 'light' | 'dark' | undefined {
  if (!isOptionalThemeHost(ctx)) return undefined
  const scheme = ctx.get('theme')?.getTheme?.()?.active?.colorScheme
  return scheme === 'dark' || scheme === 'light' ? scheme : undefined
}

/** @param ctx Client context. Mount the owner namespace and release it with the plugin fiber. */
export function apply(ctx: Context): void {
  const native = desktopApi()
  const browserCarrier = native === undefined
    ? createBrowserPetCarrier({
      getColorScheme: () => readCtxColorScheme(ctx),
      subscribeTheme: (listener) => {
        if (!isOptionalThemeHost(ctx)) return () => {}
        const off = ctx.on('theme/changed', (snapshot) => {
          const scheme = snapshot?.active?.colorScheme
          if (scheme === 'dark' || scheme === 'light') listener(scheme)
        })
        return () => { off() }
      },
    })
    : undefined
  const carrier = native ?? browserCarrier
  ctx.effect(async () => {
    const contributions = ctx.get('remote:avenloPet') !== undefined ? [] : [petRemote]
    const disposeUi = await mountPetUi(ctx, contributions, carrier)
    return async () => {
      try {
        await disposeUi()
      } finally {
        browserCarrier?.dispose()
      }
    }
  })
}
