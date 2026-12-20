// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as nodeSupportPlugin from '../src/index.ts'
import * as supportPlugin from '../src/client/index.ts'
import { SupportMenu, type SupportMenuProps } from '../src/client/SupportMenu.tsx'
import { en, zh, type SupportKey } from '../src/client/locales.ts'

const globals = {} as GlobalStandardProps

function makeTranslator(dict: Record<SupportKey, string>): SupportMenuProps['t'] {
  return (key, params) => {
    let text = dict[key as SupportKey] ?? key
    if (params !== undefined) {
      for (const [paramKey, value] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(value))
      }
    }
    return text
  }
}

function renderMenu(
  overrides: Partial<SupportMenuProps> = {},
  dict: Record<SupportKey, string> = zh,
) {
  const openSettings = overrides.openSettings ?? vi.fn()
  const openOnboarding = overrides.openOnboarding ?? vi.fn()
  const props: SupportMenuProps = {
    ...globals,
    wide: true,
    settingsOpen: false,
    openSettings,
    openOnboarding,
    t: makeTranslator(dict),
    ...overrides,
  }
  const view = render(<SupportMenu {...props} />)
  return { ...view, openSettings, openOnboarding }
}

describe('@deepseek-ai/dsh-client-ui-avenlo-support', () => {
  beforeEach(() => {
    vi.stubEnv('DSH_CLIENT_VERSION', '0.2.1-test')
    vi.stubGlobal('screen', { width: 1440, height: 900 })
    vi.stubGlobal('devicePixelRatio', 2)
  })

  afterEach(() => {
    cleanup()
    document.documentElement.lang = ''
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('node entry apply is a safe no-op and client plugin keeps strict runtime exports', async () => {
    expect(() => { nodeSupportPlugin.apply() }).not.toThrow()
    expect(Object.keys(supportPlugin).sort()).toEqual(['apply', 'inject'])

    const ctx = new Context()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'settings.launcher': { kind: 'single', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin(supportPlugin)
    await fiber
    try {
      const entries = ctx.slots.entries('settings.launcher')
      expect(entries).toHaveLength(1)
      expect(entries[0]?.component).toBe(SupportMenu)
      expect(entries[0]?.locale).toBe('avenlo.support')
      const injected = entries[0]?.inject?.() as { hooks?: { activeLocale?: { getSnapshot: () => string | undefined } } } | undefined
      expect(injected?.hooks?.activeLocale?.getSnapshot()).toBe('en')
      ctx.locale.setLocale('zh')
      expect(injected?.hooks?.activeLocale?.getSnapshot()).toBe('zh')
      const bound = ctx.locale.bind('avenlo.support')
      expect(bound('trigger')).toBe(zh.trigger)
    } finally {
      await fiber.dispose()
    }
    expect(ctx.slots.entries('settings.launcher')).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('keeps identical zh and en locale key sets and expected Chinese labels', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(zh.trigger).toBe('设置与帮助')
    expect(zh.settings).toBe('设置')
    expect(zh.apiKey).toBe('配置 API Key')
    expect(zh.help).toBe('使用帮助')
    expect(zh.feedback).toBe('意见反馈')
    expect(zh.about).toBe('关于 Avenlo')
    expect(zh.versionFallback).toBe('开发版')
    expect(zh.diagnosticsUserAgent).toBe('设备与环境标识')
    for (const [key, value] of Object.entries(zh)) {
      expect(value.trim(), `zh.${key} must be non-empty`).not.toBe('')
    }
    for (const [key, value] of Object.entries(en)) {
      expect(value.trim(), `en.${key} must be non-empty`).not.toBe('')
    }
  })

  it('renders trigger accessibility attributes, collapses label when narrow, and displays 4 items in exact order', () => {
    const { rerender } = renderMenu({ wide: true })
    const trigger = screen.getByRole('button', { name: zh.trigger })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.textContent).toContain(zh.trigger)

    rerender(
      <SupportMenu
        {...globals}
        wide={false}
        settingsOpen={false}
        openSettings={vi.fn()}
        openOnboarding={vi.fn()}
        t={makeTranslator(zh)}
        settingsShortcut={{ keys: ['Ctrl', ','], aria: 'Control+Comma' }}
      />,
    )
    expect(trigger.textContent).toBe('')
    expect(trigger.getAttribute('aria-label')).toBe(zh.trigger)

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const items = screen.getAllByRole('menuitem')
    // Avenlo: API key shortcut removed from the launcher menu (configured under Settings -> Models).
    expect(items.map(item => item.textContent)).toEqual([
      `${zh.settings}Ctrl,`,
      zh.help,
      zh.feedback,
      zh.about,
    ])
    expect(items[0]?.getAttribute('aria-keyshortcuts')).toBe('Control+Comma')
  })

  it('selecting settings focuses trigger and calls openSettings; Escape dismisses menu', () => {
    const openSettings = vi.fn(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: zh.trigger }))
    })
    renderMenu({ openSettings })

    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.settings }))
    expect(openSettings).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('renders Help modal with shortcut when bound, omits shortcut when unbound, and restores focus on close', () => {
    const openOnboarding = vi.fn()
    renderMenu({
      openOnboarding,
      settingsShortcut: { keys: ['⌘', ','], aria: 'Meta+Comma' },
    })

    const trigger = screen.getByRole('button', { name: zh.trigger })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.help }))

    expect(screen.getByRole('dialog', { name: zh.helpTitle })).toBeTruthy()
    expect(screen.getByText(zh.helpFirstRunTitle)).toBeTruthy()
    expect(screen.getByText(zh.helpShortcutTitle)).toBeTruthy()
    expect(screen.getByText(zh.helpLocalTitle)).toBeTruthy()
    expect(screen.getByText(zh.helpShortcutBody.replace('{shortcut}', '⌘ + ,'))).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: zh.close })[0]!)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.help }))
    fireEvent.click(screen.getByRole('button', { name: zh.apiKey }))
    expect(openOnboarding).toHaveBeenCalledWith('models')
    expect(screen.queryByRole('dialog')).toBeNull()

    cleanup()
    renderMenu({
      settingsShortcut: { keys: ['Ctrl', '+', 'Alt', '+', ','], aria: 'Control+Alt+Comma' },
    })
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.help }))
    expect(screen.getByText(zh.helpShortcutBody.replace('{shortcut}', 'Ctrl + Alt + ,'))).toBeTruthy()

    cleanup()
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.help }))
    expect(screen.queryByText(zh.helpShortcutTitle)).toBeNull()
    expect(screen.getByText(zh.helpFirstRunTitle)).toBeTruthy()
    expect(screen.getByText(zh.helpLocalTitle)).toBeTruthy()
  })

  it('copies feedback + diagnostics to clipboard without fetch or window.open, and handles failure toast', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    vi.stubGlobal('navigator', {
      userAgent: 'AvenloTestBrowser/1.0',
      language: 'zh-CN',
      clipboard: { writeText },
    })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.feedback }))

    const checkbox = screen.getByRole('checkbox', { name: zh.feedbackIncludeDiagnostics }) as HTMLInputElement
    expect(checkbox.checked).toBe(true)

    const textarea = screen.getByRole('textbox', { name: zh.feedbackTextareaAria })
    fireEvent.change(textarea, { target: { value: '输入框快捷键偶发失效' } })
    fireEvent.click(screen.getByRole('button', { name: zh.feedbackCopy }))

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce()
    })
    const copied = writeText.mock.calls[0]?.[0] ?? ''
    expect(copied).toContain('输入框快捷键偶发失效')
    expect(copied).toContain('0.2.1-test')
    expect(copied).toContain('AvenloTestBrowser/1.0')
    expect(copied).toContain('1440x900@2')
    expect(copied).toContain('zh-CN')
    expect(screen.getByRole('alert').textContent).toContain(zh.feedbackCopied)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()

    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.feedback }))
    fireEvent.click(screen.getByRole('checkbox', { name: zh.feedbackIncludeDiagnostics }))
    fireEvent.change(screen.getByRole('textbox', { name: zh.feedbackTextareaAria }), {
      target: { value: '仅正文测试' },
    })
    fireEvent.click(screen.getByRole('button', { name: zh.feedbackCopy }))

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2)
    })
    expect(writeText.mock.calls[1]?.[0]).toBe('仅正文测试')
    expect(screen.getByRole('alert').textContent).toContain(zh.feedbackCopyFailed)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()

    // Empty draft with diagnostics disabled disables Copy; cancelling restores focus to trigger.
    fireEvent.change(screen.getByRole('textbox', { name: zh.feedbackTextareaAria }), { target: { value: '   ' } })
    const copyButton = screen.getByRole('button', { name: zh.feedbackCopy }) as HTMLButtonElement
    expect(copyButton.disabled).toBe(true)

    // Diagnostics-only copy (empty draft + checkbox checked) uses explicit diagnostics-only label & toast.
    fireEvent.click(screen.getByRole('checkbox', { name: zh.feedbackIncludeDiagnostics }))
    const diagnosticsOnlyButton = screen.getByRole('button', { name: zh.feedbackCopyDiagnosticsOnly }) as HTMLButtonElement
    expect(diagnosticsOnlyButton.disabled).toBe(false)
    fireEvent.click(diagnosticsOnlyButton)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(3)
    })
    expect(writeText.mock.calls[2]?.[0]).not.toContain(zh.feedbackBodyHeading)
    expect(writeText.mock.calls[2]?.[0]).toContain('0.2.1-test')
    expect(screen.getByRole('alert').textContent).toContain(zh.feedbackDiagnosticsCopied)
    const trigger = screen.getByRole('button', { name: zh.trigger })
    expect(document.activeElement).toBe(trigger)

    // In-flight clipboard lock and cancel/reopen cancellation guard.
    let resolveClipboard: (() => void) | undefined
    writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveClipboard = resolve }))
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.feedback }))
    fireEvent.change(screen.getByRole('textbox', { name: zh.feedbackTextareaAria }), {
      target: { value: '旧草稿' },
    })
    const lockedCopy = screen.getByRole('button', { name: zh.feedbackCopy }) as HTMLButtonElement
    fireEvent.click(lockedCopy)
    expect(lockedCopy.disabled).toBe(true)
    fireEvent.click(lockedCopy)
    expect(writeText).toHaveBeenCalledTimes(4)

    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.feedback }))
    fireEvent.change(screen.getByRole('textbox', { name: zh.feedbackTextareaAria }), {
      target: { value: '新草稿保留' },
    })
    resolveClipboard?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByRole('dialog', { name: zh.feedbackTitle })).toBeTruthy()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: zh.feedbackTextareaAria }).value).toBe('新草稿保留')

    // Unavailable clipboard API path surfaces failure toast safely.
    vi.stubGlobal('navigator', { userAgent: 'AvenloTestBrowser/1.0', language: 'zh-CN' })
    fireEvent.click(screen.getByRole('button', { name: zh.feedbackCopy }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(zh.feedbackCopyFailed)
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('renders About dialog with formatted client version and MIT attribution, and restores focus on close', () => {
    vi.stubEnv('DSH_CLIENT_VERSION', '')
    renderMenu({}, en)
    const trigger = screen.getByRole('button', { name: en.trigger })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: en.about }))

    const dialog = screen.getByRole('dialog', { name: en.aboutTitle })
    expect(dialog.textContent).toContain('Avenlo')
    expect(dialog.textContent).toContain(`${en.diagnosticsVersion}: ${en.versionFallback}`)
    expect(dialog.textContent).toContain(en.aboutTagline)
    expect(dialog.textContent).toContain('Built on DeepSeek Harness (MIT License)')
    expect(dialog.textContent).toContain(en.aboutPrivacy)
    fireEvent.click(screen.getAllByRole('button', { name: en.close })[0]!)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    cleanup()
    vi.stubEnv('DSH_CLIENT_VERSION', '0.2.1-test')
    vi.stubEnv('DSH_CLIENT_COMMIT_HASH', 'abc1234')
    vi.stubEnv('DSH_CLIENT_GIT_DIRTY', 'true')
    renderMenu({}, zh)
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.about }))
    const zhDialog = screen.getByRole('dialog', { name: zh.aboutTitle })
    expect(zhDialog.textContent).toContain(`${zh.diagnosticsVersion}: 0.2.1-test-abc1234-dirty`)
    expect(zhDialog.textContent).toContain('基于 DeepSeek Harness（MIT 许可）二次开发')

    // Feedback diagnostics still includes formatted version metadata for bug reports.
    fireEvent.click(screen.getAllByRole('button', { name: zh.close })[0]!)
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.feedback }))
    expect(screen.getByRole('dialog', { name: zh.feedbackTitle }).textContent).toContain('0.2.1-test-abc1234-dirty')
  })

  it('prefers active app locale (hook and <html lang>) over raw navigator.language in diagnostics', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    vi.stubGlobal('navigator', {
      userAgent: 'AvenloTestBrowser/1.0',
      language: 'zh-CN',
      clipboard: { writeText },
    })

    // 1. Injected useActiveLocale hook overrides navigator.language
    renderMenu({
      useActiveLocale: <S,>(selector: (snapshot: string | undefined) => S) => selector('en'),
    }, en)
    fireEvent.click(screen.getByRole('button', { name: en.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.feedback }))
    const preview = screen.getByRole('dialog', { name: en.feedbackTitle }).textContent ?? ''
    expect(preview).toContain(`${en.diagnosticsLocale}: en`)
    expect(preview).not.toContain(`${en.diagnosticsLocale}: zh-CN`)

    fireEvent.click(screen.getByRole('button', { name: en.feedbackCopyDiagnosticsOnly }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce()
    })
    expect(writeText.mock.calls[0]?.[0]).toContain(`${en.diagnosticsLocale}: en`)

    // 2. document.documentElement.lang also takes precedence over navigator.language when hook is omitted
    cleanup()
    document.documentElement.lang = 'en-GB'
    renderMenu({}, en)
    fireEvent.click(screen.getByRole('button', { name: en.trigger }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.feedback }))
    const docPreview = screen.getByRole('dialog', { name: en.feedbackTitle }).textContent ?? ''
    expect(docPreview).toContain(`${en.diagnosticsLocale}: en-GB`)
    expect(docPreview).not.toContain(`${en.diagnosticsLocale}: zh-CN`)
  })
})
