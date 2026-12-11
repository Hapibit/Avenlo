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

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'avenlo-voice: dictionaries')
  const owner = new LiveVoiceOwner()
  ctx.effect(() => () => { owner.dispose() }, 'avenlo-voice: activity cleanup')
  const sessionOf = (sessionId: string): LiveClientSession => owner.sessionOf(sessionId)
  // 产品入口（桌宠通话）复用同一实例；Session 绑定与切换页面无关。
  ctx.provide('avenloVoice', owner)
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
  ctx.provide('composerVoiceControls', composerVoiceControls)

  ctx.effect(() => {
    const onKey = (event: KeyboardEvent): void => {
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
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, 'avenlo-voice: keys')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'avenlo-voice',
    order: 35,
    label: () => ctx.locale.bind(NS)('settings.page.nav'),
    locale: NS,
  }, LiveVoiceSettings))

  // Avenlo: mount voice mic button beside send in conversation.input.right (aligned with prototype).
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'live',
    order: 30,
    label: () => ctx.locale.bind(NS)('chip'),
    locale: NS,
    inject: () => ({ liveOf: sessionOf }),
  }, LiveChip))

  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
    name: 'conversation.chat.commandview',
    key: LIVE_SAY_COMMAND,
    locale: NS,
  }, LiveSay))

  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
    name: 'conversation.chat.commandview',
    key: LIVE_HEAR_COMMAND,
    locale: NS,
  }, LiveHear))

  // Bare `/live` (menu pick, bare Enter, or Cmd/Ctrl+K palette) directly toggles the active voice call;
  // argued `/live 帮助` / `/live help` still routes to the Host help handler.
  const injector: DynamicCommandUiInjector = ctx
  injector.inject(['commandUi'], (scope: ClientContext) => {
    const lookup: OptionalCommandUiLookup = scope
    const commandUi = lookup.get('commandUi')
    if (!isLiveCommandUiContract(commandUi)) return
    scope.effect(() => commandUi.decorate({
      name: 'live',
      available: session => session.sessionId.length > 0,
      ui: {
        kind: 'action',
        run: (session) => { void sessionOf(session.sessionId).toggle() },
      },
    }), 'avenlo-voice: /live decoration')
  })
}

/**
 * 解析当前快捷键关联的 Session：优先读取官方 Client `sessions` 的 `mainView` 持有项，
 * 依次回退 URL、DOM `[data-session-id]`，最后仅回退处于活跃通话的语音会话，绝不落到任意 idle 缓存项。
 * @param owner - 语音客户端会话拥有者。
 * @param ctx - 可选的客户端上下文，存在 `sessions` 服务时优先使用。
 * @returns 当前解析出的 Session 身份；无匹配时返回 `undefined`。
 */
export function currentSessionId(owner: LiveVoiceOwner, ctx?: ClientContext): string | undefined {
  const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined
  const byId = sessions?.list.getSnapshot().byId
  if (byId !== undefined) {
    const main = Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
    if (main) return String(main)
  }
  const path = window.location.pathname
  const match = path.match(/\/sessions\/([^/]+)/)
  if (match?.[1]) return decodeURIComponent(match[1])
  const selected = document.querySelector('[data-session-id]')
  const fromDom = selected?.getAttribute('data-session-id')
  if (fromDom) return fromDom
  return owner.activeSessionId()
}

function hasOpenModal(): boolean {
  return document.querySelector(
    '[role="dialog"], [aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], details[open]',
  ) !== null
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable
    || target.closest('input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') !== null
}
