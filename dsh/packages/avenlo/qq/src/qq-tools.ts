/**
 * Owner-only desktop Agent tools (`avenlo_qq_list_contacts` and `avenlo_qq_send`)
 * registered statically on live root `chat`-preset desktop agents via `ctx.tools`.
 *
 * @module packages/avenlo/qq/src/qq-tools.ts
 */

import { randomUUID } from 'node:crypto'
import { recordOutboundOwnerVideoLinks } from './media-preprocess.ts'
import { MAX_MANUAL_TEXT_CHARS, type QqChatService } from './qq-chat-service.ts'
import { isRecord } from './qq-shared-utils.ts'
import { QQ_ID_RE, sliceUtf16Safe, type LoggerLike, type QqGatewayStatus } from './types.ts'
import type { CompanionSurfLedger } from './video-surf.ts'

/** Tool name for listing synced QQ friends, groups, and recent chats. */
export const QQ_LIST_CONTACTS_TOOL_NAME = 'avenlo_qq_list_contacts' as const
/** Tool name for sending an owner-authorized QQ message from desktop chat. */
export const QQ_SEND_TOOL_NAME = 'avenlo_qq_send' as const

/** Structural root agent shape checked by QQ desktop tools without hard-importing `@deepseek-ai/dsh-agent`. */
export interface StructuralDesktopAgent {
  readonly id?: string | undefined
  readonly session?: {
    readonly id?: string | undefined
    readonly header?: {
      readonly origin?: string | undefined
      readonly parentSession?: string | undefined
      readonly agentPreset?: string | undefined
    } | undefined
  } | undefined
  readonly ctx?: {
    get?(key: string): unknown
    inject?(deps: readonly string[], callback: (scope: StructuralToolScope) => unknown): { dispose?(): unknown }
  } | undefined
}

/** Structural tool execution metadata handed to `execute(args, exec)`. */
export interface StructuralToolExecContext {
  readonly agent?: StructuralDesktopAgent | undefined
  readonly signal?: AbortSignal | undefined
}

/** Registry-compatible tool definition matching `@deepseek-ai/dsh-tools` `ToolDefinition`. */
export interface QqDesktopToolDefinition {
  readonly name: string
  readonly description: string
  readonly timeoutMs?: number | undefined
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }>
  }
  readonly isConcurrencySafe?: (() => boolean) | undefined
  execute(rawArgs: unknown, exec?: StructuralToolExecContext): Promise<{ readonly result: string }>
}

interface StructuralUserQuestionsRequest {
  readonly questions: ReadonlyArray<{
    readonly id: string
    readonly header: string
    readonly multiSelect: boolean
    readonly question: string
    readonly detail: string
    readonly options: ReadonlyArray<{ readonly label: string }>
  }>
  readonly agent?: StructuralDesktopAgent | undefined
  readonly signal?: AbortSignal | undefined
}

interface StructuralUserQuestionsAnswer {
  readonly answers?: ReadonlyArray<{
    readonly id?: unknown
    readonly selected?: readonly unknown[] | undefined
  }> | undefined
}

interface StructuralUserQuestionsService {
  ask(request: StructuralUserQuestionsRequest): Promise<StructuralUserQuestionsAnswer>
}

const CONFIRM_SEND_LABEL = '确认发送' as const
const CANCEL_SEND_LABEL = '取消' as const
const CONFIRM_PREVIEW_MAX_CHARS = 300

interface StructuralToolsRegistry {
  register(definition: QqDesktopToolDefinition): () => void
}

interface StructuralAgentsRegistry {
  list(): readonly StructuralDesktopAgent[]
  roots?(): readonly StructuralDesktopAgent[]
  get?(id: string): StructuralDesktopAgent | undefined
}

interface StructuralPlanModeService {
  isRestricted?(agent: unknown): boolean
  isEnabled?(agent: unknown): boolean
  get?(agent: unknown): { readonly active?: boolean; readonly pending?: boolean } | undefined
}

interface StructuralAgentPresetsService {
  serviceFor?(agent: unknown, key: string): unknown
}

interface StructuralToolScope {
  get?(key: string): unknown
  readonly on?: unknown
  effect?(fn: () => () => void): unknown
}

interface StructuralHostToolsContext {
  get?(key: string): unknown
  inject?(deps: readonly string[], callback: (scope: StructuralToolScope) => void): unknown
  effect?(fn: () => () => void): unknown
}

/** Dependencies consumed by `createQqDesktopToolDefinitions` and `attachQqDesktopTools`. */
export interface QqDesktopToolsDeps {
  readonly chat: QqChatService
  readonly surf?: CompanionSurfLedger | undefined
  readonly getGatewayStatus: () => QqGatewayStatus
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly log?: LoggerLike | undefined
}

function isToolsRegistry(value: unknown): value is StructuralToolsRegistry {
  return isRecord(value) && typeof value.register === 'function'
}

function isAgentsRegistry(value: unknown): value is StructuralAgentsRegistry {
  return isRecord(value) && typeof value.list === 'function'
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value)
}

function listRootDesktopAgents(agents: StructuralAgentsRegistry): readonly StructuralDesktopAgent[] {
  if (typeof agents.roots === 'function') {
    const roots = agents.roots()
    if (isArrayValue(roots)) return roots
  }
  return agents.list().filter(candidate => candidate.session?.header?.origin !== 'subagent')
}

function isPlanModeRestrictedForAgent(
  plan: unknown,
  agent: StructuralDesktopAgent,
  log?: LoggerLike,
): boolean {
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
  }
  return false
}

function resolvePlanModeService(
  agent: StructuralDesktopAgent,
  hostCtx: StructuralHostToolsContext | undefined,
  log?: LoggerLike,
): unknown {
  try {
    const agentPresets = agent.ctx?.get?.('agentPresets') as StructuralAgentPresetsService | undefined
    const scopedFromAgent = agentPresets?.serviceFor?.(agent, 'planMode')
    if (scopedFromAgent !== undefined) return scopedFromAgent
    const hostPresets = hostCtx?.get?.('agentPresets') as StructuralAgentPresetsService | undefined
    const scopedFromHost = hostPresets?.serviceFor?.(agent, 'planMode')
    if (scopedFromHost !== undefined) return scopedFromHost
    const fromAgent = agent.ctx?.get?.('planMode')
    if (fromAgent !== undefined) return fromAgent
    return hostCtx?.get?.('planMode')
  } catch (err) {
    log?.warn?.(`[avenlo-qq] planMode lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

function assertNotInPlanMode(
  agent: StructuralDesktopAgent | undefined,
  hostCtx: StructuralHostToolsContext | undefined,
  toolName: string,
  log?: LoggerLike,
): void {
  if (!agent) return
  const planMode = resolvePlanModeService(agent, hostCtx, log)
  if (isPlanModeRestrictedForAgent(planMode, agent, log)) {
    throw new Error(`${toolName}: 当前处于只读计划模式（plan mode），已阻止外发或写入操作，请退出计划模式后重试。`)
  }
}

interface StructuralEventScope {
  on(event: string, listener: (payload: unknown) => void): unknown
}

function isEventScope(value: unknown): value is StructuralEventScope {
  return isRecord(value) && typeof value.on === 'function'
}

function isDisposeFn(value: unknown): value is () => unknown {
  return typeof value === 'function'
}

function subscribeScopeEvent(
  scope: unknown,
  event: string,
  listener: (payload: unknown) => void,
): (() => void) | undefined {
  if (!isEventScope(scope)) return undefined
  const unsub = scope.on(event, listener)
  return isDisposeFn(unsub) ? () => { unsub() } : undefined
}

function isDesktopAgent(value: unknown): value is StructuralDesktopAgent {
  return isRecord(value)
}

function isUserQuestionsService(value: unknown): value is StructuralUserQuestionsService {
  return isRecord(value) && typeof value.ask === 'function'
}

function resolveUserQuestionsService(
  exec: StructuralToolExecContext | undefined,
  hostCtx: StructuralHostToolsContext | undefined,
): StructuralUserQuestionsService | undefined {
  const fromAgent = exec?.agent?.ctx?.get?.('userQuestions')
  if (isUserQuestionsService(fromAgent)) return fromAgent
  const fromHost = hostCtx?.get?.('userQuestions')
  return isUserQuestionsService(fromHost) ? fromHost : undefined
}

function readErrorCode(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined
  return typeof err.code === 'string' ? err.code : undefined
}

function isLiveRootDesktopAgent(
  agents: StructuralAgentsRegistry | undefined,
  agent: StructuralDesktopAgent | undefined,
): boolean {
  if (!agent) return false
  if (agent.session?.header?.origin === 'subagent') return false
  if (agents) {
    if (!listRootDesktopAgents(agents).includes(agent)) return false
    if (agent.id && typeof agents.get === 'function' && agents.get(agent.id) !== agent) return false
  }
  return true
}

function renderResultBlock(_args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  const text = isRecord(value) && typeof value.result === 'string'
    ? value.result
    : JSON.stringify(value)
  return [{ type: 'text', text }]
}

const STRING_RESULT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { result: { type: 'string' } },
    required: ['result'],
    additionalProperties: false,
  },
  render: renderResultBlock,
} as const

function assertOwnerRootCaller(
  exec: StructuralToolExecContext | undefined,
  expectedAgent?: StructuralDesktopAgent,
  agents?: StructuralAgentsRegistry,
): void {
  const caller = exec?.agent
  if (caller?.session?.header?.origin === 'subagent') {
    throw new Error('avenlo_qq: subagents are not permitted to access owner QQ tools.')
  }
  if (expectedAgent && caller && caller !== expectedAgent) {
    throw new Error('avenlo_qq: caller agent does not match the registered owner root agent.')
  }
  if (expectedAgent && !isLiveRootDesktopAgent(agents, expectedAgent)) {
    throw new Error('avenlo_qq: calling agent is not a live root desktop agent.')
  }
  if (!expectedAgent && caller && agents && !isLiveRootDesktopAgent(agents, caller)) {
    throw new Error('avenlo_qq: calling agent is not a live root desktop agent.')
  }
}

function createInvalidArgsError(detail: string): Error {
  const err = new Error(`invalid arguments: ${detail}`)
  err.name = 'ToolArgsError'
  return err
}

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const QQ_SEND_RAW_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'target_type', 'targetType', 'target_id', 'targetId', 'text',
])
const QQ_SEND_CANONICAL_KEYS = ['target_type', 'target_id', 'text'] as const
const QQ_SEND_CANONICAL_ALLOWED_KEYS: ReadonlySet<string> = new Set(QQ_SEND_CANONICAL_KEYS)

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
  displayAllowed: readonly string[] = [...allowed],
): void {
  const forbidden = [...FORBIDDEN_PROTO_KEYS].filter(k => Object.hasOwn(raw, k))
  const extra = [
    ...forbidden,
    ...Object.keys(raw).filter(k => !FORBIDDEN_PROTO_KEYS.has(k) && raw[k] !== undefined && !allowed.has(k)),
  ]
  if (extra.length > 0) {
    const allowedList = displayAllowed.join(', ')
    throw createInvalidArgsError(
      `${toolName}: 不支持的参数：${extra.join(', ')}。仅允许传入：${allowedList}。`,
    )
  }
}

function normalizeQqSendArgs(raw: Record<string, unknown>): Record<string, unknown> {
  const hasOwnDefined = (key: string): boolean => Object.hasOwn(raw, key) && raw[key] !== undefined
  if (hasOwnDefined('target_type') && hasOwnDefined('targetType')) {
    throw createInvalidArgsError(
      `${QQ_SEND_TOOL_NAME}: 不能同时传入 target_type 与 targetType，请仅使用规范字段 target_type（"private" 或 "group"）。`,
    )
  }
  if (hasOwnDefined('target_id') && hasOwnDefined('targetId')) {
    throw createInvalidArgsError(
      `${QQ_SEND_TOOL_NAME}: 不能同时传入 target_id 与 targetId，请仅使用规范字段 target_id。`,
    )
  }
  const normalized = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (key === 'targetType') normalized.target_type = value
    else if (key === 'targetId') normalized.target_id = value
    else normalized[key] = value
  }
  return normalized
}

/**
 * Create the two owner-only desktop Agent tool definitions (`avenlo_qq_list_contacts` and `avenlo_qq_send`).
 * @param deps - Chat service, gateway status, silent latch, and disposal accessors.
 * @param guard - Optional bound root agent and agents registry for strict owner-root verification.
 * @returns Tuple of registry-ready tool definitions.
 */
export function createQqDesktopToolDefinitions(
  deps: QqDesktopToolsDeps,
  guard?: {
    readonly expectedAgent?: StructuralDesktopAgent | undefined
    readonly agents?: StructuralAgentsRegistry | undefined
    readonly hostCtx?: StructuralHostToolsContext | undefined
  },
): [QqDesktopToolDefinition, QqDesktopToolDefinition] {
  const listContactsTool: QqDesktopToolDefinition = {
    name: QQ_LIST_CONTACTS_TOOL_NAME,
    description:
      '仅用于通过已连接 QQ 收发聊天消息或查联系人；严禁用于发邮件/QQ邮箱/QQ音乐/QQ空间/查本地文件。'
      + '列出已同步的 QQ 好友、QQ 群与近期 QQ 聊天会话列表（仅主人桌面主会话可用）。'
      + '支持按关键词搜索、按 private/group 筛选，并可在网关已连接时传 sync=true 实时刷新好友和群列表。',
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选筛选关键词（按备注、昵称、群名或 QQ/群号模糊匹配）。' },
        type: { type: 'string', enum: ['all', 'private', 'group'], description: '可选类型筛选：all（默认）/ private / group。' },
        sync: { type: 'boolean', description: '为 true 时先从在线 QQ 网关同步最新好友和群列表再返回。' },
        limit: { type: 'integer', description: '最多返回的会话条数（1–100，默认 30）。' },
      },
      additionalProperties: false,
    },
    output: STRING_RESULT_OUTPUT,
    async execute(rawArgs: unknown, exec?: StructuralToolExecContext): Promise<{ readonly result: string }> {
      assertOwnerRootCaller(exec, guard?.expectedAgent, guard?.agents)
      exec?.signal?.throwIfAborted()
      if (deps.isDisposed()) {
        return { result: JSON.stringify({ ok: false, reason: 'runtime_disposed', conversations: [] }) }
      }
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        throw createInvalidArgsError(`${QQ_LIST_CONTACTS_TOOL_NAME}: 参数必须为 JSON 对象（允许字段：query, type, sync, limit）。`)
      }
      const args: Record<string, unknown> = rawArgs ?? {}
      assertAllowedKeys(args, new Set(['query', 'type', 'sync', 'limit']), QQ_LIST_CONTACTS_TOOL_NAME)
      if (args.query !== undefined && typeof args.query !== 'string') {
        throw createInvalidArgsError(`${QQ_LIST_CONTACTS_TOOL_NAME}: query 必须为字符串（按备注、昵称、群名或 QQ 号筛选）。`)
      }
      if (args.type !== undefined && args.type !== 'all' && args.type !== 'private' && args.type !== 'group') {
        throw createInvalidArgsError(`${QQ_LIST_CONTACTS_TOOL_NAME}: type 必须为 "all"、"private" 或 "group"。`)
      }
      if (args.sync !== undefined && typeof args.sync !== 'boolean') {
        throw createInvalidArgsError(`${QQ_LIST_CONTACTS_TOOL_NAME}: sync 必须为布尔值（true/false）。`)
      }
      if (
        args.limit !== undefined
        && (typeof args.limit !== 'number' || !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100)
      ) {
        throw createInvalidArgsError(`${QQ_LIST_CONTACTS_TOOL_NAME}: limit 必须为 1–100 之间的整数 (between 1 and 100)。`)
      }

      let syncNote: string | undefined
      if (args.sync === true) {
        const synced = await deps.chat.syncContacts(exec?.signal)
        exec?.signal?.throwIfAborted()
        if (!synced.ok) syncNote = synced.message
      }

      const typeFilter = args.type ?? 'all'
      const q = (args.query ?? '').trim().toLowerCase()
      const cap = Math.min(100, args.limit ?? 30)
      const filtered = deps.chat.listConversations()
        .filter((item) => {
          if (typeFilter !== 'all' && item.targetType !== typeFilter) return false
          if (!q) return true
          return item.displayName.toLowerCase().includes(q)
            || item.targetId.toLowerCase().includes(q)
            || item.scopeKey.toLowerCase().includes(q)
        })
        .slice(0, cap)

      return {
        result: JSON.stringify({
          ok: true,
          gatewayStatus: deps.getGatewayStatus(),
          silent: deps.isSilent(),
          ...(syncNote ? { syncWarning: syncNote } : {}),
          total: filtered.length,
          conversations: filtered,
        }),
      }
    },
  }

  const sendTool: QqDesktopToolDefinition = {
    name: QQ_SEND_TOOL_NAME,
    description:
      '仅用于通过已连接 QQ 收发聊天消息或查联系人；严禁用于发邮件/QQ邮箱/QQ音乐/QQ空间/查本地文件。'
      + '代表主人在桌面主会话中向指定 QQ 好友或 QQ 群发送一条消息（仅主人桌面主会话可用）。'
      + '仅主人本人与已加入 QQ 白名单的联系人/群可直接发送；其他非白名单目标会弹出人工确认卡，无确认提供方时拦截。'
      + '发送前校验网关在线、非紧急静音、未屏蔽与频控，并写入 QQ 聊天记录（可先用 avenlo_qq_list_contacts 查询目标）。',
    parameters: {
      type: 'object',
      properties: {
        target_type: { type: 'string', enum: ['private', 'group'], description: '发送目标类型：private（私聊好友）或 group（群聊）。' },
        target_id: {
          type: 'string',
          description: '目标 QQ 号或 QQ 群号（5–19 位纯数字且不能以 0 开头，或 6–64 位 [A-Za-z0-9_-] OpenID；可先调用 avenlo_qq_list_contacts 获取）。',
        },
        text: {
          type: 'string',
          description: `要发送的文本消息内容（非空，最多 ${MAX_MANUAL_TEXT_CHARS} 字；支持 [旺柴]、[狗头] 等常见 QQ 表情标签）。`,
        },
      },
      required: ['target_type', 'target_id', 'text'],
      additionalProperties: false,
    },
    output: STRING_RESULT_OUTPUT,
    async execute(rawArgs: unknown, exec?: StructuralToolExecContext): Promise<{ readonly result: string }> {
      assertOwnerRootCaller(exec, guard?.expectedAgent, guard?.agents)
      assertNotInPlanMode(exec?.agent ?? guard?.expectedAgent, guard?.hostCtx, QQ_SEND_TOOL_NAME, deps.log)
      exec?.signal?.throwIfAborted()
      if (deps.isDisposed()) {
        return { result: JSON.stringify({ ok: false, code: 'UNAVAILABLE', message: 'QQ runtime is disposed.' }) }
      }
      if (!isRecord(rawArgs)) {
        throw createInvalidArgsError(`${QQ_SEND_TOOL_NAME}: 参数必须为 JSON 对象（必填字段：target_type, target_id, text）。`)
      }
      assertAllowedKeys(rawArgs, QQ_SEND_RAW_ALLOWED_KEYS, QQ_SEND_TOOL_NAME, QQ_SEND_CANONICAL_KEYS)
      const args = normalizeQqSendArgs(rawArgs)
      assertAllowedKeys(args, QQ_SEND_CANONICAL_ALLOWED_KEYS, QQ_SEND_TOOL_NAME, QQ_SEND_CANONICAL_KEYS)
      const targetType = args.target_type
      const targetId = args.target_id
      const text = args.text
      if (targetType !== 'private' && targetType !== 'group') {
        throw createInvalidArgsError(`${QQ_SEND_TOOL_NAME}: target_type 必须为 "private"（私聊好友）或 "group"（QQ 群）。`)
      }
      if (typeof targetId !== 'string' || !targetId.trim()) {
        throw createInvalidArgsError(`${QQ_SEND_TOOL_NAME}: target_id 必须为非空 QQ 号、群号或 OpenID（可先调用 avenlo_qq_list_contacts 查询）。`)
      }
      if (typeof text !== 'string' || !text.trim()) {
        throw createInvalidArgsError(`${QQ_SEND_TOOL_NAME}: text 必须为非空字符串（最多 ${MAX_MANUAL_TEXT_CHARS} 字）。`)
      }

      const cleanTargetId = targetId.trim()
      const cleanText = text.trim()
      const fieldErrors: Record<string, string> = {}
      if (!QQ_ID_RE.test(cleanTargetId)) {
        fieldErrors.target_id = 'QQ 号或群号格式无效：需为 5–19 位纯数字（不以 0 开头）或 6–64 位 [A-Za-z0-9_-] OpenID；可先用 avenlo_qq_list_contacts 查询。'
      }
      if (cleanText.length > MAX_MANUAL_TEXT_CHARS) {
        fieldErrors.text = `消息内容过长（当前 ${cleanText.length} 字），最多允许 ${MAX_MANUAL_TEXT_CHARS} 字；请精简或分条发送。`
      }
      if (Object.keys(fieldErrors).length > 0) {
        return {
          result: JSON.stringify({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: '参数校验失败，请按 fieldErrors 中的格式提示修正后重试。',
            fieldErrors,
          }),
        }
      }

      if (deps.isSilent()) {
        return {
          result: JSON.stringify({
            ok: false,
            code: 'UNAVAILABLE',
            message: 'Panic silent is active; outbound QQ sends are blocked.',
          }),
        }
      }
      if (deps.getGatewayStatus() !== 'connected') {
        return {
          result: JSON.stringify({
            ok: false,
            code: 'UNAVAILABLE',
            message: 'QQ gateway is not connected.',
          }),
        }
      }

      const inspected = deps.chat.inspectSendTarget(targetType, cleanTargetId)
      if (inspected.scopeKey !== 'owner_main' && inspected.trustStatus === 'blocked') {
        return {
          result: JSON.stringify({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: '目标联系人或群已被屏蔽，无法发送。',
            fieldErrors: { target_id: '该联系人或群处于已屏蔽（blocked）状态，请先在 QQ 设置中解除屏蔽。' },
          }),
        }
      }

      const requiresConfirmation = inspected.scopeKey !== 'owner_main' && inspected.trustStatus !== 'allowlisted'
      if (requiresConfirmation) {
        const userQuestions = resolveUserQuestionsService(exec, guard?.hostCtx)
        if (!userQuestions) {
          return {
            result: JSON.stringify({
              ok: false,
              code: 'CONFIRMATION_REQUIRED',
              message: '目标不在 QQ 白名单中且当前环境无法弹出人工确认卡，已拦截发送；请先在「QQ → 聊天与联系」中将该联系人/群加入白名单后再试。',
            }),
          }
        }
        const id = `avenlo-qq-send:${randomUUID()}`
        const targetKindLabel = targetType === 'group' ? 'QQ 群' : 'QQ 好友'
        const targetDisplay = inspected.displayName && inspected.displayName !== cleanTargetId
          ? `${inspected.displayName}（${cleanTargetId}）`
          : cleanTargetId
        const preview = cleanText.length > CONFIRM_PREVIEW_MAX_CHARS
          ? `${sliceUtf16Safe(cleanText, CONFIRM_PREVIEW_MAX_CHARS)}…`
          : cleanText
        let askResult: StructuralUserQuestionsAnswer
        try {
          askResult = await userQuestions.ask({
            questions: [{
              id,
              header: '确认发送 QQ 消息',
              multiSelect: false,
              question: `是否向${targetKindLabel}「${targetDisplay}」发送这条 QQ 消息？`,
              detail: [
                `目标类型：${targetKindLabel}`,
                `目标对象：${targetDisplay}`,
                '当前不在 QQ 白名单中，请确认内容无误后再发送。',
                `消息预览：\n${preview}`,
              ].join('\n'),
              options: [{ label: CONFIRM_SEND_LABEL }, { label: CANCEL_SEND_LABEL }],
            }],
            ...(exec?.agent !== undefined ? { agent: exec.agent } : {}),
            ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
          })
        } catch (err) {
          exec?.signal?.throwIfAborted()
          if (readErrorCode(err) === 'ASK_CANCELLED') {
            return {
              result: JSON.stringify({
                ok: false,
                code: 'CANCELLED',
                message: '用户已取消发送 QQ 消息。',
              }),
            }
          }
          throw err
        }

        exec?.signal?.throwIfAborted()
        if (deps.isDisposed()) {
          return { result: JSON.stringify({ ok: false, code: 'UNAVAILABLE', message: 'QQ runtime is disposed.' }) }
        }
        const answers = isRecord(askResult) && Array.isArray(askResult.answers) ? askResult.answers : []
        const singleAnswer = answers.length === 1 && isRecord(answers[0]) ? answers[0] : undefined
        const selected = singleAnswer && Array.isArray(singleAnswer.selected) ? singleAnswer.selected : []
        const isConfirmed = singleAnswer !== undefined
          && singleAnswer.id === id
          && selected.length === 1
          && selected[0] === CONFIRM_SEND_LABEL
        if (!isConfirmed) {
          return {
            result: JSON.stringify({
              ok: false,
              code: 'CANCELLED',
              message: '未获得用户明确确认，已取消发送 QQ 消息。',
            }),
          }
        }
        const rechecked = deps.chat.inspectSendTarget(targetType, cleanTargetId)
        if (rechecked.scopeKey !== 'owner_main' && rechecked.trustStatus === 'blocked') {
          return {
            result: JSON.stringify({
              ok: false,
              code: 'VALIDATION_ERROR',
              message: '目标联系人或群已被屏蔽，无法发送。',
              fieldErrors: { target_id: '该联系人或群处于已屏蔽（blocked）状态，请先在 QQ 设置中解除屏蔽。' },
            }),
          }
        }
      }

      exec?.signal?.throwIfAborted()
      const res = await deps.chat.sendManualMessage({
        targetType,
        targetId: cleanTargetId,
        text: cleanText,
        enforceRateLimit: true,
        signal: exec?.signal,
      })
      if (res.ok && res.value.scopeKey === 'owner_main') {
        recordOutboundOwnerVideoLinks(deps.surf, cleanText, res.value.sentAt, deps.log)
      }
      return { result: JSON.stringify(res) }
    },
  }

  return [listContactsTool, sendTool]
}

function registerToolPairOnAgent(
  agent: StructuralDesktopAgent,
  agents: StructuralAgentsRegistry | undefined,
  deps: QqDesktopToolsDeps,
  hostCtx?: StructuralHostToolsContext,
): () => void {
  const rawTools = agent.ctx?.get?.('tools')
  if (!isToolsRegistry(rawTools)) return () => {}
  const definitions = createQqDesktopToolDefinitions(deps, { expectedAgent: agent, agents, hostCtx })
  const disposers: Array<() => void> = []
  for (const def of definitions) {
    try {
      disposers.push(rawTools.register(def))
    } catch (err) {
      deps.log?.warn?.(`[avenlo-qq] failed to register desktop tool ${def.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] tool dispose warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

function isQqDesktopToolsEnabledPreset(agentPreset: string | undefined): boolean {
  return agentPreset === 'chat' || agentPreset === 'super-agent'
}

/**
 * Mount `avenlo_qq_list_contacts` and `avenlo_qq_send` synchronously onto live root `chat` / `super-agent`
 * desktop agents on `ctx` (zero QQ tools in `standard` / `minimal` / other presets or subagents, zero global fallback).
 * Returns an idempotent disposer that unregisters all installed tools.
 * @param ctx - Host Cordis context exposing `inject(['agents', 'tools'], ...)`.
 * @param deps - QQ chat service and runtime status accessors.
 * @returns Cleanup function removing all tool registrations.
 */
export function attachQqDesktopTools(ctx: StructuralHostToolsContext, deps: QqDesktopToolsDeps): () => void {
  const disposers = new Set<() => void>()
  let disposed = false

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents', 'tools'], (scope) => {
      if (disposed) return
      const rawAgents = scope.get?.('agents')
      if (!isAgentsRegistry(rawAgents)) return
      const byAgent = new Map<StructuralDesktopAgent, () => void>()

      const install = (candidate: unknown): void => {
        if (disposed || !isDesktopAgent(candidate) || byAgent.has(candidate)) return
        if (!isLiveRootDesktopAgent(rawAgents, candidate)) return
        if (!isQqDesktopToolsEnabledPreset(candidate.session?.header?.agentPreset)) return
        const undo = registerToolPairOnAgent(candidate, rawAgents, deps, ctx)
        byAgent.set(candidate, undo)
      }
      const uninstall = (candidate: unknown): void => {
        if (!isDesktopAgent(candidate)) return
        const undo = byAgent.get(candidate)
        if (!undo) return
        byAgent.delete(candidate)
        undo()
      }

      const offCreated = subscribeScopeEvent(scope, 'agent/created', (payload) => {
        if (isRecord(payload)) install(payload.agent)
      })
      const offDisposed = subscribeScopeEvent(scope, 'agent/disposed', (payload) => {
        if (isRecord(payload)) uninstall(payload.agent)
      })
      for (const existing of rawAgents.list()) install(existing)

      const cleanupScope = (): void => {
        offCreated?.()
        offDisposed?.()
        for (const undo of byAgent.values()) undo()
        byAgent.clear()
      }
      disposers.add(cleanupScope)
      scope.effect?.(() => () => {
        disposers.delete(cleanupScope)
        cleanupScope()
      })
    })
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const undo of [...disposers]) undo()
    disposers.clear()
  }
}
