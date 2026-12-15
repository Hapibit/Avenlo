/** Reversible disk-spill offloading, spill-locator extraction, and ephemeral spill lifecycle. */

import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  AUTO_SPILL_DIR_PREFIX,
  DEFAULT_AUTO_SPILL_TTL_MS,
  DEFAULT_SPILL_MIN_CHARS,
  isNoSpillToolName,
} from './config.ts'

const SPILL_LOCATOR_RE = new RegExp(
  [
    'Full (?:formatted|grep|sorted) result stored at:\\s*([^\\r\\n]+)',
    'Full tool output saved at:\\s*([^\\r\\n]+)',
    '\\[Original output \\([^)\\r\\n]+\\) exceeded [^)\\r\\n]+ spill cap and was NOT saved to disk;[^\\r\\n]*\\]',
  ].join('|'),
  'gu',
)
const MAX_SPILL_BYTES = 2 * 1024 * 1024
const AUTO_SPILL_ROOT_RE = /^dsh-tool-spill-[A-Za-z0-9]{6}$/u
const MAX_DIAGNOSTICS = 64

/** Diagnostic emitted when a spill write or cleanup operation fails. */
export interface SpillDiagnostic {
  /** Lifecycle stage where the filesystem operation failed. */
  readonly operation: 'spill-write' | 'spill-cleanup' | 'sweep' | 'chmod'
  /** Target path involved in the failing filesystem call. */
  readonly path: string
  /** Human-readable error summary extracted from the caught failure. */
  readonly message: string
  /** Raw thrown error value for caller inspection. */
  readonly error: unknown
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function emitSpillDiagnostic(
  diagnostic: SpillDiagnostic,
  onError?: (diagnostic: SpillDiagnostic) => void,
): void {
  if (onError !== undefined) {
    onError(diagnostic)
    return
  }
  console.warn(
    `[compaction-tool-result-pruner] ${diagnostic.operation} failed for "${diagnostic.path}": ${diagnostic.message}`,
  )
}

/** Metadata describing one spilled payload or cap-exceeded notice. */
export interface SpilledOutputInfo {
  /** Absolute path to the spilled file when written to disk. */
  readonly path?: string
  /** Human- and model-readable locator line injected into pruned output. */
  readonly locatorLine: string
}

/**
 * Derive a collision-free, traversal-safe directory segment for a session spill folder
 * by combining a sanitized readable prefix with a 12-hex-char SHA-256 digest of `raw`.
 * @param raw - raw session identifier.
 * @returns bounded filesystem-safe segment string.
 */
export function sanitizeSpillSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
  const prefix = cleaned.length > 0 ? cleaned : 'session'
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)
  return `${prefix}-${hash}`
}

/**
 * Best-effort TTL sweep for orphaned `dsh-tool-spill-*` temp directories left behind by dead processes.
 * Skips symlinks, non-directories, `activeRoot`, and directories not owned by the current user on POSIX.
 * @param baseDir - parent directory to scan (defaults to `os.tmpdir()`).
 * @param maxAgeMs - maximum age in milliseconds before an empty/stale auto-spill dir is removed.
 * @param activeRoot - optional live auto-spill root owned by the caller to preserve.
 * @param onError - optional diagnostic callback for filesystem failures.
 * @returns count of removed stale directories.
 */
export function sweepStaleAutoSpillDirs(
  baseDir: string = tmpdir(),
  maxAgeMs: number = DEFAULT_AUTO_SPILL_TTL_MS,
  activeRoot?: string,
  onError?: (diagnostic: SpillDiagnostic) => void,
): number {
  let entries: string[]
  try {
    entries = readdirSync(baseDir)
  } catch (error: unknown) {
    if (!isEnoent(error)) {
      emitSpillDiagnostic({ operation: 'sweep', path: baseDir, message: formatErrorMessage(error), error }, onError)
    }
    return 0
  }
  const resolvedActive = activeRoot === undefined ? undefined : resolve(activeRoot)
  const cutoffMs = Date.now() - Math.max(0, maxAgeMs)
  let removed = 0
  for (const name of entries) {
    if (!AUTO_SPILL_ROOT_RE.test(name)) continue
    const candidate = resolve(baseDir, name)
    if (resolvedActive !== undefined && candidate === resolvedActive) continue
    try {
      const stats = lstatSync(candidate)
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue
      if (process.platform !== 'win32' && process.geteuid !== undefined) {
        if (stats.uid !== process.geteuid() || (stats.mode & 0o022) !== 0) continue
      }
      if (stats.mtimeMs >= cutoffMs) continue
      rmSync(candidate, { recursive: true, force: true })
      removed += 1
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        emitSpillDiagnostic({ operation: 'sweep', path: candidate, message: formatErrorMessage(error), error }, onError)
      }
    }
  }
  return removed
}

/**
 * Non-blocking async TTL sweep for orphaned `dsh-tool-spill-*` temp directories left behind by dead processes.
 * Skips symlinks, non-directories, `activeRoot`, and directories not owned by the current user on POSIX.
 * @param baseDir - parent directory to scan (defaults to `os.tmpdir()`).
 * @param maxAgeMs - maximum age in milliseconds before a stale auto-spill dir is removed.
 * @param activeRoot - optional live auto-spill root owned by the caller to preserve.
 * @param onError - optional diagnostic callback for filesystem failures.
 * @returns count of removed stale directories.
 */
export async function sweepStaleAutoSpillDirsAsync(
  baseDir: string = tmpdir(),
  maxAgeMs: number = DEFAULT_AUTO_SPILL_TTL_MS,
  activeRoot?: string,
  onError?: (diagnostic: SpillDiagnostic) => void,
): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir(baseDir)
  } catch (error: unknown) {
    if (!isEnoent(error)) {
      emitSpillDiagnostic({ operation: 'sweep', path: baseDir, message: formatErrorMessage(error), error }, onError)
    }
    return 0
  }
  const resolvedActive = activeRoot === undefined ? undefined : resolve(activeRoot)
  const cutoffMs = Date.now() - Math.max(0, maxAgeMs)
  let removed = 0
  for (const name of entries) {
    if (!AUTO_SPILL_ROOT_RE.test(name)) continue
    const candidate = resolve(baseDir, name)
    if (resolvedActive !== undefined && candidate === resolvedActive) continue
    try {
      const stats = await lstat(candidate)
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue
      if (process.platform !== 'win32' && process.geteuid !== undefined) {
        if (stats.uid !== process.geteuid() || (stats.mode & 0o022) !== 0) continue
      }
      if (stats.mtimeMs >= cutoffMs) continue
      await rm(candidate, { recursive: true, force: true })
      removed += 1
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        emitSpillDiagnostic({ operation: 'sweep', path: candidate, message: formatErrorMessage(error), error }, onError)
      }
    }
  }
  return removed
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatSpillCapExceededNotice(byteLength: number): string {
  return `[Original output (${formatBytes(byteLength)}) exceeded ${formatBytes(MAX_SPILL_BYTES)} spill cap and was NOT saved to disk; head/tail excerpts retained below]`
}

/**
 * Atomically write text blocks of an oversized tool result to `spillDir` when under {@link MAX_SPILL_BYTES}.
 * @param spillDir - root directory hosting per-session spill folders.
 * @param sessionId - owning session identifier.
 * @param seq - original `tool/result` sequence number.
 * @param blocks - original tool-result content blocks.
 * @param onError - optional diagnostic callback for write or temp-cleanup failures.
 * @returns spill metadata and session folder path, or `undefined` if empty or write failed.
 */
export function spillToolOutputToDisk(
  spillDir: string,
  sessionId: string,
  seq: SessionSeq,
  blocks: readonly ContentBlock[],
  onError?: (diagnostic: SpillDiagnostic) => void,
): { readonly info: SpilledOutputInfo; readonly sessionFolder?: string } | undefined {
  const textParts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') textParts.push(block.text)
  }
  if (textParts.length === 0) return undefined
  const fullText = textParts.join('\n')
  const byteLength = Buffer.byteLength(fullText, 'utf8')
  if (byteLength === 0) return undefined
  if (byteLength > MAX_SPILL_BYTES) {
    return {
      info: {
        locatorLine: formatSpillCapExceededNotice(byteLength),
      },
    }
  }

  const sessionFolder = join(spillDir, sanitizeSpillSegment(sessionId))
  const finalPath = join(sessionFolder, `seq-${seq}.txt`)
  const tmpPath = join(sessionFolder, `.seq-${seq}.${randomUUID()}.tmp`)
  try {
    mkdirSync(sessionFolder, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      chmodSync(sessionFolder, 0o700)
    }
    writeFileSync(tmpPath, fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600)
    }
    renameSync(tmpPath, finalPath)
  } catch (error: unknown) {
    emitSpillDiagnostic(
      { operation: 'spill-write', path: finalPath, message: formatErrorMessage(error), error },
      onError,
    )
    try {
      rmSync(tmpPath, { force: true })
    } catch (cleanupError: unknown) {
      if (!isEnoent(cleanupError)) {
        emitSpillDiagnostic(
          { operation: 'spill-cleanup', path: tmpPath, message: formatErrorMessage(cleanupError), error: cleanupError },
          onError,
        )
      }
    }
    return undefined
  }
  const lineCount = fullText.split('\n').length
  const normalizedPath = finalPath.replaceAll('\\', '/')
  return {
    sessionFolder,
    info: {
      path: finalPath,
      locatorLine:
        `Full tool output saved at: ${normalizedPath} (${lineCount} lines, ${byteLength} bytes; `
        + 'use `read` with offset/limit to inspect omitted lines).',
    },
  }
}

/**
 * Non-blocking async variant of {@link spillToolOutputToDisk} with explicit failure diagnostics.
 * @param spillDir - root directory hosting per-session spill folders.
 * @param sessionId - owning session identifier.
 * @param seq - original `tool/result` sequence number.
 * @param blocks - original tool-result content blocks.
 * @param onError - optional diagnostic callback for write/cleanup failures.
 * @returns spill metadata and session folder path, or `undefined` if empty or write failed.
 */
export async function spillToolOutputToDiskAsync(
  spillDir: string,
  sessionId: string,
  seq: SessionSeq,
  blocks: readonly ContentBlock[],
  onError?: (diagnostic: SpillDiagnostic) => void,
): Promise<{ readonly info: SpilledOutputInfo; readonly sessionFolder?: string } | undefined> {
  const textParts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') textParts.push(block.text)
  }
  if (textParts.length === 0) return undefined
  const fullText = textParts.join('\n')
  const byteLength = Buffer.byteLength(fullText, 'utf8')
  if (byteLength === 0) return undefined
  if (byteLength > MAX_SPILL_BYTES) {
    return {
      info: {
        locatorLine: formatSpillCapExceededNotice(byteLength),
      },
    }
  }

  const sessionFolder = join(spillDir, sanitizeSpillSegment(sessionId))
  const finalPath = join(sessionFolder, `seq-${seq}.txt`)
  const tmpPath = join(sessionFolder, `.seq-${seq}.${randomUUID()}.tmp`)
  try {
    await mkdir(sessionFolder, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(sessionFolder, 0o700)
    }
    await writeFile(tmpPath, fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, finalPath)
  } catch (error: unknown) {
    emitSpillDiagnostic(
      { operation: 'spill-write', path: finalPath, message: formatErrorMessage(error), error },
      onError,
    )
    try {
      await rm(tmpPath, { force: true })
    } catch (cleanupError: unknown) {
      if (!isEnoent(cleanupError)) {
        emitSpillDiagnostic(
          { operation: 'spill-cleanup', path: tmpPath, message: formatErrorMessage(cleanupError), error: cleanupError },
          onError,
        )
      }
    }
    return undefined
  }
  const lineCount = fullText.split('\n').length
  const normalizedPath = finalPath.replaceAll('\\', '/')
  return {
    sessionFolder,
    info: {
      path: finalPath,
      locatorLine:
        `Full tool output saved at: ${normalizedPath} (${lineCount} lines, ${byteLength} bytes; `
        + 'use `read` with offset/limit to inspect omitted lines).',
    },
  }
}

function cleanMatchedSpillLocator(rawMatch: string): string {
  let text = rawMatch.trim()
  while (text.endsWith(')')) {
    let balance = 0
    for (const ch of text) {
      if (ch === '(') balance += 1
      else if (ch === ')') balance -= 1
    }
    if (balance < 0) {
      text = text.slice(0, -1).trimEnd()
    } else {
      break
    }
  }
  return text
}

/**
 * Strip trailing guidance prose from a spill locator line when preserving it under a tight budget.
 * @param loc - extracted spill locator string.
 * @returns compacted spill locator preserving the essential file path or cap warning.
 */
export function compactSpillLocator(loc: string): string {
  if (loc.startsWith('Full tool output saved at:')) {
    return loc.replace(/\s+\(\d+\s+lines?,\s*\d+\s+bytes;[^)]*\)\.?$/u, '').trimEnd()
  }
  if (/^Full (?:formatted|grep|sorted) result stored at:/u.test(loc)) {
    return loc.replace(/\.\s+(?:Use|Run|Call|Inspect|Read|Grep)\b[^.]*\.?$/iu, '').trimEnd()
  }
  if (loc.startsWith('[Original output (')) {
    return loc.replace(/\s+and was NOT saved to disk;\s*head\/tail excerpts retained below\]$/u, '; NOT saved to disk]')
  }
  return loc
}

/**
 * Extract unique spill locator lines from `blocks` so pruning never drops pre-existing spill handles.
 * @param blocks - tool-result content blocks to scan.
 * @returns ordered unique spill locator strings.
 */
export function extractSpillLocators(blocks: readonly ContentBlock[]): string[] {
  const locators: string[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    if (block.type !== 'text') continue
    SPILL_LOCATOR_RE.lastIndex = 0
    for (const match of block.text.matchAll(SPILL_LOCATOR_RE)) {
      const cleaned = cleanMatchedSpillLocator(match[0])
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        seen.add(cleaned)
        locators.push(cleaned)
      }
    }
  }
  return locators
}

/** Owns ephemeral `'auto'` spill root creation, per-session cleanup, and instance disposal. */
export class AutoSpillManager {
  private autoSpillRoot: string | undefined
  private readonly ownedAutoSessionDirs = new Set<string>()
  private hasSweptStaleAutoDirs = false
  private readonly diagnostics: SpillDiagnostic[] = []
  private readonly onDiagnostic: ((diagnostic: SpillDiagnostic) => void) | undefined

  /**
   * Create an ephemeral auto-spill manager.
   * @param options - optional diagnostic callback configuration.
   */
  constructor(options?: { readonly onError?: (diagnostic: SpillDiagnostic) => void }) {
    this.onDiagnostic = options?.onError
  }

  /**
   * Return recent spill/cleanup error diagnostics recorded by this manager.
   * @returns bounded list of captured spill diagnostics in chronological order.
   */
  getDiagnostics(): readonly SpillDiagnostic[] {
    return this.diagnostics
  }

  private readonly reportDiagnostic = (diagnostic: SpillDiagnostic): void => {
    if (this.diagnostics.length >= MAX_DIAGNOSTICS) {
      this.diagnostics.shift()
    }
    this.diagnostics.push(diagnostic)
    emitSpillDiagnostic(diagnostic, this.onDiagnostic)
  }

  /**
   * Release any lazily-created ephemeral auto-spill directory owned by this pruner instance.
   */
  dispose(): void {
    if (this.autoSpillRoot !== undefined) {
      const root = this.autoSpillRoot
      try {
        rmSync(root, { recursive: true, force: true })
      } catch (error: unknown) {
        if (!isEnoent(error)) {
          this.reportDiagnostic({
            operation: 'spill-cleanup',
            path: root,
            message: formatErrorMessage(error),
            error,
          })
        }
      }
      this.autoSpillRoot = undefined
    }
    this.ownedAutoSessionDirs.clear()
  }

  /**
   * Remove ephemeral spill artifacts belonging to a disposed session and prune the auto root if empty.
   * @param sessionId - disposed session identifier string.
   */
  cleanupSessionSpill(sessionId: string): void {
    if (this.autoSpillRoot === undefined) return
    const sessionDir = join(this.autoSpillRoot, sanitizeSpillSegment(sessionId))
    this.ownedAutoSessionDirs.delete(sessionDir)
    try {
      rmSync(sessionDir, { recursive: true, force: true })
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        this.reportDiagnostic({
          operation: 'spill-cleanup',
          path: sessionDir,
          message: formatErrorMessage(error),
          error,
        })
      }
    }
    if (this.ownedAutoSessionDirs.size === 0) {
      const root = this.autoSpillRoot
      try {
        if (readdirSync(root).length === 0) {
          rmSync(root, { recursive: true, force: true })
          this.autoSpillRoot = undefined
        }
      } catch (error: unknown) {
        if (!isEnoent(error)) {
          this.reportDiagnostic({
            operation: 'spill-cleanup',
            path: root,
            message: formatErrorMessage(error),
            error,
          })
        }
      }
    }
  }

  private resolveSpillTarget(
    targetDir: string | undefined,
  ): { readonly root: string; readonly isAuto: boolean } | undefined {
    if (targetDir === undefined) return undefined
    if (targetDir !== 'auto') {
      return { root: targetDir, isAuto: false }
    }
    if (this.autoSpillRoot === undefined) {
      const created = mkdtempSync(join(tmpdir(), AUTO_SPILL_DIR_PREFIX))
      if (process.platform !== 'win32') {
        try {
          chmodSync(created, 0o700)
        } catch (error: unknown) {
          this.reportDiagnostic({
            operation: 'chmod',
            path: created,
            message: formatErrorMessage(error),
            error,
          })
        }
      }
      this.autoSpillRoot = created
    }
    if (!this.hasSweptStaleAutoDirs) {
      this.hasSweptStaleAutoDirs = true
      void sweepStaleAutoSpillDirsAsync(tmpdir(), DEFAULT_AUTO_SPILL_TTL_MS, this.autoSpillRoot, this.reportDiagnostic)
    }
    return { root: this.autoSpillRoot, isAuto: true }
  }

  /**
   * Spill original oversized text blocks to disk when configured, above threshold, and safe for the tool.
   * @param params - spill context including session ID, seq, content, size, spill config, and tool name.
   * @returns spill info when offloaded or cap-noticed, otherwise `undefined`.
   */
  maybeSpillOriginalContent(params: {
    readonly sessionId: string
    readonly seq: SessionSeq
    readonly blocks: readonly ContentBlock[]
    readonly totalChars: number
    readonly spillDir: string | undefined
    readonly spillMinChars: number | undefined
    readonly toolName: string | undefined
  }): SpilledOutputInfo | undefined {
    if (isNoSpillToolName(params.toolName)) return undefined
    const resolvedTarget = this.resolveSpillTarget(params.spillDir)
    if (resolvedTarget === undefined) return undefined
    const minChars = params.spillMinChars ?? DEFAULT_SPILL_MIN_CHARS
    if (params.totalChars < minChars) return undefined
    if (extractSpillLocators(params.blocks).length > 0) return undefined
    const spilled = spillToolOutputToDisk(
      resolvedTarget.root,
      params.sessionId,
      params.seq,
      params.blocks,
      this.reportDiagnostic,
    )
    if (spilled === undefined) return undefined
    if (resolvedTarget.isAuto && spilled.sessionFolder !== undefined) {
      this.ownedAutoSessionDirs.add(spilled.sessionFolder)
    }
    return spilled.info
  }
}
