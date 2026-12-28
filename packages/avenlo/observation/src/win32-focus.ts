/**
 * Win32 owned-PID hit detection and pre-keyboard foreground recovery.
 * Restores focus when foreground is empty, Avenlo-owned, or mismatches an explicit non-Avenlo target handle.
 */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'

export interface ForegroundSnapshot {
  readonly hwnd: string
  readonly pid: number
  readonly exe?: string
  readonly title?: string
}

export interface Win32FocusApi {
  readonly getForegroundWindow: () => bigint
  readonly getWindowPid: (hwnd: bigint) => number
  readonly getWindowThreadId: (hwnd: bigint) => number
  readonly getCurrentThreadId: () => number
  readonly setForegroundWindow: (hwnd: bigint) => boolean
  readonly bringWindowToTop: (hwnd: bigint) => boolean
  readonly attachThreadInput: (attach: number, attachTo: number, flag: boolean) => boolean
  readonly readExe?: (pid: number) => string | undefined
  readonly readTitle?: (hwnd: bigint) => string | undefined
}

export type FocusEnsureResult =
  | { readonly ok: true; readonly fgBefore?: ForegroundSnapshot; readonly fgAfter?: ForegroundSnapshot }
  | { readonly ok: false; readonly error: 'focus_lost'; readonly fgBefore?: ForegroundSnapshot; readonly current?: ForegroundSnapshot }

const WIN_KEY_RE = /^(?:win|meta|super|lwin|rwin)$/iu

/** Return `true` for OS-level Shell hotkeys (`Win`, `Win+D`) handled by Windows regardless of foreground app. */
export function isGlobalShellHotkey(actionKind: string, keys: unknown): boolean {
  if (actionKind !== 'hotkey' || !Array.isArray(keys) || keys.length < 1 || keys.length > 2) return false
  const norm = keys.map(k => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
  return norm.some(k => WIN_KEY_RE.test(k)) && (norm.length === 1 || norm.includes('d'))
}

/** Parse `{ process.pid, AVENLO_DESKTOP_PID }` as the trusted Avenlo process ID set. */
export function parseAvenloOwnedPids(env: NodeJS.ProcessEnv = process.env, selfPid: number = process.pid): Set<number> {
  const pids = new Set<number>()
  if (Number.isSafeInteger(selfPid) && selfPid > 0) pids.add(selfPid)
  const raw = env.AVENLO_DESKTOP_PID?.trim()
  if (raw && /^\d+$/u.test(raw)) {
    const parsed = Number(raw)
    if (Number.isSafeInteger(parsed) && parsed > 0) pids.add(parsed)
  }
  return pids
}

/** Return `true` when `pid` belongs to the Avenlo desktop or host process set. */
export function isAvenloOwnedPid(pid: number, ownedPids: ReadonlySet<number> = parseAvenloOwnedPids()): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && ownedPids.has(pid)
}

/** Check whether `hwnd` belongs to an Avenlo process via `GetWindowThreadProcessId`. */
export function isAvenloOwnedWindow(hwnd: bigint, getWindowPid: (hwnd: bigint) => number, ownedPids?: ReadonlySet<number>): boolean {
  return hwnd > 0n && isAvenloOwnedPid(getWindowPid(hwnd), ownedPids)
}

function toBigInt(raw: unknown): bigint {
  if (typeof raw === 'bigint') return raw
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return BigInt(raw)
  return 0n
}

const PID_EXE_CACHE_TTL_MS = 500
const PID_EXE_CACHE_MAX_ENTRIES = 64

export function loadWin32FocusApi(loadKoffiFn: typeof loadWin32KoffiModule = loadWin32KoffiModule): Win32FocusApi | undefined {
  if (process.platform !== 'win32' || process.env.VITEST !== undefined) return undefined
  const koffi = loadKoffiFn()
  if (!koffi) return undefined
  const user = koffi.load('user32.dll')
  const kernel = koffi.load('kernel32.dll')
  const getFg = user.func('GetForegroundWindow', 'uintptr_t', [])
  const getThreadPid = user.func('GetWindowThreadProcessId', 'uint32', ['uintptr_t', '_Out_ uint32*'])
  const getCurThread = kernel.func('GetCurrentThreadId', 'uint32', [])
  const setFg = user.func('SetForegroundWindow', 'int', ['uintptr_t'])
  const bringTop = user.func('BringWindowToTop', 'int', ['uintptr_t'])
  const attach = user.func('AttachThreadInput', 'int', ['uint32', 'uint32', 'int'])
  const getTitle = user.func('GetWindowTextW', 'int', ['uintptr_t', '_Out_ uint16*', 'int'])
  const openProc = kernel.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
  const queryImg = kernel.func('QueryFullProcessImageNameW', 'int', ['void*', 'uint32', '_Out_ uint16*', '_Inout_ uint32*'])
  const closeHandle = kernel.func('CloseHandle', 'int', ['void*'])
  const buf = new Uint16Array(512)
  const readStr = (len: unknown) => {
    let n = Math.min(buf.length, Math.max(0, Number(len) || 0))
    const last = n > 0 ? buf[n - 1] : undefined
    if (last !== undefined && last >= 0xd800 && last <= 0xdbff) n -= 1
    return String.fromCharCode(...buf.subarray(0, n))
  }
  return {
    getForegroundWindow: () => toBigInt(getFg()),
    getWindowPid: (hwnd) => { const out: [number] = [0]; getThreadPid(hwnd, out); return out[0] },
    getWindowThreadId: hwnd => Number(getThreadPid(hwnd, [0])) || 0,
    getCurrentThreadId: () => Number(getCurThread()) || 0,
    setForegroundWindow: hwnd => Number(setFg(hwnd)) !== 0,
    bringWindowToTop: hwnd => Number(bringTop(hwnd)) !== 0,
    attachThreadInput: (a, b, flag) => Number(attach(a, b, flag ? 1 : 0)) !== 0,
    readTitle: (hwnd) => { const n = Number(getTitle(hwnd, buf, buf.length)); return n > 0 ? readStr(n) : undefined },
    readExe: (pid) => {
      const proc = openProc(0x1000, 0, pid)
      if (!proc) return undefined
      try { const sz = [buf.length]; return queryImg(proc, 0, buf, sz) ? readStr(sz[0]) : undefined } finally { closeHandle(proc) }
    },
  }
}

export function createWin32FocusManager(
  options: {
    readonly api?: Win32FocusApi
    readonly ownedPids?: ReadonlySet<number>
    readonly sleepMs?: (ms: number) => Promise<void>
    readonly now?: () => number
  } = {},
) {
  let cachedApi = options.api
  let apiResolved = options.api !== undefined
  const exeCache = new Map<string, { readonly exe: string | undefined; readonly expiresAt: number }>()
  const now = options.now ?? Date.now
  const getApi = (): Win32FocusApi | undefined => {
    if (!apiResolved) { apiResolved = true; cachedApi = loadWin32FocusApi() }
    return cachedApi
  }
  const readExeCached = (api: Win32FocusApi, hwnd: bigint, pid: number): string | undefined => {
    if (api.readExe === undefined) return undefined
    const key = `${String(hwnd)}:${String(pid)}`
    const ts = now()
    const hit = exeCache.get(key)
    if (hit !== undefined && ts < hit.expiresAt) return hit.exe
    if (hit !== undefined) exeCache.delete(key)
    const exe = api.readExe(pid)
    if (exeCache.size >= PID_EXE_CACHE_MAX_ENTRIES) {
      const oldest = exeCache.keys().next().value
      if (oldest !== undefined) exeCache.delete(oldest)
    }
    exeCache.set(key, { exe, expiresAt: ts + PID_EXE_CACHE_TTL_MS })
    return exe
  }
  const sleep = options.sleepMs ?? (ms => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref() }))
  let lastExpectedHwnd = 0n
  const owned = () => options.ownedPids ?? parseAvenloOwnedPids()

  const snapshot = (api: Win32FocusApi, hwnd: bigint): ForegroundSnapshot | undefined => {
    if (hwnd <= 0n) return undefined
    const pid = api.getWindowPid(hwnd)
    const exe = pid > 0 ? readExeCached(api, hwnd, pid) : undefined
    const title = api.readTitle?.(hwnd)
    return { hwnd: `0x${hwnd.toString(16)}`, pid, ...(exe ? { exe } : {}), ...(title ? { title } : {}) }
  }

  return {
    sampleForeground(): ForegroundSnapshot | undefined {
      const api = getApi()
      if (!api) return undefined
      const fg = api.getForegroundWindow()
      const snap = snapshot(api, fg)
      if (snap && !isAvenloOwnedPid(snap.pid, owned())) lastExpectedHwnd = fg
      return snap
    },
    rememberExpected(hwnd: bigint): void {
      const api = getApi()
      if (hwnd > 0n && (!api || !isAvenloOwnedWindow(hwnd, api.getWindowPid, owned()))) lastExpectedHwnd = hwnd
    },
    async ensureForegroundForKeyboard(explicitExpectedHwnd?: bigint): Promise<FocusEnsureResult> {
      const api = getApi()
      if (!api) return { ok: true }
      const pids = owned()
      const fg = api.getForegroundWindow()
      const fgBefore = snapshot(api, fg)
      const explicitNonAvenlo = explicitExpectedHwnd !== undefined
        && explicitExpectedHwnd > 0n
        && !isAvenloOwnedWindow(explicitExpectedHwnd, api.getWindowPid, pids)
      if (fg > 0n && !isAvenloOwnedPid(fgBefore?.pid ?? 0, pids) && (!explicitNonAvenlo || fg === explicitExpectedHwnd)) {
        lastExpectedHwnd = fg
        return { ok: true, ...(fgBefore ? { fgBefore, fgAfter: fgBefore } : {}) }
      }
      const target = explicitNonAvenlo ? explicitExpectedHwnd : lastExpectedHwnd
      if (target <= 0n) {
        return { ok: false, error: 'focus_lost', ...(fgBefore ? { fgBefore, current: fgBefore } : {}) }
      }
      if (!api.setForegroundWindow(target)) {
        const curThread = api.getCurrentThreadId()
        const fgThread = fg > 0n ? api.getWindowThreadId(fg) : 0
        const attached = curThread > 0 && fgThread > 0 && curThread !== fgThread && api.attachThreadInput(curThread, fgThread, true)
        try { api.bringWindowToTop(target); api.setForegroundWindow(target) } finally {
          if (attached) api.attachThreadInput(curThread, fgThread, false)
        }
      }
      for (let waited = 0; waited < 60; waited += 5) {
        const nowFg = api.getForegroundWindow()
        if (nowFg === target) {
          const fgAfter = snapshot(api, nowFg)
          return { ok: true, ...(fgBefore ? { fgBefore } : {}), ...(fgAfter ? { fgAfter } : {}) }
        }
        await sleep(5)
      }
      const finalFg = api.getForegroundWindow()
      const current = snapshot(api, finalFg)
      if (finalFg === target) return { ok: true, ...(fgBefore ? { fgBefore } : {}), ...(current ? { fgAfter: current } : {}) }
      return { ok: false, error: 'focus_lost', ...(fgBefore ? { fgBefore } : {}), ...(current ? { current } : {}) }
    },
  }
}
