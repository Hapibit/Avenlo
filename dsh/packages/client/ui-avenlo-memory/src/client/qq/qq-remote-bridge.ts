import {
  callOptionalMethod,
  getOptionalMethod,
  isPlainRecord,
  unwrapDynamicReply,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { QqCompanionUiRemote, RpcResult } from './qq-contract.ts'

const NAMESPACE = 'avenloQq'

function resolveTarget(remoteOrCtx: unknown): { target: Record<string, unknown>; prefix: string } | null {
  if (!isPlainRecord(remoteOrCtx)) return null
  const hostRemote = isPlainRecord(remoteOrCtx.remote) ? remoteOrCtx.remote : remoteOrCtx
  const nested = hostRemote[NAMESPACE]
  if (isPlainRecord(nested) && getOptionalMethod(nested, 'getOverview')) {
    return { target: nested, prefix: '' }
  }
  if (getOptionalMethod(hostRemote, `${NAMESPACE}.getOverview`)) {
    return { target: hostRemote, prefix: `${NAMESPACE}.` }
  }
  return null
}

function normalizeRpcResult<T, C extends string>(raw: unknown, fallbackCode: C): RpcResult<T, C> {
  const unwrapped = unwrapDynamicReply(raw)
  if (isPlainRecord(unwrapped) && typeof unwrapped.ok === 'boolean') {
    if (unwrapped.ok) return { ok: true, value: unwrapped.value as T }
    return {
      ok: false,
      code: (typeof unwrapped.code === 'string' ? unwrapped.code : fallbackCode) as C,
      message: typeof unwrapped.message === 'string' ? unwrapped.message : 'qq.err.host_rpc',
      ...(typeof unwrapped.currentRevision === 'number' ? { currentRevision: unwrapped.currentRevision } : {}),
      ...(isPlainRecord(unwrapped.fieldErrors) ? { fieldErrors: unwrapped.fieldErrors as Record<string, string> } : {}),
    }
  }
  return { ok: false, code: fallbackCode, message: 'qq.err.invalid_reply' }
}

/**
 * Bind an optional dynamic bridge to `ctx.remote.avenloQq` without hard compile-time coupling when disabled.
 * @param remoteOrCtx - Client Cordis context or `ctx.remote` record.
 * @param onPanicSynced - Optional callback invoked when `triggerPanicSilent` succeeds so `avenloCompanion` also mutes.
 * @returns Typed `QqCompanionUiRemote` adapter, or `undefined` when `avenloQq` is not mounted.
 */
export function createQqRemoteBridge(
  remoteOrCtx: unknown,
  onPanicSynced?: () => void,
): QqCompanionUiRemote | undefined {
  const bound = resolveTarget(remoteOrCtx)
  if (!bound) return undefined

  const invoke = async <T, C extends string>(
    method: string,
    args: unknown[],
    fallbackCode: C,
  ): Promise<RpcResult<T, C>> => {
    try {
      const reply = await callOptionalMethod(bound.target, `${bound.prefix}${method}`, ...args)
      return normalizeRpcResult<T, C>(reply, fallbackCode)
    } catch (err) {
      return {
        ok: false,
        code: fallbackCode,
        message: err instanceof Error ? err.message : 'qq.err.transport',
      }
    }
  }

  return {
    getOverview: () => invoke('getOverview', [], 'UNAVAILABLE'),
    saveSettings: input => invoke('saveSettings', [input], 'UNAVAILABLE'),
    auditionVoice: input => invoke('auditionVoice', [input], 'UNAVAILABLE'),
    listStickers: filter => invoke('listStickers', filter ? [filter] : [], 'UNAVAILABLE'),
    updateSticker: (id, patch) => invoke('updateSticker', [id, patch], 'NOT_FOUND'),
    deleteSticker: id => invoke('deleteSticker', [id], 'NOT_FOUND'),
    listSurfAndSocialLedger: () => invoke('listSurfAndSocialLedger', [], 'UNAVAILABLE'),
    clearSocialScope: scopeKey => invoke('clearSocialScope', [scopeKey], 'FORBIDDEN_SCOPE'),
    async triggerPanicSilent() {
      const res = await invoke<{
        silent: true
        activeDeliveryTarget: 'silent'
        triggeredAtMs: number
        elapsedMs: number
        eventName: 'avenlo/silent-changed'
      }, 'UNAUTHORIZED'>('triggerPanicSilent', [], 'UNAUTHORIZED')
      if (res.ok) onPanicSynced?.()
      return res
    },
  }
}
