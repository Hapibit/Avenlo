/**
 * 多 Agent 记忆治理桥接（SWMR + multi-CaMeL + Lead-Gate 提案箱）：
 * - 对称根会话守卫 `isLiveNonSubagentRoot`（同时校验 `roots()` 与 `origin !== 'subagent'`）；
 * - 双沿血缘上溯 `resolveRootSessionId`（统一覆盖 `spawn`、`fork`、`Agent Teams`、`workflow-ptc`）；
 * - 子代理最小权限只读工作区投影（隔离私人 `daily` 与敏感隐私，记录 `projectedIds` 支持精准撤权感知）；
 * - 子代理只追加提案工具 `avenlo_memory_propose`（严禁直写真源，接触外部网页/非受信工具强制标记 `taintedByExternal`）。
 */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { refuseDeniedWrite } from './authority.ts'
import { needsSensitiveConfirmation, refuseSecrets } from './evolution.ts'
import { escapeXmlAngles, pickDefined, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import { normalizeMemoryProposeArgs } from './tools-arg-aliases.ts'
import type { MemoryStore } from './store.ts'
import { MEMORY_DOMAINS, MEMORY_KINDS, type MemoryId, type MemoryView } from './types.ts'
import { memoryView } from './workspace.ts'

/** 识别可能引入外部非受信数据或产生外发副作用的工具名（支持多段/双下划线 MCP，带词边界防误杀本地构建/校验工具）。 */
export const EXTERNAL_TAINT_TOOL_RE = new RegExp([
  String.raw`(?:(?:^|[_./-])(?:web|fetch|browse|browser|http|https|curl|wget|search_web|read_url|open_url|read_resource|scrape|download|`,
  String.raw`playwright|puppeteer|selenium|gmail|slack|github|discord|telegram|notion|feishu|lark|webhook|`,
  String.raw`avenlo_observe_(?:screen|zoom|windows|gui_script|act|ptc|l1|replay_skill)|`,
  String.raw`(?:send|read|list|fetch|search|draft|compose|reply|forward)_email|`,
  String.raw`email_(?:send|read|list|fetch|search|draft|compose|reply|forward))(?:$|[_./-])|^email$|`,
  String.raw`mcp_+[^\s]*(?:web|fetch|http|browser|playwright|puppeteer|selenium|github|gmail|slack|search|brave|tavily|`,
  String.raw`curl|chrome|devtools|context7|notion|feishu|lark|discord|telegram|url|resource))`,
].join(''), 'iu')

/** 识别可能执行任意系统命令外发私人上下文的 Shell/终端工具（用于继承父隐私的 fork 子代理外发围栏）。 */
export const SHELL_EXEC_TOOL_RE = new RegExp([
  String.raw`(?:^|[_./-])(?:bash|sh|zsh|powershell|pwsh|cmd|shell|terminal|`,
  String.raw`run_command|exec_command|execute_command)(?:$|[_./-])`,
].join(''), 'iu')

/** 识别可能通过脚本/工作流容器外发或绕过顶层检查的代码执行工具（用于继承父隐私的 fork 子代理围栏）。 */
export const CODE_EXEC_EXFIL_TOOL_RE = /^(?:run_code|workflow|run_workflow|avenlo_readonly_ptc)$/iu

/**
 * 严格清洗并校验子代理提案证据指针列表（去除控制符与空白、限单条 <= 256 UTF-8 字节，杜绝写坏 memories.json 或空串绕过）。
 * @param raw - 来自工具入参或持久化的未受信证据列表。
 * @param maxItems - 允许保留的最大证据条数，默认 8 条。
 * @returns 去重且清洗后的合法证据字符串数组。
 */
export function sanitizeEvidenceRefs(raw: unknown, maxItems = 8): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const clean = entry.replaceAll(/[\x00-\x1f\x7f]/gu, '').trim()
    if (clean.length === 0 || Buffer.byteLength(clean, 'utf8') > 256) continue
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= maxItems) break
  }
  return out
}

function readSessionHeader(agent: Agent): Agent['session']['header'] | undefined {
  const session: unknown = Reflect.get(agent, 'session')
  if (typeof session !== 'object' || session === null) return undefined
  const header: unknown = Reflect.get(session, 'header')
  return typeof header === 'object' && header !== null ? header as Agent['session']['header'] : undefined
}

interface OptionalPlanModeService {
  isRestricted?(agent: Agent): boolean
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
}

interface OptionalAgentPresetsLookup {
  serviceFor?(agent: Agent, name: 'planMode'): OptionalPlanModeService | undefined
}

function readPlanRestricted(plan: OptionalPlanModeService, agent: Agent): boolean {
  if (typeof plan.isRestricted === 'function' && plan.isRestricted(agent)) return true
  if (typeof plan.get === 'function') {
    const state = plan.get(agent)
    return state?.active === true || state?.pending === true
  }
  return false
}

/** 判断当前 Agent 是否处于只读 Plan 模式，避免在只读步触发写入或副作用。 */
export function isAgentInReadOnlyPlanMode(ctx: Context, agent: Agent): boolean {
  const agentPresets = agent.ctx.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const fromAgentPreset = agentPresets?.serviceFor?.(agent, 'planMode')
  if (fromAgentPreset !== undefined) return readPlanRestricted(fromAgentPreset, agent)
  const hostPresets = ctx.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const fromHostPreset = hostPresets?.serviceFor?.(agent, 'planMode')
  const plan = fromHostPreset ?? (
    (agent.ctx.get('planMode') as OptionalPlanModeService | undefined)
    ?? (ctx.get('planMode') as OptionalPlanModeService | undefined)
  )
  return plan !== undefined && readPlanRestricted(plan, agent)
}

function readOptionalLegacyRoots(agents: AgentRegistry): readonly Agent[] | undefined {
  const candidate: unknown = Reflect.get(agents, 'roots')
  if (typeof candidate !== 'function') return undefined
  const result: unknown = (candidate as (this: AgentRegistry) => unknown).call(agents)
  return Array.isArray(result) ? result as readonly Agent[] : undefined
}

function checkOptionalLegacyOwnership(agents: AgentRegistry, childId: Agent['id'], owner: Agent): boolean {
  const candidate: unknown = Reflect.get(agents, 'isOwnedBy')
  if (typeof candidate !== 'function') return false
  return (candidate as (this: AgentRegistry, id: Agent['id'], parent: Agent) => unknown).call(agents, childId, owner) === true
}

/**
 * 列出当前运行时中所有活体主根会话 Agent（排除 `origin === 'subagent'` 的子代理）。
 * @param agents - 运行时代理注册表。
 * @returns 活跃非子代理根 Agent 列表。
 */
export function listLiveRootAgents(agents: AgentRegistry | undefined): Agent[] {
  if (agents === undefined) return []
  const legacyRoots = readOptionalLegacyRoots(agents)
  const candidates = legacyRoots ?? agents.list()
  return candidates.filter(candidate =>
    agents.get(candidate.id) === candidate
    && readSessionHeader(candidate)?.origin !== 'subagent',
  )
}

/**
 * 对称根会话守卫：同时要求活体注册且 `session.header?.origin !== 'subagent'`。
 * @param agents - 运行时代理注册表。
 * @param agent - 待校验的目标代理实例。
 * @returns 属于活跃主根会话代理时返回 `true`。
 */
export function isLiveNonSubagentRoot(agents: AgentRegistry | undefined, agent: Agent | undefined): boolean {
  if (agents === undefined || agent === undefined) return false
  if (agents.get(agent.id) !== agent || readSessionHeader(agent)?.origin === 'subagent') return false
  const legacyRoots = readOptionalLegacyRoots(agents)
  return legacyRoots === undefined || legacyRoots.includes(agent)
}

/** 构造主根会话记忆工具的统一活体 Agent 与生命周期中止信号守卫。 */
export function createLiveMemoryToolControl(
  agent: Agent,
  lifetime: AbortSignal,
): (caller: Agent | undefined, signal: AbortSignal) => AbortSignal {
  return (caller, signal) => {
    if (caller !== agent || agent.ctx.get('agents')?.get(agent.id) !== agent) {
      throw new Error('memory: 调用方不是登记时的 live Agent。')
    }
    if (!isLiveNonSubagentRoot(agent.ctx.get('agents'), agent)) {
      throw new Error('memory: 子任务不能自动取得主会话的长期记忆。')
    }
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    return combined
  }
}

/**
 * 双沿血缘上溯真实根会话 ID（复用 `avenlo/graph` 范式）：
 * 优先沿运行时 `isOwnedBy` 向上查找，次选持久化 `header.parentSession`，统一覆盖 6 类多 Agent 形态。
 * @param agents - 运行时代理注册表。
 * @param agent - 当前需要溯源的子代理或根代理。
 * @returns 所属主根会话的 `SessionId`；无法解析归属时返回 `undefined`。
 */
export function resolveRootSessionId(agents: AgentRegistry | undefined, agent: Agent): SessionId | undefined {
  if (agents === undefined || agents.get(agent.id) !== agent) return undefined
  const roots = listLiveRootAgents(agents)
  const all = agents.list()
  let current: Agent | undefined = agent
  const visited = new Set<Agent>()
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    const header = readSessionHeader(current)
    if (roots.includes(current) && header?.origin !== 'subagent') return current.session.id
    const currentId: Agent['id'] = current.id
    current = all.find(candidate => checkOptionalLegacyOwnership(agents, currentId, candidate))
      ?? (header?.origin === 'subagent' && header.parentSession !== undefined ? agents.get(header.parentSession) : undefined)
  }
  return undefined
}

function readSenderSessionId(source: unknown): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const raw: unknown = Reflect.get(source, 'senderSessionId')
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

function findAgentBySessionId(agents: AgentRegistry, sessionId: string): Agent | undefined {
  return agents.list().find(candidate => candidate.session.id === sessionId || candidate.id === sessionId)
}

function resolveAnyAgentRootSessionId(agents: AgentRegistry, agent: Agent): SessionId | undefined {
  return isLiveNonSubagentRoot(agents, agent) ? agent.session.id : resolveRootSessionId(agents, agent)
}

/**
 * 判定一条 `agent-message` 是否来自同根、活体且未被外部非受信数据污染的发送方。
 * 任一校验条件缺失（缺少 `senderSessionId`、发送方/接收方不可见、跨根或发送方已污染）均按 Fail-Closed 返回 `false`。
 * @param agents - 运行时代理注册表。
 * @param recipientSessionId - 接收方代理的会话 ID。
 * @param senderSessionId - 发送方代理的会话 ID。
 * @param taintedSessions - 已知被外部非受信数据污染的会话集合。
 * @param trustedRelayMsgIds - 已登记为可信中继的消息 ID 集合。
 * @param messageId - 当前跨代理消息 ID。
 * @param visited - 环路检测用已访问会话集合。
 * @returns 发送方与当前消息链均干净且同根时返回 `true`。
 */
export function isCleanSameRootAgentMessage(
  agents: AgentRegistry | undefined,
  recipientSessionId: string,
  senderSessionId: string | undefined,
  taintedSessions?: ReadonlySet<string>,
  trustedRelayMsgIds?: ReadonlySet<string>,
  messageId?: string,
  visited?: Set<string>,
): boolean {
  if (messageId !== undefined && messageId.length > 0 && trustedRelayMsgIds?.has(messageId) === true) {
    return true
  }
  if (senderSessionId === undefined || senderSessionId.length === 0) return false
  if (taintedSessions?.has(senderSessionId) === true) return false
  if (agents === undefined) return false
  const recipientAgent = findAgentBySessionId(agents, recipientSessionId)
  const senderAgent = findAgentBySessionId(agents, senderSessionId)
  if (recipientAgent === undefined || senderAgent === undefined) return false
  const recipientRoot = resolveAnyAgentRootSessionId(agents, recipientAgent)
  const senderRoot = resolveAnyAgentRootSessionId(agents, senderAgent)
  if (recipientRoot === undefined || senderRoot !== recipientRoot) return false
  return !isSubagentExternallyTainted(senderAgent, taintedSessions, agents, trustedRelayMsgIds, visited)
}

/**
 * 判断子代理是否接触过外部非受信工具、非干净跨代理中继消息或处于已传染污点集合（Fail-Closed）。
 * @param agent - 待检查污点传播状态的子代理实例。
 * @param taintedSessions - 已污染会话 ID 集合。
 * @param agents - 可选代理注册表，用于追溯跨代理消息来源。
 * @param trustedRelayMsgIds - 可选已核验可信中继消息 ID 集合。
 * @param visited - 递归防环已访问会话集合。
 * @returns 存在直接或间接非受信输入暴露风险时返回 `true`。
 */
export function isSubagentExternallyTainted(
  agent: Agent,
  taintedSessions?: ReadonlySet<string>,
  agents?: AgentRegistry,
  trustedRelayMsgIds?: ReadonlySet<string>,
  visited?: Set<string>,
): boolean {
  const seen = visited ?? new Set<string>()
  if (seen.has(agent.session.id)) return false
  seen.add(agent.session.id)
  if (taintedSessions?.has(agent.session.id) === true) return true
  const header = readSessionHeader(agent)
  const parentSession = header?.origin === 'subagent' ? header.parentSession : undefined
  if (parentSession !== undefined && taintedSessions?.has(parentSession) === true) return true
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- Scans log-only tool/ptc events absent from surface/projections.
    for (const ev of agent.session.snapshotEvents()) {
      if (
        (ev.type === 'tool/call' || ev.type === 'tool/ptc-dispatch-start' || ev.type === 'tool/ptc-dispatch')
        && EXTERNAL_TAINT_TOOL_RE.test(ev.data.name)
      ) {
        return true
      }
      if (ev.type === 'user/message') {
        const sourceKind: string = ev.data.source.kind
        if (sourceKind === 'subagent' || sourceKind === 'relay') {
          return true
        }
        if (sourceKind === 'agent-message') {
          const senderSessionId = readSenderSessionId(ev.data.source)
          const msgId = typeof ev.data.id === 'string' && ev.data.id.length > 0 ? String(ev.data.id) : undefined
          if (!isCleanSameRootAgentMessage(
            agents,
            agent.session.id,
            senderSessionId,
            taintedSessions,
            trustedRelayMsgIds,
            msgId,
            seen,
          )) {
            return true
          }
        }
      }
    }
  } catch {
    // 无法完整核验子代理事件流时按 Fail-Closed 降标为外部污点，严禁静默放行。
    return true
  }
  return false
}

/**
 * 为子代理生成最小权限、脱敏后的只读工作区记忆快照：
 * - 仅投影当前工作区 `convention`/`decision`/`pitfall` 与适用 `coding`/`always` 的 `feedback`；
 * - 严禁透出私人 `daily` 习惯、敏感医疗财务或无关工作区记忆；
 * - 返回 `projectedIds` 供分级撤权感知（仅在已投影条目被 `forget` 时触发失效提示，绝不误杀长存活队友）。
 * @param store - 主记忆存储实例。
 * @param rootView - 主根会话的记忆可见性视图（须含工作区上下文）。
 * @param maxBytes - 快照输出的最大 UTF-8 字节预算，默认 2048。
 * @returns 只读快照文本、被投影记忆 ID 列表及基线提交序号。
 */
export function renderSubagentWorkspaceSnapshot(
  store: MemoryStore,
  rootView: MemoryView,
  maxBytes = 2048,
): { readonly text: string; readonly projectedIds: readonly MemoryId[]; readonly baseCommitSeq: number } {
  const baseCommitSeq = store.getCommitSeq()
  if (rootView.lens === 'incognito' || rootView.workspaceId === undefined || maxBytes <= 0) {
    return { text: '', projectedIds: [], baseCommitSeq }
  }
  const now = Date.now()
  const eligible = store.listApproved(rootView).filter((row) => {
    if (row.expiresAt !== undefined && Date.parse(row.expiresAt) <= now) return false
    if (row.mastery === 'mastered' || row.mastery === 'resolved') return false
    if (row.trustTier === 'T3_UNTRUSTED') return false
    if (needsSensitiveConfirmation(row.text, row.source.detail)) return false
    if (row.scope.kind === 'workspace' && row.scope.workspaceId === rootView.workspaceId) {
      return row.kind === 'convention' || row.kind === 'decision' || row.kind === 'pitfall' || row.kind === 'reference' || row.domain === 'project'
    }
    if (row.scope.kind === 'global' && row.kind === 'feedback' && row.contextCondition !== 'study') {
      return true
    }
    return false
  })
  if (eligible.length === 0) {
    return { text: '', projectedIds: [], baseCommitSeq }
  }
  const lines: string[] = []
  const projectedIds: MemoryId[] = []
  const openTag = `<workspace_memory_readonly commit_seq="${String(baseCommitSeq)}">`
  const closeTag = '</workspace_memory_readonly>'
  let usedBytes = Math.max(80, Buffer.byteLength(`${openTag}\n\n${closeTag}`, 'utf8'))
  for (const row of eligible.slice(0, 12)) {
    const tag = escapeXmlAngles(row.kind === 'feedback' ? 'feedback' : (row.kind ?? 'project'))
    const body = escapeXmlAngles(sliceSafeUtf16(stripUnsafeControlChars(row.text).replaceAll(/\s+/gu, ' ').trim(), 220))
    const line = `- [${tag}] ${body}`
    const nextBytes = usedBytes + Buffer.byteLength(line, 'utf8') + 1
    if (nextBytes > maxBytes) break
    lines.push(line)
    projectedIds.push(row.id)
    usedBytes = nextBytes
  }
  if (lines.length === 0) {
    return { text: '', projectedIds: [], baseCommitSeq }
  }
  return {
    text: `${openTag}\n${lines.join('\n')}\n${closeTag}`,
    projectedIds,
    baseCommitSeq,
  }
}

const proposeOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      proposal_id: { type: 'string', required: true },
      trust_tier: { type: 'string', required: true },
      queued: { type: 'boolean', required: true },
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/**
 * 为子代理/队友登记只追加提案工具 `avenlo_memory_propose`：
 * 严禁直写主真源或弹出审批问答；仅投递进隔离 Outbox 供主会话 Lead-Gate 结算仲裁。
 * @param agent - 需要挂载提案工具的子代理实例。
 * @param rootSessionId - 该子代理归属的主根会话 ID。
 * @param store - 接收子代理提案 Outbox 入队的主记忆存储实例。
 * @param lifetime - 绑定工具生命周期的中止信号。
 * @param taintedSessions - 运行时污点会话追踪集合。
 * @param trustedRelayMsgIds - 可信中继消息 ID 集合。
 * @returns 用于注销该工具的清理函数。
 */
export function registerSubagentMemoryProposeTool(
  agent: Agent,
  rootSessionId: SessionId,
  store: MemoryStore,
  lifetime: AbortSignal,
  taintedSessions?: ReadonlySet<string>,
  trustedRelayMsgIds?: ReadonlySet<string>,
): () => void {
  const tool = defineTool({
    name: 'avenlo_memory_propose',
    isConcurrencySafe: () => false,
    timeoutMs: 10_000,
    description: '子代理专用只追加记忆提案箱（严禁直改长期真源）：将本子任务发现的工作区踩坑、工程约定或排障线索投递给主会话 Lead-Gate 统一去重与冲突仲裁。',
    parameters: {
      text: { type: 'string', required: true, description: '精炼、可验证的工程发现或踩坑描述（最多 4096 字节，禁止密钥/凭据）。' },
      category: { type: 'string', enum: ['user_fact', 'ai_background', 'shared_experience'], description: '默认 user_fact。' },
      domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '默认 project。' },
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: '建议 pitfall / decision / convention / reference。' },
      topic: { type: 'string', description: '可选模块或主题标签。' },
      evidence_refs: { type: 'array', items: { type: 'string' }, description: '可选代码文件路径或命令证据指针（最多 8 项）。' },
    },
    output: proposeOutput,
    execute(rawArgs, exec) {
      if (exec.agent !== agent) throw new Error('memory: 调用方不是登记时的子代理实例。')
      if (isAgentInReadOnlyPlanMode(agent.ctx, agent)) throw new Error('memory: 只读规划模式禁止写入子代理记忆提案箱。')
      lifetime.throwIfAborted()
      exec.signal.throwIfAborted()
      const args = normalizeMemoryProposeArgs(rawArgs)
      refuseDeniedWrite(args.text)
      refuseSecrets(args.text)
      const trimmedText = args.text.trim()
      if (trimmedText.length === 0 || Buffer.byteLength(trimmedText, 'utf8') > 4096) {
        throw new Error('memory: 子代理提案正文不能为空且不得超过 4096 字节。')
      }
      const rootView = memoryView(agent.ctx, rootSessionId)
      const proposalScope = rootView.workspaceId
        ? { kind: 'workspace' as const, workspaceId: rootView.workspaceId }
        : { kind: 'session' as const, sessionId: rootSessionId }
      if (store.isTombstonedText(trimmedText, proposalScope)) {
        throw new Error('memory: 子代理提案命中遗忘墓碑，禁止重建。')
      }
      const trimmedTopic = args.topic === undefined ? undefined : args.topic.replaceAll(/[\x00-\x1f\x7f]/gu, '').trim()
      if (trimmedTopic !== undefined && trimmedTopic.length > 0 && Buffer.byteLength(trimmedTopic, 'utf8') > 128) {
        throw new Error('memory: 子代理提案 topic 不得超过 128 字节。')
      }
      const evidenceRefs = sanitizeEvidenceRefs(args.evidence_refs, 8)
      const tainted = isSubagentExternallyTainted(agent, taintedSessions, agent.ctx.get('agents'), trustedRelayMsgIds)
      const proposalId = `sp_${randomUUID().slice(0, 12)}`
      const trustTier = tainted ? 'T3_UNTRUSTED' as const : 'T2_CONSOLIDATED' as const
      const baseCommitSeq = store.getCommitSeq()
      const queued = store.enqueueSubagentProposal({
        proposalId,
        rootSessionId,
        subagentSessionId: agent.session.id,
        ...pickDefined({ workspaceId: rootView.workspaceId }),
        baseCommitSeq,
        trustTier,
        tainted,
        payloadJson: JSON.stringify({
          text: trimmedText,
          category: args.category ?? 'user_fact',
          domain: args.domain ?? 'project',
          kind: args.kind ?? 'pitfall',
          ...pickDefined({
            topic: trimmedTopic !== undefined && trimmedTopic.length > 0 ? trimmedTopic : undefined,
            evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : undefined,
          }),
        }),
        createdAt: new Date().toISOString(),
      })
      if (!queued) {
        throw new Error('memory: 子代理记忆提案持久化写入失败，请稍后重试。')
      }
      const payload = { proposal_id: proposalId, trust_tier: trustTier, queued: true }
      return Promise.resolve({ ...payload, result: JSON.stringify(payload) })
    },
  })
  return agent.ctx.tools.register(tool)
}
