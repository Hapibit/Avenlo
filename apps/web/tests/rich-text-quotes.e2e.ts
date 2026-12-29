/** Keyless real-Web coverage: the pre-0.4 message surface has no selection quote action or quote rendering. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { FiberState } from '@deepseek-ai/cordis'
import type { ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const REPLY = 'Quote received.'
const SCRIPT: ReplayEntry[] = [{
  kind: 'chunks',
  chunks: [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: REPLY },
    { type: 'block-end', index: 0, block: { type: 'text', text: REPLY } },
    { type: 'finish', reason: { kind: 'stop' } },
  ],
}]

describe('web e2e: rich-text quotes stay off in the pre-0.4 surface', () => {
  let directory: string | undefined
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-rich-text-quotes-'))
    const replayOverride = join(directory, 'replay.override.json')
    await writeFile(replayOverride, JSON.stringify(SCRIPT))
    scaffold = await launchWebScaffold({
      replayFixture: join(directory, 'override-only.jsonl'),
      replayOverride,
    })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
    if (failures.length > 0) throw new AggregateError(failures, 'rich-text quotes cleanup failed')
  })

  it('keeps text selection and message rendering free of the 0.4 quote action and quote node', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-rich-text-quotes'))
    // The message-quotes browser plugin is disabled; the Host entry itself may stay loaded.
    const entry = [...scaffold!.ctx.loader.entries()].find(candidate => candidate.options.id === 'message-quotes')
    expect(entry?.fiber?.state).not.toBe(FiberState.ACTIVE)
    const input = page.locator('[data-composer-input]').first()
    await input.fill('Quote selection probe.')
    await input.press('Enter')
    await page.getByText(REPLY, { exact: true }).waitFor({ timeout: 15_000 })

    const selected = await page.getByText(REPLY, { exact: true }).first().evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      return selection?.toString() ?? ''
    })
    expect(selected).toContain(REPLY)
    // A disabled selection plugin adds neither the floating action bar nor a quote action.
    expect(await page.locator('[data-selection-action-bar]').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Quote text', exact: true }).count()).toBe(0)
    expect(await page.locator('[data-quote-preview]').count()).toBe(0)
    expect(await page.locator('[data-quote-popover]').count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
