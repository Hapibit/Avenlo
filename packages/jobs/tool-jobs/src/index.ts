/**
 * Model-facing `job_output`, `job_list`, and `job_kill` tools over
 * `ctx.jobs`. Loading the plugin attaches the controller required by
 * producers. It also delivers completions the model has not already
 * collected to the owning agent: injected into a busy owner's next step, or
 * opening a turn on an idle one under the default `wakeup` delivery, unbounded
 * unless `maxConsecutiveWakes` caps it per owner.
 * @module @deepseek-ai/dsh-tool-jobs
 */

import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { JobId, createJobCompletionMessage } from '@deepseek-ai/dsh-jobs'
import type { JobRead } from '@deepseek-ai/dsh-jobs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import { publicJob, renderModelDelta, statusLine } from './render.ts'
import type { PublicJobSnapshot } from './render.ts'

export const name = 'tool-jobs'
export const inject = ['tools', 'jobs', 'systemPrompt']

/**
 * How an uncollected completion reaches an owner that is already idle: `wakeup`
 * opens a turn for it, `quiet` leaves it pending until something else wakes the
 * owner. A busy owner is injected either way.
 */
export type CompletionDelivery = 'quiet' | 'wakeup'

/** Configures bounded `job_output` waits and completion-notice delivery. */
export interface Config {
  /** Wait duration applied when `job_output` sets `wait` without `timeout_ms` (default 30s). */
  waitTimeoutMs?: number
  /** Hard cap on any single wait; a larger model-supplied `timeout_ms` is clamped down to it (default 10min). */
  maxWaitTimeoutMs?: number
  /** Whether a completion opens a turn on an idle owner (default `wakeup`). */
  completionDelivery?: CompletionDelivery
  /**
   * Turns one owner may have opened by completion wakes before the next
   * notice degrades to injection, reset by any user-authored input. Absent by
   * default: every idle completion wakes its owner. Set it to bound the
   * self-exciting chain where a woken turn starts the job whose completion
   * wakes it again, at the cost of notices past the cap waiting silently for
   * the next user input.
   */
  maxConsecutiveWakes?: number
}

export const Config: z<Config> = z.object({
  waitTimeoutMs: z.number().min(1).default(30_000),
  maxWaitTimeoutMs: z.number().min(1).default(600_000),
  completionDelivery: z.union(['quiet', 'wakeup'] as const).default('wakeup'),
  maxConsecutiveWakes: z.number().min(1),
})

/** Shared schema for job-control outputs. */
const PUBLIC_JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    label: { type: 'string', required: true },
    status: {
      type: 'string',
      required: true,
      enum: ['running', 'stopping', 'completed', 'killed', 'failed'],
    },
    detail: { type: 'string' },
    startedAt: { type: 'integer', required: true },
    finishedAt: { type: 'integer' },
  },
} as const

const encoder = new TextEncoder()

function retainTail(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'tail', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}


function fitWithSuffix(
  content: string,
  suffix: string,
  maxBytes: number | undefined,
  omitted: string,
): string {
  const complete = `${content}${suffix}`
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const fixed = `${content.endsWith(omitted.trimStart()) ? '' : omitted}${suffix}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes >= maxBytes) return retainTail(fixed, maxBytes)
  return `${retainTail(content, maxBytes - fixedBytes)}${fixed}`
}


function rawSingleText(content: readonly ContentBlock[]): string | undefined {
  if (content.length !== 1) return undefined
  const block = content[0]
  if (block?.type !== 'text') return undefined
  return block.text
}

function boundSingleText(content: readonly ContentBlock[], maxBytes: number): ContentBlock[] | undefined {
  const text = rawSingleText(content)
  if (text === undefined) return undefined
  return [{
    type: 'text',
    text: fitWithSuffix(text, '', maxBytes, '\n[result truncated]'),
  }]
}

/** The producer's cap for the job a `job_output` or `job_kill` call names, when it is visible to the caller. */
function visibleOutputLimit(ctx: Context, exec: ToolExecution): number | undefined {
  if (exec.name !== 'job_output' && exec.name !== 'job_kill') return undefined
  const jobId = (exec.arguments as { job_id?: unknown } | null | undefined)?.job_id
  if (typeof jobId !== 'string' || jobId.length === 0) return undefined
  return ctx.jobs.list(exec.agent?.id).find(job => job.id === jobId)?.outputLimitBytes
}

/** Validate the non-empty constraint that ParameterSchemaSpec cannot express. */
function validateJobId(value: string): JobId {
  if (value.length === 0) {
    throw new Error(`invalid job_id: expected a non-empty string, got ${JSON.stringify(value)}`)
  }
  return JobId(value)
}

/** Pending presentation shared by the three generic job controls. */
function presentJobCall(title: string, kind: 'read' | 'execute', rawInput?: string): GenericCallView {
  return { card: 'generic', title, kind, ...rawInput !== undefined ? { rawInput } : {} }
}

/** The owning session type, without importing the session package for one alias. */
type AgentSession = Agent['session']

/**
 * One `job_output` read whose tool result has not been accepted yet. The
 * registry cursor advances only after the result is observably accepted: the
 * durable `tool/result` append for an agent-loop call, or the tools pipeline
 * itself for a caller that never appends.
 */
interface StagedRead {
  readonly token: object
  readonly exec: ToolExecution
  readonly session: AgentSession | undefined
  /** `exec.callId`, matched against the durable `tool/result` message's id. */
  readonly callId: string
  /** Authoritative value returned by `job_output.execute` for this staged read. */
  readonly expectedValue: { readonly text: string; readonly job: PublicJobSnapshot }
  /** Canonical rendered text before output-limit truncation or post-execute hooks. */
  readonly canonicalText: string
  /** Exact final content expected to reach the model when policy leaves canonical delivery intact. */
  expectedContent: ContentBlock[] | undefined
  timer: ReturnType<typeof setTimeout> | undefined
}

/** Canonical text projection shared by `job_output` rendering, finalization, and commit verification. */
function renderJobOutputText(value: { readonly text: string; readonly job: PublicJobSnapshot }): string {
  const body = value.text.length > 0 ? value.text : '(no new output)'
  const separator = body.endsWith('\n') ? '' : '\n'
  return `${body}${separator}${statusLine(value.job)}`
}

/** The consuming read as the model sees it: the delta, then the result once, then the status line. */
function readBody(read: JobRead): { text: string; job: PublicJobSnapshot } {
  const delta = renderModelDelta(read.chunks, read.lossy, read.job.output.spillPaths ?? [])
  const text = read.result === undefined
    ? delta
    : `${delta}${delta.length > 0 && !delta.endsWith('\n') ? '\n' : ''}${read.result}`
  return { text, job: publicJob(read.job) }
}

export function apply(ctx: Context, config: Config): void {
  const waitDefault = config.waitTimeoutMs ?? 30_000
  const waitCap = config.maxWaitTimeoutMs ?? 600_000
  const delivery = config.completionDelivery ?? 'wakeup'
  const wakeBudget = config.maxConsecutiveWakes

  // Turns this plugin opened on each owner since that owner last consumed
  // human input. Keyed by the exact Agent, so a same-session replacement
  // starts with a full budget.
  const spentWakes = new WeakMap<Agent, number>()
  if (waitDefault > waitCap) {
    throw new Error(`tool-jobs: waitTimeoutMs (${waitDefault}) exceeds maxWaitTimeoutMs (${waitCap})`)
  }
  // A budget is a count of turns: a fraction never names a turn, and
  // `Infinity` would spell an "unbounded" that omitting the field already means.
  if (wakeBudget !== undefined && !Number.isSafeInteger(wakeBudget)) {
    throw new Error(`tool-jobs: maxConsecutiveWakes (${wakeBudget}) must be a whole number of turns`)
  }
  // Nothing spends the budget under quiet delivery or without a cap, so
  // nothing needs to refill it.
  if (delivery === 'wakeup' && wakeBudget !== undefined) {
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      // Claiming is the point the human's input actually enters a step; a notice
      // this plugin itself queued must not refill the budget it just spent.
      if (message.source.kind === 'user') spentWakes.delete(agent)
    })
  }

  const outputLimits = new WeakMap<ToolExecution, number>()
  const stagedReads = new WeakMap<ToolExecution, StagedRead>()
  /** Staged reads waiting for the owning session to durably append their result. */
  const awaitingAppend = new WeakMap<AgentSession, Map<string, StagedRead>>()
  /** Every token this plugin still owes an ack or release, for unload cleanup. */
  const unsettledReads = new Set<StagedRead>()
  const settleStagedRead = (staged: StagedRead, accepted: boolean): void => {
    if (staged.timer !== undefined) {
      clearTimeout(staged.timer)
      staged.timer = undefined
    }
    const waiting = staged.session === undefined ? undefined : awaitingAppend.get(staged.session)
    if (waiting?.get(staged.callId) === staged) waiting.delete(staged.callId)
    unsettledReads.delete(staged)
    const caller = staged.exec.agent?.id
    try {
      if (accepted) ctx.jobs.ackRead(staged.token, caller)
      else ctx.jobs.releaseRead(staged.token, caller)
    } catch (error: unknown) {
      ctx.logger.warn(`tool-jobs: failed to ${accepted ? 'acknowledge' : 'release'} a staged read: ${String(error)}`)
      // A failed acknowledgement must not leave the job permanently unreadable.
      try {
        ctx.jobs.releaseRead(staged.token, caller)
      } catch (releaseError: unknown) {
        ctx.logger.warn(`tool-jobs: staged read stays unreadable: ${String(releaseError)}`)
      }
    }
  }
  // The commit follows acceptance, not content finalization: an error, block,
  // or cancellation releases the read, and a successful top-level agent call
  // waits until its durable `tool/result` append. A throwing finalizeContent
  // lands here as an error result, so its staged read cannot leak.
  ctx.on('tools/result', (exec, result) => {
    const staged = stagedReads.get(exec)
    if (staged === undefined) return
    stagedReads.delete(exec)
    if (result.isError || !isDeepStrictEqual(result.value, staged.expectedValue)) {
      settleStagedRead(staged, false)
      return
    }
    if (exec.parent !== undefined) {
      // A nested PTC call has no durable append and hands its canonical value
      // to the program right after this signal.
      settleStagedRead(staged, true)
      return
    }
    if (staged.expectedContent === undefined || !isDeepStrictEqual(result.content, staged.expectedContent)) {
      settleStagedRead(staged, false)
      return
    }
    if (staged.session === undefined) {
      settleStagedRead(staged, true)
      return
    }
    // The agent loop appends `tool/result` after the registry returns; that
    // append is the acceptance this read waits for.
    let waiting = awaitingAppend.get(staged.session)
    if (waiting === undefined) {
      waiting = new Map()
      awaitingAppend.set(staged.session, waiting)
    }
    const previous = waiting.get(staged.callId)
    if (previous !== undefined) settleStagedRead(previous, false)
    waiting.set(staged.callId, staged)
    // A direct `ctx.tools.execute` caller (a mod hook, a test) never appends;
    // release then, so no bytes are consumed without a model-visible result.
    staged.timer = setTimeout(() => { settleStagedRead(staged, false) }, 0)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append') return
    const staged = awaitingAppend.get(session)?.get(event.data.message.toolCallId)
    if (staged === undefined) return
    const accepted = event.data.message.isError === false
      && staged.expectedContent !== undefined
      && isDeepStrictEqual(event.data.message.content, staged.expectedContent)
    settleStagedRead(staged, accepted)
  })
  ctx.effect(() => () => {
    // Unloading must not strand tokens that would block every later read.
    for (const staged of [...unsettledReads]) settleStagedRead(staged, false)
  })
  ctx.on('tools/pre-execute', (exec, next) => {
    const maxBytes = visibleOutputLimit(ctx, exec)
    if (maxBytes !== undefined) outputLimits.set(exec, maxBytes)
    return next()
  }, { prepend: true })
  const finalizeJobContent: NonNullable<ToolDefinition['finalizeContent']> = (exec, result) => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec)
    outputLimits.delete(exec)
    const staged = stagedReads.get(exec)
    let content: ReturnType<NonNullable<ToolDefinition['finalizeContent']>>
    if (maxBytes === undefined) {
      content = undefined
      if (staged !== undefined && !result.isError
        && isDeepStrictEqual(result.value, staged.expectedValue)
        && rawSingleText(result.content) === staged.canonicalText) {
        staged.expectedContent = [{ type: 'text', text: staged.canonicalText }]
      }
    } else if (exec.name === 'job_output' && !result.isError) {
      // This definition owns and schema-validates the canonical value. Preserve
      // its output/status split only while policy left the default rendering intact.
      const payload: unknown = result.value
      const value = payload as { text: string; job: PublicJobSnapshot }
      const body = value.text.length > 0 ? value.text : '(no new output)'
      const text = body.endsWith('\n') ? body.slice(0, -1) : body
      const suffix = `\n${statusLine(value.job)}`
      const intact = rawSingleText(result.content) === `${text}${suffix}`
      content = intact
        ? [{
          type: 'text',
          text: fitWithSuffix(text, suffix, maxBytes, '\n[output truncated]'),
        }]
        : boundSingleText(result.content, maxBytes)
      if (staged !== undefined && intact && isDeepStrictEqual(result.value, staged.expectedValue)) {
        staged.expectedContent = content
      }
    } else content = boundSingleText(result.content, maxBytes)
    return content
  }

  // Producers may start work only while a controller is attached.
  ctx.jobs.attachController('tool-jobs')

  // Cross-call guidance follows the filesystem sections and precedes product sections.
  ctx.systemPrompt.section({
    name: 'tool:jobs',
    order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS'),
    text: 'Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job\'s work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.',
  })

  // Live jobs whose kill the model itself requested through `job_kill`: that
  // tool result is the model's delivery, so the settlement notice would only
  // repeat it. A wait needs no entry here — the registry reports a settlement
  // that released a live wait as `awaited`, whichever plugin was waiting.
  const killedByModel = new Set<JobId>()

  // A busy owner is injected: the notice waits in its next-step inbox, which
  // the turn cannot close over, so jobs settling together cost one step. An
  // idle owner is woken instead, because an undelivered notice is a completion
  // the model never learns about. Either way, disposal before delivery
  // discards it with the owner, and a teardown settlement has no reader left.
  //
  // The registry routes each settlement to the scope this plugin was mounted
  // under, so a mount under one preset never sees another preset's agents;
  // this listener owns delivery, not the choice of whom to deliver to.
  ctx.jobs.events.subscribe({ owners: 'scope' }, (event) => {
    if (event.type === 'removed') {
      killedByModel.delete(event.job.id)
      return
    }
    if (event.type !== 'settled') return
    const delivered = killedByModel.delete(event.job.id) || event.awaited
    if (delivered || event.cause === 'teardown' || event.job.owner === undefined) return
    // The destination is the agent registered for the owner session now. An
    // owned job needed the agent registry to start, so the registry is only
    // absent here when it left before settlement — and then no inbox is left.
    const owner = ctx.get('agents')?.get(event.job.owner)
    if (owner === undefined) return
    const deliver = (message: UserMessage): void => {
      if (!ctx.jobs.isCompletionWakeSuppressed(event.job.id, owner.id) && delivery === 'wakeup' && owner.status === 'idle') {
        if (wakeBudget === undefined) {
          owner.followup(message)
          return
        }
        const spent = spentWakes.get(owner) ?? 0
        if (spent < wakeBudget) {
          spentWakes.set(owner, spent + 1)
          owner.followup(message)
          return
        }
      }
      owner.inject(message)
    }
    if (!ctx.jobs.deliverCompletionNotice(event, deliver)) deliver(createJobCompletionMessage(event.job))
  })

  ctx.tools.register(defineTool({
    name: 'job_output',
    planAccess: 'read',
    description: 'Read a background job: output since the previous read for stream jobs, or the result of a finished final-output job.',
    // A timed-out wait returns job state rather than a TOOL_TIMEOUT error, so
    // this tool owns its deadline instead of using ToolDefinition.timeoutMs.
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by the tool that started the background work.' },
      wait: { type: 'boolean', description: 'Block until the job finishes or the timeout expires; a timed-out wait leaves the job running. Defaults to false.' },
      timeout_ms: { type: 'number', description: 'Max wait in milliseconds with wait: true. Defaults to and is capped by configuration.' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderJobOutputText(value) }],
    },
    async execute(args, exec) {
      const id = validateJobId(args.job_id)
      const jobs = ctx.jobs
      if (args.wait === true) {
        // A settlement that releases this wait is reported `awaited`, so the
        // notice listener above skips it: this result carries the terminal
        // state. A timed-out or aborted wait has left the registry's waiter
        // set before any later settlement, which then notifies as usual.
        await jobs.wait(id, Math.min(args.timeout_ms ?? waitDefault, waitCap), exec.agent?.id, exec.signal)
      }
      const stage = jobs.stageRead(id, exec.agent?.id)
      const expectedValue = readBody(stage)
      const staged: StagedRead = {
        token: stage.token,
        exec,
        session: exec.agent?.session,
        callId: exec.callId,
        expectedValue,
        canonicalText: renderJobOutputText(expectedValue),
        expectedContent: undefined,
        timer: undefined,
      }
      stagedReads.set(exec, staged)
      unsettledReads.add(staged)
      return expectedValue
    },
    presentCall: args => presentJobCall(`Read output from background job ${args.job_id}`, 'read', args.job_id),
  }))

  ctx.tools.register(defineTool({
    name: 'job_list',
    planAccess: 'read',
    description: 'List your background jobs (running and finished) with their ids, kinds, and statuses.',
    parameters: {},
    output: {
      schema: { type: 'array', items: PUBLIC_JOB_SCHEMA },
      render: (_args, jobs) => [{
        type: 'text',
        text: jobs.length === 0
          ? '(no background jobs)'
          : jobs.map(t => `${t.id} [${t.kind}] ${t.status} — ${t.label}`).join('\n'),
      }],
    },
    execute(_args, exec) {
      const jobs = ctx.jobs.list(exec.agent?.id)
      return Promise.resolve(jobs.map(publicJob))
    },
    presentCall: () => presentJobCall('List background jobs', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'job_kill',
    description: 'Request cancellation of a running background job.',
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by the tool that started the background work.' },
      reason: { type: 'string', description: 'Optional short reason, recorded in the log and forwarded to the job.' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcome: {
            type: 'string',
            required: true,
            enum: ['cancellation-requested', 'already-finished'],
          },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.outcome === 'already-finished'
          ? `job ${value.job.id} had already finished ${statusLine(value.job)}`
          : `requested cancellation of job ${value.job.id}`,
      }],
    },
    execute(args, exec) {
      const id = validateJobId(args.job_id)
      const jobs = ctx.jobs
      const result = jobs.kill(id, exec.agent?.id, args.reason)
      // The model's own kill is its delivery: the settlement notice would only
      // repeat what this tool result already said.
      if (result === 'requested') killedByModel.add(id)
      // A projection describes current state without consuming pending output.
      const job = publicJob(jobs.get(id, exec.agent?.id))
      return Promise.resolve({
        outcome: result === 'already-finished' ? 'already-finished' as const : 'cancellation-requested' as const,
        job,
      })
    },
    presentCall: args => presentJobCall(`Kill background job ${args.job_id}`, 'execute', args.job_id),
  }))
}
