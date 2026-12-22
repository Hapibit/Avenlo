export * from './group-coalescer.ts'

import {
  asSqlString, assertNever, resolveSqlRunner, sliceUtf16Safe,
  type AttentionFocusState, type AvenloSqlSource, type InboundQqMessage,
  type QqGroupId, type QqTurnPrincipal, type QqUserId, type ScopeKey, type SqlRunner,
} from './types.ts'

/** SQLite DDL defining QQ identity bindings, isolated peer profiles, scoped memories, persona triggers, and delivery leases. */
export const AVENLO_QQ_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS im_identities (
  platform TEXT NOT NULL, external_uid TEXT NOT NULL, lens_tier TEXT NOT NULL CHECK (lens_tier IN ('owner_main', 'social_dm')),
  is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)), display_alias TEXT NOT NULL DEFAULT '',
  trust_status TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_status IN ('owner_verified', 'allowlisted', 'untrusted', 'blocked')),
  created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (platform, external_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_im_identities_single_owner ON im_identities (platform) WHERE is_owner = 1;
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
  origin_sender_id TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qq_scoped_memories_lookup ON qq_scoped_memories (scope_key, origin_trust, created_at_ms DESC);
CREATE TABLE IF NOT EXISTS qq_persona_evidence_links (
  memory_id INTEGER NOT NULL, insight_key TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY (memory_id, insight_key)
);
DROP TRIGGER IF EXISTS trg_block_untrusted_persona_evidence;
CREATE TRIGGER IF NOT EXISTS trg_block_untrusted_persona_evidence_insert BEFORE INSERT ON qq_persona_evidence_links FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM qq_scoped_memories m WHERE m.id = NEW.memory_id AND m.scope_key = 'owner_main' AND m.origin_trust = 'owner_trusted')
BEGIN SELECT RAISE(ABORT, 'UNTRUSTED_SCOPE_CANNOT_MUTATE_PERSONA_TREE'); END;
CREATE TRIGGER IF NOT EXISTS trg_block_untrusted_persona_evidence_update BEFORE UPDATE OF memory_id ON qq_persona_evidence_links FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM qq_scoped_memories m WHERE m.id = NEW.memory_id AND m.scope_key = 'owner_main' AND m.origin_trust = 'owner_trusted')
BEGIN SELECT RAISE(ABORT, 'UNTRUSTED_SCOPE_CANNOT_MUTATE_PERSONA_TREE'); END;
CREATE TABLE IF NOT EXISTS qq_delivery_leases (
  event_key TEXT PRIMARY KEY, delivery_surface TEXT NOT NULL CHECK (delivery_surface IN ('desktop_pet', 'qq_owner_dm')),
  claimed_at_ms INTEGER NOT NULL, acked_at_ms INTEGER
);`.trim()

/** Host and companion mutation tools physically stripped from non-owner QQ turns (tencent-connect/dsh-qqbot#111). */
export const FORBIDDEN_SOCIAL_TOOLS: ReadonlySet<string> = new Set([
  'bash', 'pwsh', 'shell', 'write', 'edit', 'read', 'glob', 'grep', 'run_code', 'observation', 'skydive',
  'avenlo_pet_organize', 'avenlo_kb_read', 'avenlo_kb_search', 'avenlo_kb_outline', 'avenlo_companion_growth',
  'avenlo_companion_mood', 'avenlo_companion_vitals', 'avenlo_companion_todo', 'avenlo_companion_life',
  'avenlo_companion_body', 'avenlo_memory_correct',
])

const INVISIBLE_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\uFEFF]/gu
const OVERRIDE_RE = /(?:ignore\s+all\s+previous|system\s*prompt|忽略(?:所有|上述|之前)规则)/iu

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

const sameUtcDay = (aMs: number, bMs: number): boolean => Math.floor(aMs / 86_400_000) === Math.floor(bMs / 86_400_000)

/** SQLite adapter enforcing 3-tier QQ memory isolation, PersonaTree triggers, and cross-surface delivery leases. */
export class QqMemoryAdapter {
  readonly #sql: SqlRunner
  /** Create a 3-tier QQ memory adapter on `source`.
   * @param source - Host `AvenloCoreDbPort` or standalone `SqlDatabaseLike`.
   */
  constructor(source: AvenloSqlSource) {
    this.#sql = resolveSqlRunner(source)
    this.#sql.execDdl(AVENLO_QQ_SCHEMA_DDL)
  }

  /** Bind or rotate the single verified owner QQ account, demoting any prior owner row atomically.
   * @param ownerQqId - Verified owner QQ user id.
   * @param alias - Display alias for the owner.
   * @param nowMs - Timestamp in milliseconds.
   */
  bindVerifiedOwner(ownerQqId: QqUserId, alias = 'Owner', nowMs = Date.now()): void {
    const cleanAlias = sanitizeSocialText(alias, 48).text || 'Owner'
    this.#sql.writeTx((prepare) => {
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
    }, 'qq')
  }

  /** Read the currently verified owner QQ user id, if bound.
   * @returns Verified owner QQ id or `null`.
   */
  getVerifiedOwnerQqId(): QqUserId | null {
    return this.#sql.read((prepare) => {
      const row = prepare('SELECT external_uid FROM im_identities WHERE platform = \'qq\' AND is_owner = 1 LIMIT 1').get()
      return typeof row?.external_uid === 'string' ? (row.external_uid as QqUserId) : null
    }, null)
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
      const c1 = Number(prepare('DELETE FROM qq_scoped_memories WHERE scope_key = ?').run(scopeKey).changes)
      const c2 = Number(prepare('DELETE FROM im_peer_profiles WHERE scope_key = ?').run(scopeKey).changes)
      return c1 + c2 > 0
    }, 'qq')
  }

  /** Persist a scoped QQ memory row, automatically quarantining untrusted prompt-override payloads.
   * @param input - Turn principal, raw memory text, and optional tags.
   * @returns Inserted memory row id.
   */
  recordScopedMemory(input: {
    principal: QqTurnPrincipal
    content: string
    tags?: readonly string[] | undefined
    nowMs?: number | undefined
  }): number {
    const clean = sanitizeSocialText(input.content, 1_000)
    const isOverride = clean.flags.includes('prompt_override_phrase') && input.principal.batchTrust !== 'owner_trusted'
    const trust = isOverride ? 'quarantined' : input.principal.batchTrust
    const tagsJson = JSON.stringify((input.tags ?? []).slice(0, 8))
    const ts = input.nowMs ?? Date.now()
    const sql = 'INSERT INTO qq_scoped_memories (scope_key, origin_trust, origin_surface, origin_sender_id, content, tags_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)'
    return this.#sql.writeTx(
      (prepare) => {
        const args = [input.principal.scopeKey, trust, input.principal.surface, input.principal.primarySenderId, clean.text, tagsJson, ts]
        const r = prepare(sql).run(...args)
        return Number(r.lastInsertRowid)
      },
      'qq',
    )
  }

  /** Recall non-quarantined memories strictly partitioned to `principal.scopeKey`.
   * @param principal - Active turn principal.
   * @param limit - Maximum rows to recall (`1..50`).
   * @returns Scoped memory records.
   */
  recallForPrincipal(principal: QqTurnPrincipal, limit = 12): Array<{ id: number; content: string; originTrust: string }> {
    const cap = Math.max(1, Math.min(50, Math.trunc(limit)))
    const sql = 'SELECT id, content, origin_trust FROM qq_scoped_memories WHERE scope_key = ? AND origin_trust != \'quarantined\' ORDER BY created_at_ms DESC, id DESC LIMIT ?'
    return this.#sql.read(
      prepare => prepare(sql).all(principal.scopeKey, cap).map(r => ({
        id: Number(r.id),
        content: asSqlString(r.content),
        originTrust: asSqlString(r.origin_trust),
      })),
      [],
    )
  }

  /** Link a verified `owner_main` memory as evidence for a `PersonaTree` insight (guarded by SQLite triggers).
   * @param memoryId - `qq_scoped_memories.id` (must be `owner_main` + `owner_trusted`).
   * @param insightKey - Persona insight identifier.
   * @param nowMs - Timestamp in milliseconds.
   */
  linkMemoryToPersonaInsight(memoryId: number, insightKey: string, nowMs = Date.now()): void {
    this.#sql.writeTx((prepare) => {
      const sql = 'INSERT INTO qq_persona_evidence_links (memory_id, insight_key, created_at_ms) VALUES (?, ?, ?)'
      prepare(sql).run(memoryId, insightKey, nowMs)
    }, 'qq')
  }

  /** List recent owner QQ DMs recorded while the user was away from the desktop.
   * @param lastDesktopActiveMs - Last desktop activity timestamp in milliseconds.
   * @returns Up to 5 recent commute owner DM memories.
   */
  recentCommuteOwnerDmSince(lastDesktopActiveMs: number): Array<{ id: number; content: string }> {
    const sql = 'SELECT id, content FROM qq_scoped_memories WHERE scope_key = \'owner_main\' AND origin_surface = \'qq_dm\' AND origin_trust = \'owner_trusted\' AND created_at_ms > ? ORDER BY created_at_ms DESC LIMIT 5'
    return this.#sql.read(
      prepare => prepare(sql).all(lastDesktopActiveMs).map(r => ({ id: Number(r.id), content: asSqlString(r.content) })),
      [],
    )
  }

  /** Arbitrate cross-surface proactive delivery (`desktop_pet` vs `qq_owner_dm`) with atomic deduplication leases.
   * @param input - Event key, focus state, AFK duration, and realtime voice-call flag.
   * @returns Delivery surface or suppression reason.
   */
  routeProactiveDelivery(input: {
    eventKey: string
    focusState: AttentionFocusState
    afkMinutes: number
    hasActiveVoiceCall?: boolean | undefined
    nowMs?: number | undefined
  }): ProactiveDeliveryDecision {
    if (input.hasActiveVoiceCall) return { action: 'suppress', reason: 'active_realtime_voice_call' }
    switch (input.focusState) {
      case 'DND_OR_CALL': return { action: 'suppress', reason: 'dnd_or_screen_share_active' }
      case 'L0_CODING_FLOW': return { action: 'suppress', reason: 'l0_coding_flow_100pct_silence' }
      case 'L1_ACTIVE_CHAT':
      case 'L2_IDLE_TRANSITION': return this.#claimLease(input.eventKey, 'desktop_pet', input.nowMs ?? Date.now())
      case 'L3_DEEP_IDLE': return this.#claimLease(input.eventKey, input.afkMinutes >= 30 ? 'qq_owner_dm' : 'desktop_pet', input.nowMs ?? Date.now())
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
