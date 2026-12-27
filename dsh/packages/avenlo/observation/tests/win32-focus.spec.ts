import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createWin32FocusManager, isAvenloOwnedPid, isAvenloOwnedWindow, parseAvenloOwnedPids, type Win32FocusApi } from '../src/win32-focus.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { guardPointerOwner } from '../src/skydive-pointer.ts'
import { executeControlActionFlow } from '../src/tools-control.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { ObservationBackend } from '../src/types.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

describe('win32-focus owned PID detection & pre-keyboard foreground recovery', () => {
  it('parses process.pid + AVENLO_DESKTOP_PID and blocks overlay clicks by PID instead of title', () => {
    const pids = parseAvenloOwnedPids({ AVENLO_DESKTOP_PID: '4242' }, 1001)
    expect(isAvenloOwnedPid(1001, pids)).toBe(true)
    expect(isAvenloOwnedPid(4242, pids)).toBe(true)
    expect(isAvenloOwnedPid(9999, pids)).toBe(false)
    expect(isAvenloOwnedWindow(10n, () => 4242, pids)).toBe(true)
    expect(isAvenloOwnedWindow(10n, () => 9999, pids)).toBe(false)

    vi.stubEnv('AVENLO_DESKTOP_PID', '4242')
    try {
      const check = guardPointerOwner(() => ({ windowId: 77n, pid: 4242, foreground: 77n, title: 'Unnamed Overlay' }), undefined, undefined)
      expect(() => { check({ x: 10, y: 10 }) }).toThrow(/Avenlo 浮层/u)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('never steals focus from a third-party app; restores via AttachThreadInput when Avenlo-owned; returns focus_lost on timeout', async () => {
    let fg = 0x200n
    const pids = new Set([100, 200])
    const setFg = vi.fn((h: bigint) => { if (h === 0x300n) { fg = 0x300n; return true } return false })
    const attach = vi.fn(() => true)
    const bringTop = vi.fn(() => true)
    const api: Win32FocusApi = {
      getForegroundWindow: () => fg,
      getWindowPid: h => h === 0x100n ? 200 : (h === 0x200n ? 500 : (h === 0x300n ? 600 : 700)),
      getWindowThreadId: h => h === 0x100n ? 11 : 22,
      getCurrentThreadId: () => 33,
      setForegroundWindow: setFg,
      bringWindowToTop: bringTop,
      attachThreadInput: attach,
      readExe: pid => `app-${String(pid)}.exe`,
    }
    const mgr = createWin32FocusManager({ api, ownedPids: pids, sleepMs: async () => {} })

    // Third-party foreground with explicit mismatched expected window -> restore expected window (P1-5).
    const r1 = await mgr.ensureForegroundForKeyboard(0x300n)
    expect(r1.ok).toBe(true)
    expect(setFg).toHaveBeenCalledWith(0x300n)
    setFg.mockClear()

    // Third-party foreground with no explicit expected window -> do NOT steal.
    const rNoExplicit = await mgr.ensureForegroundForKeyboard(undefined)
    expect(rNoExplicit.ok).toBe(true)
    expect(setFg).not.toHaveBeenCalled()

    // Avenlo foreground -> restore expected window.
    fg = 0x100n
    const r2 = await mgr.ensureForegroundForKeyboard(0x300n)
    expect(r2.ok).toBe(true)
    if (r2.ok) {
      expect(r2.fgBefore?.pid).toBe(200)
      expect(r2.fgAfter?.pid).toBe(600)
    }

    // AttachThreadInput fallback when SetForegroundWindow initially fails; returns focus_lost if fg stays wrong.
    fg = 0x100n
    const stuckApi: Win32FocusApi = { ...api, setForegroundWindow: () => false }
    const stuckMgr = createWin32FocusManager({ api: stuckApi, ownedPids: pids, sleepMs: async () => {} })
    const r3 = await stuckMgr.ensureForegroundForKeyboard(0x400n)
    expect(r3.ok).toBe(false)
    if (!r3.ok) expect(r3.error).toBe('focus_lost')
  })

  it('strips fgBefore/fgAfter before returning receipts to the model and forwards them to onForegroundSample', async () => {
    const samples: Array<{ action: string; before: unknown; after: unknown }> = []
    const ctx = new Context()
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async () => ({
        performed: 'click',
        fgBefore: { hwnd: '0x1', pid: 10, exe: 'a.exe' },
        fgAfter: { hwnd: '0x2', pid: 20, exe: 'b.exe' },
      } as never),
    }
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const sid = SessionId('fg-strip-test')
    const fakeAgent = { session: { id: sid }, ctx } as Agent
    ctx.provide('agents', { roots: () => [fakeAgent], get: () => fakeAgent } as never)
    const receipt = await executeControlActionFlow(
      {
        ctx, consent, states, resolveBackend: () => backend,
        captureStore: new ObservationCaptureStore(), guardStore: new ObservationGuardStore(),
        publishCoDrive: () => {},
        onForegroundSample: (_s, action, before, after) => { samples.push({ action, before, after }) },
      },
      fakeAgent,
      { action: 'click', target: 'screen', x: 10, y: 10, button: 'left' },
      new AbortController().signal,
    )
    expect(receipt).not.toHaveProperty('fgBefore')
    expect(receipt).not.toHaveProperty('fgAfter')
    expect(samples).toEqual([{
      action: 'click',
      before: { hwnd: '0x1', pid: 10, exe: 'a.exe' },
      after: { hwnd: '0x2', pid: 20, exe: 'b.exe' },
    }])

    // Worker focusApi integration: focus_lost blocks keyboard action cleanly (without leaking title/exe).
    const dispatcher = createCuaWorkerDispatcher({
      pointerOwner: () => ({ windowId: 0x300n, pid: 600, foreground: 0x100n }),
      loadCuaDriver: async () => { throw new Error('must not call driver') },
      focusApi: {
        getForegroundWindow: () => 0x100n,
        getWindowPid: h => h === 0x100n ? process.pid : 600,
        getWindowThreadId: () => 1,
        getCurrentThreadId: () => 2,
        setForegroundWindow: () => false,
        bringWindowToTop: () => false,
        attachThreadInput: () => false,
        readTitle: () => 'SECRET-TITLE',
        readExe: () => 'C:\\Users\\alice\\secret.exe',
      },
      fastMousePlatform: 'win32',
    })
    try {
      await expect(dispatcher.dispatch({
        id: 'k1', op: 'act',
        params: { kind: 'press_key', key: 'Enter', deliveryMode: 'foreground', skydivePointer: true, pid: 600, windowId: String(0x300n) },
      })).rejects.toThrow(/^((?!SECRET-TITLE|alice).)*focus_lost/u)
    } finally {
      await dispatcher.dispose()
    }

    // Fail-closed: Avenlo foreground with no non-Avenlo target returns focus_lost.
    const failClosedMgr = createWin32FocusManager({
      api: {
        getForegroundWindow: () => 0x100n,
        getWindowPid: () => process.pid,
        getWindowThreadId: () => 1,
        getCurrentThreadId: () => 2,
        setForegroundWindow: () => false,
        bringWindowToTop: () => false,
        attachThreadInput: () => false,
      },
      ownedPids: new Set([process.pid]),
      sleepMs: async () => {},
    })
    await expect(failClosedMgr.ensureForegroundForKeyboard(undefined)).resolves.toMatchObject({ ok: false, error: 'focus_lost' })

    // P0-2 regression: keyboard press_key recovers from Avenlo foreground BEFORE pointerGuard runs (no TOCTOU).
    let liveFg = 0x100n
    const recoverDispatcher = createCuaWorkerDispatcher({
      pointerOwner: () => ({ windowId: liveFg, pid: liveFg === 0x300n ? 600 : process.pid, foreground: liveFg }),
      win32KeyboardFfi: { sendInput: count => count, pointerSize: 8 },
      loadCuaDriver: async () => { throw new Error('must not call driver') },
      focusApi: {
        getForegroundWindow: () => liveFg,
        getWindowPid: h => h === 0x300n ? 600 : process.pid,
        getWindowThreadId: () => 1,
        getCurrentThreadId: () => 2,
        setForegroundWindow: (h) => { if (h === 0x300n) { liveFg = 0x300n; return true } return false },
        bringWindowToTop: () => true,
        attachThreadInput: () => true,
      },
      fastMousePlatform: 'win32',
    })
    try {
      const recovered = await recoverDispatcher.dispatch({
        id: 'k2', op: 'act',
        params: { kind: 'press_key', key: 'Enter', deliveryMode: 'foreground', skydivePointer: true, pid: 600, windowId: String(0x300n) },
      })
      expect(recovered).toMatchObject({ performed: 'press_key', deliveryMode: 'foreground' })
      expect(liveFg).toBe(0x300n)
    } finally {
      await recoverDispatcher.dispose()
    }
  })

  it('polls foreground recovery in 5ms steps capped at 60ms so keyboard actions stay under 100ms', async () => {
    let fg = 0x100n
    let slept = 0
    const api: Win32FocusApi = {
      getForegroundWindow: () => fg,
      getWindowPid: h => h === 0x100n ? process.pid : 600,
      getWindowThreadId: () => 1,
      getCurrentThreadId: () => 2,
      setForegroundWindow: () => false,
      bringWindowToTop: () => false,
      attachThreadInput: () => false,
    }
    const fastMgr = createWin32FocusManager({
      api,
      ownedPids: new Set([process.pid]),
      sleepMs: async (ms) => {
        expect(ms).toBe(5)
        slept += ms
        if (slept >= 25) fg = 0x300n
      },
    })
    const ok = await fastMgr.ensureForegroundForKeyboard(0x300n)
    expect(ok.ok).toBe(true)
    expect(slept).toBe(25)

    fg = 0x100n
    let timeoutSlept = 0
    const stuckMgr = createWin32FocusManager({
      api,
      ownedPids: new Set([process.pid]),
      sleepMs: async (ms) => {
        expect(ms).toBe(5)
        timeoutSlept += ms
      },
    })
    const fail = await stuckMgr.ensureForegroundForKeyboard(0x300n)
    expect(fail).toMatchObject({ ok: false, error: 'focus_lost' })
    expect(timeoutSlept).toBe(60)
  })

  it('caches (hwnd, pid) exePath lookups for 500ms with a bounded 64-entry cap and refreshes immediately on PID reuse', () => {
    let nowMs = 1_000
    let activeHwnd = 0x200n
    const pidByHwnd = new Map<bigint, number>([[0x200n, 500], [0x201n, 500]])
    let pid500Exe = 'C:\\Apps\\app-500-v1.exe'
    const readExe = vi.fn((pid: number) => (pid === 500 ? pid500Exe : `C:\\Apps\\app-${String(pid)}.exe`))
    const api: Win32FocusApi = {
      getForegroundWindow: () => activeHwnd,
      getWindowPid: h => pidByHwnd.get(h) ?? 0,
      getWindowThreadId: () => 1,
      getCurrentThreadId: () => 2,
      setForegroundWindow: () => true,
      bringWindowToTop: () => true,
      attachThreadInput: () => true,
      readExe,
    }
    const mgr = createWin32FocusManager({ api, ownedPids: new Set([1]), now: () => nowMs })

    // Repeated sampling within 500ms hits (hwnd, pid)->exePath cache.
    expect(mgr.sampleForeground()?.exe).toBe('C:\\Apps\\app-500-v1.exe')
    nowMs += 499
    expect(mgr.sampleForeground()?.exe).toBe('C:\\Apps\\app-500-v1.exe')
    expect(readExe).toHaveBeenCalledTimes(1)

    // Rapid PID reuse on a new HWND immediately refreshes even within the 500ms TTL window.
    pid500Exe = 'C:\\Apps\\app-500-v2.exe'
    activeHwnd = 0x201n
    expect(mgr.sampleForeground()?.exe).toBe('C:\\Apps\\app-500-v2.exe')
    expect(readExe).toHaveBeenCalledTimes(2)

    // Advancing past 500ms TTL refreshes the original HWND entry from api.readExe.
    nowMs += 1
    activeHwnd = 0x200n
    expect(mgr.sampleForeground()?.exe).toBe('C:\\Apps\\app-500-v2.exe')
    expect(readExe).toHaveBeenCalledTimes(3)

    // Filling >64 distinct (hwnd, pid) entries evicts oldest entries including 0x200n:500.
    for (let i = 1; i <= 64; i += 1) {
      const h = BigInt(0x1000 + i)
      pidByHwnd.set(h, 1000 + i)
      activeHwnd = h
      expect(mgr.sampleForeground()?.exe).toBe(`C:\\Apps\\app-${String(1000 + i)}.exe`)
    }
    expect(readExe).toHaveBeenCalledTimes(67)
    activeHwnd = 0x200n
    expect(mgr.sampleForeground()?.exe).toBe('C:\\Apps\\app-500-v2.exe')
    expect(readExe).toHaveBeenCalledTimes(68)
  })
})
