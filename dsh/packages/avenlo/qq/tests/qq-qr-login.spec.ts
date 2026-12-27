import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  normalizeOutboundProxyUrl,
  parseContentRange,
  parseWindowsProxyServer,
  resolveOutboundProxyUrl,
} from '../src/napcat-proxy.ts'
import { allocateClosedEphemeralPort, allocateClosedEphemeralPortPair } from './port-test-helper.ts'
import {
  BILI_AUTH_KV_KEY,
  BiliQrLoginService,
  CompanionSurfLedger,
  createAvenloQqRuntime,
  createQqCompanionUiRemote,
  encodeQrMatrix,
  ensureNapcatTokens,
  fetchBiliVideoDigest,
  hashWebuiToken,
  looksLikeQrPng,
  NapCatInstallError,
  NapCatProvisioner,
  NapCatWebUI,
  normalizeLoopbackWebuiUrl,
  pickReleaseAsset,
  QqCompanionUiService,
  QqConfigStore,
  QqLoginCoordinator,
  QqMemoryAdapter,
  QqStickerVault,
  renderQrSvgDataUrl,
  resolveDownloadUrl,
  runIdleSurfTick,
  validateMirrorBaseUrl,
  validateZipEntryNames,
  type AvenloCoreDbPort,
  type SqlDatabaseLike,
} from '../src/runtime.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeValidInstallZipBuf(minPayloadBytes = 1024 * 1024 + 64, fillByte = 0x2a): Buffer {
  const nameBuf = Buffer.from('NapCat.Shell/payload.bin', 'utf8')
  const dataBuf = Buffer.alloc(minPayloadBytes, fillByte)
  const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(dataBuf.length, 18)
  local.writeUInt32LE(dataBuf.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(local, 30)
  dataBuf.copy(local, 30 + nameBuf.length)
  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(0x0314, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt32LE(dataBuf.length, 20)
  cd.writeUInt32LE(dataBuf.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  nameBuf.copy(cd, 46)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, cd, eocd])
}

function makeMinimalPng(width: number, height: number, totalBytes = 600): Buffer {
  const buf = Buffer.alloc(Math.max(33, totalBytes), 0x42)
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  // IHDR chunk length = 13 + 'IHDR'
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string | string[]> = {}): Response {
  const h = new Headers({ 'content-type': 'application/json' })
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) {
      for (const item of v) h.append(k, item)
    } else {
      h.set(k, v)
    }
  }
  return new Response(JSON.stringify(body), { status, headers: h })
}

function makeFakeChild(pid: number): ChildProcess {
  const ee = new EventEmitter() as ChildProcess
  Object.defineProperty(ee, 'pid', { value: pid, configurable: true })
  Object.defineProperty(ee, 'exitCode', { value: null, writable: true, configurable: true })
  Object.defineProperty(ee, 'stdout', { value: new EventEmitter(), configurable: true })
  Object.defineProperty(ee, 'stderr', { value: new EventEmitter(), configurable: true })
  return ee
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('qr-svg pure-TS ISO/IEC 18004 encoder', () => {
  function assertFinderAt(matrix: readonly (readonly boolean[])[], top: number, left: number): void {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const expected = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        expect(matrix[top + r]?.[left + c]).toBe(expected)
      }
    }
  }

  it('encodes finder patterns, timing strips, dark module, and SVG data URLs across short, NapCat, Bilibili, and UTF-8 payloads', () => {
    const payloads = [
      'https://example.com',
      'https://ssl.ptlogin2.qq.com/jump?ptlang=2052&clientuin=0&clientkey=ABCDEF1234567890&u1=https%3A%2F%2Fqzone.qq.com',
      'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=0123456789abcdef0123456789abcdef&from=main-fe-header',
      '你好世界 Avenlo QQ 扫码测试 ' + 'x'.repeat(200),
    ]

    for (const payload of payloads) {
      const m = encodeQrMatrix(payload)
      const size = m.length
      expect((size - 17) % 4).toBe(0)
      expect(m.every(row => row.length === size)).toBe(true)

      // 3 finder patterns (7x7)
      assertFinderAt(m, 0, 0)
      assertFinderAt(m, 0, size - 7)
      assertFinderAt(m, size - 7, 0)

      // White separators next to top-left finder
      for (let i = 0; i < 8; i += 1) {
        expect(m[7]?.[i]).toBe(false)
        expect(m[i]?.[7]).toBe(false)
      }

      // Timing strips along row 6 and col 6
      for (let i = 8; i < size - 8; i += 1) {
        expect(m[6]?.[i]).toBe(i % 2 === 0)
        expect(m[i]?.[6]).toBe(i % 2 === 0)
      }

      // Always-dark module at (size - 8, 8)
      expect(m[size - 8]?.[8]).toBe(true)

      // Deterministic SVG data URL
      const svgA = renderQrSvgDataUrl(payload, { margin: 4, moduleSize: 5 })
      const svgB = renderQrSvgDataUrl(payload, { margin: 4, moduleSize: 5 })
      expect(svgA).toBe(svgB)
      expect(svgA.startsWith('data:image/svg+xml;base64,')).toBe(true)
      const decoded = Buffer.from(svgA.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
      expect(decoded).toContain('fill="#ffffff"')
      expect(decoded).toContain('fill="#111111"')
      expect(decoded).toContain('shape-rendering="crispEdges"')
      expect(decoded).toContain(`viewBox="0 0 ${size + 8} ${size + 8}"`)
    }

    expect(() => encodeQrMatrix('a'.repeat(300))).toThrow(RangeError)
  })
})

describe('napcat-webui loopback client', () => {
  it('enforces loopback-only URLs and rejects remote/SSRF targets', () => {
    expect(normalizeLoopbackWebuiUrl('')).toBe('http://127.0.0.1:6099')
    expect(normalizeLoopbackWebuiUrl('0.0.0.0:6099/webui?token=abc')).toBe('http://127.0.0.1:6099')
    expect(normalizeLoopbackWebuiUrl('http://[::]:6100')).toBe('http://127.0.0.1:6100')
    expect(normalizeLoopbackWebuiUrl('http://localhost:6099/webui')).toBe('http://localhost:6099')
    expect(normalizeLoopbackWebuiUrl('http://[::1]:6099')).toBe('http://[::1]:6099')

    expect(() => normalizeLoopbackWebuiUrl('http://192.168.1.50:6099')).toThrow(/回环地址/)
    expect(() => normalizeLoopbackWebuiUrl('https://evil.example.com:6099')).toThrow(/回环地址/)
    expect(() => normalizeLoopbackWebuiUrl('http://user:pass@127.0.0.1:6099')).toThrow(/用户名或密码/)
    expect(hashWebuiToken('my-secret')).toBe(createHash('sha256').update('my-secret.napcat').digest('hex'))
  })

  it('caches and deduplicates concurrent login, retries once on auth expiry, rejects 2FA, and supports quickList fallback', async () => {
    let now = 1_000_000
    let loginCalls = 0
    let statusCalls = 0
    let savedOb11Body = ''
    let force2FA = false

    const fetchImpl: typeof fetch = async (input, init) => {
      expect(init?.redirect).toBe('error')
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      const path = new URL(url).pathname
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      if (path === '/api/auth/login') {
        loginCalls += 1
        expect(body.hash).toBe(hashWebuiToken('tok-12345678'))
        await new Promise(r => setTimeout(r, 10))
        if (force2FA) return jsonResponse({ code: 0, message: 'success', data: { require2FA: true } })
        return jsonResponse({ code: 0, message: 'success', data: { Credential: `cred-${loginCalls}` } })
      }
      if (path === '/api/QQLogin/GetQQLoginQrcode') {
        return jsonResponse({ code: 0, message: 'success', data: { qrcode: 'https://ssl.ptlogin2.qq.com/qr1' } })
      }
      if (path === '/api/QQLogin/CheckLoginStatus') {
        statusCalls += 1
        if (statusCalls === 1) return jsonResponse({ code: -1, message: 'Unauthorized', data: null })
        return jsonResponse({ code: 0, message: 'success', data: { isLogin: false, loginPhase: 'qrcode_scanned', qrcodeurl: 'https://ssl.ptlogin2.qq.com/qr1' } })
      }
      if (path === '/api/QQLogin/GetQuickLoginListNew') {
        return jsonResponse({ code: -1, message: 'Not Supported', data: null })
      }
      if (path === '/api/QQLogin/GetQuickLoginList') {
        return jsonResponse({ code: 0, message: 'success', data: ['100012345', '200054321'] })
      }
      if (path === '/api/QQLogin/SetQuickLogin') {
        return jsonResponse({ code: 0, message: 'success', data: { ok: true, uin: body.uin } })
      }
      if (path === '/api/OB11Config/GetConfig') {
        return jsonResponse({ code: 0, message: 'success', data: JSON.stringify({ network: { websocketServers: [{ port: 3001, token: 'ob-tok' }] } }) })
      }
      if (path === '/api/OB11Config/SetConfig') {
        savedOb11Body = typeof body.config === 'string' ? body.config : ''
        return jsonResponse({ code: 0, message: 'success', data: null })
      }
      return jsonResponse({ code: -1, message: 'Unknown route' }, 404)
    }

    const webui = new NapCatWebUI({ baseUrl: 'http://127.0.0.1:6099', token: 'tok-12345678', fetchImpl, now: () => now })

    // 5 concurrent logins deduplicate into 1 HTTP request
    await Promise.all([webui.login(), webui.login(), webui.login(), webui.login(), webui.login()])
    expect(loginCalls).toBe(1)

    // Subsequent call within TTL reuses cached Credential
    expect((await webui.getQr()).qrcode).toBe('https://ssl.ptlogin2.qq.com/qr1')
    expect(loginCalls).toBe(1)

    // Proactive refresh when < 5 min remain
    now += 56 * 60 * 1000
    expect(webui.credentialFresh).toBe(false)
    await webui.login()
    expect(loginCalls).toBe(2)

    // Auth expiry retries once after re-login
    const st = await webui.checkStatus()
    expect(st.loginPhase).toBe('qrcode_scanned')
    expect(loginCalls).toBe(3)

    // quickList fallback from GetQuickLoginListNew -> GetQuickLoginList
    const quick = await webui.quickList()
    expect(quick.map(i => i.uin)).toEqual(['100012345', '200054321'])
    await webui.quickLogin('100012345')

    // getOb11Config & setOb11Config
    const ob = await webui.getOb11Config()
    expect(ob).toMatchObject({ network: { websocketServers: [{ port: 3001, token: 'ob-tok' }] } })
    await webui.setOb11Config({ musicSignUrl: '' })
    expect(savedOb11Body).toBe('{"musicSignUrl":""}')

    // 2FA rejection
    force2FA = true
    await expect(webui.login({ force: true })).rejects.toThrow(/2FA/)

    webui.dispose()
    await expect(webui.getQr()).rejects.toThrow(/已释放/)
  })
})

describe('napcat-provisioner safety, tokens, PNG fallback, and UIN config priority', () => {
  it('writes loopback-forced idempotent tokens, validates ZIP entries, resolves mirrors, and reads ~600B QR PNGs', async () => {
    const stateDir = makeTempDir('avenlo-qq-prov-')
    const napcatDir = join(stateDir, 'napcat', '4.18.41')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\n')
    // Seed unsafe 0.0.0.0 webui.json to verify loopback enforcement
    writeFileSync(join(napcatDir, 'config', 'webui.json'), JSON.stringify({ host: '0.0.0.0', port: 6199, token: 'existing-token-123456' }))

    const first = await ensureNapcatTokens(napcatDir, { onebotPortStart: await allocateClosedEphemeralPort() })
    expect(first.webui.host).toBe('127.0.0.1')
    expect(first.webui.port).toBe(6199)
    expect(first.webui.token).toBe('existing-token-123456')
    expect(first.onebot.host).toBe('127.0.0.1')
    expect(first.onebot.token.length).toBe(32)

    // Idempotent second run preserves exact ports & tokens
    const second = await ensureNapcatTokens(napcatDir)
    expect(second.webui).toEqual(first.webui)
    expect(second.onebot).toEqual(first.onebot)

    // ZIP entry validation
    expect(validateZipEntryNames(['NapCat/launcher-user.bat', 'NapCat/config/webui.json'])).toBe(true)
    expect(() => validateZipEntryNames(['/etc/passwd'])).toThrow(/绝对路径/)
    expect(() => validateZipEntryNames(['C:\\Windows\\system32\\cmd.exe'])).toThrow(/盘符/)
    expect(() => validateZipEntryNames(['foo/../../escape.txt'])).toThrow(/路径穿越/)
    expect(() => validateZipEntryNames(['\\??\\C:\\evil.exe'])).toThrow(/设备路径/)

    // Mirror URL resolution & asset selection
    expect(resolveDownloadUrl({ mirrorBase: 'https://gh-proxy.com/', tag: 'v4.18.41', assetName: 'NapCat.Shell.zip' }))
      .toBe('https://gh-proxy.com/https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.zip')
    expect(resolveDownloadUrl({ mirrorBase: 'https://ghfast.top/https://github.com', tag: 'v4.18.41', assetName: 'NapCat.Shell.zip' }))
      .toBe('https://ghfast.top/https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.zip')
    expect(pickReleaseAsset([{ name: 'NapCat.Shell.zip' }, { name: 'NapCat.Shell.Windows.Node.zip' }], 'node').name)
      .toBe('NapCat.Shell.Windows.Node.zip')

    // onebot11_<uin>.json priority over onebot11.json
    writeFileSync(
      join(napcatDir, 'config', 'onebot11_88880001.json'),
      JSON.stringify({ network: { websocketServers: [{ enable: true, host: '127.0.0.1', port: 3199, token: 'uin-specific-token-1234' }] } }),
    )
    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_file, _args, _opts, cb) => {
        cb(new Error('stub'), '', '')
      },
    })
    const detectedGeneric = await provisioner.detectManaged({ force: true })
    expect(detectedGeneric.onebotPort).toBe(first.onebot.port)
    const detectedUin = await provisioner.detectManaged({ force: true, uin: '88880001' })
    expect(detectedUin.onebotPort).toBe(3199)
    expect(detectedUin.onebotToken).toBe('uin-specific-token-1234')

    // ~600-byte 147x147 QR PNG accepted (no 10KB threshold), invalid PNG rejected
    const cacheDir = join(napcatDir, 'cache')
    mkdirSync(cacheDir, { recursive: true })
    const validQrPng = makeMinimalPng(147, 147, 600)
    expect(looksLikeQrPng(validQrPng)).toBe(true)
    expect(looksLikeQrPng(makeMinimalPng(16, 16, 600))).toBe(false)
    expect(looksLikeQrPng(Buffer.from('not a png'.repeat(30)))).toBe(false)

    writeFileSync(join(cacheDir, 'qrcode.png'), validQrPng)
    const qrDataUrl = await provisioner.readQrPng()
    expect(qrDataUrl?.startsWith('data:image/png;base64,')).toBe(true)

    provisioner.dispose()
  })

  it('refuses Shell start when local QQ is running without killing QQ, and killQQForNapcat only kills exact-path PIDs', async () => {
    const stateDir = makeTempDir('avenlo-qq-kill-')
    const napcatDir = join(stateDir, 'napcat', '4.18.41')
    const fakeQqDir = join(stateDir, 'qq-bin')
    mkdirSync(napcatDir, { recursive: true })
    mkdirSync(fakeQqDir, { recursive: true })
    const fakeQqExe = join(fakeQqDir, 'QQ.exe')
    writeFileSync(fakeQqExe, 'stub')
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\n')

    const killedPids: string[] = []
    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [fakeQqExe],
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'reg.exe') { cb(new Error('not found'), '', ''); return }
        if (file === 'powershell.exe') {
          cb(null, JSON.stringify([
            { ProcessId: 4001, ExecutablePath: fakeQqExe },
            { ProcessId: 4002, ExecutablePath: 'D:\\OtherQQ\\QQ.exe' },
          ]), '')
          return
        }
        if (file === 'taskkill.exe') {
          const pidIdx = args.indexOf('/PID')
          if (pidIdx >= 0 && args[pidIdx + 1]) killedPids.push(args[pidIdx + 1]!)
          cb(null, 'SUCCESS', '')
          return
        }
        cb(new Error('unsupported'), '', '')
      },
    })

    const startRes = await provisioner.start()
    expect(startRes.ok).toBe(false)
    if (!startRes.ok) expect(startRes.reason).toBe('needs-qq-stop')
    expect(killedPids).toEqual([])

    const killRes = await provisioner.killQQForNapcat()
    expect(killRes.ok).toBe(true)
    expect(killedPids).toEqual(['4001'])
    provisioner.dispose()
  })

  it('rotates mirrors, falls back on GitHub 403 releases/latest redirect, rejects small/non-ZIP files, and extracts safely', async () => {
    const stateDir = makeTempDir('avenlo-qq-inst-')
    const requestedUrls: string[] = []
    const validZipBuf = makeValidInstallZipBuf()
    const validZipSha256 = createHash('sha256').update(validZipBuf).digest('hex')

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      requestedUrls.push(url)
      if (url.includes('api.github.com/repos/NapNeko/NapCatQQ/releases/latest')) {
        return new Response('rate limited', { status: 403 })
      }
      if (url === 'https://github.com/NapNeko/NapCatQQ/releases/latest') {
        const res = new Response('<html></html>', { status: 200 })
        Object.defineProperty(res, 'url', { value: 'https://github.com/NapNeko/NapCatQQ/releases/tag/v4.18.41' })
        return res
      }
      // Direct GitHub download fails first -> falls back to mirror rotation
      if (url.startsWith('https://github.com/NapNeko/NapCatQQ/releases/download/')) {
        return new Response('direct blocked', { status: 503 })
      }
      // 1st live mirror (gh-proxy.com) returns HTTP 503 -> rotates to 2nd mirror
      if (url.startsWith('https://gh-proxy.com/')) {
        return new Response('service unavailable', { status: 503 })
      }
      // 2nd live mirror returns HTTP 502 -> rotates to 3rd mirror
      if (url.startsWith('https://ghproxy.net/')) {
        return new Response('bad gateway', { status: 502 })
      }
      // 3rd live mirror returns tiny HTML (< 1MB) -> rejected & rotates to 4th mirror
      if (url.startsWith('https://gh-proxy.org/')) {
        return new Response('<html>blocked</html>', { status: 200 })
      }
      // 4th live mirror returns valid >=1MB ZIP magic -> accepted!
      if (url.startsWith('https://hk.gh-proxy.com/')) {
        return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
      }
      return new Response('unexpected', { status: 404 })
    }

    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      fetchImpl,
      resolveHostIps: async () => ['1.1.1.1'],
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'tar.exe' && args[0] === '-tf') {
          cb(null, 'NapCat.Shell/launcher-user.bat\nNapCat.Shell/napcat.mjs\n', '')
          return
        }
        if (file === 'tar.exe' && args[0] === '-xf') {
          const destIdx = args.indexOf('-C')
          const destDir = destIdx >= 0 ? args[destIdx + 1] : ''
          if (destDir) {
            const inner = join(destDir, 'NapCat.Shell')
            mkdirSync(inner, { recursive: true })
            writeFileSync(join(inner, 'launcher-user.bat'), '@echo off\n')
          }
          cb(null, '', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    const installed = await provisioner.install({
      pinnedDigests: {
        'NapNeko/NapCatQQ/v4.18.41/NapCat.Shell.Windows.Node.zip': validZipSha256,
      },
      ...(await allocateClosedEphemeralPortPair()),
    })
    expect(installed.ok).toBe(true)
    expect(installed.installed).toBe(true)
    expect(installed.version).toBe('4.18.41')
    expect(installed.assetKind).toBe('node')
    expect(installed.webuiHost).toBe('127.0.0.1')
    expect(installed.onebotHost).toBe('127.0.0.1')
    expect(installed.webuiToken.length).toBe(32)
    expect(installed.onebotToken.length).toBe(32)
    expect(requestedUrls.some(u => u.startsWith('https://gh-proxy.com/'))).toBe(true)
    expect(requestedUrls.some(u => u.startsWith('https://ghproxy.net/'))).toBe(true)
    expect(requestedUrls.some(u => u.startsWith('https://gh-proxy.org/'))).toBe(true)
    expect(requestedUrls.some(u => u.startsWith('https://hk.gh-proxy.com/'))).toBe(true)
    provisioner.dispose()
  })

  it('falls back to XingYunStar/NapCatQQ archive repo when upstream NapNeko/NapCatQQ releases/latest returns 404', async () => {
    const stateDir = makeTempDir('avenlo-qq-404-fallback-')
    const requestedUrls: string[] = []
    const validZipBuf = makeValidInstallZipBuf()
    const validZipSha256 = createHash('sha256').update(validZipBuf).digest('hex')

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      requestedUrls.push(url)
      if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
        return new Response('{"message":"Not Found"}', { status: 404 })
      }
      if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
        return new Response(JSON.stringify({
          tag_name: 'v4.18.42',
          assets: [
            {
              name: 'NapCat.Shell.Windows.Node.zip',
              size: validZipBuf.length,
              browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
              digest: `sha256:${validZipSha256}`,
            },
          ],
        }), { status: 200 })
      }
      if (url === 'https://ghproxy.net/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip') {
        return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
      }
      return new Response('unexpected', { status: 404 })
    }

    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      fetchImpl,
      resolveHostIps: async () => ['1.1.1.1'],
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'tar.exe' && args[0] === '-tf') {
          cb(null, 'NapCat.Shell/launcher-user.bat\nNapCat.Shell/napcat.mjs\n', '')
          return
        }
        if (file === 'tar.exe' && args[0] === '-xf') {
          const destIdx = args.indexOf('-C')
          const destDir = destIdx >= 0 ? args[destIdx + 1] : ''
          if (destDir) {
            const inner = join(destDir, 'NapCat.Shell')
            mkdirSync(inner, { recursive: true })
            writeFileSync(join(inner, 'launcher-user.bat'), '@echo off\n')
          }
          cb(null, '', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    const installed = await provisioner.install({
      pinnedDigests: {
        'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': validZipSha256,
      },
      ...(await allocateClosedEphemeralPortPair()),
    })
    expect(installed.ok).toBe(true)
    expect(installed.version).toBe('4.18.42')
    expect(requestedUrls).toContain('https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest')
    expect(requestedUrls).toContain('https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest')
    expect(requestedUrls).toContain('https://ghproxy.net/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip')
    expect(() => resolveDownloadUrl({ mirrorBase: 'https://ghproxy.net/', tag: 'v4.18.42', assetName: 'NapCat.Shell.zip', repo: '../evil' })).toThrow()
    provisioner.dispose()
  })
})

describe('bili-qr-login SQLite credentials and read-only surf cookie wiring', () => {
  it('completes QR generate/poll/persist/mask/cookie/logout lifecycle and passes cookie to video-surf', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    let pollStage: 'waiting' | 'scanned' | 'expired' | 'ok' = 'waiting'

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      if (url.includes('/qrcode/generate')) {
        return jsonResponse({
          code: 0,
          data: { url: 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=bili-key-1', qrcode_key: 'bili-key-1' },
        })
      }
      if (url.includes('/qrcode/poll')) {
        if (pollStage === 'waiting') return jsonResponse({ code: 0, data: { code: 86101, message: '未扫码' } })
        if (pollStage === 'scanned') return jsonResponse({ code: 0, data: { code: 86090, message: '已扫码未确认' } })
        if (pollStage === 'expired') return jsonResponse({ code: 0, data: { code: 86038, message: '已失效' } })
        return jsonResponse(
          {
            code: 0,
            data: {
              code: 0,
              message: '',
              url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=12345678&DedeUserID__ckMd5=md5val&bili_jct=csrf-from-url',
            },
          },
          200,
          { 'set-cookie': ['SESSDATA=secret_sess_token; Path=/; HttpOnly', 'buvid3=buvid-3-val; Path=/'] },
        )
      }
      if (url.includes('/x/web-interface/nav')) {
        return jsonResponse({ code: 0, data: { uname: '测试小肥鱼', mid: 12345678 } })
      }
      return jsonResponse({ code: -404 }, 404)
    }

    const bili = new BiliQrLoginService(db, { fetchImpl, nowMs: () => 1_700_000_000_000 })
    const gen = await bili.generateQr()
    expect(gen.ok).toBe(true)
    if (gen.ok) {
      expect(gen.qrKey).toBe('bili-key-1')
      expect(gen.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    }

    expect(await bili.pollQr('bili-key-1')).toMatchObject({ ok: true, phase: 'waiting' })
    pollStage = 'scanned'
    expect(await bili.pollQr('bili-key-1')).toMatchObject({ ok: true, phase: 'scanned' })
    pollStage = 'expired'
    expect(await bili.pollQr('bili-key-1')).toMatchObject({ ok: true, phase: 'expired' })
    pollStage = 'ok'
    expect(await bili.pollQr('bili-key-1')).toMatchObject({ ok: true, phase: 'ok' })

    // Verify persisted row in companion_kv & snapshot masking (never leaks SESSDATA / DedeUserID)
    const row = db.prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(BILI_AUTH_KV_KEY)
    expect(typeof row?.value_json).toBe('string')
    const snap = bili.getSnapshot()
    expect(snap).toEqual({
      loggedIn: true,
      maskedUid: '12****78',
      uname: '测试小肥鱼',
      phase: 'ok',
      qrDataUrl: '',
      qrKey: '',
      error: '',
    })
    expect(JSON.stringify(snap)).not.toContain('secret_sess_token')
    expect(JSON.stringify(snap)).not.toContain('12345678')

    // Reload in fresh instance
    const biliReloaded = new BiliQrLoginService(db)
    const cookieHeader = biliReloaded.getCookieHeader()
    expect(cookieHeader).toContain('SESSDATA=secret_sess_token')
    expect(cookieHeader).toContain('bili_jct=csrf-from-url')
    expect(cookieHeader).toContain('buvid3=buvid-3-val')
    expect(cookieHeader).toContain('DedeUserID=12345678')

    // Verify video-surf passes read-only Cookie header when logged in
    const seenCookies: string[] = []
    const surfFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      const hdrs = new Headers(init?.headers)
      seenCookies.push(hdrs.get('cookie') ?? '')
      if (url.includes('/x/web-interface/nav')) {
        return jsonResponse({
          code: 0,
          data: { wbi_img: { img_url: 'https://i0.hdslb.com/a/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/a/4932caff0ff746eab6f01bf08b70ac45.png' } },
        })
      }
      if (url.includes('/x/web-interface/view')) {
        return jsonResponse({ code: 0, data: { bvid: 'BV1xx411c7mD', title: '测试视频', desc: '简介', duration: 90, owner: { name: 'UP' } } })
      }
      if (url.includes('/x/web-interface/popular')) {
        return jsonResponse({ code: 0, data: { list: [{ bvid: 'BV1pop1234567', title: '热门视频', desc: '热榜', owner: { name: 'UP2' } }] } })
      }
      return jsonResponse({ code: 0, data: {} })
    }

    const digest = await fetchBiliVideoDigest('BV1xx411c7mD', {
      fetchImpl: surfFetch,
      resolveHostIps: async () => ['1.1.1.1'],
      getBiliCookie: () => biliReloaded.getCookieHeader(),
    })
    expect(digest?.title).toBe('测试视频')
    expect(seenCookies.some(c => c.includes('SESSDATA=secret_sess_token'))).toBe(true)

    const surf = new CompanionSurfLedger(db)
    const tick = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      fetchImpl: surfFetch,
      resolveHostIps: async () => ['1.1.1.1'],
      getBiliCookie: () => biliReloaded.getCookieHeader(),
    })
    expect(tick.surfed).toBe(true)

    biliReloaded.logout()
    expect(biliReloaded.getCookieHeader()).toBeNull()
    expect(biliReloaded.getSnapshot().loggedIn).toBe(false)
  })
})

describe('login-coordinator and QqCompanionUiService end-to-end via real Cordis Proxy', () => {
  it('gates actions by safety ack, completes real loopback WebUI QR login -> auto-populates overview/config, quick-login, and rejects non-owners', async () => {
    let loggedIn = false
    let loginPhase = 'waiting_qrcode'
    let qrSeq = 1
    const quickTriggered: string[] = []
    const expectedHash = hashWebuiToken('webui-secret-9999')

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      req.on('end', () => {
        const bodyRaw = Buffer.concat(chunks).toString('utf8')
        const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {}
        const send = (payload: unknown) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (req.url === '/api/auth/login') {
          if (body.hash !== expectedHash) { send({ code: -1, message: 'token is invalid' }); return }
          send({ code: 0, message: 'success', data: { Credential: 'live-cred-abc' } })
          return
        }
        if (req.headers.authorization !== 'Bearer live-cred-abc') {
          send({ code: -1, message: 'Unauthorized' })
          return
        }
        if (req.url === '/api/QQLogin/GetQQLoginQrcode') {
          send({ code: 0, message: 'success', data: { qrcode: `https://ssl.ptlogin2.qq.com/qr?seq=${qrSeq}` } })
          return
        }
        if (req.url === '/api/QQLogin/RefreshQRcode') {
          qrSeq += 1
          send({ code: 0, message: 'success', data: { qrcodeurl: `https://ssl.ptlogin2.qq.com/qr?seq=${qrSeq}`, restarting: false } })
          return
        }
        if (req.url === '/api/QQLogin/GetQuickLoginListNew') {
          send({ code: 0, message: 'success', data: [{ uin: '246813579', nickName: '小肥鱼小号' }] })
          return
        }
        if (req.url === '/api/QQLogin/SetQuickLogin') {
          quickTriggered.push(typeof body.uin === 'string' ? body.uin : '')
          loggedIn = true
          loginPhase = 'ready'
          send({ code: 0, message: 'success', data: { ok: true } })
          return
        }
        if (req.url === '/api/QQLogin/CheckLoginStatus') {
          send({
            code: 0,
            message: 'success',
            data: { isLogin: loggedIn, isOffline: false, loginPhase, qrcodeurl: `https://ssl.ptlogin2.qq.com/qr?seq=${qrSeq}` },
          })
          return
        }
        if (req.url === '/api/QQLogin/GetQQLoginInfo') {
          send({ code: 0, message: 'success', data: { uin: '246813579', nickname: '小肥鱼小号' } })
          return
        }
        if (req.url === '/api/OB11Config/GetConfig') {
          send({
            code: 0,
            message: 'success',
            data: JSON.stringify({
              network: { websocketServers: [{ enable: true, host: '127.0.0.1', port: 3188, token: 'auto-ob11-token-7777' }] },
            }),
          })
          return
        }
        send({ code: -1, message: 'not found' })
      })
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => { resolve() })
    })
    const addr = server.address()
    const webuiPort = typeof addr === 'object' && addr ? addr.port : 0

    const stateDir = makeTempDir('avenlo-qq-e2e-')
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const portDb: AvenloCoreDbPort = {
      dbPath: join(stateDir, 'avenlo-core.sqlite'),
      withRead: (fn, fallback) => {
        try { return fn(db, sql => db.prepare(sql)) } catch { return fallback }
      },
      withImmediateTx: fn => fn(db, sql => db.prepare(sql)),
    }

    const rt = createAvenloQqRuntime(
      { avenloCoreDb: portDb },
      { onebotWsUrl: '', botQqId: '' },
      { reconnectDelayMs: 60_000 },
    )
    const cordisCtx = new Context()
    let svc: QqCompanionUiService | null = null
    try {
      svc = new QqCompanionUiService(cordisCtx, rt.remote)
      void svc
      const ownerView = cordisCtx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get('avenloQqUi')!
      const guestView = cordisCtx.extend({ invocation: { peer: { principal: { kind: 'guest' } } } }).get('avenloQqUi')!

      // 1. Non-owner rejected on both new @Remote methods over real Cordis Proxy
      await expect(guestView.getLoginState()).rejects.toThrow(/owner principal/)
      await expect(guestView.performLoginAction({ action: 'ack_safety' })).rejects.toThrow(/owner principal/)

      // 2. Safety ack gate blocks qq_connect before confirmation
      const blocked = await ownerView.performLoginAction({ action: 'qq_connect' })
      expect(blocked.ok).toBe(false)
      if (!blocked.ok) expect(blocked.code).toBe('SAFETY_REQUIRED')

      // 3. Reject non-loopback external WebUI URL
      const badMode = await ownerView.performLoginAction({
        action: 'qq_set_mode',
        mode: 'external',
        webuiUrl: 'http://192.168.1.99:6099',
      })
      expect(badMode.ok).toBe(false)
      if (!badMode.ok) expect(badMode.code).toBe('VALIDATION_ERROR')

      // 4. Acknowledge safety & switch to external loopback WebUI
      const acked = await ownerView.performLoginAction({ action: 'ack_safety', acknowledged: true })
      expect(acked.ok && acked.value.safetyAcknowledged).toBe(true)
      const switched = await ownerView.performLoginAction({
        action: 'qq_set_mode',
        mode: 'external',
        webuiUrl: `http://127.0.0.1:${webuiPort}`,
        webuiToken: 'webui-secret-9999',
      })
      expect(switched.ok && switched.value.mode === 'external' && switched.value.napcat.hasWebuiToken).toBe(true)

      // 5. Connect -> crisp SVG QR + quickList populated
      const connected = await ownerView.performLoginAction({ action: 'qq_connect' })
      expect(connected.ok).toBe(true)
      if (connected.ok) {
        expect(connected.value.login.phase).toBe('waiting_qrcode')
        expect(connected.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
        expect(connected.value.login.quickList).toEqual([
          { uin: '246813579', maskedUin: '24****79', nickname: '小肥鱼小号' },
        ])
      }

      // 6. Refresh QR produces a new QR data URL
      const refreshed = await ownerView.performLoginAction({ action: 'qq_qr_refresh' })
      expect(refreshed.ok).toBe(true)
      if (refreshed.ok && connected.ok) {
        expect(refreshed.value.login.qrDataUrl).not.toBe(connected.value.login.qrDataUrl)
      }

      // 7. Poll scanned -> then login complete auto-populates wsUrl, oneBotToken, botQq in getOverview & QqConfigStore
      loginPhase = 'qrcode_scanned'
      const scanned = await ownerView.performLoginAction({ action: 'qq_poll' })
      expect(scanned.ok && scanned.value.login.phase).toBe('qrcode_scanned')

      loggedIn = true
      loginPhase = 'ready'
      const ready = await ownerView.performLoginAction({ action: 'qq_poll' })
      expect(ready.ok).toBe(true)
      if (ready.ok) {
        expect(ready.value.login.phase).toBe('ready')
        expect(ready.value.login.isLogin).toBe(true)
        expect(ready.value.login.maskedUin).toBe('24****79')
        expect(ready.value.login.nickname).toBe('小肥鱼小号')
      }

      const ov = await ownerView.getOverview()
      expect(ov.ok).toBe(true)
      if (ov.ok) {
        expect(ov.value.wsUrl).toBe('ws://127.0.0.1:3188')
        expect(ov.value.hasOneBotToken).toBe(true)
        expect(ov.value.maskedBotQq).toBe('24****79')
      }
      const persisted = new QqConfigStore(db).load()
      expect(persisted).toMatchObject({
        safetyAcknowledged: true,
        onebotMode: 'external',
        wsUrl: 'ws://127.0.0.1:3188',
        oneBotToken: 'auto-ob11-token-7777',
        botQq: '246813579',
      })

      // 8. Quick-login flow & validation
      const badQuick = await ownerView.performLoginAction({ action: 'qq_quick_login', uin: 'abc' })
      expect(badQuick.ok).toBe(false)
      if (!badQuick.ok) expect(badQuick.code).toBe('VALIDATION_ERROR')

      const okQuick = await ownerView.performLoginAction({ action: 'qq_quick_login', uin: '246813579' })
      expect(okQuick.ok).toBe(true)
      expect(quickTriggered).toEqual(['246813579'])

      // 9. Standalone remote fallback when login coordinator is omitted
      const bareRemote = createQqCompanionUiRemote({
        config: {
          availability: 'available',
          revision: 1,
          gatewayStatus: () => 'disconnected',
          botQq: '',
          ownerQq: '',
          wsUrl: 'ws://127.0.0.1:3001',
          oneBotToken: null,
          activeDeliveryTarget: 'desktop_pet',
          silentLatchActive: false,
          ttsBackend: 'edge-whale',
          ttsVoiceId: 'zh-CN-XiaoyiNeural',
          ttsSpeechRate: 1.15,
          ttsApiKey: null,
          surfEnabled: false,
        },
        memory: new QqMemoryAdapter(db),
        stickers: new QqStickerVault(db),
        surf: new CompanionSurfLedger(db),
      })
      const unavail = await bareRemote.getLoginState()
      expect(unavail.ok).toBe(false)
      if (!unavail.ok) expect(unavail.code).toBe('UNAVAILABLE')

      // 10. Verify QqLoginCoordinator Bilibili actions via injected mock BiliQrLoginService
      const biliMock = new BiliQrLoginService(db, {
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url.includes('/qrcode/generate')) {
            return jsonResponse({ code: 0, data: { url: 'https://passport.bilibili.com/scan?k=coord', qrcode_key: 'coord-key' } })
          }
          if (url.includes('/qrcode/poll')) {
            return jsonResponse({ code: 0, data: { code: 86090, message: 'scanned' } })
          }
          return jsonResponse({ code: 0, data: {} })
        },
      })
      const coord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        bili: biliMock,
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'external',
          webuiUrl: '',
          webuiToken: null,
          wsUrl: '',
          botQq: '',
          oneBotToken: null,
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })
      const bStart = await coord.performLoginAction({ action: 'bili_qr_start' })
      expect(bStart.ok && bStart.value.bili.phase === 'waiting' && bStart.value.bili.qrKey === 'coord-key').toBe(true)
      const bPoll = await coord.performLoginAction({ action: 'bili_qr_poll' })
      expect(bPoll.ok && bPoll.value.bili.phase === 'scanned').toBe(true)
      const bOut = await coord.performLoginAction({ action: 'bili_logout' })
      expect(bOut.ok && bOut.value.bili.phase === 'idle').toBe(true)
      await coord.dispose()
    } finally {
      await rt.dispose()
      await cordisCtx.fiber.dispose()
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    }
  })

  it('hardening: fails closed on ZIP entry enumeration failure, rejects unsafe assetName, and enforces PowerShell fallback validation', async () => {
    const validZipBuf = makeValidInstallZipBuf()

    // 1. Unsafe assetName rejected before filesystem write/download
    for (const badName of ['../../escape.zip', 'dir/evil.zip', 'C:\\evil.zip', '\\??\\C:\\evil.zip', 'NUL.zip', '..']) {
      const stateDir = makeTempDir('avenlo-qq-bad-asset-')
      let fetchCalled = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => {
          fetchCalled = true
          return new Response(new Uint8Array(validZipBuf), { status: 200 })
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      await expect(prov.install({
        release: {
          tag_name: 'v4.18.41',
          assets: [{ name: badName, size: validZipBuf.length, browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.zip' }],
        },
        asset: badName,
      })).rejects.toThrow(/文件名不安全/)
      expect(fetchCalled).toBe(false)
      prov.dispose()
    }

    // 2. When both tar -tf and PowerShell ZipFile listing fail -> FAIL CLOSED (never extract!)
    {
      const stateDir = makeTempDir('avenlo-qq-zip-closed-')
      let extractCalled = false
      let psListCalled = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => new Response(new Uint8Array(validZipBuf), { status: 200 }),
        execFileImpl: (file, args, _o, cb) => {
          if (file === 'tar.exe' && args[0] === '-tf') { cb(new Error('tar missing'), '', ''); return }
          if (file === 'powershell.exe' && args.some(a => a.includes('ZipFile'))) {
            psListCalled = true
            cb(new Error('ps failed'), '', '')
            return
          }
          if ((file === 'tar.exe' && args[0] === '-xf') || args.some(a => a.includes('Expand-Archive'))) {
            extractCalled = true
          }
          cb(new Error('stub'), '', '')
        },
      })
      await expect(prov.install({
        release: {
          tag_name: 'v4.18.41',
          assets: [{
            name: 'NapCat.Shell.Windows.Node.zip',
            size: validZipBuf.length,
            browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.Windows.Node.zip',
            digest: `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`,
          }],
        },
      })).rejects.toThrow(/无法枚举压缩包条目/)
      expect(psListCalled).toBe(true)
      expect(extractCalled).toBe(false)
      prov.dispose()
    }

    // 3. When tar -tf fails and PowerShell ZipFile fallback returns traversal entry -> rejected without extraction
    {
      const stateDir = makeTempDir('avenlo-qq-zip-ps-slip-')
      let extractCalled = false
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => new Response(new Uint8Array(validZipBuf), { status: 200 }),
        execFileImpl: (file, args, _o, cb) => {
          if (file === 'tar.exe' && args[0] === '-tf') { cb(new Error('tar missing'), '', ''); return }
          if (file === 'powershell.exe' && args.some(a => a.includes('ZipFile'))) {
            cb(null, 'NapCat/ok.txt\n../../evil.bat\n', '')
            return
          }
          if ((file === 'tar.exe' && args[0] === '-xf') || args.some(a => a.includes('Expand-Archive'))) {
            extractCalled = true
          }
          cb(new Error('stub'), '', '')
        },
      })
      await expect(prov.install({
        release: {
          tag_name: 'v4.18.41',
          assets: [{
            name: 'NapCat.Shell.Windows.Node.zip',
            size: validZipBuf.length,
            browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.Windows.Node.zip',
            digest: `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`,
          }],
        },
      })).rejects.toThrow(/路径穿越/)
      expect(extractCalled).toBe(false)
      prov.dispose()
    }
  })

  it('hardening: enforces strict HTTPS + SSRF guard on mirrorBase, persists in QqConfigStore, and forwards to install', async () => {
    const rejectedMirrors = [
      'http://ghfast.top/',
      'https://user:pass@ghfast.top/',
      'https://ghfast.top/?foo=bar',
      'https://ghfast.top/#frag',
      'https://evil-github.com/',
      'https://evil-github.com/foo',
      'https://github.com.attacker.example/',
      'https://127.0.0.1/',
      'https://10.0.0.5/',
      'https://172.16.0.1/',
      'https://192.168.1.10/',
      'https://169.254.169.254/',
      'https://0.0.0.0/',
      'https://[::1]/',
      'https://[fc00::1]/',
      'https://[fe80::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[::ffff:8.8.8.8]/',
      'https://localhost/',
      'https://nas.local/',
      'https://metadata.google.internal/',
    ]
    for (const bad of rejectedMirrors) {
      expect(() => validateMirrorBaseUrl(bad), bad).toThrow()
      expect(() => resolveDownloadUrl({ mirrorBase: bad, tag: 'v4.18.41', assetName: 'NapCat.Shell.zip' }), bad).toThrow()
    }

    expect(resolveDownloadUrl({ mirrorBase: 'https://github.com/', tag: 'v4.18.41', assetName: 'NapCat.Shell.zip' }))
      .toBe('https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.zip')
    expect(resolveDownloadUrl({ mirrorBase: 'https://ghfast.top/', tag: 'v4.18.41', assetName: 'NapCat.Shell.zip' }))
      .toBe('https://ghfast.top/https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.41/NapCat.Shell.zip')

    // Persistence via qq_set_mode and forwarding into install during qq_connect
    const stateDir = makeTempDir('avenlo-qq-mirror-persist-')
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const portDb: AvenloCoreDbPort = {
      dbPath: join(stateDir, 'avenlo-core.sqlite'),
      withRead: (fn, fallback) => {
        try { return fn(db, sql => db.prepare(sql)) } catch { return fallback }
      },
      withImmediateTx: fn => fn(db, sql => db.prepare(sql)),
    }
    const rt = createAvenloQqRuntime({ avenloCoreDb: portDb }, { onebotWsUrl: 'ws://127.0.0.1:3001', botQqId: '' })
    try {
      const badSet = await rt.login.performLoginAction({ action: 'qq_set_mode', mode: 'managed', mirrorBase: 'http://ghfast.top/' })
      expect(badSet.ok).toBe(false)
      if (!badSet.ok) expect(badSet.code).toBe('VALIDATION_ERROR')

      const badSsrf = await rt.login.performLoginAction({ action: 'qq_set_mode', mode: 'managed', mirrorBase: 'https://169.254.169.254/' })
      expect(badSsrf.ok).toBe(false)
      if (!badSsrf.ok) expect(badSsrf.code).toBe('VALIDATION_ERROR')

      const goodSet = await rt.login.performLoginAction({ action: 'qq_set_mode', mode: 'managed', mirrorBase: 'https://ghfast.top/' })
      expect(goodSet.ok).toBe(true)
      const persisted = new QqConfigStore(db).load()
      expect(persisted?.mirrorBase).toBe('https://ghfast.top')
    } finally {
      await rt.dispose()
    }

    // Forward persisted mirrorBase when qq_connect is called without explicit input.mirrorBase
    let capturedMirrorBase: string | undefined
    const fakeProvisioner = new NapCatProvisioner({
      stateDir: makeTempDir('avenlo-qq-mirror-fwd-'),
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    fakeProvisioner.install = async (opts) => {
      capturedMirrorBase = opts?.mirrorBase
      throw new Error('stop-after-capture')
    }
    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: fakeProvisioner,
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        mirrorBase: 'https://ghfast.top',
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => undefined,
      onQqAuthenticated: () => undefined,
    })
    const connectRes = await coord.performLoginAction({ action: 'qq_connect' })
    expect(connectRes.ok).toBe(true)
    await new Promise(r => setTimeout(r, 30))
    expect(capturedMirrorBase).toBe('https://ghfast.top')
    await coord.dispose()
  })

  it('hardening: stale cache/qrcode.png never overwrites fresh SVG QR, and WebUI auth/rate-limit errors reset login.phase to idle', async () => {
    const stateDir = makeTempDir('avenlo-qq-stale-qr-')
    const napcatDir = join(stateDir, 'napcat', '4.18.41')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    mkdirSync(join(napcatDir, 'cache'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\n')
    await ensureNapcatTokens(napcatDir, await allocateClosedEphemeralPortPair())

    const qrPngPath = join(napcatDir, 'cache', 'qrcode.png')
    writeFileSync(qrPngPath, makeMinimalPng(147, 147, 600))
    const staleDate = new Date(1_700_000_000_000 - 60_000)
    utimesSync(qrPngPath, staleDate, staleDate)

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      now: () => 1_700_000_000_000,
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    // Strict mtime filter returns null for stale PNG, while minMtimeMs = 0 returns it
    expect(await prov.readQrPng(1_700_000_000_000)).toBeNull()
    expect((await prov.readQrPng(0))?.startsWith('data:image/png;base64,')).toBe(true)

    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    let pollErrMode: 'none' | 'rate_limit' | 'unauthorized' = 'none'
    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      nowMs: () => 1_700_000_000_000,
      provisioner: prov,
      createWebui: ({ baseUrl, token }) => new NapCatWebUI({
        baseUrl,
        token,
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          const path = new URL(url).pathname
          if (path === '/api/auth/login') {
            if (pollErrMode === 'rate_limit') return jsonResponse({ code: -1, message: 'login rate limit', data: null })
            if (pollErrMode === 'unauthorized') return jsonResponse({ code: -1, message: 'Unauthorized', data: null }, 401)
            return jsonResponse({ code: 0, message: 'success', data: { Credential: 'cred-1' } })
          }
          if (path === '/api/QQLogin/GetQQLoginQrcode') {
            return jsonResponse({ code: 0, message: 'success', data: { qrcode: 'https://ssl.ptlogin2.qq.com/fresh-svg' } })
          }
          if (path === '/api/QQLogin/GetQuickLoginListNew') {
            return jsonResponse({ code: 0, message: 'success', data: [] })
          }
          if (path === '/api/QQLogin/CheckLoginStatus') {
            if (pollErrMode === 'rate_limit') return jsonResponse({ code: -1, message: 'login rate limit', data: null })
            if (pollErrMode === 'unauthorized') return jsonResponse({ code: -1, message: 'Unauthorized', data: null }, 401)
            return jsonResponse({ code: 0, message: 'success', data: { isLogin: false, loginPhase: 'waiting_qrcode', qrcodeurl: 'https://ssl.ptlogin2.qq.com/fresh-svg' } })
          }
          return jsonResponse({ code: 0, data: {} })
        },
      }),
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => undefined,
      onQqAuthenticated: () => undefined,
    })

    // Simulate NapCat already running -> qq_connect fetches fresh SVG and MUST NOT overwrite with stale PNG
    prov.detectManaged = async () => ({
      installed: true,
      dir: napcatDir,
      versionDir: napcatDir,
      version: '4.18.41',
      managed: true,
      webuiPort: 6099,
      webuiToken: 'tok-12345678',
      webuiHost: '127.0.0.1',
      onebotPort: 3001,
      onebotToken: 'ob-12345678',
      onebotHost: '127.0.0.1',
      running: true,
      launcher: 'launcher-user.bat',
      asset: 'NapCat.Shell.zip',
      assetKind: 'shell',
    })
    const connected = await coord.performLoginAction({ action: 'qq_connect' })
    expect(connected.ok).toBe(true)
    if (connected.ok) {
      expect(connected.value.login.phase).toBe('waiting_qrcode')
      expect(connected.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    }

    // Rate-limit error during poll resets login.phase -> 'idle' (stopping 24/min poll storm)
    pollErrMode = 'rate_limit'
    const rateLimited = await coord.performLoginAction({ action: 'qq_poll' })
    expect(rateLimited.ok).toBe(true)
    if (rateLimited.ok) {
      expect(rateLimited.value.login.phase).toBe('idle')
      expect(rateLimited.value.login.error).toMatch(/太频繁|rate limit/iu)
    }

    // Re-enter waiting_qrcode then hit Unauthorized -> also resets login.phase -> 'idle'
    pollErrMode = 'none'
    await coord.performLoginAction({ action: 'qq_connect' })
    pollErrMode = 'unauthorized'
    const unauth = await coord.performLoginAction({ action: 'qq_poll' })
    expect(unauth.ok).toBe(true)
    if (unauth.ok) {
      expect(unauth.value.login.phase).toBe('idle')
      expect(unauth.value.login.error).toMatch(/Unauthorized|失效/iu)
    }
    await coord.dispose()
  })

  it('hardening: external mode with default ws://127.0.0.1:3001 and no token queries getOb11Config() on login success', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    let ob11Calls = 0
    let authedPayload: { wsUrl: string; oneBotToken: string | null; botQq: string; nickname: string } | null = null

    const coord = new QqLoginCoordinator({
      stateDir: makeTempDir('avenlo-qq-ext-ob11-'),
      sql: db,
      createWebui: ({ baseUrl, token }) => new NapCatWebUI({
        baseUrl,
        token,
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          const path = new URL(url).pathname
          if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'ext-cred' } })
          if (path === '/api/QQLogin/CheckLoginStatus') return jsonResponse({ code: 0, data: { isLogin: true, loginPhase: 'ready' } })
          if (path === '/api/QQLogin/GetQQLoginInfo') return jsonResponse({ code: 0, data: { uin: '334455667', nickname: '外部小号' } })
          if (path === '/api/OB11Config/GetConfig') {
            ob11Calls += 1
            return jsonResponse({
              code: 0,
              data: JSON.stringify({
                network: { websocketServers: [{ enable: true, host: '127.0.0.1', port: 3299, token: 'ext-ob11-tok-9999' }] },
              }),
            })
          }
          return jsonResponse({ code: 0, data: {} })
        },
      }),
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: 'external',
        webuiUrl: 'http://127.0.0.1:6099',
        webuiToken: 'ext-webui-tok',
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => undefined,
      onQqAuthenticated: (payload) => { authedPayload = payload },
    })

    const polled = await coord.performLoginAction({ action: 'qq_poll' })
    expect(polled.ok).toBe(true)
    expect(ob11Calls).toBe(1)
    expect(authedPayload).toEqual({
      wsUrl: 'ws://127.0.0.1:3299',
      oneBotToken: 'ext-ob11-tok-9999',
      botQq: '334455667',
      nickname: '外部小号',
    })
    await coord.dispose()
  })

  it('hardening: dispose() kills spawned child before provisioner cleanup, start() clears startedAt on timeout, and port-kill verifies WMI process', async () => {
    const stateDir = makeTempDir('avenlo-qq-proc-safe-')
    const napcatDir = join(stateDir, 'napcat', '4.18.41')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\n')
    const closedPort = await allocateClosedEphemeralPort()
    writeFileSync(join(napcatDir, 'config', 'webui.json'), JSON.stringify({ host: '127.0.0.1', port: closedPort, token: 'tok-12345678' }))

    const killedPids: string[] = []
    let wmiResponse = JSON.stringify({ ProcessId: 7777, ExecutablePath: 'C:\\Tools\\unrelated-db.exe', CommandLine: `unrelated-db --port ${closedPort}` })

    const fakeChild = makeFakeChild(5555)
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => fakeChild,
      execFileImpl: (file, args, _o, cb) => {
        if (file === 'taskkill.exe') {
          const idx = args.indexOf('/PID')
          if (idx >= 0 && args[idx + 1]) killedPids.push(args[idx + 1]!)
          cb(null, 'SUCCESS', '')
          return
        }
        if (file === 'netstat.exe') {
          cb(null, `  TCP    127.0.0.1:${closedPort}    0.0.0.0:0    LISTENING    7777\r\n`, '')
          return
        }
        if (file === 'powershell.exe' && args.some(a => a.includes('Win32_Process'))) {
          cb(null, wmiResponse, '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    // 1. start() timeout clears startedAt back to 0 (and does NOT leave stale ownership)
    const startRes = await prov.start({ waitMs: 50, allowQqRunning: true })
    expect(startRes.ok).toBe(false)
    expect(prov.startedAt).toBe(0)

    // 2. Coordinator dispose() still kills the live spawned child PID tree (no race with provisioner.dispose())
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: prov,
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => undefined,
      onQqAuthenticated: () => undefined,
    })
    await coord.dispose()
    await new Promise(r => setTimeout(r, 40))
    expect(killedPids).toContain('5555')

    // 3. Port-based stop refuses to kill unrelated process verified via WMI, and kills verified NapCat process
    killedPids.length = 0
    prov.startedAt = Date.now()
    const refused = await prov.stop(200)
    expect(refused).toEqual({ ok: true, stopped: false })
    expect(killedPids).toEqual([])

    wmiResponse = JSON.stringify({ ProcessId: 7777, ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe', CommandLine: `node "${join(napcatDir, 'napcat.mjs')}"` })
    prov.startedAt = Date.now()
    const allowed = await prov.stop(200)
    expect(allowed).toEqual({ ok: true, stopped: true })
    expect(killedPids).toEqual(['7777'])
  })

  it('P0-1: resolves releases via China mirrors with independent per-attempt timeouts, falls back when repo 1 lacks Windows assets, and deduplicates trailing-slash mirrors', async () => {
    const validZipBuf = makeValidInstallZipBuf()
    const tarStub = (file: string, args: readonly string[], _opts: unknown, cb: (e: Error | null, o: string, err: string) => void) => {
      if (file === 'tar.exe' && args[0] === '-tf') { cb(null, 'NapCat/launcher-user.bat\n', ''); return }
      if (file === 'tar.exe' && args[0] === '-xf') {
        const dest = args[args.indexOf('-C') + 1]
        if (dest) {
          mkdirSync(join(dest, 'NapCat'), { recursive: true })
          writeFileSync(join(dest, 'NapCat', 'launcher-user.bat'), '@echo off\n')
        }
        cb(null, '', '')
        return
      }
      cb(new Error('stub'), '', '')
    }

    // 1. China network: api.github.com times out & direct github.com returns 403 -> resolves tag via mirror with independent timeout,
    //    and deduplicates user mirrorBase ('https://ghproxy.net/') against NAPCAT_MIRROR_DEFAULTS
    {
      const stateDir = makeTempDir('avenlo-qq-cn-mirror-')
      const requested: string[] = []
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        requested.push(url)
        expect(init?.redirect).toBe('manual')
        if (url.startsWith('https://api.github.com/')) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => { reject(new DOMException('timed out', 'TimeoutError')) }, { once: true })
          })
        }
        if (url.startsWith('https://github.com/')) {
          return new Response('blocked', { status: 403 })
        }
        if (url === 'https://ghproxy.net/https://github.com/NapNeko/NapCatQQ/releases/latest') {
          return new Response(null, { status: 302, headers: { location: 'https://github.com/NapNeko/NapCatQQ/releases' } })
        }
        if (url === 'https://ghproxy.net/https://github.com/XingYunStar/NapCatQQ/releases/latest') {
          return new Response(null, { status: 302, headers: { location: 'https://github.com/XingYunStar/NapCatQQ/releases/tag/v4.18.42' } })
        }
        if (url.startsWith('https://ghproxy.net/https://github.com/XingYunStar/NapCatQQ/releases/download/')) {
          return new Response('bad gateway', { status: 502 })
        }
        if (url === 'https://gh-proxy.org/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip') {
          return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
        }
        return new Response('not found', { status: 404 })
      }
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        fetchImpl,
        resolveHostIps: async () => ['1.1.1.1'],
        execFileImpl: tarStub,
      })
      const installed = await prov.install({
        mirrorBase: 'https://ghproxy.net/',
        releaseTimeoutMs: 60,
        pinnedDigests: {
          'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': createHash('sha256').update(validZipBuf).digest('hex'),
        },
        ...(await allocateClosedEphemeralPortPair()),
      })
      expect(installed.ok).toBe(true)
      expect(installed.version).toBe('4.18.42')
      // Deduplicated: ghproxy.net download URL tried exactly once (not duplicated by trailing slash mismatch)
      const ghproxyDownloadHits = requested.filter(
        u => u === 'https://ghproxy.net/https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
      )
      expect(ghproxyDownloadHits.length).toBe(1)
      prov.dispose()
    }

    // 2. Repo 1 returns 200 JSON with only Linux assets -> falls back to repo 2 with Windows assets
    {
      const stateDir = makeTempDir('avenlo-qq-linux-only-repo1-')
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        if (url === 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest') {
          return jsonResponse({
            tag_name: 'v4.19.0',
            assets: [{ name: 'NapCat.Linux.x64.zip', size: validZipBuf.length, browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.19.0/NapCat.Linux.x64.zip' }],
          })
        }
        if (url === 'https://api.github.com/repos/XingYunStar/NapCatQQ/releases/latest') {
          return jsonResponse({
            tag_name: 'v4.18.42',
            assets: [{
              name: 'NapCat.Shell.Windows.Node.zip',
              size: validZipBuf.length,
              browser_download_url: 'https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
              digest: `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`,
            }],
          })
        }
        if (url.includes('XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip')) {
          return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
        }
        return new Response('not found', { status: 404 })
      }
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        fetchImpl,
        resolveHostIps: async () => ['1.1.1.1'],
        execFileImpl: tarStub,
      })
      const installed = await prov.install({
        pinnedDigests: {
          'XingYunStar/NapCatQQ/v4.18.42/NapCat.Shell.Windows.Node.zip': createHash('sha256').update(validZipBuf).digest('hex'),
        },
        ...(await allocateClosedEphemeralPortPair()),
      })
      expect(installed.ok).toBe(true)
      expect(installed.version).toBe('4.18.42')
      prov.dispose()
    }
  })

  it('P0-2: blocks SSRF redirects, DNS rebinding, >5 redirect hops, single-slash /https:/ bypasses, tag traversal, and keeps low-level errors structured without field leaks', async () => {
    // 1. Single-slash /https:/ bypasses and structured codes without leaking 'mirrorBase' or raw Chinese
    const badMirrors = [
      '',
      'http://ghproxy.net/',
      'https://ghproxy.net/https:/evil.com',
      'https://ghproxy.net/http:/127.0.0.1',
      'https://ghproxy.net/https:%2f%2fevil.com',
      'https://ghproxy.net//evil.com',
      'https://ghproxy.net/%2e%2e',
      'https://127.0.0.1/',
    ]
    for (const bad of badMirrors) {
      let caught: unknown = null
      try { validateMirrorBaseUrl(bad) } catch (err) { caught = err }
      expect(caught, bad).toBeInstanceOf(NapCatInstallError)
      const err = caught as NapCatInstallError
      expect(err.code.length, bad).toBeGreaterThan(0)
      expect(err.message, bad).not.toContain('mirrorBase')
      expect(err.message, bad).not.toMatch(/[\u4e00-\u9fff]/u)
    }

    // 2. Tag path traversal rejection (.. and %2e%2e variants)
    for (const badTag of ['..', '.', '../evil', 'v4..1', '%2e%2e', '%2E%2E', '.%2e', 'v4%2f1', '%252e%252e']) {
      let caught: unknown = null
      try {
        resolveDownloadUrl({ mirrorBase: 'https://ghproxy.net/', tag: badTag, assetName: 'NapCat.Shell.zip' })
      } catch (err) {
        caught = err
      }
      expect(caught, badTag).toBeInstanceOf(NapCatInstallError)
      const err = caught as NapCatInstallError
      expect(err.code, badTag).toBe('INVALID_DOWNLOAD_TARGET')
      expect(err.message, badTag).not.toContain('mirrorBase')
      expect(err.message, badTag).not.toMatch(/[\u4e00-\u9fff]/u)
    }

    // 3. Per-hop redirect SSRF blocking (loopback, RFC1918, ULA, link-local, HTTP downgrade, /https:/ single-slash)
    const evilLocations = [
      'http://ghproxy.net/NapCat.zip',
      'https://127.0.0.1/NapCat.zip',
      'https://10.0.0.5/NapCat.zip',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/NapCat.zip',
      'https://[fc00::1]/NapCat.zip',
      'https://[fe80::1]/NapCat.zip',
      'https://ghproxy.net/https:/127.0.0.1/NapCat.zip',
    ]
    for (const evilLoc of evilLocations) {
      let secondHopCalled = false
      const prov = new NapCatProvisioner({
        stateDir: makeTempDir('avenlo-qq-ssrf-hop-'),
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://public.example.com/NapCat.zip') {
            return new Response(null, { status: 302, headers: { location: evilLoc } })
          }
          secondHopCalled = true
          return new Response('should never be fetched', { status: 200 })
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      await expect(prov.install({ assetUrl: 'https://public.example.com/NapCat.zip', expectedSha256: 'a'.repeat(64) }), evilLoc).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      })
      expect(secondHopCalled, evilLoc).toBe(false)
      prov.dispose()
    }

    // 4. DNS rebinding on redirect hop (hop 0 resolves public, hop 1 resolves private/mixed) -> blocked before fetching hop 1
    {
      let rebindFetched = false
      const prov = new NapCatProvisioner({
        stateDir: makeTempDir('avenlo-qq-rebind-'),
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async host => (host === 'rebind.example.com' ? ['1.1.1.1', '127.0.0.1'] : ['1.1.1.1']),
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          if (url === 'https://public.example.com/NapCat.zip') {
            return new Response(null, { status: 302, headers: { location: 'https://rebind.example.com/NapCat.zip' } })
          }
          rebindFetched = true
          return new Response('should never run', { status: 200 })
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      await expect(prov.install({ assetUrl: 'https://public.example.com/NapCat.zip', expectedSha256: 'a'.repeat(64) })).rejects.toMatchObject({
        code: 'SSRF_BLOCKED',
      })
      expect(rebindFetched).toBe(false)
      prov.dispose()
    }

    // 5. >5 redirect hops rejected with REDIRECT_LIMIT_EXCEEDED
    {
      let hops = 0
      const prov = new NapCatProvisioner({
        stateDir: makeTempDir('avenlo-qq-max-hops-'),
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => {
          hops += 1
          return new Response(null, { status: 302, headers: { location: `https://public.example.com/hop-${hops}.zip` } })
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      await expect(prov.install({ assetUrl: 'https://public.example.com/hop-0.zip', expectedSha256: 'a'.repeat(64) })).rejects.toMatchObject({
        code: 'REDIRECT_LIMIT_EXCEEDED',
      })
      expect(hops).toBe(6)
      prov.dispose()
    }

    // 6. Direct assetUrl and directUrl validated through the same guard before any fetch
    for (const badAssetUrl of ['http://public.example.com/a.zip', 'https://127.0.0.1/a.zip', 'https://ghproxy.net/https:/127.0.0.1/a.zip']) {
      let called = false
      const prov = new NapCatProvisioner({
        stateDir: makeTempDir('avenlo-qq-bad-asseturl-'),
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => { called = true; return new Response('', { status: 200 }) },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      await expect(prov.install({ assetUrl: badAssetUrl }), badAssetUrl).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
      expect(called, badAssetUrl).toBe(false)
      prov.dispose()
    }
  })

  it('P1: enforces single-flight install lock and transitions cleanly to cancelled on qq_install_cancel without abort error in lastError', async () => {
    const validZipBuf = makeValidInstallZipBuf()

    // 1. Single-flight install: 2 overlapping installs execute only 1 download
    {
      const stateDir = makeTempDir('avenlo-qq-singleflight-')
      let downloadCalls = 0
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async () => {
          downloadCalls += 1
          await new Promise(r => setTimeout(r, 40))
          return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
        },
        execFileImpl: (file, args, _o, cb) => {
          if (file === 'tar.exe' && args[0] === '-tf') { cb(null, 'NapCat/launcher-user.bat\n', ''); return }
          if (file === 'tar.exe' && args[0] === '-xf') {
            const dest = args[args.indexOf('-C') + 1]
            if (dest) {
              mkdirSync(join(dest, 'NapCat'), { recursive: true })
              writeFileSync(join(dest, 'NapCat', 'launcher-user.bat'), '@echo off\n')
            }
            cb(null, '', '')
            return
          }
          cb(new Error('stub'), '', '')
        },
      })
      const rel = {
        tag_name: 'v4.18.42',
        assets: [{
          name: 'NapCat.Shell.Windows.Node.zip',
          size: validZipBuf.length,
          browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
          digest: `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`,
        }],
      }
      const ports = await allocateClosedEphemeralPortPair()
      const [r1, r2] = await Promise.all([
        prov.install({ release: rel, ...ports }),
        prov.install({ release: rel, ...ports }),
      ])
      expect(r1.ok && r2.ok).toBe(true)
      expect(downloadCalls).toBe(1)
      prov.dispose()
    }

    // 2. qq_install_cancel transitions to cancelled without leaking "The operation was aborted." into lastError
    {
      const stateDir = makeTempDir('avenlo-qq-cancel-clean-')
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        resolveHostIps: async () => ['1.1.1.1'],
        fetchImpl: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          }, { once: true })
        }),
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      const db = new DatabaseSync(':memory:') as SqlDatabaseLike
      const coord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        platform: 'win32',
        provisioner: prov,
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'managed',
          webuiUrl: '',
          webuiToken: null,
          wsUrl: '',
          botQq: '',
          oneBotToken: null,
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })
      const started = await coord.performLoginAction({ action: 'qq_connect' })
      expect(started.ok && started.value.installJob.state === 'running').toBe(true)
      await new Promise(r => setTimeout(r, 20))
      const cancelled = await coord.performLoginAction({ action: 'qq_install_cancel' })
      expect(cancelled.ok).toBe(true)
      await new Promise(r => setTimeout(r, 30))
      const after = await coord.getLoginState()
      expect(after.installJob.state).toBe('cancelled')
      expect(after.napcat.lastError).toBe('')
      expect(prov.lastError).toBe('')
      await coord.dispose()
    }
  })

  it('P1: fails fast (<1s) on immediate child spawn/exit crash, catches post-install start rejection, verifies qq_stop, and parses stdout QR fallback', async () => {
    const stateDir = makeTempDir('avenlo-qq-fastfail-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\n')
    const closedFastFailPort = await allocateClosedEphemeralPort()
    writeFileSync(join(napcatDir, 'config', 'webui.json'), JSON.stringify({ host: '127.0.0.1', port: closedFastFailPort, token: 'tok-12345678' }))

    // 1. Immediate child exit (code 1) aborts 90s start wait in <1s
    {
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        spawnImpl: () => {
          const child = makeFakeChild(6001)
          setTimeout(() => {
            child.stdout?.emit('data', Buffer.from('二维码解码URL: https://ssl.ptlogin2.qq.com/stdout-qr-secret-1\n'))
            child.emit('exit', 1, null)
          }, 15)
          return child
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      const t0 = Date.now()
      const res = await prov.start({ waitMs: 90_000, allowQqRunning: true })
      const elapsed = Date.now() - t0
      expect(res.ok).toBe(false)
      expect(elapsed).toBeLessThan(1000)
      if (!res.ok) {
        expect(res.error).toMatch(/code=1/)
        // Stdout QR parsed in memory and scrubbed from logTail
        expect(prov.getObservedQrUrl()).toBe('https://ssl.ptlogin2.qq.com/stdout-qr-secret-1')
        const tail = res.reason === 'start-failed' || res.reason === 'needs-uac' ? (res.logTail ?? []) : []
        expect(tail.join('\n')).not.toContain('stdout-qr-secret-1')
      }
      prov.dispose()
    }

    // 2. Immediate child spawn 'error' event & exit(0)+startupHint both abort 90s start wait in <1s
    {
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        spawnImpl: () => {
          const child = makeFakeChild(6002)
          setTimeout(() => { child.emit('error', new Error('spawn ENOENT')) }, 10)
          return child
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      const t0 = Date.now()
      const res = await prov.start({ waitMs: 90_000, allowQqRunning: true })
      const elapsed = Date.now() - t0
      expect(res.ok).toBe(false)
      expect(elapsed).toBeLessThan(1000)
      if (!res.ok) expect(res.error).toMatch(/ENOENT/)
      prov.dispose()
    }
    {
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        spawnImpl: () => {
          const child = makeFakeChild(6003)
          setTimeout(() => {
            child.stdout?.emit('data', Buffer.from('QQ installation was not found\n'))
            child.emit('exit', 0, null)
          }, 15)
          return child
        },
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      const t0 = Date.now()
      const res = await prov.start({ waitMs: 90_000, allowQqRunning: true })
      const elapsed = Date.now() - t0
      expect(res.ok).toBe(false)
      expect(elapsed).toBeLessThan(1000)
      if (!res.ok) expect(res.error).toMatch(/未找到 QQ/)
      prov.dispose()
    }

    // 2b. Clean exit(0) from detached Windows .bat wrapper keeps polling until WebUI port opens (~320ms) and preserves startedAt > 0
    {
      const detachedDir = makeTempDir('avenlo-qq-detached-exit0-')
      const detachedNapcatDir = join(detachedDir, 'napcat', '4.18.42')
      mkdirSync(join(detachedNapcatDir, 'config'), { recursive: true })
      writeFileSync(join(detachedNapcatDir, 'launcher-user.bat'), '@echo off\n')
      // Probe an unused ephemeral loopback port, then close and re-bind ~320ms after child clean exit(0)
      const probeServer = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      await new Promise<void>((resolve) => { probeServer.listen(0, '127.0.0.1', () => { resolve() }) })
      const addr = probeServer.address()
      const detachedPort = typeof addr === 'object' && addr ? addr.port : 0
      await new Promise<void>((resolve) => { probeServer.close(() => { resolve() }) })
      writeFileSync(
        join(detachedNapcatDir, 'config', 'webui.json'),
        JSON.stringify({ host: '127.0.0.1', port: detachedPort, token: 'tok-12345678' }),
      )
      const delayedWebui = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      let bindTimer: ReturnType<typeof setTimeout> | null = null
      try {
        const prov = new NapCatProvisioner({
          stateDir: detachedDir,
          platform: 'win32',
          qqCommonPaths: [],
          spawnImpl: () => {
            const child = makeFakeChild(6004)
            setTimeout(() => {
              Object.defineProperty(child, 'exitCode', { value: 0, configurable: true })
              child.emit('exit', 0, null)
            }, 15)
            bindTimer = setTimeout(() => {
              delayedWebui.listen(detachedPort, '127.0.0.1')
            }, 320)
            return child
          },
          execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
        })
        const res = await prov.start({ waitMs: 5_000, allowQqRunning: true })
        expect(res.ok).toBe(true)
        if (res.ok) expect(res.webuiPort).toBe(detachedPort)
        expect(prov.startedAt).toBeGreaterThan(0)
        expect(prov.hasOwnedProcess()).toBe(true)
        prov.dispose()
      } finally {
        if (bindTimer) clearTimeout(bindTimer)
        if (delayedWebui.listening) {
          await new Promise<void>((resolve) => { delayedWebui.close(() => { resolve() }) })
        }
      }
    }

    // 3. Post-install start rejection handled (no unhandledRejection), qq_stop surfaces failure, stdout QR renders SVG
    {
      let unhandledCount = 0
      const onUnhandled = () => { unhandledCount += 1 }
      process.on('unhandledRejection', onUnhandled)
      const db = new DatabaseSync(':memory:') as SqlDatabaseLike
      const prov = new NapCatProvisioner({
        stateDir: makeTempDir('avenlo-qq-post-install-'),
        platform: 'win32',
        qqCommonPaths: [],
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      prov.detectManaged = async () => ({
        installed: false, dir: '', versionDir: '', version: '', managed: true,
        webuiPort: 0, webuiToken: '', webuiHost: '127.0.0.1',
        onebotPort: 0, onebotToken: '', onebotHost: '127.0.0.1',
        running: false, launcher: '', asset: '', assetKind: 'shell',
      })
      prov.install = async () => ({
        ok: true, alreadyInstalled: false, installed: true, dir: napcatDir, versionDir: napcatDir, version: '4.18.42',
        managed: true, webuiPort: 6099, webuiToken: 'tok-12345678', webuiHost: '127.0.0.1',
        onebotPort: 3001, onebotToken: 'ob-12345678', onebotHost: '127.0.0.1',
        running: false, launcher: 'launcher-user.bat', asset: 'NapCat.Shell.zip', assetKind: 'shell',
      })
      prov.start = async () => { throw new Error('unexpected launcher boom') }
      prov.stop = async () => ({ ok: false, stopped: false, error: 'NapCat 停止未完成：端口仍在监听' })

      const coord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        platform: 'win32',
        provisioner: prov,
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'managed',
          webuiUrl: '',
          webuiToken: null,
          wsUrl: '',
          botQq: '',
          oneBotToken: null,
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })
      try {
        await coord.performLoginAction({ action: 'qq_connect' })
        await new Promise(r => setTimeout(r, 40))
        expect(unhandledCount).toBe(0)
        const afterInstall = await coord.getLoginState()
        expect(afterInstall.installJob.state).toBe('done')
        expect(afterInstall.napcat.lastErrorCode).toBe('start-failed')
        expect(afterInstall.napcat.lastError).toMatch(/unexpected launcher boom/)

        const stopRes = await coord.performLoginAction({ action: 'qq_stop' })
        expect(stopRes.ok).toBe(false)
        if (!stopRes.ok) {
          expect(stopRes.code).toBe('UNAVAILABLE')
          expect(stopRes.message).toMatch(/端口仍在监听/)
        }

        // Stdout QR fallback when WebUI getQr fails with QRCode Get Error
        prov.detectManaged = async () => ({
          installed: true, dir: napcatDir, versionDir: napcatDir, version: '4.18.42', managed: true,
          webuiPort: 6099, webuiToken: 'tok-12345678', webuiHost: '127.0.0.1',
          onebotPort: 3001, onebotToken: 'ob-12345678', onebotHost: '127.0.0.1',
          running: true, launcher: 'launcher-user.bat', asset: 'NapCat.Shell.zip', assetKind: 'shell',
        })
        prov.getObservedQrUrl = () => 'https://ssl.ptlogin2.qq.com/from-stdout-fallback'
        const coord2 = new QqLoginCoordinator({
          stateDir,
          sql: db,
          platform: 'win32',
          provisioner: prov,
          createWebui: ({ baseUrl, token }) => new NapCatWebUI({
            baseUrl,
            token,
            fetchImpl: async (input) => {
              const path = new URL(typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)).pathname
              if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'c1' } })
              if (path === '/api/QQLogin/GetQQLoginQrcode') return jsonResponse({ code: -1, message: 'QRCode Get Error', data: null })
              if (path === '/api/QQLogin/GetQuickLoginListNew') return jsonResponse({ code: 0, data: [] })
              return jsonResponse({ code: 0, data: {} })
            },
          }),
          getConfig: () => ({
            safetyAcknowledged: true,
            onebotMode: 'managed',
            webuiUrl: '',
            webuiToken: null,
            wsUrl: '',
            botQq: '',
            oneBotToken: null,
          }),
          updateConfig: () => undefined,
          onQqAuthenticated: () => undefined,
        })
        const fb = await coord2.performLoginAction({ action: 'qq_connect' })
        expect(fb.ok).toBe(true)
        if (fb.ok) {
          expect(fb.value.login.phase).toBe('waiting_qrcode')
          expect(fb.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
        }
        await coord2.dispose()
      } finally {
        process.off('unhandledRejection', onUnhandled)
        await coord.dispose()
      }
    }
  })

  it('P1: does not mark bare WS connectivity as logged in, implements real qq_switch_account, and hydrates/clears napcat.mirrorBase', async () => {
    const db = new DatabaseSync(':memory:') as SqlDatabaseLike
    const stateDir = makeTempDir('avenlo-qq-switch-')

    // 1. Bare WS connectivity (isGatewayConnected: () => true) MUST NOT falsely mark isLogin=true
    {
      const coord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        isGatewayConnected: () => true,
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'external',
          webuiUrl: '',
          webuiToken: null,
          mirrorBase: 'https://ghproxy.net',
          wsUrl: 'ws://127.0.0.1:3001',
          botQq: '246813579',
          oneBotToken: null,
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })
      const st = await coord.getLoginState()
      expect(st.login.isLogin).toBe(false)
      expect(st.login.phase).toBe('idle')
      expect(st.napcat.running).toBe(true)
      expect(st.napcat.mirrorBase).toBe('https://ghproxy.net')

      const conn = await coord.performLoginAction({ action: 'qq_connect' })
      expect(conn.ok && !conn.value.login.isLogin).toBe(true)
      const polled = await coord.performLoginAction({ action: 'qq_poll' })
      expect(polled.ok && !polled.value.login.isLogin).toBe(true)
      await coord.dispose()
    }

    // 2. Managed qq_switch_account: disconnects gateway, logs out WebUI, stops old process, clears stale QR, starts fresh QR
    {
      let disconnected = 0
      let stopped = 0
      let started = 0
      let clearedQr = 0
      let webuiLogoutCalls = 0
      let loggedIn = true
      const prov = new NapCatProvisioner({
        stateDir,
        platform: 'win32',
        qqCommonPaths: [],
        execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
      })
      prov.detectManaged = async () => ({
        installed: true, dir: stateDir, versionDir: stateDir, version: '4.18.42', managed: true,
        webuiPort: 6099, webuiToken: 'tok-12345678', webuiHost: '127.0.0.1',
        onebotPort: 3001, onebotToken: 'ob-12345678', onebotHost: '127.0.0.1',
        running: true, launcher: 'launcher-user.bat', asset: 'NapCat.Shell.zip', assetKind: 'shell',
      })
      prov.stop = async () => { stopped += 1; loggedIn = false; return { ok: true, stopped: true } }
      prov.clearStaleQr = async () => { clearedQr += 1 }
      prov.start = async () => { started += 1; return { ok: true, alreadyRunning: false, pid: 8001, webuiPort: 6099, onebotPort: 3001, launcher: 'launcher-user.bat' } }

      const coord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        platform: 'win32',
        provisioner: prov,
        onDisconnectGateway: () => { disconnected += 1 },
        createWebui: ({ baseUrl, token }) => new NapCatWebUI({
          baseUrl,
          token,
          fetchImpl: async (input) => {
            const path = new URL(typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)).pathname
            if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'c-switch' } })
            if (path === '/api/auth/logout') { webuiLogoutCalls += 1; return jsonResponse({ code: 0, data: null }) }
            if (path === '/api/QQLogin/CheckLoginStatus') return jsonResponse({ code: 0, data: { isLogin: loggedIn, loginPhase: loggedIn ? 'ready' : 'waiting_qrcode' } })
            if (path === '/api/QQLogin/GetQQLoginInfo') return jsonResponse({ code: 0, data: { uin: '111222333', nickname: '旧号' } })
            if (path === '/api/QQLogin/GetQQLoginQrcode') {
              if (loggedIn) return jsonResponse({ code: -1, message: 'QQ Is Logined', data: null })
              return jsonResponse({ code: 0, data: { qrcode: 'https://ssl.ptlogin2.qq.com/switched-fresh-qr' } })
            }
            if (path === '/api/QQLogin/GetQuickLoginListNew') return jsonResponse({ code: 0, data: [] })
            return jsonResponse({ code: 0, data: {} })
          },
        }),
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'managed',
          webuiUrl: '',
          webuiToken: null,
          wsUrl: 'ws://127.0.0.1:3001',
          botQq: '111222333',
          oneBotToken: 'ob-12345678',
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })

      // First establish logged-in session on old account
      const initial = await coord.performLoginAction({ action: 'qq_poll' })
      expect(initial.ok && initial.value.login.isLogin && initial.value.login.maskedUin === '11****33').toBe(true)

      // Now execute real qq_switch_account
      const switched = await coord.performLoginAction({ action: 'qq_switch_account' })
      expect(switched.ok).toBe(true)
      if (switched.ok) {
        expect(switched.value.login.isLogin).toBe(false)
        expect(switched.value.login.phase).toBe('waiting_qrcode')
        expect(switched.value.login.maskedUin).toBe('')
        expect(switched.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
      }
      expect(disconnected).toBe(1)
      expect(webuiLogoutCalls).toBe(1)
      expect(stopped).toBe(1)
      expect(clearedQr).toBe(1)
      expect(started).toBe(1)
      await coord.dispose()
    }

    // 3. External qq_switch_account + mirrorBase hydrate & clearMirrorBase persistence via runtime
    {
      let refreshCalls = 0
      let externalStillLoggedIn = false
      const portDb: AvenloCoreDbPort = {
        dbPath: join(stateDir, 'avenlo-core.sqlite'),
        withRead: (fn, fallback) => { try { return fn(db, sql => db.prepare(sql)) } catch { return fallback } },
        withImmediateTx: fn => fn(db, sql => db.prepare(sql)),
      }
      const rt = createAvenloQqRuntime({ avenloCoreDb: portDb }, { onebotWsUrl: 'ws://127.0.0.1:3001', botQqId: '' })
      try {
        const setMirror = await rt.login.performLoginAction({ action: 'qq_set_mode', mode: 'managed', mirrorBase: 'https://ghproxy.net/' })
        expect(setMirror.ok && setMirror.value.napcat.mirrorBase === 'https://ghproxy.net').toBe(true)
        expect(new QqConfigStore(db).load()?.mirrorBase).toBe('https://ghproxy.net')

        const clearedMirror = await rt.login.performLoginAction({ action: 'qq_set_mode', clearMirrorBase: true })
        expect(clearedMirror.ok && clearedMirror.value.napcat.mirrorBase === '').toBe(true)
        expect(new QqConfigStore(db).load()?.mirrorBase).toBe('')
      } finally {
        await rt.dispose()
      }

      const extCoord = new QqLoginCoordinator({
        stateDir,
        sql: db,
        createWebui: ({ baseUrl, token }) => new NapCatWebUI({
          baseUrl,
          token,
          fetchImpl: async (input) => {
            const path = new URL(typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)).pathname
            if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'c-ext' } })
            if (path === '/api/QQLogin/RefreshQRcode') {
              refreshCalls += 1
              if (externalStillLoggedIn) return jsonResponse({ code: -1, message: 'QQ Is Logined', data: null })
              return jsonResponse({ code: 0, data: { qrcodeurl: 'https://ssl.ptlogin2.qq.com/ext-switch-qr', restarting: false } })
            }
            if (path === '/api/QQLogin/GetQuickLoginListNew') return jsonResponse({ code: 0, data: [] })
            return jsonResponse({ code: 0, data: {} })
          },
        }),
        getConfig: () => ({
          safetyAcknowledged: true,
          onebotMode: 'external',
          webuiUrl: 'http://127.0.0.1:6099',
          webuiToken: 'ext-tok-1234',
          wsUrl: 'ws://127.0.0.1:3001',
          botQq: '246813579',
          oneBotToken: null,
        }),
        updateConfig: () => undefined,
        onQqAuthenticated: () => undefined,
      })
      const extOk = await extCoord.performLoginAction({ action: 'qq_switch_account' })
      expect(refreshCalls).toBe(1)
      expect(extOk.ok && !extOk.value.login.isLogin && extOk.value.login.phase === 'waiting_qrcode').toBe(true)
      expect(extOk.ok && extOk.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)

      externalStillLoggedIn = true
      const extRefused = await extCoord.performLoginAction({ action: 'qq_switch_account' })
      expect(extRefused.ok && !extRefused.value.login.isLogin && extRefused.value.login.phase === 'idle').toBe(true)
      expect(extRefused.ok && extRefused.value.login.error).toMatch(/退出当前账号/)
      await extCoord.dispose()
    }
  })

  it('resolves env and Windows registry system proxies and resumes stalled downloads via HTTP 206 Range', async () => {
    expect(normalizeOutboundProxyUrl('127.0.0.1:7897')).toBe('http://127.0.0.1:7897/')
    expect(parseWindowsProxyServer('https=127.0.0.1:7897;http=127.0.0.1:7898')).toBe('http://127.0.0.1:7897/')
    expect(parseWindowsProxyServer('socks=127.0.0.1:1080')).toBeNull()
    expect(parseContentRange('bytes 131072-1048575/1048576')).toEqual({ start: 131_072, total: 1_048_576 })

    const envRes = await resolveOutboundProxyUrl({ platform: 'win32', env: { HTTPS_PROXY: 'http://127.0.0.1:7897' } })
    expect(envRes).toBe('http://127.0.0.1:7897/')
    const regOn = await resolveOutboundProxyUrl({
      platform: 'win32',
      env: {},
      runExec: async () => ({
        error: null,
        stdout: '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n',
        stderr: '',
      }),
    })
    expect(regOn).toBe('http://127.0.0.1:7897/')
    const regOff = await resolveOutboundProxyUrl({
      platform: 'win32',
      env: {},
      runExec: async () => ({
        error: null,
        stdout: '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n',
        stderr: '',
      }),
    })
    expect(regOff).toBeNull()

    // HTTP 206 Range resume on mid-stream stall preserves first chunk and produces valid complete ZIP
    const stateDir = makeTempDir('avenlo-qq-range-resume-')
    const fullZip = makeValidInstallZipBuf(1024 * 1024 + 128, 0x33)
    const splitAt = 128 * 1024
    let downloadAttempts = 0
    const seenRanges: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      if (url.includes('releases/latest')) {
        return jsonResponse({
          tag_name: 'v4.18.42',
          assets: [{
            name: 'NapCat.Shell.Windows.Node.zip',
            size: fullZip.length,
            browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
            digest: `sha256:${createHash('sha256').update(fullZip).digest('hex')}`,
          }],
        })
      }
      if (url.startsWith('https://github.com/NapNeko/NapCatQQ/releases/download/')) {
        downloadAttempts += 1
        const hdrs = new Headers(init?.headers)
        const range = hdrs.get('range') ?? ''
        seenRanges.push(range)
        if (downloadAttempts === 1) {
          let emitted = false
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (!emitted) {
                emitted = true
                controller.enqueue(new Uint8Array(fullZip.subarray(0, splitAt)))
                return
              }
              await new Promise(r => setTimeout(r, 40))
              controller.error(new Error('socket hang up'))
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-length': String(fullZip.length) } })
        }
        expect(range).toBe(`bytes=${splitAt}-`)
        const rest = fullZip.subarray(splitAt)
        return new Response(new Uint8Array(rest), {
          status: 206,
          headers: {
            'content-length': String(rest.length),
            'content-range': `bytes ${splitAt}-${fullZip.length - 1}/${fullZip.length}`,
          },
        })
      }
      return new Response('not found', { status: 404 })
    }
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      fetchImpl,
      resolveHostIps: async () => ['1.1.1.1'],
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'tar.exe' && args[0] === '-tf') { cb(null, 'NapCat.Shell/launcher-user.bat\n', ''); return }
        if (file === 'tar.exe' && args[0] === '-xf') {
          const destDir = args[args.indexOf('-C') + 1] ?? ''
          mkdirSync(join(destDir, 'NapCat.Shell'), { recursive: true })
          writeFileSync(join(destDir, 'NapCat.Shell', 'launcher-user.bat'), '@echo off\n')
          cb(null, '', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })
    const res = await prov.install({ stallMs: 1_000, ...(await allocateClosedEphemeralPortPair()) })
    expect(res.ok).toBe(true)
    expect(downloadAttempts).toBe(2)
    expect(seenRanges).toEqual(['', `bytes=${splitAt}-`])
    prov.dispose()
  })
})
