/** Pure scope, domain, and confirmation rules shared by the Host and its owner UI. */
import type {
  MemoryCategory,
  MemoryContextCondition,
  MemoryDomain,
  MemoryKind,
  MemoryMastery,
  MemoryRecord,
  MemoryScope,
} from './types.ts'

/** 跨会话明确约定的默认 14 天到期时长（毫秒）。 */
export const PROMISE_DEFAULT_TTL_MS = 14 * 24 * 60 * 60_000

const EXPLICIT_PROMISE_RE = new RegExp(
  '约定|答应|下次一起|明天继续|周末一起|回头我们|下次接着|待续|明天再聊|下次再看|约好了|说好了|'
  + String.raw`\b(?:promise|let's continue|continue tomorrow|next time together|talk tomorrow|to be continued)\b`,
  'iu',
)

const FEEDBACK_RULE_RE = new RegExp(
  '别直接给(?:完整)?答案|不要直接给(?:完整)?答案|先给(?:一步)?提示|不要擅自(?:重构|改动|修改)|'
  + '以后(?:回答|讲题|回复|写代码|解释)(?:时)?(?:都)?(?:要|先|别|不要|尽量)|'
  + '讲得?(?:再)?通俗(?:一点|点|些)|少(?:贴|写|讲|放)(?:点|一些)?公式|多(?:举|给|讲|看)(?:点|些|几个)?例子|'
  + '先看(?:代码|例子)再看公式|先讲原理再看代码|别(?:讲|写)太抽象|用类比(?:讲|解释)|'
  + '回复(?:别|不要)(?:带|用)(?:颜文字|舞台动作|括号动作)|务必遵循|切忌|'
  + String.raw`太\s*AI\s*了|去\s*AI\s*味|太啰嗦|废话太多|直接给结论|别这么写|不要这么写|不要这样写|`
  + '没抓住重点|答非所问|下次别这样|别总是|别老是|记住这个教训|'
  + String.raw`\b(?:don't\s+give\s+(?:the\s+)?(?:full\s+)?answer|step-by-step\s+hints?|always\s+explain\s+simply|never\s+refactor\s+unrelated|too\s+verbose|missed\s+the\s+point|stop\s+doing\s+that)\b`,
  'iu',
)

const USER_CORRECTION_DISSATISFACTION_RE = new RegExp(
  String.raw`太\s*AI\s*了|去\s*AI\s*味|太啰嗦|废话太多|别这么写|不要这么写|不要这样写|`
  + String.raw`没抓住重点|答非所问|下次别这样|记住这个教训|别直接给(?:完整)?答案|不要直接给(?:完整)?答案|`
  + String.raw`(?:^|[，,。；;！!\s])(?:不是|不对|错了)[，,、；;：:\s]+|早就不是|我(?:现在|已经)?不(?:喝|吃|用|住)|其实我不|`
  + String.raw`不对[，,、；;：:\s]*(?:应该|不是|要|得)|不是这样的|你搞错了|搞错了|别总是|别老是|`
  + String.raw`\b(?:stop\s+doing\s+that|too\s+verbose|missed\s+the\s+point|not\s+what\s+i\s+(?:asked|meant)|don't\s+do\s+that\s+again)\b`,
  'iu',
)

const PROJECT_CONTEXT_RE = new RegExp(
  '项目|工作区|仓库|工程|代码库|架构(?:决策|设计|约束)|接口规范|代码规范|目录规范|构建命令|测试命令|迁移脚本|踩坑|排障经验|'
  + String.raw`\b(?:workspace|repository|monorepo|codebase|project|architecture|convention|adr|migration)\b`,
  'iu',
)

const STUDY_CONTEXT_RE = new RegExp(
  '错题|错因|易错点|薄弱点|薄弱知识|刷题|习题|解题(?:模板|思路|方法|套路)|题型|考点|考试|考研|期末|复习计划|'
  + '高数|微积分|导数|积分|极限|级数|微分方程|线代|线性代数|矩阵|特征值|向量空间|概率论|数理统计|离散数学|动态规划|算法题|数据结构|操作系统|计网|计算机网络|组成原理|编译原理|数据库原理|物理|化学|英语|雅思|托福|四级|六级|'
  + '没学过|没接触过|零基础|初学|刚入门|已掌握|彻底懂了|豁然开朗|'
  + String.raw`\b(?:leetcode|exercise|mistake|weak\s+concept|exam|quiz|homework|calculus|matrix|eigenvalue|algorithm|dynamic\s+programming|mastered)\b`,
  'iu',
)

const DURABLE_TAKEAWAY_RE = new RegExp(
  '错题|错因|易错点|薄弱点|薄弱知识|解题(?:模板|思路|方法|套路)|踩坑|排障经验|报错|死锁|线上故障|线上事故|oom|架构|规范|决策|决定|选型|改用|换用|约定|模板|别直接给答案|不要直接给答案|'
  + String.raw`\b(?:mistake|pitfall|convention|decision|architecture|template|deadlock|oom)\b`,
  'iu',
)

const STRONG_TRANSIENT_RE = /今晚|今天|明天|这周|本周|这两天|这几天|暂时|本次|这次|下次|待会儿?|等会儿?|稍后|仅本会话/u
const SOFT_TEMPORAL_RE = /目前|当前|最近/u

/** 判定正文是否属于“用户对 AI 的行为纠偏 / 协作准则”（Claude Code `feedback` 一等类型）。
 * @param text - 待判定的正文文本。
 * @returns 命中行为纠偏或协作准则表述时返回 `true`。
 */
export function isFeedbackMemoryText(text: string): boolean {
  return FEEDBACK_RULE_RE.test(text)
}

/** 判定用户输入是否表达了对本轮回复/行为的明确不满或纠偏（剔除代码块以避免技术报错正文误判）。
 * @param text - 待检测的用户输入文本。
 * @returns 剔除代码块后仍含明确不满或纠偏表达时返回 `true`。
 */
export function isUserCorrectionOrDissatisfaction(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  const prose = trimmed
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`[^`\n]*`/gu, ' ')
    .trim()
  if (prose.length === 0) return false
  return USER_CORRECTION_DISSATISFACTION_RE.test(prose)
}

/** 判定正文是否属于项目开发/代码库上下文。
 * @param text - 待判定的正文文本。
 * @returns 命中工程或代码库上下文词时返回 `true`。
 */
export function isProjectMemoryText(text: string): boolean {
  return PROJECT_CONTEXT_RE.test(text)
}

/** 判定正文是否属于做题/学科/考试/学习上下文。
 * @param text - 待判定的正文文本。
 * @returns 命中学科或做题复习上下文词时返回 `true`。
 */
export function isStudyMemoryText(text: string): boolean {
  return STUDY_CONTEXT_RE.test(text)
}

/** 判定正文是否包含明确跨会话未来延续约定（如“约定/答应/下次一起/明天继续”等）。
 * @param text - 待校验的完整原话或正文。
 * @returns 包含明确跨会话延续约定时返回 `true`。
 */
export function isExplicitPromiseText(text: string): boolean {
  if (/仅本会话/u.test(text)) return false
  return EXPLICIT_PROMISE_RE.test(text)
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
  if (/仅本会话/u.test(text)) return true
  if (isFeedbackMemoryText(text)) return false
  if (STRONG_TRANSIENT_RE.test(text)) {
    // 明确属于可沉淀错题/踩坑/故障/规范/决策的总结，即使带有“今天/这次”引出也不应降成单会话瞬时近况。
    if (/(?:错题|错因|易错点|踩坑|排障经验|报错|死锁|oom|线上故障|线上事故|解题(?:模板|套路)|项目决定|技术选型|架构决策|代码规范|接口规范|改用|换用)/iu.test(text)) {
      return false
    }
    return true
  }
  if (SOFT_TEMPORAL_RE.test(text)) {
    if (isProjectMemoryText(text) || isStudyMemoryText(text) || DURABLE_TAKEAWAY_RE.test(text)) {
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
  if (/仅本会话/u.test(text)) return 'session'
  // 行为纠偏与长期学习规则优先跨会话生效；项目/工作区长期事实优先归工作区，不被“目前/当前/最近”劫持。
  if (isFeedbackMemoryText(text)) return 'global'
  if (isProjectMemoryText(text) && !isTemporaryMemory(text, expiresAt)) return 'workspace'
  if (isTemporaryMemory(text, expiresAt)) return 'session'
  if (/项目|工作区|仓库|工程|workspace|repository|\bproject\b/iu.test(text)) return 'workspace'
  return 'global'
}

const KNOWN_STUDY_SUBJECTS: readonly { readonly pattern: RegExp; readonly topic: string }[] = [
  { pattern: /高数|高等数学|微积分|导数|积分|极限|级数|微分方程|calculus/iu, topic: '高数与微积分' },
  { pattern: /线代|线性代数|矩阵|特征值|向量空间|linear\s+algebra/iu, topic: '线性代数' },
  { pattern: /概率论|数理统计|期望|方差|贝叶斯|probability/iu, topic: '概率统计' },
  { pattern: /离散数学|图论|群论|数理逻辑/u, topic: '离散数学' },
  { pattern: /动态规划|背包|dp\b|leetcode|刷题|算法|二分|红黑树|二叉树|图算法|数据结构|algorithm/iu, topic: '算法与数据结构' },
  { pattern: /操作系统|进程|线程|死锁|虚拟内存|页表|operating\s+system/iu, topic: '操作系统' },
  { pattern: /计网|计算机网络|tcp|udp|http|dns|tls|ssl|network/iu, topic: '计算机网络' },
  { pattern: /组成原理|计组|汇编|cpu|cache|指令集/iu, topic: '计算机组成' },
  { pattern: /数据库|sql|mysql|postgres|sqlite|索引|事务|mvcc|innodb/iu, topic: '数据库原理' },
  { pattern: /编译原理|词法分析|语法分析|中间代码|compiler/iu, topic: '编译原理' },
  { pattern: /机器学习|深度学习|神经网络|transformer|反向传播|梯度下降|machine\s+learning|deep\s+learning/iu, topic: '机器学习' },
  { pattern: /分布式|raft|paxos|共识算法|一致性哈希|distributed\s+system/iu, topic: '分布式系统' },
  { pattern: /物理|力学|电磁学|热力学|量子力学|physics/iu, topic: '物理' },
  { pattern: /化学|有机化学|无机化学|物理化学|chemistry/iu, topic: '化学' },
  { pattern: /英语|雅思|托福|四级|六级|考研英语|english/iu, topic: '英语' },
]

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
  const isFeedback = input.kind === 'feedback' || isFeedbackMemoryText(input.text)
  const isStudy = input.domain === 'study' || isStudyMemoryText(combined)
  const isProject = input.domain === 'project' || input.scopeKind === 'workspace' || isProjectMemoryText(combined)

  // 仅学习域口头自述“已掌握”降为 `reviewing` 待延迟复测；非学习域（如排障/避坑“已解决/已修复”）保持 `active`，
  // 防止刚写入的宝贵排障结论因标为 `resolved` 而立刻在核心记忆、召回与目录中全链路隐身。
  const selfClaimedMastery = /(?:已掌握|已经掌握|彻底懂了|彻底掌握|不再出错|\bmastered\b)/iu.test(input.text)
  const explicitMastery: MemoryMastery = input.mastery ?? (
    isStudy && selfClaimedMastery
      ? 'reviewing'
      : /(?:薄弱|不太熟|不熟悉|没学过|没接触过|零基础|总是错|容易错|老是错|卡住|卡壳|混淆)/u.test(input.text)
        ? 'weak'
        : 'active'
  )

  let studyTopic: string | undefined
  for (const rule of KNOWN_STUDY_SUBJECTS) {
    if (rule.pattern.test(combined)) {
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
    if (/踩坑|坑|报错|死锁|失败|排障|bug|oom|兼容性|不能用|禁止使用/iu.test(input.text)) kind = 'pitfall'
    else if (/规范|约定|风格|必须|统一|命名|格式|lint|convention/iu.test(input.text)) kind = 'convention'
    else if (/参考|文档|链接|路径|位置|详见|reference/iu.test(input.text)) kind = 'reference'
    else kind = 'decision'
  } else if (domain === 'study') {
    if (/错题|错因|易错|漏了|选错|写错|算错|总是错|老是错|坑|mistake/iu.test(input.text)) kind = 'mistake'
    else if (/模板|套路|步骤|通法|公式|解题(?:思路|方法)|技巧|template/iu.test(input.text)) kind = 'template'
    else if (/考研|期末|目标|计划|考前|考试|备考|刷完|goal|exam/iu.test(input.text)) kind = 'study_goal'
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
    const projectSub = /踩坑|坑|报错|死锁|oom|溢出|bug/iu.test(input.text) ? 'pitfall' : kind === 'feedback' ? 'convention' : kind
    facetSet.add(`project/${projectSub}`)
  }
  if (facetSet.size === 0) facetSet.add(`${domain}/${kind}`)

  let contextCondition: MemoryContextCondition | undefined
  if (isFeedback) {
    const studyOnlyCue = /讲题|做题|刷题|习题|错题|动态规划|微积分|高数|别直接给答案|不要直接给答案|先提醒.*边界/u.test(input.text)
    const codingOnlyCue = /写代码|编程|改代码|重构|提\s*pr|提交代码|命令行|powershell|终端/iu.test(input.text)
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

const COMPARTMENT_TECH_CUES_RE = new RegExp(
  '项目|工作区|仓库|工程|代码库|架构(?:决策|设计|约束)?|接口规范|代码规范|目录规范|构建命令|测试命令|迁移脚本|踩坑|排障经验|'
  + '报错|重构|编译|构建|测试|接口|依赖|脚本|配置|部署|性能|数据库|调试|包管理器|代码|'
  + String.raw`\b(?:workspace|repository|monorepo|codebase|project|architecture|convention|adr|migration|`
  + String.raw`typescript|javascript|rust|cpp|python|golang|java|dart|swift|kotlin|vitest|cargo|pnpm|npm|yarn|bun|uv|pip|tsc|git|sql|api|bug|error|compile|build|refactor|lint|debug|react|vue|nextjs|nuxt|svelte|fastify|express|hono|flutter|electron|docker|sqlite|postgresql|postgres|mysql|redis|oxlint|cmake|vcpkg|conan|clang)\b|`
  + String.raw`(?<![a-z0-9_.-])(?:ts|js)(?![a-z0-9_-])|c\+\+|`
  + String.raw`[a-z0-9_-]+(?:/[a-z0-9_.-]+)+\.[a-z0-9]{1,12}|`
  + '```[\\s\\S]*?```|`[^`\\n]+`',
  'giu',
)

const COMPARTMENT_STUDY_CUES_RE = new RegExp(
  '错题|错因|易错点|薄弱点|薄弱知识|刷题|习题|解题(?:模板|思路|方法|套路)|题型|考点|考试|考研|期末|复习计划|复习|复测|抽查|薄弱|'
  + '高数|高等数学|微积分|导数|积分|极限|级数|微分方程|线代|线性代数|矩阵|特征值|向量空间|概率论|数理统计|离散数学|动态规划|算法题|数据结构|操作系统|计网|计算机网络|组成原理|编译原理|数据库原理|物理|化学|英语|雅思|托福|四级|六级|'
  + '没学过|没接触过|零基础|初学|刚入门|已掌握|彻底懂了|豁然开朗|'
  + String.raw`\b(?:leetcode|exercise|mistake|weak\s+concept|exam|quiz|homework|calculus|matrix|eigenvalue|algorithm|dynamic\s+programming|mastered)\b`,
  'giu',
)

const COMPARTMENT_RELATIONAL_CUES_RE = new RegExp(
  '好累|很累|累了|累|难过|开心|高兴|焦虑|心情|陪伴|陪我|聊天|聊聊天|周末|咖啡|饮食|忌口|过敏|作息|生日|纪念日|约定|答应|晚安|早安|压力|安慰|生活|日常|休息|倾诉|散步|宠物|'
  + '名字|称呼|叫什么|住哪|住在|地址|老家|聚餐|点菜|餐厅|吃什么|喝什么|喜欢吃|喜欢喝|'
  + String.raw`\b(?:tired|happy|sad|anxious|coffee|weekend|promise|chat|feel|feeling|sleep|birthday|diet|allergy)\b`,
  'giu',
)

const CODING_TOOL_FEEDBACK_RE = /(?:写代码|编程|改代码|重构|提\s*pr|提交代码|命令行|powershell|终端|\bgit\b|\bcli\b)/iu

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

function countCueMatches(pattern: RegExp, text: string): number {
  const fresh = new RegExp(pattern.source, pattern.flags)
  let count = 0
  for (const _m of text.matchAll(fresh)) {
    count += 1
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
    const clean = rawEntity.replace(/^(?:slot|topic|tag|glob|tech|port|path):/u, '').trim().toLowerCase()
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
  const technicalScore = countCueMatches(COMPARTMENT_TECH_CUES_RE, norm)
  const studyScore = countCueMatches(COMPARTMENT_STUDY_CUES_RE, norm)
  const relationalScore = countCueMatches(COMPARTMENT_RELATIONAL_CUES_RE, norm)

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
        if (CODING_TOOL_FEEDBACK_RE.test(record.text)) {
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
