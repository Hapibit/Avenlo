/**
 * Non-hydrating, fail-closed Windows cloud-only placeholder attribute prober (`[IO.File]::GetAttributes`)
 * with instance-scoped short-lived LRU caching and same-tick micro-batch PowerShell stdin coalescing.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { normalize } from 'node:path'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { errnoCode, hasAsciiControl, lruSet } from './shared.ts'

/** Win32 `FILE_ATTRIBUTE_OFFLINE` (`0x1000`). */
export const WIN32_FILE_ATTRIBUTE_OFFLINE = 0x1000
/** Win32 `FILE_ATTRIBUTE_RECALL_ON_OPEN` (`0x40000`). */
export const WIN32_FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x40_000
/** Win32 `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` (`0x400000`). */
export const WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400_000
/** Combined Win32 attribute mask identifying cloud-only / dehydrated placeholder files. */
export const WIN32_CLOUD_PLACEHOLDER_MASK =
  WIN32_FILE_ATTRIBUTE_OFFLINE
  | WIN32_FILE_ATTRIBUTE_RECALL_ON_OPEN
  | WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS

const CLOUD_ATTR_QUERY_TIMEOUT_MS = 4_000
const CLOUD_ATTR_CACHE_TTL_MS = 10_000
const UNVERIFIED_CLOUD_ATTR_CACHE_TTL_MS = 2_000
const MAX_CLOUD_ATTR_CACHE = 512
const MAX_ATTR_STDOUT_BYTES = 262_144
const ATTR_PROBE_FAILED = -1
const ATTR_PROBE_MISSING = -2

/** Expected child-process teardown errno codes suppressed during timeout/abort cleanup. */
export const CHILD_KILL_CODES: ReadonlySet<string> = new Set([
  'ESRCH',
  'EPERM',
  'EPIPE',
  'ERR_STREAM_DESTROYED',
])

/** Discriminated Windows cloud-placeholder verification outcome (`unverified` fails closed). */
export type WindowsCloudPlaceholderStatus = 'local' | 'placeholder' | 'unverified'

/** Minimal `lstat` metadata used to key short-lived cloud-placeholder attribute cache entries. */
export interface CloudPlaceholderStatHint {
  readonly size: number
  readonly mtimeMs: number
}

/** Injectable predicate checking whether `filePath` is an unhydrated cloud-only placeholder. */
export type CloudPlaceholderDetector = (
  filePath: string,
  statHint?: CloudPlaceholderStatHint,
  signal?: AbortSignal,
) => boolean | Promise<boolean>

/** Minimal child-process handle required for batched PowerShell file-attribute probing. */
export interface WindowsAttrProbeProcess {
  readonly stdin: ChildProcess['stdin']
  readonly stdout: ChildProcess['stdout']
  readonly killed: boolean
  kill(): boolean
  on(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown
}

/** Construction options for an isolated {@link WindowsCloudAttributeProber} instance. */
export interface WindowsCloudAttributeProberOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly pathExists?: ((targetPath: string) => boolean | Promise<boolean>) | undefined
  readonly cloudAttrTimeoutMs?: number | undefined
  readonly cloudAttrCacheTtlMs?: number | undefined
  readonly spawnAttrPowerShell?: (() => WindowsAttrProbeProcess) | undefined
}

interface CachedCloudAttrEntry {
  readonly status: WindowsCloudPlaceholderStatus
  readonly checkedAt: number
}

interface CoalescedAttrWaiter {
  settled: boolean
  onAbortedAfterFlush?: (() => void) | undefined
  readonly deliver: (attr: number) => void
}

/** Non-hydrating `lstat` existence check treating permission/busy locks as existing paths. */
export async function defaultDiskPathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch (err: unknown) {
    const code = errnoCode(err)
    return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
  }
}

function abortReasonError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  if (reason !== undefined) {
    return new DOMException(typeof reason === 'string' ? reason : 'The operation was aborted.', 'AbortError')
  }
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** Return `true` when a raw Win32 `dwFileAttributes` bitmask carries cloud-placeholder recall/offline bits. */
export function hasWindowsCloudPlaceholderAttributes(attributes: number): boolean {
  if (!Number.isFinite(attributes) || attributes < 0) return false
  return (Math.trunc(attributes) & WIN32_CLOUD_PLACEHOLDER_MASK) !== 0
}

const WIN32_BATCH_ATTR_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'while ($null -ne ($b64 = [Console]::In.ReadLine())) {',
  '  if ($b64.Length -eq 0) { continue }',
  '  try {',
  '    $p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))',
  '    $a = [int][System.IO.File]::GetAttributes($p)',
  '    [Console]::Out.WriteLine($b64 + "`t" + $a)',
  '    [Console]::Out.Flush()',
  '  } catch [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] {',
  `    [Console]::Out.WriteLine($b64 + "\`t${String(ATTR_PROBE_MISSING)}")`,
  '    [Console]::Out.Flush()',
  '  } catch {',
  `    [Console]::Out.WriteLine($b64 + "\`t${String(ATTR_PROBE_FAILED)}")`,
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\n')

function cloudCacheKey(filePath: string, hint: CloudPlaceholderStatHint): string {
  return `${normalize(filePath).toLowerCase()}|${String(Math.trunc(hint.mtimeMs))}|${String(hint.size)}`
}

function parseBatchAttributeChunks(
  chunks: readonly Buffer[],
  byBase64: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, number> {
  if (chunks.length === 0) return new Map()
  const rawText = Buffer.concat(chunks).toString('utf8')
  const lastLf = rawText.lastIndexOf('\n')
  if (lastLf < 0) return new Map()
  const text = rawText.slice(0, lastLf)
  const out = new Map<string, number>()
  for (const rawLine of text.split(/\r?\n/u)) {
    const tabIdx = rawLine.indexOf('\t')
    if (tabIdx <= 0) continue
    const b64 = rawLine.slice(0, tabIdx).trim()
    const rawAttr = rawLine.slice(tabIdx + 1).trim()
    if (!rawAttr) continue
    const attr = Number(rawAttr)
    const targets = byBase64.get(b64)
    if (targets === undefined || !Number.isFinite(attr)) continue
    for (const target of targets) out.set(target, Math.trunc(attr))
  }
  return out
}

/**
 * Query raw Win32 `[IO.File]::GetAttributes` bitmasks for a batch of paths in a single non-hydrating
 * PowerShell invocation using Base64-encoded UTF-8 stdin lines (zero shell/script injection surface).
 * On timeout, returns all complete newline-terminated lines already received before killing the child.
 */
export function queryWindowsFileAttributesBatch(
  filePaths: readonly string[],
  options: {
    readonly platform?: NodeJS.Platform | undefined
    readonly timeoutMs?: number | undefined
    readonly signal?: AbortSignal | undefined
    readonly spawnPowerShell?: (() => WindowsAttrProbeProcess) | undefined
  } = {},
): Promise<ReadonlyMap<string, number>> {
  options.signal?.throwIfAborted()
  const platform = options.platform ?? process.platform
  if (platform !== 'win32' || filePaths.length === 0) {
    return Promise.resolve(new Map())
  }

  const byBase64 = new Map<string, string[]>()
  for (const rawPath of filePaths) {
    const norm = normalize(rawPath)
    if (!norm || hasAsciiControl(norm)) continue
    const b64 = Buffer.from(norm, 'utf8').toString('base64')
    const list = byBase64.get(b64)
    if (list === undefined) byBase64.set(b64, [norm])
    else list.push(norm)
  }
  if (byBase64.size === 0) return Promise.resolve(new Map())

  return new Promise<ReadonlyMap<string, number>>((resolve, reject) => {
    let settled = false
    let child: WindowsAttrProbeProcess | undefined
    const chunks: Buffer[] = []
    let totalBytes = 0

    const teardown = (killChild: boolean): void => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (killChild && child !== undefined && !child.killed) {
        try {
          child.kill()
        } catch (killErr: unknown) {
          reportPetUnexpectedFallback('windows-cloud-attr-kill', killErr, CHILD_KILL_CODES)
        }
      }
    }

    const finish = (out: ReadonlyMap<string, number>, killChild: boolean): void => {
      if (settled) return
      settled = true
      teardown(killChild)
      resolve(out)
    }

    const failAbort = (): void => {
      if (settled) return
      settled = true
      teardown(true)
      reject(abortReasonError(options.signal))
    }

    const onAbort = (): void => { failAbort() }
    const timer = setTimeout(() => {
      finish(parseBatchAttributeChunks(chunks, byBase64), true)
    }, options.timeoutMs ?? CLOUD_ATTR_QUERY_TIMEOUT_MS)
    timer.unref()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted === true) {
      failAbort()
      return
    }

    try {
      const spawnFn = options.spawnPowerShell ?? (() => spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WIN32_BATCH_ATTR_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
      ))
      child = spawnFn()
      const stdout = child.stdout
      const stdin = child.stdin
      if (stdout === null || stdin === null) {
        finish(new Map(), true)
        return
      }
      stdout.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        if (totalBytes < MAX_ATTR_STDOUT_BYTES) {
          const slice = buf.subarray(0, MAX_ATTR_STDOUT_BYTES - totalBytes)
          chunks.push(slice)
          totalBytes += slice.length
        }
      })
      stdout.on('error', () => { finish(parseBatchAttributeChunks(chunks, byBase64), true) })
      stdin.on('error', () => { finish(parseBatchAttributeChunks(chunks, byBase64), true) })
      child.on('error', () => { finish(parseBatchAttributeChunks(chunks, byBase64), false) })
      child.on('close', () => { finish(parseBatchAttributeChunks(chunks, byBase64), false) })
      stdin.end(`${[...byBase64.keys()].join('\n')}\n`)
    } catch (spawnErr: unknown) {
      reportPetUnexpectedFallback('windows-cloud-attr-spawn', spawnErr, CHILD_KILL_CODES)
      finish(new Map(), true)
    }
  })
}

/**
 * Instance-scoped Windows cloud-placeholder attribute prober encapsulating short-lived
 * `(path, mtimeMs, size)` LRU caching and same-tick micro-batch PowerShell query coalescing.
 */
export class WindowsCloudAttributeProber {
  private readonly options: WindowsCloudAttributeProberOptions
  private readonly cloudAttrCache = new Map<string, CachedCloudAttrEntry>()
  private pendingMicroBatch: Map<string, Set<CoalescedAttrWaiter>> | undefined

  constructor(options: WindowsCloudAttributeProberOptions = {}) {
    this.options = options
  }

  /** Effective target platform configured on this prober instance. */
  get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  /** Clear instance-local cached cloud-placeholder attribute entries. */
  clearCache(): void {
    this.cloudAttrCache.clear()
  }

  private requestCoalescedAttribute(filePath: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted()
    const norm = normalize(filePath)
    return new Promise<number>((resolve, reject) => {
      const waiter: CoalescedAttrWaiter = {
        settled: false,
        deliver: (attr: number) => {
          if (waiter.settled) return
          waiter.settled = true
          signal?.removeEventListener('abort', onAbort)
          resolve(attr)
        },
      }
      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        const pendingSet = this.pendingMicroBatch?.get(norm)
        if (pendingSet !== undefined) {
          pendingSet.delete(waiter)
          if (pendingSet.size === 0) this.pendingMicroBatch?.delete(norm)
        }
        waiter.onAbortedAfterFlush?.()
        reject(abortReasonError(signal))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted === true) {
        onAbort()
        return
      }

      if (this.pendingMicroBatch === undefined) {
        this.pendingMicroBatch = new Map()
        queueMicrotask(() => {
          const batch = this.pendingMicroBatch
          this.pendingMicroBatch = undefined
          if (batch === undefined || batch.size === 0) return
          const activeWaiters: CoalescedAttrWaiter[] = []
          for (const set of batch.values()) {
            for (const w of set) {
              if (!w.settled) activeWaiters.push(w)
            }
          }
          if (activeWaiters.length === 0) return
          let remainingActive = activeWaiters.length
          const batchCtrl = new AbortController()
          const decrementActive = (): void => {
            remainingActive = Math.max(0, remainingActive - 1)
            if (remainingActive === 0) batchCtrl.abort()
          }
          for (const w of activeWaiters) {
            w.onAbortedAfterFlush = decrementActive
          }
          const paths = [...batch.keys()]
          void queryWindowsFileAttributesBatch(paths, {
            platform: this.platform,
            timeoutMs: this.options.cloudAttrTimeoutMs,
            signal: batchCtrl.signal,
            spawnPowerShell: this.options.spawnAttrPowerShell,
          }).then(
            (attrMap) => {
              for (const [key, set] of batch) {
                const attr = attrMap.get(key) ?? ATTR_PROBE_FAILED
                for (const w of set) w.deliver(attr)
              }
            },
            () => {
              for (const set of batch.values()) {
                for (const w of set) w.deliver(ATTR_PROBE_FAILED)
              }
            },
          )
        })
      }

      const existing = this.pendingMicroBatch.get(norm)
      if (existing === undefined) this.pendingMicroBatch.set(norm, new Set([waiter]))
      else existing.add(waiter)
    })
  }

  /**
   * Probe Windows cloud-placeholder status (`'local' | 'placeholder' | 'unverified'`) without reading
   * file contents. Throws immediately when `signal` is aborted; fails closed (`'unverified'`) on Windows
   * when an existing file's attribute probe fails or times out.
   */
  async probeCloudPlaceholderStatus(
    filePath: string,
    statHint?: CloudPlaceholderStatHint,
    signal?: AbortSignal,
  ): Promise<WindowsCloudPlaceholderStatus> {
    signal?.throwIfAborted()
    if (this.platform !== 'win32') return 'local'
    const ttlVerified = this.options.cloudAttrCacheTtlMs ?? CLOUD_ATTR_CACHE_TTL_MS
    const now = Date.now()
    if (statHint !== undefined) {
      const key = cloudCacheKey(filePath, statHint)
      const cached = this.cloudAttrCache.get(key)
      if (cached !== undefined) {
        const ttl = cached.status === 'unverified'
          ? Math.min(ttlVerified, UNVERIFIED_CLOUD_ATTR_CACHE_TTL_MS)
          : ttlVerified
        if (now - cached.checkedAt <= ttl) return cached.status
      }
    }

    const attr = await this.requestCoalescedAttribute(filePath, signal)
    signal?.throwIfAborted()

    if (attr >= 0) {
      const status: WindowsCloudPlaceholderStatus = hasWindowsCloudPlaceholderAttributes(attr) ? 'placeholder' : 'local'
      if (statHint !== undefined) {
        lruSet(this.cloudAttrCache, cloudCacheKey(filePath, statHint), { status, checkedAt: Date.now() }, MAX_CLOUD_ATTR_CACHE)
      }
      return status
    }

    if (attr === ATTR_PROBE_MISSING) return 'local'

    const checkExists = this.options.pathExists ?? defaultDiskPathExists
    const exists = await checkExists(normalize(filePath))
    signal?.throwIfAborted()
    if (!exists) return 'local'

    if (statHint !== undefined) {
      lruSet(
        this.cloudAttrCache,
        cloudCacheKey(filePath, statHint),
        { status: 'unverified', checkedAt: Date.now() },
        MAX_CLOUD_ATTR_CACHE,
      )
    }
    return 'unverified'
  }

  /**
   * Return `true` when `filePath` is a Windows cloud-only placeholder OR an unverified existing Windows
   * file whose attribute probe timed out/failed (fail-closed zero-hydration guard). Throws on `AbortSignal`.
   */
  async isCloudPlaceholder(
    filePath: string,
    statHint?: CloudPlaceholderStatHint,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const status = await this.probeCloudPlaceholderStatus(filePath, statHint, signal)
    return status !== 'local'
  }
}
