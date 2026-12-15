/**
 * Workspace containment validation, raw-test workdir checks, and deterministic candidate
 * file-content reconstruction for edit/patch/write/move tools under `avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/tools-patch
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, posix as posixPath, relative, resolve, sep } from 'node:path'
import {
  canonicalRealpathSync,
  inspectWindowsPathPrefix,
  isTestFilePath,
} from './matcher.ts'

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInsideLexicalRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Resolve a raw tool file path against `workspaceRoot` and `callerCwd`, checking lexical
 * containment, symlink traversal, Windows device prefixes, and NTFS alternate data streams.
 * @param workspaceRoot - Canonical or lexical workspace root directory.
 * @param callerCwd - Effective working directory of the calling agent/subagent.
 * @param rawPath - Raw path argument supplied to a tool call.
 * @returns Resolved absolute path and symlink traversal flag, or `undefined` when outside root or unsafe.
 */
export function resolveWorkspaceFileStatus(
  workspaceRoot: string,
  callerCwd: string | undefined,
  rawPath: string,
): {
  readonly absPath: string
  readonly lexicalAbsPath: string
  readonly canonicalRelPath: string
  readonly throughSymlink: boolean
} | undefined {
  const rawInspection = inspectWindowsPathPrefix(rawPath)
  if (rawInspection.normalizedPath.length === 0 || rawInspection.isUnsafeDevice || rawInspection.hasNtfsAds) {
    return undefined
  }
  const rootInspection = inspectWindowsPathPrefix(workspaceRoot)
  if (rootInspection.normalizedPath.length === 0 || rootInspection.isUnsafeDevice) {
    return undefined
  }
  if (rawInspection.isUnc && !rootInspection.isUnc) {
    return undefined
  }

  let effectiveCallerCwd: string | undefined
  if (callerCwd !== undefined && callerCwd.trim().length > 0) {
    const cwdInspection = inspectWindowsPathPrefix(callerCwd)
    if (cwdInspection.isUnsafeDevice || cwdInspection.hasNtfsAds || (cwdInspection.isUnc && !rootInspection.isUnc)) {
      return undefined
    }
    effectiveCallerCwd = cwdInspection.normalizedPath
  }

  const trimmed = rawInspection.normalizedPath
  const lexicalRoot = resolve(rootInspection.normalizedPath)
  const baseDir = effectiveCallerCwd !== undefined && isInsideLexicalRoot(lexicalRoot, resolve(effectiveCallerCwd))
    ? resolve(effectiveCallerCwd)
    : lexicalRoot

  let canonicalRoot: string
  try {
    canonicalRoot = canonicalRealpathSync(lexicalRoot)
  } catch {
    canonicalRoot = lexicalRoot
  }

  let throughSymlink = false
  let candidateAbs: string
  let lexicalAbsPath: string

  const resolveDotDotAware = (startDir: string, segments: readonly string[]): string | undefined => {
    let current = startDir
    for (const seg of segments) {
      if (seg.length === 0 || seg === '.') continue
      if (seg === '..') {
        try {
          const stats = lstatSync(current)
          if (stats.isSymbolicLink()) {
            throughSymlink = true
            const real = canonicalRealpathSync(current)
            if (!isInsideLexicalRoot(canonicalRoot, real)) return undefined
            current = real
          }
        } catch (error: unknown) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
          if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
        }
        current = dirname(current)
        if (!isInsideLexicalRoot(canonicalRoot, current) && !isInsideLexicalRoot(lexicalRoot, current)) {
          return undefined
        }
        continue
      }
      current = resolve(current, seg)
      try {
        const stats = lstatSync(current)
        if (stats.isSymbolicLink()) {
          throughSymlink = true
          const real = canonicalRealpathSync(current)
          if (!isInsideLexicalRoot(canonicalRoot, real)) return undefined
          current = real
        }
      } catch (error: unknown) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      }
    }
    return current
  }

  if (isAbsolute(trimmed)) {
    const abs = resolve(trimmed)
    if (isInsideLexicalRoot(lexicalRoot, abs)) {
      lexicalAbsPath = abs
    } else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      lexicalAbsPath = resolve(lexicalRoot, trimmed.replace(/^\/+/u, ''))
    } else {
      return undefined
    }
    const rawSegs = trimmed.split(/[\\/]+/u)
    if (rawSegs.includes('..')) {
      const normalizedRoot = lexicalRoot.replace(/\\/gu, '/').replace(/\/+$/u, '')
      const normalizedTrimmed = trimmed.replace(/\\/gu, '/')
      const matchesRootPrefix = process.platform === 'win32'
        ? normalizedTrimmed.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)
        : normalizedTrimmed.startsWith(`${normalizedRoot}/`)
      const startSegs = matchesRootPrefix
        ? normalizedTrimmed.slice(normalizedRoot.length + 1).split('/')
        : trimmed.startsWith('/') && !trimmed.startsWith('//')
          ? trimmed.replace(/^\/+/u, '').split('/')
          : undefined
      if (startSegs === undefined) return undefined
      const walked = resolveDotDotAware(lexicalRoot, startSegs)
      if (walked === undefined) return undefined
      candidateAbs = walked
    } else {
      candidateAbs = lexicalAbsPath
    }
  } else {
    lexicalAbsPath = resolve(baseDir, trimmed)
    const rawSegs = trimmed.split(/[\\/]+/u)
    if (rawSegs.includes('..')) {
      const walked = resolveDotDotAware(baseDir, rawSegs)
      if (walked === undefined) return undefined
      candidateAbs = walked
    } else {
      candidateAbs = lexicalAbsPath
    }
  }
  if (!isInsideLexicalRoot(lexicalRoot, lexicalAbsPath)) return undefined
  if (!isInsideLexicalRoot(lexicalRoot, candidateAbs) && !isInsideLexicalRoot(canonicalRoot, candidateAbs)) {
    return undefined
  }

  let cursor = candidateAbs
  let canonicalCandidateAbs: string | undefined
  while (true) {
    try {
      const stats = lstatSync(cursor)
      if (stats.isSymbolicLink()) throughSymlink = true
      const real = canonicalRealpathSync(cursor)
      if (!isInsideLexicalRoot(canonicalRoot, real)) return undefined
      if (canonicalCandidateAbs === undefined) {
        canonicalCandidateAbs = cursor === candidateAbs
          ? real
          : resolve(real, relative(cursor, candidateAbs))
      }
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    }
    if (relative(lexicalRoot, cursor) === '' || relative(canonicalRoot, cursor) === '') break
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  const finalAbsPath = canonicalCandidateAbs ?? candidateAbs
  const rawCanonicalRel = relative(canonicalRoot, finalAbsPath).split(sep).join('/')
  const canonicalRelPath = rawCanonicalRel.length > 0 && !rawCanonicalRel.startsWith('../') && rawCanonicalRel !== '..'
    ? rawCanonicalRel
    : relative(lexicalRoot, lexicalAbsPath).split(sep).join('/')
  return { absPath: finalAbsPath, lexicalAbsPath, canonicalRelPath, throughSymlink }
}

/**
 * Verify that an explicit raw-process invocation (`bash`/`pwsh`) does not specify a working
 * directory escaping the root workspace or resolving through symlinks/junctions.
 * @param workspaceRoot - Canonicalized or resolved root workspace path for the session.
 * @param callerCwd - Effective working directory of the invoking agent/subagent.
 * @param args - Tool argument payload (optionally carrying `workdir` or `cwd`).
 * @returns True only when caller and explicit workdir stay strictly inside `workspaceRoot`.
 */
export function isRawTestWorkdirAllowed(
  workspaceRoot: string | undefined,
  callerCwd: string | undefined,
  args: unknown,
): boolean {
  if (workspaceRoot === undefined) return false
  if (callerCwd !== undefined) {
    const callerStatus = resolveWorkspaceFileStatus(workspaceRoot, undefined, callerCwd)
    if (callerStatus === undefined || callerStatus.throughSymlink) return false
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return true
  const record = args as Record<string, unknown>
  for (const key of ['workdir', 'cwd'] as const) {
    const rawDir = record[key]
    if (rawDir === undefined) continue
    if (typeof rawDir !== 'string' || rawDir.trim().length === 0) return false
    const resolved = resolveWorkspaceFileStatus(workspaceRoot, callerCwd, rawDir)
    if (resolved === undefined || resolved.throughSymlink) return false
  }
  return true
}

function buildLfNormalizedIndex(raw: string): {
  readonly normalized: string
  readonly rawOffsets: readonly number[]
} {
  let normalized = ''
  const rawOffsets: number[] = []
  for (let i = 0; i < raw.length; i += 1) {
    rawOffsets.push(i)
    if (raw[i] === '\r' && raw[i + 1] === '\n') {
      normalized += '\n'
      i += 1
    } else {
      normalized += raw[i] ?? ''
    }
  }
  rawOffsets.push(raw.length)
  return { normalized, rawOffsets }
}

function applyStringReplace(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string | undefined {
  if (oldText.length === 0) return undefined
  if (content.includes(oldText)) {
    const firstIdx = content.indexOf(oldText)
    if (!replaceAll && content.indexOf(oldText, firstIdx + oldText.length) !== -1) {
      return undefined
    }
    if (replaceAll) return content.split(oldText).join(newText)
    return content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length)
  }

  if (!content.includes('\r\n') && !oldText.includes('\r\n')) {
    return undefined
  }
  const { normalized, rawOffsets } = buildLfNormalizedIndex(content)
  const normOld = oldText.replaceAll('\r\n', '\n')
  if (normOld.length === 0 || !normalized.includes(normOld)) return undefined

  const matches: Array<{ readonly start: number; readonly end: number }> = []
  let searchFrom = 0
  while (searchFrom <= normalized.length - normOld.length) {
    const found = normalized.indexOf(normOld, searchFrom)
    if (found === -1) break
    matches.push({ start: found, end: found + normOld.length })
    searchFrom = found + normOld.length
  }
  if (matches.length === 0 || (!replaceAll && matches.length > 1)) return undefined

  const useCrlf = content.includes('\r\n')
  const normNew = newText.replaceAll('\r\n', '\n')
  const adaptedNew = useCrlf ? normNew.replaceAll('\n', '\r\n') : normNew

  let out = ''
  let rawCursor = 0
  for (const span of replaceAll ? matches : matches.slice(0, 1)) {
    const rawStart = rawOffsets[span.start] ?? rawCursor
    const rawEnd = rawOffsets[span.end] ?? content.length
    out += content.slice(rawCursor, rawStart) + adaptedNew
    rawCursor = rawEnd
  }
  out += content.slice(rawCursor)
  return out
}

function splitLinesWithEndings(content: string): Array<{ text: string; eol: string }> {
  const segments: Array<{ text: string; eol: string }> = []
  let lineStart = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\r' && content[i + 1] === '\n') {
      segments.push({ text: content.slice(lineStart, i), eol: '\r\n' })
      i += 1
      lineStart = i + 1
    } else if (content[i] === '\n') {
      segments.push({ text: content.slice(lineStart, i), eol: '\n' })
      lineStart = i + 1
    }
  }
  segments.push({ text: content.slice(lineStart), eol: '' })
  return segments
}

function applyLineInsert(oldContent: string, insertLine: number, newStr: string): string | undefined {
  if (!Number.isSafeInteger(insertLine) || insertLine < 0) return undefined
  const segments = splitLinesWithEndings(oldContent)
  if (insertLine > segments.length) return undefined
  const defaultEol = oldContent.includes('\r\n') ? '\r\n' : '\n'
  const insertedTexts = newStr.replaceAll('\r\n', '\n').split('\n')

  if (insertLine === segments.length) {
    const lastExisting = segments[segments.length - 1]
    if (lastExisting !== undefined) {
      lastExisting.eol = defaultEol
    }
    const appended = insertedTexts.map((text, idx) => ({
      text,
      eol: idx < insertedTexts.length - 1 ? defaultEol : '',
    }))
    segments.push(...appended)
  } else {
    const middle = insertedTexts.map(text => ({ text, eol: defaultEol }))
    segments.splice(insertLine, 0, ...middle)
  }
  return segments.map(seg => seg.text + seg.eol).join('')
}

function normalizePatchFilePath(raw: string): string {
  const withoutTab = raw.split('\t')[0] ?? raw
  const cleaned = withoutTab.trim().replace(/^["']|["']$/gu, '').replace(/\\/gu, '/').replace(/^[ab]\//u, '').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
  if (cleaned.length === 0) return ''
  const normalized = posixPath.normalize(cleaned).replace(/^\/+/u, '')
  return normalized === '.' ? '' : normalized
}

function patchMatchesTargetPath(patchPath: string, absPath: string): boolean {
  const normPatch = normalizePatchFilePath(patchPath)
  const normAbs = absPath.replace(/\\/gu, '/')
  if (normPatch.length === 0) return false
  if (process.platform === 'win32') {
    const pLower = normPatch.toLowerCase()
    const aLower = normAbs.toLowerCase()
    return aLower === pLower || aLower.endsWith(`/${pLower}`)
  }
  return normAbs === normPatch || normAbs.endsWith(`/${normPatch}`)
}

function matchTargetAbsPath(patchPath: string, targetAbsPaths: readonly string[]): string | undefined {
  for (const absPath of targetAbsPaths) {
    if (patchMatchesTargetPath(patchPath, absPath)) return absPath
  }
  return undefined
}

function patchMatchesAnyTarget(patchPath: string, targetAbsPaths: readonly string[]): boolean {
  return matchTargetAbsPath(patchPath, targetAbsPaths) !== undefined
}

function resolveSiblingPathFromTarget(
  sourceRaw: string,
  targetRaw: string,
  targetAbsPath: string,
): string | undefined {
  const normSrc = normalizePatchFilePath(sourceRaw)
  const normDst = normalizePatchFilePath(targetRaw)
  if (normSrc.length === 0 || normDst.length === 0 || normSrc === '..' || normSrc.startsWith('../')) return undefined
  if (normDst === '..' || normDst.startsWith('../')) return undefined
  const normAbs = targetAbsPath.replace(/\\/gu, '/')
  const cmpAbs = process.platform === 'win32' ? normAbs.toLowerCase() : normAbs
  const cmpDst = process.platform === 'win32' ? normDst.toLowerCase() : normDst
  let rootPrefix: string | undefined
  if (cmpAbs.endsWith(`/${cmpDst}`)) {
    rootPrefix = targetAbsPath.slice(0, targetAbsPath.length - normDst.length - 1)
  } else if (cmpAbs === cmpDst) {
    rootPrefix = dirname(targetAbsPath)
  }
  if (rootPrefix === undefined || rootPrefix.length === 0) return undefined
  const candidate = resolve(rootPrefix, normSrc)
  const rel = relative(rootPrefix, candidate)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return undefined
  try {
    const realRoot = canonicalRealpathSync(rootPrefix)
    if (!existsSync(candidate)) return undefined
    const stats = lstatSync(candidate)
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined
    const realCandidate = canonicalRealpathSync(candidate)
    const realRel = relative(realRoot, realCandidate)
    if (realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../') || isAbsolute(realRel)) return undefined
    return realCandidate
  } catch {
    return undefined
  }
}

interface ParsedPatchHunk {
  readonly oldStart?: number
  readonly hasCounts: boolean
  oldRemaining: number
  newRemaining: number
  readonly ops: Array<{ readonly kind: ' ' | '-' | '+'; readonly text: string }>
}

function parseHunkHeader(line: string): ParsedPatchHunk | undefined {
  const countsMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u.exec(line)
  if (countsMatch !== null) {
    const oldStart = Number.parseInt(countsMatch[1] ?? '1', 10)
    const oldCount = countsMatch[2] === undefined ? 1 : Number.parseInt(countsMatch[2], 10)
    const newCount = countsMatch[4] === undefined ? 1 : Number.parseInt(countsMatch[4], 10)
    return { oldStart, hasCounts: true, oldRemaining: oldCount, newRemaining: newCount, ops: [] }
  }
  if (/^@@(?:\s|$)/u.test(line)) {
    return { hasCounts: false, oldRemaining: 0, newRemaining: 0, ops: [] }
  }
  return undefined
}

function applyParsedHunks(
  oldContent: string,
  hunks: readonly ParsedPatchHunk[],
): string | undefined {
  if (hunks.length === 0) return oldContent
  const lineSep = oldContent.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = /\r?\n$/u.test(oldContent)
  const lines = oldContent.split(/\r?\n/u)
  if (hadTrailingNewline && lines[lines.length - 1] === '') lines.pop()

  let cursor = 0
  let offsetDelta = 0
  for (const hunk of hunks) {
    const oldSeq: string[] = []
    const newSeq: string[] = []
    for (const op of hunk.ops) {
      if (op.kind === ' ' || op.kind === '-') oldSeq.push(op.text)
      if (op.kind === ' ' || op.kind === '+') newSeq.push(op.text)
    }
    let matchIndex = -1
    if (oldSeq.length === 0) {
      matchIndex = hunk.oldStart === undefined
        ? cursor
        : Math.max(0, Math.min(lines.length, hunk.oldStart - 1 + offsetDelta))
    } else if (hunk.oldStart !== undefined) {
      const expected = Math.max(0, hunk.oldStart - 1 + offsetDelta)
      if (
        expected + oldSeq.length <= lines.length
        && oldSeq.every((expectedLine, idx) => lines[expected + idx] === expectedLine)
      ) {
        matchIndex = expected
      }
    } else {
      const matches: number[] = []
      for (let idx = cursor; idx <= lines.length - oldSeq.length; idx += 1) {
        if (oldSeq.every((expectedLine, j) => lines[idx + j] === expectedLine)) {
          matches.push(idx)
          if (matches.length > 1) break
        }
      }
      if (matches.length === 1 && matches[0] !== undefined) {
        matchIndex = matches[0]
      }
    }
    if (matchIndex < cursor || matchIndex < 0 || matchIndex + oldSeq.length > lines.length) {
      return undefined
    }
    lines.splice(matchIndex, oldSeq.length, ...newSeq)
    offsetDelta += newSeq.length - oldSeq.length
    cursor = matchIndex + newSeq.length
  }
  const joined = lines.join(lineSep)
  return hadTrailingNewline ? `${joined}${lineSep}` : joined
}

function reconstructPatchContent(
  patchText: string,
  oldContent: string | undefined,
  targetAbsPaths: readonly string[],
): { readonly known: true; readonly oldContent: string | undefined; readonly newContent: string } | { readonly known: false } {
  const lines = patchText.split(/\r?\n/u)
  let inTargetSection = false
  let sectionKind: 'delete' | 'add' | 'update' | undefined
  let targetSectionKind: 'delete' | 'add' | 'update' | undefined
  let sawTargetSection = false
  const addedLines: string[] = []
  const hunks: ParsedPatchHunk[] = []
  let activeHunk: ParsedPatchHunk | undefined
  let moveTarget: string | undefined
  let moveSourceTarget: string | undefined
  let sectionSourceTarget: string | undefined
  let currentUpdateSource: string | undefined
  let effectiveOldContent: string | undefined = oldContent
  let renameFromTarget: string | undefined
  let pendingGitSectionReset = false

  const closeHunk = (): void => {
    if (activeHunk !== undefined) {
      hunks.push(activeHunk)
      activeHunk = undefined
    }
  }
  const resetSection = (): void => {
    closeHunk()
    inTargetSection = false
    sectionKind = undefined
    sectionSourceTarget = undefined
    currentUpdateSource = undefined
    renameFromTarget = undefined
  }

  for (const line of lines) {
    if (activeHunk !== undefined && activeHunk.hasCounts && (activeHunk.oldRemaining > 0 || activeHunk.newRemaining > 0)) {
      if (line.startsWith(' ')) {
        if (activeHunk.oldRemaining <= 0 || activeHunk.newRemaining <= 0) return { known: false }
        activeHunk.oldRemaining -= 1
        activeHunk.newRemaining -= 1
        activeHunk.ops.push({ kind: ' ', text: line.slice(1) })
        continue
      }
      if (line.startsWith('-')) {
        if (activeHunk.oldRemaining <= 0) return { known: false }
        activeHunk.oldRemaining -= 1
        activeHunk.ops.push({ kind: '-', text: line.slice(1) })
        continue
      }
      if (line.startsWith('+')) {
        if (activeHunk.newRemaining <= 0) return { known: false }
        activeHunk.newRemaining -= 1
        activeHunk.ops.push({ kind: '+', text: line.slice(1) })
        continue
      }
      if (line.startsWith('\\')) continue
      return { known: false }
    }
    closeHunk()

    if (line.startsWith('*** Delete File:')) {
      resetSection()
      const target = line.slice('*** Delete File:'.length).trim()
      inTargetSection = patchMatchesAnyTarget(target, targetAbsPaths)
      if (inTargetSection) {
        if (sawTargetSection) return { known: false }
        sawTargetSection = true
        sectionKind = 'delete'
        targetSectionKind = 'delete'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Add File:')) {
      resetSection()
      const target = line.slice('*** Add File:'.length).trim()
      inTargetSection = patchMatchesAnyTarget(target, targetAbsPaths)
      if (inTargetSection) {
        if (sawTargetSection) return { known: false }
        sawTargetSection = true
        sectionKind = 'add'
        targetSectionKind = 'add'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Update File:') || line.startsWith('*** Rename File:')) {
      resetSection()
      const prefix = line.startsWith('*** Update File:') ? '*** Update File:' : '*** Rename File:'
      const target = line.slice(prefix.length).trim()
      currentUpdateSource = target
      inTargetSection = patchMatchesAnyTarget(target, targetAbsPaths)
      if (inTargetSection) {
        if (sawTargetSection) return { known: false }
        sawTargetSection = true
        sectionKind = 'update'
        targetSectionKind = 'update'
        sectionSourceTarget = target
      }
      continue
    }
    if (line.startsWith('*** Move to:')) {
      const dest = line.slice('*** Move to:'.length).trim()
      if (inTargetSection) {
        moveTarget = dest
        moveSourceTarget = sectionSourceTarget
      } else {
        const matchedDestAbs = matchTargetAbsPath(dest, targetAbsPaths)
        if (matchedDestAbs !== undefined) {
          if (sawTargetSection || currentUpdateSource === undefined) return { known: false }
          const srcAbs = resolveSiblingPathFromTarget(currentUpdateSource, dest, matchedDestAbs)
          if (srcAbs === undefined) return { known: false }
          try {
            effectiveOldContent = readFileSync(srcAbs, 'utf8')
          } catch {
            return { known: false }
          }
          inTargetSection = true
          sawTargetSection = true
          sectionKind = 'update'
          targetSectionKind = 'update'
          sectionSourceTarget = currentUpdateSource
        }
      }
      continue
    }
    if (line.startsWith('*** End Patch') || line.startsWith('diff --git ')) {
      resetSection()
      pendingGitSectionReset = line.startsWith('diff --git ')
      continue
    }
    if (line.startsWith('rename from ')) {
      renameFromTarget = line.slice('rename from '.length).trim()
      if (patchMatchesAnyTarget(renameFromTarget, targetAbsPaths)) {
        if (sawTargetSection) return { known: false }
        inTargetSection = true
        sawTargetSection = true
        sectionKind = 'update'
        targetSectionKind = 'update'
        sectionSourceTarget = renameFromTarget
      } else {
        inTargetSection = false
        sectionSourceTarget = undefined
      }
      continue
    }
    if (line.startsWith('rename to ')) {
      const dest = line.slice('rename to '.length).trim()
      if (inTargetSection) {
        moveTarget = dest
        moveSourceTarget = sectionSourceTarget
      } else {
        const matchedDestAbs = matchTargetAbsPath(dest, targetAbsPaths)
        if (matchedDestAbs !== undefined) {
          if (renameFromTarget === undefined) return { known: false }
          const srcAbs = resolveSiblingPathFromTarget(renameFromTarget, dest, matchedDestAbs)
          if (srcAbs === undefined) return { known: false }
          try {
            return { known: true, oldContent, newContent: readFileSync(srcAbs, 'utf8') }
          } catch {
            return { known: false }
          }
        }
      }
      continue
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).trim()
      pendingGitSectionReset = false
      if (target !== '/dev/null' && patchMatchesAnyTarget(target, targetAbsPaths)) {
        inTargetSection = true
        sawTargetSection = true
        sectionKind = 'update'
        targetSectionKind = 'update'
        sectionSourceTarget = target
      } else {
        inTargetSection = false
        sectionKind = undefined
        sectionSourceTarget = undefined
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim()
      if (target === '/dev/null' && inTargetSection) {
        sectionKind = 'delete'
        targetSectionKind = 'delete'
      } else if (target !== '/dev/null' && patchMatchesAnyTarget(target, targetAbsPaths)) {
        inTargetSection = true
        sawTargetSection = true
        sectionKind ??= oldContent === undefined ? 'add' : 'update'
        targetSectionKind = sectionKind
        sectionSourceTarget ??= target
      } else {
        inTargetSection = false
        sectionKind = undefined
        sectionSourceTarget = undefined
      }
      pendingGitSectionReset = false
      continue
    }
    if (pendingGitSectionReset) continue
    if (!inTargetSection) continue

    const parsedHunk = parseHunkHeader(line)
    if (parsedHunk !== undefined) {
      if (parsedHunk.hasCounts && parsedHunk.oldRemaining === 0 && parsedHunk.newRemaining === 0) {
        hunks.push(parsedHunk)
        activeHunk = undefined
      } else {
        activeHunk = parsedHunk
      }
      continue
    }

    if (sectionKind === 'add') {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1))
      }
      continue
    }

    if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+')) {
      activeHunk ??= { hasCounts: false, oldRemaining: 0, newRemaining: 0, ops: [] }
      if (line.startsWith(' ')) {
        activeHunk.ops.push({ kind: ' ', text: line.slice(1) })
      } else if (line.startsWith('-')) {
        activeHunk.ops.push({ kind: '-', text: line.slice(1) })
      } else {
        activeHunk.ops.push({ kind: '+', text: line.slice(1) })
      }
    }
  }
  closeHunk()

  if (!sawTargetSection || targetSectionKind === undefined) return { known: false }
  if (targetSectionKind === 'delete') {
    return { known: true, oldContent, newContent: '' }
  }
  if (
    moveTarget !== undefined
    && (
      moveSourceTarget === undefined
      || !isTestFilePath(normalizePatchFilePath(moveSourceTarget))
      || !isTestFilePath(normalizePatchFilePath(moveTarget))
    )
  ) {
    return { known: true, oldContent, newContent: '' }
  }
  if (targetSectionKind === 'add') {
    return { known: true, oldContent, newContent: addedLines.join('\n') }
  }
  if (effectiveOldContent === undefined) return { known: false }
  const applied = applyParsedHunks(effectiveOldContent, hunks)
  if (applied === undefined) return { known: false }
  return { known: true, oldContent, newContent: applied }
}

/**
 * Reconstruct the candidate post-edit UTF-8 text of a target file before executing
 * `write`/`edit`/`multi_edit`/`str_replace_editor`/`delete_file`/`rename_file`/`move_file`/`copy_file`/`apply_patch`,
 * preserving CRLF/LF line endings and rejecting ambiguous or out-of-range edits fail-closed (`{ known: false }`).
 * @param toolName - Invoked mutation tool name.
 * @param args - Raw tool arguments.
 * @param absPath - Resolved workspace-contained absolute target path.
 * @param lexicalAbsPath - Optional lexical absolute path matching the raw target path prior to symlink resolution.
 * @returns Reconstructed `oldContent` and `newContent` when deterministic, otherwise `{ known: false }`.
 */
export function reconstructCandidateContent(
  toolName: string,
  args: unknown,
  absPath: string,
  lexicalAbsPath = absPath,
): { readonly known: true; readonly oldContent: string | undefined; readonly newContent: string } | { readonly known: false } {
  if (!isPlainRecord(args)) return { known: false }
  const targetAbsPaths = lexicalAbsPath === absPath ? [absPath] : [absPath, lexicalAbsPath]
  let oldContent: string | undefined
  try {
    if (existsSync(absPath)) {
      const stats = lstatSync(absPath)
      if (stats.isSymbolicLink() || !stats.isFile()) return { known: false }
      oldContent = readFileSync(absPath, 'utf8')
    }
  } catch {
    return { known: false }
  }

  const normalized = toolName.trim().toLowerCase()
  if (normalized === 'delete_file' || normalized === 'remove_file' || normalized === 'unlink') {
    return { known: true, oldContent, newContent: '' }
  }

  const isRenameOrMove = normalized === 'rename_file' || normalized === 'move_file' || normalized === 'rename' || normalized === 'mv'
  const isCopy = normalized === 'copy_file' || normalized === 'cp'
  if (isRenameOrMove || isCopy) {
    const srcRaw = args.old_path ?? args.oldPath ?? args.source ?? args.source_path ?? args.sourcePath ?? args.from ?? args.src
    const dstRaw = args.new_path
      ?? args.newPath
      ?? args.destination
      ?? args.destination_path
      ?? args.destinationPath
      ?? args.to
      ?? args.target
      ?? args.target_path
      ?? args.targetPath
      ?? args.dest
    if (typeof srcRaw !== 'string' || typeof dstRaw !== 'string') return { known: false }
    const matchedDstAbs = matchTargetAbsPath(dstRaw, targetAbsPaths)
    if (matchedDstAbs !== undefined) {
      const srcAbs = resolveSiblingPathFromTarget(srcRaw, dstRaw, matchedDstAbs)
      if (srcAbs === undefined) return { known: false }
      try {
        return { known: true, oldContent, newContent: readFileSync(srcAbs, 'utf8') }
      } catch {
        return { known: false }
      }
    }
    if (patchMatchesAnyTarget(srcRaw, targetAbsPaths)) {
      if (isCopy) return { known: true, oldContent, newContent: oldContent ?? '' }
      if (!isTestFilePath(srcRaw) || !isTestFilePath(dstRaw)) {
        return { known: true, oldContent, newContent: '' }
      }
      return { known: true, oldContent, newContent: oldContent ?? '' }
    }
    return { known: false }
  }

  if (normalized === 'apply_patch' || normalized === 'patch') {
    const patchText = args.patch ?? args.diff ?? args.input ?? args.text
    if (typeof patchText !== 'string') return { known: false }
    return reconstructPatchContent(patchText, oldContent, targetAbsPaths)
  }

  if (normalized === 'write' || normalized === 'create_file' || normalized === 'replace_file') {
    const content = args.content ?? args.file_text
    if (typeof content !== 'string') return { known: false }
    return { known: true, oldContent, newContent: content }
  }

  if (normalized === 'edit') {
    if (oldContent === undefined) return { known: false }
    const oldText = args.old_string ?? args.oldText
    const newText = args.new_string ?? args.newText
    if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
    const next = applyStringReplace(oldContent, oldText, newText, args.replace_all === true)
    if (next === undefined) return { known: false }
    return { known: true, oldContent, newContent: next }
  }

  if (normalized === 'multi_edit' || normalized === 'multiedit') {
    if (oldContent === undefined || !Array.isArray(args.edits)) return { known: false }
    let next = oldContent
    for (const item of args.edits) {
      if (!isPlainRecord(item)) return { known: false }
      const oldText = item.old_string ?? item.oldText
      const newText = item.new_string ?? item.newText
      if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
      const updated = applyStringReplace(next, oldText, newText, item.replace_all === true)
      if (updated === undefined) return { known: false }
      next = updated
    }
    return { known: true, oldContent, newContent: next }
  }

  if (normalized === 'str_replace_editor') {
    const command = typeof args.command === 'string' ? args.command.trim().toLowerCase() : ''
    if (command === 'create') {
      const content = args.file_text ?? args.content
      if (typeof content !== 'string') return { known: false }
      return { known: true, oldContent, newContent: content }
    }
    if (command === 'str_replace') {
      if (oldContent === undefined) return { known: false }
      const oldText = args.old_str ?? args.old_string
      const newText = args.new_str ?? args.new_string
      if (typeof oldText !== 'string' || typeof newText !== 'string') return { known: false }
      const next = applyStringReplace(oldContent, oldText, newText, false)
      if (next === undefined) return { known: false }
      return { known: true, oldContent, newContent: next }
    }
    if (command === 'insert') {
      if (oldContent === undefined || typeof args.insert_line !== 'number' || typeof args.new_str !== 'string') {
        return { known: false }
      }
      const inserted = applyLineInsert(oldContent, args.insert_line, args.new_str)
      if (inserted === undefined) return { known: false }
      return { known: true, oldContent, newContent: inserted }
    }
  }

  return { known: false }
}
