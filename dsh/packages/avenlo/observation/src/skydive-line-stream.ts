/**
 * Port of Freefall's streaming producer and single dispatcher, MIT, Copyright (c) 2026 Freefall contributors.
 * See ../FREEFALL-LICENSE.txt and src/freefall/brain/loop.py at 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  alignedOcrLinesForGeometry,
  sameCaptureGeometry,
  samePhysicalCaptureBounds,
} from './capture-geometry-utils.ts'
import { normalizeObservationTarget, type ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  buildSkydiveSkillCandidate,
  canChainNextStreamStep,
} from './skydive-anchors.ts'
import { getFreshStandardFrame } from './frame-snapshot.ts'
import { SkydiveLineDispatch } from './skydive-line-dispatch.ts'
import { SkydiveLineParser } from './skydive-line-parser.ts'
import { isSkydiveLineRoute, streamSkydivePlan } from './skydive-line-planner.ts'
import { snapImagePointToUiTarget } from './skydive-target-snap.ts'
import type { ObservationController } from './tools.ts'
import {
  ObservationError,
  type SkydiveDirectStreamInput,
  type SkydiveDirectStreamResult,
  type SkydiveInitialFrameResult,
} from './types.ts'
import { isPlainObject, MAX_BATCH_STEPS } from './ui-tree-utils.ts'

const MAX_FRAME_AGE_MS = 4000
const MAX_ROUNDS = 8

import {
  commandIdentity,
  consumePlan,
  liveInstruction,
  matchesImageGeometry,
  repeats,
  sameFocusOwner,
  sameWindow,
  summarizeDirectStreamActions,
  unpack,
  type Claim,
  type LinePlanLoopOptions,
  type LinePlanLoopOutcome,
  type Snapshot,
  type Step,
  type Stop,
  type StreamTiming,
} from './skydive-line-stream-helpers.ts'

/** Per-plugin, per-utterance ownership. Only the registered foreground tool or direct host runner can start a plan. */
export class SkydiveLineStream {
  private readonly claims = new Map<Agent, Claim>()
  private readonly directControllers = new Map<SessionId, AbortController>()
  private readonly children = new SkydiveLineDispatch()

  constructor(
    private readonly consent: ObservationConsentManager,
    private readonly redirector: InFlightControlRedirector,
    private readonly controller: ObservationController,
    private readonly enabled: (agent: Agent) => boolean,
  ) {}

  reset(agent: Agent): void {
    this.claims.get(agent)?.controller.abort()
    this.claims.delete(agent)
  }

  /** Only the continuous driver can validate a pending continuation. It cannot start a new stream. */
  claim(agent: Agent, messageId: string, continuation: boolean): void {
    const existing = this.claims.get(agent)
    if (!continuation && existing?.messageId === messageId && existing.phase !== 'blocked' && !existing.controller.signal.aborted) return
    this.reset(agent)
    this.claims.set(agent, {
      messageId: continuation ? undefined : messageId, controller: new AbortController(),
      phase: continuation ? 'direct' : liveInstruction(agent, messageId) ? 'ready' : 'blocked',
      softInterrupted: false,
      running: false,
    })
  }

  active(agent: Agent): boolean {
    const claim = this.claims.get(agent)
    return !!claim && claim.phase !== 'blocked' && !claim.controller.signal.aborted
      && (claim.messageId === undefined || !!liveInstruction(agent, claim.messageId))
  }

  interrupt(sessionId: string): void {
    this.directControllers.get(sessionId as SessionId)?.abort()
    for (const [agent, claim] of this.claims) {
      if (agent.session.id !== sessionId) continue
      claim.phase = 'blocked'
      claim.softInterrupted = false
      claim.controller.abort()
    }
  }

  /**
   * Soft-pause only an actively running line-stream (`phase === 'streaming'`) on voice barge-in
   * without permanently locking an idle/ready turn into `'blocked'` when transient speech/noise occurs.
   */
  softInterrupt(sessionId: string): void {
    this.directControllers.get(sessionId as SessionId)?.abort()
    for (const [agent, claim] of this.claims) {
      if (agent.session.id !== sessionId) continue
      if (claim.phase === 'streaming') {
        claim.controller.abort()
        claim.controller = new AbortController()
        claim.phase = 'drained'
        claim.softInterrupted = true
      }
    }
  }

  dispose(): void {
    for (const ctrl of this.directControllers.values()) ctrl.abort()
    this.directControllers.clear()
    for (const agent of this.claims.keys()) this.reset(agent)
  }

  endStep(agent: Agent): void {
    const claim = this.claims.get(agent)
    // Do not promote to direct while an interrupted stream run() is still settling in flight.
    if (claim?.phase === 'drained' && !claim.running) claim.phase = 'direct'
  }

  private instruction(agent: Agent, claim: Claim): string | undefined {
    const id = agent.session.id
    if (claim.controller.signal.aborted || !claim.messageId || !this.enabled(agent)
      || this.consent.isSkydiveAutoSuppressed(id) || !isSkydiveLineRoute(agent)) return
    return liveInstruction(agent, claim.messageId)
  }

  available(agent: Agent): boolean {
    const claim = this.claims.get(agent)
    return claim?.phase === 'ready' && Boolean(this.instruction(agent, claim))
  }

  unavailableReason(agent: Agent): 'direct' | 'drained' | 'blocked' | 'unavailable' {
    const phase = this.claims.get(agent)?.phase
    if (phase === 'direct' || phase === 'drained' || phase === 'blocked') return phase
    return 'unavailable'
  }

  allowsChild(exec: Readonly<ToolExecution>): boolean {
    return !!exec.agent && this.claims.get(exec.agent)?.phase === 'streaming' && this.children.allows(exec)
  }

  checkFrame(exec: Readonly<ToolExecution>): void {
    this.children.checkFrame(exec)
  }

  allowsDirect(agent: Agent): boolean {
    const phase = this.claims.get(agent)?.phase
    return (phase === 'ready' || phase === 'direct') && this.active(agent)
  }

  bindDirect(agent: Agent): () => void {
    const claim = this.claims.get(agent)
    const check = () => {
      if (this.claims.get(agent) !== claim || !this.allowsDirect(agent)) {
        throw new ObservationError('CONTROL_DENIED', '当前控屏指令已失效。')
      }
    }
    check()
    if (claim) claim.phase = 'direct'
    return check
  }

  private resolveSnappedStreamStep(
    sessionId: SessionId,
    target: string,
    stepInput: Step,
    frame: Snapshot,
  ): { readonly ok: true; readonly step: Step } | { readonly ok: false; readonly stop: Stop } {
    const action = stepInput.action
    if (
      (action !== 'click' && action !== 'double_click')
      || stepInput.coordinate_space !== 'image'
      || typeof stepInput.x !== 'number'
      || typeof stepInput.y !== 'number'
      || typeof this.controller.getCaptureStore !== 'function'
    ) {
      return { ok: true, step: stepInput }
    }
    const store = this.controller.getCaptureStore()
    const targetKey = normalizeObservationTarget(target).key
    const cachedUi = store.getUiTree(sessionId)
    const uiElements = cachedUi !== undefined
      && cachedUi.targetKey === targetKey
      && cachedUi.elementsById.size > 0
      && (
        cachedUi.lastScreenshotGeometry === undefined
        || samePhysicalCaptureBounds(cachedUi.lastScreenshotGeometry, frame.geometry)
      )
      ? cachedUi.elementsById.values()
      : undefined
    const lastShot = store.getLastScreenshot(sessionId)
    const ocrLines = lastShot?.targetKey === targetKey
      ? alignedOcrLinesForGeometry(lastShot.localOcr, lastShot.geometry, frame.geometry)
      : undefined
    if (uiElements === undefined && (ocrLines === undefined || ocrLines.length === 0)) {
      return { ok: true, step: stepInput }
    }
    const fgWin = store.getLastWindows(sessionId).find(w => w.isForeground === true)
    const windowTitle = cachedUi?.targetKey === targetKey
      ? cachedUi.windowIdentity?.title
      : fgWin?.title
    const processName = cachedUi?.targetKey === targetKey
      ? cachedUi.windowIdentity?.processName
      : fgWin?.processName
    const snapped = snapImagePointToUiTarget({
      imageX: stepInput.x,
      imageY: stepInput.y,
      rawTarget: target,
      geometry: frame.geometry,
      allowR2: false,
      ...(uiElements === undefined ? {} : { uiElements }),
      ...(ocrLines ? { ocrLines } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      ...(processName ? { processName } : {}),
    })
    if (!snapped.ok) {
      return { ok: false, stop: 'unconfirmed' }
    }
    if ((stepInput.button ?? 'left') !== 'left') {
      return { ok: true, step: stepInput }
    }
    if (snapped.imagePoint.x === stepInput.x && snapped.imagePoint.y === stepInput.y) {
      return { ok: true, step: stepInput }
    }
    return {
      ok: true,
      step: { ...stepInput, x: snapped.imagePoint.x, y: snapped.imagePoint.y },
    }
  }

  private async executeLinePlanLoop(opts: LinePlanLoopOptions): Promise<LinePlanLoopOutcome> {
    const sessionId = opts.agent.session.id
    let latest = opts.initialLatest
    let attempted = 0
    let reason: Stop = 'unconfirmed'
    let haltedByGuardBeforeAttempt = false

    // Replanning needs a different, verified state. Never replay a broken or rejected stream.
    while (latest && opts.timing.round < MAX_ROUNDS && opts.completed.length < MAX_BATCH_STEPS) {
      opts.live.throwIfAborted()
      const roundGuard = opts.checkGuard(opts.live)
      if (roundGuard !== undefined) {
        if (attempted === 0) haltedByGuardBeforeAttempt = true
        reason = roundGuard
        break
      }
      const original: Snapshot = latest
      const stop = new AbortController()
      const current = AbortSignal.any([opts.live, stop.signal])
      const callId = opts.nextCallId()
      const parser = new SkydiveLineParser(original.image.width, original.image.height, opts.completed)
      const anchors = this.controller.getSkydiveAnchors(sessionId, opts.target, original.geometry)
      const stream = streamSkydivePlan({
        agent: opts.agent,
        callId,
        target: opts.target,
        image: original.image,
        instruction: opts.instruction,
        signal: current,
        completed: [...opts.completed],
        ...(anchors.length > 0 ? { anchors } : {}),
        ...(opts.recentContext ? { recentContext: opts.recentContext } : {}),
      })
      const scene: { changed: boolean; lastAction?: string; lastDiff?: unknown } = { changed: false }
      opts.timing.round += 1
      reason = await consumePlan(stream, parser, stop, opts.timing, async (stepInput) => {
        current.throwIfAborted()
        const stepGuard = opts.checkGuard(current)
        if (stepGuard !== undefined) return stepGuard
        opts.onFirstLine?.()
        const action = String(stepInput.action)
        const allowFocusChain = scene.changed
          && canChainNextStreamStep({ previousAction: scene.lastAction, nextAction: action, lastChangeDiff: scene.lastDiff })
        if ((scene.changed && !allowFocusChain) || opts.completed.length >= MAX_BATCH_STEPS) return 'refresh'
        const passive = action === 'hover' || action === 'wait'
        if (action === 'type_text' && (typeof stepInput.text !== 'string' || stepInput.text.trim().length === 0)) {
          return 'unconfirmed'
        }
        const rawCommand = commandIdentity(stepInput, original.image)
        if (!passive && opts.completed.some(step => repeats(step, rawCommand))) return 'unconfirmed'

        // The original and any freshness probe must have the same encoding and geometry.
        if (!latest || performance.now() - latest.at >= MAX_FRAME_AGE_MS) {
          opts.onClearDiff?.()
          latest = await opts.observeFresh(current)
          if (!latest || !sameWindow(original.geometry, latest.geometry, opts.isScreenTarget)
            || (opts.requireSameFocusOnReprobe && !sameFocusOwner(original.geometry, latest.geometry))) {
            return 'unconfirmed'
          }
          if (original.image.attachmentId !== latest.image.attachmentId) {
            scene.changed = true
            return 'refresh'
          }
        }
        const frameGuard = opts.checkGuard(current)
        if (frameGuard !== undefined) return frameGuard
        const frame = latest
        if (performance.now() - frame.at >= MAX_FRAME_AGE_MS) return 'unconfirmed'
        const snappedStep = this.resolveSnappedStreamStep(sessionId, opts.target, stepInput, frame)
        if (!snappedStep.ok) return snappedStep.stop
        const effectiveInput = snappedStep.step
        const command = effectiveInput === stepInput ? rawCommand : commandIdentity(effectiveInput, frame.image)
        if (!passive && effectiveInput !== stepInput && opts.completed.some(step => repeats(step, command))) {
          return 'unconfirmed'
        }
        // If execution is interrupted, never attach the *before* picture as proof of its result.
        latest = undefined
        opts.onClearDiff?.()
        attempted += 1
        opts.onAttempt?.()

        const outcome = await opts.executeStep({
          input: effectiveInput,
          action,
          frame,
          original,
          callId,
          signal: current,
          beforeInput: () => {
            // Review can outlast the frame. Recheck at the input boundary, not after the input was sent.
            current.throwIfAborted()
            if (opts.checkGuard(current) !== undefined) {
              throw new ObservationError('CONTROL_DENIED', '控屏指令、目标或授权已变化。')
            }
            if (performance.now() - frame.at >= MAX_FRAME_AGE_MS
              || !sameCaptureGeometry(this.controller.getSessionGeometry(sessionId, opts.target), frame.geometry)) {
              throw new ObservationError('INVALID_TARGET', '规划画面已过期，必须重新观察。')
            }
          },
        })
        current.throwIfAborted()
        const postGuard = opts.checkGuard(current)
        if (postGuard !== undefined) return postGuard
        if (outcome.kind === 'stop') return outcome.stop

        latest = outcome.latest
        if (outcome.kind === 'focus_changed') {
          opts.completed.push(command)
          scene.changed = true
          scene.lastAction = action
          scene.lastDiff = outcome.diff ?? { changed: true, verificationSource: 'mad' }
          return 'refresh'
        }
        if (passive) {
          opts.completed.push(command)
          // Hover can expand a menu. Keep queued coordinates only on a byte-identical frame.
          if (latest && latest.image.attachmentId !== frame.image.attachmentId) {
            scene.changed = true
            scene.lastAction = action
            scene.lastDiff = outcome.diff ?? { changed: true, verificationSource: 'mad' }
            return 'refresh'
          }
          return undefined
        }
        if (!opts.verifyMutatingChange({ original, frame, latest, diff: outcome.diff })) {
          opts.onBenignNoOp?.()
          return 'no_change'
        }
        opts.completed.push(command)
        const confirmedDiff = isPlainObject(outcome.diff) && outcome.diff.changed === true
          ? outcome.diff
          : { changed: true, verificationSource: 'mad' }
        opts.onConfirmedDiff?.(confirmedDiff)
        scene.changed = true
        scene.lastAction = action
        scene.lastDiff = confirmedDiff
        return undefined
      })
      if (reason !== 'refresh' || !scene.changed) break
    }
    return { reason, latest, attempted, haltedByGuardBeforeAttempt }
  }

  async run(agent: Agent, parent: ToolRunContext, target: string, signal: AbortSignal) {
    const claim = this.claims.get(agent)
    const instruction = claim && this.instruction(agent, claim)
    if (!claim || claim.phase !== 'ready' || !instruction || parent.parent || !agent.ctx.get('avenloSkydiveTurns')?.has(agent.session.id)) {
      throw new ObservationError('CONTROL_DENIED', '需要新的实时控屏语音指令和当前可用的支持视觉流式规划的模型。')
    }
    claim.phase = 'streaming'
    claim.softInterrupted = false
    claim.running = true
    const sessionId = agent.session.id
    const inFlight = this.redirector.begin(sessionId, 'plan')
    const live = AbortSignal.any([signal, claim.controller.signal, inFlight.signal,
      this.consent.getControlSignal(sessionId), this.consent.getSessionSignal(sessionId)])
    const guard = (current: AbortSignal): undefined => {
      current.throwIfAborted()
      if (this.claims.get(agent) !== claim || this.instruction(agent, claim) !== instruction) {
        throw new ObservationError('CONTROL_DENIED', '控屏指令、目标或授权已变化。')
      }
      return undefined
    }
    const isScreenTarget = parseScreenScope(target) !== undefined
    const snapshot = (out: ReturnType<typeof unpack>): Snapshot | undefined => {
      const image = out?.image
      const geometry = this.controller.getSessionGeometry(sessionId, target)
      if (!image || !geometry || (!isScreenTarget && (!geometry.pid || !geometry.hwnd))
        || !isDeepStrictEqual(out.data.captureGeometry, geometry)
        || !matchesImageGeometry(image, geometry)) return
      const age = Date.now() - Date.parse(geometry.capturedAt)
      if (!Number.isFinite(age) || age < 0) return
      // A user can spend seconds approving capture. The frame only ages after capture.
      return { image, geometry, at: performance.now() - age }
    }
    const observe = async (current: AbortSignal) => {
      guard(current)
      const result = await this.children.execute(agent, parent, 'avenlo_observe_screen',
        { target, include_screenshot: true, include_ui_tree: false }, current)
      guard(current)
      return snapshot(unpack(result))
    }

    const completed: Step[] = []
    let latest: Snapshot | undefined
    let firstLineMs: number | undefined
    let firstInputAckMs: number | undefined
    let attempted = 0
    let acknowledgedInputs = 0
    let benignNoOpCount = 0
    const timing: StreamTiming = { round: 0, textAfterAck: false }
    let offAck: (() => void) | undefined
    let reason: Stop = 'unconfirmed'
    let failureDetail: string | undefined
    let diff: unknown
    let reusedFreshSnapshot = false
    try {
      const canReuseFresh = (this.consent.hasEffectiveSessionGrant(sessionId, 'control', target)
        || this.consent.hasEffectiveSessionGrant(sessionId, 'observe', target))
        && typeof this.controller.getCaptureStore === 'function'
      const cached = canReuseFresh
        ? getFreshStandardFrame(this.controller.getCaptureStore(), sessionId, target)
        : undefined
      if (cached !== undefined) {
        reusedFreshSnapshot = true
        latest = cached
      } else {
        latest = await observe(live)
      }
      const started = performance.now()
      offAck = agent.ctx.on('avenlo/skydive-input-ack', (event) => {
        if (attempted > completed.length && event.sessionId === sessionId && event.callId === parent.callId && !live.aborted) {
          timing.firstAckRound ??= timing.round
          firstInputAckMs ??= Math.round(performance.now() - started)
          acknowledgedInputs++
        }
      })
      const loopOut = await this.executeLinePlanLoop({
        agent,
        target,
        isScreenTarget,
        instruction,
        live,
        initialLatest: latest,
        completed,
        timing,
        requireSameFocusOnReprobe: false,
        nextCallId: () => parent.callId,
        checkGuard: guard,
        observeFresh: observe,
        onFirstLine: () => { firstLineMs ??= Math.round(performance.now() - started) },
        onAttempt: () => { attempted++ },
        onBenignNoOp: () => { benignNoOpCount++ },
        onConfirmedDiff: (confirmed) => { diff = confirmed },
        onClearDiff: () => { diff = undefined },
        executeStep: async ({ input, action, signal: current, beforeInput }) => {
          const result = await this.children.execute(agent, parent, 'avenlo_observe_act', {
            ...input, target, delivery_mode: 'foreground', return_screenshot: 'standard', mouseSpeed: 'instant',
          }, current, beforeInput)
          guard(current)
          const out = unpack(result)
          if (!out || out.data.redirected || out.data.escalated || out.data.dryRun
            || out.data.deliveryMode !== 'foreground' || out.data.performed !== action) {
            return { kind: 'stop', stop: 'unconfirmed' }
          }
          // Keep both frames at standard resolution. The verified post-action image is
          // also the next planning frame, without a second capture or JPEG/PNG mismatch.
          const post = snapshot(out)
          if (!post) return { kind: 'stop', stop: 'unconfirmed' }
          return { kind: 'executed', latest: post, diff: out.data.postActionDiff }
        },
        verifyMutatingChange: ({ original, latest: post, diff: change }) => (
          post !== undefined
          && post.image.attachmentId !== original.image.attachmentId
          && isPlainObject(change) && change.changed === true
          && ['mad', 'uia', 'mad-and-uia'].includes(String(change.verificationSource))
        ),
      })
      reason = loopOut.reason
      latest = loopOut.latest
    } catch (error: unknown) {
      reason = live.aborted ? 'interrupted' : 'unconfirmed'
      if (!live.aborted && error instanceof Error && error.message.trim().length > 0) {
        failureDetail = error.message.trim().slice(0, 240)
      }
    } finally {
      offAck?.()
      inFlight.done()
      claim.running = false
      if (live.aborted) reason = 'interrupted'
      const noInputSent = attempted === 0 && !live.aborted
      const currentClaim: Claim = claim
      const controlsHealthy =
        !currentClaim.controller.signal.aborted
        && !this.consent.isSkydiveAutoSuppressed(sessionId)
        && !this.consent.getControlSignal(sessionId).aborted
        && !this.consent.getSessionSignal(sessionId).aborted
      const softDrained = currentClaim.softInterrupted && controlsHealthy
      const verifiedUnchanged = reason === 'no_change'
        && !live.aborted
        && controlsHealthy
        && completed.length + benignNoOpCount === attempted
      if (this.claims.get(agent) === claim) {
        claim.phase = ((reason === 'end' || reason === 'refresh' || noInputSent || softDrained) && attempted === completed.length)
          || verifiedUnchanged
          ? 'drained'
          : 'blocked'
      }
    }
    const interrupted = reason === 'interrupted'
    const uncertain = claim.phase === 'blocked'
    const noInputFailed = !interrupted && !uncertain && attempted === 0 && reason !== 'end' && reason !== 'refresh'
    const skillCandidate = !uncertain && !interrupted && !noInputFailed && reason !== 'no_change'
      ? buildSkydiveSkillCandidate({ instruction, target, completed })
      : undefined
    const receipt = {
      performed: 'stream', attemptedCount: attempted, acknowledgedInputs,
      completedCount: completed.length, actions: completed.map(step => step.action),
      rounds: timing.round, stopReason: reason,
      ...(reusedFreshSnapshot ? { reusedFreshSnapshot: true } : {}),
      ...(firstInputAckMs === undefined ? {} : { firstInputAckMs, textAfterFirstInputAck: timing.textAfterAck }),
      ...(firstLineMs === undefined ? {} : { firstLineMs }),
      ...(interrupted ? { redirected: true } : {}),
      ...(!uncertain && !interrupted && diff ? { postActionDiff: diff } : {}),
      ...(!interrupted && latest ? { captureGeometry: latest.geometry } : {}),
      ...(skillCandidate === undefined ? {} : { skillCandidate }),
      diagnosticHint: uncertain
        ? `指令流中止${failureDetail ? `（${failureDetail}）` : ''}，已送达的输入不会撤销。核对实际状态，勿自动重发。`
        : reason === 'no_change'
          ? '操作已送达前台窗口，但画面未发生变化（例如方向键已贴边或目标未响应）。请根据最新截图改用其他按键或调整坐标。'
          : noInputFailed
            ? (failureDetail
              ? `尚未发送任何键鼠输入（${failureDetail}）。请先用 avenlo_observe_windows 或 target="screen" 重新观察后再操作。`
              : '尚未发送任何键鼠输入，目标窗口未匹配或无可用画面。请先用 avenlo_observe_windows 或 target="screen" 重新观察。')
            : '动作列表仅包含已核验步骤，输入回执不代表任务成功。请根据最新界面核验目标。',
    }
    return { receipt, screenshotRef: interrupted ? undefined : latest?.image }
  }

  /**
   * Execute an eligible Skydive voice utterance directly via `streamSkydivePlan` in one single LLM round-trip
   * without outer Agent Turn #1 overhead. Returns `{ handled: false, reason }` cleanly when unavailable or
   * when the planner emits zero actions so voice falls back to the regular agent turn.
   */
  async runDirect(
    agent: Agent,
    input: SkydiveDirectStreamInput,
    signal: AbortSignal,
    options: {
      readonly enterDirectTurn: (sessionId: SessionId) => () => void
      readonly captureInitialFrame?: (sessionId: SessionId, signal: AbortSignal) => Promise<SkydiveInitialFrameResult | undefined>
      readonly beginCoDrive?: (sessionId: SessionId) => void
      readonly endCoDrive?: (sessionId: SessionId) => void
    },
  ): Promise<SkydiveDirectStreamResult> {
    const instruction = input.utterance.trim()
    const messageId = input.messageId.trim()
    if (!instruction || !messageId) return { handled: false, reason: 'empty_utterance' }
    const sessionId = agent.session.id
    if (signal.aborted) return { handled: false, reason: 'aborted' }
    const verifiedInstruction = liveInstruction(agent, messageId)
    if (!verifiedInstruction) return { handled: false, reason: 'unverified_instruction' }
    if (!this.enabled(agent) || !isSkydiveLineRoute(agent)) return { handled: false, reason: 'planner_unsupported' }
    if (this.directControllers.has(sessionId)
      || this.redirector.hasUnsettled(sessionId)
      || agent.status === 'running') {
      return { handled: false, reason: 'control_busy' }
    }

    const directCtrl = new AbortController()
    const target = 'screen'
    const readInitialSnapshot = (): Snapshot | undefined => {
      const store = typeof this.controller.getCaptureStore === 'function' ? this.controller.getCaptureStore() : undefined
      if (store !== undefined) {
        const fresh = getFreshStandardFrame(store, sessionId, target, MAX_FRAME_AGE_MS)
        if (fresh !== undefined) return fresh
      }
      const supplied = input.initialFrame
      const geometry = this.controller.getSessionGeometry(sessionId, target)
      if (supplied !== undefined && geometry !== undefined) {
        const suppliedTarget: unknown = supplied.target
        if (suppliedTarget !== undefined && suppliedTarget !== target) return undefined
        if (store !== undefined) {
          const lastShot = store.getLastScreenshot(sessionId)
          if (lastShot?.targetKey !== target || lastShot.fused?.ref.attachmentId !== supplied.attachment.attachmentId) {
            return undefined
          }
        }
        const width = supplied.width ?? supplied.attachment.width ?? geometry.outputWidth
        const height = supplied.height ?? supplied.attachment.height ?? geometry.outputHeight
        const age = Date.now() - Date.parse(geometry.capturedAt)
        if (
          width > 0 && height > 0
          && width === geometry.outputWidth && height === geometry.outputHeight
          && Number.isFinite(age) && age >= 0 && age <= MAX_FRAME_AGE_MS
        ) {
          return {
            image: {
              attachmentId: AttachmentId(supplied.attachment.attachmentId),
              mediaType: supplied.attachment.mediaType,
              bytes: supplied.attachment.bytes,
              width,
              height,
              ...(supplied.attachment.name ? { name: supplied.attachment.name } : {}),
            },
            geometry,
            at: performance.now() - age,
          }
        }
      }
      return undefined
    }

    const observeFresh = async (current: AbortSignal): Promise<Snapshot | undefined> => {
      current.throwIfAborted()
      const obs = await this.controller.observeScreenWithAttachment(agent, target, true, current, false, 'standard')
      current.throwIfAborted()
      const geometry = obs.captureGeometry ?? this.controller.getSessionGeometry(sessionId, target)
      if (!obs.screenshotRef || !geometry || !matchesImageGeometry(obs.screenshotRef, geometry)) return undefined
      return { image: obs.screenshotRef, geometry, at: performance.now() }
    }

    const completed: Step[] = []
    let attempted = 0
    let reason: Stop = 'unconfirmed'
    let failureReason: string | undefined
    const timing: StreamTiming = { round: 0, textAfterAck: false }
    let inFlight: ReturnType<InFlightControlRedirector['begin']> | undefined
    let exitDirectTurn: (() => void) | undefined
    let coDriveStarted = false
    let live: AbortSignal = signal

    try {
      this.directControllers.set(sessionId, directCtrl)
      inFlight = this.redirector.begin(sessionId, 'plan')
      exitDirectTurn = options.enterDirectTurn(sessionId)
      options.beginCoDrive?.(sessionId)
      coDriveStarted = options.beginCoDrive !== undefined
      live = AbortSignal.any([
        signal,
        directCtrl.signal,
        inFlight.signal,
        this.consent.getControlSignal(sessionId),
        this.consent.getSessionSignal(sessionId),
      ])
      live.throwIfAborted()
      this.consent.grantSkydiveObserveScreen(sessionId)
      this.consent.grantSkydiveControlScreen(sessionId)
      let initialLatest = readInitialSnapshot()
      if (initialLatest === undefined && options.captureInitialFrame !== undefined) {
        await options.captureInitialFrame(sessionId, live)
        initialLatest = readInitialSnapshot()
      }
      if (initialLatest === undefined) {
        initialLatest = await observeFresh(live)
      }
      if (initialLatest === undefined) {
        return { handled: false, reason: 'no_initial_frame' }
      }

      const loopOut = await this.executeLinePlanLoop({
        agent,
        target,
        isScreenTarget: true,
        instruction: verifiedInstruction,
        live,
        initialLatest,
        completed,
        timing,
        ...(input.recentContext ? { recentContext: input.recentContext } : {}),
        requireSameFocusOnReprobe: true,
        nextCallId: () => `sky-direct-${randomUUID()}` as ToolExecution['callId'],
        checkGuard: () => (liveInstruction(agent, messageId) !== verifiedInstruction ? 'interrupted' : undefined),
        observeFresh,
        onAttempt: () => { attempted += 1 },
        executeStep: async ({ input: stepInput, action, original, callId, signal: current, beforeInput }) => {
          const out = await this.controller.performControlActionWithScreenshot(
            agent,
            { ...stepInput, action, target, delivery_mode: 'foreground', return_screenshot: 'standard', mouseSpeed: 'instant' },
            current,
            callId,
            beforeInput,
            'stream',
          )
          current.throwIfAborted()
          if (out.receipt.redirected || out.receipt.escalated || out.receipt.dryRun || out.receipt.performed !== action) {
            return { kind: 'stop', stop: 'unconfirmed' }
          }
          const postGeometry = out.receipt.captureGeometry
          if (postGeometry && !sameWindow(original.geometry, postGeometry, true)) {
            return { kind: 'stop', stop: 'unconfirmed' }
          }
          if (postGeometry && !sameFocusOwner(original.geometry, postGeometry)) {
            if (!out.screenshotRef || !matchesImageGeometry(out.screenshotRef, postGeometry)) {
              return { kind: 'stop', stop: 'unconfirmed' }
            }
            return {
              kind: 'focus_changed',
              latest: { image: out.screenshotRef, geometry: postGeometry, at: performance.now() },
              diff: out.receipt.postActionDiff,
            }
          }
          const post = out.screenshotRef && postGeometry && matchesImageGeometry(out.screenshotRef, postGeometry)
            ? { image: out.screenshotRef, geometry: postGeometry, at: performance.now() }
            : undefined
          return { kind: 'executed', latest: post, diff: out.receipt.postActionDiff }
        },
        verifyMutatingChange: ({ frame, latest, diff }) => {
          const explicitDiff = isPlainObject(diff)
            && typeof diff.verificationSource === 'string' && diff.verificationSource !== 'none'
            ? diff
            : undefined
          if (explicitDiff?.changed === false) return false
          const sameResolution = latest !== undefined
            && latest.image.width === frame.image.width
            && latest.image.height === frame.image.height
          return explicitDiff?.changed === true
            || (sameResolution && latest.image.attachmentId !== frame.image.attachmentId)
        },
      })
      if (loopOut.haltedByGuardBeforeAttempt) {
        return { handled: false, reason: 'unverified_instruction' }
      }
      reason = loopOut.reason
    } catch (error: unknown) {
      if (!exitDirectTurn || (options.beginCoDrive !== undefined && !coDriveStarted)) throw error
      reason = live.aborted || liveInstruction(agent, messageId) !== verifiedInstruction ? 'interrupted' : 'unconfirmed'
      failureReason = error instanceof Error ? error.message : 'planner_failed'
    } finally {
      try {
        inFlight?.done()
      } finally {
        if (this.directControllers.get(sessionId) === directCtrl) {
          this.directControllers.delete(sessionId)
        }
        try {
          exitDirectTurn?.()
        } finally {
          if (coDriveStarted) options.endCoDrive?.(sessionId)
        }
      }
    }

    if (live.aborted || reason === 'interrupted') {
      return attempted > 0
        ? { handled: true, spokenSummary: '已中断当前操作。', reason: 'interrupted' }
        : { handled: false, reason: 'interrupted' }
    }
    if (attempted === 0) {
      return {
        handled: false,
        reason: failureReason ?? (reason === 'end' || reason === 'refresh' ? 'no_actions' : reason),
      }
    }
    if (completed.length > 0) {
      const summary = summarizeDirectStreamActions(completed)
      if (reason === 'end') return { handled: true, spokenSummary: summary, verifiedChange: true }
      const suffix = reason === 'no_change' ? '后续画面暂未变化，已停止。' : '后续步骤未确认生效，已停止。'
      return { handled: true, spokenSummary: `${summary}${suffix}`, reason, verifiedChange: true }
    }
    if (reason === 'no_change') return { handled: true, spokenSummary: '操作已送达，但画面暂未变化。', reason: 'no_change', verifiedChange: false }
    return { handled: true, spokenSummary: '操作未确认生效，已停止后续步骤。', reason, verifiedChange: false }
  }
}
