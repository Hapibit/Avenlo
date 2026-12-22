import { describe, expect, it, vi } from 'vitest'
import {
  excludeWindowFromCapture,
  WDA_EXCLUDEFROMCAPTURE,
  WDA_NONE,
  type CaptureExclusionOptions,
} from '../src/capture-exclusion.ts'
import { createWmInputLease, RIM_TYPEMOUSE } from '../src/wm-input-lease.ts'

function buildMouseRawInputBuffer(hDevice: bigint, dx: number, dy: number, buttonFlags = 0): Buffer {
  const hdrSize = 24
  const buf = Buffer.alloc(hdrSize + 24)
  buf.writeUInt32LE(RIM_TYPEMOUSE, 0)
  buf.writeUInt32LE(buf.byteLength, 4)
  buf.writeBigUInt64LE(hDevice, 8)
  buf.writeUInt16LE(buttonFlags, hdrSize + 4)
  buf.writeInt32LE(dx, hdrSize + 12)
  buf.writeInt32LE(dy, hdrSize + 16)
  return buf
}

describe('Desktop HUD capture exclusion and WM_INPUT mouse deadzone', () => {
  it('applies setContentProtection and Win32 WDA_EXCLUDEFROMCAPTURE cleanly without throwing on mocks', () => {
    const setContentProtection = vi.fn()
    const affinityCalls: Array<[unknown, number]> = []
    const hwndBuf = Buffer.alloc(8)
    hwndBuf.writeBigUInt64LE(0x123456n, 0)

    const loadKoffi: NonNullable<CaptureExclusionOptions['loadKoffi']> = () => ({
      load: () => ({
        func: () => (hwnd: unknown, affinity: number) => {
          affinityCalls.push([hwnd, affinity])
          return true
        },
      }),
    })

    const ok = excludeWindowFromCapture(
      {
        isDestroyed: () => false,
        setContentProtection,
        getNativeWindowHandle: () => hwndBuf,
      },
      { platform: 'win32', arch: 'x64', loadKoffi },
    )
    expect(ok).toBe(true)
    expect(setContentProtection).toHaveBeenCalledWith(true)
    expect(affinityCalls).toEqual([[0x123456n, WDA_EXCLUDEFROMCAPTURE]])

    excludeWindowFromCapture(
      {
        isDestroyed: () => false,
        setContentProtection,
        getNativeWindowHandle: () => hwndBuf,
      },
      { enabled: false, platform: 'win32', arch: 'x64', loadKoffi },
    )
    expect(affinityCalls.at(-1)).toEqual([0x123456n, WDA_NONE])
    expect(excludeWindowFromCapture({ isDestroyed: () => true })).toBe(false)
  })

  it('ignores tiny mouse sensor jitter below mouseDeadzonePx and fires immediately on deliberate move or click', () => {
    const interrupts: string[] = []
    const lease = createWmInputLease({
      onInterrupt: (ev) => { interrupts.push(ev.reason) },
      registerHook: () => () => {},
      releaseInputHook: () => true,
      cornerFailSafe: false,
      mouseDeadzonePx: 16,
      arch: 'x64',
    })
    try {
      expect(lease.startLease('skydive-deadzone')).toBe(true)
      // Minor oscillating jitter: net vector (3-2, 1+3) = (1, 4), Euclidean ~4.12px < 16px -> ignored
      expect(lease.handleRawInputBufferForTest(buildMouseRawInputBuffer(100n, 3, 1), 1000)).toBe(false)
      expect(lease.handleRawInputBufferForTest(buildMouseRawInputBuffer(100n, -2, 3), 1010)).toBe(false)
      expect(interrupts).toEqual([])

      // Deliberate +15px move -> net vector (16, 4), Euclidean ~16.49px >= 16px -> triggers immediate takeover
      expect(lease.handleRawInputBufferForTest(buildMouseRawInputBuffer(100n, 15, 0), 1020)).toBe(true)
      expect(interrupts).toEqual(['wm_input'])

      // Re-arm resets accumulator; physical click with 0px motion triggers immediately
      expect(lease.startLease('skydive-deadzone')).toBe(true)
      expect(lease.handleRawInputBufferForTest(buildMouseRawInputBuffer(100n, 0, 0, 0x0001), 1030)).toBe(true)
      expect(interrupts).toEqual(['wm_input', 'wm_input'])
    } finally {
      lease.dispose()
    }
  })
})
