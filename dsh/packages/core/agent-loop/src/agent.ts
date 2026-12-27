/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  ModelSelection,
  ModelSelectionProjectionState,
  InboxTarget,
  PreStepDecision,
  ReasoningEffortSource,
  RequestFinishAction,
  SourcedAgentOptions,
  SourcedModelSelection,
  StepEffortOverride,
  StepEffortResolver,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import type {
  ConfigureCall,
  GenerateOptions,
  LlmCallConfig,
  LlmCallConfigAdapterDefaults,
  LlmModelReasoningInfo,
  Message,
  PreparedLlmCall,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  createAssistantMessage,
  createDeveloperMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
import { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { Context } from '@deepseek-ai/cordis'
import { ReactLoopInbox, type InboxProjectionState } from './inbox.ts'
import {
  RuntimeContextProjection,
  classifyUserMessageSource,
  isAuxiliaryUserMessageSource,
  isHumanUserMessageSource,
  isRuntimeContextSource,
} from './runtime-context.ts'
export {
  classifyUserMessageSource,
  isAuxiliaryUserMessageSource,
  isHumanUserMessageSource,
  isRuntimeContextSource,
}
import { AssistantStreamAttempt } from './assistant-stream.ts'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxProjectionState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
    selection: Readonly<SourcedModelSelection>
    /** Optional non-deprecated ephemeral reasoning-effort override attached on `agent/pre-step`. */
    ephemeralEffort?: StepEffortOverride | StepEffortResolver
    /** Entries the step declared; its tool batch and program calls execute only these. */
    toolStep: ToolStep
  }

/** Reasoning effort identifiers that disable model thinking. */
const OFF_REASONING_EFFORTS: ReadonlySet<string> = new Set(['off', 'none'])

/** Ordered fallback preferences when clamping a canonical target effort against an adapter's supported non-off levels. */
const EFFORT_FALLBACK_ORDER: Readonly<Record<string, readonly string[]>> = {
  minimal: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  low: ['low', 'minimal', 'medium', 'high', 'xhigh', 'max'],
  medium: ['medium', 'high', 'low', 'max', 'xhigh', 'minimal'],
  high: ['high', 'max', 'xhigh', 'medium', 'low', 'minimal'],
  xhigh: ['xhigh', 'max', 'high', 'medium', 'low', 'minimal'],
  max: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'],
}

/** Validated single-step ephemeral reasoning-effort override applied to one prepared call. */
interface EphemeralEffortOverride {
  readonly effort: ReasoningEffortId
  readonly reason: string
  /** Adapter's declared default effort before applying the ephemeral override, if any. */
  readonly baselineDefaultEffort?: ReasoningEffortId
}

/** Resolved call configuration, adapter binding, and optional ephemeral effort override for one step attempt. */
interface PreparedRequest {
  readonly config: LlmCallConfig
  readonly preparedCall?: PreparedLlmCall
  readonly selection: Readonly<ModelSelection>
  readonly ephemeralOverride?: EphemeralEffortOverride
}

/**
 * Validate and clamp a listener-supplied ephemeral reasoning effort against the
 * captured adapter's declared reasoning capabilities without flipping thinking
 * from off to on or bypassing an active explicit user effort lock.
 * Single-step downgrade to `'off'` / `'none'` is allowed when the adapter declares
 * an off-effort level.
 */
function resolveEphemeralReasoningEffort(
  requestedEffort: ReasoningEffortId,
  selectionEffort: ReasoningEffortId | undefined,
  selectionEffortSource: ReasoningEffortSource | undefined,
  preserveExplicitEffort: boolean,
  reasoning: LlmModelReasoningInfo | undefined,
): ReasoningEffortId | undefined {
  if (typeof requestedEffort !== 'string' || requestedEffort.length === 0) return undefined
  const isExplicitEffortLock = selectionEffort !== undefined
    && selectionEffortSource !== 'default'
    && selectionEffortSource !== 'auto'
  if (preserveExplicitEffort && isExplicitEffortLock) return undefined
  if (reasoning === undefined || reasoning.efforts.length === 0) return undefined
  const baselineEffort = selectionEffort ?? reasoning.defaultEffort
  if (baselineEffort !== undefined && OFF_REASONING_EFFORTS.has(baselineEffort)) return undefined
  if (OFF_REASONING_EFFORTS.has(requestedEffort)) {
    const offEfforts = reasoning.efforts
      .map(entry => entry.id)
      .filter(id => OFF_REASONING_EFFORTS.has(id))
    if (offEfforts.length === 0) return undefined
    return offEfforts.includes(requestedEffort) ? requestedEffort : offEfforts[0]
  }
  const activeEfforts = reasoning.efforts
    .map(entry => entry.id)
    .filter(id => !OFF_REASONING_EFFORTS.has(id))
  if (activeEfforts.length === 0) return undefined
  if (activeEfforts.includes(requestedEffort)) return requestedEffort
  const fallbackOrder = EFFORT_FALLBACK_ORDER[requestedEffort]
  if (fallbackOrder !== undefined) {
    for (const candidate of fallbackOrder) {
      const match = activeEfforts.find(id => id === candidate)
      if (match !== undefined) return match
    }
  }
  return activeEfforts.at(-1)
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
  readonly model: AgentModel
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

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
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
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

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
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

  wake(): void {
    if (!this.inbox.hasPending || this.lifetimeSignal.aborted) return
    this.wakeDriver(this.phase.kind !== 'idle' && this.phase.abort.signal.aborted)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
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
    if (this.lifetimeSignal.aborted) return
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
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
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
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    const claimed = this.inbox.claim(target, position.turn)
    const selection = this.model.current()
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
    }
    const toolStep = ToolStep.capture(this.loopCtx.tools, this)
    const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolStep })
    signal.throwIfAborted()
    const decision = await this.dispatch.waterfall(
      'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
      (): Promise<PreStepDecision> => {
        const sections = renderContextSections(assembly)
        const context = this.runtimeContext.project(sections)
        return Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: context === undefined ? claimed : [...claimed, context],
        })
      },
    )
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    const ephemeralEffort = 'ephemeralEffort' in decision
      ? (decision as { readonly ephemeralEffort?: StepEffortOverride | StepEffortResolver }).ephemeralEffort
      : undefined
    return {
      ...decision,
      assembly,
      selection,
      toolStep,
      ...ephemeralEffort === undefined ? {} : { ephemeralEffort },
    }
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
          turnEnds = { kind: 'blocked' }
          return false
        }
        if (turnEnds && decision.messages.length === 0) break
        // A removed waking message or an enter decision rewritten to empty
        // still owns the initial turn boundary, but it spends no model call.
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: 'completed' }
          return false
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
      // Every failure is structured: an `LlmError` keeps its facts, and
      // anything else flattens to `errorChain` text under the `UNKNOWN` code.
      turnEnds = cause === undefined
        ? {
          kind: 'error',
          error: error instanceof LlmError
            ? error.failure
            : { message: errorChain(error), code: 'UNKNOWN' },
        }
        : { kind: 'aborted', reason: cause }
      // Before `turn/end` settles the claim, the inbox returns it unless the queue was cleared.
      try {
        this.inbox.returnClaims()
      } catch (returnError: unknown) {
        // kick() contains only reported failures; the original error is in `turn/end`.
        this.throwError(returnError)
      }
      if (cause !== undefined) throw error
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
    let firstAttempt = true
    while (true) {
      const prepared = await this.prepareRequest(turn, step, decision.selection, signal, decision.ephemeralEffort)
      const { config, preparedCall } = prepared
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal), modelSelection: decision.selection,
      })
      const sections = renderContextSections(currentContext)
      const context = this.runtimeContext.project(sections)
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      let contextAdmitted = false
      // A retry writes only the rebuild that an intervening compaction requires.
      for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      if (firstAttempt) {
        for (const message of decision.messages) {
          if (isRuntimeContextSource(message.source)) {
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
      const request = this.buildRequest(prepared, assembly.tools, { turn, step }, startsRequestSeries, signal)
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      let started = false
      let action: RequestFinishAction
      try {
        const startTime = Date.now()
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          live.push(chunk)
        }
        const endTime = Math.max(startTime, Date.now())
        signal.throwIfAborted()
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
        }
        action = await this.dispatch.waterfall(
          'agent/request-finish', {
            turn,
            step,
            attemptId: live.attemptId,
            config,
            reason: finish,
            ...live.usage === undefined ? {} : { usage: live.usage },
            startTime,
            endTime,
            retryPolicy: preparedCall?.retryPolicy,
            signal,
          },
          () => Promise.resolve<RequestFinishAction>(undefined),
        )
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started || live.ended) throw error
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
        if (action?.kind === 'retry') {
          if (!live.ended) {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
          signal.throwIfAborted()
          await action.beforeResend?.()
          signal.throwIfAborted()
          continue
        }
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)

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
        const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
        try {
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls, signal, agent: this, log: { turn, step },
            maxParallelToolCalls, toolStep: decision.toolStep,
          })
          for (const context of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          return result.concluded ? { kind: 'completed' } : null
        } catch (error: unknown) {
          if (!(error instanceof ToolBatchExecutionError)) throw error
          for (const context of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          throw error.cause
        }
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  /** Resolve request config for the step's selection and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<SourcedModelSelection>,
    signal: AbortSignal,
    preStepEffort?: StepEffortOverride | StepEffortResolver,
  ): Promise<PreparedRequest> {
    const { session } = this

    // A loop instance seeds output controls from its options until it logs its
    // own header; later steps re-resolve marked defaults.
    const maxTokens = this.options.maxTokens
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
      ? requestProposal(session.requestHeader()!)
      : maxTokens === undefined ? {} : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    const { effortSource: selectionEffortSource, ...routeSelection } = selection
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...routeSelection }))
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) {
      throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposedConfig.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    const {
      ephemeralReasoningEffort: requestEphemeralEffort,
      ephemeralReasoningReason: requestEphemeralReason,
      preserveExplicitEffort: requestPreserveExplicitEffort,
      ...baseProposedConfig
    } = proposedConfig
    let resolvedStepOverride: StepEffortOverride | undefined
    if (requestEphemeralEffort === undefined) {
      const candidate = preStepEffort ?? (this.options as SourcedAgentOptions).resolveStepEffort
      if (typeof candidate === 'function') {
        resolvedStepOverride = await candidate({ agent: this, turn, step, modelSelection: selection, signal })
        signal.throwIfAborted()
      } else {
        resolvedStepOverride = candidate
      }
    }
    const requestedEphemeralEffort = requestEphemeralEffort ?? resolvedStepOverride?.effort
    const requestedEphemeralReason = requestEphemeralEffort !== undefined
      ? requestEphemeralReason
      : resolvedStepOverride?.reason
    const preserveExplicitEffort = (requestEphemeralEffort !== undefined
      ? requestPreserveExplicitEffort
      : resolvedStepOverride?.preserveExplicitEffort) ?? true
    let ephemeralOverride: EphemeralEffortOverride | undefined
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      const configure: ConfigureCall | undefined = requestedEphemeralEffort === undefined
        ? undefined
        : (callControls, modelInfo) => {
          const clampedEffort = resolveEphemeralReasoningEffort(
            requestedEphemeralEffort,
            selection.reasoningEffort,
            selectionEffortSource,
            preserveExplicitEffort,
            modelInfo.reasoning,
          )
          if (clampedEffort === undefined) return callControls
          const baselineDefaultEffort = modelInfo.reasoning?.defaultEffort
          ephemeralOverride = {
            effort: clampedEffort,
            reason: typeof requestedEphemeralReason === 'string' ? requestedEphemeralReason : 'ephemeral-override',
            ...baselineDefaultEffort === undefined ? {} : { baselineDefaultEffort },
          }
          return { ...callControls, reasoningEffort: clampedEffort }
        }
      preparedCall = await this.loopCtx.llm.prepareCall(baseProposedConfig, signal, configure)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      ephemeralOverride = undefined
      config = baseProposedConfig
    }
    signal.throwIfAborted()
    return {
      config,
      selection,
      ...preparedCall === undefined ? {} : { preparedCall },
      ...ephemeralOverride === undefined ? {} : { ephemeralOverride },
    }
  }

  /** Build canonical header config and adapter defaults, isolating ephemeral effort from durable header state. */
  private resolveHeaderEnvelope(
    prepared: PreparedRequest,
    baseline: EpochHeader | undefined,
  ): { headerConfig: LlmCallConfig; headerAdapterDefaults: LlmCallConfigAdapterDefaults | undefined } {
    const { config, preparedCall, selection, ephemeralOverride } = prepared
    if (ephemeralOverride === undefined) {
      return {
        headerConfig: config,
        headerAdapterDefaults: preparedCall?.adapterDefaults,
      }
    }
    const { reasoningEffort: _ephemeralEffort, ...configWithoutEffort } = config
    const baseDefaults = preparedCall?.adapterDefaults
    if (selection.reasoningEffort !== undefined) {
      return {
        headerConfig: { ...configWithoutEffort, reasoningEffort: selection.reasoningEffort },
        headerAdapterDefaults: baseDefaults?.maxTokens === true ? { maxTokens: true } : undefined,
      }
    }
    if (
      baseline !== undefined
      && baseline.config.provider === config.provider
      && baseline.config.model === config.model
      && baseline.adapterDefaults?.reasoningEffort === true
      && ephemeralOverride.baselineDefaultEffort !== undefined
      && baseline.config.reasoningEffort === ephemeralOverride.baselineDefaultEffort
    ) {
      return {
        headerConfig: { ...configWithoutEffort, reasoningEffort: ephemeralOverride.baselineDefaultEffort },
        headerAdapterDefaults: {
          ...baseDefaults?.maxTokens === true ? { maxTokens: true } : {},
          reasoningEffort: true,
        },
      }
    }
    return {
      headerConfig: configWithoutEffort,
      headerAdapterDefaults: baseDefaults?.maxTokens === true ? { maxTokens: true } : undefined,
    }
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    prepared: PreparedRequest,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): GenerateOptions {
    const { config, preparedCall, ephemeralOverride } = prepared
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const baseline = this.session.requestHeader()
    const { headerConfig, headerAdapterDefaults } = this.resolveHeaderEnvelope(prepared, baseline)
    const header = canonicalHeader({
      config: headerConfig,
      ...headerAdapterDefaults === undefined ? {} : { adapterDefaults: headerAdapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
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
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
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
    if (ephemeralOverride !== undefined) {
      session.append('request/effort-override', {
        turn: position.turn,
        step: position.step,
        effort: ephemeralOverride.effort,
        reason: ephemeralOverride.reason,
      })
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    const boundaryMessages = this.runtimeContext.filterRequestMessages(session)
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const dispatchConfig = preparedCall?.config ?? config
    const request = markAgentLoopRequest(Object.freeze({
      ...dispatchConfig,
      messages: boundaryMessages,
      toolHistory: session.toolHistory(),
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}
