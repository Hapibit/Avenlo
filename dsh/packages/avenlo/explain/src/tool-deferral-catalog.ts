/**
 * Static tool catalog metadata, plain-language prewarm rules, and bilingual search synonyms
 * backing `@deepseek-ai/dsh-avenlo-explain/tool-deferral`.
 */

import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

/** Tool name for the unified Avenlo deferred-tool discovery and activation tool. */
export const AVENLO_TOOLS_SEARCH_NAME = 'avenlo_tools_search'

/** Supported domain categories exposed by `avenlo_tools_search`. */
export const DEFERRED_TOOL_CATEGORIES = [
  'memory', 'knowledge', 'graph', 'explain', 'practice', 'observation', 'companion', 'pet',
  'schedule', 'goal', 'workflow', 'delegation', 'web', 'jobs', 'skill', 'deliverables', 'general',
] as const

/** Supported domain category literal union for deferred tools. */
export type DeferredToolCategory = (typeof DEFERRED_TOOL_CATEGORIES)[number]

/** Core Avenlo tools that stay eagerly mounted on Turn 1 by default. */
export const DEFAULT_EAGER_AVENLO_TOOLS: ReadonlySet<string> = new Set([
  AVENLO_TOOLS_SEARCH_NAME,
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_voice_hangup',
])

/** Core coding tools inherited from presets that stay eager on Turn 1 by default. */
export const DEFAULT_EAGER_INHERITED_TOOLS: ReadonlySet<string> = new Set([
  'read', 'glob', 'grep', 'write', 'edit', RUN_CODE_NAME,
])

/** Shell fallback tools kept eager on Turn 1 when an agent lacks dedicated `read` + `edit` tools. */
export const SHELL_FALLBACK_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash'])

/** Deferred tools automatically un-denied when an agent enters or resumes `/plan` mode. */
export const PLAN_MODE_REQUIRED_TOOLS: readonly string[] = ['exit_plan_mode', 'ask_user_question']

/** Deferred tools automatically un-denied when an agent has an active `/goal`. */
export const GOAL_MODE_REQUIRED_TOOLS: readonly string[] = ['get_goal', 'create_goal', 'update_goal', 'todo_write']

/** Deferred desktop GUI tools automatically promoted when an agent enters a Skydive desktop turn. */
export const SKYDIVE_MODE_REQUIRED_TOOLS: readonly string[] = [
  'avenlo_observe_windows', 'avenlo_observe_screen', 'avenlo_observe_zoom', 'avenlo_observe_clear', 'avenlo_observe_act',
  'avenlo_voice_hangup',
]

interface SkydiveTurnRegistryPort {
  has(sessionId: unknown): unknown
}

function isSkydiveTurnRegistryPort(value: unknown): value is SkydiveTurnRegistryPort {
  return typeof value === 'object' && value !== null && 'has' in value && typeof value.has === 'function'
}

/**
 * Check whether `agent`'s session currently has an active Skydive desktop turn registered on `ctx`.
 * @param ctx - Cordis context exposing optional `avenloSkydiveTurns` registry.
 * @param sessionId - Target session identifier.
 * @returns `true` when `sessionId` is currently executing a Skydive desktop turn.
 */
export function isSkydiveTurnActiveOnContext(ctx: { get(name: string): unknown }, sessionId: unknown): boolean {
  const turns = ctx.get('avenloSkydiveTurns')
  return isSkydiveTurnRegistryPort(turns) && turns.has(sessionId) === true
}

interface PlainLanguagePrewarmRule {
  readonly pattern?: RegExp
  readonly match?: (userText: string) => boolean
  readonly tools: readonly string[]
}

const NON_PUBLIC_PREWARM_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '0.0.0.0',
  '[::1]',
  '::1',
  'www.w3.org',
  'w3.org',
  'schemas.xmlsoap.org',
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  'example.com',
  'www.example.com',
  'example.org',
  'www.example.org',
  'example.net',
  'www.example.net',
])

function isPrivateOrLoopbackIpv4(hostname: string): boolean {
  const parts = hostname.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map(part => (/^\d{1,3}$/u.test(part) ? Number(part) : -1))
  if (octets.some(n => n < 0 || n > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function stripTrailingSentencePunctuation(rawUrl: string): string {
  let end = rawUrl.length
  while (end > 0) {
    const ch = rawUrl[end - 1]
    if (ch === undefined) break
    if (ch === ']') {
      const openBrackets = (rawUrl.slice(0, end).match(/\[/gu) ?? []).length
      const closeBrackets = (rawUrl.slice(0, end).match(/\]/gu) ?? []).length
      if (closeBrackets <= openBrackets) break
    }
    if (!/[.,;!?。，；！？）》)\]]/u.test(ch)) break
    end -= 1
  }
  return rawUrl.slice(0, end)
}

const EXPLICIT_WEB_INTENT_RE = new RegExp([
  '联网|上网查|搜一下最新|查一下最新|查最新|网页内容',
  'search\\s+the\\s+web|latest\\s+(?:news|release|version|docs)|fetch\\s+(?:this\\s+)?url',
].join('|'), 'iu')

const CODING_UI_CONTEXT_RE = new RegExp([
  '\\b(?:react|vue|svelte|angular|css|dom|html|markdown|tsx|jsx|component|modal|dropdown|handler|hook|props|state|bug|fix|render|tests?|spec)\\b',
  '\\.[jt]sx?\\b|\\.vue\\b|\\.css\\b|\\.md\\b',
  '组件|前端|渲染|堆栈|代码|样式|回调|事件冒泡',
].join('|'), 'iu')

const EXPLICIT_DESKTOP_GUI_RE = new RegExp([
  '看下?屏幕|看屏|截屏|截图|录屏',
  '屏幕(?:上|里|现在|显示|内容|有什么|画面)',
  '(?:查看|看看|列出|当前).{0,12}桌面',
  '桌面.{0,16}(?:有哪些|有什么|列表|窗口|弹窗|打开|关闭|切换|最大化|最小化|截图|截屏)',
  '帮我(?:点一下|点击|操作)',
  '\\bscreenshot\\b',
  '(?:check|see|read|capture|look\\s+at)\\s+(?:the\\s+|my\\s+)?screen\\b',
  '\\bwindows?\\s+on\\s+(?:the\\s+)?desktop\\b',
].join('|'), 'iu')

const AMBIGUOUS_GUI_VERB_RE = new RegExp([
  '(?:查看|看看|列出|当前).{0,8}窗口',
  '窗口.{0,8}(?:有哪些|有什么|列表|打开|关闭|切换|最大化|最小化|截图|截屏)',
  '点一下.{0,12}(?:按钮|确定|确认|保存|关闭|取消|打开|链接|菜单|坐标|图标|窗口|右上角|左下角)',
  '(?:帮我|请)?点击.{0,16}(?:一下|按钮|关闭|确定|确认|保存|取消|图标|链接|菜单|窗口|右上角|左下角)',
  '帮我(?:操作|打开)|打开.{0,16}(?:软件|应用)',
  '\\bclick\\s+(?:the\\s+|on\\s+)?[a-z0-9_-]+',
  '\\b(?:list|show|find|focus|activate|close)\\s+(?:the\\s+|all\\s+)?(?:open\\s+)?windows?\\b',
].join('|'), 'iu')

const EXPLICIT_OFFICE_SUITE_RE = new RegExp([
  '\\bExcel\\b', '\\bWPS\\b', 'Microsoft\\s+Word',
  'Word\\s*(?:文档|文件|排版|导出|打开|编辑|document|doc)',
  '(?:在|用|打开|编辑|修改).{0,6}Word\\b',
  '工作簿', '\\bworkbook\\b',
].join('|'), 'iu')

const AMBIGUOUS_TABLE_PDF_RE = /表格|单元格|导出\s*PDF|\bspreadsheet\b/iu

const PROMISE_CODING_CONTEXT_RE = new RegExp([
  '\\bnew\\s+Promise\\b',
  '\\bPromise\\.(?:all|allSettled|race|any|resolve|reject|try|withResolvers)\\b',
  '\\bPromise\\s*<',
  '\\b(?:async|await|resolve[ds]?|reject(?:ed|s|ion)?|thenable|callback|typescript|javascript|node\\.?js|ecmascript)\\b',
  '\\bpromise\\s+(?:chain|reject(?:ed|ion)?|resolv(?:e|ed|ing)|return(?:s|ed)?|callback|handler|settlement|race|all|any)\\b',
  '\\.then\\s*\\(|\\.catch\\s*\\(|\\.finally\\s*\\(',
].join('|'), 'iu')

const COMPANION_PROMISE_CN_RE = new RegExp([
  '答应你|我承诺|我保证|拉钩|说好了|约定好|下次一定|以后一定',
  '(?:记下|看看|查看|兑现|没做到)[^\\n，。！？]{0,12}(?:承诺|约定)',
  '(?:承诺|约定)[^\\n，。！？]{0,8}(?:兑现|没做到)',
].join('|'), 'u')

const COMPANION_LIFE_DIARY_CN_RE = new RegExp([
  '写[^\\n，。！？]{0,10}日记',
  '(?:看看|查看)[^\\n，。！？]{0,10}(?:日记|日程|作息|复盘)',
  '今日日程|明日计划',
  '搭子[^\\n，。！？]{0,10}(?:日记|日程|作息|复盘|承诺|约定)',
].join('|'), 'u')

const COMPANION_LIFE_EN_RE = new RegExp([
  '\\bi\\s+promise\\b',
  '\\bpromise\\s+you\\b',
  '\\bkeep\\s+my\\s+promises?\\b',
  '\\bmy\\s+promises?\\b',
  '\\bcompanion\\s+(?:diary|schedule|day\\s*plan|promises?)\\b',
].join('|'), 'iu')

function hasPublicHttpUrl(userText: string): boolean {
  const candidates = userText.match(/https?:\/\/[^\s"'<>]+/giu)
  if (candidates === null) return false
  for (const raw of candidates) {
    const cleaned = stripTrailingSentencePunctuation(raw)
    try {
      const parsed = new URL(cleaned)
      const host = parsed.hostname.toLowerCase()
      if (host.length === 0 || NON_PUBLIC_PREWARM_HOSTS.has(host) || isPrivateOrLoopbackIpv4(host)) {
        continue
      }
      return true
    } catch (urlErr: unknown) {
      if (!(urlErr instanceof TypeError)) throw urlErr
      continue
    }
  }
  return false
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
    pattern: new RegExp([
      String.raw`知识库|上传的?文档|这份合同|这份手册|合同里|手册里|文档里`,
      String.raw`(?:查|看|翻|搜|找)(?:一下|看)?[^\n，。！？]{0,12}(?:手册|合同|制度|规章)`,
      String.raw`(?:上传|导入|资料库)[^\n，。！？]{0,12}(?:文件|资料|文档|PDF|PPTX?|DOCX?|XLSX?|表格|课件|论文|报告)`,
      String.raw`(?:这份|那份)(?:PDF|报告|论文|讲义|课件|资料|规范|白皮书)`,
      String.raw`原文页码|核验原文|条款|规章制度|报销(?:标准|上限|额度|规定|政策)|workspace\s+doc|knowledge\s+base`,
      String.raw`\buploaded\s+(?:pdf|doc|document|file|paper|report|manual|slides)\b`,
    ].join('|'), 'iu'),
    tools: ['avenlo_kb_outline', 'avenlo_kb_search', 'avenlo_kb_read'],
  },
  {
    pattern: new RegExp([
      '(?:同步|刷新|重建|更新).{0,8}(?:知识库|资料库|索引)',
      '(?:知识库|资料库|索引).{0,8}(?:状态|同步|刷新|重建|更新)',
      '\\b(?:sync|refresh|reindex)\\s+(?:the\\s+)?(?:kb|knowledge\\s+base|index)\\b',
      '\\b(?:kb|knowledge\\s+base)\\s+status\\b',
    ].join('|'), 'iu'),
    tools: ['avenlo_kb_sync', 'avenlo_kb_status'],
  },
  {
    match: text => EXPLICIT_WEB_INTENT_RE.test(text) || hasPublicHttpUrl(text),
    tools: ['web_search', 'web_fetch'],
  },
  {
    pattern: new RegExp([
      String.raw`记住我|帮我记住|别忘了我|记下来|以后都按|以后记住|remember\s+that|save\s+(?:this|my)\s+preference`,
      String.raw`修改记忆|更正记忆|更新记忆|改一下记忆|正式记忆|写入记忆|保存记忆|忘记|删掉记忆`,
      String.raw`太AI了|太啰嗦|别这么写|不要这么写|没抓住重点|下次别这样|记住这个教训`,
    ].join('|'), 'iu'),
    tools: ['avenlo_memory_remember', 'avenlo_memory_correct', 'avenlo_memory_forget', 'avenlo_memory_index'],
  },
  {
    pattern: new RegExp([
      '(?:帮我|给我|加一条?|记一条?|添一条?|新建|创建|看看|查看|列出|查一下|完成|勾掉|删掉|移除|我的).{0,6}(?:待办|任务清单|个人清单|todo\\b)',
      '^(?:待办|任务清单|个人清单|todo\\s+list)(?:$|[\\s：:，,。！？?!])',
      'add\\s+(?:a\\s+)?todo\\b',
      'my\\s+todo\\s+list\\b',
    ].join('|'), 'iu'),
    tools: ['avenlo_companion_todo'],
  },
  {
    match: text => COMPANION_PROMISE_CN_RE.test(text)
      || (!CODING_UI_CONTEXT_RE.test(text) && (
        COMPANION_LIFE_DIARY_CN_RE.test(text)
        || (!PROMISE_CODING_CONTEXT_RE.test(text) && COMPANION_LIFE_EN_RE.test(text))
      )),
    tools: ['avenlo_companion_life'],
  },
  {
    pattern: /(?:提醒我|设个?闹钟|定时任务|每天.{0,8}提醒|每周.{0,8}提醒|remind\s+me|schedule\s+(?:a\s+)?reminder)/iu,
    tools: ['schedule_create', 'schedule_list'],
  },
  {
    pattern: new RegExp([
      '(?:修改|更新|调整|改期|删除|取消|停掉|移除).{0,8}(?:提醒|闹钟|定时任务|日程)',
      '(?:提醒|闹钟|定时任务).{0,8}(?:改到|改成|取消|删除|停掉)',
      '\\b(?:update|modify|reschedule|delete|cancel|remove)\\s+(?:a\\s+|the\\s+|my\\s+)?(?:reminder|schedule|alarm)\\b',
    ].join('|'), 'iu'),
    tools: ['schedule_list', 'schedule_update', 'schedule_delete'],
  },
  {
    match: text => EXPLICIT_DESKTOP_GUI_RE.test(text)
      || (!CODING_UI_CONTEXT_RE.test(text) && AMBIGUOUS_GUI_VERB_RE.test(text)),
    tools: [
      'avenlo_observe_windows', 'avenlo_observe_screen', 'avenlo_observe_act',
      'avenlo_observe_replay_skill', 'avenlo_observe_ptc', 'avenlo_observe_list_skills',
    ],
  },
  {
    match: text => EXPLICIT_OFFICE_SUITE_RE.test(text)
      || (!CODING_UI_CONTEXT_RE.test(text) && AMBIGUOUS_TABLE_PDF_RE.test(text)),
    tools: ['avenlo_observe_l1', 'avenlo_observe_windows'],
  },
  {
    pattern: new RegExp([
      '(?:用|打开|操作|在).{0,10}(?:浏览器|Chrome)',
      '(?:Chrome|Microsoft\\s+Edge|浏览器).{0,12}(?:打开|访问|登录|点击|填写|操作|网页|页面|表单|下载)',
      '网页.{0,12}(?:点击|填写|登录|下载|上传|打开|操作)',
      '(?:填写|提交|自动).{0,8}表单', '(?:用|打开|操作)\\s*Edge\\b',
    ].join('|'), 'iu'),
    tools: ['avenlo_browser_act', 'avenlo_observe_ptc'],
  },
  {
    pattern: new RegExp([
      '桌面技能|自动化技能|技能配方|技能列表|回放.{0,6}技能|保存.{0,6}技能',
      '桌面宏|录制的?宏|跑个?宏|再跑一遍|老办法|按上次',
      'replay\\s+skill|save\\s+skill|saved\\s+skills?|list\\s+skills?',
    ].join('|'), 'iu'),
    tools: ['avenlo_observe_replay_skill', 'avenlo_observe_list_skills', 'avenlo_observe_save_skill'],
  },
  {
    pattern: /(?:实践分工|保护核心(?:代码|文件)|核心(?:代码|算法)我自己写|别替我写核心|锁定保护路径|practice\s+boundary)/iu,
    tools: ['avenlo_practice_boundary'],
  },
  {
    pattern: /(?:让桌宠|桌宠.{0,8}(?:动作|跳舞|跳个舞|停下|成长|状态|看看)|(?:查看|看看).{0,6}桌宠|\bpet\s+(?:action|status|animation|stop|grow)\b)/iu,
    tools: ['avenlo_pet_get', 'avenlo_pet_catalog', 'avenlo_pet_action', 'avenlo_pet_stop', 'avenlo_pet_grow'],
  },
  {
    pattern: new RegExp([
      '(?:以后|往后|平时|改口|你可以|你就|请|喊|称呼)[^，。！？\\n]{0,4}叫我',
      '^(?:叫我|喊我).{1,8}(?:吧|哈|哦|就行|即可|$)',
      '改个?(?:称呼|名字|搭子名)|换个?称呼|搭子.{0,6}(?:人设|设定|名字|风格|语气|称呼)',
      '说话.{0,8}(?:别太啰嗦|别这么啰嗦|太啰嗦|简短|温柔|幽默|活泼|直接|冷静|轻松|克制)',
      '语气.{0,8}(?:轻一点|温柔|活泼|冷静|直接|简短|别太|轻松)|(?:别太|别这么)啰嗦',
    ].join('|'), 'iu'),
    tools: ['avenlo_companion_profile_set', 'avenlo_companion_get', 'avenlo_companion_posture'],
  },
  {
    pattern: new RegExp([
      '(?:发(?:个|一?条)?|回(?:复)?|写)\\s*QQ(?!\\s*(?:邮箱|邮件|音乐|空间|号|群公告|截图|会员))(?:消息)?',
      '(?:在|用|通过|去|往|给)[^\\n，。！？]{0,12}QQ(?!\\s*(?:邮箱|邮件|音乐|空间|会员))[^\\n，。！？]{0,16}(?:发|回|私聊|留言|说|通知)',
      'QQ(?!\\s*群公告)\\s*(?:消息|好友|群聊?|联系人)',
      '(?:查(?:一下|看)?|列出|看看|找(?:一下)?)[^\\n，。！？]{0,6}QQ(?!\\s*群公告)\\s*(?:好友|群聊?|联系人)',
      '\\b(?:send|message)\\s+(?:a\\s+)?qq\\b|\\bqq\\s+(?:contacts?|friends?|groups?|messages?)\\b',
    ].join('|'), 'iu'),
    tools: ['avenlo_qq_send', 'avenlo_qq_list_contacts'],
  },
]

/**
 * Deterministically map high-precision everyday user phrasing to deferred Avenlo/web tools
 * that can be pre-warmed monotonically on that turn with zero LLM calls and zero Turn-1 tax.
 * @param userText - Raw user message text to match against prewarm rules.
 * @returns Deduplicated list of deferred tool names to prewarm for the current turn.
 */
export function detectPlainLanguageToolPrewarm(userText: string): readonly string[] {
  const trimmed = userText.trim()
  if (trimmed.length === 0) return []
  const matched = new Set<string>()
  for (const rule of PLAIN_LANGUAGE_PREWARM_RULES) {
    const hit = rule.match !== undefined ? rule.match(trimmed) : (rule.pattern?.test(trimmed) ?? false)
    if (hit) {
      for (const tool of rule.tools) matched.add(tool)
    }
  }
  return [...matched]
}

const BUILTIN_DEFERRED_TOOL_ENTRIES: Readonly<Record<string, readonly [DeferredToolCategory, string]>> = {
  avenlo_memory_remember: ['memory', 'memory remember save store fact preference promise save_memory remember_memory 记住 记忆 保存记忆 偏好 约定 承诺'],
  avenlo_memory_correct: ['memory', 'memory correct update fix edit replace correct_memory update_memory 纠错 修改记忆 更正 偏好'],
  avenlo_memory_index: ['memory', 'memory index list browse catalog memory_index 记忆索引 记忆目录 全部记忆'],
  avenlo_memory_draft: ['memory', 'memory draft cautious propose 草稿 暂存记忆'],
  avenlo_memory_review: ['memory', 'memory review approve reject draft 审批 批准草稿'],
  avenlo_memory_forget: ['memory', 'memory forget delete remove erase forget_memory 遗忘 忘记 删除记忆'],
  avenlo_memory_experience: ['memory', 'memory experience tool skill distill 经历 经验 工具链'],
  avenlo_memory_study_review: ['memory', 'memory study fsrs review rating 学习 复习 复测 错题'],
  avenlo_recent_note: ['memory', 'memory recent note summary 近期 要点 便签 笔记'],
  avenlo_kb_search: ['knowledge', 'knowledge kb search rag document search_docs search_kb 知识库 文档搜索 检索文档'],
  avenlo_kb_read: ['knowledge', 'knowledge kb read document verify_claim read_doc read_kb 读取文档 知识库正文 核验原文'],
  avenlo_kb_outline: ['knowledge', 'knowledge kb outline toc structure doc_outline 文档目录 大纲 章节结构'],
  avenlo_kb_status: ['knowledge', 'knowledge kb status index stats 知识库状态 索引状态'],
  avenlo_kb_sync: ['knowledge', 'knowledge kb sync reindex refresh 同步知识库 刷新索引'],
  avenlo_graph_read: ['graph', 'graph diagram read inspect hash read_graph 读图 读取图谱 架构图'],
  avenlo_graph_write: ['graph', 'graph diagram write create draw flowchart mindmap create_graph draw_diagram 画图 写图 架构图 流程图 思维导图'],
  avenlo_graph_patch: ['graph', 'graph diagram patch edit update nodes edges patch_graph 改图 增量补丁 节点 连线'],
  avenlo_graph_read_material: ['graph', 'graph node material attachment excerpt 节点资料 附件摘录'],
  avenlo_explain_widget: ['explain', 'explain widget interactive demo simulation visual visualize 交互图解 实验台 演示 可视化 滑块'],
  avenlo_readonly_ptc: ['explain', 'readonly ptc script batch aggregate analyze 只读脚本 批量检索 聚合分析'],
  avenlo_practice_boundary: ['practice', 'practice boundary protect globs allowGlobs pedagogy 实践分工 保护路径 保护核心文件'],
  avenlo_companion_get: ['companion', 'companion persona profile mood vitals posture 搭子 状态 人设'],
  avenlo_companion_profile_set: ['companion', 'companion persona profile name style address 修改人设 改名 搭子设定'],
  avenlo_companion_growth: ['companion', 'companion growth trait pattern insight 模拟成长 成长附录'],
  avenlo_companion_mood: ['companion', 'companion mood emotion energy warmth calm 搭子心情 情绪'],
  avenlo_companion_vitals: ['companion', 'companion vitals hunger thirst sleepiness ate slept 搭子生理'],
  avenlo_companion_posture: ['companion', 'companion posture tone constraints 表达姿态 临时语气'],
  avenlo_companion_life: ['companion', 'companion life diary review promise schedule dayplan 搭子生活 日记 复盘 承诺 作息 日程'],
  avenlo_companion_body: ['companion', 'companion body comfort annoy calm reroll 模拟身体'],
  avenlo_companion_todo: ['companion', 'companion todo task checklist personal add_todo 个人待办 待办清单 任务清单'],
  avenlo_qq_send: ['companion', 'qq send message chat friend group qq_send 发QQ 发个QQ 发消息 QQ消息 QQ好友 QQ群'],
  avenlo_qq_list_contacts: ['companion', 'qq contacts friends groups list lookup qq_contacts QQ联系人 查QQ联系人 QQ好友 QQ群 好友列表'],
  avenlo_pet_get: ['pet', 'pet avatar status revision growth stage 桌宠状态 桌宠形象'],
  avenlo_pet_catalog: ['pet', 'pet catalog actions animation list 桌宠动作目录'],
  avenlo_pet_action: ['pet', 'pet action play animation dance 桌宠动作 播放动作'],
  avenlo_pet_stop: ['pet', 'pet stop cancel animation 停止桌宠动作'],
  avenlo_pet_grow: ['pet', 'pet grow stage evolve 桌宠成长 切换阶段'],
  avenlo_observe_windows: ['observation', 'observe windows list desktop apps 窗口列表 查看窗口'],
  avenlo_observe_screen: ['observation', 'observe screen screenshot capture ui_tree take_screenshot 截屏 截图 看屏 控件树'],
  avenlo_observe_zoom: ['observation', 'observe zoom crop magnify closeup 局部放大 放大截图'],
  avenlo_observe_clear: ['observation', 'observe clear revoke consent 撤销观察授权'],
  avenlo_observe_act: ['observation', 'observe act click drag scroll type hotkey uia click_screen 点击 键鼠 操控桌面'],
  avenlo_observe_list_skills: ['observation', 'observe skills list recipes macro 桌面技能列表 宏列表'],
  avenlo_observe_save_skill: ['observation', 'observe skill save recipe macro 保存桌面技能'],
  avenlo_observe_replay_skill: ['observation', 'observe skill replay run macro 回放桌面技能 跑宏'],
  avenlo_observe_l1: ['observation', 'observe l1 wincom excel wps word spreadsheet 办公表格 文档连接器'],
  avenlo_observe_ptc: ['observation', 'observe ptc gui script fold multi-step 桌面脚本 多步折叠'],
  avenlo_browser_act: ['web', 'browser cdp navigate click type dialog download open_browser 浏览器操作 网页操作'],
  schedule_create: ['schedule', 'schedule reminder cron timer alarm 日程 定时 提醒 闹钟 周期任务'],
  schedule_list: ['schedule', 'schedule list reminders tasks 日程 提醒列表 查看提醒'],
  schedule_update: ['schedule', 'schedule update reschedule modify 修改提醒 更新日程'],
  schedule_delete: ['schedule', 'schedule delete cancel remove 删除提醒 取消日程'],
  get_goal: ['goal', 'goal objective status 目标 查看目标 任务目标'],
  create_goal: ['goal', 'goal create objective plan 创建目标 设定目标 长期目标'],
  update_goal: ['goal', 'goal update progress complete 更新目标 推进目标 完成目标'],
  workflow: ['workflow', 'workflow orchestrate pipeline batch parallel 工作流 编排 批量 流水线'],
  subagent: ['delegation', 'subagent delegate spawn worker child 子代理 委托 分身 派发任务'],
  subagent_fork: ['delegation', 'subagent fork branch parallel 子代理 分叉 并行探索'],
  send_message: ['delegation', 'subagent message followup communicate 发消息 追问子代理 沟通'],
  interrupt_agent: ['delegation', 'subagent interrupt stop abort cancel 中断 停止子代理'],
  list_agents: ['delegation', 'subagent list agents status 子代理列表 查看代理'],
  web_search: ['web', 'web search internet online google 搜索 联网搜索 网页搜索 查资料'],
  web_fetch: ['web', 'web fetch url http webpage scrape 抓取网页 读取网页 链接'],
  job_output: ['jobs', 'jobs background output logs stdout 后台任务 输出 日志'],
  job_list: ['jobs', 'jobs background list status 后台任务列表 查看任务'],
  job_kill: ['jobs', 'jobs background kill stop terminate 终止任务 杀掉后台'],
  skill: ['skill', 'skill skills playbook guide 技能 加载技能 能力包'],
  present: ['deliverables', 'present deliverable artifact file deliver 交付 展示成果 交付物 呈递'],
  pwsh: ['general', 'pwsh powershell shell terminal command exec run 命令行 终端 执行命令 脚本'],
  bash: ['general', 'bash sh shell terminal command exec run 命令行 终端 执行命令 脚本'],
  ask_user_question: ['general', 'ask question user clarify confirm choice 提问 询问用户 确认 选项'],
  todo_write: ['general', 'todo checklist task plan progress 待办 任务清单 进度'],
  exit_plan_mode: ['general', 'plan exit_plan_mode submit review 计划 提交计划 退出规划'],
  read_image: ['general', 'image vision picture photo screenshot 图片 看图 读图 图像'],
  working_directory: ['general', 'working directory cwd cd pwd folder 工作目录 切换目录 当前目录'],
  avenlo_voice_hangup: ['general', 'voice call hangup end_call end call disconnect farewell 语音 通话 挂断 挂电话 结束通话 告别'],
}

const DEFERRED_CATEGORY_SET: ReadonlySet<string> = new Set(DEFERRED_TOOL_CATEGORIES)

const AVENLO_PREFIX_CATEGORY: Readonly<Record<string, DeferredToolCategory>> = {
  kb: 'knowledge',
  observe: 'observation',
  browser: 'web',
  recent: 'memory',
  readonly: 'explain',
}

/**
 * Infer the catalog domain category for a deferred tool from its name.
 * @param name - Tool name to classify.
 * @returns Resolved deferred tool domain category.
 */
export function inferCategoryFromToolName(name: string): DeferredToolCategory {
  const builtin = BUILTIN_DEFERRED_TOOL_ENTRIES[name]
  if (builtin !== undefined) return builtin[0]
  const match = /^avenlo_([a-z]+)_/u.exec(name)
  if (match?.[1] !== undefined) {
    const mapped = AVENLO_PREFIX_CATEGORY[match[1]]
    if (mapped !== undefined) return mapped
    if (DEFERRED_CATEGORY_SET.has(match[1])) return match[1] as DeferredToolCategory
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

/**
 * Merge caller-supplied search keywords with built-in bilingual catalog keywords.
 * @param name - Deferred tool name used to look up built-in keywords.
 * @param explicit - Optional caller-provided keywords.
 * @returns Deduplicated keyword list for BM25 indexing.
 */
export function mergeSearchKeywords(name: string, explicit?: readonly string[]): readonly string[] {
  const raw = BUILTIN_DEFERRED_TOOL_ENTRIES[name]?.[1]
  const builtin = raw === undefined ? undefined : raw.split(' ')
  if (explicit === undefined || explicit.length === 0) return builtin ?? []
  if (builtin === undefined || builtin.length === 0) return explicit
  return [...new Set([...explicit, ...builtin])]
}

/** Bilingual CN/EN synonym groups used to expand local tool-search queries. */
export const SEARCH_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['截图', '截屏', '抓屏', '看屏', '屏幕', 'screenshot', 'screen', 'capture', 'snapshot'],
  ['录屏', '录制', '宏', '回放', 'record', 'recording', 'replay', 'macro', 'skill'],
  ['点击', '按一下', '单击', '双击', '操控', '控制', 'click', 'press', 'invoke', 'control'],
  ['窗口', '应用窗口', 'window', 'windows'],
  ['桌面', 'desktop', 'gui'],
  ['记忆', '记住', '偏好', '纠错', 'memory', 'remember', 'preference', 'fact', 'correct', 'recall'],
  ['知识库', '资料库', 'knowledge', 'kb', 'rag'],
  ['文档', '正文', '大纲', '目录', 'doc', 'docs', 'document', 'documents', 'outline'],
  ['待办', '任务清单', '清单', 'todo', 'checklist', 'task', 'tasks'],
  ['画图', '作图', '绘图', '架构图', '流程图', '思维导图', '脑图', 'diagram', 'flowchart', 'mindmap', 'canvas', 'draw'],
  ['图谱', '知识图谱', '关系图', '拓扑图', 'graph', 'topology', 'nodes', 'edges'],
  ['语音', '音频', '朗读', '说话', '麦克风', '声音', 'voice', 'speech', 'audio', 'tts', 'asr'],
  ['挂断', '挂电话', '结束通话', 'hangup', 'disconnect'],
  ['定时', '日程', '提醒', '闹钟', '周期任务', 'schedule', 'reminder', 'cron', 'timer', 'alarm'],
  ['浏览器', '网页', '页面', 'browser', 'webpage', 'cdp'],
  ['联网', '网络搜索', 'internet', 'online', 'web'],
  ['图解', '演示', '实验台', '可视化', 'explain', 'widget', 'interactive', 'demo'],
  ['命令行', '终端', '脚本', '命令', 'shell', 'terminal', 'command'],
  ['子代理', '委托', '分身', '代理', 'subagent', 'delegate'],
  ['工作流', '编排', '流水线', 'workflow', 'pipeline', 'orchestrate'],
  ['搭子', '心情', '陪伴', 'companion', 'mood'],
  ['qq', '发qq', 'qq消息', 'qq好友', 'qq群', 'qq联系人', '发消息', 'contacts'],
  ['桌宠', '宠物', 'pet'],
]

/** Model-facing summary description for the `avenlo_tools_search` tool. */
export const SEARCH_TOOL_DESCRIPTION =
  '检索并激活延迟工具（shell/提问/待办/记忆/知识库/画图/图解/PTC/实践/看屏/搭子[含QQ/发消息]/桌宠/日程/目标/工作流/子代理/联网/任务/技能/交付）。'

/** JSON Schema parameter specification for `avenlo_tools_search`. */
export const SEARCH_TOOL_PARAMETERS = {
  query: {
    type: 'string',
    required: true,
    description: '关键词、工具名或精确批量选择（如 "pwsh"、"remember"、"定时"、"select:avenlo_graph_read,avenlo_graph_patch"）。',
  },
  category: {
    type: 'string',
    enum: [...DEFERRED_TOOL_CATEGORIES],
    description: '按领域过滤（如 memory/graph/observation/companion[含QQ/发消息]/web）。',
  },
  limit: {
    type: 'integer',
    description: '上限（1–12，默认 5）。',
  },
} as const satisfies ParameterSchemaSpec

/** Precomputed UTF-8 JSON schema byte overhead of `avenlo_tools_search`. */
export const SEARCH_TOOL_SCHEMA_BYTES = Buffer.byteLength(
  JSON.stringify({
    name: AVENLO_TOOLS_SEARCH_NAME,
    description: SEARCH_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: SEARCH_TOOL_PARAMETERS,
    },
  }),
  'utf8',
)
