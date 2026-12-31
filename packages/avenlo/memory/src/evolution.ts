/** 主回合内的确定性范围、敏感内容与演化规则；不调用模型。 */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { MemoryDocument } from './durable.ts'
import { defaultScopeKind } from './confirmation-policy.ts'
import { pickDefined } from './internal-helpers.ts'
export { defaultScopeKind, isExplicitPromiseText, isTemporaryMemory, needsSensitiveConfirmation } from './confirmation-policy.ts'
import type { MemoryScope, MemoryView, MemoryRecord, MemoryEvolution } from './types.ts'

/** 当前会话可见范围；省略视图的既有 Host 读取只允许全局事实。
 * @param scope - 由 Host 裁定的事实可见范围。
 * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
 * @returns 当前视图是否可用此范围。
 */
export function visible(scope: MemoryScope, view?: MemoryView): boolean {
  return scope.kind === 'global' || (view !== undefined && (scope.kind === 'session' ? scope.sessionId === view.sessionId : scope.workspaceId === view.workspaceId))
}
/**
 * 结合会话临时忽略清单判断单条记忆是否对当前视图可见。
 * @param record - 待校验可见性的记忆记录摘要。
 * @param view - 当前会话与忽略规则视图。
 * @returns 当前视图可见且未被临时忽略时返回 `true`。
 */
export function recordVisible(record: Pick<MemoryRecord, 'id' | 'scope'>, view?: MemoryView): boolean {
  if (view?.mutedIds?.has(record.id) === true) return false
  return visible(record.scope, view)
}
/** 稳定长期事实默认全局；临时/到期默认本会话，明确项目语境在已加入工作区时限工作区，未绑定工作区时留在本会话。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
 * @param expiresAt - 可选严格到期时间，提供时默认限本会话。
 * @returns 由临时、项目语境及长期默认规则裁定的范围。
 */
export function defaultScope(text: string, view: MemoryView, expiresAt?: string): MemoryScope {
  const kind = defaultScopeKind(text, expiresAt)
  if (kind === 'global') return { kind: 'global' }
  if (kind === 'session') return { kind: 'session', sessionId: view.sessionId }
  if (view.workspaceId === undefined) return { kind: 'session', sessionId: view.sessionId }
  return { kind: 'workspace', workspaceId: view.workspaceId }
}
/** 高危凭据在草稿与生效写入前都拒绝，不把确认当作泄露许可。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 */
export function refuseSecrets(text: string): void {
  const normalized = text.normalize('NFKC')
  const secretRegex = new RegExp([
    String.raw`\b(?:gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,}`,
    String.raw`xox[baprs]-[a-z0-9-]{10,}|AIza[0-9a-z_-]{20,}|(?:sk|AKIA)[-_]?[a-z0-9_-]{12,})\b`,
    String.raw`eyJ[a-z0-9_-]{8,}\.eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]+)?|-----BEGIN [A-Z ]*PRIVATE KEY-----`,
    String.raw`[a-z][a-z0-9+.-]*:\/\/[^/\s:@]{1,64}:[^/\s@]{1,128}@[^\s]+`,
    String.raw`\bauthorization\s*:\s*bearer\s+[a-z0-9._~+/=-]{8,}`,
    String.raw`(?:身份证|证件号|银行卡|银行账号)[\s\S]{0,10}\d{6,}|\b\d{17}[\dx]\b|\b\d{16,19}\b`,
  ].join('|'), 'iu')
  let secret = secretRegex.test(normalized)
  // 标签后的说明不改变数据类型；赋值、空白值与紧邻的ASCII值分别识别。
  const credentialLabels = new RegExp(
    String.raw`api[ _-]?(?:key|secret)|(?:ssh[ _-]?)?private[ _-]?key|access[ _-]?key|(?:password|passphrase|token)\b`
    + String.raw`|pin(?=\b|\d)(?:\s*码)?|密钥|密码|口令|身份证(?:号)?|证件号|护照(?:号)?|银行卡(?:号)?|银行账号|卡号`, 'giu',
  )
  for (const match of normalized.matchAll(credentialLabels)) {
    const prefix = normalized.slice(0, match.index)
    const suffix = normalized.slice(match.index + match[0].length).replace(/^(?:\s*\([^()\r\n]{0,80}\)){0,3}/u, '')
    const assigned = /^\s*(?:是|为|[:=]|is\b|equals?\b)\s*\S/iu.test(suffix)
    const retentionAfter = /^\s*(?:记下来|记下|记住|保存|记录|保留)\s*[:=]?\s*\S/u.test(suffix)
    const concept = /^(?:学|管理|策略|规范|规则|安全|强度|长度|轮换|类型|系统|服务|办理|流程)(?![a-z0-9!@#$%^&*._+-])/iu.test(suffix)
      || (/^[a-z _-]+$/iu.test(match[0])
        && /^\s*(?:management|manager|policy|security|strength|length|rotation|type|system|service)\s*$/iu.test(suffix))
      || (/^token$/iu.test(match[0]) && /^(?:预算|budget\b)/iu.test(suffix.trimStart()))
    const spacedValue = /^\s+\S/u.test(suffix)
    const attachedValue = /^(?=[a-z0-9!@#$%^&*._+-]*[0-9!@#$%^&*._+-])[a-z0-9!@#$%^&*._+-]+/iu.test(suffix)
    const fieldReference = prefix.trim().length === 0 || /(?:我的|本人的|我们的|\bmy|\bour)\s*$/iu.test(prefix)
      || /(?:记住|保存|记下来|记下|记一下|记录|保留|remember|save)\s*(?:我的|本人的|我们的|my|our)?\s*$/iu.test(prefix)
    const topicContext = /(?:学习|研究|了解|讨论|解释|studying|study|learning|learn|research|discuss|explain)[^。；;,\n]{0,40}$/iu.test(prefix)
    // 明确保留凭据字段时不以值格式或说明括号是否可解析作为放行理由。
    if (assigned || retentionAfter || (!concept && (fieldReference || (!topicContext && (spacedValue || attachedValue))))) secret = true
  }
  const labeledIdentifier = new RegExp(
    String.raw`(?:身份证|证件号|护照(?:号)?|银行卡(?:号)?|银行账号|卡号)(?:\s*\([^()\r\n]{0,80}\)){0,3}`
    + String.raw`\s*(?:(?:是|为|[:=]|is\b)\s*)?([a-z0-9][a-z0-9\s-]{4,99})`, 'giu',
  )
  for (const match of normalized.matchAll(labeledIdentifier)) {
    if ((match[1]?.match(/\d/gu) ?? []).length >= 6) secret = true
  }
  if (secret) throw new Error('memory: 拒绝保存密钥、密码、证件或银行卡等敏感内容。')
}
const WS_RUN_RE = /\s+/gu
const TRAILING_PUNCT_RE = /[，。！？、；：,.!?;:]+$/u
const MAX_CANONICAL_FACT_CACHE = 2048
const canonicalFactCache = new Map<string, string>()

const USER_PREFIXES = ['用户', '我'] as const
const TEMPORAL_PREFIXES = ['其实', '本来', '现在', '目前', '当前', '已经', '最近', '平时', '平常', '以后', '从此', '还是'] as const
const PREF_TEMPORAL_PREFIXES = ['其实', '本来', '现在', '目前', '当前', '已经', '最近'] as const
const PREF_NEG_PREFIXES = ['不太', '并不', '不再', '不'] as const
const PREF_INTENSIFIERS = ['很', '挺', '非常', '超', '特别'] as const
const DISLIKE_INTENSIFIERS = ['很', '挺', '非常', '比较'] as const
const DISLIKE_VERBS = ['讨厌', '反感', '厌恶'] as const
const DIRECT_PREF_VERBS = ['忌口', '戒掉', '戒', '爱吃', '爱喝', '常喝', '常吃', '不吃', '不喝'] as const
const TRAILING_PARTICLES = new Set(['了', '啦', '呀', '哦', '呢', '吧', '嘛', '啊'])
const CLAUSE_PUNCT = new Set([',', '，', '。', '；', ';', ':', '：', '!', '?', '！', '？'])
const RESIDENCE_VERBS = ['居住在', '定居在', '生活在', '搬到了', '搬去了', '住在', '搬到', '搬去'] as const
const UPDATE_VERBS = ['改成', '换成', '改为', '改用', '换用', '切到', '是', '为'] as const
const LANG_SET_VERBS = ['主要使用', '主力用', '主要用', '改用', '换用', '切到'] as const
const LANG_SET_SUFFIXES = ['写代码', '开发', '编程'] as const
const EDITOR_MODS = ['常用', '主力', '主要'] as const
const EDITOR_NOUNS = ['编辑器', 'ide'] as const
const EDITOR_USE_VERBS = ['改成', '换成', '改为', '改用', '换用', '切到', '是', '为', '用'] as const
const EDITOR_ALT_PREFIXES = ['平时', '主要', '常用', '改用', '换用', '切到'] as const
const OCCUPATION_VERBS = ['是一名', '是个', '担任', '是', '做'] as const
const OCCUPATION_DOMAINS = ['全栈', '后端', '前端', '算法', '测试', '运维', '架构', '产品', '设计'] as const
const OCCUPATION_TITLES = ['工程师', '开发者', '程序员', '架构师', '产品经理', '设计师', '研究员', '学生'] as const
const PKG_SUBJECTS = ['项目', '前端', '后端', '团队', '仓库', '工作区'] as const
const PKG_MODS = ['统一', '默认', '主要', '改', '换'] as const
const PKG_VERBS = ['使用', '改用', '换用', '切到', '用'] as const
const PKG_TOOLS = ['pnpm', 'npm', 'yarn', 'bun', 'uv', 'poetry', 'pip', 'cargo', 'maven', 'gradle'] as const
const PKG_MGMT_VERBS = ['统一用', '改用', '换用', '是', '为', '用'] as const
const THEME_PREFIXES = ['默认', '平时', '界面', '外观'] as const
const THEME_VERBS = ['喜欢', '偏好', '使用', '切到', '改用', '用'] as const
const THEME_VALUES = ['深色', '浅色', '暗黑', '亮色', '夜间', 'dark', 'light'] as const
const THEME_SUFFIXES = ['模式', '主题', '外观'] as const
const REPLY_PREFIXES = ['默认', '以后', '回复', '交流', '回答'] as const
const REPLY_MODS = ['请', '都', '尽量'] as const
const REPLY_VERBS = ['使用', '用'] as const
const REPLY_LANGUAGES = ['简体中文', '繁体中文', 'chinese', 'english', '中文', '英文', '日语'] as const
const PLAN_DAYS = ['今天', '明天', '今晚', '本周', '这周', '下周', '本月', '这两天', '这几天'] as const
const PLAN_INTENTS = ['准备', '计划'] as const
const PLAN_NEG_TOKENS = ['不', '取消', '放弃'] as const
const PLAN_SEPARATORS = ['与', '和', '及', '、'] as const

function stripLeadingOnce(text: string, prefixes: readonly string[]): string {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return text
}

function stripLeadingRepeated(text: string, prefixes: readonly string[]): string {
  let rest = text
  while (true) {
    const next = stripLeadingOnce(rest, prefixes)
    if (next === rest) return rest
    rest = next
  }
}

function stripTrailingChars(text: string, chars: ReadonlySet<string>): string {
  let end = text.length
  while (end > 0 && chars.has(text[end - 1] ?? '')) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

function hasAnyChar(text: string, chars: ReadonlySet<string>): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (chars.has(text[i] ?? '')) return true
  }
  return false
}

function stripOptionalColon(text: string): string {
  return text.startsWith(':') || text.startsWith('：') ? text.slice(1) : text
}

function matchPrefix(text: string, prefixes: readonly string[]): string | undefined {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return undefined
}

function matchSuffix(text: string, suffixes: readonly string[]): string | undefined {
  for (const suffix of suffixes) {
    if (text.endsWith(suffix)) return text.slice(0, -suffix.length)
  }
  return undefined
}

function hasClauseFreeValue(text: string): boolean {
  return text.length > 0 && !hasAnyChar(text, CLAUSE_PUNCT)
}

function stripPreferenceVerb(value: string): string | undefined {
  const afterPrefTemporal = stripLeadingOnce(value, PREF_TEMPORAL_PREFIXES)
  const afterPrefNeg = stripLeadingOnce(afterPrefTemporal, PREF_NEG_PREFIXES)
  if (afterPrefNeg !== value && afterPrefNeg.startsWith('喜欢')) {
    const rest = afterPrefNeg.slice(2)
    return rest.length > 0 ? rest : undefined
  }
  const afterPrefInt = stripLeadingOnce(value, PREF_INTENSIFIERS)
  if (afterPrefInt.startsWith('喜欢')) {
    const rest = afterPrefInt.slice(2)
    return rest.length > 0 ? rest : undefined
  }
  const afterDislikeInt = stripLeadingOnce(value, DISLIKE_INTENSIFIERS)
  const afterDislike = matchPrefix(afterDislikeInt, DISLIKE_VERBS)
  if (afterDislike !== undefined) return afterDislike.length > 0 ? afterDislike : undefined
  const afterDirect = matchPrefix(value, DIRECT_PREF_VERBS)
  if (afterDirect !== undefined) return afterDirect.length > 0 ? afterDirect : undefined
  return undefined
}

function matchesLabeledUpdateSlot(
  text: string,
  verbs: readonly string[],
): boolean {
  const afterVerb = matchPrefix(text, verbs)
  if (afterVerb === undefined) return false
  return hasClauseFreeValue(stripOptionalColon(afterVerb))
}

function matchesNicknameSlot(raw: string, value: string): boolean {
  const rawAfter = stripLeadingOnce(raw, ['以后'])
  if (rawAfter.startsWith('叫我') && hasClauseFreeValue(rawAfter.slice(2))) return true
  return value.startsWith('叫我') && hasClauseFreeValue(value.slice(2))
}

function matchesPackageManagerSlot(value: string): boolean {
  const afterPkgSubj = stripLeadingOnce(value, PKG_SUBJECTS)
  const afterPkgMod = stripLeadingOnce(afterPkgSubj, PKG_MODS)
  const afterPkgVerb = stripLeadingOnce(afterPkgMod, PKG_VERBS)
  if (PKG_TOOLS.some(tool => afterPkgVerb.startsWith(tool))) return true
  for (const label of ['包管理器', '依赖管理'] as const) {
    const idx = value.indexOf(label)
    if (idx >= 0 && matchesLabeledUpdateSlot(value.slice(idx + label.length), PKG_MGMT_VERBS)) return true
  }
  return false
}

function matchesOccupationSlot(value: string): boolean {
  const occHead = stripLeadingOnce(value, ['目前', '当前', '现在'])
  const occLabel = stripLeadingOnce(occHead, ['的'])
  const afterOccLabel = matchPrefix(occLabel, ['职业', '岗位', '职位', '角色'])
  if (afterOccLabel !== undefined && matchesLabeledUpdateSlot(afterOccLabel, ['改成', '换成', '改为', '是', '为'])) return true
  const afterOccVerb = matchPrefix(occHead, OCCUPATION_VERBS)
  if (afterOccVerb === undefined) return false
  const roleBody = stripLeadingOnce(afterOccVerb, OCCUPATION_DOMAINS)
  return OCCUPATION_TITLES.some(title => title === roleBody)
}

/** 稳定的有限文字匹配，不声称理解任意语义改写。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @returns 保留C++等有效标识差异的文字比较值。
 */
export function literal(text: string): string { return text.normalize('NFKC').toLocaleLowerCase().replace(WS_RUN_RE, '').replace(TRAILING_PUNCT_RE, '') }
/** 完整事实的有限同义规范化，不删除标识符或否定词。
 * @param text - 待比较的完整事实。
 * @returns 仅统一用户/我和喜欢/偏好后的完整值。
 */
export function canonicalFact(text: string): string {
  const cached = canonicalFactCache.get(text)
  if (cached !== undefined) return cached
  const stripped = stripLeadingOnce(literal(text), USER_PREFIXES)
  const built = stripped.startsWith('不偏好')
    ? `不喜欢${stripped.slice(3)}`
    : stripped.startsWith('偏好')
      ? `喜欢${stripped.slice(2)}`
      : stripped
  if (canonicalFactCache.size >= MAX_CANONICAL_FACT_CACHE) {
    const oldest = canonicalFactCache.keys().next().value
    if (oldest !== undefined) canonicalFactCache.delete(oldest)
  }
  canonicalFactCache.set(text, built)
  return built
}
function factSlot(text: string): string | undefined {
  const raw = canonicalFact(text)
  const value = stripTrailingChars(stripLeadingRepeated(raw, TEMPORAL_PREFIXES), TRAILING_PARTICLES)
  if (matchesNicknameSlot(raw, value)) return 'nickname'
  const rawTarget = stripPreferenceVerb(value)?.trim()
  if (rawTarget !== undefined && rawTarget.length > 0 && !hasAnyChar(rawTarget, CLAUSE_PUNCT)) {
    const target = stripLeadingOnce(rawTarget, ['吃', '喝'])
    return `preference:${target.length > 0 ? target : rawTarget}`
  }
  const normalizedLiteral = stripTrailingChars(literal(text), TRAILING_PARTICLES)
  const resBody = stripLeadingOnce(stripLeadingOnce(normalizedLiteral, USER_PREFIXES), PREF_TEMPORAL_PREFIXES)
  const resTarget = matchPrefix(resBody, RESIDENCE_VERBS)
  if (resTarget !== undefined && hasClauseFreeValue(resTarget)) return 'residence'

  const afterDe = stripLeadingOnce(value, ['的'])
  const langLabel = stripLeadingOnce(stripLeadingOnce(afterDe, ['主力', '主要', '常用']), ['编程'])
  if (langLabel.startsWith('语言') && matchesLabeledUpdateSlot(langLabel.slice(2), UPDATE_VERBS)) return 'primary-language'
  const langAltVerb = matchPrefix(stripLeadingOnce(value, ['目前', '当前', '现在', '平时', '已经']), LANG_SET_VERBS)
  if (langAltVerb !== undefined) {
    const langMid = matchSuffix(langAltVerb, LANG_SET_SUFFIXES)
    if (langMid !== undefined && hasClauseFreeValue(langMid)) return 'primary-language'
  }

  const editorLabel = stripLeadingOnce(afterDe, EDITOR_MODS)
  const afterEditorNoun = matchPrefix(editorLabel, EDITOR_NOUNS)
  if (afterEditorNoun !== undefined && matchesLabeledUpdateSlot(afterEditorNoun, EDITOR_USE_VERBS)) return 'editor'
  const afterEditorAlt = matchPrefix(value, EDITOR_ALT_PREFIXES)
  if (afterEditorAlt !== undefined) {
    const editorMid = matchSuffix(stripLeadingOnce(afterEditorAlt, ['使用', '用']), EDITOR_NOUNS)
    if (editorMid !== undefined && hasClauseFreeValue(editorMid)) return 'editor'
  }

  const tzLabel = stripLeadingOnce(afterDe, ['所在'])
  if (tzLabel.startsWith('时区') && matchesLabeledUpdateSlot(tzLabel.slice(2), ['改成', '换成', '改为', '切到', '是', '为', '在'])) return 'timezone'
  const schedLabel = stripLeadingOnce(afterDe, ['平时', '日常'])
  if (schedLabel.startsWith('作息') && matchesLabeledUpdateSlot(schedLabel.slice(2), ['改成', '换成', '改为', '是', '为'])) return 'schedule'
  if (matchesOccupationSlot(value)) return 'occupation'
  if (matchesPackageManagerSlot(value)) return 'package-manager'

  const themeBody = stripLeadingOnce(stripLeadingOnce(value, THEME_PREFIXES), THEME_VERBS)
  const themeVal = matchPrefix(themeBody, THEME_VALUES)
  if (themeVal !== undefined && (themeVal.length === 0 || THEME_SUFFIXES.some(suffix => suffix === themeVal))) return 'ui-theme'

  const replyBody = stripLeadingOnce(stripLeadingOnce(value, REPLY_PREFIXES), REPLY_MODS)
  const replyAfterVerb = matchPrefix(replyBody, REPLY_VERBS)
  if (replyAfterVerb !== undefined && REPLY_LANGUAGES.some(lang => replyAfterVerb.startsWith(lang))) return 'reply-language'
  return undefined
}
function planParts(text: string): { key: string; items: string[] } | undefined {
  const canonical = canonicalFact(text)
  const day = PLAN_DAYS.find(item => canonical.startsWith(item))
  if (day === undefined) return undefined
  const afterDay = canonical.slice(day.length)
  const intent = PLAN_INTENTS.find(item => afterDay.startsWith(item))
  if (intent === undefined) return undefined
  const details = afterDay.slice(intent.length)
  if (details.length === 0 || hasAnyChar(details, new Set(['。', '；', ';', '！', '？', '!', '?']))) return undefined
  if (PLAN_NEG_TOKENS.some(token => details.includes(token))) return undefined
  const items: string[] = []
  let start = 0
  for (let i = 0; i < details.length; i += 1) {
    if (PLAN_SEPARATORS.includes(details[i] as (typeof PLAN_SEPARATORS)[number])) {
      items.push(details.slice(start, i))
      start = i + 1
    }
  }
  items.push(details.slice(start))
  if (items.some(item => item.length === 0)) return undefined
  return { key: `${day}:${intent}`, items: [...new Set(items)] }
}
/** 只有新原文明列同一时间、同一行动的完整任务集合时才合并旧计划。
 * @param text - 新的完整计划，不能凭相似词自动补写未说出的内容。
 * @param record - 仍有效的候选旧计划。
 * @returns 新计划是否明确包含旧计划的全部任务。
 */
export function includesPlan(text: string, record: MemoryRecord): boolean {
  const next = planParts(text)
  if (next === undefined || next.items.length <= 1) return false
  const old = planParts(record.text)
  return old !== undefined && next.key === old.key && old.items.every(item => next.items.includes(item))
}
/** 自动关联有限的称呼、同对象偏好与明确的当前住所。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @param record - 用于比较内容版本的事实副本。
 * @returns 是否属于有限支持的同一事实对象；不作通用语义判断。
 */
export function sameFact(text: string, record: Pick<MemoryRecord, 'text'>): boolean {
  const first = factSlot(text)
  if (first === undefined) return false
  return first === factSlot(record.text)
}
/** 提交演化与事实同用一份文档。
 * @param document - 本次尚未提交的长期文档副本。
 * @param kind - 本次演化种类。
 * @param before - 本次变更前受影响的完整事实闭包。
 * @param after - 本次新建的事实版本。
 * @param summary - 用户可见的有界变更说明。
 * @param undoOf - 被本次撤销指向的演化身份。
 * @returns 已加到同一待提交文档的审计记录。
 */
export function audit(document: MemoryDocument, kind: MemoryEvolution['kind'], before: readonly MemoryRecord[], after: readonly MemoryRecord[], summary: string, undoOf?: string): MemoryEvolution {
  const oldIds = before.map(row => row.id)
  const oldIdSet = new Set(oldIds)
  const guards: MemoryRecord[] = []
  for (const row of document.records) {
    if (oldIdSet.has(row.id)) guards.push(structuredClone(row))
  }
  const entry: MemoryEvolution = {
    id: randomUUID(),
    at: new Date(Date.now()).toISOString(),
    kind,
    oldIds,
    newIds: after.map(row => row.id),
    summary: summary.slice(0, 1024),
    before: before.map(row => structuredClone(row)),
    guards,
    ...pickDefined({ undoOf }),
  }
  document.evolutions.push(entry)
  return entry
}
/** 使用统计与复用晋升状态不算内容冲突；scope、正文、失效状态和来源必须未变。
 * @param record - 用于比较内容版本的事实副本。
 * @returns 剔除使用统计与自动复用晋升状态、保留内容与失效字段的比较副本。
 */
export function contentRevision(
  record: MemoryRecord,
): Omit<MemoryRecord, 'lastUsedAt' | 'useCount' | 'reuseCount' | 'tier' | 'sourceIds'> {
  const { lastUsedAt: _last, useCount: _count, reuseCount: _reuse, tier: _tier, sourceIds: _sources, ...content } = record
  return content
}
