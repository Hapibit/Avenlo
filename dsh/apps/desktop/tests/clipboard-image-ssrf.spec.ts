/** SSRF and Content-Type hardening tests for desktop clipboard image reads. */
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installFileActions, requestPinnedImage } from '../src/file-actions.ts'
import type { PinnedImageAddress, PinnedImageResponse, PinnedImageTransport } from '../src/file-actions.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'

const electron = vi.hoisted(() => ({
  app: { getPath: vi.fn(() => 'C:\\tmp') },
  ipcMain: { handle: vi.fn() },
  session: { defaultSession: { on: vi.fn() } },
}))
vi.mock('electron', () => electron)

const netMocks = vi.hoisted(() => ({
  httpRequest: vi.fn<(...args: unknown[]) => unknown>(),
  httpsRequest: vi.fn<(...args: unknown[]) => unknown>(),
  interceptHttp: false,
  interceptHttps: false,
}))
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    request: (...args: unknown[]) => netMocks.interceptHttp
      ? netMocks.httpRequest(...args)
      : (actual.request as (...a: unknown[]) => unknown)(...args),
  }
})
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>()
  return {
    ...actual,
    request: (...args: unknown[]) => netMocks.interceptHttps
      ? netMocks.httpsRequest(...args)
      : (actual.request as (...a: unknown[]) => unknown)(...args),
  }
})

const owners: EventEmitter[] = []

afterEach(() => {
  for (const owner of owners.splice(0)) owner.emit('closed')
  netMocks.interceptHttp = false
  netMocks.interceptHttps = false
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

type LookupFn = (hostname: string, options: { all: true }) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>

function makeResponse(status: number, headers: Record<string, string>, body = new Uint8Array()): PinnedImageResponse {
  const normalized = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  return {
    status,
    header: name => normalized.get(name.toLowerCase()),
    cancel: vi.fn(),
    readBody: async (maxBytes: number) => {
      if (body.byteLength > maxBytes) throw new Error('Original image exceeds the download limit')
      return body
    },
  }
}

function setup(lookup: LookupFn, options?: { hostUrl?: () => string | undefined; transport?: PinnedImageTransport }) {
  const owner = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { downloadURL: vi.fn<(url: string) => void>() }),
    isDestroyed: () => false,
  })
  owners.push(owner)
  installFileActions(() => owner as never, options?.hostUrl, lookup, options?.transport ? { transport: options.transport } : undefined)
  const event = {} as IpcMainInvokeEvent
  const invoke = async (url: unknown): Promise<unknown> => {
    const handler = electron.ipcMain.handle.mock.calls.find(([channel]) => channel === DESKTOP_IPC.clipboardImageRead)?.[1] as
      (ev: IpcMainInvokeEvent, value: unknown) => Promise<unknown>
    return handler(event, url)
  }
  return { invoke, owner }
}

const publicLookup: LookupFn = async () => [{ address: '93.184.216.34', family: 4 }]

describe('clipboardImageRead SSRF and Content-Type hardening', () => {
  it.each([
    'http://127.0.0.1/a.png',
    'http://127.0.0.2/a.png',
    'http://localhost/a.png',
    'http://localhost./a.png',
    'http://sub.localhost/a.png',
    'http://[::1]/a.png',
    'http://[::]/a.png',
    'http://0.0.0.0/a.png',
    'http://10.0.0.1/a.png',
    'http://172.16.0.1/a.png',
    'http://172.31.255.254/a.png',
    'http://192.168.1.1/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fe80::1]/a.png',
    'http://100.64.0.1/a.png',
    'http://100.127.255.254/a.png',
    'http://[fc00::1]/a.png',
    'http://[fd12:3456::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://[::ffff:10.0.0.1]/a.png',
    'http://[::ffff:172.16.0.5]/a.png',
    'http://[::ffff:192.168.0.10]/a.png',
    'http://[::ffff:169.254.169.254]/a.png',
    'http://[::ffff:100.64.0.1]/a.png',
    'http://[::127.0.0.1]/a.png',
    'http://[::10.0.0.1]/a.png',
    'http://[::192.168.1.1]/a.png',
    'http://[::169.254.169.254]/a.png',
    'http://[2002:7f00:0001::1]/a.png',
    'http://[2002:a9fe:a9fe::1]/a.png',
    'http://[64:ff9b:1::127.0.0.1]/a.png',
    'http://[fec0::1]/a.png',
    'http://[ff02::1]/a.png',
    'http://198.18.0.1/a.png',
    'http://224.0.0.1/a.png',
    'http://240.0.0.1/a.png',
    'https://user:pass@images.example/a.png',
    'file:///etc/passwd',
    'data:image/png;base64,AA==',
  ])('rejects disallowed initial URL %s before connecting', async (url) => {
    const transport = vi.fn<PinnedImageTransport>(async () => makeResponse(200, { 'content-type': 'image/png' }, new Uint8Array([1])))
    const { invoke } = setup(publicLookup, { transport })
    await expect(invoke(url)).rejects.toThrow('Invalid image URL')
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    '127.0.0.2',
    '0.0.0.0',
    '10.2.3.4',
    '172.20.1.5',
    '192.168.10.20',
    '169.254.169.254',
    '100.64.10.1',
    '::1',
    '::',
    'fc00::5',
    'fdab::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::10.0.0.2',
    '2002:7f00:0001::1',
    '2002:a9fe:a9fe::1',
    '64:ff9b:1::127.0.0.1',
    'fec0::1',
    'ff02::1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
  ])('rejects hostname resolving to private/local IP %s (including mixed records)', async (badIp) => {
    const lookup: LookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: badIp, family: badIp.includes(':') ? 6 : 4 },
    ]
    const transport = vi.fn<PinnedImageTransport>()
    const { invoke } = setup(lookup, { transport })
    await expect(invoke('https://images.example/photo.png')).rejects.toThrow('Invalid image URL')
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([301, 302, 303, 307, 308])('validates DNS and pins each redirect hop status %d', async (status) => {
    const lookup = vi.fn<LookupFn>(async (hostname) => {
      if (hostname === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }]
      return [{ address: '93.184.216.34', family: 4 }]
    })
    const seenPins: Array<{ href: string; pinned: PinnedImageAddress }> = []
    const transport = vi.fn<PinnedImageTransport>(async (url, pinned) => {
      seenPins.push({ href: url.href, pinned })
      return makeResponse(status, { location: 'https://rebind.example/meta' })
    })
    const { invoke } = setup(lookup, { transport })
    await expect(invoke('https://images.example/start.png')).rejects.toThrow('Invalid image URL')
    expect(transport).toHaveBeenCalledOnce()
    expect(seenPins).toEqual([{ href: 'https://images.example/start.png', pinned: { address: '93.184.216.34', family: 4 } }])
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('rejects non-image Content-Type and accepts case-insensitive image/* with parameters', async () => {
    const currentResponse: { value: PinnedImageResponse } = { value: makeResponse(200, {}) }
    const transport = vi.fn<PinnedImageTransport>(async () => currentResponse.value)
    const { invoke } = setup(publicLookup, { transport })
    for (const badType of ['text/html; charset=utf-8', 'application/json', 'text/plain', 'image/', '']) {
      currentResponse.value = makeResponse(
        200,
        badType ? { 'content-type': badType } : {},
        new Uint8Array([1, 2, 3]),
      )
      await expect(invoke('https://images.example/not-image'), badType).rejects.toThrow('Invalid image content type')
    }

    currentResponse.value = makeResponse(
      200,
      { 'content-type': 'IMAGE/PNG; charset=binary' },
      new Uint8Array([137, 80, 78, 71]),
    )
    const ok = await invoke('https://images.example/ok.png') as { bytes: Uint8Array; mediaType: string }
    expect(Array.from(ok.bytes)).toEqual([137, 80, 78, 71])
    expect(ok.mediaType).toBe('IMAGE/PNG; charset=binary')
  })

  it('rejects empty DNS lookup results without initiating a connection', async () => {
    const emptyLookup: LookupFn = async () => []
    netMocks.interceptHttps = true
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { invoke } = setup(emptyLookup)
    await expect(invoke('https://images.example/empty.png')).rejects.toThrow('Invalid image URL')
    expect(netMocks.httpsRequest).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('pins the validated IP once per hop via node:https without calling global fetch', async () => {
    const lookup = vi.fn<LookupFn>(async () => [{ address: '93.184.216.34', family: 4 }])
    const fetchMock = vi.fn(() => { throw new Error('global fetch must not be used') })
    vi.stubGlobal('fetch', fetchMock)

    const resolvedViaAll = vi.fn()
    const resolvedViaSingle = vi.fn()
    netMocks.interceptHttps = true
    netMocks.httpsRequest.mockImplementation((options: unknown, onResponse: unknown) => {
      const reqOptions = options as {
        hostname?: string
        servername?: string
        agent?: unknown
        headers?: Record<string, string>
        lookup?: (
          hostname: string,
          opts: { all?: boolean },
          cb: (err: Error | null, address: unknown, family?: number) => void,
        ) => void
      }
      expect(reqOptions.hostname).toBe('images.example')
      expect(reqOptions.servername).toBe('images.example')
      expect(reqOptions.agent).toBe(false)
      expect(reqOptions.headers?.Host).toBe('images.example')
      expect(reqOptions.lookup).toBeTypeOf('function')
      reqOptions.lookup!('images.example', { all: true }, (err, list) => {
        resolvedViaAll(err, list)
      })
      reqOptions.lookup!('images.example', {}, (err, address, family) => {
        resolvedViaSingle(err, address, family)
      })

      const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          complete: true,
          headers: { 'content-type': 'image/png' },
          destroy: vi.fn(),
          async *[Symbol.asyncIterator]() {
            yield Buffer.from([137, 80, 78, 71])
          },
        })
        ;(onResponse as (response: unknown) => void)(res)
      })
      return req
    })

    const { invoke } = setup(lookup)
    const result = await invoke('https://images.example/pinned.png') as { bytes: Uint8Array; mediaType: string }
    expect(Array.from(result.bytes)).toEqual([137, 80, 78, 71])
    expect(result.mediaType).toBe('image/png')
    expect(lookup).toHaveBeenCalledOnce()
    expect(netMocks.httpsRequest).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(resolvedViaAll).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }])
    expect(resolvedViaSingle).toHaveBeenCalledWith(null, '93.184.216.34', 4)
  })

  it('connects a real HTTP socket strictly to the pinned IP and preserves Host without DNS lookup', async () => {
    let receivedHost = ''
    const server = createServer((req, res) => {
      receivedHost = req.headers.host ?? ''
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(Buffer.from([1, 2, 3, 4]))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const { port } = server.address() as AddressInfo
      const url = new URL(`http://rebind-proof.invalid:${port}/pic.png`)
      const response = await requestPinnedImage(url, { address: '127.0.0.1', family: 4 }, AbortSignal.timeout(5_000))
      expect(response.status).toBe(200)
      expect(response.header('content-type')).toBe('image/png')
      expect(Array.from(await response.readBody(1024))).toEqual([1, 2, 3, 4])
      expect(receivedHost).toBe(`rebind-proof.invalid:${port}`)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
  })
})
