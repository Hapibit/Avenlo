// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply } from '../src/client/index.ts'

describe('ui-subagent avenlo events', () => {
  it('opens subagent aside and main views on valid events and ignores malformed payloads', async () => {
    const ctx = new Context()
    const openResource = vi.fn()
    const openSession = vi.fn()
    ctx.provide('sessions', {
      list: createSnapshotStore({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
      refreshProjections: async () => {},
    } as never)
    ctx.provide('uiWorkspace', { openSession } as never)
    ctx.provide('slots', { inject: () => () => {}, register: () => () => {} } as never)
    ctx.provide('locale', { bind: () => (k: string) => k, register: () => () => {}, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => {} } as never)
    ctx.provide('sidebarRight', { openResource } as never)
    ctx.provide('uiSession', {
      adapter: { current: createSnapshotStore({ key: 'p1' as SessionId }) },
      sessionStatus: createSnapshotStore(new Map()),
    } as never)
    ctx.provide('uiSession:sessionStatus', createSnapshotStore(new Map()) as never)

    const fiber = ctx.plugin({
      inject: ['sessions', 'uiWorkspace', 'slots', 'locale', 'sidebarRight', 'uiSession', 'uiSession:sessionStatus'],
      apply,
    })
    await fiber.await()

    const address = {
      parentSessionId: 'p1' as SessionId,
      childSessionId: 'c1' as SessionId,
      mode: 'continuable' as const,
    }
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-aside', { detail: { sessionId: 'p1', address: { mode: 'bad' } } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-aside', { detail: { address } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-aside', { detail: { sessionId: 'other', address } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-aside', {
      detail: { sessionId: 'p1', address: { parentSessionId: 'p1', childSessionId: '   ', mode: 'continuable' } },
    }))
    expect(openResource).not.toHaveBeenCalled()

    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-aside', { detail: { sessionId: 'p1', address } }))
    expect(openResource).toHaveBeenCalledTimes(1)
    expect(openResource.mock.calls[0]?.[1]).toEqual({ kind: 'subagentchat', preferNewPane: true })

    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-main', { detail: { sessionId: 'p1', address } }))
    expect(openSession).toHaveBeenCalledWith(address)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openSession.mockImplementationOnce(() => { throw new Error('boom') })
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-main', { detail: { sessionId: 'p1', address } }))
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()

    await fiber.dispose()
    window.dispatchEvent(new CustomEvent('avenlo:open-subagent-main', { detail: { sessionId: 'p1', address } }))
    expect(openSession).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })
})
