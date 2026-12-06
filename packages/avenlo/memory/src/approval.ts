/** 用户手势由官方问答直接送达 Host；模型不能提交 approved 标志。 */
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionRequest, AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { MemoryStore } from './store.ts'
import type { MemoryId, MemoryDecision, MemoryDraft, RecentNote, RecentNoteInput, MemoryProposal, MemoryScope, MemoryView, MemoryWriteResult } from './types.ts'
import { contentRevision, defaultScope, needsSensitiveConfirmation, refuseSecrets, visible as inScope } from './evolution.ts'

function formatScopeLabel(scope: MemoryScope | undefined): string {
  if (scope === undefined || scope.kind === 'global') return '全局（global，所有会话可用）'
  if (scope.kind === 'workspace') return `当前工作区（workspace: ${scope.workspaceId}）`
  return '仅当前会话（session）'
}

/** 真实操作归属与取消信号；独立 Host 测试可不提供 Agent。 */
export interface ReviewContext {
  agent?: Agent
  signal?: AbortSignal
  view?: MemoryView
  confirmRecent?: boolean
  /** 可信入口已核验的源全文，只在本次调用传递，不写入持久文档或问题卡。 */
  verifiedSourceText?: string
}
/** 官方问答的受信回调，答案不能由模型工具参数提供。 */
export type AskMemoryApproval = (request: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>
/** 只有实际确认的身份才进入 forgotten；取消保持空列表。 */
export interface ForgetDecision { forgotten: readonly MemoryId[]; cancelled: boolean }
/** 共享决策可降为本会话，也可取消而不写入。 */
export interface RecentDecision { note?: RecentNote; cancelled: boolean }

/** 一个 Host 拥有批准、删除及近窗分享的用户手势。 */
export class MemoryHost {
  constructor(private readonly store: MemoryStore, private readonly requestAnswer: AskMemoryApproval) {}

  /** 出示一条或一批草稿，一次提交可分别批准、拒绝或保留。
   * @param ids - 用户选择或工具点名的稳定条目身份。
   * @param context - 真实发起 Agent、来源范围与取消信号。
   * @returns 实际批准与拒绝的身份；未选项继续留在草稿。
   */
  confirm(ids: MemoryId | readonly MemoryId[], context: ReviewContext = {}): Promise<MemoryDecision> {
    return this.review(ids, false, context)
  }

  /** 出示待拒绝草稿；跳过或取消仍保留。
   * @param ids - 用户选择或工具点名的稳定条目身份。
   * @param context - 真实发起 Agent、来源范围与取消信号。
   * @returns 实际拒绝身份；跳过不改草稿。
   */
  reject(ids: MemoryId | readonly MemoryId[], context: ReviewContext = {}): Promise<MemoryDecision> {
    return this.review(ids, true, context)
  }

  /** 缺少可信原文授权、敏感内容或范围升级时展示精确正文与范围。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param context - 真实发起 Agent、来源范围与取消信号。
   * @param confirm - 是否须先取得官方用户问答的明确保存选择。
   * @returns 生效/草稿/去重结果或无提交的取消。
   */
  async write(
    input: MemoryProposal, view: MemoryView, context: ReviewContext, confirm: boolean,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    context.signal?.throwIfAborted()
    const baseCommitSeq = this.store.getCommitSeq()
    input = structuredClone(input)
    input.scope ??= defaultScope(input.text, view, input.expiresAt)
    refuseSecrets(context.verifiedSourceText ?? input.text); refuseSecrets(input.text); refuseSecrets(input.source.detail)
    let approval: string | undefined
    let expectedTargets: readonly MemoryId[] | undefined
    if (confirm || needsSensitiveConfirmation(input.text, input.source.detail)) {
      input = this.store.prepareWrite(input, view)
      expectedTargets = input.merge ?? (input.replaces === undefined ? [] : [input.replaces])
      approval = await this.allowRetention(input, view, context, false)
      if (approval === undefined) return { cancelled: true }
    }
    return this.store.remember(input, view, context.signal, {
      baseCommitSeq,
      ...(context.verifiedSourceText === undefined ? {} : { verifiedSourceText: context.verifiedSourceText }),
      ...(approval === undefined ? {} : { confirmed: true, approval }),
      ...(expectedTargets === undefined ? {} : { expectedTargets }),
    })
  }

  /** 提出草稿；敏感字段先取得保留许可，草稿仍不自动生效。
   * @param input - 工具已校验真实来源与文字支持的候选。
   * @param view - 当前调用范围，引用在展示和提交阶段分别验证。
   * @param context - 当前操作的用户问答、取消和源全文证据。
   * @returns 未生效草稿或未写入的取消。
   */
  async propose(input: MemoryProposal, view: MemoryView, context: ReviewContext): Promise<{ state: 'draft'; draft: MemoryDraft } | { cancelled: true }> {
    context.signal?.throwIfAborted()
    input = structuredClone(input)
    refuseSecrets(context.verifiedSourceText ?? input.text); refuseSecrets(input.text); refuseSecrets(input.source.detail)
    const sensitive = needsSensitiveConfirmation(input.text, input.source.detail)
    if (sensitive) input = this.store.prepareWrite(input, view)
    const expectedTargets = sensitive ? input.merge ?? (input.replaces === undefined ? [] : [input.replaces]) : undefined
    if (sensitive && await this.allowRetention(input, view, context, true) === undefined) return { cancelled: true }
    const draft = await this.store.propose(input, context.signal, view, context.verifiedSourceText, sensitive, expectedTargets)
    return { state: 'draft', draft }
  }

  private async allowRetention(
    input: MemoryProposal, view: MemoryView, context: ReviewContext, pendingOnly: boolean,
  ): Promise<string | undefined> {
    const describe = (ids: readonly MemoryId[]) => ids.map((id) => {
      const row = this.store.get(id, view)
      if (row === undefined) throw new Error('memory: 引用目标已不可用或不可见，请重新选择。')
      return `${id}：${row.text}`
    }).join('\n')
    const replacement = input.replaces === undefined ? '' : `更正目标：\n${describe([input.replaces])}\n`
    const merge = input.merge === undefined ? '' : `合并目标（保存后停用原值及派生内容）：\n${describe(input.merge)}\n`
    const derived = input.derivedFrom === undefined ? '' : `派生来源：\n${describe(input.derivedFrom)}\n`
    const choice = pendingOnly ? '保留草稿' : '保存记忆'
    const question: AskUserQuestionItem = { id: `avenlo-write:${randomUUID()}`, header: '记忆变更', multiSelect: false,
      question: pendingOnly ? '是否将以下敏感内容保留为待审批草稿？' : '是否按以下正文、来源说明和范围保存记忆？',
      detail: `${replacement}${merge}${derived}新值：${input.text}\n来源说明：${input.source.detail}\n类别：${input.category}\n性质：${input.source.nature}\n范围：${formatScopeLabel(input.scope)}\n${input.expiresAt === undefined ? '' : `到期：${input.expiresAt}\n`}${pendingOnly ? '保留后仍未生效，需用户主动审批。' : '谨慎模式开启时先留草稿，后续需用户主动审批。'}`,
      options: [{ label: choice }, { label: '取消' }] }
    return this.selected(await this.ask([question], context), question) === choice ? question.id : undefined
  }

  /**
   * 用户看过正文并确认后才失效事实及派生内容。
   * @param input - 一条或最多20条已生效记忆的身份。
   * @param context - 实际发起者与取消信号；省略view仅允许全局条目。
   * @returns 已删除身份；用户取消不抛协议错误。
   */
  async forget(input: MemoryId | readonly MemoryId[], context: ReviewContext = {}): Promise<ForgetDecision> {
    const ids = typeof input === 'string' ? [input] : [...input]
    if (ids.length === 0 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('memory: 需要1–20个不同的记忆身份。')
    const records = ids.map((id) => {
      const record = this.store.getForgettable(id, context.view)
      if (record === undefined || !inScope(record.scope, context.view)) throw new Error('memory: 待忘记条目已失效、不存在或不可见。')
      return record
    })
    const question: AskUserQuestionItem = {
      id: `avenlo-forget:${randomUUID()}`, header: '忘记记忆', multiSelect: false,
      question: '是否忘记以下条目及其历史版本、派生内容与同源近期要点？',
      detail: records.map((record, index) => `${index + 1}. ${record.text}\n来源：${record.source.detail}`).join('\n\n'),
      options: [{ label: '确认忘记' }, { label: '取消' }],
    }
    const result = await this.ask([question], context)
    if (this.selected(result, question) !== '确认忘记') return { forgotten: [], cancelled: true }
    if (records.some((record) => { const current = this.store.getForgettable(record.id, context.view); return current === undefined || !isDeepStrictEqual(contentRevision(current), contentRevision(record)) })) throw new Error('memory: 条目已变化，请重新确认忘记范围。')
    await this.store.forget(ids, context.signal, records, context.view)
    return { forgotten: ids, cancelled: false }
  }

  /**
   * 共享近窗必须先取得用户选择；本会话事件无需跨会话许可。
   * @param input - 已由调用工具绑定真实来源的短要点。
   * @param context - 实际发起者与取消信号。
   * @returns 实际保存的要点，或无写入的取消结果。
   */
  async retainRecent(input: RecentNoteInput, context: ReviewContext = {}): Promise<RecentDecision> {
    context.signal?.throwIfAborted()
    input = structuredClone(input)
    this.store.validateRecent(input, context.view, context.verifiedSourceText)
    let sharing = input.sharing
    const sensitive = needsSensitiveConfirmation(input.text, input.source.detail)
    let confirmed = false
    if (sharing === 'session' && (context.confirmRecent || sensitive)) {
      const question: AskUserQuestionItem = { id: `avenlo-recent:${randomUUID()}`, header: '近期要点', multiSelect: false,
        question: '是否在本会话保留这条近期要点？', detail: `${input.text}\n来源：${input.source.detail}`,
        options: [{ label: '保留要点' }, { label: '取消' }] }
      if (this.selected(await this.ask([question], context), question) !== '保留要点') return { cancelled: true }
      confirmed = true
    }
    if (sharing === 'shared') {
      const question: AskUserQuestionItem = {
        id: `avenlo-share:${randomUUID()}`, header: '分享近期要点', multiSelect: false,
        question: sensitive ? '是否保留这条含敏感内容的近期要点，可以供哪些会话使用？' : '这条近期要点可以供哪些会话使用？', detail: `${input.text}\n来源：${input.source.detail}`,
        options: [{ label: '仅本会话' }, { label: '分享到其他会话' }, { label: '取消' }],
      }
      const selected = this.selected(await this.ask([question], context), question)
      if (selected !== '仅本会话' && selected !== '分享到其他会话') return { cancelled: true }
      sharing = selected === '仅本会话' ? 'session' : 'shared'
      confirmed = true
    }
    return {
      note: await this.store.appendRecent({ ...input, sharing }, context.signal, context.view, context.verifiedSourceText, confirmed),
      cancelled: false,
    }
  }

  private async ask(questions: readonly AskUserQuestionItem[], context: ReviewContext): Promise<AskUserQuestionAnswer> {
    context.signal?.throwIfAborted()
    try {
      const answer = await this.requestAnswer({ questions: [...questions],
        ...context.agent === undefined ? {} : { agent: context.agent },
        ...context.signal === undefined ? {} : { signal: context.signal },
      })
      context.signal?.throwIfAborted()
      const expected = new Set(questions.map(question => question.id))
      const received = new Set<string>()
      for (const item of answer.answers) {
        if (!expected.has(item.id) || received.has(item.id)) throw new Error('memory: 回答不属于本次问题，或重复提交。')
        received.add(item.id)
      }
      return answer
    } catch (error) {
      context.signal?.throwIfAborted()
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ASK_CANCELLED') return { answers: [] }
      throw error
    }
  }

  private selected(answer: AskUserQuestionAnswer, question: AskUserQuestionItem): string | undefined {
    const item = answer.answers.find(item => item.id === question.id)
    if (item === undefined || item.selected.length === 0) return undefined
    if (item.selected.length !== 1 || !question.options?.some(option => option.label === item.selected[0])) throw new Error('memory: 请使用本题展示的单选项。')
    // Composer 可同时带注释；明确选项才是本题的用户决定。
    return item.selected[0]
  }

  private async review(ids: MemoryId | readonly MemoryId[], rejectOnly: boolean, context: ReviewContext): Promise<MemoryDecision> {
    context.signal?.throwIfAborted()
    const review = this.store.createReview(ids, context.view)
    if (review.drafts.length > 8) throw new Error('一次最多展示8条草稿，请分批处理。')
    const questions: AskUserQuestionItem[] = review.drafts.map((draft) => {
      const category = draft.category === 'user_fact' ? '用户事实' : draft.category === 'ai_background' ? 'AI 背景' : '共同经历'
      const nature = draft.source.nature === 'fictional' ? '角色设定或模拟经历' : draft.source.nature === 'observed' ? '原事件观察' : '用户原会话表述，未经外部核验'
      const replacement = draft.replaces === undefined ? '' : `\n更正：${this.store.get(draft.replaces, context.view)?.text ?? '原条目已失效'}，批准后停用旧事实及派生内容。`
      const derivedAffected = this.store.affectedDerivedForDraft(draft, context.view)
      const derivedNote = derivedAffected.length === 0
        ? ''
        : `\n连带影响派生条目（${String(derivedAffected.length)} 条）：${derivedAffected.slice(0, 5).map(r => r.text.slice(0, 60)).join('；')}`
      const description = `${draft.text}\n类别：${category}\n性质：${nature}\n范围：${formatScopeLabel(draft.scope)}\n来源：${draft.source.detail}${replacement}${draft.merge === undefined ? '' : `\n合并：${draft.merge.join(', ')}`}${derivedNote}`
      const labels = rejectOnly ? ['拒绝', '保留草稿'] : ['批准', '拒绝', '保留草稿']
      return { id: `avenlo-memory:${review.id}:${draft.id}`, header: '记忆写回',
        question: '如何处理这条记忆草稿？', multiSelect: false,
        options: labels.map(label => ({ label, description })),
      }
    })
    const answer = await this.ask(questions, context)
    const approve: MemoryId[] = [], reject: MemoryId[] = []
    for (const [index, question] of questions.entries()) {
      const selected = this.selected(answer, question)
      const draft = review.drafts[index]
      if (draft === undefined) throw new Error('memory: review selection no longer matches its draft')
      if (selected === '批准') approve.push(draft.id)
      if (selected === '拒绝') reject.push(draft.id)
    }
    return this.store.completeReview(review, { approve, reject }, context.signal)
  }
}
