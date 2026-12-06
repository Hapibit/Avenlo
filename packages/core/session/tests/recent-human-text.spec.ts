import { expect, it, vi } from 'vitest'
import { Session, SessionId, type SessionEvent } from '../src/index.ts'
import { createUserMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'session-test-foreign': { kind: 'session-test-foreign' } }
}
it('reads only bounded current user-source text, never derives historical foreign or tool contents', () => {
  const session = Session.create(SessionId('synthetic-human-text'))
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '旧的用户来源文字' }] }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ source: { kind: 'session-test-foreign' }, content: [{ type: 'text', text: '不可读取的碎碎念' }] }), { surfaceOp: 'append' })
  for (let i = 0; i < 100; i++) session.append('tool/result', { turn: 1, step: 1,
    message: createToolResultMessage({ callId: ToolCallId(`t${i}`), content: [{ type: 'text', text: `工具机密${i}` }], isError: false }) }, { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '人'.repeat(500) }] }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '最新真实问题' }] }), { surfaceOp: 'append' })
  const derive = vi.spyOn(session, 'deriveEventMessage')
  const result = session.recentUserText()
  expect(result.texts).toEqual(['人'.repeat(400), '最新真实问题'])
  expect(derive).toHaveBeenCalledTimes(2)
  expect(derive.mock.calls.every(([event]) => event.type === 'user/message' && event.data.source.kind === 'user')).toBe(true)
  expect(result.seq).toBe(session.seq)
  expect(result.contentGeneration).toBe(session.surface.contentGeneration)
})

it('does not inspect content of nearby tool and foreign events', () => {
  const session = Session.create(SessionId('synthetic-no-foreign-content'))
  const human = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '有效原话' }] }), { surfaceOp: 'append' })
  const whisper = session.append('user/message', createUserMessage({ source: { kind: 'session-test-foreign' }, content: [{ type: 'text', text: '碎碎念' }] }), { surfaceOp: 'append' })
  const tool = session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('sensitive-tool'), content: [{ type: 'text', text: '工具机密' }], isError: false }) }, { surfaceOp: 'append' })
  void session.surface.nodes
  const log = Reflect.get(session, 'log') as SessionEvent[]
  log[tool.seq] = new Proxy(log[tool.seq]!, {
    get(target, key, receiver): unknown {
      if (key === 'data') throw new Error('tool content read')
      return Reflect.get(target, key, receiver)
    },
  })
  const derived = vi.spyOn(session, 'deriveEventMessage')
  expect(session.recentUserText().texts).toEqual(['有效原话'])
  expect(derived).toHaveBeenCalledTimes(1)
  expect(derived.mock.calls[0]?.[0].seq).toBe(human.seq)
  expect(derived.mock.calls.some(([event]) => event.seq === whisper.seq)).toBe(false)
})


it('keeps only the latest four user-source text entries in chronological order', () => {
  const session = Session.create(SessionId('synthetic-four-messages'))
  for (let i = 0; i < 6; i++) session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `消息 ${i}` }] }), { surfaceOp: 'append' })
  expect(session.recentUserText().texts).toEqual(['消息 2', '消息 3', '消息 4', '消息 5'])
})
