/**
 * Workspace folder resolution, canonical hashing, and path confinement helpers.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/workspace
 */

import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Workspace, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { reportKnowledgeUnexpectedFallback } from './events.ts'

/**
 * Read the physical main directory for a registered `Workspace` via `registry.environments.mainDirectory()`.
 * Falls back to a direct `path` property only when lightweight test doubles omit `environments`.
 * @param registry - Active workspace registry.
 * @param workspace - Target workspace entry.
 * @returns Canonical main directory path, or `undefined` when unavailable.
 */
export function getWorkspaceDirectoryPath(
  registry: WorkspaceRegistry,
  workspace: Workspace | undefined,
): string | undefined {
  if (workspace === undefined) return undefined
  const environments = (registry as { readonly environments?: WorkspaceRegistry['environments'] }).environments
  if (environments !== undefined && typeof workspace.defaultEnvironmentId === 'string') {
    if (environments.get(workspace.defaultEnvironmentId) === undefined) return undefined
    return environments.mainDirectory(workspace.defaultEnvironmentId)
  }
  if ('path' in workspace && typeof (workspace as { readonly path?: unknown }).path === 'string') {
    const legacyPath = (workspace as { readonly path: string }).path
    return legacyPath.trim().length > 0 ? legacyPath : undefined
  }
  return undefined
}

const MISSING_WORKSPACE_ROOT_CODES = new Set(['ENOENT', 'ENOTDIR'])

/**
 * Canonicalize a workspace directory path via `fs.realpath`, falling back to `path.resolve` when not yet on disk.
 * @param rawPath - Raw directory path from `workspaceRegistry` or `session.header.cwd`.
 * @returns Canonicalized absolute directory path.
 */
export async function canonicalWorkspaceRoot(rawPath: string): Promise<string> {
  const resolved = resolve(rawPath)
  try {
    return await realpath(resolved)
  } catch (error: unknown) {
    // Non-existent directories keep deterministic path.resolve normalization until created.
    reportKnowledgeUnexpectedFallback('canonical-workspace-root', error, MISSING_WORKSPACE_ROOT_CODES, true)
    return resolved
  }
}

/**
 * Compute the deterministic 24-hex-character workspace identifier for a canonical directory path.
 * @param canonicalPath - Canonicalized workspace root path.
 * @returns First 24 lowercase hex characters of `sha256(canonicalPath)`.
 */
export function computeWorkspaceHash(canonicalPath: string): string {
  return createHash('sha256').update(canonicalPath, 'utf8').digest('hex').slice(0, 24)
}

/**
 * Resolve the owning workspace directory and hash for a live root `Agent`.
 * The official registry owns membership when mounted. A standalone Host can use its Session cwd.
 * @param agent - Live root Agent whose workspace knowledge base is requested.
 * @returns Canonical `workspaceRoot` and 24-character `workspaceHash`.
 */
export async function resolveAgentWorkspaceRoot(
  agent: Agent,
): Promise<{ readonly workspaceRoot: string; readonly workspaceHash: string; readonly workspaceId?: string }> {
  const workspace = await resolveOptionalAgentWorkspaceRoot(agent)
  if (workspace === null) throw new Error('knowledge: 当前会话未关联工作区目录。')
  return workspace
}

/**
 * Resolve an Agent's current workspace if it has an authoritative association.
 * @param agent - Live root Agent.
 * @returns Workspace directory identity, or null when unbound.
 */
export async function resolveOptionalAgentWorkspaceRoot(
  agent: Agent,
): Promise<{ readonly workspaceRoot: string; readonly workspaceHash: string; readonly workspaceId?: string } | null> {
  const registry = agent.ctx.get('workspaceRegistry')
  const matches = registry === undefined
    ? []
    : registry.list().filter(workspace => workspace.sessionIds.includes(agent.session.id))
  if (matches.length > 1) {
    throw new Error('knowledge: 当前会话具有多个官方工作区成员关系，拒绝歧义检索。')
  }
  const rawRoot = registry === undefined ? agent.session.header.cwd : getWorkspaceDirectoryPath(registry, matches[0])
  if (rawRoot === undefined || rawRoot.trim().length === 0) return null
  const workspaceRoot = await canonicalWorkspaceRoot(rawRoot)
  const workspace = matches[0]
  return {
    workspaceRoot, workspaceHash: computeWorkspaceHash(workspaceRoot),
    ...(workspace === undefined ? {} : { workspaceId: workspace.id }),
  }
}

const WINDOWS_NT_DEVICE_PREFIX_RE = /^[\\/]{1,2}\?{1,2}(?:[\\/]|$)/u
const WINDOWS_DEVICE_OR_UNC_PREFIX_RE = /^[\\/]{2}/u

function hasBlockedDeviceOrUncPrefix(rawPath: string): boolean {
  return WINDOWS_NT_DEVICE_PREFIX_RE.test(rawPath) || WINDOWS_DEVICE_OR_UNC_PREFIX_RE.test(rawPath)
}

/**
 * Confine a caller-supplied path inside `workspaceRoot`, rejecting `..`, cross-drive,
 * Windows NT/Win32 device prefixes, and UNC network paths fail-closed.
 * @param workspaceRoot - Canonical workspace root directory.
 * @param candidatePath - Relative or workspace-internal path supplied to a tool.
 * @returns Resolved `absolutePath` and forward-slash `relativePath` (`""` when pointing at root itself).
 */
export function resolveInsideWorkspace(
  workspaceRoot: string,
  candidatePath: string,
): { readonly absolutePath: string; readonly relativePath: string } {
  const root = resolve(workspaceRoot)
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0) {
    throw new Error('knowledge: 路径参数不能为空。')
  }
  if (hasBlockedDeviceOrUncPrefix(trimmed)) {
    throw /* plain-error: path confinement rejects Windows NT/Win32 device and UNC prefixes */ new Error(
      `knowledge: 拒绝 Windows 设备路径或 UNC 网络路径：${candidatePath}`,
    )
  }
  const absolutePath = resolve(root, trimmed)
  const rel = relative(root, absolutePath)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`knowledge: 路径超出当前工作区目录边界：${candidatePath}`)
  }
  return {
    absolutePath,
    relativePath: rel.split(sep).join('/'),
  }
}

async function resolveExistingRealpath(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath)
  let cursor = resolved
  for (;;) {
    try {
      const canonicalAncestor = await realpath(cursor)
      const suffix = relative(cursor, resolved)
      return suffix.length === 0 ? canonicalAncestor : resolve(canonicalAncestor, suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
      let danglingLink = false
      try {
        danglingLink = (await lstat(cursor)).isSymbolicLink()
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw lstatError
      }
      if (danglingLink) {
        throw new Error(`knowledge: 符号链接目标越界或悬空不可达：${targetPath}`)
      }
      const parent = dirname(cursor)
      if (parent === cursor) return resolved
      cursor = parent
    }
  }
}

/**
 * Verify that an existing target or the nearest existing ancestor of a missing target (`ENOENT`)
 * does not escape `workspaceRoot` through a symbolic link or directory junction.
 * @param workspaceRoot - Canonical workspace root directory.
 * @param absolutePath - Lexically confined path inside `workspaceRoot`.
 */
export async function assertRealpathInsideWorkspace(workspaceRoot: string, absolutePath: string): Promise<void> {
  const [canonicalRoot, canonicalTarget] = await Promise.all([
    resolveExistingRealpath(workspaceRoot),
    resolveExistingRealpath(absolutePath),
  ])
  const rel = relative(canonicalRoot, canonicalTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`knowledge: 符号链接目标越界超出当前工作区目录：${absolutePath}`)
  }
}
