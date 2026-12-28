// @vitest-environment jsdom
/** V-07 regressions: default access-address token masking, reveal toggle, full copy, and 8-locale parity. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  hasRemoteAccessToken,
  maskRemoteAccessToken,
  RemoteConnectionSection,
  type RemoteConnectionSectionProps,
} from '../src/client/RemoteConnectionSection.tsx'
import type { RemoteConnectionState } from '../src/client/remote-connection-controller.ts'
import type { LoginLinkState } from '../src/client/login-link-controller.ts'
import { en, zh, ja, es, fr, de, ru, pt } from '../src/client/locales.ts'
import { PairingApproval } from '../src/client/pairing-approval.ts'

afterEach(cleanup)

const ready: RemoteConnectionState = {
  deployment: {
    url: 'https://host.example/app/',
    availability: 'available',
    loginUrlAllowed: true,
    ticket: 'none',
    pollIntervalMs: 1000,
  },
  phase: 'ready',
  ticket: null,
  error: null,
  remainingSeconds: 120,
  retainDetails: false,
}

function renderSection(
  url: string | null = 'https://host.example/app/?token=secret-abc-123',
  language: 'en' | 'zh' = 'zh',
  deploymentOverrides: Partial<NonNullable<RemoteConnectionState['deployment']>> = {},
) {
  const state = createSnapshotStore<RemoteConnectionState>({
    ...ready,
    deployment: { ...ready.deployment!, ...deploymentOverrides },
  })
  const linkState = createSnapshotStore<LoginLinkState>({
    pageOrigin: 'http://192.0.2.1:3456',
    url,
    phase: 'ready',
    copied: false,
    notice: null,
    sequence: 0,
  })
  const copyLink = vi.fn()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('remoteConnection', { en, zh, ja, es, fr, de, ru, pt })
  locale.setLocale(language)
  const approval = new PairingApproval({ decidePairing: vi.fn() }, async () => {})
  onTestFinished(() => { approval.dispose() })
  const props = {
    create: vi.fn(),
    cancel: vi.fn(),
    reload: vi.fn(),
    copyLink,
    reloadLink: vi.fn(),
    dismissCopyNotice: vi.fn(),
    t: locale.bind('remoteConnection'),
    useRemoteConnection: bindSnapshotSelector(state),
    useLoginLink: bindSnapshotSelector(linkState),
    useApproval: bindSnapshotSelector(approval.state),
    useResource: vi.fn(() => ({ status: 'live', value: { requests: [], pollIntervalMs: 1000 }, failure: undefined })),
    decide: vi.fn(),
    dismiss: vi.fn(),
  } as RemoteConnectionSectionProps
  render(<RemoteConnectionSection {...props} />)
  return { copyLink, linkState }
}

describe('V-07 UI review fixes (RemoteConnectionSection token masking)', () => {
  it('masks query, semicolon, fragment, and percent-encoded token parameters without altering token-free URLs', () => {
    expect(hasRemoteAccessToken('https://host.example/?token=abc123')).toBe(true)
    expect(maskRemoteAccessToken('https://host.example/?token=abc123')).toBe('https://host.example/?token=••••••')
    expect(maskRemoteAccessToken('https://host.example/?foo=1&token=abc123&bar=2')).toBe('https://host.example/?foo=1&token=••••••&bar=2')
    expect(maskRemoteAccessToken('https://host.example/?login=qr#token=xyz')).toBe('https://host.example/?login=qr#token=••••••')
    expect(hasRemoteAccessToken('https://host.example/app/;token=abc123;bar=2')).toBe(true)
    expect(maskRemoteAccessToken('https://host.example/app/;token=abc123;bar=2')).toBe('https://host.example/app/;token=••••••;bar=2')
    expect(hasRemoteAccessToken('https://host.example/?%74oken=abc123')).toBe(true)
    expect(maskRemoteAccessToken('https://host.example/?%74oken=abc123')).toBe('https://host.example/?%74oken=••••••')
    expect(hasRemoteAccessToken('https://host.example/?foo=1;%54OKEN=abc123#end')).toBe(true)
    expect(maskRemoteAccessToken('https://host.example/?foo=1;%54OKEN=abc123#end')).toBe('https://host.example/?foo=1;%54OKEN=••••••#end')
    expect(hasRemoteAccessToken('https://host.example/app/')).toBe(false)
    expect(maskRemoteAccessToken('https://host.example/app/')).toBe('https://host.example/app/')
  })

  it('masks token by default, toggles visibility, re-masks on A->B->A URL changes, and keeps copyLink wired to full address', () => {
    const secretA = 'https://host.example/app/?token=secret-abc-123'
    const secretB = 'https://host.example/app/?token=rotated-xyz-789'
    const { copyLink, linkState } = renderSection(secretA, 'zh')
    const address = screen.getByRole('region', { name: zh.addressTitle })

    // Masked by default
    const code = address.querySelector('code')
    expect(code?.textContent).toBe('https://host.example/app/?token=••••••')
    expect(code?.getAttribute('data-token-masked')).toBe('true')
    expect(address.textContent).not.toContain('secret-abc-123')

    // Copy action remains enabled while masked
    fireEvent.click(within(address).getByRole('button', { name: zh.copyLink }))
    expect(copyLink).toHaveBeenCalledOnce()

    // Reveal token via eye toggle
    const showBtn = within(address).getByRole('button', { name: zh.showToken })
    expect(showBtn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(showBtn)
    expect(code?.textContent).toBe(secretA)
    expect(code?.getAttribute('data-token-masked')).toBeNull()
    const hideBtn = within(address).getByRole('button', { name: zh.hideToken })
    expect(hideBtn.getAttribute('aria-pressed')).toBe('true')

    // Token rotation (A -> B) automatically returns to masked preview
    act(() => { linkState.update((draft) => { draft.url = secretB }) })
    expect(code?.textContent).toBe('https://host.example/app/?token=••••••')
    expect(address.textContent).not.toContain('rotated-xyz-789')
    expect(within(address).getByRole('button', { name: zh.showToken }).getAttribute('aria-pressed')).toBe('false')

    // Returning to the previous URL (B -> A) must stay masked instead of exposing plaintext
    act(() => { linkState.update((draft) => { draft.url = secretA }) })
    expect(code?.textContent).toBe('https://host.example/app/?token=••••••')
    expect(code?.getAttribute('data-token-masked')).toBe('true')
    expect(address.textContent).not.toContain('secret-abc-123')
    expect(within(address).getByRole('button', { name: zh.showToken }).getAttribute('aria-pressed')).toBe('false')
  })

  it('omits reveal toggle when URL has no token parameter', () => {
    renderSection(null, 'en', { loginUrlAllowed: false })
    const address = screen.getByRole('region', { name: en.addressTitle })
    expect(within(address).getByText('https://host.example/app/')).toBeTruthy()
    expect(within(address).queryByRole('button', { name: en.showToken })).toBeNull()
    expect(within(address).queryByRole('button', { name: en.hideToken })).toBeNull()
  })

  it('aligns showToken/hideToken across all 8 locales and avoids legacy theme attribute selectors', () => {
    const enKeys = Object.keys(en).sort()
    for (const dict of [en, zh, ja, es, fr, de, ru, pt]) {
      expect(Object.keys(dict).sort()).toEqual(enKeys)
      expect(dict.showToken.trim().length).toBeGreaterThan(0)
      expect(dict.hideToken.trim().length).toBeGreaterThan(0)
    }
    const cssSource = readFileSync(
      resolve(import.meta.dirname, '../src/client/RemoteConnectionSection.module.css'),
      'utf8',
    )
    expect(cssSource).not.toContain('data-ds-dark-theme')
  })
})
