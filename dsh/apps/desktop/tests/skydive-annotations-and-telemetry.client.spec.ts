// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeGhostSpotlightTarget, parseCoDriveFrame } from '../src/ghost-spotlight-protocol.ts'
import { skydiveState, type SkydiveAction, type SkydiveState, type Takeover } from '../src/skydive-protocol.ts'

const skydiveHtmlPath = existsSync(resolve(process.cwd(), 'apps/desktop/renderer/skydive.html'))
  ? resolve(process.cwd(), 'apps/desktop/renderer/skydive.html')
  : resolve(process.cwd(), 'renderer/skydive.html')
const skydiveHtml = readFileSync(skydiveHtmlPath, 'utf8')

describe('Skydive visual annotation protocol and distraction-free HUD bar', () => {
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'))
    document.head.innerHTML = ''
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('normalizes CoDrive arrow/step_pin annotation payloads and expands bounding rect cleanly', () => {
    const frame = parseCoDriveFrame({
      active: true,
      sessionId: 'avenlo-skydive-1',
      phase: 'spotlight',
      point: { x: 400, y: 300 },
      mode: 'dry_run',
      label: '步骤 1 · 点击导出',
      annotation: {
        shape: 'arrow',
        accent: 'emerald',
        stepNumber: 1,
        note: '点击导出',
        fromPoint: { x: 260, y: 180 },
        durationMs: 5000,
      },
    })
    expect(frame?.annotation).toEqual({
      shape: 'arrow',
      accent: 'emerald',
      stepNumber: 1,
      note: '点击导出',
      fromPoint: { x: 260, y: 180 },
      durationMs: 5000,
    })

    const normalized = normalizeGhostSpotlightTarget({
      point: frame!.point!,
      phase: 'spotlight',
      mode: 'dry_run',
      ...(frame?.label ? { label: frame.label } : {}),
      ...(frame?.annotation ? { annotation: frame.annotation } : {}),
    })
    // Bounding rect expands to encompass both arrow origin (260, 180) and tip (400, 300).
    expect(normalized?.rect.x).toBeLessThanOrEqual(244)
    expect(normalized?.rect.y).toBeLessThanOrEqual(164)
  })

  it('omits technical transport badges (WS / H.264) from Electron IPC and desktop bar while preserving button focus on live updates', async () => {
    const clean = skydiveState({
      enabled: true,
      sessionId: 'sess-1',
      running: true,
      voicePhase: 'listening',
      videoStream: 'WS',
    })
    expect('videoStream' in clean).toBe(false)

    document.body.innerHTML = skydiveHtml.split('<body>')[1]!.split('</body>')[0]!
    expect(document.getElementById('telemetry')).toBeNull()
    let update!: (state: SkydiveState & { takeover?: Takeover }) => void
    vi.stubGlobal('dshSkydive', {
      input: vi.fn(async (_action: SkydiveAction) => true),
      ready: vi.fn(),
      subscribe(fn: typeof update) { update = fn; return () => {} },
    })
    vi.resetModules()
    await import('../renderer/skydive.js')

    const base = { enabled: true, sessionId: 'sess-1', running: false, voicePhase: 'listening', caption: '' }
    update(base)
    const voiceBtn = document.getElementById('voice') as HTMLButtonElement
    expect(document.body.textContent).not.toMatch(/\b(?:WS|H\.264|WebRTC)\b/u)

    // Incremental caption/level updates must preserve button focus.
    voiceBtn.focus()
    update({ ...base, caption: '打开浏览器', voiceLevel: 0.42 })
    expect(document.activeElement).toBe(voiceBtn)
    expect(document.getElementById('stream')?.textContent).toBe('打开浏览器')
  })
})
