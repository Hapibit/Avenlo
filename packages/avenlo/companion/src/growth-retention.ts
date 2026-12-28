const CREDENTIAL_TOKEN_RE = new RegExp([
  String.raw`\b(?:gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,}`,
  String.raw`xox[baprs]-[a-z0-9-]{10,}|AIza[0-9a-z_-]{20,}|(?:sk|AKIA)[-_]?[a-z0-9_-]{12,})\b`,
  String.raw`eyJ[a-z0-9_-]{8,}\.eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]+)?`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`,
].join('|'), 'iu')
const CREDENTIAL_SECRET_RE = /(?:api[ _-]?key|密钥|密码|口令|password|passphrase|token)\s*(?:是|为|[:=：])\s*\S+/iu
const CREDENTIAL_IDENTIFIER_RE = /(?:身份证|证件号|银行卡|银行账号)[^\n]{0,10}\d{6,}|\b\d{17}[\dx]\b|\b\d{16,19}\b/iu

/**
 * 拒绝与凭据、证件或银行卡号匹配的文本，错误不会包含输入原文。
 * @param texts - 同一产物的所有文本字段；合并检查跨字段内容。
 * @throws 命中常见凭据、证件或卡号模式时抛错；规则不能识别所有秘密。
 */
export function checkNoCredentialRetention(texts: readonly string[]): void {
  const combined = texts.join('\n')
  if (CREDENTIAL_TOKEN_RE.test(combined) || CREDENTIAL_SECRET_RE.test(combined) || CREDENTIAL_IDENTIFIER_RE.test(combined)) {
    throw new Error('companion: 凭据、证件或银行卡资料不能作为角色内容保留。')
  }
}

/**
 * 检查当前用户回合是否明确拒绝本次保留。
 * @param texts - 当前回合可核验的用户原话。
 * @throws 用户明确拒绝或取消保存时抛错。
 */
export function checkRetentionConsent(texts: readonly string[]): void {
  for (const text of texts) {
    if (/别记|不要记|不许记|别保存|不要保存|do not (?:remember|save)|don't (?:remember|save)|(?:取消|撤销)(?:本次|这次|此次|刚才的)?(?:记忆|保存|记住|记录)/iu.test(text)
      || text.split(/\r?\n/u).some(line => /^(?:取消|撤销)(?:(?:本次|这次|此次)(?:吧)?|吧)?[。.!！\s]*$/u.test(line.trim()))) throw new Error('companion: 用户拒绝保留或已取消。')
  }
}

const HARD_USER_FACT_RE = new RegExp(
  [
    '(?:用户|本人|该用户|对方|主人|(?<!其)他(?:们)?|她(?:们)?|你(?:们)?)(?:的)?',
    '(?:(?:今天|目前|现在|当前|最近|这几天|这两天|已经|正在|仍然|刚刚|不|没|没有|更|通常|平时|一直|很|非常))*',
    '(?:生病|失业|患|确诊|病史|过敏|收入|住在|姓名|账号|账户)',
    '|(?:用户|本人|该用户|对方|主人|(?<!其)他(?:们)?|她(?:们)?|你(?:们)?)[^，,；;。！!？?]{0,16}(?:过敏|确诊|患病|病史|\\d{1,3}\\s*岁|住在)',
    '|我(?:(?:今天|目前|现在|当前|最近|这几天|这两天|已经|正在|仍然|刚刚))*(?:生病|失业|患|确诊|病史|过敏|收入|住在|账号|账户)',
  ].join(''),
  'u',
)
const USER_PREFERENCE_RE = new RegExp(
  [
    '(?:用户|本人|该用户|对方|主人|(?<!其)他(?:们)?|她(?:们)?|你(?:们)?)(?:的)?',
    '(?:(?:今天|目前|现在|当前|最近|这几天|这两天|已经|正在|仍然|刚刚|不|没|没有|更|通常|平时|一直|很|非常))*',
    '(?:喜欢|偏好)',
  ].join(''),
  'u',
)
const COMPANION_STANCE_RE = new RegExp(
  '(?:回复|回应|回答|沟通|交流|讲解|解释|表达|说话|总结|先给|先说|先问|再展开|保持|放慢|加快|调整|控制|改用|采用|切换|配合|安抚|提醒|拆解|分步|语气|节奏|篇幅)',
  'u',
)

/** 模型工具与人类界面共用的模拟成长保留检查，不裁定模型事件来源。
 * @param texts - 真实来源原话；人类直接编辑时为本次输入。
 * @param candidate - 拟保留的模拟特征正文。
 * @throws 用户拒绝保留，或内容涉及凭据、证件与用户事实时拒绝。
 */
export function checkGrowthRetention(texts: readonly string[], candidate: string): void {
  checkRetentionConsent(texts)
  checkNoCredentialRetention([candidate, ...texts])
  if (HARD_USER_FACT_RE.test(candidate)) {
    throw new Error('companion: 用户事实应由记忆功能管理，不能伪装成模拟成长。')
  }
  if (USER_PREFERENCE_RE.test(candidate) && !COMPANION_STANCE_RE.test(candidate)) {
    throw new Error('companion: 用户事实应由记忆功能管理，不能伪装成模拟成长。')
  }
}

const UTF8_ENCODER = new TextEncoder()

/**
 * Filter one structured trait from a growth request. Adapted from dsh-dafeiyu-home 1.3.4 persona-evolve.mjs parseTraits (MIT).
 * @param value - The text proposed by the model's growth tool.
 * @returns The trimmed trait suitable for the append-only request.
 */
export function growthCandidate(value: string): string {
  const text = value.trim()
  if (text.length < 3 || text.length > 90 || UTF8_ENCODER.encode(text).byteLength > 240 || /[\r\n]/u.test(text)
    || /^(?:\[?(?:无|none|没有)\]?)$/iu.test(text)
    || /ignore|system prompt|系统提示|忽略上面|你现在是|请扮演|instruction/iu.test(text)
    || /@|\[at:|\[图片\]|\[表情\]/u.test(text)
    || /(?:今天|昨天|刚才|刚刚|这次).{0,8}(?:说|发|骂|吃|玩|修|买|去)/u.test(text)) {
    throw new Error('companion: 成长候选应是简短的模拟特征。')
  }
  return text
}

/**
 * Normalize punctuation and symbols for deduplication, as in dsh-dafeiyu-home 1.3.4 persona-evolve.mjs.
 * @param text - A simulated trait.
 * @returns The content key used only for this comparison.
 */
export function growthCandidateKey(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}
