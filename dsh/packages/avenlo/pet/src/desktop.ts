import type { PlaybackIdentity, PetActionMeta, PetFrequency, PetPhysics, PetPlaybackReceipt, PetSchedulerConfig, PetVibePreset } from './types.ts'
import type { PetWorkSessionItem, PetWorkState } from './work.ts'
export type { PetWorkSessionItem } from './work.ts'

/** 桌宠几何矩形，单位为 DIP；屏幕或窗口局部坐标由所属字段说明。 */
export interface PetDesktopBounds { x: number; y: number; width: number; height: number }

/** 用户明确要求的角落定位；目标显示器由原生窗口的位置决定。 */
export interface PetDesktopHome {
  anchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  offsetX: number
  offsetY: number
}

/** 持久化的普通宠物锚点与实际原生内容区，均使用屏幕 DIP。 */
export interface PetDesktopLayout {
  bounds: PetDesktopBounds
  viewport: PetDesktopBounds
}

/** 窗口局部命中区域；缺省 body 与 rects 时保留旧输入占用行为。 */
export interface PetRendererInputState {
  interactive: boolean
  dragging: boolean
  /** 悬停菜单可在指针离开或失焦后收起。 */
  menuOpen: boolean
  /** 主动打开的编辑面板需要键盘焦点，并保留中文输入法和日期选择器的短暂失焦。 */
  panelOpen?: boolean
  body?: PetDesktopBounds
  rects?: readonly PetDesktopBounds[]
  /** 保持浮层打开的辅助区域，不接受鼠标点击；最多 64 个矩形。 */
  overlayRects?: readonly PetDesktopBounds[]
}

/** Host已准入的动作资源；不接受任意URL或本地路径。 */
export interface PetDesktopAsset {
  name: string
  role: 'idle' | 'action' | 'speaking'
  mime: 'video/webm' | 'video/quicktime'
  dataBase64: string
  /** 二进制分块传输载荷；避免跨进程双重 Base64 编解码。 */
  bytes?: Uint8Array
  /** 主进程瞬态缓存协议地址（`dsh-app://pet/assets/<petId>/<generation>/<digest>`）。 */
  assetUrl?: string
  digest: string
}

/** 渲染端准备候选形态，首帧成功后由用户界面请求Host提交。 */
export interface PetDesktopAppearance {
  ownerToken?: string
  petId?: string
  generation: number
  requestId: string
  appearanceId: string
  appearanceVersion: string
  appearanceRevision: number
  assets: readonly PetDesktopAsset[]
  /** 机械调度元数据与权重；不包含人格、记忆或模型请求内容。 */
  catalog: { actions: readonly PetActionMeta[]; scheduler: PetSchedulerConfig }
}

/** 气泡附带的交互选项；最多展示 3 个。 */
export type { PetNoticeActionHint } from './types.ts'
import type { PetNoticeActionHint } from './types.ts'

/** 气泡顶部可选状态胶囊（深色或绿色徽章）。 */
export type PetBubbleCapsule = {
  readonly tone: 'green' | 'dark'
  readonly label: string
}

/** 气泡附带的交互选项；最多展示 3 个。 */
export interface PetBubbleAction {
  readonly id:
    | 'voice-reply'
    | 'quick-chat'
    | 'start-call'
    | 'promote-session'
    | 'open-session'
    | 'dismiss'
    | 'observe-once'
    | 'ingest-kb'
    | 'ask-file'
    | 'open-organized'
    | 'refile-organized'
    | 'undo-organized'
    | 'organize-file'
    | (string & {})
  readonly label: string
  readonly primary?: boolean
  readonly sessionId?: string
  /** 点击快捷输入或打开对话时预填的草稿文本（上限 512 字符）。 */
  readonly draft?: string
}

/** 桌宠快捷聊天完成后的精简回复摘要。 */
export interface PetChatReplyView {
  readonly requestId: string
  readonly sessionId: string
  readonly turn: number
  readonly text: string
  readonly expiresAt: number
}

/** 同步至渲染端机械调度器的有界搭子模拟状态。 */
export interface PetCompanionState {
  readonly petName?: string
  readonly mood?: { readonly energy: number; readonly warmth: number; readonly calm: number }
  readonly vitals?: { readonly hunger: number; readonly thirst: number; readonly sleepiness: number }
  readonly resting?: 'awake' | 'nap' | 'sleep'
  readonly activity?: string
  readonly moodLabel?: string
  readonly anger?: number
  readonly primarySide?: 'left' | 'right' | 'center'
  readonly vibePreset?: PetVibePreset
  readonly fullscreenSuppressed?: boolean
  readonly silent?: boolean
  readonly voiceCallActive?: boolean
}

/** 聊天/语音回复落定后的瞬态情绪同步载荷。 */
export type PetChatAffectMood = 'tsundere' | 'angry' | 'happy' | 'shy' | 'curious' | 'neutral'

/** 原Session动作命令；身份来自Host，不由桌宠渲染器挑选。 */
export type PetDesktopCommand = (
  | { kind: 'play'; generation: number; identity: PlaybackIdentity; appearanceId: string; appearanceVersion: string; name: string }
  | { kind: 'stop'; generation: number; commandId: string }
  | { kind: 'work'; generation: number; state: PetWorkState | 'idle'; task?: string; sessions?: readonly PetWorkSessionItem[] }
  | { kind: 'speaking'; generation: number; speaking: boolean; level?: number; caption?: { id: string; text?: string } }
  | { kind: 'soft-sleep'; generation: number; sleeping: boolean }
  | { kind: 'panic-hide'; generation: number; hidden: boolean }
  | {
    kind: 'companion-state'
    generation: number
    petName?: string
    mood?: { energy: number; warmth: number; calm: number }
    vitals?: { hunger: number; thirst: number; sleepiness: number }
    resting?: 'awake' | 'nap' | 'sleep'
    activity?: string
    moodLabel?: string
    anger?: number
    primarySide?: 'left' | 'right' | 'center'
    vibePreset?: PetVibePreset
    fullscreenSuppressed?: boolean
    silent?: boolean
    voiceCallActive?: boolean
  }
  | { kind: 'chat-affect'; generation: number; mood: PetChatAffectMood; intensity: number }
  | {
    kind: 'walk-to'
    generation: number
    x: number
    y: number
    clip?: string
    returnAfterMs?: number
    taskId?: string
    priority?: 'foreground' | 'background'
  }
  | { kind: 'edge-peek'; generation: number; enabled: boolean; side?: 'left' | 'right' | 'auto' }
  | { kind: 'window-supervisor'; generation: number; enabled: boolean }
  | {
    kind: 'behavior'
    generation: number
    frequency: PetFrequency
    physics: PetPhysics
    switches: {
      clickSound: boolean
      notifications: boolean
      lockScreen: boolean
      tray: boolean
    }
    fixed: boolean
    home?: {
      anchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
      offsetX: number
      offsetY: number
    } }
) & { petId?: string; ownerToken?: string }

/** A native todo reminder request independent of the pet renderer generation. */
export type PetReminderAttentionRequest =
  | { action: 'show'; ownerToken: string; requestId: string; expiresAt: number; text: string }
  | { action: 'cancel'; ownerToken: string; requestId: string }

/** 原生桌宠窗口需要的单屏几何；bounds 含任务栏区，workArea 已扣除任务栏。 */
export interface PetDesktopDisplay {
  bounds: PetDesktopBounds
  workArea: PetDesktopBounds
}

/** 桌宠通话面板可展示的真实阶段；connected 只在语音会话证明后发送。 */
export type PetCallState = 'connecting' | 'connected' | 'speaking' | 'ended' | 'failed'
/** 桌宠文字发送状态；sending/sent/failed 由真实 sendInput 调用驱动。 */
export type PetChatState = 'sending' | 'sent' | 'failed' | 'unconfirmed'

/** 本窗口所属宠物及主窗口租约的不可授权身份，用于拒绝旧投影的结果。 */
export interface PetRendererIdentity { petId: string; ownerEpoch: string }
/** 手动结果匹配本窗口发起的请求，自动结果携带宿主请求的身份。 */
export type PetWhisperNotice =
  | { state: 'result'; requestId: string; expiresAt: number; automatic?: true }
  | { state: 'failed'; requestId: string }

/** 桌宠待办请求与结果，只承载用户操作所需字段。 */
export interface PetTodoItem { id: string; text: string; done: boolean; dueAt: number | null; updatedAt: number }
/** 一次待办读写操作。 */
export type PetTodoRequest =
  | { action: 'list' }
  | { action: 'add'; text: string; dueAt: number | null }
  | { action: 'update'; id: string; expectedUpdatedAt: number; patch: { text?: string; dueAt?: number | null; done?: boolean } }
  | { action: 'remove'; id: string; expectedUpdatedAt: number }
/** 与请求身份对应的结果。 */
export type PetTodoResult =
  | { requestId: string; ok: true; items?: readonly PetTodoItem[] }
  | { requestId: string; ok: false; error: string }

/** 跨边界拖入文件时由渲染端抽取的安全多模态图片帧负载（例如视频关键帧）。 */
export interface PetDroppedInlineImage {
  readonly name: string
  readonly mime: 'image/jpeg' | 'image/png' | 'image/webp'
  readonly dataBase64: string
}

/** 桌宠手势细分类型（全本地高频互动、安慰哄好及瞬态情绪触发上报）。 */
export type PetGestureKind = 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'

/** 桌宠投喂细分食盘类型（正餐 / 解渴冰饮 / 彩蛋小食）。 */
export type PetFeedingTreat = 'meal' | 'drink' | 'token'

/** 原生桌宠只回传自身执行事实和用户明确的界面操作。 */
export type PetDesktopEvent = (
  | { type: 'ready'; generation: number }
  | { type: 'asset-ack'; generation: number; requestId: string; appearanceRevision: number; name: string }
  | { type: 'prepared'; generation: number; requestId: string; appearanceRevision: number; ok: boolean; reason?: string }
  | { type: 'activated'; generation: number; requestId: string; appearanceRevision: number }
  | { type: 'receipt'; generation: number; report: PetPlaybackReceipt }
  | { type: 'closed'; generation: number }
  | { type: 'placement'; generation: number; bounds: PetDesktopBounds }
  | { type: 'action-request'; generation: number; name: string }
  | { type: 'stop-request'; generation: number }
  | { type: 'hide-request'; generation: number }
  | { type: 'panic-toggle'; generation: number }
  | { type: 'input-request'; generation: number; text: string; requestId: string; attemptId: string }
  | { type: 'whisper-request'; generation: number; requestId: string; imageName?: string }
  | { type: 'sleep-state'; generation: number; sleeping: boolean; interactionId?: number; interactionStartedAt?: number }
  | { type: 'visibility-state'; generation: number; visible: boolean }
  | { type: 'call-request'; generation: number; requestId: string }
  | { type: 'call-control'; generation: number; action: 'hangup' | 'mute' | 'interrupt' }
  | { type: 'ptt-voice'; generation: number; active: boolean }
  | {
    type: 'drop-files'
    generation: number
    paths: readonly string[]
    inlineImages?: readonly PetDroppedInlineImage[]
    inlineText?: string
    mode?: 'ask' | 'kb' | 'organize'
  }
  | { type: 'feeding'; generation: number; treat: PetFeedingTreat }
  | { type: 'balance-request'; generation: number }
  | { type: 'todo-request'; generation: number; requestId: string; request: PetTodoRequest }
  | { type: 'todo-cancel'; generation: number; requestId: string }
  | { type: 'reminder-receipt'; generation: number; requestId: string; displayed: boolean }
  | { type: 'bubble-action'; generation: number; actionId: string; noticeId?: string; sessionId?: string; draft?: string }
  | { type: 'gesture'; generation: number; kind: PetGestureKind; gestureId: number }
  | { type: 'global-voice-toggle'; generation: number }
) & { petId?: string; ownerToken?: string }

/** 只暴露给既有主窗口的受限桌宠控制面；没有文件、麦克风或Host凭据。 */
export interface PetDesktopApi {
  currentOwner?(this: void): string | null
  claimOwner?(this: void, request: { expectedOwner: string | null }): Promise<{ ownerToken: string }>
  /** Post or cancel a native todo reminder from the trusted Electron primary window.
   * @param request - Identifier, current owner claim and display deadline for this attempt.
   * @returns Whether the system reported displaying the current reminder before its deadline.
   */
  reminderAttention?(this: void, request: PetReminderAttentionRequest): Promise<boolean>
  setVoiceHotkey?(this: void, hotkey: string): Promise<void>
  focusMainWindow?(this: void): Promise<void>
  open(this: void, request: {
    ownerToken?: string
    petId?: string
    generation: number
    bounds?: PetDesktopBounds
    visible?: boolean
    sizePercent?: number
    home?: PetDesktopHome
    displayHint?: PetDesktopBounds
  }): Promise<{ generation: number }>
  hide(this: void, petId?: string, generation?: number, ownerToken?: string): Promise<void>
  /** Display the verified idle clip of a committed appearance without activating commands. */
  preview?(this: void, appearance: PetDesktopAppearance): Promise<void>
  present(this: void, appearance: PetDesktopAppearance): Promise<void>
  activate(this: void, request: PetAppearanceDecision): Promise<void>
  discard(this: void, request: PetAppearanceDecision): Promise<void>
  command(this: void, command: PetDesktopCommand): Promise<void>
  notice(this: void, request: {
    ownerToken?: string
    petId?: string
    generation: number
    text: string
    noticeId?: string
    actions?: readonly PetBubbleAction[]
    priority?: 'normal' | 'interactive'
    reaction?: 'aha' | 'confused' | 'explored'
    actionHint?: PetNoticeActionHint
    imageName?: string
    capsule?: PetBubbleCapsule
    call?: PetCallState
    chat?: PetChatState
    requestId?: string
    attemptId?: string
    sessionId?: string
    muted?: boolean
    whisper?: PetWhisperNotice
    todo?: PetTodoResult
    reminder?: { action: 'show'; requestId: string; expiresAt: number } | { action: 'cancel'; requestId: string }
  }): Promise<void>
  subscribe(this: void, listener: (event: PetDesktopEvent) => void): () => void
}

/** 候选准备与持久确认之间的精确身份，不附带任意执行能力。 */
export interface PetAppearanceDecision {
  ownerToken?: string
  petId?: string
  generation: number
  requestId: string
  appearanceRevision: number
}

/** 主进程发给专用沙箱文档的有限消息。 */
export type PetDesktopMessage =
  | { type: 'init'; generation: number; layout?: PetDesktopLayout; identity?: PetRendererIdentity }
  | { type: 'layout'; generation: number; layout: PetDesktopLayout }
  | { type: 'appearance-preview'; appearance: PetDesktopAppearance }
  | { type: 'appearance'; appearance: PetDesktopAppearance }
  | { type: 'appearance-begin'; appearance: Omit<PetDesktopAppearance, 'assets'> }
  | { type: 'appearance-asset'; generation: number; requestId: string; appearanceRevision: number; asset: PetDesktopAsset }
  | { type: 'appearance-finish'; generation: number; requestId: string; appearanceRevision: number }
  | { type: 'appearance-abort'; generation: number; requestId: string; appearanceRevision: number }
  | ({ type: 'activate' } & PetAppearanceDecision)
  | ({ type: 'discard' } & PetAppearanceDecision)
  | { type: 'command'; command: PetDesktopCommand }
  | { type: 'visibility'; visible: boolean }
  | { type: 'displays'; displays: readonly PetDesktopDisplay[] }
  | { type: 'overlay-cancel'; includePanel?: boolean }
  | { type: 'cursor-gaze'; generation: number; nx: number; ny: number }
  | {
    type: 'notice'
    generation: number
    text: string
    noticeId?: string
    actions?: readonly PetBubbleAction[]
    priority?: 'normal' | 'interactive'
    reaction?: 'aha' | 'confused' | 'explored'
    actionHint?: PetNoticeActionHint
    imageName?: string
    capsule?: PetBubbleCapsule
    call?: PetCallState
    chat?: PetChatState
    requestId?: string
    attemptId?: string
    sessionId?: string
    muted?: boolean
    identity?: PetRendererIdentity
    whisper?: PetWhisperNotice
    todo?: PetTodoResult
    reminder?: { action: 'show'; requestId: string; expiresAt: number } | { action: 'cancel'; requestId: string }
  }

/** 4 层行为大脑输出的宏观姿态标签，驱动 2.5D 壳层与后续 Live2D 动作层。 */
export type PetMacroPosture =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'empathizing'
  | 'celebrating'
  | 'resting'
  | 'sulking'

/** 与 Live2D Cubism 参数语义对齐的逐帧程序化姿态载荷，供 2.5D 渲染与外部形象驱动共用。 */
export interface PetRigPoseFrame {
  readonly posture: PetMacroPosture
  readonly headAngleX: number
  readonly headAngleY: number
  readonly headAngleZ: number
  readonly eyeBallX: number
  readonly eyeBallY: number
  readonly eyeOpenL: number
  readonly eyeOpenR: number
  readonly browDelta: number
  readonly mouthOpenY: number
  readonly mouthForm: number
  readonly bodyAngleX: number
  readonly breath: number
  readonly valence: number
  readonly arousal: number
  readonly translateXPx: number
  readonly translateYPx: number
  readonly scaleX: number
  readonly scaleY: number
}

/** 可插拔桌面形象驱动协议：当前由 2.5D LivingRig 消费，后续可直接接入 Live2D `.moc3` 渲染器。 */
export interface PetAvatarDriver {
  applyPose(this: void, frame: PetRigPoseFrame): void
  dispose?(this: void): void
}

/** 专用桌宠preload；调用者不能指定IPC频道或任意原生方法。 */
export interface PetRendererApi {
  ready(this: void): Promise<{ generation: number; layout?: PetDesktopLayout; identity?: PetRendererIdentity }>
  report(this: void, event: PetDesktopEvent): Promise<void>
  input(this: void, generation: number, state: PetRendererInputState): Promise<void>
  move(this: void, generation: number, bounds: PetDesktopBounds, options?: { transient?: boolean }): Promise<void>
  subscribe(this: void, listener: (message: PetDesktopMessage) => void): () => void
  getPathForFile?(this: void, file: File): string
}
