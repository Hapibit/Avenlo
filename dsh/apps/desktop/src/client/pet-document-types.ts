/**
 * Shared types, constants, state containers, and pure helpers extracted from `pet-document.ts`.
 */
import type { createPetPlayer, PetPlayer } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/player.ts'
import type { PetActionMeta, PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import type {
  PetChatAffectMood,
  PetDesktopAppearance,
  PetDesktopCommand,
  PetDesktopDisplay,
  PetGestureKind,
  PetRendererIdentity,
  PetTodoItem,
  PetWorkSessionItem,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetDropMode } from './pet-drop-files.ts'
import type { PetCoDrivePhase } from './pet-behavior-brain.ts'
import type { Behavior, Motion } from './pet-motion-runner.ts'
import type { ScorePopupMount } from './pet-motion/index.ts'
import type { PetTodoPanel } from './pet-todo.ts'

/** R2 高风险操作确认卡片载荷（仅驻留内存，不落盘）。 */
export interface PetR2ConfirmPayload {
  readonly token: string
  readonly eventId?: string
  readonly sessionId: string
  readonly actionSummary: string
  readonly targetLabel: string
  readonly detail?: string
  readonly previewDataUrl?: string
  readonly approveOnceLabel?: string
  readonly approveSessionLabel?: string
  readonly denyLabel?: string
}

/** 主进程经 `PET_IPC.message` 推送的协同操作与 R2 确认消息。 */
export type DesktopPetHudMessage =
  | {
    readonly type: 'co-drive'
    readonly generation: number
    readonly active: boolean
    readonly phase: PetCoDrivePhase
    readonly nx?: number
    readonly ny?: number
    readonly label?: string
    readonly reason?: string
  }
  | {
    readonly type: 'r2-confirm'
    readonly generation: number
    readonly payload: PetR2ConfirmPayload | null
  }

/** 文档内的媒体超时与可替换播放器；不改变 Host 或原生桥接口。 */
export interface PetDocumentOptions {
  loadTimeoutMs: number
  createPlayer?: typeof createPetPlayer
}

/** 桌宠当前展示的工作状态枚举。 */
export type WorkState = 'idle' | 'thinking' | 'working' | 'result' | 'waiting' | 'success' | 'error'

/** 桌宠触觉与互动音效种类。 */
export type PetTactileSoundKind = 'pat' | 'purr' | 'tickle' | 'crunch' | 'bounce' | 'splash' | 'shatter'

/** 统一样式的事件监听注册器，卸载时自动清理。 */
export type PetListenerRegistrar = (
  target: EventTarget,
  name: string,
  listener: EventListener,
  capture?: boolean,
) => void

/** 单个已加载或候选中的桌宠形象运行时句柄。 */
export interface Shape {
  appearance: PetDesktopAppearance
  element: HTMLDivElement
  squashLayer: HTMLDivElement
  player: PetPlayer
  commands: Map<string, Extract<PetDesktopCommand, { kind: 'play' }>>
  prepared: boolean
  disposed: boolean
  facing: 'left' | 'right'
  sleep: 'awake' | 'starting' | 'sleeping' | 'waking'
  lastAction: string | undefined
  ambient: string | undefined
  ambientIdle: 'loading' | 'playing' | undefined
  flipFacingOnEnd: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  motion: Motion | undefined
  motionFrame: number | undefined
  lastPressAt: number
  justDraggedUntil: number
  squashAnimation: Animation | undefined
  callSpeaking: boolean
  callAmbient: string | undefined
  failedLocals: Set<string>
  sleepTransition: boolean
  sleepInteractionStartedAt?: number
  softSleeping?: boolean
  companionState?: PetCompanionState
  behavior: Behavior
  work: {
    state: WorkState
    task: string | null
    local: string | undefined
    sessions?: readonly PetWorkSessionItem[] | undefined
  }
}

/** 分片接收中的形象素材缓冲状态。 */
export interface IncomingAppearance {
  appearance: Omit<PetDesktopAppearance, 'assets'>
  assets: PetDesktopAppearance['assets'][number][]
  blobs: Blob[]
  pendingLoads: Promise<void>[]
  finishing?: boolean
}

/** 单条桌面快捷聊天输入的发送与重试记录。 */
export interface ChatInputEntry {
  text: string
  failed: boolean
  unconfirmed: boolean
  attemptId: string
  attempts: Set<string>
  timer: ReturnType<typeof setTimeout> | undefined
}

/** 待办请求挂起记录，用于在收到回执或超时后结算。 */
export interface TodoPendingEntry {
  generation: number
  resolve(items: readonly PetTodoItem[]): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

/** 逻辑宠物窗口与主进程视口投影几何信息。 */
export interface PetDocumentGeometry {
  normalWindow: { width: number; height: number }
  normalScreen: { x: number; y: number }
  viewport: { x: number; y: number; width: number; height: number }
}

/** 锚点中心与有效宽高度量，供特效与视线跟踪复用。 */
export interface PetAnchorMetrics {
  centerX: number
  centerY: number
  width: number
  height: number
}

/** 桌宠文档一次性构建的全部核心 DOM 节点集合。 */
export interface PetDocumentDom {
  rigLayer: HTMLDivElement
  stage: HTMLDivElement
  body: HTMLDivElement
  status: HTMLDivElement
  dock: HTMLDivElement
  chat: HTMLButtonElement
  call: HTMLButtonElement
  dockTalk: HTMLButtonElement
  dockFeed: HTMLButtonElement
  dockSleep: HTMLButtonElement
  dockAction: HTMLButtonElement
  feedTray: HTMLDivElement
  feedMealBtn: HTMLButtonElement
  feedDrinkBtn: HTMLButtonElement
  feedTokenBtn: HTMLButtonElement
  composer: HTMLFormElement
  plus: HTMLButtonElement
  filePicker: HTMLInputElement
  input: HTMLInputElement
  send: HTMLButtonElement
  composerStack: HTMLDivElement
  chatLog: HTMLDivElement
  stagedFilesBar: HTMLDivElement
  statusPill: HTMLDivElement
  failedInputs: HTMLDivElement
  callPanel: HTMLDivElement
  mute: HTMLButtonElement
  interrupt: HTMLButtonElement
  callState: HTMLSpanElement
  hangup: HTMLButtonElement
  menu: HTMLDetailsElement
  summary: HTMLElement
  actions: HTMLDivElement
  stop: HTMLButtonElement
  hide: HTMLButtonElement
  anchor: HTMLDivElement
  speakingBadge: HTMLDivElement
  dropOverlay: HTMLDivElement
  dropBadge: HTMLSpanElement
  dropModes: HTMLDivElement
  dropAskPill: HTMLSpanElement
  dropKbPill: HTMLSpanElement
  dropOrganizePill: HTMLSpanElement
  workRail: HTMLDivElement
}

/** 桌宠文档运行时可变状态容器，供同级控制器无循环共享。 */
export interface PetDocumentState {
  disposed: boolean
  generation: number
  rendererIdentity: PetRendererIdentity | undefined
  current: Shape | undefined
  candidate: Shape | undefined
  idlePreview: Shape | undefined
  incoming: IncomingAppearance | undefined
  displays: readonly PetDesktopDisplay[]
  behavior: Behavior
  companionState: PetCompanionState | undefined
  pendingFollowUpAction: string | undefined
  tailRushTimer: ReturnType<typeof setTimeout> | undefined
  preSulkingFacing: 'left' | 'right' | undefined
  lastSpeechLevel: number
  lastChatAffectMood: PetChatAffectMood | undefined
  lastChatAffectTimer: ReturnType<typeof setTimeout> | undefined
  chatAffectGraceUntil: number
  chatAffectGraceTimer: ReturnType<typeof setTimeout> | undefined
  lastExplainReaction: 'aha' | 'confused' | 'explored' | undefined
  lastExplainReactionTimer: ReturnType<typeof setTimeout> | undefined
  noticeThinkActive: boolean
  noticeThinkTimer: ReturnType<typeof setTimeout> | undefined
  voiceTranscriptPending: boolean
  cursorStillnessTimer: ReturnType<typeof setTimeout> | undefined
  lastLocalMouseMoveAt: number
  sulkingReportedForEpisode: boolean
  controlsMounted: boolean
  statusCaption: string | undefined
  sleepEmoteTimer: ReturnType<typeof setInterval> | undefined
  listeningRigActive: boolean
  chipPttCapturing: boolean
  dockPttActive: boolean
  pttFailureNoticeActive: boolean
  gestureSeq: number
  lastGestureReportedAt: Map<PetGestureKind, number>
  awakeClickTimes: number[]
  whisperTimer: ReturnType<typeof setTimeout> | undefined
  pendingWhisper: { requestId: string; generation: number; imageName?: string } | undefined
  sleepInteractionId: number
  seenAutomaticWhispers: Map<string, number>
  whisperStatus: boolean
  pendingReminder: { id: string; generation: number } | undefined
  visibleReminder: string | undefined
  pendingInput: { text: string; requestId: string } | undefined
  chatInputs: Map<string, ChatInputEntry>
  callRequested: boolean
  scorePressFired: boolean
  scorePopup: ScorePopupMount | undefined
  statusHovered: boolean
  hoverPillVisible: boolean
  stagedFiles: File[]
  stagedFileMode: PetDropMode
  todoPanel: PetTodoPanel | undefined
  todoObserver: ResizeObserver | undefined
  todoPending: Map<string, TodoPendingEntry>
  edgePeekWindowX: number | undefined
  taskGuard: { activeTaskId: string | undefined; priority: 'foreground' | 'background' | undefined }
  windowSupervisorEnabled: boolean
  coDrivePhase: PetCoDrivePhase | undefined
  activeR2Token: string | undefined
}

/** 简单形象默认的空闲动作驻留时间（毫秒）。 */
export const IDLE_DWELL_MS = 8500

/** 聊天情绪动作在语音说话启动前的最小展示宽限时间（毫秒）。 */
export const CHAT_AFFECT_GRACE_MS = 1400

/** 气泡与宠物头部/底部控件之间的布局间距（像素）。 */
export const STATUS_GAP = 8

/** 桌宠生命周期与状态提示文案。 */
export const PET_LABELS = {
  waiting: '等待所属会话连接桌宠。',
  preparing: '正在准备形象。',
  prepareFailed: '形象素材准备失败，已保留原形象。',
  bridgeFailed: '桌宠连接暂不可用。',
  unknownMessage: '无法识别桌宠消息。',
  noCurrent: '当前形象尚未就绪。',
  sleeping: '已入睡。',
} as const

/** 播放器拒绝执行动作原因码到可读提示的映射。 */
export const REASON_MESSAGES: Readonly<Record<string, string>> = {
  'playback-failed': '动画播放失败',
  busy: '正在执行其他动作',
  sleeping: '正在休息中',
  'stale-appearance': '形象刚刚切换',
  'invalid-action': '暂不支持这个动作',
  'not-ready': '桌宠还在准备中',
}

/** 工作状态枚举与内置工作动作表的对应顺序。 */
export const WORK_ORDER: readonly WorkState[] = ['thinking', 'working', 'result', 'waiting', 'success', 'error']

/** 默认官方形象的工作状态动作名称列表。 */
export const ORIGINAL_WORK_NAMES = [
  '工作状态-思考冒泡',
  '工作状态-忙碌点按',
  '工作状态-清点归档',
  '工作状态-原地踱步张望',
  '工作状态-雀跃庆祝',
  '工作状态-垂头叹气冒汗',
] as const

/**
 * 创建全新的默认行为参数副本，确保形象到达前也能保留用户行为配置。
 * @returns 默认行为配置对象。
 */
export function createDefaultBehavior(): Behavior {
  return {
    frequency: { idle: 30, turn: 10, move: 14, action: 46 },
    physics: {
      gravity: 1400,
      elasticity: 0.78,
      friction: 2.5,
      force: 1,
      topBounce: true,
      petCollision: true,
      collisionShake: true,
      tiltGravity: true,
      shakeThrow: true,
    },
    switches: { clickSound: true, notifications: true, lockScreen: false, tray: true },
    fixed: false,
  }
}

/**
 * 初始化桌宠文档共享运行时状态对象。
 * @returns 初始状态容器。
 */
export function createInitialPetDocumentState(): PetDocumentState {
  return {
    disposed: false,
    generation: 0,
    rendererIdentity: undefined,
    current: undefined,
    candidate: undefined,
    idlePreview: undefined,
    incoming: undefined,
    displays: [],
    behavior: createDefaultBehavior(),
    companionState: undefined,
    pendingFollowUpAction: undefined,
    tailRushTimer: undefined,
    preSulkingFacing: undefined,
    lastSpeechLevel: 0,
    lastChatAffectMood: undefined,
    lastChatAffectTimer: undefined,
    chatAffectGraceUntil: 0,
    chatAffectGraceTimer: undefined,
    lastExplainReaction: undefined,
    lastExplainReactionTimer: undefined,
    noticeThinkActive: false,
    noticeThinkTimer: undefined,
    voiceTranscriptPending: false,
    cursorStillnessTimer: undefined,
    lastLocalMouseMoveAt: Number.NEGATIVE_INFINITY,
    sulkingReportedForEpisode: false,
    controlsMounted: false,
    statusCaption: undefined,
    sleepEmoteTimer: undefined,
    listeningRigActive: false,
    chipPttCapturing: false,
    dockPttActive: false,
    pttFailureNoticeActive: false,
    gestureSeq: 0,
    lastGestureReportedAt: new Map(),
    awakeClickTimes: [],
    whisperTimer: undefined,
    pendingWhisper: undefined,
    sleepInteractionId: 0,
    seenAutomaticWhispers: new Map(),
    whisperStatus: false,
    pendingReminder: undefined,
    visibleReminder: undefined,
    pendingInput: undefined,
    chatInputs: new Map(),
    callRequested: false,
    scorePressFired: false,
    scorePopup: undefined,
    statusHovered: false,
    hoverPillVisible: false,
    stagedFiles: [],
    stagedFileMode: 'ask',
    todoPanel: undefined,
    todoObserver: undefined,
    todoPending: new Map(),
    edgePeekWindowX: undefined,
    taskGuard: { activeTaskId: undefined, priority: undefined },
    windowSupervisorEnabled: false,
    coDrivePhase: undefined,
    activeR2Token: undefined,
  }
}

/**
 * 断言内部布局集合中的元素非空。
 * @param item - 待校验元素。
 * @returns 非空元素值。
 */
export function requireItem<T>(item: T | undefined): T {
  if (item === undefined) throw new Error('pet: missing internal layout item')
  return item
}

/**
 * 将未知错误或播放器原因归一化为合法的小写连字符原因码。
 * @param value - 原始原因字符串。
 * @returns 校验后的原因码。
 */
export function reasonCode(value: string | undefined): string {
  return value && /^[a-z][a-z0-9-]{0,63}$/u.test(value) ? value : 'playback-failed'
}

/**
 * 将动作拒绝原因码转换为中文用户提示。
 * @param code - 归一化后的原因码。
 * @returns 对应中文描述。
 */
export function describePlayRejectReason(code: string): string {
  return REASON_MESSAGES[code] ?? '动作暂时无法播放'
}

/**
 * 判断输入文本是否包含除 Tab/LF/CR 以外的控制字符。
 * @param value - 待校验字符串。
 * @returns 包含非法控制字符时返回 true。
 */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * 创建线性描边风格的 24x24 工具按钮图标 SVG。
 * @param doc - 所属 DOM 文档。
 * @param path - SVG path `d` 数据。
 * @returns 构建完成的 SVG 元素。
 */
export function createIconSvg(doc: Document, path: string): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(namespace, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const element = doc.createElementNS(namespace, 'path')
  element.setAttribute('d', path)
  element.setAttribute('fill', 'none')
  element.setAttribute('stroke', 'currentColor')
  element.setAttribute('stroke-width', '1.9')
  element.setAttribute('stroke-linecap', 'round')
  element.setAttribute('stroke-linejoin', 'round')
  svg.append(element)
  return svg
}

/**
 * 创建实心填充风格的 24x24 抚摸粒子图标 SVG。
 * @param doc - 所属 DOM 文档。
 * @param pathData - SVG path `d` 数据。
 * @returns 构建完成的 SVG 元素。
 */
export function createPulseSvg(doc: Document, pathData: string): SVGSVGElement {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('d', pathData)
  svg.append(path)
  return svg
}

/**
 * 检查当前动作目录是否包含多种投喂零食（西瓜/冰淇淋/Token）。
 * @param catalog - 当前形象动作元数据列表。
 * @returns 支持多零食展开盘时返回 true。
 */
export function hasMultiTreatCatalog(catalog: readonly PetActionMeta[]): boolean {
  return catalog.some(action => /吃西瓜|吃冰淇淋融化|吃Token/iu.test(action.name))
}

/**
 * 判断陪伴状态是否处于静音或专注免打扰模式。
 * @param state - 陪伴状态对象。
 * @returns 应静默时返回 true。
 */
export function isCompanionSilent(state: PetCompanionState | undefined): boolean {
  return state?.silent === true || state?.vibePreset === 'focus-silent'
}

/**
 * 判断当前形象是否处于深夜或小憩/犯困敏感时段。
 * @param shape - 当前形象句柄。
 * @returns 处于深夜或困倦态时返回 true。
 */
export function isLateOrNapNow(shape: Shape): boolean {
  if (shape.companionState?.resting === 'nap' || shape.companionState?.resting === 'sleep') return true
  if ((shape.companionState?.vitals?.sleepiness ?? 0) >= 0.68) return true
  const hour = new Date().getHours()
  return hour >= 23 || hour < 6
}

/**
 * 按动作名称在形象目录中查找动作元数据。
 * @param shape - 目标形象句柄。
 * @param name - 动作名称。
 * @returns 匹配的动作元数据或 undefined。
 */
export function findActionMeta(shape: Shape, name: string): PetActionMeta | undefined {
  return shape.appearance.catalog.actions.find(action => action.name === name)
}

/**
 * 构造本地调度使用的播放器命令标识对象。
 * @param shape - 当前形象句柄。
 * @param action - 要播放的动作元数据。
 * @returns 带唯一 `local-` commandId 的本地播放命令。
 */
export function createLocalCommand(shape: Shape, action: PetActionMeta): {
  commandId: string
  appearanceId: string
  appearanceVersion: string
  appearanceRevision: number
  rendererGeneration: number
  name: string
  local: true
} {
  return {
    commandId: `local-${shape.appearance.generation}-${action.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    appearanceId: shape.appearance.appearanceId,
    appearanceVersion: shape.appearance.appearanceVersion,
    appearanceRevision: shape.appearance.appearanceRevision,
    rendererGeneration: shape.appearance.generation,
    name: action.name,
    local: true,
  }
}

/**
 * 按优先名称列表挑选可用且满足镜像约束的动作片段。
 * @param shape - 目标形象句柄。
 * @param names - 优先匹配的动作名称列表。
 * @returns 首个可用动作或 undefined。
 */
export function findPreferredClip(shape: Shape, names: readonly string[]): PetActionMeta | undefined {
  for (const name of names) {
    const hit = shape.appearance.catalog.actions.find(
      action => action.name === name && !shape.failedLocals.has(action.name) && (shape.facing === 'left' || action.noMirror !== true),
    )
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 根据工作状态选择对应的事件动作，跳过已失败的本地片段。
 * @param shape - 目标形象句柄。
 * @param state - 目标工作状态。
 * @returns 选中的工作动作或 undefined。
 */
export function selectWorkAction(shape: Shape, state: WorkState): PetActionMeta | undefined {
  if (state === 'idle') return undefined
  const actions = shape.appearance.catalog.actions.filter(
    action => action.pool === 'event' && action.category === 'workStatus',
  )
  const index = WORK_ORDER.indexOf(state)
  const selected = shape.appearance.appearanceId === 'dsh-pet-original' && shape.appearance.appearanceVersion === 'c253868-1'
    ? actions.find(action => action.name === ORIGINAL_WORK_NAMES[index])
    : actions[index]
  return selected && !shape.failedLocals.has(selected.name)
    ? selected
    : actions.find(action => !shape.failedLocals.has(action.name))
}

/**
 * 为指定走位指令解析最匹配的行走或兜底动作。
 * @param shape - 目标形象句柄。
 * @param requestedClip - 可选显式指定的动作名称。
 * @returns 选中的动作或 undefined。
 */
export function resolveWalkClip(shape: Shape, requestedClip?: string): PetActionMeta | undefined {
  const available = shape.appearance.catalog.actions.filter(action => !shape.failedLocals.has(action.name))
  if (available.length === 0) return undefined
  if (requestedClip !== undefined) {
    const exact = available.find(
      action => action.name === requestedClip && (shape.facing === 'left' || action.noMirror !== true),
    ) ?? available.find(action => action.name === requestedClip)
    if (exact !== undefined) return exact
  }
  return available.find(action => action.pool === 'move' && (shape.facing === 'left' || action.noMirror !== true))
    ?? available.find(action => action.pool === 'move')
    ?? available.find(action => action.role === 'action' && (shape.facing === 'left' || action.noMirror !== true))
    ?? available.find(action => action.role === 'action')
    ?? available.find(action => action.pool === 'idle')
    ?? available[0]
}
