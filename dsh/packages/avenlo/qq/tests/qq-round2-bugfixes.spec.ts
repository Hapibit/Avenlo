import { EventEmitter } from 'node:events'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, globalAgent as httpsGlobalAgent, type Server as HttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractBiliHttpRiskCode } from '../src/bili-frame-watcher.ts'
import { runNapcatInstallPipeline } from '../src/napcat-installer.ts'
import { ensureNapcatTokens } from '../src/napcat-provisioner-helpers.ts'
import { allocateClosedEphemeralPortPair } from './port-test-helper.ts'
import { openPinnedHttpsRequest, openProxiedHttpsRequest } from '../src/napcat-proxy.ts'
import { createQqOwnerAgentBridge, type StructuralBridgeAgent, type StructuralSessionEvent } from '../src/qq-agent-bridge.ts'
import { listEligibleDesktopRoots } from '../src/qq-agent-bridge-helpers.ts'
import {
  asQqUserId,
  BILI_RISK_BACKOFF_MS,
  clearBiliWbiKeyCache,
  CompanionSurfLedger,
  fetchBiliVideoDigest,
  NapCatProvisioner,
  NapCatWebUI,
  QqChatService,
  QqLoginCoordinator,
  QqMemoryAdapter,
  QqOneBotClient,
  QqOutboundRateLimiter,
  resolveQqTurnPrincipal,
  runIdleSurfTick,
  type DshHostContextLike,
  type InboundQqMessage,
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
  return (server.address() as AddressInfo).port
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
  Object.defineProperty(ee, 'kill', { value: () => true, configurable: true })
  return ee
}

interface SyntheticZipEntry {
  readonly name: string
  readonly content?: Buffer | string | undefined
  readonly declaredUncompressedSize?: number | undefined
  readonly unixMode?: number | undefined
}

function buildSyntheticZip(entries: readonly SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const dataBuf = entry.content === undefined
      ? Buffer.alloc(0)
      : (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8'))
    const uncompressedSize = entry.declaredUncompressedSize ?? dataBuf.length
    const externalAttr = entry.unixMode !== undefined ? ((entry.unixMode & 0xffff) << 16) >>> 0 : 0

    const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(uncompressedSize >>> 0, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    dataBuf.copy(local, 30 + nameBuf.length)
    localParts.push(local)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x0314, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(dataBuf.length, 20)
    cd.writeUInt32LE(uncompressedSize >>> 0, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(externalAttr, 38)
    cd.writeUInt32LE(localOffset, 42)
    nameBuf.copy(cd, 46)
    centralParts.push(cd)
    localOffset += local.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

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
  const out: number[] = [(nums[0] ?? 0) * 40 + (nums[1] ?? 0)]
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
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]))
  const cn = derSeq(derTag(0x31, derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from('localhost', 'utf8')))))
  const now = new Date()
  const basicConstraints = derSeq(
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  )
  const sanValue = derSeq(derTag(0x82, Buffer.from('localhost', 'ascii')), derTag(0x87, Buffer.from([127, 0, 0, 1])))
  const sanExt = derSeq(derOid([2, 5, 29, 17]), derTag(0x04, sanValue))
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1])),
    sigAlg,
    cn,
    derSeq(derUtcTime(new Date(now.getTime() - 60_000)), derUtcTime(new Date(now.getTime() + 86_400_000))),
    cn,
    spki,
    derTag(0xa3, derSeq(basicConstraints, sanExt)),
  )
  const sig = cryptoSign('sha256', tbs, privateKey)
  const certB64 = derSeq(tbs, sigAlg, derBitString(sig)).toString('base64').match(/.{1,64}/gu)?.join('\n') ?? ''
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
  clearBiliWbiKeyCache()
  vi.restoreAllMocks()
  while (closeCallbacks.length > 0) {
    const close = closeCallbacks.pop()
    if (close) await close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('A1 [P1]: runNapcatInstallPipeline enforces strict ZIP CD, entry, and post-extraction tree guards', () => {
  const makeBaseInput = (zipBuf: Buffer, runExecImpl: Parameters<typeof runNapcatInstallPipeline>[0]['runExec']) => {
    const dir = makeTempDir('avenlo-qq-a1-')
    return {
      dir,
      input: {
        managedRoot: join(dir, 'managed'),
        manifestPath: join(dir, 'napcat.json'),
        platform: 'win32',
        qqInstalled: false,
        assetUrl: 'https://public.example.com/NapCat.Shell.Windows.Node.zip',
        expectedSha256: createHash('sha256').update(zipBuf).digest('hex'),
        minZipBytes: 16,
        resolveHostIps: async () => ['93.184.216.34'],
        fetchImpl: async () => new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'content-length': String(zipBuf.length) } }),
        runExec: runExecImpl,
        now: () => 1_700_000_000_000,
        report: () => undefined,
      },
    }
  }

  it('rejects remote ZIP symlinks, >2GiB ZIP bombs, deep/control-char entries pre-extract, and unsafe extracted trees post-extract', async () => {
    // 1. Central Directory symlink rejected before listZipEntries / extractZip
    let extractCalled = false
    const symlinkZip = buildSyntheticZip([
      { name: 'NapCat/launcher-user.bat', content: '@echo off\r\n' },
      { name: 'NapCat/config', content: 'C:\\outside', unixMode: 0o120777 },
    ])
    const s1 = makeBaseInput(symlinkZip, async () => {
      extractCalled = true
      return { error: null, stdout: '', stderr: '' }
    })
    await expect(runNapcatInstallPipeline(s1.input)).rejects.toMatchObject({ code: 'UNSAFE_SYMLINK' })
    expect(extractCalled).toBe(false)

    // 2. Central Directory >2GiB ZIP bomb rejected before extractZip
    const bombZip = buildSyntheticZip([
      { name: 'NapCat/a.bin', content: 'x', declaredUncompressedSize: 0x60000000 },
      { name: 'NapCat/b.bin', content: 'x', declaredUncompressedSize: 0x60000000 },
    ])
    const s2 = makeBaseInput(bombZip, async () => {
      extractCalled = true
      return { error: null, stdout: '', stderr: '' }
    })
    await expect(runNapcatInstallPipeline(s2.input)).rejects.toMatchObject({ code: 'ZIP_BOMB_LIMIT' })
    expect(extractCalled).toBe(false)

    // 3. Control char / excessive nesting depth from tar -tf rejected by assertSafeZipEntriesStrict before extractZip
    const benignZip = buildSyntheticZip([{ name: 'NapCat/launcher-user.bat', content: '@echo off\r\n' }])
    const deepEntry = `${Array.from({ length: 26 }, (_, i) => `d${i}`).join('/')}/file.txt`
    for (const badList of ['NapCat/ok\u0007.txt\n', `${deepEntry}\n`]) {
      extractCalled = false
      const s3 = makeBaseInput(benignZip, async (_cmd, args) => {
        if (args[0] === '-tf') return { error: null, stdout: badList, stderr: '' }
        extractCalled = true
        return { error: null, stdout: '', stderr: '' }
      })
      await expect(runNapcatInstallPipeline(s3.input)).rejects.toThrow(/控制字符|层级/)
      expect(extractCalled).toBe(false)
    }

    // 4. Post-extraction unsafe tree (symlink or invalid filename) rejected by verifyExtractedTreeSafe before manifest write
    const outsideTarget = makeTempDir('avenlo-qq-a1-outside-')
    let createdSymlink = false
    const s4 = makeBaseInput(benignZip, async (_cmd, args) => {
      if (args[0] === '-tf') return { error: null, stdout: 'NapCat/launcher-user.bat\n', stderr: '' }
      const dest = args[args.indexOf('-C') + 1] ?? ''
      mkdirSync(join(dest, 'NapCat'), { recursive: true })
      writeFileSync(join(dest, 'NapCat', 'launcher-user.bat'), '@echo off\r\n', 'utf8')
      try {
        symlinkSync(outsideTarget, join(dest, 'NapCat', 'config'))
        createdSymlink = true
      } catch {
        // Fallback when Windows disables unprivileged symlinks: create an invalid trailing-space/deep tree > 24 levels
        let cur = join(dest, 'NapCat')
        for (let i = 0; i < 26; i += 1) {
          cur = join(cur, `d${i}`)
          mkdirSync(cur, { recursive: true })
        }
        writeFileSync(join(cur, 'too-deep.txt'), 'x', 'utf8')
      }
      return { error: null, stdout: '', stderr: '' }
    })
    let postExtractErr: unknown = null
    try {
      await runNapcatInstallPipeline(s4.input)
    } catch (err) {
      postExtractErr = err
    }
    expect(postExtractErr).toBeInstanceOf(Error)
    expect((postExtractErr as Error).message).toMatch(createdSymlink ? /符号链接/ : /层级/)
    expect(existsSync(s4.input.manifestPath)).toBe(false)
    expect(existsSync(join(outsideTarget, 'webui.json'))).toBe(false)
  })
})

describe('A2 [P1]: openPinnedHttpsRequest & openProxiedHttpsRequest disable globalAgent pooling and lock Connection: close', () => {
  it('never pools into https.globalAgent, opens fresh connections, routes proxies through CONNECT, and rejects Connection override', async () => {
    const { key, cert } = generateEphemeralLoopbackCert()
    const observedConnections: string[] = []
    const observedHosts: string[] = []
    let serverSocketCount = 0

    const targetServer = createHttpsServer({ key, cert }, (req, res) => {
      observedConnections.push(req.headers.connection ?? '')
      observedHosts.push(req.headers.host ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`ok:${req.url ?? ''}`)
    })
    targetServer.on('connection', () => { serverSocketCount += 1 })
    const targetPort = await listenLoopback(targetServer)

    // 1. Direct pinned HTTPS: two sequential calls with conflicting case-insensitive Connection headers
    for (const path of ['/direct-1', '/direct-2']) {
      const res = await openPinnedHttpsRequest(
        new URL(`https://localhost:${targetPort}${path}`),
        '127.0.0.1',
        { connection: 'keep-alive', Connection: 'keep-alive', host: 'spoofed.example' },
        AbortSignal.timeout(5_000),
        { ca: cert },
      )
      expect(await readIncomingText(res)).toBe(`ok:${path}`)
    }
    expect(serverSocketCount).toBe(2)
    expect(observedConnections).toEqual(['close', 'close'])
    expect(observedHosts).toEqual([`localhost:${targetPort}`, `localhost:${targetPort}`])
    expect(Object.keys(httpsGlobalAgent.freeSockets)).toHaveLength(0)
    expect(Object.keys(httpsGlobalAgent.sockets)).toHaveLength(0)

    // 2. Proxied HTTPS: still goes through CONNECT tunnel, never pools into globalAgent, locks Connection: close
    let proxyConnectCount = 0
    const httpProxy = createHttpServer()
    httpProxy.on('connect', (req, clientSocket, head) => {
      proxyConnectCount += 1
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
    const proxyPort = await listenLoopback(httpProxy)

    for (const path of ['/proxy-1', '/proxy-2']) {
      const res = await openProxiedHttpsRequest(
        new URL(`https://localhost${path}`),
        `http://127.0.0.1:${proxyPort}/`,
        { connection: 'keep-alive', CONNECTION: 'keep-alive', host: 'evil.example' },
        AbortSignal.timeout(5_000),
        { ca: cert },
      )
      expect(await readIncomingText(res)).toBe(`ok:${path}`)
    }
    expect(proxyConnectCount).toBe(2)
    expect(observedConnections).toEqual(['close', 'close', 'close', 'close'])
    expect(observedHosts.slice(2)).toEqual(['localhost', 'localhost'])
    expect(Object.keys(httpsGlobalAgent.freeSockets)).toHaveLength(0)
    expect(Object.keys(httpsGlobalAgent.sockets)).toHaveLength(0)
  })
})

describe('A3 [P1]: QqLoginCoordinator monotonic authEpoch aborts stale async writes and onQqAuthenticated callbacks', () => {
  function setupCoordinator(opts: {
    readonly onCheckStatus?: () => Promise<Response>
    readonly onGetLoginInfo?: () => Promise<Response>
    readonly onGetQr?: () => Promise<Response>
    readonly onRefreshQr?: () => Promise<Response>
  }) {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const stateDir = makeTempDir('avenlo-qq-a3-')
    const authCallbacks: Array<{ readonly botQq: string }> = []
    let mode: 'managed' | 'external' = 'external'

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    prov.stop = async () => ({ ok: true, stopped: true })
    prov.clearStaleQr = async () => undefined

    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: prov,
      createWebui: ({ baseUrl, token }) => new NapCatWebUI({
        baseUrl,
        token,
        fetchImpl: async (input) => {
          const path = new URL(typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)).pathname
          if (path === '/api/auth/login') return jsonResponse({ code: 0, data: { Credential: 'cred-1' } })
          if (path === '/api/QQLogin/CheckLoginStatus') {
            return opts.onCheckStatus ? opts.onCheckStatus() : jsonResponse({ code: 0, data: { isLogin: true, loginPhase: 'ready' } })
          }
          if (path === '/api/QQLogin/GetQQLoginInfo') {
            return opts.onGetLoginInfo ? opts.onGetLoginInfo() : jsonResponse({ code: 0, data: { uin: '888777666', nickname: '旧账号' } })
          }
          if (path === '/api/QQLogin/GetQQLoginQrcode') {
            return opts.onGetQr ? opts.onGetQr() : jsonResponse({ code: 0, data: { qrcode: 'https://ssl.ptlogin2.qq.com/stale-qr' } })
          }
          if (path === '/api/QQLogin/RefreshQRcode') {
            return opts.onRefreshQr ? opts.onRefreshQr() : jsonResponse({ code: 0, data: { qrcodeurl: 'https://ssl.ptlogin2.qq.com/refreshed-stale' } })
          }
          if (path === '/api/QQLogin/GetQuickLoginListNew') return jsonResponse({ code: 0, data: [{ uin: '888777666', nickname: '旧账号' }] })
          if (path === '/api/OB11Config/GetConfig') return jsonResponse({ code: 0, data: {} })
          return jsonResponse({ code: 0, data: {} })
        },
      }),
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: mode,
        webuiUrl: 'http://127.0.0.1:6099',
        webuiToken: 'tok-epoch-1234',
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: 'ob-epoch-1234',
      }),
      updateConfig: (patch) => { if (patch.onebotMode) mode = patch.onebotMode },
      onQqAuthenticated: (payload) => { authCallbacks.push({ botQq: payload.botQq }) },
    })
    closeCallbacks.push(() => coord.dispose())
    return { coord, authCallbacks }
  }

  it('aborts in-flight pollQqInternal & finalizeQqLogin when qq_stop or dispose runs mid-request', async () => {
    const stopGate: { release: (() => void) | null } = { release: null }
    let onEnteredStop!: () => void
    const enteredStop = new Promise<void>((r) => { onEnteredStop = r })
    const h = setupCoordinator({
      onGetLoginInfo: () => new Promise<Response>((resolveRes) => {
        onEnteredStop()
        stopGate.release = () => {
          resolveRes(jsonResponse({ code: 0, data: { uin: '888777666', nickname: '过期账号' } }))
        }
      }),
    })
    const pollP = h.coord.performLoginAction({ action: 'qq_poll' })
    await enteredStop
    const stopRes = await h.coord.performLoginAction({ action: 'qq_stop' })
    expect(stopRes.ok).toBe(true)
    stopGate.release?.()
    await pollP
    const snap = await h.coord.getLoginState()
    expect(h.authCallbacks).toEqual([])
    expect(snap.login.isLogin).toBe(false)
    expect(snap.login.phase).toBe('idle')
    expect(snap.login.maskedUin).toBe('')
    expect(snap.login.nickname).toBe('')

    const disposeGate: { release: (() => void) | null } = { release: null }
    let onEnteredDispose!: () => void
    const enteredDispose = new Promise<void>((r) => { onEnteredDispose = r })
    const h2 = setupCoordinator({
      onGetLoginInfo: () => new Promise<Response>((resolveRes) => {
        onEnteredDispose()
        disposeGate.release = () => {
          resolveRes(jsonResponse({ code: 0, data: { uin: '999888777', nickname: '已释放账号' } }))
        }
      }),
    })
    const poll2 = h2.coord.performLoginAction({ action: 'qq_poll' })
    await enteredDispose
    await h2.coord.dispose()
    disposeGate.release?.()
    await poll2
    expect(h2.authCallbacks).toEqual([])
  })

  it('aborts in-flight fetchQrAndQuickList & handleQrRefresh when qq_set_mode or qq_switch_account bumps authEpoch', async () => {
    const refreshGate: { release: (() => void) | null } = { release: null }
    let enteredRefresh!: () => void
    const refreshEntered = new Promise<void>((r) => { enteredRefresh = r })
    const h = setupCoordinator({
      onRefreshQr: () => new Promise<Response>((resolveRes) => {
        enteredRefresh()
        refreshGate.release = () => {
          resolveRes(jsonResponse({ code: 0, data: { qrcodeurl: 'https://ssl.ptlogin2.qq.com/stale-refresh' } }))
        }
      }),
    })
    const refreshP = h.coord.performLoginAction({ action: 'qq_qr_refresh' })
    await refreshEntered
    const modeRes = await h.coord.performLoginAction({ action: 'qq_set_mode', mode: 'managed' })
    expect(modeRes.ok).toBe(true)
    refreshGate.release?.()
    await refreshP
    const snap = await h.coord.getLoginState()
    expect(snap.login.qrDataUrl).toBe('')
    expect(snap.login.phase).toBe('idle')

    const switchGate: { release: (() => void) | null } = { release: null }
    let enteredSwitch!: () => void
    const switchEntered = new Promise<void>((r) => { enteredSwitch = r })
    const hSwitch = setupCoordinator({
      onGetLoginInfo: () => new Promise<Response>((resolveRes) => {
        enteredSwitch()
        switchGate.release = () => {
          resolveRes(jsonResponse({ code: 0, data: { uin: '777666555', nickname: '切换前旧号' } }))
        }
      }),
      onRefreshQr: async () => jsonResponse({ code: 0, data: { qrcodeurl: 'https://ssl.ptlogin2.qq.com/new-account-qr' } }),
    })
    const stalePollP = hSwitch.coord.performLoginAction({ action: 'qq_poll' })
    await switchEntered
    const switchRes = await hSwitch.coord.performLoginAction({ action: 'qq_switch_account' })
    expect(switchRes.ok).toBe(true)
    switchGate.release?.()
    await stalePollP
    expect(hSwitch.authCallbacks).toEqual([])
    const snapAfterSwitch = await hSwitch.coord.getLoginState()
    expect(snapAfterSwitch.login.phase).toBe('waiting_qrcode')
    expect(snapAfterSwitch.login.isLogin).toBe(false)
    expect(snapAfterSwitch.login.maskedUin).toBe('')
  })
})

describe('A4 [P1]: NapCatProvisioner start/stop serialization, exit-reconcile ownership, and observedPort stop verification', () => {
  function setupNodeDir(stateDir: string): string {
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node')
    mkdirSync(join(napcatDir, 'napcat', 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'node.exe'), 'stub-node', 'utf8')
    writeFileSync(join(napcatDir, 'index.js'), "import('./napcat/napcat.mjs')\n", 'utf8')
    writeFileSync(join(napcatDir, 'napcat.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(napcatDir, 'napcat', 'napcat.mjs'), 'export {}\n', 'utf8')
    return napcatDir
  }

  it('awaits in-flight stop() before start() spawns a new child and ignores stale reconcileOwnedProcessAfterExit', async () => {
    const stateDir = makeTempDir('avenlo-qq-a4-race-')
    const napcatDir = setupNodeDir(stateDir)
    const server = createNetServer()
    const livePort = await listenLoopback(server)
    const tokens = await ensureNapcatTokens(napcatDir, await allocateClosedEphemeralPortPair())
    writeFileSync(tokens.webui.file, JSON.stringify({ host: '127.0.0.1', port: livePort, token: tokens.webui.token }), 'utf8')

    let spawnSeq = 0
    let stopKillCompleted = false
    const raceGates: { stopKill: (() => void) | null; staleNetstat: (() => void) | null } = {
      stopKill: null,
      staleNetstat: null,
    }
    const children: ChildProcess[] = []

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        spawnSeq += 1
        if (spawnSeq === 2) expect(stopKillCompleted).toBe(true)
        const child = makeFakeChild(8100 + spawnSeq)
        children.push(child)
        return child
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file.toLowerCase() === 'netstat.exe') {
          if (!raceGates.staleNetstat) {
            raceGates.staleNetstat = () => { cb(null, '', '') }
            return
          }
          cb(null, '', '')
          return
        }
        if (file.toLowerCase() === 'taskkill.exe' && args.includes('8101')) {
          raceGates.stopKill = () => {
            stopKillCompleted = true
            Object.defineProperty(children[0]!, 'exitCode', { value: 0, writable: true, configurable: true })
            cb(null, 'SUCCESS', '')
          }
          return
        }
        cb(null, '', '')
      },
    })

    // 1. Start child #1
    const r1 = await prov.start({ waitMs: 2_000 })
    expect(r1.ok).toBe(true)
    expect(prov.startedAt).toBeGreaterThan(0)

    // 2. Trigger child #1 exit -> enters reconcileOwnedProcessAfterExit (stalled on netstat.exe)
    Object.defineProperty(children[0]!, 'exitCode', { value: 1, writable: true, configurable: true })
    children[0]!.emit('exit', 1, null)
    for (let i = 0; i < 30 && !raceGates.staleNetstat; i += 1) await new Promise(r => setTimeout(r, 10))
    expect(raceGates.staleNetstat).not.toBeNull()

    // Reset exitCode to simulate live process for stop() race test, kick off stop(), then call start() concurrently
    Object.defineProperty(children[0]!, 'exitCode', { value: null, writable: true, configurable: true })
    const stopP = prov.stop(100)
    for (let i = 0; i < 30 && !raceGates.stopKill; i += 1) await new Promise(r => setTimeout(r, 10))
    const start2P = prov.start({ waitMs: 2_000 })
    await new Promise(r => setTimeout(r, 25))
    expect(spawnSeq).toBe(1)

    // Finish stop() taskkill -> stop() settles (port still open so ok:false, releasing stopInFlightPromise), then start #2 spawns child #2
    raceGates.stopKill?.()
    await stopP
    const r2 = await start2P
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.pid).toBe(8102)
    const startedAt2 = prov.startedAt
    expect(startedAt2).toBeGreaterThan(0)

    // 3. Stale reconcileOwnedProcessAfterExit from child #1 finishes now -> MUST NOT zero child #2's startedAt!
    raceGates.staleNetstat?.()
    await new Promise(r => setTimeout(r, 30))
    expect(prov.startedAt).toBe(startedAt2)
    expect(prov.hasOwnedProcess()).toBe(true)
    prov.dispose()
  })

  it('includes observedPort in performStop port lookup/close checks and refuses false stopped=true when process or port stays alive', async () => {
    const stateDir = makeTempDir('avenlo-qq-a4-obs-')
    const napcatDir = setupNodeDir(stateDir)
    const closedProbe = createNetServer()
    const configuredPort = await listenLoopback(closedProbe)
    await new Promise<void>((resolve) => { closedProbe.close(() => { resolve() }) })

    const obsSockets = new Set<Socket>()
    const obsServer = createNetServer((s) => { obsSockets.add(s); s.once('close', () => { obsSockets.delete(s) }) })
    const observedPort = await listenLoopback(obsServer)

    const tokens = await ensureNapcatTokens(napcatDir, { webuiPortStart: configuredPort })
    writeFileSync(tokens.webui.file, JSON.stringify({ host: '127.0.0.1', port: configuredPort, token: tokens.webui.token }), 'utf8')

    let wmiVerified = false
    let allowTaskkill = false
    const killedPids: string[] = []
    const fakeChild = makeFakeChild(9501)

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        setTimeout(() => {
          fakeChild.stdout?.emit('data', Buffer.from(`[WebUi] WebUi User Panel Url: http://127.0.0.1:${observedPort}/webui\n`))
        }, 15)
        return fakeChild
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file.toLowerCase() === 'netstat.exe') {
          cb(null, `  TCP    127.0.0.1:${observedPort}   0.0.0.0:0   LISTENING   9599\r\n`, '')
          return
        }
        if (file.toLowerCase() === 'powershell.exe' && args.some(a => a.includes('ProcessId=9599'))) {
          cb(
            null,
            JSON.stringify(wmiVerified
              ? { ProcessId: 9599, ExecutablePath: join(napcatDir, 'node.exe'), CommandLine: `"${join(napcatDir, 'napcat', 'napcat.mjs')}"` }
              : { ProcessId: 9599, ExecutablePath: 'C:\\Windows\\notepad.exe', CommandLine: 'notepad.exe' }),
            '',
          )
          return
        }
        if (file.toLowerCase() === 'taskkill.exe') {
          const pid = args[args.indexOf('/PID') + 1] ?? ''
          if (!allowTaskkill) {
            cb(new Error('Access denied'), '', 'Access denied')
            return
          }
          killedPids.push(pid)
          if (pid === '9599') {
            for (const s of obsSockets) s.destroy()
            obsSockets.clear()
            obsServer.close(() => { cb(null, 'SUCCESS', '') })
            return
          }
          cb(null, 'SUCCESS', '')
          return
        }
        cb(null, '', '')
      },
    })

    // Start succeeds on observedPort, then revert webui.json back to configuredPort while child wrapper exits
    const started = await prov.start({ waitMs: 3_000 })
    expect(started.ok).toBe(true)
    if (started.ok) expect(started.webuiPort).toBe(observedPort)
    // Overwrite both webui.json and manifest to configuredPort so ONLY childState.observedPort knows about observedPort
    writeFileSync(tokens.webui.file, JSON.stringify({ host: '127.0.0.1', port: configuredPort, token: tokens.webui.token }), 'utf8')
    writeFileSync(
      join(stateDir, 'napcat.json'),
      JSON.stringify({ dir: napcatDir, version: '4.18.42', webui: { host: '127.0.0.1', port: configuredPort, token: tokens.webui.token } }),
      'utf8',
    )

    // 1. Unverified PID on observedPort + failing taskkill -> MUST NOT falsely report stopped=true
    const failedStop = await prov.stop(250)
    expect(failedStop.ok).toBe(false)
    expect(failedStop.stopped).toBe(false)
    expect(failedStop.error).toContain(String(observedPort))

    // 2. Once WMI verifies PID 9599 on observedPort and taskkill succeeds -> kills 9599 and closes observedPort cleanly
    wmiVerified = true
    allowTaskkill = true
    const okStop = await prov.stop(2_000)
    expect(okStop).toEqual({ ok: true, stopped: true })
    expect(killedPids).toContain('9599')
    prov.dispose()

    // 3. Mid-start stop() MUST NOT report stopped=true when taskkill fails on the still-alive starting child
    const stateDirFailKill = makeTempDir('avenlo-qq-a4-failkill-')
    const napcatDir2 = setupNodeDir(stateDirFailKill)
    const tokens2 = await ensureNapcatTokens(napcatDir2, { webuiPortStart: configuredPort })
    writeFileSync(tokens2.webui.file, JSON.stringify({ host: '127.0.0.1', port: configuredPort, token: tokens2.webui.token }), 'utf8')
    let spawned2 = false
    const provFailKill = new NapCatProvisioner({
      stateDir: stateDirFailKill,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        spawned2 = true
        return makeFakeChild(9601)
      },
      execFileImpl: (file, _args, _opts, cb) => {
        if (file.toLowerCase() === 'taskkill.exe') {
          cb(new Error('Access denied'), '', 'Access denied')
          return
        }
        cb(null, '', '')
      },
    })
    const startPending = provFailKill.start({ waitMs: 5_000 })
    for (let i = 0; i < 30 && !spawned2; i += 1) await new Promise(r => setTimeout(r, 10))
    const stopFailKill = await provFailKill.stop(300)
    await startPending
    expect(stopFailKill.ok).toBe(false)
    expect(stopFailKill.stopped).toBe(false)
    provFailKill.dispose()
  })
})

describe('A5 [P2] & A8 [P2]: QQ agent bridge pre-registers steered message IDs and fails closed when avenloMemoryContext lookup throws', () => {
  function makeOwnerDm(text: string, id: string): InboundQqMessage {
    return {
      surface: 'qq_dm',
      messageId: id,
      senderId: asQqUserId('555111'),
      senderNickname: '主人',
      text,
      isMentionBot: false,
      isReplyToBot: false,
      segments: [{ type: 'text', data: { text } }],
      receivedAtMs: 1_700_000_000_000,
    }
  }

  it('A5: registers steerMsg.id BEFORE calling agent.steer() (synchronous emit) and unregisters on throw', async () => {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    memory.bindVerifiedOwner(asQqUserId('555111'), '主人')
    const chat = new QqChatService({
      sql: db,
      memory,
      rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => null,
      getBotQq: () => '10001',
      isSilent: () => false,
    })

    const sentTexts: string[] = []
    const fakeClient = new QqOneBotClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '10001' })
    vi.spyOn(fakeClient, 'status', 'get').mockReturnValue('connected')
    vi.spyOn(fakeClient, 'sendPrivateMsg').mockImplementation(async (_uid, segs) => {
      const txt = segs.map((s) => {
        const data = s.data
        return s.type === 'text' && typeof data === 'object' && data !== null && 'text' in data && typeof data.text === 'string'
          ? data.text
          : ''
      }).join('')
      sentTexts.push(txt)
      return { message_id: `out-${sentTexts.length}` }
    })

    let listener: ((ev: StructuralSessionEvent) => void) | null = null
    let seq = 0
    let steerMode: 'sync-complete' | 'throw' = 'sync-complete'
    let lastSteeredId = ''
    const discardHook: { onDiscarded: ((payload: unknown) => void) | null } = { onDiscarded: null }

    const agent: StructuralBridgeAgent = {
      id: 'sess-sync-steer',
      status: 'idle',
      session: {
        id: 'sess-sync-steer',
        title: 'Sync Steer Test',
        subscribe: (cb) => { listener = cb; return () => { listener = null } },
      },
      ctx: {
        on: (event, cb) => {
          if (event === 'agent/inbox/discarded') discardHook.onDiscarded = cb
          return () => { if (event === 'agent/inbox/discarded') discardHook.onDiscarded = null }
        },
      },
      followup: () => undefined,
      steer: (msg) => {
        lastSteeredId = msg.id
        if (steerMode === 'throw') throw new Error('steer failed boom')
        // Emit user/message, assistant/message, and turn/end SYNCHRONOUSLY inside steer()!
        listener?.({ type: 'user/message', seq: ++seq, data: { id: msg.id } })
        listener?.({ type: 'assistant/message', seq: ++seq, data: { message: { content: [{ type: 'text', text: '同步插队结果已产出' }] } } })
        listener?.({ type: 'turn/end', seq: ++seq, data: { reason: { kind: 'completed' } } })
      },
      cancel: () => undefined,
    }

    const ctx: DshHostContextLike = {
      get: (key: string) => (key === 'agents' ? { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } : undefined),
    }

    const bridge = createQqOwnerAgentBridge({
      ctx,
      memory,
      chat,
      getClient: () => fakeClient,
      getMode: () => 'explicit',
      getPreferredSessionId: () => null,
      getBotQq: () => '10001',
      getSelfName: () => 'Avenlo',
      isSilent: () => false,
      isDisposed: () => false,
      slowNoticeMs: 10_000,
      taskTimeoutMs: 30_000,
    })

    // 1. Synchronous steer completion: pre-registered steerMsg.id lets turnTracker accept the synchronous reply & keep completed status
    const m1 = makeOwnerDm('/do 初始任务', 'a5-m1')
    const r1 = await bridge.tryHandleOwnerBatch([m1], resolveQqTurnPrincipal({ messages: [m1], verifiedOwnerQqId: asQqUserId('555111') }))
    expect(r1.handled && r1.action === 'started').toBe(true)

    const m2 = makeOwnerDm('/do 同步插队任务', 'a5-m2')
    const r2 = await bridge.tryHandleOwnerBatch([m2], resolveQqTurnPrincipal({ messages: [m2], verifiedOwnerQqId: asQqUserId('555111') }))
    expect(r2.handled && r2.action === 'steered').toBe(true)
    if (r2.handled && r2.completion) {
      const finalStatus = await r2.completion
      expect(finalStatus.status).toBe('completed')
    }
    expect(bridge.getTaskStatus().status).toBe('completed')
    expect(sentTexts).toContain('同步插队结果已产出')

    // 2. Throwing steer(): unregisters steerMsg.id so a later inbox-discarded event for that failed ID is ignored
    steerMode = 'throw'
    const m3 = makeOwnerDm('/do 第二个任务', 'a5-m3')
    const r3 = await bridge.tryHandleOwnerBatch([m3], resolveQqTurnPrincipal({ messages: [m3], verifiedOwnerQqId: asQqUserId('555111') }))
    expect(r3.handled && r3.action === 'started').toBe(true)
    const m4 = makeOwnerDm('/do 失败插队', 'a5-m4')
    const r4 = await bridge.tryHandleOwnerBatch([m4], resolveQqTurnPrincipal({ messages: [m4], verifiedOwnerQqId: asQqUserId('555111') }))
    expect(r4.handled && r4.action === 'steer_failed').toBe(true)
    expect(lastSteeredId).not.toBe('')
    discardHook.onDiscarded?.({ agent, message: { id: lastSteeredId } })
    expect(bridge.getTaskStatus().status).toBe('running')
    bridge.dispose()
  })

  it('A8: fails closed to incognito when avenloMemoryContext lookup throws, and keeps full only when genuinely absent', () => {
    const mockAgent: StructuralBridgeAgent = {
      id: 'sess-normal',
      session: { id: 'sess-normal', title: '普通桌面会话' },
      followup: () => undefined,
      cancel: () => undefined,
    }
    const registry = { roots: () => [mockAgent], get: () => mockAgent }

    const absentCtx: DshHostContextLike = {
      get: (key: string) => (key === 'agents' ? registry : undefined),
    }
    expect(listEligibleDesktopRoots(absentCtx)).toHaveLength(1)

    const throwingCtx: DshHostContextLike = {
      get: (key: string) => {
        if (key === 'agents') return registry
        if (key === 'avenloMemoryContext') throw new Error('service getter unavailable')
        return undefined
      },
    }
    expect(listEligibleDesktopRoots(throwingCtx)).toHaveLength(0)

    const invalidServiceCtx: DshHostContextLike = {
      get: (key: string) => (key === 'agents' ? registry : (key === 'avenloMemoryContext' ? { broken: true } : undefined)),
    }
    expect(listEligibleDesktopRoots(invalidServiceCtx)).toHaveLength(0)
  })
})

describe('A6 [P2] & A7 [P2]: Bilibili HTTP 412 risk backoff across digest/surf and syncContacts nickname guard', () => {
  const resolvePublic = async (): Promise<readonly string[]> => ['93.184.216.34']

  it('A6: records 24h Bilibili backoff on Media HTTP 412 in both fetchBiliVideoDigest and runIdleSurfTick', async () => {
    expect(extractBiliHttpRiskCode(new Error('Media HTTP 412'))).toBe(-412)
    expect(extractBiliHttpRiskCode(new Error('Media HTTP 500'))).toBeUndefined()

    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const surf1 = new CompanionSurfLedger(db)
    const nowMs = 20_000_000

    const digest = await fetchBiliVideoDigest('BV1xx411c7mD', {
      surf: surf1,
      nowMs,
      resolveHostIps: resolvePublic,
      fetchImpl: async () => new Response('blocked', { status: 412 }),
    })
    expect(digest).toBeNull()
    expect(surf1.getPausedUntilMs('bilibili')).toBe(nowMs + BILI_RISK_BACKOFF_MS)

    const rawDb2 = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb2.close() })
    const surf2 = new CompanionSurfLedger(rawDb2)
    const tick412 = await runIdleSurfTick({
      surf: surf2,
      focusState: 'L2_IDLE_TRANSITION',
      nowMs,
      resolveHostIps: resolvePublic,
      fetchImpl: async () => new Response('precondition failed', { status: 412 }),
    })
    expect(tick412).toEqual({ surfed: false, reason: 'bilibili_api_code:-412' })
    expect(surf2.getPausedUntilMs('bilibili')).toBe(nowMs + BILI_RISK_BACKOFF_MS)

    const blockedTick = await runIdleSurfTick({
      surf: surf2,
      focusState: 'L2_IDLE_TRANSITION',
      nowMs: nowMs + 60_000,
      resolveHostIps: resolvePublic,
      fetchImpl: async () => { throw new Error('must not fetch during backoff') },
    })
    expect(blockedTick).toEqual({ surfed: false, reason: 'platform_risk_backoff_active' })
  })

  it('A7: syncContacts preserves previously resolved display names against empty or raw-ID fallbacks while allowing real updates', async () => {
    const rawDb = new DatabaseSync(':memory:')
    closeCallbacks.push(() => { rawDb.close() })
    const db = rawDb as SqlDatabaseLike
    const memory = new QqMemoryAdapter(db)
    const stubClient = new QqOneBotClient({ wsUrl: 'ws://127.0.0.1:3001', selfQqId: '10001' })
    vi.spyOn(stubClient, 'status', 'get').mockReturnValue('connected')

    let friendsPayload = [{ userId: '777888', nickname: '大明', remark: '', displayName: '大明' }]
    let groupsPayload = [{ groupId: '999000', groupName: '研发讨论群', memberCount: 10 }]
    vi.spyOn(stubClient, 'getFriendList').mockImplementation(async () => friendsPayload)
    vi.spyOn(stubClient, 'getGroupList').mockImplementation(async () => groupsPayload)

    const chat = new QqChatService({
      sql: db,
      memory,
      rateLimiter: new QqOutboundRateLimiter(),
      getClient: () => stubClient,
      getBotQq: () => '10001',
      isSilent: () => false,
      nowMs: () => 1_700_000_000_000,
    })

    // 1. Initial sync writes resolved nicknames
    expect((await chat.syncContacts()).ok).toBe(true)

    // 2. Subsequent sync with empty string / whitespace / raw-ID fallback MUST preserve resolved display names
    friendsPayload = [{ userId: '777888', nickname: '', remark: '', displayName: '777888' }]
    groupsPayload = [{ groupId: '999000', groupName: '   ', memberCount: 10 }]
    expect((await chat.syncContacts()).ok).toBe(true)
    const convsAfterFallback = chat.listConversations()
    expect(convsAfterFallback.find(c => c.scopeKey === 'social_dm:qq:777888')?.displayName).toBe('大明')
    expect(convsAfterFallback.find(c => c.scopeKey === 'social_group:qq:999000')?.displayName).toBe('研发讨论群')

    friendsPayload = [{ userId: '777888', nickname: '', remark: '', displayName: '' }]
    groupsPayload = [{ groupId: '999000', groupName: '999000', memberCount: 10 }]
    expect((await chat.syncContacts()).ok).toBe(true)
    const convsAfterEmpty = chat.listConversations()
    expect(convsAfterEmpty.find(c => c.scopeKey === 'social_dm:qq:777888')?.displayName).toBe('大明')
    expect(convsAfterEmpty.find(c => c.scopeKey === 'social_group:qq:999000')?.displayName).toBe('研发讨论群')

    // 3. Real new nickname / group name DOES update cleanly
    friendsPayload = [{ userId: '777888', nickname: '大明同学', remark: '', displayName: '大明同学' }]
    groupsPayload = [{ groupId: '999000', groupName: '核心架构群', memberCount: 12 }]
    expect((await chat.syncContacts()).ok).toBe(true)
    const convsAfterRealUpdate = chat.listConversations()
    expect(convsAfterRealUpdate.find(c => c.scopeKey === 'social_dm:qq:777888')?.displayName).toBe('大明同学')
    expect(convsAfterRealUpdate.find(c => c.scopeKey === 'social_group:qq:999000')?.displayName).toBe('核心架构群')
  })
})
