/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { MemoryTurnCapsule, type TurnCapsuleActivityView } from '../src/client/MemoryTurnCapsule.tsx'
import { en as memoryEn, NS, zh as memoryZh, type MemoryKey } from '../src/client/locales.ts'
import { en as knowledgeEn, zh as knowledgeZh } from '../../ui-avenlo-knowledge/src/client/locales.ts'
import { en as modelsEn, zh as modelsZh } from '../../ui-settings-models/src/client/locales.ts'

function makeTranslator(dict: Record<MemoryKey, string>): TranslateNS<typeof NS> {
  return ((key: string, params?: Record<string, string | number>): string => {
    let text = dict[key as MemoryKey] ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }) as TranslateNS<typeof NS>
}

describe('MemoryTurnCapsule', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders nothing when there is no memory activity', () => {
    const tZh = makeTranslator(memoryZh)
    const emptyView = render(<MemoryTurnCapsule t={tZh} />)
    expect(emptyView.container.innerHTML).toBe('')
    emptyView.unmount()

    const zeroView = render(<MemoryTurnCapsule t={tZh} activity={{ recalledCount: 0, writtenCount: 0 }} />)
    expect(zeroView.container.innerHTML).toBe('')
  })

  it('renders Saved/Used counts, expands popover details, and closes on Escape', () => {
    const activity: TurnCapsuleActivityView = {
      writtenCount: 1,
      recalledCount: 2,
      recentCaptured: [{ id: 'mem-cap-1', summary: '本项目使用 pnpm', kind: 'captured' }],
      recentRecalled: [
        { id: 'mem-rec-1', summary: '默认用中文回复', kind: 'recalled' },
        { id: 'recall:1:0', summary: '只读摘录条目', kind: 'recalled' },
      ],
    }

    const view = render(<MemoryTurnCapsule t={makeTranslator(memoryZh)} activity={activity} />)
    const trigger = screen.getByRole('button', { name: '新记住 1 · 已引用 2' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('dialog', { name: memoryZh.turnCapsuleTitle })).toBeTruthy()
    expect(screen.getByText('本项目使用 pnpm')).toBeTruthy()
    expect(screen.getByText('默认用中文回复')).toBeTruthy()
    expect(screen.getByText('只读摘录条目')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('dialog')).toBeNull()
    view.unmount()

    render(<MemoryTurnCapsule t={makeTranslator(memoryEn)} activity={activity} />)
    expect(screen.getByRole('button', { name: 'Saved 1 · Used 2' })).toBeTruthy()
  })

  it('runs edit, revert, and mute-for-session callbacks with status feedback', async () => {
    const onCorrect = vi.fn(async () => {})
    const onRevert = vi.fn(async () => {})
    const onMuteForSession = vi.fn(async () => {})
    const activity: TurnCapsuleActivityView = {
      writtenCount: 1,
      recalledCount: 1,
      recentCaptured: [{ id: 'mem-1', summary: '喜欢冰美式', kind: 'captured' }],
      recentRecalled: [{ id: 'mem-2', summary: '测试用 vitest', kind: 'recalled' }],
    }

    render(
      <MemoryTurnCapsule
        t={makeTranslator(memoryZh)}
        activity={activity}
        onCorrect={onCorrect}
        onRevert={onRevert}
        onMuteForSession={onMuteForSession}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '新记住 1 · 已引用 1' }))

    // One-click edit
    const editButtons = screen.getAllByRole('button', { name: memoryZh.turnCapsuleEdit })
    fireEvent.click(editButtons[0]!)
    const input = screen.getByRole('textbox', { name: memoryZh.turnCapsuleEditInputAria })
    fireEvent.change(input, { target: { value: '喜欢热美式不加糖' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleSaveEdit }))
    })
    expect(onCorrect).toHaveBeenCalledWith('mem-1', '喜欢热美式不加糖', expect.any(AbortSignal))
    expect(screen.getByText('喜欢热美式不加糖')).toBeTruthy()
    expect(screen.getByText(memoryZh.turnCapsuleEdited)).toBeTruthy()

    // One-click revert (captured item)
    const revertBtn = screen.getByRole('button', { name: memoryZh.turnCapsuleRevert })
    await act(async () => {
      fireEvent.click(revertBtn)
    })
    expect(onRevert).toHaveBeenCalledWith('mem-1', 'captured', expect.any(AbortSignal))
    expect(screen.getByText(memoryZh.turnCapsuleReverted)).toBeTruthy()

    // Ignore for this session (recalled item)
    const muteButtons = screen.getAllByRole('button', { name: memoryZh.memoryAttributionMute })
    await act(async () => {
      fireEvent.click(muteButtons[1]!)
    })
    expect(onMuteForSession).toHaveBeenCalledWith('mem-2', expect.any(AbortSignal))
    expect(screen.getByText(memoryZh.memoryAttributionMuted)).toBeTruthy()
  })

  it('scopes editing and failure states per kind+id while linking revert across duplicate rows', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const onCorrect = vi.fn(async () => {
        throw new TypeError('secret-memory-payload')
      })
      const onRevert = vi.fn(async () => {})
      const activity: TurnCapsuleActivityView = {
        writtenCount: 1,
        recalledCount: 1,
        recentCaptured: [{ id: 'shared-id', summary: '共享记忆内容', kind: 'captured' }],
        recentRecalled: [{ id: 'shared-id', summary: '共享记忆内容', kind: 'recalled' }],
      }

      render(
        <MemoryTurnCapsule
          t={makeTranslator(memoryZh)}
          activity={activity}
          onCorrect={onCorrect}
          onRevert={onRevert}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: '新记住 1 · 已引用 1' }))
      const editButtons = screen.getAllByRole('button', { name: memoryZh.turnCapsuleEdit })
      expect(editButtons).toHaveLength(2)

      fireEvent.click(editButtons[0]!)
      expect(screen.getAllByRole('textbox', { name: memoryZh.turnCapsuleEditInputAria })).toHaveLength(1)

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleSaveEdit }))
      })
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('TypeError')
      expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).not.toContain('secret-memory-payload')

      fireEvent.click(screen.getByRole('button', { name: memoryZh.cancel }))
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleRevert }))
      })
      expect(onRevert).toHaveBeenCalledWith('shared-id', 'captured', expect.any(AbortSignal))
      expect(screen.getAllByText(memoryZh.turnCapsuleReverted)).toHaveLength(2)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('locks sibling captured/recalled rows sharing the same id while either action is in flight', async () => {
    let resolveRevert!: () => void
    const onRevert = vi.fn(() => new Promise<void>((resolve) => { resolveRevert = resolve }))
    const onCorrect = vi.fn(async () => {})
    const onMuteForSession = vi.fn(async () => {})
    const activity: TurnCapsuleActivityView = {
      writtenCount: 1,
      recalledCount: 1,
      recentCaptured: [{ id: 'shared-race-id', summary: '共享记忆', kind: 'captured' }],
      recentRecalled: [{ id: 'shared-race-id', summary: '共享记忆', kind: 'recalled' }],
    }

    render(
      <MemoryTurnCapsule
        t={makeTranslator(memoryZh)}
        sessionId="sess-race"
        activity={activity}
        onCorrect={onCorrect}
        onRevert={onRevert}
        onMuteForSession={onMuteForSession}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '新记住 1 · 已引用 1' }))
    fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleRevert }))

    // Both rows must lock while captured:shared-race-id revert is pending
    for (const btn of screen.getAllByRole('button', { name: memoryZh.turnCapsuleEdit })) {
      expect((btn as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.getByRole('button', { name: memoryZh.turnCapsuleRevert }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: memoryZh.turnCapsuleForget }).hasAttribute('disabled')).toBe(true)
    for (const btn of screen.getAllByRole('button', { name: memoryZh.memoryAttributionMute })) {
      expect((btn as HTMLButtonElement).disabled).toBe(true)
    }

    await act(async () => {
      resolveRevert()
    })
    expect(onRevert).toHaveBeenCalledTimes(1)
    expect(screen.getAllByText(memoryZh.turnCapsuleReverted)).toHaveLength(2)
  })

  it('aborts in-flight actions and resets popover/item state when sessionId changes', async () => {
    let capturedSignal: AbortSignal | undefined
    const onCorrect = vi.fn((_id: string, _text: string, signal: AbortSignal) => new Promise<void>(() => {
      capturedSignal = signal
    }))
    const activity: TurnCapsuleActivityView = {
      writtenCount: 1,
      recalledCount: 0,
      recentCaptured: [{ id: 'mem-reset-1', summary: '会话 A 的记忆', kind: 'captured' }],
    }

    const view = render(
      <MemoryTurnCapsule
        t={makeTranslator(memoryZh)}
        sessionId="session-a"
        activity={activity}
        onCorrect={onCorrect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '新记住 1 · 已引用 0' }))
    fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleEdit }))
    const input = screen.getByRole('textbox', { name: memoryZh.turnCapsuleEditInputAria })
    fireEvent.change(input, { target: { value: '未完成编辑' } })
    fireEvent.click(screen.getByRole('button', { name: memoryZh.turnCapsuleSaveEdit }))
    expect(capturedSignal?.aborted).toBe(false)

    view.rerender(
      <MemoryTurnCapsule
        t={makeTranslator(memoryZh)}
        sessionId="session-b"
        activity={{
          writtenCount: 1,
          recalledCount: 0,
          recentCaptured: [{ id: 'mem-reset-1', summary: '会话 B 的记忆', kind: 'captured' }],
        }}
        onCorrect={onCorrect}
      />,
    )

    expect(capturedSignal?.aborted).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    const trigger = screen.getByRole('button', { name: '新记住 1 · 已引用 0' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(screen.queryByRole('textbox', { name: memoryZh.turnCapsuleEditInputAria })).toBeNull()
    expect(screen.getByText('会话 B 的记忆')).toBeTruthy()
    expect(screen.getByRole('button', { name: memoryZh.turnCapsuleEdit }).hasAttribute('disabled')).toBe(false)
  })

  it('keeps first-hour user-facing locale dictionaries free of engineering jargon', () => {
    const banned = /\b(?:RAGFlow|NapCat|UI-TARS|tension|longing)\b/iu
    const dicts: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
      ['ui-avenlo-memory zh', memoryZh],
      ['ui-avenlo-memory en', memoryEn],
      ['ui-avenlo-knowledge zh', knowledgeZh],
      ['ui-avenlo-knowledge en', knowledgeEn],
      ['ui-settings-models zh', modelsZh],
      ['ui-settings-models en', modelsEn],
    ]
    for (const [label, dict] of dicts) {
      for (const [key, value] of Object.entries(dict)) {
        expect(banned.test(value), `${label}.${key} leaked jargon: ${value}`).toBe(false)
      }
    }
  })
})
