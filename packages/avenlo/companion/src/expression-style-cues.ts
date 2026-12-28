/** 搭子表达上下文的风格基线判定、心情分类与 `styleCues`（含粗口/语气词/自嘲/称呼）生成辅助。 */
import { checkNoCredentialRetention } from './growth-retention.ts'
import { classifyMoodLevel, type ExpressionBodyCue, type ExpressionBodyCueInput } from './kv-cache-shield.ts'
import type { CompanionSnapshot, CompanionStyle, UserAddressEntry, UserAddressScene } from './types.ts'

/** `renderExpressionContext` 接受的搭子快照（兼容极简与完整 `CompanionSnapshot`）。 */
export type ExpressionSnapshotInput = Pick<CompanionSnapshot, 'silent' | 'proactivity'> & {
  readonly moodEnabled?: boolean | undefined
  readonly mood?: {
    readonly label?: string | undefined
    readonly current?: Partial<Record<'energy' | 'warmth' | 'calm', number>> | undefined
  } | undefined
  readonly body?: ExpressionBodyCueInput | undefined
  readonly persona: {
    readonly style: Pick<CompanionStyle, 'playfulness' | 'proactivity'>
      & Partial<Pick<
        CompanionStyle,
        'length' | 'cute' | 'action' | 'custom' | 'swearLevel' | 'swearWords' | 'filler' | 'selfMock' | 'userAddresses'
      >>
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

function safeCueText(values: readonly string[]): boolean {
  try {
    checkNoCredentialRetention(values)
    return true
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return false
  }
}

function clipCue(value: string, limit: number): string {
  const chars = Array.from(value)
  return chars.length <= limit ? value : `${chars.slice(0, limit).join('')}…[truncated]`
}

/** 将脱敏后的用户自定义称呼池格式化为可读提示短语。 */
export function formatUserAddressCues(entries: readonly UserAddressEntry[] | undefined): string | undefined {
  if (entries === undefined || entries.length === 0) return undefined
  const formatted: string[] = []
  for (const entry of entries.slice(0, 8)) {
    const trimmed = entry.name.trim()
    if (trimmed.length === 0 || !safeCueText([trimmed])) continue
    const safeName = clipCue(trimmed, 24)
    const sceneLabel = entry.scene !== undefined && entry.scene !== 'default'
      ? USER_ADDRESS_SCENE_HINTS[entry.scene]
      : undefined
    formatted.push(sceneLabel === undefined ? `「${safeName}」` : `「${safeName}」（${sceneLabel}）`)
  }
  return formatted.length > 0 ? formatted.join('、') : undefined
}

/** 清洗并格式化用户自定义吐槽词表（过滤凭据、去重并限制最多 12 项）。 */
export function formatSwearWordsCues(words: readonly string[] | undefined): string | undefined {
  if (words === undefined || words.length === 0) return undefined
  const seen = new Set<string>()
  const formatted: string[] = []
  for (const raw of words.slice(0, 12)) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed) || !safeCueText([trimmed])) continue
    seen.add(trimmed)
    formatted.push(`「${clipCue(trimmed, 24)}」`)
  }
  return formatted.length > 0 ? formatted.join('、') : undefined
}

/** 判断风格设定是否仍处于默认零冗余基线（`styleOf({})` 或 `defaultPersona()`）。 */
export function isNeutralStyleBaseline(style: {
  readonly playfulness: number
  readonly proactivity: number
  readonly styleLength: CompanionStyle['length'] | undefined
  readonly cute: number | undefined
  readonly action: number | undefined
  readonly customStyle: string
  readonly swearLevel: CompanionStyle['swearLevel'] | undefined
  readonly filler: boolean | undefined
  readonly selfMock: boolean | undefined
  readonly userAddressSummary: string | undefined
}): boolean {
  if (style.userAddressSummary !== undefined) return false
  if (style.proactivity !== 50 || (style.action ?? 0) !== 0) return false
  if (style.swearLevel !== undefined && style.swearLevel !== 'off') return false
  const isStyleOfOrMinimal = (style.styleLength === undefined || style.styleLength === 'normal')
    && (style.cute === undefined || style.cute === 0)
    && style.customStyle === ''
    && (style.playfulness === 50 || style.playfulness === 15)
    && style.filler !== true
    && style.selfMock !== true
  if (isStyleOfOrMinimal) return true
  const isDefaultPersonaStyle = style.playfulness === 50
    && style.styleLength === 'short'
    && style.cute === 1
    && (style.customStyle === DEFAULT_PERSONA_STYLE_CUSTOM || style.customStyle === '')
    && style.filler !== false
    && style.selfMock !== false
  return isDefaultPersonaStyle
}

/** 判定当前模拟心情是否偏离平静基线，并输出离散层级标识。 */
export function classifyExpressionMood(snapshot: ExpressionSnapshotInput): {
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

/** 根据非默认表达风格（含粗口策略、词表、语气词与自嘲开关）、心情、体感与关系构建确定性 `styleCues`。 */
export function buildStyleCues(params: {
  readonly playfulness: number
  readonly proactivity: number
  readonly styleLength: CompanionStyle['length'] | undefined
  readonly cute: number | undefined
  readonly action: number | undefined
  readonly customStyle: string
  readonly swearLevel: CompanionStyle['swearLevel'] | undefined
  readonly swearWords: readonly string[] | undefined
  readonly filler: boolean | undefined
  readonly selfMock: boolean | undefined
  readonly userAddressSummary: string | undefined
  readonly isDefaultStyle: boolean
  readonly mood: { readonly isNeutral: boolean; readonly label: string; readonly level: string }
  readonly bodyCue: ExpressionBodyCue | undefined
  readonly relationship: { readonly stageLabel: string; readonly toneHint: string } | undefined
  readonly spokenOrSkydiveActive?: boolean | undefined
}): readonly string[] | undefined {
  const {
    playfulness,
    proactivity: rawProactivity,
    styleLength: rawStyleLength,
    cute,
    action: rawAction,
    customStyle,
    swearLevel,
    swearWords,
    filler,
    selfMock,
    userAddressSummary,
    isDefaultStyle,
    mood,
    bodyCue,
    relationship,
    spokenOrSkydiveActive,
  } = params
  const suppressForSpokenOrSkydive = spokenOrSkydiveActive === true
  const proactivity = suppressForSpokenOrSkydive ? Math.min(rawProactivity, 57) : rawProactivity
  const styleLength = suppressForSpokenOrSkydive && rawStyleLength === 'long' ? 'short' : rawStyleLength
  const action = suppressForSpokenOrSkydive ? 0 : rawAction
  if (isDefaultStyle && mood.isNeutral && bodyCue === undefined && relationship === undefined) return undefined
  const cues: string[] = []
  if (playfulness >= 75) cues.push('高调皮度：闲聊时自然带一点打趣、吐槽或轻量自嘲，切回正事时立刻利落收敛')
  else if (playfulness >= 58) cues.push('偏俏皮：日常交流可带轻松幽默感，不抢正事节奏')
  else if (playfulness <= 25 && !(isDefaultStyle && playfulness === 15)) cues.push('低调皮度：保持沉稳克制，少玩笑与插科打诨')
  else if (playfulness < 45) cues.push('偏稳重：语气温和平实，少用夸张吐槽')

  if (proactivity >= 75) cues.push('高主动度：答完当前问题后可顺手补 1 个具体下一步或轻量提醒；无事不硬找话题')
  else if (proactivity >= 58) cues.push('偏主动：适时接住话茬或轻声提醒待办，保持分寸不刷屏')
  else if (proactivity <= 25) cues.push('低主动度：克制延展，只答当前所问，不主动追问或延伸闲聊')
  else if (proactivity < 45) cues.push('偏克制：按需简洁回应，减少多余建议')

  if (!isDefaultStyle && styleLength !== undefined) {
    cues.push(styleLength === 'long'
      ? '篇幅偏详尽：把背景、依据与步骤讲透，仍用大白话不堆废话'
      : styleLength === 'short'
        ? '短句优先：日常闲聊简短直给，代码排障与工程实现保持完整清晰'
        : '篇幅适中：结论先行，按需补充关键依据')
  }
  if (!isDefaultStyle && cute !== undefined) {
    cues.push(cute >= 2 ? '高亲切可爱感：语气更轻快软和，技术与事实表达仍保持直白准确'
      : cute === 0 ? '零卖萌：去掉软萌语气词，保持干净利落口吻' : '微亲切感：保持自然随和，不过度卖萌')
  }
  if (action !== undefined && action > 0) {
    cues.push(action >= 2 ? '明显动作神态：闲聊可带轻量神态小动作，代码与排障时自动收敛' : '轻动作神态：偶尔点缀极简神态，不干扰主干信息')
  }
  if (swearLevel === 'light') {
    cues.push('轻度口语感叹：闲聊情绪到位时可偶发极轻口语吐槽，技术与排障场景自动收敛，严禁人身攻击或低俗辱骂')
  } else if (swearLevel === 'mid') {
    cues.push('随性直率吐槽：熟络闲聊允许适度接地气感叹与吐槽，严肃或技术场景自动收敛，严禁恶意辱骂')
  } else if (swearLevel === 'custom') {
    const customWords = formatSwearWordsCues(swearWords)
    cues.push(customWords !== undefined
      ? `自定吐槽词表（仅闲聊轻松场景低频点缀，正事与排障自动收敛）：${customWords}`
      : '自定吐槽模式：当前未配置自定义词表，保持自然克制口吻')
  }
  if (!isDefaultStyle && filler !== undefined) {
    cues.push(filler
      ? '自然语气词：闲聊时可少量带「嗯、诶、嘛」等自然口语过渡，排障与代码输出保持干脆'
      : '禁用多余语气词：去掉「呀、嘛、呢」等口癖填充词，直接给干练陈述')
  }
  if (!isDefaultStyle && selfMock !== undefined) {
    cues.push(selfMock
      ? '适度自嘲：轻松交流可偶尔用温和自嘲调节气氛，正事与排障场景自动收敛'
      : '不做自嘲：保持平实坦然口吻，不刻意调侃或贬低自己')
  }
  if (customStyle.length > 0 && customStyle !== DEFAULT_PERSONA_STYLE_CUSTOM) cues.push(`偏好口吻：${clipCue(customStyle, 160)}`)
  if (userAddressSummary !== undefined) cues.push(`用户自定称呼池（按当前场景自然低频穿插，不必每句都叫，专注排障时可省略）：${userAddressSummary}`)
  if (!mood.isNeutral) {
    cues.push(`此刻心境（${mood.label}，${mood.level.split('|').slice(1).join('/')}）：自然流露该情绪底色，不编造原因或耽误正事`)
  }
  if (bodyCue !== undefined) cues.push(`体感参考：${bodyCue.cue}`)
  if (relationship !== undefined) cues.push(`关系尺度（${relationship.stageLabel}）：${relationship.toneHint}`)
  return cues.length > 0 ? cues : undefined
}
