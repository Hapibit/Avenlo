/** Host-only AgentRegistry helpers kept separate from browser-safe shared types. */
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'

interface LegacyRootAgentRegistry {
  roots(): readonly Agent[]
}

function hasLegacyRoots(agents: AgentRegistry): agents is AgentRegistry & LegacyRootAgentRegistry {
  return 'roots' in agents && typeof (agents as { readonly roots?: unknown }).roots === 'function'
}

/** List live non-subagent root Agents, tolerating legacy test doubles that provide `.roots()`. */
export function listRootAgents(agents: AgentRegistry | undefined): readonly Agent[] {
  if (agents === undefined) return []
  if (hasLegacyRoots(agents)) {
    const result: unknown = agents.roots()
    if (Array.isArray(result)) return result as readonly Agent[]
  }
  return agents.list().filter(
    agent => agent.session.header.origin !== 'subagent' && agent.session.header.parentSession === undefined,
  )
}
