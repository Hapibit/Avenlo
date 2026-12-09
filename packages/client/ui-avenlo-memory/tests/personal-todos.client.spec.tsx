// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import { zh } from '../src/client/locales.ts'
const t = (key: keyof typeof zh) => zh[key]
afterEach(cleanup)

it('shows unavailable when the pet owner is absent', () => {
  render(<PersonalTodos active t={t} />)
  expect(screen.getByText('个人待办暂不可用')).toBeTruthy()
})

it('refreshes shared data after a write and ignores an old read after switching away', async () => {
  let resolveOld!: (value: { id: string; text: string; dueAt: number | null; done: boolean; updatedAt: number }[]) => void
  const old = new Promise<{ id: string; text: string; dueAt: number | null; done: boolean; updatedAt: number }[]>((resolve) => {
    resolveOld = resolve
  })
  let calls = 0
  const actions = { available: () => true, list: vi.fn(async () => ++calls === 1 ? old : [{ id: '1', text: '新待办', dueAt: null, done: false, updatedAt: 1 }]),
    add: vi.fn(async () => {}), update: vi.fn(async () => {}), remove: vi.fn(async () => {}) }
  const view = render(<PersonalTodos active t={t} actions={actions} />)
  view.rerender(<PersonalTodos active={false} t={t} actions={actions} />)
  view.rerender(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('新待办')
  await act(async () => { resolveOld([{ id: 'old', text: '旧数据', dueAt: null, done: false, updatedAt: 1 }]); await old })
  expect(screen.queryByText('旧数据')).toBeNull()
  fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: '添加任务' } })
  fireEvent.click(screen.getByRole('button', { name: '添加待办' }))
  await waitFor(() =>{  expect(actions.add).toHaveBeenCalledWith({ text: '添加任务', dueAt: null }, expect.any(AbortSignal)) })
  await waitFor(() =>{  expect(actions.list).toHaveBeenCalledTimes(3) })
})


it('edits due time, toggles completion and deletes in the same shared owner', async () => {
  let rows = [{ id: '1', text: '练习', dueAt: null as number | null, done: false, updatedAt: 1 }]
  const actions = {
    available: () => true, list: vi.fn(async () => rows.map(item => ({ ...item }))),
    add: vi.fn(async () => {}),
    update: vi.fn(async (id: string, patch: { text?: string; dueAt?: number | null; done?: boolean }) => {
      rows = rows.map(item => item.id === id ? { ...item, ...patch } : item)
    }),
    remove: vi.fn(async (id: string) => { rows = rows.filter(item => item.id !== id) }),
  }
  render(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('练习')
  fireEvent.click(screen.getByRole('button', { name: '编辑待办' }))
  fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: '复习' } })
  fireEvent.change(screen.getByLabelText('截止时间'), { target: { value: '2030-01-02T12:30' } })
  fireEvent.click(screen.getByRole('button', { name: '保存待办' }))
  await screen.findByText('复习')
  expect(rows[0]?.dueAt).toBe(new Date('2030-01-02T12:30').getTime())
  fireEvent.click(screen.getByRole('checkbox', { name: '完成待办：复习' }))
  await waitFor(() =>{  expect(rows[0]?.done).toBe(true) })
  await waitFor(() =>{  expect(screen.getByRole('checkbox', { name: '完成待办：复习' })).toHaveProperty('checked', true) })
  fireEvent.click(screen.getByRole('button', { name: '删除待办' }))
  expect(actions.remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
  await screen.findByText('还没有待办')
})

it('keeps an unsuccessful draft and displays retry feedback', async () => {
  const actions = { available: () => true, list: async () => [], add: async () => { throw new Error('offline') }, update: async () => {}, remove: async () => {} }
  render(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('还没有待办')
  fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: '保留草稿' } })
  fireEvent.click(screen.getByRole('button', { name: '添加待办' }))
  await screen.findByRole('alert')
  expect(screen.getByLabelText('待办内容')).toHaveProperty('value', '保留草稿')
})

it('retains an editing draft on stale conflict and refreshes its version only after retry', async () => {
  let row = { id: '1', text: '初稿', dueAt: null, done: false, updatedAt: 1 }
  const update = vi.fn(async (_id: string, patch: { text?: string }, expected: number) => {
    if (expected !== row.updatedAt) throw new Error('版本冲突')
    row = { ...row, ...patch, updatedAt: row.updatedAt + 1 }
  })
  const actions = { available: () => true, list: async () => [{ ...row }], add: async () => {}, update, remove: async () => {} }
  render(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('初稿')
  fireEvent.click(screen.getByRole('button', { name: '编辑待办' }))
  fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: '我的草稿' } })
  row = { ...row, text: '另一窗口', updatedAt: 2 }
  fireEvent.click(screen.getByRole('button', { name: '保存待办' }))
  await screen.findByRole('alert')
  expect(screen.getByLabelText('待办内容')).toHaveProperty('value', '我的草稿')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByText('另一窗口')
  expect(screen.getByLabelText('待办内容')).toHaveProperty('value', '我的草稿')
  fireEvent.click(screen.getByRole('button', { name: '保存待办' }))
  await waitFor(() =>{  expect(row.text).toBe('我的草稿') })
  expect(update.mock.calls.map(call => call[2])).toEqual([1, 2])
})

it('does not reload the list when toggling edit mode and disables cancel while submitting', async () => {
  let resolveUpdate: (() => void) | undefined
  const list = vi.fn(async () => [{ id: '1', text: '待办A', dueAt: null, done: false, updatedAt: 1 }])
  const update = vi.fn(() => new Promise<void>((resolve) => { resolveUpdate = resolve }))
  const actions = { available: () => true, list, add: async () => {}, update, remove: async () => {} }
  render(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('待办A')
  expect(list).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '编辑待办' }))
  expect(list).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: '待办B' } })
  fireEvent.click(screen.getByRole('button', { name: '保存待办' }))
  expect(screen.getByRole('button', { name: '取消编辑' })).toHaveProperty('disabled', true)
  resolveUpdate?.()
  await waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
})

it('ignores Enter during Chinese IME composition (isComposing or keyCode 229) and submits only after composition ends', async () => {
  const add = vi.fn(async () => {})
  const actions = { available: () => true, list: async () => [], add, update: async () => {}, remove: async () => {} }
  render(<PersonalTodos active t={t} actions={actions} />)
  await screen.findByText('还没有待办')
  const input = screen.getByLabelText('待办内容') as HTMLInputElement
  const form = input.closest('form')!
  fireEvent.change(input, { target: { value: 'zhongwen' } })

  // 1. KeyDown with isComposing: true prevents default and never submits
  const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  input.dispatchEvent(composingEvent)
  expect(composingEvent.defaultPrevented).toBe(true)

  // 2. KeyDown with legacy keyCode 229 also prevents default
  // oxlint-disable-next-line typescript/no-deprecated -- Intentionally testing legacy IME keyCode 229 compatibility.
  const legacyComposingEvent = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })
  input.dispatchEvent(legacyComposingEvent)
  expect(legacyComposingEvent.defaultPrevented).toBe(true)

  // 3. Submit fired between compositionStart and compositionEnd is ignored
  fireEvent.compositionStart(input)
  fireEvent.submit(form)
  expect(add).not.toHaveBeenCalled()

  // 4. After compositionEnd, normal submit proceeds
  fireEvent.compositionEnd(input)
  fireEvent.change(input, { target: { value: '中文待办' } })
  fireEvent.submit(form)
  await waitFor(() => { expect(add).toHaveBeenCalledWith({ text: '中文待办', dueAt: null }, expect.any(AbortSignal)) })
})
