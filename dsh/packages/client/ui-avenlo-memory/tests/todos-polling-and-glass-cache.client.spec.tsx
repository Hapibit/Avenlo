// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import { zh } from '../src/client/locales.ts'

const t = (key: keyof typeof zh) => zh[key]

describe('PersonalTodos interval stability', () => {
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
})
