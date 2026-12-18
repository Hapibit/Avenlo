// @vitest-environment jsdom
/**
 * Sprint F Wave F2 (Poteto Rule 2: RED-before-GREEN) regression for useSkydiveDesktop:
 * - P2-Desktop-1: transient `unavailable` does NOT permanently lock out future sync attempts after re-enabling Skydive
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  useSkydiveDesktop,
  type DesktopAction,
  type DesktopState,
  type SkydiveDesktopBridge,
} from '../src/client/skydive-desktop.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const baseState: DesktopState = {
  enabled: true,
  sessionId: 'sess-sky-1',
  running: true,
  voicePhase: 'listening',
  voiceLevel: 0.2,
  controlling: false,
  liveVision: true,
  busy: false,
}

describe('Sprint F Wave F2 useSkydiveDesktop Poteto Regression (P2-Desktop-1)', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
  })

  it('P2-Desktop-1: recovers desktop satellite sync after a transient unavailable event when Skydive toggles back on', async () => {
    let listener: ((action: DesktopAction) => void) | undefined
    const sync = vi.fn(async () => ({ available: true, shortcut: true }))
    const bridge: SkydiveDesktopBridge = {
      subscribe: (fn) => { listener = fn; return () => { listener = undefined } },
      sync,
    }
    let latestStatus = { available: false, shortcut: false }
    function Harness({ state }: { readonly state: DesktopState }) {
      latestStatus = useSkydiveDesktop(bridge, state, () => {})
      return null
    }

    await act(async () => { root.render(<Harness state={baseState} />) })
    expect(sync).toHaveBeenCalledTimes(1)
    expect(latestStatus).toEqual({ available: true, shortcut: true })

    // Transient satellite crash emits 'unavailable' -> drops to web bar temporarily
    await act(async () => { listener?.({ type: 'unavailable' }) })
    expect(latestStatus).toEqual({ available: false, shortcut: false })

    // User closes Skydive and opens a fresh Skydive session -> MUST probe bridge.sync and recover!
    await act(async () => { root.render(<Harness state={{ ...baseState, enabled: false }} />) })
    await act(async () => { root.render(<Harness state={{ ...baseState, enabled: true, sessionId: 'sess-sky-2' }} />) })
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(latestStatus).toEqual({ available: true, shortcut: true })
  })
})
