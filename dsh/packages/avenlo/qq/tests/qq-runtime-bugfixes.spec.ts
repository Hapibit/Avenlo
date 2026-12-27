import { EventEmitter } from 'node:events'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchBiliVideoFrames } from '../src/bili-frame-watcher.ts'
import { streamToFileWithStallGuard } from '../src/napcat-installer.ts'
import {
  ensureNapcatTokens,
  readNapcatConfigFiles,
} from '../src/napcat-provisioner-helpers.ts'
import { allocateClosedEphemeralPortPair } from './port-test-helper.ts'
import { openProxiedHttpsRequest } from '../src/napcat-proxy.ts'
import {
  asQqUserId,
  BILI_RISK_BACKOFF_MS,
  CompanionSurfLedger,
  NapCatProvisioner,
  type NapCatStartResult,
  NapCatWebUI,
  QqChatService,
  QqLoginCoordinator,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  runIdleSurfTick,
  type SqlDatabaseLike,
} from '../src/runtime.ts'

const tempDirs: string[] = []
const closeCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackServer(server: HttpServer | HttpsServer | NetServer): void {
  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
  })
  closeCallbacks.push(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    if (!server.listening) { resolve(); return }
    server.close(() => { resolve() })
  }))
}

async function listenLoopback(server: HttpServer | HttpsServer | NetServer): Promise<number> {
  trackServer(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  return addr.port
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakeChild(pid: number): ChildProcess {
  const ee = new EventEmitter() as ChildProcess
  Object.defineProperty(ee, 'pid', { value: pid, configurable: true })
  Object.defineProperty(ee, 'exitCode', { value: null, writable: true, configurable: true })
  Object.defineProperty(ee, 'stdout', { value: new EventEmitter(), configurable: true })
  Object.defineProperty(ee, 'stderr', { value: new EventEmitter(), configurable: true })
  return ee
}

// Pure-Node ephemeral X.509 v3 self-signed EC P-256 cert for 127.0.0.1 / localhost (no static private keys on disk).
function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len])
  const bytes: number[] = []
  let rem = len
  while (rem > 0) {
    bytes.unshift(rem & 0xff)
    rem >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}

function derSeq(...parts: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts))
}

function derOid(nums: readonly number[]): Buffer {
  const first = (nums[0] ?? 0) * 40 + (nums[1] ?? 0)
  const out: number[] = [first]
  for (let i = 2; i < nums.length; i += 1) {
    let val = nums[i] ?? 0
    const enc: number[] = [val & 0x7f]
    val >>= 7
    while (val > 0) {
      enc.unshift(0x80 | (val & 0x7f))
      val >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derInt(buf: Buffer): Buffer {
  const needPad = buf.length === 0 || (buf[0] ?? 0) >= 0x80
  return derTag(0x02, needPad ? Buffer.concat([Buffer.from([0x00]), buf]) : buf)
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]))
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0')
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mi = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function generateEphemeralLoopbackCert(): { readonly key: string; readonly cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])) // ecdsa-with-SHA256
  const cn = derSeq(derTag(0x31, derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from('localhost', 'utf8')))))
  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + 86_400_000)
  const basicConstraints = derSeq(
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  )
  const sanValue = derSeq(
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  )
  const sanExt = derSeq(derOid([2, 5, 29, 17]), derTag(0x04, sanValue))
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(Buffer.from([1])),
    sigAlg,
    cn,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    cn,
    spki,
    derTag(0xa3, derSeq(basicConstraints, sanExt)),
  )
  const sig = cryptoSign('sha256', tbs, privateKey)
  const certDer = derSeq(tbs, sigAlg, derBitString(sig))
  const certB64 = certDer.toString('base64').match(/.{1,64}/gu)?.join('\n') ?? ''
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`,
  }
}

async function readIncomingText(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString('utf8')
}

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    const close = closeCallbacks.pop()
    if (close) await close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Bug 1 [P1]: streamToFileWithStallGuard avoids deadlock on already-closed/destroyed WriteStream', () => {
  it('rejects promptly without deadlocking when destFile fails open (EISDIR) both before and during streaming', async () => {
    const dir = makeTempDir('avenlo-qq-stream-eisdir-')

    // Case A: WriteStream emits EISDIR and closes/destroys before the source yields its first chunk
    const delayedSource = (async function* (): AsyncGenerator<Buffer> {
      await new Promise((resolve) => { setTimeout(resolve, 40) })
      yield Buffer.from('chunk-after-open-fail')
    })()

    await expect(
      streamToFileWithStallGuard(delayedSource, dir, 100, 0, false, () => undefined, () => undefined),
    ).rejects.toThrow()

    // Case B: source yields synchronously before fs.open resolves, then finished(out) rejects with EISDIR on destroyed stream
    const immediateSource = (async function* (): AsyncGenerator<Buffer> {
      yield Buffer.from('immediate-chunk')
    })()

    await expect(
      streamToFileWithStallGuard(immediateSource, dir, 100, 0, false, () => undefined, () => undefined),
    ).rejects.toThrow()
  })

  it('flushes partial bytes cleanly to disk for HTTP 206 resume when source throws mid-stream', async () => {
    const dir = makeTempDir('avenlo-qq-stream-flush-')
    const destFile = join(dir, 'download.zip.part')
    const payload = Buffer.alloc(96 * 1024, 0x5a)

    const failingSource = (async function* (): AsyncGenerator<Buffer> {
      yield payload
      throw new Error('upstream connection reset')
    })()

    await expect(
      streamToFileWithStallGuard(failingSource, destFile, payload.length * 2, 0, false, () => undefined, () => undefined),
    ).rejects.toThrow('upstream connection reset')

    expect(statSync(destFile).size).toBe(payload.length)
    expect(readFileSync(destFile).equals(payload)).toBe(true)
  })
})

describe('Bug 2 [P1]: QqLoginCoordinator qq_switch_account handles webui.logout() failures and resets state on failure/abort', () => {
  function setupManagedSwitchTest(opts: {
    readonly logoutFails?: boolean
    readonly stopImpl: () => Promise<{ readonly ok: boolean; readonly stopped: boolean; readonly error?: string }>
    readonly startImpl: () => Promise<NapCatStartResult>
  }) {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const stateDir = makeTempDir('avenlo-qq-switch-fix-')
    const warnings: string[] = []
    const createdWebuis: NapCatWebUI[] = []
    let loggedIn = true
    let stoppedCount = 0
    let clearedQrCount = 0

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    prov.detectManaged = async () => ({
      installed: true,
      dir: stateDir,
      versionDir: stateDir,
      version: '4.18.42',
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
    prov.stop = async () => {
      stoppedCount += 1
      const res = await opts.stopImpl()
      if (res.ok) loggedIn = false
      return res
    }
    prov.clearStaleQr = async () => { clearedQrCount += 1 }
    prov.start = opts.startImpl

    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: prov,
      log: { warn: (msg) => { warnings.push(msg) } },
      createWebui: ({ baseUrl, token }) => {
        const ui = new NapCatWebUI({
          baseUrl,
          token,
          fetchImpl: async (input) => {
            const path = new URL(typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)).pathname
            if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'cred-1' } })
            if (path === '/api/auth/logout') return jsonResponse({ code: 0, data: null })
            if (path === '/api/QQLogin/CheckLoginStatus') {
              return jsonResponse({ code: 0, data: { isLogin: loggedIn, loginPhase: loggedIn ? 'ready' : 'waiting_qrcode' } })
            }
            if (path === '/api/QQLogin/GetQQLoginInfo') {
              return jsonResponse({ code: 0, data: { uin: '111222333', nickname: '旧号' } })
            }
            if (path === '/api/QQLogin/GetQQLoginQrcode') {
              if (loggedIn) return jsonResponse({ code: -1, message: 'QQ Is Logined', data: null })
              return jsonResponse({ code: 0, data: { qrcode: 'https://ssl.ptlogin2.qq.com/fresh-after-logout-err' } })
            }
            if (path === '/api/QQLogin/GetQuickLoginListNew') return jsonResponse({ code: 0, data: [] })
            return jsonResponse({ code: 0, data: {} })
          },
        })
        if (opts.logoutFails) {
          ui.logout = async () => { throw new Error('ECONNREFUSED logout failed') }
        }
        createdWebuis.push(ui)
        return ui
      },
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
    closeCallbacks.push(() => coord.dispose())
    return { coord, warnings, createdWebuis, getStoppedCount: () => stoppedCount, getClearedQrCount: () => clearedQrCount }
  }

  it('catches webui.logout() failure, disposes old WebUI, logs warning, and completes switch to fresh QR', async () => {
    const harness = setupManagedSwitchTest({
      logoutFails: true,
      stopImpl: async () => ({ ok: true, stopped: true }),
      startImpl: async () => ({ ok: true, alreadyRunning: false, pid: 9001, webuiPort: 6099, onebotPort: 3001, launcher: 'launcher-user.bat' }),
    })

    const initial = await harness.coord.performLoginAction({ action: 'qq_poll' })
    expect(initial.ok && initial.value.login.isLogin).toBe(true)
    const oldWebui = harness.createdWebuis[0]
    expect(oldWebui?.disposed).toBe(false)

    const switched = await harness.coord.performLoginAction({ action: 'qq_switch_account' })
    expect(switched.ok).toBe(true)
    if (switched.ok) {
      expect(switched.value.login.phase).toBe('waiting_qrcode')
      expect(switched.value.login.isLogin).toBe(false)
      expect(switched.value.login.maskedUin).toBe('')
      expect(switched.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    }
    expect(oldWebui?.disposed).toBe(true)
    expect(harness.warnings.some(w => w.includes('webui logout'))).toBe(true)
    expect(harness.getStoppedCount()).toBe(1)
    expect(harness.getClearedQrCount()).toBe(1)
  })

  it('resets switchingAccount and loginPhase cleanly when stop fails or throws, or start is aborted/cancelled', async () => {
    // 1. stop() returns ok:false after logout throws
    const failStop = setupManagedSwitchTest({
      logoutFails: true,
      stopImpl: async () => ({ ok: false, stopped: false, error: 'port busy' }),
      startImpl: async () => ({ ok: true, alreadyRunning: false, pid: 9002, webuiPort: 6099, onebotPort: 3001, launcher: 'launcher-user.bat' }),
    })
    await failStop.coord.performLoginAction({ action: 'qq_poll' })
    const resStopFail = await failStop.coord.performLoginAction({ action: 'qq_switch_account' })
    expect(resStopFail.ok).toBe(false)
    expect(failStop.createdWebuis[0]?.disposed).toBe(true)
    const stAfterStopFail = await failStop.coord.getLoginState()
    expect(stAfterStopFail.login.phase).toBe('idle')
    expect(stAfterStopFail.login.maskedUin).toBe('11****33')

    // 2. start() returns cancelled
    const cancelledStart = setupManagedSwitchTest({
      stopImpl: async () => ({ ok: true, stopped: true }),
      startImpl: async () => ({ ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }),
    })
    await cancelledStart.coord.performLoginAction({ action: 'qq_poll' })
    const resCancelled = await cancelledStart.coord.performLoginAction({ action: 'qq_switch_account' })
    expect(resCancelled.ok).toBe(true)
    const stAfterCancel = await cancelledStart.coord.getLoginState()
    expect(stAfterCancel.login.phase).toBe('idle')
    expect(stAfterCancel.login.maskedUin).toBe('11****33')

    // 3. stop() throws unexpectedly
    const throwingStop = setupManagedSwitchTest({
      stopImpl: async () => { throw new Error('unexpected taskkill crash') },
      startImpl: async () => ({ ok: true, alreadyRunning: false, pid: 9003, webuiPort: 6099, onebotPort: 3001, launcher: 'launcher-user.bat' }),
    })
    await throwingStop.coord.performLoginAction({ action: 'qq_poll' })
    const resThrow = await throwingStop.coord.performLoginAction({ action: 'qq_switch_account' })
    expect(resThrow.ok).toBe(false)
    const stAfterThrow = await throwingStop.coord.getLoginState()
    expect(stAfterThrow.login.phase).toBe('idle')
    expect(stAfterThrow.login.maskedUin).toBe('11****33')
  })
})

describe('Bug 3 [P1]: openProxiedHttpsRequest uses TLS httpsRequest for https:// proxies and httpRequest for http:// proxies', () => {
  it('initiates a TLS handshake on https:// proxies, rejects untrusted certs, and tunnels HTTPS end-to-end with Proxy-Authorization', async () => {
    const { key, cert } = generateEphemeralLoopbackCert()

    // 1. Raw TCP wire check: https:// proxy URL MUST emit TLS ClientHello (0x16), not plaintext "CONNECT "
    let firstByte = -1
    const rawProbe = createNetServer((socket) => {
      socket.once('data', (chunk) => {
        firstByte = chunk[0] ?? -1
        socket.destroy()
      })
    })
    const probePort = await listenLoopback(rawProbe)
    await expect(
      openProxiedHttpsRequest(
        new URL('https://127.0.0.1:443/probe'),
        `https://127.0.0.1:${probePort}/`,
        {},
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow()
    expect(firstByte).toBe(0x16)

    // 2. Real HTTPS origin server
    const targetServer = createHttpsServer({ key, cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`ok:${req.url ?? ''}:${String(req.headers['x-custom'] ?? '')}`)
    })
    const targetPort = await listenLoopback(targetServer)

    // 3. Real HTTPS CONNECT proxy server (TLS-over-TLS): routes virtual `localhost:443` to `targetPort`,
    // making direct bypass physically impossible.
    let observedProxyAuth = ''
    let httpsProxyConnectCount = 0
    const httpsProxy = createHttpsServer({ key, cert })
    httpsProxy.on('connect', (req, clientSocket, head) => {
      httpsProxyConnectCount += 1
      observedProxyAuth = req.headers['proxy-authorization'] ?? ''
      expect(req.url).toBe('localhost:443')
      const upstream = netConnect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => { clientSocket.destroy() })
      clientSocket.on('error', () => { upstream.destroy() })
    })
    const httpsProxyPort = await listenLoopback(httpsProxy)

    // 3a. Without CA, TLS verification on https:// proxy rejects (proving rejectUnauthorized: true)
    await expect(
      openProxiedHttpsRequest(
        new URL('https://localhost/asset.zip'),
        `https://alice:s3cr3t@127.0.0.1:${httpsProxyPort}/`,
        { 'x-custom': 'yes' },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow(/self[- ]signed|certificate|unable to verify/iu)

    // 3b. With trusted CA, full TLS-over-TLS HTTPS proxy CONNECT succeeds and forwards Proxy-Authorization
    const httpsRes = await openProxiedHttpsRequest(
      new URL('https://localhost/asset.zip'),
      `https://alice:s3cr3t@127.0.0.1:${httpsProxyPort}/`,
      { 'x-custom': 'tls-proxy' },
      AbortSignal.timeout(5_000),
      { ca: cert },
    )
    expect(httpsRes.statusCode).toBe(200)
    expect(await readIncomingText(httpsRes)).toBe('ok:/asset.zip:tls-proxy')
    expect(httpsProxyConnectCount).toBe(1)
    expect(observedProxyAuth).toBe(`Basic ${Buffer.from('alice:s3cr3t', 'utf8').toString('base64')}`)

    // 4. Plaintext http:// proxy URL continues to work cleanly via the same virtual authority
    let httpProxyConnectCount = 0
    const httpProxy = createHttpServer()
    httpProxy.on('connect', (req, clientSocket, head) => {
      httpProxyConnectCount += 1
      expect(req.url).toBe('localhost:443')
      const upstream = netConnect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => { clientSocket.destroy() })
      clientSocket.on('error', () => { upstream.destroy() })
    })
    const httpProxyPort = await listenLoopback(httpProxy)

    const httpRes = await openProxiedHttpsRequest(
      new URL('https://localhost/plain.zip'),
      `http://127.0.0.1:${httpProxyPort}/`,
      { 'x-custom': 'http-proxy' },
      AbortSignal.timeout(5_000),
      { ca: cert },
    )
    expect(httpRes.statusCode).toBe(200)
    expect(await readIncomingText(httpRes)).toBe('ok:/plain.zip:http-proxy')
    expect(httpProxyConnectCount).toBe(1)
  })
})

describe('Bug 4 [P1] & Bug 5 [P2]: NapCatProvisioner observedPort persistence and stop() single-flight guard', () => {
  it('Bug 4: persists observedPort to webui.json and prefers manifest.webui.port while owned process is verified running', async () => {
    const stateDir = makeTempDir('avenlo-qq-obs-port-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node')
    mkdirSync(join(napcatDir, 'napcat', 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(napcatDir, 'napcat', 'napcat.mjs'), '// stub\n', 'utf8')
    writeFileSync(join(napcatDir, 'qq.exe'), 'stub', 'utf8')

    // Reserve a closed configured port (never listens during start) and a live observed port
    const tempProbe = createNetServer()
    const configuredPort = await listenLoopback(tempProbe)
    await new Promise<void>((resolve) => { tempProbe.close(() => { resolve() }) })

    const liveWebuiServer = createNetServer()
    const observedPort = await listenLoopback(liveWebuiServer)

    const tokens = await ensureNapcatTokens(napcatDir, { webuiPortStart: configuredPort })
    const webuiFile = tokens.webui.file
    const origPort = tokens.webui.port
    expect(origPort).not.toBe(observedPort)

    writeFileSync(
      join(stateDir, 'napcat.json'),
      JSON.stringify({
        version: '4.18.42',
        dir: napcatDir,
        versionDir: napcatDir,
        asset: 'NapCat.Shell.Windows.Node.zip',
        webui: { host: '127.0.0.1', port: origPort, token: tokens.webui.token },
        onebot: { host: '127.0.0.1', port: tokens.onebot.port, token: tokens.onebot.token },
      }),
      'utf8',
    )

    const fakeChild = makeFakeChild(51_234)
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(null, '', '') },
      spawnImpl: () => {
        setTimeout(() => {
          fakeChild.stdout?.emit('data', Buffer.from(`[WebUi] WebUi User Panel Url: http://127.0.0.1:${observedPort}/webui\n`))
        }, 20)
        return fakeChild
      },
    })

    const started = await prov.start({ waitMs: 3_000 })
    expect(started.ok).toBe(true)
    if (started.ok) expect(started.webuiPort).toBe(observedPort)

    // 1. Managed webui.json on disk was atomically updated to observedPort
    const diskWebui = JSON.parse(readFileSync(webuiFile, 'utf8')) as { port: number; token: string }
    expect(diskWebui.port).toBe(observedPort)
    expect(diskWebui.token).toBe(tokens.webui.token)

    // 2. Subsequent detectManaged targets the live observedPort
    const detected1 = await prov.detectManaged({ force: true })
    expect(detected1.webuiPort).toBe(observedPort)
    expect(detected1.running).toBe(true)

    // 3. Even if webui.json is reverted to the stale configured port while the owned process is verified running,
    // detectManaged prefers manifest.webui.port (observedPort)
    writeFileSync(webuiFile, JSON.stringify({ host: '127.0.0.1', port: origPort, token: tokens.webui.token }), 'utf8')
    const detected2 = await prov.detectManaged({ force: true })
    expect(detected2.webuiPort).toBe(observedPort)
    expect(detected2.running).toBe(true)

    // 4. Direct readNapcatConfigFiles helper check
    const manifest = JSON.parse(readFileSync(join(stateDir, 'napcat.json'), 'utf8')) as Record<string, unknown>
    expect(readNapcatConfigFiles(napcatDir, manifest).webuiPort).toBe(origPort)
    expect(readNapcatConfigFiles(napcatDir, manifest, undefined, { preferManifestWebuiPort: true }).webuiPort).toBe(observedPort)
    prov.dispose()
  })

  it('Bug 5: deduplicates concurrent stop() calls via single-flight promise and clears after settlement', async () => {
    const stateDir = makeTempDir('avenlo-qq-stop-sf-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node')
    mkdirSync(join(napcatDir, 'napcat', 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(napcatDir, 'napcat', 'napcat.mjs'), '// stub\n', 'utf8')
    writeFileSync(join(napcatDir, 'qq.exe'), 'stub', 'utf8')

    const liveSockets = new Set<Socket>()
    const liveServer = createNetServer((socket) => {
      liveSockets.add(socket)
      socket.once('close', () => { liveSockets.delete(socket) })
    })
    const livePort = await listenLoopback(liveServer)
    const tokens = await ensureNapcatTokens(napcatDir, await allocateClosedEphemeralPortPair())
    writeFileSync(tokens.webui.file, JSON.stringify({ host: '127.0.0.1', port: livePort, token: tokens.webui.token }), 'utf8')

    const fakeChild = makeFakeChild(61_234)
    let taskkillCalls = 0
    let releaseTaskkill: (() => void) | null = null

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (file, _args, _opts, cb) => {
        if (file.toLowerCase() === 'taskkill.exe') {
          taskkillCalls += 1
          releaseTaskkill = () => {
            Object.defineProperty(fakeChild, 'exitCode', { value: 0, writable: true, configurable: true })
            for (const s of liveSockets) s.destroy()
            liveSockets.clear()
            liveServer.close(() => { cb(null, 'SUCCESS', '') })
          }
          return
        }
        cb(null, '', '')
      },
      spawnImpl: () => fakeChild,
    })

    const started = await prov.start({ waitMs: 3_000 })
    expect(started.ok).toBe(true)

    const p1 = prov.stop(5_000)
    const p2 = prov.stop(5_000)
    const p3 = prov.stop(5_000)
    expect(p1).toBe(p2)
    expect(p2).toBe(p3)

    // Wait for performStop to reach taskkill.exe
    for (let i = 0; i < 40 && !releaseTaskkill; i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10) })
    }
    expect(taskkillCalls).toBe(1)
    expect(releaseTaskkill).not.toBeNull()

    // Calling dispose() while stop() is in-flight must not break single-flight cleanup
    prov.dispose()
    const finishKill: () => void = releaseTaskkill ?? (() => undefined)
    finishKill()

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual({ ok: true, stopped: true })
    expect(r2).toEqual(r1)
    expect(r3).toEqual(r1)
    expect(taskkillCalls).toBe(1)

    // After settlement, a subsequent stop() creates a fresh call rather than returning the old promise
    const p4 = prov.stop(1_000)
    expect(p4).not.toBe(p1)
    const r4 = await p4
    expect(r4).toEqual({ ok: true, stopped: false })
  })
})

describe('Bug 6 [P2]: sendManualMessage and upsertPeerProfile preserve resolved peer display names', () => {
  it('preserves existing display names in im_peer_profiles and resolves qq_contacts_cache names before falling back to targetId', async () => {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const sentPayloads: Array<{ readonly targetType: string; readonly targetId: string }> = []
    const stubClient = new QqOneBotClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '10001' })
    vi.spyOn(stubClient, 'status', 'get').mockReturnValue('connected')
    vi.spyOn(stubClient, 'sendSegments').mockImplementation(async (target) => {
      sentPayloads.push(target)
      return { message_id: `m-${sentPayloads.length}` }
    })
    vi.spyOn(stubClient, 'getFriendList').mockResolvedValue([{ userId: '777888', nickname: '大明', remark: '', displayName: '大明' }])
    vi.spyOn(stubClient, 'getGroupList').mockResolvedValue([{ groupId: '999000', groupName: '研发讨论群', memberCount: 12 }])

    const chat = new QqChatService({
      sql: db,
      memory,
      rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => stubClient,
      getBotQq: () => '10001',
      isSilent: () => false,
      nowMs: () => 1_700_000_000_000,
    })

    // 1. Existing resolved nickname in im_peer_profiles must NOT be overwritten by raw numeric ID or empty string
    memory.upsertPeerProfile({
      scopeKey: 'social_dm:qq:555666',
      surface: 'dm',
      externalId: asQqUserId('555666'),
      nicknameOrTitle: '小红',
      nowMs: 1_700_000_000_000,
    })
    memory.upsertPeerProfile({
      scopeKey: 'social_dm:qq:555666',
      surface: 'dm',
      externalId: asQqUserId('555666'),
      nicknameOrTitle: '555666',
      nowMs: 1_700_000_001_000,
    })
    memory.upsertPeerProfile({
      scopeKey: 'social_dm:qq:555666',
      surface: 'dm',
      externalId: asQqUserId('555666'),
      nicknameOrTitle: '',
      nowMs: 1_700_000_002_000,
    })
    expect(memory.listIsolatedPeerProfiles().find(p => p.scopeKey === 'social_dm:qq:555666')?.nicknameOrTitle).toBe('小红')

    // Sending a manual message to 555666 without a contacts-cache row still preserves '小红'
    const resExisting = await chat.sendManualMessage({ targetType: 'private', targetId: '555666', text: '在吗' })
    expect(resExisting.ok).toBe(true)
    expect(memory.listIsolatedPeerProfiles().find(p => p.scopeKey === 'social_dm:qq:555666')?.nicknameOrTitle).toBe('小红')

    // Updating to a new real display name DOES update the profile
    memory.upsertPeerProfile({
      scopeKey: 'social_dm:qq:555666',
      surface: 'dm',
      externalId: asQqUserId('555666'),
      nicknameOrTitle: '小红同学',
      nowMs: 1_700_000_003_000,
    })
    expect(memory.listIsolatedPeerProfiles().find(p => p.scopeKey === 'social_dm:qq:555666')?.nicknameOrTitle).toBe('小红同学')

    // 2. Synced contacts in qq_contacts_cache populate im_peer_profiles with cached display_name on first manual send
    const synced = await chat.syncContacts()
    expect(synced.ok).toBe(true)
    const resCachedDm = await chat.sendManualMessage({ targetType: 'private', targetId: '777888', text: '你好大明' })
    const resCachedGroup = await chat.sendManualMessage({ targetType: 'group', targetId: '999000', text: '大家好' })
    expect(resCachedDm.ok && resCachedGroup.ok).toBe(true)
    const profiles = memory.listIsolatedPeerProfiles()
    expect(profiles.find(p => p.scopeKey === 'social_dm:qq:777888')?.nicknameOrTitle).toBe('大明')
    expect(profiles.find(p => p.scopeKey === 'social_group:qq:999000')?.nicknameOrTitle).toBe('研发讨论群')

    // 3. Completely unknown target still falls back to targetId cleanly
    const resUnknown = await chat.sendManualMessage({ targetType: 'private', targetId: '123456', text: '陌生人消息' })
    expect(resUnknown.ok).toBe(true)
    expect(memory.listIsolatedPeerProfiles().find(p => p.scopeKey === 'social_dm:qq:123456')?.nicknameOrTitle).toBe('123456')
  })
})

describe('Bug 7 [P2]: watchBiliVideoFrames and runIdleSurfTick propagate Bilibili risk-control codes into 24h backoff', () => {
  const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']

  it('returns riskCode for all Bilibili risk-control codes and HTTP 412 while ignoring ordinary non-risk errors', async () => {
    for (const code of [-352, -412, 10031, 12051, 12015]) {
      const res = await watchBiliVideoFrames({
        bvid: 'BV1RiskCode01',
        title: '风控测试视频',
        author: '测试UP',
        desc: '简介',
        durationSec: 120,
        frameCount: 4,
        resolveHostIps: resolvePublic,
        fetchImpl: async () => jsonResponse({ code, message: 'risk control' }),
      })
      expect(res.watchMode).toBe('metadata_only')
      expect(res.riskCode).toBe(code)
    }

    const http412 = await watchBiliVideoFrames({
      bvid: 'BV1RiskHttp412',
      title: 'HTTP412测试',
      author: '测试UP',
      desc: '简介',
      durationSec: 120,
      frameCount: 4,
      resolveHostIps: resolvePublic,
      fetchImpl: async () => new Response('blocked', { status: 412 }),
    })
    expect(http412.watchMode).toBe('metadata_only')
    expect(http412.riskCode).toBe(-412)

    const nonRisk = await watchBiliVideoFrames({
      bvid: 'BV1NoShot404',
      title: '无雪碧图视频',
      author: '测试UP',
      desc: '简介',
      durationSec: 120,
      frameCount: 4,
      resolveHostIps: resolvePublic,
      fetchImpl: async () => jsonResponse({ code: -404, message: 'not found' }),
    })
    expect(nonRisk.watchMode).toBe('metadata_only')
    expect(nonRisk.riskCode).toBeUndefined()
  })

  it('records 24h Bilibili backoff via surf.recordRiskCode in runIdleSurfTick when videoshot returns a risk-control code', async () => {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const surf = new CompanionSurfLedger(db)
    let fetchCalls = 0
    const nowMs = 10_000_000

    const fetchImpl: typeof fetch = async (input) => {
      fetchCalls += 1
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
      if (url.includes('/x/web-interface/popular')) {
        return jsonResponse({
          code: 0,
          data: {
            list: [{ bvid: 'BV1RiskShot01', title: '风控抽帧测试', desc: '测试简介', duration: 180, owner: { name: 'UP主' } }],
          },
        })
      }
      if (url.includes('/x/player/videoshot')) {
        return jsonResponse({ code: -352, message: '风控校验失败' })
      }
      return jsonResponse({ code: -404 }, 404)
    }

    const tick1 = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 4,
      fetchImpl,
      resolveHostIps: resolvePublic,
      nowMs,
    })
    expect(tick1).toEqual({ surfed: false, reason: 'bilibili_api_code:-352' })
    expect(surf.getPausedUntilMs('bilibili')).toBe(nowMs + BILI_RISK_BACKOFF_MS)
    expect(surf.listRecentEntries(10)).toHaveLength(0)

    const callsAfterFirst = fetchCalls
    const tick2 = await runIdleSurfTick({
      surf,
      focusState: 'L2_IDLE_TRANSITION',
      frameCount: 4,
      fetchImpl,
      resolveHostIps: resolvePublic,
      nowMs: nowMs + 60_000,
    })
    expect(tick2).toEqual({ surfed: false, reason: 'platform_risk_backoff_active' })
    expect(fetchCalls).toBe(callsAfterFirst)

    // Backoff expires after 24 hours
    expect(surf.canSurfNow({
      platform: 'bilibili',
      focusState: 'L2_IDLE_TRANSITION',
      nowMs: nowMs + BILI_RISK_BACKOFF_MS + 1,
    })).toEqual({ allowed: true, reason: 'idle_window_open' })
  })
})
