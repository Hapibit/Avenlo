// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import { zh } from '../src/client/locales.ts'
import type { PersonalTodo } from '../src/client/types.ts'

const t = (key: keyof typeof zh) => zh[key]

afterEach(() => {
  cleanup()
})

function makeTodos(pendingCount: number, doneCount: number): PersonalTodo[] {
  const now = Date.now()
  const items: PersonalTodo[] = []
  for (let i = 0; i < pendingCount; i += 1) {
    items.push({
      id: `pending-${String(i)}`,
      text: `待办任务 ${String(i)}`,
      done: false,
      dueAt: i % 5 === 0 ? now + (i + 1) * 3_600_000 : null,
      updatedAt: now - i * 1_000,
    })
  }
  for (let i = 0; i < doneCount; i += 1) {
    items.push({
      id: `done-${String(i)}`,
      text: `已完成任务 ${String(i)}`,
      done: true,
      dueAt: null,
      updatedAt: now - (pendingCount + i) * 1_000,
    })
  }
  return items
}

describe('PersonalTodos virtualization via useAvenloVirtualizer', () => {
  it('renders flat semantic lists with zero virtual wrapper when counts are at or below threshold (40)', async () => {
    const items = makeTodos(25, 15)
    const actions = {
      available: () => true,
      list: vi.fn(async () => items),
      add: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }

    const { container } = render(<PersonalTodos active t={t} actions={actions} />)
    await screen.findByText('待办任务 0')

    expect(container.querySelector('[data-avenlo-virtual-list]')).toBeNull()
    expect(container.querySelectorAll('li')).toHaveLength(40)
  })

  it('virtualizes pending (360) and done (60) lists above 40 items to ~21 mounted rows each with translateY positioning', async () => {
    const items = makeTodos(360, 60)
    const actions = {
      available: () => true,
      list: vi.fn(async () => items),
      add: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }

    const { container } = render(<PersonalTodos active t={t} actions={actions} />)
    await screen.findByText('待办任务 0')

    const pendingScroll = container.querySelector<HTMLElement>('[data-avenlo-virtual-list="pending"]')
    const doneScroll = container.querySelector<HTMLElement>('[data-avenlo-virtual-list="done"]')
    expect(pendingScroll).not.toBeNull()
    expect(doneScroll).not.toBeNull()

    const pendingLis = pendingScroll?.querySelectorAll('li') ?? []
    const doneLis = doneScroll?.querySelectorAll('li') ?? []
    expect(pendingLis.length).toBeGreaterThan(10)
    expect(pendingLis.length).toBeLessThan(35)
    expect(doneLis.length).toBeGreaterThan(10)
    expect(doneLis.length).toBeLessThan(35)

    const pendingUl = pendingScroll?.querySelector('ul')
    expect(pendingUl?.style.position).toBe('relative')
    expect(pendingUl?.style.height).toBe(`${String(360 * 48)}px`)

    const firstRow = pendingLis[0]
    expect(firstRow?.style.transform).toBe('translateY(0px)')
    const secondRow = pendingLis[1]
    expect(secondRow?.style.transform).toBe('translateY(48px)')
  })

  it('keeps active editing and confirm-delete rows mounted and preserves edit/delete/typing workflows on 400-row lists', async () => {
    let rows = makeTodos(360, 40)
    const update = vi.fn(async (id: string, patch: { text?: string; dueAt?: number | null; done?: boolean }) => {
      rows = rows.map(item => (item.id === id ? { ...item, ...patch, updatedAt: item.updatedAt + 1 } : item))
    })
    const remove = vi.fn(async (id: string) => {
      rows = rows.filter(item => item.id !== id)
    })
    const actions = {
      available: () => true,
      list: vi.fn(async () => rows.map(item => ({ ...item }))),
      add: vi.fn(async () => {}),
      update,
      remove,
    }

    const { container } = render(<PersonalTodos active t={t} actions={actions} />)
    await screen.findByText('待办任务 0')

    // Pending (360) is virtualized; Done (40) stays flat, total mounted <li> stays far below 400
    const pendingScroll = container.querySelector<HTMLElement>('[data-avenlo-virtual-list="pending"]')
    expect(pendingScroll).not.toBeNull()
    expect(container.querySelector('[data-avenlo-virtual-list="done"]')).toBeNull()
    expect((pendingScroll?.querySelectorAll('li') ?? []).length).toBeLessThan(35)

    // Typing into composer works cleanly without expanding mounted rows
    const input = screen.getByLabelText(zh.todoText)
    fireEvent.change(input, { target: { value: '快速输入草稿' } })
    expect((pendingScroll?.querySelectorAll('li') ?? []).length).toBeLessThan(35)

    // Edit flow on a virtualized row works end-to-end
    const editButtons = screen.getAllByRole('button', { name: zh.todoEdit })
    const firstEditBtn = editButtons[0]
    expect(firstEditBtn).toBeDefined()
    if (firstEditBtn !== undefined) fireEvent.click(firstEditBtn)

    const editingRow = pendingScroll?.querySelector('li[data-editing="true"]')
    expect(editingRow).not.toBeNull()

    fireEvent.change(input, { target: { value: '更新后的首条待办' } })
    fireEvent.click(screen.getByRole('button', { name: zh.todoSave }))
    await waitFor(() => {
      expect(update).toHaveBeenCalledTimes(1)
    })

    // Confirm-delete flow on a virtualized row works end-to-end
    const deleteButtons = screen.getAllByRole('button', { name: zh.todoDelete })
    const firstDeleteBtn = deleteButtons[0]
    expect(firstDeleteBtn).toBeDefined()
    if (firstDeleteBtn !== undefined) fireEvent.click(firstDeleteBtn)

    const confirmBtn = screen.getByRole('button', { name: zh.confirmRemove })
    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(remove).toHaveBeenCalledTimes(1)
    })
  })
})
