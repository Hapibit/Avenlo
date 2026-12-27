/**
 * 学习域 FSRS-6 DSR（21 参数幂律遗忘曲线）人类掌握状态机、工程确定性槽位抽取与跨工作区可迁移性过滤。
 * 遵循 2025–2026 顶刊/顶会共识：AI 侧知识本体零衰减，仅人类掌握态按 FSRS-6 反向紧迫度调度复习。
 */
import { isStudyMemoryText } from './confirmation-policy.ts'
import type { MemoryFsrsState, MemoryKind, MemoryRecord } from './types.ts'

/** FSRS-6 默认 21 参数（w0–w20，含 w20 个性化幂律衰减指数）。 */
const FSRS6_DEFAULT_WEIGHTS: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956,
  6.4133, 0.8334, 3.0194, 0.001,
  1.8722, 0.1666, 0.796, 1.4835,
  0.0614, 0.2629, 1.6483, 0.6014,
  1.8729, 0.5425, 0.0912, 0.0658,
  0.1542,
] as const

/** 默认目标保持率阈值；人类可提取率跌破此值时复习紧迫度上升。 */
const FSRS_DEFAULT_TARGET_RETENTION = 0.85
/** 晋升 verified_mastered 的最低跨间隔复测次数与稳定性门槛（天）。 */
const FSRS_MASTERY_MIN_VERIFIED_INTERVALS = 2
const FSRS_MASTERY_MIN_STABILITY_DAYS = 21
const MIN_SPACED_INTERVAL_MS = 20 * 3_600_000

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/**
 * 计算 FSRS-6 幂律可提取率 R(t, S) ∈ [0, 1]（t = S 时 R = 0.9）。
 * @param state - 学习记忆的 FSRS 状态。
 * @param nowMs - 评估时刻（Unix 毫秒时间戳）。
 * @param decayExponent - 幂律衰减指数 w20。
 * @returns `[0, 1]` 范围内的可提取率。
 */
export function computeFsrsRetrievability(
  state: MemoryFsrsState,
  nowMs = Date.now(),
  decayExponent = FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542,
): number {
  const lastMs = Date.parse(state.lastReviewedAt)
  if (!Number.isFinite(lastMs)) return 0.5
  const elapsedDays = Math.max(0, (nowMs - lastMs) / 86_400_000)
  const stability = Math.max(0.1, state.stabilityDays)
  const decay = Math.max(0.05, decayExponent)
  const factor = Math.pow(0.9, -1 / decay) - 1
  return clamp(Math.pow(1 + factor * (elapsedDays / stability), -decay), 0, 1)
}

/**
 * 计算学习域复习紧迫度（随 R(t) 下跌单调上升）；未达到期阈值前保持温和，跌破后显著抬升。
 * @param state - 学习记忆的 FSRS 状态。
 * @param nowMs - 评估时刻（Unix 毫秒时间戳）。
 * @param targetRetention - 目标保持率阈值（默认 `0.85`）。
 * @returns `[0, 2]` 范围内的复习紧迫度分值。
 */
export function computeStudyReviewUrgency(
  state: MemoryFsrsState,
  nowMs = Date.now(),
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
): number {
  const retrievability = computeFsrsRetrievability(state, nowMs)
  const deficit = Math.max(0, targetRetention - retrievability)
  const base = 1 - retrievability
  return clamp(base + deficit * 1.5, 0, 2)
}

/**
 * 按目标保持率（默认 0.85）与幂律衰减指数 w20 反解 FSRS-6 下次复习间隔（天）。
 */
function invertFsrsIntervalDays(
  stabilityDays: number,
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
  decayExponent = FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542,
): number {
  const decay = Math.max(0.05, decayExponent)
  const factor = Math.pow(0.9, -1 / decay) - 1
  const safeTarget = clamp(targetRetention, 0.5, 0.99)
  const raw = (Math.max(0.1, stabilityDays) / factor) * (Math.pow(safeTarget, -1 / decay) - 1)
  return clamp(Math.round(raw * 10) / 10, 0.5, 365)
}

/**
 * 创建学习域新错题/薄弱点的初始 FSRS-6 状态（基于 w0–w5 初始化 D/S，首次复习至少 24 小时后验证，杜绝“当下懂了=已掌握”）。
 * @param nowIso - 建卡时刻的 ISO 时间戳。
 * @param weak - 是否按薄弱点/错题（rating=1）初始化。
 * @returns 初始化的 FSRS-6 状态对象。
 */
export function createInitialFsrsState(nowIso = new Date().toISOString(), weak = true): MemoryFsrsState {
  const w = FSRS6_DEFAULT_WEIGHTS
  const nowMs = Date.parse(nowIso)
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const initialRating = weak ? 1 : 3
  const w0 = w[0] ?? 0.212
  const w2 = w[2] ?? 2.3065
  const w4 = w[4] ?? 6.4133
  const w5 = w[5] ?? 0.8334
  const stabilityDays = Math.round(clamp(weak ? Math.max(1.0, w0) : Math.max(2.3, w2), 0.5, 30) * 100) / 100
  const difficulty = Math.round(clamp(w4 - Math.exp(w5 * (initialRating - 1)) + 1, 1, 10) * 100) / 100
  const intervalDays = invertFsrsIntervalDays(stabilityDays)
  const nextReviewAt = new Date(safeNowMs + intervalDays * 86_400_000).toISOString()
  return {
    difficulty,
    stabilityDays,
    lastReviewedAt: new Date(safeNowMs).toISOString(),
    nextReviewAt,
    reps: 0,
    lapses: weak ? 1 : 0,
    verifiedIntervals: 0,
  }
}

/**
 * 按 4 档评分（1=Again 错/忘, 2=Hard 提示后对, 3=Good 独立做对, 4=Easy 迅速变式做对）推进完整 21 参数 FSRS-6 DSR 状态，
 * 并按目标保持率 0.85 反解下次复习间隔。
 * 仅当经历 >=2 次跨间隔（>=20h）独立成功复测且稳定性 >=21 天时才允许晋升 `mastered`。
 * @param previous - 先前 FSRS-6 状态；冷启动时为 `undefined`。
 * @param rating - 本次复测自评等级（`1`–`4`）。
 * @param nowIso - 复测时刻的 ISO 时间戳。
 * @param targetRetention - 目标保持率阈值（默认 `0.85`）。
 * @returns 更新后的 FSRS 状态及是否满足 `mastered` 晋升条件标志。
 */
export function advanceFsrsState(
  previous: MemoryFsrsState | undefined,
  rating: 1 | 2 | 3 | 4,
  nowIso = new Date().toISOString(),
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
): { readonly fsrs: MemoryFsrsState; readonly promotedToMastered: boolean } {
  if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
    throw new Error('memory: FSRS rating 必须为 1–4 整数。')
  }
  const w = FSRS6_DEFAULT_WEIGHTS
  const nowMs = Date.parse(nowIso)
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const base = previous ?? createInitialFsrsState(new Date(safeNowMs).toISOString(), rating === 1)
  const lastMs = Date.parse(base.lastReviewedAt)
  const elapsedMs = Number.isFinite(lastMs) ? Math.max(0, safeNowMs - lastMs) : 0
  const elapsedDays = elapsedMs / 86_400_000
  const r = computeFsrsRetrievability(base, safeNowMs, w[20] ?? 0.1542)

  // FSRS-6 难度均值回归更新（使用 w4, w5, w6, w7）
  const d0Good = clamp((w[4] ?? 6.4133) - Math.exp((w[5] ?? 0.8334) * 2) + 1, 1, 10)
  const deltaD = -(w[6] ?? 3.0194) * (rating - 3)
  const dampedD = base.difficulty + deltaD * ((10 - base.difficulty) / 9)
  const w7 = w[7] ?? 0.001
  const nextD = clamp(w7 * d0Good + (1 - w7) * dampedD, 1, 10)

  let nextS: number
  let nextLapses = base.lapses
  let nextVerified = base.verifiedIntervals

  if (base.reps === 0 && (previous === undefined || elapsedDays < 1)) {
    // 首次复测（含建卡时预置 reps=0 初始态且未跨日）：按 w0..w3 初始化稳定性，不重复叠加初始 weak lapses
    const initS = w[rating - 1] ?? 1.0
    nextS = clamp(Math.max(0.5, initS), 0.5, 3650)
    if (rating === 1) {
      nextLapses = Math.max(1, base.lapses)
      nextVerified = 0
    }
  } else if (elapsedDays < 1 && base.reps > 0) {
    // 同日短间隔复习（FSRS-6 使用 w17, w18, w19）；严格遵守 20h 跨间隔门槛
    const shortTermFactor = Math.exp((w[17] ?? 0.5425) * (rating - 3 + (w[18] ?? 0.0912)))
      * Math.pow(Math.max(0.1, base.stabilityDays), -(w[19] ?? 0.0658))
    const boundedFactor = rating >= 3 ? Math.max(1, shortTermFactor) : shortTermFactor
    nextS = clamp(base.stabilityDays * boundedFactor, 0.2, 3650)
    if (rating === 1) {
      nextLapses += 1
      nextVerified = 0
    } else if (rating >= 3 && elapsedMs >= MIN_SPACED_INTERVAL_MS) {
      nextVerified += 1
    }
  } else if (rating === 1) {
    // 遗忘后稳定性重置（FSRS-6 使用 w11, w12, w13, w14）
    nextLapses = base.reps === 0 ? Math.max(1, base.lapses) : base.lapses + 1
    nextVerified = 0
    const sForget = (w[11] ?? 1.4835)
      * Math.pow(nextD, -(w[12] ?? 0.0614))
      * (Math.pow(base.stabilityDays + 1, w[13] ?? 0.2629) - 1)
      * Math.exp((w[14] ?? 1.6483) * (1 - r))
    nextS = clamp(Math.min(base.stabilityDays, Math.max(w[0] ?? 0.212, sForget)), 0.2, 3650)
  } else {
    // 跨日回忆成功稳定性增长（FSRS-6 使用 w8, w9, w10, w15, w16）
    const hardPenalty = rating === 2 ? (w[15] ?? 0.6014) : 1
    const easyBonus = rating === 4 ? (w[16] ?? 1.8729) : 1
    const gain = Math.exp(w[8] ?? 1.8722)
      * (11 - nextD)
      * Math.pow(Math.max(0.1, base.stabilityDays), -(w[9] ?? 0.1666))
      * (Math.exp((w[10] ?? 0.796) * (1 - r)) - 1)
      * hardPenalty
      * easyBonus
    nextS = clamp(base.stabilityDays * (1 + Math.max(0.15, gain)), 0.5, 3650)
    if (rating >= 3 && elapsedMs >= MIN_SPACED_INTERVAL_MS) {
      nextVerified += 1
    }
  }

  const intervalDays = invertFsrsIntervalDays(nextS, targetRetention, w[20] ?? 0.1542)
  const fsrs: MemoryFsrsState = {
    difficulty: Math.round(nextD * 100) / 100,
    stabilityDays: Math.round(nextS * 100) / 100,
    lastReviewedAt: new Date(safeNowMs).toISOString(),
    nextReviewAt: new Date(safeNowMs + intervalDays * 86_400_000).toISOString(),
    reps: base.reps + 1,
    lapses: nextLapses,
    verifiedIntervals: nextVerified,
  }
  const promotedToMastered = rating >= 3
    && fsrs.verifiedIntervals >= FSRS_MASTERY_MIN_VERIFIED_INTERVALS
    && fsrs.stabilityDays >= FSRS_MASTERY_MIN_STABILITY_DAYS
  return { fsrs, promotedToMastered }
}

/**
 * 0-Token 确定性工程互斥槽位键抽取（严格限定项目域，按子服务/前后端分层/运行时语言细分槽位，
 * 杜绝跨服务端口、前后端框架、多语言版本或学习笔记之间静默误覆盖）。
 */
const SLOT_TROUBLESHOOTING_RE = /(?:踩坑|有个坑|的坑|大坑|深坑|排障|报错|异常|\bbug\b|失败|警告|问题排查|修复了|会导致|引发|崩溃|被占用|死锁|\boom\b|兼容性|锁库)/iu
const SLOT_CLAUSE_NEGATION_RE = new RegExp([
  String.raw`(?:禁止|严禁|切勿|切忌|勿用|禁用|停用|弃用|不能暴露|禁公网|`,
  String.raw`(?:避免|不要|别|不能|不再|暂不|不建议|不推荐)(?:再|继续|直接|随便|轻易)?`,
  String.raw`(?:使用|用|采用|改用|改为|选|监听|开放|暴露)|`,
  String.raw`\b(?:do\s+not|don't|never|avoid|stop|forbid|ban|no\s+longer)\s+(?:use|using|adopt|switch\s+to)\b)`,
].join(''), 'iu')

function stripNegatedSlotClauses(norm: string): string {
  const kept: string[] = []
  for (const rawClause of norm.split(/[，,。；;！!？?\n]+/u)) {
    const clause = rawClause.trim()
    if (clause.length === 0) continue
    if (!SLOT_CLAUSE_NEGATION_RE.test(clause)) {
      kept.push(clause)
      continue
    }
    // 仅在显式转折“而/而是/转而 + 改为/改用/换用/迁移到”或英文 “instead use/switch to” 时保留后半句正面选型。
    const zhPivot = /(?:转?而(?:是)?\s*((?:统一|正式)?(?:改用|改为|换用|换成|迁移到)[\s\S]+))$/iu.exec(clause)
    if (zhPivot?.[1] !== undefined && !SLOT_CLAUSE_NEGATION_RE.test(zhPivot[1])) {
      kept.push(zhPivot[1].trim())
      continue
    }
    const enPivot = /\b(?:instead\s+(?:use|using|switch(?:ed)?\s+to)|use\s+[\s\S]+?\s+instead)\b[\s\S]*/iu.exec(clause)
    if (enPivot?.[0] !== undefined && !SLOT_CLAUSE_NEGATION_RE.test(enPivot[0])) {
      kept.push(enPivot[0].trim())
    }
  }
  return kept.join('，')
}

const EN_PKG_MANAGER_RE = new RegExp([
  String.raw`(?:包管理器|package\s*manager|`,
  String.raw`(?:统一|改|固定|换)?(?:使用|用|采用|迁移到|切换到|换成)\s*(?:pnpm|npm|yarn|bun)(?![a-z0-9_-])|`,
  String.raw`\b(?:use|uses|using|prefer|prefers|switch(?:ed)?\s+to|migrat(?:ed|e)\s+to|default(?:s)?\s+to)\s+`,
  String.raw`(?:pnpm|npm|yarn|bun)(?![a-z0-9_-]))`,
].join(''), 'iu')
const EXPLICIT_RUNTIME_NOUN_RE = /(?:运行时|\bruntime\b)/iu
const EXPLICIT_PKG_NOUN_RE = /(?:包管理器|package\s*manager|依赖|install)/iu
const EN_DATABASE_RE = new RegExp([
  String.raw`(?:数据库(?:选型|用|改为|改用|换用|是|为)|`,
  String.raw`(?:使用|采用|改用|迁移到)\s*(?:postgres(?:ql)?|mysql|sqlite|mongodb|duckdb)(?![a-z0-9_-])|`,
  String.raw`\bdatabase\s*(?:is|uses?|switched\s+to|migrated\s+to)|`,
  String.raw`\b(?:use|uses|using|adopt(?:ed)?|switch(?:ed)?\s+to|migrat(?:ed|e)\s+to|prefer(?:s)?)\s+`,
  String.raw`(?:postgres(?:ql)?|mysql|mariadb|sqlite|mongodb|duckdb)(?![a-z0-9_-]))`,
].join(''), 'iu')
const BILINGUAL_EDITOR_RE = new RegExp([
  String.raw`(?:(?:代码)?编辑器|\b(?:code\s*)?editor\b|\bide\b|`,
  String.raw`(?:平时|主要|默认|现在|改|换|统一)?(?:使用|用|改用|换用|偏爱|首选)\s*`,
  String.raw`(?:neovim|nvim|vim|vs\s*code|vscode|cursor|zed|emacs|intellij|webstorm|helix|sublime)(?![a-z0-9_-])|`,
  String.raw`\b(?:use|uses|using|prefer|prefers|switch(?:ed)?\s+to|edit(?:s|ing)?\s+with)\s+`,
  String.raw`(?:neovim|nvim|vim|vs\s*code|vscode|cursor|zed|emacs|intellij|webstorm|helix|sublime)(?![a-z0-9_-]))`,
].join(''), 'iu')
const BILINGUAL_PROG_LANG_RE = new RegExp([
  String.raw`(?:(?:主要|首选|默认|项目)?编程语言|(?:primary|preferred|default|main)\s+(?:programming\s+)?language|`,
  String.raw`(?:主要|默认|统一|首选|改用|改写|偏好)(?:用|使用|写)\s*`,
  String.raw`(?:typescript|javascript|python|rust|golang|go|java|kotlin|swift|c\+\+)(?![a-z0-9_-])|`,
  String.raw`\b(?:code|codes|write|writes|program|programs)\s+(?:primarily\s+|mainly\s+)?in\s+`,
  String.raw`(?:typescript|javascript|python|rust|golang|go|java|kotlin|swift|c\+\+)(?![a-z0-9_-]))`,
].join(''), 'iu')
const BILINGUAL_SPOKEN_LANG_RE = new RegExp([
  String.raw`(?:(?:母语|回复|回答|交流|沟通)语言|(?:native|spoken|reply|response)\s+language|`,
  String.raw`(?:用|使用)(?:中文|英文|英语|日语)(?:回复|回答|交流)|`,
  String.raw`\b(?:reply|respond|answer)\s+in\s+(?:chinese|english|japanese)\b)`,
].join(''), 'iu')
const BILINGUAL_ALLERGY_RE = new RegExp([
  String.raw`(?:过敏|忌口|过敏原|不能吃|`,
  String.raw`\b(?:allerg(?:y|ic|ies)|intoleran(?:t|ce)|cannot\s+eat|can't\s+eat|dietary\s+restriction)\b)`,
].join(''), 'iu')

const CANONICAL_ALLERGEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['peanut', /(?:花生|\bpeanuts?\b)/iu],
  ['penicillin', /(?:青霉素|\bpenicillin\b)/iu],
  ['nut', /(?:坚果|\b(?:tree\s+)?nuts?\b)/iu],
  ['seafood', /(?:海鲜|\bseafood\b)/iu],
  ['shellfish', /(?:贝壳|\bshellfish\b)/iu],
  ['shrimp', /(?:虾蟹|虾|螃蟹|\bshrimps?\b|\bprawns?\b)/iu],
  ['milk', /(?:牛奶|乳糖|\b(?:milk|dairy|lactose)\b)/iu],
  ['gluten', /(?:麸质|小麦|\b(?:gluten|wheat)\b)/iu],
  ['soy', /(?:大豆|\bsoy(?:beans?)?\b)/iu],
  ['sesame', /(?:芝麻|\bsesame\b)/iu],
  ['egg', /(?:鸡蛋|\beggs?\b)/iu],
  ['mango', /(?:芒果|\bmang(?:o|oes|os)\b)/iu],
  ['strawberry', /(?:草莓|\bstrawberr(?:y|ies)\b)/iu],
  ['aspirin', /(?:阿司匹林|\baspirin\b)/iu],
  ['cephalosporin', /(?:头孢|\bcephalosporins?\b)/iu],
  ['sulfa', /(?:磺胺|\bsulfa(?:drugs?)?\b)/iu],
  ['pollen', /(?:花粉|\bpollen\b)/iu],
  ['dust-mite', /(?:尘螨|\bdust[\s-]?mites?\b)/iu],
  ['pet-dander', /(?:猫毛|狗毛|\bpet[\s-]?dander\b)/iu],
  ['alcohol', /(?:酒精|\balcohol\b)/iu],
]

function extractCanonicalAllergySlot(norm: string): string | undefined {
  let matched: string | undefined
  for (const [canonical, pattern] of CANONICAL_ALLERGEN_PATTERNS) {
    if (!pattern.test(norm)) continue
    if (matched !== undefined && matched !== canonical) return undefined
    matched = canonical
  }
  return matched === undefined ? undefined : `user::allergy:${matched}`
}

const BILINGUAL_TIMEZONE_RE = new RegExp([
  String.raw`(?:时区|北京时间|太平洋时间|美东时间|东京时间|`,
  String.raw`\b(?:time\s*zone|tz)\b|\b(?:utc|gmt)[+-]\d{1,2}\b|`,
  String.raw`\b(?:asia|america|europe|pacific|australia)\/[a-z_]+\b|\b(?:pst|pdt|est|edt|cst|cet|jst)\b)`,
].join(''), 'iu')
const NON_GEO_LOCATION_CONTEXT_RE = new RegExp([
  String.raw`\b(?:config(?:uration)?|file|files|folder|directory|path|repo|repository|code(?:base)?|`,
  String.raw`server|service|package|packages|module|branch|test|tests|vitest|jest|playwright|`,
  String.raw`github|gitlab|bitbucket|docker|kubernetes|k8s|pnpm|npm|yarn|bun|vite|webpack|`,
  String.raw`postgres(?:ql)?|mysql|sqlite|mongodb|redis|react|vue|next\.?js|angular|svelte|`,
  String.raw`typescript|javascript|python|rust|golang|java|kotlin|swift|aws|gcp|azure|vercel|cloudflare|`,
  String.raw`drizzle|prisma|graphql|grpc)\b`,
  String.raw`|(?:^|[\s"'\x60(])(?:src|packages|apps|lib|dist|config)\/`,
  String.raw`|(?:仓库|项目|代码|文件|目录|路径|配置|服务|数据库|框架|测试|构建|脚本)`,
  String.raw`|迁(?:移|往)?到\s*(?:pnpm|npm|yarn|bun|vite|vitest|jest|postgres(?:ql)?|mysql|sqlite|github|gitlab|docker|react|vue|next\.?js)`,
].join(''), 'iu')
const ZH_RESIDENCE_LOCATION_RE = new RegExp([
  String.raw`(?:居住在?|常驻(?!核心|全局|偏好|记忆|规则|内存|进程|后台|服务|任务|状态|窗口|卡片|索引|列表|缓存|目录|模块|字段|配置|提示|面板|条目|记录|连接|线程|实例|工作区|会话|摘要|置顶|长期)|`,
  String.raw`住在|定居|搬(?:去|到)|迁(?:往|到)|所在地|老家在|生活在)`,
].join(''), 'iu')
const EN_UNAMBIGUOUS_LOCATION_RE = /(?:\b(?:live|lives|living|reside|resides)\s+(?:in|at)\b|\bmy\s+(?:city|location|hometown)\s+is\b)/iu
const EN_AMBIGUOUS_LOCATION_RE = /\b(?:based|located|moved|relocated)\s+(?:in|to)\b/iu
const EN_PERSONAL_RESIDENCE_FRAMING_RE = /\b(?:i|i'm|i\s+am|user|my\s+(?:home|family|city|office|hometown))\b/iu
const EN_WE_RESIDENCE_FRAMING_RE = /\b(?:we|we're|we\s+are)\b/iu
const RECOGNIZED_GEO_PLACE_RE = new RegExp([
  String.raw`\b(?:beijing|shanghai|shenzhen|guangzhou|hangzhou|chengdu|wuhan|nanjing|xian|suzhou|chongqing|tianjin|`,
  String.raw`tokyo|osaka|kyoto|singapore|london|paris|berlin|amsterdam|dublin|zurich|`,
  String.raw`new\s+york|san\s+francisco|seattle|los\s+angeles|boston|chicago|austin|denver|`,
  String.raw`toronto|vancouver|sydney|melbourne|hong\s*kong|taipei|seoul|`,
  String.raw`china|japan|uk|usa|canada|australia|germany|france|europe|california|texas)\b`,
].join(''), 'iu')

const ZH_EXPLICIT_RESIDENCE_LOCATION_RE = new RegExp([
  String.raw`(?:(?:我|用户|本人|全家|目前|现在|长期|平时|一直)住在|`,
  String.raw`(?:^|[，,。；;！!？?\s])住在|居住在?|定居|老家在|生活在)`,
].join(''), 'iu')
const EN_EXPLICIT_PERSONAL_RESIDENCE_RE = new RegExp([
  String.raw`(?:\b(?:i(?:'m|\s+am)?|user|we(?:'re|\s+are)?)\s+`,
  String.raw`(?:currently\s+|now\s+|permanently\s+)?(?:live|lives|living|reside|resides|residing)\s+(?:in|at)\b|`,
  String.raw`\bmy\s+(?:city|location|hometown|residence)\s+is\b)`,
].join(''), 'iu')

function isGeographicLocationFact(positiveNorm: string): boolean {
  if (ZH_EXPLICIT_RESIDENCE_LOCATION_RE.test(positiveNorm) || EN_EXPLICIT_PERSONAL_RESIDENCE_RE.test(positiveNorm)) {
    return true
  }
  if (NON_GEO_LOCATION_CONTEXT_RE.test(positiveNorm)) return false
  if (ZH_RESIDENCE_LOCATION_RE.test(positiveNorm) || EN_UNAMBIGUOUS_LOCATION_RE.test(positiveNorm)) {
    return true
  }
  if (!EN_AMBIGUOUS_LOCATION_RE.test(positiveNorm)) return false
  if (RECOGNIZED_GEO_PLACE_RE.test(positiveNorm)) return true
  if (EN_PERSONAL_RESIDENCE_FRAMING_RE.test(positiveNorm)) return true
  return EN_WE_RESIDENCE_FRAMING_RE.test(positiveNorm) && /\b(?:home|family|city|office|hometown|apartment|house)\b/iu.test(positiveNorm)
}
const BILINGUAL_JS_RUNTIME_RE = new RegExp([
  String.raw`(?<![a-z0-9_-])(node(?:\.js)?|bun|deno)(?![a-z0-9_-])\s*(?:运行时|runtime|环境|version|版本|\d+\.\d+|\d+\s*(?:运行时|runtime))|`,
  String.raw`(?:运行时|runtime)\s*(?:是|为|用|改为|改用|切换(?:到|为)|is|uses?|switched\s+to)\s*(?:node(?:\.js)?|bun|deno)(?![a-z0-9_-])`,
].join(''), 'iu')

function normalizeRuntimeLang(raw: string): string {
  if (raw.startsWith('node')) return 'node'
  if (raw === 'jdk') return 'java'
  if (raw === 'golang') return 'go'
  return raw
}

/**
 * 0-Token 确定性工程互斥槽位键抽取（严格限定项目域，按子服务/前后端分层/运行时语言细分槽位，
 * 杜绝跨服务端口、前后端框架、多语言版本或学习笔记之间静默误覆盖）。
 * @param text - 记忆正文。
 * @param domain - 可选领域标签（`daily` / `study` 直接跳过）。
 * @param kind - 可选记忆种类（错题/避坑/纠偏等非选型类型直接跳过）。
 * @returns 规范互斥槽位键，不匹配选型声明时返回 `undefined`。
 */
export function extractDeterministicSlotKey(text: string, domain?: string, kind?: string): string | undefined {
  if (domain === 'daily' || domain === 'study') return undefined
  if (kind === 'mistake' || kind === 'weak_concept' || kind === 'reference' || kind === 'pitfall' || kind === 'feedback') return undefined
  const norm = text.normalize('NFKC').toLowerCase()
  if (domain === undefined && (isStudyMemoryText(text) || /\b(?:http|https|ssh|ftp|smtp|dns)\b.*(?:端口|port)/iu.test(norm))) {
    return undefined
  }
  // 排障/踩坑/报错文本无条件不抢占正面选型互斥槽位，即使句中夹带“从 X 迁移到 Y”。
  if (SLOT_TROUBLESHOOTING_RE.test(norm)) return undefined
  // 分句级剥离所有否定禁令子句，确保“不要再用 npm / 项目改用原生 SQL，不要再用 drizzle”绝不抢占正面选型槽位。
  const positiveNorm = stripNegatedSlotClauses(norm)
  if (positiveNorm.length === 0) return undefined
  if (EN_PKG_MANAGER_RE.test(positiveNorm) && !(EXPLICIT_RUNTIME_NOUN_RE.test(positiveNorm) && !EXPLICIT_PKG_NOUN_RE.test(positiveNorm))) {
    return 'project:pkg-manager'
  }
  const portRe = new RegExp([
    String.raw`(?:端口|port)\s*(?:(?:统一|默认|固定){0,2}`,
    String.raw`(?:是|为|用|改成|改为|监听|固定|运行在)|[:=])?\s*\d{2,5}`,
    String.raw`|(?:127\.0\.0\.1|localhost):\d{2,5}`,
  ].join(''), 'iu')
  const portMatch = portRe.exec(positiveNorm)
  if (portMatch !== null) {
    // 优先根据紧邻端口声明前的上下文识别所属服务，避免“Vite 前端连接后端 API 端口 8080”误归前端。
    const portContext = positiveNorm.slice(Math.max(0, portMatch.index - 24), portMatch.index + portMatch[0].length + 12)
    if (/(?:postgres(?:ql)?|\bpg\b|mysql|mariadb|mongodb|数据库)/iu.test(portContext)) return 'project:port:database'
    if (/(?:redis|memcached|缓存)/iu.test(portContext)) return 'project:port:redis'
    if (/(?:后端|backend|\bapi\b|gateway|网关|服务端(?!口))/iu.test(portContext)) return 'project:port:backend'
    if (/(?:前端|frontend|web\s*端|client|vite|next\.?js|nuxt|dev\s*server|预览)/iu.test(portContext)) return 'project:port:frontend'
    if (/(?:postgres(?:ql)?|\bpg\b|mysql|mariadb|mongodb|数据库)/iu.test(positiveNorm)) return 'project:port:database'
    if (/(?:redis|memcached|缓存)/iu.test(positiveNorm)) return 'project:port:redis'
    if (/(?:前端|frontend|web\s*端|client|vite|next\.?js|nuxt|dev\s*server|预览)/iu.test(positiveNorm)) return 'project:port:frontend'
    if (/(?:后端|backend|\bapi\b|server|gateway|网关|服务端(?!口))/iu.test(positiveNorm)) return 'project:port:backend'
    if (/(?:默认(?:开发|服务)?端口|项目(?:默认)?端口|开发服务端口|本地开发端口)/iu.test(positiveNorm)) return 'project:port:default'
    return undefined
  }
  const buildToolRe = new RegExp([
    String.raw`(?:构建工具|打包工具|bundler|`,
    String.raw`改用\s*(?:vite|webpack|tsdown|esbuild|turbopack|rspack|rollup)(?![a-z0-9_-])|`,
    String.raw`用\s*(?:vite|webpack|tsdown|esbuild|turbopack|rspack|rollup)(?![a-z0-9_-])\s*(?:构建|打包))`,
  ].join(''), 'iu')
  if (buildToolRe.test(positiveNorm)) {
    return 'project:build-tool'
  }
  if (EN_DATABASE_RE.test(positiveNorm)) {
    return 'project:database'
  }
  const ormRe = new RegExp([
    String.raw`(?:\borm\b\s*(?:框架|选型|统一用|使用|采用|改用|改为|固定用|是|为)|`,
    String.raw`(?:使用|采用|改用|迁移到)\s*(?:drizzle|prisma|typeorm|sequelize|sqlalchemy|mybatis)(?![a-z0-9_-]))`,
  ].join(''), 'iu')
  if (ormRe.test(positiveNorm)) {
    return 'project:orm'
  }
  const frontendRe = new RegExp([
    String.raw`(?:前端框架|(?:使用|采用|改用|迁移到|固定用)\s*(?:next\.?js|nuxt|remix|sveltekit|astro)(?![a-z0-9_-])|`,
    String.raw`从\s*(?:react|vue|angular|next\.?js|nuxt)(?![a-z0-9_-])\s*(?:换到|迁移到|改为|改用))`,
  ].join(''), 'iu')
  if (frontendRe.test(positiveNorm)) {
    return 'project:framework:frontend'
  }
  const backendRe = new RegExp([
    String.raw`(?:后端框架|服务框架|web\s*框架|`,
    String.raw`(?:使用|采用|改用|迁移到|固定用)\s*(?:express|fastify|hono|nestjs|koa|spring\s*boot|fastapi|flask|django|gin)(?![a-z0-9_-])|`,
    String.raw`从\s*(?:express|fastify|koa|flask|django|gin)(?![a-z0-9_-])\s*(?:换到|迁移到|改为|改用))`,
  ].join(''), 'iu')
  if (backendRe.test(positiveNorm)) {
    return 'project:framework:backend'
  }
  if (/(?:e2e\s*(?:测试)?框架|端到端测试|(?:使用|采用|改用)\s*(?:playwright|cypress)(?![a-z0-9_-]))/iu.test(positiveNorm)) {
    return 'project:test-runner:e2e'
  }
  if (/(?:测试框架|单测(?:框架|用|改用|统一用)|(?:使用|采用|改用)\s*(?:vitest|jest|pytest|junit)(?![a-z0-9_-]))/iu.test(positiveNorm)) {
    return 'project:test-runner:unit'
  }
  if (/(?:(?:认证|鉴权)(?:方案|方式|统一用|使用|采用|改用|改为)|auth(?:entication)?\s*(?:uses?|switched|migrated))/iu.test(positiveNorm)) {
    return 'project:auth-impl'
  }
  if (domain === 'project') {
    // 严格要求左右连字符隔离与显式版本信号，避免“ts-node 10.9 / vite-node 2.0 / cluster node 1 / go 2 steps”误撞。
    const rtRe = new RegExp([
      String.raw`(?<![a-z0-9_-])(node(?:\.js)?|python|java|jdk|golang|go|rust|bun|deno)(?![a-z0-9_-])`,
      String.raw`(?:\s*(?:版本|version)\s*(?:>=?|==|v)?\d+(?:\.\d+)?|\s*(?:>=?|==|v)\d+(?:\.\d+)?`,
      String.raw`|\s+\d+\.\d+|\s+\d+\s*(?:版本|运行时|环境|runtime))`,
    ].join(''), 'iu')
    const rtMatch = rtRe.exec(positiveNorm)
    if (rtMatch?.[1] !== undefined) {
      return `project:runtime:${normalizeRuntimeLang(rtMatch[1])}`
    }
  }
  return undefined
}

const SLOT_KEY_ALIAS_MAP: Readonly<Record<string, string>> = {
  'project:pkg-manager': 'project::package_manager',
  'project:database': 'project::database',
  'project:runtime:node': 'project::runtime:js',
  'project:runtime:bun': 'project::runtime:js',
  'project:runtime:deno': 'project::runtime:js',
  'project:runtime:python': 'project::runtime:python',
  'project:runtime:java': 'project::runtime:java',
  'project:runtime:go': 'project::runtime:go',
  'project:runtime:rust': 'project::runtime:rust',
}

/**
 * 将既有工程槽位键（如 `project:pkg-manager`）规范化为统一的 `subject::attribute` 形式，供双语冲突检测与 OCC 比对。
 * @param slotKey - 原始槽位键字符串。
 * @returns 规范化后的 `subject::attribute` 槽位键。
 */
export function normalizeSlotKeyAlias(slotKey: string): string {
  const clean = slotKey.normalize('NFKC').trim().toLowerCase()
  return SLOT_KEY_ALIAS_MAP[clean] ?? clean
}

/**
 * 0-Token 中英双语 `subject::attribute` 事实槽位归一化器：
 * 覆盖常见双语主体-属性矛盾槽位（`editor`、`package_manager`、`language`、`database`、`runtime`、`allergy`、`timezone`、`location`），
 * 确保英文与中文无显式 `slotKey` 的同槽矛盾在写门控 OCC 与冲突仲裁中稳定命中同一槽位键。
 * @param text - 记忆或候选事实正文。
 * @param options - 可选业务域、种类与已标注 `slotKey`。
 * @returns 规范 `subject::attribute` 槽位键；无确定性主体-属性槽位时返回 `undefined`。
 */
export function normalizeFactSlotKey(
  text: string,
  options: { readonly domain?: string; readonly kind?: string; readonly slotKey?: string } = {},
): string | undefined {
  if (options.slotKey !== undefined && options.slotKey.trim().length > 0) {
    const aliased = normalizeSlotKeyAlias(options.slotKey)
    if (aliased !== 'user::allergy') return aliased
  }
  if (options.domain === 'study') return undefined
  if (options.kind === 'mistake' || options.kind === 'weak_concept' || options.kind === 'reference' || options.kind === 'pitfall') {
    return undefined
  }
  const norm = text.normalize('NFKC').toLowerCase()
  if (SLOT_TROUBLESHOOTING_RE.test(norm)) return undefined
  // 过敏属于可叠加生命安全事实，仅按单一规范过敏原分槽（多过敏原或未识别过敏原返回 undefined，严禁互相覆盖）。
  if (BILINGUAL_ALLERGY_RE.test(norm)) return extractCanonicalAllergySlot(norm)

  const positiveNorm = stripNegatedSlotClauses(norm)
  if (positiveNorm.length === 0) return undefined

  if (BILINGUAL_JS_RUNTIME_RE.test(positiveNorm)) return 'project::runtime:js'
  const existingProjectSlot = extractDeterministicSlotKey(text, options.domain, options.kind)
  if (existingProjectSlot !== undefined) return normalizeSlotKeyAlias(existingProjectSlot)

  if (BILINGUAL_EDITOR_RE.test(positiveNorm)) return 'user::editor'
  if (EN_PKG_MANAGER_RE.test(positiveNorm) && !(EXPLICIT_RUNTIME_NOUN_RE.test(positiveNorm) && !EXPLICIT_PKG_NOUN_RE.test(positiveNorm))) {
    return 'project::package_manager'
  }
  if (/(?:运行时|runtime)\s*(?:是|为|用|改为|改用|切换(?:到|为)|is|uses?|switched\s+to)/iu.test(positiveNorm)) {
    return 'project::runtime'
  }
  if (EN_DATABASE_RE.test(positiveNorm)) return 'project::database'
  if (BILINGUAL_SPOKEN_LANG_RE.test(positiveNorm)) return 'user::language'
  if (BILINGUAL_PROG_LANG_RE.test(positiveNorm)) return 'project::language'
  if (BILINGUAL_TIMEZONE_RE.test(positiveNorm)) return 'user::timezone'
  if (isGeographicLocationFact(positiveNorm)) return 'user::location'
  return undefined
}

const PUBLIC_TECH_ENTITIES_PATTERN = String.raw`\b(?:sqlite|wal|fts5|postgres(?:ql)?|mysql|redis|pnpm|npm|yarn|bun|vite|webpack|tsdown|esbuild|next\.?js|react|vue|svelte|typescript|javascript|node(?:\.js)?|electron|rust|cargo|usize|python|pytest|fastapi|java|spring|mybatis|docker|kubernetes|git|worktree|powershell|bash|cors|oauth|jwt|tls|ssl|http|tcp|udp|vitest|jest|playwright|drizzle|prisma|hono|fastify|express|latex|fsrs)\b`
const PUBLIC_TECH_ENTITIES_RE = new RegExp(PUBLIC_TECH_ENTITIES_PATTERN, 'giu')
const PUBLIC_TECH_ENTITY_TEST_RE = new RegExp(PUBLIC_TECH_ENTITIES_PATTERN, 'iu')
const ZH_QUOTED_ENTITY_RE = /(?:《([^》\n]{2,24})》|「([^」\n]{2,24})」|『([^』\n]{2,24})』|【([^】\n]{2,24})】|“([^”\n]{2,24})”)/gu
const CLAUSE_REF_RE = /(?:第[一二三四五六七八九十百千万\d]+[章节条款项](?:\s*第[一二三四五六七八九十百千万\d]+[条款项])?|\b(?:section|article)\s+\d+(?:\.\d+)*\b)/giu
const CODE_IDENT_ENTITY_RE = new RegExp([
  String.raw`(?:\b[A-Z]{2,}[_-][A-Z0-9_-]{1,24}\b`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|\b[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)\b)`,
].join(''), 'gu')
const ZH_TECH_COMPOUND_RE = new RegExp([
  '(?:熔断器|限流器|令牌桶|漏桶|布隆过滤器|滑动窗口|指数退避|一致性哈希|分布式锁|网关鉴权',
  '|审计日志|审计总线|降级开关|合规手册|事务超时|内存泄漏|死锁排查|缓存穿透|缓存击穿',
  '|负载均衡|反向代理|消息队列|主从同步|读写分离|慢查询|微服务|链路追踪|灰度发布',
  '|容器编排|幂等性|索引重建|冷启动)',
].join(''), 'gu')

/**
 * 0-Token 确定性提取卡片关联的规范实体键（供 HippoRAG 2 无损二分图 2-hop PPR 与 `card_entity_refs` 失效反链扫描）。
 * @param input - 待抽取实体的正文与可选元数据。
 * @returns 去重且至多 24 个规范实体键数组。
 */
export function extractEntityKeys(input: {
  readonly text: string
  readonly topic?: string
  readonly globs?: readonly string[]
  readonly tags?: readonly string[]
  readonly slotKey?: string
}): string[] {
  const keys = new Set<string>()
  const norm = input.text.normalize('NFKC')
  if (input.slotKey) keys.add(`slot:${input.slotKey}`)
  if (input.topic?.trim()) keys.add(`topic:${input.topic.trim().toLowerCase()}`)
  for (const tag of input.tags ?? []) {
    const clean = tag.trim().toLowerCase()
    if (clean.length >= 2) keys.add(`tag:${clean}`)
  }
  for (const glob of input.globs ?? []) {
    const clean = glob.trim().replaceAll('\\', '/').toLowerCase()
    if (clean.length >= 2) keys.add(`glob:${clean}`)
  }
  for (const m of norm.match(PUBLIC_TECH_ENTITIES_RE) ?? []) {
    keys.add(`tech:${m.toLowerCase()}`)
  }
  for (const portMatch of norm.matchAll(/(?:端口|port|:)\s*(\d{3,5})\b/giu)) {
    const port = portMatch[1]
    if (port !== undefined) keys.add(`port:${port}`)
  }
  for (const pathMatch of norm.matchAll(/\b(?:packages|src|apps)\/[a-z0-9_./-]{2,60}/giu)) {
    const p = pathMatch[0].toLowerCase()
    if (p) keys.add(`path:${p}`)
  }
  for (const quotedMatch of norm.matchAll(ZH_QUOTED_ENTITY_RE)) {
    const raw = quotedMatch[1] ?? quotedMatch[2] ?? quotedMatch[3] ?? quotedMatch[4] ?? quotedMatch[5]
    const clean = raw?.trim().toLowerCase()
    if (clean !== undefined && clean.length >= 2) {
      keys.add(`ent:${clean}`)
    }
  }
  for (const clauseMatch of norm.match(CLAUSE_REF_RE) ?? []) {
    const clean = clauseMatch.replace(/\s+/gu, '').toLowerCase()
    if (clean.length >= 3) keys.add(`clause:${clean}`)
  }
  for (const identMatch of norm.match(CODE_IDENT_ENTITY_RE) ?? []) {
    keys.add(`ident:${identMatch.toLowerCase()}`)
  }
  for (const zhCompound of norm.match(ZH_TECH_COMPOUND_RE) ?? []) {
    if (!keys.has(`ent:${zhCompound}`)) {
      keys.add(`zh_tech:${zhCompound}`)
    }
  }
  return [...keys].slice(0, 24)
}

/**
 * 判定工作区记忆是否属于安全可跨项目迁移的通用技术经验（白名单公共技术词 + 工作区私有标识拒绝表）。
 * @param input - 记忆正文、种类与当前工作区保密/标签上下文。
 * @returns `'portable'` 或 `'workspace_bound'`。
 */
export function classifyTransferability(input: {
  readonly text: string
  readonly kind?: MemoryKind
  readonly workspaceLabel?: string
  readonly confidentialWorkspace?: boolean
}): 'portable' | 'workspace_bound' {
  if (input.confidentialWorkspace) return 'workspace_bound'
  if (input.kind !== 'pitfall' && input.kind !== 'template') return 'workspace_bound'
  const norm = input.text.normalize('NFKC')
  if (!PUBLIC_TECH_ENTITY_TEST_RE.test(norm)) return 'workspace_bound'
  // 含具体本地端口、盘符路径、仓库内路径或专有内部域名一律绑定当前工作区，防 NDA 静默外泄。
  if (/(?:[a-z]:\\|\/Users\/|\/home\/|127\.0\.0\.1:\d+|localhost:\d+|\bpackages\/|\bapps\/|\.internal\b|\.corp\b|\.local\b)/iu.test(norm)) {
    return 'workspace_bound'
  }
  if (input.workspaceLabel !== undefined) {
    const cleanWs = input.workspaceLabel.trim().toLowerCase()
    if (cleanWs.length >= 3 && norm.toLowerCase().includes(cleanWs)) {
      return 'workspace_bound'
    }
  }
  return 'portable'
}

/**
 * 判断一条记录是否属于学习域需 FSRS-6 复习追踪的薄弱/错题条目。
 * @param record - 待判定的记忆记录字段切片。
 * @returns 属于尚未掌握的学习域错题/薄弱点时返回 `true`。
 */
export function isFsrsTrackedStudyRecord(record: Pick<MemoryRecord, 'domain' | 'kind' | 'mastery'>): boolean {
  return record.domain === 'study'
    && (record.kind === 'mistake' || record.kind === 'weak_concept')
    && record.mastery !== 'mastered'
    && record.mastery !== 'resolved'
}
