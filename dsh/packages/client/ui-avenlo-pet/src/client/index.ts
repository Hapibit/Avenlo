/** Generated Remote values enter only at the browser artifact boundary. */
import type { Context } from '@deepseek-ai/cordis'
import petRemote from '@deepseek-ai/dsh-avenlo-pet/remote'
import { desktopApi, mountPetUi } from './mount.ts'
import { createBrowserPetCarrier } from './web-pet-carrier.ts'
export { inject } from './mount.ts'

/** @param ctx Client context. Mount the owner namespace and release it with the plugin fiber. */
export function apply(ctx: Context): void {
  const native = desktopApi()
  const browserCarrier = native === undefined ? createBrowserPetCarrier() : undefined
  const carrier = native ?? browserCarrier
  ctx.effect(async () => {
    const contributions = ctx.get('remote.avenloPet') !== undefined ? [] : [petRemote]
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
