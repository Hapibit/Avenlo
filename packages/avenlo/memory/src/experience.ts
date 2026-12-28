/** 从官方Session事件核实AI做过什么；不复制工具正文或放宽真人记忆授权。 */
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-tools'
import { refuseDeniedWrite } from './authority.ts'
import { distillContrastiveStrategy } from './ace-curator.ts'
import { createInitialBeliefState } from './belief-engine.ts'
import { PROCEDURAL_SKILL_FIELD_MAX_BYTES } from './durable.ts'
import { literal as normalized, refuseSecrets } from './evolution.ts'
import { pickDefined, sameMemoryScope, sliceSafeUtf16, stripUnsafeControlChars, truncateUtf8Bytes } from './internal-helpers.ts'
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
  /** 仅恢复链存在时附带的脱敏前置失败原因签名（最多 96 个 UTF-16 码元）。 */
  readonly failureSummary?: string
}

const MAX_FAILURE_SUMMARY_CHARS = 96
const ERROR_CODE_TOKEN_RE = new RegExp([
  String.raw`\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EBUSY|EINVAL|`,
  String.raw`ENOTEMPTY|INVALID_ARGS|TIMEOUT|UNKNOWN_TOOL|PERMISSION_DENIED|NOT_FOUND|SYNTAX_ERROR|TYPE_ERROR|`,
  String.raw`EXEC_FAILED|TOOL_ERROR|EXIT_CODE_\d+)\b`,
].join(''), 'u')
const STRUCTURED_CODE_RE = /^[A-Z][A-Z0-9_.-]{1,31}$/u
const CANONICAL_CONTENT_ERROR_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bno\s+such\s+file\b|\bfile\s+not\s+found\b/iu, 'ENOENT'],
  [/\bpermission\s+denied\b|\baccess\s+(?:is\s+)?denied\b/iu, 'EACCES'],
  [/\btimed?\s*out\b/iu, 'TIMEOUT'],
  [/\binvalid\s+(?:args?|arguments?|parameters?|input)\b/iu, 'INVALID_ARGS'],
  [/\bcommand\s+not\s+found\b|\bunknown\s+tool\b/iu, 'UNKNOWN_TOOL'],
  [/\bsyntax\s*error\b/iu, 'SYNTAX_ERROR'],
  [/\btype\s*error\b/iu, 'TYPE_ERROR'],
]

function sanitizeFailureSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const firstLine = raw.split(/\r?\n/u).map(line => line.trim()).find(Boolean)
  if (firstLine === undefined) return undefined
  const collapsed = stripUnsafeControlChars(firstLine)
    .replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (collapsed.length === 0) return undefined
  if (!isSafeRecoveryText(raw) || (collapsed !== raw && !isSafeRecoveryText(collapsed))) {
    return ERROR_CODE_TOKEN_RE.exec(collapsed)?.[0]
  }
  return collapsed.length > MAX_FAILURE_SUMMARY_CHARS
    ? `${sliceSafeUtf16(collapsed, MAX_FAILURE_SUMMARY_CHARS - 1)}…`
    : collapsed
}

function extractCanonicalContentErrorCode(text: string): string | undefined {
  const explicitCode = ERROR_CODE_TOKEN_RE.exec(text)?.[0]
  if (explicitCode !== undefined) return sanitizeFailureSummary(explicitCode)
  const exitMatch = /\bexit(?:ed\s+with)?\s+code\s+(\d{1,3})\b/iu.exec(text)
  if (exitMatch?.[1] !== undefined) return `EXIT_CODE_${exitMatch[1]}`
  for (const [pattern, code] of CANONICAL_CONTENT_ERROR_PATTERNS) {
    if (pattern.test(text)) return code
  }
  return undefined
}

function extractSanitizedFailureSignature(params: {
  readonly error?: unknown
  readonly content?: readonly { readonly type: string; readonly text?: string }[]
}): string | undefined {
  const { error, content } = params
  if (typeof error === 'string') {
    const clean = sanitizeFailureSummary(error)
    if (clean !== undefined) return clean
  } else if (typeof error === 'object' && error !== null) {
    const rawCode: unknown = Reflect.get(error, 'code')
    const rawName: unknown = Reflect.get(error, 'name')
    const rawReason: unknown = Reflect.get(error, 'reason') ?? Reflect.get(error, 'message')
    const code = typeof rawCode === 'string' && STRUCTURED_CODE_RE.test(rawCode.trim()) ? rawCode.trim() : undefined
    const name = typeof rawName === 'string' && rawName.trim().length > 0 && rawName.trim() !== 'Error'
      ? rawName.trim()
      : undefined
    const reason = typeof rawReason === 'string' ? sanitizeFailureSummary(rawReason) : undefined
    const prefix = code ?? name
    if (prefix !== undefined && reason !== undefined) {
      const combined = reason.toLowerCase().startsWith(prefix.toLowerCase()) ? reason : `${prefix}: ${reason}`
      return sanitizeFailureSummary(combined) ?? sanitizeFailureSummary(prefix)
    }
    if (prefix !== undefined) return sanitizeFailureSummary(prefix)
    if (reason !== undefined) return reason
  }
  // Never copy arbitrary tool output bodies from `content`; only extract canonical error codes/classes.
  if (content !== undefined) {
    for (const block of content) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      const code = extractCanonicalContentErrorCode(block.text)
      if (code !== undefined) return code
    }
  }
  return undefined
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
    const failedToolsInTurn: { readonly seq: number; readonly name: string; readonly failureSummary?: string }[] = []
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
        const failureSummary = extractSanitizedFailureSignature({
          error: dispatch.data.error,
          content: dispatch.data.content,
        })
        failedToolsInTurn.push({
          seq: dispatch.seq,
          name: dispatchStart.data.name,
          ...pickDefined({ failureSummary }),
        })
        continue
      }
      turnCandidates.push({
        id: `${dispatchStart.seq}:${dispatch.seq}:${end.seq}`,
        callId: dispatchStart.data.subCallId,
        toolName: dispatchStart.data.name,
        text: `我在该会话调用了工具 ${dispatchStart.data.name}；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        seqs: [dispatchStart.seq, dispatch.seq, end.seq],
        ...pickDefined({ sharedSeq: input?.seq }),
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
        const failureSummary = extractSanitizedFailureSignature({
          error: output.data.error,
          content: output.data.message.content,
        })
        failedToolsInTurn.push({
          seq: output.seq,
          name: call.data.name,
          ...pickDefined({ failureSummary }),
        })
        continue
      }
      turnCandidates.push({
        id: `${call.seq}:${output.seq}:${end.seq}`,
        callId: call.data.callId,
        toolName: call.data.name,
        text: `我在该会话调用了工具 ${call.data.name}；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        seqs: [call.seq, output.seq, end.seq],
        ...pickDefined({ sharedSeq: input?.seq }),
      })
    }
    if (failedToolsInTurn.length > 0 && turnCandidates.length > 0) {
      failedToolsInTurn.sort((a, b) => a.seq - b.seq)
      for (const candidate of turnCandidates) {
        const startSeq = candidate.seqs[0] ?? 0
        const precedingEntries = failedToolsInTurn.filter(item => item.seq < startSeq)
        const preceding = [...new Set(precedingEntries.map(item => item.name))].slice(-3)
        if (preceding.length === 0) continue
        const uniqueSummaries = [...new Set(
          precedingEntries.map(item => item.failureSummary).filter((s): s is string => s !== undefined),
        )].slice(-2)
        const failureSummary = uniqueSummaries.length > 0
          ? sanitizeFailureSummary(uniqueSummaries.join('; '))
          : undefined
        Object.assign(candidate, {
          recoveredFromTools: preceding,
          stepSequence: [...preceding, candidate.toolName],
          ...pickDefined({ failureSummary }),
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
  if (raw === undefined || !isSafeRecoveryText(raw)) return undefined
  const collapsed = stripUnsafeControlChars(raw)
    .replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (collapsed.length === 0 || (collapsed !== raw && !isSafeRecoveryText(collapsed))) return undefined
  return collapsed.length > maxChars ? `${sliceSafeUtf16(collapsed, maxChars - 1)}…` : collapsed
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

  const failureSummary = outcome === 'failure_recovery'
    ? sanitizeFailureSummary(candidate.failureSummary)
    : undefined

  const customGoal = sanitizeSkillText(options?.goal, 120)
  const goal = customGoal ?? (
    outcome === 'failure_recovery'
      ? failureSummary !== undefined
        ? sanitizeSkillText(`在 ${recoveredTools.join(' / ')} 触发「${failureSummary}」后改用 ${toolName} 恢复执行`, 140)
          ?? `在 ${recoveredTools.join(' / ')} 报错后改用 ${toolName} 恢复执行`
        : `在 ${recoveredTools.join(' / ')} 报错后改用 ${toolName} 恢复执行`
      : `使用工具 ${toolName} 完成目标操作并核验结果`
  )

  const customApplicability = sanitizeSkillText(options?.applicability, 120)
  const applicability = customApplicability ?? (
    outcome === 'failure_recovery'
      ? failureSummary !== undefined
        ? sanitizeSkillText(`当 ${recoveredTools.join(' / ')} 出现「${failureSummary}」或受阻时优先采用该恢复链路`, 140)
          ?? `当 ${recoveredTools.join(' / ')} 执行失败或受阻时优先采用该恢复链路`
        : `当 ${recoveredTools.join(' / ')} 执行失败或受阻时优先采用该恢复链路`
      : undefined
  )

  const steps: string[] = []
  if (outcome === 'failure_recovery') {
    steps.push(
      failureSummary !== undefined
        ? `先处理前置工具 ${recoveredTools.join(' / ')} 的错误（${failureSummary}），避免原样重复失败调用`
        : `先确认前置工具 ${recoveredTools.join(' / ')} 报错原因，避免原样重复失败调用`,
    )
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
      const cue = failedTool === toolName
        ? failureSummary !== undefined
          ? `当 ${failedTool} 出现「${failureSummary}」时避免沿用原参数直接重试，须先修正前置条件`
          : `避免沿用先前报错的参数直接重复调用 ${failedTool}，须先修正前置条件后再重试`
        : failureSummary !== undefined
          ? `当 ${failedTool} 出现「${failureSummary}」时避免直接盲目重试，应先调整策略再切至 ${toolName}`
          : `避免直接盲目重试已报错的工具 ${failedTool}，应先调整策略再切至 ${toolName}`
      pitfallCues.push(cue)
      if (pitfallCues.length >= 5) break
    }
    pitfallCues.push(`工具 ${toolName} 返回成功仅代表该步通过，仍须独立核对整体结果`)
  }

  return {
    goal: truncateUtf8Bytes(goal, PROCEDURAL_SKILL_FIELD_MAX_BYTES),
    steps: steps.slice(0, 8).map(step => truncateUtf8Bytes(step, PROCEDURAL_SKILL_FIELD_MAX_BYTES)),
    ...pickDefined({
      applicability: applicability === undefined
        ? undefined
        : truncateUtf8Bytes(applicability, PROCEDURAL_SKILL_FIELD_MAX_BYTES),
      pitfallCues: pitfallCues.length === 0
        ? undefined
        : pitfallCues.slice(0, 6).map(cue => truncateUtf8Bytes(cue, PROCEDURAL_SKILL_FIELD_MAX_BYTES)),
    }),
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

function isSafeRecoveryText(value: string): boolean {
  try {
    refuseSecrets(value)
    refuseDeniedWrite(value)
    return true
  } catch {
    return false
  }
}

/** 确定性规划一条可审阅的失败恢复 `pitfall` 草稿提案（始终以 `T2_CONSOLIDATED` + `tool-derived` 暂存）。 */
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
  const failureSummary = sanitizeFailureSummary(candidate.failureSummary)

  const contrastive = distillContrastiveStrategy({
    failedTools,
    succeededTool: toolName,
    ...pickDefined({ failedReason: failureSummary }),
    winningApproach: candidate.text,
    scopeHint,
    verificationPassed: false,
  })
  const proceduralSkill = contrastive?.proceduralSkill ?? distillProceduralSkill(candidate)
  if (proceduralSkill === undefined || proceduralSkill.outcome !== 'failure_recovery') return undefined

  const failedLabel = failedTools.join(' / ')
  const fallbackSummary = `工具恢复避坑（${failedLabel} -> ${toolName}）：当 ${failedLabel} 报错后应先修正前置条件或参数，再改用 ${toolName} 恢复并独立核验结果。`
  const rawSummary = contrastive?.summaryText ?? fallbackSummary
  if (!isSafeRecoveryText(rawSummary)) return undefined
  const text = rawSummary.length > 240 ? `${sliceSafeUtf16(rawSummary, 239)}…` : rawSummary
  const detail = sanitizeSkillText(`自动恢复轨迹（${failedLabel} -> ${toolName}）`, 200) ?? '自动恢复轨迹'

  const normText = normalized(text)
  const normGoal = normalized(proceduralSkill.goal)
  const overlaps = (item: Pick<MemoryDraft, 'scope' | 'text' | 'kind' | 'proceduralSkill'>): boolean =>
    sameMemoryScope(item.scope ?? { kind: 'global' }, scope)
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
