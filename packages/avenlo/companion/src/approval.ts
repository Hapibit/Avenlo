/** 只对基础人设取得用户手势；成长、全局心情与会话姿态不经此卡。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionRequest, AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { CompanionStore } from './store.ts'
import type { CompanionStyle, PersonaRecord, PersonaUpdate } from './types.ts'

/** 基础设定确认结果；只有 applied 为 true 才发布新状态。 */
export interface PersonaDecision { applied: boolean; persona: PersonaRecord }
/** 真实发起会话和取消信号。 */
export interface PersonaReviewContext { agent?: Agent; signal?: AbortSignal }
/** 官方用户问答的受信 Host 回调。 */
export type AskPersonaApproval = (request: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>

function sassLabel(sass: number): string {
  return sass <= 0 ? '温和' : sass === 1 ? '自然' : '俏皮活泼'
}

const styleLabels: Record<keyof CompanionStyle, string> = {
  length: '回复长度', sass: '调皮档位', playfulness: '调皮程度', proactivity: '主动程度', cute: '可爱表达', action: '文字动作',
  swearLevel: '粗口级别', swearWords: '词表', filler: '语气词', selfMock: '自嘲', custom: '自定义口吻', userAddresses: '对我的称呼',
}

/** 预览、确认与提交绑定同一份基础设定，不能靠模型自称用户同意。 */
export class CompanionHost {
  constructor(private readonly store: CompanionStore, private readonly ask: AskPersonaApproval) {}

  /**
   * 展示全局变更的新旧值，仅明确选择应用才提交。
   * @param update - 基础名称、说明与风格变更；不包含成长或心情。
   * @param context - 实际用户会话与取消信号。
   * @returns 应用结果与真实当前人设；跳过和文字回答均不落盘。
   */
  async updatePersona(update: PersonaUpdate, context: PersonaReviewContext = {}): Promise<PersonaDecision> {
    context.signal?.throwIfAborted()
    const before = this.store.persona()
    const next = this.store.previewPersona(update)
    const changes: string[] = []
    if (next.name !== before.name) changes.push(`名称：${JSON.stringify(before.name)} → ${JSON.stringify(next.name)}`)
    if (next.description !== before.description) changes.push(`基础设定：${JSON.stringify(before.description)} → ${JSON.stringify(next.description)}`)
    for (const key of Object.keys(styleLabels) as (keyof CompanionStyle)[]) {
      if (key === 'sass' && next.style.playfulness !== before.style.playfulness) continue
      if (JSON.stringify(next.style[key]) === JSON.stringify(before.style[key])) continue
      if (key === 'playfulness') {
        changes.push(`${styleLabels.playfulness}：${before.style.playfulness}（${sassLabel(before.style.sass)}） → ${next.style.playfulness}（${sassLabel(next.style.sass)}）`)
      } else if (key === 'sass') {
        changes.push(`${styleLabels.sass}：${sassLabel(before.style.sass)} → ${sassLabel(next.style.sass)}`)
      } else {
        changes.push(`${styleLabels[key]}：${JSON.stringify(before.style[key])} → ${JSON.stringify(next.style[key])}`)
      }
    }
    if (changes.length === 0) return { applied: false, persona: before }
    const id = `avenlo-persona:${randomUUID()}`
    let result: AskUserQuestionAnswer
    try {
      result = await this.ask({
        questions: [{
          id, header: '确认基础人设', multiSelect: false,
          question: '是否应用这些基础人设变更？',
          detail: `这些修改全局生效，其他会话也会使用同一设定。\n\n${changes.join('\n\n')}`,
          options: [{ label: '应用' }, { label: '取消' }],
        }],
        ...context.agent === undefined ? {} : { agent: context.agent },
        ...context.signal === undefined ? {} : { signal: context.signal },
      })
    } catch (error) {
      context.signal?.throwIfAborted()
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ASK_CANCELLED') return { applied: false, persona: this.store.persona() }
      throw error
    }
    context.signal?.throwIfAborted()
    if (result.answers.some(answer => answer.id !== id) || result.answers.length > 1) throw new Error('companion: 回答不属于本次基础人设确认。')
    const answer = result.answers[0]
    if (answer === undefined || answer.selected.length === 0 || answer.selected[0] === '取消') return { applied: false, persona: this.store.persona() }
    if (answer.selected.length !== 1 || answer.selected[0] !== '应用') throw new Error('companion: 请使用本题展示的单选项。')
    await this.store.updatePersona(update, context.signal, { name: before.name, description: before.description, style: before.style })
    return { applied: true, persona: this.store.persona() }
  }
}
