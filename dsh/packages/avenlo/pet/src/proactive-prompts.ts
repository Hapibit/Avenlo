/**
 * Prompt builders, action-hint mapping, and quick-chat action chips for `ProactiveEngine`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetBubbleAction } from './desktop.ts'
import { formatTemporalGroundingLine } from './ephemeral-chat.ts'
import { buildQuickChatBubbleActions, collapseWhitespace } from './shared.ts'
import type { PetNoticeActionHint } from './types.ts'

/** Supported proactive opener trigger kinds evaluated by `ProactiveEngine`. */
export type ProactiveMoment =
  | 'daily-first-open'
  | 'next-day-continuation'
  | 'late-night-anger'
  | 'ambient-checkin'
  | 'afk-welcome'
  | 'focus-to-video'
  | 'ide-terminal-stuck'
  | 'schedule-shift'

/** Cooldown duration (7 days) before the same memory digest item may be surfaced again. */
export const DIGEST_HOOK_COOLDOWN_MS = 7 * 24 * 60 * 60_000

/** Individual memory digest entry with stable cooldown identity. */
export interface ProactiveDigestItem {
  readonly id: string
  readonly kind?: string
  readonly text: string
}

/** Input digest snapshot inspected to select a non-cooling continuation hook. */
export interface ProactiveDigestInput {
  readonly summary?: string
  readonly recentTopics?: readonly string[]
  readonly openThreads?: readonly string[]
  readonly promises?: readonly string[]
  readonly moodHint?: string
  readonly items?: readonly ProactiveDigestItem[]
}

/** Selected memory digest hook ready for prompt grounding and cooldown tracking. */
export interface PickedDigestHook {
  readonly id: string
  readonly text: string
}

/** Classification of a recent interactive-explanation learning highlight. */
export type ProactiveLearningHighlightKind = 'explored' | 'aha' | 'confused'

/** Bounded recent learning highlight item surfaced to proactive openers. */
export interface ProactiveLearningHighlight {
  readonly topic: string
  readonly title?: string
  readonly kind: ProactiveLearningHighlightKind
  readonly at?: number
}

const LEARNING_HIGHLIGHT_PRIORITY: Readonly<Record<ProactiveLearningHighlightKind, number>> = {
  confused: 0,
  aha: 1,
  explored: 2,
}

const LEARNING_HIGHLIGHT_MOMENTS = new Set<ProactiveMoment>([
  'next-day-continuation',
  'afk-welcome',
  'ambient-checkin',
])

const VALID_LEARNING_HIGHLIGHT_KINDS: ReadonlySet<string> = new Set<ProactiveLearningHighlightKind>([
  'confused',
  'aha',
  'explored',
])

/**
 * 将最近 1–2 条未解卡点（`confused`）或共学亮点（`aha` / `explored`）整理为轻柔背景线索。
 * 优先保留未解卡点，其次共学顿悟与探索；绝不包含任何考核或强迫学习指令。
 * @param highlights - 近期共学亮点列表。
 * @returns 格式化后的轻柔背景提示文本，无有效条目时返回 `undefined`。
 */
export function formatLearningHighlightsNote(
  highlights: readonly ProactiveLearningHighlight[] | undefined,
): string | undefined {
  if (highlights === undefined || highlights.length === 0) return undefined
  const normalized: {
    readonly topic: string
    readonly title?: string
    readonly kind: ProactiveLearningHighlightKind
    readonly at: number
    readonly index: number
  }[] = []
  for (const [index, entry] of highlights.entries()) {
    if (!VALID_LEARNING_HIGHLIGHT_KINDS.has(entry.kind)) continue
    const cleanTopic = Array.from(collapseWhitespace(entry.topic)).slice(0, 28).join('')
    if (!cleanTopic) continue
    const cleanTitle = typeof entry.title === 'string'
      ? Array.from(collapseWhitespace(entry.title)).slice(0, 24).join('')
      : ''
    const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Number.NEGATIVE_INFINITY
    normalized.push({
      topic: cleanTopic,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      kind: entry.kind,
      at,
      index,
    })
  }
  if (normalized.length === 0) return undefined

  normalized.sort((a, b) => {
    const prioDiff = LEARNING_HIGHLIGHT_PRIORITY[a.kind] - LEARNING_HIGHLIGHT_PRIORITY[b.kind]
    if (prioDiff !== 0) return prioDiff
    if (b.at !== a.at) return b.at - a.at
    return a.index - b.index
  })

  const picked: string[] = []
  const seenTopics = new Set<string>()
  for (const item of normalized) {
    if (seenTopics.has(item.topic)) continue
    seenTopics.add(item.topic)
    const label = item.title && !item.topic.includes(item.title) ? `${item.title}（${item.topic}）` : item.topic
    const tag = item.kind === 'confused'
      ? '之前卡壳未解'
      : item.kind === 'aha'
        ? '刚豁然开朗'
        : '最近一起探索过'
    picked.push(`「${label}」（${tag}）`)
    if (picked.length >= 2) break
  }
  if (picked.length === 0) return undefined
  return `近期共学线索:${picked.join('、')}（仅作轻柔背景，绝不考核出题、不强迫学习，不适合提就自然略过或回复 [SKIP]）`
}

/** 搭子本地零 Token 提醒的 4 档性格语态。 */
export type CompanionVoiceTier = 'calm' | 'playful' | 'sassy' | 'concise'

/** 从 `avenloCompanion` 风格配置读取的只读语态参数。 */
export interface CompanionStyleVoiceInput {
  readonly playfulness?: number
  readonly cute?: number
  readonly sass?: number
}

/**
 * 将 `avenloCompanion` 风格参数（`playfulness` / `cute` / `sass`）映射为 4 档本地语态：
 * - `calm`（沉稳温和）
 * - `playful`（轻松俏皮，默认）
 * - `sassy`（傲娇毒舌）
 * - `concise`（简短直白）
 * @param style - 搭子风格参数快照。
 * @returns 归一化后的本地语态档位。
 */
export function resolveCompanionVoiceTier(style?: CompanionStyleVoiceInput): CompanionVoiceTier {
  if (style === undefined) return 'playful'
  const rawPlayfulness = typeof style.playfulness === 'number' && Number.isFinite(style.playfulness)
    ? style.playfulness
    : undefined
  const rawSass = typeof style.sass === 'number' && Number.isFinite(style.sass)
    ? style.sass
    : undefined
  const rawCute = typeof style.cute === 'number' && Number.isFinite(style.cute)
    ? style.cute
    : undefined

  const playfulness = rawPlayfulness !== undefined
    ? Math.max(0, Math.min(100, rawPlayfulness))
    : rawSass !== undefined
      ? (rawSass <= 0 ? 15 : rawSass === 1 ? 50 : 85)
      : 50
  const sass = rawSass !== undefined
    ? Math.max(0, Math.min(2, Math.round(rawSass)))
    : (playfulness <= 25 ? 0 : playfulness >= 70 ? 2 : 1)
  const cute = rawCute !== undefined ? Math.max(0, Math.min(2, Math.round(rawCute))) : 1

  if ((playfulness >= 70 || sass >= 2) && cute < 2) return 'sassy'
  if (cute <= 0) return 'concise'
  if (playfulness <= 25 || sass <= 0) return 'calm'
  return 'playful'
}

/** Zero-token daytime check-in fallback lines keyed by companion voice tier. */
export const AMBIENT_CHECKIN_FALLBACK_LINES_BY_TIER: Readonly<Record<CompanionVoiceTier, readonly [string, ...string[]]>> = {
  calm: [
    '一直在桌边陪着你，忙累了可以稍微歇一口气。',
    '手头的事稳步推进就好，有需要随时叫我。',
    '安静待在这儿陪你一会儿，不用着急。',
  ],
  playful: [
    '桌角冒个小泡～累了的话随时戳我歇两分钟呀。',
    '在书桌旁安静陪着你呢，有想聊的随时喊我～',
    '刚溜达了一圈回来，今天进展还顺利吗？',
  ],
  sassy: [
    '喂，都多久没冒泡了，真当我只是桌面摆件啊？',
    '路过瞄一眼，别硬撑着，歇两分钟又不会怎样。',
    '咳，只是顺便看看你还在不在，才不是专门来找你聊天的。',
  ],
  concise: [
    '在桌边，有事直接喊我。',
    '忙完这段记得歇一会儿。',
    '需要搭把手随时说。',
  ],
}

/**
 * Retrieve the zero-token ambient check-in fallback lines for the requested companion voice tier.
 * @param tier - Companion voice style tier (defaults to `'playful'`).
 * @returns Non-empty tuple of fallback check-in lines.
 */
export function getAmbientCheckinFallbackLines(
  tier: CompanionVoiceTier = 'playful',
): readonly [string, ...string[]] {
  return AMBIENT_CHECKIN_FALLBACK_LINES_BY_TIER[tier]
}

/**
 * Remove ASCII control characters and collapse runs of whitespace for prompt-safe text grounding.
 * @param value - Raw text string.
 * @returns Single-line trimmed text string.
 */
export function quickChatPair(draft: string, sessionId?: SessionId | null): readonly PetBubbleAction[] {
  const trimmedDraft = Array.from(collapseWhitespace(draft)).slice(0, 220).join('')
  return buildQuickChatBubbleActions(trimmedDraft, sessionId)
}

function readSurfacedAt(
  surfacedAtById: Readonly<Record<string, number>> | ReadonlyMap<string, number> | undefined,
  id: string,
): number | undefined {
  if (surfacedAtById === undefined) return undefined
  if (surfacedAtById instanceof Map) {
    const map = surfacedAtById as ReadonlyMap<string, number>
    return map.get(id)
  }
  return Object.hasOwn(surfacedAtById, id) ? (surfacedAtById as Readonly<Record<string, number>>)[id] : undefined
}

/**
 * Normalize a memory digest hook label to a bounded single-line snippet (up to 36 code points)
 * and resolve its stable cooldown key (`rawId` when non-empty, otherwise `legacy:<bounded>`).
 * @param rawId - Optional persisted digest item identifier.
 * @param rawText - Raw digest item text.
 * @returns Normalized `{ id, text }` pair (with `text` empty when `rawText` is blank).
 */
export function normalizeDigestHookKey(
  rawId: string | undefined,
  rawText: string,
): PickedDigestHook {
  const bounded = Array.from(collapseWhitespace(rawText)).slice(0, 36).join('')
  const id = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : `legacy:${bounded}`
  return { id, text: bounded }
}

function isDigestKeyCooling(
  key: string,
  surfacedAtById: Readonly<Record<string, number>> | ReadonlyMap<string, number> | undefined,
  nowMs: number,
): boolean {
  const surfacedAt = readSurfacedAt(surfacedAtById, key)
  return surfacedAt !== undefined && Number.isFinite(surfacedAt) && nowMs - surfacedAt < DIGEST_HOOK_COOLDOWN_MS
}

/**
 * Determine whether a memory digest entry is currently inside its 7-day cooldown window.
 * @param rawId - Optional persisted digest item identifier.
 * @param rawText - Raw digest item text used to derive the fallback `legacy:` key when `rawId` is absent.
 * @param surfacedAtById - Optional map or record of `digestId -> lastSurfacedEpochMs`.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @returns `true` when the normalized digest key was surfaced within `DIGEST_HOOK_COOLDOWN_MS`.
 */
export function isDigestHookCooling(
  rawId: string | undefined,
  rawText: string,
  surfacedAtById: Readonly<Record<string, number>> | ReadonlyMap<string, number> | undefined,
  nowMs = Date.now(),
): boolean {
  return isDigestKeyCooling(normalizeDigestHookKey(rawId, rawText).id, surfacedAtById, nowMs)
}

/**
 * Pick the highest-priority memory digest hook that is not currently inside its 7-day cooldown window.
 * @param digest - Optional memory digest snapshot.
 * @param surfacedAtById - Optional map or record of `digestId -> lastSurfacedEpochMs`.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @returns Selected digest hook, or `undefined` when none is eligible.
 */
export function pickDigestHook(
  digest: ProactiveDigestInput | undefined,
  surfacedAtById?: Readonly<Record<string, number>> | ReadonlyMap<string, number>,
  nowMs = Date.now(),
): PickedDigestHook | undefined {
  if (digest === undefined) return undefined
  const candidates: PickedDigestHook[] = []
  const seenTexts = new Set<string>()
  const pushCandidate = (rawId: string | undefined, rawText: string | undefined): void => {
    if (typeof rawText !== 'string') return
    const normalized = normalizeDigestHookKey(rawId, rawText)
    if (!normalized.text || seenTexts.has(normalized.text)) return
    seenTexts.add(normalized.text)
    candidates.push(normalized)
  }

  if (digest.items !== undefined && digest.items.length > 0) {
    for (const item of digest.items) {
      pushCandidate(item.id, item.text)
    }
  } else {
    for (const text of digest.promises ?? []) pushCandidate(undefined, text)
    for (const text of digest.openThreads ?? []) pushCandidate(undefined, text)
    for (const text of digest.recentTopics ?? []) pushCandidate(undefined, text)
    pushCandidate(undefined, digest.summary)
  }

  for (const candidate of candidates) {
    if (isDigestKeyCooling(candidate.id, surfacedAtById, nowMs)) {
      continue
    }
    return candidate
  }
  return undefined
}

const PROACTIVE_ACTION_HINTS: Readonly<Record<string, PetNoticeActionHint>> = {
  'afk-welcome': 'greet',
  'daily-first-open': 'greet',
  'next-day-continuation': 'greet',
  'next-day-digest': 'greet',
  'focus-to-video': 'tease',
  'ide-terminal-stuck': 'comfort',
  'late-night-anger': 'scold',
  'late-night-grind': 'scold',
  'neglected-3h': 'care',
}

/**
 * Map a proactive moment + current companion activity to an expressive body action hint.
 * @param moment - Proactive trigger kind identifier.
 * @param ambientActivity - Optional current simulated companion activity label.
 * @returns Expressive body action hint for the pet renderer.
 */
export function resolveProactiveActionHint(
  moment: string,
  ambientActivity?: string,
): PetNoticeActionHint {
  if (moment === 'schedule-shift') {
    const text = ambientActivity?.trim() ?? ''
    if (/餐|吃|饭|食|喝|茶/u.test(text)) return 'hungry'
    if (/睡|眠|休憩|小憩|午休/u.test(text)) return 'sleepy'
    return 'care'
  }
  return PROACTIVE_ACTION_HINTS[moment] ?? 'greet'
}

const QUICK_CHAT_DRAFTS: Readonly<Record<string, (petName: string) => string>> = {
  'late-night-anger': () => '别生气别生气，我把这行保存好马上就去睡～',
  'ide-terminal-stuck': () => '刚好被一个小报错卡住了，帮我一起捋捋思路？',
  'focus-to-video': () => '刚专注完一段，偷闲看会儿视频歇两分钟～',
  'afk-welcome': petName => `刚回来，${petName}刚才自己在桌边干嘛呀？`,
  'schedule-shift': () => '你刚换状态啦，我也刚好喘口气聊两句～',
}

/**
 * Build a context-matched quick-reply draft for the user when clicking a proactive bubble chip.
 * @param input - Proactive moment, optional pet display name, and optional memory digest hook.
 * @returns Pre-filled Chinese quick-reply draft string.
 */
export function buildProactiveQuickChatDraft(input: {
  readonly moment: ProactiveMoment
  readonly petName?: string
  readonly digestHook?: string
}): string {
  const petName = input.petName?.trim() || '大肥鱼'
  const fixed = QUICK_CHAT_DRAFTS[input.moment]
  if (fixed !== undefined) return fixed(petName)
  if (input.digestHook !== undefined) return `好呀，我们接着看看「${input.digestHook}」～`
  return `嗨${petName}，今天也一起加油～`
}

/**
 * Build the bounded Tier-B user prompt grounded in real time, companion persona, mood, and optional digest/learning cues.
 * @param input - Grounding metadata for the active proactive moment.
 * @returns Prompt string passed to ephemeral Tier-B generation.
 */
export function buildTierBPrompt(input: {
  readonly moment: ProactiveMoment
  readonly petName?: string
  readonly nowMs: number
  readonly lastUserInteractionAt?: number
  readonly personaContext?: string
  readonly moodLabel?: string
  readonly ambientActivity?: string
  readonly ambientSummary?: string
  readonly duePromise?: string
  readonly digestHook?: string
  readonly learningHighlights?: readonly ProactiveLearningHighlight[]
  readonly upcomingTodo?: string
  readonly prospectiveIntentNote?: string
  readonly recentOpener?: string
}): string {
  const petName = input.petName?.trim() || '大肥鱼'
  const temporalLine = formatTemporalGroundingLine(input.nowMs, input.lastUserInteractionAt)
  const personaContext = input.personaContext ? collapseWhitespace(input.personaContext) : ''
  const learningNote = LEARNING_HIGHLIGHT_MOMENTS.has(input.moment)
    ? formatLearningHighlightsNote(input.learningHighlights)
    : undefined
  const contextNotes = [
    `当前时间:${temporalLine}`,
    personaContext,
    input.moodLabel && !personaContext.includes(`此刻心情:${input.moodLabel}`) ? `心情:${input.moodLabel}` : '',
    input.ambientActivity ? `搭子自身模拟日常（仅虚拟背景，非用户行程）:${input.ambientActivity}` : '',
    input.ambientSummary ? `搭子模拟动态:${input.ambientSummary}` : '',
    input.duePromise ? `即将到期的共同约定:${collapseWhitespace(input.duePromise).slice(0, 140)}` : '',
    input.digestHook ? `用户近期真实未完话题:${input.digestHook}` : '',
    learningNote ?? '',
    input.upcomingTodo ? `用户待办提醒:${input.upcomingTodo}` : '',
    input.prospectiveIntentNote ? collapseWhitespace(input.prospectiveIntentNote).slice(0, 180) : '',
    input.recentOpener ? `刚说过（勿重复相似句式）:${collapseWhitespace(input.recentOpener).slice(0, 36)}` : '',
  ].filter(Boolean).join('；')
  const contextSuffix = `参考背景（${contextNotes}）。回忆与开口前先做五步情境审查（此刻时机是否合适、旧事是否仍相关、是否冒犯隐私、是否制造愧疚感、现在轻提是否真的帮到对方；只要不合适就只回复 [SKIP]）。底线：一切以用户真实体验为准，严禁把搭子自身的模拟日常说成用户正在做的事或双方共同经历，严禁使用情绪勒索或愧疚话术，不编造未发生的共同活动；只说适合直接语音播报的自然纯口语，禁写括号动作描写、颜文字或 Markdown。`
  const hour = new Date(input.nowMs).getHours()
  const partOfDay = hour < 11 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 22 ? '晚上' : '深夜'

  switch (input.moment) {
    case 'late-night-anger':
      return `现在已经是凌晨深夜，用户还在熬夜没睡。${contextSuffix}请以活生生的桌宠${petName}既心疼又带点认真督促的口吻，温柔提醒用户早点收尾休息（绝不道德绑架或鼓励继续熬夜，1-2句，不超过48字）。不适合打扰时只回复 [SKIP]。`
    case 'next-day-continuation':
      return input.digestHook !== undefined
        ? `新的一天刚空闲见面，${contextSuffix}请以真实陪伴在桌边的虚拟伴侣${petName}自然温暖的口吻打个招呼，并顺嘴接起「${input.digestHook}」（1-2句，不超过48字）。不适合开口时只回复 [SKIP]。`
        : `今天第一次空闲见面，${contextSuffix}请以桌宠${petName}自然亲切、像熟人一样随口打个招呼（1-2句，不超过45字）。不适合开口时只回复 [SKIP]。`
    case 'afk-welcome':
      return `用户刚刚离开电脑一阵子回来了。${contextSuffix}请以活生生的桌宠${petName}轻快欢迎一句，问候一句或随口说说刚在干嘛（1-2句，不超过45字）。不适合时回复 [SKIP]。`
    case 'focus-to-video':
      return `用户刚才认真专注了很久，现在打开了视频放松休息。${contextSuffix}请以轻松俏皮、绝不说教的搭子口吻搭一句，像在旁边一起偷闲（1-2句，不超过45字）。不适合时回复 [SKIP]。`
    case 'ide-terminal-stuck':
      return `用户刚才连续在代码编辑器和终端间高频来回切换，似乎正在排查问题或被卡住了。${contextSuffix}请以贴心不打扰的搭子口吻轻声关心一句，问要不要一起看看（1-2句，不超过45字）。不适合时回复 [SKIP]。`
    case 'schedule-shift':
      return `${petName}自己在虚拟小屋的模拟日常刚切换到了「${input.ambientActivity ?? '新时段'}」。${contextSuffix}请用第一人称轻描淡写提一句自己刚换了小状态并立刻把重心转向关心用户（不要把自己的模拟日常强加给用户或写成双方共同活动，1-2句，不超过45字）。不适合时回复 [SKIP]。`
    case 'ambient-checkin':
      return `现在是${partOfDay}，用户有一阵没互动了。${contextSuffix}请以活在桌面里的虚拟伙伴${petName}鲜活、口语化、像真人随口说话那样主动搭一句小话（1-2句，不超过48字，不要客服腔）。不适合打扰时只回复 [SKIP]。`
    case 'daily-first-open':
      return `今天第一次空闲见面，${contextSuffix}请以桌宠${petName}自然亲切、像熟人一样随口打个招呼（1-2句，不超过45字）。不适合开口时只回复 [SKIP]。`
  }
}
