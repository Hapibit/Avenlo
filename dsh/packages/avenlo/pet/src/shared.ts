/** Shared low-level helpers for `@deepseek-ai/dsh-avenlo-pet`. */
import { mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, extname, sep } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetBubbleAction } from './desktop.ts'

/** Return `true` when `value` is a non-null, non-array plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract a string `errno.code` from an unknown error object if present. */
export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** Return a shallow object containing only keys whose values are not `undefined`. */
export function pickDefined<T extends Record<string, unknown>>(
  source: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

/** Return `true` when `value` contains any ASCII control characters (`0x00..0x1f` or `0x7f`). */
export function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Replace ASCII control characters (`0x00`–`0x1f`, `0x7f`) with spaces for single-line display. */
export function stripAsciiControls(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  return out
}

/** Strip ASCII control characters, collapse whitespace runs, and trim surrounding whitespace. */
export function collapseWhitespace(value: string): string {
  return stripAsciiControls(value).replace(/\s+/gu, ' ').trim()
}

/** Return `true` when `value` is a finite number. */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Return trimmed non-empty string if `value` is a non-blank string, else `undefined`. */
export function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Local `YYYY-M-D` calendar key for daily budget rollovers. */
export function localDayKey(epochMs: number): string {
  const date = new Date(epochMs)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** Insert or refresh a key in a bounded FIFO/LRU `Map` capped at `limit`. */
export function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= limit) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(key, value)
}

/** Insert a value into a bounded `Set`, evicting the oldest entry past `limit`. */
export function addBoundedSet<T>(set: Set<T>, value: T, limit: number): void {
  if (set.has(value)) set.delete(value)
  set.add(value)
  while (set.size > limit) {
    const oldest = set.values().next()
    if (oldest.done) break
    set.delete(oldest.value)
  }
}

/** Acquire `<filePath>.lock` and atomically write serialized JSON to `filePath`. */
export async function lockedWriteJsonAtomic(
  filePath: string,
  value: unknown,
  options: {
    readonly mode?: number
    readonly dirMode?: number
    readonly waitMs?: number
    readonly signal?: AbortSignal
  } = {},
): Promise<void> {
  const dirMode = options.dirMode ?? 0o700
  const mode = options.mode ?? 0o600
  const serialized = `${JSON.stringify(value, null, 2)}\n`
  await mkdir(dirname(filePath), { recursive: true, mode: dirMode })
  await withFileLock(
    filePath,
    () => writeFileAtomic(filePath, serialized, { mode, dirMode }),
    pickDefined({ waitMs: options.waitMs, signal: options.signal }),
  )
}

/** Read a UTF-8 file, returning `undefined` cleanly when absent (`ENOENT`). */
export async function readOptionalUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw error
  }
}

const SENSITIVE_FILE_BASENAME_RE = new RegExp(
  [
    '^(?:\\.env(?:\\..+)?|\\.npmrc|\\.netrc|\\.git-credentials',
    'id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?|credentials\\.json|secrets?\\.json|cookies\\.sqlite)$',
  ].join('|'),
  'iu',
)
const SENSITIVE_FILE_EXTS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.jks', '.keystore'])
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])

/** Return `true` if a normalized local file path targets credentials, keys, or secret config dirs. */
export function isSensitiveCredentialPath(normalizedPath: string): boolean {
  const base = basename(normalizedPath)
  if (SENSITIVE_FILE_BASENAME_RE.test(base)) return true
  if (SENSITIVE_FILE_EXTS.has(extname(base).toLowerCase())) return true
  return normalizedPath.split(sep).some(part => SENSITIVE_DIR_SEGMENTS.has(part.toLowerCase()))
}

/** Build the standard quick-reply chip row (`语音回复`, `打字回`, plus third call/care chip). */
export function buildQuickChatBubbleActions(
  draft: string,
  sessionId?: SessionId | null,
  directAction?: { readonly id: 'feed' | 'drink' | 'sleep'; readonly label: string },
): readonly PetBubbleAction[] {
  const sessionField = sessionId ? { sessionId } : {}
  const third: PetBubbleAction = directAction === undefined
    ? { id: 'start-call', label: '连续通话', ...sessionField }
    : { id: directAction.id, label: directAction.label, ...sessionField }
  return [
    { id: 'voice-reply', label: '语音回复', primary: true, ...sessionField, draft },
    { id: 'quick-chat', label: '打字回', ...sessionField, draft },
    third,
  ]
}
