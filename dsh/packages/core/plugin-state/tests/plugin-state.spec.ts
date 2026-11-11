import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { SessionId } from '@deepseek-ai/dsh-session'
import { logicalContext } from './support.ts'
import PluginState from '../src/index.ts'
import type { DomainHandle, DomainOptions } from '../src/types.ts'

async function harness() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
  await ctx.plugin(PluginState)
  return ctx
}

async function register(root: Context, domain: string, options: DomainOptions = {}) {
  expect(root.pluginState.register).toBeTypeOf('function')
  let handle!: DomainHandle
  let owner!: Context
  const fiber = await root.plugin({ inject: ['pluginState'], apply(ctx: Context) {
    owner = ctx
    handle = ctx.pluginState.register(domain, options)
  } })
  return { handle, owner, fiber }
}

it('issues only domain-bound handles, denies competing owners and exposes no complete-plane API', async () => {
  const ctx = await harness()
  try {
    const a = await register(ctx, 'alpha')
    const b = await register(ctx, 'beta')
    a.handle.write({ current: 'a' })
    b.handle.write({ current: 'b' })
    expect(a.handle.read()).toEqual({ current: 'a' })
    expect(b.handle.read()).toEqual({ current: 'b' })
    expect(Object.keys(a.handle).sort()).toEqual(['clear', 'read', 'write'])
    expect('getAll' in ctx.pluginState).toBe(false)
    expect('read' in ctx.pluginState).toBe(false)
    expect('snapshot' in ctx.pluginState).toBe(false)
    expect(() => b.owner.pluginState.register('alpha')).toThrow('owned')
    a.handle.clear()
    expect(a.handle.read()).toBeUndefined()
    expect(b.handle.read()).toEqual({ current: 'b' })
    expect(() => b.owner.pluginState.register('alpha')).toThrow('owned')
    await a.fiber.dispose()
    expect(() => a.handle.write({ current: 'stale' })).toThrow('disposed')
    const replacement = b.owner.pluginState.register('alpha')
    expect(replacement.read()).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('supports handles registered inside the anonymous ctx.inject wrapper without name ACLs', async () => {
  const ctx = await harness()
  try {
    const ready = Promise.withResolvers<DomainHandle>()
    await ctx.plugin({ name: 'unrelated-parent', apply(parent: Context) {
      parent.inject(['pluginState'], nested => {
        expect(nested.fiber.runtime?.name).not.toBe('alpha')
        ready.resolve(nested.pluginState.register('alpha'))
      })
    } })
    const handle = await ready.promise
    handle.write({ active: true })
    expect(handle.read()).toEqual({ active: true })
  } finally { await ctx.fiber.dispose() }
})

it('rejects oversized or lossy writes atomically and freezes detached values', async () => {
  const ctx = await harness()
  try {
    const { handle } = await register(ctx, 'bounded', { maxBytes: 80 })
    const value = { nested: { state: 'ok' } }
    handle.write(value)
    value.nested.state = 'mutated'
    expect(handle.read()).toEqual({ nested: { state: 'ok' } })
    expect(Object.isFrozen(handle.read())).toBe(true)
    expect(() => handle.write('界'.repeat(40))).toThrow('bytes')
    expect(() => handle.write({ bad: undefined } as never)).toThrow('JSON')
    expect(handle.read()).toEqual({ nested: { state: 'ok' } })
  } finally { await ctx.fiber.dispose() }
})

it('projects matching current domains only through required runtime context for the logical Agent', async () => {
  const ctx = await harness()
  try {
    const id = SessionId('one')
    const shared = await register(ctx, 'common')
    const first = await register(ctx, 'detail', { scope: { kind: 'session', id } })
    const second = await register(ctx, 'detail', { scope: { kind: 'session', id: SessionId('two') } })
    shared.handle.write({ literal: '{{unchanged}}' })
    first.handle.write({ selected: 'current-one' })
    second.handle.write({ selected: 'current-two' })
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble())).toBe('')
    const assembly = await ctx.systemPrompt.assemble(logicalContext(ctx, id))
    expect(renderPrompt(assembly)).not.toContain('current-one')
    expect(renderPrompt(assembly)).not.toContain('current_plugin_state')
    expect(renderContextSnapshot(assembly)).toContain('current-one')
    expect(renderContextSnapshot(assembly)).toContain('{{unchanged}}')
    expect(renderContextSnapshot(assembly)).not.toContain('current-two')
    expect('pluginState' in assembly).toBe(false)
    first.handle.clear()
    const refreshed = ctx.systemPrompt.refreshContext(assembly, logicalContext(ctx, id))
    expect(renderContextSnapshot(refreshed)).not.toContain('current-one')
    expect(renderContextSnapshot(refreshed)).toContain('{{unchanged}}')
  } finally { await ctx.fiber.dispose() }
})

it('invalidates retained handles and unregisters its context when the kernel provider unloads', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    const fiber = await ctx.plugin(PluginState)
    const retained = ctx.pluginState
    const handle = retained.register('alpha')
    handle.write({ active: true })
    const target = logicalContext(ctx, SessionId('one'))
    const accepted = await ctx.systemPrompt.assemble(target)
    await fiber.dispose()
    expect(() => handle.read()).toThrow('disposed')
    expect(() => retained.register('beta')).toThrow('disposed')
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble(logicalContext(ctx, SessionId('one'))))).toBe('')
    expect(renderContextSnapshot(ctx.systemPrompt.refreshContext(accepted, target))).toBe('')
  } finally { await ctx.fiber.dispose() }
})
