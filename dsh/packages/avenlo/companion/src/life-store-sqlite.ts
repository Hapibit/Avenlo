/** `HomeLifeStore` 专用的 `avenlo-core.sqlite` 表读写与统一因果承诺（`commitments` + `commitment_tombstones`）辅助。 */
import type { StatementSync } from 'node:sqlite'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { DayPlan, DiaryEntry, PromiseItem, Review } from './life.ts'
import { calendarDate } from './life.ts'
import { isRecord, pickDefined } from './shared.ts'
import {
  matchesVoiceCommitmentIntent,
  normalizeCommitmentKey,
  RECENT_VOICE_RESOLUTION_WINDOW_MS,
} from './voice-commitment.ts'

export function readKvParsed<T>(prepare: (sql: string) => StatementSync, key: string, parse: (value: unknown) => T): T | undefined {
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(key) as { value_json?: unknown } | undefined
  if (typeof row?.value_json !== 'string') return undefined
  try {
    return parse(JSON.parse(row.value_json))
  } catch (error: unknown) {
    throw new Error(`companion life: invalid kv ${key}`, { cause: error })
  }
}

export function writeKvJson(prepare: (sql: string) => StatementSync, key: string, value: unknown, now = Date.now()): void {
  prepare(
    `INSERT INTO companion_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now)
}

export function readDiaryEntriesInTx(
  prepare: (sql: string) => StatementSync,
  parseDiaryEntry: (value: unknown) => DiaryEntry,
): DiaryEntry[] {
  const rows = prepare('SELECT payload_json FROM companion_diary ORDER BY date DESC, created_at DESC, rowid DESC').all()
  return rows.map((row) => {
    if (!isRecord(row) || typeof row['payload_json'] !== 'string') throw new Error('companion life: invalid diary row')
    return parseDiaryEntry(JSON.parse(row['payload_json']))
  })
}

export function readReviewsInTx(
  prepare: (sql: string) => StatementSync,
  parseReviewEntry: (index: string, value: unknown) => Review,
): Record<string, Review> {
  const rows = prepare('SELECT period_key, payload_json FROM companion_reviews').all()
  const reviews: Record<string, Review> = {}
  for (const row of rows) {
    if (!isRecord(row) || typeof row['period_key'] !== 'string' || typeof row['payload_json'] !== 'string') {
      throw new Error('companion life: invalid review row')
    }
    reviews[row['period_key']] = parseReviewEntry(row['period_key'], JSON.parse(row['payload_json']))
  }
  return reviews
}

export function readDayPlansInTx(
  prepare: (sql: string) => StatementSync,
  parseDayPlan: (value: unknown, expectedDate: string) => DayPlan,
): Map<string, DayPlan> {
  const rows = prepare('SELECT date, payload_json FROM companion_dayplans').all()
  const plans = new Map<string, DayPlan>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row['date'] !== 'string' || typeof row['payload_json'] !== 'string') {
      throw new Error('companion life: invalid dayplan row')
    }
    calendarDate(row['date'])
    plans.set(row['date'], parseDayPlan(JSON.parse(row['payload_json']), row['date']))
  }
  return plans
}

export function readDayPlanInTx(
  prepare: (sql: string) => StatementSync,
  date: string,
  parseDayPlan: (value: unknown, expectedDate: string) => DayPlan,
): DayPlan | undefined {
  const row = prepare('SELECT payload_json FROM companion_dayplans WHERE date = ?').get(date)
  if (!isRecord(row) || typeof row['payload_json'] !== 'string') return undefined
  return parseDayPlan(JSON.parse(row['payload_json']), date)
}

function rowToPromiseItem(row: Record<string, unknown>): PromiseItem {
  const id = typeof row['id'] === 'string' ? row['id'] : ''
  const text = typeof row['text'] === 'string' ? row['text'] : ''
  const source = typeof row['source'] === 'string' ? row['source'] : ''
  const rawStatus = typeof row['status'] === 'string' ? row['status'] : 'open'
  const createdAt = typeof row['created_at'] === 'number' ? row['created_at'] : 0
  const updatedAt = typeof row['updated_at'] === 'number' ? row['updated_at'] : createdAt
  const resolvedAt = typeof row['resolved_at'] === 'number' ? row['resolved_at'] : undefined
  const dueAt = typeof row['due_at'] === 'number' ? row['due_at'] : 0
  const lastRemindedAt = typeof row['last_reminded_at'] === 'number' ? row['last_reminded_at'] : 0
  const sessionId = typeof row['session_id'] === 'string' ? row['session_id'] : ''
  let meta: Record<string, unknown> = {}
  if (typeof row['meta_json'] === 'string' && row['meta_json'].trim().length > 0) {
    const parsed: unknown = JSON.parse(row['meta_json'])
    if (isRecord(parsed)) meta = parsed
  }
  const status: PromiseItem['status'] = rawStatus === 'open' || rawStatus === 'snoozed'
    ? 'pending'
    : rawStatus === 'done'
      ? 'done'
      : 'missed'
  const conversation = typeof meta['conversation'] === 'string' ? meta['conversation'] : sessionId
  const doneAt = typeof meta['doneAt'] === 'number' && Number.isFinite(meta['doneAt'])
    ? meta['doneAt']
    : (status === 'done' ? (resolvedAt ?? updatedAt) : 0)
  const remindedAt = typeof meta['remindedAt'] === 'number' && Number.isFinite(meta['remindedAt'])
    ? meta['remindedAt']
    : lastRemindedAt
  const callId = typeof meta['callId'] === 'string' && meta['callId'].trim().length > 0 ? meta['callId'].trim() : undefined
  return {
    id, text, dueAt, status, source, conversation, createdAt, doneAt, remindedAt,
    ...pickDefined({ callId, resolvedAt, updatedAt }),
  }
}

export function readPromisesInTx(prepare: (sql: string) => StatementSync): PromiseItem[] {
  const rows = prepare(
    `SELECT id, status, text, source, session_id, due_at, last_reminded_at, created_at, updated_at, resolved_at, meta_json
     FROM commitments WHERE kind = 'promise' ORDER BY created_at ASC, rowid ASC`,
  ).all()
  const items: PromiseItem[] = []
  for (const row of rows) {
    if (isRecord(row)) items.push(rowToPromiseItem(row))
  }
  return items
}

export function upsertPromiseInTx(
  prepare: (sql: string) => StatementSync,
  item: PromiseItem,
  utteranceStartedAt?: number,
): void {
  const dbStatus = item.status === 'pending' ? 'open' : item.status === 'done' ? 'done' : 'expired'
  const metaJson = JSON.stringify({
    conversation: item.conversation,
    doneAt: item.doneAt,
    remindedAt: item.remindedAt,
    ...pickDefined({ callId: item.callId }),
  })
  prepare(
    `INSERT INTO commitments (
       id, kind, status, text, normalized_key, source, session_id, workspace_id,
       due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
     ) VALUES (?, 'promise', ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       status = excluded.status,
       text = excluded.text,
       normalized_key = excluded.normalized_key,
       source = excluded.source,
       session_id = excluded.session_id,
       due_at = excluded.due_at,
       last_reminded_at = excluded.last_reminded_at,
       updated_at = excluded.updated_at,
       resolved_at = excluded.resolved_at,
       meta_json = excluded.meta_json`,
  ).run(
    item.id,
    dbStatus,
    item.text,
    normalizeCommitmentKey(item.text),
    item.source,
    item.conversation || null,
    item.dueAt > 0 ? item.dueAt : null,
    item.remindedAt > 0 ? item.remindedAt : null,
    item.createdAt,
    item.updatedAt ?? item.createdAt,
    item.resolvedAt ?? null,
    utteranceStartedAt ?? null,
    metaJson,
  )
}

export function insertPromiseTombstoneInTx(
  prepare: (sql: string) => StatementSync,
  item: PromiseItem,
  resolvedAt: number,
  reason: string,
  source: string,
): void {
  prepare(
    `INSERT INTO commitment_tombstones (
       id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
     ) VALUES (?, ?, 'promise', ?, ?, ?, ?, ?)`,
  ).run(
    `ct-${randomUUID()}`,
    item.id,
    normalizeCommitmentKey(item.text),
    item.text,
    resolvedAt,
    reason,
    source,
  )
}

export function isBlockedByCommitmentTombstone(
  prepare: (sql: string) => StatementSync,
  params: {
    readonly text: string
    readonly at: number
    readonly utteranceStartedAt?: number
    readonly callStartedAt?: number
  },
): boolean {
  const normIncoming = normalizeCommitmentKey(params.text)
  if (normIncoming.length === 0) return true
  const validStartCandidates = [params.utteranceStartedAt, params.callStartedAt]
    .filter((ts): ts is number => ts !== undefined && Number.isFinite(ts) && ts > 0 && ts <= params.at + 5_000)
    .map(ts => Math.min(ts, params.at))
  const causalFloor = Math.min(params.at - RECENT_VOICE_RESOLUTION_WINDOW_MS, ...validStartCandidates)
  const rows = prepare(
    'SELECT normalized_key, text, resolved_at FROM commitment_tombstones',
  ).all()
  for (const row of rows) {
    if (!isRecord(row) || typeof row['text'] !== 'string' || typeof row['resolved_at'] !== 'number') continue
    const matchesText = row['normalized_key'] === normIncoming
      || normalizeCommitmentKey(row['text']) === normIncoming
      || matchesVoiceCommitmentIntent(row['text'], params.text)
    if (!matchesText) continue
    if (params.utteranceStartedAt !== undefined && row['resolved_at'] >= params.utteranceStartedAt) return true
    if (row['resolved_at'] >= causalFloor) return true
  }
  return false
}
