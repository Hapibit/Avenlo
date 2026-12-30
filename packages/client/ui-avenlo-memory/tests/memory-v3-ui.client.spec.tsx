// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { MemoryProspectivePanel } from '../src/client/MemoryProspectivePanel.tsx'
import { en, NS, zh } from '../src/client/locales.ts'
import { memoryV3En, memoryV3Zh } from '../src/client/contract/locales/memory-v3.ts'
import type { CreateProspectiveTriggerPayload, ProspectiveTriggerItem } from '../src/client/types.ts'

const messages: Readonly<Record<string, string>> = zh
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Memory 3.0 Consumer UI (MemoryProspectivePanel + Symmetric i18n)', () => {
  it('maintains 100% symmetric non-empty zh/en dictionaries for Memory 3.0 keys', () => {
    const zhKeys = Object.keys(memoryV3Zh).sort()
    const enKeys = Object.keys(memoryV3En).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of zhKeys) {
      expect(zh[key as keyof typeof zh].trim().length).toBeGreaterThan(0)
      expect(en[key as keyof typeof en].trim().length).toBeGreaterThan(0)
    }
  })

  it('supports creating, resolving, and deleting prospective next-time reminders in MemoryProspectivePanel', async () => {
    let storeItems: ProspectiveTriggerItem[] = [{
      id: 'pm-1',
      triggerType: 'topic_mention',
      condition: '写周报',
      actionPrompt: '加上 P95 延迟对比',
      cadence: 'once',
      status: 'armed',
      fireCount: 0,
      createdAt: '2026-06-01T00:00:00Z',
      updatedAt: '2026-06-01T00:00:00Z',
    }]

    const listTriggers = vi.fn(async () => [...storeItems])
    const addTrigger = vi.fn(async (input: CreateProspectiveTriggerPayload) => {
      const next: ProspectiveTriggerItem = {
        id: 'pm-2',
        triggerType: input.triggerType,
        condition: input.condition,
        actionPrompt: input.actionPrompt,
        cadence: input.cadence ?? 'once',
        status: 'armed',
        fireCount: 0,
        createdAt: '2026-06-02T00:00:00Z',
        updatedAt: '2026-06-02T00:00:00Z',
      }
      storeItems = [...storeItems, next]
      return next
    })
    const resolveTrigger = vi.fn(async (id: string) => {
      storeItems = storeItems.map(item => (item.id === id ? { ...item, status: 'resolved' } : item))
      return storeItems.find(item => item.id === id)
    })
    const removeTrigger = vi.fn(async (id: string) => {
      storeItems = storeItems.filter(item => item.id !== id)
      return true
    })

    render(
      <MemoryProspectivePanel
        t={t}
        listTriggers={listTriggers}
        addTrigger={addTrigger}
        resolveTrigger={resolveTrigger}
        removeTrigger={removeTrigger}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('写周报')).toBeTruthy()
      expect(screen.getByText('加上 P95 延迟对比')).toBeTruthy()
    })

    fireEvent.change(screen.getByPlaceholderText('触发条件（如：写周报、发布上线）'), { target: { value: '上线发布' } })
    fireEvent.change(screen.getByPlaceholderText('触发后提醒我做什么（如：附上性能指标）'), { target: { value: '核对数据库备份' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '添加提醒' }))
    })

    await waitFor(() => {
      expect(addTrigger).toHaveBeenCalledTimes(1)
      expect(screen.getByText('上线发布')).toBeTruthy()
    })

    const resolveButtons = screen.getAllByRole('button', { name: '已完成' })
    await act(async () => {
      const firstBtn = resolveButtons[0]
      if (firstBtn) fireEvent.click(firstBtn)
    })
    await waitFor(() => {
      expect(resolveTrigger).toHaveBeenCalledWith('pm-1', expect.any(AbortSignal))
    })

    const deleteButtons = screen.getAllByRole('button', { name: '移除' })
    await act(async () => {
      const secondBtn = deleteButtons[1]
      if (secondBtn) fireEvent.click(secondBtn)
    })
    await waitFor(() => {
      expect(removeTrigger).toHaveBeenCalledWith('pm-2', expect.any(AbortSignal))
    })
  })

  it('hides MemoryProspectivePanel when hideWhenEmpty is set and there are no reminders', async () => {
    const listTriggers = vi.fn(async () => [])
    const view = render(
      <MemoryProspectivePanel
        t={t}
        hideWhenEmpty
        listTriggers={listTriggers}
        addTrigger={vi.fn()}
        resolveTrigger={vi.fn()}
        removeTrigger={vi.fn()}
      />,
    )
    await waitFor(() => { expect(listTriggers).toHaveBeenCalledTimes(1) })
    expect(view.container.querySelector('[data-avenlo-prospective-panel]')).toBeNull()
  })
})
