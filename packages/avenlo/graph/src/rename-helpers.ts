/** Atomic graph file rename, linked-reference rewriting, validation, and typed logger helpers for `GraphUiRemote`. */
import { rename, unlink } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { prepareGraphObjectWrite } from './graph-file.ts'
import {
  hashBytes,
  isErrnoException,
  isRecord,
  lstatOptional,
  readCheckedRegularFileBytes,
} from './shared.ts'
import { resolveCanonicalInside } from './tools.ts'

/** Maximum serialized byte size permitted for child/linked `.graph.json` documents. */
export const MAX_CHILD_GRAPH_BYTES = 2 * 1024 * 1024

interface GraphDebugLogger {
  debug(message: string, ...args: unknown[]): unknown
}

interface GraphWarnLogger {
  warn(message: string, ...args: unknown[]): unknown
}

function hasDebugLogger(value: unknown): value is GraphDebugLogger {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && 'debug' in value
    && typeof value.debug === 'function'
}

function hasWarnLogger(value: unknown): value is GraphWarnLogger {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && 'warn' in value
    && typeof value.warn === 'function'
}

/**
 * Log an unexpected fallback error via `ctx.logger.debug` when available, ignoring abort/syntax noise.
 * @param ctx - Host Cordis context carrying an optional logger.
 * @param message - Format string describing the fallback context.
 * @param error - Caught error value whose name or type is logged.
 */
export function debugGraphFallback(ctx: Context, message: string, error: unknown): void {
  if (error instanceof SyntaxError || (error instanceof DOMException && error.name === 'AbortError')) return
  const logger: unknown = 'logger' in ctx ? ctx.logger : undefined
  if (hasDebugLogger(logger)) {
    logger.debug(message, error instanceof Error ? error.name : typeof error)
  }
}

/**
 * Log a graph warning via `ctx.logger.warn` when available.
 * @param ctx - Host Cordis context carrying an optional logger.
 * @param message - Format string describing the warning.
 * @param args - Format arguments passed to `logger.warn`.
 */
export function warnGraph(ctx: Context, message: string, ...args: unknown[]): void {
  const logger: unknown = 'logger' in ctx ? ctx.logger : undefined
  if (hasWarnLogger(logger)) {
    logger.warn(message, ...args)
  }
}

/**
 * Parse and schema-validate a mutable `.graph.json` object before in-place rewriting.
 * @param rawText - Raw UTF-8 JSON document text.
 * @returns Validated mutable graph object.
 */
export function parseValidatedMutableGraph(rawText: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = JSON.parse(rawText) } catch (error) {
    throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: rawText })
  if (!isRecord(parsed)) throw new Error('图文件顶层必须是对象。')
  return parsed
}

/**
 * Serialize and re-validate a mutable `.graph.json` object before atomic disk persistence.
 * @param parsed - Mutated graph object to serialize.
 * @returns Canonical pretty-printed JSON text ending with a newline.
 */
export function serializeValidatedGraphText(parsed: Record<string, unknown>): string {
  const text = `${JSON.stringify(parsed, null, 2)}\n`
  prepareGraphObjectWrite(parsed, { fillMissingCoordinates: false, originalText: text })
  return text
}

/** Filesystem primitives used by {@link moveGraphFileAtomic}; injectable for deterministic error/rollback tests. */
export interface MoveGraphFileFs {
  readonly rename: (oldPath: string, newPath: string) => Promise<void>
  readonly writeFileAtomic: (filename: string, content: string, options: { readonly mode: number }) => Promise<void>
  readonly unlink: (path: string) => Promise<void>
}

/** Default Node filesystem implementation used by {@link moveGraphFileAtomic}. */
export const DEFAULT_MOVE_GRAPH_FILE_FS: MoveGraphFileFs = { rename, writeFileAtomic, unlink }

function reportMoveRollbackError(
  phase: 'rename' | 'unlink',
  error: unknown,
  onRollbackError: ((phase: 'rename' | 'unlink', error: unknown) => void) | undefined,
): void {
  if (onRollbackError !== undefined) {
    onRollbackError(phase, error)
    return
  }
  console.warn(`graph: atomic move rollback (${phase}) failed`, error instanceof Error ? error.name : typeof error)
}

/**
 * Atomically move a graph file to `targetAbs` with updated `nextText`.
 * Prefers same-volume `rename()` before rewriting content (rolling back `rename` on write/abort failure)
 * so Windows `EBUSY`/`EPERM` never leaves duplicate files; on cross-device `EXDEV`, falls back to
 * `writeFileAtomic` + abort check + `unlink`, rolling back `targetAbs` if `unlink(currentAbs)` fails.
 * @param currentAbs - Canonical source `.graph.json` path.
 * @param targetAbs - Canonical destination `.graph.json` path.
 * @param nextText - Validated updated graph JSON text to persist.
 * @param signal - Cancellation signal checked before destructive steps.
 * @param fsOps - Injectable filesystem primitives (defaults to Node `fs/promises` + `writeFileAtomic`).
 * @param onRollbackError - Optional callback receiving rollback failures for structured logging.
 */
export async function moveGraphFileAtomic(
  currentAbs: string,
  targetAbs: string,
  nextText: string,
  signal: AbortSignal,
  fsOps: MoveGraphFileFs = DEFAULT_MOVE_GRAPH_FILE_FS,
  onRollbackError?: (phase: 'rename' | 'unlink', error: unknown) => void,
): Promise<void> {
  signal.throwIfAborted()
  let movedAtomically = false
  try {
    await fsOps.rename(currentAbs, targetAbs)
    movedAtomically = true
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== 'EXDEV') throw error
  }

  if (movedAtomically) {
    try {
      signal.throwIfAborted()
      await fsOps.writeFileAtomic(targetAbs, nextText, { mode: 0o644 })
    } catch (error: unknown) {
      try {
        await fsOps.rename(targetAbs, currentAbs)
      } catch (rollbackError: unknown) {
        reportMoveRollbackError('rename', rollbackError, onRollbackError)
      }
      throw error
    }
    return
  }

  await fsOps.writeFileAtomic(targetAbs, nextText, { mode: 0o644 })
  if (signal.aborted) {
    try {
      await fsOps.unlink(targetAbs)
    } catch (rollbackError: unknown) {
      reportMoveRollbackError('unlink', rollbackError, onRollbackError)
    }
    signal.throwIfAborted()
  }
  try {
    await fsOps.unlink(currentAbs)
  } catch (error: unknown) {
    try {
      await fsOps.unlink(targetAbs)
    } catch (rollbackError: unknown) {
      reportMoveRollbackError('unlink', rollbackError, onRollbackError)
    }
    throw error
  }
}

/** Candidate linked graph whose `parentGraph` or `nodes[].childGraph` may point at a renamed file. */
export interface LinkedGraphTarget {
  readonly abs: string
  readonly rel: string
}

/** Parameters for {@link rewriteRenamedGraphReferences}. */
export interface RewriteRenamedGraphReferencesParams {
  readonly ctx: Context
  readonly workspaceDir: string
  readonly currentRel: string
  readonly targetRel: string
  readonly linkedTargets: readonly LinkedGraphTarget[]
  readonly signal: AbortSignal
  readonly writeAtomic?: MoveGraphFileFs['writeFileAtomic']
  readonly onUpdated: (absPath: string, relPath: string, oldSha: string, nextSha: string) => void
}

/**
 * Rewrite `parentGraph` and `nodes[].childGraph` pointers across linked graphs after a rename.
 * @param params - Rename reference rewrite inputs, workspace boundary, and cache/ticket update callback.
 * @returns Workspace-relative paths of linked graphs whose reference update failed.
 */
export async function rewriteRenamedGraphReferences(
  params: RewriteRenamedGraphReferencesParams,
): Promise<string[]> {
  const {
    ctx,
    workspaceDir,
    currentRel,
    targetRel,
    linkedTargets,
    signal,
    writeAtomic = writeFileAtomic,
    onUpdated,
  } = params
  const failedPaths: string[] = []
  for (const linked of linkedTargets) {
    try {
      const info = await lstatOptional(linked.abs)
      if (info === undefined) continue
      if ((await resolveCanonicalInside(workspaceDir, linked.rel)) !== linked.abs) {
        failedPaths.push(linked.rel)
        continue
      }
      const linkedBytes = await readCheckedRegularFileBytes(linked.abs, MAX_CHILD_GRAPH_BYTES, {
        missing: `关联图文件不存在：${linked.rel}`,
        nonFile: `关联图文件不是常规文件：${linked.rel}`,
        oversized: `关联图文件超过 2MB：${linked.rel}`,
      }, signal)
      const oldLinkedSha = hashBytes(linkedBytes)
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
      if (Buffer.byteLength(nextLinkedText, 'utf8') > MAX_CHILD_GRAPH_BYTES) {
        failedPaths.push(linked.rel)
        continue
      }
      await writeAtomic(linked.abs, nextLinkedText, { mode: 0o644 })
      onUpdated(linked.abs, linked.rel, oldLinkedSha, hashBytes(Buffer.from(nextLinkedText, 'utf8')))
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      failedPaths.push(linked.rel)
      debugGraphFallback(ctx, 'graph: failed to update linked graph during rename (%s)', error)
    }
  }
  return failedPaths
}
