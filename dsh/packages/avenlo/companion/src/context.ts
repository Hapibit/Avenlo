/** 原会话任务和生活工具共用的有界、只读模型投影。 */
import type { BodyOverview } from './body-state.ts'
import { checkNoCredentialRetention } from './growth-retention.ts'
import { builtinLifeSource, calendarDate, nextCalendarDay, periodKey } from './life.ts'
import type { DayPlan, LifeOverview, Review } from './life.ts'
import {
  canonicalJsonStringify,
  canonicalizeStringSet,
  classifyMoodLevel,
  stabilizeAmbientForPrompt,
  summarizeBodyCue,
} from './kv-cache-shield.ts'
import type { ExpressionBodyCueInput } from './kv-cache-shield.ts'
import type {
  CompanionAmbientNow,
  CompanionGenerationKind,
  CompanionLearningSignal,
  CompanionRecentPetMoment,
  CompanionRelationshipSummary,
  CompanionSnapshot,
  CompanionStyle,
  CompanionTeachingStyle,
  UserAddressEntry,
  UserAddressScene,
} from './types.ts'

const BASE_TUTORING_AFFECT_LINES = [
  '学习探索与情绪陪伴指引（仅限本主会话，严禁出题、测验、打分或考核）：',
  '- 起点校准与直观先行：探讨新概念时先用 1 句核心直觉与类比建立心智模型，再按用户追问展开，不一次倾倒长文。',
  '- 卡点微步拆解：用户困惑或出现 `confused` 信号时，禁止从头重讲，直接用最小反例或单步追踪点破具体卡点（按需微调 `avenlo_companion_posture`）。',
  '- 顿悟共鸣与轻延伸：用户跑通或出现 `aha` 信号时，自然共鸣并用 1–2 句提炼可迁移核心不变量，绝不强塞测验或空泛夸奖。',
  '- 对事不对人：工作或学习中的纠错、返工与简洁格式要求均只针对任务，不扣减心情、不改写基础人设（`avenlo_companion_profile_set`）或长期成长附录（`avenlo_companion_growth`）。',
] as const

const TEACHING_STYLE_HINTS: Readonly<Record<CompanionTeachingStyle, string>> = {
  balanced: '',
  'analogy-first': '- 用户教学偏好（直观类比优先）：优先用生活直觉、具象画面和对比例子搭起心智模型，确认直觉立住后再点出术语与推导细节。',
  'hands-on-lab': '- 用户教学偏好（实验台动手优先）：涉及算法、状态机、公式或系统流程时优先生成轻量可拨弄交互实验台或结构图，鼓励用户亲自改参数观察因果。',
  'concise-direct': '- 用户教学偏好（极简直给结论）：先用 1–2 句直击关键结论与核心不变量，省略铺垫和比喻展开，仅在追问时补充细节或实验台。',
}

function learningAdaptationHint(
  latest: CompanionLearningSignal,
  trail: readonly CompanionLearningSignal[],
): string {
  const confusedCount = trail.filter(item => item.kind === 'confused').length
  if (latest.kind === 'confused' && confusedCount >= 2) {
    return '用户连续两次点了「这步没看懂」，请立即切换表述形式并缩小步幅：用贴近直觉的小例子或两行手算状态对比直接击穿卡点，禁止重复同一套抽象讲解或出题。'
  }
  if (latest.kind === 'confused') {
    return '用户刚才在该交互实验台点了「这步没看懂」，请直接顺着该主题与当前实验状态（detail）用最小反例或单步追踪点破卡点，禁止从头重讲全部背景或出题考核。'
  }
  if (latest.kind === 'aha') {
    const overcameConfusion = trail.slice(0, -1).some(item => item.kind === 'confused' || item.kind === 'explored')
    if (overcameConfusion) {
      return '用户刚从摸索/困惑走到「豁然开朗」，请真诚共鸣这次突破并用 1–2 句提炼可迁移的核心不变量，再温和给出可选延伸方向。'
    }
    return '用户刚才在该交互实验台点了「豁然开朗」，请先顺着该突破点用 1–2 句提炼可迁移的核心不变量或规律，再温和给出可选的轻量延伸方向。'
  }
  return '用户刚刚主动在交互实验台中拨弄参数/步进探索过该状态，回答时可直接承接该实验现场继续推演。'
}

/**
 * 组装仅投影给主会话逻辑模型的教学自适应策略与会话级学习探索现场（严禁出题或考核）。
 * @param learningInput - 当前主会话尚未过期的交互实验台反馈信号或微轨迹数组。
 * @param nowOrStyle - 兼容旧签名的当前时间戳，或用户指定的教学风格偏好。
 * @param maybeNow - 当第二参数为教学风格偏好时可选传入的 Unix 毫秒时间戳。
 * @returns XML 包装的教学策略与学习现场上下文。
 */
function isLearningTrailArray(
  value: CompanionLearningSignal | readonly CompanionLearningSignal[],
): value is readonly CompanionLearningSignal[] {
  return Array.isArray(value)
}

/**
 * 将学习信号停留分钟数收敛到粗粒度阶梯（0/5/20/60），避免按分钟抖动击穿 KV 缓存。
 * @param rawMinutes - 原始停留分钟数。
 * @returns 收敛后的分钟阶梯值。
 */
export function bucketTutoringMinutes(rawMinutes: number): number {
  if (!Number.isFinite(rawMinutes)) return 0
  const minutes = Math.max(0, Math.trunc(rawMinutes))
  if (minutes >= 60) return 60
  if (minutes >= 20) return 20
  if (minutes >= 5) return 5
  return 0
}

/**
 * 返回静态稳定的搭子学习探索与情绪陪伴准则段落，适合常驻静态系统提示词前缀缓存。
 * @returns XML 包装的静态教学准则全文。
 */
export function renderTutoringAffectGuide(): string {
  return [
    '<companion_tutoring_guide>',
    ...BASE_TUTORING_AFFECT_LINES,
    '</companion_tutoring_guide>',
  ].join('\n')
}

/**
 * 组装仅投影给主会话逻辑模型的动态教学风格覆盖与会话级学习探索现场（无风格切换且无近期信号时返回空串）。
 * @param learningInput - 当前主会话尚未过期的交互实验台反馈信号或微轨迹数组。
 * @param nowOrStyle - 兼容旧签名的当前时间戳，或用户指定的教学风格偏好。
 * @param maybeNow - 当第二参数为教学风格偏好时可选传入的 Unix 毫秒时间戳。
 * @returns XML 包装的动态教学上下文；无动态信息时返回空串。
 */
export function renderTutoringAffectDynamicContext(
  learningInput?: CompanionLearningSignal | readonly CompanionLearningSignal[],
  nowOrStyle: number | CompanionTeachingStyle = Date.now(),
  maybeNow?: number,
): string {
  const teachingStyle: CompanionTeachingStyle = typeof nowOrStyle === 'string' ? nowOrStyle : 'balanced'
  const rawNow = typeof nowOrStyle === 'number' ? nowOrStyle : (maybeNow ?? Date.now())
  const safeNow = Number.isFinite(rawNow) ? rawNow : Date.now()
  const styleHint = TEACHING_STYLE_HINTS[teachingStyle]
  const trail: readonly CompanionLearningSignal[] = learningInput === undefined
    ? []
    : (isLearningTrailArray(learningInput) ? learningInput : [learningInput])
  const latest = trail.at(-1)
  if (!styleHint && latest === undefined) return ''
  const parts: string[] = ['<companion_tutoring_affect>']
  if (styleHint) parts.push(styleHint)
  if (latest !== undefined) {
    const ageMinutes = bucketTutoringMinutes(Math.max(0, Math.floor((safeNow - latest.at) / 60_000)))
    const trailSummary = trail.length > 1
      ? trail.map(item => ({
        kind: item.kind,
        topic: clip(item.topic, 24),
        ageMinutes: bucketTutoringMinutes(Math.max(0, Math.floor((safeNow - item.at) / 60_000))),
      }))
      : undefined
    const signalPayload = {
      kind: latest.kind,
      topic: clip(latest.topic, 32),
      ...(latest.title === undefined ? {} : { title: clip(latest.title, 48) }),
      ...(latest.detail === undefined ? {} : { detail: clip(latest.detail, 160) }),
      ageMinutes,
      ...(trailSummary === undefined ? {} : { trail: trailSummary }),
      adaptationHint: learningAdaptationHint(latest, trail),
    }
    parts.push('<recent_learning_signal>', canonicalJsonStringify(signalPayload), '</recent_learning_signal>')
  }
  parts.push('</companion_tutoring_affect>')
  return parts.join('\n')
}

/**
 * 渲染单块 `<companion_tutoring_affect>` 教学情感与近期学习微轨迹上下文（兼容旧单条或数组签名）。
 * @param learningInput - 可选单条学习信号或按时间升序排列的近期学习轨迹数组。
 * @param nowOrStyle - 可选计算时间戳（毫秒）或用户教学风格偏好（默认 `'balanced'`）。
 * @param maybeNow - 当第二参数为教学风格时可选传入的计算时间戳（毫秒）。
 * @returns 包裹在 `<companion_tutoring_affect>` 标签内的引导文本。
 */
export function renderTutoringAffectContext(
  learningInput?: CompanionLearningSignal | readonly CompanionLearningSignal[],
  nowOrStyle: number | CompanionTeachingStyle = Date.now(),
  maybeNow?: number,
): string {
  const teachingStyle: CompanionTeachingStyle = typeof nowOrStyle === 'string' ? nowOrStyle : 'balanced'
  const rawNow = typeof nowOrStyle === 'number' ? nowOrStyle : (maybeNow ?? Date.now())
  const safeNow = Number.isFinite(rawNow) ? rawNow : Date.now()
  const styleHint = TEACHING_STYLE_HINTS[teachingStyle]
  const trail: readonly CompanionLearningSignal[] = learningInput === undefined
    ? []
    : (isLearningTrailArray(learningInput) ? learningInput : [learningInput])
  const latest = trail.at(-1)
  const headerLines = styleHint ? [...BASE_TUTORING_AFFECT_LINES, styleHint] : [...BASE_TUTORING_AFFECT_LINES]
  if (latest === undefined) {
    return [
      '<companion_tutoring_affect>',
      ...headerLines,
      '</companion_tutoring_affect>',
    ].join('\n')
  }
  const ageMinutes = bucketTutoringMinutes(Math.max(0, Math.floor((safeNow - latest.at) / 60_000)))
  const trailSummary = trail.length > 1
    ? trail.map(item => ({
      kind: item.kind,
      topic: clip(item.topic, 24),
      ageMinutes: bucketTutoringMinutes(Math.max(0, Math.floor((safeNow - item.at) / 60_000))),
    }))
    : undefined
  const signalPayload = {
    kind: latest.kind,
    topic: clip(latest.topic, 32),
    ...(latest.title === undefined ? {} : { title: clip(latest.title, 48) }),
    ...(latest.detail === undefined ? {} : { detail: clip(latest.detail, 160) }),
    ageMinutes,
    ...(trailSummary === undefined ? {} : { trail: trailSummary }),
    adaptationHint: learningAdaptationHint(latest, trail),
  }
  return [
    '<companion_tutoring_affect>',
    ...headerLines,
    '<recent_learning_signal>',
    canonicalJsonStringify(signalPayload),
    '</recent_learning_signal>',
    '</companion_tutoring_affect>',
  ].join('\n')
}

/** `renderExpressionContext` 可选挂载的零冗余灵魂联动上下文输入。 */
export interface ExpressionContextOptions {
  readonly ambient?: CompanionAmbientNow
  readonly body?: ExpressionBodyCueInput
  readonly customSchedule?: boolean
  readonly recentPetMoment?: CompanionRecentPetMoment
  readonly desktopPulse?: {
    readonly category: string
    readonly continuousMinutes: number
  }
  readonly relationship?: Pick<CompanionRelationshipSummary, 'stageLabel' | 'toneHint'>
  /** 兼容保留的可选字段；`avenlo-companion:expression` 已不再跨域注入摘要，主会话统一经 `avenlo-memory:recent` 获取记忆。 */
  readonly memoryDigest?: readonly string[]
  /** DualMem 角色主观洞察流（已按 `evidenceMemoryIds` 溯源过滤降权项，仅用于保持角色语感温度，非客观事实）。 */
  readonly subjectiveInsights?: readonly string[]
  /** 当 `avenlo-companion:persona-static` 静态段落已常驻系统提示词时省略动态块内重复静态说明，保留安全静默硬约束。 */
  readonly compactStaticProse?: boolean
  /** 可选粗粒度日程相位分桶宽度（分钟，默认 30），用于收敛 `now.start`/`now.end` 避免分钟抖动。 */
  readonly ambientBucketMinutes?: number
}

/** `renderExpressionContext` 接受的搭子快照（兼容极简 `{ silent, proactivity, persona: { style } }` 与完整 `CompanionSnapshot`）。 */
export type ExpressionSnapshotInput = Pick<CompanionSnapshot, 'silent' | 'proactivity'> & {
  readonly moodEnabled?: boolean | undefined
  readonly mood?: {
    readonly label?: string | undefined
    readonly current?: Partial<Record<'energy' | 'warmth' | 'calm', number>> | undefined
  } | undefined
  readonly body?: ExpressionBodyCueInput | undefined
  readonly persona: {
    readonly style: Pick<CompanionStyle, 'playfulness' | 'proactivity'>
      & Partial<Pick<CompanionStyle, 'length' | 'cute' | 'action' | 'custom' | 'filler' | 'selfMock' | 'userAddresses'>>
  }
}

const DEFAULT_PERSONA_STYLE_CUSTOM = '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。'
const NEUTRAL_MOOD_LEVEL = '平静|e:mid|w:low|c:mid'

const USER_ADDRESS_SCENE_HINTS: Readonly<Record<UserAddressScene, string>> = {
  default: '日常',
  casual: '轻松闲聊',
  focus: '专注做事',
  late_night: '深夜',
  hype: '开心庆祝',
}

function formatUserAddressCues(entries: readonly UserAddressEntry[] | undefined): string | undefined {
  if (entries === undefined || entries.length === 0) return undefined
  const formatted: string[] = []
  for (const entry of entries.slice(0, 8)) {
    const trimmed = entry.name.trim()
    if (trimmed.length === 0 || !safeRoleText([trimmed])) continue
    const safeName = clip(trimmed, 24)
    const sceneLabel = entry.scene !== undefined && entry.scene !== 'default'
      ? USER_ADDRESS_SCENE_HINTS[entry.scene]
      : undefined
    formatted.push(sceneLabel === undefined ? `「${safeName}」` : `「${safeName}」（${sceneLabel}）`)
  }
  return formatted.length > 0 ? formatted.join('、') : undefined
}

function isNeutralStyleBaseline(style: {
  readonly playfulness: number
  readonly proactivity: number
  readonly styleLength: CompanionStyle['length'] | undefined
  readonly cute: number | undefined
  readonly action: number | undefined
  readonly customStyle: string
  readonly userAddressSummary: string | undefined
}): boolean {
  if (style.userAddressSummary !== undefined) return false
  if (style.proactivity !== 50 || (style.action ?? 0) !== 0) return false
  const isStyleOfOrMinimal = (style.styleLength === undefined || style.styleLength === 'normal')
    && (style.cute === undefined || style.cute === 0)
    && style.customStyle === ''
    && (style.playfulness === 50 || style.playfulness === 15)
  if (isStyleOfOrMinimal) return true
  const isDefaultPersonaStyle = style.playfulness === 50
    && style.styleLength === 'short'
    && style.cute === 1
    && (style.customStyle === DEFAULT_PERSONA_STYLE_CUSTOM || style.customStyle === '')
  return isDefaultPersonaStyle
}

function classifyExpressionMood(snapshot: ExpressionSnapshotInput): {
  readonly isNeutral: boolean
  readonly label: string
  readonly level: string
} {
  if (snapshot.moodEnabled === false || snapshot.mood === undefined) {
    return { isNeutral: true, label: '', level: NEUTRAL_MOOD_LEVEL }
  }
  const label = (snapshot.mood.label ?? '').trim()
  const normalizedLabel = label.length === 0 ? '平静' : label
  const current = snapshot.mood.current
  const level = classifyMoodLevel({
    label: normalizedLabel,
    current: {
      energy: current?.energy ?? 0.5,
      warmth: current?.warmth ?? 0.3,
      calm: current?.calm ?? 0.5,
    },
  }, true)
  const isNeutral = (label === '' || label === '平静') && level === NEUTRAL_MOOD_LEVEL
  return { isNeutral, label: normalizedLabel, level }
}

function buildStyleCues(params: {
  readonly playfulness: number
  readonly proactivity: number
  readonly styleLength: CompanionStyle['length'] | undefined
  readonly cute: number | undefined
  readonly action: number | undefined
  readonly customStyle: string
  readonly userAddressSummary: string | undefined
  readonly isDefaultStyle: boolean
  readonly mood: { readonly isNeutral: boolean; readonly label: string; readonly level: string }
  readonly bodyCue: ReturnType<typeof summarizeBodyCue>
  readonly relationship: { readonly stageLabel: string; readonly toneHint: string } | undefined
}): readonly string[] | undefined {
  const {
    playfulness,
    proactivity,
    styleLength,
    cute,
    action,
    customStyle,
    userAddressSummary,
    isDefaultStyle,
    mood,
    bodyCue,
    relationship,
  } = params
  if (isDefaultStyle && mood.isNeutral && bodyCue === undefined && relationship === undefined) {
    return undefined
  }
  const cues: string[] = []
  if (playfulness >= 75) {
    cues.push('高调皮度：闲聊时自然带一点打趣、吐槽或轻量自嘲，切回正事时立刻利落收敛')
  } else if (playfulness >= 58) {
    cues.push('偏俏皮：日常交流可带轻松幽默感，不抢正事节奏')
  } else if (playfulness <= 25 && !(isDefaultStyle && playfulness === 15)) {
    cues.push('低调皮度：保持沉稳克制，少玩笑与插科打诨')
  } else if (playfulness < 45) {
    cues.push('偏稳重：语气温和平实，少用夸张吐槽')
  }

  if (proactivity >= 75) {
    cues.push('高主动度：答完当前问题后可顺手补 1 个具体下一步或轻量提醒；无事不硬找话题')
  } else if (proactivity >= 58) {
    cues.push('偏主动：适时接住话茬或轻声提醒待办，保持分寸不刷屏')
  } else if (proactivity <= 25) {
    cues.push('低主动度：克制延展，只答当前所问，不主动追问或延伸闲聊')
  } else if (proactivity < 45) {
    cues.push('偏克制：按需简洁回应，减少多余建议')
  }

  if (!isDefaultStyle && styleLength !== undefined) {
    if (styleLength === 'long') {
      cues.push('篇幅偏详尽：把背景、依据与步骤讲透，仍用大白话不堆废话')
    } else if (styleLength === 'short') {
      cues.push('短句优先：日常简短直给，复杂问题先给结论再按追问展开')
    } else {
      cues.push('篇幅适中：结论先行，按需补充关键依据')
    }
  }

  if (!isDefaultStyle && cute !== undefined) {
    if (cute >= 2) {
      cues.push('高亲切可爱感：语气更轻快软和，技术与事实表达仍保持直白准确')
    } else if (cute === 0) {
      cues.push('零卖萌：去掉软萌语气词，保持干净利落口吻')
    } else {
      cues.push('微亲切感：保持自然随和，不过度卖萌')
    }
  }

  if (action !== undefined && action > 0) {
    cues.push(
      action >= 2
        ? '明显动作神态：闲聊可带轻量神态小动作，代码与排障时自动收敛'
        : '轻动作神态：偶尔点缀极简神态，不干扰主干信息',
    )
  }

  if (customStyle.length > 0 && customStyle !== DEFAULT_PERSONA_STYLE_CUSTOM) {
    cues.push(`偏好口吻：${clip(customStyle, 160)}`)
  }

  if (userAddressSummary !== undefined) {
    cues.push(`用户自定称呼池（按当前场景自然低频穿插，不必每句都叫，专注排障时可省略）：${userAddressSummary}`)
  }

  if (!mood.isNeutral) {
    const tierPart = mood.level.split('|').slice(1).join('/')
    cues.push(`此刻心境（${mood.label}，${tierPart}）：自然流露该情绪底色，不编造原因或耽误正事`)
  }

  if (bodyCue !== undefined) {
    cues.push(`体感参考：${bodyCue.cue}`)
  }

  if (relationship !== undefined) {
    cues.push(`关系尺度（${relationship.stageLabel}）：${relationship.toneHint}`)
  }

  cues.push('表达底线：用大白话直说真话，有依据给结论，不吹捧谄媚、不无条件附和错误前提')
  return cues
}

/**
 * 将桌面脉冲连续停留分钟数收敛到粗粒度阶梯（0/15/30/60/90），避免按分钟/毫秒刷新击穿 KV 缓存。
 * @param rawMinutes - 原始连续停留分钟数。
 * @returns 收敛后的分钟阶梯值。
 */
export function bucketDesktopPulseMinutes(rawMinutes: number): number {
  const minutes = Math.max(0, Math.trunc(rawMinutes))
  if (minutes >= 90) return 90
  if (minutes >= 60) return 60
  if (minutes >= 30) return 30
  if (minutes >= 15) return 15
  return 0
}

/**
 * 将非默认的全局静默免打扰、调皮度、主动度与瞬态灵魂联动信号投影为有界提示上下文；
 * 当所有状态处于初始默认无变化态且无主动瞬态事件、非盲区伴视或进阶关系时严格返回空字符串以保持零冗余。
 * @param snapshot - 当前已结算的搭子快照。
 * @param options - 可选快层日常摘要、定制日程标记、10m 桌宠互动余韵、脱敏 L0 节奏与进阶关系。
 * @returns XML 包装的表达控制说明，或默认初始态下的空字符串。
 */
export function renderExpressionContext(
  snapshot: ExpressionSnapshotInput,
  options?: ExpressionContextOptions,
): string {
  const silent = snapshot.silent
  const playfulness = snapshot.persona.style.playfulness
  const proactivity = snapshot.proactivity
  const styleLength = snapshot.persona.style.length
  const cute = snapshot.persona.style.cute
  const action = snapshot.persona.style.action
  const customStyle = snapshot.persona.style.custom?.trim() ?? ''
  const userAddressSummary = formatUserAddressCues(snapshot.persona.style.userAddresses)
  const isDefaultStyle = isNeutralStyleBaseline({
    playfulness,
    proactivity,
    styleLength,
    cute,
    action,
    customStyle,
    userAddressSummary,
  })
  const mood = classifyExpressionMood(snapshot)
  const bodyCue = summarizeBodyCue(options?.body ?? snapshot.body)
  const stabilizedAmbient = options?.ambient === undefined
    ? undefined
    : stabilizeAmbientForPrompt(options.ambient, options.ambientBucketMinutes)
  const duePromises = stabilizedAmbient?.duePromises ?? []
  const customSchedule = options?.customSchedule === true
  const compactStaticProse = options?.compactStaticProse === true
  const recentPetMoment = options?.recentPetMoment
  const desktopPulse = options?.desktopPulse !== undefined
    && options.desktopPulse.category.trim().length > 0
    && options.desktopPulse.category !== 'blind'
    ? {
      category: clip(options.desktopPulse.category.trim(), 32),
      continuousMinutes: bucketDesktopPulseMinutes(options.desktopPulse.continuousMinutes),
    }
    : undefined
  const relationship = options?.relationship !== undefined
    && options.relationship.stageLabel.trim().length > 0
    ? {
      stageLabel: clip(options.relationship.stageLabel.trim(), 32),
      toneHint: clip(options.relationship.toneHint.trim(), 160),
    }
    : undefined
  const rawDigest = !silent && options?.memoryDigest !== undefined
    ? canonicalizeStringSet(
      options.memoryDigest
        .map(item => item.trim())
        .filter(item => item.length > 0 && safeRoleText([item]))
        .slice(0, 2)
        .map(item => clip(item, 160)),
    )
    : []
  const subjectiveInsights = !silent && options?.subjectiveInsights !== undefined
    ? canonicalizeStringSet(
      options.subjectiveInsights
        .map(item => item.trim())
        .filter(item => item.length > 0 && safeRoleText([item]))
        .slice(0, 3)
        .map(item => clip(item, 160)),
    )
    : []
  const styleCues = buildStyleCues({
    playfulness,
    proactivity,
    styleLength,
    cute,
    action,
    customStyle,
    userAddressSummary,
    isDefaultStyle,
    mood,
    bodyCue,
    relationship,
  })
  if (
    !silent
    && isDefaultStyle
    && mood.isNeutral
    && bodyCue === undefined
    && !customSchedule
    && duePromises.length === 0
    && recentPetMoment === undefined
    && desktopPulse === undefined
    && relationship === undefined
    && rawDigest.length === 0
    && subjectiveInsights.length === 0
  ) {
    return ''
  }
  const payload = {
    silent,
    playfulness,
    proactivity,
    ...(styleCues === undefined ? {} : { styleCues }),
    ...(silent
      ? { constraint: '全局静默免打扰已开启：禁止主动搭话、桌面提醒或外放打扰；仅在用户明确发起对话时简明回应。' }
      : {}),
    ...(stabilizedAmbient !== undefined
      ? {
        now: {
          simulated: true,
          owner: 'companion-self',
          activity: stabilizedAmbient.activity,
          location: stabilizedAmbient.location,
          start: stabilizedAmbient.start,
          end: stabilizedAmbient.end,
          resting: stabilizedAmbient.resting,
          ...(compactStaticProse
            ? {}
            : { boundary: '仅搭子自身虚拟小屋模拟日常，非用户行程或双方共同经历；一切以用户当下原话与体验为准。' }),
        },
        ...(duePromises.length > 0 ? { duePromises } : {}),
      }
      : {}),
    ...(recentPetMoment !== undefined
      ? {
        recentPetMoment: {
          kind: recentPetMoment.kind,
          summary: clip(recentPetMoment.summary, 160),
          ...(compactStaticProse
            ? {}
            : { triggerNote: '这是最近 10 分钟内在桌面刚发生的真实轻互动余韵；回应时可自然顺着这份小情绪接话，但不影响正常执行任务。' }),
        },
      }
      : {}),
    ...(desktopPulse !== undefined ? { desktopPulse } : {}),
    ...(relationship !== undefined ? { relationship } : {}),
    ...(rawDigest.length > 0 ? { memoryDigest: rawDigest } : {}),
    ...(subjectiveInsights.length > 0 ? { subjectiveInsights } : {}),
  }
  return `<companion_expression>\n${canonicalJsonStringify(payload)}\n</companion_expression>`
}

/** 生活读取参数；未指定日期或周期时保留原近期视图。 */
export type LifeReadQuery = {
  date?: string
  period?: 'daily' | 'weekly' | 'monthly'
  offset?: number
  limit?: number
  /** 仅显式日期的 daily 查询可用；偏移非负，每页 1 至 20 项。 */
  itemOffset?: number
  itemLimit?: number
}

/** 由根会话实际领取的任务意图。 */
export type TaskContextRequest =
  | { requestId: string; purpose: 'generation'; kind: CompanionGenerationKind; date: string; authorization: 'available' | 'consumed' | 'expired'; writeGuide?: string }
  | { requestId: string; purpose: 'style-trial' }

type LifeRange = { from: string; to: string }
type Page<T> = { items: T[]; count: number; more: boolean; offset: number; limit: number; hasMore: boolean; nextOffset: number | null }

const dayMilliseconds = 86_400_000
const minimumDay = calendarDate('0001-01-01').getTime()
const maximumDay = calendarDate('9999-12-31').getTime()

function formatDay(value: number): string {
  const date = new Date(Math.max(minimumDay, Math.min(maximumDay, value)))
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/**
 * 返回包含指定日的日、ISO 周或自然月，首尾均包含。
 * @param date - 0001-01-01 至 9999-12-31 的公历日。
 * @param period - 范围粒度；跨出支持年份的周在历法边界截断。
 * @returns 该粒度的含首尾日期范围。
 */
export function resolveLifeRange(date: string, period: 'daily' | 'weekly' | 'monthly'): LifeRange {
  const value = calendarDate(date)
  const requested: unknown = period
  if (requested === 'daily') return { from: date, to: date }
  if (requested === 'weekly') {
    const monday = value.getTime() - ((value.getUTCDay() || 7) - 1) * dayMilliseconds
    return { from: formatDay(monday), to: formatDay(monday + 6 * dayMilliseconds) }
  }
  if (requested !== 'monthly') throw new Error('companion life: invalid period')
  const year = value.getUTCFullYear(), month = value.getUTCMonth()
  value.setUTCFullYear(year, month, 1)
  const from = formatDay(value.getTime())
  value.setUTCFullYear(year, month + 1, 0)
  return { from, to: formatDay(value.getTime()) }
}

function queryDetails(today: string, query: LifeReadQuery): { target: string; range: LifeRange | null; offset: number; limit: number | undefined; period: LifeReadQuery['period'] } {
  calendarDate(today)
  const target = query.date === undefined ? today : query.date
  calendarDate(target)
  const period: unknown = query.period === undefined ? (query.date === undefined ? undefined : 'daily') : query.period
  if (period !== undefined && period !== 'daily' && period !== 'weekly' && period !== 'monthly') throw new Error('companion life: invalid period')
  const offset = query.offset === undefined ? 0 : query.offset, limit = query.limit
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('companion life: invalid offset')
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) throw new Error('companion life: invalid limit')
  if (query.itemOffset !== undefined || query.itemLimit !== undefined) {
    if (query.date === undefined || period !== 'daily') throw new Error('companion life: item paging requires daily date')
    if (query.itemOffset !== undefined && (!Number.isSafeInteger(query.itemOffset) || query.itemOffset < 0)) throw new Error('companion life: invalid itemOffset')
    if (query.itemLimit !== undefined && (!Number.isInteger(query.itemLimit) || query.itemLimit < 1 || query.itemLimit > 20)) throw new Error('companion life: invalid itemLimit')
  }
  return { target, range: period === undefined ? null : resolveLifeRange(target, period), offset, limit, period }
}

/**
 * 选择现有生活快照的锚点，使其历史、当日和次日覆盖所请求范围。
 * @param today - 本地采集日。
 * @param query - 与投影相同的查询参数。
 * @returns 生活快照应读取的日期；历法末日以其前一日为锚点。
 */
export function lifeReadAnchor(today: string, query: LifeReadQuery = {}): string {
  const { range } = queryDetails(today, query)
  const last = range?.to ?? today
  return last === '9999-12-31' ? '9999-12-30' : last
}

const visible = (source: unknown, sessionId: string, visibility?: unknown): boolean =>
  source === sessionId || source === 'owner-ui' || source === builtinLifeSource || source === 'companion-role' || visibility === 'companion-role'
function safeRoleText(values: readonly string[]): boolean {
  try { checkNoCredentialRetention(values); return true }
  catch (error) {
    // 历史主人编辑可能早于保留检查，拒绝正文并报告遗漏。
    if (!(error instanceof Error)) throw error
    return false
  }
}

function clip(value: string, limit = 400): string {
  const characters = Array.from(value)
  return characters.length <= limit ? value : `${characters.slice(0, limit).join('')}…[truncated]`
}

function page<T>(items: readonly T[], offset: number, limit: number): Page<T> {
  const selected = items.slice(offset, offset + limit), hasMore = offset + selected.length < items.length
  return {
    items: selected, count: items.length, more: hasMore, offset, limit, hasMore,
    nextOffset: hasMore ? offset + selected.length : null,
  }
}

function inRange(date: string, range: LifeRange | null): boolean {
  return range === null || (date >= range.from && date <= range.to)
}

function reviewIntersects(review: Review, range: LifeRange | null): boolean {
  if (range === null) return true
  if (review.kind === 'daily') return inRange(review.key, range)
  if (review.kind === 'monthly') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(review.key) || review.key.startsWith('0000-')) return false
    const selected = resolveLifeRange(`${review.key}-01`, 'monthly')
    return selected.from <= range.to && selected.to >= range.from
  }
  const match = /^(\d{4})-W(\d{2})$/u.exec(review.key)
  if (match === null) return false
  const year = Number(match[1]), week = Number(match[2])
  if (year < 1 || week < 1 || week > 53) return false
  const fourth = calendarDate(`${match[1]}-01-04`)
  const monday = fourth.getTime() - ((fourth.getUTCDay() || 7) - 1) * dayMilliseconds + (week - 1) * 7 * dayMilliseconds
  if (new Date(monday + 3 * dayMilliseconds).getUTCFullYear() !== year) return false
  if (periodKey('weekly', formatDay(monday + 3 * dayMilliseconds)) !== review.key) return false
  return formatDay(monday) <= range.to && formatDay(monday + 6 * dayMilliseconds) >= range.from
}

function promiseDay(timestamp: number): string | null {
  if (timestamp === 0) return null
  const date = new Date(timestamp), year = date.getFullYear()
  if (!Number.isFinite(date.getTime()) || year < 1 || year > 9999) return null
  return `${String(year).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function planView(plan: DayPlan | null, sessionId: string, explicitRange: boolean, query: LifeReadQuery = {}) {
  if (plan === null || !visible(plan.source, sessionId, plan.visibility)) return { value: null, omitted: 0 }
  if (!safeRoleText([plan.title, plan.mood, plan.dayType, plan.hint, plan.generatedAt,
    ...plan.items.flatMap(item => [item.activity, item.location, item.detail, item.with])])) return { value: null, omitted: 1 }
  const items = plan.items.map(item => ({ start: clip(item.start, 8), end: clip(item.end, 8), activity: clip(item.activity, 40),
    location: clip(item.location, 40), detail: clip(item.detail, 160), with: clip(item.with, 40) }))
  // 规范化的一天最多有 1440 个非空分钟；异常历史文件仍可能含重叠原始行。
  const visibleItems = page(items, query.itemOffset ?? 0, query.itemLimit ?? (explicitRange ? 1440 : 20))
  return { omitted: 0, value: { date: plan.date, title: clip(plan.title, 80), mood: clip(plan.mood, 40), dayType: clip(plan.dayType, 80),
    hint: clip(plan.hint, explicitRange ? 2000 : 400), source: plan.source, generatedAt: clip(plan.generatedAt, 80),
    items: visibleItems,
    ...(visibleItems.hasMore ? { itemsReadMore: { date: plan.date, itemOffset: visibleItems.nextOffset, itemLimit: 20,
      via: 'life-date-query' as const } } : {}) } }
}

function dateCoverage(dates: readonly string[], range: LifeRange) {
  const coveredDates = [...new Set(dates)].filter(date => inRange(date, range)).sort()
  const covered = new Set(coveredDates), missingDates: string[] = []
  for (let date = range.from; ; date = nextCalendarDay(date)) {
    if (!covered.has(date)) missingDates.push(date)
    if (date === range.to) break
  }
  return { coveredDates, coveredCount: coveredDates.length, missingDates, missingCount: missingDates.length }
}

type ProjectedDayPlan = NonNullable<ReturnType<typeof planView>['value']>
type DayCoverage = ReturnType<typeof dateCoverage> | null
type ProjectedSchedule = Pick<LifeOverview['schedule'], 'wakeHour' | 'sleepHour' | 'note' | 'updatedAt'> & {
  source: string | undefined
  blocks: Page<LifeOverview['schedule']['blocks'][number]>
}

type LifeProjection = {
  simulated: true
  nature: 'role-self-report'
  truth: 'simulation_not_user_fact_or_real_experience'
  day: string
  range: LifeRange | null
  query: LifeReadQuery & { offset: number }
  enabled: Record<'diary' | 'review' | 'promise' | 'schedule' | 'dayplan', boolean>
  diary: Page<LifeOverview['diary'][number]>
  reviews: Page<Pick<LifeOverview['reviews'][number], 'kind' | 'key' | 'text' | 'createdAt'> & {
    source: LifeOverview['reviews'][number]['meta'][string] | undefined
  }>
  promises: Page<Pick<LifeOverview['promises'][number], 'id' | 'text' | 'dueAt' | 'status' | 'source' | 'createdAt'> & {
    dateAssociation?: 'undated-pending' | 'due-in-range'
  }>
  schedule: ProjectedSchedule | null
  today: ProjectedDayPlan | null
  tomorrow: ProjectedDayPlan | null
  dayplans?: Page<ProjectedDayPlan>
  recentPlans?: Page<ProjectedDayPlan>
  recentPlansReadMore?: { dates: string[]; via: 'life-date-query' }
  coverage?: { diary: DayCoverage; dailyReviews: DayCoverage; dayplans: DayCoverage }
  omitted: Record<'count' | 'diary' | 'reviews' | 'promises' | 'schedule' | 'today' | 'tomorrow' | 'dayplans', number> & {
    reason: 'credential_or_id_pattern'
  }
}

/**
 * 按来源、敏感检查、日期范围和分页顺序投影角色生活快照。
 * @param overview - 应由 lifeReadAnchor 确定锚点的同一 Store 快照。
 * @param sessionId - 原根会话身份，不能以子任务或其他会话替代。
 * @param today - 本地采集日；不会从目标历史日推断当前日期。
 * @param query - 省略时保留原近期视图及集合上限。
 * @param task - 仅自动生成使用：优先已有目标复盘，或为日程/明日计划附目标日前七天最多五条安全计划参考。
 * @returns 当前会话可见的分页生活快照，包含覆盖范围和敏感内容省略统计。
 */
export function projectLifeForModel(
  overview: LifeOverview,
  sessionId: string,
  today: string,
  query: LifeReadQuery = {},
  task: { generationKind?: CompanionGenerationKind } = {},
): LifeProjection {
  const { target, range, offset, limit, period } = queryDetails(today, query)
  const { settings } = overview
  const explicit = range !== null
  const visibleDiary = settings.diaryEnabled
    ? overview.diary.filter(row => visible(row.source, sessionId, row.visibility) && inRange(row.date, range))
    : []
  const safeDiary = visibleDiary.filter(row => safeRoleText([row.id, row.text, row.moodLabel]))
  const diary = [...safeDiary].reverse().sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt).map(row => ({
    id: clip(row.id, 256), date: row.date, text: clip(row.text, 2000),
    moodLabel: clip(row.moodLabel, 128), source: row.source, createdAt: row.createdAt,
  }))
  const visibleReviews = settings.reviewEnabled
    ? overview.reviews.filter(row => visible(row.meta.source, sessionId, row.visibility) && reviewIntersects(row, range))
    : []
  const safeReviews = visibleReviews.filter(row => safeRoleText([row.text]))
  const generationKind = task.generationKind
  const targetReview = generationKind === 'weekly' || generationKind === 'monthly' ? periodKey(generationKind, target) : null
  const reviews = [...safeReviews]
    .sort((a, b) => Number(b.kind === generationKind && b.key === targetReview)
      - Number(a.kind === generationKind && a.key === targetReview))
    .map(row => ({
      kind: row.kind, key: row.key, text: clip(row.text, explicit ? 4000 : 400), createdAt: row.createdAt, source: row.meta.source,
    }))
  const visiblePromises = settings.promiseEnabled ? overview.promises.filter((row) => {
    if (!((row.source === 'owner-ui' && row.conversation === '') || (row.source === sessionId && row.conversation === sessionId))) return false
    if (range === null) return true
    if (row.dueAt === 0) return row.status === 'pending'
    const day = promiseDay(row.dueAt)
    return day !== null && inRange(day, range)
  }) : []
  const safePromises = visiblePromises.filter(row => safeRoleText([row.id, row.text]))
  const promises = [...safePromises].reverse().map(row => ({ id: clip(row.id, 256), text: clip(row.text, 300), dueAt: row.dueAt,
    status: row.status, source: row.source, createdAt: row.createdAt,
    ...(explicit ? { dateAssociation: row.dueAt === 0 ? 'undated-pending' as const : 'due-in-range' as const } : {}) }))
  const scheduleVisible = settings.scheduleEnabled && visible(overview.schedule.source, sessionId, overview.schedule.visibility)
  const scheduleSafe = scheduleVisible && safeRoleText([overview.schedule.note, ...overview.schedule.blocks.map(block => block.text)])
  const schedule = scheduleSafe
    ? {
      wakeHour: overview.schedule.wakeHour, sleepHour: overview.schedule.sleepHour, note: clip(overview.schedule.note, 200),
      source: overview.schedule.source, updatedAt: overview.schedule.updatedAt,
      blocks: page(
        overview.schedule.blocks.map(block => ({ start: block.start, end: block.end, text: clip(block.text, 200) })),
        offset,
        limit ?? 16,
      ),
    }
    : null

  const plans = new Map<string, DayPlan>()
  if (settings.dayplanEnabled) {
    for (const plan of [overview.today, overview.tomorrow, ...overview.history]) {
      if (plan !== null && !plans.has(plan.date)) plans.set(plan.date, plan)
    }
  }
  const tomorrowDate = target === '9999-12-31' ? null : nextCalendarDay(target)
  const selectedPlans = [...plans.values()].filter(plan => range === null
    ? plan.date === target || plan.date === tomorrowDate
    : inRange(plan.date, range)).sort((a, b) => b.date.localeCompare(a.date))
  const mappedPlans = selectedPlans.map(plan => planView(plan, sessionId, explicit, query))
  const safePlans = mappedPlans.flatMap(item => item.value === null ? [] : [item.value])
  const targetPlan = safePlans.find(plan => plan.date === target) ?? null
  const tomorrowPlan = tomorrowDate === null ? null : safePlans.find(plan => plan.date === tomorrowDate) ?? null
  const todayOmitted = mappedPlans.find((_plan, index) => selectedPlans[index]?.date === target)?.omitted ?? 0
  const tomorrowOmitted = mappedPlans.find((_plan, index) => selectedPlans[index]?.date === tomorrowDate)?.omitted ?? 0
  const planOmitted = mappedPlans.reduce((sum, item) => sum + item.omitted, 0)
  const omitted = { diary: visibleDiary.length - safeDiary.length, reviews: visibleReviews.length - safeReviews.length,
    promises: visiblePromises.length - safePromises.length, schedule: scheduleVisible && !scheduleSafe ? 1 : 0,
    today: todayOmitted, tomorrow: tomorrowOmitted, dayplans: explicit ? planOmitted : 0 }
  const omittedCount = omitted.diary + omitted.reviews + omitted.promises + omitted.schedule
    + (explicit ? planOmitted : todayOmitted + tomorrowOmitted)
  const recentFrom = formatDay(calendarDate(target).getTime() - 7 * dayMilliseconds)
  const recentPlanViews = generationKind === 'dayplan' || generationKind === 'tomorrow'
    ? [...plans.values()].filter(plan => plan.date >= recentFrom && plan.date < target).sort((a, b) => b.date.localeCompare(a.date))
      .flatMap((plan) => { const view = planView(plan, sessionId, false); return view.value === null ? [] : [view.value] })
    : undefined
  const recentPlans = recentPlanViews === undefined ? undefined : page(recentPlanViews, 0, 5)
  const coverage = range !== null && (period === 'weekly' || period === 'monthly') ? {
    diary: settings.diaryEnabled ? dateCoverage(safeDiary.map(row => row.date), range) : null,
    dailyReviews: settings.reviewEnabled ? dateCoverage(safeReviews.filter(row => row.kind === 'daily').map(row => row.key), range) : null,
    dayplans: settings.dayplanEnabled ? dateCoverage(safePlans.map(plan => plan.date), range) : null,
  } : undefined
  const read = {
    ...(explicit ? { date: target, period: period ?? 'daily' } : {}), offset,
    ...(limit === undefined ? {} : { limit }),
    ...(query.itemOffset === undefined ? {} : { itemOffset: query.itemOffset }),
    ...(query.itemLimit === undefined ? {} : { itemLimit: query.itemLimit }),
  }
  return { simulated: true as const, nature: 'role-self-report' as const, truth: 'simulation_not_user_fact_or_real_experience' as const, day: today,
    range, query: read,
    enabled: {
      diary: settings.diaryEnabled, review: settings.reviewEnabled, promise: settings.promiseEnabled,
      schedule: settings.scheduleEnabled, dayplan: settings.dayplanEnabled,
    },
    diary: page(diary, offset, limit ?? (explicit ? 20 : 5)), reviews: page(reviews, offset, limit ?? (explicit ? 20 : 5)),
    promises: page(promises, offset, limit ?? (explicit ? 20 : 10)), schedule, today: targetPlan, tomorrow: tomorrowPlan,
    ...(explicit ? { dayplans: page(safePlans, offset, limit ?? 20) } : {}),
    ...(recentPlans === undefined || recentPlanViews === undefined ? {} : {
      recentPlans, recentPlansReadMore: { dates: recentPlanViews.map(plan => plan.date), via: 'life-date-query' as const },
    }),
    ...(coverage === undefined ? {} : { coverage }),
    omitted: { count: omittedCount, reason: 'credential_or_id_pattern' as const, ...omitted },
  }
}

type BodyProjectionIdentity = Pick<BodyOverview, 'simulated' | 'day' | 'month'> & { capturedAt: string }
type EnabledBodyProjection = BodyProjectionIdentity & Pick<BodyOverview,
  'config' | 'moodLabel' | 'phase' | 'hormones' | 'forecast' | 'state' | 'physical' | 'neurotransmitters' | 'derived' | 'symptoms' | 'flow' | 'pain' | 'dream'
> & {
  enabled: true
  omitted: { count: number; note: boolean; alwaysPrompt: boolean; extraPrompt: boolean; symptoms: number; reason: 'credential_or_id_pattern' }
}
type BodyProjection = EnabledBodyProjection | (BodyProjectionIdentity & { enabled: false })

/**
 * 投影当前模拟身体及配置说明；敏感说明不进入模型。
 * @param body - 按真实本地采集日读取的身体快照。
 * @param capturedAt - 本次快照采集的 ISO 8601 时间戳。
 * @returns 脱敏后的身体快照。身体或心情关闭时仅返回采集信息与禁用标记。
 */
export function projectBodyForModel(body: BodyOverview, capturedAt: string): BodyProjection {
  const identity = { simulated: true as const, capturedAt, day: body.day, month: body.month }
  if (!body.config.enabled || body.moodEnabled === false) return { ...identity, enabled: false as const }
  const fields = ['note', 'alwaysPrompt', 'extraPrompt'] as const
  const rejected = { note: false, alwaysPrompt: false, extraPrompt: false }
  for (const field of fields) rejected[field] = !safeRoleText([body.config[field]])
  let symptoms = body.symptoms.filter(symptom => safeRoleText([symptom]))
  const remaining = [...fields.filter(field => !rejected[field]).map(field => body.config[field]), ...symptoms]
  if (!safeRoleText(remaining)) {
    for (const field of fields) if (!rejected[field] && body.config[field] !== '') rejected[field] = true
    symptoms = []
  }
  const omittedSymptoms = body.symptoms.length - symptoms.length
  const config = { ...body.config,
    note: rejected.note ? '' : body.config.note,
    alwaysPrompt: rejected.alwaysPrompt ? '' : body.config.alwaysPrompt,
    extraPrompt: rejected.extraPrompt ? '' : body.config.extraPrompt }
  return { ...identity, enabled: true as const, config, ...(body.moodLabel ? { moodLabel: body.moodLabel } : {}),
    phase: body.phase, hormones: body.hormones, forecast: body.forecast, state: body.state, physical: body.physical,
    neurotransmitters: body.neurotransmitters, derived: body.derived, symptoms, flow: body.flow, pain: body.pain, dream: body.dream,
    omitted: { count: fields.filter(field => rejected[field]).length + omittedSymptoms, reason: 'credential_or_id_pattern' as const,
      ...rejected, symptoms: omittedSymptoms } }
}

/** 已领取任务与该任务可见的只读快照。 */
export type TaskContextView = {
  request: TaskContextRequest
  capturedAt: string
  body: ReturnType<typeof projectBodyForModel>
  life?: ReturnType<typeof projectLifeForModel>
}

type RenderedPage = Page<object> & { truncated: boolean }
type RenderedLife = {
  simulated: true
  nature: LifeProjection['nature']
  truth: LifeProjection['truth']
  day: string
  range: LifeRange | null
  query: LifeProjection['query']
  enabled: LifeProjection['enabled']
  omitted: LifeProjection['omitted']
  diary: RenderedPage
  reviews: RenderedPage
  promises: RenderedPage
  dayplans?: RenderedPage
  recentPlans?: RenderedPage
  recentPlansReadMore?: LifeProjection['recentPlansReadMore']
  coverage?: LifeProjection['coverage']
  schedule: LifeProjection['schedule']
  today: LifeProjection['today']
  tomorrow: LifeProjection['tomorrow']
  truncatedFields: string[]
}
type RenderedBody = Pick<EnabledBodyProjection, 'simulated' | 'capturedAt' | 'day' | 'month' | 'enabled' | 'config' | 'omitted' | 'moodLabel'> & {
  truncatedFields: string[]
  truncatedDescriptions: string[]
  [key: string]: unknown
}
type RenderedTask = { request: TaskContextRequest; capturedAt: string; bodyRef: number; life?: LifeProjection | RenderedLife | { query: LifeProjection['query']; truncated: true; nextOffset: number } }

function emptyPage<T extends object>(original: Page<T>): RenderedPage {
  const hasMore = original.count > original.offset
  return { items: [], count: original.count, more: hasMore, offset: original.offset, limit: original.limit,
    hasMore, nextOffset: hasMore ? original.offset : null, truncated: original.items.length > 0 }
}

function addPageItem(target: RenderedPage, original: Page<object>, index: number): void {
  const item = original.items[index]
  if (item === undefined) return
  target.items.push(item)
  target.hasMore = target.offset + target.items.length < target.count
  target.more = target.hasMore
  target.nextOffset = target.hasMore ? target.offset + target.items.length : null
  target.truncated = target.items.length < original.items.length
}

/**
 * 序列化全部任务，在包含包装和元数据的 UTF-8 字节预算内按稳定顺序保留资料。
 * @param views - 同一根会话当前实际领取的全部任务投影。
 * @param maxBytes - 完整 JSON 的最大字节数；缺省 24 KiB。
 * @returns 含 bodies、tasks 及截断/分页信息的 JSON；身体快照以索引复用。
 * @throws 完整任务身份及必要最小结构也无法装入预算时抛错。
 */
export function renderTaskContexts(views: readonly TaskContextView[], maxBytes = 24 * 1024): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('companion context: invalid budget')
  const bodies: BodyProjection[] = [], bodyKeys = new Map<string, number>()
  const tasks: RenderedTask[] = views.map((view) => {
    const key = JSON.stringify(view.body)
    let index = bodyKeys.get(key)
    if (index === undefined) { index = bodies.length; bodies.push(view.body); bodyKeys.set(key, index) }
    return { request: view.request, capturedAt: view.capturedAt, bodyRef: index, ...(view.life === undefined ? {} : { life: view.life }) }
  })
  const encode = (value: object): string => JSON.stringify(value)
  const byteLen = (json: string): number => Buffer.byteLength(json, 'utf8')
  const readMore = '使用 avenlo_companion_life 的 date、period、offset、limit 查询；作息时段复用 offset、limit，单日日程用 date、itemOffset、itemLimit 续读。近期计划按 recentPlansReadMore.dates 逐日读取；身体说明可用 avenlo_companion_body 的 get 读取。'
  const fullJson = encode({ truncated: false, bodies, tasks, readMore })
  if (byteLen(fullJson) <= maxBytes) return fullJson

  const bodyFields = ['phase', 'hormones', 'forecast', 'state', 'physical', 'neurotransmitters', 'derived', 'symptoms', 'flow', 'pain', 'dream'] as const
  const reducedBodies: (RenderedBody | Extract<BodyProjection, { enabled: false }>)[] = bodies.map(body => body.enabled ? {
    simulated: body.simulated, capturedAt: body.capturedAt, day: body.day, month: body.month,
    enabled: body.enabled, config: { ...body.config }, omitted: body.omitted,
    ...(body.moodLabel ? { moodLabel: body.moodLabel } : {}), truncatedFields: [...bodyFields], truncatedDescriptions: [],
  } : body)
  const skeletonTasks: RenderedTask[] = tasks.map((task, index) => {
    const original = views[index]?.life
    if (original === undefined) return { request: task.request, capturedAt: task.capturedAt, bodyRef: task.bodyRef }
    const life: RenderedLife = {
      simulated: original.simulated, nature: original.nature, truth: original.truth, day: original.day, range: original.range,
      query: original.query, enabled: original.enabled, omitted: original.omitted,
      diary: emptyPage(original.diary), reviews: emptyPage(original.reviews),
      promises: emptyPage(original.promises), ...(original.dayplans === undefined ? {} : { dayplans: emptyPage(original.dayplans) }),
      ...(original.recentPlans === undefined ? {} : {
        recentPlans: emptyPage(original.recentPlans), recentPlansReadMore: original.recentPlansReadMore,
      }),
      schedule: null, today: null, tomorrow: null,
      truncatedFields: [...(['schedule', 'today', 'tomorrow'] as const).filter(field => original[field] !== null),
        ...(original.coverage === undefined ? [] : ['coverage'])],
    }
    return { request: task.request, capturedAt: task.capturedAt, bodyRef: task.bodyRef, life }
  })
  const reducedTasks = skeletonTasks.map(task => ({ ...task }))
  const result = { truncated: true, bodies: reducedBodies, tasks: reducedTasks, readMore }
  const wrapperBytes = byteLen(encode({ truncated: true, bodies: [], tasks: [], readMore }))
  const bodyBytes = reducedBodies.map(body => byteLen(encode(body)))
  const taskBytes = reducedTasks.map(task => byteLen(encode(task)))
  let totalBodyBytes = (bodyBytes.length > 1 ? bodyBytes.length - 1 : 0)
  for (const size of bodyBytes) totalBodyBytes += size
  let totalTaskBytes = (taskBytes.length > 1 ? taskBytes.length - 1 : 0)
  for (const size of taskBytes) totalTaskBytes += size
  const fits = (): boolean => wrapperBytes + totalBodyBytes + totalTaskBytes <= maxBytes
  const setBodyBytes = (index: number, next: number): void => {
    totalBodyBytes += next - (bodyBytes[index] ?? 0)
    bodyBytes[index] = next
  }
  const updateBodyBytes = (index: number): void => {
    const body = reducedBodies[index]
    if (body !== undefined) setBodyBytes(index, byteLen(encode(body)))
  }
  const setTaskBytes = (index: number, next: number): void => {
    totalTaskBytes += next - (taskBytes[index] ?? 0)
    taskBytes[index] = next
  }
  const updateTaskBytes = (index: number): void => {
    const task = reducedTasks[index]
    if (task !== undefined) setTaskBytes(index, byteLen(encode(task)))
  }

  if (!fits()) {
    for (let index = 0; index < reducedTasks.length; index++) {
      const original = views[index]?.life, task = reducedTasks[index]
      if (original !== undefined && task !== undefined) {
        task.life = { query: original.query, truncated: true, nextOffset: original.query.offset }
        updateTaskBytes(index)
      }
    }
  }
  if (!fits()) {
    for (let index = 0; index < reducedBodies.length; index++) {
      const body = reducedBodies[index]
      if (body === undefined || !body.enabled) continue
      for (const field of ['extraPrompt', 'alwaysPrompt', 'note'] as const) {
        if (fits()) break
        if (body.config[field] !== '') {
          body.config[field] = ''
          body.truncatedDescriptions.push(field)
          updateBodyBytes(index)
        }
      }
    }
  }
  if (!fits()) throw new Error('companion context: budget cannot contain task identities')

  // 空骨架也可能超预算。缩到查询后，逐个尝试恢复完整资料，再恢复可续填的骨架。
  for (let index = 0; index < reducedTasks.length; index++) {
    const task = reducedTasks[index], original = views[index]?.life
    if (task === undefined || original === undefined || task.life === undefined || 'diary' in task.life) continue
    const compact = task.life
    const compactBytes = taskBytes[index] ?? 0
    task.life = original
    updateTaskBytes(index)
    if (fits()) continue
    const skeleton = skeletonTasks[index]?.life
    if (skeleton === undefined) delete task.life
    else task.life = skeleton
    updateTaskBytes(index)
    if (!fits()) {
      task.life = compact
      setTaskBytes(index, compactBytes)
    }
  }

  for (let index = 0; index < reducedBodies.length; index++) {
    let target = reducedBodies[index]
    const original = bodies[index]
    if (target?.enabled !== true || original?.enabled !== true) continue
    for (const field of bodyFields) {
      const prevBytes = bodyBytes[index] ?? 0
      const position = target.truncatedFields.indexOf(field)
      target[field] = original[field]
      if (position >= 0) target.truncatedFields.splice(position, 1)
      updateBodyBytes(index)
      if (!fits()) {
        const { [field]: _omitted, ...withoutField } = target
        target = withoutField
        reducedBodies[index] = target
        if (position >= 0) target.truncatedFields.splice(position, 0, field)
        setBodyBytes(index, prevBytes)
      }
    }
  }
  for (let index = 0; index < reducedTasks.length; index++) {
    const original = views[index]?.life, target = reducedTasks[index]?.life
    if (original === undefined || target === undefined || !('diary' in target) || !('truncatedFields' in target)) continue
    for (const field of ['schedule', 'today', 'tomorrow', 'coverage'] as const) {
      const position = target.truncatedFields.indexOf(field)
      if (position < 0) continue
      const prevBytes = taskBytes[index] ?? 0
      if (field === 'coverage') target.coverage = original.coverage
      else if (field === 'schedule') target.schedule = original.schedule
      else if (field === 'today') target.today = original.today
      else target.tomorrow = original.tomorrow
      target.truncatedFields.splice(position, 1)
      updateTaskBytes(index)
      if (!fits()) {
        if (field === 'coverage') delete target.coverage
        else if (field === 'schedule') target.schedule = null
        else if (field === 'today') target.today = null
        else target.tomorrow = null
        target.truncatedFields.splice(position, 0, field)
        setTaskBytes(index, prevBytes)
      }
    }
  }
  // 多个任务及集合交替填充，保留每个集合的连续前缀和下一次读取位置。
  const blocked = new Set<string>()
  for (let item = 0; item < 20; item++) {
    for (let index = 0; index < reducedTasks.length; index++) {
      const original = views[index]?.life, target = reducedTasks[index]?.life
      if (original === undefined || target === undefined || !('diary' in target) || !('truncatedFields' in target)) continue
      for (const field of ['diary', 'reviews', 'promises', 'dayplans', 'recentPlans'] as const) {
        const sourcePage = original[field], targetPage = target[field], key = `${index}:${field}`
        if (sourcePage === undefined || targetPage === undefined || item >= sourcePage.items.length || blocked.has(key)) continue
        const prevBytes = taskBytes[index] ?? 0
        const prevHasMore = targetPage.hasMore
        const prevMore = targetPage.more
        const prevNextOffset = targetPage.nextOffset
        const prevTruncated = targetPage.truncated
        addPageItem(targetPage, sourcePage, item)
        updateTaskBytes(index)
        if (!fits()) {
          targetPage.items.pop()
          targetPage.hasMore = prevHasMore
          targetPage.more = prevMore
          targetPage.nextOffset = prevNextOffset
          targetPage.truncated = prevTruncated
          setTaskBytes(index, prevBytes)
          blocked.add(key)
        }
      }
    }
  }
  return encode(result)
}
