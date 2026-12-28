import { getOptionalMethod, isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { QqCompanionUiRemote, RpcResult } from './qq-contract.ts'

const NAMESPACE = 'avenloQq'

function isObjectLike(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasGetFunction(value: unknown): value is { get(name: string): unknown } {
  return isObjectLike(value) && typeof Reflect.get(value, 'get') === 'function'
}

function bindFromNamespace(hostRemote: unknown): { target: object; prefix: string } | null {
  if (!isObjectLike(hostRemote)) return null
  const nested: unknown = Reflect.get(hostRemote, NAMESPACE)
  if (isObjectLike(nested) && getOptionalMethod(nested, 'getOverview')) {
    return { target: nested, prefix: '' }
  }
  if (getOptionalMethod(hostRemote, `${NAMESPACE}.getOverview`)) {
    return { target: hostRemote, prefix: `${NAMESPACE}.` }
  }
  return null
}

function resolveTarget(remoteOrCtx: unknown): { target: object; prefix: string } | null {
  if (!isObjectLike(remoteOrCtx)) return null
  if (hasGetFunction(remoteOrCtx)) {
    const direct: unknown = remoteOrCtx.get(`remote:${NAMESPACE}`)
    if (isObjectLike(direct) && getOptionalMethod(direct, 'getOverview')) {
      return { target: direct, prefix: '' }
    }
    return bindFromNamespace(remoteOrCtx.get('remote'))
  }
  const remoteProp: unknown = Reflect.get(remoteOrCtx, 'remote')
  if (isObjectLike(remoteProp)) {
    const bound = bindFromNamespace(remoteProp)
    if (bound) return bound
  }
  return bindFromNamespace(remoteOrCtx)
}

function formatTransportError(rawError: unknown): string {
  if (rawError instanceof Error && rawError.message.length > 0) return rawError.message
  if (typeof rawError === 'string' && rawError.length > 0) return rawError
  if (isPlainRecord(rawError) && typeof rawError.message === 'string' && rawError.message.length > 0) {
    return rawError.message
  }
  return 'qq.err.transport'
}

function normalizeRpcResult<T, C extends string>(raw: unknown, fallbackCode: C): RpcResult<T, C> {
  let inner: unknown = raw
  if (isObjectLike(raw) && Object.hasOwn(raw, 'ok')) {
    const outerOk: unknown = Reflect.get(raw, 'ok')
    if (outerOk === false && Object.hasOwn(raw, 'error') && !Object.hasOwn(raw, 'code')) {
      return {
        ok: false,
        code: fallbackCode,
        message: formatTransportError(Reflect.get(raw, 'error')),
      }
    }
    if (outerOk === true && Object.hasOwn(raw, 'value')) {
      const outerValue: unknown = Reflect.get(raw, 'value')
      if (isObjectLike(outerValue) && Object.hasOwn(outerValue, 'ok') && typeof Reflect.get(outerValue, 'ok') === 'boolean') {
        inner = outerValue
      }
    }
  }
  if (isObjectLike(inner) && typeof Reflect.get(inner, 'ok') === 'boolean') {
    const ok = Reflect.get(inner, 'ok') as boolean
    if (ok) {
      if (Object.hasOwn(inner, 'value')) {
        return { ok: true, value: Reflect.get(inner, 'value') as T }
      }
      return { ok: false, code: fallbackCode, message: 'qq.err.invalid_reply' }
    }
    const rawCode: unknown = Reflect.get(inner, 'code')
    const rawMessage: unknown = Reflect.get(inner, 'message')
    const rawCurrentRevision: unknown = Reflect.get(inner, 'currentRevision')
    const rawFieldErrors: unknown = Reflect.get(inner, 'fieldErrors')
    return {
      ok: false,
      code: (typeof rawCode === 'string' ? rawCode : fallbackCode) as C,
      message: typeof rawMessage === 'string' ? rawMessage : 'qq.err.host_rpc',
      ...(typeof rawCurrentRevision === 'number' ? { currentRevision: rawCurrentRevision } : {}),
      ...(isPlainRecord(rawFieldErrors) ? { fieldErrors: rawFieldErrors as Record<string, string> } : {}),
    }
  }
  return { ok: false, code: fallbackCode, message: 'qq.err.invalid_reply' }
}

/**
 * Bind an optional dynamic bridge to `ctx.remote.avenloQq` without hard compile-time coupling when disabled.
 * @param remoteOrCtx - Client Cordis context, class-instance `ctx.remote`, or plain test record.
 * @param onPanicSynced - Optional callback invoked when `triggerPanicSilent` succeeds so `avenloCompanion` also mutes.
 * @returns Typed `QqCompanionUiRemote` adapter (lazy for Cordis `Context`), or `undefined` when unbound plain object.
 */
export function createQqRemoteBridge(
  remoteOrCtx: unknown,
  onPanicSynced?: () => void,
): QqCompanionUiRemote | undefined {
  const isContext = hasGetFunction(remoteOrCtx)
  if (!isContext && !resolveTarget(remoteOrCtx)) return undefined

  const invoke = async <T, C extends string>(
    method: string,
    args: unknown[],
    fallbackCode: C,
  ): Promise<RpcResult<T, C>> => {
    const bound = resolveTarget(remoteOrCtx)
    if (!bound) {
      return { ok: false, code: fallbackCode, message: 'qq.err.plugin_disabled' }
    }
    const fn = getOptionalMethod(bound.target, `${bound.prefix}${method}`)
    if (!fn) {
      return { ok: false, code: fallbackCode, message: 'qq.err.plugin_disabled' }
    }
    try {
      const reply: unknown = await Promise.resolve(Reflect.apply(fn, bound.target, args))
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
    getLoginState: () => invoke('getLoginState', [], 'UNAVAILABLE'),
    performLoginAction: input => invoke('performLoginAction', [input], 'UNAVAILABLE'),
    importLocalNapCat: input => invoke('importLocalNapCat', [input], 'UNAVAILABLE'),
    triggerSurfNow: input => invoke('triggerSurfNow', [input], 'UNAVAILABLE'),
    saveSettings: input => invoke('saveSettings', [input], 'UNAVAILABLE'),
    auditionVoice: input => invoke('auditionVoice', [input], 'UNAVAILABLE'),
    listStickers: filter => invoke('listStickers', [filter], 'UNAVAILABLE'),
    uploadSticker: input => invoke('uploadSticker', [input], 'UNAVAILABLE'),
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
    listConversations: () => invoke('listConversations', [], 'UNAVAILABLE'),
    listMessages: input => invoke('listMessages', [input], 'UNAVAILABLE'),
    syncContacts: () => invoke('syncContacts', [], 'UNAVAILABLE'),
    sendManualMessage: input => invoke('sendManualMessage', [input], 'UNAVAILABLE'),
    setContactTrust: input => invoke('setContactTrust', [input], 'UNAVAILABLE'),
    pushTestNudge: input => invoke('pushTestNudge', [input], 'UNAVAILABLE'),
    triggerProactiveReachoutNow: () => invoke('triggerProactiveReachoutNow', [], 'UNAVAILABLE'),
    listQqMemories: input => invoke('listQqMemories', [input], 'UNAVAILABLE'),
    deleteQqMemory: input => invoke('deleteQqMemory', [input], 'UNAVAILABLE'),
    extractQqMemoriesNow: input => invoke('extractQqMemoriesNow', [input], 'UNAVAILABLE'),
    cancelOwnerAgentTask: () => invoke('cancelOwnerAgentTask', [], 'UNAVAILABLE'),
  }
}
