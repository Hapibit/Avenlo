// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply } from '../src/client/index.ts'

const SESSION = 's-avenlo' as SessionId

describe('ui-sidebar-right avenlo events', () => {
  it('handles avenlo:open-rightbar-files and avenlo:close-rightbar and removes listeners on dispose', async () => {
    const ctx = new Context()
    const registeredTabs = new Set<string>()
    ctx.provide('contextMenus', { register: () => () => {}, active: createSnapshotStore(null) } as never)
    ctx.provide('slots', {
      inject: (_n: string, register: Parameters<SlotRegistry['inject']>[1]) => ctx.effect(register),
      register: () => () => {},
      entries: () => [],
      entriesOfSlot: () => [],
      subscribe: () => () => {},
    } as never)
    ctx.provide('layout', {
      openRightbar: vi.fn(),
      closeRightbar: vi.fn(),
      panelInfo: createSnapshotStore({ activePanelId: null }),
    } as never)
    ctx.provide('locale', { bind: () => (k: string) => k, register: () => () => {} } as never)
    ctx.provide('resources', { pin: vi.fn() } as never)
    ctx.provide('sessions', {
      list: createSnapshotStore({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
      retain: () => ({ ready: Promise.resolve(), release: () => {}, dispose: () => {} }),
      scope: () => undefined,
    } as never)
    ctx.provide('uiSession', { adapter: { current: createSnapshotStore({ key: SESSION }) } } as never)
    ctx.provide('shortcuts', { register: () => () => {}, catalog: createSnapshotStore([]), closeWindow: async () => {} } as never)
    ctx.provide('uiResponsive', { useMobile: () => false } as never)

    const fiber = ctx.plugin({
      inject: ['contextMenus', 'slots', 'layout', 'locale', 'resources', 'sessions', 'uiSession', 'shortcuts', 'uiResponsive'],
      apply,
    })
    await fiber.await()
    const controller = ctx.get('sidebarRight') as {
      openResource: (address: string) => void
      openTab: (kind: string) => void
      isExpanded: () => boolean
      toggleExpanded: () => void
      mounted: { getSnapshot: () => SessionId | undefined }
    }
    const tabs = ctx.get('sidebarRightTabs') as { get: (k: string) => unknown }
    vi.spyOn(controller.mounted, 'getSnapshot').mockReturnValue(SESSION)
    const openResource = vi.spyOn(controller, 'openResource').mockImplementation(() => {})
    const openTab = vi.spyOn(controller, 'openTab').mockImplementation(() => {})
    const isExpanded = vi.spyOn(controller, 'isExpanded').mockReturnValue(false)
    const toggleExpanded = vi.spyOn(controller, 'toggleExpanded').mockImplementation(() => {})
    vi.spyOn(tabs, 'get').mockImplementation(k => registeredTabs.has(k) ? { kind: k } : undefined)

    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { address: 'dsh-resource://file/missing.ts' } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: '   ', address: 'dsh-resource://file/blank.ts' } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: 'other', address: 'dsh-resource://file/other.ts' } }))
    expect(openResource).not.toHaveBeenCalled()
    expect(openTab).not.toHaveBeenCalled()

    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: SESSION, address: 'dsh-resource://file/a.ts' } }))
    expect(openResource).toHaveBeenCalledWith('dsh-resource://file/a.ts')

    registeredTabs.add('files')
    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: SESSION, address: 'dsh-resource://' } }))
    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: SESSION } }))
    expect(openResource).toHaveBeenCalledTimes(1)
    expect(openTab).toHaveBeenCalledWith('files')
    expect(openTab).toHaveBeenCalledTimes(2)

    isExpanded.mockReturnValue(true)
    window.dispatchEvent(new CustomEvent('avenlo:close-rightbar'))
    window.dispatchEvent(new CustomEvent('avenlo:close-rightbar', { detail: { sessionId: '   ' } }))
    window.dispatchEvent(new CustomEvent('avenlo:close-rightbar', { detail: { sessionId: 'other' } }))
    expect(toggleExpanded).not.toHaveBeenCalled()
    window.dispatchEvent(new CustomEvent('avenlo:close-rightbar', { detail: { sessionId: SESSION } }))
    expect(toggleExpanded).toHaveBeenCalledTimes(1)

    await fiber.dispose()
    window.dispatchEvent(new CustomEvent('avenlo:open-rightbar-files', { detail: { sessionId: SESSION, address: 'dsh-resource://file/b.ts' } }))
    expect(openResource).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })
})
