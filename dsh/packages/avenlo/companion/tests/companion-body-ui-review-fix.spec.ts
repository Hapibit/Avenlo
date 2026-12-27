import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { projectBodyForModel } from '../src/context.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { renderCompanionBodyOutput } from '../src/tool-render.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function openTempStore(): Promise<CompanionStore> {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-body-render-fix-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-body-render-fix-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  return CompanionStore.open(join(root, 'avenlo-core.sqlite'))
}

describe('F-08b: renderCompanionBodyOutput physical 0..1 ratio scaling', () => {
  it('scales 0..1 hunger, thirst, sleepiness, and glucose into 0..100 percentages', () => {
    const raw = JSON.stringify({
      simulated: true,
      enabled: true,
      day: '2026-12-28',
      capturedAt: '2026-12-28T02:00:00.000Z',
      moodLabel: '平静',
      physical: {
        hunger: 0.25,
        thirst: 0.2,
        sleepiness: 0.15,
        glucose: 0.65,
        coreTemp: 36.6,
        sleeping: false,
        sleepMode: '',
      },
    })

    const rendered = renderCompanionBodyOutput({ action: 'get' }, raw)
    expect(rendered).toContain('physical: hunger=25%, thirst=20%, sleepiness=15%, glucose=65%, temp=36.6°C')
  })

  it('handles boundary 0..1 ratios accurately without collapsing small values', () => {
    const raw = JSON.stringify({
      simulated: true,
      enabled: true,
      day: '2026-12-28',
      capturedAt: '2026-12-28T02:00:00.000Z',
      physical: {
        hunger: 0,
        thirst: 1,
        sleepiness: 0.005,
        glucose: 0.784,
        coreTemp: 36.75,
        sleeping: true,
        sleepMode: 'night',
      },
    })

    const rendered = renderCompanionBodyOutput({ action: 'get' }, raw)
    expect(rendered).toContain('physical: hunger=0%, thirst=100%, sleepiness=0.5%, glucose=78.4%, temp=36.75°C, sleeping(night)')
  })

  it('matches live CompanionStore bodyOverview physical ratios scaled to percent', async () => {
    const store = await openTempStore()
    const day = '2026-12-28'
    const overview = store.bodyOverview('2026-12', day)
    const expectedHunger = Math.round(overview.physical.hunger * 1000) / 10
    const expectedThirst = Math.round(overview.physical.thirst * 1000) / 10
    const expectedSleepiness = Math.round(overview.physical.sleepiness * 1000) / 10
    const expectedGlucose = Math.round(overview.physical.glucose * 1000) / 10

    const raw = JSON.stringify(projectBodyForModel(overview, '2026-12-28T02:00:00.000Z'))
    const rendered = renderCompanionBodyOutput({ action: 'get' }, raw)

    expect(rendered).toContain(`hunger=${expectedHunger}%`)
    expect(rendered).toContain(`thirst=${expectedThirst}%`)
    expect(rendered).toContain(`sleepiness=${expectedSleepiness}%`)
    expect(rendered).toContain(`glucose=${expectedGlucose}%`)
  })
})
