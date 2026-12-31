/**
 * Strict camelCase/snake_case argument alias normalization and unknown-key rejection
 * for `@deepseek-ai/dsh-avenlo-memory` tools so optional filters, CAS/source pins,
 * and expiration timestamps are never silently dropped.
 *
 * @module @deepseek-ai/dsh-avenlo-memory/tools-arg-aliases
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { MemoryDomain } from './types.ts'

function assertNoUnknownKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  canonicalList: readonly string[],
  toolLabel: string,
): void {
  const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowed.has(key))
  if (unknown.length > 0) {
    throw new ToolArgsError([`memory (${toolLabel}): 不支持的参数字段 ${unknown.join(', ')}（可用：${canonicalList.join(', ')}）`])
  }
}

function pickAliasKey(
  raw: Record<string, unknown>,
  canonical: string,
  aliases: readonly string[],
): { readonly present: boolean; readonly value: unknown } {
  const presentKeys: string[] = []
  for (const key of [canonical, ...aliases]) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) presentKeys.push(key)
  }
  if (presentKeys.length > 1) {
    throw new ToolArgsError([`memory: 请勿同时传入冲突的参数名：${presentKeys.join(', ')}`])
  }
  const first = presentKeys[0]
  return first === undefined ? { present: false, value: undefined } : { present: true, value: raw[first] }
}

function readStrictString(raw: Record<string, unknown>, canonical: string, aliases: readonly string[]): string | undefined {
  const picked = pickAliasKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'string') throw new ToolArgsError([`memory: 参数 ${canonical} 必须为字符串。`])
  return picked.value
}

function readStrictInteger(raw: Record<string, unknown>, canonical: string, aliases: readonly string[]): number | undefined {
  const picked = pickAliasKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'number' || !Number.isSafeInteger(picked.value)) {
    throw new ToolArgsError([`memory: 参数 ${canonical} 必须为安全整数。`])
  }
  return picked.value
}

function readStrictBoolean(raw: Record<string, unknown>, canonical: string, aliases: readonly string[]): boolean | undefined {
  const picked = pickAliasKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'boolean') throw new ToolArgsError([`memory: 参数 ${canonical} 必须为布尔值。`])
  return picked.value
}

function readStrictStringArray(raw: Record<string, unknown>, canonical: string, aliases: readonly string[]): string[] | undefined {
  const picked = pickAliasKey(raw, canonical, aliases)
  if (!picked.present) return undefined
  if (!Array.isArray(picked.value) || picked.value.some(item => typeof item !== 'string')) {
    throw new ToolArgsError([`memory: 参数 ${canonical} 必须为字符串数组。`])
  }
  return picked.value as string[]
}

/**
 * Reject unrecognized keys on `avenlo_memory_index`.
 * @param args - Raw `avenlo_memory_index` tool arguments.
 * @returns Validated arguments object.
 */
export function normalizeMemoryIndexArgs(
  args: { readonly domain?: MemoryDomain | undefined },
): { readonly domain?: MemoryDomain | undefined } {
  assertNoUnknownKeys({ ...args }, new Set(['domain']), ['domain'], 'avenlo_memory_index')
  return args
}

/**
 * Normalize camelCase aliases and reject unknown keys on `avenlo_memory_search`.
 * @param args - Raw `avenlo_memory_search` tool arguments.
 * @returns Normalized arguments with canonical `cross_workspace`, `due_study_only`, `query`, and `limit` fields.
 */
export function normalizeMemorySearchArgs<T extends {
  readonly query?: string | undefined
  readonly category?: 'user_fact' | 'ai_background' | 'shared_experience' | undefined
  readonly domain?: MemoryDomain | undefined
  readonly topic?: string | undefined
  readonly cross_workspace?: boolean | undefined
  readonly due_study_only?: boolean | undefined
  readonly limit?: number | undefined
}>(args: T): T & { readonly query: string; readonly due_study_only?: boolean | undefined } {
  const raw: Record<string, unknown> = { ...args }
  assertNoUnknownKeys(
    raw,
    new Set([
      'query', 'category', 'domain', 'topic',
      'cross_workspace', 'crossWorkspace',
      'due_study_only', 'dueStudyOnly',
      'limit', 'top_k', 'topK',
    ]),
    ['query', 'category', 'domain', 'topic', 'cross_workspace', 'due_study_only', 'limit'],
    'avenlo_memory_search',
  )
  const crossWorkspace = readStrictBoolean(raw, 'cross_workspace', ['crossWorkspace'])
  const dueStudyOnly = readStrictBoolean(raw, 'due_study_only', ['dueStudyOnly'])
  const limit = readStrictInteger(raw, 'limit', ['top_k', 'topK'])
  const query = typeof raw['query'] === 'string'
    ? raw['query']
    : (dueStudyOnly === true && raw['query'] === undefined ? '' : undefined)
  if (query === undefined) {
    throw new ToolArgsError(['memory: 参数 query 必须为字符串。'])
  }
  return {
    ...args,
    query,
    ...(crossWorkspace === undefined ? {} : { cross_workspace: crossWorkspace }),
    ...(dueStudyOnly === undefined ? {} : { due_study_only: dueStudyOnly }),
    ...(limit === undefined ? {} : { limit }),
  }
}

function parseCanonicalExpiresAt(rawExpiresAt: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/u.exec(rawExpiresAt)
  if (match === null) {
    throw new ToolArgsError(['memory: expires_at 必须为带时区的有效 ISO-8601 时间戳（如 2026-12-31T00:00:00Z 或 2026-12-31T23:59:59+08:00）。'])
  }
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6])
  const probe = new Date(Date.UTC(year, month - 1, day))
  const validCalendarDate = month >= 1 && month <= 12 && day >= 1 && day <= 31
    && probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  const validClock = hour <= 23 && minute <= 59 && second <= 59
  const validOffset = match[7] === 'Z' || (Number(match[9]) <= 23 && Number(match[10]) <= 59)
  const parsedMs = Date.parse(rawExpiresAt)
  if (!validCalendarDate || !validClock || !validOffset || !Number.isFinite(parsedMs)) {
    throw new ToolArgsError([`memory: expires_at 不是合法的日历日期或时间：${rawExpiresAt}`])
  }
  return new Date(parsedMs).toISOString()
}

/**
 * Normalize camelCase aliases and reject unknown keys on `avenlo_memory_remember` / `avenlo_memory_correct`.
 * @param args - Raw memory write tool arguments.
 * @param operation - Write operation mode (`'remember'` or `'correct'`).
 * @returns Normalized arguments with canonical snake_case fields.
 */
export function normalizeMemoryWriteArgs<T extends {
  readonly expires_at?: string | undefined
  readonly derived_from?: string[] | undefined
  readonly source_seq?: number | undefined
  readonly artifact_ref?: string | undefined
  readonly evolution_intent?: 'change' | 'correct' | undefined
}>(args: T, operation: 'remember' | 'correct'): T {
  const raw: Record<string, unknown> = { ...args }
  const canonical = [
    'category', 'text', 'detail', 'nature', 'scope', 'expires_at', 'replaces',
    ...(operation === 'remember' ? ['merge'] : []),
    'derived_from', 'source_seq', 'domain', 'kind', 'topic', 'mastery',
    'tags', 'globs', 'artifact_ref', 'quote', 'evidence', 'evolution_intent',
  ]
  const allowed = new Set([
    ...canonical,
    'expiresAt', 'derivedFrom', 'sourceSeq', 'artifactRef', 'evolutionIntent',
  ])
  assertNoUnknownKeys(raw, allowed, canonical, operation === 'remember' ? 'avenlo_memory_remember' : 'avenlo_memory_correct')
  const rawExpiresAt = readStrictString(raw, 'expires_at', ['expiresAt'])
  const expiresAt = rawExpiresAt === undefined ? undefined : parseCanonicalExpiresAt(rawExpiresAt)
  if (operation === 'remember') {
    const mergeIds = readStrictStringArray(raw, 'merge', [])
    const replacesId = readStrictString(raw, 'replaces', [])
    if (mergeIds !== undefined) {
      if (replacesId !== undefined) {
        throw new ToolArgsError(['memory: merge 与 replaces 不能同时传入。'])
      }
      const trimmedIds = mergeIds.map(id => id.trim())
      if (trimmedIds.length < 2 || trimmedIds.some(id => id.length === 0) || new Set(trimmedIds).size !== trimmedIds.length) {
        throw new ToolArgsError(['memory: merge 必须包含至少 2 个互不重复的非空记忆 ID。'])
      }
    }
  }
  const derivedFrom = readStrictStringArray(raw, 'derived_from', ['derivedFrom'])
  const sourceSeq = readStrictInteger(raw, 'source_seq', ['sourceSeq'])
  const artifactRef = readStrictString(raw, 'artifact_ref', ['artifactRef'])
  const evolutionIntent = readStrictString(raw, 'evolution_intent', ['evolutionIntent'])
  if (evolutionIntent !== undefined && evolutionIntent !== 'change' && evolutionIntent !== 'correct') {
    throw new ToolArgsError(['memory: 参数 evolution_intent 必须为 "change" 或 "correct"。'])
  }
  return {
    ...args,
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    ...(derivedFrom === undefined ? {} : { derived_from: derivedFrom }),
    ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }),
    ...(artifactRef === undefined ? {} : { artifact_ref: artifactRef }),
    ...(evolutionIntent === undefined ? {} : { evolution_intent: evolutionIntent }),
  }
}

/**
 * Normalize camelCase aliases and reject unknown keys on `avenlo_memory_draft`.
 * @param args - Raw `avenlo_memory_draft` tool arguments.
 * @returns Normalized arguments with canonical `derived_from` and `source_seq` fields.
 */
export function normalizeMemoryDraftArgs<T extends {
  readonly derived_from?: string[] | undefined
  readonly source_seq?: number | undefined
}>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  const canonical = ['category', 'text', 'detail', 'nature', 'replaces', 'derived_from', 'source_seq']
  assertNoUnknownKeys(raw, new Set([...canonical, 'derivedFrom', 'sourceSeq']), canonical, 'avenlo_memory_draft')
  const derivedFrom = readStrictStringArray(raw, 'derived_from', ['derivedFrom'])
  const sourceSeq = readStrictInteger(raw, 'source_seq', ['sourceSeq'])
  return {
    ...args,
    ...(derivedFrom === undefined ? {} : { derived_from: derivedFrom }),
    ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }),
  }
}

/**
 * Reject unknown keys on `avenlo_memory_review`.
 * @param args - Raw `avenlo_memory_review` tool arguments.
 * @returns Validated arguments object.
 */
export function normalizeMemoryReviewArgs<T extends { readonly ids: string[] }>(args: T): T {
  assertNoUnknownKeys({ ...args }, new Set(['ids']), ['ids'], 'avenlo_memory_review')
  if (
    !Array.isArray(args.ids)
    || args.ids.length < 1
    || args.ids.length > 8
    || args.ids.some(id => typeof id !== 'string' || id.trim().length === 0)
    || new Set(args.ids.map(id => id.trim())).size !== args.ids.length
  ) {
    throw new ToolArgsError(['memory (avenlo_memory_review): ids 必须为 1–8 个不重复的非空草稿 ID。'])
  }
  return args
}

/**
 * Normalize `sourceSeq` alias and reject unknown keys on `avenlo_memory_forget`.
 * @param args - Raw `avenlo_memory_forget` tool arguments.
 * @returns Normalized arguments with canonical `source_seq`.
 */
export function normalizeMemoryForgetArgs<T extends { readonly ids: string[]; readonly source_seq?: number | undefined }>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  assertNoUnknownKeys(raw, new Set(['ids', 'source_seq', 'sourceSeq']), ['ids', 'source_seq'], 'avenlo_memory_forget')
  const sourceSeq = readStrictInteger(raw, 'source_seq', ['sourceSeq'])
  return { ...args, ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }) }
}

/**
 * Normalize `memoryIds`/`sourceSeq` aliases and reject unknown keys on `avenlo_recent_note`.
 * @param args - Raw `avenlo_recent_note` tool arguments.
 * @returns Normalized arguments with canonical `memory_ids` and `source_seq`.
 */
export function normalizeRecentNoteArgs<T extends {
  readonly memory_ids?: string[] | undefined
  readonly source_seq?: number | undefined
}>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  const canonical = ['text', 'detail', 'sharing', 'memory_ids', 'source_seq']
  assertNoUnknownKeys(raw, new Set([...canonical, 'memoryIds', 'sourceSeq']), canonical, 'avenlo_recent_note')
  const memoryIds = readStrictStringArray(raw, 'memory_ids', ['memoryIds'])
  const sourceSeq = readStrictInteger(raw, 'source_seq', ['sourceSeq'])
  return {
    ...args,
    ...(memoryIds === undefined ? {} : { memory_ids: memoryIds }),
    ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }),
  }
}

/**
 * Normalize `sourceSeq` alias and reject unknown keys on `avenlo_memory_study_review`.
 * @param args - Raw `avenlo_memory_study_review` tool arguments.
 * @returns Normalized arguments with canonical `source_seq`.
 */
export function normalizeStudyReviewArgs<T extends { readonly source_seq?: number | undefined }>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  assertNoUnknownKeys(raw, new Set(['id', 'rating', 'source_seq', 'sourceSeq']), ['id', 'rating', 'source_seq'], 'avenlo_memory_study_review')
  const sourceSeq = readStrictInteger(raw, 'source_seq', ['sourceSeq'])
  return { ...args, ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }) }
}

/**
 * Normalize `candidateId` alias and reject unknown keys on `avenlo_memory_experience`.
 * @param args - Raw `avenlo_memory_experience` tool arguments.
 * @returns Normalized arguments with canonical `candidate_id`.
 */
export function normalizeExperienceToolArgs<T extends {
  readonly action: 'list' | 'remember'
  readonly candidate_id?: string | undefined
}>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  const canonical = args.action === 'list' ? ['action'] : ['action', 'candidate_id', 'category', 'scope']
  const allowed = args.action === 'list' ? new Set(canonical) : new Set([...canonical, 'candidateId'])
  assertNoUnknownKeys(raw, allowed, canonical, 'avenlo_memory_experience')
  const candidateId = args.action === 'remember' ? readStrictString(raw, 'candidate_id', ['candidateId']) : undefined
  return { ...args, ...(candidateId === undefined ? {} : { candidate_id: candidateId }) }
}

/**
 * Normalize `evidenceRefs` alias and reject unknown keys on `avenlo_memory_propose`.
 * @param args - Raw `avenlo_memory_propose` tool arguments.
 * @returns Normalized arguments with canonical `evidence_refs`.
 */
export function normalizeMemoryProposeArgs<T extends {
  readonly evidence_refs?: string[] | undefined
}>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  const canonical = ['text', 'category', 'domain', 'kind', 'topic', 'evidence_refs']
  assertNoUnknownKeys(raw, new Set([...canonical, 'evidenceRefs']), canonical, 'avenlo_memory_propose')
  const evidenceRefs = readStrictStringArray(raw, 'evidence_refs', ['evidenceRefs'])
  return { ...args, ...(evidenceRefs === undefined ? {} : { evidence_refs: evidenceRefs }) }
}

const COMPANION_PROFILE_ROUTING_HINT =
  '提示：若用户意在修改搭子名字、对主人的称呼或说话风格，请同步调用 avenlo_companion_profile_set（仅本轮临时调整请用 avenlo_companion_posture）以使跨端称呼与界面设置生效。'

const COMPANION_PROFILE_INTENT_RE =
  /(?:以后|之后|请|帮我|从现在起)?(?:叫我|称呼我|喊我).{1,12}|(?:给你改名|改名叫|换个名字叫|以后你叫)|(?:说话|回复|回答)(?:别太|不要太|更|保持)(?:啰嗦|长|简短|温柔|严肃|活泼|简洁)/u

/**
 * Return a non-blocking routing hint when a memory write matches companion rename,
 * owner-address, or speaking-style change intent that should also update companion profile settings.
 * @param text - Proposed memory text passed to `avenlo_memory_remember`.
 * @returns Redirect hint text when matched; otherwise `undefined`.
 */
export function companionRoutingHintForMemoryText(text: string): string | undefined {
  return COMPANION_PROFILE_INTENT_RE.test(text) ? COMPANION_PROFILE_ROUTING_HINT : undefined
}
