/**
 * Port of Freefall's streaming producer and single dispatcher, MIT, Copyright (c) 2026 Freefall contributors.
 * See ../FREEFALL-LICENSE.txt and src/freefall/brain/loop.py at 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sameCaptureGeometry } from './capture-geometry-utils.ts'
import type { ObservationConsentManager } from './consent.ts'
import type { InFlightControlRedirector } from './in-flight-redirect.ts'
import { parseScreenScope } from './screen-target.ts'
import {
  buildSkydiveSkillCandidate,
  canChainNextStreamStep,
} from './skydive-anchors.ts'
import { peekFreshSkydiveSnapshot } from './skydive-direct-reflex.ts'
import { SkydiveLineDispatch } from './skydive-line-dispatch.ts'
import { SkydiveLineParser, type SkydiveCommand } from './skydive-line-parser.ts'
import { isSkydiveLineRoute, streamSkydivePlan } from './skydive-line-planner.ts'
import type { ObservationController } from './tools.ts'
import {
  ObservationError,
  type CaptureGeometry,
  type SkydiveDirectStreamInput,
  type SkydiveDirectStreamResult,
  type SkydiveInitialFrameResult,
} from './types.ts'
import { isPlainObject, MAX_BATCH_STEPS, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

const MAX_FRAME_AGE_MS = 4000
const MAX_ROUNDS = 8

type Claim = {
  readonly messageId: string | undefined
  controller: AbortController
  phase: 'ready' | 'direct' | 'streaming' | 'drained' | 'blocked'
  softInterrupted: boolean
  running: boolean
}
type Voice = { currentSkydiveInstruction?(id: string, messageId: string): string | undefined }
type Step = Extract<SkydiveCommand, { kind: 'action' }>['input']
type Stop = 'end' | 'refresh' | 'no_change' | 'interrupted' | 'unconfirmed' | 'invalid' | 'timeout'
type Snapshot = { image: ImageAttachmentRef; geometry: CaptureGeometry; at: number }
type StreamTiming = { round: number; firstAckRound?: number; textAfterAck: boolean }

function liveInstruction(agent: Agent, messageId: string): string | undefined {
  const voice = agent.ctx.get('avenloVoicePresence') as Voice | undefined
  return voice?.currentSkydiveInstruction?.(agent.session.id, messageId)?.trim()
}

/** Record the dispatch in the planner's normalized space even when capture dimensions change. */
function commandIdentity(input: Step, image: ImageAttachmentRef): Step {
  if (typeof input.x !== 'number' || typeof input.y !== 'number') return input
  return { ...input, x: Math.round(input.x * 1000 / image.width), y: Math.round(input.y * 1000 / image.height),
    coordinate_space: 'norm1000' }
}

function repeats(step: Step, next: Step): boolean {
  const click = (s: Step) => s.action === 'click' || s.action === 'double_click'
  if (!click(step) || !click(next)) return isDeepStrictEqual(step, next)
  // One grid unit covers rounding a pixel back to norm1000 at a different resolution.
  return Math.abs(Number(step.x) - Number(next.x)) <= 1 && Math.abs(Number(step.y) - Number(next.y)) <= 1
}

function sameWindow(a: CaptureGeometry, b: CaptureGeometry, isScreen = false): boolean {
  const sameRect = a.captureLeft === b.captureLeft && a.captureTop === b.captureTop
    && a.cropWidth === b.cropWidth && a.cropHeight === b.cropHeight
  if (isScreen) return sameRect
  return a.pid === b.pid && a.hwnd === b.hwnd && sameRect
}

function sameFocusOwner(a: CaptureGeometry, b: CaptureGeometry): boolean {
  if (a.pid !== undefined && b.pid !== undefined && a.pid !== b.pid) return false
  if (a.hwnd !== undefined && b.hwnd !== undefined && a.hwnd !== b.hwnd) return false
  return true
}

function sanitizeStreamError(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''
    return `${error.name}${code}`
  }
  return typeof error
}

/** Only consume the policy-approved projection, never unpublished tool values. */
function unpack(result: ToolExecutionResult) {
  if (result.isError || result.concludesTurn) return
  const text = result.content.find(b => b.type === 'text')?.text
  if (!text) return
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return
  }
  if (!isPlainObject(data)) return
  const image = result.content.find(b => b.type === 'image')?.attachment
  return { data, image }
}

/**
 * As in Freefall, line parsing runs ahead while a single dispatcher awaits policy, input and verification.
 * The parser caps this chain at six actions. A failed producer cancels the queue and drains any active call.
 */
async function consumePlan(
  source: AsyncIterable<string>,
  parser: SkydiveLineParser,
  stop: AbortController,
  timing: StreamTiming,
  dispatch: (step: Step) => Promise<Stop | undefined>,
): Promise<Stop> {
  let tail = Promise.resolve()
  let reason: Stop | undefined
  const halt = (why: Stop) => {
    // A terminal line stays provisional until the producer has ended cleanly.
    if (!stop.signal.aborted) reason = why
    stop.abort()
  }
  const offer = (commands: Iterable<SkydiveCommand>) => {
    for (const command of commands) {
      if (reason) return
      tail = tail.then(async () => {
        if (reason) return
        if (command.kind === 'done') { reason = 'end'; return }
        if (command.kind === 'refresh') { reason = 'refresh'; return }
        const outcome = await dispatch(command.input)
        if (outcome) halt(outcome)
      }).catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')
          && !(error instanceof Error && error.name === 'AbortError')) {
          reportObservationUnexpectedFallback('Skydive line-stream dispatch rejected', sanitizeStreamError(error))
        }
        halt('unconfirmed')
      })
    }
  }
  try {
    for await (const delta of source) {
      if (stop.signal.aborted) break
      if (timing.firstAckRound === timing.round && delta.trim()) timing.textAfterAck = true
      // Cancel synchronously before AsyncIteratorClose can yield to an already queued click.
      try { offer(parser.feed(delta)) } catch { halt('invalid'); break }
    }
    if (!stop.signal.aborted) offer(parser.finish())
  } catch (error) {
    // Never flush a tail on cancellation, malformed data, truncation or a broken connection.
    halt(error instanceof ObservationError && error.cause === 'timeout' ? 'timeout' : 'invalid')
  } finally {
    await tail
  }
  return reason ?? 'end'
}

function summarizeDirectStreamActions(completed: readonly Step[]): string {
  if (completed.length > 1) return '已完成操作。'
  switch (completed[0]?.action) {
    case 'click':
    case 'double_click': return '已点击目标。'
    case 'type_text': return '已输入内容。'
    case 'press_key':
    case 'hotkey': return '已执行按键操作。'
    case 'scroll': return '已滚动页面。'
    case 'drag': return '已完成拖拽。'
    default: return '已完成操作。'
  }
}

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
    const inFlight = this.redirector.begin(sessionId)
    const live = AbortSignal.any([signal, claim.controller.signal, inFlight.signal,
      this.consent.getControlSignal(sessionId), this.consent.getSessionSignal(sessionId)])
    const guard = (current: AbortSignal) => {
      current.throwIfAborted()
      if (this.claims.get(agent) !== claim || this.instruction(agent, claim) !== instruction) {
        throw new ObservationError('CONTROL_DENIED', '控屏指令、目标或授权已变化。')
      }
    }
    const isScreenTarget = parseScreenScope(target) !== undefined
    const snapshot = (out: ReturnType<typeof unpack>): Snapshot | undefined => {
      const image = out?.image
      const geometry = this.controller.getSessionGeometry(sessionId, target)
      if (!image || !geometry || (!isScreenTarget && (!geometry.pid || !geometry.hwnd))
        || !isDeepStrictEqual(out.data.captureGeometry, geometry)
        || image.width !== geometry.outputWidth || image.height !== geometry.outputHeight) return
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
        ? peekFreshSkydiveSnapshot(this.controller.getCaptureStore(), sessionId, target)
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
      // Replanning needs a different, verified state. Never replay a broken or rejected stream.
      while (latest && timing.round < MAX_ROUNDS && completed.length < MAX_BATCH_STEPS) {
        guard(live)
        const original: Snapshot = latest
        const stop = new AbortController()
        const current = AbortSignal.any([live, stop.signal])
        const parser = new SkydiveLineParser(original.image.width, original.image.height, completed)
        const anchors = this.controller.getSkydiveAnchors(sessionId, target, original.geometry)
        const stream = streamSkydivePlan({
          agent, callId: parent.callId, target, image: original.image, instruction, signal: current,
          completed: [...completed], ...(anchors.length > 0 ? { anchors } : {}),
        })
        const scene: { changed: boolean; lastAction?: string; lastDiff?: unknown } = { changed: false }
        timing.round++
        reason = await consumePlan(stream, parser, stop, timing, async (input) => {
          guard(current)
          firstLineMs ??= Math.round(performance.now() - started)
          const action = String(input.action)
          const allowFocusChain = scene.changed
            && canChainNextStreamStep({ previousAction: scene.lastAction, nextAction: action, lastChangeDiff: scene.lastDiff })
          if ((scene.changed && !allowFocusChain) || completed.length >= MAX_BATCH_STEPS) return 'refresh'
          const passive = action === 'hover' || action === 'wait'
          if (action === 'type_text' && (typeof input.text !== 'string' || input.text.trim().length === 0)) return 'unconfirmed'
          const command = commandIdentity(input, original.image)
          if (!passive && completed.some(step => repeats(step, command))) return 'unconfirmed'

          // The original and any freshness probe must have the same encoding and geometry.
          if (!latest || performance.now() - latest.at >= MAX_FRAME_AGE_MS) {
            diff = undefined
            latest = await observe(current)
            if (!latest || !sameWindow(original.geometry, latest.geometry, isScreenTarget)) return 'unconfirmed'
            if (original.image.attachmentId !== latest.image.attachmentId) {
              scene.changed = true
              return 'refresh'
            }
          }
          guard(current)
          const frame = latest
          if (performance.now() - frame.at >= MAX_FRAME_AGE_MS) return 'unconfirmed'
          // If execution is interrupted, never attach the *before* picture as proof of its result.
          latest = undefined
          diff = undefined
          attempted++
          const result = await this.children.execute(agent, parent, 'avenlo_observe_act', {
            ...input, target, delivery_mode: 'foreground', return_screenshot: 'standard', mouseSpeed: 'instant',
          }, current, () => {
            // Review can outlast the frame. Recheck at the input boundary, not after the input was sent.
            guard(current)
            if (performance.now() - frame.at >= MAX_FRAME_AGE_MS
              || !sameCaptureGeometry(this.controller.getSessionGeometry(sessionId, target), frame.geometry)) {
              throw new ObservationError('INVALID_TARGET', '规划画面已过期，必须重新观察。')
            }
          })
          guard(current)
          const out = unpack(result)
          if (!out || out.data.redirected || out.data.escalated || out.data.dryRun
            || out.data.deliveryMode !== 'foreground' || out.data.performed !== action) return 'unconfirmed'
          const change = out.data.postActionDiff
          // Keep both frames at standard resolution. The verified post-action image is
          // also the next planning frame, without a second capture or JPEG/PNG mismatch.
          latest = snapshot(out)
          if (!latest || !sameWindow(original.geometry, latest.geometry, isScreenTarget)) return 'unconfirmed'
          if (passive) {
            completed.push(command)
            // Hover can expand a menu. Keep queued coordinates only on a byte-identical frame.
            if (latest.image.attachmentId !== original.image.attachmentId) {
              scene.changed = true
              scene.lastAction = action
              scene.lastDiff = change
              return 'refresh'
            }
            return undefined
          }
          if (latest.image.attachmentId === original.image.attachmentId || !isPlainObject(change) || change.changed !== true
            || !['mad', 'uia', 'mad-and-uia'].includes(String(change.verificationSource))) {
            benignNoOpCount++
            return 'no_change'
          }
          completed.push(command)
          diff = change
          scene.changed = true
          scene.lastAction = action
          scene.lastDiff = change
          return undefined
        })
        if (reason !== 'refresh' || !scene.changed) break
      }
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
        const fresh = peekFreshSkydiveSnapshot(store, sessionId, target, MAX_FRAME_AGE_MS)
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
      if (!obs.screenshotRef || !geometry) return undefined
      return { image: obs.screenshotRef, geometry, at: performance.now() }
    }

    const completed: Step[] = []
    const frameState: { latest: Snapshot | undefined } = { latest: undefined }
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
      inFlight = this.redirector.begin(sessionId)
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
      frameState.latest = readInitialSnapshot()
      if (frameState.latest === undefined && options.captureInitialFrame !== undefined) {
        await options.captureInitialFrame(sessionId, live)
        frameState.latest = readInitialSnapshot()
      }
      if (frameState.latest === undefined) {
        frameState.latest = await observeFresh(live)
      }
      if (frameState.latest === undefined) {
        return { handled: false, reason: 'no_initial_frame' }
      }

      const peekLatest = (): Snapshot | undefined => frameState.latest
      while (timing.round < MAX_ROUNDS && completed.length < MAX_BATCH_STEPS) {
        const original = peekLatest()
        if (original === undefined) break
        live.throwIfAborted()
        if (liveInstruction(agent, messageId) !== verifiedInstruction) {
          if (attempted > 0) {
            reason = 'interrupted'
            break
          }
          return { handled: false, reason: 'unverified_instruction' }
        }
        const stop = new AbortController()
        const current = AbortSignal.any([live, stop.signal])
        const callId = `sky-direct-${randomUUID()}` as ToolExecution['callId']
        const parser = new SkydiveLineParser(original.image.width, original.image.height, completed)
        const anchors = this.controller.getSkydiveAnchors(sessionId, target, original.geometry)
        const stream = streamSkydivePlan({
          agent,
          callId,
          target,
          image: original.image,
          instruction: verifiedInstruction,
          signal: current,
          completed: [...completed],
          ...(anchors.length > 0 ? { anchors } : {}),
        })
        const scene: { changed: boolean; lastAction?: string; lastDiff?: unknown } = { changed: false }
        timing.round += 1
        reason = await consumePlan(stream, parser, stop, timing, async (stepInput) => {
          current.throwIfAborted()
          if (liveInstruction(agent, messageId) !== verifiedInstruction) return 'interrupted'
          const action = String(stepInput.action)
          const allowFocusChain = scene.changed
            && canChainNextStreamStep({ previousAction: scene.lastAction, nextAction: action, lastChangeDiff: scene.lastDiff })
          if ((scene.changed && !allowFocusChain) || completed.length >= MAX_BATCH_STEPS) return 'refresh'
          const passive = action === 'hover' || action === 'wait'
          if (action === 'type_text' && (typeof stepInput.text !== 'string' || stepInput.text.trim().length === 0)) {
            return 'unconfirmed'
          }
          const command = commandIdentity(stepInput, original.image)
          if (!passive && completed.some(step => repeats(step, command))) return 'unconfirmed'
          if (!frameState.latest || performance.now() - frameState.latest.at >= MAX_FRAME_AGE_MS) {
            frameState.latest = await observeFresh(current)
            if (!frameState.latest
              || !sameWindow(original.geometry, frameState.latest.geometry, true)
              || !sameFocusOwner(original.geometry, frameState.latest.geometry)) return 'unconfirmed'
            if (original.image.attachmentId !== frameState.latest.image.attachmentId) {
              scene.changed = true
              return 'refresh'
            }
          }
          const frame = frameState.latest
          if (performance.now() - frame.at >= MAX_FRAME_AGE_MS) return 'unconfirmed'
          frameState.latest = undefined
          attempted += 1
          const out = await this.controller.performControlActionWithScreenshot(
            agent,
            { ...stepInput, action, target, delivery_mode: 'foreground', return_screenshot: 'standard', mouseSpeed: 'instant' },
            current,
            callId,
            undefined,
            'stream',
          )
          current.throwIfAborted()
          if (out.receipt.redirected || out.receipt.escalated || out.receipt.dryRun || out.receipt.performed !== action) {
            return 'unconfirmed'
          }
          const postGeometry = out.receipt.captureGeometry ?? this.controller.getSessionGeometry(sessionId, target)
          if (postGeometry && (!sameWindow(original.geometry, postGeometry, true) || !sameFocusOwner(original.geometry, postGeometry))) {
            return 'unconfirmed'
          }
          if (out.screenshotRef && postGeometry) {
            frameState.latest = { image: out.screenshotRef, geometry: postGeometry, at: performance.now() }
          }
          if (passive) {
            completed.push(command)
            if (frameState.latest && frameState.latest.image.attachmentId !== original.image.attachmentId) {
              scene.changed = true
              scene.lastAction = action
              scene.lastDiff = out.receipt.postActionDiff ?? { changed: true, verificationSource: 'mad' }
              return 'refresh'
            }
            return undefined
          }
          const explicitDiff = out.receipt.postActionDiff
          if (explicitDiff?.changed === false) return 'no_change'
          const imageChanged = frameState.latest !== undefined && frameState.latest.image.attachmentId !== original.image.attachmentId
          const diffChanged = explicitDiff?.changed === true
          if (!imageChanged && !diffChanged) return 'no_change'
          completed.push(command)
          scene.changed = true
          scene.lastAction = action
          scene.lastDiff = diffChanged ? explicitDiff : { changed: true, verificationSource: 'mad' }
          return undefined
        })
        if (reason !== 'refresh' || !scene.changed) break
      }
    } catch (error: unknown) {
      if (!exitDirectTurn || (options.beginCoDrive !== undefined && !coDriveStarted)) throw error
      reason = live.aborted ? 'interrupted' : 'unconfirmed'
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
      return { handled: true, spokenSummary: summarizeDirectStreamActions(completed) }
    }
    if (reason === 'no_change') {
      return { handled: true, spokenSummary: '操作已送达，但画面暂未变化。', reason: 'no_change' }
    }
    return { handled: true, spokenSummary: '操作已尝试发送，请确认界面状态。', reason }
  }
}
