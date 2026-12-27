import { afterEach, expect, it, vi } from 'vitest'
import * as fsPromises from 'node:fs/promises'
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forwardWebRequest, removeLegacyHostCookies, serveWebDocument } from '../src/web-document.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, open: vi.fn(original.open) }
})

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serves the Web entry and assets without starting or contacting a Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-'))
  roots.push(root)
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'index.html'), '<html><head></head><body><script src="assets/entry.js"></script></body></html>')
  await writeFile(join(root, 'assets/entry.js'), 'globalThis.entryLoaded = true')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await serveWebDocument(new Request('dsh-app://app/'), root)
  const html = await response.text()
  expect(html.indexOf('Promise.withResolvers()')).toBeLessThan(html.indexOf('assets/entry.js'))
  expect(await (await serveWebDocument(new Request('dsh-app://app/assets/entry.js'), root)).text()).toContain('entryLoaded')
  expect(fetch).not.toHaveBeenCalled()
  expect((await serveWebDocument(new Request('dsh-app://app/%2e%2e%2fprivate'), root)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://app/missing.js'), root)).status).toBe(404)
})

it('forwards upload bytes and cancellation with Host credentials while keeping the response streaming', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
  const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-encoding': 'gzip', 'set-cookie': 'private' } }))
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/upload?name=file', {
    method: 'POST', body: 'upload bytes',
    headers: { origin: 'dsh-app://app', cookie: 'untrusted', host: 'untrusted', 'sec-fetch-site': 'cross-site', accept: 'text/plain' },
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'dsh-desktop-session=owned')
  const [target, init] = fetch.mock.calls[0] as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:1234/api/upload?name=file')
  expect(new Headers(init.headers).get('cookie')).toBe('dsh-desktop-session=owned')
  for (const name of ['origin', 'host', 'sec-fetch-site']) expect(new Headers(init.headers).get(name)).toBeNull()
  expect(new Headers(init.headers).get('accept')).toBe('text/plain')
  expect(request.headers.get('cookie')).toBe('untrusted')
  expect(init.signal).toBe(request.signal)
  expect(init.body).toBe(request.body)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(response.headers.get('content-encoding')).toBeNull()
  expect(await response.text()).toBe('stream')
})

it('drops connection-level headers the Host wrote for its own transport', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('body', { headers: {
    'transfer-encoding': 'chunked', connection: 'keep-alive', 'keep-alive': 'timeout=5', trailer: 'x', te: 'trailers',
    'content-type': 'text/plain', 'cache-control': 'no-cache', etag: '"1"',
  } }))
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(new Request('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'session=owned')
  for (const name of ['transfer-encoding', 'connection', 'keep-alive', 'trailer', 'te']) expect(response.headers.get(name)).toBeNull()
  expect(response.headers.get('content-type')).toBe('text/plain')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  expect(response.headers.get('etag')).toBe('"1"')
})

it('replaces the immutable cache header of plugin bundles with no-store and leaves other routes alone', async () => {
  const immutable = 'public, max-age=31536000, immutable'
  const fetch = vi.fn().mockImplementation(async () => new Response('js', { headers: { 'cache-control': immutable } }))
  vi.stubGlobal('fetch', fetch)
  const bundle = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c')
  expect(bundle.headers.get('cache-control')).toBe('no-store')
  const chunk = await forwardWebRequest(new Request('dsh-app://app/plugins/a/client.x.js?rev=1'), 'http://127.0.0.1:1234/', 'c')
  expect(chunk.headers.get('cache-control')).toBe('no-store')
  const asset = await forwardWebRequest(new Request('dsh-app://app/api/plugins/list'), 'http://127.0.0.1:1234/', 'c')
  expect(asset.headers.get('cache-control')).toBe(immutable)
})

it('refuses another page origin without forwarding its request', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(new Request('dsh-app://app/api/read', { headers: { origin: 'https://other.example' } }), 'http://127.0.0.1:1234/', 'session=owned')
  expect(response.status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it('removes only legacy Host authentication cookies for the Host hostname', async () => {
  const removed: [string, string][] = []
  const cookies = {
    get: vi.fn(async () => [{ name: 'dsh-auth-old' }, { name: 'other-app' }, { name: 'dsh-auth-older' }]),
    remove: vi.fn(async (url: string, name: string) => { removed.push([url, name]) }),
  }
  await removeLegacyHostCookies(cookies, 'http://127.0.0.1:1234/?token=secret')
  expect(cookies.get).toHaveBeenCalledExactlyOnceWith({ url: 'http://127.0.0.1:1234' })
  expect(removed).toEqual([['http://127.0.0.1:1234', 'dsh-auth-old'], ['http://127.0.0.1:1234', 'dsh-auth-older']])
})

it('applies CSP, supports injectBootReady: false, Range 206/416, .mp3/.wav MIME, SVG sandbox, and realpath containment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-harden-'))
  const outside = await mkdtemp(join(tmpdir(), 'desktop-web-outside-'))
  roots.push(root, outside)
  await writeFile(join(root, 'index.html'), '<html><head><title>Pet</title></head><body><script src="pet.js"></script></body></html>')
  await writeFile(join(root, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const audioBytes = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
  await writeFile(join(root, 'tap-1.mp3'), audioBytes)
  await writeFile(join(root, 'click.wav'), audioBytes)
  await writeFile(join(outside, 'secret.txt'), 'secret')

  const noBoot = await serveWebDocument(new Request('dsh-app://pet/index.html'), root, { injectBootReady: false })
  expect(noBoot.headers.get('content-security-policy')).toContain("object-src 'none'")
  expect(await noBoot.text()).not.toContain('Promise.withResolvers')

  const svg = await serveWebDocument(new Request('dsh-app://app/icon.svg'), root)
  expect(svg.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

  const wav = await serveWebDocument(new Request('dsh-app://pet/click.wav'), root)
  expect(wav.headers.get('content-type')).toBe('audio/wav')

  const partial = await serveWebDocument(new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=2-5' } }), root)
  expect(partial.status).toBe(206)
  expect(partial.headers.get('content-type')).toBe('audio/mpeg')
  expect(partial.headers.get('content-range')).toBe('bytes 2-5/10')
  expect(new Uint8Array(await partial.arrayBuffer())).toEqual(audioBytes.slice(2, 6))

  const invalid = await serveWebDocument(new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=10-12' } }), root)
  expect(invalid.status).toBe(416)
  expect(invalid.headers.get('content-range')).toBe('bytes */10')

  let linked = true
  try {
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    linked = false
  }
  if (linked) {
    expect((await serveWebDocument(new Request('dsh-app://app/escape/secret.txt'), root)).status).toBe(403)
  }
})

it('serves HEAD, mid-file/suffix/single-byte 206 Range, 416, directory 404, symlink escape on cached root, and boot-injected HTML parity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-range-'))
  const outside = await mkdtemp(join(tmpdir(), 'desktop-web-escape-'))
  roots.push(root, outside)
  await mkdir(join(root, 'nested'))
  const htmlSource = '<html><head><title>App</title></head><body>ok</body></html>'
  await writeFile(join(root, 'index.html'), htmlSource)
  const payload = Uint8Array.from({ length: 256 }, (_, i) => i)
  await writeFile(join(root, 'payload.bin'), payload)
  await writeFile(join(outside, 'secret.bin'), 'top-secret')

  const headFull = await serveWebDocument(new Request('dsh-app://app/payload.bin', { method: 'HEAD' }), root)
  expect(headFull.status).toBe(200)
  expect(headFull.headers.get('accept-ranges')).toBe('bytes')
  expect(headFull.headers.get('content-length')).toBe('256')
  expect((await headFull.arrayBuffer()).byteLength).toBe(0)

  const headRange = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { method: 'HEAD', headers: { range: 'bytes=10-29' } }),
    root,
  )
  expect(headRange.status).toBe(206)
  expect(headRange.headers.get('content-length')).toBe('20')
  expect(headRange.headers.get('content-range')).toBe('bytes 10-29/256')
  expect((await headRange.arrayBuffer()).byteLength).toBe(0)

  const midRange = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { headers: { range: 'bytes=64-127' } }),
    root,
  )
  expect(midRange.status).toBe(206)
  expect(midRange.headers.get('content-length')).toBe('64')
  expect(midRange.headers.get('content-range')).toBe('bytes 64-127/256')
  expect(new Uint8Array(await midRange.arrayBuffer())).toEqual(payload.slice(64, 128))

  const suffixRange = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { headers: { range: 'bytes=-16' } }),
    root,
  )
  expect(suffixRange.status).toBe(206)
  expect(suffixRange.headers.get('content-length')).toBe('16')
  expect(suffixRange.headers.get('content-range')).toBe('bytes 240-255/256')
  expect(new Uint8Array(await suffixRange.arrayBuffer())).toEqual(payload.slice(240))

  const singleByte = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { headers: { range: 'bytes=0-0' } }),
    root,
  )
  expect(singleByte.status).toBe(206)
  expect(singleByte.headers.get('content-length')).toBe('1')
  expect(singleByte.headers.get('content-range')).toBe('bytes 0-0/256')
  expect(new Uint8Array(await singleByte.arrayBuffer())).toEqual(Uint8Array.from([0]))

  const unsatisfiable = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { headers: { range: 'bytes=256-300' } }),
    root,
  )
  expect(unsatisfiable.status).toBe(416)
  expect(unsatisfiable.headers.get('content-range')).toBe('bytes */256')
  expect(unsatisfiable.headers.get('content-length')).toBe('0')

  const multiRange = await serveWebDocument(
    new Request('dsh-app://app/payload.bin', { headers: { range: 'bytes=0-1, 4-5' } }),
    root,
  )
  expect(multiRange.status).toBe(200)
  expect(new Uint8Array(await multiRange.arrayBuffer())).toEqual(payload)

  expect((await serveWebDocument(new Request('dsh-app://app/nested'), root)).status).toBe(404)
  expect((await serveWebDocument(new Request('dsh-app://app/payload.bin', { method: 'POST' }), root)).status).toBe(405)

  const injectedGet = await serveWebDocument(new Request('dsh-app://app/'), root)
  const injectedText = await injectedGet.text()
  const injectedLen = Buffer.byteLength(injectedText, 'utf8')
  expect(injectedGet.status).toBe(200)
  expect(injectedGet.headers.get('content-length')).toBe(String(injectedLen))
  expect(injectedText).toContain('globalThis.__DSH_BOOT_READY__ = Promise.withResolvers()')

  const injectedHead = await serveWebDocument(new Request('dsh-app://app/index.html', { method: 'HEAD' }), root)
  expect(injectedHead.status).toBe(200)
  expect(injectedHead.headers.get('content-length')).toBe(String(injectedLen))
  expect((await injectedHead.arrayBuffer()).byteLength).toBe(0)

  const injectedRange = await serveWebDocument(
    new Request('dsh-app://app/index.html', { headers: { range: 'bytes=0-11' } }),
    root,
  )
  expect(injectedRange.status).toBe(206)
  expect(injectedRange.headers.get('content-range')).toBe(`bytes 0-11/${String(injectedLen)}`)
  expect(await injectedRange.text()).toBe('<html><head>')

  let linked = true
  try {
    await symlink(outside, join(root, 'late-escape'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    linked = false
  }
  if (linked) {
    expect((await serveWebDocument(new Request('dsh-app://app/late-escape/secret.bin'), root)).status).toBe(403)
  }
})

it('blocks symlink escapes across directory symlink rotation without stale realpath caching', async () => {
  const base = await mkdtemp(join(tmpdir(), 'desktop-web-rotate-'))
  roots.push(base)
  const v1 = join(base, 'v1')
  const v2 = join(base, 'v2')
  const app = join(base, 'app')
  await mkdir(v1)
  await mkdir(v2)
  await writeFile(join(v1, 'ok.txt'), 'from-v1')
  await writeFile(join(v1, 'secret.txt'), 'v1-secret')
  await writeFile(join(v2, 'ok.txt'), 'from-v2')

  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(v1, app, dirLinkType)

  const initial = await serveWebDocument(new Request('dsh-app://app/ok.txt'), app)
  expect(initial.status).toBe(200)
  expect(await initial.text()).toBe('from-v1')

  await rm(app, { recursive: true, force: true })
  await symlink(v2, app, dirLinkType)
  await symlink(v1, join(v2, 'leak-dir'), dirLinkType)

  const escapedViaDir = await serveWebDocument(new Request('dsh-app://app/leak-dir/secret.txt'), app)
  expect(escapedViaDir.status).toBe(403)

  let fileLinked = true
  try {
    await symlink(join(v1, 'secret.txt'), join(v2, 'leak.txt'), 'file')
  } catch {
    fileLinked = false
  }
  if (fileLinked) {
    const escapedViaFile = await serveWebDocument(new Request('dsh-app://app/leak.txt'), app)
    expect(escapedViaFile.status).toBe(403)
  }

  const rotated = await serveWebDocument(new Request('dsh-app://app/ok.txt'), app)
  expect(rotated.status).toBe(200)
  expect(await rotated.text()).toBe('from-v2')
})

it('returns RFC 9110 416 when a file is truncated below Range start between stat and read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-trunc-'))
  roots.push(root)
  const filePath = join(root, 'shrinking.bin')
  await writeFile(filePath, Uint8Array.from({ length: 128 }, (_, i) => i))

  const realOpen = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).open
  vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
    const fh = await realOpen(...args)
    const realRead = fh.read.bind(fh)
    vi.spyOn(fh, 'read').mockImplementationOnce(async (...readArgs) => {
      await truncate(filePath, 16)
      return await (realRead as (...params: unknown[]) => ReturnType<typeof fh.read>)(...readArgs)
    })
    return fh
  })

  const response = await serveWebDocument(
    new Request('dsh-app://app/shrinking.bin', { headers: { range: 'bytes=64-95' } }),
    root,
  )
  expect(response.status).toBe(416)
  expect(response.headers.get('content-length')).toBe('0')
  expect(response.headers.get('content-range')).toBe('bytes */16')
  expect((await response.arrayBuffer()).byteLength).toBe(0)
})
