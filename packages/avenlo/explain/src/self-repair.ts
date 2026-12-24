/**
 * Same-turn silent self-repair at the `agent/turn-stopping` boundary for `avenlo_explain_widget`.
 *
 * Watches durable `session/event` records for each open root-session turn (non-subagent, non-plan-mode,
 * non-aborted) and steers at most {@link MAX_STEERS_PER_TURN} deduplicated corrections into the same turn
 * when one of three unambiguous failure gaps occurs:
 * 1. `failed-call`: `avenlo_explain_widget` failed without a subsequent successful retry and without the
 *    assistant informing the user of the failure (and not tripped by the 3-strike `STOP:` circuit breaker).
 * 2. `pasted-markup`: the assistant pasted a standalone interactive webpage (`<!DOCTYPE html>` or both
 *    `<style>` and `<script>`, length >= 800 chars) inside a ```html fence without calling `avenlo_explain_widget`.
 * 3. `promised-card`: the assistant explicitly promised to render/build an interactive widget/lab in its
 *    closing sentence without invoking `avenlo_explain_widget`.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/self-repair
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContextFormed, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isPlanModeActiveForAgent } from './tool-deferral-recovery.ts'
import { isPlainRecord } from './tool-deferral-search.ts'
import { EXPLAIN_TOOL_NAME } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Same-turn silent self-repair steering injected by `@deepseek-ai/dsh-avenlo-explain`. */
    'avenlo-explain-self-repair': {
      readonly kind: 'avenlo-explain-self-repair'
    } & ContextFormed
  }
}

/** Message source kind attributed to explain self-repair steering notices. */
export const EXPLAIN_SELF_REPAIR_SOURCE_KIND = 'avenlo-explain-self-repair'

/** Hard per-turn steer budget preventing self-repair loops. */
export const MAX_STEERS_PER_TURN = 2

/** Minimum character length for a fenced HTML block to qualify as a pasted standalone interactive webpage. */
export const MIN_PASTED_MARKUP_CHARS = 800

const MAX_TRACKED_TURNS = 256
const TAG = '[avenlo-explain]'

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'multi_edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'notebook_edit',
])

const HOST_STOP_ERROR_CODES: ReadonlySet<string> = new Set([
  'interrupted',
  'ABORTED',
  'DENIED',
  'APPROVAL_DENIED',
  'CANCELLED',
])

/** Distinct failure categories handled by explain same-turn self-repair. */
export type ExplainRepairKind = 'failed-call' | 'pasted-markup' | 'promised-card'

/** Observed durable facts for one open turn in a root session. */
export interface ExplainTurnFacts {
  /** Concatenated human-authored user prompt texts in this turn (`source.kind === 'user'`). */
  userText: string
  /** Latest assistant response text in this turn. */
  finalText: string
  /** Whether the latest assistant message was cut off by cancellation. */
  finalInterrupted: boolean
  /** Assistant text produced after the most recent `avenlo_explain_widget` result. */
  textAfterExplain: string
  /** Whether `avenlo_explain_widget` was invoked at least once in this turn. */
  explainCalled: boolean
  /** Whether any workspace file-writing tool was invoked in this turn. */
  fileToolCalled: boolean
  /** Outcome of the latest `avenlo_explain_widget` result in this turn. */
  lastExplain:
    | { readonly ok: true }
    | { readonly ok: false; readonly text: string; readonly hostStopped: boolean }
    | undefined
}

/** One candidate repair steering instruction produced by {@link planExplainRepairs}. */
export interface ExplainRepairPlan {
  readonly kind: ExplainRepairKind
  readonly contentHash: string
  readonly text: string
}

interface TurnRepairState {
  readonly turn: number
  readonly subagent: boolean
  readonly facts: ExplainTurnFacts
  readonly calls: Map<string, string>
  steers: number
  readonly steeredKeys: Set<string>
}

interface OptionalServiceLookup { get(name: string): unknown }
interface PlanModeGuardLookup { isRestricted?(agent: Agent): boolean }
interface PresetServiceLookup { serviceFor?(agent: Agent, name: string): unknown }

/** Create empty facts for a newly started turn. */
export function emptyExplainTurnFacts(): ExplainTurnFacts {
  return {
    userText: '',
    finalText: '',
    finalInterrupted: false,
    textAfterExplain: '',
    explainCalled: false,
    fileToolCalled: false,
    lastExplain: undefined,
  }
}

function hashRepairContent(kind: ExplainRepairKind, detail: string): string {
  return createHash('sha256').update(`${kind}\0${detail}`).digest('hex').slice(0, 16)
}

function hasCircuitBreakerStop(text: string): boolean {
  return /\bSTOP:/u.test(text)
}

const ADMIT_FAILURE_EN_RE = new RegExp(
  [
    '\\b(?:fail(?:s|ed|ing|ure)?|errors?|couldn\'t|could not|can\'t|cannot',
    '|unable|blocked|didn\'t render|did not render|not render)\\b',
  ].join(''),
  'iu',
)
const ADMIT_FAILURE_ZH_RE = /失败|错误|报错|无法|没能|未能|不能|渲染不了|没有渲染|没渲染|受限|熔断/u

function admitsExplainFailure(text: string): boolean {
  return ADMIT_FAILURE_EN_RE.test(text) || ADMIT_FAILURE_ZH_RE.test(text)
}

const RAW_HTML_REQUEST_ZH_RE = new RegExp(
  [
    '(?:给我|写一?个|输出|生成|提供).{0,16}(?:源码|源代码|html\\s*(?:代码|文件)|网页文件|代码片段)',
    '|(?:只要|仅要|直接给).{0,8}(?:代码|源码)|复制粘贴',
  ].join(''),
  'iu',
)
const RAW_HTML_REQUEST_EN_RE = new RegExp(
  [
    '\\b(?:give me|write me|show me|output|provide|generate)\\b',
    '[^.\\n]{0,36}\\b(?:html\\s*(?:file|code|source|snippet)|source\\s*code|raw\\s*html|code\\s*snippet)\\b',
  ].join(''),
  'iu',
)

function userExplicitlyAskedForRawHtmlCode(userText: string): boolean {
  return RAW_HTML_REQUEST_ZH_RE.test(userText) || RAW_HTML_REQUEST_EN_RE.test(userText)
}

/**
 * Find the last closed ```html (or ```htm) fenced block containing a standalone interactive webpage
 * (`<!DOCTYPE html>` or both `<style>` and `<script>`, with length >= {@link MIN_PASTED_MARKUP_CHARS}).
 * @param text - Assistant reply markdown text.
 * @returns Matched fence body, or `undefined` when no qualifying fence is present.
 */
export function findPastedInteractiveHtmlFence(text: string): string | undefined {
  let found: string | undefined
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line === undefined) continue
    const open = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w-]*)[^\n`]*$/u.exec(line)
    if (open === null) continue
    const marker = open[1]
    const lang = open[2]
    if (marker === undefined || lang === undefined) continue
    const fenceChar = marker[0] === '`' ? '`' : '~'
    const closePattern = new RegExp(`^ {0,3}${fenceChar}{${String(marker.length)},}[ \\t]*$`, 'u')
    const closeIndex = lines.findIndex((candidate, idx) => idx > i && closePattern.test(candidate))
    if (closeIndex === -1) break
    if (/^html?$/iu.test(lang)) {
      const body = lines.slice(i + 1, closeIndex).join('\n').trim()
      const hasDoctype = /<!doctype\s+html/iu.test(body)
      const hasStyleAndScript = /<style\b/iu.test(body) && /<script\b/iu.test(body)
      if (body.length >= MIN_PASTED_MARKUP_CHARS && (hasDoctype || hasStyleAndScript)) {
        found = body
      }
    }
    i = closeIndex
  }
  return found
}

const PROMISE_ZH_RE = new RegExp(
  [
    '(?:我|下面|接下来|现在|让我)(?:来|将|会|先|再|就)*(?:为你|给你|帮你)?',
    '(?:渲染|制作|生成|构建|创建|做|画|绘制|展示)[^。！？?!\\n]{0,36}?',
    '(?:交互式?(?:微件|实验台|图解|演示|卡片|图表|动画|模拟)|讲解微件|演示卡片|可视化卡片)',
    '[^。！？?!\\n]{0,24}[。：:…!！]*$',
  ].join(''),
  'u',
)
const PROMISE_EN_RE = new RegExp(
  [
    '\\b(?:I(?:\'ll| will| am going to|\'m going to)|let me|let\'s)\\s+',
    '(?:now\\s+|also\\s+|quickly\\s+|first\\s+)?(?:render|build|create|make|generate|draw|show)\\b',
    '[^.!?\\n]{0,60}?\\b(?:interactive\\s+(?:widget|lab|card|demo|visuali[sz]ation|simulation|diagram)',
    '|explain\\s+widget|visuali[sz]ation\\s+card)\\b[^.!?\\n]{0,40}[.:!…]*$',
  ].join(''),
  'iu',
)
const CONDITIONAL_OFFER_RE =
  /\b(?:if|would|could|should|whether|maybe|perhaps|want me to)\b|如果|的话|要不要|是否|可以为你|需要的话|需要吗|想要吗|吗/iu

/**
 * Inspect the closing sentence of an assistant reply for an unconditional promise to render
 * an interactive widget or lab without an accompanying tool call.
 * @param text - Assistant reply text.
 * @returns Matching promise sentence, or `undefined`.
 */
export function findPromisedExplainCard(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const sentenceMatch = /[^.!?。！？\n]*[.!?。！？:：…]*\s*$/u.exec(trimmed)
  const sentence = sentenceMatch?.[0]?.trim() ?? ''
  if (sentence.length === 0 || /[?？]$/u.test(sentence) || CONDITIONAL_OFFER_RE.test(sentence)) {
    return undefined
  }
  if (PROMISE_ZH_RE.test(sentence) || PROMISE_EN_RE.test(sentence)) {
    return sentence
  }
  return undefined
}

/**
 * Compute prioritized same-turn repair plans for the observed turn facts.
 * @param facts - Observed events from the currently closing turn.
 * @returns Zero or more candidate repair plans (most urgent first).
 */
export function planExplainRepairs(facts: ExplainTurnFacts): ExplainRepairPlan[] {
  const plans: ExplainRepairPlan[] = []
  const last = facts.lastExplain
  if (
    last !== undefined
    && !last.ok
    && !last.hostStopped
    && !hasCircuitBreakerStop(last.text)
    && !admitsExplainFailure(facts.textAfterExplain)
  ) {
    plans.push({
      kind: 'failed-call',
      contentHash: hashRepairContent('failed-call', last.text),
      text: `${TAG} 上一次 ${EXPLAIN_TOOL_NAME} 调用报错，用户当前看不到微件。`
        + '请根据报错修正参数或 HTML 后重新调用 avenlo_explain_widget（如仅需局部修补可用 action:"update"）；'
        + '若无法修复，请用简短纯文本向用户说明原因并直接完成讲解。',
    })
  }

  if (
    facts.explainCalled
    || facts.fileToolCalled
    || facts.finalInterrupted
    || userExplicitlyAskedForRawHtmlCode(facts.userText)
  ) {
    return plans
  }

  const pastedFence = findPastedInteractiveHtmlFence(facts.finalText)
  if (pastedFence !== undefined) {
    plans.push({
      kind: 'pasted-markup',
      contentHash: hashRepairContent('pasted-markup', pastedFence),
      text: `${TAG} 你把完整交互 HTML 直接贴进了代码块，用户看到的只是源码而非可交互微件。`
        + `请立即改用 ${EXPLAIN_TOOL_NAME} 渲染该离线内联片段（去除 <!doctype>/<html>/<head>/<body> 外壳，使用 --avenlo-explain-* 主题变量），`
        + '随后仅附一两句导览，不要再次贴出源码；若用户确实明确索要源码文件，则用一句话说明即可收尾。',
    })
    return plans
  }

  const promised = findPromisedExplainCard(facts.finalText)
  if (promised !== undefined) {
    plans.push({
      kind: 'promised-card',
      contentHash: hashRepairContent('promised-card', promised),
      text: `${TAG} 你刚刚承诺要渲染交互式微件/实验台，但本回合尚未调用 ${EXPLAIN_TOOL_NAME}。`
        + `请立即调用 ${EXPLAIN_TOOL_NAME} 交付交互微件；若决定改用纯文本讲解，请简短说明后收尾。`,
    })
  }

  return plans
}

/**
 * Construct a frozen, identified user-role steering notice compatible with `agent.steer()`.
 * @param text - Model-facing self-repair instruction.
 * @returns Immutable {@link UserMessage} tagged with {@link EXPLAIN_SELF_REPAIR_SOURCE_KIND}.
 */
export function createExplainSelfRepairMessage(text: string): UserMessage {
  const id = randomUUID() as MessageId
  const content = Object.freeze([Object.freeze({ type: 'text' as const, text })])
  const source = Object.freeze({
    kind: EXPLAIN_SELF_REPAIR_SOURCE_KIND,
    form: 'notice' as const,
    summary: 'avenlo explain widget self-repair requested',
  })
  return Object.freeze({
    id,
    role: 'user' as const,
    content,
    source,
  })
}

function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isPlainRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].length > 0) {
      parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

function checkPlanModeService(candidate: unknown, agent: Agent): boolean {
  if (!isPlainRecord(candidate)) return false
  const planService: PlanModeGuardLookup = candidate
  return typeof planService.isRestricted === 'function' && planService.isRestricted(agent)
}

function isPlanModeRestricted(ctx: Context, agent: Agent): boolean {
  if (isPlanModeActiveForAgent(ctx, agent)) return true
  const rootLookup: OptionalServiceLookup = ctx
  const presets = rootLookup.get('agentPresets')
  if (isPlainRecord(presets)) {
    const presetLookup: PresetServiceLookup = presets
    if (typeof presetLookup.serviceFor === 'function'
      && checkPlanModeService(presetLookup.serviceFor(agent, 'planMode'), agent)) {
      return true
    }
  }
  return checkPlanModeService(rootLookup.get('planMode'), agent)
}

function observeSessionEvent(
  turns: Map<string, TurnRepairState>,
  session: Session,
  event: SessionEvent,
): void {
  const sessionKey = String(session.id)
  if (event.type === 'turn/start') {
    turns.delete(sessionKey)
    turns.set(sessionKey, {
      turn: event.data.turn,
      subagent: session.header.origin === 'subagent',
      facts: emptyExplainTurnFacts(),
      calls: new Map(),
      steers: 0,
      steeredKeys: new Set(),
    })
    while (turns.size > MAX_TRACKED_TURNS) {
      const oldest = turns.keys().next().value
      if (oldest === undefined) break
      turns.delete(oldest)
    }
    return
  }
  if (event.type === 'turn/end') {
    turns.delete(sessionKey)
    return
  }
  const state = turns.get(sessionKey)
  if (state === undefined) return

  switch (event.type) {
    case 'user/message': {
      if (event.data.source.kind !== 'user') return
      const text = extractTextBlocks(event.data.content)
      if (text.length > 0) {
        state.facts.userText += `${text}\n`
      }
      return
    }
    case 'assistant/message': {
      const text = extractTextBlocks(event.data.message.content)
      state.facts.finalText = text
      state.facts.finalInterrupted = event.data.interrupted === true
      if (text.length > 0) {
        state.facts.textAfterExplain += `${text}\n`
      }
      return
    }
    case 'tool/call': {
      const name = event.data.name
      const callId = String(event.data.callId)
      state.calls.set(callId, name)
      if (name === EXPLAIN_TOOL_NAME) {
        state.facts.explainCalled = true
      }
      if (FILE_WRITE_TOOLS.has(name)) {
        state.facts.fileToolCalled = true
      }
      return
    }
    case 'tool/result': {
      const message = event.data.message
      const callId = String(message.toolCallId || message.source.callId)
      if (state.calls.get(callId) !== EXPLAIN_TOOL_NAME) return
      state.facts.textAfterExplain = ''
      const errorCode = event.data.error?.code
      const isError = message.isError === true || event.data.error !== undefined
      if (!isError) {
        state.facts.lastExplain = { ok: true }
        return
      }
      const text = extractTextBlocks(message.content) || event.data.error?.reason || errorCode || ''
      const hostStopped = errorCode !== undefined && HOST_STOP_ERROR_CODES.has(errorCode)
      state.facts.lastExplain = { ok: false, text, hostStopped }
      return
    }
    default:
      return
  }
}

/**
 * Install same-turn silent self-repair listeners on `ctx` (`session/event`, `agent/turn-stopping`, `agent/disposed`).
 * Strictly scoped to root, non-subagent, non-plan-mode, non-aborted turns with hard steer cap and content dedup.
 * @param ctx - Host plugin Cordis context.
 * @param lifetime - Optional plugin lifetime abort signal.
 * @returns Idempotent disposer removing listeners and clearing tracked state.
 */
export function installExplainSelfRepair(ctx: Context, lifetime?: AbortSignal): () => void {
  const turns = new Map<string, TurnRepairState>()
  const log = ctx.logger('avenlo-explain')

  const stopSession = ctx.on('session/event', (session, event) => {
    if (lifetime?.aborted === true) return
    try {
      observeSessionEvent(turns, session, event)
    } catch (error) {
      log.warn(`self-repair observer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  const stopDisposed = ctx.on('agent/disposed', ({ agent }) => {
    turns.delete(String(agent.session.id))
  })

  const stopBoundary = ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (lifetime?.aborted === true || signal.aborted) return
    if (agent.session.header.origin === 'subagent') return
    const agents = ctx.get('agents')
    if (agents !== undefined && !agents.roots().includes(agent)) return
    if (isPlanModeRestricted(ctx, agent)) return

    const sessionId = String(agent.session.id)
    const state = turns.get(sessionId)
    if (state === undefined || state.subagent || state.turn !== turn) return
    if (state.steers >= MAX_STEERS_PER_TURN) return

    const candidate = planExplainRepairs(state.facts).find((plan) => {
      const dedupKey = `${sessionId}\0${String(turn)}\0${plan.kind}\0${plan.contentHash}`
      return !state.steeredKeys.has(dedupKey)
    })
    if (candidate === undefined) return

    const dedupKey = `${sessionId}\0${String(turn)}\0${candidate.kind}\0${candidate.contentHash}`
    state.steeredKeys.add(dedupKey)
    state.steers += 1
    try {
      agent.steer(createExplainSelfRepairMessage(candidate.text))
    } catch (error) {
      log.warn(`self-repair steer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopSession()
    stopDisposed()
    stopBoundary()
    turns.clear()
  }
  ctx.effect(() => dispose)
  return dispose
}
