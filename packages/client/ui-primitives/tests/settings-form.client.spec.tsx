// @vitest-environment jsdom
/** The settings form frame: what it says in each state, and that leaving it discards. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SettingsForm } from '../src/settings-form/SettingsForm.tsx'
import type { SettingsFormShell } from '../src/settings-form/form-model.ts'

afterEach(cleanup)

const labels = {
  unavailable: 'Not loaded.',
  readOnly: 'Read-only.',
  saveFailed: 'Not accepted.',
  save: 'Save',
  saving: 'Saving…',
}

const settled: SettingsFormShell = { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }

function renderForm(state: Partial<SettingsFormShell> = {}) {
  const onSave = vi.fn()
  const onDiscard = vi.fn()
  render(
    <SettingsForm labels={labels} state={{ ...settled, ...state }} onSave={onSave} onDiscard={onDiscard}>
      <input aria-label="Field" />
    </SettingsForm>,
  )
  return { onSave, onDiscard }
}

it('says the namespace is not served in place of the controls', () => {
  renderForm({ available: false })

  expect(screen.getByRole('status').textContent).toBe(labels.unavailable)
  expect(screen.queryByLabelText('Field')).toBeNull()
})

it('keeps the save inert until something is staged, then saves on click', () => {
  const { onSave } = renderForm()
  expect(screen.getByRole('button', { name: labels.save })).toHaveProperty('disabled', true)
  cleanup()

  const dirty = renderForm({ dirty: true })
  fireEvent.click(screen.getByRole('button', { name: labels.save }))
  expect(dirty.onSave).toHaveBeenCalledOnce()
  expect(onSave).not.toHaveBeenCalled()
})

it('blocks the save while a draft is invalid or one is in flight, and reports a refused save', () => {
  renderForm({ dirty: true, invalid: true })
  expect(screen.getByRole('button', { name: labels.save })).toHaveProperty('disabled', true)
  cleanup()

  renderForm({ dirty: true, saving: true })
  expect(screen.getByRole('button', { name: labels.saving })).toHaveProperty('disabled', true)
  cleanup()

  renderForm({ dirty: true, failed: true })
  expect(screen.getByRole('status').textContent).toBe(labels.saveFailed)
})

it('says the document is read-only over the controls', () => {
  renderForm({ writable: false })

  expect(screen.getByRole('status').textContent).toBe(labels.readOnly)
  expect(screen.getByLabelText('Field')).toBeTruthy()
})

it('discards when it leaves the page, calling the latest discard it was given', () => {
  const first = vi.fn()
  const second = vi.fn()
  const { rerender, unmount } = render(
    <SettingsForm labels={labels} state={settled} onSave={vi.fn()} onDiscard={first}><span /></SettingsForm>,
  )
  rerender(<SettingsForm labels={labels} state={settled} onSave={vi.fn()} onDiscard={second}><span /></SettingsForm>)

  unmount()

  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledOnce()
})

it('shows a brief saved notice after a save succeeds and auto-dismisses it', () => {
  vi.useFakeTimers()
  try {
    const onSave = vi.fn()
    const { rerender } = render(
      <SettingsForm labels={labels} state={{ ...settled, dirty: true }} onSave={onSave} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    fireEvent.click(screen.getByRole('button', { name: labels.save }))
    rerender(
      <SettingsForm labels={labels} state={{ ...settled, dirty: true, saving: true }} onSave={onSave} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.queryByRole('status')).toBeNull()

    rerender(
      <SettingsForm labels={labels} state={settled} onSave={onSave} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.getByRole('status').textContent).toBe('Saved')

    act(() => { vi.advanceTimersByTime(2800) })
    expect(screen.queryByRole('status')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('uses Chinese fallback or custom saved copy, hides on next edit, and does not show on failed saves', () => {
  vi.useFakeTimers()
  try {
    const zhLabels = {
      unavailable: '未加载',
      readOnly: '只读',
      saveFailed: '保存失败',
      save: '保存',
      saving: '保存中…',
    }
    const { rerender } = render(
      <SettingsForm labels={zhLabels} state={{ ...settled, dirty: true, saving: true }} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    rerender(
      <SettingsForm labels={zhLabels} state={settled} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.getByRole('status').textContent).toBe('已保存')

    // Editing again clears the saved notice immediately.
    rerender(
      <SettingsForm labels={zhLabels} state={{ ...settled, dirty: true }} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.queryByRole('status')).toBeNull()

    // A failed save shows saveFailed rather than saved.
    rerender(
      <SettingsForm labels={{ ...labels, saved: 'All changes saved' }} state={{ ...settled, dirty: true, saving: true }} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    rerender(
      <SettingsForm labels={{ ...labels, saved: 'All changes saved' }} state={{ ...settled, dirty: true, failed: true }} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.getByRole('status').textContent).toBe(labels.saveFailed)

    // Custom labels.saved overrides the default copy.
    rerender(
      <SettingsForm labels={{ ...labels, saved: 'All changes saved' }} state={{ ...settled, dirty: true, saving: true }} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    rerender(
      <SettingsForm labels={{ ...labels, saved: 'All changes saved' }} state={settled} onSave={vi.fn()} onDiscard={vi.fn()}>
        <input aria-label="Field" />
      </SettingsForm>,
    )
    expect(screen.getByRole('status').textContent).toBe('All changes saved')
  } finally {
    vi.useRealTimers()
  }
})
