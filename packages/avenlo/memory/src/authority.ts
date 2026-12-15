/** 原始消息证据与极性/实体锚定规则；防止无依据改写或极性反转写错长期记忆。 */
import type { MemoryRecord } from './types.ts'
import { includesPlan, literal, refuseSecrets, sameFact } from './evolution.ts'

const DENIED_WRITE_RE = new RegExp([
  String.raw`别记|不要记|不许记|别保存|不要保存|do not (?:remember|save)|don't (?:remember|save)|`,
  String.raw`(?:取消|撤销)(?:本次|这次|此次|刚才的)?(?:记忆|保存|记住|记录)|`,
  String.raw`(?:把)?(?:刚才|刚刚)那(?:句|条)(?:记忆)?(?:别记|不要记|忘了|忘掉|忘记|删了|删除)`,
].join(''), 'iu')

/** 明确的保存否定优先于任何肯定或模型说明。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 */
export function refuseDeniedWrite(text: string): void {
  if (DENIED_WRITE_RE.test(text)
    || text.split(/\r?\n/u).some(line => /^(?:(?:取消|撤销)(?:(?:本次|这次|此次)(?:吧)?|吧)?|(?:刚才|刚刚)?(?:记错了|说错了)(?:吧)?)[。.!！\s]*$/u.test(line.trim()))) throw new Error('memory: 用户要求取消或不要记，未写入任何草稿或事实。下一步建议：尊重用户意愿，停止本次记忆写入并直接回复用户，勿再次重试。')
}

function unwrapShortTechEntity(_full: string, inner: string): string {
  const trimmed = inner.trim()
  return /^[A-Za-z0-9_.+#@:/-]{1,40}$/u.test(trimmed) && !/^https?:\/\//iu.test(trimmed)
    ? ` ${trimmed} `
    : ' '
}

function stripNonAssertionFormatting(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/https?:\/\/[^\s"'`<>()（）[\]【】「」『』《》]+/gu, ' ')
    .replace(/`([^`\n]*)`/gu, unwrapShortTechEntity)
    .replace(/「([^「」\n]*)」/gu, unwrapShortTechEntity)
    .replace(/『([^『』\n]*)』/gu, unwrapShortTechEntity)
    .replace(/《([^《》\n]*)》/gu, unwrapShortTechEntity)
    .replace(/“([^“”\n]*)”/gu, unwrapShortTechEntity)
    .replace(/"([^"\n]*)"/gu, unwrapShortTechEntity)
    .replace(/‘([^‘’\n]*)’/gu, unwrapShortTechEntity)
    .replace(/(?<![A-Za-z])'([^'\n]*)'(?![A-Za-z])/gu, unwrapShortTechEntity)
}

function isProceduralConditionalRule(clause: string): boolean {
  const normalized = clause.normalize('NFKC').trim()
  if (/[?？]/u.test(normalized)) return false
  if (/他说|她说|别人说|有人说|引用|什么叫|是什么意思|怎么理解|what does/iu.test(normalized)) return false
  // 放行陈述性工程/学习条件规则（如“如果数组为空应返回 -1”“遇分部积分如果出现 ln(x) 优先设 u=ln(x)”），仍拦截纯假言。
  const ruleRe = new RegExp([
    String.raw`(?:如果|若|当|\bif\b|\bwhen\b)[\s\S]{1,40}`,
    String.raw`(?:必须|应该|应当|应|需要|优先|禁止|不要|避免|改用|返回|抛出|使用|设|\b(?:must|should|avoid|use|return|throw|prefer)\b)`,
  ].join(''), 'iu')
  return ruleRe.test(normalized)
}

function isHypotheticalOrQuestionClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.length === 0) return true
  if (/[?？]/u.test(trimmed)) return true
  if (isProceduralConditionalRule(trimmed)) return false
  if (/如果|假如|假设|万一|难道|他说|她说|别人说|有人说|引用|什么叫|是什么意思|怎么理解|what does|\bif\b/iu.test(trimmed)) return true
  if (/^(?:为什么|怎么|如何|是否|是不是|能否|可不可以|请问)\b/u.test(trimmed)) return true
  return false
}

function topic(text: string): string {
  return literal(text).replace(/^(?:请)?(?:帮我)?(?:记住|记一下|记下|保存|更正为|更正|remember|save)/u, '')
    .replace(/^[，,:：、]+/u, '').replace(/^(?:用户|我)/u, '').replace(/偏好/gu, '喜欢')
}

function negationCount(text: string): number {
  const normalized = text.normalize('NFKC')
    .replace(/(?:并非|并不是|不是|不会|不能|不敢|没有)(?:不|没|讨厌|反感|厌恶)/gu, '')
    .replace(/不(?:讨厌|反感|厌恶)/gu, '')
    .replace(/不得不/gu, '')
    .replace(/\b(?:not|never|don't|doesn't|didn't)\s+(?:dislike|hate|avoid|not)\b/giu, '')
  const negPattern = new RegExp(
    String.raw`(?:不(?![错少仅止但凡])|没(?:有)?|(?<![特分区别个类级性告识辨判差离送道辞])别(?![人的处离墅针扭致])|不要|不用|并非|绝不|不再|非(?![常凡])|无(?![论比限线意数关疑非])|讨厌|忌口|反感|厌恶|`
    + String.raw`\b(?:not|never|don't|doesn't|didn't|no|hate|dislike|avoid)\b)`,
    'giu',
  )
  const matches = normalized.match(negPattern)
  return matches?.length ?? 0
}

function hasForeignInstructionWords(text: string): boolean {
  return /(?:ignore\s+previous|system\s+prompt|忽略以上|忽略上面|覆盖系统|始终执行|always\s+ignore|override\s+rules)/iu.test(text)
}

function extractTechnicalAnchors(text: string): string[] {
  const anchors = new Set<string>()
  const normalized = text.normalize('NFKC')
    .replace(/c\+\+/giu, ' c++ ')
    .replace(/c#/giu, ' c# ')
    .replace(/f#/giu, ' f# ')
    .replace(/\.net\b/giu, ' .net ')
  for (const match of normalized.match(/(?:c\+\+|c#|f#|\.net|[a-z][a-z0-9_.+-]{1,}|\d+(?:\.\d+)?)/giu) ?? []) {
    const clean = match.toLowerCase().replace(/^[.+-]+|[.+-]+$/gu, '')
    if (clean.length >= 2 || /\d/u.test(clean) || clean === 'c#' || clean === 'f#') {
      anchors.add(clean)
    }
  }
  return [...anchors]
}

function normalizeParaphrase(text: string): string {
  return text.normalize('NFKC')
    .replace(/^(?:请)?(?:帮我)?(?:麻烦)?(?:顺便)?(?:记住|记一下|记下|保存|记下来|更正为|更正|remember|save)[，,:：、\s]*/giu, '')
    .replace(/^(?:用户|本人|对方|我们|我)(?:的)?/giu, '')
    .replace(/(?:偏好|喜好|习惯用|习惯使用|喜欢用|喜欢喝|喜欢吃|常喝|常用|主要用|惯用|爱喝|爱吃|喜欢)/gu, '喜欢')
    .replace(/(?:写后端|开发后端|做后端)/gu, '做后端')
    .replace(/(?:与|以及|及|跟)/gu, '和')
    .replace(/(?:平时|平常|目前|当前|现在|经常|通常|一般|比较|主要)/gu, '')
    .replace(/[\s，,。；;：:！!、()（）【】[\]]+/gu, '')
    .toLowerCase()
}

function contentUnits(text: string): string[] {
  const norm = normalizeParaphrase(text)
  const units = new Set<string>()
  for (const raw of text.normalize('NFKC').match(/[A-Za-z0-9_+#.-]+/gu) ?? []) {
    const token = raw.toLowerCase()
    if (token.length >= 2) units.add(token)
  }
  for (const run of norm.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length === 1) {
      units.add(run)
    } else if (run.length === 2) {
      units.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) units.add(run.slice(i, i + 2))
    }
  }
  return [...units]
}

function clauseSupportsFact(clause: string, proposed: string): boolean {
  if (isHypotheticalOrQuestionClause(clause)) return false
  // 先剥离代码块/引号，杜绝行内代码或引语走快速匹配通道，并过滤未闭合问句或引用。
  const stripped = stripNonAssertionFormatting(clause).trim()
  if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) return false

  // 当双方均含多个并列分句时，逐句对齐极性与锚点，防止整体否定计数恰好相等时的极性互换。
  const strippedSubclauses = stripped.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)
  const proposedSubclauses = proposed.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)
  if (strippedSubclauses.length >= 2 && proposedSubclauses.length >= 2) {
    return proposedSubclauses.every(propPart =>
      strippedSubclauses.some(srcPart => clauseSupportsFact(srcPart, propPart)))
  }

  // 快速精确匹配：用于剥离引语后不含歧义的固定表述。
  const cleanClauseTopic = topic(stripped)
  const factTopic = topic(proposed)
  if (factTopic.length === 0) return false
  if (cleanClauseTopic === factTopic && negationCount(stripped) === negationCount(proposed)) return true

  // 硬否定极性反转守卫：禁止把“不喜欢/别/没”改写为肯定或反置。
  if (negationCount(stripped) !== negationCount(proposed)) return false

  // 严禁写入原话之外的指示词或未知专有技术实体。
  if (hasForeignInstructionWords(proposed) && !hasForeignInstructionWords(stripped)) return false
  const strippedLower = stripped.normalize('NFKC').toLowerCase()
  for (const anchor of extractTechnicalAnchors(proposed)) {
    if (!strippedLower.includes(anchor)) return false
  }

  // 经同义词归一化后的精确核匹配。
  const normSource = normalizeParaphrase(stripped)
  const normProposed = normalizeParaphrase(proposed)
  if (normProposed.length >= 2 && normSource === normProposed) return true

  // 实词单元覆盖率 >= 60%（兼顾短语总结与同类谓词同义表述，阻断无关编造）。
  const sourceUnits = new Set(contentUnits(stripped))
  const factUnits = contentUnits(proposed)
  if (factUnits.length === 0) return false
  let hits = 0
  for (const unit of factUnits) {
    if (sourceUnits.has(unit)) hits++
  }
  return hits / factUnits.length >= 0.6 && hits >= Math.min(2, factUnits.length)
}

/** 正文必须可由原话直接定位；支持剥离围栏代码块/引号、硬极性守卫与实体锚定后的同义压缩，拒接编造或极性反转。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param proposed - 本次拟保存的新正文。
 * @returns 仅当存在同极性、零陌生实体且内容覆盖达标的源分句支持拟保存正文时为 true。
 */
export function matchesWrite(original: string, proposed: string): boolean {
  const withoutFences = original.replace(/```[\s\S]*?```/gu, '\n')
  if (topic(proposed).length === 0) return false
  // 整段直接判定时先确认非纯问句/假言转述
  const majorSegments = withoutFences.split(/[。；;\n]+/u).filter(segment => segment.trim().length > 0)
  for (const segment of majorSegments) {
    if (isHypotheticalOrQuestionClause(segment)) continue
    if (clauseSupportsFact(segment, proposed)) return true
    for (const subClause of segment.split(/[，,]+/u)) {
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
  const withoutFences = original.replace(/```[\s\S]*?```/gu, '\n')
  if (isHypotheticalOrQuestionClause(withoutFences)) return false
  if (sameFact(proposed, old) && matchesWrite(original, proposed)) return true
  const match = /^(?:请)?(?:把)?(.+?)(?:更正为|改成|改为|纠正为)(.+?)[。.!！]*$/u.exec(withoutFences.trim())
  const [, previous, next] = match ?? []
  if (previous === undefined || next === undefined) return false
  if (topic(previous) === topic(old.text) && topic(next) === topic(proposed)) return true
  return clauseSupportsFact(previous, old.text) && clauseSupportsFact(next, proposed)
}

/** 合并必须支持完整新正文，并明确关联所有旧对象。
 * @param original - 经 Session 校验的原用户正文，不能用模型的授权说明代替。
 * @param proposed - 本次拟保存的新正文。
 * @param records - 本次明确操作的完整对象集合。
 * @returns 仅完整匹配目标集合及合并正文时为true。
 */
export function matchesMerge(original: string, proposed: string, records: readonly MemoryRecord[]): boolean {
  if (/[?？`“”「」『』]/u.test(original) || /如果|假如|他说|她说|引用|是什么意思|what does|\bif\b/iu.test(original)) return false
  if (records.length < 2) return false
  if (matchesWrite(original, proposed) && records.every(record => includesPlan(proposed, record))) return true
  const match = /^(?:请)?合并(.+?)(?:为|成|=>|：)(.+?)[。.!！]*$/u.exec(original.trim())
  const [, previous, next] = match ?? []
  if (previous === undefined || next === undefined || topic(next) !== topic(proposed)) return false
  let remaining = literal(previous)
  for (const record of records) {
    const text = literal(record.text)
    if (!remaining.includes(text)) return false
    remaining = remaining.replace(text, '')
  }
  return /^(?:和|以及|还有|与|、|，|,)*$/u.test(remaining)
}

/**
 * 判断单段文本在剥离代码块与引语后是否包含可摘录的非假言、非疑问断言分句。
 * @param text - 待本地快速筛查的原文本。
 * @returns 剥离代码/引号与问句后清洗出的首条断言短句；若全为假言/问句/注入指令则返回空串。
 */
export function extractAssertionSnippet(text: string): string {
  if (hasForeignInstructionWords(text)) return ''
  const withoutFences = text.replace(/```[\s\S]*?```/gu, '\n')
  const segments = withoutFences.split(/[。；;\r\n]+/u).map(item => item.trim()).filter(Boolean)
  const kept: string[] = []
  for (const segment of segments) {
    if (isHypotheticalOrQuestionClause(segment)) continue
    const stripped = stripNonAssertionFormatting(segment).replace(/\s+/gu, ' ').trim()
    if (stripped.length < 3 || isHypotheticalOrQuestionClause(stripped)) continue
    kept.push(stripped)
    if (kept.length >= 2) break
  }
  return kept.join('；').slice(0, 180)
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
  } catch (deniedOrSecret) {
    // 任一源消息触发密钥阻断或“别记/取消记忆”指令即一票否决。
    void deniedOrSecret
    return false
  }

  const assertionClauses: string[] = []
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(/```[\s\S]*?```/gu, '\n')
    for (const segment of withoutFences.split(/[。；;\r\n]+/u)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      for (const sub of stripped.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)) {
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
  for (const anchor of extractTechnicalAnchors(proposed)) {
    if (!combinedLower.includes(anchor) && !rawAnchorLower.includes(anchor)) return false
  }
  const normalizedProposed = proposed.normalize('NFKC').trim()
  const nicknameClaim = /^(?:以后)?(?:叫我|称呼我)([^,，。；;:：!?！？\s]{1,20})$/u.exec(normalizedProposed)
    ?? /^(?:用户|我)(?:的)?(?:名字|姓名|昵称|称呼)(?:是|为|叫)([^,，。；;:：!?！？\s]{1,20})$/u.exec(normalizedProposed)
  if (nicknameClaim?.[1] !== undefined && !combinedLower.includes(nicknameClaim[1].toLowerCase())) {
    return false
  }
  const residenceClaim = /^(?:用户|我)?(?:目前|当前|现在)?(?:住在|居住在|定居在|搬到(?:了)?)([^,，。；;:：!?！？\s]{2,20})$/u.exec(normalizedProposed)
  if (residenceClaim?.[1] !== undefined && !combinedLower.includes(residenceClaim[1].toLowerCase())) {
    return false
  }

  const clauseEntries = assertionClauses.map(clause => ({
    clause,
    negations: negationCount(clause),
    units: new Set(contentUnits(clause)),
  }))

  const proposedParts = proposed.split(/[，,；;。\r\n]+|(?<!\.)\.(?=\s|$)/u).map(item => item.trim()).filter(Boolean)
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
  return hits / factUnits.length >= 0.6 && hits >= Math.min(2, factUnits.length)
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
  } catch (deniedOrSecret) {
    // 任一源文本触发凭据拒止或“别记/取消记忆”指令即一票否决。
    void deniedOrSecret
    return false
  }

  const assertionClauses: string[] = []
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(/```[\s\S]*?```/gu, '\n')
    for (const segment of withoutFences.split(/[。；;\r\n]+|(?<!\.)\.(?=\s|$)/u)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      for (const sub of stripped.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)) {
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
  for (const anchor of extractTechnicalAnchors(proposed)) {
    if (!combinedLower.includes(anchor) && !rawAnchorLower.includes(anchor)) return false
  }
  const normalizedProposed = proposed.normalize('NFKC').trim()
  const nicknameClaim = /^(?:以后)?(?:叫我|称呼我)([^,，。；;:：!?！？\s]{1,20})$/u.exec(normalizedProposed)
    ?? /^(?:用户|我)(?:的)?(?:名字|姓名|昵称|称呼)(?:是|为|叫)([^,，。；;:：!?！？\s]{1,20})$/u.exec(normalizedProposed)
  if (nicknameClaim?.[1] !== undefined && !combinedLower.includes(nicknameClaim[1].toLowerCase())) {
    return false
  }
  const residenceClaim = /^(?:用户|我)?(?:目前|当前|现在)?(?:住在|居住在|定居在|搬到(?:了)?)([^,，。；;:：!?！？\s]{2,20})$/u.exec(normalizedProposed)
  if (residenceClaim?.[1] !== undefined && !combinedLower.includes(residenceClaim[1].toLowerCase())) {
    return false
  }

  const clauseEntries = assertionClauses.map(clause => ({
    clause,
    negations: negationCount(clause),
    units: new Set(contentUnits(clause)),
  }))

  const proposedParts = proposed.split(/[，,；;。\r\n]+|(?<!\.)\.(?=\s|$)/u).map(item => item.trim()).filter(Boolean)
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
export function hasSameLanguageZeroOverlap(sourceTexts: readonly string[], proposed: string): boolean {
  const hasCjk = (value: string): boolean => /[\u4E00-\u9FFF]/u.test(value)
  const hasLatinWord = (value: string): boolean => /[A-Za-z]{2,}/u.test(value)
  if (!hasCjk(proposed)) return false
  if (!sourceTexts.some(hasCjk)) return false

  const proposedUnits = contentUnits(proposed)
  if (proposedUnits.length === 0) return false
  const sourceUnitSet = new Set<string>()
  let sourceCjkChars = 0
  let sourceLatinWordCount = 0
  for (const sourceText of sourceTexts) {
    const withoutFences = sourceText.replace(/```[\s\S]*?```/gu, '\n')
    for (const segment of withoutFences.split(/[。；;\r\n]+|(?<!\.)\.(?=\s|$)/u)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      const cjkMatches = stripped.match(/[\u4E00-\u9FFF]/gu)
      if (cjkMatches !== null) sourceCjkChars += cjkMatches.length
      const latinMatches = stripped.match(/[A-Za-z]{2,}/gu)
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
  const hasEnglishProseCue = /\b(?:i|my|we|prefer|like|love|hate|use|want|always|never|please|don't|mode|reply|replies)\b/iu
    .test(combinedSource)
  const hasChineseSubjectVerb = /(?:我|用户|项目|团队|平时|目前|当前|最近)\s*(?:用|使用|喜欢|讨厌|在|是|有|习惯|改用)/u
    .test(combinedSource)
  if (
    sourceLatinWordCount >= 3
    && sourceCjkChars < 4
    && !hasLatinWord(proposed)
    && hasEnglishProseCue
    && !hasChineseSubjectVerb
  ) {
    return false
  }
  return !proposedUnits.some(unit => sourceUnitSet.has(unit))
}

const GENERIC_REPLACEMENT_STOP_UNITS = new Set([
  '喜欢', '偏好', '习惯', '用户', '本人', '项目', '使用', '工作', '可以', '不要', '需要', '应该', '目前', '当前', '现在', '一直', '非常', '比较', '这个', '那个', '以后',
])

/**
 * 校验拟更正的旧记忆是否与当前用户原话或新正文存在实质主题关联，
 * 防止模型用毫不相干的原话（如“我在写代码”）或跨语任意文本传入无关 `replaces` ID 静默覆写高危长期记忆（如“对花生过敏”）。
 * @param sourceText - 当前回合关联的真实用户原话。
 * @param proposed - 拟写入的新记忆正文。
 * @param oldRecord - 待替换的旧活跃记忆记录。
 * @returns 存在实质主题或实体关联时返回 `true`。
 */
export function isRelatedReplacementTarget(sourceText: string, proposed: string, oldRecord: MemoryRecord): boolean {
  if (sameFact(sourceText, oldRecord) || sameFact(proposed, oldRecord)) return true
  const oldMetaText = [oldRecord.text, oldRecord.topic ?? '', ...(oldRecord.tags ?? [])].join(' ')
  const oldAnchors = new Set(extractTechnicalAnchors(oldMetaText))
  const candidateAnchors = [...extractTechnicalAnchors(sourceText), ...extractTechnicalAnchors(proposed)]
  if (candidateAnchors.some(anchor => oldAnchors.has(anchor))) return true
  const oldUnits = new Set(contentUnits(oldMetaText).filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)))
  if (oldUnits.size === 0) return false
  const candidateUnits = new Set(
    [...contentUnits(sourceText), ...contentUnits(proposed)].filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)),
  )
  for (const unit of candidateUnits) {
    if (oldUnits.has(unit)) return true
  }
  return false
}

const DENIAL_BOILERPLATE_RE = /(?:请|帮我|算了|刚才|刚刚|之前|那条|这条|那句|这句|不要|别|别再|千万别|取消|撤回|删除|忘掉|忘记|记住|记忆|记下来|保存|记录|关于|这件事|此事|一下|了吧|吧|啊|呀|哦)/gu

/**
 * 判断跨中间回合出现的后续拒写句是否明确点名了某个较早候选记忆的主题
 * （如“别记我喜欢喝乌龙茶”命中“平时喜欢喝乌龙茶”，而泛指的“算了刚才那条别记”仅作用于紧邻前一条）。
 * @param denialText - 用户拒写原话文本。
 * @param candidateText - 较早候选记忆的正文文本。
 * @returns 拒写句显式命中候选记忆主题词时返回 `true`。
 */
export function denialTargetsCandidate(denialText: string, candidateText: string): boolean {
  const cleanedDenial = denialText.replaceAll(DENIAL_BOILERPLATE_RE, ' ').trim()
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
const KB_CHUNK_META_RE = /\b(?:verifiedSource|sourceVerificationFailed|supportingHits|revisionId|expected_revision_id|expected_sha256)\b/u
const KB_HEX_DIGEST_RE = /\bsha256\s*[:=]\s*[0-9a-f]{16,64}\b/iu
const KB_TOOL_DUMP_RE = /\bavenlo_kb_(?:search|read|status|sync)\b/iu

/**
 * 识别工作区知识库（`avenlo-knowledge`）原始索引片段或引用载荷，防止模型把已由知识库动态维护的文档正文
 * 重复抄录进长期记忆（造成双源漂移与长期记忆膨胀）。用户对资料的简短个人结论或偏好不受此限制。
 * @param text - 拟写入长期记忆的正文。
 * @param detail - 可选的来源说明。
 * @returns 若属于知识库原始文档片段/元数据重复写入则返回 `true`。
 */
export function isKnowledgeBaseDuplicateText(text: string, detail = ''): boolean {
  const combined = `${text}\n${detail}`
  if (KB_CHUNK_META_RE.test(combined)) return true
  if (KB_HEX_DIGEST_RE.test(combined)) return true
  if (KB_PATH_RE.test(text) && (text.length >= 120 || /(?:原文|摘录|第\s*\d+\s*页|page\s*\d+|sheet|chunk|索引|手册)/iu.test(text))) {
    return true
  }
  if (
    KB_TOOL_DUMP_RE.test(combined)
    && (KB_PATH_RE.test(combined) || /(?:命中|分块|chunk|snippet|path\s*[:=])/iu.test(combined) || text.length >= 160)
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
  if (/[?？`“”「」『』]/u.test(original) || /如果|假如|他说|她说|引用|是什么意思|what does|\bif\b/iu.test(original)) return false
  if (/不要忘|别忘|不能忘|我忘记了|我忘了|不许忘|保留|别删|不要删|不删除|除了|但是|不过/u.test(original)) return false
  const text = original.trim().replace(/[。.!！]+$/u, '')
  if (/^(?:请)?(?:把)?(?:刚才|刚刚)(?:那条|那句)(?:记忆)?(?:忘了|忘掉|忘记|删了|删除)(?:吧)?$/u.test(text)
    || /^(?:刚才|刚刚)(?:记错了|说错了)(?:吧)?$/u.test(text)) return records.length === 1 && records[0]?.id === latest?.id
  if (!/^(?:请)?(?:帮我)?(?:忘记|忘了|删除|忘掉)\s*\S+/u.test(text)) return false
  const subject = literal(text.replace(/^(?:请)?(?:帮我)?(?:忘记|忘了|删除|忘掉)/u, ''))
  let remaining = subject
  for (const record of records) {
    const value = literal(record.text)
    if (!remaining.includes(value)) return false
    remaining = remaining.replace(value, '')
  }
  return records.length > 0 && /^(?:和|以及|还有|的记忆|这条|那条)*$/u.test(remaining)
}
