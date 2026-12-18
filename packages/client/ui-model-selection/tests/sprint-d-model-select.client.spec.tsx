// @vitest-environment jsdom
/**
 * Sprint D (Poteto Rule 2: RED-before-GREEN) client regression suite verifying:
 * - P1-H1: Switching models in `ModelSelect` omits `model.reasoning.defaultEffort` so adaptive routing stays unlocked
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ComponentProps } from 'react'
import type { ModelDirectoryState } from '../src/client/directory.ts'
import { ModelSelect } from '../src/client/ModelSelect.tsx'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

const t: ComponentProps<typeof ModelSelect>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key]
    ?? (commonZh as Record<string, string>)[key]
    ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const renderLabel: ComponentProps<typeof ModelSelect>['renderSlot'] = (_name, _owner, options) => options?.fallback ?? null

describe('Sprint D Client ModelSelect Poteto Regression (P1-H1)', () => {
  afterEach(() => {
    cleanup()
  })

  it('P1-H1: selecting a different reasoning-capable model does NOT pass defaultEffort in ModelSelection', async () => {
    Element.prototype.scrollIntoView = vi.fn()
    const directory = createSnapshotStore<ModelDirectoryState>({
      current: { provider: 'deepseek-official', model: 'deepseek-chat' },
      routable: true,
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek-Chat' },
          {
            id: 'deepseek-v4-flash',
            name: 'DeepSeek-V4-Flash',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
                { id: 'max', name: 'Max' },
              ],
            },
          },
        ],
      }],
      pending: null,
      failures: [],
      status: 'ready',
      error: null,
    })

    const select = vi.fn(async (selection: ModelSelection) => {
      directory.update((snap) => { snap.current = selection })
      return { ok: true as const, value: undefined }
    })

    render(
      <ModelSelect
        renderSlot={renderLabel}
        locked={false}
        available
        directory={directory}
        load={vi.fn()}
        select={select}
        t={t}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /DeepSeek-Chat/u }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /DeepSeek-V4-Flash/u }))

    await waitFor(() => {
      expect(select).toHaveBeenCalledTimes(1)
    })
    // Selecting a model MUST omit defaultEffort so adaptive routing is NOT locked!
    expect(select).toHaveBeenCalledWith({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
    })
  })
})
