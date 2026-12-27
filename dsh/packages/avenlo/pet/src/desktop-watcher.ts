/**
 * Opt-in top-level desktop directory watcher and readonly Windows desktop icon
 * coordinate resolver (`IShellWindows` -> `IFolderView::GetItemPosition`).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { watch, type FSWatcher } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import { isAbortFailure, reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { lstatOptional } from './file-organizer-security.ts'
import {
  applyOrganizeUserRules, findMatchingOrganizeExclusion, normalizeOrganizeUserRules,
  type NormalizedOrganizeUserRules, type PetOrganizeUserRules,
} from './file-organizer-rules.ts'
import { classifySniffedFile, isRestrictedOrganizerPath, sniffFilenameOnly, sniffLocalFile } from './file-organizer.ts'
import { addBoundedSet, pickDefined } from './shared.ts'
import type { PetFileSniffResult } from './types.ts'
import {
  WindowsDesktopEnvironment, parseWindowsUserShellDesktopOutput, resolveDefaultDesktopDir, type CloudPlaceholderDetector,
} from './windows-known-folders.ts'

export { parseWindowsUserShellDesktopOutput }

const PROCESS_TEARDOWN_CODES = new Set(['ESRCH', 'EPERM', 'EPIPE', 'ERR_STREAM_DESTROYED'])
const WATCH_DIR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'])

const DESKTOP_WATCH_SETTLE_MS = 450
const DESKTOP_RECONCILE_MS = 5_000
const ICON_LOCATE_TIMEOUT_MS = 4_000
const ICON_WORKER_STARTUP_TIMEOUT_MS = 8_000
const ICON_WORKER_IDLE_MS = 15_000
const ICON_SNAPSHOT_TTL_MS = 350
const MAX_DISCOVERY_CACHE = 256
const MAX_WRITE_SETTLE_RETRIES = 5

/** Discovery notification payload emitted when a newly settled regular desktop file is detected. */
export interface DesktopDiscoveryPayload {
  readonly path: string
  readonly name: string
  readonly sniff: PetFileSniffResult
  readonly category: string
  readonly reason: string
  readonly quip?: string
  readonly iconDip?: { readonly x: number; readonly y: number }
}

const WIN32_ICON_PROBE_PREAMBLE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DshDesktopShell {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [ComImport, Guid("85CB6900-4D95-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
  public interface IShellWindows {
    int Count { get; }
    [return: MarshalAs(UnmanagedType.IDispatch)] object Item(object index);
    [return: MarshalAs(UnmanagedType.IUnknown)] object _NewEnum();
    void Register([MarshalAs(UnmanagedType.IDispatch)] object pid, int hwnd, int swClass, out int plCookie);
    void RegisterPending(int lThreadId, object pvarloc, object pvarlocRoot, int swClass, out int plCookie);
    void Revoke(int lCookie);
    void OnNavigate(int lCookie, object pvarloc);
    void OnActivated(int lCookie, int fActive);
    [return: MarshalAs(UnmanagedType.IDispatch)] object FindWindowSW(ref object pvarloc, ref object pvarlocRoot, int swClass, out int phwnd, int swfwOptions);
  }

  [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IServiceProvider {
    int QueryService(ref Guid guidService, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
  }

  [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellBrowser {
    void GetWindow(out IntPtr phwnd);
    void ContextSensitiveHelp(bool fEnterMode);
    void InsertMenusSB(IntPtr hmenuShared, IntPtr lpMenuWidths);
    void SetMenuSB(IntPtr hmenuShared, IntPtr holemenuRes, IntPtr hwndActiveObject);
    void RemoveMenusSB(IntPtr hmenuShared);
    void SetStatusTextSB([MarshalAs(UnmanagedType.LPWStr)] string pszStatusText);
    void EnableModelessSB(bool fEnable);
    void TranslateAcceleratorSB(IntPtr pmsg, ushort wID);
    void BrowseObject(IntPtr pidl, uint wFlags);
    void GetViewStateStream(uint grfMode, out IntPtr ppStrm);
    void GetControlWindow(uint id, out IntPtr lphwnd);
    void SendControlMsg(uint id, uint uMsg, IntPtr wParam, IntPtr lParam, out IntPtr pret);
    void QueryActiveShellView([MarshalAs(UnmanagedType.Interface)] out object ppshv);
  }

  [ComImport, Guid("000214E3-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellView {
    void GetWindow(out IntPtr phwnd);
  }

  [ComImport, Guid("cde725b0-ccc9-4519-917e-325d72fab4ce"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IFolderView {
    void GetCurrentViewMode(out uint pViewMode);
    void SetCurrentViewMode(uint ViewMode);
    void GetFolder(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
    void Item(int iItemIndex, out IntPtr ppidl);
    void ItemCount(uint uFlags, out int pcItems);
    void Items(uint uFlags, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
    void GetSelectionMarkedItem(out int piItem);
    void GetFocusedItem(out int piItem);
    void GetItemPosition(IntPtr pidl, out POINT ppt);
  }

  [ComImport, Guid("000214E6-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellFolder {
    void ParseDisplayName(IntPtr hwnd, IntPtr pbc, [MarshalAs(UnmanagedType.LPWStr)] string pszDisplayName, ref uint pchEaten, out IntPtr ppidl, ref uint pdwAttributes);
    void EnumObjects(IntPtr hwnd, uint grfFlags, out IntPtr ppenumIDList);
    void BindToObject(IntPtr pidl, IntPtr pbc, ref Guid riid, out IntPtr ppv);
    void BindToStorage(IntPtr pidl, IntPtr pbc, ref Guid riid, out IntPtr ppv);
    int CompareIDs(IntPtr lParam, IntPtr pidl1, IntPtr pidl2);
    void CreateViewObject(IntPtr hwndOwner, ref Guid riid, out IntPtr ppv);
    void GetAttributesOf(uint cidl, IntPtr apidl, ref uint rgfInOut);
    void GetUIObjectOf(IntPtr hwndOwner, uint cidl, IntPtr apidl, ref Guid riid, ref uint rgfReserved, out IntPtr ppv);
    int GetDisplayNameOf(IntPtr pidl, uint uFlags, IntPtr pName);
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string className, string windowName);

  [DllImport("user32.dll")]
  public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

  [DllImport("user32.dll")]
  public static extern uint GetDpiForWindow(IntPtr hWnd);

  [DllImport("shell32.dll")]
  public static extern void ILFree(IntPtr pidl);

  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  public static extern int StrRetToBuf(IntPtr pstr, IntPtr pidl, StringBuilder pszBuf, uint cchBuf);

  private static string ReadPidlName(IShellFolder folder, IntPtr pidl, uint flags, IntPtr strRetMem, StringBuilder buf) {
    buf.Length = 0;
    if (folder.GetDisplayNameOf(pidl, flags, strRetMem) != 0) return "";
    if (StrRetToBuf(strRetMem, pidl, buf, (uint)buf.Capacity) != 0) return "";
    return buf.ToString();
  }

  public static string[] SnapshotDesktopIcons() {
    var shellWindowsType = Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"));
    var sw = (IShellWindows)Activator.CreateInstance(shellWindowsType);
    object loc = 0;
    object root = null;
    int hwnd = 0;
    var disp = sw.FindWindowSW(ref loc, ref root, 8 /* SWC_DESKTOP */, out hwnd, 1 /* SWFO_NEEDDISPATCH */);
    if (disp == null) return new string[0];
    var sp = (IServiceProvider)disp;
    var sidTop = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
    var iidSB = typeof(IShellBrowser).GUID;
    object sbObj;
    sp.QueryService(ref sidTop, ref iidSB, out sbObj);
    if (sbObj == null) return new string[0];
    var sb = (IShellBrowser)sbObj;
    object svObj;
    sb.QueryActiveShellView(out svObj);
    if (svObj == null) return new string[0];
    var sv = (IShellView)svObj;
    IntPtr defViewHwnd = IntPtr.Zero;
    sv.GetWindow(out defViewHwnd);
    IntPtr listHwnd = defViewHwnd != IntPtr.Zero ? FindWindowEx(defViewHwnd, IntPtr.Zero, "SysListView32", null) : IntPtr.Zero;
    if (listHwnd == IntPtr.Zero) listHwnd = defViewHwnd != IntPtr.Zero ? defViewHwnd : new IntPtr(hwnd);
    var fv = (IFolderView)svObj;
    var iidSF = typeof(IShellFolder).GUID;
    object sfObj;
    fv.GetFolder(ref iidSF, out sfObj);
    if (sfObj == null) return new string[0];
    var sf = (IShellFolder)sfObj;
    int count = 0;
    fv.ItemCount(0, out count);
    var rows = new List<string>(count);
    IntPtr strRetMem = Marshal.AllocCoTaskMem(272);
    var buf = new StringBuilder(1024);
    uint dpi = GetDpiForWindow(listHwnd);
    double scale = dpi > 0 ? dpi / 96.0 : 1.0;
    try {
      for (int i = 0; i < count; i++) {
        IntPtr pidl = IntPtr.Zero;
        try {
          fv.Item(i, out pidl);
          if (pidl == IntPtr.Zero) continue;
          string parsing = ReadPidlName(sf, pidl, 0x8000 /* SHGDN_FORPARSING */, strRetMem, buf);
          string leaf = parsing.Length > 0 ? Path.GetFileName(parsing) : "";
          string display = ReadPidlName(sf, pidl, 0x0001 /* SHGDN_INFOLDER */, strRetMem, buf);
          POINT pt;
          fv.GetItemPosition(pidl, out pt);
          ClientToScreen(listHwnd, ref pt);
          int x = (int)Math.Round(pt.X / scale);
          int y = (int)Math.Round(pt.Y / scale);
          string leafB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(leaf));
          string dispB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(display));
          rows.Add(leafB64 + "\\t" + dispB64 + "\\t" + x + "\\t" + y);
        } finally {
          if (pidl != IntPtr.Zero) ILFree(pidl);
        }
      }
    } finally {
      Marshal.FreeCoTaskMem(strRetMem);
    }
    return rows.ToArray();
  }
}
"@
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::Out.WriteLine("__DSH_READY__")
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq "__EXIT__") { break }
  try {
    foreach ($entry in [DshDesktopShell]::SnapshotDesktopIcons()) {
      [Console]::Out.WriteLine($entry)
    }
  } catch {
    $null = $_
  }
  [Console]::Out.WriteLine("__DSH_END__")
  [Console]::Out.Flush()
}
`

type IconMap = Map<string, { readonly x: number; readonly y: number }>

type SnapshotReadResult =
  | { readonly kind: 'ok'; readonly lines: string[] }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error' }

function handleAbortedRaceRejection(error: unknown, signal: AbortSignal): void {
  if ((error instanceof Error && error.name === 'AbortError') || error === signal.reason) return
  reportPetUnexpectedFallback('desktop-watcher-abort-race', error)
}

/**
 * Race `promise` against an optional `AbortSignal`, returning `abortedValue` on cancellation
 * while attaching a rejection handler to the losing promise so late rejections never escape unhandled.
 * @param promise - Underlying asynchronous operation to race.
 * @param signal - Optional cancellation signal.
 * @param abortedValue - Fallback value returned when cancelled.
 * @returns Resolved value from `promise`, or `abortedValue` if cancelled first.
 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  abortedValue: T,
): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    void promise.catch((error: unknown) => { handleAbortedRaceRejection(error, signal) })
    return abortedValue
  }
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<T>((resolve) => {
    onAbort = () => {
      void promise.catch((error: unknown) => { handleAbortedRaceRejection(error, signal) })
      resolve(abortedValue)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Options for constructing {@link Win32DesktopIconProbe}. */
export interface Win32DesktopIconProbeOptions {
  readonly spawnWorker?: () => ChildProcess
  readonly locateTimeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly idleMs?: number
  readonly snapshotTtlMs?: number
}

/** Persistent Windows desktop icon coordinate probe backed by a reusable subprocess worker. */
export class Win32DesktopIconProbe {
  private readonly spawnWorker: () => ChildProcess
  private readonly locateTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly idleMs: number
  private readonly snapshotTtlMs: number
  private child: ChildProcess | undefined
  private rl: ReadlineInterface | undefined
  private readyPromise: Promise<boolean> | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private cachedSnapshot: { readonly capturedAt: number; readonly icons: IconMap } | undefined
  private pendingLines: string[] | undefined
  private pendingDone: ((result: SnapshotReadResult) => void) | undefined

  private generation = 0
  private abortStartup: (() => void) | undefined

  constructor(options: Win32DesktopIconProbeOptions = {}) {
    this.spawnWorker = options.spawnWorker ?? (() => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }))
    this.locateTimeoutMs = options.locateTimeoutMs ?? ICON_LOCATE_TIMEOUT_MS
    this.startupTimeoutMs = options.startupTimeoutMs ?? ICON_WORKER_STARTUP_TIMEOUT_MS
    this.idleMs = options.idleMs ?? ICON_WORKER_IDLE_MS
    this.snapshotTtlMs = options.snapshotTtlMs ?? ICON_SNAPSHOT_TTL_MS
  }

  private resetIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.dispose()
    }, this.idleMs)
    this.idleTimer.unref()
  }

  private ensureWorker(expectedGen: number): Promise<boolean> {
    if (this.generation !== expectedGen) return Promise.resolve(false)
    if (this.readyPromise !== undefined) return this.readyPromise
    const promise = new Promise<boolean>((resolve) => {
      let settled = false
      let spawned: ChildProcess | undefined
      let childAssigned = false
      let startupTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        if (startupTimer !== undefined) clearTimeout(startupTimer)
        if (this.abortStartup === cancelStartup) {
          this.abortStartup = undefined
        }
        if (ok) {
          if (spawned !== undefined && this.child === spawned && this.generation === expectedGen) {
            this.resetIdleTimer()
          }
        } else if (spawned !== undefined) {
          if (this.child === spawned) {
            this.teardownWorker()
          } else if (!childAssigned) {
            try {
              if (!spawned.killed) spawned.kill()
            } catch (error: unknown) {
              reportPetUnexpectedFallback('desktop-watcher-spawn-kill', error, PROCESS_TEARDOWN_CODES)
            }
          }
        }
        resolve(ok)
      }
      const cancelStartup = (): void => { finish(false) }

      try {
        this.abortStartup = cancelStartup
        startupTimer = setTimeout(() => { finish(false) }, this.startupTimeoutMs)
        startupTimer.unref()

        spawned = this.spawnWorker()
        const child = spawned
        child.stdin?.on('error', () => {
          if (this.child === child) {
            finish(false)
            this.teardownWorker()
          }
        })
        child.stdout?.on('error', () => {
          if (this.child === child) {
            finish(false)
            this.teardownWorker()
          }
        })
        child.unref()
        if (this.generation !== expectedGen) {
          finish(false)
          return
        }
        this.child = child
        childAssigned = true
        const stdout = child.stdout
        const stdin = child.stdin
        if (stdout === null || stdin === null || stdin.destroyed) {
          finish(false)
          return
        }
        const rl = createInterface({ input: stdout, crlfDelay: Infinity })
        this.rl = rl
        rl.on('line', (line) => {
          if (this.rl !== rl || this.child !== child) return
          if (!settled) {
            if (line === '__DSH_READY__') finish(true)
            return
          }
          if (line === '__DSH_END__') {
            const resolveBatch = this.pendingDone
            const collected = this.pendingLines ?? []
            this.pendingDone = undefined
            this.pendingLines = undefined
            resolveBatch?.({ kind: 'ok', lines: collected })
            return
          }
          this.pendingLines?.push(line)
        })
        child.on('error', () => {
          finish(false)
          if (this.child === child) this.teardownWorker()
        })
        child.on('exit', () => {
          finish(false)
          if (this.child === child) this.teardownWorker()
        })
        stdin.write(`${WIN32_ICON_PROBE_PREAMBLE}\n`, (err) => {
          if (err !== null && err !== undefined && this.child === child) {
            finish(false)
            this.teardownWorker()
          }
        })
      } catch {
        finish(false)
      }
    })
    if (this.child !== undefined && this.generation === expectedGen) {
      this.readyPromise = promise
    }
    return promise
  }

  private parseSnapshotLines(lines: readonly string[]): IconMap {
    const map: IconMap = new Map()
    for (const line of lines) {
      const parts = line.split('\t')
      if (parts.length !== 4) continue
      const [leafB64, dispB64, rawX, rawY] = parts
      const x = Number(rawX)
      const y = Number(rawY)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      const coord = { x: Math.round(x), y: Math.round(y) }
      if (leafB64) {
        const leaf = Buffer.from(leafB64, 'base64').toString('utf8').toLowerCase()
        if (leaf.length > 0 && !map.has(leaf)) map.set(leaf, coord)
      }
      if (dispB64) {
        const display = Buffer.from(dispB64, 'base64').toString('utf8').toLowerCase()
        if (display.length > 0 && !map.has(display)) map.set(display, coord)
      }
    }
    return map
  }

  /**
   * Resolve screen DIP coordinates for a desktop icon, reusing a short-lived burst snapshot
   * and resetting the worker process if an in-flight snapshot times out, aborts, or fails.
   * @param fileName - Leaf file name or display label of the desktop icon.
   * @param signal - Optional cancellation signal aborting the lookup wait.
   * @returns Screen DIP `{ x, y }` coordinates when found, else `undefined`.
   */
  async locate(fileName: string, signal?: AbortSignal): Promise<{ readonly x: number; readonly y: number } | undefined> {
    if (signal?.aborted) return undefined
    const targetLower = fileName.trim().toLowerCase()
    if (!targetLower) return undefined
    const enqueuedGen = this.generation

    const run = async (): Promise<{ readonly x: number; readonly y: number } | undefined> => {
      if (signal?.aborted || this.generation !== enqueuedGen) return undefined
      const now = Date.now()
      if (this.cachedSnapshot !== undefined && now - this.cachedSnapshot.capturedAt <= this.snapshotTtlMs) {
        const hit = this.cachedSnapshot.icons.get(targetLower)
        if (hit !== undefined) {
          this.resetIdleTimer()
          return hit
        }
      }
      const ready = await raceWithAbort(this.ensureWorker(enqueuedGen), signal, false)
      const activeChild = this.child
      if (!ready || this.generation !== enqueuedGen || signal?.aborted || activeChild === undefined) {
        return undefined
      }
      const stdin = activeChild.stdin
      if (stdin === null || stdin.destroyed) {
        this.teardownWorker()
        return undefined
      }
      this.resetIdleTimer()
      const result = await new Promise<SnapshotReadResult>((resolve) => {
        let done = false
        const finish = (out: SnapshotReadResult): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (this.pendingDone === finish) {
            this.pendingDone = undefined
            this.pendingLines = undefined
          }
          if (out.kind !== 'ok' && this.child === activeChild) {
            this.teardownWorker()
          }
          resolve(out)
        }
        const onAbort = (): void => { finish({ kind: 'aborted' }) }
        const timer = setTimeout(() => { finish({ kind: 'timeout' }) }, this.locateTimeoutMs)
        timer.unref()
        signal?.addEventListener('abort', onAbort, { once: true })
        this.pendingLines = []
        this.pendingDone = finish
        try {
          stdin.write('__SNAP__\n', (err) => {
            if (err !== null && err !== undefined) finish({ kind: 'error' })
          })
        } catch {
          finish({ kind: 'error' })
        }
      })
      if (result.kind !== 'ok' || signal?.aborted || this.generation !== enqueuedGen) {
        return undefined
      }
      const icons = this.parseSnapshotLines(result.lines)
      this.cachedSnapshot = { capturedAt: Date.now(), icons }
      return icons.get(targetLower)
    }

    const task = this.queue.then(run, run)
    this.queue = task.then(() => undefined, () => undefined)
    return raceWithAbort(task, signal, undefined)
  }

  private teardownWorker(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    const resolveBatch = this.pendingDone
    this.pendingDone = undefined
    this.pendingLines = undefined
    const abortStart = this.abortStartup
    this.abortStartup = undefined
    const rl = this.rl
    this.rl = undefined
    const child = this.child
    this.child = undefined
    this.readyPromise = undefined

    resolveBatch?.({ kind: 'error' })
    abortStart?.()
    if (rl !== undefined) {
      rl.removeAllListeners('line')
      rl.close()
    }
    if (child !== undefined) {
      try {
        if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end('__EXIT__\n')
      } catch (error: unknown) {
        reportPetUnexpectedFallback('desktop-watcher-stdin-end', error, PROCESS_TEARDOWN_CODES)
      }
      try {
        if (!child.killed) child.kill()
      } catch (error: unknown) {
        reportPetUnexpectedFallback('desktop-watcher-kill', error, PROCESS_TEARDOWN_CODES)
      }
    }
  }

  /** Stop the active worker, invalidate queued lookups, and clear cached snapshots. */
  dispose(): void {
    this.generation += 1
    this.cachedSnapshot = undefined
    this.teardownWorker()
  }
}

const win32IconProbe = new Win32DesktopIconProbe()
let activeWatcherCount = 0

/**
 * Resolve screen DIP coordinates of a Windows desktop icon using a persistent `IShellWindows` -> `IFolderView`
 * PowerShell worker with burst snapshot caching, returning `undefined` cleanly on non-Windows hosts or misses.
 * @param fileName - Leaf file name or display label of the desktop icon.
 * @param signal - Optional cancellation signal aborting the lookup wait.
 * @returns Screen DIP `{ x, y }` coordinates when found, else `undefined`.
 */
export async function locateDesktopIconDip(
  fileName: string,
  signal?: AbortSignal,
): Promise<{ readonly x: number; readonly y: number } | undefined> {
  if (process.platform !== 'win32' || !fileName.trim()) return undefined
  try {
    return await win32IconProbe.locate(fileName, signal)
  } catch {
    return undefined
  }
}

/** Configuration options for {@link DesktopFileWatcher}. */
export interface DesktopFileWatcherOptions {
  readonly watchDir?: string
  readonly settleMs?: number
  readonly reconcileMs?: number
  readonly locateIconDip?: (fileName: string, signal: AbortSignal) => Promise<{ readonly x: number; readonly y: number } | undefined>
  readonly isCloudPlaceholder?: CloudPlaceholderDetector
  readonly env?: WindowsDesktopEnvironment
  readonly getOrganizeRules?: () => PetOrganizeUserRules | NormalizedOrganizeUserRules | undefined
  readonly onFileDiscovered: (payload: DesktopDiscoveryPayload) => void | Promise<void>
}

/**
 * Opt-in top-level desktop file watcher that safely detects newly created regular files
 * after a write-settle window without ever moving or deleting files on its own.
 */
export class DesktopFileWatcher {
  private watchDir: string
  private watchDirResolved: boolean
  private readonly settleMs: number
  private readonly reconcileMs: number
  private readonly locateIcon: NonNullable<DesktopFileWatcherOptions['locateIconDip']>
  private readonly desktopEnv: WindowsDesktopEnvironment
  private readonly checkCloudPlaceholder: CloudPlaceholderDetector
  private enabled = false
  private disposed = false
  private watchEpoch = 0
  private watcher: FSWatcher | undefined
  private reconcileTimer: ReturnType<typeof setInterval> | undefined
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlightCandidates = new Set<string>()
  private readonly settleRetries = new Map<string, number>()
  private readonly seenSignatures = new Set<string>()
  private readonly baselineNames = new Set<string>()
  private locateQueue: Promise<unknown> = Promise.resolve()
  private abortController = new AbortController()

  constructor(private readonly options: DesktopFileWatcherOptions) {
    this.watchDirResolved = options.watchDir !== undefined
    this.watchDir = options.watchDir ?? join(homedir(), 'Desktop')
    this.settleMs = options.settleMs ?? DESKTOP_WATCH_SETTLE_MS
    this.reconcileMs = options.reconcileMs ?? DESKTOP_RECONCILE_MS
    this.locateIcon = options.locateIconDip ?? locateDesktopIconDip
    this.desktopEnv = options.env ?? new WindowsDesktopEnvironment()
    this.checkCloudPlaceholder = options.isCloudPlaceholder
      ?? ((fp, hint, sig) => this.desktopEnv.isCloudPlaceholder(fp, hint, sig))
    activeWatcherCount += 1
  }

  private enqueueLocateIcon(
    name: string, epoch: number, signal: AbortSignal,
  ): Promise<{ readonly x: number; readonly y: number } | undefined> {
    const task = this.locateQueue.then(async () => {
      if (!this.isActive(epoch) || signal.aborted) return undefined
      try {
        return await this.locateIcon(name, signal)
      } catch (error: unknown) {
        if (!isAbortFailure(error, signal)) {
          reportPetUnexpectedFallback('desktop-watcher-locate-icon', error)
        }
        return undefined
      }
    })
    this.locateQueue = task.then(() => undefined, () => undefined)
    return task
  }

  private isActive(epoch?: number): boolean {
    return this.enabled && !this.disposed && (epoch === undefined || epoch === this.watchEpoch)
  }

  /**
   * Enable or disable watching dynamically as settings change.
   * @param enabled - Whether top-level desktop file discovery should be active.
   */
  async setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed || this.enabled === enabled) return
    this.enabled = enabled
    this.watchEpoch += 1
    const epoch = this.watchEpoch
    if (!enabled) {
      this.stopWatching()
      return
    }
    this.stopWatching()
    const controller = new AbortController()
    this.abortController = controller
    if (!this.watchDirResolved) {
      const resolvedDir = await resolveDefaultDesktopDir(controller.signal, this.desktopEnv)
      if (!this.isActive(epoch) || controller.signal.aborted) return
      this.watchDir = resolvedDir
      this.watchDirResolved = true
    }
    await this.captureBaseline()
    if (!this.isActive(epoch)) return
    try {
      this.watcher = watch(this.watchDir, { persistent: false }, (_eventType, rawName) => {
        if (!this.isActive(epoch) || !rawName) return
        const name = basename(rawName)
        if (!name || this.baselineNames.has(name)) return
        this.scheduleCandidate(name)
      })
      this.watcher.on('error', () => {
        /* Ignore transient watcher errors; reconcile timer keeps scanning safely. */
      })
    } catch (error: unknown) {
      // Watch dir missing or inaccessible; reconcile handles recovery cleanly.
      reportPetUnexpectedFallback('desktop-watcher-start', error, WATCH_DIR_CODES)
    }
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDirectory().catch((error: unknown) => {
        reportPetUnexpectedFallback('desktop-watcher-reconcile', error, WATCH_DIR_CODES)
      })
    }, this.reconcileMs)
    this.reconcileTimer.unref()
  }

  private async captureBaseline(): Promise<void> {
    this.baselineNames.clear()
    try {
      const names = await readdir(this.watchDir)
      for (const name of names) this.baselineNames.add(name)
    } catch (error: unknown) {
      // Empty baseline when watch directory is not present yet.
      reportPetUnexpectedFallback('desktop-watcher-baseline', error, WATCH_DIR_CODES)
    }
  }

  private async reconcileDirectory(): Promise<void> {
    if (!this.enabled || this.disposed) return
    let names: string[]
    try {
      names = await readdir(this.watchDir)
    } catch {
      return
    }
    const currentSet = new Set(names)
    for (const prev of [...this.baselineNames]) {
      if (!currentSet.has(prev)) this.baselineNames.delete(prev)
    }
    for (const name of names) {
      if (!this.baselineNames.has(name) && !this.pendingTimers.has(name) && !this.inFlightCandidates.has(name)) {
        this.scheduleCandidate(name)
      }
    }
  }

  private scheduleCandidate(name: string): void {
    const existing = this.pendingTimers.get(name)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pendingTimers.delete(name)
      void this.evaluateCandidate(name).catch((error: unknown) => {
        reportPetUnexpectedFallback('desktop-watcher-evaluate', error, WATCH_DIR_CODES)
      })
    }, this.settleMs)
    timer.unref()
    this.pendingTimers.set(name, timer)
  }

  private ignoreCandidate(name: string, recordBaseline = false): void {
    if (recordBaseline && name) this.baselineNames.add(name)
    this.settleRetries.delete(name)
  }

  private async evaluateCandidate(name: string): Promise<void> {
    const epoch = this.watchEpoch
    if (!this.isActive(epoch) || this.inFlightCandidates.has(name)) return
    this.inFlightCandidates.add(name)
    try {
      if (!name || name.startsWith('.') || name.startsWith('~$')) {
        this.ignoreCandidate(name, true)
        return
      }
      const fullPath = join(this.watchDir, name)
      if (isRestrictedOrganizerPath(fullPath)) { this.ignoreCandidate(name, true); return }
      const organizeRules = normalizeOrganizeUserRules(this.options.getOrganizeRules?.())
      if (findMatchingOrganizeExclusion(fullPath, organizeRules.excludePatterns) !== undefined) {
        this.ignoreCandidate(name, true)
        return
      }

      let info: Awaited<ReturnType<typeof lstat>>
      try {
        info = await lstat(fullPath)
      } catch {
        this.ignoreCandidate(name)
        return
      }
      if (!info.isFile() || info.isSymbolicLink() || info.size > 100 * 1024 * 1024) { this.ignoreCandidate(name, true); return }
      const signature = `${fullPath}|${String(info.ino)}|${String(info.size)}|${String(Math.trunc(info.mtimeMs))}`
      if (this.seenSignatures.has(signature)) { this.ignoreCandidate(name, true); return }

      let cloudPlaceholder = false
      try {
        cloudPlaceholder = await this.checkCloudPlaceholder(
          fullPath, { size: info.size, mtimeMs: info.mtimeMs }, this.abortController.signal,
        )
      } catch (detectorErr: unknown) {
        if (!this.isActive(epoch) || isAbortFailure(detectorErr, this.abortController.signal)) return
        reportPetUnexpectedFallback('desktop-watcher-cloud-placeholder', detectorErr)
        if (this.desktopEnv.platform === 'win32') cloudPlaceholder = true
      }
      if (!this.isActive(epoch) || this.abortController.signal.aborted) return

      let sniff: PetFileSniffResult
      if (cloudPlaceholder) {
        sniff = sniffFilenameOnly(fullPath, info.size)
      } else {
        try {
          sniff = await sniffLocalFile(fullPath, info.size)
        } catch {
          this.ignoreCandidate(name)
          return
        }
      }
      if (!this.isActive(epoch)) return
      const settledStat = await lstatOptional(fullPath, 'desktop-watcher-settle-stat')
      if (settledStat === undefined || !settledStat.isFile() || settledStat.isSymbolicLink()) {
        this.ignoreCandidate(name)
        return
      }
      if (settledStat.size !== info.size || Math.abs(settledStat.mtimeMs - info.mtimeMs) >= 1) {
        const attempt = (this.settleRetries.get(name) ?? 0) + 1
        if (attempt <= MAX_WRITE_SETTLE_RETRIES && this.isActive(epoch)) {
          this.settleRetries.set(name, attempt)
          this.scheduleCandidate(name)
        } else {
          this.ignoreCandidate(name)
        }
        return
      }
      this.ignoreCandidate(name, true)
      addBoundedSet(this.seenSignatures, signature, MAX_DISCOVERY_CACHE)

      const customRule = applyOrganizeUserRules(sniff, organizeRules)
      const classified = customRule !== undefined
        ? { category: customRule.category, reason: customRule.reason, quip: undefined }
        : classifySniffedFile(sniff)
      const reason = cloudPlaceholder
        ? `${classified.reason}（云端仅在线占位文件，仅按文件名识别，未触发下载）`
        : classified.reason
      const quip = cloudPlaceholder && info.size > 0 ? undefined : classified.quip
      const iconDip = await this.enqueueLocateIcon(name, epoch, this.abortController.signal)
      if (!this.isActive(epoch)) return

      await Promise.resolve(this.options.onFileDiscovered({
        path: fullPath, name, sniff, category: classified.category, reason, ...pickDefined({ quip, iconDip }),
      }))
    } finally {
      this.inFlightCandidates.delete(name)
    }
  }

  private stopWatching(): void {
    this.abortController.abort()
    if (this.watcher !== undefined) {
      this.watcher.close()
      this.watcher = undefined
    }
    if (this.reconcileTimer !== undefined) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = undefined
    }
    for (const timer of this.pendingTimers.values()) clearTimeout(timer)
    this.pendingTimers.clear()
    this.inFlightCandidates.clear()
    this.settleRetries.clear()
  }

  /** Permanently stop watching and clean up resources. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.enabled = false
    this.watchEpoch += 1
    this.stopWatching()
    this.baselineNames.clear()
    this.seenSignatures.clear()
    activeWatcherCount = Math.max(0, activeWatcherCount - 1)
    if (activeWatcherCount === 0) {
      win32IconProbe.dispose()
    }
  }
}
