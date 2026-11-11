/** 用户批准由同次 Host 问答直接提交；模型不能提交 approved 标志。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionRequest, AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { MemoryStore } from './store.ts'
import type { MemoryId, MemoryDecision } from './types.ts'

/** 真实执行归属与取消信号；无 Agent 仅供独立 Host 消费者使用。 */
export interface ReviewContext { agent?: Agent; signal?: AbortSignal }
/** 官方问答接口的受信调用方，不接受模型提供的批准结果。 */
export type AskMemoryApproval = (request: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>

/** 草稿批准/拒绝的 Host API，单次回答可处理多个草稿。 */
export class MemoryHost {
  constructor(private readonly store: MemoryStore, private readonly ask: AskMemoryApproval) {}

  /** 出示单条或一批精确草稿，接收全批/全拒/部分批准。 */
  confirm(ids: MemoryId | readonly MemoryId[], context: ReviewContext = {}): Promise<MemoryDecision> {
    return this.review(ids, false, context)
  }

  /** 经一次用户回答拒绝一条或一批；用户也可保留草稿。 */
  reject(ids: MemoryId | readonly MemoryId[], context: ReviewContext = {}): Promise<MemoryDecision> {
    return this.review(ids, true, context)
  }

  private async review(ids: MemoryId | readonly MemoryId[], rejectOnly: boolean, context: ReviewContext): Promise<MemoryDecision> {
    context.signal?.throwIfAborted()
    const review = this.store.createReview(ids)
    if (review.drafts.length > 8) throw new Error('一次最多展示 8 条草稿，请分批处理。')
    const questionId = `avenlo-memory:${review.id}`
    const partial = new Map(review.drafts.map((draft, index) => [`批准第 ${index + 1} 条`, draft.id]))
    const detail = review.drafts.map((draft, index) => {
      const nature = draft.source.nature === 'fictional' ? '角色设定或模拟经历'
        : draft.source.nature === 'observed' ? '有原事件引用的观察' : '原会话表述，未经外部核验'
      const category = draft.category === 'user_fact' ? '用户事实' : draft.category === 'ai_background' ? 'AI 背景' : '共同经历'
      const replacement = draft.replaces === undefined ? '新增条目'
        : `更正旧条目：${this.store.get(draft.replaces)?.text ?? '原条目已失效'}；批准后停用旧事实及其派生内容。`
      return `${index + 1}. ${draft.text}\n归属：${category}\n性质：${nature}\n来源：${draft.source.detail}\n操作：${replacement}`
    }).join('\n\n')
    const options = rejectOnly
      ? [{ label: '拒绝全部' }, { label: '保留草稿' }]
      : [{ label: '批准全部' }, { label: '拒绝全部' }, ...[...partial.keys()].map(label => ({ label }))]
    const result = await this.ask({
      questions: [{
        id: questionId,
        question: rejectOnly ? '是否丢弃这些待批准的记忆草稿？' : '哪些内容可以加入长期记忆？未选择的条目继续保留为草稿。',
        header: '记忆写回', detail, options, multiSelect: !rejectOnly,
      }],
      ...context.agent === undefined ? {} : { agent: context.agent },
      ...context.signal === undefined ? {} : { signal: context.signal },
    })
    context.signal?.throwIfAborted()
    const answer = result.answers[0]
    if (result.answers.length !== 1 || answer?.id !== questionId) throw new Error('memory: 回答不属于本次批准问题。')
    if (answer.custom?.trim() || answer.selected.length === 0 || new Set(answer.selected).size !== answer.selected.length) {
      throw new Error('memory: 请使用明确的批准/拒绝选择；自由文本回答不视为批准。')
    }
    const allowed = new Set(options.map(item => item.label))
    if (answer.selected.some(label => !allowed.has(label))) throw new Error('memory: 回答包含未展示的选择。')
    const all = review.drafts.map(item => item.id)
    let decision: MemoryDecision
    if (answer.selected.includes('拒绝全部')) {
      if (answer.selected.length !== 1) throw new Error('memory: 批准和拒绝选择冲突。')
      decision = { approve: [], reject: all }
    } else if (answer.selected.includes('批准全部')) {
      if (answer.selected.length !== 1) throw new Error('memory: 全批与部分选择不能混用。')
      decision = { approve: all, reject: [] }
    } else if (rejectOnly) {
      decision = { approve: [], reject: [] }
    } else {
      decision = { approve: answer.selected.map(label => partial.get(label)!), reject: [] }
    }
    return this.store.completeReview(review, decision, context.signal)
  }
}
