// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SkydiveAction, SkydiveState, Takeover } from '../src/skydive-protocol.ts'

const template = readFileSync(join(import.meta.dirname, '../renderer/skydive.html'), 'utf8')

afterEach(() => { window.dispatchEvent(new Event('pagehide')); vi.unstubAllGlobals() })

it('offers live calls only, keeps streamed captions passive, and preserves separate Stop, exit and emergency actions', async () => {
  document.body.innerHTML = template.split('<body>')[1]!.split('</body>')[0]!
  let update!: (state: SkydiveState & { takeover?: Takeover }) => void
  const input = vi.fn(async (_action: SkydiveAction) => true)
  const ready = vi.fn()
  vi.stubGlobal('dshSkydive', {
    input, ready, subscribe(fn: typeof update) { update = fn; return () => {} },
  })
  await import('../renderer/skydive.js')
  expect(ready).toHaveBeenCalledOnce()
  const initial = { enabled: true, sessionId: '', running: false, voicePhase: 'idle' }
  update(initial)
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement
  expect(document.querySelector('input,textarea,[contenteditable],#send,#queue,#prompt,#target')).toBeNull()
  expect(button('voice').disabled).toBe(true)
  expect(button('stop').hidden).toBe(true)

  const a = { ...initial, sessionId: 'a', voicePhase: 'listening' }
  const b = { ...initial, sessionId: 'b' }
  update({ ...b, voicePhase: 'connecting' })
  expect(button('voice').disabled).toBe(true)
  update(b)
  expect(button('voice').title).toContain('重新连接')
  button('voice').click()
  expect(input).toHaveBeenCalledExactlyOnceWith({ type: 'voice', sessionId: 'b' })
  update(a)
  expect(button('stop').hidden).toBe(true)
  expect(button('voice').title).toBe('静音麦克风')
  button('voice').click()
  expect(input).toHaveBeenLastCalledWith({ type: 'voice', sessionId: 'a' })
  update({ ...a, voicePhase: 'muted' })
  expect(button('voice').getAttribute('aria-pressed')).toBe('true')
  expect(button('voice').title).toBe('恢复麦克风')
  button('voice').click()
  expect(input).toHaveBeenLastCalledWith({ type: 'voice', sessionId: 'a' })

  button('voice').focus()
  update({ ...a, voiceLevel: 0.75, caption: '正在' })
  update({ ...a, voiceLevel: 0.75, caption: '正在检查窗口' })
  expect(button('wave').style.getPropertyValue('--level')).toBe('0.75')
  expect(document.querySelector('#stream')?.textContent).toBe('正在检查窗口')
  expect(document.activeElement).toBe(button('voice'))
  update(b)
  expect(document.querySelector('#stream')?.textContent).toBe('')
  update({ ...a, voicePhase: 'error', feedback: '语音未连接', feedbackKind: 'error' })
  expect(document.querySelector('#status')?.textContent).toBe('语音未连接')
  expect(button('voice').disabled).toBe(false)
  update({ ...a, busy: true, running: true, feedbackKind: 'error', feedback: '退出未确认', caption: '旧字幕' })
  expect(button('voice').disabled).toBe(true)
  expect(button('stop').disabled).toBe(true)
  expect(button('exit').disabled).toBe(false)
  input.mockClear()
  button('stop').click()
  expect(input).not.toHaveBeenCalled()
  expect(document.querySelector('#status')?.textContent).toBe('退出未确认')
  expect(document.querySelector('#stream')?.textContent).toBe('')

  input.mockClear()
  for (const activity of [{ running: true }, { voicePhase: 'working' }, { questionPending: true }, { controlling: true }]) {
    update({ ...a, ...activity })
    expect(button('stop').hidden).toBe(false)
    button('stop').click()
    expect(input).toHaveBeenLastCalledWith({ type: 'stop', sessionId: 'a' })
  }
  update({ ...a, takeover: 'unconfirmed', caption: '旧字幕' })
  expect(document.querySelector('#status')?.textContent).toContain('未确认停止')
  expect(document.querySelector('#stream')?.textContent).toBe('')
  update({ ...a, takeover: 'unavailable' })
  expect(document.querySelector('#status')?.textContent).toContain('键鼠接管不可用')
  update({ ...a, takeover: 'background' })
  expect(document.querySelector('#status')?.textContent).toContain('后台操作')
  const press = (repeat: boolean): void => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat })) }
  press(false); press(true)
  expect(input).toHaveBeenCalledTimes(4)
  press(false)
  expect(input).toHaveBeenLastCalledWith({ type: 'emergency' })
  button('exit').click()
  expect(input).toHaveBeenLastCalledWith({ type: 'exit' })
})
