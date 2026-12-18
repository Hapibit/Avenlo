/**
 * Zero-LLM local voice reflex classifier and dispatcher for Skydive desktop control.
 * Short-circuits atomic directional keys ("上/下/左/右/回车/空格") and live play-control
 * meta commands ("停/快点/慢点/继续") directly against the authorized observation pulse service,
 * avoiding an extra model turn while preserving Tier-2 gates.
 * @module @deepseek-ai/dsh-avenlo-voice/src/skydive-reflex
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SkydiveInitialFramePayload } from './controller-helpers.js'

/** Classified zero-LLM local voice reflex command recognized during Skydive control. */
export type SkydiveVoiceReflex =
  | { readonly kind: 'key'; readonly key: string; readonly label: string }
  | { readonly kind: 'scroll'; readonly deltaY: number; readonly label: string }
  | { readonly kind: 'click_target'; readonly targetLabel: string; readonly button?: 'left' | 'right'; readonly doubleClick?: boolean; readonly label: string }
  | { readonly kind: 'play_control'; readonly action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop' }

/** Single-brain realtime multimodal action emitted directly by a live WebRTC video+audio provider. */
export interface SkydiveOmniFastAction {
  readonly action: 'click' | 'double_click' | 'right_click' | 'scroll' | 'annotate'
  readonly x?: number
  readonly y?: number
  readonly deltaY?: number
  readonly targetName?: string
  readonly annotationShape?: 'circle' | 'arrow' | 'box' | 'step_pin'
  readonly annotationNote?: string
  readonly annotationStep?: number
  readonly annotationAccent?: 'sky' | 'amber' | 'emerald' | 'rose'
  readonly fromX?: number
  readonly fromY?: number
}

/** Parsed autonomous continuous play intent extracted from a spoken Skydive delegation. */
export interface ContinuousPlayIntent {
  readonly goalText: string
  readonly gear: 'normal' | 'fast' | 'turbo'
}

interface DuckDirectActionResult {
  readonly handled: boolean
  readonly delegate?: boolean
  readonly performed?: string
  readonly snappedTo?: string
  readonly reason?: string
}

/** Result returned by `avenloDesktopPulse.dispatchSkydiveDirectStream`. */
export interface SkydiveDirectStreamResult {
  readonly handled: boolean
  readonly spokenSummary?: string
  readonly spokenAck?: string
  readonly performed?: string
  readonly reason?: string
}

interface DuckSkydivePulse {
  dispatchSkydiveDirectStream?(
    sessionId: string,
    request: {
      readonly utterance: string
      readonly messageId: string
      readonly initialFrame?: SkydiveInitialFramePayload
    },
    signal?: AbortSignal,
  ): Promise<SkydiveDirectStreamResult>
  dispatchSkydiveReflexKey?(
    sessionId: string,
    request: {
      readonly kind: 'key' | 'hotkey' | 'scroll'
      readonly key?: string
      readonly keys?: readonly string[]
      readonly deltaY?: number
    },
  ): Promise<{ readonly handled: boolean; readonly fastKeyboard?: boolean; readonly reason?: string }>
  dispatchSkydiveReflexTarget?(
    sessionId: string,
    request: {
      readonly kind: 'click_target'
      readonly targetLabel: string
      readonly button?: 'left' | 'right'
      readonly doubleClick?: boolean
    },
  ): Promise<DuckDirectActionResult>
  dispatchSkydiveOmniAction?(
    sessionId: string,
    request: SkydiveOmniFastAction,
  ): Promise<DuckDirectActionResult>
  handleSkydivePlayControl?(
    sessionId: string,
    action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop',
  ): { readonly handled: boolean; readonly phase: string; readonly gear: string; readonly spokenAck?: string }
  startSkydiveContinuousPlay?(sessionId: string, goalText: string, gear?: 'normal' | 'fast' | 'turbo'): void
  isSkydiveTerseSpeechActive?(sessionId: string): boolean
  prewarmSkydivePerception?(sessionId: string): void
  releaseSkydiveLease?(sessionId: string): void
}

const MAX_REFLEX_CHARS = 18
const MAX_CLICK_REFLEX_CHARS = 24
const MAX_FAST_ACTION_CANDIDATE_CHARS = 36
const MULTI_CLAUSE_RE = /(?:然后|接着|之后|并且|顺便|输入|打字|搜索|打开|新建|切换|关闭并|发送并|，|,|；|;)/u
const SPATIAL_VISUAL_HINT_RE = /(?:左上|右上|左下|右下|左边|右边|左侧|右侧|上面|下面|中间|旁边|图标|头像|那个|这个|那里|这里|红色|蓝色|绿色|黄色|黑色|白色)/u
const QUOTE_STRIP_RE = /^[\s"'`“”‘’「」『』【】]+|[\s"'`“”‘’「」『』【】]+$/gu
const DOUBLE_CLICK_RE = /^(?:(?:帮我|请)?(?:双击|连点两下)\s*|double\s+click(?:\s+on)?\s+)(.+)$/iu
const RIGHT_CLICK_RE = /^(?:(?:帮我|请)?右键(?:点击|点一下|点)?\s*|right\s+click(?:\s+on)?\s+)(.+)$/iu
const LEFT_CLICK_RE = /^(?:(?:帮我|请)?(?:点击|点一下|点开|按一下)\s*|click(?:\s+on)?\s+)(.+)$/iu
const SINGLE_STEP_VISUAL_RE = /(?:点击|点一下|点开|双击|右键|滚|翻页|圈|标一下|指一下|在哪|怎么点|教我|位置|图标|按钮|click|scroll|point|circle|highlight|where)/iu
const TRAILING_PUNCT_RE = /[\s。！？.!?,，、;；:：…~～]+$/gu
const LEADING_PUNCT_RE = /^[\s。！？.!?,，、;；:：…~～]+/gu

const KEY_REFLEX_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^(?:上|往上|向上|往上滑|往上面|上滑|up|go\s+up|swipe\s+up)$/iu, 'ArrowUp', '上'],
  [/^(?:下|往下|向下|往下滑|往下面|下滑|down|go\s+down|swipe\s+down)$/iu, 'ArrowDown', '下'],
  [/^(?:左|往左|向左|往左滑|往左边|左滑|left|go\s+left|swipe\s+left)$/iu, 'ArrowLeft', '左'],
  [/^(?:右|往右|向右|往右滑|往右边|右滑|right|go\s+right|swipe\s+right)$/iu, 'ArrowRight', '右'],
  [/^(?:下一页|往下翻页|翻页|下翻页|page\s*down|next\s+page)$/iu, 'PageDown', '下一页'],
  [/^(?:上一页|往上翻页|上翻页|page\s*up|prev(?:ious)?\s+page)$/iu, 'PageUp', '上一页'],
  [/^(?:回顶部|回到顶部|最上面|顶部|scroll\s+to\s+top)$/iu, 'Home', '顶部'],
  [/^(?:到底部|拉到底|最下面|底部|scroll\s+to\s+bottom)$/iu, 'End', '底部'],
  [/^(?:按\s*esc|取消弹窗|关闭弹窗|escape|esc)$/iu, 'Escape', 'Esc'],
  [/^(?:回车|确认键|按回车|enter|return)$/iu, 'Enter', '回车'],
  [/^(?:空格|空格键|按空格|space)$/iu, 'Space', '空格'],
]

const SCROLL_REFLEX_RULES: ReadonlyArray<readonly [RegExp, number, string]> = [
  [/^(?:往下滚|向下滚|往下滚动|向下滚动|往下滑一点|scroll\s+down)$/iu, -4, '向下滚动'],
  [/^(?:往上滚|向上滚|往上滚动|向上滚动|往上滑一点|scroll\s+up)$/iu, 4, '向上滚动'],
]

const TAKE_OVER = '(?:我(?:先|自己)?来|让我来)(?:玩(?:两步|一下|几步)?)?'
const PAUSE_REFLEX_RE = new RegExp(
  `^(?:(?:(?:先)?停(?:下|一下)?|暂停|等一下|等等)(?:[\\s,，、]*${TAKE_OVER})?|${TAKE_OVER}|stop|pause|hold\\s+on|wait)$`, 'iu',
)
const FASTER_REFLEX_RE = /^(?:快点|快一点|再快点|快些|加速|提速|开快点|go\s+faster|faster|speed\s+up)$/iu
const SLOWER_REFLEX_RE = /^(?:慢点|慢一点|放慢|减速|slower|slow\s+down)$/iu
const RESUME_REFLEX_RE = /^(?:继续|你来|继续玩|你来玩|接着玩|交给你|continue|resume|keep\s+going|take\s+over)$/iu
const STOP_PLAY_REFLEX_RE = /^(?:别玩了|不玩了|结束游戏|别动|不要继续|停止(?:自动)?(?:操作|控制|控屏|执行)?|退出自动|stop\s+playing)$/iu

const PLAY_ZH = /帮我玩|你来玩|自己玩|自动玩|一直玩|玩这个|玩一[会局把]|玩\s*2048|玩小游戏|去玩|开始玩|通关|合[成到]\s*\d+/u
const PLAY_EN = /\b(?:play\s+(?:2048|this|the\s+game)|take\s+over\s+(?:and\s+)?play)\b/iu
const DISCUSS_OR_DECLINE_ZH = /不要|不用|不再|不想|别|停止|暂停|我自己玩|如何|怎么|为什么|介绍|讲解|解释|[?？]|(?:吗|呢)[。！!]*$/u
const DISCUSS_OR_DECLINE_EN = /\b(?:do\s+not|don['’]t|stop|pause|explain|how|why)\b/iu
const TURBO_HINT_RE = /(?:极速|最快|飞快|全力|turbo|fastest|as\s+fast\s+as)/iu

const MILESTONE_OR_QUESTION_RE = /(?:完成|结束|失败|错误|无法|权限|授权|确认|暂停|卡住|游戏结束|达成|目标|256|512|1024|2048|game\s*over|done|failed|confirm|[?？])/iu

function normalizeReflexInput(raw: string): string {
  return raw.trim().replace(LEADING_PUNCT_RE, '').replace(TRAILING_PUNCT_RE, '').trim()
}

function readSkydivePulse(hostCtx: Context | undefined): DuckSkydivePulse | undefined {
  return hostCtx?.get('avenloDesktopPulse') as DuckSkydivePulse | undefined
}

function logReflexFailure(hostCtx: Context | undefined, scope: string, error: unknown): void {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? `:${error.code}`
    : ''
  const summary = error instanceof Error ? `${error.name}${code}` : typeof error
  hostCtx?.logger.debug('[avenlo-voice] %s failed (%s)', scope, summary)
}

/**
 * Strictly classify a short atomic spoken command into a zero-LLM Skydive reflex action,
 * or return `undefined` for multi-clause / conversational instructions so they route to the LLM.
 * @param rawText - Recognized voice utterance.
 * @returns Matched {@link SkydiveVoiceReflex} or `undefined`.
 */
export function classifySkydiveVoiceReflex(rawText: string): SkydiveVoiceReflex | undefined {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || normalized.length > MAX_CLICK_REFLEX_CHARS) return undefined
  if (normalized.length <= MAX_REFLEX_CHARS) {
    for (const [pattern, key, label] of KEY_REFLEX_RULES) {
      if (pattern.test(normalized)) return { kind: 'key', key, label }
    }
    for (const [pattern, deltaY, label] of SCROLL_REFLEX_RULES) {
      if (pattern.test(normalized)) return { kind: 'scroll', deltaY, label }
    }
    if (PAUSE_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'pause' }
    if (FASTER_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'faster' }
    if (SLOWER_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'slower' }
    if (RESUME_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'resume' }
    if (STOP_PLAY_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'stop' }
  }
  if (MULTI_CLAUSE_RE.test(normalized) || SPATIAL_VISUAL_HINT_RE.test(normalized)) return undefined
  const parseClick = (re: RegExp, button: 'left' | 'right', doubleClick: boolean): SkydiveVoiceReflex | undefined => {
    const match = re.exec(normalized)
    const rawTarget = match?.[1]?.replace(QUOTE_STRIP_RE, '').trim() ?? ''
    if (rawTarget.length === 0 || rawTarget.length > 16) return undefined
    return {
      kind: 'click_target',
      targetLabel: rawTarget,
      ...(button === 'right' ? { button } : {}),
      ...(doubleClick ? { doubleClick: true } : {}),
      label: rawTarget,
    }
  }
  return parseClick(DOUBLE_CLICK_RE, 'left', true)
    ?? parseClick(RIGHT_CLICK_RE, 'right', false)
    ?? parseClick(LEFT_CLICK_RE, 'left', false)
}

/** Return `true` when an utterance is a short single-step visual or coach-annotation candidate for Omni fast action. */
export function isSingleStepOmniFastActionCandidate(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || normalized.length > MAX_FAST_ACTION_CANDIDATE_CHARS) return false
  if (MULTI_CLAUSE_RE.test(normalized)) return false
  return SINGLE_STEP_VISUAL_RE.test(normalized)
}

/** Return `true` when the host observation pulse exposes single-brain Omni fast-action execution. */
export function hasSkydiveDirectPulse(hostCtx: Context | undefined): boolean {
  return typeof readSkydivePulse(hostCtx)?.dispatchSkydiveOmniAction === 'function'
}

/** Return `true` when the host observation pulse exposes direct single-brain Skydive stream dispatch. */
export function hasSkydiveDirectStream(hostCtx: Context | undefined): boolean {
  return typeof readSkydivePulse(hostCtx)?.dispatchSkydiveDirectStream === 'function'
}

/** Allocate a branded `MessageId` for binding a verified Skydive utterance to direct-stream execution. */
export function createSkydiveDirectMessageId(): MessageId {
  return brandString<MessageId>(randomUUID())
}

/** Per-utterance cache overlapping Skydive screen capture with user speech and VAD tail. */
export class SkydiveFramePrefetchCache {
  private entry: {
    readonly itemId: string | undefined
    readonly startedAt: number
    readonly promise: Promise<SkydiveInitialFramePayload | undefined>
  } | undefined

  /** Start and cache a non-blocking initial-frame capture for the active utterance. */
  prefetch(
    itemId: string | undefined,
    start: () => Promise<SkydiveInitialFramePayload | undefined> | undefined,
    refreshIfStaleMs?: number,
  ): void {
    const now = Date.now()
    if (
      this.entry !== undefined
      && this.entry.itemId === itemId
      && refreshIfStaleMs !== undefined
      && now - this.entry.startedAt < refreshIfStaleMs
    ) {
      return
    }
    const promise = start()
    if (promise === undefined) return
    this.entry = { itemId, startedAt: now, promise }
  }

  /** Consume the cached frame promise matching `itemId` (or an anonymous prefetch) without double capture. */
  take(itemId: string): Promise<SkydiveInitialFramePayload | undefined> | undefined {
    const current = this.entry
    if (current === undefined) return undefined
    if (current.itemId !== undefined && current.itemId !== itemId) return undefined
    this.entry = undefined
    return current.promise
  }

  /** Drop any cached prefetch on barge-in, mute, invalidation, or call teardown. */
  clear(): void {
    this.entry = undefined
  }
}

/**
 * Attempt single-brain direct-stream Skydive execution for a verified final ASR utterance.
 * Only falls back to outer Agent delegation when the pulse explicitly returns `{ handled: false }` or is absent.
 */
export async function executeSkydiveDirectStream(
  hostCtx: Context | undefined,
  sessionId: string,
  request: {
    readonly utterance: string
    readonly messageId: string
    readonly initialFrame?: SkydiveInitialFramePayload
  },
  signal?: AbortSignal,
): Promise<
  | { readonly outcome: 'handled'; readonly spokenAck?: string }
  | { readonly outcome: 'fallback' }
  | { readonly outcome: 'error'; readonly error: unknown }
> {
  const pulse = readSkydivePulse(hostCtx)
  if (typeof pulse?.dispatchSkydiveDirectStream !== 'function') return { outcome: 'fallback' }
  try {
    const result = await pulse.dispatchSkydiveDirectStream(sessionId, request, signal)
    if (!result.handled) return { outcome: 'fallback' }
    const rawAck = typeof result.spokenSummary === 'string' && result.spokenSummary.trim().length > 0
      ? result.spokenSummary
      : result.spokenAck
    const ack = typeof rawAck === 'string' && rawAck.trim().length > 0
      ? rawAck.trim()
      : undefined
    return ack === undefined ? { outcome: 'handled' } : { outcome: 'handled', spokenAck: ack }
  } catch (error) {
    return { outcome: 'error', error }
  }
}

/** Pre-warm the Win32 control worker, live vision stream, and Turn-1 UIA cache as soon as user speech starts. */
export function prewarmSkydivePerceptionForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readSkydivePulse(hostCtx)?.prewarmSkydivePerception?.(sessionId)
}

/** Release any pre-armed Skydive CoDrive lease and prepared capability immediately when a voice call ends. */
export function releaseSkydiveLeaseForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readSkydivePulse(hostCtx)?.releaseSkydiveLease?.(sessionId)
}

const DELEGABLE_FAST_PATH_REASONS: ReadonlySet<string> = new Set([
  'requires_control_review', 'no_control_consent', 'capability_missing', 'capability_expired',
  'lease_not_armed', 'lease_revoked', 'stale_target', 'stale_perception', 'stale_security',
  'exe_mismatch', 'r2_requires_transactional', 'control_generation_changed', 'session_generation_changed',
  'unsupported_fast_action', 'unsupported_platform',
])

/**
 * Detect whether a spoken Skydive instruction requests sustained autonomous play (e.g. "帮我玩 2048 到 512").
 * @param rawText - Complete user delegation text.
 * @returns Parsed {@link ContinuousPlayIntent} or `undefined`.
 */
export function detectContinuousPlayIntent(rawText: string): ContinuousPlayIntent | undefined {
  const trimmed = rawText.trim()
  if (!PLAY_ZH.test(trimmed) && !PLAY_EN.test(trimmed)) return undefined
  if (DISCUSS_OR_DECLINE_ZH.test(trimmed) || DISCUSS_OR_DECLINE_EN.test(trimmed)) return undefined
  const gear = TURBO_HINT_RE.test(trimmed) ? 'turbo' : 'fast'
  return { goalText: trimmed, gear }
}

function formatReflexDenialAck(reason: string | undefined, kind: 'click' | 'key' | 'omni'): string {
  const noun = kind === 'click' ? '点击' : kind === 'key' ? '按键' : '执行操作'
  switch (reason) {
    case 'read_only': return `当前处于只读或预演模式，没有${noun}。`
    case 'control_stopped': return `电脑控制已暂停，没有${noun}。`
    case 'control_busy': return `上一步还在执行，没有追加${kind === 'omni' ? '操作' : noun}。`
    case 'blocked_command_surface': return '当前窗口不允许快捷操作。'
    case 'password_blocked': return kind === 'key' ? '当前焦点在密码输入框，已阻止键盘操作。' : '当前焦点在密码输入框，已阻止快捷操作。'
    case 'driver_unavailable': return kind === 'key' ? '当前无法使用键盘控制。' : '无法确认操作结果，不会重试。'
    default: return '无法确认操作结果，不会重试。'
  }
}

/**
 * Execute an already classified reflex once. An uncertain result must never retry via the model.
 * @param hostCtx - Host Cordis context exposing `avenloDesktopPulse`.
 * @param sessionId - Active voice session identifier.
 * @param reflex - Command from the final transcript.
 * @returns Delegate only when the driver explicitly confirms no input was sent.
 */
export async function executeSkydiveVoiceReflex(
  hostCtx: Context | undefined,
  sessionId: string,
  reflex: SkydiveVoiceReflex,
): Promise<{ delegate: true } | { delegate: false; spokenAck?: string }> {
  const local = (spokenAck?: string) => ({ delegate: false as const, spokenAck })
  const uncertain = '无法确认操作结果，不会重试。'
  try {
    const pulse = readSkydivePulse(hostCtx)
    if (reflex.kind === 'play_control') {
      const result = pulse?.handleSkydivePlayControl?.(sessionId, reflex.action)
      return local(result?.spokenAck ?? (result?.handled ? undefined : '当前没有可控制的自动任务。'))
    }
    if (reflex.kind === 'click_target') {
      const result = await pulse?.dispatchSkydiveReflexTarget?.(sessionId, {
        kind: 'click_target',
        targetLabel: reflex.targetLabel,
        ...(reflex.button ? { button: reflex.button } : {}),
        ...(reflex.doubleClick ? { doubleClick: true } : {}),
      })
      if (!result || result.delegate === true) return { delegate: true }
      if (result.handled) return local()
      return local(formatReflexDenialAck(result.reason, 'click'))
    }
    if (pulse?.dispatchSkydiveReflexKey === undefined) return { delegate: true }
    const result = await pulse.dispatchSkydiveReflexKey(sessionId, reflex)
    if (result.handled) return local()
    if (result.reason !== undefined && DELEGABLE_FAST_PATH_REASONS.has(result.reason)) return { delegate: true }
    return local(formatReflexDenialAck(result.reason, 'key'))
  } catch (error: unknown) {
    logReflexFailure(hostCtx, 'skydive-reflex dispatch', error)
    return local(uncertain)
  }
}

/**
 * Execute one single-brain realtime Omni fast action (`click | double_click | right_click | scroll | annotate`)
 * against the authorized observation pulse. Delegates only when explicitly confirmed that no OS input was sent.
 */
export async function executeSkydiveOmniFastAction(
  hostCtx: Context | undefined,
  sessionId: string,
  action: SkydiveOmniFastAction,
): Promise<
  | { readonly delegate: true; readonly toolOutput: string }
  | { readonly delegate: false; readonly toolOutput: string; readonly spokenAck?: string }
> {
  const uncertain = '无法确认操作结果，不会重试。'
  try {
    const pulse = readSkydivePulse(hostCtx)
    const result = await pulse?.dispatchSkydiveOmniAction?.(sessionId, action)
    if (!result || result.delegate === true) {
      return {
        delegate: true,
        toolOutput: JSON.stringify({ status: 'delegated', reason: result?.reason ?? 'requires_full_planner' }),
      }
    }
    if (result.handled) {
      return {
        delegate: false,
        toolOutput: JSON.stringify({
          status: 'executed',
          performed: result.performed ?? action.action,
          ...(result.snappedTo ? { snapped_to: result.snappedTo } : {}),
        }),
      }
    }
    return {
      delegate: false,
      toolOutput: JSON.stringify({ status: 'stopped', reason: result.reason ?? 'unconfirmed_input' }),
      spokenAck: formatReflexDenialAck(result.reason, 'omni'),
    }
  } catch (error: unknown) {
    logReflexFailure(hostCtx, 'skydive-omni dispatch', error)
    return {
      delegate: false,
      toolOutput: JSON.stringify({ status: 'stopped', reason: 'unconfirmed_input' }),
      spokenAck: uncertain,
    }
  }
}

/**
 * Arm the Host's Skydive continuous play driver when the user delegates an autonomous game/play task.
 * @param hostCtx - Host Cordis context exposing `avenloDesktopPulse`.
 * @param sessionId - Active voice session identifier.
 * @param rawText - Complete user request text.
 */
export function armSkydiveContinuousPlayIfRequested(
  hostCtx: Context | undefined,
  sessionId: string,
  rawText: string,
): void {
  const intent = detectContinuousPlayIntent(rawText)
  if (intent === undefined) return
  const pulse = readSkydivePulse(hostCtx)
  pulse?.startSkydiveContinuousPlay?.(sessionId, intent.goalText, intent.gear)
}

/**
 * Check whether terse milestone-only speech is currently active for a rapid Skydive autonomous loop.
 * @param hostCtx - Host Cordis context exposing `avenloDesktopPulse`.
 * @param sessionId - Active voice session identifier.
 * @returns `true` when routine intermediate turn summaries should route silently to commentary.
 */
export function isSkydiveTerseSpeechActive(hostCtx: Context | undefined, sessionId: string): boolean {
  const pulse = readSkydivePulse(hostCtx)
  return pulse?.isSkydiveTerseSpeechActive?.(sessionId) === true
}

/**
 * Determine whether a distilled assistant turn summary represents a milestone, completion, error,
 * confirmation request, or question that MUST be spoken aloud even in terse autonomous mode.
 * @param text - Distilled assistant summary text.
 * @returns `true` when the message should be spoken aloud.
 */
export function isMilestoneOrQuestionSpeech(text: string): boolean {
  return MILESTONE_OR_QUESTION_RE.test(text)
}
