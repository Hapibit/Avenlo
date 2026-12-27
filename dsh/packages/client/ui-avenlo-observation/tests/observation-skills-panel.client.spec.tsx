// @vitest-environment jsdom
import assert from 'node:assert/strict'
import type { DesktopSkillRecipeView, ObservationSettingsView } from '@deepseek-ai/dsh-avenlo-observation/types'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ObservationSettingsPage,
  ObservationSkillsPanel,
  zh,
  type ObservationUiKey,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type SkillsPanelProps = ComponentProps<typeof ObservationSkillsPanel>
type SettingsPageProps = ComponentProps<typeof ObservationSettingsPage>

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, unknown>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

const SAMPLE_SKILLS: readonly DesktopSkillRecipeView[] = [
  {
    id: 'wechat-send-note',
    name: '发送微信工作通知',
    description: '打开联系人 {{recipient}} 并填入通知内容后发送。',
    parameters: ['recipient', 'message'],
    steps: [
      {
        stepIndex: 0,
        action: 'click',
        riskTier: 'R1',
        targetSelector: 'WeChat',
        elementSelector: { role: 'Edit', name: '搜索 {{recipient}}', automationId: 'search-input' },
        coords: { x: 100, y: 60 },
      },
      {
        stepIndex: 1,
        action: 'type_text',
        riskTier: 'R1',
        targetSelector: 'WeChat',
        textTemplate: '{{message}}',
      },
      {
        stepIndex: 2,
        action: 'click',
        riskTier: 'R2',
        targetSelector: 'WeChat',
        elementSelector: { role: 'Button', name: '发送' },
      },
    ],
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
  },
]

describe('ObservationSkillsPanel', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('hides the empty recipe panel after a successful retry, preserving the error action until then', async () => {
    const listDesktopSkills = vi.fn()
      .mockRejectedValueOnce(new Error('rpc timeout'))
      .mockResolvedValueOnce([])

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSkillsPanel
          t={formatZh as SkillsPanelProps['t']}
          listDesktopSkills={listDesktopSkills}
        />,
      )
    })

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(zh.skillsLoadFailed)
    const retryBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.settingsRetryButton)
    assert(retryBtn)

    await act(async () => { retryBtn.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-avenlo-skills-empty]')).not.toBeNull()
    })
    expect(listDesktopSkills).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-avenlo-skills-panel]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-skills-empty]')?.textContent).toBe(zh.skillsEmptyHint)
    expect(container.querySelector('[data-avenlo-skills-refresh]')).toBeNull()
    expect(container.querySelector('header')).toBeNull()
  })

  it('renders step timeline cards, risk tier badges, interactive parameter preview, and confirmed delete', async () => {
    let stored = [...SAMPLE_SKILLS]
    const listDesktopSkills = vi.fn(async () => [...stored])
    const getDesktopSkill = vi.fn(async (id: string) => stored.find(item => item.id === id) ?? null)
    const deleteDesktopSkill = vi.fn(async (id: string) => {
      const before = stored.length
      stored = stored.filter(item => item.id !== id)
      return { deleted: stored.length < before, skillId: id }
    })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSkillsPanel
          t={formatZh as SkillsPanelProps['t']}
          listDesktopSkills={listDesktopSkills}
          getDesktopSkill={getDesktopSkill}
          deleteDesktopSkill={deleteDesktopSkill}
        />,
      )
    })

    const card = container.querySelector('[data-avenlo-skill-card="wechat-send-note"]')
    assert(card)
    expect(card.textContent).toContain('发送微信工作通知')
    expect(card.textContent).not.toContain('{{')
    expect(card.textContent).not.toMatch(/\bR[012]\b/u)
    expect(card.getAttribute('data-avenlo-skill-card')).toBe('wechat-send-note')
    expect(card.querySelector('[data-avenlo-skill-param="recipient"]')?.textContent).toBe('recipient')
    expect(card.querySelector('[data-avenlo-skill-param="message"]')?.textContent).toBe('message')

    // Step timeline & risk tier badges render clearly without exposing raw R0/R1/R2 codes or {{param}} templates.
    const steps = card.querySelectorAll('[data-avenlo-skill-step]')
    expect(steps).toHaveLength(3)
    expect(steps[0]?.textContent).toContain(zh.skillsActionClick)
    expect(steps[0]?.querySelector('[data-avenlo-skill-risk="R1"]')?.textContent).toBe(zh.skillsRiskR1)
    expect(steps[1]?.textContent).toContain('message')
    expect(steps[1]?.textContent).not.toContain('{{message}}')
    expect(steps[2]?.querySelector('[data-avenlo-skill-risk="R2"]')?.textContent).toBe(zh.skillsRiskR2)

    // Typing preview values updates step timeline target/input previews locally.
    const recipientInput = card.querySelector<HTMLInputElement>('[data-avenlo-skill-param-input="wechat-send-note:recipient"]')
    const messageInput = card.querySelector<HTMLInputElement>('[data-avenlo-skill-param-input="wechat-send-note:message"]')
    assert(recipientInput && messageInput)
    const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    const setInputValue: unknown = valueDesc !== undefined ? Reflect.get(valueDesc, 'set') : undefined
    assert(typeof setInputValue === 'function')
    await act(async () => {
      Reflect.apply(setInputValue as (this: HTMLInputElement, val: string) => void, recipientInput, ['张三'])
      recipientInput.dispatchEvent(new Event('input', { bubbles: true }))
      Reflect.apply(setInputValue as (this: HTMLInputElement, val: string) => void, messageInput, ['构建已完成'])
      messageInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(steps[0]?.textContent).toContain('搜索 张三')
    expect(steps[1]?.textContent).toContain('构建已完成')

    // Collapse & re-expand triggers getDesktopSkill inspection refresh.
    const toggleBtn = card.querySelector<HTMLButtonElement>('[data-avenlo-skill-toggle="wechat-send-note"]')
    assert(toggleBtn)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { toggleBtn.click() })
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(card.querySelector('[data-avenlo-skill-timeline="wechat-send-note"]')).toBeNull()

    await act(async () => { toggleBtn.click() })
    expect(getDesktopSkill).toHaveBeenCalledWith('wechat-send-note', expect.any(AbortSignal))
    expect(card.querySelector('[data-avenlo-skill-timeline="wechat-send-note"]')).not.toBeNull()

    // 1-click delete opens inline confirmation; Cancel avoids deleting, Confirm removes recipe.
    const deleteBtn = card.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete="wechat-send-note"]')
    assert(deleteBtn)
    await act(async () => { deleteBtn.click() })
    const cancelBtn = card.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete-cancel="wechat-send-note"]')
    assert(cancelBtn)
    await act(async () => { cancelBtn.click() })
    expect(deleteDesktopSkill).not.toHaveBeenCalled()

    await act(async () => { card.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete="wechat-send-note"]')?.click() })
    const confirmBtn = card.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete-confirm="wechat-send-note"]')
    assert(confirmBtn)
    await act(async () => { confirmBtn.click() })

    expect(deleteDesktopSkill).toHaveBeenCalledWith('wechat-send-note', expect.any(AbortSignal))
    expect(container.querySelector('[data-avenlo-skill-card="wechat-send-note"]')).toBeNull()
    expect(container.querySelector('[data-avenlo-skills-panel]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-skills-empty]')?.textContent).toBe(zh.skillsEmptyHint)
    expect(container.querySelector('[role="status"]')?.textContent).toContain('发送微信工作通知')
  })

  it('removes ghost cards on null inspect result and surfaces inspect errors and false delete receipts cleanly', async () => {
    let inspectMode: 'null' | 'reject' | 'abort' = 'null'
    let listCalls = 0
    let triggerReset: (() => void) | undefined
    const subscribeReset = (listener: () => void): (() => void) => {
      triggerReset = listener
      return () => {
        if (triggerReset === listener) triggerReset = undefined
      }
    }
    const listDesktopSkills = vi.fn(async () => {
      listCalls += 1
      return listCalls === 1 ? [...SAMPLE_SKILLS] : [SAMPLE_SKILLS[0]!]
    })
    const getDesktopSkill = vi.fn(async () => {
      if (inspectMode === 'null') return null
      if (inspectMode === 'abort') throw new DOMException('Aborted', 'AbortError')
      throw new Error('inspect rpc failed')
    })
    const deleteDesktopSkill = vi.fn(async (id: string) => ({ deleted: false, skillId: id }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSkillsPanel
          t={formatZh as SkillsPanelProps['t']}
          listDesktopSkills={listDesktopSkills}
          getDesktopSkill={getDesktopSkill}
          deleteDesktopSkill={deleteDesktopSkill}
          subscribeReset={subscribeReset}
        />,
      )
    })

    // Collapse initially auto-expanded card so clicking expand triggers getDesktopSkill.
    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-skill-toggle="wechat-send-note"]')
    assert(toggleBtn)
    await act(async () => { toggleBtn.click() })

    // 1. Expand -> getDesktopSkill rejects -> shows readable error alert, does NOT swallow error.
    inspectMode = 'reject'
    await act(async () => { toggleBtn.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        formatZh('skillsInspectFailed', { name: '发送微信工作通知' }),
      )
    })

    // Collapse & re-expand with AbortError -> silently ignored without spurious alert.
    await act(async () => { toggleBtn.click() })
    inspectMode = 'abort'
    await act(async () => { toggleBtn.click() })

    // 2. Reconnect reset, collapse, expand with null -> evicts ghost card and shows missing feedback.
    await act(async () => { triggerReset?.() })
    await vi.waitFor(() => { expect(container.querySelector('[data-avenlo-skill-card="wechat-send-note"]')).not.toBeNull() })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-avenlo-skill-toggle="wechat-send-note"]')?.click() })
    inspectMode = 'null'
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-avenlo-skill-toggle="wechat-send-note"]')?.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-avenlo-skill-card="wechat-send-note"]')).toBeNull()
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      formatZh('skillsInspectMissing', { name: '发送微信工作通知' }),
    )

    // 3. Reconnect reset so card returns, confirm delete returning deleted: false -> shows alert & refreshes list.
    await act(async () => { triggerReset?.() })
    await vi.waitFor(() => { expect(container.querySelector('[data-avenlo-skill-card="wechat-send-note"]')).not.toBeNull() })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete="wechat-send-note"]')?.click() })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-avenlo-skill-delete-confirm="wechat-send-note"]')?.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        formatZh('skillsDeleteNotDeleted', { name: '发送微信工作通知' }),
      )
    })
    expect(listDesktopSkills.mock.calls.length).toBeGreaterThanOrEqual(4)
  })

  it('mounts cleanly inside ObservationSettingsPage when listDesktopSkills is supplied', async () => {
    const settings: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsPageProps['t']}
          getSettings={async () => settings}
          setControlEnabled={async () => settings}
          revokeAllGlobal={async () => settings}
          listDesktopSkills={async () => SAMPLE_SKILLS}
        />,
      )
    })

    const panel = container.querySelector('[data-avenlo-skills-panel]')
    expect(panel).not.toBeNull()
    expect(panel?.querySelector('[data-avenlo-skill-card="wechat-send-note"]')).not.toBeNull()
  })

  it('uses neutral loading styling and unified 桌面流程 terminology while loading', async () => {
    const deferred = Promise.withResolvers<readonly DesktopSkillRecipeView[]>()
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSkillsPanel
          t={formatZh as SkillsPanelProps['t']}
          listDesktopSkills={() => deferred.promise}
        />,
      )
    })

    const loadingStatus = container.querySelector('[role="status"]')
    expect(loadingStatus?.textContent).toBe('正在读取已保存的桌面流程…')
    expect(loadingStatus?.className).toContain('loadingNotice')
    for (const [key, copy] of Object.entries(zh)) {
      if (key.startsWith('skills')) {
        expect(copy).not.toContain('配方')
      }
    }

    await act(async () => {
      deferred.resolve([])
    })
  })
})
