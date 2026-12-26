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
  if (view?.lens === 'incognito') return false
  if (view?.lens === 'workspace') {
    return scope.kind === 'session'
      ? scope.sessionId === view.sessionId
      : scope.kind === 'workspace' && scope.workspaceId === view.workspaceId
  }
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
const FACT_PREFERENCE_RE = new RegExp([
  String.raw`^(?:(?:(?:其实|本来|现在|目前|当前|已经|最近)?(?:不|不太|并不|不再)|很|挺|非常|超|特别)?喜欢|`,
  String.raw`(?:很|挺|非常|比较)?(?:讨厌|反感|厌恶)|忌口|戒掉|戒|爱吃|爱喝|常喝|常吃|不吃|不喝)(.+)$`,
].join(''), 'u')
const MAX_CANONICAL_FACT_CACHE = 2048
const canonicalFactCache = new Map<string, string>()

/** 稳定的有限文字匹配，不声称理解任意语义改写。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @returns 保留C++等有效标识差异的文字比较值。
 */
export function literal(text: string): string { return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '').replace(/[，。！？、；：,.!?;:]+$/u, '') }
/** 完整事实的有限同义规范化，不删除标识符或否定词。
 * @param text - 待比较的完整事实。
 * @returns 仅统一用户/我和喜欢/偏好后的完整值。
 */
export function canonicalFact(text: string): string {
  const cached = canonicalFactCache.get(text)
  if (cached !== undefined) return cached
  const built = literal(text).replace(/^(?:用户|我)/u, '').replace(/^不偏好/u, '不喜欢').replace(/^偏好/u, '喜欢')
  if (canonicalFactCache.size >= MAX_CANONICAL_FACT_CACHE) {
    const oldest = canonicalFactCache.keys().next().value
    if (oldest !== undefined) canonicalFactCache.delete(oldest)
  }
  canonicalFactCache.set(text, built)
  return built
}
function factSlot(text: string): string | undefined {
  const raw = canonicalFact(text)
  const value = raw
    .replace(/^(?:其实|本来|现在|目前|当前|已经|最近|平时|平常|以后|从此|还是)+/u, '')
    .replace(/[了啦呀哦呢吧嘛啊]+$/u, '')
  if (/^(?:以后)?叫我[^,，。；;:：!?！？]+$/u.test(raw) || /^叫我[^,，。；;:：!?！？]+$/u.test(value)) return 'nickname'
  const preference = FACT_PREFERENCE_RE.exec(value)
  if (preference?.[1] !== undefined) {
    const rawTarget = preference[1].trim()
    if (rawTarget.length > 0 && !/[,，。；;:：!?！？]/u.test(rawTarget)) {
      const target = rawTarget.replace(/^(?:吃|喝)/u, '')
      return `preference:${target.length > 0 ? target : rawTarget}`
    }
  }
  const normalizedLiteral = literal(text).replace(/[了啦呀哦呢吧嘛啊]+$/u, '')
  if (/^(?:用户|我)?(?:其实|本来|现在|目前|当前|已经|最近)?(?:住在|居住在|定居在|生活在|搬到(?:了)?|搬去(?:了)?)[^,，。；;:：!?！？]+$/u.test(normalizedLiteral)) return 'residence'
  if (/^(?:的)?(?:主力|主要|常用)?(?:编程)?语言(?:是|为|改成|换成|改为|改用|换用|切到)[:：]?[^,，。；;:：!?！？]+$/u.test(value)
    || /^(?:目前|当前|现在|平时|已经)?(?:主要使用|主力用|主要用|改用|换用|切到)[^,，。；;:：!?！？]+(?:写代码|开发|编程)$/u.test(value)) {
    return 'primary-language'
  }
  if (/^(?:的)?(?:常用|主力|主要)?(?:编辑器|ide)(?:是|为|用|改成|换成|改为|改用|换用|切到)[:：]?[^,，。；;:：!?！？]+$/iu.test(value)
    || /^(?:平时|主要|常用|改用|换用|切到)(?:用|使用)?[^,，。；;:：!?！？]+(?:编辑器|ide)$/iu.test(value)) {
    return 'editor'
  }
  if (/^(?:的)?(?:所在)?时区(?:是|为|在|改成|换成|改为|切到)[:：]?[^,，。；;:：!?！？]+$/u.test(value)) return 'timezone'
  if (/^(?:的)?(?:平时|日常)?作息(?:是|为|改成|换成|改为)[:：]?[^,，。；;:：!?！？]+$/u.test(value)) return 'schedule'
  if (/^(?:目前|当前|现在)?(?:的)?(?:职业|岗位|职位|角色)(?:是|为|改成|换成|改为)[:：]?[^,，。；;:：!?！？]+$/u.test(value)
    || /^(?:目前|当前|现在)?(?:是一名|是个|是|做|担任)(?:全栈|后端|前端|算法|测试|运维|架构|产品|设计)?(?:工程师|开发者|程序员|架构师|产品经理|设计师|研究员|学生)$/u.test(value)) {
    return 'occupation'
  }
  if (/^(?:项目|前端|后端|团队|仓库|工作区)?(?:统一|默认|主要|改|换)?(?:使用|用|改用|换用|切到)?(?:pnpm|npm|yarn|bun|uv|poetry|pip|cargo|maven|gradle)/iu.test(value)
    || /(?:包管理器|依赖管理)(?:是|为|用|改用|换用|统一用)[:：]?[^,，。；;:：!?！？]+$/iu.test(value)) {
    return 'package-manager'
  }
  if (/^(?:默认|平时|界面|外观)?(?:喜欢|偏好|使用|用|切到|改用)?(?:深色|浅色|暗黑|亮色|夜间|dark|light)(?:模式|主题|外观)?$/iu.test(value)) {
    return 'ui-theme'
  }
  if (/^(?:默认|以后|回复|交流|回答)(?:请|都|尽量)?(?:用|使用)(?:中文|英文|简体中文|繁体中文|日语|chinese|english)/iu.test(value)) {
    return 'reply-language'
  }
  return undefined
}
function planParts(text: string): { key: string; items: string[] } | undefined {
  const match = /^(今天|明天|今晚|本周|这周|下周|本月|这两天|这几天)(准备|计划)([^。；;！？!?]+)$/u.exec(canonicalFact(text))
  const [, day, intent, details] = match ?? []
  if (day === undefined || intent === undefined || details === undefined || /不|取消|放弃/u.test(details)) return undefined
  const items = details.split(/与|和|及|、/u)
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
