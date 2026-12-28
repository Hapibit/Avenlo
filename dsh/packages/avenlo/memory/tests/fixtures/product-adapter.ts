/** Test-only external model and human-answerer replacement over the production profile. */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-user-questions'

export const name = 'avenlo-smoke-adapter'
export const inject = ['llm', 'userQuestions', 'agents', 'agentLoop']

function lastToolText(request: GenerateOptions): string {
  return request.messages.findLast(item => item.role === 'tool')?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}
class Adapter extends LlmAdapter {
  private step = 0
  private draftId = ''
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 1_000_000 } })
  }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const runtime = JSON.stringify(
      request.messages
        .filter(item => item.role === 'user' && item.source?.kind === 'runtime-context')
        .map(item => item.content),
    )
    if (!runtime.includes('LOADER_RECENT_SEED') || !runtime.includes('avenlo-companion')) throw new Error('production Host contexts were not assembled')
    const step = this.step++
    const direct = request.messages.some(message => message.role === 'user' && message.source?.kind === 'user'
      && message.content.some(block => block.type === 'text' && block.text.includes('LOADER_DIRECT_FACT')))
    let call: { name: string; arguments: object } | undefined
    if (direct) {
      if (step === 0) call = { name: 'avenlo_memory_remember', arguments: { category: 'user_fact', text: '用户喜欢用图解释（LOADER_DIRECT_FACT）', detail: '本轮CLI原文；缺少user-rpc标记，须先经官方问答确认', nature: 'reported' } }
      else if (step === 1) {
        const value: unknown = JSON.parse(lastToolText(request))
        if (typeof value !== 'object' || value === null || !('state' in value) || value.state !== 'active') throw new Error('default memory did not become active')
        call = { name: 'avenlo_memory_search', arguments: { query: 'LOADER_DIRECT_FACT' } }
      } else if (step === 2) {
        if (!lastToolText(request).includes('LOADER_DIRECT_FACT')) throw new Error('direct memory was not recalled')
      } else throw new Error('unexpected direct-memory step')
    } else if (step === 0) call = { name: 'avenlo_companion_profile_set', arguments: { name: 'AVENLO_SMOKE_COMPANION', description: '合成测试搭子设定' } }
    else if (step === 1) call = { name: 'avenlo_memory_draft', arguments: { category: 'user_fact', text: '用户喜欢用图解释（LOADER_USER_FACT）', detail: '本地测试任务的合成用户表述', nature: 'reported' } }
    else if (step === 2) {
      const value: unknown = JSON.parse(lastToolText(request))
      if (typeof value !== 'object' || value === null || !('draft' in value) || typeof value.draft !== 'object' || value.draft === null || !('id' in value.draft) || typeof value.draft.id !== 'string') throw new Error('draft tool did not return its stable identity')
      this.draftId = value.draft.id
      call = { name: 'avenlo_memory_review', arguments: { ids: [this.draftId] } }
    } else if (step === 3) call = { name: 'avenlo_memory_search', arguments: { query: 'LOADER_USER_FACT' } }
    else if (step === 4) {
      if (!lastToolText(request).includes('LOADER_USER_FACT') || !lastToolText(request).includes('active')) throw new Error('approved memory was not recalled through the production tool')
      call = { name: 'avenlo_recent_note', arguments: { text: 'LOADER_TOOL_RECENT', sharing: 'shared', detail: '本轮合成工具任务已完成的短事件', memory_ids: [this.draftId] } }
    } else if (step !== 5) throw new Error('unexpected extra model step')
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`avenlo-smoke-${step}`), name: call.name, arguments: JSON.stringify(call.arguments) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (!direct && !runtime.includes('AVENLO_SMOKE_COMPANION')) throw new Error('updated persona did not reach the production model request')
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: direct ? 'AVENLO_DIRECT_MEMORY_SMOKE_OK' : 'AVENLO_MEMORY_COMPANION_SMOKE_OK' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
export async function apply(ctx: Context): Promise<void> {
  ctx.llm.registerAdapter(['avenlo-smoke'], new Adapter())
  ctx.on('user-questions/request', async (request, next) => {
    if (!request.questions.every(item => item.id.startsWith('avenlo-'))) return next()
    return { answers: request.questions.map(item => ({ id: item.id, selected: [
      item.id.startsWith('avenlo-persona:') ? '应用' : item.id.startsWith('avenlo-share:') ? '分享到其他会话' : item.id.startsWith('avenlo-write:') ? '保存记忆' : '批准',
    ] })) }
  }, { global: true })
  const handle = await ctx.agents.create({
    sessionId: SessionId('main'),
    agentOptions: { provider: 'avenlo-smoke', model: 'avenlo-smoke' },
    meta: { agentPreset: 'chat', cwd: process.cwd() },
  })
  ctx.effect(() => () => handle.dispose())
}
