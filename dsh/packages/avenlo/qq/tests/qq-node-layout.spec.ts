import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_NAPCAT_START_WAIT_MS,
  DEFAULT_WEBUI_READY_TIMEOUT_MS,
  DEFAULT_WEBUI_RETRY_INTERVAL_MS,
  ensureNapcatTokens,
  isStandaloneNodeNapcatDir,
  locateNapcatDir,
  NapCatProvisioner,
  NapCatWebUI,
  pickLauncher,
  QqLoginCoordinator,
  resolveNapcatConfigDir,
  runNapcatLocalImport,
  waitWebuiReady,
} from '../src/runtime.ts'
import { readNapcatConfigFiles } from '../src/napcat-provisioner-helpers.ts'
import { allocateClosedEphemeralPort, allocateClosedEphemeralPortPair } from './port-test-helper.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

function createStandaloneNodeTree(root: string): void {
  mkdirSync(join(root, 'napcat', 'config'), { recursive: true })
  writeFileSync(join(root, 'node.exe'), 'stub-node', 'utf8')
  writeFileSync(join(root, 'index.js'), "import('./napcat/napcat.mjs')\n", 'utf8')
  writeFileSync(join(root, 'napcat.bat'), '@echo off\r\n"%~dp0node.exe" "%~dp0index.js" %*\r\n', 'utf8')
  writeFileSync(join(root, 'napcat', 'napcat.mjs'), 'export {}\n', 'utf8')
  writeFileSync(join(root, 'napcat', 'config', 'napcat.json'), '{"fileLog":false}\n', 'utf8')
}

function makeValidInstallZipBuf(minPayloadBytes = 1024 * 1024 + 64): Buffer {
  const nameBuf = Buffer.from('NapCat.Shell/payload.bin', 'utf8')
  const dataBuf = Buffer.alloc(minPayloadBytes, 0x2a)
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('standalone NapCat.Shell.Windows.Node layout & default install', () => {
  it('recognizes standalone Node layout, writes/reads napcat/config tokens, and picks non-UAC napcat.bat first', async () => {
    const root = makeTempDir('avenlo-qq-node-layout-')
    const nodeDir = join(root, 'node-install')
    const shellDir = join(root, 'shell-install')
    const mjsOnlyNodeDir = join(root, 'node-mjs-only')

    createStandaloneNodeTree(nodeDir)
    // Add a stray launcher-user.bat to prove standalone Node still prefers root napcat.bat
    writeFileSync(join(nodeDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')

    mkdirSync(join(mjsOnlyNodeDir, 'napcat'), { recursive: true })
    writeFileSync(join(mjsOnlyNodeDir, 'napcat.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(mjsOnlyNodeDir, 'index.js'), 'export {}\n', 'utf8')
    writeFileSync(join(mjsOnlyNodeDir, 'napcat', 'napcat.mjs'), 'export {}\n', 'utf8')

    mkdirSync(join(shellDir, 'config'), { recursive: true })
    writeFileSync(join(shellDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(shellDir, 'napcat.mjs'), 'export {}\n', 'utf8')

    expect(isStandaloneNodeNapcatDir(nodeDir)).toBe(true)
    expect(isStandaloneNodeNapcatDir(mjsOnlyNodeDir)).toBe(true)
    expect(isStandaloneNodeNapcatDir(shellDir)).toBe(false)

    expect(resolveNapcatConfigDir(nodeDir)).toBe(join(nodeDir, 'napcat', 'config'))
    expect(resolveNapcatConfigDir(mjsOnlyNodeDir)).toBe(join(mjsOnlyNodeDir, 'napcat', 'config'))
    expect(resolveNapcatConfigDir(shellDir)).toBe(join(shellDir, 'config'))

    expect(pickLauncher(nodeDir)).toEqual({
      name: 'napcat.bat',
      path: join(nodeDir, 'napcat.bat'),
      needsUac: false,
    })
    expect(pickLauncher(shellDir)).toEqual({
      name: 'launcher-user.bat',
      path: join(shellDir, 'launcher-user.bat'),
      needsUac: false,
    })

    // ensureNapcatTokens writes into <root>/napcat/config/{webui,onebot11}.json, preserving napcat.json
    const ensured = await ensureNapcatTokens(nodeDir, await allocateClosedEphemeralPortPair())
    expect(ensured.configDir).toBe(join(nodeDir, 'napcat', 'config'))
    expect(existsSync(join(nodeDir, 'napcat', 'config', 'webui.json'))).toBe(true)
    expect(existsSync(join(nodeDir, 'napcat', 'config', 'onebot11.json'))).toBe(true)
    expect(existsSync(join(nodeDir, 'napcat', 'config', 'napcat.json'))).toBe(true)
    expect(existsSync(join(nodeDir, 'config', 'webui.json'))).toBe(false)

    const readBack = readNapcatConfigFiles(nodeDir, null)
    expect(readBack.webuiPort).toBe(ensured.webui.port)
    expect(readBack.webuiToken).toBe(ensured.webui.token)
    expect(readBack.onebotPort).toBe(ensured.onebot.port)
    expect(readBack.onebotToken).toBe(ensured.onebot.token)

    // Backward-compatibility fallback: pre-existing <root>/config/webui.json still readable when napcat/config lacks it
    const legacyNodeDir = join(root, 'legacy-node')
    createStandaloneNodeTree(legacyNodeDir)
    mkdirSync(join(legacyNodeDir, 'config'), { recursive: true })
    writeFileSync(
      join(legacyNodeDir, 'config', 'webui.json'),
      JSON.stringify({ host: '127.0.0.1', port: 6188, token: 'legacy-token-123456' }),
      'utf8',
    )
    const legacyRead = readNapcatConfigFiles(legacyNodeDir, null)
    expect(legacyRead.webuiPort).toBe(6188)
    expect(legacyRead.webuiToken).toBe('legacy-token-123456')

    // Local import of an extracted standalone Node directory without "Windows.Node" in folder name
    // locates <root>, writes tokens to <root>/napcat/config, and detectManaged reports assetKind === 'node'
    const importedSource = join(root, 'my-custom-napcat-4.18.42')
    createStandaloneNodeTree(importedSource)
    const stateDir = makeTempDir('avenlo-qq-node-local-import-')
    const importRes = await runNapcatLocalImport({
      sourcePath: importedSource,
      managedRoot: join(stateDir, 'napcat'),
      manifestPath: join(stateDir, 'napcat.json'),
      platform: 'win32',
      ...(await allocateClosedEphemeralPortPair()),
      now: () => 1_700_000_000_000,
      runExec: async () => ({ error: new Error('unused'), stdout: '', stderr: '' }),
    })
    expect(locateNapcatDir(importRes.versionDir)).toBe(importRes.installDir)
    expect(existsSync(join(importRes.installDir, 'napcat', 'config', 'webui.json'))).toBe(true)
    expect(existsSync(join(importRes.installDir, 'napcat', 'config', 'onebot11.json'))).toBe(true)
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    const detected = await prov.detectManaged({ force: true })
    expect(detected.installed).toBe(true)
    expect(detected.assetKind).toBe('node')
    expect(detected.launcher).toBe('napcat.bat')
    expect(detected.webuiPort).toBeGreaterThan(0)
    expect(detected.onebotPort).toBeGreaterThan(0)
    prov.dispose()
  })

  it('defaults Windows managed install to NapCat.Shell.Windows.Node.zip even when desktop QQ is installed, and stops before force reinstall', async () => {
    const stateDir = makeTempDir('avenlo-qq-default-node-')
    const fakeQqDir = join(stateDir, 'qq-bin')
    mkdirSync(fakeQqDir, { recursive: true })
    const fakeQqExe = join(fakeQqDir, 'QQ.exe')
    writeFileSync(fakeQqExe, 'stub-qq', 'utf8')

    const validZipBuf = makeValidInstallZipBuf()
    const downloadedUrls: string[] = []
    const killedPids: string[] = []

    const validZipDigest = `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`
    const release = {
      tag_name: 'v4.18.42',
      assets: [
        {
          name: 'NapCat.Shell.zip',
          size: validZipBuf.length,
          browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.zip',
          digest: validZipDigest,
        },
        {
          name: 'NapCat.Shell.Windows.Node.zip',
          size: validZipBuf.length,
          browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
          digest: validZipDigest,
        },
      ],
    }

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [fakeQqExe],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
        downloadedUrls.push(url)
        return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'reg.exe' || file === 'powershell.exe') { cb(new Error('not running'), '', ''); return }
        if (file === 'taskkill.exe') {
          const idx = args.indexOf('/PID')
          if (idx >= 0 && args[idx + 1]) killedPids.push(args[idx + 1]!)
          cb(null, 'SUCCESS', '')
          return
        }
        if (file === 'tar.exe' && args[0] === '-tf') {
          cb(null, 'napcat.bat\nindex.js\nnode.exe\nnapcat/napcat.mjs\nnapcat/config/napcat.json\n', '')
          return
        }
        if (file === 'tar.exe' && args[0] === '-xf') {
          const destDir = args[args.indexOf('-C') + 1] ?? ''
          createStandaloneNodeTree(destDir)
          cb(null, '', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    // Confirm desktop QQ IS detected as installed
    const qq = await prov.detectQQ({ force: true })
    expect(qq.installed).toBe(true)

    // Default install (no explicit asset) MUST pick NapCat.Shell.Windows.Node.zip
    const installed = await prov.install({ release, ...(await allocateClosedEphemeralPortPair()) })
    expect(installed.ok).toBe(true)
    expect(installed.asset).toBe('NapCat.Shell.Windows.Node.zip')
    expect(installed.assetKind).toBe('node')
    expect(installed.launcher).toBe('napcat.bat')
    expect(downloadedUrls.some(u => u.endsWith('/NapCat.Shell.Windows.Node.zip'))).toBe(true)
    expect(downloadedUrls.some(u => u.endsWith('/NapCat.Shell.zip'))).toBe(false)
    expect(existsSync(join(installed.dir, 'napcat', 'config', 'webui.json'))).toBe(true)
    expect(existsSync(join(installed.dir, 'napcat', 'config', 'onebot11.json'))).toBe(true)

    // Simulate an owned running process and verify install({ force: true, asset: 'node' }) calls stop() first
    const origStop = prov.stop.bind(prov)
    let stopCalls = 0
    prov.stop = async () => {
      stopCalls += 1
      return origStop()
    }
    prov.startedAt = Date.now()
    const reinstalled = await prov.install({
      release,
      force: true,
      asset: 'node',
      ...(await allocateClosedEphemeralPortPair()),
    })
    expect(reinstalled.ok).toBe(true)
    expect(reinstalled.alreadyInstalled).toBe(false)
    expect(stopCalls).toBe(1)

    // Verify manifest points to Node asset
    const manifest = JSON.parse(readFileSync(join(stateDir, 'napcat.json'), 'utf8')) as { asset: string }
    expect(manifest.asset).toBe('NapCat.Shell.Windows.Node.zip')
    prov.dispose()
  })
})

describe('false running status regression & zombie child cleanup', () => {
  it('reports running=false when child is alive with closed port, kills hung child on timeout with Shell hint, and never falsely returns alreadyRunning', async () => {
    const stateDir = makeTempDir('avenlo-qq-zombie-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(napcatDir, 'napcat.mjs'), 'export {}\n', 'utf8')
    const closedPort = await allocateClosedEphemeralPort()
    writeFileSync(
      join(napcatDir, 'config', 'webui.json'),
      JSON.stringify({ host: '127.0.0.1', port: closedPort, token: 'tok-shell-123456' }),
      'utf8',
    )

    const killedPids: string[] = []
    let spawnCount = 0
    const spawnedChildren: ChildProcess[] = []
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        spawnCount += 1
        const child = makeFakeChild(7100 + spawnCount)
        spawnedChildren.push(child)
        return child
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'taskkill.exe') {
          const idx = args.indexOf('/PID')
          if (idx >= 0 && args[idx + 1]) killedPids.push(args[idx + 1]!)
          cb(null, 'SUCCESS', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    // 1. start() times out while child stays alive (hung DLL injection):
    //    - kills child tree via taskkill /PID 7101 /T /F
    //    - clears this.child and ownership
    //    - returns actionable Shell-injection incompatibility hint
    const firstStart = await prov.start({ waitMs: 60, allowQqRunning: true })
    expect(firstStart.ok).toBe(false)
    if (!firstStart.ok) {
      expect(firstStart.error).toContain('本机 QQ 已拉起但 NapCat 注入未生效')
      expect(firstStart.error).toContain('免注入独立版')
    }
    expect(killedPids).toContain('7101')
    expect(prov.startedAt).toBe(0)
    expect(prov.hasOwnedProcess()).toBe(false)

    // 2. detectManaged() reports running=false (port 64993 is closed)
    const afterTimeout = await prov.detectManaged({ force: true })
    expect(afterTimeout.installed).toBe(true)
    expect(afterTimeout.assetKind).toBe('shell')
    expect(afterTimeout.running).toBe(false)

    // 3. Subsequent start() does NOT return alreadyRunning: true; spawns fresh (7102) and cleans it up on timeout too
    const secondStart = await prov.start({ waitMs: 60, allowQqRunning: true })
    expect(secondStart.ok).toBe(false)
    expect('alreadyRunning' in secondStart).toBe(false)
    expect(spawnCount).toBe(2)
    expect(killedPids).toContain('7102')

    // 4. Verify live child WITH open loopback port returns running=true and alreadyRunning=true,
    //    and once the port closes while child is still alive, detectManaged() returns running=false
    //    and start() terminates the stale zombie child before respawning!
    const liveServer = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise<void>((resolve) => { liveServer.listen(0, '127.0.0.1', () => { resolve() }) })
    const addr = liveServer.address()
    const livePort = typeof addr === 'object' && addr ? addr.port : 0
    try {
      writeFileSync(
        join(napcatDir, 'config', 'webui.json'),
        JSON.stringify({ host: '127.0.0.1', port: livePort, token: 'tok-shell-123456' }),
        'utf8',
      )
      const thirdStart = await prov.start({ waitMs: 2_000, allowQqRunning: true })
      expect(thirdStart.ok).toBe(true)
      if (thirdStart.ok) {
        expect(thirdStart.alreadyRunning).toBe(false)
        expect(thirdStart.pid).toBe(7103)
      }

      const liveDetect = await prov.detectManaged({ force: true })
      expect(liveDetect.running).toBe(true)

      const alreadyRes = await prov.start({ waitMs: 500, allowQqRunning: true })
      expect(alreadyRes.ok).toBe(true)
      if (alreadyRes.ok) {
        expect(alreadyRes.alreadyRunning).toBe(true)
      }
      expect(spawnCount).toBe(3)

      // Now close the WebUI port while child 7103 remains alive (zombie!)
      await new Promise<void>((resolve) => { liveServer.close(() => { resolve() }) })

      const zombieDetect = await prov.detectManaged({ force: true })
      expect(zombieDetect.running).toBe(false)

      // Next start() MUST kill zombie 7103 via taskkill and spawn fresh 7104 (NEVER alreadyRunning!)
      const respawnRes = await prov.start({ waitMs: 60, allowQqRunning: true })
      expect(respawnRes.ok).toBe(false)
      expect('alreadyRunning' in respawnRes).toBe(false)
      expect(spawnCount).toBe(4)
      expect(killedPids).toContain('7103')
      expect(killedPids).toContain('7104')
    } finally {
      if (liveServer.listening) {
        await new Promise<void>((resolve) => { liveServer.close(() => { resolve() }) })
      }
      prov.dispose()
    }
  })
})

describe('QqLoginCoordinator forceReinstall switch to standalone Node edition', () => {
  it('exposes napcat.assetKind in getLoginState() and handles qq_connect { asset: "node", forceReinstall: true } by stopping and forcing reinstall', async () => {
    const stateDir = makeTempDir('avenlo-qq-force-reinstall-')
    const db = new DatabaseSync(':memory:')
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })

    const events: string[] = []
    let capturedInstallOpts: { asset?: string | undefined; force?: boolean | undefined; mirrorBase?: string | undefined } | null = null
    let installedKind: 'shell' | 'node' = 'shell'

    prov.detectManaged = async () => ({
      installed: true,
      dir: join(stateDir, 'napcat', '4.18.42'),
      versionDir: join(stateDir, 'napcat', '4.18.42'),
      version: '4.18.42',
      managed: true,
      webuiPort: 6099,
      webuiToken: 'tok-12345678',
      webuiHost: '127.0.0.1',
      onebotPort: 3001,
      onebotToken: 'ob-12345678',
      onebotHost: '127.0.0.1',
      running: false,
      launcher: installedKind === 'node' ? 'napcat.bat' : 'launcher-user.bat',
      asset: installedKind === 'node' ? 'NapCat.Shell.Windows.Node.zip' : 'NapCat.Shell.zip',
      assetKind: installedKind,
    })
    prov.stop = async () => {
      events.push('stop')
      return { ok: true, stopped: true }
    }
    prov.clearStaleQr = async () => {
      events.push('clearStaleQr')
    }
    prov.install = async (opts) => {
      events.push('install')
      capturedInstallOpts = { asset: opts?.asset, force: opts?.force, mirrorBase: opts?.mirrorBase }
      await new Promise(r => setTimeout(r, 25))
      installedKind = 'node'
      return {
        ok: true,
        alreadyInstalled: false,
        installed: true,
        dir: join(stateDir, 'napcat', '4.18.42'),
        versionDir: join(stateDir, 'napcat', '4.18.42'),
        version: '4.18.42',
        managed: true,
        webuiPort: 6099,
        webuiToken: 'tok-node-1234',
        webuiHost: '127.0.0.1',
        onebotPort: 3001,
        onebotToken: 'ob-node-1234',
        onebotHost: '127.0.0.1',
        running: false,
        launcher: 'napcat.bat',
        asset: 'NapCat.Shell.Windows.Node.zip',
        assetKind: 'node',
      }
    }
    prov.start = async () => {
      events.push('start')
      return { ok: false, reason: 'start-failed', error: 'stub-stop-after-start' }
    }

    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: prov,
      onDisconnectGateway: () => { events.push('disconnectGateway') },
      getConfig: () => ({
        safetyAcknowledged: true,
        onebotMode: 'managed',
        webuiUrl: '',
        webuiToken: null,
        mirrorBase: 'https://ghproxy.net',
        wsUrl: 'ws://127.0.0.1:3001',
        botQq: '',
        oneBotToken: null,
      }),
      updateConfig: () => undefined,
      onQqAuthenticated: () => undefined,
    })

    try {
      const before = await coord.getLoginState()
      expect(before.napcat.installed).toBe(true)
      expect(before.napcat.assetKind).toBe('shell')

      const res = await coord.performLoginAction({
        action: 'qq_connect',
        asset: 'node',
        forceReinstall: true,
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.value.installJob.state).toBe('running')
      }

      await new Promise(r => setTimeout(r, 60))

      expect(events).toEqual(['disconnectGateway', 'stop', 'clearStaleQr', 'install', 'start'])
      expect(capturedInstallOpts).toEqual({
        asset: 'node',
        force: true,
        mirrorBase: 'https://ghproxy.net',
      })

      const after = await coord.getLoginState()
      expect(after.napcat.assetKind).toBe('node')
    } finally {
      await coord.dispose()
      db.close()
    }
  })

  it('stages Shell 4.18.42 -> Node 4.18.42 force reinstall into a unique dir, preserves old install on download failure/cancel, and tolerates locked old files', async () => {
    const stateDir = makeTempDir('avenlo-qq-staged-upgrade-')
    const managedRoot = join(stateDir, 'napcat')
    const oldVersionDir = join(managedRoot, '4.18.42')
    mkdirSync(join(oldVersionDir, 'config'), { recursive: true })
    writeFileSync(join(oldVersionDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(oldVersionDir, 'napcat.mjs'), 'export {}\n', 'utf8')
    const lockedFile = join(oldVersionDir, 'NapCatWinBootHook.dll')
    writeFileSync(lockedFile, 'locked-binary', 'utf8')
    const oldClosedPort = await allocateClosedEphemeralPort()
    writeFileSync(
      join(oldVersionDir, 'config', 'webui.json'),
      JSON.stringify({ host: '127.0.0.1', port: oldClosedPort, token: 'old-shell-tok-1234' }),
      'utf8',
    )
    writeFileSync(
      join(stateDir, 'napcat.json'),
      JSON.stringify({
        version: '4.18.42',
        dir: oldVersionDir,
        versionDir: oldVersionDir,
        asset: 'NapCat.Shell.zip',
        webui: { host: '127.0.0.1', port: oldClosedPort, token: 'old-shell-tok-1234' },
        onebot: { host: '127.0.0.1', port: 3001, token: 'old-ob-tok-12345' },
      }),
      'utf8',
    )

    const validZipBuf = makeValidInstallZipBuf()
    const validZipDigest = `sha256:${createHash('sha256').update(validZipBuf).digest('hex')}`
    const release = {
      tag_name: 'v4.18.42',
      assets: [{
        name: 'NapCat.Shell.Windows.Node.zip',
        size: validZipBuf.length,
        browser_download_url: 'https://github.com/NapNeko/NapCatQQ/releases/download/v4.18.42/NapCat.Shell.Windows.Node.zip',
        digest: validZipDigest,
      }],
    }

    let failDownload = true
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      resolveHostIps: async () => ['1.1.1.1'],
      fetchImpl: async () => {
        if (failDownload) return new Response('gateway error', { status: 502 })
        return new Response(new Uint8Array(validZipBuf), { status: 200, headers: { 'content-length': String(validZipBuf.length) } })
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'tar.exe' && args[0] === '-tf') {
          cb(null, 'napcat.bat\nindex.js\nnode.exe\nnapcat/napcat.mjs\nnapcat/config/napcat.json\n', '')
          return
        }
        if (file === 'tar.exe' && args[0] === '-xf') {
          const destDir = args[args.indexOf('-C') + 1] ?? ''
          createStandaloneNodeTree(destDir)
          cb(null, '', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    // 1. Failed force reinstall MUST preserve existing 4.18.42 Shell install and remove failed staging dir
    await expect(prov.install({ release, asset: 'node', force: true })).rejects.toThrow(/下载源均失败/)
    expect(existsSync(join(oldVersionDir, 'launcher-user.bat'))).toBe(true)
    expect(readdirSync(managedRoot)).toEqual(['4.18.42'])
    const stillShell = await prov.detectManaged({ force: true })
    expect(stillShell.installed).toBe(true)
    expect(stillShell.assetKind).toBe('shell')
    expect(stillShell.dir).toBe(oldVersionDir)

    // 2. Cancelled force reinstall ALSO preserves existing install and cleans up staging dir
    const ac = new AbortController()
    ac.abort()
    await expect(prov.install({ release, asset: 'node', force: true, signal: ac.signal })).rejects.toThrow(/取消/)
    expect(existsSync(join(oldVersionDir, 'launcher-user.bat'))).toBe(true)
    expect(readdirSync(managedRoot)).toEqual(['4.18.42'])

    // 3. Successful force reinstall while old DLL handle is held open on Windows (simulating EBUSY lock)
    //    succeeds into unique 4.18.42-node-<8hex> dir, flips manifest atomically, and never fails on EBUSY!
    failDownload = false
    const lockFd = openSync(lockedFile, 'r+')
    try {
      const upgraded = await prov.install({
        release,
        asset: 'node',
        force: true,
        ...(await allocateClosedEphemeralPortPair()),
      })
      expect(upgraded.ok).toBe(true)
      expect(upgraded.version).toBe('4.18.42')
      expect(upgraded.assetKind).toBe('node')
      expect(upgraded.launcher).toBe('napcat.bat')
      expect(upgraded.versionDir).not.toBe(oldVersionDir)
      expect(upgraded.versionDir).toMatch(/4\.18\.42-node-[0-9a-f]{8}$/u)
      expect(existsSync(join(upgraded.dir, 'napcat', 'config', 'webui.json'))).toBe(true)
    } finally {
      closeSync(lockFd)
      prov.dispose()
    }
  })

  it('stops post-restart managed NapCat (wasOwned=false) when WMI verifies NapCat metadata and skips unverified PIDs', async () => {
    const stateDir = makeTempDir('avenlo-qq-post-restart-stop-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-shell-deadbeef')
    mkdirSync(join(napcatDir, 'config'), { recursive: true })
    writeFileSync(join(napcatDir, 'launcher-user.bat'), '@echo off\r\n', 'utf8')
    writeFileSync(join(napcatDir, 'napcat.mjs'), 'export {}\n', 'utf8')

    // Bind a real loopback server so detectManaged sees running=true and stop() verifies port close
    const server = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    writeFileSync(
      join(napcatDir, 'config', 'webui.json'),
      JSON.stringify({ host: '127.0.0.1', port, token: 'restart-tok-12345' }),
      'utf8',
    )

    const killedPids: string[] = []
    let wmiJson = JSON.stringify({
      ProcessId: 8801,
      ExecutablePath: 'C:\\Tools\\unrelated-service.exe',
      CommandLine: `unrelated-service --port ${port}`,
    })

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'netstat.exe') {
          cb(null, `  TCP    127.0.0.1:${port}    0.0.0.0:0    LISTENING    8801\r\n`, '')
          return
        }
        if (file === 'powershell.exe' && args.some(a => a.includes('Win32_Process'))) {
          cb(null, wmiJson, '')
          return
        }
        if (file === 'taskkill.exe') {
          const idx = args.indexOf('/PID')
          if (idx >= 0 && args[idx + 1]) killedPids.push(args[idx + 1]!)
          // Simulate process termination closing the listening WebUI port
          if (server.listening) {
            server.close(() => { cb(null, 'SUCCESS', '') })
          } else {
            cb(null, 'SUCCESS', '')
          }
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    try {
      // Fresh provisioner after app restart: startedAt === 0, hasOwnedProcess() === false, managed.running === true
      expect(prov.startedAt).toBe(0)
      expect(prov.hasOwnedProcess()).toBe(false)
      const detected = await prov.detectManaged({ force: true })
      expect(detected.installed).toBe(true)
      expect(detected.managed).toBe(true)
      expect(detected.running).toBe(true)

      // 1. Unverified PID on webuiPort MUST NOT be killed
      const unverifiedStop = await prov.stop(200)
      expect(unverifiedStop.ok).toBe(false)
      expect(unverifiedStop.stopped).toBe(false)
      expect(killedPids).toEqual([])

      // 2. WMI-verified NapCat process on webuiPort IS terminated even with wasOwned=false
      wmiJson = JSON.stringify({
        ProcessId: 8801,
        ExecutablePath: join(napcatDir, 'NapCatWinBootMain.exe'),
        CommandLine: `"${join(napcatDir, 'NapCatWinBootMain.exe')}"`,
      })
      const verifiedStop = await prov.stop(2_000)
      expect(verifiedStop).toEqual({ ok: true, stopped: true })
      expect(killedPids).toEqual(['8801'])
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      }
      prov.dispose()
    }
  })
})

describe('startup cancellation, 30s default timeout, and WebUI warmup retries (BUG B)', () => {
  it('defaults NapCatProvisioner.start() waitMs to 30_000ms (not 90_000ms) and aborts immediately via cancelStart() / stop()', async () => {
    expect(DEFAULT_NAPCAT_START_WAIT_MS).toBe(30_000)
    expect(DEFAULT_WEBUI_READY_TIMEOUT_MS).toBe(15_000)
    expect(DEFAULT_WEBUI_RETRY_INTERVAL_MS).toBe(800)

    const stateDir = makeTempDir('avenlo-qq-start-cancel-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node-12345678')
    createStandaloneNodeTree(napcatDir)
    const cancelClosedPort = await allocateClosedEphemeralPort()
    writeFileSync(
      join(napcatDir, 'napcat', 'config', 'webui.json'),
      JSON.stringify({ host: '127.0.0.1', port: cancelClosedPort, token: 'tok-cancel-12345' }),
      'utf8',
    )

    // 1. cancelStart() aborts wait loop immediately (<500ms) and kills child tree
    const killedPids: string[] = []
    let spawnSeq = 0
    let onSpawned: (() => void) | null = null
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        spawnSeq += 1
        const child = makeFakeChild(9200 + spawnSeq)
        onSpawned?.()
        return child
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'taskkill.exe') {
          const idx = args.indexOf('/PID')
          if (idx >= 0 && args[idx + 1]) killedPids.push(args[idx + 1]!)
          cb(null, 'SUCCESS', '')
          return
        }
        cb(new Error('stub'), '', '')
      },
    })

    const spawned1 = new Promise<void>((resolve) => { onSpawned = resolve })
    const t0 = Date.now()
    const startP1 = prov.start({ waitMs: 30_000, allowQqRunning: true })
    await spawned1
    await new Promise(r => setTimeout(r, 25))
    prov.cancelStart()
    const cancelledRes = await startP1
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(cancelledRes.ok).toBe(false)
    if (!cancelledRes.ok) expect(cancelledRes.reason).toBe('cancelled')
    expect(killedPids).toContain('9201')
    expect(prov.hasOwnedProcess()).toBe(false)
    expect(prov.lastError).toBe('')

    // 2. stop() invokes cancelStart() mid-startup, kills spawned child, and resolves cleanly
    const spawned2 = new Promise<void>((resolve) => { onSpawned = resolve })
    const startP2 = prov.start({ waitMs: 30_000, allowQqRunning: true })
    await spawned2
    await new Promise(r => setTimeout(r, 25))
    const stopRes = await prov.stop(1_000)
    const cancelledRes2 = await startP2
    expect(stopRes).toEqual({ ok: true, stopped: true })
    expect(cancelledRes2.ok).toBe(false)
    if (!cancelledRes2.ok) expect(cancelledRes2.reason).toBe('cancelled')
    expect(killedPids).toContain('9202')
    prov.dispose()

    // 3. Default waitMs (omitted) times out right after 30_000ms on injectable clock (not 90_000ms)
    let fakeClock = 1_000_000
    let settled = false
    let spawnClockTriggered = false
    const timedProv = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      now: () => fakeClock,
      spawnImpl: () => {
        spawnClockTriggered = true
        return makeFakeChild(9301)
      },
      execFileImpl: (file, _args, _opts, cb) => {
        if (file === 'taskkill.exe') { cb(null, 'SUCCESS', ''); return }
        cb(new Error('stub'), '', '')
      },
    })
    const defaultStartP = timedProv.start({ allowQqRunning: true }).then((r) => { settled = true; return r })
    while (!spawnClockTriggered) await new Promise(r => setTimeout(r, 5))
    // Advance +29_000ms: still below 30_000ms default timeout
    fakeClock += 29_000
    await new Promise(r => setTimeout(r, 30))
    expect(settled).toBe(false)
    // Advance another +1_500ms (total +30_500ms, well below legacy 90_000ms): exits with timeout
    fakeClock += 1_500
    const timeoutRes = await defaultStartP
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) {
      expect(timeoutRes.reason).toBe('start-failed')
      expect(timeoutRes.error).toContain('超时')
    }
    timedProv.dispose()
  })

  it('suppresses pollQqInternal during startingManaged, retries transient ECONNREFUSED/token-init/QRCode Get Error in waitWebuiReady, and cancels cleanly on qq_stop', async () => {
    const stateDir = makeTempDir('avenlo-qq-webui-warmup-')
    const db = new DatabaseSync(':memory:')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node-abcd1234')
    createStandaloneNodeTree(napcatDir)

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })

    const startGate: { release: (() => void) | null } = { release: null }
    let startCalled = 0
    let stopCalled = 0
    let checkStatusCalls = 0
    let loginAttempt = 0
    let qrAttempt = 0
    let observedQr = ''

    prov.detectManaged = async () => ({
      installed: true,
      dir: napcatDir,
      versionDir: napcatDir,
      version: '4.18.42',
      managed: true,
      webuiPort: 6099,
      webuiToken: 'tok-warmup-12345',
      webuiHost: '127.0.0.1',
      onebotPort: 3001,
      onebotToken: 'ob-warmup-12345',
      onebotHost: '127.0.0.1',
      running: false,
      launcher: 'napcat.bat',
      asset: 'NapCat.Shell.Windows.Node.zip',
      assetKind: 'node',
    })
    prov.getObservedQrUrl = () => observedQr
    prov.start = async () => {
      startCalled += 1
      await new Promise<void>((resolve) => { startGate.release = resolve })
      return { ok: true, alreadyRunning: false, pid: 9401, webuiPort: 6099, onebotPort: 3001, launcher: 'napcat.bat' }
    }
    prov.stop = async () => {
      stopCalled += 1
      startGate.release?.()
      return { ok: true, stopped: true }
    }

    const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

    const coord = new QqLoginCoordinator({
      stateDir,
      sql: db,
      platform: 'win32',
      provisioner: prov,
      webuiReadyTimeoutMs: 2_000,
      webuiRetryIntervalMs: 15,
      createWebui: ({ baseUrl, token }) => new NapCatWebUI({
        baseUrl,
        token,
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url)
          const path = new URL(url).pathname
          if (path === '/api/QQLogin/CheckLoginStatus') {
            checkStatusCalls += 1
            return jsonRes({ code: 0, data: { isLogin: false, loginPhase: 'waiting_qrcode' } })
          }
          if (path === '/api/auth/login') {
            loginAttempt += 1
            if (loginAttempt === 1) {
              const err = new TypeError('fetch failed')
              Object.defineProperty(err, 'cause', { value: { code: 'ECONNREFUSED' } })
              throw err
            }
            if (loginAttempt === 2) {
              return jsonRes({ code: -1, message: 'Server token not initialized', data: null })
            }
            return jsonRes({ code: 0, data: { Credential: 'cred-warmup-ok' } })
          }
          if (path === '/api/QQLogin/GetQQLoginQrcode') {
            qrAttempt += 1
            if (qrAttempt === 1) {
              return jsonRes({ code: -1, message: 'QRCode Get Error', data: null })
            }
            if (qrAttempt === 2) {
              return jsonRes({ code: 0, data: { qrcode: '' } })
            }
            return jsonRes({ code: 0, data: { qrcode: 'https://ssl.ptlogin2.qq.com/node-qr-ready' } })
          }
          if (path === '/api/QQLogin/GetQuickLoginListNew') {
            return jsonRes({ code: 0, data: [] })
          }
          return jsonRes({ code: 0, data: {} })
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

    try {
      // 1. Kick off qq_connect -> enters startManagedAndFetchQr (startingManaged = true)
      const connectP = coord.performLoginAction({ action: 'qq_connect' })
      while (!startGate.release) await new Promise(r => setTimeout(r, 5))
      expect(startCalled).toBe(1)

      // Premature qq_poll MUST NOT invoke webui.checkStatus() or flash ECONNREFUSED!
      const prematurePoll = await coord.performLoginAction({ action: 'qq_poll' })
      expect(prematurePoll.ok).toBe(true)
      expect(checkStatusCalls).toBe(0)
      if (prematurePoll.ok) {
        expect(prematurePoll.value.login.error).toBe('')
        expect(prematurePoll.value.login.phase).toBe('generating_qrcode')
      }

      // Release provisioner.start() -> waitWebuiReady retries ECONNREFUSED, Server token not initialized,
      // QRCode Get Error, and empty qrcode, then succeeds with QR SVG and ZERO error!
      startGate.release()
      const connectRes = await connectP
      expect(connectRes.ok).toBe(true)
      expect(loginAttempt).toBe(3)
      expect(qrAttempt).toBe(3)
      if (connectRes.ok) {
        expect(connectRes.value.login.error).toBe('')
        expect(connectRes.value.login.phase).toBe('waiting_qrcode')
        expect(connectRes.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
      }

      // 2. Stdout QR fallback works immediately when login succeeded and getQr keeps failing with QRCode Get Error
      loginAttempt = 2
      qrAttempt = 0
      observedQr = 'https://ssl.ptlogin2.qq.com/stdout-fallback-immediate'
      startGate.release = null
      prov.start = async () => ({ ok: true, alreadyRunning: false, pid: 9402, webuiPort: 6099, onebotPort: 3001, launcher: 'napcat.bat' })
      const fallbackRes = await coord.performLoginAction({ action: 'qq_start' })
      expect(fallbackRes.ok).toBe(true)
      if (fallbackRes.ok) {
        expect(fallbackRes.value.login.error).toBe('')
        expect(fallbackRes.value.login.phase).toBe('waiting_qrcode')
        expect(fallbackRes.value.login.qrDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
      }

      // 3. Mid-startup qq_stop cancels in-flight startManagedAndFetchQr cleanly with idle phase and no error
      observedQr = ''
      startGate.release = null
      prov.start = async () => {
        await new Promise<void>((resolve) => { startGate.release = resolve })
        return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }
      }
      const pendingStart = coord.performLoginAction({ action: 'qq_start' })
      while (!startGate.release) await new Promise(r => setTimeout(r, 5))
      const stopRes = await coord.performLoginAction({ action: 'qq_stop' })
      await pendingStart
      expect(stopCalled).toBe(1)
      expect(stopRes.ok).toBe(true)
      if (stopRes.ok) {
        expect(stopRes.value.login.phase).toBe('idle')
        expect(stopRes.value.login.error).toBe('')
        expect(stopRes.value.napcat.lastError).toBe('')
      }
    } finally {
      await coord.dispose()
      db.close()
    }
  })

  it('auto-upgrades managed Shell install when qq_connect explicitly specifies asset="node" even without forceReinstall', async () => {
    const stateDir = makeTempDir('avenlo-qq-asset-node-upgrade-')
    const db = new DatabaseSync(':memory:')
    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      execFileImpl: (_f, _a, _o, cb) => { cb(new Error('stub'), '', '') },
    })
    let installArgs: { asset?: string | undefined; force?: boolean | undefined } | null = null
    prov.detectManaged = async () => ({
      installed: true,
      dir: join(stateDir, 'napcat', '4.18.42'),
      versionDir: join(stateDir, 'napcat', '4.18.42'),
      version: '4.18.42',
      managed: true,
      webuiPort: 6099,
      webuiToken: 'tok-shell-1234',
      webuiHost: '127.0.0.1',
      onebotPort: 3001,
      onebotToken: 'ob-shell-1234',
      onebotHost: '127.0.0.1',
      running: false,
      launcher: 'launcher-user.bat',
      asset: 'NapCat.Shell.zip',
      assetKind: 'shell',
    })
    prov.stop = async () => ({ ok: true, stopped: true })
    prov.clearStaleQr = async () => undefined
    prov.install = async (opts) => {
      installArgs = { asset: opts?.asset, force: opts?.force }
      return {
        ok: true, alreadyInstalled: false, installed: true,
        dir: join(stateDir, 'napcat', '4.18.42-node'), versionDir: join(stateDir, 'napcat', '4.18.42-node'),
        version: '4.18.42', managed: true, webuiPort: 6099, webuiToken: 'tok-node-1234', webuiHost: '127.0.0.1',
        onebotPort: 3001, onebotToken: 'ob-node-1234', onebotHost: '127.0.0.1',
        running: false, launcher: 'napcat.bat', asset: 'NapCat.Shell.Windows.Node.zip', assetKind: 'node',
      }
    }
    prov.start = async () => ({ ok: false, reason: 'start-failed', error: 'stub-stop' })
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
    try {
      const res = await coord.performLoginAction({ action: 'qq_connect', asset: 'node' })
      expect(res.ok).toBe(true)
      await new Promise(r => setTimeout(r, 30))
      expect(installArgs).toEqual({ asset: 'node', force: true })
    } finally {
      await coord.dispose()
      db.close()
    }
  })

  it('regression #164-F2: awaits cancelled start cleanup before spawning replacement child and never clobbers new child ownership', async () => {
    const stateDir = makeTempDir('avenlo-qq-start-race-')
    const napcatDir = join(stateDir, 'napcat', '4.18.42-node-race')
    createStandaloneNodeTree(napcatDir)

    const srv = createServer((_req, res) => { res.end('ok') })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    const openPort = (srv.address() as { port: number }).port
    const tmpSrv = createServer()
    await new Promise<void>(resolve => tmpSrv.listen(0, '127.0.0.1', resolve))
    const closedPort = (tmpSrv.address() as { port: number }).port
    await new Promise<void>((resolve) => { tmpSrv.close(() => { resolve() }) })

    let spawnCount = 0
    const spawnedPids: number[] = []
    const taskkillGate: { release: (() => void) | null } = { release: null }
    let taskkill1Completed = false
    let currentPort = closedPort

    const prov = new NapCatProvisioner({
      stateDir,
      platform: 'win32',
      qqCommonPaths: [],
      spawnImpl: () => {
        spawnCount += 1
        const pid = spawnCount === 1 ? 5001 : 5002
        spawnedPids.push(pid)
        if (spawnCount === 2) {
          expect(taskkill1Completed).toBe(true)
        }
        return makeFakeChild(pid)
      },
      execFileImpl: (file, args, _opts, cb) => {
        if (file === 'taskkill.exe' && args.includes('5001')) {
          taskkillGate.release = () => {
            taskkill1Completed = true
            currentPort = openPort
            cb(null, 'SUCCESS', '')
          }
          return
        }
        if (file === 'taskkill.exe') { cb(null, 'SUCCESS', ''); return }
        cb(new Error('stub'), '', '')
      },
    })
    prov.detectManaged = async () => ({
      installed: true,
      dir: napcatDir,
      versionDir: napcatDir,
      version: '4.18.42',
      managed: true,
      webuiPort: currentPort,
      webuiToken: 'tok-race-123456',
      webuiHost: '127.0.0.1',
      onebotPort: 3001,
      onebotToken: 'ob-race-123456',
      onebotHost: '127.0.0.1',
      running: false,
      launcher: 'napcat.bat',
      asset: 'NapCat.Shell.Windows.Node.zip',
      assetKind: 'node',
    })

    try {
      const start1 = prov.start({ allowQqRunning: true, waitMs: 5_000 })
      while (spawnedPids.length < 1) await new Promise(r => setTimeout(r, 5))
      prov.cancelStart()
      while (!taskkillGate.release) await new Promise(r => setTimeout(r, 5))

      // Launch start #2 while start #1 is still awaiting terminateChildTree(child1)
      const start2 = prov.start({ allowQqRunning: true, waitMs: 5_000 })
      await new Promise(r => setTimeout(r, 25))
      expect(spawnedPids).toEqual([5001])

      // Complete child1 termination -> start #1 finishes cleanly, then start #2 spawns child2 and keeps ownership
      taskkillGate.release()
      const [res1, res2] = await Promise.all([start1, start2])
      expect(res1.ok).toBe(false)
      if (!res1.ok) expect(res1.reason).toBe('cancelled')
      expect(res2.ok).toBe(true)
      if (res2.ok) expect(res2.pid).toBe(5002)
      expect(spawnedPids).toEqual([5001, 5002])
      expect(prov.hasOwnedProcess()).toBe(true)
    } finally {
      prov.dispose()
      await new Promise<void>((resolve) => { srv.close(() => { resolve() }) })
    }
  })

  it('regression #164-F5: waitWebuiReady and NapCatWebUI.dispose abort stalled in-flight fetch immediately instead of stalling 8s', async () => {
    const stalledFetch: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
      const sig = init?.signal
      if (sig?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        return
      }
      sig?.addEventListener('abort', () => {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      }, { once: true })
    })

    // 1. waitWebuiReady aborts in-flight login fetch promptly on caller AbortController.abort()
    const webui1 = new NapCatWebUI({
      baseUrl: 'http://127.0.0.1:6099',
      token: 'tok-abort-test',
      timeoutMs: 8_000,
      fetchImpl: stalledFetch,
    })
    const ac = new AbortController()
    const t0 = Date.now()
    const timer = setTimeout(() => { ac.abort() }, 30)
    const outcome = await waitWebuiReady({
      webui: webui1,
      provisioner: { getObservedQrUrl: () => '', readQrPng: async () => '' },
      timeoutMs: 8_000,
      retryIntervalMs: 50,
      nowMs: Date.now,
      isAborted: () => ac.signal.aborted,
      signal: ac.signal,
    })
    clearTimeout(timer)
    const elapsed1 = Date.now() - t0
    expect(outcome).toEqual({ kind: 'aborted' })
    expect(elapsed1).toBeLessThan(1_000)
    webui1.dispose()

    // 2. webui.dispose() aborts an in-flight login fetch immediately with kind: 'disposed'
    const webui2 = new NapCatWebUI({
      baseUrl: 'http://127.0.0.1:6099',
      token: 'tok-dispose-test',
      timeoutMs: 8_000,
      fetchImpl: stalledFetch,
    })
    const t1 = Date.now()
    const timer2 = setTimeout(() => { webui2.dispose() }, 30)
    await expect(webui2.login()).rejects.toThrow('WebUI 客户端已释放')
    clearTimeout(timer2)
    expect(Date.now() - t1).toBeLessThan(1_000)
  })
})
