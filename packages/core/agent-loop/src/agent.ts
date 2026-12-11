/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import { isDeepStrictEqual } from 'node:util'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  EphemeralGenerationInput,
  InboxTarget,
  PreStepDecision,
  RequestErrorAction,
} from '@deepseek-ai/dsh-agent'
import { agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import type {
  ConfigureCall,
  GenerateOptions,
  LlmCallConfig,
  LlmResolvedModelInfo,
  Message,
  MessageId,
  PreparedLlmCall,
  ReasoningEffortId,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  callConfigEquals,
  createAssistantMessage,
  createDeveloperMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { canonicalHeader, ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { joinContextSections, renderContextSections, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { Context } from '@deepseek-ai/cordis'
import { ReactLoopInbox } from './inbox.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'
import { SystemPromptProjection } from './runtime-context.ts'
import { executeToolCalls } from './tool-calls.ts'

const EPHEMERAL_INITIAL_OUTPUT_TOKENS = 128
const EPHEMERAL_MAX_OUTPUT_TOKENS = 2048
const MAX_PENDING_USER_TEXT_CHARS = 400
const LOW_REASONING_EFFORT_ORDER = ['off', 'none', 'minimal', 'low'] as const

/** Pick the lowest selectable reasoning effort advertised by the target model. */
function pickLowReasoningEffort(modelInfo: Readonly<LlmResolvedModelInfo>): ReasoningEffortId | undefined {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return undefined
  for (const preferred of LOW_REASONING_EFFORT_ORDER) {
    const match = efforts.find(effort => effort.id === preferred)
    if (match !== undefined) return match.id
  }
  return efforts[0]?.id
}

function extractPendingUserTexts(messages: readonly UserMessage[]): readonly string[] {
  const texts: string[] = []
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    let value = ''
    for (const block of message.content) {
      if (block.type !== 'text') continue
      value += block.text.slice(0, MAX_PENDING_USER_TEXT_CHARS - value.length)
      if (value.length >= MAX_PENDING_USER_TEXT_CHARS) break
    }
    const trimmed = value.trim()
    if (trimmed.length > 0) texts.push(trimmed)
  }
  return texts
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean; rejected: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

interface PendingWake {
  readonly insertionSeq: number
  readonly triedBatches: Set<string>
  remaining?: number
}

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
  }

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private ephemeralAbort: AbortController | undefined
  private activityDone: Promise<void> = Promise.resolve()
  /** Waking sends whose exact committed input may still survive a rejected proposal. */
  private readonly pendingWakes = new Map<MessageId, PendingWake>()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  private readonly systemPrompt: SystemPromptProjection
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()
  /** Cached per-tool JSON strings for the latest logged baseline header. */
  private cachedBaselineHeader: EpochHeader | undefined
  private cachedBaselineToolJsons: readonly string[] = []
  private cachedToolsCheck: {
    readonly baseline: EpochHeader
    readonly tools: readonly ToolSchema[]
    readonly changed: boolean
  } | undefined

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.inbox = new ReactLoopInbox(this.ctx.sessionProjections, session, this.dispatch)
    this.ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      if (agent !== this) return
      const wake = this.pendingWakes.get(message.id)
      if (wake !== undefined && this.isWakeOccurrence(wake, message)) this.pendingWakes.delete(message.id)
    })
    /* v8 ignore next -- the loop registers its own turnBoundary unit, so the key is always present */
    const lastTurn = this.loopCtx.sessionProjections.stateOf(session, 'turnBoundary')?.lastTurn ?? 0
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
    this.systemPrompt = new SystemPromptProjection(session)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  async tryGenerateEphemeral(input: EphemeralGenerationInput): Promise<{ kind: 'text'; text: string } | { kind: 'unavailable' }> {
    if (this.phase.kind !== 'idle' || this.inbox.hasPending || this.ephemeralAbort || input.signal.aborted || !input.prompt.trim() || input.prompt.length > 8000) return { kind: 'unavailable' }
    const { maxOutputTokens } = input
    if (maxOutputTokens !== undefined && (
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > EPHEMERAL_MAX_OUTPUT_TOKENS
    )) return { kind: 'unavailable' }
    const budgets = maxOutputTokens === undefined
      ? [EPHEMERAL_INITIAL_OUTPUT_TOKENS, EPHEMERAL_MAX_OUTPUT_TOKENS]
      : [maxOutputTokens]
    const lastTurn = this.phase.lastTurn
    const abort = new AbortController()
    this.ephemeralAbort = abort
    const timeout = setTimeout(() => { abort.abort() }, 30_000)
    const release = (): void => {
      clearTimeout(timeout)
      if (this.ephemeralAbort === abort) this.ephemeralAbort = undefined
    }
    const signal = AbortSignal.any([abort.signal, input.signal])
    const available = () => !signal.aborted && this.phase.kind === 'idle' && !this.inbox.hasPending
    const work = (async (): Promise<{ kind: 'text'; text: string } | { kind: 'unavailable' }> => {
      try {
        const assembleContext = input.includeSystemContext === true
          ? { ...assembleContextFor(this, signal), readonly: true }
          : undefined
        const assembly = assembleContext === undefined ? undefined : await this.loopCtx.systemPrompt.assemble(assembleContext)
        if (!available()) return { kind: 'unavailable' }
        let firstConfig: LlmCallConfig | undefined
        // The default budget can expand after reasoning exhausts it. Both attempts share the original timeout.
        for (const budget of budgets) {
          const { config, preparedCall } = await this.prepareRequest(
            lastTurn,
            0,
            signal,
            budget,
            input.preferLowReasoning !== false,
          )
          if (!preparedCall?.streamEphemeral || !available()) {
            return { kind: 'unavailable' }
          }
          if (firstConfig === undefined) {
            firstConfig = config
          } else if (config.provider !== firstConfig.provider || config.model !== firstConfig.model
            || (config.maxTokens ?? budget) <= (firstConfig.maxTokens ?? EPHEMERAL_INITIAL_OUTPUT_TOKENS)) {
            return { kind: 'unavailable' }
          }
          let system: string | undefined
          let userText = input.prompt
          if (assembly !== undefined && assembleContext !== undefined) {
            const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, assembleContext)
            const renderedPrompt = renderPrompt(currentContext)
            if (renderedPrompt.length > 0) system = renderedPrompt
            const runtimeContext = joinContextSections(renderContextSections(currentContext))
            if (runtimeContext.length > 0) userText = `${runtimeContext}\n\n${input.prompt}`
          }
          const messages: GenerateOptions['messages'] = [{ role: 'user', content: [{ type: 'text', text: userText }] }]
          let text = ''
          let sawReasoning = false
          let finish: 'stop' | 'max-tokens' | undefined
          for await (const chunk of preparedCall.streamEphemeral({
            ...config,
            ...(system === undefined ? {} : { system }),
            messages,
            signal,
          })) {
            if (!available()) return { kind: 'unavailable' }
            if (chunk.type === 'block-start') {
              if (chunk.blockType === 'reasoning') sawReasoning = true
              else if (chunk.blockType !== 'text') return { kind: 'unavailable' }
            }
            if (chunk.type === 'text-delta') text += chunk.text
            if (text.length > 2000) return { kind: 'unavailable' }
            if (chunk.type === 'finish') {
              const kind = chunk.reason.kind
              finish = kind === 'stop' || kind === 'max-tokens' ? kind : undefined
            }
          }
          const answer = text.trim()
          if (!available()) return { kind: 'unavailable' }
          if (finish === 'stop' && answer) return { kind: 'text', text: answer }
          if (finish !== 'max-tokens' || !sawReasoning) break
        }
        return { kind: 'unavailable' }
      } catch (_error) {
        // Transient generation degrades to unavailable without disturbing foreground Session state.
        return { kind: 'unavailable' }
      } finally {
        release()
      }
    })()
    let onAbort!: () => void
    const canceled = new Promise<{ kind: 'unavailable' }>((resolve) => {
      onAbort = () => {
        release()
        resolve({ kind: 'unavailable' })
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([work, canceled])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.ephemeralAbort?.abort()
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    const previous = this.pendingWakes.get(message.id)
    const wake: PendingWake | undefined = wakeup
      ? { insertionSeq: this.session.seq, triedBatches: new Set() }
      : undefined
    if (wake === undefined) this.pendingWakes.delete(message.id)
    else this.pendingWakes.set(message.id, wake)
    try {
      this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    } catch (error: unknown) {
      if (this.pendingWakes.get(message.id) === wake) {
        if (previous === undefined) this.pendingWakes.delete(message.id)
        else this.pendingWakes.set(message.id, previous)
      }
      throw error
    }
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    this.ephemeralAbort?.abort()
    if (!options.keepInbox) {
      this.inbox.clear()
    }
    // Park wakes already queued before cancellation; a later send can latch a new wake.
    if (this.phase.kind !== 'idle') this.phase.wakeRequested = false
    this.pendingWakes.clear()
    if (this.phase.kind !== 'idle') this.phase.abort.abort(cause)
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.ephemeralAbort?.abort()
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
      rejected: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      activity = this.activityDone
      await activity
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    let finishedNormally = false
    try {
      while (await this.turn()) {}
      finishedNormally = true
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested, rejected, abort } = this.phase
        const replayRejected = finishedNormally && rejected && !abort.signal.aborted
        if (!replayRejected && !wakeRequested) this.pendingWakes.clear()
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (this.status === 'idle'
          && (wakeRequested ? this.inbox.hasPending : replayRejected && this.takeRejectedWake())) {
          this.wakeDriver()
        }
      }
    }
  }

  /** Return the snapshot committed for one waking send, even during reentrant insertion. */
  private wakeMessage(wake: PendingWake): UserMessage | undefined {
    // oxlint-disable-next-line typescript/no-deprecated -- The inserted snapshot is the identity of this live send.
    const event = this.session.snapshotEvents()[wake.insertionSeq]
    return event?.type === 'agent/inbox/spliced' ? event.data.inserted[0] : undefined
  }

  /** A discard cannot cancel a newer send reentered with the same message ID. */
  private isWakeOccurrence(wake: PendingWake, message: UserMessage): boolean {
    if (this.wakeMessage(wake) === message) return true
    // oxlint-disable-next-line typescript/no-deprecated -- Restored messages receive a new committed snapshot.
    const events = this.session.snapshotEvents()
    for (let index = events.length - 1; index >= wake.insertionSeq; index -= 1) {
      const event = events[index]
      if (event?.type === 'agent/inbox/spliced' && event.data.inserted.includes(message)) return true
    }
    return false
  }

  /** Wake pending input in inbox order, without retrying a rejected batch indefinitely. */
  private takeRejectedWake(): boolean {
    const pending = [...this.inbox.nextStep, ...this.inbox.nextTurn]
    const byId = new Map(pending.map(message => [message.id, message]))
    for (const [id, wake] of this.pendingWakes) {
      const message = byId.get(id)
      if (message === undefined || !isDeepStrictEqual(message, this.wakeMessage(wake))) {
        this.pendingWakes.delete(id)
      }
    }
    const batch = JSON.stringify([...this.inbox.nextStep, ...this.inbox.nextTurn.slice(0, 1)].map(message => message.id))
    for (const message of pending) {
      const wake = this.pendingWakes.get(message.id)
      if (wake === undefined) continue
      wake.remaining ??= pending.length
      if (wake.remaining === 0 || wake.triedBatches.has(batch)) {
        this.loopCtx.logger.warn(`agent "${this.id}": waking input remains queued after rejected pre-step; another wake is required`)
        this.pendingWakes.delete(message.id)
        continue
      }
      wake.remaining -= 1
      wake.triedBatches.add(batch)
      return true
    }
    return false
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    const wakesBeforeClaim = new Map(this.pendingWakes)
    const claimed = this.inbox.claim(target, position.turn)
    const pendingUserTexts = extractPendingUserTexts(claimed)
    const assembly = await this.loopCtx.systemPrompt.assemble({
      ...assembleContextFor(this, signal),
      ...(pendingUserTexts.length > 0 ? { pendingUserTexts } : {}),
    })
    signal.throwIfAborted()
    const decision = await this.dispatch.waterfall(
      'agent/pre-step', { messages: claimed, ...position, signal },
      (): Promise<PreStepDecision> => {
        const sections = renderContextSections(assembly)
        const context = this.runtimeContext.project(joinContextSections(sections), sections)
        return Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: context === undefined ? claimed : [...claimed, context],
        })
      },
    )
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    for (const message of claimed) {
      const wake = wakesBeforeClaim.get(message.id)
      if (wake !== undefined && this.pendingWakes.get(message.id) === wake
        && isDeepStrictEqual(message, this.wakeMessage(wake))) this.pendingWakes.delete(message.id)
    }
    return { ...decision, assembly }
  }

  /** Canonical JSON strings for the latest logged header's tools, cached by frozen baseline identity. */
  private baselineToolJsons(baseline: EpochHeader): readonly string[] {
    if (this.cachedBaselineHeader !== baseline) {
      this.cachedBaselineHeader = baseline
      this.cachedBaselineToolJsons = (baseline.tools ?? []).map(tool => JSON.stringify(tool))
    }
    return this.cachedBaselineToolJsons
  }

  /** Whether `tools` matches `baseline.tools`, memoized per `(baseline, tools)` array identity. */
  private toolsMatchBaseline(baseline: EpochHeader, tools: readonly ToolSchema[]): boolean {
    if (this.cachedToolsCheck?.baseline === baseline && this.cachedToolsCheck.tools === tools) {
      return !this.cachedToolsCheck.changed
    }
    const expected = this.baselineToolJsons(baseline)
    if (tools.length !== expected.length) {
      this.cachedToolsCheck = { baseline, tools, changed: true }
      return false
    }
    let changed = false
    for (let i = 0; i < tools.length; i += 1) {
      if (JSON.stringify(tools[i]) !== expected[i]) {
        changed = true
        break
      }
    }
    this.cachedToolsCheck = { baseline, tools, changed }
    return !changed
  }

  /** Whether the assembled tool schemas differ from the logged request header's. */
  private toolsChanged(tools: PromptAssembly['tools']): boolean {
    const baseline = this.session.requestHeader()
    if (baseline === undefined) return false
    return !this.toolsMatchBaseline(baseline, tools)
  }

  /** Compare a newly constructed canonical header against the logged baseline reusing cached tool signatures. */
  private headerMatchesBaseline(baseline: EpochHeader, header: EpochHeader, tools: readonly ToolSchema[]): boolean {
    if (
      !callConfigEquals(baseline.config, header.config)
      || baseline.adapterDefaults?.reasoningEffort !== header.adapterDefaults?.reasoningEffort
      || baseline.adapterDefaults?.maxTokens !== header.adapterDefaults?.maxTokens
    ) return false
    return this.toolsMatchBaseline(baseline, tools)
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          phase.rejected = true
          turnEnds = { kind: 'blocked' }
          return false
        }
        if (turnEnds && decision.messages.length === 0) break
        // A removed waking message or an enter decision rewritten to empty
        // still owns the initial turn boundary, but it spends no model call.
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: 'completed' }
          break
        }
        signal.throwIfAborted()
        this.session.append('step/start', { turn, step })
        phase.step = step
        const toolRecovery = new ToolCallRecovery()
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) toolRecovery.observe(event)
        })
        try {
          // max-tokens is sticky: once any step hits the ceiling, later steps
          // that complete normally must not downgrade the turn outcome.
          const stepEnd = await this.step(decision)
          // max-tokens stays sticky: a later completed step must not
          // downgrade the turn outcome.
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
        } catch (error: unknown) {
          try {
            for (const event of toolRecovery.results()) {
              this.session.append('tool/result', event.data, {
                surfaceOp: 'append',
                ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
              })
            }
          } catch (recoveryError: unknown) {
            throw new AggregateError([error, recoveryError], 'Step failed and its pending tool results could not be recorded', { cause: error })
          }
          throw error
        } finally {
          stopRecovery()
          this.session.append('step/end', { turn, step })
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      // Every failure is structured: an `LlmError` keeps its facts, anything
      // else flattens to `errorChain` text under the `UNKNOWN` code.
      turnEnds = {
        kind: 'error',
        error: error instanceof LlmError
          ? error.failure
          : { message: errorChain(error), code: 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly } = decision
    const renderedPrompt = renderPrompt(assembly)
    let firstAttempt = true
    while (true) {
      const { config, preparedCall } = await this.prepareRequest(turn, step, signal)
      const pendingUserTexts = firstAttempt ? extractPendingUserTexts(decision.messages) : []
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal),
        ...(pendingUserTexts.length > 0 ? { pendingUserTexts } : {}),
      })
      const sections = renderContextSections(currentContext)
      const context = this.runtimeContext.project(joinContextSections(sections), sections)
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      const commits = this.systemPrompt.project(renderedPrompt, {
        inHistory: preparedCall?.systemPromptUpdate === 'in-history',
        startsSeries: startsRequestSeries
          || this.requestSurfaceGeneration !== this.session.surface.contentGeneration
          || (preparedCall?.toolUpdate === undefined && this.toolsChanged(assembly.tools)),
      })
      for (const { message, intent } of commits) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      let contextAdmitted = false
      if (firstAttempt) {
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' })
              contextAdmitted = true
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' })
          }
        }
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' })
      }
      firstAttempt = false
      const request = this.buildRequest(config, preparedCall, assembly.tools, { turn, step }, startsRequestSeries, signal)
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      let started = false
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          live.push(chunk)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: request.provider,
                    model: request.model,
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        throw error
      }
      try {
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          const action = await this.dispatch.waterfall(
            'agent/request-error', {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          signal.throwIfAborted()
          if (action?.kind !== 'retry') {
            throw new LlmError(finish.failure.message, finish.failure.code, finish.failure)
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        live.settle(
          'assistant/message',
          () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...live.usage === undefined ? {} : { usage: live.usage },
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq,
        )
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        const { concluded } = await executeToolCalls(
          this.loopCtx, turn, step, toolCalls, signal,
          context => this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context]),
        )
        return concluded ? { kind: 'completed' } : null
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  /** Resolve request config and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    signal: AbortSignal,
    maxOutputTokens?: number,
    preferLowReasoning?: boolean,
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }> {
    const { session } = this

    // A loop instance starts from its declared route, restoring only an explicit
    // effort owned by that exact model. Later steps re-resolve marked defaults.
    const persistedHeader = session.requestHeader()
    const persistedConfig = persistedHeader?.config
    const route = { provider: this.options.provider ?? '', model: this.options.model ?? '' }
    const persistedReasoningEffort = persistedConfig?.provider === route.provider
      && persistedConfig.model === route.model
      && persistedHeader?.adapterDefaults?.reasoningEffort !== true
      ? persistedConfig.reasoningEffort
      : undefined
    const reasoningEffort = this.options.reasoningEffort ?? persistedReasoningEffort
    const maxTokens = this.options.maxTokens
    const seedConfig = deepFreeze(structuredClone(
      this.requestHeaderLogged
        // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
        ? requestProposal(persistedHeader!)
        : {
          ...route,
          ...reasoningEffort === undefined ? {} : { reasoningEffort },
          ...maxTokens === undefined ? {} : { maxTokens },
        },
    ))
    let proposedConfig = await this.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (maxOutputTokens !== undefined) {
      proposedConfig = { ...proposedConfig, maxTokens: Math.min(proposedConfig.maxTokens ?? maxOutputTokens, maxOutputTokens) }
    }
    if (!proposedConfig.provider || !proposedConfig.model) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`)
    }
    const configure: ConfigureCall | undefined = preferLowReasoning === true
      ? (controls, modelInfo) => {
        const lowEffort = pickLowReasoningEffort(modelInfo)
        return lowEffort === undefined ? { ...controls } : { ...controls, reasoningEffort: lowEffort }
      }
      : undefined
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal, configure)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      config = proposedConfig
    }
    signal.throwIfAborted()
    return { config, ...preparedCall === undefined ? {} : { preparedCall } }
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !this.headerMatchesBaseline(baseline, header, tools)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools.filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? []).filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [...additions, ...removals] }),
          ...additions.length > 0 ? { headerSeq } : {},
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    // Delegated subagent forks omit inherited parent runtime-context snapshots so
    // non-inheritable parent runtime facts do not re-enter the subagent request.
    // Main sessions and user forks keep their snapshots append-only to preserve
    // the conversation KV prefix cache across dynamic state changes.
    const surfaceMessages = session.deriveSurfaceMessages()
    const isSubagent = session.header.origin === 'subagent'
    const boundaryMessages = surfaceMessages.filter(entry => entry.message.source.kind !== 'runtime-context'
      || !isSubagent
      || entry.seq >= session.inheritedEventCount).map(entry => entry.message)
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      messages: boundaryMessages,
      toolHistory: session.toolHistory(),
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
