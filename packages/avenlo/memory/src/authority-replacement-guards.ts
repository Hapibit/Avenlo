/**
 * 长期记忆替换相关性守卫与 `avenlo_memory_search` → `avenlo_memory_correct` 修订号 CAS 校验工具。
 *
 * @module @deepseek-ai/dsh-avenlo-memory/authority-replacement-guards
 */
import type { StudySourceRef } from '@deepseek-ai/dsh-avenlo-contracts'
import type { MemoryRecord } from './types.ts'
import { inferMemoryMetadata } from './confirmation-policy.ts'
import { extractDeterministicSlotKey } from './fsrs.ts'
import { pickDefined } from './internal-helpers.ts'

/** 受保护健康与安全词汇正则模式片段。 */
const HEALTH_SAFETY_TERM_PATTERN =
  '(?:过敏|禁忌|忌口|哮喘|病史|病历|诊断|疾病|血压|血糖|确诊|患有|住院|用药|药物|急救药|青霉素|癫痫|胰岛素|心脏病|糖尿病|高血压|血型'
  + '|\\b(?:allergy|allergic|medical|diagnosis|medication|asthma|diabetes|epilepsy|penicillin|insulin|blood\\s+pressure|blood\\s+sugar)\\b)'

/** 受保护健康安全词单次检测正则。 */
export const PROTECTED_HEALTH_SAFETY_RE = new RegExp(HEALTH_SAFETY_TERM_PATTERN, 'iu')
/** 受保护健康安全词全局提取正则。 */
export const PROTECTED_HEALTH_SAFETY_GLOBAL_RE = new RegExp(HEALTH_SAFETY_TERM_PATTERN, 'giu')

/** 通用替换匹配停用双字词集合（不构成跨记忆主题锚点）。 */
export const GENERIC_REPLACEMENT_STOP_UNITS: ReadonlySet<string> = new Set([
  '喜欢', '偏好', '习惯', '用户', '本人', '项目', '使用', '工作', '可以', '不要', '需要', '应该', '目前', '当前', '现在', '一直', '非常', '比较', '这个', '那个', '以后',
])

const UNSLOTTED_DIRECT_STOP_UNITS: ReadonlySet<string> = new Set([
  ...GENERIC_REPLACEMENT_STOP_UNITS,
  '更新', '修改', '更正', '替换', '纠正', '调整', '改用', '改为', '改成', '换成', '改了', '换了', '一下',
  '记录', '记忆', '条目', '那条', '这条', '内容', '信息', '事情', '这边', '那边', '原来', '之前',
  'update', 'updated', 'change', 'changed', 'replace', 'replaced', 'switch', 'switched',
  'correct', 'corrected', 'edit', 'edited', 'fix', 'fixed', 'modify', 'modified',
  'memory', 'record', 'entry', 'item', 'note',
])

const PERSONAL_REPLACEMENT_SLOTS: readonly { readonly slot: string; readonly pattern: RegExp }[] = [
  { slot: 'residence', pattern: /(?:住在|居住(?:在)?|定居(?:在)?|生活在|常住(?:在)?|搬到|搬去|迁到|移居|\b(?:live|lives|living|moved|relocated|based)\s+(?:in|to)\b)/iu },
  { slot: 'drink', pattern: /(?:喝|饮品|饮料|咖啡|美式|拿铁|卡布奇诺|浓缩|摩卡|手冲|乌龙茶|绿茶|红茶|普洱|奶茶|抹茶|花茶|茉莉花茶|白茶|黑茶|可乐|苏打水|气泡水|豆浆|牛奶|果汁|啤酒|红酒|白酒|威士忌|清酒|\b(?:coffee|espresso|latte|americano|tea|oolong|matcha|cola|soda|juice|milk|drink|drinks|drinking|beverage)\b)/iu },
  { slot: 'nickname', pattern: /(?:叫我|称呼我|名字|姓名|昵称|称呼|\b(?:call\s+me|nickname|name\s+is)\b)/iu },
  { slot: 'food', pattern: /(?:吃|饮食|美食|主食|早餐|午餐|晚餐|夜宵|忌口|口味|辣|甜|素食|\b(?:eat|eating|food|diet|vegetarian|vegan|spicy|meal)\b)/iu },
  { slot: 'tool-preference', pattern: /(?:包管理器|编辑器|\bide\b|终端|浏览器|操作系统|编程语言|主力语言|构建工具|测试框架|数据库|\borm\b|\b(?:pnpm|npm|yarn|bun|vscode|cursor|neovim|vim|emacs|intellij|webstorm|zed|chrome|firefox|edge|safari|arc|rust|typescript|python|golang|java|vite|webpack|vitest|jest|postgres|mysql|sqlite|drizzle|prisma)\b)/iu },
  { slot: 'theme', pattern: /(?:深色|浅色|暗黑|亮色|夜间|护眼|主题|外观|\b(?:dark|light)\s*(?:mode|theme)\b)/iu },
  { slot: 'reply-style', pattern: /(?:回复|回答|交流|语言|风格|口吻|语气|简洁|详细|通俗|中文|英文|英语|日语|\b(?:reply|replies|response|tone|concise|verbose|chinese|english)\b)/iu },
  { slot: 'schedule', pattern: /(?:作息|早睡|晚睡|熬夜|起床|睡觉|午休|时区|\b(?:timezone|sleep|wake\s+up|schedule)\b)/iu },
  { slot: 'health-allergy', pattern: PROTECTED_HEALTH_SAFETY_RE },
  { slot: 'pet', pattern: /(?:养了|宠物|小猫|小狗|猫咪|狗狗|猫|狗|\b(?:pet|cat|dog)\b)/iu },
  { slot: 'employer-role', pattern: /(?:公司|就职|入职|离职|跳槽|岗位|职位|职业|团队|\b(?:company|employer|job|role|team|work\s+at)\b)/iu },
]

/**
 * 推导一条记忆正文与元数据的替换槽位集合（显式 `slotKey`、确定性槽位、`topic` 及 `personal:*` 槽位）。
 * @param text - 待推导槽位的记忆正文。
 * @param record - 可选已有记录上下文。
 * @returns 规范化后的槽位标识集合。
 */
export function inferReplacementSlots(
  text: string,
  record?: Pick<MemoryRecord, 'domain' | 'kind' | 'slotKey' | 'topic' | 'category' | 'scope'>,
): ReadonlySet<string> {
  const slots = new Set<string>()
  if (record?.slotKey !== undefined && record.slotKey.length > 0) {
    slots.add(`slot:${record.slotKey}`)
  }
  const detSlot = extractDeterministicSlotKey(text, record?.domain, record?.kind)
    ?? extractDeterministicSlotKey(text)
  if (detSlot !== undefined) slots.add(`slot:${detSlot}`)
  const inferredMeta = inferMemoryMetadata({
    text,
    ...(record?.category === undefined ? {} : { category: record.category }),
    ...(record?.scope === undefined ? {} : { scopeKind: record.scope.kind }),
  })
  const explicitTopic = record?.topic?.trim().toLocaleLowerCase()
  if (explicitTopic !== undefined && explicitTopic.length >= 2) slots.add(`topic:${explicitTopic}`)
  const inferredTopic = inferredMeta.topic?.trim().toLocaleLowerCase()
  if (inferredTopic !== undefined && inferredTopic.length >= 2) slots.add(`topic:${inferredTopic}`)
  for (const rule of PERSONAL_REPLACEMENT_SLOTS) {
    if (rule.pattern.test(text)) slots.add(`personal:${rule.slot}`)
  }
  return slots
}

/**
 * 校验无 `personal:*` 槽位记忆在直接更正路径下是否至少存在 1 个有意义的共享词项、实体或主题锚点，
 * 阻止仅凭“改/换/update”等泛动词替换毫无词法关联的无关 ID。
 * @param params - 旧记录与候选文本的锚点及词法单元集合。
 * @returns 存在至少 1 个有效共享锚点或有意义词项时返回 `true`。
 */
export function hasMeaningfulUnslottedOverlap(params: {
  readonly oldAnchors: ReadonlySet<string>
  readonly candidateAnchors: readonly string[]
  readonly oldUnits: ReadonlySet<string>
  readonly candidateUnits: ReadonlySet<string>
  readonly englishStopWords: ReadonlySet<string>
}): boolean {
  if (params.candidateAnchors.some(anchor => params.oldAnchors.has(anchor))) {
    return true
  }
  for (const unit of params.candidateUnits) {
    if (unit.length < 2) continue
    if (UNSLOTTED_DIRECT_STOP_UNITS.has(unit) || params.englishStopWords.has(unit)) continue
    if (params.oldUnits.has(unit)) return true
  }
  return false
}

/**
 * 计算长期记忆条目的确定性修订令牌（优先单调递增 `serialNo`，其次非空 `bodySha256`）。
 * @param record - 目标记忆记录的修订切片。
 * @returns 确定性修订字符串；未携带序列号且无正文摘要时返回 `undefined`。
 */
export function resolveMemoryRecordRev(
  record: Pick<MemoryRecord, 'serialNo' | 'bodySha256'>,
): string | undefined {
  if (record.serialNo !== undefined && Number.isSafeInteger(record.serialNo) && record.serialNo >= 0) {
    return String(record.serialNo)
  }
  const sha = record.bodySha256?.trim()
  return sha !== undefined && sha.length > 0 ? sha : undefined
}

/**
 * 投影单条检索命中记录（附加可选 `[CODE_DRIFTED]` 标记与确定性 `rev` 令牌）。
 * @param record - 命中的长期记忆记录。
 * @param drifted - 该记录绑定的代码锚点是否已发生漂移。
 * @returns 携带可选 `rev` 的展示记录副本。
 */
export function attachSearchRecordRev(
  record: MemoryRecord,
  drifted: boolean,
): MemoryRecord & { readonly rev?: string } {
  const rev = resolveMemoryRecordRev(record)
  const text = drifted && !record.text.startsWith('[CODE_DRIFTED] ') ? `[CODE_DRIFTED] ${record.text}` : record.text
  return rev === undefined ? { ...record, text } : { ...record, text, rev }
}

/**
 * 提取 `avenlo_memory_search` 结构化输出所需的精简记录摘要（保留可选 `rev` 与学习到期 FSRS 元数据）。
 * @param record - 经 `attachSearchRecordRev` 或到期队列投影后的展示记录。
 * @returns 匹配 `searchOutput.records` 契约的精简对象。
 */
export function toSearchOutputRecord(record: MemoryRecord & {
  readonly rev?: string
  readonly retrievability?: number
  readonly urgency?: number
  readonly nextReviewAt?: string
}): {
  readonly id: MemoryRecord['id']
  readonly category: MemoryRecord['category']
  readonly text: string
  readonly useCount: number
  readonly lastUsedAt: string
  readonly rev?: string
  readonly retrievability?: number
  readonly urgency?: number
  readonly nextReviewAt?: string
  readonly errorTag?: string
  readonly sourceRef?: StudySourceRef
} {
  const { id, category, text, useCount, lastUsedAt, rev, retrievability, urgency, nextReviewAt, errorTag, sourceRef } = record
  return {
    id,
    category,
    text,
    useCount,
    lastUsedAt,
    ...pickDefined({ rev, retrievability, urgency, nextReviewAt, errorTag, sourceRef }),
  }
}

/**
 * 在 `avenlo_memory_correct` 执行参数未知键校验前剥离可选 CAS 字段 `expected_rev`。
 * 非 `correct` 操作保持原对象不变，确保未知字段照常被拒绝。
 * @param rawArgs - 原始工具调用入参。
 * @param operation - 写操作类型（`'remember'` 或 `'correct'`）。
 * @returns 提取的 `expectedRev` 与剥离该字段后的参数副本。
 */
export function splitExpectedRevArg<T extends { readonly expected_rev?: string | undefined }>(
  rawArgs: T,
  operation: 'remember' | 'correct',
): { readonly expectedRev: string | undefined; readonly restArgs: Omit<T, 'expected_rev'> } {
  if (operation !== 'correct' || rawArgs.expected_rev === undefined) {
    return { expectedRev: undefined, restArgs: rawArgs }
  }
  const { expected_rev: expectedRev, ...restArgs } = rawArgs
  return { expectedRev, restArgs }
}

/**
 * 对 `avenlo_memory_correct` 提供的可选 `expected_rev` 执行严格 CAS 校验。
 * 当 `expected_rev` 存在且与目标的 `String(serialNo)` 及 `bodySha256` 均不匹配时默认 fail-closed，
 * 抛出可执行错误提示模型先重新调用 `avenlo_memory_search`。
 * @param expectedRev - 调用方提供的乐观锁修订令牌；省略时跳过校验。
 * @param target - 当前活跃的目标记忆记录。
 */
export function assertExpectedMemoryRevMatches(
  expectedRev: string | undefined,
  target: Pick<MemoryRecord, 'id' | 'serialNo' | 'bodySha256'>,
): void {
  if (expectedRev === undefined) return
  if (typeof expectedRev !== 'string') {
    throw new Error('memory: expected_rev 必须为有效的非空修订令牌，请先查询最新 rev 后重试。')
  }
  const expected = expectedRev.trim()
  const serialRev = target.serialNo !== undefined && Number.isSafeInteger(target.serialNo) && target.serialNo >= 0
    ? String(target.serialNo)
    : undefined
  const bodySha = target.bodySha256?.trim()
  const matched = expected.length > 0 && (
    (serialRev !== undefined && expected === serialRev)
    || (bodySha !== undefined && bodySha.length > 0 && expected === bodySha)
  )
  if (!matched) {
    const actualRev = serialRev ?? (bodySha !== undefined && bodySha.length > 0 ? bodySha : 'unknown')
    throw new Error(
      `memory: 更正版本校验失败（expected_rev=${expected || '<empty>'}，当前 rev=${actualRev}，id=${target.id}）。`
      + '下一步建议：该记忆可能已变更，请先重新调用 avenlo_memory_search 核对最新内容与 rev 后再执行 avenlo_memory_correct。',
    )
  }
}
