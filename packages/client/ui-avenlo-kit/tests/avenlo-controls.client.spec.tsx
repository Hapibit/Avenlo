// @vitest-environment jsdom
/** Behavior tests for ui-avenlo-kit entry points and exported primitives. */
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import * as kitClient from '../src/client/index.ts'
import {
  DisclosurePanel,
  EmptyState,
  InlineConfirmBar,
  MetricStrip,
  StatusPill,
} from '../src/client/kit-primitives.tsx'

afterEach(cleanup)

describe('ui-avenlo-kit entry points and primitives', () => {
  it('registers the Mermaid fence layer into Chat\'s fence slot and re-exports the kit surface', () => {
    expect(() => { hostApply() }).not.toThrow()
    const inject = vi.fn((_name: string, callback: () => () => void) => { callback() })
    const register = vi.fn(() => () => {})
    kitClient.apply({ slots: { inject, register } } as never)
    expect(inject).toHaveBeenCalledWith('conversation.chat.markdown.fence', expect.any(Function))
    expect(register).toHaveBeenCalledWith({
      name: 'conversation.chat.markdown.fence',
      key: 'mermaid',
      id: '@deepseek-ai/dsh-client-ui-avenlo-kit/fence/mermaid',
      locale: 'chat',
    }, kitClient.MermaidFenceLayer)
    expect(typeof kitClient.MermaidBlock).toBe('function')
    expect(typeof kitClient.MermaidFenceLayer).toBe('function')
    expect(typeof kitClient.SelectMenu).toBe('function')
    expect(typeof kitClient.ActionMenu).toBe('function')
    expect(typeof kitClient.RangeField).toBe('function')
    expect(kitClient.DisclosurePanel).toBe(DisclosurePanel)
    expect(kitClient.EmptyState).toBe(EmptyState)
    expect(kitClient.InlineConfirmBar).toBe(InlineConfirmBar)
    expect(kitClient.MetricStrip).toBe(MetricStrip)
    expect(kitClient.StatusPill).toBe(StatusPill)
    expect(typeof kitClient.useAnchoredPosition).toBe('function')
    expect(typeof kitClient.useAbortableResource).toBe('function')
    expect(typeof kitClient.useAvenloVirtualizer).toBe('function')
    expect(typeof kitClient.isImeComposing).toBe('function')
    expect(typeof kitClient.observeComposition).toBe('function')
    expect(typeof kitClient.callOptionalMethod).toBe('function')
    expect(typeof kitClient.normalizeUnknownError).toBe('function')
    expect(typeof kitClient.renderTexToReact).toBe('function')
    expect(typeof kitClient.preloadTexRenderer).toBe('function')
    expect(typeof kitClient.useTexRendererReady).toBe('function')
    expect(typeof kitClient.TexMath).toBe('function')
    expect(typeof kitClient.MathInlineText).toBe('function')
  })

  it('shows the inner code block while a Mermaid fence streams', () => {
    const { container } = render(
      <kitClient.MermaidFenceLayer code="graph TD" streaming t={key => key}>
        <pre>graph TD</pre>
      </kitClient.MermaidFenceLayer>,
    )
    expect(container.querySelector('pre')?.textContent).toBe('graph TD')
  })
})
