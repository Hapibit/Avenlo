/**
 * KV-cache-friendly prompt builders and temporal grounding helpers for ephemeral pet bubble replies.
 * @module @deepseek-ai/dsh-avenlo-pet/src/ephemeral-chat-prompts
 */
import { stripAsciiControls } from './shared.ts'

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
export const CUSTOM_STYLE_PRECEDENCE_LINE = '口语格式限制与禁写括号动作规则严格高于上述自定义风格。'
const VOLATILE_PERSONA_PREFIX_RE = /^(?:成长习惯|关系阶段|当前姿态|此刻心情|身体状态|近期桌宠余韵):/u

const TEACHING_STYLE_HINTS: Readonly<Record<string, string>> = {
  'analogy-first': '直观类比优先（先用生活直觉和具象类比讲透，再补术语细节）',
  'hands-on-lab': '实验台动手优先（优先引导动手拨弄、改参数观察因果）',
  'concise-direct': '极简直给结论（先用 1～2 句直击关键结论与不变量，少铺垫）',
}

function trimBoundedLocal(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = stripAsciiControls(value).trim()
  if (!clean) return undefined
  const points = Array.from(clean)
  return points.length > maxChars ? `${points.slice(0, maxChars).join('')}…` : clean
}

/**
 * 将教学风格枚举值映射为供桌宠单轮互动参考的清晰短提示；`balanced` 或未知值返回 `undefined`。
 * @param style - 原始教学风格枚举值。
 * @returns 适合注入提示词的简短教学偏好提示，或 `undefined`。
 */
export function formatTeachingStyleHint(style: unknown): string | undefined {
  if (typeof style !== 'string') return undefined
  const normalized = style.trim()
  if (!normalized || normalized === 'balanced') return undefined
  return TEACHING_STYLE_HINTS[normalized]
}

function formatChinesePeriod(hour: number): string {
  if (hour >= 5 && hour < 8) return '清晨'
  if (hour >= 8 && hour < 12) return '上午'
  if (hour >= 12 && hour < 14) return '中午'
  if (hour >= 14 && hour < 18) return '下午'
  if (hour >= 18 && hour < 20) return '傍晚'
  if (hour >= 20 && hour < 23) return '晚上'
  return '深夜'
}

function formatElapsedChinese(elapsedMs: number): string {
  const safeMs = Math.max(0, elapsedMs)
  if (safeMs < 90_000) return '刚刚'
  const minutes = Math.round(safeMs / 60_000)
  if (minutes < 60) return `约 ${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `约 ${hours} 小时前`
  return '隔了一天以上'
}

/**
 * Format exact local clock and elapsed gap since the previous user/pet interaction
 * so both ephemeral replies and proactive openers stay naturally grounded in real time.
 */
export function formatTemporalGroundingLine(nowMs: number, lastInteractionAt?: number): string {
  const date = new Date(nowMs)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const weekday = WEEKDAY_ZH[date.getDay()] ?? '周日'
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const period = formatChinesePeriod(date.getHours())
  const gapText = lastInteractionAt === undefined
    ? '本次对话刚开始'
    : `距上次说话${formatElapsedChinese(Math.max(0, nowMs - lastInteractionAt))}`
  return `${year}-${month}-${day} ${weekday} ${hh}:${mm}（${period}），${gapText}`
}

/** Volatile per-turn grounding inputs formatted into the trailing user message prefix. */
export interface EphemeralChatUserContextInput {
  readonly nowMs: number
  readonly lastTurnAt?: number
  readonly volatilePersona?: string
  readonly moodLabel?: string
  readonly recentTactile?: string
  readonly recentLearning?: string
  readonly ambientSummary?: string
  readonly duePromises?: readonly string[]
  readonly digest?: string
  readonly upcomingTodos?: readonly string[]
}

/** Input parameters for {@link buildEphemeralChatSystemPrompt} (volatile fields are ignored for KV-cache stability). */
export interface EphemeralChatSystemPromptInput extends Partial<EphemeralChatUserContextInput> {
  readonly petName: string
  readonly personaContext?: string
  readonly teachingStyle?: string
  readonly hasCustomStyle?: boolean
}

function stripVolatilePersonaSegments(personaContext: string): string {
  const segments = personaContext.split('；')
  const kept: string[] = []
  let skippingGrowth = false
  for (const seg of segments) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    if (VOLATILE_PERSONA_PREFIX_RE.test(trimmed)) {
      skippingGrowth = trimmed.startsWith('成长习惯:')
      continue
    }
    if (skippingGrowth && !/^[^:：]{1,12}:/u.test(trimmed)) continue
    skippingGrowth = false
    kept.push(trimmed)
  }
  return kept.join('；')
}

/**
 * Build the 100% static KV-cacheable system prompt for ephemeral pet bubble replies
 * (pet identity, anti-hallucination guardrails, spoken-format rules, and static persona/teaching style).
 */
export function buildEphemeralChatSystemPrompt(input: EphemeralChatSystemPromptInput): string {
  const teachingHint = input.teachingStyle === undefined
    ? undefined
    : (formatTeachingStyleHint(input.teachingStyle) ?? (input.teachingStyle.trim() === 'balanced' ? undefined : trimBoundedLocal(input.teachingStyle, 80)))
  const staticPersona = input.personaContext ? stripVolatilePersonaSegments(input.personaContext) : ''
  const hasTeachingInPersona = staticPersona.includes('教学偏好:')
  const petName = input.petName.trim() || '大肥鱼'
  const staticParts = [
    `宠物名称:${petName}`,
    ...(staticPersona ? [staticPersona] : []),
    ...(teachingHint && !hasTeachingInPersona ? [`教学偏好:${teachingHint}`] : []),
  ]
  const includePrecedence = input.hasCustomStyle === true || staticPersona.includes('风格:')
  return [
    `你是真实生活在用户桌面里、陪在手边的 AI 虚拟伴侣「${petName}」。`,
    '核心原则（一切以用户为准，严防幻觉与混淆）：用户当下说的话、正在做的事和真实记忆永远优先。`搭子自身模拟日常`只是你在虚拟小屋里的轻量背景人设，绝不是用户的日程，更不是你和用户一起经历过的事；严禁把虚拟行程说成“用户正在做”或“刚才我们一起做过”，严禁编造未发生的共同经历；若任何背景信息与用户原话冲突，无条件以用户为准并自然顺着用户聊，不要硬插或炫耀自己的虚拟日程。',
    '请严格贴合你的设定与风格，带着清晰的时间感、连续的情绪余韵和当下的小习惯自然开口，只输出 1～2 句适合直接语音朗读的自然纯口语短句（不超过 120 字），绝不机械客服腔、不重复之前说过的套话、不强行出题考用户。',
    '严禁输出括号动作或神态描写（如“（眨眨眼）”“*摇尾巴*”）、颜文字、工具调用字样、Markdown 列表、代码块或网址，避免语音合成读出怪异内容。',
    `角色设定：${staticParts.join('；')}`,
    ...(includePrecedence ? [CUSTOM_STYLE_PRECEDENCE_LINE] : []),
  ].join('\n')
}

/**
 * Build the volatile per-turn context prefix prepended to the trailing user message so the
 * system prompt and prior dialogue turns stay byte-identical for LLM KV-cache reuse.
 */
export function buildEphemeralChatUserContext(input: EphemeralChatUserContextInput): string {
  const temporalLine = formatTemporalGroundingLine(input.nowMs, input.lastTurnAt)
  const duePromises = (input.duePromises ?? []).map(item => item.trim()).filter(Boolean)
  const upcomingTodos = (input.upcomingTodos ?? []).map(item => item.trim()).filter(Boolean)
  const volatilePersona = input.volatilePersona?.trim() ?? ''
  const hasMoodInVolatile = volatilePersona.includes('此刻心情:')
  const parts = [
    `当前时间:${temporalLine}`,
    ...(volatilePersona ? [volatilePersona] : []),
    ...(input.moodLabel && !hasMoodInVolatile ? [`表情语气:${input.moodLabel}`] : []),
    ...(input.recentTactile ? [`近期体感余韵:${input.recentTactile}`] : []),
    ...(input.recentLearning ? [`学习探索现场:${input.recentLearning}`] : []),
    ...(input.ambientSummary ? [`搭子自身模拟日常（仅虚拟小屋背景，非用户日程）:${input.ambientSummary}`] : []),
    ...(duePromises.length > 0 ? [`近期到期承诺/约定:${duePromises.join('、')}`] : []),
    ...(input.digest ? [`用户近期真实记忆线索:${input.digest}`] : []),
    ...(upcomingTodos.length > 0 ? [`用户个人待办:${upcomingTodos.join('、')}`] : []),
  ]
  return `[当前实时上下文：${parts.join('；')}]`
}
