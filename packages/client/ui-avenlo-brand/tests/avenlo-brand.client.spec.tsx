// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { cleanup, render } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { afterEach, describe, expect, it } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import * as brandPlugin from '../src/client/index.ts'
import { AVENLO_BRAND_MARK_PATH, AvenloBrandMark, AvenloBrandName } from '../src/client/Brand.tsx'

afterEach(() => {
  cleanup()
})

const SIDEBAR_BRAND_HOLES = [
  'sidebar.brand.mark',
  'sidebar.brand.name',
] as const

const HERO_BRAND_HOLES = [
  'conversation.hero.brand.mark',
  'conversation.hero.headline',
] as const

async function bench(declare = true) {
  const ctx = new Context()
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
  return { ctx, slots, declareHoles, disposeHoles }
}

describe('@deepseek-ai/dsh-client-ui-avenlo-brand', () => {
  it('keeps the host Loader entry inert and restricts client runtime exports to apply and inject', () => {
    expect(() => { hostApply() }).not.toThrow()
    expect(Object.keys(brandPlugin).sort()).toEqual(['apply', 'inject'])
    expect(brandPlugin.inject).toEqual(['slots'])
  })

  it('fills sidebar brand slots before or after declaration, leaves the conversation hero fallback untouched, and cleans up on teardown', async () => {
    const before = await bench()
    const fiber = before.ctx.plugin(brandPlugin)
    await fiber.await()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(1)
    for (const hole of HERO_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    expect(before.slots.entries('conversation.hero.frame')).toHaveLength(0)

    before.disposeHoles?.()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    for (const hole of HERO_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)

    before.declareHoles()
    await Promise.resolve()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(1)
    for (const hole of HERO_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)

    await fiber.dispose()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    for (const hole of HERO_BRAND_HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    await before.ctx.fiber.dispose()

    const after = await bench(false)
    const lateFiber = after.ctx.plugin(brandPlugin)
    await lateFiber.await()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    for (const hole of HERO_BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    after.declareHoles()
    await Promise.resolve()
    for (const hole of SIDEBAR_BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(1)
    for (const hole of HERO_BRAND_HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    await lateFiber.dispose()
    await after.ctx.fiber.dispose()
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
