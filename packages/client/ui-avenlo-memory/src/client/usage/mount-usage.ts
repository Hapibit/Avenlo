/**
 * Register the independent Token Statistics & Heatmap sidebar launcher (`sidebar.panellist`)
 * and full-screen main workspace (`main`) using the optional `remote.avenloTokenUsage` namespace.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  TokenUsageDayDetail,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
  TokenUsageSourceFilter,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { LazyTokenUsagePage } from '../memory-lazy-panels.tsx'
import { TOKEN_USAGE_NS, TOKEN_USAGE_PANEL_ID, en, zh } from './token-usage-locales.ts'
import { TokenUsageIcon } from './TokenUsageIcon.tsx'
import type { TokenUsagePageInjected } from './TokenUsagePage.tsx'

interface TokenUsageRemoteClient {
  getOverview(
    input?: TokenUsageOverviewQuery,
    signal?: AbortSignal,
  ): Promise<RemoteResult<TokenUsageOverview>>
  getDayDetail?(
    day: string | { readonly day: string; readonly source?: TokenUsageSourceFilter | undefined },
    signal?: AbortSignal,
  ): Promise<RemoteResult<TokenUsageDayDetail>>
  watchChanges?(signal?: AbortSignal): AsyncIterable<number>
}

interface AvailabilityStore {
  readonly getAvailable: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

function isTokenUsageRemoteClient(value: unknown): value is TokenUsageRemoteClient {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, 'getOverview') === 'function'
}

function optionalTokenUsageRemote(ctx: Context): TokenUsageRemoteClient | undefined {
  const raw: unknown = (ctx as { get(key: string): unknown }).get('remote:avenloTokenUsage')
  return isTokenUsageRemoteClient(raw) ? raw : undefined
}

function unwrapRemoteResult<T>(reply: RemoteResult<T>): T {
  const raw: unknown = reply
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Token usage remote returned an invalid response')
  }
  const ok: unknown = Reflect.get(raw, 'ok')
  if (typeof ok !== 'boolean') {
    throw new Error('Token usage remote returned an invalid response')
  }
  if (!ok) {
    const errorObj: unknown = Reflect.get(raw, 'error')
    const message: unknown = typeof errorObj === 'object' && errorObj !== null ? Reflect.get(errorObj, 'message') : undefined
    throw new Error(typeof message === 'string' && message.length > 0 ? message : 'Token usage remote request failed')
  }
  const value: unknown = Reflect.get(raw, 'value')
  if (value === undefined || value === null) {
    throw new Error('Token usage remote returned an empty response')
  }
  return value as T
}

function createAvailabilityStore(ctx: Context): AvailabilityStore {
  const listeners = new Set<() => void>()
  let available = optionalTokenUsageRemote(ctx) !== undefined

  const setAvailable = (next: boolean): void => {
    if (next === available) return
    available = next
    for (const listener of listeners) listener()
  }

  const sync = (): void => {
    setAvailable(optionalTokenUsageRemote(ctx) !== undefined)
  }

  ctx.inject(['remote:avenloTokenUsage'], (scope) => {
    setAvailable(optionalTokenUsageRemote(scope) !== undefined || optionalTokenUsageRemote(ctx) !== undefined)
    scope.effect(() => () => {
      setAvailable(false)
    })
  })

  ctx.effect(() => {
    const offReset = ctx.on('connection/reset', sync)
    return () => {
      offReset()
      listeners.clear()
    }
  })

  return {
    getAvailable: () => {
      const current = optionalTokenUsageRemote(ctx) !== undefined
      if (current !== available) available = current
      return available
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function createTokenUsageInjected(ctx: Context, availability: AvailabilityStore): TokenUsagePageInjected {
  return {
    get available(): boolean {
      return availability.getAvailable()
    },
    getAvailable: availability.getAvailable,
    subscribeAvailable: availability.subscribe,
    loadOverview: async (query, signal) => {
      const remote = optionalTokenUsageRemote(ctx)
      if (remote === undefined) throw new Error('avenloTokenUsage remote unavailable')
      return unwrapRemoteResult(await remote.getOverview(query, signal))
    },
    loadDayDetail: async (day, signal, source) => {
      const remote = optionalTokenUsageRemote(ctx)
      if (remote === undefined || typeof remote.getDayDetail !== 'function') {
        throw new Error('avenloTokenUsage.getDayDetail remote unavailable')
      }
      const query = source !== undefined && source !== 'all' ? { day, source } : day
      return unwrapRemoteResult(await remote.getDayDetail(query, signal))
    },
    subscribeChanges: (onChanged, signal) => {
      let attempt: AbortController | undefined
      const connect = (): void => {
        attempt?.abort()
        if (signal.aborted) return
        const remote = optionalTokenUsageRemote(ctx)
        if (remote === undefined || typeof remote.watchChanges !== 'function') return
        const watchChanges = remote.watchChanges.bind(remote)
        attempt = new AbortController()
        const combined = AbortSignal.any([signal, attempt.signal])
        void (async () => {
          try {
            for await (const _rev of watchChanges(combined)) {
              if (combined.aborted) return
              onChanged()
            }
          } catch {
            if (!combined.aborted) {
              ctx.logger.debug('avenlo-token-usage: live update stream ended')
            }
          }
        })()
      }
      const unsubscribe = ctx.on('connection/reset', connect)
      if (signal.aborted) {
        unsubscribe()
        return
      }
      signal.addEventListener('abort', () => {
        unsubscribe()
        attempt?.abort()
      }, { once: true })
      connect()
    },
  }
}

/**
 * Register Token Statistics & Heatmap locale, sidebar icon, and full-screen main workspace.
 * @param ctx - Mounted client plugin context.
 */
export function registerTokenUsageUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(TOKEN_USAGE_NS, { zh, en }))
  const t = ctx.locale.bind(TOKEN_USAGE_NS)
  const availability = createAvailabilityStore(ctx)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: TOKEN_USAGE_PANEL_ID,
    locale: TOKEN_USAGE_NS,
    inject: (): TokenUsagePageInjected => createTokenUsageInjected(ctx, availability),
  }, LazyTokenUsagePage))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: TOKEN_USAGE_PANEL_ID,
    order: 24,
    locale: TOKEN_USAGE_NS,
    label: () => t('navigationLabel'),
  }, TokenUsageIcon))
}
