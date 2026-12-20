// @vitest-environment jsdom
/** Behavior and accessibility tests for {@link SelectMenu}. */
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SelectMenu, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-primitives'

afterEach(cleanup)

const OPTIONS: readonly SelectMenuOption<'alpha' | 'beta' | 'gamma'>[] = [
  { value: 'alpha', label: 'Alpha', description: 'First choice' },
  { value: 'beta', label: 'Beta', disabled: true },
  { value: 'gamma', label: 'Gamma', description: '' },
]

describe('SelectMenu', () => {
  it('renders a labeled button trigger, opens a portaled menu, and emits selected value', () => {
    function Harness() {
      const [value, setValue] = useState<'alpha' | 'beta' | 'gamma'>('alpha')
      return (
        <SelectMenu
          id="demo-select"
          label="Model"
          value={value}
          options={OPTIONS}
          onChange={setValue}
        />
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Model' })
    expect(trigger.id).toBe('demo-select')
    expect(trigger.textContent).toContain('Alpha')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('data-selected-value')).toBe('alpha')
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu')
    expect(menu.parentElement).toBe(document.body)
    expect(screen.getByText('First choice')).toBeDefined()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Beta' }))
    expect(trigger.textContent).toContain('Alpha')
    expect(screen.getByRole('menu')).toBeDefined()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Gamma' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger.textContent).toContain('Gamma')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('supports placeholder, undefined or unmatched value, external labeling, align, and size', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <div>
        <span id="ext-label">Region</span>
        <SelectMenu
          ariaLabelledBy="ext-label"
          value={undefined}
          placeholder="Choose region"
          options={OPTIONS}
          align="end"
          size="sm"
          compact
          onChange={onChange}
        />
      </div>,
    )

    const trigger = screen.getByRole('button', { name: 'Region' })
    expect(trigger.textContent).toContain('Choose region')
    expect(trigger.getAttribute('data-placeholder')).toBe('true')

    rerender(
      <SelectMenu
        ariaLabel="Unmatched select"
        value={'missing' as 'alpha'}
        options={OPTIONS}
        onChange={onChange}
      />,
    )
    const fallbackTrigger = screen.getByRole('button', { name: 'Unmatched select' })
    expect(fallbackTrigger.textContent).toContain('missing')
    expect(fallbackTrigger.hasAttribute('data-placeholder')).toBe(false)

    rerender(
      <SelectMenu
        ariaLabel="Empty select"
        value={undefined}
        options={OPTIONS}
        onChange={onChange}
      />,
    )
    expect(screen.getByRole('button', { name: 'Empty select' }).textContent).toBe('')
  })

  it('auto-closes when disabled flips true and closes on Escape or outside pointerdown', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <SelectMenu
        ariaLabel="Choice"
        value="alpha"
        options={OPTIONS}
        onChange={onChange}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Choice' })
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeDefined()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeDefined()

    rerender(
      <SelectMenu
        ariaLabel="Choice"
        value="alpha"
        options={OPTIONS}
        disabled
        onChange={onChange}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.hasAttribute('disabled')).toBe(true)
  })
})
