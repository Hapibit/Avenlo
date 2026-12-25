/**
 * Layer-4 deterministic offline 36-intent tool-routing eval benchmark and Layer-2
 * negative-boundary schema contract verification across all 6 collision zones:
 * 1. Reminders / Todos / Promises / Cron
 * 2. Search (Memory vs KB vs Session vs Web vs Local CLI)
 * 3. Companion Identity / Address / Tone vs Memory
 * 4. Desktop / Office / Browser / PTC
 * 5. Visuals vs Persistent Graphs
 * 6. QQ Messaging vs Non-QQ False Positives
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { registerPtcGuiTool, PTC_GUI_TOOL_NAME } from '../../observation/src/ptc-gui-bridge.ts'
import { ObservationConsentManager } from '../../observation/src/consent.ts'
import { ObservationStateRegistry } from '../../observation/src/state.ts'
import { ObservationExtensionHub } from '../../observation/src/tools-extensions.ts'
import { ObservationController } from '../../observation/src/tools.ts'
import { buildObservationToolDefinitions, OBSERVATION_TOOL_KEYWORDS } from '../../observation/src/tools-schemas.ts'
import { closeAllPetCoreDbs } from '../../pet/src/core-db-client.ts'
import { PetStore } from '../../pet/src/store.ts'
import { registerPetTools } from '../../pet/src/tools.ts'
import { createQqDesktopToolDefinitions } from '../../qq/src/qq-tools.ts'
import { registerExplainTools } from '../src/tools.ts'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  detectPlainLanguageToolPrewarm,
  searchDeferredTools,
  type IndexedDeferredTool,
} from '../src/tool-deferral.ts'
import { inferCategoryFromToolName, mergeSearchKeywords } from '../src/tool-deferral-catalog.ts'
import { summarizeToolParameters } from '../src/tool-deferral-search.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

type CollisionZone =
  | 'reminders-todos-promises-cron'
  | 'search'
  | 'companion-vs-memory'
  | 'desktop-office-browser-cli'
  | 'visuals-vs-graphs'
  | 'qq-vs-non-qq'

type IntentEvalCase =
  | {
    readonly id: string
    readonly zone: CollisionZone
    readonly kind: 'positive'
    readonly prompt: string
    readonly expectedPrewarm?: string
    readonly expectEager?: boolean
    readonly searchQuery: string
    readonly searchCategory?: string
    readonly expectedTool: string
    readonly forbiddenPrewarm?: readonly string[]
  }
  | {
    readonly id: string
    readonly zone: CollisionZone
    readonly kind: 'negative'
    readonly prompt: string
    readonly forbiddenPrewarm: readonly string[]
  }

const THIRTY_SIX_INTENTS: readonly IntentEvalCase[] = [
  // Zone 1: Reminders / Todos / Promises / Cron (6 cases)
  {
    id: 'z1-todo-zh',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: '帮我加一条待办：周五前买猫粮',
    expectedPrewarm: 'avenlo_companion_todo',
    searchQuery: '个人待办',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_todo',
    forbiddenPrewarm: ['avenlo_companion_life', 'schedule_create'],
  },
  {
    id: 'z1-todo-en',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: 'Add a todo to my personal todo list: renew passport',
    expectedPrewarm: 'avenlo_companion_todo',
    searchQuery: 'personal todo',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_todo',
    forbiddenPrewarm: ['avenlo_companion_life', 'schedule_create'],
  },
  {
    id: 'z1-promise-zh',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: '我答应你今晚十一点前一定睡觉',
    expectedPrewarm: 'avenlo_companion_life',
    searchQuery: '搭子承诺',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_life',
    forbiddenPrewarm: ['avenlo_companion_todo'],
  },
  {
    id: 'z1-diary-en',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: 'I promise you I will check the companion diary tomorrow',
    expectedPrewarm: 'avenlo_companion_life',
    searchQuery: 'companion diary',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_life',
    forbiddenPrewarm: ['avenlo_companion_todo'],
  },
  {
    id: 'z1-cron-zh',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: '每天早上九点提醒我喝水',
    expectedPrewarm: 'schedule_create',
    searchQuery: '定时提醒',
    searchCategory: 'schedule',
    expectedTool: 'schedule_create',
    forbiddenPrewarm: ['avenlo_companion_todo', 'avenlo_companion_life'],
  },
  {
    id: 'z1-cron-en',
    zone: 'reminders-todos-promises-cron',
    kind: 'positive',
    prompt: 'Remind me every Monday at 10am to send the weekly report',
    expectedPrewarm: 'schedule_create',
    searchQuery: 'schedule reminder',
    searchCategory: 'schedule',
    expectedTool: 'schedule_create',
    forbiddenPrewarm: ['avenlo_companion_todo', 'avenlo_companion_life'],
  },

  // Zone 2: Search (6 cases)
  {
    id: 'z2-kb-zh',
    zone: 'search',
    kind: 'positive',
    prompt: '查一下这份合同里的报销标准',
    expectedPrewarm: 'avenlo_kb_search',
    searchQuery: '知识库 文档搜索',
    searchCategory: 'knowledge',
    expectedTool: 'avenlo_kb_search',
    forbiddenPrewarm: ['web_search', 'avenlo_qq_send'],
  },
  {
    id: 'z2-kb-en',
    zone: 'search',
    kind: 'positive',
    prompt: 'Search the uploaded pdf manual for warranty clauses',
    expectedPrewarm: 'avenlo_kb_search',
    searchQuery: 'kb search',
    searchCategory: 'knowledge',
    expectedTool: 'avenlo_kb_search',
    forbiddenPrewarm: ['web_search', 'avenlo_qq_send'],
  },
  {
    id: 'z2-web-zh',
    zone: 'search',
    kind: 'positive',
    prompt: '帮我上网查一下最新 Node.js LTS 版本',
    expectedPrewarm: 'web_search',
    searchQuery: '联网搜索',
    searchCategory: 'web',
    expectedTool: 'web_search',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_qq_send'],
  },
  {
    id: 'z2-web-en',
    zone: 'search',
    kind: 'positive',
    prompt: 'Search the web for the latest Vitest release notes',
    expectedPrewarm: 'web_search',
    searchQuery: 'web search',
    searchCategory: 'web',
    expectedTool: 'web_search',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_qq_send'],
  },
  {
    id: 'z2-web-fetch',
    zone: 'search',
    kind: 'positive',
    prompt: '打开 https://vitest.dev/guide/ 读取网页内容',
    expectedPrewarm: 'web_fetch',
    searchQuery: '抓取网页',
    searchCategory: 'web',
    expectedTool: 'web_fetch',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_qq_send'],
  },
  {
    id: 'z2-session-search',
    zone: 'search',
    kind: 'positive',
    prompt: '查一下之前会话里怎么排查端口占用的',
    expectEager: false,
    searchQuery: 'session_search',
    expectedTool: 'session_search',
    forbiddenPrewarm: ['avenlo_kb_search', 'web_search', 'avenlo_qq_send'],
  },

  // Zone 3: Companion Identity / Address / Tone vs Memory (6 cases)
  {
    id: 'z3-profile-address-zh',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: '以后叫我阿哲吧',
    expectedPrewarm: 'avenlo_companion_profile_set',
    searchQuery: '修改人设 改名',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_profile_set',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_kb_search'],
  },
  {
    id: 'z3-profile-style-zh',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: '帮我改个搭子名字和人设风格',
    expectedPrewarm: 'avenlo_companion_profile_set',
    searchQuery: 'companion profile',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_profile_set',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_kb_search'],
  },
  {
    id: 'z3-posture-zh-1',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: '这几句说话别太啰嗦，语气冷静一点',
    expectedPrewarm: 'avenlo_companion_posture',
    searchQuery: '临时语气 表达姿态',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_posture',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_kb_search'],
  },
  {
    id: 'z3-posture-zh-2',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: '接下来语气温柔简短一点',
    expectedPrewarm: 'avenlo_companion_posture',
    searchQuery: 'posture tone',
    searchCategory: 'companion',
    expectedTool: 'avenlo_companion_posture',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_kb_search'],
  },
  {
    id: 'z3-memory-zh',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: '帮我记住我平时统一用 pnpm 不用 npm',
    expectedPrewarm: 'avenlo_memory_remember',
    expectEager: true,
    searchQuery: '记住 偏好',
    searchCategory: 'memory',
    expectedTool: 'avenlo_memory_remember',
    forbiddenPrewarm: ['avenlo_companion_profile_set', 'avenlo_companion_posture'],
  },
  {
    id: 'z3-memory-en',
    zone: 'companion-vs-memory',
    kind: 'positive',
    prompt: 'Remember that I prefer dark mode in all editors',
    expectedPrewarm: 'avenlo_memory_remember',
    expectEager: true,
    searchQuery: 'remember preference',
    searchCategory: 'memory',
    expectedTool: 'avenlo_memory_remember',
    forbiddenPrewarm: ['avenlo_companion_profile_set', 'avenlo_companion_posture'],
  },

  // Zone 4: Desktop / Office / Browser / CLI (6 cases)
  {
    id: 'z4-office-excel-zh',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: '读取当前 Excel 工作簿的 A1:C10 单元格',
    expectedPrewarm: 'avenlo_observe_l1',
    searchQuery: 'excel 表格',
    searchCategory: 'observation',
    expectedTool: 'avenlo_observe_l1',
    forbiddenPrewarm: ['avenlo_browser_act', 'avenlo_qq_send'],
  },
  {
    id: 'z4-office-word-en',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: 'Edit the open WPS Word document and export PDF',
    expectedPrewarm: 'avenlo_observe_l1',
    searchQuery: 'wincom word',
    searchCategory: 'observation',
    expectedTool: 'avenlo_observe_l1',
    forbiddenPrewarm: ['avenlo_browser_act', 'avenlo_qq_send'],
  },
  {
    id: 'z4-browser-zh',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: '用 Chrome 浏览器打开登录页面并填写表单',
    expectedPrewarm: 'avenlo_browser_act',
    searchQuery: '浏览器 网页操作',
    searchCategory: 'web',
    expectedTool: 'avenlo_browser_act',
    forbiddenPrewarm: ['avenlo_observe_l1', 'avenlo_qq_send'],
  },
  {
    id: 'z4-browser-en',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: '在网页点击下载按钮并上传附件',
    expectedPrewarm: 'avenlo_browser_act',
    searchQuery: 'browser cdp',
    searchCategory: 'web',
    expectedTool: 'avenlo_browser_act',
    forbiddenPrewarm: ['avenlo_observe_l1', 'avenlo_qq_send'],
  },
  {
    id: 'z4-desktop-act-zh',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: '截屏看下屏幕然后帮我点击确定按钮',
    expectedPrewarm: 'avenlo_observe_act',
    searchQuery: '点击 键鼠',
    searchCategory: 'observation',
    expectedTool: 'avenlo_observe_act',
    forbiddenPrewarm: ['avenlo_observe_l1', 'avenlo_qq_send'],
  },
  {
    id: 'z4-desktop-ptc-en',
    zone: 'desktop-office-browser-cli',
    kind: 'positive',
    prompt: 'Check the screen and loop through open windows',
    expectedPrewarm: 'avenlo_observe_ptc',
    searchQuery: '桌面脚本 多步折叠',
    searchCategory: 'observation',
    expectedTool: 'avenlo_observe_ptc',
    forbiddenPrewarm: ['avenlo_observe_l1', 'avenlo_qq_send'],
  },

  // Zone 5: Visuals vs Persistent Graphs (6 cases)
  {
    id: 'z5-explain-zh',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: '这个概念太抽象了，做个交互式演示让我拖动滑块看变化',
    expectedPrewarm: 'avenlo_explain_widget',
    searchQuery: '交互图解 滑块 实验台',
    searchCategory: 'explain',
    expectedTool: 'avenlo_explain_widget',
    forbiddenPrewarm: ['avenlo_graph_write', 'avenlo_qq_send'],
  },
  {
    id: 'z5-explain-en',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: 'Create an interactive simulation widget to explain TCP congestion control',
    expectedPrewarm: 'avenlo_explain_widget',
    searchQuery: 'interactive widget simulation',
    searchCategory: 'explain',
    expectedTool: 'avenlo_explain_widget',
    forbiddenPrewarm: ['avenlo_graph_write', 'avenlo_qq_send'],
  },
  {
    id: 'z5-graph-write-zh',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: '帮我画个系统架构图',
    expectedPrewarm: 'avenlo_graph_write',
    searchQuery: '画图 架构图',
    searchCategory: 'graph',
    expectedTool: 'avenlo_graph_write',
    forbiddenPrewarm: ['avenlo_explain_widget', 'avenlo_qq_send'],
  },
  {
    id: 'z5-graph-write-en',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: 'Draw a flowchart diagram for the login pipeline',
    expectedPrewarm: 'avenlo_graph_write',
    searchQuery: 'flowchart diagram',
    searchCategory: 'graph',
    expectedTool: 'avenlo_graph_write',
    forbiddenPrewarm: ['avenlo_explain_widget', 'avenlo_qq_send'],
  },
  {
    id: 'z5-graph-patch-zh',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: '把刚画好的思维导图和知识图谱改一下节点',
    expectedPrewarm: 'avenlo_graph_patch',
    searchQuery: '改图 增量补丁',
    searchCategory: 'graph',
    expectedTool: 'avenlo_graph_patch',
    forbiddenPrewarm: ['avenlo_explain_widget', 'avenlo_qq_send'],
  },
  {
    id: 'z5-graph-patch-en',
    zone: 'visuals-vs-graphs',
    kind: 'positive',
    prompt: 'Update nodes and edges on the mind map graph canvas',
    expectedPrewarm: 'avenlo_graph_patch',
    searchQuery: 'patch graph nodes',
    searchCategory: 'graph',
    expectedTool: 'avenlo_graph_patch',
    forbiddenPrewarm: ['avenlo_explain_widget', 'avenlo_qq_send'],
  },

  // Zone 6: QQ Messaging vs Non-QQ False Positives (6 cases)
  {
    id: 'z6-qq-send-zh',
    zone: 'qq-vs-non-qq',
    kind: 'positive',
    prompt: '帮我发QQ消息给张三说晚点到',
    expectedPrewarm: 'avenlo_qq_send',
    searchQuery: '发QQ QQ消息',
    searchCategory: 'companion',
    expectedTool: 'avenlo_qq_send',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_observe_act'],
  },
  {
    id: 'z6-qq-send-en',
    zone: 'qq-vs-non-qq',
    kind: 'positive',
    prompt: 'Send a QQ message to my project group',
    expectedPrewarm: 'avenlo_qq_send',
    searchQuery: 'qq send message',
    searchCategory: 'companion',
    expectedTool: 'avenlo_qq_send',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_observe_act'],
  },
  {
    id: 'z6-qq-contacts-zh',
    zone: 'qq-vs-non-qq',
    kind: 'positive',
    prompt: '查一下我的QQ好友和群聊联系人',
    expectedPrewarm: 'avenlo_qq_list_contacts',
    searchQuery: '查QQ联系人 QQ好友',
    searchCategory: 'companion',
    expectedTool: 'avenlo_qq_list_contacts',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_observe_act'],
  },
  {
    id: 'z6-qq-contacts-en',
    zone: 'qq-vs-non-qq',
    kind: 'positive',
    prompt: 'List my QQ contacts and groups',
    expectedPrewarm: 'avenlo_qq_list_contacts',
    searchQuery: 'qq contacts',
    searchCategory: 'companion',
    expectedTool: 'avenlo_qq_list_contacts',
    forbiddenPrewarm: ['avenlo_kb_search', 'avenlo_observe_act'],
  },
  {
    id: 'z6-neg-qq-mail',
    zone: 'qq-vs-non-qq',
    kind: 'negative',
    prompt: '帮我发QQ邮箱给同事确认附件',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_qq_list_contacts', 'avenlo_kb_search'],
  },
  {
    id: 'z6-neg-qq-music-qzone',
    zone: 'qq-vs-non-qq',
    kind: 'negative',
    prompt: '打开QQ音乐听歌并写QQ空间日志，顺便把QQ号发给我',
    forbiddenPrewarm: ['avenlo_qq_send', 'avenlo_qq_list_contacts', 'avenlo_kb_search'],
  },
]

const NEGATIVE_CONTROL_PROMPTS: readonly string[] = [
  '帮我发QQ邮件给产品经理确认排期',
  '发QQ音乐链接听听',
  '发QQ空间动态记录今天',
  '发QQ号给我填表',
  '发QQ群公告通知放假',
  '发QQ截图看看报错',
  '发QQ会员续费提醒',
  '打开 https://mail.qq.com/login 看一下',
  '帮我用 grep 查找 tools-schemas.ts 里的 avenlo_observe_act',
  'Fix Promise.all rejection in TypeScript',
  '帮我解析 qq.json 配置文件',
  '给子代理发消息问一下进度',
]

function makeCatalogStub(name: string, description: string): ToolDefinition {
  return defineTool({
    name,
    description,
    parameters: { query: { type: 'string' } },
    output: okOutput,
    execute: () => Promise.resolve({ ok: true }),
  })
}

const REFERENCE_CATALOG_SPECS: ReadonlyArray<readonly [string, string]> = [
  ['avenlo_companion_todo', '管理用户与桌宠、搭子页面共享的真实个人待办（仅限用户明确要求的现实待办；搭子模拟约定用 avenlo_companion_life）。'],
  ['avenlo_companion_life', '读取或保存模拟日记、复盘、承诺、作息和日程（仅用于搭子模拟生活；用户真实个人待办请用 avenlo_companion_todo）。'],
  ['avenlo_companion_get', '读取全局人设、可见模拟成长、已回落心情与已结算模拟生理，另附本会话表达姿态；不读取记忆库。'],
  ['avenlo_companion_profile_set', '按用户的明确要求修改唯一产品人设、称呼、性格与表达风格。'],
  ['avenlo_companion_posture', '只改变本根会话的临时表达姿态，例如严肃、简洁、冷静、温柔；不改全局人设或心情。'],
  ['avenlo_memory_search', '检索当前会话可见的长期记忆条目（偏好、事实、协作约定）。'],
  ['avenlo_memory_remember', '按用户原话记录长期偏好、协作反馈、项目约定/决策或已验证坑点。'],
  ['avenlo_kb_search', '检索已上传或已索引的 PDF/Office/知识库资料与工作区现行文档；定位代码仓库源码请改用 grep/read。'],
  ['avenlo_kb_read', '读取并核验知识库文档正文、页码与分块内容。'],
  ['avenlo_kb_outline', '查看知识库文档章节目录与大纲结构。'],
  ['avenlo_graph_read', '读取工作目录内已校验的 .graph.json 图文件原文与 hash。'],
  ['avenlo_graph_write', '写入当前工作目录可编辑 Avenlo 架构图、流程图与脑图（禁退回 Mermaid/SVG）。'],
  ['avenlo_graph_patch', '对已有 .graph.json 图文件执行结构化增量补丁修改节点与连线（禁退回 Mermaid/SVG）。'],
  ['schedule_create', '创建定时任务、闹钟或周期提醒。'],
  ['schedule_list', '列出已有定时提醒与周期任务。'],
  ['todo_write', '维护当前代码任务的内部执行步骤清单。'],
  ['web_search', '执行公网联网搜索获取最新资料与链接。'],
  ['web_fetch', '抓取指定公网 URL 的静态网页正文内容。'],
  ['session_search', 'Search prior sessions matching a literal query with title and excerpt.'],
  ['pwsh', '在本地终端执行 PowerShell 命令。'],
]

describe('tool-routing Layer-2 negative boundaries & Layer-4 36-intent offline eval benchmark', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    closeAllPetCoreDbs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    closeAllPetCoreDbs()
  })

  async function buildRealToolHarness() {
    const tempDir = await mkdtemp(join(tmpdir(), 'avenlo-tool-routing-eval-'))
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    const agent = await loop.create(SessionId('tool-routing-eval-root'), { provider: 'mock', model: 'mock' })
    const deferral = ctx.get('avenloToolDeferral')
    if (!(deferral instanceof AvenloToolDeferralService)) {
      throw new Error('expected AvenloToolDeferralService')
    }

    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })

    // 1. Mount real observation tools (including browser lane & L1 connector) and real PTC GUI tool.
    const states = new ObservationStateRegistry(ctx, 8192)
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(async () => {
      consent.dispose()
      await states.dispose()
    })
    const extHub = new ObservationExtensionHub()
    cleanups.push(extHub.registerBrowserLane({ id: 'cdp', execute: async () => ({ ok: true, text: 'ok' }) }))
    cleanups.push(extHub.registerSkillStore({
      listSkills: async () => [],
      getSkill: async () => null,
      saveSkill: async recipe => recipe,
      deleteSkill: async () => true,
    }))
    cleanups.push(extHub.registerL1Connector({
      id: 'wincom',
      supports: () => true,
      execute: async () => ({ handled: true, ok: true, data: {} }),
    }))
    const controller = new ObservationController(
      ctx,
      consent,
      states,
      () => ({
        supportsZoom: true,
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen' }),
        performAction: async action => ({ performed: action.kind }),
      }),
      extHub,
    )
    const obsDefs = buildObservationToolDefinitions(agent, controller, lifetime.signal)
    for (const def of obsDefs) {
      const obsKeywords = OBSERVATION_TOOL_KEYWORDS[def.name]
      cleanups.push(deferral.registerAgentTool(agent, def, {
        category: inferCategoryFromToolName(def.name),
        ...(obsKeywords !== undefined ? { keywords: obsKeywords } : {}),
      }))
    }
    cleanups.push(registerPtcGuiTool(agent, controller, consent, lifetime.signal))

    // 2. Mount real explain tool.
    cleanups.push(registerExplainTools(agent, undefined, lifetime.signal))

    // 3. Mount real QQ desktop tools.
    const qqDefs = createQqDesktopToolDefinitions({
      chat: {
        syncContacts: async () => ({ ok: true }),
        listConversations: () => [],
        inspectSendTarget: () => ({ scopeKey: 'owner_main', trustStatus: 'allowlisted', displayName: 'owner' }),
        sendManualMessage: async () => ({ ok: false, code: 'UNAVAILABLE', message: 'offline eval' }),
      } as never,
      getGatewayStatus: () => 'disconnected',
      isSilent: () => false,
      isDisposed: () => false,
    })
    for (const def of qqDefs) {
      const { planAccess, timeoutMs, isConcurrencySafe, ...baseDef } = def
      cleanups.push(deferral.registerAgentTool(agent, {
        ...baseDef,
        ...(planAccess !== undefined ? { planAccess } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(isConcurrencySafe !== undefined ? { isConcurrencySafe } : {}),
      }, {
        category: inferCategoryFromToolName(def.name),
        keywords: mergeSearchKeywords(def.name),
      }))
    }

    // 4. Mount real pet tools.
    const petStore = await PetStore.open(join(tempDir, 'avenlo-core.sqlite'), { actionWaitMs: 120 })
    cleanups.push(() => petStore.close())
    await agent.ctx.inject(['tools'], (owner) => {
      registerPetTools(owner, agent, petStore, lifetime.signal)
    })

    // 5. Register reference catalog entries for the remaining collision zones.
    for (const [name, description] of REFERENCE_CATALOG_SPECS) {
      const def = makeCatalogStub(name, description)
      cleanups.push(deferral.registerAgentTool(agent, def, {
        category: inferCategoryFromToolName(name),
        keywords: mergeSearchKeywords(name),
      }))
    }

    // Build combined searchable index (includes eager tools like avenlo_memory_remember for BM25 ranking check).
    const deferredEntries = deferral.listDeferredTools(agent)
    const deferredNames = new Set(deferredEntries.map(e => e.name))
    const combinedCatalog: IndexedDeferredTool[] = [...deferredEntries]
    for (const [name, description] of REFERENCE_CATALOG_SPECS) {
      if (deferredNames.has(name)) continue
      combinedCatalog.push({
        name,
        category: inferCategoryFromToolName(name),
        description,
        keywords: mergeSearchKeywords(name),
        parametersSummary: summarizeToolParameters({ query: { type: 'string' } }),
        activated: true,
      })
    }

    return { ctx, agent, deferral, obsDefs, qqDefs, combinedCatalog }
  }

  it('enforces Layer-2 negative-boundary redirection hints on all 7 owned tool schemas (and 2-line avenlo_observe_act contract)', async () => {
    const { ctx, agent, deferral, qqDefs } = await buildRealToolHarness()
    const findSchema = (name: string) => {
      const deferred = deferral.listDeferredTools(agent).find(t => t.name === name)
      if (deferred !== undefined) return deferred
      const visible = ctx.tools.get(name, agent)
      if (visible !== undefined) return visible
      throw new Error(`missing tool schema "${name}"`)
    }

    const observeActDesc = findSchema('avenlo_observe_act').description
    const actLines = observeActDesc.split('\n')
    expect(actLines).toHaveLength(2)
    expect(actLines[1]).toContain('示例: {"action":"batch"')
    for (const token of ['read/edit/pwsh', 'avenlo_observe_l1', 'avenlo_browser_act', 'avenlo_observe_ptc']) {
      expect(actLines[0], `avenlo_observe_act line 1 missing "${token}"`).toContain(token)
    }

    const browserActDesc = findSchema('avenlo_browser_act').description
    for (const token of ['专用于真实浏览器网页 DOM 交互/填表/下载', 'web_fetch', 'avenlo_observe_act', 'avenlo_observe_l1']) {
      expect(browserActDesc, `avenlo_browser_act missing "${token}"`).toContain(token)
    }

    const l1Desc = findSchema('avenlo_observe_l1').description
    for (const token of ['Excel/Word/WPS', '严格优先于 avenlo_observe_act 像素点击', 'read/edit/pwsh']) {
      expect(l1Desc, `avenlo_observe_l1 missing "${token}"`).toContain(token)
    }

    const ptcDesc = findSchema(PTC_GUI_TOOL_NAME).description
    for (const token of ['循环/条件判断的多步 GUI 编排', 'avenlo_observe_act', 'read/edit/pwsh', 'avenlo_readonly_ptc']) {
      expect(ptcDesc, `avenlo_observe_ptc missing "${token}"`).toContain(token)
    }

    const explainDesc = findSchema('avenlo_explain_widget').description
    for (const token of ['交互动画/滑块/实验台/图解', 'avenlo_graph_write', '勿回退纯 Mermaid']) {
      expect(explainDesc, `avenlo_explain_widget missing "${token}"`).toContain(token)
    }

    for (const qqDef of qqDefs) {
      for (const token of ['仅用于通过已连接 QQ 收发聊天消息或查联系人', 'QQ邮箱', 'QQ音乐', 'QQ空间', '查本地文件']) {
        expect(qqDef.description, `${qqDef.name} missing "${token}"`).toContain(token)
      }
    }

    const petActionDesc = findSchema('avenlo_pet_action').description
    for (const token of ['仅控制桌面宠物动画与动作', 'avenlo_observe_act', 'avenlo_companion_profile_set']) {
      expect(petActionDesc, `avenlo_pet_action missing "${token}"`).toContain(token)
    }
  })

  it('scores >= 95% Top-3 routing accuracy across 36 bilingual intents with 0% false-positive QQ/KB prewarm', async () => {
    expect(THIRTY_SIX_INTENTS).toHaveLength(36)
    const zones = new Map<CollisionZone, number>()
    for (const item of THIRTY_SIX_INTENTS) {
      zones.set(item.zone, (zones.get(item.zone) ?? 0) + 1)
    }
    expect(zones.size).toBe(6)
    for (const [zone, count] of zones) {
      expect(count, `zone "${zone}" must have exactly 6 intents`).toBe(6)
    }

    const { ctx, agent, deferral, combinedCatalog } = await buildRealToolHarness()
    const deferredNames = new Set(deferral.listDeferredTools(agent).map(t => t.name))

    let passed = 0
    let top1Hits = 0
    let top3Hits = 0
    let positiveWithSearch = 0
    let falsePositiveCount = 0
    const failures: string[] = []

    for (let idx = 0; idx < THIRTY_SIX_INTENTS.length; idx += 1) {
      const testCase = THIRTY_SIX_INTENTS[idx]!
      const prewarmed = detectPlainLanguageToolPrewarm(testCase.prompt)

      if (testCase.kind === 'negative') {
        const leaked = testCase.forbiddenPrewarm.filter(t => prewarmed.includes(t))
        if (leaked.length > 0) {
          falsePositiveCount += 1
          failures.push(`${testCase.id}: false-positive prewarm [${leaked.join(', ')}] for "${testCase.prompt}"`)
        } else {
          passed += 1
        }
        continue
      }

      const leaked = (testCase.forbiddenPrewarm ?? []).filter(t => prewarmed.includes(t))
      const prewarmOk = testCase.expectedPrewarm === undefined || prewarmed.includes(testCase.expectedPrewarm)
      positiveWithSearch += 1

      // Combined catalog BM25 check (covers eager tools like avenlo_memory_remember alongside deferred tools).
      const bm25Hits = searchDeferredTools(combinedCatalog, testCase.searchQuery, {
        ...(testCase.searchCategory === undefined ? {} : { category: testCase.searchCategory }),
        limit: 3,
      })
      const bm25Names = bm25Hits.map(h => h.name)
      const isTop1 = bm25Names[0] === testCase.expectedTool
      const isTop3 = bm25Names.includes(testCase.expectedTool)
      if (isTop1) top1Hits += 1
      if (isTop3) top3Hits += 1

      // Live AvenloToolDeferralService avenlo_tools_search execution check for every deferred target tool.
      let liveSearchOk = true
      if (deferredNames.has(testCase.expectedTool)) {
        const res = await ctx.tools.execute({
          callId: ToolCallId(`eval-search-${String(idx)}-${testCase.id}`),
          name: AVENLO_TOOLS_SEARCH_NAME,
          arguments: {
            query: testCase.searchQuery,
            ...(testCase.searchCategory === undefined ? {} : { category: testCase.searchCategory }),
            limit: 3,
          },
          agent,
          signal: new AbortController().signal,
        })
        if (res.isError) {
          liveSearchOk = false
        } else {
          const payload = JSON.parse(
            res.content.map(b => (b.type === 'text' ? b.text : '')).join('\n'),
          ) as { matches?: Array<{ name: string }> }
          const liveHitNames = (payload.matches ?? []).map(h => h.name)
          liveSearchOk = liveHitNames.includes(testCase.expectedTool)
        }
      }

      if (leaked.length > 0) {
        falsePositiveCount += 1
        failures.push(`${testCase.id}: forbidden prewarm [${leaked.join(', ')}] (got [${prewarmed.join(', ')}])`)
      } else if (!prewarmOk) {
        failures.push(`${testCase.id}: expected prewarm "${testCase.expectedPrewarm}" not in [${prewarmed.join(', ')}]`)
      } else if (!isTop3 || !liveSearchOk) {
        failures.push(`${testCase.id}: expected "${testCase.expectedTool}" in Top-3 BM25 [${bm25Names.join(', ')}] (live=${String(liveSearchOk)})`)
      } else {
        passed += 1
      }
    }

    // Extra negative-control sweep ensuring 0% QQ/KB false-positive prewarming.
    const negControlLeaks: string[] = []
    for (const negPrompt of NEGATIVE_CONTROL_PROMPTS) {
      const prewarmed = detectPlainLanguageToolPrewarm(negPrompt)
      const leaked = prewarmed.filter(t => (
        t === 'avenlo_qq_send'
        || t === 'avenlo_qq_list_contacts'
        || t === 'avenlo_kb_search'
        || t === 'avenlo_kb_read'
        || t === 'avenlo_kb_outline'
      ))
      if (leaked.length > 0) {
        negControlLeaks.push(`"${negPrompt}" -> [${leaked.join(', ')}]`)
      }
    }

    const accuracy = passed / THIRTY_SIX_INTENTS.length
    const top1Rate = top1Hits / positiveWithSearch
    const top3Rate = top3Hits / positiveWithSearch

    console.info(
      `[tool-routing-eval] cases=${String(THIRTY_SIX_INTENTS.length)} passed=${String(passed)} (${(accuracy * 100).toFixed(1)}%)`
      + ` top1=${String(top1Hits)}/${String(positiveWithSearch)} (${(top1Rate * 100).toFixed(1)}%)`
      + ` top3=${String(top3Hits)}/${String(positiveWithSearch)} (${(top3Rate * 100).toFixed(1)}%)`
      + ` falsePositives=${String(falsePositiveCount)} negControlLeaks=${String(negControlLeaks.length)}`,
    )
    if (failures.length > 0) {
      console.warn(`[tool-routing-eval] failures:\n${failures.join('\n')}`)
    }

    expect(negControlLeaks, `negative-control QQ/KB prewarm leaks: ${negControlLeaks.join('; ')}`).toEqual([])
    expect(falsePositiveCount, failures.join('\n')).toBe(0)
    expect(accuracy, failures.join('\n')).toBeGreaterThanOrEqual(0.95)
    expect(top3Rate, failures.join('\n')).toBeGreaterThanOrEqual(0.95)
  })
})
