// @vitest-environment jsdom
/** Behavior and accessibility tests for {@link ActionMenu}. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ActionMenu, type ActionMenuItem } from '@deepseek-ai/dsh-client-ui-primitives'

afterEach(cleanup)

describe('ActionMenu', () => {
  it('opens an anchored action menu, invokes enabled actions, skips disabled rows, and marks danger rows', () => {
    const onReveal = vi.fn()
    const onRefile = vi.fn()
    const onUndo = vi.fn()
    const actions: readonly ActionMenuItem[] = [
      { id: 'reveal', label: 'Reveal', icon: <svg data-testid="reveal-icon" />, run: onReveal },
      { id: 'refile', label: 'Refile', disabled: true, run: onRefile },
      { id: 'undo', label: 'Undo', danger: true, run: onUndo },
    ]

    render(<ActionMenu label="More" actions={actions} />)
    const trigger = screen.getByRole('button', { name: 'More' })
    expect(trigger.querySelector('svg')).not.toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('reveal-icon')).toBeDefined()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Refile' }))
    expect(onRefile).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeDefined()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Reveal' }))
    expect(onReveal).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    const undoRow = screen.getByRole('menuitem', { name: 'Undo' })
    expect(undoRow.className).toMatch(/danger/)
    fireEvent.click(undoRow)
    expect(onUndo).toHaveBeenCalledOnce()
  })

  it('auto-closes when disabled flips true and supports optional chevron, ariaLabel, and button variants', () => {
    const run = vi.fn()
    const actions: readonly ActionMenuItem[] = [{ id: 'export', label: 'Export', run }]
    const { rerender } = render(
      <ActionMenu
        label="..."
        ariaLabel="More file actions"
        variant="outline"
        size="sm"
        align="start"
        chevron={false}
        compact
        actions={actions}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'More file actions' })
    expect(trigger.querySelector('svg')).toBeNull()

    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeDefined()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeDefined()

    rerender(
      <ActionMenu
        label="..."
        ariaLabel="More file actions"
        variant="outline"
        size="sm"
        align="start"
        chevron={false}
        compact
        disabled
        actions={actions}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger.hasAttribute('disabled')).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})
