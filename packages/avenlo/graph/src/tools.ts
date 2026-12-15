/** 模型工具：读写当前会话工作目录内的 Avenlo 图文件（AI 画图）。 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloToolDeferral?: {
      registerAgentTool(
        agent: Agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ): () => void
    }
  }
}
import {
  isSafeRelativeSourcePath,
  parseGraphJson,
  prepareGraphObjectWrite,
  prepareGraphToolWrite,
  resolveInside,
  type GraphRecord,
} from './graph-file.ts'
import { applyGraphPatch } from './patch.ts'
import type { PreparedGraphEdit } from './remote.ts'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_SOURCE_KINDS, GRAPH_TYPES, MAX_GRAPH_ATTACHMENT_BYTES,
  NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
  type GraphFileWriteEvent, type GraphWorkspaceFilePayload,
} from './selection-types.ts'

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
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { result: { type: 'string', required: true }, hash: { type: 'string', required: true } },
  },
  render: (_args: object, value: { result: string; hash: string }) => [
    { type: 'text' as const, text: value.result },
    { type: 'text' as const, text: `hash: ${value.hash}` },
  ],
} as const

const maxReadBytes = 2 * 1024 * 1024
const maxWriteBytes = 2 * 1024 * 1024
const graphFileMode = 0o644
const MAX_SOURCE_EXCERPT_BYTES = 64 * 1024
const MAX_ATTACHMENT_TEXT_BYTES = 128 * 1024
const MAX_MATERIAL_SOURCES = 16
const MAX_MATERIAL_TOTAL_BYTES = 256 * 1024
const ATTACHMENT_NAME_SUFFIX = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|md|csv|json)$/iu
const TEXT_MATERIAL_EXTS: ReadonlySet<string> = new Set(['.txt', '.md', '.csv', '.json'])

/** Read the current explicit working directory without using the Host's deployment fallback.
 * @param agent - Agent whose Session owns the graph.
 * @returns An absolute directory, or undefined when no workspace or explicit directory is active.
 */
function graphWorkingDirectory(agent: Agent): string | undefined {
  const cwd = agent.session.header.cwd
  const directory = agent.ctx.get('workingDirectory')
  const current = directory?.get(agent.session)
  if (current !== undefined && isAbsolute(current) && (cwd !== undefined || current !== directory?.defaultDirectory)) return current
  return cwd !== undefined && isAbsolute(cwd) ? cwd : undefined
}

interface OptionalServiceReader {
  get(name: string, strict?: boolean): unknown
}

interface SandboxPolicyLike {
  readonly requiresReadOnlyProcess?: (session?: Agent['session']) => boolean
  readonly resolve?: (input: { readonly session?: Agent['session'] }) => { readonly mode?: string } | undefined
}

function isSandboxPolicyLike(value: unknown): value is SandboxPolicyLike {
  return typeof value === 'object' && value !== null
}

function assertGraphWriteAllowedBySandbox(agent: Agent): void {
  const reader: OptionalServiceReader = agent.ctx
  const policy = reader.get('sandboxPolicy')
  if (!isSandboxPolicyLike(policy)) return
  const readOnlyProcess = typeof policy.requiresReadOnlyProcess === 'function'
    && policy.requiresReadOnlyProcess(agent.session)
  const readOnlyMode = typeof policy.resolve === 'function'
    && policy.resolve({ session: agent.session })?.mode === 'read-only'
  if (readOnlyProcess || readOnlyMode) {
    throw new Error('graph: 当前会话处于只读沙箱模式（read-only），禁止写入或修改图文件。')
  }
}

interface KnowledgeSourceReaderLike {
  readSourceForSession?(
    sessionId: string,
    request: {
      readonly path?: string
      readonly label?: string
      readonly page?: number
      readonly line?: number
      readonly maxChars?: number
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly found: boolean
    readonly path?: string
    readonly content?: string
    readonly page?: number
    readonly startLine?: number
    readonly endLine?: number
    readonly section?: string
    readonly libraryName?: string
    readonly truncated?: boolean
    readonly reason?: string
  }>
}

function isKnowledgeSourceReaderLike(value: unknown): value is KnowledgeSourceReaderLike {
  return typeof value === 'object' && value !== null && 'readSourceForSession' in value
    && typeof Reflect.get(value, 'readSourceForSession') === 'function'
}

/**
 * Resolve the dedicated global Avenlo graph directory (`$DSH_HOME/avenlo/graphs`, or `~/.dsh/avenlo/graphs`),
 * used automatically when a pure-learning session has no explicit workspace folder open.
 * @param env - Optional environment map (defaults to `process.env`).
 * @returns Absolute path to the global graph storage directory.
 */
export function defaultGlobalGraphDirectory(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const rawHome = env.DSH_HOME?.trim()
  const base = rawHome !== undefined && rawHome.length > 0 ? resolve(rawHome) : join(homedir(), '.dsh')
  return join(base, 'avenlo', 'graphs')
}

/**
 * Resolve the active graph storage directory for an Agent: prefers the explicit workspace working directory,
 * and falls back to the dedicated global graph directory (`$DSH_HOME/avenlo/graphs`) when no workspace is open.
 * Never falls back to the Host's deployment `workingDirectory.defaultDirectory`.
 * @param agent - Agent whose Session owns the graph.
 * @returns An absolute directory for reading and writing `.graph.json` files.
 */
export function cwdOfAgent(agent: Agent): string {
  const cwd = graphWorkingDirectory(agent)
  if (cwd !== undefined) return cwd
  return defaultGlobalGraphDirectory()
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function relativePosixPath(cwd: string, target: string): string {
  return relative(resolve(cwd), target).split(sep).join('/')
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
  const targetStat = await lstat(lexicalTarget).catch((error: unknown) => {
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
    throw error
  })
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`路径超出当前会话工作目录（拒绝符号链接）：${rawPath}`)
  }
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
      if (!isInsideOrEqual(canonicalRoot, canonicalAncestor)) {
        throw new Error(`路径超出当前会话工作目录：${rawPath}`)
      }
      return resolve(canonicalAncestor, relative(ancestor, lexicalTarget))
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) {
      throw new Error(`路径超出当前会话工作目录：${rawPath}`)
    }
    ancestor = parent
  }
}

/**
 * 计算字节的 SHA-256（小写十六进制），供读结果与写入前并发校验共用。
 * @param bytes - 待计算摘要的原始字节。
 * @returns 64 位小写十六进制 SHA-256 摘要。
 */
export function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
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
  if (resolve(cwd) === resolve(defaultGlobalGraphDirectory())) {
    await mkdir(cwd, { recursive: true })
  }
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
  try {
    await lstat(target)
  } catch (error: unknown) {
    if (isErrnoException(error) && error.code === 'ENOENT') return
    throw error
  }
  throw new Error(`目标文件已存在，请先使用 avenlo_graph_read 读取并携带 expected_hash：${target}`)
}

/** Read-through `(mtimeMs, ctimeMs, size)` cache adapter for validated workspace graph files. */
export interface GraphReadCache {
  get(target: string, mtimeMs: number, ctimeMs: number, size: number): { readonly text: string; readonly sha256: string } | undefined
  set(target: string, mtimeMs: number, ctimeMs: number, size: number, text: string, sha256: string): void
}

/** 读取会话 cwd 内的图文件原文与字节哈希；不存在或超限都报错。 */
async function readGraphFile(
  target: string,
  signal?: AbortSignal,
  cache?: GraphReadCache,
): Promise<{ text: string; hash: string; mtimeMs: number; ctimeMs: number; size: number; fromCache: boolean }> {
  const info = await stat(target).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`图文件不存在：${target}`)
    throw error
  })
  if (info.size > maxReadBytes) throw new Error(`图文件超过 2MB，拒绝读取：${target}`)
  const cached = cache?.get(target, info.mtimeMs, info.ctimeMs, info.size)
  if (cached !== undefined) {
    return { text: cached.text, hash: cached.sha256, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, fromCache: true }
  }
  const bytes = await readFile(target, signal === undefined ? undefined : { signal })
  return {
    text: bytes.toString('utf8'),
    hash: hashBytes(bytes),
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    size: info.size,
    fromCache: false,
  }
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
  return {
    filePath,
    text,
    sha256: hash,
    workspaceId: scope.id,
  }
}

/** 校验 expected_hash；读取前先按 2MB 上限检查，文件已不存在或内容已变化时抛冲突错误，不写入。 */
async function assertExpectedHash(target: string, expected: string): Promise<void> {
  let current: Buffer
  try {
    const info = await stat(target)
    if (info.size > maxReadBytes) throw new Error(`图文件超过 2MB，拒绝写入：${target}`)
    current = await readFile(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`expected_hash 校验失败：图文件不存在，拒绝写入；请重新调用 avenlo_graph_read 确认路径：${target}`)
    }
    throw error
  }
  const actual = hashBytes(current)
  if (actual !== expected) {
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
    await writeFileAtomic(target, text, { mode: graphFileMode })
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
  if (Buffer.byteLength(text, 'utf8') > maxWriteBytes) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${target}`)
  const payload = binding?.prevalidated ?? (modelWrite ? prepareGraphToolWrite(text) : { graph: parseGraphJson(text), text })
  const payloadBytes = Buffer.from(payload.text, 'utf8')
  if (payloadBytes.byteLength > maxWriteBytes) throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${target}`)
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
  return {
    filePath: written.filePath,
    text: written.text,
    sha256: written.sha256,
    workspaceId: written.workspaceId,
  }
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateAttachmentNameSuffix(name: string): string {
  const suffix = ATTACHMENT_NAME_SUFFIX.exec(name)?.[0]
  if (suffix === undefined || name.trim() !== name || /[\\/:\p{Cc}]/u.test(name) || name.length > 200) {
    throw new Error('graph: 不支持此附件文件名。')
  }
  return suffix.toLowerCase()
}

function parseMaterialAttachmentRef(
  raw: unknown,
  workspaceId: string,
): { readonly attachmentId: string; readonly name: string; readonly objectName: string; readonly bytes: number; readonly ext: string } {
  if (!isPlainJsonRecord(raw)) throw new Error('graph: 附件引用无效。')
  const { attachmentId, name, objectName, bytes } = raw
  if (
    typeof attachmentId !== 'string'
    || typeof name !== 'string'
    || typeof objectName !== 'string'
    || typeof bytes !== 'number'
  ) {
    throw new Error('graph: 附件引用无效。')
  }
  const aliasPrefix = `avenlo-graph-${workspaceId}-`
  if (!objectName.startsWith(aliasPrefix)) throw new Error('graph: 附件不属于当前工作目录。')
  const ext = validateAttachmentNameSuffix(name)
  const alias = objectName.slice(aliasPrefix.length)
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(attachmentId)
    || !Number.isSafeInteger(bytes)
    || bytes < 0
    || bytes > MAX_GRAPH_ATTACHMENT_BYTES
    || !alias.endsWith(ext)
    || !/^[a-f0-9-]{36}$/u.test(alias.slice(0, -ext.length))
  ) {
    throw new Error('graph: 附件引用无效。')
  }
  return { attachmentId, name, objectName, bytes, ext }
}

/**
 * 将 UTF-8 字节缓冲区按字节预算安全截断在完整码点边界，避免切碎多字节字符产生 `\uFFFD`。
 * @param buf - 原始 UTF-8 字节缓冲区。
 * @param maxBytes - 允许的最大字节数。
 * @returns 不超过 `maxBytes` 且末尾不包含残缺多字节序列的切片。
 */
export function clipUtf8Buffer(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0 || buf.byteLength === 0) return buf.subarray(0, 0)
  const end = Math.min(buf.byteLength, maxBytes)
  const last = buf[end - 1]
  if (last === undefined || (last & 0x80) === 0) return buf.subarray(0, end)
  let pos = end - 1
  while (pos >= 0) {
    const byte = buf[pos]
    if (byte === undefined || (byte & 0xc0) !== 0x80) break
    pos -= 1
  }
  if (pos < 0) return buf.subarray(0, 0)
  const lead = buf[pos]
  if (lead === undefined) return buf.subarray(0, 0)
  let expectedLen = 1
  if ((lead & 0xe0) === 0xc0) expectedLen = 2
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4
  else if ((lead & 0xc0) === 0xc0) return buf.subarray(0, pos)
  else return buf.subarray(0, end)
  return end - pos >= expectedLen ? buf.subarray(0, end) : buf.subarray(0, pos)
}

async function readBoundedTextFile(absPath: string, limit: number): Promise<{
  readonly binary: boolean
  readonly bytes: number
  readonly content?: string
  readonly truncated?: boolean
}> {
  const info = await lstat(absPath)
  if (info.isSymbolicLink()) throw new Error(`路径超出当前会话工作目录（拒绝符号链接）：${absPath}`)
  if (!info.isFile()) throw new Error(`源路径不是常规文件：${absPath}`)
  const handle = await open(absPath, 'r')
  try {
    const safeLimit = Math.max(0, limit)
    const buf = Buffer.allocUnsafe(safeLimit + 1)
    const { bytesRead } = await handle.read(buf, 0, safeLimit + 1, 0)
    const rawSlice = buf.subarray(0, Math.min(bytesRead, safeLimit))
    if (rawSlice.includes(0)) return { binary: true, bytes: info.size }
    const truncated = bytesRead > safeLimit
    const slice = truncated ? clipUtf8Buffer(buf, safeLimit) : rawSlice
    return {
      binary: false,
      bytes: info.size,
      content: slice.toString('utf8'),
      truncated,
    }
  } finally {
    await handle.close()
  }
}

async function readMaterialAttachment(
  agent: Agent,
  rawAttachment: unknown,
  workspaceId: string,
  nodeMime: unknown,
  signal: AbortSignal | undefined,
  maxTextBytes = MAX_ATTACHMENT_TEXT_BYTES,
): Promise<{ readonly payload: Record<string, unknown>; readonly consumedBytes: number }> {
  const ref = parseMaterialAttachmentRef(rawAttachment, workspaceId)
  const textReadable = TEXT_MATERIAL_EXTS.has(ref.ext)
    || (typeof nodeMime === 'string' && /^(?:text\/|application\/json\b)/iu.test(nodeMime))
  if (!textReadable) {
    return {
      payload: {
        binary: true,
        name: ref.name,
        bytes: ref.bytes,
        ...(typeof nodeMime === 'string' ? { mime: nodeMime } : {}),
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
    return {
      payload: { binary: false, name: ref.name, bytes: ref.bytes, content: '', truncated: true },
      consumedBytes: 0,
    }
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
    if (remaining <= 0) {
      truncated = true
      break
    }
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
  if (combined.includes(0)) {
    return { payload: { binary: true, name: ref.name, bytes: ref.bytes }, consumedBytes: 0 }
  }
  const finalBuf = truncated ? clipUtf8Buffer(combined, maxTextBytes) : combined
  return {
    payload: {
      binary: false,
      name: ref.name,
      bytes: ref.bytes,
      content: finalBuf.toString('utf8'),
      truncated,
    },
    consumedBytes: finalBuf.byteLength,
  }
}

interface SessionHeaderLike {
  readonly origin?: unknown
  readonly parentSession?: unknown
}

interface AgentEntryLike {
  readonly id?: unknown
  readonly session: {
    readonly id: unknown
    readonly header?: SessionHeaderLike
  }
}

interface AgentRegistryReaderLike {
  get?(id: unknown): AgentEntryLike | undefined
  list?(): readonly AgentEntryLike[]
  roots?(): readonly AgentEntryLike[]
  isOwnedBy?(id: unknown, owner: AgentEntryLike): boolean
}

interface SessionEntryLike {
  readonly header?: SessionHeaderLike
}

interface SessionRegistryReaderLike {
  get?(id: unknown): SessionEntryLike | undefined
}

function isAgentEntryLike(value: unknown): value is AgentEntryLike {
  return typeof value === 'object'
    && value !== null
    && 'session' in value
    && typeof Reflect.get(value, 'session') === 'object'
    && Reflect.get(value, 'session') !== null
}

function isAgentRegistryReaderLike(value: unknown): value is AgentRegistryReaderLike {
  return typeof value === 'object' && value !== null
}

function isSessionRegistryReaderLike(value: unknown): value is SessionRegistryReaderLike {
  return typeof value === 'object' && value !== null && 'get' in value && typeof Reflect.get(value, 'get') === 'function'
}

function resolveKbSessionId(
  agent: Agent,
  resolveRootOption?: (sessionId: string) => string | undefined,
): string {
  const selfId = String(agent.session.id)
  if (resolveRootOption !== undefined) {
    const resolved = resolveRootOption(selfId)
    if (resolved !== undefined && resolved.trim() !== '') return resolved
  }
  if (agent.session.header.origin !== 'subagent') return selfId

  const reader: OptionalServiceReader = agent.ctx
  const rawAgents = reader.get('agents')
  const agents = isAgentRegistryReaderLike(rawAgents) ? rawAgents : undefined
  const rawSessions = reader.get('sessions')
  const sessions = isSessionRegistryReaderLike(rawSessions) ? rawSessions : undefined
  const roots = typeof agents?.roots === 'function' ? agents.roots() : undefined
  const all = typeof agents?.list === 'function' ? agents.list() : undefined

  let currentId = selfId
  let currentHeader: SessionHeaderLike = agent.session.header
  let currentAgent: AgentEntryLike | undefined = agent
  let lastParentId: string | undefined
  const visited = new Set<string>()

  while (!visited.has(currentId)) {
    visited.add(currentId)
    if (currentHeader.origin !== 'subagent') return currentId

    const rawParent = currentHeader.parentSession
    const parentId = typeof rawParent === 'string' && rawParent.trim() !== '' ? rawParent : undefined

    let nextAgent: AgentEntryLike | undefined
    if (agents !== undefined && currentAgent !== undefined && typeof agents.isOwnedBy === 'function' && all !== undefined) {
      const ownerId = currentAgent.id ?? currentId
      nextAgent = all.find(candidate => isAgentEntryLike(candidate) && agents.isOwnedBy?.(ownerId, candidate) === true)
    }
    if (nextAgent === undefined && parentId !== undefined) {
      const byGet = typeof agents?.get === 'function' ? agents.get(parentId) : undefined
      if (isAgentEntryLike(byGet)) {
        nextAgent = byGet
      } else if (all !== undefined) {
        nextAgent = all.find(candidate => isAgentEntryLike(candidate) && String(candidate.session.id) === parentId)
      }
    }
    if (nextAgent !== undefined) {
      const nextHeader = nextAgent.session.header ?? {}
      const nextSessionId = String(nextAgent.session.id)
      if (roots !== undefined && roots.includes(nextAgent) && nextHeader.origin !== 'subagent') {
        return nextSessionId
      }
      currentAgent = nextAgent
      currentId = nextSessionId
      currentHeader = nextHeader
      lastParentId = undefined
      continue
    }

    if (parentId === undefined) break
    lastParentId = parentId
    const parentSession = sessions?.get?.(parentId)
    if (parentSession?.header !== undefined) {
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
  if (!isPlainJsonRecord(rawDoc) || !Array.isArray(rawDoc.nodes)) {
    throw new Error(`图 "${loaded.filePath}" 结构无效。`)
  }
  const rawNodes: readonly unknown[] = rawDoc.nodes
  const rawNode = rawNodes.find(item => isPlainJsonRecord(item) && item.id === nodeId)
  if (!isPlainJsonRecord(rawNode)) {
    throw new Error(`图 "${loaded.filePath}" 中不存在节点 "${nodeId}"。`)
  }
  const workspaceId = loaded.workspaceId ?? scope.id
  const currentCwd = () => cwdOfAgent(agent)
  let remainingBytes = MAX_MATERIAL_TOTAL_BYTES
  const sourceExcerpts: Array<Record<string, unknown>> = []
  const rawSources = Array.isArray(rawNode.sources) ? rawNode.sources : []
  const sourcesTruncated = rawSources.length > MAX_MATERIAL_SOURCES
  const boundedSources = rawSources.slice(0, MAX_MATERIAL_SOURCES)
  for (const item of boundedSources) {
    if (!isPlainJsonRecord(item)) continue
    signal?.throwIfAborted()
    if (item.kind === 'kb') {
      const reader: OptionalServiceReader = agent.ctx
      const kbService = reader.get('avenloKnowledgeUi')
      const baseMeta: Record<string, unknown> = {
        kind: 'kb',
        label: item.label,
        ...(typeof item.path === 'string' ? { path: item.path } : {}),
        ...(typeof item.page === 'number' ? { page: item.page } : {}),
        ...(typeof item.line === 'number' ? { line: item.line } : {}),
      }
      if (!isKnowledgeSourceReaderLike(kbService)) {
        sourceExcerpts.push({ ...baseMeta, available: false })
        continue
      }
      if (remainingBytes <= 0) {
        sourceExcerpts.push({ ...baseMeta, truncated: true })
        continue
      }
      const kbBudget = Math.min(MAX_SOURCE_EXCERPT_BYTES, remainingBytes)
      const kbSessionId = resolveKbSessionId(agent, resolveRootSessionId)
      if (kbService.readSourceForSession === undefined) {
        sourceExcerpts.push({ ...baseMeta, available: false })
        continue
      }
      try {
        const kbResult = await kbService.readSourceForSession(
          kbSessionId,
          {
            ...(typeof item.path === 'string' ? { path: item.path } : {}),
            ...(typeof item.label === 'string' ? { label: item.label } : {}),
            ...(typeof item.page === 'number' ? { page: item.page } : {}),
            ...(typeof item.line === 'number' ? { line: item.line } : {}),
            maxChars: kbBudget,
          },
          signal,
        )
        await assertLiveWorkspace(scope, currentCwd)
        if (!kbResult.found || kbResult.content === undefined) {
          sourceExcerpts.push({
            ...baseMeta,
            missing: true,
            ...(kbResult.reason === undefined ? {} : { reason: kbResult.reason }),
          })
          continue
        }
        const rawBytes = Buffer.byteLength(kbResult.content, 'utf8')
        const clipped = rawBytes > kbBudget
          ? clipUtf8Buffer(Buffer.from(kbResult.content, 'utf8'), kbBudget).toString('utf8')
          : kbResult.content
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(clipped, 'utf8'))
        sourceExcerpts.push({
          ...baseMeta,
          ...(kbResult.path === undefined ? {} : { path: kbResult.path }),
          ...(kbResult.page === undefined ? {} : { page: kbResult.page }),
          ...(kbResult.startLine === undefined ? {} : { startLine: kbResult.startLine }),
          ...(kbResult.endLine === undefined ? {} : { endLine: kbResult.endLine }),
          ...(kbResult.section === undefined ? {} : { section: kbResult.section }),
          ...(kbResult.libraryName === undefined ? {} : { libraryName: kbResult.libraryName }),
          content: clipped,
          ...(kbResult.truncated === true || rawBytes > kbBudget ? { truncated: true } : {}),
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
        ...(typeof item.href === 'string' ? { href: item.href } : {}),
        ...(typeof item.path === 'string' ? { path: item.path } : {}),
        ...(typeof item.page === 'number' ? { page: item.page } : {}),
      })
      continue
    }
    if (!isSafeRelativeSourcePath(item.path)) {
      throw new Error(`路径超出当前会话工作目录：${item.path}`)
    }
    const targetAbs = await resolveCanonicalInside(scope.directory, item.path)
    if (remainingBytes <= 0) {
      await assertLiveWorkspace(scope, currentCwd)
      sourceExcerpts.push({
        kind: 'file',
        label: item.label,
        path: item.path,
        ...(typeof item.line === 'number' ? { line: item.line } : {}),
        truncated: true,
      })
      continue
    }
    const sourceLimit = Math.min(MAX_SOURCE_EXCERPT_BYTES, remainingBytes)
    try {
      const excerpt = await readBoundedTextFile(targetAbs, sourceLimit)
      await assertLiveWorkspace(scope, currentCwd)
      if (excerpt.content !== undefined) {
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(excerpt.content, 'utf8'))
      }
      sourceExcerpts.push({
        kind: 'file',
        label: item.label,
        path: item.path,
        ...(typeof item.line === 'number' ? { line: item.line } : {}),
        ...excerpt,
      })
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
    const attachmentLimit = Math.min(MAX_ATTACHMENT_TEXT_BYTES, remainingBytes)
    const readAttachmentResult = await readMaterialAttachment(
      agent,
      rawNode.attachment,
      workspaceId,
      rawNode.mime,
      signal,
      attachmentLimit,
    )
    await assertLiveWorkspace(scope, currentCwd)
    remainingBytes = Math.max(0, remainingBytes - readAttachmentResult.consumedBytes)
    attachment = readAttachmentResult.payload
  }
  return {
    graphPath: loaded.filePath,
    nodeId,
    label: rawNode.label,
    ...(typeof rawNode.kind === 'string' ? { kind: rawNode.kind } : {}),
    ...(typeof rawNode.fileName === 'string' ? { fileName: rawNode.fileName } : {}),
    ...(typeof rawNode.mime === 'string' ? { mime: rawNode.mime } : {}),
    ...(typeof rawNode.href === 'string' ? { href: rawNode.href } : {}),
    ...(typeof rawNode.description === 'string' ? { description: rawNode.description } : {}),
    ...(typeof rawNode.content === 'string' ? { content: rawNode.content } : {}),
    ...(attachment === undefined ? {} : { attachment }),
    ...(sourceExcerpts.length > 0 ? { sources: sourceExcerpts } : {}),
    ...(sourcesTruncated ? { sourcesTruncated: true } : {}),
  }
}

/** `registerGraphTools` 的可选宿主回调。 */
export interface RegisterGraphToolsOptions {
  /** 当前所属根会话的文件绑定；省略时保持工作区内通用图文件操作。 */
  readonly currentBinding?: () => { readonly filePath?: string; readonly workspaceId?: string } | undefined
  readonly currentPreparedEdit?: (signal?: AbortSignal) => Promise<PreparedGraphEdit | undefined>
  /** 解析指定会话所属的活体根会话 ID，供多层子代理读取根会话知识库等资源。 */
  readonly resolveRootSessionId?: (sessionId: string) => string | undefined
  /** `avenlo_graph_write` / `avenlo_graph_patch` 成功落盘后触发，用于通知所属根会话的前端图工作台。 */
  readonly onWrite?: (
    event: GraphFileWriteEvent & {
      readonly workspaceId: string
      readonly previousSha256?: string
      readonly linkedParentPath?: string
    },
  ) => void | Promise<void>
}

/**
 * 在一个 Agent scope 注册图工具，返回幂等的登记清理函数。
 * @param agent - 官方解析的确切 live Agent，路径以它的会话工作目录为边界。
 * @param options - 可选写盘广播钩子。
 * @returns 可幂等撤回本次登记的清理函数。
 */
export function registerGraphTools(agent: Agent, options?: RegisterGraphToolsOptions): () => void {
  const resolvePreparedEditHash = (edit: PreparedGraphEdit, filePath: string): string | undefined => {
    if (edit.path === filePath) return edit.sha256
    return edit.linkedFiles?.get(filePath)
  }
  const verifyPreparedEdit = (
    edit: PreparedGraphEdit | undefined,
    filePath: string,
    scope: GraphWorkspace,
    linkedParentPath?: string,
  ): void => {
    if (edit === undefined) return
    const allowedTarget = linkedParentPath !== undefined
      ? (edit.path === linkedParentPath || (edit.linkedFiles?.has(linkedParentPath) ?? false))
      : (edit.path === filePath || (edit.linkedFiles?.has(filePath) ?? false))
    if (edit.workspaceId !== scope.id || !allowedTarget) {
      throw new Error('graph: 本次修改只能访问发起请求时绑定的原图。')
    }
  }
  const verifyCurrentBinding = (filePath: string, scope: GraphWorkspace): void => {
    const binding = options?.currentBinding?.()
    if (binding?.filePath === filePath && binding.workspaceId !== scope.id) {
      throw workspaceChanged()
    }
  }
  const observedHashes = new Map<string, Set<string>>()
  const recordObservedHash = (filePath: string, sha256: string, workspaceId: string | undefined): void => {
    if (workspaceId === undefined) return
    const key = `${filePath}\0${sha256.toLowerCase()}`
    let workspaces = observedHashes.get(key)
    if (workspaces === undefined) {
      if (observedHashes.size >= 256) {
        const oldest = observedHashes.keys().next().value
        if (oldest !== undefined) observedHashes.delete(oldest)
      }
      workspaces = new Set<string>()
      observedHashes.set(key, workspaces)
    }
    workspaces.add(workspaceId)
  }
  const verifyObservedHash = (filePath: string, expectedHash: string | undefined, scope: GraphWorkspace): void => {
    if (expectedHash === undefined) return
    const workspaces = observedHashes.get(`${filePath}\0${expectedHash.toLowerCase()}`)
    if (workspaces !== undefined && !workspaces.has(scope.id)) throw workspaceChanged()
  }
  const verifyWriteScope = (
    edit: PreparedGraphEdit | undefined,
    filePath: string,
    scope: GraphWorkspace,
    expectedHash: string | undefined,
    linkedParentPath?: string,
  ): void => {
    if (edit === undefined) {
      verifyCurrentBinding(filePath, scope)
      if (linkedParentPath !== undefined) verifyCurrentBinding(linkedParentPath, scope)
    } else {
      verifyPreparedEdit(edit, filePath, scope, linkedParentPath)
      const expectedEditSha = resolvePreparedEditHash(edit, filePath)
      if (expectedEditSha !== undefined && expectedHash !== expectedEditSha) {
        throw new Error('graph: 原图版本与本次修改请求不符。')
      }
      if (linkedParentPath === undefined && expectedEditSha === undefined) {
        throw new Error('graph: 本次修改只能访问发起请求时绑定的原图。')
      }
    }
    verifyObservedHash(filePath, expectedHash, scope)
  }
  const commitGraphWrite = async (
    directory: string,
    rawPath: string,
    text: string,
    expectedHash: string | undefined,
    edit: PreparedGraphEdit | undefined,
    signal: AbortSignal | undefined,
    openInCanvas?: boolean,
    prevalidated?: { readonly graph: GraphRecord; readonly text: string },
  ) => {
    const written = await writeGraphInWorkspace(directory, rawPath, text, expectedHash, signal, true, {
      currentCwd: () => cwdOfAgent(agent),
      verifyTarget: (filePath, scope) => { verifyWriteScope(edit, filePath, scope, expectedHash) },
      ...(prevalidated === undefined ? {} : { prevalidated }),
    })
    recordObservedHash(written.filePath, written.sha256, written.workspaceId)
    await options?.onWrite?.({
      filePath: written.filePath,
      sha256: written.sha256,
      workspaceId: written.workspaceId,
      ...(expectedHash === undefined ? {} : { previousSha256: expectedHash }),
      ...(typeof openInCanvas === 'boolean' ? { openInCanvas } : {}),
      updatedAt: Date.now(),
    })
    return written
  }
  const commitLinkedChildGraphWrite = async (
    directory: string,
    rawChildPath: string,
    rawParentPath: string,
    parentNodeId: string,
    rawJson: string,
    expectedHash: string | undefined,
    edit: PreparedGraphEdit | undefined,
    signal: AbortSignal | undefined,
    openInCanvas: boolean | undefined,
  ) => {
    assertGraphFileExtension(rawChildPath)
    assertGraphFileExtension(rawParentPath)
    const trimmedNodeId = parentNodeId.trim()
    if (trimmedNodeId === '') throw new Error('graph: parent_node_id 不能为空。')
    if (Buffer.byteLength(rawJson, 'utf8') > maxWriteBytes) {
      throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${rawChildPath}`)
    }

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
    const initialChildRel = relativePosixPath(scope.directory, childAbs)
    verifyWriteScope(edit, initialChildRel, scope, expectedHash, parentRel)

    let parsedRawChild: unknown
    try {
      parsedRawChild = JSON.parse(rawJson)
    } catch (error) {
      throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!isPlainJsonRecord(parsedRawChild)) {
      throw new Error('图文件顶层必须是对象。')
    }

    await mkdir(dirname(childAbs), { recursive: true })
    childAbs = await resolveCanonicalInside(scope.directory, childInWs)
    assertGraphFileExtension(childAbs)
    if (childAbs === parentAbs) throw new Error('graph: 父图与子图路径不能相同。')
    const childRel = relativePosixPath(scope.directory, childAbs)
    verifyWriteScope(edit, childRel, scope, expectedHash, parentRel)

    const enrichedChild: Record<string, unknown> = {
      ...parsedRawChild,
      parentGraph: parentRel,
      parentNodeId: trimmedNodeId,
    }
    const childPayload = prepareGraphObjectWrite(enrichedChild, { fillMissingCoordinates: true })
    const childBytes = Buffer.from(childPayload.text, 'utf8')
    if (childBytes.byteLength > maxWriteBytes) {
      throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${childAbs}`)
    }

    const [firstLock, secondLock] = parentAbs <= childAbs ? [parentAbs, childAbs] : [childAbs, parentAbs]
    const lockOpts = signal === undefined ? undefined : { signal }
    const committed = await withFileLock(firstLock, () => withFileLock(secondLock, async () => {
      signal?.throwIfAborted()
      await assertLiveWorkspace(scope, () => cwdOfAgent(agent))
      if (
        (await resolveCanonicalInside(scope.directory, parentInWs)) !== parentAbs
        || (await resolveCanonicalInside(scope.directory, childInWs)) !== childAbs
      ) {
        throw workspaceChanged()
      }
      verifyWriteScope(edit, childRel, scope, expectedHash, parentRel)
      if (expectedHash !== undefined) await assertExpectedHash(childAbs, expectedHash)
      else await assertTargetDoesNotExist(childAbs)

      const parentStat = await lstat(parentAbs).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          throw new Error(`图文件不存在：${parentAbs}`)
        }
        throw error
      })
      if (parentStat.isSymbolicLink() || !parentStat.isFile()) {
        throw new Error(`父图路径必须是工作区内的常规文件：${parentRel}`)
      }
      if (parentStat.size > maxReadBytes) {
        throw new Error(`图文件超过 2MB，拒绝写入：${parentAbs}`)
      }
      const parentRawBytes = await readFile(parentAbs, signal === undefined ? undefined : { signal })
      const oldParentHash = hashBytes(parentRawBytes)
      if (edit !== undefined) {
        const expectedParentHash = resolvePreparedEditHash(edit, parentRel)
        if (expectedParentHash !== undefined && oldParentHash !== expectedParentHash) {
          throw new Error('graph: 原图版本与本次修改请求不符。')
        }
      }
      const parentRawText = parentRawBytes.toString('utf8')
      parseGraphJson(parentRawText)
      const parsedParent = JSON.parse(parentRawText) as Record<string, unknown>
      const parentNodes = Array.isArray(parsedParent.nodes) ? parsedParent.nodes : []
      const targetNode = parentNodes.find(
        (item): item is Record<string, unknown> => isPlainJsonRecord(item) && item.id === trimmedNodeId,
      )
      if (targetNode === undefined) {
        throw new Error(`图 "${parentRel}" 中不存在节点 "${trimmedNodeId}"。`)
      }

      const parentNeedsUpdate = targetNode.childGraph !== childRel
      let nextParentText = parentRawText
      let nextParentHash = oldParentHash
      if (parentNeedsUpdate) {
        targetNode.childGraph = childRel
        nextParentText = `${JSON.stringify(parsedParent, null, 2)}\n`
        const nextParentBytes = Buffer.from(nextParentText, 'utf8')
        if (nextParentBytes.byteLength > maxWriteBytes) {
          throw new Error(`图文件 JSON 超过 2MB，拒绝写入：${parentAbs}`)
        }
        parseGraphJson(nextParentText)
        nextParentHash = hashBytes(nextParentBytes)
      }

      signal?.throwIfAborted()
      await writeFileAtomic(childAbs, childPayload.text, { mode: graphFileMode })
      if (parentNeedsUpdate) {
        await writeFileAtomic(parentAbs, nextParentText, { mode: graphFileMode })
      }
      return {
        childRel,
        childSha: hashBytes(childBytes),
        nodeCount: childPayload.graph.nodes.length,
        edgeCount: childPayload.graph.edges.length,
        parentRel,
        oldParentHash,
        nextParentHash,
        parentNeedsUpdate,
        workspaceId: scope.id,
      }
    }, lockOpts), lockOpts)

    if (committed.parentNeedsUpdate) {
      recordObservedHash(committed.parentRel, committed.nextParentHash, committed.workspaceId)
      await options?.onWrite?.({
        filePath: committed.parentRel,
        sha256: committed.nextParentHash,
        workspaceId: committed.workspaceId,
        previousSha256: committed.oldParentHash,
        updatedAt: Date.now(),
      })
    }
    recordObservedHash(committed.childRel, committed.childSha, committed.workspaceId)
    await options?.onWrite?.({
      filePath: committed.childRel,
      sha256: committed.childSha,
      workspaceId: committed.workspaceId,
      linkedParentPath: committed.parentRel,
      ...(expectedHash === undefined ? {} : { previousSha256: expectedHash }),
      ...(typeof openInCanvas === 'boolean' ? { openInCanvas } : {}),
      updatedAt: Date.now(),
    })
    return committed
  }
  const MAX_GRAPH_READ_INLINE_BYTES = 128 * 1024
  const summarizeLargeGraph = (rawText: string, byteLength: number): string => {
    try {
      const parsed: unknown = JSON.parse(rawText)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return rawText.slice(0, MAX_GRAPH_READ_INLINE_BYTES)
      }
      const doc = parsed as Record<string, unknown>
      const rawNodes: unknown[] = Array.isArray(doc['nodes']) ? (doc['nodes'] as unknown[]) : []
      const rawEdges: unknown[] = Array.isArray(doc['edges']) ? (doc['edges'] as unknown[]) : []
      const nodes = rawNodes.slice(0, 200).map((item): unknown => {
        if (typeof item !== 'object' || item === null) return item
        const n = item as Record<string, unknown>
        return {
          id: n['id'],
          label: n['label'],
          ...(n['kind'] === undefined ? {} : { kind: n['kind'] }),
          ...(n['parentId'] === undefined ? {} : { parentId: n['parentId'] }),
          ...(n['childGraph'] === undefined ? {} : { childGraph: n['childGraph'] }),
        }
      })
      const edges = rawEdges.slice(0, 300).map((item): unknown => {
        if (typeof item !== 'object' || item === null) return item
        const e = item as Record<string, unknown>
        return {
          id: e['id'],
          source: e['source'],
          target: e['target'],
          ...(e['label'] === undefined ? {} : { label: e['label'] }),
        }
      })
      return JSON.stringify({
        summaryOnly: true,
        truncated: byteLength > MAX_GRAPH_READ_INLINE_BYTES || rawNodes.length > nodes.length || rawEdges.length > edges.length,
        originalBytes: byteLength,
        format: doc['format'],
        version: doc['version'],
        ...(doc['name'] === undefined ? {} : { name: doc['name'] }),
        ...(doc['graphType'] === undefined ? {} : { graphType: doc['graphType'] }),
        totalNodes: rawNodes.length,
        totalEdges: rawEdges.length,
        nodes,
        edges,
        hint: '图文件较大，已返回结构索引（含准确全文件 hash）；请使用 avenlo_graph_patch 增量修改，或用 avenlo_graph_read_material 按 node_id 读取节点详情。',
      })
    } catch {
      return rawText.slice(0, MAX_GRAPH_READ_INLINE_BYTES)
    }
  }
  const definitions = [
    defineTool({
      name: 'avenlo_graph_read',
      description: '读取当前会话工作目录内已通过校验的 .graph.json / .json 图文件原文，返回文件字节的 SHA-256 hash（供 avenlo_graph_write 或 avenlo_graph_patch 作 expected_hash）。文件超过 128 KiB 或指定 summary_only 时返回结构索引以免撑爆上下文；文件大小上限 2 MiB。',
      parameters: {
        path: { type: 'string', required: true, description: '图文件路径，相对会话工作目录或该目录内的绝对路径。' },
        summary_only: { type: 'boolean', description: '可选。设为 true 时仅返回节点/连线结构索引与精确 hash，节省上下文。' },
      }, output: readOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 15_000,
      async execute(args, execCtx: { readonly signal?: AbortSignal } = {}) {
        assertGraphFileExtension(args.path)
        const directory = cwdOfAgent(agent)
        const edit = await options?.currentPreparedEdit?.(execCtx.signal)
        const loaded = await readValidatedWorkspaceGraph(directory, args.path, {
          currentCwd: () => cwdOfAgent(agent), verifyTarget: (path, scope) => {
            if (edit === undefined) verifyCurrentBinding(path, scope)
            else verifyPreparedEdit(edit, path, scope)
          },
          ...(execCtx.signal === undefined ? {} : { signal: execCtx.signal }),
        })
        if (edit !== undefined) {
          const expectedEditSha = resolvePreparedEditHash(edit, loaded.filePath)
          if (expectedEditSha === undefined || loaded.sha256 !== expectedEditSha) {
            throw new Error('graph: 原图版本已变化，请重新发起修改。')
          }
        }
        recordObservedHash(loaded.filePath, loaded.sha256, loaded.workspaceId)
        const byteLength = Buffer.byteLength(loaded.text, 'utf8')
        const resultText = args.summary_only === true || byteLength > MAX_GRAPH_READ_INLINE_BYTES
          ? summarizeLargeGraph(loaded.text, byteLength)
          : loaded.text
        return { result: resultText, hash: loaded.sha256 }
      },
    }),
    defineTool({
      name: GRAPH_WRITE_TOOL,
      description: [
        '写入当前工作目录可编辑 Avenlo 图（画图优先用本工具或 avenlo_graph_patch，禁退回 Mermaid/SVG）。',
        '新建路径须语义化（如 .avenlo/graphs/<topic>.graph.json）并设简洁顶层 name，禁 session-<uuid>；改现有图取 avenlo-graph-selection.graph.filePath（选区只决定修改范围，没有选中项仍修改同一文件；dirty: true 先处理）。',
        `格式：JSON 含 format:"avenlo-graph"、version:1、nodes、edges；可选 graphType(${GRAPH_TYPES.join('/')})、parentGraph、parentNodeId。`,
        '分层下钻：复杂系统先画第 1 层总览（3–5 frame、6–15 节点）并提示可点开子图；展开节点时同传 path+parent_path+parent_node_id+open_in_canvas:true 原子挂载 childGraph；同轮预建子图且留在总图传 open_in_canvas:false。',
        '排版：分层图（kind:"frame"+parentId）与有边无框图推荐统一省略 x/y（或全 0）自动分层防重叠；显式坐标（卡 340×150px）须水平步进>=420px、垂直>=220px、frame 内边距左右/底>=44px、顶>=76px，禁重叠压边。',
        `字段：frame 用中文序标配 color(${FRAME_COLORS.join('/')})；节点 label<=14 字、description 1–2 句、shape(${NODE_SHAPES.join('/')})；分组/素材 kind(${NODE_KINDS.join('/')})（普通省略），可选 certainty(${NODE_CERTAINTIES.join('/')})、collapsed、childGraph、sources(kind:${GRAPH_SOURCE_KINDS.join('/')}, label, path+line/page 或 http(s) href)。`,
        `连线：唯一 id+source/target，顺主轴少交叉，edgeKind(${EDGE_KINDS.join('/')})，label 2–8 字（常规可省）。`,
        '安全：覆盖前先 avenlo_graph_read 取 hash 传 expected_hash（冲突先读合并），省略仅限新建；读写上限 2 MiB。',
      ].join(' '),
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: '图文件路径，相对会话工作目录（推荐 .avenlo/graphs/<readable-topic>.graph.json，严禁 session-<uuid>）。',
        },
        json: {
          type: 'string',
          required: true,
          description: '完整图 JSON。推荐省略全部节点 x/y 触发自动排版；显式坐标须水平>=420px、垂直>=220px。',
        },
        expected_hash: {
          type: 'string',
          description: '新建省略；覆盖传 avenlo_graph_read 返回的 64 位小写 SHA-256。',
        },
        parent_path: {
          type: 'string',
          description: '可选。关联子图时传父图相对路径（须与 parent_node_id 同传），原子回写父节点 childGraph。',
        },
        parent_node_id: {
          type: 'string',
          description: '可选。父图中挂载该子图的节点或 frame id（须与 parent_path 同传）。',
        },
        open_in_canvas: {
          type: 'boolean',
          description: '可选。写子图时是否切画布：展开节点传 true，后台预建保留总图传 false。',
        },
      }, output: writeOutput,
      timeoutMs: 30_000,
      async execute(args, execCtx: { readonly signal?: AbortSignal } = {}) {
        const hasParentPath = args.parent_path !== undefined
        const hasParentNodeId = args.parent_node_id !== undefined
        if (hasParentPath !== hasParentNodeId) {
          throw new Error('graph: parent_path 与 parent_node_id 必须同时提供。')
        }
        assertGraphWriteAllowedBySandbox(agent)
        const directory = cwdOfAgent(agent)
        const edit = await options?.currentPreparedEdit?.(execCtx.signal)
        if (args.parent_path !== undefined && args.parent_node_id !== undefined) {
          const linked = await commitLinkedChildGraphWrite(
            directory,
            args.path,
            args.parent_path,
            args.parent_node_id,
            args.json,
            args.expected_hash,
            edit,
            execCtx.signal,
            args.open_in_canvas,
          )
          return {
            result: [
              `已写入子图 ${linked.nodeCount} 个节点、${linked.edgeCount} 条边到 ${linked.childRel}，`,
              `并关联到父图 ${linked.parentRel} 的节点 "${args.parent_node_id.trim()}"`,
            ].join(''),
          }
        }
        const written = await commitGraphWrite(
          directory,
          args.path,
          args.json,
          args.expected_hash,
          edit,
          execCtx.signal,
          args.open_in_canvas,
        )
        return { result: `已写入 ${written.nodeCount} 个节点、${written.edgeCount} 条边到 ${written.filePath}` }
      },
    }),
    defineTool({
      name: GRAPH_PATCH_TOOL,
      description: [
        '对已有 .graph.json / .json 图文件执行结构化增量补丁（每次 1 至 100 步），保留未涉及的节点、坐标、附件与扩展字段（禁退回 Mermaid/SVG）。',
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
            additionalProperties: false,
            properties: {
              op: {
                type: 'string',
                required: true,
                enum: ['add_node', 'update_node', 'remove_node', 'add_edge', 'update_edge', 'remove_edge', 'set_meta'] as const,
                description: '补丁操作类型。',
              },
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
        assertGraphWriteAllowedBySandbox(agent)
        assertGraphFileExtension(args.path)
        const directory = cwdOfAgent(agent)
        const edit = await options?.currentPreparedEdit?.(execCtx.signal)
        const loaded = await readValidatedWorkspaceGraph(directory, args.path, {
          currentCwd: () => cwdOfAgent(agent),
          verifyTarget: (filePath, scope) => { verifyWriteScope(edit, filePath, scope, args.expected_hash) },
        })
        if (loaded.sha256 !== args.expected_hash) {
          throw new Error(
            `expected_hash 校验失败：图文件自读取后已被修改（当前 hash ${loaded.sha256}），请重新调用 avenlo_graph_read：${loaded.filePath}`,
          )
        }
        const patched = applyGraphPatch(loaded.text, args.ops, { skipInitialValidation: true })
        const written = await commitGraphWrite(
          directory,
          args.path,
          patched.text,
          args.expected_hash,
          edit,
          execCtx.signal,
          undefined,
          { graph: patched.graph, text: patched.text },
        )
        const pruned = patched.prunedEdgeCount > 0 ? `，清理 ${patched.prunedEdgeCount} 条关联边` : ''
        return {
          result: `已应用 ${patched.appliedCount} 步补丁到 ${written.filePath}${pruned}（现含 ${written.nodeCount} 节点、${written.edgeCount} 边）`,
          hash: written.sha256,
        }
      },
    }),
    defineTool({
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
        assertGraphFileExtension(args.path)
        const directory = cwdOfAgent(agent)
        const edit = await options?.currentPreparedEdit?.(execCtx.signal)
        const loaded = await readValidatedWorkspaceGraph(directory, args.path, {
          currentCwd: () => cwdOfAgent(agent),
          verifyTarget: (filePath, scope) => {
            if (edit === undefined) verifyCurrentBinding(filePath, scope)
            else verifyPreparedEdit(edit, filePath, scope)
          },
          ...(execCtx.signal === undefined ? {} : { signal: execCtx.signal }),
        })
        const scope = await captureGraphWorkspace(directory)
        if (loaded.workspaceId !== undefined && loaded.workspaceId !== scope.id) throw workspaceChanged()
        await assertLiveWorkspace(scope, () => cwdOfAgent(agent))
        const summary = await readNodeMaterialPayload(
          agent,
          scope,
          loaded,
          args.node_id,
          execCtx.signal,
          options?.resolveRootSessionId,
        )
        return { result: JSON.stringify(summary, null, 2) }
      },
    }),
  ]
  const deferral = agent.ctx.get('avenloToolDeferral')
  const disposers = definitions.map(definition => typeof deferral?.registerAgentTool === 'function'
    ? deferral.registerAgentTool(agent, definition, {
      category: 'graph',
      keywords: ['画图', '图工作台', '架构图', '流程图', '知识图谱', '节点', '补丁', 'graph', 'diagram', 'canvas', 'patch'],
    })
    : agent.ctx.tools.register(definition))
  return () => { for (const dispose of disposers) dispose() }
}
