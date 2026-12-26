/** Pure prospective-memory data types shared between Host and Client (zero Node imports). */

/** 前瞻触发条件类型。 */
export type ProspectiveTriggerType =
  | 'topic_mention'
  | 'workspace_enter'
  | 'app_context'
  | 'time_window'
  | 'before_action'

/** 触发频次语义。 */
export type ProspectiveCadence = 'once' | 'recurring' | 'until_resolved'

/** 前瞻触发器生命周期状态。 */
export type ProspectiveStatus = 'armed' | 'fired' | 'resolved' | 'snoozed'

/** 持久化的前瞻性记忆触发器。 */
export interface ProspectiveTrigger {
  readonly id: string
  readonly triggerType: ProspectiveTriggerType
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence: ProspectiveCadence
  readonly status: ProspectiveStatus
  readonly cooldownMs: number
  readonly workspaceId?: string
  readonly snoozeUntil?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastFiredAt?: string
  readonly fireCount: number
  readonly resolvedAt?: string
  readonly sourceText?: string
  /** 可选创建该触发器时的回合标识，防止同轮立刻自触发耗尽 `once`。 */
  readonly createdTurnId?: string
  /** 可选规范化创建原句指纹，确保同源语句不会当轮自匹配。 */
  readonly sourceMessageKey?: string
  /** 可选语音/输入起算时间戳（毫秒），用于因果水位线防迟到僵尸复活。 */
  readonly utteranceStartedAt?: number
  /** 当该创建请求命中 `commitment_tombstones` 因果水位线被静默拦截时为 `true`。 */
  readonly droppedByTombstone?: boolean
}

/** 创建前瞻性记忆触发器时的输入。 */
export interface CreateProspectiveTriggerInput {
  readonly triggerType: ProspectiveTriggerType
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence?: ProspectiveCadence
  readonly cooldownMs?: number
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly source?: string
  readonly sourceText?: string
  readonly createdTurnId?: string
  readonly sourceMessageKey?: string
  readonly utteranceStartedAt?: number | string
  readonly createdAt?: string
}

/** 每轮匹配前瞻触发器时提供的实时上下文。 */
export interface ProspectiveMatchContext {
  readonly userText: string
  readonly workspaceId?: string
  readonly workspaceName?: string
  readonly previousWorkspaceId?: string
  readonly sessionId?: string
  readonly activeApp?: string
  readonly actionHint?: string
  readonly nowIso?: string
  /** 可选当前回合标识，防止同轮多步工具调用连环重复触发 `recurring`。 */
  readonly turnId?: string
}
