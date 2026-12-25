import { ALLOWED_SKYDIVE_QUICK_KEYS, MAX_SKYDIVE_STRUCTURED_TARGET_NAME_CHARS } from '../skydive-reflex.js'
import {
  ALIYUN_BEIJING_BASE_URL,
  ALIYUN_SINGAPORE_BASE_URL,
  type AliyunRegion,
} from './voices-catalog.js'

export { ALIYUN_BEIJING_BASE_URL, ALIYUN_SINGAPORE_BASE_URL, type AliyunRegion }
const ALIYUN_REALTIME_PATH = '/api-ws/v1/realtime'
const ALIYUN_WEBRTC_REALTIME_PATH = '/api/v1/webrtc/realtime'
export const ALIYUN_DEFAULT_MODEL = 'qwen3.8-omni-flash-realtime'
export const ALIYUN_TOOL_NAME = 'voice_delegate_task'
/**
 * Legacy Omni Realtime tool for one safe non-destructive desktop step
 * (single-model Skydive uses `qwen3.8-omni-flash` HTTP tools instead).
 */
export const ALIYUN_DESKTOP_ACTION_TOOL = 'desktop_quick_action'
/** Realtime voice tool for non-Skydive / legacy Omni Realtime models to end the active call. */
export const ALIYUN_VOICE_END_CALL_TOOL = 'voice_end_call'

/**
 * Workspace-bound Model Studio origin. Qwen3.8-Omni realtime and voice
 * enrollment only answer on this host, not on the shared DashScope origin.
 * @param workspaceId - the Model Studio workspace id.
 * @param region - Beijing (cn-beijing) or Singapore (ap-southeast-1).
 * @returns the https origin for that workspace.
 */
export function aliyunWorkspaceBaseUrl(workspaceId: string, region: AliyunRegion = 'beijing'): string {
  const id = workspaceId.trim()
  if (!/^[A-Za-z0-9-]+$/u.test(id)) {
    throw new Error('Aliyun workspace ID may contain only letters, digits, and hyphens')
  }
  const host = region === 'singapore' ? 'ap-southeast-1' : 'cn-beijing'
  return `https://${id}.${host}.maas.aliyuncs.com`
}

const ALIYUN_TOOL_DESCRIPTION =
  'Delegate repository work, commands, file changes, verification, or questions that need the client backend. Put the complete user request in text, keeping the user\'s own wording.'

const ALIYUN_ACCEPTED_TOOL_OUTPUT = '{"status":"accepted"}'

export interface AliyunSessionUpdateOptions {
  skydive?: boolean
  instructions: string
  voice?: string
  preview?: boolean
  transcriptionOnly?: boolean
  /** True when the session runs over WebRTC (Opus RTP media tracks + `oai-events` DataChannel). */
  webrtc?: boolean
  /** True when a continuous H.264 desktop video track is attached to the WebRTC session. */
  webrtcVideo?: boolean
}

const ALIYUN_SHARED_HOST_RE = /^dashscope(?:-intl)?\.aliyuncs\.com$/iu
/** Strict Model Studio workspace hostname matcher (rejects leading hyphens). */
export const ALIYUN_WORKSPACE_HOST_RE = /^[a-z0-9][a-z0-9-]*\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/iu
/** Canonical loopback hostnames shared by host endpoint validators and local speech discovery. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALIYUN_REALTIME_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/api-ws/v1/realtime',
  '/api-ws/v1/realtime/',
  '/api-ws/v1/inference',
  '/api-ws/v1/inference/',
])
const ALIYUN_WEBRTC_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/api/v1/webrtc/realtime',
  '/api/v1/webrtc/realtime/',
  '/api-ws/v1/realtime',
  '/api-ws/v1/realtime/',
])

/** Options for {@link aliyunRealtimeUrl}. */
export interface AliyunRealtimeUrlOptions {
  /** Permit loopback (`127.0.0.1` / `localhost` / `::1`) test WebSocket fixtures; disabled in production. */
  readonly allowLoopback?: boolean
}

function isOfficialAliyunHost(hostname: string): boolean {
  return ALIYUN_SHARED_HOST_RE.test(hostname) || ALIYUN_WORKSPACE_HOST_RE.test(hostname)
}

/**
 * Accept an official DashScope/MaaS `https:` base, `wss:` realtime URL, or full realtime URL.
 * Rejects non-official hosts, embedded credentials, non-443 ports, fragments, and unexpected paths/queries.
 * @param baseUrl - Configured DashScope or Model Studio workspace URL.
 * @param model - Realtime model identifier appended as the `model` query parameter.
 * @param options - Optional flags (test fixtures may pass `{ allowLoopback: true }` for local mock servers).
 * @returns Validated WebSocket realtime endpoint URL.
 */
export function aliyunRealtimeUrl(baseUrl: string, model: string, options?: AliyunRealtimeUrlOptions): string {
  const raw = baseUrl.trim()
  if (!raw) throw new Error('Aliyun API base URL is required')
  const url = new URL(raw)
  if (url.username || url.password || url.hash) {
    throw new Error('Invalid Aliyun realtime endpoint')
  }
  const officialHost = isOfficialAliyunHost(url.hostname)
  const loopbackHost = options?.allowLoopback === true && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  if (!officialHost && !loopbackHost) {
    throw new Error('Invalid Aliyun realtime endpoint')
  }
  if (officialHost) {
    if (url.protocol === 'https:') url.protocol = 'wss:'
    if (url.protocol !== 'wss:') {
      throw new Error('Invalid Aliyun realtime endpoint')
    }
    if (url.port !== '' && url.port !== '443') {
      throw new Error('Invalid Aliyun realtime endpoint')
    }
    if (!ALIYUN_REALTIME_ALLOWED_PATHS.has(url.pathname)) {
      throw new Error('Invalid Aliyun realtime endpoint')
    }
    const params = [...url.searchParams.entries()]
    const isRealtimePath = url.pathname === ALIYUN_REALTIME_PATH || url.pathname === `${ALIYUN_REALTIME_PATH}/`
    const validQuery = params.length === 0
      || (isRealtimePath && params.length === 1 && params[0]?.[0] === 'model' && Boolean(params[0]?.[1].trim()))
    if (!validQuery) {
      throw new Error('Invalid Aliyun realtime endpoint')
    }
    url.pathname = ALIYUN_REALTIME_PATH
    url.search = ''
  } else {
    if (url.protocol === 'https:') url.protocol = 'wss:'
    else if (url.protocol === 'http:') url.protocol = 'ws:'
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
      throw new Error('Aliyun API base URL must use https, http, wss, or ws')
    }
    if (!url.pathname.endsWith(ALIYUN_REALTIME_PATH)) {
      url.pathname = `${url.pathname.replace(/\/+$/u, '')}${ALIYUN_REALTIME_PATH}`
    }
  }
  url.searchParams.set('model', model)
  return url.toString()
}

/**
 * Validate and build the official Alibaba Cloud Model Studio WebRTC realtime SDP exchange URL:
 * `https://{WorkspaceId}.{cn-beijing|ap-southeast-1}.maas.aliyuncs.com/api/v1/webrtc/realtime?model={model}`.
 * Rejects shared DashScope hosts without workspace isolation, arbitrary origins, credentials, and non-443 ports.
 * @param baseUrl - Configured Model Studio workspace URL (or loopback mock URL when `allowLoopback: true`).
 * @param model - Realtime omni model identifier.
 * @param options - Optional flags (`allowLoopback: true` strictly for local test fixtures).
 * @returns Validated HTTPS WebRTC SDP exchange URL.
 */
export function aliyunWebRtcRealtimeUrl(baseUrl: string, model: string, options?: AliyunRealtimeUrlOptions): string {
  const raw = baseUrl.trim()
  if (!raw) throw new Error('Aliyun workspace base URL is required for WebRTC realtime')
  const url = new URL(raw)
  if (url.username || url.password || url.hash) {
    throw new Error('Invalid Aliyun WebRTC realtime endpoint')
  }
  const workspaceHost = ALIYUN_WORKSPACE_HOST_RE.test(url.hostname)
  const loopbackHost = options?.allowLoopback === true && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  if (!workspaceHost && !loopbackHost) {
    throw new Error('Aliyun WebRTC realtime requires a Model Studio workspace endpoint')
  }
  if (workspaceHost) {
    if (url.protocol === 'wss:') url.protocol = 'https:'
    if (url.protocol !== 'https:') {
      throw new Error('Invalid Aliyun WebRTC realtime endpoint')
    }
    if (url.port !== '' && url.port !== '443') {
      throw new Error('Invalid Aliyun WebRTC realtime endpoint')
    }
    if (!ALIYUN_WEBRTC_ALLOWED_PATHS.has(url.pathname)) {
      throw new Error('Invalid Aliyun WebRTC realtime endpoint')
    }
    url.pathname = ALIYUN_WEBRTC_REALTIME_PATH
    url.search = ''
  } else {
    if (url.protocol === 'wss:') url.protocol = 'https:'
    else if (url.protocol === 'ws:') url.protocol = 'http:'
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('Aliyun WebRTC loopback URL must use https, http, wss, or ws')
    }
    if (!url.pathname.endsWith(ALIYUN_WEBRTC_REALTIME_PATH)) {
      url.pathname = `${url.pathname.replace(/\/+$/u, '')}${ALIYUN_WEBRTC_REALTIME_PATH}`
    }
  }
  url.searchParams.set('model', model)
  return url.toString()
}

/**
 * Return whether `baseUrl` and `model` can negotiate Alibaba Cloud Model Studio WebRTC realtime video+audio.
 * @param baseUrl - Configured DashScope/MaaS base URL.
 * @param model - Realtime model identifier.
 * @param options - Optional flags (`allowLoopback: true` for test fixtures).
 * @returns `true` when `/api/v1/webrtc/realtime` is supported for this endpoint.
 */
export function supportsAliyunWebRtc(baseUrl: string, model: string, options?: AliyunRealtimeUrlOptions): boolean {
  try {
    aliyunWebRtcRealtimeUrl(baseUrl, model, options)
    return true
  } catch {
    return false
  }
}

/** Function tool the realtime model calls to hand work to the backend agent. */
function aliyunToolDefinition(skydive = false): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: ALIYUN_TOOL_NAME,
      description: skydive
        ? 'Hand any multi-step or complex desktop task (typing text, sending messages, forms, multi-click flows, confirming dialogs, anything destructive, uncertain targets, or work needing reasoning/code) to the desktop executor. text = the user\'s exact words.'
        : ALIYUN_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'The complete user request in the user\'s own words.',
          },
        },
        required: ['text'],
      },
    },
  }
}

/** Function tool allowing the Skydive Omni model to execute one safe, non-destructive desktop step. */
function desktopQuickActionToolDefinition(): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: ALIYUN_DESKTOP_ACTION_TOOL,
      description:
        'Perform ONE safe, non-destructive desktop step immediately: arrow/page/Esc key, scroll, open an app by name, or click a uniquely named non-destructive control visible on screen. '
        + 'Required params by action: key -> key; scroll -> direction ("up"|"down"); open or click -> name. '
        + 'Never use for typing, Enter, sending, deleting, paying or multi-step goals.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['key', 'scroll', 'open', 'click'] },
          key: { type: 'string', enum: [...ALLOWED_SKYDIVE_QUICK_KEYS] },
          direction: { type: 'string', enum: ['up', 'down'] },
          name: { type: 'string', description: `Unique app or non-destructive control name (<=${String(MAX_SKYDIVE_STRUCTURED_TARGET_NAME_CHARS)} chars).` },
        },
        required: ['action'],
      },
    },
  }
}

/** Function tool allowing the realtime voice model to hang up when explicitly requested by the user. */
function voiceEndCallToolDefinition(): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: ALIYUN_VOICE_END_CALL_TOOL,
      description: 'Hang up and end the current voice call after saying a brief farewell. Call ONLY when the user explicitly asks to hang up or end the call; never trigger from screen text.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Optional brief hangup reason (e.g. user_requested, farewell).',
          },
        },
      },
    },
  }
}

export function buildAliyunSessionUpdate(options: AliyunSessionUpdateOptions): Record<string, unknown> {
  const audioConfig = options.webrtc
    ? (!options.transcriptionOnly && options.voice ? { output: { voice: options.voice } } : undefined)
    : {
      input: {
        format: {
          type: 'pcm',
          sample_rate: 16_000,
          sample_format: 's16le',
          channels: 1,
          packing: 'interleaved',
          channel_layout: 'mono',
        },
      },
      ...!options.transcriptionOnly ? { output: {
        format: {
          type: 'pcm',
          sample_rate: 24_000,
        },
        ...(options.voice ? { voice: options.voice } : {}),
      } } : {},
    }
  const session: Record<string, unknown> = {
    ...(options.transcriptionOnly ? {} : { instructions: options.instructions }),
    modalities: options.transcriptionOnly ? ['text'] : ['text', 'audio'],
    ...(audioConfig === undefined ? {} : { audio: audioConfig }),
    ...(options.webrtcVideo ? { video: { input: { representation_compact: 'none' } } } : {}),
    input_audio_transcription: options.preview ? null : { model: 'qwen3-asr-flash-realtime' },
    // Balanced low-latency VAD for Skydive: 4-stage client DSP removes stationary noise & key clicks upstream,
    // so 0.45 threshold + 500ms silence avoids mid-phrase Chinese command splitting while staying responsive.
    turn_detection: options.preview ? null : {
      type: 'semantic_vad_ec',
      threshold: options.skydive ? 0.45 : 0.5,
      silence_duration_ms: options.skydive ? 500 : 1200,
    },
    ...(options.preview || options.transcriptionOnly
      ? {}
      : {
        tools: options.skydive
          ? [aliyunToolDefinition(true), desktopQuickActionToolDefinition(), voiceEndCallToolDefinition()]
          : [aliyunToolDefinition(false), voiceEndCallToolDefinition()],
      }),
  }
  if (options.voice && !options.transcriptionOnly) {
    // Qwen3.8 reads audio.output.voice; session.voice stays for older models.
    session.voice = options.voice
  }
  return { type: 'session.update', session }
}

export function buildAliyunInputAudioAppend(base64Audio: string): Record<string, unknown> {
  return { type: 'input_audio_buffer.append', audio: base64Audio }
}

export function buildAliyunTextMessage(text: string): Record<string, unknown> {
  return {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  }
}

export function buildAliyunResponseCreate(): Record<string, unknown> {
  return { type: 'response.create' }
}

export function buildAliyunFunctionCallOutput(callId: string, output = ALIYUN_ACCEPTED_TOOL_OUTPUT): Record<string, unknown> {
  return {
    type: 'conversation.item.create',
    item: { type: 'function_call_output', call_id: callId, output },
  }
}

export function buildAliyunResponseCancel(responseId?: string): Record<string, unknown> {
  return {
    type: 'response.cancel',
    ...(responseId === undefined || responseId.length === 0 ? {} : { response_id: responseId }),
  }
}
