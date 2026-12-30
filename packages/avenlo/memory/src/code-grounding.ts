/**
 * 零 LLM、确定性代码锚定记忆提取与本地文件系统活性检测。
 * 严格遵循单向无环依赖：不导入 `store.ts`。
 */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { lstat as lstatAsync, realpath as realpathAsync, stat as statAsync } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { touchLruMap } from './internal-helpers.ts'
import type { MemoryDomain, MemoryKind, MemoryRecord } from './types.ts'

const MAX_ANCHORED_PATHS = 16
const MAX_ANCHORED_PATH_BYTES = 256
const DEFAULT_MAX_LIVENESS_ENTRIES = 1024
/** 默认代码活性缓存有效期（30 秒）；结合父目录 `mtimeMs` 与 25ms NTFS 合并窗口校验确保实时漂移失效。 */
export const DEFAULT_LIVENESS_TTL_MS = 30_000
const DEFAULT_ASYNC_REFRESH_MAX_PATHS = 64
const NTFS_MTIME_COALESCE_WINDOW_MS = 25

const INVALID_WORKSPACE_PATH_ERROR = 'memory: invalid workspace-relative path (path traversal rejected)'

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//iu
const HTTP_URL_SCHEME_RE = /^https?:\/\//iu
const GLOB_META_RE = /[*?[\]{}]/u
const WINDOWS_DRIVE_ABS_RE = /^[a-z]:[\\/]/iu
const WINDOWS_DRIVE_REL_RE = /^[a-z]:(?![\\/])/iu
const WINDOWS_NT_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[.?][\\/]|[\\/]\?\?[\\/])/u
const PERCENT_HEX_RE = /%([0-9a-f]{2})/giu

const RELATIVE_PATH_IN_TEXT_RE = new RegExp(
  String.raw`(?:^|[\s"'` + '`' + String.raw`(（\[【「『《、：；:,])((?:\.[\\/])?(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})(?=$|[\s"'` + '`' + String.raw`)）\]】」』》，。；;:,、])`,
  'gu',
)

const ABSOLUTE_PATH_IN_TEXT_RE = new RegExp(
  String.raw`(?:^|[\s"'` + '`' + String.raw`(（\[【「『《、：；:,])((?:[A-Za-z]:[\\/][^\s"'` + '`' + String.raw`)）\]】」』》，。；;、]+|\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12}))(?=$|[\s"'` + '`' + String.raw`)）\]】」』》，。；;:,、])`,
  'gu',
)

const MANIFEST_FILENAME_RE = new RegExp(
  String.raw`(?:^|[\s"'` + '`' + String.raw`(（\[【「『《、：；:,])(Cargo\.toml|package\.json|tsconfig\.json|pyproject\.toml|requirements\.txt|go\.mod|CMakeLists\.txt|Makefile|pom\.xml|build\.gradle|Dockerfile|\.oxlintrc\.json|vitest\.config\.ts)(?=$|[\s"'` + '`' + String.raw`)）\]】」』》，。；;:,、])`,
  'gu',
)

const TEXT_EXTRACT_KINDS = new Set<MemoryKind>(['pitfall', 'convention', 'decision', 'reference'])

/** 工作区相对路径规范化与越界拦截结果。 */
export type SafeRelativePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'empty' | 'traversal' | 'outside-workspace' | 'invalid-chars' | 'glob-pattern' }

/** 待校验的工作区路径元数据集合。 */
export interface WorkspaceMetadataPathsInput {
  readonly anchoredPaths?: readonly string[] | undefined
  readonly globs?: readonly string[] | undefined
  readonly artifactRef?: string | undefined
}

/** 从记忆文本与结构化元数据提取工作区锚定路径的输入参数。 */
export interface ExtractAnchoredWorkspacePathsInput extends WorkspaceMetadataPathsInput {
  readonly text: string
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly workspaceRoot?: string | undefined
}

/** 单条记忆代码锚定活性检查状态。 */
export type CodeLivenessStatus =
  | { readonly state: 'no-workspace-root' }
  | { readonly state: 'unanchored' }
  | { readonly state: 'live'; readonly livePaths: readonly string[]; readonly missingPaths: readonly string[] }
  | { readonly state: 'drifted'; readonly missingPaths: readonly string[] }

/** {@link MemoryCodeLivenessChecker} 构造配置项。 */
export interface MemoryCodeLivenessCheckerOptions {
  readonly maxEntries?: number | undefined
  readonly ttlMs?: number | undefined
}

/** 单次活性检查的可选控制参数。 */
export interface CheckCodeLivenessOptions { readonly forceFresh?: boolean | undefined }

/** `refreshLivenessAsync` 异步预热与刷新工作区代码活性缓存的配置项。 */
export interface RefreshCodeLivenessOptions {
  readonly signal?: AbortSignal | undefined
  readonly maxPaths?: number | undefined
  readonly nowMs?: number | undefined
}

/** `refreshLivenessAsync` 异步刷新统计结果。 */
export interface RefreshCodeLivenessResult {
  readonly checkedPaths: number
  readonly livePaths: number
  readonly driftedPaths: number
  readonly aborted: boolean
}

interface LivenessCacheEntry {
  readonly exists: boolean
  readonly isSymlink: boolean
  readonly checkedAtMs: number
  readonly parentDir: string
  readonly parentMtimeMs: number
  readonly resolvedTarget: string
  settledOutsideCoalesce: boolean
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasDangerousPercentEncoding(value: string): boolean {
  if (!value.includes('%')) return false
  PERCENT_HEX_RE.lastIndex = 0
  if (!PERCENT_HEX_RE.test(value)) return false
  let current = value
  for (let round = 0; round < 4; round += 1) {
    PERCENT_HEX_RE.lastIndex = 0
    const next = current.replaceAll(PERCENT_HEX_RE, (_full, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    if (next === current) break
    for (let i = 0; i < next.length; i += 1) {
      const ch = next.charAt(i)
      const code = next.charCodeAt(i)
      if (ch === '.' || ch === '/' || ch === '\\' || code <= 0x1f || code === 0x7f) {
        return true
      }
    }
    current = next
  }
  return false
}

function isCleanNormalizedRelativePath(rawPath: string): boolean {
  const len = rawPath.length
  if (len === 0) return false
  const first = rawPath.charCodeAt(0)
  const last = rawPath.charCodeAt(len - 1)
  if (first <= 0x20 || first >= 0x7f || first === 0x2f || last <= 0x20 || last >= 0x7f || last === 0x2f) return false

  let segmentStart = 0
  for (let i = 0; i < len; i += 1) {
    const code = rawPath.charCodeAt(i)
    if (
      code <= 0x1f || code === 0x7f || code === 0x25 || code === 0x5c || code === 0x3a
      || code === 0x2a || code === 0x3f || code === 0x5b || code === 0x5d || code === 0x7b || code === 0x7d
    ) return false
    if (code === 0x2f) {
      const segLen = i - segmentStart
      if (segLen === 0) return false
      if (segLen === 1 && rawPath.charCodeAt(segmentStart) === 0x2e) return false
      if (segLen === 2 && rawPath.charCodeAt(segmentStart) === 0x2e && rawPath.charCodeAt(segmentStart + 1) === 0x2e) return false
      segmentStart = i + 1
    }
  }
  const tailLen = len - segmentStart
  if (tailLen === 0 || (tailLen === 1 && rawPath.charCodeAt(segmentStart) === 0x2e)) return false
  return !(tailLen === 2 && rawPath.charCodeAt(segmentStart) === 0x2e && rawPath.charCodeAt(segmentStart + 1) === 0x2e)
}

function isStrictlyInsideResolvedRoot(resolvedRoot: string, resolvedTarget: string): string | undefined {
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const posixRel = rel.replaceAll('\\', '/')
  if (posixRel.split('/').includes('..')) return undefined
  return posixRel
}

/**
 * 规范化并严格校验工作区相对路径，拦截空串、控制字符、URL、通配符、父级目录穿越与工作区外绝对路径。
 * 当提供 `workspaceRoot` 且输入为严格位于该工作区内部的绝对路径时，自动折算为 POSIX 相对路径。
 *
 * @param rawPath - 待校验的原始路径文本。
 * @param workspaceRoot - 可选工作区根目录绝对路径。
 * @returns 带拒绝原因分类的 {@link SafeRelativePathResult}。
 */
export function normalizeWorkspaceRelativePath(rawPath: string, workspaceRoot?: string): SafeRelativePathResult {
  if (isCleanNormalizedRelativePath(rawPath)) {
    return { ok: true, path: rawPath }
  }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return { ok: false, reason: 'empty' }
  if (hasControlChars(trimmed) || URL_SCHEME_RE.test(trimmed) || hasDangerousPercentEncoding(trimmed)) {
    return { ok: false, reason: 'invalid-chars' }
  }
  if (WINDOWS_NT_DEVICE_PREFIX_RE.test(trimmed)) {
    return { ok: false, reason: 'outside-workspace' }
  }
  if (GLOB_META_RE.test(trimmed)) {
    return { ok: false, reason: 'glob-pattern' }
  }

  const slashNorm = trimmed.replaceAll('\\', '/')
  if (WINDOWS_DRIVE_REL_RE.test(slashNorm)) {
    return { ok: false, reason: 'outside-workspace' }
  }
  const rawSegments = slashNorm.split('/')
  if (rawSegments.includes('..')) {
    return { ok: false, reason: 'traversal' }
  }

  const isRooted = slashNorm.startsWith('/') || WINDOWS_DRIVE_ABS_RE.test(slashNorm)
  if (isRooted) {
    if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) {
      return { ok: false, reason: 'outside-workspace' }
    }
    const resolvedRoot = resolve(workspaceRoot)
    const resolvedTarget = resolve(trimmed)
    const posixRel = isStrictlyInsideResolvedRoot(resolvedRoot, resolvedTarget)
    if (posixRel === undefined) {
      return { ok: false, reason: 'outside-workspace' }
    }
    const cleanSegments = posixRel.split('/').filter(segment => segment.length > 0 && segment !== '.')
    if (cleanSegments.length === 0) return { ok: false, reason: 'empty' }
    return { ok: true, path: cleanSegments.join('/') }
  }

  const collapsed = slashNorm.replaceAll(/\/+/gu, '/')
  const segments = collapsed.split('/').filter(segment => segment.length > 0 && segment !== '.')
  if (segments.length === 0) return { ok: false, reason: 'empty' }
  if (segments.includes('..')) return { ok: false, reason: 'traversal' }

  const normalized = segments.join('/')
  return { ok: true, path: normalized }
}

function assertSafeGlobPattern(rawGlob: string, workspaceRoot?: string): void {
  const trimmed = rawGlob.trim()
  if (
    trimmed.length === 0
    || hasControlChars(trimmed)
    || URL_SCHEME_RE.test(trimmed)
    || hasDangerousPercentEncoding(trimmed)
    || WINDOWS_NT_DEVICE_PREFIX_RE.test(trimmed)
  ) {
    throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  }
  const slashNorm = trimmed.replaceAll('\\', '/')
  if (WINDOWS_DRIVE_REL_RE.test(slashNorm)) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  if (slashNorm.split('/').includes('..')) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  const isRooted = slashNorm.startsWith('/') || WINDOWS_DRIVE_ABS_RE.test(slashNorm)
  if (isRooted) {
    if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
    const sanitized = slashNorm.replaceAll(/[*?[\]{}]/gu, '_')
    const resolvedRoot = resolve(workspaceRoot)
    const resolvedTarget = resolve(sanitized)
    if (isStrictlyInsideResolvedRoot(resolvedRoot, resolvedTarget) === undefined) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  }
}

/**
 * 校验写入或更正记忆时附带的 `anchoredPaths`、`globs` 与 `artifactRef` 路径安全性，
 * 拒绝任何路径穿越或逃逸出工作区根目录的引用；HTTP(S) 外部资料链接允许通过，而 `file://` 等本地协议会被拒绝。
 *
 * @param input - 待校验的工作区路径元数据。
 * @param workspaceRoot - 可选工作区根目录绝对路径。
 */
export function assertSafeWorkspaceMetadataPaths(
  input: WorkspaceMetadataPathsInput,
  workspaceRoot?: string,
): void {
  for (const anchored of input.anchoredPaths ?? []) {
    const res = normalizeWorkspaceRelativePath(anchored, workspaceRoot)
    if (!res.ok) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  }
  for (const glob of input.globs ?? []) {
    assertSafeGlobPattern(glob, workspaceRoot)
  }
  if (input.artifactRef !== undefined) {
    const trimmed = input.artifactRef.trim()
    if (trimmed.length === 0 || hasControlChars(trimmed)) {
      throw new Error(INVALID_WORKSPACE_PATH_ERROR)
    }
    if (HTTP_URL_SCHEME_RE.test(trimmed)) return
    if (URL_SCHEME_RE.test(trimmed)) {
      throw new Error(INVALID_WORKSPACE_PATH_ERROR)
    }
    const res = normalizeWorkspaceRelativePath(trimmed, workspaceRoot)
    if (!res.ok) throw new Error(INVALID_WORKSPACE_PATH_ERROR)
  }
}

function appendBoundedUniquePath(
  candidate: string,
  workspaceRoot: string | undefined,
  seen: Set<string>,
  out: string[],
): void {
  if (out.length >= MAX_ANCHORED_PATHS) return
  const res = normalizeWorkspaceRelativePath(candidate, workspaceRoot)
  if (!res.ok) return
  if (Buffer.byteLength(res.path, 'utf8') > MAX_ANCHORED_PATH_BYTES) return
  if (seen.has(res.path)) return
  seen.add(res.path)
  out.push(res.path)
}

/**
 * 在写入/提案阶段先校验显式路径元数据安全性，再按有效领域与类型从正文确定性提取工作区相对路径与清单文件名。
 * 对不安全或越界路径自动忽略（显式元数据违规时直接抛出），并去重截断至最多 16 项、单项不超过 256 UTF-8 字节。
 *
 * @param input - 记忆正文、显式路径元数据、有效域/类型及可选工作区根目录。
 * @returns 规范化且去重有界的工作区相对路径列表。
 */
export function extractAnchoredWorkspacePaths(input: ExtractAnchoredWorkspacePathsInput): readonly string[] {
  assertSafeWorkspaceMetadataPaths(
    {
      anchoredPaths: input.anchoredPaths,
      globs: input.globs,
      artifactRef: input.artifactRef,
    },
    input.workspaceRoot,
  )

  const seen = new Set<string>()
  const out: string[] = []
  for (const explicit of input.anchoredPaths ?? []) {
    appendBoundedUniquePath(explicit, input.workspaceRoot, seen, out)
  }

  const shouldExtractText = input.domain === 'project'
    || (input.domain === undefined && input.kind === undefined)
    || (input.kind !== undefined && TEXT_EXTRACT_KINDS.has(input.kind))
  if (!shouldExtractText || out.length >= MAX_ANCHORED_PATHS) {
    return out
  }

  const normalizedText = input.text.normalize('NFKC')
  for (const match of normalizedText.matchAll(RELATIVE_PATH_IN_TEXT_RE)) {
    const candidate = match[1]
    if (candidate !== undefined) {
      appendBoundedUniquePath(candidate, input.workspaceRoot, seen, out)
      if (out.length >= MAX_ANCHORED_PATHS) return out
    }
  }
  if (input.workspaceRoot !== undefined && input.workspaceRoot.trim().length > 0) {
    for (const match of normalizedText.matchAll(ABSOLUTE_PATH_IN_TEXT_RE)) {
      const candidate = match[1]
      if (candidate !== undefined) {
        appendBoundedUniquePath(candidate, input.workspaceRoot, seen, out)
        if (out.length >= MAX_ANCHORED_PATHS) return out
      }
    }
  }
  for (const match of normalizedText.matchAll(MANIFEST_FILENAME_RE)) {
    const candidate = match[1]
    if (candidate !== undefined) {
      appendBoundedUniquePath(candidate, input.workspaceRoot, seen, out)
      if (out.length >= MAX_ANCHORED_PATHS) return out
    }
  }
  return out
}

interface ConcretePathsCacheEntry {
  readonly wsRootKey: string
  readonly anchoredRef: readonly string[] | undefined
  readonly anchoredLen: number
  readonly globsRef: readonly string[] | undefined
  readonly globsLen: number
  readonly artifactRef: string | undefined
  readonly paths: readonly string[]
}

const concretePathsByRecord = new WeakMap<object, ConcretePathsCacheEntry>()

function collectConcreteAnchoredPathsCached(
  record: Pick<MemoryRecord, 'anchoredPaths' | 'globs' | 'artifactRef'>,
  workspaceRoot?: string,
): readonly string[] {
  const wsRootKey = workspaceRoot ?? ''
  const anchoredRef = record.anchoredPaths
  const anchoredLen = anchoredRef?.length ?? 0
  const globsRef = record.globs
  const globsLen = globsRef?.length ?? 0
  const artifactRef = record.artifactRef
  const cached = concretePathsByRecord.get(record)
  if (
    cached !== undefined && cached.wsRootKey === wsRootKey && cached.anchoredRef === anchoredRef
    && cached.anchoredLen === anchoredLen && cached.globsRef === globsRef
    && cached.globsLen === globsLen && cached.artifactRef === artifactRef
  ) {
    return cached.paths
  }
  const paths = collectConcreteAnchoredPaths(record, workspaceRoot)
  concretePathsByRecord.set(record, { wsRootKey, anchoredRef, anchoredLen, globsRef, globsLen, artifactRef, paths })
  return paths
}

/** 收集单条记忆记录中可参与磁盘活性核验的全部具体工作区相对路径（合并 `anchoredPaths`、非通配 `globs` 与非 URL `artifactRef`）。 */
export function collectConcreteAnchoredPaths(
  record: Pick<MemoryRecord, 'anchoredPaths' | 'globs' | 'artifactRef'>,
  workspaceRoot?: string,
): readonly string[] {
  if (
    (record.anchoredPaths === undefined || record.anchoredPaths.length === 0)
    && (record.globs === undefined || record.globs.length === 0)
    && record.artifactRef === undefined
  ) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const anchored of record.anchoredPaths ?? []) appendBoundedUniquePath(anchored, workspaceRoot, seen, out)
  for (const glob of record.globs ?? []) appendBoundedUniquePath(glob, workspaceRoot, seen, out)
  if (record.artifactRef !== undefined) {
    const trimmed = record.artifactRef.trim()
    if (trimmed.length > 0 && !URL_SCHEME_RE.test(trimmed)) appendBoundedUniquePath(trimmed, workspaceRoot, seen, out)
  }
  return out
}

const EMPTY_PATHS: readonly string[] = Object.freeze([])

function readDirMtimeMs(dir: string, dirMtimeMemo: Map<string, number>): number {
  const cached = dirMtimeMemo.get(dir)
  if (cached !== undefined) return cached
  const stat = statSync(dir, { throwIfNoEntry: false })
  const mtimeMs = stat?.isDirectory() === true ? stat.mtimeMs : -1
  dirMtimeMemo.set(dir, mtimeMs)
  return mtimeMs
}

function readDirMtimeMsUncached(dir: string): number {
  const stat = statSync(dir, { throwIfNoEntry: false })
  return stat?.isDirectory() === true ? stat.mtimeMs : -1
}

function classifyInsideRoot(
  realRoot: string,
  realTarget: string,
  relPath: string,
  directSymlink: boolean,
): { readonly inside: boolean; readonly isSymlink: boolean } {
  const realRel = isStrictlyInsideResolvedRoot(realRoot, realTarget)
  if (realRel === undefined) return { inside: false, isSymlink: true }
  if (directSymlink) return { inside: true, isSymlink: true }
  const matches = process.platform === 'win32'
    ? realRel.toLowerCase() === relPath.toLowerCase() : realRel === relPath
  return { inside: true, isSymlink: !matches }
}

const EXPECTED_FS_PROBE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL', 'EBADF'])

function isExpectedFsProbeError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' && EXPECTED_FS_PROBE_CODES.has(error.code)
}

function inspectTargetInsideRoot(
  resolvedTarget: string,
  relPath: string,
  getRealRoot: () => string | undefined,
): { readonly exists: boolean; readonly isSymlink: boolean } {
  const lstat = lstatSync(resolvedTarget, { throwIfNoEntry: false })
  if (lstat === undefined) return { exists: false, isSymlink: false }
  const directSymlink = lstat.isSymbolicLink()
  const realRoot = getRealRoot()
  if (realRoot === undefined) return { exists: false, isSymlink: directSymlink }
  let realTarget: string
  try {
    realTarget = realpathSync(resolvedTarget)
  } catch (error: unknown) {
    if (!isExpectedFsProbeError(error)) throw error
    return { exists: false, isSymlink: true }
  }
  const checked = classifyInsideRoot(realRoot, realTarget, relPath, directSymlink)
  if (!checked.inside) return { exists: false, isSymlink: true }
  if (directSymlink) {
    const targetStat = statSync(resolvedTarget, { throwIfNoEntry: false })
    return { exists: targetStat !== undefined && (targetStat.isFile() || targetStat.isDirectory()), isSymlink: true }
  }
  return { exists: lstat.isFile() || lstat.isDirectory(), isSymlink: checked.isSymlink }
}

async function readDirMtimeMsAsync(dir: string, dirMtimeMemo: Map<string, number>): Promise<number> {
  const cached = dirMtimeMemo.get(dir)
  if (cached !== undefined) return cached
  try {
    const stat = await statAsync(dir)
    const mtimeMs = stat.isDirectory() ? stat.mtimeMs : -1
    dirMtimeMemo.set(dir, mtimeMs)
    return mtimeMs
  } catch (error: unknown) {
    if (!isExpectedFsProbeError(error)) throw error
    dirMtimeMemo.set(dir, -1)
    return -1
  }
}

async function inspectTargetInsideRootAsync(
  resolvedTarget: string,
  relPath: string,
  getRealRoot: () => Promise<string | undefined>,
): Promise<{ readonly exists: boolean; readonly isSymlink: boolean }> {
  let lstat: Awaited<ReturnType<typeof lstatAsync>>
  try {
    lstat = await lstatAsync(resolvedTarget)
  } catch (error: unknown) {
    if (!isExpectedFsProbeError(error)) throw error
    return { exists: false, isSymlink: false }
  }
  const directSymlink = lstat.isSymbolicLink()
  const realRoot = await getRealRoot()
  if (realRoot === undefined) return { exists: false, isSymlink: directSymlink }
  let realTarget: string
  try {
    realTarget = await realpathAsync(resolvedTarget)
  } catch (error: unknown) {
    if (!isExpectedFsProbeError(error)) throw error
    return { exists: false, isSymlink: true }
  }
  const checked = classifyInsideRoot(realRoot, realTarget, relPath, directSymlink)
  if (!checked.inside) return { exists: false, isSymlink: true }
  if (directSymlink) {
    try {
      const s = await statAsync(resolvedTarget)
      return { exists: s.isFile() || s.isDirectory(), isSymlink: true }
    } catch (error: unknown) {
      if (!isExpectedFsProbeError(error)) throw error
      return { exists: false, isSymlink: true }
    }
  }
  return { exists: lstat.isFile() || lstat.isDirectory(), isSymlink: checked.isSymlink }
}

/**
 * 有界（默认 1024 项）本地文件系统活性校验器：基于 TTL、父目录 `mtimeMs` 单次 `statSync` 去重失效、
 * `realpathSync` 符号链接越界拦截与 L1 异步预热，在 `<2ms` 内判定工作区锚定记忆是否代码漂移。
 */
export class MemoryCodeLivenessChecker {
  private readonly maxEntries: number
  private readonly lruPromoteThreshold: number
  private readonly ttlMs: number
  private readonly cache = new Map<string, LivenessCacheEntry>()
  private readonly perRootCache = new Map<string, Map<string, LivenessCacheEntry>>()
  private readonly dirToKeys = new Map<string, Set<string>>()
  private readonly realRootCache = new Map<string, string | null>()
  private readonly resolvedRootCache = new Map<string, string>()
  private lastRawRoot: string | undefined
  private lastResolvedRoot: string | undefined
  private lastPerRootKey: string | undefined
  private lastPerRootMap: Map<string, LivenessCacheEntry> | undefined

  private resolveRootCached(workspaceRoot: string): string {
    if (workspaceRoot === this.lastRawRoot && this.lastResolvedRoot !== undefined) return this.lastResolvedRoot
    const cached = this.resolvedRootCache.get(workspaceRoot)
    const resolved = cached ?? resolve(workspaceRoot)
    if (cached === undefined || this.resolvedRootCache.size >= this.lruPromoteThreshold) {
      touchLruMap(this.resolvedRootCache, workspaceRoot, resolved, this.maxEntries)
    }
    this.lastRawRoot = workspaceRoot
    this.lastResolvedRoot = resolved
    return resolved
  }

  private getPerRootMap(resolvedRoot: string): Map<string, LivenessCacheEntry> | undefined {
    if (resolvedRoot === this.lastPerRootKey && this.lastPerRootMap !== undefined) return this.lastPerRootMap
    const map = this.perRootCache.get(resolvedRoot)
    if (map !== undefined) {
      this.lastPerRootKey = resolvedRoot
      this.lastPerRootMap = map
    }
    return map
  }

  private getRealRootCached(resolvedRoot: string): string | undefined {
    const fromMap = this.realRootCache.get(resolvedRoot)
    if (fromMap !== undefined) {
      if (this.realRootCache.size >= this.lruPromoteThreshold) touchLruMap(this.realRootCache, resolvedRoot, fromMap, this.maxEntries)
      return fromMap ?? undefined
    }
    try {
      const real = realpathSync(resolvedRoot)
      touchLruMap(this.realRootCache, resolvedRoot, real, this.maxEntries)
      return real
    } catch (error: unknown) {
      if (!isExpectedFsProbeError(error)) throw error
      touchLruMap(this.realRootCache, resolvedRoot, null, this.maxEntries)
      return undefined
    }
  }

  private async getRealRootCachedAsync(resolvedRoot: string): Promise<string | undefined> {
    const fromMap = this.realRootCache.get(resolvedRoot)
    if (fromMap !== undefined) {
      if (this.realRootCache.size >= this.lruPromoteThreshold) touchLruMap(this.realRootCache, resolvedRoot, fromMap, this.maxEntries)
      return fromMap ?? undefined
    }
    try {
      const real = await realpathAsync(resolvedRoot)
      touchLruMap(this.realRootCache, resolvedRoot, real, this.maxEntries)
      return real
    } catch (error: unknown) {
      if (!isExpectedFsProbeError(error)) throw error
      touchLruMap(this.realRootCache, resolvedRoot, null, this.maxEntries)
      return undefined
    }
  }

  /**
   * 创建代码活性校验器实例。
   * @param options - 可选缓存容量与 TTL 配置。
   */
  constructor(options?: MemoryCodeLivenessCheckerOptions) {
    const rawMax = options?.maxEntries
    this.maxEntries = rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 1
      ? Math.floor(rawMax)
      : DEFAULT_MAX_LIVENESS_ENTRIES
    this.lruPromoteThreshold = Math.max(1, Math.floor(this.maxEntries * 0.75))
    const rawTtl = options?.ttlMs
    this.ttlMs = rawTtl !== undefined && Number.isFinite(rawTtl) && rawTtl >= 0
      ? rawTtl
      : DEFAULT_LIVENESS_TTL_MS
  }

  /**
   * 检查单条记忆在给定工作区根目录下的磁盘活性。
   * 未提供 `workspaceRoot` 返回 `no-workspace-root`；全局记忆或无具体锚定路径返回 `unanchored`；
   * 当且仅当全部具体锚定路径均不存在或发生符号链接越界时返回 `drifted`。
   *
   * @param record - 待核验的记忆记录摘要。
   * @param workspaceRoot - 当前绑定工作区的绝对路径（缺省时安全跳过）。
   * @param nowMs - 可选当前时间戳（毫秒），用于 TTL 判定。
   * @param dirMtimeMemo - 可选单次请求内共用的父目录 `mtimeMs` 去重缓存。
   * @param options - 可选控制项（如 `forceFresh: true` 强制实时探测）。
   * @returns 活性检查状态 {@link CodeLivenessStatus}。
   */
  checkRecord(
    record: Pick<MemoryRecord, 'scope' | 'anchoredPaths' | 'globs' | 'artifactRef'>,
    workspaceRoot?: string,
    nowMs = Date.now(),
    dirMtimeMemo?: Map<string, number>,
    options?: CheckCodeLivenessOptions,
  ): CodeLivenessStatus {
    if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) return { state: 'no-workspace-root' }
    if (record.scope.kind === 'global') return { state: 'unanchored' }
    const concretePaths = collectConcreteAnchoredPathsCached(record, workspaceRoot)
    if (concretePaths.length === 0) return { state: 'unanchored' }

    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
    const resolvedRoot = this.resolveRootCached(workspaceRoot)
    const rootMap = this.getPerRootMap(resolvedRoot)
    const forceFresh = options?.forceFresh === true

    if (concretePaths.length === 1) {
      const [relPath] = concretePaths
      if (relPath !== undefined) {
        const exists = this.checkPathExists(resolvedRoot, relPath, safeNowMs, dirMtimeMemo, rootMap, forceFresh)
        return exists
          ? { state: 'live', livePaths: concretePaths, missingPaths: EMPTY_PATHS }
          : { state: 'drifted', missingPaths: concretePaths }
      }
    }

    const memo = dirMtimeMemo ?? new Map<string, number>()
    const livePaths: string[] = []
    const missingPaths: string[] = []
    for (const relPath of concretePaths) {
      if (this.checkPathExists(resolvedRoot, relPath, safeNowMs, memo, rootMap, forceFresh)) {
        livePaths.push(relPath)
      } else {
        missingPaths.push(relPath)
      }
    }

    const isSourceCodePath = (relPath: string): boolean => /^(?:src|packages|apps|lib)\//u.test(relPath)
    if (
      missingPaths.length > 0
      && (livePaths.length === 0 || (missingPaths.some(isSourceCodePath) && !livePaths.some(isSourceCodePath)))
    ) {
      return { state: 'drifted', missingPaths }
    }
    return { state: 'live', livePaths, missingPaths }
  }

  /**
   * 异步预热或刷新给定记录集合对应的工作区代码活性缓存（纯 `node:fs/promises`，适用于 L1 空闲切片）。
   * @param records - 待刷新的记忆记录集合。
   * @param workspaceRoot - 工作区根目录绝对路径。
   * @param options - 可选取消信号、单次路径上限与当前时间戳。
   * @returns 异步探测结果统计 {@link RefreshCodeLivenessResult}。
   */
  async refreshLivenessAsync(
    records: readonly Pick<MemoryRecord, 'scope' | 'anchoredPaths' | 'globs' | 'artifactRef'>[],
    workspaceRoot: string,
    options?: RefreshCodeLivenessOptions,
  ): Promise<RefreshCodeLivenessResult> {
    if (workspaceRoot.trim().length === 0 || records.length === 0) {
      return { checkedPaths: 0, livePaths: 0, driftedPaths: 0, aborted: false }
    }
    const signal = options?.signal
    const isAborted = (): boolean => signal?.aborted === true
    if (isAborted()) return { checkedPaths: 0, livePaths: 0, driftedPaths: 0, aborted: true }
    const rawMax = options?.maxPaths
    const maxPaths = rawMax !== undefined && Number.isFinite(rawMax) && rawMax >= 0
      ? Math.floor(rawMax) : DEFAULT_ASYNC_REFRESH_MAX_PATHS
    if (maxPaths === 0) return { checkedPaths: 0, livePaths: 0, driftedPaths: 0, aborted: false }

    const resolvedRoot = this.resolveRootCached(workspaceRoot)
    const uniquePaths: string[] = []
    const seen = new Set<string>()
    for (const record of records) {
      if (record.scope.kind === 'global') continue
      for (const relPath of collectConcreteAnchoredPathsCached(record, workspaceRoot)) {
        if (!seen.has(relPath)) {
          seen.add(relPath)
          uniquePaths.push(relPath)
        }
        if (uniquePaths.length >= maxPaths) break
      }
      if (uniquePaths.length >= maxPaths) break
    }
    if (uniquePaths.length === 0) return { checkedPaths: 0, livePaths: 0, driftedPaths: 0, aborted: false }

    const safeNowMs = options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
    const dirMtimeMemo = new Map<string, number>()
    let checkedPaths = 0
    let livePaths = 0
    let driftedPaths = 0
    for (const relPath of uniquePaths) {
      if (isAborted()) return { checkedPaths, livePaths, driftedPaths, aborted: true }
      const resolvedTarget = resolve(resolvedRoot, relPath)
      const parentDir = dirname(resolvedTarget)
      const parentMtimeMs = await readDirMtimeMsAsync(parentDir, dirMtimeMemo)
      if (isAborted()) return { checkedPaths, livePaths, driftedPaths, aborted: true }
      const { exists, isSymlink } = await inspectTargetInsideRootAsync(
        resolvedTarget, relPath, () => this.getRealRootCachedAsync(resolvedRoot),
      )
      if (isAborted()) return { checkedPaths, livePaths, driftedPaths, aborted: true }
      this.storeEntry(`${resolvedRoot}\0${relPath}`, resolvedRoot, relPath, {
        exists, isSymlink, checkedAtMs: safeNowMs, parentDir, parentMtimeMs, resolvedTarget,
        settledOutsideCoalesce: !isSymlink && parentMtimeMs >= 0 && Math.abs(Date.now() - parentMtimeMs) >= NTFS_MTIME_COALESCE_WINDOW_MS,
      })
      checkedPaths += 1
      if (exists) livePaths += 1
      else driftedPaths += 1
    }
    return { checkedPaths, livePaths, driftedPaths, aborted: false }
  }

  /**
   * 主动失效指定工作区的活性缓存条目（`invalidate(workspaceRoot)` 的语义化别名）。
   * @param workspaceRoot - 待失效的工作区根目录绝对路径。
   */
  invalidateWorkspace(workspaceRoot: string): void { this.invalidate(workspaceRoot) }

  /**
   * 主动失效指定工作区（或全部工作区）的缓存条目。
   * @param workspaceRoot - 可选待失效的工作区根目录；缺省时清空全部缓存。
   */
  invalidate(workspaceRoot?: string): void {
    if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) {
      this.clear()
      return
    }
    const resolvedRoot = this.resolveRootCached(workspaceRoot)
    const prefix = `${resolvedRoot}\0`
    this.realRootCache.delete(resolvedRoot)
    this.resolvedRootCache.delete(workspaceRoot)
    this.perRootCache.delete(resolvedRoot)
    if (this.lastRawRoot === workspaceRoot || this.lastResolvedRoot === resolvedRoot) {
      this.lastRawRoot = undefined
      this.lastResolvedRoot = undefined
    }
    if (this.lastPerRootKey === resolvedRoot) {
      this.lastPerRootKey = undefined
      this.lastPerRootMap = undefined
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.deleteKey(key)
    }
  }

  /** 清空全部活性缓存与目录索引。 */
  clear(): void {
    this.cache.clear()
    this.perRootCache.clear()
    this.dirToKeys.clear()
    this.realRootCache.clear()
    this.resolvedRootCache.clear()
    this.lastRawRoot = undefined
    this.lastResolvedRoot = undefined
    this.lastPerRootKey = undefined
    this.lastPerRootMap = undefined
  }

  /**
   * 返回工作区根目录解析缓存的当前条目数量（用于容量边界诊断与验证）。
   * @returns `realRootCache` 与 `resolvedRootCache` 的当前条目数。
   */
  getRootCacheSizes(): { readonly realRootCacheSize: number; readonly resolvedRootCacheSize: number } {
    return { realRootCacheSize: this.realRootCache.size, resolvedRootCacheSize: this.resolvedRootCache.size }
  }

  private checkPathExists(
    resolvedRoot: string,
    relPath: string,
    nowMs: number,
    dirMtimeMemo: Map<string, number> | undefined,
    rootMap: Map<string, LivenessCacheEntry> | undefined,
    forceFresh = false,
  ): boolean {
    const cached = rootMap?.get(relPath)
    if (!forceFresh && cached !== undefined && !cached.isSymlink && nowMs - cached.checkedAtMs < this.ttlMs) {
      const currentParentMtime = dirMtimeMemo !== undefined
        ? readDirMtimeMs(cached.parentDir, dirMtimeMemo) : readDirMtimeMsUncached(cached.parentDir)
      let cacheValid = currentParentMtime === cached.parentMtimeMs
      if (cacheValid && !cached.settledOutsideCoalesce && cached.parentMtimeMs >= 0) {
        const currentLstat = lstatSync(cached.resolvedTarget, { throwIfNoEntry: false })
        cacheValid = (currentLstat !== undefined) === cached.exists && currentLstat?.isSymbolicLink() !== true
        if (cacheValid && Math.abs(Date.now() - cached.parentMtimeMs) >= NTFS_MTIME_COALESCE_WINDOW_MS) {
          cached.settledOutsideCoalesce = true
        }
      }
      if (cacheValid) {
        if (this.cache.size >= this.lruPromoteThreshold) {
          this.cache.delete(`${resolvedRoot}\0${relPath}`)
          this.cache.set(`${resolvedRoot}\0${relPath}`, cached)
        }
        return cached.exists
      }
      this.invalidateDirectory(cached.parentDir)
    }

    const cacheKey = `${resolvedRoot}\0${relPath}`
    const resolvedTarget = cached?.resolvedTarget ?? resolve(resolvedRoot, relPath)
    const parentDir = dirname(resolvedTarget)
    const parentMtimeMs = dirMtimeMemo !== undefined
      ? readDirMtimeMs(parentDir, dirMtimeMemo) : readDirMtimeMsUncached(parentDir)
    const { exists, isSymlink } = inspectTargetInsideRoot(resolvedTarget, relPath, () => this.getRealRootCached(resolvedRoot))
    this.storeEntry(cacheKey, resolvedRoot, relPath, {
      exists, isSymlink, checkedAtMs: nowMs, parentDir, parentMtimeMs, resolvedTarget,
      settledOutsideCoalesce: !isSymlink && parentMtimeMs >= 0 && Math.abs(Date.now() - parentMtimeMs) >= NTFS_MTIME_COALESCE_WINDOW_MS,
    })
    return exists
  }

  private deleteKey(key: string): void {
    const existing = this.cache.get(key)
    if (existing === undefined) return
    this.cache.delete(key)
    const sepIdx = key.indexOf('\0')
    if (sepIdx > 0) {
      const rootKey = key.slice(0, sepIdx)
      const rootMap = this.perRootCache.get(rootKey)
      if (rootMap !== undefined) {
        rootMap.delete(key.slice(sepIdx + 1))
        if (rootMap.size === 0) {
          this.perRootCache.delete(rootKey)
          if (this.lastPerRootKey === rootKey) {
            this.lastPerRootKey = undefined
            this.lastPerRootMap = undefined
          }
        }
      }
    }
    const keys = this.dirToKeys.get(existing.parentDir)
    if (keys !== undefined) {
      keys.delete(key)
      if (keys.size === 0) this.dirToKeys.delete(existing.parentDir)
    }
  }

  private invalidateDirectory(parentDir: string): void {
    const keys = this.dirToKeys.get(parentDir)
    if (keys === undefined) return
    for (const key of [...keys]) this.deleteKey(key)
    this.dirToKeys.delete(parentDir)
  }

  private storeEntry(key: string, resolvedRoot: string, relPath: string, entry: LivenessCacheEntry): void {
    if (this.cache.has(key)) this.deleteKey(key)
    else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.deleteKey(oldest)
    }
    this.cache.set(key, entry)
    let rootMap = this.perRootCache.get(resolvedRoot)
    if (rootMap === undefined) {
      rootMap = new Map<string, LivenessCacheEntry>()
      this.perRootCache.set(resolvedRoot, rootMap)
    }
    rootMap.set(relPath, entry)
    this.lastPerRootKey = resolvedRoot
    this.lastPerRootMap = rootMap
    let dirKeys = this.dirToKeys.get(entry.parentDir)
    if (dirKeys === undefined) {
      dirKeys = new Set<string>()
      this.dirToKeys.set(entry.parentDir, dirKeys)
    }
    dirKeys.add(key)
  }
}
