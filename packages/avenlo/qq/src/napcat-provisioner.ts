/**
 * Managed NapCat provisioner: QQ NT detection, managed installation, loopback-enforced launcher
 * lifecycle, targeted QQ shutdown, and PNG QR fallback.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/napcat.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/napcat-provisioner.ts
 */

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LoggerLike, QqInstallJobState } from './types.ts'
import { runNapcatInstallPipeline, type NapCatInstallProgress } from './napcat-installer.ts'
import { runNapcatLocalImport } from './napcat-local-import.ts'
import {
  clearManagedQrPngFiles,
  collectUniqueValidPorts,
  consumeNapcatOutputLine,
  detectQQUnix,
  detectQQWindows,
  findListeningPidOnPort,
  findRemainingOpenPort,
  formatNapcatStartFailure,
  isVerifiedNapcatProcessPid,
  readManagedQrPngFile,
  stopVerifiedNapcatOnPorts,
  waitForNapcatPortReady,
  type DetectedQqInfo,
} from './napcat-qq-detect.ts'
import {
  asValidPort,
  ensureNapcatTokens,
  isNapcatDir,
  isPortOpen,
  isStandaloneNodeNapcatDir,
  locateNapcatDir,
  NapCatInstallError,
  pickLauncher,
  readJsonSafe,
  readNapcatConfigFiles,
  scrubSensitiveLine,
  syncManagedWebuiPort,
  versionFromDirName,
  writeJsonAtomic,
} from './napcat-provisioner-helpers.ts'
import { errorMessageOf, isInside, samePath } from './qq-shared-utils.ts'

export {
  ensureNapcatTokens,
  isNapcatProcessMetadata,
  isPortFree,
  isPortOpen,
  isStandaloneNodeNapcatDir,
  LAUNCHER_ORDER,
  locateNapcatDir,
  looksLikeQrPng,
  NAPCAT_ASSETS,
  NAPCAT_MIRROR_DEFAULTS,
  NAPCAT_RELEASE_API,
  NapCatInstallError,
  pickFreePort,
  pickLauncher,
  pickReleaseAsset,
  resolveDownloadUrl,
  resolveNapcatConfigDir,
  scrubSensitiveLine,
  validateMirrorBaseUrl,
  validateZipEntryNames,
  validateZipMagic,
  waitPortClosed,
  type EnsuredNapcatTokens,
  type NapCatReleaseAsset,
} from './napcat-provisioner-helpers.ts'
export {
  computeFileSha256,
  lookupPinnedNapcatSha256,
  parseSha256Digest,
  PINNED_NAPCAT_SHA256,
  pinnedNapcatDigestKey,
} from './napcat-digest.ts'
export type { NapCatInstallProgress } from './napcat-installer.ts'
export type { DetectedQqInfo } from './napcat-qq-detect.ts'

/** Detected managed NapCat installation snapshot (tokens stay host-internal). */
export interface DetectedManagedNapcat {
  readonly installed: boolean
  readonly dir: string
  readonly versionDir: string
  readonly version: string
  readonly managed: boolean
  readonly webuiPort: number
  readonly webuiToken: string
  readonly webuiHost: string
  readonly onebotPort: number
  readonly onebotToken: string
  readonly onebotHost: string
  readonly running: boolean
  readonly launcher: string
  readonly asset: string
  readonly assetKind: 'shell' | 'node'
}

/** Default WebUI port-readiness timeout for `NapCatProvisioner.start()` in milliseconds. */
export const DEFAULT_NAPCAT_START_WAIT_MS = 30_000 as const

/** Failure outcome returned by `NapCatProvisioner.start()`, discriminated by `reason`. */
export type NapCatStartFailure =
  | { readonly ok: false; readonly reason: 'cancelled'; readonly error: string; readonly pid?: number; readonly webuiPort?: number }
  | { readonly ok: false; readonly reason: 'needs-install'; readonly error: string }
  | { readonly ok: false; readonly reason: 'needs-qq-stop'; readonly error: string; readonly launcher: string }
  | ({ readonly ok: false; readonly reason: 'needs-uac' | 'start-failed'; readonly error: string }
    & { readonly launcher?: string; readonly pid?: number; readonly webuiPort?: number; readonly logTail?: readonly string[] })

/** Strict discriminated union returned by `NapCatProvisioner.start()`. */
export type NapCatStartResult =
  | { readonly ok: true; readonly alreadyRunning: true; readonly pid: number; readonly webuiPort: number; readonly launcher: string }
  | ({ readonly ok: true; readonly alreadyRunning: false; readonly pid: number; readonly webuiPort: number }
    & { readonly onebotPort: number; readonly launcher: string })
  | NapCatStartFailure

/** Callback signature compatible with `node:child_process.execFile`. */
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { readonly windowsHide?: boolean; readonly timeout?: number; readonly maxBuffer?: number; readonly encoding?: 'utf8' },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown

/** Callback signature compatible with `node:child_process.spawn`. */
export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** Options passed to `NapCatProvisioner.install()`. */
export interface NapCatInstallOptions {
  readonly mirrorBase?: string | undefined
  readonly asset?: string | undefined
  readonly assetUrl?: string | undefined
  readonly expectedSha256?: string | undefined
  readonly pinnedDigests?: Readonly<Record<string, string>> | undefined
  readonly signal?: AbortSignal | undefined
  readonly onProgress?: ((p: NapCatInstallProgress) => void) | undefined
  readonly release?: unknown
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly releaseTimeoutMs?: number | undefined
  readonly force?: boolean | undefined
  readonly webuiPortStart?: number | undefined
  readonly onebotPortStart?: number | undefined
  readonly minZipBytes?: number | undefined
  readonly stallMs?: number | undefined
}

/** Constructor options for `NapCatProvisioner`. */
export interface NapCatProvisionerOptions {
  readonly stateDir: string
  readonly log?: LoggerLike | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly execFileImpl?: ExecFileLike | undefined
  readonly spawnImpl?: SpawnLike | undefined
  readonly platform?: string | undefined
  readonly now?: (() => number) | undefined
  readonly qqCommonPaths?: readonly string[] | undefined
}

const STAGE_LABELS: Readonly<Record<string, string>> = {
  detect: '检测 QQ', resolve: '获取版本', prepare: '准备安装',
  download: '下载安装包', extract: '解压', configure: '写配置', done: '完成',
}

function listSubdirsReverse(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(root, e.name)).sort().reverse()
  } catch { return [] }
}

const defaultExecFile: ExecFileLike = (file, args, opts, cb) => {
  execFile(file, args, opts, (err, stdout, stderr) => { cb(err, stdout, stderr) })
}

/** Managed NapCat lifecycle controller (detect, install, configure, start, stop, QR PNG fallback). */
export class NapCatProvisioner {
  /** Directory storing managed NapCat installs and manifest JSON. */
  readonly stateDir: string
  /** Target OS platform identifier (`process.platform` by default). */
  readonly platform: string
  /** Most recent human-readable install or start error message. */
  lastError = ''
  /** Epoch timestamp (ms) when this provisioner last started an owned NapCat process, or `0`. */
  startedAt = 0

  private readonly log: LoggerLike | undefined
  private readonly customFetchImpl: typeof fetch | undefined
  private readonly fetchImpl: typeof fetch
  private readonly resolveHostIps: ((hostname: string) => Promise<readonly string[]>) | undefined
  private readonly execFileImpl: ExecFileLike
  private readonly spawnImpl: SpawnLike
  private readonly now: () => number
  private readonly qqCommonPaths: readonly string[] | null
  private child: ChildProcess | null = null
  private childPid = 0
  private stopInFlightPromise: Promise<{ readonly ok: boolean; readonly stopped: boolean; readonly error?: string }> | null = null
  private verifiedRunning = false
  private lastStartTerminateFailed = false
  private startAbort: AbortController | null = null
  private startInFlight: Promise<NapCatStartResult> | null = null
  private installInFlight: Promise<DetectedManagedNapcat & { readonly ok: true; readonly alreadyInstalled: boolean }> | null = null
  private installInFlightSignal: AbortSignal | undefined
  private readonly childState: {
    exitCode: number | null
    exitSignal: NodeJS.Signals | null
    exited: boolean
    spawnError: string
    observedPort: number
    observedQrUrl: string
    startupHint: string
  } = { exitCode: null, exitSignal: null, exited: false, spawnError: '', observedPort: 0, observedQrUrl: '', startupHint: '' }
  private logBuffer = ''
  private logTail: string[] = []
  private qqCache: { readonly at: number; readonly value: DetectedQqInfo } | null = null
  private managedCache: { readonly at: number; readonly uin: string; readonly value: DetectedManagedNapcat } | null = null
  private installJob: { state: QqInstallJobState; stage: string; percent: number; log: string } = {
    state: 'idle', stage: '', percent: 0, log: '',
  }

  constructor(options: NapCatProvisionerOptions) {
    if (!options.stateDir.trim()) throw new Error('NapCatProvisioner requires a non-empty stateDir')
    this.stateDir = options.stateDir
    this.platform = options.platform ?? process.platform
    this.log = options.log
    this.customFetchImpl = options.fetchImpl
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.resolveHostIps = options.resolveHostIps
    this.execFileImpl = options.execFileImpl ?? defaultExecFile
    this.spawnImpl = options.spawnImpl ?? spawn
    this.now = options.now ?? Date.now
    this.qqCommonPaths = options.qqCommonPaths ?? null
  }

  /** Return and ensure the managed root directory (`<stateDir>/napcat`).
   * @returns Managed NapCat root directory path. */
  managedRoot(): string {
    mkdirSync(this.stateDir, { recursive: true })
    return join(this.stateDir, 'napcat')
  }

  /** Return the path of the managed manifest (`<stateDir>/napcat.json`).
   * @returns Managed manifest file path. */
  manifestPath(): string {
    mkdirSync(this.stateDir, { recursive: true })
    return join(this.stateDir, 'napcat.json')
  }

  /** Return a snapshot of the current install job progress.
   * @returns Current install job state, stage, percent, and scrubbed log tail. */
  installJobSnapshot(): { readonly state: QqInstallJobState; readonly stage: string; readonly percent: number; readonly log: string } {
    return { ...this.installJob }
  }

  /** Return the latest QR login URL parsed from launcher stdout (`二维码解码URL:`), if any.
   * @returns Observed QR URL string or empty string. */
  getObservedQrUrl(): string {
    return this.childState.observedQrUrl
  }

  /** Return `true` when this provisioner spawned a NapCat child that may still need cleanup.
   * @returns `true` if a spawned child or owned NapCat process is tracked. */
  hasOwnedProcess(): boolean {
    return (this.child !== null && this.child.exitCode === null) || this.startedAt > 0
  }

  private setInstallJob(state: QqInstallJobState, stage: string, percent: number, message = ''): void {
    this.installJob.state = state
    this.installJob.stage = stage
    if (Number.isFinite(percent)) this.installJob.percent = Math.max(0, Math.min(100, Math.round(percent)))
    if (message) {
      const line = `[${stage}] ${scrubSensitiveLine(message)}`
      const next = this.installJob.log ? `${this.installJob.log}\n${line}` : line
      this.installJob.log = next.length > 4000 ? next.slice(-4000) : next
    }
  }

  /** Detect local QQ NT installation and running state (30s TTL cache).
   * @param options - Optional cache-bypass flag.
   * @returns Detected QQ NT installation and process metadata. */
  async detectQQ(options: { readonly force?: boolean } = {}): Promise<DetectedQqInfo> {
    if (!options.force && this.qqCache && this.now() - this.qqCache.at < 30_000) return this.qqCache.value
    const exec = (cmd: string, args: readonly string[], timeoutMs: number, maxBuffer?: number) =>
      this.runExec(cmd, args, timeoutMs, maxBuffer)
    const value = this.platform === 'win32'
      ? await detectQQWindows(exec, this.qqCommonPaths)
      : await detectQQUnix(this.platform, exec, this.qqCommonPaths)
    this.qqCache = { at: this.now(), value }
    return value
  }

  /** Detect an installed managed NapCat, reading `onebot11_<uin>.json` first when `uin` is supplied.
   * @param options - Cache bypass, directory override, and preferred QQ UIN.
   * @returns Detected managed NapCat installation snapshot. */
  async detectManaged(
    options: { readonly force?: boolean; readonly dir?: string; readonly uin?: string } = {},
  ): Promise<DetectedManagedNapcat> {
    const uinKey = (options.uin ?? '').replace(/\D/gu, '')
    const cacheHit = !options.force && !options.dir && this.managedCache !== null
      && this.managedCache.uin === uinKey && this.now() - this.managedCache.at < 2_000
    if (cacheHit && this.managedCache) return this.managedCache.value
    const manifest = readJsonSafe(this.manifestPath())
    const candidates: Array<{ readonly versionDir: string; readonly dir: string }> = []
    if (options.dir) candidates.push({ versionDir: '', dir: options.dir })
    if (manifest && typeof manifest.dir === 'string' && manifest.dir) {
      candidates.push({ versionDir: typeof manifest.versionDir === 'string' ? manifest.versionDir : '', dir: manifest.dir })
    }
    for (const entry of listSubdirsReverse(this.managedRoot())) candidates.push({ versionDir: entry, dir: '' })
    for (const c of candidates) {
      const resolvedDir = c.dir && isNapcatDir(c.dir) ? c.dir : (c.versionDir ? locateNapcatDir(c.versionDir) : '')
      if (!resolvedDir) continue
      const manifestMatchesDir = Boolean(manifest && typeof manifest.dir === 'string' && samePath(manifest.dir, resolvedDir, this.platform))
      const cfg = readNapcatConfigFiles(resolvedDir, manifest, uinKey, {
        preferManifestWebuiPort: this.verifiedRunning && manifestMatchesDir,
      })
      const portOpen = asValidPort(cfg.webuiPort) !== null && await isPortOpen(cfg.webuiPort, { timeoutMs: 500 })
      const marker = c.versionDir ? readJsonSafe(join(c.versionDir, '.dsh-napcat.json')) : null
      const asset = (typeof marker?.asset === 'string' ? marker.asset : '')
        || (typeof manifest?.asset === 'string' ? manifest.asset : '')
      const version = (typeof marker?.version === 'string' ? marker.version : '')
        || (typeof manifest?.version === 'string' ? manifest.version : '')
        || versionFromDirName(c.versionDir || resolvedDir)
      const launcher = pickLauncher(resolvedDir)
      const value: DetectedManagedNapcat = {
        installed: true,
        dir: resolvedDir,
        versionDir: c.versionDir,
        version,
        managed: isInside(this.managedRoot(), resolvedDir),
        webuiPort: cfg.webuiPort,
        webuiToken: cfg.webuiToken,
        webuiHost: cfg.webuiHost,
        onebotPort: cfg.onebotPort,
        onebotToken: cfg.onebotToken,
        onebotHost: cfg.onebotHost,
        running: portOpen,
        launcher: launcher?.name ?? '',
        asset,
        assetKind: (/windows\.node/iu.test(asset) || isStandaloneNodeNapcatDir(resolvedDir)) ? 'node' : 'shell',
      }
      this.managedCache = { at: this.now(), uin: uinKey, value }
      return value
    }
    const empty: DetectedManagedNapcat = {
      installed: false, dir: '', versionDir: '', version: '', managed: true,
      webuiPort: 0, webuiToken: '', webuiHost: '127.0.0.1',
      onebotPort: 0, onebotToken: '', onebotHost: '127.0.0.1',
      running: false, launcher: '', asset: '', assetKind: 'shell',
    }
    this.managedCache = { at: this.now(), uin: uinKey, value: empty }
    return empty
  }

  /** Download, validate, extract, and configure managed NapCat on Windows with single-flight locking and mirror rotation.
   * @param options - Mirror, asset, cancellation signal, progress callback, and test hooks.
   * @returns Installed managed NapCat metadata and `alreadyInstalled` flag. */
  async install(
    options: NapCatInstallOptions = {},
  ): Promise<DetectedManagedNapcat & { readonly ok: true; readonly alreadyInstalled: boolean }> {
    if (this.installInFlight) {
      if (this.installInFlightSignal?.aborted) {
        try {
          await this.installInFlight
        } catch (prevErr) {
          this.log?.info?.(`[avenlo-qq/napcat] prior aborted install settled: ${errorMessageOf(prevErr)}`)
        }
      } else {
        return this.installInFlight
      }
    }
    const run = this.performInstall(options).finally(() => {
      if (this.installInFlight === run) {
        this.installInFlight = null
        this.installInFlightSignal = undefined
      }
    })
    this.installInFlight = run
    this.installInFlightSignal = options.signal
    return run
  }

  private async performInstall(
    options: NapCatInstallOptions,
  ): Promise<DetectedManagedNapcat & { readonly ok: true; readonly alreadyInstalled: boolean }> {
    this.lastError = ''
    this.installJob = { state: 'running', stage: STAGE_LABELS.detect ?? '检测 QQ', percent: 0, log: '' }
    const report = (stageKey: string, percent: number, message: string): void => {
      const stage = STAGE_LABELS[stageKey] ?? stageKey
      this.setInstallJob('running', stage, percent, message)
      options.onProgress?.({ stage, stageKey, percent: Math.round(percent), message })
    }
    try {
      if (this.platform !== 'win32') {
        throw new NapCatInstallError('自动安装仅支持 Windows，请使用外部 NapCat 模式', { stage: 'platform', code: 'UNSUPPORTED_PLATFORM' })
      }
      report('detect', 3, '正在检测本机 QQ…')
      const qq = await this.detectQQ({ force: true })
      const existing = await this.detectManaged({ force: true })
      if (existing.installed && !options.force) {
        this.setInstallJob('done', STAGE_LABELS.done ?? '完成', 100, '已安装，直接复用')
        return { ...existing, ok: true, alreadyInstalled: true }
      }
      if (options.force && (existing.running || this.hasOwnedProcess())) {
        const stopRes = await this.stop()
        if (!stopRes.ok) {
          throw new NapCatInstallError(stopRes.error ?? '重装前无法停止运行中的 NapCat，请先手动关闭后重试', {
            stage: 'prepare',
            code: 'STOP_FAILED',
          })
        }
      }
      const effectiveFetch = options.fetchImpl ?? this.customFetchImpl ?? this.fetchImpl
      const usePinnedHttps = !options.fetchImpl && !this.customFetchImpl
      await runNapcatInstallPipeline({
        managedRoot: this.managedRoot(),
        manifestPath: this.manifestPath(),
        platform: this.platform,
        qqInstalled: qq.installed,
        fetchImpl: effectiveFetch,
        usePinnedHttps,
        resolveHostIps: options.resolveHostIps ?? this.resolveHostIps,
        runExec: (cmd, args, timeout, maxBuf) => this.runExec(cmd, args, timeout, maxBuf),
        now: this.now,
        report,
        mirrorBase: options.mirrorBase,
        asset: options.asset,
        assetUrl: options.assetUrl,
        expectedSha256: options.expectedSha256,
        pinnedDigests: options.pinnedDigests,
        signal: options.signal,
        release: options.release,
        releaseTimeoutMs: options.releaseTimeoutMs,
        webuiPortStart: options.webuiPortStart,
        onebotPortStart: options.onebotPortStart,
        minZipBytes: options.minZipBytes,
        stallMs: options.stallMs,
      })
      this.managedCache = null
      this.setInstallJob('done', STAGE_LABELS.done ?? '完成', 100, '安装完成')
      const detected = await this.detectManaged({ force: true })
      return { ...detected, ok: true, alreadyInstalled: false }
    } catch (err) {
      const cancelled = options.signal?.aborted === true
        || (err instanceof NapCatInstallError && err.code === 'INSTALL_CANCELLED')
      if (cancelled) {
        this.lastError = ''
        this.setInstallJob('cancelled', '已取消', this.installJob.percent, '已取消安装')
      } else {
        const msg = errorMessageOf(err)
        this.lastError = msg
        const failedStage = this.installJob.stage && this.installJob.stage !== '安装失败' ? this.installJob.stage : '安装中断'
        this.setInstallJob('failed', failedStage, this.installJob.percent, msg)
      }
      throw err
    }
  }

  /**
   * Import a user-supplied local NapCat `.zip` archive or already-extracted NapCat directory
   * into the managed install directory and configure loopback-only WebUI / OneBot tokens.
   * Coordinates with `installInFlight` so an aborting online download cannot race on manifest/cache.
   * @param sourcePath - Local filesystem path to a `.zip` package or extracted directory.
   * @param options - Optional WebUI / OneBot loopback start ports.
   * @returns Detected managed NapCat snapshot after import.
   */
  async importLocal(
    sourcePath: string,
    options: { readonly webuiPortStart?: number | undefined; readonly onebotPortStart?: number | undefined } = {},
  ): Promise<DetectedManagedNapcat> {
    if (this.installInFlight) {
      try {
        await this.installInFlight
      } catch (prevErr) {
        this.log?.info?.(`[avenlo-qq/napcat] prior install settled before local import: ${errorMessageOf(prevErr)}`)
      }
    }
    const run = this.performLocalImport(sourcePath, options).finally(() => {
      if (this.installInFlight === run) {
        this.installInFlight = null
        this.installInFlightSignal = undefined
      }
    })
    this.installInFlight = run
    this.installInFlightSignal = undefined
    return run
  }

  private async performLocalImport(
    sourcePath: string,
    options: { readonly webuiPortStart?: number | undefined; readonly onebotPortStart?: number | undefined },
  ): Promise<DetectedManagedNapcat & { readonly ok: true; readonly alreadyInstalled: boolean }> {
    this.lastError = ''
    this.setInstallJob('running', '导入本地安装包', 25, '正在校验本地路径与 NapCat 目录结构…')
    try {
      await runNapcatLocalImport({
        sourcePath,
        managedRoot: this.managedRoot(),
        manifestPath: this.manifestPath(),
        platform: this.platform,
        runExec: (cmd, args, timeout, maxBuf) => this.runExec(cmd, args, timeout, maxBuf),
        now: this.now,
        webuiPortStart: options.webuiPortStart,
        onebotPortStart: options.onebotPortStart,
      })
      this.managedCache = null
      this.setInstallJob('done', '本地导入完成', 100, '已导入本地 NapCat 并写入本机回环配置')
      const detected = await this.detectManaged({ force: true })
      return { ...detected, ok: true, alreadyInstalled: false }
    } catch (err) {
      const msg = errorMessageOf(err)
      this.lastError = msg
      this.setInstallJob('failed', '本地导入失败', 0, msg)
      throw err
    }
  }

  private resetChildState(): void {
    Object.assign(this.childState, {
      exitCode: null, exitSignal: null, exited: false,
      spawnError: '', startupHint: '', observedPort: 0, observedQrUrl: '',
    })
  }

  private async terminateChildTree(child: ChildProcess | null, fallbackPid = 0): Promise<boolean> {
    if (!child || child.exitCode !== null) return true
    const pid = child.pid ?? fallbackPid
    if (this.platform === 'win32' && pid > 0) {
      const res = await this.runExec('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 15_000)
      return !res.error
    }
    try {
      child.kill()
      return true
    } catch (err) {
      this.log?.warn?.(`[avenlo-qq/napcat] failed to kill NapCat child: ${errorMessageOf(err)}`)
      return false
    }
  }

  /** Abort any in-flight `start()` wait loop and terminate its spawned child process. */
  cancelStart(): void {
    const ctrl = this.startAbort
    if (ctrl && !ctrl.signal.aborted) ctrl.abort()
    if (!this.startInFlight && this.child && this.child.exitCode === null) {
      void this.terminateChildTree(this.child, this.childPid)
    }
  }

  /** Start managed NapCat via prioritized `.bat` launcher, failing fast on child spawn/exit crash or cancellation.
   * @param options - Optional UIN, QQ-running override, and WebUI readiness timeout.
   * @returns Start outcome with port, PID, or actionable failure hints. */
  async start(
    options: { readonly uin?: string; readonly allowQqRunning?: boolean; readonly waitMs?: number } = {},
  ): Promise<NapCatStartResult> {
    while (this.startInFlight || this.stopInFlightPromise) {
      if (this.stopInFlightPromise) {
        const stopping = this.stopInFlightPromise
        try { await stopping } catch (err) {
          this.log?.warn?.(`[avenlo-qq/napcat] prior stop settled before start: ${errorMessageOf(err)}`)
        }
        continue
      }
      if (this.startInFlight) {
        if (!this.startAbort?.signal.aborted) return this.startInFlight
        const draining = this.startInFlight
        try { await draining } catch (err) {
          this.log?.warn?.(`[avenlo-qq/napcat] prior cancelled start settled: ${errorMessageOf(err)}`)
        }
      }
    }
    const startCtrl = new AbortController()
    this.startAbort = startCtrl
    const run = this.performStart(options, startCtrl.signal).finally(() => {
      if (this.startAbort === startCtrl) this.startAbort = null
      if (this.startInFlight === run) this.startInFlight = null
    })
    this.startInFlight = run
    return run
  }

  private async performStart(
    options: { readonly uin?: string; readonly allowQqRunning?: boolean; readonly waitMs?: number },
    signal: AbortSignal,
  ): Promise<NapCatStartResult> {
    const isAborted = (): boolean => signal.aborted
    this.lastError = ''
    this.resetChildState()
    this.verifiedRunning = false
    this.lastStartTerminateFailed = false
    if (this.platform !== 'win32') return { ok: false, reason: 'start-failed', error: '托管启动仅支持 Windows' }
    const managed = await this.detectManaged({ force: true })
    if (isAborted()) return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }
    if (!managed.installed) return { ok: false, reason: 'needs-install', error: '尚未安装 NapCat' }
    const launcher = pickLauncher(managed.dir)
    if (!launcher) return { ok: false, reason: 'start-failed', error: 'NapCat 目录缺少启动器脚本，请重新安装' }
    const qq = await this.detectQQ({ force: true })
    if (isAborted()) return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }
    if (managed.assetKind !== 'node' && qq.running === true && options.allowQqRunning !== true) {
      return {
        ok: false, reason: 'needs-qq-stop', launcher: launcher.name,
        error: '检测到本机桌面 QQ 正在运行：同一账号不能同时登录桌面 QQ 与 NapCat，请先关闭 QQ 后继续',
      }
    }
    if (this.child && this.child.exitCode === null) {
      const portListening = asValidPort(managed.webuiPort) !== null
        && await isPortOpen(managed.webuiPort, { timeoutMs: 400 })
      if (isAborted()) return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }
      if (portListening) {
        return { ok: true, alreadyRunning: true, pid: this.childPid, webuiPort: managed.webuiPort, launcher: launcher.name }
      }
      await this.terminateChildTree(this.child, this.childPid)
      this.child = null
      this.childPid = 0
      this.startedAt = 0
      this.verifiedRunning = false
    }
    let { webuiPort, webuiToken, onebotPort, onebotToken } = managed
    if (asValidPort(webuiPort) === null || !webuiToken) {
      const tokens = await ensureNapcatTokens(managed.dir)
      if (isAborted()) return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat' }
      webuiPort = tokens.webui.port
      webuiToken = tokens.webui.token
      onebotPort = tokens.onebot.port
      onebotToken = tokens.onebot.token
    }
    const comspec = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
    const args = ['/d', '/s', '/c', 'call', launcher.path]
    const digits = (options.uin ?? '').replace(/\D/gu, '')
    if (digits) args.push('-q', digits)
    let child: ChildProcess
    try {
      child = this.spawnImpl(comspec, args, {
        cwd: managed.dir,
        env: { ...process.env, NAPCAT_WEBUI_SECRET_KEY: webuiToken, NAPCAT_WEBUI_PREFERRED_PORT: String(webuiPort) },
        windowsHide: true,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      const msg = `NapCat 启动失败：${errorMessageOf(err)}`
      this.lastError = msg
      return { ok: false, reason: launcher.needsUac ? 'needs-uac' : 'start-failed', error: msg, launcher: launcher.name }
    }
    const launchTimestamp = this.now()
    this.child = child
    this.childPid = child.pid ?? 0
    this.startedAt = launchTimestamp
    let actualPort = webuiPort
    let wakeWaiter: (() => void) | null = null
    const wakeLoop = (): void => { const fn = wakeWaiter; wakeWaiter = null; fn?.() }
    const waitTick = (ms: number): Promise<void> => (isAborted() ? Promise.resolve() : new Promise((resolve) => {
      const timer = setTimeout(() => { wakeWaiter = null; resolve() }, Math.max(1, ms))
      wakeWaiter = () => { clearTimeout(timer); resolve() }
    }))
    signal.addEventListener('abort', wakeLoop, { once: true })
    this.attachChildOutput(child, wakeLoop)
    child.once('error', (err) => {
      if (this.child === child) {
        this.childState.spawnError = errorMessageOf(err)
        this.childState.exited = true
      }
      wakeLoop()
    })
    child.once('exit', (code, signalName) => {
      if (this.child === child) {
        this.childState.exitCode = code
        this.childState.exitSignal = signalName
        this.childState.exited = true
      }
      wakeLoop()
      if (this.child === child && this.verifiedRunning) {
        void this.reconcileOwnedProcessAfterExit(child, actualPort, managed.dir)
      }
    })

    const waitMs = options.waitMs && options.waitMs > 0 ? options.waitMs : DEFAULT_NAPCAT_START_WAIT_MS
    let ready = false
    try {
      const probe = await waitForNapcatPortReady({
        webuiPort, waitMs, now: this.now, signal, childState: this.childState, waitTick,
      })
      ready = probe.ready
      actualPort = probe.actualPort
    } finally {
      signal.removeEventListener('abort', wakeLoop)
    }
    if (!ready || isAborted()) {
      const cancelled = isAborted()
      const failedPid = child.pid ?? this.childPid
      if (child.exitCode === null && child.pid) {
        this.lastStartTerminateFailed = !(await this.terminateChildTree(child, failedPid))
      }
      if (this.child === child) {
        this.child = null
        this.childPid = 0
        this.startedAt = 0
        this.verifiedRunning = false
      }
      this.managedCache = null
      if (cancelled) {
        this.lastError = ''
        return { ok: false, reason: 'cancelled', error: '已取消启动 NapCat', webuiPort, pid: failedPid }
      }
      const msg = formatNapcatStartFailure(this.childState, webuiPort, managed.assetKind)
      this.lastError = msg
      return {
        ok: false, reason: launcher.needsUac ? 'needs-uac' : 'start-failed',
        error: msg, webuiPort, pid: failedPid, logTail: this.logTail.slice(-20),
      }
    }
    this.startedAt = launchTimestamp
    this.verifiedRunning = true
    if (actualPort !== webuiPort) syncManagedWebuiPort(managed.dir, actualPort, webuiToken, this.log)
    const prevManifest = readJsonSafe(this.manifestPath()) ?? {}
    writeJsonAtomic(this.manifestPath(), {
      ...prevManifest,
      dir: managed.dir,
      version: managed.version,
      webui: { host: '127.0.0.1', port: actualPort, token: webuiToken },
      onebot: { host: '127.0.0.1', port: onebotPort, token: onebotToken },
      lastStartedAt: this.now(),
    })
    this.managedCache = null
    return { ok: true, alreadyRunning: false, pid: this.childPid, webuiPort: actualPort, onebotPort, launcher: launcher.name }
  }

  private async reconcileOwnedProcessAfterExit(child: ChildProcess, port: number, managedDir: string): Promise<void> {
    const isStale = (): boolean => this.child !== child || this.stopInFlightPromise !== null
    if (isStale()) return
    const exec = (cmd: string, args: readonly string[], timeoutMs: number, maxBuffer?: number) =>
      this.runExec(cmd, args, timeoutMs, maxBuffer)
    const ownerPid = asValidPort(port) !== null ? await findListeningPidOnPort(exec, port) : 0
    if (isStale()) return
    const verified = ownerPid > 0 && await isVerifiedNapcatProcessPid(exec, ownerPid, managedDir || this.managedRoot())
    if (isStale()) return
    if (!verified) {
      this.startedAt = 0
      this.verifiedRunning = false
    }
  }

  private attachChildOutput(child: ChildProcess, onSignal?: () => void): void {
    const onData = (chunk: Buffer | string): void => {
      this.logBuffer += String(chunk)
      if (this.logBuffer.length > 40_000) this.logBuffer = this.logBuffer.slice(-20_000)
      const lines = this.logBuffer.split(/\r?\n/u)
      this.logBuffer = lines.pop() ?? ''
      for (const raw of lines) consumeNapcatOutputLine(raw, this.childState, this.logTail, onSignal)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
  }

  /** Terminate ONLY `QQ.exe` processes matching the exact detected install path.
   * @returns Termination outcome, killed PIDs, and status summary. */
  async killQQForNapcat(): Promise<{ readonly ok: boolean; readonly killed: readonly number[]; readonly message: string }> {
    if (this.platform !== 'win32') return { ok: false, killed: [], message: '仅支持 Windows' }
    const qq = await this.detectQQ({ force: true })
    if (!qq.pathKnown || !qq.path || !qq.processesKnown) {
      return { ok: false, killed: [], message: '无法确认 QQ 精确安装路径，为防止误杀请手动退出 QQ' }
    }
    const targets = qq.processes.filter(p => p.path && samePath(p.path, qq.path, this.platform))
    const killed: number[] = []
    let failed = 0
    for (const proc of targets) {
      const res = await this.runExec('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], 15_000)
      if (res.error) failed += 1
      else killed.push(proc.pid)
    }
    this.qqCache = null
    return {
      ok: failed === 0,
      killed,
      message: failed > 0 ? `关闭了 ${killed.length} 个 QQ 进程，${failed} 个关闭失败` : `已关闭 ${killed.length} 个匹配路径的 QQ 进程`,
    }
  }

  /** Stop this provisioner's spawned child tree (including in-flight `start()`), or a WMI-verified managed NapCat process.
   * @param timeoutMs - Maximum milliseconds to wait for the WebUI port to close.
   * @returns Stop outcome flags and optional failure reason when cleanup cannot be verified. */
  stop(timeoutMs = 10_000): Promise<{ readonly ok: boolean; readonly stopped: boolean; readonly error?: string }> {
    if (this.platform !== 'win32') return Promise.resolve({ ok: false, stopped: false, error: '托管停止仅支持 Windows' })
    if (this.stopInFlightPromise) return this.stopInFlightPromise
    const run = Promise.resolve().then(() => this.performStop(timeoutMs)).finally(() => {
      if (this.stopInFlightPromise === run) this.stopInFlightPromise = null
    })
    this.stopInFlightPromise = run
    return run
  }

  private async performStop(timeoutMs: number): Promise<{ readonly ok: boolean; readonly stopped: boolean; readonly error?: string }> {
    const pendingStart = this.startInFlight
    const startingChild = pendingStart ? this.child : null
    const hadStartingChild = Boolean(startingChild && startingChild.exitCode === null)
    const preCancelObservedPort = asValidPort(this.childState.observedPort)
    let stopped = false
    let killFailed = false
    if (pendingStart) {
      this.cancelStart()
      await pendingStart.then(undefined, () => undefined)
      if (hadStartingChild) {
        if (this.lastStartTerminateFailed && startingChild?.exitCode === null) killFailed = true
        else stopped = true
      }
    }
    const childRef = this.child
    const childPid = childRef && childRef.exitCode === null ? (childRef.pid ?? this.childPid) : 0
    const wasOwned = this.startedAt > 0
    const managed = await this.detectManaged({ force: true })
    const ports = collectUniqueValidPorts([managed.webuiPort, this.childState.observedPort, preCancelObservedPort])
    const exec = (cmd: string, args: readonly string[], ms: number, maxBuf?: number) => this.runExec(cmd, args, ms, maxBuf)
    if (childPid > 0) {
      const res = await this.runExec('taskkill.exe', ['/PID', String(childPid), '/T', '/F'], 15_000)
      if (res.error) killFailed = true
      else stopped = true
    }
    if (ports.length > 0 && (wasOwned || hadStartingChild || (managed.installed && managed.managed))) {
      const portStop = await stopVerifiedNapcatOnPorts({
        runExec: exec, ports, managedDir: managed.dir || this.managedRoot(), initialStopped: stopped, log: this.log,
      })
      stopped = portStop.stopped
      killFailed = killFailed || portStop.killFailed
    }
    const openPort = await findRemainingOpenPort(ports, stopped, timeoutMs)
    this.managedCache = null
    const stillAliveChild = killFailed && (
      (childPid > 0 && childRef?.exitCode === null)
      || (hadStartingChild && startingChild?.exitCode === null)
    )
    if (openPort !== null || stillAliveChild) {
      const msg = openPort !== null
        ? `NapCat 停止未完成：本机 WebUI 端口 ${openPort} 仍在监听`
        : '停止 NapCat 进程失败，请检查权限或手动关闭'
      this.lastError = msg
      return { ok: false, stopped: false, error: msg }
    }
    this.child = null
    this.childPid = 0
    this.startedAt = 0
    this.verifiedRunning = false
    this.lastStartTerminateFailed = false
    this.childState.observedPort = 0
    this.childState.observedQrUrl = ''
    if (stopped) this.lastError = ''
    return { ok: true, stopped }
  }

  /** Read NapCat's cached `qrcode.png` as a `data:image/png;base64,...` URI (IHDR `64..2048`, `>= 100B`).
   * @param minMtimeMs - Minimum required mtime (ms); returns `null` if only stale PNGs exist when `> 0`.
   * @returns Base64 PNG data URL or `null`. */
  async readQrPng(minMtimeMs = 0): Promise<string | null> {
    const managed = await this.detectManaged()
    return readManagedQrPngFile(managed.dir, minMtimeMs)
  }

  /** Delete stale cached `qrcode.png` files and clear observed stdout QR URL (invoke on explicit QR refresh or account switch). */
  async clearStaleQr(): Promise<void> {
    this.childState.observedQrUrl = ''
    const managed = await this.detectManaged()
    clearManagedQrPngFiles(managed.dir, this.log)
  }

  private runExec(
    command: string,
    args: readonly string[],
    timeoutMs: number,
    maxBuffer = 8 * 1024 * 1024,
  ): Promise<{ readonly error: Error | null; readonly stdout: string; readonly stderr: string }> {
    return new Promise((resolve) => {
      try {
        const opts = { windowsHide: true, timeout: timeoutMs, maxBuffer, encoding: 'utf8' as const }
        this.execFileImpl(command, args, opts, (error, stdout, stderr) => { resolve({ error, stdout, stderr }) })
      } catch (err) {
        resolve({ error: err instanceof Error ? err : new Error(String(err)), stdout: '', stderr: '' })
      }
    })
  }

  /** Reset in-memory caches and child reference (preserving active child handle while `stop()` is in-flight). */
  dispose(): void {
    if (this.startAbort && !this.startAbort.signal.aborted) this.startAbort.abort()
    this.qqCache = null
    this.managedCache = null
    if (this.stopInFlightPromise === null) {
      this.child = null
      this.childPid = 0
      this.verifiedRunning = false
      this.childState.observedQrUrl = ''
    }
  }
}
