// @vitest-environment jsdom
import { describe, expect, onTestFinished, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { DesktopChannelBridge } from '../src/types.ts'

const it = createClientTest({ roster: webApp })
const COLD_BOOT_TIMEOUT_MS = 90_000

function makeDesktopBridge(enabled?: boolean) {
  const state = { channel: 'stable' as const, unlocked: false, changing: false }
  const channels: DesktopChannelBridge = {
    get: vi.fn(async () => state),
    set: vi.fn(async () => ({ kind: 'unchanged' as const, state })),
    unlockNightly: vi.fn(async () => ({ kind: 'unchanged' as const, state })),
    subscribe: vi.fn(() => () => {}),
  }
  return {
    protocolVersion: 1,
    updates: {
      ...(enabled === undefined ? {} : { enabled }),
      channels,
      status: vi.fn(async () => ({ phase: 'idle' as const })),
      open: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
    },
  }
}

async function startWithSettings(mock: RemoteMock, start: () => Promise<TestClient>): Promise<TestClient> {
  mock.remote.settings.describe.mockResolvedValue(ok({ writable: true, hasDocument: false, namespaces: [] }))
  const c = await start()
  await c.ctx.configForms.describe().ensure()
  return c
}

describe('ui-settings-general update channel gating UI review fix', () => {
  it('hides desktop-update-channel and channel unlock when desktop bridge has no packaged update source', async ({ mock, start }) => {
    vi.stubGlobal('dshDesktop', makeDesktopBridge(false))
    onTestFinished(() => { vi.unstubAllGlobals() })
    const c = await startWithSettings(mock, start)

    const updateRows = c.ctx.slots.entries('settings.general.group.updates.item')
    expect(updateRows.some(row => row.options.id === 'desktop-update-channel')).toBe(false)
    const versionRow = updateRows.find(row => row.options.id === 'current-version')
    expect(versionRow).toBeDefined()
    expect(versionRow?.inject?.().unlock).toBeUndefined()
    expect(c.ctx.slots.entries('shell.overlay').some(entry => entry.options.id === 'desktop-channel-toast')).toBe(false)
  }, COLD_BOOT_TIMEOUT_MS)

  it('registers desktop-update-channel only when updates.enabled is explicitly true', async ({ mock, start }) => {
    vi.stubGlobal('dshDesktop', makeDesktopBridge(true))
    onTestFinished(() => { vi.unstubAllGlobals() })
    const c = await startWithSettings(mock, start)

    const updateRows = c.ctx.slots.entries('settings.general.group.updates.item')
    expect(updateRows.some(row => row.options.id === 'desktop-update-channel')).toBe(true)
    const versionRow = updateRows.find(row => row.options.id === 'current-version')
    expect(versionRow?.inject?.().unlock).toBeDefined()
    expect(c.ctx.slots.entries('shell.overlay').some(entry => entry.options.id === 'desktop-channel-toast')).toBe(true)
  }, COLD_BOOT_TIMEOUT_MS)
})
