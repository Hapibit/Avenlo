import { describe, expect, it, vi } from 'vitest'
import { createLocalObservationBackend } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { guardPointerOwner, isCommandSurface, loadPointerOwner, type PointerOwner } from '../src/skydive-pointer.ts'
import { decodeWin32MouseInput, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'

const target = { windowId: 55n, pid: 100, foreground: 55n }
const click = { skydivePointer: true, deliveryMode: 'foreground', pid: 100, windowId: '55', kind: 'click', x: 380, y: 540, mouseSpeed: 'natural' }

function fixture(owner: PointerOwner) {
  const events: number[] = []
  let cursor = { x: 140, y: 110 }
  const mouse: Win32MouseFfi = {
    getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
    getCursorPos: () => cursor,
    sendInput(count, buffer) {
      for (let i = 0; i < count; i++) {
        const event = decodeWin32MouseInput(buffer, i, 8)
        if (event.dwFlags & MOUSEEVENTF_ABSOLUTE) {
          cursor = { x: Math.round(event.dx * 1919 / 65535), y: Math.round(event.dy * 1079 / 65535) }
        }
        events.push(event.dwFlags)
      }
      return count
    },
  }
  const driver = vi.fn(async (): Promise<never> => { throw new Error('Unexpected driver fallback') })
  const dispatcher = createCuaWorkerDispatcher({
    win32MouseFfi: mouse, pointerOwner: owner, loadCuaDriver: driver, fastMousePlatform: 'win32', isPidElevated: () => false,
  })
  const act = (params: Record<string, unknown>) => dispatcher.dispatch({ id: 'one', op: 'act', params })
  return { act, events, driver, dispose: () => dispatcher.dispose() }
}

describe('Windows Skydive visible pointer', () => {
  it('uses the observed screen owner and physical trajectory even when UIA provided an element token', async () => {
    const f = fixture(() => target)
    const act = vi.fn(f.act)
    const workerClient: unknown = { act }
    const backend = createLocalObservationBackend({ platform: 'win32', enableControl: true, workerClient: workerClient as CuaWorkerClient })
    const opts = {
      deliveryMode: 'foreground' as const, mouseSpeed: 'natural' as const, skydivePointer: true, elementToken: 'uia', snapshotId: 's',
      targetWindowHandle: { pid: 100, windowId: '55', exePath: '', processName: 'Fixture', lastTitle: 'Fixture', isForeground: true },
    }
    try {
      const result = await backend.performExtendedAction!(
        { kind: 'click', target: 'screen', button: 'left', x: 380, y: 540 }, opts, new AbortController().signal,
      )
      expect(result).toMatchObject({ fastMouse: true, finalX: 380, finalY: 540, deliveryMode: 'foreground' })
      expect(act.mock.calls[0]![0]).not.toHaveProperty('elementToken')
      expect(f.events.filter(flags => flags & MOUSEEVENTF_ABSOLUTE).length).toBeGreaterThan(1)
      expect(f.events.filter(flags => flags & MOUSEEVENTF_LEFTDOWN)).toHaveLength(1)
      expect(f.driver).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  })

  it('cancels the press if a command surface covers the destination during motion, while allowing benign popup/child HWNDs', async () => {
    let checks = 0
    const f = fixture(() => ++checks === 1 ? target : undefined)
    try {
      await expect(f.act(click)).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
      expect(f.events.length).toBeGreaterThan(0)
      expect(f.events.some(flags => flags & MOUSEEVENTF_LEFTDOWN)).toBe(false)
      expect(f.driver).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  })

  it('refuses an unbound screen, missing hit, password focus/hit, background and semantic fallback while allowing popup PID changes', async () => {
    const f = fixture(() => target)
    try {
      for (const patch of [{ windowId: undefined }, { elementToken: 'uia' }, { deliveryMode: 'background' }, { kind: 'invoke_element' }]) {
        await expect(f.act({ ...click, ...patch })).rejects.toThrow()
      }
      expect(f.events).toEqual([])
      expect(f.driver).not.toHaveBeenCalled()
      expect(() => { guardPointerOwner(() => undefined, 100, 55n)() }).toThrow()
      expect(() => { guardPointerOwner(() => ({ ...target, passwordHit: true }), 100, 55n)({ x: 10, y: 10 }) }).toThrow()
      expect(() => { guardPointerOwner(() => ({ ...target, passwordFocused: true }), 100, 55n)() }).toThrow()
      // Human-supervised popup/mini-program PID shift does not hard-reject
      await expect(f.act({ ...click, pid: 300 })).resolves.toMatchObject({ performed: 'click', fastMouse: true })
    } finally { await f.dispose() }
  })

  it('blocks terminal processes and shell Run dialogs without blocking an ordinary Explorer window', () => {
    expect(isCommandSurface('C:\\Windows\\System32\\cmd.exe', 'ConsoleWindowClass', '')).toBe(true)
    expect(isCommandSurface('WindowsTerminal.exe', 'Window', '')).toBe(true)
    expect(isCommandSurface('explorer.exe', '#32770', '运行')).toBe(true)
    expect(isCommandSurface('explorer.exe', 'CabinetWClass', 'Documents')).toBe(false)
  })

  it('blocks point-targeted owner checks whenever GetForegroundWindow() is a command surface', () => {
    const fgShell = 111n
    const bgNotepad = 222n
    let activeHwnd = fgShell

    const encodeInto = (buf: unknown, text: string): number => {
      if (!(buf instanceof Uint16Array)) return 0
      for (let i = 0; i < text.length && i < buf.length; i += 1) {
        buf[i] = text.charCodeAt(i)
      }
      return text.length
    }

    const fakeKoffi = {
      struct: () => ({}),
      load: (dll: string) => ({
        func: (name: string) => {
          if (dll === 'user32.dll') {
            if (name === 'GetForegroundWindow') return () => activeHwnd
            if (name === 'WindowFromPoint') return () => bgNotepad
            if (name === 'GetAncestor') return (hwnd: bigint) => hwnd
            if (name === 'GetWindowThreadProcessId') return (hwnd: bigint, pidOut: number[]) => {
              pidOut[0] = hwnd === fgShell ? 901 : 902
              return 1
            }
            if (name === 'GetClassNameW') return (hwnd: bigint, buf: unknown) =>
              encodeInto(buf, hwnd === fgShell ? 'ConsoleWindowClass' : 'Notepad')
            if (name === 'GetWindowTextW') return () => 0
          }
          if (name === 'OpenProcess') return (_access: number, _inherit: number, pid: number) => ({ pid })
          if (name === 'QueryFullProcessImageNameW') return (proc: { pid: number }, _flags: number, buf: unknown, sizeOut: number[]) => {
            const len = encodeInto(
              buf,
              proc.pid === 901 ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : 'C:\\Windows\\notepad.exe',
            )
            sizeOut[0] = len
            return 1
          }
          if (name === 'CloseHandle') return () => 1
          return () => 0
        },
      }),
    }

    const owner = loadPointerOwner(() => fakeKoffi as never)
    expect(owner).toBeDefined()
    // Even though WindowFromPoint({ x: 300, y: 300 }) hits benign Notepad, foreground powershell.exe MUST block it.
    expect(owner!({ x: 300, y: 300 })).toBeUndefined()

    // Once foreground switches back to Notepad, point hit succeeds.
    activeHwnd = bgNotepad
    expect(owner!({ x: 300, y: 300 })).toEqual({
      windowId: bgNotepad, pid: 902, foreground: bgNotepad, exePath: 'C:\\Windows\\notepad.exe',
    })
  })
})
