/** The satellite is a view only. It has no Host transport or direct access to desktop input. */
export const SKYDIVE_URL = 'dsh-app://shell/skydive.html'
export const SKYDIVE_IPC = {
  sync: 'dsh-skydive:sync',
  action: 'dsh-skydive:action',
  ready: 'dsh-skydive:ready',
  input: 'dsh-skydive:input',
  view: 'dsh-skydive:view',
} as const

export interface SkydiveState {
  readonly enabled: boolean
  readonly sessionId: string
  readonly caption?: string
  readonly questionPending?: boolean
  readonly running: boolean
  readonly voicePhase: string
  readonly voiceLevel?: number
  readonly feedback?: string
  readonly feedbackKind?: 'error' | 'success'
  readonly busy?: boolean
  readonly controlling?: boolean
  readonly liveVision?: boolean
  readonly mediaState?: 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
  readonly locale?: 'zh' | 'en'
  readonly dark?: boolean
}

export type SkydiveAction =
  | { readonly type: 'toggle' | 'exit' | 'emergency' | 'unavailable' | 'pending' | 'ready' }
  | { readonly type: 'voice' | 'stop'; readonly sessionId: string }

export interface SkydiveBridge {
  sync(state: SkydiveState): Promise<{ available: boolean; shortcut: boolean }>
  subscribe(listener: (action: SkydiveAction) => void): () => void
}

export type Takeover = 'idle' | 'watching' | 'unavailable' | 'background' | 'stopping' | 'unconfirmed'

export interface SkydiveViewState extends SkydiveState {
  readonly pointerAway?: boolean
  readonly takeover: Takeover
  readonly shortcut: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sliceHeadSafe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value
  const sliced = value.slice(0, maxUnits)
  const last = sliced.charCodeAt(sliced.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced
}

function sliceTailSafe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value
  const sliced = value.slice(-maxUnits)
  const first = sliced.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced
}

/** Copy only display data across origins, never an entire renderer or service object. */
export function skydiveState(raw: unknown): SkydiveState {
  if (!record(raw) || typeof raw.enabled !== 'boolean' || (raw.sessionId != null && typeof raw.sessionId !== 'string')) {
    throw new TypeError('Invalid desktop control state')
  }
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  return {
    enabled: raw.enabled,
    sessionId,
    running: raw.running === true,
    voicePhase: typeof raw.voicePhase === 'string' && ['connecting', 'listening', 'working', 'speaking', 'muted', 'error'].includes(raw.voicePhase)
      ? raw.voicePhase : 'idle',
    ...(raw.enabled && sessionId && typeof raw.caption === 'string' ? { caption: sliceTailSafe(raw.caption, 164) } : {}),
    ...(raw.enabled && sessionId && raw.questionPending === true ? { questionPending: true } : {}),
    ...(typeof raw.feedback === 'string' ? { feedback: sliceHeadSafe(raw.feedback, 256) } : {}),
    ...(raw.feedbackKind === 'error' || raw.feedbackKind === 'success' ? { feedbackKind: raw.feedbackKind } : {}),
    ...(typeof raw.voiceLevel === 'number' && Number.isFinite(raw.voiceLevel) ? { voiceLevel: Math.min(Math.max(raw.voiceLevel, 0), 1) } : {}),
    busy: raw.busy === true,
    controlling: raw.controlling === true,
    liveVision: raw.liveVision === true,
    ...(raw.mediaState === 'live_video'
      || raw.mediaState === 'low_fps_video'
      || raw.mediaState === 'audio_only'
      || raw.mediaState === 'video_unavailable'
      ? { mediaState: raw.mediaState }
      : {}),
    ...(raw.locale === 'zh' || raw.locale === 'en' ? { locale: raw.locale } : {}),
    ...(typeof raw.dark === 'boolean' ? { dark: raw.dark } : {}),
  }
}

/** The microphone can only change the current call. No text, recording or screen-sharing options cross this boundary. */
export function skydiveAction(raw: unknown, state: SkydiveState): SkydiveAction | undefined {
  if (!record(raw) || !state.enabled) return
  if (raw.type === 'exit' || raw.type === 'emergency') {
    if (Object.keys(raw).length !== 1) return
    return { type: raw.type }
  }
  const { sessionId } = state
  if (!sessionId || raw.sessionId !== sessionId || Object.keys(raw).length !== 2) return
  if (raw.type === 'stop') return { type: 'stop', sessionId }
  if (raw.type === 'voice' && !state.busy && state.voicePhase !== 'connecting') return { type: 'voice', sessionId }
}
