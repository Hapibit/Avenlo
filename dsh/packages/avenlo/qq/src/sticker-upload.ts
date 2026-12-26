import {
  detectStickerFormat,
  MAX_STICKER_BYTES,
  MAX_STICKER_PREVIEW_BYTES,
  MAX_STICKER_UPLOAD_BYTES,
  sanitizeStickerCaption,
  sanitizeStickerTags,
  type DetectedStickerFormat,
  type QqStickerVault,
  type StickerRow,
} from './stickers-store.ts'
import type { QqStickerUploadInput } from './types.ts'

const ALLOWED_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([\s\S]*)$/iu
const DATA_URL_SCHEME_RE = /^data:/iu
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u
const MAX_UPLOAD_BYTES = Math.min(MAX_STICKER_UPLOAD_BYTES, MAX_STICKER_BYTES)
const MAX_UPLOAD_BASE64_CHARS = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4
const DEFAULT_UPLOAD_CAPTION = '自定义表情'

/** Validated manual sticker upload payload ready for vault admission. */
export interface DecodedStickerUpload {
  readonly ok: true
  readonly bytes: Buffer
  readonly caption: string
  readonly tags: readonly string[]
  readonly noRandom: boolean
}

/** Validation failure returned by `decodeUploadedStickerInput`. */
export interface DecodedStickerUploadError {
  readonly ok: false
  readonly message: string
  readonly fieldErrors: Record<string, string>
}

/** Discriminated result of parsing and validating `QqStickerUploadInput`. */
export type DecodeStickerUploadResult = DecodedStickerUpload | DecodedStickerUploadError

/** Check whether `mimeType` is in the strict raster preview whitelist (`png`, `gif`, `webp`, `jpeg`).
 * @param mimeType - Candidate MIME string from SQLite row.
 * @returns `true` only for safe non-scriptable raster image MIME types.
 */
export function isPreviewableStickerMime(mimeType: string): mimeType is DetectedStickerFormat['mimeType'] {
  return mimeType === 'image/png'
    || mimeType === 'image/gif'
    || mimeType === 'image/webp'
    || mimeType === 'image/jpeg'
}

/** Build a safe inline `data:` preview URL for a persisted sticker blob when within `MAX_STICKER_PREVIEW_BYTES`.
 * @param row - Stored sticker row metadata.
 * @param stickers - Sticker vault able to read durable disk blobs.
 * @returns Safe raster `data:image/*;base64,...` URL, or `undefined` when unavailable or ineligible.
 */
export function buildStickerPreviewDataUrl(
  row: Pick<StickerRow, 'blob_rel_path' | 'mime_type' | 'byte_size'>,
  stickers: Pick<QqStickerVault, 'readStickerBase64'>,
): string | undefined {
  if (!row.blob_rel_path || !isPreviewableStickerMime(row.mime_type)) return undefined
  if (!Number.isFinite(row.byte_size) || row.byte_size < 0 || row.byte_size > MAX_STICKER_PREVIEW_BYTES) {
    return undefined
  }
  let base64: string | null = null
  try {
    base64 = stickers.readStickerBase64(row, MAX_STICKER_PREVIEW_BYTES)
  } catch (err) {
    console.warn(
      `[avenlo-qq] sticker preview read failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return undefined
  }
  if (!base64 || Buffer.byteLength(base64, 'base64') > MAX_STICKER_PREVIEW_BYTES) return undefined
  return `data:${row.mime_type};base64,${base64}`
}

/** Derive a sanitized sticker caption from explicit `caption` or the extension-free basename of `fileName`.
 * @param caption - Optional user-provided caption.
 * @param fileName - Original upload filename.
 * @returns Non-empty sanitized caption capped by `sanitizeStickerCaption`.
 */
export function deriveUploadedStickerCaption(caption: string | undefined, fileName: string): string {
  const explicit = typeof caption === 'string' ? sanitizeStickerCaption(caption.trim()) : ''
  if (explicit) return explicit
  const rawName = typeof fileName === 'string'
    ? fileName.replace(/<[^>]*>/gu, ' ').replace(/[\x00-\x1f\x7f]/gu, ' ').trim()
    : ''
  if (rawName) {
    const segments = rawName.split(/[\\/]/u)
    const base = segments[segments.length - 1] ?? ''
    const stem = base.replace(/\.[^.]+$/u, '')
    const sanitized = sanitizeStickerCaption(stem)
    if (sanitized) return sanitized
  }
  return DEFAULT_UPLOAD_CAPTION
}

/** Strictly parse and validate a manual sticker upload payload (`data:image/...;base64,...` or raw base64).
 * @param input - Untrusted upload RPC payload.
 * @returns Validated image bytes and sanitized metadata, or a field-level validation error.
 */
export function decodeUploadedStickerInput(input: QqStickerUploadInput): DecodeStickerUploadResult {
  const rawInput = typeof input.dataBase64 === 'string' ? input.dataBase64.trim() : ''
  if (!rawInput) {
    return {
      ok: false,
      message: 'Sticker image data is required.',
      fieldErrors: { dataBase64: 'Image payload must not be empty.' },
    }
  }

  let base64Body = rawInput
  if (DATA_URL_SCHEME_RE.test(rawInput)) {
    const matched = ALLOWED_IMAGE_DATA_URL_RE.exec(rawInput)
    if (!matched) {
      return {
        ok: false,
        message: 'Unsupported data URL. Only PNG, GIF, WebP, and JPEG base64 images are allowed.',
        fieldErrors: { dataBase64: 'Only PNG, GIF, WebP, and JPEG base64 data URLs are allowed.' },
      }
    }
    base64Body = matched[1] ?? ''
  }

  const normalized = base64Body.trim().replace(/[\r\n]+/gu, '')
  if (!normalized) {
    return {
      ok: false,
      message: 'Sticker image data is empty.',
      fieldErrors: { dataBase64: 'Base64 payload must not be empty.' },
    }
  }
  if (normalized.length > MAX_UPLOAD_BASE64_CHARS) {
    return {
      ok: false,
      message: `Sticker exceeds maximum upload size of ${String(MAX_UPLOAD_BYTES / 1048576)} MiB.`,
      fieldErrors: { dataBase64: `Image must be at most ${String(MAX_UPLOAD_BYTES / 1048576)} MiB.` },
    }
  }
  if (normalized.length % 4 !== 0 || !STRICT_BASE64_RE.test(normalized)) {
    return {
      ok: false,
      message: 'Malformed base64 sticker image payload.',
      fieldErrors: { dataBase64: 'Invalid base64 encoding.' },
    }
  }

  const bytes = Buffer.from(normalized, 'base64')
  if (bytes.byteLength <= 0) {
    return {
      ok: false,
      message: 'Sticker image data is empty.',
      fieldErrors: { dataBase64: 'Decoded image must not be empty.' },
    }
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      message: `Sticker exceeds maximum upload size of ${String(MAX_UPLOAD_BYTES / 1048576)} MiB.`,
      fieldErrors: { dataBase64: `Image must be at most ${String(MAX_UPLOAD_BYTES / 1048576)} MiB.` },
    }
  }

  if (!detectStickerFormat(bytes)) {
    return {
      ok: false,
      message: 'Unsupported image format. Only PNG, GIF, WebP, and JPEG images are allowed.',
      fieldErrors: { dataBase64: 'Unrecognized image signature (PNG, GIF, WebP, or JPEG required).' },
    }
  }

  const rawTags = Array.isArray(input.tags)
    ? input.tags.filter((tag): tag is string => typeof tag === 'string')
    : []
  const sanitizedTags = sanitizeStickerTags(rawTags)
  const caption = deriveUploadedStickerCaption(input.caption, input.fileName)
  return {
    ok: true,
    bytes,
    caption,
    tags: sanitizedTags.tags,
    noRandom: input.noRandom === true || sanitizedTags.noRandom,
  }
}
