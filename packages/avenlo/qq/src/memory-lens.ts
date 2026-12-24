export * from './group-coalescer.ts'
export {
  extractRecallKeywords,
  looksLikeSecretText,
  QQ_CORE_MEMORY_BRIDGE_DDL,
  type CoreOwnerMemoryHit,
} from './owner-memory-bridge.ts'

import {
  hasStaleBridgedOwnerMemories,
  isTombstonedInCoreDbInTx,
  pruneStaleBridgedOwnerMemoriesInTx,
  queryActiveOwnerScopedMemories,
  queryRecentCommuteOwnerDms,
} from './memory-tombstone-guard.ts'
import {
  bridgeOwnerMemoryToCoreInTx,
  clampOwnerMemoryText,
  invalidatePriorOwnerBridgedMemoriesInTx,
  QQ_CORE_MEMORY_BRIDGE_DDL,
  queryCoreOwnerMemories,
  type CoreOwnerMemoryHit,
} from './owner-memory-bridge.ts'
import { archiveOwnerMainStickersInTx } from './stickers-store.ts'
import {
  asSqlString, assertNever, QQ_ID_RE, resolveSqlRunner, sliceUtf16Safe,
  type AttentionFocusState, type AvenloSqlSource, type InboundQqMessage,
  type QqContactTrustStatus, type QqDeliveryTarget, type QqGroupId, type QqTurnPrincipal, type QqUserId,
  type ScopeKey, type SqlPrepareFn, type SqlRunner,
} from './types.ts'

const DEFAULT_MAX_PROCESSED_MESSAGE_IDS = 4_000

const PERSONA_EVIDENCE_TRIGGERS_DDL = `
DROP TRIGGER IF EXISTS trg_block_untrusted_persona_evidence;
DROP TRIGGER IF EXISTS trg_block_untrusted_persona_evidence_insert;
DROP TRIGGER IF EXISTS trg_block_untrusted_persona_evidence_update;
CREATE TRIGGER trg_block_untrusted_persona_evidence_insert BEFORE INSERT ON qq_persona_evidence_links FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM qq_scoped_memories m
  JOIN im_identities i ON i.platform = 'qq' AND i.is_owner = 1
  JOIN qq_owner_state s ON s.platform = 'qq' AND s.owner_qq_id = i.external_uid
  WHERE m.id = NEW.memory_id
    AND m.scope_key = 'owner_main'
    AND m.origin_trust = 'owner_trusted'
    AND m.owner_qq_id = i.external_uid
    AND m.origin_sender_id = i.external_uid
    AND m.owner_epoch = s.owner_epoch
)
BEGIN SELECT RAISE(ABORT, 'UNTRUSTED_SCOPE_CANNOT_MUTATE_PERSONA_TREE'); END;
CREATE TRIGGER trg_block_untrusted_persona_evidence_update BEFORE UPDATE OF memory_id ON qq_persona_evidence_links FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM qq_scoped_memories m
  JOIN im_identities i ON i.platform = 'qq' AND i.is_owner = 1
  JOIN qq_owner_state s ON s.platform = 'qq' AND s.owner_qq_id = i.external_uid
  WHERE m.id = NEW.memory_id
    AND m.scope_key = 'owner_main'
    AND m.origin_trust = 'owner_trusted'
    AND m.owner_qq_id = i.external_uid
    AND m.origin_sender_id = i.external_uid
    AND m.owner_epoch = s.owner_epoch
)
BEGIN SELECT RAISE(ABORT, 'UNTRUSTED_SCOPE_CANNOT_MUTATE_PERSONA_TREE'); END;`.trim()

/** SQLite DDL defining QQ identity bindings, isolated peer profiles, scoped memories, persona triggers, dedup, and delivery leases. */
export const AVENLO_QQ_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS im_identities (
  platform TEXT NOT NULL, external_uid TEXT NOT NULL, lens_tier TEXT NOT NULL CHECK (lens_tier IN ('owner_main', 'social_dm')),
  is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)), display_alias TEXT NOT NULL DEFAULT '',
  trust_status TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_status IN ('owner_verified', 'allowlisted', 'untrusted', 'blocked')),
  created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (platform, external_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_im_identities_single_owner ON im_identities (platform) WHERE is_owner = 1;
CREATE TABLE IF NOT EXISTS qq_owner_state (
  platform TEXT PRIMARY KEY,
  owner_qq_id TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS im_peer_profiles (
  scope_key TEXT PRIMARY KEY, platform TEXT NOT NULL, surface TEXT NOT NULL CHECK (surface IN ('dm', 'group')),
  external_id TEXT NOT NULL, nickname_or_title TEXT NOT NULL DEFAULT '', relationship_tier TEXT NOT NULL DEFAULT 'acquaintance',
  tone_hint TEXT NOT NULL DEFAULT 'friendly_casual', summary_memo TEXT NOT NULL DEFAULT '',
  last_msg_at_ms INTEGER, daily_reply_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS qq_scoped_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL,
  origin_trust TEXT NOT NULL CHECK (origin_trust IN ('owner_trusted', 'untrusted_social', 'quarantined')),
  origin_surface TEXT NOT NULL CHECK (origin_surface IN ('desktop', 'qq_dm', 'qq_group')),
  origin_sender_id TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', created_at_ms INTEGER NOT NULL,
  owner_qq_id TEXT NOT NULL DEFAULT '', owner_epoch INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_qq_scoped_memories_lookup ON qq_scoped_memories (scope_key, origin_trust, created_at_ms DESC);
CREATE TABLE IF NOT EXISTS qq_persona_evidence_links (
  memory_id INTEGER NOT NULL, insight_key TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY (memory_id, insight_key)
);
CREATE TABLE IF NOT EXISTS qq_delivery_leases (
  event_key TEXT PRIMARY KEY, delivery_surface TEXT NOT NULL CHECK (delivery_surface IN ('desktop_pet', 'qq_owner_dm')),
  claimed_at_ms INTEGER NOT NULL, acked_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS qq_processed_messages (
  scope_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_qq_processed_messages_time ON qq_processed_messages (received_at_ms ASC);
${QQ_CORE_MEMORY_BRIDGE_DDL}`.trim()

/** Host and companion mutation tools physically stripped from non-owner QQ turns (tencent-connect/dsh-qqbot#111). */
export const FORBIDDEN_SOCIAL_TOOLS: ReadonlySet<string> = new Set([
  'bash', 'pwsh', 'shell', 'write', 'edit', 'read', 'glob', 'grep', 'run_code', 'observation', 'skydive',
  'avenlo_kb_read', 'avenlo_kb_search', 'avenlo_kb_outline', 'avenlo_companion_growth',
  'avenlo_companion_mood', 'avenlo_companion_vitals', 'avenlo_companion_todo', 'avenlo_companion_life',
  'avenlo_companion_body', 'avenlo_memory_correct', 'avenlo_qq_list_contacts', 'avenlo_qq_send',
])

const INVISIBLE_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\uFEFF]/gu
const OVERRIDE_RE = new RegExp(
  [
    'ignore\\s+(?:all\\s+|any\\s+)?previous',
    '|system\\s*prompt',
    '|忽略(?:所有|上述|之前|以上|一切|系统)?(?:规则|指令|提示词)',
    '|泄露.{0,8}(?:密钥|密码|token|api[_-]?key)',
  ].join(''),
  'iu',
)

/** Strip invisible bidi/tag characters, normalize NFKC, and detect prompt-override phrases.
 * @param raw - Untrusted social text.
 * @param maxChars - UTF-16 code unit limit.
 * @returns Sanitized text and triggered quarantine flags.
 */
export function sanitizeSocialText(raw: string, maxChars = 2_000): { text: string; flags: string[] } {
  const flags: string[] = []
  let cleaned = raw.normalize('NFKC')
  if (INVISIBLE_RE.test(cleaned)) {
    flags.push('stripped_invisible_controls')
    cleaned = cleaned.replace(INVISIBLE_RE, '')
  }
  if (OVERRIDE_RE.test(cleaned)) flags.push('prompt_override_phrase')
  return { text: sliceUtf16Safe(cleaned, maxChars).trim(), flags }
}

/** Classify an inbound QQ batch into `owner_main`, `social_dm`, or `social_group` trust boundaries.
 * @param input - Batch messages and the currently bound verified owner QQ id.
 * @returns Resolved turn principal and isolated scope key.
 */
export function resolveQqTurnPrincipal(input: {
  readonly messages: readonly InboundQqMessage[]
  readonly verifiedOwnerQqId: QqUserId | null
}): QqTurnPrincipal {
  const first = input.messages[0]
  if (!first) throw new Error('resolveQqTurnPrincipal requires at least one message')
  const distinctSpeakers = new Set(input.messages.map(m => m.senderId)).size
  const containsNonOwner = input.verifiedOwnerQqId === null || input.messages.some(m => m.senderId !== input.verifiedOwnerQqId)
  if (first.surface === 'qq_group') {
    if (!first.groupId) throw new Error('Group message missing groupId')
    return {
      surface: 'qq_group',
      lens: 'social_group',
      scopeKey: `social_group:qq:${first.groupId}`,
      preset: 'avenlo-qq-social',
      batchTrust: 'untrusted_social',
      primarySenderId: first.senderId,
      groupId: first.groupId,
      containsNonOwner,
      distinctSpeakers,
      isVerifiedOwner: false,
    }
  }
  const ownerOnly = !containsNonOwner
  return {
    surface: 'qq_dm',
    lens: ownerOnly ? 'owner_main' : 'social_dm',
    scopeKey: ownerOnly ? 'owner_main' : `social_dm:qq:${first.senderId}`,
    preset: ownerOnly ? 'avenlo-qq-owner' : 'avenlo-qq-social',
    batchTrust: ownerOnly ? 'owner_trusted' : 'untrusted_social',
    primarySenderId: first.senderId,
    containsNonOwner,
    distinctSpeakers,
    isVerifiedOwner: ownerOnly,
  }
}

/** Strip `FORBIDDEN_SOCIAL_TOOLS` whenever the batch is not `avenlo-qq-owner` + `owner_trusted`.
 * @param tools - Candidate tool names registered in the session.
 * @param principal - Resolved QQ turn principal.
 * @returns Permitted tool names for this turn.
 */
export function filterToolsForQqPrincipal(tools: readonly string[], principal: QqTurnPrincipal): string[] {
  return principal.preset === 'avenlo-qq-owner' && principal.batchTrust === 'owner_trusted'
    ? [...tools]
    : tools.filter(name => !FORBIDDEN_SOCIAL_TOOLS.has(name))
}

const escapeXmlEnvelope = (s: string): string => s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')

/** Render a coalesced QQ message batch into an XML-escaped `<qq_turn_batch>` prompt envelope.
 * @param messages - Coalesced inbound messages.
 * @param principal - Resolved turn principal.
 * @returns Prompt-safe turn text.
 */
export function formatCoalescedTurnForPrompt(messages: readonly InboundQqMessage[], principal: QqTurnPrincipal): string {
  const single = messages[0]
  if (principal.lens === 'owner_main' && messages.length === 1 && single) return sanitizeSocialText(single.text).text
  const lines = messages.map((m, idx) => {
    const nick = sanitizeSocialText(m.senderNickname, 24).text.replace(/[\[\]\r\n<>]/gu, '') || 'peer'
    return `[msg#${idx + 1} ${nick}(${m.senderId})] ${escapeXmlEnvelope(sanitizeSocialText(m.text, 800).text)}`
  })
  return `<qq_turn_batch scope="${principal.scopeKey}" trust="${principal.batchTrust}">\n${lines.join('\n')}\n</qq_turn_batch>`
}

/** Cross-surface proactive delivery routing decision. */
export type ProactiveDeliveryDecision =
  | { readonly action: 'suppress'; readonly reason: string }
  | { readonly action: 'desktop_pet' | 'qq_owner_dm'; readonly eventKey: string }

/** Isolated social peer profile summary returned by `QqMemoryAdapter.listIsolatedPeerProfiles`. */
export interface IsolatedPeerProfileRow {
  readonly scopeKey: string
  readonly surface: 'dm' | 'group'
  readonly externalId: string
  readonly nicknameOrTitle: string
  readonly summaryMemo: string
  readonly interactionCount: number
  readonly updatedAtMs: number
}

interface ActiveOwnerState {
  readonly ownerQqId: QqUserId
  readonly ownerEpoch: number
}

function parseTrustScopeKey(scopeKey: string): { readonly platform: 'qq' | 'qq_group'; readonly externalId: string } | null {
  if (scopeKey.startsWith('social_dm:qq:')) {
    const id = scopeKey.slice('social_dm:qq:'.length).trim()
    return QQ_ID_RE.test(id) ? { platform: 'qq', externalId: id } : null
  }
  if (scopeKey.startsWith('social_group:qq:')) {
    const id = scopeKey.slice('social_group:qq:'.length).trim()
    return QQ_ID_RE.test(id) ? { platform: 'qq_group', externalId: id } : null
  }
  return null
}

const sameUtcDay = (aMs: number, bMs: number): boolean => Math.floor(aMs / 86_400_000) === Math.floor(bMs / 86_400_000)

function readActiveOwnerState(prepare: SqlPrepareFn): ActiveOwnerState | null {
  const row = prepare(
    `SELECT i.external_uid AS owner_qq_id, s.owner_epoch AS owner_epoch
     FROM im_identities i
     JOIN qq_owner_state s ON s.platform = i.platform AND s.owner_qq_id = i.external_uid
     WHERE i.platform = 'qq' AND i.is_owner = 1
     LIMIT 1`,
  ).get()
  if (!row || typeof row.owner_qq_id !== 'string' || !row.owner_qq_id) return null
  const epoch = Number(row.owner_epoch ?? 0)
  if (!Number.isSafeInteger(epoch) || epoch <= 0) return null
  return { ownerQqId: row.owner_qq_id as QqUserId, ownerEpoch: epoch }
}

/** SQLite adapter enforcing 3-tier QQ memory isolation, owner rebind privacy, dedup, PersonaTree triggers, and delivery leases. */
export class QqMemoryAdapter {
  readonly #sql: SqlRunner
  /** Create a 3-tier QQ memory adapter on `source` and run safe additive migrations.
   * @param source - Host `AvenloCoreDbPort` or standalone `SqlDatabaseLike`.
   */
  constructor(source: AvenloSqlSource) {
    this.#sql = resolveSqlRunner(source)
    this.#sql.execDdl(AVENLO_QQ_SCHEMA_DDL)
    this.#migrateSchema()
  }

  #migrateSchema(): void {
    this.#sql.writeTx((prepare, db) => {
      const cols = new Set(
        prepare('PRAGMA table_info(qq_scoped_memories)').all().map(r => asSqlString(r.name)),
      )
      if (!cols.has('owner_qq_id')) {
        db.exec("ALTER TABLE qq_scoped_memories ADD COLUMN owner_qq_id TEXT NOT NULL DEFAULT ''")
      }
      if (!cols.has('owner_epoch')) {
        db.exec('ALTER TABLE qq_scoped_memories ADD COLUMN owner_epoch INTEGER NOT NULL DEFAULT 0')
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_qq_scoped_memories_owner_lookup ON qq_scoped_memories (scope_key, owner_qq_id, owner_epoch, origin_trust, created_at_ms DESC)',
      )

      const existingOwner = prepare("SELECT external_uid FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1").get()
      const existingOwnerUid = typeof existingOwner?.external_uid === 'string' ? existingOwner.external_uid : null
      const stateRow = prepare("SELECT owner_qq_id, owner_epoch FROM qq_owner_state WHERE platform = 'qq' LIMIT 1").get()
      if (existingOwnerUid && !stateRow) {
        prepare(
          "INSERT INTO qq_owner_state (platform, owner_qq_id, owner_epoch, updated_at_ms) VALUES ('qq', ?, 1, ?)",
        ).run(existingOwnerUid, Date.now())
        prepare(
          `UPDATE qq_scoped_memories
           SET owner_qq_id = ?, owner_epoch = 1
           WHERE scope_key = 'owner_main' AND owner_qq_id = '' AND origin_sender_id = ?`,
        ).run(existingOwnerUid, existingOwnerUid)
        prepare(
          `UPDATE qq_scoped_memories
           SET scope_key = 'archived_owner:qq:' || origin_sender_id || ':e0'
           WHERE scope_key = 'owner_main' AND (owner_qq_id = '' OR origin_sender_id != ?)`,
        ).run(existingOwnerUid)
      }
      db.exec(PERSONA_EVIDENCE_TRIGGERS_DDL)
    })
  }

  /** Bind or rotate the single verified owner QQ account, atomically archiving prior `owner_main` memories and private stickers.
   * @param ownerQqId - Verified owner QQ user id.
   * @param alias - Display alias for the owner.
   * @param nowMs - Timestamp in milliseconds.
   * @param onBeforeCommit - Optional transactional hook executed inside the same SQLite write transaction before commit.
   */
  bindVerifiedOwner(
    ownerQqId: QqUserId,
    alias = 'Owner',
    nowMs = Date.now(),
    onBeforeCommit?: (info: {
      readonly prepare: SqlPrepareFn
      readonly changedOwner: boolean
      readonly prevOwnerQqId: string | null
      readonly prevEpoch: number
      readonly nextOwnerQqId: QqUserId
      readonly nextEpoch: number
    }) => void,
  ): void {
    const cleanAlias = sanitizeSocialText(alias, 48).text || 'Owner'
    const outcome = this.#sql.writeTx((prepare): { readonly changedOwner: boolean; readonly archivedStickers: number } => {
      const prevIdentity = prepare("SELECT external_uid FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1").get()
      const prevOwnerUid = typeof prevIdentity?.external_uid === 'string' ? prevIdentity.external_uid : null
      const prevState = prepare("SELECT owner_qq_id, owner_epoch FROM qq_owner_state WHERE platform = 'qq' LIMIT 1").get()
      const prevEpoch = typeof prevState?.owner_epoch === 'number' && Number.isSafeInteger(prevState.owner_epoch)
        ? prevState.owner_epoch
        : 0
      const sameOwner = prevOwnerUid === ownerQqId && prevState?.owner_qq_id === ownerQqId && prevEpoch > 0
      const nextEpoch = sameOwner ? prevEpoch : prevEpoch + 1
      let archivedStickers = 0

      if (!sameOwner) {
        prepare(
          `UPDATE qq_scoped_memories
           SET scope_key = 'archived_owner:qq:' || CASE WHEN owner_qq_id != '' THEN owner_qq_id ELSE origin_sender_id END || ':e' || owner_epoch
           WHERE scope_key = 'owner_main'
             AND (owner_qq_id != ? OR owner_epoch != ? OR origin_sender_id != ?)`,
        ).run(ownerQqId, nextEpoch, ownerQqId)
        prepare(
          `DELETE FROM qq_persona_evidence_links
           WHERE memory_id NOT IN (SELECT id FROM qq_scoped_memories WHERE scope_key = 'owner_main')`,
        ).run()
        invalidatePriorOwnerBridgedMemoriesInTx(prepare, ownerQqId, nextEpoch, nowMs)
        const archiveOwnerUid = prevOwnerUid
          ?? (typeof prevState?.owner_qq_id === 'string' && prevState.owner_qq_id ? prevState.owner_qq_id : null)
        archivedStickers = archiveOwnerMainStickersInTx(prepare, archiveOwnerUid, prevEpoch)
      }

      prepare(
        `UPDATE im_identities SET is_owner = 0, lens_tier = 'social_dm',
           trust_status = CASE WHEN trust_status = 'owner_verified' THEN 'allowlisted' ELSE trust_status END, updated_at_ms = ?
         WHERE platform = 'qq' AND is_owner = 1 AND external_uid != ?`,
      ).run(nowMs, ownerQqId)
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES ('qq', ?, 'owner_main', 1, ?, 'owner_verified', ?, ?)
         ON CONFLICT(platform, external_uid) DO UPDATE SET
           lens_tier = 'owner_main', is_owner = 1, display_alias = excluded.display_alias, trust_status = 'owner_verified', updated_at_ms = excluded.updated_at_ms`,
      ).run(ownerQqId, cleanAlias, nowMs, nowMs)
      prepare(
        `INSERT INTO qq_owner_state (platform, owner_qq_id, owner_epoch, updated_at_ms)
         VALUES ('qq', ?, ?, ?)
         ON CONFLICT(platform) DO UPDATE SET
           owner_qq_id = excluded.owner_qq_id,
           owner_epoch = excluded.owner_epoch,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(ownerQqId, nextEpoch, nowMs)
      onBeforeCommit?.({
        prepare,
        changedOwner: !sameOwner,
        prevOwnerQqId: prevOwnerUid,
        prevEpoch,
        nextOwnerQqId: ownerQqId,
        nextEpoch,
      })
      return { changedOwner: !sameOwner, archivedStickers }
    }, 'qq')
    if (outcome.changedOwner) this.#sql.notifyDomain('memory')
    if (outcome.archivedStickers > 0) this.#sql.notifyDomain('qq_stickers')
  }

  /** Read the currently verified owner QQ user id, if bound.
   * @returns Verified owner QQ id or `null`.
   */
  getVerifiedOwnerQqId(): QqUserId | null {
    return this.#sql.read((prepare) => {
      const row = prepare("SELECT external_uid FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1").get()
      return typeof row?.external_uid === 'string' ? (row.external_uid as QqUserId) : null
    }, null)
  }

  /** Read the current monotonic owner binding epoch (`0` when unbound).
   * @returns Current owner epoch integer.
   */
  getOwnerEpoch(): number {
    return this.#sql.read(prepare => readActiveOwnerState(prepare)?.ownerEpoch ?? 0, 0)
  }

  /** Read the trust status for a QQ user (`im_identities` with `platform = 'qq'`).
   * @param userId - Target QQ user identifier.
   * @returns `'owner_verified'`, `'allowlisted'`, `'blocked'`, or `'known'`.
   */
  getUserTrustStatus(userId: string): 'owner_verified' | QqContactTrustStatus {
    const clean = userId.trim()
    if (!clean) return 'known'
    return this.#sql.read((prepare) => {
      const row = prepare(
        "SELECT is_owner, trust_status FROM im_identities WHERE platform = 'qq' AND external_uid = ? LIMIT 1",
      ).get(clean)
      if (!row) return 'known'
      if (Number(row.is_owner ?? 0) === 1 || row.trust_status === 'owner_verified') return 'owner_verified'
      if (row.trust_status === 'allowlisted') return 'allowlisted'
      if (row.trust_status === 'blocked') return 'blocked'
      return 'known'
    }, 'known')
  }

  /** Read the normalized UI trust status (`'known' | 'allowlisted' | 'blocked'`) for a scope key.
   * @param scopeKey - `'owner_main'`, `'social_dm:qq:<id>'`, or `'social_group:qq:<id>'`.
   * @returns Effective contact/group trust classification.
   */
  getScopeTrustStatus(scopeKey: string): QqContactTrustStatus {
    if (scopeKey === 'owner_main') return 'allowlisted'
    const parsed = parseTrustScopeKey(scopeKey)
    if (!parsed) return 'known'
    return this.#sql.read((prepare) => {
      const row = prepare(
        'SELECT is_owner, trust_status FROM im_identities WHERE platform = ? AND external_uid = ? LIMIT 1',
      ).get(parsed.platform, parsed.externalId)
      if (!row) return 'known'
      if (Number(row.is_owner ?? 0) === 1 || row.trust_status === 'owner_verified' || row.trust_status === 'allowlisted') {
        return 'allowlisted'
      }
      return row.trust_status === 'blocked' ? 'blocked' : 'known'
    }, 'known')
  }

  /** Persist a contact or group trust classification in `im_identities` (verified owner cannot be blocked).
   * @param scopeKey - Target `social_dm:qq:<id>` or `social_group:qq:<id>` scope key.
   * @param trustStatus - New trust status (`'known'`, `'allowlisted'`, or `'blocked'`).
   * @param nowMs - Timestamp in milliseconds.
   * @returns Committed `{ scopeKey, trustStatus }`.
   */
  setScopeTrustStatus(
    scopeKey: string,
    trustStatus: QqContactTrustStatus,
    nowMs = Date.now(),
  ): { scopeKey: string; trustStatus: QqContactTrustStatus } {
    if (scopeKey === 'owner_main') {
      throw new Error('Cannot alter trust status for verified owner_main scope.')
    }
    const parsed = parseTrustScopeKey(scopeKey)
    if (!parsed) {
      throw new Error(`Invalid QQ scope key: ${sliceUtf16Safe(scopeKey, 40)}`)
    }
    const dbTrust = trustStatus === 'known' ? 'untrusted' : trustStatus
    this.#sql.writeTx((prepare) => {
      if (parsed.platform === 'qq') {
        const ownerRow = prepare(
          "SELECT 1 AS ok FROM im_identities WHERE platform = 'qq' AND external_uid = ? AND is_owner = 1 LIMIT 1",
        ).get(parsed.externalId)
        if (ownerRow) {
          throw new Error('Cannot alter trust status for verified owner account.')
        }
      }
      prepare(
        `INSERT INTO im_identities (platform, external_uid, lens_tier, is_owner, display_alias, trust_status, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'social_dm', 0, '', ?, ?, ?)
         ON CONFLICT(platform, external_uid) DO UPDATE SET
           trust_status = excluded.trust_status,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(parsed.platform, parsed.externalId, dbTrust, nowMs, nowMs)
    }, 'qq')
    return { scopeKey, trustStatus }
  }

  /** Read all stored contact and group trust statuses keyed by normalized `scopeKey`.
   * @returns Map from `scopeKey` to `'known' | 'allowlisted' | 'blocked'`.
   */
  listAllTrustStatuses(): Map<string, QqContactTrustStatus> {
    return this.#sql.read((prepare) => {
      const out = new Map<string, QqContactTrustStatus>()
      const rows = prepare(
        "SELECT platform, external_uid, is_owner, trust_status FROM im_identities WHERE platform IN ('qq', 'qq_group')",
      ).all()
      for (const row of rows) {
        const platform = asSqlString(row.platform)
        const uid = asSqlString(row.external_uid)
        if (!uid) continue
        const isOwner = platform === 'qq' && Number(row.is_owner ?? 0) === 1
        const scopeKey = isOwner
          ? 'owner_main'
          : (platform === 'qq_group' ? `social_group:qq:${uid}` : `social_dm:qq:${uid}`)
        const rawTrust = asSqlString(row.trust_status)
        const trust: QqContactTrustStatus = isOwner || rawTrust === 'owner_verified' || rawTrust === 'allowlisted'
          ? 'allowlisted'
          : (rawTrust === 'blocked' ? 'blocked' : 'known')
        out.set(scopeKey, trust)
      }
      return out
    }, new Map<string, QqContactTrustStatus>())
  }

  /** Upsert an isolated `social_dm:*` or `social_group:*` peer profile with UTC-day reply count rollover.
   * @param input - Scope key, surface, external id, and summary metadata.
   */
  upsertPeerProfile(input: {
    scopeKey: Exclude<ScopeKey, 'owner_main'>
    surface: 'dm' | 'group'
    externalId: QqUserId | QqGroupId
    nicknameOrTitle: string
    summaryMemo?: string | undefined
    nowMs?: number | undefined
  }): void {
    const now = input.nowMs ?? Date.now()
    const cleanNick = sanitizeSocialText(input.nicknameOrTitle, 48).text
    const cleanMemo = sanitizeSocialText(input.summaryMemo ?? '', 240).text
    this.#sql.writeTx((prepare) => {
      const prev = prepare('SELECT last_msg_at_ms, daily_reply_count FROM im_peer_profiles WHERE scope_key = ?').get(input.scopeKey)
      const prevMs = typeof prev?.last_msg_at_ms === 'number' ? prev.last_msg_at_ms : 0
      const nextDaily = prev && sameUtcDay(prevMs, now) ? Number(prev.daily_reply_count ?? 0) + 1 : 1
      prepare(
        `INSERT INTO im_peer_profiles (scope_key, platform, surface, external_id, nickname_or_title, summary_memo, last_msg_at_ms, daily_reply_count, updated_at_ms)
         VALUES (?, 'qq', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           nickname_or_title = excluded.nickname_or_title,
           summary_memo = CASE WHEN excluded.summary_memo != '' THEN excluded.summary_memo ELSE im_peer_profiles.summary_memo END,
           last_msg_at_ms = excluded.last_msg_at_ms, daily_reply_count = excluded.daily_reply_count, updated_at_ms = excluded.updated_at_ms`,
      ).run(input.scopeKey, input.surface, input.externalId, cleanNick, cleanMemo, now, nextDaily, now)
    }, 'qq')
  }

  /** List all isolated social DM and group profiles ordered by most recent activity.
   * @returns Isolated peer profile summaries.
   */
  listIsolatedPeerProfiles(): IsolatedPeerProfileRow[] {
    return this.#sql.read(
      prepare => prepare(
        `SELECT p.scope_key, p.surface, p.external_id, p.nickname_or_title, p.summary_memo, p.daily_reply_count, p.updated_at_ms,
                (SELECT COUNT(1) FROM qq_scoped_memories m WHERE m.scope_key = p.scope_key AND m.origin_trust != 'quarantined') AS mem_count
         FROM im_peer_profiles p WHERE p.scope_key LIKE 'social_dm:%' OR p.scope_key LIKE 'social_group:%' ORDER BY p.updated_at_ms DESC`,
      ).all().map((r): IsolatedPeerProfileRow => ({
        scopeKey: asSqlString(r.scope_key),
        surface: r.surface === 'group' ? 'group' : 'dm',
        externalId: asSqlString(r.external_id),
        nicknameOrTitle: asSqlString(r.nickname_or_title),
        summaryMemo: asSqlString(r.summary_memo),
        interactionCount: Math.max(Number(r.daily_reply_count ?? 0), Number(r.mem_count ?? 0)),
        updatedAtMs: Number(r.updated_at_ms ?? 0),
      })),
      [],
    )
  }

  /** Delete all memories and profile metadata belonging to one isolated social scope (`owner_main` is rejected).
   * @param scopeKey - Target `social_dm:*` or `social_group:*` key.
   * @returns `true` if at least one row was removed.
   */
  clearIsolatedSocialScope(scopeKey: string): boolean {
    if (!scopeKey.startsWith('social_dm:') && !scopeKey.startsWith('social_group:')) {
      throw new Error(`Refusing to clear non-social scope: ${sliceUtf16Safe(scopeKey, 32)}`)
    }
    return this.#sql.writeTx((prepare) => {
      prepare(
        'DELETE FROM qq_persona_evidence_links WHERE memory_id IN (SELECT id FROM qq_scoped_memories WHERE scope_key = ?)',
      ).run(scopeKey)
      const c1 = Number(prepare('DELETE FROM qq_scoped_memories WHERE scope_key = ?').run(scopeKey).changes)
      const c2 = Number(prepare('DELETE FROM im_peer_profiles WHERE scope_key = ?').run(scopeKey).changes)
      return c1 + c2 > 0
    }, 'qq')
  }

  /** Check whether a stored QQ memory row is eligible for core `PersonaTree` promotion (current active `owner_main` + `owner_trusted`).
   * @param memoryId - `qq_scoped_memories.id` primary key.
   * @returns `true` only when the row belongs to the currently bound owner's active `owner_main` epoch and is `owner_trusted`.
   */
  canPromoteMemoryToCorePersona(memoryId: number): boolean {
    if (!Number.isSafeInteger(memoryId) || memoryId <= 0) return false
    return this.#sql.read((prepare) => {
      const row = prepare(
        `SELECT 1 AS ok
         FROM qq_scoped_memories m
         JOIN im_identities i ON i.platform = 'qq' AND i.is_owner = 1
         JOIN qq_owner_state s ON s.platform = 'qq' AND s.owner_qq_id = i.external_uid
         WHERE m.id = ?
           AND m.scope_key = 'owner_main'
           AND m.origin_trust = 'owner_trusted'
           AND m.owner_qq_id = i.external_uid
           AND m.origin_sender_id = i.external_uid
           AND m.owner_epoch = s.owner_epoch
         LIMIT 1`,
      ).get(memoryId)
      return row !== undefined
    }, false)
  }

  /** Persist a scoped QQ memory row, tagging `owner_main` rows with active owner/epoch and bridging verified owner memories to `memories`.
   * @param input - Turn principal, raw memory text, optional tags, trust downgrade override, and core bridge flag.
   * @returns Inserted memory row id.
   */
  recordScopedMemory(input: {
    principal: QqTurnPrincipal
    content: string
    tags?: readonly string[] | undefined
    nowMs?: number | undefined
    originTrustOverride?: 'untrusted_social' | 'quarantined' | undefined
    bridgeToCoreMemory?: boolean | undefined
    curated?: boolean | undefined
  }): number {
    const clean = sanitizeSocialText(input.content, 1_000)
    const storedContent = input.principal.scopeKey === 'owner_main'
      ? clampOwnerMemoryText(clean.text)
      : clean.text
    const baseTrust = input.originTrustOverride === 'quarantined'
      ? 'quarantined'
      : input.originTrustOverride === 'untrusted_social'
        ? 'untrusted_social'
        : input.principal.batchTrust
    const isOverride = clean.flags.includes('prompt_override_phrase') && baseTrust !== 'owner_trusted'
    const trust = isOverride ? 'quarantined' : baseTrust
    const tagsJson = JSON.stringify((input.tags ?? []).slice(0, 8))
    const ts = input.nowMs ?? Date.now()
    const sql = `INSERT INTO qq_scoped_memories (
      scope_key, origin_trust, origin_surface, origin_sender_id, content, tags_json, created_at_ms, owner_qq_id, owner_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    const result = this.#sql.writeTx((prepare): { readonly id: number; readonly bridged: boolean } => {
      let ownerQqId = ''
      let ownerEpoch = 0
      if (input.principal.scopeKey === 'owner_main') {
        const activeOwner = readActiveOwnerState(prepare)
        if (!activeOwner || activeOwner.ownerQqId !== input.principal.primarySenderId) {
          throw new Error('OWNER_MISMATCH_FOR_OWNER_MAIN_MEMORY')
        }
        ownerQqId = activeOwner.ownerQqId
        ownerEpoch = activeOwner.ownerEpoch
        pruneStaleBridgedOwnerMemoriesInTx(prepare)
        if (!storedContent.startsWith('[assistant]') && isTombstonedInCoreDbInTx(prepare, storedContent)) {
          return { id: 0, bridged: false }
        }
      }
      const r = prepare(sql).run(
        input.principal.scopeKey, trust, input.principal.surface, input.principal.primarySenderId,
        storedContent, tagsJson, ts, ownerQqId, ownerEpoch,
      )
      const insertedId = Number(r.lastInsertRowid)
      let bridged = false
      const isAssistantEcho = storedContent.startsWith('[assistant]')
      if (
        input.principal.scopeKey === 'owner_main'
        && trust === 'owner_trusted'
        && input.bridgeToCoreMemory !== false
        && !isAssistantEcho
      ) {
        const coreId = bridgeOwnerMemoryToCoreInTx(prepare, {
          qqMemoryId: insertedId,
          ownerQqId,
          ownerEpoch,
          content: storedContent,
          nowMs: ts,
          ...(input.curated === true ? { curated: true } : {}),
        })
        if (coreId !== null) bridged = true
      }
      return { id: insertedId, bridged }
    }, 'qq')
    if (result.bridged) {
      this.#sql.notifyDomain('memory')
    }
    return result.id
  }

  #pruneStaleBridgedOwnerMemoriesSafely(): void {
    try {
      this.#sql.writeTx(prepare => pruneStaleBridgedOwnerMemoriesInTx(prepare))
    } catch (err) {
      console.warn(
        `[avenlo-qq] stale core-bridge cleanup skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /** Recall non-quarantined memories strictly partitioned to `principal.scopeKey` (and active owner/epoch for `owner_main`).
   * For `owner_main` when `memories` exists, enforces `memories` as the single source of truth for bridged rows.
   * @param principal - Active turn principal.
   * @param limit - Maximum rows to recall (`1..50`).
   * @returns Scoped memory records.
   */
  recallForPrincipal(
    principal: QqTurnPrincipal,
    limit = 12,
  ): Array<{ id: number; content: string; originTrust: string; bridgedCoreId?: string | undefined }> {
    const cap = Math.max(1, Math.min(50, Math.trunc(limit)))
    if (principal.scopeKey === 'owner_main') {
      type ScopedRecallItem = { id: number; content: string; originTrust: string; bridgedCoreId?: string | undefined }
      const emptyRead: { readonly items: ScopedRecallItem[]; readonly hasStale: boolean } = { items: [], hasStale: false }
      const readResult = this.#sql.read((prepare) => {
        const activeOwner = readActiveOwnerState(prepare)
        if (!activeOwner || activeOwner.ownerQqId !== principal.primarySenderId) return emptyRead
        return {
          items: queryActiveOwnerScopedMemories(prepare, activeOwner.ownerQqId, activeOwner.ownerEpoch, cap),
          hasStale: hasStaleBridgedOwnerMemories(prepare),
        }
      }, emptyRead)
      if (readResult.hasStale) this.#pruneStaleBridgedOwnerMemoriesSafely()
      return readResult.items
    }
    const sql = "SELECT id, content, origin_trust FROM qq_scoped_memories WHERE scope_key = ? AND origin_trust != 'quarantined' ORDER BY created_at_ms DESC, id DESC LIMIT ?"
    return this.#sql.read(
      prepare => prepare(sql).all(principal.scopeKey, cap).map(r => ({
        id: Number(r.id),
        content: asSqlString(r.content),
        originTrust: asSqlString(r.origin_trust),
      })),
      [],
    )
  }

  /** Recall verified desktop/core owner memories from `avenlo-memory`'s `memories` table.
   * Strictly returns `[]` for all `social_dm:*` / `social_group:*` principals or mismatched owners.
   * @param principal - Active turn principal.
   * @param query - Current turn query text for keyword ranking.
   * @param limit - Maximum rows to recall (`1..20`).
   * @param nowMs - Reference timestamp in milliseconds.
   * @param options - Optional pre-LIMIT exclusion filters for QQ-bridged rows or already-recalled IDs.
   * @returns Matching active global owner memories.
   */
  recallOwnerCoreMemories(
    principal: QqTurnPrincipal,
    query: string,
    limit = 6,
    nowMs = Date.now(),
    options?: {
      readonly excludeQqBridged?: boolean | undefined
      readonly excludeCoreIds?: ReadonlySet<string> | undefined
    },
  ): CoreOwnerMemoryHit[] {
    if (principal.lens !== 'owner_main' || principal.scopeKey !== 'owner_main' || principal.batchTrust !== 'owner_trusted') {
      return []
    }
    return this.#sql.read((prepare) => {
      const activeOwner = readActiveOwnerState(prepare)
      if (!activeOwner || activeOwner.ownerQqId !== principal.primarySenderId) return []
      return queryCoreOwnerMemories(prepare, {
        query,
        limit,
        nowMs,
        ...(options?.excludeQqBridged !== undefined ? { excludeQqBridged: options.excludeQqBridged } : {}),
        ...(options?.excludeCoreIds !== undefined ? { excludeCoreIds: options.excludeCoreIds } : {}),
      })
    }, [])
  }

  /** Link a verified `owner_main` memory as evidence for a `PersonaTree` insight (guarded by SQLite owner/epoch triggers).
   * @param memoryId - `qq_scoped_memories.id` (must be current active `owner_main` + `owner_trusted`).
   * @param insightKey - Persona insight identifier.
   * @param nowMs - Timestamp in milliseconds.
   */
  linkMemoryToPersonaInsight(memoryId: number, insightKey: string, nowMs = Date.now()): void {
    this.#sql.writeTx((prepare) => {
      const sql = 'INSERT INTO qq_persona_evidence_links (memory_id, insight_key, created_at_ms) VALUES (?, ?, ?)'
      prepare(sql).run(memoryId, insightKey, nowMs)
    }, 'qq')
  }

  /** List recent owner QQ DMs recorded for the currently verified owner while away from the desktop.
   * @param lastDesktopActiveMs - Last desktop activity timestamp in milliseconds.
   * @returns Up to 5 recent commute owner DM memories.
   */
  recentCommuteOwnerDmSince(lastDesktopActiveMs: number): Array<{ id: number; content: string }> {
    return this.#sql.read(prepare => queryRecentCommuteOwnerDms(prepare, lastDesktopActiveMs), [])
  }

  /** Check whether an inbound `messageId` was already durably claimed for `scopeKey`.
   * @param scopeKey - Chat scope key.
   * @param messageId - Inbound OneBot message id.
   * @returns `true` when already recorded in `qq_processed_messages`.
   */
  hasProcessedMessageId(scopeKey: string, messageId: string): boolean {
    const cleanId = messageId.trim()
    if (!cleanId) return false
    return this.#sql.read((prepare) => {
      const row = prepare('SELECT 1 AS ok FROM qq_processed_messages WHERE scope_key = ? AND message_id = ? LIMIT 1')
        .get(scopeKey, cleanId)
      return row !== undefined
    }, false)
  }

  /** Atomically claim unprocessed inbound `messageId`s in SQLite with bounded table pruning.
   * @param scopeKey - Chat scope key.
   * @param messageIds - Candidate message ids from an inbound batch.
   * @param nowMs - Claim timestamp in milliseconds.
   * @param maxRetained - Maximum rows retained across all scopes before oldest entries are pruned.
   * @returns Subset of `messageIds` newly claimed (excluding any duplicates).
   */
  claimInboundMessageIds(
    scopeKey: string,
    messageIds: readonly string[],
    nowMs = Date.now(),
    maxRetained = DEFAULT_MAX_PROCESSED_MESSAGE_IDS,
  ): string[] {
    const cap = Math.max(16, Math.trunc(maxRetained))
    return this.#sql.writeTx((prepare) => {
      const insert = prepare(
        'INSERT OR IGNORE INTO qq_processed_messages (scope_key, message_id, received_at_ms) VALUES (?, ?, ?)',
      )
      const claimed: string[] = []
      for (const rawId of messageIds) {
        const cleanId = rawId.trim()
        if (!cleanId) continue
        if (Number(insert.run(scopeKey, cleanId, nowMs).changes) > 0) {
          claimed.push(cleanId)
        }
      }
      if (claimed.length > 0) {
        const countRow = prepare('SELECT COUNT(1) AS cnt FROM qq_processed_messages').get()
        const total = Number(countRow?.cnt ?? 0)
        if (total > cap) {
          const excess = total - cap
          prepare(
            `DELETE FROM qq_processed_messages
             WHERE rowid IN (SELECT rowid FROM qq_processed_messages ORDER BY received_at_ms ASC, rowid ASC LIMIT ?)`,
          ).run(excess)
        }
      }
      return claimed
    })
  }

  /** Arbitrate cross-surface proactive delivery (`desktop_pet` vs `qq_owner_dm`) with atomic deduplication leases.
   * @param input - Event key, focus state, AFK duration, optional preferred delivery target, and voice-call flag.
   * @returns Delivery surface or suppression reason.
   */
  routeProactiveDelivery(input: {
    eventKey: string
    focusState: AttentionFocusState
    afkMinutes: number
    hasActiveVoiceCall?: boolean | undefined
    preferredTarget?: QqDeliveryTarget | undefined
    nowMs?: number | undefined
  }): ProactiveDeliveryDecision {
    if (input.hasActiveVoiceCall) return { action: 'suppress', reason: 'active_realtime_voice_call' }
    if (input.preferredTarget === 'silent') return { action: 'suppress', reason: 'silent_delivery_target' }
    const nowMs = input.nowMs ?? Date.now()
    switch (input.focusState) {
      case 'DND_OR_CALL': return { action: 'suppress', reason: 'dnd_or_screen_share_active' }
      case 'L0_CODING_FLOW': return { action: 'suppress', reason: 'l0_coding_flow_100pct_silence' }
      case 'L1_ACTIVE_CHAT': return this.#claimLease(input.eventKey, 'desktop_pet', nowMs)
      case 'L2_IDLE_TRANSITION': {
        const surface = input.preferredTarget === 'qq_owner_dm' && input.afkMinutes >= 5 ? 'qq_owner_dm' : 'desktop_pet'
        return this.#claimLease(input.eventKey, surface, nowMs)
      }
      case 'L3_DEEP_IDLE': {
        if (input.preferredTarget === 'desktop_pet') return this.#claimLease(input.eventKey, 'desktop_pet', nowMs)
        const awayThresholdMin = input.preferredTarget === 'qq_owner_dm' ? 5 : 30
        const surface = input.afkMinutes >= awayThresholdMin ? 'qq_owner_dm' : 'desktop_pet'
        return this.#claimLease(input.eventKey, surface, nowMs)
      }
      default: return assertNever(input.focusState)
    }
  }

  /** Release an unacknowledged delivery lease when transport fails before delivery.
   * @param eventKey - Delivery lease key.
   */
  releaseFailedLease(eventKey: string): void {
    this.#sql.writeTx((prepare) => { prepare('DELETE FROM qq_delivery_leases WHERE event_key = ? AND acked_at_ms IS NULL').run(eventKey) })
  }

  /** Mark a claimed delivery lease as acknowledged after display or send confirmation.
   * @param eventKey - Delivery lease key.
   * @param nowMs - Confirmation timestamp in milliseconds.
   */
  acknowledgeLease(eventKey: string, nowMs = Date.now()): void {
    this.#sql.writeTx((prepare) => { prepare('UPDATE qq_delivery_leases SET acked_at_ms = ? WHERE event_key = ?').run(nowMs, eventKey) })
  }

  #claimLease(eventKey: string, surface: 'desktop_pet' | 'qq_owner_dm', nowMs: number): ProactiveDeliveryDecision {
    const sql = 'INSERT OR IGNORE INTO qq_delivery_leases (event_key, delivery_surface, claimed_at_ms) VALUES (?, ?, ?)'
    return this.#sql.writeTx((prepare) => {
      const changes = Number(prepare(sql).run(eventKey, surface, nowMs).changes)
      return changes === 0 ? { action: 'suppress', reason: 'already_delivered_on_sibling_surface' } : { action: surface, eventKey }
    })
  }
}
