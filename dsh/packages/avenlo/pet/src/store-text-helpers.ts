/**
 * Pure text sanitization, quick-chat reply extraction, bubble-action/silent-notice normalization,
 * whisper turn-end helpers, snapshot byte-budget guards, and proactive profile projection helpers
 * extracted from {@link PetStore}. Zero I/O, zero timers, zero global mutable state.
 */
import type { ValidatedAppearance } from './appearance.ts'
import { parsePetId, type PetCollectionState } from './collection.ts'
import { stripToolCallMarkup } from './ephemeral-chat.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import {
  desktopInteractionSettings,
  isValidVibePreset,
  normalizeVoiceHotkey,
  proactiveChatSettings,
  sanitizePersistedOrganizeRules,
} from './state.ts'
import type {
  PetBubbleAction,
  PetBubbleCapsule,
  PetCatalog,
  PetCollectionView,
  PetDesktopInteractionConfig,
  PetId,
  PetNoticeActionHint,
  PetProactiveChatConfig,
  PetProfile,
  PetVibePreset,
  PetView,
} from './types.ts'

/** Maximum code points kept in a silent bubble notice line. */
export const SILENT_NOTICE_MAX_CHARS = 140
/** Maximum UTF-8 byte length allowed for a silent bubble notice line. */
export const SILENT_NOTICE_MAX_BYTES = 512
/** Maximum number of recent whisper lines retained in memory per scope. */
export const MAX_RECENT_WHISPERS = 6
/** Fallback quick-chat notice shown when a turn is blocked before completion. */
export const BLOCKED_CHAT_REPLY_TEXT = '本轮消息未通过前置检查，点开主窗可查看详情或重试。'

const SPOKEN_TAG_RE = /<spoken>([\s\S]*?)<\/spoken>/i
const CODE_FENCE_RE = /```[\s\S]*?```/g

/** Optional interactive metadata accepted by `PetStore.pushSilentNotice`. */
export interface PetSilentNoticeOptions {
  readonly noticeId?: string
  readonly actions?: readonly PetBubbleAction[]
  readonly priority?: 'normal' | 'interactive'
  readonly actionHint?: PetNoticeActionHint
  readonly imageName?: string
  readonly capsule?: PetBubbleCapsule
  readonly walkTarget?: { readonly x: number; readonly y: number }
}

/** Validated, bounded silent-notice payload ready to project onto live pet runtimes. */
export interface NormalizedSilentNoticePayload {
  readonly text: string
  readonly ttlMs: number
  readonly noticeId?: string
  readonly actions?: readonly PetBubbleAction[]
  readonly priority?: 'normal' | 'interactive'
  readonly actionHint?: PetNoticeActionHint
  readonly imageName?: string
  readonly capsule?: PetBubbleCapsule
  readonly walkTarget?: { readonly x: number; readonly y: number }
}

/** Partial proactive-chat, ambient-sight, voice, and desktop-interaction settings update. */
export interface ProactiveSettingsPatch {
  readonly petId?: PetId | string
  readonly enabled?: boolean
  readonly vibePreset?: PetVibePreset
  readonly ambientSightEnabled?: boolean
  readonly dailyMaxTurns?: number
  readonly dailyMaxTokens?: number
  readonly voiceEnabled?: boolean
  readonly voiceHotkey?: string
  readonly desktopInteraction?: Partial<PetDesktopInteractionConfig>
}

/** Minimal assistant content-block shape inspected when extracting bubble text. */
export interface AssistantContentBlockLike {
  readonly type: string
  readonly text?: string
}

/**
 * Reject ASCII control characters (`0x00..0x1f`, `0x7f`) so invalid filenames or identifiers
 * never enter persisted pet state or transient bubbles.
 * @param value - Input string to inspect.
 * @returns `true` if `value` contains any ASCII control character.
 */
export function hasAsciiControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Strip CR (`0x0d`) and replace remaining ASCII control characters with spaces (optionally keeping LF).
 * @param value - Raw reply string.
 * @param keepNewlines - When `true`, preserves `\n` (`0x0a`) for line splitting.
 * @returns Sanitized text free of ASCII control characters.
 */
export function sanitizeReplyText(value: string, keepNewlines: boolean): string {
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

/**
 * Truncate a string to at most `maxPoints` Unicode code points, appending `…` when clipped.
 * @param value - Input string to truncate.
 * @param maxPoints - Maximum allowed Unicode code points.
 * @returns Original string when within budget, or clipped string ending with `…`.
 */
export function truncateCodePoints(value: string, maxPoints: number): string {
  const points = Array.from(value)
  if (points.length <= maxPoints) return value
  return `${points.slice(0, Math.max(1, maxPoints - 1)).join('').trimEnd()}…`
}

/**
 * Bound a silent bubble notice line simultaneously by Unicode code-point count and UTF-8 byte length.
 * @param value - Trimmed notice text.
 * @param maxChars - Maximum code points (defaults to {@link SILENT_NOTICE_MAX_CHARS}).
 * @param maxBytes - Maximum UTF-8 bytes (defaults to {@link SILENT_NOTICE_MAX_BYTES}).
 * @returns Display-ready text guaranteed to fit both limits.
 */
export function fitSilentNoticeText(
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

function isReadonlyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

/**
 * Validate and sanitize up to 3 interactive bubble actions, rejecting malformed entries fail-closed.
 * @param actions - Optional candidate bubble actions list.
 * @returns Validated copy of actions, or `undefined` when omitted or any action fails validation.
 */
export function sanitizeBubbleActions(
  actions: readonly PetBubbleAction[] | undefined,
): PetBubbleAction[] | undefined {
  if (actions === undefined) return undefined
  const rawActions: unknown = actions
  if (!isReadonlyArray(rawActions) || rawActions.length > 3) return undefined
  if (rawActions.length === 0) return []
  const validated: PetBubbleAction[] = []
  for (const rawItem of rawActions) {
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) return undefined
    const item: Record<string, unknown> = { ...rawItem }
    const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
    const label = typeof item['label'] === 'string' ? item['label'].trim() : ''
    if (!id || id.length > 64 || hasAsciiControl(id)) return undefined
    if (!label || label.length > 32 || hasAsciiControl(label)) return undefined
    const rawSession = item['sessionId']
    if (rawSession !== undefined && typeof rawSession !== 'string') return undefined
    const sessionId = rawSession === undefined ? undefined : rawSession.trim()
    if (sessionId !== undefined && (!sessionId || sessionId.length > 128 || hasAsciiControl(sessionId))) {
      return undefined
    }
    const rawDraft = item['draft']
    if (rawDraft !== undefined && typeof rawDraft !== 'string') return undefined
    const draft = rawDraft === undefined ? undefined : rawDraft.trim()
    if (draft !== undefined && (!draft || draft.length > 512 || hasAsciiControl(draft))) {
      return undefined
    }
    validated.push({
      id,
      label,
      ...(item['primary'] === true ? { primary: true } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(draft === undefined ? {} : { draft }),
    })
  }
  return validated
}

/**
 * Validate and normalize transient silent-notice text, TTL, actions, meme image, capsule, and walk target.
 * @param noticeText - Candidate bubble text.
 * @param ttlMs - Requested lifetime in milliseconds (clamped to `500..60_000`, default `6_000`).
 * @param options - Optional interactive bubble metadata.
 * @returns Normalized silent-notice payload, or `undefined` when required validation fails.
 */
export function normalizeSilentNoticePayload(
  noticeText: string,
  ttlMs: number,
  options?: PetSilentNoticeOptions,
): NormalizedSilentNoticePayload | undefined {
  const trimmed = noticeText.trim()
  if (!trimmed || hasAsciiControl(trimmed)) return undefined
  const text = fitSilentNoticeText(trimmed)
  const noticeId = options?.noticeId === undefined ? undefined : options.noticeId.trim()
  if (noticeId !== undefined && (!noticeId || noticeId.length > 128 || hasAsciiControl(noticeId))) {
    return undefined
  }
  const actions = sanitizeBubbleActions(options?.actions)
  if (options?.actions !== undefined && actions === undefined) return undefined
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

  return {
    text,
    ttlMs: boundedTtl,
    ...(noticeId === undefined ? {} : { noticeId }),
    ...(actions === undefined || actions.length === 0 ? {} : { actions }),
    ...(priority === undefined ? {} : { priority }),
    ...(actionHint === undefined ? {} : { actionHint }),
    ...(imageName === undefined ? {} : { imageName }),
    ...(capsule === undefined ? {} : { capsule }),
    ...(walkTarget === undefined ? {} : { walkTarget }),
  }
}

/**
 * Insert `line` at the head of a deduplicated bounded recent-whisper list (newest-first).
 * @param list - Mutable recent-whisper buffer.
 * @param line - Newly published whisper line.
 * @param maxItems - Maximum entries retained (defaults to {@link MAX_RECENT_WHISPERS}).
 */
export function pushBoundedWhisperLine(
  list: string[],
  line: string,
  maxItems = MAX_RECENT_WHISPERS,
): void {
  const idx = list.indexOf(line)
  if (idx >= 0) list.splice(idx, 1)
  list.unshift(line)
  if (list.length > maxItems) list.length = maxItems
}

/**
 * Slice a read-only bounded prefix from a recent-whisper list.
 * @param list - Stored recent-whisper entries.
 * @param limit - Requested maximum entries (clamped to `0..MAX_RECENT_WHISPERS`).
 * @returns Bounded slice of recent whisper lines.
 */
export function sliceRecentWhisperLines(
  list: readonly string[],
  limit = MAX_RECENT_WHISPERS,
): readonly string[] {
  return list.slice(0, Math.max(0, Math.min(MAX_RECENT_WHISPERS, limit)))
}

/**
 * Join text content blocks from an assistant message event for quick-chat reply extraction.
 * @param blocks - Assistant message content blocks.
 * @returns Trimmed newline-joined text blocks.
 */
export function extractAssistantTextFromBlocks(blocks: readonly AssistantContentBlockLike[]): string {
  return blocks
    .filter((block): block is { readonly type: 'text'; readonly text: string } => (
      block.type === 'text' && typeof block.text === 'string'
    ))
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Resolve the concise bubble reply shown to the owner when a pet quick-chat turn finishes.
 * @param reasonKind - Session `turn/end` reason discriminant (`completed`, `max-tokens`, `aborted`, `blocked`, etc.).
 * @param assistantText - Optional accumulated assistant text observed during the turn.
 * @returns Concise Chinese bubble reply text.
 */
export function resolveChatTurnEndReplyText(
  reasonKind: string,
  assistantText: string | undefined,
): string {
  if (reasonKind === 'completed') {
    const concise = assistantText === undefined ? undefined : extractPetChatReplyText(assistantText)
    return concise ?? '已处理完成，可在主窗查看详情。'
  }
  if (reasonKind === 'max-tokens') {
    const concise = assistantText === undefined ? undefined : extractPetChatReplyText(assistantText)
    return concise ?? '回复过长未写完，点开主窗可查看详情或继续。'
  }
  if (reasonKind === 'aborted') {
    return '本轮思考已中断，随时可以再告诉我。'
  }
  if (reasonKind === 'blocked') {
    return BLOCKED_CHAT_REPLY_TEXT
  }
  return '刚才回复没有完成，点开主窗可查看详情或重试。'
}

/**
 * Extract pure text whisper output from assistant message blocks (ignoring reasoning blocks and
 * rejecting non-text tool blocks or outputs exceeding 256 UTF-8 bytes).
 * @param blocks - Assistant message content blocks.
 * @returns Bounded text output when eligible for a pet whisper bubble, else `undefined`.
 */
export function extractWhisperAssistantOutput(
  blocks: readonly AssistantContentBlockLike[],
): string | undefined {
  const textResponse = blocks.every(block => block.type === 'text' || block.type === 'reasoning')
  if (!textResponse) return undefined
  const output = blocks
    .filter((block): block is { readonly type: 'text'; readonly text: string } => (
      block.type === 'text' && typeof block.text === 'string'
    ))
    .map(block => block.text)
    .join('')
  return Buffer.byteLength(output) <= 256 ? output : undefined
}

/**
 * Verify that an extracted whisper string is non-empty, free of control characters, and `<= 256` UTF-8 bytes.
 * @param output - Candidate whisper output string.
 * @returns `true` if `output` satisfies whisper publication invariants.
 */
export function isValidWhisperOutputText(output: string | undefined): output is string {
  return output !== undefined
    && output.trim() !== ''
    && !hasAsciiControl(output)
    && Buffer.byteLength(output) <= 256
}

/**
 * Compute worst-case serialized domain projection byte size for a `PetView`, reserving space for
 * terminal command receipts and maximum JSON escaping so accepted commands cannot fail budget later.
 * @param view - Candidate single-pet view snapshot.
 * @returns Worst-case UTF-8 JSON payload size in bytes.
 */
export function measurePetViewBudgetBytes(view: PetView): number {
  const value: PetView = {
    ...view,
    renderer: { generation: Number.MAX_SAFE_INTEGER, ready: false },
    command: view.command === null ? null : {
      ...view.command,
      status: 'cancelled',
      createdAt: Number.MAX_SAFE_INTEGER,
      updatedAt: Number.MAX_SAFE_INTEGER,
      endedAt: Number.MAX_SAFE_INTEGER,
      cancelRequestedAt: Number.MAX_SAFE_INTEGER,
      reason: '\\'.repeat(256),
      cancelReason: 'renderer-invalidated',
      rendererTerminalReported: false,
    },
  }
  return Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value }))
}

/**
 * Assert that a `PetView` fits inside the configured `maxSnapshotBytes` domain projection budget.
 * @param view - Candidate single-pet view snapshot.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 */
export function assertPetViewBudget(view: PetView, maxSnapshotBytes: number): void {
  if (measurePetViewBudgetBytes(view) > maxSnapshotBytes) {
    throw new Error('pet: own domain byte limit')
  }
}

/**
 * Assert that a persisted write view (and its active-work projection when enabled) fits within budget.
 * @param view - Candidate post-write single-pet view.
 * @param workEnabled - Whether work-state projection is enabled on the pet profile.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 */
export function assertPetWriteBudget(
  view: PetView,
  workEnabled: boolean,
  maxSnapshotBytes: number,
): void {
  assertPetViewBudget(view, maxSnapshotBytes)
  if (workEnabled) {
    assertPetViewBudget({ ...view, work: { state: 'thinking', task: '…' } }, maxSnapshotBytes)
  }
}

/**
 * Trim `workSessions` and binary-search truncate `work.task` so a live `PetView` always fits within
 * `maxSnapshotBytes` without dropping persistent pet fields.
 * @param view - Raw runtime `PetView` before budget fitting.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 * @returns Budget-compliant `PetView`.
 */
export function fitPetWorkBudget(view: PetView, maxSnapshotBytes: number): PetView {
  if (measurePetViewBudgetBytes(view) <= maxSnapshotBytes) return view
  let current = view
  if (current.workSessions !== undefined && current.workSessions.length > 0) {
    for (let count = current.workSessions.length - 1; count >= 1; count -= 1) {
      const candidate: PetView = { ...current, workSessions: current.workSessions.slice(0, count) }
      if (measurePetViewBudgetBytes(candidate) <= maxSnapshotBytes) return candidate
    }
    const { workSessions: _omitted, ...withoutSessions } = current
    if (measurePetViewBudgetBytes(withoutSessions) <= maxSnapshotBytes) return withoutSessions
    current = withoutSessions
  }
  const task = current.work.task
  if (task === null) throw new Error('pet: work view byte limit')
  const points = Array.from(task)
  let low = 0
  let high = points.length
  let best: PetView | undefined
  while (low <= high) {
    const length = Math.floor((low + high) / 2)
    const candidate: PetView = {
      ...current,
      work: { ...current.work, task: `${points.slice(0, length).join('')}…` },
    }
    if (measurePetViewBudgetBytes(candidate) <= maxSnapshotBytes) {
      best = candidate
      low = length + 1
    } else {
      high = length - 1
    }
  }
  if (best === undefined) throw new Error('pet: work view byte limit')
  return best
}

/**
 * Assert that the serialized pet collection summary fits inside `maxSnapshotBytes`.
 * @param summary - Projected pet collection summary.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 */
export function assertPetCollectionBudget(summary: PetCollectionView, maxSnapshotBytes: number): void {
  const bytes = Buffer.byteLength(JSON.stringify({ domain: 'avenlo-pet', scope: { kind: 'global' }, value: summary }))
  if (bytes > maxSnapshotBytes) {
    throw new Error('pet: collection domain byte limit')
  }
}

/**
 * Project a validated appearance into the bounded public `PetView['appearance']` shape without filesystem paths.
 * @param appearance - Validated appearance asset metadata.
 * @param revision - Appearance revision counter.
 * @param metadata - Whether to include optional `pool` and `category` action metadata.
 * @returns Public appearance projection.
 */
export function projectPublicAppearance(
  appearance: ValidatedAppearance,
  revision: number,
  metadata = false,
): NonNullable<PetView['appearance']> {
  return {
    id: appearance.id,
    version: appearance.version,
    revision,
    actions: appearance.actions.map(({ name, role, pool, category }) => ({
      name,
      role,
      ...(metadata ? { pool } : {}),
      ...(metadata && category !== undefined ? { category } : {}),
    })),
  }
}

/**
 * Build the full mechanical action catalog for an active or pending validated appearance.
 * @param appearance - Validated appearance metadata.
 * @param revision - Appearance revision counter.
 * @returns Cloned, path-free `PetCatalog`.
 */
export function buildPetCatalog(appearance: ValidatedAppearance, revision: number): PetCatalog {
  return {
    id: appearance.id,
    version: appearance.version,
    revision,
    actions: appearance.actions.map(
      ({ name, role, pool, category, weight, noMirror, movement, sleepPhase }) => ({
        name,
        role,
        pool,
        ...(category === undefined ? {} : { category }),
        ...(weight === undefined ? {} : { weight }),
        ...(noMirror === undefined ? {} : { noMirror }),
        ...(movement === undefined ? {} : { movement }),
        ...(sleepPhase === undefined ? {} : { sleepPhase }),
      }),
    ),
    scheduler: structuredClone(appearance.scheduler),
  }
}

/**
 * Build the bounded durable collection summary without asset paths or transient runtime state.
 * @param collection - Parsed durable pet collection state.
 * @returns Public `PetCollectionView`.
 */
export function buildCollectionSummary(collection: PetCollectionState): PetCollectionView {
  return {
    revision: collection.revision,
    pets: Object.entries(collection.pets).map(([id, pet]) => ({
      petId: parsePetId(id),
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
 * Validate a partial proactive/desktop-interaction settings patch before acquiring the state file lock.
 * @param request - Candidate settings update patch.
 * @returns Normalized voice hotkey when supplied, else `undefined`.
 */
export function validateProactiveSettingsPatch(request: ProactiveSettingsPatch): string | undefined {
  if (request.vibePreset !== undefined && !isValidVibePreset(request.vibePreset)) {
    throw new Error('pet: invalid proactive vibe preset')
  }
  if (request.voiceEnabled !== undefined && typeof request.voiceEnabled !== 'boolean') {
    throw new Error('pet: invalid proactive voiceEnabled')
  }
  const rawWarehouseDir = request.desktopInteraction?.warehouseDir
  if (rawWarehouseDir !== undefined) {
    if (
      typeof rawWarehouseDir !== 'string'
      || hasAsciiControl(rawWarehouseDir)
      || Buffer.byteLength(rawWarehouseDir) > 512
    ) {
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
  return normalizedHotkey
}

/**
 * Merge a validated proactive/desktop-interaction settings patch onto an existing `PetProfile`.
 * Enforces `focus-silent` muting invariants without mutating `currentProfile`.
 * @param currentProfile - Existing persisted pet profile.
 * @param request - Validated settings patch.
 * @param normalizedHotkey - Pre-normalized voice hotkey from {@link validateProactiveSettingsPatch}.
 * @returns Updated `PetProfile` ready for `updateState`.
 */
export function mergeProactiveProfile(
  currentProfile: PetProfile,
  request: ProactiveSettingsPatch,
  normalizedHotkey: string | undefined,
): PetProfile {
  const baseProactive = proactiveChatSettings(currentProfile)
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
  const baseDesktop = desktopInteractionSettings(currentProfile)
  const persistedOrganizeRules = desktopReq?.organizeRules !== undefined
    ? sanitizePersistedOrganizeRules(desktopReq.organizeRules)
    : sanitizePersistedOrganizeRules(baseDesktop.organizeRules)
  const nextDesktopInteraction: PetDesktopInteractionConfig = {
    desktopWatchEnabled: typeof desktopReq?.desktopWatchEnabled === 'boolean'
      ? desktopReq.desktopWatchEnabled
      : baseDesktop.desktopWatchEnabled,
    warehouseDir: typeof desktopReq?.warehouseDir === 'string'
      ? desktopReq.warehouseDir.trim()
      : baseDesktop.warehouseDir,
    ...(persistedOrganizeRules === undefined ? {} : { organizeRules: persistedOrganizeRules }),
    edgePeekEnabled: typeof desktopReq?.edgePeekEnabled === 'boolean'
      ? desktopReq.edgePeekEnabled
      : baseDesktop.edgePeekEnabled,
    windowSupervisorEnabled: typeof desktopReq?.windowSupervisorEnabled === 'boolean'
      ? desktopReq.windowSupervisorEnabled
      : baseDesktop.windowSupervisorEnabled,
  }
  return {
    ...currentProfile,
    proactiveChat: nextProactive,
    ...(request.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: request.ambientSightEnabled }),
    ...(desktopReq === undefined ? {} : { desktopInteraction: nextDesktopInteraction }),
  }
}
