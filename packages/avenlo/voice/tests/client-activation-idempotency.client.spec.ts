// @vitest-environment jsdom
import { Context as ClientContext } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, type LiveVoiceControl } from '../src/client/index.tsx'

describe('voice client activation idempotency and degraded host resilience', () => {
  const activeContexts: ClientContext[] = []

  afterEach(async () => {
    for (const ctx of activeContexts.splice(0).reverse()) {
      await ctx.fiber.dispose().catch(() => {})
    }
    vi.restoreAllMocks()
  })

  it('is strictly idempotent across repeated apply calls and child contexts, and re-arms after dispose', async () => {
    const ctx = new ClientContext()
    activeContexts.push(ctx)
    const localeKey: string = 'locale'
    const slotsKey: string = 'slots'
    const commandUiKey: string = 'commandUi'

    const registeredCells: unknown[] = []
    const registerLocale = vi.fn(() => () => {})
    const decorate = vi.fn(() => () => {})
    ctx.provide(localeKey, {
      register: registerLocale,
      bind: () => (key: string) => key,
    })
    ctx.provide(slotsKey, {
      inject: (_name: string, factory: () => () => void) => factory(),
      register: (spec: unknown) => {
        registeredCells.push(spec)
        return () => {}
      },
    })
    ctx.provide(commandUiKey, { decorate })

    apply(ctx)
    const firstOwner = ctx.get('avenloVoice')
    expect(firstOwner).toBeDefined()
    expect(registeredCells).toHaveLength(4)
    expect(registerLocale).toHaveBeenCalledTimes(1)

    // Repeated activation on same root or child scope must not recreate owners or double-register slots.
    apply(ctx)
    apply(ctx.extend({}))
    expect(ctx.get('avenloVoice')).toBe(firstOwner)
    expect(registeredCells).toHaveLength(4)
    expect(registerLocale).toHaveBeenCalledTimes(1)

    await ctx.fiber.dispose()
    activeContexts.pop()

    const fresh = new ClientContext()
    activeContexts.push(fresh)
    const freshRegistered: unknown[] = []
    fresh.provide(localeKey, { register: () => () => {}, bind: () => (key: string) => key })
    fresh.provide(slotsKey, {
      inject: (_name: string, factory: () => () => void) => factory(),
      register: (spec: unknown) => {
        freshRegistered.push(spec)
        return () => {}
      },
    })

    apply(fresh)
    const nextOwner: LiveVoiceControl | undefined = fresh.get('avenloVoice')
    expect(nextOwner).toBeDefined()
    expect(nextOwner).not.toBe(firstOwner)
    expect(freshRegistered).toHaveLength(4)
  })

  it('survives missing or throwing locale, slots, and commandUi registries without failing web boot', () => {
    const missingCtx = new ClientContext()
    activeContexts.push(missingCtx)
    expect(() => { apply(missingCtx) }).not.toThrow()
    expect(missingCtx.get('avenloVoice')).toBeDefined()

    const brokenCtx = new ClientContext()
    activeContexts.push(brokenCtx)
    const localeKey: string = 'locale'
    const slotsKey: string = 'slots'
    const commandUiKey: string = 'commandUi'

    brokenCtx.provide(localeKey, {
      register: () => { throw new Error('locale broken') },
      bind: () => () => { throw new Error('bind broken') },
    })
    brokenCtx.provide(slotsKey, {
      inject: (name: string, factory: () => () => void) => {
        if (name === 'settings.section') throw new Error('slot inject exploded')
        return factory()
      },
      register: () => { throw new Error('slot register exploded') },
    })
    brokenCtx.provide(commandUiKey, {
      decorate: () => { throw new Error('commandUi duplicate registration') },
    })

    expect(() => { apply(brokenCtx) }).not.toThrow()
    const owner = brokenCtx.get('avenloVoice')
    expect(owner).toBeDefined()
    expect(owner?.sessionOf('boot-safe-session').snapshot.phase).toBe('idle')
  })
})
