export const ALIYUN_BEIJING_BASE_URL = 'https://dashscope.aliyuncs.com'
export const ALIYUN_SINGAPORE_BASE_URL = 'https://dashscope-intl.aliyuncs.com'
export const ALIYUN_REALTIME_PATH = '/api-ws/v1/realtime'
export const ALIYUN_DEFAULT_MODEL = 'qwen3.8-omni-flash-realtime'
export const ALIYUN_TOOL_NAME = 'voice_delegate_task'

export type AliyunRegion = 'beijing' | 'singapore'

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

export const ALIYUN_TOOL_DESCRIPTION =
  'Delegate repository work, commands, file changes, verification, or questions that need the client backend. Put the complete user request in text, keeping the user\'s own wording.'

export const ALIYUN_ACCEPTED_TOOL_OUTPUT = '{"status":"accepted"}'

export interface AliyunSessionUpdateOptions {
  instructions: string
  voice?: string
  preview?: boolean
  transcriptionOnly?: boolean
}

const ALIYUN_SHARED_HOST_RE = /^dashscope(?:-intl)?\.aliyuncs\.com$/iu
const ALIYUN_WORKSPACE_HOST_RE = /^[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/iu
const ALIYUN_LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALIYUN_REALTIME_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/api-ws/v1/realtime',
  '/api-ws/v1/realtime/',
  '/api-ws/v1/inference',
  '/api-ws/v1/inference/',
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
  const loopbackHost = options?.allowLoopback === true && ALIYUN_LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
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

/** HTTP(S) origin used for voice enrollment and management calls. */
export function aliyunHttpBase(baseUrl: string): string {
  const url = new URL(baseUrl.trim())
  if (url.username || url.password || url.hash || !isOfficialAliyunHost(url.hostname) || (url.port !== '' && url.port !== '443')) {
    throw new Error('Invalid Aliyun HTTP endpoint')
  }
  if (url.protocol === 'wss:') url.protocol = 'https:'
  if (url.protocol !== 'https:') {
    throw new Error('Aliyun API base URL must be https or wss')
  }
  return url.origin
}

/** Function tool the realtime model calls to hand work to the backend agent. */
export function aliyunToolDefinition(): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: ALIYUN_TOOL_NAME,
      description: ALIYUN_TOOL_DESCRIPTION,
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

export function buildAliyunSessionUpdate(options: AliyunSessionUpdateOptions): Record<string, unknown> {
  const session: Record<string, unknown> = {
    ...(options.transcriptionOnly ? {} : { instructions: options.instructions }),
    modalities: options.transcriptionOnly ? ['text'] : ['text', 'audio'],
    audio: {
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
    },
    input_audio_transcription: options.preview ? null : { model: 'qwen3-asr-flash-realtime' },
    // Qwen3.8 responds smoothly while tolerating brief mid-sentence pauses (~1.2s).
    turn_detection: options.preview ? null : {
      type: 'semantic_vad_ec',
      threshold: 0.4,
      silence_duration_ms: 1200,
    },
    ...(options.preview || options.transcriptionOnly ? {} : { tools: [aliyunToolDefinition()] }),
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
