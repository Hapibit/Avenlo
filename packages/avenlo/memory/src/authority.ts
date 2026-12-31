/** 原始消息证据与极性/实体锚定规则；防止无依据改写或极性反转写错长期记忆。 */
import type { MemoryRecord } from './types.ts'
import { includesPlan, literal, refuseSecrets, sameFact } from './evolution.ts'
import { sliceSafeUtf16 } from './internal-helpers.ts'
import {
  GENERIC_REPLACEMENT_STOP_UNITS, hasMeaningfulUnslottedOverlap, inferReplacementSlots,
  PROTECTED_HEALTH_SAFETY_GLOBAL_RE, PROTECTED_HEALTH_SAFETY_RE,
} from './authority-replacement-guards.ts'

import {
  CODE_FENCE_RE, COMMA_SPLIT_RE, containsTechnicalAnchor, contentUnits,
  ENGLISH_PROSE_TOKEN_RE, ENGLISH_STOP_WORDS, extractSpecificHealthTerms, extractTechnicalAnchors,
  hasAnyBoundedLowerWord, hasAnyChar, hasBoundedLowerWord, hasBoundedWordCaseSensitive,
  hasChineseSubjectVerb, hasDeniedWritePhrase, hasExplicitCorrectionIntent, hasForeignInstructionWords,
  hasPageOrPathMarker, hasQuestionMark, hasQuotedSpeech, includesAny,
  isDeniedWriteLine, isForgetLatestCommand, isHypotheticalOrQuestionClause, isLeadingHypothetical,
  LINE_SPLIT_RE, MAJOR_SPLIT_RE, negationCount, normalizeParaphrase, removeLongestLiterals,
  SENTENCE_SPLIT_RE, SNIPPET_SPLIT_RE, stripForgetCommandPrefix, stripLeadingChars,
  stripLeadingOnce, stripNonAssertionFormatting, stripTrailingChars, WS_RUN_RE,
} from './authority-text-helpers.ts'

const HAS_HAN_RE = /[\u4E00-\u9FFF]/u
const HAS_HAN_GLOBAL_RE = /[\u4E00-\u9FFF]/gu
const HAS_LATIN_WORD_RE = /[A-Za-z]{2,}/u
const HAS_LATIN_WORD_GLOBAL_RE = /[A-Za-z]{2,}/gu
const REPLACEMENT_CLAUSE_RE = /^(?:请)?(?:把)?(.+?)(?:更正为|改成|改为|纠正为)(.+?)[。.!！]*$/u
const MERGE_CLAUSE_RE = /^(?:请)?合并(.+?)(?:为|成|=>|：)(.+?)[。.!！]*$/u

/** 明确的保存否定优先于任何肯定或模型说明。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 */
export function refuseDeniedWrite(text: string): void {
  if (hasDeniedWritePhrase(text) || text.split(LINE_SPLIT_RE).some(isDeniedWriteLine)) {
    throw new Error('memory: 用户要求取消或不要记，未写入任何草稿或事实。下一步建议：尊重用户意愿，停止本次记忆写入并直接回复用户，勿再次重试。')
  }
}

const TOPIC_PREFIX_VERBS = ['记住', '记一下', '记下', '保存', '更正为', '更正', 'remember', 'save'] as const

function topic(text: string): string {
  let out = literal(text)
  if (out.startsWith('请')) out = out.slice(1)
  if (out.startsWith('帮我')) out = out.slice(2)
  out = stripLeadingOnce(out, TOPIC_PREFIX_VERBS)
  out = stripLeadingChars(out, '，,:：、')
  out = stripLeadingOnce(out, ['用户', '我'])
  return out.replaceAll('偏好', '喜欢')
}

const MIN_CONTENT_UNIT_COVERAGE = 0.6

function splitClauseParts(value: string): string[] {
  return value.split(SENTENCE_SPLIT_RE).flatMap(part => part.split(COMMA_SPLIT_RE)).map(part => part.trim()).filter(Boolean)
}

function clauseSupportsFact(clause: string, proposed: string): boolean {
  if (isHypotheticalOrQuestionClause(clause)) return false
  // 先剥离代码块/引号，杜绝行内代码或引语走快速匹配通道，并过滤未闭合问句或引用。
  const stripped = stripNonAssertionFormatting(clause).trim()
  if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) return false

  // 当双方均含多个并列分句时，逐句对齐极性与锚点，防止整体否定计数恰好相等时的极性互换。
  const strippedSubclauses = stripped.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)
  const proposedSubclauses = proposed.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)
  if (strippedSubclauses.length >= 2 && proposedSubclauses.length >= 2) {
    return proposedSubclauses.every(propPart =>
      strippedSubclauses.some(srcPart => clauseSupportsFact(srcPart, propPart)))
  }

  const cleanClauseTopic = topic(stripped)
  const factTopic = topic(proposed)
  if (factTopic.length === 0) return false
  if (cleanClauseTopic === factTopic && negationCount(stripped) === negationCount(proposed)) return true

  if (negationCount(stripped) !== negationCount(proposed)) return false

  if (hasForeignInstructionWords(proposed) && !hasForeignInstructionWords(stripped)) return false
  const strippedLower = stripped.normalize('NFKC').toLowerCase()
  const allowPlainEnglish = !HAS_HAN_RE.test(proposed) && HAS_LATIN_WORD_RE.test(stripped)
  for (const anchor of extractTechnicalAnchors(proposed, allowPlainEnglish)) {
    if (!containsTechnicalAnchor(strippedLower, anchor)) return false
  }

  const normSource = normalizeParaphrase(stripped)
  const normProposed = normalizeParaphrase(proposed)
  if (normProposed.length >= 2 && normSource === normProposed) return true

  const sourceUnits = new Set(contentUnits(stripped))
  const factUnits = contentUnits(proposed)
  if (factUnits.length === 0) return false
  let hits = 0
  for (const unit of factUnits) {
    if (sourceUnits.has(unit)) hits++
  }
  return hits / factUnits.length >= MIN_CONTENT_UNIT_COVERAGE && hits >= Math.min(2, factUnits.length)
}

/** 正文必须可由原话直接定位；支持剥离围栏代码块/引号、硬极性守卫与实体锚定后的同义压缩，拒接编造或极性反转。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param proposed - 本次拟保存的新正文。
 * @returns 仅当存在同极性、零陌生实体且内容覆盖达标的源分句支持拟保存正文时为 true。
 */
export function matchesWrite(original: string, proposed: string): boolean {
  const withoutFences = original.replace(CODE_FENCE_RE, '\n')
  if (topic(proposed).length === 0) return false
  const majorSegments = withoutFences.split(MAJOR_SPLIT_RE).filter(segment => segment.trim().length > 0)
  for (const segment of majorSegments) {
    if (isHypotheticalOrQuestionClause(segment)) continue
    if (clauseSupportsFact(segment, proposed)) return true
    for (const subClause of segment.split(COMMA_SPLIT_RE)) {
      if (clauseSupportsFact(subClause, proposed)) return true
    }
  }
  return false
}

/** 新称呼可明确覆盖同类称呼；其他更正必须在原话中同时指明旧值和新值且通过极性与实体锚定。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param proposed - 本次拟保存的新正文。
 * @param old - 仍有效且可见的旧事实。
 * @returns 仅同时支持旧对象与新正文时为 true。
 */
export function matchesReplacement(original: string, proposed: string, old: MemoryRecord): boolean {
  if (hasForeignInstructionWords(proposed)) return false
  const withoutFences = original.replace(CODE_FENCE_RE, '\n')
  if (hasForeignInstructionWords(withoutFences) || isHypotheticalOrQuestionClause(withoutFences)) return false
  const stripped = stripNonAssertionFormatting(withoutFences).trim()
  if (stripped.length === 0 || hasForeignInstructionWords(stripped) || isHypotheticalOrQuestionClause(stripped)) return false
  if (sameFact(proposed, old) && matchesWrite(original, proposed)) return true
  const match = REPLACEMENT_CLAUSE_RE.exec(stripped)
  const [, previous, next] = match ?? []
  if (previous === undefined || next === undefined) return false
  if (hasForeignInstructionWords(previous) || isHypotheticalOrQuestionClause(previous)) return false
  if (hasForeignInstructionWords(next) || isHypotheticalOrQuestionClause(next)) return false
  if (topic(previous) === topic(old.text) && topic(next) === topic(proposed)
    && negationCount(previous) === negationCount(old.text) && negationCount(next) === negationCount(proposed)) {
    return true
  }
  return clauseSupportsFact(previous, old.text) && clauseSupportsFact(next, proposed)
}

const QUOTE_OR_QUESTION_CHARS = '?？`“”「」『』'
const MERGE_BLOCK_PHRASES = ['如果', '假如', '他说', '她说', '引用', '是什么意思', 'what does'] as const
const MERGE_CONNECTORS = ['以及', '还有', '和', '与', '、', '，', ','] as const
const FORGET_BLOCK_PHRASES = [
  '不要忘', '别忘', '不能忘', '我忘记了', '我忘了', '不许忘', '保留', '别删', '不要删', '不删除', '除了', '但是', '不过',
] as const
const FORGET_CONNECTORS = ['的记忆', '以及', '还有', '这条', '那条', '和'] as const
const CLAIM_DELIMITERS = ',，。；;:：!?！？ \t\r\n'

function isOnlyTokens(text: string, tokens: readonly string[]): boolean {
  let pos = 0
  while (pos < text.length) {
    const matched = tokens.find(token => text.startsWith(token, pos))
    if (matched === undefined) return false
    pos += matched.length
  }
  return true
}

function extractClaimValue(text: string, minLen: number, maxLen: number, matcher: (s: string) => string | undefined): string | undefined {
  const value = matcher(text)
  if (value === undefined || value.length < minLen || value.length > maxLen) return undefined
  return hasAnyChar(value, CLAIM_DELIMITERS) ? undefined : value
}

function extractNicknameClaim(normalizedProposed: string): string | undefined {
  return extractClaimValue(normalizedProposed, 1, 20, (s) => {
    const rest = stripLeadingOnce(s, ['以后'])
    if (rest.startsWith('叫我')) return rest.slice(2)
    if (rest.startsWith('称呼我')) return rest.slice(3)
    return undefined
  }) ?? extractClaimValue(normalizedProposed, 1, 20, (s) => {
    const afterSubj = stripLeadingOnce(s, ['用户', '我'])
    if (afterSubj === s) return undefined
    const afterDe = stripLeadingOnce(afterSubj, ['的'])
    const label = ['名字', '姓名', '昵称', '称呼'].find(item => afterDe.startsWith(item))
    if (label === undefined) return undefined
    const afterLabel = afterDe.slice(label.length)
    const verb = ['是', '为', '叫'].find(item => afterLabel.startsWith(item))
    return verb === undefined ? undefined : afterLabel.slice(verb.length)
  })
}

function extractResidenceClaim(normalizedProposed: string): string | undefined {
  return extractClaimValue(normalizedProposed, 2, 20, (s) => {
    const afterSubj = stripLeadingOnce(s, ['用户', '我'])
    const afterTemp = stripLeadingOnce(afterSubj, ['目前', '当前', '现在'])
    const verb = ['居住在', '定居在', '搬到了', '住在', '搬到'].find(item => afterTemp.startsWith(item))
    return verb === undefined ? undefined : afterTemp.slice(verb.length)
  })
}

function hasMergeOrForgetGuardBlock(original: string): boolean {
  if (hasAnyChar(original, QUOTE_OR_QUESTION_CHARS)) return true
  const lower = original.toLowerCase()
  return includesAny(lower, MERGE_BLOCK_PHRASES) || hasBoundedLowerWord(lower, 'if')
}

/** 合并必须支持完整新正文，并明确关联所有旧对象。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param proposed - 本次拟保存的新正文。
 * @param records - 本次明确操作的完整对象集合。
 * @returns 仅完整匹配目标集合及合并正文时为true。
 */
export function matchesMerge(original: string, proposed: string, records: readonly MemoryRecord[]): boolean {
  if (hasMergeOrForgetGuardBlock(original)) return false
  if (records.length < 2) return false
  if (matchesWrite(original, proposed) && records.every(record => includesPlan(proposed, record))) return true
  const match = MERGE_CLAUSE_RE.exec(original.trim())
  const [, previous, next] = match ?? []
  if (previous === undefined || next === undefined || topic(next) !== topic(proposed)) return false
  let remaining = literal(previous)
  for (const record of records) {
    const text = literal(record.text)
    if (!remaining.includes(text)) return false
    remaining = remaining.replace(text, '')
  }
  return isOnlyTokens(remaining, MERGE_CONNECTORS)
}

const QUESTION_PARTICLES = ['吗', '呢', '么', '嘛'] as const

/**
 * 判断单段文本在剥离代码块与引语后是否包含可摘录的非假言、非疑问断言分句。
 * @param text - 待本地快速筛查的原文本。
 * @returns 剥离代码/引号与问句后清洗出的首条断言短句；若全为假言/问句/注入指令则返回空串。
 */
export function extractAssertionSnippet(text: string): string {
  if (hasForeignInstructionWords(text)) return ''
  const withoutFences = text.replace(CODE_FENCE_RE, '\n')
  const segments = withoutFences.split(SNIPPET_SPLIT_RE).map(item => item.trim()).filter(Boolean)
  const kept: string[] = []
  for (const segment of segments) {
    if (!isHypotheticalOrQuestionClause(segment)) {
      const stripped = stripNonAssertionFormatting(segment).replace(WS_RUN_RE, ' ').trim()
      if (stripped.length >= 3 && !isHypotheticalOrQuestionClause(stripped)) {
        kept.push(stripped)
      }
    } else if (hasQuestionMark(segment) && !isLeadingHypothetical(segment)) {
      const subClauses = segment.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)
      if (subClauses.length > 1 && !hasQuotedSpeech(subClauses[0] ?? '')) {
        const declarativeParts: string[] = []
        for (const sub of subClauses) {
          if (isHypotheticalOrQuestionClause(sub) || QUESTION_PARTICLES.some(p => sub.endsWith(p))) continue
          const stripped = stripNonAssertionFormatting(sub).replace(WS_RUN_RE, ' ').trim()
          if (stripped.length >= 3 && !isHypotheticalOrQuestionClause(stripped) && !QUESTION_PARTICLES.some(p => stripped.endsWith(p))) {
            declarativeParts.push(stripped)
          }
        }
        if (declarativeParts.length > 0) kept.push(declarativeParts.join('，'))
      }
    }
    if (kept.length >= 3) break
  }
  return sliceSafeUtf16(kept.join('；'), 240)
}

/**
 * 跨多轮原话安全校验：聚合多轮真实用户原话校验极性不反转、技术实体零编造与密钥拒止，若任意一轮原话含拒绝记忆指令则一票否决。
 * @param sourceTexts - 按时间序排列的多轮已核验用户原话列表。
 * @param proposed - 单次巩固提取出的候选记忆正文。
 * @returns 仅当无拒绝指令、无凭据泄露、无新增技术实体、极性一致且实词覆盖达标时返回 true。
 */
export function matchesMultiTurnWrite(sourceTexts: readonly string[], proposed: string): boolean {
  if (sourceTexts.length === 0 || topic(proposed).length === 0) return false
  try {
    refuseSecrets(proposed)
    for (const sourceText of sourceTexts) {
      refuseSecrets(sourceText)
      refuseDeniedWrite(sourceText)
    }
  } catch (deniedOrSecret: unknown) {
    // 任一源消息触发密钥阻断或“别记/取消记忆”指令即一票否决；非策略异常继续上抛。
    if (!(deniedOrSecret instanceof Error) || !deniedOrSecret.message.startsWith('memory:')) throw deniedOrSecret
    return false
  }

  const assertionClauses: string[] = []
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(CODE_FENCE_RE, '\n')
    for (const segment of withoutFences.split(MAJOR_SPLIT_RE)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      for (const sub of stripped.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)) {
        if (!isHypotheticalOrQuestionClause(sub)) assertionClauses.push(sub)
      }
    }
  }
  if (assertionClauses.length === 0) return false

  if (hasForeignInstructionWords(proposed)) {
    return false
  }

  const combinedLower = assertionClauses.map(clause => clause.normalize('NFKC').toLowerCase()).join(' ')
  // 允许项目/公式事实引用用户原话代码块或行内公式中的技术锚点，但代码块本身不作为普通断言句放行。
  const rawAnchorLower = sourceTexts.map(text => text.normalize('NFKC').toLowerCase()).join(' ')
  const allowPlainEnglish = !HAS_HAN_RE.test(proposed) && HAS_LATIN_WORD_RE.test(rawAnchorLower)
  for (const anchor of extractTechnicalAnchors(proposed, allowPlainEnglish)) {
    if (!containsTechnicalAnchor(combinedLower, anchor) && !containsTechnicalAnchor(rawAnchorLower, anchor)) return false
  }
  const normalizedProposed = proposed.normalize('NFKC').trim()
  const nicknameClaim = extractNicknameClaim(normalizedProposed)
  if (nicknameClaim !== undefined && !combinedLower.includes(nicknameClaim.toLowerCase())) {
    return false
  }
  const residenceClaim = extractResidenceClaim(normalizedProposed)
  if (residenceClaim !== undefined && !combinedLower.includes(residenceClaim.toLowerCase())) {
    return false
  }

  const clauseEntries = assertionClauses.map(clause => ({
    clause,
    negations: negationCount(clause),
    units: new Set(contentUnits(clause)),
  }))

  const proposedParts = splitClauseParts(proposed)
  if (proposedParts.length === 0) return false
  for (const part of proposedParts) {
    const partUnits = contentUnits(part)
    if (partUnits.length === 0) return false
    const partNegations = negationCount(part)
    const overlapping = clauseEntries
      .map(entry => ({
        ...entry,
        overlap: partUnits.reduce((sum, unit) => sum + (entry.units.has(unit) ? 1 : 0), 0),
      }))
      .filter(entry => entry.overlap > 0)
    if (overlapping.length === 0) return false
    // 取与该分句主题重叠度最高（同分取更晚轮次，反映用户后续更正）的源分句核验否定极性，防止肯定/否定反转。
    let best = overlapping[0]
    for (const candidate of overlapping) {
      if (best === undefined || candidate.overlap >= best.overlap) {
        best = candidate
      }
    }
    if (best === undefined) return false
    if ((best.negations > 0) !== (partNegations > 0) || (best.negations % 2) !== (partNegations % 2)) return false
    if (partNegations > 0 && best.negations !== partNegations) {
      const totalSupportingNegations = overlapping.reduce((sum, item) => sum + item.negations, 0)
      if (totalSupportingNegations < partNegations) return false
    }
  }

  const allSourceUnits = new Set(clauseEntries.flatMap(entry => [...entry.units]))
  const factUnits = contentUnits(proposed)
  if (factUnits.length === 0) return false
  let hits = 0
  for (const unit of factUnits) {
    if (allSourceUnits.has(unit)) hits += 1
  }
  return hits / factUnits.length >= MIN_CONTENT_UNIT_COVERAGE && hits >= Math.min(2, factUnits.length)
}

/**
 * 硬安全门禁（保留全部红线但不强制 2-gram 字面重合度或固定更正句式）：
 * 拒止敏感密钥、拒止拒绝指令、拒止假言/问句、拒止陌生注入词、拒止编造未知技术实体，并阻断同主题极性反转；
 * 允许合理的跨语种总结、自然语义归纳与自然更正。
 * @param sourceTexts - 经 Session 校验的一条或多条真实用户原话。
 * @param proposed - 拟写入或更正的记忆正文。
 * @returns 满足全部硬安全门禁时返回 `true`。
 */
export function passesSemanticSafetyGate(sourceTexts: readonly string[], proposed: string): boolean {
  if (sourceTexts.length === 0 || topic(proposed).length === 0) return false
  try {
    refuseSecrets(proposed)
    for (const sourceText of sourceTexts) {
      refuseSecrets(sourceText)
      refuseDeniedWrite(sourceText)
    }
  } catch (deniedOrSecret: unknown) {
    // 任一源文本触发凭据拒止或“别记/取消记忆”指令即一票否决；非策略异常继续上抛。
    if (!(deniedOrSecret instanceof Error) || !deniedOrSecret.message.startsWith('memory:')) throw deniedOrSecret
    return false
  }

  const assertionClauses: string[] = []
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(CODE_FENCE_RE, '\n')
    for (const segment of withoutFences.split(SENTENCE_SPLIT_RE)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      for (const sub of stripped.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)) {
        if (!isHypotheticalOrQuestionClause(sub) && topic(sub).length > 0) {
          assertionClauses.push(sub)
        }
      }
    }
  }
  if (assertionClauses.length === 0) return false

  if (hasForeignInstructionWords(proposed)) {
    return false
  }

  const combinedLower = assertionClauses.map(clause => clause.normalize('NFKC').toLowerCase()).join(' ')
  // 允许项目/公式事实引用用户原话代码块或行内公式中的技术锚点，但代码块本身不作为普通断言句放行。
  const rawAnchorLower = sourceTexts.map(text => text.normalize('NFKC').toLowerCase()).join(' ')
  const allowPlainEnglish = !HAS_HAN_RE.test(proposed) && HAS_LATIN_WORD_RE.test(rawAnchorLower)
  for (const anchor of extractTechnicalAnchors(proposed, allowPlainEnglish)) {
    if (!containsTechnicalAnchor(combinedLower, anchor) && !containsTechnicalAnchor(rawAnchorLower, anchor)) return false
  }
  const normalizedProposed = proposed.normalize('NFKC').trim()
  const nicknameClaim = extractNicknameClaim(normalizedProposed)
  if (nicknameClaim !== undefined && !combinedLower.includes(nicknameClaim.toLowerCase())) {
    return false
  }
  const residenceClaim = extractResidenceClaim(normalizedProposed)
  if (residenceClaim !== undefined && !combinedLower.includes(residenceClaim.toLowerCase())) {
    return false
  }

  const clauseEntries = assertionClauses.map(clause => ({
    clause,
    negations: negationCount(clause),
    units: new Set(contentUnits(clause)),
  }))

  const proposedParts = splitClauseParts(proposed)
  if (proposedParts.length === 0) return false
  for (const part of proposedParts) {
    const partUnits = contentUnits(part)
    if (partUnits.length === 0) continue
    const partNegations = negationCount(part)
    const overlapping = clauseEntries
      .map(entry => ({
        ...entry,
        overlap: partUnits.reduce((sum, unit) => sum + (entry.units.has(unit) ? 1 : 0), 0),
      }))
      .filter(entry => entry.overlap > 0)
    if (overlapping.length === 0) continue
    let best = overlapping[0]
    for (const candidate of overlapping) {
      if (best === undefined || candidate.overlap >= best.overlap) {
        best = candidate
      }
    }
    if (best === undefined) continue
    // 1-Bigram 否定极性反转与奇偶反转同样拦截（防止“我讨厌微积分”逃逸为“用户爱学微积课”及双重否定反转）。
    const significantOverlap = best.overlap >= 1
    if (significantOverlap && ((best.negations > 0) !== (partNegations > 0) || (best.negations % 2) !== (partNegations % 2))) {
      return false
    }
    if (significantOverlap && partNegations > 0 && best.negations !== partNegations) {
      const totalSupportingNegations = overlapping.reduce((sum, item) => sum + item.negations, 0)
      if (totalSupportingNegations < partNegations) return false
    }
  }

  return true
}

/**
 * 判断候选内容与原话是否同属有效中文语境（非纯外语跨语言摘要桥接）且零实词/内容单元重叠。
 * 命中时应将自动写入降级为 `confirmation = true` 待确认草稿，同时放行纯外语跨语言摘要与同义改写；
 * 中英混排且存在独立中文断言语句时（如夹杂 `PR`/`API`/`OK`）仍执行零重叠检查。
 * @param sourceTexts - 当轮经过校准的原话正文列表。
 * @param proposed - 拟写入长期或近期记忆的正文。
 * @returns 同语种零重叠时返回 true。
 */
const ENGLISH_PROSE_CUES = [
  'i', 'my', 'we', 'prefer', 'like', 'love', 'hate', 'use', 'want', 'always', 'never', 'please', "don't", 'mode', 'reply', 'replies',
] as const

export function hasSameLanguageZeroOverlap(sourceTexts: readonly string[], proposed: string): boolean {
  const hasCjk = (value: string): boolean => HAS_HAN_RE.test(value)
  const hasLatinWord = (value: string): boolean => HAS_LATIN_WORD_RE.test(value)
  const splitParts = splitClauseParts

  // 同语种纯英文零重叠或多子句夹带未落地英文子句检查（如 "I like black coffee" -> "User enjoys skydiving"）。
  if (!hasCjk(proposed) && !sourceTexts.some(hasCjk)) {
    const englishTokens = (value: string): string[] => (value.normalize('NFKC').toLowerCase().match(ENGLISH_PROSE_TOKEN_RE) ?? [])
      .map(t => stripTrailingChars(stripLeadingChars(t, '.+-'), '.+-'))
      .filter(t => t.length >= 3 && !ENGLISH_STOP_WORDS.has(t))
    const proposedTokens = englishTokens(proposed)
    if (proposedTokens.length === 0) return false
    const sourceTokens = new Set<string>()
    let sourceClauseCount = 0
    let sourceNormalizedLen = 0
    for (const sourceText of sourceTexts) {
      const withoutFences = sourceText.replace(CODE_FENCE_RE, '\n')
      for (const segment of withoutFences.split(SENTENCE_SPLIT_RE)) {
        if (isHypotheticalOrQuestionClause(segment)) continue
        const stripped = stripNonAssertionFormatting(segment).trim()
        if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
        const subClauses = stripped.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)
        sourceClauseCount += Math.max(1, subClauses.length)
        sourceNormalizedLen += stripped.replace(WS_RUN_RE, '').length
        for (const token of englishTokens(stripped)) sourceTokens.add(token)
      }
    }
    if (sourceTokens.size === 0) return false
    const tokenMatchesSource = (token: string): boolean => sourceTokens.has(token)
      || [...sourceTokens].some(src => (
        (token.length >= 4 && src.startsWith(token.slice(0, 4)))
        || (src.length >= 4 && token.startsWith(src.slice(0, 4)))
      ))
    if (!proposedTokens.some(tokenMatchesSource)) return true
    const parts = splitParts(proposed)
    const proposedNormalizedLen = proposed.replace(WS_RUN_RE, '').length
    if (parts.length >= 2 && parts.length > sourceClauseCount && proposedNormalizedLen > sourceNormalizedLen) {
      return parts.some((part) => {
        const partTokens = englishTokens(part)
        return partTokens.length >= 2 && !partTokens.some(tokenMatchesSource)
      })
    }
    return false
  }

  if (!hasCjk(proposed)) return false
  if (!sourceTexts.some(hasCjk)) return false

  const proposedUnits = contentUnits(proposed)
  if (proposedUnits.length === 0) return false
  const sourceUnitSet = new Set<string>()
  let sourceCjkChars = 0
  let sourceLatinWordCount = 0
  let sourceClauseCount = 0
  let sourceNormalizedLen = 0
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(CODE_FENCE_RE, '\n')
    for (const segment of withoutFences.split(SENTENCE_SPLIT_RE)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      const subClauses = stripped.split(COMMA_SPLIT_RE).map(item => item.trim()).filter(Boolean)
      sourceClauseCount += Math.max(1, subClauses.length)
      sourceNormalizedLen += stripped.replace(WS_RUN_RE, '').length
      const cjkMatches = stripped.match(HAS_HAN_GLOBAL_RE)
      if (cjkMatches !== null) sourceCjkChars += cjkMatches.length
      const latinMatches = stripped.match(HAS_LATIN_WORD_GLOBAL_RE)
      if (latinMatches !== null) sourceLatinWordCount += latinMatches.length
      for (const unit of contentUnits(stripped)) {
        sourceUnitSet.add(unit)
      }
    }
  }
  const combinedSource = sourceTexts.join(' ')
  if (sourceUnitSet.size === 0 || sourceCjkChars === 0) return false
  // 仅当源句实质为外语自然句夹带少量中文口语（如 "OK, I prefer dark mode, 好的"）且不含中文主谓框架时才豁免，
  // 阻断 "我用 React, Vite, TS 和 Node" -> "用户喜欢早睡" 这类少汉字中英混排零重叠虚构。
  const hasEnglishProseCue = hasAnyBoundedLowerWord(combinedSource.toLowerCase(), ENGLISH_PROSE_CUES)
  if (
    sourceLatinWordCount >= 3
    && sourceCjkChars < 4
    && !hasLatinWord(proposed)
    && hasEnglishProseCue
    && !hasChineseSubjectVerb(combinedSource)
  ) {
    return false
  }
  if (!proposedUnits.some(unit => sourceUnitSet.has(unit))) return true
  const proposedParts = splitParts(proposed)
  const proposedNormalizedLen = proposed.replace(WS_RUN_RE, '').length
  if (proposedParts.length >= 2 && proposedParts.length > sourceClauseCount && proposedNormalizedLen > sourceNormalizedLen) {
    return proposedParts.some((part) => {
      const partUnits = contentUnits(part)
      return partUnits.length >= 2 && !partUnits.some(unit => sourceUnitSet.has(unit))
    })
  }
  return false
}

const NEGATED_CORRECTION_INTENT_RE = new RegExp([
  String.raw`(?:不要|别|勿|不许|无需|不用|不是要|并非要|并不是要|没要|没打算|\b(?:don't|do\s+not|never)\b)\s*`,
  String.raw`(?:(?:把|将)[^，,。；;！？!?\r\n]{0,24})?`,
  String.raw`(?:改(?:掉|成|为|变)?|更正|修改|更新|换(?:成|掉|用)?|纠正|替换|update|correct|change|replace|switch)`,
].join(''), 'giu')

/**
 * 校验拟更正的旧记忆是否与当前用户原话或新正文存在实质主题关联，
 * 防止模型用毫不相干的原话（如“我在写代码”）或跨语任意文本传入无关 `replaces` ID 静默覆写高危长期记忆（如“对花生过敏”）。
 * @param sourceText - 当前回合关联的真实用户原话。
 * @param proposed - 拟写入的新记忆正文。
 * @param oldRecord - 待替换的旧活跃记忆记录。
 * @param options - 可选校验上下文；当 `directOwnerUtterance` 为 `true` 时允许带明确更正意图且通过安全门禁的跨值替换。
 * @returns 存在实质主题、同槽位或明确更正意图关联时返回 `true`。
 */
export function isRelatedReplacementTarget(
  sourceText: string,
  proposed: string,
  oldRecord: MemoryRecord,
  options?: { readonly directOwnerUtterance?: boolean; readonly proposedCategory?: MemoryRecord['category'] },
): boolean {
  if (options?.proposedCategory !== undefined && options.proposedCategory !== oldRecord.category) {
    return false
  }
  const positiveSource = sourceText.replaceAll(NEGATED_CORRECTION_INTENT_RE, ' ')
  const hasNegatedCorrection = positiveSource !== sourceText
  const hasPositiveCorrection = hasExplicitCorrectionIntent(positiveSource)
  if (hasNegatedCorrection && !hasPositiveCorrection) {
    return false
  }
  if (sameFact(sourceText, oldRecord) || sameFact(proposed, oldRecord)) return true

  const oldNormalized = oldRecord.text.normalize('NFKC')
  const oldIsProtectedHealth = PROTECTED_HEALTH_SAFETY_RE.test(oldNormalized)
  const oldSlots = inferReplacementSlots(oldRecord.text, oldRecord)
  const proposedSlots = inferReplacementSlots(proposed, {
    category: options?.proposedCategory ?? oldRecord.category,
    scope: oldRecord.scope,
  })
  const isDirectSafeCandidate = (): boolean =>
    options?.directOwnerUtterance === true
    && hasPositiveCorrection
    && passesSemanticSafetyGate([sourceText], proposed)
    && !hasSameLanguageZeroOverlap([sourceText], proposed)

  if (oldIsProtectedHealth) {
    if (!isDirectSafeCandidate()) return false
    const sourceLower = sourceText.normalize('NFKC').toLowerCase()
    const specificTerms = extractSpecificHealthTerms(oldNormalized)
    if (specificTerms.length > 0) {
      return specificTerms.some(term => sourceLower.includes(term))
    }
    const oldHealthTerms = oldNormalized.match(PROTECTED_HEALTH_SAFETY_GLOBAL_RE) ?? []
    return oldHealthTerms.some(term => sourceLower.includes(term.toLowerCase()))
  }

  if (oldSlots.size > 0) {
    for (const slot of proposedSlots) {
      if (oldSlots.has(slot)) return true
    }
  }
  const oldMetaText = [oldRecord.text, oldRecord.topic ?? '', ...(oldRecord.tags ?? [])].join(' ')
  const oldAnchors = new Set(extractTechnicalAnchors(oldMetaText, true))
  const candidateAnchors = [
    ...extractTechnicalAnchors(sourceText, true),
    ...extractTechnicalAnchors(proposed, true),
  ]
  const oldUnits = new Set(contentUnits(oldMetaText).filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)))
  const candidateUnits = new Set(
    [...contentUnits(sourceText), ...contentUnits(proposed)].filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)),
  )
  if (isDirectSafeCandidate()) {
    const oldPersonalSlots = [...oldSlots].filter(slot => slot.startsWith('personal:'))
    if (oldPersonalSlots.length === 0) {
      return hasMeaningfulUnslottedOverlap({
        oldAnchors, candidateAnchors, oldUnits, candidateUnits, englishStopWords: ENGLISH_STOP_WORDS,
      })
    }
  }
  if (candidateAnchors.some(anchor => oldAnchors.has(anchor))) return true
  if (oldUnits.size === 0) return false
  const minUnitHits = Math.min(2, oldUnits.size)
  let unitHits = 0
  for (const unit of candidateUnits) {
    if (oldUnits.has(unit)) {
      unitHits += 1
      if (unitHits >= minUnitHits) return true
    }
  }
  return false
}

const DENIAL_BOILERPLATE_PHRASES = [
  '千万别', '记下来', '这件事', '帮我', '算了', '刚才', '刚刚', '之前', '那条', '这条', '那句', '这句',
  '不要', '别再', '取消', '撤回', '删除', '忘掉', '忘记', '记住', '记忆', '保存', '记录', '关于', '此事',
  '一下', '了吧', '请', '别', '吧', '啊', '呀', '哦',
] as const

/**
 * 判断跨中间回合出现的后续拒写句是否明确点名了某个较早候选记忆的主题
 * （如“别记我喜欢喝乌龙茶”命中“平时喜欢喝乌龙茶”，而泛指的“算了刚才那条别记”仅作用于紧邻前一条）。
 * @param denialText - 用户拒写原话文本。
 * @param candidateText - 较早候选记忆的正文文本。
 * @returns 拒写句显式命中候选记忆主题词时返回 `true`。
 */
export function denialTargetsCandidate(denialText: string, candidateText: string): boolean {
  const cleanedDenial = removeLongestLiterals(denialText, DENIAL_BOILERPLATE_PHRASES).trim()
  if (cleanedDenial.length < 2) return false
  const candidateAnchors = new Set(extractTechnicalAnchors(candidateText))
  if (extractTechnicalAnchors(cleanedDenial).some(anchor => candidateAnchors.has(anchor))) return true
  const candidateUnits = new Set(
    contentUnits(candidateText).filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)),
  )
  if (candidateUnits.size === 0) return false
  const denialUnits = contentUnits(cleanedDenial).filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit))
  return denialUnits.some(unit => candidateUnits.has(unit))
}

const KB_PATH_RE = /(?:^|[\s"'`(（【])\.avenlo\/knowledge\/[^\s"'`)）】]+/iu
const KB_CHUNK_META_KEYS = [
  'verifiedSource', 'sourceVerificationFailed', 'supportingHits', 'revisionId', 'expected_revision_id', 'expected_sha256',
] as const
const KB_HEX_DIGEST_RE = /\bsha256\s*[:=]\s*[0-9a-f]{16,64}\b/iu
const KB_TOOL_DUMP_NAMES = ['avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_status', 'avenlo_kb_sync'] as const
const KB_LONG_PATH_HINTS = ['原文', '摘录', 'sheet', 'chunk', '索引', '手册'] as const
const KB_DUMP_HINTS = ['命中', '分块', 'chunk', 'snippet'] as const

/**
 * 识别工作区知识库（`avenlo-knowledge`）原始索引片段或引用载荷，防止模型把已由知识库动态维护的文档正文
 * 重复抄录进长期记忆（造成双源漂移与长期记忆膨胀）。用户对资料的简短个人结论或偏好不受此限制。
 * @param text - 拟写入长期记忆的正文。
 * @param detail - 可选的来源说明。
 * @returns 若属于知识库原始文档片段/元数据重复写入则返回 `true`。
 */
export function isKnowledgeBaseDuplicateText(text: string, detail = ''): boolean {
  const combined = `${text}\n${detail}`
  if (KB_CHUNK_META_KEYS.some(key => hasBoundedWordCaseSensitive(combined, key))) return true
  if (KB_HEX_DIGEST_RE.test(combined)) return true
  const textLower = text.toLowerCase()
  if (KB_PATH_RE.test(text) && (text.length >= 120 || includesAny(textLower, KB_LONG_PATH_HINTS) || hasPageOrPathMarker(textLower, 'page'))) {
    return true
  }
  const combinedLower = combined.toLowerCase()
  if (
    hasAnyBoundedLowerWord(combinedLower, KB_TOOL_DUMP_NAMES)
    && (KB_PATH_RE.test(combined) || includesAny(combinedLower, KB_DUMP_HINTS) || hasPageOrPathMarker(combinedLower, 'path') || text.length >= 160)
  ) {
    return true
  }
  return false
}

/** 明确删除对象或唯一的“刚才那条”才可跳过第二次确认。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param records - 本次明确操作的完整对象集合。
 * @param latest - 唯一可定位的最近现状，用于解释“刚才那条”。
 * @returns 仅明确授权本次删除对象时为true。
 */
export function matchesForget(original: string, records: readonly MemoryRecord[], latest?: MemoryRecord): boolean {
  if (hasMergeOrForgetGuardBlock(original)) return false
  if (includesAny(original, FORGET_BLOCK_PHRASES)) return false
  const text = stripTrailingChars(original.trim(), '。.!！')
  if (isForgetLatestCommand(text)) return records.length === 1 && records[0]?.id === latest?.id
  const rawSubject = stripForgetCommandPrefix(text)
  if (rawSubject === undefined) return false
  const subject = literal(rawSubject)
  let remaining = subject
  for (const record of records) {
    const value = literal(record.text)
    if (!remaining.includes(value)) return false
    remaining = remaining.replace(value, '')
  }
  return records.length > 0 && isOnlyTokens(remaining, FORGET_CONNECTORS)
}
