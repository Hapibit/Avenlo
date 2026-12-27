/** Test-only barrel combining plugin entry, public exports, and 0.4 test helpers. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestHarness, type AgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export { Config, apply, inject, name } from '../src/index.ts'
export * from '../src/public-exports.ts'

/** Isolate `process.env.DSH_HOME` to a fresh temporary directory for hermetic unit tests. */
export async function isolateTestDshHome(prefix = 'avenlo-obs-test-'): Promise<{
  readonly dir: string
  readonly restore: () => Promise<void>
}> {
  const prev = process.env.DSH_HOME
  const dir = await mkdtemp(join(tmpdir(), prefix))
  process.env.DSH_HOME = dir
  return {
    dir,
    restore: async () => {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Mount a toggleable 0.4 `planMode` service on `ctx` for Plan Mode read-only guard tests. */
export function mountPlanModeToggle(ctx: Context, initial = false): {
  setRestricted(next: boolean): void
} {
  let restricted = initial
  ;(ctx as { provide(k: string, v: unknown): void }).provide('planMode', {
    isRestricted: () => restricted,
    get: () => ({ active: restricted, pending: false }),
  })
  return {
    setRestricted(next: boolean) {
      restricted = next
    },
  }
}

/** Execute one tool call through the 0.4 `ctx.tools.execute` batch API and return its `ToolExecutionResult`. */
export async function executeSingleTool(
  ctx: Context,
  input: {
    readonly name: string
    readonly arguments?: object | string
    readonly agent?: Agent
    readonly callId?: ToolCallId
    readonly signal?: AbortSignal
  },
): Promise<ToolExecutionResult> {
  const argsJson = typeof input.arguments === 'string'
    ? input.arguments
    : JSON.stringify(input.arguments ?? {})
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: (input.callId ?? 'test-call') as ToolCallId,
      name: input.name,
      arguments: argsJson,
    }],
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    signal: input.signal ?? new AbortController().signal,
  })
  const outcome = batch.results[0]
  if (outcome === undefined) {
    throw new Error(`executeSingleTool: missing batch outcome for ${input.name}`)
  }
  return outcome.result
}

export interface ChatAgentLoopTestHarness extends Omit<AgentLoopTestHarness, 'create'> {
  create(
    id: Parameters<AgentLoopTestHarness['create']>[0],
    options?: Parameters<AgentLoopTestHarness['create']>[1],
    meta?: Parameters<AgentLoopTestHarness['create']>[2] & {
      readonly agentPreset?: 'standard' | 'chat' | 'super-agent' | 'minimal'
      readonly origin?: 'subagent'
      readonly parentSession?: Parameters<AgentLoopTestHarness['create']>[0]
    },
  ): ReturnType<AgentLoopTestHarness['create']>
}

/**
 * Mount the production AgentLoop test harness whose `create()` defaults `meta.agentPreset` to `'chat'`
 * so observation tools mount statically at `agent/created` unless a test explicitly requests `'standard'`.
 */
export async function mountChatAgentLoopTestHarness(ctx: Context): Promise<ChatAgentLoopTestHarness> {
  const loop = await mountAgentLoopTestHarness(ctx)
  return {
    create: (id, options = {}, meta = {}) => loop.create(id, options, { agentPreset: 'chat', ...meta }),
    claim: (agent, target, turn) => loop.claim(agent, target, turn),
  }
}
