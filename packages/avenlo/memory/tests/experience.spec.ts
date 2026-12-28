import { expect, it } from 'vitest'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { experienceCandidates } from '../src/experience.ts'

function events(): SessionEvent[] {
  const callId = ToolCallId('call-one')
  const time = 1_766_000_000_000
  const hostSource = { kind: 'user' as const, rpcId: 'human-one' }
  return [
    { seq: SessionSeq(0), time, type: 'turn/start', data: { turn: 1 } },
    { seq: SessionSeq(1), time, type: 'user/message', surfaceOp: 'append', data: createUserMessage({
      source: hostSource, content: [{ type: 'text', text: '合成用户请求' }],
    }) },
    { seq: SessionSeq(2), time, type: 'tool/call', data: {
      turn: 1, step: 1, callId, name: 'synthetic_check', arguments: '{"private":"do-not-retain"}',
    } },
    { seq: SessionSeq(3), time, type: 'tool/result', surfaceOp: 'append', data: {
      turn: 1, step: 1, message: createToolResultMessage({
        callId, content: [{ type: 'text', text: 'do-not-retain-output' }], isError: false,
      }),
    } },
    { seq: SessionSeq(4), time, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: SessionSeq(5), time, type: 'turn/start', data: { turn: 2 } },
  ]
}
function result(list: SessionEvent[]) { return list.find(event => event.type === 'tool/result')! }
function end(list: SessionEvent[]) { return list.find(event => event.type === 'turn/end')! }

it('offers only Host-written tool-report facts with existing Session evidence pointers', () => {
  const candidates = experienceCandidates(events(), 0)
  expect(candidates).toHaveLength(1)
  expect(candidates[0]).toMatchObject({ id: '2:3:4', callId: 'call-one', toolName: 'synthetic_check', seqs: [2, 3, 4], sharedSeq: 1 })
  expect(candidates[0]!.text).toBe('我在该会话调用了工具 synthetic_check；该工具报告执行成功。这只记录工具执行，不证明业务整体完成或用户掌握。')
  expect(JSON.stringify(candidates)).not.toContain('do-not-retain')
})

it('rejects failed, repaired, mismatched and unfinished tool chains rather than trusting a completed turn alone', () => {
  for (const change of [
    (list: SessionEvent[]) => { Object.assign(result(list).data.message, { isError: true }) },
    (list: SessionEvent[]) => { result(list).data.error = { name: 'Error', code: 'FAILED' } },
    (list: SessionEvent[]) => { result(list).data.step = 2 },
    (list: SessionEvent[]) => { Object.assign(result(list).data.message.source, { callId: 'other' }) },
    (list: SessionEvent[]) => { Object.assign(end(list).data.reason, { kind: 'aborted' }) },
    (list: SessionEvent[]) => { list.splice(4, 1) },
  ]) {
    const list = structuredClone(events())
    change(list)
    expect(experienceCandidates(list, 0)).toEqual([])
  }
})

it('does not inherit another Session history or turn scheduled input into shared human experience', () => {
  expect(experienceCandidates(events(), 3)).toEqual([])
  const list = structuredClone(events())
  const input = list.find(event => event.type === 'user/message')!
  Object.assign(input.data, { source: { kind: 'schedule' } })
  expect(experienceCandidates(list, 0)[0]!.sharedSeq).toBeUndefined()
})

it('refuses ambiguous duplicate result chains and bounds the model-visible candidates', () => {
  const list = events()
  list.splice(4, 0, { ...structuredClone(result(list)), seq: SessionSeq(4) })
  end(list).seq = SessionSeq(5)
  expect(experienceCandidates(list, 0)).toEqual([])
  expect(() => experienceCandidates(events(), 0, 100)).toThrow(/limit/u)
})

it('grants sharedSeq only for verified avenlo-pet messages and rejects unverified pet inputs', () => {
  const list = structuredClone(events())
  const input = list.find(event => event.type === 'user/message')
  expect(input).toBeDefined()
  if (input?.type !== 'user/message') return
  Object.assign(input.data, { source: { kind: 'avenlo-pet', sessionId: 'pet-s1', requestId: 'req-1' } })

  expect(experienceCandidates(list, 0)[0]?.sharedSeq).toBeUndefined()
  expect(experienceCandidates(list, 0, 10, () => false)[0]?.sharedSeq).toBeUndefined()
  expect(
    experienceCandidates(
      list,
      0,
      10,
      (sid, msgId) => sid === 'pet-s1' && msgId === input.data.id,
      'pet-s1',
    )[0]?.sharedSeq,
  ).toBe(1)
  expect(
    experienceCandidates(
      list,
      0,
      10,
      () => true,
      'other-session',
    )[0]?.sharedSeq,
  ).toBeUndefined()
})
