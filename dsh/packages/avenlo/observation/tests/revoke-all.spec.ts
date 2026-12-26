import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { ObservationStateRegistry } from '../src/state.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'obs-revoke-guest': { readonly kind: 'obs-revoke-guest' } }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const signal = () => new AbortController().signal

function asPrincipal(ctx: Context, principal: Principal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'revokeAll', args: {} },
    service: 'avenloObservationUi',
    peer: { id: 'obs-revoke-peer' as PeerId, ctx, principal, interactions: 'none', signal: signal(), dispose: async () => {} },
    signal: signal(),
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation })
}

it('revokes observe and control grants across multiple sessions including background ones while rejecting non-owners', async () => {
  const ctx = new Context()
  const lifetime = new AbortController()
  cleanups.push(async () => {
    lifetime.abort()
    await ctx.fiber.dispose()
  })

  const consent = new ObservationConsentManager(ctx)
  const states = new ObservationStateRegistry(ctx)
  const s1 = SessionId('foreground-root')
  const s2 = SessionId('background-root')

  const obsSig1 = consent.getSessionSignal(s1)
  const ctrlSig2 = consent.getControlSignal(s2)
  new ObservationUiRemote(ctx, consent, states, lifetime.signal)
  const ownerRemote = asPrincipal(ctx, { kind: 'owner' }).avenloObservationUi
  const guestRemote = asPrincipal(ctx, { kind: 'obs-revoke-guest' }).avenloObservationUi

  await expect(guestRemote.revokeAll(signal())).rejects.toThrow(/拥有者/)
  expect(obsSig1.aborted).toBe(false)
  expect(ctrlSig2.aborted).toBe(false)

  await ownerRemote.revokeAll(signal())
  expect(obsSig1.aborted).toBe(true)
  expect(ctrlSig2.aborted).toBe(true)
  expect(ownerRemote.status(s1, signal()).active).toBe(false)
  expect(ownerRemote.status(s2, signal()).active).toBe(false)
})
