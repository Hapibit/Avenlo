/** 图工作台当前显示与选区；只保存在会话级 plugin-state 域，供逻辑模型经官方投影读取。 */
import { randomUUID } from 'node:crypto'
import type { DomainHandle, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import {
  GRAPH_TYPES, NODE_CERTAINTIES,
  type GraphFileWriteEvent, type GraphSelectionItem, type GraphSelectionState,
  type GraphType, type NodeCertainty,
} from './selection-types.ts'
import { pickDefined } from './shared.ts'

export type { GraphFileWriteEvent, GraphSelectionItem, GraphSelectionState } from './selection-types.ts'

/** 图选区域的唯一名称；客户端和 Host 都不另建镜像真源。 */
export const GRAPH_SELECTION_DOMAIN = 'avenlo-graph-selection'
/** 单会话选区上限；远低于 plugin-state 的 16 KiB 上限，避免把整张图塞进上下文。 */
export const GRAPH_SELECTION_MAX_BYTES = 12 * 1024
/** 单会话待消费的写盘通知队列容量上限，超出时丢弃最老条目并记录计数。 */
const MAX_WRITE_QUEUE = 32
const MAX_ITEMS = 200
const MAX_TEXT = 200
const MAX_DESCRIPTION = 240
const MAX_FILE_PATH = 512

interface QueuedWriteEntry {
  readonly seq: number
  readonly event: GraphFileWriteEvent
}

function boundFilePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_FILE_PATH || value !== value.trim()
    || !/\.json$/iu.test(value) || /[\\:\u0000-\u001f\u007f]/u.test(value)
    || value.split('/').some(part => part === '' || part === '.' || part === '..')) return undefined
  return value
}

function optionalNodeId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_TEXT || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined
  return trimmed
}

function nonEmptyTextSchema(field: string) {
  return z.string({ error: `graph: ${field} 必须是非空字符串` })
    .refine(v => v.trim() !== '', `graph: ${field} 必须是非空字符串`)
    .refine(v => v.length <= MAX_TEXT, `graph: ${field} 超过 ${MAX_TEXT} 字符`)
}

function nonNegIntSchema(field: string) {
  return z.number({ error: `graph: ${field} 必须是非负整数` })
    .refine(v => Number.isSafeInteger(v) && v >= 0, `graph: ${field} 必须是非负整数`)
}

function optionalEnumSchema<T extends readonly [string, ...string[]]>(values: T, field: string) {
  return z.enum(values, { error: `graph: ${field} 不受支持` }).optional()
}

const selectionItemSchema = z.object({
  id: nonEmptyTextSchema('item.id'),
  label: nonEmptyTextSchema('item.label'),
  description: z.string({ error: 'graph: description 必须是字符串' })
    .transform(v => v.trim())
    .refine(v => v.length <= MAX_DESCRIPTION, `graph: description 超过 ${MAX_DESCRIPTION} 字符`)
    .transform(v => (v === '' ? undefined : v))
    .optional(),
  certainty: optionalEnumSchema(NODE_CERTAINTIES as [NodeCertainty, ...NodeCertainty[]], 'certainty'),
  childGraph: z.unknown().optional().transform(boundFilePath),
})

const selectionStateSchema = z.object({
  graph: z.object({
    name: nonEmptyTextSchema('graph.name'),
    graphType: optionalEnumSchema(GRAPH_TYPES as [GraphType, ...GraphType[]], 'graph.graphType'),
    dirty: z.boolean({ error: 'graph: graph.dirty 必须是布尔值' }),
    savedToFile: z.boolean({ error: 'graph: graph.savedToFile 必须是布尔值' }),
    filePath: z.unknown().optional(),
    workspaceId: z.unknown().optional(),
    parentGraph: z.unknown().optional().transform(boundFilePath),
    parentNodeId: z.unknown().optional().transform(optionalNodeId),
    nodeCount: nonNegIntSchema('graph.nodeCount'),
    edgeCount: nonNegIntSchema('graph.edgeCount'),
  }),
  selection: z.object({
    nodes: z.array(selectionItemSchema, { error: 'graph: selection.nodes 必须是数组' })
      .max(MAX_ITEMS, `graph: selection.nodes 超过 ${MAX_ITEMS} 项`),
    edges: z.array(selectionItemSchema, { error: 'graph: selection.edges 必须是数组' })
      .max(MAX_ITEMS, `graph: selection.edges 超过 ${MAX_ITEMS} 项`),
    nodeCount: nonNegIntSchema('selection.nodeCount'),
    edgeCount: nonNegIntSchema('selection.edgeCount'),
    truncated: z.boolean({ error: 'graph: selection.truncated 必须是布尔值' }),
  }),
}).superRefine((val, ctx) => {
  const { graph, selection } = val
  const checks: ReadonlyArray<readonly [boolean, string]> = [
    [selection.nodeCount > graph.nodeCount, 'graph: selection.nodeCount 不能超过 graph.nodeCount'],
    [selection.edgeCount > graph.edgeCount, 'graph: selection.edgeCount 不能超过 graph.edgeCount'],
    [selection.nodes.length > selection.nodeCount, 'graph: selection.nodes 超过 selection.nodeCount'],
    [selection.edges.length > selection.edgeCount, 'graph: selection.edges 超过 selection.edgeCount'],
    [!selection.truncated && (selection.nodes.length !== selection.nodeCount || selection.edges.length !== selection.edgeCount),
      'graph: 未截断的选区必须包含全部选中项'],
  ]
  for (const [failed, message] of checks) {
    if (failed) ctx.addIssue({ code: 'custom', message })
  }
})

const writeEventSchema = z.object({
  filePath: z.string({ error: 'graph: writeEvent.filePath 必须是非空字符串' })
    .refine(v => v.trim() !== '', 'graph: writeEvent.filePath 必须是非空字符串'),
  sha256: z.string({ error: 'graph: writeEvent.sha256 必须是 64 位十六进制字符串' })
    .regex(/^[0-9a-f]{64}$/i, 'graph: writeEvent.sha256 必须是 64 位十六进制字符串')
    .transform(v => v.toLowerCase()),
  updatedAt: z.number({ error: 'graph: writeEvent.updatedAt 必须是有限数字' }),
  workspaceId: z.string().optional(),
  openInCanvas: z.unknown().optional().transform(v => (typeof v === 'boolean' ? v : undefined)),
})

function normalizeSelectionItem(item: {
  readonly id: string
  readonly label: string
  readonly description?: string | undefined
  readonly certainty?: NodeCertainty | undefined
  readonly childGraph?: string | undefined
}): GraphSelectionItem {
  return {
    id: item.id,
    label: item.label,
    ...pickDefined({
      description: item.description,
      certainty: item.certainty,
      childGraph: item.childGraph,
    }),
  }
}

function itemToJson(item: GraphSelectionItem): { [key: string]: JsonValue } {
  return { ...normalizeSelectionItem(item) }
}

function selectionStateToJson(state: GraphSelectionState): JsonValue {
  return {
    graph: {
      name: state.graph.name,
      dirty: state.graph.dirty,
      savedToFile: state.graph.savedToFile,
      nodeCount: state.graph.nodeCount,
      edgeCount: state.graph.edgeCount,
      ...pickDefined({
        graphType: state.graph.graphType,
        filePath: state.graph.filePath,
        workspaceId: state.graph.workspaceId,
        parentGraph: state.graph.parentGraph,
        parentNodeId: state.graph.parentNodeId,
      }),
    },
    selection: {
      nodes: state.selection.nodes.map(itemToJson),
      edges: state.selection.edges.map(itemToJson),
      nodeCount: state.selection.nodeCount,
      edgeCount: state.selection.edgeCount,
      truncated: state.selection.truncated,
    },
  }
}

/**
 * 校验并复制一个选区值；客户端传入的字段不能直接进入 plugin-state。
 * @param value - Remote 或测试传入的未知值。
 * @returns 只含已知字段的规范化普通对象。
 * @throws TypeError 字段类型、数量或计数不一致时拒绝，保留旧状态。
 */
export function normalizeGraphSelection(value: unknown): GraphSelectionState {
  const parsed = selectionStateSchema.safeParse(value)
  if (!parsed.success) throw new TypeError(parsed.error.issues[0]?.message ?? 'graph: selection state 无效')
  const { graph, selection } = parsed.data
  const filePath = graph.savedToFile ? boundFilePath(graph.filePath) : undefined
  const workspaceId = filePath !== undefined && typeof graph.workspaceId === 'string' && /^[0-9a-f]{64}$/iu.test(graph.workspaceId)
    ? graph.workspaceId.toLowerCase()
    : undefined
  return {
    graph: {
      name: graph.name,
      dirty: graph.dirty,
      savedToFile: graph.savedToFile,
      nodeCount: graph.nodeCount,
      edgeCount: graph.edgeCount,
      ...pickDefined({
        graphType: graph.graphType,
        filePath,
        workspaceId,
        parentGraph: graph.parentGraph,
        parentNodeId: graph.parentNodeId,
      }),
    },
    selection: {
      nodes: selection.nodes.map(normalizeSelectionItem),
      edges: selection.edges.map(normalizeSelectionItem),
      nodeCount: selection.nodeCount,
      edgeCount: selection.edgeCount,
      truncated: selection.truncated,
    },
  }
}

class SessionSignalChannel {
  private readonly revisions = new Map<string, number>()
  private readonly observersBySession = new Map<string, Set<() => void>>()

  version(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0
  }

  bump(sessionId: string): void {
    this.revisions.set(sessionId, this.version(sessionId) + 1)
    const observers = this.observersBySession.get(sessionId)
    if (observers !== undefined) {
      for (const notify of [...observers]) notify()
    }
  }

  clearRevision(sessionId: string): void {
    this.revisions.delete(sessionId)
  }

  wait(sessionId: string, expectedVersion: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (expectedVersion !== this.version(sessionId)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        const bucket = this.observersBySession.get(sessionId)
        if (bucket !== undefined) {
          bucket.delete(changed)
          if (bucket.size === 0) this.observersBySession.delete(sessionId)
        }
        signal.removeEventListener('abort', aborted)
      }
      const changed = (): void => { cleanup(); resolve() }
      const aborted = (): void => {
        cleanup()
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      let bucket = this.observersBySession.get(sessionId)
      if (bucket === undefined) {
        bucket = new Set()
        this.observersBySession.set(sessionId, bucket)
      }
      bucket.add(changed)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }
}

/**
 * 按根会话持有选区域句柄与轻量写盘信号，并在根会话销毁时撤销投影。
 * 只写自己的域，不读取 Session 或别的插件状态。
 */
export class GraphSelectionRegistry {
  private readonly handles = new Map<string, DomainHandle>()
  private readonly selectionChannel = new SessionSignalChannel()
  private readonly writeChannel = new SessionSignalChannel()
  private readonly writeQueues = new Map<string, QueuedWriteEntry[]>()
  private readonly writeSeqs = new Map<string, number>()
  private readonly writeStreams = new Map<string, string>()
  private readonly writeDroppedCounts = new Map<string, number>()

  /** @param pluginState - 官方状态平面；域所有权跟随打开它的 Host fiber。 */
  constructor(
    private readonly pluginState: PluginStateApi,
    private readonly onDetachError?: (error: unknown) => void,
  ) {}

  /**
   * 为一个 live 根会话打开会话域；重复调用保持幂等。
   * @param sessionId - 根会话 ID。
   */
  attach(sessionId: SessionId): void {
    if (this.handles.has(sessionId)) return
    const handle = this.pluginState.register(GRAPH_SELECTION_DOMAIN, {
      scope: { kind: 'session', id: sessionId },
      maxBytes: GRAPH_SELECTION_MAX_BYTES,
      inheritToSubagents: true,
    })
    this.handles.set(sessionId, handle)
    this.writeStreams.set(sessionId, randomUUID())
    this.selectionChannel.bump(sessionId)
    this.writeChannel.bump(sessionId)
  }

  /**
   * 根会话销毁时清除投影与写盘通知；不保留该会话的历史状态。
   * @param sessionId - 待卸载的会话 ID。
   */
  detach(sessionId: string): void {
    const handle = this.handles.get(sessionId)
    this.writeQueues.delete(sessionId)
    this.writeStreams.delete(sessionId)
    this.writeSeqs.delete(sessionId)
    this.writeDroppedCounts.delete(sessionId)
    if (handle === undefined) {
      this.writeChannel.bump(sessionId)
      this.selectionChannel.clearRevision(sessionId)
      this.writeChannel.clearRevision(sessionId)
      return
    }
    try { handle.clear() } catch (error: unknown) {
      // Host fiber unloading may have already closed the underlying domain.
      this.onDetachError?.(error)
    } finally {
      this.handles.delete(sessionId)
      this.selectionChannel.bump(sessionId)
      this.writeChannel.bump(sessionId)
      this.selectionChannel.clearRevision(sessionId)
      this.writeChannel.clearRevision(sessionId)
    }
  }

  /**
   * 检查指定会话当前是否挂载了根会话选区域。
   * @param sessionId - 待查询的会话 ID。
   * @returns 存在可写选区域时为 `true`。
   */
  has(sessionId: string): boolean { return this.handles.has(sessionId) }

  /**
   * 写入当前选区；非法输入或超过域上限时抛错并保留旧值。
   * @param sessionId - 选区所属的 live 根会话。
   * @param value - 客户端摘要，只接受 {@link GraphSelectionState} 字段。
   * @returns 已写入的规范化副本。
   */
  set(sessionId: string, value: unknown): GraphSelectionState {
    const handle = this.require(sessionId)
    const normalized = normalizeGraphSelection(value)
    handle.write(selectionStateToJson(normalized))
    this.selectionChannel.bump(sessionId)
    return normalized
  }

  /**
   * 清除该根会话的选区投影；未打开或已销毁时保持幂等。
   * @param sessionId - 选区所属的会话 ID。
   */
  clear(sessionId: string): void {
    const handle = this.handles.get(sessionId)
    if (handle === undefined) return
    handle.clear()
    this.selectionChannel.bump(sessionId)
  }

  /**
   * 读取该根会话当前投影。
   * @param sessionId - 目标会话 ID。
   * @returns 当前选区摘要；没有值时返回 `null`。
   */
  current(sessionId: string): GraphSelectionState | null {
    const value = this.handles.get(sessionId)?.read()
    return value === undefined ? null : normalizeGraphSelection(value)
  }

  /**
   * 向已挂载的根会话队列追加一条 `avenlo_graph_write` 落盘更新信号；超过 32 条时丢弃最老条目并记录溢出计数。
   * @param sessionId - 所属根会话 ID。
   * @param event - 含相对路径、SHA-256 与毫秒时间戳的轻量信号。
   * @returns 是否成功投递到已挂载的根会话。
   */
  recordWrite(sessionId: string, event: GraphFileWriteEvent): boolean {
    const streamId = this.writeStreams.get(sessionId)
    if (streamId === undefined) return false
    const parsed = writeEventSchema.safeParse(event)
    if (!parsed.success) throw new TypeError(parsed.error.issues[0]?.message ?? 'graph: writeEvent 无效')
    const normalized: GraphFileWriteEvent = {
      filePath: parsed.data.filePath,
      sha256: parsed.data.sha256,
      updatedAt: parsed.data.updatedAt,
      ...pickDefined({ workspaceId: parsed.data.workspaceId, openInCanvas: parsed.data.openInCanvas }),
    }
    const nextSeq = (this.writeSeqs.get(sessionId) ?? 0) + 1
    this.writeSeqs.set(sessionId, nextSeq)
    const queue = this.writeQueues.get(sessionId) ?? []
    if (queue.length >= MAX_WRITE_QUEUE) {
      queue.shift()
      this.writeDroppedCounts.set(sessionId, (this.writeDroppedCounts.get(sessionId) ?? 0) + 1)
    }
    queue.push({ seq: nextSeq, event: { ...normalized, streamId, sequence: nextSeq } })
    this.writeQueues.set(sessionId, queue)
    this.writeChannel.bump(sessionId)
    return true
  }

  /**
   * 读取指定根会话最近一次 AI 写盘信号。
   * @param sessionId - 目标根会话 ID。
   * @returns 最近一次写盘信号，尚无写盘时为 `null`。
   */
  latestWrite(sessionId: string): GraphFileWriteEvent | null {
    return this.handles.has(sessionId) ? (this.writeQueues.get(sessionId)?.at(-1)?.event ?? null) : null
  }

  /**
   * 按从旧到新顺序读取当前会话有界队列中保留的写盘通知（最多 32 条）。
   * @param sessionId - 目标根会话 ID。
   * @returns 当前缓冲的写盘事件列表。
   */
  queuedWrites(sessionId: string): readonly GraphFileWriteEvent[] {
    return this.handles.has(sessionId) ? (this.writeQueues.get(sessionId) ?? []).map(entry => entry.event) : []
  }

  /**
   * 查询指定根会话因队列超过 {@link MAX_WRITE_QUEUE}（32 条）而丢弃的最老写盘事件数量。
   * @param sessionId - 目标根会话 ID。
   * @returns 已淘汰的最老事件条数。
   */
  droppedWriteCount(sessionId: string): number {
    return this.handles.has(sessionId) ? (this.writeDroppedCounts.get(sessionId) ?? 0) : 0
  }

  /**
   * 持续读取当前选区；每次写入/清除后发一帧，取消信号结束迭代。
   * @param sessionId - 目标会话。
   * @param signal - 请求取消信号。
   * @returns 选区状态异步流。
   */
  async *watch(sessionId: string, signal: AbortSignal): AsyncIterable<GraphSelectionState | null> {
    signal.throwIfAborted()
    while (!signal.aborted) {
      const version = this.selectionChannel.version(sessionId)
      yield this.current(sessionId)
      await this.selectionChannel.wait(sessionId, version, signal)
    }
  }

  /**
   * 持续订阅所属根会话的 AI 图文件写盘通知；按序号消费有界队列中的全部未读条目，不覆盖并发连续写入。
   * @param sessionId - 目标根会话。
   * @param signal - 流取消信号。
   * @returns 轻量写盘事件异步流。
   */
  async *watchWrites(sessionId: string, signal: AbortSignal): AsyncIterable<GraphFileWriteEvent | null> {
    signal.throwIfAborted()
    let observedStream: string | undefined
    let cursorSeq = 0
    let emittedInitialEmpty = false

    while (!signal.aborted) {
      const version = this.writeChannel.version(sessionId)
      const currentStream = this.writeStreams.get(sessionId)
      if (observedStream !== currentStream) {
        observedStream = currentStream
        cursorSeq = 0
      }
      const queue = this.writeQueues.get(sessionId)
      if (queue !== undefined && queue.length > 0) {
        const nextEntry = queue.find(entry => entry.seq > cursorSeq)
        if (nextEntry !== undefined) {
          cursorSeq = nextEntry.seq
          emittedInitialEmpty = true
          yield nextEntry.event
          continue
        }
      } else if (!emittedInitialEmpty) {
        emittedInitialEmpty = true
        yield null
      }
      await this.writeChannel.wait(sessionId, version, signal)
    }
  }

  private require(sessionId: string): DomainHandle {
    const handle = this.handles.get(sessionId)
    if (handle === undefined) throw new Error('graph: 会话不在运行或已关闭，无法写入图选区')
    return handle
  }
}
