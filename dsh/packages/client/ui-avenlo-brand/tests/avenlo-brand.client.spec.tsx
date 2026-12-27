// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { cleanup, render } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { afterEach, describe, expect, it } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import * as brandPlugin from '../src/client/index.ts'
import { AVENLO_BRAND_MARK_PATH, AvenloBrandMark, AvenloBrandName, AvenloHeroHeadline } from '../src/client/Brand.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const BRAND_HOLES = [
  'sidebar.brand.mark',
  'sidebar.brand.name',
  'conversation.hero.brand.mark',
  'conversation.hero.headline',
] as const

async function bench(declare = true) {
  const ctx = new Context()
  const registered = new Map<string, Record<string, Record<string, string>>>()
  ctx.provide('locale', {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>) {
      registered.set(namespace, dictionaries)
      return () => { registered.delete(namespace) }
    },
  })
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const declareHoles = () => slots.register({
    name: 'root',
    children: {
      'sidebar.brand.mark': { kind: 'single', scope: 'root' },
      'sidebar.brand.name': { kind: 'single', scope: 'root' },
      'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
      'conversation.hero.headline': { kind: 'hoc', scope: 'root', inline: true },
      'conversation.hero.frame': { kind: 'hoc', scope: 'root' },
    },
  } as never, () => null)
  const disposeHoles = declare ? declareHoles() : undefined
  return { ctx, slots, registered, declareHoles, disposeHoles }
}

describe('@deepseek-ai/dsh-client-ui-avenlo-brand', () => {
  it('keeps the host Loader entry inert and restricts client runtime exports to apply and inject', () => {
    expect(() => { hostApply() }).not.toThrow()
    expect(Object.keys(brandPlugin).sort()).toEqual(['apply', 'inject'])
    expect(brandPlugin.inject).toEqual(['slots', 'locale'])
  })

  it('fills sidebar and conversation hero brand slots before or after declaration and cleans up on teardown', async () => {
    const before = await bench()
    const fiber = before.ctx.plugin(brandPlugin)
    await fiber.await()
    expect(before.registered.get('avenlo.brand')).toEqual({ zh, en })
    for (const hole of BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(1)
    expect(before.slots.entries('conversation.hero.frame')).toHaveLength(0)

    before.disposeHoles?.()
    for (const hole of BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)

    before.declareHoles()
    await Promise.resolve()
    for (const hole of BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(1)

    await fiber.dispose()
    expect(before.registered.has('avenlo.brand')).toBe(false)
    for (const hole of BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    await before.ctx.fiber.dispose()

    const after = await bench(false)
    const lateFiber = after.ctx.plugin(brandPlugin)
    await lateFiber.await()
    for (const hole of BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    after.declareHoles()
    await Promise.resolve()
    for (const hole of BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(1)
    await lateFiber.dispose()
    await after.ctx.fiber.dispose()
  })

  it('renders localized Avenlo hero headline copy in zh and en', () => {
    const lookup = (dict: Record<string, string>): Parameters<typeof AvenloHeroHeadline>[0]['t'] =>
      key => dict[key] ?? key

    const zhView = render(<AvenloHeroHeadline t={lookup(zh)} />)
    expect(zhView.container.textContent).toBe('一起想，一起做')
    zhView.unmount()

    const enView = render(<AvenloHeroHeadline t={lookup(en)} />)
    expect(enView.container.textContent).toBe('Think together, build together')
    enView.unmount()
  })

  it('renders self-drawn Avenlo mark and wordmark SVGs at requested sizes', () => {
    const mark = render(<AvenloBrandMark size={34} />)
    const markSvg = mark.container.querySelector('svg')
    expect(markSvg?.getAttribute('width')).toBe('34')
    expect(markSvg?.getAttribute('viewBox')).toBe('0 0 23.16 17.04')
    expect(markSvg?.querySelector('path')?.getAttribute('d')).toBe(AVENLO_BRAND_MARK_PATH)

    mark.rerender(<AvenloBrandMark size={24} />)
    expect(mark.container.querySelector('svg')?.getAttribute('width')).toBe('24')
    mark.unmount()

    const name = render(<AvenloBrandName />)
    const nameSvg = name.container.querySelector('svg')
    expect(nameSvg?.getAttribute('viewBox')).toBe('30 0 106 24')
    expect(nameSvg?.querySelectorAll('path')).toHaveLength(6)
  })
})
