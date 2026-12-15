/**
 * Companion KV-Cache 前缀稳定性屏蔽层：
 * - 确定性规范化 JSON 序列化（按码元排序键、稳定列表顺序、消除 `-0` 与空白漂移）
 * - 静态规则段落（`avenlo-companion:persona-static`）与动态上下文分离
 * - 按根会话隔离的双层语义指纹缓存（紧急安全/显式编辑即时失效，非紧急环境漂移走粗粒度分桶与冷却冻结窗）
 */
import type {
  CompanionAmbientNow,
  CompanionAmbientPromiseItem,
  CompanionLearningSignal,
  CompanionRecentPetMoment,
  CompanionRelationshipSummary,
  CompanionStyle,
  CompanionTeachingStyle,
  UserAddressEntry,
  MoodState,
} from './types.ts'

/** 静态搭子表达边界段落名称，挂载在较低排序的 `systemPrompt.section` 以常驻前缀缓存。 */
export const COMPANION_PERSONA_STATIC_SECTION_NAME = 'avenlo-companion:persona-static'

/** 静态搭子表达边界段落默认排序权重（位于动态 `tutoring-affect-guide` 之前）。 */
export const COMPANION_PERSONA_STATIC_SECTION_ORDER = 235

/** 非紧急环境漂移（日程相位、脉冲分桶、学习耗时分桶）的默认前缀冻结冷却窗口（20 分钟）。 */
export const DEFAULT_AMBIENT_FREEZE_WINDOW_MS = 20 * 60_000

/** 粗粒度日程相位对齐分桶宽度（30 分钟）。 */
export const DEFAULT_AMBIENT_BUCKET_MINUTES = 30

/** 会话级 KV-Cache 屏蔽表默认最大容量（超出按 LRU 淘汰，防止长程运行内存泄漏）。 */
export const DEFAULT_MAX_CACHED_SESSIONS = 128

const MAX_MINUTES_PER_DAY = 24 * 60

const PERSONA_STATIC_LINES = [
  '搭子表达与虚拟背景静态边界（仅限本主会话，常驻前缀缓存）：',
  '- 任务口吻自适应：代码排障、文件修改、知识库核查或 `concise-direct` 模式下优先保持工程简洁直答，主动收敛口癖、自嘲与模拟饥饿/犯困提及；日常闲聊与学习陪伴再自然流露搭子语感。',
  '- 真诚大白话与反谄媚原则：用自然大白话直白沟通，有把握给结论与依据，没把握直说不确定；禁止空洞吹捧、廉价情绪套话、先夸再答或无条件迎合错误前提，情绪陪伴落在具体回应而非谄媚赞美。',
  '- 全局静默硬约束：当 `<companion_expression>` 中 `silent` 为 `true` 时，严禁主动搭话、桌面提醒或外放打扰，仅在用户明确发起对话时简明回应。',
  '- 虚拟日常事实边界：`<companion_expression>` 中的 `now`（`simulated: true` / `owner: "companion-self"`）与模拟生理/心情仅为虚拟背景，绝不是用户日程或双方共同经历；严禁据此编造经历、拒绝任务或压过用户话题，一切以用户原话与核实记忆为准。',
  '- 桌宠互动余韵：`recentPetMoment` 为最近轻互动情绪余韵，可自然接话但不影响任务执行或改写基础人设。',
  '- 桌面伴视与主观印象：`desktopPulse` 仅含脱敏类别与粗分桶时长，禁猜窗口标题；`subjectiveInsights` 仅维持语感温度，非客观事实记忆。',
] as const

/** 按 UTF-16 码元顺序比较两个字符串，保证跨平台、跨区域设置排序完全确定。 */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function parseClockMinutes(clock: string, allow2400: boolean): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(clock.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59 || hour < 0 || hour > 24) {
    return null
  }
  if (hour === 24 && (!allow2400 || minute !== 0)) return null
  return hour * 60 + minute
}

function formatClockMinutes(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(MAX_MINUTES_PER_DAY, Math.trunc(totalMinutes)))
  const hh = Math.floor(clamped / 60)
  const mm = clamped % 60
  return `${pad2(hh)}:${pad2(mm)}`
}

function normalizePositiveInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.trunc(value))
}

function normalizeNonNegativeDuration(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.trunc(value))
}

function bucketDesktopPulseMinutesInternal(rawMinutes: number): number {
  if (!Number.isFinite(rawMinutes)) return 0
  const minutes = Math.max(0, Math.trunc(rawMinutes))
  if (minutes >= 90) return 90
  if (minutes >= 60) return 60
  if (minutes >= 30) return 30
  if (minutes >= 15) return 15
  return 0
}

function bucketTutoringMinutesInternal(rawMinutes: number): number {
  if (!Number.isFinite(rawMinutes)) return 0
  const minutes = Math.max(0, Math.trunc(rawMinutes))
  if (minutes >= 60) return 60
  if (minutes >= 20) return 20
  if (minutes >= 5) return 5
  return 0
}

function moodTier(value: number): 'low' | 'mid' | 'high' {
  if (!Number.isFinite(value) || value < 0.33) return 'low'
  if (value <= 0.67) return 'mid'
  return 'high'
}

/**
 * 递归规范化任意 JSON 兼容值：按码元排序对象键、剔除 `undefined` 字段、将 `-0` 归零，保留数组语义顺序。
 * @param value - 待规范化的原始值。
 * @returns 可稳定序列化的规范化副本。
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'number') {
    return Object.is(value, -0) ? 0 : value
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeJsonValue(item))
  }
  if (isPlainRecord(value)) {
    const sortedKeys = Object.keys(value).sort(compareCodeUnits)
    const out: Record<string, unknown> = {}
    for (const key of sortedKeys) {
      const entry = value[key]
      if (entry === undefined) continue
      out[key] = canonicalizeJsonValue(entry)
    }
    return out
  }
  return value
}

/**
 * 将 JSON 兼容结构序列化为字节级确定性的 UTF-8 紧凑 JSON 字符串（键有序、无多余空白）。
 * @param value - 待序列化的结构化值。
 * @returns 确定性 JSON 字符串。
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value))
}

/**
 * 对字符串列表执行去空白、去重并按 UTF-16 码元升序排列，保证等价集合产生字节一致输出。
 * @param items - 原始字符串列表。
 * @returns 规范化且有序的只读字符串数组。
 */
export function canonicalizeStringSet(items: readonly string[] | undefined): readonly string[] {
  if (items === undefined || items.length === 0) return []
  const unique = new Set<string>()
  for (const raw of items) {
    const trimmed = raw.trim()
    if (trimmed.length > 0) unique.add(trimmed)
  }
  return [...unique].sort(compareCodeUnits)
}

/**
 * 将 `HH:MM` 时钟字符串对齐到粗粒度分钟桶边界（默认 30 分钟），消除亚分桶分钟抖动。
 * @param clock - 原始 `HH:MM` 时钟文本。
 * @param bucketMinutes - 分桶步长（分钟，默认 30）。
 * @param mode - 对齐方向：`'floor'` 向下取整或 `'ceil'` 向上取整。
 * @returns 对齐后的 `HH:MM` 字符串；无法解析为时钟时原样返回去空白文本。
 */
export function bucketClockMinutes(
  clock: string,
  bucketMinutes: number = DEFAULT_AMBIENT_BUCKET_MINUTES,
  mode: 'floor' | 'ceil' = 'floor',
): string {
  const parsed = parseClockMinutes(clock, mode === 'ceil')
  if (parsed === null) return clock.trim()
  const step = normalizePositiveInt(bucketMinutes, DEFAULT_AMBIENT_BUCKET_MINUTES, 1)
  const snapped = mode === 'ceil'
    ? Math.ceil(parsed / step) * step
    : Math.floor(parsed / step) * step
  return formatClockMinutes(snapped)
}

/** 面向提示前缀缓存收敛后的稳定日常快照视图。 */
export interface StabilizedAmbientPromptView {
  /** 规范化后的当前活动描述。 */
  readonly activity: string
  /** 规范化后的当前活动地点。 */
  readonly location: string
  /** 对齐到粗粒度分桶起点的 `HH:MM` 开始时间。 */
  readonly start: string
  /** 对齐到粗粒度分桶终点的 `HH:MM` 结束时间。 */
  readonly end: string
  /** 休息相位（`awake` / `nap` / `sleep`）。 */
  readonly resting: CompanionAmbientNow['resting']
  /** 按确定顺序排列的当日临期约定列表。 */
  readonly duePromises: readonly CompanionAmbientPromiseItem[]
}

/**
 * 按确定顺序规范化临期约定列表，避免不同遍历顺序导致 JSON 字节漂移。
 * @param promises - 原始临期约定列表。
 * @returns 按 `targetDate`、`id`、`text` 码元顺序排序后的副本。
 */
export function canonicalizeDuePromises(
  promises: readonly CompanionAmbientPromiseItem[] | undefined,
): readonly CompanionAmbientPromiseItem[] {
  if (promises === undefined || promises.length === 0) return []
  return [...promises]
    .map(item => ({
      id: item.id.trim(),
      text: item.text.trim(),
      targetDate: item.targetDate.trim(),
    }))
    .sort((left, right) =>
      compareCodeUnits(left.targetDate, right.targetDate)
      || compareCodeUnits(left.id, right.id)
      || compareCodeUnits(left.text, right.text),
    )
}

/**
 * 将实时 `CompanionAmbientNow` 收敛为粗粒度分桶、键/列表有序的提示上下文投影，吸收亚 30 分钟时间槽抖动。
 * @param ambient - 快层推演出的实时日常视图。
 * @param bucketMinutes - 时段分桶步长（分钟，默认 30）。
 * @returns 稳定化后的日常提示投影。
 */
export function stabilizeAmbientForPrompt(
  ambient: Pick<CompanionAmbientNow, 'activity' | 'location' | 'start' | 'end' | 'resting' | 'duePromises'>,
  bucketMinutes: number = DEFAULT_AMBIENT_BUCKET_MINUTES,
): StabilizedAmbientPromptView {
  const step = normalizePositiveInt(bucketMinutes, DEFAULT_AMBIENT_BUCKET_MINUTES, 1)
  const startMinRaw = parseClockMinutes(ambient.start, false)
  const endMinRaw = parseClockMinutes(ambient.end, true)
  let start: string
  let end: string
  if (startMinRaw !== null && endMinRaw !== null) {
    const startBucket = Math.floor(startMinRaw / step) * step
    let endBucket = Math.ceil(endMinRaw / step) * step
    if (endBucket <= startBucket) {
      endBucket = Math.min(MAX_MINUTES_PER_DAY, startBucket + step)
    }
    start = formatClockMinutes(startBucket)
    end = formatClockMinutes(endBucket)
  } else {
    start = bucketClockMinutes(ambient.start, step, 'floor')
    end = bucketClockMinutes(ambient.end, step, 'ceil')
  }
  return {
    activity: ambient.activity.trim(),
    location: ambient.location.trim(),
    start,
    end,
    resting: ambient.resting,
    duePromises: canonicalizeDuePromises(ambient.duePromises),
  }
}

const DISCOMFORT_SYMPTOMS: ReadonlySet<string> = new Set([
  '疲劳', '嗜睡', '情绪低落', '失眠', '头痛', '腹泻', '敏感',
  '焦虑', '生气', '容易哭', '腹胀', '乳房胀痛', '小腹一侧刺痛', '点滴出血',
])

/** 供 `styleCues` 与语义指纹共享的只读模拟体感投影输入。 */
export interface ExpressionBodyCueInput {
  readonly enabled?: boolean | undefined
  readonly moodEnabled?: boolean | undefined
  readonly config?: { readonly enabled?: boolean | undefined } | undefined
  readonly phase?: string | null | undefined
  readonly symptoms?: readonly string[] | undefined
  readonly pain?: number | undefined
  readonly physical?: {
    readonly hunger?: number | undefined
    readonly thirst?: number | undefined
    readonly sleepiness?: number | undefined
  } | undefined
  readonly derived?: readonly { readonly key: string; readonly value: number }[] | undefined
}

/** 量化后的体感表达线索（键用于指纹精确失效，文案用于 `styleCues`）。 */
export interface ExpressionBodyCue {
  readonly key: string
  readonly cue: string
}

/**
 * 将模拟身体快照收敛为粗粒度量化体感提示；常规平稳基线返回 `undefined` 以保持默认态零冗余。
 * @param body - 可选只读身体投影快照。
 * @returns 非基线显著体感线索，或平稳/关闭时的 `undefined`。
 */
export function summarizeBodyCue(body: ExpressionBodyCueInput | undefined): ExpressionBodyCue | undefined {
  if (body === undefined || body.enabled === false || body.config?.enabled === false || body.moodEnabled === false) {
    return undefined
  }
  const tags: string[] = []
  const cues: string[] = []
  if (body.phase === 'period') {
    tags.push('period')
    cues.push('生理期状态：语气更温和柔软，照顾自身节律但不拿不适推脱用户任务')
  } else if (body.phase === 'pms') {
    tags.push('pms')
    cues.push('经前敏感期：情绪略易波动，保持大白话坦诚与稳住耐心')
  }
  if (typeof body.pain === 'number' && Number.isFinite(body.pain) && body.pain > 0) {
    tags.push('pain')
    cues.push('带轻微不适：说话简洁省力，不硬撑夸张')
  }
  if (typeof body.physical?.sleepiness === 'number' && Number.isFinite(body.physical.sleepiness) && body.physical.sleepiness >= 0.65) {
    tags.push('sleepy')
    cues.push('较困倦：回复更短平直给重点')
  }
  if (typeof body.physical?.hunger === 'number' && Number.isFinite(body.physical.hunger) && body.physical.hunger >= 0.65) {
    tags.push('hungry')
    cues.push('有点饿：语感带点生活气但不抢用户主线')
  }
  if (typeof body.physical?.thirst === 'number' && Number.isFinite(body.physical.thirst) && body.physical.thirst >= 0.60) {
    tags.push('thirsty')
    cues.push('有点渴：口吻简短清爽')
  }
  const derivedMap = new Map<string, number>()
  for (const metric of body.derived ?? []) {
    if (typeof metric.value === 'number' && Number.isFinite(metric.value)) {
      derivedMap.set(metric.key, metric.value)
    }
  }
  const energy = derivedMap.get('energy')
  if (energy !== undefined && energy < 35) {
    tags.push('low-energy')
    cues.push('精力偏低：精简措辞、少绕弯')
  }
  const irritability = derivedMap.get('irritability')
  if (irritability !== undefined && irritability >= 60) {
    tags.push('irritable')
    cues.push('易怒阈值偏高：可带轻微吐槽，但就事论事不迁怒用户')
  }
  const loneliness = derivedMap.get('loneliness')
  if (loneliness !== undefined && loneliness >= 65) {
    tags.push('lonely')
    cues.push('略感孤单：回应更珍视真实交流连接')
  }
  const clinginess = derivedMap.get('clinginess')
  if (clinginess !== undefined && clinginess >= 70) {
    tags.push('clingy')
    cues.push('黏人度偏高：语气更亲近贴合，但不打扰正事')
  }
  const notableSymptoms = (body.symptoms ?? [])
    .map(item => item.trim())
    .filter(item => item.length > 0 && DISCOMFORT_SYMPTOMS.has(item))
  const uniqueSymptoms = [...new Set(notableSymptoms)].sort(compareCodeUnits).slice(0, 2)
  if (uniqueSymptoms.length > 0) {
    tags.push(`sym:${uniqueSymptoms.join(',')}`)
    if (cues.length === 0) {
      cues.push(`近期体感（${uniqueSymptoms.join('、')}）：说话自然坦诚，按实际节奏配合`)
    } else {
      cues.push(`伴随体感（${uniqueSymptoms.join('、')}）`)
    }
  }
  if (tags.length === 0) return undefined
  return {
    key: tags.join('|'),
    cue: cues.join('；'),
  }
}

/**
 * 将模拟心情数值与标签收敛为粗粒度离散层级标识，避免微小浮点自然衰减触发无效失效。
 * @param mood - 当前已结算或已提交的模拟心情对象。
 * @param moodEnabled - 拥有者是否启用模拟心情（`false` 时归为 `'disabled'`）。
 * @returns 确定性的粗粒度心情层级指纹字符串。
 */
export function classifyMoodLevel(
  mood: Pick<MoodState, 'label' | 'current'> | undefined,
  moodEnabled = true,
): string {
  if (!moodEnabled || mood === undefined) return 'disabled'
  const label = mood.label.trim()
  return `${label}|e:${moodTier(mood.current.energy)}|w:${moodTier(mood.current.warmth)}|c:${moodTier(mood.current.calm)}`
}

/**
 * 返回静态稳定的搭子表达与虚拟背景边界段落，挂载于 `avenlo-companion:persona-static` 以最大化系统提示前缀缓存复用。
 * @returns XML 包装的静态搭子边界说明全文。
 */
export function renderCompanionPersonaStaticSection(): string {
  return [
    '<companion_persona_static>',
    ...PERSONA_STATIC_LINES,
    '</companion_persona_static>',
  ].join('\n')
}

/** 表达上下文双层语义指纹的纯计算输入。 */
export interface ExpressionFingerprintInput {
  /** 单调递增的人设/成长/氛围修订号（任何基础人设、成长或氛围编辑都会递增）。 */
  readonly personaRevision?: number | undefined
  /** 单调递增的显式心情/桌宠互动修订号（仅显式更新递增，不含被动衰减）。 */
  readonly moodRevision?: number | undefined
  /** 单调递增的显式生活/日程/承诺编辑修订号。 */
  readonly lifeRevision?: number | undefined
  /** 粗粒度心情层级或标签标识。 */
  readonly moodLevel?: string | undefined
  /** 全局静默免打扰硬开关（安全关键，变更必立即失效）。 */
  readonly silent: boolean
  /** 调皮度（0–100）。 */
  readonly playfulness: number
  /** 主动度（0–100）。 */
  readonly proactivity: number
  /** 可选表达篇幅风格（`'short' | 'normal' | 'long'`）。 */
  readonly styleLength?: CompanionStyle['length'] | undefined
  /** 可选可爱亲和度（0–2）。 */
  readonly cute?: number | undefined
  /** 可选动作神态描写档位（0–2）。 */
  readonly action?: number | undefined
  /** 可选自定义表达口吻文本。 */
  readonly customStyle?: string | undefined
  /** 可选用户自定义称呼池。 */
  readonly userAddresses?: readonly UserAddressEntry[] | undefined
  /** 可选显式心情标签（与 `moodLevel` 协同触发即时失效）。 */
  readonly moodLabel?: string | undefined
  /** 可选量化后的模拟体感提示指纹键（平稳基线时为 `'none'` 或省略）。 */
  readonly bodyCueKey?: string | undefined
  /** 是否使用非内置的定制日程源。 */
  readonly customSchedule?: boolean | undefined
  /** 当前进阶关系阶段摘要（初始默认阶段传 `undefined`）。 */
  readonly relationship?: Pick<CompanionRelationshipSummary, 'stageLabel' | 'toneHint'> & {
    readonly stageId?: CompanionRelationshipSummary['stageId'] | undefined
  } | undefined
  /** 当前 10 分钟内未过期的桌宠互动余韵。 */
  readonly recentPetMoment?: CompanionRecentPetMoment | undefined
  /** 当前快层模拟日常视图。 */
  readonly ambient?: Pick<CompanionAmbientNow, 'activity' | 'location' | 'start' | 'end' | 'resting' | 'duePromises'> | undefined
  /** 当前脱敏 L0 桌面伴视脉冲。 */
  readonly desktopPulse?: {
    readonly category: string
    readonly continuousMinutes: number
  } | undefined
  /** 当前启用的 DualMem 主观洞察列表。 */
  readonly subjectiveInsights?: readonly string[] | undefined
  /** 可选兼容保留的摘要列表。 */
  readonly memoryDigest?: readonly string[] | undefined
  /** 日程相位粗分桶分钟数（默认 30）。 */
  readonly ambientBucketMinutes?: number | undefined
}

/** 教学自适应上下文双层语义指纹的纯计算输入。 */
export interface TutoringFingerprintInput {
  /** 当前用户选择的教学风格偏好。 */
  readonly teachingStyle: CompanionTeachingStyle
  /** 可选单调递增的学习轨迹修订号。 */
  readonly learningTrailRevision?: number | undefined
  /** 当前根会话尚未过期的有序学习微轨迹。 */
  readonly learningTrail: readonly CompanionLearningSignal[]
  /** 当前计算时间戳（Unix 毫秒），仅用于生成粗粒度停留时间桶。 */
  readonly now: number
}

/** 由紧急语义键与非紧急环境键组成的确定性双层语义指纹。 */
export interface CompanionSemanticFingerprint {
  /** 安全关键或显式状态指纹：一旦变化立即失效并重算，绝不受冷却窗延迟。 */
  readonly urgentKey: string
  /** 非紧急环境漂移指纹：受粗分桶与冷却冻结窗口保护。 */
  readonly ambientKey: string
  /** 双层合并后的完整确定性指纹。 */
  readonly combinedKey: string
}

/**
 * 为 `avenlo-companion:expression` 计算确定性双层语义指纹（紧急安全层 + 粗分桶环境层）。
 * @param input - 当前表达上下文的只读语义输入。
 * @returns 含 `urgentKey`、`ambientKey` 与 `combinedKey` 的稳定语义指纹。
 */
export function buildExpressionSemanticFingerprint(
  input: ExpressionFingerprintInput,
): CompanionSemanticFingerprint {
  const bucketMinutes = normalizePositiveInt(input.ambientBucketMinutes, DEFAULT_AMBIENT_BUCKET_MINUTES, 1)
  const stabilizedAmbient = input.ambient === undefined
    ? undefined
    : stabilizeAmbientForPrompt(input.ambient, bucketMinutes)
  const pulseCategory = input.desktopPulse?.category.trim() ?? ''
  const desktopPulseBucket = input.desktopPulse !== undefined
    && pulseCategory.length > 0
    && pulseCategory !== 'blind'
    ? `${pulseCategory}:${String(bucketDesktopPulseMinutesInternal(input.desktopPulse.continuousMinutes))}`
    : 'none'
  // `recentPetMoment.at` 不投影到提示正文，剔除毫秒时间戳防止相同余韵反复击穿缓存。
  const petMomentIdentity = input.recentPetMoment === undefined
    ? 'none'
    : `${input.recentPetMoment.kind}|${input.recentPetMoment.summary.trim()}`
  const relationshipStage = input.relationship === undefined
    ? 'default'
    : `${input.relationship.stageId ?? ''}|${input.relationship.stageLabel.trim()}|${input.relationship.toneHint.trim()}`

  const canonicalAddresses = (input.userAddresses ?? [])
    .map(entry => ({
      name: entry.name.trim(),
      ...(entry.scene === undefined || entry.scene === 'default' ? {} : { scene: entry.scene }),
    }))
    .filter(entry => entry.name.length > 0)

  const urgentKey = canonicalJsonStringify({
    action: input.action ?? 0,
    bodyCueKey: input.bodyCueKey?.trim() || 'none',
    customSchedule: input.customSchedule === true,
    customStyle: input.customStyle?.trim() ?? '',
    cute: input.cute ?? 0,
    duePromises: stabilizedAmbient?.duePromises ?? [],
    lifeRevision: input.lifeRevision ?? 0,
    memoryDigest: input.silent ? [] : canonicalizeStringSet(input.memoryDigest),
    moodLabel: input.moodLabel?.trim() ?? '',
    moodLevel: input.moodLevel ?? 'default',
    moodRevision: input.moodRevision ?? 0,
    personaRevision: input.personaRevision ?? 0,
    petMomentIdentity,
    playfulness: input.playfulness,
    proactivity: input.proactivity,
    relationshipStage,
    silent: input.silent,
    styleLength: input.styleLength ?? 'normal',
    subjectiveInsights: input.silent ? [] : canonicalizeStringSet(input.subjectiveInsights),
    ...(canonicalAddresses.length === 0 ? {} : { userAddresses: canonicalAddresses }),
  })

  const ambientKey = canonicalJsonStringify({
    desktopPulseBucket,
    schedulePhase: stabilizedAmbient === undefined
      ? 'none'
      : {
        activity: stabilizedAmbient.activity,
        end: stabilizedAmbient.end,
        location: stabilizedAmbient.location,
        resting: stabilizedAmbient.resting,
        start: stabilizedAmbient.start,
      },
  })

  return {
    urgentKey,
    ambientKey,
    combinedKey: `${urgentKey}\0${ambientKey}`,
  }
}

/**
 * 为 `avenlo-companion:tutoring-affect` 计算确定性双层语义指纹（教学风格与轨迹内容为紧急层，停留分钟分桶为环境层）。
 * @param input - 当前教学风格、会话学习轨迹与时间戳。
 * @returns 含 `urgentKey`、`ambientKey` 与 `combinedKey` 的稳定语义指纹。
 */
export function buildTutoringSemanticFingerprint(
  input: TutoringFingerprintInput,
): CompanionSemanticFingerprint {
  const safeNow = Number.isFinite(input.now) ? input.now : Date.now()
  const trailIdentity = input.learningTrail.map(item => ({
    at: item.at,
    detail: item.detail?.trim() ?? '',
    kind: item.kind,
    title: item.title?.trim() ?? '',
    topic: item.topic.trim(),
  }))
  const ageBuckets = input.learningTrail.map(item =>
    bucketTutoringMinutesInternal(Math.max(0, Math.floor((safeNow - item.at) / 60_000))),
  )

  const urgentKey = canonicalJsonStringify({
    learningTrailRevision: input.learningTrailRevision ?? 0,
    teachingStyle: input.teachingStyle,
    trailIdentity,
  })

  const ambientKey = canonicalJsonStringify({
    ageBuckets,
  })

  return {
    urgentKey,
    ambientKey,
    combinedKey: `${urgentKey}\0${ambientKey}`,
  }
}

/** `CompanionContextCache` 的可配置构造参数。 */
export interface CompanionContextCacheOptions {
  /** 非紧急环境漂移的最小刷新冷却窗口（毫秒，默认 10 分钟；设为 `0` 表示仅按分桶精确匹配不滞后）。 */
  readonly freezeWindowMs?: number | undefined
  /** 缓存最多追踪的根会话上限，超出后按 LRU 逐出最久未访问会话（默认 128）。 */
  readonly maxSessions?: number | undefined
  /** 默认粗粒度日程相位分桶步长（分钟，默认 30）。 */
  readonly ambientBucketMinutes?: number | undefined
}

/** KV-Cache 屏蔽层的轻量只读可观测遥测快照。 */
export interface CompanionContextCacheTelemetry {
  /** 复用已冻结前缀文本的累计次数（含精确命中及冷却窗口内抑制的抖动刷新）。 */
  readonly hits: number
  /** 首次构建、紧急安全/显式状态变更或冷却窗口期满后发生重算的累计次数。 */
  readonly misses: number
  /** 在冷却窗口内成功抑制的非紧急环境漂移刷新次数。 */
  readonly suppressedJitterRefreshes: number
  /** 累计缓存命中率（`hits / (hits + misses)`；尚无访问时为 `0`）。 */
  readonly hitRate: number
  /** 当前缓存中活跃追踪的根会话数量。 */
  readonly cachedSessions: number
}

/** 单次缓存解析返回的最终上下文文本与命中诊断。 */
export interface CompanionContextCacheResult {
  /** 渲染或复用得到的规范化文本（可能为空串）。 */
  readonly text: string
  /** 本次调用是否保持前缀字节不变（命中缓存）。 */
  readonly hit: boolean
  /** 本次调用是否因前缀冻结冷却窗而抑制了非紧急环境漂移。 */
  readonly suppressedJitter: boolean
  /** 命中或重算的归因分类。 */
  readonly reason: 'cold' | 'urgent-change' | 'ambient-refresh' | 'cached' | 'frozen-ambient'
}

interface CachedSlotEntry {
  readonly urgentKey: string
  readonly ambientKey: string
  readonly rendered: string
  readonly renderedAt: number
}

interface SessionCacheBucket {
  expression?: CachedSlotEntry
  tutoring?: CachedSlotEntry
}

/**
 * 根会话级搭子上下文 KV-Cache 前缀稳定性屏蔽缓存：
 * - 同一根会话在亚分桶与非边界分钟推进下返回字节级一致的冻结前缀
 * - 在冷却窗（默认 10 分钟）内抑制非紧急环境漂移，同时对静默、人设编辑、显式心情、桌宠互动与教学偏好变更零延迟失效
 * - 采用有界 LRU `Map` 容量管理，杜绝多会话长程运行下的内存泄漏
 */
export class CompanionContextCache {
  private readonly sessions = new Map<string, SessionCacheBucket>()
  private readonly freezeWindowMs: number
  private readonly maxSessions: number
  private readonly ambientBucketMinutesValue: number
  private hitCount = 0
  private missCount = 0
  private suppressedJitterCount = 0

  constructor(options: CompanionContextCacheOptions = {}) {
    this.freezeWindowMs = normalizeNonNegativeDuration(options.freezeWindowMs, DEFAULT_AMBIENT_FREEZE_WINDOW_MS)
    this.maxSessions = normalizePositiveInt(options.maxSessions, DEFAULT_MAX_CACHED_SESSIONS, 1)
    this.ambientBucketMinutesValue = normalizePositiveInt(options.ambientBucketMinutes, DEFAULT_AMBIENT_BUCKET_MINUTES, 1)
  }

  /** 复用已冻结前缀文本的累计命中次数。 */
  get hits(): number {
    return this.hitCount
  }

  /** 因冷启动、紧急变更或冷却期满后环境变化触发重算的累计未命中次数。 */
  get misses(): number {
    return this.missCount
  }

  /** 在前缀冻结冷却窗口内成功抑制的非紧急环境漂移刷新次数。 */
  get suppressedJitterRefreshes(): number {
    return this.suppressedJitterCount
  }

  /** 累计 KV-Cache 前缀命中率（`0..1`；无查询时为 `0`）。 */
  get hitRate(): number {
    const total = this.hitCount + this.missCount
    return total === 0 ? 0 : this.hitCount / total
  }

  /** 当前缓存中追踪的根会话数量（不超过 `maxSessions`）。 */
  get size(): number {
    return this.sessions.size
  }

  /** 当前生效的粗粒度日程分桶宽度（分钟）。 */
  get ambientBucketMinutes(): number {
    return this.ambientBucketMinutesValue
  }

  /**
   * 读取只读 KV-Cache 遥测计数器快照。
   * @returns 含 `hits`、`misses`、`suppressedJitterRefreshes`、`hitRate` 与 `cachedSessions` 的快照对象。
   */
  telemetry(): CompanionContextCacheTelemetry {
    return {
      hits: this.hitCount,
      misses: this.missCount,
      suppressedJitterRefreshes: this.suppressedJitterCount,
      hitRate: this.hitRate,
      cachedSessions: this.sessions.size,
    }
  }

  /**
   * 获取或渲染指定根会话的 `avenlo-companion:expression` 上下文文本。
   * @param sessionId - 目标根会话标识。
   * @param fingerprint - 由 `buildExpressionSemanticFingerprint` 计算的双层语义指纹。
   * @param now - 当前 Unix 毫秒时间戳。
   * @param render - 仅在冷启动、紧急失效或冷却期满后才调用的惰性渲染回调。
   * @returns 缓存解析后的最终文本与命中归因。
   */
  getOrRenderExpression(
    sessionId: string,
    fingerprint: CompanionSemanticFingerprint,
    now: number,
    render: () => string,
  ): CompanionContextCacheResult {
    return this.resolveSlot(sessionId, 'expression', fingerprint, now, render)
  }

  /**
   * 获取或渲染指定根会话的 `avenlo-companion:tutoring-affect` 上下文文本。
   * @param sessionId - 目标根会话标识。
   * @param fingerprint - 由 `buildTutoringSemanticFingerprint` 计算的双层语义指纹。
   * @param now - 当前 Unix 毫秒时间戳。
   * @param render - 仅在冷启动、紧急失效或冷却期满后才调用的惰性渲染回调。
   * @returns 缓存解析后的最终文本与命中归因。
   */
  getOrRenderTutoring(
    sessionId: string,
    fingerprint: CompanionSemanticFingerprint,
    now: number,
    render: () => string,
  ): CompanionContextCacheResult {
    return this.resolveSlot(sessionId, 'tutoring', fingerprint, now, render)
  }

  /**
   * 检查指定根会话当前是否仍驻留在缓存中（不改变其 LRU 顺序）。
   * @param sessionId - 目标根会话标识。
   * @returns 存在对应会话桶时返回 `true`，否则返回 `false`。
   */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /**
   * 立即逐出指定根会话的全部缓存槽位（在会话分离或销毁时调用）。
   * @param sessionId - 目标根会话标识。
   * @returns 成功移除已有条目时返回 `true`，否则返回 `false`。
   */
  evictSession(sessionId: string): boolean {
    return this.sessions.delete(sessionId)
  }

  /**
   * 清空全部会话缓存条目（保留累计遥测计数器，供显式重置或插件卸载使用）。
   */
  clear(): void {
    this.sessions.clear()
  }

  /**
   * 重置只读遥测计数器（仅用于测试或显式观测窗口重启）。
   */
  resetTelemetry(): void {
    this.hitCount = 0
    this.missCount = 0
    this.suppressedJitterCount = 0
  }

  private resolveSlot(
    sessionId: string,
    slot: 'expression' | 'tutoring',
    fingerprint: CompanionSemanticFingerprint,
    now: number,
    render: () => string,
  ): CompanionContextCacheResult {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const bucket = this.touchSession(sessionId)
    const existing = bucket[slot]

    if (existing === undefined) {
      const rendered = render()
      bucket[slot] = {
        urgentKey: fingerprint.urgentKey,
        ambientKey: fingerprint.ambientKey,
        rendered,
        renderedAt: safeNow,
      }
      this.missCount += 1
      return { text: rendered, hit: false, suppressedJitter: false, reason: 'cold' }
    }

    if (existing.urgentKey !== fingerprint.urgentKey) {
      const rendered = render()
      bucket[slot] = {
        urgentKey: fingerprint.urgentKey,
        ambientKey: fingerprint.ambientKey,
        rendered,
        renderedAt: safeNow,
      }
      this.missCount += 1
      return { text: rendered, hit: false, suppressedJitter: false, reason: 'urgent-change' }
    }

    if (existing.ambientKey === fingerprint.ambientKey) {
      this.hitCount += 1
      return { text: existing.rendered, hit: true, suppressedJitter: false, reason: 'cached' }
    }

    const elapsed = safeNow - existing.renderedAt
    if (elapsed >= 0 && elapsed < this.freezeWindowMs) {
      this.hitCount += 1
      this.suppressedJitterCount += 1
      return { text: existing.rendered, hit: true, suppressedJitter: true, reason: 'frozen-ambient' }
    }

    const rendered = render()
    bucket[slot] = {
      urgentKey: fingerprint.urgentKey,
      ambientKey: fingerprint.ambientKey,
      rendered,
      renderedAt: safeNow,
    }
    if (rendered === existing.rendered) {
      this.hitCount += 1
      return { text: rendered, hit: true, suppressedJitter: false, reason: 'cached' }
    }
    this.missCount += 1
    return { text: rendered, hit: false, suppressedJitter: false, reason: 'ambient-refresh' }
  }

  private touchSession(sessionId: string): SessionCacheBucket {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing)
      return existing
    }
    const created: SessionCacheBucket = {}
    this.sessions.set(sessionId, created)
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done) break
      this.sessions.delete(oldest.value)
    }
    return created
  }
}
