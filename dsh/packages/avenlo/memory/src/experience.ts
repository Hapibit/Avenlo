/** 从官方Session事件核实AI做过什么；不复制工具正文或放宽真人记忆授权。 */
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-tools'
import { refuseDeniedWrite } from './authority.ts'
import { distillContrastiveStrategy } from './ace-curator.ts'
import { createInitialBeliefState } from './belief-engine.ts'
import { literal as normalized, refuseSecrets } from './evolution.ts'
import { isOwnerSource } from './sources.ts'
import type { MemoryDraft, MemoryProposal, MemoryRecord, MemoryScope, MemoryView, ProceduralSkillSpec } from './types.ts'

/** Leave headroom under `MemoryStore`'s 256-draft ceiling for owner-initiated drafts. */
export const MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS = 240

/** 可供逻辑模型选择的有界事件身份；不是另一个事实存储。 */
export interface ExperienceCandidate {
  id: string
  callId: string
  toolName: string
  text: string
  seqs: number[]
  sharedSeq?: number
  /** 仅当同回合此前有非记忆工具报错随后通过本工具成功恢复时标注（不含任何参数或结果正文）。 */
  readonly recoveredFromTools?: readonly string[]
  /** 仅恢复链存在时附带的脱敏工具名步骤序列（`[...failedTools, recoveredTool]`）。 */
  readonly stepSequence?: readonly string[]
}

function isVerifiedPetInput(
  event: SessionEvent,
  isVerifiedPetMessage: ((sessionId: string, messageId: string) => boolean) | undefined,
  sessionId?: string,
): boolean {
  if (event.type !== 'user/message' || isVerifiedPetMessage === undefined) return false
  const sourceKind: string = event.data.source.kind
  if (sourceKind !== 'avenlo-pet') return false
  if ('principal' in event.data.source && event.data.source.principal !== undefined) return false
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return false
  const sourceSessionId = 'sessionId' in event.data.source && typeof event.data.source.sessionId === 'string'
    ? event.data.source.sessionId
    : undefined
  if (sessionId !== undefined && sourceSessionId !== undefined && sourceSessionId !== sessionId) return false
  const targetSessionId = sessionId ?? sourceSessionId ?? ''
  return isVerifiedPetMessage(targetSessionId, messageId)
}

/**
 * 从同一官方不可变快照列出已完成回合中成功的具体工具链。
 * @param events - sessionQuery.observeSession取得的原会话事件。
 * @param inheritedEventCount - fork继承前缀长度；继承证据不能冒充自己的执行。
 * @param limit - 最多1–20项，不把整段历史交给模型。
 * @param isVerifiedPetMessage - 可选桌宠输入核验回调，用于识别同回合已核验 `avenlo-pet` 共享输入。
 * @param sessionId - 可选所属根会话标识，约束桌宠来源校验范围。
 * @returns 固定事实模板与原事件指针；不含参数、结果正文或自由成功结论。
 */
export function experienceCandidates(
  events: readonly SessionEvent[],
  inheritedEventCount: number,
  limit = 10,
  isVerifiedPetMessage?: (sessionId: string, messageId: string) => boolean,
  sessionId?: string,
): ExperienceCandidate[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: invalid experience candidate limit')
  if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) throw new Error('memory: invalid inherited event count')
  const own = events.filter(event => event.seq >= inheritedEventCount)
  const ends = own.filter(event => event.type === 'turn/end' && event.data.reason.kind === 'completed').reverse()
  const result: ExperienceCandidate[] = []
  for (const end of ends) {
    if (end.type !== 'turn/end') continue
    const start = own.find(event => event.type === 'turn/start' && event.data.turn === end.data.turn && event.seq < end.seq)
    if (start === undefined) continue
    const turnEvents = own.filter(event => event.seq > start.seq && event.seq < end.seq)
    const input = turnEvents.find(event => event.type === 'user/message' && (
      (event.data.source.kind === 'user' && isOwnerSource(event.data.source))
      || isVerifiedPetInput(event, isVerifiedPetMessage, sessionId)
    ))
    const turnCandidates: ExperienceCandidate[] = []
    const parentCallIdsWithPtc = new Set<string>()
    const failedToolsInTurn: { readonly seq: number; readonly name: string }[] = []
    const ptcStarts = turnEvents.filter(event => event.type === 'tool/ptc-dispatch-start')
    for (const dispatchStart of ptcStarts) {
      if (dispatchStart.data.name.length > 128) continue
      parentCallIdsWithPtc.add(dispatchStart.data.parentCallId)
      parentCallIdsWithPtc.add(dispatchStart.data.rootCallId)
      if (dispatchStart.data.name.startsWith('avenlo_memory_') || dispatchStart.data.name === 'avenlo_recent_note') continue
      const duplicateStarts = turnEvents.filter(
        event => event.type === 'tool/ptc-dispatch-start' && event.data.subCallId === dispatchStart.data.subCallId,
      )
      const settled = turnEvents.filter(
        event => event.type === 'tool/ptc-dispatch' && event.data.subCallId === dispatchStart.data.subCallId,
      )
      if (duplicateStarts.length !== 1 || settled.length !== 1) continue
      const dispatch = settled[0]
      if (dispatch?.type !== 'tool/ptc-dispatch') continue
      if (
        dispatch.seq <= dispatchStart.seq
        || dispatch.data.name !== dispatchStart.data.name
        || dispatch.data.parentCallId !== dispatchStart.data.parentCallId
        || dispatch.data.rootCallId !== dispatchStart.data.rootCallId
      ) continue
      if (dispatch.data.isError || dispatch.data.error !== undefined) {
        failedToolsInTurn.push({ seq: dispatch.seq, name: dispatchStart.data.name })
        continue
      }
      turnCandidates.push({
        id: `${dispatchStart.seq}:${dispatch.seq}:${end.seq}`,
        callId: dispatchStart.data.subCallId,
        toolName: dispatchStart.data.name,
        text: `我在该会话调用了工具 ${dispatchStart.data.name}；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        seqs: [dispatchStart.seq, dispatch.seq, end.seq],
        ...(input === undefined ? {} : { sharedSeq: input.seq }),
      })
    }
    const calls = turnEvents.filter(event => event.type === 'tool/call' && event.data.turn === end.data.turn)
    for (const call of calls) {
      if (call.type !== 'tool/call' || call.data.name.length > 128) continue
      if (call.data.name.startsWith('avenlo_memory_') || call.data.name === 'avenlo_recent_note') continue
      if (call.data.name === 'run_code' && parentCallIdsWithPtc.has(call.data.callId)) continue
      const duplicates = turnEvents.filter(event => event.type === 'tool/call' && event.data.callId === call.data.callId)
      const outputs = turnEvents.filter(event => event.type === 'tool/result' && event.data.message.toolCallId === call.data.callId)
      if (duplicates.length !== 1 || outputs.length !== 1) continue
      const output = outputs[0]
      if (output?.type !== 'tool/result') continue
      const sourceKind: unknown = output.data.message.source.kind
      if (output.seq <= call.seq || output.data.turn !== call.data.turn || output.data.step !== call.data.step
        || sourceKind !== 'tool' || output.data.message.source.callId !== call.data.callId) continue
      if (output.data.message.isError === true || output.data.error !== undefined) {
        failedToolsInTurn.push({ seq: output.seq, name: call.data.name })
        continue
      }
      turnCandidates.push({
        id: `${call.seq}:${output.seq}:${end.seq}`,
        callId: call.data.callId,
        toolName: call.data.name,
        text: `我在该会话调用了工具 ${call.data.name}；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        seqs: [call.seq, output.seq, end.seq],
        ...(input === undefined ? {} : { sharedSeq: input.seq }),
      })
    }
    if (failedToolsInTurn.length > 0 && turnCandidates.length > 0) {
      failedToolsInTurn.sort((a, b) => a.seq - b.seq)
      for (const candidate of turnCandidates) {
        const startSeq = candidate.seqs[0] ?? 0
        const preceding = [...new Set(
          failedToolsInTurn.filter(item => item.seq < startSeq).map(item => item.name),
        )].slice(-3)
        if (preceding.length === 0) continue
        Object.assign(candidate, {
          recoveredFromTools: preceding,
          stepSequence: [...preceding, candidate.toolName],
          text: `我在该会话调用了工具 ${candidate.toolName}（此前 ${preceding.join(' / ')} 报错后调整策略恢复）；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        })
      }
    }
    turnCandidates.sort((a, b) => (b.seqs[0] ?? 0) - (a.seqs[0] ?? 0))
    for (const candidate of turnCandidates) {
      result.push(candidate)
      if (result.length >= limit) return result
    }
  }
  return result
}

function sanitizeSkillText(raw: string | undefined, maxChars: number): string | undefined {
  if (raw === undefined) return undefined
  const collapsed = raw
    .replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (collapsed.length === 0) return undefined
  const bounded = collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
  try {
    refuseSecrets(bounded)
  } catch {
    return undefined
  }
  return bounded
}

function sanitizeSkillToolName(raw: string): string | undefined {
  const clean = sanitizeSkillText(raw, 64)
  if (clean === undefined) return undefined
  if (clean.startsWith('avenlo_memory_') || clean === 'avenlo_recent_note') return undefined
  return clean
}

/**
 * 确定性蒸馏单条已完成工具链候选为 ReasoningBank 风格的 {@link ProceduralSkillSpec}：
 * - 常规成功链输出 `outcome: 'success'` 与有界操作步骤；
 * - 含 `recoveredFromTools` 的失败恢复链输出 `outcome: 'failure_recovery'`、恢复步骤与避坑提示；
 * - 严格脱敏，绝不复制原始工具参数/返回正文或任何凭据。
 * @param candidate - 来自 {@link experienceCandidates} 的核验工具链候选。
 * @param options - 可选的任务目标与适用语境覆写（同样经凭据与长度过滤）。
 * @returns 结构化程序性技能规格；工具名非法或含敏感凭据时返回 `undefined`。
 */
export function distillProceduralSkill(
  candidate: ExperienceCandidate,
  options?: { readonly goal?: string; readonly applicability?: string },
): ProceduralSkillSpec | undefined {
  const toolName = sanitizeSkillToolName(candidate.toolName)
  if (toolName === undefined) return undefined

  const recoveredTools: string[] = []
  const seenRecovered = new Set<string>()
  for (const rawFailed of candidate.recoveredFromTools ?? []) {
    const clean = sanitizeSkillToolName(rawFailed)
    if (clean === undefined || seenRecovered.has(clean)) continue
    seenRecovered.add(clean)
    recoveredTools.push(clean)
    if (recoveredTools.length >= 5) break
  }

  const sequenceTools: string[] = []
  const seenSeq = new Set<string>()
  for (const rawStepTool of candidate.stepSequence ?? []) {
    const clean = sanitizeSkillToolName(rawStepTool)
    if (clean === undefined || seenSeq.has(clean)) continue
    seenSeq.add(clean)
    sequenceTools.push(clean)
    if (sequenceTools.length >= 6) break
  }

  const outcome: ProceduralSkillSpec['outcome'] = recoveredTools.length > 0
    ? 'failure_recovery'
    : 'success'

  const customGoal = sanitizeSkillText(options?.goal, 120)
  const goal = customGoal ?? (
    outcome === 'failure_recovery'
      ? `在 ${recoveredTools.join(' / ')} 报错后改用 ${toolName} 恢复执行`
      : `使用工具 ${toolName} 完成目标操作并核验结果`
  )

  const customApplicability = sanitizeSkillText(options?.applicability, 120)
  const applicability = customApplicability ?? (
    outcome === 'failure_recovery'
      ? `当 ${recoveredTools.join(' / ')} 执行失败或受阻时优先采用该恢复链路`
      : undefined
  )

  const steps: string[] = []
  if (outcome === 'failure_recovery') {
    steps.push(`先确认前置工具 ${recoveredTools.join(' / ')} 报错原因，避免原样重复失败调用`)
    for (const seqTool of sequenceTools) {
      if (seqTool === toolName || seenRecovered.has(seqTool)) continue
      steps.push(`按恢复链路过渡调用工具 ${seqTool}`)
      if (steps.length >= 6) break
    }
    steps.push(`调整策略并改用工具 ${toolName} 执行替代操作`)
    steps.push(`核验工具 ${toolName} 返回执行成功状态后再继续后续任务`)
  } else if (sequenceTools.length > 1) {
    for (const seqTool of sequenceTools) {
      steps.push(`调用工具 ${seqTool} 推进对应执行步骤`)
      if (steps.length >= 7) break
    }
    steps.push(`核验工具 ${toolName} 返回执行成功状态（仍须确认最终业务目标）`)
  } else {
    steps.push(`确认当前上下文满足调用工具 ${toolName} 的前置条件`)
    steps.push(`调用工具 ${toolName} 执行目标操作`)
    steps.push(`核验工具 ${toolName} 返回执行成功状态（不跳过最终业务校验）`)
  }

  const pitfallCues: string[] = []
  if (outcome === 'failure_recovery') {
    for (const failedTool of recoveredTools) {
      pitfallCues.push(
        failedTool === toolName
          ? `避免沿用先前报错的参数直接重复调用 ${failedTool}，须先修正前置条件后再重试`
          : `避免直接盲目重试已报错的工具 ${failedTool}，应先调整策略再切至 ${toolName}`,
      )
      if (pitfallCues.length >= 5) break
    }
    pitfallCues.push(`工具 ${toolName} 返回成功仅代表该步通过，仍须独立核对整体结果`)
  }

  return {
    goal,
    ...(applicability === undefined ? {} : { applicability }),
    steps: steps.slice(0, 8),
    ...(pitfallCues.length === 0 ? {} : { pitfallCues: pitfallCues.slice(0, 6) }),
    outcome,
  }
}

/** Input accepted by `MemoryStore.stageAutonomousRecoveryDraft`. */
export interface AutonomousRecoveryDraftInput {
  readonly candidate: ExperienceCandidate
  readonly userTexts?: readonly string[]
}

/** Planned reviewable autonomous recovery pitfall draft ready for locked staging. */
export interface PlannedAutonomousRecoveryDraft {
  readonly dedupeKey: string
  readonly proposal: MemoryProposal
  readonly draftReason: 'tool-derived'
}

function sameRecoveryScope(a: MemoryScope | undefined, b: MemoryScope): boolean {
  const left = a ?? { kind: 'global' as const }
  if (left.kind !== b.kind) return false
  if (left.kind === 'global') return true
  if (left.kind === 'workspace' && b.kind === 'workspace') return left.workspaceId === b.workspaceId
  if (left.kind === 'session' && b.kind === 'session') return left.sessionId === b.sessionId
  return false
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let bytes = 0
  let out = ''
  for (const cp of value) {
    const nextBytes = Buffer.byteLength(cp, 'utf8')
    if (bytes + nextBytes > maxBytes) break
    out += cp
    bytes += nextBytes
  }
  return out
}

function isSafeRecoveryText(value: string): boolean {
  try {
    refuseSecrets(value)
    refuseDeniedWrite(value)
    return true
  } catch {
    return false
  }
}

/**
 * 确定性规划一条可审阅的失败恢复 `pitfall` 草稿提案：
 * - 仅接收含 `recoveredFromTools` 且可蒸馏为 `failure_recovery` 技能卡的核验候选；
 * - 校验凭据、拒绝保存指令、UTF-8 长度及同范围草稿/活跃记录去重；
 * - 绝不直接写入活跃记忆，始终以 `T2_CONSOLIDATED` + `draftReason: 'tool-derived'` 暂存。
 * @param params - 工具恢复候选、当前视图以及已有草稿和活跃记录列表。
 * @returns 通过校验与去重后的草稿提案；无需暂存或被拦截时返回 `undefined`。
 */
export function buildAutonomousRecoveryProposal(params: {
  readonly candidate: ExperienceCandidate
  readonly view: MemoryView
  readonly existingDrafts: readonly MemoryDraft[]
  readonly existingActiveRecords: readonly MemoryRecord[]
}): PlannedAutonomousRecoveryDraft | undefined {
  const { candidate, view, existingDrafts, existingActiveRecords } = params
  if (existingDrafts.length >= MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS) return undefined
  if (candidate.recoveredFromTools === undefined || candidate.recoveredFromTools.length === 0) return undefined

  const toolName = sanitizeSkillToolName(candidate.toolName || candidate.stepSequence?.at(-1) || '')
  if (toolName === undefined) return undefined
  const failedTools: string[] = []
  const seenFailed = new Set<string>()
  for (const rawTool of candidate.recoveredFromTools) {
    const clean = sanitizeSkillToolName(rawTool)
    if (clean === undefined || seenFailed.has(clean)) continue
    seenFailed.add(clean)
    failedTools.push(clean)
    if (failedTools.length >= 3) break
  }
  if (failedTools.length === 0) return undefined

  const scope: MemoryScope = view.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: view.workspaceId }
    : { kind: 'session', sessionId: view.sessionId }
  const scopeHint = scope.kind === 'workspace' ? `workspace:${scope.workspaceId}` : `session:${scope.sessionId}`
  if (!isSafeRecoveryText(candidate.text)) return undefined
  const candidateDetail = 'detail' in candidate && typeof candidate.detail === 'string'
    ? candidate.detail
    : undefined
  if (candidateDetail !== undefined && !isSafeRecoveryText(candidateDetail)) return undefined

  const contrastive = distillContrastiveStrategy({
    failedTools,
    succeededTool: toolName,
    ...(candidateDetail === undefined ? {} : { failedReason: candidateDetail }),
    winningApproach: candidate.text,
    scopeHint,
    verificationPassed: false,
  })
  const proceduralSkill = contrastive?.proceduralSkill ?? distillProceduralSkill(candidate)
  if (proceduralSkill === undefined || proceduralSkill.outcome !== 'failure_recovery') return undefined

  const failedLabel = failedTools.join(' / ')
  const fallbackSummary = `工具恢复避坑（${failedLabel} -> ${toolName}）：当 ${failedLabel} 报错后应先修正前置条件或参数，再改用 ${toolName} 恢复并独立核验结果。`
  const rawSummary = contrastive?.summaryText ?? fallbackSummary
  const text = rawSummary.length > 240 ? `${rawSummary.slice(0, 239)}…` : rawSummary
  const detail = sanitizeSkillText(`自动恢复轨迹（${failedLabel} -> ${toolName}）`, 200) ?? '自动恢复轨迹'
  if (!isSafeRecoveryText(text) || !isSafeRecoveryText(detail)) return undefined

  const normText = normalized(text)
  const normGoal = normalized(proceduralSkill.goal)
  const overlaps = (item: Pick<MemoryDraft, 'scope' | 'text' | 'kind' | 'proceduralSkill'>): boolean =>
    sameRecoveryScope(item.scope, scope)
    && (
      normalized(item.text) === normText
      || (item.kind === 'pitfall'
        && item.proceduralSkill?.outcome === 'failure_recovery'
        && normalized(item.proceduralSkill.goal) === normGoal)
    )
  if (existingDrafts.some(overlaps)) return undefined
  if (existingActiveRecords.some(row => row.status === 'active' && overlaps(row))) return undefined

  const rawTags = ['autonomous-recovery', ...failedTools, toolName]
  const tags: string[] = []
  const seenTags = new Set<string>()
  for (const rawTag of rawTags) {
    const cleanTag = truncateUtf8Bytes(rawTag.trim(), 64)
    if (cleanTag.length === 0 || seenTags.has(cleanTag)) continue
    seenTags.add(cleanTag)
    tags.push(cleanTag)
    if (tags.length >= 8) break
  }

  const seqs = candidate.sharedSeq !== undefined
    ? [candidate.sharedSeq]
    : candidate.seqs.length >= 2 && candidate.seqs[0] !== undefined && candidate.seqs[1] !== undefined
      ? [candidate.seqs[0], candidate.seqs[1]]
      : [...candidate.seqs]

  const scopeKey = scope.kind === 'workspace' ? `workspace:${scope.workspaceId}` : `session:${scope.sessionId}`
  return {
    dedupeKey: `${scopeKey}|${failedTools.join(',')}|${toolName}`,
    draftReason: 'tool-derived',
    proposal: {
      category: 'shared_experience',
      text,
      scope,
      domain: 'project',
      kind: 'pitfall',
      contextCondition: 'coding',
      trustTier: 'T2_CONSOLIDATED',
      tags,
      facets: ['project/pitfall'],
      proceduralSkill,
      beliefState: contrastive?.beliefState ?? createInitialBeliefState({
        trustTier: 'T2_CONSOLIDATED',
        kind: 'pitfall',
      }),
      source: {
        sessionId: view.sessionId,
        seqs,
        detail,
        nature: 'observed',
      },
    },
  }
}
