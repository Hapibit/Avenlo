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
    const readId = ToolCallId(`ui-audit-r-${user.id}`)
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
    if (findToolOutcome(messages, readId) === undefined && user.text.includes('架构图')) {
      yield* emitToolCall('avenlo_graph_read', readId, { path: this.graphPath })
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
  const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'raglite' })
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
    const leadingToggle = document.querySelector<HTMLElement>('[data-shell-leading] button')
    const leadingRect = leadingToggle?.getBoundingClientRect()
    return {
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      mobileRailHidden: document.querySelector('[data-mobile-rail-hidden]') !== null,
      leadingToggleVisible: Boolean(leadingRect && leadingRect.width >= 36 && leadingRect.height >= 36),
      composerWidth: composerRect ? Math.round(composerRect.width) : 0,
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
  expect(mobileCheck.mobileRailHidden, JSON.stringify(mobileCheck)).toBe(true)
  expect(mobileCheck.leadingToggleVisible, JSON.stringify(mobileCheck)).toBe(true)
  expect(mobileCheck.composerWidth, JSON.stringify(mobileCheck)).toBeGreaterThanOrEqual(340)
  expect(mobileCheck.petInsideViewport, JSON.stringify(mobileCheck)).toBe(true)
  expect(mobileCheck.overlapsComposer, JSON.stringify(mobileCheck)).toBe(false)
  expect(mobileCheck.railOverflowButtons, JSON.stringify(mobileCheck)).toEqual([])

  // 1b. Mobile 390x844 Dark Settings modal, then restore Light before Desktop phase
  await openSettings(mPage, 'zh')
  const mDialog = mPage.getByRole('dialog', { name: '设置', exact: true })
  await mDialog.waitFor({ state: 'visible', timeout: 5_000 })
  await mPage.waitForTimeout(280)
  await mDialog.getByRole('button', { name: '深色', exact: true }).click()
  await expect.poll(() => mPage.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
  await mDialog.evaluate((dialog) => {
    dialog.querySelector<HTMLElement>('[class*="options"]')?.scrollTo(0, 0)
  })
  await mPage.waitForTimeout(150)
  const mobileNavCheck = await mDialog.evaluate((dialog) => {
    const panelRect = dialog.getBoundingClientRect()
    const navButtons = Array.from(dialog.querySelectorAll('nav button')).map((button) => {
      const r = button.getBoundingClientRect()
      return {
        text: button.textContent?.trim() ?? '',
        left: r.left,
        right: r.right,
        top: Math.round(r.top),
        active: button.getAttribute('aria-current') === 'page' || button.className.includes('active'),
      }
    })
    const uniqueRows = new Set(navButtons.map(b => b.top)).size
    const activeButton = navButtons.find(b => b.active) ?? navButtons[0]
    return {
      panelLeft: panelRect.left,
      panelRight: panelRect.right,
      uniqueRows,
      activeVisibleInPanel: Boolean(activeButton && activeButton.left >= panelRect.left - 1 && activeButton.right <= panelRect.right + 1),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      count: navButtons.length,
    }
  })
  expect(mobileNavCheck.count).toBeGreaterThanOrEqual(7)
  expect(mobileNavCheck.uniqueRows, JSON.stringify(mobileNavCheck)).toBe(1)
  expect(mobileNavCheck.activeVisibleInPanel, JSON.stringify(mobileNavCheck)).toBe(true)
  expect(mobileNavCheck.overflowX, JSON.stringify(mobileNavCheck)).toBeLessThanOrEqual(0)
  if (shotDir) {
    await mPage.screenshot({ path: join(shotDir, 'shot-5-mobile-dark-settings.png') })
  }
  await mDialog.getByRole('button', { name: '浅色', exact: true }).click()
  await expect.poll(() => mPage.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(false)
  await mDialog.getByRole('button', { name: '关闭设置', exact: true }).click()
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
  await page.locator('[data-chat-following-tail]').getByText('已生成架构图与学习辅助视图。', { exact: true }).waitFor({ timeout: 15_000 })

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
  await page.mouse.move(10, 10)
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

  await settingsDialog.getByRole('button', { name: '关闭设置', exact: true }).click()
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

it('verifies refactored Plugin Center (Installed/Built-in/MCP), Companion, Memory, and Knowledge Settings in Chromium', async () => {
  const shotDir = process.env.AVENLO_SHOT_DIR
  const harnessHome = mkdtempSync(join(tmpdir(), 'avenlo-plugin-visual-home-'))
  onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
  const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'raglite' })
  onTestFinished(() => scaffold.close())

  const browser = await chromium.launch({ headless: true })
  onTestFinished(() => browser.close())

  const measureOverflow = (p: import('playwright').Page) =>
    p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)

  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: ZH_BROWSER_LOCALE,
    colorScheme: 'light',
    timezoneId: 'Asia/Shanghai',
  })
  onTestFinished(() => ctx.close())
  const page = await ctx.newPage()
  const tripwire = watchConsole(page)

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(350)

  // 1. Unified Plugins Center — Installed (Light)
  await page.getByRole('button', { name: '插件', exact: true }).first().click()
  await page.getByRole('tab', { name: '已安装', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForTimeout(500)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-1-center-installed-light.png') })

  // 2. Unified Plugins Center — MCP Servers (Light)
  const mcpTab = page.getByRole('tab', { name: /MCP/ }).first()
  await mcpTab.waitFor({ state: 'visible', timeout: 8_000 })
  await mcpTab.click()
  await page.waitForTimeout(450)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-3-center-mcp-light.png') })

  // 3. Companion Panel (Light)
  const companionBtn = page.getByRole('button', { name: '搭子', exact: true }).first()
  await companionBtn.waitFor({ state: 'visible', timeout: 8_000 })
  await companionBtn.click()
  await page.waitForTimeout(550)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-4-companion-light.png') })

  // 4. Settings -> Knowledge (Light) + assert no duplicate Built-in Plugins / MCP Settings tabs
  await openSettings(page, 'zh')
  const dlg = page.getByRole('dialog', { name: '设置', exact: true })
  await dlg.waitFor({ state: 'visible', timeout: 8_000 })
  const navLabels = (await dlg.locator('nav button').allTextContents()).map(s => s.trim())
  expect(navLabels).not.toContain('内置插件')
  expect(navLabels).not.toContain('MCP 工具服务')

  const knowledgeBtn = dlg.getByRole('button', { name: '知识库', exact: true })
  if (await knowledgeBtn.isVisible().catch(() => false)) {
    await knowledgeBtn.click()
    await page.waitForTimeout(450)
    expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-6-settings-knowledge-light.png') })
  }

  // 5. Switch to Dark -> Memory Settings (Dark)
  await dlg.getByRole('button', { name: '通用设置', exact: true }).click()
  await page.waitForTimeout(150)
  await dlg.getByRole('button', { name: '深色', exact: true }).click()
  await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
  const memSettingsBtn = dlg.getByRole('button', { name: '长期记忆检索', exact: true })
  await memSettingsBtn.waitFor({ state: 'visible', timeout: 8_000 })
  await memSettingsBtn.click()
  await page.waitForTimeout(450)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-7-settings-memory-dark.png') })
  const obsSettingsBtn = dlg.getByRole('button', { name: '电脑控制', exact: true })
  if (await obsSettingsBtn.isVisible().catch(() => false)) {
    await obsSettingsBtn.click()
    await page.waitForTimeout(450)
    expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-9-settings-observation-dark.png') })
  }
  await dlg.getByRole('button', { name: '关闭设置', exact: true }).click()
  await dlg.waitFor({ state: 'hidden', timeout: 5_000 })

  // 6. Unified Plugins Center — Built-in Inventory (Dark)
  await page.getByRole('button', { name: '插件', exact: true }).first().click()
  await page.waitForTimeout(350)
  const builtinTab = page.getByRole('tab', { name: /内置/ }).first()
  await builtinTab.waitFor({ state: 'visible', timeout: 8_000 })
  await builtinTab.click()
  await page.waitForTimeout(550)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-2-center-builtin-dark.png') })

  // 7. Memory Main Tab inside Companion/Memory Panel (Dark — actually switch to Memory tab!)
  await page.getByRole('button', { name: '搭子', exact: true }).first().click()
  await page.waitForTimeout(450)
  const memorySubTab = page.locator('main').getByRole('tab', { name: /记忆/ }).first()
  const memorySubBtn = page.locator('main').getByRole('button', { name: /^记忆/ }).first()
  if (await memorySubTab.isVisible().catch(() => false)) {
    await memorySubTab.click()
  } else if (await memorySubBtn.isVisible().catch(() => false)) {
    await memorySubBtn.click()
  }
  await page.waitForTimeout(550)
  expect(await measureOverflow(page)).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'plugin-5-memory-dark.png') })

  // 8. Mobile 390x844 Dark — Unified Plugins Center
  const mCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: ZH_BROWSER_LOCALE,
    colorScheme: 'dark',
    timezoneId: 'Asia/Shanghai',
  })
  onTestFinished(() => mCtx.close())
  const mPage = await mCtx.newPage()
  const mTripwire = watchConsole(mPage)
  await mPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await mPage.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 20_000 })
  await mPage.waitForTimeout(300)
  const leadingToggle = mPage.locator('[data-shell-leading] button').first()
  if (await leadingToggle.isVisible().catch(() => false)) {
    await leadingToggle.click()
    await mPage.waitForTimeout(300)
    const pluginsBtn = mPage.getByRole('button', { name: '插件', exact: true }).first()
    if (await pluginsBtn.isVisible().catch(() => false)) {
      await pluginsBtn.click()
      await mPage.waitForTimeout(550)
      expect(await measureOverflow(mPage)).toBeLessThanOrEqual(0)
      if (shotDir) await mPage.screenshot({ path: join(shotDir, 'plugin-8-mobile-plugins-dark.png') })
    }
  }

  expect(tripwire.pageErrors).toEqual([])
  expect(mTripwire.pageErrors).toEqual([])
}, 120_000)

it('verifies all Companion (搭子) tabs and sub-panes in Chromium with zero overflow and zero errors', async () => {
  const shotDir = process.env.AVENLO_COMPANION_SHOT_DIR
  const harnessHome = mkdtempSync(join(tmpdir(), 'avenlo-companion-audit-home-'))
  onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
  const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'disabled' })
  onTestFinished(() => scaffold.close())

  const browser = await chromium.launch({ headless: true })
  onTestFinished(() => browser.close())

  const measure = (p: import('playwright').Page) =>
    p.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      tabs: Array.from(document.querySelectorAll<HTMLElement>('main [role="tab"]')).map(el => ({
        id: el.id,
        text: el.textContent?.trim() ?? '',
        selected: el.getAttribute('aria-selected'),
      })),
    }))

  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: ZH_BROWSER_LOCALE,
    colorScheme: 'light',
    timezoneId: 'Asia/Shanghai',
  })
  onTestFinished(() => ctx.close())
  const page = await ctx.newPage()
  const tripwire = watchConsole(page)

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(350)

  await page.getByRole('button', { name: '搭子', exact: true }).first().click()
  await page.locator('main [role="tab"][id$="-companion"]').waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForTimeout(550)

  // 1. Companion tab top (Light)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-1-companion-top-light.png') })

  // 2. Companion tab scrolled down to lower settings / sliders / nicknames / promises (Light)
  await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('[class*="pageHost"], [class*="pageBody"], main, main *'))
    const scroller = candidates.find(el => el.scrollHeight > el.clientHeight + 80 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
    if (scroller) scroller.scrollTop = Math.min(760, scroller.scrollHeight - scroller.clientHeight)
  })
  await page.waitForTimeout(250)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-2-companion-lower-light.png') })
  await page.evaluate(() => {
    for (const el of document.querySelectorAll<HTMLElement>('[class*="pageHost"], [class*="pageBody"], main, main *')) {
      if (el.scrollTop > 0) el.scrollTop = 0
    }
  })

  // 3. Memory tab (Light)
  await page.locator('main [role="tab"][id$="-current"]').click()
  await page.waitForTimeout(500)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-3-memory-light.png') })

  // 4. History & Evolution tab (Light)
  await page.locator('main [role="tab"][id$="-history"]').click()
  await page.waitForTimeout(500)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-4-history-light.png') })

  // 5. Lifestyle -> Body sub-tab (Light)
  const lifestyleTab = page.locator('main [role="tab"][id$="-lifestyle"]')
  if (await lifestyleTab.isVisible().catch(() => false)) {
    await lifestyleTab.click()
    await page.locator('main [role="tab"][id$="-body"]').waitFor({ state: 'visible', timeout: 8_000 })
    await page.waitForTimeout(600)
    expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-5-lifestyle-body-light.png') })

    // 6. Lifestyle -> Diary/Life sub-tab (Light)
    await page.locator('main [role="tab"][id$="-life"]').click()
    await page.waitForTimeout(550)
    expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-6-lifestyle-diary-light.png') })
  }

  // Switch host theme to Dark for remaining tabs
  await openSettings(page, 'zh')
  const dlg = page.getByRole('dialog', { name: '设置', exact: true })
  await dlg.waitFor({ state: 'visible', timeout: 8_000 })
  await dlg.getByRole('button', { name: '深色', exact: true }).click()
  await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
  await dlg.getByRole('button', { name: '关闭设置', exact: true }).click()
  await dlg.waitFor({ state: 'hidden', timeout: 5_000 })

  // 6b. Lifestyle -> Body sub-tab (Dark) + 7. Schedule/Routine sub-tab (Dark)
  if (await lifestyleTab.isVisible().catch(() => false)) {
    await page.locator('main [role="tab"][id$="-body"]').click()
    await page.waitForTimeout(550)
    expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-5b-lifestyle-body-dark.png') })

    await page.locator('main [role="tab"][id$="-schedule"]').click()
    await page.waitForTimeout(550)
    expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-7-lifestyle-schedule-dark.png') })
  }

  // 8. Personal Todos tab (Dark)
  const todoTab = page.locator('main [role="tab"][id$="-todo"]')
  if (await todoTab.isVisible().catch(() => false)) {
    await todoTab.click()
    await page.waitForTimeout(500)
    expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-8-todo-dark.png') })
  }

  // 9. Companion tab (Dark)
  await page.locator('main [role="tab"][id$="-companion"]').click()
  await page.waitForTimeout(550)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-9-companion-dark.png') })

  // 10. Memory tab (Dark)
  await page.locator('main [role="tab"][id$="-current"]').click()
  await page.waitForTimeout(500)
  expect((await measure(page)).overflowX).toBeLessThanOrEqual(0)
  if (shotDir) await page.screenshot({ path: join(shotDir, 'dazi-10-memory-dark.png') })

  expect(tripwire.pageErrors).toEqual([])
}, 120_000)
