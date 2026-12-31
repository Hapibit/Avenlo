/**
 * Source citation validation, location formatting, and `memoryMeta` extraction helpers for `.graph.json`.
 * Kept separate from `graph.ts` to keep core document parsing focused and well under the file-size ratchet.
 */
import type {
  GraphSourceKind,
  GraphSourceRef,
  MemoryGraphNodeMeta,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import {
  CLIENT_STUDY_FIELD_LIMITS,
  isSafeClientRelativeStudyPath,
  sanitizeClientStudySourceRef,
  sliceClientUtf16Safe,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** Supported citation source carrier kinds on a node. */
export const GRAPH_SOURCE_KINDS: readonly GraphSourceKind[] = ['file', 'kb', 'url', 'session']

/**
 * Narrow an unknown JSON value to a supported {@link GraphSourceKind}.
 * @param value - Candidate `kind` field on a source citation entry.
 * @returns `true` when `value` is a recognized source carrier kind.
 */
export const isGraphSourceKind = (value: unknown): value is GraphSourceKind =>
  typeof value === 'string' && (GRAPH_SOURCE_KINDS as readonly string[]).includes(value)

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate a relative workspace path on a `file` or `kb` source citation.
 * Rejects blank paths, NUL bytes, leading slashes (including Windows NT `\??\*`, `/??/*`, `\\?\`, `\\.\`),
 * drive letters, URI schemes, and `..` segments.
 * @param path - Candidate relative path string.
 * @returns `true` when `path` stays safely relative.
 */
export function isSafeRelativeSourcePath(path: string): boolean {
  return isSafeClientRelativeStudyPath(path)
}

/**
 * Format one {@link GraphSourceRef} location string for display in badges and inspectors.
 * @param source - Validated node source citation.
 * @returns Compact human-readable location such as `src/index.ts:42`, `guide.pdf p.3`, or `ch4.pdf p.18:120`.
 */
export function formatSourceRef(source: GraphSourceRef): string {
  if (source.path !== undefined) {
    const lineNum = source.line ?? source.startLine
    if (source.page !== undefined && lineNum !== undefined) {
      return `${source.path} p.${String(source.page)}:${String(lineNum)}`
    }
    if (lineNum !== undefined) {
      return `${source.path}:${String(lineNum)}`
    }
    if (source.page !== undefined) {
      return `${source.path} p.${String(source.page)}`
    }
    return source.path
  }
  if (source.href !== undefined) return source.href.trim()
  return source.label
}

function throwInvalidSource(message: string): never {
  throw /* plain-error: browser .graph.json source schema validation error */ new Error(message)
}

/** Validate and normalize a node's `sources` array, preserving deep-link anchor fields. */
export function parseGraphSources(value: unknown, where: string): GraphSourceRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throwInvalidSource(`${where} field "sources" must be an array.`)
  return value.map((item, index) => {
    const at = `${where} sources[${String(index)}]`
    if (!isPlainJsonObject(item)) throwInvalidSource(`${at} must be an object.`)
    if (!isGraphSourceKind(item.kind)) {
      throwInvalidSource(`${at}.kind is not supported: ${JSON.stringify(item.kind)}.`)
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') {
      throwInvalidSource(`${at}.label must be a non-empty string.`)
    }
    if (item.path !== undefined && (typeof item.path !== 'string' || !isSafeRelativeSourcePath(item.path))) {
      throwInvalidSource(`${at}.path must be a safe relative path.`)
    }
    if (item.line !== undefined && (typeof item.line !== 'number' || !Number.isSafeInteger(item.line) || item.line < 1)) {
      throwInvalidSource(`${at}.line must be a positive integer.`)
    }
    if (item.page !== undefined && (typeof item.page !== 'number' || !Number.isSafeInteger(item.page) || item.page < 1)) {
      throwInvalidSource(`${at}.page must be a positive integer.`)
    }
    if (item.href !== undefined && (typeof item.href !== 'string' || !/^https?:\/\//i.test(item.href.trim()))) {
      throwInvalidSource(`${at}.href must use http or https.`)
    }
    let libraryId: string | undefined
    if (item.libraryId !== undefined) {
      if (typeof item.libraryId !== 'string' || item.libraryId.trim() === '') {
        throwInvalidSource(`${at}.libraryId must be a non-empty string.`)
      }
      libraryId = sliceClientUtf16Safe(item.libraryId.trim(), CLIENT_STUDY_FIELD_LIMITS.libraryIdMaxChars)
    }
    if (
      item.startLine !== undefined
      && (typeof item.startLine !== 'number' || !Number.isSafeInteger(item.startLine) || item.startLine < 1)
    ) {
      throwInvalidSource(`${at}.startLine must be a positive integer.`)
    }
    let expectedSha256: string | undefined
    if (item.expectedSha256 !== undefined) {
      if (typeof item.expectedSha256 !== 'string' || !/^[0-9a-f]{16,64}$/iu.test(item.expectedSha256.trim())) {
        throwInvalidSource(`${at}.expectedSha256 must be a 16-64 char hex digest.`)
      }
      expectedSha256 = item.expectedSha256.trim().toLowerCase()
    }
    return {
      kind: item.kind,
      label: item.label,
      ...(item.path === undefined ? {} : { path: item.path }),
      ...(item.line === undefined ? {} : { line: item.line }),
      ...(item.page === undefined ? {} : { page: item.page }),
      ...(item.href === undefined ? {} : { href: item.href }),
      ...(libraryId === undefined ? {} : { libraryId }),
      ...(item.startLine === undefined ? {} : { startLine: item.startLine }),
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    }
  })
}

function parseMemoryMetaSourceRef(raw: unknown): MemoryGraphNodeMeta['sourceRef'] {
  const sanitized = sanitizeClientStudySourceRef(raw)
  if (sanitized === undefined) return undefined
  const out = {
    ...(sanitized.libraryId === undefined ? {} : { libraryId: sanitized.libraryId }),
    ...(sanitized.path === undefined ? {} : { path: sanitized.path }),
    ...(sanitized.title === undefined ? {} : { title: sanitized.title }),
    ...(sanitized.page === undefined ? {} : { page: sanitized.page }),
    ...(sanitized.startLine === undefined ? {} : { startLine: sanitized.startLine }),
    ...(sanitized.expectedSha256 === undefined ? {} : { expectedSha256: sanitized.expectedSha256 }),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Narrow an unknown `memoryMeta` blob (from `extra.memoryMeta` or `carried.node.memoryMeta`) to {@link MemoryGraphNodeMeta}. */
export function extractMemoryMeta(raw: unknown): MemoryGraphNodeMeta | undefined {
  if (!isPlainJsonObject(raw)) return undefined
  const sourceRef = parseMemoryMetaSourceRef(raw.sourceRef)
  const hasKnownField = typeof raw.memoryId === 'string'
    || typeof raw.scene === 'string'
    || typeof raw.mastery === 'string'
    || typeof raw.domain === 'string'
    || typeof raw.errorTag === 'string'
    || typeof raw.nextReviewAt === 'string'
    || typeof raw.fsrsRetrievability === 'number'
    || typeof raw.fsrsUrgency === 'number'
    || sourceRef !== undefined
  if (!hasKnownField) return undefined
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    memoryId: typeof raw.memoryId === 'string' ? raw.memoryId : '',
    scene: typeof raw.scene === 'string' ? raw.scene : '',
    topic: typeof raw.topic === 'string' ? raw.topic : undefined,
    tags,
    trustTier: typeof raw.trustTier === 'string' ? raw.trustTier : 'medium',
    freshness: raw.freshness === 'stale' ? 'stale' : 'fresh',
    stale: raw.stale === true || raw.freshness === 'stale',
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined,
    domain: typeof raw.domain === 'string' ? raw.domain : undefined,
    mastery: typeof raw.mastery === 'string' ? raw.mastery : undefined,
    fsrsRetrievability: typeof raw.fsrsRetrievability === 'number' && Number.isFinite(raw.fsrsRetrievability)
      ? raw.fsrsRetrievability
      : undefined,
    fsrsUrgency: typeof raw.fsrsUrgency === 'number' && Number.isFinite(raw.fsrsUrgency)
      ? raw.fsrsUrgency
      : undefined,
    nextReviewAt: typeof raw.nextReviewAt === 'string' ? raw.nextReviewAt : undefined,
    errorTag: typeof raw.errorTag === 'string' ? raw.errorTag : undefined,
    sourceRef,
  }
}

/** Read typed {@link MemoryGraphNodeMeta} from either `data.memoryMeta` or `data.carried.node.memoryMeta`. */
export function readNodeMemoryMeta(data: {
  readonly memoryMeta?: MemoryGraphNodeMeta | undefined
  readonly carried?: { readonly node?: Readonly<Record<string, unknown>> | undefined } | undefined
}): MemoryGraphNodeMeta | undefined {
  return extractMemoryMeta(data.memoryMeta) ?? extractMemoryMeta(data.carried?.node?.memoryMeta)
}
