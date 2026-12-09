/**
 * DOM tree construction, localized presentation helpers, heart-pulse FX, and
 * Web Audio / voice-pack / speech-SFX controllers extracted from `pet-document.ts`.
 */
import type { PetFeedingTreat } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { selectFeedingActionsForTreat } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'
import type { PetAffectPhase } from './pet-affect.ts'
import { isGiftMediaFile, type PetDropMode } from './pet-drop-files.ts'
import { createPetSpeechSfxPlayer } from './pet-speech-sfx.ts'
import { createPetVoicePackPlayer, type PetVoiceClipKind } from './pet-voice-pack.ts'
import {
  createIconSvg,
  createPulseSvg,
  isCompanionSilent,
  type ChatInputEntry,
  type PetDocumentDom,
  type PetDocumentState,
  type PetTactileSoundKind,
  type Shape,
} from './pet-document-types.ts'

const HEART_PULSE_PATH = 'M12 20.6l-1.4-1.27C5.6 14.8 2.4 11.9 2.4 8.35 2.4 5.45 4.68 3.2 7.55 3.2c1.63 0 3.2.76 4.45 1.98 1.25-1.22 2.82-1.98 4.45-1.98 2.87 0 5.15 2.25 5.15 5.15 0 3.55-3.2 6.45-8.2 10.98z'
const SPARKLE_PULSE_PATH = 'M12 2.5l2.1 5.4 5.4 2.1-5.4 2.1-2.1 5.4-2.1-5.4-5.4-2.1 5.4-2.1z'

/**
 * 更新通话面板中麦克风静音按钮的图标、样式与无障碍属性。
 * @param doc - 所属 DOM 文档。
 * @param mute - 静音按钮元素。
 * @param muted - 当前是否处于静音态。
 */
export function presentMuteButton(doc: Document, mute: HTMLButtonElement, muted: boolean): void {
  const label = muted ? '取消麦克风静音' : '将麦克风静音'
  mute.classList.toggle('is-active', muted)
  mute.setAttribute('aria-pressed', String(muted))
  mute.setAttribute('aria-label', label)
  mute.title = label
  mute.replaceChildren(createIconSvg(doc, muted
    ? 'M5 5l14 14m-5-9V5a2 2 0 0 0-4 0m6 8a4 4 0 0 1-1 2m-7-5v2a4 4 0 0 0 6 3m-2 2v3m-3 0h6'
    : 'M10 5a2 2 0 0 1 4 0v7a2 2 0 0 1-4 0zM7 11v1a5 5 0 0 0 10 0v-1m-5 6v3m-3 0h6'))
}

/**
 * 构建桌宠文档的全部核心 DOM 骨架（锚点、舞台、工具条、小食盘、输入栈、通话栏与拖放浮层）。
 * @param doc - 所属 DOM 文档。
 * @param view - 所属窗口视图。
 * @param resolvePetName - 获取当前桌宠显示名。
 * @returns 构建完成的 DOM 节点映射。
 */
export function createPetDomTree(
  doc: Document,
  view: Window & typeof globalThis,
  resolvePetName: () => string,
): PetDocumentDom {
  const rigLayer = doc.createElement('div')
  rigLayer.className = 'pet-rig'
  rigLayer.dataset.petRig = ''

  const stage = doc.createElement('div')
  stage.className = 'pet-stage'
  rigLayer.append(stage)

  const body = doc.createElement('div')
  body.className = 'pet-body'
  body.dataset.petBody = ''
  body.setAttribute('aria-label', '拖动桌宠')

  const status = doc.createElement('div')
  status.className = 'pet-bubble'
  status.setAttribute('role', 'status')

  const dock = doc.createElement('div')
  dock.className = 'pet-dock'
  dock.dataset.petDock = ''

  const chat = doc.createElement('button')
  chat.type = 'button'
  chat.className = 'pet-icon'
  chat.dataset.petChat = ''
  chat.setAttribute('aria-label', '聊天')
  chat.append(createIconSvg(
    doc,
    'M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18.5z M8 16l1-4 6.5-6.5a1.4 1.4 0 0 1 2 2L11 14z',
  ))

  const call = doc.createElement('button')
  call.type = 'button'
  call.className = 'pet-icon'
  call.dataset.petCall = ''
  call.setAttribute('aria-label', '语音通话')
  call.title = '点击开始/结束语音通话，长按按住说话（全局语音快捷键可在设置中配置）'
  call.append(createIconSvg(doc, 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4'))

  const dockTalk = doc.createElement('button')
  dockTalk.type = 'button'
  dockTalk.className = 'pet-dock-chip'
  dockTalk.dataset.petDockTalk = ''
  dockTalk.hidden = true
  dockTalk.setAttribute('aria-label', '聊一句')
  dockTalk.textContent = '聊一句'

  const dockFeed = doc.createElement('button')
  dockFeed.type = 'button'
  dockFeed.className = 'pet-dock-chip'
  dockFeed.dataset.petDockFeed = ''
  dockFeed.hidden = true
  dockFeed.setAttribute('aria-label', '喂食')
  dockFeed.textContent = '喂食'

  const dockSleep = doc.createElement('button')
  dockSleep.type = 'button'
  dockSleep.className = 'pet-dock-chip'
  dockSleep.dataset.petDockSleep = ''
  dockSleep.hidden = true
  dockSleep.setAttribute('aria-label', '睡觉')
  dockSleep.textContent = '睡觉'

  const dockAction = doc.createElement('button')
  dockAction.type = 'button'
  dockAction.className = 'pet-dock-chip'
  dockAction.dataset.petDockAction = ''
  dockAction.hidden = true
  dockAction.setAttribute('aria-label', '换动作')
  dockAction.textContent = '换动作'

  dock.append(chat, call, dockTalk, dockFeed, dockSleep, dockAction)

  const feedTray = doc.createElement('div')
  feedTray.className = 'pet-feed-tray'
  feedTray.dataset.petFeedTray = ''
  feedTray.hidden = true
  feedTray.setAttribute('role', 'group')
  feedTray.setAttribute('aria-label', '投喂小食盘')

  const makeTreatBtn = (treat: PetFeedingTreat, label: string): HTMLButtonElement => {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'pet-feed-item'
    btn.dataset.petFeedTreat = treat
    btn.textContent = label
    btn.setAttribute('aria-label', `投喂${label}`)
    return btn
  }
  const feedMealBtn = makeTreatBtn('meal', '碗饭')
  const feedDrinkBtn = makeTreatBtn('drink', '冰西瓜')
  const feedTokenBtn = makeTreatBtn('token', 'Token')
  feedTray.append(feedMealBtn, feedDrinkBtn, feedTokenBtn)

  const composer = doc.createElement('form')
  composer.className = 'pet-composer'
  composer.dataset.petComposer = ''
  composer.hidden = true

  const plus = doc.createElement('button')
  plus.type = 'button'
  plus.className = 'pet-plus'
  plus.dataset.petAttach = ''
  plus.setAttribute('aria-label', '附加文件或图片')
  plus.title = '附加文件或图片一起问桌宠'
  plus.textContent = '+'

  const filePicker = doc.createElement('input')
  filePicker.type = 'file'
  filePicker.multiple = true
  filePicker.hidden = true
  filePicker.dataset.petFileInput = ''

  const input = doc.createElement('input')
  input.dataset.petInput = ''
  input.maxLength = 4096
  input.placeholder = '说点什么，或点 + 附带文件一起聊…'
  input.setAttribute('aria-label', '开始新聊天')

  const send = doc.createElement('button')
  send.type = 'submit'
  send.className = 'pet-send'
  send.setAttribute('aria-label', '发送')
  send.textContent = '↑'
  composer.append(plus, filePicker, input, send)

  const composerStack = doc.createElement('div')
  composerStack.className = 'pet-composer-stack'

  const chatLog = doc.createElement('div')
  chatLog.className = 'pet-chat-log'
  chatLog.dataset.petChatLog = ''
  chatLog.hidden = true
  chatLog.setAttribute('aria-label', '最近桌边对话')

  const stagedFilesBar = doc.createElement('div')
  stagedFilesBar.className = 'pet-staged-files'
  stagedFilesBar.dataset.petStagedFiles = ''
  stagedFilesBar.hidden = true
  stagedFilesBar.setAttribute('aria-label', '已附加的文件')

  const statusPill = doc.createElement('div')
  statusPill.className = 'pet-status-pill'
  statusPill.dataset.petStatusPill = ''
  statusPill.hidden = true
  statusPill.setAttribute('aria-hidden', 'true')

  const failedInputs = doc.createElement('div')
  failedInputs.className = 'pet-failed-inputs'
  failedInputs.dataset.petFailedInputs = ''
  failedInputs.hidden = true
  failedInputs.setAttribute('aria-label', '待处理的消息')

  composerStack.append(chatLog, stagedFilesBar, composer, failedInputs)

  const callPanel = doc.createElement('div')
  callPanel.className = 'pet-call-panel'
  callPanel.dataset.petCallPanel = ''
  callPanel.hidden = true

  const mute = doc.createElement('button')
  mute.type = 'button'
  mute.className = 'pet-icon'
  mute.dataset.petMute = ''
  presentMuteButton(doc, mute, false)

  const interrupt = doc.createElement('button')
  interrupt.type = 'button'
  interrupt.className = 'pet-icon'
  interrupt.dataset.petInterrupt = ''
  interrupt.setAttribute('aria-label', '打断当前语音')
  interrupt.title = '打断当前语音'
  interrupt.append(createIconSvg(doc, 'M7 7h10v10H7z'))

  const callState = doc.createElement('span')
  callState.className = 'pet-call-state'
  callState.dataset.petCallState = ''

  const hangup = doc.createElement('button')
  hangup.type = 'button'
  hangup.className = 'pet-icon pet-hangup'
  hangup.dataset.petHangup = ''
  hangup.setAttribute('aria-label', '挂断通话')
  hangup.title = '挂断通话'
  hangup.append(createIconSvg(doc, 'M3 15v-2a2 2 0 0 1 1-2c5-3 11-3 16 0a2 2 0 0 1 1 2v2h-5v-3a12 12 0 0 0-8 0v3z'))

  callPanel.append(mute, interrupt, callState, hangup)

  const menu = doc.createElement('details')
  menu.className = 'pet-menu'
  const summary = doc.createElement('summary')
  summary.textContent = '动作'
  const actions = doc.createElement('div')
  actions.className = 'pet-actions'
  menu.append(summary, actions)

  const stop = doc.createElement('button')
  stop.type = 'button'
  stop.textContent = '停止动作'
  stop.dataset.petStop = ''

  const hide = doc.createElement('button')
  hide.type = 'button'
  hide.textContent = '隐藏'
  hide.dataset.petHide = ''

  const anchor = doc.createElement('div')
  anchor.className = 'pet-anchor'
  anchor.dataset.petAnchor = ''

  const speakingBadge = doc.createElement('div')
  speakingBadge.className = 'pet-speaking-badge'
  speakingBadge.dataset.petSpeakingBadge = ''
  speakingBadge.setAttribute('aria-hidden', 'true')
  speakingBadge.hidden = true
  for (let index = 0; index < 3; index++) speakingBadge.append(doc.createElement('span'))

  const dropOverlay = doc.createElement('div')
  dropOverlay.className = 'pet-drop-overlay'
  dropOverlay.dataset.petDropOverlay = ''
  dropOverlay.hidden = true

  const dropBadge = doc.createElement('span')
  dropBadge.className = 'pet-drop-badge'
  dropBadge.textContent = `松手投喂给${resolvePetName()}`

  const dropModes = doc.createElement('div')
  dropModes.className = 'pet-drop-modes'

  const dropAskPill = doc.createElement('span')
  dropAskPill.className = 'pet-drop-mode-pill is-selected'
  dropAskPill.dataset.petDropMode = 'ask'
  dropAskPill.textContent = '即问聊聊'

  const dropKbPill = doc.createElement('span')
  dropKbPill.className = 'pet-drop-mode-pill'
  dropKbPill.dataset.petDropMode = 'kb'
  dropKbPill.textContent = '存入知识库'

  const dropOrganizePill = doc.createElement('span')
  dropOrganizePill.className = 'pet-drop-mode-pill'
  dropOrganizePill.dataset.petDropMode = 'organize'
  dropOrganizePill.textContent = '帮我整理到仓库'

  dropModes.append(dropAskPill, dropKbPill, dropOrganizePill)
  dropOverlay.append(dropBadge, dropModes)

  anchor.style.width = `${view.innerWidth}px`
  anchor.style.height = `${view.innerHeight}px`

  const workRail = doc.createElement('div')
  workRail.className = 'pet-work-rail'
  workRail.dataset.petWorkRail = ''
  workRail.hidden = true
  workRail.setAttribute('aria-label', '进行中的对话任务')

  anchor.append(rigLayer, speakingBadge, statusPill, body, status, workRail, dock, feedTray, composerStack, callPanel, dropOverlay)

  return {
    rigLayer,
    stage,
    body,
    status,
    dock,
    chat,
    call,
    dockTalk,
    dockFeed,
    dockSleep,
    dockAction,
    feedTray,
    feedMealBtn,
    feedDrinkBtn,
    feedTokenBtn,
    composer,
    plus,
    filePicker,
    input,
    send,
    composerStack,
    chatLog,
    stagedFilesBar,
    statusPill,
    failedInputs,
    callPanel,
    mute,
    interrupt,
    callState,
    hangup,
    menu,
    summary,
    actions,
    stop,
    hide,
    anchor,
    speakingBadge,
    dropOverlay,
    dropBadge,
    dropModes,
    dropAskPill,
    dropKbPill,
    dropOrganizePill,
    workRail,
  }
}

/**
 * 依据当前形象的动作目录与睡眠状态同步悬停 Dock 快捷按钮与投喂小食盘显隐。
 * @param dom - 桌宠 DOM 集合。
 * @param shape - 当前激活形象或 undefined。
 */
export function syncDockQuickButtonsView(dom: PetDocumentDom, shape: Shape | undefined): void {
  if (shape === undefined || shape.disposed) {
    dom.dockTalk.hidden = true
    dom.dockFeed.hidden = true
    dom.dockSleep.hidden = true
    dom.dockAction.hidden = true
    dom.feedTray.hidden = true
    return
  }
  const catalog = shape.appearance.catalog.actions
  const awake = shape.sleep === 'awake'
  dom.dockTalk.hidden = !awake
  const hasAnyFood = catalog.some(action => action.pool === 'baifan' || /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name))
  dom.dockFeed.hidden = !awake || !hasAnyFood
  if (!awake || !hasAnyFood) dom.feedTray.hidden = true
  dom.feedMealBtn.hidden = selectFeedingActionsForTreat(catalog, 'meal').length === 0
  dom.feedDrinkBtn.hidden = selectFeedingActionsForTreat(catalog, 'drink').length === 0
  dom.feedTokenBtn.hidden = selectFeedingActionsForTreat(catalog, 'token').length === 0
  const hasSleep = catalog.some(action => action.pool === 'sleep')
  dom.dockSleep.hidden = !hasSleep
  const sleepLabel = awake ? '睡觉' : '起来'
  dom.dockSleep.textContent = sleepLabel
  dom.dockSleep.setAttribute('aria-label', sleepLabel)
  dom.dockAction.hidden = !awake || !catalog.some(
    action => action.role === 'action' && action.pool !== 'sleep' && action.pool !== 'drag'
      && action.pool !== 'move' && action.pool !== 'turn',
  )
}

/**
 * 渲染聊天框上方已附加文件条与投喂模式切换按钮。
 * @param doc - 所属 DOM 文档。
 * @param dom - 桌宠 DOM 集合。
 * @param stagedFiles - 当前暂存文件列表。
 * @param stagedFileMode - 当前投喂模式。
 */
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
  const chipsRow = doc.createElement('div')
  chipsRow.className = 'pet-staged-list'
  for (const [index, file] of stagedFiles.entries()) {
    const chip = doc.createElement('span')
    chip.className = 'pet-staged-chip'
    const badge = doc.createElement('span')
    badge.className = 'pet-staged-kind'
    badge.textContent = isGiftMediaFile(file) ? '媒' : '文'
    const name = doc.createElement('span')
    name.className = 'pet-staged-name'
    name.textContent = file.name || `文件 ${String(index + 1)}`
    const removeBtn = doc.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'pet-staged-remove'
    removeBtn.dataset.petRemoveStaged = String(index)
    removeBtn.setAttribute('aria-label', `移除 ${file.name}`)
    removeBtn.textContent = '×'
    chip.append(badge, name, removeBtn)
    chipsRow.append(chip)
  }
  const modeRow = doc.createElement('div')
  modeRow.className = 'pet-staged-modes'
  const makeModeBtn = (mode: PetDropMode, label: string): HTMLButtonElement => {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'pet-staged-mode-btn'
    btn.classList.toggle('is-active', stagedFileMode === mode)
    btn.dataset.petStagedMode = mode
    btn.setAttribute('aria-pressed', String(stagedFileMode === mode))
    btn.textContent = label
    return btn
  }
  modeRow.append(makeModeBtn('ask', '即问聊聊'), makeModeBtn('kb', '存入知识库'), makeModeBtn('organize', '帮我整理到仓库'))
  dom.stagedFilesBar.replaceChildren(chipsRow, modeRow)
  dom.stagedFilesBar.hidden = false
}

/**
 * 渲染发送失败或未确认的快捷聊天消息恢复列表。
 * @param doc - 所属 DOM 文档。
 * @param dom - 桌宠 DOM 集合。
 * @param chatInputs - 聊天发送跟踪映射。
 */
export function renderFailedInputsList(
  doc: Document,
  dom: PetDocumentDom,
  chatInputs: ReadonlyMap<string, ChatInputEntry>,
): void {
  dom.failedInputs.replaceChildren(...Array.from(chatInputs, ([requestId, item]) => {
    if (!item.failed) return []
    const button = doc.createElement('button')
    button.type = 'button'
    button.dataset.petRecoverInput = requestId
    button.textContent = `${item.unconfirmed ? '发送未确认' : '发送失败'}，恢复：${item.text.slice(0, 40)}`
    const remove = doc.createElement('button')
    remove.type = 'button'
    remove.dataset.petRemoveInput = requestId
    remove.textContent = '移除'
    remove.setAttribute('aria-label', `移除${item.unconfirmed ? '发送未确认' : '发送失败'}的消息：${item.text.slice(0, 40)}`)
    const row = doc.createElement('div')
    row.append(button, remove)
    return [row]
  }).flat())
  dom.failedInputs.hidden = dom.failedInputs.childElementCount === 0
  dom.chat.setAttribute('aria-label', dom.failedInputs.hidden ? '聊天' : '聊天，有待处理的消息')
}

/**
 * 同步悬停状态胶囊的可见性与展示文本。
 * @param dom - 桌宠 DOM 集合。
 * @param container - 文档根容器。
 * @param state - 桌宠文档共享状态。
 */
export function syncStatusPillView(dom: PetDocumentDom, container: HTMLElement, state: PetDocumentState): void {
  const shape = state.current
  const activity = state.companionState?.activity?.trim()
  const moodLabel = state.companionState?.moodLabel?.trim()
  const parts = [activity, moodLabel].filter((entry): entry is string => entry !== undefined && entry.length > 0)
  const canShow = !state.disposed
    && state.hoverPillVisible
    && !dom.status.classList.contains('is-on')
    && shape !== undefined
    && !shape.disposed
    && shape.sleep === 'awake'
    && !container.hidden
    && container.dataset.panicHidden !== 'true'
    && parts.length > 0
  if (!canShow) {
    dom.statusPill.hidden = true
    dom.statusPill.textContent = ''
    return
  }
  dom.statusPill.textContent = parts.join(' · ')
  dom.statusPill.hidden = false
}

/**
 * 同步无口型动作形象在说话时显示的声波角标。
 * @param dom - 桌宠 DOM 集合。
 * @param shape - 目标形象句柄。
 * @param current - 当前激活形象句柄。
 */
export function syncSpeakingBadgeView(dom: PetDocumentDom, shape: Shape | undefined, current: Shape | undefined): void {
  const active = shape !== undefined
    && shape === current
    && shape.element.dataset.speakingFallback === 'true'
    && !dom.status.classList.contains('is-on')
  dom.speakingBadge.hidden = !active
  dom.speakingBadge.classList.toggle('is-active', active)
}

/** 抚摸爱心与星光粒子管理句柄。 */
export interface PetHeartPulseManager {
  spawn(clientX: number, clientY: number): void
  clear(): void
}

/**
 * 创建抚摸互动时的爱心/星光粒子爆发管理器，并在卸载时统一回收计时器与 DOM。
 * @param doc - 所属 DOM 文档。
 * @param container - 文档根容器。
 * @param body - 宠物身体交互层。
 * @param getNormalWindow - 获取逻辑窗口尺寸。
 * @param isDisposed - 判断文档是否已销毁。
 * @returns 爱心粒子管理器。
 */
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
    const burst = doc.createElement('div')
    burst.className = 'pet-heart-burst'
    burst.dataset.petHeartPulse = ''
    burst.setAttribute('aria-hidden', 'true')
    burst.style.left = `${String(Math.round(originX))}px`
    burst.style.top = `${String(Math.round(originY))}px`
    for (const d of [HEART_PULSE_PATH, HEART_PULSE_PATH, SPARKLE_PULSE_PATH]) {
      const node = doc.createElement('span')
      node.className = 'pet-heart-item'
      node.append(createPulseSvg(doc, d))
      burst.append(node)
    }
    container.append(burst)
    const timer = setTimeout(() => {
      heartPulseTimers.delete(timer)
      burst.remove()
    }, 950)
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

/**
 * 创建桌宠 Web Audio 触觉声效、离线语音包与气泡语音音效控制器。
 * @param host - 音频宿主上下文。
 * @returns 统一的音频控制器句柄。
 */
export function createPetAudioController(host: PetAudioHost): PetAudioController {
  const { view, document: doc, container, state, isSpeakingHold, getAffectSnapshot } = host
  let audioCtx: AudioContext | undefined
  let chatReplyDoneVoiceSuppressUntil = 0
  let lastVoicePackPlay: { kind: PetVoiceClipKind; at: number } | undefined

  const canPlayTactileSound = (): boolean => (
    !state.disposed
    && state.current?.behavior.switches.clickSound !== false
    && !isCompanionSilent(state.companionState)
    && state.companionState?.fullscreenSuppressed !== true
    && !container.hidden
    && !doc.hidden
    && container.dataset.panicHidden !== 'true'
  )

  const canPlayVoicePack = (): boolean => (
    canPlayTactileSound()
    && state.current !== undefined
    && !state.current.callSpeaking
    && !state.callRequested
    && !state.dockPttActive
    && !state.chipPttCapturing
    && !isSpeakingHold()
  )

  const rawVoicePack = createPetVoicePackPlayer({
    canPlay: canPlayVoicePack,
  })

  const playVoice = (kind: PetVoiceClipKind): boolean => {
    const played = rawVoicePack.play(kind)
    if (played) lastVoicePackPlay = { kind, at: Date.now() }
    return played
  }

  const stopVoice = (): void => {
    lastVoicePackPlay = undefined
    rawVoicePack.stop()
  }

  const resolveAudioContext = (): AudioContext | undefined => {
    try {
      const AudioCtor: (new () => AudioContext) | undefined =
        typeof view.AudioContext === 'function'
          ? view.AudioContext
          : (Reflect.get(view, 'webkitAudioContext') as (new () => AudioContext) | undefined)
      if (typeof AudioCtor !== 'function') return undefined
      audioCtx ??= new AudioCtor()
      return audioCtx
    } catch {
      return undefined
    }
  }

  const scheduleTactileSound = (ctx: AudioContext, kind: PetTactileSoundKind): void => {
    // 禁用摸头/喂食/挠痒的合成水波扫频音，仅保留真实离线语音包与轻微重击拍屏声。
    if (kind !== 'shatter') return
    const t0 = ctx.currentTime
    const gain = ctx.createGain()
    gain.connect(ctx.destination)
    const thudOsc = ctx.createOscillator()
    thudOsc.type = 'triangle'
    thudOsc.frequency.setValueAtTime(140, t0)
    thudOsc.frequency.exponentialRampToValueAtTime(48, t0 + 0.14)
    gain.gain.setValueAtTime(0.001, t0)
    gain.gain.linearRampToValueAtTime(0.08, t0 + 0.008)
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.18)
    thudOsc.connect(gain)
    thudOsc.start(t0)
    thudOsc.stop(t0 + 0.19)
  }

  const canPlaySpeechSfx = (): boolean => (
    canPlayTactileSound()
    && state.current !== undefined
    && state.current.sleep === 'awake'
    && !state.current.callSpeaking
    && !isSpeakingHold()
    && !state.callRequested
    && !state.dockPttActive
    && !state.chipPttCapturing
    && state.statusCaption === undefined
  )

  const speechSfx = createPetSpeechSfxPlayer({
    getAudioContext: () => resolveAudioContext(),
    canPlay: canPlaySpeechSfx,
    voiceProfile: 'off',
  })

  const playBubbleSpeechSfx = (text: string): void => {
    const mood = state.companionState?.mood
    const snap = getAffectSnapshot()
    speechSfx.play(text, {
      valence: mood !== undefined ? (mood.warmth + mood.calm) / 2 : snap.affection,
      energy: mood?.energy,
      warmth: mood?.warmth,
      anger: state.companionState?.anger,
      sleepiness: state.companionState?.vitals?.sleepiness ?? snap.sleepiness,
      resting: state.companionState?.resting,
      chatAffect: state.lastChatAffectMood,
      affectPhase: snap.phase,
    })
  }

  const stopBubbleSpeechSfx = (fadeMs?: number): void => {
    speechSfx.stop(fadeMs)
  }

  const unlockAudioOnGesture = (): void => {
    if (!canPlayTactileSound()) return
    const ctx = resolveAudioContext()
    if (ctx === undefined || ctx.state === 'running') return
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      try {
        void ctx.resume().catch(() => {})
      } catch { /* Web Audio 不可用或受限时静默降级。 */ }
    }
  }

  const playTactileSound = (kind: PetTactileSoundKind): void => {
    if (!canPlayTactileSound()) return
    try {
      const ctx = resolveAudioContext()
      if (ctx === undefined) return
      if (ctx.state === 'running') {
        scheduleTactileSound(ctx, kind)
        return
      }
      if (kind === 'purr') return
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const triggeredAt = Date.now()
        void ctx.resume().then(() => {
          if (state.disposed || !canPlayTactileSound() || ctx.state !== 'running' || Date.now() - triggeredAt >= 120) return
          try {
            scheduleTactileSound(ctx, kind)
          } catch { /* Web Audio 不可用或受限时静默降级。 */ }
        }, () => {})
      }
    } catch { /* Web Audio 不可用或受限时静默降级。 */ }
  }

  const maybePlayWorkDoneVoice = (): void => {
    if (Date.now() >= chatReplyDoneVoiceSuppressUntil && !state.voiceTranscriptPending && state.chatInputs.size === 0) {
      playVoice('done')
    }
  }

  const suppressDoneVoiceOnChatReply = (): void => {
    chatReplyDoneVoiceSuppressUntil = Date.now() + 4_000
    if (lastVoicePackPlay?.kind === 'done' && Date.now() - lastVoicePackPlay.at < 2_500) {
      stopVoice()
    }
  }

  const dispose = (): void => {
    lastVoicePackPlay = undefined
    chatReplyDoneVoiceSuppressUntil = 0
    rawVoicePack.dispose()
    speechSfx.dispose()
    if (audioCtx !== undefined) {
      try {
        void audioCtx.close().catch(() => {})
      } catch (_ctxErr) { /* Ignore AudioContext teardown error. */ }
      audioCtx = undefined
    }
  }

  return {
    playVoice,
    stopVoice,
    maybePlayWorkDoneVoice,
    suppressDoneVoiceOnChatReply,
    playBubbleSpeechSfx,
    stopBubbleSpeechSfx,
    unlockAudioOnGesture,
    playTactileSound,
    dispose,
  }
}
