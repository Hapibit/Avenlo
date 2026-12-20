/**
 * Fresh Turn-1 / per-utterance screen capture helper for Skydive voice handoff ("说完就截屏").
 * Attaches an authorized standard-quality JPEG directly onto the Skydive user message so the
 * main model acts immediately on Round 1 (`coordinate_space="image"`) instead of wasting a full
 * model turn calling `avenlo_observe_screen`, while kicking off non-blocking OCR and background
 * UIA security pre-scanning in parallel.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-initial-frame
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { rescaleLocalOcrResult, rescaleOcrLinesToGeometry } from './capture-geometry-utils.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import { pickDefined, runWithAbortSignal } from './internal-utils.ts'
import {
  recordInspectionSecurityGuards,
  resolveSecurityWindowIdentity,
  scheduleBackgroundSecurityUiScan,
  type SkydiveSecurityGuardSink,
} from './skydive-security.ts'
import type { ObservationStateRegistry } from './state.ts'
import { commitAtomicFrame, hasConsistentFrame } from './frame-snapshot.ts'
import {
  applyLocalOcrAndFusion,
  attachBackgroundObserveOcr,
  isModelImageCapable,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  scopeScreenInspection,
} from './tools-capture.ts'
import type { ObservationBackend, OcrProvider } from './types.ts'
import type { SkydiveInitialFrameResult } from './types-skydive-direct.ts'
import { assertSignalNotAborted, detectImageMediaType } from './ui-tree-utils.ts'

/** Upper bound in milliseconds for capturing a fresh initial Skydive handoff screenshot. */
export const SKYDIVE_INITIAL_FRAME_TIMEOUT_MS = 800
/** Warm frame reuse TTL in milliseconds for pre-captured `speech_started`/`speech_stopped` frames. */
export const SKYDIVE_INITIAL_FRAME_WARM_TTL_MS = 2_500

const INITIAL_FRAME_MAX_DIMENSION = 1280
const INITIAL_FRAME_JPEG_MAX_BYTES = 260 * 1024

interface WarmInitialFrameEntry {
  readonly result: SkydiveInitialFrameResult
  readonly cachedAtMs: number
  readonly stateGen: number
  readonly perceptionGen: number
  readonly attachmentsOwner: object
}

/** Per-plugin warm cache storing recently captured initial Skydive frames keyed by `sessionId`. */
export class SkydiveInitialFrameCache {
  private readonly entries = new Map<SessionId, WarmInitialFrameEntry>()
  private readonly inFlight = new Map<SessionId, Promise<SkydiveInitialFrameResult | undefined>>()

  constructor(private readonly ttlMs: number = SKYDIVE_INITIAL_FRAME_WARM_TTL_MS) {}

  get(
    sessionId: SessionId,
    nowMs: number,
    expected: { readonly stateGen: number; readonly perceptionGen: number; readonly attachmentsOwner: object },
  ): SkydiveInitialFrameResult | undefined {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return undefined
    const age = nowMs - entry.cachedAtMs
    if (
      !Number.isFinite(age) || age < 0 || age > this.ttlMs
      || entry.stateGen !== expected.stateGen
      || entry.perceptionGen !== expected.perceptionGen
      || entry.attachmentsOwner !== expected.attachmentsOwner
    ) {
      this.entries.delete(sessionId)
      return undefined
    }
    return entry.result
  }

  set(sessionId: SessionId, entry: WarmInitialFrameEntry): void {
    this.entries.set(sessionId, entry)
  }

  getInFlight(sessionId: SessionId): Promise<SkydiveInitialFrameResult | undefined> | undefined {
    return this.inFlight.get(sessionId)
  }

  setInFlight(sessionId: SessionId, promise: Promise<SkydiveInitialFrameResult | undefined>): void {
    this.inFlight.set(sessionId, promise)
  }

  deleteInFlight(sessionId: SessionId, promise: Promise<SkydiveInitialFrameResult | undefined>): void {
    if (this.inFlight.get(sessionId) === promise) this.inFlight.delete(sessionId)
  }

  invalidate(sessionId: SessionId): void {
    this.entries.delete(sessionId)
  }

  clear(): void {
    this.entries.clear()
    this.inFlight.clear()
  }
}

const fallbackWarmCaches = new WeakMap<ObservationCaptureStore, SkydiveInitialFrameCache>()

function resolveWarmCache(captureStore: ObservationCaptureStore, explicit?: SkydiveInitialFrameCache): SkydiveInitialFrameCache {
  if (explicit !== undefined) return explicit
  let cache = fallbackWarmCaches.get(captureStore)
  if (cache === undefined) {
    cache = new SkydiveInitialFrameCache()
    fallbackWarmCaches.set(captureStore, cache)
  }
  return cache
}

interface InitialFrameAttachments {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<ImageAttachmentRef>
  encodePreviewJpeg?(pngBytes: Uint8Array, maxBytes: number): Promise<Uint8Array>
}

/** Dependencies wiring fresh Skydive voice-handoff screenshot capture into the observation runtime. */
export interface SkydiveInitialFrameDeps {
  readonly ctx: Context
  readonly consent: Pick<
    ObservationConsentManager,
    'getSessionSignal' | 'getControlSignal' | 'grantSkydiveObserveScreen' | 'hasSessionGrant' | 'isSkydiveAutoSuppressed'
  > & {
    readonly grantSkydiveControlScreen?: (sessionId: SessionId) => boolean
  }
  readonly states: ObservationStateRegistry
  readonly resolveBackend: () => ObservationBackend
  readonly getCaptureStore: () => ObservationCaptureStore | undefined
  readonly getGuardStore: () => SkydiveSecurityGuardSink | undefined
  readonly getOcrProvider: () => OcrProvider | undefined
  readonly isPanicSilent: () => boolean
  readonly isPrivacyPaused: (sessionId: SessionId) => boolean
  readonly isSkydiveControlEnabled: () => boolean
  readonly signal: AbortSignal
  readonly onSecurityScanned?: (sessionId: SessionId, targetLabel: string) => void
  readonly warmCache?: SkydiveInitialFrameCache
  readonly now?: () => number
}

/**
 * Capture and persist a fresh `'screen'` screenshot for an authorized Skydive voice utterance,
 * updating `captureStore`, `states`, and `guardStore` and launching background OCR + UIA security pre-scan.
 * Returns `undefined` cleanly (never throwing) if unavailable, unauthorized, text-only, or timed out.
 */
export async function captureSkydiveInitialFrame(
  deps: SkydiveInitialFrameDeps,
  sessionId: SessionId,
  callerSignal?: AbortSignal,
): Promise<SkydiveInitialFrameResult | undefined> {
  if (
    deps.signal.aborted
    || callerSignal?.aborted
    || deps.isPanicSilent()
    || deps.isPrivacyPaused(sessionId)
    || !deps.isSkydiveControlEnabled()
    || deps.consent.isSkydiveAutoSuppressed(sessionId)
  ) {
    return undefined
  }
  const agent = deps.ctx.get('agents')?.roots().find(root => root.session.id === sessionId)
  const captureStore = deps.getCaptureStore()
  const guardStore = deps.getGuardStore()
  const attachments = deps.ctx.get('attachments') as InitialFrameAttachments | undefined
  if (!agent || agent.status === 'running' || !captureStore || !guardStore || attachments?.saveImage === undefined) {
    return undefined
  }

  const startedAt = performance.now()
  const nowMs = (deps.now ?? Date.now)()
  const warmCache = resolveWarmCache(captureStore, deps.warmCache)
  const warmHit = warmCache.get(sessionId, nowMs, {
    stateGen: deps.states.generation(sessionId),
    perceptionGen: captureStore.perceptionGeneration(sessionId),
    attachmentsOwner: attachments,
  })
  if (warmHit !== undefined && hasConsistentFrame(captureStore, sessionId, 'screen', warmHit.attachment.attachmentId)) {
    return { ...warmHit, captureMs: Math.round(performance.now() - startedAt) }
  }
  const existingFlight = warmCache.getInFlight(sessionId)
  if (existingFlight !== undefined) {
    const shared = callerSignal !== undefined
      ? await runWithAbortSignal(callerSignal, () => existingFlight).catch(() => undefined)
      : await existingFlight
    if (shared !== undefined) {
      return { ...shared, captureMs: Math.round(performance.now() - startedAt) }
    }
  }

  const sessionSignal = deps.consent.getSessionSignal(sessionId)
  const controlSignal = deps.consent.getControlSignal(sessionId)
  const timeoutCtrl = new AbortController()
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new Error(`Skydive initial frame timed out after ${String(SKYDIVE_INITIAL_FRAME_TIMEOUT_MS)}ms`))
  }, SKYDIVE_INITIAL_FRAME_TIMEOUT_MS)
  timer.unref()
  const signals = [deps.signal, sessionSignal, controlSignal, timeoutCtrl.signal, ...(callerSignal ? [callerSignal] : [])]
  const captureSignal = AbortSignal.any(signals)

  const runCapture = async (): Promise<SkydiveInitialFrameResult | undefined> => {
    try {
      const imageCapable = await isModelImageCapable(deps.ctx, agent, captureSignal)
      assertSignalNotAborted(captureSignal)
      if (!imageCapable) return undefined
      if (!deps.consent.hasSessionGrant(sessionId, 'observe', 'screen')
      && !deps.consent.grantSkydiveObserveScreen(sessionId)) {
        return undefined
      }
      assertSignalNotAborted(captureSignal)
      const expectedGeneration = deps.states.generation(sessionId)
      const inspection = await runWithAbortSignal(captureSignal, () =>
        deps.resolveBackend().inspectScreen({
          target: 'screen',
          includeScreenshot: true,
          includeUiTree: false,
          maxDimension: INITIAL_FRAME_MAX_DIMENSION,
        }, captureSignal),
      )
      assertSignalNotAborted(captureSignal)
      if (normalizeObservationTarget(inspection.target).key !== 'screen') return undefined
      const rawBytes = inspection.screenshotPng
      if (rawBytes === undefined || rawBytes.byteLength === 0) return undefined

      const scoped = scopeScreenInspection({
        targetLabel: 'screen',
        includeUiTree: false,
        normalizedUiQuery: undefined,
        inspection,
      })
      if (scoped.targetMismatch) return undefined

      const previous = captureStore.matchScreenshot(sessionId, 'screen', rawBytes)
      const bgSignal = AbortSignal.any([deps.signal, sessionSignal])
      // Skydive initial frames are vision-first; skip spawning full-screen local CPU OCR while still reusing cached/inline OCR.
      const fused = await applyLocalOcrAndFusion({
        priorOcr: previous?.localOcr,
        imageCapable: true,
        targetLabel: 'screen',
        includeUiTree: false,
        inspection,
        scopedActiveWindow: scoped.scopedActiveWindow,
        scopedUiTree: undefined,
        ocrProvider: undefined,
        grounderProvider: undefined,
        signal: bgSignal,
        ocrBudgetMs: 0,
        logger: deps.ctx.logger,
      })

      const reused = previous?.fused?.owner === attachments && previous.fused.mode === 'standard'
        ? previous.fused.ref
        : undefined
      let encodedData = rawBytes
      let mediaType = detectImageMediaType(rawBytes) ?? 'image/png'
      if (reused === undefined && mediaType === 'image/png'
      && rawBytes.byteLength > INITIAL_FRAME_JPEG_MAX_BYTES && attachments.encodePreviewJpeg !== undefined) {
        const retryBudget = rawBytes.byteLength > 512 * 1024 ? 384 * 1024 : undefined
        const budgets = retryBudget !== undefined && retryBudget > INITIAL_FRAME_JPEG_MAX_BYTES
          ? [INITIAL_FRAME_JPEG_MAX_BYTES, retryBudget]
          : [INITIAL_FRAME_JPEG_MAX_BYTES]
        for (const budget of budgets) {
          try {
            const jpeg = await attachments.encodePreviewJpeg(rawBytes, budget)
            if (jpeg.byteLength > 0 && jpeg.byteLength <= budget && detectImageMediaType(jpeg) === 'image/jpeg') {
              encodedData = jpeg
              mediaType = 'image/jpeg'
              break
            }
          } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error)
            deps.ctx.logger.debug('skydive-initial-frame: JPEG preview encode fallback (%dB): %s', budget, msg)
          }
        }
        if (mediaType === 'image/png' && rawBytes.byteLength > 512 * 1024) {
          deps.ctx.logger.warn('skydive-initial-frame: falling back to oversized PNG (%d bytes)', rawBytes.byteLength)
        }
      }
      assertSignalNotAborted(captureSignal)

      let screenshotRef = reused
      if (screenshotRef === undefined) {
        const ext = mediaType === 'image/jpeg' ? 'jpg' : (mediaType === 'image/webp' ? 'webp' : 'png')
        const save = attachments.saveImage.bind(attachments)
        screenshotRef = await runWithAbortSignal(captureSignal, () =>
          save({ data: encodedData, mediaType, name: `avenlo-skydive-initial.${ext}` }),
        )
      }
      assertSignalNotAborted(captureSignal)

      const canFinalizeInitialFrame = (): boolean =>
        !captureSignal.aborted
        && agent.status !== 'running'
        && !deps.isPanicSilent()
        && !deps.isPrivacyPaused(sessionId)
        && deps.isSkydiveControlEnabled()
        && !deps.consent.isSkydiveAutoSuppressed(sessionId)
        && deps.states.generation(sessionId) === expectedGeneration
      if (!canFinalizeInitialFrame()) return undefined

      const encodedBytes = reused === undefined && encodedData !== rawBytes ? encodedData : undefined
      const reusedAttachmentSize = reused !== undefined ? previous?.attachmentSize : undefined
      const resizedAttachmentSize = resolveResizedAttachmentSize(inspection.captureGeometry, {
        screenshotRef,
        encodedBytes,
        reusedAttachmentSize,
      })
      const geometry = resolveDisplayedCaptureGeometry(inspection.captureGeometry, {
        screenshotRef,
        encodedBytes,
        reusedAttachmentSize,
      })
      captureStore.mergeLastWindows(sessionId, scoped.scopedWindows, scoped.scopedActiveWindow)
      const fusedCacheMeta = { owner: attachments, mode: 'standard' as const, ref: screenshotRef }
      const cachedAttachmentId = reused === undefined
        ? (encodedData === rawBytes ? screenshotRef.attachmentId : undefined)
        : previous?.attachmentId
      const alignedLocalOcr = rescaleLocalOcrResult(fused.localOcr, inspection.captureGeometry, geometry)
      const alignedSecurityOcrLines = alignedLocalOcr !== undefined
        ? alignedLocalOcr.lines
        : rescaleOcrLinesToGeometry(
          fused.securityOcrLines ?? inspection.ocrLines,
          inspection.captureGeometry,
          geometry,
        )
      commitAtomicFrame(captureStore, sessionId, {
        targetKey: 'screen',
        geometry,
        png: rawBytes,
        previous,
        sha256: previous?.sha256,
        localOcr: alignedLocalOcr,
        fused: fusedCacheMeta,
        attachmentId: cachedAttachmentId,
        attachmentSize: resizedAttachmentSize,
      })
      const activeWindowId = resolveSecurityWindowIdentity({
        captureStore,
        states: deps.states,
        sessionId,
        targetKey: 'screen',
        targetLabel: 'screen',
        ...pickDefined({ observedWindow: scoped.scopedActiveWindow }),
      })
      recordInspectionSecurityGuards({
        guardStore,
        sessionId,
        targetKey: 'screen',
        targetLabel: 'screen',
        activeWindowId,
        ...pickDefined({
          sanitizedTree: scoped.sanitizedTree,
          ocrLines: alignedSecurityOcrLines,
          activeWindow: scoped.scopedActiveWindow,
          captureGeometry: geometry,
        }),
        targetMismatch: false,
        hasUiQuery: false,
      })
      attachBackgroundObserveOcr({
        pendingOcrPromise: fused.pendingOcrPromise,
        captureStore,
        states: deps.states,
        sessionId,
        targetKey: 'screen',
        expectedGeneration,
        signal: bgSignal,
        logger: deps.ctx.logger,
        ...pickDefined({ baseGeometry: inspection.captureGeometry, displayedGeometry: geometry }),
        onLateOcr: (late) => {
          recordInspectionSecurityGuards({
            guardStore,
            sessionId,
            targetKey: 'screen',
            targetLabel: 'screen',
            activeWindowId,
            preserveSecurityCoverage: true,
            targetMismatch: false,
            hasUiQuery: false,
            ...pickDefined({
              sanitizedTree: scoped.sanitizedTree,
              ocrLines: late.lines,
              activeWindow: scoped.scopedActiveWindow,
              captureGeometry: geometry,
            }),
          })
        },
      })
      if (!canFinalizeInitialFrame()) return undefined
      deps.states.write(sessionId, {
        observedAt: new Date().toISOString(),
        target: 'screen',
        ...pickDefined({
          windowCount: scoped.scopedWindows?.length,
          activeWindow: scoped.scopedActiveWindow,
          screenshotAttachmentId: screenshotRef.attachmentId,
        }),
      }, expectedGeneration)
      // Grant control:screen only after capture, state persistence, and final policy checks succeed.
      if (!canFinalizeInitialFrame()) return undefined
      if (!deps.consent.hasSessionGrant(sessionId, 'control', 'screen')) {
        deps.consent.grantSkydiveControlScreen?.(sessionId)
      }
      scheduleBackgroundSecurityUiScan({
        backend: deps.resolveBackend(),
        captureStore,
        guardStore,
        states: deps.states,
        sessionId,
        targetLabel: 'screen',
        signal: bgSignal,
        logger: deps.ctx.logger,
        onScanned: () => { deps.onSecurityScanned?.(sessionId, 'screen') },
      })
      const activeWin = scoped.scopedActiveWindow
      const result: SkydiveInitialFrameResult = {
        attachment: screenshotRef,
        target: 'screen',
        width: screenshotRef.width,
        height: screenshotRef.height,
        ...(activeWin ? { activeWindow: { processName: activeWin.processName, title: activeWin.title } } : {}),
        captureMs: Math.round(performance.now() - startedAt),
      }
      warmCache.set(sessionId, {
        result,
        cachedAtMs: (deps.now ?? Date.now)(),
        stateGen: deps.states.generation(sessionId),
        perceptionGen: captureStore.perceptionGeneration(sessionId),
        attachmentsOwner: attachments,
      })
      return result
    } catch (error: unknown) {
      if (!captureSignal.aborted || timeoutCtrl.signal.aborted) {
        deps.ctx.logger.debug('skydive-initial-frame: skipped (%s)', error instanceof Error ? error.message : String(error))
      }
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  const flight = runCapture()
  warmCache.setInFlight(sessionId, flight)
  try {
    return await flight
  } finally {
    warmCache.deleteInFlight(sessionId, flight)
  }
}
