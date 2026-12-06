/**
 * Promoted Chat Conversation Node Definition for `avenlo_explain_widget`.
 * Materializes a `groupTree: 'turn'` Chat node (`'avenlo-explain'`) so interactive widgets remain visible
 * on the main chat surface instead of collapsing into `已调用工具` or completed-turn process drawers.
 * Never claims events with `exclusive: true`, preserving `toolDefinition`, `turnProcess`, and `turnTail`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/explain-definition
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ChatConversationViewNode, ChatNode, ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationLocation,
  ConversationMatch,
  ConversationNodeContext,
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import { EXPLAIN_WIDGET_TOOL_NAME, parseExplainWidgetMeta } from './frame.ts'

/** Chat node renderer key registered on `'conversation.chat.node'`. */
export const EXPLAIN_CHAT_NODE_KIND = 'avenlo-explain'

/** Lifecycle stage carried by a promoted `'avenlo-explain'` Chat node. */
export type ExplainChatCallStage =
  | {
    readonly phase: 'preparing'
    readonly callId: string
    readonly argsRaw?: string
  }
  | {
    readonly phase: 'start'
    readonly callId: string
    readonly argsRaw: string
  }
  | {
    readonly phase: 'result'
    readonly callId: string
    readonly argsRaw?: string
    readonly content: ToolResultNode['content']
    readonly isError: boolean
    readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
    readonly meta?: unknown
  }

/** Renderer payload stored on `ChatNode<'avenlo-explain'>`. */
export interface ExplainChatData {
  /** Folded `preparing`, `start`, or settled `result` state for one `avenlo_explain_widget` call. */
  readonly call: ExplainChatCallStage
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** Promoted interactive explanation widget card standing outside folded tool drawers. */
    'avenlo-explain': ExplainChatData
  }
}

/** Deterministic fold state for one `(avenlo-explain, callId)` Context. */
export interface ExplainNodeState {
  /** Current stage of the matched `avenlo_explain_widget` call. */
  readonly call: ExplainChatCallStage
  /** Result sequence number when settled, used only when `start` is outside a paged tail window. */
  readonly resultSeq?: number
}

function resolveContextLocation(
  context: ConversationNodeContext<ExplainNodeState | undefined>,
): ConversationLocation {
  return context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' }
}

function interruptionAt(
  context: ConversationNodeContext<ExplainNodeState | undefined>,
): { seq: number; time: number } | undefined {
  const location = context.start?.location
  if (location?.kind === 'step' && location.step.status === 'closed') return location.step.end
  if ((location?.kind === 'step' || location?.kind === 'turn') && location.turn.status === 'closed') {
    return location.turn.end
  }
  return undefined
}

function applyChunkMatch(previous: ExplainNodeState | undefined, match: ConversationMatch): ExplainNodeState | undefined {
  if (match.event.type !== 'assistant/live-chunk') return previous
  const chunk = match.event.data.chunk
  if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
    if (chunk.block.name !== EXPLAIN_WIDGET_TOOL_NAME) return previous
    if (previous !== undefined && previous.call.phase !== 'preparing') return previous
    return {
      call: {
        phase: 'preparing',
        callId: String(chunk.block.id),
        argsRaw: chunk.block.arguments,
      },
    }
  }
  if (chunk.type !== 'tool-call-delta') return previous
  if (previous === undefined) {
    if (chunk.name !== EXPLAIN_WIDGET_TOOL_NAME) return undefined
    return {
      call: {
        phase: 'preparing',
        callId: String(chunk.id),
        argsRaw: chunk.argumentsDelta,
      },
    }
  }
  if (previous.call.phase !== 'preparing') return previous
  return {
    call: {
      phase: 'preparing',
      callId: previous.call.callId,
      argsRaw: `${previous.call.argsRaw ?? ''}${chunk.argumentsDelta}`,
    },
  }
}

function startCallState(match: ConversationMatch): ExplainNodeState {
  if (match.event.type !== 'tool/call') {
    throw new Error('avenlo-explain startCallState requires tool/call')
  }
  return {
    call: {
      phase: 'start',
      callId: String(match.event.data.callId),
      argsRaw: match.event.data.arguments,
    },
  }
}

function settleResultState(
  match: ConversationMatch,
  previous?: ExplainChatCallStage,
): ExplainNodeState | undefined {
  if (match.event.type !== 'tool/result') return undefined
  const message = match.event.data.message
  const argsRaw = previous?.argsRaw
  return {
    resultSeq: match.event.seq,
    call: {
      phase: 'result',
      callId: String(message.source.callId),
      ...(argsRaw === undefined ? {} : { argsRaw }),
      content: message.content,
      isError: message.isError === true,
      ...(match.event.data.error === undefined ? {} : { error: match.event.data.error }),
      ...(match.event.data.meta === undefined ? {} : { meta: match.event.data.meta }),
    },
  }
}

function fallbackResultState(
  context: ConversationNodeContext<ExplainNodeState | undefined>,
): ExplainNodeState | undefined {
  const resultMatch = context.matches.find(
    candidate =>
      candidate.event.type === 'tool/result'
      && parseExplainWidgetMeta(candidate.event.data.meta) !== null,
  )
  return resultMatch === undefined ? undefined : settleResultState(resultMatch)
}

const MAX_PREPARING_EXPLAIN_CALLS = 256
const preparingExplainCallIds = new Set<string>()

function trackPreparingExplainCallId(callId: string): void {
  if (preparingExplainCallIds.has(callId)) return
  if (preparingExplainCallIds.size >= MAX_PREPARING_EXPLAIN_CALLS) {
    const oldest = preparingExplainCallIds.values().next().value
    if (oldest !== undefined) preparingExplainCallIds.delete(oldest)
  }
  preparingExplainCallIds.add(callId)
}

/**
 * Non-exclusive Conversation Node Definition promoting `avenlo_explain_widget` onto the main Chat flow
 * with `groupTree: 'turn'` and `anchorSeq = start.event.seq`.
 */
export const explainWidgetDefinition: ConversationNodeDefinition<ExplainNodeState | undefined> = {
  kind: EXPLAIN_CHAT_NODE_KIND,
  target: 'chat',
  match(event) {
    if (event.type === 'assistant/live-chunk') {
      const chunk = event.data.chunk
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        const callId = String(chunk.block.id)
        preparingExplainCallIds.delete(callId)
        return chunk.block.name === EXPLAIN_WIDGET_TOOL_NAME
          ? { id: callId, role: 'start' }
          : null
      }
      if (chunk.type === 'tool-call-delta') {
        const callId = String(chunk.id)
        if (chunk.name !== undefined && chunk.name !== '') {
          if (chunk.name === EXPLAIN_WIDGET_TOOL_NAME) {
            trackPreparingExplainCallId(callId)
            return { id: callId, role: 'start' }
          }
          preparingExplainCallIds.delete(callId)
          return null
        }
        return preparingExplainCallIds.has(callId)
          ? { id: callId, role: 'update' }
          : null
      }
      return null
    }
    if (event.type === 'tool/call') {
      const callId = String(event.data.callId)
      preparingExplainCallIds.delete(callId)
      return event.data.name === EXPLAIN_WIDGET_TOOL_NAME
        ? { id: callId, role: 'start' }
        : null
    }
    if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) {
      const callId = String(event.data.message.source.callId)
      preparingExplainCallIds.delete(callId)
      return { id: callId, role: 'update' }
    }
    return null
  },
  start(_context, match) {
    if (match.event.type === 'tool/call') {
      return startCallState(match)
    }
    return applyChunkMatch(undefined, match)
  },
  update(context, match) {
    if (match.event.type === 'assistant/live-chunk') {
      return applyChunkMatch(context.state, match)
    }
    if (match.event.type === 'tool/call') {
      if (context.state?.call.phase === 'result') {
        return {
          ...context.state,
          call: { ...context.state.call, argsRaw: match.event.data.arguments },
        }
      }
      return startCallState(match)
    }
    if (match.event.type === 'tool/result') {
      if (context.state === undefined) return undefined
      return settleResultState(match, context.state.call) ?? context.state
    }
    return context.state
  },
  publication: match => (match.event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate'),
  buildViewNode(context): ChatConversationViewNode | null {
    const current = context.current.get('chat') as ChatNode<'avenlo-explain'> | null | undefined
    const state = context.state ?? fallbackResultState(context)
    if (state === undefined) {
      if (current === null || current === undefined) return null
      return current.visibility === 'hidden' ? current : { ...current, visibility: 'hidden' }
    }
    const interrupted = interruptionAt(context)
    const effectiveCall: ExplainChatCallStage =
      state.call.phase === 'start' && interrupted !== undefined
        ? {
          phase: 'result',
          callId: state.call.callId,
          argsRaw: state.call.argsRaw,
          content: [],
          isError: true,
          error: { name: 'Interrupted', code: 'interrupted' },
        }
        : state.call
    const anchorSeq = context.start?.event.seq
      ?? state.resultSeq
      ?? context.matches[0]?.event.seq
      ?? 0
    const visibility = effectiveCall.phase === 'preparing' && interrupted !== undefined ? 'hidden' : 'visible'
    const location = resolveContextLocation(context)
    const data: ExplainChatData =
      current !== null && current !== undefined && current.data.call === effectiveCall
        ? current.data
        : { call: effectiveCall }
    if (
      current !== null
      && current !== undefined
      && current.data === data
      && current.anchorSeq === anchorSeq
      && current.visibility === visibility
      && current.location === location
      && current.groupTree === 'turn'
    ) {
      return current
    }
    const nextNode: ChatNode<'avenlo-explain'> = {
      key: context.key,
      kind: EXPLAIN_CHAT_NODE_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq,
      location,
      visibility,
      groupTree: 'turn',
      data,
    }
    return nextNode
  },
}

/**
 * Register {@link explainWidgetDefinition} onto `ctx.uiConversation.events` using exact event-type routing.
 * @param ctx - Client application context with `uiConversation` mounted.
 * @returns Idempotent disposer removing the Definition.
 */
export function registerExplainConversationNode(ctx: Context): () => void {
  const match = explainWidgetDefinition.match.bind(explainWidgetDefinition)
  return ctx.uiConversation.events.register({
    ...explainWidgetDefinition,
    match: {
      'assistant/live-chunk': match,
      'tool/call': match,
      'tool/result': match,
    },
  })
}
