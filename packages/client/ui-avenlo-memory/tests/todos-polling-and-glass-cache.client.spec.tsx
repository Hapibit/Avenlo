// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiquidGlassSurface } from '../src/client/LiquidGlassSurface.tsx'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import { zh } from '../src/client/locales.ts'

const t = (key: keyof typeof zh) => zh[key]

describe('PersonalTodos interval stability and solid memory popover', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('PersonalTodos does not tear down or recreate the 5s polling interval on keystrokes', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const actions = {
      available: () => true,
      list: vi.fn(async () => []),
      add: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }
    const view = render(<PersonalTodos active t={t} actions={actions} />)
    // Flush the ready-state effect before measuring the polling interval.
    await act(async () => { await actions.list.mock.results[0]?.value })
    expect(screen.getByText(zh.todoEmpty)).toBeTruthy()
    const polls = () => setIntervalSpy.mock.calls.filter(([, delay]) => delay === 5000)
    expect(polls()).toHaveLength(1)
    const initialSets = setIntervalSpy.mock.calls.length
    const initialClears = clearIntervalSpy.mock.calls.length

    const input = screen.getByLabelText('待办内容')
    fireEvent.change(input, { target: { value: 'a' } })
    fireEvent.change(input, { target: { value: 'ab' } })
    fireEvent.change(input, { target: { value: 'abc' } })

    expect(setIntervalSpy.mock.calls.length).toBe(initialSets)
    expect(clearIntervalSpy.mock.calls.length).toBe(initialClears)
    expect(polls()).toHaveLength(1)
    const pollIndex = setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 5000)
    view.unmount()
    expect(clearIntervalSpy).toHaveBeenCalledWith(setIntervalSpy.mock.results[pollIndex]?.value)
  })

  it('keeps the dialog ref and footer without allocating a refraction map', () => {
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    const panelRef = { current: null as HTMLElement | null }
    const view = render(
      <LiquidGlassSurface panelRef={panelRef} role="dialog" aria-label="Memory" tabIndex={-1}
        position="fixed" cornerRadius={18} bezelPx={28} footer={<button type="button">Open</button>}>
        <input aria-label="Search" />
      </LiquidGlassSurface>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Memory' })
    expect(panelRef.current).toBe(dialog)
    dialog.focus()
    expect(document.activeElement).toBe(dialog)
    const input = screen.getByRole('textbox')
    expect(input.parentElement?.contains(screen.getByRole('button', { name: 'Open' }))).toBe(false)
    input.focus()
    fireEvent.pointerMove(dialog, { clientX: 20, clientY: 30 })
    expect(document.activeElement).toBe(input)
    expect(dialog.querySelector('filter')).toBeNull()
    expect(context).not.toHaveBeenCalled()
    view.unmount()
    expect(panelRef.current).toBeNull()
  })
})
