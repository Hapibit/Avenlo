// @vitest-environment jsdom
/** Behavior, `--range-fill`, and accessibility tests for {@link RangeField}. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RangeField } from '@deepseek-ai/dsh-client-ui-primitives'

afterEach(cleanup)

describe('RangeField', () => {
  it('associates label and hint, calculates --range-fill, and emits numeric changes', () => {
    const onChange = vi.fn()
    render(
      <RangeField
        id="intimacy-range"
        label="Intimacy"
        hint="Controls closeness"
        scaleLabels={['Low', 'Mid', 'High']}
        min={0}
        max={400}
        step={10}
        value={100}
        valueText="100 of 400"
        onChange={onChange}
      />,
    )

    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Intimacy' })
    expect(slider.id).toBe('intimacy-range')
    expect(slider.min).toBe('0')
    expect(slider.max).toBe('400')
    expect(slider.step).toBe('10')
    expect(slider.value).toBe('100')
    expect(slider.getAttribute('aria-valuetext')).toBe('100 of 400')
    expect(slider.style.getPropertyValue('--range-fill')).toBe('25%')
    const hint = screen.getByText('Controls closeness')
    expect(slider.getAttribute('aria-describedby')).toBe(hint.id)
    expect(screen.getByText('100')).toBeDefined()
    expect(screen.getByText('Low')).toBeDefined()
    expect(screen.getByText('High')).toBeDefined()

    fireEvent.change(slider, { target: { value: '250' } })
    expect(onChange).toHaveBeenCalledWith(250)
  })

  it('tracks pointer dragging state and resets when disabled or released', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(
      <RangeField
        label="Volume"
        value={50}
        formatValue={v => `${v}%`}
        onChange={onChange}
      />,
    )

    const root = container.firstElementChild as HTMLElement
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Volume' })
    expect(screen.getByText('50%')).toBeDefined()
    expect(root.hasAttribute('data-dragging')).toBe(false)

    fireEvent.pointerDown(slider)
    expect(root.getAttribute('data-dragging')).toBe('true')
    fireEvent.pointerUp(slider)
    expect(root.hasAttribute('data-dragging')).toBe(false)

    fireEvent.pointerDown(slider)
    expect(root.getAttribute('data-dragging')).toBe('true')
    fireEvent.pointerCancel(slider)
    expect(root.hasAttribute('data-dragging')).toBe(false)

    fireEvent.pointerDown(slider)
    expect(root.getAttribute('data-dragging')).toBe('true')
    fireEvent.blur(slider)
    expect(root.hasAttribute('data-dragging')).toBe(false)

    fireEvent.pointerDown(slider)
    expect(root.getAttribute('data-dragging')).toBe('true')
    rerender(<RangeField label="Volume" value={50} disabled onChange={onChange} />)
    expect(root.hasAttribute('data-dragging')).toBe(false)
    expect(slider.disabled).toBe(true)

    fireEvent.pointerDown(slider)
    expect(root.hasAttribute('data-dragging')).toBe(false)
  })

  it('clamps --range-fill and handles degenerate or non-finite bounds safely', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <RangeField label="Edge" min={0} max={100} value={-20} onChange={onChange} />,
    )
    const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Edge' })
    expect(slider.style.getPropertyValue('--range-fill')).toBe('0%')

    rerender(<RangeField label="Edge" min={0} max={100} value={180} onChange={onChange} />)
    expect(slider.style.getPropertyValue('--range-fill')).toBe('100%')

    rerender(<RangeField label="Edge" min={10} max={10} value={10} onChange={onChange} />)
    expect(slider.style.getPropertyValue('--range-fill')).toBe('0%')

    rerender(<RangeField label="Edge" min={0} max={100} value={Number.NaN} onChange={onChange} />)
    expect(slider.style.getPropertyValue('--range-fill')).toBe('0%')
  })
})
