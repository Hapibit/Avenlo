/**
 * Zero-LLM local voice reflex classifier and dispatcher for Skydive desktop control.
 * Short-circuits safe directional/navigation keys ("上/下/左/右/翻页/顶部/底部/Esc") and live play-control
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
export type SkydiveOmniFastAction =
  | {
    readonly action: 'click' | 'double_click' | 'right_click'
    readonly x: number
    readonly y: number
    readonly targetName?: string
  }
  | {
    readonly action: 'scroll'
    readonly deltaY: number
  }
  | {
    readonly action: 'annotate'
    readonly x: number
    readonly y: number
    readonly annotationShape?: 'circle' | 'arrow' | 'box' | 'step_pin'
    readonly annotationNote?: string
    readonly annotationStep?: number
    readonly annotationAccent?: 'sky' | 'amber' | 'emerald' | 'rose'
    readonly fromX?: number
    readonly fromY?: number
  }
  | {
    readonly action: 'press_key'
    readonly key: string
  }
  | {
    readonly action: 'hotkey'
    readonly keys: readonly string[]
  }
  | {
    readonly action: 'drag'
    readonly x: number
    readonly y: number
    readonly toX: number
    readonly toY: number
  }
  | {
    readonly action: 'wait'
    readonly waitMs?: number
  }
  | {
    readonly action: 'type_text'
    readonly text: string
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
  readonly inputDelivered?: boolean
  readonly observeOnly?: boolean
  readonly observedCursor?: { readonly x: number; readonly y: number }
  readonly uiChanged?: boolean
  readonly verificationSource?: string
  readonly activeWindow?: string
  readonly focusChanged?: boolean
}

/** Result returned by `avenloDesktopPulse.dispatchSkydiveDirectStream`. */
export interface SkydiveDirectStreamResult {
  readonly handled: boolean
  readonly spokenSummary?: string
  readonly spokenAck?: string
  readonly performed?: string
  readonly reason?: string
  readonly verifiedChange?: boolean
}

interface DuckSkydivePulse {
  dispatchSkydiveDirectStream?(
    sessionId: string,
    request: {
      readonly utterance: string
      readonly messageId: string
      readonly initialFrame?: SkydiveInitialFramePayload
      readonly recentContext?: string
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
    options?: { readonly awaitObservation?: boolean; readonly observationTimeoutMs?: number },
  ): Promise<DuckDirectActionResult>
  speculateSkydiveTarget?(
    sessionId: string,
    request: {
      readonly utteranceId: string
      readonly targetLabel: string
      readonly button?: 'left' | 'right'
      readonly doubleClick?: boolean
    },
  ): Promise<{ readonly armed: boolean; readonly deduplicated?: boolean; readonly label?: string }>
  clearSkydiveSpeculation?(sessionId: string): void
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
const MULTI_CLAUSE_RE = /(?:然后|接着|之后|并且|顺便|输入|打字|关闭并|发送并|，|,|；|;)/u
const UNCONDITIONAL_NEGATION_RE = new RegExp(
  '(?:不要|不用|先别|千万别|可别|算了|不是让你|没让你)|'
  + '\\b(?:do\\s+not|don[\'’]t|never|stop\\s+(?:click|press|typ|scroll|delet|send|open|clos|select|choos|'
  + 'check|uncheck|expand|collaps|fill|submit|run|debug|build|renam|switch|focus|copy|past|sav|undo|redo)[a-z]*)\\b',
  'iu',
)
const CLAUSE_SPLIT_RE = new RegExp(
  '[，,。！？!?;；、]+|(?<=(?:一下|好了|完了|了|啊|呀|呢|吧|哦|哈|嗯|呃))(?=别)|(?=(?:但是|不过|可是|然而|而且|然后|千万|还是))',
  'u',
)
const CLAUSE_PROHIBITIVE_BIE_RE = new RegExp(
  '^\\s*(?:(?:你|你们|请|麻烦|先|还是|那就|就|那|可|一定|最好|暂时|暂且|给我|帮我|替我)\\s*){0,3}'
  + '别\\s*(?:(?:再|先|老|总是|一直|去|瞎|乱|随便|马上|突然|给我|帮我|替我|给它|把它|'
  + '把[^\\s，,。！？!?;；]{1,12}|在[^\\s，,。！？!?;；]{1,12}(?:里面|里|中|上)|'
  + '对着[^\\s，,。！？!?;；]{1,12}|往[^\\s，,。！？!?;；]{1,8})\\s*){0,3}'
  + '(?:点|单击|双击|右键|按|敲|滚|滑|翻页|拖|输入|打字|动|操作|圈|标|指|'
  + '打开|关闭|关掉|搜|查|找|发|复制|拷贝|粘贴|保存|切换|切到|确认|确定|回车|换行|空格|退格|'
  + '删(?:除)?|清空|选(?:中|择|一下|第)?|勾选|取消勾选|全选|撤回|撤销|重做|'
  + '展开|收起|折叠|填写|填入|写入|提交|运行|调试|编译|重命名|跳转|置顶|聚焦|'
  + '放大|缩小|进入|退出|播放|暂停|继续|最小化|最大化|刷新|返回|前进|新建)',
  'iu',
)

function hasNegatedDesktopAction(normalized: string): boolean {
  if (UNCONDITIONAL_NEGATION_RE.test(normalized)) return true
  if (!normalized.includes('别')) return false
  return normalized.split(CLAUSE_SPLIT_RE).some(clause => CLAUSE_PROHIBITIVE_BIE_RE.test(clause))
}
const SPATIAL_VISUAL_HINT_RE = /(?:左上|右上|左下|右下|左边|右边|左侧|右侧|上面|下面|中间|旁边|图标|头像|那个|这个|那里|这里|红色|蓝色|绿色|黄色|黑色|白色)/u
const QUOTE_STRIP_RE = /^[\s"'`“”‘’「」『』【】]+|[\s"'`“”‘’「」『』【】]+$/gu
const DOUBLE_CLICK_RE = /^(?:(?:帮我|请)?(?:双击|连点两下)\s*|double\s+click(?:\s+on)?\s+)(.+)$/iu
const RIGHT_CLICK_RE = /^(?:(?:帮我|请)?右键(?:点击|点一下|点)?\s*|right\s+click(?:\s+on)?\s+)(.+)$/iu
const LEFT_CLICK_RE = /^(?:(?:帮我|请)?(?:点击|点一下|点开|按一下)\s*|click(?:\s+on)?\s+)(.+)$/iu
const OMNI_MULTI_CLAUSE_RE = /(?:然后|接着|之后|并且|顺便|关闭并|发送并|；|;)/u
const SINGLE_STEP_VISUAL_RE = new RegExp(
  '(?:点击|点一下|点开|双击|右键|滚|翻页|圈|标一下|指一下|在哪|怎么点|教我|位置|图标|按钮|'
  + '选择|选一下|选第|勾选|取消勾选|展开|收起|折叠|填写|填入|写入|提交|运行|调试|编译|重命名|跳转|切到|置顶|聚焦|'
  + '输入|打字|按|回车|换行|空格|退格|删除|保存|复制|粘贴|全选|撤回|撤销|重做|关闭标签|切换标签)|'
  + '\\b(?:ctrl|alt|shift|tab|esc|click|scroll|type|press|hotkey|point|circle|highlight|where|choose|check|uncheck|expand|collapse|fill|submit|run|debug|build|rename|switch|focus)\\b',
  'iu',
)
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
export function classifySkydiveVoiceReflex(
  rawText: string,
  options?: { readonly allowNamedClick?: boolean },
): SkydiveVoiceReflex | undefined {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || normalized.length > MAX_CLICK_REFLEX_CHARS) return undefined
  if (normalized.length <= MAX_REFLEX_CHARS) {
    if (PAUSE_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'pause' }
    if (FASTER_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'faster' }
    if (SLOWER_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'slower' }
    if (RESUME_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'resume' }
    if (STOP_PLAY_REFLEX_RE.test(normalized)) return { kind: 'play_control', action: 'stop' }
    if (!hasNegatedDesktopAction(normalized)) {
      for (const [pattern, key, label] of KEY_REFLEX_RULES) {
        if (pattern.test(normalized)) return { kind: 'key', key, label }
      }
      for (const [pattern, deltaY, label] of SCROLL_REFLEX_RULES) {
        if (pattern.test(normalized)) return { kind: 'scroll', deltaY, label }
      }
    }
  }
  if (
    options?.allowNamedClick === false
    || MULTI_CLAUSE_RE.test(normalized)
    || SPATIAL_VISUAL_HINT_RE.test(normalized)
    || hasNegatedDesktopAction(normalized)
  ) {
    return undefined
  }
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

/** Parsed streaming partial-ASR speculative pre-hover signal (`'abort'` clears active preview immediately). */
export type SkydiveSpeculativeExtraction =
  | {
    readonly kind: 'target'
    readonly targetLabel: string
    readonly button: 'left' | 'right'
    readonly doubleClick: boolean
  }
  | { readonly kind: 'abort' }

const SPECULATIVE_REPAIR_OR_ABORT_RE = new RegExp(
  '(?:不对|算了|不是|等等|等一下|等会|慢着|取消刚才|撤回刚才|'
  + '\\b(?:wait(?:\\s+no)?|no\\s+wait|hold\\s+on|never\\s*mind|cancel\\s+that|scratch\\s+that)\\b)',
  'iu',
)
const SPECULATIVE_POLITE_PREFIX_ZH_RE = /^(?:(?:麻烦|能不能|可以|帮我|给我|替我|请|先)\s*)+/iu
const SPECULATIVE_POLITE_PREFIX_EN_RE = /^(?:(?:please|can\s+you|could\s+you|help\s+me(?:\s+to)?)\s+)+/iu
const SPECULATIVE_LOCATION_PREFIX_RE = /^(?:桌面上的|窗口上的|窗口里的|界面上的|页面上的)\s*/iu
const SPECULATIVE_RISKY_STEM_RE = /(?:密码|口令|密钥|删除|卸载|格式化|支付|付款|转账|清空回收站|\b(?:password|passcode|passwd|pin|delete|uninstall|format|pay)\b)/iu
const SPECULATIVE_BARE_EN_STOP_RE = /^(?:the|a|an|on|to|at|in|it|this|that)$/iu
const SPECULATIVE_STEM_SUFFIX_RE = /(?:按钮|图标|菜单|标签|选项|链接|按键|窗口|卡片|框|栏|\s+button|\s+icon|\s+tab|\s+menu|\s+box|\s+field|\s+input|\s+bar)$/iu
const SPEC_DOUBLE_CLICK_RE = /^(?:(?:双击(?:打开)?|连点两下)\s*|double[-\s]+click(?:\s+(?:to\s+open|on))?(?:\s+(?:the|a|an))?\s+)(.+)$/iu
const SPEC_RIGHT_CLICK_RE = /^(?:右键(?:点击|点一下|点开|打开|点)?\s*|right[-\s]+click(?:\s+(?:to\s+open|on))?(?:\s+(?:the|a|an))?\s+)(.+)$/iu
const SPEC_LEFT_CLICK_RE = /^(?:(?:点击|点一下|点开|单击|按一下)\s*|click(?:\s+on)?(?:\s+(?:the|a|an))?\s+)(.+)$/iu
const HAN_CHAR_RE = /\p{Script=Han}/u

/**
 * Pure rule-based streaming partial-ASR target extractor for read-only Ghost Spotlight pre-hover.
 * Evaluates self-repair/negation markers at highest precedence so mid-sentence retractions abort immediately.
 */
export function extractSpeculativeClickTarget(rawPartialText: string): SkydiveSpeculativeExtraction | undefined {
  const normalized = normalizeReflexInput(rawPartialText)
  if (normalized.length === 0 || normalized.length > MAX_FAST_ACTION_CANDIDATE_CHARS) return undefined
  if (hasNegatedDesktopAction(normalized) || SPECULATIVE_REPAIR_OR_ABORT_RE.test(normalized)) {
    return { kind: 'abort' }
  }
  if (ANNOTATE_ONLY_QUESTION_RE.test(normalized) || /[?？]/u.test(normalized) || MULTI_CLAUSE_RE.test(normalized)) {
    return undefined
  }
  const stripped = normalized
    .replace(SPECULATIVE_POLITE_PREFIX_ZH_RE, '')
    .replace(SPECULATIVE_POLITE_PREFIX_EN_RE, '')
    .trim()
  if (stripped.length === 0) return undefined
  const parseCandidate = (
    re: RegExp,
    button: 'left' | 'right',
    doubleClick: boolean,
  ): SkydiveSpeculativeExtraction | undefined => {
    const match = re.exec(stripped)
    const rawRemainder = match?.[1]?.replace(QUOTE_STRIP_RE, '').trim() ?? ''
    if (rawRemainder.length === 0 || rawRemainder.length > 20) return undefined
    if (SPATIAL_VISUAL_HINT_RE.test(rawRemainder) || SPECULATIVE_RISKY_STEM_RE.test(rawRemainder)) return undefined
    const targetLabel = rawRemainder.replace(SPECULATIVE_LOCATION_PREFIX_RE, '').replace(QUOTE_STRIP_RE, '').trim()
    if (targetLabel.length === 0 || SPECULATIVE_BARE_EN_STOP_RE.test(targetLabel)) return undefined
    const stemCandidate = targetLabel.replace(SPECULATIVE_STEM_SUFFIX_RE, '').trim()
    const effectiveStem = stemCandidate.length > 0 ? stemCandidate : targetLabel
    const minCodepoints = HAN_CHAR_RE.test(effectiveStem) ? 2 : 3
    if (Array.from(effectiveStem).length < minCodepoints || SPECULATIVE_BARE_EN_STOP_RE.test(effectiveStem)) {
      return undefined
    }
    return { kind: 'target', targetLabel, button, doubleClick }
  }
  return parseCandidate(SPEC_DOUBLE_CLICK_RE, 'left', true)
    ?? parseCandidate(SPEC_RIGHT_CLICK_RE, 'right', false)
    ?? parseCandidate(SPEC_LEFT_CLICK_RE, 'left', false)
}

const ANNOTATE_ONLY_QUESTION_RE = new RegExp(
  '(?:在哪(?:里|儿)?|怎么点|怎么按|教我|指一下|标一下|圈一下|位置在哪|哪个按钮|哪个图标|'
  + '\\b(?:where\\s+is|show\\s+me\\s+where|point\\s+to|highlight)\\b)',
  'iu',
)
const EXPLICIT_ACT_OVERRIDE_RE = new RegExp(
  '(?:帮我点|给我点|直接点|替我点|点开|双击|右键|打开|输入|打字|按回车|按下|关闭|删除|发送|'
  + '\\b(?:click\\s+it|open\\s+it|press\\s+it)\\b)',
  'iu',
)

/** Return `true` when an utterance asks where/how to click without authorizing an actual mouse or keyboard input. */
export function isAnnotateOnlySkydiveQuestion(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0) return false
  if (EXPLICIT_ACT_OVERRIDE_RE.test(normalized)) return false
  return ANNOTATE_ONLY_QUESTION_RE.test(normalized)
}

/** Return `true` when an utterance negates or cancels an action so early tool proposals must be blocked. */
export function isNegatedSkydiveUtterance(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  return normalized.length > 0 && hasNegatedDesktopAction(normalized)
}

/** Return `true` when an utterance is a short single-step visual or coach-annotation candidate for Omni fast action. */
export function isSingleStepOmniFastActionCandidate(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || normalized.length > MAX_FAST_ACTION_CANDIDATE_CHARS) return false
  if (OMNI_MULTI_CLAUSE_RE.test(normalized) || hasNegatedDesktopAction(normalized)) return false
  return SINGLE_STEP_VISUAL_RE.test(normalized)
}

/** Return `true` when an utterance is a desktop control command eligible for host-driven Omni multi-step continuation. */
export function isOmniContinuationEligibleCommand(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || DIRECT_STREAM_NON_COMMAND_RE.test(normalized) || hasNegatedDesktopAction(normalized)) {
    return false
  }
  if (isAnnotateOnlySkydiveQuestion(normalized)) return false
  return DIRECT_STREAM_INTENT_RE.test(normalized) || SINGLE_STEP_VISUAL_RE.test(normalized)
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

const DIRECT_STREAM_NON_COMMAND_RE = new RegExp(
  '(?:卡住了?|卡死|没反应|不动了?|怎么不动|怎么回事|什么情况|听不懂|打不开|点不动|点错了?|错地方|不对劲?|^不对$|^错了$|'
  + '让你帮我操控电脑|帮我操控电脑啊)',
  'u',
)
const DIRECT_STREAM_INTENT_RE = new RegExp(
  '(?:打开|关闭|关掉|点(?:击|开|一下)?|单击|双击|右键|搜(?:索)?|查找|找一下|找|输入|打字|发送|发给|复制|粘贴|保存|切换|切到|'
  + '确认|确定|取消|回车|换行|滚动|下拉|上拉|往下|往上|滑|翻页|拖|最小化|最大化|还原|刷新|返回|前进|新建|删除|清空|'
  + '选择|选一下|选第|勾选|取消勾选|展开|收起|折叠|填写|填入|写入|提交|运行|调试|编译|重命名|跳转|置顶|聚焦|'
  + '选中|全选|撤回|撤销|按|敲|进入|退出|播放|暂停|继续|放大|缩小|圈|标一下|指一下)|'
  + '\\b(?:click|open|close|search|type|press|scroll|drag|play|pause|go|back|next|prev|select|choose|check|uncheck|expand|collapse|fill|submit|run|debug|build|rename|switch|focus|copy|paste|save|delete|enter|tab|esc)\\b',
  'iu',
)

/**
 * Return `true` only when a spoken utterance expresses concrete desktop-control intent
 * eligible for direct `streamSkydivePlan` dispatch without outer Agent context analysis.
 */
export function isDirectStreamDesktopCommand(rawText: string): boolean {
  const normalized = normalizeReflexInput(rawText)
  if (normalized.length === 0 || DIRECT_STREAM_NON_COMMAND_RE.test(normalized) || hasNegatedDesktopAction(normalized)) return false
  return DIRECT_STREAM_INTENT_RE.test(normalized)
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
    readonly recentContext?: string
  },
  signal?: AbortSignal,
): Promise<
  | { readonly outcome: 'handled'; readonly spokenAck?: string; readonly verified: boolean }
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
    const verified = result.verifiedChange ?? (result.reason !== 'no_change' && result.reason !== 'unconfirmed')
    return ack === undefined ? { outcome: 'handled', verified } : { outcome: 'handled', spokenAck: ack, verified }
  } catch (error) {
    return { outcome: 'error', error }
  }
}

/** Pre-warm the Win32 control worker, live vision stream, and Turn-1 UIA cache as soon as user speech starts. */
export function prewarmSkydivePerceptionForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readSkydivePulse(hostCtx)?.prewarmSkydivePerception?.(sessionId)
}

/** Forward a read-only partial-ASR speculative pre-hover target to the host observation service. */
export function speculateSkydiveTargetForVoice(
  hostCtx: Context | undefined,
  sessionId: string,
  request: {
    readonly utteranceId: string
    readonly targetLabel: string
    readonly button: 'left' | 'right'
    readonly doubleClick: boolean
  },
): void {
  const pulse = readSkydivePulse(hostCtx)
  if (typeof pulse?.speculateSkydiveTarget !== 'function') return
  void pulse.speculateSkydiveTarget(sessionId, request).catch((error: unknown) => {
    logReflexFailure(hostCtx, 'speculateSkydiveTarget', error)
  })
}

/** Clear any active partial-ASR speculative pre-hover ticket and hide its `dry_run` preview immediately. */
export function clearSkydiveSpeculationForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readSkydivePulse(hostCtx)?.clearSkydiveSpeculation?.(sessionId)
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

export interface SkydiveOmniExecutionOutcome {
  readonly delegate: boolean
  readonly toolOutput: string
  readonly spokenAck?: string
  readonly executed?: boolean
  readonly inputDelivered?: boolean
  readonly observeOnly?: boolean
  readonly performed?: string
  readonly snappedTo?: string
  readonly observedCursor?: { readonly x: number; readonly y: number }
  readonly uiChanged?: boolean
  readonly verificationSource?: string
  readonly activeWindow?: string
  readonly focusChanged?: boolean
  readonly reason?: string
}

/**
 * Execute one single-brain realtime Omni fast action against the authorized observation pulse.
 * Delegates only when explicitly confirmed that no OS input was sent.
 */
export async function executeSkydiveOmniFastAction(
  hostCtx: Context | undefined,
  sessionId: string,
  action: SkydiveOmniFastAction,
  options?: { readonly awaitObservation?: boolean; readonly observationTimeoutMs?: number },
): Promise<SkydiveOmniExecutionOutcome> {
  const uncertain = '无法确认操作结果，不会重试。'
  try {
    const pulse = readSkydivePulse(hostCtx)
    const result = await (options?.awaitObservation === true
      ? pulse?.dispatchSkydiveOmniAction?.(sessionId, action, options)
      : pulse?.dispatchSkydiveOmniAction?.(sessionId, action))
    if (!result || result.delegate === true) {
      return {
        delegate: true,
        inputDelivered: false,
        reason: result?.reason ?? 'requires_full_planner',
        toolOutput: JSON.stringify({ status: 'delegated', reason: result?.reason ?? 'requires_full_planner' }),
      }
    }
    const obsFields = {
      ...(result.observeOnly === undefined ? {} : { observeOnly: result.observeOnly }),
      ...(result.performed === undefined ? {} : { performed: result.performed }),
      ...(result.snappedTo === undefined ? {} : { snappedTo: result.snappedTo }),
      ...(result.observedCursor === undefined ? {} : { observedCursor: result.observedCursor }),
      ...(result.uiChanged === undefined ? {} : { uiChanged: result.uiChanged }),
      ...(result.verificationSource === undefined ? {} : { verificationSource: result.verificationSource }),
      ...(result.activeWindow === undefined ? {} : { activeWindow: result.activeWindow }),
      ...(result.focusChanged === undefined ? {} : { focusChanged: result.focusChanged }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    }
    if (result.handled) {
      return {
        delegate: false,
        executed: true,
        inputDelivered: result.inputDelivered ?? true,
        ...obsFields,
        toolOutput: JSON.stringify({
          status: 'executed',
          performed: result.performed ?? action.action,
          ...(result.snappedTo ? { snapped_to: result.snappedTo } : {}),
        }),
      }
    }
    return {
      delegate: false,
      executed: false,
      inputDelivered: result.inputDelivered ?? false,
      ...obsFields,
      toolOutput: JSON.stringify({ status: 'stopped', reason: result.reason ?? 'unconfirmed_input' }),
      spokenAck: formatReflexDenialAck(result.reason, 'omni'),
    }
  } catch (error: unknown) {
    logReflexFailure(hostCtx, 'skydive-omni dispatch', error)
    return {
      delegate: false,
      executed: false,
      inputDelivered: false,
      reason: 'unconfirmed_input',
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
