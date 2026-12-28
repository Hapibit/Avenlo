/**
 * Pure execution-graph folding and honest KV-Cache KPI calculator driven
 * directly by real Session events and the host `tokenUsage` projection.
 */
import type {
  SessionEventLike,
  SessionEventLikeEntry,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

export {
  assistantToolSegments,
  buildExecutionEdgePath,
  EXECUTION_CANVAS_PAD,
  EXECUTION_COLUMN_GAP,
  EXECUTION_FOLDABLE_NODE_HEIGHT,
  EXECUTION_NODE_HEIGHT,
  EXECUTION_NODE_WIDTH,
  EXECUTION_ROW_GAP,
  EXECUTION_ROWS_PER_COLUMN,
  EXECUTION_SIBLING_GAP,
  FOLD_CAPSULE_MIN_TOOLS,
  foldExecutionCapsuleView,
  layoutExecutionGraph,
  listFoldableAssistantIds,
  type ExecutionBoxRect,
  type ExecutionFoldCapsuleNode,
  type ExecutionGraphLayout,
  type FoldedExecutionGraphView,
  type PositionedExecutionNode,
} from './execution-graph-layout.ts'

/** Disjoint token buckets matching `@deepseek-ai/dsh-token-meter` `TokenUsageProjection`. */
export interface ExecutionTokenUsage {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Honest KV-Cache hit rate derived from prompt-side billing buckets. */
export interface KvCacheMetrics {
  /** Hit ratio in `[0, 1]`, or `null` when no billed input tokens exist. */
  readonly hitRate: number | null
  /** Display-ready percentage without `%` (e.g. `"84.6"` or `"100"`), or `null` when unknown. */
  readonly hitPercentText: string | null
  readonly billedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly uncachedInputTokens: number
  readonly outputTokens: number
}

export type ExecutionToolStatus = 'running' | 'done' | 'error'
export type ExecutionToolCategory = 'standard' | 'subagent' | 'workflow'

export interface ExecutionTurnNode {
  readonly id: string
  readonly kind: 'turn'
  readonly turn: number
  readonly seq: number
  readonly time: number
  readonly label: string
  readonly fullText: string
  readonly truncated: boolean
  readonly steering: boolean
}

export interface ExecutionAssistantNode {
  readonly id: string
  readonly kind: 'assistant'
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly time: number
  readonly status: 'running' | 'done' | 'interrupted'
  readonly label: string
  readonly textPreview: string
  readonly reasoningPreview: string
  readonly truncated: boolean
  readonly callIds: readonly string[]
  readonly durationMs: number | null
}

export interface ExecutionToolNode {
  readonly id: string
  readonly kind: 'tool'
  readonly callId: string
  readonly assistantId: string | undefined
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly time: number
  readonly name: string
  readonly status: ExecutionToolStatus
  readonly category: ExecutionToolCategory
  readonly durationMs: number | null
  readonly argsPreview: string
  readonly argsTruncated: boolean
  readonly resultPreview: string | null
  readonly resultTruncated: boolean
  readonly errorReason: string | null
}

/** Union of turn, assistant, and tool nodes rendered in the execution graph. */
export type ExecutionGraphNode =
  | ExecutionTurnNode
  | ExecutionAssistantNode
  | ExecutionToolNode

/** Directed causal edge connecting two execution graph nodes or fold capsules. */
export interface ExecutionGraphEdge {
  readonly id: string
  readonly kind: 'sequence' | 'triggers' | 'fan_in' | 'capsule'
  readonly source: string
  readonly target: string
}

/** Aggregate execution metrics (KV-cache hit rate, step/tool counts, duration, and subagents). */
export interface ExecutionGraphKpi {
  readonly kvCache: KvCacheMetrics
  readonly totalSteps: number
  readonly totalTools: number
  readonly doneTools: number
  readonly runningTools: number
  readonly errorTools: number
  readonly totalDurationMs: number | null
  readonly parallelSubagents: number
  readonly totalSubagentCalls: number
}

/** Complete execution graph snapshot containing nodes, directed edges, and summary KPIs. */
export interface ExecutionGraphModel {
  readonly nodes: readonly ExecutionGraphNode[]
  readonly edges: readonly ExecutionGraphEdge[]
  readonly kpi: ExecutionGraphKpi
}

export interface FoldExecutionGraphOptions {
  readonly tokenUsage?: ExecutionTokenUsage | null | undefined
  readonly activeSubagentCount?: number | undefined
}

const MAX_LABEL_CHARS = 54
const MAX_DETAIL_CHARS = 1200

const SUBAGENT_EXACT_NAMES = new Set(['subagent', 'subagent_fork', 'invoke_subagent'])
const WORKFLOW_EXACT_NAMES = new Set(['workflow', 'workflow_run', 'tool_workflow', 'run_workflow'])

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Safely slice UTF-16 text without splitting a surrogate pair. */
export function truncateSafe(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = Math.max(0, maxChars)
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return { text: `${text.slice(0, end)}…`, truncated: true }
}

function collapseSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  return truncateSafe(collapsed, maxChars).text
}

/** Classify whether a tool call represents a subagent delegation, workflow orchestration, or standard tool. */
export function classifyExecutionTool(name: string): ExecutionToolCategory {
  const lower = name.trim().toLowerCase()
  if (SUBAGENT_EXACT_NAMES.has(lower) || lower.startsWith('subagent_') || lower.startsWith('subagent.')) {
    return 'subagent'
  }
  if (WORKFLOW_EXACT_NAMES.has(lower) || lower.startsWith('workflow_') || lower.startsWith('workflow.')) {
    return 'workflow'
  }
  return 'standard'
}

/**
 * Narrow an untyped `tokenUsage` projection value into {@link ExecutionTokenUsage}.
 * @param raw - Untrusted projection value from the session store.
 * @returns Validated token usage buckets, or `null` when malformed.
 */
export function parseTokenUsageProjection(raw: unknown): ExecutionTokenUsage | null {
  if (!isPlainRecord(raw)) return null
  const uncachedInputTokens = nonNegativeFinite(raw.uncachedInputTokens)
  const outputTokens = nonNegativeFinite(raw.outputTokens)
  const cacheReadTokens = nonNegativeFinite(raw.cacheReadTokens)
  const cacheWriteTokens = nonNegativeFinite(raw.cacheWriteTokens)
  if (
    uncachedInputTokens === null
    || outputTokens === null
    || cacheReadTokens === null
    || cacheWriteTokens === null
  ) {
    return null
  }
  return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

/**
 * Format cache-hit ratio honestly without rounding a partial hit to `100`.
 * Returns `null` when `billedInputTokens === 0`.
 */
function formatHonestCachePercent(cacheReadTokens: number, billedInputTokens: number): string | null {
  if (billedInputTokens <= 0) return null
  if (cacheReadTokens <= 0) return '0'
  if (cacheReadTokens >= billedInputTokens) return '100'
  const rawPct = (cacheReadTokens / billedInputTokens) * 100
  const roundedTenths = Math.round(rawPct * 10) / 10
  if (roundedTenths >= 100) return '99.9'
  return Number.isInteger(roundedTenths) ? String(roundedTenths) : roundedTenths.toFixed(1)
}

/**
 * Compute real KV-Cache hit rate from the host `tokenUsage` projection:
 * `cacheReadTokens / (uncachedInputTokens + cacheReadTokens + cacheWriteTokens)`.
 * Returns `hitRate: null` and `hitPercentText: null` when billed input is 0.
 * @param usage - Disjoint token usage buckets from the session projection.
 * @returns Computed KV-cache hit rate, display percentage, and normalized token totals.
 */
export function computeKvCacheMetrics(usage: ExecutionTokenUsage | null | undefined): KvCacheMetrics {
  if (usage === null || usage === undefined) {
    return {
      hitRate: null,
      hitPercentText: null,
      billedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
    }
  }
  const uncachedInputTokens = Math.max(0, Number.isFinite(usage.uncachedInputTokens) ? usage.uncachedInputTokens : 0)
  const cacheReadTokens = Math.max(0, Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0)
  const cacheWriteTokens = Math.max(0, Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0)
  const outputTokens = Math.max(0, Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0)
  const billedInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  if (billedInputTokens <= 0) {
    return {
      hitRate: null,
      hitPercentText: null,
      billedInputTokens: 0,
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      outputTokens,
    }
  }
  const clampedRead = Math.min(cacheReadTokens, billedInputTokens)
  return {
    hitRate: clampedRead / billedInputTokens,
    hitPercentText: formatHonestCachePercent(clampedRead, billedInputTokens),
    billedInputTokens,
    cacheReadTokens: clampedRead,
    cacheWriteTokens,
    uncachedInputTokens,
    outputTokens,
  }
}

function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isPlainRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function isEntryWrapper(item: SessionEventLikeEntry | SessionEventLike): item is SessionEventLikeEntry {
  return 'event' in item
}

function unwrapEvents(items: readonly (SessionEventLikeEntry | SessionEventLike)[]): readonly SessionEventLike[] {
  return items.map(item => (isEntryWrapper(item) ? item.event : item))
}

function isSurfaceReplace(event: SessionEventLike): boolean {
  if (!('surfaceOp' in event)) return false
  return typeof event.surfaceOp === 'object'
}

interface MutableLiveAssistant {
  readonly id: string
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly time: number
  text: string
  reasoning: string
  readonly callIds: string[]
  flushedIndex: number | null
}

/**
 * Fold a Session's contiguous event stream into a directed execution graph and honest KPIs.
 * Pure function — never mutates inputs.
 * @param input - Ordered session event entries or raw session events.
 * @param options - Optional host token usage projection and active subagent count.
 * @returns Folded execution graph nodes, causal edges, and KPI summary.
 */
export function foldExecutionGraph(
  input: readonly (SessionEventLikeEntry | SessionEventLike)[],
  options: FoldExecutionGraphOptions = {},
): ExecutionGraphModel {
  const events = unwrapEvents(input)
  const nodes: ExecutionGraphNode[] = []
  const edges: ExecutionGraphEdge[] = []
  const seenEdgeIds = new Set<string>()
  const addEdge = (kind: ExecutionGraphEdge['kind'], source: string, target: string): void => {
    if (source === target) return
    const id = `${kind}:${source}->${target}`
    if (seenEdgeIds.has(id)) return
    seenEdgeIds.add(id)
    edges.push({ id, kind, source, target })
  }

  let currentTurn = 0
  const stepStartTime = new Map<string, number>()
  const turnHasHumanPrompt = new Set<number>()
  const assistantByCallId = new Map<string, string>()
  const lastAssistantByTurnStep = new Map<string, string>()
  const toolIndexByCallId = new Map<string, number>()
  const settledTurnSteps = new Set<string>()
  const liveAssistants = new Map<string, MutableLiveAssistant>()

  let previousAnchorId: string | undefined
  let pendingFanInToolIds: string[] = []
  const timeBounds: { earliest: number | null; latest: number | null } = { earliest: null, latest: null }

  const touchTime = (time: number): void => {
    if (!Number.isFinite(time) || time < 0) return
    if (timeBounds.earliest === null || time < timeBounds.earliest) timeBounds.earliest = time
    if (timeBounds.latest === null || time > timeBounds.latest) timeBounds.latest = time
  }

  const connectFromPendingOrPrevious = (targetId: string): void => {
    if (pendingFanInToolIds.length > 0) {
      for (const toolId of pendingFanInToolIds) addEdge('fan_in', toolId, targetId)
      pendingFanInToolIds = []
    } else if (previousAnchorId !== undefined) {
      addEdge('sequence', previousAnchorId, targetId)
    }
    previousAnchorId = targetId
  }

  const buildLiveAssistantNode = (live: MutableLiveAssistant): ExecutionAssistantNode => {
    const textDetail = truncateSafe(live.text.trim(), MAX_DETAIL_CHARS)
    const reasoningDetail = truncateSafe(live.reasoning.trim(), MAX_DETAIL_CHARS)
    return {
      id: live.id,
      kind: 'assistant',
      turn: live.turn,
      step: live.step,
      seq: live.seq,
      time: live.time,
      status: 'running',
      label: collapseSingleLine(live.text || live.reasoning, MAX_LABEL_CHARS),
      textPreview: textDetail.text,
      reasoningPreview: reasoningDetail.text,
      truncated: textDetail.truncated || reasoningDetail.truncated,
      callIds: [...live.callIds],
      durationMs: null,
    }
  }

  const ensureLiveAssistantAnchor = (turnStep: string): string | undefined => {
    const existing = lastAssistantByTurnStep.get(turnStep)
    if (existing !== undefined) return existing
    const live = liveAssistants.get(turnStep)
    if (live === undefined) return undefined
    if (live.flushedIndex === null) {
      live.flushedIndex = nodes.length
      nodes.push(buildLiveAssistantNode(live))
      connectFromPendingOrPrevious(live.id)
    }
    lastAssistantByTurnStep.set(turnStep, live.id)
    return live.id
  }

  const replaceNodeIdInEdges = (oldId: string, newId: string): void => {
    seenEdgeIds.clear()
    const remapped: ExecutionGraphEdge[] = []
    for (const edge of edges) {
      const source = edge.source === oldId ? newId : edge.source
      const target = edge.target === oldId ? newId : edge.target
      if (source === target) continue
      const id = `${edge.kind}:${source}->${target}`
      if (seenEdgeIds.has(id)) continue
      seenEdgeIds.add(id)
      remapped.push({ id, kind: edge.kind, source, target })
    }
    edges.length = 0
    edges.push(...remapped)
  }

  for (const event of events) {
    touchTime(event.time)
    if (event.type === 'turn/start') {
      currentTurn = event.data.turn
      continue
    }
    if (event.type === 'step/start') {
      currentTurn = event.data.turn
      stepStartTime.set(`${event.data.turn}:${event.data.step}`, event.time)
      continue
    }
    if (event.type === 'user/message') {
      if (isSurfaceReplace(event)) continue
      const source = event.data.source
      if (!isPlainRecord(source) || source.kind !== 'user') continue
      const rawText = extractTextBlocks(event.data.content)
      const turn = currentTurn > 0 ? currentTurn : 1
      const steering = turnHasHumanPrompt.has(turn)
      turnHasHumanPrompt.add(turn)
      const detail = truncateSafe(rawText.trim(), MAX_DETAIL_CHARS)
      const node: ExecutionTurnNode = {
        id: `turn:${String(event.seq)}`,
        kind: 'turn',
        turn,
        seq: event.seq,
        time: event.time,
        label: collapseSingleLine(rawText, MAX_LABEL_CHARS),
        fullText: detail.text,
        truncated: detail.truncated,
        steering,
      }
      nodes.push(node)
      connectFromPendingOrPrevious(node.id)
      continue
    }
    if (event.type === 'assistant/live-chunk') {
      const turnStep = `${event.data.turn}:${event.data.step}`
      if (settledTurnSteps.has(turnStep)) continue
      let live = liveAssistants.get(turnStep)
      if (live === undefined) {
        live = {
          id: `assistant:live:${turnStep}`,
          turn: event.data.turn,
          step: event.data.step,
          seq: event.seq,
          time: event.time,
          text: '',
          reasoning: '',
          callIds: [],
          flushedIndex: null,
        }
        liveAssistants.set(turnStep, live)
      }
      const chunk = event.data.chunk
      if (isPlainRecord(chunk)) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          live.text += chunk.text
        } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          live.reasoning += chunk.text
        }
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const turn = event.data.turn
      const step = event.data.step
      const turnStep = `${turn}:${step}`
      currentTurn = turn
      settledTurnSteps.add(turnStep)
      const previousLive = liveAssistants.get(turnStep)
      liveAssistants.delete(turnStep)
      const callIds: string[] = []
      const textParts: string[] = []
      const reasoningParts: string[] = []
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') {
          callIds.push(String(block.id))
        } else if (block.type === 'text') {
          textParts.push(block.text)
        } else if (block.type === 'reasoning') {
          reasoningParts.push(block.text)
        }
      }
      const fullText = textParts.join('\n').trim()
      const fullReasoning = reasoningParts.join('\n').trim()
      const textDetail = truncateSafe(fullText, MAX_DETAIL_CHARS)
      const reasoningDetail = truncateSafe(fullReasoning, MAX_DETAIL_CHARS)
      const started = stepStartTime.get(turnStep)
      const durationMs = started !== undefined ? Math.max(0, event.time - started) : null
      const id = `assistant:${String(event.seq)}`
      const node: ExecutionAssistantNode = {
        id,
        kind: 'assistant',
        turn,
        step,
        seq: event.seq,
        time: event.time,
        status: event.data.interrupted === true ? 'interrupted' : 'done',
        label: collapseSingleLine(fullText || fullReasoning, MAX_LABEL_CHARS),
        textPreview: textDetail.text,
        reasoningPreview: reasoningDetail.text,
        truncated: textDetail.truncated || reasoningDetail.truncated,
        callIds,
        durationMs,
      }
      if (previousLive !== undefined && previousLive.flushedIndex !== null) {
        nodes[previousLive.flushedIndex] = node
        replaceNodeIdInEdges(previousLive.id, id)
        for (let i = 0; i < nodes.length; i += 1) {
          const candidate = nodes[i]
          if (candidate !== undefined && candidate.kind === 'tool' && candidate.assistantId === previousLive.id) {
            nodes[i] = { ...candidate, assistantId: id }
          }
        }
        if (previousAnchorId === previousLive.id) previousAnchorId = id
      } else {
        nodes.push(node)
        connectFromPendingOrPrevious(id)
      }
      lastAssistantByTurnStep.set(turnStep, id)
      for (const callId of callIds) assistantByCallId.set(callId, id)
      continue
    }
    if (event.type === 'tool/call') {
      const callId = String(event.data.callId)
      const turn = event.data.turn
      const step = event.data.step
      const turnStep = `${turn}:${step}`
      const anchoredAssistantId = ensureLiveAssistantAnchor(turnStep)
      const assistantId = assistantByCallId.get(callId) ?? anchoredAssistantId
      const liveForStep = liveAssistants.get(turnStep)
      if (liveForStep !== undefined && assistantId === liveForStep.id && !liveForStep.callIds.includes(callId)) {
        liveForStep.callIds.push(callId)
      }
      if (assistantId !== undefined) assistantByCallId.set(callId, assistantId)
      const argsDetail = truncateSafe(event.data.arguments, MAX_DETAIL_CHARS)
      const id = `tool:${callId}`
      const node: ExecutionToolNode = {
        id,
        kind: 'tool',
        callId,
        assistantId,
        turn,
        step,
        seq: event.seq,
        time: event.time,
        name: event.data.name,
        status: 'running',
        category: classifyExecutionTool(event.data.name),
        durationMs: null,
        argsPreview: argsDetail.text,
        argsTruncated: argsDetail.truncated,
        resultPreview: null,
        resultTruncated: false,
        errorReason: null,
      }
      toolIndexByCallId.set(callId, nodes.length)
      nodes.push(node)
      if (assistantId !== undefined) addEdge('triggers', assistantId, id)
      else if (previousAnchorId !== undefined) addEdge('sequence', previousAnchorId, id)
      pendingFanInToolIds.push(id)
      continue
    }
    if (event.type === 'tool/result') {
      const callId = String(event.data.message.source.callId)
      const rawResult = extractTextBlocks(event.data.message.content).trim()
      const resultDetail = truncateSafe(rawResult, MAX_DETAIL_CHARS)
      const isError = event.data.message.isError === true
      const errorReason = isError
        ? (event.data.error?.reason ?? event.data.error?.code ?? (rawResult !== '' ? collapseSingleLine(rawResult, 160) : null))
        : null
      const existingIndex = toolIndexByCallId.get(callId)
      if (existingIndex !== undefined) {
        const existing = nodes[existingIndex]
        if (existing !== undefined && existing.kind === 'tool') {
          nodes[existingIndex] = {
            ...existing,
            status: isError ? 'error' : 'done',
            durationMs: Math.max(0, event.time - existing.time),
            resultPreview: resultDetail.text !== '' ? resultDetail.text : null,
            resultTruncated: resultDetail.truncated,
            errorReason,
          }
        }
      } else {
        const id = `tool:${callId}`
        const turn = event.data.turn
        const step = event.data.step
        const turnStep = `${turn}:${step}`
        const orphanAssistantId = assistantByCallId.get(callId) ?? ensureLiveAssistantAnchor(turnStep)
        const orphan: ExecutionToolNode = {
          id,
          kind: 'tool',
          callId,
          assistantId: orphanAssistantId,
          turn,
          step,
          seq: event.seq,
          time: event.time,
          name: callId,
          status: isError ? 'error' : 'done',
          category: 'standard',
          durationMs: null,
          argsPreview: '',
          argsTruncated: false,
          resultPreview: resultDetail.text !== '' ? resultDetail.text : null,
          resultTruncated: resultDetail.truncated,
          errorReason,
        }
        toolIndexByCallId.set(callId, nodes.length)
        nodes.push(orphan)
        if (orphan.assistantId !== undefined) addEdge('triggers', orphan.assistantId, id)
        else if (previousAnchorId !== undefined) addEdge('sequence', previousAnchorId, id)
        pendingFanInToolIds.push(id)
      }
    }
  }

  for (const live of liveAssistants.values()) {
    const node = buildLiveAssistantNode(live)
    if (live.flushedIndex !== null) {
      nodes[live.flushedIndex] = node
    } else {
      nodes.push(node)
      connectFromPendingOrPrevious(node.id)
    }
  }

  const stepKeys = new Set<string>()
  let doneTools = 0
  let runningTools = 0
  let errorTools = 0
  let runningSubagentTools = 0
  let totalSubagentCalls = 0
  let summedDurationMs = 0
  let hasSummedDuration = false

  for (const node of nodes) {
    if (node.kind === 'assistant') {
      stepKeys.add(`${node.turn}:${node.step}`)
      if (node.durationMs !== null) {
        summedDurationMs += node.durationMs
        hasSummedDuration = true
      }
    } else if (node.kind === 'tool') {
      if (node.status === 'done') doneTools += 1
      else if (node.status === 'error') errorTools += 1
      else runningTools += 1
      if (node.category === 'subagent') {
        totalSubagentCalls += 1
        if (node.status === 'running') runningSubagentTools += 1
      }
      if (node.durationMs !== null) {
        summedDurationMs += node.durationMs
        hasSummedDuration = true
      }
    }
  }

  const spanDurationMs = timeBounds.earliest !== null
    && timeBounds.latest !== null
    && timeBounds.latest >= timeBounds.earliest
    && nodes.length > 0
    ? timeBounds.latest - timeBounds.earliest
    : null
  const totalDurationMs = spanDurationMs !== null && spanDurationMs > 0
    ? spanDurationMs
    : hasSummedDuration
      ? summedDurationMs
      : nodes.length > 0
        ? 0
        : null

  const reportedSubagents = typeof options.activeSubagentCount === 'number' && options.activeSubagentCount > 0
    ? Math.floor(options.activeSubagentCount)
    : 0

  return {
    nodes,
    edges,
    kpi: {
      kvCache: computeKvCacheMetrics(options.tokenUsage),
      totalSteps: stepKeys.size,
      totalTools: doneTools + runningTools + errorTools,
      doneTools,
      runningTools,
      errorTools,
      totalDurationMs,
      parallelSubagents: Math.max(reportedSubagents, runningSubagentTools),
      totalSubagentCalls,
    },
  }
}
