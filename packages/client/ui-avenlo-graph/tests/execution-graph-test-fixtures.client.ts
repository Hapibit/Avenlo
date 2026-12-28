import type { SessionEventLike, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'

type ToolCallIdArg = Extract<SessionEventLike, { type: 'tool/call' }>['data']['callId']

export const turnStart = (seq: number, time: number, turn: number): SessionEventLikeEntry => ({
  type: 'event',
  event: { type: 'turn/start', seq: SessionSeq(seq), time, data: { turn } },
})

export const stepStart = (seq: number, time: number, turn: number, step: number): SessionEventLikeEntry => ({
  type: 'event',
  event: { type: 'step/start', seq: SessionSeq(seq), time, data: { turn, step } },
})

export const userMessage = (seq: number, time: number, text: string): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'user/message',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: { role: 'user', id: `u-${seq}` as never, content: [{ type: 'text', text }], source: { kind: 'user' } },
  },
})

export function assistantMessage(
  seq: number,
  time: number,
  turn: number,
  step: number,
  options: {
    readonly text?: string
    readonly reasoning?: string
    readonly calls?: readonly { readonly id: string; readonly name: string; readonly args: string }[]
    readonly interrupted?: true
  } = {},
): SessionEventLikeEntry {
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-call'; id: ToolCallIdArg; name: string; arguments: string }
  > = []
  if (options.reasoning !== undefined) content.push({ type: 'reasoning', text: options.reasoning })
  if (options.text !== undefined) content.push({ type: 'text', text: options.text })
  for (const call of options.calls ?? []) {
    content.push({ type: 'tool-call', id: call.id as ToolCallIdArg, name: call.name, arguments: call.args })
  }
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: SessionSeq(seq),
      time,
      surfaceOp: 'append',
      data: {
        turn,
        step,
        message: {
          role: 'assistant',
          id: `a-${seq}` as never,
          content,
          source: { kind: 'model', provider: 'mock', model: 'mock' },
        },
        stream: [],
        ...(options.interrupted === true ? { interrupted: true as const } : {}),
      },
    },
  }
}

export const assistantLiveChunk = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  text: string,
  kind: 'text-delta' | 'reasoning-delta' = 'text-delta',
): SessionEventLikeEntry => ({
  type: 'transient',
  event: {
    type: 'assistant/live-chunk',
    seq,
    time,
    data: {
      attemptId: `att-${turn}-${step}` as never,
      turn,
      step,
      chunk: { type: kind, index: 0, text },
    },
  },
})

export const toolCallEvent = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  name: string,
  args: string,
): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'tool/call',
    seq: SessionSeq(seq),
    time,
    data: { turn, step, callId: callId as ToolCallIdArg, name, arguments: args },
  },
})

export const toolResultEvent = (
  seq: number,
  time: number,
  turn: number,
  step: number,
  callId: string,
  text: string,
  options: { readonly isError?: boolean; readonly reason?: string } = {},
): SessionEventLikeEntry => ({
  type: 'event',
  event: {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: {
        role: 'tool',
        toolCallId: callId as ToolCallIdArg,
        id: `tr-${seq}` as never,
        content: [{ type: 'text', text }],
        isError: options.isError === true,
        source: { kind: 'tool', callId: callId as ToolCallIdArg },
      },
      ...(options.isError === true && options.reason !== undefined
        ? { error: { name: 'ToolError', code: 'E_TOOL', reason: options.reason } }
        : {}),
    },
  },
})
