import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as qqPlugin from '../src/index.ts'
import {
  createAvenloQqRuntime,
  inspectZipCentralDirectory,
  NapCatInstallError,
  NapCatProvisioner,
  QqCompanionUiService,
  QqLoginCoordinator,
  runNapcatLocalImport,
  validateLocalNapCatSourcePath,
  validateLocalZipMagicStrict,
  validateZipEntryNames,
  verifyExtractedTreeSafe,
  type AttentionFocusState,
  type DshHostContextLike,
  type QqLocalNapCatImportInput,
  type WebSocketLike,
} from '../src/runtime.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeSocket(options: { readonly failSend?: boolean } = {}): {
  readonly socket: WebSocketLike
  readonly sent: Array<Record<string, unknown>>
} {
  const sent: Array<Record<string, unknown>> = []
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket: WebSocketLike = {
    readyState: 1,
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>
      sent.push(parsed)
      if (typeof parsed.echo === 'string') {
        const reply = options.failSend
          ? { status: 'failed', retcode: 1200, message: 'send failed', echo: parsed.echo }
          : { status: 'ok', retcode: 0, data: { message_id: 200 + sent.length }, echo: parsed.echo }
        for (const fn of handlers.get('message') ?? []) fn(JSON.stringify(reply))
      }
    },
    close() {
      // noop
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener as (...args: unknown[]) => void)
      handlers.set(event, list)
    },
  }
  return { socket, sent }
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
    cd.writeUInt16LE(0x0314, 4) // Unix + version 2.0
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

function makeMinimalZipBytes(): Buffer {
  return buildSyntheticZip([
    { name: 'NapCat.Shell/launcher-user.bat', content: '@echo off\r\n' },
    { name: 'NapCat.Shell/napcat.mjs', content: 'export {}\n' },
  ])
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('P1-1: NapCat local .zip & directory import escape hatch', () => {
  it('blocks Windows NT/Win32 device prefixes, UNC paths, traversal, reserved names, and bad ZIP magic bytes', async () => {
    const dir = makeTempDir('avenlo-qq-local-sec-')
    const managedRoot = join(dir, 'managed')
    const manifestPath = join(dir, 'napcat.json')

    const unsafePaths = [
      '',
      '   ',
      '\\\\?\\C:\\NapCat.Shell.zip',
      '\\\\.\\C:\\NapCat.Shell.zip',
      '\\??\\C:\\NapCat.Shell.zip',
      '/??/C:/NapCat.Shell.zip',
      '//?/C:/NapCat.Shell.zip',
      '//./C:/NapCat.Shell.zip',
      '\\\\fileserver\\share\\NapCat.Shell.zip',
      '//fileserver/share/NapCat.Shell.zip',
      'relative/NapCat.Shell.zip',
      '../NapCat.Shell.zip',
      `${dir}\\..\\NapCat.Shell.zip`,
      `${dir}/../NapCat.Shell.zip`,
      `${join(dir, 'NapCat.Shell.zip')}:evil`,
      join(dir, 'folder:ads', 'NapCat.Shell.zip'),
      join(dir, 'trailing.', 'NapCat.Shell.zip'),
      join(dir, 'trailing ', 'NapCat.Shell.zip'),
      join(dir, 'NapCat.Shell.zip.'),
      join(dir, 'CON', 'NapCat.Shell.zip'),
      join(dir, 'COM¹', 'NapCat.Shell.zip'),
      join(dir, 'CONIN$', 'NapCat.Shell.zip'),
      `${join(dir, 'NapCat.Shell.zip')}\u0000.txt`,
    ]
    for (const candidate of unsafePaths) {
      expect(() => validateLocalNapCatSourcePath(candidate)).toThrow(NapCatInstallError)
    }

    // NTFS ADS & trailing dot/space rejected in validateZipEntryNames too
    expect(() => validateZipEntryNames(['napcat/config/webui.json:ads'])).toThrow(NapCatInstallError)
    expect(() => validateZipEntryNames(['napcat/config./webui.json'])).toThrow(NapCatInstallError)

    // Invalid ZIP magic bytes rejected strictly
    const fakeZip = join(dir, 'not-a-zip.zip')
    writeFileSync(fakeZip, '<html>login wall</html>', 'utf8')
    expect(() => { validateLocalZipMagicStrict(fakeZip) }).toThrow(/ZIP/)

    // Zip-slip entry rejected before extraction runs
    const slipZip = join(dir, 'slip.zip')
    writeFileSync(slipZip, buildSyntheticZip([
      { name: 'NapCat/launcher-user.bat', content: '@echo off\r\n' },
      { name: '../escape.bat', content: 'evil' },
    ]))
    let extractCalled = false
    await expect(runNapcatLocalImport({
      sourcePath: slipZip,
      managedRoot,
      manifestPath,
      platform: 'win32',
      now: () => 1_700_000_000_000,
      runExec: async (_cmd, args) => {
        if (args[0] === '-tf') return { error: null, stdout: 'NapCat/launcher-user.bat\n../escape.bat\n', stderr: '' }
        extractCalled = true
        return { error: null, stdout: '', stderr: '' }
      },
    })).rejects.toThrow(/路径穿越|非法路径/)
    expect(extractCalled).toBe(false)

    // Symlink in ZIP Central Directory rejected pre-extraction (P0)
    const symlinkCdZip = join(dir, 'symlink-cd.zip')
    writeFileSync(symlinkCdZip, buildSyntheticZip([
      { name: 'NapCat/launcher-user.bat', content: '@echo off\r\n' },
      { name: 'NapCat/config', content: 'C:\\outside', unixMode: 0o120777 },
    ]))
    await expect(runNapcatLocalImport({
      sourcePath: symlinkCdZip,
      managedRoot,
      manifestPath,
      platform: 'win32',
      now: () => 1_700_000_000_010,
      runExec: async () => {
        extractCalled = true
        return { error: null, stdout: '', stderr: '' }
      },
    })).rejects.toThrow(/符号链接/)
    expect(extractCalled).toBe(false)

    // Post-extraction symlink tree verifier blocks extracted symlink before ensureNapcatTokens writes outside managedRoot (P0)
    const outsideTarget = join(dir, 'outside-victim')
    mkdirSync(outsideTarget, { recursive: true })
    const postExtractZip = join(dir, 'post-symlink.zip')
    writeFileSync(postExtractZip, makeMinimalZipBytes())
    let postSymlinkCreated = false
    await expect(runNapcatLocalImport({
      sourcePath: postExtractZip,
      managedRoot,
      manifestPath,
      platform: 'linux',
      now: () => 1_700_000_000_020,
      runExec: async (_cmd, args) => {
        if (args[0] === '-tf') return { error: null, stdout: 'NapCat.Shell/launcher-user.bat\nNapCat.Shell/napcat.mjs\n', stderr: '' }
        const destIdx = args.indexOf('-C')
        const dest = destIdx >= 0 ? args[destIdx + 1]! : ''
        mkdirSync(join(dest, 'NapCat.Shell'), { recursive: true })
        writeFileSync(join(dest, 'NapCat.Shell', 'launcher-user.bat'), '@echo off\r\n', 'utf8')
        try {
          symlinkSync(outsideTarget, join(dest, 'NapCat.Shell', 'config'))
          postSymlinkCreated = true
        } catch {
          postSymlinkCreated = false
        }
        return { error: null, stdout: '', stderr: '' }
      },
    })).rejects.toThrow(postSymlinkCreated ? /符号链接/ : /./)
    expect(existsSync(join(outsideTarget, 'webui.json'))).toBe(false)
    if (!postSymlinkCreated) {
      // Directly verify helper error class when OS restricts unprivileged symlink creation
      expect(() => { verifyExtractedTreeSafe(outsideTarget) }).not.toThrow()
    }

    // ZIP bomb: > 2 GiB uncompressed size declared in Central Directory rejected before extraction
    const bombSizeZip = join(dir, 'bomb-size.zip')
    writeFileSync(bombSizeZip, buildSyntheticZip([
      { name: 'NapCat/a.bin', content: 'x', declaredUncompressedSize: 0x60000000 },
      { name: 'NapCat/b.bin', content: 'x', declaredUncompressedSize: 0x60000000 },
    ]))
    expect(() => inspectZipCentralDirectory(bombSizeZip, managedRoot)).toThrow(/2 GB|上限/)

    // ZIP bomb: excessive nesting depth (> 24) rejected before extraction
    const deepPath = `${Array.from({ length: 26 }, (_, i) => `d${i}`).join('/')}/file.txt`
    const deepZip = join(dir, 'bomb-depth.zip')
    writeFileSync(deepZip, buildSyntheticZip([{ name: deepPath, content: 'x' }]))
    expect(() => inspectZipCentralDirectory(deepZip, managedRoot)).toThrow(/层级/)

    // ZIP bomb: NTFS ADS inside Central Directory rejected before extraction
    const adsZip = join(dir, 'ads-entry.zip')
    writeFileSync(adsZip, buildSyntheticZip([{ name: 'NapCat/config/webui.json:ads', content: '{}' }]))
    expect(() => inspectZipCentralDirectory(adsZip, managedRoot)).toThrow(/数据流|非法路径/)

    // Missing NapCat layout inside zip rejected and temporary dir cleaned up
    const emptyLayoutZip = join(dir, 'empty-layout.zip')
    writeFileSync(emptyLayoutZip, buildSyntheticZip([{ name: 'readme.txt', content: 'not napcat' }]))
    await expect(runNapcatLocalImport({
      sourcePath: emptyLayoutZip,
      managedRoot,
      manifestPath,
      platform: 'win32',
      now: () => 1_700_000_000_100,
      runExec: async (_cmd, args) => {
        if (args[0] === '-tf') return { error: null, stdout: 'readme.txt\n', stderr: '' }
        const destIdx = args.indexOf('-C')
        if (destIdx >= 0 && args[destIdx + 1]) {
          writeFileSync(join(args[destIdx + 1]!, 'readme.txt'), 'not napcat', 'utf8')
        }
        return { error: null, stdout: '', stderr: '' }
      },
    })).rejects.toThrow(/NapCat/)
    expect(existsSync(manifestPath)).toBe(false)
  })

  it('imports a valid local .zip archive and an already-extracted NapCat directory, writing loopback tokens and updating login state', async () => {
    const dir = makeTempDir('avenlo-qq-local-ok-')
    const stateDir = join(dir, 'state')
    const zipFile = join(dir, 'NapCat.Shell.4.18.42.zip')
    writeFileSync(zipFile, makeMinimalZipBytes())

    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'linux',
      now: () => 1_700_000_001_000,
      execFileImpl: (_file, args, _opts, cb) => {
        if (args[0] === '-tf') {
          cb(null, 'NapCat.Shell/launcher-user.bat\nNapCat.Shell/napcat.mjs\n', '')
          return
        }
        if (args[0] === '-xf') {
          const destIdx = args.indexOf('-C')
          const dest = destIdx >= 0 ? args[destIdx + 1]! : ''
          mkdirSync(join(dest, 'NapCat.Shell'), { recursive: true })
          writeFileSync(join(dest, 'NapCat.Shell', 'launcher-user.bat'), '@echo off\r\n', 'utf8')
          writeFileSync(join(dest, 'NapCat.Shell', 'napcat.mjs'), 'export {}\n', 'utf8')
          cb(null, '', '')
          return
        }
        cb(new Error('unexpected exec'), '', '')
      },
    })

    const raw = new DatabaseSync(':memory:')
    let mode: 'managed' | 'external' = 'external'
    const coordinator = new QqLoginCoordinator({
      stateDir,
      sql: raw,
      provisioner,
      platform: 'linux',
      nowMs: () => 1_700_000_001_000,
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: mode,
        webuiUrl: '',
        webuiToken: null,
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: (patch) => {
        if (patch.onebotMode) mode = patch.onebotMode
      },
      onQqAuthenticated: () => {
        // noop
      },
    })

    // 1. Local .zip import (wrapped in Explorer quotes) succeeds and switches mode to managed
    const zipRes = await coordinator.importLocalNapCat({ sourcePath: `"${zipFile}"` })
    expect(zipRes.ok).toBe(true)
    if (zipRes.ok) {
      expect(zipRes.value.mode).toBe('managed')
      expect(zipRes.value.napcat.installed).toBe(true)
      expect(zipRes.value.napcat.webuiPort).toBeGreaterThan(0)
      expect(zipRes.value.napcat.onebotPort).toBeGreaterThan(0)
      expect(zipRes.value.installJob.state).toBe('done')
    }
    const manifest = JSON.parse(readFileSync(join(stateDir, 'napcat.json'), 'utf8')) as {
      dir: string
      webui: { host: string; token: string }
      onebot: { host: string; token: string }
    }
    expect(manifest.webui.host).toBe('127.0.0.1')
    expect(manifest.onebot.host).toBe('127.0.0.1')
    expect(manifest.webui.token.length).toBeGreaterThanOrEqual(8)
    expect(existsSync(join(manifest.dir, 'config', 'webui.json'))).toBe(true)

    // 2. Local already-extracted directory import copies safely into managedRoot without mutating source
    const extractedDir = join(dir, 'NapCat-v4.19.0')
    mkdirSync(extractedDir, { recursive: true })
    writeFileSync(join(extractedDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(extractedDir, 'qqnt.json'), '{}', 'utf8')

    const dirRes = await coordinator.importLocalNapCat({ sourcePath: extractedDir })
    expect(dirRes.ok).toBe(true)
    if (dirRes.ok) {
      expect(dirRes.value.napcat.installed).toBe(true)
      expect(dirRes.value.napcat.version).toBe('4.19.0')
    }
    // Original extracted folder was NOT mutated with managed config tokens
    expect(existsSync(join(extractedDir, 'config', 'webui.json'))).toBe(false)

    // 3. Rejects directory containing symlink (best effort where OS allows symlink creation)
    const symDir = join(dir, 'NapCat-symlink')
    mkdirSync(symDir, { recursive: true })
    writeFileSync(join(symDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(zipFile, join(symDir, 'linked.bin'))
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      const symRes = await coordinator.importLocalNapCat({ sourcePath: symDir })
      expect(symRes.ok).toBe(false)
      if (!symRes.ok) expect(symRes.code).toBe('VALIDATION_ERROR')
    }

    // 4. Rejects device prefix cleanly through coordinator as VALIDATION_ERROR
    const badRes = await coordinator.importLocalNapCat({ sourcePath: '\\??\\C:\\Windows\\System32' })
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) expect(badRes.code).toBe('VALIDATION_ERROR')

    // 5. Same-tick failed import NEVER destroys the active installed versionDir (unique staging dir)
    const activeManifestBefore = JSON.parse(readFileSync(join(stateDir, 'napcat.json'), 'utf8')) as { dir: string; versionDir: string }
    const invalidDir = join(dir, 'not-a-napcat-dir')
    mkdirSync(invalidDir, { recursive: true })
    writeFileSync(join(invalidDir, 'readme.txt'), 'nope', 'utf8')
    const failSameTick = await coordinator.importLocalNapCat({ sourcePath: invalidDir })
    expect(failSameTick.ok).toBe(false)
    expect(existsSync(activeManifestBefore.versionDir)).toBe(true)
    expect(existsSync(join(activeManifestBefore.dir, 'launcher-user.bat'))).toBe(true)

    await coordinator.dispose()
    raw.close()
  })

  it('copies multi-file NapCat directories asynchronously with bounded concurrency and honors AbortSignal cancellation', async () => {
    const dir = makeTempDir('avenlo-qq-local-async-copy-')
    const sourceDir = join(dir, 'NapCat-v4.20.1')
    mkdirSync(join(sourceDir, 'assets', 'nested'), { recursive: true })
    writeFileSync(join(sourceDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(sourceDir, 'napcat.mjs'), 'export {}\n', 'utf8')
    for (let i = 0; i < 16; i += 1) {
      writeFileSync(join(sourceDir, 'assets', 'nested', `chunk-${String(i)}.txt`), `payload-${String(i)}`, 'utf8')
    }

    const managedRoot = join(dir, 'managed')
    const manifestPath = join(dir, 'napcat.json')
    const res = await runNapcatLocalImport({
      sourcePath: sourceDir,
      managedRoot,
      manifestPath,
      platform: 'linux',
      now: () => 1_700_000_002_000,
      runExec: async () => ({ error: new Error('unused'), stdout: '', stderr: '' }),
    })
    expect(res.sourceKind).toBe('directory')
    for (let i = 0; i < 16; i += 1) {
      expect(readFileSync(join(res.installDir, 'assets', 'nested', `chunk-${String(i)}.txt`), 'utf8')).toBe(`payload-${String(i)}`)
    }

    const abortedManifest = join(dir, 'napcat-aborted.json')
    const abortCtrl = new AbortController()
    abortCtrl.abort(new Error('user-cancelled'))
    await expect(runNapcatLocalImport({
      sourcePath: sourceDir,
      managedRoot,
      manifestPath: abortedManifest,
      platform: 'linux',
      now: () => 1_700_000_002_500,
      signal: abortCtrl.signal,
      runExec: async () => ({ error: new Error('unused'), stdout: '', stderr: '' }),
    })).rejects.toMatchObject({ code: 'INSTALL_CANCELLED' })
    expect(existsSync(abortedManifest)).toBe(false)
  })

  it('prevents an aborted background online install from clobbering installJob or racing after importLocalNapCat succeeds (installEpoch)', async () => {
    const dir = makeTempDir('avenlo-qq-install-epoch-')
    const stateDir = join(dir, 'state')
    const extractedDir = join(dir, 'NapCat-v4.20.0')
    mkdirSync(extractedDir, { recursive: true })
    writeFileSync(join(extractedDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(extractedDir, 'napcat.mjs'), 'export {}\n', 'utf8')

    let resolveAbortedDownload!: () => void
    const fetchBlocking: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      const onAbort = (): void => {
        // Delay rejection by a tick to simulate an aborted download settling concurrently
        setTimeout(() => {
          resolveAbortedDownload()
          reject(new Error('Aborted'))
        }, 10)
      }
      if (init?.signal?.aborted) onAbort()
      else init?.signal?.addEventListener('abort', onAbort, { once: true })
    })
    const abortSettled = new Promise<void>((resolve) => { resolveAbortedDownload = resolve })

    const provisioner = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      now: () => 1_700_000_002_000,
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: fetchBlocking,
      execFileImpl: (_file, _args, _opts, cb) => { cb(new Error('no exec'), '', '') },
    })
    const raw = new DatabaseSync(':memory:')
    const coordinator = new QqLoginCoordinator({
      stateDir,
      sql: raw,
      provisioner,
      platform: 'win32',
      nowMs: () => 1_700_000_002_000,
      getConfig: () => ({
        safetyAcknowledged: false,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => {
        // noop
      },
      onQqAuthenticated: () => {
        // noop
      },
    })

    // Start background online download via ack_safety -> qq_connect (actually keep safety off on import so start() doesn't spawn)
    let safety = true
    const coord2 = new QqLoginCoordinator({
      stateDir,
      sql: raw,
      provisioner,
      platform: 'win32',
      nowMs: () => 1_700_000_002_000,
      getConfig: () => ({
        safetyAcknowledged: safety,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: (patch) => {
        if (patch.safetyAcknowledged !== undefined) safety = patch.safetyAcknowledged
      },
      onQqAuthenticated: () => {
        // noop
      },
    })

    const connectRes = await coord2.performLoginAction({ action: 'qq_connect' })
    expect(connectRes.ok).toBe(true)
    if (connectRes.ok) expect(connectRes.value.installJob.state).toBe('running')

    // Turn safety off right before local import so import succeeds without spawning Windows cmd.exe
    safety = false
    const importRes = await coord2.importLocalNapCat({ sourcePath: extractedDir })
    expect(importRes.ok).toBe(true)
    await abortSettled
    await new Promise(r => setTimeout(r, 25))

    // Late aborted download settling MUST NOT clobber installJob to 'cancelled'
    const finalState = await coord2.getLoginState()
    expect(finalState.napcat.installed).toBe(true)
    expect(finalState.installJob.state).toBe('done')
    expect(finalState.installJob.stage).toBe('本地导入完成')
    expect(finalState.installJob.percent).toBe(100)

    await coord2.dispose()
    await coordinator.dispose()
    raw.close()
  })

  it('guards @Remote importLocalNapCat and triggerSurfNow behind owner principal auth', async () => {
    const raw = new DatabaseSync(':memory:')
    const dir = makeTempDir('avenlo-qq-remote-auth-')
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, {}, { stateDir: dir })
    const cordisCtx = new Context()
    let principalKind = 'guest'
    Object.defineProperty(cordisCtx, 'invocation', {
      configurable: true,
      get: () => ({ peer: { principal: { kind: principalKind } } }),
    })
    try {
      const svc = new QqCompanionUiService(cordisCtx, rt.remote)
      const importInput: QqLocalNapCatImportInput = { sourcePath: '\\??\\C:\\evil.zip' }
      await expect(svc.importLocalNapCat(importInput)).rejects.toThrow(/owner principal/)
      await expect(svc.triggerSurfNow()).rejects.toThrow(/owner principal/)

      principalKind = 'owner'
      const importRes = await svc.importLocalNapCat(importInput)
      expect(importRes.ok).toBe(false)
      if (!importRes.ok) expect(importRes.code).toBe('VALIDATION_ERROR')

      const surfRes = await svc.triggerSurfNow()
      expect(surfRes.ok).toBe(false)
      if (!surfRes.ok) expect(surfRes.code).toBe('VALIDATION_ERROR')
    } finally {
      await cordisCtx.fiber.dispose()
      await rt.dispose()
      raw.close()
    }
  })
})

describe('P1-2 & P1-3: Sticker inline edit preservation + Bilibili surfStatus & triggerSurfNow', () => {
  it('preserves button-locked noRandom when updating caption and tags via updateSticker', async () => {
    const raw = new DatabaseSync(':memory:')
    const rt = createAvenloQqRuntime({ avenloCoreDb: raw }, {})
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000040000000400806000000aa6971de0000000049454e44ae426082',
      'hex',
    )
    const row = rt.stickers.admitSticker({
      bytes: png,
      sourceKind: 'manual',
      caption: '原始备注',
      tags: ['开心'],
      noRandom: true,
      nowMs: 1_000,
    })

    const updated = await rt.remote.updateSticker(`${row.id}`, {
      caption: '新备注',
      tags: ['卖萌', '早晚安'],
    })
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      expect(updated.value.caption).toBe('新备注')
      expect(updated.value.tags).toEqual(['卖萌', '早晚安'])
      expect(updated.value.noRandom).toBe(true)
    }

    const blank = await rt.remote.updateSticker(`${row.id}`, { caption: '   ' })
    expect(blank.ok).toBe(false)
    if (!blank.ok) expect(blank.code).toBe('VALIDATION_ERROR')

    await rt.dispose()
    raw.close()
  })

  it('exposes surfStatus in overview and executes manual read-only triggerSurfNow while honoring disable, silent, and backoff guards', async () => {
    const raw = new DatabaseSync(':memory:')
    let now = 1_700_000_100_000
    let biliApiCode = 0
    const popularBody = () => JSON.stringify(
      biliApiCode !== 0
        ? { code: biliApiCode, message: 'risk limited' }
        : {
          code: 0,
          data: {
            list: [{
              bvid: 'BV1xx411c7mD',
              title: '轻松小猫午睡实录',
              desc: '午后晒太阳',
              owner: { name: '橘猫频道' },
            }],
          },
        },
    )
    const rt = createAvenloQqRuntime(
      { avenloCoreDb: raw },
      { surfEnabled: false },
      {
        nowMs: () => now,
        surfResolveHostIps: async () => ['1.1.1.1'],
        surfFetchImpl: async () => new Response(popularBody(), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      },
    )

    // 1. Disabled initially -> overview.surfStatus.enabled=false & triggerSurfNow returns honest error
    const ov0 = await rt.remote.getOverview()
    expect(ov0.ok).toBe(true)
    if (ov0.ok) {
      expect(ov0.value.surfStatus).toEqual({
        enabled: false,
        pausedUntilMs: null,
        douyinPausedUntilMs: null,
        lastSurfAt: null,
        lastReason: null,
        running: false,
      })
    }
    const disabledTrigger = await rt.remote.triggerSurfNow()
    expect(disabledTrigger.ok).toBe(false)
    if (!disabledTrigger.ok) {
      expect(disabledTrigger.code).toBe('VALIDATION_ERROR')
      expect(disabledTrigger.message).toBe('qq.err.surf_disabled')
    }

    // 2. Enable surf -> triggerSurfNow succeeds even while focusState defaults to L1_ACTIVE_CHAT
    const enabled = await rt.remote.saveSettings({ expectedRevision: 1, surfEnabled: true })
    expect(enabled.ok).toBe(true)
    const manualRun = await rt.remote.triggerSurfNow()
    expect(manualRun.ok).toBe(true)
    if (manualRun.ok) {
      expect(manualRun.value.surfed).toBe(true)
      expect(manualRun.value.reason).toBe('surfed_popular_bilibili')
      expect(manualRun.value.entry?.title).toBe('轻松小猫午睡实录')
      expect(manualRun.value.entry?.publicCommentSent).toBe(false)
      expect(manualRun.value.surfStatus.lastSurfAt).toBe(now)
      expect(manualRun.value.surfStatus.lastReason).toBe('surfed_popular_bilibili')
      expect(manualRun.value.surfStatus.running).toBe(false)
    }

    // 3. Risk code triggers 24h backoff, exposed in overview.surfStatus.pausedUntilMs & enforced on next trigger
    now += 10_000
    biliApiCode = -352
    const riskRun = await rt.remote.triggerSurfNow()
    expect(riskRun.ok).toBe(true)
    if (riskRun.ok) {
      expect(riskRun.value.surfed).toBe(false)
      expect(riskRun.value.reason).toBe('bilibili_api_code:-352')
      expect(riskRun.value.surfStatus.pausedUntilMs).toBeGreaterThan(now)
    }
    const cooledRun = await rt.remote.triggerSurfNow()
    expect(cooledRun.ok).toBe(true)
    if (cooledRun.ok) {
      expect(cooledRun.value.surfed).toBe(false)
      expect(cooledRun.value.reason).toBe('platform_risk_backoff_active')
    }

    // 4. Panic silent blocks manual surf cleanly
    await rt.remote.triggerPanicSilent()
    const silentRun = await rt.remote.triggerSurfNow()
    expect(silentRun.ok).toBe(false)
    if (!silentRun.ok) {
      expect(silentRun.code).toBe('UNAVAILABLE')
      expect(silentRun.message).toBe('qq.err.surf_silent_active')
    }

    await rt.dispose()
    raw.close()
  })
})

describe('P0-5: Hardened qq_owner_dm proactive delivery channel readiness', () => {
  it('handles immediate & late arbiter attachment, deduplication, connected success, disconnected, unbound owner, and send failure', async () => {
    const raw = new DatabaseSync(':memory:')
    const harness = makeFakeSocket()
    let registeredCount = 0
    let unregisteredCount = 0
    const arbiter: NonNullable<DshHostContextLike['avenloAttentionArbiter']> = {
      getFocusLevel: () => 'L3_DEEP_IDLE',
      afkDurationMs: () => 45 * 60_000,
      registerProactiveDeliveryChannel: () => {
        registeredCount += 1
        return () => {
          unregisteredCount += 1
          throw new Error('simulated arbiter unregister error')
        }
      },
    }

    // 1. Unbound owner QQ -> honest missing_verified_owner skip, lease released, never throws
    const rtNoOwner = createAvenloQqRuntime(
      { avenloCoreDb: raw },
      { onebotWsUrl: 'ws://127.0.0.1:3001', botQqId: '123456', ownerQqId: '' },
      { nowMs: () => 100_000, createSocket: async () => harness.socket },
    )
    await rtNoOwner.remote.saveSettings({ expectedRevision: 1, activeDeliveryTarget: 'qq_owner_dm' })
    await rtNoOwner.connectGateway()
    const noOwnerRes = await rtNoOwner.deliverProactiveNudge({
      eventKey: 'evt-no-owner',
      category: 'checkin',
      text: '记得喝水',
      focusState: 'L3_DEEP_IDLE',
      afkMinutes: 40,
      nowMs: 100_000,
    })
    expect(noOwnerRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-no-owner',
      reason: 'missing_verified_owner',
    })
    expect(raw.prepare('SELECT * FROM qq_delivery_leases WHERE event_key = ?').get('evt-no-owner')).toBeUndefined()

    // Duplicate attachAttentionArbiter on the same arbiter instance deduplicates cleanly
    const off1 = rtNoOwner.attachAttentionArbiter(arbiter)
    const off2 = rtNoOwner.attachAttentionArbiter(arbiter)
    expect(registeredCount).toBe(1)
    expect(off1).toBe(off2)
    // Dispose does not crash even when arbiter unregister throws
    await expect(rtNoOwner.dispose()).resolves.toBeUndefined()
    expect(unregisteredCount).toBe(1)

    // 2. Disconnected -> gateway_disconnected; Connected -> delivered; Send error -> qq_send_failed; Disposed -> runtime_disposed
    const raw2 = new DatabaseSync(':memory:')
    const failHarness = makeFakeSocket({ failSend: true })
    const okHarness = makeFakeSocket()
    let useFailSocket = false
    const rt = createAvenloQqRuntime(
      { avenloCoreDb: raw2 },
      { onebotWsUrl: 'ws://127.0.0.1:3001', botQqId: '123456', ownerQqId: '10001' },
      {
        nowMs: () => 200_000,
        createSocket: async () => (useFailSocket ? failHarness.socket : okHarness.socket),
      },
    )
    await rt.remote.saveSettings({ expectedRevision: 1, activeDeliveryTarget: 'qq_owner_dm' })

    // Late attachAttentionArbiter feeds getFocusLevel + afkDurationMs into deliverProactiveNudge even when omitted on input
    let dynamicFocus: AttentionFocusState = 'L3_DEEP_IDLE'
    rt.attachAttentionArbiter({
      getFocusLevel: () => dynamicFocus,
      afkDurationMs: () => 35 * 60_000,
      registerProactiveDeliveryChannel: () => () => undefined,
    })

    // Empty message text -> honest empty_message_text skip
    const emptyTextRes = await rt.deliverProactiveNudge({
      eventKey: 'evt-empty',
      category: 'checkin',
      text: '   ',
      nowMs: 200_000,
    })
    expect(emptyTextRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-empty',
      reason: 'empty_message_text',
    })

    // Disconnected gateway -> gateway_disconnected & lease released
    const discRes = await rt.deliverProactiveNudge({
      eventKey: 'evt-disc',
      category: 'checkin',
      text: '你在忙吗？',
      nowMs: 200_000,
    })
    expect(discRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-disc',
      reason: 'gateway_disconnected',
    })
    expect(raw2.prepare('SELECT * FROM qq_delivery_leases WHERE event_key = ?').get('evt-disc')).toBeUndefined()

    // Connected gateway -> delivers to owner QQ DM and acks lease
    await rt.connectGateway()
    const okRes = await rt.deliverProactiveNudge({
      eventKey: 'evt-ok',
      category: 'checkin',
      text: '该休息一下啦',
      nowMs: 200_100,
    })
    expect(okRes).toEqual({ delivered: true, surface: 'qq_owner_dm', eventKey: 'evt-ok' })
    expect(okHarness.sent.filter(f => f.action === 'send_private_msg')).toHaveLength(1)

    // Failing sendPrivateMsg -> qq_send_failed & lease released so retry stays possible
    useFailSocket = true
    await rt.remote.saveSettings({ expectedRevision: 2, wsUrl: 'ws://127.0.0.1:3002' })
    await rt.connectGateway()
    const failRes = await rt.deliverProactiveNudge({
      eventKey: 'evt-send-fail',
      category: 'checkin',
      text: '重试通知',
      nowMs: 200_200,
    })
    expect(failRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-send-fail',
      reason: 'qq_send_failed',
    })
    expect(raw2.prepare('SELECT * FROM qq_delivery_leases WHERE event_key = ?').get('evt-send-fail')).toBeUndefined()

    // Disposed runtime -> honest runtime_disposed reason
    dynamicFocus = 'L2_IDLE_TRANSITION'
    await rt.dispose()
    const disposedRes = await rt.deliverProactiveNudge({
      eventKey: 'evt-disposed',
      category: 'checkin',
      text: '已释放',
      nowMs: 200_300,
    })
    expect(disposedRes).toEqual({
      delivered: false,
      surface: 'suppressed',
      eventKey: 'evt-disposed',
      reason: 'runtime_disposed',
    })

    // 3. apply(ctx) attaches arbiter immediately when already provided BEFORE apply(ctx) AND when ctx lacks inject()
    const raw3 = new DatabaseSync(':memory:')
    const ctxPreProvided = new Context()
    let preRegistered = 0
    ctxPreProvided.provide('avenloCoreDb' as never, raw3 as never)
    ctxPreProvided.provide('avenloAttentionArbiter' as never, {
      getFocusLevel: () => 'L2_IDLE_TRANSITION',
      afkDurationMs: () => 10 * 60_000,
      registerProactiveDeliveryChannel: () => {
        preRegistered += 1
        return () => undefined
      },
    } as never)
    try {
      await ctxPreProvided.plugin(qqPlugin, { botQqId: '123456', ownerQqId: '10001' })
      expect(preRegistered).toBe(1)
    } finally {
      await ctxPreProvided.fiber.dispose()
      raw3.close()
    }

    raw2.close()
    raw.close()
  })
})
