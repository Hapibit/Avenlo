import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { DesktopFileWatcher } from '../src/desktop-watcher.ts'
import * as petPlugin from '../src/index.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('avenlo-pet lazy boot & synchronous companionship presence', () => {
  it('provides avenloPetTodos and avenloPetPresence synchronously without creating organizer.sqlite or running DesktopFileWatcher during apply()', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-pet-lazy-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', home)

    const watcherEnableSpy = vi.spyOn(DesktopFileWatcher.prototype, 'setEnabled')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(petPlugin, { autoProvisionBuiltin: true })

    expect(ctx.get('avenloPetTodos')).toBeDefined()
    expect(ctx.get('avenloPetPresence')).toBeDefined()
    expect(existsSync(join(home, 'avenlo', 'pet', 'organizer.sqlite'))).toBe(false)
    expect(watcherEnableSpy).not.toHaveBeenCalled()
  })
})
