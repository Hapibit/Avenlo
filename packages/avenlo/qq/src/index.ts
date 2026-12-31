import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  PANIC_SILENT_EVENT,
  SILENT_CHANGED_EVENT,
  type DshHostContextLike,
} from './types.ts'
import { attachQqDesktopTools } from './qq-tools.ts'
import {
  isAttentionArbiterLike,
  isOptionalArbiterInjector,
  type OptionalArbiterInjector,
} from './proactive-delivery.ts'
import { DEFAULT_VOICE } from './voice-queue.ts'
import { QqCompanionUiService } from './remote.ts'
import {
  parseSilentEventPayload,
  readHostServiceProp,
  subscribeGlobalEvent,
} from './remote-helpers.ts'
import {
  createAvenloQqRuntime,
  type AvenloQqPluginConfig,
  type AvenloQqRuntime,
  type AvenloQqRuntimeOptions,
} from './runtime.ts'

export type * from './types.ts'
export type { AvenloQqPluginConfig, AvenloQqRuntime, AvenloQqRuntimeOptions }
export { QqCompanionUiService } from './remote.ts'
export { NapCatInstallError } from './napcat-provisioner-helpers.ts'
export { NapCatWebUIError } from './napcat-webui.ts'
export {
  deliverQqStudyMicroNudge,
  expandAuthenticatedOwnerStudyBatch,
  formatQqStudyMicroPrompt,
  parseQqStudyCommand,
  type QqStudyCommandParseResult,
  type QqStudyMicroNudgeCandidate,
} from './study-micro-review.ts'

export const name = 'avenlo-qq'
export const inject = ['avenloCoreDb']

/** Schema validating `@deepseek-ai/dsh-avenlo-qq` plugin configuration. */
export const Config: Schema<AvenloQqPluginConfig> = Schema.object({
  onebotWsUrl: Schema.string().default('ws://127.0.0.1:3001'),
  onebotToken: Schema.string(),
  botQqId: Schema.string(),
  ownerQqId: Schema.string().default(''),
  ttsBackend: Schema.union(['edge-whale', 'breeze', 'bailian', 'doubao-seed-2'] as const).default('edge-whale'),
  ttsApiKey: Schema.string(),
  doubaoAppId: Schema.string(),
  defaultVoice: Schema.string().default(DEFAULT_VOICE),
  speechRate: Schema.number().min(0.75).max(1.5).default(1.15),
  surfEnabled: Schema.boolean().default(false),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloQqUi: QqCompanionUiService
  }
}

type DynamicEventEmitter = (event: string, ...args: unknown[]) => void

function emitDynamicEvent(ctx: object, event: string, args: readonly unknown[]): void {
  const rawEmit: unknown = Reflect.get(ctx, 'emit')
  if (typeof rawEmit !== 'function') return
  const emit = rawEmit as DynamicEventEmitter
  emit.call(ctx, event, ...args)
}

function toDshHostContextLike(ctx: Context): DshHostContextLike | undefined {
  const rawCoreDb = readHostServiceProp(ctx, 'avenloCoreDb')
  if (rawCoreDb === undefined || rawCoreDb === null || typeof rawCoreDb !== 'object') return undefined
  return {
    avenloCoreDb: rawCoreDb as NonNullable<DshHostContextLike['avenloCoreDb']>,
    get: (key: string) => readHostServiceProp(ctx, key),
    logger: (scope: string) => ctx.logger(scope),
    on: (event: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }) =>
      subscribeGlobalEvent(ctx, event, function (this: unknown, ...args: unknown[]) {
        return listener.apply(this, args)
      }, options) ?? (() => {}),
    emit: (event: string, ...args: unknown[]) => {
      emitDynamicEvent(ctx, event, args)
    },
    effect: (fn: () => () => void) => { ctx.effect(fn) },
  }
}

/**
 * Mount `@deepseek-ai/dsh-avenlo-qq` on a Host Cordis context once `ctx.avenloCoreDb` is ready.
 * @param ctx - Host Cordis context.
 * @param cfg - Validated plugin configuration.
 */
export function apply(ctx: Context, cfg: AvenloQqPluginConfig = {}): void {
  const hostCtx = toDshHostContextLike(ctx)
  if (hostCtx === undefined) return
  const hasInjector = isOptionalArbiterInjector(ctx)
  const runtime = createAvenloQqRuntime(hostCtx, cfg, { deferArbiterAttach: hasInjector })
  const service = new QqCompanionUiService(ctx, runtime.remote)
  if (hasInjector) {
    const injector: OptionalArbiterInjector = ctx
    injector.inject(['avenloAttentionArbiter'], (arbScope) => {
      const rawArbiter = arbScope.get('avenloAttentionArbiter')
      if (!isAttentionArbiterLike(rawArbiter)) return
      const unregister = runtime.attachAttentionArbiter(rawArbiter)
      arbScope.effect(() => () => { unregister() })
    })
    const directArbiter: unknown = readHostServiceProp(ctx, 'avenloAttentionArbiter')
    if (isAttentionArbiterLike(directArbiter)) {
      runtime.attachAttentionArbiter(directArbiter)
    }
  }
  void runtime.connectGateway().then(undefined, (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    ctx.logger('avenlo-qq').warn(`[avenlo-qq] connect skipped: ${msg}`)
  })
  const onSilentChanged = (payload: unknown): void => {
    const nextSilent = parseSilentEventPayload(payload)
    if (nextSilent !== null) runtime.syncExternalSilent(nextSilent)
  }
  const onPanicSilent = (payload: unknown): void => {
    const nextSilent = parseSilentEventPayload(payload)
    runtime.syncExternalSilent(nextSilent !== false)
  }
  const offSilent = subscribeGlobalEvent(ctx, SILENT_CHANGED_EVENT, onSilentChanged) ?? (() => {})
  const offPanic = subscribeGlobalEvent(ctx, PANIC_SILENT_EVENT, onPanicSilent) ?? (() => {})
  let applyDisposed = false
  const disposeTools = attachQqDesktopTools(ctx, {
    chat: runtime.chat,
    getGatewayStatus: () => runtime.getGatewayStatus(),
    isSilent: () => runtime.isSilent(),
    isDisposed: () => applyDisposed,
    log: ctx.logger('avenlo-qq'),
  })
  ctx.effect(() => async () => {
    void service
    applyDisposed = true
    disposeTools()
    offSilent()
    offPanic()
    await runtime.dispose()
  }, 'avenlo-qq: dispose runtime')
}
