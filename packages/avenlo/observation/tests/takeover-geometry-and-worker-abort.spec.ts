import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { normalizeObservationTarget, ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { captureFusedPostActionScreenshot } from '../src/skydive-fast-act.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import {
  dedupAndPersistScreenshot,
  ObservationCaptureStore,
  readEncodedImageDimensions,
  resolveDisplayedCaptureGeometry,
} from '../src/tools-capture.ts'
import { assemblePngBytes } from '../src/internal-utils.ts'
import type { CaptureGeometry, ObservationBackend } from '../src/types.ts'

function makeSolidPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
  }
  return assemblePngBytes(ihdr, deflateSync(raw))
}

function makeMinimalJpegWithSof0(width: number, height: number): Uint8Array {
  // SOI (FFD8) + SOF0 (FFC0, len=11, precision=8, height, width, components=1, compSpec=3B) + EOI (FFD9)
  const buf = Buffer.alloc(17)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xc0
  buf.writeUInt16BE(11, 4)
  buf[6] = 8
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  buf[11] = 1
  buf[12] = 1
  buf[13] = 0x11
  buf[14] = 0
  buf[15] = 0xff
  buf[16] = 0xd9
  return new Uint8Array(buf)
}

function makeOwnerInvocation(ctx: Context, signal: AbortSignal): RemoteInvocation {
  const emptyUplink = <In>(): AsyncIterable<In> => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
  })
  return {
    request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'owner-peer' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: emptyUplink,
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('P0-6 canonical captureGeometry, P1-3 takeover superseding, and CuaWorkerClient cold-start abort', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('keeps captureStore.getGeometry and lastScreenshot.geometry canonical across real downscaling, unresized stubs, and Cruise JPEG SOF0', async () => {
    const png1920 = makeSolidPng(1920, 1080)
    expect(readEncodedImageDimensions(png1920)).toEqual({ width: 1920, height: 1080 })
    const jpeg854 = makeMinimalJpegWithSof0(854, 480)
    expect(readEncodedImageDimensions(jpeg854)).toEqual({ width: 854, height: 480 })

    const baseGeometry: CaptureGeometry = {
      captureLeft: 100,
      captureTop: 50,
      cropWidth: 3840,
      cropHeight: 2160,
      outputWidth: 1920,
      outputHeight: 1080,
      capturedAt: '2026-12-17T12:00:00.000Z',
    }

    // 1. Unresized stub ref (no originalDimensions) must NOT overwrite baseGeometry.
    const unresizedStub: ImageAttachmentRef = {
      attachmentId: AttachmentId('stub-1'),
      mediaType: 'image/png',
      bytes: png1920.byteLength,
      width: 64,
      height: 36,
    }
    expect(resolveDisplayedCaptureGeometry(baseGeometry, { screenshotRef: unresizedStub })).toEqual(baseGeometry)

    // 2. Real AttachmentStore downscale (with originalDimensions) updates BOTH setTargetGeometry and lastScreenshot.geometry,
    //    and preserves downscaled dimensions on a subsequent byte-identical frame with shifted window origin.
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const captureStore = new ObservationCaptureStore()
    const sid = SessionId('geom-canonical-sess')

    let nextRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('downscaled-1'),
      mediaType: 'image/png',
      bytes: png1920.byteLength,
      width: 960,
      height: 540,
      originalDimensions: { width: 1920, height: 1080 },
    }
    ctx.provide('attachments', {
      imageLimits: {
        maxImageBytes: 10_000_000,
        maxMessageImageBytes: 20_000_000,
        maxImagesPerMessage: 4,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png', 'image/jpeg'],
      },
      saveImage: async () => nextRef,
      encodePreviewJpeg: async () => jpeg854,
    } as never)

    const sig = new AbortController().signal
    const first = await dedupAndPersistScreenshot({
      previous: undefined,
      localOcr: undefined,
      ctx,
      states,
      captureStore,
      sessionId: sid,
      targetKey: 'app',
      expectedGeneration: states.generation(sid),
      includeScreenshot: true,
      imageCapable: true,
      persistScreenshot: true,
      somAnnotatedActive: false,
      inspection: { target: 'App', screenshotPng: png1920, captureGeometry: baseGeometry },
      signal: sig,
    })

    const expectedDownscaled: CaptureGeometry = { ...baseGeometry, outputWidth: 960, outputHeight: 540 }
    expect(first.activeGeometry).toEqual(expectedDownscaled)
    expect(captureStore.getGeometry(sid, 'app')).toEqual(expectedDownscaled)
    expect(captureStore.getLastScreenshot(sid)?.geometry).toEqual(expectedDownscaled)

    // Byte-identical frame after window moved retains downscaled 960x540 with the new captureLeft/captureTop.
    const movedBase: CaptureGeometry = { ...baseGeometry, captureLeft: 260, captureTop: 120 }
    const previous = captureStore.matchScreenshot(sid, 'app', png1920)
    expect(previous).toBeDefined()
    const second = await dedupAndPersistScreenshot({
      previous,
      localOcr: undefined,
      ctx,
      states,
      captureStore,
      sessionId: sid,
      targetKey: 'app',
      expectedGeneration: states.generation(sid),
      includeScreenshot: true,
      imageCapable: true,
      persistScreenshot: true,
      somAnnotatedActive: false,
      inspection: { target: 'App', screenshotPng: png1920, captureGeometry: movedBase },
      signal: sig,
    })
    const expectedMoved: CaptureGeometry = { ...movedBase, outputWidth: 960, outputHeight: 540 }
    expect(second.screenshotUnchanged).toBe(true)
    expect(second.activeGeometry).toEqual(expectedMoved)
    expect(captureStore.getGeometry(sid, 'app')).toEqual(expectedMoved)
    expect(captureStore.getLastScreenshot(sid)?.geometry).toEqual(expectedMoved)

    // 3. Fused Cruise JPEG re-encoding (real SOF0 854x480) updates target geometry, lastScreenshot.geometry, and outcome together.
    nextRef = {
      attachmentId: AttachmentId('cruise-jpeg-1'),
      mediaType: 'image/jpeg',
      bytes: jpeg854.byteLength,
      width: 854,
      height: 480,
    }
    const fusedStore = new ObservationCaptureStore()
    const backend: ObservationBackend = {
      listWindows: async () => [{ id: 10, processName: 'App', title: 'App', isForeground: true }],
      inspectScreen: async () => ({
        target: 'App',
        windows: [{ id: 10, processName: 'App', title: 'App', isForeground: true }],
        activeWindow: { id: 10, processName: 'App', title: 'App', isForeground: true },
        screenshotPng: png1920,
        captureGeometry: baseGeometry,
      }),
    }
    const fusedOutcome = await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend,
      captureStore: fusedStore,
      targetLabel: 'App',
      actionKind: 'click',
      mode: 'cruise',
      settleMs: 0,
      signal: sig,
    })
    const expectedCruise: CaptureGeometry = { ...baseGeometry, outputWidth: 854, outputHeight: 480 }
    expect(fusedOutcome.captureGeometry).toEqual(expectedCruise)
    expect(fusedStore.getGeometry(sid, normalizeObservationTarget('App').key)).toEqual(expectedCruise)
    expect(fusedStore.getLastScreenshot(sid)?.geometry).toEqual(expectedCruise)
  })

  it('supersedes a stale/idle takeover slot from another session in beginCoDriveSession while protecting actively in-flight control', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(() => { consent.dispose() })

    const sig = new AbortController().signal
    const inFlight = new Set<SessionId>()
    const remote = new ObservationUiRemote(
      ctx.extend({ invocation: makeOwnerInvocation(ctx, sig) }),
      consent,
      states,
      sig,
      undefined,
      { isInFlightControl: id => inFlight.has(id) },
    )

    const watchAbort = new AbortController()
    const stream = remote.watchCoDrive(watchAbort.signal)[Symbol.asyncIterator]()
    cleanups.push(async () => {
      watchAbort.abort()
      await stream.return?.()
    })
    await stream.next() // initial idle snapshot

    const sessA = SessionId('takeover-stale-a')
    const sessB = SessionId('takeover-new-b')
    const sessC = SessionId('takeover-blocked-c')

    // 1. Session A begins takeover (never armed / stale) and has a pending waitCoDriveReady waiter.
    remote.beginCoDriveSession(sessA)
    const frameA = await stream.next()
    expect(frameA.done).toBe(false)
    const takeoverIdA = frameA.done ? undefined : frameA.value.takeoverId
    expect(takeoverIdA).toBeTruthy()
    const waiterA = remote.waitCoDriveReady(sessA, sig)

    // 2. Session B starts while Session A is NOT actively in-flight -> cleanly supersedes Session A!
    remote.beginCoDriveSession(sessB)
    await expect(waiterA).rejects.toThrow(/桌面接管已失效/)
    const frameB = await stream.next()
    expect(frameB.done).toBe(false)
    expect(frameB.done ? undefined : frameB.value.sessionId).toBe(sessB)
    const takeoverIdB = frameB.done ? undefined : frameB.value.takeoverId
    expect(takeoverIdB).toBeTruthy()
    expect(takeoverIdB).not.toBe(takeoverIdA)

    const waiterB = remote.waitCoDriveReady(sessB, sig)
    expect(remote.confirmCoDriveLease({ sessionId: sessB, takeoverId: takeoverIdB! }, sig)).toEqual({ armed: true })
    await expect(waiterB).resolves.toBeUndefined()

    // 3. When Session B IS genuinely in-flight, Session C must NOT steal its live WM_INPUT takeover slot.
    inFlight.add(sessB)
    remote.beginCoDriveSession(sessC)
    await expect(remote.waitCoDriveReady(sessC, sig)).rejects.toThrow(/已有其他会话在操作/)

    // 4. Once Session B finishes in-flight control (paused/stale), Session C supersedes cleanly.
    inFlight.delete(sessB)
    remote.beginCoDriveSession(sessC)
    const frameC = await stream.next()
    const takeoverIdC = frameC.done ? undefined : frameC.value.takeoverId
    expect(frameC.done ? undefined : frameC.value.sessionId).toBe(sessC)
    expect(takeoverIdC).toBeTruthy()
    expect(remote.confirmCoDriveLease({ sessionId: sessC, takeoverId: takeoverIdC! }, sig)).toEqual({ armed: true })
    await expect(remote.waitCoDriveReady(sessC, sig)).resolves.toBeUndefined()
  })

  it('terminates CuaWorkerClient cold-starting subprocess cleanly when AbortSignal fires before ready without leaving orphans', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-cold-abort-'))
    cleanups.push(async () => rm(dir, { recursive: true, force: true }))
    const slowStartScript = join(dir, 'slow-start-worker.mjs')
    await writeFile(
      slowStartScript,
      [
        "import { createInterface } from 'node:readline'",
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'rl.on("line", (line) => {',
        '  const trimmed = line.trim(); if (!trimmed) return',
        '  const req = JSON.parse(trimmed)',
        '  if (req.op === "health") {',
        '    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, workerPid: process.pid, driverLoaded: false, available: true } }) + "\\n")',
        '  }',
        '})',
        'const delay = Number(process.env.AVENLO_TEST_READY_DELAY_MS ?? "5000")',
        'setTimeout(() => { process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n") }, delay)',
      ].join('\n'),
      'utf8',
    )

    const baselineExitListeners = process.listenerCount('exit')
    const client = new CuaWorkerClient({ idleTimeoutMs: 0, workerScriptPath: slowStartScript })
    cleanups.push(() => { client.dispose() })

    // 1. Single cold-start caller aborts before ready -> kills spawned process immediately, leaves zero orphans or exit listeners.
    const abort1 = new AbortController()
    const call1 = client.health(false, abort1.signal)
    const spawnedPid1 = client.workerPid()
    expect(spawnedPid1).toBeTypeOf('number')
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1)

    await new Promise(resolve => setTimeout(resolve, 25))
    abort1.abort(new Error('cold start cancelled'))
    await expect(call1).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.workerPid()).toBeUndefined()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)

    // Verify OS process actually exited (not orphaned behind idle timer).
    const deadline = Date.now() + 2000
    while (isPidAlive(spawnedPid1!) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(isPidAlive(spawnedPid1!)).toBe(false)

    // 2. Concurrent cold-start callers: aborting only caller A keeps worker alive for caller B;
    //    aborting caller B too terminates the unready worker cleanly.
    const abortA = new AbortController()
    const abortB = new AbortController()
    const callA = client.health(false, abortA.signal)
    const callB = client.health(false, abortB.signal)
    const spawnedPid2 = client.workerPid()
    expect(spawnedPid2).toBeTypeOf('number')

    abortA.abort(new Error('cancel A'))
    await expect(callA).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.workerPid()).toBe(spawnedPid2)

    abortB.abort(new Error('cancel B'))
    await expect(callB).rejects.toMatchObject({ code: 'ABORTED' })
    expect(client.workerPid()).toBeUndefined()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)

    const deadline2 = Date.now() + 2000
    while (isPidAlive(spawnedPid2!) && Date.now() < deadline2) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(isPidAlive(spawnedPid2!)).toBe(false)
  }, 15_000)
})
