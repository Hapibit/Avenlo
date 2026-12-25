/** 模型工具：读写当前会话工作目录内的 Avenlo 图文件（AI 画图）。 */
import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { defineTool, ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  isSafeRelativeSourcePath,
  parseGraphJson,
  prepareGraphObjectWrite,
  prepareGraphToolWrite,
  resolveInside,
  type GraphRecord,
} from './graph-file.ts'
import { applyGraphPatch, assertGraphToolKeys, normalizeGraphExpectedHash, normalizeGraphWriteArgs, resolveGraphSummaryOnly } from './patch.ts'
import type { PreparedGraphEdit } from './remote.ts'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_SOURCE_KINDS, GRAPH_TYPES,
  NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
  type GraphFileWriteEvent, type GraphWorkspaceFilePayload,
} from './selection-types.ts'
import {
  hashBytes,
  isErrnoException,
  isRecord,
  lstatOptional,
  lruSet,
  parseValidatedGraphAttachmentRef,
  pickDefined,
  readCheckedRegularFileBytes,
  relativePosixPath,
  withSortedFileLocks,
} from './shared.ts'

export { hashBytes }

/** 对话提示和工具登记共用的模型工具名称。 */
export const GRAPH_WRITE_TOOL = 'avenlo_graph_write'
/** 结构化增量图补丁工具名称。 */
export const GRAPH_PATCH_TOOL = 'avenlo_graph_patch'
/** 读取图节点资料与源码摘录的模型只读工具名称。 */
export const GRAPH_READ_MATERIAL_TOOL = 'avenlo_graph_read_material'

const writeOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

const readOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true }, hash: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string; hash: string }) => [{ type: 'text' as const, text: value.result }, { type: 'text' as const, text: `hash: ${value.hash}` }],
} as const

const MAX_GRAPH_BYTES = 2 * 1024 * 1024
const GRAPH_FILE_MODE = 0o644
const MAX_SOURCE_EXCERPT_BYTES = 64 * 1024
const MAX_ATTACHMENT_TEXT_BYTES = 128 * 1024
const MAX_MATERIAL_SOURCES = 16
const MAX_MATERIAL_TOTAL_BYTES = 256 * 1024
const MAX_GRAPH_READ_INLINE_BYTES = 128 * 1024
const ATTACHMENT_NAME_SUFFIX = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|md|csv|json)$/iu
const TEXT_MATERIAL_EXTS: ReadonlySet<string> = new Set(['.txt', '.md', '.csv', '.json'])

function graphWorkingDirectory(agent: Agent): string | undefined {
  const cwd = agent.session.header.cwd
  const directory = agent.ctx.get('workingDirectory')
  const current = directory?.get(agent.session)
  if (current !== undefined && isAbsolute(current) && (cwd !== undefined || current !== directory?.defaultDirectory)) return current
  return cwd !== undefined && isAbsolute(cwd) ? cwd : undefined
}

const getOptionalService = (ctx: { get(name: string, strict?: boolean): unknown }, name: string): unknown => ctx.get(name)

interface GraphToolDeferralRegistrar {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: { readonly category: string; readonly keywords: readonly string[] },
  ): unknown
}

function isGraphToolDeferralRegistrar(value: unknown): value is GraphToolDeferralRegistrar {
  return typeof value === 'object' && value !== null && 'registerAgentTool' in value && typeof value.registerAgentTool === 'function'
}

const isDisposerFn = (value: unknown): value is () => void => typeof value === 'function'

function withGraphKeyAliases(
  tool: ToolDefinition, aliases: Readonly<Record<string, string>>, label: string,
  transform?: (next: Record<string, unknown>) => void,
): ToolDefinition {
  const norm = (rawArgs: unknown): unknown => {
    if (!isRecord(rawArgs)) return rawArgs
    const next: Record<string, unknown> = { ...rawArgs }
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (!Object.hasOwn(next, alias) || next[alias] === undefined) continue
      if (Object.hasOwn(next, canonical) && next[canonical] !== undefined) {
        throw new ToolArgsError([`graph (${label}): 请勿同时传入 ${canonical} 与别名 ${alias}。`])
      }
      next[canonical] = next[alias]; Reflect.deleteProperty(next, alias)
    }
    transform?.(next); return next
  }
  const safe = (a: unknown) => tool.isConcurrencySafe?.(norm(a)) ?? false
  const plan = (a: unknown) => (typeof tool.planAccess === 'function' ? tool.planAccess(norm(a)) : undefined)
  return { ...tool, ...(tool.isConcurrencySafe === undefined ? {} : { isConcurrencySafe: safe }),
    ...(typeof tool.planAccess === 'function' ? { planAccess: plan } : {}),
    async execute(rawArgs, exec) { return tool.execute(norm(rawArgs), exec) } }
}

interface SandboxPolicyLike {
  readonly requiresReadOnlyProcess?: (session?: Agent['session']) => boolean
  readonly resolve?: (input: { readonly session?: Agent['session'] }) => { readonly mode?: string } | undefined
}

function assertGraphWriteAllowedBySandbox(agent: Agent): void {
  const policy = getOptionalService(agent.ctx, 'sandboxPolicy')
  if (!isRecord(policy)) return
  const typed = policy as SandboxPolicyLike
  const readOnlyProcess = typeof typed.requiresReadOnlyProcess === 'function'
    && typed.requiresReadOnlyProcess(agent.session)
  const resolved = typeof typed.resolve === 'function' ? typed.resolve({ session: agent.session }) : undefined
  if (readOnlyProcess || (isRecord(resolved) && resolved.mode === 'read-only')) {
    throw new Error('graph: 当前会话处于只读沙箱模式（read-only），禁止写入或修改图文件。')
  }
}

/**
 * Resolve the active graph storage directory for an Agent: prefers the explicit workspace working directory,
 * and falls back to the dedicated global graph directory (`$DSH_HOME/avenlo/graphs`) when no workspace is open.
 * Never falls back to the Host's deployment `workingDirectory.defaultDirectory`.
 * @param agent - Agent whose Session owns the graph.
 * @returns An absolute directory for reading and writing `.graph.json` files.
 */
export function defaultGlobalGraphDirectory(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const rawHome = env.DSH_HOME?.trim()
  const base = rawHome !== undefined && rawHome.length > 0 ? resolve(rawHome) : join(homedir(), '.dsh')
  return join(base, 'avenlo', 'graphs')
}

export function cwdOfAgent(agent: Agent): string {
  return graphWorkingDirectory(agent) ?? defaultGlobalGraphDirectory()
}

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

function hasReservedDeviceSegment(candidatePath: string): boolean {
  const withoutDrive = /^[A-Za-z]:[\\/]/u.test(candidatePath) ? candidatePath.slice(2) : candidatePath
  return withoutDrive.split(/[\\/]+/u).some(segment => WIN_RESERVED_DEVICE_RE.test(segment))
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * 解析并校验目标路径在真实文件系统上位于会话工作目录之内，拒绝符号链接目标或目录联接越界。
 * @param cwd - 当前会话工作目录。
 * @param rawPath - 相对或绝对路径。
 * @returns 通过真实路径边界校验的目标绝对路径。
 */
export async function resolveCanonicalInside(cwd: string, rawPath: string): Promise<string> {
  const canonicalRoot = await realpath(cwd).catch(() => resolve(cwd))
  const lexicalCwd = resolve(cwd)
  const adjustedPath = isAbsolute(rawPath) && isInsideOrEqual(lexicalCwd, resolve(rawPath))
    ? relative(lexicalCwd, resolve(rawPath))
    : rawPath
  const lexicalTarget = resolveInside(canonicalRoot, adjustedPath)
  if (hasReservedDeviceSegment(adjustedPath) || hasReservedDeviceSegment(relative(canonicalRoot, lexicalTarget))) {
    throw new Error(`路径包含 Windows 保留设备名：${rawPath}`)
  }
  const targetStat = await lstat(lexicalTarget).catch((error: unknown) => {
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
    throw error
  })
  if (targetStat?.isSymbolicLink()) throw new Error(`路径超出当前会话工作目录（拒绝符号链接）：${rawPath}`)
  let ancestor = lexicalTarget
  let first = true
  while (true) {
    const ancestorStat = first
      ? targetStat
      : await lstat(ancestor).catch((error: unknown) => {
        if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
        throw error
      })
    first = false
    if (ancestorStat !== undefined) {
      const canonicalAncestor = await realpath(ancestor).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          throw new Error(`路径超出当前会话工作目录（拒绝悬空符号链接）：${rawPath}`)
        }
        throw error
      })
      if (!isInsideOrEqual(canonicalRoot, canonicalAncestor)) throw new Error(`路径超出当前会话工作目录：${rawPath}`)
      return resolve(canonicalAncestor, relative(ancestor, lexicalTarget))
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) throw new Error(`路径超出当前会话工作目录：${rawPath}`)
    ancestor = parent
  }
}

/** Canonical scope captured by a graph operation, never serialized as a path. */
export interface GraphWorkspace {
  readonly directory: string
  readonly id: string
}

/** Resolve an effective working directory to a stable Graph-private identity.
 * @param cwd - Effective directory observed at operation start.
 * @returns A frozen target scope and its opaque identity.
 */
export async function captureGraphWorkspace(cwd: string): Promise<GraphWorkspace> {
  if (resolve(cwd) === resolve(defaultGlobalGraphDirectory())) await mkdir(cwd, { recursive: true })
  const directory = await realpath(cwd)
  return { directory, id: hashBytes(Buffer.from(directory)) }
}

function workspaceChanged(): Error {
  return new Error('graph: 图绑定的工作目录已变化，请重新打开原文件或将当前图另存为新文件。')
}

async function assertLiveWorkspace(scope: GraphWorkspace, currentCwd: () => string): Promise<void> {
  const before = currentCwd()
  const current = await captureGraphWorkspace(before)
  if (current.id !== scope.id || currentCwd() !== before) throw workspaceChanged()
}

function pathInCapturedWorkspace(cwd: string, path: string): string {
  const origin = resolve(cwd)
  return isAbsolute(path) && isInsideOrEqual(origin, resolve(path)) ? relative(origin, resolve(path)) : path
}

/**
 * 校验图文件路径扩展名为 `.graph.json` 或 `.json`。
 * @param filePath - 待校验的图文件路径。
 */
export function assertGraphFileExtension(filePath: string): void {
  const lower = filePath.trim().toLowerCase()
  if (!lower.endsWith('.graph.json') && !lower.endsWith('.json')) {
    throw new Error(`仅允许读取或写入 .graph.json / .json 图文件：${filePath}`)
  }
}

async function assertTargetDoesNotExist(target: string): Promise<void> {
  if (await lstatOptional(target) === undefined) return
  throw new Error(`目标文件已存在，请先使用 avenlo_graph_read 读取并携带 expected_hash：${target}`)
}

/** Read-through `(mtimeMs, ctimeMs, size)` cache adapter for validated workspace graph files. */
export interface GraphReadCache {
  get(target: string, mtimeMs: number, ctimeMs: number, size: number): { readonly text: string; readonly sha256: string } | undefined
  set(target: string, mtimeMs: number, ctimeMs: number, size: number, text: string, sha256: string): void
}

async function readGraphFile(target: string, signal?: AbortSignal, cache?: GraphReadCache) {
  const info = await stat(target).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') throw new Error(`图文件不存在：${target}`)
    throw error
  })
  if (info.size > MAX_GRAPH_BYTES) throw new Error(`图文件超过 2MB，拒绝读取：${target}`)
  const cached = cache?.get(target, info.mtimeMs, info.ctimeMs, info.size)
  if (cached !== undefined) {
    return { text: cached.text, hash: cached.sha256, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, fromCache: true }
  }
  const bytes = await readFile(target, signal === undefined ? undefined : { signal })
  return { text: bytes.toString('utf8'), hash: hashBytes(bytes), mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, fromCache: false }
}

/**
 * 在会话工作目录边界内读取并校验一个 `.graph.json` 文件，供拥有者界面同步外部写盘结果。
 * @param cwd - 根会话工作目录。
 * @param rawPath - 相对或目录内路径。
 * @param binding - 可选的当前目录、规范目标校验与取消信号；在读取前与返回前检查。
 * @returns 规范化相对路径、JSON 原文与 SHA-256。
 */
export async function readValidatedWorkspaceGraph(cwd: string, rawPath: string, binding?: {
  readonly currentCwd: () => string
  readonly verifyTarget?: (filePath: string, scope: GraphWorkspace) => void
  readonly signal?: AbortSignal
  readonly cache?: GraphReadCache
}): Promise<GraphWorkspaceFilePayload> {
  const signal = binding?.signal
  signal?.throwIfAborted()
  assertGraphFileExtension(rawPath)
  const scope = await captureGraphWorkspace(cwd)
  const target = await resolveCanonicalInside(scope.directory, pathInCapturedWorkspace(cwd, rawPath))
  assertGraphFileExtension(target)
  const filePath = relativePosixPath(scope.directory, target)
  binding?.verifyTarget?.(filePath, scope)
  signal?.throwIfAborted()
  const { text, hash, mtimeMs, ctimeMs, size, fromCache } = await readGraphFile(target, signal, binding?.cache)
  signal?.throwIfAborted()
  if (!fromCache) {
    parseGraphJson(text)
    binding?.cache?.set(target, mtimeMs, ctimeMs, size, text, hash)
  }
  if (binding !== undefined) {
    await assertLiveWorkspace(scope, binding.currentCwd)
    binding.verifyTarget?.(filePath, scope)
  }
  return { filePath, text, sha256: hash, workspaceId: scope.id }
}

async function assertExpectedHash(target: string, expected: string): Promise<void> {
  let current: Buffer
  try {
    const info = await stat(target)
    if (info.size > MAX_GRAPH_BYTES) throw new Error(`图文件超过 2MB，拒绝写入：${target}`)
    current = await readFile(target)
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      throw new Error(`expected_hash 校验失败：图文件不存在，拒绝写入；请重新调用 avenlo_graph_read 确认路径：${target}`)
    }
    throw error
  }
  const actual = hashBytes(current)
  if (actual !== expected.trim().toLowerCase()) {
    throw new Error(`expected_hash 校验失败：图文件自读取后已被修改（当前 hash ${actual}），拒绝写入以免覆盖用户编辑；请重新调用 avenlo_graph_read 获取最新 hash 并合并修改后再写：${target}`)
  }
}

/**
 * 持跨进程文件锁并原子替换目标图文件；提供 `expectedHash` 时在文件锁内复验 SHA-256，
 * 省略 `expectedHash` 时在锁内校验目标文件尚不存在，防止盲目覆写已有图文件。
 * @param target - 目标图文件的绝对路径。
 * @param text - 已通过 `parseGraphJson` 校验的完整 JSON 文本。
 * @param expectedHash - 可选。提供时在文件锁内复验目标 SHA-256；省略时仅允许创建新文件。
 * @param signal - 可选。等待锁时的取消信号。
 * @param verifyWorkspace - 在文件锁内检查实际目录仍属于本次写入。
 * @returns 写入并完成原子替换后 resolve。
 */
export async function writeGraphAtomically(
  target: string,
  text: string,
  expectedHash?: string,
  signal?: AbortSignal,
  verifyWorkspace?: () => Promise<void>,
): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  await withFileLock(target, async () => {
    if (expectedHash !== undefined) await assertExpectedHash(target, expectedHash)
    else await assertTargetDoesNotExist(target)
    if (verifyWorkspace !== undefined) await verifyWorkspace()
    signal?.throwIfAborted()
    await writeFileAtomic(target, text, { mode: GRAPH_FILE_MODE })
  }, signal === undefined ? undefined : { signal })
}

async function writeGraphInWorkspace(
  cwd: string,
  rawPath: string,
  text: string,
  expectedHash?: string,
  signal?: AbortSignal,
  modelWrite = false,
  binding?: {
    readonly expectedId?: string
    readonly currentCwd: () => string
    readonly verifyTarget?: (filePath: string, scope: GraphWorkspace) => void
    readonly prevalidated?: { readonly graph: GraphRecord; readonly text: string }
  },
): Promise<GraphWorkspaceFilePayload & { readonly workspaceId: string; readonly nodeCount: number; readonly edgeCount: number }> {
  assertGraphFileExtension(rawPath)
  const scope = await captureGraphWorkspace(cwd)
  if (binding?.expectedId !== undefined && binding.expectedId !== scope.id) throw workspaceChanged()
  const verify = binding === undefined ? undefined : () => assertLiveWorkspace(scope, binding.currentCwd)
  await verify?.()
  const path = pathInCapturedWorkspace(cwd, rawPath)
  let target = await resolveCanonicalInside(scope.directory, path)
  assertGraphFileExtension(target)
  const filePath = relativePosixPath(scope.directory, target)
  binding?.verifyTarget?.(filePath, scope)
  if (Buffer.byteLength(text, 'utf8') > MAX_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${target}`)
  const payload = binding?.prevalidated ?? (modelWrite ? prepareGraphToolWrite(text) : { graph: parseGraphJson(text), text })
  const payloadBytes = Buffer.from(payload.text, 'utf8')
  if (payloadBytes.byteLength > MAX_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${target}`)
  if (expectedHash !== undefined) await assertExpectedHash(target, expectedHash)
  else await assertTargetDoesNotExist(target)
  await mkdir(dirname(target), { recursive: true })
  target = await resolveCanonicalInside(scope.directory, path)
  assertGraphFileExtension(target)
  const finalFilePath = relativePosixPath(scope.directory, target)
  binding?.verifyTarget?.(finalFilePath, scope)
  await writeGraphAtomically(target, payload.text, expectedHash, signal, async () => {
    await verify?.()
    binding?.verifyTarget?.(finalFilePath, scope)
  })
  return {
    filePath: finalFilePath,
    text: payload.text,
    sha256: hashBytes(payloadBytes),
    workspaceId: scope.id,
    nodeCount: payload.graph.nodes.length,
    edgeCount: payload.graph.edges.length,
  }
}

/**
 * 在会话工作目录边界内校验并原子写入 `.graph.json` 文件，供拥有者界面写回工作区图文件。
 * @param cwd - 根会话工作目录。
 * @param rawPath - 相对或目录内图文件路径。
 * @param text - 完整图 JSON 文本，须通过 `parseGraphJson` 校验。
 * @param expectedHash - 可选。已知磁盘版本 SHA-256；省略时仅允许创建新文件。
 * @param signal - 可选。取消信号。
 * @param binding - 工作区绑定及其当前目录检查。
 * @returns 写入后的规范化相对路径、JSON 原文与 SHA-256。
 */
export async function writeValidatedWorkspaceGraph(
  cwd: string,
  rawPath: string,
  text: string,
  expectedHash?: string,
  signal?: AbortSignal,
  binding?: { readonly expectedId?: string; readonly currentCwd: () => string },
): Promise<GraphWorkspaceFilePayload> {
  const written = await writeGraphInWorkspace(cwd, rawPath, text, expectedHash, signal, false, binding)
  return { filePath: written.filePath, text: written.text, sha256: written.sha256, workspaceId: written.workspaceId }
}

import { clipUtf8Buffer, readBoundedTextFile } from './utf8-clip.ts'

export { clipUtf8Buffer }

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

async function readNodeMaterialPayload(
  agent: Agent,
  scope: GraphWorkspace,
  loaded: GraphWorkspaceFilePayload,
  nodeId: string,
  signal: AbortSignal | undefined,
  resolveRootSessionId?: (sessionId: string) => string | undefined,
): Promise<Record<string, unknown>> {
  const rawDoc: unknown = JSON.parse(loaded.text)
  if (!isRecord(rawDoc) || !Array.isArray(rawDoc.nodes)) throw new Error(`图 "${loaded.filePath}" 结构无效。`)
  const rawNode = rawDoc.nodes.find((item): item is Record<string, unknown> => isRecord(item) && item.id === nodeId)
  if (rawNode === undefined) throw new Error(`图 "${loaded.filePath}" 中不存在节点 "${nodeId}"。`)

  const workspaceId = loaded.workspaceId ?? scope.id
  const currentCwd = () => cwdOfAgent(agent)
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
          resolveKbSessionId(agent, resolveRootSessionId),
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
        await assertLiveWorkspace(scope, currentCwd)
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
        await assertLiveWorkspace(scope, currentCwd)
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
    const targetAbs = await resolveCanonicalInside(scope.directory, item.path)
    const lineMeta = pickDefined({ line: typeof item.line === 'number' ? item.line : undefined })
    if (remainingBytes <= 0) {
      await assertLiveWorkspace(scope, currentCwd)
      sourceExcerpts.push({ kind: 'file', label: item.label, path: item.path, ...lineMeta, truncated: true })
      continue
    }
    try {
      const excerpt = await readBoundedTextFile(targetAbs, Math.min(MAX_SOURCE_EXCERPT_BYTES, remainingBytes))
      await assertLiveWorkspace(scope, currentCwd)
      if (!excerpt.binary) remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(excerpt.content, 'utf8'))
      sourceExcerpts.push({ kind: 'file', label: item.label, path: item.path, ...lineMeta, ...excerpt })
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        await assertLiveWorkspace(scope, currentCwd)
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
    await assertLiveWorkspace(scope, currentCwd)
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

/** `registerGraphTools` 的可选宿主回调。 */
export interface RegisterGraphToolsOptions {
  readonly currentBinding?: () => { readonly filePath?: string; readonly workspaceId?: string } | undefined
  readonly currentPreparedEdit?: (signal?: AbortSignal) => Promise<PreparedGraphEdit | undefined>
  readonly resolveRootSessionId?: (sessionId: string) => string | undefined
  readonly onWrite?: (
    event: GraphFileWriteEvent & {
      readonly workspaceId: string
      readonly previousSha256?: string
      readonly linkedParentPath?: string
    },
  ) => void | Promise<void>
}

function summarizeLargeGraph(rawText: string, byteLength: number): string {
  try {
    const doc: unknown = JSON.parse(rawText)
    if (!isRecord(doc)) return clipUtf8Buffer(Buffer.from(rawText, 'utf8'), MAX_GRAPH_READ_INLINE_BYTES).toString('utf8')
    const rawNodes: unknown[] = Array.isArray(doc.nodes) ? doc.nodes : []
    const rawEdges: unknown[] = Array.isArray(doc.edges) ? doc.edges : []
    const nodes = rawNodes.slice(0, 200).map(item => isRecord(item)
      ? { id: item.id, label: item.label, ...pickDefined({ kind: item.kind, parentId: item.parentId, childGraph: item.childGraph }) }
      : item)
    const edges = rawEdges.slice(0, 300).map(item => isRecord(item)
      ? { id: item.id, source: item.source, target: item.target, ...pickDefined({ label: item.label }) }
      : item)
    return JSON.stringify({
      summaryOnly: true,
      truncated: byteLength > MAX_GRAPH_READ_INLINE_BYTES || rawNodes.length > nodes.length || rawEdges.length > edges.length,
      originalBytes: byteLength,
      format: doc.format,
      version: doc.version,
      ...pickDefined({ name: doc.name, graphType: doc.graphType }),
      totalNodes: rawNodes.length,
      totalEdges: rawEdges.length,
      nodes,
      edges,
      hint: '图文件较大，已返回结构索引（含准确全文件 hash）；请使用 avenlo_graph_patch 增量修改，或用 avenlo_graph_read_material 按 node_id 读取节点详情。',
    })
  } catch {
    return clipUtf8Buffer(Buffer.from(rawText, 'utf8'), MAX_GRAPH_READ_INLINE_BYTES).toString('utf8')
  }
}

/**
 * 在一个 Agent scope 注册图工具，返回幂等的登记清理函数。
 * @param agent - 官方解析的确切 live Agent，路径以它的会话工作目录为边界。
 * @param options - 可选写盘广播钩子。
 * @returns 可幂等撤回本次登记的清理函数。
 */
export function registerGraphTools(agent: Agent, options?: RegisterGraphToolsOptions): () => void {
  const resolvePreparedEditHash = (edit: PreparedGraphEdit, filePath: string): string | undefined =>
    (edit.path === filePath ? edit.sha256 : edit.linkedFiles?.get(filePath))

  const verifyPreparedEdit = (
    edit: PreparedGraphEdit | undefined,
    filePath: string,
    scope: GraphWorkspace,
    linkedParentPath?: string,
  ): void => {
    if (edit === undefined) return
    const targetPath = linkedParentPath ?? filePath
    const allowed = edit.path === targetPath || (edit.linkedFiles?.has(targetPath) ?? false)
    if (edit.workspaceId !== scope.id || !allowed) {
      throw new Error('graph: 本次修改只能访问发起请求时绑定的原图。')
    }
  }
  const verifyCurrentBinding = (filePath: string, scope: GraphWorkspace): void => {
    const binding = options?.currentBinding?.()
    if (binding?.filePath === filePath && binding.workspaceId !== scope.id) throw workspaceChanged()
  }
  const observedHashes = new Map<string, Set<string>>()
  const recordObservedHash = (filePath: string, sha256: string, workspaceId: string | undefined): void => {
    if (workspaceId === undefined) return
    const key = `${filePath}\0${sha256.toLowerCase()}`
    const workspaces = observedHashes.get(key) ?? new Set<string>()
    workspaces.add(workspaceId)
    lruSet(observedHashes, 256, key, workspaces)
  }
  const verifyWriteScope = (
    edit: PreparedGraphEdit | undefined, filePath: string, scope: GraphWorkspace,
    expectedHash: string | undefined, linkedParentPath?: string,
  ): void => {
    if (edit === undefined) {
      verifyCurrentBinding(filePath, scope)
      if (linkedParentPath !== undefined) verifyCurrentBinding(linkedParentPath, scope)
    } else {
      verifyPreparedEdit(edit, filePath, scope, linkedParentPath)
      const expectedEditSha = resolvePreparedEditHash(edit, filePath)
      if (expectedEditSha !== undefined && expectedHash?.trim().toLowerCase() !== expectedEditSha.toLowerCase()) {
        throw new Error('graph: 原图版本与本次修改请求不符。')
      }
      if (linkedParentPath === undefined && expectedEditSha === undefined) {
        throw new Error('graph: 本次修改只能访问发起请求时绑定的原图。')
      }
    }
    if (expectedHash !== undefined) {
      const workspaces = observedHashes.get(`${filePath}\0${expectedHash.trim().toLowerCase()}`)
      if (workspaces !== undefined && !workspaces.has(scope.id)) throw workspaceChanged()
    }
  }
  const emitWrite = async (
    filePath: string,
    sha256: string,
    workspaceId: string,
    extra?: {
      readonly previousSha256?: string | undefined
      readonly openInCanvas?: boolean | undefined
      readonly linkedParentPath?: string | undefined
    },
  ): Promise<void> => {
    recordObservedHash(filePath, sha256, workspaceId)
    await options?.onWrite?.({ filePath, sha256, workspaceId, updatedAt: Date.now(), ...pickDefined(extra ?? {}) })
  }
  const commitGraphWrite = async (
    directory: string, rawPath: string, text: string, expectedHash: string | undefined,
    edit: PreparedGraphEdit | undefined, signal: AbortSignal | undefined, openInCanvas?: boolean,
    prevalidated?: { readonly graph: GraphRecord; readonly text: string },
  ) => {
    const written = await writeGraphInWorkspace(directory, rawPath, text, expectedHash, signal, true, {
      currentCwd: () => cwdOfAgent(agent),
      verifyTarget: (filePath, scope) => { verifyWriteScope(edit, filePath, scope, expectedHash) },
      ...pickDefined({ prevalidated }),
    })
    await emitWrite(written.filePath, written.sha256, written.workspaceId, { previousSha256: expectedHash, openInCanvas })
    return written
  }
  const commitLinkedChildGraphWrite = async (
    directory: string, rawChildPath: string, rawParentPath: string, parentNodeId: string,
    rawJson: string, expectedHash: string | undefined, edit: PreparedGraphEdit | undefined,
    signal: AbortSignal | undefined, openInCanvas: boolean | undefined,
  ) => {
    assertGraphFileExtension(rawChildPath)
    assertGraphFileExtension(rawParentPath)
    const trimmedNodeId = parentNodeId.trim()
    if (trimmedNodeId === '') throw new Error('graph: parent_node_id 不能为空。')
    if (Buffer.byteLength(rawJson, 'utf8') > MAX_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${rawChildPath}`)

    const scope = await captureGraphWorkspace(directory)
    await assertLiveWorkspace(scope, () => cwdOfAgent(agent))
    const childInWs = pathInCapturedWorkspace(directory, rawChildPath)
    const parentInWs = pathInCapturedWorkspace(directory, rawParentPath)
    let childAbs = await resolveCanonicalInside(scope.directory, childInWs)
    const parentAbs = await resolveCanonicalInside(scope.directory, parentInWs)
    assertGraphFileExtension(childAbs)
    assertGraphFileExtension(parentAbs)
    if (childAbs === parentAbs) throw new Error('graph: 父图与子图路径不能相同。')

    const parentRel = relativePosixPath(scope.directory, parentAbs)
    verifyWriteScope(edit, relativePosixPath(scope.directory, childAbs), scope, expectedHash, parentRel)

    let parsedRawChild: unknown
    try { parsedRawChild = JSON.parse(rawJson) } catch (error) {
      throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!isRecord(parsedRawChild)) throw new Error('图文件顶层必须是对象。')

    await mkdir(dirname(childAbs), { recursive: true })
    childAbs = await resolveCanonicalInside(scope.directory, childInWs)
    assertGraphFileExtension(childAbs)
    if (childAbs === parentAbs) throw new Error('graph: 父图与子图路径不能相同。')
    const childRel = relativePosixPath(scope.directory, childAbs)
    verifyWriteScope(edit, childRel, scope, expectedHash, parentRel)

    const childPayload = prepareGraphObjectWrite(
      { ...parsedRawChild, parentGraph: parentRel, parentNodeId: trimmedNodeId },
      { fillMissingCoordinates: true },
    )
    const childBytes = Buffer.from(childPayload.text, 'utf8')
    if (childBytes.byteLength > MAX_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${childAbs}`)

    const committed = await withSortedFileLocks([parentAbs, childAbs], async () => {
      signal?.throwIfAborted()
      await assertLiveWorkspace(scope, () => cwdOfAgent(agent))
      if ((await resolveCanonicalInside(scope.directory, parentInWs)) !== parentAbs
        || (await resolveCanonicalInside(scope.directory, childInWs)) !== childAbs) {
        throw workspaceChanged()
      }
      verifyWriteScope(edit, childRel, scope, expectedHash, parentRel)
      if (expectedHash !== undefined) await assertExpectedHash(childAbs, expectedHash)
      else await assertTargetDoesNotExist(childAbs)

      const parentRawBytes = await readCheckedRegularFileBytes(parentAbs, MAX_GRAPH_BYTES, {
        missing: `图文件不存在：${parentAbs}`,
        nonFile: `父图路径必须是工作区内的常规文件：${parentRel}`,
        oversized: `图文件超过 2MB，拒绝写入：${parentAbs}`,
      }, signal)
      const oldParentHash = hashBytes(parentRawBytes)
      if (edit !== undefined) {
        const expectedParentHash = resolvePreparedEditHash(edit, parentRel)
        if (expectedParentHash !== undefined && oldParentHash.toLowerCase() !== expectedParentHash.toLowerCase()) {
          throw new Error('graph: 原图版本与本次修改请求不符。')
        }
      }
      const parentRawText = parentRawBytes.toString('utf8')
      parseGraphJson(parentRawText)
      const parsedParent = JSON.parse(parentRawText) as Record<string, unknown>
      const parentNodes = Array.isArray(parsedParent.nodes) ? parsedParent.nodes : []
      const targetNode = parentNodes.find((item): item is Record<string, unknown> => isRecord(item) && item.id === trimmedNodeId)
      if (targetNode === undefined) throw new Error(`图 "${parentRel}" 中不存在节点 "${trimmedNodeId}"。`)

      const parentNeedsUpdate = targetNode.childGraph !== childRel
      let nextParentText = parentRawText
      let nextParentHash = oldParentHash
      if (parentNeedsUpdate) {
        targetNode.childGraph = childRel
        nextParentText = `${JSON.stringify(parsedParent, null, 2)}\n`
        const nextParentBytes = Buffer.from(nextParentText, 'utf8')
        if (nextParentBytes.byteLength > MAX_GRAPH_BYTES) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${parentAbs}`)
        parseGraphJson(nextParentText)
        nextParentHash = hashBytes(nextParentBytes)
      }
      signal?.throwIfAborted()
      await writeFileAtomic(childAbs, childPayload.text, { mode: GRAPH_FILE_MODE })
      if (parentNeedsUpdate) await writeFileAtomic(parentAbs, nextParentText, { mode: GRAPH_FILE_MODE })
      return {
        childRel, childSha: hashBytes(childBytes),
        nodeCount: childPayload.graph.nodes.length, edgeCount: childPayload.graph.edges.length,
        parentRel, oldParentHash, nextParentHash, parentNeedsUpdate, workspaceId: scope.id,
      }
    }, signal)

    if (committed.parentNeedsUpdate) {
      await emitWrite(committed.parentRel, committed.nextParentHash, committed.workspaceId, { previousSha256: committed.oldParentHash })
    }
    await emitWrite(committed.childRel, committed.childSha, committed.workspaceId, {
      linkedParentPath: committed.parentRel, previousSha256: expectedHash, openInCanvas,
    })
    return committed
  }

  const readForPreparedBinding = async (rawPath: string, signal: AbortSignal | undefined) => {
    assertGraphFileExtension(rawPath)
    const directory = cwdOfAgent(agent)
    const edit = await options?.currentPreparedEdit?.(signal)
    const loaded = await readValidatedWorkspaceGraph(directory, rawPath, {
      currentCwd: () => cwdOfAgent(agent),
      verifyTarget: (path, scope) => {
        if (edit === undefined) verifyCurrentBinding(path, scope)
        else verifyPreparedEdit(edit, path, scope)
      },
      ...pickDefined({ signal }),
    })
    return { directory, edit, loaded }
  }

  const definitions = [
    defineTool({
      name: 'avenlo_graph_read',
      description: '读取当前会话工作目录内已通过校验的 .graph.json / .json 图文件原文，返回文件字节的 SHA-256 hash（供 avenlo_graph_write 或 avenlo_graph_patch 作 expected_hash）。文件超过 128 KiB 或指定 summary_only 时返回结构索引以免撑爆上下文；文件大小上限 2 MiB。',
      parameters: {
        path: { type: 'string', required: true, description: '图文件路径，相对会话工作目录或该目录内的绝对路径。' },
        summary_only: { type: 'boolean', description: '可选。设为 true 时仅返回节点/连线结构索引与精确 hash，节省上下文。' },
      },
      output: readOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 15_000,
      async execute(args, execCtx: { readonly signal?: AbortSignal } = {}) {
        const summaryOnly = resolveGraphSummaryOnly(args)
        const { edit, loaded } = await readForPreparedBinding(args.path, execCtx.signal)
        if (edit !== undefined && loaded.sha256 !== resolvePreparedEditHash(edit, loaded.filePath)) {
          throw new Error('graph: 原图版本已变化，请重新发起修改。')
        }
        recordObservedHash(loaded.filePath, loaded.sha256, loaded.workspaceId)
        const byteLength = Buffer.byteLength(loaded.text, 'utf8')
        return {
          result: summaryOnly || byteLength > MAX_GRAPH_READ_INLINE_BYTES
            ? summarizeLargeGraph(loaded.text, byteLength)
            : loaded.text,
          hash: loaded.sha256,
        }
      },
    }),
    withGraphKeyAliases(defineTool({
      name: GRAPH_WRITE_TOOL,
      description: [
        '用于持久化结构图/脑图/流程图（.graph.json）；需要交互式动画/滑块/实验台演示改用 avenlo_explain_widget。写入当前工作目录可编辑 Avenlo 图（画图优先用本工具或 avenlo_graph_patch，禁退回 Mermaid/SVG）。',
        '新建路径须语义化（如 .avenlo/graphs/<topic>.graph.json）并设简洁顶层 name，禁 session-<uuid>；改现有图取 avenlo-graph-selection.graph.filePath（选区只决定修改范围，没有选中项仍修改同一文件；dirty: true 先处理）。',
        `格式：JSON 含 format:"avenlo-graph"、version:1、nodes、edges；可选 graphType(${GRAPH_TYPES.join('/')})、parentGraph、parentNodeId。`,
        '分层下钻：复杂系统先画第 1 层总览（3–5 frame、6–15 节点）并提示可点开子图；展开节点时同传 path+parent_path+parent_node_id+open_in_canvas:true 原子挂载 childGraph；同轮预建子图且留在总图传 open_in_canvas:false。',
        '排版：分层图（kind:"frame"+parentId）与有边无框图推荐统一省略 x/y（或全 0）自动分层防重叠；显式坐标（卡 340×150px）须水平步进>=420px、垂直>=220px、frame 内边距左右/底>=44px、顶>=76px，禁重叠压边。',
        `字段：frame 用中文序标配 color(${FRAME_COLORS.join('/')})；节点 label<=14 字、description 1–2 句、shape(${NODE_SHAPES.join('/')})；分组/素材 kind(${NODE_KINDS.join('/')})（普通省略），可选 certainty(${NODE_CERTAINTIES.join('/')})、collapsed、childGraph、sources(kind:${GRAPH_SOURCE_KINDS.join('/')}, label, path+line/page 或 http(s) href)。`,
        `连线：唯一 id+source/target，顺主轴少交叉，edgeKind(${EDGE_KINDS.join('/')})，label 2–8 字（常规可省）。`,
        '安全：expected_hash 始终校验目标 path 文件自身（写关联子图时也只对应子图 path，切勿传 parent_path 的 hash）；覆盖已有 path 前先 avenlo_graph_read 取 hash，新建必须省略；读写上限 2 MiB。',
      ].join(' '),
      parameters: {
        path: { type: 'string', required: true, examples: ['.avenlo/graphs/architecture.graph.json'], description: '图文件路径，相对会话工作目录（推荐 .avenlo/graphs/<readable-topic>.graph.json，严禁 session-<uuid>）。' },
        json: { required: true, oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }], description: '完整图 JSON 字符串（亦兼容直接传图 JSON 对象，自动序列化防双重转义）。推荐省略全部节点 x/y 触发自动排版；显式坐标须水平>=420px、垂直>=220px。' },
        expected_hash: { type: 'string', description: '目标 path 文件自身的 64 位小写 SHA-256（仅覆盖已有 path 时传 avenlo_graph_read(path) 返回值；新建文件或新建关联子图时必须省略，切勿传 parent_path 的 hash）。' },
        parent_path: { type: 'string', description: '可选。关联子图时传父图相对路径（须与 parent_node_id 同传），原子回写父节点 childGraph。' },
        parent_node_id: { type: 'string', description: '可选。父图中挂载该子图的节点或 frame id（须与 parent_path 同传）。' },
        open_in_canvas: { type: 'boolean', description: '可选。写子图时是否切画布：展开节点传 true，后台预建保留总图传 false。' },
      },
      output: readOutput,
      timeoutMs: 30_000,
      async execute(rawArgs, execCtx: { readonly signal?: AbortSignal } = {}) {
        const args = normalizeGraphWriteArgs({ ...rawArgs, json: typeof rawArgs.json === 'string' ? rawArgs.json : JSON.stringify(rawArgs.json) })
        if ((args.parent_path !== undefined) !== (args.parent_node_id !== undefined)) {
          throw new Error('graph: parent_path 与 parent_node_id 必须同时提供。')
        }
        assertGraphWriteAllowedBySandbox(agent)
        const directory = cwdOfAgent(agent), edit = await options?.currentPreparedEdit?.(execCtx.signal)
        const expectedHash = normalizeGraphExpectedHash(args.expected_hash)
        if (args.parent_path !== undefined && args.parent_node_id !== undefined) {
          const linked = await commitLinkedChildGraphWrite(
            directory, args.path, args.parent_path, args.parent_node_id,
            args.json, expectedHash, edit, execCtx.signal, args.open_in_canvas,
          )
          return {
            result: `已写入子图 ${linked.nodeCount} 个节点、${linked.edgeCount} 条边到 ${linked.childRel}，并关联到父图 ${linked.parentRel} 的节点 "${args.parent_node_id.trim()}"`,
            hash: linked.childSha,
          }
        }
        const written = await commitGraphWrite(directory, args.path, args.json, expectedHash, edit, execCtx.signal, args.open_in_canvas)
        return { result: `已写入 ${written.nodeCount} 个节点、${written.edgeCount} 条边到 ${written.filePath}`, hash: written.sha256 }
      },
    }), { expectedHash: 'expected_hash', parentPath: 'parent_path', parentNodeId: 'parent_node_id', openInCanvas: 'open_in_canvas' }, GRAPH_WRITE_TOOL, (next) => {
      if (isRecord(next.json)) { try { next.json = JSON.stringify(next.json) } catch (e) { throw new ToolArgsError([`graph (${GRAPH_WRITE_TOOL}): json 对象无法序列化：${e instanceof Error ? e.message : String(e)}`]) } }
    }),
    withGraphKeyAliases(defineTool({
      name: GRAPH_PATCH_TOOL,
      description: [
        '用于持久化结构图/脑图/流程图（.graph.json）的结构化增量补丁（每次 1 至 100 步），保留未涉及的节点、坐标、附件与扩展字段；需要交互式动画/滑块/实验台演示改用 avenlo_explain_widget（禁退回 Mermaid/SVG）。',
        '改现有图取 avenlo-graph-selection.graph.filePath（选区只决定修改范围，没有选中项仍修改同一文件；dirty: true 先处理）；修改已有大图的一部分节点或连线时优先使用本工具，减少全量 JSON 重写；新增节点请放入合适 parentId 或保持横向 >= 420px、纵向 >= 220px 间距，新增边标签保持 2–8 字少交叉。覆盖前须先用 avenlo_graph_read 获取最新 hash 并传为 expected_hash。',
      ].join(' '),
      parameters: {
        path: { type: 'string', required: true, description: '图文件路径，相对会话工作目录或该目录内的绝对路径。' },
        expected_hash: { type: 'string', required: true, description: '当前磁盘图版本的 64 位小写 SHA-256 hash。' },
        ops: {
          type: 'array',
          required: true,
          description: '按顺序应用的增量补丁数组（1 至 100 步）。例：[{"op":"add_node","node":{"id":"n1","label":"网关"}},{"op":"add_edge","edge":{"id":"e1","source":"n1","target":"n2","label":"转发"}},{"op":"update_node","id":"n1","patch":{"label":"API 网关"}}]',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              op: { type: 'string', required: true, enum: ['add_node', 'update_node', 'remove_node', 'add_edge', 'update_edge', 'remove_edge', 'set_meta'] as const, description: '补丁操作类型。' },
              id: { type: 'string', description: 'update_node/remove_node/update_edge/remove_edge 目标 id。' },
              node: { type: 'object', additionalProperties: true, description: 'add_node 完整节点对象。' },
              patch: { type: 'object', additionalProperties: true, description: 'update_node/update_edge 待修改字段；传 null 删除可选字段。' },
              edge: { type: 'object', additionalProperties: true, description: 'add_edge 完整边对象。' },
              name: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'set_meta 目标图名称。' },
              graphType: { oneOf: [{ type: 'string', enum: GRAPH_TYPES }, { type: 'null' }], description: 'set_meta 目标图类别。' },
              parentGraph: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'set_meta 父总图路径。' },
              parentNodeId: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'set_meta 父图中关联节点 id。' },
            },
          },
        },
      },
      output: readOutput,
      timeoutMs: 30_000,
      async execute(args, execCtx: { readonly signal?: AbortSignal } = {}) {
        assertGraphToolKeys({ ...args }, ['path', 'expected_hash', 'ops'], GRAPH_PATCH_TOOL); assertGraphWriteAllowedBySandbox(agent); assertGraphFileExtension(args.path)
        const directory = cwdOfAgent(agent), edit = await options?.currentPreparedEdit?.(execCtx.signal)
        const expectedHash = normalizeGraphExpectedHash(args.expected_hash, true)
        const loaded = await readValidatedWorkspaceGraph(directory, args.path, {
          currentCwd: () => cwdOfAgent(agent),
          verifyTarget: (filePath, scope) => { verifyWriteScope(edit, filePath, scope, expectedHash) },
        })
        if (loaded.sha256 !== expectedHash) {
          throw new Error(`expected_hash 校验失败：图文件自读取后已被修改（当前 hash ${loaded.sha256}），请重新调用 avenlo_graph_read：${loaded.filePath}`)
        }
        const patched = applyGraphPatch(loaded.text, args.ops, { skipInitialValidation: true })
        const written = await commitGraphWrite(
          directory, args.path, patched.text, expectedHash, edit, execCtx.signal, undefined,
          { graph: patched.graph, text: patched.text },
        )
        const pruned = patched.prunedEdgeCount > 0 ? `，清理 ${patched.prunedEdgeCount} 条关联边` : ''
        return { result: `已应用 ${patched.appliedCount} 步补丁到 ${written.filePath}${pruned}（现含 ${written.nodeCount} 节点、${written.edgeCount} 边）`, hash: written.sha256 }
      },
    }), { expectedHash: 'expected_hash' }, GRAPH_PATCH_TOOL),
    withGraphKeyAliases(defineTool({
      name: GRAPH_READ_MATERIAL_TOOL,
      description: '只读读取当前工作区图文件内指定节点的资料内容、工作区附件摘录与关联本地源码摘录（拒绝符号链接或工作区越界路径）。',
      parameters: {
        path: { type: 'string', required: true, description: '图文件路径，相对会话工作目录或该目录内的绝对路径。' },
        node_id: { type: 'string', required: true, description: '目标节点 id。' },
      },
      output: writeOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 30_000,
      async execute(args, execCtx: { readonly signal?: AbortSignal } = {}) {
        assertGraphToolKeys({ ...args }, ['path', 'node_id'], GRAPH_READ_MATERIAL_TOOL); const { directory, loaded } = await readForPreparedBinding(args.path, execCtx.signal)
        const scope = await captureGraphWorkspace(directory)
        if (loaded.workspaceId !== undefined && loaded.workspaceId !== scope.id) throw workspaceChanged()
        await assertLiveWorkspace(scope, () => cwdOfAgent(agent))
        const summary = await readNodeMaterialPayload(agent, scope, loaded, args.node_id, execCtx.signal, options?.resolveRootSessionId)
        return { result: JSON.stringify(summary, null, 2) }
      },
    }), { nodeId: 'node_id' }, GRAPH_READ_MATERIAL_TOOL),
  ]
  const rawDeferral = getOptionalService(agent.ctx, 'avenloToolDeferral')
  const deferral = isGraphToolDeferralRegistrar(rawDeferral) ? rawDeferral : undefined
  const deferralOpts = { category: 'graph', keywords: ['画图', '图工作台', '架构图', '流程图', '知识图谱', '节点', '补丁', 'graph', 'diagram', 'canvas', 'patch'] }
  const disposers = definitions.map((definition) => {
    if (deferral !== undefined) {
      const disposer = deferral.registerAgentTool(agent, definition, deferralOpts)
      return isDisposerFn(disposer) ? () => { disposer() } : () => {}
    }
    return agent.ctx.tools.register(definition)
  })
  return () => { for (const dispose of disposers) dispose() }
}
