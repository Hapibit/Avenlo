/**
 * Durable QQ chat message history, synced friend/group directory, manual sending,
 * contact trust management, and owner test nudge dispatch.
 *
 * @module packages/avenlo/qq/src/qq-chat-service.ts
 */

import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqOutboundRateLimiter } from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import { maskIdentifier } from './qq-shared-utils.ts'
import {
  asQqGroupId,
  asQqUserId,
  asSqlString,
  QQ_ID_RE,
  resolveSqlRunner,
  sliceUtf16Safe,
  type AvenloSqlSource,
  type LoggerLike,
  type QqChatMessageItem,
  type QqContactSyncResult,
  type QqContactTrustStatus,
  type QqConversationSummary,
  type QqManualSendReceipt,
  type QqTestPushReceipt,
  type RpcResult,
  type SqlPrepareFn,
  type SqlRunner,
} from './types.ts'

/** SQLite DDL storing bounded QQ chat messages and cached friend/group directory entries. */
export const QQ_CHAT_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS qq_chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key   TEXT NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  sender_id   TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  quote_text  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qq_chat_messages_scope ON qq_chat_messages (scope_key, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_qq_chat_messages_scope_dir_id ON qq_chat_messages (scope_key, direction, id DESC);
CREATE TABLE IF NOT EXISTS qq_contacts_cache (
  scope_key    TEXT PRIMARY KEY,
  target_type  TEXT NOT NULL CHECK (target_type IN ('private', 'group')),
  target_id    TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  synced_at    INTEGER NOT NULL
);`.trim()

const MAX_MESSAGES_PER_SCOPE = 200
const MAX_TOTAL_MESSAGES = 4_000
/** Maximum UTF-16 length allowed for manual and desktop-tool outbound QQ messages. */
export const MAX_MANUAL_TEXT_CHARS = 2_000
const VALID_TRUST_STATUSES: ReadonlySet<QqContactTrustStatus> = new Set(['known', 'allowlisted', 'blocked'])

/** Read-only security and display summary for an outbound QQ send target. */
export interface QqSendTargetInspection {
  readonly scopeKey: string
  readonly trustStatus: QqContactTrustStatus
  readonly displayName: string
}

/** Dependencies injected into `QqChatService`. */
export interface QqChatServiceDeps {
  readonly sql: AvenloSqlSource
  readonly memory: QqMemoryAdapter
  readonly rateLimiter: QqOutboundRateLimiter
  readonly getClient: () => QqOneBotClient | null
  readonly getBotQq: () => string
  readonly getOwnerQqFallback?: (() => string) | undefined
  readonly getSelfName?: (() => string) | undefined
  readonly getOwnerAddress?: (() => string | null) | undefined
  readonly isSilent: () => boolean
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}

interface ParsedScopeTarget {
  readonly targetType: 'private' | 'group'
  readonly targetId: string
  readonly isOwner: boolean
}

function parseConversationScope(scopeKey: string, ownerQq: string | null): ParsedScopeTarget | null {
  if (scopeKey === 'owner_main') {
    if (!ownerQq) return null
    return { targetType: 'private', targetId: ownerQq, isOwner: true }
  }
  if (scopeKey.startsWith('social_dm:qq:')) {
    const id = scopeKey.slice('social_dm:qq:'.length).trim()
    return QQ_ID_RE.test(id) ? { targetType: 'private', targetId: id, isOwner: false } : null
  }
  if (scopeKey.startsWith('social_group:qq:')) {
    const id = scopeKey.slice('social_group:qq:'.length).trim()
    return QQ_ID_RE.test(id) ? { targetType: 'group', targetId: id, isOwner: false } : null
  }
  return null
}

/** Validate whether a QQ conversation scope key is `'owner_main'`, `'social_dm:qq:<id>'`, or `'social_group:qq:<id>'`. */
export function isValidConversationScopeKey(scopeKey: string): boolean {
  if (scopeKey === 'owner_main') return true
  if (scopeKey.startsWith('social_dm:qq:')) return QQ_ID_RE.test(scopeKey.slice('social_dm:qq:'.length))
  if (scopeKey.startsWith('social_group:qq:')) return QQ_ID_RE.test(scopeKey.slice('social_group:qq:'.length))
  return false
}

function extractMessageIdFromActionData(data: unknown, fallback: string): string {
  if (typeof data === 'object' && data !== null && 'message_id' in data) {
    const id = asSqlString((data as { message_id?: unknown }).message_id).trim()
    if (id) return id
  }
  if (typeof data === 'string' && data.trim()) return data.trim()
  if (typeof data === 'number' && Number.isFinite(data)) return `${Math.trunc(data)}`
  return fallback
}

/** SQLite-backed QQ chat history, contact directory, manual send, trust, and test-nudge service. */
export class QqChatService {
  readonly #sql: SqlRunner
  readonly #deps: QqChatServiceDeps
  readonly #now: () => number

  constructor(deps: QqChatServiceDeps) {
    this.#deps = deps
    this.#now = deps.nowMs ?? Date.now
    this.#sql = resolveSqlRunner(deps.sql)
    this.#sql.execDdl(QQ_CHAT_SCHEMA_DDL)
  }

  /** Record one inbound or outbound QQ chat message with bounded SQLite retention. */
  recordMessage(input: {
    readonly scopeKey: string
    readonly direction: 'in' | 'out'
    readonly senderId: string
    readonly senderName: string
    readonly text: string
    readonly quoteText?: string | undefined
    readonly createdAt?: number | undefined
  }): QqChatMessageItem {
    const createdAt = input.createdAt ?? this.#now()
    const cleanText = sliceUtf16Safe(input.text.trim(), MAX_MANUAL_TEXT_CHARS)
    const cleanQuote = sliceUtf16Safe((input.quoteText ?? '').trim(), 280)
    const cleanSenderName = sliceUtf16Safe(input.senderName.trim() || input.senderId, 48)
    const rowId = this.#sql.writeTx((prepare): number => {
      const res = prepare(
        `INSERT INTO qq_chat_messages (scope_key, direction, sender_id, sender_name, text, quote_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.scopeKey,
        input.direction,
        input.senderId.trim() || 'unknown',
        cleanSenderName,
        cleanText,
        cleanQuote,
        createdAt,
      )
      const scopeCount = Number(
        prepare('SELECT COUNT(1) AS cnt FROM qq_chat_messages WHERE scope_key = ?').get(input.scopeKey)?.cnt ?? 0,
      )
      if (scopeCount > MAX_MESSAGES_PER_SCOPE) {
        prepare(
          `DELETE FROM qq_chat_messages
           WHERE id IN (
             SELECT id FROM qq_chat_messages WHERE scope_key = ? ORDER BY created_at ASC, id ASC LIMIT ?
           )`,
        ).run(input.scopeKey, scopeCount - MAX_MESSAGES_PER_SCOPE)
      }
      const totalCount = Number(prepare('SELECT COUNT(1) AS cnt FROM qq_chat_messages').get()?.cnt ?? 0)
      if (totalCount > MAX_TOTAL_MESSAGES) {
        prepare(
          `DELETE FROM qq_chat_messages
           WHERE id IN (SELECT id FROM qq_chat_messages ORDER BY created_at ASC, id ASC LIMIT ?)`,
        ).run(totalCount - MAX_TOTAL_MESSAGES)
      }
      return Number(res.lastInsertRowid)
    }, 'qq')

    return {
      id: `${rowId}`,
      scopeKey: input.scopeKey,
      direction: input.direction,
      senderId: input.senderId.trim() || 'unknown',
      senderName: cleanSenderName,
      text: cleanText,
      ...(cleanQuote ? { quoteText: cleanQuote } : {}),
      createdAt,
    }
  }

  /** Delete stored chat messages for a cleared isolated social scope. */
  clearScopeMessages(scopeKey: string): void {
    if (!scopeKey.startsWith('social_dm:') && !scopeKey.startsWith('social_group:')) return
    this.#sql.writeTx((prepare) => {
      prepare('DELETE FROM qq_chat_messages WHERE scope_key = ?').run(scopeKey)
    }, 'qq')
  }

  /** Execute owner-rebind chat history/cache archiving inside an existing SQLite write transaction. */
  handleOwnerReboundInTx(prepare: SqlPrepareFn, prevOwnerQq: string, nextOwnerQq: string, nowMs = this.#now()): void {
    const prev = prevOwnerQq.trim()
    const next = nextOwnerQq.trim()
    if (prev && prev === next) return
    const archivedScope = `archived_owner:qq:${prev || 'unbound'}:${nowMs}`
    prepare("UPDATE qq_chat_messages SET scope_key = ? WHERE scope_key = 'owner_main'").run(archivedScope)
    prepare("DELETE FROM qq_contacts_cache WHERE scope_key = 'owner_main'").run()
    if (next && QQ_ID_RE.test(next)) {
      const preBindScope = `social_dm:qq:${next}`
      prepare("UPDATE qq_chat_messages SET scope_key = 'owner_main' WHERE scope_key = ?").run(preBindScope)
      prepare("UPDATE qq_contacts_cache SET scope_key = 'owner_main' WHERE scope_key = ?").run(preBindScope)
    }
  }

  /**
   * Archive prior owner `owner_main` chat messages and cached contact row on owner bind/rebind,
   * then promote any pre-bind `social_dm:qq:<nextOwnerQq>` history/cache for the newly bound owner.
   * Ensures prior owner DMs can never leak to a new owner and eliminates pre-bind split-brain.
   */
  handleOwnerRebound(prevOwnerQq: string, nextOwnerQq: string): void {
    const prev = prevOwnerQq.trim()
    const next = nextOwnerQq.trim()
    if (prev && prev === next) return
    const ts = this.#now()
    this.#sql.writeTx((prepare) => {
      this.handleOwnerReboundInTx(prepare, prev, next, ts)
    }, 'qq')
  }

  /** Resolve a target pair (`private`/`group` + ID) to its canonical `scopeKey`. */
  resolveScopeKey(targetType: 'private' | 'group', targetId: string): string {
    const cleanId = targetId.trim()
    if (targetType === 'group') return `social_group:qq:${cleanId}`
    const ownerQq = this.#deps.memory.getVerifiedOwnerQqId()
    return ownerQq !== null && ownerQq === cleanId ? 'owner_main' : `social_dm:qq:${cleanId}`
  }

  /** Read-only inspection of canonical `scopeKey`, trust status, and display name for an outbound target. */
  inspectSendTarget(targetType: 'private' | 'group', targetId: string): QqSendTargetInspection {
    const cleanId = targetId.trim()
    const scopeKey = this.resolveScopeKey(targetType, cleanId)
    const trustStatus: QqContactTrustStatus = scopeKey === 'owner_main'
      ? 'allowlisted'
      : this.#deps.memory.getScopeTrustStatus(scopeKey)
    let displayName = cleanId
    if (scopeKey === 'owner_main') {
      const ownerAddr = this.#deps.getOwnerAddress?.()?.trim() || ''
      displayName = ownerAddr ? `${ownerAddr}（主人）` : '主人'
    } else {
      const matched = this.listConversations().find(item => item.scopeKey === scopeKey)
      if (matched?.displayName.trim()) {
        displayName = matched.displayName.trim()
      }
    }
    return { scopeKey, trustStatus, displayName }
  }

  /** List all known QQ conversations (verified owner, synced friends/groups, peer profiles, and recent chats). */
  listConversations(): QqConversationSummary[] {
    const verifiedOwnerQq = this.#deps.memory.getVerifiedOwnerQqId()
    const fallbackOwnerQq = this.#deps.getOwnerQqFallback?.().trim() || ''
    const effectiveOwnerQq = verifiedOwnerQq ?? (QQ_ID_RE.test(fallbackOwnerQq) ? fallbackOwnerQq : null)
    const trustMap = this.#deps.memory.listAllTrustStatuses()

    interface MutableSummary {
      scopeKey: string
      targetType: 'private' | 'group'
      targetId: string
      displayName: string
      trustStatus: QqContactTrustStatus
      lastMessage: string
      lastAt: number
      messageCount: number
      isOwner?: boolean
    }
    const byScope = new Map<string, MutableSummary>()

    const ensureEntry = (scopeKey: string, targetType: 'private' | 'group', targetId: string, displayName: string, isOwner: boolean): MutableSummary => {
      const existing = byScope.get(scopeKey)
      if (existing) {
        if (displayName && (!existing.displayName || existing.displayName === existing.targetId)) {
          existing.displayName = displayName
        }
        if (isOwner) {
          existing.isOwner = true
          existing.trustStatus = 'allowlisted'
        }
        return existing
      }
      const trustStatus: QqContactTrustStatus = isOwner
        ? 'allowlisted'
        : (trustMap.get(scopeKey) ?? 'known')
      const created: MutableSummary = {
        scopeKey,
        targetType,
        targetId,
        displayName: displayName || (isOwner ? '主人' : targetId),
        trustStatus,
        lastMessage: '',
        lastAt: 0,
        messageCount: 0,
        ...(isOwner ? { isOwner: true } : {}),
      }
      byScope.set(scopeKey, created)
      return created
    }

    const ownerAddr = this.#deps.getOwnerAddress?.()?.trim() || ''
    const ownerDisplayLabel = ownerAddr ? `${ownerAddr}（主人）` : '主人'

    if (effectiveOwnerQq) {
      ensureEntry('owner_main', 'private', effectiveOwnerQq, ownerDisplayLabel, true)
    }

    const ownerSocialScope = effectiveOwnerQq ? `social_dm:qq:${effectiveOwnerQq}` : null

    const cachedRows = this.#sql.read(
      prepare => prepare('SELECT scope_key, target_type, target_id, display_name FROM qq_contacts_cache').all(),
      [],
    )
    for (const row of cachedRows) {
      const rawScope = asSqlString(row.scope_key).trim()
      const rawType = row.target_type === 'group' ? 'group' : 'private'
      const targetId = asSqlString(row.target_id).trim()
      if (!targetId) continue
      if (rawScope === 'owner_main') {
        if (!effectiveOwnerQq || targetId !== effectiveOwnerQq) continue
        const displayName = asSqlString(row.display_name).trim()
        const entry = ensureEntry('owner_main', 'private', effectiveOwnerQq, ownerAddr ? ownerDisplayLabel : (displayName || '主人'), true)
        if (!ownerAddr && displayName && (entry.displayName === '主人' || entry.displayName === effectiveOwnerQq)) {
          entry.displayName = displayName
        }
        continue
      }
      if (ownerSocialScope && rawScope === ownerSocialScope) continue
      const scopeKey = rawType === 'group' ? `social_group:qq:${targetId}` : `social_dm:qq:${targetId}`
      const displayName = asSqlString(row.display_name).trim()
      const entry = ensureEntry(scopeKey, rawType, targetId, displayName || targetId, false)
      if (displayName && entry.displayName === targetId) entry.displayName = displayName
    }

    for (const peer of this.#deps.memory.listIsolatedPeerProfiles()) {
      if (ownerSocialScope && peer.scopeKey === ownerSocialScope) continue
      const targetType = peer.surface === 'group' ? 'group' : 'private'
      ensureEntry(peer.scopeKey, targetType, peer.externalId, peer.nicknameOrTitle || peer.externalId, false)
    }

    const msgStats = this.#sql.read(
      prepare => prepare(
        `SELECT m.scope_key,
                COUNT(1) AS msg_count,
                MAX(m.created_at) AS last_at,
                (SELECT m2.text FROM qq_chat_messages m2
                 WHERE m2.scope_key = m.scope_key
                 ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1) AS last_text,
                (SELECT m3.sender_name FROM qq_chat_messages m3
                 WHERE m3.scope_key = m.scope_key AND m3.direction = 'in'
                 ORDER BY m3.created_at DESC, m3.id DESC LIMIT 1) AS last_in_sender
         FROM qq_chat_messages m
         GROUP BY m.scope_key`,
      ).all(),
      [],
    )
    for (const stat of msgStats) {
      const rawScope = asSqlString(stat.scope_key).trim()
      if (ownerSocialScope && rawScope === ownerSocialScope) continue
      const parsed = parseConversationScope(rawScope, effectiveOwnerQq)
      if (!parsed) continue
      const hintName = asSqlString(stat.last_in_sender).trim()
      const entry = ensureEntry(rawScope, parsed.targetType, parsed.targetId, hintName || parsed.targetId, parsed.isOwner)
      const lastAt = Number(stat.last_at ?? 0)
      const msgCount = Number(stat.msg_count ?? 0)
      entry.messageCount += msgCount
      if (lastAt >= entry.lastAt) {
        entry.lastAt = lastAt
        entry.lastMessage = sliceUtf16Safe(asSqlString(stat.last_text).trim(), 120)
      }
    }

    for (const [scopeKey, trustStatus] of trustMap) {
      const existing = byScope.get(scopeKey)
      if (existing) {
        existing.trustStatus = existing.isOwner ? 'allowlisted' : trustStatus
      } else {
        const parsed = parseConversationScope(scopeKey, effectiveOwnerQq)
        if (parsed && trustStatus !== 'known') {
          ensureEntry(scopeKey, parsed.targetType, parsed.targetId, parsed.targetId, parsed.isOwner)
        }
      }
    }

    return [...byScope.values()].sort((a, b) => {
      if (a.lastAt !== b.lastAt) return b.lastAt - a.lastAt
      if (Boolean(a.isOwner) !== Boolean(b.isOwner)) return a.isOwner ? -1 : 1
      return a.displayName.localeCompare(b.displayName)
    })
  }

  /** List stored messages for `scopeKey` in chronological order (latest `limit` messages). */
  listMessages(input: {
    readonly scopeKey: string
    readonly limit?: number | undefined
  }): RpcResult<QqChatMessageItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'> {
    const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : ''
    if (!scopeKey || !isValidConversationScopeKey(scopeKey)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid QQ conversation scopeKey.',
        fieldErrors: { scopeKey: 'Must be owner_main, social_dm:qq:<id>, or social_group:qq:<id>.' },
      }
    }
    const limit = typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(200, Math.trunc(input.limit)))
      : 50

    const rows = this.#sql.read(
      prepare => prepare(
        `SELECT id, scope_key, direction, sender_id, sender_name, text, quote_text, created_at
         FROM qq_chat_messages
         WHERE scope_key = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      ).all(scopeKey, limit),
      [],
    )
    const items: QqChatMessageItem[] = rows.reverse().map((row): QqChatMessageItem => {
      const quoteText = asSqlString(row.quote_text).trim()
      return {
        id: asSqlString(row.id),
        scopeKey: asSqlString(row.scope_key),
        direction: row.direction === 'out' ? 'out' : 'in',
        senderId: asSqlString(row.sender_id),
        senderName: asSqlString(row.sender_name),
        text: asSqlString(row.text),
        ...(quoteText ? { quoteText } : {}),
        createdAt: Number(row.created_at ?? 0),
      }
    })
    return { ok: true, value: items }
  }

  /** Sync friends and groups from the connected OneBot v11 gateway into `qq_contacts_cache`. */
  async syncContacts(signal?: AbortSignal): Promise<RpcResult<QqContactSyncResult, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    signal?.throwIfAborted()
    const client = this.#deps.getClient()
    if (!client || client.status !== 'connected') {
      return { ok: false, code: 'UNAVAILABLE', message: 'QQ gateway is not connected.' }
    }
    try {
      const [friends, groups] = await Promise.all([
        client.getFriendList(signal),
        client.getGroupList(signal),
      ])
      signal?.throwIfAborted()
      const syncedAt = this.#now()
      const ownerQq = this.#deps.memory.getVerifiedOwnerQqId()
      this.#sql.writeTx((prepare) => {
        const upsert = prepare(
          `INSERT INTO qq_contacts_cache (scope_key, target_type, target_id, display_name, synced_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             target_type = excluded.target_type,
             target_id = excluded.target_id,
             display_name = CASE
               WHEN excluded.target_id = qq_contacts_cache.target_id
                 AND (TRIM(excluded.display_name) = ''
                   OR (TRIM(excluded.display_name) = excluded.target_id
                     AND TRIM(qq_contacts_cache.display_name) != ''
                     AND TRIM(qq_contacts_cache.display_name) != qq_contacts_cache.target_id))
                 THEN qq_contacts_cache.display_name
               ELSE excluded.display_name
             END,
             synced_at = excluded.synced_at`,
        )
        for (const friend of friends) {
          const scopeKey = ownerQq !== null && friend.userId === ownerQq
            ? 'owner_main'
            : `social_dm:qq:${friend.userId}`
          upsert.run(scopeKey, 'private', friend.userId, friend.displayName, syncedAt)
        }
        for (const group of groups) {
          upsert.run(`social_group:qq:${group.groupId}`, 'group', group.groupId, group.groupName, syncedAt)
        }
      }, 'qq')
      return {
        ok: true,
        value: {
          friendsCount: friends.length,
          groupsCount: groups.length,
          syncedAt,
          conversations: this.listConversations(),
        },
      }
    } catch (err) {
      signal?.throwIfAborted()
      const message = err instanceof Error ? err.message : String(err)
      this.#deps.log?.warn?.(`[avenlo-qq] syncContacts failed: ${message}`)
      return { ok: false, code: 'UNAVAILABLE', message }
    }
  }

  /** Send a manual or agent-initiated QQ message, validating target, trust, silent latch, and optional rate limit. */
  async sendManualMessage(input: {
    readonly targetType: 'private' | 'group'
    readonly targetId: string
    readonly text: string
    readonly enforceRateLimit?: boolean | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<RpcResult<QqManualSendReceipt, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    input.signal?.throwIfAborted()
    const fieldErrors: Record<string, string> = {}
    const rawTargetType: string = input.targetType
    if (rawTargetType !== 'private' && rawTargetType !== 'group') {
      fieldErrors.targetType = 'targetType must be "private" or "group".'
    }
    const targetId = typeof input.targetId === 'string' ? input.targetId.trim() : ''
    if (!targetId || !QQ_ID_RE.test(targetId)) {
      fieldErrors.targetId = 'Invalid QQ user or group identifier.'
    }
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (!text) {
      fieldErrors.text = 'Message text must not be empty.'
    } else if (text.length > MAX_MANUAL_TEXT_CHARS) {
      fieldErrors.text = `Message text must be at most ${MAX_MANUAL_TEXT_CHARS} characters.`
    }
    if (Object.keys(fieldErrors).length > 0) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'Invalid manual QQ message payload.', fieldErrors }
    }
    if (this.#deps.isSilent()) {
      return { ok: false, code: 'UNAVAILABLE', message: 'Panic silent is active; outbound QQ sends are blocked.' }
    }
    const client = this.#deps.getClient()
    if (!client || client.status !== 'connected') {
      return { ok: false, code: 'UNAVAILABLE', message: 'QQ gateway is not connected.' }
    }

    const scopeKey = this.resolveScopeKey(input.targetType, targetId)
    if (scopeKey !== 'owner_main' && this.#deps.memory.getScopeTrustStatus(scopeKey) === 'blocked') {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Target contact or group is blocked.',
        fieldErrors: { targetId: 'Contact or group is blocked.' },
      }
    }

    input.signal?.throwIfAborted()
    const sentAt = this.#now()
    if (input.enforceRateLimit) {
      const rate = this.#deps.rateLimiter.tryConsume(scopeKey, sentAt)
      if (!rate.allowed) {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          message: `Outbound QQ rate limit reached (${rate.reason}); retry in ${rate.retryAfterMs}ms.`,
        }
      }
    } else {
      const rate = this.#deps.rateLimiter.check(scopeKey, sentAt)
      if (!rate.allowed && rate.reason !== 'min_gap') {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          message: `Outbound QQ rate limit reached (${rate.reason}); retry in ${rate.retryAfterMs}ms.`,
        }
      }
      this.#deps.rateLimiter.record(scopeKey, sentAt)
    }

    try {
      input.signal?.throwIfAborted()
      const segments = buildOutboundMessageSegments(text)
      const data = await client.sendSegments({ targetType: input.targetType, targetId }, segments, input.signal)
      const messageId = extractMessageIdFromActionData(data, `local_${sentAt}`)
      this.recordMessage({
        scopeKey,
        direction: 'out',
        senderId: this.#deps.getBotQq().trim() || 'avenlo',
        senderName: this.#deps.getSelfName?.().trim() || 'Avenlo',
        text,
        createdAt: sentAt,
      })
      if (scopeKey.startsWith('social_dm:') || scopeKey.startsWith('social_group:')) {
        const cachedDisplayName = this.#sql.read((prepare) => {
          const row = prepare('SELECT display_name FROM qq_contacts_cache WHERE scope_key = ? LIMIT 1').get(scopeKey)
          return asSqlString(row?.display_name).trim()
        }, '')
        this.#deps.memory.upsertPeerProfile({
          scopeKey: scopeKey as `social_dm:qq:${string}` | `social_group:qq:${string}`,
          surface: input.targetType === 'group' ? 'group' : 'dm',
          externalId: input.targetType === 'group' ? asQqGroupId(targetId) : asQqUserId(targetId),
          nicknameOrTitle: cachedDisplayName || targetId,
          nowMs: sentAt,
        })
      }
      return { ok: true, value: { sent: true, scopeKey, messageId, sentAt } }
    } catch (err) {
      input.signal?.throwIfAborted()
      const message = err instanceof Error ? err.message : String(err)
      this.#deps.log?.warn?.(`[avenlo-qq] sendManualMessage failed: ${message}`)
      return { ok: false, code: 'UNAVAILABLE', message }
    }
  }

  /** Update contact/group trust status (`'known' | 'allowlisted' | 'blocked'`) in `im_identities`. */
  setContactTrust(input: {
    readonly scopeKey: string
    readonly trustStatus: QqContactTrustStatus
  }): RpcResult<{ scopeKey: string; trustStatus: QqContactTrustStatus }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'> {
    const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : ''
    if (!scopeKey || !isValidConversationScopeKey(scopeKey) || scopeKey === 'owner_main') {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid contact scopeKey (owner_main cannot be modified).',
        fieldErrors: { scopeKey: 'Must be social_dm:qq:<id> or social_group:qq:<id>.' },
      }
    }
    if (!VALID_TRUST_STATUSES.has(input.trustStatus)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid trustStatus.',
        fieldErrors: { trustStatus: 'Must be known, allowlisted, or blocked.' },
      }
    }
    try {
      const updated = this.#deps.memory.setScopeTrustStatus(scopeKey, input.trustStatus, this.#now())
      return { ok: true, value: updated }
    } catch (err) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** Send a one-click test nudge to the verified owner QQ DM with honest structured status readout. */
  async pushTestNudge(input?: {
    readonly text?: string | undefined
  }): Promise<RpcResult<QqTestPushReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>> {
    const sentAt = this.#now()
    const ownerQq = this.#deps.memory.getVerifiedOwnerQqId()
    const maskedTarget = ownerQq ? maskIdentifier(ownerQq) : ''
    if (this.#deps.isSilent()) {
      return {
        ok: true,
        value: { delivered: false, reason: 'silent_latch_active', targetQq: maskedTarget, sentAt },
      }
    }
    if (!ownerQq) {
      return {
        ok: true,
        value: { delivered: false, reason: 'missing_verified_owner', targetQq: '', sentAt },
      }
    }
    const client = this.#deps.getClient()
    if (!client || client.status !== 'connected') {
      return {
        ok: true,
        value: { delivered: false, reason: 'gateway_disconnected', targetQq: maskedTarget, sentAt },
      }
    }
    const ownerAddr = this.#deps.getOwnerAddress?.()?.trim() || ''
    const defaultNudge = ownerAddr
      ? `${ownerAddr}，测试推送来啦：Avenlo QQ 通道已联通 [旺柴]`
      : '测试推送：Avenlo QQ 通道已联通啦 [旺柴]'
    const text = sliceUtf16Safe(
      input?.text?.trim() || defaultNudge,
      MAX_MANUAL_TEXT_CHARS,
    )
    try {
      await client.sendPrivateMsg(ownerQq, buildOutboundMessageSegments(text))
      this.recordMessage({
        scopeKey: 'owner_main',
        direction: 'out',
        senderId: this.#deps.getBotQq().trim() || 'avenlo',
        senderName: this.#deps.getSelfName?.().trim() || 'Avenlo',
        text,
        createdAt: sentAt,
      })
      return {
        ok: true,
        value: { delivered: true, reason: 'delivered', targetQq: maskedTarget, sentAt },
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.#deps.log?.warn?.(`[avenlo-qq] pushTestNudge failed: ${msg}`)
      return {
        ok: true,
        value: { delivered: false, reason: `send_failed:${sliceUtf16Safe(msg, 80)}`, targetQq: maskedTarget, sentAt },
      }
    }
  }
}
