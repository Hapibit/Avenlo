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
  getDayDetail(
    day: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<TokenUsageDayDetail>>
  watchChanges(signal?: AbortSignal): AsyncIterable<number>
}

function isTokenUsageRemoteClient(value: unknown): value is TokenUsageRemoteClient {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, 'getOverview') === 'function'
    && typeof Reflect.get(value, 'getDayDetail') === 'function'
    && typeof Reflect.get(value, 'watchChanges') === 'function'
}

function optionalTokenUsageRemote(ctx: Context): TokenUsageRemoteClient | undefined {
  const raw: unknown = (ctx as { get(key: string): unknown }).get('remote:avenloTokenUsage')
  return isTokenUsageRemoteClient(raw) ? raw : undefined
}

function unwrapRemoteResult<T>(reply: RemoteResult<T>): T {
  if (!reply.ok) {
    throw new Error(reply.error.message || 'Token usage remote request failed')
  }
  return reply.value
}

function createTokenUsageInjected(ctx: Context): TokenUsagePageInjected {
  return {
    get available(): boolean {
      return optionalTokenUsageRemote(ctx) !== undefined
    },
    loadOverview: async (query, signal) => {
      const remote = optionalTokenUsageRemote(ctx)
      if (remote === undefined) throw new Error('avenloTokenUsage remote unavailable')
      return unwrapRemoteResult(await remote.getOverview(query, signal))
    },
    loadDayDetail: async (day, signal) => {
      const remote = optionalTokenUsageRemote(ctx)
      if (remote === undefined) throw new Error('avenloTokenUsage remote unavailable')
      return unwrapRemoteResult(await remote.getDayDetail(day, signal))
    },
    subscribeChanges: (onChanged, signal) => {
      let attempt: AbortController | undefined
      const connect = (): void => {
        attempt?.abort()
        if (signal.aborted) return
        const remote = optionalTokenUsageRemote(ctx)
        if (remote === undefined) return
        attempt = new AbortController()
        const combined = AbortSignal.any([signal, attempt.signal])
        void (async () => {
          try {
            for await (const _rev of remote.watchChanges(combined)) {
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

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: TOKEN_USAGE_PANEL_ID,
    locale: TOKEN_USAGE_NS,
    inject: (): TokenUsagePageInjected => createTokenUsageInjected(ctx),
  }, LazyTokenUsagePage))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: TOKEN_USAGE_PANEL_ID,
    order: 24,
    locale: TOKEN_USAGE_NS,
    label: () => t('navigationLabel'),
  }, TokenUsageIcon))
}
