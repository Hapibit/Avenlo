/**
 * Pure IPC payload field and event validators extracted from `pet-desktop.ts`.
 * Preserves exact `TypeError` / `Error` types and messages required by desktop IPC tests.
 */
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  PetBubbleAction,
  PetBubbleCapsule,
  PetChatAffectMood,
  PetDesktopAppearance,
  PetDesktopAsset,
  PetDesktopBounds,
  PetDesktopCommand,
  PetDesktopEvent,
  PetDesktopMessage,
  PetDroppedInlineImage,
  PetTodoItem,
  PetTodoRequest,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta, PetNoticeActionHint, PetSchedulerConfig, PetVibePreset, PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'
import { isPlainRecord } from './record-guard.ts'

export const MAX_SEEN_REQUEST_IDS = 10_000
export const ALLOWED_NOTICE_ACTION_HINTS: readonly PetNoticeActionHint[] = [
  'greet', 'care', 'tease', 'think', 'listen', 'scold', 'comfort', 'celebrate', 'sleepy', 'hungry', 'thirsty',
]
export const identityKeys = ['sessionId', 'petId', 'playbackId', 'commandId', 'appearanceRevision', 'rendererGeneration'] as const
export const ASSET_ROLES = ['idle', 'action', 'speaking'] as const
export const ASSET_MIMES = ['video/webm', 'video/quicktime'] as const

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
const ACTION_POOLS = ['idle', 'turn', 'drag', 'click', 'move', 'category', 'event', 'sleep', 'baifan'] as const
const SLEEP_PHASES = ['start', 'loop', 'end'] as const
const CHAT_AFFECT_MOODS: readonly PetChatAffectMood[] = ['tsundere', 'angry', 'happy', 'shy', 'curious', 'neutral']
const VIBE_PRESETS: readonly PetVibePreset[] = ['focus-silent', 'quiet-companion', 'normal-buddy', 'chatty-clingy']
const RESTING_STATES = ['awake', 'nap', 'sleep'] as const
const PRIMARY_SIDES = ['left', 'right', 'center'] as const
const HOME_ANCHORS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
const DROP_MODES = ['ask', 'kb', 'organize'] as const
const INLINE_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const
const BUBBLE_TONES = ['green', 'dark'] as const
const WALK_PRIORITIES = ['foreground', 'background'] as const
const EDGE_SIDES = ['left', 'right', 'auto'] as const
const SHA256_HEX = /^[a-f0-9]{64}$/u
const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{1,2}\?\?(?:[\\/]|$)|[\\/]{2}[?.](?:[\\/]|$))/u
const UNC_PATH_RE = /^[\\/]{2}/u
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/u
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

function isSafeAbsoluteDropPath(entry: string): boolean {
  if (WINDOWS_DEVICE_PREFIX_RE.test(entry) || UNC_PATH_RE.test(entry)) return false
  if (/[\\/]+$/u.test(entry)) return false
  if (process.platform === 'win32') {
    if (!WINDOWS_DRIVE_ROOT_RE.test(entry)) return false
  } else if (!isAbsolute(entry)) {
    return false
  }
  const sepIndex = Math.max(entry.lastIndexOf('\\'), entry.lastIndexOf('/'))
  const basename = entry.slice(sepIndex + 1)
  return Boolean(basename) && basename !== '.' && basename !== '..' && !WINDOWS_RESERVED_DEVICE_RE.test(basename)
}

function hasSameCanonicalPath(entry: string, canonical: string): boolean {
  const lexical = resolve(entry)
  const same = (a: string, b: string): boolean => (
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  )
  if (same(lexical, canonical)) return true
  const lexicalTmp = resolve(tmpdir())
  let realTmp: string
  try { realTmp = realpathSync(lexicalTmp) } catch { return false }
  const relLexical = relative(lexicalTmp, lexical)
  const relCanonical = relative(realTmp, canonical)
  if (!relLexical || relLexical.startsWith('..') || isAbsolute(relLexical)) return false
  if (!relCanonical || relCanonical.startsWith('..') || isAbsolute(relCanonical)) return false
  return same(relLexical, relCanonical)
}

type DefinedResult<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
} & {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K]
}

export const pickDefined = <T extends Record<string, unknown>>(obj: T): DefinedResult<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as DefinedResult<T>

export const opt = <T>(raw: unknown, parse: (value: unknown) => T): T | undefined => (
  raw === undefined ? undefined : parse(raw)
)

export function enumChoice<T extends string>(value: unknown, allowed: readonly T[], errorMsg: string): T {
  const match = allowed.find(item => item === value)
  if (match === undefined) throw new TypeError(errorMsg)
  return match
}

export function bool(value: unknown, errorMsg: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(errorMsg)
  return value
}

export function numInRange(
  value: unknown,
  errorMsg: string,
  opts: { integer?: boolean; min?: number; max?: number; gtMin?: number } = {},
): number {
  const validType = typeof value === 'number' && (opts.integer ? Number.isSafeInteger(value) : Number.isFinite(value))
  if (
    !validType
    || (opts.gtMin !== undefined && value <= opts.gtMin)
    || (opts.min !== undefined && value < opts.min)
    || (opts.max !== undefined && value > opts.max)
  ) {
    throw new TypeError(errorMsg)
  }
  return value
}

const mapKeys = <const K extends readonly string[], V>(
  raw: unknown,
  keys: K,
  parse: (value: unknown, key: K[number]) => V,
): { [P in K[number]]: V } => {
  const rec = object(raw, keys)
  return Object.fromEntries(keys.map(k => [k, parse(rec[k], k)])) as { [P in K[number]]: V }
}

export function sanitizeWorkText(raw: unknown, maxUnits: number): string {
  if (typeof raw !== 'string') return ''
  let normalized = ''
  let pendingSpace = false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      if (normalized.length > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) { normalized += ' '; pendingSpace = false }
    normalized += raw.charAt(i)
  }
  let out = ''
  for (const ch of normalized.trim()) {
    if (out.length + ch.length > maxUnits) break
    out += ch
  }
  return out
}

export function validateHome(rawHome: unknown): NonNullable<Extract<PetDesktopCommand, { kind: 'behavior' }>['home']> {
  const h = object(rawHome, ['anchor', 'offsetX', 'offsetY'])
  return {
    anchor: enumChoice(h.anchor, HOME_ANCHORS, 'invalid pet home anchor'),
    offsetX: numInRange(h.offsetX, 'invalid pet home offsets', { integer: true, min: 0 }),
    offsetY: numInRange(h.offsetY, 'invalid pet home offsets', { integer: true, min: 0 }),
  }
}

function isCanonicalBase64Padding(base64: string): boolean {
  const len = base64.length
  if (len === 0 || (len & 3) !== 0) return false
  if (base64.charCodeAt(len - 1) !== 0x3d) return true
  if (base64.charCodeAt(len - 2) === 0x3d) return 'AQgw'.includes(base64.charAt(len - 3))
  return 'AEIMQUYcgkosw048'.includes(base64.charAt(len - 2))
}

function decodeBase64(base64: unknown, maxBytes: number, errorSyntax: string): Buffer {
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(maxBytes / 3) * 4 || !BASE64_PATTERN.test(base64)) {
    throw new TypeError(errorSyntax)
  }
  return Buffer.from(base64, 'base64')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyOwnStringDataProperties(record: Record<string, unknown>, allowedKeys?: readonly string[]): boolean {
  const descriptors = Object.getOwnPropertyDescriptors(record)
  return Reflect.ownKeys(record).every((key) => {
    if (typeof key !== 'string' || (allowedKeys !== undefined && !allowedKeys.includes(key))) return false
    const descriptor = descriptors[key]
    return descriptor !== undefined && 'value' in descriptor
  })
}

export function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError('pet IPC requires a plain record')
  }
  if (!hasOnlyOwnStringDataProperties(value, keys)) {
    throw new TypeError('pet IPC has unexpected fields')
  }
  return value
}

export function hasControlCharacter(value: string, allowTabAndNewlines = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (allowTabAndNewlines && (code === 0x09 || code === 0x0a || code === 0x0d)) continue
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function checkedString(value: unknown, errorMsg: string, limit: number, allowTabsAndNewlines = false): string {
  if (typeof value !== 'string' || !value || value.length > limit || value.trim() !== value
    || hasControlCharacter(value, allowTabsAndNewlines)) {
    throw new TypeError(errorMsg)
  }
  return value
}

export const text = (value: unknown, label: string, limit = 128): string =>
  checkedString(value, `invalid pet ${label}`, limit)

export const noticeText = (value: unknown, limit = 256): string =>
  checkedString(value, 'invalid pet notice', limit, true)

export function todoText(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value || !value || hasControlCharacter(value)
    || Array.from(value).length > TODO_TEXT_MAX) {
    throw new TypeError('invalid pet todo text')
  }
  return value
}

export function canonical(value: unknown, label: string): string {
  const result = text(value, label)
  if (/[\\/:%?#<>"|*]/u.test(result) || result === '.' || result === '..' || /[. ]$/u.test(result)) {
    throw new TypeError(`invalid pet ${label}`)
  }
  return result
}

export const positive = (value: unknown, label: string): number =>
  numInRange(value, `invalid pet ${label}`, { integer: true, gtMin: 0 })

export const nonNegative = (value: unknown, label: string): number =>
  numInRange(value, `invalid pet ${label}`, { min: 0 })

export const unitRange = (value: unknown, label: string): number =>
  numInRange(value, `invalid pet companion ${label}`, { min: 0, max: 1 })

export const signedUnitRange = (value: unknown, label: string): number =>
  numInRange(value, `invalid pet ${label}`, { min: -1, max: 1 })

function parseRect(value: unknown, integer: boolean, errorPrefix: string): PetDesktopBounds {
  const rect = mapKeys(value, ['x', 'y', 'width', 'height'], v =>
    numInRange(v, errorPrefix, { integer, min: -0x7fffffff, max: 0x7fffffff }))
  if (rect.width <= 0 || rect.height <= 0) throw new TypeError(`${errorPrefix} size`)
  return rect
}

export const bounds = (value: unknown): PetDesktopBounds => parseRect(value, true, 'invalid pet bounds')
export const inputRectangle = (value: unknown): PetDesktopBounds => parseRect(value, false, 'invalid pet input rectangle')

export function inputRectangles(value: unknown): PetDesktopBounds[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 64) throw new TypeError('invalid pet input rectangles')
  return Array.from(value, inputRectangle)
}

export function identity(value: unknown): PlaybackIdentity {
  const input = object(value, identityKeys)
  return {
    sessionId: text(input.sessionId, 'sessionId', 256) as PlaybackIdentity['sessionId'],
    petId: text(input.petId, 'petId', 256) as PlaybackIdentity['petId'],
    playbackId: text(input.playbackId, 'playbackId', 256) as PlaybackIdentity['playbackId'],
    commandId: text(input.commandId, 'commandId', 256) as PlaybackIdentity['commandId'],
    appearanceRevision: positive(input.appearanceRevision, 'appearanceRevision'),
    rendererGeneration: positive(input.rendererGeneration, 'rendererGeneration'),
  }
}

export function validateAssetDigest(digest: unknown, bytes: Buffer): string {
  if (typeof digest !== 'string' || !SHA256_HEX.test(digest) || createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new TypeError('pet asset digest mismatch')
  }
  return digest
}

export function catalogPayload(
  value: unknown,
  assets: readonly PetDesktopAsset[],
): { actions: PetActionMeta[]; scheduler: PetSchedulerConfig } {
  const input = object(value, ['actions', 'scheduler'])
  if (!Array.isArray(input.actions) || input.actions.length !== assets.length) {
    throw new TypeError('pet catalog actions required')
  }
  const byName = new Map(assets.map(asset => [asset.name, asset]))
  const names = new Set<string>()
  const actions = input.actions.map((rawAction: unknown): PetActionMeta => {
    const action = object(rawAction, ['name', 'role', 'pool', 'category', 'weight', 'noMirror', 'movement', 'sleepPhase'])
    const name = canonical(action.name, 'catalog action name')
    const asset = byName.get(name)
    if (asset === undefined || names.has(name)) throw new TypeError('pet catalog action does not match assets')
    names.add(name)
    const role = enumChoice(action.role, ASSET_ROLES, 'invalid pet catalog role')
    if (role !== asset.role) throw new TypeError('pet catalog role mismatch')
    const pool = enumChoice(action.pool, ACTION_POOLS, 'invalid pet catalog pool')
    const category = opt(action.category, v => text(v, 'catalog category'))
    if (pool === 'category' && category === undefined) throw new TypeError('pet catalog category required')
    const movement = opt(action.movement, (rawMov) => {
      const parsed = mapKeys(rawMov, ['minDist', 'maxDist', 'margin', 'leadSec', 'tailSec'], (v, k) =>
        nonNegative(v, `movement.${k}`))
      if (parsed.minDist > parsed.maxDist) throw new TypeError('invalid pet movement range')
      return parsed
    })
    return pickDefined({
      name,
      role,
      pool,
      category,
      weight: opt(action.weight, v => nonNegative(v, 'catalog weight')),
      noMirror: opt(action.noMirror, v => bool(v, 'invalid pet catalog noMirror')),
      movement,
      sleepPhase: opt(action.sleepPhase, v => enumChoice(v, SLEEP_PHASES, 'invalid pet sleep phase')),
    })
  })

  const scheduler = object(input.scheduler, ['top', 'categories', 'action'])
  const categoryInput = scheduler.categories
  if (!isPlainObject(categoryInput) || !hasOnlyOwnStringDataProperties(categoryInput)) {
    throw new TypeError('invalid pet scheduler categories')
  }
  return {
    actions,
    scheduler: pickDefined({
      top: mapKeys(scheduler.top, ['idle', 'turn', 'move'], (v, k) => nonNegative(v, `scheduler.${k}`)),
      categories: Object.fromEntries(
        Object.entries(categoryInput).map(([name, w]) => [text(name, 'scheduler category'), nonNegative(w, 'scheduler weight')]),
      ),
      action: opt(scheduler.action, v => nonNegative(v, 'scheduler.action')),
    }),
  }
}

function buildAppearance(header: Record<string, unknown>, assets: PetDesktopAsset[]): PetDesktopAppearance {
  if (assets.length === 0) throw new TypeError('pet appearance assets required')
  if (assets.filter(asset => asset.role === 'idle').length !== 1) throw new TypeError('pet appearance requires exactly one idle')
  return {
    generation: positive(header.generation, 'generation'),
    requestId: text(header.requestId, 'requestId', 256),
    appearanceId: canonical(header.appearanceId, 'appearanceId'),
    appearanceVersion: text(header.appearanceVersion, 'appearanceVersion'),
    appearanceRevision: positive(header.appearanceRevision, 'appearanceRevision'),
    assets,
    catalog: catalogPayload(header.catalog, assets),
  }
}

export function appearancePayload(
  value: unknown,
  limits: { maxAssetBytes: number; maxTotalAssetBytes: number },
): PetDesktopAppearance {
  const input = object(value, [
    'ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion', 'appearanceRevision', 'assets', 'catalog',
  ])
  if (!Array.isArray(input.assets) || input.assets.length === 0) throw new TypeError('pet appearance assets required')
  let total = 0
  const names = new Set<string>()
  const assets = input.assets.map((rawAsset: unknown): PetDesktopAsset => {
    const asset = object(rawAsset, ['name', 'role', 'mime', 'dataBase64', 'digest'])
    const name = canonical(asset.name, 'action name')
    if (names.has(name)) throw new TypeError('duplicate pet action name')
    names.add(name)
    const role = enumChoice(asset.role, ASSET_ROLES, 'invalid pet asset role')
    const mime = enumChoice(asset.mime, ASSET_MIMES, 'invalid pet asset MIME')
    const bytes = parsePetAssetBytes(asset, limits.maxAssetBytes, total, limits.maxTotalAssetBytes)
    total += bytes.length
    return { name, role, mime, dataBase64: asset.dataBase64 as string, digest: validateAssetDigest(asset.digest, bytes) }
  })
  return buildAppearance(input, assets)
}

export function recordBoundedSeen(seen: Set<string>, id: string): void {
  while (seen.size >= MAX_SEEN_REQUEST_IDS) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  seen.add(id)
}

export function parsePetAssetBytes(
  asset: Record<string, unknown>,
  maxAssetBytes: number,
  currentTotalBytes: number,
  maxTotalAssetBytes: number,
): Buffer {
  const rawBytes = asset.bytes
  const base64 = asset.dataBase64
  if (rawBytes !== undefined) {
    const isUint8 = rawBytes instanceof Uint8Array
      || (ArrayBuffer.isView(rawBytes) && Object.prototype.toString.call(rawBytes) === '[object Uint8Array]')
    if ((base64 !== undefined && base64 !== '') || !isUint8) throw new TypeError('invalid pet asset binary payload')
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > maxAssetBytes || currentTotalBytes + rawBytes.byteLength > maxTotalAssetBytes) {
      throw new TypeError('invalid pet asset size')
    }
    return Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  }
  if (typeof base64 !== 'string') throw new TypeError('invalid pet asset base64 or size')
  const bytes = decodeBase64(base64, maxAssetBytes, 'invalid pet asset base64 or size')
  if (!isCanonicalBase64Padding(base64) || bytes.length === 0 || bytes.length > maxAssetBytes
    || currentTotalBytes + bytes.length > maxTotalAssetBytes) {
    throw new TypeError('invalid pet asset size')
  }
  return bytes
}

export const validatedTransferAppearance = (
  header: Record<string, unknown>,
  assets: readonly PetDesktopAsset[],
): PetDesktopAppearance => buildAppearance(header, [...assets])

export function validateBubbleActions(rawActions: unknown): PetBubbleAction[] | undefined {
  if (rawActions === undefined) return undefined
  if (!Array.isArray(rawActions) || rawActions.length > 3) throw new TypeError('invalid pet bubble actions')
  return rawActions.map((entry: unknown) => {
    const item = object(entry, ['id', 'label', 'primary', 'sessionId', 'draft'])
    const primary = opt(item.primary, v => bool(v, 'invalid pet bubble action primary')) === true ? true : undefined
    return pickDefined({
      id: text(item.id, 'bubble action id', 64),
      label: text(item.label, 'bubble action label', 32),
      primary,
      sessionId: opt(item.sessionId, v => text(v, 'bubble action sessionId', 128)),
      draft: opt(item.draft, v => text(v, 'bubble action draft', 512)),
    })
  })
}

export function validateTodoNoticeItems(rawItems: unknown): PetTodoItem[] | undefined {
  if (rawItems === undefined) return undefined
  if (!Array.isArray(rawItems) || rawItems.length > 10000) throw new TypeError('invalid pet todo items')
  return rawItems.map((entry: unknown) => {
    const item = object(entry, ['id', 'text', 'done', 'dueAt', 'updatedAt'])
    if (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt) || typeof item.done !== 'boolean'
      || !(item.dueAt === null || (typeof item.dueAt === 'number' && Number.isFinite(item.dueAt)))) {
      throw new TypeError('invalid pet todo item')
    }
    return { id: text(item.id, 'todo id', 256), text: todoText(item.text), done: item.done, dueAt: item.dueAt, updatedAt: item.updatedAt }
  })
}

export function validateCursorGazeMessage(value: unknown): Extract<PetDesktopMessage, { type: 'cursor-gaze' }> {
  const input = object(value, ['type', 'generation', 'nx', 'ny'])
  if (input.type !== 'cursor-gaze') throw new TypeError('invalid pet cursor-gaze type')
  return {
    type: 'cursor-gaze',
    generation: positive(input.generation, 'generation'),
    nx: signedUnitRange(input.nx, 'cursor-gaze nx'),
    ny: signedUnitRange(input.ny, 'cursor-gaze ny'),
  }
}

export function validateChatAffectCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'chat-affect' }> {
  return {
    kind: 'chat-affect',
    generation,
    mood: enumChoice(input.mood, CHAT_AFFECT_MOODS, 'invalid pet chat-affect mood'),
    intensity: unitRange(input.intensity, 'intensity'),
  }
}

export function validateCompanionStateCommand(
  input: Record<string, unknown>,
  generation: number,
): { command: Extract<PetDesktopCommand, { kind: 'companion-state' }>; primarySide?: 'left' | 'right' | 'center' } {
  const primarySide = opt(input.primarySide, v => enumChoice(v, PRIMARY_SIDES, 'invalid pet companion primarySide'))
  const petName = opt(input.petName, (raw) => {
    if (typeof raw !== 'string' || !raw || raw.trim() !== raw || hasControlCharacter(raw)
      || Array.from(raw).length > 48 || Buffer.byteLength(raw, 'utf8') > 64) {
      throw new TypeError('invalid pet petName')
    }
    return raw
  })
  return pickDefined({
    command: pickDefined({
      kind: 'companion-state' as const,
      generation,
      petName,
      mood: opt(input.mood, v => mapKeys(v, ['energy', 'warmth', 'calm'], unitRange)),
      vitals: opt(input.vitals, v => mapKeys(v, ['hunger', 'thirst', 'sleepiness'], unitRange)),
      resting: opt(input.resting, v => enumChoice(v, RESTING_STATES, 'invalid pet companion resting state')),
      activity: opt(input.activity, v => text(v, 'activity', 64)),
      moodLabel: opt(input.moodLabel, v => text(v, 'moodLabel', 64)),
      anger: opt(input.anger, v => unitRange(v, 'anger')),
      primarySide,
      vibePreset: opt(input.vibePreset, v => enumChoice(v, VIBE_PRESETS, 'invalid pet companion vibePreset')),
      fullscreenSuppressed: opt(input.fullscreenSuppressed, v => bool(v, 'invalid pet companion fullscreenSuppressed')),
      silent: opt(input.silent, v => bool(v, 'invalid pet companion silent')),
      voiceCallActive: opt(input.voiceCallActive, v => bool(v, 'invalid pet companion voiceCallActive')),
    }),
    primarySide,
  })
}

export function validateSpeakingCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'speaking' }> {
  const caption = opt(input.caption, (raw) => {
    const rec = object(raw, ['id', 'text'])
    return pickDefined({ id: text(rec.id, 'caption id', 128), text: opt(rec.text, v => text(v, 'caption text', 256)) })
  })
  return pickDefined({
    kind: 'speaking' as const,
    generation,
    speaking: bool(input.speaking, 'invalid pet speaking state'),
    level: opt(input.level, v => numInRange(v, 'invalid pet output level', { min: 0, max: 1 })),
    caption,
  })
}

export function validateBehaviorCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'behavior' }> {
  const behNum = (v: unknown, k: string): number => numInRange(v, `invalid pet behavior ${k}`, { min: 0 })
  const behBool = (v: unknown, k: string): boolean => bool(v, `invalid pet behavior ${k}`)
  const physicsInput = object(input.physics, [
    'gravity', 'elasticity', 'friction', 'force', 'topBounce', 'petCollision', 'collisionShake', 'tiltGravity', 'shakeThrow',
  ])
  return pickDefined({
    kind: 'behavior' as const,
    generation,
    frequency: mapKeys(input.frequency, ['idle', 'turn', 'move', 'action'], behNum),
    physics: {
      gravity: behNum(physicsInput.gravity, 'gravity'),
      elasticity: behNum(physicsInput.elasticity, 'elasticity'),
      friction: behNum(physicsInput.friction, 'friction'),
      force: behNum(physicsInput.force, 'force'),
      topBounce: behBool(physicsInput.topBounce, 'topBounce'),
      petCollision: behBool(physicsInput.petCollision, 'petCollision'),
      collisionShake: behBool(physicsInput.collisionShake, 'collisionShake'),
      tiltGravity: behBool(physicsInput.tiltGravity, 'tiltGravity'),
      shakeThrow: behBool(physicsInput.shakeThrow, 'shakeThrow'),
    },
    switches: mapKeys(input.switches, ['clickSound', 'notifications', 'lockScreen', 'tray'], behBool),
    fixed: behBool(input.fixed, 'fixed'),
    home: opt(input.home, validateHome),
  })
}

export function validateDropFilesEvent(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopEvent, { type: 'drop-files' }> {
  const mode = opt(input.mode, v => enumChoice(v, DROP_MODES, 'invalid pet drop-files mode'))
  const allowDirectories = mode === 'ask'
  if (!Array.isArray(input.paths) || input.paths.length > 8) throw new TypeError('invalid pet drop-files paths')
  const paths = input.paths.map((entry: unknown) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 4096
      || hasControlCharacter(entry) || !isSafeAbsoluteDropPath(entry)) {
      throw new TypeError('invalid pet drop-files path')
    }
    try {
      const stat = lstatSync(entry)
      const statAllowed = stat.isFile() || (allowDirectories && stat.isDirectory())
      if (!statAllowed || stat.isSymbolicLink()) throw new TypeError('invalid pet drop-files path')
      const canonical = realpathSync(entry)
      if (!isSafeAbsoluteDropPath(canonical) || !hasSameCanonicalPath(entry, canonical)) {
        throw new TypeError('invalid pet drop-files path')
      }
      const canonicalStat = lstatSync(canonical)
      const canonicalAllowed = canonicalStat.isFile() || (allowDirectories && canonicalStat.isDirectory())
      if (!canonicalAllowed || canonicalStat.isSymbolicLink()) {
        throw new TypeError('invalid pet drop-files path')
      }
      return canonical
    } catch {
      throw new TypeError('invalid pet drop-files path')
    }
  })

  const inlineImages = opt(input.inlineImages, (rawList) => {
    if (!Array.isArray(rawList) || rawList.length > 8) throw new TypeError('invalid pet drop-files inlineImages')
    let totalInlineBytes = 0
    const maxInlineBytes = 600 * 1024
    return rawList.map((rawImg: unknown): PetDroppedInlineImage => {
      const item = object(rawImg, ['name', 'mime', 'dataBase64'])
      const name = text(item.name, 'inline image name', 256)
      const mime = enumChoice(item.mime, INLINE_IMAGE_MIMES, 'invalid pet drop-files inline image mime')
      const decoded = parsePetAssetBytes(
        { dataBase64: item.dataBase64 },
        maxInlineBytes,
        totalInlineBytes,
        maxInlineBytes,
      )
      totalInlineBytes += decoded.byteLength
      return { name, mime, dataBase64: item.dataBase64 as string }
    })
  })

  const inlineText = opt(input.inlineText, (raw) => {
    if (typeof raw !== 'string' || raw.length > 8192 || hasControlCharacter(raw, true)) {
      throw new TypeError('invalid pet drop-files inlineText')
    }
    return raw
  })
  const hasImages = inlineImages !== undefined && inlineImages.length > 0
  if (paths.length === 0 && !hasImages && !(inlineText !== undefined && inlineText.trim().length > 0)) {
    throw new TypeError('empty pet drop-files payload')
  }
  return pickDefined({
    type: 'drop-files' as const, generation, paths, inlineImages: hasImages ? inlineImages : undefined, inlineText, mode,
  })
}

export function validateTodoRequestPayload(rawRequest: unknown): PetTodoRequest {
  const raw = object(rawRequest, ['action', 'id', 'text', 'dueAt', 'patch', 'expectedUpdatedAt'])
  const due = (v: unknown): number | null => {
    if (v === null || (typeof v === 'number' && Number.isFinite(v))) return v
    throw new TypeError('invalid todo dueAt')
  }
  const expected = (v: unknown): number => numInRange(v, 'invalid todo version')
  if (raw.action === 'list') return { action: 'list' }
  if (raw.action === 'add') return { action: 'add', text: todoText(raw.text), dueAt: due(raw.dueAt) }
  if (raw.action === 'remove') return { action: 'remove', id: text(raw.id, 'todo id', 256), expectedUpdatedAt: expected(raw.expectedUpdatedAt) }
  if (raw.action === 'update') {
    const patch = object(raw.patch, ['text', 'dueAt', 'done'])
    return {
      action: 'update',
      id: text(raw.id, 'todo id', 256),
      expectedUpdatedAt: expected(raw.expectedUpdatedAt),
      patch: pickDefined({
        text: opt(patch.text, todoText),
        dueAt: opt(patch.dueAt, due),
        done: opt(patch.done, v => bool(v, 'invalid todo done')),
      }),
    }
  }
  throw new TypeError('invalid pet todo action')
}

export function validateNoticeImageName(value: unknown): string {
  const result = canonical(value, 'notice imageName')
  if (result.includes('..')) throw new TypeError('invalid pet notice imageName')
  return result
}

export function validateBubbleCapsule(value: unknown): PetBubbleCapsule | undefined {
  return opt(value, (raw) => {
    const item = object(raw, ['tone', 'label'])
    return { tone: enumChoice(item.tone, BUBBLE_TONES, 'invalid pet bubble capsule tone'), label: text(item.label, 'bubble capsule label', 80) }
  })
}

export function validateWalkToCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'walk-to' }> {
  const coord = (v: unknown, label: string): number => numInRange(v, `invalid pet walk-to ${label}`, { min: -0x7fffffff, max: 0x7fffffff })
  return pickDefined({
    kind: 'walk-to' as const,
    generation,
    x: coord(input.x, 'x'),
    y: coord(input.y, 'y'),
    clip: opt(input.clip, v => canonical(v, 'walk-to clip')),
    returnAfterMs: opt(input.returnAfterMs, v => numInRange(v, 'invalid pet walk-to returnAfterMs', { min: 0, max: 3_600_000 })),
    taskId: opt(input.taskId, v => text(v, 'walk-to taskId', 128)),
    priority: opt(input.priority, v => enumChoice(v, WALK_PRIORITIES, 'invalid pet walk-to priority')),
  })
}

export const validateEdgePeekCommand = (
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'edge-peek' }> => pickDefined({
  kind: 'edge-peek' as const,
  generation,
  enabled: bool(input.enabled, 'invalid pet edge-peek enabled'),
  side: opt(input.side, v => enumChoice(v, EDGE_SIDES, 'invalid pet edge-peek side')),
})

export const validateWindowSupervisorCommand = (
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'window-supervisor' }> => ({
  kind: 'window-supervisor',
  generation,
  enabled: bool(input.enabled, 'invalid pet window-supervisor enabled'),
})
