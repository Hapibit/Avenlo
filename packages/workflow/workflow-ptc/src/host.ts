/** Workflow child ownership and progress over the shared sandboxed PTC executor. */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { PtcBindingFunction, PtcJsonValue, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { SessionId } from '@deepseek-ai/dsh-session'
import { parentAgentOptionsForDelegation, SubagentError } from '@deepseek-ai/dsh-subagent'
import type SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type { CapturedSubagentModelSelection } from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { assertNever, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkflowAgentActivity, WorkflowAgentEndInfo, WorkflowAgentInfo, WorkflowMeta, WorkflowResult, WorkflowRun, WorkflowRunId } from '@deepseek-ai/dsh-workflow'
import { WORKFLOW_GUEST_SOURCE } from './guest-source.ts'
import type { WorkflowProgress } from './guest-types.ts'
import { renderThrown } from './realm.ts'
import type { ExecutionObserver } from './runtime.ts'
import type { ChildStartRequest, WorkerInit } from './types.ts'

interface ChildRecord {
  readonly callId: number
  readonly run: SubagentActivation
  readonly settled: Promise<void>
  disposal?: Promise<void>
}

const GUEST_URL = `data:text/javascript,${encodeURIComponent(WORKFLOW_GUEST_SOURCE)}`
const PROGRAM = `const { runWorkflowGuest } = await import(${JSON.stringify(GUEST_URL)}); return await runWorkflowGuest(workflowHost);`

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('workflow binding requires an object')
  return value as Record<string, unknown>
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`workflow ${name} must be a string`)
  return value
}

function json(value: unknown): PtcJsonValue {
  const result = snapshotJsonValue(value)
  if (result === undefined) throw new Error('workflow binding value must be lossless JSON')
  return result as PtcJsonValue
}

function childRequest(value: unknown): ChildStartRequest {
  const request = object(value)
  const prompt = text(request.prompt, 'prompt')
  const provider = request.provider === undefined ? undefined : text(request.provider, 'provider')
  const model = request.model === undefined ? undefined : text(request.model, 'model')
  let schema: ObjectJsonSchema | undefined
  if (request.schema !== undefined) {
    const candidate = object(request.schema)
    assertObjectJsonSchema(candidate)
    schema = candidate
  }
  return {
    prompt,
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...schema === undefined ? {} : { schema },
  }
}

function agentInfo(value: unknown): WorkflowAgentInfo {
  const info = object(value)
  if (!Number.isSafeInteger(info.seq) || (info.seq as number) < 1) throw new Error('workflow agent sequence must be a positive integer')
  return {
    seq: info.seq as number,
    label: text(info.label, 'agent label'),
    childId: SessionId(text(info.childId, 'child id')),
    ...info.phase === undefined ? {} : { phase: text(info.phase, 'agent phase') },
  }
}

function progress(value: unknown): WorkflowProgress {
  const event = object(value)
  switch (event.type) {
    case 'phase': return { type: 'phase', title: text(event.title, 'phase') }
    case 'log': return { type: 'log', message: text(event.message, 'log') }
    case 'agent-start': return { type: 'agent-start', info: agentInfo(event.info) }
    case 'agent-end': {
      const info = object(event.info)
      if (info.outcome !== 'completed' && info.outcome !== 'failed' && info.outcome !== 'cancelled') throw new Error('invalid workflow agent outcome')
      return { type: 'agent-end', info: { ...agentInfo(info), outcome: info.outcome } }
    }
    default: throw new Error('invalid workflow progress event')
  }
}

function progressBatch(value: unknown): WorkflowProgress[] {
  if (!Array.isArray(value)) throw new Error('workflow progress requires an array of events')
  return value.map(progress)
}

function workflowActivity(value: unknown, agentsStarted: number): WorkflowAgentActivity {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid workflow agent activity')
  const activity = object(value)
  const { failed, incomplete } = activity
  if (typeof failed !== 'number' || !Number.isSafeInteger(failed) || failed < 0 || failed > agentsStarted
    || typeof incomplete !== 'number' || !Number.isSafeInteger(incomplete) || incomplete < 0 || incomplete > agentsStarted) {
    throw new Error('invalid workflow agent activity')
  }
  return { failed, incomplete }
}

function workflowResult(value: unknown): WorkflowResult {
  const result = object(value)
  if (result.stopReason !== 'completed' && result.stopReason !== 'error' && result.stopReason !== 'cancelled') throw new Error('invalid workflow stop reason')
  if (!Number.isSafeInteger(result.agentsStarted) || (result.agentsStarted as number) < 0) throw new Error('invalid workflow agent count')
  if (!Object.hasOwn(result, 'value')) throw new Error('workflow result is missing its value')
  const agentActivity = result.agentActivity === undefined
    ? undefined
    : workflowActivity(result.agentActivity, result.agentsStarted as number)
  if (result.stageFailures !== undefined
    && (!Number.isSafeInteger(result.stageFailures) || (result.stageFailures as number) < 0)) {
    throw new Error('invalid workflow stage failure count')
  }
  return {
    value: result.value,
    stopReason: result.stopReason,
    agentsStarted: result.agentsStarted as number,
    ...agentActivity === undefined ? {} : { agentActivity },
    ...result.stageFailures === undefined ? {} : { stageFailures: result.stageFailures as number },
    ...result.error === undefined ? {} : { error: text(result.error, 'error') },
  }
}

/**
 * Salvage the guest-observed stage-failure count from a terminal value that
 * settled before cancellation was observed. Cancellation still owns the stop
 * reason; a malformed value contributes no observation.
 */
function observedStageFailures(value: PtcJsonValue): number | undefined {
  try {
    return workflowResult(value).stageFailures
  } catch {
    return undefined
  }
}

/**
 * Holder-owned workflow. Cancellation stops the program immediately; settlement waits for
 * its managed process and every admitted child startup/disposal. Engine unload does not
 * invalidate the captured runtime or subagent handles.
 */
export class PtcWorkflowRun implements WorkflowRun {
  readonly result: Promise<WorkflowResult>
  private readonly controller = new AbortController()
  private readonly children = new Map<number, ChildRecord>()
  private readonly activeChildren = new Set<Promise<void>>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly liveAgents = new Map<number, WorkflowAgentInfo>()
  private started = 0
  private cleanupFailures = 0
  private terminal = false
  private cancelReason: string | undefined
  private disposed: Promise<void> | undefined
  private readonly externalAbort: () => void
  private readonly cwd: Promise<string>

  constructor(
    private readonly ctx: Context,
    private readonly subagents: SubagentRuntime,
    private readonly runtime: PtcRuntime,
    readonly id: WorkflowRunId,
    readonly meta: WorkflowMeta,
    private readonly parent: Agent,
    private readonly init: WorkerInit,
    private readonly provider: string,
    private readonly policy: SandboxExecutionPolicy,
    private readonly modelSelection: CapturedSubagentModelSelection | undefined,
    private readonly llm: LlmRuntime | undefined,
    private readonly observer: ExecutionObserver,
    private readonly signal?: AbortSignal,
  ) {
    this.externalAbort = () => { this.cancel('workflow signal aborted') }
    if (signal?.aborted) this.externalAbort()
    else signal?.addEventListener('abort', this.externalAbort, { once: true })
    this.cwd = ctx.workingDirectory.ensure(parent, this.controller.signal)
    // Consumers attach durable run recording after start() returns.
    this.result = Promise.resolve().then(() => this.drive())
  }

  /**
   * Stop the script and abort pending and published children.
   * @param reason - Human-readable cancellation cause; the first request wins.
   */
  cancel(reason = 'workflow cancelled'): void {
    if (this.terminal || this.cancelReason !== undefined) return
    this.cancelReason = reason
    this.controller.abort(reason)
    for (const record of this.children.values()) void this.disposeChild(record)
  }

  /**
   * Cancel unfinished work and await the program and child cleanup.
   * @returns One shared completion promise for repeated disposal calls.
   */
  dispose(): Promise<void> {
    this.cancel('workflow disposed')
    this.disposed ??= this.result.then(() => {})
    return this.disposed
  }

  private requireActive(): void {
    this.controller.signal.throwIfAborted()
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task)
    void task.then(() => { this.pending.delete(task) }, () => { this.pending.delete(task) })
    return task
  }

  private bindings(): Record<string, PtcBindingFunction> {
    return {
      begin: () => { this.requireActive(); return Promise.resolve(json(this.init)) },
      startChild: value => this.track(this.startChild(childRequest(value))),
      childResult: value => this.track(this.childResult(this.child(value))),
      disposeChild: async (value) => { await this.disposeChild(this.child(value)); return null },
      progress: (value) => {
        for (const event of progressBatch(value)) this.onProgress(event)
        return Promise.resolve(null)
      },
    }
  }

  private child(value: unknown): ChildRecord {
    this.requireActive()
    const callId = object(value).callId
    if (!Number.isSafeInteger(callId)) throw new Error('workflow child call id must be an integer')
    const record = this.children.get(callId as number)
    if (record === undefined) throw new Error('workflow child call is not active')
    return record
  }

  private async waitForChildBackpressure(attempt: number): Promise<void> {
    const signal = this.controller.signal
    signal.throwIfAborted()
    if (this.activeChildren.size > 0) {
      const aborted = Promise.withResolvers<never>()
      const onAbort = (): void => { aborted.reject(signal.reason) }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await Promise.race([...this.activeChildren, aborted.promise])
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
      return
    }
    // No child of this run is active locally (slots held elsewhere): wait with bounded backoff.
    const delayMs = Math.min(500, 50 * 2 ** Math.min(attempt, 4))
    await sleep(delayMs, undefined, { signal })
  }

  private async startChild(request: ChildStartRequest): Promise<PtcJsonValue> {
    this.requireActive()
    const callId = ++this.started
    const cwd = await this.cwd
    this.requireActive()
    let agentOptions: AgentOptions | undefined
    if (request.provider !== undefined || request.model !== undefined) {
      if (this.modelSelection === undefined) {
        throw new Error('child model selection is disabled for this Session or preset')
      }
      if (this.ctx.get('agents')?.get(this.parent.id) !== this.parent) {
        throw new Error('child model selection requires the exact live parent agent')
      }
      if (this.llm === undefined) {
        throw new Error('cannot resolve the selected child LLM route because the `llm` service is unavailable')
      }
      const backend = this.subagents.getProvider(this.provider)
      if (backend === undefined) throw new Error(`no subagent provider registered for "${this.provider}"`)
      if (!backend.capabilities.agentOptions) {
        throw new Error(`subagent provider "${this.provider}" does not support child agentOptions`)
      }
      const parentOptions = parentAgentOptionsForDelegation(this.parent)
      agentOptions = await this.modelSelection.select(request, parentOptions, backend.agentRouteDefaults, this.llm, this.controller.signal)
      this.requireActive()
      if (this.subagents.getProvider(this.provider) !== backend) {
        throw new Error(`subagent provider "${this.provider}" changed while resolving the child LLM route; retry the delegation`)
      }
      const currentParent = parentAgentOptionsForDelegation(this.parent)
      if (currentParent.provider !== parentOptions.provider || currentParent.model !== parentOptions.model
        || currentParent.reasoningEffort !== parentOptions.reasoningEffort) {
        throw new Error('parent LLM route changed while resolving the child route; retry the delegation')
      }
    }
    let run: SubagentActivation
    for (let attempt = 0; ; ) {
      this.requireActive()
      try {
        run = await this.subagents.startActivation({
          provider: this.provider,
          label: `${this.meta.name} child ${callId}`,
          delivery: 'caller',
          signal: this.controller.signal,
          request: {
            cwd,
            prompt: [{ type: 'text', text: request.prompt }],
            parent: this.parent,
            ...request.schema === undefined ? {} : { outputSchema: request.schema },
            ...agentOptions === undefined ? {} : { agentOptions },
          },
        })
        break
      } catch (error: unknown) {
        if (!(error instanceof SubagentError) || error.code !== 'ACTIVATION_LIMIT_REACHED') throw error
        const hadActiveChild = this.activeChildren.size > 0
        await this.waitForChildBackpressure(attempt)
        attempt = hadActiveChild ? 0 : attempt + 1
      }
    }
    const settled = run.result.then(() => undefined, () => undefined)
    const record: ChildRecord = { callId, run, settled }
    this.children.set(callId, record)
    // A provider can publish after the signal fired while startup was pending.
    if (this.controller.signal.aborted) {
      await this.disposeChild(record)
      throw new Error('workflow child started after cancellation')
    }
    this.activeChildren.add(settled)
    void settled.finally(() => { this.activeChildren.delete(settled) })
    return { callId, childId: run.childId }
  }

  private async childResult(record: ChildRecord): Promise<PtcJsonValue> {
    const signal = this.controller.signal
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await Promise.race([record.run.result, aborted.promise])
      return json({
        output: result.output,
        stopReason: result.stopReason,
        ...result.structured === undefined ? {} : { structured: result.structured },
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private disposeChild(record: ChildRecord): Promise<void> {
    record.disposal ??= Promise.resolve().then(() => record.run.dispose()).catch((error: unknown) => {
      this.cleanupFailures += 1
      this.ctx.logger.warn(`workflow-ptc: child dispose failed: ${renderThrown(error)}`)
    }).finally(() => {
      this.activeChildren.delete(record.settled)
      this.children.delete(record.callId)
    })
    return record.disposal
  }

  private onProgress(event: WorkflowProgress): void {
    this.requireActive()
    switch (event.type) {
      case 'phase': this.observer.phase(event.title); break
      case 'log': this.observer.log(event.message); break
      case 'agent-start':
        this.liveAgents.set(event.info.seq, event.info)
        this.observer.agentStart(event.info)
        break
      case 'agent-end': this.endAgent(event.info); break
      /* v8 ignore next -- progress() validates the closed message union before dispatch. */
      default: assertNever(event, 'workflow progress')
    }
  }

  private endAgent(info: WorkflowAgentEndInfo): void {
    if (!this.liveAgents.delete(info.seq)) return
    this.observer.agentEnd(info)
  }

  private cancelled(stageFailures?: number): WorkflowResult {
    return {
      value: null,
      stopReason: 'cancelled',
      error: `workflow run cancelled: ${this.cancelReason}`,
      agentsStarted: this.started,
      ...stageFailures === undefined ? {} : { stageFailures },
    }
  }

  private async drive(): Promise<WorkflowResult> {
    let result: WorkflowResult
    let runtimeStarted = false
    try {
      const cwd = await this.cwd
      this.requireActive()
      if (this.runtime.sandboxMode === undefined && this.policy.mode !== 'danger-full-access') {
        throw new Error(`workflow runtime cannot enforce the ${this.policy.mode} file policy`)
      }
      const spec = this.runtime.resolve({
        program: this.runtime.programFormat === 'repl' ? `await (async () => {\n${PROGRAM}\n})()` : PROGRAM,
        bindings: [{ global: 'workflowHost', functions: this.bindings() }],
        cwd,
        ...this.runtime.sandboxMode === undefined ? {} : { sandboxPolicy: this.policy },
        timeoutMs: null,
        signal: this.controller.signal,
      })
      runtimeStarted = true
      const outcome = await this.runtime.run(spec)
      runtimeStarted = false
      const runtimeCleanupFailures = outcome.cleanupFailures ?? 0
      if (runtimeCleanupFailures > 0) this.cleanupFailures += runtimeCleanupFailures
      this.terminal = true
      if (this.cancelReason !== undefined) {
        // A value that settled before cancellation was observed still carries
        // the guest's stage-failure count; the stop reason stays cancelled.
        result = this.cancelled(outcome.value === undefined ? undefined : observedStageFailures(outcome.value))
      } else if (outcome.error !== undefined) result = { value: null, stopReason: 'error', error: `workflow execution failed (${outcome.error.kind}): ${outcome.error.message}`, agentsStarted: this.started }
      else result = workflowResult(outcome.value)
    } catch (error: unknown) {
      if (runtimeStarted) this.cleanupFailures += 1
      this.terminal = true
      result = this.cancelReason === undefined
        ? { value: null, stopReason: 'error', error: renderThrown(error), agentsStarted: this.started }
        : this.cancelled()
    } finally {
      this.terminal = true
      this.signal?.removeEventListener('abort', this.externalAbort)
      this.controller.abort('workflow settled')
      // Disposing published children releases binding waits; pending starts may publish more.
      for (const record of this.children.values()) void this.disposeChild(record)
      while (this.pending.size > 0) await Promise.allSettled([...this.pending])
      await Promise.all([...this.children.values()].map(record => this.disposeChild(record)))
      this.children.clear()
      for (const info of this.liveAgents.values()) this.endAgent({ ...info, outcome: 'cancelled' })
    }
    return { ...result, cleanupFailures: this.cleanupFailures }
  }
}
