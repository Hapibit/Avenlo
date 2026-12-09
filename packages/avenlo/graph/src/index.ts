/** Avenlo 图文件 Host 插件：为当前会话模型提供读写工具，并按根会话投影图选区与写盘更新。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { GraphUiRemote } from './remote.ts'
import { GraphSelectionRegistry } from './selection.ts'
import {
  captureGraphWorkspace,
  cwdOfAgent,
  defaultGlobalGraphDirectory,
  GRAPH_PATCH_TOOL,
  GRAPH_READ_MATERIAL_TOOL,
  GRAPH_WRITE_TOOL,
  registerGraphTools,
} from './tools.ts'

export { defaultGlobalGraphDirectory, GRAPH_PATCH_TOOL, GRAPH_READ_MATERIAL_TOOL, GRAPH_WRITE_TOOL }
export { applyGraphPatch, MAX_GRAPH_PATCH_OPS, type GraphPatchOp, type GraphPatchResult } from './patch.ts'
export type { GraphRenamePayload, GraphSummaryItem } from './selection-types.ts'

export const name = 'avenlo-graph'
export const inject = ['pluginState']

/**
 * 解析活体根会话 ID。委托 Agent 优先沿运行时拥有者向上查找，其次沿 subagent 的持久化父会话查找仍在运行的 Agent。
 * @param agents - 当前 Host 的 Agent 注册表。
 * @param agent - 发起写盘的活体 Agent。
 * @returns 所属活体根会话 ID；若无法解析到活体根 Agent 则返回 `undefined`。
 */
export function resolveRootSessionId(agents: AgentRegistry, agent: Agent): SessionId | undefined {
  if (agents.get(agent.id) !== agent) return undefined
  const roots = agents.roots()
  const all = agents.list()
  let current: Agent | undefined = agent
  const visited = new Set<Agent>()
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    if (roots.includes(current) && current.session.header.origin !== 'subagent') return current.session.id
    const currentId: SessionId = current.id
    const header: Agent['session']['header'] = current.session.header
    current = all.find(candidate => agents.isOwnedBy(currentId, candidate))
      ?? (header.origin === 'subagent' && header.parentSession !== undefined ? agents.get(header.parentSession) : undefined)
  }
  return undefined
}

/**
 * 在本 Host fiber 内为每个 live Agent 登记图工具，并仅为根会话打开选区域与写盘同步通道。
 * @param ctx - 插件挂载的 Host 上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-graph disposed')) })
  const selections = new GraphSelectionRegistry(ctx.pluginState)
  const remote = new GraphUiRemote(ctx, selections, lifetime.signal)
  ctx.inject(['systemPrompt'], (scope) => {
    scope.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembly = await next()
      if (!assembly.tools.some(tool => tool.name === GRAPH_WRITE_TOOL)) return assembly
      if (assembly.sections.some(section => section.name === 'avenlo:editable-graphs')) return assembly
      const section = {
        name: 'avenlo:editable-graphs',
        interpolate: false,
        text: [
          '画图用 avenlo_graph_write/patch，禁Mermaid/SVG；复杂系统先画顶层总图(frame省x/y)，节点子图传parent_path+parent_node_id。',
          '改图取 avenlo-graph-selection.graph.filePath(选区只决定修改范围，没有选中项仍修改同一文件；dirty: true 先处理)，',
          '先 avenlo_graph_read 取 expected_hash；新建 .avenlo/graphs/<name>.graph.json 设name。',
        ].join(''),
      }
      const nextSections = [...assembly.sections]
      const insertAt = nextSections.findIndex(item => item.name === 'avenlo:voice-spoken')
      if (insertAt === -1) nextSections.push(section)
      else nextSections.splice(insertAt, 0, section)
      return { ...assembly, sections: nextSections }
    })
  })
  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const attachedRoots = new Set<SessionId>()
    const install = (agent: Agent): void => {
      if (installed.has(agent)) return
      if (scope.agents.roots().includes(agent) && agent.session.header.origin !== 'subagent') {
        selections.attach(agent.session.id)
        attachedRoots.add(agent.session.id)
      }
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
            if (event.previousSha256 !== undefined) {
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
      for (const [agent, dispose] of installed) {
        dispose()
        if (attachedRoots.delete(agent.session.id)) {
          selections.detach(agent.session.id)
        }
      }
      installed.clear()
      attachedRoots.clear()
    })
  })
}
