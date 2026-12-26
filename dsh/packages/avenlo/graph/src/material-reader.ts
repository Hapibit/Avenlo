/** 只读读取图节点关联的资料内容、工作区附件摘录、知识库来源与本地源码摘录。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { isSafeRelativeSourcePath } from './graph-file.ts'
import type { GraphWorkspaceFilePayload } from './selection-types.ts'
import { isErrnoException, isRecord, parseValidatedGraphAttachmentRef, pickDefined } from './shared.ts'
import { clipUtf8Buffer, readBoundedTextFile } from './utf8-clip.ts'

const MAX_SOURCE_EXCERPT_BYTES = 64 * 1024
const MAX_ATTACHMENT_TEXT_BYTES = 128 * 1024
const MAX_MATERIAL_SOURCES = 16
const MAX_MATERIAL_TOTAL_BYTES = 256 * 1024
const ATTACHMENT_NAME_SUFFIX = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|md|csv|json)$/iu
const TEXT_MATERIAL_EXTS: ReadonlySet<string> = new Set(['.txt', '.md', '.csv', '.json'])

const getOptionalService = (ctx: { get(name: string, strict?: boolean): unknown }, name: string): unknown => ctx.get(name)

async function readMaterialAttachment(
  agent: Agent,
  rawAttachment: unknown,
  workspaceId: string,
  nodeMime: unknown,
  signal: AbortSignal | undefined,
  maxTextBytes = MAX_ATTACHMENT_TEXT_BYTES,
): Promise<{ readonly payload: Record<string, unknown>; readonly consumedBytes: number }> {
  const ref = parseValidatedGraphAttachmentRef(rawAttachment, workspaceId, ATTACHMENT_NAME_SUFFIX, false)
  const textReadable = TEXT_MATERIAL_EXTS.has(ref.ext)
    || (typeof nodeMime === 'string' && /^(?:text\/|application\/json\b)/iu.test(nodeMime))
  if (!textReadable) {
    return {
      payload: {
        binary: true, name: ref.name, bytes: ref.bytes,
        ...pickDefined({ mime: typeof nodeMime === 'string' ? nodeMime : undefined }),
        note: '二进制或富文档附件不直接输出原始字节。',
      },
      consumedBytes: 0,
    }
  }
  const attachments = agent.ctx.get('attachments')
  if (attachments === undefined) {
    return { payload: { available: false, name: ref.name, bytes: ref.bytes }, consumedBytes: 0 }
  }
  if (maxTextBytes <= 0) {
    return { payload: { binary: false, name: ref.name, bytes: ref.bytes, content: '', truncated: true }, consumedBytes: 0 }
  }
  const chunks: Buffer[] = []
  let collected = 0
  let truncated = false
  const streamRef: FileAttachmentRef = {
    attachmentId: ref.attachmentId as FileAttachmentRef['attachmentId'],
    name: ref.objectName,
    bytes: ref.bytes,
  }
  for await (const chunk of attachments.readFileStream(streamRef, signal)) {
    const remaining = maxTextBytes - collected
    if (remaining <= 0) { truncated = true; break }
    if (chunk.byteLength > remaining) {
      chunks.push(Buffer.from(chunk.subarray(0, remaining)))
      collected += remaining
      truncated = true
      break
    }
    chunks.push(Buffer.from(chunk))
    collected += chunk.byteLength
  }
  const combined = Buffer.concat(chunks)
  if (combined.includes(0)) return { payload: { binary: true, name: ref.name, bytes: ref.bytes }, consumedBytes: 0 }
  const finalBuf = truncated ? clipUtf8Buffer(combined, maxTextBytes) : combined
  return {
    payload: { binary: false, name: ref.name, bytes: ref.bytes, content: finalBuf.toString('utf8'), truncated },
    consumedBytes: finalBuf.byteLength,
  }
}

interface SessionHeaderLike { readonly origin?: unknown; readonly parentSession?: unknown }
interface AgentEntryLike { readonly id?: unknown; readonly session: { readonly id: unknown; readonly header?: SessionHeaderLike } }

function isAgentEntry(value: unknown): value is AgentEntryLike {
  return isRecord(value) && isRecord(value.session)
}

interface KbReaderLike {
  readSourceForSession?(
    sessionId: string,
    request: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>
}

interface AgentRegistryLike {
  get?(id: unknown): unknown
  list?(): readonly unknown[]
  roots?(): readonly unknown[]
  isOwnedBy?(id: unknown, owner: AgentEntryLike): boolean
}

interface SessionRegistryLike {
  get?(id: unknown): unknown
}

function resolveKbSessionId(agent: Agent, resolveRootOption?: (sessionId: string) => string | undefined): string {
  const selfId = String(agent.session.id)
  const resolved = resolveRootOption?.(selfId)
  if (resolved !== undefined && resolved.trim() !== '') return resolved
  if (agent.session.header.origin !== 'subagent') return selfId

  const rawAgents = getOptionalService(agent.ctx, 'agents')
  const agents = isRecord(rawAgents) ? (rawAgents as AgentRegistryLike) : undefined
  const rawSessions = getOptionalService(agent.ctx, 'sessions')
  const sessions = isRecord(rawSessions) ? (rawSessions as SessionRegistryLike) : undefined
  const roots = typeof agents?.roots === 'function' ? agents.roots() : undefined
  const all = typeof agents?.list === 'function' ? agents.list().filter(isAgentEntry) : undefined

  let currentId = selfId
  let currentHeader: SessionHeaderLike = agent.session.header
  let currentAgent: AgentEntryLike | undefined = agent
  let lastParentId: string | undefined
  const visited = new Set<string>()
  while (!visited.has(currentId)) {
    visited.add(currentId)
    if (currentHeader.origin !== 'subagent') return currentId
    const parentId = typeof currentHeader.parentSession === 'string' && currentHeader.parentSession.trim() !== ''
      ? currentHeader.parentSession
      : undefined
    let nextAgent: AgentEntryLike | undefined
    if (currentAgent !== undefined && all !== undefined && typeof agents?.isOwnedBy === 'function') {
      const ownerId = currentAgent.id ?? currentId
      nextAgent = all.find(candidate => agents.isOwnedBy?.(ownerId, candidate) === true)
    }
    if (nextAgent === undefined && parentId !== undefined) {
      const byGet = typeof agents?.get === 'function' ? agents.get(parentId) : undefined
      nextAgent = isAgentEntry(byGet) ? byGet : all?.find(candidate => String(candidate.session.id) === parentId)
    }
    if (nextAgent !== undefined) {
      const nextHeader = nextAgent.session.header ?? {}
      const nextSessionId = String(nextAgent.session.id)
      if (roots !== undefined && roots.includes(nextAgent) && nextHeader.origin !== 'subagent') return nextSessionId
      currentAgent = nextAgent
      currentId = nextSessionId
      currentHeader = nextHeader
      lastParentId = undefined
      continue
    }
    if (parentId === undefined) break
    lastParentId = parentId
    const parentSession = typeof sessions?.get === 'function' ? sessions.get(parentId) : undefined
    if (isRecord(parentSession) && isRecord(parentSession.header)) {
      currentAgent = undefined
      currentId = parentId
      currentHeader = parentSession.header
      continue
    }
    break
  }
  return lastParentId ?? selfId
}

/** 节点资料读取依赖的工作区边界与路径校验回调。 */
export interface MaterialReaderHost {
  readonly workspaceDirectory: string
  readonly workspaceId: string
  readonly assertLiveWorkspace: () => Promise<void>
  readonly resolveCanonicalInside: (cwd: string, rawPath: string) => Promise<string>
  readonly resolveRootSessionId?: ((sessionId: string) => string | undefined) | undefined
}

/**
 * 读取指定节点的资料正文、工作区附件摘录与关联来源摘录，在每次异步读取后复验工作区未切换。
 * @param agent - 当前活体 Agent。
 * @param host - 工作区边界与规范路径校验回调。
 * @param loaded - 已通过校验的图文件载荷。
 * @param nodeId - 目标节点 ID。
 * @param signal - 可选取消信号。
 * @returns 节点资料与摘录摘要对象。
 */
export async function readNodeMaterialPayload(
  agent: Agent,
  host: MaterialReaderHost,
  loaded: GraphWorkspaceFilePayload,
  nodeId: string,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const rawDoc: unknown = JSON.parse(loaded.text)
  if (!isRecord(rawDoc) || !Array.isArray(rawDoc.nodes)) throw new Error(`图 "${loaded.filePath}" 结构无效。`)
  const rawNode = rawDoc.nodes.find((item): item is Record<string, unknown> => isRecord(item) && item.id === nodeId)
  if (rawNode === undefined) throw new Error(`图 "${loaded.filePath}" 中不存在节点 "${nodeId}"。`)

  const workspaceId = loaded.workspaceId ?? host.workspaceId
  let remainingBytes = MAX_MATERIAL_TOTAL_BYTES
  const sourceExcerpts: Array<Record<string, unknown>> = []
  const rawSources = Array.isArray(rawNode.sources) ? rawNode.sources : []
  const sourcesTruncated = rawSources.length > MAX_MATERIAL_SOURCES

  for (const item of rawSources.slice(0, MAX_MATERIAL_SOURCES)) {
    if (!isRecord(item)) continue
    signal?.throwIfAborted()
    if (item.kind === 'kb') {
      const baseMeta: Record<string, unknown> = {
        kind: 'kb',
        label: item.label,
        ...pickDefined({
          path: typeof item.path === 'string' ? item.path : undefined,
          page: typeof item.page === 'number' ? item.page : undefined,
          line: typeof item.line === 'number' ? item.line : undefined,
        }),
      }
      const kbService = getOptionalService(agent.ctx, 'avenloKnowledgeUi')
      const reader = isRecord(kbService) ? (kbService as KbReaderLike) : undefined
      if (typeof reader?.readSourceForSession !== 'function') {
        sourceExcerpts.push({ ...baseMeta, available: false })
        continue
      }
      if (remainingBytes <= 0) { sourceExcerpts.push({ ...baseMeta, truncated: true }); continue }
      const kbBudget = Math.min(MAX_SOURCE_EXCERPT_BYTES, remainingBytes)
      try {
        const kbResult = await reader.readSourceForSession(
          resolveKbSessionId(agent, host.resolveRootSessionId),
          {
            ...pickDefined({
              path: baseMeta.path,
              label: typeof item.label === 'string' ? item.label : undefined,
              page: baseMeta.page,
              line: baseMeta.line,
            }),
            maxChars: kbBudget,
          },
          signal,
        )
        await host.assertLiveWorkspace()
        if (kbResult.found !== true || typeof kbResult.content !== 'string') {
          sourceExcerpts.push({ ...baseMeta, missing: true, ...pickDefined({ reason: kbResult.reason }) })
          continue
        }
        const rawBytes = Buffer.byteLength(kbResult.content, 'utf8')
        const clipped = rawBytes > kbBudget
          ? clipUtf8Buffer(Buffer.from(kbResult.content, 'utf8'), kbBudget).toString('utf8')
          : kbResult.content
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(clipped, 'utf8'))
        sourceExcerpts.push({
          ...baseMeta,
          ...pickDefined({
            path: kbResult.path, page: kbResult.page, startLine: kbResult.startLine,
            endLine: kbResult.endLine, section: kbResult.section, libraryName: kbResult.libraryName,
          }),
          content: clipped,
          ...pickDefined({ truncated: kbResult.truncated === true || rawBytes > kbBudget ? true : undefined }),
        })
      } catch (error: unknown) {
        if (signal?.aborted === true) throw error
        await host.assertLiveWorkspace()
        sourceExcerpts.push({ ...baseMeta, available: false })
      }
      continue
    }
    if (item.kind !== 'file' || typeof item.path !== 'string') {
      sourceExcerpts.push({
        kind: item.kind,
        label: item.label,
        ...pickDefined({
          href: typeof item.href === 'string' ? item.href : undefined,
          path: typeof item.path === 'string' ? item.path : undefined,
          page: typeof item.page === 'number' ? item.page : undefined,
        }),
      })
      continue
    }
    if (!isSafeRelativeSourcePath(item.path)) throw new Error(`路径超出当前会话工作目录：${item.path}`)
    const targetAbs = await host.resolveCanonicalInside(host.workspaceDirectory, item.path)
    const lineMeta = pickDefined({ line: typeof item.line === 'number' ? item.line : undefined })
    if (remainingBytes <= 0) {
      await host.assertLiveWorkspace()
      sourceExcerpts.push({ kind: 'file', label: item.label, path: item.path, ...lineMeta, truncated: true })
      continue
    }
    try {
      const excerpt = await readBoundedTextFile(targetAbs, Math.min(MAX_SOURCE_EXCERPT_BYTES, remainingBytes))
      await host.assertLiveWorkspace()
      if (!excerpt.binary) remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(excerpt.content, 'utf8'))
      sourceExcerpts.push({ kind: 'file', label: item.label, path: item.path, ...lineMeta, ...excerpt })
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        await host.assertLiveWorkspace()
        sourceExcerpts.push({ kind: 'file', label: item.label, path: item.path, missing: true })
      } else {
        throw error
      }
    }
  }

  let attachment: Record<string, unknown> | undefined
  if (rawNode.attachment !== undefined) {
    signal?.throwIfAborted()
    const readAttachmentResult = await readMaterialAttachment(
      agent, rawNode.attachment, workspaceId, rawNode.mime, signal, Math.min(MAX_ATTACHMENT_TEXT_BYTES, remainingBytes),
    )
    await host.assertLiveWorkspace()
    remainingBytes = Math.max(0, remainingBytes - readAttachmentResult.consumedBytes)
    attachment = readAttachmentResult.payload
  }
  return {
    graphPath: loaded.filePath,
    nodeId,
    label: rawNode.label,
    ...pickDefined({
      kind: typeof rawNode.kind === 'string' ? rawNode.kind : undefined,
      fileName: typeof rawNode.fileName === 'string' ? rawNode.fileName : undefined,
      mime: typeof rawNode.mime === 'string' ? rawNode.mime : undefined,
      href: typeof rawNode.href === 'string' ? rawNode.href : undefined,
      description: typeof rawNode.description === 'string' ? rawNode.description : undefined,
      content: typeof rawNode.content === 'string' ? rawNode.content : undefined,
      attachment,
      sources: sourceExcerpts.length > 0 ? sourceExcerpts : undefined,
      sourcesTruncated: sourcesTruncated ? true : undefined,
    }),
  }
}
