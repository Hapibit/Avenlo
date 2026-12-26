export type { ReminderLease, ReminderVersion, TodoPatch, TodoRecord } from './todo-types.ts'
export type {
  PetAvatarDriver,
  PetBubbleAction,
  PetBubbleCapsule,
  PetChatReplyView,
  PetCompanionState,
  PetMacroPosture,
  PetRigPoseFrame,
} from './desktop.ts'
export type {
  NormalizedOrganizeUserRules,
  OrganizeKeywordRule,
  OrganizeUserRuleMatch,
  PetOrganizePreviewItem,
  PetOrganizePreviewMoveItem,
  PetOrganizePreviewSkipItem,
  PetOrganizeSkipReason,
  PetOrganizeUserRules,
} from './file-organizer-rules.ts'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetBubbleAction, PetBubbleCapsule } from './desktop.ts'
import type { PetOrganizeUserRules } from './file-organizer-rules.ts'
import type { ProspectiveIntentItem } from './prospective-intents.ts'
import type { PetWorkView } from './work.ts'

/** 搭子首页「今日简报」聚合条目：保留跨源去重前瞻元数据及一键完成所需原始主键。 */
export interface DailyBriefingItem extends ProspectiveIntentItem {
  readonly rawId?: string
  readonly updatedAt?: number
}

export { TODO_TEXT_MAX } from './todo-constraints.ts'

/** 本模块拥有的宠物实例身份。 */
export type PetId = Branded<'AvenloPetId'>
/** 原会话发起的一次动作命令身份。 */
export type PetCommandId = Branded<'AvenloPetCommandId'>
/** 一次受理记录的运行内身份。 */
export type PlaybackId = Branded<'AvenloPlaybackId'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 由桌宠发起的原会话请求，不表示真人输入。 */
    'avenlo-pet-whisper': { kind: 'avenlo-pet-whisper'; sessionId: SessionId; petId: PetId; requestId: string }
  }
}

/** 仅运行期的语义动作提示；提示桌宠伴随气泡触发非重复肢体反应。 */
export type PetNoticeActionHint =
  | 'greet'
  | 'care'
  | 'tease'
  | 'think'
  | 'listen'
  | 'scold'
  | 'comfort'
  | 'celebrate'
  | 'sleepy'
  | 'hungry'
  | 'thirsty'

/** 仅运行期的定向短句；其存在不表示桌面已显示。 */
export interface PetWhisperView {
  petId: PetId
  sessionId: SessionId
  requestId: string
  /** 仅历史会话轮次产生的结果包含消息与轮次身份。 */
  messageId?: MessageId
  turn?: number
  generation: number
  text: string
  expiresAt: number
  /** 纯静默气泡通知标识；不触发 TTS 播报。 */
  silentNotice?: true
  noticeId?: string
  actions?: readonly PetBubbleAction[]
  priority?: 'normal' | 'interactive'
  actionHint?: PetNoticeActionHint
  imageName?: string
  capsule?: PetBubbleCapsule
  walkTarget?: { readonly x: number; readonly y: number }
}

/** 动作记录的受理、渲染报告和命令结算状态；cancelled 不单独证明画面已停止。 */
export type PlaybackStatus = 'accepted' | 'playing' | 'ended' | 'failed' | 'cancelled'

/** 只查询一个所属会话中的动作请求。 */
export interface PlaybackLookup {
  sessionId: SessionId
  playbackId: PlaybackId
}

/** 回执必须精确匹配所属命令、形态修订和渲染实例。 */
export interface PlaybackIdentity extends PlaybackLookup {
  petId: PetId
  commandId: PetCommandId
  appearanceRevision: number
  rendererGeneration: number
}

/** 集成层完成准入后的动作；幂等仅在记录保留窗口内保证，长期去重归原Session。 */
export interface PlaybackCreate extends Omit<PlaybackIdentity, 'playbackId'> {
  name: string
}

/** 运行内记录；无落盘，取消请求与实际回执分开保存。 */
export interface PlaybackRecord extends PlaybackIdentity {
  name: string
  status: PlaybackStatus
  createdAt: number
  updatedAt: number
  endedAt?: number
  reason?: string
  cancelRequestedAt?: number
  cancelReason?: string
  /** 仅渲染端明确上报 ended/failed/cancelled 时为 true；替换与取消请求均不作停止证明。 */
  rendererTerminalReported: boolean
}

/** status/reason 来自渲染边界，在 report 内校验。 */
export interface PlaybackReport extends PlaybackIdentity {
  status: unknown
  reason?: unknown
}

/** Remote可传输的明确回执；Store入口仍逐项验证身份、状态和原因预算。 */
export interface PetPlaybackReceipt extends PlaybackIdentity {
  status: 'playing' | 'ended' | 'failed' | 'cancelled'
  reason?: string
}

/** 拒绝身份错配、非法状态或未知记录；ignored 表示合法的重复/迟到报告。 */
export type PlaybackOutcome = 'ok' | 'ignored' | 'unknown' | 'invalid' | 'identity-mismatch'

/** matched=false 表示超时、不同终态或卸载；record 只是请求的事实快照。 */
export interface PlaybackWaitResult {
  record: PlaybackRecord
  matched: boolean
}

/** 时钟和终态保留时长由拥有者显式提供，不启动后台清理服务。 */
export interface PlaybackStoreOptions {
  now: () => number
  keepMs: number
  maxRecords: number
}

/** 用户配置的成长阶段；没有内置XP或自动阶段。 */
export interface PetGrowthStage { id: string; label: string; appearanceId: string; appearanceVersion: string }
/** 桌面位置以DIP保存，由原生窗口适配当前显示器。 */
export interface PetPlacement { x: number; y: number; width: number; height: number }
/** 动作所属机械池；分类动作再带 category。 */
export type PetActionPool = 'idle' | 'turn' | 'drag' | 'click' | 'move' | 'category' | 'event' | 'sleep' | 'baifan'
/** 睡眠三段必须来自同一套动作。 */
export type PetSleepPhase = 'start' | 'loop' | 'end'
/** 移动动作驱动窗口位移的规划参数，距离单位为DIP。 */
export interface PetMovement {
  minDist: number
  maxDist: number
  margin: number
  leadSec: number
  tailSec: number
}
/** 仅随已确认形象发布的动作元数据；不进入模型请求或持久人格。 */
export interface PetActionMeta {
  name: string
  role: 'idle' | 'action' | 'speaking'
  pool: PetActionPool
  category?: string
  weight?: number
  noMirror?: boolean
  movement?: PetMovement
  sleepPhase?: PetSleepPhase
}
/** 顶层与分类权重；缺省时由动作池回退。 */
export interface PetSchedulerConfig {
  top: { idle: number; turn: number; move: number }
  categories: Record<string, number>
  /** 分类动作总权重；缺省按原件 80。 */
  action?: number
}
/** 完整动作目录只在owner读取形象时返回，不进入16 KiB插件状态投影。 */
export interface PetCatalog {
  id: string
  version: string
  revision: number
  actions: PetActionMeta[]
  scheduler: PetSchedulerConfig
}
/** 用户可调的动作频率；random 是分类动作总权重。 */
export interface PetFrequency { idle: number; turn: number; move: number; action: number }
/** 本地机械物理参数；重力/弹性/摩擦只作用于窗口甩抛，不参与语义。 */
export interface PetPhysics {
  gravity: number
  elasticity: number
  friction: number
  force: number
  topBounce: boolean
  petCollision: boolean
  collisionShake: boolean
  tiltGravity: boolean
  shakeThrow: boolean
}
/** 用户偏好的 4 档桌宠相处氛围预设。 */
export type PetVibePreset = 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'
/** 主动开聊与频控配置（仅存于 `avenlo-core.sqlite` 的 `pet_state` 表，绝不污染 companion 人格状态）。 */
export interface PetProactiveChatConfig {
  enabled: boolean
  vibePreset: PetVibePreset
  dailyMaxTurns?: number
  dailyMaxTokens?: number
  /** 主动冒泡与桌边聊天是否开启流式语音朗读；专注静音档下强制为 false。 */
  voiceEnabled?: boolean
  /** 全局语音唤醒快捷键（Electron accelerator，如 `'Alt+Space'`）；空字符串表示关闭。 */
  voiceHotkey?: string
}
/** 用户可编辑的桌宠外观/行为偏好；人格仍归 companion。 */
export interface PetProfile {
  name: string
  /** 用户配置的画框宽度上限，独立于裁剪后的实际placement；单位DIP。 */
  sizePx: number
  sizePercent: number
  anchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  offsetX: number
  offsetY: number
  fixed: boolean
  workEnabled: boolean
  /** 缺省为关闭、60–180 分钟；开启仍须取得调度所有权。 */
  automaticWhisper?: { enabled: boolean; minMinutes: number; maxMinutes: number }
  /** 允许大肥鱼主动找用户聊的可控预算开关；默认开启低打扰档或按设置节流。 */
  proactiveChat?: PetProactiveChatConfig
  /** 电脑状态轻感知（仅本机进程类别与空闲节奏，0 截图/0 外发/0 Token）；默认关闭手动开启。 */
  ambientSightEnabled?: boolean
  /** 应用本次启动周期内首次就绪时的本地问候开关；缺省开启，不调用模型。 */
  startupGreeting?: { enabled: boolean; mode?: 'off' | 'display' | 'speak'; lines?: string[] }
  /** 语音播报碎碎念；仅在语音提供方可用且当前没有通话时播放。 */
  voiceBroadcast?: boolean
  clickSound: boolean
  notifications: boolean
  lockScreen: boolean
  tray: boolean
  /** 桌面高互动行为偏好（opt-in 新文件监听、安全收纳仓库、边缘探头与贴窗监工）。 */
  desktopInteraction?: PetDesktopInteractionConfig
  frequency: PetFrequency
  physics: PetPhysics
}

/** 可选桌面高互动配置，全部字段缺省兼容旧版本 `pet.json`。 */
export interface PetDesktopInteractionConfig {
  /** 是否允许主动发现桌面新文件并飞扑轻吐槽（默认关闭，需明确启用）。 */
  desktopWatchEnabled?: boolean
  /** 文件收纳归档仓库根目录（为空时使用文档目录下的默认 `Avenlo大肥鱼仓库`）。 */
  warehouseDir?: string
  /** 用户自定义文件收纳排除白名单、扩展名与关键词分类规则。 */
  organizeRules?: PetOrganizeUserRules
  /** 是否启用屏幕左右边缘 ±45° 探头暗中观察（默认开启）。 */
  edgePeekEnabled?: boolean
  /** 是否启用窗口边缘“监工形态”贴附跟随（默认关闭）。 */
  windowSupervisorEnabled?: boolean
}

/** 轻量内容嗅探摘要（无 Python 依赖）。 */
export interface PetFileSniffResult {
  readonly name: string
  readonly ext: string
  readonly size: number
  readonly isEmpty: boolean
  readonly isImageNoText: boolean
  readonly excerpt?: string
}

/** 持久化在 SQLite 中的单条文件归档与撤销账本记录。 */
export interface PetOrganizedEntry {
  readonly entryId: string
  readonly petId: string
  readonly sourcePath: string
  readonly targetPath: string
  readonly fileName: string
  readonly category: string
  readonly reason: string
  readonly status: 'moved' | 'refiled' | 'undone'
  readonly createdAt: number
  readonly updatedAt: number
}

/** Status filter accepted when querying the desktop file organizer history ledger. */
export type PetOrganizedEntryStatusFilter = 'moved' | 'undone' | 'all'

/** Optional read-only filter parameters for listing organized ledger entries. */
export interface PetListOrganizedEntriesRequest {
  /** Maximum number of newest-first entries to return (clamped to `1..200`, default `50`). */
  readonly limit?: number
  /** Filter by active warehouse state (`moved`, including refiled entries), `undone`, or `all`. */
  readonly status?: PetOrganizedEntryStatusFilter
  /** Optional exact semantic category folder name filter. */
  readonly category?: string
}

/** 批量收纳归档结果摘要。 */
export interface PetOrganizeBatchResult {
  readonly ok: boolean
  readonly entries: readonly PetOrganizedEntry[]
  readonly failed: readonly { readonly path: string; readonly reason: string }[]
  readonly primaryEntry?: PetOrganizedEntry
  readonly primaryCategory?: string
  readonly reason?: string
}
/** 唯一Store向界面和本包状态域发布的有界视图；不包含绝对素材路径。 */
export interface PetView {
  revision: number
  enabled: boolean
  boundSessionId: SessionId | null
  profile: PetProfile
  appearance: { id: string; version: string; revision: number; actions: { name: string; role: 'idle' | 'action' | 'speaking'; pool?: PetActionPool; category?: string }[] } | null
  growth: { enabled: boolean; currentStageId: string | null; stages: PetGrowthStage[] }
  placement: PetPlacement
  renderer: { generation: number; ready: boolean }
  command: PlaybackRecord | null
  /** 官方 Session 任务表现的只读投影；不落盘、不进入模型请求。 */
  work: PetWorkView
  /** 并行工作中的多会话摘要（最多 4 个）；仅活跃会话存在时投影，不影响 `work` 单值契约。 */
  workSessions?: readonly import('./work.ts').PetWorkSessionItem[]
  pendingAppearance: { requestId: string; id: string; version: string; revision: number; actions: { name: string; role: 'idle' | 'action' | 'speaking' }[] } | null
  /** 应用本次启动周期内首次就绪生成的单次本地问候；不落盘、不进入模型请求。 */
  startupGreeting?: { greetingId: string; generation: number; text: string; expiresAt: number } | null
}
/** 每只宠物的有界持久摘要；不包含动作、路径或人格状态。 */
export interface PetCollectionSummary {
  petId: PetId
  revision: number
  name: string
  enabled: boolean
  appearance: { id: string; version: string; revision: number } | null
  placement: PetPlacement
  growth: { enabled: boolean; currentStageId: string | null }
}
/** 集合修订与各宠物持久摘要；不含运行态。 */
export interface PetCollectionView { revision: number; pets: PetCollectionSummary[] }
/** 仅owner用户入口可变更这些设定；省略字段保留。 */
export interface PetUpdate {
  enabled?: boolean
  boundSessionId?: SessionId | null
  profile?: Partial<PetProfile>
  appearance?: { id: string; version: string }
  growth?: { enabled?: boolean; stages?: PetGrowthStage[]; currentStageId?: string | null }
  placement?: PetPlacement
}
/** 形象库的自定义版本摘要，不包含本地路径。 */
export interface PetCustomAppearance {
  id: string
  version: string
  bytes: number
  used: boolean
}

/** 形象素材上传只接收受控相对路径及编码内容。 */
export interface PetImportFile { path: string; dataBase64: string }
/** 单个已准入动作的受控读取结果。 */
export interface PetAsset { mime: 'video/webm' | 'video/quicktime'; dataBase64: string; digest: string }
/** 所有预算由插件配置显式解析，不增第三方运行时。 */
export interface PetLimits {
  /** 同一集合最多可保存的独立宠物数量上限。 */
  maxPets: number
  /** 发布到全局插件状态域与单宠视图的序列化字节上限。 */
  maxSnapshotBytes: number
  /** 导入单个形象清单 JSON 文件的最大字节上限。 */
  maxManifestBytes: number
  /** 单个动作视频素材文件的最大字节上限。 */
  maxAssetBytes: number
  /** 一次形象导入或单套形象所有动作素材累计字节上限。 */
  maxTotalAssetBytes: number
  /** 单套形象可声明的最大动作数量上限。 */
  maxAppearanceActions: number
  /** 单只宠物最多可配置的形态成长阶段数量上限。 */
  maxGrowthStages: number
  /** 单只宠物保留的已处理成长事件去重记录上限。 */
  maxGrowthEvents: number
  /** 运行期动作播放与取消回执保留的最大记录条数。 */
  maxPlaybackRecords: number
  /** 已进入终态的动作播放回执在内存中的保留毫秒数。 */
  playbackKeepMs: number
  /** 工具命令等待渲染端动作终态回执的最长超时毫秒数。 */
  actionWaitMs: number
}
/** Public outcome of a provider balance lookup. */
export type PetBalanceResult = {
  ok: true
  provider: string
  wallets: { currency: string; recharge: string; bonus: string; total: string }[]
} | {
  ok: true
  provider: string
  windows: {
    rolling?: { percent: number; capUsd?: number; resetsAt?: string }
    weekly?: { percent: number; capUsd?: number; resetsAt?: string }
    monthly: { percent: number; capUsd?: number; resetsAt?: string }
  }
  usage?: { totalTokens: number; inputTokens: number; outputTokens: number; requests: number; spentUsd: number }
} | {
  ok: false
  provider: string
  reason: 'unsupported' | 'credential-missing' | 'account-unavailable' | 'not-signed-in' | 'query-failed' | 'invalid-response'
}

/** Reversibility level guaranteed by the pet organizer ledger before applying any move. */
export type FileOrganizeReversibilityLevel = 'R1_EXACT_UNDO'

/** Single planned file move inside an R1 organizer preview plan. */
export interface FileOrganizePreviewPlanItem {
  readonly sourcePath: string
  readonly fileName: string
  readonly category: string
  readonly targetRelativePath: string
  readonly plannedDestPath: string
  readonly conflict: boolean
  readonly reason: string
  readonly matchedCustomRule: boolean
}

/** Structured R1 dry-run preview plan produced before mutating any file on disk. */
export interface FileOrganizePreviewPlan {
  readonly warehouseDir: string
  readonly items: readonly FileOrganizePreviewPlanItem[]
  readonly skippedItems: readonly import('./file-organizer-rules.ts').PetOrganizePreviewSkipItem[]
  readonly summaryByCategory: Readonly<Record<string, number>>
  readonly reversibility: FileOrganizeReversibilityLevel
  readonly skippedCount: number
  readonly conflictCount: number
  readonly totalCount: number
}
