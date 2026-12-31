/**
 * DOM tree construction, localized presentation helpers, heart-pulse FX, and
 * Web Audio / voice-pack / speech-SFX controllers extracted from `pet-document.ts`.
 */
import type { PetFeedingTreat } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { selectFeedingActionsForTreat } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import { createWebPetVoicePackPlayer } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/web-pet-voice-pack.ts'
import type { PetAffectPhase } from './pet-affect.ts'
import { isGiftMediaFile, type PetDropMode } from './pet-drop-files.ts'
import { createPetSpeechSfxPlayer } from './pet-speech-sfx.ts'
import { createPetVoicePackPlayer, type PetVoiceClipKind } from './pet-voice-pack.ts'
import {
  createIconSvg,
  createPulseSvg,
  el,
  isCompanionSilent,
  reportPetClientFallback,
  runPetClientBestEffort,
  type ChatInputEntry,
  type PetDocumentDom,
  type PetDocumentState,
  type PetTactileSoundKind,
  type Shape,
} from './pet-document-types.ts'

const HEART_PULSE_PATH = 'M12 20.6l-1.4-1.27C5.6 14.8 2.4 11.9 2.4 8.35 2.4 5.45 4.68 3.2 7.55 3.2c1.63 0 3.2.76 4.45 1.98 1.25-1.22 2.82-1.98 4.45-1.98 2.87 0 5.15 2.25 5.15 5.15 0 3.55-3.2 6.45-8.2 10.98z'
const SPARKLE_PULSE_PATH = 'M12 2.5l2.1 5.4 5.4 2.1-5.4 2.1-2.1 5.4-2.1-5.4-5.4-2.1 5.4-2.1z'
const DROP_MODE_OPTIONS: ReadonlyArray<readonly [PetDropMode, string]> = [
  ['ask', '即问聊聊'],
  ['kb', '存入知识库'],
  ['organize', '帮我整理到仓库'],
]

/** 更新通话面板中麦克风静音按钮的图标、样式与无障碍属性。 */
export function presentMuteButton(doc: Document, mute: HTMLButtonElement, muted: boolean): void {
  const label = muted ? '取消麦克风静音' : '将麦克风静音'
  mute.classList.toggle('is-active', muted)
  mute.setAttribute('aria-pressed', String(muted))
  mute.setAttribute('aria-label', label)
  mute.title = label
  mute.replaceChildren(createIconSvg(
    doc,
    muted
      ? 'M5 5l14 14m-5-9V5a2 2 0 0 0-4 0m6 8a4 4 0 0 1-1 2m-7-5v2a4 4 0 0 0 6 3m-2 2v3m-3 0h6'
      : 'M10 5a2 2 0 0 1 4 0v7a2 2 0 0 1-4 0zM7 11v1a5 5 0 0 0 10 0v-1m-5 6v3m-3 0h6',
  ))
}

/** 构建桌宠文档的全部核心 DOM 骨架。 */
export function createPetDomTree(
  doc: Document,
  view: Window & typeof globalThis,
  resolvePetName: () => string,
): PetDocumentDom {
  const btn = (className: string | undefined, text: string | undefined, opts?: {
    type?: string
    ariaLabel?: string
    title?: string
    hidden?: boolean
    dataset?: Readonly<Record<string, string>>
    icon?: string
  }): HTMLButtonElement => el(doc, 'button', {
    ...(className ? { className } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(opts?.title ? { title: opts.title } : {}),
    ...(opts?.hidden ? { hidden: opts.hidden } : {}),
    attrs: { type: opts?.type ?? 'button', ...(opts?.ariaLabel ? { 'aria-label': opts.ariaLabel } : {}) },
    ...(opts?.dataset ? { dataset: opts.dataset } : {}),
    ...(opts?.icon ? { children: [createIconSvg(doc, opts.icon)] } : {}),
  })

  const stage = el(doc, 'div', { className: 'pet-stage' })
  const rigLayer = el(doc, 'div', { className: 'pet-rig', dataset: { petRig: '' }, children: [stage] })
  const body = el(doc, 'div', { className: 'pet-body', dataset: { petBody: '' }, attrs: { 'aria-label': '拖动桌宠' } })
  const status = el(doc, 'div', { className: 'pet-bubble', attrs: { role: 'status' } })

  const chat = btn('pet-icon', undefined, {
    ariaLabel: '聊天',
    title: '打字聊天（L）',
    dataset: { petChat: '' },
    icon: 'M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18.5z M8 16l1-4 6.5-6.5a1.4 1.4 0 0 1 2 2L11 14z',
  })
  const call = btn('pet-icon', undefined, {
    ariaLabel: '语音通话',
    title: '点击语音通话 · 长按说话',
    dataset: { petCall: '' },
    icon: 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4',
  })
  const chip = (key: string, label: string, title: string) => btn('pet-dock-chip', label, {
    hidden: true, ariaLabel: label, title, dataset: { [key]: '' },
  })
  const petName = resolvePetName()
  const dockDivider = el(doc, 'span', { className: 'pet-dock-divider', hidden: true, attrs: { 'aria-hidden': 'true' } })
  const dockTalk = chip('petDockTalk', '搭话', `让${petName}随便聊聊`)
  const dockFeed = chip('petDockFeed', '喂食', `给${petName}投喂`)
  const dockSleep = chip('petDockSleep', '睡觉', '哄去睡觉 / 叫醒')
  const dockAction = chip('petDockAction', '换动作', '随机换一个动作')
  const dock = el(doc, 'div', {
    className: 'pet-dock', dataset: { petDock: '' },
    children: [chat, call, dockDivider, dockTalk, dockFeed, dockSleep, dockAction],
  })

  const treatBtn = (treat: PetFeedingTreat, label: string) => btn('pet-feed-item', label, {
    ariaLabel: `投喂${label}`, dataset: { petFeedTreat: treat },
  })
  const feedMealBtn = treatBtn('meal', '热乎饭')
  const feedDrinkBtn = treatBtn('drink', '冰西瓜')
  const feedTokenBtn = treatBtn('token', '能量小零食')
  const feedTray = el(doc, 'div', {
    className: 'pet-feed-tray', dataset: { petFeedTray: '' }, hidden: true,
    attrs: { role: 'group', 'aria-label': '投喂小食盘' },
    children: [feedMealBtn, feedDrinkBtn, feedTokenBtn],
  })

  const plus = btn('pet-plus', '+', {
    ariaLabel: '附加文件或图片', title: '附加文件或图片一起问桌宠', dataset: { petAttach: '' },
  })
  const filePicker = el(doc, 'input', { hidden: true, dataset: { petFileInput: '' }, attrs: { type: 'file' } })
  filePicker.multiple = true
  const input = el(doc, 'input', { dataset: { petInput: '' }, attrs: { 'aria-label': '开始新聊天' } })
  input.maxLength = 4096
  input.placeholder = '说点什么，或点 + 附带文件一起聊…'
  const send = btn('pet-send', '↑', { type: 'submit', ariaLabel: '发送' })
  const composer = el(doc, 'form', {
    className: 'pet-composer', dataset: { petComposer: '' }, hidden: true, children: [plus, filePicker, input, send],
  })

  const chatLog = el(doc, 'div', {
    className: 'pet-chat-log', dataset: { petChatLog: '' }, hidden: true, attrs: { 'aria-label': '最近桌边对话' },
  })
  const stagedFilesBar = el(doc, 'div', {
    className: 'pet-staged-files', dataset: { petStagedFiles: '' }, hidden: true, attrs: { 'aria-label': '已附加的文件' },
  })
  const statusPill = el(doc, 'div', {
    className: 'pet-status-pill', dataset: { petStatusPill: '' }, hidden: true, attrs: { 'aria-hidden': 'true' },
  })
  const skydiveChip = el(doc, 'div', {
    className: 'pet-skydive-chip', dataset: { petSkydivePassive: '' }, hidden: true,
    attrs: { 'aria-live': 'polite' },
    children: [
      el(doc, 'span', { className: 'pet-skydive-dot', attrs: { 'aria-hidden': 'true' } }),
      el(doc, 'span', { className: 'pet-skydive-label', text: '语音接管中 · 桌宠休眠' }),
    ],
  })
  const failedInputs = el(doc, 'div', {
    className: 'pet-failed-inputs', dataset: { petFailedInputs: '' }, hidden: true, attrs: { 'aria-label': '待处理的消息' },
  })
  const composerStack = el(doc, 'div', {
    className: 'pet-composer-stack', children: [chatLog, stagedFilesBar, composer, failedInputs],
  })

  const mute = btn('pet-icon', undefined, { dataset: { petMute: '' } })
  presentMuteButton(doc, mute, false)
  const interrupt = btn('pet-icon', undefined, {
    ariaLabel: '打断当前语音', title: '打断当前语音', dataset: { petInterrupt: '' }, icon: 'M7 7h10v10H7z',
  })
  const callState = el(doc, 'span', { className: 'pet-call-state', dataset: { petCallState: '' } })
  const hangup = btn('pet-icon pet-hangup', undefined, {
    ariaLabel: '挂断通话', title: '挂断通话', dataset: { petHangup: '' },
    icon: 'M3 15v-2a2 2 0 0 1 1-2c5-3 11-3 16 0a2 2 0 0 1 1 2v2h-5v-3a12 12 0 0 0-8 0v3z',
  })
  const callPanel = el(doc, 'div', {
    className: 'pet-call-panel', dataset: { petCallPanel: '' }, hidden: true, children: [mute, interrupt, callState, hangup],
  })

  const summary = el(doc, 'summary', { text: '动作' })
  const actions = el(doc, 'div', { className: 'pet-actions' })
  const menu = el(doc, 'details', { className: 'pet-menu', children: [summary, actions] })
  const stop = btn(undefined, '停止动作', { dataset: { petStop: '' } })
  const hide = btn(undefined, '隐藏', { dataset: { petHide: '' } })

  const speakingBadge = el(doc, 'div', {
    className: 'pet-speaking-badge', dataset: { petSpeakingBadge: '' }, hidden: true, attrs: { 'aria-hidden': 'true' },
    children: [el(doc, 'span'), el(doc, 'span'), el(doc, 'span')],
  })

  const dropBadge = el(doc, 'span', { className: 'pet-drop-badge', text: `松手喂给${petName}阅读` })
  const makeDropPill = (mode: PetDropMode, text: string, selected = false) => el(doc, 'span', {
    className: `pet-drop-mode-pill${selected ? ' is-selected' : ''}`, text, dataset: { petDropMode: mode },
  })
  const dropAskPill = makeDropPill('ask', '即问聊聊', true)
  const dropKbPill = makeDropPill('kb', '存入知识库')
  const dropOrganizePill = makeDropPill('organize', '帮我整理到仓库')
  const dropModes = el(doc, 'div', { className: 'pet-drop-modes', children: [dropAskPill, dropKbPill, dropOrganizePill] })
  const dropOverlay = el(doc, 'div', {
    className: 'pet-drop-overlay', dataset: { petDropOverlay: '' }, hidden: true, children: [dropBadge, dropModes],
  })

  const workRail = el(doc, 'div', {
    className: 'pet-work-rail', dataset: { petWorkRail: '' }, hidden: true, attrs: { 'aria-label': '进行中的对话任务' },
  })

  const anchor = el(doc, 'div', {
    className: 'pet-anchor', dataset: { petAnchor: '' },
    children: [
      rigLayer, speakingBadge, statusPill, skydiveChip, body, status,
      workRail, dock, feedTray, composerStack, callPanel, dropOverlay,
    ],
  })
  anchor.style.width = `${view.innerWidth}px`
  anchor.style.height = `${view.innerHeight}px`

  return {
    rigLayer, stage, body, status, dock, chat, call, dockDivider, dockTalk, dockFeed, dockSleep, dockAction,
    feedTray, feedMealBtn, feedDrinkBtn, feedTokenBtn, composer, plus, filePicker, input, send,
    composerStack, chatLog, stagedFilesBar, statusPill, skydiveChip, failedInputs, callPanel, mute, interrupt,
    callState, hangup, menu, summary, actions, stop, hide, anchor, speakingBadge, dropOverlay,
    dropBadge, dropModes, dropAskPill, dropKbPill, dropOrganizePill, workRail,
  }
}

/** 依据当前形象的动作目录与睡眠状态同步悬停 Dock 快捷按钮与投喂小食盘显隐。 */
export function syncDockQuickButtonsView(dom: PetDocumentDom, shape: Shape | undefined): void {
  if (shape === undefined || shape.disposed) {
    for (const node of [dom.dockDivider, dom.dockTalk, dom.dockFeed, dom.dockSleep, dom.dockAction, dom.feedTray]) node.hidden = true
    return
  }
  const catalog = shape.appearance.catalog.actions
  const awake = shape.sleep === 'awake'
  const hasAnyFood = catalog.some(a => a.pool === 'baifan' || /吃西瓜|吃冰淇淋融化|吃Token/iu.test(a.name))
  dom.dockTalk.hidden = !awake
  dom.dockFeed.hidden = !awake || !hasAnyFood
  if (!awake || !hasAnyFood) dom.feedTray.hidden = true
  dom.feedMealBtn.hidden = selectFeedingActionsForTreat(catalog, 'meal').length === 0
  dom.feedDrinkBtn.hidden = selectFeedingActionsForTreat(catalog, 'drink').length === 0
  dom.feedTokenBtn.hidden = selectFeedingActionsForTreat(catalog, 'token').length === 0
  dom.dockSleep.hidden = !catalog.some(a => a.pool === 'sleep')
  const sleepLabel = awake ? '睡觉' : '起来'
  dom.dockSleep.textContent = sleepLabel
  dom.dockSleep.setAttribute('aria-label', sleepLabel)
  dom.dockAction.hidden = !awake || !catalog.some(
    a => a.role === 'action' && a.pool !== 'sleep' && a.pool !== 'drag' && a.pool !== 'move' && a.pool !== 'turn',
  )
  dom.dockDivider.hidden = dom.dockTalk.hidden && dom.dockFeed.hidden && dom.dockSleep.hidden && dom.dockAction.hidden
}

/** 渲染聊天框上方已附加文件条与投喂模式切换按钮。 */
export function renderStagedFilesBar(
  doc: Document,
  dom: PetDocumentDom,
  stagedFiles: readonly File[],
  stagedFileMode: PetDropMode,
): void {
  if (dom.composer.hidden || stagedFiles.length === 0) {
    dom.stagedFilesBar.replaceChildren()
    dom.stagedFilesBar.hidden = true
    dom.plus.classList.remove('has-files')
    return
  }
  dom.plus.classList.add('has-files')
  const chipsRow = el(doc, 'div', {
    className: 'pet-staged-list',
    children: stagedFiles.map((file, index) => el(doc, 'span', {
      className: 'pet-staged-chip',
      children: [
        el(doc, 'span', { className: 'pet-staged-kind', text: isGiftMediaFile(file) ? '媒' : '文' }),
        el(doc, 'span', { className: 'pet-staged-name', text: file.name || `文件 ${String(index + 1)}` }),
        el(doc, 'button', {
          className: 'pet-staged-remove', text: '×', dataset: { petRemoveStaged: String(index) },
          attrs: { type: 'button', 'aria-label': `移除 ${file.name}` },
        }),
      ],
    })),
  })
  const modeRow = el(doc, 'div', {
    className: 'pet-staged-modes',
    children: DROP_MODE_OPTIONS.map(([mode, label]) => el(doc, 'button', {
      className: `pet-staged-mode-btn${stagedFileMode === mode ? ' is-active' : ''}`,
      text: label,
      dataset: { petStagedMode: mode },
      attrs: { type: 'button', 'aria-pressed': String(stagedFileMode === mode) },
    })),
  })
  dom.stagedFilesBar.replaceChildren(chipsRow, modeRow)
  dom.stagedFilesBar.hidden = false
}

/** 渲染发送失败或未确认的快捷聊天消息恢复列表。 */
export function renderFailedInputsList(
  doc: Document,
  dom: PetDocumentDom,
  chatInputs: ReadonlyMap<string, ChatInputEntry>,
): void {
  const rows: HTMLElement[] = []
  for (const [requestId, item] of chatInputs) {
    if (!item.failed) continue
    const prefix = item.unconfirmed ? '发送未确认' : '发送失败'
    const preview = item.text.slice(0, 40)
    rows.push(el(doc, 'div', {
      children: [
        el(doc, 'button', {
          text: `${prefix}，恢复：${preview}`, dataset: { petRecoverInput: requestId }, attrs: { type: 'button' },
        }),
        el(doc, 'button', {
          text: '移除', dataset: { petRemoveInput: requestId },
          attrs: { type: 'button', 'aria-label': `移除${prefix}的消息：${preview}` },
        }),
      ],
    }))
  }
  dom.failedInputs.replaceChildren(...rows)
  dom.failedInputs.hidden = dom.failedInputs.childElementCount === 0
  dom.chat.setAttribute('aria-label', dom.failedInputs.hidden ? '聊天' : '聊天，有待处理的消息')
}

/** 同步悬停状态胶囊与 Skydive 语音接管休眠状态指示芯片的可见性。 */
export function syncStatusPillView(dom: PetDocumentDom, container: HTMLElement, state: PetDocumentState): void {
  const shape = state.current
  const skydiveActive = !state.disposed && state.skydivePassive
    && !container.hidden && container.dataset.panicHidden !== 'true'
  dom.skydiveChip.hidden = !skydiveActive
  if (skydiveActive) container.dataset.petSkydivePassive = 'true'
  else delete container.dataset.petSkydivePassive
  const parts = [state.companionState?.activity?.trim(), state.companionState?.moodLabel?.trim()]
    .filter((entry): entry is string => entry !== undefined && entry.length > 0)
  const canShow = !skydiveActive && !state.disposed && state.hoverPillVisible && !dom.status.classList.contains('is-on')
    && shape !== undefined && !shape.disposed && shape.sleep === 'awake'
    && !container.hidden && container.dataset.panicHidden !== 'true' && parts.length > 0
  dom.statusPill.hidden = !canShow
  dom.statusPill.textContent = canShow ? parts.join(' · ') : ''
}

/** 同步无口型动作形象在说话时显示的声波角标。 */
export function syncSpeakingBadgeView(dom: PetDocumentDom, shape: Shape | undefined, current: Shape | undefined): void {
  const active = shape !== undefined && shape === current
    && shape.element.dataset.speakingFallback === 'true' && !dom.status.classList.contains('is-on')
  dom.speakingBadge.hidden = !active
  dom.speakingBadge.classList.toggle('is-active', active)
}

/** 抚摸爱心与星光粒子管理句柄。 */
export interface PetHeartPulseManager { spawn(clientX: number, clientY: number): void; clear(): void }

/** 创建抚摸互动时的爱心/星光粒子爆发管理器。 */
export function createHeartPulseManager(
  doc: Document,
  container: HTMLElement,
  body: HTMLElement,
  getNormalWindow: () => { width: number; height: number },
  isDisposed: () => boolean,
): PetHeartPulseManager {
  const heartPulseTimers = new Set<ReturnType<typeof setTimeout>>()
  const clear = (): void => {
    for (const timer of heartPulseTimers) clearTimeout(timer)
    heartPulseTimers.clear()
    for (const pulse of container.querySelectorAll('[data-pet-heart-pulse]')) pulse.remove()
  }
  const spawn = (clientX: number, clientY: number): void => {
    if (isDisposed()) return
    const bodyRect = body.getBoundingClientRect()
    const normalWindow = getNormalWindow()
    const originX = clientX > 0 ? clientX : (bodyRect.width > 0 ? bodyRect.left + bodyRect.width / 2 : normalWindow.width / 2)
    const originY = clientY > 0 ? clientY : (bodyRect.height > 0 ? bodyRect.top + bodyRect.height * 0.28 : normalWindow.height * 0.3)
    const burst = el(doc, 'div', {
      className: 'pet-heart-burst', dataset: { petHeartPulse: '' }, attrs: { 'aria-hidden': 'true' },
      children: [HEART_PULSE_PATH, HEART_PULSE_PATH, SPARKLE_PULSE_PATH].map(d =>
        el(doc, 'span', { className: 'pet-heart-item', children: [createPulseSvg(doc, d)] })),
    })
    burst.style.left = `${String(Math.round(originX))}px`
    burst.style.top = `${String(Math.round(originY))}px`
    container.append(burst)
    const timer = setTimeout(() => { heartPulseTimers.delete(timer); burst.remove() }, 950)
    heartPulseTimers.add(timer)
  }
  return { spawn, clear }
}

/** 音频控制器所需宿主依赖。 */
export interface PetAudioHost {
  readonly view: Window & typeof globalThis
  readonly document: Document
  readonly container: HTMLElement
  readonly state: PetDocumentState
  readonly isSpeakingHold: () => boolean
  readonly getAffectSnapshot: () => { affection: number; sleepiness: number; phase: PetAffectPhase }
}

/** 桌宠文档声音与语音包控制器接口。 */
export interface PetAudioController {
  readonly playClickSound: () => boolean
  readonly playVoice: (kind: PetVoiceClipKind) => boolean
  readonly stopVoice: () => void
  readonly maybePlayWorkDoneVoice: () => void
  readonly suppressDoneVoiceOnChatReply: () => void
  readonly playBubbleSpeechSfx: (text: string) => void
  readonly stopBubbleSpeechSfx: (fadeMs?: number) => void
  readonly unlockAudioOnGesture: () => void
  readonly playTactileSound: (kind: PetTactileSoundKind) => void
  readonly dispose: () => void
}

/** 创建桌宠 Web Audio 触觉声效、离线语音包与气泡语音音效控制器。 */
export function createPetAudioController(host: PetAudioHost): PetAudioController {
  const { view, document: doc, container, state, isSpeakingHold, getAffectSnapshot } = host
  let audioCtx: AudioContext | undefined
  let chatReplyDoneVoiceSuppressUntil = 0
  let lastVoicePackPlay: { kind: PetVoiceClipKind; at: number } | undefined

  const canPlayTactileSound = (): boolean => (
    !state.disposed && state.current?.behavior.switches.clickSound !== false
    && !isCompanionSilent(state.companionState) && state.companionState?.fullscreenSuppressed !== true
    && !container.hidden && !doc.hidden && container.dataset.panicHidden !== 'true'
  )
  const voiceIdleClear = (): boolean => (
    canPlayTactileSound() && state.current !== undefined && !state.current.callSpeaking
    && !state.callRequested && state.companionState?.voiceCallActive !== true
    && !state.dockPttActive && !state.chipPttCapturing && !isSpeakingHold()
  )
  const clickSfx = createWebPetVoicePackPlayer({ canPlay: voiceIdleClear })
  const rawVoicePack = createPetVoicePackPlayer({ canPlay: voiceIdleClear })
  const speechSfx = createPetSpeechSfxPlayer({
    getAudioContext: () => resolveAudioContext(),
    canPlay: () => voiceIdleClear() && state.current?.sleep === 'awake' && state.statusCaption === undefined,
    voiceProfile: 'off',
  })

  const playVoice = (kind: PetVoiceClipKind): boolean => {
    const played = rawVoicePack.play(kind)
    if (played) lastVoicePackPlay = { kind, at: Date.now() }
    return played
  }
  const stopVoice = (): void => { lastVoicePackPlay = undefined; rawVoicePack.stop(); clickSfx.stop() }

  const resolveAudioContext = (): AudioContext | undefined => {
    try {
      const AudioCtor: (new () => AudioContext) | undefined = typeof view.AudioContext === 'function'
        ? view.AudioContext
        : (Reflect.get(view, 'webkitAudioContext') as (new () => AudioContext) | undefined)
      if (typeof AudioCtor !== 'function') return undefined
      audioCtx ??= new AudioCtor()
      return audioCtx
    } catch (error: unknown) {
      if (error instanceof ReferenceError) throw error
      console.warn('pet audio: AudioContext unavailable', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
      return undefined
    }
  }

  const scheduleShatterThud = (ctx: AudioContext): void => {
    const t0 = ctx.currentTime
    const gain = ctx.createGain()
    gain.connect(ctx.destination)
    const osc = ctx.createOscillator()
    osc.type = 'triangle'
    osc.frequency.setValueAtTime(140, t0)
    osc.frequency.exponentialRampToValueAtTime(48, t0 + 0.14)
    gain.gain.setValueAtTime(0.001, t0)
    gain.gain.linearRampToValueAtTime(0.08, t0 + 0.008)
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.18)
    osc.connect(gain); osc.start(t0); osc.stop(t0 + 0.19)
  }

  return {
    playClickSound: () => clickSfx.play('tap'),
    playVoice,
    stopVoice,
    maybePlayWorkDoneVoice: () => {
      if (Date.now() >= chatReplyDoneVoiceSuppressUntil && !state.voiceTranscriptPending && state.chatInputs.size === 0) {
        playVoice('done')
      }
    },
    suppressDoneVoiceOnChatReply: () => {
      chatReplyDoneVoiceSuppressUntil = Date.now() + 4_000
      if (lastVoicePackPlay?.kind === 'done' && Date.now() - lastVoicePackPlay.at < 2_500) stopVoice()
    },
    playBubbleSpeechSfx: (text: string) => {
      const mood = state.companionState?.mood
      const snap = getAffectSnapshot()
      speechSfx.play(text, {
        valence: mood !== undefined ? (mood.warmth + mood.calm) / 2 : snap.affection,
        energy: mood?.energy, warmth: mood?.warmth, anger: state.companionState?.anger,
        sleepiness: state.companionState?.vitals?.sleepiness ?? snap.sleepiness,
        resting: state.companionState?.resting, chatAffect: state.lastChatAffectMood, affectPhase: snap.phase,
      })
    },
    stopBubbleSpeechSfx: (fadeMs?: number) => { speechSfx.stop(fadeMs) },
    unlockAudioOnGesture: () => {
      if (!canPlayTactileSound()) return
      const ctx = resolveAudioContext()
      if (ctx?.state === 'suspended' && typeof ctx.resume === 'function') {
        runPetClientBestEffort('audio-unlock', () => {
          void ctx.resume().catch((error: unknown) => { reportPetClientFallback('audio-unlock-async', error) })
        })
      }
    },
    playTactileSound: (kind: PetTactileSoundKind) => {
      if (!voiceIdleClear() || kind !== 'shatter') return
      runPetClientBestEffort('tactile-audio', () => {
        const ctx = resolveAudioContext()
        if (ctx === undefined) return
        if (ctx.state === 'running') { scheduleShatterThud(ctx); return }
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          const triggeredAt = Date.now()
          void ctx.resume().then(() => {
            if (!state.disposed && voiceIdleClear() && ctx.state === 'running' && Date.now() - triggeredAt < 120) {
              runPetClientBestEffort('tactile-audio-resumed', () => { scheduleShatterThud(ctx) })
            }
          }, (error: unknown) => { reportPetClientFallback('tactile-audio-resume', error) })
        }
      })
    },
    dispose: () => {
      lastVoicePackPlay = undefined; chatReplyDoneVoiceSuppressUntil = 0
      rawVoicePack.dispose(); clickSfx.dispose(); speechSfx.dispose()
      if (audioCtx !== undefined) {
        const ctxToClose = audioCtx
        audioCtx = undefined
        runPetClientBestEffort('audio-context-close', () => {
          void ctxToClose.close().catch((error: unknown) => { reportPetClientFallback('audio-context-close-async', error) })
        })
      }
    },
  }
}
