/** Pure scope, domain, and confirmation rules shared by the Host and its owner UI. */
import type {
  MemoryCategory, MemoryContextCondition, MemoryDomain, MemoryKind, MemoryMastery, MemoryRecord, MemoryScope,
} from './types.ts'

/** 跨会话明确约定的默认 14 天到期时长（毫秒）。 */
export const PROMISE_DEFAULT_TTL_MS = 14 * 24 * 60 * 60_000

const WS_RUN_RE = /\s+/gu
const CODE_FENCE_RE = /```[\s\S]*?```/gu
const INLINE_CODE_RE = /`[^`\n]*`/gu

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95
}

function isTechIdentCode(code: number): boolean {
  return isAsciiWordCode(code) || code === 45
}

function hasBoundedAsciiTerm(
  lowerText: string,
  term: string,
  options?: { readonly forbidLeadingDot?: boolean; readonly mode?: 'word' | 'tech' | 'right-word' },
): boolean {
  const mode = options?.mode ?? 'word'
  const isBoundary = mode === 'tech' ? isTechIdentCode : isAsciiWordCode
  const checkLeft = mode !== 'right-word'
  const forbidDot = options?.forbidLeadingDot === true
  let pos = 0
  while (pos <= lowerText.length - term.length) {
    const idx = lowerText.indexOf(term, pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + term.length
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    const leftOk = !checkLeft || before === -1 || (!isBoundary(before) && (!forbidDot || before !== 46))
    const rightOk = after === -1 || !isBoundary(after)
    if (leftOk && rightOk) return true
    pos = idx + 1
  }
  return false
}

function includesAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some(phrase => text.includes(phrase))
}

function hasAnyBoundedWord(collapsedLower: string, words: readonly string[]): boolean {
  return words.some(word => hasBoundedAsciiTerm(collapsedLower, word))
}

function hasOrderedPair(text: string, first: string, second: string): boolean {
  const idx = text.indexOf(first)
  return idx >= 0 && text.indexOf(second, idx + first.length) >= 0
}

function hasPrefixThenAny(
  text: string,
  starts: readonly string[],
  mids: readonly string[],
  ends: readonly string[],
): boolean {
  for (const start of starts) {
    let pos = 0
    while (pos <= text.length - start.length) {
      const idx = text.indexOf(start, pos)
      if (idx < 0) break
      let rest = text.slice(idx + start.length)
      for (const mid of mids) {
        if (rest.startsWith(mid)) {
          rest = rest.slice(mid.length)
          break
        }
      }
      if (ends.some(end => rest.startsWith(end))) return true
      pos = idx + 1
    }
  }
  return false
}

const EXPLICIT_PROMISE_ZH = [
  '约定', '答应', '下次一起', '明天继续', '周末一起', '回头我们', '下次接着', '待续', '明天再聊', '下次再看', '约好了', '说好了',
] as const
const EXPLICIT_PROMISE_EN = [
  'promise', "let's continue", 'continue tomorrow', 'next time together', 'talk tomorrow', 'to be continued',
] as const

const FEEDBACK_ZH_PHRASES = [
  '别直接给完整答案', '别直接给答案', '不要直接给完整答案', '不要直接给答案', '先给一步提示', '先给提示',
  '不要擅自重构', '不要擅自改动', '不要擅自修改',
  '先看代码再看公式', '先看例子再看公式', '先讲原理再看代码',
  '别讲太抽象', '别写太抽象', '用类比讲', '用类比解释',
  '回复别带颜文字', '回复别带舞台动作', '回复别带括号动作', '回复别用颜文字', '回复别用舞台动作', '回复别用括号动作',
  '回复不要带颜文字', '回复不要带舞台动作', '回复不要带括号动作', '回复不要用颜文字', '回复不要用舞台动作', '回复不要用括号动作',
  '务必遵循', '切忌', '太啰嗦', '废话太多', '直接给结论', '别这么写', '不要这么写', '不要这样写',
  '没抓住重点', '答非所问', '下次别这样', '别总是', '别老是', '记住这个教训',
] as const
const FEEDBACK_EN_PHRASES = [
  "don't give the full answer", "don't give full answer", "don't give the answer", "don't give answer",
  'step-by-step hint', 'step-by-step hints', 'always explain simply', 'never refactor unrelated',
  'too verbose', 'missed the point', 'stop doing that',
] as const

function hasStructuredFeedbackRule(text: string): boolean {
  const compact = text.replace(WS_RUN_RE, '').toLowerCase()
  if (compact.includes('太ai了') || compact.includes('去ai味')) return true
  if (hasPrefixThenAny(text, ['讲得', '讲'], ['再'], ['通俗一点', '通俗点', '通俗些'])) return true
  if (hasPrefixThenAny(text, ['少贴', '少写', '少讲', '少放'], ['一些', '点'], ['公式'])) return true
  if (hasPrefixThenAny(text, ['多举', '多给', '多讲', '多看'], ['几个', '点', '些'], ['例子'])) return true
  return hasPrefixThenAny(
    text,
    ['以后回答', '以后讲题', '以后回复', '以后写代码', '以后解释'],
    ['时都', '时', '都'],
    ['不要', '尽量', '要', '先', '别'],
  )
}

const USER_CORRECTION_ZH_PHRASES = [
  '太啰嗦', '废话太多', '别这么写', '不要这么写', '不要这样写',
  '没抓住重点', '答非所问', '下次别这样', '记住这个教训',
  '别直接给完整答案', '别直接给答案', '不要直接给完整答案', '不要直接给答案',
  '早就不是', '其实我不', '不是这样的', '你搞错了', '搞错了', '别总是', '别老是',
] as const
const USER_CORRECTION_EN_PHRASES = [
  'stop doing that', 'too verbose', 'missed the point',
  'not what i asked', 'not what i meant', "don't do that again",
] as const
const CORRECTION_LEAD_BOUNDARY = new Set(['，', ',', '。', '；', ';', '！', '!', ' ', '\t', '\r', '\n'])
const CORRECTION_AFTER_BOUNDARY = new Set(['，', ',', '、', '；', ';', '：', ':', ' ', '\t', '\r', '\n'])

function hasUserCorrectionBoundaryPhrase(text: string): boolean {
  for (const word of ['不是', '不对', '错了'] as const) {
    let pos = 0
    while (pos <= text.length - word.length) {
      const idx = text.indexOf(word, pos)
      if (idx < 0) break
      const prevOk = idx === 0 || CORRECTION_LEAD_BOUNDARY.has(text[idx - 1] ?? '')
      const afterChar = text[idx + word.length]
      if (prevOk && afterChar !== undefined && CORRECTION_AFTER_BOUNDARY.has(afterChar)) return true
      pos = idx + 1
    }
  }
  let pos = 0
  while (pos <= text.length - 2) {
    const idx = text.indexOf('不对', pos)
    if (idx < 0) break
    let end = idx + 2
    while (end < text.length && CORRECTION_AFTER_BOUNDARY.has(text[end] ?? '')) end += 1
    const rest = text.slice(end)
    if (['应该', '不是', '要', '得'].some(target => rest.startsWith(target))) return true
    pos = idx + 1
  }
  for (const prefix of ['我现在不', '我已经不', '我不'] as const) {
    let idx = text.indexOf(prefix)
    while (idx >= 0) {
      const next = text[idx + prefix.length]
      if (next === '喝' || next === '吃' || next === '用' || next === '住') return true
      idx = text.indexOf(prefix, idx + 1)
    }
  }
  return false
}

const PROJECT_ZH_PHRASES = [
  '项目', '工作区', '仓库', '工程', '代码库',
  '架构决策', '架构设计', '架构约束', '接口规范', '代码规范', '目录规范',
  '构建命令', '测试命令', '迁移脚本', '踩坑', '排障经验',
] as const
const PROJECT_EN_WORDS = [
  'workspace', 'repository', 'monorepo', 'codebase', 'project', 'architecture', 'convention', 'adr', 'migration',
] as const

const STUDY_ZH_PHRASES = [
  '错题', '错因', '易错点', '薄弱点', '薄弱知识', '刷题', '习题',
  '解题模板', '解题思路', '解题方法', '解题套路', '题型', '考点', '考试', '考研', '期末', '复习计划',
  '高数', '微积分', '导数', '积分', '极限', '级数', '微分方程', '线代', '线性代数', '矩阵', '特征值', '向量空间',
  '概率论', '数理统计', '离散数学', '动态规划', '算法题', '数据结构', '操作系统', '计网', '计算机网络',
  '组成原理', '编译原理', '数据库原理', '物理', '化学', '英语', '雅思', '托福', '四级', '六级',
  '没学过', '没接触过', '零基础', '初学', '刚入门', '已掌握', '彻底懂了', '豁然开朗',
] as const
const STUDY_EN_WORDS = [
  'leetcode', 'exercise', 'mistake', 'exam', 'quiz', 'homework', 'calculus', 'matrix', 'eigenvalue', 'algorithm', 'mastered',
] as const
const STUDY_EN_PHRASES = ['weak concept', 'dynamic programming'] as const

const DURABLE_TAKEAWAY_ZH_PHRASES = [
  '错题', '错因', '易错点', '薄弱点', '薄弱知识',
  '解题模板', '解题思路', '解题方法', '解题套路',
  '踩坑', '排障经验', '报错', '死锁', '线上故障', '线上事故', '架构', '规范', '决策', '决定', '选型', '改用', '换用', '约定', '模板',
  '别直接给答案', '不要直接给答案',
] as const
const DURABLE_TAKEAWAY_EN_WORDS = ['mistake', 'pitfall', 'convention', 'decision', 'architecture', 'template', 'deadlock', 'oom'] as const
const STRONG_TRANSIENT_DURABLE_ZH = [
  '错题', '错因', '易错点', '踩坑', '排障经验', '报错', '死锁', '线上故障', '线上事故',
  '解题模板', '解题套路', '项目决定', '技术选型', '架构决策', '代码规范', '接口规范', '改用', '换用',
] as const
const STRONG_TRANSIENT_PHRASES = ['今晚', '今天', '明天', '这周', '本周', '这两天', '这几天', '暂时', '本次', '这次', '下次', '待会', '等会', '稍后', '仅本会话'] as const
const SOFT_TEMPORAL_PHRASES = ['目前', '当前', '最近'] as const
const WORKSPACE_SCOPE_ZH_PHRASES = ['项目', '工作区', '仓库', '工程'] as const
const WORKSPACE_SCOPE_EN_SUBSTRINGS = ['workspace', 'repository'] as const

/** 判定正文是否属于“用户对 AI 的行为纠偏 / 协作准则”（Claude Code `feedback` 一等类型）。
 * @param text - 待判定的正文文本。
 * @returns 命中行为纠偏或协作准则表述时返回 `true`。
 */
export function isFeedbackMemoryText(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, FEEDBACK_ZH_PHRASES) || hasStructuredFeedbackRule(lower)) return true
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  return hasAnyBoundedWord(collapsed, FEEDBACK_EN_PHRASES)
}

/** 判定用户输入是否表达了对本轮回复/行为的明确不满或纠偏（剔除代码块以避免技术报错正文误判）。
 * @param text - 待检测的用户输入文本。
 * @returns 剔除代码块后仍含明确不满或纠偏表达时返回 `true`。
 */
export function isUserCorrectionOrDissatisfaction(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  const prose = trimmed
    .replace(CODE_FENCE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ')
    .trim()
  if (prose.length === 0) return false
  const lower = prose.toLowerCase()
  const compact = lower.replace(WS_RUN_RE, '')
  if (compact.includes('太ai了') || compact.includes('去ai味')) return true
  if (includesAny(lower, USER_CORRECTION_ZH_PHRASES) || hasUserCorrectionBoundaryPhrase(lower)) return true
  return hasAnyBoundedWord(lower.replace(WS_RUN_RE, ' '), USER_CORRECTION_EN_PHRASES)
}

/** 判定正文是否属于项目开发/代码库上下文。
 * @param text - 待判定的正文文本。
 * @returns 命中工程或代码库上下文词时返回 `true`。
 */
export function isProjectMemoryText(text: string): boolean {
  const lower = text.toLowerCase()
  return includesAny(lower, PROJECT_ZH_PHRASES) || hasAnyBoundedWord(lower, PROJECT_EN_WORDS)
}

/** 判定正文是否属于做题/学科/考试/学习上下文。
 * @param text - 待判定的正文文本。
 * @returns 命中学科或做题复习上下文词时返回 `true`。
 */
export function isStudyMemoryText(text: string): boolean {
  const lower = text.toLowerCase()
  if (includesAny(lower, STUDY_ZH_PHRASES)) return true
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  return hasAnyBoundedWord(collapsed, STUDY_EN_WORDS) || hasAnyBoundedWord(collapsed, STUDY_EN_PHRASES)
}

/** 判定正文是否包含明确跨会话未来延续约定（如“约定/答应/下次一起/明天继续”等）。
 * @param text - 待校验的完整原话或正文。
 * @returns 包含明确跨会话延续约定时返回 `true`。
 */
export function isExplicitPromiseText(text: string): boolean {
  if (text.includes('仅本会话')) return false
  const lower = text.toLowerCase()
  if (includesAny(lower, EXPLICIT_PROMISE_ZH)) return true
  return hasAnyBoundedWord(lower.replace(WS_RUN_RE, ' '), EXPLICIT_PROMISE_EN)
}

/** 临时状态的统一范围判定，作为默认推荐范围依据。
 * 区分纯一次性近况（如「今天把第3章讲完」「我下次带猫去洗澡」）与带时间副词的长期项目/学习知识（如「目前项目用 Next.js」「最近在刷动态规划」「今天做高数错题：漏了负号」）。
 * @param text - 经校验的原文或用户入口正文。
 * @param expiresAt - 非空到期时间表示临时保留。
 * @returns 是否默认推荐限于本会话。
 */
export function isTemporaryMemory(text: string, expiresAt?: string): boolean {
  if (isExplicitPromiseText(text)) return false
  if (expiresAt !== undefined) return true
  if (text.includes('仅本会话')) return true
  if (isFeedbackMemoryText(text)) return false
  const lower = text.toLowerCase()
  if (includesAny(lower, STRONG_TRANSIENT_PHRASES)) {
    // 明确属于可沉淀错题/踩坑/故障/规范/决策的总结，即使带有“今天/这次”引出也不应降成单会话瞬时近况。
    if (includesAny(lower, STRONG_TRANSIENT_DURABLE_ZH) || lower.includes('oom')) {
      return false
    }
    return true
  }
  if (includesAny(lower, SOFT_TEMPORAL_PHRASES)) {
    if (
      isProjectMemoryText(text)
      || isStudyMemoryText(text)
      || includesAny(lower, DURABLE_TAKEAWAY_ZH_PHRASES)
      || lower.includes('oom')
      || hasAnyBoundedWord(lower, DURABLE_TAKEAWAY_EN_WORDS)
    ) {
      return false
    }
    return true
  }
  return false
}

/** 只分类默认范围，不为尚未选中的workspace索取身份。
 * @param text - 完整原话或用户直接编辑的正文。
 * @param expiresAt - 非空到期时间表示临时保留。
 * @returns 默认范围种类；实际身份仍由Host解析并校验。
 */
export function defaultScopeKind(text: string, expiresAt?: string): MemoryScope['kind'] {
  if (expiresAt !== undefined && !isExplicitPromiseText(text)) return 'session'
  if (text.includes('仅本会话')) return 'session'
  // 行为纠偏与长期学习规则优先跨会话生效；项目/工作区长期事实优先归工作区，不被“目前/当前/最近”劫持。
  if (isFeedbackMemoryText(text)) return 'global'
  if (isProjectMemoryText(text) && !isTemporaryMemory(text, expiresAt)) return 'workspace'
  if (isTemporaryMemory(text, expiresAt)) return 'session'
  const lower = text.toLowerCase()
  if (
    includesAny(lower, WORKSPACE_SCOPE_ZH_PHRASES)
    || includesAny(lower, WORKSPACE_SCOPE_EN_SUBSTRINGS)
    || hasBoundedAsciiTerm(lower, 'project')
  ) return 'workspace'
  return 'global'
}

interface StudySubjectRule {
  readonly topic: string
  readonly keywords: readonly string[]
  readonly rightWordTerms?: readonly string[]
  readonly phrases?: readonly string[]
}

const KNOWN_STUDY_SUBJECTS: readonly StudySubjectRule[] = [
  { topic: '高数与微积分', keywords: ['高数', '高等数学', '微积分', '导数', '积分', '极限', '级数', '微分方程', 'calculus'] },
  { topic: '线性代数', keywords: ['线代', '线性代数', '矩阵', '特征值', '向量空间'], phrases: ['linear algebra'] },
  { topic: '概率统计', keywords: ['概率论', '数理统计', '期望', '方差', '贝叶斯', 'probability'] },
  { topic: '离散数学', keywords: ['离散数学', '图论', '群论', '数理逻辑'] },
  { topic: '算法与数据结构', keywords: ['动态规划', '背包', 'leetcode', '刷题', '算法', '二分', '红黑树', '二叉树', '图算法', '数据结构', 'algorithm'], rightWordTerms: ['dp'] },
  { topic: '操作系统', keywords: ['操作系统', '进程', '线程', '死锁', '虚拟内存', '页表'], phrases: ['operating system'] },
  { topic: '计算机网络', keywords: ['计网', '计算机网络', 'tcp', 'udp', 'http', 'dns', 'tls', 'ssl', 'network'] },
  { topic: '计算机组成', keywords: ['组成原理', '计组', '汇编', 'cpu', 'cache', '指令集'] },
  { topic: '数据库原理', keywords: ['数据库', 'sql', 'mysql', 'postgres', 'sqlite', '索引', '事务', 'mvcc', 'innodb'] },
  { topic: '编译原理', keywords: ['编译原理', '词法分析', '语法分析', '中间代码', 'compiler'] },
  { topic: '机器学习', keywords: ['机器学习', '深度学习', '神经网络', 'transformer', '反向传播', '梯度下降'], phrases: ['machine learning', 'deep learning'] },
  { topic: '分布式系统', keywords: ['分布式', 'raft', 'paxos', '共识算法', '一致性哈希'], phrases: ['distributed system'] },
  { topic: '物理', keywords: ['物理', '力学', '电磁学', '热力学', '量子力学', 'physics'] },
  { topic: '化学', keywords: ['化学', '有机化学', '无机化学', '物理化学', 'chemistry'] },
  { topic: '英语', keywords: ['英语', '雅思', '托福', '四级', '六级', '考研英语', 'english'] },
]

const SELF_CLAIMED_MASTERY_ZH = ['已掌握', '已经掌握', '彻底懂了', '彻底掌握', '不再出错'] as const
const WEAK_MASTERY_ZH = ['薄弱', '不太熟', '不熟悉', '没学过', '没接触过', '零基础', '总是错', '容易错', '老是错', '卡住', '卡壳', '混淆'] as const
const PROJECT_PITFALL_KEYWORDS = ['踩坑', '坑', '报错', '死锁', '失败', '排障', 'bug', 'oom', '兼容性', '不能用', '禁止使用'] as const
const PROJECT_CONVENTION_KEYWORDS = ['规范', '约定', '风格', '必须', '统一', '命名', '格式', 'lint', 'convention'] as const
const PROJECT_REFERENCE_KEYWORDS = ['参考', '文档', '链接', '路径', '位置', '详见', 'reference'] as const
const STUDY_MISTAKE_KEYWORDS = ['错题', '错因', '易错', '漏了', '选错', '写错', '算错', '总是错', '老是错', '坑', 'mistake'] as const
const STUDY_TEMPLATE_KEYWORDS = ['模板', '套路', '步骤', '通法', '公式', '解题思路', '解题方法', '技巧', 'template'] as const
const STUDY_GOAL_KEYWORDS = ['考研', '期末', '目标', '计划', '考前', '考试', '备考', '刷完', 'goal', 'exam'] as const
const PROJECT_SUB_PITFALL_KEYWORDS = ['踩坑', '坑', '报错', '死锁', 'oom', '溢出', 'bug'] as const
const FEEDBACK_STUDY_ONLY_CUES = ['讲题', '做题', '刷题', '习题', '错题', '动态规划', '微积分', '高数', '别直接给答案', '不要直接给答案'] as const
const FEEDBACK_CODING_ONLY_CUES = ['写代码', '编程', '改代码', '重构', '提交代码', '命令行', 'powershell', '终端'] as const

/**
 * 0-Token 确定性推断记忆的三域（daily/project/study）、子类型（kind）、多维切面（facets）、
 * 场景条件（contextCondition）、学科/主题（topic）与掌握态（mastery）。
 * 遵循 2025–2026 元认知校准实证：学习域口头自述“彻底懂了/已掌握”仅进入 `reviewing` 待延迟复测，
 * 绝不一步跳过复习直接标为 `mastered`；显式传入 `input.mastery` 时尊重外部已核验状态。
 * @param input - 待推断元数据的记忆正文、可选类别、范围及人工覆盖字段。
 * @returns 推断得到的三域、子类型、主题、掌握态、切面及场景生效条件。
 */
export function inferMemoryMetadata(input: {
  readonly text: string
  readonly category?: MemoryCategory
  readonly scopeKind?: MemoryScope['kind']
  readonly detail?: string
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly mastery?: MemoryMastery
}): {
  readonly domain: MemoryDomain
  readonly kind: MemoryKind
  readonly topic?: string
  readonly mastery: MemoryMastery
  readonly facets: readonly string[]
  readonly contextCondition?: MemoryContextCondition
} {
  const combined = `${input.text} ${input.detail ?? ''}`
  const textLower = input.text.toLowerCase()
  const combinedLower = combined.toLowerCase()
  const combinedCollapsed = combinedLower.replace(WS_RUN_RE, ' ')
  const isFeedback = input.kind === 'feedback' || isFeedbackMemoryText(input.text)
  const isStudy = input.domain === 'study' || isStudyMemoryText(combined)
  const isProject = input.domain === 'project' || input.scopeKind === 'workspace' || isProjectMemoryText(combined)

  // 仅学习域口头自述“已掌握”降为 `reviewing` 待延迟复测；非学习域（如排障/避坑“已解决/已修复”）保持 `active`，
  // 防止刚写入的宝贵排障结论因标为 `resolved` 而立刻在核心记忆、召回与目录中全链路隐身。
  const selfClaimedMastery = includesAny(textLower, SELF_CLAIMED_MASTERY_ZH) || hasBoundedAsciiTerm(textLower, 'mastered')
  const explicitMastery: MemoryMastery = input.mastery ?? (
    isStudy && selfClaimedMastery
      ? 'reviewing'
      : includesAny(input.text, WEAK_MASTERY_ZH)
        ? 'weak'
        : 'active'
  )

  let studyTopic: string | undefined
  for (const rule of KNOWN_STUDY_SUBJECTS) {
    const matched = includesAny(combinedLower, rule.keywords)
      || (rule.rightWordTerms?.some(term => hasBoundedAsciiTerm(combinedLower, term, { mode: 'right-word' })) === true)
      || (rule.phrases?.some(phrase => combinedCollapsed.includes(phrase)) === true)
    if (matched) {
      studyTopic = rule.topic
      break
    }
  }

  let domain: MemoryDomain
  if (input.domain !== undefined) {
    domain = input.domain
  } else if (isFeedback && !isStudy && !isProject) {
    domain = 'daily'
  } else if (input.scopeKind === 'workspace' || (isProject && !isStudy)) {
    domain = 'project'
  } else if (isStudy) {
    domain = 'study'
  } else {
    domain = 'daily'
  }

  let kind: MemoryKind
  if (input.kind !== undefined) {
    kind = input.kind
  } else if (isFeedback) {
    kind = 'feedback'
  } else if (domain === 'project') {
    if (includesAny(textLower, PROJECT_PITFALL_KEYWORDS)) kind = 'pitfall'
    else if (includesAny(textLower, PROJECT_CONVENTION_KEYWORDS)) kind = 'convention'
    else if (includesAny(textLower, PROJECT_REFERENCE_KEYWORDS)) kind = 'reference'
    else kind = 'decision'
  } else if (domain === 'study') {
    if (includesAny(textLower, STUDY_MISTAKE_KEYWORDS)) kind = 'mistake'
    else if (includesAny(textLower, STUDY_TEMPLATE_KEYWORDS)) kind = 'template'
    else if (includesAny(textLower, STUDY_GOAL_KEYWORDS)) kind = 'study_goal'
    else kind = 'weak_concept'
  } else {
    if (isExplicitPromiseText(input.text)) kind = 'promise'
    else if (input.category === 'shared_experience') kind = 'life'
    else kind = 'profile'
  }

  const topic = input.topic?.trim() || (isStudy ? studyTopic : undefined)
  const facetSet = new Set<string>()
  if (isFeedback) facetSet.add('feedback')
  if (isStudy) facetSet.add(studyTopic ? `study/${studyTopic}` : 'study')
  if (isProject) {
    const projectSub = includesAny(textLower, PROJECT_SUB_PITFALL_KEYWORDS) ? 'pitfall' : kind === 'feedback' ? 'convention' : kind
    facetSet.add(`project/${projectSub}`)
  }
  if (facetSet.size === 0) facetSet.add(`${domain}/${kind}`)

  let contextCondition: MemoryContextCondition | undefined
  if (isFeedback) {
    const studyOnlyCue = includesAny(input.text, FEEDBACK_STUDY_ONLY_CUES) || hasOrderedPair(input.text, '先提醒', '边界')
    const codingOnlyCue = includesAny(textLower, FEEDBACK_CODING_ONLY_CUES) || textLower.replace(WS_RUN_RE, '').includes('提pr')
    if (studyOnlyCue && !codingOnlyCue) contextCondition = 'study'
    else if (codingOnlyCue && !studyOnlyCue) contextCondition = 'coding'
    else contextCondition = 'always'
  }

  return {
    domain,
    kind,
    mastery: explicitMastery,
    facets: [...facetSet],
    ...(topic !== undefined && topic.length > 0 ? { topic } : {}),
    ...(contextCondition !== undefined ? { contextCondition } : {}),
  }
}

/** 只对与用户本人绑定的健康、财务或账户恢复陈述要求额外确认；普通正文出现单个主题词不弹卡。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @param detail - 实际拟保存的来源说明；不包含仅用于校验的未保存原话。
 * @returns 是否需要保留前的额外用户确认。
 */
export function needsSensitiveConfirmation(text: string, detail = ''): boolean {
  const bound = new RegExp(
    '(?:我|本人|用户)(?:的)\\s*(?:(?:已经|被|最近|昨天|今天|刚刚|曾经|目前|现在|每月|一直)\\s*){0,3}'
    + '(?:病史|病历|诊断|疾病|血压|血糖|确诊|患有|住院|生病|用药|药物|康复|医疗(?:信息|记录|资料|状况|费用|账单|保险)|收入|工资|薪资|存款|余额|资产|债务|负债|账号恢复|账户恢复|安全问题|恢复邮箱)'
    + '|(?:我|本人|用户)\\s*(?:(?:已经|被|最近|昨天|今天|刚刚|曾经|目前|现在|每月|一直)\\s*){0,3}(?:患有|得了|确诊了?|有)\\s*(?:糖尿病|高血压|疾病|抑郁症|焦虑症|癌症|哮喘|心脏病|肝炎|肾病)'
    + '|(?:我|本人|用户)\\s*(?:血压|血糖|心率|体温)\\s*(?=[\\d是为高低偏:：])'
    + '|(?:我|本人|用户)\\s*(?:住院|生病|在吃|服用|接受治疗)'
    + '|(?:我|本人|用户)\\s*(?:(?:每个月|每月|月|年)\\s*)?(?:收入|工资|薪资|存款|余额|资产|债务|负债)'
    + '|\\bmy\\s+(?:blood pressure|blood sugar|diagnosis|illness|medical|medication|therapy|recovery|income|savings|balance|assets|debt|salary|account recovery|security question|recovery email)\\b',
    'iu')
  return [text, detail].some(value => bound.test(value.normalize('NFKC')))
}

/** 认知隔间类型：工程技术域 / 做题学习域 / 日常陪伴与情感域。 */
export type TurnCompartment = 'technical' | 'study' | 'relational'

/** {@link evaluateCompartmentForPassiveRecall} 的输入参数。 */
export interface EvaluateCompartmentParams {
  /** 当前回合分类出的认知隔间。 */
  readonly compartment: TurnCompartment
  /** 候选记忆记录的核心元信息与正文。 */
  readonly record: Pick<
    MemoryRecord,
    'domain' | 'kind' | 'scope' | 'source' | 'text' | 'topic' | 'tags' | 'contextCondition'
  >
  /** 当前用户原始或清洗后的查询文本。 */
  readonly query: string
  /** 当前查询抽取出的规范实体键集合。 */
  readonly queryEntities: ReadonlySet<string>
  /** 可选个人事实旁路标志：为 `true` 且非虚构来源时豁免隔间隔离。 */
  readonly bypassPersonalFact?: boolean
  /** 可选过敏/红线安全约束旁路标志：为 `true` 且非虚构来源时豁免隔间隔离。 */
  readonly bypassSafetyConstraint?: boolean
  /** 可选语义向量余弦相似度分值：`>= 0.62` 且非虚构来源时豁免隔间隔离。 */
  readonly semanticScore?: number
}

/** 被动 `<recalled_memory>` 隔间过滤与排序乘子评估结果。 */
export interface CompartmentEvaluationResult {
  /** 是否允许进入被动 `<recalled_memory>`（绝不影响 `<core_memory>` 与显式 `avenlo_memory_search`）。 */
  readonly eligible: boolean
  /** 应用于相关性打分的排序乘子。 */
  readonly multiplier: number
}

interface CompartmentCueTable {
  readonly zhPhrases: readonly string[]
  readonly enWords: readonly string[]
  readonly enPhrases?: readonly string[]
  readonly techShortTokens?: readonly string[]
  readonly unboundedTokens?: readonly string[]
  readonly structuralRe?: RegExp
}

const COMPARTMENT_TECH_STRUCTURAL_RE = /[a-z0-9_-]+(?:\/[a-z0-9_.-]+)+\.[a-z0-9]{1,12}|```[\s\S]*?```|`[^`\n]+`/giu

const COMPARTMENT_TECH_TABLE: CompartmentCueTable = {
  zhPhrases: [
    '架构决策', '架构设计', '架构约束', '接口规范', '代码规范', '目录规范', '构建命令', '测试命令', '迁移脚本', '排障经验',
    '包管理器', '工作区', '代码库', '数据库', '项目', '仓库', '工程', '架构', '踩坑', '报错', '重构', '编译', '构建',
    '测试', '接口', '依赖', '脚本', '配置', '部署', '性能', '调试', '代码',
  ],
  enWords: [
    'workspace', 'repository', 'monorepo', 'codebase', 'project', 'architecture', 'convention', 'adr', 'migration',
    'typescript', 'javascript', 'rust', 'cpp', 'python', 'golang', 'java', 'dart', 'swift', 'kotlin', 'vitest', 'cargo',
    'pnpm', 'npm', 'yarn', 'bun', 'uv', 'pip', 'tsc', 'git', 'sql', 'api', 'bug', 'error', 'compile', 'build', 'refactor',
    'lint', 'debug', 'react', 'vue', 'nextjs', 'nuxt', 'svelte', 'fastify', 'express', 'hono', 'flutter', 'electron',
    'docker', 'sqlite', 'postgresql', 'postgres', 'mysql', 'redis', 'oxlint', 'cmake', 'vcpkg', 'conan', 'clang',
  ],
  techShortTokens: ['ts', 'js'],
  unboundedTokens: ['c++'],
  structuralRe: COMPARTMENT_TECH_STRUCTURAL_RE,
}

const COMPARTMENT_STUDY_TABLE: CompartmentCueTable = {
  zhPhrases: [
    '解题模板', '解题思路', '解题方法', '解题套路', '薄弱知识', '复习计划', '高等数学', '微分方程', '线性代数', '向量空间',
    '数理统计', '离散数学', '动态规划', '数据结构', '操作系统', '计算机网络', '组成原理', '编译原理', '数据库原理',
    '没接触过', '彻底懂了', '豁然开朗', '错题', '错因', '易错点', '薄弱点', '刷题', '习题', '题型', '考点', '考试',
    '考研', '期末', '复习', '复测', '抽查', '薄弱', '高数', '微积分', '导数', '积分', '极限', '级数', '线代', '矩阵',
    '特征值', '概率论', '算法题', '计网', '物理', '化学', '英语', '雅思', '托福', '四级', '六级', '没学过', '零基础',
    '初学', '刚入门', '已掌握',
  ],
  enWords: [
    'leetcode', 'exercise', 'mistake', 'exam', 'quiz', 'homework', 'calculus', 'matrix', 'eigenvalue', 'algorithm', 'mastered',
  ],
  enPhrases: ['weak concept', 'dynamic programming'],
}

const COMPARTMENT_RELATIONAL_TABLE: CompartmentCueTable = {
  zhPhrases: [
    '聊聊天', '喜欢吃', '喜欢喝', '好累', '很累', '累了', '难过', '开心', '高兴', '焦虑', '心情', '陪伴', '陪我', '聊天',
    '周末', '咖啡', '饮食', '忌口', '过敏', '作息', '生日', '纪念日', '约定', '答应', '晚安', '早安', '压力', '安慰',
    '生活', '日常', '休息', '倾诉', '散步', '宠物', '名字', '称呼', '叫什么', '住哪', '住在', '地址', '老家', '聚餐',
    '点菜', '餐厅', '吃什么', '喝什么', '累',
  ],
  enWords: [
    'tired', 'happy', 'sad', 'anxious', 'coffee', 'weekend', 'promise', 'chat', 'feel', 'feeling', 'sleep', 'birthday', 'diet', 'allergy',
  ],
}

const CODING_TOOL_FEEDBACK_ZH = ['写代码', '编程', '改代码', '重构', '提交代码', '命令行', '终端'] as const
const CODING_TOOL_FEEDBACK_EN = ['powershell', 'git', 'cli'] as const
const ENTITY_PREFIXES = ['slot:', 'topic:', 'tag:', 'glob:', 'tech:', 'port:', 'path:'] as const

function hasCodingToolFeedbackCue(text: string): boolean {
  const lower = text.toLowerCase()
  return includesAny(lower, CODING_TOOL_FEEDBACK_ZH)
    || lower.replace(WS_RUN_RE, '').includes('提pr')
    || hasAnyBoundedWord(lower, CODING_TOOL_FEEDBACK_EN)
}

function stripEntityPrefix(rawEntity: string): string {
  for (const prefix of ENTITY_PREFIXES) {
    if (rawEntity.startsWith(prefix)) return rawEntity.slice(prefix.length)
  }
  return rawEntity
}

const GENERIC_ENTITY_STOPWORDS = new Set([
  'project', 'daily', 'study', 'user', 'memory', 'code', 'file', 'test', 'error', 'bug', 'fix',
  'api', 'app', 'web', 'dev', 'src', 'run', 'set', 'get', 'the', 'and', 'for', 'with', 'use',
  'using', 'not', 'this', 'that', 'from', 'have', 'will', 'can', 'how', 'what', 'why',
  'check', 'help', 'please', 'remind',
  '工作区', '项目', '生活', '日常', '学习', '代码', '问题', '记录', '喜欢', '习惯', '不要', '不能',
  '可以', '需要', '使用', '必须', '应该', '注意', '时候', '今天', '明天', '昨天', '最近', '目前',
  '现在', '以后', '之前', '这个', '那个', '什么', '怎么', '一下', '一点', '已经', '还是', '或者',
  '因为', '所以', '如果', '但是', '非常', '比较', '统一', '默认', '直接', '完整', '工作', '用户',
  '助手', '自己', '我们', '没有', '不是', '一个', '一直', '总是', '这里', '那里', '开始', '结束',
  '方法', '方式', '情况', '东西', '地方', '感觉', '觉得', '知道', '希望', '想要', '准备', '打算',
  '继续', '保持', '容易', '重要', '简单', '复杂', '一般', '通常', '完全', '全部', '部分', '相关',
  '其他', '另外', '以及', '而且', '虽然', '不过', '其实', '确实', '可能', '一定', '建议', '推荐',
  '避免', '禁止', '允许', '报错', '测试', '开发', '休息', '聊天',
  '帮我', '请问', '麻烦', '一起', '发现',
])

function countNonOverlappingPhraseHits(text: string, phrases: readonly string[]): number {
  let count = 0
  let i = 0
  while (i < text.length) {
    let matchedLen = 0
    for (const phrase of phrases) {
      if (text.startsWith(phrase, i)) {
        matchedLen = phrase.length
        break
      }
    }
    if (matchedLen > 0) {
      count += 1
      i += matchedLen
    } else {
      i += 1
    }
  }
  return count
}

function countBoundedTermHits(
  lowerText: string,
  terms: readonly string[],
  options?: { readonly forbidLeadingDot?: boolean; readonly mode?: 'word' | 'tech' },
): number {
  const mode = options?.mode ?? 'word'
  const isBoundary = mode === 'tech' ? isTechIdentCode : isAsciiWordCode
  const forbidDot = options?.forbidLeadingDot === true
  let count = 0
  for (const term of terms) {
    let pos = 0
    while (pos <= lowerText.length - term.length) {
      const idx = lowerText.indexOf(term, pos)
      if (idx < 0) break
      const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
      const afterIdx = idx + term.length
      const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
      if ((before === -1 || (!isBoundary(before) && (!forbidDot || before !== 46))) && (after === -1 || !isBoundary(after))) {
        count += 1
        pos = afterIdx
      } else {
        pos = idx + 1
      }
    }
  }
  return count
}

function countCompartmentCueMatches(normText: string, table: CompartmentCueTable): number {
  const lower = normText.toLowerCase()
  const collapsed = lower.replace(WS_RUN_RE, ' ')
  let count = countNonOverlappingPhraseHits(normText, table.zhPhrases)
  count += countBoundedTermHits(collapsed, table.enWords)
  if (table.enPhrases !== undefined) count += countBoundedTermHits(collapsed, table.enPhrases)
  if (table.techShortTokens !== undefined) {
    count += countBoundedTermHits(lower, table.techShortTokens, { forbidLeadingDot: true, mode: 'tech' })
  }
  if (table.unboundedTokens !== undefined) {
    for (const token of table.unboundedTokens) {
      let pos = 0
      while (pos <= lower.length - token.length) {
        const idx = lower.indexOf(token, pos)
        if (idx < 0) break
        count += 1
        pos = idx + token.length
      }
    }
  }
  if (table.structuralRe !== undefined) {
    for (const _m of normText.matchAll(table.structuralRe)) count += 1
  }
  return count
}

function isDirectlyQueriedByEntity(
  record: Pick<MemoryRecord, 'text' | 'topic' | 'tags'>,
  query: string,
  queryEntities: ReadonlySet<string>,
): boolean {
  const queryNorm = query.normalize('NFKC').toLowerCase()
  if (queryNorm.trim().length === 0) return false
  const recordCombined = [record.text, record.topic ?? '', ...(record.tags ?? [])]
    .join(' ')
    .normalize('NFKC')
    .toLowerCase()

  const topic = record.topic?.trim().toLowerCase()
  if (topic !== undefined && topic.length >= 2 && queryNorm.includes(topic)) {
    return true
  }

  for (const tag of record.tags ?? []) {
    const cleanTag = tag.trim().toLowerCase()
    if (cleanTag.length >= 2 && queryNorm.includes(cleanTag)) {
      return true
    }
  }

  for (const rawEntity of queryEntities) {
    const clean = stripEntityPrefix(rawEntity).trim().toLowerCase()
    if (clean.length < 2 || GENERIC_ENTITY_STOPWORDS.has(clean)) continue
    if (recordCombined.includes(clean)) return true
  }

  // Fallback exact distinctive noun / identifier / filename overlap directly from query prose.
  for (const m of queryNorm.matchAll(/[a-z0-9_.-]{3,}/gu)) {
    const token = m[0]
    if (!GENERIC_ENTITY_STOPWORDS.has(token) && recordCombined.includes(token)) {
      return true
    }
  }
  for (const m of queryNorm.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = Array.from(m[0])
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i]
      const b = chars[i + 1]
      if (a === undefined || b === undefined) continue
      const bigram = `${a}${b}`
      if (!GENERIC_ENTITY_STOPWORDS.has(bigram) && recordCombined.includes(bigram)) {
        return true
      }
    }
  }

  return false
}

/**
 * 0-LLM 确定性认知隔间分类器（技术工程域 / 做题学习域 / 日常陪伴域）。
 * 用于在被动 `<recalled_memory>` 中隔离工程记忆与情感生活记忆，避免相互噪声干扰；
 * 绝不改变 Turn-1 `<core_memory>` 冻结前缀，也不限制显式 `avenlo_memory_search`。
 * @param text - 当前轮用户输入文本。
 * @param options - 可选工作区附着上下文（中性问候时用于兜底默认隔间）。
 * @returns 分类后的 {@link TurnCompartment}。
 */
export function classifyTurnCompartment(
  text: string,
  options?: { readonly hasWorkspace?: boolean },
): TurnCompartment {
  const norm = text.normalize('NFKC')
  const technicalScore = countCompartmentCueMatches(norm, COMPARTMENT_TECH_TABLE)
  const studyScore = countCompartmentCueMatches(norm, COMPARTMENT_STUDY_TABLE)
  const relationalScore = countCompartmentCueMatches(norm, COMPARTMENT_RELATIONAL_TABLE)

  if (studyScore > 0 && studyScore >= technicalScore && studyScore >= relationalScore) return 'study'
  if (relationalScore > technicalScore) return 'relational'
  if (technicalScore > 0) return 'technical'
  if (relationalScore > 0) return 'relational'
  return options?.hasWorkspace === true ? 'technical' : 'relational'
}

/**
 * 在被动 `<recalled_memory>` 阶段评估候选记录是否契合当前回合的认知隔间及对应排序乘子。
 * 严格遵循规则判定顺序：先判定 `record.kind === 'feedback'`（确保沟通风格与温度锚点不被
 * `domain === 'daily'` 误杀），再依据隔间与直接实体命中旁路决定准入与加权。
 * @param params - 当前隔间、候选记录、查询文本与查询实体集合。
 * @returns 包含准入标志 `eligible` 与排序乘子 `multiplier` 的评估结果。
 */
export function evaluateCompartmentForPassiveRecall(
  params: EvaluateCompartmentParams,
): CompartmentEvaluationResult {
  const { compartment, record, query, queryEntities } = params
  const directEntity = isDirectlyQueriedByEntity(record, query, queryEntities)
  const allowBypass = record.source.nature !== 'fictional' && (
    params.bypassPersonalFact === true
    || params.bypassSafetyConstraint === true
    || (typeof params.semanticScore === 'number' && Number.isFinite(params.semanticScore) && params.semanticScore >= 0.62)
  )

  // Always evaluate feedback BEFORE domain === 'daily' so style/warmth anchors survive in technical/study turns.
  if (record.kind === 'feedback') {
    if (compartment === 'technical') {
      if (record.contextCondition === 'study') {
        return directEntity || allowBypass ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 }
      }
      return { eligible: true, multiplier: 1.25 }
    }
    if (compartment === 'relational') {
      if (record.contextCondition === 'coding') {
        if (hasCodingToolFeedbackCue(record.text)) {
          return directEntity
            ? { eligible: true, multiplier: 0.75 }
            : (allowBypass ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 })
        }
        return { eligible: true, multiplier: 0.75 }
      }
      if (record.contextCondition === 'study') {
        return directEntity
          ? { eligible: true, multiplier: 0.85 }
          : (allowBypass ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 })
      }
      return { eligible: true, multiplier: 1.25 }
    }
    // compartment === 'study'
    if (record.contextCondition === 'coding') {
      return directEntity
        ? { eligible: true, multiplier: 0.8 }
        : (allowBypass ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 })
    }
    return { eligible: true, multiplier: 1.3 }
  }

  if (allowBypass) {
    return { eligible: true, multiplier: 1.0 }
  }

  const combined = `${record.text}\n${record.source.detail}`
  const domain: MemoryDomain = record.domain
    ?? (record.scope.kind === 'workspace'
      ? 'project'
      : isStudyMemoryText(combined)
        ? 'study'
        : isProjectMemoryText(combined)
          ? 'project'
          : 'daily')

  if (compartment === 'technical') {
    if (record.source.nature === 'fictional') {
      return directEntity ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 }
    }
    if (domain === 'project' || record.scope.kind === 'workspace') {
      return { eligible: true, multiplier: 1.25 }
    }
    return directEntity ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 }
  }

  if (compartment === 'relational') {
    if (domain === 'daily' || record.kind === 'promise' || record.kind === 'life' || record.kind === 'profile') {
      if (record.source.nature === 'fictional' && !directEntity) {
        return { eligible: false, multiplier: 1 }
      }
      return { eligible: true, multiplier: 1.3 }
    }
    return directEntity ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 }
  }

  // compartment === 'study'
  if (
    domain === 'study'
    || record.kind === 'mistake'
    || record.kind === 'weak_concept'
    || record.kind === 'misconception'
    || record.kind === 'reviewed_concept'
    || record.kind === 'template'
    || record.kind === 'study_goal'
  ) {
    if (record.source.nature === 'fictional' && !directEntity) {
      return { eligible: false, multiplier: 1 }
    }
    return { eligible: true, multiplier: 1.3 }
  }
  return directEntity ? { eligible: true, multiplier: 1.0 } : { eligible: false, multiplier: 1 }
}
