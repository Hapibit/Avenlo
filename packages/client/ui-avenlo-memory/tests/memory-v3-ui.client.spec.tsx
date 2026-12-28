// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CausalRippleAlert, MemoryId, MemorySceneSummary } from '@deepseek-ai/dsh-avenlo-memory/types'
import { MemoryScenesBar } from '../src/client/MemoryScenesBar.tsx'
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

describe('Memory 3.0 Consumer UI (MemScenesBar + MemoryProspectivePanel + Symmetric i18n)', () => {
  it('maintains 100% symmetric non-empty zh/en dictionaries for Memory 3.0 keys', () => {
    const zhKeys = Object.keys(memoryV3Zh).sort()
    const enKeys = Object.keys(memoryV3En).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of zhKeys) {
      expect(zh[key as keyof typeof zh].trim().length).toBeGreaterThan(0)
      expect(en[key as keyof typeof en].trim().length).toBeGreaterThan(0)
    }
  })

  it('renders emergent MemScenes filter pills and causal ripple / hygiene summary strip cleanly', () => {
    const onSelectScene = vi.fn()
    const onInspectHygiene = vi.fn()
    const scenes: readonly MemorySceneSummary[] = [
      {
        id: 'scene:coffee', label: '咖啡饮食', count: 3,
        recordIds: ['m1' as MemoryId, 'm2' as MemoryId, 'm3' as MemoryId],
        topTags: ['美式', '咖啡'], latestUpdatedAt: '2026-06-01T00:00:00Z',
      },
      {
        id: 'scene:pnpm', label: 'pnpm 工具链', count: 2,
        recordIds: ['m4' as MemoryId, 'm5' as MemoryId],
        topTags: ['pnpm'], latestUpdatedAt: '2026-06-02T00:00:00Z',
      },
    ]
    const rippleAlerts: readonly CausalRippleAlert[] = [{
      id: 'rip1',
      createdAt: '2026-06-02T00:00:00Z',
      triggerRecordId: 'm-new' as MemoryId,
      triggerText: '项目迁移到 pnpm',
      proposals: [{
        targetRecordId: 'm4' as MemoryId,
        targetText: '构建脚本执行 npm run build',
        causedByRecordId: 'm-new' as MemoryId,
        newFactText: '项目迁移到 pnpm',
        classification: 'contradicted_consequence',
        suggestedAction: 'invalidate',
        reason: '受 npm 迁移影响',
        hopDistance: 1,
        sharedEntities: ['npm'],
      }],
    }]

    render(
      <MemoryScenesBar
        t={t}
        scenes={scenes}
        selectedScene="all"
        onSelectScene={onSelectScene}
        duplicatesCount={2}
        conflictsCount={1}
        rippleAlerts={rippleAlerts}
        onInspectHygiene={onInspectHygiene}
      />,
    )

    expect(screen.getByText('咖啡饮食')).toBeTruthy()
    expect(screen.getByText('pnpm 工具链')).toBeTruthy()
    expect(screen.getByText(/待整理：2 组相似重复 · 1 处潜在冲突/u)).toBeTruthy()
    expect(screen.getByText(/因果波纹：1 条下游记忆受近邻变更影响待核对/u)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /咖啡饮食/u }))
    expect(onSelectScene).toHaveBeenCalledWith('scene:coffee')

    fireEvent.click(screen.getByRole('button', { name: '整理合并' }))
    expect(onInspectHygiene).toHaveBeenCalledTimes(1)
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
