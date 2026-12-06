// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TODO_TEXT_MAX } from '../../../packages/avenlo/pet/src/todo-types.ts'
import { PersonalTodos } from '../../../packages/client/ui-avenlo-memory/src/client/PersonalTodos.tsx'
import { zh } from '../../../packages/client/ui-avenlo-memory/src/client/locales.ts'
import { createPetTodoPanel, type PetTodoItem } from '../src/client/pet-todo.ts'

afterEach(() => { cleanup(); document.body.replaceChildren(); vi.useRealTimers() })
it('refreshes both visible panels from the same owner and preserves unsaved drafts', async () => {
  vi.useFakeTimers()
  let rows: PetTodoItem[] = [{ id: 'one', text: '初始', done: false, dueAt: null, updatedAt: 1 }]
  const list = vi.fn(async () => rows.map(item => ({ ...item })))
  const common = { list, add: async () => {}, update: async () => {}, remove: async () => {} }
  const pet = createPetTodoPanel(common); document.body.append(pet.el)
  const page = render(<PersonalTodos active t={key => zh[key]} actions={{ ...common, available: () => true }} />)
  await act(async () => { await pet.refresh() })
  expect(pet.el.textContent).toContain('初始'); expect(within(page.container).getByText('初始')).toBeTruthy()
  rows = [{ id: 'two', text: '另一端修改', done: false, dueAt: null, updatedAt: 2 }]
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(pet.el.textContent).toContain('另一端修改'); expect(within(page.container).getByText('另一端修改')).toBeTruthy()
  const petInput = pet.el.querySelector<HTMLInputElement>('[name=text]')!
  petInput.value = '桌宠草稿'; petInput.dispatchEvent(new Event('input', { bubbles: true }))
  fireEvent.change(within(page.container).getByLabelText('待办内容'), { target: { value: '页面草稿' } })
  const before = list.mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(list).toHaveBeenCalledTimes(before)
  expect(petInput.value).toBe('桌宠草稿'); expect(within(page.container).getByLabelText('待办内容')).toHaveProperty('value', '页面草稿')
  pet.dispose(); page.unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(list).toHaveBeenCalledTimes(before)
})



it('discards an in-flight refresh after editing starts or the panels close', async () => {
  vi.useFakeTimers()
  type Item = PetTodoItem
  const waiting: { signal?: AbortSignal; resolve: (items: Item[]) => void }[] = []
  let initial = true
  const list = vi.fn((signal?: AbortSignal) => {
    if (initial) return Promise.resolve([{ id: 'a', text: '初始', done: false, dueAt: null, updatedAt: 1 }])
    return new Promise<Item[]>((resolve) => { waiting.push({ ...(signal ? { signal } : {}), resolve }) })
  })
  const common = { list, add: async () => {}, update: async () => {}, remove: async () => {} }
  const pet = createPetTodoPanel(common); document.body.append(pet.el)
  const page = render(<PersonalTodos active t={key => zh[key]} actions={{ ...common, available: () => true }} />)
  await act(async () => { await pet.refresh() }); initial = false
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(waiting).toHaveLength(2)
  const petInput = pet.el.querySelector<HTMLInputElement>('[name=text]')!
  petInput.value = '草稿'; petInput.dispatchEvent(new Event('input', { bubbles: true }))
  fireEvent.change(within(page.container).getByLabelText('待办内容'), { target: { value: '页面草稿' } })
  const pageRead = waiting.find(entry => entry.signal !== undefined)!
  expect(pageRead.signal?.aborted).toBe(true)
  await act(async () => { for (const entry of waiting) entry.resolve([{ id: 'b', text: '迟到', done: false, dueAt: null, updatedAt: 2 }]) })
  expect(pet.el.textContent).not.toContain('迟到'); expect(page.container.textContent).not.toContain('迟到')
  pet.dispose(); page.unmount()
})

it('aborts page reads and ignores pet reads when closed during refresh', async () => {
  vi.useFakeTimers()
  type Item = PetTodoItem
  const waiting: { signal?: AbortSignal; resolve: (items: Item[]) => void }[] = []
  let initial = true
  const list = vi.fn((signal?: AbortSignal) => {
    if (initial) return Promise.resolve([])
    return new Promise<Item[]>((resolve) => { waiting.push({ ...(signal ? { signal } : {}), resolve }) })
  })
  const common = { list, add: async () => {}, update: async () => {}, remove: async () => {} }
  const pet = createPetTodoPanel(common); document.body.append(pet.el)
  const page = render(<PersonalTodos active t={key => zh[key]} actions={{ ...common, available: () => true }} />)
  await act(async () => { await pet.refresh() }); initial = false
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(waiting).toHaveLength(2)
  pet.dispose(); page.unmount()
  expect(waiting.find(entry => entry.signal)?.signal?.aborted).toBe(true)
  await act(async () => { for (const entry of waiting) entry.resolve([{ id: 'x', text: '不显示', done: false, dueAt: null, updatedAt: 1 }]) })
  expect(pet.el.isConnected).toBe(false); expect(pet.el.textContent).not.toContain('不显示')
  const count = list.mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(list).toHaveBeenCalledTimes(count)
})

it('keeps the confirmed checkbox value when both the update and refresh fail', async () => {
  const item: PetTodoItem = { id: 'one', text: '喝水', done: false, dueAt: null, updatedAt: 1 }
  const list = vi.fn()
    .mockResolvedValueOnce([item])
    .mockRejectedValue(new Error('fixture refresh failed'))
  const update = vi.fn().mockRejectedValue(new Error('fixture update failed'))
  const pet = createPetTodoPanel({ list, update, add: async () => {}, remove: async () => {} })
  document.body.append(pet.el)
  try {
    await pet.refresh()
    const check = within(pet.el).getByRole<HTMLInputElement>('checkbox', { name: '完成 喝水' })
    await act(async () => { check.click() })
    expect(update).toHaveBeenCalledWith('one', { done: true }, 1)
    expect(check.checked).toBe(false)
    expect(within(pet.el).getByRole('alert').textContent).toContain('fixture update failed')
  } finally {
    pet.dispose()
  }
})

it('validates the Host text limit in Unicode code points and keeps the rejected draft', async () => {
  const add = vi.fn<Parameters<typeof createPetTodoPanel>[0]['add']>().mockResolvedValue(undefined)
  const pet = createPetTodoPanel({ list: async () => [], add, update: async () => {}, remove: async () => {} })
  document.body.append(pet.el)
  try {
    const input = within(pet.el).getByLabelText<HTMLInputElement>('待办内容')
    const form = input.form
    if (form === null) throw new Error('Missing todo form')
    const valid = '🐟'.repeat(TODO_TEXT_MAX)
    const invalid = `${valid}。`
    fireEvent.input(input, { target: { value: invalid } })
    await act(async () => { fireEvent.submit(form) })
    expect(add).not.toHaveBeenCalled()
    expect(input.value).toBe(invalid)
    expect(within(pet.el).getByRole('alert').textContent).toContain(String(TODO_TEXT_MAX))
    fireEvent.input(input, { target: { value: valid } })
    await act(async () => { fireEvent.submit(form) })
    expect(add).toHaveBeenCalledWith({ text: valid, dueAt: null })
  } finally {
    pet.dispose()
  }
})
