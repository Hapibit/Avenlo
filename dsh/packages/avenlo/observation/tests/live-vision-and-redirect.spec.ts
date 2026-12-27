import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ModelModality, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { ExtendedObservationBackend } from '../src/backend.ts'
import {
  InFlightControlRedirector,
  isUserRedirectInboxMessage,
  REDIRECT_DIAGNOSTIC_HINT,
} from '../src/in-flight-redirect.ts'
import * as observation from './_test-barrel.ts'
import {
  computeLiveVisionIntervalMs,
  LIVE_VISION_ACTIVE_INTERVAL_MS,
  LIVE_VISION_KEYFRAME_MAX_AGE_MS,
  LIVE_VISION_STATIC_INTERVAL_MS,
  LiveVisionStreamManager,
} from '../src/live-vision-stream.ts'
import type {
  CoDriveEvent,
  ObservationAction,
  ObservationBackend,
  ObservationUiStatus,
  RawForegroundSenseSample,
} from '../src/types.ts'

class TextOnlyAdapter extends LlmAdapter {
  constructor(private readonly modalities: readonly ModelModality[] = ['text']) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 16_384 },
      inputModalities: [...this.modalities],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function asOwner(ctx: Context) {
  const sig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'status', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'obs-live-vision-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return { remote: ctx.extend({ invocation }).avenloObservationUi, sig }
}

function parseToolReceipt(result: ToolExecutionResult): Record<string, unknown> {
  if (result.isError) {
    throw new Error(`Expected success tool execution, got error: ${result.error.message}`)
  }
  if (
    typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || !('result' in result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error(`Expected tool result string payload, got: ${JSON.stringify(result.value)}`)
  }
  const parsed: unknown = JSON.parse(result.value.result)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object, received: ${result.value.result}`)
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    out[key] = value
  }
  return out
}

function makeUserMessage(
  id: string,
  text: string,
  source: UserMessage['source'] = { kind: 'user' },
): UserMessage {
  return {
    id: MessageId(id),
    role: 'user',
    source,
    content: [{ type: 'text', text }],
  }
}

describe('Workstream B: LiveVisionStreamManager & InFlightControlRedirector', () => {
  let tempHome = ''
  let prevDshHome: string | undefined
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    prevDshHome = process.env.DSH_HOME
    tempHome = await mkdtemp(join(tmpdir(), 'avenlo-live-vision-'))
    process.env.DSH_HOME = tempHome
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (prevDshHome === undefined) {
      Reflect.deleteProperty(process.env, 'DSH_HOME')
    } else {
      process.env.DSH_HOME = prevDshHome
    }
    if (tempHome.length > 0) {
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  describe('LiveVisionStreamManager unit behavior', () => {
    function windowStream(initial: string) {
      const sid = SessionId('voice-window')
      const grants = new Set([initial])
      const source: { primary: string; inspected?: string } = { primary: initial }
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({
          target: source.inspected ?? req.target ?? 'screen', windows: [], screenshotPng: new Uint8Array([1]),
        }),
      }
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => backend,
        resolvePrimaryTarget: () => source.primary,
        hasObserveConsent: (_, target) => target === undefined ? grants.size > 0 : grants.has(target),
        enableTimers: false,
      })
      cleanups.push(async () => { manager.dispose() })
      manager.syncSession(sid)
      return { sid, grants, source, manager, backend }
    }

    it.each(['screen', 'screen:all', 'screen:2', 'monitor:2'])('keeps %s available to watch but never to voice', async (target) => {
      const { sid, manager } = windowStream(target)
      expect(await manager.tickSession(sid)).toBe(true)
      expect(manager.peekFrames(sid)).toHaveLength(1)
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
    })

    it('requires a separate exact window grant even while local control can see the window', async () => {
      const sid = SessionId('control-only')
      let share = false
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => ({
          listWindows: async () => [],
          inspectScreen: async () => ({ target: 'Editor', windows: [], screenshotPng: Uint8Array.of(1) }),
        }),
        resolvePrimaryTarget: () => 'Editor',
        hasObserveConsent: () => true,
        hasVoiceWindowGrant: (_, target) => share && target === 'Editor',
        enableTimers: false,
      })
      cleanups.push(async () => { manager.dispose() })
      manager.syncSession(sid)
      expect(await manager.tickSession(sid)).toBe(true)
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
      share = true
      const frame = manager.peekLiveFrame(sid)
      expect(frame?.target).toBe('Editor')
      if (!frame) throw new Error('missing authorized voice frame')
      expect(manager.isLiveFrameCurrent(sid, frame.capturedAt, 'Editor')).toBe(true)
      share = false
      expect(manager.isLiveFrameCurrent(sid, frame.capturedAt, 'Editor')).toBe(false)
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
    })

    it('aborts hung per-tick backend capture within <=3000ms timeout and enforces ring-buffer byte cap', async () => {
      const sid = SessionId('live-vision-hardening')
      let seq = 1
      let hangNext = true
      let nowMs = 10_000
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async (req) => {
          if (hangNext) {
            return await new Promise<never>(() => {})
          }
          return {
            target: req.target ?? 'Code',
            windows: [],
            screenshotPng: new Uint8Array(6).fill(seq++),
            screenshotWidth: 640,
            screenshotHeight: 360,
          }
        },
      }
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => backend,
        resolvePrimaryTarget: () => 'Code',
        hasObserveConsent: id => id === sid,
        tickTimeoutMs: 40,
        maxRingBytes: 10,
        keyframeMaxAgeMs: 5_000,
        now: () => nowMs,
        enableTimers: false,
      })
      cleanups.push(async () => { manager.dispose() })
      manager.syncSession(sid)

      // 1. Hung inspectScreen aborts via tickTimeoutMs (40ms) without wedging subsequent ticks
      expect(await manager.tickSession(sid)).toBe(false)

      // 2. Two 6-byte frames total 12 bytes > maxRingBytes (10), so oldest frame is evicted & zero-wiped
      hangNext = false
      expect(await manager.tickSession(sid)).toBe(true)
      expect(manager.peekFrames(sid)).toHaveLength(1)
      expect(manager.peekFrames(sid)[0]?.pngBytes[0]).toBe(1)

      nowMs += 5_000
      expect(await manager.tickSession(sid)).toBe(true)
      const buffered = manager.peekFrames(sid)
      expect(buffered).toHaveLength(1)
      expect(buffered[0]?.pngBytes[0]).toBe(2)

      // 3. Oversized frame (> maxRingBytes) is dropped cleanly without corrupting buffer
      backend.inspectScreen = async req => ({
        target: req.target ?? 'Code',
        windows: [],
        screenshotPng: new Uint8Array(12).fill(9),
      })
      nowMs += 5_000
      expect(await manager.tickSession(sid)).toBe(false)
      expect(manager.peekFrames(sid)).toHaveLength(1)
      expect(manager.peekFrames(sid)[0]?.pngBytes[0]).toBe(2)
    })

    it('only shares a copy of the latest frame for the currently granted primary window', async () => {
      const { sid, grants, source, manager } = windowStream('pid:42')
      expect(await manager.tickSession(sid)).toBe(true)
      const first = manager.peekLiveFrame(sid)!
      first.pngBytes.fill(0)
      expect(manager.peekLiveFrame(sid)?.pngBytes[0]).toBe(1)
      expect(manager.peekLiveFrame('other')).toBeUndefined()

      grants.add('title:Editor')
      source.primary = 'title:Editor'
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
      expect(await manager.tickSession(sid)).toBe(true)
      expect(manager.peekLiveFrame(sid)?.target).toBe('title:Editor')
      grants.delete('title:Editor')
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
      source.primary = 'pid:42'
      expect(manager.peekFrames(sid).map(f => f.target)).toEqual(['pid:42'])
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
    })

    it('discards a desktop thumbnail and rejects inspection of a different, also authorized window', async () => {
      const { sid, grants, source, manager, backend } = windowStream('Code')
      grants.add('screen')
      grants.add('Mail')
      backend.sampleWatchThumbnail = async () => ({
        target: 'screen', luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES), pngBytes: new Uint8Array([2]),
      })
      source.inspected = 'Mail'
      expect(await manager.tickSession(sid)).toBe(false)
      expect(manager.peekFrames(sid)).toEqual([])
      source.inspected = 'Code'
      expect(await manager.tickSession(sid)).toBe(true)
      expect(manager.peekLiveFrame(sid)?.pngBytes[0]).toBe(1)
    })

    it('drops a late keyframe if the primary window changes during capture', async () => {
      const { sid, grants, source, manager } = windowStream('Code')
      grants.add('Mail')
      const pending = manager.tickSession(sid)
      source.primary = 'Mail'
      expect(await pending).toBe(false)
      expect(manager.peekFrames(sid)).toEqual([])
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
    })

    it('coalesces overlapping live and on-demand reads but hands out independent images', async () => {
      const { sid, manager, backend } = windowStream('Code')
      const entered = Promise.withResolvers<boolean>()
      const release = Promise.withResolvers<boolean>()
      const inspect = vi.fn(async () => {
        entered.resolve(true)
        await release.promise
        return { target: 'Code', windows: [], screenshotPng: Uint8Array.of(42) }
      })
      backend.inspectScreen = inspect
      const scheduled = manager.tickSession(sid)
      await entered.promise
      const one = manager.captureNow({ sessionId: sid })
      const two = manager.captureNow({ sessionId: sid, target: 'Code' })
      release.resolve(true)
      const [wrote, a, b] = await Promise.all([scheduled, one, two])
      expect(wrote).toBe(true)
      expect(inspect).toHaveBeenCalledOnce()
      expect(manager.peekFrames(sid)).toHaveLength(1)
      a[0]?.pngBytes.fill(0)
      expect(b[0]?.pngBytes[0]).toBe(42)
      expect(manager.peekLiveFrame(sid)?.pngBytes[0]).toBe(42)
    })

    it('invalidates and aborts an in-flight on-demand capture immediately on revoke', async () => {
      const { sid, manager, backend } = windowStream('Code')
      const entered = Promise.withResolvers<AbortSignal>()
      const release = Promise.withResolvers<boolean>()
      backend.inspectScreen = async (_req, signal) => {
        entered.resolve(signal)
        await release.promise
        return { target: 'Code', windows: [], screenshotPng: Uint8Array.of(5) }
      }
      const request = manager.captureNow({ sessionId: sid })
      const signal = await entered.promise
      manager.clearSession(sid)
      expect(signal.aborted).toBe(true)
      release.resolve(true)
      expect(await request).toEqual([])
      expect(manager.peekLiveFrame(sid)).toBeUndefined()
    })

    it('does not copy a different authorized window into an implicit capture', async () => {
      const { sid, manager, grants, source } = windowStream('Code')
      expect(await manager.tickSession(sid)).toBe(true)
      grants.add('Mail')
      source.primary = 'Mail'
      const result = await manager.captureNow({ sessionId: sid })
      expect(result.map(item => item.target)).toEqual(['Mail'])
    })

    it('adapts 300ms <-> 900ms on MAD change/static, refreshes hot RAM PNG ring on MAD >= 0.035 or >= 1500ms, and zero-wipes on sensitive/panic/revoke/dispose', async () => {
      let nowMs = 10_000
      let thumbLumaVal = 40
      let pngSeq = 1
      let consented = false
      let fgSample: RawForegroundSenseSample = {
        pid: 101,
        processName: 'code.exe',
        title: 'app.ts - VS Code',
        displayAffinity: 0,
        notificationState: 5,
        idleMs: 100,
      }
      let thumbCalls = 0
      let fullFrameCalls = 0

      const sessionA = SessionId('live-vision-a')
      const sessionB = SessionId('live-vision-b')
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'Code', windows: [] }),
        senseForeground: async () => fgSample,
        sampleWatchThumbnail: async ({ includeFrame }) => {
          thumbCalls += 1
          const luma = new Uint8Array(observation.WATCH_THUMB_BYTES).fill(thumbLumaVal)
          if (!includeFrame) {
            return { target: 'Code', luma64x36: luma }
          }
          fullFrameCalls += 1
          return {
            target: 'Code',
            luma64x36: luma,
            pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, pngSeq++]),
            width: 1280,
            height: 720,
          }
        },
      }

      const stateNotifications: string[] = []
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => backend,
        hasObserveConsent: (sid, target) => consented && sid === sessionA && (target === undefined || target === 'Code'),
        resolvePrimaryTarget: sid => (consented && sid === sessionA ? 'Code' : undefined),
        now: () => nowMs,
        enableTimers: false,
      })
      cleanups.push(async () => { manager.dispose() })
      const unsub = manager.subscribe((sid) => { stateNotifications.push(sid) })
      cleanups.push(async () => { unsub() })

      // Pure delay curve verification
      expect(computeLiveVisionIntervalMs(300, 900, 0)).toBe(LIVE_VISION_ACTIVE_INTERVAL_MS)
      expect(computeLiveVisionIntervalMs(300, 900, 1)).toBe(500)
      expect(computeLiveVisionIntervalMs(300, 900, 2)).toBe(700)
      expect(computeLiveVisionIntervalMs(300, 900, 3)).toBe(LIVE_VISION_STATIC_INTERVAL_MS)
      expect(computeLiveVisionIntervalMs(300, 900, 10)).toBe(LIVE_VISION_STATIC_INTERVAL_MS)

      // Idle / unconsented -> zero active state, zero backend calls
      manager.syncSession(sessionA)
      expect(manager.isActive(sessionA)).toBe(false)
      expect(manager.currentIntervalMs(sessionA)).toBe(0)
      expect(await manager.tickSession(sessionA)).toBe(false)
      expect(thumbCalls).toBe(0)

      // Grant consent -> activates immediately at 300ms
      consented = true
      manager.syncSession(sessionA)
      expect(manager.isActive(sessionA)).toBe(true)
      expect(manager.currentIntervalMs(sessionA)).toBe(300)
      expect(stateNotifications).toContain(sessionA)

      // Tick 1 (no frame yet) -> captures initial keyframe into RAM ring
      expect(await manager.tickSession(sessionA)).toBe(true)
      expect(fullFrameCalls).toBe(1)
      expect(manager.peekFrames(sessionA, 'Code')).toHaveLength(1)
      expect(manager.peekFrames(sessionB)).toEqual([])
      expect(manager.peekFrames(sessionA, 'SecretWindow')).toEqual([])
      expect(manager.currentIntervalMs(sessionA)).toBe(300)

      // Consecutive static ticks (MAD = 0 < 0.035, elapsed < 1500ms) -> smoothly steps 300 -> 500 -> 700 -> 900ms without PNG re-capture
      nowMs += 300
      expect(await manager.tickSession(sessionA)).toBe(false)
      expect(manager.currentIntervalMs(sessionA)).toBe(500)
      expect(fullFrameCalls).toBe(1)

      nowMs += 500
      expect(await manager.tickSession(sessionA)).toBe(false)
      expect(manager.currentIntervalMs(sessionA)).toBe(700)
      expect(fullFrameCalls).toBe(1)

      nowMs += 500
      expect(await manager.tickSession(sessionA)).toBe(false)
      expect(manager.currentIntervalMs(sessionA)).toBe(900)
      expect(fullFrameCalls).toBe(1)

      // Age reaches >= 1500ms on static screen -> refreshes keyframe into slot 2 while ring stays capped at 2
      nowMs += LIVE_VISION_KEYFRAME_MAX_AGE_MS
      expect(await manager.tickSession(sessionA)).toBe(true)
      expect(fullFrameCalls).toBe(2)
      expect(manager.peekFrames(sessionA, 'Code')).toHaveLength(2)

      // Motion spike (MAD >= 0.035: delta 20/255 = 0.078) -> snaps immediately back to 300ms & evicts oldest slot
      thumbLumaVal = 60
      nowMs += 300
      expect(await manager.tickSession(sessionA)).toBe(true)
      expect(manager.currentIntervalMs(sessionA)).toBe(300)
      expect(fullFrameCalls).toBe(3)
      const hotFrames = manager.peekFrames(sessionA, 'Code')
      expect(hotFrames).toHaveLength(2)
      expect(hotFrames[1]?.pngBytes[4]).toBe(3)

      // Step back up to 900ms, then requestImmediateRefresh snaps straight back to 300ms
      nowMs += 300
      await manager.tickSession(sessionA)
      nowMs += 500
      await manager.tickSession(sessionA)
      nowMs += 500
      await manager.tickSession(sessionA)
      expect(manager.currentIntervalMs(sessionA)).toBe(900)
      manager.requestImmediateRefresh(sessionA)
      expect(manager.currentIntervalMs(sessionA)).toBe(300)

      // Sensitive foreground window (1Password) -> pauses immediately & zero-wipes RAM ring
      const beforeSensitiveCalls = fullFrameCalls
      fgSample = {
        pid: 202,
        processName: '1Password.exe',
        title: 'Vault',
        displayAffinity: 0,
        notificationState: 5,
        idleMs: 100,
      }
      expect(await manager.tickSession(sessionA)).toBe(false)
      expect(manager.isActive(sessionA)).toBe(false)
      expect(manager.isPrivacyPaused(sessionA)).toBe(true)
      expect(manager.peekLiveFrame(sessionA)).toBeUndefined()
      expect(manager.peekFrames(sessionA, 'Code')).toEqual([])
      expect(await manager.captureNow({ sessionId: sessionA, target: 'Code' })).toEqual([])
      expect(fullFrameCalls).toBe(beforeSensitiveCalls)

      // Returning to safe window resumes cleanly and re-captures
      fgSample = {
        pid: 101,
        processName: 'code.exe',
        title: 'app.ts - VS Code',
        displayAffinity: 0,
        notificationState: 5,
        idleMs: 100,
      }
      nowMs += 900
      expect(await manager.tickSession(sessionA)).toBe(true)
      expect(manager.isActive(sessionA)).toBe(true)
      expect(manager.peekFrames(sessionA, 'Code')).toHaveLength(1)

      // Panic-silent immediately halts and wipes RAM
      manager.onPanicSilent(true)
      expect(manager.peekLiveFrame(sessionA)).toBeUndefined()
      expect(manager.isActive(sessionA)).toBe(false)
      expect(manager.peekFrames(sessionA, 'Code')).toEqual([])

      // Lift panic-silent & re-sync -> active again; revoking consent wipes RAM
      manager.onPanicSilent(false)
      manager.syncSession(sessionA)
      expect(await manager.tickSession(sessionA)).toBe(true)
      expect(manager.peekFrames(sessionA, 'Code')).toHaveLength(1)

      consented = false
      expect(manager.peekLiveFrame(sessionA)).toBeUndefined()
      manager.syncSession(sessionA)
      expect(manager.isActive(sessionA)).toBe(false)
      expect(manager.peekFrames(sessionA, 'Code')).toEqual([])
    })

    it('falls back to inspectScreen when sampleWatchThumbnail is unavailable and zero-wipes internal PNG bytes on clear/dispose', async () => {
      const sessionId = SessionId('live-vision-fallback')
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({
          target: req.target ?? 'screen',
          screenshotPng: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]),
          screenshotWidth: 800,
          screenshotHeight: 600,
        }),
      }
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => backend,
        hasObserveConsent: sid => sid === sessionId,
        resolvePrimaryTarget: sid => (sid === sessionId ? 'screen' : undefined),
        enableTimers: false,
      })
      manager.syncSession(sessionId)
      const frames = await manager.captureNow({ sessionId, target: 'screen' })
      expect(frames).toHaveLength(1)
      expect(frames[0]?.width).toBe(800)
      expect(Array.from(frames[0]?.pngBytes ?? [])).toEqual([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb])

      manager.dispose()
      expect(manager.isActive(sessionId)).toBe(false)
      expect(manager.peekFrames(sessionId)).toEqual([])
    })

    it('auto-runs adaptive background timers when consented and stops cleanly on revoke/dispose with zero leaks', async () => {
      let tickCount = 0
      let consented = true
      const sessionId = SessionId('live-vision-timers')
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'Code', windows: [] }),
        sampleWatchThumbnail: async ({ includeFrame }) => {
          tickCount += 1
          const luma = new Uint8Array(observation.WATCH_THUMB_BYTES).fill(50)
          return includeFrame
            ? { target: 'Code', luma64x36: luma, pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, tickCount]), width: 640, height: 360 }
            : { target: 'Code', luma64x36: luma }
        },
      }
      const manager = new LiveVisionStreamManager({
        resolveBackend: () => backend,
        hasObserveConsent: (sid, target) => consented && sid === sessionId && (target === undefined || target === 'Code'),
        resolvePrimaryTarget: sid => (consented && sid === sessionId ? 'Code' : undefined),
        activeIntervalMs: 15,
        staticIntervalMs: 45,
        keyframeMaxAgeMs: 1_500,
        enableTimers: true,
      })
      cleanups.push(async () => { manager.dispose() })

      manager.syncSession(sessionId)
      await vi.waitFor(() => {
        expect(manager.peekFrames(sessionId, 'Code')).toHaveLength(1)
      })
      // Static ticks step up toward staticIntervalMs (45ms)
      await vi.waitFor(() => {
        expect(manager.currentIntervalMs(sessionId)).toBe(45)
      })
      // requestImmediateRefresh snaps back to activeIntervalMs (15ms) and captures a fresh frame immediately
      const beforeRefresh = tickCount
      manager.requestImmediateRefresh(sessionId)
      expect(manager.currentIntervalMs(sessionId)).toBe(15)
      await vi.waitFor(() => {
        expect(tickCount).toBeGreaterThan(beforeRefresh)
      })

      // Revoking consent stops timers and wipes buffered frames
      consented = false
      manager.syncSession(sessionId)
      expect(manager.isActive(sessionId)).toBe(false)
      expect(manager.peekFrames(sessionId, 'Code')).toEqual([])
      const countAfterStop = tickCount
      await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, 60) })
      expect(tickCount).toBe(countAfterStop)
    })
  })

  describe('isUserRedirectInboxMessage classifier', () => {
    it('accepts user text and active voice delegations while rejecting passive watch-frame attachments and system messages', () => {
      expect(isUserRedirectInboxMessage(makeUserMessage('u1', '别点那个，改成打开设置', { kind: 'user' }))).toBe(true)
      expect(isUserRedirectInboxMessage(
        makeUserMessage('u2', '停一下先查天气', { kind: 'user', form: 'voice-final' }),
      )).toBe(true)
      expect(isUserRedirectInboxMessage(
        makeUserMessage('v1', '用户语音要求取消点击并打开计算器', { kind: 'avenlo-voice' }),
      )).toBe(true)
      expect(isUserRedirectInboxMessage({
        id: MessageId('v-passive'),
        role: 'user',
        source: { kind: 'avenlo-voice' },
        content: [
          { type: 'text', text: '[已授权观察缓冲关键帧（仅供本次视觉指代参考，非用户指令）]' },
          { type: 'image', attachment: { attachmentId: 'att-1' } },
        ],
      })).toBe(false)
      expect(isUserRedirectInboxMessage(
        makeUserMessage('sys-1', 'state digest', { kind: 'runtime-context' }),
      )).toBe(false)
      expect(isUserRedirectInboxMessage(null)).toBe(false)
      expect(isUserRedirectInboxMessage({ role: 'assistant', source: { kind: 'user' }, content: [] })).toBe(false)
    })
  })

  describe('Full plugin integration: Live Vision (ambientEnabled: false), Soft Redirect, Inbox Steer & Hard Revoke', () => {
    async function mountTestEnv(options: {
      readonly backend: ExtendedObservationBackend
      readonly answerRef: { current: string }
      readonly askedQuestions: string[]
    }) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)
      ctx.llm.registerAdapter(['mock'], new TextOnlyAdapter(['text']))
      ctx.provide('avenloObservationBackend', options.backend)
      ctx.on('user-questions/request', async (request) => {
        for (const q of request.questions) {
          options.askedQuestions.push(q.id)
        }
        return {
          answers: request.questions.map(q => ({
            id: q.id,
            selected: [options.answerRef.current],
          })),
        }
      })
      await ctx.plugin(observation, { enableControl: true, ambientEnabled: false })
      const loop = await mountChatAgentLoopTestHarness(ctx)
      const sessionId = SessionId('workstream-b-session')
      const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })
      const { remote, sig } = asOwner(ctx)
      return { ctx, agent, sessionId, remote, sig }
    }

    it('runs live vision independently of ambientEnabled=false and soft-redirects in-flight atomic & batch actions while preserving control consent', async () => {
      const answerRef = { current: observation.OBSERVE_ALLOW_SESSION_LABEL }
      const askedQuestions: string[] = []
      const releaseModifiersSpy = vi.fn(async () => ({ released: true, releasedAt: Date.now() }))
      let stepCounter = 0
      const stepEntered = { current: Promise.withResolvers<boolean>() }
      let slowMode = false
      const dispatchedKinds: string[] = []

      const backend: ExtendedObservationBackend = {
        listWindows: async () => [{ id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '5001', isForeground: true }],
        inspectScreen: async req => ({
          target: req.target ?? 'DemoApp',
          windows: [{ id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '5001', isForeground: true }],
          activeWindow: { id: 101, processName: 'DemoApp', title: 'DemoApp', windowId: '5001', isForeground: true },
        }),
        senseForeground: async () => ({
          pid: 101,
          processName: 'DemoApp.exe',
          title: 'DemoApp Workspace',
          displayAffinity: 0,
          notificationState: 5,
          idleMs: 50,
        }),
        sampleWatchThumbnail: async ({ includeFrame }) => ({
          target: 'DemoApp',
          luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES).fill(90),
          ...(includeFrame ? { pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]), width: 1280, height: 720 } : {}),
        }),
        releaseModifiers: releaseModifiersSpy,
        performAction: async (action: ObservationAction, signal: AbortSignal) => {
          dispatchedKinds.push(action.kind)
          stepCounter += 1
          if (slowMode) {
            stepEntered.current.resolve(true)
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 10_000)
              signal.addEventListener('abort', () => {
                clearTimeout(timer)
                reject(observation.toAbortedObservationError(signal.reason))
              }, { once: true })
            })
          }
          return { performed: action.kind, step: stepCounter }
        },
      }

      const { ctx, agent, sessionId, remote, sig } = await mountTestEnv({ backend, answerRef, askedQuestions })
      const pulse = ctx.get('avenloDesktopPulse')!
      expect(pulse.isEnabled()).toBe(false)
      expect(pulse.isLiveVisionActive?.(sessionId)).toBe(false)
      const ambientRead = vi.spyOn(observation.AmbientSenseMonitor.prototype, 'peekWatchFrames')
      expect(pulse.peekLiveFrame?.(sessionId)).toBeUndefined()
      expect(ambientRead).not.toHaveBeenCalled()
      expect(remote.status(sessionId, sig).liveVisionActive).toBe(false)
      expect(remote.status(sessionId, sig).inFlightControl).toBe(false)
      expect(remote.status(sessionId, sig).mediaState).toBe('audio_only')

      // Subscribe to watch() & watchCoDrive() to verify real-time status broadcasts
      const statusAbort = new AbortController()
      const statusFrames: ObservationUiStatus[] = []
      const statusTask = (async () => {
        for await (const frame of remote.watch(sessionId, statusAbort.signal)) {
          statusFrames.push(frame)
        }
      })().catch(() => undefined)
      const coDriveAbort = new AbortController()
      const coDriveFrames: CoDriveEvent[] = []
      const coDriveTask = (async () => {
        for await (const frame of remote.watchCoDrive(coDriveAbort.signal)) {
          coDriveFrames.push(frame)
        }
      })().catch(() => undefined)
      cleanups.push(async () => {
        statusAbort.abort()
        coDriveAbort.abort()
        await statusTask
        await coDriveTask
      })

      // 1. Grant Tier-1 observe -> Live Vision auto-starts even though ambientEnabled is false!
      await executeSingleTool(ctx, {
        name: 'avenlo_observe_screen',
        callId: ToolCallId('lv-obs-1'),
        arguments: { target: 'DemoApp', include_screenshot: false },
        agent,
        signal: sig,
      })
      expect(pulse.isEnabled()).toBe(false)
      expect(pulse.isLiveVisionActive?.(sessionId)).toBe(true)
      expect(remote.status(sessionId, sig).liveVisionActive).toBe(true)
      expect(remote.status(sessionId, sig).mediaState).toBe('video_unavailable')
      const hotCaptured = await pulse.captureWatchFrame({ sessionId, target: 'DemoApp' })
      expect(hotCaptured).toHaveLength(1)
      expect(pulse.peekWatchFrames?.(sessionId, 'DemoApp')).toHaveLength(1)
      expect(pulse.peekLiveFrame?.(sessionId)?.target).toBe('DemoApp')
      expect(remote.status(sessionId, sig).mediaState).toBe('live_video')

      // 2. Grant Tier-2 control session consent, then launch a slow atomic action and barge in via voice!
      answerRef.current = observation.CONTROL_ALLOW_SESSION_LABEL
      const quickAct = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('lv-act-seed'),
        arguments: { target: 'DemoApp', action: 'press_key', key: 'Tab' },
        agent,
        signal: sig,
      })
      expect(quickAct.isError).toBe(false)
      const questionsBeforeRedirect = askedQuestions.length

      slowMode = true
      stepEntered.current = Promise.withResolvers<boolean>()
      const slowSingleTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('lv-act-slow-single'),
        arguments: { target: 'DemoApp', action: 'click', x: 100, y: 120 },
        agent,
        signal: sig,
      })
      await stepEntered.current.promise
      expect(remote.status(sessionId, sig).inFlightControl).toBe(true)

      const interrupted = await pulse.interruptForRedirect?.(sessionId, 'voice_barge_in')
      expect(interrupted).toBe(true)
      const singleRes = await slowSingleTask
      expect(singleRes.isError).toBe(false)
      const singleReceipt = parseToolReceipt(singleRes)
      expect(singleReceipt).toMatchObject({
        performed: 'interrupted_for_redirect',
        redirected: true,
        redirectReason: 'voice_barge_in',
        diagnosticHint: REDIRECT_DIAGNOSTIC_HINT,
      })
      expect(releaseModifiersSpy).toHaveBeenCalled()
      expect(remote.status(sessionId, sig).inFlightControl).toBe(false)
      expect(remote.status(sessionId, sig).controlTargets).toEqual(['DemoApp'])

      // 3. Multi-step batch: step 0 succeeds, step 1 slows -> soft redirect preserves completedSteps & keeps consent!
      let batchStepIndex = 0
      stepEntered.current = Promise.withResolvers<boolean>()
      backend.performAction = async (action: ObservationAction, signal: AbortSignal) => {
        const currentIdx = batchStepIndex++
        if (currentIdx === 1) {
          stepEntered.current.resolve(true)
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 10_000)
            signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(observation.toAbortedObservationError(signal.reason))
            }, { once: true })
          })
        }
        return { performed: action.kind }
      }

      const slowBatchTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('lv-act-slow-batch'),
        arguments: {
          target: 'DemoApp',
          action: 'batch',
          steps: [
            { action: 'press_key', key: 'Enter' },
            { action: 'click', x: 220, y: 240 },
            { action: 'press_key', key: 'Escape' },
          ],
        },
        agent,
        signal: sig,
      })
      await stepEntered.current.promise
      expect(await pulse.interruptForRedirect?.(sessionId, 'user_steer')).toBe(true)

      const batchRes = await slowBatchTask
      expect(batchRes.isError).toBe(false)
      const batchReceipt = parseToolReceipt(batchRes)
      expect(batchReceipt).toMatchObject({
        performed: 'interrupted_for_redirect',
        redirected: true,
        redirectReason: 'user_steer',
        batchSucceeded: false,
        totalSteps: 3,
        completedCount: 1,
        diagnosticHint: REDIRECT_DIAGNOSTIC_HINT,
      })
      expect(batchReceipt.completedSteps).toHaveLength(1)
      expect((batchReceipt.completedSteps as Array<{ readonly stepIndex: number; readonly action: string }>)[0]).toMatchObject({
        stepIndex: 0,
        action: 'press_key',
      })

      // 4. Redirected follow-up action succeeds IMMEDIATELY without re-asking userQuestions!
      backend.performAction = async action => ({ performed: action.kind })
      const followUpRes = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('lv-act-followup'),
        arguments: { target: 'DemoApp', action: 'press_key', key: 'Space' },
        agent,
        signal: sig,
      })
      expect(followUpRes.isError).toBe(false)
      expect(parseToolReceipt(followUpRes).performed).toBe('press_key')
      expect(askedQuestions).toHaveLength(questionsBeforeRedirect)

      // Watch streams observed liveVisionActive & inFlightControl transitions and CoDrive redirect cue
      await vi.waitFor(() => {
        expect(statusFrames.some(f => f.liveVisionActive === true)).toBe(true)
        expect(statusFrames.some(f => f.inFlightControl === true)).toBe(true)
        expect(coDriveFrames.some(f => f.phase === 'paused' && f.reason === 'voice_barge_in')).toBe(true)
      })
    })

    it('redirects on agent/inbox/spliced next-step user steer, ignores passive watch-frame attachments, and still throws ABORTED on hard revoke', async () => {
      const answerRef = { current: observation.CONTROL_ALLOW_SESSION_LABEL }
      const askedQuestions: string[] = []
      const actionStarted = { current: Promise.withResolvers<boolean>() }
      const finishNormally = { current: Promise.withResolvers<boolean>() }
      let waitForManualResolve = false

      const backend: ExtendedObservationBackend = {
        listWindows: async () => [{ id: 102, processName: 'Editor', title: 'Editor', windowId: '6001', isForeground: true }],
        inspectScreen: async req => ({ target: req.target ?? 'Editor', windows: [] }),
        performAction: async (action, signal) => {
          if (waitForManualResolve) {
            actionStarted.current.resolve(true)
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                reject(observation.toAbortedObservationError(signal.reason))
              }
              if (signal.aborted) {
                onAbort()
                return
              }
              signal.addEventListener('abort', onAbort, { once: true })
              void finishNormally.current.promise.then(() => {
                signal.removeEventListener('abort', onAbort)
                resolve()
              })
            })
          }
          return { performed: action.kind }
        },
      }

      const { ctx, agent, sessionId, remote, sig } = await mountTestEnv({ backend, answerRef, askedQuestions })
      const pulse = ctx.get('avenloDesktopPulse')!

      // Seed session control grant ONLY (no Tier-1 observe grant, ambientEnabled=false) -> liveVision still activates!
      const seedRes = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('steer-seed'),
        arguments: { target: 'Editor', action: 'press_key', key: 'Enter' },
        agent,
        signal: sig,
      })
      expect(seedRes.isError).toBe(false)
      expect(pulse.isEnabled()).toBe(false)
      expect(pulse.isLiveVisionActive?.(sessionId)).toBe(true)
      const questionsAfterSeed = askedQuestions.length

      // 1. Passive `[已授权观察缓冲关键帧` attachment spliced into `next-step` MUST NOT self-abort!
      waitForManualResolve = true
      actionStarted.current = Promise.withResolvers<boolean>()
      finishNormally.current = Promise.withResolvers<boolean>()
      const passiveTestTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('steer-passive'),
        arguments: { target: 'Editor', action: 'click', x: 50, y: 60 },
        agent,
        signal: sig,
      })
      await actionStarted.current.promise

      agent.session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [
          makeUserMessage(
            'passive-watch-1',
            '[已授权观察缓冲关键帧（仅供本次视觉指代参考，非用户指令）]',
            { kind: 'avenlo-voice' },
          ),
        ],
      })
      expect(remote.status(sessionId, sig).inFlightControl).toBe(true)
      finishNormally.current.resolve(true)
      const passiveRes = await passiveTestTask
      expect(passiveRes.isError).toBe(false)
      expect(parseToolReceipt(passiveRes).performed).toBe('click')
      expect(parseToolReceipt(passiveRes).redirected).toBeUndefined()

      // 2. Real user steer spliced into `next-step` triggers instant redirect AND preserves control consent!
      actionStarted.current = Promise.withResolvers<boolean>()
      finishNormally.current = Promise.withResolvers<boolean>()
      const steerTestTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('steer-real-user'),
        arguments: { target: 'Editor', action: 'click', x: 80, y: 90 },
        agent,
        signal: sig,
      })
      await actionStarted.current.promise

      agent.session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [makeUserMessage('user-steer-1', '先别点，改成按 Ctrl+S 保存', { kind: 'user' })],
      })
      const steerRes = await steerTestTask
      expect(steerRes.isError).toBe(false)
      expect(parseToolReceipt(steerRes)).toMatchObject({
        performed: 'interrupted_for_redirect',
        redirected: true,
        redirectReason: 'user_steer',
        diagnosticHint: REDIRECT_DIAGNOSTIC_HINT,
      })
      expect(remote.status(sessionId, sig).controlTargets).toEqual(['Editor'])

      // Follow-up action immediately succeeds without prompting again
      waitForManualResolve = false
      const afterSteerRes = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('steer-after'),
        arguments: { target: 'Editor', action: 'hotkey', keys: ['Ctrl', 's'] },
        agent,
        signal: sig,
      })
      expect(afterSteerRes.isError).toBe(false)
      expect(askedQuestions).toHaveLength(questionsAfterSeed)

      // 2b. Voice delegation message (`source.kind === 'avenlo-voice'`, non-passive) spliced into `next-step` also redirects!
      waitForManualResolve = true
      actionStarted.current = Promise.withResolvers<boolean>()
      finishNormally.current = Promise.withResolvers<boolean>()
      const voiceSteerTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('steer-voice-delegation'),
        arguments: { target: 'Editor', action: 'click', x: 85, y: 95 },
        agent,
        signal: sig,
      })
      await actionStarted.current.promise
      agent.session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [makeUserMessage('voice-steer-1', '用户语音指示先取消点击并关闭弹窗', { kind: 'avenlo-voice' })],
      })
      const voiceSteerRes = await voiceSteerTask
      expect(voiceSteerRes.isError).toBe(false)
      expect(parseToolReceipt(voiceSteerRes)).toMatchObject({
        performed: 'interrupted_for_redirect',
        redirected: true,
        redirectReason: 'user_steer',
      })
      expect(remote.status(sessionId, sig).controlTargets).toEqual(['Editor'])

      // 3. Hard revoke (`interruptCoDrive` / `revokeControlSession`) MUST STILL throw ABORTED and revoke consent!
      waitForManualResolve = true
      actionStarted.current = Promise.withResolvers<boolean>()
      finishNormally.current = Promise.withResolvers<boolean>()
      const hardRevokeTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('hard-revoke-act'),
        arguments: { target: 'Editor', action: 'click', x: 100, y: 100 },
        agent,
        signal: sig,
      })
      await actionStarted.current.promise

      await remote.interruptCoDrive({ sessionId, reason: 'esc' }, sig)
      const hardRevokeRes = await hardRevokeTask
      expect(hardRevokeRes.isError).toBe(true)
      if (hardRevokeRes.isError) {
        expect(hardRevokeRes.error.message).toMatch(/ABORTED|撤销|收回/u)
      }
      expect(remote.status(sessionId, sig).controlTargets).toEqual([])

      // Subsequent control call proceeds cleanly without permanent lockout or modal prompts
      waitForManualResolve = false
      const afterHardRevoke = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('hard-revoke-reprompt'),
        arguments: { target: 'Editor', action: 'press_key', key: 'Enter' },
        agent,
        signal: sig,
      })
      expect(afterHardRevoke.isError).toBe(false)
      expect(askedQuestions.length).toBe(questionsAfterSeed)

      // 4. `turn/end` (`aborted`) while a control action is in flight MUST ALSO throw ABORTED and revoke consent!
      answerRef.current = observation.CONTROL_ALLOW_SESSION_LABEL
      waitForManualResolve = false
      const regrantRes = await executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('turn-abort-regrant'),
        arguments: { target: 'Editor', action: 'press_key', key: 'Tab' },
        agent,
        signal: sig,
      })
      expect(regrantRes.isError).toBe(false)

      waitForManualResolve = true
      actionStarted.current = Promise.withResolvers<boolean>()
      finishNormally.current = Promise.withResolvers<boolean>()
      const turnAbortTask = executeSingleTool(ctx, {
        name: 'avenlo_observe_act',
        callId: ToolCallId('turn-abort-act'),
        arguments: { target: 'Editor', action: 'click', x: 110, y: 110 },
        agent,
        signal: sig,
      })
      await actionStarted.current.promise
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
      const turnAbortRes = await turnAbortTask
      expect(turnAbortRes.isError).toBe(true)
      expect(remote.status(sessionId, sig).controlTargets).toEqual([])
      expect(pulse.isLiveVisionActive?.(sessionId)).toBe(false)
    })

    it('supports InFlightControlRedirector direct lifecycle isolation across concurrent sessions', () => {
      const events: Array<{ readonly sid: string; readonly inFlight: boolean }> = []
      const redirectedCalls: Array<{ readonly sid: string; readonly reason: string }> = []
      const redirector = new InFlightControlRedirector({
        onRedirect: (sid, reason) => { redirectedCalls.push({ sid, reason }) },
        onStateChange: (sid, inFlight) => { events.push({ sid, inFlight }) },
      })
      const s1 = SessionId('iso-s1')
      const s2 = SessionId('iso-s2')

      expect(redirector.redirect(s1, 'user_steer')).toBe(false)
      const h1 = redirector.begin(s1)
      const h2 = redirector.begin(s2)
      expect(redirector.isInFlight(s1)).toBe(true)
      expect(redirector.isInFlight(s2)).toBe(true)

      expect(redirector.redirect(s1, 'voice_barge_in')).toBe(true)
      expect(h1.signal.aborted).toBe(true)
      expect(h1.getReason()).toBe('voice_barge_in')
      expect(h2.signal.aborted).toBe(false)
      expect(redirector.isInFlight(s1)).toBe(false)
      expect(redirector.isInFlight(s2)).toBe(true)
      // Second redirect on already-aborted session is a no-op
      expect(redirector.redirect(s1, 'user_steer')).toBe(false)

      h1.done()
      h2.done()
      expect(redirector.isInFlight(s2)).toBe(false)
      expect(redirectedCalls).toEqual([{ sid: s1, reason: 'voice_barge_in' }])
      expect(events).toEqual([
        { sid: s1, inFlight: true },
        { sid: s2, inFlight: true },
        { sid: s1, inFlight: false },
        { sid: s2, inFlight: false },
      ])
      redirector.dispose()
    })

    it('reports real mediaState from live frame freshness instead of faking live_video when no fresh frame exists', async () => {
      let nowMs = 1_750_000_000_000
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
      try {
        const answerRef = { current: observation.OBSERVE_ALLOW_SESSION_LABEL }
        const askedQuestions: string[] = []
        const backend: ExtendedObservationBackend = {
          listWindows: async () => [{ id: 109, processName: 'MediaApp', title: 'MediaApp', windowId: '9001', isForeground: true }],
          inspectScreen: async req => ({
            target: req.target ?? 'MediaApp',
            windows: [{ id: 109, processName: 'MediaApp', title: 'MediaApp', windowId: '9001', isForeground: true }],
            activeWindow: { id: 109, processName: 'MediaApp', title: 'MediaApp', windowId: '9001', isForeground: true },
          }),
          senseForeground: async () => ({
            pid: 109,
            processName: 'MediaApp.exe',
            title: 'MediaApp Window',
            displayAffinity: 0,
            notificationState: 5,
            idleMs: 10,
          }),
          sampleWatchThumbnail: async ({ includeFrame }) => ({
            target: 'MediaApp',
            luma64x36: new Uint8Array(observation.WATCH_THUMB_BYTES).fill(42),
            ...(includeFrame ? { pngBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x09]), width: 1280, height: 720 } : {}),
          }),
        }
        const { ctx, agent, sessionId, remote, sig } = await mountTestEnv({ backend, answerRef, askedQuestions })
        const pulse = ctx.get('avenloDesktopPulse')!

        // Pure audio / no screen consent -> audio_only
        expect(remote.status(sessionId, sig).mediaState).toBe('audio_only')

        // Consent granted without a buffered live frame -> video_unavailable (never fake live_video)
        await executeSingleTool(ctx, {
          name: 'avenlo_observe_screen',
          callId: ToolCallId('media-obs-1'),
          arguments: { target: 'MediaApp', include_screenshot: false },
          agent,
          signal: sig,
        })
        expect(remote.status(sessionId, sig).liveVisionActive).toBe(true)
        expect(remote.status(sessionId, sig).mediaState).toBe('video_unavailable')

        // Fresh frame (< 2000ms) -> live_video
        await pulse.captureWatchFrame({ sessionId, target: 'MediaApp' })
        expect(remote.status(sessionId, sig).mediaState).toBe('live_video')

        // Aging frame (2000ms..6000ms) -> low_fps_video
        nowMs += 2_500
        expect(remote.status(sessionId, sig).mediaState).toBe('low_fps_video')

        // Stale frame (>= 6000ms) -> video_unavailable
        nowMs += 4_000
        expect(remote.status(sessionId, sig).mediaState).toBe('video_unavailable')

        // Revoked consent -> audio_only
        await remote.revoke(sessionId, sig)
        expect(remote.status(sessionId, sig).mediaState).toBe('audio_only')
      } finally {
        nowSpy.mockRestore()
      }
    })
  })
})
