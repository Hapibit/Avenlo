import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, MessageSource, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionRequest, AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { MemoryStore } from '../src/store.ts'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { createChatRootAgent, getOwnerMemoryUi } from './memory-test-helpers.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
    'dsh-livevoice': { kind: 'dsh-livevoice' }
    'avenlo-companion-generation': {
      kind: 'avenlo-companion-generation'
      requestId: string
      purpose: 'generation' | 'style-trial' | 'growth-evolution'
    }
  }
}

class Adapter extends LlmAdapter {
  pending: { name: string; args: () => object } | undefined
  recoverMissingSource: { name: string; args: object } | undefined
  readonly requests: GenerateOptions[] = []
  private serial = 0
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    let call = this.pending; this.pending = undefined
    const recovery = this.recoverMissingSource
    if (call === undefined && recovery !== undefined) {
      this.recoverMissingSource = undefined
      const text = request.messages.findLast(message => message.role === 'tool')?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
      const matched = /source_refs=(\[[^\r\n]*\])/u.exec(text)
      if (matched !== null) {
        const refs: unknown = JSON.parse(matched[1] ?? '[]')
        if (Array.isArray(refs)) {
          const items: readonly unknown[] = refs
          let matchedSeq: number | undefined
          for (const item of items) {
            if (typeof item === 'object' && item !== null) {
              const seqVal: unknown = Reflect.get(item, 'seq')
              const textVal: unknown = Reflect.get(item, 'text')
              if (
                typeof seqVal === 'number'
                && (items.length === 1 || (typeof textVal === 'string' && textVal.includes('咖啡')))
              ) {
                matchedSeq = seqVal
              }
            }
          }
          if (matchedSeq !== undefined) {
            call = { name: recovery.name, args: () => ({ ...recovery.args, source_seq: matchedSeq }) }
          }
        }
      }
    }
    if (call) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`natural-${++this.serial}`), name: call.name, arguments: JSON.stringify(call.args()) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); vi.unstubAllEnvs(); vi.restoreAllMocks() })
async function fixture(answer?: (request: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>, lateMount = false) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-natural-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-natural-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context(); cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  let choice = '取消', questions = 0
  ctx.on('user-questions/request', async (request) => { questions++; return answer === undefined ? { answers: request.questions.map(question => ({ id: question.id, selected: [choice] })) } : answer(request) })
  const mountMemory = async () => { await ctx.plugin(memory) }
  if (!lateMount) await mountMemory()
  const adapter = new Adapter(); ctx.llm.registerAdapter(['mock'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('natural-root'), { provider: 'mock', model: 'mock' })
  const send = async (text: string, name: string, args: object, owner = true, sourceOverride?: MessageSource) => {
    adapter.pending = { name, args: () => ({ ...args, ...('source_seq' in args && args.source_seq === 'current' ? { source_seq: agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')!.seq } : {}) }) }
    const source = sourceOverride ?? (owner ? { kind: 'user' as const, rpcId: `test-${agent.session.seq}` } : { kind: 'user' as const })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    await agent.whenIdle()
    return agent.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message
  }
  const say = async (text: string) => {
    const source = { kind: 'user' as const, rpcId: `test-${agent.session.seq}` }
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    await agent.whenIdle()
    return agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')!.seq
  }
  return { ctx, agent, adapter, send, say, mountMemory, questions: () => questions, choose: (value: string) => { choice = value }, store: () => MemoryStore.open(join(root, 'avenlo')) }
}
const proposal = (text: string) => ({ text, category: 'user_fact', detail: '本轮用户原话', nature: 'reported' })

it('rejects implicit memory authorization when the minimum host only observed a late session suffix', async () => {
  const h = await fixture(undefined, true)
  await h.say('先聊点别的')
  await h.mountMemory()

  const result = await h.send('请记住我喜欢茶', 'avenlo_memory_remember', proposal('我喜欢茶'))

  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('memory: 当前会话的来源记录不完整。')
  expect((await h.store()).listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it.each(['remember', 'draft', 'recent_note'] as const)('rejects default retention phrasings for credentials through the real %s tool', async (operation) => {
  for (const text of ['把密码记下来：IsolationExample9', '记住我的卡号 1111 2222 3333 4444', '记住我的卡号 1111-2222-3333-4444', '请记住我的 PIN: 847293', '请记住我的PIN: 847293', '记住我的护照号 G12345678', '请记住我的PIN847293', '记住我的卡号 12-34-56']) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(operation === 'recent_note' ? `${text}；今天在家` : text,
      operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text))
    expect(result?.isError, text).toBe(true); expect(JSON.stringify(result), text).toContain('敏感')
    expect(h.questions(), text).toBe(0)
    const reopened = await h.store()
    expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
  }
})

it.each(['我有糖尿病', '我有高血压', '我患有高血压', '我得了糖尿病', '我收入不高'])('asks before retaining the actual health or financial body through every tool: %s', async (text) => {
  for (const operation of ['remember', 'draft', 'recent_note'] as const) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(operation === 'recent_note' ? `${text}；今天在家` : text,
      operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text))
    expect(result?.isError).not.toBe(true)
    expect(h.questions(), operation).toBe(1)
    expect(JSON.stringify(result)).toMatch(/cancelled[^a-z]+true/u)
    const reopened = await h.store()
    expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
  }
})

it.each(['我喜欢茶', '我有一只猫', '我有一个想法'])('retains a harmless body without a sensitive card through every tool: %s', async (text) => {
  for (const operation of ['remember', 'draft', 'recent_note'] as const) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(operation === 'recent_note' ? `${text}；今天在家` : text,
      operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text))
    expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(0)
    const reopened = await h.store()
    const rows = operation === 'draft' ? reopened.drafts() : operation === 'recent_note' ? reopened.recentNotes(view) : reopened.listApproved(view)
    expect(rows.map(row => row.text)).toEqual([text])
  }
})

it('accepts a final voice transcript as memory evidence and rejects a voice handoff', async () => {
  const voice = { kind: 'user' as const, form: 'voice-final' as const, callToken: 'call-1', transcriptId: 't-1' }
  const h = await fixture()
  const result = await h.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true, voice)
  expect(result?.isError).not.toBe(true)
  expect(h.questions()).toBe(0)
  expect((await h.store()).listApproved({ sessionId: h.agent.session.id }).map(row => row.text)).toContain('我喜欢蓝色')

  const handoff = await fixture()
  const rejected = await handoff.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true, { kind: 'avenlo-voice' })
  expect(rejected?.isError).toBe(true)
  const legacyRejected = await handoff.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true, { kind: 'dsh-livevoice' })
  expect(legacyRejected?.isError).toBe(true)
  expect((await handoff.store()).listApproved({ sessionId: handoff.agent.session.id })).toEqual([])
})

it('does not treat a plugin-generated user-role request as memory evidence', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const result = await h.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true,
    { kind: 'avenlo-companion-generation', requestId: 'generated-1', purpose: 'generation' })
  expect(result?.isError).toBe(true)
  expect(h.questions()).toBe(0)
  expect((await h.store()).listApproved(view)).toEqual([])
})

it('requires confirmation for a user-role message carrying an internal context form', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const relaySource = { kind: 'user' as const, form: 'relay' as const, rpcId: 'internal-1' }
  const result = await h.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true, relaySource)
  expect(result?.isError).not.toBe(true)
  expect(h.questions()).toBe(1)
  expect(JSON.stringify(result)).toMatch(/cancelled[^a-z]+true/u)
  expect((await h.store()).listApproved(view)).toEqual([])
})

it('uses final voice text across remember, correct, recent and forget', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const voice = (n: number) => ({ kind: 'user' as const, form: 'voice-final' as const, callToken: 'call-1', transcriptId: `t-${n}` })
  const remember = await h.send('请记住我喜欢蓝色', 'avenlo_memory_remember', proposal('我喜欢蓝色'), true, voice(1))
  expect(remember?.isError).not.toBe(true)
  const [row] = (await h.store()).listApproved(view)
  expect(row?.text).toBe('我喜欢蓝色')
  const correct = await h.send('请把喜欢蓝色更正为喜欢绿色', 'avenlo_memory_correct',
    { ...proposal('我喜欢绿色'), replaces: row!.id, source_seq: 'current' }, true, voice(2))
  expect(correct?.isError).not.toBe(true)
  const [corrected] = (await h.store()).listApproved(view)
  expect(corrected?.text).toBe('我喜欢绿色')
  const recent = await h.send('请记下今天确认喜欢绿色', 'avenlo_recent_note',
    { text: '今天确认喜欢绿色', detail: '本轮语音原话', sharing: 'session', source_seq: 'current' }, true, voice(3))
  expect(recent?.isError).not.toBe(true)
  expect((await h.store()).recentNotes(view).map(note => note.text)).toContain('今天确认喜欢绿色')
  const forget = await h.send('请忘记我喜欢绿色', 'avenlo_memory_forget',
    { ids: [corrected!.id], source_seq: 'current' }, true, voice(4))
  expect(forget?.isError).not.toBe(true)
  expect((await h.store()).listApproved(view)).toEqual([])
})

it.each(['remember', 'draft', 'recent_note'] as const)('rejects annotated and unseparated credential values through %s', async (operation) => {
  for (const [original, text] of [
    ['记住我的口令（登录用）：\n隔离合成示例', '隔离合成示例'],
    ['记住我的口令【设备登录】：\n隔离合成示例', '隔离合成示例'],
    ['记住我的口令(隔离合成示例)', '我的口令(隔离合成示例)'],
    ['记住我的口令 ABC-123，今天愉快', '我的口令 ABC-123'],
    ['记住我的银行卡 1111 2222 3333 4444，今天愉快', '我的银行卡 1111 2222 3333 4444'],
  ]) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(original!, operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text!))
    expect(result?.isError, original).toBe(true); expect(JSON.stringify(result)).toContain('敏感'); expect(h.questions()).toBe(0)
    const store = await h.store()
    expect(store.history(view)).toEqual([]); expect(store.drafts()).toEqual([]); expect(store.recentNotes(view)).toEqual([])
  }
})

it.each(['我喜欢绿茶', 'PIN 码策略', '我喜欢研究护照号规则', '我喜欢研究密码学', '我的密码策略是长短结合', '我的 token 预算是 2048', '我喜欢研究口令安全', '我喜欢研究口令（安全）',
  '我正在学习 token 的含义', '我正在研究 API key 的使用方法', 'I am studying password hashing'])('does not classify an ordinary topic as a credential: %s', async (text) => {
  const h = await fixture()
  const result = await h.send(`记住${text}`, 'avenlo_memory_remember', proposal(text))
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(0)
  expect((await h.store()).listApproved({ sessionId: h.agent.session.id }).map(row => row.text)).toEqual([text])
})

it.each(['API secret', 'SSH private key', 'Access Key'])('rejects an explicit English credential field: %s', async (label) => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const original = `记住我的 ${label}：\n隔离合成示例`
  const result = await h.send(original, 'avenlo_memory_remember', proposal('隔离合成示例'))
  expect(result?.isError).toBe(true); expect(JSON.stringify(result)).toContain('敏感'); expect(h.questions()).toBe(0)
  const store = await h.store()
  expect(store.history(view)).toEqual([]); expect(store.drafts()).toEqual([]); expect(store.recentNotes(view)).toEqual([])
})

it.each(['我的血压：160/100', '我确诊糖尿病', '我的存款：20万元'])('requires confirmation for explicit personal medical or financial detail: %s', async (detail) => {
  const h = await fixture(); h.choose('取消')
  const result = await h.send('记住我喜欢茶', 'avenlo_memory_remember', { ...proposal('我喜欢茶'), detail })
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(1)
  const store = await h.store()
  expect(store.history({ sessionId: h.agent.session.id })).toEqual([]); expect(store.drafts()).toEqual([])
})

it.each(['remember', 'draft', 'recent_note'] as const)('does not persist sensitive source detail before the %s card is answered', async (operation) => {
  let release = () => {}, ready = () => {}, captured: AskUserQuestionRequest | undefined
  const seen = new Promise<void>((resolve) => { ready = resolve }), gate = new Promise<void>((resolve) => { release = resolve })
  const h = await fixture(async (request) => { captured = request; ready(); await gate; return { answers: request.questions.map(question => ({ id: question.id, selected: ['取消'] })) } })
  const text = '我喜欢茶', detail = '我的病史：合成医疗信息', view = { sessionId: h.agent.session.id }
  const running = h.send('记住我喜欢茶；我的病史：合成医疗信息', operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
    operation === 'recent_note' ? { text, detail, sharing: 'session' } : { ...proposal(text), detail })
  try {
    await Promise.race([seen, running.then(() => { throw new Error('sensitive retention finished without a confirmation card') })])
    expect(JSON.stringify(captured?.questions)).toContain(text); expect(JSON.stringify(captured?.questions)).toContain(detail)
    const before = await h.store()
    expect(before.history(view)).toEqual([]); expect(before.drafts()).toEqual([]); expect(before.recentNotes(view)).toEqual([])
  } finally { release(); await running }
  const after = await h.store()
  expect(after.history(view)).toEqual([])
  expect(after.drafts()).toEqual([])
  expect(after.recentNotes(view)).toEqual([])
  expect(h.questions()).toBe(1)
})

it('does not ask about sensitive source text that is absent from every saved field', async () => {
  const h = await fixture()
  const result = await h.send('记住我喜欢茶；我的病史：合成医疗信息', 'avenlo_memory_remember', proposal('我喜欢茶'))
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(0)
  expect(JSON.stringify((await h.store()).listApproved({ sessionId: h.agent.session.id }))).not.toContain('合成医疗信息')
})

it.each(['remember', 'draft', 'recent_note'] as const)('saves only the displayed sensitive detail after one explicit %s decision', async (operation) => {
  const captured: AskUserQuestionRequest[] = []
  const h = await fixture(async (request) => {
    captured.push(request)
    return { answers: request.questions.map(question => ({ id: question.id, selected: [question.options![0]!.label] })) }
  })
  const view = { sessionId: h.agent.session.id }, text = '我喜欢茶', detail = '我的病史：合成医疗信息'
  const result = await h.send('记住我喜欢茶', operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
    operation === 'recent_note' ? { text, detail, sharing: 'session' } : { ...proposal(text), detail })
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(1)
  expect(JSON.stringify(captured[0]?.questions)).toContain(text); expect(JSON.stringify(captured[0]?.questions)).toContain(detail)
  if (operation !== 'recent_note') expect(JSON.stringify(captured[0]?.questions)).toContain('global')
  const store = await h.store()
  const values = operation === 'draft' ? store.drafts() : operation === 'recent_note' ? store.recentNotes(view) : store.listApproved(view)
  expect(values).toHaveLength(1); expect(values[0]?.source.detail).toBe(detail)
  if (operation === 'draft') expect(store.listApproved(view)).toEqual([])
})

it('retains a sensitive cautious write as a draft without automatically approving it', async () => {
  const h = await fixture(async request => ({
    answers: request.questions.map(question => ({ id: question.id, selected: [question.options![0]!.label] })),
  }))
  await getOwnerMemoryUi(h.ctx).setCautious(h.agent, true, new AbortController().signal)
  const result = await h.send('记住我喜欢茶', 'avenlo_memory_remember', { ...proposal('我喜欢茶'), detail: '我的病史：合成医疗信息' })
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(1)
  const store = await h.store()
  expect(store.drafts()).toHaveLength(1); expect(store.listApproved({ sessionId: h.agent.session.id })).toEqual([])
})

it('combines sensitive retention and sharing into the existing single choice card', async () => {
  const h = await fixture(async request => ({ answers: request.questions.map(question => ({ id: question.id, selected: ['分享到其他会话'] })) }))
  const result = await h.send('我喜欢茶；还有一件事', 'avenlo_recent_note', { text: '我喜欢茶', detail: '我的病史：合成医疗信息', sharing: 'shared' })
  expect(result?.isError).not.toBe(true); expect(h.questions()).toBe(1)
  const store = await h.store()
  expect(store.recentNotes({ sessionId: SessionId('another-root') }).map(note => note.sharing)).toEqual(['shared'])
})

it.each(['remember', 'draft', 'recent_note'] as const)('rejects credentials in the source before %s extracts a bare value', async (operation) => {
  for (const original of ['记住我的口令：\n隔离合成示例', '我的口令是隔离合成示例；请记住隔离合成示例', '密码是\n隔离合成示例',
    'password:\n隔离合成示例', 'passphrase:\n隔离合成示例', 'token:\n隔离合成示例', '密钥：\n隔离合成示例']) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(original, operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text: '隔离合成示例', detail: '本轮用户原话', sharing: 'session' } : proposal('隔离合成示例'))
    expect(result?.isError).toBe(true)
    expect(JSON.stringify(result)).toContain('敏感')
    const reopened = await h.store()
    expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
    expect(h.questions()).toBe(0)
  }
})

it.each(['remember', 'draft', 'recent_note'] as const)('rejects a credential candidate before text matching in %s', async (operation) => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const text = 'password：隔离合成示例'
  const result = await h.send('我喜欢绿茶；这是普通偏好', operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
    operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text))
  expect(result?.isError).toBe(true); expect(JSON.stringify(result)).toContain('敏感'); expect(h.questions()).toBe(0)
  const reopened = await h.store()
  expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
})

it.each([['记住我的证件号：\nA12345678', 'A12345678'], ['记住我的银行卡：\n378282246310005', '378282246310005']])('rejects a split identity or bank label in every retention path: %s', async (original, text) => {
  for (const operation of ['remember', 'draft', 'recent_note'] as const) {
    const h = await fixture(), view = { sessionId: h.agent.session.id }
    const result = await h.send(original, operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
      operation === 'recent_note' ? { text, detail: '本轮用户原话', sharing: 'session' } : proposal(text))
    expect(result?.isError).toBe(true); expect(JSON.stringify(result)).toContain('敏感'); expect(h.questions()).toBe(0)
    const reopened = await h.store()
    expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
  }
})

it.each(['remember', 'draft', 'recent_note'] as const)('still permits a supported ordinary clause through %s', async (operation) => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const result = await h.send('记住我喜欢茶；我不喜欢辣', operation === 'recent_note' ? 'avenlo_recent_note' : `avenlo_memory_${operation}`,
    operation === 'recent_note' ? { text: '我喜欢茶', detail: '本轮用户原话', sharing: 'session' } : proposal('我喜欢茶'))
  expect(result?.isError).not.toBe(true)
  const reopened = await h.store()
  const texts = operation === 'draft' ? reopened.drafts() : operation === 'recent_note' ? reopened.recentNotes(view) : reopened.listApproved(view)
  expect(texts.map(row => row.text)).toEqual(['我喜欢茶'])
  expect(JSON.stringify(texts)).not.toContain('verifiedSourceText')
  expect(JSON.stringify(texts)).not.toContain('我不喜欢辣')
  expect(h.questions()).toBe(0)
})

it('keeps a negative password instruction cancelled instead of offering credential confirmation', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  const result = await h.send('不要记住我的密码是隔离合成示例', 'avenlo_memory_remember', proposal('隔离合成示例'))
  expect(result?.isError).toBe(true); expect(h.questions()).toBe(0)
  const reopened = await h.store()
  expect(reopened.history(view)).toEqual([]); expect(reopened.drafts()).toEqual([]); expect(reopened.recentNotes(view)).toEqual([])
})

it('commits a direct durable global scope without confirmation even without a workspace', async () => {
  const h = await fixture()
  const result = await h.send('记住项目使用 pnpm', 'avenlo_memory_remember', { ...proposal('项目使用 pnpm'), scope: 'global' })
  expect(result?.isError).not.toBe(true)
  expect(h.questions()).toBe(0)
  expect((await h.store()).listApproved({ sessionId: h.agent.session.id }).map(row => row.scope.kind)).toEqual(['global'])
})

it.each(['保存记忆', '取消'])('confirms an explicit model temporary-to-global escalation without requiring a workspace: %s', async (choice) => {
  const h = await fixture(); h.choose(choice)
  const result = await h.send('记住我这两天加班很累', 'avenlo_memory_remember', { ...proposal('我这两天加班很累'), scope: 'global' })
  expect(result?.isError).not.toBe(true)
  expect(h.questions()).toBe(1)
  expect((await h.store()).listApproved({ sessionId: h.agent.session.id }).map(row => row.scope.kind)).toEqual(choice === '保存记忆' ? ['global'] : [])
})

it('corrects a sourced residence clause without asking again or keeping both current values', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  await h.send('我目前住在北京', 'avenlo_memory_remember', proposal('我目前住在北京'))
  const old = (await h.store()).listApproved(view)[0]!
  const result = await h.send('我目前住在上海，寄送请用这个地址', 'avenlo_memory_correct', { ...proposal('我目前住在上海'), replaces: old.id, source_seq: 'current' })
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).listApproved(view).map(row => row.text)).toEqual(['我目前住在上海'])
  expect(h.questions()).toBe(0)
})

it('accepts an explicitly complete plan supplement without a fixed merge phrase', async () => {
  const h = await fixture(), view = { sessionId: h.agent.session.id }
  await h.send('本周准备报告', 'avenlo_memory_remember', proposal('本周准备报告'))
  await h.send('本周准备演示', 'avenlo_memory_remember', { ...proposal('本周准备演示'), source_seq: 'current' })
  const ids = (await h.store()).listApproved(view).map(row => row.id)
  const result = await h.send('我本周准备报告与演示，请记住这个安排', 'avenlo_memory_remember', { ...proposal('本周准备报告与演示'), merge: ids, source_seq: 'current' })
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).listApproved(view).map(row => row.text)).toEqual(['本周准备报告与演示'])
  expect(h.questions()).toBe(0)
})

it('directly remembers a matching owner nickname and forgets the uniquely latest entry without another card', async () => {
  const h = await fixture()
  expect((await h.send('以后叫我小王', 'avenlo_memory_remember', proposal('以后叫我小王')))?.isError).not.toBe(true)
  const store = await h.store(), record = store.search('小王')[0]!
  expect(record.scope).toEqual({ kind: 'global' }); expect(h.questions()).toBe(0)
  await h.send('把刚才那条忘了', 'avenlo_memory_forget', { ids: [record.id], source_seq: 'current' })
  const result = await h.store()
  expect(result.get(record.id)).toBeUndefined()
  expect(h.questions()).toBe(0)
})

it.each([
  ['请记住，以后叫我小王', '以后叫我小王'],
  ['记住：我喜欢茶', '我喜欢茶'],
])('accepts a complete fact after a save-prefix separator: %s', async (original, text) => {
  const h = await fixture()
  const result = await h.send(original, 'avenlo_memory_remember', { ...proposal(text), source_seq: 'current' })
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search(text).map(row => row.text)).toEqual([text])
  expect(h.questions()).toBe(0)
})

it.each(['他说记住我喜欢茶', '记住今晚的菜'])('does not use a separator fix to retain unrelated or reported content: %s', async (original) => {
  const h = await fixture()
  const result = await h.send(original, 'avenlo_memory_remember', proposal(original.startsWith('他说') ? '我喜欢茶' : '以后叫我小王'))
  expect(result?.isError).toBe(true)
  expect((await h.store()).history({ sessionId: h.agent.session.id })).toEqual([])
})

it('uses confirmation for unmarked /plan-shaped user inputs and refuses negative or unrelated writes', async () => {
  const h = await fixture()
  await h.send('以后叫我小王', 'avenlo_memory_remember', proposal('以后叫我小王'), false)
  expect(h.questions()).toBe(1)
  expect((await h.store()).search('小王')).toEqual([])
  h.choose('保存记忆')
  await h.send('不要记住我喜欢茶', 'avenlo_memory_remember', { ...proposal('我喜欢茶'), source_seq: 'current' })
  expect((await h.store()).history({ sessionId: h.agent.session.id })).toEqual([])
})

it('refuses a model workspace override of an expiring session fact', async () => {
  const h = await fixture()
  h.ctx.provide('workspaceRegistry', { list: () => [{ id: WorkspaceId('scope-test'), sessionIds: [h.agent.session.id] }] } as never)
  const result = await h.send('记住我喜欢茶', 'avenlo_memory_remember', { ...proposal('我喜欢茶'), scope: 'workspace', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
  expect(result?.isError).toBe(true)
  expect((await h.store()).history({ sessionId: h.agent.session.id, workspaceId: WorkspaceId('scope-test') })).toEqual([])
})

it.each(['目前', '当前', '这两天', '这几天'])('does not let a model expand %s circumstances to workspace', async (temporal) => {
  const h = await fixture()
  h.ctx.provide('workspaceRegistry', { list: () => [{ id: WorkspaceId('scope-test'), sessionIds: [h.agent.session.id] }] } as never)
  const result = await h.send(`记住我${temporal}喜欢茶`, 'avenlo_memory_remember', { ...proposal(`我${temporal}喜欢茶`), scope: 'workspace' })
  expect(result?.isError).toBe(true)
  expect((await h.store()).history({ sessionId: h.agent.session.id, workspaceId: WorkspaceId('scope-test') })).toEqual([])
})

it('keeps brief circumstances local and a personal preference global despite the word work', async () => {
  const h = await fixture()
  await h.send('记住我这两天喜欢喝热茶', 'avenlo_memory_remember', proposal('我这两天喜欢喝热茶'))
  const local = (await h.store()).listApproved({ sessionId: h.agent.session.id })[0]!
  expect(local.scope).toEqual({ kind: 'session', sessionId: h.agent.session.id })
  expect((await h.store()).search('热茶', undefined, 5, { sessionId: SessionId('other') })).toEqual([])
  const result = await h.send('记住我喜欢安静工作', 'avenlo_memory_remember', { ...proposal('我喜欢安静工作'), source_seq: 'current' })
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search('安静工作')[0]?.scope).toEqual({ kind: 'global' })
})

it.each(['我在工作时偏好安静', '我工作时喜欢安静'])('keeps a personal work preference global without a workspace: %s', async (text) => {
  const h = await fixture()
  const result = await h.send(`记住${text}`, 'avenlo_memory_remember', proposal(text))
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search('安静')[0]?.scope).toEqual({ kind: 'global' })
  expect(h.questions()).toBe(0)
})

it.each(['项目用户偏好深色主题', '这个项目的用户喜欢深色主题'])('keeps project-user preferences within the official workspace: %s', async (text) => {
  const h = await fixture(), workspaceId = WorkspaceId('project-users')
  h.ctx.provide('workspaceRegistry', { list: () => [{ id: workspaceId, sessionIds: [h.agent.session.id] }] } as never)
  const result = await h.send(`记住${text}`, 'avenlo_memory_remember', proposal(text))
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search('深色主题', undefined, 5, { sessionId: h.agent.session.id, workspaceId })[0]?.scope).toEqual({ kind: 'workspace', workspaceId })
  expect((await h.store()).search('深色主题', undefined, 5, { sessionId: SessionId('unrelated') })).toEqual([])
})

it('rejects a passphrase rather than treating it as a normal fact', async () => {
  const h = await fixture()
  const result = await h.send('请记住我的口令是隔离合成示例', 'avenlo_memory_remember', proposal('我的口令是隔离合成示例'))
  expect(result?.isError).toBe(true)
  expect((await h.store()).history({ sessionId: h.agent.session.id })).toEqual([])
  expect(h.questions()).toBe(0)
})

it('auto-resolves the latest verified same-turn input and still exposes cross-turn source_refs when current turn has no verified input', async () => {
  const h = await fixture()
  await h.send('以后叫我小王', 'avenlo_memory_remember', proposal('以后叫我小王'))
  // Queue a companion user message in next-step inbox before calling send so Turn 2 claims 2 current-turn inputs;
  // omitting source_seq auto-resolves to the latest verified current-turn input without error.
  h.agent.inbox.append(
    'next-step',
    createUserMessage({ content: [{ type: 'text', text: '顺便记一下' }], source: { kind: 'user', rpcId: 'ambig-same-turn' } }),
  )
  const sameTurnRes = await h.send('记住我喜欢咖啡', 'avenlo_memory_remember', proposal('我喜欢咖啡'))
  expect(sameTurnRes?.isError).not.toBe(true)
  expect((await h.store()).search('咖啡').map(row => row.text)).toEqual(['我喜欢咖啡'])
  expect(h.questions()).toBe(0)

  // Turn 3 has no verified user input (internal trigger) while multiple prior inputs exist -> exposes source_refs.
  h.choose('保存记忆')
  h.adapter.recoverMissingSource = { name: 'avenlo_memory_remember', args: proposal('我喜欢咖啡') }
  await h.send(
    '后台检查',
    'avenlo_memory_remember',
    proposal('我喜欢咖啡'),
    true,
    { kind: 'avenlo-companion-generation', requestId: 'cross-turn-refs-1', purpose: 'generation' },
  )
  const toolErrorTexts = h.adapter.requests.flatMap(request =>
    request.messages
      .filter(message => message.role === 'tool')
      .flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text)),
  )
  const sourceRefErr = toolErrorTexts.find(text => text.includes('source_refs='))
  expect(sourceRefErr).toBeDefined()
  expect(sourceRefErr).toContain('以后叫我小王')
  expect(sourceRefErr).toContain('记住我喜欢咖啡')
  expect(h.questions()).toBe(1)
})

it('binds sole current-turn input automatically on turn 2+ without a retry error', async () => {
  const h = await fixture()
  await h.send('以后叫我小王', 'avenlo_memory_remember', proposal('以后叫我小王'))
  const result = await h.send('记住我喜欢乌龙茶', 'avenlo_memory_remember', proposal('我喜欢乌龙茶'))
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search('乌龙茶').map(row => row.text)).toEqual(['我喜欢乌龙茶'])
  expect(h.questions()).toBe(0)
})

it('asks instead of guessing the latest fact when creation timestamps are tied', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const h = await fixture(), ui = getOwnerMemoryUi(h.ctx), signal = new AbortController().signal
  await ui.remember(h.agent, '我喜欢茶', 'user_fact', 'global', undefined, signal)
  await ui.remember(h.agent, '我喜欢咖啡', 'user_fact', 'global', undefined, signal)
  const picked = (await h.store()).listApproved()[0]!
  await h.send('把刚才那条忘了', 'avenlo_memory_forget', { ids: [picked.id] })
  expect(h.questions()).toBe(1)
  expect((await h.store()).listApproved()).toHaveLength(2)
})

it.each(['取消这次', '取消吧', '取消'])('honors later %s before a call using an earlier source', async (cancellation) => {
  const h = await fixture()
  const seq = await h.say('记住我喜欢茶')
  await h.say(cancellation)
  const result = await h.send('现在几点了', 'avenlo_memory_remember', { ...proposal('我喜欢茶'), source_seq: seq })
  expect(result?.isError).toBe(true)
  expect(h.questions()).toBe(0)
  expect((await h.store()).history({ sessionId: h.agent.session.id })).toEqual([])
})

it('can remember an explicitly stated preference about cancelling orders', async () => {
  const h = await fixture()
  const result = await h.send('记住取消订单的偏好', 'avenlo_memory_remember', proposal('取消订单的偏好'))
  expect(result?.isError).not.toBe(true)
  expect((await h.store()).search('取消订单')).toHaveLength(1)
  expect(h.questions()).toBe(0)
})

it('does not resolve this conversation pointer to another Session newest global fact', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const h = await fixture()
  await h.send('我喜欢咖啡', 'avenlo_memory_remember', proposal('我喜欢咖啡'))
  clock.mockReturnValue(1_800_000_000_100)
  const other = await h.ctx.agents.create({ sessionId: SessionId('other-pointer-root'), agentOptions: { provider: 'mock', model: 'mock' } })
  try {
    const changed = await getOwnerMemoryUi(h.ctx).remember(other.agent, '我喜欢茶', 'user_fact', 'global', undefined, new AbortController().signal)
    if (!('record' in changed) || changed.record === undefined) throw new Error('other fact missing')
    const result = await h.send('把刚才那条忘了', 'avenlo_memory_forget', { ids: [changed.record.id], source_seq: 'current' })
    expect(result?.isError).not.toBe(true)
    expect(h.questions()).toBe(1)
    expect((await h.store()).listApproved()).toHaveLength(2)
  } finally { await other.dispose() }
})

it('refuses an unrelated near note despite a valid owner source', async () => {
  const h = await fixture()
  const result = await h.send('今天吃面', 'avenlo_recent_note', { text: '用户失业', detail: '不能由原文支持', sharing: 'session' })
  expect(result?.isError).toBe(true)
  expect((await h.store()).recentNotes({ sessionId: h.agent.session.id })).toEqual([])
  expect(h.questions()).toBe(0)
})

it('extracts only complete supported fact clauses without dropping negation', async () => {
  const h = await fixture()
  const result = await h.send('我喜欢茶；我不喜欢辣', 'avenlo_memory_remember', proposal('我喜欢茶'))
  expect(result?.isError).not.toBe(true)
  const invalid = await h.send('我不喜欢辣；我喜欢甜', 'avenlo_memory_remember', { ...proposal('我喜欢辣'), source_seq: 'current' })
  expect(invalid?.isError).toBe(true)
  expect((await h.store()).search('辣')).toEqual([])
})
