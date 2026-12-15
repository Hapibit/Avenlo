/**
 * Workspace-relative glob normalization, allow-first path matching, symlink
 * containment validation, relaxation detection, and mutating tool/command
 * path extraction for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/matcher
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, join, posix as posixPath, relative, resolve } from 'node:path'
import { PracticeError } from './types.ts'
import type { PracticeBoundaryState } from './types.ts'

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

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toPosixSlashes(value: string): string {
  return value.replaceAll('\\', '/')
}

function isWindowsDrivePath(posixValue: string): boolean {
  return /^[a-zA-Z]:(?:\/|$)/u.test(posixValue)
}

function isAbsolutePosix(value: string): boolean {
  return value.startsWith('/') || isWindowsDrivePath(value)
}

/** Result of normalizing Windows extended/device prefixes and detecting ADS/UNC hazards. */
export interface WindowsPathInspection {
  /** Normalized path with safe `\\?\C:\...` / `\\.\C:\...` / `\\?\UNC\...` prefixes stripped. */
  readonly normalizedPath: string
  /** True when the path uses an extended or device namespace that cannot safely map to a local drive path. */
  readonly isUnsafeDevice: boolean
  /** True when the path targets a UNC share (`\\server\share` or `\\?\UNC\...`). */
  readonly isUnc: boolean
  /** True when the path carries a colon after any Windows drive prefix (NTFS ADS such as `::$DATA`). */
  readonly hasNtfsAds: boolean
}

const WINDOWS_EXTENDED_OR_DEVICE_PREFIX = /^[\\/]{2}[?.][\\/]/u
const WINDOWS_UNC_AFTER_EXTENDED = /^unc[\\/]/iu
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:(?:[\\/]|$)/u
const WINDOWS_DRIVE_COLON = /^[a-zA-Z]:/u
const URI_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u

/**
 * Strip safe Windows extended/device prefixes (`\\?\`, `\\.\`, `\\?\UNC\`) and flag
 * non-drive device namespaces, UNC paths, and NTFS Alternate Data Stream colons (`::$DATA`).
 * @param rawPath - Raw path string from a tool argument or working directory.
 * @returns Structured normalization and hazard flags for fail-closed boundary evaluation.
 */
export function inspectWindowsPathPrefix(rawPath: string): WindowsPathInspection {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return { normalizedPath: '', isUnsafeDevice: false, isUnc: false, hasNtfsAds: false }
  }

  let normalizedPath = trimmed
  let isUnsafeDevice = false
  let isUnc = false

  if (WINDOWS_EXTENDED_OR_DEVICE_PREFIX.test(trimmed)) {
    const rest = trimmed.slice(4)
    if (WINDOWS_UNC_AFTER_EXTENDED.test(rest)) {
      const uncTail = rest.slice(4)
      if (uncTail.length === 0 || !uncTail.includes('\\') && !uncTail.includes('/')) {
        isUnsafeDevice = true
        isUnc = true
      } else {
        normalizedPath = `\\\\${uncTail}`
        isUnc = true
      }
    } else if (WINDOWS_DRIVE_PREFIX.test(rest)) {
      normalizedPath = rest
    } else {
      isUnsafeDevice = true
    }
  } else if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    isUnc = true
  }

  let hasNtfsAds = false
  if (!URI_SCHEME_PREFIX.test(normalizedPath)) {
    const colonSearchRegion = WINDOWS_DRIVE_COLON.test(normalizedPath)
      ? normalizedPath.slice(2)
      : normalizedPath
    hasNtfsAds = colonSearchRegion.includes(':')
  }

  return { normalizedPath, isUnsafeDevice, isUnc, hasNtfsAds }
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

function cachedLstatSync(targetPath: string): LstatResult {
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

/**
 * Normalize and validate a single workspace-relative glob pattern.
 * @param raw - Raw glob string supplied by a caller.
 * @returns Canonical forward-slash glob stripped of redundant `./` or `/` prefixes.
 */
export function normalizeGlobPattern(raw: string): string {
  if (raw.includes('\0')) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: glob 规则不能包含空字符（NUL）')
  }
  const normalized = toPosixSlashes(raw.trim())
    .replace(/^(?:\.\/)+/u, '')
    .replace(/^\/+/u, '')
    .replace(/\/{2,}/gu, '/')
    .replace(/\/+$/u, '')
  if (normalized.length === 0) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: glob 规则不能为空字符串')
  }
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..' || segment === '.')) {
    throw new PracticeError('INVALID_BOUNDARY', `practice: glob 规则「${raw}」不能包含上级或当前目录跳转片段`)
  }
  return normalized
}

/**
 * Normalize, validate, and deduplicate a list of glob patterns.
 * @param patterns - Optional raw glob list.
 * @param options - Validation options (`requiredNonEmpty` rejects empty lists).
 * @returns Deduplicated canonical glob list in first-seen order.
 */
export function normalizeGlobList(
  patterns: readonly string[] | undefined,
  options: { readonly requiredNonEmpty?: boolean } = {},
): string[] {
  const seen = new Set<string>()
  for (const item of patterns ?? []) {
    seen.add(normalizeGlobPattern(item))
  }
  const result = [...seen]
  if (options.requiredNonEmpty === true && result.length === 0) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: 开启 protected-core 至少需要一条有效的 protectedGlobs 规则')
  }
  return result
}

function escapeRegexChar(ch: string): string {
  return /[.+^$()|[\]\\]/u.test(ch) ? `\\${ch}` : ch
}

function globSegmentBodyToRegex(pattern: string): string {
  let index = 0
  let out = ''
  while (index < pattern.length) {
    const ch = pattern.charAt(index)
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        const prevIsStartOrSlash = index === 0 || pattern[index - 1] === '/'
        const nextIndex = index + 2
        if (prevIsStartOrSlash && pattern[nextIndex] === '/') {
          out += '(?:.+/)?'
          index += 3
          continue
        }
        if (prevIsStartOrSlash && nextIndex === pattern.length) {
          out = out.endsWith('/') ? `${out.slice(0, -1)}(?:/.*)?` : `${out}.*`
          index += 2
          continue
        }
        out += '.*'
        index += 2
        continue
      }
      out += '[^/]*'
      index += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      index += 1
      continue
    }
    if (ch === '{') {
      const close = pattern.indexOf('}', index + 1)
      if (close > index + 1) {
        const inner = pattern.slice(index + 1, close)
        if (!inner.includes('{') && inner.includes(',')) {
          const alts = inner
            .split(',')
            .map(part => globSegmentBodyToRegex(part))
            .join('|')
          out += `(?:${alts})`
          index = close + 1
          continue
        }
      }
    }
    out += escapeRegexChar(ch)
    index += 1
  }
  return out
}

const MAX_COMPILED_GLOB_CACHE = 512
const compiledGlobCache = new Map<string, RegExp>()

/**
 * Compile a canonical workspace-relative glob into an anchored regular expression.
 * @param pattern - Normalized glob pattern from {@link normalizeGlobPattern}.
 * @param caseInsensitive - Whether matching ignores ASCII/Unicode case (defaults to `win32`).
 * @returns Compiled regular expression matching normalized relative paths.
 */
export function compileGlob(
  pattern: string,
  caseInsensitive: boolean = process.platform === 'win32',
): RegExp {
  const key = `${caseInsensitive ? 'i' : 's'}\0${pattern}`
  const cached = compiledGlobCache.get(key)
  if (cached !== undefined) return cached
  const normalized = normalizeGlobPattern(pattern)
  const regexBody = globSegmentBodyToRegex(normalized)
  const compiled = new RegExp(`^${regexBody}$`, caseInsensitive ? 'iu' : 'u')
  if (compiledGlobCache.size >= MAX_COMPILED_GLOB_CACHE) {
    const oldest = compiledGlobCache.keys().next().value
    if (oldest !== undefined) compiledGlobCache.delete(oldest)
  }
  compiledGlobCache.set(key, compiled)
  return compiled
}

/**
 * Test whether a normalized relative path matches at least one glob pattern.
 * @param relativePath - Forward-slash workspace-relative path.
 * @param globs - Normalized glob patterns.
 * @returns The first matched glob pattern, or `undefined` when none match.
 */
export function findMatchingGlob(
  relativePath: string,
  globs: readonly string[],
): string | undefined {
  const clean = toPosixSlashes(relativePath)
    .replace(/^(?:\.\/)+/u, '')
    .replace(/^\/+/u, '')
  if (clean.length === 0) return undefined
  for (const glob of globs) {
    if (compileGlob(glob).test(clean)) return glob
  }
  return undefined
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

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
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
    if (depth >= MAX_SYMLINK_DEPTH || visited.has(visitKey)) {
      return {
        currentPath,
        missingDepth,
        loopOrError: true,
        guardTag: '<symlink-loop>',
        guardPath: entryRel ?? nextPath,
        ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
        traversedCandidates,
      }
    }

    let rawLinkTarget: string
    try {
      rawLinkTarget = normalizeReadlinkTarget(readlinkSync(nextPath))
    } catch (error: unknown) {
      // Unreadable symlink target fails closed as a symlink resolution error.
      void error
      return {
        currentPath,
        missingDepth,
        loopOrError: true,
        guardTag: '<symlink-loop>',
        guardPath: entryRel ?? nextPath,
        ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
        traversedCandidates,
      }
    }

    const nextVisited = new Set(visited)
    nextVisited.add(visitKey)
    const targetSplit = splitAnchorAndSegments(rawLinkTarget, currentPath)
    const targetInitial = targetSplit.anchor === currentPath
      ? { currentPath, missingDepth: 0 }
      : resolveRealPathState(targetSplit.anchor)
    if (targetInitial.loopOrError === true) {
      return {
        currentPath,
        missingDepth,
        loopOrError: true,
        guardTag: '<symlink-loop>',
        guardPath: entryRel ?? nextPath,
        ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
        traversedCandidates,
      }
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
        currentPath,
        missingDepth,
        loopOrError: true,
        guardTag: resolvedTarget.guardTag ?? '<symlink-loop>',
        guardPath: resolvedTarget.guardPath ?? entryRel ?? nextPath,
        ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
        traversedCandidates: [...traversedCandidates, ...resolvedTarget.traversedCandidates],
      }
    }
    if (resolvedTarget.guardTag !== undefined) {
      return {
        ...resolvedTarget,
        ...(finalEntryPath !== undefined
          ? { finalEntryPath }
          : resolvedTarget.finalEntryPath === undefined
            ? {}
            : { finalEntryPath: resolvedTarget.finalEntryPath }),
        traversedCandidates: [...traversedCandidates, ...resolvedTarget.traversedCandidates],
      }
    }

    if (realRoot !== undefined && entryRel !== undefined && entryRel !== '.' && entryRel.length > 0) {
      const targetRel = pathWithinRealRoot(realRoot, resolvedTarget.currentPath)
      if (targetRel === undefined || (targetRel === '.' && index === segments.length - 1)) {
        return {
          currentPath: resolvedTarget.currentPath,
          missingDepth: resolvedTarget.missingDepth,
          guardTag: '<workspace-escape>',
          guardPath: entryRel,
          ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
          traversedCandidates: [...traversedCandidates, ...resolvedTarget.traversedCandidates],
        }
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
    ...(finalEntryPath === undefined ? {} : { finalEntryPath }),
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
    ...(walked.loopOrError === true ? { loopOrError: true } : {}),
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
    ...(walked.guardTag === undefined ? {} : { guardTag: walked.guardTag }),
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
      ...(walked.finalEntryPath === undefined ? {} : { entryCandidate: walked.finalEntryPath }),
      traversedCandidates: walked.traversedCandidates,
      guardTag: walked.guardTag,
      ...(walked.guardPath === undefined ? {} : { guardPath: walked.guardPath }),
    }
  }

  const rel = pathWithinRealRoot(realRoot, walked.currentPath)
  const candidate = rel !== undefined && rel.length > 0 && rel !== '.' ? rel : undefined
  return {
    ...(candidate === undefined ? {} : { candidate }),
    ...(walked.finalEntryPath === undefined ? {} : { entryCandidate: walked.finalEntryPath }),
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

  if (rawInspection.isUnc || posixRaw.startsWith('//')) {
    if (!workspaceIsUnc) return { candidates: [] }
    const res = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, trimmed)
    addResolutionCandidates(res, candidates)
    let guardTag = res.guardTag
    let guardPath = res.guardPath
    if (guardTag === undefined) {
      const rootState = resolveRealPathState(baseRoot)
      const realRoot = rootState.loopOrError === true ? baseRoot : rootState.currentPath
      const lexicalTarget = resolve(trimmed)
      const lexicalRel = pathWithinRealRoot(baseRoot, lexicalTarget) ?? pathWithinRealRoot(realRoot, lexicalTarget)
      if (lexicalRel !== undefined && lexicalRel.length > 0 && lexicalRel !== '.') {
        const lexRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, lexicalRel)
        addResolutionCandidates(lexRes, candidates)
        guardTag = lexRes.guardTag
        guardPath = lexRes.guardPath
      }
    }
    return {
      candidates: [...candidates],
      ...(guardTag === undefined ? {} : { guardTag }),
      ...(guardPath === undefined ? {} : { guardPath }),
    }
  }

  if (isWindowsDrivePath(posixRaw)) {
    if (process.platform === 'win32') {
      if (isWindowsDrivePath(posixRoot)) {
        const res = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, trimmed)
        addResolutionCandidates(res, candidates)
        let guardTag = res.guardTag
        let guardPath = res.guardPath
        if (guardTag === undefined) {
          const rootState = resolveRealPathState(baseRoot)
          const realRoot = rootState.loopOrError === true ? baseRoot : rootState.currentPath
          const lexicalTarget = resolve(trimmed)
          const lexicalRel = pathWithinRealRoot(baseRoot, lexicalTarget) ?? pathWithinRealRoot(realRoot, lexicalTarget)
          if (lexicalRel !== undefined && lexicalRel.length > 0 && lexicalRel !== '.') {
            const lexRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, lexicalRel)
            addResolutionCandidates(lexRes, candidates)
            guardTag = lexRes.guardTag
            guardPath = lexRes.guardPath
          }
        }
        return {
          candidates: [...candidates],
          ...(guardTag === undefined ? {} : { guardTag }),
          ...(guardPath === undefined ? {} : { guardPath }),
        }
      }
      return { candidates: [] }
    }
    const normalizedRaw = normalizeWindowsDrivePosixPath(posixRaw)
    if (isWindowsDrivePath(posixRoot) && normalizedRaw.startsWith(`${posixRoot}/`)) {
      const slice = normalizedRaw.slice(posixRoot.length + 1).replace(/^\/+/u, '')
      if (slice.length > 0 && slice !== '.' && !slice.split('/').includes('..')) {
        candidates.add(slice)
      }
    }
    return { candidates: [...candidates] }
  }

  let effectiveBase = baseRoot
  if (effectiveCallerCwd !== undefined) {
    const cwdWalk = resolveEffectiveBaseWalkSync(baseRoot, effectiveCallerCwd)
    if (cwdWalk.guardTag !== undefined) {
      return {
        candidates: [],
        guardTag: cwdWalk.guardTag,
        guardPath: callerCwd ?? effectiveCallerCwd,
      }
    }
    effectiveBase = cwdWalk.currentPath
  }

  if (!posixRaw.startsWith('/')) {
    const res = resolveLexicalOrRealCandidateSync(baseRoot, effectiveBase, trimmed)
    addResolutionCandidates(res, candidates)
    let guardTag = res.guardTag
    let guardPath = res.guardPath
    if (guardTag === undefined) {
      // Win32/tool path resolution collapses `..` lexically before symlink lookup; include the union.
      const lexicalRel = resolveLexicalRelativePath(trimmed, baseRoot, posixRoot, workspaceIsPosixRoot, effectiveCallerCwd)
      if (lexicalRel !== undefined) {
        const lexRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, lexicalRel)
        addResolutionCandidates(lexRes, candidates)
        guardTag = lexRes.guardTag
        guardPath = lexRes.guardPath
      }
    }
    return {
      candidates: [...candidates],
      ...(guardTag === undefined ? {} : { guardTag }),
      ...(guardPath === undefined ? {} : { guardPath }),
    }
  }

  if (!posixRaw.startsWith('//')) {
    const normalizedPosixRaw = posixPath.normalize(posixRaw)
    const rawStripped = posixRaw.replace(/^\/+/u, '').replace(/\/{2,}/gu, '/')
    const normStripped = normalizedPosixRaw.replace(/^\/+/u, '').replace(/\/+$/u, '')
    if (isAbsolutePosix(rawStripped) || isAbsolutePosix(normStripped)) {
      return { candidates: [] }
    }

    if (process.platform !== 'win32' || workspaceIsPosixRoot) {
      const osRes = resolveLexicalOrRealCandidateSync(baseRoot, resolve('/'), posixRaw)
      if (osRes.guardTag !== undefined) {
        addResolutionCandidates(osRes, candidates)
        return {
          candidates: [...candidates],
          guardTag: osRes.guardTag,
          ...(osRes.guardPath === undefined ? {} : { guardPath: osRes.guardPath }),
        }
      }
      if (osRes.candidate !== undefined || osRes.entryCandidate !== undefined || osRes.traversedCandidates.length > 0) {
        addResolutionCandidates(osRes, candidates)
        if (normalizedPosixRaw !== posixRaw) {
          const lexOsRes = resolveLexicalOrRealCandidateSync(baseRoot, resolve('/'), normalizedPosixRaw)
          if (lexOsRes.guardTag !== undefined) {
            addResolutionCandidates(lexOsRes, candidates)
            return {
              candidates: [...candidates],
              guardTag: lexOsRes.guardTag,
              ...(lexOsRes.guardPath === undefined ? {} : { guardPath: lexOsRes.guardPath }),
            }
          }
          addResolutionCandidates(lexOsRes, candidates)
        }
        return { candidates: [...candidates] }
      }
    }

    if (
      normStripped.length > 0
      && normStripped !== '.'
      && normStripped !== posixRoot
      && !normStripped.split('/').includes('..')
      && !isOutOfWorkspaceOsAbsolutePath(posixRaw, posixRoot, baseRoot, rawStripped, workspaceIsPosixRoot)
      && !isOutOfWorkspaceOsAbsolutePath(normalizedPosixRaw, posixRoot, baseRoot, normStripped, workspaceIsPosixRoot)
    ) {
      const virtualRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, rawStripped)
      addResolutionCandidates(virtualRes, candidates)
      let guardTag = virtualRes.guardTag
      let guardPath = virtualRes.guardPath
      if (guardTag === undefined) {
        const foldedVirtual = foldNonEscapingTail(rawStripped.split('/').filter(seg => seg.length > 0 && seg !== '.'))
        if (foldedVirtual !== undefined && foldedVirtual.length > 0 && foldedVirtual !== rawStripped) {
          const lexVirtualRes = resolveLexicalOrRealCandidateSync(baseRoot, baseRoot, foldedVirtual)
          addResolutionCandidates(lexVirtualRes, candidates)
          guardTag = lexVirtualRes.guardTag
          guardPath = lexVirtualRes.guardPath
        }
      }
      return {
        candidates: [...candidates],
        ...(guardTag === undefined ? {} : { guardTag }),
        ...(guardPath === undefined ? {} : { guardPath }),
      }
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
  const rawInspection = inspectWindowsPathPrefix(rawPath)
  if (rawInspection.isUnsafeDevice) {
    return {
      protected: true,
      matchedPath: rawPath,
      matchedGlob: '<windows-device-path>',
    }
  }
  if (rawInspection.hasNtfsAds) {
    return {
      protected: true,
      matchedPath: rawPath,
      matchedGlob: '<windows-ads-path>',
    }
  }
  if (callerCwd !== undefined && callerCwd.trim() !== '') {
    const cwdInspection = inspectWindowsPathPrefix(callerCwd)
    if (cwdInspection.isUnsafeDevice) {
      return {
        protected: true,
        matchedPath: callerCwd,
        matchedGlob: '<windows-device-path>',
      }
    }
    if (cwdInspection.hasNtfsAds) {
      return {
        protected: true,
        matchedPath: callerCwd,
        matchedGlob: '<windows-ads-path>',
      }
    }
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
  if (rootBroken) {
    return {
      protected: true,
      matchedPath: rawPath,
      matchedGlob: '<workspace-root-error>',
    }
  }

  let realRoot: string | undefined
  if (rootExists) {
    const resolvedRoot = resolveRealPathState(baseRoot)
    if (resolvedRoot.loopOrError === true || resolvedRoot.missingDepth > 0) {
      return {
        protected: true,
        matchedPath: rawPath,
        matchedGlob: '<workspace-root-error>',
      }
    }
    realRoot = resolvedRoot.currentPath

    if (effectiveCallerCwd !== undefined) {
      const resolvedCwd = resolveEffectiveBaseWalkSync(baseRoot, effectiveCallerCwd)
      if (resolvedCwd.guardTag === '<symlink-loop>') {
        return {
          protected: true,
          matchedPath: callerCwd ?? effectiveCallerCwd,
          matchedGlob: '<symlink-loop>',
        }
      }
      if (resolvedCwd.guardTag === '<workspace-escape>' || pathWithinRealRoot(realRoot, resolvedCwd.currentPath) === undefined) {
        return {
          protected: true,
          matchedPath: callerCwd ?? effectiveCallerCwd,
          matchedGlob: '<workspace-escape>',
        }
      }
    }
  }

  const evaluation = collectWorkspaceCandidatesSync(rawInspection.normalizedPath, effectiveWorkspaceRoot, effectiveCallerCwd)
  if (evaluation.guardTag !== undefined) {
    return {
      protected: true,
      matchedPath: evaluation.guardPath ?? rawPath,
      matchedGlob: evaluation.guardTag,
    }
  }
  if (evaluation.candidates.length === 0) {
    if (rawInspection.isUnc) {
      return {
        protected: true,
        matchedPath: rawPath,
        matchedGlob: '<windows-unc-path>',
      }
    }
    return { protected: false }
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

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '\'' | '"' | '`' | undefined

  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed.length > 0) tokens.push(trimmed)
    current = ''
  }

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === undefined) break
    if (quote !== undefined) {
      if (ch === '\\' && quote !== '\'' && i + 1 < segment.length && segment[i + 1] === quote) {
        current += quote
        i += 1
        continue
      }
      if (ch === quote) {
        quote = undefined
        continue
      }
      current += ch
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (/\s|[(),<>]/u.test(ch)) {
      flush()
      continue
    }
    current += ch
  }
  flush()
  return tokens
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

/**
 * Determine whether a normalized workspace path refers to a test or spec file.
 * @param filePath - Relative workspace file path.
 * @returns True when the file is recognized as a test suite.
 */
export function isTestFilePath(filePath: string): boolean {
  const lower = toPosixSlashes(filePath.trim()).toLowerCase()
  if (/(?:^|\/)(?:__tests__|tests)\//u.test(lower)) return true
  if (/\.(?:spec|test)\.[a-z0-9]+$/u.test(lower)) return true
  if (/_test\.go$/u.test(lower)) return true
  if (/(?:^|\/)test_[^/]+\.py$/u.test(lower) || /_test\.py$/u.test(lower)) return true
  return false
}

const GLOBAL_PATTERN_CACHE = new WeakMap<readonly RegExp[], readonly RegExp[]>()

function toGlobalPatterns(patterns: readonly RegExp[]): readonly RegExp[] {
  const cached = GLOBAL_PATTERN_CACHE.get(patterns)
  if (cached !== undefined) return cached
  const compiled = patterns.map((pattern) => {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    return new RegExp(pattern.source, flags)
  })
  GLOBAL_PATTERN_CACHE.set(patterns, compiled)
  return compiled
}

function countPatternMatches(text: string, patterns: readonly RegExp[]): number {
  let total = 0
  for (const global of toGlobalPatterns(patterns)) {
    const matches = text.match(global)
    if (matches !== null) total += matches.length
  }
  return total
}

const SKIP_PATTERNS: readonly RegExp[] = [
  /\.(?:skip|todo)\s*\(/u,
  /\b(?:xit|xdescribe|xtest)\s*\(/u,
  /\bt\.(?:Skip|SkipNow)\s*\(/u,
  /@pytest\.mark\.skip\b/u,
  /@unittest\.skip\b/u,
  /#\[ignore(?:\s*\(|\])/u,
]

const ASSERTION_PATTERNS: readonly RegExp[] = [
  /\bexpect\s*\(/u,
  /\bassert\.(?:[A-Za-z_])/u,
  /\bassert\s+(?!True\b)/u,
  /\bassert(?:Equal|StrictEqual|DeepStrictEqual|Throws|Rejects|Match)\b/u,
  /\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/u,
  /\brequire\.(?:[A-Za-z_])/u,
  /\bassert_(?:eq|ne)!\s*\(/u,
  /\bassert!\s*\(/u,
]

const SIMPLE_LITERAL = "(?:-?\\d+(?:\\.\\d+)?|true|false|null|undefined|'[^']*?'|\"[^\"]*?\")"
const ASSERT_LITERAL_TAUTOLOGY = new RegExp(
  `\\bassert\\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\\(\\s*${SIMPLE_LITERAL}\\s*,\\s*${SIMPLE_LITERAL}\\s*\\)`,
  'u',
)

const TAUTOLOGY_PATTERNS: readonly RegExp[] = [
  /\bexpect\(\s*-?\d+(?:\.\d+)?\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*-?\d+(?:\.\d+)?\s*\)/u,
  /\bexpect\(\s*(?:'[^']*?'|"[^"]*?"|`[^`$]*?`)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:'[^']*?'|"[^"]*?"|`[^`$]*?`)\s*\)/u,
  /\bexpect\(\s*(?:true|false|null|undefined)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*(?:true|false|null|undefined)\s*\)/u,
  /\bexpect\(\s*(?:\[\s*\]|\{\s*\})\s*\)\s*\.(?:toEqual|toStrictEqual)\(\s*(?:\[\s*\]|\{\s*\})\s*\)/u,
  /\bexpect\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/u,
  /\bexpect\s*\([^)]*\)\s*\.toBeDefined\s*\(\s*\)/u,
  /\bexpect\(\s*(?:true|-?[1-9]\d*(?:\.\d+)?|'[^']+'|"[^"]+"|`[^`$]+`|\[\s*\]|\{\s*\})\s*\)\s*\.toBeTruthy\(\s*\)/u,
  /\bexpect\(\s*(?:false|0|''|""|``|null|undefined|NaN)\s*\)\s*\.toBeFalsy\(\s*\)/u,
  /\bexpect\(\s*null\s*\)\s*\.toBeNull\(\s*\)/u,
  /\bexpect\(\s*undefined\s*\)\s*\.toBeUndefined\(\s*\)/u,
  /\bexpect\s*\([^)]*\)\s*\.toEqual\(\s*expect\.anything\(\s*\)\s*\)/u,
  ASSERT_LITERAL_TAUTOLOGY,
  /^\s*assert\s+(?:True\b|(-?\d+(?:\.\d+)?|'[^']*?'|"[^"]*?")\s*==\s*\1\b)/mu,
  /\bassert_eq!\(\s*(?:-?\d+(?:\.\d+)?|true|false|'[^']*?'|"[^"]*?")\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|'[^']*?'|"[^"]*?")\s*\)/u,
  /\bassert!\(\s*true\s*\)/u,
]

/**
 * Result of comparing test file contents before and after an AI edit to catch weakened suites.
 */
export interface TestWeakeningVerdict {
  readonly weakened: boolean
  readonly reason?: 'added-test-skip' | 'removed-assertions' | 'trivial-tautology-assertion'
  readonly detail?: string
}

/**
 * Inspect an edit to a test file and reject skips, deleted assertions, or tautological assertions.
 * @param oldContent - Existing test file contents (empty string when creating a new test file).
 * @param newContent - Proposed candidate test file contents.
 * @returns Verdict indicating whether the edit weakens verification coverage.
 */
export function detectTestWeakening(oldContent: string, newContent: string): TestWeakeningVerdict {
  const prevSkips = countPatternMatches(oldContent, SKIP_PATTERNS)
  const nextSkips = countPatternMatches(newContent, SKIP_PATTERNS)
  if (nextSkips > prevSkips) {
    return {
      weakened: true,
      reason: 'added-test-skip',
      detail: 'Test file edits cannot add .skip / .todo / xit / @pytest.mark.skip / #[ignore] markers.',
    }
  }

  const prevTautologies = countPatternMatches(oldContent, TAUTOLOGY_PATTERNS)
  const nextTautologies = countPatternMatches(newContent, TAUTOLOGY_PATTERNS)
  if (nextTautologies > prevTautologies) {
    return {
      weakened: true,
      reason: 'trivial-tautology-assertion',
      detail: 'Test file edits cannot introduce trivial tautology assertions (e.g. expect(true).toBe(true)).',
    }
  }

  const prevAssertions = countPatternMatches(oldContent, ASSERTION_PATTERNS)
  const nextAssertions = countPatternMatches(newContent, ASSERTION_PATTERNS)
  if (prevAssertions > 0 && nextAssertions < prevAssertions) {
    return {
      weakened: true,
      reason: 'removed-assertions',
      detail: `Test edit reduced assertion count from ${String(prevAssertions)} to ${String(nextAssertions)}.`,
    }
  }

  return { weakened: false }
}

const DISALLOWED_COMMAND_CHARS = new Set([
  ';', '&', '|', '>', '<', '`',
  '(', ')', '@', '{', '}',
  '\u201c', '\u201d', '\u2018', '\u2019',
  '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212', '\uff0d',
])
const CODE_EVAL_FLAGS = new Set([
  '-e', '--eval', '-c', '--exec', '-exec', '--inspect', '--inspect-brk', '-w', '--watch', '-u', '--update', '--ui',
  '--fix', '-o', '--override-ini', '--config', '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--setupfiles', '--setupfilesafterenv', '--globalsetup', '--globalteardown',
  '--preload', '--test-preload', '--conftest', '-p', '--print',
  '-toolexec', '--toolexec', '--init-script', '--property', '--test-reporter', '--test-reporter-destination',
])
const CODE_EVAL_FLAG_PREFIXES = [
  '--outputfile', '--watch', '--update',
  '-e=', '--eval=', '--exec=', '-exec=', '-p=', '--print=', '--inspect=', '--inspect-brk=', '-o=', '--override-ini=',
  '--config=', '--require=', '--import=', '--loader=', '--experimental-loader=',
  '--setupfiles=', '--setupfilesafterenv=', '--globalsetup=', '--globalteardown=',
  '--preload=', '--test-preload=', '--conftest=', '-r=', '-c=',
  '-toolexec=', '--toolexec=', '--init-script=', '/p:', '/property:', '-p:', '-property:', '--property=',
  '--test-reporter=', '--test-reporter-destination=',
] as const

const NODE_TEST_BOOLEAN_FLAGS = new Set([
  '--test',
  '--test-only',
  '--test-force-exit',
  '--experimental-strip-types',
  '--enable-source-maps',
  '--no-warnings',
  '--experimental-test-coverage',
])

const NODE_TEST_VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
])

function isSafeNodeTestTarget(rawTarget: string): boolean {
  const inspected = inspectWindowsPathPrefix(rawTarget)
  if (inspected.isUnsafeDevice || inspected.isUnc || inspected.hasNtfsAds) return false
  const posixTarget = toPosixSlashes(inspected.normalizedPath)
  if (posixTarget.length === 0 || posixTarget.startsWith('/') || isWindowsDrivePath(posixTarget)) return false
  const rawSegments = posixTarget.split('/').filter(seg => seg.length > 0 && seg !== '.')
  if (rawSegments.some(seg => seg === '..')) return false
  const normalized = posixPath.normalize(posixTarget)
  if (normalized === '..' || normalized.startsWith('../')) return false
  return isTestFilePath(normalized)
}

function isPureNodeTestCommand(tokens: readonly string[], lowerTokens: readonly string[]): boolean {
  let sawTestFlag = false
  let afterDoubleDash = false
  const targets: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i]
    const lower = lowerTokens[i]
    if (raw === undefined || lower === undefined) continue
    if (!afterDoubleDash && lower === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && lower.startsWith('-')) {
      if (lower === '--test') {
        sawTestFlag = true
        continue
      }
      if (NODE_TEST_BOOLEAN_FLAGS.has(lower)) {
        continue
      }
      const eqIdx = lower.indexOf('=')
      if (eqIdx > 0) {
        const flagName = lower.slice(0, eqIdx)
        if (NODE_TEST_VALUE_FLAGS.has(flagName)) continue
        return false
      }
      if (NODE_TEST_VALUE_FLAGS.has(lower)) {
        if (i + 1 >= tokens.length) return false
        i += 1
        continue
      }
      return false
    }
    targets.push(raw)
  }
  return sawTestFlag && targets.length > 0 && targets.every(isSafeNodeTestTarget)
}

function hasForbiddenShellSyntax(command: string): boolean {
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (ch === undefined) break
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return true
    if (DISALLOWED_COMMAND_CHARS.has(ch)) return true
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) return true
  }
  return false
}

/**
 * Determine whether a single shell command is a strict, unchained, whitelisted test runner invocation.
 * Rejects chaining, piping, redirection, subshells, newlines, code-eval flags, and arbitrary binaries
 * such as `echo ready`.
 * @param command - Raw command string passed to a process execution tool.
 * @returns True only when the command strictly matches a whitelisted test runner invocation.
 */
export function isPureTestCommand(command: string): boolean {
  const trimmed = command.trim()
  if (trimmed.length === 0 || hasForbiddenShellSyntax(trimmed)) return false
  const tokens = tokenizeSegment(trimmed)
  if (tokens.length === 0) return false

  const lowerTokens = tokens.map(token => token.toLowerCase())
  for (const token of lowerTokens) {
    if (CODE_EVAL_FLAGS.has(token)) return false
    if (CODE_EVAL_FLAG_PREFIXES.some(prefix => token.startsWith(prefix))) return false
  }

  const t0 = lowerTokens[0] ?? ''
  const t1 = lowerTokens[1] ?? ''
  const t2 = lowerTokens[2] ?? ''

  if (t0 === 'vitest') return t1 !== 'watch' && t1 !== 'ui'
  if (t0 === 'pytest' || t0 === 'jest' || t0 === 'ctest') return true
  if (t0 === 'go' && t1 === 'test') return true
  if (t0 === 'cargo' && t1 === 'test') return true
  if (t0 === 'node') return isPureNodeTestCommand(tokens, lowerTokens)
  if (t0 === 'dotnet' && t1 === 'test') return true
  if ((t0 === 'mvn' || t0 === 'gradle' || t0 === './gradlew') && t1 === 'test') return true
  if ((t0 === 'python' || t0 === 'python3') && t1 === '-m' && t2 === 'pytest') return true
  if (t0 === 'uv' && t1 === 'run' && t2 === 'pytest') return true
  if ((t0 === 'pnpm' || t0 === 'npm' || t0 === 'yarn') && (t1 === 'test' || (t1 === 'run' && t2 === 'test'))) return true
  if (t0 === 'pnpm' && t1 === 'exec' && (t2 === 'vitest' || t2 === 'jest')) {
    return t2 !== 'vitest' || (lowerTokens[3] !== 'watch' && lowerTokens[3] !== 'ui')
  }
  if (t0 === 'npx' && (t1 === 'vitest' || t1 === 'jest' || t1 === 'pytest')) {
    return t1 !== 'vitest' || (t2 !== 'watch' && t2 !== 'ui')
  }
  return false
}

/**
 * Extract the primary command string when invoking a direct synchronous process execution tool (`bash`, `pwsh`).
 * Rejects interactive PTY/terminal streams (`terminal_send`) and background/detached jobs because
 * protected file verification runs upon synchronous tool settlement.
 * @param toolName - Invoked tool name.
 * @param args - Tool arguments object.
 * @returns Single command text string, if applicable.
 */
export function extractCommandTextFromArgs(toolName: string, args: unknown): string | undefined {
  const normalized = toolName.trim().toLowerCase()
  if (normalized !== 'bash' && normalized !== 'pwsh') return undefined
  if (!isPlainRecord(args)) return undefined
  if (args.run_in_background === true || args.background === true || args.detached === true) return undefined
  if (args.sandbox_permissions !== undefined) return undefined
  const raw = args.command
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined
}
