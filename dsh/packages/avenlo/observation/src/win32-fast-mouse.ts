/**
 * Sub-millisecond Win32 `user32.SendInput` fast mouse engine and multi-step atomic macro executor.
 * Implements exact Win32 x64 40-byte `INPUT`/`MOUSEINPUT` binary layout, multi-monitor
 * `MOUSEEVENTF_VIRTUALDESK` normalization, 3-tier trajectory generation (`instant` / `fast` / `natural`),
 * hardware button-up recovery on abort/kill-switch, and 100% injectable FFI seams for offline testing.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-fast-mouse
 */

import {
  ensureWin32PerMonitorDpiAwareness,
  loadWin32KoffiModule,
  type LoadWin32KoffiOptions,
} from './cua-driver-loader.ts'
import { clampInt } from './internal-utils.ts'
import { KillSwitchCoordinator } from './kill-switch.ts'
import { ObservationError } from './types.ts'
import type {
  DecodedWin32MouseInput,
  FastMouseBatchResult,
  FastMouseButton,
  FastMouseExecutionOptions,
  FastMousePoint,
  FastMouseScrollDirection,
  FastMouseStep,
  KillSwitchSnapshot,
  MouseSpeedProfile,
  MouseTrajectoryWaypoint,
  NormalizedVirtualCoord,
  VirtualScreenBounds,
  Win32MouseEventSpec,
  Win32MouseFfi,
} from './types-fast-control.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'
import { readWin32VirtualScreenBounds } from './win32-fast-roi-diff.ts'

export type {
  DecodedWin32MouseInput,
  FastMouseExecutionOptions,
  NormalizedVirtualCoord,
  Win32MouseEventSpec,
  Win32MouseFfi,
} from './types-fast-control.ts'

/** Win32 `INPUT.type` discriminator for mouse input (`INPUT_MOUSE = 0`). */
export const WIN32_INPUT_MOUSE = 0
/** Exact Win32 `sizeof(INPUT)` on 64-bit Windows (`40` bytes). */
export const WIN32_INPUT_SIZE_X64 = 40
/** Exact Win32 `sizeof(INPUT)` on 32-bit Windows (`28` bytes). */
export const WIN32_INPUT_SIZE_X86 = 28

/** Win32 `MOUSEEVENTF_MOVE` flag. */
export const MOUSEEVENTF_MOVE = 0x0001
/** Win32 `MOUSEEVENTF_LEFTDOWN` flag. */
export const MOUSEEVENTF_LEFTDOWN = 0x0002
/** Win32 `MOUSEEVENTF_LEFTUP` flag. */
export const MOUSEEVENTF_LEFTUP = 0x0004
/** Win32 `MOUSEEVENTF_RIGHTDOWN` flag. */
export const MOUSEEVENTF_RIGHTDOWN = 0x0008
/** Win32 `MOUSEEVENTF_RIGHTUP` flag. */
export const MOUSEEVENTF_RIGHTUP = 0x0010
/** Win32 `MOUSEEVENTF_MIDDLEDOWN` flag. */
export const MOUSEEVENTF_MIDDLEDOWN = 0x0020
/** Win32 `MOUSEEVENTF_MIDDLEUP` flag. */
export const MOUSEEVENTF_MIDDLEUP = 0x0040
/** Win32 `MOUSEEVENTF_WHEEL` flag (vertical scroll). */
export const MOUSEEVENTF_WHEEL = 0x0800
/** Win32 `MOUSEEVENTF_HWHEEL` flag (horizontal scroll). */
export const MOUSEEVENTF_HWHEEL = 0x1000
/** Win32 `MOUSEEVENTF_VIRTUALDESK` flag (multi-monitor virtual screen mapping). */
export const MOUSEEVENTF_VIRTUALDESK = 0x4000
/** Win32 `MOUSEEVENTF_ABSOLUTE` flag (normalized `0..65535` absolute coordinates). */
export const MOUSEEVENTF_ABSOLUTE = 0x8000
/** Standard Win32 `WHEEL_DELTA` per scroll detent (`120`). */
export const WIN32_WHEEL_DELTA = 120
/** Win32 virtual-key code for `Escape` (`VK_ESCAPE = 0x1B`). */
export const VK_ESCAPE = 0x1b
/** Fixed 32-bit `dwExtraInfo` fingerprint (`'AVNL'`) stamping Avenlo-synthesized Win32 inputs. */
export const AVENLO_INPUT_MARKER = 0x4156_4e4cn

/**
 * Encode a sequence of Win32 mouse events into exact ABI-aligned `INPUT[]` memory
 * (`40` bytes per `INPUT` on x64, `28` bytes on x86).
 * @param events - Ordered mouse event descriptors.
 * @param pointerSize - Target pointer width (`8` for Win64 x64 default, `4` for Win32 x86).
 * @returns Contiguous binary buffer suitable for `user32.SendInput(events.length, buf, cbSize)`.
 */
export function encodeWin32MouseInputs(
  events: readonly Win32MouseEventSpec[],
  pointerSize: 4 | 8 = 8,
): Buffer {
  const inputSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const unionOffset = pointerSize === 8 ? 8 : 4
  const buf = Buffer.alloc(events.length * inputSize)

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (ev === undefined) continue
    const base = i * inputSize
    buf.writeUInt32LE(WIN32_INPUT_MOUSE, base)
    buf.writeInt32LE(Math.trunc(ev.dx), base + unionOffset)
    buf.writeInt32LE(Math.trunc(ev.dy), base + unionOffset + 4)
    buf.writeUInt32LE((Math.trunc(ev.mouseData ?? 0)) >>> 0, base + unionOffset + 8)
    buf.writeUInt32LE((Math.trunc(ev.dwFlags)) >>> 0, base + unionOffset + 12)
    buf.writeUInt32LE((Math.trunc(ev.time ?? 0)) >>> 0, base + unionOffset + 16)
    const extra = typeof ev.dwExtraInfo === 'bigint'
      ? ev.dwExtraInfo
      : BigInt(Math.trunc(ev.dwExtraInfo ?? Number(AVENLO_INPUT_MARKER)))
    if (pointerSize === 8) {
      buf.writeBigUInt64LE(BigInt.asUintN(64, extra), base + 32)
    } else {
      buf.writeUInt32LE(Number(BigInt.asUintN(32, extra)), base + 24)
    }
  }

  return buf
}

/**
 * Decode a single `INPUT` (`INPUT_MOUSE`) slot at `index` from a binary `SendInput` buffer.
 * @param buffer - Raw `INPUT[]` buffer produced by {@link encodeWin32MouseInputs}.
 * @param index - Zero-based `INPUT` slot index (default `0`).
 * @param pointerSize - Target pointer width (`8` for x64, `4` for x86).
 * @returns Decoded binary fields for structural and layout verification.
 */
export function decodeWin32MouseInput(
  buffer: Uint8Array,
  index = 0,
  pointerSize: 4 | 8 = 8,
): DecodedWin32MouseInput {
  const inputSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const unionOffset = pointerSize === 8 ? 8 : 4
  const base = Math.max(0, Math.trunc(index)) * inputSize
  if (base + inputSize > buffer.byteLength) {
    throw new RangeError(`Buffer too small to decode INPUT[${String(index)}] (${String(buffer.byteLength)} bytes)`)
  }
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  return {
    type: view.readUInt32LE(base),
    dx: view.readInt32LE(base + unionOffset),
    dy: view.readInt32LE(base + unionOffset + 4),
    mouseData: view.readUInt32LE(base + unionOffset + 8),
    dwFlags: view.readUInt32LE(base + unionOffset + 12),
    time: view.readUInt32LE(base + unionOffset + 16),
    dwExtraInfo: pointerSize === 8
      ? view.readBigUInt64LE(base + 32)
      : BigInt(view.readUInt32LE(base + 24)),
  }
}

/**
 * Map physical virtual-desktop pixel coordinates `(x, y)` (including negative multi-monitor offsets)
 * onto Win32 absolute normalized `0..65535` space with `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`.
 * @param x - Physical desktop X pixel coordinate.
 * @param y - Physical desktop Y pixel coordinate.
 * @param virtualBounds - Multi-monitor virtual desktop bounds (`SM_*VIRTUALSCREEN`).
 * @returns Normalized `(dx, dy)` in `[0, 65535]`, clamped pixels, and combined Win32 move flags.
 */
export function normalizeVirtualDesktopCoord(
  x: number,
  y: number,
  virtualBounds: VirtualScreenBounds,
): NormalizedVirtualCoord {
  const width = Math.max(1, Math.trunc(virtualBounds.width))
  const height = Math.max(1, Math.trunc(virtualBounds.height))
  const left = Math.trunc(virtualBounds.left)
  const top = Math.trunc(virtualBounds.top)
  const clampedX = clampInt(Math.round(x), left, left + width - 1)
  const clampedY = clampInt(Math.round(y), top, top + height - 1)
  const dx = width <= 1 ? 0 : clampInt(Math.round(((clampedX - left) * 65535) / (width - 1)), 0, 65535)
  const dy = height <= 1 ? 0 : clampInt(Math.round(((clampedY - top) * 65535) / (height - 1)), 0, 65535)
  return {
    dx,
    dy,
    clampedX,
    clampedY,
    flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
  }
}

/**
 * Generate a cursor trajectory from `from` to `to` according to `profile`:
 * - `'instant'`: single direct hop (`0ms` delay);
 * - `'fast'`: 4–6 step cubic ease-out (`<= 35ms` total);
 * - `'natural'`: 10–14 step smooth ease-in-out (`~95ms` total).
 * @param from - Starting physical cursor coordinates.
 * @param to - Target physical cursor coordinates.
 * @param profile - Desired mouse speed profile.
 * @returns Ordered trajectory waypoints ending cleanly on `(Math.round(to.x), Math.round(to.y))`.
 */
export function planMouseTrajectory(
  from: FastMousePoint,
  to: FastMousePoint,
  profile: MouseSpeedProfile,
): readonly MouseTrajectoryWaypoint[] {
  const targetX = Math.round(to.x)
  const targetY = Math.round(to.y)
  const startX = Math.round(from.x)
  const startY = Math.round(from.y)

  if (profile === 'instant') {
    return [{ x: targetX, y: targetY, stepDelayMs: 0 }]
  }

  const dx = targetX - startX
  const dy = targetY - startY
  const dist = Math.hypot(dx, dy)
  if (dist < 1) {
    return [{ x: targetX, y: targetY, stepDelayMs: 0 }]
  }

  const isFast = profile === 'fast'
  const steps = isFast
    ? (dist < 120 ? 4 : dist < 600 ? 5 : 6)
    : (dist < 160 ? 10 : dist < 700 ? 12 : 14)
  const stepDelayMs = isFast ? Math.max(1, Math.floor(18 / steps)) : Math.round(95 / steps)
  const perpX = isFast ? 0 : -dy / dist
  const perpY = isFast ? 0 : dx / dist
  const arcAmp = isFast ? 0 : Math.min(8, dist * 0.015)

  const waypoints: MouseTrajectoryWaypoint[] = []
  for (let i = 1; i <= steps; i += 1) {
    if (i === steps) {
      waypoints.push({ x: targetX, y: targetY, stepDelayMs })
      continue
    }
    const t = i / steps
    const eased = isFast
      ? 1 - (1 - t) ** 3
      : (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2)
    const arcOffset = arcAmp === 0 ? 0 : Math.sin(t * Math.PI) * arcAmp
    waypoints.push({
      x: Math.round(startX + dx * eased + perpX * arcOffset),
      y: Math.round(startY + dy * eased + perpY * arcOffset),
      stepDelayMs,
    })
  }
  return waypoints
}

const BUTTON_FLAGS: Record<FastMouseButton, { readonly down: number; readonly up: number }> = {
  left: { down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP },
  right: { down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP },
  middle: { down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP },
}

function buildClickPairs(dx: number, dy: number, button: FastMouseButton, clickCount: number): Win32MouseEventSpec[] {
  const { down, up } = BUTTON_FLAGS[button]
  const pairs: Win32MouseEventSpec[] = []
  for (let i = 0; i < clickCount; i += 1) {
    pairs.push({ dx, dy, dwFlags: down }, { dx, dy, dwFlags: up })
  }
  return pairs
}

/**
 * Build an atomic `Win32MouseEventSpec[]` array packing `MOVE_ABSOLUTE` plus 1–3 click pairs
 * (`DOWN + UP`) so `'instant'` mode delivers the entire click inside a single `SendInput` call.
 * @param x - Target physical screen X coordinate.
 * @param y - Target physical screen Y coordinate.
 * @param button - Mouse button (`'left'`, `'right'`, or `'middle'`).
 * @param clickCount - Number of clicks (`1`, `2`, or `3`).
 * @param virtualBounds - Multi-monitor virtual desktop bounds for coordinate normalization.
 * @returns Ordered Win32 mouse event specs ready for {@link encodeWin32MouseInputs}.
 */
export function buildMouseClickInputSpecs(
  x: number,
  y: number,
  button: FastMouseButton,
  clickCount: 1 | 2 | 3,
  virtualBounds: VirtualScreenBounds,
): readonly Win32MouseEventSpec[] {
  const norm = normalizeVirtualDesktopCoord(x, y, virtualBounds)
  return [{ dx: norm.dx, dy: norm.dy, dwFlags: norm.flags }, ...buildClickPairs(norm.dx, norm.dy, button, clickCount)]
}

const SCROLL_DIRECTION_SPEC: Record<
  FastMouseScrollDirection,
  { readonly dwFlags: number; readonly sign: 1 | -1 }
> = {
  up: { dwFlags: MOUSEEVENTF_WHEEL, sign: 1 },
  down: { dwFlags: MOUSEEVENTF_WHEEL, sign: -1 },
  right: { dwFlags: MOUSEEVENTF_HWHEEL, sign: 1 },
  left: { dwFlags: MOUSEEVENTF_HWHEEL, sign: -1 },
}

function buildScrollSpecs(step: Extract<FastMouseStep, { readonly kind: 'scroll' }>): readonly Win32MouseEventSpec[] {
  if (step.direction !== undefined) {
    const spec = SCROLL_DIRECTION_SPEC[step.direction]
    const ticks = Math.max(1, Math.abs(Math.round(step.amount ?? 1))) * WIN32_WHEEL_DELTA
    return [{ dx: 0, dy: 0, mouseData: spec.sign * ticks, dwFlags: spec.dwFlags }]
  }
  const specs: Win32MouseEventSpec[] = []
  const dy = Math.round(step.deltaY ?? 0)
  const dx = Math.round(step.deltaX ?? 0)
  if (dy !== 0) {
    specs.push({ dx: 0, dy: 0, mouseData: dy * WIN32_WHEEL_DELTA, dwFlags: MOUSEEVENTF_WHEEL })
  }
  if (dx !== 0) {
    specs.push({ dx: 0, dy: 0, mouseData: dx * WIN32_WHEEL_DELTA, dwFlags: MOUSEEVENTF_HWHEEL })
  }
  return specs
}

function defaultAbortableSleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Execute an ordered batch of {@link FastMouseStep} actions through `Win32MouseFfi` with
 * sub-millisecond `'instant'` batching, smooth `'fast'`/`'natural'` trajectory interpolation,
 * kill-switch safety checks, and guaranteed button release on abort or interruption.
 * @param steps - Ordered pointer macro steps to execute.
 * @param ffi - Injectable Win32 mouse FFI implementation.
 * @param options - Speed profile, fail-safe toggle, dry-run flag, abort signal, and test clocks.
 * @returns Detailed {@link FastMouseBatchResult} summarizing steps, latency, abort state, and final coordinates.
 */
export async function executeFastMouseBatch(
  steps: readonly FastMouseStep[],
  ffi: Win32MouseFfi,
  options: FastMouseExecutionOptions & {
    readonly assertHit?: (point?: FastMousePoint, opts?: { readonly allowCrossPid?: boolean }) => void
  } = {},
): Promise<FastMouseBatchResult> {
  const nowMs = options.nowMs ?? (() => performance.now())
  const sleepMs = options.sleepMs ?? defaultAbortableSleepMs
  const startedAt = nowMs()
  const virtualBounds = ffi.getVirtualScreenBounds()
  const pointerSize = ffi.pointerSize ?? 8
  const inputSize = pointerSize === 8 ? WIN32_INPUT_SIZE_X64 : WIN32_INPUT_SIZE_X86
  const defaultSpeed = options.speedProfile ?? 'instant'
  const dryRun = options.dryRun === true
  const killSwitch = options.killSwitch ?? new KillSwitchCoordinator({
    virtualBounds,
    ...(options.cornerFailSafe === undefined ? {} : { cornerFailSafe: options.cornerFailSafe }),
  })
  if (options.killSwitch !== undefined && options.cornerFailSafe !== undefined) {
    killSwitch.setCornerFailSafe(options.cornerFailSafe)
  }
  killSwitch.setVirtualBounds(virtualBounds)

  const initialCursor = ffi.getCursorPos()
  let lastKnownPos: FastMousePoint = initialCursor ?? { x: virtualBounds.left, y: virtualBounds.top }
  let expectedAiPos: FastMousePoint | undefined
  let lastSyncFailed = false
  let dispatchedEvents = 0
  let executedSteps = 0
  const heldButtons = new Set<FastMouseButton>()

  const releaseHeldButtons = (): void => {
    if (heldButtons.size === 0 || dryRun) {
      heldButtons.clear()
      return
    }
    const specs: Win32MouseEventSpec[] = []
    for (const btn of heldButtons) specs.push({ dx: 0, dy: 0, dwFlags: BUTTON_FLAGS[btn].up })
    heldButtons.clear()
    try {
      ffi.sendInput(specs.length, encodeWin32MouseInputs(specs, pointerSize), inputSize)
    } catch (error: unknown) {
      reportObservationUnexpectedFallback('win32 fast mouse held-button release', error, 'process')
    }
  }

  const sendSpecs = (specs: readonly Win32MouseEventSpec[]): void => {
    if (specs.length === 0 || dryRun) return
    const buf = encodeWin32MouseInputs(specs, pointerSize)
    const sent = ffi.sendInput(specs.length, buf, inputSize)
    if (sent !== specs.length) {
      releaseHeldButtons()
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: Win32 SendInput 仅注入 ${String(sent)}/${String(specs.length)} 个鼠标事件（目标窗口可能处于 UIPI 提权或桌面锁屏状态）`,
      )
    }
    dispatchedEvents += specs.length
  }

  const checkSafety = (): KillSwitchSnapshot => {
    if (options.signal?.aborted) {
      const snap = killSwitch.trigger('manual_abort', 'Fast mouse execution aborted by caller signal', lastKnownPos)
      releaseHeldButtons()
      return snap
    }
    if (killSwitch.isTripped()) {
      releaseHeldButtons()
      return killSwitch.snapshot()
    }
    const curPos = ffi.getCursorPos()
    if (curPos !== null) {
      lastKnownPos = curPos
      const snap = killSwitch.checkCursor(curPos, expectedAiPos)
      if (snap.tripped) {
        releaseHeldButtons()
        return snap
      }
    }
    return killSwitch.snapshot()
  }

  const makeAbortedResult = (snap: KillSwitchSnapshot): FastMouseBatchResult => ({
    executedSteps,
    totalSteps: steps.length,
    elapsedMs: Math.max(0, Number((nowMs() - startedAt).toFixed(3))),
    aborted: true,
    abortReason: snap.reason ?? 'manual_abort',
    ...(snap.detail === undefined ? {} : { abortDetail: snap.detail }),
    finalPos: lastKnownPos,
    dispatchedEvents,
  })

  const within1Px = (pt: FastMousePoint | null, norm: NormalizedVirtualCoord): boolean =>
    pt !== null && Math.abs(pt.x - norm.clampedX) <= 1 && Math.abs(pt.y - norm.clampedY) <= 1

  const syncCursorToPhysicalPos = (norm: NormalizedVirtualCoord): boolean => {
    lastSyncFailed = false
    if (dryRun || ffi.setCursorPos === undefined) return false
    try {
      let ok = ffi.setCursorPos(norm.clampedX, norm.clampedY)
      if (ok) {
        // Cross-monitor mixed-DPI jumps on Windows 10/11 can clamp on the first SetCursorPos; re-snap once if off.
        let actual = ffi.getCursorPos()
        if (actual && !within1Px(actual, norm)) {
          ok = ffi.setCursorPos(norm.clampedX, norm.clampedY)
          actual = ok ? ffi.getCursorPos() : null
          if (ok && !within1Px(actual, norm)) ok = false
        }
      }
      lastSyncFailed = !ok
      return ok
    } catch (error: unknown) {
      lastSyncFailed = true
      reportObservationUnexpectedFallback('win32 fast mouse SetCursorPos', error, 'process')
      return false
    }
  }

  const dispatchClickSpecsWithDwell = async (
    specs: readonly Win32MouseEventSpec[],
    skipInitialPreSafety = false,
  ): Promise<KillSwitchSnapshot | null> => {
    const pureSpecs = specs.map(s => ({ ...s, dx: 0, dy: 0 }))
    const isPairedClicks = pureSpecs.length >= 2
      && pureSpecs.length % 2 === 0
      && pureSpecs.every(s => (s.dwFlags & (MOUSEEVENTF_WHEEL | MOUSEEVENTF_HWHEEL)) === 0)
    if (!isPairedClicks) {
      const safety = skipInitialPreSafety ? (options.signal?.aborted ? checkSafety() : null) : checkSafety()
      if (safety !== null && safety.tripped) return safety
      sendSpecs(pureSpecs)
      return null
    }
    for (let i = 0; i < pureSpecs.length; i += 2) {
      if (i === 0 && !skipInitialPreSafety) {
        const preSafety = checkSafety()
        if (preSafety.tripped) return preSafety
      } else if (options.signal?.aborted) {
        return checkSafety()
      }
      const down = pureSpecs[i]
      const up = pureSpecs[i + 1]
      if (down) sendSpecs([down])
      await sleepMs(12, options.signal)
      if (up) sendSpecs([up])
      const postUpSafety = checkSafety()
      if (postUpSafety.tripped) return postUpSafety
      if (i + 2 < pureSpecs.length) {
        await sleepMs(16, options.signal)
        const betweenSafety = checkSafety()
        if (betweenSafety.tripped) return betweenSafety
      }
    }
    return null
  }

  const recordTargetPos = (norm: NormalizedVirtualCoord, _priorPos: FastMousePoint): void => {
    const pos: FastMousePoint = { x: norm.clampedX, y: norm.clampedY }
    lastKnownPos = pos
    if (!dryRun) expectedAiPos = pos
  }

  const moveAlongTrajectory = async (
    targetX: number,
    targetY: number,
    profile: MouseSpeedProfile,
    allowCrossPid = false,
  ): Promise<KillSwitchSnapshot | null> => {
    const waypoints = planMouseTrajectory(lastKnownPos, { x: targetX, y: targetY }, profile)
    for (const wp of waypoints) {
      if (wp.stepDelayMs > 0) await sleepMs(wp.stepDelayMs, options.signal)
      const safety = checkSafety()
      if (safety.tripped) return safety
      const priorPos = lastKnownPos
      const norm = normalizeVirtualDesktopCoord(wp.x, wp.y, virtualBounds)
      if (heldButtons.size > 0 || allowCrossPid) options.assertHit?.({ x: norm.clampedX, y: norm.clampedY }, { allowCrossPid: true })
      const positioned = syncCursorToPhysicalPos(norm)
      if (!positioned) sendSpecs([{ dx: norm.dx, dy: norm.dy, dwFlags: norm.flags }])
      recordTargetPos(norm, priorPos)
    }
    return null
  }

  const hasClickDownSpec = (specs: readonly Win32MouseEventSpec[]): boolean =>
    specs.some(s => (s.dwFlags & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_MIDDLEDOWN)) !== 0)

  const assertActualCursorHit = (
    actual: FastMousePoint | null,
    hitOpts?: { readonly allowCrossPid?: boolean },
    expectedNorm?: NormalizedVirtualCoord,
  ): void => {
    if (!options.assertHit) return
    if (!actual || (expectedNorm !== undefined && !within1Px(actual, expectedNorm))) {
      throw new ObservationError('CONTROL_DENIED', '鼠标未到达预期位置，已取消操作。')
    }
    options.assertHit(actual, hitOpts)
  }

  const moveAndDispatch = async (
    x: number,
    y: number,
    profile: MouseSpeedProfile,
    extraSpecs: readonly Win32MouseEventSpec[],
    holdButton?: FastMouseButton,
    allowCrossPid = false,
  ): Promise<KillSwitchSnapshot | null> => {
    const hitOpts = allowCrossPid ? { allowCrossPid: true } : undefined
    const willClickDown = hasClickDownSpec(extraSpecs)
    const norm = normalizeVirtualDesktopCoord(x, y, virtualBounds)
    if (options.assertHit) {
      if (norm.clampedX !== Math.round(x) || norm.clampedY !== Math.round(y)) {
        throw new ObservationError('INVALID_TARGET', '鼠标目标超出当前桌面。')
      }
      options.assertHit({ x: norm.clampedX, y: norm.clampedY }, hitOpts)
    }
    if (profile !== 'instant') {
      const aborted = await moveAlongTrajectory(x, y, profile, allowCrossPid)
      if (aborted !== null) return aborted
      if (options.assertHit) {
        const actual = ffi.getCursorPos()
        if (!actual || Math.abs(actual.x - x) > 1 || Math.abs(actual.y - y) > 1) {
          throw new ObservationError('CONTROL_DENIED', '鼠标未到达预期位置，已取消操作。')
        }
        options.assertHit(actual, hitOpts)
      }
      if (extraSpecs.length === 0) return null
      if (willClickDown && options.onBeforeClickDown !== undefined) {
        await sleepMs(6, options.signal)
        const preClickSafety = checkSafety()
        if (preClickSafety.tripped) return preClickSafety
        const actual = ffi.getCursorPos()
        assertActualCursorHit(actual, hitOpts, norm)
        await options.onBeforeClickDown(actual ?? { x: norm.clampedX, y: norm.clampedY })
        const afterHookSafety = checkSafety()
        if (afterHookSafety.tripped) return afterHookSafety
      }
    }
    const priorPos = lastKnownPos
    if (profile === 'instant') {
      const positioned = syncCursorToPhysicalPos(norm)
      recordTargetPos(norm, priorPos)
      if (positioned) {
        if (extraSpecs.length > 0) {
          await sleepMs(6, options.signal)
          const postMoveSafety = checkSafety()
          if (postMoveSafety.tripped) return postMoveSafety
          const actual = options.assertHit || (willClickDown && options.onBeforeClickDown !== undefined)
            ? ffi.getCursorPos()
            : null
          assertActualCursorHit(actual, hitOpts, norm)
          if (willClickDown && options.onBeforeClickDown !== undefined) {
            await options.onBeforeClickDown(actual ?? { x: norm.clampedX, y: norm.clampedY })
            const afterHookSafety = checkSafety()
            if (afterHookSafety.tripped) return afterHookSafety
          }
          if (options.signal?.aborted) return checkSafety()
          if (holdButton !== undefined) heldButtons.add(holdButton)
          return dispatchClickSpecsWithDwell(extraSpecs, true)
        }
        return null
      }
      if (willClickDown && options.onBeforeClickDown !== undefined) {
        sendSpecs([{ dx: norm.dx, dy: norm.dy, dwFlags: norm.flags }])
        await sleepMs(6, options.signal)
        const postMoveSafety = checkSafety()
        if (postMoveSafety.tripped) return postMoveSafety
        const actual = ffi.getCursorPos()
        assertActualCursorHit(actual, hitOpts, norm)
        await options.onBeforeClickDown(actual ?? { x: norm.clampedX, y: norm.clampedY })
        const afterHookSafety = checkSafety()
        if (afterHookSafety.tripped) return afterHookSafety
        const mappedAfterHover = extraSpecs.map(s => ({ ...s, dx: norm.dx, dy: norm.dy }))
        if (holdButton !== undefined) heldButtons.add(holdButton)
        sendSpecs(mappedAfterHover)
        return null
      }
      if (willClickDown && options.signal?.aborted) return checkSafety()
      const mapped = extraSpecs.map(s => ({ ...s, dx: norm.dx, dy: norm.dy }))
      if (holdButton !== undefined) heldButtons.add(holdButton)
      sendSpecs([{ dx: norm.dx, dy: norm.dy, dwFlags: norm.flags }, ...mapped])
      return null
    }
    if (!dryRun && ffi.setCursorPos !== undefined && !lastSyncFailed) {
      if (options.signal?.aborted) return checkSafety()
      if (holdButton !== undefined) heldButtons.add(holdButton)
      return dispatchClickSpecsWithDwell(extraSpecs)
    }
    if (willClickDown && options.signal?.aborted) return checkSafety()
    const mapped = extraSpecs.map(s => ({ ...s, dx: norm.dx, dy: norm.dy }))
    if (holdButton !== undefined) heldButtons.add(holdButton)
    sendSpecs(mapped)
    return null
  }

  const dispatchStep = async (step: FastMouseStep, profile: MouseSpeedProfile): Promise<KillSwitchSnapshot | null> => {
    switch (step.kind) {
      case 'move':
        return moveAndDispatch(step.x, step.y, profile, [])
      case 'click':
      case 'right_click':
      case 'double_click':
      case 'triple_click': {
        const button: FastMouseButton = step.kind === 'right_click' ? 'right' : (step.button ?? 'left')
        const clickCount = step.kind === 'triple_click' ? 3 : step.kind === 'double_click' ? 2 : 1
        return moveAndDispatch(step.x, step.y, profile, buildClickPairs(0, 0, button, clickCount))
      }
      case 'drag': {
        options.assertHit?.({ x: step.x, y: step.y })
        options.assertHit?.({ x: step.toX, y: step.toY }, { allowCrossPid: true })
        options.assertDragTransition?.({ x: step.x, y: step.y }, { x: step.toX, y: step.toY })
        const button: FastMouseButton = step.button ?? 'left'
        const { down, up } = BUTTON_FLAGS[button]
        const abortStart = await moveAndDispatch(step.x, step.y, profile, [{ dx: 0, dy: 0, dwFlags: down }], button)
        if (abortStart !== null) return abortStart
        if (profile === 'instant' && Math.hypot(step.toX - step.x, step.toY - step.y) > 8) {
          for (const t of [1 / 3, 2 / 3]) {
            const preSafety = checkSafety()
            if (preSafety.tripped) return preSafety
            const midX = Math.round(step.x + (step.toX - step.x) * t)
            const midY = Math.round(step.y + (step.toY - step.y) * t)
            const midAbort = await moveAndDispatch(midX, midY, profile, [], undefined, true)
            if (midAbort !== null) return midAbort
            if (!lastSyncFailed && ffi.setCursorPos !== undefined) {
              sendSpecs([{ dx: 0, dy: 0, dwFlags: MOUSEEVENTF_MOVE }])
            }
            await sleepMs(4, options.signal)
          }
        }
        const midSafety = checkSafety()
        if (midSafety.tripped) return midSafety
        const abortEnd = await moveAndDispatch(step.toX, step.toY, profile, [{ dx: 0, dy: 0, dwFlags: up }], undefined, true)
        if (abortEnd !== null) return abortEnd
        heldButtons.delete(button)
        return null
      }
      case 'scroll': {
        const wheelSpecs = buildScrollSpecs(step)
        if (wheelSpecs.length === 0) return null
        if (step.x !== undefined && step.y !== undefined) {
          return moveAndDispatch(step.x, step.y, profile, wheelSpecs)
        }
        options.assertHit?.()
        assertActualCursorHit(ffi.getCursorPos())
        sendSpecs(wheelSpecs)
        return null
      }
    }
  }

  try {
    if (options.signal?.aborted) {
      const snap = killSwitch.trigger('manual_abort', 'Fast mouse execution aborted by caller signal', lastKnownPos)
      releaseHeldButtons()
      return makeAbortedResult(snap)
    }
    if (killSwitch.isTripped()) {
      releaseHeldButtons()
      return makeAbortedResult(killSwitch.snapshot())
    }
    if (initialCursor !== null) {
      const entrySnap = killSwitch.checkCursor(initialCursor, expectedAiPos)
      if (entrySnap.tripped) {
        releaseHeldButtons()
        return makeAbortedResult(entrySnap)
      }
    }

    for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
      const step = steps[stepIdx]
      if (step === undefined) continue
      if (stepIdx > 0) {
        const preSafety = checkSafety()
        if (preSafety.tripped) return makeAbortedResult(preSafety)
      }
      const stepAborted = await dispatchStep(step, step.speedProfile ?? defaultSpeed)
      if (stepAborted !== null) return makeAbortedResult(stepAborted)

      executedSteps += 1
      options.onStepComplete?.(executedSteps - 1)
      if (step.delayAfterMs !== undefined && step.delayAfterMs > 0) {
        await sleepMs(step.delayAfterMs, options.signal)
        const postDelaySafety = checkSafety()
        if (postDelaySafety.tripped) return makeAbortedResult(postDelaySafety)
      }
    }

    return {
      executedSteps,
      totalSteps: steps.length,
      elapsedMs: Math.max(0, Number((nowMs() - startedAt).toFixed(3))),
      aborted: false,
      finalPos: lastKnownPos,
      dispatchedEvents,
    }
  } finally {
    releaseHeldButtons()
  }
}

/**
 * Convenience single-step wrapper delegating to {@link executeFastMouseBatch}.
 * @param step - Single mouse pointer step to execute.
 * @param ffi - Injectable Win32 mouse FFI implementation.
 * @param options - Speed profile, fail-safe toggle, dry-run flag, abort signal, and test clocks.
 * @returns {@link FastMouseBatchResult} for the single step.
 */
export function executeFastMouseStep(
  step: FastMouseStep,
  ffi: Win32MouseFfi,
  options: FastMouseExecutionOptions = {},
): Promise<FastMouseBatchResult> {
  return executeFastMouseBatch([step], ffi, options)
}

let cachedWin32FastMouseFfi: Win32MouseFfi | null | undefined

/**
 * Lazily bind `user32.dll` (`SendInput`, `GetCursorPos`, `GetSystemMetrics`, `GetAsyncKeyState`)
 * via optional `koffi@3.1.1`. Never runs at module import time and safely returns `null` on non-Windows hosts
 * or when `koffi` cannot be resolved.
 * @param options - Optional directory and `directRequire` test seams passed to `loadWin32KoffiModule`.
 * @returns Bound {@link Win32MouseFfi}, or `null` when unavailable.
 */
export function loadWin32FastMouseFfi(options: LoadWin32KoffiOptions = {}): Win32MouseFfi | null {
  const useCache = options.directRequire === undefined && options.startDir === undefined
  if (useCache && cachedWin32FastMouseFfi !== undefined) {
    return cachedWin32FastMouseFfi
  }
  if (process.platform !== 'win32') {
    if (useCache) cachedWin32FastMouseFfi = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule(options)
    if (koffi === null) {
      if (useCache) cachedWin32FastMouseFfi = null
      return null
    }
    const user32 = koffi.load('user32.dll')
    ensureWin32PerMonitorDpiAwareness(user32, { bypassCache: !useCache })
    const sendInputRaw = user32.func('SendInput', 'uint32', ['uint32', 'const void*', 'int32'])
    const getCursorPosRaw = user32.func('GetCursorPos', 'int', ['_Out_ uint8*'])
    const setCursorPosRaw = user32.func('SetCursorPos', 'int', ['int', 'int'])
    const getSystemMetricsRaw = user32.func('GetSystemMetrics', 'int', ['int'])
    const getAsyncKeyStateRaw = user32.func('GetAsyncKeyState', 'int16', ['int'])
    const pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8
    const pointBuf = Buffer.alloc(8)

    const toTruncatedInt = (raw: unknown): number => (typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 0)

    const bound: Win32MouseFfi = {
      pointerSize,
      sendInput: (count, buffer, cbSize) => toTruncatedInt(sendInputRaw(count, buffer, cbSize)),
      getCursorPos: () => {
        const ok = getCursorPosRaw(pointBuf)
        if (typeof ok === 'number' ? ok === 0 : !ok) return null
        return { x: pointBuf.readInt32LE(0), y: pointBuf.readInt32LE(4) }
      },
      setCursorPos: (x, y) => {
        const ok = setCursorPosRaw(Math.round(x), Math.round(y))
        return typeof ok === 'number' ? ok !== 0 : Boolean(ok)
      },
      getVirtualScreenBounds: () => readWin32VirtualScreenBounds(getSystemMetricsRaw),
      getAsyncKeyState: vk => toTruncatedInt(getAsyncKeyStateRaw(vk)),
    }
    if (useCache) cachedWin32FastMouseFfi = bound
    return bound
  } catch (error: unknown) {
    reportObservationUnexpectedFallback('win32 fast mouse koffi binding', error, 'module')
    if (useCache) cachedWin32FastMouseFfi = null
    return null
  }
}
