// Keyless assembled-browser coverage for the pre-0.4 conversation surface:
// the 0.4 Agent teamwork browser UI stays unmounted while the Host team
// service and its tools remain available.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { FiberState } from '@deepseek-ai/cordis'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

describe('web e2e: agent teamwork UI stays off in the pre-0.4 surface', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps the team header action, model-menu teamwork switch, and shared-tasks panel unmounted', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agent-team-disabled'))
    // The Host service and tools stay loaded; only the 0.4 browser plugin is disabled.
    const entryState = (id: string) => [...scaffold.ctx.loader.entries()]
      .find(entry => entry.options.id === id)?.fiber?.state
    expect(entryState('agent-team')).toBe(FiberState.ACTIVE)
    expect(entryState('tool-agent-team')).toBe(FiberState.ACTIVE)
    expect(entryState('ui-agent-team')).not.toBe(FiberState.ACTIVE)
    // No Team action in the conversation header and no shared-tasks panel section.
    expect(await page.locator('[data-team-action]').count()).toBe(0)
    expect(await page.locator('[data-team-panel]').count()).toBe(0)
    expect(await page.locator('[data-team-command]').count()).toBe(0)
    expect(await page.locator('[data-team-task-details]').count()).toBe(0)
    expect(await page.locator('[data-session-panel-section="shared-tasks"]').count()).toBe(0)
    expect(await page.getByRole('button', { name: /Agent teamwork/ }).count()).toBe(0)

    // The model menu has no Agent teamwork entry, pane, or switch.
    const trigger = page.getByRole('button', { name: /^Select model/ })
    await trigger.click()
    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = page.locator('[data-model-menu]')
    await menu.waitFor()
    expect(await menu.getByRole('menuitem', { name: /Agent teamwork/ }).count()).toBe(0)
    expect(await menu.getByRole('switch').count()).toBe(0)
    expect(await menu.getByRole('button', { name: 'About agent teamwork', exact: true }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
