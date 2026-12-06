/**
 * Monotonic execution guard that blocks standalone subagent tools inside Team
 * member scopes regardless of preset evaluation or plugin load order.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { TeamRoster } from './roster.ts'

const STANDALONE_SUBAGENT_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'list_subagent_models',
])

const TEAM_ACTIVE_SUBAGENT_DENIAL = 'Agent Teams is active in this session; '
  + 'standalone subagent tools are disabled. Use Team tools such as spawn_teammate instead.'

const TEAM_ACTIVE_CONTROL_DENIAL = 'Agent Teams is active in this session; '
  + 'legacy subagent control tools are disabled. Use Team tools with target instead.'

const TEAM_ACTIVE_LIST_DENIAL = 'Agent Teams is active in this session; '
  + 'legacy list_agents is disabled. Use Team list_agents instead.'

type SubagentShadowGuard = (execution: unknown, definition: unknown) => string | undefined

interface ToolsGuardService {
  guard(fn: SubagentShadowGuard): () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasToolsGuard(value: unknown): value is ToolsGuardService {
  return isRecord(value) && typeof value.guard === 'function'
}

function readAgent(ctx: Context, value: unknown): Agent | undefined {
  return value === undefined ? undefined : ctx.agents.list().find(candidate => candidate === value)
}

function parameterProperties(definition: unknown): Record<string, unknown> | undefined {
  if (!isRecord(definition) || !isRecord(definition.parameters)) return undefined
  return isRecord(definition.parameters.properties) ? definition.parameters.properties : undefined
}

function isLegacySubagentControlDefinition(name: string, definition: unknown): boolean {
  const properties = parameterProperties(definition)
  if (properties === undefined) return false
  if (name === 'list_agents') return 'scope' in properties
  if (name === 'send_message' || name === 'interrupt_agent') {
    return !('target' in properties) && ('agent_id' in properties || 'subagent_id' in properties)
  }
  return false
}

/**
 * Attach a monotonic execution guard whenever `tools` is present in the Host
 * context so standalone subagent tools cannot run from any Team member scope.
 * @param ctx - owning Team service Context.
 * @param roster - Team roster used to identify Team Lead and teammate scopes.
 */
export function registerTeamSubagentShadowGuard(ctx: Context, roster: TeamRoster): void {
  let currentTools: unknown
  let disposeGuard: (() => void) | undefined

  const detach = (): void => {
    disposeGuard?.()
    disposeGuard = undefined
    currentTools = undefined
  }

  const sync = (candidate: unknown): void => {
    if (candidate === currentTools) return
    detach()
    if (!hasToolsGuard(candidate)) return
    currentTools = candidate
    disposeGuard = candidate.guard((execution, definition) => {
      if (!isRecord(execution) || typeof execution.name !== 'string') return undefined
      const agent = readAgent(ctx, execution.agent)
      if (agent === undefined || roster.tryMembership(agent) === undefined) return undefined
      if (STANDALONE_SUBAGENT_TOOLS.has(execution.name)) return TEAM_ACTIVE_SUBAGENT_DENIAL
      if ((execution.name === 'send_message' || execution.name === 'interrupt_agent')
        && isLegacySubagentControlDefinition(execution.name, definition)) {
        return TEAM_ACTIVE_CONTROL_DENIAL
      }
      if (execution.name === 'list_agents' && isLegacySubagentControlDefinition(execution.name, definition)) {
        return TEAM_ACTIVE_LIST_DENIAL
      }
      return undefined
    })
  }

  sync(ctx.reflect.get('tools'))
  ctx.on('internal/service', (name, value) => {
    if (name === 'tools') sync(value)
  })
  ctx.effect(() => detach, 'agentTeams.subagentShadowGuard()')
}
