import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-commands/types'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { LIVE_HEAR_COMMAND, LIVE_SAY_COMMAND } from './ids.js'

export type TranscriptSession = Pick<Session, 'append' | 'snapshotEvents'>

export function compactLiveText(text: string): string {
  return text.replaceAll(/\s+/g, '')
}

export function presentFinalTranscript(
  session: TranscriptSession,
  input: { role: 'user' | 'assistant'; text: string; backendWorking?: boolean },
): boolean {
  const text = input.text.trim()
  if (!text) return true
  const name = input.role === 'user' ? LIVE_HEAR_COMMAND : LIVE_SAY_COMMAND
  if (input.role === 'assistant' && input.backendWorking === true) return true
  // oxlint-disable-next-line typescript/no-deprecated -- Existing transcript deduplication inspects prior voice command records.
  if (isDuplicateLiveCommand(session.snapshotEvents(), name, text)) return true
  appendLiveCommand({ session, name, text })
  return true
}

/** Record one accepted ASR completion, whose identity is checked by the call. */
export function presentRecognizedTranscript(session: Pick<Session, 'append'>, text: string): void {
  appendLiveCommand({ session, name: LIVE_HEAR_COMMAND, text })
}

function isDuplicateLiveCommand(
  events: readonly SessionEvent[],
  name: string,
  text: string,
): boolean {
  const previous = lastLiveCommandText(events, name)
  if (previous === undefined) return false
  return compactLiveText(previous) === compactLiveText(text)
}

function lastLiveCommandText(events: readonly SessionEvent[], name: string): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type !== 'command/run' || event.data.name !== name) continue
    return typeof event.data.args === 'string' ? event.data.args : undefined
  }
  return undefined
}

function mintUuid(): `${string}-${string}-${string}-${string}-${string}` {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const hex = Array.from(bytes, (byte, index) => {
    const pinned = index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte
    return pinned.toString(16).padStart(2, '0')
  }).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function appendLiveCommand(input: {
  session: Pick<Session, 'append'>
  name: string
  text: string
}): void {
  const commandId = brandString<CommandId>(mintUuid())
  input.session.append('command/run', {
    commandId,
    name: input.name,
    args: input.text,
    source: { kind: 'user' },
  })
  input.session.append('command/done', {
    commandId,
    kind: 'success',
    text: input.text,
  })
}
