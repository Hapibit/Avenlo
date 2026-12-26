import { expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { requestStyleTrial } from '../src/client/style-trial.ts'

it('returns the preview from the captured Session and passes the cancellation signal', async () => {
  const preview = vi.fn(async (_sessionId: SessionId, _signal: AbortSignal) => 'sample')
  const signal = new AbortController().signal
  await expect(requestStyleTrial(preview, 'root-one' as SessionId, signal)).resolves.toBe('sample')
  expect(preview).toHaveBeenCalledOnce()
  expect(preview).toHaveBeenCalledWith('root-one', signal)
})

it('preserves an unavailable or delegated Session rejection without redirecting', async () => {
  const enqueue = vi.fn(async (sessionId: SessionId) => {
    if (sessionId === 'gone') throw new Error('原会话当前不可用')
    throw new Error('请先选择主会话')
  })
  await expect(requestStyleTrial(enqueue, 'gone' as SessionId, new AbortController().signal)).rejects.toThrow(/会话/u)
  await expect(requestStyleTrial(enqueue, 'child' as SessionId, new AbortController().signal)).rejects.toThrow(/主会话/u)
  expect(enqueue.mock.calls.map(call => call[0])).toEqual(['gone', 'child'])
})

it('propagates queue failure and caller cancellation without claiming a completed model output', async () => {
  const enqueue = vi.fn(async () => { throw new Error('queue rejected') }), controller = new AbortController()
  await expect(requestStyleTrial(enqueue, 'root-one' as SessionId, controller.signal)).rejects.toThrow('queue rejected')
  controller.abort(new Error('cancelled'))
  await expect(requestStyleTrial(enqueue, 'root-one' as SessionId, controller.signal)).rejects.toThrow('cancelled')
  expect(enqueue).toHaveBeenCalledTimes(1)
})
