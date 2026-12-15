import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  launchElectronSyntheticRange,
  launchWin32SyntheticRange,
  loadCuaDriverFromWorkspace,
  runInMemoryWindowsMediaOcr,
} from './fixtures/synthetic-gui-range/launcher.ts'

const execFileAsync = promisify(execFile)
const isWindows = process.platform === 'win32'

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

async function runPowerShellUiaProbe(hwndDecimal: string): Promise<{
  readonly elapsedMs: number
  readonly count: number
  readonly labels: readonly string[]
}> {
  const script = [
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
    `$hwnd = [IntPtr][Int64]${JSON.stringify(hwndDecimal)}`,
    '$sw = [System.Diagnostics.Stopwatch]::StartNew()',
    '$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)',
    '$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)',
    '$sw.Stop()',
    '$names = New-Object System.Collections.Generic.List[string]',
    'for ($i = 0; $i -lt $all.Count; $i++) {',
    '  $n = $all[$i].Current.Name',
    '  if (-not [string]::IsNullOrWhiteSpace($n)) { $names.Add($n) }',
    '}',
    '@{ elapsedMs = [Math]::Round($sw.Elapsed.TotalMilliseconds, 2); count = $all.Count; labels = $names } | ConvertTo-Json -Compress',
  ].join('; ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    timeout: 20_000,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  return JSON.parse(stdout.trim()) as { readonly elapsedMs: number; readonly count: number; readonly labels: readonly string[] }
}

function firstPngBytes(
  images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>,
): Uint8Array | undefined {
  const first = images[0]
  if (first === undefined || first.dataBase64.length === 0) return undefined
  return Buffer.from(first.dataBase64, 'base64')
}

describe.skipIf(!isWindows)('Synthetic Windows GUI Range & @trycua/cua-driver benchmark suite', () => {
  it('verifies Win32 synthetic range deep UIA tree, dynamic title survival, background click, Chinese IME input, password redaction, modal, and OCR boundary', async () => {
    const cuaMod = await loadCuaDriverFromWorkspace()
    const driver = cuaMod.CuaDriver.create(undefined)
    const range = await launchWin32SyntheticRange(20_000)

    try {
      expect(driver.isAvailable()).toBe(true)
      const primaryId = BigInt(range.info.primaryHwnd)
      const secondaryId = BigInt(range.info.secondaryHwnd)

      const windowsOut = await driver.listWindows({ pid: range.info.pid })
      expect(windowsOut.windows.length).toBeGreaterThanOrEqual(2)
      expect(windowsOut.windows.some(w => w.windowId === primaryId)).toBe(true)
      expect(windowsOut.windows.some(w => w.windowId === secondaryId)).toBe(true)

      const priWin = windowsOut.windows.find(w => w.windowId === primaryId)
      const secWin = windowsOut.windows.find(w => w.windowId === secondaryId)
      expect(priWin?.bounds.width).toBeGreaterThan(200)
      expect(priWin?.bounds.height).toBeGreaterThan(200)
      expect(secWin?.windowId).toBe(secondaryId)
      expect(secWin?.bounds.width).toBeGreaterThan(100)
      expect(secWin?.bounds.height).toBeGreaterThan(100)
      expect(secWin?.isOnScreen).toBe(true)
      if (range.info.hasSecondaryDisplay) {
        expect(secWin?.bounds.x).toBeLessThan(0)
        expect(Math.abs((secWin?.bounds.x ?? 0) - range.info.secondaryBounds.x)).toBeLessThanOrEqual(16)
        expect(secWin?.bounds.y).toBe(range.info.secondaryBounds.y)
        expect(secWin?.bounds.width).toBeGreaterThanOrEqual(range.info.secondaryBounds.width - 32)
        expect(secWin?.bounds.height).toBeGreaterThanOrEqual(range.info.secondaryBounds.height - 32)
      }

      const initialState = await driver.getWindowState({
        pid: range.info.pid,
        windowId: primaryId,
        includeAccessibilityTree: true,
        includeScreenshot: true,
        maxDepth: 32,
        maxElements: 300,
      })

      // Benchmark CuaDriver UIA p50/p95 latency & recall vs PowerShell UIAutomation baseline
      // using a fresh snapshot so initialState's elementTokens are refreshed afterwards.
      let benchElements = initialState.elements ?? []
      const cuaDurationsMs: number[] = []
      for (let i = 0; i < 3; i += 1) {
        const t0 = performance.now()
        const snap = await driver.getWindowState({
          pid: range.info.pid,
          windowId: primaryId,
          includeAccessibilityTree: true,
          includeScreenshot: false,
          maxDepth: 32,
          maxElements: 300,
        })
        cuaDurationsMs.push(performance.now() - t0)
        benchElements = snap.elements ?? []
      }
      cuaDurationsMs.sort((a, b) => a - b)
      const cuaP50Ms = percentile(cuaDurationsMs, 50)
      const cuaP95Ms = percentile(cuaDurationsMs, 95)
      const psWallStart = performance.now()
      const psBaseline = await runPowerShellUiaProbe(range.info.primaryHwnd)
      const psWallMs = performance.now() - psWallStart
      expect(cuaP50Ms).toBeGreaterThan(0)
      expect(cuaP95Ms).toBeGreaterThanOrEqual(cuaP50Ms)
      expect(cuaP50Ms).toBeLessThan(2_000)
      expect(cuaP95Ms).toBeLessThan(3_000)
      expect(psBaseline.elapsedMs).toBeGreaterThan(0)
      expect(psWallMs).toBeGreaterThan(psBaseline.elapsedMs)
      expect(psBaseline.count).toBeGreaterThan(90)

      const elements = benchElements
      const maxDepth = elements.reduce((acc, el) => Math.max(acc, el.depth), 0)
      expect(elements.length).toBeGreaterThan(90)
      expect(maxDepth).toBeGreaterThan(20)
      const cuaLabels = new Set(elements.map(el => el.label ?? '').filter(Boolean))
      const expectedTargets = ['确定', '弹出模态框'] as const
      const cuaHits = expectedTargets.filter(lbl => cuaLabels.has(lbl)).length
      const psHits = expectedTargets.filter(lbl => psBaseline.labels.some(l => l.includes(lbl))).length
      expect(cuaHits).toBe(expectedTargets.length)
      expect(cuaHits).toBeGreaterThanOrEqual(psHits)
      expect(psHits).toBeGreaterThan(0)
      expect(initialState.screenshotWidth).toBeGreaterThan(200)
      expect(initialState.screenshotHeight).toBeGreaterThan(200)

      const passwordField = elements.find(el => el.role === 'Edit' && (el.label ?? '').includes('口令字段'))
      expect(passwordField?.role).toBe('Edit')
      expect(passwordField?.value).toBeUndefined()

      const confirmBtn = elements.find(el => el.label === '确定')
      expect(typeof confirmBtn?.elementToken).toBe('string')
      expect(confirmBtn!.elementToken!.length).toBeGreaterThan(0)

      const clickResult = await driver.click({
        target: new cuaMod.ActionTarget.Window({ pid: range.info.pid, windowId: primaryId }),
        position: new cuaMod.ClickPosition.Element({ elementToken: confirmBtn!.elementToken! }),
        deliveryMode: cuaMod.InputDeliveryMode.Background,
      })
      expect(clickResult.delivery?.mode).toBe(cuaMod.InputDeliveryMode.Background)

      const chineseInput = elements.find(el => el.role === 'Edit' && (el.label ?? '').includes('中文输入'))
      expect(typeof chineseInput?.elementToken).toBe('string')
      expect(chineseInput!.elementToken!.length).toBeGreaterThan(0)

      const chinesePayload = '第3季度财务报表—最终版.xlsx'
      await driver.callTool(
        'set_value',
        `{"pid":${String(range.info.pid)},"window_id":${primaryId.toString()},"element_token":${JSON.stringify(chineseInput!.elementToken!)},"value":${JSON.stringify(chinesePayload)}}`,
      )

      const afterState = await driver.getWindowState({
        pid: range.info.pid,
        windowId: primaryId,
        includeAccessibilityTree: true,
        includeScreenshot: false,
        maxDepth: 32,
        maxElements: 300,
      })

      expect(afterState.windowId).toBe(primaryId)
      expect(afterState.windowTitle).not.toBe(initialState.windowTitle)
      expect(afterState.windowTitle).toContain('*（已确认')

      const updatedChineseInput = (afterState.elements ?? []).find(
        el => el.role === 'Edit' && el.value === chinesePayload,
      )
      expect(updatedChineseInput?.value).toBe(chinesePayload)

      // Validate RAM-only Windows.Media.Ocr recognizes Chinese table text while unlabeled icon canvas has 0 OCR words
      const pngBytes = firstPngBytes(initialState.images)
      if (!pngBytes) throw new Error('expected PNG bytes from initialState')
      expect(pngBytes.byteLength).toBeGreaterThan(100)
      const ocr = await runInMemoryWindowsMediaOcr(pngBytes)
      const normalizedOcr = ocr.fullText.replace(/\s+/gu, '')
      const normalizedUia = elements.map(el => `${el.label ?? ''}${el.value ?? ''}`).join('').replace(/\s+/gu, '')
      const fusedText = `${normalizedUia}${normalizedOcr}`
      expect(normalizedOcr).toContain('第3季度财务报表')
      expect(normalizedOcr).toContain('已审批')
      expect(fusedText).toContain('确定')
      expect(fusedText).toContain('第3季度财务报表')

      const canvas = range.info.canvasBounds
      if (!canvas) throw new Error('expected canvasBounds from Win32 range')
      const winBounds = initialState.windowBounds ?? range.info.primaryBounds
      const scaleX = (initialState.screenshotWidth ?? winBounds.width) / winBounds.width
      const scaleY = (initialState.screenshotHeight ?? winBounds.height) / winBounds.height
      const relCanvasX = (canvas.x - winBounds.x) * scaleX
      const relCanvasY = (canvas.y - winBounds.y) * scaleY
      const relCanvasW = canvas.width * scaleX
      const relCanvasH = canvas.height * scaleY

      const semanticWordsInCanvas = ocr.words.filter((word) => {
        const cx = word.x + word.width / 2
        const cy = word.y + word.height / 2
        const inside = cx >= relCanvasX && cx <= relCanvasX + relCanvasW && cy >= relCanvasY && cy <= relCanvasY + relCanvasH
        return inside && /[\u4e00-\u9fffA-Za-z]{2,}/u.test(word.text)
      })
      expect(semanticWordsInCanvas.length).toBe(0)

      // Exercise modal dialog open & background dismiss
      const modalTrigger = (afterState.elements ?? []).find(el => el.label === '弹出模态框')
      expect(typeof modalTrigger?.elementToken).toBe('string')
      await driver.click({
        target: new cuaMod.ActionTarget.Window({ pid: range.info.pid, windowId: primaryId }),
        position: new cuaMod.ClickPosition.Element({ elementToken: modalTrigger!.elementToken! }),
        deliveryMode: cuaMod.InputDeliveryMode.Background,
      })

      let modalWin: { readonly windowId: bigint; readonly title: string } | undefined
      for (let attempt = 0; attempt < 15; attempt++) {
        const wList = await driver.listWindows({ pid: range.info.pid })
        modalWin = wList.windows.find(w => w.title.includes('合成模态确认框'))
        if (modalWin !== undefined) break
        await new Promise(resolveWait => setTimeout(resolveWait, 50))
      }
      if (!modalWin) throw new Error('expected modal window to open')

      const modalState = await driver.getWindowState({
        pid: range.info.pid,
        windowId: modalWin.windowId,
        includeAccessibilityTree: true,
        includeScreenshot: false,
      })
      const cancelBtn = (modalState.elements ?? []).find(el => el.label === '取消')
      expect(typeof cancelBtn?.elementToken).toBe('string')
      await driver.click({
        target: new cuaMod.ActionTarget.Window({ pid: range.info.pid, windowId: modalWin.windowId }),
        position: new cuaMod.ClickPosition.Element({ elementToken: cancelBtn!.elementToken! }),
        deliveryMode: cuaMod.InputDeliveryMode.Background,
      })
    } finally {
      await range.close()
      await driver.shutdown().catch(() => undefined)
      driver.uniffiDestroy()
    }
  }, 45_000)

  it('verifies Electron/Chromium DOM synthetic range exposes multi-window, nested DOM (depth >= 8, >90 elements), and inWebContent nodes', async () => {
    const cuaMod = await loadCuaDriverFromWorkspace()
    const driver = cuaMod.CuaDriver.create(undefined)
    const range = await launchElectronSyntheticRange(20_000)

    try {
      const primaryId = BigInt(range.info.primaryHwnd)
      const secondaryId = BigInt(range.info.secondaryHwnd)

      const windowsOut = await driver.listWindows({ pid: range.info.pid })
      expect(windowsOut.windows.some(w => w.windowId === primaryId)).toBe(true)
      expect(windowsOut.windows.some(w => w.windowId === secondaryId)).toBe(true)

      const state = await driver.getWindowState({
        pid: range.info.pid,
        windowId: primaryId,
        includeAccessibilityTree: true,
        includeScreenshot: true,
        maxDepth: 32,
        maxElements: 300,
      })

      const elements = state.elements ?? []
      const maxDepth = elements.reduce((acc, el) => Math.max(acc, el.depth), 0)
      expect(elements.length).toBeGreaterThan(90)
      expect(maxDepth).toBeGreaterThanOrEqual(8)
      expect(elements.some(el => el.inWebContent === true)).toBe(true)
      expect(state.images.length).toBeGreaterThan(0)
    } finally {
      await range.close()
      await driver.shutdown().catch(() => undefined)
      driver.uniffiDestroy()
    }
  }, 45_000)
})
