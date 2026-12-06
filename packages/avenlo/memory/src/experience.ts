/** 从官方Session事件核实AI做过什么；不复制工具正文或放宽真人记忆授权。 */
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-tools'
import { isOwnerSource } from './sources.ts'

/** 可供逻辑模型选择的有界事件身份；不是另一个事实存储。 */
export interface ExperienceCandidate {
  id: string
  callId: string
  toolName: string
  text: string
  seqs: number[]
  sharedSeq?: number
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
        || dispatch.data.isError
        || dispatch.data.error !== undefined
      ) continue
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
        || sourceKind !== 'tool' || output.data.message.source.callId !== call.data.callId
        || output.data.message.isError === true || output.data.error !== undefined) continue
      turnCandidates.push({
        id: `${call.seq}:${output.seq}:${end.seq}`,
        callId: call.data.callId,
        toolName: call.data.name,
        text: `我在该会话调用了工具 ${call.data.name}；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。`,
        seqs: [call.seq, output.seq, end.seq],
        ...(input === undefined ? {} : { sharedSeq: input.seq }),
      })
    }
    turnCandidates.sort((a, b) => (b.seqs[0] ?? 0) - (a.seqs[0] ?? 0))
    for (const candidate of turnCandidates) {
      result.push(candidate)
      if (result.length >= limit) return result
    }
  }
  return result
}
