import { mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { captureSkydiveInitialFrame, SkydiveInitialFrameCache } from '../src/skydive-initial-frame.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { loadPointerOwner } from '../src/skydive-pointer.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

describe('Poteto v2 Stage 4 Observation Hardening (BRK-2, BRK-3, BRK-4, Cluster 1B)', () => {
  it('BRK-3: captureSkydiveInitialFrame does not re-grant control after revokeControlSession fires mid-flight', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    let releaseModel!: () => void
    let markStarted!: () => void
    const started = new Promise<void>((r) => { markStarted = r })
    ctx.llm.registerAdapter(['slow-vision'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        markStarted()
        await new Promise<void>((r) => { releaseModel = r })
        return { provider, id: model, name: model, context: { contextWindow: 65536 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const sid = SessionId('stage4-brk3')
    await loop.create(sid, { provider: 'slow-vision', model: 'vision-1' })

    const warmCache = new SkydiveInitialFrameCache()
    const consent = new ObservationConsentManager(ctx, {
      canControl: () => true,
      onControlCleared: (id) => { warmCache.invalidate(id) },
    })
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('att-brk3'),
        mediaType: 'image/png' as const,
        bytes: 8,
        width: 100,
        height: 100,
      }),
    } as never)

    const flight = captureSkydiveInitialFrame({
      ctx,
      consent,
      states: new ObservationStateRegistry(ctx, 4096),
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({
          target: 'screen',
          windows: [],
          screenshotPng: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
          captureGeometry: {
            capturedAt: new Date().toISOString(),
            captureLeft: 0,
            captureTop: 0,
            cropWidth: 100,
            cropHeight: 100,
            outputWidth: 100,
            outputHeight: 100,
          },
        }),
      }),
      getCaptureStore: () => new ObservationCaptureStore(),
      getGuardStore: () => new ObservationGuardStore(),
      getOcrProvider: () => undefined,
      isPanicSilent: () => false,
      isPrivacyPaused: () => false,
      isSkydiveControlEnabled: () => true,
      signal: new AbortController().signal,
      warmCache,
    }, sid)

    await started
    consent.grantTarget(sid, 'control', 'screen')
    expect(consent.hasSessionGrant(sid, 'control', 'screen')).toBe(true)
    consent.revokeControlSession(sid)
    expect(consent.hasSessionGrant(sid, 'control', 'screen')).toBe(false)

    releaseModel()
    await flight
    expect(consent.hasSessionGrant(sid, 'control', 'screen')).toBe(false)
  })

  it('Cluster 1B: loadPointerOwner caches AVENLO_SKYDIVE_POINT struct per koffi instance', () => {
    const registeredStructs = new Set<string>()
    const fakeKoffi = {
      struct: vi.fn((name: string) => {
        if (registeredStructs.has(name)) throw new Error(`Duplicate type name '${name}'`)
        registeredStructs.add(name)
        return { name }
      }),
      load: () => ({ func: () => () => 0 }),
    }
    expect(() => loadPointerOwner(() => fakeKoffi)).not.toThrow()
    expect(() => loadPointerOwner(() => fakeKoffi)).not.toThrow()
    expect(fakeKoffi.struct).toHaveBeenCalledTimes(1)
  })

  it('POC-2: SkydiveInputVerificationService compares owned postSha256 and checks targetKey instead of racy cache slots', async () => {
    const pngA = Uint8Array.from(Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082', 'hex'))
    const pngB = Uint8Array.from(Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc00000040100019b1e4c0b0000000049454e44ae426082', 'hex'))
    const sid = SessionId('stage4-poc2')
    let attSeq = 0
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId(`poc2-${String(++attSeq)}`),
        mediaType: 'image/png' as const,
        bytes: 64,
        width: 1,
        height: 1,
      }),
    } as never)

    const makeService = (store: ObservationCaptureStore, postPng: Uint8Array, onProbe?: () => Promise<void>) =>
      new SkydiveInputVerificationService({
        ctx,
        resolveBackend: () => ({
          listWindows: async () => [],
          inspectScreen: async () => ({
            target: 'screen',
            screenshotPng: postPng,
            windows: [],
            captureGeometry: {
              captureLeft: 0, captureTop: 0, cropWidth: 1, cropHeight: 1, outputWidth: 1, outputHeight: 1,
              capturedAt: new Date().toISOString(),
            },
          }),
          sampleWatchThumbnail: async () => {
            await onProbe?.()
            return null
          },
        }),
        getCaptureStore: () => store,
        getGuardStore: () => undefined,
      })

    // Cross-target prior screenshot MUST return unknown instead of fabricating changed=true.
    const crossStore = new ObservationCaptureStore()
    crossStore.setLastScreenshot(sid, { png: pngA, targetKey: 'notepad', attachmentId: 'prior-np', expiresAt: Date.now() + 60_000 })
    const crossOut = await makeService(crossStore, pngB).schedule({
      requestId: 'poc2-cross', sessionId: sid, targetLabel: 'screen', actionKind: 'click',
      deliveredAt: performance.now(), settleMs: 0, fusedScreenshotMode: 'standard', signal: new AbortController().signal,
    }).promise
    expect(crossOut).toMatchObject({ status: 'unknown', reason: 'verification_unavailable' })

    // Cache clear after fused capture MUST still verify identical pixels as changed=false.
    const clearedStore = new ObservationCaptureStore()
    clearedStore.setLastScreenshot(sid, { png: pngA, targetKey: 'screen', attachmentId: 'prior-s', expiresAt: Date.now() + 60_000 })
    const clearedOut = await makeService(clearedStore, pngA, async () => {
      await new Promise(r => setTimeout(r, 20))
      clearedStore.clearSessionGeometry(sid)
    }).schedule({
      requestId: 'poc2-cleared', sessionId: sid, targetLabel: 'screen', actionKind: 'click',
      deliveredAt: performance.now(), baseline: { luma: new Uint8Array(64 * 36) },
      settleMs: 0, fusedScreenshotMode: 'standard', signal: new AbortController().signal,
    }).promise
    expect(clearedOut).toMatchObject({ status: 'verified', changed: false })

    // Concurrent overwrite with stale pngA while real post capture is pngB MUST still report changed=true.
    const raceStore = new ObservationCaptureStore()
    raceStore.setLastScreenshot(sid, { png: pngA, targetKey: 'screen', attachmentId: 'prior-r', expiresAt: Date.now() + 60_000 })
    const raceOut = await makeService(raceStore, pngB, async () => {
      await new Promise(r => setTimeout(r, 20))
      raceStore.setLastScreenshot(sid, { png: pngA, targetKey: 'other', attachmentId: 'other-a', expiresAt: Date.now() + 60_000 })
    }).schedule({
      requestId: 'poc2-race', sessionId: sid, targetLabel: 'screen', actionKind: 'click',
      deliveredAt: performance.now(), baseline: { luma: new Uint8Array(64 * 36) },
      settleMs: 0, fusedScreenshotMode: 'standard', signal: new AbortController().signal,
    }).promise
    expect(raceOut).toMatchObject({ status: 'verified', changed: true })
  })

  it('POC-3: captureSkydiveInitialFrame grants control:screen only after states.write and final policy check succeed', async () => {
    const png = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
    ])
    const runCase = async (opts: { throwOnWrite?: boolean; abortDuringSetGeo?: boolean; disableDuringSave?: boolean }) => {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(PluginState)
      ctx.llm.registerAdapter(['init-vision'], new (class extends LlmAdapter {
        override async resolveModel(provider: string, model: string) {
          return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
        }
        override async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      const loop = await mountChatAgentLoopTestHarness(ctx)
      const sid = SessionId(`stage4-poc3-${String(Math.random())}`)
      await loop.create(sid, { provider: 'init-vision', model: 'v1' })

      let enabled = true
      const consent = new ObservationConsentManager(ctx, { canControl: () => true })
      const realStates = new ObservationStateRegistry(ctx, 4096)
      await realStates.attach(sid)
      const statesProxy = opts.throwOnWrite
        ? new Proxy(realStates, {
          get(target, prop, receiver) {
            if (prop === 'write') return () => { throw new Error('states.write boom') }
            const value: unknown = Reflect.get(target, prop, receiver)
            if (typeof value === 'function') {
              const bound: unknown = value.bind(target)
              return bound
            }
            return value
          },
        })
        : realStates
      const store = new ObservationCaptureStore()
      if (opts.abortDuringSetGeo) {
        const orig = store.setTargetGeometry.bind(store)
        store.setTargetGeometry = (...args) => {
          consent.revokeControlSession(sid)
          orig(...args)
        }
      }
      ctx.provide('attachments', {
        saveImage: async () => {
          if (opts.disableDuringSave) enabled = false
          return { attachmentId: AttachmentId('poc3-att'), mediaType: 'image/png' as const, bytes: png.byteLength, width: 1, height: 1 }
        },
      } as never)
      const res = await captureSkydiveInitialFrame({
        ctx,
        consent,
        states: statesProxy,
        resolveBackend: () => ({
          listWindows: async () => [],
          inspectScreen: async () => ({
            target: 'screen',
            windows: [],
            screenshotPng: png,
            captureGeometry: {
              captureLeft: 0, captureTop: 0, cropWidth: 1, cropHeight: 1,
              outputWidth: 1, outputHeight: 1, capturedAt: new Date().toISOString(),
            },
          }),
        }),
        getCaptureStore: () => store,
        getGuardStore: () => new ObservationGuardStore(),
        getOcrProvider: () => undefined,
        isPanicSilent: () => false,
        isPrivacyPaused: () => false,
        isSkydiveControlEnabled: () => enabled,
        signal: new AbortController().signal,
        warmCache: new SkydiveInitialFrameCache(),
      }, sid)
      return { res, controlGranted: consent.hasSessionGrant(sid, 'control', 'screen') }
    }

    expect(await runCase({ throwOnWrite: true })).toEqual({ res: undefined, controlGranted: false })
    expect(await runCase({ abortDuringSetGeo: true })).toEqual({ res: undefined, controlGranted: false })
    expect(await runCase({ disableDuringSave: true })).toEqual({ res: undefined, controlGranted: false })
  })

  it('propagates original capturedAtMs on both fresh initial-frame captures and warm-cache hits', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    ctx.llm.registerAdapter(['warm-ts-vision'], new (class extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, context: { contextWindow: 8192 }, inputModalities: ['text', 'image'] as const }
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const sid = SessionId('warm-ts-sess')
    await loop.create(sid, { provider: 'warm-ts-vision', model: 'v1' })
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const states = new ObservationStateRegistry(ctx, 4096)
    await states.attach(sid)
    const store = new ObservationCaptureStore()
    const warmCache = new SkydiveInitialFrameCache()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    )
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('warm-ts-att'), mediaType: 'image/png' as const, bytes: png.byteLength, width: 1, height: 1,
      }),
    } as never)
    let clock = 10_000
    const inspectScreen = vi.fn(async () => ({
      target: 'screen',
      windows: [],
      screenshotPng: png,
      captureGeometry: {
        captureLeft: 0, captureTop: 0, cropWidth: 1, cropHeight: 1,
        outputWidth: 1, outputHeight: 1, capturedAt: new Date(clock).toISOString(),
      },
    }))
    const deps = {
      ctx,
      consent,
      states,
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen }),
      getCaptureStore: () => store,
      getGuardStore: () => new ObservationGuardStore(),
      getOcrProvider: () => undefined,
      isPanicSilent: () => false,
      isPrivacyPaused: () => false,
      isSkydiveControlEnabled: () => true,
      signal: new AbortController().signal,
      warmCache,
      now: () => clock,
    }
    consent.grantTarget(sid, 'observe', 'screen')
    const fresh = await captureSkydiveInitialFrame(deps, sid)
    expect(fresh?.capturedAtMs).toBe(10_000)
    const callsAfterFresh = inspectScreen.mock.calls.length
    expect(callsAfterFresh).toBeGreaterThan(0)
    clock = 10_900
    const warm = await captureSkydiveInitialFrame(deps, sid)
    expect(warm?.capturedAtMs).toBe(10_000)
    expect(inspectScreen).toHaveBeenCalledTimes(callsAfterFresh)
  })
})
