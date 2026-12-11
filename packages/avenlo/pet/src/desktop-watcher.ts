/**
 * Opt-in top-level desktop directory watcher and readonly Windows desktop icon
 * coordinate resolver (`IShellWindows` -> `IFolderView::GetItemPosition`).
 */
import { execFile } from 'node:child_process'
import { watch, type FSWatcher } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { classifySniffedFile, isRestrictedOrganizerPath, sniffLocalFile } from './file-organizer.ts'
import type { PetFileSniffResult } from './types.ts'

const execFileAsync = promisify(execFile)

const DESKTOP_WATCH_SETTLE_MS = 450
const DESKTOP_RECONCILE_MS = 5_000
const ICON_LOCATE_TIMEOUT_MS = 4_000
const DESKTOP_DIR_QUERY_TIMEOUT_MS = 1_500
const MAX_DISCOVERY_CACHE = 256
const MAX_WRITE_SETTLE_RETRIES = 5

/**
 * Parse `reg.exe query` output for Windows `User Shell Folders\Desktop` and expand `%ENV%` placeholders.
 * @param stdout - Raw stdout captured from `reg.exe query`.
 * @param env - Optional environment map used to expand `%VAR%` tokens.
 * @returns Normalized absolute Desktop directory path, or `undefined` when unparseable.
 */
export function parseWindowsUserShellDesktopOutput(
  stdout: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const match = /^\s*Desktop\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/imu.exec(stdout)
  const raw = match?.[1]?.trim()
  if (!raw) return undefined
  const envLookup = new Map<string, string>()
  for (const [key, val] of Object.entries(env)) {
    if (typeof val === 'string' && val.length > 0) envLookup.set(key.toLowerCase(), val)
  }
  const expanded = raw.replaceAll(/%([^%]+)%/gu, (token, name: string) => envLookup.get(name.toLowerCase()) ?? token).trim()
  if (!expanded || expanded.includes('%')) return undefined
  if (!/^[a-zA-Z]:[\\/]/u.test(expanded) && !expanded.startsWith('\\\\') && !isAbsolute(expanded)) return undefined
  return normalize(expanded)
}

/**
 * Resolve the user's real Desktop directory, honoring Windows OneDrive / KnownFolder redirection
 * via `User Shell Folders\Desktop` before falling back to `join(homedir(), 'Desktop')`.
 * @param signal - Optional cancellation signal for the registry lookup subprocess.
 * @returns Resolved absolute Desktop directory path.
 */
export async function resolveDefaultDesktopDir(signal?: AbortSignal): Promise<string> {
  const fallback = join(homedir(), 'Desktop')
  if (process.platform !== 'win32') return fallback
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Desktop'],
      { timeout: DESKTOP_DIR_QUERY_TIMEOUT_MS, signal, windowsHide: true },
    )
    return parseWindowsUserShellDesktopOutput(stdout) ?? fallback
  } catch {
    return fallback
  }
}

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

const WIN32_ICON_LOCATOR_SCRIPT = `
$ErrorActionPreference = 'Stop'
$TargetName = $env:DSH_DESKTOP_ICON_NAME
if ([string]::IsNullOrWhiteSpace($TargetName)) { exit 0 }
Add-Type -TypeDefinition @"
using System;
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

  public static string LocateDesktopIcon(string fileName) {
    var shellWindowsType = Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"));
    var sw = (IShellWindows)Activator.CreateInstance(shellWindowsType);
    object loc = 0;
    object root = null;
    int hwnd = 0;
    var disp = sw.FindWindowSW(ref loc, ref root, 8 /* SWC_DESKTOP */, out hwnd, 1 /* SWFO_NEEDDISPATCH */);
    if (disp == null) return "";
    var sp = (IServiceProvider)disp;
    var sidTop = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
    var iidSB = typeof(IShellBrowser).GUID;
    object sbObj;
    sp.QueryService(ref sidTop, ref iidSB, out sbObj);
    if (sbObj == null) return "";
    var sb = (IShellBrowser)sbObj;
    object svObj;
    sb.QueryActiveShellView(out svObj);
    if (svObj == null) return "";
    var sv = (IShellView)svObj;
    IntPtr defViewHwnd = IntPtr.Zero;
    sv.GetWindow(out defViewHwnd);
    IntPtr listHwnd = defViewHwnd != IntPtr.Zero ? FindWindowEx(defViewHwnd, IntPtr.Zero, "SysListView32", null) : IntPtr.Zero;
    if (listHwnd == IntPtr.Zero) listHwnd = defViewHwnd != IntPtr.Zero ? defViewHwnd : new IntPtr(hwnd);
    var fv = (IFolderView)svObj;
    var iidSF = typeof(IShellFolder).GUID;
    object sfObj;
    fv.GetFolder(ref iidSF, out sfObj);
    if (sfObj == null) return "";
    var sf = (IShellFolder)sfObj;
    int count = 0;
    fv.ItemCount(0, out count);
    IntPtr strRetMem = Marshal.AllocCoTaskMem(272);
    var buf = new StringBuilder(1024);
    try {
      for (int i = 0; i < count; i++) {
        IntPtr pidl = IntPtr.Zero;
        try {
          fv.Item(i, out pidl);
          if (pidl == IntPtr.Zero) continue;
          string parsing = ReadPidlName(sf, pidl, 0x8000 /* SHGDN_FORPARSING */, strRetMem, buf);
          string leaf = parsing.Length > 0 ? Path.GetFileName(parsing) : "";
          string display = ReadPidlName(sf, pidl, 0x0001 /* SHGDN_INFOLDER */, strRetMem, buf);
          if (string.Equals(leaf, fileName, StringComparison.OrdinalIgnoreCase)
              || string.Equals(display, fileName, StringComparison.OrdinalIgnoreCase)) {
            POINT pt;
            fv.GetItemPosition(pidl, out pt);
            ClientToScreen(listHwnd, ref pt);
            uint dpi = GetDpiForWindow(listHwnd);
            double scale = dpi > 0 ? dpi / 96.0 : 1.0;
            return ((int)Math.Round(pt.X / scale)) + "," + ((int)Math.Round(pt.Y / scale));
          }
        } finally {
          if (pidl != IntPtr.Zero) ILFree(pidl);
        }
      }
    } finally {
      Marshal.FreeCoTaskMem(strRetMem);
    }
    return "";
  }
}
"@
Write-Output ([DshDesktopShell]::LocateDesktopIcon($TargetName))
`

/**
 * Resolve screen DIP coordinates of a Windows desktop icon using readonly `IShellWindows` -> `IFolderView`,
 * returning `undefined` cleanly on non-Windows hosts or lookup misses.
 * @param fileName - Leaf file name or display label of the desktop icon.
 * @param signal - Optional cancellation signal aborting the locator subprocess.
 * @returns Screen DIP `{ x, y }` coordinates when found, else `undefined`.
 */
export async function locateDesktopIconDip(
  fileName: string,
  signal?: AbortSignal,
): Promise<{ readonly x: number; readonly y: number } | undefined> {
  if (process.platform !== 'win32' || !fileName.trim()) return undefined
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WIN32_ICON_LOCATOR_SCRIPT],
      {
        timeout: ICON_LOCATE_TIMEOUT_MS,
        signal,
        windowsHide: true,
        env: { ...process.env, DSH_DESKTOP_ICON_NAME: fileName },
      },
    )
    const parts = stdout.trim().split(',')
    if (parts.length !== 2) return undefined
    const x = Number(parts[0])
    const y = Number(parts[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
    return { x: Math.round(x), y: Math.round(y) }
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
  }

  private enqueueLocateIcon(
    name: string,
    epoch: number,
    signal: AbortSignal,
  ): Promise<{ readonly x: number; readonly y: number } | undefined> {
    const task = this.locateQueue.then(async () => {
      if (!this.isActive(epoch) || signal.aborted) return undefined
      return this.locateIcon(name, signal).catch(() => undefined)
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
      const resolvedDir = await resolveDefaultDesktopDir(controller.signal)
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
    } catch {
      /* Watch dir missing or inaccessible; reconcile handles recovery cleanly. */
    }
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDirectory().catch(() => {})
    }, this.reconcileMs)
    this.reconcileTimer.unref()
  }

  private async captureBaseline(): Promise<void> {
    this.baselineNames.clear()
    try {
      const names = await readdir(this.watchDir)
      for (const name of names) this.baselineNames.add(name)
    } catch {
      /* Empty baseline when watch directory is not present yet. */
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
      void this.evaluateCandidate(name).catch(() => {})
    }, this.settleMs)
    timer.unref()
    this.pendingTimers.set(name, timer)
  }

  private async evaluateCandidate(name: string): Promise<void> {
    const epoch = this.watchEpoch
    if (!this.isActive(epoch) || this.inFlightCandidates.has(name)) return
    this.inFlightCandidates.add(name)
    try {
      if (!name || name.startsWith('.') || name.startsWith('~$')) {
        if (name) this.baselineNames.add(name)
        this.settleRetries.delete(name)
        return
      }
      const fullPath = join(this.watchDir, name)
      if (isRestrictedOrganizerPath(fullPath)) {
        this.baselineNames.add(name)
        this.settleRetries.delete(name)
        return
      }

      let info: Awaited<ReturnType<typeof lstat>>
      try {
        info = await lstat(fullPath)
      } catch {
        this.settleRetries.delete(name)
        return
      }
      if (!info.isFile() || info.isSymbolicLink() || info.size > 100 * 1024 * 1024) {
        this.baselineNames.add(name)
        this.settleRetries.delete(name)
        return
      }
      const signature = `${fullPath}|${String(info.ino)}|${String(info.size)}|${String(Math.trunc(info.mtimeMs))}`
      if (this.seenSignatures.has(signature)) {
        this.baselineNames.add(name)
        this.settleRetries.delete(name)
        return
      }

      let sniff: PetFileSniffResult
      try {
        sniff = await sniffLocalFile(fullPath, info.size)
      } catch {
        this.settleRetries.delete(name)
        return
      }
      if (!this.isActive(epoch)) return
      const settledStat = await lstat(fullPath).catch(() => undefined)
      if (settledStat === undefined || !settledStat.isFile() || settledStat.isSymbolicLink()) {
        this.settleRetries.delete(name)
        return
      }
      if (settledStat.size !== info.size || Math.abs(settledStat.mtimeMs - info.mtimeMs) >= 1) {
        const attempt = (this.settleRetries.get(name) ?? 0) + 1
        if (attempt <= MAX_WRITE_SETTLE_RETRIES && this.isActive(epoch)) {
          this.settleRetries.set(name, attempt)
          this.scheduleCandidate(name)
        } else {
          this.settleRetries.delete(name)
        }
        return
      }
      this.settleRetries.delete(name)
      this.seenSignatures.add(signature)
      while (this.seenSignatures.size > MAX_DISCOVERY_CACHE) {
        const oldest = this.seenSignatures.values().next()
        if (oldest.done) break
        this.seenSignatures.delete(oldest.value)
      }
      this.baselineNames.add(name)

      const classified = classifySniffedFile(sniff)
      const iconDip = await this.enqueueLocateIcon(name, epoch, this.abortController.signal)
      if (!this.isActive(epoch)) return

      await Promise.resolve(this.options.onFileDiscovered({
        path: fullPath,
        name,
        sniff,
        category: classified.category,
        reason: classified.reason,
        ...(classified.quip === undefined ? {} : { quip: classified.quip }),
        ...(iconDip === undefined ? {} : { iconDip }),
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
  }
}
