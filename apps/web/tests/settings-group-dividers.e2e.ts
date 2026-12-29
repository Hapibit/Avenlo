/** Real external settings plugins contribute flat General rows that own their separators across themes. */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { openSettings, saveFailureShot } from './support.ts'

const FIXTURES = fileURLToPath(new URL('./fixtures/plugins/', import.meta.url))
const CASES = [
  // Direct flat rows with a trailing null registration: the generated row keeps its own trailing line.
  { fixture: 'legacy', outlet: 'settings.general.item', registrations: 5, emptyRegistrations: 2, trailingEmpty: true, ownGroup: false },
  // Direct flat rows without a trailing null: the General section strips the last row's own trailing line.
  { fixture: 'grouped', outlet: 'settings.general.item', registrations: 4, emptyRegistrations: 1, trailingEmpty: false, ownGroup: false },
  // One flat item that declares and renders its own child list; the section never reaches inside it.
  { fixture: 'custom', outlet: 'settings.general.repro.items', registrations: 5, emptyRegistrations: 2, trailingEmpty: true, ownGroup: true },
] as const

async function setTheme(page: Page, colorScheme: 'dark' | 'light') {
  await page.emulateMedia({ colorScheme })
  await expect.poll(() => page.locator('body').evaluate(element => element.hasAttribute('data-ds-dark-theme')))
    .toBe(colorScheme === 'dark')
}

async function borders(row: Locator) {
  return row.evaluate((element) => {
    const style = getComputedStyle(element)
    return { top: style.borderTopWidth, bottom: style.borderBottomWidth }
  })
}

function lastPluginItems(outlet: Locator, count: number): Locator {
  return outlet.locator(`:scope > [data-slot-item]:nth-last-child(-n+${count})`)
}

function emptyWrapperCount(items: Locator): Promise<number> {
  return items.evaluateAll(nodes => nodes.filter(node => node.childElementCount === 0).length)
}

for (const { fixture, outlet: outletKey, registrations, emptyRegistrations, trailingEmpty, ownGroup } of CASES) {
  it(`keeps flat General rows from ${fixture} across themes, null output, and Loader removal`, async () => {
    const scaffold = await launchWebScaffold({
      extraInstallAnchors: [join(FIXTURES, `fixture-settings-slots-${fixture}`, 'package.json')],
    })
    onTestFinished(() => scaffold.close())
    const entryId = await scaffold.ctx.loader.create({ name: `@fixture/settings-slots-${fixture}` })
    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: 'en-US' })
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, `web-e2e-settings-dividers-${fixture}`))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'General', exact: true }).click()
    // General is one flat column of settings.general.item contributions: no built-in group
    // headings or cards, and only a plugin-owned group renders a heading of its own.
    const flat = settings.locator('[data-slot="settings.general.item"]')
    await flat.waitFor()
    expect(await flat.count()).toBe(1)
    expect(await flat.locator('h2, h3').count()).toBe(ownGroup ? 1 : 0)
    const outlet = ownGroup ? flat.locator(`[data-slot="${outletKey}"]`) : flat
    if (ownGroup) {
      await outlet.waitFor()
      expect(await outlet.count()).toBe(1)
      await settings.getByRole('heading', { name: 'Plugin divider experiment', exact: true }).waitFor()
    }
    const row = (id: string) => outlet.locator(`[data-slot-repro-row="${id}"]`)
    await row('bordered').waitFor()
    const flatBefore = await flat.locator(':scope > [data-slot-item]').count()
    // The plugin's registrations are the tail of the flat list (the nested list contains only them).
    const pluginItems = ownGroup
      ? outlet.locator(':scope > [data-slot-item]')
      : lastPluginItems(outlet, registrations)
    expect(await pluginItems.count()).toBe(registrations)
    expect(await emptyWrapperCount(pluginItems)).toBe(emptyRegistrations)
    expect(await outlet.locator('[data-slot-repro-row]').evaluateAll(elements => elements.map(element => element.getAttribute('data-slot-repro-row'))))
      .toEqual(['single', 'pairA', 'pairB', 'bordered'])
    expect(await row('pairA').locator('..').evaluate(element => [...element.children].map(child => child.getAttribute('data-slot-repro-row'))))
      .toEqual(['pairA', 'pairB'])

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      // Chromium can quantize the fixture's declared 0.5px line to one CSS pixel.
      const hairline = (await borders(row('pairB'))).top
      expect(['0.5px', '1px']).toContain(hairline)
      expect(await borders(row('single'))).toEqual({ top: '0px', bottom: '0px' })
      expect(await borders(row('pairA'))).toEqual({ top: '0px', bottom: '0px' })
      expect(await borders(row('pairB'))).toEqual({ top: hairline, bottom: '0px' })
      // The row owns its trailing line unless the General section's last-child rule reaches it.
      expect(await borders(row('bordered'))).toEqual({ top: '0px', bottom: trailingEmpty ? hairline : '0px' })
    }

    await row('bordered').getByRole('checkbox').click()
    await row('bordered').waitFor({ state: 'detached' })
    expect(await emptyWrapperCount(pluginItems)).toBe(emptyRegistrations + 1)
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme)
      const hairline = (await borders(row('pairB'))).top
      expect(['0.5px', '1px']).toContain(hairline)
      expect(await borders(row('single'))).toEqual({ top: '0px', bottom: '0px' })
      expect(await borders(row('pairA'))).toEqual({ top: '0px', bottom: '0px' })
      expect(await borders(row('pairB'))).toEqual({ top: hairline, bottom: '0px' })
    }

    scaffold.ctx.loader.remove(entryId)
    await expect.poll(() => settings.locator('[data-slot-repro-row]').count()).toBe(0)
    if (ownGroup) {
      await expect.poll(() => settings.getByRole('heading', { name: 'Plugin divider experiment', exact: true }).count()).toBe(0)
      await expect.poll(() => outlet.count()).toBe(0)
      expect(await flat.count()).toBe(1)
      expect(await flat.locator(':scope > [data-slot-item]').count()).toBe(flatBefore - 1)
    } else {
      expect(await flat.count()).toBe(1)
      expect(await flat.locator(':scope > [data-slot-item]').count()).toBe(flatBefore - registrations)
    }
    expect(tripwire.pageErrors).toEqual([])
  })
}
