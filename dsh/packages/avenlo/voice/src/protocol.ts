import type { LiveConnectionCode } from './kinds.js'
export const CONTEXT_CHUNK_BYTES = 500
/** 客户端 PTT 松手后注入的 320 ms 全零静音提交帧字节数（16 kHz PCM16）。 */
export const PTT_RELEASE_SILENCE_BYTES = 10_240

export type LiveContextChannel = 'speakable' | 'commentary'

export type LiveInputTextContent = { type: 'input_text'; text: string }

export type LiveClientMessage =
  | {
    type: 'delegation.context.append'
    delegation_item_id: string
    channel?: LiveContextChannel
    content: LiveInputTextContent[]
  }
  | {
    type: 'session.context.append'
    channel?: LiveContextChannel
    content: LiveInputTextContent[]
  }
  | {
    type: 'session.update'
    session: { instructions: string }
  }
  | { type: 'session.close' }

export type LiveUsageSource = 'session.usage.updated' | 'rate_limits.updated'

export type LiveUsageMetric = {
  readonly name: string
  readonly value: number | string
}

export type LiveServerEvent =
  | {
    type: 'session.started' | 'session.updated'
    session: { id: string; instructions?: string }
  }
  | { type: 'output_audio.delta'; audio: string }
  | { type: 'input_transcript.added' | 'output_transcript.added'; item: { text: string; itemId?: string; snapshot?: boolean } }
  | { type: 'turn.created'; turn: { role: 'user' | 'assistant'; transcript: string }; responseId?: string }
  | { type: 'turn.delta'; delta: string; responseId?: string }
  | { type: 'turn.done'; turn: { role: 'user' | 'assistant'; transcript: string }; responseId?: string }
  | { type: 'user.speech.started'; itemId?: string }
  | {
    type: 'delegation.created'
    item: {
      type: 'delegation'
      target: 'client'
      id: string
      content: LiveInputTextContent[]
    }
  }
  | { type: LiveUsageSource; metrics: LiveUsageMetric[] }
  | { type: 'error'; message: string; code?: LiveConnectionCode }
  | { type: 'unknown'; wireType: string }

export type LivePhase = 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseUsageValue(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

function addUsageMetric(
  metrics: LiveUsageMetric[],
  seen: Set<string>,
  name: string,
  value: unknown,
): void {
  const parsed = parseUsageValue(value)
  if (parsed === undefined || seen.has(name)) return
  seen.add(name)
  metrics.push({ name, value: parsed })
}

function addUsageRecord(
  metrics: LiveUsageMetric[],
  seen: Set<string>,
  record: UnknownRecord,
  prefix?: string,
): void {
  for (const [name, value] of Object.entries(record)) {
    const key = prefix === undefined ? name : `${prefix}.${name}`
    if (isRecord(value)) {
      for (const [nestedName, nestedValue] of Object.entries(value)) {
        addUsageMetric(metrics, seen, `${key}.${nestedName}`, nestedValue)
      }
      continue
    }
    addUsageMetric(metrics, seen, key, value)
  }
}

export function parseUsageMetrics(payload: UnknownRecord): LiveUsageMetric[] {
  const metrics: LiveUsageMetric[] = []
  const seen = new Set<string>()
  if (isRecord(payload.usage)) addUsageRecord(metrics, seen, payload.usage)
  if (isRecord(payload.session) && isRecord(payload.session.usage)) {
    addUsageRecord(metrics, seen, payload.session.usage)
  }
  for (const [name, value] of Object.entries(payload)) {
    if (name === 'type' || name === 'usage' || name === 'session' || name === 'event_id') continue
    addUsageMetric(metrics, seen, name, value)
  }
  return metrics
}

export function buildDelegationContextAppend(
  delegationItemId: string,
  text: string,
  channel?: LiveContextChannel,
): LiveClientMessage {
  return {
    type: 'delegation.context.append',
    delegation_item_id: delegationItemId,
    ...(channel === undefined ? {} : { channel }),
    content: [{ type: 'input_text', text }],
  }
}

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

export function chunkLiveContext(text: string): string[] {
  if (text.length === 0) return ['']

  const chunks: string[] = []
  let chunkStart = 0
  let chunkBytes = 0
  let index = 0
  while (index < text.length) {
    const codePoint = text.codePointAt(index)
    if (codePoint === undefined) break
    const characterLength = codePoint > 0xffff ? 2 : 1
    const characterBytes = utf8ByteLength(codePoint)
    if (chunkBytes + characterBytes > CONTEXT_CHUNK_BYTES) {
      chunks.push(text.slice(chunkStart, index))
      chunkStart = index
      chunkBytes = 0
    }
    chunkBytes += characterBytes
    index += characterLength
  }
  chunks.push(text.slice(chunkStart))
  return chunks
}
