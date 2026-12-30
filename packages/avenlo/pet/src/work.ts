/** 官方 Session 事件到桌宠任务表现的纯映射；不做语义判断、不调用模型。 */
export const PET_WORK_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error'] as const
/** Work state values projected into the pet renderer. */
export type PetWorkState = (typeof PET_WORK_STATES)[number]

/** 终止态在无新事件时的展示时长；之后回落到其他会话或空闲。 */
export const WORK_TERMINAL_KEEP_MS = 60_000
/** 等待确认态在无新事件时的最长展示时长；超时后回落到其他会话或空闲。 */
export const WORK_WAITING_KEEP_MS = 120_000
/** 桌面脉冲合成工作态未刷新时的最长展示时长；超时后回落到空闲。 */
export const WORK_PULSE_KEEP_MS = 180_000
/** 桌面脉冲合成工作条目的固定会话键。 */
export const DESKTOP_PULSE_WORK_SESSION_ID = 'avenlo-desktop-pulse'
/** 任务详情只取一行，避免撑爆气泡；按码点截断。 */
const WORK_TASK_MAX = 40
/** 并行会话工作字幕最多保留的活跃会话条数。 */
const WORK_SESSIONS_MAX = 8

const priority: Record<PetWorkState, number> = {
  waiting: 60, error: 50, working: 40, thinking: 30, result: 25, success: 20,
}

/** 单个活跃会话投影给桌宠的工作字幕项。 */
export interface PetWorkSessionItem {
  readonly sessionId: string
  readonly title: string
  readonly state: PetWorkState
  readonly task: string | null
  readonly updatedAt: number
}

/** 一个会话的当前任务表现。 */
export interface PetWorkEntry {
  state: PetWorkState
  task: string | null
  title?: string | null
  updatedAt: number
}

/** 多会话仲裁后的公开投影。 */
export interface PetWorkView {
  state: PetWorkState | 'idle'
  task: string | null
}

const TOOL_TASK_LABELS: Readonly<Record<string, string>> = {
  bash: '执行命令',
  pwsh: '执行命令',
  powershell: '执行命令',
  cmd: '执行命令',
  shell: '执行命令',
  terminal: '执行命令',
  execute_command: '执行命令',
  run_shell: '执行命令',
  run_command: '执行命令',
  read: '读取文件',
  read_file: '读取文件',
  view_file: '查看文件',
  view_file_outline: '查看文件',
  view_code_item: '查看文件',
  edit: '编辑文件',
  edit_file: '编辑文件',
  replace_file_content: '修改代码',
  multi_replace_file_content: '修改代码',
  apply_patch: '修改代码',
  write: '写入文件',
  write_file: '写入文件',
  write_to_file: '修改代码',
  grep: '搜索代码',
  grep_search: '搜索代码',
  ripgrep: '搜索代码',
  glob: '查找文件',
  list_dir: '查找文件',
  find_by_name: '查找文件',
  search_web: '网页搜索',
  web_search: '网页搜索',
  web_fetch: '查阅网页',
  fetch_url: '查阅网页',
  read_url_content: '查阅网页',
  browser: '查阅网页',
  read_image: '查看图片',
  str_replace_editor: '修改代码',
  present: '展示交付物',
  ask_user_question: '等待确认',
  subagent: '协同子任务',
  subagent_fork: '分叉子任务',
  send_message: '发送消息',
  interrupt_agent: '暂停子任务',
  list_agents: '查看子任务',
  list_subagent_models: '查询可用模型',
  job_output: '查看后台输出',
  job_list: '查看后台任务',
  job_kill: '终止后台任务',
  get_goal: '查看目标',
  create_goal: '创建目标',
  update_goal: '更新目标',
  avenlo_companion_get: '读取状态',
  avenlo_companion_profile_set: '更新设定',
  avenlo_companion_growth: '记录成长',
  avenlo_companion_mood: '更新心情',
  avenlo_companion_vitals: '更新状态',
  avenlo_companion_posture: '调整语气',
  avenlo_companion_life: '记录生活',
  avenlo_companion_body: '调整身体状态',
  avenlo_companion_todo: '管理个人待办',
  avenlo_explain_widget: '生成讲解组件',
  avenlo_readonly_ptc: '整理讲解数据',
  avenlo_graph_read: '查看思维图',
  avenlo_graph_write: '绘制思维图',
  avenlo_graph_patch: '更新思维图',
  avenlo_graph_read_material: '阅读图参考',
  avenlo_kb_status: '检查知识库',
  avenlo_kb_sync: '同步知识库',
  avenlo_kb_search: '检索知识库',
  avenlo_kb_read: '回读资料',
  avenlo_memory_search: '检索记忆',
  avenlo_memory_remember: '整理记忆',
  avenlo_memory_correct: '更新记忆',
  avenlo_memory_draft: '整理记忆草稿',
  avenlo_memory_review: '审核记忆',
  avenlo_memory_forget: '清理记忆',
  avenlo_memory_experience: '总结经验',
  avenlo_recent_note: '记录近期备忘',
  avenlo_observe_windows: '查看窗口列表',
  avenlo_observe_screen: '观察屏幕',
  avenlo_observe_clear: '清理观察记录',
  avenlo_observe_act: '执行屏幕操作',
  avenlo_pet_get: '查看桌宠信息',
  avenlo_pet_catalog: '查看桌宠动作',
  avenlo_pet_action: '播放桌宠动作',
  avenlo_pet_stop: '停止桌宠动作',
  avenlo_pet_grow: '更新桌宠成长',
  todo_write: '更新待办',
}

function sanitizeAndClampTask(raw: string): string {
  let normalized = ''
  let prevControl = false
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) {
      if (!prevControl) {
        normalized += ' '
        prevControl = true
      }
    } else {
      normalized += ch
      prevControl = false
    }
  }
  const clean = normalized.trim()
  if (!clean) return ''
  const points = Array.from(clean)
  if (points.length <= WORK_TASK_MAX && clean.length <= WORK_TASK_MAX) {
    return clean
  }
  const maxPrefix = WORK_TASK_MAX - 1
  let prefix = ''
  let codePoints = 0
  for (const ch of points) {
    if (codePoints + 1 > maxPrefix || prefix.length + ch.length > maxPrefix) break
    prefix += ch
    codePoints += 1
  }
  return `${prefix}…`
}

/**
 * Derive a concise human-readable activity tag for `tool/call` events without touching model prompts.
 * @param event Official Session event payload.
 * @returns Short label when `event.type === 'tool/call'`; otherwise `undefined`.
 */
export function workTaskFromEvent(event: unknown): string | undefined {
  if (eventType(event) !== 'tool/call') return undefined
  const raw = sanitizeAndClampTask(toolName(event))
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower.startsWith('mcp__')) return '调用外部工具'
  const mapped = TOOL_TASK_LABELS[lower]
  return mapped !== undefined ? sanitizeAndClampTask(mapped) : raw
}

function eventType(event: unknown): string | undefined {
  const type = (event as { type?: unknown } | null)?.type
  return typeof type === 'string' ? type : undefined
}

function reasonKind(event: unknown): string {
  const reason = (event as { data?: { reason?: { kind?: unknown } } } | null)?.data?.reason
  return typeof reason?.kind === 'string' ? reason.kind : ''
}

function toolName(event: unknown): string {
  const name = (event as { data?: { name?: unknown } } | null)?.data?.name
  return typeof name === 'string' ? name : ''
}

/**
 * 把单条 Session 事件折叠为一个档位；null 表示清除该会话，undefined 表示不改变档位。
 * @param event 官方 Session 事件。
 * @returns 新档位、清除或忽略。
 */
export function petWorkTransition(event: unknown): PetWorkState | null | undefined {
  switch (eventType(event)) {
    case 'turn/start': return 'thinking'
    case 'tool/call': return toolName(event) === 'ask_user_question' ? 'waiting' : 'working'
    case 'tool/result': return 'result'
    case 'approval/asked': return 'waiting'
    case 'turn/end': {
      const kind = reasonKind(event)
      if (kind === 'completed') return 'success'
      if (kind === 'error' || kind === 'max-tokens' || kind === 'timeout') return 'error'
      if (kind === 'blocked') return 'waiting'
      return null
    }
    default: return undefined
  }
}

/**
 * todo/write 的当前任务文案；没有进行中项时回落到第一个待办。
 * @param event Event delivered by the owning renderer or Host service.
 * @returns The task text derived from the to-do or `null` when unavailable.
 */
export function taskFromTodo(event: unknown): string | null {
  const todos = (event as { data?: { todos?: unknown } } | null)?.data?.todos
  if (!Array.isArray(todos)) return null
  let current: { status?: unknown; content?: unknown } | undefined
  for (const todo of todos) {
    if (todo !== null && typeof todo === 'object' && (todo as { status?: unknown }).status === 'in_progress') current = todo as { status?: unknown; content?: unknown }
  }
  if (current === undefined) current = todos.find(todo => todo !== null && typeof todo === 'object' && (todo as { status?: unknown }).status === 'pending') as { status?: unknown; content?: unknown } | undefined
  const content = typeof current?.content === 'string' ? sanitizeAndClampTask(current.content) : ''
  return content || null
}

/**
 * 返回单个工作条目的自动过期时长（毫秒）；`undefined` 表示不随时间自动过期。
 * @param sessionId 会话键。
 * @param entry 工作状态条目。
 * @returns 过期窗口时长或 `undefined`。
 */
export function workEntryKeepMs(sessionId: string, entry: PetWorkEntry): number | undefined {
  if (entry.state === 'success' || entry.state === 'error') return WORK_TERMINAL_KEEP_MS
  if (entry.state === 'waiting') return WORK_WAITING_KEEP_MS
  if (sessionId === DESKTOP_PULSE_WORK_SESSION_ID && (entry.state === 'working' || entry.state === 'thinking')) {
    return WORK_PULSE_KEEP_MS
  }
  return undefined
}

/**
 * 多会话仲裁：等待批准 > 失败 > 执行 > 思考 > 本轮结果 > 成功；同级取最近更新。
 * @param entries 每会话条目。
 * @param now 当前时间，用于终止态、超时等待与陈旧脉冲过期。
 * @returns 一个稳定的公开档位；没有活动任务时为 idle。
 */
export function arbitrateWork(entries: ReadonlyMap<string, PetWorkEntry>, now: number): PetWorkView {
  let best: PetWorkEntry | undefined
  for (const [sessionId, entry] of entries) {
    const keepMs = workEntryKeepMs(sessionId, entry)
    if (keepMs !== undefined && now - entry.updatedAt > keepMs) continue
    if (best === undefined || priority[entry.state] > priority[best.state]
      || (priority[entry.state] === priority[best.state] && entry.updatedAt >= best.updatedAt)) best = entry
  }
  return best === undefined ? { state: 'idle', task: null } : { state: best.state, task: best.task }
}

/**
 * Collect up to `WORK_SESSIONS_MAX` active/non-expired session work entries ordered by urgency and recency.
 * @param entries Per-session work states keyed by `sessionId`.
 * @param now Current timestamp in ms for bounded expiry checks.
 * @returns Ordered list of session work pills for multi-session desktop subtitles.
 */
export function arbitrateWorkSessions(
  entries: ReadonlyMap<string, PetWorkEntry>,
  now: number,
): readonly PetWorkSessionItem[] {
  const active: { sessionId: string; entry: PetWorkEntry }[] = []
  for (const [sessionId, entry] of entries) {
    const keepMs = workEntryKeepMs(sessionId, entry)
    if (keepMs !== undefined && now - entry.updatedAt > keepMs) continue
    active.push({ sessionId, entry })
  }
  active.sort((a, b) => {
    const diff = priority[b.entry.state] - priority[a.entry.state]
    return diff !== 0 ? diff : b.entry.updatedAt - a.entry.updatedAt
  })
  return active.slice(0, WORK_SESSIONS_MAX).map(({ sessionId, entry }) => ({
    sessionId,
    title: entry.title ?? '',
    state: entry.state,
    task: entry.task,
    updatedAt: entry.updatedAt,
  }))
}
