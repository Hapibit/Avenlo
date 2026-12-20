/**
 * 神经科学前瞻性记忆引擎（Prospective Memory Engine）。
 * 支持“记得在未来恰当语境发生时去做某事”（如“下次我提到写周报时提醒我加上性能指标”），
 * 零模型 <2ms 匹配话题提及、工作区进入、应用上下文、时间窗与动作前触发器。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { refuseDeniedWrite } from './authority.ts'
import { refuseSecrets } from './evolution.ts'
import { isPlainRecord, lockOptions, pickDefined, touchLruMap, writeTextAtomic } from './internal-helpers.ts'

/** 前瞻触发条件类型。 */
export type ProspectiveTriggerType =
  | 'topic_mention'
  | 'workspace_enter'
  | 'app_context'
  | 'time_window'
  | 'before_action'

/** 触发频次语义。 */
export type ProspectiveCadence = 'once' | 'recurring' | 'until_resolved'

const VALID_PROSPECTIVE_TRIGGER_TYPES: ReadonlySet<string> = new Set([
  'topic_mention', 'workspace_enter', 'app_context', 'time_window', 'before_action',
])
const VALID_PROSPECTIVE_CADENCES: ReadonlySet<string> = new Set(['once', 'recurring', 'until_resolved'])
const MAX_ACTIVE_PROSPECTIVE_TRIGGERS = 128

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
}

/** 创建前瞻性记忆触发器时的输入。 */
export interface CreateProspectiveTriggerInput {
  readonly triggerType: ProspectiveTriggerType
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence?: ProspectiveCadence
  readonly cooldownMs?: number
  readonly workspaceId?: string
  readonly sourceText?: string
  readonly createdTurnId?: string
  readonly sourceMessageKey?: string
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

/** 规范化前瞻触发来源消息文本，用于同源语句去重。 */
export function normalizeProspectiveSourceKey(text: string): string | undefined {
  const cleaned = text.normalize('NFKC').trim().toLowerCase().replace(/[，。！？、；：,.!?;:\s]+$/u, '').slice(0, 240)
  return cleaned.length > 0 ? cleaned : undefined
}

/** 反复提醒类型默认的最小冷却窗口（毫秒）。 */
export const DEFAULT_RECURRING_COOLDOWN_MS = 60_000

/** 命中前瞻触发器后的匹配明细。 */
export interface ProspectiveTriggerMatch {
  readonly trigger: ProspectiveTrigger
  readonly score: number
  readonly matchedReason: string
}

/** 从自然语言识别出的前瞻意图草稿。 */
export interface DetectedProspectiveIntent {
  readonly triggerType: ProspectiveTriggerType
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence: ProspectiveCadence
}

const PROSPECTIVE_FILENAME = 'prospective.json'

const ZH_ONCE_RE = new RegExp([
  String.raw`^(?:下次|下回|下一次)(?:我|咱们|我们)?(?:聊到|提到|说到|打开|进入|准备|写|做)?\s*(.+?)\s*`,
  String.raw`(?:的时候|时|之前|前)?[,，:：\s]*(?:(?:记得|别忘了|先)\s*)?(?:提醒我|帮我|记得|别忘了)(.+)$`,
].join(''), 'u')
const ZH_RECUR_RE = new RegExp([
  String.raw`^(?:以后|往后|今后)(?:每次|只要|当我|每当)(?:我|咱们|我们)?(?:聊到|提到|说到|打开|进入|准备|写|做)?\s*(.+?)\s*`,
  String.raw`(?:的时候|时|之前|前)?[,，:：\s]*(?:(?:记得|别忘了|先)\s*)?(?:提醒我|帮我|记得|别忘了)(.+)$`,
].join(''), 'u')
const EN_PROSPECTIVE_RE = new RegExp([
  String.raw`^(?:(next time|whenever)\s+)(?:i\s+)?`,
  String.raw`(mention|talk about|discuss|open|enter|work on|write|run|deploy)?\s*(.+?)`,
  String.raw`[,:\s]+(?:please\s+)?(?:remind me to|remember to|don't forget to|always)\s+(.+)$`,
].join(''), 'iu')

function sanitizeLine(raw: string, maxLen: number): string {
  return raw.replace(/\s+/gu, ' ').trim().replace(/^[「"“'`]+|[」"”'`。.!?！]+$/gu, '').slice(0, maxLen)
}

function sanitizeActionPrompt(raw: string): string {
  return sanitizeLine(raw.replace(/^(?:记得|别忘了|先|提醒我|帮我)+\s*/u, ''), 240)
}

function inferTriggerTypeFromPhrase(rawText: string, condition: string): ProspectiveTriggerType {
  if (/工作区|workspace|进入|enter/iu.test(rawText) && !/app|应用/iu.test(rawText)) return 'workspace_enter'
  if (/打开|使用应用|active app|open\s+/iu.test(rawText) && /^[a-z0-9\s._-]{2,32}$/iu.test(condition)) return 'app_context'
  if (/之前|前|准备|发布|上线|提交|deploy|commit|release|push/iu.test(rawText)) return 'before_action'
  return 'topic_mention'
}

/**
 * 零模型（0-LLM）从用户输入识别前瞻性意图（“下次...时提醒我...”）。
 * 若含凭据特征或语义过短则返回 `undefined`（绝不向普通对话抛异常）。
 */
export function detectProspectiveIntent(userText: string): DetectedProspectiveIntent | undefined {
  const trimmed = userText.trim()
  if (trimmed.length < 6 || trimmed.length > 400) return undefined
  try {
    refuseSecrets(trimmed)
    refuseDeniedWrite(trimmed)
  } catch (error: unknown) {
    if (error instanceof Error) return undefined
  }

  const zhOnce = ZH_ONCE_RE.exec(trimmed)
  if (zhOnce?.[1] && zhOnce[2]) {
    const condition = sanitizeLine(zhOnce[1], 120)
    const actionPrompt = sanitizeActionPrompt(zhOnce[2])
    if (condition.length >= 2 && actionPrompt.length >= 2) {
      return { triggerType: inferTriggerTypeFromPhrase(trimmed, condition), condition, actionPrompt, cadence: 'once' }
    }
  }

  const zhRecur = ZH_RECUR_RE.exec(trimmed)
  if (zhRecur?.[1] && zhRecur[2]) {
    const condition = sanitizeLine(zhRecur[1], 120)
    const actionPrompt = sanitizeActionPrompt(zhRecur[2])
    if (condition.length >= 2 && actionPrompt.length >= 2) {
      return { triggerType: inferTriggerTypeFromPhrase(trimmed, condition), condition, actionPrompt, cadence: 'recurring' }
    }
  }

  const enMatch = EN_PROSPECTIVE_RE.exec(trimmed)
  if (enMatch?.[3] && enMatch[4]) {
    const quantifier = enMatch[1]?.toLowerCase() ?? ''
    const verb = enMatch[2]?.toLowerCase() ?? ''
    const condition = sanitizeLine(enMatch[3], 120)
    const actionPrompt = sanitizeLine(enMatch[4], 240)
    if (condition.length >= 2 && actionPrompt.length >= 2) {
      let triggerType: ProspectiveTriggerType = 'topic_mention'
      if (verb === 'enter' || /workspace/iu.test(condition)) triggerType = 'workspace_enter'
      else if (verb === 'open') triggerType = 'app_context'
      else if (verb === 'run' || verb === 'deploy') triggerType = 'before_action'
      return { triggerType, condition, actionPrompt, cadence: quantifier === 'whenever' ? 'recurring' : 'once' }
    }
  }
  return undefined
}

function splitAliases(condition: string): string[] {
  return condition
    .split(/[|｜,，、]+/u)
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0)
}

function matchesTimeWindow(condition: string, nowMs: number): boolean {
  const parts = condition.split('..').map(s => s.trim())
  if (parts.length === 2 && parts[0] && parts[1]) {
    const startIsoMs = Date.parse(parts[0])
    const endIsoMs = Date.parse(parts[1])
    if (Number.isFinite(startIsoMs) && Number.isFinite(endIsoMs)) {
      return nowMs >= startIsoMs && nowMs <= endIsoMs
    }
    const hhmm = /^(\d{1,2}):(\d{2})$/u
    const sMatch = hhmm.exec(parts[0])
    const eMatch = hhmm.exec(parts[1])
    if (sMatch && eMatch) {
      const nowDate = new Date(nowMs)
      const curMin = nowDate.getHours() * 60 + nowDate.getMinutes()
      const startMin = Number(sMatch[1]) * 60 + Number(sMatch[2])
      const endMin = Number(eMatch[1]) * 60 + Number(eMatch[2])
      return startMin <= endMin ? curMin >= startMin && curMin <= endMin : curMin >= startMin || curMin <= endMin
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/u.test(condition.trim())) {
    const d = new Date(nowMs)
    const localDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    return localDate === condition.trim()
  }
  return false
}

/** 确定性（<2ms）评估哪些已武装的前瞻触发器应在当前轮次唤醒。 */
export function matchProspectiveTriggers(
  triggers: readonly ProspectiveTrigger[],
  context: ProspectiveMatchContext,
): ProspectiveTriggerMatch[] {
  const nowMs = context.nowIso ? Date.parse(context.nowIso) : Date.now()
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const lowerText = context.userText.toLowerCase()
  const lowerApp = context.activeApp?.trim().toLowerCase() ?? ''
  const lowerWs = context.workspaceId?.trim().toLowerCase() ?? ''
  const lowerWsName = context.workspaceName?.trim().toLowerCase() ?? ''
  const lowerPrevWs = context.previousWorkspaceId?.trim().toLowerCase()
  const ctxSourceKey = normalizeProspectiveSourceKey(context.userText)
  const lowerAction = (context.actionHint ?? context.userText).toLowerCase()
  const matches: ProspectiveTriggerMatch[] = []

  for (const trigger of triggers) {
    if (trigger.status === 'resolved') continue
    if (trigger.cadence === 'once' && trigger.fireCount > 0) continue
    if (context.turnId !== undefined && trigger.createdTurnId !== undefined && trigger.createdTurnId === context.turnId) {
      continue
    }
    if (
      trigger.sourceMessageKey !== undefined
      && ctxSourceKey !== undefined
      && trigger.sourceMessageKey === ctxSourceKey
    ) {
      continue
    }
    if (trigger.status === 'snoozed' && trigger.snoozeUntil) {
      const snoozeMs = Date.parse(trigger.snoozeUntil)
      if (Number.isFinite(snoozeMs) && safeNowMs < snoozeMs) continue
    }
    const effectiveCooldownMs = trigger.cooldownMs > 0
      ? trigger.cooldownMs
      : ((trigger.cadence === 'recurring' || trigger.cadence === 'until_resolved') ? DEFAULT_RECURRING_COOLDOWN_MS : 0)
    if (effectiveCooldownMs > 0 && trigger.lastFiredAt) {
      const lastMs = Date.parse(trigger.lastFiredAt)
      if (Number.isFinite(lastMs) && safeNowMs - lastMs < effectiveCooldownMs) continue
    }
    if (
      trigger.workspaceId !== undefined
      && trigger.triggerType !== 'workspace_enter'
      && trigger.workspaceId !== context.workspaceId
    ) {
      continue
    }

    const aliases = splitAliases(trigger.condition)
    switch (trigger.triggerType) {
      case 'topic_mention': {
        const hit = aliases.find(alias => alias.length >= 2 && lowerText.includes(alias))
        if (hit !== undefined) matches.push({ trigger, score: 0.95, matchedReason: `命中话题词「${hit}」` })
        break
      }
      case 'workspace_enter': {
        if (lowerWs.length === 0) break
        if (lowerPrevWs !== undefined && lowerPrevWs === lowerWs) break
        const wsCandidates = lowerWsName.length > 0 ? [lowerWs, lowerWsName] : [lowerWs]
        const isGeneric = trigger.condition === '*' || trigger.condition === 'workspace'
          || trigger.condition === '这个工作区' || trigger.condition === '当前工作区'
        const wildcardMatch = isGeneric && (trigger.workspaceId === undefined || trigger.workspaceId.toLowerCase() === lowerWs)
        const hit = wildcardMatch
          ? (context.workspaceName ?? trigger.workspaceId ?? context.workspaceId)
          : aliases.find(alias => wsCandidates.some(candidate =>
            candidate === alias || candidate.endsWith(`/${alias}`) || candidate.endsWith(`\\${alias}`) || candidate.includes(alias),
          ))
        if (hit !== undefined) matches.push({ trigger, score: 0.92, matchedReason: `进入匹配工作区「${hit}」` })
        break
      }
      case 'app_context': {
        if (lowerApp.length === 0) break
        const hit = aliases.find(alias => lowerApp === alias || lowerApp.includes(alias))
        if (hit !== undefined) matches.push({ trigger, score: 0.9, matchedReason: `命中当前应用「${context.activeApp}」` })
        break
      }
      case 'time_window': {
        if (matchesTimeWindow(trigger.condition, safeNowMs)) {
          matches.push({ trigger, score: 0.88, matchedReason: `处于约定时间窗「${trigger.condition}」` })
        }
        break
      }
      case 'before_action': {
        const hit = aliases.find(alias => alias.length >= 2 && lowerAction.includes(alias))
        if (hit !== undefined) matches.push({ trigger, score: 0.94, matchedReason: `命中动作前检查「${hit}」` })
        break
      }
    }
  }

  matches.sort((a, b) => b.score - a.score || a.trigger.createdAt.localeCompare(b.trigger.createdAt))
  return matches
}

/** 将命中的前瞻触发器渲染为注入对话的 `<prospective_reminder>` 块。 */
export function formatProspectiveReminderBlock(matches: readonly ProspectiveTriggerMatch[]): string {
  if (matches.length === 0) return ''
  const lines = matches.map((m, idx) => (
    `${idx + 1}. [${m.trigger.triggerType}/${m.trigger.cadence}] 触发原因：${m.matchedReason} -> 请主动提醒/执行：${m.trigger.actionPrompt}`
  ))
  return `<prospective_reminder>\n以下前瞻性约定已在当前时刻触发，请在回应中自然履行提醒：\n${lines.join('\n')}\n</prospective_reminder>`
}

interface ProspectiveDocument {
  readonly version: 1
  readonly triggers: ProspectiveTrigger[]
}

const VALID_TRIGGER_TYPES = new Set<string>(['topic_mention', 'workspace_enter', 'app_context', 'time_window', 'before_action'])
const VALID_CADENCES = new Set<string>(['once', 'recurring', 'until_resolved'])
const VALID_STATUSES = new Set<string>(['armed', 'fired', 'resolved', 'snoozed'])

function parseTriggerItem(raw: unknown): ProspectiveTrigger | undefined {
  if (!isPlainRecord(raw)) return undefined
  const id: unknown = raw.id
  const triggerType: unknown = raw.triggerType
  const condition: unknown = raw.condition
  const actionPrompt: unknown = raw.actionPrompt
  const cadence: unknown = raw.cadence
  const status: unknown = raw.status
  const cooldownMs: unknown = raw.cooldownMs
  const createdAt: unknown = raw.createdAt
  const updatedAt: unknown = raw.updatedAt
  const fireCount: unknown = raw.fireCount
  if (
    typeof id !== 'string' || typeof condition !== 'string' || typeof actionPrompt !== 'string'
    || typeof triggerType !== 'string' || !VALID_TRIGGER_TYPES.has(triggerType)
    || typeof cadence !== 'string' || !VALID_CADENCES.has(cadence)
    || typeof status !== 'string' || !VALID_STATUSES.has(status)
    || typeof createdAt !== 'string' || typeof updatedAt !== 'string'
  ) {
    return undefined
  }
  const workspaceId: unknown = raw.workspaceId
  const snoozeUntil: unknown = raw.snoozeUntil
  const lastFiredAt: unknown = raw.lastFiredAt
  const resolvedAt: unknown = raw.resolvedAt
  const sourceText: unknown = raw.sourceText
  const createdTurnId: unknown = raw.createdTurnId
  const sourceMessageKey: unknown = raw.sourceMessageKey
  return {
    id,
    triggerType: triggerType as ProspectiveTriggerType,
    condition,
    actionPrompt,
    cadence: cadence as ProspectiveCadence,
    status: status as ProspectiveStatus,
    cooldownMs: typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) ? cooldownMs : 0,
    createdAt,
    updatedAt,
    fireCount: typeof fireCount === 'number' && Number.isFinite(fireCount) ? fireCount : 0,
    ...pickDefined({
      workspaceId: typeof workspaceId === 'string' ? workspaceId : undefined,
      snoozeUntil: typeof snoozeUntil === 'string' ? snoozeUntil : undefined,
      lastFiredAt: typeof lastFiredAt === 'string' ? lastFiredAt : undefined,
      resolvedAt: typeof resolvedAt === 'string' ? resolvedAt : undefined,
      sourceText: typeof sourceText === 'string' ? sourceText : undefined,
      createdTurnId: typeof createdTurnId === 'string' ? createdTurnId : undefined,
      sourceMessageKey: typeof sourceMessageKey === 'string' ? sourceMessageKey : undefined,
    }),
  }
}

/** 原子持久化的前瞻性记忆触发器存储（空状态零落盘，带文件锁与同轮去重）。 */
export class ProspectiveMemoryStore {
  readonly filePath: string
  private cache: ProspectiveTrigger[] | undefined
  private diskMtimeMs = -1
  private diskSize = -1
  private dirReady = false
  private readonly lastFiredTurnById = new Map<string, string>()
  private readonly lastWorkspaceBySession = new Map<string, string>()
  private readonly onMutated?: (() => void) | undefined

  constructor(dirOrFilePath: string, options: { readonly onMutated?: () => void } = {}) {
    this.filePath = dirOrFilePath.endsWith('.json') ? resolve(dirOrFilePath) : resolve(join(dirOrFilePath, PROSPECTIVE_FILENAME))
    this.onMutated = options.onMutated
  }

  private async withLockedTriggers<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.dirReady) {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
      this.dirReady = true
    }
    return withFileLock(this.filePath, async () => {
      if (this.cache !== undefined && this.diskMtimeMs >= 0) {
        try {
          const st = statSync(this.filePath)
          if (st.mtimeMs !== this.diskMtimeMs || st.size !== this.diskSize) this.invalidateCache()
        } catch (statErr: unknown) {
          void statErr
          this.invalidateCache()
        }
      }
      return fn()
    }, lockOptions())
  }

  list(filter?: { readonly status?: ProspectiveStatus; readonly workspaceId?: string }): ProspectiveTrigger[] {
    const items = this.load()
    if (!filter) return [...items]
    return items.filter((item) => {
      if (filter.status !== undefined && item.status !== filter.status) return false
      if (filter.workspaceId !== undefined && item.workspaceId !== undefined && item.workspaceId !== filter.workspaceId) return false
      return true
    })
  }

  async add(input: CreateProspectiveTriggerInput): Promise<ProspectiveTrigger> {
    if (!VALID_PROSPECTIVE_TRIGGER_TYPES.has(input.triggerType)) {
      throw new Error('memory: 非法的前瞻触发器类型。')
    }
    const condition = sanitizeLine(input.condition, 140)
    const actionPrompt = sanitizeLine(input.actionPrompt, 280)
    if (condition.length === 0 || actionPrompt.length === 0) {
      throw new Error('memory: 前瞻触发条件与提醒动作不能为空。')
    }
    refuseSecrets(`${condition} ${actionPrompt}`)
    refuseDeniedWrite(`${condition} ${actionPrompt}`)
    if (input.sourceText !== undefined) {
      refuseSecrets(input.sourceText)
      refuseDeniedWrite(input.sourceText)
    }
    const cadence = input.cadence ?? 'once'
    if (!VALID_PROSPECTIVE_CADENCES.has(cadence)) {
      throw new Error('memory: 非法的前瞻触发器频次类型。')
    }
    const resolvedCooldownMs = input.cooldownMs !== undefined
      ? Math.max(0, input.cooldownMs)
      : ((cadence === 'recurring' || cadence === 'until_resolved') ? DEFAULT_RECURRING_COOLDOWN_MS : 0)

    const added = await this.withLockedTriggers(async () => {
      const current = [...this.load()]
      const nowIso = new Date().toISOString()
      const duplicate = current.find(item => (
        item.status !== 'resolved'
        && item.triggerType === input.triggerType
        && item.condition.toLowerCase() === condition.toLowerCase()
        && item.actionPrompt.toLowerCase() === actionPrompt.toLowerCase()
        && item.workspaceId === input.workspaceId
      ))
      if (duplicate !== undefined) return { trigger: duplicate, mutated: false }
      const activeCount = current.filter(item => item.status !== 'resolved').length
      if (activeCount >= MAX_ACTIVE_PROSPECTIVE_TRIGGERS) {
        throw new Error('memory: 前瞻触发器数量已达上限。')
      }

      const sourceMessageKey = input.sourceMessageKey ?? (input.sourceText ? normalizeProspectiveSourceKey(input.sourceText) : undefined)
      const trigger: ProspectiveTrigger = {
        id: `pm_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
        triggerType: input.triggerType,
        condition,
        actionPrompt,
        cadence,
        status: 'armed',
        cooldownMs: resolvedCooldownMs,
        createdAt: nowIso,
        updatedAt: nowIso,
        fireCount: 0,
        ...pickDefined({
          workspaceId: input.workspaceId,
          sourceText: input.sourceText ? sanitizeLine(input.sourceText, 240) : undefined,
          createdTurnId: input.createdTurnId,
          sourceMessageKey,
        }),
      }
      current.push(trigger)
      await this.saveUnlocked(current)
      return { trigger, mutated: true }
    })
    if (added.mutated) this.onMutated?.()
    return added.trigger
  }

  /** 匹配当前轮次上下文并持久化触发计数与 `once` 自动解除武装状态；无命中时不写盘。 */
  async matchAndMarkFired(context: ProspectiveMatchContext): Promise<ProspectiveTriggerMatch[]> {
    const cachedSnapshot = this.load()
    const previousWorkspaceId = context.previousWorkspaceId
      ?? (context.sessionId !== undefined ? this.lastWorkspaceBySession.get(context.sessionId) : undefined)
    const effectiveContext: ProspectiveMatchContext = previousWorkspaceId === undefined
      ? context
      : { ...context, previousWorkspaceId }
    const updateWorkspaceEdge = (): void => {
      if (context.sessionId !== undefined && context.workspaceId !== undefined) {
        touchLruMap(this.lastWorkspaceBySession, context.sessionId, context.workspaceId, 256)
      }
    }
    if (cachedSnapshot.length === 0) {
      updateWorkspaceEdge()
      return []
    }
    const precheck = matchProspectiveTriggers(cachedSnapshot, effectiveContext).filter(m =>
      effectiveContext.turnId === undefined || this.lastFiredTurnById.get(m.trigger.id) !== effectiveContext.turnId,
    )
    if (precheck.length === 0) {
      updateWorkspaceEdge()
      return []
    }

    const outMatches = await this.withLockedTriggers(async () => {
      const current = [...this.load()]
      if (current.length === 0) return []
      const matches = matchProspectiveTriggers(current, effectiveContext).filter(m =>
        effectiveContext.turnId === undefined || this.lastFiredTurnById.get(m.trigger.id) !== effectiveContext.turnId,
      )
      if (matches.length === 0) return []

      const nowIso = effectiveContext.nowIso ?? new Date().toISOString()
      const firedIds = new Set(matches.map(m => m.trigger.id))
      const nextList: ProspectiveTrigger[] = current.map((item) => {
        if (!firedIds.has(item.id)) return item
        if (effectiveContext.turnId !== undefined) this.lastFiredTurnById.set(item.id, effectiveContext.turnId)
        const nextCount = item.fireCount + 1
        const nextStatus: ProspectiveStatus = item.cadence === 'once' ? 'fired' : 'armed'
        return {
          id: item.id,
          triggerType: item.triggerType,
          condition: item.condition,
          actionPrompt: item.actionPrompt,
          cadence: item.cadence,
          status: nextStatus,
          cooldownMs: item.cooldownMs,
          createdAt: item.createdAt,
          updatedAt: nowIso,
          fireCount: nextCount,
          lastFiredAt: nowIso,
          ...pickDefined({
            workspaceId: item.workspaceId,
            resolvedAt: item.resolvedAt,
            sourceText: item.sourceText,
            createdTurnId: item.createdTurnId,
            sourceMessageKey: item.sourceMessageKey,
          }),
        }
      })
      await this.saveUnlocked(nextList)
      return matches.map((m) => {
        const updated = nextList.find(item => item.id === m.trigger.id)
        return updated ? { ...m, trigger: updated } : m
      })
    })
    updateWorkspaceEdge()
    if (outMatches.length > 0) this.onMutated?.()
    return outMatches
  }

  async resolve(id: string): Promise<ProspectiveTrigger | undefined> {
    if (!existsSync(this.filePath) && (this.cache?.length ?? 0) === 0) return undefined
    const updated = await this.withLockedTriggers(async () => {
      const current = [...this.load()]
      const idx = current.findIndex(item => item.id === id)
      if (idx < 0) return undefined
      const nowIso = new Date().toISOString()
      const target = current[idx]
      if (target === undefined) return undefined
      const next: ProspectiveTrigger = { ...target, status: 'resolved', resolvedAt: nowIso, updatedAt: nowIso }
      current[idx] = next
      await this.saveUnlocked(current)
      return next
    })
    if (updated !== undefined) this.onMutated?.()
    return updated
  }

  async snooze(id: string, snoozeUntil: string): Promise<ProspectiveTrigger | undefined> {
    const parsedMs = Date.parse(snoozeUntil)
    if (!Number.isFinite(parsedMs)) throw new Error('memory: snoozeUntil 必须为有效时间戳。')
    const normalizedUntil = new Date(parsedMs).toISOString()
    if (!existsSync(this.filePath) && (this.cache?.length ?? 0) === 0) return undefined
    const updated = await this.withLockedTriggers(async () => {
      const current = [...this.load()]
      const idx = current.findIndex(item => item.id === id)
      if (idx < 0) return undefined
      const target = current[idx]
      if (target === undefined) return undefined
      const next: ProspectiveTrigger = { ...target, status: 'snoozed', snoozeUntil: normalizedUntil, updatedAt: new Date().toISOString() }
      current[idx] = next
      await this.saveUnlocked(current)
      return next
    })
    if (updated !== undefined) this.onMutated?.()
    return updated
  }

  async remove(id: string): Promise<boolean> {
    if (!existsSync(this.filePath) && (this.cache?.length ?? 0) === 0) return false
    const removed = await this.withLockedTriggers(async () => {
      const current = [...this.load()]
      const next = current.filter(item => item.id !== id)
      if (next.length === current.length) return false
      await this.saveUnlocked(next)
      this.lastFiredTurnById.delete(id)
      return true
    })
    if (removed) this.onMutated?.()
    return removed
  }

  invalidateCache(): void {
    this.cache = undefined
    this.diskMtimeMs = -1
    this.diskSize = -1
  }

  private load(): readonly ProspectiveTrigger[] {
    if (this.cache !== undefined) {
      try {
        const st = statSync(this.filePath)
        if (st.mtimeMs === this.diskMtimeMs && st.size === this.diskSize) return this.cache
      } catch {
        if (this.diskMtimeMs === -1 && this.cache.length === 0) return this.cache
        this.cache = []
        this.diskMtimeMs = -1
        this.diskSize = -1
        return this.cache
      }
      this.invalidateCache()
    }
    if (!existsSync(this.filePath)) {
      this.cache = []
      this.diskMtimeMs = -1
      this.diskSize = -1
      return this.cache
    }
    try {
      const st = statSync(this.filePath)
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!isPlainRecord(parsed)) {
        this.cache = []
        this.diskMtimeMs = st.mtimeMs
        this.diskSize = st.size
        return this.cache
      }
      const rawList: unknown = parsed.triggers
      if (!Array.isArray(rawList)) {
        this.cache = []
        this.diskMtimeMs = st.mtimeMs
        this.diskSize = st.size
        return this.cache
      }
      const triggers = rawList.map(parseTriggerItem).filter((item): item is ProspectiveTrigger => item !== undefined)
      this.cache = triggers
      this.diskMtimeMs = st.mtimeMs
      this.diskSize = st.size
      return triggers
    } catch (error: unknown) {
      void error
      this.cache = []
      this.diskMtimeMs = -1
      this.diskSize = -1
      return this.cache
    }
  }

  private async saveUnlocked(triggers: ProspectiveTrigger[]): Promise<void> {
    const doc: ProspectiveDocument = { version: 1, triggers }
    await writeTextAtomic(this.filePath, JSON.stringify(doc), { ensureDir: false })
    const st = statSync(this.filePath)
    this.diskMtimeMs = st.mtimeMs
    this.diskSize = st.size
    this.cache = triggers
  }
}
