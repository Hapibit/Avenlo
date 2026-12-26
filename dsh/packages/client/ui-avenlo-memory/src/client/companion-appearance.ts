import type { CompanionClip } from './types.ts'
import { callOptionalMethod, getOptionalMethod, isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** Read one owner frame and release the stream before fetching any media. */
export async function firstPetFrame(pet: unknown, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  const watch = getOptionalMethod(pet, 'watch')
  if (!watch || signal.aborted) return undefined
  const scope = new AbortController()
  const combined = AbortSignal.any([signal, scope.signal])
  let iterator: AsyncIterator<unknown> | undefined
  try {
    const stream: unknown = watch.call(pet, combined)
    if (!stream || typeof stream !== 'object' || typeof Reflect.get(stream, Symbol.asyncIterator) !== 'function') return undefined
    iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    const frame = await iterator.next()
    return !frame.done && isPlainRecord(frame.value) ? frame.value : undefined
  } finally {
    scope.abort()
    // A cancelled stream may reject its return acknowledgement.
    void iterator?.return?.().catch((error: unknown) => {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return
      console.warn('[avenlo-memory] Could not close the pet appearance stream')
    })
  }
}

/** Never switch appearances, request a pending pack, or start a desktop renderer. */
export async function readCompanionClip(pet: unknown, signal: AbortSignal): Promise<CompanionClip | undefined> {
  if (!getOptionalMethod(pet, 'asset')) return undefined
  const state = await firstPetFrame(pet, signal)
  if (signal.aborted || state?.enabled !== true || !isPlainRecord(state.appearance)) return undefined
  const { id, version, actions } = state.appearance
  if (typeof id !== 'string' || typeof version !== 'string' || !Array.isArray(actions)) return undefined
  const idle: unknown = actions.find((item: unknown) => isPlainRecord(item) && item.role === 'idle')
  if (!isPlainRecord(idle) || typeof idle.name !== 'string' || !idle.name) return undefined
  const asset = await callOptionalMethod(pet, 'asset', id, version, idle.name, signal)
  signal.throwIfAborted()
  if (!isPlainRecord(asset) || asset.mime !== 'video/webm') return undefined
  const encoded = asset.dataBase64
  if (typeof encoded !== 'string' || !encoded || encoded.length > 4 * 1024 * 1024) return undefined
  // Only the bundled pack has a known transparent safety margin around the character.
  return { dataBase64: encoded, padded: id === 'dsh-pet-original' && version === 'c253868-1' }
}
