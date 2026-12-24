/**
 * Session memory privacy lens reader and isolated fallback store for workspace knowledge access.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/memory-lens
 */

import type { WorkspaceKnowledgeAccess } from './access.ts'
import { UnavailableOriginalError } from './raglite/originals.ts'
import type { KnowledgeStatus } from './types.ts'
import { KnowledgeUploadError } from './upload.ts'

/** Active session privacy lens synchronized from `avenloMemoryContext.getSessionLens(sessionId)`. */
export type SessionMemoryLens = 'full' | 'workspace' | 'incognito'

/** Structural service lookup interface matching Cordis `Context.get`. */
export interface OptionalMemoryServiceReader {
  get(name: string, strict?: boolean): unknown
}

const LENS_STRICTNESS: Readonly<Record<SessionMemoryLens, number>> = {
  full: 0,
  workspace: 1,
  incognito: 2,
}

interface LoggerLike {
  debug(format: string, ...args: unknown[]): void
}

interface MemoryContextServicePort {
  getSessionLens(sessionId: string): unknown
}

function isLoggerLike(value: unknown): value is LoggerLike {
  return typeof value === 'object' && value !== null && 'debug' in value && typeof value.debug === 'function'
}

function isMemoryContextServicePort(value: unknown): value is MemoryContextServicePort {
  return typeof value === 'object' && value !== null && 'getSessionLens' in value && typeof value.getSessionLens === 'function'
}

function logMemoryLensDebugWarning(ctx: OptionalMemoryServiceReader, reason: string, error: unknown): void {
  const logger: unknown = Reflect.get(ctx, 'logger')
  if (!isLoggerLike(logger)) return
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  try {
    logger.debug('knowledge: %s (%s)', reason, detail)
  } catch (logErr: unknown) {
    console.warn(`knowledge: ${reason} (${detail}; logger failed: ${String(logErr)})`)
  }
}

/**
 * Safely read the active privacy lens for `sessionId` from optional Cordis service `avenloMemoryContext`.
 * Defaults to `'full'` when the memory plugin is not mounted or exposes an older contract,
 * and fails closed to `'incognito'` if a mounted `getSessionLens` implementation throws.
 * @param ctx - Cordis context providing optional `avenloMemoryContext`.
 * @param sessionId - Target root or subagent session identifier.
 * @returns `'full'`, `'workspace'`, or `'incognito'`.
 */
export function readSessionMemoryLens(ctx: OptionalMemoryServiceReader, sessionId: string): SessionMemoryLens {
  let candidate: unknown
  try {
    candidate = ctx.get('avenloMemoryContext')
  } catch (error: unknown) {
    logMemoryLensDebugWarning(ctx, 'avenloMemoryContext lookup threw; defaulting to full', error)
    return 'full'
  }
  if (typeof candidate !== 'object' || candidate === null) return 'full'
  let memoryContext: MemoryContextServicePort | undefined
  try {
    if (isMemoryContextServicePort(candidate)) memoryContext = candidate
  } catch (error: unknown) {
    logMemoryLensDebugWarning(ctx, 'getSessionLens access threw; failing closed to incognito', error)
    return 'incognito'
  }
  if (memoryContext === undefined) return 'full'
  try {
    const raw: unknown = memoryContext.getSessionLens(sessionId)
    if (raw === 'workspace' || raw === 'incognito' || raw === 'full') return raw
    return 'full'
  } catch (error: unknown) {
    logMemoryLensDebugWarning(ctx, 'getSessionLens threw; failing closed to incognito', error)
    return 'incognito'
  }
}

/**
 * Resolve the effective privacy lens across an owning root session and an optional delegated caller session,
 * taking the stricter lens so subagents can never widen root privacy boundaries.
 */
export function resolveEffectiveMemoryLens(
  ctx: OptionalMemoryServiceReader,
  rootSessionId: string,
  callerSessionId?: string,
): SessionMemoryLens {
  const rootLens = readSessionMemoryLens(ctx, rootSessionId)
  if (callerSessionId === undefined || callerSessionId === rootSessionId) return rootLens
  const callerLens = readSessionMemoryLens(ctx, callerSessionId)
  return LENS_STRICTNESS[callerLens] > LENS_STRICTNESS[rootLens] ? callerLens : rootLens
}

const EMPTY_ISOLATED_STATUS: KnowledgeStatus = {
  raglite: true,
  workspaceRoot: '',
  workspaceHash: '',
  attachedLibraryIds: [],
  defaultLibraryId: null,
  libraries: [],
  indexedFileCount: 0,
  indexedFiles: [],
  ocrRequiredFiles: [],
  errorFiles: [],
  skippedLargeFiles: 0,
  totalChunks: 0,
  lastSyncedAt: null,
}

/** Zero-leak knowledge store used for workspace-free RAGLite sessions when global fallback is disabled by privacy lens. */
export const EMPTY_ISOLATED_KNOWLEDGE_STORE: WorkspaceKnowledgeAccess = {
  status(signal?: AbortSignal) {
    signal?.throwIfAborted()
    return Promise.resolve(EMPTY_ISOLATED_STATUS)
  },
  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    signal.throwIfAborted()
    yield EMPTY_ISOLATED_STATUS
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  },
  sync(options) {
    options?.signal?.throwIfAborted()
    return Promise.reject(new Error('knowledge: 当前会话隐私滤镜已禁用全局知识库，请先将会话关联工作区。'))
  },
  files(offset: number, limit: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return Promise.reject(new Error('knowledge: 文件明细的偏移无效，或每页数量超出 1–100。'))
    }
    signal?.throwIfAborted()
    return Promise.resolve({ offset, total: 0, undocumentedOversizedCount: 0, items: [] })
  },
  search(_query: string, options) {
    const topK = options?.topK ?? 6
    if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
      return Promise.reject(new Error('knowledge: top_k 必须是 1–20 之间的整数。'))
    }
    options?.signal?.throwIfAborted()
    if (options?.libraryId !== undefined) {
      return Promise.reject(new Error('knowledge: 所选资料库未挂载到当前工作区。'))
    }
    return Promise.resolve({ workspaceRoot: '', autoSynced: false, hits: [], totalHits: 0 })
  },
  importOriginal(upload) {
    upload.signal.throwIfAborted()
    return Promise.reject(new KnowledgeUploadError('knowledge/workspace-unavailable', '当前会话隐私滤镜已禁用全局知识库。'))
  },
  original(_path: string, _sha256: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    return Promise.reject(new UnavailableOriginalError())
  },
  currentRevisionIds(signal?: AbortSignal) {
    signal?.throwIfAborted()
    return Promise.resolve(new Set<string>())
  },
  read(_path: string, _slice, signal?: AbortSignal) {
    signal?.throwIfAborted()
    return Promise.reject(new UnavailableOriginalError())
  },
  outline(_path: string, _options, signal?: AbortSignal) {
    signal?.throwIfAborted()
    return Promise.reject(new UnavailableOriginalError())
  },
}
