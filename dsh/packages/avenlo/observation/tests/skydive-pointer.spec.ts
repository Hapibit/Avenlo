import { describe, expect, it, vi } from 'vitest'
import { createLocalObservationBackend } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { createCuaWorkerDispatcher } from '../src/cua-worker-entry.ts'
import { guardPointerOwner, isRelatedProcessFamily, loadPointerOwner, Z_ORDER_TOCTOU_TAG, type PointerOwner } from '../src/skydive-pointer.ts'
import { decodeWin32MouseInput, executeFastMouseBatch, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MOVE, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'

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

  it('refuses an unbound screen, missing hit, background and semantic fallback while allowing popup PID changes', async () => {
    const f = fixture(() => target)
    try {
      for (const patch of [{ windowId: undefined }, { elementToken: 'uia' }, { deliveryMode: 'background' }, { kind: 'invoke_element' }]) {
        await expect(f.act({ ...click, ...patch })).rejects.toThrow()
      }
      expect(f.events).toEqual([])
      expect(f.driver).not.toHaveBeenCalled()
      expect(() => { guardPointerOwner(() => undefined, 100, 55n)() }).toThrow()
      // Human-supervised popup/mini-program PID shift does not hard-reject
      await expect(f.act({ ...click, pid: 300 })).resolves.toMatchObject({ performed: 'click', fastMouse: true })
    } finally { await f.dispose() }
  })

  it('allows point-targeted owner checks even when GetForegroundWindow() is a terminal surface', () => {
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
    // Command-surface blocking removed: point hit succeeds even when foreground is powershell.exe.
    expect(owner!({ x: 300, y: 300 })).toEqual({
      windowId: bgNotepad, pid: 902, foreground: fgShell, exePath: 'C:\\Windows\\notepad.exe',
    })

    activeHwnd = bgNotepad
    expect(owner!({ x: 300, y: 300 })).toEqual({
      windowId: bgNotepad, pid: 902, foreground: bgNotepad, exePath: 'C:\\Windows\\notepad.exe',
    })
  })

  it('allows cross-PID drag endpoints while still blocking Avenlo-owned overlay PIDs', () => {
    const otherApp = { windowId: 777n, pid: 900, foreground: 777n }
    const avenloOverlay = { windowId: 888n, pid: process.pid, foreground: 55n }
    const checkOther = guardPointerOwner(() => otherApp, 100, 55n)
    expect(() => { checkOther({ x: 500, y: 500 }) }).toThrow(/其他进程/)
    expect(() => { checkOther({ x: 500, y: 500 }, { allowCrossPid: true }) }).not.toThrow()
    const checkOverlay = guardPointerOwner(() => avenloOverlay, 100, 55n)
    expect(() => { checkOverlay({ x: 500, y: 500 }, { allowCrossPid: true }) }).toThrow(/Avenlo/)
  })

  it('passes allowCrossPid to post-move assertHit during instant drag while blocking Avenlo overlay PIDs', async () => {
    let cursor = { x: 200, y: 200 }
    const mouse: Win32MouseFfi = {
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => cursor,
      setCursorPos: (x, y) => { cursor = { x, y }; return true },
      sendInput: count => count,
    }
    const otherApp = { windowId: 777n, pid: 900, foreground: 777n }
    const avenloOverlay = { windowId: 888n, pid: process.pid, foreground: 55n }
    const hitCalls: Array<{ readonly x?: number; readonly y?: number; readonly allowCrossPid?: boolean }> = []
    const otherGuard = guardPointerOwner(() => (cursor.x >= 450 ? otherApp : target), 100, 55n)

    const result = await executeFastMouseBatch(
      [{ kind: 'drag', x: 200, y: 200, toX: 500, toY: 500 }],
      mouse,
      {
        speedProfile: 'instant',
        sleepMs: async () => {},
        assertHit: (point, opts) => {
          hitCalls.push({
            ...(point ? { x: point.x, y: point.y } : {}),
            ...(opts?.allowCrossPid === undefined ? {} : { allowCrossPid: opts.allowCrossPid }),
          })
          otherGuard(point, opts)
        },
      },
    )
    expect(result.aborted).toBe(false)
    const dropCalls = hitCalls.filter(c => c.x === 500 && c.y === 500)
    expect(dropCalls.length).toBeGreaterThanOrEqual(2)
    expect(dropCalls.every(c => c.allowCrossPid === true)).toBe(true)

    cursor = { x: 200, y: 200 }
    const overlayGuard = guardPointerOwner(() => (cursor.x >= 450 ? avenloOverlay : target), 100, 55n)
    await expect(executeFastMouseBatch(
      [{ kind: 'drag', x: 200, y: 200, toX: 500, toY: 500 }],
      mouse,
      { speedProfile: 'instant', sleepMs: async () => {}, assertHit: overlayGuard },
    )).rejects.toThrow(/Avenlo/)
  })

  it('P1-7: instant SetCursorPos skips quantized absolute move and drag waypoints emit MOUSEEVENTF_MOVE', async () => {
    let cursor = { x: 100, y: 100 }
    const sentFlags: number[] = []
    const mouse: Win32MouseFfi = {
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => cursor,
      setCursorPos: (x, y) => { cursor = { x, y }; return true },
      sendInput(count, buffer) {
        for (let i = 0; i < count; i += 1) {
          sentFlags.push(decodeWin32MouseInput(buffer, i, 8).dwFlags)
        }
        return count
      },
    }

    // 1. Instant click with working SetCursorPos never re-sends MOUSEEVENTF_ABSOLUTE.
    const clickRes = await executeFastMouseBatch(
      [{ kind: 'click', x: 320, y: 240 }],
      mouse,
      { speedProfile: 'instant', sleepMs: async () => {} },
    )
    expect(clickRes.aborted).toBe(false)
    expect(sentFlags.some(f => (f & MOUSEEVENTF_ABSOLUTE) !== 0)).toBe(false)

    // 2. Instant drag intermediate waypoints emit plain MOUSEEVENTF_MOVE (no absolute quantization).
    sentFlags.length = 0
    cursor = { x: 100, y: 100 }
    const dragRes = await executeFastMouseBatch(
      [{ kind: 'drag', x: 100, y: 100, toX: 400, toY: 400 }],
      mouse,
      { speedProfile: 'instant', sleepMs: async () => {} },
    )
    expect(dragRes.aborted).toBe(false)
    expect(sentFlags.some(f => (f & MOUSEEVENTF_ABSOLUTE) !== 0)).toBe(false)
    expect(sentFlags.filter(f => f === MOUSEEVENTF_MOVE)).toHaveLength(2)
  })

  it('blocks unrelated cross-PID executables sharing Downloads/Desktop/Temp/Program Files with Z_ORDER_CROSS_PID_TOCTOU while allowing allowlisted sibling families', () => {
    const blockedPairs: ReadonlyArray<readonly [string, string]> = [
      ['C:\\Users\\u\\Downloads\\appA.exe', 'C:\\Users\\u\\Downloads\\appB.exe'],
      ['C:\\Users\\u\\Desktop\\toolA.exe', 'C:\\Users\\u\\Desktop\\toolB.exe'],
      ['C:\\Users\\u\\AppData\\Local\\Temp\\dropA.exe', 'C:\\Users\\u\\AppData\\Local\\Temp\\dropB.exe'],
      ['C:\\Program Files\\appA.exe', 'C:\\Program Files\\appB.exe'],
      ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Users\\u\\Downloads\\chrome.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\Downloads\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\Desktop\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\AppData\\Local\\Temp\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\AppData\\Local\\Temp\\Tencent\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Program Files\\Tencent\\WeChat\\..\\..\\Users\\u\\Downloads\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\Downloads\\WeChat.exe', 'C:\\Users\\u\\Downloads\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\Downloads\\sub\\WeChat.exe', 'C:\\Users\\u\\Downloads\\sub\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\Downloads\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\Downloads\\Tencent\\WeChat\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\Desktop\\sub\\WeChat.exe', 'C:\\Users\\u\\Desktop\\sub\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\AppData\\Local\\Temp\\sub\\WeChat.exe', 'C:\\Users\\u\\AppData\\Local\\Temp\\sub\\WeChatAppEx.exe'],
      ['C:\\tmp\\sub\\WeChat.exe', 'C:\\tmp\\sub\\WeChatAppEx.exe'],
      ['C:\\Program Files\\WeChat.exe', 'C:\\Program Files\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'WeChat.exe'],
      ['chrome.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
      ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'chrome.exe'],
      ['chrome.exe', 'chrome.exe'],
    ]
    for (const [expectedExe, actualExe] of blockedPairs) {
      expect(isRelatedProcessFamily(expectedExe, actualExe), `${expectedExe} vs ${actualExe}`).toBe(false)
      const check = guardPointerOwner(
        () => ({ windowId: 999n, pid: 888, foreground: 999n, exePath: actualExe }),
        100,
        55n,
        expectedExe,
      )
      expect(() => { check({ x: 320, y: 240 }) }, `${expectedExe} vs ${actualExe}`).toThrow(Z_ORDER_TOCTOU_TAG)
    }

    const allowedPairs: ReadonlyArray<readonly [string, string]> = [
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Program Files\\Tencent\\WeChat\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\Weixin.exe', 'C:\\Users\\u\\AppData\\Roaming\\Tencent\\WeChat\\WeChatAppEx.exe'],
      ['C:\\Program Files\\Tencent\\WeChat\\WeChat.exe', 'C:\\Users\\u\\AppData\\Roaming\\Tencent\\WeChat\\XPlugin\\Plugins\\RadiumWMPF\\123\\runtime\\WeChatAppEx.exe'],
      ['D:\\Portable\\WeChat\\WeChat.exe', 'D:\\Portable\\WeChat\\WeChatAppEx.exe'],
      ['C:\\Users\\u\\AppData\\Local\\Programs\\Feishu\\Feishu.exe', 'C:\\Users\\u\\AppData\\Roaming\\Feishu\\Lark.exe'],
      ['C:\\Program Files\\Tencent\\QQNT\\QQ.exe', 'C:\\Program Files\\Tencent\\QQNT\\QQNT.exe'],
      ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    ]
    for (const [expectedExe, actualExe] of allowedPairs) {
      expect(isRelatedProcessFamily(expectedExe, actualExe), `${expectedExe} vs ${actualExe}`).toBe(true)
      const check = guardPointerOwner(
        () => ({ windowId: 999n, pid: 888, foreground: 999n, exePath: actualExe }),
        100,
        55n,
        expectedExe,
      )
      expect(() => { check({ x: 320, y: 240 }) }, `${expectedExe} vs ${actualExe}`).not.toThrow()
    }
  })
})
