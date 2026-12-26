/**
 * Shared Omni Realtime tool-call tracker and dispatcher for Alibaba Cloud Model Studio
 * WebRTC and WebSocket transports (non-Skydive `voice_delegate_task`/`voice_end_call` and
 * legacy Omni Realtime Skydive tool-call paths; single-model Skydive uses `qwen3.8-omni-flash`).
 */
import { addBoundedSetEntry, asPlainRecord, setBoundedMapEntry } from '../host-utils.js'
import type { SkydiveToolCallResult, VoiceProviderEvents } from '../provider/types.js'
import { isExplicitVoiceHangupIntent } from '../skydive-reflex.js'
import { asError, functionCallText, stringField, type UnknownRecord } from './client-wire-helpers.js'
import {
  ALIYUN_DESKTOP_ACTION_TOOL,
  ALIYUN_TOOL_NAME,
  ALIYUN_VOICE_END_CALL_TOOL,
  buildAliyunFunctionCallOutput,
  buildAliyunResponseCreate,
} from './protocol.js'
import type { AliyunResponseTracker } from './response-tracker.js'

const SKYDIVE_OMNI_TOOLS: ReadonlySet<string> = new Set([ALIYUN_TOOL_NAME, ALIYUN_DESKTOP_ACTION_TOOL])
const MAX_TRACKED_MAP_SIZE = 256
const MAX_DEDUP_SET_SIZE = 128
const NON_SKYDIVE_HANGUP_REJECT_HINT = 'The user did not ask to hang up; keep the call active and respond normally.'

/** Typed rejection reasons returned to Omni Realtime models for `voice_end_call` or legacy Skydive tool calls. */
export type SkydiveToolRejectReason =
  | 'input_inactive'
  | 'no_user_speech'
  | 'superseded'
  | 'interrupted'
  | 'no_verified_speech'
  | 'already_claimed'
  | 'already_executed'
  | 'user_negated_action'
  | 'read_only_query'
  | 'no_hangup_intent'
  | 'unsafe_or_invalid'
  | 'unknown_tool'
  | 'unhandled_tool'
  | 'no_handler'
  | 'session_not_ready'
  | 'tool_error'

/** Format a canonical JSON rejection payload for Skydive realtime tool calls. */
export function skydiveToolRejectedJson(reason: SkydiveToolRejectReason, hint?: string): string {
  return JSON.stringify(hint === undefined ? { status: 'rejected', reason } : { status: 'rejected', reason, hint })
}

export const UNHANDLED_SKYDIVE_TOOL_OUTPUT = skydiveToolRejectedJson('unhandled_tool')

/** Return `true` when `toolName` is handled directly by {@link SkydiveOmniBrain}. */
export function isSkydiveOmniToolName(toolName: string | undefined): toolName is string {
  return toolName !== undefined && SKYDIVE_OMNI_TOOLS.has(toolName)
}

function rawFunctionCallArgs(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}

function parseVoiceEndCallReason(rawArgs: unknown): string {
  if (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)) {
    const reason = (rawArgs as Record<string, unknown>).reason
    return typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : 'user_requested'
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArgs)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const reason = (parsed as Record<string, unknown>).reason
        return typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : 'user_requested'
      }
    } catch {
      const trimmed = rawArgs.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return 'user_requested'
}

function safeSendFrame(
  send: (payload: Record<string, unknown>) => void | Promise<void>,
  payload: Record<string, unknown>,
  warnLabel: string,
  frameLabel: string,
): void {
  try {
    const pending = send(payload)
    if (pending !== undefined) {
      void pending.catch((error: unknown) => {
        console.warn(`[avenlo-voice] ${warnLabel} ${frameLabel} failed: ${asError(error).message}`)
      })
    }
  } catch (error: unknown) {
    console.warn(`[avenlo-voice] ${warnLabel} ${frameLabel} failed: ${asError(error).message}`)
  }
}

export interface DispatchSkydiveToolCallOptions {
  readonly callId: string
  readonly name: string
  readonly args: unknown
  readonly speechItemId?: string
  readonly responseId?: string
  readonly signal?: AbortSignal
  readonly onSettled?: () => void
  readonly acknowledgedCalls: Set<string>
  readonly maxDedupSize: number
  readonly events: VoiceProviderEvents
  readonly send: (payload: Record<string, unknown>) => void | Promise<void>
  readonly requestResponseCreate?: () => void
  readonly warnLabel: string
}

/**
 * Execute one Skydive Omni tool call immediately on `function_call_arguments.done`,
 * post `function_call_output`, and trigger `response.create` only when `continue` is `true`.
 */
export function dispatchSkydiveToolCall(options: DispatchSkydiveToolCallOptions): void {
  const {
    callId, name, args, speechItemId, responseId, signal, onSettled,
    acknowledgedCalls, maxDedupSize, events, send, requestResponseCreate, warnLabel,
  } = options
  let settled = false
  const finish = (): void => {
    if (settled) return
    settled = true
    onSettled?.()
  }
  if (signal?.aborted) {
    finish()
    return
  }
  if (acknowledgedCalls.has(callId)) {
    finish()
    return
  }
  addBoundedSetEntry(acknowledgedCalls, callId, maxDedupSize)
  if (events.onSkydiveToolCall === undefined) {
    safeSendFrame(send, buildAliyunFunctionCallOutput(callId, skydiveToolRejectedJson('no_handler')), warnLabel, 'function_call_output')
    finish()
    return
  }
  const request = {
    callId,
    name,
    args: rawFunctionCallArgs(args),
    ...(speechItemId !== undefined ? { speechItemId } : {}),
    ...(responseId !== undefined ? { responseId } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
  void Promise.resolve()
    .then((): Promise<SkydiveToolCallResult> | SkydiveToolCallResult => events.onSkydiveToolCall?.(request)
      ?? { output: skydiveToolRejectedJson('no_handler'), continue: false })
    .catch((error: unknown): SkydiveToolCallResult => {
      console.warn(`[avenlo-voice] ${warnLabel} skydive tool call failed: ${asError(error).message}`)
      return { output: skydiveToolRejectedJson('tool_error'), continue: false }
    })
    .then((result: SkydiveToolCallResult) => {
      const hold = result.holdSignalUntil
      try {
        if (!signal?.aborted) {
          safeSendFrame(send, buildAliyunFunctionCallOutput(callId, result.output), warnLabel, 'function_call_output')
          if (result.continue) {
            if (requestResponseCreate !== undefined) requestResponseCreate()
            else safeSendFrame(send, buildAliyunResponseCreate(), warnLabel, 'response.create')
          }
        }
      } finally {
        if (hold !== undefined) void Promise.resolve(hold).then(finish, finish)
        else finish()
      }
    })
    .catch(() => { finish() })
}

/** Resolve and cache the active user speech item ID for a non-client, non-finished realtime response. */
export function resolveAliyunResponseSpeechItemId(input: {
  readonly responseId: string | undefined
  readonly clientResponseIds: ReadonlySet<string>
  readonly toolCalls: AliyunToolCallTracker
  readonly responseSpeechItems: Map<string, { readonly itemId: string; readonly speechSeq: number }>
  readonly currentSpeechItemId: string | undefined
  readonly speechSeq: number
}): string | undefined {
  const { responseId, clientResponseIds, toolCalls, responseSpeechItems, currentSpeechItemId, speechSeq } = input
  if (responseId !== undefined && (clientResponseIds.has(responseId) || toolCalls.isResponseFinished(responseId))) {
    return undefined
  }
  const boundSpeech = responseId !== undefined ? responseSpeechItems.get(responseId) : undefined
  const speechItemId = (boundSpeech?.itemId ?? currentSpeechItemId)?.trim()
  if (!speechItemId) return undefined
  if (responseId !== undefined && !responseSpeechItems.has(responseId)) {
    setBoundedMapEntry(responseSpeechItems, responseId, { itemId: speechItemId, speechSeq }, MAX_TRACKED_MAP_SIZE)
  }
  return speechItemId
}

/**
 * Request a follow-up `response.create` after a Skydive tool rejection/denial across both
 * WS and WebRTC: queues behind active responses and degrades outbound failures to warn-only.
 */
export function requestAliyunToolContinuationCreate(input: {
  readonly isClosed: () => boolean
  readonly responses: AliyunResponseTracker
  readonly markWarnOnlyPending: () => void
  readonly scheduleRetry: () => void
  readonly dispatchCreate: (onError: (err: unknown) => void) => void
  readonly warnLabel: string
}): void {
  if (input.isClosed()) return
  if (input.responses.isServerBusy() || input.responses.hasPendingSpeakable()) {
    if (!input.responses.hasPendingSpeakable()) {
      input.responses.resetBusyAttempts()
      input.markWarnOnlyPending()
      input.scheduleRetry()
    }
    return
  }
  input.responses.clearPendingSpeakable()
  input.responses.resetBusyAttempts()
  input.dispatchCreate((err) => {
    console.warn(`[avenlo-voice] ${input.warnLabel} response.create failed: ${asError(err).message}`)
  })
}

export interface AliyunToolCallHost {
  readonly skydive: boolean
  readonly warnLabel: string
  readonly events: VoiceProviderEvents
  readonly speechSeq: number
  readonly currentVisibleResponseId: () => string | undefined
  readonly isCancelledPayload: (payload: UnknownRecord) => boolean
  readonly resolveSpeechItemId: (responseId: string | undefined) => string | undefined
  readonly latestVerifiedUserTranscript?: () => string | undefined
  readonly send: (payload: Record<string, unknown>) => void | Promise<void>
  readonly requestResponseCreate: () => void
}

/**
 * Shared protocol state machine for `output_item.added`/`.done`, `function_call_arguments.done`,
 * finished-response suppression, and `response.done` tool-call flushing across WS and WebRTC.
 */
export class AliyunToolCallTracker {
  readonly #pendingFunctionCalls = new Map<string, string[]>()
  readonly #callToolMeta = new Map<string, { readonly name: string; readonly responseId?: string; readonly speechSeq: number }>()
  readonly #acknowledgedCalls = new Set<string>()
  readonly #finishedResponses = new Set<string>()
  readonly #inFlightTools = new Map<string, Set<AbortController>>()

  isResponseFinished(responseId: string | undefined): boolean {
    return responseId !== undefined && this.#finishedResponses.has(responseId)
  }

  /** Abort in-flight Skydive tool calls owned by `responseIds` (or all in-flight calls when omitted). */
  abortInFlightTools(responseIds?: string | readonly string[], includeUnbound = false): void {
    if (responseIds === undefined) {
      for (const bucket of this.#inFlightTools.values()) {
        for (const ctrl of bucket) ctrl.abort()
      }
      this.#inFlightTools.clear()
      return
    }
    const keys = typeof responseIds === 'string' ? [responseIds] : [...responseIds]
    if (includeUnbound) keys.push('__unbound__')
    for (const key of keys) {
      const bucket = this.#inFlightTools.get(key)
      if (bucket === undefined) continue
      this.#inFlightTools.delete(key)
      for (const ctrl of bucket) ctrl.abort()
    }
  }

  markResponseFinished(responseId: string | undefined): void {
    if (responseId === undefined) return
    addBoundedSetEntry(this.#finishedResponses, responseId, MAX_DEDUP_SET_SIZE)
    for (const [key, entry] of this.#callToolMeta) {
      if (entry.responseId === responseId) this.#callToolMeta.delete(key)
    }
  }

  clearPendingFunctionCalls(): void {
    this.#pendingFunctionCalls.clear()
  }

  clear(keepAcknowledged = false): void {
    this.abortInFlightTools()
    this.#pendingFunctionCalls.clear()
    this.#callToolMeta.clear()
    this.#finishedResponses.clear()
    if (!keepAcknowledged) this.#acknowledgedCalls.clear()
  }

  recordOutputItemAdded(
    payload: UnknownRecord,
    currentVisibleResponseId: () => string | undefined,
    isCancelledPayload: (p: UnknownRecord) => boolean,
    speechSeq: number,
  ): void {
    const explicitResponseId = stringField(payload, 'response_id')
    if (this.isResponseFinished(explicitResponseId) || isCancelledPayload(payload)) return
    const item = asPlainRecord(payload.item)
    if (item === undefined || stringField(item, 'type') !== 'function_call') return
    const fnRecord = asPlainRecord(item.function)
    const toolName = stringField(item, 'name')
      ?? (fnRecord !== undefined ? stringField(fnRecord, 'name') : undefined)
      ?? stringField(payload, 'name')
    if (!toolName) return
    const callId = stringField(item, 'call_id')
    const outputItemId = stringField(item, 'id')
    const responseId = explicitResponseId ?? currentVisibleResponseId()
    const meta = { name: toolName, speechSeq, ...(responseId !== undefined ? { responseId } : {}) }
    if (callId) setBoundedMapEntry(this.#callToolMeta, callId, meta, MAX_TRACKED_MAP_SIZE)
    if (outputItemId) setBoundedMapEntry(this.#callToolMeta, outputItemId, meta, MAX_TRACKED_MAP_SIZE)
  }

  handleOutputItemDone(payload: UnknownRecord, host: AliyunToolCallHost): void {
    const item = asPlainRecord(payload.item)
    if (item === undefined || stringField(item, 'type') !== 'function_call' || item.arguments === undefined) return
    const callId = stringField(item, 'call_id')
    if (!callId || this.#acknowledgedCalls.has(callId)) return
    for (const pending of this.#pendingFunctionCalls.values()) {
      if (pending.includes(callId)) return
    }
    const outputItemId = stringField(item, 'id')
    const fnRecord = asPlainRecord(item.function)
    const toolName = stringField(item, 'name')
      ?? (fnRecord !== undefined ? stringField(fnRecord, 'name') : undefined)
      ?? stringField(payload, 'name')
    const responseId = stringField(payload, 'response_id')
    this.handleFunctionCall({
      call_id: callId,
      arguments: item.arguments,
      ...(outputItemId === undefined ? {} : { item_id: outputItemId }),
      ...(toolName === undefined ? {} : { name: toolName }),
      ...(responseId === undefined ? {} : { response_id: responseId }),
    }, host)
  }

  #dispatchTrackedToolCall(
    callId: string,
    toolName: string,
    args: unknown,
    responseId: string | undefined,
    host: AliyunToolCallHost,
  ): void {
    const speechItemId = host.resolveSpeechItemId(responseId)
    const bucketKey = responseId ?? '__unbound__'
    const ctrl = new AbortController()
    let bucket = this.#inFlightTools.get(bucketKey)
    if (bucket === undefined) {
      if (this.#inFlightTools.size >= MAX_TRACKED_MAP_SIZE) {
        const oldest = this.#inFlightTools.entries().next().value
        if (oldest !== undefined) {
          const [oldestKey, oldestBucket] = oldest
          this.#inFlightTools.delete(oldestKey)
          for (const oldCtrl of oldestBucket) oldCtrl.abort()
        }
      }
      bucket = new Set<AbortController>()
      this.#inFlightTools.set(bucketKey, bucket)
    }
    bucket.add(ctrl)
    dispatchSkydiveToolCall({
      callId,
      name: toolName,
      args,
      ...(speechItemId !== undefined ? { speechItemId } : {}),
      ...(responseId !== undefined ? { responseId } : {}),
      signal: ctrl.signal,
      onSettled: () => {
        const currentBucket = this.#inFlightTools.get(bucketKey)
        if (currentBucket === undefined) return
        currentBucket.delete(ctrl)
        if (currentBucket.size === 0) this.#inFlightTools.delete(bucketKey)
      },
      acknowledgedCalls: this.#acknowledgedCalls,
      maxDedupSize: MAX_DEDUP_SET_SIZE,
      events: host.events,
      send: host.send,
      requestResponseCreate: host.requestResponseCreate,
      warnLabel: host.warnLabel,
    })
  }

  handleFunctionCall(payload: UnknownRecord, host: AliyunToolCallHost): void {
    const callId = stringField(payload, 'call_id')
    if (callId === undefined || callId.length === 0) return
    const outputItemId = stringField(payload, 'item_id')
    const meta = this.#callToolMeta.get(callId)
      ?? (outputItemId !== undefined ? this.#callToolMeta.get(outputItemId) : undefined)
    this.#callToolMeta.delete(callId)
    if (outputItemId !== undefined) this.#callToolMeta.delete(outputItemId)
    const explicitResponseId = stringField(payload, 'response_id') ?? meta?.responseId
    if (this.isResponseFinished(explicitResponseId)) return
    if (explicitResponseId === undefined && meta !== undefined && meta.speechSeq !== host.speechSeq) return
    const effectivePayload = explicitResponseId !== undefined && stringField(payload, 'response_id') === undefined
      ? { ...payload, response_id: explicitResponseId }
      : payload
    if (host.isCancelledPayload(effectivePayload)) return
    const toolName = stringField(payload, 'name') ?? meta?.name
    const responseId = explicitResponseId ?? host.currentVisibleResponseId()
    if (this.isResponseFinished(responseId)) return

    if (toolName === ALIYUN_VOICE_END_CALL_TOOL) {
      if (host.skydive || host.events.onSkydiveToolCall !== undefined) {
        this.#dispatchTrackedToolCall(callId, toolName, payload.arguments, responseId, host)
        return
      }
      if (this.#acknowledgedCalls.has(callId)) return
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      const verified = host.latestVerifiedUserTranscript?.()?.trim() ?? ''
      if (!verified || !isExplicitVoiceHangupIntent(verified)) {
        safeSendFrame(
          host.send,
          buildAliyunFunctionCallOutput(callId, skydiveToolRejectedJson('no_hangup_intent', NON_SKYDIVE_HANGUP_REJECT_HINT)),
          host.warnLabel,
          'end-call reject output',
        )
        host.requestResponseCreate()
        return
      }
      host.events.onEndCallRequested?.(callId, parseVoiceEndCallReason(payload.arguments))
      safeSendFrame(host.send, buildAliyunFunctionCallOutput(callId, '{"status":"hanging_up"}'), host.warnLabel, 'end-call output')
      return
    }
    if (host.skydive && isSkydiveOmniToolName(toolName)) {
      this.#dispatchTrackedToolCall(callId, toolName, payload.arguments, responseId, host)
      return
    }
    if (!host.skydive) {
      if (toolName !== ALIYUN_TOOL_NAME) {
        if (this.#acknowledgedCalls.has(callId)) return
        addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
        safeSendFrame(host.send, buildAliyunFunctionCallOutput(callId, skydiveToolRejectedJson('unknown_tool')), host.warnLabel, 'function_call_output')
        return
      }
      if (this.#acknowledgedCalls.has(callId)) return
      if (responseId !== undefined && this.#pendingFunctionCalls.get(responseId)?.includes(callId)) return
      host.events.onEvent({
        type: 'delegation.created',
        item: {
          type: 'delegation',
          target: 'client',
          id: callId,
          content: [{ type: 'input_text', text: functionCallText(payload.arguments) }],
        },
      })
      if (responseId === undefined) {
        addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
        safeSendFrame(host.send, buildAliyunFunctionCallOutput(callId), host.warnLabel, 'function_call_output')
        return
      }
    }
    if (responseId === undefined) return
    const pending = this.#pendingFunctionCalls.get(responseId) ?? []
    if (pending.includes(callId) || this.#acknowledgedCalls.has(callId)) return
    pending.push(callId)
    setBoundedMapEntry(this.#pendingFunctionCalls, responseId, pending, MAX_TRACKED_MAP_SIZE)
  }

  flushFunctionCalls(
    responseId: string | undefined,
    response: UnknownRecord | undefined,
    wasCancelled: boolean,
    skydive: boolean,
    send: (payload: Record<string, unknown>) => void | Promise<void>,
    warnLabel: string,
    abortTools = true,
  ): void {
    const status = response === undefined ? undefined : stringField(response, 'status')
    const cancelled = wasCancelled || status === 'cancelled' || status === 'failed' || status === 'incomplete'
    const ids = responseId === undefined ? [] : this.#pendingFunctionCalls.get(responseId) ?? []
    if (responseId !== undefined) this.#pendingFunctionCalls.delete(responseId)
    if (cancelled) {
      if (abortTools) this.abortInFlightTools(responseId === undefined ? '__unbound__' : responseId, responseId !== undefined)
      return
    }
    for (const callId of ids) {
      if (this.#acknowledgedCalls.has(callId)) continue
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      const output = skydive ? UNHANDLED_SKYDIVE_TOOL_OUTPUT : undefined
      safeSendFrame(send, buildAliyunFunctionCallOutput(callId, output), warnLabel, 'function_call_output')
    }
  }
}
