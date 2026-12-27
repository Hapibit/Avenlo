/**
 * QQ memory isolation schema DDL, persona-evidence triggers, social-tool strip policy,
 * text sanitization, turn principal resolution, and prompt formatting helpers.
 *
 * @module packages/avenlo/qq/src/memory-lens-policy.ts
 */

import { QQ_CORE_MEMORY_BRIDGE_DDL } from './owner-memory-bridge.ts'
import { escapeXmlText } from './qq-shared-utils.ts'
import {
  sliceUtf16Safe,
  type InboundQqMessage,
  type QqTurnPrincipal,
  type QqUserId,
} from './types.ts'

/** SQLite triggers ensuring only current-epoch `owner_main` + `owner_trusted` memories can link into PersonaTree evidence. */
export const PERSONA_EVIDENCE_TRIGGERS_DDL = `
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

/** Explicitly allowlisted social-safe capabilities permitted during non-owner QQ turns (default-deny policy). */
export const ALLOWED_SOCIAL_TOOLS: ReadonlySet<string> = new Set([
  'sticker_send',
  'voice_say',
])

/** Host, memory, and companion mutation tools physically stripped from non-owner QQ turns (tencent-connect/dsh-qqbot#111). */
export const FORBIDDEN_SOCIAL_TOOLS: ReadonlySet<string> = new Set([
  'bash', 'pwsh', 'shell', 'write', 'edit', 'read', 'glob', 'grep', 'run_code', 'observation', 'skydive',
  'avenlo_kb_read', 'avenlo_kb_search', 'avenlo_kb_outline', 'avenlo_companion_growth',
  'avenlo_companion_mood', 'avenlo_companion_vitals', 'avenlo_companion_todo', 'avenlo_companion_life',
  'avenlo_companion_body', 'avenlo_companion_profile_set', 'avenlo_companion_posture',
  'avenlo_memory_correct', 'avenlo_memory_index', 'avenlo_memory_search', 'avenlo_memory_draft',
  'avenlo_memory_review', 'avenlo_memory_forget', 'avenlo_memory_propose', 'avenlo_memory_experience',
  'avenlo_memory_study_review', 'avenlo_memory_remember', 'avenlo_qq_list_contacts', 'avenlo_qq_send',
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

/**
 * Strip invisible bidi/tag characters, normalize NFKC, and detect prompt-override phrases.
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

/**
 * Classify an inbound QQ batch into `owner_main`, `social_dm`, or `social_group` trust boundaries.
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

/**
 * Check whether a tool or capability name is explicitly allowlisted for non-owner social QQ turns.
 * Fail-closed: any unlisted, host, `avenlo_memory_*`, `avenlo_companion_*`, or `avenlo_pet_*` tool is denied.
 * @param name - Candidate tool or capability name.
 * @returns `true` only when explicitly permitted in `ALLOWED_SOCIAL_TOOLS` and not forbidden.
 */
export function isSocialSafeTool(name: string): boolean {
  const clean = name.trim()
  if (!clean || FORBIDDEN_SOCIAL_TOOLS.has(clean)) return false
  return ALLOWED_SOCIAL_TOOLS.has(clean)
}

/**
 * Enforce default-deny social tool allowlisting whenever the batch is not `avenlo-qq-owner` + `owner_trusted`.
 * @param tools - Candidate tool names registered in the session.
 * @param principal - Resolved QQ turn principal.
 * @returns Permitted tool names for this turn.
 */
export function filterToolsForQqPrincipal(tools: readonly string[], principal: QqTurnPrincipal): string[] {
  return principal.preset === 'avenlo-qq-owner' && principal.batchTrust === 'owner_trusted'
    ? [...tools]
    : tools.filter(isSocialSafeTool)
}

/**
 * Render a coalesced QQ message batch into an XML-escaped `<qq_turn_batch>` prompt envelope.
 * @param messages - Coalesced inbound messages.
 * @param principal - Resolved turn principal.
 * @returns Prompt-safe turn text.
 */
export function formatCoalescedTurnForPrompt(messages: readonly InboundQqMessage[], principal: QqTurnPrincipal): string {
  const single = messages[0]
  if (principal.lens === 'owner_main' && messages.length === 1 && single) {
    return escapeXmlText(sanitizeSocialText(single.text).text)
  }
  const lines = messages.map((m, idx) => {
    const nick = sanitizeSocialText(m.senderNickname, 24).text.replace(/[\[\]\r\n<>]/gu, '') || 'peer'
    return `[msg#${idx + 1} ${nick}(${m.senderId})] ${escapeXmlText(sanitizeSocialText(m.text, 800).text)}`
  })
  return `<qq_turn_batch scope="${principal.scopeKey}" trust="${principal.batchTrust}">\n${lines.join('\n')}\n</qq_turn_batch>`
}
