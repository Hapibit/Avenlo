// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { describe, expect, it, vi } from 'vitest'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { buildPaletteItems, createPaletteAdapter, groupPaletteItems } from '../src/client/palette-model.ts'

const zhT = makeTranslate(zh, commonZh)
const enT = makeTranslate(en, commonEn)

describe('F-13 UI review fixes: dynamic sidebar.panellist and settings.section enumeration', () => {
  it('keeps all 8 locale bundles key-aligned', () => {
    const bundles = { zh, en, ja, es, fr, de, ru, pt }
    const expected = Object.keys(zh).sort()
    for (const [lang, dict] of Object.entries(bundles)) {
      expect(Object.keys(dict).sort(), `${lang} key parity`).toEqual(expected)
    }
  })

  it('dynamically enumerates sidebar.panellist and settings.section including agent-presets, remote-connection, avenlo-observation, avenlo-token-usage, and custom entries', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
      },
    } as never, () => null)

    const selectPanel = vi.fn()
    const openSection = vi.fn()
    ctx.provide('layout' as never, {
      panelInfo: createSnapshotStore({ activePanelId: null }),
      selectPanel,
    })

    ctx.slots.register({
      name: 'sidebar.settings',
      store: { create: () => ({ actions: { openSection, open: vi.fn(), close: vi.fn() }, dispose: vi.fn() }) },
    } as never, () => null)

    ctx.slots.register({ name: 'sidebar.panellist', id: 'avenlo-token-usage', order: 24, label: () => 'Token 用量' } as never, () => null)
    ctx.slots.register({ name: 'sidebar.panellist', id: 'custom-notes-panel', order: 30, label: () => '项目笔记' } as never, () => null)

    ctx.slots.register({ name: 'settings.section', id: 'agent-presets', order: 20, label: () => 'Agent 预设' } as never, () => null)
    ctx.slots.register({ name: 'settings.section', id: 'remote-connection', order: 25, label: () => '远程连接' } as never, () => null)
    ctx.slots.register({ name: 'settings.section', id: 'avenlo-observation', order: 50, label: () => '屏幕观察与操控' } as never, () => null)
    ctx.slots.register({ name: 'settings.section', id: 'custom-plugin-settings', order: 90, label: () => '扩展实验室' } as never, () => null)

    const sessions = {
      list: createSnapshotStore({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
    }
    const commandUi = {
      paletteCommands: () => [],
      subscribePalette: () => () => {},
      invokeFromPalette: () => true,
    }

    try {
      const adapter = createPaletteAdapter(ctx, commandUi as never, sessions as never)
      const listener = vi.fn()
      const unsub = adapter.subscribe(listener)

      const itemsZh = buildPaletteItems(adapter.getSnapshot(), adapter.actions, zhT)
      const byId = new Map(itemsZh.map(item => [item.id, item]))

      expect(byId.get('nav:token-usage')?.title).toContain('Token 用量')
      expect(byId.get('nav:custom-notes-panel')?.title).toBe('项目笔记')
      expect(byId.get('settings:agent-presets')).toBeDefined()
      expect(byId.get('settings:remote-connection')).toBeDefined()
      expect(byId.get('settings:avenlo-observation')).toBeDefined()
      expect(byId.get('settings:custom-plugin-settings')?.title).toContain('扩展实验室')

      // Fuzzy search works in both zh and en.
      expect(groupPaletteItems(itemsZh, 'Token 用量', zhT).flatMap(g => g.items).some(i => i.id === 'nav:token-usage')).toBe(true)
      expect(groupPaletteItems(itemsZh, '预设', zhT).flatMap(g => g.items).some(i => i.id === 'settings:agent-presets')).toBe(true)
      expect(groupPaletteItems(itemsZh, '远程', zhT).flatMap(g => g.items).some(i => i.id === 'settings:remote-connection')).toBe(true)
      expect(groupPaletteItems(itemsZh, '观察', zhT).flatMap(g => g.items).some(i => i.id === 'settings:avenlo-observation')).toBe(true)

      const itemsEn = buildPaletteItems(adapter.getSnapshot(), adapter.actions, enT)
      expect(groupPaletteItems(itemsEn, 'Token Usage', enT).flatMap(g => g.items).some(i => i.id === 'nav:token-usage')).toBe(true)
      expect(groupPaletteItems(itemsEn, 'Agent Presets', enT).flatMap(g => g.items).some(i => i.id === 'settings:agent-presets')).toBe(true)

      // Invoking dynamic entries dispatches to layout / settings shell.
      await byId.get('nav:token-usage')!.run()
      expect(selectPanel).toHaveBeenCalledWith('avenlo-token-usage')
      await byId.get('nav:custom-notes-panel')!.run()
      expect(selectPanel).toHaveBeenCalledWith('custom-notes-panel')
      await byId.get('settings:agent-presets')!.run()
      expect(openSection).toHaveBeenCalledWith('agent-presets')
      await byId.get('settings:custom-plugin-settings')!.run()
      expect(openSection).toHaveBeenCalledWith('custom-plugin-settings')

      // Registering a new sidebar.panellist entry notifies subscribers dynamically (SlotRegistry batches per microtask).
      listener.mockClear()
      const disposeLate = ctx.slots.register({ name: 'sidebar.panellist', id: 'late-panel', order: 40, label: 'Late Panel' } as never, () => null)
      await Promise.resolve()
      expect(listener).toHaveBeenCalled()
      const updatedIds = new Set(buildPaletteItems(adapter.getSnapshot(), adapter.actions, enT).map(i => i.id))
      expect(updatedIds.has('nav:late-panel')).toBe(true)
      disposeLate()
      unsub()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
