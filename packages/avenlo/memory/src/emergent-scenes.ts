/**
 * A-MEM / EverMemOS 涌现主题场景（Emergent MemScenes）引擎。
 * 从记忆正文、话题与标签自然涌现用户可理解的主题场景，摆脱死板的日常/项目/学习三分桶。
 */
import type { MemoryCategory, MemoryDomain, MemoryId, MemoryRecord } from './types.ts'

/** 单个涌现主题场景的聚合摘要。 */
export interface MemorySceneSummary {
  readonly id: string
  readonly label: string
  readonly count: number
  readonly recordIds: readonly MemoryId[]
  readonly topTags: readonly string[]
  readonly latestUpdatedAt: string
}

const GENERIC_SCENE_TOKENS = new Set([
  'daily', 'project', 'study', 'general', 'default', 'misc', 'auto', 'memory',
  'user_fact', 'ai_background', 'shared_experience', 'pinned', 'important',
  '用户', '我们', '自己', '这个', '那个', '平时', '现在', '目前', '习惯', '喜欢',
  '经常', '比较', '主要', '使用', '需要', '记住', '可以', '应该', '一般', '每天',
  '日常', '项目', '学习', '工作区', '对话', '会话', '问题', '事情', '情况',
  'user', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about',
  'prefer', 'prefers', 'always', 'usually', 'currently', 'using', 'used',
])

const CATEGORY_FALLBACK_SCENES: Readonly<Record<MemoryCategory, { id: string; label: string }>> = {
  user_fact: { id: 'scene:personal-profile', label: '个人偏好与背景' },
  ai_background: { id: 'scene:companion-persona', label: '搭子设定与默契' },
  shared_experience: { id: 'scene:shared-moments', label: '共同经历与约定' },
}

interface ConceptRule {
  readonly id: string
  readonly label: string
  readonly pattern: RegExp
}

const DOMAIN_CONCEPT_RULES: readonly ConceptRule[] = [
  { id: 'scene:toolchain-pkg', label: '工程与包管理', pattern: /\b(?:pnpm|npm|yarn|bun|vite|webpack|eslint|oxlint|tsc|tsconfig)\b|构建脚本|包管理/iu },
  { id: 'scene:frontend-ui', label: '前端与界面设计', pattern: /\b(?:react|vue|svelte|css|tailwind|tsx|jsx|figma|ui|ux|dom)\b|前端|界面|组件|样式|排版/iu },
  { id: 'scene:data-storage', label: '数据与存储引擎', pattern: /\b(?:sqlite|postgres|mysql|redis|sql|wal|fts5|database)\b|数据库|索引|存储/iu },
  { id: 'scene:ai-agents', label: '智能体与模型系统', pattern: /\b(?:llm|rag|agent|mcp|memory|embedding|prompt|claude|gpt|gemini|deepseek)\b|模型|记忆系统|智能体/iu },
  { id: 'scene:diet-health', label: '饮食忌口与健康', pattern: /过敏|忌口|花生|海鲜|咖啡|茶饮|美式|拿铁|素食|乳糖|睡眠|作息|\b(?:allergy|coffee|tea|diet|vegan|sleep)\b/iu },
  { id: 'scene:location-living', label: '城市居住与出行', pattern: /北京|上海|杭州|深圳|广州|成都|东京|搬家|搬到|搬去|常驻|居住|住在|通勤|地铁|\b(?:beijing|shanghai|hangzhou|tokyo|commute|relocat)\b/iu },
  { id: 'scene:pets-life', label: '宠物与生活日常', pattern: /宠物|猫咪|小猫|小狗|猫粮|猫砂|养猫|养狗|\b(?:cat|dog|pet)\b/iu },
  { id: 'scene:schedule-work', label: '周报与协作节奏', pattern: /周报|日报|会议|复盘|上线|发布|排期|加班|\b(?:report|standup|deploy|release|deadline)\b/iu },
  { id: 'scene:language-study', label: '语言与知识研习', pattern: /英语|日语|法语|词汇|语法|阅读|笔记|算法|论文|\b(?:english|japanese|vocab|paper|algorithm)\b/iu },
]

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function makeSceneId(label: string): string {
  const ascii = label.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 24)
  const suffix = fnv1aHex(label.toLowerCase()).slice(0, 6)
  return ascii.length >= 3 ? `scene:${ascii}-${suffix}` : `scene:${fnv1aHex(label.toLowerCase())}`
}

function cleanLabel(raw: string): string {
  return raw.replace(/\s+/gu, ' ').trim().slice(0, 24)
}

/** 提取记录中可用于跨条目聚集的语义实体与标签词元。 */
export function extractSceneTokens(record: {
  readonly text: string
  readonly tags?: readonly string[] | undefined
  readonly topic?: string | undefined
}): string[] {
  const tokens = new Set<string>()
  const pushToken = (raw: string): void => {
    const clean = raw.normalize('NFKC').trim().toLowerCase()
    if (clean.length < 2 || GENERIC_SCENE_TOKENS.has(clean)) return
    tokens.add(clean)
  }
  if (record.topic) {
    for (const part of record.topic.split(/[/|>·、,，\s]+/u)) pushToken(part)
  }
  for (const tag of record.tags ?? []) pushToken(tag)
  const normalized = record.text.normalize('NFKC')
  for (const latin of normalized.match(/[a-zA-Z][a-zA-Z0-9._-]{1,24}/gu) ?? []) pushToken(latin)
  for (const cjkBlock of normalized.match(/[\p{Script=Han}]{2,8}/gu) ?? []) {
    if (cjkBlock.length <= 4) pushToken(cjkBlock)
    else {
      for (let i = 0; i <= cjkBlock.length - 2; i += 1) pushToken(cjkBlock.slice(i, i + 2))
    }
  }
  return [...tokens]
}

/** 从单条记忆自然派生主题场景，不强塞进日常/项目/学习三分桶。 */
export function deriveMemoryScene(record: {
  readonly text: string
  readonly category: MemoryCategory
  readonly tags?: readonly string[] | undefined
  readonly topic?: string | undefined
  readonly scene?: string | undefined
  readonly domain?: MemoryDomain | undefined
}): { readonly id: string; readonly label: string } {
  const explicitScene = record.scene?.trim()
  if (explicitScene && explicitScene.length > 0 && !GENERIC_SCENE_TOKENS.has(explicitScene.toLowerCase())) {
    const label = cleanLabel(explicitScene)
    return { id: makeSceneId(label), label }
  }
  const rawTopic = record.topic?.trim()
  if (rawTopic && rawTopic.length > 0 && !GENERIC_SCENE_TOKENS.has(rawTopic.toLowerCase())) {
    const segments = rawTopic.split(/[/|>]+/u).map(s => s.trim()).filter(Boolean)
    const leaf = segments.at(-1) ?? rawTopic
    if (!GENERIC_SCENE_TOKENS.has(leaf.toLowerCase())) {
      const label = cleanLabel(leaf)
      return { id: makeSceneId(label), label }
    }
  }
  for (const tag of record.tags ?? []) {
    const clean = tag.trim()
    if (clean.length >= 2 && !GENERIC_SCENE_TOKENS.has(clean.toLowerCase())) {
      const label = cleanLabel(clean)
      return { id: makeSceneId(label), label }
    }
  }
  const combinedText = `${record.topic ?? ''} ${(record.tags ?? []).join(' ')} ${record.text}`
  for (const rule of DOMAIN_CONCEPT_RULES) {
    if (rule.pattern.test(combinedText)) return { id: rule.id, label: rule.label }
  }
  const tokens = extractSceneTokens({ text: record.text, tags: record.tags, topic: record.topic })
  if (tokens.length > 0) {
    const salient = tokens[0]
    if (salient !== undefined) {
      const label = cleanLabel(salient)
      return { id: makeSceneId(label), label }
    }
  }
  return CATEGORY_FALLBACK_SCENES[record.category]
}

interface MutableSceneCluster {
  id: string
  label: string
  recordIds: MemoryId[]
  tagCounts: Map<string, number>
  tokenSet: Set<string>
  latestUpdatedAt: string
  isCategoryFallback: boolean
}

function shareStrongTokenOverlap(a: Set<string>, b: Set<string>): boolean {
  let shared = 0
  for (const token of a) {
    if (b.has(token)) {
      shared += 1
      if (shared >= 2) return true
    }
  }
  return false
}

/** 将活跃记忆聚合为按真实主题组织的涌现场景列表，按条目数与最近更新时间排序。 */
export function buildEmergentScenes(
  records: readonly MemoryRecord[],
  options: { readonly maxScenes?: number; readonly includeInactive?: boolean } = {},
): MemorySceneSummary[] {
  const maxScenes = Math.max(1, options.maxScenes ?? 24)
  const clusters = new Map<string, MutableSceneCluster>()
  const fallbackCategoryIds = new Set(Object.values(CATEGORY_FALLBACK_SCENES).map(v => v.id))

  for (const record of records) {
    if (!options.includeInactive && record.status !== 'active') continue
    const base = deriveMemoryScene(record)
    const tokens = extractSceneTokens(record)
    const isFallback = fallbackCategoryIds.has(base.id)

    let target = clusters.get(base.id)
    if (target === undefined && !isFallback && tokens.length > 0) {
      const candidateSet = new Set(tokens)
      for (const existing of clusters.values()) {
        if (!existing.isCategoryFallback && shareStrongTokenOverlap(existing.tokenSet, candidateSet)) {
          target = existing
          break
        }
      }
    }

    const updatedAt = record.lastUsedAt || record.createdAt
    if (target === undefined) {
      target = {
        id: base.id,
        label: base.label,
        recordIds: [],
        tagCounts: new Map<string, number>(),
        tokenSet: new Set<string>(tokens),
        latestUpdatedAt: updatedAt,
        isCategoryFallback: isFallback,
      }
      clusters.set(base.id, target)
    } else {
      for (const t of tokens) target.tokenSet.add(t)
      if (updatedAt > target.latestUpdatedAt) target.latestUpdatedAt = updatedAt
    }

    target.recordIds.push(record.id)
    for (const tag of record.tags ?? []) {
      const clean = tag.trim()
      if (clean.length > 0 && !GENERIC_SCENE_TOKENS.has(clean.toLowerCase())) {
        target.tagCounts.set(clean, (target.tagCounts.get(clean) ?? 0) + 1)
      }
    }
    if (record.topic && !GENERIC_SCENE_TOKENS.has(record.topic.toLowerCase())) {
      const cleanTopic = record.topic.trim()
      target.tagCounts.set(cleanTopic, (target.tagCounts.get(cleanTopic) ?? 0) + 1)
    }
  }

  const summaries: MemorySceneSummary[] = [...clusters.values()].map((cluster) => {
    const topTags = [...cluster.tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([tag]) => tag)
    return {
      id: cluster.id,
      label: cluster.label,
      count: cluster.recordIds.length,
      recordIds: cluster.recordIds,
      topTags,
      latestUpdatedAt: cluster.latestUpdatedAt,
    }
  })

  summaries.sort((a, b) => (
    b.count - a.count
    || b.latestUpdatedAt.localeCompare(a.latestUpdatedAt)
    || a.label.localeCompare(b.label)
  ))
  return summaries.slice(0, maxScenes)
}

/** 判断记录是否属于指定涌现场景（支持 scene id 或展示 label）。 */
export function matchesMemoryScene(
  record: Pick<MemoryRecord, 'id' | 'text' | 'category' | 'tags' | 'topic' | 'scene' | 'domain'>,
  sceneIdOrLabel: string,
  scenes?: readonly MemorySceneSummary[],
): boolean {
  const needle = sceneIdOrLabel.trim()
  if (needle.length === 0) return false
  if (record.scene?.trim() === needle) return true
  const matchedCluster = scenes?.find(s => s.id === needle || s.label === needle)
  if (matchedCluster !== undefined && matchedCluster.recordIds.includes(record.id)) return true
  const derived = deriveMemoryScene(record)
  return derived.id === needle || derived.label === needle
}
