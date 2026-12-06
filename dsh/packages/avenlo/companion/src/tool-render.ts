/** 高频只读搭子工具的模型侧紧凑文本/JSON 渲染，不改变 execute() 结构化返回与 schema 契约。 */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed
  } catch {
    return undefined
  }
}

function roundNum(value: unknown, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const factor = 10 ** digits
  return String(Math.round(value * factor) / factor)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function formatStyle(style: JsonRecord): string {
  const parts: string[] = []
  if (typeof style.length === 'string') parts.push(`length=${style.length}`)
  if (typeof style.playfulness === 'number') parts.push(`playfulness=${style.playfulness}`)
  if (typeof style.proactivity === 'number') parts.push(`proactivity=${style.proactivity}`)
  if (typeof style.cute === 'number' && style.cute > 0) parts.push(`cute=${style.cute}`)
  if (typeof style.action === 'number' && style.action > 0) parts.push(`action=${style.action}`)
  if (typeof style.swearLevel === 'string' && style.swearLevel !== 'off') parts.push(`swear=${style.swearLevel}`)
  if (Array.isArray(style.swearWords) && style.swearWords.length > 0) {
    parts.push(`swearWords=${style.swearWords.map(String).join(',')}`)
  }
  if (style.filler === true) parts.push('filler=true')
  if (style.selfMock === true) parts.push('selfMock=true')
  const custom = nonEmptyString(style.custom)
  if (custom !== undefined) parts.push(`custom=${custom}`)
  return parts.join(', ')
}

/**
 * 将 `avenlo_companion_get` 的原始 JSON 渲染为高信噪比紧凑文本，消除 `persona` 与 `current` 重复及空/默认字段噪音。
 * @param resultJson - `execute()` 返回的原始 JSON 字符串。
 * @returns 面向模型的紧凑结构化文本；解析失败时回退原文本。
 */
export function renderCompanionGetOutput(resultJson: string): string {
  const parsed = parseJson(resultJson)
  if (!isRecord(parsed)) return resultJson
  const persona = isRecord(parsed.persona) ? parsed.persona : undefined
  const current = isRecord(parsed.current) ? parsed.current : undefined
  const basePersona = persona ?? (current && isRecord(current.persona) ? current.persona : undefined)
  if (basePersona === undefined && current === undefined) return resultJson

  const lines: string[] = ['[companion] simulated=true']
  const name = nonEmptyString(basePersona?.name) ?? ''
  const silent = current?.silent === true || (current?.silent === undefined && persona?.silent === true)
  const proactivity = typeof current?.proactivity === 'number'
    ? current.proactivity
    : (isRecord(basePersona?.style) && typeof basePersona.style.proactivity === 'number' ? basePersona.style.proactivity : undefined)
  const growthEnabled = current?.growthEnabled === true || (current?.growthEnabled === undefined && persona?.growthEnabled === true)

  const headerParts: string[] = [`name=${name}`, `silent=${silent}`]
  if (proactivity !== undefined) headerParts.push(`proactivity=${proactivity}`)
  headerParts.push(`growthEnabled=${growthEnabled}`)
  lines.push(`persona: ${headerParts.join(' | ')}`)

  const description = nonEmptyString(basePersona?.description)
  if (description !== undefined) lines.push(`description: ${description}`)

  const style = isRecord(basePersona?.style) ? basePersona.style : undefined
  if (style !== undefined) {
    const renderedStyle = formatStyle(style)
    if (renderedStyle.length > 0) lines.push(`style: ${renderedStyle}`)
  }

  const growthSource = Array.isArray(persona?.growth)
    ? persona.growth
    : (Array.isArray(current?.growth) ? current.growth : [])
  const growthEntries = growthSource.filter(isRecord)
  if (growthEntries.length > 0) {
    lines.push(`growth (${growthEntries.length}):`)
    for (const item of growthEntries) {
      const flags: string[] = []
      if (typeof item.weight === 'number') flags.push(`w=${roundNum(item.weight, 1)}`)
      if (item.pinned === true) flags.push('pinned')
      if (item.enabled === false) flags.push('disabled')
      const id = nonEmptyString(item.id) ?? ''
      const text = nonEmptyString(item.text) ?? ''
      const flagSuffix = flags.length > 0 ? ` ${flags.join(' ')}` : ''
      lines.push(`- [${id}]${flagSuffix} ${text}`.trimEnd())
    }
  }

  if (current !== undefined) {
    if (current.moodEnabled === false) {
      lines.push('mood: disabled')
    } else if (isRecord(current.mood)) {
      const mood = current.mood
      const label = nonEmptyString(mood.label) ?? ''
      const dims = isRecord(mood.current)
        ? `energy=${roundNum(mood.current.energy)}, warmth=${roundNum(mood.current.warmth)}, calm=${roundNum(mood.current.calm)}`
        : ''
      const reason = nonEmptyString(mood.reason)
      const moodParts = [dims ? `${label} (${dims})` : label]
      if (reason !== undefined) moodParts.push(`reason=${reason}`)
      lines.push(`mood: ${moodParts.join(' | ')}`)
    }

    if (isRecord(current.vitals)) {
      const vitals = current.vitals
      const label = nonEmptyString(vitals.label) ?? ''
      const dims = isRecord(vitals.current)
        ? `hunger=${roundNum(vitals.current.hunger)}, thirst=${roundNum(vitals.current.thirst)}, sleepiness=${roundNum(vitals.current.sleepiness)}`
        : ''
      const vitalsParts = [dims ? `${label} (${dims})` : label]
      if (Array.isArray(vitals.hints) && vitals.hints.length > 0) {
        vitalsParts.push(`hints=${vitals.hints.map(String).join('；')}`)
      }
      lines.push(`vitals: ${vitalsParts.join(' | ')}`)
    }

    if (isRecord(current.posture)) {
      const posture = current.posture
      const label = nonEmptyString(posture.label) ?? ''
      const constraints = Array.isArray(posture.constraints) && posture.constraints.length > 0
        ? posture.constraints.map(String).join('；')
        : undefined
      lines.push(`posture: ${constraints ? `${label} | constraints=${constraints}` : label}`)
    }
  }

  return lines.join('\n')
}

function compactPage(
  raw: unknown,
  mapItem: (item: JsonRecord) => JsonRecord,
  keepWhenEmpty: boolean,
): JsonRecord | undefined {
  if (!isRecord(raw)) return undefined
  const count = typeof raw.count === 'number' ? raw.count : 0
  const more = raw.more === true
  const rawItems = Array.isArray(raw.items) ? raw.items.filter(isRecord).map(mapItem) : []
  if (!keepWhenEmpty && count === 0 && rawItems.length === 0) return undefined
  const out: JsonRecord = { count, more }
  if (rawItems.length > 0) out.items = rawItems
  if (typeof raw.offset === 'number' && raw.offset > 0) out.offset = raw.offset
  if (typeof raw.nextOffset === 'number') out.nextOffset = raw.nextOffset
  return out
}

function compactDiaryItem(item: JsonRecord): JsonRecord {
  const out: JsonRecord = { id: item.id, date: item.date, text: item.text }
  const moodLabel = nonEmptyString(item.moodLabel)
  if (moodLabel !== undefined) out.moodLabel = moodLabel
  return out
}

function compactReviewItem(item: JsonRecord): JsonRecord {
  return { kind: item.kind, key: item.key, text: item.text }
}

function compactPromiseItem(item: JsonRecord): JsonRecord {
  const out: JsonRecord = { id: item.id, text: item.text, status: item.status }
  if (typeof item.dueAt === 'number' && item.dueAt > 0) out.dueAt = item.dueAt
  const association = nonEmptyString(item.dateAssociation)
  if (association !== undefined) out.dateAssociation = association
  return out
}

function compactPlanItem(item: JsonRecord): JsonRecord {
  const out: JsonRecord = { start: item.start, end: item.end, activity: item.activity }
  const location = nonEmptyString(item.location)
  if (location !== undefined) out.location = location
  const detail = nonEmptyString(item.detail)
  if (detail !== undefined) out.detail = detail
  const withWho = nonEmptyString(item.with)
  if (withWho !== undefined) out.with = withWho
  return out
}

function compactDayPlan(raw: unknown): JsonRecord | null {
  if (!isRecord(raw)) return null
  const out: JsonRecord = { date: raw.date }
  const title = nonEmptyString(raw.title)
  if (title !== undefined) out.title = title
  const mood = nonEmptyString(raw.mood)
  if (mood !== undefined) out.mood = mood
  const dayType = nonEmptyString(raw.dayType)
  if (dayType !== undefined) out.dayType = dayType
  const hint = nonEmptyString(raw.hint)
  if (hint !== undefined) out.hint = hint
  const itemsPage = compactPage(raw.items, compactPlanItem, false)
  if (itemsPage !== undefined) out.items = itemsPage
  if (isRecord(raw.itemsReadMore)) out.itemsReadMore = raw.itemsReadMore
  return out
}

function compactSchedule(raw: unknown): JsonRecord | null {
  if (!isRecord(raw)) return null
  const out: JsonRecord = { wakeHour: raw.wakeHour, sleepHour: raw.sleepHour }
  const note = nonEmptyString(raw.note)
  if (note !== undefined) out.note = note
  const blocks = compactPage(raw.blocks, block => ({ start: block.start, end: block.end, text: block.text }), false)
  if (blocks !== undefined) out.blocks = blocks
  return out
}

/**
 * 将 `avenlo_companion_life` 的只读结果渲染为去噪紧凑 JSON（保留核心语义字段与单测 JSON 契约，剔除空页、全零统计与空属性）。
 * 写操作原样返回。
 * @param args - 工具调用参数。
 * @param resultJson - `execute()` 返回的原始 JSON 字符串。
 * @returns 面向模型的紧凑输出。
 */
export function renderCompanionLifeOutput(args: { action?: string }, resultJson: string): string {
  if (args.action !== 'get') return resultJson
  const parsed = parseJson(resultJson)
  if (!isRecord(parsed)) return resultJson

  const out: JsonRecord = {
    simulated: parsed.simulated ?? true,
    nature: parsed.nature ?? 'role-self-report',
    day: parsed.day,
  }
  if (isRecord(parsed.range)) out.range = parsed.range
  if (isRecord(parsed.query)) {
    const query: JsonRecord = {}
    for (const [key, value] of Object.entries(parsed.query)) {
      if (key === 'offset' && value === 0) continue
      if (value !== undefined) query[key] = value
    }
    if (Object.keys(query).length > 0) out.query = query
  }
  if (isRecord(parsed.enabled)) {
    const disabled = Object.entries(parsed.enabled).filter(([, enabled]) => enabled === false).map(([key]) => key)
    if (disabled.length > 0) out.disabled = disabled
  }

  const diary = compactPage(parsed.diary, compactDiaryItem, true)
  if (diary !== undefined) out.diary = diary
  const reviews = compactPage(parsed.reviews, compactReviewItem, false)
  if (reviews !== undefined) out.reviews = reviews
  const promises = compactPage(parsed.promises, compactPromiseItem, false)
  if (promises !== undefined) out.promises = promises

  out.schedule = compactSchedule(parsed.schedule)
  out.today = compactDayPlan(parsed.today)
  const tomorrow = compactDayPlan(parsed.tomorrow)
  if (tomorrow !== null) out.tomorrow = tomorrow

  const dayplans = compactPage(parsed.dayplans, item => compactDayPlan(item) ?? {}, false)
  if (dayplans !== undefined) out.dayplans = dayplans
  const recentPlans = compactPage(parsed.recentPlans, item => compactDayPlan(item) ?? {}, false)
  if (recentPlans !== undefined) out.recentPlans = recentPlans
  if (isRecord(parsed.recentPlansReadMore)) out.recentPlansReadMore = parsed.recentPlansReadMore
  if (isRecord(parsed.coverage)) out.coverage = parsed.coverage

  if (isRecord(parsed.omitted) && typeof parsed.omitted.count === 'number' && parsed.omitted.count > 0) {
    const omitted: JsonRecord = { count: parsed.omitted.count }
    if (typeof parsed.omitted.reason === 'string') omitted.reason = parsed.omitted.reason
    for (const [key, value] of Object.entries(parsed.omitted)) {
      if (key === 'count' || key === 'reason') continue
      if (typeof value === 'number' && value > 0) omitted[key] = value
    }
    out.omitted = omitted
  }

  return JSON.stringify(out)
}

function formatMetricList(raw: unknown): string | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const parts: string[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const label = nonEmptyString(item.label) ?? nonEmptyString(item.key)
    if (label === undefined || typeof item.value !== 'number') continue
    parts.push(`${label}=${roundNum(item.value, 1)}%`)
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

/**
 * 将 `avenlo_companion_body` 的只读结果渲染为高信噪比紧凑文本；写操作原样返回以保持写回执契约。
 * @param args - 工具调用参数。
 * @param resultJson - `execute()` 返回的原始 JSON 字符串。
 * @returns 面向模型的紧凑输出。
 */
export function renderCompanionBodyOutput(args: { action?: string }, resultJson: string): string {
  if (args.action !== 'get') return resultJson
  const parsed = parseJson(resultJson)
  if (!isRecord(parsed)) return resultJson

  const day = nonEmptyString(parsed.day) ?? ''
  const capturedAt = nonEmptyString(parsed.capturedAt) ?? ''
  if (parsed.enabled === false) {
    return `[companion_body] simulated=true | enabled=false | day=${day} | capturedAt=${capturedAt}`
  }

  const headerParts = ['simulated=true', `day=${day}`]
  if (capturedAt.length > 0) headerParts.push(`capturedAt=${capturedAt}`)
  const moodLabel = nonEmptyString(parsed.moodLabel)
  if (moodLabel !== undefined) headerParts.push(`mood=${moodLabel}`)
  if (isRecord(parsed.phase)) {
    const phaseName = nonEmptyString(parsed.phase.name) ?? nonEmptyString(parsed.phase.phase)
    const phaseDay = typeof parsed.phase.day === 'number' ? `day ${parsed.phase.day}` : undefined
    if (phaseName !== undefined) {
      headerParts.push(`phase=${phaseDay ? `${phaseName}(${phaseDay})` : phaseName}`)
    }
  }
  const config = isRecord(parsed.config) ? parsed.config : undefined
  if (typeof config?.intimacy === 'number' && config.intimacy > 0) {
    headerParts.push(`intimacy=${config.intimacy}`)
  }

  const lines: string[] = [`[companion_body] ${headerParts.join(' | ')}`]

  if (config !== undefined) {
    const note = nonEmptyString(config.note)
    if (note !== undefined) lines.push(`note: ${note}`)
    const alwaysPrompt = nonEmptyString(config.alwaysPrompt)
    if (alwaysPrompt !== undefined) lines.push(`alwaysPrompt: ${alwaysPrompt}`)
    const extraPrompt = nonEmptyString(config.extraPrompt)
    if (extraPrompt !== undefined) lines.push(`extraPrompt: ${extraPrompt}`)
  }

  if (isRecord(parsed.physical)) {
    const p = parsed.physical
    const physParts: string[] = []
    if (typeof p.hunger === 'number') physParts.push(`hunger=${roundNum(p.hunger, 1)}%`)
    if (typeof p.thirst === 'number') physParts.push(`thirst=${roundNum(p.thirst, 1)}%`)
    if (typeof p.sleepiness === 'number') physParts.push(`sleepiness=${roundNum(p.sleepiness, 1)}%`)
    if (typeof p.glucose === 'number') physParts.push(`glucose=${roundNum(p.glucose, 1)}%`)
    if (typeof p.coreTemp === 'number') physParts.push(`temp=${roundNum(p.coreTemp, 2)}°C`)
    if (p.sleeping === true) {
      const mode = nonEmptyString(p.sleepMode)
      physParts.push(mode ? `sleeping(${mode})` : 'sleeping')
    }
    if (physParts.length > 0) lines.push(`physical: ${physParts.join(', ')}`)
  }

  const stateText = formatMetricList(parsed.state)
  if (stateText !== undefined) lines.push(`state: ${stateText}`)
  const derivedText = formatMetricList(parsed.derived)
  if (derivedText !== undefined) lines.push(`derived: ${derivedText}`)
  const neuroText = formatMetricList(parsed.neurotransmitters)
  if (neuroText !== undefined) lines.push(`neurotransmitters: ${neuroText}`)

  if (isRecord(parsed.hormones)) {
    const hormoneParts = Object.entries(parsed.hormones)
      .filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value > 0)
      .map(([key, value]) => `${key}=${roundNum(value, 2)}`)
    if (hormoneParts.length > 0) lines.push(`hormones: ${hormoneParts.join(', ')}`)
  }

  const cycleParts: string[] = []
  if (Array.isArray(parsed.symptoms) && parsed.symptoms.length > 0) {
    cycleParts.push(`symptoms=${parsed.symptoms.map(String).join('、')}`)
  }
  if (typeof parsed.flow === 'number' && parsed.flow > 0) cycleParts.push(`flow=${parsed.flow}`)
  if (typeof parsed.pain === 'number' && parsed.pain > 0) cycleParts.push(`pain=${parsed.pain}`)
  if (parsed.dream === true) cycleParts.push('dream=true')
  if (cycleParts.length > 0) lines.push(`cycle: ${cycleParts.join(' | ')}`)

  if (isRecord(parsed.omitted) && typeof parsed.omitted.count === 'number' && parsed.omitted.count > 0) {
    const reason = nonEmptyString(parsed.omitted.reason) ?? 'credential_or_id_pattern'
    lines.push(`omitted: ${parsed.omitted.count} (${reason})`)
  }

  return lines.join('\n')
}

/**
 * 将 `avenlo_companion_todo` 的 `list` 结果渲染为紧凑清单，保留 `id`/`updatedAt` 以便后续编辑/删除。
 * @param args - 工具调用参数。
 * @param resultJson - `execute()` 返回的原始 JSON 字符串。
 * @returns 面向模型的紧凑输出。
 */
export function renderCompanionTodoOutput(args: { action?: string }, resultJson: string): string {
  if (args.action !== 'list') return resultJson
  const parsed = parseJson(resultJson)
  if (!Array.isArray(parsed)) return resultJson
  if (parsed.length === 0) return '暂无待办'

  const lines: string[] = []
  for (const item of parsed) {
    if (!isRecord(item)) continue
    const mark = item.done === true ? 'x' : ' '
    const id = nonEmptyString(item.id) ?? ''
    const updatedAt = typeof item.updatedAt === 'number' ? String(item.updatedAt) : ''
    const text = nonEmptyString(item.text) ?? ''
    const due = typeof item.dueAt === 'number' && item.dueAt > 0 ? ` | dueAt=${item.dueAt}` : ''
    lines.push(`- [${mark}] id=${id} updatedAt=${updatedAt} ${text}${due}`)
  }
  return lines.length > 0 ? lines.join('\n') : '暂无待办'
}
