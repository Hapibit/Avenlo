/**
 * Zero-LLM Route A reflex classifier and dispatcher for Skydive desktop control.
 * Matches only safe play-control meta commands, bare directional keys, Esc, PageUp/PageDown, and scroll.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Classified Route A reflex command (0 LLM calls). */
export type SkydiveVoiceReflex =
  | { readonly kind: 'key'; readonly key: string; readonly label: string }
  | { readonly kind: 'scroll'; readonly deltaY: number; readonly label: string }
  | { readonly kind: 'open' | 'click'; readonly name: string; readonly label: string }
  | { readonly kind: 'play_control'; readonly action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop' }

interface DuckSkydivePulse {
  dispatchSkydiveReflexKey?(
    sessionId: string,
    request: {
      readonly kind: 'key' | 'scroll' | 'open' | 'click'
      readonly key?: string
      readonly deltaY?: number
      readonly name?: string
      readonly traceId?: string
    },
  ): Promise<{ readonly handled: boolean; readonly reason?: string }>
  handleSkydivePlayControl?(
    sessionId: string,
    action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop',
  ): { readonly handled: boolean; readonly spokenAck?: string }
  isSkydiveTerseSpeechActive?(sessionId: string): boolean
  prewarmSkydivePerception?(sessionId: string): void
  releaseSkydiveLease?(sessionId: string): void
}

const MAX_REFLEX_CHARS = 18
const TRIM_PUNCT_RE = /^[\s。！？.!?,，、;；:：…~～]+|[\s。！？.!?,，、;；:：…~～]+$/gu
const NEGATION_RE = /(?:不要|不用|先别|千万别|可别|别\s*(?:再|先)?(?:按|敲|滚|滑|翻页)|算了|\b(?:do\s+not|don['’]t|never)\b)/iu

/** Direct array literal preserved for `skydive-reflex-no-destructive-keys` AST gate (no Enter/Space/Delete/Backspace/Ctrl+Z). */
export const KEY_REFLEX_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^(?:按?上|往上按?|向上按?|up)$/iu, 'ArrowUp', '上'],
  [/^(?:按?下|往下按?|向下按?|down)$/iu, 'ArrowDown', '下'],
  [/^(?:按?左|往左按?|向左按?|left)$/iu, 'ArrowLeft', '左'],
  [/^(?:按?右|往右按?|向右按?|right)$/iu, 'ArrowRight', '右'],
  [/^(?:下一页|page\s*down)$/iu, 'PageDown', '下一页'],
  [/^(?:上一页|page\s*up)$/iu, 'PageUp', '上一页'],
  [/^(?:按\s*esc|escape|esc)$/iu, 'Escape', 'Esc'],
]

const SCROLL_REFLEX_RULES: ReadonlyArray<readonly [RegExp, number, string]> = [
  [/^(?:往下滚|向下滚|往下滚动|向下滚动|scroll\s+down)$/iu, -4, '向下滚动'],
  [/^(?:往上滚|向上滚|往上滚动|向上滚动|scroll\s+up)$/iu, 4, '向上滚动'],
]

const PLAY_CONTROL_RULES: ReadonlyArray<readonly [RegExp, 'pause' | 'faster' | 'slower' | 'resume' | 'stop']> = [
  [/^(?:停|停下|停一下|暂停|先停一下|等一下|pause|hold\s+on)$/iu, 'pause'],
  [/^(?:快点|快一点|加速|faster|speed\s+up)$/iu, 'faster'],
  [/^(?:慢点|慢一点|减速|slower|slow\s+down)$/iu, 'slower'],
  [/^(?:继续|resume|continue)$/iu, 'resume'],
  [/^(?:停止(?:自动)?(?:操作|控制|控屏|执行)?|别动|stop|stop\s+playing)$/iu, 'stop'],
]

const MILESTONE_OR_QUESTION_RE = /(?:完成|结束|失败|错误|无法|权限|授权|确认|暂停|卡住|游戏结束|达成|目标|256|512|1024|2048|game\s*over|done|failed|confirm|[?？])/iu
const BARE_ACK_RE = /^(?:好(?:的|了|哒|呀)?|行(?:了|的)?|嗯+|ok|okay)$/iu

const NAMED_TARGET_RE = /^(?:帮我|请)?(打开|启动|运行|点击|点一下|单击|点)\s*(.{1,16})$/u
const NAMED_TARGET_REJECT_RE = /(?:第.|这|那|它|上面|下面|左边|右边|中间|这里|那里|一下$|^一下|我的|你的|然后|并且|玩|输入|查找|关闭|退出|^浏览器$|^\d+$|.+\s*搜索|搜索\s*.+)/u
const MULTI_CLAUSE_TASK_RE = /(?:发消息|写字|发给|告诉|查一下)/u
const DESTRUCTIVE_CLICK_TARGET_RE = /(?:发送|删除|清空|付款|支付|提交|卸载|注销|关机|重启|格式化)/u
const BARE_DIAN_COMPOUND_RE = /^(?:点头|点歌|点外卖|点菜|点餐|点赞|点名|点评|点燃|点亮)/u
const NAMED_TARGET_TRAIL_RE = /(?:一下|吧|呗|啊|呀|[\s。！？.!?,，、;；:：…~～])+$/u
const NAMED_TARGET_HEAD_RE = /^[\s。！？.!?,，、;；:：…~～]+/u

const DELEGABLE_REASONS: ReadonlySet<string> = new Set([
  'requires_control_review', 'no_control_consent', 'capability_missing', 'capability_expired',
  'lease_not_armed', 'lease_revoked', 'stale_target', 'stale_perception', 'stale_security',
  'exe_mismatch', 'r2_requires_transactional', 'control_generation_changed', 'session_generation_changed',
  'unsupported_fast_action', 'unsupported_platform', 'z_order_toctou',
  'target_not_found', 'target_ambiguous',
])

const DENIAL_ACK: Readonly<Record<string, string>> = {
  read_only: '当前处于只读或预演模式，没有按键。',
  control_stopped: '电脑控制已暂停，没有按键。',
  control_busy: '上一步还在执行，没有追加按键。',
  blocked_command_surface: '当前窗口不允许快捷操作。',
  password_blocked: '当前焦点在密码输入框，已阻止键盘操作。',
  secure_desktop_uac: '当前弹出系统权限或锁屏安全桌面，系统禁止自动键鼠操作，请你手动确认后我再继续。',
  dangerous_uri_blocked: '浏览器地址栏禁止输入危险协议脚本，已安全拦截。',
  driver_unavailable: '当前无法使用键盘控制。',
}

function readPulse(hostCtx: Context | undefined): DuckSkydivePulse | undefined {
  return hostCtx?.get('avenloDesktopPulse') as DuckSkydivePulse | undefined
}

/** Classify a short spoken command into Route A (`local_reflex`) or `undefined` (Route B `agent`). */
export function classifySkydiveVoiceReflex(rawText: string): SkydiveVoiceReflex | undefined {
  const trimmed = rawText.trim()
  if (/[?？]\s*$/u.test(trimmed)) return undefined
  const text = trimmed.replace(TRIM_PUNCT_RE, '').trim()
  if (text.length === 0 || text.length > MAX_REFLEX_CHARS) return undefined
  for (const [pattern, action] of PLAY_CONTROL_RULES) {
    if (pattern.test(text)) return { kind: 'play_control', action }
  }
  if (NEGATION_RE.test(text)) return undefined
  for (const [pattern, key, label] of KEY_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'key', key, label }
  }
  for (const [pattern, deltaY, label] of SCROLL_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'scroll', deltaY, label }
  }
  const named = NAMED_TARGET_RE.exec(text)
  if (named !== null) {
    const verb = named[1]
    const rawUntrimmed = named[2].replace(NAMED_TARGET_HEAD_RE, '').trim()
    const rawTarget = rawUntrimmed.replace(NAMED_TARGET_TRAIL_RE, '').trim()
    const kind = verb === '打开' || verb === '启动' || verb === '运行' ? 'open' : 'click'
    const isBareDianCompound = verb === '点' && BARE_DIAN_COMPOUND_RE.test(`点${rawTarget}`)
    const isDestructiveClick = kind === 'click' && DESTRUCTIVE_CLICK_TARGET_RE.test(rawTarget)
    const isMultiClauseTask = MULTI_CLAUSE_TASK_RE.test(rawUntrimmed)
    if (
      rawTarget.length > 0
      && !isBareDianCompound
      && !isDestructiveClick
      && !isMultiClauseTask
      && !NAMED_TARGET_REJECT_RE.test(rawTarget)
    ) {
      return { kind, name: rawTarget, label: rawTarget }
    }
  }
  return undefined
}

/** Execute a Route A reflex once. Returns `{ delegate: true }` only when zero OS input/launch was sent. */
export async function executeSkydiveVoiceReflex(
  hostCtx: Context | undefined,
  sessionId: string,
  reflex: SkydiveVoiceReflex,
  traceId?: string,
): Promise<{ delegate: true } | { delegate: false; spokenAck?: string }> {
  const pulse = readPulse(hostCtx)
  try {
    if (reflex.kind === 'play_control') {
      const result = pulse?.handleSkydivePlayControl?.(sessionId, reflex.action)
      return { delegate: false, spokenAck: result?.spokenAck ?? (result?.handled ? undefined : '当前没有可控制的自动任务。') }
    }
    if (pulse?.dispatchSkydiveReflexKey === undefined) return { delegate: true }
    const result = await pulse.dispatchSkydiveReflexKey(sessionId, { ...reflex, ...(traceId ? { traceId } : {}) })
    if (result.handled) {
      if (reflex.kind === 'open' || reflex.kind === 'click') {
        return { delegate: false, spokenAck: reflex.kind === 'open' ? `已打开${reflex.label}` : `已点击${reflex.label}` }
      }
      return { delegate: false }
    }
    if (result.reason !== undefined && DELEGABLE_REASONS.has(result.reason)) return { delegate: true }
    return { delegate: false, spokenAck: (result.reason && DENIAL_ACK[result.reason]) ?? '无法确认操作结果，不会重试。' }
  } catch (error: unknown) {
    hostCtx?.logger.debug('[avenlo-voice] skydive-reflex failed (%s)', error instanceof Error ? error.name : typeof error)
    return { delegate: false, spokenAck: '无法确认操作结果，不会重试。' }
  }
}

export function prewarmSkydivePerceptionForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readPulse(hostCtx)?.prewarmSkydivePerception?.(sessionId)
}

export function releaseSkydiveLeaseForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readPulse(hostCtx)?.releaseSkydiveLease?.(sessionId)
}

export function isSkydiveTerseSpeechActive(hostCtx: Context | undefined, sessionId: string): boolean {
  return readPulse(hostCtx)?.isSkydiveTerseSpeechActive?.(sessionId) === true
}

export function isMilestoneOrQuestionSpeech(text: string): boolean {
  return MILESTONE_OR_QUESTION_RE.test(text)
}

/**
 * Decide whether a Skydive tool-turn reply carries information worth speaking aloud.
 * Silences empty or pure bare acknowledgements ("好了", "好的", "ok") while speaking substantive answers,
 * completed goals, milestones, errors, and questions naturally.
 */
export function shouldSpeakSkydiveToolReply(text: string): boolean {
  const cleaned = text.trim().replace(TRIM_PUNCT_RE, '').trim()
  if (cleaned.length === 0) return false
  if (isMilestoneOrQuestionSpeech(cleaned)) return true
  return !BARE_ACK_RE.test(cleaned)
}
