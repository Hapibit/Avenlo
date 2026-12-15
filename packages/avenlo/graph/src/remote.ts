/** 图工作台选区与写盘同步的官方 Remote；Host 拥有真源，客户端只提交摘要并按根会话订阅。 */
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isSafeRelativeSourcePath, prepareGraphObjectWrite } from './graph-file.ts'
import {
  GRAPH_ATTACHMENT_EXTENSION_PATTERN,
  GRAPH_TYPES,
  MAX_GRAPH_ATTACHMENT_BYTES,
  type GraphAttachmentDownload,
  type GraphAttachmentRef,
  type GraphFileWriteEvent,
  type GraphRenamePayload,
  type GraphSummaryItem,
  type GraphType,
  type GraphWorkspaceFilePayload,
} from './selection-types.ts'
import type { GraphSelectionRegistry, GraphSelectionState } from './selection.ts'
import {
  assertGraphFileExtension,
  captureGraphWorkspace,
  cwdOfAgent,
  hashBytes,
  readValidatedWorkspaceGraph,
  resolveCanonicalInside,
  writeValidatedWorkspaceGraph,
  type GraphReadCache,
} from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloGraphUi: GraphUiRemote
    /** Host 侧只读已核验桌宠输入来源服务（绑定 sessionId + messageId + requestId，纯内存零落盘）。 */
    avenloPetPresence: {
      verifiedPetTextForMessage?(sessionId: string, messageId: string): string | undefined
      isVerifiedPetMessage?(sessionId: string, messageId: string, requestId?: string): boolean
    }
  }
}

const MAX_LIST_DEPTH = 6
const MAX_LIST_GRAPHS = 200
const MAX_CHILD_GRAPH_BYTES = 2 * 1024 * 1024
const MAX_SUMMARY_CACHE_ENTRIES = 512
const MAX_READ_CACHE_ENTRIES = 128
const GRAPH_SCAN_CONCURRENCY = 12
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.vite', 'lib', 'coverage'])

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex
      nextIndex += 1
      const item = items[idx]
      if (item === undefined) continue
      results[idx] = await worker(item, idx)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseValidatedMutableGraph(rawText: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: rawText })
  if (!isPlainObject(parsed)) throw new Error('图文件顶层必须是对象。')
  return parsed
}

function serializeValidatedGraphText(parsed: Record<string, unknown>): string {
  const text = `${JSON.stringify(parsed, null, 2)}\n`
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: text })
  return text
}

async function withSortedFileLocks<T>(
  paths: readonly string[],
  run: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const ordered = [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const enter = (index: number): Promise<T> => {
    const target = ordered[index]
    if (target === undefined) return run()
    return withFileLock(target, () => enter(index + 1), { signal })
  }
  return enter(0)
}

async function probeExistingChildGraph(
  workspaceDir: string,
  parentAbs: string,
  nodeId: string,
): Promise<{ readonly childAbs: string; readonly childRel: string } | undefined> {
  try {
    const parentStat = await lstat(parentAbs)
    if (parentStat.isSymbolicLink() || !parentStat.isFile() || parentStat.size > MAX_CHILD_GRAPH_BYTES) return undefined
    const rawParent = await readFile(parentAbs, 'utf8')
    const parsed: unknown = JSON.parse(rawParent)
    if (!isPlainObject(parsed) || !Array.isArray(parsed.nodes)) return undefined
    const targetNode = parsed.nodes.find((item): item is Record<string, unknown> => isPlainObject(item) && item.id === nodeId)
    const rawChild = typeof targetNode?.childGraph === 'string' ? targetNode.childGraph.trim() : ''
    if (rawChild === '' || !isSafeRelativeSourcePath(rawChild) || !/\.graph\.json$|\.json$/iu.test(rawChild)) {
      return undefined
    }
    const childAbs = await resolveCanonicalInside(workspaceDir, rawChild)
    if (childAbs === parentAbs) return undefined
    const childStat = await lstat(childAbs)
    if (childStat.isSymbolicLink() || !childStat.isFile() || childStat.size > MAX_CHILD_GRAPH_BYTES) return undefined
    const childRel = relative(workspaceDir, childAbs).split(sep).join('/')
    return { childAbs, childRel }
  } catch {
    return undefined
  }
}

function assertImageMagicBytes(extension: string, decoded: Buffer): void {
  if (extension === '.png') {
    const ok = decoded.length >= 8
      && decoded[0] === 0x89 && decoded[1] === 0x50 && decoded[2] === 0x4e && decoded[3] === 0x47
      && decoded[4] === 0x0d && decoded[5] === 0x0a && decoded[6] === 0x1a && decoded[7] === 0x0a
    if (!ok) throw new Error('graph: PNG 附件字节头校验失败。')
    return
  }
  if (extension === '.jpg' || extension === '.jpeg') {
    const ok = decoded.length >= 3 && decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff
    if (!ok) throw new Error('graph: JPEG 附件字节头校验失败。')
    return
  }
  if (extension === '.gif') {
    const header = decoded.subarray(0, 6).toString('ascii')
    if (header !== 'GIF87a' && header !== 'GIF89a') throw new Error('graph: GIF 附件字节头校验失败。')
    return
  }
  if (extension === '.webp') {
    const ok = decoded.length >= 12
      && decoded.subarray(0, 4).toString('ascii') === 'RIFF'
      && decoded.subarray(8, 12).toString('ascii') === 'WEBP'
    if (!ok) throw new Error('graph: WebP 附件字节头校验失败。')
  }
}

function attachmentExtension(name: string): string {
  const suffix = GRAPH_ATTACHMENT_EXTENSION_PATTERN.exec(name)?.[0]
  if (
    suffix === undefined
    || name.trim() !== name
    || name.length === suffix.length
    || /[\\/:\p{Cc}]/u.test(name)
    || name.length > 200
  ) {
    throw new Error('graph: 不支持此附件文件名。')
  }
  return suffix.toLowerCase()
}

/** Exact graph file and revision authorized by the owner's draft, plus same-turn linked child graphs. */
export interface PreparedGraphEdit {
  readonly path: string
  readonly workspaceId: string
  readonly sha256: string
  readonly linkedFiles?: ReadonlyMap<string, string>
}

type EditTicket = {
  path: string
  readonly workspaceId: string
  sha256: string
  readonly linkedFiles: Map<string, string>
  readonly expires: number
  turn?: number
}
const editMarker = /\[\[avenlo-graph-edit:([a-f0-9-]{36})\]\]/gu

/** 用户图工作台与逻辑模型之间的选区及文件同步通道；不写 Session、不读其他插件状态。 */
export class GraphUiRemote extends TypertRemoteService {
  private readonly editTickets = new WeakMap<Agent['session'], Map<string, EditTicket>>()
  private readonly summaryCache = new Map<string, {
    readonly mtimeMs: number
    readonly ctimeMs: number
    readonly size: number
    readonly summary: Omit<GraphSummaryItem, 'filePath' | 'updatedAt'>
  }>()
  private readonly readPayloadCache = new Map<string, {
    readonly mtimeMs: number
    readonly ctimeMs: number
    readonly size: number
    readonly text: string
    readonly sha256: string
  }>()
  private summaryCacheHits = 0
  private summaryCacheMisses = 0
  private readCacheHits = 0
  private readCacheMisses = 0

  /**
   * Return read-only `(mtimeMs, size)` cache hit/miss diagnostics for unit tests.
   * @returns Summary and read payload cache hit/miss counters.
   */
  getReadCacheStats(): {
    readonly summaryHits: number
    readonly summaryMisses: number
    readonly readHits: number
    readonly readMisses: number
  } {
    return {
      summaryHits: this.summaryCacheHits,
      summaryMisses: this.summaryCacheMisses,
      readHits: this.readCacheHits,
      readMisses: this.readCacheMisses,
    }
  }

  private invalidateCachedPath(targetAbs: string): void {
    this.summaryCache.delete(targetAbs)
    this.readPayloadCache.delete(targetAbs)
  }

  private createReadCacheAdapter(): GraphReadCache {
    return {
      get: (target, mtimeMs, ctimeMs, size) => {
        const hit = this.readPayloadCache.get(target)
        if (hit !== undefined && hit.mtimeMs === mtimeMs && hit.ctimeMs === ctimeMs && hit.size === size) {
          this.readCacheHits += 1
          this.readPayloadCache.delete(target)
          this.readPayloadCache.set(target, hit)
          return { text: hit.text, sha256: hit.sha256 }
        }
        this.readCacheMisses += 1
        return undefined
      },
      set: (target, mtimeMs, ctimeMs, size, text, sha256) => {
        if (this.readPayloadCache.has(target)) this.readPayloadCache.delete(target)
        while (this.readPayloadCache.size >= MAX_READ_CACHE_ENTRIES) {
          const oldest = this.readPayloadCache.keys().next().value
          if (oldest === undefined) break
          this.readPayloadCache.delete(oldest)
        }
        this.readPayloadCache.set(target, { mtimeMs, ctimeMs, size, text, sha256 })
      },
    }
  }
  /**
   * @param ctx - 原 Host fiber。
   * @param registry - 同一 Host 持有的会话级选区域。
   * @param lifetime - 所属插件卸载时终止流和写入。
   */
  constructor(ctx: Context, private readonly registry: GraphSelectionRegistry, private readonly lifetime: AbortSignal) {
    super(ctx, 'avenloGraphUi', { namespace: 'avenloGraph' })
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('graph: 仅拥有者的用户界面可以读取或修改图选区。')
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private requireLiveRootAgent(sessionId: string): Agent {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new Error('graph: sessionId 必须是非空字符串。')
    }
    const agents: AgentRegistry | undefined = this.ctx.get('agents')
    const agent = agents?.get(sessionId as SessionId)
    if (agents === undefined || agent === undefined || !agents.roots().includes(agent) || agent.session.header.origin === 'subagent') {
      throw new Error(`graph: 会话 "${sessionId}" 不是当前运行中的根会话，拒绝访问图状态。`)
    }
    return agent
  }

  /**
   * 写入当前显示图与选区；只接受活体根会话的规范化摘要，未选中时传空数组。
   * @param sessionId - 图所属的 live 根 Session。
   * @param state - 图标识、脏标记与选中项摘要。
   * @param signal - 请求取消信号。
   */
  @Remote
  update(sessionId: string, state: GraphSelectionState, signal: AbortSignal): void {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    this.registry.set(sessionId, state)
  }

  /**
   * 清除指定根 Session 的选区投影；关闭图或用户点清除时调用。
   * @param sessionId - 选区所属的 live 根 Session。
   * @param signal - 请求取消信号。
   */
  @Remote
  clear(sessionId: string, signal: AbortSignal): void {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    this.registry.clear(sessionId)
  }

  /**
   * 读取当前选区，供输入区重新挂载时恢复提示。
   * @param sessionId - 图所属的 live 根 Session。
   * @param signal - 请求取消信号。
   * @returns 当前摘要，未打开或没有值时返回 `null`。
   */
  @Remote
  current(sessionId: string, signal: AbortSignal): GraphSelectionState | null {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    return this.registry.current(sessionId)
  }

  /**
   * 选区变化流；首帧立即给出当前值，之后每次写入/清除发一帧。
   * @param sessionId - 图所属的 live 根 Session。
   * @param signal - 流取消信号。
   * @returns The current selection followed by updates while the Session remains attached.
   */
  @Remote({ mode: 'stream' })
  async *watch(sessionId: string, signal: AbortSignal): AsyncIterable<GraphSelectionState | null> {
    const combined = this.control(signal)
    this.requireLiveRootAgent(sessionId)
    yield* this.registry.watch(sessionId, combined)
  }

  /**
   * AI 写盘事件流；首帧给出当前根会话最近一次写盘记录，之后每次 `avenlo_graph_write` 成功落盘推一帧。
   * @param sessionId - 图所属的 live 根 Session。
   * @param signal - 流取消信号。
   * @returns Replayable graph-write notifications for the owned root Session.
   */
  @Remote({ mode: 'stream' })
  async *watchWrites(sessionId: string, signal: AbortSignal): AsyncIterable<GraphFileWriteEvent | null> {
    const combined = this.control(signal)
    this.requireLiveRootAgent(sessionId)
    yield* this.registry.watchWrites(sessionId, combined)
  }

  /**
   * 读取根会话工作目录内已通过校验的 `.graph.json` 文件，使无 `FileSystemFileHandle` 的浏览器也能合并 AI 写盘。
   * @param sessionId - 图所属的 live 根 Session。
   * @param filePath - 工作区内图文件相对路径。
   * @param signal - 请求取消信号。
   * @returns 规范化相对路径、JSON 原文与 SHA-256。
   */
  @Remote
  async readGraph(sessionId: string, filePath: string, signal: AbortSignal): Promise<GraphWorkspaceFilePayload> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    return readValidatedWorkspaceGraph(cwdOfAgent(rootAgent), filePath, {
      currentCwd: () => {
        if (this.requireLiveRootAgent(sessionId) !== rootAgent) throw new Error('graph: 读取所属根会话已更换。')
        return cwdOfAgent(rootAgent)
      },
      verifyTarget: (normalizedPath, scope) => {
        const binding = this.registry.current(sessionId)?.graph
        if (binding?.filePath === normalizedPath && binding.workspaceId !== scope.id) {
          throw new Error('graph: 图绑定的工作目录已变化，请重新打开原文件或将当前图另存为新文件。')
        }
      },
      signal: combined,
      cache: this.createReadCacheAdapter(),
    })
  }

  /**
   * Seal the on-disk file and revision named in an owner-created Composer draft.
   * @param sessionId - Live root Session that owns the draft.
   * @param path - Workspace-relative graph file selected in the owner's canvas.
   * @param workspaceId - Identity of that canvas's workspace.
   * @param expectedHash - Current on-disk revision observed by the canvas.
   * @param signal - Draft cancellation.
   * @returns The opaque edit ticket to include in the submitted draft text.
   */
  @Remote
  async prepareEdit(sessionId: string, path: string, workspaceId: string, expectedHash: string, signal: AbortSignal): Promise<string> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    if (this.ctx.get('sessionQuery') === undefined || this.ctx.get('sessions')?.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 无法读取原会话，不能发起原图修改。')
    }
    const observed = await readValidatedWorkspaceGraph(cwdOfAgent(agent), path, {
      currentCwd: () => cwdOfAgent(agent),
      verifyTarget: (_path, scope) => {
        if (scope.id !== workspaceId) throw new Error('graph: 原图工作目录已变化，请重新打开原图。')
      },
    })
    combined.throwIfAborted()
    if (this.requireLiveRootAgent(sessionId) !== agent || observed.workspaceId !== workspaceId || observed.sha256 !== expectedHash) {
      throw new Error('graph: 原图版本已变化，请重新打开原图再发起修改。')
    }
    const ticketId = randomUUID()
    let tickets = this.editTickets.get(agent.session)
    if (tickets === undefined) { tickets = new Map(); this.editTickets.set(agent.session, tickets) }
    if (tickets.size >= 32) {
      const oldest = tickets.keys().next().value
      if (oldest !== undefined) tickets.delete(oldest)
    }
    tickets.set(ticketId, {
      path: observed.filePath,
      workspaceId,
      sha256: observed.sha256,
      linkedFiles: new Map(),
      expires: Date.now() + 24 * 60 * 60 * 1000,
    })
    return ticketId
  }

  /**
   * Advance any active non-expired edit tickets for `(filePath, oldSha256)` to `nextSha256`
   * after an authorized owner auto-save or same-turn patch commit.
   * @param session - Root session owning the edit tickets.
   * @param filePath - Normalized workspace-relative graph path.
   * @param expectedOldSha256 - Previous disk revision hash recorded when the ticket was minted.
   * @param nextSha256 - Committed replacement revision hash.
   * @returns Number of active edit tickets updated.
   */
  advanceEditTicketHash(
    session: Agent['session'],
    filePath: string,
    expectedOldSha256: string,
    nextSha256: string,
  ): number {
    const tickets = this.editTickets.get(session)
    if (tickets === undefined) return 0
    const now = Date.now()
    let updated = 0
    for (const ticket of tickets.values()) {
      if (ticket.expires <= now) continue
      if (ticket.path === filePath && ticket.sha256 === expectedOldSha256) {
        ticket.sha256 = nextSha256
        updated += 1
      } else if (ticket.linkedFiles.get(filePath) === expectedOldSha256) {
        ticket.linkedFiles.set(filePath, nextSha256)
        updated += 1
      }
    }
    return updated
  }

  /**
   * Record or advance a linked child graph revision on any active edit ticket bound to `parentFilePath`
   * (either as the primary ticket path or as an already-linked ancestor graph in the same turn).
   * @param session - Root session owning the edit tickets.
   * @param parentFilePath - Normalized workspace-relative path of the parent graph.
   * @param childFilePath - Normalized workspace-relative path of the linked child graph.
   * @param nextChildSha256 - Committed SHA-256 of the linked child graph.
   * @param expectedOldChildSha256 - Previous child SHA-256 when updating an existing linked child.
   * @returns Number of active edit tickets updated.
   */
  recordLinkedWrite(
    session: Agent['session'],
    parentFilePath: string,
    childFilePath: string,
    nextChildSha256: string,
    expectedOldChildSha256?: string,
  ): number {
    const tickets = this.editTickets.get(session)
    if (tickets === undefined) return 0
    const now = Date.now()
    let updated = 0
    for (const ticket of tickets.values()) {
      if (ticket.expires <= now) continue
      const parentAuthorized = ticket.path === parentFilePath || ticket.linkedFiles.has(parentFilePath)
      if (!parentAuthorized || ticket.path === childFilePath) continue
      const trackedSha = ticket.linkedFiles.get(childFilePath)
      if (trackedSha !== undefined && expectedOldChildSha256 !== undefined && trackedSha !== expectedOldChildSha256) {
        continue
      }
      ticket.linkedFiles.set(childFilePath, nextChildSha256)
      updated += 1
    }
    return updated
  }

  /**
   * 同步更新与原文件路径和历史哈希匹配的编辑凭据到新路径与新哈希，避免重命名后继续发编辑请求失效。
   * @param session - 持有图编辑凭据的根会话。
   * @param oldFilePath - 重命名前的规范相对路径。
   * @param expectedOldSha256 - 重命名前磁盘版本 SHA-256。
   * @param newFilePath - 重命名后的规范相对路径。
   * @param nextSha256 - 重命名后新磁盘版本 SHA-256。
   * @returns 更新的活跃凭据数量。
   */
  rebindEditTicket(
    session: Agent['session'],
    oldFilePath: string,
    expectedOldSha256: string,
    newFilePath: string,
    nextSha256: string,
  ): number {
    const tickets = this.editTickets.get(session)
    if (tickets === undefined) return 0
    const now = Date.now()
    let updated = 0
    for (const ticket of tickets.values()) {
      if (ticket.expires <= now) continue
      if (ticket.path === oldFilePath && ticket.sha256 === expectedOldSha256) {
        ticket.path = newFilePath
        ticket.sha256 = nextSha256
        updated += 1
      } else if (ticket.linkedFiles.get(oldFilePath) === expectedOldSha256) {
        ticket.linkedFiles.delete(oldFilePath)
        ticket.linkedFiles.set(newFilePath, nextSha256)
        updated += 1
      }
    }
    return updated
  }

  /**
   * List `.graph.json` files inside the live root Session's workspace with bounded depth and entry count.
   * @param sessionId - 图所属的 live 根 Session。
   * @param signal - 请求取消信号。
   * @returns Sorted workspace-relative POSIX `.graph.json` file paths.
   */
  @Remote
  async listGraphs(sessionId: string, signal: AbortSignal): Promise<readonly string[]> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(rootAgent)
    const canonicalRoot = (await captureGraphWorkspace(directory)).directory
    const discovered: string[] = []
    let level: Array<{ readonly abs: string; readonly rel: string; readonly depth: number }> = [
      { abs: canonicalRoot, rel: '', depth: 0 },
    ]
    while (level.length > 0 && discovered.length < MAX_LIST_GRAPHS) {
      combined.throwIfAborted()
      const listed = await mapWithConcurrency(level, GRAPH_SCAN_CONCURRENCY, async current => ({
        current,
        entries: await readdir(current.abs, { withFileTypes: true }).catch(() => undefined),
      }))
      const nextLevel: Array<{ readonly abs: string; readonly rel: string; readonly depth: number }> = []
      for (const { current, entries } of listed) {
        if (discovered.length >= MAX_LIST_GRAPHS) break
        if (entries === undefined) continue
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (discovered.length >= MAX_LIST_GRAPHS) break
          if (entry.isSymbolicLink()) continue
          const full = join(current.abs, entry.name)
          let isDir = entry.isDirectory()
          let isFile = entry.isFile()
          if (!isDir && !isFile) {
            const stats = await lstat(full).catch(() => undefined)
            if (stats === undefined || stats.isSymbolicLink()) continue
            isDir = stats.isDirectory()
            isFile = stats.isFile()
          }
          const relPath = current.rel === '' ? entry.name : `${current.rel}/${entry.name}`
          if (isDir) {
            if (current.depth < MAX_LIST_DEPTH && !SKIP_SCAN_DIRS.has(entry.name)) {
              nextLevel.push({ abs: full, rel: relPath, depth: current.depth + 1 })
            }
            continue
          }
          if (isFile && /\.graph\.json$/iu.test(entry.name)) {
            discovered.push(relPath)
          }
        }
      }
      level = nextLevel
    }
    discovered.sort((a, b) => a.localeCompare(b))
    return discovered
  }

  /**
   * 扫描根会话工作区内的 `.graph.json` 文件并返回可读名称、图类型、节点边数与最近修改时间摘要，按修改时间倒序排列。
   * @param sessionId - 图所属的 live 根 Session。
   * @param signal - 请求取消信号。
   * @returns 工作区内图文件的可读摘要列表。
   */
  @Remote
  async listGraphSummaries(sessionId: string, signal: AbortSignal): Promise<readonly GraphSummaryItem[]> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(rootAgent)
    const scope = await captureGraphWorkspace(directory)
    const paths = await this.listGraphs(sessionId, combined)
    const allowedTypes: ReadonlySet<string> = new Set(GRAPH_TYPES)
    const rawSummaries = await mapWithConcurrency(
      paths,
      GRAPH_SCAN_CONCURRENCY,
      async (relPath): Promise<GraphSummaryItem | undefined> => {
        combined.throwIfAborted()
        const targetAbs = await resolveCanonicalInside(scope.directory, relPath).catch(() => undefined)
        if (targetAbs === undefined) return undefined
        const stats = await lstat(targetAbs).catch(() => undefined)
        if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) return undefined
        const mtimeMs = Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : 0
        const ctimeMs = Number.isFinite(stats.ctimeMs) ? stats.ctimeMs : 0
        const updatedAt = Math.round(mtimeMs)
        const cached = this.summaryCache.get(targetAbs)
        if (
          cached !== undefined
          && cached.mtimeMs === mtimeMs
          && cached.ctimeMs === ctimeMs
          && cached.size === stats.size
        ) {
          this.summaryCacheHits += 1
          this.summaryCache.delete(targetAbs)
          this.summaryCache.set(targetAbs, cached)
          return {
            filePath: relPath,
            ...cached.summary,
            updatedAt,
          }
        }
        this.summaryCacheMisses += 1
        if (stats.size > MAX_CHILD_GRAPH_BYTES) {
          return { filePath: relPath, nodeCount: 0, edgeCount: 0, updatedAt }
        }
        const rawText = await readFile(targetAbs, { encoding: 'utf8', signal: combined }).catch(() => undefined)
        if (rawText === undefined) {
          return { filePath: relPath, nodeCount: 0, edgeCount: 0, updatedAt }
        }
        let summaryBody: Omit<GraphSummaryItem, 'filePath' | 'updatedAt'> = { nodeCount: 0, edgeCount: 0 }
        try {
          const parsed: unknown = JSON.parse(rawText)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>
            const rawName = typeof record.name === 'string' ? record.name.trim() : ''
            const graphType = typeof record.graphType === 'string' && allowedTypes.has(record.graphType)
              ? (record.graphType as GraphType)
              : undefined
            const rawParentGraph = typeof record.parentGraph === 'string' ? record.parentGraph.trim() : ''
            const parentGraph = rawParentGraph !== ''
              && isSafeRelativeSourcePath(rawParentGraph)
              && /\.graph\.json$|\.json$/iu.test(rawParentGraph)
              ? rawParentGraph
              : undefined
            const rawParentNodeId = typeof record.parentNodeId === 'string' ? record.parentNodeId.trim() : ''
            const parentNodeId = rawParentNodeId !== '' && rawParentNodeId.length <= 200 ? rawParentNodeId : undefined
            const nodeCount = Array.isArray(record.nodes) ? record.nodes.length : 0
            const edgeCount = Array.isArray(record.edges) ? record.edges.length : 0
            summaryBody = {
              ...(rawName !== '' ? { name: rawName } : {}),
              ...(graphType !== undefined ? { graphType } : {}),
              ...(parentGraph !== undefined ? { parentGraph } : {}),
              ...(parentNodeId !== undefined ? { parentNodeId } : {}),
              nodeCount,
              edgeCount,
            }
          }
        } catch {
          summaryBody = { nodeCount: 0, edgeCount: 0 }
        }
        if (this.summaryCache.has(targetAbs)) this.summaryCache.delete(targetAbs)
        while (this.summaryCache.size >= MAX_SUMMARY_CACHE_ENTRIES) {
          const oldest = this.summaryCache.keys().next().value
          if (oldest === undefined) break
          this.summaryCache.delete(oldest)
        }
        this.summaryCache.set(targetAbs, {
          mtimeMs,
          ctimeMs,
          size: stats.size,
          summary: summaryBody,
        })
        return {
          filePath: relPath,
          ...summaryBody,
          updatedAt,
        }
      },
    )
    const summaries = rawSummaries.filter((item): item is GraphSummaryItem => item !== undefined)
    summaries.sort((a, b) => b.updatedAt - a.updatedAt || a.filePath.localeCompare(b.filePath))
    return summaries
  }

  /**
   * Atomically create a linked child `.graph.json` under `.avenlo/graphs/`, set `parentGraph`, and link
   * `childGraph` onto the parent node using deterministic sorted lock order.
   * @param sessionId - 图所属的 live 根 Session。
   * @param parentPath - Existing parent `.graph.json` path.
   * @param nodeId - Node identifier inside `parentPath` to link.
   * @param title - Child graph display title.
   * @param signal - 请求取消信号。
   * @returns Committed payloads for both `parent` and `child` graph files.
   */
  @Remote
  async createChildGraph(
    sessionId: string,
    parentPath: string,
    nodeId: string,
    title: string,
    signal: AbortSignal,
  ): Promise<{ readonly parent: GraphWorkspaceFilePayload; readonly child: GraphWorkspaceFilePayload }> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(rootAgent)
    assertGraphFileExtension(parentPath)
    const scope = await captureGraphWorkspace(directory)
    const parentAbs = await resolveCanonicalInside(scope.directory, parentPath)
    assertGraphFileExtension(parentAbs)
    const parentRel = relative(scope.directory, parentAbs).split(sep).join('/')
    const probedExisting = await probeExistingChildGraph(scope.directory, parentAbs, nodeId)
    if (probedExisting !== undefined) {
      const reused = await withSortedFileLocks([parentAbs, probedExisting.childAbs], async () => {
        combined.throwIfAborted()
        if (this.requireLiveRootAgent(sessionId) !== rootAgent) {
          throw new Error('graph: 创建子图期间所属工作区或会话已变化。')
        }
        const liveScope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
        if (liveScope.id !== scope.id) {
          throw new Error('graph: 创建子图期间所属工作区或会话已变化。')
        }
        if (
          (await resolveCanonicalInside(scope.directory, parentRel)) !== parentAbs
          || (await resolveCanonicalInside(scope.directory, probedExisting.childRel)) !== probedExisting.childAbs
        ) {
          return undefined
        }
        const parentStat = await lstat(parentAbs).catch(() => undefined)
        const childStat = await lstat(probedExisting.childAbs).catch(() => undefined)
        if (
          parentStat === undefined || parentStat.isSymbolicLink() || !parentStat.isFile()
          || parentStat.size > MAX_CHILD_GRAPH_BYTES
          || childStat === undefined || childStat.isSymbolicLink() || !childStat.isFile()
          || childStat.size > MAX_CHILD_GRAPH_BYTES
        ) {
          return undefined
        }
        const parentBytes = await readFile(parentAbs)
        const childBytes = await readFile(probedExisting.childAbs)
        if (parentBytes.byteLength > MAX_CHILD_GRAPH_BYTES || childBytes.byteLength > MAX_CHILD_GRAPH_BYTES) {
          return undefined
        }
        const parentRawText = parentBytes.toString('utf8')
        const childRawText = childBytes.toString('utf8')
        const parsedParent = parseValidatedMutableGraph(parentRawText)
        const parsedChild = parseValidatedMutableGraph(childRawText)
        const nodes = Array.isArray(parsedParent.nodes) ? (parsedParent.nodes as Array<Record<string, unknown>>) : []
        const targetNode = nodes.find(node => node.id === nodeId)
        if (targetNode === undefined) return undefined
        const linkedRel = typeof targetNode.childGraph === 'string' ? targetNode.childGraph.trim() : ''
        if (linkedRel !== probedExisting.childRel) return undefined

        const parentSha = hashBytes(parentBytes)
        const oldChildSha = hashBytes(childBytes)
        if (parsedChild.parentGraph === parentRel && parsedChild.parentNodeId === nodeId) {
          return {
            parent: { filePath: parentRel, text: parentRawText, sha256: parentSha, workspaceId: scope.id },
            child: { filePath: probedExisting.childRel, text: childRawText, sha256: oldChildSha, workspaceId: scope.id },
          }
        }
        parsedChild.parentGraph = parentRel
        parsedChild.parentNodeId = nodeId
        const nextChildText = serializeValidatedGraphText(parsedChild)
        if (Buffer.byteLength(nextChildText, 'utf8') > MAX_CHILD_GRAPH_BYTES) {
          throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${probedExisting.childAbs}`)
        }
        await writeFileAtomic(probedExisting.childAbs, nextChildText, { mode: 0o644 })
        this.invalidateCachedPath(probedExisting.childAbs)
        const nextChildSha = hashBytes(Buffer.from(nextChildText, 'utf8'))
        this.advanceEditTicketHash(rootAgent.session, probedExisting.childRel, oldChildSha, nextChildSha)
        this.recordLinkedWrite(rootAgent.session, parentRel, probedExisting.childRel, nextChildSha, oldChildSha)
        return {
          parent: { filePath: parentRel, text: parentRawText, sha256: parentSha, workspaceId: scope.id },
          child: { filePath: probedExisting.childRel, text: nextChildText, sha256: nextChildSha, workspaceId: scope.id },
        }
      }, combined)
      if (reused !== undefined) return reused
    }

    const slug = (title.trim() || nodeId)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 40) || 'subgraph'
    const childRel = `.avenlo/graphs/${slug}-${randomUUID().slice(0, 8)}.graph.json`
    const childAbs = await resolveCanonicalInside(scope.directory, childRel)
    const normalizedChildRel = relative(scope.directory, childAbs).split(sep).join('/')
    if (parentAbs === childAbs) throw new Error('graph: 父图与子图路径不能相同。')

    await mkdir(dirname(childAbs), { recursive: true })

    return withSortedFileLocks([parentAbs, childAbs], async () => {
      combined.throwIfAborted()
      if (this.requireLiveRootAgent(sessionId) !== rootAgent) {
        throw new Error('graph: 创建子图期间所属工作区或会话已变化。')
      }
      const liveScope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
      if (liveScope.id !== scope.id) {
        throw new Error('graph: 创建子图期间所属工作区或会话已变化。')
      }
      if (
        (await resolveCanonicalInside(scope.directory, parentRel)) !== parentAbs
        || (await resolveCanonicalInside(scope.directory, normalizedChildRel)) !== childAbs
      ) {
        throw new Error('graph: 创建子图期间目标路径校验发生变化。')
      }
      const existingChild = await lstat(childAbs).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (existingChild !== undefined) throw new Error(`graph: 目标子图已存在：${normalizedChildRel}`)

      const parentStat = await lstat(parentAbs)
      if (parentStat.isSymbolicLink() || !parentStat.isFile()) {
        throw new Error('graph: 父图路径必须是工作区内的常规文件（拒绝符号链接）。')
      }
      if (parentStat.size > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件超过 2MB，拒绝链接子图：${parentAbs}`)
      }
      const parentBytes = await readFile(parentAbs)
      if (parentBytes.byteLength > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件超过 2MB，拒绝链接子图：${parentAbs}`)
      }
      const oldParentHash = hashBytes(parentBytes)
      const parentRawText = parentBytes.toString('utf8')
      const parsedParent = parseValidatedMutableGraph(parentRawText)
      const nodes = Array.isArray(parsedParent.nodes) ? (parsedParent.nodes as Array<Record<string, unknown>>) : []
      const targetNode = nodes.find(node => node.id === nodeId)
      if (targetNode === undefined) throw new Error(`graph: 父图中不存在节点 "${nodeId}"。`)

      targetNode.childGraph = normalizedChildRel
      const nextParentText = serializeValidatedGraphText(parsedParent)
      if (Buffer.byteLength(nextParentText, 'utf8') > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${parentAbs}`)
      }
      const childDoc = {
        format: 'avenlo-graph',
        version: 1,
        name: title.trim() || nodeId,
        parentGraph: parentRel,
        parentNodeId: nodeId,
        nodes: [],
        edges: [],
      }
      const childText = serializeValidatedGraphText(childDoc)

      await writeFileAtomic(childAbs, childText, { mode: 0o644 })
      await writeFileAtomic(parentAbs, nextParentText, { mode: 0o644 })
      this.invalidateCachedPath(childAbs)
      this.invalidateCachedPath(parentAbs)

      const parentSha = hashBytes(Buffer.from(nextParentText, 'utf8'))
      const childSha = hashBytes(Buffer.from(childText, 'utf8'))
      this.advanceEditTicketHash(rootAgent.session, parentRel, oldParentHash, parentSha)
      this.recordLinkedWrite(rootAgent.session, parentRel, normalizedChildRel, childSha)
      return {
        parent: { filePath: parentRel, text: nextParentText, sha256: parentSha, workspaceId: scope.id },
        child: { filePath: normalizedChildRel, text: childText, sha256: childSha, workspaceId: scope.id },
      }
    }, combined)
  }

  /**
   * Resolve the explicit edit ticket only from actual user input of an open root turn.
   * @param agent - Live root Agent owning the tool request's conversation.
   * @param signal - Cancellation of the graph tool observing its request.
   * @returns The fixed graph target, if the current request includes a prepared edit.
   */
  async currentPreparedEdit(agent: Agent, signal?: AbortSignal): Promise<PreparedGraphEdit | undefined> {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined && !this.editTickets.has(agent.session)) return undefined
    const sessions = this.ctx.get('sessions')
    if (query === undefined || sessions?.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 无法核验本轮的原图修改凭据。')
    }
    using observation = await query.observeSession(agent.session.id, {
      projectionMode: 'none', ...(signal === undefined ? {} : { signal }),
    })
    signal?.throwIfAborted()
    if (observation.source !== 'live' || sessions.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 本轮原图修改对应的会话已变化。')
    }
    const found = new Set<string>()
    const events = observation.events
    for (let index = events.length - 1; index >= observation.inheritedEventCount; index--) {
      const event = events[index]
      if (event === undefined || event.type === 'turn/end') return undefined
      if (event.type === 'turn/start') {
        if (found.size === 0) return undefined
        const id = found.values().next().value
        const ticket = id === undefined ? undefined : this.editTickets.get(agent.session)?.get(id)
        if (found.size !== 1 || ticket === undefined || ticket.expires <= Date.now()
          || (ticket.turn !== undefined && ticket.turn !== event.data.turn)) throw new Error('graph: 原图修改凭据已失效，请从原图重新发起修改。')
        ticket.turn = event.data.turn
        return {
          path: ticket.path,
          workspaceId: ticket.workspaceId,
          sha256: ticket.sha256,
          linkedFiles: new Map(ticket.linkedFiles),
        }
      }
      if (event.type !== 'user/message') continue
      if (event.data.source.kind === 'user') {
        for (const part of event.data.content) {
          if (part.type !== 'text') continue
          for (const match of part.text.matchAll(editMarker)) if (match[1] !== undefined) found.add(match[1])
        }
        continue
      }
      const sourceKind: string = event.data.source.kind
      if (sourceKind !== 'avenlo-pet' || ('principal' in event.data.source && event.data.source.principal !== undefined)) continue
      const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
      const sourceSessionId = 'sessionId' in event.data.source && typeof event.data.source.sessionId === 'string'
        ? event.data.source.sessionId
        : undefined
      if (messageId === undefined || (sourceSessionId !== undefined && sourceSessionId !== agent.session.id)) continue
      const petPresence = this.ctx.get('avenloPetPresence')
      if (petPresence === undefined) continue
      const requestId = 'requestId' in event.data.source && typeof event.data.source.requestId === 'string'
        ? event.data.source.requestId
        : undefined
      if (typeof petPresence.isVerifiedPetMessage === 'function'
        && !petPresence.isVerifiedPetMessage(agent.session.id, messageId, requestId)) continue
      if (typeof petPresence.verifiedPetTextForMessage === 'function') {
        const verifiedText = petPresence.verifiedPetTextForMessage(agent.session.id, messageId)
        if (verifiedText === undefined) continue
        for (const match of verifiedText.matchAll(editMarker)) if (match[1] !== undefined) found.add(match[1])
      } else if (typeof petPresence.isVerifiedPetMessage === 'function') {
        for (const part of event.data.content) {
          if (part.type !== 'text') continue
          for (const match of part.text.matchAll(editMarker)) if (match[1] !== undefined) found.add(match[1])
        }
      }
    }
    return undefined
  }

  /**
   * Store original graph material bytes with a native file alias scoped to the current workspace.
   * @param sessionId - Live root Session receiving the material.
   * @param workspaceId - Expected workspace of the canvas when already bound to a file.
   * @param name - Original user-visible file name.
   * @param encoded - The original file bytes encoded as canonical base64.
   * @param signal - Upload cancellation.
   * @returns A durable graph material reference, independent of chat staging.
   */
  @Remote
  async storeAttachment(
    sessionId: string,
    workspaceId: string | undefined,
    name: string,
    encoded: string,
    signal: AbortSignal,
  ): Promise<GraphAttachmentRef> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(agent)
    const scope = await captureGraphWorkspace(directory)
    if (workspaceId !== undefined && workspaceId !== scope.id) throw new Error('graph: 附件所属工作目录已变化。')
    const extension = attachmentExtension(name)
    if (encoded.length > Math.ceil(MAX_GRAPH_ATTACHMENT_BYTES / 3) * 4) throw new Error('graph: 附件超出大小上限。')
    const decoded = Buffer.from(encoded, 'base64')
    if (decoded.byteLength > MAX_GRAPH_ATTACHMENT_BYTES) throw new Error('graph: 附件超出大小上限。')
    assertImageMagicBytes(extension, decoded)
    const objectName = `avenlo-graph-${scope.id}-${randomUUID()}${extension}`
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) throw new Error('graph: 现有附件存储不可用。')
    combined.throwIfAborted()
    const stored = await attachments.admitEncodedFile({ name: objectName, data: encoded })
    combined.throwIfAborted()
    if (stored.bytes > MAX_GRAPH_ATTACHMENT_BYTES || stored.name !== objectName) throw new Error('graph: 附件存储违反原件约束。')
    if (this.requireLiveRootAgent(sessionId) !== agent || cwdOfAgent(agent) !== directory) throw new Error('graph: 附件所属工作目录已变化。')
    return { attachmentId: stored.attachmentId, name, objectName, bytes: stored.bytes }
  }

  /**
   * Return verifiable original bytes for an attachment stored under the current workspace alias.
   * @param sessionId - Live root Session authorized to read this workspace material.
   * @param ref - Durable reference stored on the graph's material node.
   * @param signal - Read cancellation.
   * @returns The original file name and bytes.
   */
  @Remote
  async readAttachment(sessionId: string, ref: GraphAttachmentRef, signal: AbortSignal): Promise<GraphAttachmentDownload> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(agent)
    const scope = await captureGraphWorkspace(directory)
    const aliasPrefix = `avenlo-graph-${scope.id}-`
    if (!ref.objectName.startsWith(aliasPrefix)) throw new Error('graph: 附件不属于当前工作目录。')
    const nameSuffix = attachmentExtension(ref.name)
    const alias = ref.objectName.slice(aliasPrefix.length)
    if (!/^sha256:[a-f0-9]{64}$/u.test(ref.attachmentId) || !Number.isSafeInteger(ref.bytes)
      || ref.bytes < 0 || ref.bytes > MAX_GRAPH_ATTACHMENT_BYTES || !alias.endsWith(nameSuffix)
      || !/^[a-f0-9-]{36}$/u.test(alias.slice(0, -nameSuffix.length))) throw new Error('graph: 附件引用无效。')
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) throw new Error('graph: 现有附件存储不可用。')
    const data = new Uint8Array(ref.bytes)
    let offset = 0
    for await (const chunk of attachments.readFileStream({
      attachmentId: ref.attachmentId as FileAttachmentRef['attachmentId'], name: ref.objectName, bytes: ref.bytes,
    }, combined)) {
      if (offset + chunk.byteLength > data.byteLength) throw new Error('graph: 附件长度与原件不符。')
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
    combined.throwIfAborted()
    if (offset !== ref.bytes) throw new Error('graph: 附件长度与原件不符。')
    if (this.requireLiveRootAgent(sessionId) !== agent || cwdOfAgent(agent) !== directory) throw new Error('graph: 附件所属工作目录已变化。')
    return { name: ref.name, data }
  }

  /**
   * 将拥有者图工作台的 `.graph.json` 文本原子写回根会话工作目录，校验路径安全与 `expectedHash` 并发锁。
   * @param sessionId - 图所属的 live 根 Session。
   * @param filePath - 工作区内图文件相对路径。
   * @param text - 完整图 JSON 文本，须通过 `parseGraphJson` 校验。
   * @param expectedHash - 可选。已知磁盘版本 SHA-256；省略时仅允许创建新文件。
   * @param workspaceId - 从打开文件时的读取结果取得的工作区身份；覆盖必须提供。
   * @param signal - 请求取消信号。
   * @returns 写入后的规范化相对路径、JSON 原文与 SHA-256。
   */
  @Remote
  async writeGraph(
    sessionId: string,
    filePath: string,
    text: string,
    expectedHash: string | undefined,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<GraphWorkspaceFilePayload> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    if (expectedHash !== undefined && workspaceId === undefined) {
      throw new Error('graph: 缺少图文件的工作目录绑定，请重新打开原文件或另存为新文件。')
    }
    const written = await writeValidatedWorkspaceGraph(cwdOfAgent(rootAgent), filePath, text, expectedHash, combined, {
      ...(workspaceId === undefined ? {} : { expectedId: workspaceId }),
      currentCwd: () => {
        if (this.requireLiveRootAgent(sessionId) !== rootAgent) throw new Error('graph: 写入所属根会话已更换。')
        return cwdOfAgent(rootAgent)
      },
    })
    if (expectedHash !== undefined) {
      this.advanceEditTicketHash(rootAgent.session, written.filePath, expectedHash, written.sha256)
    }
    const scope = await captureGraphWorkspace(cwdOfAgent(rootAgent)).catch(() => undefined)
    if (scope !== undefined) {
      const targetAbs = await resolveCanonicalInside(scope.directory, written.filePath).catch(() => undefined)
      if (targetAbs !== undefined) this.invalidateCachedPath(targetAbs)
    }
    return written
  }

  /**
   * 原子重命名工作区内的 `.graph.json` 图文件及（可选）迁移相对路径，同时同步更新活跃编辑凭据。
   * @param sessionId - 图所属的 live 根 Session。
   * @param currentPath - 当前已保存的工作区图文件相对路径。
   * @param nextName - 新的可读图名称，写入顶层 `name` 字段。
   * @param nextPath - 可选目标相对路径；省略时仅原位更新 `name`。
   * @param expectedHash - 可选当前磁盘 SHA-256；提供时做乐观并发校验。
   * @param workspaceId - 绑定图时捕获的工作区身份；重命名/移动时必须与当前工作区一致。
   * @param signal - 请求取消信号。
   * @returns 更新后的图文件完整载荷与规范化路径。
   */
  @Remote
  async renameGraph(
    sessionId: string,
    currentPath: string,
    nextName: string,
    nextPath: string | undefined,
    expectedHash: string | undefined,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<GraphRenamePayload> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const trimmedName = nextName.trim()
    if (trimmedName === '' || trimmedName.length > 120) {
      throw new Error('graph: 图名称不能为空且不能超过 120 个字符。')
    }
    assertGraphFileExtension(currentPath)
    const requestedTarget = nextPath?.trim() || currentPath
    assertGraphFileExtension(requestedTarget)

    const directory = cwdOfAgent(rootAgent)
    const scope = await captureGraphWorkspace(directory)
    if (workspaceId !== undefined && workspaceId !== scope.id) {
      throw new Error('graph: 图绑定的工作目录已变化，请重新打开原文件后再重命名。')
    }
    const currentAbs = await resolveCanonicalInside(scope.directory, currentPath)
    assertGraphFileExtension(currentAbs)
    const targetAbs = await resolveCanonicalInside(scope.directory, requestedTarget)
    assertGraphFileExtension(targetAbs)
    const currentRel = relative(scope.directory, currentAbs).split(sep).join('/')
    const targetRel = relative(scope.directory, targetAbs).split(sep).join('/')

    const linkedTargets: Array<{ readonly abs: string; readonly rel: string }> = []
    if (currentAbs !== targetAbs) {
      const candidates = await this.listGraphs(sessionId, combined)
      const discoveredLinks = await mapWithConcurrency(
        candidates,
        GRAPH_SCAN_CONCURRENCY,
        async (candidateRel): Promise<{ readonly abs: string; readonly rel: string } | undefined> => {
          if (candidateRel === currentRel || candidateRel === targetRel) return undefined
          const candidateAbs = await resolveCanonicalInside(scope.directory, candidateRel).catch(() => undefined)
          if (candidateAbs === undefined || candidateAbs === currentAbs || candidateAbs === targetAbs) return undefined
          const candidateStat = await lstat(candidateAbs).catch(() => undefined)
          if (
            candidateStat === undefined
            || candidateStat.isSymbolicLink()
            || !candidateStat.isFile()
            || candidateStat.size > MAX_CHILD_GRAPH_BYTES
          ) {
            return undefined
          }
          const candidateRaw = await readFile(candidateAbs, { encoding: 'utf8', signal: combined }).catch(() => undefined)
          if (candidateRaw === undefined) return undefined
          try {
            const parsedCandidate: unknown = JSON.parse(candidateRaw)
            if (!isPlainObject(parsedCandidate)) return undefined
            const referencesAsChild = typeof parsedCandidate.parentGraph === 'string'
              && parsedCandidate.parentGraph.trim() === currentRel
            const referencesAsParent = Array.isArray(parsedCandidate.nodes)
              && parsedCandidate.nodes.some(
                node => isPlainObject(node) && typeof node.childGraph === 'string' && node.childGraph.trim() === currentRel,
              )
            if (referencesAsChild || referencesAsParent) {
              return { abs: candidateAbs, rel: candidateRel }
            }
          } catch {
            // Unparseable unrelated files are ignored during link discovery.
          }
          return undefined
        },
      )
      for (const item of discoveredLinks) {
        if (item !== undefined) linkedTargets.push(item)
      }
    }

    const runLocked = async (): Promise<GraphRenamePayload> => {
      combined.throwIfAborted()
      if (this.requireLiveRootAgent(sessionId) !== rootAgent) {
        throw new Error('graph: 重命名期间所属根会话已变化。')
      }
      const liveScope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
      if (liveScope.id !== scope.id) {
        throw new Error('graph: 重命名期间所属工作目录已变化。')
      }
      if (
        (await resolveCanonicalInside(scope.directory, currentRel)) !== currentAbs
        || (await resolveCanonicalInside(scope.directory, targetRel)) !== targetAbs
      ) {
        throw new Error('graph: 重命名期间目标路径校验发生变化。')
      }

      const sourceStat = await lstat(currentAbs).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
          throw new Error(`graph: 原图文件不存在：${currentRel}`)
        }
        throw error
      })
      if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        throw new Error('graph: 图文件路径必须是工作区内的常规文件（拒绝符号链接）。')
      }
      if (sourceStat.size > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件超过 2MB，拒绝重命名：${currentRel}`)
      }
      const sourceBytes = await readFile(currentAbs, { signal: combined })
      if (sourceBytes.byteLength > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件超过 2MB，拒绝重命名：${currentRel}`)
      }
      const oldHash = hashBytes(sourceBytes)
      if (expectedHash !== undefined && oldHash !== expectedHash.toLowerCase()) {
        throw new Error(`expected_hash 校验失败：图文件已被修改（当前 hash ${oldHash}），请重新读取：${currentRel}`)
      }

      const rawText = sourceBytes.toString('utf8')
      const parsed = parseValidatedMutableGraph(rawText)
      parsed.name = trimmedName
      const nextText = serializeValidatedGraphText(parsed)
      const nextBytes = Buffer.from(nextText, 'utf8')
      if (nextBytes.byteLength > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${targetRel}`)
      }
      const nextSha = hashBytes(nextBytes)

      if (targetAbs !== currentAbs) {
        const collision = await lstat(targetAbs).catch((error: unknown) => {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
          throw error
        })
        if (collision !== undefined) {
          throw new Error(`graph: 目标图文件已存在：${targetRel}`)
        }
        await mkdir(dirname(targetAbs), { recursive: true })
        if ((await resolveCanonicalInside(scope.directory, targetRel)) !== targetAbs) {
          throw new Error('graph: 目标路径越过工作区边界或包含符号链接。')
        }
        await writeFileAtomic(targetAbs, nextText, { mode: 0o644 })
        await unlink(currentAbs)
        this.invalidateCachedPath(currentAbs)
        this.invalidateCachedPath(targetAbs)

        for (const linked of linkedTargets) {
          if ((await resolveCanonicalInside(scope.directory, linked.rel).catch(() => undefined)) !== linked.abs) {
            continue
          }
          const linkedStat = await lstat(linked.abs).catch(() => undefined)
          if (
            linkedStat === undefined
            || linkedStat.isSymbolicLink()
            || !linkedStat.isFile()
            || linkedStat.size > MAX_CHILD_GRAPH_BYTES
          ) {
            continue
          }
          const linkedBytes = await readFile(linked.abs, { signal: combined }).catch(() => undefined)
          if (linkedBytes === undefined || linkedBytes.byteLength > MAX_CHILD_GRAPH_BYTES) continue
          const oldLinkedSha = hashBytes(linkedBytes)
          const linkedRaw = linkedBytes.toString('utf8')
          try {
            const linkedDoc = parseValidatedMutableGraph(linkedRaw)
            let changed = false
            if (typeof linkedDoc.parentGraph === 'string' && linkedDoc.parentGraph.trim() === currentRel) {
              linkedDoc.parentGraph = targetRel
              changed = true
            }
            if (Array.isArray(linkedDoc.nodes)) {
              for (const node of linkedDoc.nodes) {
                if (isPlainObject(node) && typeof node.childGraph === 'string' && node.childGraph.trim() === currentRel) {
                  node.childGraph = targetRel
                  changed = true
                }
              }
            }
            if (!changed) continue
            const nextLinkedText = serializeValidatedGraphText(linkedDoc)
            if (Buffer.byteLength(nextLinkedText, 'utf8') > MAX_CHILD_GRAPH_BYTES) continue
            await writeFileAtomic(linked.abs, nextLinkedText, { mode: 0o644 })
            this.invalidateCachedPath(linked.abs)
            const nextLinkedSha = hashBytes(Buffer.from(nextLinkedText, 'utf8'))
            this.advanceEditTicketHash(rootAgent.session, linked.rel, oldLinkedSha, nextLinkedSha)
          } catch {
            // Skip files modified into an incompatible state between discovery and lock acquisition.
          }
        }
      } else {
        await writeFileAtomic(currentAbs, nextText, { mode: 0o644 })
        this.invalidateCachedPath(currentAbs)
      }

      this.rebindEditTicket(rootAgent.session, currentRel, oldHash, targetRel, nextSha)
      return {
        filePath: targetRel,
        previousPath: currentRel,
        text: nextText,
        sha256: nextSha,
        workspaceId: scope.id,
        name: trimmedName,
      }
    }

    const lockSet = currentAbs === targetAbs
      ? [currentAbs]
      : [currentAbs, targetAbs, ...linkedTargets.map(item => item.abs)]
    return withSortedFileLocks(lockSet, runLocked, combined)
  }
}
