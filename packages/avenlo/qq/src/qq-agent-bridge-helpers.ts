/**
 * Pure intent classification, output extraction, surrogate-safe chunking, target desktop session
 * discovery, and anti-recursion tool locking helpers backing `qq-agent-bridge.ts`.
 *
 * @module packages/avenlo/qq/src/qq-agent-bridge-helpers.ts
 */

import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  createBridgeTurnTracker,
  extractPureAssistantText,
  readAssistantMessageContentFromEvent,
  readTurnEndOutcome,
  readUserMessageIdFromEvent,
  type BridgeTurnTracker,
  type OwnedInboxQueueState,
} from './qq-agent-bridge-tracker.ts'
import { escapeXmlText, isRecord } from './qq-shared-utils.ts'
import { QQ_LIST_CONTACTS_TOOL_NAME, QQ_SEND_TOOL_NAME } from './qq-tools.ts'
import {
  sliceUtf16Safe,
  type DshHostContextLike,
  type InboundQqMessage,
  type LoggerLike,
  type QqOwnerAgentMode,
  type QqOwnerAgentTaskStatus,
  type QqUserId,
} from './types.ts'

export {
  createBridgeTurnTracker,
  extractPureAssistantText,
  readAssistantMessageContentFromEvent,
  readTurnEndOutcome,
  readUserMessageIdFromEvent,
  type BridgeTurnTracker,
  type OwnedInboxQueueState,
}

export const SKYDIVE_SESSION_PREFIX = 'avenlo-skydive-'
export const DEFAULT_SLOW_NOTICE_MS = 1_500
export const DEFAULT_PROGRESS_NOTICE_MS = 60_000
export const DEFAULT_TASK_TIMEOUT_MS = 480_000
export const STUDY_REVIEW_PENDING_TTL_MS = 10 * 60_000
export const MAX_QQ_REPLY_CHUNK_CHARS = 600
export const MAX_QQ_REPLY_CHUNKS = 4
export const OWNER_AGENT_MODE_OFF_HINT = '「QQ 远程让电脑干活」当前尚未开启，所以暂时无法执行 /do 任务。请在电脑端「搭子 → QQ 分身 → 远程让电脑干活」切换为「仅 /do 指令」或「自动识别」并保存，之后再发 /do 指令即可由电脑端执行。'
export const OWNER_AGENT_USAGE_HINT = '请把需要电脑执行的任务写在指令后面，例如：/do 帮我运行单元测试 或 /干活 整理一下桌面的报告。'

/** Bounded TTL-scoped state tracking an awaiting QQ owner study micro-review answer turn. */
export interface PendingStudyReviewState {
  readonly ownerQq: QqUserId
  readonly sessionId: string
  readonly expiresAtMs: number
}

/** Return `pending` only when it belongs to `ownerQq` and has not expired at `nowMs`. */
export function resolveActivePendingStudyReview(
  pending: PendingStudyReviewState | null,
  ownerQq: QqUserId,
  nowMs: number,
): PendingStudyReviewState | null {
  if (!pending || pending.ownerQq !== ownerQq || nowMs >= pending.expiresAtMs) return null
  return pending
}

/** Wrap the owner's Turn-2 natural-language study reply so the desktop agent evaluates and records FSRS-6. */
export function formatStudyReviewAnswerPrompt(answerText: string): string {
  return [
    '[QQ 手机端微复测 · 主人作答]',
    `主人回复：${answerText}`,
    '请诚实核对准确度、直指概念混淆或遗漏前提（严禁迎合或无脑夸赞），必要时简短纠偏，并调用 `avenlo_memory_study_review({ id, rating })` 记录本次 FSRS-6 评分（1=Again / 2=Hard / 3=Good / 4=Easy）。用适合手机聊天的简短中文回复主人。',
  ].join('\n')
}
const MAX_TASK_SUMMARY_CHARS = 96
const MAX_SESSION_LABEL_SNIPPET = 28

const QQ_RECURSION_DENIED_TOOLS: readonly string[] = [
  QQ_SEND_TOOL_NAME,
  QQ_LIST_CONTACTS_TOOL_NAME,
]

/** Irreversible physical desktop GUI takeover tools denied during remote QQ-initiated tasks. */
export const GUI_TAKEOVER_DENIED_TOOLS: readonly string[] = [
  'avenlo_observe_act',
  'avenlo_observe_gui_script',
  'avenlo_observe_ptc',
  'avenlo_observe_l1',
  'avenlo_observe_replay_skill',
]

/** Complete set of QQ recursion and desktop GUI takeover tools restricted during QQ-bridged turns. */
export const QQ_BRIDGE_DENIED_TOOLS: readonly string[] = [
  ...QQ_RECURSION_DENIED_TOOLS,
  ...GUI_TAKEOVER_DENIED_TOOLS,
]

const QQ_RECURSION_DENIED_TOOL_SET: ReadonlySet<string> = new Set(QQ_RECURSION_DENIED_TOOLS)
const GUI_TAKEOVER_DENIED_TOOL_SET: ReadonlySet<string> = new Set(GUI_TAKEOVER_DENIED_TOOLS)

export const CANCEL_COMMAND_RE = /^\/(?:cancel|stop|取消|停止干活)(?:\s*)$/iu
export const EXPLICIT_TASK_RE = /^\/(?:do|work|agent|干活|执行)(?:(?:\s+|[:：]\s*)([\s\S]*))?$/iu

const WINDOWS_PATH_RE = /(?:^|[\s"'`(（])[a-z]:[\\/][^\s"'`）)]+/iu
const UNIX_PATH_RE = /(?:^|[\s"'`(（])(?:~\/|\/(?:Users|home|etc|var|opt|tmp|src|packages)\/[^\s"'`）)]+)/u
const EXPLICIT_DIR_FILE_RE = new RegExp(
  [
    '(?:^|[\\s"\'`(（])[a-z0-9_.-]+(?:\\/[a-z0-9_.-]+)+\\.(?:',
    'ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|',
    'json|yaml|yml|toml|md|css|html|sql|sh|ps1|bat|log|csv|xlsx|docx|pdf',
    ')\\b',
  ].join(''),
  'iu',
)
const CODE_FILE_EXT_RE = new RegExp(
  [
    '[a-z0-9_./\\\\-]+\\.(?:',
    'ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|',
    'json|yaml|yml|toml|md|css|html|sql|sh|ps1|bat|log|csv|xlsx|docx|pdf',
    ')\\b',
  ].join(''),
  'iu',
)
const CLI_COMMAND_RE = new RegExp(
  [
    '\\b(?:',
    '(?:pnpm|npm|yarn)\\s+(?:run|test|build|lint|typecheck|install|add|remove|exec|dlx|vitest|tsc|oxlint)\\b',
    '|git\\s+(?:status|diff|log|branch|checkout|switch|pull|push|fetch|rebase|merge|stash|show|add|commit)\\b',
    '|(?:docker|kubectl)\\s+(?:ps|logs|exec|up|down|build|run|get|describe|apply|restart)\\b',
    '|(?:cargo|pytest|vitest|jest|tsc|oxlint|eslint)\\b(?:\\s+[-a-z0-9_./:]+)?',
    '|(?:python|python3|node|pwsh|powershell|bash|sh)\\s+(?:-[a-z]\\s+|[^\\s]+\\.(?:py|js|mjs|cjs|ts|ps1|sh))',
    '|curl\\s+(?:-\\S+|https?:\\/\\/)',
    ')',
  ].join(''),
  'iu',
)
const CASUAL_REFLECTION_RE = /(?:好看吗|好不好看|好有意思|真有意思|写得真清楚|写得很清楚|头疼|头痛|写累了|聊得|怎么样|咋样|学了一点|学了点|刚看完|刚刚看完)/u
const ZH_WORK_ACTION_RE = new RegExp(
  [
    '(?:跑|运行|执行|修复|修|解决|排查|定位|改|修改|重构|查|查找|搜索|搜|',
    '检查|构建|编译|打包|测试|整理|汇总|生成|新建|删除|清理|对比|分析|打开|启动|重启)',
    '(?!完了|累了|得|过|着玩)',
  ].join(''),
  'u',
)
const ZH_INSPECT_CUE_RE = /(?:看看|看下|帮我看|查查看)/u
const ZH_INSPECT_TARGET_RE = /(?:报错|错误|异常|日志|单测|单元测试|测试|构建|编译|类型检查|lint|端口|进程|数据库|sql|bug|代码|仓库|文件|目录|文件夹|分支|依赖)/iu
const ZH_WORK_OBJECT_RE = new RegExp(
  [
    '(?:代码|仓库|项目|文件|目录|文件夹|脚本|单测|单元测试|测试|用例|',
    '报错|错误|异常|日志|构建|编译|打包|类型检查|lint|配置|文档|桌面|',
    '下载目录|表格|报告|分支|依赖|接口|服务|进程|端口|数据库|sql|bug|pr|commit)',
  ].join(''),
  'iu',
)
const ZH_DIRECT_IMPERATIVE_RE = new RegExp(
  [
    '^(?:请|帮我|帮忙|给我|替我|顺便|麻烦|能不能|可以帮(?:我)?)?',
    '(?:跑|运行|执行|修复|修|解决|排查|定位|改|修改|重构|查|查找|搜索|搜|',
    '检查|构建|编译|打包|测试|整理|汇总|生成|新建|删除|清理|对比|分析|打开|启动|重启)',
    '(?!完了|累了|得)(?:一下|个|遍|这|那)?[\\s\\S]{0,24}',
    '(?:代码|仓库|项目|文件|目录|文件夹|脚本|单测|单元测试|测试|报错|错误|异常|日志|',
    '构建|编译|打包|类型检查|lint|配置|文档|桌面|报告|分支|依赖|接口|服务|进程|端口|数据库|bug)',
  ].join(''),
  'iu',
)
const EN_WORK_IMPERATIVE_RE = new RegExp(
  [
    '\\b(?:',
    'run\\s+(?:the\\s+)?(?:tests?|build|lint|typecheck|script|command)|',
    'fix\\s+(?:the\\s+)?(?:bug|error|build|test|issue)|',
    'refactor|',
    'search\\s+(?:the\\s+)?(?:repo|codebase|files)|',
    'edit\\s+(?:the\\s+)?file|',
    'check\\s+(?:git\\s+status|the\\s+logs?|the\\s+error|the\\s+build)|',
    'organize\\s+(?:the\\s+)?(?:files|desktop|docs)',
    ')\\b',
  ].join(''),
  'iu',
)

const TRUNCATION_SUFFIX = '…（后续内容较长，请在电脑端会话查看完整结果）'

/** Structural user message payload accepted by `Agent.followup` and `Agent.steer`. */
export interface StructuralAgentUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly source: {
    readonly kind: 'user'
    readonly origin: 'avenlo-qq-owner'
    readonly qqMessageId?: string
  }
}

/** Structural tool registry subset used for temporary anti-recursion denial. */
export interface StructuralBridgeAgentTools {
  restrict?(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
  guard?(
    guard: (execution: { readonly name?: string | undefined }) => string | undefined,
    options?: { readonly recheckAtDispatch?: boolean; readonly recheckBeforeOutput?: boolean },
  ): () => void
}

/** Structural Session event envelope observed via `session.subscribe` or `ctx.on('session/event')`. */
export interface StructuralSessionEvent {
  readonly type: string
  readonly seq?: number | undefined
  readonly time?: number | undefined
  readonly data?: unknown
  readonly message?: unknown
}

/** Structural live desktop Session handle inspected by the QQ agent bridge. */
export interface StructuralBridgeSession {
  readonly id?: string | undefined
  readonly seq?: number | undefined
  readonly title?: string | undefined
  readonly lastActiveAtMs?: number | undefined
  readonly updatedAtMs?: number | undefined
  readonly header?: {
    readonly id?: string | undefined
    readonly createdAt?: number | undefined
    readonly cwd?: string | undefined
    readonly origin?: string | undefined
    readonly parentSession?: string | undefined
    readonly agentPreset?: string | undefined
  } | undefined
  readonly events?: readonly StructuralSessionEvent[] | undefined
  snapshotEvents?(): readonly StructuralSessionEvent[]
  deriveSurfaceMessages?(): ReadonlyArray<{ readonly seq?: number; readonly message?: unknown }>
  recentUserText?(): { readonly texts?: readonly string[] }
  subscribe?(listener: (event: StructuralSessionEvent) => void): () => void
}

/** Structural durable inbox subset inspected to verify whether owned QQ messages remain queued. */
export interface StructuralBridgeInbox {
  readonly nextStep?: readonly { readonly id?: string | undefined }[] | undefined
  readonly nextTurn?: readonly { readonly id?: string | undefined }[] | undefined
}

/** Structural live desktop root Agent handle driven by `qq-agent-bridge.ts`. */
export interface StructuralBridgeAgent {
  readonly id?: string | undefined
  readonly status?: string | undefined
  readonly inbox?: StructuralBridgeInbox | undefined
  readonly session?: StructuralBridgeSession | undefined
  readonly ctx?: {
    readonly tools?: StructuralBridgeAgentTools | undefined
    get?(key: string): unknown
    on?(event: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }): () => void
  } | undefined
  followup(message: StructuralAgentUserMessage): void
  steer?(message: StructuralAgentUserMessage): void
  cancel(cause: { readonly kind: 'user' | 'parent' | 'disposed' | 'hook'; readonly reason?: string }): void
  whenIdle?(): Promise<void>
}

/** Structural `ctx.agents` registry subset consumed by `qq-agent-bridge.ts`. */
export interface StructuralBridgeAgentsRegistry {
  list?(): readonly StructuralBridgeAgent[]
  roots?(): readonly StructuralBridgeAgent[]
  get?(id: string): StructuralBridgeAgent | undefined
}

function isBridgeAgentsRegistry(value: unknown): value is StructuralBridgeAgentsRegistry {
  return isRecord(value) && (typeof value.list === 'function' || typeof value.roots === 'function')
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value)
}

function listBridgeRootAgents(agents: StructuralBridgeAgentsRegistry): readonly StructuralBridgeAgent[] {
  if (typeof agents.roots === 'function') {
    const roots = agents.roots()
    if (isArrayValue(roots)) return roots
  }
  const all = typeof agents.list === 'function' ? agents.list() : []
  return all.filter(candidate => candidate.session?.header?.origin !== 'subagent')
}

function isAgentToolsLike(value: unknown): value is StructuralBridgeAgentTools {
  return isRecord(value) && (typeof value.restrict === 'function' || typeof value.guard === 'function')
}

export function isSessionEventLike(value: unknown): value is StructuralSessionEvent {
  return isRecord(value) && typeof value.type === 'string'
}

function readHostService(ctx: DshHostContextLike, key: string): unknown {
  if (typeof ctx.get === 'function') {
    const lookedUp = ctx.get(key)
    if (lookedUp !== undefined) return lookedUp
    const desc = Object.getOwnPropertyDescriptor(ctx, key)
    if (desc && 'value' in desc && desc.value !== undefined) return desc.value
    return undefined
  }
  return Reflect.get(ctx, key)
}

export function readAgentsRegistry(ctx: DshHostContextLike): StructuralBridgeAgentsRegistry | null {
  const raw = readHostService(ctx, 'agents')
  return isBridgeAgentsRegistry(raw) ? raw : null
}

function readAgentTools(agent: StructuralBridgeAgent): StructuralBridgeAgentTools | null {
  const direct = agent.ctx?.tools
  if (isAgentToolsLike(direct)) return direct
  const viaGet = agent.ctx?.get?.('tools')
  return isAgentToolsLike(viaGet) ? viaGet : null
}

export function resolveAgentSessionId(agent: StructuralBridgeAgent): string {
  const fromSession = typeof agent.session?.id === 'string' ? agent.session.id.trim() : ''
  if (fromSession) return fromSession
  const fromHeader = typeof agent.session?.header?.id === 'string' ? agent.session.header.id.trim() : ''
  if (fromHeader) return fromHeader
  return typeof agent.id === 'string' ? agent.id.trim() : ''
}

export function isEligibleDesktopRootAgent(
  agents: StructuralBridgeAgentsRegistry,
  agent: StructuralBridgeAgent,
): boolean {
  if (!isRecord(agent) || typeof agent.followup !== 'function' || typeof agent.cancel !== 'function') return false
  const sessionId = resolveAgentSessionId(agent)
  if (!sessionId || sessionId.startsWith(SKYDIVE_SESSION_PREFIX)) return false
  if (typeof agents.get === 'function' && agent.id && agents.get(agent.id) !== agent) return false
  const header = agent.session?.header
  if (header?.origin === 'subagent') return false
  return true
}

export function readSessionEvents(session: StructuralBridgeSession | undefined): readonly StructuralSessionEvent[] | undefined {
  if (!session) return undefined
  if (session.events !== undefined) return session.events
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return undefined
}

export function readSessionActivityScore(agent: StructuralBridgeAgent): { readonly timeMs: number; readonly seq: number } {
  const session = agent.session
  let timeMs = 0
  if (typeof session?.lastActiveAtMs === 'number' && Number.isFinite(session.lastActiveAtMs)) {
    timeMs = Math.max(timeMs, session.lastActiveAtMs)
  }
  if (typeof session?.updatedAtMs === 'number' && Number.isFinite(session.updatedAtMs)) {
    timeMs = Math.max(timeMs, session.updatedAtMs)
  }
  const rawEvents = readSessionEvents(session)
  const lastEvent = rawEvents && rawEvents.length > 0 ? rawEvents[rawEvents.length - 1] : undefined
  if (typeof lastEvent?.time === 'number' && Number.isFinite(lastEvent.time)) {
    timeMs = Math.max(timeMs, lastEvent.time)
  }
  if (timeMs === 0 && typeof session?.header?.createdAt === 'number' && Number.isFinite(session.header.createdAt)) {
    timeMs = session.header.createdAt
  }
  const seq = typeof session?.seq === 'number' && Number.isFinite(session.seq)
    ? session.seq
    : (rawEvents?.length ?? 0)
  return { timeMs, seq }
}

export function formatSessionLabel(agent: StructuralBridgeAgent, sessionId: string): string {
  const shortId = sessionId.length > 14 ? `${sliceUtf16Safe(sessionId, 6)}…${sessionId.slice(-6)}` : sessionId
  const explicitTitle = typeof agent.session?.title === 'string' ? agent.session.title.trim() : ''
  if (explicitTitle) {
    return `${sliceUtf16Safe(explicitTitle, MAX_SESSION_LABEL_SNIPPET)} (${shortId})`
  }
  const cwd = typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd.trim() : ''
  if (cwd) {
    const dirName = basename(cwd)
    if (dirName) return `${sliceUtf16Safe(dirName, MAX_SESSION_LABEL_SNIPPET)} · ${shortId}`
  }
  try {
    const recent = agent.session?.recentUserText?.().texts
    const latest = recent && recent.length > 0 ? recent[recent.length - 1]?.replace(/\s+/gu, ' ').trim() : ''
    if (latest) {
      const clipped = latest.length > MAX_SESSION_LABEL_SNIPPET
        ? `${sliceUtf16Safe(latest, MAX_SESSION_LABEL_SNIPPET)}…`
        : latest
      return `${clipped} · ${shortId}`
    }
  } catch {
    return shortId
  }
  return shortId
}

/** Discovered eligible desktop root session ranked by recent activity. */
export interface EligibleDesktopRoot {
  readonly agent: StructuralBridgeAgent
  readonly sessionId: string
  readonly label: string
  readonly timeMs: number
  readonly seq: number
  readonly index: number
}

export function listEligibleDesktopRoots(
  ctx: DshHostContextLike,
): EligibleDesktopRoot[] {
  const agents = readAgentsRegistry(ctx)
  if (!agents) return []
  const roots = listBridgeRootAgents(agents)
  const eligible: EligibleDesktopRoot[] = []
  for (let i = 0; i < roots.length; i += 1) {
    const agent = roots[i]
    if (!agent || !isEligibleDesktopRootAgent(agents, agent)) continue
    const sessionId = resolveAgentSessionId(agent)
    const activity = readSessionActivityScore(agent)
    eligible.push({
      agent,
      sessionId,
      label: formatSessionLabel(agent, sessionId),
      timeMs: activity.timeMs,
      seq: activity.seq,
      index: i,
    })
  }
  eligible.sort((a, b) => (b.timeMs - a.timeMs) || (b.seq - a.seq) || (b.index - a.index))
  return eligible
}

/**
 * Determine whether an owner QQ DM expresses a clear computer-work task suitable for `'auto'` mode.
 * Daily greetings, chitchat, affection, and voice/sticker requests return `false` to preserve lightweight chat.
 * @param text - Normalized inbound message text.
 * @returns `true` when the message clearly commands computer/file/code/command execution.
 */
export function isClearComputerWorkIntent(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (EN_WORK_IMPERATIVE_RE.test(clean)) return true
  if (CLI_COMMAND_RE.test(clean)) return true
  if (CASUAL_REFLECTION_RE.test(clean)) return false
  if (ZH_DIRECT_IMPERATIVE_RE.test(clean)) return true
  const hasActionVerb = ZH_WORK_ACTION_RE.test(clean)
  const hasExplicitPath = WINDOWS_PATH_RE.test(clean) || UNIX_PATH_RE.test(clean) || EXPLICIT_DIR_FILE_RE.test(clean)
  if (hasActionVerb && (hasExplicitPath || CODE_FILE_EXT_RE.test(clean) || ZH_WORK_OBJECT_RE.test(clean))) {
    return true
  }
  if (ZH_INSPECT_CUE_RE.test(clean) && (hasExplicitPath || ZH_INSPECT_TARGET_RE.test(clean))) {
    return true
  }
  return false
}

/**
 * Split a long desktop agent reply into surrogate-safe QQ message chunks (`<= 600` UTF-16 units, up to 4 chunks).
 * @param rawText - Pure assistant reply text.
 * @param maxChunkChars - Maximum UTF-16 code units per chunk (default `600`).
 * @param maxChunks - Maximum number of chunks sent to QQ (default `4`).
 * @returns Ordered non-empty text chunks.
 */
export function splitReplyIntoQqChunks(
  rawText: string,
  maxChunkChars = MAX_QQ_REPLY_CHUNK_CHARS,
  maxChunks = MAX_QQ_REPLY_CHUNKS,
): string[] {
  const normalized = rawText.replace(/\r\n/gu, '\n').trim()
  if (!normalized) return []
  const limit = Math.max(80, Math.trunc(maxChunkChars))
  const cap = Math.max(1, Math.trunc(maxChunks))
  const chunks: string[] = []
  let rest = normalized

  while (rest.length > 0 && chunks.length < cap) {
    if (rest.length <= limit) {
      chunks.push(rest)
      rest = ''
      break
    }
    const isLastSlot = chunks.length === cap - 1
    if (isLastSlot) {
      const budget = Math.max(20, limit - TRUNCATION_SUFFIX.length)
      const cut = sliceUtf16Safe(rest, budget).trimEnd()
      chunks.push(`${cut}${TRUNCATION_SUFFIX}`)
      rest = ''
      break
    }
    const candidate = sliceUtf16Safe(rest, limit)
    const minBreak = Math.floor(candidate.length * 0.5)
    let splitAt = candidate.lastIndexOf('\n\n')
    if (splitAt < minBreak) splitAt = candidate.lastIndexOf('\n')
    if (splitAt < minBreak) {
      for (const sep of ['。', '！', '？', '；', '. ', '! ', '? ']) {
        const idx = candidate.lastIndexOf(sep)
        if (idx >= minBreak) {
          splitAt = idx + sep.length
          break
        }
      }
    }
    const effectiveEnd = splitAt >= minBreak ? splitAt : candidate.length
    const piece = rest.slice(0, effectiveEnd).trim()
    if (piece) chunks.push(piece)
    rest = rest.slice(effectiveEnd).trimStart()
  }
  return chunks
}

export function summarizeTask(text: string): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  if (singleLine.length <= MAX_TASK_SUMMARY_CHARS) return singleLine
  return `${sliceUtf16Safe(singleLine, MAX_TASK_SUMMARY_CHARS - 1)}…`
}

export function createBridgeUserMessage(text: string, qqMessageId?: string): StructuralAgentUserMessage {
  const cleanMessageId = typeof qqMessageId === 'string' ? qqMessageId.trim() : ''
  const source: StructuralAgentUserMessage['source'] = cleanMessageId
    ? Object.freeze({ kind: 'user' as const, origin: 'avenlo-qq-owner' as const, qqMessageId: cleanMessageId })
    : Object.freeze({ kind: 'user' as const, origin: 'avenlo-qq-owner' as const })
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
    source,
  })
}

export function readFallbackAssistantReply(
  agent: StructuralBridgeAgent,
  startSeq: number,
  log?: LoggerLike,
): string | null {
  const session = agent.session
  if (!session) return null
  let lastPureText: string | null = null
  if (typeof session.deriveSurfaceMessages === 'function') {
    try {
      const entries = session.deriveSurfaceMessages()
      for (const entry of entries) {
        if (typeof entry.seq === 'number' && entry.seq < startSeq) continue
        const msg = entry.message
        if (isRecord(msg) && msg.role === 'assistant') {
          const pure = extractPureAssistantText(msg.content)
          if (pure) lastPureText = pure
        }
      }
    } catch (err) {
      log?.warn?.(`[avenlo-qq] fallback surface message read failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (lastPureText) return lastPureText
  const rawEvents = readSessionEvents(session)
  if (rawEvents) {
    for (const ev of rawEvents) {
      if (typeof ev.seq === 'number' && ev.seq < startSeq) continue
      const pure = extractPureAssistantText(readAssistantMessageContentFromEvent(ev))
      if (pure) lastPureText = pure
    }
  }
  return lastPureText
}

export function hasOwnedMessageQueuedInInbox(
  agent: StructuralBridgeAgent | undefined,
  ownedIds: ReadonlySet<string>,
  log?: LoggerLike,
): OwnedInboxQueueState {
  const inbox = agent?.inbox
  if (!isRecord(inbox)) return 'unavailable'
  let nextStep: unknown
  let nextTurn: unknown
  try {
    nextStep = inbox.nextStep
    nextTurn = inbox.nextTurn
  } catch (err) {
    log?.warn?.(`[avenlo-qq] agent.inbox inspection skipped: ${err instanceof Error ? err.message : String(err)}`)
    return 'unavailable'
  }
  const lists: Array<readonly unknown[]> = []
  if (Array.isArray(nextStep)) lists.push(nextStep)
  if (Array.isArray(nextTurn)) lists.push(nextTurn)
  if (lists.length === 0) return 'unavailable'
  for (const list of lists) {
    for (const item of list) {
      if (isRecord(item) && typeof item.id === 'string' && ownedIds.has(item.id)) return 'queued'
    }
  }
  return 'not_queued'
}

interface StructuralPlanModeService {
  isRestricted?(agent: unknown): boolean
  isEnabled?(agent: unknown): boolean
  get?(agent: unknown): { readonly active?: boolean; readonly pending?: boolean } | undefined
}

interface StructuralAgentPresetsService {
  serviceFor?(agent: unknown, key: string): unknown
}

function isAgentPresetsService(value: unknown): value is StructuralAgentPresetsService {
  return isRecord(value) && typeof value.serviceFor === 'function'
}

function resolveBridgePlanModeService(
  ctx: DshHostContextLike,
  agent: StructuralBridgeAgent,
  log?: LoggerLike,
): unknown {
  try {
    const agentPresets = agent.ctx?.get?.('agentPresets') as StructuralAgentPresetsService | undefined
    const scopedFromAgent = agentPresets?.serviceFor?.(agent, 'planMode')
    if (scopedFromAgent !== undefined) return scopedFromAgent
    const hostPresets = ctx.get?.('agentPresets') as StructuralAgentPresetsService | undefined
    const scopedFromHost = hostPresets?.serviceFor?.(agent, 'planMode')
    if (scopedFromHost !== undefined) return scopedFromHost
    const hostPresetsProp = readHostService(ctx, 'agentPresets')
    if (isAgentPresetsService(hostPresetsProp)) {
      const scopedFromProp = hostPresetsProp.serviceFor?.(agent, 'planMode')
      if (scopedFromProp !== undefined) return scopedFromProp
    }
    const fromAgent = agent.ctx?.get?.('planMode')
    if (fromAgent !== undefined) return fromAgent
    return readHostService(ctx, 'planMode')
  } catch (err) {
    log?.warn?.(`[avenlo-qq] planMode lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

/**
 * Safely detect whether the target desktop Agent is currently in read-only Plan Mode,
 * checking Preset-isolated `agentPresets.serviceFor(agent, 'planMode')`, `agent.ctx.get('planMode')`,
 * and root `ctx.get('planMode')`.
 */
export function isAgentInPlanMode(ctx: DshHostContextLike, agent: StructuralBridgeAgent, log?: LoggerLike): boolean {
  const plan = resolveBridgePlanModeService(ctx, agent, log)
  if (!isRecord(plan)) return false
  const typed = plan as StructuralPlanModeService
  try {
    if (typeof typed.isRestricted === 'function' && typed.isRestricted(agent)) return true
    if (typeof typed.get === 'function') {
      const state = typed.get(agent)
      if (isRecord(state) && (state.active === true || state.pending === true)) return true
    }
    if (typeof typed.isEnabled === 'function' && typed.isEnabled(agent)) return true
  } catch (err) {
    log?.warn?.(`[avenlo-qq] planMode check skipped: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
  return false
}

/** Format an honest QQ reply when the pinned `ownerAgentSessionId` is closed or missing. */
export function formatPinnedSessionUnavailableMessage(
  preferredSessionId: string,
  available: readonly EligibleDesktopRoot[],
): string {
  const list = available.slice(0, 6).map(item => `• ${item.label} [${item.sessionId}]`).join('\n')
  return [
    `指定的桌面会话（${preferredSessionId}）当前已关闭或不可用，未自动切换到其他会话。`,
    `当前已打开的会话：\n${list}`,
    '请在电脑端「QQ 分身 → 远程干活」重新选择会话后再发指令。',
  ].join('\n')
}

function readApprovalToolName(req: unknown): string {
  if (!isRecord(req)) return '敏感工具'
  for (const key of ['toolName', 'name', 'tool', 'action'] as const) {
    const val = req[key]
    if (typeof val === 'string' && val.trim()) return sliceUtf16Safe(val.trim(), 48)
  }
  return '敏感工具'
}

/**
 * Subscribe to `'approval/request'` and `'user-questions/request'` waterfall events scoped to
 * `targetSessionId`, invoking `onWaitNotice` at most once per distinct wait kind/tool and ALWAYS
 * delegating cleanly via `next()` so desktop prompts never deadlock.
 */
export function subscribeBridgeWaitNotices(params: {
  readonly ctx: DshHostContextLike
  readonly agent: StructuralBridgeAgent
  readonly sessionId: string
  readonly onWaitNotice: (message: string) => void
  readonly log?: LoggerLike | undefined
}): () => void {
  const { ctx, agent, sessionId, onWaitNotice, log } = params
  const emitter = agent.ctx && typeof agent.ctx.on === 'function' ? agent.ctx : ctx
  if (typeof emitter.on !== 'function') return () => {}
  const isAgentScoped = emitter === agent.ctx
  const notifiedKeys = new Set<string>()
  const unsubs: Array<() => void> = []

  const matchesScope = (scopeThis: unknown, req: unknown): boolean => {
    if (isAgentScoped) return true
    if (scopeThis === agent) return true
    if (isRecord(scopeThis) && (scopeThis.id === agent.id || (isRecord(scopeThis.session) && scopeThis.session.id === sessionId))) {
      return true
    }
    if (isRecord(req)) {
      if (req.agent === agent) return true
      if (typeof req.sessionId === 'string' && req.sessionId === sessionId) return true
      if (typeof agent.id === 'string' && typeof req.agentId === 'string' && req.agentId === agent.id) return true
    }
    return false
  }

  const offApproval = emitter.on('approval/request', function (this: unknown, req: unknown, next: unknown) {
    if (matchesScope(this, req)) {
      const toolName = readApprovalToolName(req)
      const dedupKey = `approval:${toolName}`
      if (!notifiedKeys.has(dedupKey)) {
        notifiedKeys.add(dedupKey)
        onWaitNotice(`桌面会话正在等待你确认工具「${toolName}」的操作，请切回电脑端处理以免任务超时。`)
      }
    }
    return typeof next === 'function' ? (next as () => unknown)() : undefined
  }, { prepend: true })
  if (typeof offApproval === 'function') unsubs.push(offApproval)

  const offQuestion = emitter.on('user-questions/request', function (this: unknown, req: unknown, next: unknown) {
    if (matchesScope(this, req) && !notifiedKeys.has('user-questions')) {
      notifiedKeys.add('user-questions')
      onWaitNotice('桌面会话正在等待你回答提问，请切回电脑端查看以免任务超时。')
    }
    return typeof next === 'function' ? (next as () => unknown)() : undefined
  }, { prepend: true })
  if (typeof offQuestion === 'function') unsubs.push(offQuestion)

  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    for (const off of unsubs) {
      try {
        off()
      } catch (err) {
        log?.warn?.(`[avenlo-qq] wait-notice unsubscribe warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

export function installRecursionLock(agent: StructuralBridgeAgent, log?: LoggerLike): () => void {
  const tools = readAgentTools(agent)
  if (!tools) return () => {}
  // Enforce via tools.guard({ recheckAtDispatch: true }) without mutating tools.restrict
  // so the root agent's tool-schema KV cache stays intact.
  const disposers: Array<() => void> = []
  if (typeof tools.guard === 'function') {
    try {
      const undoGuard = tools.guard((execution) => {
        const name = execution.name
        if (typeof name !== 'string') return undefined
        if (QQ_RECURSION_DENIED_TOOL_SET.has(name)) {
          return 'QQ tools are temporarily restricted during a QQ-initiated desktop agent task to prevent recursion.'
        }
        if (GUI_TAKEOVER_DENIED_TOOL_SET.has(name)) {
          return 'Desktop GUI takeover tools are restricted during remote QQ-initiated tasks because physical input cannot be supervised remotely.'
        }
        return undefined
      }, { recheckAtDispatch: true })
      if (typeof undoGuard === 'function') disposers.push(undoGuard)
    } catch (err) {
      log?.warn?.(`[avenlo-qq] tools.guard install warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    for (const undo of [...disposers].reverse()) {
      try {
        undo()
      } catch (err) {
        log?.warn?.(`[avenlo-qq] recursion lock release warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

/** Format display text for an inbound QQ chat message, preferring transcribed voice text over raw `[消息]`. */
export function formatInboundQqDisplayText(
  msg: InboundQqMessage,
  voiceTranscript?: string,
): string {
  const trimmedText = msg.text.trim()
  const hasRecord = msg.segments.some(s => s.type === 'record')
  const hasRawTextSeg = msg.segments.some(s => s.type === 'text' && s.data.text.trim().length > 0)
  if (trimmedText) return hasRecord && !hasRawTextSeg ? `[语音] ${trimmedText}` : trimmedText
  const cleanVoice = voiceTranscript?.trim()
  if (cleanVoice) return `[语音] ${cleanVoice}`
  if (hasRecord) return '[语音消息]'
  return msg.segments.some(s => s.type === 'image') ? '[图片]' : '[消息]'
}

/** Format the 60-second progress heartbeat message sent to the owner's QQ DM during long desktop tasks. */
export function formatBridgeProgressNotice(observedSteps: number): string {
  const stepLabel = observedSteps > 0 ? `（已推进 ${observedSteps} 步）` : ''
  return `电脑端还在继续处理你的任务${stepLabel}，做完会立刻回复你；如需提前停止可以发送 /cancel。`
}

/** Format the timeout cancellation message derived from the configured task timeout budget. */
export function formatBridgeTimeoutMessage(taskTimeoutMs: number): string {
  const timeoutMinutes = Math.max(1, Math.round(taskTimeoutMs / 60_000))
  return `电脑端任务执行超过 ${timeoutMinutes} 分钟已自动中止，你可以在电脑端查看进度，或重新发指令继续。`
}

/** Format trusted dynamic-prefix context describing the live or recent owner desktop remote task. */
export function formatOwnerDesktopTaskStatusNote(
  task: QqOwnerAgentTaskStatus | undefined,
  mode: QqOwnerAgentMode | undefined,
  nowMs: number,
): string {
  if (!task || task.status === 'idle') return ''
  const summary = task.summary ? escapeXmlText(task.summary) : '桌面任务'
  if (task.status === 'running') {
    const elapsedSec = task.startedAtMs ? Math.max(0, Math.round((nowMs - task.startedAtMs) / 1_000)) : 0
    return `<owner_desktop_task_status trust="system">当前电脑端远程任务状态: 执行中 | 内容: ${summary} | 已运行: ${elapsedSec}秒。如主人询问进度请如实告知正在推进；发 /cancel 可中止，发 /do &lt;内容&gt; 可补充指令。</owner_desktop_task_status>`
  }
  if (task.updatedAtMs !== undefined && nowMs - task.updatedAtMs <= 10 * 60_000) {
    return `<owner_desktop_task_status trust="system">最近一次电脑端远程任务状态: ${task.status} | 内容: ${summary} | 远程干活模式: ${mode ?? 'off'}。需要执行电脑端操作可提示主人发送 /do &lt;具体任务&gt;。</owner_desktop_task_status>`
  }
  return ''
}
