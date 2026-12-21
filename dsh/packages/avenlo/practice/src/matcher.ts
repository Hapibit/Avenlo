/**
 * Workspace-relative glob normalization, allow-first path matching, symlink
 * containment validation, relaxation detection, and mutating tool/command
 * path extraction for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/matcher
 */

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, type BigIntStats, type Dirent } from 'node:fs'
import { dirname, join, posix as posixPath, relative, resolve } from 'node:path'
import {
  canGlobListMatchInsideDir,
  compileGlob,
  findMatchingGlob,
  normalizeGlobList,
  normalizeGlobPattern,
} from './glob-engine.ts'
import { errnoCode, HARD_SKIP_SCAN_DIRS, isErrno, isPlainRecord, lruSet, pickDefined, toPosixSlashes } from './shared.ts'
import type { PracticeBoundaryState } from './types.ts'

import {
  detectTestWeakening,
  extractCommandTextFromArgs,
  inspectWindowsPathPrefix,
  isPureTestCommand,
  isTestFilePath,
  isWindowsDrivePath,
  reportPracticeUnexpectedFallback,
  tokenizeSegment,
  type TestWeakeningVerdict,
  type WindowsPathInspection,
} from './command-policy.ts'

export {
  compileGlob,
  detectTestWeakening,
  extractCommandTextFromArgs,
  findMatchingGlob,
  inspectWindowsPathPrefix,
  isPureTestCommand,
  isTestFilePath,
  normalizeGlobList,
  normalizeGlobPattern,
  reportPracticeUnexpectedFallback,
  type TestWeakeningVerdict,
  type WindowsPathInspection,
}

const FILE_MUTATION_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'multiedit',
  'create_file',
  'replace_file',
  'delete_file',
  'notebook_edit',
  'avenlo_graph_write',
  'avenlo_graph_patch',
  'rename_file',
  'move_file',
  'rename',
  'mv',
  'copy_file',
  'cp',
])

const PATCH_MUTATION_TOOLS = new Set([
  'apply_patch',
  'patch',
])

/** Structured file tools whose write arguments this boundary validates. */
export const PRACTICE_DIRECT_FILE_TOOLS: readonly string[] = Object.freeze([
  'read', 'ls', 'glob', 'grep', 'find', 'str_replace_editor', ...FILE_MUTATION_TOOLS, ...PATCH_MUTATION_TOOLS,
])

const PATH_FIELD_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'notebook_path',
  'source',
  'src',
  'source_path',
  'sourcePath',
  'from',
  'old_path',
  'oldPath',
  'destination',
  'dest',
  'destination_path',
  'destinationPath',
  'target',
  'target_path',
  'targetPath',
  'to',
  'new_path',
  'newPath',
] as const

const COMMAND_TEXT_KEYS = ['command', 'script', 'code', 'text', 'input'] as const

const DESTRUCTIVE_DIR_COMMANDS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'del',
  'erase',
  'remove-item',
  'ri',
  'mv',
  'move',
  'move-item',
  'mi',
  'ren',
  'rename',
  'rename-item',
  'rni',
])

const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl'])

const POSIX_OS_ROOT_PREFIXES = new Set([
  'bin',
  'dev',
  'etc',
  'home',
  'lib',
  'lib64',
  'media',
  'mnt',
  'opt',
  'private',
  'proc',
  'root',
  'run',
  'sbin',
  'srv',
  'sys',
  'tmp',
  'users',
  'usr',
  'var',
  'volumes',
])

const MAX_SYMLINK_DEPTH = 32

// Shared guards live in ./shared.ts.

function isAbsolutePosix(value: string): boolean {
  return value.startsWith('/') || isWindowsDrivePath(value)
}

type LstatResult = NonNullable<ReturnType<typeof lstatSync>>

interface PracticeFsProbeCache {
  readonly lstatCache: Map<string, { readonly ok: true; readonly stat: LstatResult } | { readonly ok: false; readonly error: unknown }>
  readonly realpathCache: Map<string, { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: unknown }>
  readonly realPathStateCache: Map<string, { readonly currentPath: string; readonly missingDepth: number; readonly loopOrError?: boolean }>
}

let activeFsProbeCache: PracticeFsProbeCache | undefined

/**
 * Run a synchronous guard check with a scoped FS stat/realpath cache that is discarded on exit.
 * @param fn - Synchronous guard callback executed within the scoped probe cache.
 * @returns Value returned by `fn`.
 */
export function withPracticeFsProbeCache<T>(fn: () => T): T {
  if (activeFsProbeCache !== undefined) return fn()
  activeFsProbeCache = {
    lstatCache: new Map(),
    realpathCache: new Map(),
    realPathStateCache: new Map(),
  }
  try {
    return fn()
  } finally {
    activeFsProbeCache = undefined
  }
}

/** Cached `lstatSync` scoped to {@link withPracticeFsProbeCache} when active. */
export function cachedLstatSync(targetPath: string): LstatResult {
  const cache = activeFsProbeCache
  if (cache === undefined) return lstatSync(targetPath)
  const existing = cache.lstatCache.get(targetPath)
  if (existing !== undefined) {
    if (existing.ok) return existing.stat
    throw existing.error
  }
  try {
    const stat = lstatSync(targetPath)
    cache.lstatCache.set(targetPath, { ok: true, stat })
    return stat
  } catch (error) {
    cache.lstatCache.set(targetPath, { ok: false, error })
    throw error
  }
}

/**
 * Resolve the canonical host path, using `realpathSync.native` on Windows to expand
 * 8.3 short filenames, actual case, and NTFS stream/extended prefixes consistently.
 * @param targetPath - Existing filesystem path to canonicalize.
 * @returns Canonical path with safe `\\?\` / `\\?\UNC\` extended prefixes stripped.
 */
export function canonicalRealpathSync(targetPath: string): string {
  const cache = activeFsProbeCache
  if (cache !== undefined) {
    const existing = cache.realpathCache.get(targetPath)
    if (existing !== undefined) {
      if (existing.ok) return existing.path
      throw existing.error
    }
  }
  try {
    const resolved = process.platform === 'win32' && typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath)
    const inspected = inspectWindowsPathPrefix(resolved)
    const out = inspected.isUnsafeDevice ? resolved : inspected.normalizedPath
    cache?.realpathCache.set(targetPath, { ok: true, path: out })
    return out
  } catch (error) {
    cache?.realpathCache.set(targetPath, { ok: false, error })
    throw error
  }
}

/**
 * Identify existing model-facing tools that directly admit raw programs or interactive commands.
 * @param name - Registered tool name.
 * @returns True for a raw process entry; shell inspection and cleanup tools remain usable.
 */
export function isRawProcessTool(name: string): boolean {
  const tool = name.trim().toLowerCase()
  return tool === 'bash' || tool === 'pwsh' || tool === 'terminal_open' || tool === 'terminal_send'
    || tool === 'run_code' || tool === 'avenlo_readonly_ptc' || tool === 'workflow' || tool === 'run_workflow'
    || /^persistent[-_]/u.test(tool)
}

function isCommandOrScriptTool(normalizedName: string): boolean {
  return normalizedName === 'bash'
    || normalizedName === 'pwsh'
    || normalizedName === 'terminal_send'
    || normalizedName === 'run_code'
    || /^persistent[-_]/u.test(normalizedName)
}

function isOutOfWorkspaceOsAbsolutePath(
  posixRaw: string,
  posixRoot: string,
  baseRoot: string,
  stripped: string,
  workspaceIsPosixRoot: boolean,
): boolean {
  const firstSeg = stripped.split('/')[0] ?? ''
  const rootFirstSeg = posixRoot.split('/')[0] ?? ''
  if (workspaceIsPosixRoot && rootFirstSeg.length > 0 && firstSeg === rootFirstSeg) {
    return true
  }
  const insideWorkspaceExists = existsSync(resolve(baseRoot, stripped))
  if (insideWorkspaceExists) return false
  if (POSIX_OS_ROOT_PREFIXES.has(firstSeg.toLowerCase())) {
    return true
  }
  if (existsSync(posixRaw)) {
    return true
  }
  return false
}

function normalizeWindowsDrivePosixPath(posixValue: string): string {
  const drive = posixValue.slice(0, 2)
  const rest = posixValue.slice(2)
  const prefixed = rest.startsWith('/') ? rest : `/${rest}`
  const normalizedRest = posixPath.normalize(prefixed)
  return `${drive}${normalizedRest.startsWith('/') ? normalizedRest : `/${normalizedRest}`}`
}

interface WalkState {
  readonly currentPath: string
  readonly missingDepth: number
  readonly loopOrError?: boolean
  readonly guardTag?: '<symlink-loop>' | '<workspace-escape>'
  readonly guardPath?: string
  readonly finalEntryPath?: string
  readonly traversedCandidates: readonly string[]
}

interface LexicalOrRealResolution {
  readonly candidate?: string
  readonly entryCandidate?: string
  readonly traversedCandidates: readonly string[]
  readonly guardTag?: '<symlink-loop>' | '<workspace-escape>'
  readonly guardPath?: string
}

interface WorkspaceCandidateCollection {
  readonly candidates: readonly string[]
  readonly guardTag?: '<symlink-loop>' | '<workspace-escape>'
  readonly guardPath?: string
}

function normalizeReadlinkTarget(linkTarget: string): string {
  const inspected = inspectWindowsPathPrefix(linkTarget)
  return inspected.isUnsafeDevice ? linkTarget : inspected.normalizedPath
}

function splitAnchorAndSegments(rawPath: string, defaultBase: string): {
  readonly anchor: string
  readonly segments: readonly string[]
} {
  const posixRaw = toPosixSlashes(rawPath.trim())
  let anchor = defaultBase
  let rest = posixRaw

  if (posixRaw.startsWith('//')) {
    const parts = posixRaw.slice(2).split('/')
    const server = parts[0] ?? ''
    const share = parts[1] ?? ''
    anchor = `\\\\${server}\\${share}\\`
    rest = parts.slice(2).join('/')
  } else if (isWindowsDrivePath(posixRaw)) {
    anchor = resolve(`${posixRaw.slice(0, 2)}/`)
    rest = posixRaw.slice(2)
  } else if (posixRaw.startsWith('/')) {
    anchor = resolve('/')
    rest = posixRaw
  }

  const segments = rest.split('/').filter(seg => seg.length > 0 && seg !== '.')
  return { anchor, segments }
}

function foldNonEscapingTail(segments: readonly string[]): string | undefined {
  const stack: string[] = []
  for (const seg of segments) {
    if (seg === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  return stack.join('/')
}

function walkSegmentsFromState(
  realRoot: string | undefined,
  initial: {
    readonly currentPath: string
    readonly missingDepth: number
  },
  segments: readonly string[],
  visited: ReadonlySet<string>,
  depth: number,
): WalkState {
  let currentPath = initial.currentPath
  let missingDepth = initial.missingDepth
  let finalEntryPath: string | undefined
  const traversedCandidates: string[] = []

  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index]
    if (seg === undefined) continue
    if (seg === '..') {
      const parent = dirname(currentPath)
      if (parent !== currentPath) {
        currentPath = parent
      }
      if (missingDepth > 0 && missingDepth < Number.MAX_SAFE_INTEGER) {
        missingDepth -= 1
      }
      continue
    }

    if (missingDepth > 0) {
      currentPath = join(currentPath, seg)
      if (missingDepth < Number.MAX_SAFE_INTEGER) {
        missingDepth += 1
      }
      continue
    }

    const nextPath = join(currentPath, seg)
    let stat: LstatResult
    try {
      stat = cachedLstatSync(nextPath)
    } catch (error: unknown) {
      const code = errnoCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        currentPath = nextPath
        missingDepth = 1
        continue
      }
      const inRoot = realRoot !== undefined ? pathWithinRealRoot(realRoot, nextPath) : undefined
      if (code === 'ELOOP' || realRoot === undefined || inRoot !== undefined) {
        return {
          currentPath,
          missingDepth,
          loopOrError: true,
          guardTag: '<symlink-loop>',
          guardPath: inRoot ?? nextPath,
          traversedCandidates,
        }
      }
      currentPath = nextPath
      missingDepth = 1
      continue
    }

    if (!stat.isSymbolicLink()) {
      try {
        currentPath = canonicalRealpathSync(nextPath)
      } catch (error: unknown) {
        const code = errnoCode(error)
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          currentPath = nextPath
          missingDepth = 1
        } else {
          const inRoot = realRoot !== undefined ? pathWithinRealRoot(realRoot, nextPath) : undefined
          return {
            currentPath,
            missingDepth,
            loopOrError: true,
            guardTag: '<symlink-loop>',
            guardPath: inRoot ?? nextPath,
            traversedCandidates,
          }
        }
      }
      continue
    }

    const entryRel = realRoot !== undefined ? pathWithinRealRoot(realRoot, nextPath) : undefined
    const remainingTail = foldNonEscapingTail(segments.slice(index + 1))
    if (entryRel !== undefined && entryRel !== '.' && entryRel.length > 0) {
      if (index === segments.length - 1) {
        finalEntryPath = entryRel
      }
      if (remainingTail !== undefined) {
        traversedCandidates.push(remainingTail.length > 0 ? `${entryRel}/${remainingTail}` : entryRel)
      }
    }

    const visitKey = process.platform === 'win32' ? nextPath.toLowerCase() : nextPath
    const loopResult = (
      tag: '<symlink-loop>' | '<workspace-escape>' = '<symlink-loop>',
      guardPath = entryRel ?? nextPath,
      path = currentPath,
      depth = missingDepth,
      extraCandidates: readonly string[] = [],
    ) => ({
      currentPath: path,
      missingDepth: depth,
      ...(tag === '<symlink-loop>' ? { loopOrError: true as const } : {}),
      guardTag: tag,
      guardPath,
      ...pickDefined({ finalEntryPath }),
      traversedCandidates: extraCandidates.length === 0 ? traversedCandidates : [...traversedCandidates, ...extraCandidates],
    })

    if (depth >= MAX_SYMLINK_DEPTH || visited.has(visitKey)) {
      return loopResult()
    }

    let rawLinkTarget: string
    try {
      rawLinkTarget = normalizeReadlinkTarget(readlinkSync(nextPath))
    } catch (error: unknown) {
      // Unreadable symlink target fails closed as a symlink resolution error.
      if (errnoCode(error) !== undefined || error instanceof Error) return loopResult()
      throw error
    }

    const nextVisited = new Set(visited)
    nextVisited.add(visitKey)
    const targetSplit = splitAnchorAndSegments(rawLinkTarget, currentPath)
    const targetInitial = targetSplit.anchor === currentPath
      ? { currentPath, missingDepth: 0 }
      : resolveRealPathState(targetSplit.anchor)
    if (targetInitial.loopOrError === true) {
      return loopResult()
    }

    const resolvedTarget = walkSegmentsFromState(
      realRoot,
      targetInitial,
      targetSplit.segments,
      nextVisited,
      depth + 1,
    )
    if (resolvedTarget.loopOrError === true) {
      return {
        ...loopResult(
          resolvedTarget.guardTag ?? '<symlink-loop>',
          resolvedTarget.guardPath ?? entryRel ?? nextPath,
          currentPath,
          missingDepth,
          resolvedTarget.traversedCandidates,
        ),
        loopOrError: true,
      }
    }
    if (resolvedTarget.guardTag !== undefined) {
      return {
        ...resolvedTarget,
        ...pickDefined({ finalEntryPath: finalEntryPath ?? resolvedTarget.finalEntryPath }),
        traversedCandidates: [...traversedCandidates, ...resolvedTarget.traversedCandidates],
      }
    }

    if (realRoot !== undefined && entryRel !== undefined && entryRel !== '.' && entryRel.length > 0) {
      const targetRel = pathWithinRealRoot(realRoot, resolvedTarget.currentPath)
      if (targetRel === undefined || (targetRel === '.' && index === segments.length - 1)) {
        return loopResult(
          '<workspace-escape>',
          entryRel,
          resolvedTarget.currentPath,
          resolvedTarget.missingDepth,
          resolvedTarget.traversedCandidates,
        )
      }
    }

    currentPath = resolvedTarget.currentPath
    missingDepth = resolvedTarget.missingDepth
    if (remainingTail !== undefined) {
      for (const nestedEntry of resolvedTarget.traversedCandidates) {
        traversedCandidates.push(remainingTail.length > 0 ? `${nestedEntry}/${remainingTail}` : nestedEntry)
      }
    }
  }

  return {
    currentPath,
    missingDepth,
    ...pickDefined({ finalEntryPath }),
    traversedCandidates,
  }
}

function resolveRealPathState(targetPath: string): {
  readonly currentPath: string
  readonly missingDepth: number
  readonly loopOrError?: boolean
} {
  const resolvedTarget = resolve(targetPath)
  const cached = activeFsProbeCache?.realPathStateCache.get(resolvedTarget)
  if (cached !== undefined) return cached
  const { anchor, segments } = splitAnchorAndSegments(resolvedTarget, resolvedTarget)
  let currentPath = anchor
  let missingDepth = 0

  try {
    const anchorStat = cachedLstatSync(anchor)
    if (!anchorStat.isSymbolicLink()) {
      currentPath = canonicalRealpathSync(anchor)
    }
  } catch (error: unknown) {
    const code = errnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      missingDepth = Number.MAX_SAFE_INTEGER
    } else {
      const out = { currentPath: resolvedTarget, missingDepth: 0, loopOrError: true }
      activeFsProbeCache?.realPathStateCache.set(resolvedTarget, out)
      return out
    }
  }

  const walked = walkSegmentsFromState(
    undefined,
    { currentPath, missingDepth },
    segments,
    new Set(),
    0,
  )
  const out = {
    currentPath: walked.currentPath,
    missingDepth: walked.missingDepth,
    ...pickDefined({ loopOrError: walked.loopOrError === true ? true : undefined }),
  }
  activeFsProbeCache?.realPathStateCache.set(resolvedTarget, out)
  return out
}

function resolveEffectiveBaseWalkSync(
  baseRoot: string,
  callerCwd: string,
): {
  readonly currentPath: string
  readonly guardTag?: '<symlink-loop>' | '<workspace-escape>'
} {
  const rootState = resolveRealPathState(baseRoot)
  if (rootState.loopOrError === true) {
    return { currentPath: baseRoot, guardTag: '<symlink-loop>' }
  }
  const realRoot = rootState.currentPath
  const { anchor, segments } = splitAnchorAndSegments(callerCwd, realRoot)
  const startState = anchor === realRoot ? rootState : resolveRealPathState(anchor)
  if (startState.loopOrError === true) {
    return { currentPath: baseRoot, guardTag: '<symlink-loop>' }
  }
  const walked = walkSegmentsFromState(realRoot, startState, segments, new Set(), 0)
  return {
    currentPath: walked.currentPath,
    ...pickDefined({ guardTag: walked.guardTag }),
  }
}

/**
 * Walk `rawPath` synchronously segment-by-segment from `startBase`, expanding any
 * encountered symlinks/junctions before folding `..` while retaining lexical tails
 * for non-existent paths relative to `realpathSync(baseRoot)`.
 * @param baseRoot - Resolved workspace root path.
 * @param startBase - Starting directory for relative `rawPath` traversal.
 * @param rawPath - Raw path string to walk.
 * @returns Resolved workspace-relative candidate, symlink entry paths, and guard tags.
 */
function resolveLexicalOrRealCandidateSync(
  baseRoot: string,
  startBase: string,
  rawPath: string,
): LexicalOrRealResolution {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return { traversedCandidates: [] }

  const rootState = resolveRealPathState(baseRoot)
  if (rootState.loopOrError === true) {
    return {
      traversedCandidates: [],
      guardTag: '<symlink-loop>',
      guardPath: rawPath,
    }
  }
  const realRoot = rootState.currentPath

  const { anchor, segments } = splitAnchorAndSegments(trimmed, startBase)
  const startState = anchor === baseRoot ? rootState : resolveRealPathState(anchor)
  if (startState.loopOrError === true) {
    return {
      traversedCandidates: [],
      guardTag: '<symlink-loop>',
      guardPath: rawPath,
    }
  }

  const walked = walkSegmentsFromState(realRoot, startState, segments, new Set(), 0)
  if (walked.guardTag !== undefined) {
    return {
      ...pickDefined({ entryCandidate: walked.finalEntryPath, guardPath: walked.guardPath }),
      traversedCandidates: walked.traversedCandidates,
      guardTag: walked.guardTag,
    }
  }

  const rel = pathWithinRealRoot(realRoot, walked.currentPath)
  const candidate = rel !== undefined && rel.length > 0 && rel !== '.' ? rel : undefined
  return {
    ...pickDefined({ candidate, entryCandidate: walked.finalEntryPath }),
    traversedCandidates: walked.traversedCandidates,
  }
}

function addResolutionCandidates(resolution: LexicalOrRealResolution, out: Set<string>): void {
  if (resolution.entryCandidate !== undefined) {
    out.add(resolution.entryCandidate)
  }
  for (const item of resolution.traversedCandidates) {
    out.add(item)
  }
  if (resolution.candidate !== undefined) {
    out.add(resolution.candidate)
  }
}

function resolveCallerCwdLexicalSegments(
  baseRoot: string,
  realRoot: string,
  posixRoot: string,
  workspaceIsPosixRoot: boolean,
  callerCwd?: string,
): readonly string[] | undefined {
  if (callerCwd === undefined || callerCwd.trim() === '') return []
  const trimmedCwd = callerCwd.trim()
  const posixCwd = toPosixSlashes(trimmedCwd)
  if (isWindowsDrivePath(posixCwd)) {
    if (process.platform !== 'win32' || !isWindowsDrivePath(posixRoot)) return undefined
    const resolvedCwd = resolve(trimmedCwd)
    const cwdRel = pathWithinRealRoot(baseRoot, resolvedCwd) ?? pathWithinRealRoot(realRoot, resolvedCwd)
    if (cwdRel === undefined) return undefined
    return cwdRel === '.' || cwdRel.length === 0 ? [] : cwdRel.split('/').filter(Boolean)
  }
  if (posixCwd.startsWith('/')) {
    if (posixCwd.startsWith('//')) return undefined
    const normCwd = posixPath.normalize(posixCwd).replace(/^\/+/u, '').replace(/\/+$/u, '')
    if (normCwd === posixRoot) return []
    if (normCwd.startsWith(`${posixRoot}/`)) {
      const slice = normCwd.slice(posixRoot.length + 1)
      return slice.length === 0 ? [] : slice.split('/').filter(Boolean)
    }
    if (!workspaceIsPosixRoot && normCwd.length > 0 && normCwd !== '.' && !normCwd.split('/').includes('..')) {
      const stripped = posixCwd.replace(/^\/+/u, '').replace(/\/{2,}/gu, '/')
      if (!isOutOfWorkspaceOsAbsolutePath(posixCwd, posixRoot, baseRoot, stripped, false)) {
        return normCwd.split('/').filter(Boolean)
      }
    }
    return undefined
  }
  const foldedCwd = foldNonEscapingTail(posixCwd.split('/').filter(seg => seg.length > 0 && seg !== '.'))
  if (foldedCwd === undefined) return undefined
  return foldedCwd.length === 0 ? [] : foldedCwd.split('/')
}

function resolveLexicalRelativePath(
  rawPath: string,
  baseRoot: string,
  posixRoot: string,
  workspaceIsPosixRoot: boolean,
  callerCwd?: string,
): string | undefined {
  const rootState = resolveRealPathState(baseRoot)
  const realRoot = rootState.loopOrError === true ? baseRoot : rootState.currentPath
  const baseSegments = resolveCallerCwdLexicalSegments(baseRoot, realRoot, posixRoot, workspaceIsPosixRoot, callerCwd)
  if (baseSegments === undefined) return undefined
  const rawSegments = toPosixSlashes(rawPath.trim()).split('/').filter(seg => seg.length > 0 && seg !== '.')
  const collapsed = foldNonEscapingTail([...baseSegments, ...rawSegments])
  if (collapsed === undefined || collapsed.length === 0 || collapsed === '.') return undefined
  return collapsed
}

function collectWorkspaceCandidatesSync(
  rawPath: string,
  workspaceRoot: string,
  callerCwd?: string,
): WorkspaceCandidateCollection {
  const rawInspection = inspectWindowsPathPrefix(rawPath)
  const trimmed = rawInspection.normalizedPath
  if (trimmed.length === 0 || rawInspection.isUnsafeDevice) return { candidates: [] }

  const rootInspection = inspectWindowsPathPrefix(workspaceRoot)
  const effectiveWorkspaceRoot = rootInspection.isUnsafeDevice ? workspaceRoot.trim() : rootInspection.normalizedPath
  const cwdInspection = callerCwd === undefined ? undefined : inspectWindowsPathPrefix(callerCwd)
  const effectiveCallerCwd = cwdInspection === undefined || cwdInspection.normalizedPath.length === 0
    ? undefined
    : cwdInspection.normalizedPath

  const candidates = new Set<string>()
  const baseRoot = resolve(effectiveWorkspaceRoot)
  const posixRaw = toPosixSlashes(trimmed)
  const posixRootRaw = toPosixSlashes(effectiveWorkspaceRoot)
  const workspaceIsUnc = rootInspection.isUnc || posixRootRaw.startsWith('//')
  const normalizedRootSource = isWindowsDrivePath(posixRootRaw)
    ? normalizeWindowsDrivePosixPath(posixRootRaw)
    : posixPath.normalize(posixRootRaw)
  const posixRoot = normalizedRootSource.replace(/^\/+/u, '').replace(/\/+$/u, '')
  const workspaceIsPosixRoot = normalizedRootSource.startsWith('/') && !workspaceIsUnc

  const resolveWithLexicalFallback = (
    walkBase: string,
    walkTarget: string,
    getFallbackRel: () => string | undefined,
  ): WorkspaceCandidateCollection => {
    const res = resolveLexicalOrRealCandidateSync(baseRoot, walkBase, walkTarget)
    addResolutionCandidates(res, candidates)
    let guardTag = res.guardTag
    let guardPath = res.guardPath
    if (guardTag === undefined) {
      const lexicalRel = getFallbackRel()
      if (lexicalRel !== undefined && lexicalRel.length > 0 && lexicalRel !== '.') {
        const lexRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, lexicalRel)
        addResolutionCandidates(lexRes, candidates)
        guardTag = lexRes.guardTag
        guardPath = lexRes.guardPath
      }
    }
    return { candidates: [...candidates], ...pickDefined({ guardTag, guardPath }) }
  }

  const rootLexicalFallbackRel = (): string | undefined => {
    const rootState = resolveRealPathState(baseRoot)
    const realRoot = rootState.loopOrError === true ? baseRoot : rootState.currentPath
    const lexicalTarget = resolve(trimmed)
    return pathWithinRealRoot(baseRoot, lexicalTarget) ?? pathWithinRealRoot(realRoot, lexicalTarget)
  }

  if (rawInspection.isUnc || posixRaw.startsWith('//')) {
    return workspaceIsUnc ? resolveWithLexicalFallback(baseRoot, trimmed, rootLexicalFallbackRel) : { candidates: [] }
  }

  if (isWindowsDrivePath(posixRaw)) {
    if (process.platform === 'win32') {
      return isWindowsDrivePath(posixRoot)
        ? resolveWithLexicalFallback(baseRoot, trimmed, rootLexicalFallbackRel)
        : { candidates: [] }
    }
    const normalizedRaw = normalizeWindowsDrivePosixPath(posixRaw)
    if (isWindowsDrivePath(posixRoot) && normalizedRaw.startsWith(`${posixRoot}/`)) {
      const slice = normalizedRaw.slice(posixRoot.length + 1).replace(/^\/+/u, '')
      if (slice.length > 0 && slice !== '.' && !slice.split('/').includes('..')) candidates.add(slice)
    }
    return { candidates: [...candidates] }
  }

  let effectiveBase = baseRoot
  if (effectiveCallerCwd !== undefined) {
    const cwdWalk = resolveEffectiveBaseWalkSync(baseRoot, effectiveCallerCwd)
    if (cwdWalk.guardTag !== undefined) {
      return { candidates: [], guardTag: cwdWalk.guardTag, guardPath: callerCwd ?? effectiveCallerCwd }
    }
    effectiveBase = cwdWalk.currentPath
  }

  if (!posixRaw.startsWith('/')) {
    return resolveWithLexicalFallback(
      effectiveBase,
      trimmed,
      () => resolveLexicalRelativePath(trimmed, baseRoot, posixRoot, workspaceIsPosixRoot, effectiveCallerCwd),
    )
  }

  if (!posixRaw.startsWith('//')) {
    const normalizedPosixRaw = posixPath.normalize(posixRaw)
    const rawStripped = posixRaw.replace(/^\/+/u, '').replace(/\/{2,}/gu, '/')
    const normStripped = normalizedPosixRaw.replace(/^\/+/u, '').replace(/\/+$/u, '')
    if (isAbsolutePosix(rawStripped) || isAbsolutePosix(normStripped)) return { candidates: [] }

    if (process.platform !== 'win32' || workspaceIsPosixRoot) {
      const osRes = resolveLexicalOrRealCandidateSync(baseRoot, resolve('/'), posixRaw)
      if (osRes.guardTag !== undefined) {
        addResolutionCandidates(osRes, candidates)
        return { candidates: [...candidates], guardTag: osRes.guardTag, ...pickDefined({ guardPath: osRes.guardPath }) }
      }
      if (osRes.candidate !== undefined || osRes.entryCandidate !== undefined || osRes.traversedCandidates.length > 0) {
        addResolutionCandidates(osRes, candidates)
        if (normalizedPosixRaw !== posixRaw) {
          const lexOsRes = resolveLexicalOrRealCandidateSync(baseRoot, resolve('/'), normalizedPosixRaw)
          addResolutionCandidates(lexOsRes, candidates)
          if (lexOsRes.guardTag !== undefined) {
            return {
              candidates: [...candidates],
              guardTag: lexOsRes.guardTag,
              ...pickDefined({ guardPath: lexOsRes.guardPath }),
            }
          }
        }
        return { candidates: [...candidates] }
      }
    }

    if (
      normStripped.length > 0 && normStripped !== '.' && normStripped !== posixRoot
      && !normStripped.split('/').includes('..')
      && !isOutOfWorkspaceOsAbsolutePath(posixRaw, posixRoot, baseRoot, rawStripped, workspaceIsPosixRoot)
      && !isOutOfWorkspaceOsAbsolutePath(normalizedPosixRaw, posixRoot, baseRoot, normStripped, workspaceIsPosixRoot)
    ) {
      return resolveWithLexicalFallback(baseRoot, rawStripped, () => {
        const folded = foldNonEscapingTail(rawStripped.split('/').filter(seg => seg.length > 0 && seg !== '.'))
        return folded !== rawStripped ? folded : undefined
      })
    }
  }

  return { candidates: [...candidates] }
}

/**
 * Derive candidate workspace-relative forward-slash paths for a raw tool file path.
 * Handles host absolute paths, relative paths resolved from an agent's working directory,
 * and virtual `/` rooted paths used by editor tools across Windows and POSIX hosts without
 * stripping leading `/` off real out-of-workspace absolute paths.
 * @param rawPath - Raw path argument extracted from a tool call.
 * @param workspaceRoot - Root directory of the owning root Session's workspace.
 * @param callerCwd - Optional active working directory of the executing Agent or subagent.
 * @returns Non-empty candidate relative paths when resolvable inside the workspace.
 */
export function toWorkspaceRelativeCandidates(
  rawPath: string,
  workspaceRoot: string,
  callerCwd?: string,
): string[] {
  return [...collectWorkspaceCandidatesSync(rawPath, workspaceRoot, callerCwd).candidates]
}

function pathWithinRealRoot(realRoot: string, realTarget: string): string | undefined {
  const rel = toPosixSlashes(relative(realRoot, realTarget))
  if (rel === '..' || rel.startsWith('../') || isAbsolutePosix(rel)) return undefined
  return rel
}

function hasGlobMeta(candidate: string): boolean {
  return candidate.includes('*') || candidate.includes('?')
}

function findWildcardProtectedOverlap(
  candidate: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
): string | undefined {
  if (!hasGlobMeta(candidate)) return undefined
  if (!candidate.includes('/') && !candidate.includes('*.')) return undefined
  let regex: RegExp
  try {
    regex = compileGlob(candidate)
  } catch {
    return undefined
  }
  for (const glob of protectedGlobs) {
    if (findMatchingGlob(glob, allowGlobs) !== undefined) continue
    if (regex.test(glob)) return glob
    const literalPrefix = glob.replace(/[*?{].*$/u, '').replace(/\/+$/u, '')
    if (literalPrefix.length > 0 && regex.test(literalPrefix)) return glob
  }
  return undefined
}

/** Outcome of evaluating one target file against `allowGlobs` and `protectedGlobs`. */
export interface PathProtectionVerdict {
  /** True when the target path is blocked for direct AI modification. */
  readonly protected: boolean
  /** Normalized workspace-relative path matched against the boundary, when protected. */
  readonly matchedPath?: string
  /** Exact `protectedGlobs` pattern or escape tag that matched, when protected. */
  readonly matchedGlob?: string
}

/**
 * Evaluate whether a raw target path is protected under the given boundary globs.
 * Resolves symlinks and dangling links on existing workspaces to block workspace escapes
 * and symlink redirects into protected areas; `allowGlobs` takes precedence over `protectedGlobs`.
 * @param rawPath - Raw file path from a mutating tool invocation.
 * @param workspaceRoot - Workspace root of the owning root Session.
 * @param protectedGlobs - Active protected glob patterns.
 * @param allowGlobs - Active allowed glob patterns evaluated first.
 * @param callerCwd - Optional working directory of the calling Agent/subagent.
 * @returns Structured protection verdict naming the matched path and glob when blocked.
 */
export function evaluatePathProtection(
  rawPath: string,
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  callerCwd?: string,
): PathProtectionVerdict {
  return withPracticeFsProbeCache(() => evaluatePathProtectionUncached(
    rawPath,
    workspaceRoot,
    protectedGlobs,
    allowGlobs,
    callerCwd,
  ))
}

function evaluatePathProtectionUncached(
  rawPath: string,
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  callerCwd?: string,
): PathProtectionVerdict {
  const block = (matchedGlob: string, matchedPath = rawPath): PathProtectionVerdict => ({
    protected: true,
    matchedPath,
    matchedGlob,
  })
  const rawInspection = inspectWindowsPathPrefix(rawPath)
  if (rawInspection.isUnsafeDevice) return block('<windows-device-path>')
  if (rawInspection.hasNtfsAds) return block('<windows-ads-path>')
  if (callerCwd !== undefined && callerCwd.trim() !== '') {
    const cwdInspection = inspectWindowsPathPrefix(callerCwd)
    if (cwdInspection.isUnsafeDevice) return block('<windows-device-path>', callerCwd)
    if (cwdInspection.hasNtfsAds) return block('<windows-ads-path>', callerCwd)
  }

  const rootInspection = inspectWindowsPathPrefix(workspaceRoot)
  const effectiveWorkspaceRoot = rootInspection.isUnsafeDevice ? workspaceRoot : rootInspection.normalizedPath
  const effectiveCallerCwd = callerCwd === undefined || callerCwd.trim() === ''
    ? undefined
    : inspectWindowsPathPrefix(callerCwd).normalizedPath

  const baseRoot = resolve(effectiveWorkspaceRoot)
  let rootExists = false
  let rootBroken = false
  try {
    cachedLstatSync(baseRoot)
    rootExists = true
  } catch (error: unknown) {
    const code = errnoCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      rootBroken = true
    }
  }
  if (rootBroken) return block('<workspace-root-error>')

  let realRoot: string | undefined
  if (rootExists) {
    const resolvedRoot = resolveRealPathState(baseRoot)
    if (resolvedRoot.loopOrError === true || resolvedRoot.missingDepth > 0) {
      return block('<workspace-root-error>')
    }
    realRoot = resolvedRoot.currentPath

    if (effectiveCallerCwd !== undefined) {
      const resolvedCwd = resolveEffectiveBaseWalkSync(baseRoot, effectiveCallerCwd)
      const cwdTarget = callerCwd ?? effectiveCallerCwd
      if (resolvedCwd.guardTag === '<symlink-loop>') return block('<symlink-loop>', cwdTarget)
      if (resolvedCwd.guardTag === '<workspace-escape>' || pathWithinRealRoot(realRoot, resolvedCwd.currentPath) === undefined) {
        return block('<workspace-escape>', cwdTarget)
      }
    }
  }

  const evaluation = collectWorkspaceCandidatesSync(rawInspection.normalizedPath, effectiveWorkspaceRoot, effectiveCallerCwd)
  if (evaluation.guardTag !== undefined) return block(evaluation.guardTag, evaluation.guardPath ?? rawPath)
  if (evaluation.candidates.length === 0) {
    return rawInspection.isUnc ? block('<windows-unc-path>') : { protected: false }
  }

  for (const candidate of evaluation.candidates) {
    if (findMatchingGlob(candidate, allowGlobs) !== undefined) {
      continue
    }
    const matchedGlob = findMatchingGlob(candidate, protectedGlobs)
      ?? findWildcardProtectedOverlap(candidate, protectedGlobs, allowGlobs)
    if (matchedGlob !== undefined) {
      return {
        protected: true,
        matchedPath: candidate,
        matchedGlob,
      }
    }
  }
  return { protected: false }
}

/** Matched protected core file discovered when a write targets a hardlink alias (`nlink > 1n`). */
export interface ProtectedHardlinkAliasMatch {
  /** Workspace-relative POSIX path of the protected file sharing the target inode. */
  readonly protectedRelPath: string
  /** Glob pattern protecting `protectedRelPath`. */
  readonly matchedGlob: string
}

interface ProtectedInodeEntry {
  readonly relPosix: string
  readonly absPath: string
  readonly matchedGlob: string
}

interface CachedProtectedInodeIndex {
  readonly boundaryKey: string
  readonly epoch: number
  readonly builtAtMs: number
  readonly inodeMap: Map<string, ProtectedInodeEntry>
}

const MAX_PROTECTED_INODE_CACHE_WORKSPACES = 32
const MAX_PROTECTED_INODE_SCAN_FILES = 10_000
let protectedInodeEpoch = 0
const protectedInodeCache = new Map<string, CachedProtectedInodeIndex>()

function formatBigIntInodeKey(st: BigIntStats): string {
  return `${String(st.dev)}:${String(st.ino)}`
}

/**
 * Invalidate lazily cached `protectedInodeSet` indices after boundary mutations or snapshot/restore passes.
 * @param _workspaceRoot - Optional workspace root hint (clears all cached workspace indices across path aliases).
 */
export function invalidateProtectedInodeCache(_workspaceRoot?: string): void {
  protectedInodeEpoch += 1
  protectedInodeCache.clear()
}

function buildProtectedInodeMap(
  canonicalRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
): Map<string, ProtectedInodeEntry> {
  const inodeMap = new Map<string, ProtectedInodeEntry>()
  let rootStat: BigIntStats
  try {
    rootStat = lstatSync(canonicalRoot, { bigint: true })
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-root', error)
    return inodeMap
  }
  const queue: Array<{
    readonly abs: string
    readonly relPrefix: string
    readonly ancestors: ReadonlySet<string>
  }> = [{ abs: canonicalRoot, relPrefix: '', ancestors: new Set([formatBigIntInodeKey(rootStat)]) }]
  const visitedSymlinkDirs = new Set<string>()
  let scannedFiles = 0

  return withPracticeFsProbeCache(() => {
    for (let qIdx = 0; qIdx < queue.length; qIdx += 1) {
      const current = queue[qIdx]
      if (current === undefined) continue
      let entries: Dirent[]
      try {
        entries = readdirSync(current.abs, { withFileTypes: true })
      } catch (error: unknown) {
        if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-readdir', error)
        continue
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (HARD_SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue
        const fullPath = join(current.abs, entry.name)
        const relPosix = current.relPrefix === '' ? entry.name : `${current.relPrefix}/${entry.name}`
        let isSymlink = entry.isSymbolicLink()
        let isDir = entry.isDirectory()
        let isFile = entry.isFile()
        let entryBigStat: BigIntStats | undefined
        if (!isSymlink && !isDir && !isFile) {
          try {
            entryBigStat = lstatSync(fullPath, { bigint: true })
          } catch (error: unknown) {
            if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-lstat', error)
            continue
          }
          isSymlink = entryBigStat.isSymbolicLink()
          isDir = entryBigStat.isDirectory()
          isFile = entryBigStat.isFile()
        }
        if (isSymlink) {
          if (findMatchingGlob(relPosix, allowGlobs) !== undefined) continue
          let realTarget: string
          let targetStat: BigIntStats
          try {
            realTarget = canonicalRealpathSync(fullPath)
            if (pathWithinRealRoot(canonicalRoot, realTarget) === undefined) continue
            targetStat = lstatSync(realTarget, { bigint: true })
          } catch (error: unknown) {
            if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-symlink', error)
            continue
          }
          if (targetStat.isDirectory()) {
            if (!canGlobListMatchInsideDir(relPosix, protectedGlobs)) continue
            const targetKey = formatBigIntInodeKey(targetStat)
            if (current.ancestors.has(targetKey) || visitedSymlinkDirs.has(targetKey)) continue
            visitedSymlinkDirs.add(targetKey)
            const nextAncestors = new Set(current.ancestors)
            nextAncestors.add(targetKey)
            queue.push({ abs: realTarget, relPrefix: relPosix, ancestors: nextAncestors })
          } else if (targetStat.isFile()) {
            const matched = findMatchingGlob(relPosix, protectedGlobs)
            if (matched === undefined && !/[*?]/u.test(relPosix)) continue
            const verdict = evaluatePathProtectionUncached(relPosix, canonicalRoot, protectedGlobs, allowGlobs)
            if (!verdict.protected) continue
            const fileKey = formatBigIntInodeKey(targetStat)
            if (!inodeMap.has(fileKey)) {
              inodeMap.set(fileKey, {
                relPosix,
                absPath: realTarget,
                matchedGlob: verdict.matchedGlob ?? matched ?? '<protected>',
              })
            }
            scannedFiles += 1
            if (scannedFiles >= MAX_PROTECTED_INODE_SCAN_FILES) return inodeMap
          }
          continue
        }
        if (isDir) {
          if (!canGlobListMatchInsideDir(relPosix, protectedGlobs)) continue
          let dirStat = entryBigStat
          if (dirStat === undefined) {
            try {
              dirStat = lstatSync(fullPath, { bigint: true })
            } catch (error: unknown) {
              if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-dir', error)
              continue
            }
          }
          const dirKey = formatBigIntInodeKey(dirStat)
          if (current.ancestors.has(dirKey)) continue
          const nextAncestors = new Set(current.ancestors)
          nextAncestors.add(dirKey)
          queue.push({ abs: fullPath, relPrefix: relPosix, ancestors: nextAncestors })
          continue
        }
        if (!isFile || findMatchingGlob(relPosix, allowGlobs) !== undefined) continue
        const matched = findMatchingGlob(relPosix, protectedGlobs)
        if (matched === undefined && !/[*?]/u.test(relPosix)) continue
        const verdict = evaluatePathProtectionUncached(relPosix, canonicalRoot, protectedGlobs, allowGlobs)
        if (!verdict.protected) continue
        let fileStat = entryBigStat
        if (fileStat === undefined) {
          try {
            fileStat = lstatSync(fullPath, { bigint: true })
          } catch (error: unknown) {
            if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('inode-scan-file', error)
            continue
          }
        }
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue
        const fileKey = formatBigIntInodeKey(fileStat)
        if (!inodeMap.has(fileKey)) {
          inodeMap.set(fileKey, {
            relPosix,
            absPath: fullPath,
            matchedGlob: verdict.matchedGlob ?? matched ?? '<protected>',
          })
        }
        scannedFiles += 1
        if (scannedFiles >= MAX_PROTECTED_INODE_SCAN_FILES) return inodeMap
      }
    }
    return inodeMap
  })
}

function verifyLiveInodeMatch(entry: ProtectedInodeEntry, expected: BigIntStats): boolean {
  try {
    const st = lstatSync(entry.absPath, { bigint: true })
    return !st.isSymbolicLink() && st.isFile() && st.dev === expected.dev && st.ino === expected.ino
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      reportPracticeUnexpectedFallback('inode-verify-lstat', error)
    }
    return false
  }
}

/**
 * Check in O(1) whether an existing non-protected write target (`nlink > 1n`) is a hardlink alias
 * sharing its 64-bit `(dev, ino)` with a protected file inside `workspaceRoot`.
 * Normal files (`nlink === 1n` or non-existent) return immediately after one `lstatSync` with zero scan overhead.
 * @param targetAbsPath - Containment-verified absolute target file path.
 * @param workspaceRoot - Workspace root of the owning root Session.
 * @param protectedGlobs - Active protected glob patterns.
 * @param allowGlobs - Active allowed glob patterns.
 * @returns Matched protected file path and glob when `targetAbsPath` aliases a protected inode, else `undefined`.
 */
export function findProtectedHardlinkAlias(
  targetAbsPath: string,
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
): ProtectedHardlinkAliasMatch | undefined {
  if (protectedGlobs.length === 0) return undefined
  let targetStat: BigIntStats
  try {
    targetStat = lstatSync(targetAbsPath, { bigint: true })
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      reportPracticeUnexpectedFallback('hardlink-target-lstat', error)
    }
    return undefined
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.nlink <= 1n) {
    return undefined
  }
  let canonicalRoot: string
  try {
    canonicalRoot = canonicalRealpathSync(resolve(workspaceRoot))
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) reportPracticeUnexpectedFallback('hardlink-root-realpath', error)
    return undefined
  }
  const cacheKey = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  const boundaryKey = `${protectedGlobs.join('\0')}\x01${allowGlobs.join('\0')}`
  const inodeKey = formatBigIntInodeKey(targetStat)

  const existing = protectedInodeCache.get(cacheKey)
  if (existing !== undefined && existing.boundaryKey === boundaryKey && existing.epoch === protectedInodeEpoch) {
    const cachedHit = existing.inodeMap.get(inodeKey)
    if (cachedHit !== undefined && verifyLiveInodeMatch(cachedHit, targetStat)) {
      return { protectedRelPath: cachedHit.relPosix, matchedGlob: cachedHit.matchedGlob }
    }
    if (cachedHit === undefined && Number(targetStat.ctimeMs) < existing.builtAtMs - 1000) {
      return undefined
    }
  }

  const builtAtMs = Date.now()
  const freshMap = buildProtectedInodeMap(canonicalRoot, protectedGlobs, allowGlobs)
  lruSet(protectedInodeCache, MAX_PROTECTED_INODE_CACHE_WORKSPACES, cacheKey, {
    boundaryKey,
    epoch: protectedInodeEpoch,
    builtAtMs,
    inodeMap: freshMap,
  })
  const freshHit = freshMap.get(inodeKey)
  if (freshHit !== undefined && verifyLiveInodeMatch(freshHit, targetStat)) {
    return { protectedRelPath: freshHit.relPosix, matchedGlob: freshHit.matchedGlob }
  }
  return undefined
}

/**
 * Extract all target file paths from unified-diff or V4A/apply_patch text payloads.
 * @param patchText - Raw patch or diff text.
 * @returns Deduplicated target file paths referenced in the patch headers.
 */
export function extractPatchTargetPaths(patchText: string): string[] {
  const paths = new Set<string>()
  for (const rawLine of patchText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    const starHeader = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to|Rename File):\s+(.+?)\s*$/u.exec(line)
    if (starHeader?.[1] !== undefined) {
      paths.add(starHeader[1])
      continue
    }
    const renameHeader = /^rename\s+(?:from|to)\s+(.+?)\s*$/u.exec(line)
    if (renameHeader?.[1] !== undefined) {
      paths.add(renameHeader[1])
      continue
    }
    const diffHeader = /^(?:\+\+\+|---)\s+(.+?)\s*$/u.exec(line)
    if (diffHeader?.[1] !== undefined) {
      const rawTarget = diffHeader[1].split('\t')[0]?.trim() ?? ''
      if (rawTarget === '' || rawTarget === '/dev/null') continue
      const strippedPrefix = rawTarget.replace(/^[ab]\//u, '')
      if (strippedPrefix.length > 0) paths.add(strippedPrefix)
    }
  }
  return [...paths]
}

function collectPathField(record: Readonly<Record<string, unknown>>, out: Set<string>): void {
  for (const key of PATH_FIELD_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      out.add(value.trim())
    }
  }
}

function splitCommandSegments(text: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '\'' | '"' | '`' | undefined
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === undefined) break
    if (quote !== undefined) {
      current += ch
      if (ch === '\\' && quote !== '\'' && i + 1 < text.length) {
        current += text[i + 1] ?? ''
        i += 1
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      if ((ch === '|' && text[i + 1] === '|') || (ch === '\r' && text[i + 1] === '\n')) {
        i += 1
      }
      continue
    }
    if (ch === '&' && text[i + 1] === '&') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) segments.push(current.trim())
  return segments
}

function stripOuterQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0]
    const last = token[token.length - 1]
    if ((first === '\'' || first === '"' || first === '`') && last === first) {
      return token.slice(1, -1)
    }
  }
  return token
}

function joinRawPosixPath(base: string, rel: string): string {
  const cleanBase = toPosixSlashes(base).replace(/\/+$/u, '')
  const cleanRel = toPosixSlashes(rel).replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
  if (cleanBase.length === 0) return cleanRel.length === 0 ? '/' : `/${cleanRel}`
  if (cleanRel.length === 0 || cleanRel === '.') return cleanBase
  return `${cleanBase}/${cleanRel}`
}

function addCandidateToken(rawToken: string, activeDir: string | undefined, out: Set<string>, isDestructiveDir: boolean): void {
  const cleaned = stripOuterQuotes(rawToken.trim()).replace(/^(?:[0-9]|&)?>>?|<<?/u, '').trim()
  if (cleaned.length === 0 || cleaned.startsWith('-')) return
  const candidateValues = [cleaned]
  const eqIndex = cleaned.indexOf('=')
  if (eqIndex > 0 && eqIndex < cleaned.length - 1) {
    const rhs = stripOuterQuotes(cleaned.slice(eqIndex + 1).trim())
    if (rhs.length > 0) candidateValues.push(rhs)
  }

  for (const item of candidateValues) {
    const posixItem = toPosixSlashes(item)
    if (posixItem.length === 0 || posixItem.startsWith('-')) continue
    if (/^[a-zA-Z]+:\/\//u.test(posixItem)) continue
    out.add(item)
    if (activeDir !== undefined && activeDir.length > 0 && !isAbsolutePosix(posixItem)) {
      out.add(joinRawPosixPath(activeDir, posixItem))
    }
    if (isDestructiveDir && !hasGlobMeta(posixItem) && posixItem !== '.' && posixItem !== '..') {
      const normalizedDir = posixItem.replace(/\/+$/u, '')
      if (normalizedDir.length > 0) {
        out.add(`${normalizedDir}/**`)
        if (activeDir !== undefined && activeDir.length > 0 && !isAbsolutePosix(normalizedDir)) {
          out.add(`${joinRawPosixPath(activeDir, normalizedDir)}/**`)
        }
      }
    }
  }
}

function advanceSegmentDirectory(currentDir: string | undefined, dirArg: string): string | undefined {
  const cleaned = stripOuterQuotes(dirArg.trim())
  if (cleaned.length === 0 || cleaned.startsWith('-')) return currentDir
  const posixArg = toPosixSlashes(cleaned)
  if (isAbsolutePosix(posixArg)) return posixArg
  if (currentDir === undefined || currentDir.length === 0) {
    return posixArg.replace(/^(?:\.\/)+/u, '')
  }
  return joinRawPosixPath(currentDir, posixArg)
}

function collectCommandTextPaths(text: string, initialWorkdir: string | undefined, out: Set<string>, depth = 0): void {
  if (depth > 3 || text.trim().length === 0) return
  let segmentDir = initialWorkdir
  for (const segment of splitCommandSegments(text)) {
    const rawTokens = tokenizeSegment(segment)
    if (rawTokens.length === 0) continue
    const firstWord = stripOuterQuotes(rawTokens[0] ?? '').toLowerCase()
    if (CD_COMMANDS.has(firstWord) && rawTokens[1] !== undefined) {
      segmentDir = advanceSegmentDirectory(segmentDir, rawTokens[1])
    }
    const isDestructiveDir = DESTRUCTIVE_DIR_COMMANDS.has(firstWord)

    // Also inspect string literals preserved inside quoted payloads (e.g. `bash -c "..."` or JS/TS `run_code`).
    const literalPattern = /'([^']*)'|"([^"]*)"|`([^`]*)`/gu
    let match = literalPattern.exec(segment)
    while (match !== null) {
      const inner = match[1] ?? match[2] ?? match[3] ?? ''
      if (inner.trim().length > 0) {
        addCandidateToken(inner, segmentDir, out, isDestructiveDir)
        if (/[\s/\\;()]/u.test(inner)) {
          collectCommandTextPaths(inner, segmentDir, out, depth + 1)
        }
      }
      match = literalPattern.exec(segment)
    }

    for (let index = 0; index < rawTokens.length; index += 1) {
      const token = rawTokens[index]
      if (token === undefined) continue
      if (index === 0 && !token.includes('/') && !token.includes('\\') && !token.includes('.')) {
        continue
      }
      addCandidateToken(token, segmentDir, out, isDestructiveDir)
    }
  }
}

/**
 * Extract directly mutated or referenced workspace file paths from a tool execution's name
 * and parsed arguments. Covers file edit/move/rename tools, patch tools, non-`view`
 * `str_replace_editor` calls, and command/script arguments for `bash`, `pwsh`, `persistent-*`,
 * `terminal_send`, and `run_code`.
 * @param toolName - Invoked tool name.
 * @param args - Frozen JSON tool arguments.
 * @returns Deduplicated list of file paths targeted or referenced by the invocation.
 */
export function extractMutatedFilePaths(toolName: string, args: unknown): string[] {
  const normalizedName = toolName.trim().toLowerCase()
  if (!isPlainRecord(args)) return []
  const targets = new Set<string>()

  if (normalizedName === 'str_replace_editor') {
    const command = typeof args.command === 'string' ? args.command.trim().toLowerCase() : ''
    if (command === 'view') return []
    collectPathField(args, targets)
    return [...targets]
  }

  if (FILE_MUTATION_TOOLS.has(normalizedName)) {
    collectPathField(args, targets)
    if (Array.isArray(args.edits)) {
      for (const item of args.edits) {
        if (isPlainRecord(item)) collectPathField(item, targets)
      }
    }
    if (Array.isArray(args.files)) {
      for (const item of args.files) {
        if (typeof item === 'string' && item.trim().length > 0) targets.add(item.trim())
        else if (isPlainRecord(item)) collectPathField(item, targets)
      }
    }
    return [...targets]
  }

  if (PATCH_MUTATION_TOOLS.has(normalizedName)) {
    collectPathField(args, targets)
    for (const key of ['patch', 'diff', 'input', 'content'] as const) {
      const text = args[key]
      if (typeof text === 'string' && text.length > 0) {
        for (const extracted of extractPatchTargetPaths(text)) targets.add(extracted)
      }
    }
    return [...targets]
  }

  if (isCommandOrScriptTool(normalizedName)) {
    const workdir = typeof args.workdir === 'string' && args.workdir.trim().length > 0
      ? args.workdir.trim()
      : typeof args.cwd === 'string' && args.cwd.trim().length > 0
        ? args.cwd.trim()
        : undefined
    for (const key of COMMAND_TEXT_KEYS) {
      const text = args[key]
      if (typeof text === 'string' && text.length > 0) {
        collectCommandTextPaths(text, workdir, targets)
      }
    }
    for (const listKey of ['args', 'argv'] as const) {
      const listValue = args[listKey]
      if (Array.isArray(listValue)) {
        for (const item of listValue) {
          if (typeof item === 'string' && item.trim().length > 0) {
            addCandidateToken(item, workdir, targets, false)
          }
        }
      }
    }
    return [...targets]
  }

  return []
}

/**
 * Determine whether updating `current` to `(nextProtectedGlobs, nextAllowGlobs)` relaxes
 * an already-active `'protected-core'` boundary (removing any protected glob or adding
 * a new allow exception) and therefore requires explicit user confirmation.
 * @param current - Existing root-session boundary state.
 * @param nextProtectedGlobs - Proposed normalized `protectedGlobs`.
 * @param nextAllowGlobs - Proposed normalized `allowGlobs`.
 * @returns True when the proposed update narrows protection or widens `allowGlobs`.
 */
export function isBoundaryRelaxation(
  current: PracticeBoundaryState,
  nextProtectedGlobs: readonly string[],
  nextAllowGlobs: readonly string[],
): boolean {
  if (current.mode !== 'protected-core') return false
  const nextProtected = new Set(nextProtectedGlobs)
  for (const existingProtected of current.protectedGlobs) {
    if (!nextProtected.has(existingProtected)) return true
  }
  const existingAllowed = new Set(current.allowGlobs)
  for (const proposedAllow of nextAllowGlobs) {
    if (!existingAllowed.has(proposedAllow)) return true
  }
  return false
}
