import { randomUUID } from 'node:crypto'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { pickDefined, setBoundedMapEntry } from './host-utils.js'

/** Desensitized Skydive trace payload emitted via `avenlo/skydive-trace`. */
export interface VoiceSkydiveTraceEvent {
  readonly traceId: string
  readonly sessionId?: string
  readonly callId?: string
  readonly turn?: number
  readonly stage:
    | 'speech_stopped'
    | 'asr_final'
    | 'route'
    | 'model_request'
    | 'model_first_token'
    | 'tool_call'
    | 'input_dispatch'
    | 'input_ack'
    | 'fg_before'
    | 'fg_after'
    | 'verify_result'
    | 'turn_end'
  readonly ts: number
  readonly route?: 'local_reflex' | 'agent'
  readonly reason?: string
  readonly action?: string
  readonly durationMs?: number
  readonly outcome?: 'succeeded' | 'interrupted' | 'failed' | 'focus_lost' | 'paused'
  readonly detail?: string
}

/** Speech onset timestamp and monotonic control epoch captured before ASR finalization. */
export interface SpeechOnset {
  readonly startedAt: number
  readonly controlEpoch?: number
}

/** 单轮语音交互延迟与阶段时间戳追踪记录。 */
export interface VoiceTurnTrace {
  /** End-to-end untruncated trace identifier shared across voice, host, and worker. */
  readonly traceId: string
  readonly turn: number
  readonly createdAt: number
  readonly startedAt: number
  controlEpoch?: number
  speechStoppedAt?: number
  asrFinalAt?: number
  claimedAt?: number
  firstModelDeltaAt?: number
  firstActionRequestAt?: number
  firstInputAckAt?: number
  lastToolEndAt?: number
  toolsDoneAt?: number
  summaryReadyAt?: number
  firstPcmAt?: number
  playbackTraceSent?: boolean
}

/** 正在组装或已派发的单条用户语音话语状态。 */
export interface ActiveUtterance {
  readonly id: number
  readonly startedAt: number
  providerItemId?: string
  text?: string
  dispatched: boolean
  dispatchedMessageId?: string
  hasAsrFinal: boolean
  hasToolDelegation: boolean
  trace: VoiceTurnTrace
}

/**
 * 生成截断且仅保留安全字符的追踪用短通话标识。
 * @param value - 原始通话 ID。
 * @returns 长度不超过 12 的安全标识字符串。
 */
export function shortTraceId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12) || 'call'
}

/**
 * 输出单条结构化语音时延追踪日志。
 * @param input - 通话元信息、轮次追踪对象、当前阶段名与可选附加字段。
 */
export function logVoiceTrace(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly t0: number
  readonly trace: VoiceTurnTrace
  readonly stage: string
  readonly at?: number
  readonly extras?: readonly string[]
  readonly emit?: (event: VoiceSkydiveTraceEvent) => void
}): void {
  const at = input.at ?? Date.now()
  const stageMap: Record<string, VoiceSkydiveTraceEvent['stage'] | undefined> = {
    speech_stopped: 'speech_stopped',
    asr_final: 'asr_final',
    first_action_request: 'input_dispatch',
    first_input_ack: 'input_ack',
    tools_done: 'turn_end',
  }
  const mappedStage = stageMap[input.stage]
  if (mappedStage !== undefined && input.emit !== undefined) {
    const durationMs = input.stage === 'asr_final' && input.trace.speechStoppedAt !== undefined
      ? Math.max(0, at - input.trace.speechStoppedAt)
      : undefined
    input.emit({
      traceId: input.trace.traceId,
      callId: input.callId,
      turn: input.trace.turn,
      stage: mappedStage,
      ts: at,
      ...(durationMs === undefined ? {} : { durationMs }),
      detail: input.extras && input.extras.length > 0 ? input.extras.join(' ') : undefined,
    })
  }
}

/**
 * 若当前轮次尚未记录 `tools_done`，则写入时间戳并输出追踪日志。
 * @param input - 通话元信息、追踪记录与当前时间戳。
 */
export function markTraceToolsDone(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly t0: number
  readonly trace: VoiceTurnTrace | undefined
  readonly now?: number
  readonly emit?: (event: VoiceSkydiveTraceEvent) => void
}): void {
  const { trace } = input
  if (trace === undefined || trace.toolsDoneAt !== undefined) return
  const doneAt = trace.lastToolEndAt ?? (input.now ?? Date.now())
  trace.toolsDoneAt = doneAt
  logVoiceTrace({
    callId: input.callId,
    mode: input.mode,
    t0: input.t0,
    trace,
    stage: 'tools_done',
    at: doneAt,
    ...(input.emit === undefined ? {} : { emit: input.emit }),
  })
}

/**
 * 构造发送给客户端音频通道的 `playback-trace` 控制帧 JSON 载荷。
 * @param input - 通话元信息、响应 ID、轮次追踪记录与首帧 PCM 时间戳。
 * @returns 可直接序列化的控制帧对象。
 */
export function buildPlaybackTracePayload(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly trace: VoiceTurnTrace
  readonly effectiveResponseId: string | undefined
  readonly firstPcmTs: number
}): Record<string, unknown> {
  return {
    type: 'playback-trace',
    callId: input.callId,
    turn: input.trace.turn,
    mode: input.mode,
    turnStartTs: input.trace.startedAt,
    firstPcmTs: input.firstPcmTs,
    ...pickDefined({
      responseId: input.effectiveResponseId,
      speechStoppedTs: input.trace.speechStoppedAt,
      asrFinalTs: input.trace.asrFinalAt,
      summaryReadyTs: input.trace.summaryReadyAt,
    }),
  }
}

/**
 * 集中管理单路实时通话轮次时延追踪、话语序号分配与里程碑日志记录。
 */
export class VoiceTraceTracker {
  private readonly turnTraces = new Map<number, VoiceTurnTrace>()
  /** 按委托/用户消息 ID 索引的轮次追踪映射。 */
  readonly byMessageId = new Map<string, VoiceTurnTrace>()
  /** 按会话回合号索引的轮次追踪映射。 */
  readonly bySessionTurn = new Map<number, VoiceTurnTrace>()
  private readonly marks = new Set<string>()
  private skydiveStep: { turn: number; step: number; attemptId: string; trace: VoiceTurnTrace } | undefined
  private readonly pendingInputs = new Map<string, { seq: SessionEvent['seq']; at: number }>()
  private readonly speechOnsetByItemId = new Map<string, SpeechOnset>()
  private unboundSpeechOnset: SpeechOnset | undefined
  private traceTurnSeq = 0
  private utteranceSeq = 0
  /** 当前正在组装或最近派发的用户话语状态。 */
  activeUtterance: ActiveUtterance | undefined

  constructor(
    private readonly meta: {
      readonly callId: string
      readonly t0: number
      readonly mode: () => 'session' | 'omni'
      readonly emit?: (event: VoiceSkydiveTraceEvent) => void
    },
  ) {}

  /**
   * 分配并激活一条新的用户话语状态及其轮次追踪记录。
   * @param startedAt - 话语起点时间戳。
   * @returns 新建的 `ActiveUtterance` 对象。
   */
  createUtterance(startedAt = Date.now()): ActiveUtterance {
    const utterance: ActiveUtterance = {
      id: ++this.utteranceSeq, startedAt, dispatched: false, hasAsrFinal: false, hasToolDelegation: false,
      trace: this.createTrace(startedAt),
    }
    this.activeUtterance = utterance
    return utterance
  }

  /**
   * 分配一条新的有界轮次追踪记录（最多保留 64 轮）。
   * @param startedAt - 起点时间戳。
   * @returns 新建的 `VoiceTurnTrace`。
   */
  createTrace(startedAt = Date.now()): VoiceTurnTrace {
    const turn = ++this.traceTurnSeq
    const trace: VoiceTurnTrace = { traceId: randomUUID(), turn, createdAt: startedAt, startedAt }
    setBoundedMapEntry(this.turnTraces, turn, trace, 64)
    return trace
  }

  /**
   * Attribute the first non-empty model delta to its claimed instruction, never to a later steer.
   * @param frame - Assistant stream frame emitted by the agent loop.
   */
  trackSkydiveStream(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      const trace = this.bySessionTurn.get(frame.turn)
      this.pendingInputs.clear()
      this.skydiveStep = trace?.claimedAt === undefined || trace !== this.activeUtterance?.trace ? undefined
        : { turn: frame.turn, step: frame.step, attemptId: frame.attemptId, trace }
      return
    }
    const active = this.skydiveStep
    if (!active || active.attemptId !== frame.attemptId || active.trace !== this.activeUtterance?.trace) return
    if (frame.type === 'end') {
      if (frame.outcome.kind !== 'committed' || frame.outcome.eventType !== 'assistant/message') this.skydiveStep = undefined
      return
    }
    const { trace } = active
    if (trace.firstModelDeltaAt !== undefined || this.bySessionTurn.get(active.turn) !== trace) return
    const { chunk } = frame
    if (chunk.type === 'tool-call-delta' ? !chunk.name && !chunk.argumentsDelta
      : (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') || !chunk.text) return
    trace.firstModelDeltaAt = frame.time
    this.logTrace(trace, 'first_model_delta', frame.time)
  }

  /**
   * Keep outstanding action IDs scoped to this exact step; results close even failed requests.
   * @param event - Session event emitted during the Skydive call.
   */
  trackSkydiveEvent(event: SessionEvent): void {
    const active = this.skydiveStep
    if (!active) return
    if (event.type === 'turn/end' && event.data.turn === active.turn) {
      this.skydiveStep = undefined
      this.pendingInputs.clear()
      return
    }
    if ((event.type !== 'tool/call' && event.type !== 'tool/result')
      || event.data.turn !== active.turn || event.data.step !== active.step) return
    if (event.type === 'tool/result') {
      const callId = event.data.message.source.callId
      if (event.data.message.toolCallId === callId && event.sourceEventSeqs?.length === 1
        && this.pendingInputs.get(callId)?.seq === event.sourceEventSeqs[0]) this.pendingInputs.delete(callId)
      return
    }
    const { trace } = active
    if (event.data.name !== 'avenlo_observe_act'
      || this.bySessionTurn.get(active.turn) !== trace
      || trace !== this.activeUtterance?.trace || trace.firstInputAckAt !== undefined) return
    setBoundedMapEntry(this.pendingInputs, event.data.callId, { seq: event.seq, at: event.time }, 64)
    if (trace.firstActionRequestAt !== undefined) return
    trace.firstActionRequestAt = event.time
    this.logTrace(trace, 'first_action_request', event.time)
  }

  /**
   * Input acknowledgement timestamps do not prove that the target application reacted.
   * @param callId - Foreground action tool call ID acknowledged by the backend.
   * @param at - Safe integer acknowledgement timestamp in milliseconds.
   * @param timings - Optional monotonic input-plane timings separated from ASR/model reasoning.
   * @param requestId - Optional correlation ID linking `input_ack` to async verification.
   */
  ackSkydiveInput(
    callId: string,
    at: number,
    timings?: {
      readonly fast_dispatch_received_at: number
      readonly native_dispatch_start_at?: number
      readonly native_input_ack_at?: number
    },
    requestId?: string,
  ): void {
    const active = this.skydiveStep
    const request = this.pendingInputs.get(callId)
    if (!active || !request || !Number.isSafeInteger(at) || at < request.at || active.trace !== this.activeUtterance?.trace
      || this.bySessionTurn.get(active.turn) !== active.trace || active.trace.firstInputAckAt !== undefined) return
    this.pendingInputs.clear()
    active.trace.firstInputAckAt = at
    const extras = [`sinceActionRequestMs=${at - request.at}`]
    if (requestId) extras.push(`requestId=${shortTraceId(requestId)}`)
    if (timings !== undefined) {
      if (timings.native_dispatch_start_at !== undefined) {
        extras.push(`dispatchToNativeMs=${Math.max(0, Math.round((timings.native_dispatch_start_at - timings.fast_dispatch_received_at) * 100) / 100)}`)
      }
      if (timings.native_input_ack_at !== undefined) {
        extras.push(`dispatchToAckMs=${Math.max(0, Math.round((timings.native_input_ack_at - timings.fast_dispatch_received_at) * 100) / 100)}`)
      }
    }
    this.logTrace(active.trace, 'first_input_ack', at, extras)
  }

  recordActionRequest(trace: VoiceTurnTrace, path: 'local_reflex', at = Date.now()): void {
    if (trace.firstActionRequestAt !== undefined || trace.firstInputAckAt !== undefined) return
    trace.firstActionRequestAt = at
    this.logTrace(trace, 'first_action_request', at, [`path=${path}`])
  }

  recordActionAck(
    trace: VoiceTurnTrace,
    path: 'local_reflex',
    at = Date.now(),
    requestAt?: number,
  ): void {
    if (trace.firstInputAckAt !== undefined) return
    if (requestAt !== undefined && at < requestAt) return
    trace.firstInputAckAt = at
    const extras = [`path=${path}`]
    if (requestAt !== undefined) extras.push(`sinceActionRequestMs=${at - requestAt}`)
    this.logTrace(trace, 'first_input_ack', at, extras)
  }

  /**
   * 标记当前轮次工具执行完成并记录 `tools_done` 日志。
   * @param trace - 目标追踪对象。
   * @param now - 可选完成时间戳。
   */
  markToolsDone(trace: VoiceTurnTrace | undefined, now = Date.now()): void {
    markTraceToolsDone({ ...this.meta, mode: this.meta.mode(), trace, now })
  }

  /**
   * 输出一条与当前通话和轮次关联的时延追踪日志。
   * @param trace - 目标追踪对象。
   * @param stage - 追踪阶段名。
   * @param at - 可选事件时间戳。
   * @param extras - 可选附加键值标签数组。
   */
  /** Emit a structured `route` trace event via `avenlo/skydive-trace`. */
  emitRoute(trace: VoiceTurnTrace, route: 'local_reflex' | 'agent', reason: string, at = Date.now()): void {
    this.meta.emit?.({
      traceId: trace.traceId,
      callId: this.meta.callId,
      turn: trace.turn,
      stage: 'route',
      ts: at,
      route,
      reason,
    })
  }

  logTrace(trace: VoiceTurnTrace, stage: string, at = Date.now(), extras: readonly string[] = []): void {
    logVoiceTrace({ ...this.meta, mode: this.meta.mode(), trace, stage, at, extras })
  }

  /**
   * 记录单次通话生命周期里程碑耗时日志（同名标签仅输出一次）。
   * @param label - 里程碑标签名。
   */
  mark(label: string): void {
    if (this.marks.has(label)) return
    this.marks.add(label)
    console.warn(`[avenlo-voice] +${Date.now() - this.meta.t0}ms ${label}`)
  }

  recordSpeechOnset(itemId: string | undefined, startedAt: number, controlEpoch?: number): void {
    const entry: SpeechOnset = controlEpoch === undefined ? { startedAt } : { startedAt, controlEpoch }
    const normalizedId = itemId?.trim()
    if (normalizedId) {
      this.unboundSpeechOnset = undefined
      setBoundedMapEntry(this.speechOnsetByItemId, normalizedId, entry, 64)
      return
    }
    this.unboundSpeechOnset = entry
  }

  resolveSpeechOnset(ids: readonly (string | undefined)[]): SpeechOnset | undefined {
    let startedAt: number | undefined
    let controlEpoch: number | undefined
    let hasExplicitId = false
    for (const rawId of ids) {
      const id = rawId?.trim()
      if (!id) continue
      hasExplicitId = true
      const entry = this.speechOnsetByItemId.get(id)
      if (entry === undefined) continue
      if (startedAt === undefined || entry.startedAt < startedAt) startedAt = entry.startedAt
      if (entry.controlEpoch !== undefined && (controlEpoch === undefined || entry.controlEpoch < controlEpoch)) {
        controlEpoch = entry.controlEpoch
      }
    }
    if (startedAt !== undefined) return controlEpoch === undefined ? { startedAt } : { startedAt, controlEpoch }
    return hasExplicitId ? undefined : this.unboundSpeechOnset
  }

  stampOnset(utterance: ActiveUtterance, ids: readonly (string | undefined)[]): void {
    const onset = this.resolveSpeechOnset(ids)
    if (onset?.controlEpoch !== undefined
      && (utterance.trace.controlEpoch === undefined || onset.controlEpoch < utterance.trace.controlEpoch)) {
      utterance.trace.controlEpoch = onset.controlEpoch
    }
  }

  clearSpeechOnsets(): void {
    this.speechOnsetByItemId.clear()
    this.unboundSpeechOnset = undefined
  }

  clear(): void {
    this.skydiveStep = undefined
    this.pendingInputs.clear()
    this.clearSpeechOnsets()
    this.turnTraces.clear(); this.byMessageId.clear(); this.bySessionTurn.clear(); this.activeUtterance = undefined
  }
}
