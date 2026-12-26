import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import * as observation from './_test-barrel.ts'
import * as settingsStoreModule from '../src/settings-store.ts'
import type { ObservationBackend } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('avenlo-observation lazy boot & synchronous service surface', () => {
  it('provides avenloObservationBackend and avenloDesktopPulse synchronously without reading missing settings or starting ambient polling during apply()', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-obs-lazy-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', home)

    const loadSpy = vi.spyOn(settingsStoreModule.ObservationSettingsStore.prototype, 'load')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    let senseCalls = 0
    const backend: ObservationBackend = {
      async listWindows() { return [] },
      async inspectScreen(req) { return { target: req.target ?? 'screen', windows: [] } },
      async senseForeground() {
        senseCalls += 1
        return { pid: 101, processName: 'code.exe', title: 'app.ts', displayAffinity: 0, notificationState: 5, idleMs: 50 }
      },
    }
    ctx.provide('avenloObservationBackend', backend)

    await ctx.plugin(observation, { ambientEnabled: true, ambientIntervalMs: 60_000 })

    expect(ctx.get('avenloObservationBackend')).toBeDefined()
    expect(ctx.get('avenloDesktopPulse')).toBeDefined()
    expect(loadSpy).not.toHaveBeenCalled()
    expect(senseCalls).toBe(0)

    await vi.waitFor(() => {
      expect(ctx.get('avenloDesktopPulse')?.isEnabled()).toBe(true)
      expect(senseCalls).toBeGreaterThan(0)
    })
  })
})
