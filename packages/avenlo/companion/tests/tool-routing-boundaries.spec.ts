import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { registerCompanionTools } from '../src/tools.ts'

const cleanups: (() => Promise<void> | void)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-comp-routing-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

describe('companion tool bidirectional negative boundaries', () => {
  it('documents clear boundaries across todo, life, profile_set, and posture tools', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-routing-'))
    tempDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanups.push(() => { store.dispose() })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('comp-routing-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    registerCompanionTools(agent.ctx, agent, store, () => {}, lifetime.signal)

    const todoDesc = agent.ctx.tools.get('avenlo_companion_todo', agent)?.description ?? ''
    const lifeDesc = agent.ctx.tools.get('avenlo_companion_life', agent)?.description ?? ''
    const profileDesc = agent.ctx.tools.get('avenlo_companion_profile_set', agent)?.description ?? ''
    const postureDesc = agent.ctx.tools.get('avenlo_companion_posture', agent)?.description ?? ''

    expect(todoDesc).toContain('todo_write')
    expect(todoDesc).toContain('schedule_create')
    expect(todoDesc).toContain('avenlo_companion_life(promise)')
    expect(lifeDesc).toContain('promise')
    expect(lifeDesc).toContain('avenlo_companion_todo')
    expect(lifeDesc).toContain('todo_write')
    expect(profileDesc).toContain('以后叫我老板')
    expect(profileDesc).toContain('avenlo_memory_remember')
    expect(profileDesc).toContain('avenlo_companion_posture')
    expect(postureDesc).toContain('avenlo_companion_profile_set')
  })
})
