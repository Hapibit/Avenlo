/** 从所属 Session 已完成的工具事件中选择可核验的经历。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { MemoryHost } from './approval.ts'
import { refuseDeniedWrite } from './authority.ts'
import { distillProceduralSkill, experienceCandidates } from './experience.ts'
import type { MemoryStore } from './store.ts'
import { pickDefined } from './internal-helpers.ts'
import { readVerifiedUserEventText } from './tools.ts'
import { normalizeExperienceToolArgs } from './tools-arg-aliases.ts'
import type { MemoryScope } from './types.ts'
import { createLiveMemoryToolControl, isAgentInReadOnlyPlanMode } from './subagent-bridge.ts'
import { memoryView } from './workspace.ts'

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/**
 * 在当前根 Agent 注册经历工具；事件由官方观察入口取得，不接受模型提供的来源或正文。
 * @param agent - 登记时的确切 live 根 Agent。
 * @param _store - 当前 Host 打开的唯一记忆存储。
 * @param host - 负责写入和必要用户确认的 Host。
 * @param lifetime - 所属 Host 的卸载信号。
 * @param observe - 读取并持有所属 Session 快照的官方入口。
 * @returns 撤回工具登记的函数。
 */
export function registerExperienceTools(
  agent: Agent,
  store: MemoryStore,
  host: MemoryHost,
  lifetime: AbortSignal,
  observe: (sessionId: SessionId, signal: AbortSignal) => Promise<{
    events: readonly SessionEvent[]
    inheritedEventCount: number
    [Symbol.dispose](): void
  }>,
): () => void {
  const control = createLiveMemoryToolControl(agent, lifetime)
  const definition = defineTool({
    name: 'avenlo_memory_experience',
    isConcurrencySafe: args => args.action === 'list',
    description: '列出本会话已完成回合中工具报告成功的经历候选；选择候选可记为自身经历或有真人同回合输入的共同经历。工具报告不证明业务整体成功或用户掌握。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'remember'], description: '操作类型：list（列出本会话可核验的工具成功经历候选）或 remember（按 candidate_id 写入指定候选）。' },
      candidate_id: { type: 'string', examples: ['1:2:3'], description: 'action=remember 时必填，格式为 "<callSeq>:<resultSeq>:<turnEndSeq>"（如 "1:2:3"），取自刚列出的候选 id。' },
      category: { type: 'string', enum: ['ai_background', 'shared_experience'], description: 'action=remember 时必填：ai_background（助手工具执行经历）或 shared_experience（同回合含真人输入的共同经历，需 allowsShared=true）。' },
      scope: { type: 'string', enum: ['global', 'workspace', 'session'], description: '仅 action=remember 时可选；默认当前官方工作区，没有工作区时仅限本会话。扩大为 global 须用户确认。' },
    },
    output,
    async execute(rawArgs, exec) {
      const signal = control(exec.agent, exec.signal)
      const args = normalizeExperienceToolArgs(rawArgs)
      if (args.action === 'remember' && isAgentInReadOnlyPlanMode(agent.ctx, agent)) {
        throw new Error('memory: 只读规划模式禁止修改长期记忆。')
      }
      if (args.action === 'remember' && (typeof args.candidate_id !== 'string' || !/^\d+:\d+:\d+$/u.test(args.candidate_id)
        || args.candidate_id.length > 64 || (args.category !== 'ai_background' && args.category !== 'shared_experience'))) {
        throw new ToolArgsError(['memory: 请选择有效候选和经历类别：candidate_id 必须为形如 "1:2:3"（三段非负整数，长度 <= 64）的候选 ID，且 category 必须为 "ai_background" 或 "shared_experience"。下一步建议：请先调用 avenlo_memory_experience({ action: "list" }) 获取当前会话可用候选及 allowsShared 标记（或用 avenlo_memory_search / avenlo_memory_index 查阅已有记忆）后重试。'])
      }
      const observation = await observe(agent.session.id, signal)
      let candidates: ReturnType<typeof experienceCandidates>
      let events: readonly SessionEvent[]
      let inheritedEventCount: number
      try {
        signal.throwIfAborted()
        events = observation.events
        inheritedEventCount = observation.inheritedEventCount
        candidates = experienceCandidates(
          events,
          inheritedEventCount,
          10,
          (sid, msgId) => agent.ctx.get('avenloPetPresence')?.isVerifiedPetMessage?.(sid, msgId) === true,
          agent.session.id,
        )
          .filter(candidate => !candidate.toolName.startsWith('avenlo_memory_') && candidate.toolName !== 'avenlo_recent_note')
      } finally {
        observation[Symbol.dispose]()
      }
      control(exec.agent, signal)
      if (args.action === 'list') {
        return { result: JSON.stringify({ candidates: candidates.map(candidate => ({ id: candidate.id, callId: candidate.callId,
          toolName: candidate.toolName, text: candidate.text, allowsShared: candidate.sharedSeq !== undefined })) }) }
      }
      const candidate = candidates.find(item => item.id === args.candidate_id)
      if (candidate === undefined) {
        throw new Error(`memory: 经历候选已失效或不存在（candidate_id=${args.candidate_id}）。下一步建议：请重新调用 avenlo_memory_experience({ action: "list" }) 获取最新有效候选 ID（格式如 "1:2:3"）后再执行 remember。`)
      }
      const category = args.category
      if (category === undefined) {
        throw new ToolArgsError(['memory: 请选择有效候选和经历类别：category 必须为 "ai_background" 或 "shared_experience"。下一步建议：请先调用 avenlo_memory_experience({ action: "list" }) 查看候选的 allowsShared 标记后重试。'])
      }
      const own = events.filter(event => event.seq >= inheritedEventCount)
      const end = own.find(event => event.type === 'turn/end' && event.seq === candidate.seqs[2])
      const turnStart = end?.type === 'turn/end' ? own.find(event => event.type === 'turn/start' && event.data.turn === end.data.turn && event.seq < end.seq) : undefined
      const currentCall = own.findLast(event => event.type === 'tool/call' && event.data.callId === exec.rootCallId)
      for (const event of own) {
        if (event.type !== 'user/message') continue
        if (turnStart !== undefined && event.seq <= turnStart.seq) continue
        if (currentCall !== undefined && event.seq >= currentCall.seq) continue
        const inputText = readVerifiedUserEventText(agent.ctx, agent.session.id, event)
        if (inputText !== undefined) refuseDeniedWrite(inputText)
      }
      if (args.category === 'shared_experience' && candidate.sharedSeq === undefined) {
        throw new Error('memory: 该回合没有可核验的真人输入（allowsShared=false），不能记作 shared_experience。下一步建议：请改用 category="ai_background"，或重新调用 avenlo_memory_experience({ action: "list" }) 选择 allowsShared=true 的候选。')
      }
      const shared = args.category === 'shared_experience'
      const text = shared ? `用户与我在同一回合互动。${candidate.text}` : candidate.text
      const view = store.applySessionPolicyToView(memoryView(agent.ctx, agent.session.id))
      if (view.lens === 'incognito') {
        throw new Error('memory: 当前会话已开启无痕模式，禁止写入经历记忆。')
      }
      const selected = args.scope ?? (view.workspaceId === undefined ? 'session' : 'workspace')
      let scope: MemoryScope
      if (selected === 'workspace') {
        if (view.workspaceId === undefined) {
          throw new ToolArgsError(['memory: 当前会话未加入官方工作区，无法使用 scope="workspace"。下一步建议：请改用 scope="session" 或 scope="global"（扩大为 global 须用户确认），或省略 scope 自动选择。'])
        }
        scope = { kind: 'workspace', workspaceId: view.workspaceId }
      } else scope = selected === 'global' ? { kind: 'global' } : { kind: 'session', sessionId: view.sessionId }
      const seqs = shared && candidate.sharedSeq !== undefined ? [candidate.sharedSeq, ...candidate.seqs] : candidate.seqs
      const source = { sessionId: agent.session.id, seqs, nature: 'observed' as const,
        detail: shared ? '当前会话已完成回合中的真人输入、工具调用、结果和回合结束事件。' : '当前会话已完成回合中的工具调用、结果和回合结束事件。' }
      const proceduralSkill = distillProceduralSkill(candidate)
      return { result: JSON.stringify(await host.write({
        category, text, scope, source, kind: 'experience', ...pickDefined({ proceduralSkill }),
      }, view, { agent, signal, view, verifiedSourceText: text }, args.scope === 'global')) }
    },
  })
  return agent.ctx.tools.register(definition)
}
