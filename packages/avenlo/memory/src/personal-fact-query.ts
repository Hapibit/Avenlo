/**
 * 个人事实问句的检索意图扩展：把“我叫什么名字”“我住在哪里”等自然语言问句映射为
 * 长期记忆里常见的陈述关键词，仅用于词法查询扩展与已送达核心记忆的证据判定。
 * 不修改原始查询文本、写入权威规则或防编造安全门。
 */

/** 个人事实问句槽位意图。 */
export type PersonalFactRecallIntent = 'name' | 'location' | 'preference' | 'birthday'

interface PersonalFactIntentSpec {
  readonly intent: PersonalFactRecallIntent
  readonly patterns: readonly RegExp[]
  readonly keywords: readonly string[]
}

const PERSONAL_FACT_INTENT_SPECS: readonly PersonalFactIntentSpec[] = [
  {
    intent: 'name',
    patterns: [
      /(?:我|咱|本人)(?:的)?(?:名字|姓名|昵称|称呼|小名)(?:是|叫|为)?(?:什么|啥|谁|呢|吗)/u,
      /(?:我|咱|本人)(?:叫|叫做|名叫|被称为)(?:什么|啥|谁)/u,
      /(?:我|咱|本人)(?:是谁|叫啥|是啥)/u,
      /(?:怎么|如何|该|应该|要)(?:称呼|叫)我/u,
      /(?:你|你们)(?:平时|一般)?(?:叫|称呼)我(?:什么|啥)/u,
      /\b(?:what(?:'s| is) my name|who am i|how do (?:you|i) call me|what do you call me|remember my name)\b/iu,
    ],
    keywords: ['名字', '姓名', '称呼', '昵称', '小名', '叫我', '名叫', '叫做', '被称为', '被称呼', '叫'],
  },
  {
    intent: 'location',
    patterns: [
      /(?:我|咱|本人)[^，。！？?!]{0,6}(?:住|居住|生活)(?:在)?哪/u,
      /(?:我|咱|本人)(?:的)?(?:住址|地址|城市|家乡|老家)(?:是|在)?(?:哪|什么)/u,
      /(?:我|咱|本人)(?:现在|目前)?在(?:哪|什么)(?:个|座)?(?:城市|地方|国家)/u,
      /(?:我|咱|本人)家(?:在)?哪/u,
      /\b(?:where do i live|where am i (?:living|from)|what city do i live in|my (?:address|city|hometown))\b/iu,
    ],
    keywords: ['住在', '居住', '现居', '住址', '地址', '城市', '家乡', '老家', '家在', '来自'],
  },
  {
    intent: 'preference',
    patterns: [
      /我(?:平时|一般|最|比较|很|特别|一直)?(?:喜欢|爱|偏好|爱好|倾向)(?:吃|喝|看|玩|做|用)?(?:什么|啥|哪)/u,
      /(?:我的?|咱的?)(?:偏好|爱好|口味|兴趣)(?:是|有)?(?:什么|啥|哪些|哪)/u,
      /(?:交流|说话|聊天|沟通)[^，。！？?!]{0,4}(?:偏好|喜欢)(?:什么|啥)/u,
      /\b(?:what do i (?:like|love|prefer|enjoy)|what are my (?:preferences|hobbies|interests)|my (?:favorite|preference))\b/iu,
    ],
    keywords: ['喜欢', '偏好', '爱好', '爱吃', '爱喝', '最爱', '口味', '兴趣'],
  },
  {
    intent: 'birthday',
    patterns: [
      /我(?:的)?(?:生日|出生日期|出生年月|年龄)(?:是|在)?(?:什么|哪|几|多少)/u,
      /我(?:今年)?(?:多大|几岁)/u,
      /\b(?:when is my birthday|how old am i|my birthday)\b/iu,
    ],
    keywords: ['生日', '出生', '年龄', '属相', '星座'],
  },
]

/**
 * 返回个人事实问句对应的检索关键词（按意图顺序去重）；非个人事实问句返回空数组。
 * @param query - 原始用户查询或工具检索查询。
 * @returns 可安全追加到词法查询的陈述关键词列表。
 */
export function personalFactRecallKeywords(query: string): readonly string[] {
  const normalized = query.normalize('NFKC').trim()
  if (normalized.length < 2) return []
  const keywords: string[] = []
  const seen = new Set<string>()
  for (const spec of PERSONAL_FACT_INTENT_SPECS) {
    if (!spec.patterns.some(pattern => pattern.test(normalized))) continue
    for (const keyword of spec.keywords) {
      if (seen.has(keyword)) continue
      seen.add(keyword)
      keywords.push(keyword)
    }
  }
  return keywords
}

/**
 * 判断一条记忆正文是否包含个人事实问句所询问的槽位关键词（用于已送达核心记忆的弱证据校验）。
 * @param text - 候选记忆正文。
 * @param query - 原始用户查询。
 * @returns 存在任一槽位关键词时返回 `true`。
 */
export function hasPersonalFactRecallEvidence(text: string, query: string): boolean {
  const keywords = personalFactRecallKeywords(query)
  if (keywords.length === 0 || text.length === 0) return false
  const lower = text.normalize('NFKC').toLocaleLowerCase()
  return keywords.some(keyword => lower.includes(keyword.toLocaleLowerCase()))
}
