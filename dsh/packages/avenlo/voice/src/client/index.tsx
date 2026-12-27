import { createElement } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { IconMicrophoneOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { LiveChip } from './LiveChip.js'
import { LiveVoiceSettings } from './LiveSettings.js'
import { LiveHear } from './LiveHear.js'
import { LiveSay } from './LiveSay.js'
import { en, zh, type LiveVoiceKey } from './locales.js'
import {
  startSingleUtteranceRecorder,
  type SingleUtteranceRecorder,
  type SingleUtteranceRecorderOptions,
} from './ptt-recorder.js'
import {
  startStreamingAsrSession,
  StreamingAsrError,
  type StreamingAsrOptions,
  type StreamingAsrSession,
} from './streaming-asr.js'
import { isConversationCallOwner } from './owner.js'
import { LiveVoiceOwner, type CallLaunchIntent, type LiveClientSession, type LiveVoiceStopFence, type LiveVoiceActivity } from './session.js'

export {
  startSingleUtteranceRecorder,
  startStreamingAsrSession,
  StreamingAsrError,
  type SingleUtteranceRecorder,
  type SingleUtteranceRecorderOptions,
  type StreamingAsrOptions,
  type StreamingAsrSession,
}

interface ComposerVoiceControls {
  isActive(sessionId: string): boolean
  hasError?(sessionId: string): boolean
  subscribe(listener: () => void): () => void
  hangUp(sessionId: string): void | Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    composerVoiceControls: ComposerVoiceControls
  }
}

const NS = 'liveVoice'

export const name = 'avenlo-voice-client'
export const inject = ['slots', 'locale']

interface ActiveRootClient {
  readonly owner: LiveVoiceOwner
}

const activeRootClients = new WeakMap<object, ActiveRootClient>()

const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')

function resolveRootKey(ctx: ClientContext): object {
  const candidate: unknown = Reflect.get(ctx, CORDIS_ROOT_SYMBOL)
  return typeof candidate === 'object' && candidate !== null ? candidate : ctx
}

function isFiberDisposed(ctx: ClientContext): boolean {
  const fiber: unknown = Reflect.get(ctx, 'fiber')
  return typeof fiber === 'object' && fiber !== null && Reflect.get(fiber, 'uid') === null
}

interface LoggerPort {
  debug(format: string, ...args: unknown[]): void
}

interface ClientEffectPort {
  effect(callback: () => void | (() => void), label?: string): void
}

interface ClientServiceGetterPort {
  get(key: string): unknown
}

interface ClientServiceProviderPort {
  provide(key: string, value: unknown): void
}

interface ClientDynamicInjectPort {
  inject(deps: readonly string[], callback: (scope: ClientContext) => void): void
}

interface ClientSlotServicePort {
  inject(name: string, factory: () => () => void): void
  register(spec: Record<string, unknown>, component: unknown): unknown
}

interface LocaleRegisterPort {
  register(namespace: string, dict: Record<string, unknown>): unknown
}

interface LocaleBindPort {
  bind(namespace: string): unknown
}

interface CommandUiServicePort {
  decorate(spec: {
    readonly name: string
    readonly available: (session: { readonly sessionId: string }) => boolean
    readonly ui: {
      readonly kind: 'action'
      readonly run: (session: { readonly sessionId: string }) => void
    }
  }): unknown
}

function isLoggerPort(value: unknown): value is LoggerPort {
  return typeof value === 'object' && value !== null && 'debug' in value && typeof value.debug === 'function'
}

function isClientEffectPort(value: unknown): value is ClientEffectPort {
  return typeof value === 'object' && value !== null && 'effect' in value && typeof value.effect === 'function'
}

function isClientServiceGetterPort(value: unknown): value is ClientServiceGetterPort {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function isClientServiceProviderPort(value: unknown): value is ClientServiceProviderPort {
  return typeof value === 'object' && value !== null && 'provide' in value && typeof value.provide === 'function'
}

function isClientDynamicInjectPort(value: unknown): value is ClientDynamicInjectPort {
  return typeof value === 'object' && value !== null && 'inject' in value && typeof value.inject === 'function'
}

function isClientSlotServicePort(value: unknown): value is ClientSlotServicePort {
  return typeof value === 'object' && value !== null
    && 'inject' in value && typeof value.inject === 'function'
    && 'register' in value && typeof value.register === 'function'
}

function isLocaleRegisterPort(value: unknown): value is LocaleRegisterPort {
  return typeof value === 'object' && value !== null && 'register' in value && typeof value.register === 'function'
}

function isLocaleBindPort(value: unknown): value is LocaleBindPort {
  return typeof value === 'object' && value !== null && 'bind' in value && typeof value.bind === 'function'
}

function isCommandUiServicePort(value: unknown): value is CommandUiServicePort {
  return typeof value === 'object' && value !== null && 'decorate' in value && typeof value.decorate === 'function'
}

function isStringTranslator(value: unknown): value is (key: string) => unknown {
  return typeof value === 'function'
}

function logClientVoiceLifecycle(ctx: ClientContext | undefined, scope: string, error: unknown): void {
  const logger: unknown = ctx === undefined ? undefined : Reflect.get(ctx, 'logger')
  if (isLoggerPort(logger)) {
    logger.debug('[avenlo-voice] %s: %s', scope, error)
    return
  }
  console.debug(`[avenlo-voice] ${scope}:`, error)
}

function runDisposerSafely(
  ctx: ClientContext | undefined,
  label: string,
  factory: () => unknown,
): () => void {
  try {
    const disposer = factory()
    return typeof disposer === 'function' ? (disposer as () => void) : () => {}
  } catch (error) {
    logClientVoiceLifecycle(ctx, label, error)
    return () => {}
  }
}

function safeEffect(
  ctx: ClientContext,
  factory: () => void | (() => void),
  label: string,
): void {
  const target: unknown = ctx
  if (!isClientEffectPort(target)) return
  try {
    target.effect(() => runDisposerSafely(ctx, `effect callback failed (${label})`, factory), label)
  } catch (error) {
    // Isolate effect attachment failures during degraded host teardown/boot.
    logClientVoiceLifecycle(ctx, `effect attachment skipped (${label})`, error)
  }
}

function safeProvide(ctx: ClientContext, key: 'avenloVoice' | 'composerVoiceControls', value: unknown): void {
  const target: unknown = ctx
  if (!isClientServiceProviderPort(target)) return
  try {
    if (isClientServiceGetterPort(target) && target.get(key) !== undefined) return
    target.provide(key, value)
  } catch (error) {
    // Ignore duplicate or raced service registration during fast reload.
    logClientVoiceLifecycle(ctx, `service provide skipped (${key})`, error)
  }
}

function safeSlotInject(
  slots: ClientSlotServicePort,
  slotName: string,
  register: () => unknown,
  ctx?: ClientContext,
): void {
  try {
    slots.inject(
      slotName,
      () => runDisposerSafely(ctx, `slot cell register failed (${slotName})`, register),
    )
  } catch (error) {
    // Isolate missing or duplicate slot registrations so client boot never enters FAILED.
    logClientVoiceLifecycle(ctx, `slot inject skipped (${slotName})`, error)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloVoice: LiveVoiceControl
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    liveVoice: LiveVoiceKey
  }
}

/** 桌宠等产品入口按明确 Session 取得同一条语音会话；不会新建第二套通话状态。 */
export interface LiveVoiceControl {
  /** 取得（或创建）指定 Session 的唯一语音客户端会话。 */
  sessionOf(sessionId: string): LiveClientSession
  /** Close and release a controller-owned call after remote confirmation. */
  closeSkydiveCall?(sessionId: string): Promise<void>
  /** 返回当前处于非 idle 通话状态的首个 Session 身份。 */
  activeSessionId?(): string | undefined
  /** 按住说话（PTT）：按住开麦/零拨号热重入，松手延迟 100ms commit 并静音待命 3 分钟。 */
  setPushToTalk?(active: boolean, sessionId?: string, intent?: CallLaunchIntent): Promise<boolean | void>
  /** 启动一次本地 16 kHz PCM16 单句录音，用于桌宠轻量语音回复。 */
  recordUtterance?(options?: SingleUtteranceRecorderOptions): Promise<SingleUtteranceRecorder>
  /** 启动一次全链路流式 ASR 识别会话（实时推流 PCM16 + 边说边出字 + 松手即出最终稿）。 */
  startStreamingAsr?(options?: StreamingAsrOptions): Promise<StreamingAsrSession>
  /** 同步 `<5ms` 紧急秒停：立即清空播放队列、闭麦、重置本地 AudioContext 并异步确认远端挂断。 */
  panicStopLocal?(sessionId?: string): void
  /** 所有 Session 共用的停止确认门槛。 */
  readonly stopFence: LiveVoiceStopFence
  /** 所有 Session 与停止确认状态的聚合快照。 */
  readonly activity: LiveVoiceActivity
  /** 同步提供快照并订阅后续变化。 */
  subscribeActivity(listener: (activity: LiveVoiceActivity) => void): () => void
}

export function apply(ctx: ClientContext): void {
  if (isFiberDisposed(ctx)) return
  const rootKey = resolveRootKey(ctx)
  if (activeRootClients.has(rootKey)) return

  const owner = new LiveVoiceOwner()
  const activeEntry: ActiveRootClient = { owner }
  activeRootClients.set(rootKey, activeEntry)
  let disposed = false

  safeEffect(ctx, () => () => {
    disposed = true
    if (activeRootClients.get(rootKey) === activeEntry) {
      activeRootClients.delete(rootKey)
    }
    try {
      owner.dispose()
    } catch (error) {
      // Best-effort voice session cleanup on teardown.
      logClientVoiceLifecycle(ctx, 'owner dispose cleanup failed', error)
    }
  }, 'avenlo-voice: activity cleanup')

  const locale: unknown = Reflect.get(ctx, 'locale')
  if (isLocaleRegisterPort(locale)) {
    safeEffect(
      ctx,
      () => runDisposerSafely(ctx, 'locale register failed', () => locale.register(NS, { zh, en })),
      'avenlo-voice: dictionaries',
    )
  }

  const translateLabel = (key: LiveVoiceKey): string => {
    try {
      if (isLocaleBindPort(locale)) {
        const bound = locale.bind(NS)
        if (isStringTranslator(bound)) return String(bound(key))
      }
    } catch (error) {
      // Fall back to the static translation key when locale binding is unavailable.
      logClientVoiceLifecycle(ctx, `locale translate fallback (${key})`, error)
    }
    return key
  }

  const sessionOf = (sessionId: string): LiveClientSession => owner.sessionOf(sessionId)
  // 产品入口（桌宠通话）复用同一实例；Session 绑定与切换页面无关。
  safeProvide(ctx, 'avenloVoice', owner)
  const hasActiveSharedConversationCall = (session: LiveClientSession): boolean =>
    isConversationCallOwner(session.callOwner)
    && session.snapshot.phase !== 'idle'
    && session.snapshot.phase !== 'error'
  const isSharedConversationCall = (session?: LiveClientSession): session is LiveClientSession =>
    session !== undefined && hasActiveSharedConversationCall(session)
  const isSharedConversationVoiceError = (session?: LiveClientSession): boolean =>
    session !== undefined
    && !hasActiveSharedConversationCall(session)
    && isConversationCallOwner(session.snapshot.errorOwner ?? session.callOwner)
    && (session.snapshot.phase === 'error' || Boolean(session.snapshot.error))
  const activeCalls = () => [...owner.values()].filter(isSharedConversationCall)
  const errorCalls = () => [...owner.values()].filter(isSharedConversationVoiceError)
  const composerVoiceControls: ComposerVoiceControls = {
    isActive(sessionId) {
      const session = owner.get(sessionId)
      return isSharedConversationCall(session)
    },
    hasError(sessionId) {
      const session = owner.get(sessionId)
      return isSharedConversationVoiceError(session)
    },
    subscribe(listener) {
      let active = activeCalls()
      let errored = errorCalls()
      return owner.subscribeActivity(() => {
        const nextActive = activeCalls()
        const nextErrored = errorCalls()
        const sameActive = nextActive.length === active.length
          && nextActive.every((session, index) => session === active[index])
        const sameErrored = nextErrored.length === errored.length
          && nextErrored.every((session, index) => session === errored[index])
        if (sameActive && sameErrored) return
        active = nextActive
        errored = nextErrored
        listener()
      })
    },
    hangUp(sessionId) {
      const session = owner.get(sessionId)
      if (isSharedConversationCall(session)) return session.stop()
    },
  }
  safeProvide(ctx, 'composerVoiceControls', composerVoiceControls)

  safeEffect(ctx, () => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onKey = (event: KeyboardEvent): void => {
      try {
        if (event.defaultPrevented || event.isComposing) return
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'l') {
          const sessionId = currentSessionId(owner, ctx)
          const preferred = sessionId !== undefined ? owner.get(sessionId) : undefined
          const calls = activeCalls()
          const target = isSharedConversationCall(preferred)
            ? preferred
            : calls.length === 1
              ? calls[0]
              : sessionId !== undefined ? sessionOf(sessionId) : undefined
          if (!target) return
          event.preventDefault()
          void target.toggle()
          return
        }
        if (event.key !== 'Escape' || isTypingTarget(event.target) || hasOpenModal()) return
        const selectedId = currentSessionId(owner, ctx)
        const preferred = selectedId !== undefined ? owner.get(selectedId) : undefined
        const calls = activeCalls()
        const live = isSharedConversationCall(preferred)
          ? preferred
          : calls.length === 1 ? calls[0] : undefined
        if (live) {
          event.preventDefault()
          void live.stop()
        } else if (preferred !== undefined && isConversationCallOwner(preferred.snapshot.errorOwner ?? preferred.callOwner)
          && preferred.snapshot.error) {
          event.preventDefault()
          preferred.dismissError()
        }
      } catch (error) {
        // Guard keyboard shortcuts against unexpected DOM or state errors.
        logClientVoiceLifecycle(ctx, 'keyboard shortcut handler failed', error)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, 'avenlo-voice: keys')

  const slots: unknown = Reflect.get(ctx, 'slots')
  if (isClientSlotServicePort(slots)) {
    safeSlotInject(slots, 'settings.section.icon', () => slots.register({
      name: 'settings.section.icon',
      id: 'avenlo-voice',
    }, VoiceSectionIcon), ctx)
    safeSlotInject(slots, 'settings.section', () => slots.register({
      name: 'settings.section',
      id: 'avenlo-voice',
      order: 35,
      label: () => translateLabel('settings.page.nav'),
      locale: NS,
    }, LiveVoiceSettings), ctx)
    safeSlotInject(slots, 'conversation.input.right', () => slots.register({
      name: 'conversation.input.right',
      id: 'live',
      order: 30,
      label: () => translateLabel('chip'),
      locale: NS,
      inject: () => ({
        liveOf: sessionOf,
        subscribeActivity: (listener: () => void) => owner.subscribeActivity(listener),
        isSkydiveActive: () => owner.hasActiveSkydiveCall(),
      }),
    }, LiveChip), ctx)
    safeSlotInject(slots, 'conversation.chat.commandview', () => slots.register({
      name: 'conversation.chat.commandview',
      key: 'avenlo-voice',
      locale: NS,
    }, LiveSay), ctx)
    safeSlotInject(slots, 'conversation.chat.commandview', () => slots.register({
      name: 'conversation.chat.commandview',
      key: 'avenlo-voice-hear',
      locale: NS,
    }, LiveHear), ctx)
  }

  // Bare `/live` (menu pick, bare Enter, or Cmd/Ctrl+K palette) directly toggles the active voice call;
  // argued `/live 帮助` / `/live help` still routes to the Host help handler.
  const injectTarget: unknown = ctx
  if (isClientDynamicInjectPort(injectTarget)) {
    try {
      injectTarget.inject(['commandUi'], (scope: ClientContext) => {
        if (disposed || isFiberDisposed(scope)) return
        const scopeReader: unknown = scope
        const commandUi = isClientServiceGetterPort(scopeReader) ? scopeReader.get('commandUi') : undefined
        if (!isCommandUiServicePort(commandUi)) return
        safeEffect(scope, () => runDisposerSafely(
          scope,
          'commandUi live decorate failed',
          () => commandUi.decorate({
            name: 'live',
            available: (session: { readonly sessionId: string }) => session.sessionId.length > 0,
            ui: {
              kind: 'action',
              run: (session: { readonly sessionId: string }) => { void sessionOf(session.sessionId).toggle() },
            },
          }),
        ), 'avenlo-voice: /live decoration')
      })
    } catch (error) {
      // Ignore optional commandUi injection failures if host runtime is shutting down.
      logClientVoiceLifecycle(ctx, 'commandUi injection skipped', error)
    }
  }
}

/**
 * 解析当前快捷键关联的 Session：优先读取官方 Client `sessions` 的 `mainView` 持有项，
 * 依次回退 URL、DOM `[data-session-id]`，最后仅回退处于活跃通话的语音会话，绝不落到任意 idle 缓存项。
 * @param owner - 语音客户端会话拥有者。
 * @param ctx - 可选的客户端上下文，存在 `sessions` 服务时优先使用。
 * @returns 当前解析出的 Session 身份；无匹配时返回 `undefined`。
 */
export function currentSessionId(owner: LiveVoiceOwner, ctx?: ClientContext): string | undefined {
  try {
    const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined
    const byId = sessions?.list.getSnapshot().byId
    if (byId !== undefined) {
      const main = Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
      if (main) return String(main)
    }
  } catch (error) {
    // Ignore transient sessions snapshot errors and fall back to URL / DOM.
    logClientVoiceLifecycle(ctx, 'currentSessionId snapshot lookup fallback', error)
  }
  if (typeof window !== 'undefined' && typeof window.location.pathname === 'string') {
    const match = window.location.pathname.match(/\/sessions\/([^/]+)/)
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1])
      } catch (error) {
        logClientVoiceLifecycle(ctx, 'decodeURIComponent session path fallback', error)
        return match[1]
      }
    }
  }
  if (typeof document !== 'undefined') {
    const selected = document.querySelector('[data-session-id]')
    const fromDom = selected?.getAttribute('data-session-id')
    if (fromDom) return fromDom
  }
  return owner.activeSessionId()
}

function hasOpenModal(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(
    '[role="dialog"], [aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], details[open]',
  ) !== null
}

function VoiceSectionIcon({ size }: { size: number }) {
  return createElement(IconMicrophoneOutlineMedium, { size })
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.isContentEditable
    || target.closest('input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') !== null
}
