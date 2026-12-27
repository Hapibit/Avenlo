/** Stateless notice formatting, priority helpers, and DOM builders for the Web pet bubble. */
import type {
  PetBubbleCapsule,
  PetDesktopApi,
  PetDesktopCommand,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetKey } from './locales.ts'

/** Notice payload accepted by `PetDesktopApi.notice`. */
export type PetDesktopNotice = Parameters<PetDesktopApi['notice']>[0]

/** Localized copy dictionary keyed by `PetKey`. */
export type PetCopy = Record<PetKey, string>

/** Work state values accepted by carrier `work` commands. */
export type PetWorkCommandState = Extract<PetDesktopCommand, { kind: 'work' }>['state']

/** Non-idle work states that display work status bubbles. */
export type ActiveWorkState = Exclude<PetWorkCommandState, 'idle'>

/** Maximum whisper bubble TTL in milliseconds. */
export const MAX_WHISPER_TTL_MS = 6000

/** Default reminder and todo bubble TTL in milliseconds. */
export const REMINDER_TTL_MS = 10_000

/** Locale keys corresponding to active work bubble states. */
export const WORK_STATE_LOCALE_KEYS: Record<ActiveWorkState, PetKey> = {
  thinking: 'webWorkThinking',
  working: 'webWorkWorking',
  result: 'webWorkResult',
  waiting: 'webWorkWaiting',
  success: 'webWorkSuccess',
  error: 'webWorkError',
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * Map raw voice/network notice errors to localized user-friendly copy.
 * @param raw Raw notice or error text.
 * @param copy Localized Web pet copy table.
 * @returns Trimmed user-facing copy, or empty string when input is blank.
 */
export function formatFriendlyNotice(raw: string, copy: PetCopy): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/api[\s_-]*key|dashscope|aliyun.*key|key\s+is\s+not\s+configured|not\s+configured.*key|\bunauthorized\b|\b401\b/i.test(trimmed)) {
    return copy.webNoticeNeedApiKey
  }
  if (/workspace[\s_-]*id|workspace.*(?:missing|not\s+configured|required)/i.test(trimmed)) {
    return copy.webNoticeNeedWorkspaceId
  }
  if (/notallowederror|permission\s+denied|notfounderror|requested\s+device\s+not\s+found|getusermedia|microphone/i.test(trimmed)) {
    return copy.webNoticeNeedMicPermission
  }
  if (/^通话失败：\s*[\x20-\x7e]+$/u.test(trimmed) || /^(?:error:|typeerror:|networkerror|failed\s+to\s+fetch)/i.test(trimmed)) {
    return copy.webNoticeVoiceUnavailable
  }
  return trimmed
}

/**
 * Rank bubble kinds so higher-priority interactive/call/speech notices are not overwritten by work notices.
 * @param kind Current bubble dataset kind.
 * @returns Numeric priority rank.
 */
export function bubblePriority(kind: string | undefined): number {
  if (kind === 'call') return 5
  if (kind === 'interactive' || kind === 'todo' || kind === 'reminder') return 4
  if (kind === 'speech') return 3
  if (kind === 'work') return 1
  return kind === undefined ? 0 : 2
}

/**
 * Build an optional tone-styled capsule badge element for a Web pet bubble.
 * @param capsule Optional capsule descriptor.
 * @returns Badge span element, or `undefined` when omitted.
 */
export function createBubbleCapsuleEl(capsule: PetBubbleCapsule | undefined): HTMLSpanElement | undefined {
  if (capsule === undefined) return undefined
  const badge = document.createElement('span')
  badge.className = `avenlo-web-pet-bubble-capsule is-tone-${capsule.tone}`
  badge.dataset.petBubbleCapsule = capsule.tone
  badge.textContent = capsule.label
  return badge
}

/**
 * Build the dismiss icon button placed in the top-right corner of a Web pet bubble.
 * @param ariaLabel Accessible label for the close button.
 * @param onDismiss Click handler triggered when the user dismisses the bubble.
 * @returns Configured close button element.
 */
export function createBubbleCloseButton(ariaLabel: string, onDismiss: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'avenlo-web-pet-bubble-close'
  btn.dataset.petBubbleClose = ''
  btn.setAttribute('aria-label', ariaLabel)
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '10')
  svg.setAttribute('height', '10')
  svg.setAttribute('viewBox', '0 0 10 10')
  svg.setAttribute('fill', 'none')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', 'M2.2 2.2L7.8 7.8M7.8 2.2L2.2 7.8')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.4')
  path.setAttribute('stroke-linecap', 'round')
  svg.appendChild(path)
  btn.appendChild(svg)
  btn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
  btn.addEventListener('click', (event) => {
    event.stopPropagation()
    onDismiss()
  })
  return btn
}

/**
 * Build the inline TTS speech status/control bar attached beneath bubble copy.
 * @param options Speech phase, replay availability, localized copy, and action callbacks.
 * @returns Speech bar container element.
 */
export function createBubbleSpeechBar(options: {
  readonly phase: 'preparing' | 'speaking' | 'idle'
  readonly canReplay: boolean
  readonly copy: PetCopy
  readonly onStopSpeech?: () => void
  readonly onReplaySpeech?: () => void
}): HTMLDivElement {
  const { phase, canReplay, copy, onStopSpeech, onReplaySpeech } = options
  const bar = document.createElement('div')
  bar.className = 'avenlo-web-pet-bubble-speechbar'
  bar.dataset.petSpeechBar = phase
  if (phase === 'preparing' || phase === 'speaking') {
    const status = document.createElement('span')
    status.className = 'avenlo-web-pet-bubble-speech-status'
    if (phase === 'speaking') {
      const wave = document.createElement('span')
      wave.className = 'avenlo-web-pet-speech-wave'
      wave.setAttribute('aria-hidden', 'true')
      for (let i = 0; i < 3; i += 1) {
        const barEl = document.createElement('span')
        barEl.className = 'avenlo-web-pet-speech-wave-bar'
        wave.appendChild(barEl)
      }
      const label = document.createElement('span')
      label.textContent = copy.webSpeechSpeaking
      status.append(wave, label)
    } else {
      const dot = document.createElement('span')
      dot.className = 'avenlo-web-pet-bubble-speech-dot'
      dot.setAttribute('aria-hidden', 'true')
      const label = document.createElement('span')
      label.textContent = copy.webSpeechPreparing
      status.append(dot, label)
    }
    const stopBtn = document.createElement('button')
    stopBtn.type = 'button'
    stopBtn.className = 'avenlo-web-pet-btn avenlo-web-pet-bubble-speech-btn'
    stopBtn.dataset.petSpeechStop = ''
    const stopIcon = document.createElementNS(SVG_NS, 'svg')
    stopIcon.setAttribute('aria-hidden', 'true')
    stopIcon.setAttribute('width', '8')
    stopIcon.setAttribute('height', '8')
    stopIcon.setAttribute('viewBox', '0 0 8 8')
    stopIcon.setAttribute('fill', 'currentColor')
    const stopRect = document.createElementNS(SVG_NS, 'rect')
    stopRect.setAttribute('x', '1')
    stopRect.setAttribute('y', '1')
    stopRect.setAttribute('width', '6')
    stopRect.setAttribute('height', '6')
    stopRect.setAttribute('rx', '1.4')
    stopIcon.appendChild(stopRect)
    const stopText = document.createElement('span')
    stopText.textContent = copy.webSpeechStop
    stopBtn.append(stopIcon, stopText)
    stopBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
    stopBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      onStopSpeech?.()
    })
    bar.append(status, stopBtn)
  } else if (canReplay) {
    const replayBtn = document.createElement('button')
    replayBtn.type = 'button'
    replayBtn.className = 'avenlo-web-pet-btn avenlo-web-pet-bubble-speech-btn'
    replayBtn.dataset.petSpeechReplay = ''
    replayBtn.textContent = copy.webSpeechReplay
    replayBtn.addEventListener('pointerdown', (event) => { event.stopPropagation() })
    replayBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      onReplaySpeech?.()
    })
    bar.append(replayBtn)
  }
  return bar
}
