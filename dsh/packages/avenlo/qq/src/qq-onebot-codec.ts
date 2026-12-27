/**
 * OneBot v11 protocol codec: string `[CQ:...]` fallback parser, native QQ face mapping,
 * inbound message/poke normalization, outbound `[at:QQ]` + face compilation, and contact/msg decoders.
 *
 * @module packages/avenlo/qq/src/qq-onebot-codec.ts
 */

import { isRecord } from './qq-shared-utils.ts'
import {
  asQqGroupId,
  asQqUserId,
  asSqlString,
  QQ_ID_RE,
  sliceUtf16Safe,
  type InboundQqMessage,
  type InboundQqPokeEvent,
  type OneBotSegment,
} from './types.ts'

/** Bidirectional map of common QQ face tokens (`[旺柴]` etc.) to OneBot v11 numeric face IDs. */
export const QQ_FACE_NAME_TO_ID: Readonly<Record<string, string>> = {
  '[旺柴]': '319',
  '[狗头]': '277',
  '[微笑]': '14',
  '[捂脸]': '264',
  '[爱心]': '66',
  '[偷笑]': '20',
  '[哭笑]': '182',
  '[赞]': '76',
}

/** Reverse map from OneBot v11 numeric face ID to readable QQ face token. */
export const QQ_FACE_ID_TO_NAME: Readonly<Record<string, string>> = {
  '319': '[旺柴]',
  '277': '[狗头]',
  '14': '[微笑]',
  '264': '[捂脸]',
  '66': '[爱心]',
  '20': '[偷笑]',
  '182': '[哭笑]',
  '76': '[赞]',
}

/** Normalized OneBot v11 friend list entry returned by `get_friend_list`. */
export interface OneBotFriendEntry {
  readonly userId: string
  readonly nickname: string
  readonly remark: string
  readonly displayName: string
}

/** Normalized OneBot v11 group list entry returned by `get_group_list`. */
export interface OneBotGroupEntry {
  readonly groupId: string
  readonly groupName: string
  readonly memberCount: number
}

/** Normalized message payload returned by OneBot v11 `get_msg`. */
export interface OneBotFetchedMessage {
  readonly messageId: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly segments: readonly OneBotSegment[]
}

const CQ_TAG_RE = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\]]*)?)\]/gu
const OUTBOUND_TOKEN_RE = /(\[at:([1-9]\d{4,18}|[A-Za-z0-9_-]{6,64})\]|\[(?:旺柴|狗头|微笑|捂脸|爱心|偷笑|哭笑|赞)\])/gu

/** Unescape OneBot v11 CQ-code parameter entities (`&#91;`, `&#93;`, `&#44;`, `&amp;`). */
export function unescapeCqValue(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw
    .replaceAll('&#44;', ',')
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&amp;', '&')
}

/** Convert a QQ face ID to its readable `[标签]` token when known. */
export function formatQqFaceTag(faceId: string): string {
  const clean = faceId.trim()
  return QQ_FACE_ID_TO_NAME[clean] ?? ''
}

function normalizeArraySegment(raw: unknown): OneBotSegment | null {
  if (!isRecord(raw) || typeof raw.type !== 'string' || !isRecord(raw.data)) return null
  const data = raw.data
  switch (raw.type) {
    case 'text':
      return typeof data.text === 'string' ? { type: 'text', data: { text: data.text } } : null
    case 'at': {
      const qq = asSqlString(data.qq).trim()
      return qq ? { type: 'at', data: { qq } } : null
    }
    case 'reply': {
      const id = asSqlString(data.id).trim()
      if (!id) return null
      const qqRaw = data.qq !== undefined ? asSqlString(data.qq).trim() : undefined
      return { type: 'reply', data: { id, ...(qqRaw ? { qq: qqRaw } : {}) } }
    }
    case 'face': {
      const id = asSqlString(data.id).trim()
      return id ? { type: 'face', data: { id } } : null
    }
    case 'image': {
      const file = asSqlString(data.file).trim()
      const url = typeof data.url === 'string' ? data.url : undefined
      if (!file && !url) return null
      const subType = typeof data.sub_type === 'number'
        ? data.sub_type
        : (typeof data.sub_type === 'string' && /^\d+$/u.test(data.sub_type) ? Number(data.sub_type) : undefined)
      const pkgId = typeof data.emoji_package_id === 'number'
        ? data.emoji_package_id
        : (typeof data.emoji_package_id === 'string' && /^\d+$/u.test(data.emoji_package_id) ? Number(data.emoji_package_id) : undefined)
      return {
        type: 'image',
        data: {
          file: file || url || '',
          ...(url ? { url } : {}),
          ...(subType !== undefined ? { sub_type: subType } : {}),
          ...(typeof data.summary === 'string' ? { summary: data.summary } : {}),
          ...(typeof data.emoji_id === 'string' ? { emoji_id: data.emoji_id } : {}),
          ...(pkgId !== undefined ? { emoji_package_id: pkgId } : {}),
          ...(typeof data.key === 'string' ? { key: data.key } : {}),
        },
      }
    }
    case 'mface': {
      const pkgId = Number(data.emoji_package_id)
      const emojiId = asSqlString(data.emoji_id).trim()
      const key = asSqlString(data.key).trim()
      if (!Number.isFinite(pkgId) || !emojiId) return null
      return {
        type: 'mface',
        data: {
          emoji_package_id: pkgId,
          emoji_id: emojiId,
          key,
          summary: asSqlString(data.summary),
        },
      }
    }
    case 'record': {
      const file = asSqlString(data.file).trim()
      const url = typeof data.url === 'string' ? data.url : undefined
      const path = typeof data.path === 'string' ? data.path : undefined
      if (!file && !url && !path) return null
      return {
        type: 'record',
        data: {
          file: file || url || path || '',
          ...(url ? { url } : {}),
          ...(path ? { path } : {}),
        },
      }
    }
    case 'video': {
      const file = asSqlString(data.file).trim()
      const url = typeof data.url === 'string' ? data.url : undefined
      if (!file && !url) return null
      const fileSize = typeof data.file_size === 'number' || typeof data.file_size === 'string' ? data.file_size : undefined
      return {
        type: 'video',
        data: {
          file: file || url || '',
          ...(url ? { url } : {}),
          ...(fileSize !== undefined ? { file_size: fileSize } : {}),
        },
      }
    }
    case 'json': {
      const payload = typeof data.data === 'string' ? data.data : ''
      return payload ? { type: 'json', data: { data: payload } } : null
    }
    default:
      return null
  }
}

/**
 * Parse a string OneBot v11 `[CQ:...]` payload into normalized `OneBotSegment[]`.
 * Supports `at`, `reply`, `face`, `image`, `record`, `video`, `json`, and `mface` tags.
 * @param raw - Raw CQ-coded message string.
 * @returns Normalized OneBot segment array.
 */
export function parseCqMessage(raw: string): OneBotSegment[] {
  if (!raw) return []
  const segments: OneBotSegment[] = []
  let cursor = 0
  CQ_TAG_RE.lastIndex = 0
  for (let match = CQ_TAG_RE.exec(raw); match !== null; match = CQ_TAG_RE.exec(raw)) {
    if (match.index > cursor) {
      const plain = unescapeCqValue(raw.slice(cursor, match.index))
      if (plain.length > 0) segments.push({ type: 'text', data: { text: plain } })
    }
    const type = (match[1] ?? '').toLowerCase()
    const rawParams = match[2] ?? ''
    const params: Record<string, string> = {}
    if (rawParams.length > 1) {
      for (const pair of rawParams.slice(1).split(',')) {
        const eqIdx = pair.indexOf('=')
        if (eqIdx <= 0) continue
        const key = pair.slice(0, eqIdx).trim()
        const val = unescapeCqValue(pair.slice(eqIdx + 1))
        if (key) params[key] = val
      }
    }
    const seg = normalizeArraySegment({ type, data: params })
    if (seg) segments.push(seg)
    cursor = match.index + match[0].length
  }
  if (cursor < raw.length) {
    const tail = unescapeCqValue(raw.slice(cursor))
    if (tail.length > 0) segments.push({ type: 'text', data: { text: tail } })
  }
  return segments
}

/** Normalize either an OneBot segment array or a string `[CQ:...]` message payload into `OneBotSegment[]`. */
export function normalizeOneBotSegments(message: unknown, rawFallback = ''): OneBotSegment[] {
  if (Array.isArray(message)) {
    const out: OneBotSegment[] = []
    for (const item of message) {
      const seg = normalizeArraySegment(item)
      if (seg) out.push(seg)
    }
    if (out.length > 0) return out
  } else if (typeof message === 'string' && message.length > 0) {
    return parseCqMessage(message)
  }
  return rawFallback ? parseCqMessage(rawFallback) : []
}

/** Render a segment array into human-readable text, converting common QQ `face` segments to `[旺柴]` tokens. */
export function renderSegmentsToText(segments: readonly OneBotSegment[]): string {
  if (segments.length === 0) return ''
  if (segments.length === 1) {
    const first = segments[0]
    if (first?.type === 'text') return first.data.text.trim()
    if (first?.type === 'face') return formatQqFaceTag(first.data.id)
    return ''
  }
  const parts: string[] = []
  for (const seg of segments) {
    if (seg.type === 'text') {
      parts.push(seg.data.text)
    } else if (seg.type === 'face') {
      const tag = formatQqFaceTag(seg.data.id)
      if (tag) parts.push(tag)
    }
  }
  return parts.join('').trim()
}

/** Extract the first quoted `reply` message ID from an inbound message, if present. */
export function extractReplyMessageId(msg: InboundQqMessage): string | null {
  for (const seg of msg.segments) {
    if (seg.type === 'reply' && seg.data.id.trim().length > 0) {
      return seg.data.id.trim()
    }
  }
  return null
}

/**
 * Normalize a raw OneBot v11 JSON message frame into an `InboundQqMessage`, supporting both
 * array segments and `[CQ:...]` string frames while translating common `face` IDs to `[旺柴]` etc.
 * @param raw - Parsed OneBot v11 JSON payload.
 * @param selfQqId - Bot's own QQ identifier.
 * @param nowMs - Local receipt timestamp in milliseconds.
 * @returns Normalized message or `null` when ignored.
 */
export function normalizeOneBotMessageEvent(
  raw: Record<string, unknown>,
  selfQqId: string,
  nowMs = Date.now(),
): InboundQqMessage | null {
  if (raw.post_type !== 'message' || (raw.message_type !== 'private' && raw.message_type !== 'group')) return null
  const uid = asSqlString(raw.user_id).trim()
  if (!uid || uid === selfQqId) return null
  const isGroup = raw.message_type === 'group'
  const fallbackRaw = typeof raw.raw_message === 'string' ? raw.raw_message : ''
  const segs = normalizeOneBotSegments(raw.message, fallbackRaw)
  const sender = isRecord(raw.sender) ? raw.sender : {}
  const senderCard = typeof sender.card === 'string' ? sender.card.trim() : ''
  const senderNick = typeof sender.nickname === 'string' ? sender.nickname.trim() : ''

  let isMentionBot = false
  let hasReplySeg = false
  let replyTargetsBot = false
  for (const seg of segs) {
    if (seg.type === 'at' && asSqlString(seg.data.qq) === selfQqId) isMentionBot = true
    else if (seg.type === 'reply') {
      hasReplySeg = true
      if (seg.data.qq !== undefined && asSqlString(seg.data.qq) === selfQqId) replyTargetsBot = true
    }
  }
  const isReplyToBot = isGroup ? (replyTargetsBot || (hasReplySeg && isMentionBot)) : hasReplySeg
  const gid = asSqlString(raw.group_id).trim()
  const renderedText = renderSegmentsToText(segs)
  const plainFallback = fallbackRaw.includes('[CQ:') ? renderedText : fallbackRaw.trim()
  return {
    messageId: asSqlString(raw.message_id, `${nowMs}`),
    senderId: asQqUserId(uid),
    senderNickname: senderCard || senderNick || uid,
    surface: isGroup ? 'qq_group' : 'qq_dm',
    ...(isGroup && gid ? { groupId: asQqGroupId(gid) } : {}),
    text: (renderedText || plainFallback).trim(),
    isMentionBot,
    isReplyToBot,
    receivedAtMs: nowMs,
    segments: segs,
  }
}

/**
 * Normalize an OneBot v11 poke notice (`post_type === 'notice' && notice_type === 'notify' && sub_type === 'poke'`).
 * @param raw - Parsed OneBot v11 JSON payload.
 * @param selfQqId - Bot's own QQ identifier (self-sent pokes are ignored).
 * @param nowMs - Local receipt timestamp in milliseconds.
 * @returns Normalized poke event or `null`.
 */
export function normalizeOneBotPokeEvent(
  raw: Record<string, unknown>,
  selfQqId: string,
  nowMs = Date.now(),
): InboundQqPokeEvent | null {
  if (raw.post_type !== 'notice' || raw.notice_type !== 'notify' || raw.sub_type !== 'poke') return null
  const senderRaw = asSqlString(raw.user_id || raw.sender_id).trim()
  const targetRaw = asSqlString(raw.target_id).trim()
  if (!senderRaw || !targetRaw || senderRaw === selfQqId) return null
  const groupRaw = asSqlString(raw.group_id).trim()
  if (!QQ_ID_RE.test(senderRaw) || !QQ_ID_RE.test(targetRaw)) return null
  if (groupRaw && !QQ_ID_RE.test(groupRaw)) return null
  return {
    surface: groupRaw ? 'qq_group' : 'qq_dm',
    senderId: asQqUserId(senderRaw),
    targetId: asQqUserId(targetRaw),
    ...(groupRaw ? { groupId: asQqGroupId(groupRaw) } : {}),
    receivedAtMs: nowMs,
  }
}

/**
 * Compile outbound reply text into OneBot v11 segments, translating validated `[at:QQ]` tags
 * into `at` segments and `[旺柴]`/`[狗头]`/etc. tags into native QQ `face` segments.
 * @param text - Outbound bubble text.
 * @param opts - Optional allowlist of group speaker QQ IDs permitted for `[at:QQ]`.
 * @returns Non-empty OneBot segment array suitable for `send_private_msg` / `send_group_msg`.
 */
export function buildOutboundMessageSegments(
  text: string,
  opts?: { readonly allowedAtQqIds?: ReadonlySet<string> | undefined },
): Array<Record<string, unknown>> {
  const segments: Array<Record<string, unknown>> = []
  const pushText = (chunk: string): void => {
    if (!chunk) return
    const prev = segments[segments.length - 1]
    if (prev && prev.type === 'text' && isRecord(prev.data) && typeof prev.data.text === 'string') {
      prev.data.text += chunk
    } else {
      segments.push({ type: 'text', data: { text: chunk } })
    }
  }

  let cursor = 0
  OUTBOUND_TOKEN_RE.lastIndex = 0
  for (let match = OUTBOUND_TOKEN_RE.exec(text); match !== null; match = OUTBOUND_TOKEN_RE.exec(text)) {
    if (match.index > cursor) pushText(text.slice(cursor, match.index))
    const token = match[1] ?? ''
    const atQq = match[2]
    if (atQq !== undefined) {
      const permitted = opts?.allowedAtQqIds !== undefined
        ? opts.allowedAtQqIds.has(atQq)
        : false
      if (permitted && QQ_ID_RE.test(atQq)) {
        segments.push({ type: 'at', data: { qq: atQq } })
      }
    } else {
      const faceId = QQ_FACE_NAME_TO_ID[token]
      if (faceId) {
        segments.push({ type: 'face', data: { id: faceId } })
      } else {
        pushText(token)
      }
    }
    cursor = match.index + token.length
  }
  if (cursor < text.length) pushText(text.slice(cursor))
  if (segments.length === 0 && text.trim().length > 0) {
    segments.push({ type: 'text', data: { text: text.trim() } })
  }
  return segments
}

/** Decode OneBot `get_friend_list` payload into normalized friend entries. */
export function parseOneBotFriendList(raw: unknown): OneBotFriendEntry[] {
  if (!Array.isArray(raw)) return []
  const out: OneBotFriendEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const userId = asSqlString(item.user_id).trim()
    if (!userId || !QQ_ID_RE.test(userId) || seen.has(userId)) continue
    seen.add(userId)
    const remark = sliceUtf16Safe(asSqlString(item.remark).trim(), 48)
    const nickname = sliceUtf16Safe(asSqlString(item.nickname).trim(), 48)
    out.push({
      userId,
      nickname,
      remark,
      displayName: remark || nickname || userId,
    })
  }
  return out
}

/** Decode OneBot `get_group_list` payload into normalized group entries. */
export function parseOneBotGroupList(raw: unknown): OneBotGroupEntry[] {
  if (!Array.isArray(raw)) return []
  const out: OneBotGroupEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const groupId = asSqlString(item.group_id).trim()
    if (!groupId || !QQ_ID_RE.test(groupId) || seen.has(groupId)) continue
    seen.add(groupId)
    const groupName = sliceUtf16Safe(asSqlString(item.group_name).trim(), 48) || groupId
    const memberCount = Math.max(0, Math.trunc(Number(item.member_count ?? 0) || 0))
    out.push({ groupId, groupName, memberCount })
  }
  return out
}

/** Decode OneBot `get_msg` response into a normalized message summary with decoded face/text content. */
export function parseOneBotGetMsgResult(raw: unknown): OneBotFetchedMessage | null {
  if (!isRecord(raw)) return null
  const messageId = asSqlString(raw.message_id).trim()
  const sender = isRecord(raw.sender) ? raw.sender : {}
  const senderId = asSqlString(raw.user_id || sender.user_id).trim()
  const senderName = sliceUtf16Safe(
    asSqlString(sender.card).trim() || asSqlString(sender.nickname).trim() || senderId || 'unknown',
    48,
  )
  const rawFallback = typeof raw.raw_message === 'string' ? raw.raw_message : ''
  const segments = normalizeOneBotSegments(raw.message, rawFallback)
  const rendered = renderSegmentsToText(segments)
  const text = sliceUtf16Safe(
    rendered || (rawFallback.includes('[CQ:') ? '' : rawFallback.trim()),
    320,
  )
  if (!messageId && !text) return null
  return { messageId, senderId, senderName, text, segments }
}
