/** 图工作台当前显示与选区；只保存在会话级 plugin-state 域，供逻辑模型经官方投影读取。 */
import { randomUUID } from 'node:crypto'
import type { DomainHandle, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  GRAPH_TYPES, NODE_CERTAINTIES,
  type GraphFileWriteEvent, type GraphSelectionItem, type GraphSelectionState,
  type GraphType, type NodeCertainty,
} from './selection-types.ts'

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

const graphTypes: ReadonlySet<string> = new Set(GRAPH_TYPES)
const certainties: ReadonlySet<string> = new Set(NODE_CERTAINTIES)

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`graph: ${field} 必须是对象`)
  return value as Record<string, unknown>
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`graph: ${field} 必须是非空字符串`)
  if (value.length > MAX_TEXT) throw new TypeError(`graph: ${field} 超过 ${MAX_TEXT} 字符`)
  return value
}

function optionalDescription(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`graph: ${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > MAX_DESCRIPTION) throw new TypeError(`graph: ${field} 超过 ${MAX_DESCRIPTION} 字符`)
  return trimmed
}

function boundFilePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_FILE_PATH || value !== value.trim()
    || !/\.json$/iu.test(value) || /[\\:\u0000-\u001f\u007f]/u.test(value)
    || value.split('/').some(part => part === '' || part === '.' || part === '..')) return undefined
  return value
}

function optionalNodeId(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`graph: ${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_TEXT || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined
  return trimmed
}

function optionalCertainty(value: unknown, field: string): NodeCertainty | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !certainties.has(value)) {
    throw new TypeError(`graph: ${field} 不受支持`)
  }
  return value as NodeCertainty
}

function optionalGraphType(value: unknown, field: string): GraphType | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !graphTypes.has(value)) {
    throw new TypeError(`graph: ${field} 不受支持`)
  }
  return value as GraphType
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError(`graph: ${field} 必须是非负整数`)
  return value
}

function items(value: unknown, field: string): GraphSelectionItem[] {
  if (!Array.isArray(value)) throw new TypeError(`graph: ${field} 必须是数组`)
  if (value.length > MAX_ITEMS) throw new TypeError(`graph: ${field} 超过 ${MAX_ITEMS} 项`)
  return value.map((entry, index) => {
    const item = record(entry, `${field}[${index}]`)
    const description = optionalDescription(item.description, `${field}[${index}].description`)
    const certainty = optionalCertainty(item.certainty, `${field}[${index}].certainty`)
    const childGraph = boundFilePath(item.childGraph)
    return {
      id: text(item.id, `${field}[${index}].id`),
      label: text(item.label, `${field}[${index}].label`),
      ...(description === undefined ? {} : { description }),
      ...(certainty === undefined ? {} : { certainty }),
      ...(childGraph === undefined ? {} : { childGraph }),
    }
  })
}

function selectionItemToJson(item: GraphSelectionItem): { [key: string]: JsonValue } {
  return {
    id: item.id,
    label: item.label,
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.certainty === undefined ? {} : { certainty: item.certainty }),
    ...(item.childGraph === undefined ? {} : { childGraph: item.childGraph }),
  }
}

function selectionStateToJson(state: GraphSelectionState): JsonValue {
  return {
    graph: {
      name: state.graph.name,
      ...(state.graph.graphType === undefined ? {} : { graphType: state.graph.graphType }),
      dirty: state.graph.dirty,
      savedToFile: state.graph.savedToFile,
      ...(state.graph.filePath === undefined ? {} : { filePath: state.graph.filePath }),
      ...(state.graph.workspaceId === undefined ? {} : { workspaceId: state.graph.workspaceId }),
      ...(state.graph.parentGraph === undefined ? {} : { parentGraph: state.graph.parentGraph }),
      ...(state.graph.parentNodeId === undefined ? {} : { parentNodeId: state.graph.parentNodeId }),
      nodeCount: state.graph.nodeCount,
      edgeCount: state.graph.edgeCount,
    },
    selection: {
      nodes: state.selection.nodes.map(selectionItemToJson),
      edges: state.selection.edges.map(selectionItemToJson),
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
  const root = record(value, 'selection state')
  const graph = record(root.graph, 'graph')
  const selection = record(root.selection, 'selection')
  const name = text(graph.name, 'graph.name')
  const graphType = optionalGraphType(graph.graphType, 'graph.graphType')
  if (typeof graph.dirty !== 'boolean') throw new TypeError('graph: graph.dirty 必须是布尔值')
  if (typeof graph.savedToFile !== 'boolean') throw new TypeError('graph: graph.savedToFile 必须是布尔值')
  const filePath = graph.savedToFile ? boundFilePath(graph.filePath) : undefined
  const workspaceId = filePath !== undefined && typeof graph.workspaceId === 'string' && /^[0-9a-f]{64}$/iu.test(graph.workspaceId)
    ? graph.workspaceId.toLowerCase() : undefined
  const parentGraph = boundFilePath(graph.parentGraph)
  const parentNodeId = optionalNodeId(graph.parentNodeId, 'graph.parentNodeId')
  if (typeof selection.truncated !== 'boolean') throw new TypeError('graph: selection.truncated 必须是布尔值')
  const nodeCount = count(graph.nodeCount, 'graph.nodeCount')
  const edgeCount = count(graph.edgeCount, 'graph.edgeCount')
  const selectedNodes = items(selection.nodes, 'selection.nodes')
  const selectedEdges = items(selection.edges, 'selection.edges')
  const selectedNodeCount = count(selection.nodeCount, 'selection.nodeCount')
  const selectedEdgeCount = count(selection.edgeCount, 'selection.edgeCount')
  if (selectedNodeCount > nodeCount) throw new TypeError('graph: selection.nodeCount 不能超过 graph.nodeCount')
  if (selectedEdgeCount > edgeCount) throw new TypeError('graph: selection.edgeCount 不能超过 graph.edgeCount')
  if (selectedNodes.length > selectedNodeCount) throw new TypeError('graph: selection.nodes 超过 selection.nodeCount')
  if (selectedEdges.length > selectedEdgeCount) throw new TypeError('graph: selection.edges 超过 selection.edgeCount')
  if (!selection.truncated && (selectedNodes.length !== selectedNodeCount || selectedEdges.length !== selectedEdgeCount)) {
    throw new TypeError('graph: 未截断的选区必须包含全部选中项')
  }
  return {
    graph: {
      name,
      ...(graphType === undefined ? {} : { graphType }),
      dirty: graph.dirty,
      savedToFile: graph.savedToFile,
      ...(filePath === undefined ? {} : { filePath }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(parentGraph === undefined ? {} : { parentGraph }),
      ...(parentNodeId === undefined ? {} : { parentNodeId }),
      nodeCount,
      edgeCount,
    },
    selection: {
      nodes: selectedNodes, edges: selectedEdges,
      nodeCount: selectedNodeCount, edgeCount: selectedEdgeCount, truncated: selection.truncated,
    },
  }
}

function normalizeWriteEvent(event: GraphFileWriteEvent): GraphFileWriteEvent {
  if (typeof event.filePath !== 'string' || event.filePath.trim() === '') {
    throw new TypeError('graph: writeEvent.filePath 必须是非空字符串')
  }
  if (typeof event.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(event.sha256)) {
    throw new TypeError('graph: writeEvent.sha256 必须是 64 位十六进制字符串')
  }
  if (typeof event.updatedAt !== 'number' || !Number.isFinite(event.updatedAt)) {
    throw new TypeError('graph: writeEvent.updatedAt 必须是有限数字')
  }
  return {
    filePath: event.filePath,
    sha256: event.sha256.toLowerCase(),
    updatedAt: event.updatedAt,
    ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
    ...(typeof event.openInCanvas === 'boolean' ? { openInCanvas: event.openInCanvas } : {}),
  }
}

/**
 * 按根会话持有选区域句柄与轻量写盘信号，并在根会话销毁时撤销投影。
 * 只写自己的域，不读取 Session 或别的插件状态。
 */
export class GraphSelectionRegistry {
  private readonly handles = new Map<string, DomainHandle>()
  private readonly revisions = new Map<string, number>()
  private readonly observersBySession = new Map<string, Set<() => void>>()
  private readonly writeQueues = new Map<string, QueuedWriteEntry[]>()
  private readonly writeSeqs = new Map<string, number>()
  private readonly writeStreams = new Map<string, string>()
  private readonly writeDroppedCounts = new Map<string, number>()
  private readonly writeRevisions = new Map<string, number>()
  private readonly writeObserversBySession = new Map<string, Set<() => void>>()

  /** @param pluginState - 官方状态平面；域所有权跟随打开它的 Host fiber。 */
  constructor(private readonly pluginState: PluginStateApi) {}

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
    this.bump(sessionId)
    this.bumpWrite(sessionId)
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
      this.bumpWrite(sessionId)
      this.revisions.delete(sessionId)
      this.writeRevisions.delete(sessionId)
      return
    }
    try { handle.clear() } catch (error: unknown) {
      // Host fiber unloading may have already closed the underlying domain.
      void error
    } finally {
      this.handles.delete(sessionId)
      this.bump(sessionId)
      this.bumpWrite(sessionId)
      this.revisions.delete(sessionId)
      this.writeRevisions.delete(sessionId)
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
    this.bump(sessionId)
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
    this.bump(sessionId)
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
    const normalized = normalizeWriteEvent(event)
    const nextSeq = (this.writeSeqs.get(sessionId) ?? 0) + 1
    this.writeSeqs.set(sessionId, nextSeq)
    const queue = this.writeQueues.get(sessionId) ?? []
    if (queue.length >= MAX_WRITE_QUEUE) {
      queue.shift()
      this.writeDroppedCounts.set(sessionId, (this.writeDroppedCounts.get(sessionId) ?? 0) + 1)
    }
    queue.push({ seq: nextSeq, event: { ...normalized, streamId, sequence: nextSeq } })
    this.writeQueues.set(sessionId, queue)
    this.bumpWrite(sessionId)
    return true
  }

  /**
   * 读取指定根会话最近一次 AI 写盘信号。
   * @param sessionId - 目标根会话 ID。
   * @returns 最近一次写盘信号，尚无写盘时为 `null`。
   */
  latestWrite(sessionId: string): GraphFileWriteEvent | null {
    if (!this.handles.has(sessionId)) return null
    const queue = this.writeQueues.get(sessionId)
    return queue?.at(-1)?.event ?? null
  }

  /**
   * 按从旧到新顺序读取当前会话有界队列中保留的写盘通知（最多 32 条）。
   * @param sessionId - 目标根会话 ID。
   * @returns 当前缓冲的写盘事件列表。
   */
  queuedWrites(sessionId: string): readonly GraphFileWriteEvent[] {
    if (!this.handles.has(sessionId)) return []
    return (this.writeQueues.get(sessionId) ?? []).map(entry => entry.event)
  }

  /**
   * 查询指定根会话因队列超过 {@link MAX_WRITE_QUEUE}（32 条）而丢弃的最老写盘事件数量。
   * @param sessionId - 目标根会话 ID。
   * @returns 已淘汰的最老事件条数。
   */
  droppedWriteCount(sessionId: string): number {
    if (!this.handles.has(sessionId)) return 0
    return this.writeDroppedCounts.get(sessionId) ?? 0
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
      const version = this.revisions.get(sessionId) ?? 0
      yield this.current(sessionId)
      await this.wait(sessionId, version, signal)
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
      const version = this.writeRevisions.get(sessionId) ?? 0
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
      await this.waitWrite(sessionId, version, signal)
    }
  }

  private require(sessionId: string): DomainHandle {
    const handle = this.handles.get(sessionId)
    if (handle === undefined) throw new Error('graph: 会话不在运行或已关闭，无法写入图选区')
    return handle
  }

  private bump(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1)
    const observers = this.observersBySession.get(sessionId)
    if (observers !== undefined) {
      for (const notify of [...observers]) notify()
    }
  }

  private bumpWrite(sessionId: string): void {
    this.writeRevisions.set(sessionId, (this.writeRevisions.get(sessionId) ?? 0) + 1)
    const observers = this.writeObserversBySession.get(sessionId)
    if (observers !== undefined) {
      for (const notify of [...observers]) notify()
    }
  }

  private wait(sessionId: string, version: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (version !== (this.revisions.get(sessionId) ?? 0)) return Promise.resolve()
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

  private waitWrite(sessionId: string, version: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (version !== (this.writeRevisions.get(sessionId) ?? 0)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        const bucket = this.writeObserversBySession.get(sessionId)
        if (bucket !== undefined) {
          bucket.delete(changed)
          if (bucket.size === 0) this.writeObserversBySession.delete(sessionId)
        }
        signal.removeEventListener('abort', aborted)
      }
      const changed = (): void => { cleanup(); resolve() }
      const aborted = (): void => {
        cleanup()
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      let bucket = this.writeObserversBySession.get(sessionId)
      if (bucket === undefined) {
        bucket = new Set()
        this.writeObserversBySession.set(sessionId, bucket)
      }
      bucket.add(changed)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }
}
