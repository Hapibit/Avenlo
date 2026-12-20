import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { getOptionalMethod } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerVoiceControls } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { LIVE_HEAR_COMMAND, LIVE_SAY_COMMAND } from '../ids.js'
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

const NS = 'liveVoice'

export const name = 'avenlo-voice-client'
export const inject = ['slots', 'locale']

interface ActiveRootClient {
  readonly owner: LiveVoiceOwner
}

const activeRootClients = new WeakMap<object, ActiveRootClient>()

function resolveRootKey(ctx: ClientContext): object {
  const candidate: unknown = Reflect.get(ctx, 'root')
  return typeof candidate === 'object' && candidate !== null ? candidate : ctx
}

function isFiberDisposed(ctx: ClientContext): boolean {
  const fiber: unknown = Reflect.get(ctx, 'fiber')
  return typeof fiber === 'object' && fiber !== null && Reflect.get(fiber, 'uid') === null
}

function logClientVoiceLifecycle(ctx: ClientContext | undefined, scope: string, error: unknown): void {
  const logger: unknown = ctx === undefined ? undefined : Reflect.get(ctx, 'logger')
  const debug = getOptionalMethod(logger, 'debug')
  if (debug !== undefined) {
    Reflect.apply(debug, logger, ['[avenlo-voice] %s: %s', scope, error])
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
  const effect = getOptionalMethod(ctx, 'effect')
  if (effect === undefined) return
  try {
    Reflect.apply(effect, ctx, [() => runDisposerSafely(ctx, `effect callback failed (${label})`, factory), label])
  } catch (error) {
    // Isolate effect attachment failures during degraded host teardown/boot.
    logClientVoiceLifecycle(ctx, `effect attachment skipped (${label})`, error)
  }
}

function safeProvide(ctx: ClientContext, key: 'avenloVoice' | 'composerVoiceControls', value: unknown): void {
  const provide = getOptionalMethod(ctx, 'provide')
  if (provide === undefined) return
  try {
    const get = getOptionalMethod(ctx, 'get')
    if (get !== undefined && Reflect.apply(get, ctx, [key]) !== undefined) return
    Reflect.apply(provide, ctx, [key, value])
  } catch (error) {
    // Ignore duplicate or raced service registration during fast reload.
    logClientVoiceLifecycle(ctx, `service provide skipped (${key})`, error)
  }
}

function safeSlotInject(
  slots: object,
  injectSlot: (...args: readonly unknown[]) => unknown,
  registerSlot: (...args: readonly unknown[]) => unknown,
  spec: Record<string, unknown>,
  component: unknown,
  ctx?: ClientContext,
): void {
  const slotName = typeof spec.name === 'string' ? spec.name : ''
  try {
    Reflect.apply(injectSlot, slots, [
      slotName,
      () => runDisposerSafely(ctx, `slot cell register failed (${slotName})`, () => Reflect.apply(registerSlot, slots, [spec, component])),
    ])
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

declare module '@deepseek-ai/dsh-client-ui-slots' {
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
  const registerLocale = getOptionalMethod(locale, 'register')
  if (registerLocale !== undefined) {
    safeEffect(
      ctx,
      () => runDisposerSafely(ctx, 'locale register failed', () => Reflect.apply(registerLocale, locale, [NS, { zh, en }])),
      'avenlo-voice: dictionaries',
    )
  }

  const translateLabel = (key: LiveVoiceKey): string => {
    try {
      const bindLocale = getOptionalMethod(locale, 'bind')
      if (bindLocale !== undefined) {
        const bound = Reflect.apply(bindLocale, locale, [NS])
        if (typeof bound === 'function') return String(Reflect.apply(bound, locale, [key]))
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
  const isSharedConversationCall = (session?: LiveClientSession): session is LiveClientSession =>
    session !== undefined && isConversationCallOwner(session.callOwner) && session.snapshot.phase !== 'idle'
  const activeCalls = () => [...owner.values()].filter(isSharedConversationCall)
  const composerVoiceControls: ComposerVoiceControls = {
    isActive(sessionId) {
      const session = owner.get(sessionId)
      return isSharedConversationCall(session)
    },
    subscribe(listener) {
      let active = activeCalls()
      return owner.subscribeActivity(() => {
        const next = activeCalls()
        if (next.length === active.length && next.every((session, index) => session === active[index])) return
        active = next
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
  const injectSlot = getOptionalMethod(slots, 'inject')
  const registerSlot = getOptionalMethod(slots, 'register')
  if (typeof slots === 'object' && slots !== null && injectSlot !== undefined && registerSlot !== undefined) {
    const slotEntries: readonly (readonly [Record<string, unknown>, unknown])[] = [
      [{
        name: 'settings.section',
        id: 'avenlo-voice',
        order: 35,
        label: () => translateLabel('settings.page.nav'),
        locale: NS,
      }, LiveVoiceSettings],
      [{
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
      }, LiveChip],
      [{ name: 'conversation.chat.commandview', key: LIVE_SAY_COMMAND, locale: NS }, LiveSay],
      [{ name: 'conversation.chat.commandview', key: LIVE_HEAR_COMMAND, locale: NS }, LiveHear],
    ]
    for (const [spec, component] of slotEntries) {
      safeSlotInject(slots, injectSlot, registerSlot, spec, component, ctx)
    }
  }

  // Bare `/live` (menu pick, bare Enter, or Cmd/Ctrl+K palette) directly toggles the active voice call;
  // argued `/live 帮助` / `/live help` still routes to the Host help handler.
  const injectDynamic = getOptionalMethod(ctx, 'inject')
  if (injectDynamic !== undefined) {
    try {
      Reflect.apply(injectDynamic, ctx, [['commandUi'], (scope: ClientContext) => {
        if (disposed || isFiberDisposed(scope)) return
        const getService = getOptionalMethod(scope, 'get')
        const commandUi = getService === undefined ? undefined : Reflect.apply(getService, scope, ['commandUi'])
        const decorate = getOptionalMethod(commandUi, 'decorate')
        if (decorate === undefined) return
        safeEffect(scope, () => runDisposerSafely(
          scope,
          'commandUi live decorate failed',
          () => Reflect.apply(decorate, commandUi, [{
            name: 'live',
            available: (session: { readonly sessionId: string }) => session.sessionId.length > 0,
            ui: {
              kind: 'action',
              run: (session: { readonly sessionId: string }) => { void sessionOf(session.sessionId).toggle() },
            },
          }]),
        ), 'avenlo-voice: /live decoration')
      }])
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

function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.isContentEditable
    || target.closest('input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') !== null
}
