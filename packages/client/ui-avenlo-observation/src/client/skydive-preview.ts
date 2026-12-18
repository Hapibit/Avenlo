/** Short, volatile captions. Subscribe to deltas only, never materialize a chat window. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const CAPTION_LIMIT = 160
const COALESCE_MS = 40
const RESTORE_ENTRIES = 512
const RESTORE_TEXT_LIMIT = 32_768
type VoiceUpdate = (text: string, role: 'assistant' | 'user', final: boolean) => void
type ActivityLabels = { readonly viewing: string; readonly controlling: string }

function activity(name?: string): keyof ActivityLabels | undefined {
  if (name === 'avenlo_observe_act') return 'controlling'
  if (name === 'avenlo_observe_screen' || name === 'avenlo_observe_windows' || name === 'avenlo_observe_zoom') return 'viewing'
  return undefined
}

/** Voice augments the host source union without a runtime client dependency. */
function controlInput(input: { readonly kind: string; readonly skydive?: unknown }): boolean | undefined {
  if (input.kind === 'user' || input.kind === 'avenlo-voice') return input.skydive === true
  return undefined
}

/** Skip split presentation tags and keep private/tool payloads out of the visible tail. */
function captionText() {
  let tag = ''
  let hidden = ''
  let tail = ''
  const appendTail = (text: string) => {
    if (hidden) return
    tail += text
    if (tail.length > CAPTION_LIMIT * 2) tail = tail.slice(-CAPTION_LIMIT)
  }
  return (delta: string) => {
    for (const ch of delta) {
      if (ch === '<') {
        if (tag) appendTail(tag)
        tag = '<'
      } else if (tag) {
        if (ch !== '>') {
          const validNext = tag.length === 1
            ? /^[a-zA-Z/]$/u.test(ch)
            : tag.length < 96 && /^[a-zA-Z0-9_/\s="-]$/u.test(ch)
          if (validNext) {
            tag += ch
            continue
          }
          appendTail(tag + ch)
          tag = ''
          continue
        }
        const name = tag.slice(1).trim().toLowerCase().split(/\s/u)[0] ?? ''
        if (/^\/?[a-z][a-z0-9_-]*$/u.test(name)) {
          if (hidden && name === '/' + hidden) hidden = ''
          else if (!hidden && /^(?:think|thinking|analysis|reasoning|tool_call|tool_result|function_call|arguments)$/u.test(name)) {
            hidden = name
          }
        } else {
          appendTail(tag + '>')
        }
        tag = ''
      } else {
        appendTail(ch)
      }
    }
    return tail.slice(-CAPTION_LIMIT).replace(/^[\uDC00-\uDFFF]/u, '').replace(/\s+/gu, ' ').trim()
  }
}

/** Only marked turns can show model text or localized activity. Tool arguments are never read. */
export function watchSkydivePreview(
  ctx: Context,
  id: string,
  publish: (text: string) => void,
  subscribeVoice: (notify: VoiceUpdate) => () => void,
  labels: ActivityLabels & { readonly preparing?: ActivityLabels },
): () => void {
  const binding = ctx.get('sessions')?.binding(id as SessionId)
  const source = binding?.eventSource
  type SessionWindow = ReturnType<NonNullable<typeof source>['getSnapshot']>
  type Event = SessionWindow['entries'][number]['event']
  type Chunk = Extract<Event, { type: 'assistant/live-chunk' }>['data']
  let active = false
  let turn: number | undefined
  let commandSeq: number | undefined
  let interruptedThrough: number | undefined
  let speaking = false
  let attempt: string | undefined
  let append = captionText()
  let preparing: { id: string; name: string } | undefined
  let origin: 'model' | 'user' | 'assistant' | 'preparing' | 'tool' | undefined
  let tool: { id: string; seq: number } | undefined
  let last = ''
  let pending = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined

  const flush = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (pending === last) return
    last = pending
    publish(last)
  }
  const clear = () => {
    if (expiry !== undefined) clearTimeout(expiry)
    expiry = undefined
    origin = undefined
    pending = ''
    flush()
  }
  const show = (text: string, kind: NonNullable<typeof origin>, final: boolean) => {
    if (!text) return
    const first = kind !== origin || !last
    origin = kind
    pending = text
    if (first || final) flush()
    else timer ??= setTimeout(flush, COALESCE_MS)
    if (expiry !== undefined) clearTimeout(expiry)
    expiry = final ? setTimeout(clear, 5500) : undefined
  }
  const resetAttempt = () => {
    attempt = undefined
    preparing = undefined
    if (origin === 'preparing') clear()
  }
  const resetCommand = () => {
    active = false
    tool = undefined
    resetAttempt()
    if (origin === 'model' || origin === 'tool') clear()
  }
  const acceptCommand = (event: Extract<Event, { type: 'user/message' }>) => {
    const marked = controlInput(event.data.source)
    if (marked === undefined) return
    resetCommand()
    commandSeq = event.seq
    // The session can admit the command before its final caption arrives on the voice stream.
    active = marked && (interruptedThrough === undefined || event.seq > interruptedThrough)
  }
  // Fold reconnect and live deltas identically. Repeated names on argument fragments never restart a hint.
  const readChunk = ({ attemptId, chunk }: Chunk) => {
    if (attempt !== attemptId) {
      resetAttempt()
      if (origin === 'model') clear()
      attempt = attemptId
      append = captionText()
    }
    if (chunk.type === 'finish' && chunk.reason.kind !== 'tool-calls') {
      resetAttempt()
      if (origin === 'model' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) clear()
      return
    }
    if (preparing || tool) return
    if (chunk.type === 'text-delta') return append(chunk.text)
    if (chunk.type !== 'tool-call-delta' || !chunk.name) return
    const key = activity(chunk.name)
    const label = key && labels.preparing?.[key]
    if (label) {
      preparing = { id: chunk.id, name: chunk.name }
      return label
    }
  }
  // Only an open, marked turn can resume. Never replay committed answers, tools, or older turns.
  const restore = (entries: SessionWindow['entries']) => {
    resetCommand()
    turn = undefined
    const floor = Math.max(0, entries.length - RESTORE_ENTRIES)
    let start = entries.length - 1
    for (; start >= floor; start--) {
      const event = entries[start]?.event
      if (event?.type === 'turn/end') return
      if (event?.type === 'turn/start') break
    }
    if (start < floor) return
    const opening = entries[start]?.event
    if (opening?.type !== 'turn/start') return
    turn = opening.data.turn
    let visible = ''
    let length = 0
    for (let i = start + 1; i < entries.length; i++) {
      const event = entries[i]?.event
      if (event?.type === 'user/message') {
        acceptCommand(event)
        if (attempt === undefined) visible = ''
        continue
      } else if (active && event?.type === 'assistant/live-chunk' && event.data.turn === turn) {
        const { attemptId, chunk } = event.data
        if (attempt !== attemptId) {
          visible = ''
          length = 0
        }
        if (chunk.type === 'text-delta') {
          length += chunk.text.length
          if (length > RESTORE_TEXT_LIMIT) { active = false; return }
        }
        visible = readChunk(event.data) ?? visible
        if (attempt === undefined) visible = ''
        continue
      } else if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt' && event?.type !== 'step/end') continue
      resetAttempt()
      visible = ''
    }
    if (active && visible) show(visible, preparing ? 'preparing' : 'model', false)
  }
  const stopVoice = subscribeVoice((text, role, final) => {
    if (speaking && role === 'assistant') return
    if (role === 'user') {
      const startsSpeech = !!text && !final && !speaking
      speaking = !!text && !final
      // Only a new partial or explicit cancellation can invalidate an open command.
      // A late final (or continuation of an existing partial) must not replace its progress.
      if (active && (startsSpeech || (!text && (origin === 'preparing' || origin === 'tool')))) {
        interruptedThrough = commandSeq
        resetCommand()
      } else if (text && (origin === 'preparing' || origin === 'tool' || origin === 'model') && !startsSpeech) {
        return
      }
    }
    if (!text) {
      if (origin === 'assistant' || origin === 'user') clear()
      return
    }
    const clean = captionText()(text)
    if (clean) show(role === 'user' ? '“' + clean + '”' : clean, role, final)
  })
  const stopEvents = source?.subscribe(() => {
    const { change } = source.getSnapshot()
    if (change.kind === 'prepend') return
    if (change.kind === 'replace') {
      restore(change.entries)
      return
    }
    if (change.kind === 'settle-assistant') {
      if (attempt !== undefined && attempt !== change.attemptId) return
      if (!change.entry) {
        if (attempt !== change.attemptId) return
        resetAttempt()
        if (origin === 'model') clear()
        return
      }
    }
    const entries = change.kind === 'append' ? change.entries : change.entry ? [change.entry] : []
    for (const { event } of entries) {
      if (event.type === 'turn/start') {
        resetCommand()
        turn = event.data.turn
        continue
      } else if (event.type === 'user/message') {
        acceptCommand(event)
        continue
      }
      if (!active || (turn !== undefined && typeof event.data === 'object'
        && 'turn' in event.data && event.data.turn !== turn)) continue
      if (event.type === 'tool/call') {
        const { name, callId } = event.data
        const key = activity(name)
        preparing = undefined
        if (key) {
          tool = { id: callId, seq: event.seq }
          show(labels[key], 'tool', false)
        } else if (origin === 'preparing') clear()
      } else if (event.type === 'tool/result' && tool && tool.id === event.data.message.source.callId
        && event.data.message.toolCallId === tool.id
        && event.sourceEventSeqs !== undefined
        && event.sourceEventSeqs.length === 1
        && event.sourceEventSeqs[0] === tool.seq) {
        tool = undefined
        if (origin === 'tool') clear()
      } else if (event.type === 'assistant/live-chunk') {
        const visible = readChunk(event.data)
        if (visible) show(visible, preparing ? 'preparing' : 'model', false)
      } else if (event.type === 'assistant/message') {
        const hint = preparing
        if (event.data.interrupted) {
          resetAttempt()
          if (origin === 'model') clear()
          continue
        }
        if (hint && event.data.message.content.some(block =>
          block.type === 'tool-call' && block.name === hint.name && block.id === hint.id)) continue
        resetAttempt()
        const clean = captionText()
        let text = ''
        for (const block of event.data.message.content) {
          if (block.type === 'text') text = clean(block.text)
        }
        if (text) show(text, 'model', true)
        else if (origin === 'model') clear()
      } else if (event.type === 'assistant/attempt' || event.type === 'step/end' || event.type === 'turn/end') {
        resetAttempt()
        tool = undefined
        if (origin === 'tool' || (origin === 'model' && (event.type === 'assistant/attempt'
          || (event.type === 'turn/end' && event.data.reason.kind !== 'completed')))) clear()
        if (event.type === 'turn/end') active = false
      }
    }
  })
  if (source && binding.session.getSnapshot().running) {
    const window = source.getSnapshot()
    restore(window.change.kind === 'replace' ? window.change.entries : window.entries)
  }
  return () => {
    stopEvents?.()
    stopVoice()
    if (timer !== undefined) clearTimeout(timer)
    if (expiry !== undefined) clearTimeout(expiry)
  }
}
