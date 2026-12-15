import type { Context as ClientContext } from '@deepseek-ai/cordis'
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
import { LiveVoiceOwner, type LiveClientSession, type LiveVoiceStopFence, type LiveVoiceActivity } from './session.js'

export {
  startSingleUtteranceRecorder,
  type SingleUtteranceRecorder,
  type SingleUtteranceRecorderOptions,
}

const NS = 'liveVoice'

export const name = 'avenlo-voice-client'
export const inject = ['slots', 'locale']

interface ActiveRootClient {
  readonly owner: LiveVoiceOwner
}

const activeRootClients = new WeakMap<object, ActiveRootClient>()

function resolveRootKey(ctx: ClientContext): object {
  const candidate = (ctx as { readonly root?: unknown }).root
  return typeof candidate === 'object' && candidate !== null ? candidate : ctx
}

function isFiberDisposed(ctx: ClientContext): boolean {
  const fiber = (ctx as { readonly fiber?: { readonly uid?: unknown } }).fiber
  return fiber !== undefined && fiber.uid === null
}

function safeEffect(
  ctx: ClientContext,
  factory: () => void | (() => void),
  label: string,
): void {
  if (typeof ctx.effect !== 'function') return
  try {
    ctx.effect(() => {
      try {
        const disposer = factory()
        return typeof disposer === 'function' ? disposer : () => {}
      } catch {
        return () => {}
      }
    }, label)
  } catch {
    // Isolate effect attachment failures during degraded host teardown/boot.
  }
}

function safeProvide(ctx: ClientContext, key: 'avenloVoice' | 'composerVoiceControls', value: unknown): void {
  if (typeof ctx.provide !== 'function') return
  try {
    if (typeof ctx.get === 'function' && ctx.get(key) !== undefined) return
    ctx.provide(key, value)
  } catch {
    // Ignore duplicate or raced service registration during fast reload.
  }
}

interface OptionalLocaleContract {
  register(ns: string, dict: { readonly zh: Record<string, string>; readonly en: Record<string, string> }): () => void
  bind?(ns: string): (key: LiveVoiceKey) => string
}

function hasLocaleContract(ctx: ClientContext): ctx is ClientContext & { readonly locale: OptionalLocaleContract } {
  const candidate = (ctx as { readonly locale?: unknown }).locale
  return typeof candidate === 'object'
    && candidate !== null
    && 'register' in candidate
    && typeof candidate.register === 'function'
}

interface OptionalSlotRegistry {
  inject(name: string, applySlot: () => () => void): unknown
  register(spec: unknown, component: unknown): () => void
}

function hasSlotRegistry(ctx: ClientContext): ctx is ClientContext & { readonly slots: OptionalSlotRegistry } {
  const candidate = (ctx as { readonly slots?: unknown }).slots
  return typeof candidate === 'object'
    && candidate !== null
    && 'inject' in candidate
    && typeof candidate.inject === 'function'
    && 'register' in candidate
    && typeof candidate.register === 'function'
}

function safeSlotInject(
  slots: OptionalSlotRegistry,
  slotName: string,
  registerCell: () => () => void,
): void {
  try {
    slots.inject(slotName, () => {
      try {
        const disposer = registerCell()
        return typeof disposer === 'function' ? disposer : () => {}
      } catch {
        return () => {}
      }
    })
  } catch {
    // Isolate missing or duplicate slot registrations so client boot never enters FAILED.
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
  /** 返回当前处于非 idle 通话状态的首个 Session 身份。 */
  activeSessionId?(): string | undefined
  /** 按住说话（PTT）：按住开麦/零拨号热重入，松手延迟 200ms commit 并静音待命 3 分钟。 */
  setPushToTalk?(active: boolean, sessionId?: string): Promise<boolean | void>
  /** 启动一次本地 16 kHz PCM16 单句录音，用于桌宠轻量语音回复。 */
  recordUtterance?(options?: SingleUtteranceRecorderOptions): Promise<SingleUtteranceRecorder>
  /** 同步 `<5ms` 紧急秒停：立即清空播放队列、闭麦、重置本地 AudioContext 并异步确认远端挂断。 */
  panicStopLocal?(sessionId?: string): void
  /** 所有 Session 共用的停止确认门槛。 */
  readonly stopFence: LiveVoiceStopFence
  /** 所有 Session 与停止确认状态的聚合快照。 */
  readonly activity: LiveVoiceActivity
  /** 同步提供快照并订阅后续变化。 */
  subscribeActivity(listener: (activity: LiveVoiceActivity) => void): () => void
}

interface LiveCommandUiContract {
  decorate(decoration: {
    readonly name: string
    available(session: { readonly sessionId: string }): boolean
    readonly ui: {
      readonly kind: 'action'
      run(session: { readonly sessionId: string }): void | Promise<void>
    }
  }): () => void
}

interface DynamicCommandUiInjector {
  inject(deps: readonly string[], callback: (scope: ClientContext) => void): unknown
}

interface OptionalCommandUiLookup {
  get(name: string): unknown
}

function isLiveCommandUiContract(value: unknown): value is LiveCommandUiContract {
  return typeof value === 'object'
    && value !== null
    && 'decorate' in value
    && typeof value.decorate === 'function'
}

function isDynamicCommandUiInjector(value: unknown): value is DynamicCommandUiInjector {
  return typeof value === 'object'
    && value !== null
    && 'inject' in value
    && typeof value.inject === 'function'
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
    } catch {
      // Best-effort voice session cleanup on teardown.
    }
  }, 'avenlo-voice: activity cleanup')

  if (hasLocaleContract(ctx)) {
    const locale = ctx.locale
    safeEffect(ctx, () => locale.register(NS, { zh, en }), 'avenlo-voice: dictionaries')
  }

  const translateLabel = (key: LiveVoiceKey): string => {
    try {
      if (hasLocaleContract(ctx) && typeof ctx.locale.bind === 'function') {
        return ctx.locale.bind(NS)(key)
      }
    } catch {
      // Fall back to the static translation key when locale binding is unavailable.
    }
    return key
  }

  const sessionOf = (sessionId: string): LiveClientSession => owner.sessionOf(sessionId)
  // 产品入口（桌宠通话）复用同一实例；Session 绑定与切换页面无关。
  safeProvide(ctx, 'avenloVoice', owner)
  const activeCalls = () => [...owner.values()].filter(session => session.snapshot.phase !== 'idle')
  const composerVoiceControls: ComposerVoiceControls = {
    isActive(sessionId) {
      const session = owner.get(sessionId)
      return session !== undefined && session.snapshot.phase !== 'idle'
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
      if (session !== undefined && session.snapshot.phase !== 'idle') return session.stop()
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
          if (!sessionId) return
          event.preventDefault()
          void sessionOf(sessionId).toggle()
          return
        }
        if (event.key !== 'Escape' || isTypingTarget(event.target) || hasOpenModal()) return
        const selectedId = currentSessionId(owner, ctx)
        const preferred = selectedId !== undefined ? owner.get(selectedId) : undefined
        const calls = activeCalls()
        const live = preferred !== undefined && preferred.snapshot.phase !== 'idle'
          ? preferred
          : calls.length === 1 ? calls[0] : undefined
        if (live) {
          event.preventDefault()
          void live.stop()
        } else if (preferred?.snapshot.error) {
          event.preventDefault()
          preferred.dismissError()
        }
      } catch {
        // Guard keyboard shortcuts against unexpected DOM or state errors.
      }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, 'avenlo-voice: keys')

  if (hasSlotRegistry(ctx)) {
    const slots = ctx.slots
    safeSlotInject(slots, 'settings.section', () => slots.register({
      name: 'settings.section',
      id: 'avenlo-voice',
      order: 35,
      label: () => translateLabel('settings.page.nav'),
      locale: NS,
    }, LiveVoiceSettings))

    // Avenlo: mount voice mic button beside send in conversation.input.right (aligned with prototype).
    safeSlotInject(slots, 'conversation.input.right', () => slots.register({
      name: 'conversation.input.right',
      id: 'live',
      order: 30,
      label: () => translateLabel('chip'),
      locale: NS,
      inject: () => ({ liveOf: sessionOf }),
    }, LiveChip))

    safeSlotInject(slots, 'conversation.chat.commandview', () => slots.register({
      name: 'conversation.chat.commandview',
      key: LIVE_SAY_COMMAND,
      locale: NS,
    }, LiveSay))

    safeSlotInject(slots, 'conversation.chat.commandview', () => slots.register({
      name: 'conversation.chat.commandview',
      key: LIVE_HEAR_COMMAND,
      locale: NS,
    }, LiveHear))
  }

  // Bare `/live` (menu pick, bare Enter, or Cmd/Ctrl+K palette) directly toggles the active voice call;
  // argued `/live 帮助` / `/live help` still routes to the Host help handler.
  if (isDynamicCommandUiInjector(ctx)) {
    try {
      ctx.inject(['commandUi'], (scope: ClientContext) => {
        if (disposed || isFiberDisposed(scope)) return
        const lookup: OptionalCommandUiLookup = scope
        const commandUi = lookup.get('commandUi')
        if (!isLiveCommandUiContract(commandUi)) return
        safeEffect(scope, () => {
          try {
            const disposer = commandUi.decorate({
              name: 'live',
              available: session => session.sessionId.length > 0,
              ui: {
                kind: 'action',
                run: (session) => { void sessionOf(session.sessionId).toggle() },
              },
            })
            return typeof disposer === 'function' ? disposer : () => {}
          } catch {
            return () => {}
          }
        }, 'avenlo-voice: /live decoration')
      })
    } catch {
      // Ignore optional commandUi injection failures if host runtime is shutting down.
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
  } catch {
    // Ignore transient sessions snapshot errors and fall back to URL / DOM.
  }
  if (typeof window !== 'undefined' && typeof window.location.pathname === 'string') {
    const match = window.location.pathname.match(/\/sessions\/([^/]+)/)
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1])
      } catch {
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
