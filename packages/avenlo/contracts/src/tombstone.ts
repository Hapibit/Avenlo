/**
 * Avenlo 跨包共享零明文墓碑归一化、说话人前缀剥离与 SHA-256 / 双元组摘要原语。
 * 统一 `memory` 与 `qq` 写入与校验口径，同时兼容半角 `:`、兼容冒号与全角 `：` 并保留 URL 与盘符原文。
 */
import { createHash } from 'node:crypto'

/** 单行前导说话人标签匹配正则（兼容半角 `:` + 空白、全角 `：` 与短 ASCII 无空格冒号，保留 URL、mailto 与盘符）。 */
export const SPEAKER_PREFIX_RE =
  /^(?!https?:\/\/|ftp:\/\/|file:\/\/|mailto:)(?:[^\r\n:：]{1,32}(?::\s+|：(?!\/\/)\s*)|[A-Za-z][A-Za-z0-9_-]{0,23}:(?![/\\]))/u

const ZERO_WIDTH_FORMAT_RE = /\p{Default_Ignorable_Code_Point}/gu
const COMPAT_COLON_RE = /[\uFE13\uFE55]/gu
const HAN_INTERPUNCT_RE = /(?<=\p{Script=Han})[\p{P}\p{S}\s]+(?=\p{Script=Han})/gu
const MAX_SHINGLE_DIGEST_CACHE = 4096
const shingleDigestCache = new Map<string, string>()

const SHINGLE_STOPWORDS: ReadonlySet<string> = new Set([
  '我的', '你的', '他的', '她的', '我们', '自己', '什么', '多少', '哪个', '哪些', '哪里',
  '在哪', '是否', '有没有', '是不是', '怎么', '怎样', '为何', '为什么', '之前', '以前',
  '曾经', '现在', '目前', '请问', '告诉', '记得', '遗忘', '忘记', '删除', '记住', '记录',
  'the', 'is', 'are', 'was', 'were', 'am', 'my', 'your', 'our', 'what', 'which', 'who',
  'where', 'when', 'how', 'did', 'do', 'does', 'have', 'has', 'had', 'tell', 'remember', 'forget',
])

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function stripFormatChars(text: string): string {
  return text.replace(ZERO_WIDTH_FORMAT_RE, '')
}

/**
 * 计算词元或实体键的截断 SHA-256 十六进制摘要（带 4096 条有界缓存）。
 * @param key - 已加域前缀的摘要键（如 `tok:word`、`han:过敏`、`ent:foo`）。
 * @returns 16 位小写十六进制摘要字符串。
 */
export function shingleDigestHex(key: string): string {
  const cached = shingleDigestCache.get(key)
  if (cached !== undefined) return cached
  const digest = sha256Hex(key).slice(0, 16)
  if (shingleDigestCache.size >= MAX_SHINGLE_DIGEST_CACHE) {
    const oldest = shingleDigestCache.keys().next().value
    if (oldest !== undefined) shingleDigestCache.delete(oldest)
  }
  shingleDigestCache.set(key, digest)
  return digest
}

/**
 * 按行清理不可见格式字符、映射兼容展示冒号（`︓` / `﹕` -> `:`）并剥离可选前导说话人标签，保留 URL、mailto 与盘符。
 * @param text - 原始输入文本。
 * @returns 剥离前导说话人标签后的多行规范文本。
 */
export function stripLeadingSpeakerPrefixes(text: string): string {
  return stripFormatChars(text)
    .replace(COMPAT_COLON_RE, ':')
    .split(/\r?\n/u)
    .map(line => line.trim().replace(SPEAKER_PREFIX_RE, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

/**
 * 对事实正文执行有限同义规范化（统一 NFKC、locale 无关小写、去空白、去末尾标点以及 `用户/我`、`偏好/喜欢` 前缀）。
 * @param text - 待规范化的事实文本。
 * @returns 保留技术标识符与否定词差异的规范化字符串。
 */
export function canonicalFactText(text: string): string {
  const literal = stripFormatChars(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, '')
    .replace(/[，。！？、；：,.!?;:]+$/u, '')
  return literal.replace(/^(?:用户|我)/u, '').replace(/^不偏好/u, '不喜欢').replace(/^偏好/u, '喜欢')
}

/**
 * 生成用于零明文墓碑精确哈希比对的规范化文本（先去不可见字符、剥离前导说话人标签并收拢汉字间插字标点/空白）。
 * @param text - 原始记忆正文或待校验查询文本。
 * @returns 用于计算墓碑 SHA-256 哈希的规范化文本。
 */
export function normalizeForTombstoneHash(text: string): string {
  const collapsed = stripLeadingSpeakerPrefixes(text).replace(HAN_INTERPUNCT_RE, '')
  return canonicalFactText(collapsed)
    .replace(/[\s，。！？、；："'`~()[\]{}<>《》【】,.!?;:]+/gu, ' ')
    .trim()
}

/**
 * 计算输入文本经归一化与说话人前缀剥离后的零明文 SHA-256 墓碑内容哈希。
 * @param text - 原始记忆正文或待校验查询文本。
 * @returns 64 位小写 SHA-256 十六进制哈希；归一化为空串时返回空字符串。
 */
export function computeTombstoneContentHash(text: string): string {
  const norm = normalizeForTombstoneHash(text)
  if (norm.length === 0) return ''
  return sha256Hex(norm)
}

/**
 * 提取文本经归一化与说话人前缀剥离后的零明文词元与中文双元组哈希摘要（最多 48 条）。
 * @param text - 原始记忆正文或待校验查询文本。
 * @returns 去重且截断至 48 项的 16 位十六进制 shingle 摘要数组。
 */
export function extractTombstoneShingleDigests(text: string): string[] {
  const cleaned = stripLeadingSpeakerPrefixes(text)
    .normalize('NFKC')
    .replace(ZERO_WIDTH_FORMAT_RE, '')
    .toLowerCase()
    .replace(HAN_INTERPUNCT_RE, '')
    .replace(/(?:^|[\s，。！？、；：])(?:用户(?!名|端|组|量|数)(?:的)?|咱(?:的)?|我(?!们)(?:的)?)/gu, ' ')
    .replace(/(?:请问|告诉我|你还记得|我之前|什么是|是多少|是什么|在哪儿|在哪里|吗|呢|吧|啊)/gu, ' ')
  const digests = new Set<string>()

  const latinWords = (cleaned.match(/[a-z0-9._@-]{2,}/gu) ?? []).filter(w => !SHINGLE_STOPWORDS.has(w))
  for (let i = 0; i < latinWords.length; i += 1) {
    const word = latinWords[i]
    if (word === undefined) continue
    digests.add(shingleDigestHex(`tok:${word}`))
    const nextWord = latinWords[i + 1]
    if (nextWord !== undefined) digests.add(shingleDigestHex(`bi:${word}_${nextWord}`))
  }

  for (const hanSpan of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (hanSpan.length <= 2) {
      if (!SHINGLE_STOPWORDS.has(hanSpan)) digests.add(shingleDigestHex(`han:${hanSpan}`))
      continue
    }
    for (let i = 0; i <= hanSpan.length - 2; i += 1) {
      const bg = hanSpan.slice(i, i + 2)
      if (!SHINGLE_STOPWORDS.has(bg)) digests.add(shingleDigestHex(`han:${bg}`))
    }
  }
  return [...digests].slice(0, 48)
}
