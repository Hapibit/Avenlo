/**
 * Pure IPC payload field and event validators extracted from `pet-desktop.ts`.
 * Preserves exact `TypeError` / `Error` types and messages required by desktop IPC tests.
 */
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'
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
import type {
  PetActionMeta,
  PetNoticeActionHint,
  PetSchedulerConfig,
  PetVibePreset,
  PlaybackIdentity,
} from '@deepseek-ai/dsh-avenlo-pet/types'

export const MAX_SEEN_REQUEST_IDS = 10_000

export const ALLOWED_NOTICE_ACTION_HINTS: readonly PetNoticeActionHint[] = [
  'greet', 'care', 'tease', 'think', 'listen', 'scold', 'comfort', 'celebrate', 'sleepy', 'hungry', 'thirsty',
]

export const identityKeys = ['sessionId', 'petId', 'playbackId', 'commandId', 'appearanceRevision', 'rendererGeneration'] as const

export function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('pet IPC requires a plain record')
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(value).some((key) => {
    if (typeof key !== 'string' || !keys.includes(key)) return true
    const descriptor = descriptors[key]
    return descriptor === undefined || !('value' in descriptor)
  })) throw new TypeError('pet IPC has unexpected fields')
  return value as Record<string, unknown>
}

export function hasControlCharacter(value: string, allowTabAndNewlines = false): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (allowTabAndNewlines && (code === 0x09 || code === 0x0a || code === 0x0d)) continue
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function text(value: unknown, label: string, limit = 128): string {
  if (typeof value !== 'string' || !value || value.length > limit || value.trim() !== value
    || hasControlCharacter(value)) throw new TypeError(`invalid pet ${label}`)
  return value
}

export function noticeText(value: unknown, limit = 256): string {
  if (typeof value !== 'string' || !value || value.length > limit || value.trim() !== value
    || hasControlCharacter(value, true)) throw new TypeError('invalid pet notice')
  return value
}

export function todoText(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value || !value || Array.from(value).length > 200) throw new TypeError('invalid pet todo text')
  return value
}

export function canonical(value: unknown, label: string): string {
  const result = text(value, label)
  if (/[\\/:%?#<>"|*]/u.test(result) || result === '.' || result === '..' || /[. ]$/u.test(result)) throw new TypeError(`invalid pet ${label}`)
  return result
}

export function positive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new TypeError(`invalid pet ${label}`)
  return value
}

export function nonNegative(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError(`invalid pet ${label}`)
  return value
}

export function bounds(value: unknown): PetDesktopBounds {
  const input = object(value, ['x', 'y', 'width', 'height'])
  const coordinate = (name: string): number => {
    const number = input[name]
    if (typeof number !== 'number' || !Number.isSafeInteger(number)
      || Math.abs(number) > 0x7fffffff) throw new TypeError('invalid pet bounds')
    return number
  }
  const result = { x: coordinate('x'), y: coordinate('y'), width: coordinate('width'), height: coordinate('height') }
  if (result.width <= 0 || result.height <= 0) throw new TypeError('invalid pet bounds size')
  return result
}

export function inputRectangle(value: unknown): PetDesktopBounds {
  const input = object(value, ['x', 'y', 'width', 'height'])
  const coordinate = (name: string): number => {
    const number = input[name]
    if (typeof number !== 'number' || !Number.isFinite(number)
      || Math.abs(number) > 0x7fffffff) throw new TypeError('invalid pet input rectangle')
    return number
  }
  const result = { x: coordinate('x'), y: coordinate('y'), width: coordinate('width'), height: coordinate('height') }
  if (result.width <= 0 || result.height <= 0) throw new TypeError('invalid pet input rectangle size')
  return result
}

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

export function catalogPayload(
  value: unknown,
  assets: readonly PetDesktopAsset[],
): { actions: PetActionMeta[]; scheduler: PetSchedulerConfig } {
  const input = object(value, ['actions', 'scheduler'])
  if (!Array.isArray(input.actions) || input.actions.length !== assets.length) throw new TypeError('pet catalog actions required')
  const byName = new Map(assets.map(asset => [asset.name, asset]))
  const pools = ['idle', 'turn', 'drag', 'click', 'move', 'category', 'event', 'sleep', 'baifan']
  const phases = ['start', 'loop', 'end']
  const names = new Set<string>()
  const actions = input.actions.map((rawAction: unknown): PetActionMeta => {
    const action = object(rawAction, ['name', 'role', 'pool', 'category', 'weight', 'noMirror', 'movement', 'sleepPhase'])
    const name = canonical(action.name, 'catalog action name')
    const asset = byName.get(name)
    if (asset === undefined || names.has(name)) throw new TypeError('pet catalog action does not match assets')
    names.add(name)
    const role = action.role
    if (role !== 'idle' && role !== 'action' && role !== 'speaking') throw new TypeError('invalid pet catalog role')
    if (role !== asset.role) throw new TypeError('pet catalog role mismatch')
    const pool = action.pool
    if (typeof pool !== 'string' || !pools.includes(pool)) throw new TypeError('invalid pet catalog pool')
    const category = action.category === undefined ? undefined : text(action.category, 'catalog category')
    if (pool === 'category' && category === undefined) throw new TypeError('pet catalog category required')
    const weight = action.weight === undefined ? undefined : nonNegative(action.weight, 'catalog weight')
    const noMirror = action.noMirror === undefined ? undefined : action.noMirror
    if (noMirror !== undefined && typeof noMirror !== 'boolean') throw new TypeError('invalid pet catalog noMirror')
    let movement: PetActionMeta['movement']
    if (action.movement !== undefined) {
      const raw = object(action.movement, ['minDist', 'maxDist', 'margin', 'leadSec', 'tailSec'])
      movement = {
        minDist: nonNegative(raw.minDist, 'movement.minDist'),
        maxDist: nonNegative(raw.maxDist, 'movement.maxDist'),
        margin: nonNegative(raw.margin, 'movement.margin'),
        leadSec: nonNegative(raw.leadSec, 'movement.leadSec'),
        tailSec: nonNegative(raw.tailSec, 'movement.tailSec'),
      }
      if (movement.minDist > movement.maxDist) throw new TypeError('invalid pet movement range')
    }
    const sleepPhase = action.sleepPhase === undefined ? undefined : action.sleepPhase
    if (sleepPhase !== undefined && (typeof sleepPhase !== 'string'
      || !phases.includes(sleepPhase))) throw new TypeError('invalid pet sleep phase')
    return {
      name,
      role,
      pool: pool as PetActionMeta['pool'],
      ...(category === undefined ? {} : { category }),
      ...(weight === undefined ? {} : { weight }),
      ...(noMirror === undefined ? {} : { noMirror }),
      ...(movement === undefined ? {} : { movement }),
      ...(sleepPhase === undefined ? {} : { sleepPhase: sleepPhase as NonNullable<PetActionMeta['sleepPhase']> }),
    }
  })
  const scheduler = object(input.scheduler, ['top', 'categories', 'action'])
  const top = object(scheduler.top, ['idle', 'turn', 'move'])
  const categories: Record<string, number> = {}
  const categoryInput = scheduler.categories
  if (categoryInput === null || typeof categoryInput !== 'object'
    || Array.isArray(categoryInput)) throw new TypeError('invalid pet scheduler categories')
  for (const [name, weight] of Object.entries(categoryInput)) {
    categories[text(name, 'scheduler category')] = nonNegative(weight, 'scheduler weight')
  }
  return {
    actions,
    scheduler: {
      top: {
        idle: nonNegative(top.idle, 'scheduler.idle'),
        turn: nonNegative(top.turn, 'scheduler.turn'),
        move: nonNegative(top.move, 'scheduler.move'),
      },
      categories,
      ...(scheduler.action === undefined ? {} : { action: nonNegative(scheduler.action, 'scheduler.action') }),
    },
  }
}

export function appearancePayload(
  value: unknown,
  limits: { maxAssetBytes: number; maxTotalAssetBytes: number },
): PetDesktopAppearance {
  const input = object(value, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion',
    'appearanceRevision', 'assets', 'catalog'])
  if (!Array.isArray(input.assets) || input.assets.length === 0) throw new TypeError('pet appearance assets required')
  let total = 0
  let idle = 0
  const names = new Set<string>()
  const assets = input.assets.map((rawAsset: unknown): PetDesktopAsset => {
    const asset = object(rawAsset, ['name', 'role', 'mime', 'dataBase64', 'digest'])
    const name = canonical(asset.name, 'action name')
    if (names.has(name)) throw new TypeError('duplicate pet action name')
    names.add(name)
    const role = asset.role
    if (role === 'idle') idle++
    else if (role !== 'action' && role !== 'speaking') throw new TypeError('invalid pet asset role')
    const mime = asset.mime
    if (mime !== 'video/webm' && mime !== 'video/quicktime') throw new TypeError('invalid pet asset MIME')
    const base64 = asset.dataBase64
    if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(limits.maxAssetBytes / 3) * 4
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(base64)) throw new TypeError('invalid pet asset base64 or size')
    const bytes = Buffer.from(base64, 'base64')
    total += bytes.length
    if (bytes.toString('base64') !== base64 || bytes.length === 0 || bytes.length > limits.maxAssetBytes
      || total > limits.maxTotalAssetBytes) throw new TypeError('invalid pet asset size')
    if (typeof asset.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(asset.digest)
      || createHash('sha256').update(bytes).digest('hex') !== asset.digest) throw new TypeError('pet asset digest mismatch')
    return { name, role, mime, dataBase64: base64, digest: asset.digest }
  })
  if (idle !== 1) throw new TypeError('pet appearance requires exactly one idle')
  return {
    generation: positive(input.generation, 'generation'),
    requestId: text(input.requestId, 'requestId', 256),
    appearanceId: canonical(input.appearanceId, 'appearanceId'),
    appearanceVersion: text(input.appearanceVersion, 'appearanceVersion'),
    appearanceRevision: positive(input.appearanceRevision, 'appearanceRevision'),
    assets,
    catalog: catalogPayload(input.catalog, assets),
  }
}

export function recordBoundedSeen(seen: Set<string>, id: string): void {
  while (seen.size >= MAX_SEEN_REQUEST_IDS) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  seen.add(id)
}

function isUint8ArrayPayload(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array
    || (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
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
    if ((base64 !== undefined && base64 !== '') || !isUint8ArrayPayload(rawBytes)) {
      throw new TypeError('invalid pet asset binary payload')
    }
    if (
      rawBytes.byteLength === 0
      || rawBytes.byteLength > maxAssetBytes
      || currentTotalBytes + rawBytes.byteLength > maxTotalAssetBytes
    ) {
      throw new TypeError('invalid pet asset size')
    }
    return Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  }
  if (
    typeof base64 !== 'string'
    || !base64
    || base64.length > Math.ceil(maxAssetBytes / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(base64)
  ) {
    throw new TypeError('invalid pet asset base64 or size')
  }
  const bytes = Buffer.from(base64, 'base64')
  if (
    bytes.toString('base64') !== base64
    || bytes.length === 0
    || bytes.length > maxAssetBytes
    || currentTotalBytes + bytes.length > maxTotalAssetBytes
  ) {
    throw new TypeError('invalid pet asset size')
  }
  return bytes
}

export function validatedTransferAppearance(
  header: Record<string, unknown>,
  assets: readonly PetDesktopAsset[],
): PetDesktopAppearance {
  if (assets.length === 0) throw new TypeError('pet appearance assets required')
  const idleCount = assets.filter(asset => asset.role === 'idle').length
  if (idleCount !== 1) throw new TypeError('pet appearance requires exactly one idle')
  return {
    generation: positive(header.generation, 'generation'),
    requestId: text(header.requestId, 'requestId', 256),
    appearanceId: canonical(header.appearanceId, 'appearanceId'),
    appearanceVersion: text(header.appearanceVersion, 'appearanceVersion'),
    appearanceRevision: positive(header.appearanceRevision, 'appearanceRevision'),
    assets: [...assets],
    catalog: catalogPayload(header.catalog, assets),
  }
}

export function validateBubbleActions(rawActions: unknown): PetBubbleAction[] | undefined {
  if (rawActions === undefined) return undefined
  if (!Array.isArray(rawActions) || rawActions.length > 3) {
    throw new TypeError('invalid pet bubble actions')
  }
  return rawActions.map((entry: unknown) => {
    const item = object(entry, ['id', 'label', 'primary', 'sessionId', 'draft'])
    if (item.primary !== undefined && typeof item.primary !== 'boolean') {
      throw new TypeError('invalid pet bubble action primary')
    }
    const actionSessionId = item.sessionId === undefined
      ? undefined
      : text(item.sessionId, 'bubble action sessionId', 128)
    const actionDraft = item.draft === undefined
      ? undefined
      : text(item.draft, 'bubble action draft', 512)
    return {
      id: text(item.id, 'bubble action id', 64),
      label: text(item.label, 'bubble action label', 32),
      ...(item.primary === true ? { primary: true } : {}),
      ...(actionSessionId === undefined ? {} : { sessionId: actionSessionId }),
      ...(actionDraft === undefined ? {} : { draft: actionDraft }),
    }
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

export function unitRange(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`invalid pet companion ${label}`)
  }
  return value
}

export function signedUnitRange(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -1 || value > 1) {
    throw new TypeError(`invalid pet ${label}`)
  }
  return value
}

export function validateCursorGazeMessage(
  value: unknown,
): Extract<PetDesktopMessage, { type: 'cursor-gaze' }> {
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
  const rawMood = input.mood
  const allowedMoods: readonly PetChatAffectMood[] = ['tsundere', 'angry', 'happy', 'shy', 'curious', 'neutral']
  if (typeof rawMood !== 'string' || !allowedMoods.includes(rawMood as PetChatAffectMood)) {
    throw new TypeError('invalid pet chat-affect mood')
  }
  return {
    kind: 'chat-affect',
    generation,
    mood: rawMood as PetChatAffectMood,
    intensity: unitRange(input.intensity, 'intensity'),
  }
}

export function validateCompanionStateCommand(
  input: Record<string, unknown>,
  generation: number,
): {
  command: Extract<PetDesktopCommand, { kind: 'companion-state' }>
  primarySide?: 'left' | 'right' | 'center'
} {
  let mood: { energy: number; warmth: number; calm: number } | undefined
  if (input.mood !== undefined) {
    const raw = object(input.mood, ['energy', 'warmth', 'calm'])
    mood = {
      energy: unitRange(raw.energy, 'energy'),
      warmth: unitRange(raw.warmth, 'warmth'),
      calm: unitRange(raw.calm, 'calm'),
    }
  }
  let vitals: { hunger: number; thirst: number; sleepiness: number } | undefined
  if (input.vitals !== undefined) {
    const raw = object(input.vitals, ['hunger', 'thirst', 'sleepiness'])
    vitals = {
      hunger: unitRange(raw.hunger, 'hunger'),
      thirst: unitRange(raw.thirst, 'thirst'),
      sleepiness: unitRange(raw.sleepiness, 'sleepiness'),
    }
  }
  let resting: 'awake' | 'nap' | 'sleep' | undefined
  if (input.resting !== undefined) {
    if (input.resting !== 'awake' && input.resting !== 'nap' && input.resting !== 'sleep') {
      throw new TypeError('invalid pet companion resting state')
    }
    resting = input.resting
  }
  const activity = input.activity === undefined ? undefined : text(input.activity, 'activity', 64)
  const moodLabel = input.moodLabel === undefined ? undefined : text(input.moodLabel, 'moodLabel', 64)
  const anger = input.anger === undefined ? undefined : unitRange(input.anger, 'anger')
  let primarySide: 'left' | 'right' | 'center' | undefined
  if (input.primarySide !== undefined) {
    if (input.primarySide !== 'left' && input.primarySide !== 'right' && input.primarySide !== 'center') {
      throw new TypeError('invalid pet companion primarySide')
    }
    primarySide = input.primarySide
  }
  let vibePreset: PetVibePreset | undefined
  if (input.vibePreset !== undefined) {
    const presets: readonly PetVibePreset[] = ['focus-silent', 'quiet-companion', 'normal-buddy', 'chatty-clingy']
    if (typeof input.vibePreset !== 'string' || !presets.includes(input.vibePreset as PetVibePreset)) {
      throw new TypeError('invalid pet companion vibePreset')
    }
    vibePreset = input.vibePreset as PetVibePreset
  }
  let fullscreenSuppressed: boolean | undefined
  if (input.fullscreenSuppressed !== undefined) {
    if (typeof input.fullscreenSuppressed !== 'boolean') {
      throw new TypeError('invalid pet companion fullscreenSuppressed')
    }
    fullscreenSuppressed = input.fullscreenSuppressed
  }
  let silent: boolean | undefined
  if (input.silent !== undefined) {
    if (typeof input.silent !== 'boolean') {
      throw new TypeError('invalid pet companion silent')
    }
    silent = input.silent
  }
  let petName: string | undefined
  if (input.petName !== undefined) {
    if (
      typeof input.petName !== 'string'
      || !input.petName
      || input.petName.trim() !== input.petName
      || hasControlCharacter(input.petName)
      || Array.from(input.petName).length > 48
      || Buffer.byteLength(input.petName, 'utf8') > 64
    ) {
      throw new TypeError('invalid pet petName')
    }
    petName = input.petName
  }
  return {
    command: {
      kind: 'companion-state',
      generation,
      ...(petName === undefined ? {} : { petName }),
      ...(mood === undefined ? {} : { mood }),
      ...(vitals === undefined ? {} : { vitals }),
      ...(resting === undefined ? {} : { resting }),
      ...(activity === undefined ? {} : { activity }),
      ...(moodLabel === undefined ? {} : { moodLabel }),
      ...(anger === undefined ? {} : { anger }),
      ...(primarySide === undefined ? {} : { primarySide }),
      ...(vibePreset === undefined ? {} : { vibePreset }),
      ...(fullscreenSuppressed === undefined ? {} : { fullscreenSuppressed }),
      ...(silent === undefined ? {} : { silent }),
    },
    ...(primarySide === undefined ? {} : { primarySide }),
  }
}

export function validateSpeakingCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'speaking' }> {
  if (typeof input.speaking !== 'boolean') throw new TypeError('invalid pet speaking state')
  const level = input.level
  if (level !== undefined && (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > 1)) {
    throw new TypeError('invalid pet output level')
  }
  const rawCaption = input.caption === undefined ? undefined : object(input.caption, ['id', 'text'])
  const caption = rawCaption === undefined ? undefined : {
    id: text(rawCaption.id, 'caption id', 128),
    ...(rawCaption.text === undefined ? {} : { text: text(rawCaption.text, 'caption text', 256) }),
  }
  return {
    kind: 'speaking',
    generation,
    speaking: input.speaking,
    ...(level === undefined ? {} : { level }),
    ...(caption === undefined ? {} : { caption }),
  }
}

export function validateBehaviorCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'behavior' }> {
  const frequency = object(input.frequency, ['idle', 'turn', 'move', 'action'])
  const physics = object(input.physics, ['gravity', 'elasticity', 'friction', 'force', 'topBounce', 'petCollision',
    'collisionShake', 'tiltGravity', 'shakeThrow'])
  const number = (value: unknown, label: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError(`invalid pet behavior ${label}`)
    return value
  }
  const flag = (value: unknown, label: string): boolean => {
    if (typeof value !== 'boolean') throw new TypeError(`invalid pet behavior ${label}`)
    return value
  }
  const switches = object(input.switches, ['clickSound', 'notifications', 'lockScreen', 'tray'])
  let home: Extract<PetDesktopCommand, { kind: 'behavior' }>['home']
  if (input.home !== undefined) {
    const raw = object(input.home, ['anchor', 'offsetX', 'offsetY'])
    const anchor = raw.anchor
    if (anchor !== 'top-left' && anchor !== 'top-right' && anchor !== 'bottom-left'
      && anchor !== 'bottom-right') throw new TypeError('invalid pet home anchor')
    if (!Number.isSafeInteger(raw.offsetX) || !Number.isSafeInteger(raw.offsetY)
      || (raw.offsetX as number) < 0 || (raw.offsetY as number) < 0) throw new TypeError('invalid pet home offsets')
    home = { anchor, offsetX: raw.offsetX as number, offsetY: raw.offsetY as number }
  }
  const resolvedSwitches = {
    clickSound: flag(switches.clickSound, 'clickSound'),
    notifications: flag(switches.notifications, 'notifications'),
    lockScreen: flag(switches.lockScreen, 'lockScreen'),
    tray: flag(switches.tray, 'tray'),
  }
  return {
    kind: 'behavior',
    generation,
    frequency: {
      idle: number(frequency.idle, 'idle'),
      turn: number(frequency.turn, 'turn'),
      move: number(frequency.move, 'move'),
      action: number(frequency.action, 'action'),
    },
    physics: {
      gravity: number(physics.gravity, 'gravity'),
      elasticity: number(physics.elasticity, 'elasticity'),
      friction: number(physics.friction, 'friction'),
      force: number(physics.force, 'force'),
      topBounce: flag(physics.topBounce, 'topBounce'),
      petCollision: flag(physics.petCollision, 'petCollision'),
      collisionShake: flag(physics.collisionShake, 'collisionShake'),
      tiltGravity: flag(physics.tiltGravity, 'tiltGravity'),
      shakeThrow: flag(physics.shakeThrow, 'shakeThrow'),
    },
    switches: resolvedSwitches,
    fixed: flag(input.fixed, 'fixed'),
    ...(home === undefined ? {} : { home }),
  }
}

export function validateDropFilesEvent(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopEvent, { type: 'drop-files' }> {
  if (!Array.isArray(input.paths) || input.paths.length > 8) {
    throw new TypeError('invalid pet drop-files paths')
  }
  const paths = input.paths.map((entry: unknown) => {
    if (
      typeof entry !== 'string'
      || entry.length === 0
      || entry.length > 4096
      || hasControlCharacter(entry)
      || !isAbsolute(entry)
    ) {
      throw new TypeError('invalid pet drop-files path')
    }
    let stat: ReturnType<typeof lstatSync>
    try { stat = lstatSync(entry) } catch (_statErr) {
      // 文件不存在或不可访问时拒绝。
      throw new TypeError('invalid pet drop-files path')
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new TypeError('pet drop-files requires regular files')
    }
    return entry
  })
  let inlineImages: PetDroppedInlineImage[] | undefined
  if (input.inlineImages !== undefined) {
    if (!Array.isArray(input.inlineImages) || input.inlineImages.length > 8) {
      throw new TypeError('invalid pet drop-files inlineImages')
    }
    let totalInlineBytes = 0
    const maxInlineBytes = 600 * 1024
    inlineImages = input.inlineImages.map((rawImg: unknown): PetDroppedInlineImage => {
      const item = object(rawImg, ['name', 'mime', 'dataBase64'])
      const imgName = text(item.name, 'inline image name', 256)
      const mime = item.mime
      if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') {
        throw new TypeError('invalid pet drop-files inline image mime')
      }
      const base64 = item.dataBase64
      if (
        typeof base64 !== 'string'
        || base64.length === 0
        || base64.length > Math.ceil(maxInlineBytes / 3) * 4
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(base64)
      ) {
        throw new TypeError('invalid pet drop-files inline image base64')
      }
      const decoded = Buffer.from(base64, 'base64')
      totalInlineBytes += decoded.byteLength
      if (decoded.byteLength === 0 || totalInlineBytes >= maxInlineBytes) {
        throw new TypeError('pet drop-files inline images exceed 600KB budget')
      }
      return { name: imgName, mime, dataBase64: base64 }
    })
  }
  let inlineText: string | undefined
  if (input.inlineText !== undefined) {
    if (typeof input.inlineText !== 'string' || input.inlineText.length > 8192 || hasControlCharacter(input.inlineText, true)) {
      throw new TypeError('invalid pet drop-files inlineText')
    }
    inlineText = input.inlineText
  }
  let mode: 'ask' | 'kb' | 'organize' | undefined
  if (input.mode !== undefined) {
    if (input.mode !== 'ask' && input.mode !== 'kb' && input.mode !== 'organize') {
      throw new TypeError('invalid pet drop-files mode')
    }
    mode = input.mode
  }
  const hasImages = inlineImages !== undefined && inlineImages.length > 0
  const hasText = inlineText !== undefined && inlineText.trim().length > 0
  if (paths.length === 0 && !hasImages && !hasText) {
    throw new TypeError('empty pet drop-files payload')
  }
  return {
    type: 'drop-files',
    generation,
    paths,
    ...(hasImages && inlineImages !== undefined ? { inlineImages } : {}),
    ...(inlineText !== undefined ? { inlineText } : {}),
    ...(mode === undefined ? {} : { mode }),
  }
}

export function validateTodoRequestPayload(rawRequest: unknown): PetTodoRequest {
  const raw = object(rawRequest, ['action', 'id', 'text', 'dueAt', 'patch', 'expectedUpdatedAt'])
  const due = (value: unknown): number | null => {
    if (value === null || (typeof value === 'number' && Number.isFinite(value))) return value
    throw new TypeError('invalid todo dueAt')
  }
  const expected = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('invalid todo version')
    return value
  }
  if (raw.action === 'list') return { action: 'list' }
  if (raw.action === 'add') return { action: 'add', text: todoText(raw.text), dueAt: due(raw.dueAt) }
  if (raw.action === 'remove') {
    return { action: 'remove', id: text(raw.id, 'todo id', 256), expectedUpdatedAt: expected(raw.expectedUpdatedAt) }
  }
  if (raw.action === 'update') {
    const patch = object(raw.patch, ['text', 'dueAt', 'done'])
    if (patch.done !== undefined && typeof patch.done !== 'boolean') throw new TypeError('invalid todo done')
    return {
      action: 'update',
      id: text(raw.id, 'todo id', 256),
      expectedUpdatedAt: expected(raw.expectedUpdatedAt),
      patch: {
        ...(patch.text === undefined ? {} : { text: todoText(patch.text) }),
        ...(patch.dueAt === undefined ? {} : { dueAt: due(patch.dueAt) }),
        ...(patch.done === undefined ? {} : { done: patch.done }),
      },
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
  if (value === undefined) return undefined
  const item = object(value, ['tone', 'label'])
  if (item.tone !== 'green' && item.tone !== 'dark') {
    throw new TypeError('invalid pet bubble capsule tone')
  }
  return {
    tone: item.tone,
    label: text(item.label, 'bubble capsule label', 80),
  }
}

export function validateWalkToCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'walk-to' }> {
  const coordinate = (value: unknown, label: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 0x7fffffff) {
      throw new TypeError(`invalid pet walk-to ${label}`)
    }
    return value
  }
  const x = coordinate(input.x, 'x')
  const y = coordinate(input.y, 'y')
  const clip = input.clip === undefined ? undefined : canonical(input.clip, 'walk-to clip')
  let returnAfterMs: number | undefined
  if (input.returnAfterMs !== undefined) {
    if (typeof input.returnAfterMs !== 'number' || !Number.isFinite(input.returnAfterMs)
      || input.returnAfterMs < 0 || input.returnAfterMs > 3_600_000) {
      throw new TypeError('invalid pet walk-to returnAfterMs')
    }
    returnAfterMs = input.returnAfterMs
  }
  const taskId = input.taskId === undefined ? undefined : text(input.taskId, 'walk-to taskId', 128)
  let priority: 'foreground' | 'background' | undefined
  if (input.priority !== undefined) {
    if (input.priority !== 'foreground' && input.priority !== 'background') {
      throw new TypeError('invalid pet walk-to priority')
    }
    priority = input.priority
  }
  return {
    kind: 'walk-to',
    generation,
    x,
    y,
    ...(clip === undefined ? {} : { clip }),
    ...(returnAfterMs === undefined ? {} : { returnAfterMs }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(priority === undefined ? {} : { priority }),
  }
}

export function validateEdgePeekCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'edge-peek' }> {
  if (typeof input.enabled !== 'boolean') {
    throw new TypeError('invalid pet edge-peek enabled')
  }
  let side: 'left' | 'right' | 'auto' | undefined
  if (input.side !== undefined) {
    if (input.side !== 'left' && input.side !== 'right' && input.side !== 'auto') {
      throw new TypeError('invalid pet edge-peek side')
    }
    side = input.side
  }
  return {
    kind: 'edge-peek',
    generation,
    enabled: input.enabled,
    ...(side === undefined ? {} : { side }),
  }
}

export function validateWindowSupervisorCommand(
  input: Record<string, unknown>,
  generation: number,
): Extract<PetDesktopCommand, { kind: 'window-supervisor' }> {
  if (typeof input.enabled !== 'boolean') {
    throw new TypeError('invalid pet window-supervisor enabled')
  }
  return {
    kind: 'window-supervisor',
    generation,
    enabled: input.enabled,
  }
}
