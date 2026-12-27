// @vitest-environment jsdom
/** Behavior tests for ui-avenlo-kit entry points and exported primitives. */
import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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
  it('keeps host and client apply hooks inert and re-exports the kit surface', () => {
    expect(() => { hostApply() }).not.toThrow()
    expect(() => { kitClient.apply() }).not.toThrow()
    expect(typeof kitClient.MermaidBlock).toBe('function')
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
})
