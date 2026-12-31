// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
/** Single vendor-neutral eight-provider onboarding wizard behavior over the shared Models join. */
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { allowAllAccess, bindSnapshotSelector, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  ProviderOnboardingDialog,
  type ProviderOnboardingDialogProps,
} from '../src/client/DeepSeekOnboardingDialog.tsx'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(() => {
  cleanup()
  document.getElementById('root')?.remove()
})

function remoteOk<T>(value: T) {
  return { ok: true as const, value }
}
function remoteFail(message: string) {
  return { ok: false as const, error: new RemoteError('gateway/internal', message, {}) }
}

const ProviderConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string(),
})

type AttentionSnapshot = Parameters<Parameters<ProviderOnboardingDialogProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: ProviderOnboardingDialogProps['useSessionStatus'] = selector => selector(noAttention)

function nsView(ns: string, value: Record<string, JsonValue>): SettingsNamespaceView {
  return {
    ns,
    schema: JSON.parse(JSON.stringify(ProviderConfig.toJSON())) as JsonValue,
    value,
    base: {},
    user: {},
    autoGenerate: true,
    applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function harness(options: {
  provider?: boolean
  providerSettingsNs?: string
  providerActive?: boolean
  includePiAi?: boolean
  settingsNamespace?: boolean
  apiKeyEnv?: string | null
  configured?: () => boolean
  credential?: { source?: string; writable: boolean }
  describeFailure?: string
  settingsWritable?: boolean
  providersFailure?: string
  setFailure?: string
  automatic?: boolean
} = {}) {
  if (document.getElementById('root') === null) {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
  }
  let fileConfigured = false
  const configured = options.configured ?? (() => fileConfigured)
  const apiKeyEnv = options.apiKeyEnv === undefined ? 'DEEPSEEK_API_KEY' : options.apiKeyEnv
  const mutate = vi.fn((ns: string, _ops: unknown, _rev?: number) =>
    Promise.resolve(remoteOk(nsView(ns, {}))))
  const set = vi.fn((_ref: string, _value: string) => {
    if (options.setFailure !== undefined) return Promise.resolve(remoteFail(options.setFailure))
    fileConfigured = true
    return Promise.resolve(remoteOk(undefined))
  })
  const namespaces: SettingsNamespaceView[] = []
  if (options.settingsNamespace !== false) {
    namespaces.push(nsView('llm-deepseek', apiKeyEnv === null ? {} : { apiKeyEnv }))
  }
  if (options.includePiAi) {
    namespaces.push(nsView('llm-pi-ai', { providers: {} }))
  }
  const face = {
    llm: {
      listProviders: () => {
        if (options.providersFailure !== undefined) return Promise.resolve(remoteFail(options.providersFailure))
        return Promise.resolve(remoteOk(
          options.provider === false || options.providerActive === false
            ? []
            : [{ id: 'deepseek-official', name: 'DeepSeek' }],
        ))
      },
      listConfigurableProviders: () => Promise.resolve(remoteOk(
        options.provider === false
          ? []
          : [{
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: options.providerSettingsNs ?? 'llm-deepseek',
            settingsPath: [],
          }],
      )),
      discoverModels: () => Promise.resolve(remoteOk([])),
    },
    settings: {
      describe: () => Promise.resolve(remoteOk({
        writable: options.settingsWritable ?? true,
        hasDocument: false,
        namespaces,
      })),
      mutate,
    },
    credentials: {
      describe: () => options.describeFailure === undefined
        ? Promise.resolve(remoteOk({
          DEEPSEEK_API_KEY: {
            configured: configured(),
            ...configured() && options.credential?.source !== undefined
              ? { source: options.credential.source }
              : {},
            writable: options.credential?.writable ?? true,
          },
        }))
        : Promise.resolve(remoteFail(options.describeFailure)),
      set,
    },
  }
  const ctx = { remote: { ...face, models: { initializeDefaultModel: async () => ({ ok: true, value: undefined }) } } } as never
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, new SettingsDescribeMirror(ctx))
  const openSection = vi.fn()
  const complete = vi.fn()
  const unusedHook = (() => { throw new Error('unused standard hook') }) as never
  const automatic = createSnapshotStore(options.automatic ?? true)
  const props: ProviderOnboardingDialogProps = {
    stepId: 'provider-onboarding',
    complete,
    openSection,
    renderSlot: (_name, _props, opts) => opts?.fallback,
    useSessions: unusedHook,
    useSessionStatus,
    usePanelInfo,
    useSessionRetainInfo: () => undefined,
    useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
    controller,
    useModels: bindSnapshotSelector(controller.store),
    useAutomatic: bindSnapshotSelector(automatic),
    operations,
    schema: settingsSchema,
    t: key => en[key],
  }
  return {
    automatic, controller, complete, openSection, props, mutate, set,
    configure: () => { fileConfigured = true },
  }
}

describe('ProviderOnboardingDialog', () => {
  it('renders all eight equal-parity providers in neutral order, inerts the root, and focuses the input', async () => {
    const h = harness({ includePiAi: true })
    render(<ProviderOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
    expect(document.getElementById('root')?.inert).toBe(true)
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(8)
    expect(radios.map(el => el.id)).toEqual([
      'onboarding-provider-anthropic',
      'onboarding-provider-bailian',
      'onboarding-provider-deepseek',
      'onboarding-provider-gemini',
      'onboarding-provider-openai',
      'onboarding-provider-zhipu',
      'onboarding-provider-ollama',
      'onboarding-provider-custom',
    ])
    expect(screen.getByText(en.onboardingDescription)).toBeTruthy()
    const key = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    await waitFor(() => { expect(document.activeElement).toBe(key) })
  })

  it('saves keyless local Ollama via writeSettings without calling storeCredential', async () => {
    const h = harness({ includePiAi: true })
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('radio', { name: en.onboardingProviderOllama }))
    fireEvent.click(screen.getByRole('button', { name: en.onboardingStartChatting }))
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.mutate).toHaveBeenCalledWith(
      'llm-pi-ai',
      [
        { op: 'set', path: ['providers', 'ollama', 'baseURL'], value: 'http://127.0.0.1:11434/v1' },
        { op: 'set', path: ['providers', 'ollama', 'api'], value: 'openai-completions' },
      ],
      0,
    )
    expect(h.set).not.toHaveBeenCalled()
  })

  it('saves cloud provider credentials (e.g. OpenAI) without invoking dead analytics and completes directly into chat', async () => {
    const h = harness({ includePiAi: true })
    const track = vi.fn()
    render(<ProviderOnboardingDialog {...h.props} track={track} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('radio', { name: en.onboardingProviderOpenai }))
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-openai-live' } })
    fireEvent.click(screen.getByRole('button', { name: en.onboardingStartChatting }))
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.mutate).toHaveBeenCalledWith(
      'llm-pi-ai',
      [{ op: 'set', path: ['providers', 'openai', 'apiKeyEnv'], value: 'OPENAI_API_KEY' }],
      0,
    )
    expect(h.set).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-openai-live')
    expect(track).not.toHaveBeenCalled()
  })

  it('cannot be dismissed implicitly and restores the previous inert state', async () => {
    const h = harness()
    const appRoot = document.getElementById('root')!
    appRoot.inert = true
    const view = render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(document.querySelector('[class*="mask"]')!)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(h.complete).not.toHaveBeenCalled()
    view.unmount()
    expect(appRoot.inert).toBe(true)
  })

  it('keeps the modal open and retains draft after a refused credential write', async () => {
    const h = harness({ setFailure: 'credential was rejected' })
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-live' } })
    fireEvent.click(screen.getByRole('button', { name: en.onboardingStartChatting }))
    expect(await screen.findByText('credential was rejected')).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).value).toBe('sk-live')
    expect(h.complete).not.toHaveBeenCalled()
  })

  it('clears the entered API key when switching providers so credentials cannot cross-submit', async () => {
    const h = harness({ includePiAi: true })
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    const keyInput = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    fireEvent.change(keyInput, { target: { value: 'sk-anthropic-secret' } })
    expect(keyInput.value).toBe('sk-anthropic-secret')
    fireEvent.click(screen.getByRole('radio', { name: en.onboardingProviderOpenai }))
    expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).value).toBe('')
  })

  it('skips re-writing settings when retrying after a failed credential store', async () => {
    const h = harness({ includePiAi: true })
    h.set
      .mockResolvedValueOnce(remoteFail('credential store offline'))
      .mockResolvedValueOnce(remoteOk(undefined))
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('radio', { name: en.onboardingProviderOpenai }))
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-openai-retry' } })
    fireEvent.click(screen.getByRole('button', { name: en.onboardingStartChatting }))
    expect(await screen.findByText('credential store offline')).toBeTruthy()
    expect(h.mutate).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.onboardingStartChatting }))
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.mutate).toHaveBeenCalledTimes(1)
    expect(h.set).toHaveBeenCalledTimes(2)
  })

  it('keeps keyboard focus on the provider radio group when navigating with arrow keys', async () => {
    const h = harness({ includePiAi: true })
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    const zhipu = screen.getByRole('radio', { name: en.onboardingProviderZhipu })
    zhipu.focus()
    fireEvent.keyDown(zhipu, { key: 'ArrowRight' })
    const ollama = screen.getByRole('radio', { name: en.onboardingProviderOllama })
    expect(ollama.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(ollama)
  })

  it('allows configure-later dismissal without opening settings', async () => {
    const h = harness()
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: en.onboardingLater }))
    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).not.toHaveBeenCalled()
    expect(h.set).not.toHaveBeenCalled()
  })

  it('does not block the workspace when setup is unavailable or already configured', async () => {
    for (const h of [
      harness({ describeFailure: 'credentials service is absent' }),
      harness({ credential: { writable: false } }),
      harness({ settingsWritable: false }),
      harness({ providersFailure: 'the provider directory is unavailable' }),
      harness({ providerActive: false }),
      harness({ settingsNamespace: false }),
      harness({ provider: false }),
      harness({ providerSettingsNs: '' }),
      harness({ configured: () => true, credential: { source: 'env', writable: false } }),
    ]) {
      const view = render(<ProviderOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      view.unmount()
    }
  })

  it('closes immediately when an external update marks any provider ready (e.g. Desktop first run)', async () => {
    const h = harness()
    render(<ProviderOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    h.configure()
    await act(async () => { await h.controller.load() })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(h.complete).toHaveBeenCalledOnce()
  })

  it('completes without loading when automatic onboarding is off at mount, and allows explicit reopen', async () => {
    const off = harness({ automatic: false })
    const load = vi.spyOn(off.controller, 'load')
    const { container, unmount } = render(<ProviderOnboardingDialog {...off.props} />)
    expect(container.innerHTML).toBe('')
    expect(off.complete).toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    unmount()

    const explicit = harness({ automatic: false, configured: () => true })
    explicit.props.explicit = true
    render(<ProviderOnboardingDialog {...explicit.props} />)
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(explicit.complete).not.toHaveBeenCalled()
  })
})
