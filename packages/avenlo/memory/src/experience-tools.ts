/** 从所属 Session 已完成的工具事件中选择可核验的经历。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MemoryHost } from './approval.ts'
import { refuseDeniedWrite } from './authority.ts'
import { distillProceduralSkill, experienceCandidates } from './experience.ts'
import type { MemoryStore } from './store.ts'
import { registerMemoryToolWithDeferral } from './tools.ts'
import type { MemoryScope } from './types.ts'
import { isLiveNonSubagentRoot } from './subagent-bridge.ts'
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
  _store: MemoryStore,
  host: MemoryHost,
  lifetime: AbortSignal,
  observe: (sessionId: SessionId, signal: AbortSignal) => Promise<{
    events: readonly SessionEvent[]
    inheritedEventCount: number
    [Symbol.dispose](): void
  }>,
): () => void {
  const control = (caller: Agent | undefined, signal: AbortSignal): AbortSignal => {
    if (caller !== agent || agent.ctx.get('agents')?.get(agent.id) !== agent) throw new Error('memory: 调用方不是登记时的 live Agent。')
    if (!isLiveNonSubagentRoot(agent.ctx.get('agents'), agent)) throw new Error('memory: 子任务不能自动取得主会话的长期记忆。')
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    return combined
  }
  const definition = defineTool({
    name: 'avenlo_memory_experience',
    planAccess: args => args.action === 'list' ? 'read' : undefined,
    isConcurrencySafe: args => args.action === 'list',
    timeoutMs: 30_000,
    description: '列出本会话已完成回合中工具报告成功的经历候选；选择候选可记为自身经历或有真人同回合输入的共同经历。工具报告不证明业务整体成功或用户掌握。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'remember'] },
      candidate_id: { type: 'string', description: 'remember 时选择刚列出的候选身份。' },
      category: { type: 'string', enum: ['ai_background', 'shared_experience'] },
      scope: { type: 'string', enum: ['global', 'workspace', 'session'], description: '默认当前官方工作区，没有工作区时仅限本会话。扩大为 global 须用户确认。' },
    },
    output,
    async execute(args, exec) {
      const signal = control(exec.agent, exec.signal)
      const allowed = args.action === 'list' ? ['action'] : ['action', 'candidate_id', 'category', 'scope']
      if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('memory: 经历工具不接受其他字段。')
      if (args.action === 'remember' && (typeof args.candidate_id !== 'string' || !/^\d+:\d+:\d+$/u.test(args.candidate_id)
        || args.candidate_id.length > 64 || (args.category !== 'ai_background' && args.category !== 'shared_experience'))) {
        throw new Error('memory: 请选择有效候选和经历类别。')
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
      if (candidate === undefined) throw new Error('memory: 经历候选已失效，请重新列出。')
      const category = args.category
      if (category === undefined) throw new Error('memory: 请选择有效候选和经历类别。')
      const own = events.filter(event => event.seq >= inheritedEventCount)
      const end = own.find(event => event.type === 'turn/end' && event.seq === candidate.seqs[2])
      const turnStart = end?.type === 'turn/end' ? own.find(event => event.type === 'turn/start' && event.data.turn === end.data.turn && event.seq < end.seq) : undefined
      const currentCall = own.findLast(event => event.type === 'tool/call' && event.data.callId === exec.rootCallId)
      for (const event of own) {
        if (event.type !== 'user/message') continue
        if (turnStart !== undefined && event.seq <= turnStart.seq) continue
        if (currentCall !== undefined && event.seq >= currentCall.seq) continue
        const sourceKind: string = event.data.source.kind
        let inputText: string | undefined
        if (sourceKind === 'user') {
          inputText = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        } else if (
          sourceKind === 'avenlo-pet'
          && !('principal' in event.data.source && event.data.source.principal !== undefined)
          && typeof event.data.id === 'string'
          && event.data.id.length > 0
        ) {
          inputText = agent.ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(agent.session.id, String(event.data.id))?.trim()
        } else if (
          sourceKind === 'avenlo-voice'
          && typeof event.data.id === 'string'
          && event.data.id.length > 0
        ) {
          inputText = agent.ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, String(event.data.id))?.trim()
        }
        if (inputText !== undefined && inputText.length > 0) {
          refuseDeniedWrite(inputText)
        }
      }
      if (args.category === 'shared_experience' && candidate.sharedSeq === undefined) throw new Error('memory: 该回合没有可核验的真人输入，不能记作共同经历。')
      const shared = args.category === 'shared_experience'
      const text = shared ? `用户与我在同一回合互动。${candidate.text}` : candidate.text
      const view = memoryView(agent.ctx, agent.session.id)
      const selected = args.scope ?? (view.workspaceId === undefined ? 'session' : 'workspace')
      let scope: MemoryScope
      if (selected === 'workspace') {
        if (view.workspaceId === undefined) throw new Error('memory: 当前会话未加入官方工作区。')
        scope = { kind: 'workspace', workspaceId: view.workspaceId }
      } else scope = selected === 'global' ? { kind: 'global' } : { kind: 'session', sessionId: view.sessionId }
      const seqs = shared && candidate.sharedSeq !== undefined ? [candidate.sharedSeq, ...candidate.seqs] : candidate.seqs
      const source = { sessionId: agent.session.id, seqs, nature: 'observed' as const,
        detail: shared ? '当前会话已完成回合中的真人输入、工具调用、结果和回合结束事件。' : '当前会话已完成回合中的工具调用、结果和回合结束事件。' }
      const proceduralSkill = distillProceduralSkill(candidate)
      return { result: JSON.stringify(await host.write({
        category,
        text,
        scope,
        source,
        kind: 'experience',
        ...(proceduralSkill === undefined ? {} : { proceduralSkill }),
      }, view, { agent, signal, view, verifiedSourceText: text }, args.scope === 'global')) }
    },
  })
  return registerMemoryToolWithDeferral(agent, definition, {
    category: 'memory',
    keywords: ['memory', 'experience', 'tool', 'skill', '经历', '经验', '工具链'],
  })
}
