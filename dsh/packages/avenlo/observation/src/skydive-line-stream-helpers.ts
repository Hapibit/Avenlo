/**
 * Pure step identity, frame-matching, stream consumer, and summary helpers for `SkydiveLineStream`.
 */
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { pixelToNorm1000 } from './capture-geometry-utils.ts'
import type { SkydiveCommand, SkydiveLineParser } from './skydive-line-parser.ts'
import { ObservationError, type CaptureGeometry } from './types.ts'
import { isPlainObject, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'
export type Claim = {
  readonly messageId: string | undefined
  controller: AbortController
  phase: 'ready' | 'direct' | 'streaming' | 'drained' | 'blocked'
  softInterrupted: boolean
  running: boolean
}
type Voice = { currentSkydiveInstruction?(id: string, messageId: string): string | undefined }
export type Step = Extract<SkydiveCommand, { kind: 'action' }>['input']
export type Stop = 'end' | 'refresh' | 'no_change' | 'interrupted' | 'unconfirmed' | 'invalid' | 'timeout'
export type Snapshot = { image: ImageAttachmentRef; geometry: CaptureGeometry; at: number }
export type StreamTiming = { round: number; firstAckRound?: number; textAfterAck: boolean }
export type StepExecOutcome =
  | { readonly kind: 'stop'; readonly stop: Stop }
  | { readonly kind: 'focus_changed'; readonly latest: Snapshot; readonly diff: unknown }
  | { readonly kind: 'executed'; readonly latest: Snapshot | undefined; readonly diff: unknown }

export type LinePlanLoopOptions = {
  readonly agent: Agent
  readonly target: string
  readonly isScreenTarget: boolean
  readonly instruction: string
  readonly live: AbortSignal
  readonly initialLatest: Snapshot | undefined
  readonly completed: Step[]
  readonly timing: StreamTiming
  readonly recentContext?: string
  readonly requireSameFocusOnReprobe: boolean
  readonly nextCallId: () => ToolExecution['callId']
  readonly checkGuard: (signal: AbortSignal) => Stop | undefined
  readonly observeFresh: (signal: AbortSignal) => Promise<Snapshot | undefined>
  readonly executeStep: (params: {
    readonly input: Step
    readonly action: string
    readonly frame: Snapshot
    readonly original: Snapshot
    readonly callId: ToolExecution['callId']
    readonly signal: AbortSignal
    readonly beforeInput: () => void
  }) => Promise<StepExecOutcome>
  readonly verifyMutatingChange: (ctx: {
    readonly original: Snapshot
    readonly frame: Snapshot
    readonly latest: Snapshot | undefined
    readonly diff: unknown
  }) => boolean
  readonly onFirstLine?: () => void
  readonly onAttempt?: () => void
  readonly onBenignNoOp?: () => void
  readonly onConfirmedDiff?: (diff: unknown) => void
  readonly onClearDiff?: () => void
}

export type LinePlanLoopOutcome = {
  readonly reason: Stop
  readonly latest: Snapshot | undefined
  readonly attempted: number
  readonly haltedByGuardBeforeAttempt: boolean
}

export function liveInstruction(agent: Agent, messageId: string): string | undefined {
  const voice = agent.ctx.get('avenloVoicePresence') as Voice | undefined
  return voice?.currentSkydiveInstruction?.(agent.session.id, messageId)?.trim()
}

/** Record the dispatch in the planner's normalized space even when capture dimensions change. */
export function commandIdentity(input: Step, image: ImageAttachmentRef): Step {
  if (typeof input.x !== 'number' || typeof input.y !== 'number') return input
  return { ...input, x: pixelToNorm1000(input.x, image.width), y: pixelToNorm1000(input.y, image.height), coordinate_space: 'norm1000' }
}

export function repeats(step: Step, next: Step): boolean {
  const click = (s: Step) => s.action === 'click' || s.action === 'double_click'
  const hasFiniteCoords = (s: Step) =>
    typeof s.x === 'number' && Number.isFinite(s.x) && typeof s.y === 'number' && Number.isFinite(s.y)
  if (!click(step) || !click(next) || !hasFiniteCoords(step) || !hasFiniteCoords(next)) {
    return isDeepStrictEqual(step, next)
  }
  if (step.action !== next.action || (step.button ?? 'left') !== (next.button ?? 'left')) return false
  // One grid unit covers rounding a pixel back to norm1000 at a different resolution.
  return Math.abs(Number(step.x) - Number(next.x)) <= 1 && Math.abs(Number(step.y) - Number(next.y)) <= 1
}

export function sameWindow(a: CaptureGeometry, b: CaptureGeometry, isScreen = false): boolean {
  const sameRect = a.captureLeft === b.captureLeft && a.captureTop === b.captureTop
    && a.cropWidth === b.cropWidth && a.cropHeight === b.cropHeight
  if (isScreen) return sameRect
  return a.pid === b.pid && a.hwnd === b.hwnd && sameRect
}

export function sameFocusOwner(a: CaptureGeometry, b: CaptureGeometry): boolean {
  if (a.pid !== undefined && b.pid !== undefined && a.pid !== b.pid) return false
  if (a.hwnd !== undefined && b.hwnd !== undefined && a.hwnd !== b.hwnd) return false
  return true
}

export function matchesImageGeometry(image: ImageAttachmentRef, geometry: CaptureGeometry): boolean {
  return image.width > 0 && image.height > 0 && image.width === geometry.outputWidth && image.height === geometry.outputHeight
}

export function sanitizeStreamError(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''
    return `${error.name}${code}`
  }
  return typeof error
}

/** Only consume the policy-approved projection, never unpublished tool values. */
export function unpack(result: ToolExecutionResult) {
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
export async function consumePlan(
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

const ACTION_SUMMARY_LABEL: Readonly<Record<string, string>> = {
  click: '点击',
  double_click: '双击',
  right_click: '右键',
  type_text: '输入',
  press_key: '按键',
  hotkey: '快捷键',
  scroll: '滚动',
  drag: '拖拽',
}

export function summarizeDirectStreamActions(completed: readonly Step[]): string {
  if (completed.length > 1) {
    const kinds = [...new Set(completed.map(step => ACTION_SUMMARY_LABEL[String(step.action)] ?? String(step.action)))].join('、')
    return `已完成 ${String(completed.length)} 步桌面操作（${kinds}）。`
  }
  const first = completed[0]
  switch (first?.action) {
    case 'double_click': return '已双击打开目标。'
    case 'click': return '已点击目标。'
    case 'type_text': {
      const text = typeof first.text === 'string' ? first.text.trim().slice(0, 16) : ''
      return text.length > 0 ? `已输入「${text}」。` : '已输入内容。'
    }
    case 'press_key':
    case 'hotkey': return '已执行按键操作。'
    case 'scroll': return '已滚动页面。'
    case 'drag': return '已完成拖拽。'
    default: return '已完成操作。'
  }
}
