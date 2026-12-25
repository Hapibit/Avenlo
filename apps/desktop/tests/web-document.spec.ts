import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authenticateWebHost, forwardWebRequest, serveWebDocument } from '../src/web-document.ts'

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
  const policy = response.headers.get('content-security-policy')
  expect(policy).toContain("object-src 'none'")
  // Cordis evaluates loader configuration in the application document during startup.
  expect(policy?.split('; ').find(directive => directive.startsWith('script-src ')))
    .toBe("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
  expect(policy).toContain("connect-src 'self' ws: wss:")
  const frameSrc = policy?.split('; ').find(directive => directive.startsWith('frame-src '))
  expect(frameSrc).toBe("frame-src 'self' blob: data: about:")
  expect(frameSrc).not.toContain('https:')
  expect(frameSrc).not.toContain('http:')
  const html = await response.text()
  expect(html.indexOf('Promise.withResolvers()')).toBeLessThan(html.indexOf('assets/entry.js'))
  expect(await (await serveWebDocument(new Request('dsh-app://app/assets/entry.js'), root)).text()).toContain('entryLoaded')
  expect(fetch).not.toHaveBeenCalled()
  expect((await serveWebDocument(new Request('dsh-app://app/%2e%2e%2fprivate'), root)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://app/missing.js'), root)).status).toBe(404)
})

it('requires the Host authentication exchange and retains only its cookie value', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 303, headers: { 'set-cookie': 'session=owned; HttpOnly; SameSite=Strict' } }))
    .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  expect(await authenticateWebHost('http://127.0.0.1:1234/?token=owned')).toBe('session=owned')
  await expect(authenticateWebHost('http://127.0.0.1:1234/')).rejects.toThrow('authentication failed')
})

it('forwards upload bytes and cancellation with Host credentials while keeping the response streaming', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
  const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-encoding': 'gzip', 'set-cookie': 'private' } }))
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/upload?name=file', {
    method: 'POST', body: 'upload bytes', headers: { origin: 'dsh-app://app', cookie: 'untrusted' },
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/?token=secret', 'session=owned')
  const [target, init] = fetch.mock.calls[0] as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:1234/api/upload?name=file')
  expect(new Headers(init.headers).get('cookie')).toBe('session=owned')
  expect(new Headers(init.headers).get('origin')).toBeNull()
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

it('can omit inline boot injection for strict script-src self documents such as pet.html', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-pet-web-'))
  roots.push(root)
  await writeFile(join(root, 'index.html'), '<html><head><title>Pet</title></head><body><script src="pet.js"></script></body></html>')

  const noBoot = await serveWebDocument(new Request('dsh-app://pet/index.html'), root, { injectBootReady: false })
  const noBootHtml = await noBoot.text()
  expect(noBootHtml).not.toContain('Promise.withResolvers')
  expect(noBootHtml).not.toContain('<script>')

  const withBoot = await serveWebDocument(new Request('dsh-app://app/index.html'), root)
  expect(await withBoot.text()).toContain('Promise.withResolvers')
})

it('serves .mp3 assets with audio/mpeg, Accept-Ranges, Content-Length, and single-interval 206/416 Range responses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-mp3-'))
  roots.push(root)
  const audioBytes = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
  await writeFile(join(root, 'tap-1.mp3'), audioBytes)

  const full = await serveWebDocument(new Request('dsh-app://pet/tap-1.mp3'), root)
  expect(full.status).toBe(200)
  expect(full.headers.get('content-type')).toBe('audio/mpeg')
  expect(full.headers.get('accept-ranges')).toBe('bytes')
  expect(full.headers.get('content-length')).toBe(String(audioBytes.byteLength))
  expect(new Uint8Array(await full.arrayBuffer())).toEqual(audioBytes)

  const closedRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=2-5' } }),
    root,
  )
  expect(closedRange.status).toBe(206)
  expect(closedRange.headers.get('content-type')).toBe('audio/mpeg')
  expect(closedRange.headers.get('accept-ranges')).toBe('bytes')
  expect(closedRange.headers.get('content-range')).toBe('bytes 2-5/10')
  expect(closedRange.headers.get('content-length')).toBe('4')
  expect(new Uint8Array(await closedRange.arrayBuffer())).toEqual(audioBytes.slice(2, 6))

  const openRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=7-' } }),
    root,
  )
  expect(openRange.status).toBe(206)
  expect(openRange.headers.get('content-range')).toBe('bytes 7-9/10')
  expect(openRange.headers.get('content-length')).toBe('3')
  expect(new Uint8Array(await openRange.arrayBuffer())).toEqual(audioBytes.slice(7))

  const suffixRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=-3' } }),
    root,
  )
  expect(suffixRange.status).toBe(206)
  expect(suffixRange.headers.get('content-range')).toBe('bytes 7-9/10')
  expect(new Uint8Array(await suffixRange.arrayBuffer())).toEqual(audioBytes.slice(7))

  const headRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { method: 'HEAD', headers: { range: 'bytes=0-3' } }),
    root,
  )
  expect(headRange.status).toBe(206)
  expect(headRange.headers.get('content-range')).toBe('bytes 0-3/10')
  expect(headRange.headers.get('content-length')).toBe('4')
  expect((await headRange.arrayBuffer()).byteLength).toBe(0)

  const clampedRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=8-99' } }),
    root,
  )
  expect(clampedRange.status).toBe(206)
  expect(clampedRange.headers.get('content-range')).toBe('bytes 8-9/10')
  expect(new Uint8Array(await clampedRange.arrayBuffer())).toEqual(audioBytes.slice(8))

  const outOfBounds = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=10-12' } }),
    root,
  )
  expect(outOfBounds.status).toBe(416)
  expect(outOfBounds.headers.get('content-range')).toBe('bytes */10')

  const reversedRange = await serveWebDocument(
    new Request('dsh-app://pet/tap-1.mp3', { headers: { range: 'bytes=6-3' } }),
    root,
  )
  expect(reversedRange.status).toBe(416)
  expect(reversedRange.headers.get('content-range')).toBe('bytes */10')
})

it('blocks symlink escapes, maps filesystem errors to HTTP responses, and sandboxes .svg documents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-sec-'))
  const outside = await mkdtemp(join(tmpdir(), 'desktop-web-outside-'))
  roots.push(root, outside)
  await mkdir(join(root, 'subdir'))
  await writeFile(join(root, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  await writeFile(join(outside, 'secret.txt'), 'secret')

  const svg = await serveWebDocument(new Request('dsh-app://app/icon.svg'), root)
  expect(svg.status).toBe(200)
  expect(svg.headers.get('content-type')).toBe('image/svg+xml')
  expect(svg.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

  expect((await serveWebDocument(new Request('dsh-app://app/subdir'), root)).status).toBe(404)
  expect((await serveWebDocument(new Request('dsh-app://app/%00'), root)).status).toBe(400)
  expect([400, 404]).toContain((await serveWebDocument(new Request(`dsh-app://app/${'a'.repeat(5000)}`), root)).status)

  let linked = false
  try {
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {
    // Non-elevated environments without symlink/junction permission skip symlink check.
  }
  if (linked) {
    expect((await serveWebDocument(new Request('dsh-app://app/escape/secret.txt'), root)).status).toBe(403)
  }
})
