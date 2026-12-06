/** 唯一桌宠拥有者；format2集合与候选切形各有提交时刻。 */
import { randomUUID } from 'node:crypto'
import { readFileSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetAssets } from './assets.ts'
import { stripToolCallMarkup } from './ephemeral-chat.ts'
import { PlaybackStore } from './playback.ts'
import { resolveLimits } from './config.ts'
import {
  applyMoodLabel as sanitizeMoodLabel,
  automaticWhisperSettings,
  buildStartupGreeting,
  desktopInteractionSettings,
  isValidVibePreset,
  normalizeVoiceHotkey,
  object,
  parseState,
  proactiveChatSettings,
  pruneSurfacedDigestIds,
  startupGreetingSettings,
  text,
  updateState,
} from './state.ts'
import { AutomaticWhisperLease } from './automatic-whisper-lease.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import type { PetState } from './state.ts'
import { backupFormat1, initialCollection, LEGACY_PET_ID, parseCollection, parsePetId } from './collection.ts'
import type { PetCollectionRead, PetCollectionState } from './collection.ts'
import type { ValidatedAppearance } from './appearance.ts'
import type {
  PetAsset, PetBubbleAction, PetBubbleCapsule, PetCatalog, PetChatReplyView, PetCollectionView, PetCommandId,
  PetCustomAppearance, PetDesktopInteractionConfig, PetId, PetImportFile, PetLimits, PetProactiveChatConfig,
  PetUpdate, PetVibePreset, PetView, PetWhisperView, PlaybackOutcome, PlaybackRecord, PlaybackReport,
} from './types.ts'
import { arbitrateWork, arbitrateWorkSessions, WORK_TERMINAL_KEEP_MS, type PetWorkEntry, type PetWorkState } from './work.ts'
import { hasRecentWhisper, isRepeatedWhisper, parseWhisperOutput } from './whisper-output.ts'

/** 以已验证的常驻形象登记阶段 1，保留独立的成长开关与形象修订。 */
function initializeStandingStage(state: PetState, appearance: Pick<ValidatedAppearance, 'id' | 'version'>): PetState {
  const stage = { id: 'stage-1', label: '阶段 1', appearanceId: appearance.id, appearanceVersion: appearance.version }
  return { ...state, growth: { ...state.growth, stages: [stage], currentStageId: stage.id } }
}

const PET_WRITER_WAIT_MS = 10_000

function provisionBuiltin(state: PetState, appearance: ValidatedAppearance): PetState {
  return initializeStandingStage(updateState(state, {
    appearance: { id: appearance.id, version: appearance.version }, enabled: true,
  }), appearance)
}

interface Pending {
  requestId: string
  expected: number
  next: PetState & { appearance: NonNullable<PetState['appearance']> }
  appearance: ValidatedAppearance
  origin: 'growth' | 'appearance'
  phase: 'prepared' | 'committing'
  revoked: boolean
  releaseAsset(): void
}
function replacePending(runtime: PetRuntime, next?: Pending): void {
  const previous = runtime.pending
  runtime.pending = next
  previous?.releaseAsset()
}

interface WhisperRequest {
  token: symbol
  agent: Agent
  session: Session
  requestId: string
  message: UserMessage
  expiresAt: number
  generation: number
  turn?: number
  lastEventSeq?: number
  turnState?: { turn: number; inputs: number; matches: boolean; output?: string }
  imageName?: string
  result?: PetWhisperView
  controller?: AbortController
  timer?: ReturnType<typeof setTimeout>
}
interface ChatSessionState {
  lastSeq?: number
  pendingRequestIds: string[]
  activeTurn?: {
    turn: number
    requestIds: string[]
    assistantText?: string
  } | undefined
}

interface PetRuntime {
  state: PetState
  appearance: ValidatedAppearance | null
  pending: Pending | undefined
  command: PlaybackRecord | null
  generation: number
  ready: boolean
  moodLabel?: string | undefined
  userSleeping?: boolean | undefined
  lastInteractionAt?: number | undefined
  lastInteractionKind?: string | undefined
  userInteraction?: { generation: number; sleepOrdinal: number; gestureOrdinal: number; feedingPlayback?: string }
  writing: boolean
  whisper: WhisperRequest | undefined
  notice?: { result: PetWhisperView; expiresAt: number; timer?: ReturnType<typeof setTimeout> | undefined } | undefined
  lastWhisperBySession: WeakMap<Session, string>
  playback: PlaybackStore
  observers: Set<() => void>
}
const terminal = ['ended', 'failed', 'cancelled'] as const
const watcherRetryMs = [100, 250, 500] as const
const watcherPollMs = 5000
const stateReadRetryMs = [25, 50, 100] as const
const transientReadErrors = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOENT', 'EPERM'])
/** 本地点击/轮换动作不归属任何会话；工具动作仍携带调用它的真实根会话。 */
export const PET_OWNER_SESSION = brandString<SessionId>('avenlo-pet-owner')

// 拒绝 ASCII 控制字符，防止异常文件名或形态标识写入持久层。
function hasAsciiControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const SPOKEN_TAG_RE = /<spoken>([\s\S]*?)<\/spoken>/i
const CODE_FENCE_RE = /```[\s\S]*?```/g

function sanitizeReplyText(value: string, keepNewlines: boolean): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code === 0x0d) continue
    if (keepNewlines && code === 0x0a) {
      out += '\n'
    } else if (code <= 0x1f || code === 0x7f) {
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

function truncateCodePoints(value: string, maxPoints: number): string {
  const points = Array.from(value)
  if (points.length <= maxPoints) return value
  return `${points.slice(0, Math.max(1, maxPoints - 1)).join('').trimEnd()}…`
}

const SILENT_NOTICE_MAX_CHARS = 140
const SILENT_NOTICE_MAX_BYTES = 512

function fitSilentNoticeText(
  value: string,
  maxChars = SILENT_NOTICE_MAX_CHARS,
  maxBytes = SILENT_NOTICE_MAX_BYTES,
): string {
  const points = Array.from(value)
  if (points.length <= maxChars && Buffer.byteLength(value) <= maxBytes) return value
  const capped = points.slice(0, Math.max(1, maxChars - 1))
  while (capped.length > 0 && Buffer.byteLength(`${capped.join('').trimEnd()}…`) > maxBytes) {
    capped.pop()
  }
  return capped.length === 0 ? '…' : `${capped.join('').trimEnd()}…`
}

/**
 * Extract a concise pet quick-chat reply (`<= 140` code points): prefers `<spoken>...</spoken>`
 * when present, otherwise strips code fences and markdown to take the first 1–2 plain sentences.
 * @param raw - Raw assistant reply text.
 * @returns Concise display-ready reply string, or `undefined` when empty or skipped.
 */
export function extractPetChatReplyText(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleanSource = stripToolCallMarkup(raw)
  if (!cleanSource) return undefined
  const spokenMatch = SPOKEN_TAG_RE.exec(cleanSource)
  const spokenBody = spokenMatch?.[1]
  if (spokenBody !== undefined) {
    const cleaned = sanitizeReplyText(stripToolCallMarkup(spokenBody), false)
      .replace(/<\/?spoken>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned && cleaned !== '[SKIP]') {
      return truncateCodePoints(cleaned, 140)
    }
  }
  const stripped = cleanSource
    .replace(CODE_FENCE_RE, '\n')
    .replace(/<\/?spoken>/gi, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/gm, '')
    .replace(/[`*_~]+/g, '')
  const lines = sanitizeReplyText(stripped, true)
    .split(/\n+/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => line.length > 0 && line !== '[SKIP]')
  const sentences: string[] = []
  for (const line of lines) {
    const parts = line.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [line]
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed.length > 0 && trimmed !== '[SKIP]') sentences.push(trimmed)
    }
  }
  const first = sentences[0]
  if (first === undefined) return undefined
  let combined = truncateCodePoints(first, 140)
  const second = sentences[1]
  if (second !== undefined && Array.from(first).length <= 140) {
    const joiner = /[。！？!?；;：:]$/.test(first) ? '' : '。'
    const spacer = /^[A-Za-z0-9]/.test(second) ? ' ' : ''
    const candidate = `${first}${joiner}${spacer}${second}`
    if (Array.from(candidate).length <= 140) {
      combined = candidate
    }
  }
  return combined
}

function sanitizeBubbleActions(actions: readonly PetBubbleAction[] | undefined): PetBubbleAction[] | undefined {
  if (actions === undefined) return undefined
  if (!Array.isArray(actions) || actions.length > 3) return undefined
  const entries = actions as readonly unknown[]
  if (entries.length === 0) return []
  const validated: PetBubbleAction[] = []
  for (const rawItem of entries) {
    if (typeof rawItem !== 'object' || rawItem === null) return undefined
    const item = rawItem as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (!id || id.length > 64 || hasAsciiControl(id)) return undefined
    if (!label || label.length > 32 || hasAsciiControl(label)) return undefined
    const rawSession = item.sessionId
    if (rawSession !== undefined && typeof rawSession !== 'string') return undefined
    const sessionId = rawSession === undefined ? undefined : rawSession.trim()
    if (sessionId !== undefined && (!sessionId || sessionId.length > 128 || hasAsciiControl(sessionId))) {
      return undefined
    }
    const rawDraft = item.draft
    if (rawDraft !== undefined && typeof rawDraft !== 'string') return undefined
    const draft = rawDraft === undefined ? undefined : rawDraft.trim()
    if (draft !== undefined && (!draft || draft.length > 512 || hasAsciiControl(draft))) {
      return undefined
    }
    validated.push({
      id,
      label,
      ...(item.primary === true ? { primary: true } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(draft === undefined ? {} : { draft }),
    })
  }
  return validated
}

/** 一个 Host 对应一个 Store；上一有效形态只在实际解码确认后替换，并维护桌宠运行时状态、动作队列与持久化存储。 */
export class PetStore {
  private readonly runtimes = new Map<PetId, PetRuntime>()
  private readonly startupGreetedPets = new Set<PetId>()
  private readonly recentWhispers: string[] = []
  private readonly recentWhispersBySession = new WeakMap<Session, string[]>()
  private readonly greetingCursorByPet = new Map<PetId, number>()
  private readonly chatSessions = new Map<string, ChatSessionState>()
  private readonly trackedChatInputs = new Map<string, { sessionId: SessionId; createdAt: number }>()
  private readonly emittedChatReplies = new Set<string>()
  private readonly chatReplyObservers = new Set<(reply: PetChatReplyView) => void>()
  private readonly verifiedPetMessages = new Map<
    string,
    Map<string, { readonly requestId: string; readonly text: string; readonly at: number }>
  >()
  private readonly silentNoticeObservers = new Set<(notice: {
    readonly petId: PetId
    readonly sessionId: SessionId
    readonly text: string
    readonly at: number
    readonly noticeId?: string
  }) => void>()
  private disposed = false
  private closing = false
  private closeTask: Promise<void> | undefined
  private readonly work = new Map<string, PetWorkEntry>()
  private readonly workHasTodoTask = new Set<string>()
  private workExpiryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly observers = new Set<() => void>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly assets: PetAssets
  private readonly syncAbort = new AbortController()
  private watcher: FSWatcher | undefined
  private watcherTimer: ReturnType<typeof setTimeout> | undefined
  private watcherRetries = 0
  private refreshTask: Promise<void> | undefined
  private refreshAgain = false
  private refreshFailure: Error | undefined
  private persistedBytes: Buffer
  /** Validated capacity and size limits for this store instance. */
  readonly limits: PetLimits

  private constructor(
    private readonly path: string, private collection: PetCollectionState, limits: PetLimits,
    appearances: ReadonlyMap<PetId, ValidatedAppearance | null>, persistedBytes: Buffer,
  ) {
    this.limits = limits
    this.persistedBytes = Buffer.from(persistedBytes)
    this.assets = new PetAssets(join(dirname(path), 'assets'), limits)
    for (const [key, state] of Object.entries(collection.pets)) {
      const id = parsePetId(key), appearance = appearances.get(id)
      if (appearance === undefined) throw new Error('pet: missing loaded appearance')
      this.runtimes.set(id, this.createRuntime(state, appearance))
    }
    this.assertCollectionBudget(collection)
    for (const runtime of this.runtimes.values()) this.assertBudget(this.runtimeView(runtime))
  }
  private createRuntime(state: PetState, appearance: ValidatedAppearance | null): PetRuntime {
    return { state, appearance, pending: undefined, command: null, generation: 1, ready: false, writing: false, whisper: undefined,
      lastWhisperBySession: new WeakMap(),
      playback: new PlaybackStore({ now: Date.now, keepMs: this.limits.playbackKeepMs, maxRecords: this.limits.maxPlaybackRecords }),
      observers: new Set() }
  }
  private static async loadAppearances(collection: PetCollectionState, assets: PetAssets): Promise<Map<PetId, ValidatedAppearance | null>> {
    const loaded = new Map<string, ValidatedAppearance>(), result = new Map<PetId, ValidatedAppearance | null>()
    for (const [key, state] of Object.entries(collection.pets)) {
      const id = parsePetId(key), selected = state.appearance
      if (selected === null) { result.set(id, null); continue }
      const cacheKey = JSON.stringify([selected.id, selected.version])
      let appearance = loaded.get(cacheKey)
      if (appearance === undefined) { appearance = await assets.load(selected.id, selected.version); loaded.set(cacheKey, appearance) }
      result.set(id, appearance)
    }
    return result
  }
  /**
   * Open the local pet collection while preserving existing durable settings.
   * @param path 产品拥有者的绝对pet.json路径。
   * @param config 有界预算与可选首次大肥鱼预置开关。
   * @returns 已验证的设定；损坏明确失败而不覆盖。
   */
  static async open(path: string, config: Partial<PetLimits> & { autoProvisionBuiltin?: boolean } = {}): Promise<PetStore> {
    if (!isAbsolute(path)) throw new Error('pet: absolute state path required')
    const limits = resolveLimits(config)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const assets = new PetAssets(join(dirname(path), 'assets'), limits)
    const provisionAbort = new AbortController()
    const opened = await withFileLock(path, async () => {
      let raw: Buffer
      try { raw = await readFile(path) } catch (error) {
        if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) throw error
        const initial = initialCollection()
        let defaultAppearance: ValidatedAppearance | null = null
        if (config.autoProvisionBuiltin === true) {
          defaultAppearance = await assets.installBuiltin(provisionAbort.signal)
          const seedPet = initial.state.pets[LEGACY_PET_ID]
          if (seedPet !== undefined) {
            initial.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, defaultAppearance)
          }
        }
        const bytes = Buffer.from(JSON.stringify(initial.state) + '\n')
        const store = new PetStore(path, initial.state, limits, new Map([[LEGACY_PET_ID, defaultAppearance]]), bytes)
        await writeFileAtomic(path, bytes, { mode: 0o600, dirMode: 0o700 })
        return store
      }
      const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      const input = object(decoded)
      const migrated = input.format === 1
      const collection = migrated
        ? parseCollection({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: input } }, limits)
        : parseCollection(decoded, limits)
      const petKeys = Object.keys(collection.state.pets)
      const seedPet = collection.state.pets[LEGACY_PET_ID]
      const untouchedDefault = config.autoProvisionBuiltin === true
        && collection.state.revision === 0
        && petKeys.length === 1
        && petKeys[0] === LEGACY_PET_ID
        && seedPet?.revision === 0
        && seedPet.growth.stages.length === 0
      if (untouchedDefault && seedPet.appearance === null && !seedPet.enabled) {
        const builtin = await assets.installBuiltin(provisionAbort.signal)
        collection.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, builtin)
        const provisionedBytes = Buffer.from(JSON.stringify(collection.state) + '\n')
        const store = new PetStore(path, collection.state, limits, new Map([[LEGACY_PET_ID, builtin]]), provisionedBytes)
        if (migrated) await backupFormat1(path, raw)
        await writeFileAtomic(path, provisionedBytes, { mode: 0o600, dirMode: 0o700 })
        return store
      }
      const appearances = await PetStore.loadAppearances(collection.state, assets)
      const installed = appearances.get(LEGACY_PET_ID)
      const addStage = untouchedDefault && installed?.id === 'dsh-pet-original' && installed.version === 'c253868-1'
      const rawPets = { ...collection.rawPets }
      if (addStage) {
        const withStage = initializeStandingStage(seedPet, installed)
        collection.state.pets[LEGACY_PET_ID] = withStage
        rawPets[LEGACY_PET_ID] = { ...object(rawPets[LEGACY_PET_ID]), growth: withStage.growth }
      }
      const changed = migrated || addStage
      const bytes = changed ? Buffer.from(JSON.stringify({ ...collection.state, pets: rawPets }) + '\n') : raw
      const store = new PetStore(path, collection.state, limits, appearances, bytes)
      if (migrated) await backupFormat1(path, raw)
      if (changed) await writeFileAtomic(path, bytes, { mode: 0o600, dirMode: 0o700 })
      return store
    }, { waitMs: PET_WRITER_WAIT_MS })
    try {
      opened.startWatcher()
      await opened.refreshFromDisk(opened.syncAbort.signal)
      return opened
    } catch (error) { await opened.close(); throw error }
  }
  private live(): void { if (this.disposed || this.closing) throw new Error('pet store disposed or closing') }
  private notify(observers: ReadonlySet<() => void>): void {
    for (const observer of [...observers]) {
      try { observer() }
      catch (_error) { process.emitWarning('pet: observer callback failed') }
    }
  }
  private startWatcher(): void {
    if (this.disposed || this.closing) return
    const expected = basename(this.path)
    const openedAt = performance.now()
    try {
      const watcher = watch(dirname(this.path), { persistent: false }, (_event, filename) => {
        if (this.watcher !== watcher) return
        if (filename !== null) {
          const actual = process.platform === 'win32' ? filename.toLowerCase() : filename
          const target = process.platform === 'win32' ? expected.toLowerCase() : expected
          if (actual !== target && !(actual.startsWith(`${target}.`) && actual.endsWith('.tmp'))) return
        }
        this.requestRefresh()
      })
      this.watcher = watcher
      watcher.on('error', () => {
        if (this.watcher !== watcher) return
        this.stopWatcher()
        if (performance.now() - openedAt >= watcherPollMs) this.watcherRetries = 0
        this.scheduleWatcherRecovery()
      })
    } catch {
      this.scheduleWatcherRecovery()
    }
  }
  private scheduleWatcherRecovery(): void {
    if (this.disposed || this.closing) return
    const delay = watcherRetryMs[this.watcherRetries]
    if (delay !== undefined) this.watcherRetries++
    this.watcherTimer = setTimeout(() => {
      this.watcherTimer = undefined
      this.requestRefresh()
      if (delay !== undefined) this.startWatcher()
      else this.scheduleWatcherRecovery()
    }, delay ?? watcherPollMs)
    this.watcherTimer.unref()
  }
  private stopWatcher(): void {
    const watcher = this.watcher
    this.watcher = undefined
    watcher?.close()
    clearTimeout(this.watcherTimer)
    this.watcherTimer = undefined
  }
  private markRefreshFailure(error: unknown): void {
    const firstFailure = this.refreshFailure === undefined
    this.refreshFailure = new Error('pet: external synchronization failed', { cause: error })
    if (!firstFailure) return
    for (const runtime of this.runtimes.values()) this.notify(runtime.observers)
    this.notify(this.observers)
  }
  private requestRefresh(): void {
    if (this.disposed || this.closing) return
    if (this.refreshTask !== undefined) { this.refreshAgain = true; return }
    const task = this.refreshFromDisk(this.syncAbort.signal)
    this.refreshTask = task
    void task.catch((error: unknown) => { if (!this.disposed && !this.closing) this.markRefreshFailure(error) }).finally(() => {
      if (this.refreshTask === task) this.refreshTask = undefined
      if (this.refreshAgain && !this.disposed && !this.closing) { this.refreshAgain = false; this.requestRefresh() }
    })
  }
  private async refreshFromDisk(signal: AbortSignal): Promise<void> {
    await this.locked(signal, async () => {})
  }
  private currentBytes(): Buffer {
    if (this.refreshFailure !== undefined) {
      if (this.refreshTask === undefined) this.requestRefresh()
      throw this.refreshFailure
    }
    try { return readFileSync(this.path) }
    catch (error) {
      if (this.refreshTask === undefined) this.requestRefresh()
      throw new Error('pet: external state unavailable; refresh required', { cause: error })
    }
  }
  private needsPetRefresh(petId: PetId): boolean {
    this.live()
    const bytes = this.currentBytes()
    if (bytes.equals(this.persistedBytes)) {
      return false
    }
    this.requestRefresh()
    let collection: PetCollectionRead
    try { collection = parseCollection(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), this.limits) }
    catch (error) { throw new Error('pet: invalid external state', { cause: error }) }
    this.assertCollectionBudget(collection.state)
    const runtime = this.runtimes.get(petId), current = collection.state.pets[petId]
    return runtime === undefined || current === undefined || JSON.stringify(runtime.state) !== JSON.stringify(current)
  }
  private requireFreshCollection(): void {
    this.live()
    const bytes = this.currentBytes()
    if (!bytes.equals(this.persistedBytes)) {
      this.requestRefresh()
      throw new Error('pet: external collection state stale; refresh pending')
    }
  }
  private runtime(petId: PetId): PetRuntime {
    this.live()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) throw new Error('pet: external pet state stale; refresh pending')
    const runtime = this.runtimes.get(id)
    if (runtime === undefined) throw new Error('pet: unknown or removed pet')
    return runtime
  }
  /**
   * Follow changes to the current pet collection.
   * @param listener 本Store变化通知。
   * @returns 退订函数。
   */
  subscribe(listener: () => void): () => void {
    this.live()
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }
  /**
   * Subscribe to state changes for one selected pet.
   * @param petId 订阅的宠物。
   * @param listener 此宠或其共享工作状态变化通知。
   * @returns 退订函数。
   */
  subscribePet(petId: PetId, listener: () => void): () => void {
    return this.observePet(this.runtime(petId), listener)
  }
  private observePet(runtime: PetRuntime, listener: () => void): () => void {
    runtime.observers.add(listener)
    return () => { runtime.observers.delete(listener) }
  }
  /**
   * Subscribe after obtaining a refreshed snapshot of the selected pet.
   * @param petId 目标宠物。
   * @param listener 状态变化通知。
   * @param signal 取消信号。
   * @returns 已同步宠物的退订函数。
   */
  async subscribePetFresh(petId: PetId, listener: () => void, signal: AbortSignal): Promise<() => void> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      if (runtime === undefined) throw new Error('pet: unknown or removed pet')
      return this.observePet(runtime, listener)
    })
  }
  /**
   * Read a refreshed view of the selected pet.
   * @param petId 目标宠物。
   * @param signal 取消信号。
   * @returns 同步后的视图，已删除时返回 null。
   */
  async readPetView(petId: PetId, signal: AbortSignal): Promise<PetView | null> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      return runtime === undefined ? null : this.runtimeView(runtime)
    })
  }
  /**
   * Retire the matching renderer lease for the selected pet.
   * @param petId 目标宠物。
   * @param generation 窗口代次。
   * @param signal 取消信号。
   * @returns 同步后的视图，已删除时返回 null。
   */
  async detachPetRenderer(petId: PetId, generation: number, signal: AbortSignal): Promise<PetView | null> {
    return this.locked(signal, () => Object.hasOwn(this.collection.pets, petId) ? this.rendererDetachedFor(petId, generation) : null)
  }
  /**
   * Read the transient chatter state for the selected pet.
   * @param petId 目标宠物。
   * @param signal 取消信号。
   * @returns 宠物存在状态及同步后的短句。
   */
  async readPetWhisper(petId: PetId, signal: AbortSignal): Promise<{ exists: false } | { exists: true; value: PetWhisperView | null }> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      return runtime === undefined ? { exists: false } : { exists: true, value: this.runtimeWhisper(runtime) }
    })
  }
  /** 等待本Store拥有的持久操作收口；调用方先中止操作生命周期。 */
  async idle(): Promise<void> { while (this.operations.size > 0) await Promise.allSettled([...this.operations]) }
  /** 停止监听及新操作，等待已接受的持久操作收口后释放运行态；重复调用共用完成结果。 */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.stopWatcher()
    this.syncAbort.abort(new Error('pet store closing'))
    for (const runtime of this.runtimes.values()) this.clearWhisper(runtime, 'deferred')
    this.closeTask = (async () => { await this.idle(); this.dispose() })()
    return this.closeTask
  }
  private changedPet(runtime: PetRuntime): void {
    this.assertBudget(this.runtimeView(runtime))
    this.notify(runtime.observers)
    this.notify(this.observers)
  }
  private changedWork(): void {
    let unavailable = false
    for (const runtime of this.runtimes.values()) {
      try { this.runtimeView(runtime) }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'pet: work view byte limit') throw error
        unavailable = true
      }
    }
    for (const runtime of this.runtimes.values()) this.notify(runtime.observers)
    this.notify(this.observers)
    if (unavailable) process.emitWarning('pet: work view byte limit')
  }
  private changedCollection(): void { this.notify(this.observers) }
  private changedWhisper(runtime: PetRuntime): void {
    this.notify(runtime.observers)
    this.notify(this.observers)
  }
  private removeWhisperInput(request: WhisperRequest): void {
    if (request.turn !== undefined) return
    const queued = [...request.agent.inbox.nextTurn, ...request.agent.inbox.nextStep].find(message => message.id === request.message.id)
    if (queued !== undefined && isDeepStrictEqual(queued, request.message)) request.agent.inbox.remove(request.message.id)
  }
  private rememberWhisper(line: string, session?: Session): void {
    const pushBounded = (list: string[]): void => {
      const idx = list.indexOf(line)
      if (idx >= 0) list.splice(idx, 1)
      list.unshift(line)
      if (list.length > 6) list.length = 6
    }
    pushBounded(this.recentWhispers)
    if (session !== undefined) {
      let scoped = this.recentWhispersBySession.get(session)
      if (scoped === undefined) {
        scoped = []
        this.recentWhispersBySession.set(session, scoped)
      }
      pushBounded(scoped)
    }
  }
  /**
   * Read the most recent published whisper lines across all pets (bounded to at most 6).
   * @param limit - Maximum number of entries to return.
   * @returns Read-only slice of recent whisper lines.
   */
  recentWhisperLines(limit = 6): readonly string[] {
    return this.recentWhispers.slice(0, Math.max(0, Math.min(6, limit)))
  }
  /**
   * Read the most recent published whisper lines scoped to a single Session.
   * @param session - Target Session whose history isolates prompt context.
   * @param limit - Maximum number of entries to return.
   * @returns Read-only slice of recent whisper lines from that Session.
   */
  recentWhisperLinesFor(session: Session, limit = 6): readonly string[] {
    const scoped = this.recentWhispersBySession.get(session) ?? []
    return scoped.slice(0, Math.max(0, Math.min(6, limit)))
  }
  private clearNotice(runtime: PetRuntime): void {
    if (runtime.notice?.timer !== undefined) clearTimeout(runtime.notice.timer)
    delete runtime.notice
  }
  private clearWhisper(runtime: PetRuntime, removal: 'now' | 'deferred' | 'none'): boolean {
    if (removal === 'deferred') this.clearNotice(runtime)
    const request = runtime.whisper
    if (request === undefined) return false
    runtime.whisper = undefined
    request.controller?.abort()
    if (request.timer !== undefined) clearTimeout(request.timer)
    if (removal === 'now') this.removeWhisperInput(request)
    else if (removal === 'deferred' && request.turn === undefined) {
      // Session observers cannot append reentrantly; queued removal follows the current stack.
      const task = Promise.resolve().then(() => { this.removeWhisperInput(request) })
      this.operations.add(task)
      void task.catch((error: unknown) => { process.emitWarning(`pet: queued whisper could not be removed: ${String(error)}`) })
        .finally(() => { this.operations.delete(task) })
    }
    return true
  }
  private scheduleWhisperExpiry(runtime: PetRuntime, request: WhisperRequest): void {
    const delay = Math.min(2_147_483_647, Math.max(0, request.expiresAt - Date.now()))
    request.timer = setTimeout(() => {
      if (runtime.whisper !== request) return
      if (request.expiresAt > Date.now()) { this.scheduleWhisperExpiry(runtime, request); return }
      this.clearWhisper(runtime, 'deferred')
      this.changedWhisper(runtime)
    }, delay)
    request.timer.unref()
  }
  /**
   * 为一个 live 根会话登记运行期请求；调用方在登记成功后向同一 Agent 入队。
   * @param petId 目标宠物。
   * @param agent 确切根 Agent。
   * @param requestId 请求身份。
   * @param message 待入队的原始非真人消息。
   * @param expiresAt 最迟可发布时间。
   * @param signal 准入取消。
   * @param imageName 可选配图名称（需位于 `MEME_DESCRIPTIONS` 白名单内）。
   * @returns 仅进程内有效的本次登记身份。
   */
  beginWhisperFor(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, expiresAt: number, signal: AbortSignal, imageName?: string,
  ): symbol {
    signal.throwIfAborted()
    if (imageName !== undefined && !Object.hasOwn(MEME_DESCRIPTIONS, imageName)) throw new Error('pet: unknown image')
    const id = parsePetId(petId), runtime = this.runtime(id)
    const agents = agent.ctx.get('agents')
    if (agents?.get(agent.id) !== agent || !agents.roots().includes(agent) || agent.id !== agent.session.id) throw new Error('pet: live root session required')
    text(requestId)
    if (message.source.kind !== 'avenlo-pet-whisper' || message.source.petId !== id
      || message.source.sessionId !== agent.session.id || message.source.requestId !== requestId) throw new Error('pet: whisper session or request identity mismatch')
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error('pet: whisper request expired')
    if (!runtime.state.enabled || !runtime.ready || runtime.pending || runtime.writing) throw new Error('pet: whisper renderer unavailable')
    for (const other of this.runtimes.values()) {
      const active = other.whisper
      if (active !== undefined && active.expiresAt > Date.now() && active.requestId === requestId) throw new Error('pet: whisper request identity already in use')
    }
    if (runtime.whisper !== undefined && runtime.whisper.expiresAt > Date.now() && runtime.whisper.result === undefined) throw new Error('pet: whisper request pending')
    this.clearWhisper(runtime, 'deferred')
    const request: WhisperRequest = { token: Symbol('pet whisper lease'), agent, session: agent.session,
      requestId, message: structuredClone(message), expiresAt, generation: runtime.generation,
      ...(imageName === undefined ? {} : { imageName }) }
    runtime.whisper = request
    this.scheduleWhisperExpiry(runtime, request)
    this.changedWhisper(runtime)
    return request.token
  }
  /**
   * 同步复核尚未入队的精确请求；不通知观察者。
   * @param petId 目标宠物。 @param agent 原根 Agent。 @param requestId 请求身份。 @param message 原始消息。 @param token 本次登记身份。
   * @returns 请求仍可向该 Agent 入队。
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   */
  isWhisperPendingFor(petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol): boolean {
    const runtime = this.runtime(petId), request = runtime.whisper
    if (request === undefined || request.token !== token || request.agent !== agent || request.session !== agent.session
      || request.requestId !== requestId
      || request.turn !== undefined || request.result !== undefined || request.expiresAt <= Date.now()
      || request.generation !== runtime.generation || !runtime.state.enabled || !runtime.ready || runtime.pending || runtime.writing
      || !isDeepStrictEqual(request.message, message)) return false
    const agents = agent.ctx.get('agents')
    return agents?.get(agent.id) === agent && agents.roots().includes(agent) && agent.id === agent.session.id
  }
  /**
   * 在同机共享状态锁内校验开关并取得全局自动短句租约。
   * @param petId Identifier of the pet addressed by the operation.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The lease token, or `null` when the automatic whisper cannot be claimed.
   */
  async acquireAutomaticWhisper(petId: PetId, signal: AbortSignal): Promise<string | null> {
    return this.locked(signal, async () => {
      if (!Object.hasOwn(this.collection.pets, petId)) return null
      const view = this.viewFor(petId)
      const settings = automaticWhisperSettings(view.profile)
      if (!settings.enabled || !view.enabled || !view.renderer.ready || view.pendingAppearance !== null) return null
      const min = settings.minMinutes * 60_000, max = settings.maxMinutes * 60_000
      const delay = Math.floor(min + Math.random() * (max - min + 1))
      return new AutomaticWhisperLease(`${this.path}.automatic-whisper-lease`).acquire(signal, delay)
    })
  }
  /**
   * 同时持有状态和租约锁，复核开关后提交到运行期视图。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param lease Proof of ownership for the pending delivery or update.
   * @param output Validated result reported by the provider.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param valid Check that the selected target is still owned by this request.
   * @returns Whether the current automatic whisper lease was committed.
   */
  async commitAutomaticWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol,
    lease: string, output: string, signal: AbortSignal, valid: () => boolean,
  ): Promise<boolean> {
    return this.locked(signal, async () => {
      if (!Object.hasOwn(this.collection.pets, petId) || !automaticWhisperSettings(this.viewFor(petId).profile).enabled) return false
      const committed = await new AutomaticWhisperLease(`${this.path}.automatic-whisper-lease`).commit(lease, signal,
        () => valid() && this.completeTransientWhisper(petId, agent, requestId, message, token, output, true))
      return committed === true
    })
  }
  /**
   * 为仍有效的请求绑定独立取消信号。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param controller Controller owning the current asynchronous operation.
   * @returns Whether the request is still current and accepted the transient text.
   */
  attachTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, controller: AbortController,
  ): boolean {
    if (!this.isWhisperPendingFor(petId, agent, requestId, message, token)) return false
    const request = this.runtime(petId).whisper
    if (request === undefined) return false
    request.controller = controller
    return true
  }
  /**
   * 仅向仍有效的目标宠物发布临时生成的文本。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param output Validated result reported by the provider.
   * @param avoidRepeat Whether automatic chatter should skip a near repeat.
   * @returns Whether the identified transient whisper was completed.
   */
  completeTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, output: string, avoidRepeat = false,
  ): boolean {
    if (this.disposed || this.closing || !this.runtimes.has(petId)) return false
    if (!this.isWhisperPendingFor(petId, agent, requestId, message, token)) return false
    const runtime = this.runtime(petId), request = runtime.whisper
    const line = parseWhisperOutput(output)
    if (request === undefined || request.controller?.signal.aborted || !line
      || hasAsciiControl(line) || Buffer.byteLength(line) > 256) return false
    const previous = this.previousWhisperText(petId, request.session)
    if (avoidRepeat && ((previous !== undefined && isRepeatedWhisper(line, previous))
      || hasRecentWhisper(line, this.recentWhispers))) return false
    request.result = {
      petId, sessionId: agent.session.id, requestId, generation: request.generation, text: line, expiresAt: request.expiresAt,
      ...(request.imageName === undefined ? {} : { imageName: request.imageName }),
    }
    runtime.lastWhisperBySession.set(request.session, line)
    this.rememberWhisper(line, request.session)
    this.changedWhisper(runtime)
    return true
  }

  /**
   * Supply the previous transient line to generation in the same Session.
   * @param petId - Identity of the pet generating the next line.
   * @param session - The admitted live root Session.
   * @returns The previous line when it belongs to that Session.
   */
  previousWhisperText(petId: PetId, session: Session): string | undefined {
    return this.runtimes.get(petId)?.lastWhisperBySession.get(session)
  }
  /**
   * 移除未完成的临时请求；宠物删除和关闭后迟到结果安全丢弃。
   * @param petId Identifier of the pet addressed by the operation.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param token Token identifying the current owner or pending operation.
   */
  failTransientWhisper(petId: PetId, requestId: string, token: symbol): void {
    if (this.disposed || this.closing || !this.runtimes.has(petId)) return
    this.cancelWhisperFor(petId, requestId, token)
  }
  /**
   * Cancel the matching chatter request of the selected pet.
   * @param petId 目标宠物。
   * @param requestId 原请求身份。
   * @param token 可选的确切登记身份。
   * @returns 是否撤销该请求；不停止其他会话工作。
   */
  cancelWhisperFor(petId: PetId, requestId: string, token?: symbol): boolean {
    const runtime = this.runtime(petId), request = runtime.whisper
    if (request === undefined || request.requestId !== text(requestId) || (token !== undefined && request.token !== token)) return false
    try { this.clearWhisper(runtime, 'now') } finally { this.changedWhisper(runtime) }
    return true
  }
  /**
   * Project a transient silent bubble onto enabled, ready pets without touching Session history or TTS.
   * @param sessionId - Optional active Session associated with the notice, or `null`.
   * @param noticeText - Bounded single bubble line without control characters.
   * @param ttlMs - Lifetime in milliseconds before auto-clearing (default 6,000 ms).
   * @param options - Optional interactive bubble metadata (`noticeId`, max-2 `actions`, `priority`).
   * @returns True when at least one ready pet accepted the transient silent notice.
   */
  pushSilentNotice(
    sessionId: SessionId | null,
    noticeText: string,
    ttlMs = 6_000,
    options?: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: import('./types.ts').PetNoticeActionHint
      imageName?: string
      capsule?: PetBubbleCapsule
      walkTarget?: { readonly x: number; readonly y: number }
    },
  ): boolean {
    if (this.disposed || this.closing) return false
    const trimmed = noticeText.trim()
    if (!trimmed || hasAsciiControl(trimmed)) return false
    const boundedText = fitSilentNoticeText(trimmed)
    const noticeId = options?.noticeId === undefined ? undefined : options.noticeId.trim()
    if (noticeId !== undefined && (!noticeId || noticeId.length > 128 || hasAsciiControl(noticeId))) return false
    const actions = sanitizeBubbleActions(options?.actions)
    if (options?.actions !== undefined && actions === undefined) return false
    const priority = options?.priority ?? (actions !== undefined && actions.length > 0 ? 'interactive' : undefined)
    const actionHint = options?.actionHint
    const imageName = typeof options?.imageName === 'string' && Object.hasOwn(MEME_DESCRIPTIONS, options.imageName)
      ? options.imageName
      : undefined
    const rawCapsule: { tone?: unknown; label?: unknown } | undefined = options?.capsule
    const capsule: PetBubbleCapsule | undefined = rawCapsule !== undefined
      && (rawCapsule.tone === 'green' || rawCapsule.tone === 'dark')
      && typeof rawCapsule.label === 'string'
      && rawCapsule.label.trim().length > 0
      && !hasAsciiControl(rawCapsule.label)
      ? { tone: rawCapsule.tone, label: rawCapsule.label.trim().slice(0, 80) }
      : undefined
    const rawWalkTarget = options?.walkTarget
    const walkTarget = rawWalkTarget !== undefined
      && Number.isFinite(rawWalkTarget.x)
      && Number.isFinite(rawWalkTarget.y)
      ? { x: Math.round(rawWalkTarget.x), y: Math.round(rawWalkTarget.y) }
      : undefined
    const boundedTtl = Number.isFinite(ttlMs) ? Math.min(60_000, Math.max(500, Math.trunc(ttlMs))) : 6_000
    const now = Date.now()
    const expiresAt = now + boundedTtl
    const targetSession = sessionId ?? PET_OWNER_SESSION
    const requestId = noticeId ?? `notice-${randomUUID()}`
    let projected = false
    for (const [petId, runtime] of this.runtimes) {
      if (!runtime.state.enabled || !runtime.ready || runtime.writing || runtime.whisper !== undefined) continue
      this.clearNotice(runtime)
      const notice: NonNullable<PetRuntime['notice']> = {
        result: {
          petId,
          sessionId: targetSession,
          requestId,
          generation: runtime.generation,
          text: boundedText,
          expiresAt,
          silentNotice: true,
          ...(noticeId === undefined ? {} : { noticeId }),
          ...(actions === undefined || actions.length === 0 ? {} : { actions }),
          ...(priority === undefined ? {} : { priority }),
          ...(actionHint === undefined ? {} : { actionHint }),
          ...(imageName === undefined ? {} : { imageName }),
          ...(capsule === undefined ? {} : { capsule }),
          ...(walkTarget === undefined ? {} : { walkTarget }),
        } satisfies PetWhisperView,
        expiresAt,
      }
      const timer = setTimeout(() => {
        if (runtime.notice !== notice) return
        runtime.notice = undefined
        this.changedWhisper(runtime)
      }, boundedTtl)
      timer.unref()
      notice.timer = timer
      runtime.notice = notice
      this.changedWhisper(runtime)
      for (const listener of [...this.silentNoticeObservers]) {
        try {
          listener({
            petId,
            sessionId: targetSession,
            text: boundedText,
            at: now,
            ...(noticeId === undefined ? {} : { noticeId }),
          })
        } catch {
          process.emitWarning('pet: silent notice observer callback failed')
        }
      }
      projected = true
    }
    return projected
  }

  /**
   * 订阅成功投递到就绪桌宠的静默主动气泡，用于将主动搭话同步记录到短期上下文历史。
   * @param listener - 成功投递到宠物时的回调。
   * @returns 取消订阅函数。
   */
  subscribeSilentNotices(listener: (notice: {
    readonly petId: PetId
    readonly sessionId: SessionId
    readonly text: string
    readonly at: number
    readonly noticeId?: string
  }) => void): () => void {
    this.live()
    this.silentNoticeObservers.add(listener)
    return () => { this.silentNoticeObservers.delete(listener) }
  }

  /**
   * Clear any active silent notice bubbles across all pets immediately (e.g., on silence or panic mute).
   * @returns True when at least one active silent notice was cleared.
   */
  clearSilentNotices(): boolean {
    if (this.disposed || this.closing) return false
    let cleared = false
    for (const runtime of this.runtimes.values()) {
      if (runtime.notice === undefined) continue
      this.clearNotice(runtime)
      this.changedWhisper(runtime)
      cleared = true
    }
    return cleared
  }

  /**
   * Record an accepted `avenlo-pet` quick-chat input request so its turn reply can be echoed.
   * @param sessionId - Target root Session identifier.
   * @param requestId - Unique pet quick-chat request identifier.
   */
  trackChatInput(sessionId: SessionId, requestId: string): void {
    if (this.disposed || this.closing) return
    const trimmed = requestId.trim()
    if (!trimmed || hasAsciiControl(trimmed)) return
    this.trackedChatInputs.set(trimmed, { sessionId, createdAt: Date.now() })
    while (this.trackedChatInputs.size > 128) {
      const oldest = this.trackedChatInputs.keys().next()
      if (oldest.done) break
      this.trackedChatInputs.delete(oldest.value)
    }
  }

  /**
   * Record one Host-enqueued `avenlo-pet` message in memory for cross-plugin owner verification.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @param requestId - Originating pet request identifier.
   * @param text - Verified non-empty message text.
   */
  recordVerifiedPetMessage(sessionId: string, messageId: string, requestId: string, text: string): void {
    if (this.disposed || this.closing) return
    const sid = sessionId.trim()
    const mid = messageId.trim()
    const rid = requestId.trim()
    const normalizedText = text.trim()
    if (!sid || !mid || !rid || !normalizedText) return
    const now = Date.now()
    const ttlMs = 24 * 60 * 60_000
    let perSession = this.verifiedPetMessages.get(sid)
    if (perSession !== undefined) {
      for (const [id, entry] of perSession) {
        if (now - entry.at > ttlMs) perSession.delete(id)
      }
      this.verifiedPetMessages.delete(sid)
    } else {
      perSession = new Map()
    }
    perSession.set(mid, { requestId: rid, text: normalizedText, at: now })
    while (perSession.size > 128) {
      const oldest = perSession.keys().next()
      if (oldest.done) break
      perSession.delete(oldest.value)
    }
    this.verifiedPetMessages.set(sid, perSession)
    while (this.verifiedPetMessages.size > 64) {
      const oldest = this.verifiedPetMessages.keys().next()
      if (oldest.done) break
      this.verifiedPetMessages.delete(oldest.value)
    }
  }

  /**
   * Look up verified non-empty text for a Host-enqueued `avenlo-pet` message within TTL.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @returns Verified message text if found within TTL, else `undefined`.
   */
  verifiedPetTextForMessage(sessionId: string, messageId: string): string | undefined {
    if (this.disposed || this.closing) return undefined
    const perSession = this.verifiedPetMessages.get(sessionId)
    if (perSession === undefined) return undefined
    const entry = perSession.get(messageId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > 24 * 60 * 60_000) {
      perSession.delete(messageId)
      return undefined
    }
    return entry.text
  }

  /**
   * Verify whether `(sessionId, messageId)` matches a Host-enqueued `avenlo-pet` user message.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @param requestId - Optional request identifier to match strictly.
   * @returns `true` if the message is a valid unexpired Host-enqueued pet message.
   */
  isVerifiedPetMessage(sessionId: string, messageId: string, requestId?: string): boolean {
    if (this.disposed || this.closing) return false
    const perSession = this.verifiedPetMessages.get(sessionId)
    if (perSession === undefined) return false
    const entry = perSession.get(messageId)
    if (entry === undefined) return false
    if (Date.now() - entry.at > 24 * 60 * 60_000) {
      perSession.delete(messageId)
      return false
    }
    if (requestId !== undefined && entry.requestId !== requestId) return false
    return true
  }

  /**
   * Clear verified `avenlo-pet` records when its owning Session is disposed.
   * @param sessionId - Disposed root Session identifier.
   */
  clearVerifiedPetSession(sessionId: string): void {
    this.verifiedPetMessages.delete(sessionId)
  }

  /**
   * Publish an ephemeral or custom concise chat reply into the active `watchChatReplies` stream.
   * @param input - Reply metadata including `requestId`, `text`, and optional `sessionId`/`turn`.
   * @returns `true` if a concise non-duplicate reply was broadcast to subscribers.
   */
  publishChatReply(input: { requestId: string; sessionId?: string; turn?: number; text: string }): boolean {
    if (this.disposed || this.closing) return false
    const requestId = input.requestId.trim()
    if (!requestId || hasAsciiControl(requestId) || this.emittedChatReplies.has(requestId)) return false
    const concise = extractPetChatReplyText(input.text)
    if (concise === undefined) return false
    this.emittedChatReplies.add(requestId)
    while (this.emittedChatReplies.size > 128) {
      const oldest = this.emittedChatReplies.values().next()
      if (oldest.done) break
      this.emittedChatReplies.delete(oldest.value)
    }
    const reply: PetChatReplyView = {
      requestId,
      sessionId: input.sessionId ?? '',
      turn: input.turn ?? 0,
      text: concise,
      expiresAt: Date.now() + 15_000,
    }
    for (const listener of [...this.chatReplyObservers]) {
      try { listener(reply) }
      catch { process.emitWarning('pet: chat reply observer callback failed') }
    }
    return true
  }

  /**
   * Subscribe to completed quick-chat replies originating from `source.kind === 'avenlo-pet'`.
   * @param listener - Callback invoked with each published quick-chat reply view.
   * @returns Unsubscribe disposer removing `listener`.
   */
  subscribeChatReplies(listener: (reply: PetChatReplyView) => void): () => void {
    this.live()
    this.chatReplyObservers.add(listener)
    return () => { this.chatReplyObservers.delete(listener) }
  }

  /**
   * Stream completed quick-chat replies (`source.kind === 'avenlo-pet'`) until `signal` aborts.
   * @param signal - Cancellation signal terminating the async iterable stream.
   * @returns Async iterable yielding unexpired quick-chat reply views.
   */
  async *watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView> {
    signal.throwIfAborted()
    this.live()
    const queue: PetChatReplyView[] = []
    let wake: (() => void) | undefined
    const off = this.subscribeChatReplies((reply) => {
      queue.push(reply)
      const notify = wake
      wake = undefined
      notify?.()
    })
    try {
      while (true) {
        signal.throwIfAborted()
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined && next.expiresAt > Date.now()) {
            yield next
          }
        }
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            if (wake === onWake) wake = undefined
            signal.removeEventListener('abort', onAbort)
          }
          const onWake = () => { cleanup(); resolve() }
          const onAbort = () => {
            cleanup()
            const reason: unknown = signal.reason
            reject(reason instanceof Error ? reason : new Error('pet: chat reply stream aborted', { cause: reason }))
          }
          wake = onWake
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
          else if (queue.length > 0) onWake()
        })
      }
    } finally {
      off()
    }
  }

  /**
   * Observe Session lifecycle events to extract concise replies for `avenlo-pet` quick-chat turns.
   * @param session - Source root Session emitting the event.
   * @param event - Committed Session event to inspect.
   */
  observeChatSessionEvent(session: Session, event: SessionEvent): void {
    if (this.disposed || this.closing) return
    if (typeof session.isOwnSeq === 'function' && typeof event.seq === 'number' && !session.isOwnSeq(event.seq)) {
      return
    }
    const sessionId = session.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    let state = this.chatSessions.get(sessionId)
    if (state === undefined) {
      state = { pendingRequestIds: [] }
      this.chatSessions.set(sessionId, state)
      while (this.chatSessions.size > 64) {
        const oldest = this.chatSessions.keys().next()
        if (oldest.done) break
        this.chatSessions.delete(oldest.value)
      }
    }
    if (typeof event.seq === 'number') {
      if (state.lastSeq !== undefined && event.seq <= state.lastSeq) return
      state.lastSeq = event.seq
    }
    if (event.type === 'user/message') {
      const source = event.data.source as { kind?: unknown; requestId?: unknown }
      if (source.kind === 'runtime-context') return
      if (source.kind === 'avenlo-pet' && typeof source.requestId === 'string' && source.requestId.trim().length > 0) {
        const requestId = source.requestId.trim()
        this.trackedChatInputs.delete(requestId)
        if (state.activeTurn !== undefined) {
          if (!state.activeTurn.requestIds.includes(requestId)) {
            state.activeTurn.requestIds.push(requestId)
          }
        } else if (!state.pendingRequestIds.includes(requestId)) {
          state.pendingRequestIds.push(requestId)
          if (state.pendingRequestIds.length > 16) state.pendingRequestIds.shift()
        }
      } else if (state.activeTurn === undefined) {
        state.pendingRequestIds.length = 0
      }
      return
    }
    if (event.type === 'turn/start') {
      state.activeTurn = {
        turn: event.data.turn,
        requestIds: state.pendingRequestIds.splice(0),
      }
      return
    }
    if (event.type === 'assistant/message') {
      if (state.activeTurn === undefined || event.data.turn !== state.activeTurn.turn) return
      const joined = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n')
        .trim()
      if (joined.length > 0) {
        state.activeTurn.assistantText = joined
      }
      return
    }
    if (event.type === 'turn/end') {
      const active = state.activeTurn
      const emitReplyIds = (requestIds: readonly string[], turn: number, concise: string): void => {
        const now = Date.now()
        for (const requestId of requestIds) {
          if (this.emittedChatReplies.has(requestId)) continue
          this.emittedChatReplies.add(requestId)
          this.trackedChatInputs.delete(requestId)
          while (this.emittedChatReplies.size > 128) {
            const oldest = this.emittedChatReplies.values().next()
            if (oldest.done) break
            this.emittedChatReplies.delete(oldest.value)
          }
          const reply: PetChatReplyView = {
            requestId,
            sessionId,
            turn,
            text: concise,
            expiresAt: now + 15_000,
          }
          for (const listener of [...this.chatReplyObservers]) {
            try { listener(reply) }
            catch { process.emitWarning('pet: chat reply observer callback failed') }
          }
        }
      }
      const drainTrackedForSession = (): string[] => {
        const ids: string[] = []
        for (const [reqId, tracked] of this.trackedChatInputs) {
          if (String(tracked.sessionId) === sessionId) ids.push(reqId)
        }
        return ids
      }
      if (active === undefined || active.turn !== event.data.turn) {
        if (event.data.reason.kind !== 'completed') state.pendingRequestIds.length = 0
        if (event.data.reason.kind === 'blocked') {
          const blockedIds = drainTrackedForSession()
          if (blockedIds.length > 0) {
            emitReplyIds(blockedIds, event.data.turn, '本轮消息未通过前置检查，点开主窗可查看详情或重试。')
          }
        }
        return
      }
      state.activeTurn = undefined
      if (active.requestIds.length === 0) {
        if (event.data.reason.kind === 'blocked') {
          state.pendingRequestIds.length = 0
          const blockedIds = drainTrackedForSession()
          if (blockedIds.length > 0) {
            emitReplyIds(blockedIds, event.data.turn, '本轮消息未通过前置检查，点开主窗可查看详情或重试。')
          }
        }
        return
      }
      let concise: string | undefined
      if (event.data.reason.kind === 'completed') {
        concise = active.assistantText === undefined
          ? undefined
          : extractPetChatReplyText(active.assistantText)
        concise ??= '已处理完成，可在主窗查看详情。'
      } else if (event.data.reason.kind === 'max-tokens') {
        concise = active.assistantText === undefined
          ? undefined
          : extractPetChatReplyText(active.assistantText)
        concise ??= '回复过长未写完，点开主窗可查看详情或继续。'
      } else if (event.data.reason.kind === 'aborted') {
        concise = '本轮思考已中断，随时可以再告诉我。'
      } else if (event.data.reason.kind === 'blocked') {
        concise = '本轮消息未通过前置检查，点开主窗可查看详情或重试。'
      } else {
        concise = '刚才回复没有完成，点开主窗可查看详情或重试。'
      }
      emitReplyIds(active.requestIds, event.data.turn, concise)
    }
  }
  /**
   * Generate or schedule transient chatter for the selected pet.
   * @param petId 目标宠物。
   * @returns 尚未过期的定向短句，null 不表示显示失败。
   */
  whisperFor(petId: PetId): PetWhisperView | null {
    return this.runtimeWhisper(this.runtime(petId))
  }
  private runtimeWhisper(runtime: PetRuntime): PetWhisperView | null {
    const request = runtime.whisper
    if (request?.result !== undefined && request.expiresAt > Date.now() && request.generation === runtime.generation
      && runtime.ready && runtime.state.enabled && !runtime.writing) {
      return { ...request.result }
    }
    const notice = runtime.notice
    if (notice !== undefined && notice.expiresAt > Date.now() && notice.result.generation === runtime.generation
      && runtime.ready && runtime.state.enabled && !runtime.writing && runtime.whisper === undefined) {
      return { ...notice.result }
    }
    return null
  }
  /**
   * Track attachment of an Agent to the pending chatter request.
   * @param agent 执行 Agent。
   * @param message 被领取的消息。
   * @param turn 消息所属轮次。
   */
  observeWhisperClaim(agent: Agent, message: UserMessage, turn: number): void {
    if (this.disposed || this.closing) return
    for (const runtime of this.runtimes.values()) {
      const request = runtime.whisper
      if (request === undefined || request.agent !== agent || request.message.id !== message.id || request.result !== undefined) continue
      if (!isDeepStrictEqual(request.message, message) || request.expiresAt <= Date.now() || !Number.isSafeInteger(turn)) {
        this.clearWhisper(runtime, 'none'); this.changedWhisper(runtime)
      } else request.turn = turn
    }
  }
  /**
   * Discard pending chatter associated with a rejected handoff.
   * @param agent 执行 Agent。
   * @param message 被移除或替换的原消息。
   */
  observeWhisperDiscard(agent: Agent, message: UserMessage): void {
    if (this.disposed || this.closing) return
    for (const runtime of this.runtimes.values()) {
      const request = runtime.whisper
      if (request?.agent !== agent || request.message.id !== message.id || request.turn !== undefined) continue
      this.clearWhisper(runtime, 'none'); this.changedWhisper(runtime)
    }
  }
  /**
   * Clear chatter state owned by the disposed Agent.
   * @param agent 已退出的确切 Agent；不会影响同 ID 的后续生命周期。
   */
  observeWhisperAgentDisposed(agent: Agent): void {
    if (this.disposed || this.closing) return
    for (const runtime of this.runtimes.values()) {
      if (runtime.whisper?.agent !== agent) continue
      this.clearWhisper(runtime, 'none'); this.changedWhisper(runtime)
    }
  }
  /**
   * Advance the matching chatter request when a Session event arrives.
   * @param session 确切原会话。
   * @param event 已提交的会话事件。
   */
  observeWhisperSessionEvent(session: Session, event: SessionEvent): void {
    if (this.disposed || this.closing || !session.isOwnSeq(event.seq)) return
    for (const [petId, runtime] of this.runtimes) {
      const request = runtime.whisper
      if (request === undefined || request.session !== session) continue
      if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
        if (event.data.reason.kind === 'aborted' || request.result === undefined) {
          this.clearWhisper(runtime, 'none')
          this.changedWhisper(runtime)
        }
        continue
      }
      if (request.result !== undefined) continue
      if (request.lastEventSeq !== undefined && event.seq <= request.lastEventSeq) continue
      request.lastEventSeq = event.seq
      if (event.type === 'turn/start') {
        request.turnState = { turn: event.data.turn, inputs: 0, matches: false }
        continue
      }
      const state = request.turnState
      if (state === undefined) continue
      if (event.type === 'user/message' && (event.data.source.kind as string) !== 'runtime-context') {
        state.inputs++
        state.matches ||= isDeepStrictEqual(event.data, request.message)
      } else if (event.type === 'assistant/message' && event.data.turn === state.turn) {
        const blocks = event.data.message.content
        const textResponse = blocks.every(block => block.type === 'text' || block.type === 'reasoning')
        // Reasoning is recorded by the Session but never copied into a pet bubble.
        const output = textResponse ? blocks.filter(block => block.type === 'text').map(block => block.text).join('') : undefined
        if (output !== undefined && Buffer.byteLength(output) <= 256) state.output = output
        else delete state.output
      }
      if (event.type !== 'turn/end' || request.turn !== event.data.turn || state.turn !== event.data.turn) continue
      const { inputs, matches, output } = state
      const validText = output !== undefined && output.trim() !== '' && !hasAsciiControl(output) && Buffer.byteLength(output) <= 256
      if (event.data.reason.kind === 'completed' && inputs === 1 && matches && validText && request.expiresAt > Date.now()
        && runtime.generation === request.generation && runtime.ready && runtime.state.enabled && !runtime.writing) {
        if (request.timer !== undefined) { clearTimeout(request.timer); delete request.timer }
        request.result = { petId, requestId: request.requestId, sessionId: session.id, messageId: request.message.id,
          turn: event.data.turn, generation: request.generation, text: output, expiresAt: request.expiresAt }
        runtime.lastWhisperBySession.set(session, output)
        this.rememberWhisper(output, session)
      } else this.clearWhisper(runtime, 'none')
      this.changedWhisper(runtime)
    }
  }
  private budgetBytes(view: PetView): number {
    // 为同一命令后续合法回执保留全部字段与最大JSON转义量，不能先受理再因终态超预算拒绝。
    const value: PetView = {
      ...view, renderer: { generation: Number.MAX_SAFE_INTEGER, ready: false }, command: view.command === null ? null : {
        ...view.command, status: 'cancelled', createdAt: Number.MAX_SAFE_INTEGER, updatedAt: Number.MAX_SAFE_INTEGER,
        endedAt: Number.MAX_SAFE_INTEGER, cancelRequestedAt: Number.MAX_SAFE_INTEGER,
        reason: '\\'.repeat(256), cancelReason: 'renderer-invalidated', rendererTerminalReported: false,
      },
    }
    return Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
  }
  private assertBudget(view: PetView): void {
    if (this.budgetBytes(view) > this.limits.maxSnapshotBytes) throw new Error('pet: own domain byte limit')
  }
  private assertWriteBudget(view: PetView, workEnabled: boolean): void {
    this.assertBudget(view)
    if (workEnabled) this.assertBudget({ ...view, work: { state: 'thinking', task: '…' } })
  }
  private fitWorkBudget(view: PetView): PetView {
    if (this.budgetBytes(view) <= this.limits.maxSnapshotBytes) return view
    if (view.workSessions !== undefined && view.workSessions.length > 0) {
      for (let count = view.workSessions.length - 1; count >= 1; count--) {
        const candidate: PetView = { ...view, workSessions: view.workSessions.slice(0, count) }
        if (this.budgetBytes(candidate) <= this.limits.maxSnapshotBytes) return candidate
      }
      const { workSessions: _omitted, ...withoutSessions } = view
      if (this.budgetBytes(withoutSessions) <= this.limits.maxSnapshotBytes) return withoutSessions
      view = withoutSessions
    }
    const task = view.work.task
    if (task === null) throw new Error('pet: work view byte limit')
    const points = Array.from(task)
    let low = 0, high = points.length, best: PetView | undefined
    while (low <= high) {
      const length = Math.floor((low + high) / 2)
      const candidate: PetView = { ...view, work: { ...view.work, task: `${points.slice(0, length).join('')}…` } }
      if (this.budgetBytes(candidate) <= this.limits.maxSnapshotBytes) { best = candidate; low = length + 1 }
      else high = length - 1
    }
    if (best === undefined) throw new Error('pet: work view byte limit')
    return best
  }
  private assertCollectionBudget(collection: PetCollectionState): void {
    const value = this.collectionSummary(collection)
    if (Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value })) > this.limits.maxSnapshotBytes) throw new Error('pet: collection domain byte limit')
  }
  private publicAppearance(appearance: ValidatedAppearance, revision: number, metadata = false): NonNullable<PetView['appearance']> {
    return {
      id: appearance.id, version: appearance.version, revision,
      actions: appearance.actions.map(({ name, role, pool, category }) => ({ name, role,
        ...(metadata ? { pool } : {}), ...(metadata && category !== undefined ? { category } : {}) })),
    }
  }
  /**
   * Read the view addressed by the legacy single-pet entry point.
   * @returns 路径无关快照；revision仅代表持久提交，不是流帧号。
   */
  view(): PetView { return this.viewFor(LEGACY_PET_ID) }
  /**
   * Read the current view of the selected pet.
   * @param petId 宠物实例。
   * @returns 仅该宠物的持久和运行态视图。
   */
  viewFor(petId: PetId): PetView { return this.runtimeView(this.runtime(petId)) }
  private runtimeView(runtime: PetRuntime): PetView {
    return this.fitWorkBudget(this.rawRuntimeView(runtime))
  }
  private rawRuntimeView(runtime: PetRuntime): PetView {
    const { state, appearance, pending } = runtime
    const now = Date.now()
    const workSessions = state.profile.workEnabled ? arbitrateWorkSessions(this.work, now) : []
    return { revision: state.revision, enabled: state.enabled, boundSessionId: state.boundSessionId,
      profile: structuredClone(state.profile),
      appearance: appearance && state.appearance
        ? this.publicAppearance(appearance, state.appearance.revision, pending === undefined) : null,
      growth: structuredClone(state.growth), placement: { ...state.placement },
      renderer: { generation: runtime.generation, ready: runtime.ready },
      command: runtime.command ? runtime.playback.get(runtime.command) ?? null : null,
      work: state.profile.workEnabled ? arbitrateWork(this.work, now) : { state: 'idle', task: null },
      ...(workSessions.length > 0 ? { workSessions } : {}),
      pendingAppearance: pending && !pending.revoked ? {
        requestId: pending.requestId,
        ...this.publicAppearance(pending.appearance, pending.next.appearance.revision),
      } : null }
  }
  /**
   * Read a snapshot of the in-memory pet collection.
   * @returns 当前Store已提交的集合摘要；不包含素材路径或运行态。
   */
  collectionView(): PetCollectionView {
    this.requireFreshCollection()
    return this.collectionSummary(this.collection)
  }
  /**
   * Read a snapshot of the in-memory pet collection without synchronous disk reads.
   * @returns 当前内存已提交的集合摘要；绝不调用 `readFileSync`。
   */
  cachedCollectionView(): PetCollectionView {
    this.live()
    return {
      revision: this.collection.revision,
      pets: [...this.runtimes.entries()].map(([petId, { state: pet }]) => ({
        petId,
        revision: pet.revision,
        name: pet.profile.name,
        enabled: pet.enabled,
        appearance: pet.appearance === null ? null : { ...pet.appearance },
        placement: { ...pet.placement },
        growth: { enabled: pet.growth.enabled, currentStageId: pet.growth.currentStageId },
      })),
    }
  }
  /**
   * Read active pet's enabled state and desktop-interaction preferences from memory without disk reads.
   * @returns Active pet enabled flag and normalized desktop-interaction settings, or `undefined` if empty.
   */
  cachedDesktopInteraction(): { readonly enabled: boolean; readonly config: PetDesktopInteractionConfig } | undefined {
    this.live()
    const target = this.runtimes.get(LEGACY_PET_ID) ?? this.runtimes.values().next().value
    if (target === undefined) return undefined
    return {
      enabled: target.state.enabled,
      config: desktopInteractionSettings(target.state.profile),
    }
  }
  /**
   * Reload the durable collection before returning its snapshot.
   * @param signal 读取取消。
   * @returns 与磁盘同步后的集合摘要；同步或读取失败会向调用方传播。
   */
  async readCollectionView(signal: AbortSignal): Promise<PetCollectionView> {
    signal.throwIfAborted()
    this.live()
    if (this.refreshFailure === undefined) {
      try {
        if (readFileSync(this.path).equals(this.persistedBytes)) return this.collectionSummary(this.collection)
      } catch (error) {
        if (!this.isTransientReadError(error)) throw error
      }
    }
    return this.locked(signal, () => this.collectionSummary(this.collection))
  }
  private collectionSummary(collection: PetCollectionState): PetCollectionView {
    return { revision: collection.revision, pets: Object.entries(collection.pets).map(([id, pet]) => ({
      petId: parsePetId(id), revision: pet.revision, name: pet.profile.name, enabled: pet.enabled,
      appearance: pet.appearance === null ? null : { ...pet.appearance },
      placement: { ...pet.placement }, growth: { enabled: pet.growth.enabled, currentStageId: pet.growth.currentStageId },
    })) }
  }
  /**
   * 按模板创建独立状态，引用同一已确认素材；旧成长事件与运行态不复制。
   * @param templatePetId 模板实例。 @param name 新宠名称。 @param expectedCollectionRevision 已见集合修订。
   * @param signal 提交前取消。 @returns 新身份与提交后的集合摘要。
   * @param name Name of the requested resource or action.
   * @param expectedCollectionRevision Collection revision last read by the caller.
   * @returns The new pet identity and confirmed collection snapshot.
   */
  async addPet(
    templatePetId: PetId, name: string, expectedCollectionRevision: number, signal: AbortSignal,
  ): Promise<{ petId: PetId; collection: PetCollectionView }> {
    const templateId = parsePetId(templatePetId)
    const validName = text(name, 64)
    return this.locked(signal, async (collection) => {
      if (collection.state.revision !== expectedCollectionRevision) throw new Error('pet: collection revision conflict')
      if (Object.keys(collection.state.pets).length >= this.limits.maxPets) throw new Error('pet: collection size limit')
      const template = collection.state.pets[templateId]
      if (template === undefined) throw new Error('pet: unknown template pet')
      const clone = structuredClone(template)
      clone.revision = 0
      clone.profile.name = validName
      clone.processedGrowthEvents = []
      delete clone.surfacedDigestIds
      clone.enabled = clone.enabled && clone.appearance !== null
      const offset = (value: number): number => value <= 0x7fffffff - 24 ? value + 24 : value - 24
      clone.placement = { ...clone.placement, x: offset(clone.placement.x), y: offset(clone.placement.y) }
      const appearance = clone.appearance === null ? null : await this.assets.load(clone.appearance.id, clone.appearance.version)
      const petId = parsePetId(`pet-${randomUUID()}`)
      if (Object.hasOwn(collection.rawPets, petId)) throw new Error('pet: generated pet identity collision')
      const root = { format: 2, revision: collection.state.revision + 1, pets: { ...collection.rawPets, [petId]: clone } }
      const committed = parseCollection(root, this.limits)
      const committedPet = committed.state.pets[petId]
      if (committedPet === undefined) throw new Error('pet: committed pet missing')
      const runtime = this.createRuntime(committedPet, appearance)
      const serialized = JSON.stringify(root) + '\n'
      try {
        this.assertCollectionBudget(committed.state)
        this.assertWriteBudget(this.runtimeView(runtime), clone.profile.workEnabled)
        signal.throwIfAborted(); this.live()
        await writeFileAtomic(this.path, serialized, { mode: 0o600, dirMode: 0o700 })
      } catch (error) { runtime.playback.dispose(); throw error }
      this.persistedBytes = Buffer.from(serialized)
      this.collection = committed.state
      this.runtimes.set(petId, runtime)
      this.changedCollection()
      return { petId, collection: this.collectionSummary(this.collection) }
    })
  }
  /**
   * 删除集合成员但保留共享素材；至少保留一只宠物。
   * @param petId 待删除实例。 @param expectedCollectionRevision 已见集合修订。 @param signal 提交前取消。
   * @returns 提交后的集合摘要。
   * @param expectedCollectionRevision Collection revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async removePet(petId: PetId, expectedCollectionRevision: number, signal: AbortSignal): Promise<PetCollectionView> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id)
    return this.locked(signal, async (collection) => {
      if (collection.state.revision !== expectedCollectionRevision) throw new Error('pet: collection revision conflict')
      if (!Object.hasOwn(collection.state.pets, id)) throw new Error('pet: unknown pet')
      if (Object.keys(collection.state.pets).length <= 1) throw new Error('pet: cannot remove the last pet')
      const pets = Object.fromEntries(Object.entries(collection.rawPets).filter(([key]) => key !== id))
      const root = { format: 2, revision: collection.state.revision + 1, pets }
      const committed = parseCollection(root, this.limits)
      this.assertCollectionBudget(committed.state); signal.throwIfAborted(); this.live()
      const serialized = JSON.stringify(root) + '\n'
      runtime.writing = true
      try {
        await writeFileAtomic(this.path, serialized, { mode: 0o600, dirMode: 0o700 })
        this.persistedBytes = Buffer.from(serialized)
        this.collection = committed.state
        if (runtime.command) runtime.playback.requestCancel(runtime.command, 'renderer-invalidated')
        if (runtime.pending) runtime.pending.revoked = true
        this.clearWhisper(runtime, 'deferred')
        replacePending(runtime); runtime.ready = false; runtime.generation++
        runtime.playback.dispose()
        this.runtimes.delete(id)
        this.notify(runtime.observers)
        runtime.observers.clear()
        this.changedCollection()
        return this.collectionSummary(this.collection)
      } finally { runtime.writing = false }
    })
  }
  private async reconcile(collection: PetCollectionRead, bytes: Buffer, signal: AbortSignal): Promise<void> {
    if (bytes.equals(this.persistedBytes)) { this.refreshFailure = undefined; return }
    if (collection.state.revision < this.collection.revision) throw new Error('pet: external collection revision rollback')
    this.assertCollectionBudget(collection.state)
    const changed: { id: PetId; runtime: PetRuntime; state: PetState; appearance: ValidatedAppearance | null; added: boolean }[] = []
    const created: PetRuntime[] = []
    const loaded = new Map<string, ValidatedAppearance>()
    try {
      for (const [key, state] of Object.entries(collection.state.pets)) {
        const id = parsePetId(key), previous = this.runtimes.get(id)
        if (previous && JSON.stringify(previous.state) === JSON.stringify(state)) continue
        if (previous && state.revision <= previous.state.revision) throw new Error('pet: external pet revision conflict')
        const selected = state.appearance
        let appearance: ValidatedAppearance | null = null
        if (selected !== null) {
          if (previous?.appearance?.id === selected.id && previous.appearance.version === selected.version) appearance = previous.appearance
          else {
            const cacheKey = JSON.stringify([selected.id, selected.version])
            appearance = loaded.get(cacheKey) ?? await this.assets.load(selected.id, selected.version)
            loaded.set(cacheKey, appearance)
          }
        }
        const runtime = previous ?? this.createRuntime(state, appearance)
        if (!previous) created.push(runtime)
        const projected = previous ? this.candidateView(runtime, state, appearance) : this.runtimeView(runtime)
        this.assertBudget(projected)
        changed.push({ id, runtime, state, appearance, added: previous === undefined })
      }
      signal.throwIfAborted(); this.live()
    } catch (error) { for (const runtime of created) runtime.playback.dispose(); throw error }
    const removed = [...this.runtimes.entries()].filter(([id]) => !Object.hasOwn(collection.state.pets, id))
    this.collection = collection.state
    this.persistedBytes = Buffer.from(bytes)
    this.refreshFailure = undefined
    for (const [id, runtime] of removed) {
      if (runtime.command) runtime.playback.requestCancel(runtime.command, 'renderer-invalidated')
      if (runtime.pending) runtime.pending.revoked = true
      this.clearWhisper(runtime, 'deferred')
      replacePending(runtime); runtime.ready = false; runtime.generation++
      runtime.playback.dispose(); this.runtimes.delete(id)
    }
    for (const item of changed) {
      const { id, runtime, state, appearance, added } = item
      if (added) { this.runtimes.set(id, runtime); continue }
      const previous = runtime.state
      // A coalesced external revision may have hidden and re-shown this pet between snapshots.
      if (runtime.whisper !== undefined && runtime.whisper.result === undefined) this.clearWhisper(runtime, 'deferred')
      const oldAppearance = previous.appearance, nextAppearance = state.appearance
      const invalidates = runtime.pending !== undefined || previous.enabled !== state.enabled
        || previous.boundSessionId !== state.boundSessionId
        || oldAppearance?.id !== nextAppearance?.id || oldAppearance?.version !== nextAppearance?.version
        || oldAppearance?.revision !== nextAppearance?.revision
      if (runtime.pending) runtime.pending.revoked = true
      replacePending(runtime)
      if (invalidates) this.invalidate(runtime)
      runtime.state = state; runtime.appearance = appearance
    }
    for (const [, runtime] of removed) { this.notify(runtime.observers); runtime.observers.clear() }
    for (const item of changed) if (!item.added) this.notify(item.runtime.observers)
    this.changedCollection()
  }
  private async locked<T>(signal: AbortSignal, operation: (collection: PetCollectionRead) => Promise<T> | T): Promise<T> {
    this.live(); signal.throwIfAborted()
    const pending = withFileLock(this.path, async () => {
      this.live(); signal.throwIfAborted()
      const bytes = await this.readStateBytes(signal)
      const collection = parseCollection(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), this.limits)
      await this.reconcile(collection, bytes, signal)
      return operation(collection)
    }, { signal, waitMs: PET_WRITER_WAIT_MS })
    this.operations.add(pending)
    try { return await pending }
    catch (error) {
      // node:timers/promises会包装原取消原因；只还原明确来自本signal的包装，不改写I/O错误。
      if (signal.aborted && error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason) throw signal.reason
      throw error
    } finally { this.operations.delete(pending) }
  }
  private isTransientReadError(error: unknown): boolean {
    return error instanceof Error && 'code' in error && typeof error.code === 'string' && transientReadErrors.has(error.code)
  }
  private async readStateBytes(signal: AbortSignal): Promise<Buffer> {
    let retries = 0
    while (true) {
      signal.throwIfAborted()
      try { return await readFile(this.path, { signal }) }
      catch (error) {
        const delay = stateReadRetryMs[retries++]
        if (delay === undefined || !this.isTransientReadError(error)) throw error
        await wait(delay, undefined, { signal })
      }
    }
  }
  private async lockedFor<T>(
    petId: PetId, runtime: PetRuntime, signal: AbortSignal,
    operation: (current: PetState, collection: PetCollectionRead) => Promise<T>,
  ): Promise<T> {
    return this.locked(signal, async (collection) => {
      const current = collection.state.pets[petId]
      if (current === undefined || this.runtimes.get(petId) !== runtime) throw new Error('pet: unknown or removed pet')
      return operation(current, collection)
    })
  }
  private compare(current: PetState, expected: number): void {
    if (current.revision !== expected) throw new Error('pet: revision conflict')
  }
  private invalidate(runtime: PetRuntime): void {
    if (runtime.command) runtime.playback.requestCancel(runtime.command, 'renderer-invalidated')
    this.clearWhisper(runtime, 'deferred')
    runtime.generation++
    runtime.ready = false
  }
  private candidateView(runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null): PetView {
    return this.fitWorkBudget({
      ...this.rawRuntimeView(runtime), revision: next.revision, enabled: next.enabled, boundSessionId: next.boundSessionId,
      profile: structuredClone(next.profile), placement: next.placement, growth: next.growth,
      appearance: appearance && next.appearance ? this.publicAppearance(appearance, next.appearance.revision, true) : null,
      pendingAppearance: null,
    })
  }
  private async commit(
    petId: PetId, runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null, signal: AbortSignal,
    collection: PetCollectionRead, preparedLease?: Pending,
  ): Promise<PetView> {
    const valid = parseState(next, this.limits)
    this.assertWriteBudget(this.candidateView(runtime, valid, appearance), valid.profile.workEnabled); signal.throwIfAborted(); this.live()
    const root = { format: 2, revision: collection.state.revision, pets: { ...collection.rawPets, [petId]: valid } }
    const committed = parseCollection(root, this.limits)
    this.assertCollectionBudget(committed.state)
    const serialized = JSON.stringify(root) + '\n'
    runtime.writing = true
    try {
      await writeFileAtomic(this.path, serialized, { mode: 0o600, dirMode: 0o700 })
      this.persistedBytes = Buffer.from(serialized)
      // Inspect the transaction after I/O, not a boolean captured before a possible detach.
      const invalidates = preparedLease === undefined
        ? runtime.pending !== undefined || runtime.state.boundSessionId !== valid.boundSessionId || runtime.state.enabled !== valid.enabled
        : preparedLease.revoked || runtime.pending !== preparedLease
      this.collection = committed.state; runtime.state = valid; runtime.appearance = appearance; replacePending(runtime)
      if (invalidates) this.invalidate(runtime)
      this.changedPet(runtime); return this.runtimeView(runtime)
    } finally { runtime.writing = false }
  }
  private async prepare(
    petId: PetId, runtime: PetRuntime, current: PetState, next: PetState, signal: AbortSignal,
    origin: Pending['origin'], collection: PetCollectionRead,
  ): Promise<PetView> {
    const changing = next.appearance !== null && (
      current.appearance === null || current.appearance.id !== next.appearance.id
      || current.appearance.version !== next.appearance.version
    )
    if (!changing && next.appearance && current.appearance) next.appearance.revision = current.appearance.revision
    next.revision = current.revision + 1
    const valid = parseState(next, this.limits)
    const appearance = valid.appearance === null ? null : await this.assets.load(valid.appearance.id, valid.appearance.version)
    this.assertWriteBudget(this.candidateView(runtime, valid, appearance), valid.profile.workEnabled); signal.throwIfAborted(); this.live()
    if (!changing) return this.commit(petId, runtime, valid, appearance, signal, collection)
    const selection = valid.appearance
    if (appearance === null || selection === null) throw new Error('pet: changed appearance selection required')
    const requestId = randomUUID()
    this.assertBudget({ ...this.runtimeView(runtime), pendingAppearance: {
      requestId, ...this.publicAppearance(appearance, selection.revision),
    } })
    const releaseAsset = await this.assets.holdCandidate(appearance.id, appearance.version)
    if (signal.aborted || this.disposed || this.closing) {
      releaseAsset()
      signal.throwIfAborted()
      this.live()
    }
    const pending: Pending = { requestId, expected: current.revision, next: { ...valid, appearance: selection },
      appearance, origin, phase: 'prepared', revoked: false, releaseAsset }
    replacePending(runtime, pending)
    this.invalidate(runtime); this.changedPet(runtime); return this.runtimeView(runtime)
  }
  private referencesAppearance(collection: PetCollectionState, id: string, version: string): boolean {
    return Object.values(collection.pets).some(pet => pet.appearance?.id === id && pet.appearance.version === version
      || pet.growth.stages.some(stage => stage.appearanceId === id && stage.appearanceVersion === version))
  }

  /**
   * 读取自定义形象和当前占用状态，处理删除时还会重查引用。
   * @param signal 取消信号。 @returns 用户可管理的素材身份及大小。
   * @returns The installed custom appearance versions and their current use.
   */
  async listCustomAppearances(signal: AbortSignal): Promise<PetCustomAppearance[]> {
    return this.locked(signal, async ({ state }) => {
      const installed = await this.assets.listCustom()
      return Promise.all(installed.map(async entry => ({
        ...entry, used: this.referencesAppearance(state, entry.id, entry.version) || await this.assets.isHeld(entry.id, entry.version),
      })))
    })
  }

  /**
   * 删除确实未被任何宠物、成长阶段或同机候选引用的指定自定义版本。
   * @param id 形象身份。 @param version 形象版本。 @param signal 移出素材前可取消。
   * @param version Version of the resource or to-do identified by this operation.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async removeCustomAppearance(id: string, version: string, signal: AbortSignal): Promise<void> {
    id = text(id)
    version = text(version)
    await this.locked(signal, async ({ state }) => {
      if (this.referencesAppearance(state, id, version) || await this.assets.isHeld(id, version)) {
        throw new Error('pet: appearance in use')
      }
      const installed = await this.assets.listCustom()
      if (!installed.some(entry => entry.id === id && entry.version === version)) throw new Error('pet: unknown custom appearance')
      await this.assets.removeCustom(id, version, signal)
    })
  }

  /**
   * Consume a live renderer gesture once, or a completed owner-requested feeding playback.
   * @param petId - Exact pet carrying the renderer state.
   * @param generation - Current ready renderer generation.
   * @param token - Explicit sleep/gesture sequence or ended owner playback identifier.
   * @returns True for a current, previously unseen interaction.
   */
  claimUserInteraction(
    petId: PetId,
    generation: number,
    token: { sleepOrdinal: number } | { gestureOrdinal: number } | { feedingPlayback: string },
  ): boolean {
    const runtime = this.runtime(petId)
    if (!runtime.ready || !runtime.state.enabled || runtime.generation !== generation || runtime.pending !== undefined) return false
    const previous = runtime.userInteraction
    const marker: NonNullable<PetRuntime['userInteraction']> = previous?.generation === generation
      ? previous
      : { generation, sleepOrdinal: 0, gestureOrdinal: 0 }
    if ('sleepOrdinal' in token) {
      if (!Number.isSafeInteger(token.sleepOrdinal) || token.sleepOrdinal <= marker.sleepOrdinal) return false
      marker.sleepOrdinal = token.sleepOrdinal
    } else if ('gestureOrdinal' in token) {
      if (!Number.isSafeInteger(token.gestureOrdinal) || token.gestureOrdinal <= marker.gestureOrdinal) return false
      marker.gestureOrdinal = token.gestureOrdinal
    } else {
      const command = runtime.command === null ? undefined : runtime.playback.get(runtime.command)
      if (command?.status !== 'ended' || !command.rendererTerminalReported || command.sessionId !== PET_OWNER_SESSION
        || command.rendererGeneration !== generation || command.playbackId !== token.feedingPlayback
        || marker.feedingPlayback === token.feedingPlayback
        || !runtime.appearance?.actions.some(action => action.name === command.name && action.pool === 'baifan')) return false
      marker.feedingPlayback = token.feedingPlayback
    }
    runtime.userInteraction = marker
    runtime.lastInteractionAt = Date.now()
    if ('sleepOrdinal' in token) {
      // Actual sleep/wake direction is tracked by `recordPetInteraction`.
      runtime.lastInteractionKind = 'sleep-toggle'
    } else if ('gestureOrdinal' in token) {
      runtime.userSleeping = false
      runtime.lastInteractionKind = 'gesture'
    } else {
      runtime.userSleeping = false
      runtime.lastInteractionKind = 'feed'
    }
    return true
  }

  private resolveOptionalPetId(petId: PetId | string | undefined): PetId | undefined {
    if (petId !== undefined) return parsePetId(petId)
    return this.runtimes.has(LEGACY_PET_ID) ? LEGACY_PET_ID : [...this.runtimes.keys()][0]
  }

  /**
   * Read pruned `digest.id -> surfacedAtMs` cooldown timestamps persisted for the active or selected pet.
   * @param petId - Optional target pet identifier.
   * @param nowMs - Current epoch timestamp used to filter entries older than 14 days.
   * @returns Bounded copy of recent surfaced digest timestamps.
   */
  readSurfacedDigestIds(petId?: PetId, nowMs = Date.now()): Record<string, number> {
    if (this.disposed || this.closing) return {}
    const targetId = this.resolveOptionalPetId(petId)
    if (targetId === undefined) return {}
    const runtime = this.runtimes.get(targetId)
    if (runtime === undefined) return {}
    return pruneSurfacedDigestIds(runtime.state.surfacedDigestIds, nowMs) ?? {}
  }

  /**
   * Persist one newly surfaced global memory digest identifier with bounded pruning (`<= 64`, `<= 14d`).
   * @param id - Surfaced memory digest identifier.
   * @param atMs - Epoch timestamp when the bubble surfaced.
   * @param petId - Optional target pet identifier.
   */
  async recordSurfacedDigest(id: string, atMs: number, petId?: PetId): Promise<void> {
    if (this.disposed || this.closing) return
    const cleanId = text(id, 256)
    if (!Number.isFinite(atMs) || atMs < 0) throw new Error('pet: invalid surfaced digest timestamp')
    await this.locked(this.syncAbort.signal, async (collection) => {
      if (this.disposed || this.closing) return
      const targetId = petId !== undefined ? parsePetId(petId) : this.resolveOptionalPetId(undefined)
      if (targetId === undefined) return
      const current = collection.state.pets[targetId]
      const runtime = this.runtimes.get(targetId)
      if (current === undefined || runtime === undefined || runtime.pending !== undefined || runtime.writing) return
      const merged: Record<string, number> = { ...(current.surfacedDigestIds ?? {}) }
      const existingAt = merged[cleanId]
      if (existingAt !== undefined && existingAt >= atMs) return
      merged[cleanId] = atMs
      const pruned = pruneSurfacedDigestIds(merged, Math.max(Date.now(), atMs))
      const next: PetState = {
        ...structuredClone(current),
        revision: current.revision + 1,
        ...(pruned === undefined ? {} : { surfacedDigestIds: pruned }),
      }
      if (pruned === undefined) delete next.surfacedDigestIds
      await this.commit(targetId, runtime, next, runtime.appearance, this.syncAbort.signal, collection)
    })
  }

  /**
   * Apply or clear a transient companion mood label for the selected pet without mutating durable persona files.
   * @param petId - Target pet identifier (defaults to `LEGACY_PET_ID` or first pet).
   * @param moodLabel - Candidate mood label string.
   * @returns Sanitized mood label stored in runtime memory, or `undefined` when cleared.
   */
  applyMoodLabel(petId: PetId | string | undefined, moodLabel: string | undefined): string | undefined {
    if (this.disposed || this.closing) return undefined
    const targetId = this.resolveOptionalPetId(petId)
    if (targetId === undefined) return undefined
    const runtime = this.runtimes.get(targetId)
    if (runtime === undefined) return undefined
    const next = sanitizeMoodLabel(moodLabel)
    runtime.moodLabel = next
    return next
  }

  /**
   * Check whether the user explicitly put the selected pet to sleep during the current session.
   * @param petId - Optional target pet identifier.
   * @returns `true` only when explicit user-initiated sleep is active.
   */
  isUserSleeping(petId?: PetId | string): boolean {
    if (this.disposed || this.closing) return false
    if (petId !== undefined) {
      return this.runtimes.get(parsePetId(petId))?.userSleeping === true
    }
    for (const runtime of this.runtimes.values()) {
      if (runtime.userSleeping === true) return true
    }
    return false
  }

  /**
   * Record a tactile gesture, hydration/feeding treat, or explicit sleep/wake transition in runtime memory.
   * @param petId - Optional target pet identifier.
   * @param action - Performed interaction kind (`'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe'`).
   * @returns `true` when an enabled pet runtime accepted the interaction marker.
   */
  recordPetInteraction(
    petId: PetId | string | undefined,
    action: 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe',
  ): boolean {
    if (this.disposed || this.closing) return false
    const targetId = this.resolveOptionalPetId(petId)
    if (targetId === undefined) return false
    const runtime = this.runtimes.get(targetId)
    if (runtime === undefined || !runtime.state.enabled) return false
    runtime.lastInteractionAt = Date.now()
    runtime.lastInteractionKind = action
    if (action === 'sleep') {
      runtime.userSleeping = true
    } else {
      runtime.userSleeping = false
    }
    return true
  }

  /**
   * Persist a new `PetVibePreset` on the selected pet's `pet.json` profile without touching `persona.json`.
   * @param petId - Optional target pet identifier.
   * @param vibePreset - Desired vibe preset tier.
   * @param signal - Request cancellation signal.
   * @returns Updated `PetView` after atomic persistence.
   */
  async setVibePreset(petId: PetId | string | undefined, vibePreset: PetVibePreset, signal: AbortSignal): Promise<PetView> {
    return this.updateProactiveSettings({ ...(petId === undefined ? {} : { petId }), vibePreset }, signal)
  }

  /**
   * Atomically update proactive chat & L0 ambient sight settings in `pet.json` under file lock without CAS races.
   * @param request - Partial proactive chat and ambient sight settings.
   * @param signal - Request cancellation signal.
   * @returns Updated `PetView`.
   */
  async updateProactiveSettings(
    request: {
      petId?: PetId | string
      enabled?: boolean
      vibePreset?: PetVibePreset
      ambientSightEnabled?: boolean
      dailyMaxTurns?: number
      dailyMaxTokens?: number
      voiceEnabled?: boolean
      voiceHotkey?: string
      desktopInteraction?: Partial<PetDesktopInteractionConfig>
    },
    signal: AbortSignal,
  ): Promise<PetView> {
    this.live()
    signal.throwIfAborted()
    if (request.vibePreset !== undefined && !isValidVibePreset(request.vibePreset)) {
      throw new Error('pet: invalid proactive vibe preset')
    }
    if (request.voiceEnabled !== undefined && typeof request.voiceEnabled !== 'boolean') {
      throw new Error('pet: invalid proactive voiceEnabled')
    }
    const rawWarehouseDir = request.desktopInteraction?.warehouseDir
    if (rawWarehouseDir !== undefined) {
      if (typeof rawWarehouseDir !== 'string' || hasAsciiControl(rawWarehouseDir) || Buffer.byteLength(rawWarehouseDir) > 512) {
        throw new Error('pet: invalid organizer warehouseDir')
      }
    }
    const normalizedHotkey = request.voiceHotkey === undefined ? undefined : normalizeVoiceHotkey(request.voiceHotkey)
    if (
      request.dailyMaxTurns !== undefined
      && (!Number.isSafeInteger(request.dailyMaxTurns) || request.dailyMaxTurns < 0 || request.dailyMaxTurns > 100)
    ) {
      throw new Error('pet: invalid proactive dailyMaxTurns')
    }
    if (
      request.dailyMaxTokens !== undefined
      && (!Number.isSafeInteger(request.dailyMaxTokens) || request.dailyMaxTokens < 0 || request.dailyMaxTokens > 100_000)
    ) {
      throw new Error('pet: invalid proactive dailyMaxTokens')
    }
    return this.locked(signal, async (collection) => {
      const targetId = request.petId !== undefined
        ? parsePetId(request.petId)
        : (Object.hasOwn(collection.state.pets, LEGACY_PET_ID)
          ? LEGACY_PET_ID
          : (() => {
            const firstKey = Object.keys(collection.state.pets)[0]
            return firstKey === undefined ? undefined : parsePetId(firstKey)
          })())
      if (targetId === undefined) throw new Error('pet: unknown or removed pet')
      const current = collection.state.pets[targetId]
      const runtime = this.runtimes.get(targetId)
      if (current === undefined || runtime === undefined) throw new Error('pet: unknown or removed pet')
      if (runtime.pending) throw new Error('pet: pending appearance confirmation')

      const baseProactive = proactiveChatSettings(current.profile)
      const nextVibe = request.vibePreset ?? baseProactive.vibePreset
      const nextEnabled = request.enabled !== undefined
        ? request.enabled
        : nextVibe === 'focus-silent'
          ? false
          : baseProactive.vibePreset === 'focus-silent' && request.vibePreset !== undefined
            ? true
            : baseProactive.enabled
      const nextVoiceEnabled = nextVibe === 'focus-silent'
        ? false
        : request.voiceEnabled !== undefined
          ? request.voiceEnabled
          : baseProactive.vibePreset === 'focus-silent' && request.vibePreset !== undefined
            ? true
            : baseProactive.voiceEnabled
      const nextProactive: PetProactiveChatConfig = {
        enabled: nextEnabled,
        vibePreset: nextVibe,
        dailyMaxTurns: request.dailyMaxTurns ?? baseProactive.dailyMaxTurns,
        dailyMaxTokens: request.dailyMaxTokens ?? baseProactive.dailyMaxTokens,
        voiceEnabled: nextVoiceEnabled,
        voiceHotkey: normalizedHotkey ?? baseProactive.voiceHotkey,
      }
      const desktopReq = request.desktopInteraction
      const baseDesktop = desktopInteractionSettings(current.profile)
      const nextDesktopInteraction: PetDesktopInteractionConfig = {
        desktopWatchEnabled: typeof desktopReq?.desktopWatchEnabled === 'boolean'
          ? desktopReq.desktopWatchEnabled
          : baseDesktop.desktopWatchEnabled,
        warehouseDir: typeof desktopReq?.warehouseDir === 'string'
          ? desktopReq.warehouseDir.trim()
          : baseDesktop.warehouseDir,
        edgePeekEnabled: typeof desktopReq?.edgePeekEnabled === 'boolean'
          ? desktopReq.edgePeekEnabled
          : baseDesktop.edgePeekEnabled,
        windowSupervisorEnabled: typeof desktopReq?.windowSupervisorEnabled === 'boolean'
          ? desktopReq.windowSupervisorEnabled
          : baseDesktop.windowSupervisorEnabled,
      }
      const nextProfile = {
        ...current.profile,
        proactiveChat: nextProactive,
        ...(request.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: request.ambientSightEnabled }),
        ...(desktopReq === undefined ? {} : { desktopInteraction: nextDesktopInteraction }),
      }
      return this.prepare(targetId, runtime, current, updateState(current, { profile: nextProfile }), signal, 'appearance', collection)
    })
  }

  /**
   * Change settings through the legacy single-pet entry point.
   * @param update owner设定。
   * @param expectedRevision 已展示的持久修订。
   * @param signal 提交前取消。
   * @returns 已提交或待实际解码确认的状态。
   */
  async configure(update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.configureFor(LEGACY_PET_ID, update, expectedRevision, signal)
  }
  /**
   * Apply a revision-checked settings change to one pet.
   * @param petId 宠物实例。
   * @param update owner设定。
   * @param expectedRevision 已见单宠修订。
   * @param signal 提交前取消。
   * @returns 已提交或待确认视图。
   */
  async configureFor(petId: PetId, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id), pending = runtime.pending
    // 关闭成长可撤销尚未进入writer的候选，包括仍在异步验证素材的确认。
    if (pending && pending.origin === 'growth' && pending.phase === 'prepared' && pending.expected === expectedRevision
      && runtime.state.revision === expectedRevision && update.growth?.enabled === false
      && Object.keys(update).length === 1 && Object.keys(update.growth).length === 1) {
      pending.revoked = true
      replacePending(runtime)
      this.invalidate(runtime); this.changedPet(runtime)
    }
    return this.lockedFor(id, runtime, signal, async (current, collection) => {
      this.compare(current, expectedRevision)
      const adjustsGrowth = runtime.pending?.origin === 'growth' && update.growth !== undefined && Object.keys(update).length === 1
      if (runtime.pending && !adjustsGrowth && !(update.enabled === false && Object.keys(update).length === 1)) throw new Error('pet: pending appearance confirmation')
      const stageSelected = update.growth?.currentStageId !== undefined && update.growth.currentStageId !== null
      const stageMappingChanged = update.appearance === undefined && update.growth?.stages !== undefined
      return this.prepare(id, runtime, current, updateState(current, update), signal, stageSelected || stageMappingChanged ? 'growth' : 'appearance', collection)
    })
  }
  /**
   * Prepare an imported appearance through the single-pet entry point.
   * @param manifestJson 形象声明。
   * @param files 相对路径素材。
   * @param expectedRevision CAS修订。
   * @param signal 提交前取消。
   * @returns pending候选，未永久换形。
   */
  async importAppearance(manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.importAppearanceFor(LEGACY_PET_ID, manifestJson, files, expectedRevision, signal)
  }
  /**
   * Prepare a validated custom appearance candidate for the selected pet.
   * @param petId 宠物实例。
   * @param manifestJson 形象声明。
   * @param files 素材。
   * @param expectedRevision 单宠修订。
   * @param signal 提交前取消。
   * @returns 待确认视图。
   */
  async importAppearanceFor(
    petId: PetId, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id)
    return this.lockedFor(id, runtime, signal, async (current, collection) => {
      if (runtime.pending) throw new Error('pet: pending appearance confirmation')
      this.compare(current, expectedRevision)
      const preview = this.assets.preview(manifestJson, files)
      const projected = updateState(current, { appearance: { id: preview.id, version: preview.version } })
      const changing = current.appearance === null || current.appearance.id !== preview.id || current.appearance.version !== preview.version
      if (!changing && projected.appearance && current.appearance) projected.appearance.revision = current.appearance.revision
      projected.revision = current.revision + 1
      const validated = parseState(projected, this.limits)
      this.assertWriteBudget(this.candidateView(runtime, validated, preview), validated.profile.workEnabled)
      if (changing) {
        const selection = validated.appearance
        if (selection === null) throw new Error('pet: imported appearance selection required')
        this.assertBudget({ ...this.runtimeView(runtime), pendingAppearance: {
          requestId: '0'.repeat(36), ...this.publicAppearance(preview, selection.revision),
        } })
      }
      signal.throwIfAborted()
      const candidate = await this.assets.install(manifestJson, files, signal)
      return this.prepare(id, runtime, current, updateState(current, { appearance: { id: candidate.id, version: candidate.version } }), signal, 'appearance', collection)
    })
  }
  /**
   * 用户主动选择随包提供的固定原版素材；仍需 renderer 确认后生效。
   * @param petId Identifier of the pet addressed by the operation.
   * @param expectedRevision State revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The selected pet with its built-in appearance candidate prepared.
   */
  async importBuiltinPetAppearance(petId: PetId, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id)
    return this.lockedFor(id, runtime, signal, async (current, collection) => {
      if (runtime.pending) throw new Error('pet: pending appearance confirmation')
      this.compare(current, expectedRevision)
      const preview = await this.assets.previewBuiltin()
      const projected = updateState(current, { appearance: { id: preview.id, version: preview.version } })
      const changing = current.appearance === null || current.appearance.id !== preview.id || current.appearance.version !== preview.version
      if (!changing && projected.appearance && current.appearance) projected.appearance.revision = current.appearance.revision
      projected.revision = current.revision + 1
      const validated = parseState(projected, this.limits)
      this.assertWriteBudget(this.candidateView(runtime, validated, preview), validated.profile.workEnabled)
      if (changing) {
        const selection = validated.appearance
        if (selection === null) throw new Error('pet: imported appearance selection required')
        this.assertBudget({ ...this.runtimeView(runtime), pendingAppearance: {
          requestId: '0'.repeat(36), ...this.publicAppearance(preview, selection.revision),
        } })
      }
      signal.throwIfAborted()
      const candidate = await this.assets.installBuiltin(signal)
      return this.prepare(id, runtime, current, updateState(current, { appearance: { id: candidate.id, version: candidate.version } }), signal, 'appearance', collection)
    })
  }
  /**
   * Resolve a prepared appearance through the single-pet entry point.
   * @param requestId 精确候选身份。
   * @param success 实际解码结果。
   * @param reason 失败说明，不持久化。
   * @param signal 提交前取消。
   * @returns 新有效形态或保留旧形态的状态。
   */
  async confirmAppearance(requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    return this.confirmAppearanceFor(LEGACY_PET_ID, requestId, success, reason, signal)
  }
  /**
   * Confirm or cancel the matching appearance candidate.
   * @param petId 宠物实例。
   * @param requestId 候选身份。
   * @param success 实际解码结果。
   * @param reason 失败说明。
   * @param signal 提交前取消。
   * @returns 该宠当前视图。
   */
  async confirmAppearanceFor(petId: PetId, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    this.live(); signal.throwIfAborted()
    if (Buffer.byteLength(reason) > 512) throw new Error('pet: confirmation reason byte limit')
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id)
    return this.lockedFor(id, runtime, signal, async (current, collection) => {
      const pending = runtime.pending
      if (!pending || pending.requestId !== requestId) throw new Error('pet: unknown pending request')
      if (!success) { replacePending(runtime); this.invalidate(runtime); this.changedPet(runtime); return this.runtimeView(runtime) }
      this.compare(current, pending.expected)
      const generation = runtime.generation
      const checked = await this.assets.load(pending.appearance.id, pending.appearance.version)
      this.live(); signal.throwIfAborted()
      if (this.runtimes.get(id) !== runtime || runtime.pending !== pending || pending.revoked || runtime.generation !== generation || runtime.state.revision !== pending.expected) throw new Error('pet: revoked pending appearance lease')
      // 同步租约复核至进入原子writer之间无await；writer开始后不回滚，断开仍保留新的代次/未就绪状态。
      pending.phase = 'committing'
      try { return await this.commit(id, runtime, pending.next, checked, signal, collection, pending) }
      finally {
        if (runtime.pending === pending) {
          if (this.wasRevoked(pending)) replacePending(runtime)
          else pending.phase = 'prepared'
        }
      }
    })
  }
  private wasRevoked(pending: Pending): boolean { return pending.revoked }
  /**
   * Read an action asset through the single-pet entry point.
   * @param id 当前或候选形象。
   * @param version 版本。
   * @param name 已准入动作。
   * @param signal 读取取消。
   * @returns 单素材及摘要，无绝对路径。
   */
  async asset(id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    return this.assetFor(LEGACY_PET_ID, id, version, name, signal)
  }
  /**
   * Read the requested action asset for the selected pet and appearance.
   * @param petId 宠物实例。
   * @param id 当前或候选形象。
   * @param version 版本。
   * @param name 已准入动作。
   * @param signal 读取取消。
   * @returns 单素材。
   */
  async assetFor(petId: PetId, id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    this.live(); signal.throwIfAborted()
    const key = parsePetId(petId)
    if (this.needsPetRefresh(key)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(key)
    if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) throw new Error('pet: asset appearance not current or pending')
    const asset = await this.assets.asset(id, version, name, signal)
    signal.throwIfAborted(); this.live()
    if (this.needsPetRefresh(key)) await this.refreshFromDisk(signal)
    if (this.runtimes.get(key) !== runtime) throw new Error('pet: unknown or removed pet')
    if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) throw new Error('pet: asset appearance not current or pending')
    return asset
  }
  /**
   * Apply a growth event through the single-pet entry point.
   * @param session 真实根会话。 @param targetStageId 用户配置阶段。 @param eventId 去重身份。
   * @param expectedRevision CAS修订。 @param signal 提交前取消。
   * @returns 候选或已提交状态，重复事件不重复成长。
   * @param targetStageId Growth stage to apply to the selected pet.
   * @param eventId Idempotency key identifying this event.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async grow(
    session: SessionId, targetStageId: string, eventId: string, expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    return this.growFor(LEGACY_PET_ID, session, targetStageId, eventId, expectedRevision, signal)
  }
  /**
   * Prepare a growth stage transition for the selected pet.
   * @param petId 宠物实例。 @param _session 原根会话。 @param targetStageId 已配置阶段。
   * @param eventId 事件身份。 @param expectedRevision 单宠修订。 @param signal 提交前取消。
   * @param requireSoleLegacy 为true时在写锁内要求唯一旧宠。 @returns 该宠候选或提交视图。
   * @param _session Owning Session supplied by the Remote dispatcher.
   * @param targetStageId Growth stage to apply to the selected pet.
   * @param expectedRevision State revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The selected pet after preparing the requested growth transition.
   */
  async growFor(
    petId: PetId, _session: SessionId, targetStageId: string, eventId: string,
    expectedRevision: number, signal: AbortSignal, requireSoleLegacy = false,
  ): Promise<PetView> {
    this.live(); signal.throwIfAborted(); text(eventId, 256); text(targetStageId)
    const id = parsePetId(petId)
    if (requireSoleLegacy) return this.locked(signal, async (collection) => {
      const current = collection.state.pets[id], runtime = this.runtimes.get(id)
      if (id !== LEGACY_PET_ID || Object.keys(collection.state.pets).length !== 1 || current === undefined || runtime === undefined) {
        throw new Error('pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id')
      }
      return this.applyGrowth(id, runtime, current, collection, targetStageId, eventId, expectedRevision, signal)
    })
    if (this.needsPetRefresh(id)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(id)
    return this.lockedFor(id, runtime, signal, async (current, collection) =>
      this.applyGrowth(id, runtime, current, collection, targetStageId, eventId, expectedRevision, signal))
  }
  private async applyGrowth(
    id: PetId, runtime: PetRuntime, current: PetState, collection: PetCollectionRead,
    targetStageId: string, eventId: string, expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    const previous = current.processedGrowthEvents.find(row => row.id === eventId)
    if (previous) { if (previous.targetStageId !== targetStageId) throw new Error('pet: growth event identity mismatch'); return this.runtimeView(runtime) }
    if (runtime.pending) throw new Error('pet: pending appearance confirmation')
    this.compare(current, expectedRevision)
    if (!current.growth.enabled) throw new Error('pet: growth disabled')
    if (!current.growth.stages.some(row => row.id === targetStageId)) throw new Error('pet: unknown growth stage')
    const next = updateState(current, { growth: { currentStageId: targetStageId } })
    next.processedGrowthEvents.push({ id: eventId, targetStageId })
    next.processedGrowthEvents = next.processedGrowthEvents.slice(-this.limits.maxGrowthEvents)
    return this.prepare(id, runtime, current, next, signal, 'growth', collection)
  }
  private syncWorkExpiryTimer(): void {
    if (this.workExpiryTimer !== undefined) {
      clearTimeout(this.workExpiryTimer)
      this.workExpiryTimer = undefined
    }
    if (this.disposed || this.closing) return
    let earliestExpiry: number | undefined
    for (const entry of this.work.values()) {
      if (entry.state !== 'success' && entry.state !== 'error') continue
      const expiresAt = entry.updatedAt + WORK_TERMINAL_KEEP_MS + 1
      if (earliestExpiry === undefined || expiresAt < earliestExpiry) earliestExpiry = expiresAt
    }
    if (earliestExpiry === undefined) return
    const delay = Math.min(2_147_483_647, Math.max(0, earliestExpiry - Date.now()))
    const timer = setTimeout(() => {
      if (this.workExpiryTimer !== timer) return
      this.workExpiryTimer = undefined
      if (this.disposed || this.closing) return
      const now = Date.now()
      let expired = false
      for (const [sessionId, entry] of this.work) {
        if ((entry.state === 'success' || entry.state === 'error') && now - entry.updatedAt > WORK_TERMINAL_KEEP_MS) {
          this.work.delete(sessionId)
          this.workHasTodoTask.delete(sessionId)
          expired = true
        }
      }
      this.syncWorkExpiryTimer()
      if (expired) this.changedWork()
    }, delay)
    timer.unref()
    this.workExpiryTimer = timer
  }
  /**
   * Update the desktop pet work-state display.
   * @param sessionId 产生事件的原根会话。
   * @param state 新档位；null 清除该会话。
   * @param task 可选任务详情。
   * @param title 可选会话短标题（最多保留 24 个字符）。
   */
  setWork(sessionId: string, state: PetWorkState | null, task?: string | null, title?: string | null): void {
    this.live()
    if (state === null) {
      this.work.delete(sessionId)
      this.workHasTodoTask.delete(sessionId)
    } else {
      const prev = this.work.get(sessionId)
      const rawTitle = typeof title === 'string' && title.trim().length > 0 ? title.trim() : prev?.title
      const boundedTitle = rawTitle ? Array.from(rawTitle).slice(0, 24).join('') : undefined
      let nextTask: string | null
      if (state === 'thinking') {
        this.workHasTodoTask.delete(sessionId)
        nextTask = task ?? null
      } else if (this.workHasTodoTask.has(sessionId)) {
        nextTask = prev?.task ?? null
      } else {
        nextTask = task === undefined ? (prev?.task ?? null) : task
      }
      this.work.set(sessionId, {
        state,
        task: nextTask,
        ...(boundedTitle === undefined ? {} : { title: boundedTitle }),
        updatedAt: Date.now(),
      })
    }
    this.syncWorkExpiryTimer()
    this.changedWork()
  }
  /**
   * Record the work task feeding desktop pet status arbitration.
   * @param sessionId 原根会话。
   * @param task todo 当前项；没有活动条目时不制造幽灵条目。
   */
  setWorkTask(sessionId: string, task: string | null): void {
    this.live()
    const entry = this.work.get(sessionId)
    if (entry === undefined) return
    if (typeof task === 'string' && task.length > 0) this.workHasTodoTask.add(sessionId)
    else this.workHasTodoTask.delete(sessionId)
    entry.task = task; entry.updatedAt = Date.now()
    this.syncWorkExpiryTimer()
    this.changedWork()
  }
  /**
   * Clear any cached work-state arbitration entry when a root Session is disposed.
   * @param sessionId 已退出原根会话身份。
   * @returns 若存在旧条目并已清理则返回 `true`。
   */
  clearWork(sessionId: string): boolean {
    if (this.disposed || this.closing) return false
    if (!this.work.delete(sessionId)) return false
    this.workHasTodoTask.delete(sessionId)
    this.syncWorkExpiryTimer()
    this.changedWork()
    return true
  }
  /**
   * Read the appearance action catalog through the single-pet entry point.
   * @param id 当前或候选形象。
   * @param version 版本。
   * @returns 完整机械动作目录，不进入16 KiB状态投影。
   */
  catalog(id: string, version: string): PetCatalog { return this.catalogFor(LEGACY_PET_ID, id, version) }
  /**
   * Read the action catalog for the selected pet and appearance.
   * @param petId 宠物实例。
   * @param id 当前或候选形象。
   * @param version 版本。
   * @returns 该宠已准入的动作目录。
   */
  catalogFor(petId: PetId, id: string, version: string): PetCatalog {
    const runtime = this.runtime(petId)
    const current = runtime.appearance
    const selected = runtime.state.appearance
    if (current && selected && current.id === id && current.version === version) {
      return { id, version, revision: selected.revision, actions: current.actions.map(
        ({ name, role, pool, category, weight, noMirror, movement, sleepPhase }) => ({
          name, role, pool, ...(category === undefined ? {} : { category }), ...(weight === undefined ? {} : { weight }),
          ...(noMirror === undefined ? {} : { noMirror }), ...(movement === undefined ? {} : { movement }),
          ...(sleepPhase === undefined ? {} : { sleepPhase }),
        })), scheduler: structuredClone(current.scheduler) }
    }
    const pending = runtime.pending
    if (pending && !pending.revoked && pending.appearance.id === id && pending.appearance.version === version) {
      return { id, version, revision: pending.next.appearance.revision, actions: pending.appearance.actions.map(
        ({ name, role, pool, category, weight, noMirror, movement, sleepPhase }) => ({
          name, role, pool, ...(category === undefined ? {} : { category }), ...(weight === undefined ? {} : { weight }),
          ...(noMirror === undefined ? {} : { noMirror }), ...(movement === undefined ? {} : { movement }),
          ...(sleepPhase === undefined ? {} : { sleepPhase }),
        })), scheduler: structuredClone(pending.appearance.scheduler) }
    }
    throw new Error('pet: catalog appearance not current or pending')
  }
  /**
   * Record renderer readiness through the single-pet entry point.
   * @param session 发起互动的根会话；owner本地动作为null。
   * @param generation 当前Host代次。
   * @param greetingOptions 可选静默与心情状态。
   * @returns 载体就绪，不授予动作权限。
   */
  rendererReady(
    session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView {
    return this.rendererReadyFor(LEGACY_PET_ID, session, generation, greetingOptions)
  }
  /**
   * Record readiness for the matching renderer generation.
   * @param petId 宠物实例。
   * @param session 原根会话或null。
   * @param generation 此宠代次。
   * @param greetingOptions 可选静默与心情状态。
   * @returns 该宠载体就绪状态。
   */
  rendererReadyFor(
    petId: PetId, session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView {
    const id = parsePetId(petId), runtime = this.runtime(id)
    // 会话归属只影响输入路由；渲染载体就绪不再依赖任何持久绑定。
    if (session !== null) text(session, 128)
    if (generation !== runtime.generation || runtime.pending) throw new Error('pet: stale renderer generation or pending appearance')
    if (!runtime.appearance) throw new Error('pet: no confirmed appearance')
    runtime.ready = true; this.changedPet(runtime)
    const view = this.runtimeView(runtime)
    if (runtime.state.enabled && startupGreetingSettings(runtime.state.profile).enabled
      && greetingOptions?.silent !== true && !this.startupGreetedPets.has(id)) {
      this.startupGreetedPets.add(id)
      const now = greetingOptions?.now ?? new Date()
      const nextCursor = this.greetingCursorByPet.get(id) ?? 0
      if (greetingOptions?.random === undefined) this.greetingCursorByPet.set(id, nextCursor + 1)
      const effectiveMood = greetingOptions?.moodLabel ?? runtime.moodLabel
      const greetingText = buildStartupGreeting({
        name: runtime.state.profile.name,
        now,
        ...(runtime.state.profile.startupGreeting?.lines === undefined ? {} : { lines: runtime.state.profile.startupGreeting.lines }),
        ...(greetingOptions?.random === undefined ? { cursor: nextCursor } : { random: greetingOptions.random }),
        ...(effectiveMood === undefined ? {} : { moodLabel: effectiveMood }),
      })
      return {
        ...view,
        startupGreeting: {
          greetingId: randomUUID(),
          generation: runtime.generation,
          text: greetingText,
          expiresAt: now.getTime() + 10_000,
        },
      }
    }
    return greetingOptions === undefined ? view : { ...view, startupGreeting: null }
  }
  /**
   * Retire a renderer through the single-pet entry point.
   * @param generation 断开的Host代次；旧回调不影响后继。
   * @returns 失效后状态；用户开关不因断线改写。
   */
  rendererDetached(generation: number): PetView {
    return this.rendererDetachedFor(LEGACY_PET_ID, generation)
  }
  /**
   * Retire the selected renderer generation and its receipts.
   * @param petId 宠物实例。
   * @param generation 断开的此宠代次。
   * @returns 该宠失效后视图。
   */
  rendererDetachedFor(petId: PetId, generation: number): PetView {
    const runtime = this.runtime(petId)
    if (generation === runtime.generation) {
      // writer已开始的事务仍拥有准入门；撤销公开候选也不能让旧形态在提交期间重新ready/play。
      if (runtime.pending?.phase === 'committing') runtime.pending.revoked = true
      else replacePending(runtime)
      this.invalidate(runtime); this.changedPet(runtime)
    }
    return this.runtimeView(runtime)
  }
  /**
   * Request an action through the single-pet playback entry point.
   * @param session 真实根会话。 @param name 当前动作。 @param appearanceRevision 当前修订。
   * @param commandId 工具调用或owner请求身份。 @returns accepted受理记录，忙时拒绝而不抢占。
   * @param name Name of the requested resource or action.
   * @param appearanceRevision Revision of the requested or previously displayed appearance.
   * @returns The playback record accepted for the selected action.
   */
  play(session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    return this.playFor(LEGACY_PET_ID, session, name, appearanceRevision, commandId)
  }
  /**
   * Dispatch an action to the selected pet renderer.
   * @param petId 宠物实例。
   * @param session 原根会话。
   * @param name 动作。
   * @param appearanceRevision 形象修订。
   * @param commandId 请求身份。
   * @returns 此宠动作受理记录。
   */
  playFor(petId: PetId, session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    const id = parsePetId(petId), runtime = this.runtime(id)
    text(name); text(commandId)
    if (runtime.writing) throw new Error('pet: commit in progress; retry')
    if (!runtime.state.enabled || !runtime.ready || runtime.pending || !runtime.appearance || !runtime.state.appearance) throw new Error('pet: renderer not ready')
    if (runtime.state.appearance.revision !== appearanceRevision) throw new Error('pet: appearance revision conflict')
    if (!runtime.appearance.actions.some(row => row.name === name)) throw new Error('pet: unknown current action')
    const now = Date.now()
    const prospective: PlaybackRecord = {
      playbackId: brandString<PlaybackRecord['playbackId']>(`pb-${'z'.repeat(11)}-${'z'.repeat(11)}`),
      petId: id, sessionId: session, commandId, name, appearanceRevision,
      rendererGeneration: runtime.generation, status: 'accepted', createdAt: now, updatedAt: now, rendererTerminalReported: false,
    }
    this.assertBudget({ ...this.runtimeView(runtime), command: prospective })
    const record = runtime.playback.create({
      petId: id, sessionId: session, commandId, name, appearanceRevision,
      rendererGeneration: runtime.generation,
    })
    runtime.command = record; this.changedPet(runtime); return record
  }
  /**
   * Stop playback through the single-pet entry point.
   * @returns 只请求停止当前动作，实际结果须renderer报告。
   */
  stop(): PlaybackRecord | null { return this.stopFor(LEGACY_PET_ID) }
  /**
   * Stop the current action of the selected pet.
   * @param petId 宠物实例。
   * @returns 此宠的停止请求记录。
   */
  stopFor(petId: PetId): PlaybackRecord | null {
    const runtime = this.runtime(petId)
    if (runtime.command) runtime.playback.requestCancel(runtime.command, 'user-stop')
    this.changedPet(runtime)
    return this.runtimeView(runtime).command
  }
  /**
   * Record a playback receipt through the single-pet entry point.
   * @param receipt 完整身份的renderer报告。
   * @returns 接受或拒绝；旧代次不改当前状态。
   */
  report(receipt: PlaybackReport): PlaybackOutcome {
    return this.reportFor(LEGACY_PET_ID, receipt)
  }
  /**
   * Record a playback receipt for the selected pet and renderer generation.
   * @param petId 宠物实例。
   * @param receipt 完整渲染回执。
   * @returns 接受、重复或身份拒绝结论。
   */
  reportFor(petId: PetId, receipt: PlaybackReport): PlaybackOutcome {
    const id = parsePetId(petId), runtime = this.runtime(id)
    if (receipt.petId !== id) return 'identity-mismatch'
    const active = runtime.command
    if (!active || receipt.rendererGeneration !== runtime.generation || receipt.sessionId !== active.sessionId
      || receipt.appearanceRevision !== active.appearanceRevision) return 'identity-mismatch'
    if (typeof receipt.reason === 'string' && (Buffer.byteLength(receipt.reason) > 256 || hasAsciiControl(receipt.reason))) return 'invalid'
    const result = runtime.playback.report(receipt); if (result === 'ok') this.changedPet(runtime); return result
  }
  /**
   * Wait for the matching desktop action receipt.
   * @param record 精确动作请求。
   * @param signal 取消时立即请求停止，仍由Store等待实际终态或有界预算。
   * @returns 真实回执或未确认状态，不伪报完成；官方工具层处理调用取消。
   */
  async waitForCommand(record: PlaybackRecord, signal: AbortSignal): Promise<PlaybackRecord> {
    if (this.needsPetRefresh(record.petId)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(record.petId)
    const aborted = () => {
      runtime.playback.requestCancel(record, 'tool-cancelled')
      if (!this.disposed && this.runtimes.get(record.petId) === runtime) this.changedPet(runtime)
    }
    signal.addEventListener('abort', aborted, { once: true })
    try {
      if (signal.aborted) aborted()
      const result = await runtime.playback.waitFor(record, terminal, this.limits.actionWaitMs)
      return result?.record ?? { ...record }
    } finally { signal.removeEventListener('abort', aborted) }
  }
  /** 收回等待与内存，不伪造物理停止或提交候选形态。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.workExpiryTimer !== undefined) {
      clearTimeout(this.workExpiryTimer)
      this.workExpiryTimer = undefined
    }
    this.workHasTodoTask.clear()
    this.stopWatcher()
    this.syncAbort.abort(new Error('pet store disposed'))
    for (const runtime of this.runtimes.values()) {
      this.clearWhisper(runtime, 'deferred')
      replacePending(runtime)
      runtime.playback.dispose()
      runtime.observers.clear()
    }
    this.runtimes.clear()
    this.observers.clear()
    this.chatReplyObservers.clear()
    this.silentNoticeObservers.clear()
    this.chatSessions.clear()
    this.trackedChatInputs.clear()
    this.verifiedPetMessages.clear()
  }
}
