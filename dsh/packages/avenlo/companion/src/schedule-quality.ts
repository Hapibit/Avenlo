/** 第 8 天日程提示词渲染与落盘前确定性质量门禁评估（防复读 + 场景跨度 + 跨午夜作息贴合度）。 */
import { type DayPlan, type DayPlanItem } from './life.ts'
import {
  activityDomainLabel,
  classifyActivityDomain,
  extractPlanWakeSleepHours,
  sliceRecentWindowPlans,
  toCircadianSleepHour,
  type Day8ScheduleForecast,
} from './schedule-forecast.ts'
import { isNightSleepActivityText, isSleepActivityText, normalizeComparableText } from './shared.ts'

/** 落盘前质检评估结果。 */
export interface DayPlanQualityAssessment {
  readonly passed: boolean
  readonly score: number
  readonly maxActivityOverlap: number
  readonly repeatedPairCount: number
  readonly distinctLocations: number
  readonly wakeDriftHours: number
  readonly sleepDriftHours: number
  readonly issues: readonly string[]
  readonly retryFeedback: string
}

function extractBigrams(text: string): Set<string> {
  const clean = normalizeComparableText(text)
  const chars = Array.from(clean)
  const result = new Set<string>()
  const first = chars[0]
  if (first === undefined) return result
  if (chars.length === 1) {
    result.add(first)
    return result
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    const left = chars[i]
    const right = chars[i + 1]
    if (left !== undefined && right !== undefined) result.add(`${left}${right}`)
  }
  return result
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) {
    if (b.has(token)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union <= 0 ? 0 : intersection / union
}

/**
 * 将第 8 天预测画像与前 7 天紧凑摘录渲染为高信噪比的提示词指导块。
 * @param forecast - 已计算的第 8 天预测画像。
 * @param recentPlans - 目标日前 7 天内的历史日程。
 * @returns 可直接拼入 `dayplan`/`tomorrow` 提示词的约束段落。
 */
export function formatForecastPromptBlock(
  forecast: Day8ScheduleForecast,
  recentPlans: readonly DayPlan[],
): string {
  const lines: string[] = []
  const sorted = sliceRecentWindowPlans(recentPlans, forecast.targetDate, 7)

  if (sorted.length > 0) {
    const summaryLines = sorted.map((plan) => {
      const activeItems = plan.items.filter(item => !isSleepActivityText(item.activity))
      const top = (activeItems.length > 0 ? activeItems : plan.items).slice(0, 4)
      const ownerTag = plan.source === 'owner-ui' ? '[用户调整]' : ''
      const weeklyTag = forecast.sameWeekdayAnchor?.date === plan.date ? '[上周同星期]' : ''
      return `${plan.date}${weeklyTag}${ownerTag}《${plan.title}》：${top.map(item => `${item.start}-${item.end} ${item.activity}${item.location ? `@${item.location}` : ''}`).join('；')}`
    })
    lines.push(`近期 ${sorted.length} 日日程窗口（前 7 天历史规律参考）：\n- ${summaryLines.join('\n- ')}`)
  }

  const anchorBits: string[] = [
    `预测起居骨架：约 ${forecast.predictedWakeClock} 起床、${forecast.predictedSleepClock} 入睡（样本 ${forecast.sampleDays}/7 天，置信度 ${Math.round(forecast.confidence * 100)}%）`,
  ]
  if (forecast.sameWeekdayAnchor !== null) {
    anchorBits.push(
      `上周同星期锚点（${forecast.sameWeekdayAnchor.date}《${forecast.sameWeekdayAnchor.title}》）：核心节奏可温和延续（参考活动：${forecast.sameWeekdayAnchor.keyActivities.join('、') || '日常'}；场景：${forecast.sameWeekdayAnchor.keyLocations.join('、') || '多场景'}），但具体细节与措辞要焕新`,
    )
  }
  if (forecast.preferredDomains.length > 0) {
    anchorBits.push(`近 7 天高亲和度倾向：${forecast.preferredDomains.map(activityDomainLabel).join('、')}${forecast.positiveLocations.length > 0 ? `（常偏爱场景：${forecast.positiveLocations.join('、')}）` : ''}`)
  }
  if (forecast.continuingThreads.length > 0) {
    anchorBits.push(`建议自然承接的近况线索：${forecast.continuingThreads.join('；')}`)
  }
  if (forecast.userRhythmHint !== null) {
    anchorBits.push(`主人近 7 天脱敏活跃节拍合拍参考（仅用于搭子作息错峰/同频，严禁替用户排程或提及监测细节）：${forecast.userRhythmHint}`)
  }
  lines.push(`第 8 天贴合度预测（骨架稳、像同一个活人）：\n- ${anchorBits.join('\n- ')}`)

  const diversityBits: string[] = []
  if (forecast.deficitDomains.length > 0) {
    diversityBits.push(`需求赤字补位（前 7 天偏少，今日优先安排）：${forecast.deficitDomains.map(activityDomainLabel).join('、')}`)
  }
  if (forecast.saturatedDomains.length > 0) {
    diversityBits.push(`疲劳/过载降权（近几天偏多，今日适度减量）：${forecast.saturatedDomains.map(activityDomainLabel).join('、')}`)
  }
  if (forecast.cooledActivities.length > 0 || forecast.cooledLocations.length > 0) {
    const avoid = [
      forecast.cooledActivities.length > 0 ? `近 3 天已用活动：${forecast.cooledActivities.join('、')}` : '',
      forecast.cooledLocations.length > 0 ? `近 3 天高频地点：${forecast.cooledLocations.join('、')}` : '',
    ].filter(Boolean).join('；')
    diversityBits.push(`防重复冷却约束：请主动避开或明显改换上述近 3 天重复组合（${avoid}），不要连续几天复用同一套活动名与单一地点。`)
  }
  if (forecast.exemptWeeklyHabits.length > 0) {
    diversityBits.push(`周期习惯豁免：上周同星期特征（${forecast.exemptWeeklyHabits.join('、')}）允许以新细节温和延续，不必机械回避。`)
  }
  diversityBits.push('鲜活细节约束：外出、逛街、探店与餐饮时段必须写出具体街区/店名及打算买或吃喝的咖啡、甜点、菜品或小物，拒绝「出门散步」「买点东西」等空泛敷衍表述。')
  if (diversityBits.length > 0) {
    lines.push(`多样性与需求平衡（血肉活、防复读）：\n- ${diversityBits.join('\n- ')}`)
  }

  lines.push(`请在输出 JSON 的 hint 字段中用 1 句自然中文概括今天为什么这样安排（例如：「${forecast.rationale}」）。`)
  return lines.join('\n')
}

/**
 * 在落盘前对模型生成的第 8 天日程执行确定性质量评估（防复读 + 场景跨度 + 跨午夜作息贴合度 + 退化段数惩罚）。
 * @param candidate - 已规范化的候选日程片段。
 * @param forecast - 第 8 天预测画像。
 * @param recentPlans - 目标日前的历史日程（自动截取 `[D-7, D-1]` 内近 3 天校验）。
 * @returns 质检分数、未过线原因与可直接追加给模型重写的诊断反馈。
 */
export function evaluateDayPlanQuality(
  candidate: { readonly title: string; readonly items: readonly DayPlanItem[] },
  forecast: Day8ScheduleForecast,
  recentPlans: readonly DayPlan[],
): DayPlanQualityAssessment {
  const recent3 = sliceRecentWindowPlans(recentPlans, forecast.targetDate, 3)
  const activeItems = candidate.items.filter(item => !isSleepActivityText(item.activity))
  const distinctLocations = new Set(activeItems.map(item => item.location.trim()).filter(Boolean)).size
  const exemptNorms = new Set(forecast.exemptWeeklyHabits.map(normalizeComparableText))

  const candidateGrams = activeItems.map(item => ({
    act: item.activity.trim(),
    loc: item.location.trim(),
    normAct: normalizeComparableText(item.activity),
    pair: `${normalizeComparableText(item.activity)}@${normalizeComparableText(item.location)}`,
    grams: extractBigrams(item.activity),
  }))

  let maxActivityOverlap = 0
  let worstOverlapDate = ''
  const repeatedPairLabels: string[] = []
  const seenRepeatedPairs = new Set<string>()

  for (const prior of recent3) {
    const priorActive = prior.items.filter(item => !isSleepActivityText(item.activity))
    if (priorActive.length === 0 || candidateGrams.length === 0) continue
    const priorGrams = priorActive.map(item => ({
      pair: `${normalizeComparableText(item.activity)}@${normalizeComparableText(item.location)}`,
      grams: extractBigrams(item.activity),
    }))
    let matchedCount = 0
    for (const current of candidateGrams) {
      if (exemptNorms.has(current.normAct)) continue
      if (priorGrams.some(old => jaccardSimilarity(current.grams, old.grams) >= 0.65)) matchedCount += 1
      if (priorGrams.some(old => old.pair === current.pair) && !seenRepeatedPairs.has(current.pair)) {
        seenRepeatedPairs.add(current.pair)
        repeatedPairLabels.push(`${current.act}@${current.loc}（与 ${prior.date} 撞车）`)
      }
    }
    const overlap = matchedCount / candidateGrams.length
    if (overlap > maxActivityOverlap) {
      maxActivityOverlap = overlap
      worstOverlapDate = prior.date
    }
  }

  const { wakeHour, sleepExtendedHour } = extractPlanWakeSleepHours({ items: [...candidate.items] })
  const hasNightSleep = candidate.items.some(item => isNightSleepActivityText(item.activity))
  const wakeDriftHours = wakeHour === null ? (forecast.sampleDays >= 2 ? 4 : 0) : Math.abs(wakeHour - forecast.predictedWakeHour)
  const predictedSleepExt = toCircadianSleepHour(forecast.predictedSleepHour)
  const sleepDriftHours = sleepExtendedHour === null
    ? (forecast.sampleDays >= 2 ? 4 : 0)
    : Math.abs(sleepExtendedHour - predictedSleepExt)

  const issues: string[] = []
  let score = 100

  if (recent3.length >= 1 && candidateGrams.length >= 2 && maxActivityOverlap >= 0.5) {
    issues.push(`与 ${worstOverlapDate} 的非睡眠活动重合度高达 ${Math.round(maxActivityOverlap * 100)}%，需要更换具体活动安排`)
    score -= Math.round(maxActivityOverlap * 45)
  }
  if (recent3.length >= 1 && repeatedPairLabels.length >= 2) {
    issues.push(`有 ${repeatedPairLabels.length} 段“活动+地点”与近 3 天完全重复：${repeatedPairLabels.slice(0, 3).join('、')}`)
    score -= Math.min(35, repeatedPairLabels.length * 14)
  }
  if (recent3.length >= 2 && activeItems.length <= 2) {
    issues.push(`全天仅排了 ${activeItems.length} 段非睡眠活动，过于笼统退化，请按三餐与上午/下午/傍晚/晚间细分为 5–8 段真实日常`)
    score -= 30
  } else if (
    !forecast.lowEnergyDay
    && ((activeItems.length >= 4 && distinctLocations < 3) || (activeItems.length === 3 && distinctLocations <= 1))
  ) {
    issues.push(`全天 ${activeItems.length} 段非睡眠活动仅用了 ${distinctLocations} 个地点，场景过于单一，请自然轮换至少 3 个室内外虚拟角落`)
    score -= 22
  }
  if (forecast.sampleDays >= 2 && !hasNightSleep) {
    issues.push('缺少夜间睡眠时段，请补齐符合预测作息的夜间休息段')
    score -= 25
  } else if (forecast.sampleDays >= 2 && (wakeDriftHours > 3 || sleepDriftHours > 3)) {
    issues.push(`起居时间与近 ${forecast.sampleDays} 天预测骨架（起床约 ${forecast.predictedWakeClock}、入睡约 ${forecast.predictedSleepClock}）偏差过大`)
    score -= 20
  }

  if (forecast.deficitDomains.length > 0 && activeItems.length > 0) {
    const coveredDomains = new Set(activeItems.map(item => classifyActivityDomain(item.activity, item.detail, item.location)))
    if (forecast.deficitDomains.some(domain => coveredDomains.has(domain))) score = Math.min(100, score + 6)
    else score -= 6
  }

  const passed = issues.length === 0
  const retryFeedback = passed
    ? ''
    : [
      '【质检打回 · 请重写一次】上一版日程未通过多样性与 7 天贴合度核验：',
      ...issues.map((issue, idx) => `${idx + 1}. ${issue}`),
      forecast.deficitDomains.length > 0
        ? `请优先补足今日稀缺维度（${forecast.deficitDomains.map(activityDomainLabel).join('、')}），换新活动名与具体街区/店铺/饮食细节，同时守住 00:00-24:00 连续覆盖与不编造共同经历底线，只输出修正后的合法 JSON。`
        : '请换新活动名与具体街区/店铺/饮食细节，同时守住 00:00-24:00 连续覆盖与不编造共同经历底线，只输出修正后的合法 JSON。',
    ].join('\n')

  return {
    passed,
    score: Math.max(0, Math.min(100, score)),
    maxActivityOverlap: Math.round(maxActivityOverlap * 100) / 100,
    repeatedPairCount: repeatedPairLabels.length,
    distinctLocations,
    wakeDriftHours: Math.round(wakeDriftHours * 10) / 10,
    sleepDriftHours: Math.round(sleepDriftHours * 10) / 10,
    issues,
    retryFeedback,
  }
}
