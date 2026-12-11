/**
 * Dual-route safe deferred tool loading and local BM25 discovery/activation hub
 * (`ctx.avenloToolDeferral`) for Avenlo and low-frequency inherited preset tools.
 *
 * When mounted, low-frequency Avenlo tools and inherited preset tools stay out of Turn-1
 * `request/header` schemas across both DeepSeek native and `llm-pi-ai` routes (0 schema bytes
 * on Turn 1), and are dynamically promoted via `agent.ctx.tools.register(...)` or monotonic
 * `agent.ctx.tools.restrict({ deny })` relaxation when matched by `avenlo_tools_search` —
 * triggering `core/agent-loop`'s native `{ type: 'tool-addition' }` developer update without
 * invalidating the initial KV-Cache prefix.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-deferral
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Policy-level deferred tool counts recorded for a root agent session.
     * Emitted after deferred-tool reconciliation or activation changes once the session
     * has committed events (`seq > 0`), allowing efficiency projections to count tools
     * hidden by {@link AvenloToolDeferralService} alongside header-declared tools.
     */
    'avenlo/tool-deferral': { deferredTools: number; activeTools?: number }
  }
}

/** Tool name for the unified Avenlo deferred-tool discovery and activation tool. */
export const AVENLO_TOOLS_SEARCH_NAME = 'avenlo_tools_search'

/** Supported domain categories exposed by `avenlo_tools_search`. */
export const DEFERRED_TOOL_CATEGORIES = [
  'memory',
  'knowledge',
  'graph',
  'explain',
  'practice',
  'observation',
  'companion',
  'pet',
  'schedule',
  'goal',
  'workflow',
  'delegation',
  'web',
  'jobs',
  'skill',
  'deliverables',
  'general',
] as const

/** Core Avenlo tools that stay eagerly mounted on Turn 1 by default. */
export const DEFAULT_EAGER_AVENLO_TOOLS: ReadonlySet<string> = new Set([
  AVENLO_TOOLS_SEARCH_NAME,
  'avenlo_memory_search',
])

/** Core coding tools inherited from presets that stay eager on Turn 1 by default. */
export const DEFAULT_EAGER_INHERITED_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  RUN_CODE_NAME,
])

/** Shell fallback tools kept eager on Turn 1 when an agent lacks dedicated `read` + `edit` tools. */
export const SHELL_FALLBACK_TOOLS: ReadonlySet<string> = new Set([
  'pwsh',
  'bash',
])

/** Deferred tools automatically un-denied when an agent enters or resumes `/plan` mode. */
export const PLAN_MODE_REQUIRED_TOOLS: readonly string[] = [
  'exit_plan_mode',
  'ask_user_question',
]

/** Deferred tools automatically un-denied when an agent has an active `/goal`. */
export const GOAL_MODE_REQUIRED_TOOLS: readonly string[] = [
  'get_goal',
  'create_goal',
  'update_goal',
  'todo_write',
]

interface PlainLanguagePrewarmRule {
  readonly pattern: RegExp
  readonly tools: readonly string[]
}

const PLAIN_LANGUAGE_PREWARM_RULES: readonly PlainLanguagePrewarmRule[] = [
  {
    pattern: /(?:画个?图|架构图|流程图|思维导图|关系图|知识图谱|脑图|拓扑图|图谱|白板|diagram|flowchart|mind\s*map|graph\s+canvas)/iu,
    tools: ['avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch'],
  },
  {
    pattern: /(?:交互式?演示|动态演示|交互图解|可视化演示|做个?小?演示|太抽象.{0,12}(?:演示|直观|互动|可视化)|interactive\s+(?:demo|widget|visual|simulat))/iu,
    tools: ['avenlo_explain_widget'],
  },
  {
    pattern: /(?:知识库|上传的?文档|这份合同|这份手册|合同里|手册里|文档里|原文页码|核验原文|条款|规章制度|报销标准|workspace\s+doc|knowledge\s+base)/iu,
    tools: ['avenlo_kb_outline', 'avenlo_kb_search', 'avenlo_kb_read'],
  },
  {
    pattern: new RegExp(
      [
        '联网|上网查|搜一下最新|查一下最新|查最新|网页内容|https?://',
        'search\\s+the\\s+web|latest\\s+(?:news|release|version|docs)|fetch\\s+(?:this\\s+)?url',
      ].join('|'),
      'iu',
    ),
    tools: ['web_search', 'web_fetch'],
  },
  {
    pattern: /(?:记住我|帮我记住|别忘了我|记下来|以后都按|以后记住|remember\s+that|save\s+(?:this|my)\s+preference|太AI了|太啰嗦|别这么写|不要这么写|没抓住重点|下次别这样|记住这个教训)/iu,
    tools: ['avenlo_memory_remember', 'avenlo_memory_correct'],
  },
  {
    pattern: /(?:提醒我|设个?闹钟|定时任务|每天.{0,8}提醒|每周.{0,8}提醒|remind\s+me|schedule\s+(?:a\s+)?reminder)/iu,
    tools: ['schedule_create', 'schedule_list'],
  },
]

/**
 * Deterministically map high-precision everyday user phrasing to deferred Avenlo/web tools
 * that can be pre-warmed monotonically on that turn with zero LLM calls and zero Turn-1 tax
 * for ordinary chat or coding requests.
 *
 * @param userText - Plain user message text.
 * @returns Deduplicated deferred tool names to pre-warm, or empty array when none match.
 */
export function detectPlainLanguageToolPrewarm(userText: string): readonly string[] {
  const trimmed = userText.trim()
  if (trimmed.length === 0) return []
  const matched = new Set<string>()
  for (const rule of PLAIN_LANGUAGE_PREWARM_RULES) {
    if (rule.pattern.test(trimmed)) {
      for (const tool of rule.tools) matched.add(tool)
    }
  }
  return [...matched]
}

interface BuiltinToolSearchMeta {
  readonly category: (typeof DEFERRED_TOOL_CATEGORIES)[number]
  readonly keywords: readonly string[]
}

const BUILTIN_DEFERRED_TOOL_META: Readonly<Record<string, BuiltinToolSearchMeta>> = {
  // Memory & Knowledge tools that may pass legacy `{ eager: true }`
  avenlo_memory_remember: {
    category: 'memory',
    keywords: ['memory', 'remember', 'save', 'store', 'fact', 'preference', 'promise', '记住', '记忆', '保存记忆', '偏好', '约定', '承诺'],
  },
  avenlo_memory_correct: {
    category: 'memory',
    keywords: ['memory', 'correct', 'update', 'fix', 'edit', '纠错', '修改记忆', '更正', '偏好'],
  },
  avenlo_memory_index: {
    category: 'memory',
    keywords: ['memory', 'index', 'list', 'browse', 'catalog', '记忆索引', '记忆目录', '全部记忆'],
  },
  avenlo_kb_search: {
    category: 'knowledge',
    keywords: ['knowledge', 'kb', 'search', 'rag', 'document', '知识库', '文档搜索', '检索文档'],
  },
  avenlo_kb_read: {
    category: 'knowledge',
    keywords: ['knowledge', 'kb', 'read', 'document', 'verify_claim', '读取文档', '知识库正文', '核验原文'],
  },
  avenlo_kb_outline: {
    category: 'knowledge',
    keywords: ['knowledge', 'kb', 'outline', 'toc', 'structure', '文档目录', '大纲', '章节结构'],
  },
  // Schedule
  schedule_create: {
    category: 'schedule',
    keywords: ['schedule', 'reminder', 'cron', 'timer', 'alarm', '日程', '定时', '提醒', '闹钟', '周期任务'],
  },
  schedule_list: {
    category: 'schedule',
    keywords: ['schedule', 'list', 'reminders', 'tasks', '日程', '提醒列表', '查看提醒'],
  },
  schedule_update: {
    category: 'schedule',
    keywords: ['schedule', 'update', 'reschedule', 'modify', '修改提醒', '更新日程'],
  },
  schedule_delete: {
    category: 'schedule',
    keywords: ['schedule', 'delete', 'cancel', 'remove', '删除提醒', '取消日程'],
  },
  // Goal
  get_goal: {
    category: 'goal',
    keywords: ['goal', 'objective', 'status', '目标', '查看目标', '任务目标'],
  },
  create_goal: {
    category: 'goal',
    keywords: ['goal', 'create', 'objective', 'plan', '创建目标', '设定目标', '长期目标'],
  },
  update_goal: {
    category: 'goal',
    keywords: ['goal', 'update', 'progress', 'complete', '更新目标', '推进目标', '完成目标'],
  },
  // Workflow
  workflow: {
    category: 'workflow',
    keywords: ['workflow', 'orchestrate', 'pipeline', 'batch', 'parallel', '工作流', '编排', '批量', '流水线'],
  },
  // Delegation / Subagents
  subagent: {
    category: 'delegation',
    keywords: ['subagent', 'delegate', 'spawn', 'worker', 'child', '子代理', '委托', '分身', '派发任务'],
  },
  subagent_fork: {
    category: 'delegation',
    keywords: ['subagent', 'fork', 'branch', 'parallel', '子代理', '分叉', '并行探索'],
  },
  send_message: {
    category: 'delegation',
    keywords: ['subagent', 'message', 'followup', 'communicate', '发消息', '追问子代理', '沟通'],
  },
  interrupt_agent: {
    category: 'delegation',
    keywords: ['subagent', 'interrupt', 'stop', 'abort', 'cancel', '中断', '停止子代理'],
  },
  list_agents: {
    category: 'delegation',
    keywords: ['subagent', 'list', 'agents', 'status', '子代理列表', '查看代理'],
  },
  // Web
  web_search: {
    category: 'web',
    keywords: ['web', 'search', 'internet', 'online', 'google', '搜索', '联网搜索', '网页搜索', '查资料'],
  },
  web_fetch: {
    category: 'web',
    keywords: ['web', 'fetch', 'url', 'http', 'webpage', 'scrape', '抓取网页', '读取网页', '链接'],
  },
  // Jobs
  job_output: {
    category: 'jobs',
    keywords: ['jobs', 'background', 'output', 'logs', 'stdout', '后台任务', '输出', '日志'],
  },
  job_list: {
    category: 'jobs',
    keywords: ['jobs', 'background', 'list', 'status', '后台任务列表', '查看任务'],
  },
  job_kill: {
    category: 'jobs',
    keywords: ['jobs', 'background', 'kill', 'stop', 'terminate', '终止任务', '杀掉后台'],
  },
  // Skill
  skill: {
    category: 'skill',
    keywords: ['skill', 'skills', 'playbook', 'guide', '技能', '加载技能', '能力包'],
  },
  // Deliverables
  present: {
    category: 'deliverables',
    keywords: ['present', 'deliverable', 'artifact', 'file', 'deliver', '交付', '展示成果', '交付物', '呈递'],
  },
  // General / Shell / Interaction / Planning / Media / Workspace
  pwsh: {
    category: 'general',
    keywords: ['pwsh', 'powershell', 'shell', 'terminal', 'command', 'exec', 'run', '命令行', '终端', '执行命令', '脚本'],
  },
  bash: {
    category: 'general',
    keywords: ['bash', 'sh', 'shell', 'terminal', 'command', 'exec', 'run', '命令行', '终端', '执行命令', '脚本'],
  },
  ask_user_question: {
    category: 'general',
    keywords: ['ask', 'question', 'user', 'clarify', 'confirm', 'choice', '提问', '询问用户', '确认', '选项'],
  },
  todo_write: {
    category: 'general',
    keywords: ['todo', 'checklist', 'task', 'plan', 'progress', '待办', '任务清单', '进度'],
  },
  exit_plan_mode: {
    category: 'general',
    keywords: ['plan', 'exit_plan_mode', 'submit', 'review', '计划', '提交计划', '退出规划'],
  },
  read_image: {
    category: 'general',
    keywords: ['image', 'vision', 'picture', 'photo', 'screenshot', '图片', '看图', '读图', '图像'],
  },
  working_directory: {
    category: 'general',
    keywords: ['working', 'directory', 'cwd', 'cd', 'pwd', 'folder', '工作目录', '切换目录', '当前目录'],
  },
}

/** Registration metadata for an Avenlo tool opting into optional deferred loading. */
export interface DeferredToolRegisterOptions {
  /**
   * Logical domain category (e.g. `'memory'`, `'knowledge'`, `'graph'`, `'pet'`, `'companion'`,
   * `'observation'`, `'practice'`, `'explain'`, `'schedule'`, `'goal'`, `'workflow'`, `'delegation'`,
   * `'web'`, `'jobs'`, `'skill'`, `'deliverables'`, `'general'`).
   */
  readonly category?: string
  /** Bilingual search keywords supplementing the tool's name and description. */
  readonly keywords?: readonly string[]
  /** Force immediate eager registration when `strictEagerAllowlist` is `false`. */
  readonly eager?: boolean
}

/** Optional structural service contract exposed on `ctx.avenloToolDeferral`. */
export interface AvenloToolDeferralContract {
  /**
   * Register a root-agent tool either eagerly or in that agent's deferred BM25 catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition to register or defer.
   * @param options - Optional category, keywords, and eager override.
   * @returns Idempotent disposer removing the tool from either the deferred catalog or active registry.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: DeferredToolRegisterOptions,
  ): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional Avenlo deferred-tool discovery and dynamic activation hub. */
    avenloToolDeferral?: {
      registerAgentTool(
        agent: Agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ): () => void
    }
  }
}

/** Validated deployment configuration for `AvenloToolDeferralService`. */
export interface AvenloToolDeferralConfig {
  /** Enable deferred loading for non-core tools (default `true`). When `false`, every tool registers eagerly. */
  enabled?: boolean
  /** Extra tool names kept eagerly mounted on Turn 1 in addition to default eager sets. */
  eagerTools?: string[]
  /**
   * Enforce the active eager allowlist (`DEFAULT_EAGER_AVENLO_TOOLS` + `eagerTools`) over legacy
   * `{ eager: true }` calls from upstream modules (default `true`).
   */
  strictEagerAllowlist?: boolean
  /** Defer low-frequency inherited preset/global tools on root agents via `tools.restrict({ deny })` (default `true`). */
  deferInheritedTools?: boolean
  /** Maximum tools returned and promoted per `avenlo_tools_search` call (1..12, default `5`). */
  maxResultsPerSearch?: number
}

/** Schemastery configuration schema for {@link AvenloToolDeferralService}. */
export const AvenloToolDeferralConfigSchema: z<AvenloToolDeferralConfig> = z.object({
  enabled: z.boolean().default(true),
  eagerTools: z.array(z.string()).default([]),
  strictEagerAllowlist: z.boolean().default(true),
  deferInheritedTools: z.boolean().default(true),
  maxResultsPerSearch: z.number().step(1).min(1).max(12).default(5),
})

/** Indexed metadata for one deferred tool entry. */
export interface IndexedDeferredTool {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  readonly activated: boolean
}

/** Scored search hit returned by {@link searchDeferredTools}. */
export interface DeferredToolSearchHit {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly parametersSummary: string
  readonly score: number
  readonly activated: boolean
}

/** Measured static Turn-1 schema reduction summary from {@link measureToolDeferralSavings}. */
export interface ToolDeferralSavingsReport {
  readonly totalTools: number
  readonly eagerTools: number
  readonly deferredTools: number
  readonly fullSchemaBytes: number
  readonly deferredTurn1SchemaBytes: number
  readonly savedBytes: number
  readonly savedPercent: number
  readonly estimatedFullTokens: number
  readonly estimatedDeferredTurn1Tokens: number
}

const HAN_RUN_RE = /[\p{Script_Extensions=Han}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/gu

/**
 * Tokenize English words, snake_case/camelCase identifiers, and Chinese unigrams/bigrams
 * for zero-dependency local BM25 tool matching.
 * @param text - Raw query or tool metadata text.
 * @returns Normalized lowercase token array.
 */
export function tokenizeToolSearchText(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll(/[_./:-]+/g, ' ')
    .toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0]
    if (token.length >= 2 || /^\d+$/.test(token)) tokens.push(token)
  }
  for (const match of normalized.matchAll(HAN_RUN_RE)) {
    Array.from(match[0]).forEach((ch, i, chars) => {
      tokens.push(ch)
      const next = chars[i + 1]
      if (next !== undefined) tokens.push(`${ch}${next}`)
    })
  }
  return tokens
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summarizeToolParameters(parameters: unknown): string {
  if (!isPlainRecord(parameters)) return '()'
  const rawProps = parameters['properties']
  const props = isPlainRecord(rawProps) ? rawProps : parameters
  const rawRequired = parameters['required']
  const requiredList = Array.isArray(rawRequired)
    ? new Set(rawRequired.filter((v): v is string => typeof v === 'string'))
    : new Set<string>()
  const parts: string[] = []
  for (const [key, raw] of Object.entries(props)) {
    if (key === 'type' || key === 'additionalProperties' || key === 'required' || key === 'properties') continue
    if (!isPlainRecord(raw)) {
      parts.push(key)
      continue
    }
    const kind = typeof raw['type'] === 'string' ? raw['type'] : 'any'
    const isReq = requiredList.has(key) || raw['required'] === true
    parts.push(`${key}${isReq ? '' : '?'}: ${kind}`)
    if (parts.length >= 12) break
  }
  return `(${parts.join(', ')})`
}

const MAX_ACTIVATED_PARAM_SUMMARY_CHARS = 400

function formatActivatedParameterSummary(parameters: unknown): string {
  if (!isPlainRecord(parameters)) return '() (no parameters)'
  const rawProps = parameters['properties']
  const props = isPlainRecord(rawProps) ? rawProps : parameters
  const rawRequired = parameters['required']
  const requiredList = Array.isArray(rawRequired)
    ? new Set(rawRequired.filter((v): v is string => typeof v === 'string'))
    : new Set<string>()
  const entries: string[] = []
  for (const [key, raw] of Object.entries(props)) {
    if (key === 'type' || key === 'additionalProperties' || key === 'required' || key === 'properties') continue
    if (!isPlainRecord(raw)) {
      entries.push(key)
      continue
    }
    const kind = typeof raw['type'] === 'string' ? raw['type'] : 'any'
    const isReq = requiredList.has(key) || raw['required'] === true
    const rawDesc = typeof raw['description'] === 'string' ? raw['description'].trim() : ''
    const shortDesc = rawDesc.length > 60 ? `${rawDesc.slice(0, 57)}...` : rawDesc
    entries.push(
      shortDesc.length > 0
        ? `${key} (${kind}${isReq ? ', required' : ', optional'}): ${shortDesc}`
        : `${key} (${kind}${isReq ? ', required' : ', optional'})`,
    )
    if (entries.length >= 10) break
  }
  if (entries.length === 0) return '() (no parameters)'
  const joined = entries.join('; ')
  if (joined.length <= MAX_ACTIVATED_PARAM_SUMMARY_CHARS) return joined
  return `${joined.slice(0, MAX_ACTIVATED_PARAM_SUMMARY_CHARS - 3)}...`
}

function boundedDamerauLevenshtein(a: string, b: string, maxDistance = 2): number {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1

  const width = n + 1
  const dp = new Array<number>((m + 1) * width).fill(0)
  const cell = (row: number, col: number): number => dp[row * width + col] ?? 0
  for (let i = 0; i <= m; i += 1) dp[i * width] = i
  for (let j = 0; j <= n; j += 1) dp[j] = j

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(
        cell(i - 1, j) + 1,
        cell(i, j - 1) + 1,
        cell(i - 1, j - 1) + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, cell(i - 2, j - 2) + cost)
      }
      dp[i * width + j] = best
    }
  }
  const dist = cell(m, n)
  return dist <= maxDistance ? dist : maxDistance + 1
}

function extractTextFromBlocks(blocks: readonly { readonly type: string; readonly text?: string }[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function inferCategoryFromToolName(name: string): string {
  const builtin = BUILTIN_DEFERRED_TOOL_META[name]
  if (builtin !== undefined) return builtin.category
  const match = /^avenlo_([a-z]+)_/u.exec(name)
  if (match?.[1]) {
    if (match[1] === 'kb') return 'knowledge'
    if (match[1] === 'observe') return 'observation'
    if (match[1] === 'recent') return 'memory'
    if (match[1] === 'readonly') return 'explain'
    return match[1]
  }
  if (name.startsWith('schedule_')) return 'schedule'
  if (name.endsWith('_goal')) return 'goal'
  if (name.startsWith('subagent') || name === 'send_message' || name === 'interrupt_agent' || name === 'list_agents') {
    return 'delegation'
  }
  if (name.startsWith('web_')) return 'web'
  if (name.startsWith('job_')) return 'jobs'
  return 'general'
}

function mergeSearchKeywords(name: string, explicit?: readonly string[]): readonly string[] {
  const builtin = BUILTIN_DEFERRED_TOOL_META[name]?.keywords
  if (explicit === undefined || explicit.length === 0) return builtin ?? []
  if (builtin === undefined || builtin.length === 0) return explicit
  return [...new Set([...explicit, ...builtin])]
}

/**
 * Rank deferred tool entries against a user/model query using weighted local BM25 + exact-name boosting.
 * @param entries - Candidate deferred tool catalog entries.
 * @param query - Natural language or identifier query (Chinese/English).
 * @param options - Optional category filter and result limit.
 * @returns Ranked tool hits, highest score first.
 */
export function searchDeferredTools(
  entries: readonly IndexedDeferredTool[],
  query: string,
  options: { readonly category?: string; readonly limit?: number } = {},
): DeferredToolSearchHit[] {
  const limit = Math.max(1, Math.min(12, options.limit ?? 5))
  const categoryFilter = options.category?.trim().toLowerCase()
  const scoped = categoryFilter !== undefined && categoryFilter.length > 0
    ? entries.filter(entry => entry.category.toLowerCase() === categoryFilter)
    : entries
  if (scoped.length === 0) return []

  const trimmedQuery = query.trim().toLowerCase()
  const queryTokens = [...new Set(tokenizeToolSearchText(trimmedQuery))]
  if (queryTokens.length === 0) {
    return scoped.slice(0, limit).map(entry => ({
      name: entry.name,
      category: entry.category,
      description: entry.description,
      parametersSummary: entry.parametersSummary,
      score: 1,
      activated: entry.activated,
    }))
  }

  const docTokenCounts = scoped.map((entry) => {
    const counts = new Map<string, number>()
    const addWeighted = (text: string, weight: number): void => {
      for (const tok of tokenizeToolSearchText(text)) {
        counts.set(tok, (counts.get(tok) ?? 0) + weight)
      }
    }
    addWeighted(entry.name, 5)
    addWeighted(entry.category, 3)
    for (const kw of entry.keywords) addWeighted(kw, 3)
    addWeighted(entry.description, 1.5)
    addWeighted(entry.parametersSummary, 1)
    let length = 0
    for (const value of counts.values()) length += value
    return { entry, counts, length: Math.max(1, length) }
  })

  const docCount = docTokenCounts.length
  const avgDocLen = docTokenCounts.reduce((acc, item) => acc + item.length, 0) / Math.max(1, docCount)
  const docFreq = new Map<string, number>()
  for (const token of queryTokens) {
    let df = 0
    for (const doc of docTokenCounts) {
      if (doc.counts.has(token)) df += 1
    }
    docFreq.set(token, df)
  }

  const k1 = 1.2
  const b = 0.75
  const scored: DeferredToolSearchHit[] = []
  for (const { entry, counts, length } of docTokenCounts) {
    let score = 0
    if (entry.name.toLowerCase() === trimmedQuery) score += 20
    else if (trimmedQuery.length >= 3 && entry.name.toLowerCase().includes(trimmedQuery)) score += 8
    for (const [token, df] of docFreq) {
      const tf = counts.get(token) ?? 0
      if (tf === 0) continue
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (length / Math.max(1, avgDocLen)))))
    }
    if (score > 0) {
      scored.push({
        name: entry.name,
        category: entry.category,
        description: entry.description,
        parametersSummary: entry.parametersSummary,
        score: Number(score.toFixed(4)),
        activated: entry.activated,
      })
    }
  }
  scored.sort((aHit, bHit) => bHit.score - aHit.score || aHit.name.localeCompare(bHit.name))
  return scored.slice(0, limit)
}

const SEARCH_TOOL_DESCRIPTION =
  '检索并激活延迟工具（shell/提问/待办/记忆/知识库/画图/图解/PTC/实践/看屏/搭子/桌宠/日程/目标/工作流/子代理/联网/任务/技能/交付）。'

const SEARCH_TOOL_SCHEMA_BYTES = Buffer.byteLength(
  JSON.stringify({
    name: AVENLO_TOOLS_SEARCH_NAME,
    description: SEARCH_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          required: true,
          description: '关键词或工具名（如 "pwsh"、"remember"、"定时"）。',
        },
        category: {
          type: 'string',
          enum: [...DEFERRED_TOOL_CATEGORIES],
          description: '分类。',
        },
        limit: {
          type: 'integer',
          description: '上限（1–12，默认 5）。',
        },
      },
    },
  }),
  'utf8',
)

/**
 * Measure exact Turn-1 JSON schema byte and estimated token savings when deferring non-core tools.
 * @param definitions - Full set of candidate tool schema objects (`name`, `description`, `parameters`).
 * @param options - Optional extra eager tool names and search-tool schema byte cost.
 * @returns Byte and estimated token comparison report.
 */
export function measureToolDeferralSavings(
  definitions: readonly Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[],
  options: {
    readonly eagerTools?: readonly string[]
    readonly searchToolSchemaBytes?: number
    readonly includeDefaultInheritedEager?: boolean
  } = {},
): ToolDeferralSavingsReport {
  const includeInherited = options.includeDefaultInheritedEager ?? true
  const eagerSet = new Set<string>([
    ...DEFAULT_EAGER_AVENLO_TOOLS,
    ...(includeInherited ? DEFAULT_EAGER_INHERITED_TOOLS : []),
    ...(options.eagerTools ?? []),
  ])
  const searchOverhead = options.searchToolSchemaBytes ?? SEARCH_TOOL_SCHEMA_BYTES
  let fullSchemaBytes = 0
  let deferredTurn1SchemaBytes = 0
  let eagerCount = 0
  let deferredCount = 0

  for (const def of definitions) {
    const bytes = Buffer.byteLength(
      JSON.stringify({ name: def.name, description: def.description, parameters: def.parameters }),
      'utf8',
    )
    fullSchemaBytes += bytes
    if (eagerSet.has(def.name)) {
      eagerCount += 1
      deferredTurn1SchemaBytes += bytes
    } else {
      deferredCount += 1
    }
  }
  if (deferredCount > 0 && !definitions.some(def => def.name === AVENLO_TOOLS_SEARCH_NAME)) {
    deferredTurn1SchemaBytes += searchOverhead
  }
  const savedBytes = Math.max(0, fullSchemaBytes - deferredTurn1SchemaBytes)
  const savedPercent = fullSchemaBytes > 0 ? Number(((savedBytes / fullSchemaBytes) * 100).toFixed(1)) : 0
  return {
    totalTools: definitions.length,
    eagerTools: eagerCount,
    deferredTools: deferredCount,
    fullSchemaBytes,
    deferredTurn1SchemaBytes,
    savedBytes,
    savedPercent,
    estimatedFullTokens: Math.ceil(fullSchemaBytes / 3.5),
    estimatedDeferredTurn1Tokens: Math.ceil(deferredTurn1SchemaBytes / 3.5),
  }
}

interface StoredDeferredEntry {
  readonly source: 'registered' | 'inherited'
  readonly definition: ToolDefinition
  readonly category: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  activated: boolean
  activeDisposer?: (() => void) | undefined
}

interface AgentDeferralState {
  readonly entries: Map<string, StoredDeferredEntry>
  readonly ownRegisteredNames: Set<string>
  readonly nonRestrictableNames: Set<string>
  readonly deniedInheritedNames: Set<string>
  readonly searchActivatedNames: Set<string>
  disposeDeny?: (() => void) | undefined
  searchToolDisposer?: (() => void) | undefined
  lastPrewarmedMessageKey?: string | undefined
  lastEmittedDeferredTools?: number | undefined
  pendingDeferralReport: boolean
  reportFlushScheduled: boolean
}

function countDeferredEntries(state: AgentDeferralState): number {
  let count = 0
  for (const entry of state.entries.values()) {
    if (!entry.activated) count += 1
  }
  return count
}

interface OptionalServiceLookup {
  get(name: string): unknown
}

interface SessionProjectionReader {
  stateOf?(session: Session, key: string): unknown
}

interface PlanModeGuardLookup {
  isRestricted?(agent: Agent): boolean
}

interface PresetServiceLookup {
  serviceFor?(agent: Agent, name: string): unknown
}

function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const lookup: OptionalServiceLookup = ctx
  const projections = lookup.get('sessionProjections')
  if (!isPlainRecord(projections)) return undefined
  const reader: SessionProjectionReader = projections
  return typeof reader.stateOf === 'function' ? reader.stateOf(session, key) : undefined
}

function checkPlanModeService(candidate: unknown, agent: Agent): boolean {
  if (!isPlainRecord(candidate)) return false
  const planService: PlanModeGuardLookup = candidate
  return typeof planService.isRestricted === 'function' && planService.isRestricted(agent)
}

function isPlanModeActiveForAgent(ctx: Context, agent: Agent): boolean {
  const agentLookup: OptionalServiceLookup = agent.ctx
  const presets = agentLookup.get('agentPresets')
  if (isPlainRecord(presets)) {
    const presetLookup: PresetServiceLookup = presets
    if (typeof presetLookup.serviceFor === 'function'
      && checkPlanModeService(presetLookup.serviceFor(agent, 'planMode'), agent)) {
      return true
    }
  }
  if (checkPlanModeService(agentLookup.get('planMode'), agent)) return true

  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (!isPlainRecord(raw)) return false
  if (
    raw['active'] === true
    || raw['wanted'] === true
    || raw['ownActive'] === true
    || raw['ownWanted'] === true
  ) {
    return true
  }
  const running = raw['running']
  return isPlainRecord(running) && running['wanted'] === true
}

function isGoalModeActiveForAgent(ctx: Context, agent: Agent): boolean {
  const raw = readSessionProjectionState(ctx, agent.session, 'goal')
  if (!isPlainRecord(raw)) return false
  const current = raw['current']
  if (!isPlainRecord(current)) return false
  return typeof current['phase'] === 'string' && current['phase'] !== 'complete'
}

function isPlanActivationEvent(event: SessionEvent): boolean {
  const eventType = event.type as string
  const data: unknown = event.data
  if (!isPlainRecord(data)) return false
  if (eventType === 'plan/mode') {
    return data['active'] === true
  }
  if (eventType === 'command/run' && data['name'] === 'plan') {
    const args = typeof data['args'] === 'string' ? data['args'] : ''
    return args.trim().toLowerCase() !== 'off'
  }
  return false
}

function isGoalActivationEvent(event: SessionEvent): boolean {
  const eventType = event.type as string
  const data: unknown = event.data
  if (!isPlainRecord(data)) return false
  if (eventType === 'goal/change') {
    const action = typeof data['action'] === 'string' ? data['action'] : ''
    const phase = typeof data['phase'] === 'string' ? data['phase'] : ''
    return action !== 'clear' && phase !== 'complete'
  }
  if (eventType === 'command/run' && data['name'] === 'goal') {
    const args = typeof data['args'] === 'string' ? data['args'] : ''
    const trimmed = args.trim().toLowerCase()
    return trimmed.length > 0 && trimmed !== 'clear' && trimmed !== 'pause'
  }
  return false
}

function extractPlainUserText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isPlainRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

const SEARCH_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/**
 * Cordis Host service providing dual-route deferred tool registration and dynamic activation
 * (`avenlo_tools_search`) for root Avenlo Agents.
 */
export default class AvenloToolDeferralService extends Service implements AvenloToolDeferralContract {
  static readonly inject = ['agents', 'tools'] as const
  static readonly Config = AvenloToolDeferralConfigSchema

  private readonly enabled: boolean
  private readonly strictEagerAllowlist: boolean
  private readonly deferInheritedTools: boolean
  private readonly eagerAvenloTools: ReadonlySet<string>
  private readonly eagerInheritedTools: ReadonlySet<string>
  private readonly maxResultsPerSearch: number
  private readonly agentStates = new Map<Agent, AgentDeferralState>()
  private readonly reconcilingAgents = new WeakSet<Agent>()
  private readonly modelToolUpdateCache = new Map<string, boolean>()
  private readonly pendingModelToolUpdateResolutions = new Map<string, Promise<void>>()
  private reconciling = false
  private reconcilePending = false
  private selfTriggeredToolsChangeDepth = 0
  private externalToolsChanged = false
  private inAgentCreatedDepth = 0
  private inSessionEventDepth = 0
  private disposed = false

  constructor(ctx: Context, config: Partial<AvenloToolDeferralConfig> = {}) {
    super(ctx, 'avenloToolDeferral')
    this.enabled = config.enabled ?? true
    this.strictEagerAllowlist = config.strictEagerAllowlist ?? true
    this.deferInheritedTools = config.deferInheritedTools ?? true
    this.eagerAvenloTools = new Set([...DEFAULT_EAGER_AVENLO_TOOLS, ...(config.eagerTools ?? [])])
    this.eagerInheritedTools = new Set([
      ...DEFAULT_EAGER_INHERITED_TOOLS,
      ...DEFAULT_EAGER_AVENLO_TOOLS,
      ...(config.eagerTools ?? []),
    ])
    this.maxResultsPerSearch = Math.max(1, Math.min(12, config.maxResultsPerSearch ?? 5))

    ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
      const downstream = await next()
      return this.recoverUnknownDeferredToolCall(exec, result, downstream)
    }, { global: true })
    ctx.on('agent/created', ({ agent }) => {
      this.inAgentCreatedDepth += 1
      try {
        this.deferInheritedToolsForAgent(agent)
        this.syncModeRequiredTools(agent)
      } finally {
        this.inAgentCreatedDepth -= 1
      }
      return this.prefetchModelToolUpdate(agent).then(() => undefined)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.cleanupAgent(agent)
    })
    ctx.on('tools/change', () => {
      if (this.selfTriggeredToolsChangeDepth > 0) return
      this.externalToolsChanged = true
      if (this.reconciling) {
        this.reconcilePending = true
        return
      }
      this.reconcileAllRootAgents()
    })
    ctx.on('llm/adapters-updated', () => {
      this.modelToolUpdateCache.clear()
    })
    ctx.on('system-prompt/pre-assemble', async (context) => {
      if (context.readonly === true || context.agent === undefined) return
      await this.prefetchModelToolUpdate(context.agent)
      this.syncModeRequiredTools(context.agent)
    }, { global: true })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (this.disposed || !this.enabled || !this.isRootAgent(agent)) return
      if (message.source.kind !== 'user') return
      const text = extractPlainUserText(message.content)
      const msgKey = typeof message.id === 'string' && message.id.length > 0
        ? message.id
        : `text:${text}`
      this.handlePlainLanguagePrewarm(agent, msgKey, text)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (this.disposed || !this.enabled) return
      if ((event.type as string) === 'avenlo/tool-deferral') return
      const agent = this.findRootAgentBySession(session)
      if (agent === undefined) return
      this.inSessionEventDepth += 1
      try {
        if (event.type === 'request/header') {
          void this.prefetchModelToolUpdate(agent)
        }
        if (event.type === 'user/message' && event.data.source.kind === 'user') {
          const text = extractPlainUserText(event.data.content)
          const msgKey = typeof event.data.id === 'string' && event.data.id.length > 0
            ? event.data.id
            : `text:${text}`
          this.handlePlainLanguagePrewarm(agent, msgKey, text)
        }
        if (isPlanActivationEvent(event)) {
          this.promoteDeferredTools(agent, PLAN_MODE_REQUIRED_TOOLS)
        }
        if (isGoalActivationEvent(event)) {
          this.promoteDeferredTools(agent, GOAL_MODE_REQUIRED_TOOLS)
        } else if ((event.type as string) === 'goal/change' || (event.type as string) === 'plan/mode') {
          this.syncModeRequiredTools(agent)
        }
        const state = this.agentStates.get(agent)
        if (state !== undefined && state.pendingDeferralReport && agent.session.seq > 0) {
          this.scheduleDeferralReport(agent, state, true)
        }
      } finally {
        this.inSessionEventDepth -= 1
      }
    }, { global: true })
    for (const agent of ctx.agents.roots()) {
      this.deferInheritedToolsForAgent(agent)
      this.syncModeRequiredTools(agent)
      void this.prefetchModelToolUpdate(agent)
    }
    ctx.effect(() => () => {
      this.disposed = true
      for (const agent of [...this.agentStates.keys()]) {
        this.cleanupAgent(agent)
      }
      this.agentStates.clear()
      this.modelToolUpdateCache.clear()
      this.pendingModelToolUpdateResolutions.clear()
    })
  }

  /**
   * Register a tool for an Agent eagerly (if allowlisted or disabled) or into that Agent's deferred catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition.
   * @param options - Category, keywords, and eager override.
   * @returns Idempotent disposer unregistering the tool from whichever plane owns it.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: DeferredToolRegisterOptions = {},
  ): () => void {
    const isRoot = this.isRootAgent(agent)
    if (this.disposed || !this.enabled || !isRoot) {
      return agent.ctx.tools.register(definition)
    }
    const isMcpTool = definition.name.startsWith('mcp__')
    const allowlistedEager = this.eagerAvenloTools.has(definition.name)
    const legacyEagerAllowed = !this.strictEagerAllowlist && options.eager === true
    if (isMcpTool || allowlistedEager || legacyEagerAllowed) {
      const state = this.ensureAgentState(agent)
      state.ownRegisteredNames.add(definition.name)
      const rawDisposer = this.runSelfToolMutation(() =>
        this.withReconcilingGuard(agent, () => agent.ctx.tools.register(definition)),
      )
      if (definition.name === 'read' || definition.name === 'edit') {
        this.deferInheritedToolsForAgent(agent)
      }
      let removed = false
      return () => {
        if (removed) return
        removed = true
        state.ownRegisteredNames.delete(definition.name)
        this.runSelfToolMutation(() => {
          this.withReconcilingGuard(agent, () => {
            rawDisposer()
          })
        })
        if ((definition.name === 'read' || definition.name === 'edit') && this.agentStates.has(agent)) {
          this.deferInheritedToolsForAgent(agent)
        }
      }
    }

    const state = this.ensureAgentState(agent)
    state.ownRegisteredNames.add(definition.name)
    const previous = state.entries.get(definition.name)
    if (previous !== undefined) {
      this.runSelfToolMutation(() => {
        this.withReconcilingGuard(agent, () => {
          previous.activeDisposer?.()
        })
      })
      previous.activeDisposer = undefined
    }
    const entry: StoredDeferredEntry = {
      source: 'registered',
      definition,
      category: options.category ?? inferCategoryFromToolName(definition.name),
      keywords: mergeSearchKeywords(definition.name, options.keywords),
      parametersSummary: summarizeToolParameters(definition.parameters),
      activated: false,
    }
    state.entries.set(definition.name, entry)
    this.runSelfToolMutation(() => {
      this.withReconcilingGuard(agent, () => {
        this.ensureSearchToolMounted(agent, state)
      })
    })
    if (definition.name === 'read' || definition.name === 'edit') {
      this.deferInheritedToolsForAgent(agent)
    }
    this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)

    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = state.entries.get(definition.name)
      if (current === entry) {
        state.entries.delete(definition.name)
        state.ownRegisteredNames.delete(definition.name)
        this.runSelfToolMutation(() => {
          this.withReconcilingGuard(agent, () => {
            current.activeDisposer?.()
          })
        })
        current.activeDisposer = undefined
      }
      if ((definition.name === 'read' || definition.name === 'edit') && this.agentStates.has(agent)) {
        this.deferInheritedToolsForAgent(agent)
      }
      if (state.entries.size === 0 && state.deniedInheritedNames.size === 0) {
        if (state.searchActivatedNames.size === 0) {
          this.cleanupAgent(agent)
        } else {
          if (state.searchToolDisposer !== undefined) {
            this.runSelfToolMutation(() => {
              this.withReconcilingGuard(agent, () => {
                state.searchToolDisposer?.()
              })
            })
            state.searchToolDisposer = undefined
          }
          this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
        }
      } else if (this.agentStates.has(agent)) {
        this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
      }
    }
  }

  /**
   * List currently indexed deferred tool snapshots for an Agent (diagnostic/test inspection).
   * @param agent - Target Agent scope.
   * @returns Read-only snapshot of indexed deferred entries.
   */
  listDeferredTools(agent: Agent): readonly IndexedDeferredTool[] {
    const state = this.agentStates.get(agent)
    if (state === undefined) return []
    return [...state.entries.values()].map(entry => ({
      name: entry.definition.name,
      category: entry.category,
      description: entry.definition.description,
      keywords: entry.keywords,
      parametersSummary: entry.parametersSummary,
      activated: entry.activated,
    }))
  }

  private recoverUnknownDeferredToolCall(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    downstream: PostToolDecision,
  ): PostToolDecision {
    if (downstream.kind === 'block' || downstream.value !== undefined) return downstream
    if (
      this.disposed
      || !this.enabled
      || exec.agent === undefined
      || !this.isRootAgent(exec.agent)
      || !result.isError
      || result.error.info?.code !== 'UNKNOWN_TOOL'
    ) {
      return downstream
    }
    const state = this.agentStates.get(exec.agent)
    if (state === undefined) return downstream

    const exact = state.entries.get(exec.name)
    if (exact !== undefined) {
      this.promoteDeferredTools(exec.agent, [exec.name])
      if (exec.agent.ctx.tools.get(exec.name, exec.agent) === undefined) {
        return downstream
      }
      const ptcMode = this.isPtcMode(exec.agent)
      const paramSummary = formatActivatedParameterSummary(exact.definition.parameters)
      const shortDesc = exact.definition.description.trim().slice(0, 140)
      const retryLine = ptcMode
        ? `Use \`${RUN_CODE_NAME}\` and invoke \`await tools.${exec.name}(...)\` on your next step (never call \`${exec.name}\` directly outside \`${RUN_CODE_NAME}\`, and no \`${AVENLO_TOOLS_SEARCH_NAME}\` call is needed).`
        : `Retry calling \`${exec.name}\` directly on your next step (no \`${AVENLO_TOOLS_SEARCH_NAME}\` call needed).`
      const text = [
        `Deferred tool \`${exec.name}\` was not activated yet and has now been activated for your next step.`,
        ...(shortDesc.length > 0 ? [`Purpose: ${shortDesc}`] : []),
        `Parameters: ${paramSummary}`,
        retryLine,
      ].join('\n')
      return {
        kind: 'accept',
        ...(downstream.additionalContexts !== undefined ? { additionalContexts: downstream.additionalContexts } : {}),
        content: [{ type: 'text', text }],
      }
    }

    const candidates = this.findNearMissDeferredTools(state, exec.name)
    const primary = candidates[0]
    if (primary === undefined) return downstream

    const ptcMode = this.isPtcMode(exec.agent)
    const existingText = extractTextFromBlocks(downstream.content ?? result.content)
    const candidateLines = candidates.map((hit) => {
      const desc = hit.description.trim().slice(0, 100)
      return `- \`${hit.name}\`${desc.length > 0 ? `: ${desc}` : ''} ${hit.parametersSummary}`
    })
    const primaryQuery = primary.name
    const searchGuidance = ptcMode
      ? `Use \`${RUN_CODE_NAME}\` and call \`await tools.${AVENLO_TOOLS_SEARCH_NAME}({ query: "${primaryQuery}" })\` to inspect schemas and activate the tool before invoking \`await tools.<name>(...)\` inside \`${RUN_CODE_NAME}\`.`
      : `Call \`${AVENLO_TOOLS_SEARCH_NAME}({ query: "${primaryQuery}" })\` to inspect schemas and activate the tool before retrying.`
    const recoveryNote = [
      'Closest matching deferred tool(s) in catalog (not auto-activated):',
      ...candidateLines,
      searchGuidance,
    ].join('\n')
    const combinedText = existingText.length > 0 ? `${existingText}\n\n${recoveryNote}` : recoveryNote
    return {
      kind: 'accept',
      ...(downstream.additionalContexts !== undefined ? { additionalContexts: downstream.additionalContexts } : {}),
      content: [{ type: 'text', text: combinedText }],
    }
  }

  private findNearMissDeferredTools(state: AgentDeferralState, rawName: string): IndexedDeferredTool[] {
    const queryLower = rawName.trim().toLowerCase()
    if (queryLower.length === 0) return []

    const indexed: IndexedDeferredTool[] = [...state.entries.values()].map(entry => ({
      name: entry.definition.name,
      category: entry.category,
      description: entry.definition.description,
      keywords: entry.keywords,
      parametersSummary: entry.parametersSummary,
      activated: entry.activated,
    }))
    if (indexed.length === 0) return []

    const ranked: { readonly hit: IndexedDeferredTool; readonly rank: number }[] = []
    for (const item of indexed) {
      const nameLower = item.name.toLowerCase()
      if (queryLower.length >= 4 && (nameLower.endsWith(`_${queryLower}`) || queryLower.endsWith(`_${nameLower}`))) {
        ranked.push({ hit: item, rank: 0.5 })
        continue
      }
      if (queryLower.length >= 3) {
        const dist = boundedDamerauLevenshtein(queryLower, nameLower, 2)
        if (dist <= 2) {
          ranked.push({ hit: item, rank: dist })
          continue
        }
        if (nameLower.startsWith('avenlo_') && !queryLower.startsWith('avenlo_') && queryLower.length >= 4) {
          const suffixDist = boundedDamerauLevenshtein(queryLower, nameLower.slice('avenlo_'.length), 2)
          if (suffixDist <= 2) {
            ranked.push({ hit: item, rank: suffixDist + 0.5 })
          }
        }
      }
    }
    ranked.sort((a, b) => a.rank - b.rank || a.hit.name.localeCompare(b.hit.name))

    const picked = new Map<string, IndexedDeferredTool>()
    for (const { hit } of ranked) {
      picked.set(hit.name, hit)
      if (picked.size >= 3) break
    }

    if (picked.size < 3) {
      const queryTokens = tokenizeToolSearchText(queryLower)
      const specificTokens = queryTokens.filter(tok => tok !== 'avenlo')
      const bm25Hits = searchDeferredTools(indexed, rawName, { limit: 3 })
      for (const hit of bm25Hits) {
        if (picked.has(hit.name)) continue
        const entry = indexed.find(item => item.name === hit.name)
        if (entry === undefined) continue
        if (specificTokens.length > 0) {
          const entryTokens = new Set(tokenizeToolSearchText([
            entry.name,
            entry.category,
            ...entry.keywords,
            entry.description,
          ].join(' ')))
          if (!specificTokens.some(tok => entryTokens.has(tok))) continue
        }
        picked.set(entry.name, entry)
        if (picked.size >= 3) break
      }
    }

    return [...picked.values()]
  }

  private isRootAgent(agent: Agent): boolean {
    return this.ctx.agents.roots().includes(agent)
      && agent.session.header.origin !== 'subagent'
  }

  private findRootAgentBySession(session: Session): Agent | undefined {
    for (const candidate of this.ctx.agents.roots()) {
      if (candidate.session === session && candidate.session.header.origin !== 'subagent') {
        return candidate
      }
    }
    return undefined
  }

  private syncModeRequiredTools(agent: Agent): void {
    if (this.disposed || !this.enabled || !this.isRootAgent(agent)) return
    if (isPlanModeActiveForAgent(this.ctx, agent)) {
      this.promoteDeferredTools(agent, PLAN_MODE_REQUIRED_TOOLS)
    }
    if (isGoalModeActiveForAgent(this.ctx, agent)) {
      this.promoteDeferredTools(agent, GOAL_MODE_REQUIRED_TOOLS)
    }
  }

  private isPtcMode(agent: Agent): boolean {
    return agent.ctx.tools.get(RUN_CODE_NAME, agent) !== undefined
  }

  private resolveAgentRoute(agent: Agent): { readonly provider: string; readonly model: string } | undefined {
    const sessionRecord: unknown = agent.session
    const headerConfig = isPlainRecord(sessionRecord) && typeof sessionRecord['requestHeader'] === 'function'
      ? agent.session.requestHeader()?.config
      : undefined
    const options: unknown = agent.options
    const optionProvider = isPlainRecord(options) && typeof options['provider'] === 'string' ? options['provider'] : undefined
    const optionModel = isPlainRecord(options) && typeof options['model'] === 'string' ? options['model'] : undefined
    const provider = headerConfig?.provider ?? optionProvider
    const model = headerConfig?.model ?? optionModel
    if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
      return undefined
    }
    return { provider, model }
  }

  private supportsDynamicToolUpdate(agent: Agent): boolean {
    const route = this.resolveAgentRoute(agent)
    if (route === undefined) return false
    const key = `${route.provider}\0${route.model}`
    return this.modelToolUpdateCache.get(key) === true
  }

  private async prefetchModelToolUpdate(agent: Agent): Promise<void> {
    const route = this.resolveAgentRoute(agent)
    if (route === undefined) return
    const key = `${route.provider}\0${route.model}`
    if (this.modelToolUpdateCache.has(key)) return
    const inflight = this.pendingModelToolUpdateResolutions.get(key)
    if (inflight !== undefined) {
      await inflight
      return
    }
    const lookup: OptionalServiceLookup = this.ctx
    const llm = lookup.get('llm')
    if (!isPlainRecord(llm) || typeof llm['resolveModelInfo'] !== 'function') {
      return
    }
    const resolveModelInfo = llm['resolveModelInfo'] as (provider: string, model: string) => Promise<unknown>
    const task = (async () => {
      try {
        const info = await resolveModelInfo.call(llm, route.provider, route.model)
        if (this.disposed) return
        const supported = isPlainRecord(info)
          && (info['toolUpdate'] === 'addition-only' || info['toolUpdate'] === 'in-history')
        this.modelToolUpdateCache.set(key, supported)
      } catch {
        // Fail-closed to false on Turn 2+ if adapter/model resolution is unavailable.
      } finally {
        this.pendingModelToolUpdateResolutions.delete(key)
      }
    })()
    this.pendingModelToolUpdateResolutions.set(key, task)
    await task
  }

  private handlePlainLanguagePrewarm(agent: Agent, msgKey: string, text: string): void {
    const state = this.agentStates.get(agent)
    if (state === undefined) return
    if (state.lastPrewarmedMessageKey === msgKey) return
    state.lastPrewarmedMessageKey = msgKey

    const sessionRecord: unknown = agent.session
    const isTurn2Plus = isPlainRecord(sessionRecord) && typeof sessionRecord['requestHeader'] === 'function'
      && agent.session.requestHeader() !== undefined
    if (isTurn2Plus && (this.isPtcMode(agent) || !this.supportsDynamicToolUpdate(agent))) {
      return
    }
    const tools = detectPlainLanguageToolPrewarm(text)
    if (tools.length > 0) {
      this.promoteDeferredTools(agent, tools)
    }
  }

  private scheduleDeferralReport(agent: Agent, state: AgentDeferralState, deferMicrotask = false): void {
    const deferredTools = countDeferredEntries(state)
    if (state.lastEmittedDeferredTools === undefined && deferredTools === 0) {
      state.pendingDeferralReport = false
      return
    }
    if (deferredTools === state.lastEmittedDeferredTools) {
      state.pendingDeferralReport = false
      return
    }
    state.pendingDeferralReport = true
    if (agent.session.seq === 0) return
    if (deferMicrotask || this.inSessionEventDepth > 0 || this.inAgentCreatedDepth > 0) {
      if (state.reportFlushScheduled) return
      state.reportFlushScheduled = true
      queueMicrotask(() => {
        state.reportFlushScheduled = false
        this.flushDeferralReport(agent)
      })
      return
    }
    this.flushDeferralReport(agent)
  }

  private flushDeferralReport(agent: Agent): void {
    if (this.disposed || !this.enabled) return
    const state = this.agentStates.get(agent)
    if (state === undefined || !state.pendingDeferralReport) return
    if (!this.isRootAgent(agent) || agent.session.seq === 0) return
    const deferredTools = countDeferredEntries(state)
    if (state.lastEmittedDeferredTools === undefined && deferredTools === 0) {
      state.pendingDeferralReport = false
      return
    }
    if (deferredTools === state.lastEmittedDeferredTools) {
      state.pendingDeferralReport = false
      return
    }
    const activeTools = agent.ctx.tools.schemas(agent).length
    state.pendingDeferralReport = false
    state.lastEmittedDeferredTools = deferredTools
    agent.session.append('avenlo/tool-deferral', { deferredTools, activeTools })
  }

  private runSelfToolMutation<T>(fn: () => T): T {
    this.selfTriggeredToolsChangeDepth += 1
    try {
      return fn()
    } finally {
      this.selfTriggeredToolsChangeDepth -= 1
    }
  }

  private promoteDeferredTools(agent: Agent, names: readonly string[]): {
    readonly newlyActivated: string[]
    readonly alreadyActive: string[]
  } {
    const state = this.agentStates.get(agent)
    if (state === undefined) return { newlyActivated: [], alreadyActive: [] }
    const newlyActivated: string[] = []
    const alreadyActive: string[] = []
    let inheritedMaskChanged = false

    this.runSelfToolMutation(() => {
      this.withReconcilingGuard(agent, () => {
        for (const name of names) {
          const entry = state.entries.get(name)
          if (entry === undefined) continue
          state.searchActivatedNames.add(name)
          if (entry.activated) {
            alreadyActive.push(name)
            continue
          }
          if (entry.source === 'registered') {
            entry.activeDisposer = agent.ctx.tools.register(entry.definition)
          } else {
            state.deniedInheritedNames.delete(name)
            inheritedMaskChanged = true
          }
          entry.activated = true
          newlyActivated.push(name)
        }

        if (inheritedMaskChanged) {
          state.disposeDeny?.()
          state.disposeDeny = undefined
          if (state.deniedInheritedNames.size > 0) {
            state.disposeDeny = agent.ctx.tools.restrict({ deny: [...state.deniedInheritedNames] })
          }
        }
      })
    })

    if (newlyActivated.length > 0) {
      this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
    }

    return { newlyActivated, alreadyActive }
  }

  private withReconcilingGuard<T>(agent: Agent, fn: () => T): T {
    const alreadyGuarded = this.reconcilingAgents.has(agent)
    if (!alreadyGuarded) this.reconcilingAgents.add(agent)
    try {
      return fn()
    } finally {
      if (!alreadyGuarded) this.reconcilingAgents.delete(agent)
    }
  }

  private hasToolCapability(agent: Agent, state: AgentDeferralState, name: string): boolean {
    return agent.ctx.tools.get(name, agent) !== undefined || state.entries.has(name)
  }

  private hasDedicatedReadEditTools(agent: Agent, state: AgentDeferralState): boolean {
    return this.hasToolCapability(agent, state, 'read')
      && this.hasToolCapability(agent, state, 'edit')
  }

  private consumePendingReconcile(): boolean {
    if (!this.reconcilePending || this.disposed) return false
    this.reconcilePending = false
    return true
  }

  private reconcileAllRootAgents(): void {
    if (this.disposed || !this.enabled || !this.deferInheritedTools) return
    if (this.reconciling) {
      this.reconcilePending = true
      return
    }
    this.reconciling = true
    this.reconcilePending = true
    try {
      while (this.consumePendingReconcile()) {
        const forceRefresh = this.externalToolsChanged
        this.externalToolsChanged = false
        for (const agent of this.ctx.agents.roots()) {
          this.deferInheritedToolsForAgent(agent, forceRefresh)
        }
      }
    } finally {
      this.reconciling = false
      this.reconcilePending = false
      this.externalToolsChanged = false
    }
  }

  private deferInheritedToolsForAgent(agent: Agent, forceRefresh = false): void {
    if (this.disposed || !this.enabled || !this.deferInheritedTools || !this.isRootAgent(agent)) return
    if (this.reconcilingAgents.has(agent)) return

    this.withReconcilingGuard(agent, () => {
      const state = this.ensureAgentState(agent)
      const visibleSchemas = agent.ctx.tools.schemas(agent)
      const liveVisibleDefs = new Map<string, ToolDefinition>()
      for (const schema of visibleSchemas) {
        const def = agent.ctx.tools.get(schema.name, agent)
        /* v8 ignore next -- every visible schema resolves to its live ToolDefinition */
        if (def !== undefined) liveVisibleDefs.set(schema.name, def)
      }
      const visibleReadEdit = (
        (liveVisibleDefs.has('read') || state.entries.has('read'))
        && (liveVisibleDefs.has('edit') || state.entries.has('edit'))
      )
      const newlyVisibleToDeny: string[] = []
      for (const name of liveVisibleDefs.keys()) {
        if (name === RUN_CODE_NAME || name === AVENLO_TOOLS_SEARCH_NAME) continue
        if (name.startsWith('mcp__')) continue
        if (this.eagerInheritedTools.has(name)) continue
        if (state.ownRegisteredNames.has(name)) continue
        if (state.nonRestrictableNames.has(name)) continue
        if (state.searchActivatedNames.has(name)) continue
        if (!visibleReadEdit && SHELL_FALLBACK_TOOLS.has(name)) continue
        if (!state.deniedInheritedNames.has(name)) {
          newlyVisibleToDeny.push(name)
        }
      }
      const deniedBecomingExempt: string[] = []
      for (const name of state.deniedInheritedNames) {
        if (
          name === RUN_CODE_NAME
          || name === AVENLO_TOOLS_SEARCH_NAME
          || name.startsWith('mcp__')
          || this.eagerInheritedTools.has(name)
          || state.ownRegisteredNames.has(name)
          || state.nonRestrictableNames.has(name)
          || state.searchActivatedNames.has(name)
          || (!visibleReadEdit && SHELL_FALLBACK_TOOLS.has(name))
        ) {
          deniedBecomingExempt.push(name)
        }
      }
      if (!forceRefresh && newlyVisibleToDeny.length === 0 && deniedBecomingExempt.length === 0) {
        if (state.entries.size > 0) {
          this.runSelfToolMutation(() => {
            this.ensureSearchToolMounted(agent, state)
          })
        } else if (state.searchToolDisposer !== undefined) {
          this.runSelfToolMutation(() => {
            state.searchToolDisposer?.()
          })
          state.searchToolDisposer = undefined
        }
        this.syncModeRequiredTools(agent)
        this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
        return
      }

      if (state.disposeDeny !== undefined) {
        this.runSelfToolMutation(() => {
          state.disposeDeny?.()
        })
        state.disposeDeny = undefined
      }

      const liveDefs = new Map<string, ToolDefinition>()
      for (const schema of agent.ctx.tools.schemas(agent)) {
        const def = agent.ctx.tools.get(schema.name, agent)
        /* v8 ignore next -- every visible schema resolves to its live ToolDefinition */
        if (def !== undefined) liveDefs.set(schema.name, def)
      }

      for (const [name, entry] of state.entries) {
        if (entry.source === 'inherited' && (!liveDefs.has(name) || name.startsWith('mcp__'))) {
          state.entries.delete(name)
        }
      }
      for (const name of [...state.deniedInheritedNames]) {
        if (!liveDefs.has(name) || name.startsWith('mcp__')) {
          state.deniedInheritedNames.delete(name)
        }
      }
      for (const name of [...state.nonRestrictableNames]) {
        if (!liveDefs.has(name) || name.startsWith('mcp__')) {
          state.nonRestrictableNames.delete(name)
        }
      }

      const hasDedicatedReadEdit = this.hasDedicatedReadEditTools(agent, state)
      if (!hasDedicatedReadEdit) {
        for (const shellName of SHELL_FALLBACK_TOOLS) {
          state.deniedInheritedNames.delete(shellName)
          const existing = state.entries.get(shellName)
          if (existing !== undefined && existing.source === 'inherited') {
            state.entries.delete(shellName)
          }
        }
      }

      const targetDeny: string[] = []
      for (const name of liveDefs.keys()) {
        if (name === RUN_CODE_NAME || name === AVENLO_TOOLS_SEARCH_NAME) continue
        if (name.startsWith('mcp__')) continue
        if (this.eagerInheritedTools.has(name)) continue
        if (state.ownRegisteredNames.has(name)) continue
        if (state.nonRestrictableNames.has(name)) continue
        if (state.searchActivatedNames.has(name)) continue
        if (!hasDedicatedReadEdit && SHELL_FALLBACK_TOOLS.has(name)) continue
        targetDeny.push(name)
      }

      if (targetDeny.length === 0) {
        state.deniedInheritedNames.clear()
        if (state.entries.size === 0 && state.searchToolDisposer !== undefined) {
          this.runSelfToolMutation(() => {
            state.searchToolDisposer?.()
          })
          state.searchToolDisposer = undefined
        }
        this.syncModeRequiredTools(agent)
        this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
        return
      }

      const applied = this.runSelfToolMutation(() => this.applyDenyRestriction(agent, targetDeny))
      for (const ignored of applied.nonRestrictable) {
        state.nonRestrictableNames.add(ignored)
      }
      state.disposeDeny = applied.disposer
      state.deniedInheritedNames.clear()

      for (const name of applied.denied) {
        state.deniedInheritedNames.add(name)
        const def = liveDefs.get(name)
        /* v8 ignore next -- only names resolved from liveDefs enter targetDeny */
        if (def === undefined) continue
        const existing = state.entries.get(name)
        if (existing === undefined || existing.definition !== def) {
          state.entries.set(name, {
            source: 'inherited',
            definition: def,
            category: inferCategoryFromToolName(name),
            keywords: mergeSearchKeywords(name),
            parametersSummary: summarizeToolParameters(def.parameters),
            activated: false,
          })
        }
      }

      if (state.entries.size > 0) {
        this.runSelfToolMutation(() => {
          this.ensureSearchToolMounted(agent, state)
        })
      }
      this.syncModeRequiredTools(agent)
      this.scheduleDeferralReport(agent, state, this.inAgentCreatedDepth > 0 || this.inSessionEventDepth > 0)
    })
  }

  private applyDenyRestriction(
    agent: Agent,
    names: readonly string[],
  ): {
    readonly disposer?: () => void
    readonly denied: readonly string[]
    readonly nonRestrictable: readonly string[]
  } {
    try {
      const disposer = agent.ctx.tools.restrict({ deny: names })
      return { disposer, denied: names, nonRestrictable: [] }
    } catch {
      const partitioned = this.partitionRestrictable(agent, names)
      const disposer = partitioned.restrictable.length > 0
        ? agent.ctx.tools.restrict({ deny: partitioned.restrictable })
        : undefined
      return {
        ...(disposer === undefined ? {} : { disposer }),
        denied: partitioned.restrictable,
        nonRestrictable: partitioned.nonRestrictable,
      }
    }
  }

  private partitionRestrictable(agent: Agent, names: readonly string[]): {
    readonly restrictable: string[]
    readonly nonRestrictable: string[]
  } {
    try {
      const probe = agent.ctx.tools.restrict({ deny: names })
      probe()
      return { restrictable: [...names], nonRestrictable: [] }
    } catch {
      if (names.length === 1) {
        return { restrictable: [], nonRestrictable: [...names] }
      }
      const mid = Math.floor(names.length / 2)
      const left = this.partitionRestrictable(agent, names.slice(0, mid))
      const right = this.partitionRestrictable(agent, names.slice(mid))
      return {
        restrictable: [...left.restrictable, ...right.restrictable],
        nonRestrictable: [...left.nonRestrictable, ...right.nonRestrictable],
      }
    }
  }

  private ensureAgentState(agent: Agent): AgentDeferralState {
    let state = this.agentStates.get(agent)
    if (state === undefined) {
      state = {
        entries: new Map(),
        ownRegisteredNames: new Set(),
        nonRestrictableNames: new Set(),
        deniedInheritedNames: new Set(),
        searchActivatedNames: new Set(),
        pendingDeferralReport: false,
        reportFlushScheduled: false,
      }
      this.agentStates.set(agent, state)
    }
    return state
  }

  private findDeferredMcpSearchHints(agent: Agent, query: string): {
    readonly mcpSearchTools: string[]
    readonly matchedDeferredMcpTools: string[]
  } {
    const schemas = agent.ctx.tools.schemas(agent)
    const mcpSearchTools = schemas
      .filter(schema => schema.name.startsWith('mcp__') && schema.name.endsWith('__search_tools'))
      .map(schema => schema.name)
      .sort()
    const queryTokens = tokenizeToolSearchText(query)
    const queryLower = query.trim().toLowerCase()
    const matchedDeferredMcpTools: string[] = []
    for (const schema of schemas) {
      if (!schema.name.startsWith('mcp__') || schema.deferLoading !== true) continue
      const haystack = `${schema.name} ${schema.description}`.toLowerCase()
      const hit = (queryLower.length >= 2 && haystack.includes(queryLower))
        || queryTokens.some(tok => haystack.includes(tok))
      if (hit) matchedDeferredMcpTools.push(schema.name)
    }
    return { mcpSearchTools, matchedDeferredMcpTools }
  }

  private ensureSearchToolMounted(agent: Agent, state: AgentDeferralState): void {
    if (state.searchToolDisposer !== undefined) return
    const searchTool = defineTool({
      name: AVENLO_TOOLS_SEARCH_NAME,
      description: SEARCH_TOOL_DESCRIPTION,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '关键词或工具名（如 "pwsh"、"remember"、"定时"）。',
        },
        category: {
          type: 'string',
          enum: [...DEFERRED_TOOL_CATEGORIES],
          description: '分类。',
        },
        limit: {
          type: 'integer',
          description: '上限（1–12，默认 5）。',
        },
      },
      output: SEARCH_OUTPUT,
      execute: (args, exec) => {
        exec.signal.throwIfAborted()
        const agents = this.ctx.get('agents')
        if (
          this.disposed
          || exec.agent !== agent
          || agent.session.header.origin === 'subagent'
          || agents?.get(agent.id) !== agent
          || !agents.roots().includes(agent)
        ) {
          throw new Error('avenlo_tools_search: live root agent required')
        }
        const effectiveLimit = Math.min(this.maxResultsPerSearch, Math.max(1, args.limit ?? this.maxResultsPerSearch))
        const catalog = this.listDeferredTools(agent).filter(item => !item.name.startsWith('mcp__'))
        const hits = searchDeferredTools(catalog, args.query, {
          ...(args.category === undefined ? {} : { category: args.category }),
          limit: effectiveLimit,
        })
        const { newlyActivated, alreadyActive } = this.promoteDeferredTools(
          agent,
          hits.map(hit => hit.name),
        )

        const categories = [...new Set(catalog.map(item => item.category))].sort()
        const mcpHints = hits.length === 0 ? this.findDeferredMcpSearchHints(agent, args.query) : undefined
        const mcpHintText = mcpHints !== undefined && mcpHints.mcpSearchTools.length > 0
          ? (this.isPtcMode(agent)
            ? `MCP 工具由各自服务器的 search_tools 管理（可用：${mcpHints.mcpSearchTools.join(', ')}），请在 ${RUN_CODE_NAME} 中调用 await tools.<server_search_tool>(...) 检索并激活；avenlo_tools_search 不会直接激活 deferLoading MCP 存根。`
            : `MCP 工具由各自服务器的 search_tools 管理（可用：${mcpHints.mcpSearchTools.join(', ')}），请调用对应 mcp__<server>__search_tools 检索并激活；avenlo_tools_search 不会直接激活 deferLoading MCP 存根。`)
          : undefined
        const mcpRedirect = mcpHints !== undefined && mcpHints.mcpSearchTools.length > 0 && mcpHintText !== undefined
          ? {
            mcpSearchTools: mcpHints.mcpSearchTools,
            ...(mcpHints.matchedDeferredMcpTools.length > 0 ? { mcpDeferredStubs: mcpHints.matchedDeferredMcpTools } : {}),
            hint: mcpHintText,
          }
          : undefined
        return Promise.resolve({
          result: JSON.stringify({
            query: args.query,
            newlyActivated,
            alreadyActive,
            matches: hits.map(hit => ({
              name: hit.name,
              category: hit.category,
              parameters: hit.parametersSummary,
              description: hit.description.slice(0, 160),
              activated: true,
            })),
            ...(hits.length === 0
              ? (mcpRedirect ?? { availableCategories: categories, hint: '未匹配到工具，请尝试更短的关键词或指定 category。' })
              : {}),
          }),
        })
      },
    })
    state.searchToolDisposer = agent.ctx.tools.register(searchTool)
  }

  private cleanupAgent(agent: Agent): void {
    const state = this.agentStates.get(agent)
    if (state === undefined) return
    this.agentStates.delete(agent)
    state.pendingDeferralReport = false
    this.runSelfToolMutation(() => {
      try {
        state.searchToolDisposer?.()
      } finally {
        state.searchToolDisposer = undefined
        try {
          state.disposeDeny?.()
        } finally {
          state.disposeDeny = undefined
          state.deniedInheritedNames.clear()
          for (const entry of state.entries.values()) {
            try {
              entry.activeDisposer?.()
            } finally {
              entry.activeDisposer = undefined
              entry.activated = false
            }
          }
          state.entries.clear()
          state.ownRegisteredNames.clear()
          state.nonRestrictableNames.clear()
          state.searchActivatedNames.clear()
        }
      }
    })
  }
}
