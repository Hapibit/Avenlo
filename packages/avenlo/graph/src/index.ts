/** Avenlo 图文件 Host 插件：为当前会话模型提供读写工具，并按根会话投影图选区与写盘更新。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import { GraphUiRemote } from './remote.ts'
import { GraphSelectionRegistry } from './selection.ts'
import {
  captureGraphWorkspace,
  cwdOfAgent,
  registerGraphTools,
  resolveRootSessionId,
} from './tools.ts'

export type { GraphPatchOp, GraphPatchResult } from './patch.ts'
export type { GraphRenamePayload, GraphSummaryItem } from './selection-types.ts'
export type {
  AvenloGraphDocument,
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  MemoryGraphLaidOutBox,
  MemoryGraphNodeMeta,
  MemoryProjectionEntryDto,
  MemoryProjectionRelationDto,
  MemoryProjectionSourceRef,
  MemoryTrustTier,
  PreparedMemoryGraphProjection,
  ProjectMemoriesToGraphOptions,
} from './memory-projection.ts'

export const name = 'avenlo-graph'
export const inject = ['pluginState']

/**
 * 在本 Host fiber 内为每个 live Agent 登记图工具，并仅为根会话打开选区域与写盘同步通道。
 * @param ctx - 插件挂载的 Host 上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-graph disposed')) })
  const selections = new GraphSelectionRegistry(ctx.pluginState, (error) => {
    ctx.logger.debug('graph: selection domain clear after unload (%s)', error instanceof Error ? error.name : typeof error)
  })
  const remote = new GraphUiRemote(ctx, selections, lifetime.signal)
  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const attachedRoots = new Set<SessionId>()
    const install = (agent: Agent): void => {
      if (agent.session.header.origin !== 'subagent') {
        selections.attach(agent.session.id)
        attachedRoots.add(agent.session.id)
      }
      const agentPreset = agent.session.header.agentPreset ?? 'standard'
      if (agentPreset !== 'chat' && agentPreset !== 'super-agent' && agentPreset !== 'study-scaffold' && agentPreset !== 'study-socratic') return
      if (installed.has(agent)) return
      installed.set(agent, registerGraphTools(agent, {
        currentBinding: () => {
          const rootSessionId = resolveRootSessionId(scope.agents, agent)
          return rootSessionId === undefined ? undefined : selections.current(rootSessionId)?.graph
        },
        currentPreparedEdit: async (signal) => {
          const rootSessionId = resolveRootSessionId(scope.agents, agent)
          const root = rootSessionId === undefined ? undefined : scope.agents.get(rootSessionId)
          return root === undefined ? undefined : remote.currentPreparedEdit(root, signal)
        },
        resolveRootSessionId: (sessionId) => {
          const target = scope.agents.get(sessionId as SessionId)
          return target === undefined ? undefined : resolveRootSessionId(scope.agents, target)
        },
        onWrite: async (event) => {
          const rootSessionId = resolveRootSessionId(scope.agents, agent)
          const root = rootSessionId === undefined ? undefined : scope.agents.get(rootSessionId)
          const rootDirectory = root === undefined ? undefined : cwdOfAgent(root)
          const writeDirectory = cwdOfAgent(agent)
          if (root === undefined || rootDirectory === undefined) return
          const authorized = await Promise.all([captureGraphWorkspace(rootDirectory), captureGraphWorkspace(writeDirectory)])
            .then(workspaces => workspaces.every(workspace => workspace.id === event.workspaceId), () => false)
          if (authorized && resolveRootSessionId(scope.agents, agent) === rootSessionId
            && scope.agents.get(root.session.id) === root
            && cwdOfAgent(root) === rootDirectory && cwdOfAgent(agent) === writeDirectory) {
            if (event.linkedParentPath !== undefined) {
              remote.recordLinkedWrite(
                root.session,
                event.linkedParentPath,
                event.filePath,
                event.sha256,
                event.previousSha256,
              )
            } else if (event.previousSha256 !== undefined) {
              remote.advanceEditTicketHash(root.session, event.filePath, event.previousSha256, event.sha256)
            }
            selections.recordWrite(root.session.id, event)
          }
        },
      }))
    }
    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      try { installed.get(agent)?.() } finally {
        installed.delete(agent)
        if (attachedRoots.delete(agent.session.id)) {
          selections.detach(agent.session.id)
        }
      }
    })
    scope.effect(() => () => {
      for (const dispose of installed.values()) dispose()
      for (const sessionId of attachedRoots) selections.detach(sessionId)
      installed.clear()
      attachedRoots.clear()
    })
  })
}
