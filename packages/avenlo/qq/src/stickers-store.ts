// Adapted from dsh-aurabot-qq/src/features/stickers.js (MIT); fixes #500 (16 MiB cap) and #420 (add_custom_face base64://).
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { WINDOWS_DEVICE_PREFIX_RE } from './qq-shared-utils.ts'
import { asSqlString, resolveSqlRunner, sliceUtf16Safe, type AvenloSqlSource, type SqlPrepareFn, type SqlRunner } from './types.ts'

/** Tag literal locking a sticker out of random selection (`pickForReply`). */
export const NEVER_RANDOM = '不随机'
/** Unified 16 MiB sticker byte ceiling (fixing dsh-aurabot-qq#500). */
export const MAX_STICKER_BYTES = 16 * 1024 * 1024
/** Maximum decoded byte size accepted by manual UI sticker upload (8 MiB). */
export const MAX_STICKER_UPLOAD_BYTES = 8 * 1024 * 1024
/** Maximum decoded byte size eligible for inline `previewDataUrl` thumbnails (2 MiB). */
export const MAX_STICKER_PREVIEW_BYTES = 2 * 1024 * 1024
/** Maximum auto-harvested stickers admitted per rolling 1-hour window. */
export const MAX_HARVEST_PER_HOUR = 12

/** Origin classification of a stored QQ sticker (`manual` and `mall` are eviction-protected). */
export type StickerSourceKind = 'harvested' | 'manual' | 'mall'

/** Privacy visibility partition for stored stickers (`private_scope` restricts replay to the originating scope). */
export type StickerVisibility = 'private_scope' | 'shared'

/** Native QQ mall `mface` 4-field descriptor. */
export interface MfaceDescriptor {
  readonly emoji_id: string
  readonly emoji_package_id: number
  readonly key: string
  readonly summary: string
}

/** Persisted row shape in the `qq_stickers` SQLite table. */
export interface StickerRow {
  readonly id: number
  readonly sha256: string
  readonly mime_type: string
  readonly width: number
  readonly height: number
  readonly byte_size: number
  readonly is_animated: number
  readonly source_kind: StickerSourceKind
  readonly no_random: number
  readonly caption: string
  readonly tags_json: string
  readonly mface_json: string | null
  readonly blob_rel_path: string | null
  readonly scope_key: string
  readonly visibility: StickerVisibility
  readonly extra_scope_keys?: readonly string[] | undefined
  readonly use_count: number
  readonly created_at_ms: number
  readonly last_used_at_ms: number
}

/** Detected image format and dimension metadata from magic bytes. */
export interface DetectedStickerFormat {
  readonly mimeType: 'image/png' | 'image/gif' | 'image/webp' | 'image/jpeg'
  readonly isAnimated: boolean
  readonly frameCount: number
  readonly width: number | undefined
  readonly height: number | undefined
}

/** Outbound OneBot v11 sticker segment (`mface` or borderless `sub_type: 1` `image`). */
export type OutboundOneBotStickerSegment =
  | { readonly type: 'mface'; readonly data: MfaceDescriptor }
  | { readonly type: 'image'; readonly data: { readonly file: string; readonly sub_type: 1 } }

/** SQLite DDL for the `qq_stickers` vault table and per-scope harvest membership table. */
export const STICKERS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS qq_stickers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sha256 TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL, byte_size INTEGER NOT NULL,
  is_animated INTEGER NOT NULL DEFAULT 0 CHECK (is_animated IN (0, 1)),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('harvested', 'manual', 'mall')),
  no_random INTEGER NOT NULL DEFAULT 0 CHECK (no_random IN (0, 1)),
  caption TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
  mface_json TEXT, blob_rel_path TEXT,
  scope_key TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'private_scope' CHECK (visibility IN ('private_scope', 'shared')),
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL, last_used_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS qq_sticker_scopes (
  sticker_id INTEGER NOT NULL,
  scope_key TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (sticker_id, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_qq_sticker_scopes_key ON qq_sticker_scopes (scope_key, sticker_id);`.trim()

const SAFE_BLOB_FILENAME_RE = /^[0-9a-f]{64}\.(?:png|gif|webp|jpg)$/u

const INJECTION_RE = new RegExp(
  [
    '\\b(?:ignore\\s+(?:all\\s+)?previous\\s+instructions?',
    '|disregard\\s+above|system\\s*:|assistant\\s*:|user\\s*:|developer\\s*:|jailbreak)\\b',
    '|<\\|[^|]*\\|>',
    '|忽略(?:所有|上述|之前)规则',
  ].join(''),
  'giu',
)

const isEnoent = (err: unknown): boolean => err instanceof Error && 'code' in err && err.code === 'ENOENT'

const isRasterPreviewMime = (mime: string): boolean => (
  mime === 'image/png' || mime === 'image/gif' || mime === 'image/webp' || mime === 'image/jpeg'
)

const DEFAULT_PREVIEW_READ_CONCURRENCY = 8

function mimeToExt(mimeType: DetectedStickerFormat['mimeType']): '.png' | '.gif' | '.webp' | '.jpg' {
  switch (mimeType) {
    case 'image/gif': return '.gif'
    case 'image/webp': return '.webp'
    case 'image/jpeg': return '.jpg'
    default: return '.png'
  }
}

/** Resolve a content-addressed sticker blob filename strictly contained inside `blobDir`. */
export function resolveContainedStickerBlobPath(blobDir: string, relPath: string): string | null {
  const cleanDir = blobDir.trim()
  const cleanRel = relPath.trim()
  if (!cleanDir || !cleanRel || /[\x00-\x1f\x7f]/u.test(cleanDir) || WINDOWS_DEVICE_PREFIX_RE.test(cleanDir)) return null
  if (!SAFE_BLOB_FILENAME_RE.test(cleanRel)) return null
  const root = resolve(cleanDir)
  const full = resolve(root, cleanRel)
  return full === join(root, cleanRel) && full.startsWith(`${root}${sep}`) ? full : null
}

function mapStickerRow(r: Record<string, unknown> | undefined, extraScopes?: readonly string[]): StickerRow | null {
  if (!r || typeof r.sha256 !== 'string') return null
  const sk: StickerSourceKind = r.source_kind === 'manual' ? 'manual' : r.source_kind === 'mall' ? 'mall' : 'harvested'
  const vis: StickerVisibility = r.visibility === 'shared' ? 'shared' : 'private_scope'
  return {
    id: Number(r.id ?? 0),
    sha256: r.sha256,
    mime_type: asSqlString(r.mime_type, 'image/png'),
    width: Number(r.width ?? 256),
    height: Number(r.height ?? 256),
    byte_size: Number(r.byte_size ?? 0),
    is_animated: Number(r.is_animated ?? 0) === 1 ? 1 : 0,
    source_kind: sk,
    no_random: Number(r.no_random ?? 0) === 1 ? 1 : 0,
    caption: asSqlString(r.caption, ''),
    tags_json: asSqlString(r.tags_json, '[]'),
    mface_json: typeof r.mface_json === 'string' ? r.mface_json : null,
    blob_rel_path: typeof r.blob_rel_path === 'string' ? r.blob_rel_path : null,
    scope_key: asSqlString(r.scope_key, ''),
    visibility: vis,
    ...(extraScopes && extraScopes.length > 0 ? { extra_scope_keys: extraScopes } : {}),
    use_count: Number(r.use_count ?? 0),
    created_at_ms: Number(r.created_at_ms ?? 0),
    last_used_at_ms: Number(r.last_used_at_ms ?? 0),
  }
}

/** Check whether a sticker row may be selected and sent in `scopeKey` without leaking across private chats. */
export function isStickerVisibleInScope(
  row: Pick<StickerRow, 'visibility' | 'scope_key' | 'extra_scope_keys'>,
  scopeKey?: string,
): boolean {
  if (row.visibility === 'shared') return true
  const target = scopeKey?.trim() ?? ''
  if (!target) return false
  if (row.scope_key === 'owner_main' && target !== 'owner_main') return false
  if (row.scope_key !== '' && row.scope_key === target) return true
  return row.extra_scope_keys?.includes(target) === true
}

/** Return `true` when a private sticker is exclusively archived under a previous owner epoch. */
export function isArchivedOwnerPrivateSticker(
  row: Pick<StickerRow, 'visibility' | 'scope_key' | 'extra_scope_keys'>,
): boolean {
  if (row.visibility === 'shared') return false
  const scopes = [
    ...(row.scope_key ? [row.scope_key] : []),
    ...(row.extra_scope_keys ?? []),
  ]
  return scopes.length > 0 && scopes.every(sk => sk.startsWith('archived_owner:'))
}

/**
 * Remap `owner_main` entries in `qq_stickers` and `qq_sticker_scopes` to `archived_owner:qq:<prevOwner>:e<epoch>`
 * inside an active SQLite write transaction so a newly bound owner cannot access prior owner private stickers.
 */
export function archiveOwnerMainStickersInTx(
  prepare: SqlPrepareFn,
  prevOwnerQqId: string | null,
  prevEpoch: number,
): number {
  const tables = new Set(
    prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('qq_stickers', 'qq_sticker_scopes')")
      .all()
      .map(r => asSqlString(r.name)),
  )
  if (!tables.has('qq_stickers') && !tables.has('qq_sticker_scopes')) return 0
  const ownerTag = (prevOwnerQqId ?? '').trim() || 'unbound'
  const epochTag = Number.isSafeInteger(prevEpoch) && prevEpoch >= 0 ? prevEpoch : 0
  const archivedScope = `archived_owner:qq:${ownerTag}:e${epochTag}`
  let changes = 0
  if (tables.has('qq_stickers')) {
    const cols = new Set(prepare('PRAGMA table_info(qq_stickers)').all().map(r => asSqlString(r.name)))
    if (cols.has('scope_key')) {
      changes += Number(
        prepare("UPDATE qq_stickers SET scope_key = ? WHERE scope_key = 'owner_main'").run(archivedScope).changes,
      )
    }
  }
  if (tables.has('qq_sticker_scopes')) {
    prepare(
      `INSERT OR IGNORE INTO qq_sticker_scopes (sticker_id, scope_key, created_at_ms)
       SELECT sticker_id, ?, created_at_ms FROM qq_sticker_scopes WHERE scope_key = 'owner_main'`,
    ).run(archivedScope)
    changes += Number(
      prepare("DELETE FROM qq_sticker_scopes WHERE scope_key = 'owner_main'").run().changes,
    )
  }
  return changes
}

/** Format a human-readable error message when a sticker exceeds `MAX_STICKER_BYTES` (16.00 MB). */
export function formatStickerSizeError(byteSize: number): string {
  return `Sticker too large: ${(byteSize / 1048576).toFixed(2)} MB / ${(MAX_STICKER_BYTES / 1048576).toFixed(2)} MB`
}

/** Assert that a sticker payload is positive and within `MAX_STICKER_BYTES` (16 MiB). */
export function assertStickerByteLimit(byteSize: number): void {
  if (!Number.isFinite(byteSize) || byteSize <= 0) throw new Error('Sticker byte size must be positive')
  if (byteSize > MAX_STICKER_BYTES) throw new Error(formatStickerSizeError(byteSize))
}

/** Validate that harvested sticker dimensions fall within `[0.25, 4.0]` aspect ratio bounds. */
export function isValidStickerAspectRatio(width: number, height: number): boolean {
  return width > 0 && height > 0 && width / height >= 0.25 && width / height <= 4.0
}

/** Check whether automatic harvesting is within `MAX_HARVEST_PER_HOUR` over the trailing hour. */
export function canHarvestWithinHourlyCap(recentHarvestMs: readonly number[], nowMs: number): boolean {
  const cutoff = nowMs - 3_600_000
  return recentHarvestMs.filter(ts => ts > cutoff && ts <= nowMs).length < MAX_HARVEST_PER_HOUR
}

/** Sniff PNG/APNG, GIF, WebP, or JPEG magic bytes, animation flags, and pixel dimensions with bounds checks. */
export function detectStickerFormat(raw: Uint8Array): DetectedStickerFormat | null {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    let isAnimated = false
    for (let off = 8; off + 12 <= buf.length;) {
      const len = buf.readUInt32BE(off); const kind = buf.toString('ascii', off + 4, off + 8)
      if (kind === 'acTL') { isAnimated = true; break }
      if (kind === 'IEND' || len > buf.length - off - 12) break
      off += 12 + len
    }
    return {
      mimeType: 'image/png', isAnimated, frameCount: isAnimated ? 2 : 1,
      width: buf.length >= 24 ? buf.readUInt32BE(16) : undefined, height: buf.length >= 24 ? buf.readUInt32BE(20) : undefined,
    }
  }
  if (buf.length >= 10 && /^GIF8[79]a$/u.test(buf.toString('ascii', 0, 6))) {
    const width = buf.readUInt16LE(6)
    const height = buf.readUInt16LE(8)
    let gce = 0
    let frames = 0
    if (buf.length >= 13) {
      let off = 13
      const gctFlag = buf[10] ?? 0
      if ((gctFlag & 0x80) !== 0) off += 3 * (1 << ((gctFlag & 0x07) + 1))
      const skipSubBlocks = (pos: number): number => {
        let cur = pos
        while (cur < buf.length) {
          const sz = buf[cur] ?? 0
          cur += 1
          if (sz === 0) return cur
          if (cur + sz > buf.length) return buf.length
          cur += sz
        }
        return buf.length
      }
      while (off < buf.length) {
        const intro = buf[off]
        if (intro === 0x3b) break
        if (intro === 0x21 && off + 2 < buf.length) {
          if (buf[off + 1] === 0xf9) gce += 1
          off = skipSubBlocks(off + 2)
        } else if (intro === 0x2c && off + 10 <= buf.length) {
          frames += 1
          const lctFlag = buf[off + 9] ?? 0
          off += 10
          if ((lctFlag & 0x80) !== 0) off += 3 * (1 << ((lctFlag & 0x07) + 1))
          if (off >= buf.length) break
          off = skipSubBlocks(off + 1)
        } else {
          break
        }
      }
    }
    const frameCount = Math.max(1, frames, gce)
    return { mimeType: 'image/gif', isAnimated: frameCount >= 2, frameCount, width, height }
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    let isAnimated = false
    let width: number | undefined
    let height: number | undefined
    for (let off = 12; off + 8 <= buf.length;) {
      const id = buf.toString('ascii', off, off + 4)
      const sz = buf.readUInt32LE(off + 4)
      if (id === 'VP8X' && off + 18 <= buf.length) {
        if (((buf[off + 8] ?? 0) & 0x02) !== 0) isAnimated = true
        width = buf.readUIntLE(off + 12, 3) + 1
        height = buf.readUIntLE(off + 15, 3) + 1
      } else if (
        id === 'VP8 '
        && width === undefined
        && off + 18 <= buf.length
        && buf[off + 11] === 0x9d
        && buf[off + 12] === 0x01
        && buf[off + 13] === 0x2a
      ) {
        width = buf.readUInt16LE(off + 14) & 0x3fff
        height = buf.readUInt16LE(off + 16) & 0x3fff
      } else if (id === 'VP8L' && width === undefined && off + 13 <= buf.length && buf[off + 8] === 0x2f) {
        const bits = buf.readUInt32LE(off + 9)
        width = (bits & 0x3fff) + 1
        height = ((bits >>> 14) & 0x3fff) + 1
      } else if (id === 'ANIM' || id === 'ANMF') {
        isAnimated = true
      }
      if (sz > buf.length - off - 8) break
      off += 8 + sz + (sz & 1)
    }
    return { mimeType: 'image/webp', isAnimated, frameCount: isAnimated ? 2 : 1, width, height }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width: number | undefined; let height: number | undefined
    for (let off = 2; off + 9 <= buf.length;) {
      if (buf[off] !== 0xff) { off += 1; continue }
      const marker = buf[off + 1] ?? 0
      if (marker === 0xff) { off += 1; continue }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
      const segLen = buf.readUInt16BE(off + 2)
      if (segLen < 2 || off + 2 + segLen > buf.length) break
      if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && segLen >= 7) {
        height = buf.readUInt16BE(off + 5); width = buf.readUInt16BE(off + 7); break
      }
      off += 2 + segLen
    }
    return { mimeType: 'image/jpeg', isAnimated: false, frameCount: 1, width, height }
  }
  return null
}

const stripClean = (s: string): string => s.replace(/<[^>]*>/gu, ' ').replace(/[\x00-\x1f\x7f]/gu, ' ')

/** Strip HTML tags, control bytes, and prompt-injection patterns from a sticker caption (capped at 48 UTF-16 units). */
export function sanitizeStickerCaption(raw: string): string {
  return sliceUtf16Safe(stripClean(raw).replace(INJECTION_RE, ' ').replace(/\s+/gu, ' ').trim(), 48)
}

/** Normalize up to 6 unique sticker tags and detect the `不随机` lock tag. */
export function sanitizeStickerTags(rawTags: readonly string[]): { tags: string[]; noRandom: boolean } {
  const tags: string[] = []; let noRandom = false
  for (const raw of rawTags) {
    const t = sliceUtf16Safe(stripClean(raw).replace(/\s+/gu, ' ').trim(), 16)
    if (!t || tags.includes(t)) continue
    if (t === NEVER_RANDOM) noRandom = true
    tags.push(t)
    if (tags.length >= 6) break
  }
  return { tags, noRandom }
}

/** Parse a persisted `tags_json` column safely into a string array (empty on malformed JSON). */
export function parseStickerTagsJson(tagsJson: string): string[] {
  try {
    const p: unknown = JSON.parse(tagsJson)
    return Array.isArray(p) ? p.filter((t): t is string => typeof t === 'string') : []
  } catch (err) {
    if (err instanceof SyntaxError) return []
    throw err
  }
}

/** Rank stored stickers by tag and caption relevance to `query`. */
export function matchSticker(rows: readonly StickerRow[], query: string): StickerRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  return rows
    .map((row) => {
      const tags = parseStickerTagsJson(row.tags_json).map(t => t.toLowerCase())
      const score = (tags.includes(q) ? 10 : tags.some(t => t.includes(q)) ? 6 : 0) + (row.caption.toLowerCase().includes(q) ? 4 : 0)
      return { row, score }
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || b.row.use_count - a.row.use_count || a.row.id - b.row.id)
    .map(x => x.row)
}

/** Pick an eligible sticker for an outbound reply, enforcing scope visibility and `no_random` locks. */
export function pickForReply(
  rows: readonly StickerRow[],
  opts: {
    readonly query?: string | undefined
    readonly scopeKey?: string | undefined
    readonly seed?: number | undefined
  } = {},
): StickerRow | null {
  const eligible = rows.filter(
    r => isStickerVisibleInScope(r, opts.scopeKey)
      && r.no_random === 0
      && !parseStickerTagsJson(r.tags_json).includes(NEVER_RANDOM),
  )
  if (!eligible.length) return null
  const pool = opts.query ? matchSticker(eligible, opts.query) : []
  const cands = pool.length ? pool : eligible
  let unit = Math.random()
  if (opts.seed !== undefined) {
    let x = (opts.seed >>> 0) || 1
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    unit = (x >>> 0) / 0x100000000
  }
  return cands[Math.floor(unit * cands.length) % cands.length] ?? null
}

/** Render a stored sticker as a native 4-field `mface` segment or borderless `sub_type: 1` `image` segment. */
export function toOutboundOneBotSticker(sticker: Pick<StickerRow, 'mface_json'>, base64Data?: string): OutboundOneBotStickerSegment {
  if (sticker.mface_json) {
    try {
      const m: unknown = JSON.parse(sticker.mface_json)
      if (
        typeof m === 'object' && m !== null && 'emoji_id' in m && 'emoji_package_id' in m && 'key' in m && 'summary' in m
        && typeof m.emoji_id === 'string' && m.emoji_id && typeof m.emoji_package_id === 'number'
        && typeof m.key === 'string' && m.key && typeof m.summary === 'string'
      ) {
        return { type: 'mface', data: { emoji_id: m.emoji_id, emoji_package_id: m.emoji_package_id, key: m.key, summary: m.summary } }
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
  }
  if (!base64Data) throw new Error('base64Data required for non-mface sticker')
  const file = base64Data.startsWith('base64://') ? base64Data : `base64://${base64Data}`
  return { type: 'image', data: { file, sub_type: 1 } }
}

/** Build a NapCat `add_custom_face` payload using `base64://` transport (fixing dsh-aurabot-qq#420). */
export function buildAddCustomFacePayload(
  base64Data: string,
  opts: { readonly summary?: string | undefined } = {},
): { file: string; summary?: string } {
  const file = base64Data.startsWith('base64://') ? base64Data : `base64://${base64Data}`
  return opts.summary ? { file, summary: sanitizeStickerCaption(opts.summary) } : { file }
}

/** Input payload for admitting a sticker into `QqStickerVault`. */
export interface StickerAdmitInput {
  readonly bytes: Uint8Array
  readonly sourceKind: StickerSourceKind
  readonly caption: string
  readonly tags: readonly string[]
  readonly noRandom?: boolean | undefined
  readonly scopeKey?: string | undefined
  readonly visibility?: StickerVisibility | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly mface?: MfaceDescriptor | undefined
  readonly blobRelPath?: string | undefined
  readonly nowMs?: number | undefined
}

const KEEP_OWNER_MAIN = "qq_stickers.scope_key = 'owner_main' AND excluded.scope_key != 'owner_main' AND NOT (excluded.source_kind = 'manual' AND excluded.scope_key = '')"
const ARCHIVED_PRIV = "qq_stickers.scope_key LIKE 'archived_owner:%' AND qq_stickers.visibility = 'private_scope'"
const ADMIT_UPSERT_SQL = `INSERT INTO qq_stickers (
  sha256, mime_type, width, height, byte_size, is_animated, source_kind,
  no_random, caption, tags_json, mface_json, blob_rel_path, scope_key, visibility,
  use_count, created_at_ms, last_used_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
ON CONFLICT(sha256) DO UPDATE SET
  caption = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.caption WHEN ${ARCHIVED_PRIV} THEN excluded.caption
    WHEN qq_stickers.source_kind = 'manual' AND excluded.source_kind = 'harvested' AND qq_stickers.caption != '' THEN qq_stickers.caption
    WHEN excluded.caption != '' THEN excluded.caption ELSE qq_stickers.caption END,
  tags_json = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.tags_json WHEN ${ARCHIVED_PRIV} THEN excluded.tags_json
    WHEN qq_stickers.source_kind = 'manual' AND excluded.source_kind = 'harvested' AND qq_stickers.tags_json != '[]' THEN qq_stickers.tags_json
    WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE qq_stickers.tags_json END,
  source_kind = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.source_kind WHEN excluded.source_kind = 'manual' THEN 'manual' ELSE qq_stickers.source_kind END,
  no_random = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.no_random WHEN ${ARCHIVED_PRIV} THEN excluded.no_random ELSE MAX(qq_stickers.no_random, excluded.no_random) END,
  blob_rel_path = COALESCE(qq_stickers.blob_rel_path, excluded.blob_rel_path),
  scope_key = CASE WHEN qq_stickers.scope_key = '' OR qq_stickers.scope_key LIKE 'archived_owner:%' THEN excluded.scope_key ELSE qq_stickers.scope_key END,
  visibility = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.visibility WHEN ${ARCHIVED_PRIV} THEN excluded.visibility
    WHEN excluded.visibility = 'shared' THEN 'shared' ELSE qq_stickers.visibility END,
  last_used_at_ms = CASE WHEN ${KEEP_OWNER_MAIN} THEN qq_stickers.last_used_at_ms ELSE excluded.last_used_at_ms END`

function prepareStickerAdmission(input: StickerAdmitInput) {
  assertStickerByteLimit(input.bytes.byteLength)
  const fmt = detectStickerFormat(input.bytes)
  if (!fmt) throw new Error('Unsupported sticker magic bytes')
  const w = input.width ?? fmt.width ?? 256
  const h = input.height ?? fmt.height ?? 256
  if (input.sourceKind === 'harvested' && !isValidStickerAspectRatio(w, h)) {
    throw new Error(`Sticker aspect ratio out of bounds: ${String(w)}x${String(h)}`)
  }
  const sha256 = createHash('sha256').update(input.bytes).digest('hex')
  const sanitizedCaption = sanitizeStickerCaption(input.caption)
  const { tags, noRandom: tagNoRandom } = sanitizeStickerTags(input.tags)
  const defaultVisibility: StickerVisibility = input.sourceKind === 'harvested' ? 'private_scope' : 'shared'
  return {
    fmt, w, h, byteSize: input.bytes.byteLength, sha256, sanitizedCaption, tags,
    noRandom: input.noRandom === true || tagNoRandom,
    now: input.nowMs ?? Date.now(),
    scopeKey: (input.scopeKey ?? '').trim(),
    visibility: input.visibility ?? defaultVisibility,
    sourceKind: input.sourceKind,
    mface: input.mface,
  }
}

/** Construction options for `QqStickerVault`. */
export interface QqStickerVaultOptions { readonly blobDir?: string | undefined }

/** SQLite-backed QQ sticker vault with SHA-256 deduplication, scope isolation, durable disk blobs, and manual pin protection. */
export class QqStickerVault {
  readonly #sql: SqlRunner
  readonly #blobDir: string | null

  /** Create a SQLite-backed QQ sticker vault and run safe additive schema migrations. */
  constructor(source: AvenloSqlSource, options?: QqStickerVaultOptions) {
    this.#sql = resolveSqlRunner(source)
    const dir = options?.blobDir?.trim() ?? ''
    this.#blobDir = dir && !WINDOWS_DEVICE_PREFIX_RE.test(dir) && !/[\x00-\x1f\x7f]/u.test(dir) ? resolve(dir) : null
    this.#sql.execDdl(STICKERS_TABLE_SQL)
    this.#migrateSchema()
  }

  #migrateSchema(): void {
    this.#sql.writeTx((prepare, db) => {
      const cols = new Set(prepare('PRAGMA table_info(qq_stickers)').all().map(r => asSqlString(r.name)))
      if (!cols.has('scope_key')) {
        db.exec("ALTER TABLE qq_stickers ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''")
      }
      if (!cols.has('visibility')) {
        db.exec("ALTER TABLE qq_stickers ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private_scope'")
        db.exec(
          "UPDATE qq_stickers SET visibility = 'shared' WHERE source_kind IN ('manual', 'mall') AND scope_key = ''",
        )
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_qq_stickers_scope ON qq_stickers (visibility, scope_key, last_used_at_ms DESC)')
    })
  }

  #prepareBlobTarget(sha256: string, mimeType: DetectedStickerFormat['mimeType']): { relPath: string; target: string; tmpPath: string } | null {
    if (!this.#blobDir) return null
    const relPath = `${sha256}${mimeToExt(mimeType)}`
    const target = resolveContainedStickerBlobPath(this.#blobDir, relPath)
    if (!target) return null
    return { relPath, target, tmpPath: `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}` }
  }

  #persistBlobToDisk(sha256: string, mimeType: DetectedStickerFormat['mimeType'], bytes: Uint8Array): string | null {
    const plan = this.#prepareBlobTarget(sha256, mimeType)
    if (!plan || !this.#blobDir) return null
    mkdirSync(this.#blobDir, { recursive: true, mode: 0o700 })
    try {
      const st = statSync(plan.target)
      if (st.isFile() && st.size === bytes.byteLength) return plan.relPath
    } catch (err) {
      if (!isEnoent(err)) throw err
    }
    try {
      writeFileSync(plan.tmpPath, bytes, { mode: 0o600 })
      renameSync(plan.tmpPath, plan.target)
      return plan.relPath
    } catch (err) {
      try {
        unlinkSync(plan.tmpPath)
      } catch (unlinkErr) {
        if (!isEnoent(unlinkErr)) console.warn('[avenlo-qq] sticker tmp cleanup warning:', unlinkErr)
      }
      throw err
    }
  }

  async #persistBlobToDiskAsync(sha256: string, mimeType: DetectedStickerFormat['mimeType'], bytes: Uint8Array): Promise<string | null> {
    const plan = this.#prepareBlobTarget(sha256, mimeType)
    if (!plan || !this.#blobDir) return null
    await mkdir(this.#blobDir, { recursive: true, mode: 0o700 })
    try {
      const st = await stat(plan.target)
      if (st.isFile() && st.size === bytes.byteLength) return plan.relPath
    } catch (err) {
      if (!isEnoent(err)) throw err
    }
    try {
      await writeFile(plan.tmpPath, bytes, { mode: 0o600 })
      await rename(plan.tmpPath, plan.target)
      return plan.relPath
    } catch (err) {
      try {
        await unlink(plan.tmpPath)
      } catch (unlinkErr) {
        if (!isEnoent(unlinkErr)) console.warn('[avenlo-qq] sticker tmp cleanup warning:', unlinkErr)
      }
      throw err
    }
  }

  #resolveReadTarget(sticker: Pick<StickerRow, 'blob_rel_path'>, maxBytes: number): { full: string; limit: number } | null {
    if (!this.#blobDir || !sticker.blob_rel_path) return null
    const full = resolveContainedStickerBlobPath(this.#blobDir, sticker.blob_rel_path)
    if (!full) return null
    const limit = Number.isFinite(maxBytes) ? Math.min(MAX_STICKER_BYTES, Math.max(1, Math.trunc(maxBytes))) : MAX_STICKER_BYTES
    return { full, limit }
  }

  /** Read persisted sticker image bytes from durable disk storage synchronously as raw base64. */
  readStickerBase64(sticker: Pick<StickerRow, 'blob_rel_path'>, maxBytes = MAX_STICKER_BYTES): string | null {
    const target = this.#resolveReadTarget(sticker, maxBytes)
    if (!target) return null
    try {
      const st = statSync(target.full)
      if (!st.isFile() || st.size <= 0 || st.size > target.limit) return null
      return readFileSync(target.full).toString('base64')
    } catch (err) {
      if (isEnoent(err)) return null
      throw err
    }
  }

  /** Read persisted sticker image bytes from durable disk storage asynchronously as raw base64. */
  async readStickerBase64Async(sticker: Pick<StickerRow, 'blob_rel_path'>, maxBytes = MAX_STICKER_BYTES): Promise<string | null> {
    const target = this.#resolveReadTarget(sticker, maxBytes)
    if (!target) return null
    try {
      const st = await stat(target.full)
      if (!st.isFile() || st.size <= 0 || st.size > target.limit) return null
      return (await readFile(target.full)).toString('base64')
    } catch (err) {
      if (isEnoent(err)) return null
      throw err
    }
  }

  /** Read preview base64 payloads for a batch of stickers asynchronously with bounded concurrency. */
  async readStickerBase64BatchAsync(
    rows: readonly Pick<StickerRow, 'blob_rel_path' | 'byte_size' | 'mime_type'>[],
    maxBytes = MAX_STICKER_PREVIEW_BYTES,
    concurrency = DEFAULT_PREVIEW_READ_CONCURRENCY,
  ): Promise<Array<string | null>> {
    const out: Array<string | null> = rows.map(() => null)
    if (!this.#blobDir || rows.length === 0) return out
    const limit = Number.isFinite(maxBytes) ? Math.min(MAX_STICKER_BYTES, Math.max(1, Math.trunc(maxBytes))) : MAX_STICKER_PREVIEW_BYTES
    const cap = Math.max(1, Math.min(32, Math.trunc(concurrency) || DEFAULT_PREVIEW_READ_CONCURRENCY))
    const pending: number[] = []
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      if (row?.blob_rel_path && isRasterPreviewMime(row.mime_type)
        && Number.isFinite(row.byte_size) && row.byte_size >= 0 && row.byte_size <= limit) {
        pending.push(i)
      }
    }
    if (pending.length === 0) return out
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const slot = pending[cursor]
        cursor += 1
        if (slot === undefined) return
        const row = rows[slot]
        if (!row) continue
        try {
          out[slot] = await this.readStickerBase64Async(row, limit)
        } catch (err) {
          console.warn(`[avenlo-qq] sticker preview read failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(cap, pending.length) }, () => worker()))
    return out
  }

  #commitAdmission(p: ReturnType<typeof prepareStickerAdmission>, blobRelPath: string | null): StickerRow {
    const isManualUiUpgrade = p.sourceKind === 'manual' && p.scopeKey === ''
    return this.#sql.writeTx((prepare) => {
      const existing = mapStickerRow(prepare('SELECT * FROM qq_stickers WHERE sha256 = ?').get(p.sha256))
      if (existing && existing.visibility === 'private_scope' && !isManualUiUpgrade) {
        const existingScopes = prepare('SELECT scope_key FROM qq_sticker_scopes WHERE sticker_id = ?')
          .all(existing.id).map(r => asSqlString(r.scope_key)).filter(Boolean)
        const isOwnerPrivateRow = existing.scope_key === 'owner_main' || existingScopes.includes('owner_main')
        const isExistingScope = p.scopeKey !== '' && (existing.scope_key === p.scopeKey || existingScopes.includes(p.scopeKey))
        if (isOwnerPrivateRow && p.scopeKey !== 'owner_main' && !isExistingScope) {
          if (!existing.blob_rel_path && blobRelPath) {
            prepare('UPDATE qq_stickers SET blob_rel_path = COALESCE(blob_rel_path, ?) WHERE id = ?').run(blobRelPath, existing.id)
          }
          return {
            id: 0, sha256: p.sha256, mime_type: p.fmt.mimeType, width: p.w, height: p.h, byte_size: p.byteSize,
            is_animated: p.fmt.isAnimated ? 1 : 0, source_kind: p.sourceKind, no_random: p.noRandom ? 1 : 0,
            caption: p.sanitizedCaption, tags_json: JSON.stringify(p.tags),
            mface_json: p.mface ? JSON.stringify(p.mface) : null, blob_rel_path: blobRelPath,
            scope_key: '', visibility: 'private_scope', use_count: 0, created_at_ms: p.now, last_used_at_ms: p.now,
          }
        }
      }
      prepare(ADMIT_UPSERT_SQL).run(
        p.sha256, p.fmt.mimeType, p.w, p.h, p.byteSize, p.fmt.isAnimated ? 1 : 0, p.sourceKind,
        p.noRandom ? 1 : 0, p.sanitizedCaption, JSON.stringify(p.tags),
        p.mface ? JSON.stringify(p.mface) : null, blobRelPath, p.scopeKey, p.visibility, p.now, p.now,
      )
      const rawRow = prepare('SELECT * FROM qq_stickers WHERE sha256 = ?').get(p.sha256)
      const row = mapStickerRow(rawRow)
      if (!row) throw new Error('Failed to load admitted sticker row')
      if (p.scopeKey && !(row.scope_key === 'owner_main' && p.scopeKey !== 'owner_main')) {
        prepare('INSERT OR IGNORE INTO qq_sticker_scopes (sticker_id, scope_key, created_at_ms) VALUES (?, ?, ?)')
          .run(row.id, p.scopeKey, p.now)
      }
      const extraScopes = prepare('SELECT scope_key FROM qq_sticker_scopes WHERE sticker_id = ?')
        .all(row.id).map(r => asSqlString(r.scope_key)).filter(Boolean)
      return mapStickerRow(rawRow, extraScopes) ?? row
    }, 'qq_stickers')
  }

  /** Validate, deduplicate by SHA-256, persist durable bytes synchronously if `blobDir` is set, and admit a sticker. */
  admitSticker(input: StickerAdmitInput): StickerRow {
    const prep = prepareStickerAdmission(input)
    const persistedRelPath = this.#persistBlobToDisk(prep.sha256, prep.fmt.mimeType, input.bytes)
    return this.#commitAdmission(prep, persistedRelPath ?? input.blobRelPath ?? null)
  }

  /** Validate, deduplicate by SHA-256, persist durable bytes asynchronously if `blobDir` is set, and admit a sticker. */
  async admitStickerAsync(input: StickerAdmitInput): Promise<StickerRow> {
    const prep = prepareStickerAdmission(input)
    const persistedRelPath = await this.#persistBlobToDiskAsync(prep.sha256, prep.fmt.mimeType, input.bytes)
    return this.#commitAdmission(prep, persistedRelPath ?? input.blobRelPath ?? null)
  }

  /** Fetch a single sticker row by primary key along with its scope memberships. */
  getById(id: number): StickerRow | null {
    return this.#sql.read((prepare) => {
      const raw = prepare('SELECT * FROM qq_stickers WHERE id = ?').get(id)
      if (!raw) return null
      const extraScopes = prepare('SELECT scope_key FROM qq_sticker_scopes WHERE sticker_id = ?')
        .all(id)
        .map(r => asSqlString(r.scope_key))
        .filter(Boolean)
      return mapStickerRow(raw, extraScopes)
    }, null)
  }

  /** Archive `owner_main` sticker scope mappings when the verified owner account rotates. */
  archiveOwnerMainScope(prevOwnerQqId: string | null, prevEpoch: number): number {
    return this.#sql.writeTx(
      prepare => archiveOwnerMainStickersInTx(prepare, prevOwnerQqId, prevEpoch),
      'qq_stickers',
    )
  }

  /** List all admitted stickers ordered by last usage timestamp descending. */
  listAll(): StickerRow[] {
    return this.#sql.read((prepare) => {
      const scopeRows = prepare('SELECT sticker_id, scope_key FROM qq_sticker_scopes').all()
      const scopesById = new Map<number, string[]>()
      for (const sr of scopeRows) {
        const sid = Number(sr.sticker_id ?? 0)
        const sk = asSqlString(sr.scope_key)
        if (!sid || !sk) continue
        const list = scopesById.get(sid) ?? []
        list.push(sk)
        scopesById.set(sid, list)
      }
      return prepare('SELECT * FROM qq_stickers ORDER BY last_used_at_ms DESC, id DESC')
        .all()
        .map(r => mapStickerRow(r, scopesById.get(Number(r.id ?? 0))))
        .filter((r): r is StickerRow => r !== null)
    }, [])
  }

  /** List only stickers permitted inside `scopeKey` (`shared` plus stickers harvested in `scopeKey`). */
  listForScope(scopeKey: string): StickerRow[] {
    const cleanScope = scopeKey.trim()
    if (!cleanScope) return []
    return this.#sql.read(prepare => prepare(
      `SELECT DISTINCT s.*
       FROM qq_stickers s
       LEFT JOIN qq_sticker_scopes sc ON sc.sticker_id = s.id AND sc.scope_key = ?
       WHERE s.visibility = 'shared'
          OR (s.scope_key != '' AND s.scope_key = ?)
          OR (sc.scope_key IS NOT NULL AND (s.scope_key != 'owner_main' OR ? = 'owner_main'))
       ORDER BY s.last_used_at_ms DESC, s.id DESC`,
    ).all(cleanScope, cleanScope, cleanScope)
      .map(r => mapStickerRow(r, [cleanScope]))
      .filter((r): r is StickerRow => r !== null), [])
  }

  /** Increment usage counter and update last-used timestamp for a sent sticker. */
  recordUsage(id: number, nowMs = Date.now()): void {
    this.#sql.writeTx((prepare) => {
      prepare('UPDATE qq_stickers SET use_count = use_count + 1, last_used_at_ms = ? WHERE id = ?')
        .run(nowMs, id)
    }, 'qq_stickers')
  }

  /** Update caption, tags, `no_random`, `visibility`, or manual pin protection on an existing sticker. */
  updateById(
    id: number,
    patch: {
      caption?: string | undefined
      tags?: readonly string[] | undefined
      noRandom?: boolean | undefined
      pinManual?: boolean | undefined
      visibility?: StickerVisibility | undefined
    },
    nowMs = Date.now(),
  ): StickerRow | null {
    return this.#sql.writeTx((prepare) => {
      const cur = mapStickerRow(prepare('SELECT * FROM qq_stickers WHERE id = ?').get(id))
      if (!cur) return null
      const prevTags = parseStickerTagsJson(cur.tags_json)
      const hadNoRandomTag = prevTags.includes(NEVER_RANDOM)
      const caption = patch.caption !== undefined ? sanitizeStickerCaption(patch.caption) : cur.caption
      const tagSet = patch.tags !== undefined
        ? sanitizeStickerTags(patch.tags)
        : { tags: prevTags, noRandom: cur.no_random === 1 }
      const noRandom = patch.noRandom !== undefined
        ? patch.noRandom
        : (tagSet.noRandom || (cur.no_random === 1 && !hadNoRandomTag))
      const finalTags = patch.noRandom === false
        ? tagSet.tags.filter(t => t !== NEVER_RANDOM)
        : tagSet.tags
      const sourceKind = patch.pinManual === undefined
        ? cur.source_kind
        : (patch.pinManual ? 'manual' : cur.source_kind === 'manual' ? 'harvested' : cur.source_kind)
      const visibility: StickerVisibility = patch.visibility !== undefined
        ? patch.visibility
        : (patch.pinManual === true ? 'shared' : cur.visibility)
      prepare(
        'UPDATE qq_stickers SET caption = ?, tags_json = ?, no_random = ?, source_kind = ?, visibility = ?, last_used_at_ms = ? WHERE id = ?',
      ).run(caption, JSON.stringify(finalTags), noRandom ? 1 : 0, sourceKind, visibility, nowMs, id)
      return mapStickerRow(prepare('SELECT * FROM qq_stickers WHERE id = ?').get(id))
    }, 'qq_stickers')
  }

  #deleteRowTx(id: number): { deleted: boolean; blobPath: string | null } {
    const removed = this.#sql.writeTx((prepare) => {
      const existing = prepare('SELECT blob_rel_path FROM qq_stickers WHERE id = ?').get(id)
      const blobRelPath = typeof existing?.blob_rel_path === 'string' ? existing.blob_rel_path : null
      prepare('DELETE FROM qq_sticker_scopes WHERE sticker_id = ?').run(id)
      const deleted = Number(prepare('DELETE FROM qq_stickers WHERE id = ?').run(id).changes) > 0
      return { deleted, blobRelPath }
    }, 'qq_stickers')
    const blobPath = removed.deleted && this.#blobDir && removed.blobRelPath
      ? resolveContainedStickerBlobPath(this.#blobDir, removed.blobRelPath)
      : null
    return { deleted: removed.deleted, blobPath }
  }

  /** Delete a sticker row by primary key along with its scope mappings and durable disk blob synchronously. */
  deleteById(id: number): boolean {
    const { deleted, blobPath } = this.#deleteRowTx(id)
    if (blobPath) {
      try {
        unlinkSync(blobPath)
      } catch (err) {
        if (!isEnoent(err)) console.warn('[avenlo-qq] sticker blob delete warning:', err)
      }
    }
    return deleted
  }

  /** Delete a sticker row by primary key along with its scope mappings and durable disk blob asynchronously. */
  async deleteByIdAsync(id: number): Promise<boolean> {
    const { deleted, blobPath } = this.#deleteRowTx(id)
    if (blobPath) {
      try {
        await unlink(blobPath)
      } catch (err) {
        if (!isEnoent(err)) console.warn('[avenlo-qq] sticker blob delete warning:', err)
      }
    }
    return deleted
  }
}
