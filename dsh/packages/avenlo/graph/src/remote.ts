/** 图工作台选区与写盘同步的官方 Remote；Host 拥有真源，客户端只提交摘要并按根会话订阅。 */
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { isSafeRelativeSourcePath, prepareGraphObjectWrite } from './graph-file.ts'
import {
  GRAPH_TYPES, MAX_GRAPH_ATTACHMENT_BYTES,
  type GraphAttachmentDownload, type GraphAttachmentRef, type GraphFileWriteEvent,
  type GraphRenamePayload, type GraphSummaryItem, type GraphType, type GraphWorkspaceFilePayload,
} from './selection-types.ts'
import type { GraphSelectionRegistry, GraphSelectionState } from './selection.ts'
import {
  hashBytes, isRecord, lruSet, mapWithConcurrency, parseValidatedGraphAttachmentRef,
  pickDefined, readCheckedRegularFileBytes, relativePosixPath, tryReadRegularFileBytes,
  validateAttachmentNameSuffix, withSortedFileLocks,
} from './shared.ts'
import {
  assertGraphFileExtension, captureGraphWorkspace, cwdOfAgent,
  readValidatedWorkspaceGraph, resolveCanonicalInside, writeValidatedWorkspaceGraph,
  type GraphReadCache, type GraphWorkspace,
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
const ALLOWED_GRAPH_TYPES: ReadonlySet<string> = new Set(GRAPH_TYPES)
const RENAME_TITLE_SCHEMA = z.string().transform(s => s.trim()).refine(s => s.length > 0 && s.length <= 120, 'graph: 图名称不能为空且不能超过 120 个字符。')

function parseValidatedMutableGraph(rawText: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = JSON.parse(rawText) } catch (error) {
    throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: rawText })
  if (!isRecord(parsed)) throw new Error('图文件顶层必须是对象。')
  return parsed
}

function serializeValidatedGraphText(parsed: Record<string, unknown>): string {
  const text = `${JSON.stringify(parsed, null, 2)}\n`
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: text })
  return text
}

function debugGraphFallback(ctx: Context, message: string, error: unknown): void {
  if (error instanceof SyntaxError || (error instanceof DOMException && error.name === 'AbortError')) return
  const logger = Reflect.get(ctx, 'logger') as { debug?: (msg: string, ...args: unknown[]) => void } | undefined
  logger?.debug?.(message, error instanceof Error ? error.name : typeof error)
}

const IMAGE_MAGIC_CHECKS: ReadonlyArray<{
  readonly exts: readonly string[]
  readonly label: string
  readonly check: (buf: Buffer) => boolean
}> = [
  {
    exts: ['.png'],
    label: 'PNG',
    check: b => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    exts: ['.jpg', '.jpeg'],
    label: 'JPEG',
    check: b => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    exts: ['.gif'],
    label: 'GIF',
    check: (b) => {
      const h = b.subarray(0, 6).toString('ascii')
      return h === 'GIF87a' || h === 'GIF89a'
    },
  },
  {
    exts: ['.webp'],
    label: 'WebP',
    check: b => b.length >= 12
      && b.subarray(0, 4).toString('ascii') === 'RIFF'
      && b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
]

function assertImageMagicBytes(extension: string, decoded: Buffer): void {
  const rule = IMAGE_MAGIC_CHECKS.find(entry => entry.exts.includes(extension))
  if (rule !== undefined && !rule.check(decoded)) throw new Error(`graph: ${rule.label} 附件字节头校验失败。`)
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

  /** @param ctx - 原 Host fiber。@param registry - 同一 Host 持有的会话级选区域。@param lifetime - 所属插件卸载时终止流和写入。 */
  constructor(ctx: Context, private readonly registry: GraphSelectionRegistry, private readonly lifetime: AbortSignal) {
    super(ctx, 'avenloGraphUi', { namespace: 'avenloGraph' })
  }

  /** Return read-only `(mtimeMs, size)` cache hit/miss diagnostics for unit tests. */
  getReadCacheStats() {
    return {
      summaryHits: this.summaryCacheHits, summaryMisses: this.summaryCacheMisses,
      readHits: this.readCacheHits, readMisses: this.readCacheMisses,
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
          lruSet(this.readPayloadCache, MAX_READ_CACHE_ENTRIES, target, hit)
          return { text: hit.text, sha256: hit.sha256 }
        }
        this.readCacheMisses += 1
        return undefined
      },
      set: (target, mtimeMs, ctimeMs, size, text, sha256) => {
        lruSet(this.readPayloadCache, MAX_READ_CACHE_ENTRIES, target, { mtimeMs, ctimeMs, size, text, sha256 })
      },
    }
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('graph: 仅拥有者的用户界面可以读取或修改图选区。')
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private requireLiveRootAgent(sessionId: string): Agent {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('graph: sessionId 必须是非空字符串。')
    const agents: AgentRegistry | undefined = this.ctx.get('agents')
    const agent = agents?.get(sessionId as SessionId)
    if (agents === undefined || agent === undefined || !agents.roots().includes(agent) || agent.session.header.origin === 'subagent') {
      throw new Error(`graph: 会话 "${sessionId}" 不是当前运行中的根会话，拒绝访问图状态。`)
    }
    return agent
  }

  private async verifyLiveScope(
    sessionId: string,
    rootAgent: Agent,
    scope: GraphWorkspace,
    sessionChangedMsg: string,
    dirChangedMsg = sessionChangedMsg,
  ): Promise<void> {
    if (this.requireLiveRootAgent(sessionId) !== rootAgent) throw new Error(sessionChangedMsg)
    const liveScope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
    if (liveScope.id !== scope.id) throw new Error(dirChangedMsg)
  }

  private forEachActiveTicket(session: Agent['session'], visitor: (ticket: EditTicket) => boolean): number {
    const tickets = this.editTickets.get(session)
    if (tickets === undefined) return 0
    const now = Date.now()
    let updated = 0
    for (const ticket of tickets.values()) {
      if (ticket.expires > now && visitor(ticket)) updated += 1
    }
    return updated
  }

  @Remote
  update(sessionId: string, state: GraphSelectionState, signal: AbortSignal): void {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    this.registry.set(sessionId, state)
  }

  @Remote
  clear(sessionId: string, signal: AbortSignal): void {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    this.registry.clear(sessionId)
  }

  @Remote
  current(sessionId: string, signal: AbortSignal): GraphSelectionState | null {
    this.control(signal)
    this.requireLiveRootAgent(sessionId)
    return this.registry.current(sessionId)
  }

  @Remote({ mode: 'stream' })
  async *watch(sessionId: string, signal: AbortSignal): AsyncIterable<GraphSelectionState | null> {
    const combined = this.control(signal)
    this.requireLiveRootAgent(sessionId)
    yield* this.registry.watch(sessionId, combined)
  }

  @Remote({ mode: 'stream' })
  async *watchWrites(sessionId: string, signal: AbortSignal): AsyncIterable<GraphFileWriteEvent | null> {
    const combined = this.control(signal)
    this.requireLiveRootAgent(sessionId)
    yield* this.registry.watchWrites(sessionId, combined)
  }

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

  @Remote
  async prepareEdit(sessionId: string, path: string, workspaceId: string, expectedHash: string, signal: AbortSignal): Promise<string> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    if (this.ctx.get('sessionQuery') === undefined || this.ctx.get('sessions')?.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 无法读取原会话，不能发起原图修改。')
    }
    const observed = await readValidatedWorkspaceGraph(cwdOfAgent(agent), path, {
      currentCwd: () => cwdOfAgent(agent),
      verifyTarget: (_path, scope) => { if (scope.id !== workspaceId) throw new Error('graph: 原图工作目录已变化，请重新打开原图。') },
    })
    combined.throwIfAborted()
    if (this.requireLiveRootAgent(sessionId) !== agent || observed.workspaceId !== workspaceId || observed.sha256 !== expectedHash) {
      throw new Error('graph: 原图版本已变化，请重新打开原图再发起修改。')
    }
    const ticketId = randomUUID()
    let tickets = this.editTickets.get(agent.session)
    if (tickets === undefined) { tickets = new Map(); this.editTickets.set(agent.session, tickets) }
    lruSet(tickets, 32, ticketId, {
      path: observed.filePath, workspaceId, sha256: observed.sha256,
      linkedFiles: new Map(), expires: Date.now() + 24 * 60 * 60 * 1000,
    })
    return ticketId
  }

  /** Advance active non-expired edit tickets for `(filePath, oldSha256)` to `nextSha256`. */
  advanceEditTicketHash(session: Agent['session'], filePath: string, expectedOldSha256: string, nextSha256: string): number {
    return this.forEachActiveTicket(session, (ticket) => {
      if (ticket.path === filePath && ticket.sha256 === expectedOldSha256) {
        ticket.sha256 = nextSha256
        return true
      }
      if (ticket.linkedFiles.get(filePath) === expectedOldSha256) {
        ticket.linkedFiles.set(filePath, nextSha256)
        return true
      }
      return false
    })
  }

  /** Record or advance a linked child graph revision on active tickets bound to `parentFilePath`. */
  recordLinkedWrite(
    session: Agent['session'], parentFilePath: string, childFilePath: string,
    nextChildSha256: string, expectedOldChildSha256?: string,
  ): number {
    return this.forEachActiveTicket(session, (ticket) => {
      const parentAuthorized = ticket.path === parentFilePath || ticket.linkedFiles.has(parentFilePath)
      if (!parentAuthorized || ticket.path === childFilePath) return false
      const trackedSha = ticket.linkedFiles.get(childFilePath)
      if (trackedSha !== undefined && expectedOldChildSha256 !== undefined && trackedSha !== expectedOldChildSha256) return false
      ticket.linkedFiles.set(childFilePath, nextChildSha256)
      return true
    })
  }

  /** 同步更新与原文件路径和历史哈希匹配的编辑凭据到新路径与新哈希，避免重命名后继续发编辑请求失效。 */
  rebindEditTicket(session: Agent['session'], oldFilePath: string, expectedOldSha256: string, newFilePath: string, nextSha256: string): number {
    return this.forEachActiveTicket(session, (ticket) => {
      if (ticket.path === oldFilePath && ticket.sha256 === expectedOldSha256) {
        ticket.path = newFilePath
        ticket.sha256 = nextSha256
        return true
      }
      if (ticket.linkedFiles.get(oldFilePath) === expectedOldSha256) {
        ticket.linkedFiles.delete(oldFilePath)
        ticket.linkedFiles.set(newFilePath, nextSha256)
        return true
      }
      return false
    })
  }

  @Remote
  async listGraphs(sessionId: string, signal: AbortSignal): Promise<readonly string[]> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const canonicalRoot = (await captureGraphWorkspace(cwdOfAgent(rootAgent))).directory
    const discovered: string[] = []
    let level: Array<{ readonly abs: string; readonly rel: string; readonly depth: number }> = [{ abs: canonicalRoot, rel: '', depth: 0 }]
    while (level.length > 0 && discovered.length < MAX_LIST_GRAPHS) {
      combined.throwIfAborted()
      const listed = await mapWithConcurrency(level, GRAPH_SCAN_CONCURRENCY, async current => ({
        current,
        entries: await readdir(current.abs, { withFileTypes: true }).catch(() => undefined),
      }))
      const nextLevel: typeof level = []
      for (const { current, entries } of listed) {
        if (discovered.length >= MAX_LIST_GRAPHS || entries === undefined) continue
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
          } else if (isFile && /\.graph\.json$/iu.test(entry.name)) {
            discovered.push(relPath)
          }
        }
      }
      level = nextLevel
    }
    return discovered.sort((a, b) => a.localeCompare(b))
  }

  @Remote
  async listGraphSummaries(sessionId: string, signal: AbortSignal): Promise<readonly GraphSummaryItem[]> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const scope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
    const paths = await this.listGraphs(sessionId, combined)
    const rawSummaries = await mapWithConcurrency(paths, GRAPH_SCAN_CONCURRENCY, async (relPath): Promise<GraphSummaryItem | undefined> => {
      combined.throwIfAborted()
      const targetAbs = await resolveCanonicalInside(scope.directory, relPath).catch(() => undefined)
      if (targetAbs === undefined) return undefined
      const stats = await lstat(targetAbs).catch(() => undefined)
      if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) return undefined
      const mtimeMs = Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : 0
      const ctimeMs = Number.isFinite(stats.ctimeMs) ? stats.ctimeMs : 0
      const updatedAt = Math.round(mtimeMs)
      const cached = this.summaryCache.get(targetAbs)
      if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && cached.size === stats.size) {
        this.summaryCacheHits += 1
        lruSet(this.summaryCache, MAX_SUMMARY_CACHE_ENTRIES, targetAbs, cached)
        return { filePath: relPath, ...cached.summary, updatedAt }
      }
      this.summaryCacheMisses += 1
      if (stats.size > MAX_CHILD_GRAPH_BYTES) return { filePath: relPath, nodeCount: 0, edgeCount: 0, updatedAt }
      const rawText = await readFile(targetAbs, { encoding: 'utf8', signal: combined }).catch(() => undefined)
      if (rawText === undefined) return { filePath: relPath, nodeCount: 0, edgeCount: 0, updatedAt }

      let summaryBody: Omit<GraphSummaryItem, 'filePath' | 'updatedAt'> = { nodeCount: 0, edgeCount: 0 }
      try {
        const parsed: unknown = JSON.parse(rawText)
        if (isRecord(parsed)) {
          const rawName = typeof parsed.name === 'string' ? parsed.name.trim() : ''
          const graphType = typeof parsed.graphType === 'string' && ALLOWED_GRAPH_TYPES.has(parsed.graphType) ? (parsed.graphType as GraphType) : undefined
          const rawParentGraph = typeof parsed.parentGraph === 'string' ? parsed.parentGraph.trim() : ''
          const parentGraph = rawParentGraph !== '' && isSafeRelativeSourcePath(rawParentGraph) && /\.graph\.json$|\.json$/iu.test(rawParentGraph) ? rawParentGraph : undefined
          const rawParentNodeId = typeof parsed.parentNodeId === 'string' ? parsed.parentNodeId.trim() : ''
          const parentNodeId = rawParentNodeId !== '' && rawParentNodeId.length <= 200 ? rawParentNodeId : undefined
          summaryBody = {
            ...pickDefined({ name: rawName !== '' ? rawName : undefined, graphType, parentGraph, parentNodeId }),
            nodeCount: Array.isArray(parsed.nodes) ? parsed.nodes.length : 0,
            edgeCount: Array.isArray(parsed.edges) ? parsed.edges.length : 0,
          }
        }
      } catch (error: unknown) {
        // Invalid JSON files degrade to zero-count summary entries.
        debugGraphFallback(this.ctx, 'graph: summary parse fallback (%s)', error)
      }
      lruSet(this.summaryCache, MAX_SUMMARY_CACHE_ENTRIES, targetAbs, { mtimeMs, ctimeMs, size: stats.size, summary: summaryBody })
      return { filePath: relPath, ...summaryBody, updatedAt }
    })
    return rawSummaries
      .filter((item): item is GraphSummaryItem => item !== undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.filePath.localeCompare(b.filePath))
  }

  private async probeExistingChildGraph(
    workspaceDir: string, parentAbs: string, nodeId: string,
  ): Promise<{ readonly childAbs: string; readonly childRel: string } | undefined> {
    try {
      const bytes = await tryReadRegularFileBytes(parentAbs, MAX_CHILD_GRAPH_BYTES)
      if (bytes === undefined) return undefined
      const parsed: unknown = JSON.parse(bytes.toString('utf8'))
      if (!isRecord(parsed) || !Array.isArray(parsed.nodes)) return undefined
      const targetNode = parsed.nodes.find((item): item is Record<string, unknown> => isRecord(item) && item.id === nodeId)
      const rawChild = typeof targetNode?.childGraph === 'string' ? targetNode.childGraph.trim() : ''
      if (rawChild === '' || !isSafeRelativeSourcePath(rawChild) || !/\.graph\.json$|\.json$/iu.test(rawChild)) return undefined
      const childAbs = await resolveCanonicalInside(workspaceDir, rawChild)
      if (childAbs === parentAbs) return undefined
      const childStat = await lstat(childAbs).catch(() => undefined)
      if (childStat === undefined || childStat.isSymbolicLink() || !childStat.isFile() || childStat.size > MAX_CHILD_GRAPH_BYTES) {
        return undefined
      }
      return { childAbs, childRel: relativePosixPath(workspaceDir, childAbs) }
    } catch (error: unknown) {
      // Malformed/unreadable parents skip existing-child reuse and proceed to fresh child allocation.
      debugGraphFallback(this.ctx, 'graph: existing child probe fallback (%s)', error)
      return undefined
    }
  }

  @Remote
  async createChildGraph(
    sessionId: string, parentPath: string, nodeId: string, title: string, signal: AbortSignal,
  ): Promise<{ readonly parent: GraphWorkspaceFilePayload; readonly child: GraphWorkspaceFilePayload }> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    assertGraphFileExtension(parentPath)
    const scope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
    const parentAbs = await resolveCanonicalInside(scope.directory, parentPath)
    assertGraphFileExtension(parentAbs)
    const parentRel = relativePosixPath(scope.directory, parentAbs)

    const probedExisting = await this.probeExistingChildGraph(scope.directory, parentAbs, nodeId)
    if (probedExisting !== undefined) {
      const reused = await withSortedFileLocks([parentAbs, probedExisting.childAbs], async () => {
        combined.throwIfAborted()
        await this.verifyLiveScope(sessionId, rootAgent, scope, 'graph: 创建子图期间所属工作区或会话已变化。')
        if ((await resolveCanonicalInside(scope.directory, parentRel)) !== parentAbs
          || (await resolveCanonicalInside(scope.directory, probedExisting.childRel)) !== probedExisting.childAbs) {
          return undefined
        }
        const [parentBytes, childBytes] = await Promise.all([
          tryReadRegularFileBytes(parentAbs, MAX_CHILD_GRAPH_BYTES, combined),
          tryReadRegularFileBytes(probedExisting.childAbs, MAX_CHILD_GRAPH_BYTES, combined),
        ])
        if (parentBytes === undefined || childBytes === undefined) return undefined
        const parentRawText = parentBytes.toString('utf8')
        const childRawText = childBytes.toString('utf8')
        const parsedParent = parseValidatedMutableGraph(parentRawText)
        const parsedChild = parseValidatedMutableGraph(childRawText)
        const nodes = Array.isArray(parsedParent.nodes) ? parsedParent.nodes.filter(isRecord) : []
        const targetNode = nodes.find(node => node.id === nodeId)
        if (targetNode === undefined || (typeof targetNode.childGraph === 'string' ? targetNode.childGraph.trim() : '') !== probedExisting.childRel) {
          return undefined
        }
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

    const slug = (title.trim() || nodeId).toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40) || 'subgraph'
    const childRel = `.avenlo/graphs/${slug}-${randomUUID().slice(0, 8)}.graph.json`
    const childAbs = await resolveCanonicalInside(scope.directory, childRel)
    const normalizedChildRel = relativePosixPath(scope.directory, childAbs)
    if (parentAbs === childAbs) throw new Error('graph: 父图与子图路径不能相同。')
    await mkdir(dirname(childAbs), { recursive: true })

    return withSortedFileLocks([parentAbs, childAbs], async () => {
      combined.throwIfAborted()
      await this.verifyLiveScope(sessionId, rootAgent, scope, 'graph: 创建子图期间所属工作区或会话已变化。')
      if ((await resolveCanonicalInside(scope.directory, parentRel)) !== parentAbs
        || (await resolveCanonicalInside(scope.directory, normalizedChildRel)) !== childAbs) {
        throw new Error('graph: 创建子图期间目标路径校验发生变化。')
      }
      const existingChild = await lstat(childAbs).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (existingChild !== undefined) throw new Error(`graph: 目标子图已存在：${normalizedChildRel}`)
      const parentBytes = await readCheckedRegularFileBytes(parentAbs, MAX_CHILD_GRAPH_BYTES, {
        missing: `图文件不存在：${parentAbs}`,
        nonFile: 'graph: 父图路径必须是工作区内的常规文件（拒绝符号链接）。',
        oversized: `图文件超过 2MB，拒绝链接子图：${parentAbs}`,
      }, combined)
      const oldParentHash = hashBytes(parentBytes)
      const parsedParent = parseValidatedMutableGraph(parentBytes.toString('utf8'))
      const targetNode = (Array.isArray(parsedParent.nodes) ? parsedParent.nodes : [])
        .find((node): node is Record<string, unknown> => isRecord(node) && node.id === nodeId)
      if (targetNode === undefined) throw new Error(`graph: 父图中不存在节点 "${nodeId}"。`)

      targetNode.childGraph = normalizedChildRel
      const nextParentText = serializeValidatedGraphText(parsedParent)
      if (Buffer.byteLength(nextParentText, 'utf8') > MAX_CHILD_GRAPH_BYTES) {
        throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${parentAbs}`)
      }
      const childText = serializeValidatedGraphText({
        format: 'avenlo-graph', version: 1, name: title.trim() || nodeId,
        parentGraph: parentRel, parentNodeId: nodeId, nodes: [], edges: [],
      })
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

  /** Resolve the explicit edit ticket only from actual user input of an open root turn. */
  async currentPreparedEdit(agent: Agent, signal?: AbortSignal): Promise<PreparedGraphEdit | undefined> {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined && !this.editTickets.has(agent.session)) return undefined
    const sessions = this.ctx.get('sessions')
    if (query === undefined || sessions?.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 无法核验本轮的原图修改凭据。')
    }
    using observation = await query.observeSession(agent.session.id, { projectionMode: 'none', ...pickDefined({ signal }) })
    signal?.throwIfAborted()
    if (observation.source !== 'live' || sessions.get(agent.session.id) !== agent.session) {
      throw new Error('graph: 本轮原图修改对应的会话已变化。')
    }
    const found = new Set<string>()
    const collectMarkers = (text: string): void => {
      for (const match of text.matchAll(editMarker)) if (match[1] !== undefined) found.add(match[1])
    }
    const events = observation.events
    for (let index = events.length - 1; index >= observation.inheritedEventCount; index--) {
      const event = events[index]
      if (event === undefined || event.type === 'turn/end') return undefined
      if (event.type === 'turn/start') {
        if (found.size === 0) return undefined
        const id = found.values().next().value
        const ticket = id === undefined ? undefined : this.editTickets.get(agent.session)?.get(id)
        if (found.size !== 1 || ticket === undefined || ticket.expires <= Date.now()
          || (ticket.turn !== undefined && ticket.turn !== event.data.turn)) {
          throw new Error('graph: 原图修改凭据已失效，请从原图重新发起修改。')
        }
        ticket.turn = event.data.turn
        return { path: ticket.path, workspaceId: ticket.workspaceId, sha256: ticket.sha256, linkedFiles: new Map(ticket.linkedFiles) }
      }
      if (event.type !== 'user/message') continue
      if (event.data.source.kind === 'user') {
        for (const part of event.data.content) if (part.type === 'text') collectMarkers(part.text)
        continue
      }
      const sourceKind: string = event.data.source.kind
      if (sourceKind !== 'avenlo-pet' || ('principal' in event.data.source && event.data.source.principal !== undefined)) continue
      const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
      const sourceSessionId = 'sessionId' in event.data.source && typeof event.data.source.sessionId === 'string' ? event.data.source.sessionId : undefined
      if (messageId === undefined || (sourceSessionId !== undefined && sourceSessionId !== agent.session.id)) continue
      const petPresence = this.ctx.get('avenloPetPresence')
      if (petPresence === undefined) continue
      const requestId = 'requestId' in event.data.source && typeof event.data.source.requestId === 'string' ? event.data.source.requestId : undefined
      if (typeof petPresence.isVerifiedPetMessage === 'function' && !petPresence.isVerifiedPetMessage(agent.session.id, messageId, requestId)) continue
      if (typeof petPresence.verifiedPetTextForMessage === 'function') {
        const verifiedText = petPresence.verifiedPetTextForMessage(agent.session.id, messageId)
        if (verifiedText !== undefined) collectMarkers(verifiedText)
      } else if (typeof petPresence.isVerifiedPetMessage === 'function') {
        for (const part of event.data.content) if (part.type === 'text') collectMarkers(part.text)
      }
    }
    return undefined
  }

  @Remote
  async storeAttachment(
    sessionId: string, workspaceId: string | undefined, name: string, encoded: string, signal: AbortSignal,
  ): Promise<GraphAttachmentRef> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(agent)
    const scope = await captureGraphWorkspace(directory)
    if (workspaceId !== undefined && workspaceId !== scope.id) throw new Error('graph: 附件所属工作目录已变化。')
    const extension = validateAttachmentNameSuffix(name)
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

  @Remote
  async readAttachment(sessionId: string, ref: GraphAttachmentRef, signal: AbortSignal): Promise<GraphAttachmentDownload> {
    const combined = this.control(signal)
    const agent = this.requireLiveRootAgent(sessionId)
    const directory = cwdOfAgent(agent)
    const scope = await captureGraphWorkspace(directory)
    const verified = parseValidatedGraphAttachmentRef(ref, scope.id)
    const attachments = this.ctx.get('attachments')
    if (attachments === undefined) throw new Error('graph: 现有附件存储不可用。')
    const data = new Uint8Array(verified.bytes)
    let offset = 0
    for await (const chunk of attachments.readFileStream({
      attachmentId: verified.attachmentId as FileAttachmentRef['attachmentId'], name: verified.objectName, bytes: verified.bytes,
    }, combined)) {
      if (offset + chunk.byteLength > data.byteLength) throw new Error('graph: 附件长度与原件不符。')
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
    combined.throwIfAborted()
    if (offset !== verified.bytes) throw new Error('graph: 附件长度与原件不符。')
    if (this.requireLiveRootAgent(sessionId) !== agent || cwdOfAgent(agent) !== directory) throw new Error('graph: 附件所属工作目录已变化。')
    return { name: verified.name, data }
  }

  @Remote
  async writeGraph(
    sessionId: string, filePath: string, text: string, expectedHash: string | undefined,
    workspaceId: string | undefined, signal: AbortSignal,
  ): Promise<GraphWorkspaceFilePayload> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    if (expectedHash !== undefined && workspaceId === undefined) {
      throw new Error('graph: 缺少图文件的工作目录绑定，请重新打开原文件或另存为新文件。')
    }
    const written = await writeValidatedWorkspaceGraph(cwdOfAgent(rootAgent), filePath, text, expectedHash, combined, {
      ...pickDefined({ expectedId: workspaceId }),
      currentCwd: () => {
        if (this.requireLiveRootAgent(sessionId) !== rootAgent) throw new Error('graph: 写入所属根会话已更换。')
        return cwdOfAgent(rootAgent)
      },
    })
    if (expectedHash !== undefined) this.advanceEditTicketHash(rootAgent.session, written.filePath, expectedHash, written.sha256)
    const scope = await captureGraphWorkspace(cwdOfAgent(rootAgent)).catch(() => undefined)
    if (scope !== undefined) {
      const targetAbs = await resolveCanonicalInside(scope.directory, written.filePath).catch(() => undefined)
      if (targetAbs !== undefined) this.invalidateCachedPath(targetAbs)
    }
    return written
  }

  @Remote
  async renameGraph(
    sessionId: string, currentPath: string, nextName: string, nextPath: string | undefined,
    expectedHash: string | undefined, workspaceId: string | undefined, signal: AbortSignal,
  ): Promise<GraphRenamePayload> {
    const combined = this.control(signal)
    const rootAgent = this.requireLiveRootAgent(sessionId)
    const nameParsed = RENAME_TITLE_SCHEMA.safeParse(nextName)
    if (!nameParsed.success) throw new Error(nameParsed.error.issues[0]?.message ?? 'graph: 图名称无效。')
    const trimmedName = nameParsed.data
    assertGraphFileExtension(currentPath)
    const requestedTarget = nextPath?.trim() || currentPath
    assertGraphFileExtension(requestedTarget)

    const scope = await captureGraphWorkspace(cwdOfAgent(rootAgent))
    if (workspaceId !== undefined && workspaceId !== scope.id) {
      throw new Error('graph: 图绑定的工作目录已变化，请重新打开原文件后再重命名。')
    }
    const currentAbs = await resolveCanonicalInside(scope.directory, currentPath)
    const targetAbs = await resolveCanonicalInside(scope.directory, requestedTarget)
    assertGraphFileExtension(currentAbs)
    assertGraphFileExtension(targetAbs)
    const currentRel = relativePosixPath(scope.directory, currentAbs)
    const targetRel = relativePosixPath(scope.directory, targetAbs)

    const linkedTargets: Array<{ readonly abs: string; readonly rel: string }> = []
    if (currentAbs !== targetAbs) {
      const candidates = await this.listGraphs(sessionId, combined)
      const discoveredLinks = await mapWithConcurrency(candidates, GRAPH_SCAN_CONCURRENCY, async (candidateRel) => {
        if (candidateRel === currentRel || candidateRel === targetRel) return undefined
        const candidateAbs = await resolveCanonicalInside(scope.directory, candidateRel).catch(() => undefined)
        if (candidateAbs === undefined || candidateAbs === currentAbs || candidateAbs === targetAbs) return undefined
        const bytes = await tryReadRegularFileBytes(candidateAbs, MAX_CHILD_GRAPH_BYTES, combined)
        if (bytes === undefined) return undefined
        try {
          const doc: unknown = JSON.parse(bytes.toString('utf8'))
          if (!isRecord(doc)) return undefined
          const refsChild = typeof doc.parentGraph === 'string' && doc.parentGraph.trim() === currentRel
          const refsParent = Array.isArray(doc.nodes) && doc.nodes.some(n => isRecord(n) && typeof n.childGraph === 'string' && n.childGraph.trim() === currentRel)
          return refsChild || refsParent ? { abs: candidateAbs, rel: candidateRel } : undefined
        } catch (error: unknown) {
          // Unparseable unrelated files are ignored during link discovery.
          debugGraphFallback(this.ctx, 'graph: skipped candidate during link discovery (%s)', error)
          return undefined
        }
      })
      for (const item of discoveredLinks) if (item !== undefined) linkedTargets.push(item)
    }

    const lockSet = currentAbs === targetAbs ? [currentAbs] : [currentAbs, targetAbs, ...linkedTargets.map(item => item.abs)]
    return withSortedFileLocks(lockSet, async (): Promise<GraphRenamePayload> => {
      combined.throwIfAborted()
      await this.verifyLiveScope(sessionId, rootAgent, scope, 'graph: 重命名期间所属根会话已变化。', 'graph: 重命名期间所属工作目录已变化。')
      if ((await resolveCanonicalInside(scope.directory, currentRel)) !== currentAbs
        || (await resolveCanonicalInside(scope.directory, targetRel)) !== targetAbs) {
        throw new Error('graph: 重命名期间目标路径校验发生变化。')
      }
      const sourceBytes = await readCheckedRegularFileBytes(currentAbs, MAX_CHILD_GRAPH_BYTES, {
        missing: `graph: 原图文件不存在：${currentRel}`,
        nonFile: 'graph: 图文件路径必须是工作区内的常规文件（拒绝符号链接）。',
        oversized: `图文件超过 2MB，拒绝重命名：${currentRel}`,
      }, combined)
      const oldHash = hashBytes(sourceBytes)
      if (expectedHash !== undefined && oldHash !== expectedHash.toLowerCase()) {
        throw new Error(`expected_hash 校验失败：图文件已被修改（当前 hash ${oldHash}），请重新读取：${currentRel}`)
      }
      const parsed = parseValidatedMutableGraph(sourceBytes.toString('utf8'))
      parsed.name = trimmedName
      const nextText = serializeValidatedGraphText(parsed)
      const nextBytes = Buffer.from(nextText, 'utf8')
      if (nextBytes.byteLength > MAX_CHILD_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${targetRel}`)
      const nextSha = hashBytes(nextBytes)

      if (targetAbs !== currentAbs) {
        const collision = await lstat(targetAbs).catch((error: unknown) => {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
          throw error
        })
        if (collision !== undefined) throw new Error(`graph: 目标图文件已存在：${targetRel}`)
        await mkdir(dirname(targetAbs), { recursive: true })
        if ((await resolveCanonicalInside(scope.directory, targetRel)) !== targetAbs) {
          throw new Error('graph: 目标路径越过工作区边界或包含符号链接。')
        }
        await writeFileAtomic(targetAbs, nextText, { mode: 0o644 })
        await unlink(currentAbs)
        this.invalidateCachedPath(currentAbs)
        this.invalidateCachedPath(targetAbs)
        await this.rewriteRenamedGraphReferences(rootAgent.session, scope.directory, currentRel, targetRel, linkedTargets, combined)
      } else {
        await writeFileAtomic(currentAbs, nextText, { mode: 0o644 })
        this.invalidateCachedPath(currentAbs)
      }
      this.rebindEditTicket(rootAgent.session, currentRel, oldHash, targetRel, nextSha)
      return { filePath: targetRel, previousPath: currentRel, text: nextText, sha256: nextSha, workspaceId: scope.id, name: trimmedName }
    }, combined)
  }

  private async rewriteRenamedGraphReferences(
    session: Agent['session'], workspaceDir: string, currentRel: string, targetRel: string,
    linkedTargets: ReadonlyArray<{ readonly abs: string; readonly rel: string }>, signal: AbortSignal,
  ): Promise<void> {
    for (const linked of linkedTargets) {
      if ((await resolveCanonicalInside(workspaceDir, linked.rel).catch(() => undefined)) !== linked.abs) continue
      const linkedBytes = await tryReadRegularFileBytes(linked.abs, MAX_CHILD_GRAPH_BYTES, signal)
      if (linkedBytes === undefined) continue
      const oldLinkedSha = hashBytes(linkedBytes)
      try {
        const linkedDoc = parseValidatedMutableGraph(linkedBytes.toString('utf8'))
        let changed = false
        if (typeof linkedDoc.parentGraph === 'string' && linkedDoc.parentGraph.trim() === currentRel) {
          linkedDoc.parentGraph = targetRel
          changed = true
        }
        if (Array.isArray(linkedDoc.nodes)) {
          for (const node of linkedDoc.nodes) {
            if (isRecord(node) && typeof node.childGraph === 'string' && node.childGraph.trim() === currentRel) {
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
        this.advanceEditTicketHash(session, linked.rel, oldLinkedSha, hashBytes(Buffer.from(nextLinkedText, 'utf8')))
      } catch (error: unknown) {
        // Skip files modified into an incompatible state between discovery and lock acquisition.
        debugGraphFallback(this.ctx, 'graph: skipped linked graph update during rename (%s)', error)
      }
    }
  }
}
