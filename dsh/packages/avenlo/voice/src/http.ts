import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'

const MAX_BODY_BYTES = 256 * 1024

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause instanceof Error ? error.cause.message : undefined
  if (cause !== undefined && cause.length > 0 && !error.message.includes(cause)) {
    return `${error.message}: ${cause}`
  }
  return error.message
}

export function trustedRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const host = req.headers.host
  if (host === undefined) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const source = new URL(origin)
    if (source.protocol !== 'http:' && source.protocol !== 'https:') return false
    return source.origin === new URL(`${source.protocol}//${host}`).origin
  } catch {
    return false
  }
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

export async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of req) {
    const chunk: unknown = value
    if (!Buffer.isBuffer(chunk)) throw new Error('invalid request body chunk')
    size += chunk.length
    if (size > maxBytes) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return parsed
}

export function writeSse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

/** Admitted peer passed by Host WebServer after authorization. */
export interface VoiceRequestPeer {
  readonly principal: { readonly kind: string }
  readonly signal?: { readonly aborted: boolean }
}

/** Admit owner-only localhost requests for voice HTTP and WebSocket routes. */
export function voiceRequestRejection(
  ctx: Context,
  req: IncomingMessage,
  peer?: VoiceRequestPeer,
): 401 | 403 | 503 | undefined {
  if (!trustedRequest(req)) return 403
  if (peer !== undefined) {
    if (peer.signal?.aborted === true) return 401
    const kind: string = peer.principal.kind
    return kind === 'owner' ? undefined : 403
  }
  const admission = ctx.get('connection')?.admit(req)
  if (admission === undefined) return 401
  if ('rejection' in admission) return admission.rejection
  const kind: string = admission.peer.principal.kind
  return kind === 'owner' ? undefined : 403
}

/** Map a voice route rejection status to its canonical error message. */
export function admissionError(rejection: 401 | 403 | 503): string {
  if (rejection === 401) return 'authentication required'
  if (rejection === 503) return 'service unavailable'
  return 'forbidden'
}

/** Reject a WebSocket upgrade handshake with a JSON HTTP error response. */
export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: message })
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\n`
    + 'content-type: application/json; charset=utf-8\r\n'
    + `content-length: ${Buffer.byteLength(body)}\r\n`
    + 'cache-control: no-store\r\nconnection: close\r\n\r\n'
    + body,
  )
}
