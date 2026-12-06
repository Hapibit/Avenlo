/** Persist only endpoint classes, attempt numbers, and response status for the live acceptance. */
import { appendFileSync, closeSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const EMBEDDING = 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings'
const CHAT = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
const LIMIT = { embedding: 10, chat: 6 } as const
const MODEL = { embedding: 'text-embedding-v4', chat: 'qwen-plus' } as const
type Kind = keyof typeof LIMIT

/** The disposable Host and Chromium share the same loopback listener. */
export function bailianAcceptanceLoopback(url: URL): boolean {
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password
}

interface Budget {
  readonly fetch: typeof fetch
  counts(): Record<Kind, number>
  close(): void
}

/**
 * Open one exclusive budget with a flushed ledger retained across test restarts.
 * @param directory - Evidence directory with the acceptance run's persistent journal.
 * @param transport - Native fetch or the local test replacement.
 * @returns Fail-closed fetch gate and its teardown.
 */
export function openBailianBudget(directory: string, transport: typeof fetch = globalThis.fetch): Budget {
  const journal = join(directory, 'attempts.jsonl')
  const lease = join(directory, 'attempts.lock')
  const lock = openSync(lease, 'wx')
  let active = true
  const close = (): void => {
    if (!active) return
    active = false
    closeSync(lock)
    unlinkSync(lease)
  }
  const counts = { embedding: 0, chat: 0 }
  const log = (event: object): void => { appendFileSync(journal, `${JSON.stringify(event)}\n`, { encoding: 'utf8', flush: true }) }
  try {
    closeSync(openSync(journal, 'a'))
    for (const line of readFileSync(journal, 'utf8').split('\n').filter(Boolean)) {
      const event: unknown = JSON.parse(line)
      if (event === null || typeof event !== 'object' || !('event' in event) || !('kind' in event) || !('attempt' in event)
        || (event.kind !== 'embedding' && event.kind !== 'chat')) throw new Error('Invalid Bailian budget journal')
      if (event.event === 'attempt') {
        counts[event.kind] += 1
        if (event.attempt !== counts[event.kind] || counts[event.kind] > LIMIT[event.kind]) throw new Error('Invalid Bailian attempt sequence')
      } else if (event.event !== 'response' && event.event !== 'transport-error') {
        throw new Error('Invalid Bailian budget event')
      }
    }
  } catch (error) {
    close()
    throw error
  }
  return {
    close,
    counts: () => ({ ...counts }),
    async fetch(input, init) {
      if (!active) throw new Error('Bailian budget gate is closed')
      const url = new URL(input instanceof Request ? input.url : input)
      if (bailianAcceptanceLoopback(url)) return transport(input, { ...init, redirect: 'manual' })
      const kind = url.href === EMBEDDING ? 'embedding' : url.href === CHAT ? 'chat' : undefined
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
      if (kind === undefined || method.toUpperCase() !== 'POST') throw new Error('Bailian acceptance blocked an unapproved destination')
      if (typeof init?.body !== 'string') throw new Error('Bailian acceptance requires a JSON request body')
      const body: unknown = JSON.parse(init.body)
      if (body === null || typeof body !== 'object' || !('model' in body) || body.model !== MODEL[kind]) {
        throw new Error('Bailian acceptance blocked an unapproved model')
      }
      const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
      signal?.throwIfAborted()
      if (counts[kind] >= LIMIT[kind]) throw new Error(`Bailian ${kind} request budget exhausted`)
      const attempt = counts[kind] + 1
      log({ event: 'attempt', kind, attempt })
      counts[kind] = attempt
      let response: Response
      try {
        response = await transport(input, { ...init, redirect: 'error' })
      } catch (_error) {
        log({ event: 'transport-error', kind, attempt })
        throw new Error(`Bailian ${kind} transport failed`)
      }
      log({ event: 'response', kind, attempt, status: response.status })
      if (response.ok) return response
      await response.body?.cancel()
      // Provider errors can contain credential excerpts or request data.
      return new Response(JSON.stringify({ error: { message: `Bailian returned HTTP ${response.status}` } }), {
        status: response.status, headers: { 'content-type': 'application/json' },
      })
    },
  }
}
