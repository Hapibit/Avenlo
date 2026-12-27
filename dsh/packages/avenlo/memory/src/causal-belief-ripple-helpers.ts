/**
 * 因果信念波纹引擎的纯浏览器安全辅助模块（零 Node.js 内置依赖）。
 * 负责实体锚点抽取、过渡词/反转词识别、IDF 门控、作用域谱系匹配与纯贝叶斯反驳计算。
 */
import type { MemoryBeliefState, MemoryScope } from './types.ts'

/** 参与实体锚点抽取的最小输入结构。 */
export interface RippleAnchorSource {
  readonly text: string
  readonly tags?: readonly string[] | undefined
  readonly topic?: string | undefined
  readonly slotKey?: string | undefined
  readonly globs?: readonly string[] | undefined
}

/** 单次因果波纹分析解析出的锚点集合。 */
export interface ResolvedRippleAnchors {
  readonly newAnchors: Set<string>
  readonly departedAnchors: Set<string>
  readonly reversalSharedAnchors: Set<string>
  readonly activeNewAnchors: readonly string[]
}

/** 匹配否定、过敏、忌口或停用等反转语义的正则表达式。 */
export const AVOIDANCE_OR_REVERSAL_RE = new RegExp([
  String.raw`(?:过敏|忌口|不再(?:用|去|住|吃|喝)?|讨厌|禁用|避免|戒掉|`,
  String.raw`allergic\s+to|no\s+longer|stop\s+using|avoid)`,
].join(''), 'iu')

/** 匹配历史过去式表述（避免误将已标注为过去的记忆视为当前矛盾）的正则表达式。 */
export const HISTORICAL_PAST_RE = /(?:以前曾|曾经|过去曾|当年|used\s+to|previously|formerly)/iu

const TRANSITION_FROM_RE = new RegExp([
  String.raw`(?:从|由|把|originally|switched\s+from|migrated\s+from|moved\s+from)\s*`,
  String.raw`([a-z0-9._-]+|[\p{Script=Han}]{2,8})\s*`,
  String.raw`(?:搬(?:去|到)|迁(?:移)?(?:到|往)|切(?:换)?(?:到|为|成)|换(?:成|用|到)|改(?:成|用|为)|to|->|→)`,
].join(''), 'iu')
const INSTEAD_OF_RE = /(?:instead\s+of|替代|放弃|不再使用)\s*([a-z0-9._-]+|[\p{Script=Han}]{2,8})/iu

const CJK_LOCATION_ENTITY_RE = new RegExp([
  '(?:北京|上海|深圳|广州|杭州|成都|武汉|南京|西安|苏州|重庆|天津|厦门|青岛|大连|长沙|郑州|合肥|福州|昆明|沈阳|哈尔滨|珠海|宁波|无锡|济南|',
  '东京|新加坡|伦敦|香港|台北|首尔|西雅图|',
  '朝阳|海淀|浦东|徐汇|国贸|中关村|望京|静安|南山|福田|余杭|西湖|天河|陆家嘴|五道口|三里屯|高新区|滨江|张江|后海|科技园)',
].join(''), 'gu')
const CJK_DIET_ENTITY_RE = new RegExp([
  '(?:花生|坚果|海鲜|贝壳|虾蟹|素食|牛奶|乳糖|麸质|小麦|大豆|芝麻|鸡蛋|芒果|草莓|',
  '美式咖啡|冷萃咖啡|黑咖啡|咖啡|美式|拿铁|乌龙茶|绿茶|红茶|抹茶|酒精|辣椒|香菜|洋葱|大蒜)',
].join(''), 'gu')

interface BilingualAnchorTarget {
  readonly prefix: 'loc' | 'diet' | 'tech'
  readonly canonical: string
}

const BILINGUAL_ANCHOR_EQUIV: Readonly<Record<string, BilingualAnchorTarget>> = {
  // 高影响城市/地域锚点（ZH <-> EN）
  上海: { prefix: 'loc', canonical: 'shanghai' },
  shanghai: { prefix: 'loc', canonical: 'shanghai' },
  北京: { prefix: 'loc', canonical: 'beijing' },
  beijing: { prefix: 'loc', canonical: 'beijing' },
  东京: { prefix: 'loc', canonical: 'tokyo' },
  tokyo: { prefix: 'loc', canonical: 'tokyo' },
  深圳: { prefix: 'loc', canonical: 'shenzhen' },
  shenzhen: { prefix: 'loc', canonical: 'shenzhen' },
  杭州: { prefix: 'loc', canonical: 'hangzhou' },
  hangzhou: { prefix: 'loc', canonical: 'hangzhou' },
  广州: { prefix: 'loc', canonical: 'guangzhou' },
  guangzhou: { prefix: 'loc', canonical: 'guangzhou' },
  成都: { prefix: 'loc', canonical: 'chengdu' },
  chengdu: { prefix: 'loc', canonical: 'chengdu' },
  武汉: { prefix: 'loc', canonical: 'wuhan' },
  wuhan: { prefix: 'loc', canonical: 'wuhan' },
  南京: { prefix: 'loc', canonical: 'nanjing' },
  nanjing: { prefix: 'loc', canonical: 'nanjing' },
  西安: { prefix: 'loc', canonical: 'xian' },
  xian: { prefix: 'loc', canonical: 'xian' },
  苏州: { prefix: 'loc', canonical: 'suzhou' },
  suzhou: { prefix: 'loc', canonical: 'suzhou' },
  新加坡: { prefix: 'loc', canonical: 'singapore' },
  singapore: { prefix: 'loc', canonical: 'singapore' },
  伦敦: { prefix: 'loc', canonical: 'london' },
  london: { prefix: 'loc', canonical: 'london' },
  香港: { prefix: 'loc', canonical: 'hongkong' },
  hongkong: { prefix: 'loc', canonical: 'hongkong' },
  台北: { prefix: 'loc', canonical: 'taipei' },
  taipei: { prefix: 'loc', canonical: 'taipei' },
  首尔: { prefix: 'loc', canonical: 'seoul' },
  seoul: { prefix: 'loc', canonical: 'seoul' },
  西雅图: { prefix: 'loc', canonical: 'seattle' },
  seattle: { prefix: 'loc', canonical: 'seattle' },
  // 过敏/饮食禁忌锚点（ZH <-> EN）
  花生: { prefix: 'diet', canonical: 'peanut' },
  peanut: { prefix: 'diet', canonical: 'peanut' },
  peanuts: { prefix: 'diet', canonical: 'peanut' },
  坚果: { prefix: 'diet', canonical: 'nut' },
  nut: { prefix: 'diet', canonical: 'nut' },
  nuts: { prefix: 'diet', canonical: 'nut' },
  海鲜: { prefix: 'diet', canonical: 'seafood' },
  seafood: { prefix: 'diet', canonical: 'seafood' },
  贝壳: { prefix: 'diet', canonical: 'shellfish' },
  shellfish: { prefix: 'diet', canonical: 'shellfish' },
  虾蟹: { prefix: 'diet', canonical: 'shrimp' },
  shrimp: { prefix: 'diet', canonical: 'shrimp' },
  素食: { prefix: 'diet', canonical: 'vegetarian' },
  vegetarian: { prefix: 'diet', canonical: 'vegetarian' },
  vegan: { prefix: 'diet', canonical: 'vegetarian' },
  牛奶: { prefix: 'diet', canonical: 'milk' },
  milk: { prefix: 'diet', canonical: 'milk' },
  dairy: { prefix: 'diet', canonical: 'milk' },
  乳糖: { prefix: 'diet', canonical: 'lactose' },
  lactose: { prefix: 'diet', canonical: 'lactose' },
  麸质: { prefix: 'diet', canonical: 'gluten' },
  gluten: { prefix: 'diet', canonical: 'gluten' },
  小麦: { prefix: 'diet', canonical: 'wheat' },
  wheat: { prefix: 'diet', canonical: 'wheat' },
  大豆: { prefix: 'diet', canonical: 'soy' },
  soy: { prefix: 'diet', canonical: 'soy' },
  soybean: { prefix: 'diet', canonical: 'soy' },
  芝麻: { prefix: 'diet', canonical: 'sesame' },
  sesame: { prefix: 'diet', canonical: 'sesame' },
  鸡蛋: { prefix: 'diet', canonical: 'egg' },
  egg: { prefix: 'diet', canonical: 'egg' },
  eggs: { prefix: 'diet', canonical: 'egg' },
  芒果: { prefix: 'diet', canonical: 'mango' },
  mango: { prefix: 'diet', canonical: 'mango' },
  草莓: { prefix: 'diet', canonical: 'strawberry' },
  strawberry: { prefix: 'diet', canonical: 'strawberry' },
  咖啡: { prefix: 'diet', canonical: 'coffee' },
  美式咖啡: { prefix: 'diet', canonical: 'coffee' },
  冷萃咖啡: { prefix: 'diet', canonical: 'coffee' },
  黑咖啡: { prefix: 'diet', canonical: 'coffee' },
  coffee: { prefix: 'diet', canonical: 'coffee' },
  espresso: { prefix: 'diet', canonical: 'coffee' },
  拿铁: { prefix: 'diet', canonical: 'latte' },
  latte: { prefix: 'diet', canonical: 'latte' },
  酒精: { prefix: 'diet', canonical: 'alcohol' },
  alcohol: { prefix: 'diet', canonical: 'alcohol' },
  辣椒: { prefix: 'diet', canonical: 'chili' },
  chili: { prefix: 'diet', canonical: 'chili' },
  香菜: { prefix: 'diet', canonical: 'cilantro' },
  cilantro: { prefix: 'diet', canonical: 'cilantro' },
  coriander: { prefix: 'diet', canonical: 'cilantro' },
  洋葱: { prefix: 'diet', canonical: 'onion' },
  onion: { prefix: 'diet', canonical: 'onion' },
  onions: { prefix: 'diet', canonical: 'onion' },
  大蒜: { prefix: 'diet', canonical: 'garlic' },
  garlic: { prefix: 'diet', canonical: 'garlic' },
  // 常见技术栈等价词（ZH <-> EN / 别名归一）
  postgres: { prefix: 'tech', canonical: 'postgresql' },
  postgresql: { prefix: 'tech', canonical: 'postgresql' },
  'node.js': { prefix: 'tech', canonical: 'node' },
  nodejs: { prefix: 'tech', canonical: 'node' },
  'next.js': { prefix: 'tech', canonical: 'nextjs' },
  nextjs: { prefix: 'tech', canonical: 'nextjs' },
  k8s: { prefix: 'tech', canonical: 'kubernetes' },
  kubernetes: { prefix: 'tech', canonical: 'kubernetes' },
  容器编排: { prefix: 'tech', canonical: 'kubernetes' },
  微服务: { prefix: 'tech', canonical: 'microservice' },
  microservice: { prefix: 'tech', canonical: 'microservice' },
  microservices: { prefix: 'tech', canonical: 'microservice' },
  消息队列: { prefix: 'tech', canonical: 'mq' },
  负载均衡: { prefix: 'tech', canonical: 'loadbalancer' },
  链路追踪: { prefix: 'tech', canonical: 'tracing' },
}

const RIPPLE_STOPWORDS = new Set([
  '用户', '我们', '自己', '已经', '目前', '现在', '以前', '曾经', '喜欢', '爱吃', '习惯',
  '经常', '总是', '平时', '默认', '使用', '统一', '需要', '注意', '避免', '过敏', '忌口',
  '不再', '换成', '改成', '搬到', '搬去', '迁到', '执行', '运行', '工作', '定居', '常驻',
  '住在', '生活', '朋友', '周末', '附近', '项目', '脚本', '构建', '工具', '依赖', '管理',
  '严重', '同样', '一家', '不错', '推荐', '远程', '办公', '查出', '必点', '三期', '约朋友',
  '代码', '系统', '模式', '检查', '步骤', '偏好', '规则', '记录', '方案',
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'user', 'prefers', 'always',
  'usually', 'using', 'used', 'work', 'works', 'project', 'default', 'build', 'run',
  'in', 'on', 'at', 'to', 'of', 'by', 'as', 'or', 'an', 'is', 'am', 'are', 'was', 'were', 'be', 'been',
  'my', 'me', 'we', 'us', 'our', 'you', 'your', 'it', 'its', 'they', 'them', 'their', 'he', 'she',
  'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could', 'should',
  'not', 'no', 'so', 'if', 'but', 'all', 'now', 'very', 'just', 'also', 'still', 'only',
  'live', 'lives', 'living', 'move', 'moved', 'moving', 'like', 'likes', 'love', 'loves', 'every',
])

const CJK_SPLIT_DELIMS = new RegExp([
  String.raw`(?:已经|目前|现在|喜欢|爱吃|习惯|经常|总是|平时|默认|使用|统一|执行|运行|常去|搬到|搬去|迁到|换成|改成|`,
  String.raw`查出|过敏|忌口|不再|避免|需要|注意|附近|约|在|去|到|从|由|对|把|和|与|及|的|了|着)`,
].join(''), 'gu')

const RIPPLE_TECH_ENTITIES_RE = new RegExp(
  String.raw`\b(?:sqlite|wal|fts5|postgres(?:ql)?|mysql|redis|pnpm|npm|yarn|bun|vite|webpack|tsdown|esbuild|next\.?js|react|vue|svelte|typescript|javascript|node(?:\.js)?|electron|rust|cargo|usize|python|pytest|fastapi|java|spring|mybatis|docker|kubernetes|git|worktree|powershell|bash|cors|oauth|jwt|tls|ssl|http|tcp|udp|vitest|jest|playwright|drizzle|prisma|hono|fastify|express|latex|fsrs)\b`,
  'giu',
)
const RIPPLE_ZH_QUOTED_RE = /(?:《([^》\n]{2,24})》|「([^」\n]{2,24})」|『([^』\n]{2,24})』|【([^】\n]{2,24})】|“([^”\n]{2,24})”)/gu
const RIPPLE_CLAUSE_REF_RE = /(?:第[一二三四五六七八九十百千万\d]+[章节条款项](?:\s*第[一二三四五六七八九十百千万\d]+[条款项])?|\b(?:section|article)\s+\d+(?:\.\d+)*\b)/giu
const RIPPLE_CODE_IDENT_RE = new RegExp([
  String.raw`(?:\b[A-Z]{2,}[_-][A-Z0-9_-]{1,24}\b`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|\b[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)\b)`,
].join(''), 'gu')
const RIPPLE_ZH_TECH_COMPOUND_RE = new RegExp([
  '(?:熔断器|限流器|令牌桶|漏桶|布隆过滤器|滑动窗口|指数退避|一致性哈希|分布式锁|网关鉴权',
  '|审计日志|审计总线|降级开关|合规手册|事务超时|内存泄漏|死锁排查|缓存穿透|缓存击穿',
  '|负载均衡|反向代理|消息队列|主从同步|读写分离|慢查询|微服务|链路追踪|灰度发布',
  '|容器编排|幂等性|索引重建|冷启动)',
].join(''), 'gu')

interface CachedAnchorEntry {
  readonly text: string
  readonly topic: string
  readonly slotKey: string
  readonly tagsSnap: readonly string[] | undefined
  readonly globsSnap: readonly string[] | undefined
  readonly anchors: Set<string>
}

const rippleAnchorCache = new WeakMap<object, CachedAnchorEntry>()

function isTypedEntityAnchor(anchor: string): boolean {
  return anchor.startsWith('tech:')
    || anchor.startsWith('loc:')
    || anchor.startsWith('diet:')
    || anchor.startsWith('ent:')
    || anchor.startsWith('ident:')
    || anchor.startsWith('path:')
    || anchor.startsWith('port:')
    || anchor.startsWith('zh_tech:')
    || anchor.startsWith('clause:')
    || anchor.startsWith('tag:')
    || anchor.startsWith('topic:')
}

function extractTypedEntityAnchors(fact: RippleAnchorSource): Set<string> {
  const anchors = new Set<string>()
  const addTyped = (prefix: string, raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || RIPPLE_STOPWORDS.has(clean)) return
    const equiv = BILINGUAL_ANCHOR_EQUIV[clean]
    if (equiv !== undefined && (prefix === 'term' || prefix === equiv.prefix || prefix === 'zh_tech' || prefix === 'phrase')) {
      anchors.add(`${equiv.prefix}:${equiv.canonical}`)
      return
    }
    anchors.add(`${prefix}:${clean}`)
  }

  for (const tag of fact.tags ?? []) {
    addTyped('tag', tag)
    addTyped('term', tag)
  }
  if (fact.topic) {
    addTyped('topic', fact.topic)
    for (const part of fact.topic.split(/[/|>·、,，\s]+/u)) addTyped('topic', part)
  }
  for (const glob of fact.globs ?? []) {
    const clean = glob.trim().replaceAll('\\', '/').toLowerCase()
    if (clean.length >= 2) anchors.add(`glob:${clean}`)
  }

  const normalized = fact.text.normalize('NFKC')
  for (const tech of normalized.match(RIPPLE_TECH_ENTITIES_RE) ?? []) {
    addTyped('tech', tech)
    addTyped('term', tech)
  }
  for (const portMatch of normalized.matchAll(/(?:端口|port|:)\s*(\d{3,5})\b/giu)) {
    if (portMatch[1] !== undefined) anchors.add(`port:${portMatch[1]}`)
  }
  for (const pathMatch of normalized.matchAll(/\b(?:packages|src|apps)\/[a-z0-9_./-]{2,60}/giu)) {
    const p = pathMatch[0].toLowerCase()
    if (p.length >= 2) anchors.add(`path:${p}`)
  }
  for (const quotedMatch of normalized.matchAll(RIPPLE_ZH_QUOTED_RE)) {
    const raw = quotedMatch[1] ?? quotedMatch[2] ?? quotedMatch[3] ?? quotedMatch[4] ?? quotedMatch[5]
    if (raw !== undefined) addTyped('ent', raw)
  }
  for (const clause of normalized.match(RIPPLE_CLAUSE_REF_RE) ?? []) {
    const clean = clause.replace(/\s+/gu, '').toLowerCase()
    if (clean.length >= 3) anchors.add(`clause:${clean}`)
  }
  for (const ident of normalized.match(RIPPLE_CODE_IDENT_RE) ?? []) {
    addTyped('ident', ident)
  }
  for (const zhCompound of normalized.match(RIPPLE_ZH_TECH_COMPOUND_RE) ?? []) {
    const equiv = BILINGUAL_ANCHOR_EQUIV[zhCompound]
    if (equiv !== undefined) anchors.add(`${equiv.prefix}:${equiv.canonical}`)
    else if (!anchors.has(`ent:${zhCompound}`)) anchors.add(`zh_tech:${zhCompound}`)
  }
  for (const word of normalized.match(/[a-z][a-z0-9._-]{1,24}/giu) ?? []) {
    addTyped('term', word)
  }

  for (const loc of normalized.match(CJK_LOCATION_ENTITY_RE) ?? []) {
    addTyped('loc', loc)
  }
  for (const diet of normalized.match(CJK_DIET_ENTITY_RE) ?? []) {
    addTyped('diet', diet)
  }

  // 仅抽取完整短词组（绝不做滑窗 CJK 2-gram 切分，避免“花生日料 -> 生日”类跨词边界误报）。
  const cjkFragments = normalized.replace(/[a-z0-9._-]+/giu, ' ').replace(CJK_SPLIT_DELIMS, ' ')
  for (const span of cjkFragments.match(/[\p{Script=Han}]{2,6}/gu) ?? []) {
    if (span.length <= 4 && !RIPPLE_STOPWORDS.has(span)) {
      const equiv = BILINGUAL_ANCHOR_EQUIV[span]
      const hasNamedHit = (equiv !== undefined && anchors.has(`${equiv.prefix}:${equiv.canonical}`))
        || anchors.has(`loc:${span}`) || anchors.has(`diet:${span}`) || anchors.has(`ent:${span}`)
      if (!hasNamedHit) anchors.add(`phrase:${span}`)
    }
  }
  return anchors
}

function extractTransitionFromAnchors(newText: string): string[] {
  const results = new Set<string>()
  const pushEntity = (prefix: 'loc' | 'diet', raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || RIPPLE_STOPWORDS.has(clean)) return
    const equiv = BILINGUAL_ANCHOR_EQUIV[clean]
    if (equiv !== undefined && equiv.prefix === prefix) {
      results.add(`${equiv.prefix}:${equiv.canonical}`)
      return
    }
    results.add(`${prefix}:${clean}`)
  }
  const pushToken = (raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || RIPPLE_STOPWORDS.has(clean)) return
    const equiv = BILINGUAL_ANCHOR_EQUIV[clean]
    if (equiv !== undefined) {
      results.add(`${equiv.prefix}:${equiv.canonical}`)
      return
    }
    if (/^[a-z0-9._-]+$/u.test(clean)) {
      results.add(`term:${clean}`)
      results.add(`tech:${clean}`)
      return
    }
    const locMatches = clean.match(CJK_LOCATION_ENTITY_RE) ?? []
    for (const loc of locMatches) {
      pushEntity('loc', loc)
    }
    const dietMatches = clean.match(CJK_DIET_ENTITY_RE) ?? []
    for (const diet of dietMatches) {
      pushEntity('diet', diet)
    }
    if (locMatches.length > 0 || dietMatches.length > 0) {
      if (locMatches.length >= 1 && (locMatches.length > 1 || locMatches[0] !== clean)) {
        results.add(`phrase:${clean}`)
      }
      if (locMatches.length === 1 && locMatches[0] !== clean) {
        results.add(`loc:${clean}`)
      }
      if (dietMatches.length >= 1 && (dietMatches.length > 1 || dietMatches[0] !== clean)) {
        results.add(`phrase:${clean}`)
      }
      return
    }
    results.add(`phrase:${clean}`)
  }
  const m1 = TRANSITION_FROM_RE.exec(newText)
  if (m1?.[1]) pushToken(m1[1])
  const m2 = INSTEAD_OF_RE.exec(newText)
  if (m2?.[1]) pushToken(m2[1])
  return [...results]
}

/**
 * 判断候选记忆的作用域是否与触发事实处于同一波纹传播谱系。
 * @param triggerScope - 触发事实的作用域（缺省视为不限）。
 * @param candidateScope - 候选下游记忆的作用域。
 * @returns 同谱系（或任意一方为 global）时返回 `true`。
 */
export function sameRippleScopeLineage(
  triggerScope: MemoryScope | undefined,
  candidateScope: MemoryScope,
): boolean {
  if (triggerScope === undefined || triggerScope.kind === 'global' || candidateScope.kind === 'global') return true
  if (triggerScope.kind === 'workspace') {
    return candidateScope.kind === 'workspace' && candidateScope.workspaceId === triggerScope.workspaceId
  }
  return candidateScope.kind === 'session' && candidateScope.sessionId === triggerScope.sessionId
}

/**
 * 浅比较两个可选只读字符串列表是否逐项相等。
 * @param a - 第一个字符串列表。
 * @param b - 第二个字符串列表。
 * @returns 长度与逐项内容完全一致时返回 `true`。
 */
export function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 去除规范实体锚点的类型前缀（如 `tech:redis` -> `redis`），返回适合展示的标签。
 * @param anchor - 带可选前缀的规范实体锚点键。
 * @returns 去前缀后的可读标签。
 */
export function formatAnchorLabel(anchor: string): string {
  const idx = anchor.indexOf(':')
  return idx > 0 ? anchor.slice(idx + 1) : anchor
}

/**
 * 读取或计算单条事实的规范实体锚点集合，并在关键字段未变时复用 WeakMap 缓存。
 * @param fact - 参与实体抽取的事实或记忆对象。
 * @returns 规范化实体锚点集合。
 */
export function getCachedRippleAnchors(fact: RippleAnchorSource): Set<string> {
  const topic = fact.topic ?? ''
  const slotKey = fact.slotKey ?? ''
  const cached = rippleAnchorCache.get(fact)
  if (
    cached !== undefined
    && cached.text === fact.text
    && cached.topic === topic
    && cached.slotKey === slotKey
    && sameStringList(fact.tags, cached.tagsSnap)
    && sameStringList(fact.globs, cached.globsSnap)
  ) {
    return cached.anchors
  }
  const anchors = extractTypedEntityAnchors(fact)
  rippleAnchorCache.set(fact, {
    text: fact.text,
    topic,
    slotKey,
    tagsSnap: fact.tags === undefined ? undefined : fact.tags.slice(),
    globsSnap: fact.globs === undefined ? undefined : fact.globs.slice(),
    anchors,
  })
  return anchors
}

/**
 * 按文档频率（DF）比例与逆文档频率（IDF）门控判断锚点是否具备传播区分度。
 * @param anchor - 待判定的规范实体锚点键。
 * @param docFreq - 活跃记忆集合中的锚点文档频次表。
 * @param activeCount - 当前活跃记忆总数。
 * @param forMultiHopBridge - 是否用于 2..3 跳桥接（桥接使用更严格门槛）。
 * @returns 通过 IDF 门控时返回 `true`。
 */
export function isIdfEligibleAnchor(
  anchor: string,
  docFreq: ReadonlyMap<string, number>,
  activeCount: number,
  forMultiHopBridge: boolean,
): boolean {
  if (activeCount < 6) return true
  const df = docFreq.get(anchor) ?? 0
  if (df === 0) return false
  const idf = Math.log((activeCount + 1) / (df + 1)) + 1
  const dfRatio = df / activeCount
  if (isTypedEntityAnchor(anchor)) {
    return dfRatio <= 0.45 && idf >= (forMultiHopBridge ? 1.5 : 1.25)
  }
  return dfRatio <= 0.3 && idf >= (forMultiHopBridge ? 1.85 : 1.45)
}

/**
 * 解析新事实与被取代旧事实之间的新增、失效（departed）与反转共享锚点集合。
 * @param newFact - 新写入或演进后的事实摘要。
 * @param supersededList - 被取代的全部旧事实列表。
 * @returns 结构化的波纹锚点解析结果。
 */
export function resolveRippleAnchors(
  newFact: RippleAnchorSource,
  supersededList: readonly RippleAnchorSource[],
): ResolvedRippleAnchors {
  const baseNewAnchors = getCachedRippleAnchors(newFact)
  const oldAnchorsRaw = new Set<string>()
  for (const sup of supersededList) {
    for (const token of getCachedRippleAnchors(sup)) oldAnchorsRaw.add(token)
  }

  const transitionTokens = extractTransitionFromAnchors(newFact.text)
  const newAnchors = transitionTokens.length > 0 ? new Set<string>(baseNewAnchors) : baseNewAnchors
  const departedAnchors = new Set<string>()

  for (const oldToken of oldAnchorsRaw) {
    if (!newAnchors.has(oldToken)) departedAnchors.add(oldToken)
  }
  for (const transToken of transitionTokens) {
    departedAnchors.add(transToken)
    newAnchors.delete(transToken)
  }

  const reversalSharedAnchors = new Set<string>()
  if (AVOIDANCE_OR_REVERSAL_RE.test(newFact.text)) {
    for (const token of newAnchors) {
      if (supersededList.length === 0 || oldAnchorsRaw.has(token)) {
        reversalSharedAnchors.add(token)
      }
    }
  }
  const activeNewAnchors = [...newAnchors].filter(na => !reversalSharedAnchors.has(na))
  return { newAnchors, departedAnchors, reversalSharedAnchors, activeNewAnchors }
}

/**
 * 收集源节点与邻居节点之间通过多跳桥接 IDF 门控的共享实体标签（最多 5 个）。
 * @param srcAnchors - 源节点锚点集合。
 * @param neighborAnchors - 候选邻居锚点集合。
 * @param docFreq - 活跃记忆锚点文档频次表。
 * @param activeCount - 活跃记忆总数。
 * @returns 去前缀后的共享桥接实体标签数组。
 */
export function collectSharedBridgeEntities(
  srcAnchors: ReadonlySet<string>,
  neighborAnchors: ReadonlySet<string>,
  docFreq: ReadonlyMap<string, number>,
  activeCount: number,
): string[] {
  const shared: string[] = []
  for (const a of srcAnchors) {
    if (!neighborAnchors.has(a) || !isIdfEligibleAnchor(a, docFreq, activeCount, true)) continue
    shared.push(formatAnchorLabel(a))
    if (shared.length >= 5) break
  }
  return shared
}

/**
 * 无副作用计算单条记忆注入一次贝叶斯反驳证据后的新信念状态。
 * @param prev - 原有信念状态（可为空）。
 * @param weight - 本次反驳权重。
 * @param fallbackWeight - `weight` 非正或非有限时的回退权重。
 * @param nowIso - 本次更新的 ISO UTC 时间戳。
 * @returns 更新后的新信念状态对象。
 */
export function applyPureBeliefRefute(
  prev: MemoryBeliefState | undefined,
  weight: number,
  fallbackWeight: number,
  nowIso: string,
): MemoryBeliefState {
  const safeWeight = Number.isFinite(weight) && weight > 0 ? Math.min(4, weight) : fallbackWeight
  const support = prev?.supportingEvidence ?? 0
  const nextRefute = Math.min(200, (prev?.refutingEvidence ?? 0) + safeWeight)
  const raw = (2 + support) / (4 + support + nextRefute)
  const confidence = Math.round(Math.max(0.05, Math.min(0.99, raw)) * 10_000) / 10_000
  return {
    confidence,
    supportingEvidence: Math.round(support * 100) / 100,
    refutingEvidence: Math.round(nextRefute * 100) / 100,
    ...(prev?.conditions !== undefined && prev.conditions.length > 0 ? { conditions: prev.conditions } : {}),
    updatedAt: nowIso,
  }
}
