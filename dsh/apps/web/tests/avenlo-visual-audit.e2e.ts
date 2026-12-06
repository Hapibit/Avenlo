/** Real Chromium visual, layout geometry, computed CSS contrast, and multi-viewport UI verification. */
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { openSettings, ZH_BROWSER_LOCALE } from './support.ts'

const PROVIDER = 'avenlo-visual-audit-provider'
const MODEL = 'avenlo-visual-audit-model'

function* emitToolCall(name: string, id: ToolCallId, args: object): Iterable<StreamChunk> {
  const parameters = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: parameters }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: parameters } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function* emitTextAnswer(text: string): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function latestUserText(messages: GenerateOptions['messages']): { readonly id: string; readonly text: string } {
  const user = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
  if (user?.id === undefined) throw new Error('Missing user chat message')
  const text = user.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
  return { id: user.id, text }
}

function findToolOutcome(messages: GenerateOptions['messages'], id: ToolCallId) {
  return messages.findLast(message => message.role === 'tool' && message.toolCallId === id)
}

class UiAuditFixtureModel extends LlmAdapter {
  readonly graphPath = '.avenlo/graphs/ui-audit.graph.json'

  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: MODEL }]
  }

  override async *stream({ messages }: GenerateOptions): AsyncIterable<StreamChunk> {
    const user = latestUserText(messages)
    const writeId = ToolCallId(`ui-audit-g-${user.id}`)
    if (findToolOutcome(messages, writeId) === undefined && user.text.includes('架构图')) {
      yield* emitToolCall('avenlo_graph_write', writeId, {
        path: this.graphPath,
        json: JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'Avenlo 运行时架构图',
          graphType: 'architecture',
          nodes: [
            { id: 'n1', label: 'Session 内核', x: 40, y: 120 },
            { id: 'n2', label: '图与观察编排', x: 420, y: 120 },
            { id: 'n3', label: '实时语音与桌宠', x: 230, y: 310 },
          ],
          edges: [
            { id: 'e1', source: 'n1', target: 'n2', label: '订阅状态' },
            { id: 'e2', source: 'n1', target: 'n3', label: '共享上下文' },
          ],
        }),
      })
      return
    }
    yield* emitTextAnswer('已生成架构图与学习辅助视图。')
  }
}

function parseRgb(cssColor: string): [number, number, number] | null {
  const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function luminance([r, g, b]: [number, number, number]): number {
  const srgb = [r, g, b].map((channel) => {
    const norm = channel / 255
    return norm <= 0.03928 ? norm / 12.92 : ((norm + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * srgb[0]! + 0.7152 * srgb[1]! + 0.0722 * srgb[2]!
}

function contrastRatio(fg: string, bg: string): number | null {
  const f = parseRgb(fg)
  const b = parseRgb(bg)
  if (!f || !b) return null
  const l1 = luminance(f)
  const l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

it('verifies desktop (Light/Dark 1440x900) & mobile (390x844) layout bounds, computed contrast, and zero console errors in Chromium', async () => {
  const shotDir = process.env.AVENLO_SHOT_DIR
  const harnessHome = mkdtempSync(join(tmpdir(), 'avenlo-visual-audit-home-'))
  onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
  const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'disabled' })
  onTestFinished(() => scaffold.close())

  const adapter = new UiAuditFixtureModel()
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
  await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })

  const browser = await chromium.launch({ headless: true })
  onTestFinished(() => browser.close())

  // 1. Mobile 390x844 Light (captured BEFORE switching host theme to dark)
  const mobileCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: ZH_BROWSER_LOCALE,
    colorScheme: 'light',
    timezoneId: 'Asia/Shanghai',
  })
  onTestFinished(() => mobileCtx.close())
  const mPage = await mobileCtx.newPage()
  const mobileTripwire = watchConsole(mPage)

  await mPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await mPage.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 20_000 })
  await mPage.waitForTimeout(500)

  const mobileCheck = await mPage.evaluate(() => {
    const composerCard = document.querySelector<HTMLElement>('[data-composer-card]')
    const petEl = document.querySelector<HTMLElement>('.avenlo-web-pet-root')
    const composerRect = composerCard?.getBoundingClientRect()
    const petRect = petEl?.getBoundingClientRect()
    const overlapsComposer = composerRect && petRect && petRect.width > 0 && petRect.height > 0
      ? !(
        petRect.right <= composerRect.left
        || petRect.left >= composerRect.right
        || petRect.bottom <= composerRect.top
        || petRect.top >= composerRect.bottom
      )
      : false
    const box = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })
    const railOverflowButtons = Array.from(document.querySelectorAll<HTMLElement>('aside button, aside a')).filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && (r.left < -0.5 || r.right > 390.5)
    }).map(el => ({ aria: el.getAttribute('aria-label'), rect: box(el.getBoundingClientRect()) }))
    return {
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      petInsideViewport: petRect ? petRect.left >= 0 && petRect.right <= 390 && petRect.top >= 0 && petRect.bottom <= 844 : true,
      overlapsComposer,
      railOverflowButtons,
      darkAttr: document.body.hasAttribute('data-ds-dark-theme'),
      petRect: petRect ? box(petRect) : null,
    }
  })
  if (shotDir) {
    await mPage.screenshot({ path: join(shotDir, 'shot-4-mobile-light.png') })
  }
  expect(mobileCheck.darkAttr, JSON.stringify(mobileCheck)).toBe(false)
  expect(mobileCheck.overflowX, JSON.stringify(mobileCheck)).toBeLessThanOrEqual(0)
  expect(mobileCheck.petInsideViewport, JSON.stringify(mobileCheck)).toBe(true)
  expect(mobileCheck.overlapsComposer, JSON.stringify(mobileCheck)).toBe(false)
  expect(mobileCheck.railOverflowButtons, JSON.stringify(mobileCheck)).toEqual([])

  // 1b. Mobile 390x844 Dark Settings modal, then restore Light before Desktop phase
  await openSettings(mPage, 'zh')
  const mDialog = mPage.getByRole('dialog', { name: '设置', exact: true })
  await mDialog.getByRole('button', { name: '深色', exact: true }).click()
  await expect.poll(() => mPage.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
  await mPage.waitForTimeout(200)
  const mobileNavCheck = await mPage.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const panelRect = dialog?.getBoundingClientRect()
    const navButtons = Array.from(dialog?.querySelectorAll('nav button') ?? []).map((button) => {
      const r = button.getBoundingClientRect()
      return { text: button.textContent?.trim() ?? '', left: r.left, right: r.right }
    })
    return {
      panelLeft: panelRect?.left ?? 0,
      panelRight: panelRect?.right ?? 0,
      allVisibleInPanel: panelRect
        ? navButtons.every(b => b.left >= panelRect.left - 1 && b.right <= panelRect.right + 1)
        : false,
      count: navButtons.length,
    }
  })
  expect(mobileNavCheck.count).toBeGreaterThanOrEqual(7)
  expect(mobileNavCheck.allVisibleInPanel, JSON.stringify(mobileNavCheck)).toBe(true)
  if (shotDir) {
    await mPage.screenshot({ path: join(shotDir, 'shot-5-mobile-dark-settings.png') })
  }
  await mDialog.getByRole('button', { name: '浅色', exact: true }).click()
  await expect.poll(() => mPage.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(false)
  await mDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await mDialog.waitFor({ state: 'hidden', timeout: 5_000 })

  // 2. Desktop 1440x900 Light + Graph workbench
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: ZH_BROWSER_LOCALE,
    colorScheme: 'light',
    timezoneId: 'Asia/Shanghai',
  })
  onTestFinished(() => desktopCtx.close())
  const page = await desktopCtx.newPage()
  const desktopTripwire = watchConsole(page)

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
  await composer.waitFor({ timeout: 20_000 })

  await composer.click()
  await page.keyboard.type('帮我画一个 Avenlo 运行时架构图', { delay: 10 })
  await Promise.all([scaffold.whenTurnSettled(), page.keyboard.press('Enter')])
  await page.getByText('已生成架构图与学习辅助视图。', { exact: true }).waitFor({ timeout: 15_000 })

  await page.locator('.react-flow').waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined)
  if (!(await page.locator('.react-flow').isVisible())) {
    const graphBtn = page.locator('main').getByRole('button', { name: /^(?:图谱|图|Graph)$/ }).first()
    if (await graphBtn.isVisible().catch(() => false)) {
      await graphBtn.click()
    }
  }
  await page.locator('.react-flow').waitFor({ state: 'visible', timeout: 15_000 })
  const gotIt = page.getByRole('button', { name: /^(?:知道了|Got it)$/ })
  if (await gotIt.isVisible().catch(() => false)) {
    await gotIt.click()
  }
  const firstNode = page.locator('.react-flow__node', { hasText: 'Session 内核' }).first()
  await firstNode.waitFor({ state: 'visible', timeout: 15_000 })
  await firstNode.click()
  await page.waitForTimeout(300)

  const desktopLightCheck = await page.evaluate(() => {
    const flow = document.querySelector('.react-flow')?.getBoundingClientRect()
    const toolbar = document.querySelector('[class*="selectionToolbar"], [class*="SelectionToolbar"]')?.getBoundingClientRect()
    const inspector = document.querySelector('aside[aria-label], [class*="inspector"]')?.getBoundingClientRect()
    const minimap = document.querySelector('.react-flow__minimap')?.getBoundingClientRect()
    const rectsOverlap = (a: DOMRect | undefined, b: DOMRect | undefined) => (
      a && b && a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0
        ? !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)
        : false
    )
    const nodes = Array.from(document.querySelectorAll('.react-flow__node')).map(n => n.getBoundingClientRect())
    let nodesOverlap = false
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        if (rectsOverlap(nodes[i], nodes[j])) nodesOverlap = true
      }
    }
    return {
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      panelWidth: flow ? Math.round(flow.width) : 0,
      toolbarOverlapsMinimap: rectsOverlap(toolbar, minimap),
      toolbarOverlapsInspector: rectsOverlap(toolbar, inspector),
      nodesOverlap,
      darkAttr: document.body.hasAttribute('data-ds-dark-theme'),
    }
  })
  expect(desktopLightCheck.overflowX).toBeLessThanOrEqual(0)
  expect(desktopLightCheck.panelWidth).toBeGreaterThan(250)
  expect(desktopLightCheck.toolbarOverlapsMinimap).toBe(false)
  expect(desktopLightCheck.toolbarOverlapsInspector, JSON.stringify(desktopLightCheck)).toBe(false)
  expect(desktopLightCheck.nodesOverlap, JSON.stringify(desktopLightCheck)).toBe(false)
  expect(desktopLightCheck.darkAttr).toBe(false)

  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'shot-1-desktop-light.png') })
  }

  // 3. Desktop 1440x900 Dark + Settings -> Voice Call + Pet + PracticeCapsule computed contrast
  await openSettings(page, 'zh')
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
  await settingsDialog.getByRole('button', { name: '深色', exact: true }).click()
  await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
  await settingsDialog.getByRole('button', { name: '语音通话', exact: true }).click()
  await page.waitForTimeout(450)

  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'shot-2-desktop-dark-settings.png') })
  }

  await settingsDialog.getByRole('button', { name: '桌宠', exact: true }).click()
  await page.waitForTimeout(300)
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'shot-2b-desktop-dark-pet-settings.png') })
  }

  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await settingsDialog.waitFor({ state: 'hidden', timeout: 5_000 })

  const practiceTrigger = page.locator('[data-avenlo-practice-capsule] summary').first()
  if (await practiceTrigger.isVisible().catch(() => false)) {
    await practiceTrigger.click()
    await expect.poll(() => practiceTrigger.getAttribute('aria-controls'), { timeout: 5_000 }).toBeTruthy()
    const panelId = await practiceTrigger.getAttribute('aria-controls')
    const practiceDialog = page.locator(`[id="${panelId!}"][role="dialog"]`)
    await practiceDialog.waitFor({ state: 'visible', timeout: 5_000 })
    const primaryColors = await practiceDialog.locator('button[class*="primary"]').first().evaluate((el) => {
      const s = getComputedStyle(el)
      return { color: s.color, backgroundColor: s.backgroundColor }
    })
    const ratio = contrastRatio(primaryColors.color, primaryColors.backgroundColor)
    expect(ratio, JSON.stringify(primaryColors)).not.toBeNull()
    expect(ratio!, JSON.stringify(primaryColors)).toBeGreaterThanOrEqual(4.5)
    await page.keyboard.press('Escape')
    await practiceDialog.waitFor({ state: 'hidden', timeout: 5_000 })
  }
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'shot-3-desktop-dark-workspace.png') })
  }

  expect(desktopTripwire.pageErrors).toEqual([])
  expect(mobileTripwire.pageErrors).toEqual([])
}, 120_000)
