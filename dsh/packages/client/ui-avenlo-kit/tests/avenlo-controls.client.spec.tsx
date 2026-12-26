// @vitest-environment jsdom
/** Behavior tests for {@link AvenloButton}, {@link AvenloSwitch}, and kit entry points. */
import { createRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import * as kitClient from '../src/client/index.ts'
import { AvenloButton } from '../src/client/AvenloButton.tsx'
import { AvenloSwitch } from '../src/client/AvenloSwitch.tsx'

afterEach(cleanup)

describe('ui-avenlo-kit controls and entry points', () => {
  it('keeps host and client apply hooks inert and re-exports the kit surface', () => {
    expect(() => { hostApply() }).not.toThrow()
    expect(() => { kitClient.apply() }).not.toThrow()
    expect(kitClient.AvenloButton).toBe(AvenloButton)
    expect(kitClient.AvenloSwitch).toBe(AvenloSwitch)
    expect(typeof kitClient.MermaidBlock).toBe('function')
    expect(typeof kitClient.SelectMenu).toBe('function')
    expect(typeof kitClient.ActionMenu).toBe('function')
    expect(typeof kitClient.RangeField).toBe('function')
    expect(typeof kitClient.useAnchoredPosition).toBe('function')
    expect(typeof kitClient.useAbortableResource).toBe('function')
    expect(typeof kitClient.isImeComposing).toBe('function')
    expect(typeof kitClient.observeComposition).toBe('function')
    expect(typeof kitClient.callOptionalMethod).toBe('function')
    expect(typeof kitClient.normalizeUnknownError).toBe('function')
    expect(typeof kitClient.renderTexToReact).toBe('function')
    expect(typeof kitClient.preloadTexRenderer).toBe('function')
    expect(typeof kitClient.useTexRendererReady).toBe('function')
    expect(typeof kitClient.TexMath).toBe('function')
  })

  it('renders AvenloButton variants, sizes, icon slot, forwarded ref, and disabled state', () => {
    const onClick = vi.fn()
    const ref = createRef<HTMLButtonElement>()
    const { rerender } = render(
      <AvenloButton
        ref={ref}
        variant="primary"
        size="sm"
        icon={<svg data-testid="btn-icon" />}
        onClick={onClick}
      >
        Save
      </AvenloButton>,
    )

    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' })
    expect(ref.current).toBe(button)
    expect(button.type).toBe('button')
    expect(button.className).toMatch(/primary/)
    expect(button.className).toMatch(/sm/)
    expect(screen.getByTestId('btn-icon')).toBeDefined()

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()

    rerender(
      <AvenloButton variant="outline" disabled onClick={onClick}>
        Save
      </AvenloButton>,
    )
    expect(button.disabled).toBe(true)
    expect(button.className).toMatch(/outline/)
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('toggles AvenloSwitch accessible state and honors disabled and describedBy', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <AvenloSwitch
        checked={false}
        onChange={onChange}
        label="Enable live voice"
        title="Live voice"
        describedBy="voice-hint"
      />,
    )

    const toggle = screen.getByRole<HTMLButtonElement>('switch', { name: 'Enable live voice' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.getAttribute('aria-describedby')).toBe('voice-hint')
    expect(toggle.title).toBe('Live voice')

    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith(true)

    rerender(
      <AvenloSwitch
        checked
        disabled
        onChange={onChange}
        label="Enable live voice"
      />,
    )
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.disabled).toBe(true)
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledOnce()
  })
})
