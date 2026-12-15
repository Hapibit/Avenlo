/**
 * Pro-Memory (`arXiv:2611.05731`) unified prospective intent view:
 * merges future commitments from three islands — `companion/promises.json`, `pet/todos.json`,
 * and `memory` 14-day promises — into one deduplicated, cue-annotated, one-shot-retirable view.
 */

/** Authoritative origin island of a unified prospective intent. */
export type ProspectiveIntentSource = 'companion-promise' | 'pet-todo' | 'memory-promise'

/** Contextual trigger cue classifying when a prospective intent should surface. */
export type ProspectiveTriggerCue =
  | 'overdue'
  | 'due-soon'
  | 'time-window'
  | 'return-greeting'
  | 'idle-gentle'

/** Normalized, bounded entry in the unified prospective intent view. */
export interface ProspectiveIntentItem {
  readonly id: string
  readonly source: ProspectiveIntentSource
  readonly text: string
  readonly dueAt?: number
  readonly targetDate?: string
  readonly triggerCue: ProspectiveTriggerCue
  readonly priority: number
}

/** Input slices collected from the three prospective intent islands. */
export interface ProspectiveIntentInput {
  readonly companionPromises?: readonly (
    | string
    | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number }
  )[]
  readonly petTodos?: readonly { readonly id?: string; readonly text: string; readonly dueAt: number | null }[]
  readonly memoryPromises?: readonly (
    | string
    | { readonly id?: string; readonly text: string; readonly updatedAt?: string }
  )[]
  /** One-shot retired intent IDs that must not resurface until replaced or cleared. */
  readonly retiredIntentIds?: ReadonlySet<string>
  /** Evaluation timestamp in Unix milliseconds (defaults to `Date.now()`). */
  readonly nowMs?: number
  /** Maximum returned items (clamped `1..10`, defaults to `5`). */
  readonly maxItems?: number
}

const HOUR_MS = 60 * 60_000
const DUE_SOON_WINDOW_MS = 2 * HOUR_MS
const DAY_MS = 24 * HOUR_MS

function stripControls(raw: string): string {
  return raw
    .replaceAll(/[\x00-\x1f\x7f]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
}

function stripDateSuffix(text: string): string {
  return text.replace(/（约定日期：\d{4}-\d{2}-\d{2}）$/u, '').trim()
}

function extractInlineTargetDate(text: string): string | undefined {
  const match = /（约定日期：(\d{4}-\d{2}-\d{2})）/u.exec(text)
  return match?.[1]
}

function normalizeFingerprint(text: string): string {
  return stripDateSuffix(stripControls(text))
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replaceAll(/[\p{P}\p{S}\s]+/gu, '')
}

function intentTokens(text: string): Set<string> {
  const cleaned = stripDateSuffix(stripControls(text)).normalize('NFKC').toLocaleLowerCase()
  const tokens = new Set<string>()
  for (const word of cleaned.match(/[a-z0-9]{2,}/gu) ?? []) {
    tokens.add(word)
  }
  for (const hanRun of cleaned.match(/[\u4e00-\u9fff]{2,}/gu) ?? []) {
    const chars = Array.from(hanRun)
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.add(`${chars[i]}${chars[i + 1]}`)
    }
  }
  return tokens
}

/**
 * Return true when two prospective commitment texts are normalized duplicates or high-overlap near-duplicates.
 * @param aText - First candidate commitment text.
 * @param bText - Second candidate commitment text.
 * @returns `true` when the normalized texts match or share at least 72% bigram overlap.
 */
export function isNearDuplicateIntent(aText: string, bText: string): boolean {
  const fpA = normalizeFingerprint(aText)
  const fpB = normalizeFingerprint(bText)
  if (!fpA || !fpB) return false
  if (fpA === fpB) return true
  if (fpA.length >= 6 && fpB.length >= 6 && (fpA.includes(fpB) || fpB.includes(fpA))) return true
  const tokA = intentTokens(aText)
  const tokB = intentTokens(bText)
  if (tokA.size === 0 || tokB.size === 0) return false
  let overlap = 0
  for (const tok of tokA) {
    if (tokB.has(tok)) overlap += 1
  }
  const union = tokA.size + tokB.size - overlap
  return union > 0 && overlap / union >= 0.72
}

function localDayOf(epochMs: number): string {
  const d = new Date(epochMs)
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function classifyCueAndPriority(
  source: ProspectiveIntentSource,
  dueAt: number | undefined,
  targetDate: string | undefined,
  nowMs: number,
): { readonly triggerCue: ProspectiveTriggerCue; readonly priority: number } {
  const sourceWeight = source === 'pet-todo' ? 3 : source === 'companion-promise' ? 2 : 1
  if (dueAt !== undefined && Number.isFinite(dueAt) && dueAt > 0) {
    if (dueAt <= nowMs) {
      return { triggerCue: 'overdue', priority: 100 + sourceWeight }
    }
    if (dueAt - nowMs <= DUE_SOON_WINDOW_MS) {
      return { triggerCue: 'due-soon', priority: 85 + sourceWeight }
    }
    if (dueAt - nowMs <= DAY_MS) {
      return { triggerCue: 'time-window', priority: 65 + sourceWeight }
    }
    return { triggerCue: 'idle-gentle', priority: 40 + sourceWeight }
  }
  if (targetDate !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(targetDate)) {
    const today = localDayOf(nowMs)
    if (targetDate < today) {
      return { triggerCue: 'overdue', priority: 90 + sourceWeight }
    }
    if (targetDate === today) {
      return { triggerCue: 'time-window', priority: 70 + sourceWeight }
    }
    return { triggerCue: 'idle-gentle', priority: 45 + sourceWeight }
  }
  return {
    triggerCue: source === 'memory-promise' ? 'return-greeting' : 'idle-gentle',
    priority: 30 + sourceWeight,
  }
}

/**
 * Unify and deduplicate prospective commitments across `pet` todos, `companion` promises,
 * and `memory` promises with deterministic trigger cues and one-shot retirement filtering.
 * @param input - Collected prospective slices from all available islands.
 * @returns Deduplicated, priority-sorted bounded prospective intent items.
 */
export function buildUnifiedProspectiveIntents(
  input: ProspectiveIntentInput,
): readonly ProspectiveIntentItem[] {
  const nowMs = Number.isFinite(input.nowMs) ? (input.nowMs as number) : Date.now()
  const maxItems = Math.max(1, Math.min(10, Math.trunc(input.maxItems ?? 5)))
  const retired = input.retiredIntentIds

  const rawCandidates: ProspectiveIntentItem[] = []

  // 1. Pet Todos (exact dueAt authority)
  for (const [idx, todo] of (input.petTodos ?? []).entries()) {
    const cleanText = stripControls(todo.text).slice(0, 72)
    if (cleanText.length < 2) continue
    const id = todo.id?.trim() ? `todo:${todo.id.trim()}` : `todo:${normalizeFingerprint(cleanText) || String(idx)}`
    if (retired?.has(id)) continue
    const dueAt = todo.dueAt !== null && Number.isFinite(todo.dueAt) && todo.dueAt > 0 ? todo.dueAt : undefined
    const targetDate = dueAt !== undefined ? localDayOf(dueAt) : undefined
    const { triggerCue, priority } = classifyCueAndPriority('pet-todo', dueAt, targetDate, nowMs)
    rawCandidates.push({
      id,
      source: 'pet-todo',
      text: cleanText,
      ...(dueAt === undefined ? {} : { dueAt }),
      ...(targetDate === undefined ? {} : { targetDate }),
      triggerCue,
      priority,
    })
  }

  // 2. Companion Promises
  for (const [idx, entry] of (input.companionPromises ?? []).entries()) {
    const rawText = typeof entry === 'string' ? entry : entry.text
    const inlineDate = extractInlineTargetDate(rawText)
    const cleanText = stripDateSuffix(stripControls(rawText)).slice(0, 72)
    if (cleanText.length < 2) continue
    const explicitId = typeof entry === 'string' ? undefined : entry.id?.trim()
    const id = explicitId ? `promise:${explicitId}` : `promise:${normalizeFingerprint(cleanText) || String(idx)}`
    if (retired?.has(id)) continue
    const dueAt = typeof entry === 'string' ? undefined : (
      entry.dueAt !== undefined && Number.isFinite(entry.dueAt) && entry.dueAt > 0 ? entry.dueAt : undefined
    )
    const targetDate = (typeof entry === 'string' ? undefined : entry.targetDate?.trim())
      || inlineDate
      || (dueAt !== undefined ? localDayOf(dueAt) : undefined)
    const { triggerCue, priority } = classifyCueAndPriority('companion-promise', dueAt, targetDate, nowMs)
    rawCandidates.push({
      id,
      source: 'companion-promise',
      text: cleanText,
      ...(dueAt === undefined ? {} : { dueAt }),
      ...(targetDate === undefined ? {} : { targetDate }),
      triggerCue,
      priority,
    })
  }

  // 3. Memory 14-day Promises
  for (const [idx, entry] of (input.memoryPromises ?? []).entries()) {
    const rawText = typeof entry === 'string' ? entry : entry.text
    const cleanText = stripControls(rawText).slice(0, 72)
    if (cleanText.length < 2) continue
    const explicitId = typeof entry === 'string' ? undefined : entry.id?.trim()
    const id = explicitId ? `mem:${explicitId}` : `mem:${normalizeFingerprint(cleanText) || String(idx)}`
    if (retired?.has(id)) continue
    const { triggerCue, priority } = classifyCueAndPriority('memory-promise', undefined, undefined, nowMs)
    rawCandidates.push({
      id,
      source: 'memory-promise',
      text: cleanText,
      triggerCue,
      priority,
    })
  }

  rawCandidates.sort((a, b) =>
    b.priority - a.priority
    || (a.dueAt ?? Number.MAX_SAFE_INTEGER) - (b.dueAt ?? Number.MAX_SAFE_INTEGER)
    || a.id.localeCompare(b.id),
  )

  const deduped: ProspectiveIntentItem[] = []
  for (const candidate of rawCandidates) {
    if (deduped.some(existing => isNearDuplicateIntent(existing.text, candidate.text))) {
      continue
    }
    deduped.push(candidate)
    if (deduped.length >= maxItems) break
  }

  return deduped
}

const CUE_LABEL: Readonly<Record<ProspectiveTriggerCue, string>> = {
  overdue: '已临近/到期',
  'due-soon': '2小时内到期',
  'time-window': '今日待办/约定',
  'return-greeting': '重逢可轻提',
  'idle-gentle': '空闲可温和跟进',
}

/**
 * Format top unified prospective intents into a compact Chinese prompt grounding snippet.
 * @param intents - Unified prospective intent list.
 * @param maxItems - Maximum items included (default `2`).
 * @returns Compact prompt note, or `undefined` when empty.
 */
export function formatProspectiveIntentNote(
  intents: readonly ProspectiveIntentItem[],
  maxItems = 2,
): string | undefined {
  if (intents.length === 0 || maxItems <= 0) return undefined
  const parts = intents.slice(0, maxItems).map((item) => {
    const dateTag = item.targetDate ? `，日期:${item.targetDate}` : ''
    return `${item.text}（${CUE_LABEL[item.triggerCue]}${dateTag}）`
  })
  return `统一前瞻约定/待办（已跨源去重）:${parts.join('；')}`
}
