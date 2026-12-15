/**
 * Optional HTTP/OpenAI-vision-compatible Vision Grounder sidecar (UI-TARS / OmniParser / Qwen-VL / custom server).
 * Disabled by default; accepts RAM PNG/JPEG buffers (`zoom` crops or full windows) with zero disk writes
 * and strict credential non-logging.
 * @module @deepseek-ai/dsh-avenlo-observation/src/vision-grounder
 */

import { toAbortedObservationError } from './types.ts'
import type { VisionGrounderProvider, VisionGrounderRequest, VisionGrounderResult } from './types.ts'
import { assertSignalNotAborted, isPlainObject, scrubUiSecretValue } from './ui-tree-utils.ts'

const DEFAULT_GROUNDING_TIMEOUT_MS = 15_000
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const

/** Supported wire request protocols for the Vision Grounder HTTP sidecar. */
export type VisionGrounderProtocol = 'openai_chat' | 'custom_json'

/** Configuration options for {@link HttpVisionGrounderProvider}. */
export interface VisionGrounderConfig {
  /** Provider ID surfaced in registry diagnostics (defaults to `'http-vision-grounder'`). */
  readonly id?: string
  /** Optional HTTP/HTTPS grounding endpoint URL; empty/omitted disables the sidecar. */
  readonly groundingEndpoint?: string
  /** Optional model identifier sent in OpenAI-compatible vision chat requests. */
  readonly groundingModel?: string
  /** Optional bearer credential kept strictly in private memory and never logged. */
  readonly apiKey?: string
  /** Wire protocol mode (`'openai_chat'` default, or `'custom_json'` for direct OmniParser/local servers). */
  readonly protocol?: VisionGrounderProtocol
  /** Request timeout in milliseconds (1000..60000, default 15000). */
  readonly timeoutMs?: number
  /** Optional `fetch` implementation injected by deterministic unit tests. */
  readonly fetchImpl?: typeof fetch
}

function detectImageMimeType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.byteLength < 12) return null
  if (PNG_MAGIC.every((b, idx) => bytes[idx] === b)) return 'image/png'
  if (JPEG_MAGIC.every((b, idx) => bytes[idx] === b)) return 'image/jpeg'
  if (
    RIFF_MAGIC.every((b, idx) => bytes[idx] === b)
    && WEBP_MAGIC.every((b, idx) => bytes[8 + idx] === b)
  ) {
    return 'image/webp'
  }
  return null
}

function validateHttpEndpoint(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

function clampConfidence(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  if (raw < 0) return 0
  if (raw > 1) return 1
  return raw
}

function parseJsonCoordinatesFromRecord(record: Record<string, unknown>): {
  readonly x: number
  readonly y: number
  readonly confidence?: number
} | null {
  const confidence = clampConfidence(record.confidence ?? record.score)
  if (typeof record.x === 'number' && Number.isFinite(record.x) && typeof record.y === 'number' && Number.isFinite(record.y)) {
    return { x: Math.round(record.x), y: Math.round(record.y), ...(confidence === undefined ? {} : { confidence }) }
  }
  const point = Array.isArray(record.point)
    ? record.point
    : (Array.isArray(record.point_2d) ? record.point_2d : (Array.isArray(record.coordinates) ? record.coordinates : undefined))
  if (
    point !== undefined
    && point.length >= 2
    && typeof point[0] === 'number'
    && Number.isFinite(point[0])
    && typeof point[1] === 'number'
    && Number.isFinite(point[1])
  ) {
    return { x: Math.round(point[0]), y: Math.round(point[1]), ...(confidence === undefined ? {} : { confidence }) }
  }
  const bbox = Array.isArray(record.bbox)
    ? record.bbox
    : (Array.isArray(record.bbox_2d) ? record.bbox_2d : (Array.isArray(record.box) ? record.box : undefined))
  if (
    bbox !== undefined
    && bbox.length >= 4
    && typeof bbox[0] === 'number'
    && Number.isFinite(bbox[0])
    && typeof bbox[1] === 'number'
    && Number.isFinite(bbox[1])
    && typeof bbox[2] === 'number'
    && Number.isFinite(bbox[2])
    && typeof bbox[3] === 'number'
    && Number.isFinite(bbox[3])
  ) {
    const cx = Math.round((bbox[0] + bbox[2]) / 2)
    const cy = Math.round((bbox[1] + bbox[3]) / 2)
    return { x: cx, y: cy, ...(confidence === undefined ? {} : { confidence }) }
  }
  return null
}

function parseTextCoordinates(text: string): {
  readonly x: number
  readonly y: number
  readonly confidence?: number
} | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null

  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const jsonCandidate = fencedMatch?.[1]?.trim() ?? trimmed
  try {
    const parsed: unknown = JSON.parse(jsonCandidate)
    if (isPlainObject(parsed)) {
      const direct = parseJsonCoordinatesFromRecord(parsed)
      if (direct !== null) return direct
    }
  } catch {
  }

  // UI-TARS `<point>x y</point>`
  const pointTagMatch = /<point>\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*<\/point>/iu.exec(trimmed)
  if (pointTagMatch !== null) {
    const x = Number(pointTagMatch[1])
    const y = Number(pointTagMatch[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x: Math.round(x), y: Math.round(y) }
    }
  }

  // Qwen-VL `<box>(x1,y1),(x2,y2)</box>`
  const boxTagRe = new RegExp(
    '<box>\\s*\\(?\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*\\)?'
      + '\\s*,\\s*\\(?\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*\\)?\\s*</box>',
    'iu',
  )
  const boxTagMatch = boxTagRe.exec(trimmed)
  if (boxTagMatch !== null) {
    const x1 = Number(boxTagMatch[1])
    const y1 = Number(boxTagMatch[2])
    const x2 = Number(boxTagMatch[3])
    const y2 = Number(boxTagMatch[4])
    if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
      return { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) }
    }
  }

  const parenMatch = /\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/u.exec(trimmed)
  if (parenMatch !== null) {
    const x = Number(parenMatch[1])
    const y = Number(parenMatch[2])
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x: Math.round(x), y: Math.round(y) }
    }
  }

  return null
}

/**
 * Parse a sidecar response payload from OpenAI chat completions, UI-TARS, OmniParser, or Qwen-VL.
 * @param payload - Decoded JSON response object.
 * @returns Parsed coordinates and confidence, or `null` if no coordinates were recognized.
 */
export function parseVisionGrounderResponse(payload: unknown): {
  readonly x: number
  readonly y: number
  readonly confidence?: number
} | null {
  if (!isPlainObject(payload)) return null
  const direct = parseJsonCoordinatesFromRecord(payload)
  if (direct !== null) return direct

  if (isPlainObject(payload.data)) {
    const nested = parseJsonCoordinatesFromRecord(payload.data)
    if (nested !== null) return nested
  }

  if (Array.isArray(payload.choices) && payload.choices.length > 0 && isPlainObject(payload.choices[0])) {
    const firstChoice = payload.choices[0]
    const message = isPlainObject(firstChoice.message) ? firstChoice.message : undefined
    const content = message?.content
    if (typeof content === 'string') {
      return parseTextCoordinates(content)
    }
    if (Array.isArray(content)) {
      const joined = content
        .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
        .join('\n')
      return parseTextCoordinates(joined)
    }
  }

  if (typeof payload.output_text === 'string') {
    return parseTextCoordinates(payload.output_text)
  }
  if (typeof payload.text === 'string') {
    return parseTextCoordinates(payload.text)
  }

  return null
}

/**
 * HTTP/OpenAI-vision-compatible Vision Grounder sidecar client.
 * Remains disabled by default until a valid `http:`/`https:` `groundingEndpoint` is configured.
 */
export class HttpVisionGrounderProvider implements VisionGrounderProvider {
  readonly id: string
  private endpoint: string | undefined
  private model: string
  private apiKey: string | undefined
  private protocol: VisionGrounderProtocol
  private timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(config: VisionGrounderConfig = {}) {
    this.id = config.id ?? 'http-vision-grounder'
    this.endpoint = validateHttpEndpoint(config.groundingEndpoint)
    this.model = (config.groundingModel ?? '').trim()
    this.apiKey = config.apiKey !== undefined && config.apiKey.trim().length > 0 ? config.apiKey.trim() : undefined
    this.protocol = config.protocol ?? 'openai_chat'
    this.timeoutMs = Math.min(60_000, Math.max(1000, Math.trunc(config.timeoutMs ?? DEFAULT_GROUNDING_TIMEOUT_MS)))
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
  }

  /** Return `true` only when a valid HTTP/HTTPS `groundingEndpoint` is configured. */
  isConfigured(): boolean {
    return this.endpoint !== undefined
  }

  /**
   * Return sanitized non-secret configuration state (never exposes `apiKey`).
   * @returns Public Vision Grounder configuration flags, endpoint, model, and protocol.
   */
  getPublicConfig(): {
    readonly configured: boolean
    readonly groundingEndpoint: string
    readonly groundingModel: string
    readonly protocol: VisionGrounderProtocol
  } {
    return {
      configured: this.isConfigured(),
      groundingEndpoint: this.endpoint ?? '',
      groundingModel: this.model,
      protocol: this.protocol,
    }
  }

  /**
   * Hot-update endpoint/model/apiKey configuration without restarting the host plugin.
   * @param patch - Partial configuration fields to replace on the live provider.
   */
  updateConfig(patch: Partial<Pick<VisionGrounderConfig, 'groundingEndpoint' | 'groundingModel' | 'apiKey' | 'protocol' | 'timeoutMs'>>): void {
    if (Object.hasOwn(patch, 'groundingEndpoint')) {
      this.endpoint = validateHttpEndpoint(patch.groundingEndpoint)
    }
    if (Object.hasOwn(patch, 'groundingModel')) {
      this.model = (patch.groundingModel ?? '').trim()
    }
    if (Object.hasOwn(patch, 'apiKey')) {
      const nextKey = patch.apiKey
      this.apiKey = nextKey !== undefined && nextKey.trim().length > 0 ? nextKey.trim() : undefined
    }
    if (patch.protocol !== undefined) {
      this.protocol = patch.protocol
    }
    if (patch.timeoutMs !== undefined) {
      this.timeoutMs = Math.min(60_000, Math.max(1000, Math.trunc(patch.timeoutMs)))
    }
  }

  /**
   * Locate a UI target described by `request.instruction` inside a RAM-only PNG/JPEG/WebP image buffer.
   * Zero disk writes; credentials are never logged or echoed in failure reasons.
   * @param request - RAM image bytes, natural-language target description, and optional `fromZoom` region.
   * @param signal - Per-call cancellation signal.
   * @returns Localized `{ ok, x, y, confidence, fromZoom }` or structured failure reason.
   */
  async locate(request: VisionGrounderRequest, signal: AbortSignal): Promise<VisionGrounderResult> {
    if (signal.aborted) {
      throw toAbortedObservationError(signal.reason)
    }
    const endpoint = this.endpoint
    if (endpoint === undefined) {
      return { ok: false, reason: 'vision_grounder_not_configured' }
    }
    const instruction = request.instruction.trim()
    if (instruction.length === 0) {
      return { ok: false, reason: 'empty_instruction' }
    }
    const mimeType = detectImageMimeType(request.pngBytes)
    if (mimeType === null) {
      return { ok: false, reason: 'invalid_image_bytes' }
    }

    const imageBase64 = Buffer.from(request.pngBytes).toString('base64')
    const dataUrl = `data:${mimeType};base64,${imageBase64}`

    const bodyPayload = this.protocol === 'custom_json'
      ? {
        model: this.model || 'ui-grounder',
        instruction,
        image_base64: imageBase64,
        mime_type: mimeType,
        ...(request.fromZoom === undefined ? {} : { from_zoom: request.fromZoom }),
      }
      : {
        model: this.model || 'UI-TARS-1.5-7B',
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Locate the UI element described below and reply strictly with JSON {"x": <int>, "y": <int>, "confidence": <0..1>}.\nTarget: ${instruction}`,
              },
              {
                type: 'image_url',
                image_url: { url: dataUrl },
              },
            ],
          },
        ],
      }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (this.apiKey !== undefined) {
      headers.authorization = `Bearer ${this.apiKey}`
    }

    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
    let response: Response
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyPayload),
        signal: requestSignal,
      })
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, reason: `grounder_network_error:${scrubUiSecretValue(msg).slice(0, 120)}` }
    }

    if (!response.ok) {
      return { ok: false, reason: `grounder_http_${String(response.status)}` }
    }

    let parsedBody: unknown
    try {
      parsedBody = await response.json()
    } catch {
      return { ok: false, reason: 'grounder_invalid_json' }
    }

    const located = parseVisionGrounderResponse(parsedBody)
    if (located === null) {
      return { ok: false, reason: 'grounder_no_coordinates' }
    }

    return {
      ok: true,
      x: located.x,
      y: located.y,
      ...(located.confidence === undefined ? {} : { confidence: located.confidence }),
      ...(request.fromZoom === undefined ? {} : { fromZoom: request.fromZoom }),
    }
  }
}

/**
 * Create a {@link HttpVisionGrounderProvider} implementing {@link VisionGrounderProvider}.
 * @param config - Optional sidecar endpoint, model, credential, protocol, and test `fetchImpl`.
 * @returns Configured Vision Grounder provider.
 */
export function createVisionGrounderProvider(config: VisionGrounderConfig = {}): HttpVisionGrounderProvider {
  return new HttpVisionGrounderProvider(config)
}
