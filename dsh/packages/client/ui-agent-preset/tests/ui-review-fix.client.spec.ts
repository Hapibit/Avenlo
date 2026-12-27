import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentPresetRow } from '@deepseek-ai/dsh-agent-preset-registry/types'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { AgentPresetSectionController } from '../src/client/section-store.ts'

describe('F-12 UI review fixes: super-agent order, copy, and coding-tools fallback', () => {
  it('orders super-agent strictly before standard in avenlo.patch.yml', () => {
    const patchYml = readFileSync(resolve(import.meta.dirname, '../../../bundle/web-app/avenlo.patch.yml'), 'utf8')
    const standardYml = readFileSync(resolve(import.meta.dirname, '../../../bundle/web-app/presets/standard.patch.yml'), 'utf8')
    const superOrderMatch = /id:\s*super-agent[\s\S]*?order:\s*(-?\d+)/u.exec(patchYml)
    const standardOrderMatch = /id:\s*standard[\s\S]*?order:\s*(-?\d+)/u.exec(standardYml)
    expect(superOrderMatch).not.toBeNull()
    expect(standardOrderMatch).not.toBeNull()
    expect(Number(superOrderMatch![1])).toBeLessThan(Number(standardOrderMatch![1]))
  })

  it('does not recommend Standard mode in sectionIntro or composerNoticeBody across all 8 locales', () => {
    const bundles = { en, zh, ja, es, fr, de, ru, pt }
    const expectedKeys = Object.keys(en).sort()
    for (const [lang, dict] of Object.entries(bundles)) {
      expect(Object.keys(dict).sort(), `${lang} key parity`).toEqual(expectedKeys)
      expect(dict.sectionIntro, `${lang} sectionIntro`).not.toContain(dict.presetStandardName)
      expect(dict.composerNoticeBody, `${lang} composerNoticeBody`).not.toContain(dict.presetStandardName)
    }
    expect(zh.sectionIntro).not.toContain('标准模式')
    expect(zh.composerNoticeBody).not.toContain('标准模式')
    expect(en.sectionIntro).not.toContain('Standard mode')
    expect(en.composerNoticeBody).not.toContain('Standard mode')
  })

  it('falls back to super-agent first in reconcileCodingTools when super-agent is healthy in roster', async () => {
    const form = createSnapshotStore<ConfigFormSnapshot<{ selectedDefault: string }>>({
      status: 'ready', writable: true, revision: 9, value: { selectedDefault: 'minimal' }, base: {}, user: {},
    })
    let rows: AgentPresetRow[] = [
      { id: 'super-agent', isDefault: false },
      { id: 'standard', isDefault: false },
      { id: 'minimal', isDefault: true },
    ]
    const remote = {
      agentPresets: {
        list: vi.fn(async () => ({ ok: true as const, value: { presets: rows } })),
        read: vi.fn(async (id: string) => ({ ok: true as const, value: { agentPreset: id, content: '[]\n' } })),
      },
      settings: {
        update: vi.fn(async (_ns: string, patch: { selectedDefault: string }) => {
          rows = rows.map(row => ({ ...row, isDefault: row.id === patch.selectedDefault }))
          return { ok: true as const, value: {} }
        }),
      },
    }
    const controller = new AgentPresetSectionController({
      remote,
      configForms: { get: () => form },
      locale: { bind: () => (key: keyof typeof en) => en[key] },
    } as never)

    await controller.reconcileCodingTools(() => true)
    expect(remote.settings.update).toHaveBeenCalledExactlyOnceWith(
      'agent-preset-registry',
      { selectedDefault: 'super-agent' },
      9,
    )
    expect(controller.store.getSnapshot().rows.find(row => row.isDefault)?.id).toBe('super-agent')
  })
})
