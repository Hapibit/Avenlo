import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSkydiveHttpBackend,
  validateSkydiveEndpointUrl,
} from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

interface JsonRpcRequestEnvelope {
  readonly id: string
  readonly method: string
  readonly params: Record<string, unknown>
}

function readJsonBody(req: IncomingMessage): Promise<JsonRpcRequestEnvelope> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          readonly id: string
          readonly method: string
          readonly params: Record<string, unknown>
        })
      } catch (err: unknown) {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
    req.on('error', reject)
  })
}

describe('Skydive / Freefall / OpenSky Loopback HTTP Bridge', () => {
  it('blocks SSRF / non-loopback / credential-bearing / non-HTTP URLs while allowing 127.0.0.1, localhost, and ::1', () => {
    for (const badUrl of [
      '',
      'http://example.com:8080/rpc',
      'http://169.254.169.254/latest/meta-data',
      'http://192.168.1.50:9000/rpc',
      'http://0.0.0.0:9000/rpc',
      'http://user:secret@127.0.0.1:9000/rpc',
      'file:///etc/passwd',
      'ws://127.0.0.1:9000/rpc',
    ]) {
      expect(() => validateSkydiveEndpointUrl(badUrl)).toThrow(/INVALID_TARGET|仅允许本机回环|不允许嵌入凭据|仅支持|不能为空/)
      expect(() => createSkydiveHttpBackend({ endpointUrl: badUrl })).toThrow()
    }

    for (const goodUrl of [
      'http://127.0.0.1:9123/rpc',
      'http://localhost:9123/rpc',
      'http://[::1]:9123/rpc',
      'https://localhost:9443/rpc',
    ]) {
      expect(validateSkydiveEndpointUrl(goodUrl).hostname.length).toBeGreaterThan(0)
    }
  })

  it('bridges listWindows, inspectScreen, performAction, sampleRoiGrayscale, AbortSignal, and timeout over local loopback HTTP', async () => {
    let simulateSlowMs = 0
    let returnRpcError = false
    let receivedAuth = ''
    const rpcCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        receivedAuth = req.headers.authorization ?? ''
        const body = await readJsonBody(req)
        rpcCalls.push({ method: body.method, params: body.params })

        if (simulateSlowMs > 0) {
          await new Promise(resolveDelay => setTimeout(resolveDelay, simulateSlowMs))
        }
        if (returnRpcError) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'driver busy' } }))
          return
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        if (body.method === 'observation.listWindows') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              windows: [{ id: 101, processName: 'Code', title: 'Avenlo', windowId: '1001', isForeground: true }],
            },
          }))
          return
        }
        if (body.method === 'observation.inspectScreen') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              target: 'Code',
              screenshotWidth: 100,
              screenshotHeight: 50,
              screenshotBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
            },
          }))
          return
        }
        if (body.method === 'observation.performAction') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { performed: 'click', fastMouse: true, elapsedMs: 0.42 },
          }))
          return
        }
        if (body.method === 'observation.sampleRoiGrayscale') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              roiBounds: { left: 100, top: 100, width: 128, height: 128 },
              captureMs: 0.31,
              fallbackUsed: false,
              lumaBase64: Buffer.from(new Uint8Array(128 * 128).fill(77)).toString('base64'),
            },
          }))
          return
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }))
      })()
    })

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => { resolveListen() })
    })
    cleanups.push(() => new Promise<void>((resolveClose) => {
      server.close(() => { resolveClose() })
    }))

    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('Expected IPv4 address from local test server')
    }
    const backend = createSkydiveHttpBackend({
      endpointUrl: `http://127.0.0.1:${String(address.port)}/jsonrpc`,
      apiKey: 'local-test-token',
      timeoutMs: 150,
      preferFastMouse: true,
    })
    cleanups.push(async () => { backend.dispose?.() })

    const sig = new AbortController().signal
    const windows = await backend.listWindows(sig)
    expect(windows).toEqual([{ id: 101, processName: 'Code', title: 'Avenlo', windowId: '1001', isForeground: true }])
    expect(receivedAuth).toBe('Bearer local-test-token')

    const screen = await backend.inspectScreen({ target: 'Code', includeScreenshot: true }, sig)
    expect(screen.screenshotWidth).toBe(100)
    expect(screen.screenshotPng).toEqual(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))

    const receipt = await backend.performAction!({ kind: 'click', target: 'Code', x: 200, y: 150, button: 'left' }, sig)
    expect(receipt).toEqual({ performed: 'click', fastMouse: true, elapsedMs: 0.42 })
    expect(rpcCalls.at(-1)?.params.preferFastMouse).toBe(true)

    const roi = await backend.sampleRoiGrayscale!(164, 164, 64, sig)
    expect(roi?.roiBounds).toEqual({ left: 100, top: 100, width: 128, height: 128 })
    expect(roi?.luma.byteLength).toBe(128 * 128)
    expect(roi?.luma[0]).toBe(77)

    // Propagates JSON-RPC errors cleanly.
    returnRpcError = true
    await expect(backend.listWindows(sig)).rejects.toMatchObject({ code: 'BACKEND_FAILED' })
    returnRpcError = false

    // Propagates caller AbortSignal immediately.
    simulateSlowMs = 400
    const abortCtrl = new AbortController()
    const pending = backend.listWindows(abortCtrl.signal)
    setTimeout(() => { abortCtrl.abort(new Error('cancelled by test')) }, 15)
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })

    // Triggers bounded timeoutMs on unresponsive daemon.
    await expect(backend.listWindows(new AbortController().signal)).rejects.toMatchObject({ code: 'BACKEND_FAILED' })

    // Always enforces redirect: 'error' on fetchFn to block HTTP redirect SSRF to non-loopback targets.
    const observedInits: Array<RequestInit | undefined> = []
    const guardedBackend = createSkydiveHttpBackend(
      { endpointUrl: 'http://127.0.0.1:49152/jsonrpc', timeoutMs: 200 },
      {
        fetchImpl: async (_input, init) => {
          observedInits.push(init)
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 'skydive-1', result: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      },
    )
    cleanups.push(async () => { guardedBackend.dispose?.() })
    await guardedBackend.listWindows(new AbortController().signal)
    expect(observedInits[0]?.redirect).toBe('error')
  })
})
