import {
  isTombstonedInCoreDbInTx,
  recordCoreTombstonesInTx,
  stripLeadingSpeakerPrefixes,
  type CoreTombstoneRecordInput,
} from './memory-tombstone-guard.ts'
import { isRecord } from './qq-shared-utils.ts'
import { asSqlString, sliceUtf16Safe, type SqlDatabaseLike, type SqlPrepareFn } from './types.ts'

const RECALL_STOPWORDS: ReadonlySet<string> = new Set([
  '什么', '怎么', '这个', '那个', '一个', '我们', '你们', '他们', '它们', '就是', '不是', '可以', '没有', '知道',
  '现在', '然后', '因为', '所以', '但是', '如果', '还是', '真的', '觉得', '应该', '已经', '一直', '这样', '那样',
  '自己', '时候', '东西', '事情', '地方', '问题', '感觉', '可能', '要不', '一下', '一点', '你好', '哈哈', '好的',
  '谢谢', '收到', '今天', '明天', '昨天', '这里', '那里', '大家', '为什么',
])

const SECRET_LIKE_RE = new RegExp(
  [
    '\\bsk-[A-Za-z0-9_-]{8,}\\b',
    '|\\bgh[pousr]_[A-Za-z0-9_]{16,}\\b',
    '|\\bgithub_pat_[A-Za-z0-9_]{16,}\\b',
    '|\\bglpat-[A-Za-z0-9_-]{16,}\\b',
    '|\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b',
    '|\\bAIza[0-9A-Za-z_-]{20,}\\b',
    '|\\bAKIA[0-9A-Z]{16}\\b',
    '|\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]+)?\\b',
    '|-----BEGIN\\s+[A-Z0-9\\s-]*PRIVATE\\s+KEY-----',
    '|\\bBearer\\s+[A-Za-z0-9._~+/=-]{6,}(?=$|\\s|[^A-Za-z0-9._~+/=-])',
    '|\\bapi[_-]?key\\b',
    '|(?:api[\\s_-]?key|access[\\s_-]?token|refresh[\\s_-]?token|secret[\\s_-]?key|password|passwd|passphrase|secret|token|密钥|密码|口令)\\s*(?:[:=：]|是|为|\\bis\\b)\\s*\\S+',
  ].join(''),
  'iu',
)

const CORE_MEMORY_BRIDGE_PREFIX = 'qq-owner:'
/** Unified UTF-8 byte ceiling shared by `owner_main` scoped memories and bridged `memories` rows. */
export const MAX_BRIDGED_TEXT_BYTES = 1_536
const MIN_ANCHORED_MEANINGFUL_CHARS = 4
const MAX_SUPERSEDED_CHAIN_HOPS = 10
const LEADING_NON_WORD_RE = /^[\s\p{P}\p{S}]+/u
const CHITCHAT_PREFIX_RE = new RegExp(
  [
    '^(?:good\\s*morning|good\\s*night|thank\\s*you|在不在|早上好|中午好|晚上好|没问题|知道了|不客气',
    '|byebye|thanks|morning|hello|okay|yeah|nope|lmao|(?:ha)+|(?:he)+|233+|666+',
    '|在吗|在么|你好|您好|哈喽|早安|午安|晚安|好的|好哒|好滴|好嘞|好呀|好啊|好吧',
    '|收到|明白|了解|谢谢|多谢|感谢|拜拜|再见|回见|night|hey|yes|yep|yup|thx|bye|lol|hi|ok|kk|ty',
    '|嗨|嗯+|哦+|啊+|呀+|嘛+|啦+|哈+|呵+|嘻+|嘿+)(?![a-z0-9])',
  ].join(''),
  'iu',
)
const HIGH_SIGNAL_PERSONAL_CUE_RE = new RegExp(
  [
    '喜欢|讨厌|偏好|习惯|忌口|过敏|不耐(?:受)?|不吃|不喝|爱吃|爱喝|常喝|常吃|常用|惯用|吃素|戒(?:糖|烟|酒|咖啡)',
    '|叫我|称呼我|我叫|我是|我住|住在|定居|搬到|搬去|我在|我养|养了|我家|老家|我的|生日|纪念日|毕业|工作|职业|专业',
    '|我(?:平时|主要|主力|一直|现在|一般|改|换)?用|改用|换用|主力机|电脑是|手机是|系统是|我学|我做|我怕|我恐',
    '|家人|父母|爸爸|妈妈|老公|老婆|对象|男友|女友|孩子|儿子|女儿|宠物|猫|狗',
    '|约定|答应|提醒我?|记得|别忘|准备去?|打算去?|计划|明天|后天|今晚|周末|周[一二三四五六日天]|星期[一二三四五六日天]',
    '|\\d{1,2}月\\d{1,2}[日号]|\\d{1,2}[:：点]\\d{0,2}|开会|出差|复查|考试|面试|航班|高铁|机场|ddl|deadline',
    '|\\b(?:i\\s+(?:prefer|like|love|hate|dislike|live\\s+in|work\\s+(?:as|in)|have\\s+a|am\\s+(?:allergic\\s+to|a\\s+)|use|switched\\s+to|run|own|study|code\\s+in)',
    '|my\\s+(?:name|birthday|hometown|pet|cat|dog|allergy|preference|habit|meeting|flight|laptop|phone|pc|mac)',
    '|call\\s+me|remind\\s+me|promise|allergic\\s+to)\\b',
  ].join(''),
  'iu',
)
const OWNER_CONSTRAINT_FACT_RE = new RegExp(
  [
    '过敏|忌口|不耐(?:受)?|不吃|不喝|吃素|戒(?:糖|烟|酒|咖啡)',
    '|\\ballergic\\b|\\ballergy\\b',
  ].join(''),
  'iu',
)
const OWNER_IDENTITY_FACT_RE = new RegExp(
  [
    '我叫|叫我|称呼|我是|住在|我住|搬到|搬去|定居|老家|生日|纪念日|毕业|工作|职业|专业',
    '|宠物|养了|我家|家人|父母|爸爸|妈妈|老公|老婆|对象|男友|女友|孩子|儿子|女儿',
    '|\\b(?:live\\s+in|my\\s+(?:name|birthday|hometown|pet|cat|dog)|call\\s+me|birthday|work\\s+(?:as|in)|i\\s+am\\s+a)\\b',
  ].join(''),
  'iu',
)
const OWNER_PREFERENCE_FACT_RE = new RegExp(
  [
    '喜欢|讨厌|偏好|习惯|爱吃|爱喝|常喝|常吃|常用|惯用|主力机|电脑是|电脑用|手机是|系统是',
    '|我(?:平时|主要|主力|一直|现在|一般|改|换)?用|改用|换用',
    '|\\b(?:prefer|like|love|hate|dislike)\\b',
  ].join(''),
  'iu',
)
const OWNER_PROMISE_RE = /约定|答应|提醒我?|记得|别忘|\b(?:promise|remind\s+me)\b/iu
const LEADING_OWNER_SUBJECT_RE = /^(?:用户(?!名|端|组|量|数)|主人|我(?!们))/u

interface BridgedCoreMemoryClassification {
  readonly category: 'user_fact' | 'shared_experience'
  readonly kind: 'profile' | 'promise' | 'life'
  readonly tier: 'long_term' | 'short_term'
  readonly reusableKind: 'constraint' | 'identity' | 'preference' | 'ephemeral'
}

/** Classify a bridged owner QQ memory into unified `avenlo-memory` category, kind, tier, and reusableKind. */
export function classifyOwnerBridgedMemory(text: string, curated: boolean): BridgedCoreMemoryClassification {
  const normalized = stripLeadingSpeakerPrefixes(text.normalize('NFKC'))
  if (OWNER_CONSTRAINT_FACT_RE.test(normalized)) {
    return { category: 'user_fact', kind: 'profile', tier: 'long_term', reusableKind: 'constraint' }
  }
  if (OWNER_IDENTITY_FACT_RE.test(normalized)) {
    return { category: 'user_fact', kind: 'profile', tier: 'long_term', reusableKind: 'identity' }
  }
  if (OWNER_PREFERENCE_FACT_RE.test(normalized)) {
    return { category: 'user_fact', kind: 'profile', tier: 'long_term', reusableKind: 'preference' }
  }
  if (OWNER_PROMISE_RE.test(normalized)) {
    return { category: 'shared_experience', kind: 'promise', tier: 'long_term', reusableKind: 'ephemeral' }
  }
  return {
    category: 'shared_experience',
    kind: 'life',
    tier: curated ? 'long_term' : 'short_term',
    reusableKind: 'ephemeral',
  }
}

/**
 * Normalize owner memory text for cross-surface canonical deduplication
 * (strip speaker prefix, NFKC, lowercase, strip whitespace/punctuation, align leading owner pronoun).
 */
export function normalizeMemoryDedupText(text: string): string {
  const collapsed = stripLeadingSpeakerPrefixes(text.normalize('NFKC'))
    .toLocaleLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim()
  if (!collapsed) return ''
  const withoutOwnerSubject = collapsed.replace(LEADING_OWNER_SUBJECT_RE, '')
  return withoutOwnerSubject.length >= 3 ? withoutOwnerSubject : collapsed
}

/** SQLite DDL for tracking verified `owner_main` rows bridged into `avenlo-memory`'s `memories` table. */
export const QQ_CORE_MEMORY_BRIDGE_DDL = `
CREATE TABLE IF NOT EXISTS qq_core_memory_bridge (
  qq_memory_id INTEGER PRIMARY KEY,
  core_memory_id TEXT NOT NULL UNIQUE,
  owner_qq_id TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qq_core_memory_bridge_owner
  ON qq_core_memory_bridge (owner_qq_id, owner_epoch);`.trim()

/** Extract deduplicated Chinese 2/3-gram and ASCII tokens for lightweight memory & topic recall.
 * @param text - Input text to tokenize.
 * @param max - Maximum number of tokens to return.
 * @returns Normalized keyword list.
 */
export function extractRecallKeywords(text: string, max = 24): string[] {
  const raw = text.normalize('NFKC')
  const words = new Set<string>()
  for (const token of raw.split(/[^A-Za-z0-9_]+/u)) {
    const clean = token.trim().toLowerCase()
    if (clean.length >= 2 && clean.length <= 24) words.add(clean)
  }
  const hanRuns = raw.match(/[\u4e00-\u9fff]{2,}/gu) ?? []
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bi = run.slice(i, i + 2)
      if (!RECALL_STOPWORDS.has(bi)) words.add(bi)
    }
    for (let i = 0; i < run.length - 2; i += 1) {
      const tri = run.slice(i, i + 3)
      if (!RECALL_STOPWORDS.has(tri)) words.add(tri)
    }
  }
  return [...words].slice(0, Math.max(1, Math.min(64, Math.trunc(max))))
}

const EXTERNAL_URL_RE = /(?:https?:\/\/|www\.)\S+|\b(?:b23\.tv|(?:[a-z0-9-]+\.)?(?:bilibili\.com|douyin\.com|iesdouyin\.com))\/\S+/iu

/** Check whether text contains an external HTTP(S)/social URL that must not bridge directly into `T1_CONFIRMED`.
 * @param text - Candidate message or extracted memory text.
 * @returns `true` when an external URL pattern is present.
 */
export function containsExternalUrl(text: string): boolean {
  return EXTERNAL_URL_RE.test(text.normalize('NFKC'))
}

/** Check whether text appears to contain credentials or private key material that must not be bridged.
 * @param text - Candidate memory text.
 * @returns `true` when secret-like patterns are present.
 */
export function looksLikeSecretText(text: string): boolean {
  const normalized = text.normalize('NFKC')
  return SECRET_LIKE_RE.test(text) || SECRET_LIKE_RE.test(normalized)
}

/** Check whether `avenlo-memory`'s full `memories` + `memory_meta` schema is initialized in the shared SQLite DB.
 * @param prepare - Prepared statement factory on the active SQLite connection.
 * @returns `true` only when both `memories` and `memory_meta` tables exist.
 */
export function hasCoreMemoriesSchema(prepare: SqlPrepareFn): boolean {
  const rows = prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memories', 'memory_meta')",
  ).all()
  let hasMemories = false
  let hasMeta = false
  for (const row of rows) {
    if (row.name === 'memories') hasMemories = true
    else if (row.name === 'memory_meta') hasMeta = true
  }
  return hasMemories && hasMeta
}

function bumpCoreMemoryDocRevInTx(prepare: SqlPrepareFn): void {
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get()
  const raw = typeof row?.value === 'string' ? Number(row.value) : 0
  const next = Number.isSafeInteger(raw) && raw >= 0 ? raw + 1 : 1
  prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(next))
}

/** Truncate owner memory text consistently to `maxBytes` UTF-8 bytes without splitting UTF-16 surrogates. */
export function clampOwnerMemoryText(input: string, maxBytes = MAX_BRIDGED_TEXT_BYTES): string {
  let out = sliceUtf16Safe(input.trim(), maxBytes)
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > maxBytes) {
    out = sliceUtf16Safe(out, Math.max(1, Math.floor(out.length * 0.85)))
  }
  return out.trim()
}

function isPureChitchatText(text: string): boolean {
  let offset = 0
  let matchedAnyToken = false
  while (offset < text.length) {
    const rest = text.slice(offset)
    const leadingSkip = LEADING_NON_WORD_RE.exec(rest)
    if (leadingSkip) {
      offset += leadingSkip[0].length
      if (offset >= text.length) break
    }
    const token = CHITCHAT_PREFIX_RE.exec(text.slice(offset))
    if (!token || token[0].length === 0) return false
    matchedAnyToken = true
    offset += token[0].length
  }
  return matchedAnyToken
}

/** Check whether an LLM-distilled atomic owner memory passes basic non-chitchat and length checks. */
export function isCuratedOwnerMemoryEligible(text: string): boolean {
  const normalized = stripLeadingSpeakerPrefixes(text.normalize('NFKC'))
  if (!normalized || isPureChitchatText(normalized)) return false
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  return meaningfulCount >= MIN_ANCHORED_MEANINGFUL_CHARS
}

/**
 * Determine whether a raw owner QQ message is casual chitchat or unanchored banter that must stay in
 * `qq_chat_messages` (for multi-turn context, diary, and later LLM distillation) rather than polluting
 * `memories` as `T1_CONFIRMED`. Strips leading `Nickname: ` speaker prefixes and accepts genuine
 * personal facts, preferences, devices, relationships, and schedules at >=4 meaningful chars.
 * @param text - Candidate raw owner message text.
 * @returns `true` when the message should be skipped for direct core `memories` bridging.
 */
export function isLowSignalOwnerChitchat(text: string): boolean {
  const normalized = stripLeadingSpeakerPrefixes(text.normalize('NFKC'))
  if (!normalized) return true
  if (isPureChitchatText(normalized)) return true
  const meaningfulCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length
  if (meaningfulCount < MIN_ANCHORED_MEANINGFUL_CHARS) return true
  return !HIGH_SIGNAL_PERSONAL_CUE_RE.test(normalized)
}

function hasMemoriesFactIdColumn(prepare: SqlPrepareFn): boolean {
  const cols = prepare('PRAGMA table_info(memories)').all()
  return cols.some(col => asSqlString(col.name) === 'fact_id')
}

function bumpCoreMemoryUseCountPayload(rawPayloadJson: string, nowIso: string): string {
  try {
    const parsed: unknown = JSON.parse(rawPayloadJson)
    if (isRecord(parsed)) {
      const currentUse = typeof parsed.useCount === 'number' && Number.isSafeInteger(parsed.useCount) && parsed.useCount >= 0
        ? parsed.useCount
        : 1
      return JSON.stringify({
        ...parsed,
        useCount: currentUse + 1,
        lastUsedAt: nowIso,
      })
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
  }
  return rawPayloadJson
}

function findActiveDuplicateCoreMemoryInTx(
  prepare: SqlPrepareFn,
  canonicalText: string,
  nowMs: number,
): { readonly id: string; readonly payloadJson: string } | null {
  if (!canonicalText) return null
  const rows = prepare(
    `SELECT id, text, valid_from, valid_to, payload_json
     FROM memories
     WHERE status = 'active'
       AND scope_kind = 'global'
       AND category != 'ai_background'
     ORDER BY updated_at DESC`,
  ).all()
  for (const row of rows) {
    if (isTimestampInFuture(row.valid_from, nowMs) || isTimestampPassed(row.valid_to, nowMs)) continue
    if (isExcludedByCorePayload(row.payload_json, nowMs)) continue
    const id = asSqlString(row.id).trim()
    const text = asSqlString(row.text)
    if (!id || !text) continue
    if (normalizeMemoryDedupText(text) === canonicalText) {
      return { id, payloadJson: asSqlString(row.payload_json) }
    }
  }
  return null
}

/** List active global owner memory texts in `memories` for cross-surface deduplication during QQ curation. */
export function listActiveCoreOwnerMemoryTexts(prepare: SqlPrepareFn, nowMs: number): string[] {
  if (!hasCoreMemoriesSchema(prepare)) return []
  const rows = prepare(
    `SELECT text, valid_from, valid_to, payload_json
     FROM memories
     WHERE status = 'active'
       AND scope_kind = 'global'
       AND category != 'ai_background'
     ORDER BY updated_at DESC`,
  ).all()
  const out: string[] = []
  for (const row of rows) {
    if (isTimestampInFuture(row.valid_from, nowMs) || isTimestampPassed(row.valid_to, nowMs)) continue
    if (isExcludedByCorePayload(row.payload_json, nowMs)) continue
    const text = asSqlString(row.text).trim()
    if (text) out.push(text)
  }
  return out
}

/** Bridge a verified `owner_main` + `owner_trusted` QQ memory into `avenlo-memory`'s `memories` table.
 * Strictly no-ops when `avenlo-memory` tables are absent, text fails signal checks, contains secrets,
 * or matches an existing tombstone in `memory_tombstones`. Reuses an existing active global memory row
 * (bumping `useCount` without inserting a duplicate) when canonical text already exists.
 * @param prepare - Statement factory inside the active write transaction.
 * @param input - Verified owner memory identity, sanitized content, and optional `curated` flag.
 * @returns Created or reused core memory ID, or `null` when skipped.
 */
export function bridgeOwnerMemoryToCoreInTx(
  prepare: SqlPrepareFn,
  input: {
    readonly qqMemoryId: number
    readonly ownerQqId: string
    readonly ownerEpoch: number
    readonly content: string
    readonly nowMs: number
    readonly curated?: boolean | undefined
    readonly alreadyTombstoneChecked?: boolean | undefined
    readonly db?: SqlDatabaseLike | undefined
  },
): string | null {
  if (!hasCoreMemoriesSchema(prepare)) return null
  const trimmed = clampOwnerMemoryText(input.content, MAX_BRIDGED_TEXT_BYTES)
  const eligible = input.curated === true
    ? isCuratedOwnerMemoryEligible(trimmed)
    : !isLowSignalOwnerChitchat(trimmed)
  if (!eligible || looksLikeSecretText(trimmed)) return null
  if (input.alreadyTombstoneChecked !== true && isTombstonedInCoreDbInTx(prepare, trimmed, input.db)) return null
  const coreId = `${CORE_MEMORY_BRIDGE_PREFIX}e${input.ownerEpoch}:${input.qqMemoryId}`
  const nowIso = new Date(input.nowMs).toISOString()
  const canonicalText = normalizeMemoryDedupText(trimmed)
  const existing = findActiveDuplicateCoreMemoryInTx(prepare, canonicalText, input.nowMs)
  if (existing && existing.id !== coreId) {
    const nextPayloadJson = bumpCoreMemoryUseCountPayload(existing.payloadJson, nowIso)
    prepare('UPDATE memories SET updated_at = ?, payload_json = ? WHERE id = ?')
      .run(nowIso, nextPayloadJson, existing.id)
    bumpCoreMemoryDocRevInTx(prepare)
    return existing.id
  }

  const classification = classifyOwnerBridgedMemory(trimmed, input.curated === true)
  const payload = {
    id: coreId,
    category: classification.category,
    text: trimmed,
    source: {
      kind: 'owner-ui',
      operationId: `qq-owner-dm:e${input.ownerEpoch}:${input.qqMemoryId}`,
      detail: 'Verified owner_main QQ conversation memory',
      nature: 'reported',
    },
    scope: { kind: 'global' },
    createdAt: nowIso,
    lastUsedAt: nowIso,
    useCount: 1,
    factId: coreId,
    status: 'active',
    approvedBy: 'avenlo-qq-owner-bridge',
    domain: 'daily',
    kind: classification.kind,
    trustTier: 'T1_CONFIRMED',
    tier: classification.tier,
    reusableKind: classification.reusableKind,
    tags: ['qq_owner_dm'],
    validFrom: nowIso,
  }
  const payloadJson = JSON.stringify(payload)
  if (hasMemoriesFactIdColumn(prepare)) {
    prepare(
      `INSERT INTO memories (
         id, fact_id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json
       ) VALUES (?, ?, 'active', ?, ?, 'global', NULL, ?, NULL, ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         fact_id = excluded.fact_id,
         status = excluded.status,
         category = excluded.category,
         kind = excluded.kind,
         text = excluded.text,
         updated_at = excluded.updated_at,
         payload_json = excluded.payload_json`,
    ).run(coreId, coreId, classification.category, classification.kind, trimmed, nowIso, nowIso, payloadJson)
  } else {
    prepare(
      `INSERT INTO memories (
         id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json
       ) VALUES (?, 'active', ?, ?, 'global', NULL, ?, NULL, ?, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         category = excluded.category,
         kind = excluded.kind,
         text = excluded.text,
         updated_at = excluded.updated_at,
         payload_json = excluded.payload_json`,
    ).run(coreId, classification.category, classification.kind, trimmed, nowIso, nowIso, payloadJson)
  }
  prepare(
    `INSERT OR REPLACE INTO qq_core_memory_bridge (qq_memory_id, core_memory_id, owner_qq_id, owner_epoch, created_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.qqMemoryId, coreId, input.ownerQqId, input.ownerEpoch, input.nowMs)
  bumpCoreMemoryDocRevInTx(prepare)
  return coreId
}

function buildInvalidatedPayloadJson(rawPayloadJson: string, nowIso: string): string {
  try {
    const parsed: unknown = JSON.parse(rawPayloadJson)
    if (isRecord(parsed)) {
      return JSON.stringify({
        ...parsed,
        status: 'invalidated',
        validTo: nowIso,
        lastUsedAt: nowIso,
      })
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
  }
  return rawPayloadJson
}

function resolveScopeKeyFromRow(scopeKind: string, scopeId: string): string {
  if (scopeKind === 'workspace' && scopeId) return `workspace:${scopeId}`
  if (scopeKind === 'session' && scopeId) return `session:${scopeId}`
  return 'global'
}

/**
 * Invalidate a bridged `memories` row by `coreMemoryId`, following `supersededBy` chains (up to 10 hops
 * with cycle detection) to also invalidate the final active successor, recording zero-plaintext tombstones
 * when `memory_tombstones` exists, and bumping `doc_rev`. Even when a `superseded` chain is broken or cyclic
 * (no active successor), any traversed superseded nodes are still tombstoned and `doc_rev` is bumped.
 * @param prepare - Statement factory inside the active write transaction.
 * @param coreMemoryId - Target `memories.id` primary key.
 * @param nowMs - Invalidation timestamp in milliseconds.
 * @returns `true` when an active core memory row was invalidated.
 */
export function invalidateCoreMemoryByIdInTx(
  prepare: SqlPrepareFn,
  coreMemoryId: string,
  nowMs: number,
  options?: {
    readonly recordTombstones?: boolean | undefined
    readonly bumpDocRev?: boolean | undefined
  },
): boolean {
  const cleanId = coreMemoryId.trim()
  if (!cleanId || !hasCoreMemoriesSchema(prepare)) return false
  const recordTombstones = options?.recordTombstones !== false
  const bumpDocRev = options?.bumpDocRev !== false
  const nowIso = new Date(nowMs).toISOString()
  const selectRow = prepare(
    'SELECT id, status, category, scope_kind, scope_id, text, payload_json FROM memories WHERE id = ?',
  )
  const updateMem = prepare(
    "UPDATE memories SET status = 'invalidated', valid_to = ?, updated_at = ?, payload_json = ? WHERE id = ?",
  )
  const visited = new Set<string>()
  const toTombstone: CoreTombstoneRecordInput[] = []
  let currentId: string | null = cleanId
  let invalidatedActive = false

  for (let hop = 0; hop <= MAX_SUPERSEDED_CHAIN_HOPS && currentId !== null; hop += 1) {
    if (visited.has(currentId)) break
    visited.add(currentId)
    const row = selectRow.get(currentId)
    if (!row || typeof row.payload_json !== 'string') break
    const status = asSqlString(row.status)
    const text = asSqlString(row.text).trim()
    const category = asSqlString(row.category, 'shared_experience')
    const scopeKey = resolveScopeKeyFromRow(asSqlString(row.scope_kind, 'global'), asSqlString(row.scope_id))

    if (status === 'active') {
      const nextPayloadJson = buildInvalidatedPayloadJson(row.payload_json, nowIso)
      updateMem.run(nowIso, nowIso, nextPayloadJson, currentId)
      invalidatedActive = true
      if (recordTombstones && text) toTombstone.push({ id: currentId, text, scopeKey, category })
      break
    }
    if (status === 'superseded') {
      if (recordTombstones && text) toTombstone.push({ id: currentId, text, scopeKey, category })
      let nextSupersededBy: string | null = null
      try {
        const parsed: unknown = JSON.parse(row.payload_json)
        if (isRecord(parsed) && typeof parsed.supersededBy === 'string' && parsed.supersededBy.trim()) {
          nextSupersededBy = parsed.supersededBy.trim()
        }
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
      }
      currentId = nextSupersededBy
      continue
    }
    break
  }

  if (toTombstone.length > 0) {
    recordCoreTombstonesInTx(prepare, toTombstone, 'qq_delete_memory', nowIso)
  }
  if (bumpDocRev && (invalidatedActive || toTombstone.length > 0)) {
    bumpCoreMemoryDocRevInTx(prepare)
  }
  return invalidatedActive
}

/** Invalidate bridged `memories` rows (and any `supersededBy` successors) belonging to any prior owner or epoch during owner QQ rebind.
 * @param prepare - Statement factory inside the active write transaction.
 * @param activeOwnerQqId - Newly bound owner QQ id.
 * @param activeEpoch - Newly active owner epoch.
 * @param nowMs - Rebind timestamp in milliseconds.
 * @returns Number of active bridged or evolved core memory rows invalidated.
 */
export function invalidatePriorOwnerBridgedMemoriesInTx(
  prepare: SqlPrepareFn,
  activeOwnerQqId: string,
  activeEpoch: number,
  nowMs: number,
): number {
  const staleRows = prepare(
    'SELECT qq_memory_id, core_memory_id FROM qq_core_memory_bridge WHERE owner_qq_id != ? OR owner_epoch != ?',
  ).all(activeOwnerQqId, activeEpoch)
  if (staleRows.length === 0) return 0
  let invalidated = 0
  if (hasCoreMemoriesSchema(prepare)) {
    for (const row of staleRows) {
      const coreId = asSqlString(row.core_memory_id)
      if (!coreId) continue
      if (invalidateCoreMemoryByIdInTx(prepare, coreId, nowMs, { recordTombstones: false, bumpDocRev: false })) {
        invalidated += 1
      }
    }
    if (invalidated > 0) bumpCoreMemoryDocRevInTx(prepare)
  }
  prepare('DELETE FROM qq_core_memory_bridge WHERE owner_qq_id != ? OR owner_epoch != ?').run(activeOwnerQqId, activeEpoch)
  return invalidated
}

/** Recalled desktop/core owner memory record from `avenlo-memory`'s `memories` table. */
export interface CoreOwnerMemoryHit {
  readonly id: string
  readonly content: string
  readonly category: string
}

function isTimestampPassed(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value <= nowMs
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed <= nowMs
  }
  return false
}

function isTimestampInFuture(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value > nowMs
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > nowMs
  }
  return false
}

function isExcludedByCorePayload(payloadJson: unknown, nowMs: number): boolean {
  if (typeof payloadJson !== 'string' || !payloadJson.trim()) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(payloadJson)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    return false
  }
  if (!isRecord(parsed)) return false
  if (parsed.category === 'ai_background') return true
  if (isRecord(parsed.source) && parsed.source.nature === 'fictional') return true
  if (isTimestampPassed(parsed.expiresAt, nowMs)) return true
  if (isTimestampInFuture(parsed.validFrom, nowMs)) return true
  if (isTimestampPassed(parsed.validTo, nowMs)) return true
  return false
}

/** Read and rank active global owner memories from `avenlo-memory`'s `memories` table.
 * Callers MUST enforce `owner_main` + `owner_trusted` + current verified owner match before invoking.
 * Excludes `ai_background`, `fictional`, `valid_from`/`valid_to`/`expiresAt`-invalid rows, and
 * (before `LIMIT` truncation) optional `qq-owner:*` rows and already-recalled `excludeCoreIds`.
 * @param prepare - Statement factory on the active read connection.
 * @param input - Query text, result cap, reference timestamp, and optional exclusion filters.
 * @returns Ranked core owner memories (empty when `memories` table is absent).
 */
export function queryCoreOwnerMemories(
  prepare: SqlPrepareFn,
  input: {
    readonly query: string
    readonly limit: number
    readonly nowMs: number
    readonly excludeQqBridged?: boolean | undefined
    readonly excludeCoreIds?: ReadonlySet<string> | undefined
  },
): CoreOwnerMemoryHit[] {
  if (!hasCoreMemoriesSchema(prepare)) return []
  const cap = Math.max(1, Math.min(20, Math.trunc(input.limit)))
  const memCols = new Set(
    prepare('PRAGMA table_info(memories)').all().map(r => asSqlString(r.name)),
  )
  const hasPinnedCol = memCols.has('pinned')
  const hasImportanceCol = memCols.has('importance')
  const hasPrefsTable = (!hasPinnedCol || !hasImportanceCol)
    && prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_preferences'").get() !== undefined

  const whereClauses: string[] = [
    "m.status = 'active'",
    "m.scope_kind = 'global'",
    "m.category != 'ai_background'",
  ]
  const params: unknown[] = []
  if (input.excludeQqBridged === true) {
    whereClauses.push("m.id NOT LIKE 'qq-owner:%'")
  }
  const excludedIds = input.excludeCoreIds
    ? [...input.excludeCoreIds].map(id => id.trim()).filter(Boolean)
    : []
  if (excludedIds.length > 0 && excludedIds.length <= 200) {
    whereClauses.push(`m.id NOT IN (${excludedIds.map(() => '?').join(', ')})`)
    params.push(...excludedIds)
  }

  const prefsJoin = hasPrefsTable
    ? `LEFT JOIN memory_preferences mp
         ON mp.fact_id = COALESCE(
           CASE WHEN json_valid(m.payload_json) THEN NULLIF(json_extract(m.payload_json, '$.factId'), '') END,
           m.id
         )`
    : ''
  const pinnedExpr = hasPinnedCol
    ? 'COALESCE(m.pinned, 0)'
    : hasPrefsTable
      ? "(CASE WHEN mp.payload_json IS NOT NULL AND json_valid(mp.payload_json) AND json_extract(mp.payload_json, '$.pinned') = 1 THEN 1 ELSE 0 END)"
      : '0'
  const importanceExpr = hasImportanceCol
    ? 'COALESCE(m.importance, 0)'
    : hasPrefsTable
      ? "COALESCE(CASE WHEN mp.payload_json IS NOT NULL AND json_valid(mp.payload_json) THEN CAST(json_extract(mp.payload_json, '$.importance') AS REAL) END, 0)"
      : '0'
  const orderParts: string[] = []
  if (hasPinnedCol || hasPrefsTable) orderParts.push('pinned_rank DESC')
  if (hasImportanceCol || hasPrefsTable) orderParts.push('importance_rank DESC')
  orderParts.push('m.updated_at DESC')

  const rows = prepare(
    `SELECT m.id, m.category, m.text, m.valid_from, m.valid_to, m.updated_at, m.payload_json,
            ${pinnedExpr} AS pinned_rank,
            ${importanceExpr} AS importance_rank
     FROM memories m
     ${prefsJoin}
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY ${orderParts.join(', ')}
     LIMIT 200`,
  ).all(...params)
  if (rows.length === 0) return []
  const keywords = extractRecallKeywords(input.query, 24)
  const scored: Array<{ readonly hit: CoreOwnerMemoryHit; readonly score: number; readonly idx: number }> = []
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx]
    if (!row) continue
    if (isTimestampInFuture(row.valid_from, input.nowMs) || isTimestampPassed(row.valid_to, input.nowMs)) continue
    if (isExcludedByCorePayload(row.payload_json, input.nowMs)) continue
    const id = asSqlString(row.id)
    if (!id) continue
    if (input.excludeCoreIds?.has(id)) continue
    if (input.excludeQqBridged === true && id.startsWith(CORE_MEMORY_BRIDGE_PREFIX)) continue
    const content = asSqlString(row.text).trim()
    if (!content) continue
    const category = asSqlString(row.category, 'user_fact')
    const lower = content.normalize('NFKC').toLowerCase()
    let kwScore = 0
    for (const kw of keywords) {
      if (lower.includes(kw)) kwScore += kw.length >= 3 ? 3 : 1.5
    }
    const pinnedVal = Number(row.pinned_rank ?? 0)
    const pinnedBoost = Number.isFinite(pinnedVal) && pinnedVal > 0 ? 4 : 0
    const importanceVal = Number(row.importance_rank ?? 0)
    const importanceBoost = Number.isFinite(importanceVal) && importanceVal > 0 ? Math.min(2, importanceVal / 50) : 0
    const recencyScore = 1 / (1 + idx * 0.08)
    scored.push({
      hit: { id, content, category },
      score: kwScore + pinnedBoost + importanceBoost + recencyScore,
      idx,
    })
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)
  return scored.slice(0, cap).map(entry => entry.hit)
}
