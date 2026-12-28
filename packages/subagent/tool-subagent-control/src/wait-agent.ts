/** Input waiting owned by the subagent control plugin. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunId } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Wait failures retain a stable machine-readable reason through tool execution. */
class AgentWaitError extends HarnessError {
  constructor(message: string, code: 'WAIT_INVALID_TIMEOUT' | 'WAIT_UNAVAILABLE') {
    super(message, code)
    this.name = 'AgentWaitError'
  }
}

/** Pending input ids that the latest successful wait of one model tool call reported. */
type ReportedInput = WeakMap<Agent, { readonly rootCallId: ToolCallId; readonly ids: ReadonlySet<MessageId> }>

/** Live subagent activation tracked through lifecycle events. */
interface ActiveSubagentRun {
  readonly id: SessionId
  readonly parentSessionId: SessionId
  readonly runId: SubagentRunId
  readonly local: boolean
}

/** Structured output of `wait_agent`. */
interface WaitAgentResult {
  readonly timedOut: boolean
  readonly pendingChildren?: number
}

/** Resolve explicit child names or session ids against the caller's subagent tree. */
async function resolveTargetIds(
  ctx: Context,
  agent: Agent,
  agentIds: readonly string[],
  signal: AbortSignal,
  activeRuns: ReadonlyMap<SessionId, ActiveSubagentRun>,
): Promise<Set<SessionId>> {
  const resolved = new Set<SessionId>()
  const subagents = ctx.get('subagents')
  for (const raw of agentIds) {
    const entry = raw.trim()
    if (entry.length === 0) continue
    const asId = entry as SessionId
    const directRun = activeRuns.get(asId)
    const directAgent = ctx.agents.get(asId)
    if (
      (directRun !== undefined && directRun.parentSessionId === agent.id)
      || (directAgent !== undefined && directAgent.session.header.origin === 'subagent' && directAgent.session.header.parentSession === agent.id)
    ) {
      if (asId !== agent.id) resolved.add(asId)
      continue
    }
    if (subagents !== undefined) {
      try {
        const id = await subagents.resolveName(agent, entry, signal)
        if (id !== agent.id) resolved.add(id)
        continue
      } catch {
        signal.throwIfAborted()
        // Unmatched names correspond to absent or already-settled children.
        continue
      }
    }
    if (asId !== agent.id) resolved.add(asId)
  }
  return resolved
}

/** Collect currently active target children and identify which ones are tracked by subagent lifecycle events. */
function collectActiveTargets(
  ctx: Context,
  agent: Agent,
  activeRuns: ReadonlyMap<SessionId, ActiveSubagentRun>,
  explicitTargets: ReadonlySet<SessionId> | undefined,
): { readonly remaining: Set<SessionId>; readonly managed: Set<SessionId> } {
  const remaining = new Set<SessionId>()
  const managed = new Set<SessionId>()
  if (explicitTargets !== undefined) {
    for (const id of explicitTargets) {
      const run = activeRuns.get(id)
      if (run !== undefined && run.parentSessionId === agent.id) {
        remaining.add(id)
        managed.add(id)
      } else {
        const candidate = ctx.agents.get(id)
        if (candidate !== undefined && candidate.session.header.origin === 'subagent' && candidate.session.header.parentSession === agent.id) {
          remaining.add(id)
        }
      }
    }
    return { remaining, managed }
  }
  for (const run of activeRuns.values()) {
    if (run.parentSessionId === agent.id && run.id !== agent.id) {
      remaining.add(run.id)
      managed.add(run.id)
    }
  }
  for (const candidate of ctx.agents.list()) {
    if (
      candidate.id !== agent.id
      && candidate.session.header.origin === 'subagent'
      && candidate.session.header.parentSession === agent.id
      && !remaining.has(candidate.id)
    ) {
      remaining.add(candidate.id)
    }
  }
  return { remaining, managed }
}

/**
 * Wait without consuming input; every settlement removes its live resources.
 * Within one model tool call, such as a `run_code` program, pending input that
 * an earlier wait already reported does not end this wait: that input reaches
 * the model only after the call finishes, so a waiting loop cannot spin on it.
 */
function waitForInput(
  ctx: Context,
  agent: Agent,
  timeoutMs: number,
  signal: AbortSignal,
  lifetime: AbortSignal,
  reported: ReportedInput,
  rootCallId: ToolCallId,
): Promise<WaitAgentResult> {
  lifetime.throwIfAborted()
  if (ctx.agents.get(agent.id) !== agent) {
    throw new AgentWaitError('wait_agent requires the exact live calling agent', 'WAIT_UNAVAILABLE')
  }
  const previous = reported.get(agent)
  const seen = previous?.rootCallId === rootCallId ? previous.ids : undefined
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => {
      clearTimeout(timer)
      offInbox()
      offDisposed()
      signal.removeEventListener('abort', onAbort)
      lifetime.removeEventListener('abort', onUnload)
      settle()
    }
    const onInput = (): void => {
      const pending = agent.inbox.nextStep
      if (pending.some(message => seen?.has(message.id) !== true)) {
        reported.set(agent, { rootCallId, ids: new Set(pending.map(message => message.id)) })
        finish(() => { resolve({ timedOut: false }) })
      }
    }
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Cancellation preserves the caller's exact AbortSignal reason.
    const onAbort = (): void => { finish(() => { reject(signal.reason) }) }
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- This plugin aborts its lifetime only with AgentWaitError.
    const onUnload = (): void => { finish(() => { reject(lifetime.reason) }) }
    const offInbox = ctx.on('agent/inbox/inserted', ({ agent: recipient }) => {
      if (recipient === agent) onInput()
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) {
        finish(() => {
          reject(new AgentWaitError('wait_agent ended because the calling agent was disposed', 'WAIT_UNAVAILABLE'))
        })
      }
    })
    signal.addEventListener('abort', onAbort, { once: true })
    lifetime.addEventListener('abort', onUnload, { once: true })
    const timer = setTimeout(() => { finish(() => { resolve({ timedOut: true }) }) }, timeoutMs)
    // Subscribe before reading pending input so an arrival cannot fall between them.
    if (signal.aborted) onAbort()
    else onInput()
  })
}

/**
 * Barrier wait: hold until every targeted active child has settled (collapsing N child
 * completions into one parent wakeup), a human user steering message arrives, or `timeout_ms` expires.
 */
async function waitForAllChildren(
  ctx: Context,
  agent: Agent,
  timeoutMs: number,
  agentIds: readonly string[] | undefined,
  signal: AbortSignal,
  lifetime: AbortSignal,
  reported: ReportedInput,
  rootCallId: ToolCallId,
  activeRuns: ReadonlyMap<SessionId, ActiveSubagentRun>,
): Promise<WaitAgentResult> {
  lifetime.throwIfAborted()
  signal.throwIfAborted()
  if (ctx.agents.get(agent.id) !== agent) {
    throw new AgentWaitError('wait_agent requires the exact live calling agent', 'WAIT_UNAVAILABLE')
  }
  const explicitTargets = agentIds === undefined
    ? undefined
    : await resolveTargetIds(ctx, agent, agentIds, signal, activeRuns)
  lifetime.throwIfAborted()
  signal.throwIfAborted()
  if (ctx.agents.get(agent.id) !== agent) {
    throw new AgentWaitError('wait_agent ended because the calling agent was disposed', 'WAIT_UNAVAILABLE')
  }
  const previous = reported.get(agent)
  const seen = previous?.rootCallId === rootCallId ? previous.ids : undefined
  return await new Promise<WaitAgentResult>((resolve, reject) => {
    let settled = false
    const disposers: (() => void)[] = []
    const remaining = new Set<SessionId>()
    const managed = new Set<SessionId>()

    const recordPending = (): void => {
      const pending = agent.inbox.nextStep
      if (pending.length > 0) {
        reported.set(agent, { rootCallId, ids: new Set(pending.map(message => message.id)) })
      }
    }

    const finish = (settle: () => void): void => {
      if (settled) return
      settled = true
      for (const dispose of disposers.splice(0).reverse()) dispose()
      signal.removeEventListener('abort', onAbort)
      lifetime.removeEventListener('abort', onUnload)
      settle()
    }

    const checkUserSteering = (): boolean => {
      const pending = agent.inbox.nextStep
      if (pending.some(message => message.source.kind === 'user' && seen?.has(message.id) !== true)) {
        reported.set(agent, { rootCallId, ids: new Set(pending.map(message => message.id)) })
        finish(() => { resolve({ timedOut: false, pendingChildren: remaining.size }) })
        return true
      }
      return false
    }

    const markTargetSettled = (targetId: SessionId): void => {
      if (!remaining.delete(targetId)) return
      managed.delete(targetId)
      if (remaining.size === 0) {
        recordPending()
        finish(() => { resolve({ timedOut: false, pendingChildren: 0 }) })
      }
    }

    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Cancellation preserves the caller's exact AbortSignal reason.
    const onAbort = (): void => { finish(() => { reject(signal.reason) }) }
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- This plugin aborts its lifetime only with AgentWaitError.
    const onUnload = (): void => { finish(() => { reject(lifetime.reason) }) }

    // Subscribe before snapshotting active targets and inbox so no completion or user message falls in between.
    try {
      disposers.push(ctx.on('agent/inbox/inserted', ({ agent: recipient, message }) => {
        if (recipient !== agent) return
        if (checkUserSteering()) return
        if (message.source.kind === 'subagent-settled') {
          markTargetSettled(message.source.senderSessionId)
        }
      }))
      disposers.push(ctx.on('agent/disposed', ({ agent: disposed }) => {
        if (disposed === agent) {
          finish(() => {
            reject(new AgentWaitError('wait_agent ended because the calling agent was disposed', 'WAIT_UNAVAILABLE'))
          })
          return
        }
        // For manager-tracked runs, wait for `subagent-settled` / `subagent/end` so the
        // completion notice reaches the parent inbox before the barrier returns.
        if (remaining.has(disposed.id) && !managed.has(disposed.id)) {
          markTargetSettled(disposed.id)
        }
      }, { global: true }))
      disposers.push(ctx.on('subagent/end', (info) => {
        markTargetSettled(info.id)
      }, { global: true }))
    } catch (error: unknown) {
      for (const dispose of disposers.splice(0).reverse()) dispose()
      throw error
    }

    signal.addEventListener('abort', onAbort, { once: true })
    lifetime.addEventListener('abort', onUnload, { once: true })

    const snapshot = collectActiveTargets(ctx, agent, activeRuns, explicitTargets)
    for (const id of snapshot.remaining) remaining.add(id)
    for (const id of snapshot.managed) managed.add(id)

    if (signal.aborted) {
      onAbort()
      return
    }
    if (lifetime.aborted) {
      onUnload()
      return
    }
    if (checkUserSteering()) return
    if (remaining.size === 0) {
      recordPending()
      finish(() => { resolve({ timedOut: false, pendingChildren: 0 }) })
      return
    }
    const timer = setTimeout(() => {
      finish(() => { resolve({ timedOut: true, pendingChildren: remaining.size }) })
    }, timeoutMs)
    disposers.push(() => { clearTimeout(timer) })
  })
}

/**
 * Register one inbox wait tool and cancel its waits when the plugin unloads.
 * @param ctx - plugin context owning the tool, event listeners, and wait lifetime.
 */
export function registerWaitAgent(ctx: Context): void {
  const lifetime = new AbortController()
  const reported: ReportedInput = new WeakMap()
  const activeRuns = new Map<SessionId, ActiveSubagentRun>()
  ctx.effect(() => {
    const offStart = ctx.on('subagent/start', (info) => {
      activeRuns.set(info.id, {
        id: info.id,
        parentSessionId: info.parentSessionId,
        runId: info.runId,
        local: info.local,
      })
    }, { global: true })
    const offEnd = ctx.on('subagent/end', (info) => {
      const current = activeRuns.get(info.id)
      if (current !== undefined && current.runId === info.runId) {
        activeRuns.delete(info.id)
      }
    }, { global: true })
    return () => {
      offStart()
      offEnd()
      activeRuns.clear()
      lifetime.abort(new AgentWaitError('wait_agent ended because its plugin was unloaded', 'WAIT_UNAVAILABLE'))
    }
  }, 'subagent-control.waits()')
  ctx.tools.register(defineTool({
    name: 'wait_agent',
    host: 'independent',
    description:
      'Wait for input at your next step, including agent messages, completion notifications, and user steering. '
      + 'With wait_for="any" (default), returns immediately on the first new pending input. '
      + 'With wait_for="all", waits until all targeted active children settle or a human user steering message arrives. '
      + '`timedOut: false` means wait ended before timeout. Pending input is delivered to the model after code execution finishes.',
    parameters: {
      timeout_ms: {
        type: 'integer',
        description: 'Wait duration in milliseconds, from 10000 through 3600000. Defaults to 30000.',
      },
      wait_for: {
        type: 'string',
        enum: ['any', 'all'],
        description: 'Wait mode: "any" (default) wakes on the first new input; "all" waits until all target active children settle or user steering arrives.',
      },
      agent_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional child agent names or session ids to wait for when wait_for is "all". Omit to wait for all currently active direct children.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          timedOut: { type: 'boolean', required: true },
          pendingChildren: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const timeoutMs = args.timeout_ms ?? 30_000
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 3_600_000) {
        throw new AgentWaitError('timeout_ms must be an integer from 10000 through 3600000', 'WAIT_INVALID_TIMEOUT')
      }
      if (exec.agent === undefined) {
        throw new AgentWaitError('wait_agent requires a calling agent', 'WAIT_UNAVAILABLE')
      }
      if (args.wait_for === 'all') {
        return await waitForAllChildren(
          ctx,
          exec.agent,
          timeoutMs,
          args.agent_ids,
          exec.signal,
          lifetime.signal,
          reported,
          exec.rootCallId,
          activeRuns,
        )
      }
      return await waitForInput(ctx, exec.agent, timeoutMs, exec.signal, lifetime.signal, reported, exec.rootCallId)
    },
  }))
}
