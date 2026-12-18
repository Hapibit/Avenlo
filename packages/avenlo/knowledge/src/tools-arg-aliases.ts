/**
 * Strict camelCase/snake_case argument alias normalization for `@deepseek-ai/dsh-avenlo-knowledge` tools.
 * Rejects wrong types, empty/whitespace-only identifiers or hashes, and conflicting dual keys
 * so no CAS pin or library scope filter is ever silently dropped.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'

/** Canonical normalized arguments for `avenlo_kb_read`. */
export interface KnowledgeReadArguments {
  readonly path: string
  readonly library_id?: string
  readonly document_id?: string
  readonly chunk_id?: string
  readonly expected_sha256?: string
  readonly expected_revision_id?: string
  readonly content_offset?: number
  readonly page?: number
  readonly sheet?: string
  readonly start_line?: number
  readonly end_line?: number
  readonly verify_claim?: string
}

/** Canonical normalized arguments for `avenlo_kb_outline`. */
export interface KnowledgeOutlineArguments {
  readonly path: string
  readonly library_id?: string
}

/** Canonical normalized arguments for `avenlo_kb_search`. */
export interface KnowledgeSearchArguments {
  readonly query: string
  readonly top_k?: number
  readonly path_prefix?: string
  readonly library_id?: string
}

function pickSingleKey(
  raw: Record<string, unknown>,
  canonical: string,
  aliases: readonly string[],
): { readonly present: boolean; readonly value: unknown } {
  const presentKeys: string[] = []
  for (const key of [canonical, ...aliases]) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      presentKeys.push(key)
    }
  }
  if (presentKeys.length > 1) {
    throw new ToolArgsError([`knowledge: 请勿同时传入冲突的参数名：${presentKeys.join(', ')}`])
  }
  const first = presentKeys[0]
  return first === undefined ? { present: false, value: undefined } : { present: true, value: raw[first] }
}

function readStrictString(
  raw: Record<string, unknown>,
  canonical: string,
  aliases: readonly string[],
  options: { readonly allowBlank?: boolean; readonly normalizeHash?: boolean } = {},
): string | undefined {
  const picked = pickSingleKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'string') {
    throw new ToolArgsError([`knowledge: 参数 ${canonical} 必须为字符串。`])
  }
  const trimmed = picked.value.trim()
  if (trimmed.length === 0 && options.allowBlank !== true) {
    throw new ToolArgsError([`knowledge: 参数 ${canonical} 不能为空字符串，不需要时请省略该字段。`])
  }
  if (options.normalizeHash === true) return trimmed.toLowerCase()
  return options.allowBlank === true ? picked.value : trimmed
}

function readStrictInteger(
  raw: Record<string, unknown>,
  canonical: string,
  aliases: readonly string[],
): number | undefined {
  const picked = pickSingleKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'number' || !Number.isSafeInteger(picked.value)) {
    throw new ToolArgsError([`knowledge: 参数 ${canonical} 必须为安全整数。`])
  }
  return picked.value
}

function assertNoUnknownKnowledgeKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  canonicalList: readonly string[],
  toolName: string,
): void {
  const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowed.has(key))
  if (unknown.length > 0) {
    const suffix = canonicalList.length > 0 ? `（可用：${canonicalList.join(', ')}）` : '（该工具不接受参数）'
    throw new ToolArgsError([`knowledge (${toolName}): 不支持的参数字段 ${unknown.join(', ')}${suffix}`])
  }
}

/**
 * Reject unknown keys on zero-parameter `avenlo_kb_status`.
 * @param rawArgs - Raw argument object supplied to `avenlo_kb_status`.
 */
export function normalizeKnowledgeStatusArgs(rawArgs: Record<string, unknown>): void {
  assertNoUnknownKnowledgeKeys({ ...rawArgs }, new Set(), [], 'avenlo_kb_status')
}

/**
 * Reject unknown keys on `avenlo_kb_sync` (so singular `path` is never silently dropped into a full-workspace scan).
 * @param rawArgs - Raw `avenlo_kb_sync` tool arguments.
 * @param ragflow - Whether the active knowledge backend is RAGFlow (zero-parameter sync).
 * @returns Validated arguments object.
 */
export function normalizeKnowledgeSyncArgs<T extends { readonly paths?: string[] | undefined }>(
  rawArgs: T,
  ragflow: boolean,
): T {
  const canonical = ragflow ? [] : ['paths']
  assertNoUnknownKnowledgeKeys({ ...rawArgs }, new Set(canonical), canonical, 'avenlo_kb_sync')
  return rawArgs
}

/**
 * Normalize and strictly validate `avenlo_kb_read` arguments (supporting camelCase search-output aliases).
 * @param rawArgs - Raw `avenlo_kb_read` tool arguments.
 * @returns Canonicalized `avenlo_kb_read` arguments.
 */
export function normalizeKnowledgeReadArgs(rawArgs: KnowledgeReadArguments): KnowledgeReadArguments {
  const raw: Record<string, unknown> = { ...rawArgs }
  assertNoUnknownKnowledgeKeys(
    raw,
    new Set([
      'path', 'library_id', 'libraryId', 'document_id', 'documentId', 'chunk_id', 'chunkId',
      'expected_sha256', 'sha256', 'expectedSha256', 'expected_revision_id', 'revisionId', 'expectedRevisionId',
      'content_offset', 'nextOffsetChars', 'contentOffset', 'page', 'sheet', 'section',
      'start_line', 'startLine', 'end_line', 'endLine', 'verify_claim', 'verifyClaim',
    ]),
    ['path', 'library_id', 'document_id', 'chunk_id', 'expected_sha256', 'expected_revision_id', 'page', 'sheet', 'start_line', 'end_line', 'content_offset', 'verify_claim'],
    'avenlo_kb_read',
  )
  const expectedSha = readStrictString(raw, 'expected_sha256', ['sha256', 'expectedSha256'], { normalizeHash: true })
  const documentId = readStrictString(raw, 'document_id', ['documentId'])
  const chunkId = readStrictString(raw, 'chunk_id', ['chunkId'])
  const expectedRevisionId = readStrictString(raw, 'expected_revision_id', ['revisionId', 'expectedRevisionId'])
  const libraryId = readStrictString(raw, 'library_id', ['libraryId'])
  const sheet = readStrictString(raw, 'sheet', ['section'])
  const startLine = readStrictInteger(raw, 'start_line', ['startLine'])
  const endLine = readStrictInteger(raw, 'end_line', ['endLine'])
  const contentOffset = readStrictInteger(raw, 'content_offset', ['nextOffsetChars', 'contentOffset'])
  const verifyClaim = readStrictString(raw, 'verify_claim', ['verifyClaim'], { allowBlank: true })
  return {
    path: rawArgs.path,
    ...(documentId === undefined ? {} : { document_id: documentId }),
    ...(chunkId === undefined ? {} : { chunk_id: chunkId }),
    ...(expectedSha === undefined ? {} : { expected_sha256: expectedSha }),
    ...(expectedRevisionId === undefined ? {} : { expected_revision_id: expectedRevisionId }),
    ...(libraryId === undefined ? {} : { library_id: libraryId }),
    ...(rawArgs.page === undefined ? {} : { page: rawArgs.page }),
    ...(sheet === undefined ? {} : { sheet }),
    ...(startLine === undefined ? {} : { start_line: startLine }),
    ...(endLine === undefined ? {} : { end_line: endLine }),
    ...(contentOffset === undefined ? {} : { content_offset: contentOffset }),
    ...(verifyClaim === undefined ? {} : { verify_claim: verifyClaim }),
  }
}

/**
 * Normalize and strictly validate `avenlo_kb_search` arguments (supporting camelCase aliases).
 * @param rawArgs - Raw `avenlo_kb_search` tool arguments.
 * @returns Canonicalized `avenlo_kb_search` arguments.
 */
export function normalizeKnowledgeSearchArgs(rawArgs: KnowledgeSearchArguments): KnowledgeSearchArguments {
  const raw: Record<string, unknown> = { ...rawArgs }
  assertNoUnknownKnowledgeKeys(
    raw,
    new Set(['query', 'top_k', 'topK', 'path_prefix', 'pathPrefix', 'library_id', 'libraryId']),
    ['query', 'top_k', 'path_prefix', 'library_id'],
    'avenlo_kb_search',
  )
  const topK = readStrictInteger(raw, 'top_k', ['topK'])
  const pathPrefix = readStrictString(raw, 'path_prefix', ['pathPrefix'], { allowBlank: true })
  const libraryId = readStrictString(raw, 'library_id', ['libraryId'])
  return {
    query: rawArgs.query,
    ...(topK === undefined ? {} : { top_k: topK }),
    ...(pathPrefix === undefined ? {} : { path_prefix: pathPrefix }),
    ...(libraryId === undefined ? {} : { library_id: libraryId }),
  }
}

/**
 * Normalize and strictly validate `avenlo_kb_outline` arguments (supporting camelCase `libraryId`).
 * @param rawArgs - Raw `avenlo_kb_outline` tool arguments.
 * @returns Canonicalized `avenlo_kb_outline` arguments.
 */
export function normalizeKnowledgeOutlineArgs(rawArgs: KnowledgeOutlineArguments): KnowledgeOutlineArguments {
  const raw: Record<string, unknown> = { ...rawArgs }
  assertNoUnknownKnowledgeKeys(
    raw,
    new Set(['path', 'library_id', 'libraryId']),
    ['path', 'library_id'],
    'avenlo_kb_outline',
  )
  const libraryId = readStrictString(raw, 'library_id', ['libraryId'])
  return {
    path: rawArgs.path,
    ...(libraryId === undefined ? {} : { library_id: libraryId }),
  }
}
