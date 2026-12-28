/**
 * Zero-plaintext `memory_tombstones` interoperability and stale-bridge cleanup for `avenlo-qq`.
 * Matches `packages/avenlo/memory/src/tombstone-abstention.ts` hashing, bigram shingles,
 * and `memory_meta.tombstones_rev` cache invalidation without storing any plaintext.
 *
 * @module packages/avenlo/qq/src/memory-tombstone-guard.ts
 */

import { createHash, randomUUID } from 'node:crypto'
import { isRecord } from './qq-shared-utils.ts'
import { asSqlString, isInActiveWriteTx, type SqlDatabaseLike, type SqlPrepareFn } from './types.ts'

const MAX_TOMBSTONES = 2_000
const SPEAKER_PREFIX_RE = /^(?!https?:\/\/)[^\r\n:：]{1,32}:\s+/u

const SHINGLE_STOPWORDS: ReadonlySet<string> = new Set([
  '我的', '你的', '他的', '她的', '我们', '自己', '什么', '多少', '哪个', '哪些', '哪里',
  '在哪', '是否', '有没有', '是不是', '怎么', '怎样', '为何', '为什么', '之前', '以前',
  '曾经', '现在', '目前', '请问', '告诉', '记得', '遗忘', '忘记', '删除', '记住', '记录',
  'the', 'is', 'are', 'was', 'were', 'am', 'my', 'your', 'our', 'what', 'which', 'who',
  'where', 'when', 'how', 'did', 'do', 'does', 'have', 'has', 'had', 'tell', 'remember', 'forget',
])

interface CoreTombstoneEntry {
  readonly id: string
  readonly contentHash: string
  readonly shingleDigests: readonly string[]
  readonly forgottenAt: string
  readonly scopeKey: string
  readonly memoryIds?: readonly string[] | undefined
  readonly category?: 'user_fact' | 'ai_background' | 'shared_experience' | undefined
  readonly reason?: string | undefined
}

/** Input record for recording a zero-plaintext tombstone in `memory_tombstones`. */
export interface CoreTombstoneRecordInput {
  readonly id: string
  readonly text: string
  readonly scopeKey: string
  readonly category: string
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function shingleDigestHex(key: string): string {
  return sha256Hex(key).slice(0, 16)
}

/** Strip optional leading `Nickname: ` speaker prefixes line-by-line while preserving URLs. */
export function stripLeadingSpeakerPrefixes(text: string): string {
  return text
    .split(/\r?\n/u)
    .map(line => line.trim().replace(SPEAKER_PREFIX_RE, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

function canonicalFactText(text: string): string {
  const literal = text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/\s+/gu, '')
    .replace(/[，。！？、；：,.!?;:]+$/u, '')
  return literal.replace(/^(?:用户|我)/u, '').replace(/^不偏好/u, '不喜欢').replace(/^偏好/u, '喜欢')
}

function normalizeForTombstoneHash(text: string): string {
  return canonicalFactText(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。！？、；："'`~()[\]{}<>《》【】,.!?;:]+/gu, ' ')
    .trim()
}

function extractShingleDigests(text: string): string[] {
  const cleaned = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?:^|[\s，。！？、；：])(?:用户(?!名|端|组|量|数)(?:的)?|咱(?:的)?|我(?!们)(?:的)?)/gu, ' ')
    .replace(/(?:请问|告诉我|你还记得|我之前|什么是|是多少|是什么|在哪儿|在哪里|吗|呢|吧|啊)/gu, ' ')
  const digests = new Set<string>()

  const latinWords = (cleaned.match(/[a-z0-9._@-]{2,}/gu) ?? []).filter(w => !SHINGLE_STOPWORDS.has(w))
  for (let i = 0; i < latinWords.length; i += 1) {
    const word = latinWords[i]
    if (word === undefined) continue
    digests.add(shingleDigestHex(`tok:${word}`))
    const nextWord = latinWords[i + 1]
    if (nextWord !== undefined) digests.add(shingleDigestHex(`bi:${word}_${nextWord}`))
  }

  for (const hanSpan of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (hanSpan.length <= 2) {
      if (!SHINGLE_STOPWORDS.has(hanSpan)) digests.add(shingleDigestHex(`han:${hanSpan}`))
      continue
    }
    for (let i = 0; i <= hanSpan.length - 2; i += 1) {
      const bg = hanSpan.slice(i, i + 2)
      if (!SHINGLE_STOPWORDS.has(bg)) digests.add(shingleDigestHex(`han:${bg}`))
    }
  }
  return [...digests].slice(0, 48)
}

function parseTombstonePayload(raw: unknown): CoreTombstoneEntry | undefined {
  if (!isRecord(raw)) return undefined
  if (
    typeof raw.id !== 'string'
    || typeof raw.contentHash !== 'string'
    || !Array.isArray(raw.shingleDigests)
    || typeof raw.forgottenAt !== 'string'
    || typeof raw.scopeKey !== 'string'
  ) {
    return undefined
  }
  const rawMemoryIds = raw.memoryIds
  const memoryIds = Array.isArray(rawMemoryIds)
    ? rawMemoryIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined
  const category = raw.category === 'user_fact' || raw.category === 'ai_background' || raw.category === 'shared_experience'
    ? raw.category
    : undefined
  const reason = typeof raw.reason === 'string' ? raw.reason : undefined
  return {
    id: raw.id,
    contentHash: raw.contentHash,
    shingleDigests: raw.shingleDigests.filter((d): d is string => typeof d === 'string'),
    forgottenAt: raw.forgottenAt,
    scopeKey: raw.scopeKey,
    ...(memoryIds !== undefined && memoryIds.length > 0 ? { memoryIds } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/** Check whether `avenlo-memory`'s `memories` table exists in the active SQLite database. */
export function hasMemoriesTable(prepare: SqlPrepareFn): boolean {
  return prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get() !== undefined
}

/** Check whether `avenlo-memory`'s `memory_tombstones` table exists in the active SQLite database. */
export function hasMemoryTombstonesTable(prepare: SqlPrepareFn): boolean {
  return prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_tombstones'").get() !== undefined
}

function loadTombstoneEntries(prepare: SqlPrepareFn, scopeFilter?: 'global'): CoreTombstoneEntry[] {
  const rows = scopeFilter === 'global'
    ? prepare("SELECT payload_json FROM memory_tombstones WHERE scope_key = 'global' ORDER BY rowid ASC").all()
    : prepare('SELECT payload_json FROM memory_tombstones ORDER BY rowid ASC').all()
  const out: CoreTombstoneEntry[] = []
  for (const row of rows) {
    if (typeof row.payload_json !== 'string') continue
    try {
      const parsed = parseTombstonePayload(JSON.parse(row.payload_json))
      if (parsed === undefined) continue
      if (scopeFilter === 'global' && parsed.scopeKey !== 'global') continue
      out.push(parsed)
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
      console.warn('[avenlo-qq] skipped malformed memory_tombstones row')
    }
  }
  return out
}

interface CachedGlobalTombstones {
  readonly rev: number
  readonly entries: readonly CoreTombstoneEntry[]
  readonly contentHashes: ReadonlySet<string>
}

const globalTombstoneCacheByDb = new WeakMap<SqlDatabaseLike, CachedGlobalTombstones>()

function getGlobalTombstones(
  prepare: SqlPrepareFn,
  db?: SqlDatabaseLike,
): { readonly entries: readonly CoreTombstoneEntry[]; readonly contentHashes: ReadonlySet<string> } {
  const canCache = db !== undefined && !isInActiveWriteTx(db)
  const rev = canCache ? readTombstonesRev(prepare) : -1
  if (canCache && rev >= 0) {
    const cached = globalTombstoneCacheByDb.get(db)
    if (cached !== undefined && cached.rev === rev) return cached
  }
  const entries = loadTombstoneEntries(prepare, 'global')
  const contentHashes = new Set<string>()
  for (const entry of entries) contentHashes.add(entry.contentHash)
  if (canCache && rev >= 0) {
    const next: CachedGlobalTombstones = { rev, entries, contentHashes }
    globalTombstoneCacheByDb.set(db, next)
    return next
  }
  return { entries, contentHashes }
}

function matchesAnyTombstone(
  text: string,
  entries: readonly CoreTombstoneEntry[],
  contentHashes: ReadonlySet<string>,
): boolean {
  const norm = normalizeForTombstoneHash(text)
  if (norm.length === 0) return false
  const contentHash = sha256Hex(norm)
  if (contentHashes.has(contentHash)) return true
  const candShingles = new Set(extractShingleDigests(text))
  if (candShingles.size === 0) return false
  for (const entry of entries) {
    if (entry.shingleDigests.length === 0) continue
    let shared = 0
    for (const digest of entry.shingleDigests) {
      if (candShingles.has(digest)) shared += 1
    }
    if (shared === 0) continue
    const minSize = Math.min(candShingles.size, entry.shingleDigests.length)
    const unionSize = candShingles.size + entry.shingleDigests.length - shared
    const ratio = minSize === 0 ? 0 : shared / minSize
    const jaccard = unionSize === 0 ? 0 : shared / unionSize
    if ((shared >= 2 && ratio >= 0.5 && jaccard >= 0.45) || (shared === 1 && minSize === 1 && candShingles.size === 1)) {
      return true
    }
  }
  return false
}

/**
 * Check whether candidate owner memory text matches any forgotten tombstone in `memory_tombstones`.
 * Checks both the verbatim text and the speaker-prefix-stripped text so `Owner: X` cannot bypass a tombstone for `X`.
 * Outside active write transactions, when `db` is supplied and `memory_meta.tombstones_rev` is a valid non-negative
 * integer row, parsed global tombstones are cached per `(db, rev)`. Active write transactions always bypass the cache.
 */
export function isTombstonedInCoreDbInTx(prepare: SqlPrepareFn, text: string, db?: SqlDatabaseLike): boolean {
  if (!hasMemoryTombstonesTable(prepare)) return false
  const { entries, contentHashes } = getGlobalTombstones(prepare, db)
  if (entries.length === 0) return false
  const candidates = new Set<string>()
  const trimmed = text.trim()
  if (trimmed) candidates.add(trimmed)
  const stripped = stripLeadingSpeakerPrefixes(trimmed)
  if (stripped) candidates.add(stripped)
  for (const candidate of candidates) {
    if (matchesAnyTombstone(candidate, entries, contentHashes)) return true
  }
  return false
}

function readTombstonesRev(prepare: SqlPrepareFn): number {
  const hasMeta = prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get()
  if (!hasMeta) return -1
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get()
  if (typeof row?.value !== 'string') return -1
  const trimmed = row.value.trim()
  if (!/^\d+$/u.test(trimmed)) return -1
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n >= 0 ? n : -1
}

/**
 * Write zero-plaintext SHA-256 + bigram-shingle tombstones into `memory_tombstones` and bump `tombstones_rev`.
 * No-ops safely when `memory_tombstones` table is absent.
 */
export function recordCoreTombstonesInTx(
  prepare: SqlPrepareFn,
  records: readonly CoreTombstoneRecordInput[],
  reason: string,
  nowIso: string,
): number {
  if (records.length === 0 || !hasMemoryTombstonesTable(prepare)) return 0
  const existing = loadTombstoneEntries(prepare)
  const deleteStmt = prepare('DELETE FROM memory_tombstones WHERE id = ?')
  const insertStmt = prepare(
    'INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
  )
  let created = 0
  for (const rec of records) {
    const cleanText = stripLeadingSpeakerPrefixes(rec.text.trim()) || rec.text.trim()
    const norm = normalizeForTombstoneHash(cleanText)
    if (norm.length === 0) continue
    const contentHash = sha256Hex(norm)
    const scopeKey = rec.scopeKey.trim() || 'global'
    const validCategory: 'user_fact' | 'ai_background' | 'shared_experience' =
      rec.category === 'user_fact' || rec.category === 'ai_background' || rec.category === 'shared_experience'
        ? rec.category
        : 'shared_experience'
    const existingIdx = existing.findIndex(e => e.contentHash === contentHash && e.scopeKey === scopeKey)
    const prior = existingIdx >= 0 ? existing[existingIdx] : undefined
    const mergedMemoryIds = [...new Set([...(prior?.memoryIds ?? []), rec.id].filter(Boolean))].slice(-32)
    const entry: CoreTombstoneEntry = {
      id: `tomb_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
      contentHash,
      shingleDigests: extractShingleDigests(cleanText),
      forgottenAt: nowIso,
      scopeKey,
      ...(mergedMemoryIds.length > 0 ? { memoryIds: mergedMemoryIds } : {}),
      category: validCategory,
      ...(reason ? { reason } : {}),
    }
    if (prior !== undefined) {
      deleteStmt.run(prior.id)
      existing.splice(existingIdx, 1)
    }
    insertStmt.run(entry.id, rec.id, scopeKey, validCategory, nowIso, JSON.stringify(entry))
    existing.push(entry)
    created += 1
  }
  if (created === 0) return 0
  if (existing.length > MAX_TOMBSTONES) {
    const overflow = existing.splice(0, existing.length - MAX_TOMBSTONES)
    for (const drop of overflow) deleteStmt.run(drop.id)
  }
  const hasMeta = prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() !== undefined
  if (hasMeta) {
    const curRev = readTombstonesRev(prepare)
    const nextRev = curRev >= 0 ? curRev + 1 : 1
    prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('tombstones_rev', ?)").run(String(nextRev))
  }
  return created
}

/** Detect whether any row in `qq_core_memory_bridge` points to a missing or non-active `memories` row. */
export function hasStaleBridgedOwnerMemories(prepare: SqlPrepareFn): boolean {
  if (!hasMemoriesTable(prepare)) return false
  const row = prepare(
    `SELECT 1 AS ok
     FROM qq_core_memory_bridge b
     LEFT JOIN memories cm ON cm.id = b.core_memory_id
     WHERE cm.id IS NULL OR cm.status != 'active'
     LIMIT 1`,
  ).get()
  return row !== undefined
}

/**
 * Remove stale `qq_core_memory_bridge` rows (plus their orphaned `qq_scoped_memories` and persona links)
 * whose bridged `memories` record was deleted, invalidated, or superseded on the desktop side.
 */
export function pruneStaleBridgedOwnerMemoriesInTx(prepare: SqlPrepareFn): number {
  if (!hasMemoriesTable(prepare)) return 0
  const staleRows = prepare(
    `SELECT b.qq_memory_id
     FROM qq_core_memory_bridge b
     LEFT JOIN memories cm ON cm.id = b.core_memory_id
     WHERE cm.id IS NULL OR cm.status != 'active'`,
  ).all()
  if (staleRows.length === 0) return 0
  const delLinks = prepare('DELETE FROM qq_persona_evidence_links WHERE memory_id = ?')
  const delBridge = prepare('DELETE FROM qq_core_memory_bridge WHERE qq_memory_id = ?')
  const delScoped = prepare('DELETE FROM qq_scoped_memories WHERE id = ?')
  let pruned = 0
  for (const row of staleRows) {
    const qqMemoryId = Number(row.qq_memory_id)
    if (!Number.isSafeInteger(qqMemoryId) || qqMemoryId <= 0) continue
    delLinks.run(qqMemoryId)
    delBridge.run(qqMemoryId)
    delScoped.run(qqMemoryId)
    pruned += 1
  }
  return pruned
}

/** Strip a leading `[assistant]` echo marker so assistant replies cannot bypass tombstone checks. */
export function stripAssistantPrefix(text: string): string {
  return text.replace(/^\[assistant\]\s*/iu, '').trim()
}

function isContentAllowedByTombstones(
  prepare: SqlPrepareFn,
  checkTombstones: boolean,
  content: string,
  db?: SqlDatabaseLike,
): boolean {
  if (!checkTombstones) return true
  const candidate = stripAssistantPrefix(content)
  return candidate.length === 0 || !isTombstonedInCoreDbInTx(prepare, candidate, db)
}

/** Read active `owner_main` scoped memories with `memories` as the single source of truth when present. */
export function queryActiveOwnerScopedMemories(
  prepare: SqlPrepareFn,
  ownerQqId: string,
  ownerEpoch: number,
  limit: number,
  db?: SqlDatabaseLike,
): Array<{ id: number; content: string; originTrust: string; bridgedCoreId?: string | undefined }> {
  const checkTombstones = hasMemoryTombstonesTable(prepare)
  const fetchLimit = checkTombstones ? Math.min(200, Math.max(limit * 4, limit + 24)) : limit
  if (!hasMemoriesTable(prepare)) {
    const sql = `SELECT id, content, origin_trust FROM qq_scoped_memories
      WHERE scope_key = 'owner_main'
        AND origin_trust != 'quarantined'
        AND owner_qq_id = ?
        AND owner_epoch = ?
        AND origin_sender_id = ?
      ORDER BY created_at_ms DESC, id DESC LIMIT ?`
    const out: Array<{ id: number; content: string; originTrust: string; bridgedCoreId?: string | undefined }> = []
    for (const r of prepare(sql).all(ownerQqId, ownerEpoch, ownerQqId, fetchLimit)) {
      const content = asSqlString(r.content)
      if (!isContentAllowedByTombstones(prepare, checkTombstones, content, db)) continue
      out.push({
        id: Number(r.id),
        content,
        originTrust: asSqlString(r.origin_trust),
      })
      if (out.length >= limit) break
    }
    return out
  }
  const sql = `SELECT m.id, m.content, m.origin_trust, b.core_memory_id AS bridged_core_id, cm.text AS core_text, cm.status AS core_status
    FROM qq_scoped_memories m
    LEFT JOIN qq_core_memory_bridge b ON b.qq_memory_id = m.id
    LEFT JOIN memories cm ON cm.id = b.core_memory_id
    WHERE m.scope_key = 'owner_main'
      AND m.origin_trust != 'quarantined'
      AND m.owner_qq_id = ?
      AND m.owner_epoch = ?
      AND m.origin_sender_id = ?
      AND (b.qq_memory_id IS NULL OR (cm.id IS NOT NULL AND cm.status = 'active'))
    ORDER BY m.created_at_ms DESC, m.id DESC LIMIT ?`
  const out: Array<{ id: number; content: string; originTrust: string; bridgedCoreId?: string | undefined }> = []
  for (const r of prepare(sql).all(ownerQqId, ownerEpoch, ownerQqId, fetchLimit)) {
    const coreText = asSqlString(r.core_text).trim()
    const bridgedCoreId = asSqlString(r.bridged_core_id).trim()
    const content = r.core_status === 'active' && coreText ? coreText : asSqlString(r.content)
    if (!isContentAllowedByTombstones(prepare, checkTombstones, content, db)) continue
    out.push({
      id: Number(r.id),
      content,
      originTrust: asSqlString(r.origin_trust),
      ...(bridgedCoreId ? { bridgedCoreId } : {}),
    })
    if (out.length >= limit) break
  }
  return out
}

/** Read recent commute owner DM memories honoring `memories` active status and tombstones when present. */
export function queryRecentCommuteOwnerDms(
  prepare: SqlPrepareFn,
  lastDesktopActiveMs: number,
  db?: SqlDatabaseLike,
): Array<{ id: number; content: string }> {
  const checkTombstones = hasMemoryTombstonesTable(prepare)
  const fetchLimit = checkTombstones ? 25 : 5
  if (!hasMemoriesTable(prepare)) {
    const sql = `SELECT m.id, m.content
      FROM qq_scoped_memories m
      JOIN im_identities i ON i.platform = 'qq' AND i.is_owner = 1
      JOIN qq_owner_state s ON s.platform = 'qq' AND s.owner_qq_id = i.external_uid
      WHERE m.scope_key = 'owner_main'
        AND m.origin_surface = 'qq_dm'
        AND m.origin_trust = 'owner_trusted'
        AND m.owner_qq_id = i.external_uid
        AND m.origin_sender_id = i.external_uid
        AND m.owner_epoch = s.owner_epoch
        AND m.created_at_ms > ?
      ORDER BY m.created_at_ms DESC LIMIT ?`
    const out: Array<{ id: number; content: string }> = []
    for (const r of prepare(sql).all(lastDesktopActiveMs, fetchLimit)) {
      const content = asSqlString(r.content)
      if (!isContentAllowedByTombstones(prepare, checkTombstones, content, db)) continue
      out.push({ id: Number(r.id), content })
      if (out.length >= 5) break
    }
    return out
  }
  const sql = `SELECT m.id, m.content, cm.text AS core_text, cm.status AS core_status
    FROM qq_scoped_memories m
    JOIN im_identities i ON i.platform = 'qq' AND i.is_owner = 1
    JOIN qq_owner_state s ON s.platform = 'qq' AND s.owner_qq_id = i.external_uid
    LEFT JOIN qq_core_memory_bridge b ON b.qq_memory_id = m.id
    LEFT JOIN memories cm ON cm.id = b.core_memory_id
    WHERE m.scope_key = 'owner_main'
      AND m.origin_surface = 'qq_dm'
      AND m.origin_trust = 'owner_trusted'
      AND m.owner_qq_id = i.external_uid
      AND m.origin_sender_id = i.external_uid
      AND m.owner_epoch = s.owner_epoch
      AND m.created_at_ms > ?
      AND (b.qq_memory_id IS NULL OR (cm.id IS NOT NULL AND cm.status = 'active'))
    ORDER BY m.created_at_ms DESC LIMIT ?`
  const out: Array<{ id: number; content: string }> = []
  for (const r of prepare(sql).all(lastDesktopActiveMs, fetchLimit)) {
    const coreText = asSqlString(r.core_text).trim()
    const content = r.core_status === 'active' && coreText ? coreText : asSqlString(r.content)
    if (!isContentAllowedByTombstones(prepare, checkTombstones, content, db)) continue
    out.push({ id: Number(r.id), content })
    if (out.length >= 5) break
  }
  return out
}
