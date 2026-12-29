import type { Context } from '@deepseek-ai/cordis'
import type {
  AssistantBlock, ConversationLocation, ConversationMatch,
  ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { AssistantChatData } from '../contract/chat-nodes.ts'
import { CHAT_SYNTHETIC_SEQ_OFFSETS, chatNode } from './common.ts'
import {
  emptyAssistantBlock, toAssistantBlock, toAssistantBlocks,
} from './event-projection.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Streaming, settled, or interrupted Assistant step. */
    'assistant-step': AssistantChatData
  }
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationStepDataMap {
    /** Streaming, settled, or interrupted Assistant material for this Step. */
    'assistant-step': AssistantChatData
  }
}

interface AssistantState {
  readonly turn: number
  readonly step: number
  readonly blocks: readonly (AssistantBlock | undefined)[]
  /** Missing indices are invisible; same-kind appends preserve already-visible blocks. */
  readonly visibleByIndex: readonly boolean[]
  readonly visibleBlocks: number
  readonly firstVisibleSeq: number | undefined
  readonly firstVisibleTime: number | undefined
  readonly final: ConversationMatch | undefined
  readonly usage: unknown
}

function initialState(turn: number, step: number): AssistantState {
  return {
    turn,
    step,
    blocks: [],
    visibleByIndex: [],
    visibleBlocks: 0,
    firstVisibleSeq: undefined,
    firstVisibleTime: undefined,
    final: undefined,
    usage: undefined,
  }
}

function compactBlocks(blocks: readonly (AssistantBlock | undefined)[]): AssistantBlock[] {
  return blocks.filter((block): block is AssistantBlock => block !== undefined)
}

function blockIsVisible(block: AssistantBlock | undefined): boolean {
  if (block === undefined || block.kind === 'tool-call') return false
  if (block.kind === 'text' || block.kind === 'reasoning') return block.text.trim() !== ''
  return true
}

function hasVisibleContent(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some(blockIsVisible)
}

function stripLeadingSpokenRun(
  blocks: readonly AssistantBlock[],
  start: number,
  end: number,
  incomplete: boolean,
): readonly AssistantBlock[] | undefined {
  const head = blocks[start]
  // Fences, inline code, indented code and prose mentioning the tag are literal Markdown.
  if (head?.kind !== 'text' || !/^(?:[ \t]*\r?\n)* {0,3}<(?=s|$)/iu.test(head.text)) return undefined
  let text = head.text
  for (let i = start + 1; i < end; i++) {
    const next = blocks[i]
    if (next?.kind !== 'text') break
    text += next.text
  }
  const content = text.trimStart()
  const open = /^<spoken(?:\s+[^>]*)?\s*>/iu.exec(content)
  if (!open && !(incomplete && content.length <= 32 && /^<(?:s(?:p(?:o(?:k(?:e(?:n(?:\s+[^>]*)?)?)?)?)?)?)?$/iu.test(content.trimEnd()))) {
    return undefined
  }
  const bodyStart = open ? text.length - content.length + open[0].length : text.length
  const close = /<\/spoken\s*>/iu.exec(text.slice(bodyStart))
  const closeIndex = close ? bodyStart + close.index : -1
  // Hold an unfinished closing delimiter until its final delta arrives.
  const tail = close ? -1 : text.lastIndexOf('<')
  const partial = incomplete && tail >= bodyStart && text.length - tail <= 16
    && '</spoken>'.startsWith(text.slice(tail).trimEnd().toLowerCase())
  const bodyEnd = close ? closeIndex : (partial ? tail : text.length)
  const after = close ? closeIndex + close[0].length : text.length
  const result = blocks.slice()
  let offset = 0
  for (let i = start; i < end && offset < after; i++) {
    const block = blocks[i]
    if (block?.kind !== 'text') break
    const body = block.text.slice(Math.max(0, bodyStart - offset), Math.max(0, bodyEnd - offset))
    result[i] = { kind: 'text', text: body + block.text.slice(after - offset) }
    offset += block.text.length
  }
  return result
}

/** Strip `<spoken>` envelopes across Chat text runs (including after tool calls); Session keeps original text. */
function chatProse(blocks: readonly AssistantBlock[], incomplete: boolean): readonly AssistantBlock[] {
  let current = blocks
  let i = 0
  while (i < current.length) {
    const block = current[i]
    if (block?.kind !== 'text' || block.text.trimStart().length === 0) {
      i += 1
      continue
    }
    let end = i + 1
    while (end < current.length && current[end]?.kind === 'text') end += 1
    const updated = stripLeadingSpokenRun(current, i, end, incomplete)
    if (updated !== undefined) current = updated
    i = end
  }
  return current
}

function hasInterruptionEvidence(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some((block) => {
    if (block.kind === 'text' || block.kind === 'reasoning') return block.text.trim() !== ''
    return true
  })
}

function updateChunk(
  state: AssistantState,
  chunk: StreamChunk,
  seq: number,
  time: number,
): AssistantState {
  if (chunk.type === 'tool-call-delta') {
    const previous = state.blocks[chunk.index]
    if (previous?.kind === 'tool-call' && previous.callId !== ''
      && (chunk.name === undefined || chunk.name === previous.name)) return state
  }
  const blocks = [...state.blocks]
  let changedIndex = -1
  let previousVisible = false
  let nextVisible = false
  switch (chunk.type) {
    case 'block-start':
      changedIndex = chunk.index
      previousVisible = state.visibleByIndex[chunk.index] === true
      blocks[chunk.index] = emptyAssistantBlock(chunk.blockType)
      nextVisible = blockIsVisible(blocks[chunk.index])
      break
    case 'text-delta': {
      const previous = blocks[chunk.index]
      changedIndex = chunk.index
      previousVisible = state.visibleByIndex[chunk.index] === true
      blocks[chunk.index] = { kind: 'text', text: (previous?.kind === 'text' ? previous.text : '') + chunk.text }
      nextVisible = (previous?.kind === 'text' && previousVisible) || chunk.text.trim() !== ''
      break
    }
    case 'reasoning-delta': {
      const previous = blocks[chunk.index]
      changedIndex = chunk.index
      previousVisible = state.visibleByIndex[chunk.index] === true
      blocks[chunk.index] = { kind: 'reasoning', text: (previous?.kind === 'reasoning' ? previous.text : '') + chunk.text }
      nextVisible = (previous?.kind === 'reasoning' && previousVisible) || chunk.text.trim() !== ''
      break
    }
    case 'tool-call-delta': {
      const previous = blocks[chunk.index]
      changedIndex = chunk.index
      previousVisible = state.visibleByIndex[chunk.index] === true
      // Tool Nodes own streamed arguments; Assistant protocol blocks retain identity until full settlement.
      blocks[chunk.index] = {
        kind: 'tool-call',
        callId: (previous?.kind === 'tool-call' ? previous.callId : '') || String(chunk.id),
        name: chunk.name ?? (previous?.kind === 'tool-call' ? previous.name : ''),
        argsRaw: previous?.kind === 'tool-call' ? previous.argsRaw : '',
      }
      break
    }
    case 'block-end':
      changedIndex = chunk.index
      previousVisible = state.visibleByIndex[chunk.index] === true
      blocks[chunk.index] = toAssistantBlock(chunk.block)
      nextVisible = blockIsVisible(blocks[chunk.index])
      break
    case 'usage':
      return { ...state, usage: chunk.usage }
    default:
      return state
  }
  const visibleBlocks = state.visibleBlocks
    - Number(previousVisible)
    + Number(nextVisible)
  let visibleByIndex = state.visibleByIndex
  if (previousVisible !== nextVisible) {
    const next = [...visibleByIndex]
    next[changedIndex] = nextVisible
    visibleByIndex = next
  }
  return {
    ...state,
    blocks,
    visibleByIndex,
    visibleBlocks,
    ...visibleBlocks > 0 && state.firstVisibleSeq === undefined
      ? { firstVisibleSeq: seq, firstVisibleTime: time }
      : {},
  }
}

function settleMessage(
  state: AssistantState,
  match: ConversationMatch,
  event: SessionEvent<'assistant/message'>,
): AssistantState {
  const blocks = toAssistantBlocks(event.data.message.content)
  const visibleByIndex = blocks.map(blockIsVisible)
  return {
    ...state,
    blocks,
    visibleByIndex,
    visibleBlocks: visibleByIndex.reduce((count, visible) => count + Number(visible), 0),
    final: match,
    usage: event.data.usage,
  }
}

function closedBoundary(location: ConversationLocation): { seq: number; time: number } | undefined {
  if (location.kind === 'step' && location.step.status === 'closed' && location.step.end !== undefined) {
    return location.step.end
  }
  if ((location.kind === 'step' || location.kind === 'turn')
    && location.turn.status === 'closed' && location.turn.end !== undefined) {
    return location.turn.end
  }
  return undefined
}

function finalNode(
  state: AssistantState,
  context: ConversationNodeContext<AssistantState>,
): AssistantChatData['finalNode'] {
  const final = state.final
  if (final?.event.type === 'assistant/message') {
    const event = final.event
    return {
      kind: 'assistant',
      seq: event.seq,
      messageId: event.data.message.id,
      time: event.time,
      turn: state.turn,
      step: state.step,
      blocks: toAssistantBlocks(event.data.message.content),
      usage: event.data.usage,
      ...event.data.interrupted === true ? { interrupted: true } : {},
    }
  }
  const location = context.start?.location ?? context.matches.at(-1)?.location
  const boundary = location === undefined ? undefined : closedBoundary(location)
  if (boundary === undefined) return undefined
  const blocks = compactBlocks(state.blocks)
  if (!hasInterruptionEvidence(blocks)) return undefined
  return {
    kind: 'assistant',
    seq: boundary.seq + CHAT_SYNTHETIC_SEQ_OFFSETS.interruptedAssistant,
    time: boundary.time,
    turn: state.turn,
    step: state.step,
    blocks,
    interrupted: true,
  }
}

function fallbackState(context: ConversationNodeContext<AssistantState>): AssistantState | undefined {
  let state: AssistantState | undefined
  for (const match of context.matches) {
    if (match.event.type === 'assistant/live-chunk') {
      state ??= initialState(match.event.data.turn, match.event.data.step)
      state = updateChunk(state, match.event.data.chunk, match.event.seq, match.event.time)
      continue
    }
    if (match.event.type === 'assistant/message') {
      state ??= initialState(match.event.data.turn, match.event.data.step)
      state = settleMessage(state, match, match.event)
      continue
    }
    if (match.event.type === 'llm/retry' && state !== undefined) {
      state = initialState(state.turn, state.step)
    }
  }
  return state
}

function projectAssistant(context: ConversationNodeContext<AssistantState>): AssistantChatData | undefined {
  const state = context.state ?? fallbackState(context)
  if (state === undefined) return undefined
  const settled = finalNode(state, context)
  const source = settled?.blocks ?? compactBlocks(state.blocks)
  const blocks = chatProse(source, !settled || settled.interrupted === true)
  let status: AssistantChatData['status'] = 'running'
  if (settled !== undefined) status = settled.interrupted === true ? 'interrupted' : 'settled'
  return {
    status,
    turn: state.turn,
    step: state.step,
    blocks,
    time: settled?.time ?? state.firstVisibleTime ?? context.matches[0]?.event.time ?? 0,
    ...state.usage === undefined ? {} : { usage: state.usage },
    ...settled === undefined ? {} : { finalNode: blocks === source ? settled : { ...settled, blocks } },
  }
}

function publishedAssistantData(
  context: ConversationNodeContext<AssistantState>,
): Readonly<AssistantChatData> | undefined {
  const location = context.start?.location ?? context.matches.at(-1)?.location
  return location?.kind === 'step' ? location.step.data.get('assistant-step') : undefined
}

/** Per-step Assistant lifecycle; materialized keys survive cleared stream content as hidden Nodes. */
export const assistantDefinition: ConversationNodeDefinition<AssistantState> = {
  kind: 'assistant-step',
  target: 'chat',
  match: (event) => {
    if (event.type === 'step/start') return { id: `${event.data.turn}:${event.data.step}`, role: 'start' }
    if (event.type === 'assistant/live-chunk'
      || (event.type === 'assistant/message' && event.surfaceOp === 'append')) {
      return { id: `${event.data.turn}:${event.data.step}`, role: 'update' }
    }
    if (event.type === 'llm/retry') {
      return { id: `${event.data.turn}:${event.data.step}`, role: 'update' }
    }
    return null
  },
  start: (_context, match) => {
    if (match.event.type !== 'step/start') throw new Error('assistant-step start requires step/start')
    return initialState(match.event.data.turn, match.event.data.step)
  },
  update: (context, match) => {
    if (match.event.type === 'assistant/live-chunk') {
      return updateChunk(context.state, match.event.data.chunk, match.event.seq, match.event.time)
    }
    if (match.event.type === 'assistant/message') return settleMessage(context.state, match, match.event)
    if (match.event.type === 'llm/retry') {
      return initialState(context.state.turn, context.state.step)
    }
    return context.state
  },
  publication: (match) => {
    if (match.event.type === 'step/start') return 'none'
    if (match.event.type !== 'assistant/live-chunk') return 'immediate'
    const type = match.event.data.chunk.type
    return type === 'usage' || type === 'finish' ? 'none' : 'animation-frame'
  },
  buildLocationData: (context, scope) => {
    if (scope !== 'step') return null
    const projected = projectAssistant(context)
    if (projected === undefined) return null
    return {
      kind: 'step',
      turn: projected.turn,
      step: projected.step,
      key: 'assistant-step',
      value: projected,
    }
  },
  buildViewNode: (context) => {
    const current = context.current.get('chat')
    const state = context.state ?? fallbackState(context)
    const data = publishedAssistantData(context)
    if (state === undefined || data === undefined) {
      return current == null ? null : { ...current, visibility: 'hidden' }
    }
    const settled = data.finalNode
    const visible = settled === undefined ? state.visibleBlocks > 0 : hasVisibleContent(data.blocks)
    if (settled === undefined && !visible && current == null) return null
    // A successful message retains its live anchor alongside pending Tool calls.
    const anchorSeq = (settled?.interrupted === true ? settled.seq : state.firstVisibleSeq ?? settled?.seq)
      ?? context.matches[0]?.event.seq ?? 0
    return chatNode(context, 'assistant-step', anchorSeq, data, {
      visibility: settled?.interrupted === true || visible ? 'visible' : 'hidden',
    })
  },
}

/**
 * Register the Assistant lifecycle business contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerAssistantConversationNode(ctx: Context): void {
  const match = assistantDefinition.match.bind(assistantDefinition)
  ctx.uiConversation.events.register({
    ...assistantDefinition,
    match: {
      'step/start': match,
      'assistant/live-chunk': match,
      'assistant/message': match,
      'llm/retry': match,
    },
  })
}
