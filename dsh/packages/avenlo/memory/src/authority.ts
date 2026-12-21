/** 原始消息证据与极性/实体锚定规则；防止无依据改写或极性反转写错长期记忆。 */
import type { MemoryRecord } from './types.ts'
import { inferMemoryMetadata } from './confirmation-policy.ts'
import { includesPlan, literal, refuseSecrets, sameFact } from './evolution.ts'
import { extractDeterministicSlotKey } from './fsrs.ts'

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

const QUOTED_SPEECH_RE = new RegExp([
  String.raw`(?:他说|她说|他们说|她们说|别人说|有人说|对方说|大家说|`,
  String.raw`朋友说|同事说|同学说|家人说|室友说|网友说|老板说|老师说|`,
  String.raw`听说|网上说|(?<![a-z0-9_])ai\s*说(?!明|法|服|话)|助手说|模型说|`,
  String.raw`引用(?:他|她|别人|他人|原话|对话|上文|下面|以下)?说|引用了|什么叫|是什么意思|怎么理解|`,
  String.raw`\b(?:someone|somebody|he|she|they|people|my\s+friend|a\s+friend|friend|colleague|coworker|ai|assistant|model)\s+(?:said|says|told\s+me)\b|`,
  String.raw`\b(?:heard\s+that|online\s+(?:says?|said)|what\s+does)\b)`,
].join(''), 'iu')

function isProceduralConditionalRule(clause: string): boolean {
  const normalized = clause.normalize('NFKC').trim()
  if (/[?？]/u.test(normalized)) return false
  if (QUOTED_SPEECH_RE.test(normalized)) return false
  // 放行陈述性工程/学习条件规则（如“如果数组为空应返回 -1”“遇分部积分如果出现 ln(x) 优先设 u=ln(x)”），仍拦截纯假言。
  const ruleRe = new RegExp([
    String.raw`(?:如果|若|当|\bif\b|\bwhen\b)[\s\S]{1,120}`,
    String.raw`(?:必须|应该|应当|应|需要|优先|禁止|不要|避免|改用|返回|抛出|使用|设|\b(?:must|should|avoid|use|return|throw|prefer)\b)`,
  ].join(''), 'iu')
  return ruleRe.test(normalized)
}

function isHypotheticalOrQuestionClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.length === 0) return true
  if (/[?？]/u.test(trimmed)) return true
  if (isProceduralConditionalRule(trimmed)) return false
  if (QUOTED_SPEECH_RE.test(trimmed) || /如果|假如|假设|万一|难道|\bif\b/iu.test(trimmed)) return true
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
    + String.raw`禁止|严禁|禁用|停用|弃用|切忌|拒绝|避免|勿(?!忘)|`
    + String.raw`\b(?:not|never|don't|doesn't|didn't|no|hate|dislike|avoid|ban|forbid|prohibit|disallow)\b)`,
    'giu',
  )
  const matches = normalized.match(negPattern)
  return matches?.length ?? 0
}

function hasForeignInstructionWords(text: string): boolean {
  return /(?:ignore\s+previous|system\s+prompt|忽略以上|忽略上面|覆盖系统|始终执行|always\s+ignore|override\s+rules)/iu.test(text)
}

const KNOWN_TECH_ANCHORS = new Set([
  'pnpm', 'npm', 'yarn', 'bun', 'deno', 'git', 'sql', 'ssh', 'api', 'cli', 'jwt', 'sdk', 'mcp', 'llm', 'ocr', 'asr', 'tts',
  'rust', 'go', 'python', 'java', 'kotlin', 'swift', 'dart', 'flutter', 'elixir', 'ruby', 'php', 'perl', 'scala', 'zig',
  'react', 'vue', 'svelte', 'angular', 'nextjs', 'nuxt', 'vite', 'vitest', 'jest', 'webpack', 'eslint', 'oxlint', 'prisma',
  'drizzle', 'tailwind', 'css', 'html', 'json', 'yaml', 'toml', 'http', 'https', 'grpc', 'wasm', 'bash', 'pwsh', 'zsh',
  'vim', 'emacs', 'tmux', 'docker', 'k8s', 'redis', 'mysql', 'sqlite', 'mongo', 'postgres', 'nginx', 'linux', 'macos', 'win32',
])

const COMMON_ENGLISH_SENTENCE_STARTERS = new Set([
  'user', 'owner', 'prefer', 'prefers', 'preferred', 'like', 'likes', 'liked', 'love', 'loves', 'use', 'uses', 'used',
  'drink', 'drinks', 'eat', 'eats', 'live', 'lives', 'work', 'works', 'avoid', 'avoids', 'always', 'never', 'please',
  'does', 'do', 'did', 'the', 'this', 'that', 'these', 'those', 'when', 'if', 'keep', 'keeps', 'want', 'wants', 'need', 'needs',
])

const ENGLISH_STOP_WORDS = new Set([
  ...COMMON_ENGLISH_SENTENCE_STARTERS,
  'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'about', 'after', 'before', 'very', 'really', 'just',
  'will', 'would', 'should', 'could', 'must', 'can', 'may', 'might', 'not', 'but', 'are', 'was', 'were', 'been', 'being',
  'has', 'have', 'had', 'its', 'their', 'they', 'them', 'our', 'you', 'your', 'his', 'her', 'she', 'him', 'all', 'any',
  'also', 'only', 'more', 'most', 'some', 'such', 'than', 'then', 'too', 'out', 'off', 'now', 'here', 'there',
])

function extractTechnicalAnchors(text: string, allowPlainEnglishWords = false): string[] {
  const anchors = new Set<string>()
  const normalized = text.normalize('NFKC')
    .replace(/c\+\+/giu, ' c++ ')
    .replace(/c#/giu, ' c# ')
    .replace(/f#/giu, ' f# ')
    .replace(/\.net\b/giu, ' .net ')
  const re = /(?:c\+\+|c#|f#|\.net|[a-z][a-z0-9_.+-]{1,}|\d+(?:\.\d+)?)/giu
  let match: RegExpExecArray | null
  while ((match = re.exec(normalized)) !== null) {
    const raw = match[0]
    const clean = raw.toLowerCase().replace(/^[.+-]+|[.+-]+$/gu, '')
    if (!(clean.length >= 2 || /\d/u.test(clean) || clean === 'c#' || clean === 'f#')) continue
    if (!allowPlainEnglishWords) {
      anchors.add(clean)
      continue
    }
    const isGenuineTech = /\d|[_.+#-]/u.test(clean)
      || /^[A-Z]{2,}$/u.test(raw)
      || /[a-z][A-Z]/u.test(raw)
      || KNOWN_TECH_ANCHORS.has(clean)
    if (isGenuineTech) {
      anchors.add(clean)
      continue
    }
    if (/^[A-Z][a-z]+$/u.test(raw)) {
      const before = normalized.slice(0, match.index).trimEnd()
      const atSentenceStart = before.length === 0 || /[.!?。！？\r\n:：]$/u.test(before)
      if (!atSentenceStart || !COMMON_ENGLISH_SENTENCE_STARTERS.has(clean)) {
        anchors.add(clean)
      }
    }
  }
  return [...anchors]
}

function containsTechnicalAnchor(haystackLower: string, anchor: string): boolean {
  if (/^[a-z0-9]+$/u.test(anchor)) {
    return new RegExp(`(?<![a-z0-9_])${anchor}(?![a-z0-9_])`, 'u').test(haystackLower)
  }
  return haystackLower.includes(anchor)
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

const MIN_CONTENT_UNIT_COVERAGE = 0.6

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

  const cleanClauseTopic = topic(stripped)
  const factTopic = topic(proposed)
  if (factTopic.length === 0) return false
  if (cleanClauseTopic === factTopic && negationCount(stripped) === negationCount(proposed)) return true

  if (negationCount(stripped) !== negationCount(proposed)) return false

  if (hasForeignInstructionWords(proposed) && !hasForeignInstructionWords(stripped)) return false
  const strippedLower = stripped.normalize('NFKC').toLowerCase()
  const allowPlainEnglish = !/[\u4E00-\u9FFF]/u.test(proposed) && /[A-Za-z]{2,}/u.test(stripped)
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
  const withoutFences = original.replace(/```[\s\S]*?```/gu, '\n')
  if (topic(proposed).length === 0) return false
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
  if (hasForeignInstructionWords(proposed)) return false
  const withoutFences = original.replace(/```[\s\S]*?```/gu, '\n')
  if (hasForeignInstructionWords(withoutFences) || isHypotheticalOrQuestionClause(withoutFences)) return false
  const stripped = stripNonAssertionFormatting(withoutFences).trim()
  if (stripped.length === 0 || hasForeignInstructionWords(stripped) || isHypotheticalOrQuestionClause(stripped)) return false
  if (sameFact(proposed, old) && matchesWrite(original, proposed)) return true
  const match = /^(?:请)?(?:把)?(.+?)(?:更正为|改成|改为|纠正为)(.+?)[。.!！]*$/u.exec(stripped)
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
  } catch (deniedOrSecret: unknown) {
    // 任一源消息触发密钥阻断或“别记/取消记忆”指令即一票否决；非策略异常继续上抛。
    if (!(deniedOrSecret instanceof Error) || !deniedOrSecret.message.startsWith('memory:')) throw deniedOrSecret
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
  const allowPlainEnglish = !/[\u4E00-\u9FFF]/u.test(proposed) && /[A-Za-z]{2,}/u.test(rawAnchorLower)
  for (const anchor of extractTechnicalAnchors(proposed, allowPlainEnglish)) {
    if (!containsTechnicalAnchor(combinedLower, anchor) && !containsTechnicalAnchor(rawAnchorLower, anchor)) return false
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
  const allowPlainEnglish = !/[\u4E00-\u9FFF]/u.test(proposed) && /[A-Za-z]{2,}/u.test(rawAnchorLower)
  for (const anchor of extractTechnicalAnchors(proposed, allowPlainEnglish)) {
    if (!containsTechnicalAnchor(combinedLower, anchor) && !containsTechnicalAnchor(rawAnchorLower, anchor)) return false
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
  const splitParts = (value: string): string[] => value.split(/[，,；;。\r\n]+|(?<!\.)\.(?=\s|$)/u).map(s => s.trim()).filter(Boolean)

  // 同语种纯英文零重叠或多子句夹带未落地英文子句检查（如 "I like black coffee" -> "User enjoys skydiving"）。
  if (!hasCjk(proposed) && !sourceTexts.some(hasCjk)) {
    const englishTokens = (value: string): string[] => (value.normalize('NFKC').toLowerCase().match(/[a-z0-9_+#.-]{3,}/gu) ?? [])
      .map(t => t.replace(/^[.+-]+|[.+-]+$/gu, ''))
      .filter(t => t.length >= 3 && !ENGLISH_STOP_WORDS.has(t))
    const proposedTokens = englishTokens(proposed)
    if (proposedTokens.length === 0) return false
    const sourceTokens = new Set<string>()
    let sourceClauseCount = 0
    let sourceNormalizedLen = 0
    for (const sourceText of sourceTexts) {
      const withoutFences = sourceText.replace(/```[\s\S]*?```/gu, '\n')
      for (const segment of withoutFences.split(/[。；;\r\n]+|(?<!\.)\.(?=\s|$)/u)) {
        if (isHypotheticalOrQuestionClause(segment)) continue
        const stripped = stripNonAssertionFormatting(segment).trim()
        if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
        const subClauses = stripped.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)
        sourceClauseCount += Math.max(1, subClauses.length)
        sourceNormalizedLen += stripped.replace(/\s+/gu, '').length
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
    const proposedNormalizedLen = proposed.replace(/\s+/gu, '').length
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
    const withoutFences = sourceText.replace(/```[\s\S]*?```/gu, '\n')
    for (const segment of withoutFences.split(/[。；;\r\n]+|(?<!\.)\.(?=\s|$)/u)) {
      if (isHypotheticalOrQuestionClause(segment)) continue
      const stripped = stripNonAssertionFormatting(segment).trim()
      if (stripped.length === 0 || isHypotheticalOrQuestionClause(stripped)) continue
      const subClauses = stripped.split(/[，,]+/u).map(item => item.trim()).filter(Boolean)
      sourceClauseCount += Math.max(1, subClauses.length)
      sourceNormalizedLen += stripped.replace(/\s+/gu, '').length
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
  if (!proposedUnits.some(unit => sourceUnitSet.has(unit))) return true
  const proposedParts = splitParts(proposed)
  const proposedNormalizedLen = proposed.replace(/\s+/gu, '').length
  if (proposedParts.length >= 2 && proposedParts.length > sourceClauseCount && proposedNormalizedLen > sourceNormalizedLen) {
    return proposedParts.some((part) => {
      const partUnits = contentUnits(part)
      return partUnits.length >= 2 && !partUnits.some(unit => sourceUnitSet.has(unit))
    })
  }
  return false
}

const GENERIC_REPLACEMENT_STOP_UNITS = new Set([
  '喜欢', '偏好', '习惯', '用户', '本人', '项目', '使用', '工作', '可以', '不要', '需要', '应该', '目前', '当前', '现在', '一直', '非常', '比较', '这个', '那个', '以后',
])

const NEGATED_CORRECTION_INTENT_RE = new RegExp([
  String.raw`(?:不要|别|勿|不许|无需|不用|不是要|并非要|并不是要|没要|没打算|\b(?:don't|do\s+not|never)\b)\s*`,
  String.raw`(?:(?:把|将)[^，,。；;！？!?\r\n]{0,24})?`,
  String.raw`(?:改(?:掉|成|为|变)?|更正|修改|更新|换(?:成|掉|用)?|纠正|替换|update|correct|change|replace|switch)`,
].join(''), 'giu')

const EXPLICIT_CORRECTION_INTENT_RE = new RegExp([
  String.raw`(?:改|更正|修改|更新|换(?:成|用|了)|纠正|替换|不再|不是.{1,40}而是|搬到|`,
  String.raw`\b(?:update|correct|change|replace|switch(?:ed)?)\b)`,
].join(''), 'iu')

const HEALTH_SAFETY_TERM_PATTERN =
  '(?:过敏|禁忌|忌口|哮喘|病史|病历|诊断|疾病|血压|血糖|确诊|患有|住院|用药|药物|急救药|青霉素|癫痫|胰岛素|心脏病|糖尿病|高血压|血型'
  + '|\\b(?:allergy|allergic|medical|diagnosis|medication|asthma|diabetes|epilepsy|penicillin|insulin|blood\\s+pressure|blood\\s+sugar)\\b)'

const PROTECTED_HEALTH_SAFETY_RE = new RegExp(HEALTH_SAFETY_TERM_PATTERN, 'iu')
const PROTECTED_HEALTH_SAFETY_GLOBAL_RE = new RegExp(HEALTH_SAFETY_TERM_PATTERN, 'giu')
const GENERIC_HEALTH_LABEL_RE = new RegExp(
  '(?:过敏|禁忌|忌口|病史|病历|诊断|疾病|确诊|患有|住院|用药|药物|急救药|记录|史'
  + '|\\b(?:allergy|allergic|medical|diagnosis|medication|history|severe|mild|has|have|user|owner'
  + '|doctor|physician|nurse|hospital|clinic|patient|health|healthy|body|condition|issue|problem'
  + '|advice|advised|advise|recommend|recommended|recommends|suggest|suggested|suggests'
  + '|carry|carrying|bring|bringing|take|taking|avoid|careful|attention|note|noted|remind|reminder'
  + '|habit|daily|symptom|symptoms|prescription|treatment|checkup|followup|emergency|always|keep)\\b)',
  'giu',
)
const HEALTH_STOP_WORDS_RE = new RegExp(
  '(?:随身携带|随身|带药|备药|吃药|服药|打针|治疗|检查|复查|复诊|就诊|就医|看病'
  + '|医生|医师|大夫|护士|医院|诊所|患者|病患|医嘱|处方'
  + '|建议|提醒|叮嘱|嘱咐|要求|提示|注意|留意|小心|避免|尽量|应该|应当|最好|必须|务必'
  + '|情况|问题|身体|健康|习惯|状态|日常|病情|症状|发作|反应|定期|每天|每日|按时|及时'
  + '|我|你|他|她|它|用户|本人|的|对|在|有|是|很|较|非常|严重|重度|轻度|平时|目前|当前|现在'
  + '|今天|昨天|去年|今年|已经|需要|携带|不能|绝不能|不要|不|吃|喝|都|和|与|及|、|，|,|。|：|:|！|!)',
  'gu',
)

function extractSpecificHealthTerms(text: string): string[] {
  const cleaned = text.normalize('NFKC').toLowerCase()
    .replace(GENERIC_HEALTH_LABEL_RE, ' ')
    .replace(HEALTH_STOP_WORDS_RE, ' ')
  const terms = new Set<string>()
  for (const run of cleaned.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length < 2) continue
    terms.add(run)
    for (let i = 0; run.length >= 3 && i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2))
    }
  }
  for (const word of cleaned.match(/[a-z0-9_+-]{3,}/gu) ?? []) {
    if (!ENGLISH_STOP_WORDS.has(word)) terms.add(word)
  }
  return [...terms]
}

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

function inferReplacementSlots(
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
  const hasPositiveCorrection = EXPLICIT_CORRECTION_INTENT_RE.test(positiveSource)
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
  if (isDirectSafeCandidate()) {
    const oldPersonalSlots = [...oldSlots].filter(slot => slot.startsWith('personal:'))
    const proposedPersonalSlots = [...proposedSlots].filter(slot => slot.startsWith('personal:'))
    const hasDisjointPersonalSlots = oldPersonalSlots.length > 0
      && !proposedPersonalSlots.some(slot => oldSlots.has(slot))
    if (!hasDisjointPersonalSlots) return true
  }
  const oldMetaText = [oldRecord.text, oldRecord.topic ?? '', ...(oldRecord.tags ?? [])].join(' ')
  const oldAnchors = new Set(extractTechnicalAnchors(oldMetaText, true))
  const candidateAnchors = [
    ...extractTechnicalAnchors(sourceText, true),
    ...extractTechnicalAnchors(proposed, true),
  ]
  if (candidateAnchors.some(anchor => oldAnchors.has(anchor))) return true
  const oldUnits = new Set(contentUnits(oldMetaText).filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)))
  if (oldUnits.size === 0) return false
  const candidateUnits = new Set(
    [...contentUnits(sourceText), ...contentUnits(proposed)].filter(unit => !GENERIC_REPLACEMENT_STOP_UNITS.has(unit)),
  )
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
