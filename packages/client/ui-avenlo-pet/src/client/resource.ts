/** Owner watch frames enter the standard Client resource carrier. */
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface ResourceProtocolMap { avenlopet: PetView }
}
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'avenlo-pet/invalid-resource': Record<string, never>
    'avenlo-pet/read-failed': Record<string, never>
  }
}

/** The raw owner watch transport, without a browser-side store. */
export interface PetWatchRemote { watch(this: void, signal: AbortSignal): AsyncIterable<PetView> }

/**
 * Resolve the supported pet address for the current renderer request.
 * @param revision Explicit retry generation.
 * @returns One global owner's resource address.
 */
export function petAddress(revision: number): string { return `dsh-resource://avenlopet/${revision}` }

/**
 * Adapt the mounted pet Remote to the renderer resource contract.
 * @param remote Owner watch transport.
 * @returns A resource provider that wraps each raw frame.
 */
export function petResourceProvider(remote: PetWatchRemote): ResourceProvider<'avenlopet'> {
  return { protocol: 'avenlopet', async *open(address, { signal }) {
    const cancelled = () => signal.aborted
    if (cancelled()) return
    if (!/^dsh-resource:\/\/avenlopet\/\d+$/u.test(address)) {
      yield { ok: false, error: new RemoteError('avenlo-pet/invalid-resource', 'Invalid pet resource address.', {}) }
      return
    }
    try {
      for await (const frame of remote.watch(signal)) {
        if (cancelled()) return
        yield { ok: true, value: frame }
      }
    } catch (error) {
      if (!cancelled()) {
        yield { ok: false, error: remoteErrorOf(error) ?? new RemoteError('avenlo-pet/read-failed', 'Pet state could not be read.', {}) }
      }
    }
  } }
}
