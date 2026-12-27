/** Daily briefing cross-source aggregation, reminder speech synthesis, and single-utterance ASR helpers for `PetUiRemote`. */
import type { Context } from '@deepseek-ai/cordis'
import { asRecord as record, readOptionalService } from './ephemeral-chat.ts'
import { buildUnifiedProspectiveIntents } from './prospective-intents.ts'
import { readCompanionPosture } from './remote-interactions.ts'
import { readCompanionService, readMemoryDigestService } from './service-contracts.ts'
import { finiteNumber, isRecord, localDayKey, nonEmptyTrimmed, pickDefined } from './shared.ts'
import type { TodoStore } from './todo-store.ts'
import type { DailyBriefingItem } from './types.ts'

type ReminderSpeechService = {
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>
  synthesizeStream?(text: string, signal: AbortSignal): AsyncIterable<Buffer>
}

type SpeechAsrService = {
  transcribe(audio: Buffer, signal: AbortSignal): Promise<string>
}

function hasServiceMethod<T>(value: unknown, method: keyof T & string): value is T {
  return isRecord(value) && typeof value[method] === 'function'
}

function assertReminderAudioBuffer(buf: unknown): asserts buf is Buffer {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 2_400_000 || buf.length % 2 !== 0) {
    throw new Error('pet: invalid reminder audio')
  }
}

function collectCompanionPromises(
  ctx: Context,
  nowMs: number,
  sessionId: string | undefined,
  seenIds: Set<string>,
): (string | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number })[] {
  const out: (string | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number })[] = []
  const svc = readCompanionService(ctx)
  if (svc === undefined) return out
  const pushItem = (raw: Record<string, unknown>, withTargetDate: boolean): void => {
    const text = nonEmptyTrimmed(raw.text)
    if (text === undefined) return
    const id = nonEmptyTrimmed(raw.id)
    const targetDate = withTargetDate ? nonEmptyTrimmed(raw.targetDate) : undefined
    const dueRaw = finiteNumber(raw.dueAt)
    const dueAt = dueRaw !== undefined && dueRaw > 0 ? dueRaw : undefined
    if (id !== undefined) seenIds.add(id)
    out.push({ ...pickDefined({ id, targetDate, dueAt }), text })
  }
  try {
    let loadedFromOverview = false
    if (typeof svc.lifeOverview === 'function') {
      const lifeRaw = record(svc.lifeOverview(localDayKey(nowMs)))
      if (Array.isArray(lifeRaw?.promises)) {
        loadedFromOverview = true
        for (const entry of lifeRaw.promises) {
          const item = record(entry)
          if (item !== undefined && item.status === 'pending') pushItem(item, false)
        }
      }
    }
    if (!loadedFromOverview && typeof svc.ambientNow === 'function') {
      const cleanSession = nonEmptyTrimmed(sessionId)
      const ambientRaw = record(cleanSession === undefined ? svc.ambientNow() : svc.ambientNow(cleanSession))
      for (const entry of Array.isArray(ambientRaw?.duePromises) ? ambientRaw.duePromises : []) {
        if (typeof entry === 'string') {
          const trimmed = entry.trim()
          if (trimmed.length > 0) out.push(trimmed)
        } else {
          const item = record(entry)
          if (item !== undefined) pushItem(item, true)
        }
      }
    }
  } catch (error) {
    ctx.logger.warn('桌宠：读取搭子临期约定失败', error instanceof Error ? error.name : typeof error)
  }
  return out
}

function collectMemoryPromises(
  ctx: Context,
  nowMs: number,
  seenIds: Set<string>,
): (string | { readonly id?: string; readonly text: string })[] {
  const out: (string | { readonly id?: string; readonly text: string })[] = []
  const svc = readMemoryDigestService(ctx)
  if (svc === undefined) return out
  try {
    const rawDigest: unknown = svc.getPetDigest(nowMs)
    if (!Array.isArray(rawDigest)) return out
    for (const entry of rawDigest) {
      const item = record(entry)
      if (item === undefined || item.kind !== 'promise') continue
      const text = nonEmptyTrimmed(item.summary) ?? nonEmptyTrimmed(item.text)
      if (text === undefined) continue
      const id = nonEmptyTrimmed(item.id)
      if (id !== undefined) seenIds.add(id)
      out.push(id === undefined ? { text } : { id, text })
    }
  } catch (error) {
    ctx.logger.warn('桌宠：读取记忆约定摘要失败', error instanceof Error ? error.name : typeof error)
  }
  return out
}

/** Aggregate deduplicated daily briefing items from pet todos, companion promises, and memory promises. */
export async function buildDailyBriefing(
  ctx: Context,
  todos: TodoStore,
  request: { readonly sessionId?: string; readonly maxItems?: number } | undefined,
  combined: AbortSignal,
): Promise<readonly DailyBriefingItem[]> {
  const nowMs = Date.now()
  const maxItems = Math.max(1, Math.min(10, Math.trunc(request?.maxItems ?? 6)))
  const openTodos = (await todos.list(combined)).filter(todo => !todo.done)
  combined.throwIfAborted()
  const todoById = new Map(openTodos.map(todo => [todo.id, todo]))
  const companionPromiseIds = new Set<string>()
  const memoryPromiseIds = new Set<string>()
  const unified = buildUnifiedProspectiveIntents({
    petTodos: openTodos.map(todo => ({ id: todo.id, text: todo.text, dueAt: todo.dueAt })),
    companionPromises: collectCompanionPromises(ctx, nowMs, request?.sessionId, companionPromiseIds),
    memoryPromises: collectMemoryPromises(ctx, nowMs, memoryPromiseIds),
    nowMs,
    maxItems,
  })
  return unified.map((item): DailyBriefingItem => {
    if (item.source === 'pet-todo' && item.id.startsWith('todo:')) {
      const todo = todoById.get(item.id.slice(5))
      if (todo !== undefined) return { ...item, rawId: todo.id, updatedAt: todo.updatedAt }
    } else if (item.source === 'companion-promise' && item.id.startsWith('promise:')) {
      const rawId = item.id.slice(8)
      if (companionPromiseIds.has(rawId)) return { ...item, rawId }
    } else if (item.source === 'memory-promise' && item.id.startsWith('mem:')) {
      const rawId = item.id.slice(4)
      if (memoryPromiseIds.has(rawId)) return { ...item, rawId }
    }
    return item
  })
}

function resolveReminderSpeechService(ctx: Context, text: string): ReminderSpeechService {
  if (readCompanionPosture(ctx).silent) throw new Error('pet: reminder speech suppressed while silent')
  if (typeof text !== 'string' || !text.trim() || text.length > 500) throw new Error('pet: invalid reminder text')
  const rawSpeech = readOptionalService(ctx, 'avenloReminderSpeech')
  if (!hasServiceMethod<ReminderSpeechService>(rawSpeech, 'synthesize')) throw new Error('pet: reminder speech unavailable')
  return rawSpeech
}

/** Stream even-aligned 24 kHz mono PCM16 base64 chunks for a pet speech line. */
export function createReminderSpeechStream(ctx: Context, text: string, combined: AbortSignal): AsyncIterable<string> {
  const rawSpeech = resolveReminderSpeechService(ctx, text)
  return (async function* (): AsyncIterable<string> {
    if (typeof rawSpeech.synthesizeStream === 'function') {
      let totalBytes = 0
      let carry: Buffer | undefined
      for await (const rawChunk of rawSpeech.synthesizeStream(text, combined)) {
        combined.throwIfAborted()
        if (!Buffer.isBuffer(rawChunk)) throw new Error('pet: invalid reminder audio')
        totalBytes += rawChunk.length
        if (totalBytes > 2_400_000) throw new Error('pet: invalid reminder audio')
        const merged = carry !== undefined && carry.length > 0 ? Buffer.concat([carry, rawChunk]) : rawChunk
        const evenLength = merged.length - (merged.length % 2)
        if (evenLength > 0) yield merged.subarray(0, evenLength).toString('base64')
        carry = evenLength < merged.length ? Buffer.from(merged.subarray(evenLength)) : undefined
      }
      if (totalBytes === 0 || (carry !== undefined && carry.length > 0) || totalBytes % 2 !== 0) {
        throw new Error('pet: invalid reminder audio')
      }
      return
    }
    const pcm = await rawSpeech.synthesize(text, combined)
    combined.throwIfAborted()
    assertReminderAudioBuffer(pcm)
    yield pcm.toString('base64')
  })()
}

/** Synthesize a single reminder speech line as base64-encoded 24 kHz mono PCM16. */
export async function synthesizeReminderAudio(ctx: Context, text: string, combined: AbortSignal): Promise<string> {
  const pcm = await resolveReminderSpeechService(ctx, text).synthesize(text, combined)
  combined.throwIfAborted()
  assertReminderAudioBuffer(pcm)
  return pcm.toString('base64')
}

/** Transcribe one 16 kHz mono PCM16 base64 utterance via the host ASR service. */
export async function transcribePetSpeech(ctx: Context, pcm16Base64: string, combined: AbortSignal): Promise<string> {
  if (typeof pcm16Base64 !== 'string' || pcm16Base64.length === 0 || pcm16Base64.length > 2_600_000) {
    throw new Error('pet: invalid speech audio')
  }
  const cleanB64 = pcm16Base64.trim()
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(cleanB64) || cleanB64.length % 4 !== 0) {
    throw new Error('pet: invalid speech audio')
  }
  const pcm16 = Buffer.from(cleanB64, 'base64')
  if (pcm16.length === 0 || pcm16.length % 2 !== 0 || pcm16.length > 1_920_000) {
    throw new Error('pet: invalid speech audio')
  }
  const rawAsr = readOptionalService(ctx, 'avenloVoiceAsr')
  if (!hasServiceMethod<SpeechAsrService>(rawAsr, 'transcribe')) {
    throw new Error('语音识别服务尚未就绪，请先检查语音模块配置~')
  }
  const text = await rawAsr.transcribe(pcm16, combined)
  combined.throwIfAborted()
  return text.trim()
}
