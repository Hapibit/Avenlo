// @vitest-environment jsdom
/** First-run DeepSeek prompt behavior over the shared Models join. */
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { allowAllAccess, bindSnapshotSelector, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { DeepSeekOnboardingDialog } from '../src/client/DeepSeekOnboardingDialog.tsx'
import type { DeepSeekOnboardingDialogProps } from '../src/client/DeepSeekOnboardingDialog.tsx'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(() => {
  cleanup()
  document.getElementById('root')?.remove()
})

/** Credentials answers over the Remote carrier, which has no envelope. */
function remoteOk<T>(value: T) {
  return { ok: true as const, value }
}
function remoteFail(message: string) {
  return { ok: false as const, error: new RemoteError('gateway/internal', message, {}) }
}

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string().pattern(/^https:\/\//),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']),
  defaultContextWindow: Schema.number().step(1).min(1),
  models: Schema.array(Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    description: Schema.string(),
    contextWindow: Schema.number().step(1).min(1),
  })),
})

type AttentionSnapshot = Parameters<Parameters<DeepSeekOnboardingDialogProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: DeepSeekOnboardingDialogProps['useSessionStatus'] = selector => selector(noAttention)

function deepSeekNamespace(apiKeyEnv: string | null): SettingsNamespaceView {
  const value = apiKeyEnv === null ? {} : { apiKeyEnv }
  return {
    ns: 'llm-deepseek',
    schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
    value,
    base: value,
    user: {},
    autoGenerate: true, applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function piAiNamespace(apiKeyEnv = 'DASHSCOPE_API_KEY'): SettingsNamespaceView {
  return {
    ns: 'llm-pi-ai',
    schema: JSON.parse(JSON.stringify(Schema.object({
      providers: Schema.dict(Schema.object({
        apiKeyEnv: Schema.string().role('credential-ref'),
      })),
    }).toJSON())) as JsonValue,
    value: { providers: { 'aliyun-bailian': { apiKeyEnv } } },
    base: { providers: { 'aliyun-bailian': { apiKeyEnv } } },
    user: {},
    autoGenerate: true, applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function harness(options: {
  provider?: boolean
  providerSettingsNs?: string
  providerActive?: boolean
  settingsNamespace?: boolean
  apiKeyEnv?: string | null
  configured?: () => boolean
  credential?: { source?: string; writable: boolean }
  describeFailure?: string
  settingsWritable?: boolean
  providersFailure?: string
  setFailure?: string
  bailian?: boolean | { active?: boolean; configured?: boolean; writable?: boolean; apiKeyEnv?: string }
  includeSetDefaultModel?: boolean
} = {}) {
  if (document.getElementById('root') === null) {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
  }
  let fileConfigured = false
  let bailianConfigured = typeof options.bailian === 'object' ? options.bailian.configured === true : false
  const configured = options.configured ?? (() => fileConfigured)
  const apiKeyEnv = options.apiKeyEnv === undefined ? 'DEEPSEEK_API_KEY' : options.apiKeyEnv
  const bailianConfig = options.bailian === true
    ? {}
    : typeof options.bailian === 'object' ? options.bailian : undefined
  const bailianApiKeyEnv = bailianConfig?.apiKeyEnv ?? 'DASHSCOPE_API_KEY'
  const mutate = vi.fn(() => Promise.resolve(remoteOk(deepSeekNamespace(apiKeyEnv))))
  const set = vi.fn((ref: string, _value: string) => {
    if (options.setFailure !== undefined) return Promise.resolve(remoteFail(options.setFailure))
    if (ref === bailianApiKeyEnv) bailianConfigured = true
    else fileConfigured = true
    return Promise.resolve(remoteOk(undefined))
  })
  const setDefaultModel = vi.fn(async (_selection: { provider: string; model: string }) => remoteOk(undefined))
  const face = {
    llm: {
      listProviders: () => {
        if (options.providersFailure !== undefined) return Promise.resolve(remoteFail(options.providersFailure))
        const list = [
          ...(options.provider === false || options.providerActive === false
            ? []
            : [{ id: 'deepseek-official', name: 'DeepSeek' }]),
          ...(bailianConfig !== undefined && bailianConfig.active !== false
            ? [{ id: 'aliyun-bailian', name: 'Alibaba Bailian' }]
            : []),
        ]
        return Promise.resolve(remoteOk(list))
      },
      listConfigurableProviders: () => Promise.resolve(remoteOk([
        ...(options.provider === false
          ? []
          : [{
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: options.providerSettingsNs ?? 'llm-deepseek',
            settingsPath: [],
          }]),
        ...(bailianConfig !== undefined
          ? [{
            provider: 'aliyun-bailian',
            displayName: 'Alibaba Bailian',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'aliyun-bailian'],
          }]
          : []),
      ])),
      discoverModels: () => Promise.resolve(remoteOk([])),
    },
    settings: {
      describe: () => Promise.resolve(remoteOk({
        writable: options.settingsWritable ?? true,
        hasDocument: false,
        namespaces: [
          ...(options.settingsNamespace === false ? [] : [deepSeekNamespace(apiKeyEnv)]),
          ...(bailianConfig !== undefined ? [piAiNamespace(bailianApiKeyEnv)] : []),
        ],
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
          ...(bailianConfig !== undefined
            ? {
              [bailianApiKeyEnv]: {
                configured: bailianConfigured,
                writable: bailianConfig.writable ?? true,
              },
            }
            : {}),
        }))
        : Promise.resolve(remoteFail(options.describeFailure)),
      set,
    },
  }
  const sessionRemote = {
    initializeDefaultModel: async () => ({ ok: true, value: undefined }),
    modelCatalog: async () => remoteOk({ groups: [] }),
    ...(options.includeSetDefaultModel === false ? {} : { setDefaultModel }),
  }
  // The page plugin's context, scripted down to the namespaces it reaches.
  const ctx = { remote: { ...face, session: sessionRemote } } as never
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, new SettingsDescribeMirror(ctx))
  const openSection = vi.fn()
  const complete = vi.fn()
  const unusedHook = (() => { throw new Error('unused standard hook') }) as never
  const props: DeepSeekOnboardingDialogProps = {
    automatic: true,
    stepId: 'deepseek-official',
    complete,
    openSection,
    renderSlot: (_name, _props, options) => options?.fallback,
    useSessions: unusedHook,
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    controller,
    useModels: bindSnapshotSelector(controller.store),
    operations,
    schema: settingsSchema,
    t: key => en[key],
  }
  return {
    controller, complete, openSection, props, mutate, set, setDefaultModel,
    configure: () => { fileConfigured = true },
  }
}

describe('DeepSeekOnboardingDialog', () => {
  it('renders when the shell root is absent', async () => {
    const h = harness()
    document.getElementById('root')!.remove()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
  })

  it('loads a credential-only modal, inerts the product, and focuses the key', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
    expect(document.getElementById('root')?.inert).toBe(true)
    expect(screen.getByText(en.onboardingDescription)).toBeTruthy()
    const key = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    await waitFor(() => { expect(document.activeElement).toBe(key) })
    expect(screen.queryByText(en.customized)).toBeNull()
  })

  it('cannot be dismissed implicitly and restores the previous inert state', async () => {
    const h = harness()
    const appRoot = document.getElementById('root')!
    appRoot.inert = true
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')

    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(document.querySelector('[class*="mask"]')!)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(h.complete).not.toHaveBeenCalled()

    view.unmount()
    expect(appRoot.inert).toBe(true)
  })

  it('requires a non-blank key before Save and continue is available', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    const save = screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: '   ' } })
    expect(save.disabled).toBe(true)
    expect(screen.getByText(en.keyRequired)).toBeTruthy()
    expect(h.set).not.toHaveBeenCalled()
  })

  it('keeps the modal open and reports a refused credential write', async () => {
    for (const [options, message] of [
      [{ setFailure: 'credential was rejected' }, 'credential was rejected'],
    ] as const) {
      const h = harness(options)
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await screen.findByRole('dialog')
      fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-live' } })
      fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
      expect(await screen.findByText(message)).toBeTruthy()
      expect(screen.getByRole('dialog')).toBeTruthy()
      expect(screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave }).disabled).toBe(false)
      expect(h.complete).not.toHaveBeenCalled()
      expect(h.mutate).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('allows configure-later dismissal without opening settings', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: en.onboardingLater }))
    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).not.toHaveBeenCalled()
    expect(h.set).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
  })

  // Avenlo: secondary action in the onboarding footer routes directly to Models settings for other providers.
  it('routes the other-provider button to Models settings after completing onboarding', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: en.onboardingOtherProvider }))
    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).toHaveBeenCalledExactlyOnceWith('models')
    expect(h.set).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
  })

  it('does not block the product when DeepSeek setup is unavailable', async () => {
    for (const h of [
      harness({ describeFailure: 'credentials service is absent' }),
      harness({ credential: { writable: false } }),
      harness({ settingsWritable: false }),
      harness({ providersFailure: 'the provider directory is unavailable' }),
      harness({ providerActive: false }),
      harness({ settingsNamespace: false }),
      harness({ apiKeyEnv: null }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      expect(h.openSection).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('skips an absent adapter and an already-configured environment credential', async () => {
    for (const h of [
      harness({ provider: false }),
      harness({ providerSettingsNs: '' }),
      harness({ configured: () => true, credential: { source: 'env', writable: false } }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      view.unmount()
    }
  })

  it('closes when an external credential invalidation refreshes the shared join', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    h.configure()
    await act(async () => { await h.controller.load() })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(h.complete).toHaveBeenCalledOnce()
  })
})

it('offers account choice before reusing the existing API key editor', async () => {
  const h = harness()
  h.props.renderSlot = (_name, owner: unknown) => <button onClick={(owner as { useApiKey: () => void }).useApiKey}>Choose API key</button>
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Choose API key' })).toBeTruthy() })
  fireEvent.click(screen.getByRole('button', { name: 'Choose API key' }))
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(h.complete).not.toHaveBeenCalled()
})
it('explicit account-menu setup reuses the editor without another login choice', async () => {
  const h = harness({ configured: () => true })
  h.props.explicit = true
  const choice = vi.fn()
  h.props.renderSlot = (_name, _owner, options) => { choice(); return options?.fallback }
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(choice).not.toHaveBeenCalled()
  expect(h.complete).not.toHaveBeenCalled()
})

it('keeps explicit API key setup available when automatic onboarding is disabled', async () => {
  const h = harness()
  h.props.automatic = false
  h.props.explicit = true
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(h.complete).not.toHaveBeenCalled()
})

it('closes explicit API key dialog after saving credentials and completes cleanly when llm-deepseek row is absent', async () => {
  // 1. Explicit save completes and closes the modal immediately after ProviderEditor reports changed=true.
  const h = harness({ configured: () => true })
  h.props.automatic = false
  h.props.explicit = true
  const view = render(<DeepSeekOnboardingDialog {...h.props} />)
  await screen.findByRole('dialog')
  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-updated-explicit' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => {
    expect(h.set).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'sk-updated-explicit')
    expect(h.complete).toHaveBeenCalledOnce()
  })
  view.unmount()

  // 2. Explicit open when llm-deepseek settings namespace is absent completes instead of stalling requestedOnboarding.
  const missing = harness({ configured: () => true, settingsNamespace: false })
  missing.props.automatic = false
  missing.props.explicit = true
  const view2 = render(<DeepSeekOnboardingDialog {...missing.props} />)
  await waitFor(() => {
    expect(missing.complete).toHaveBeenCalledOnce()
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  view2.unmount()
})

it('renders a SegmentedControl when both DeepSeek and Bailian exist, resets drafts on switch, and persists Bailian default model', async () => {
  const h = harness({ bailian: true })
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await screen.findByRole('dialog')

  const deepSeekTab = screen.getByRole('tab', { name: en.onboardingProviderDeepSeek })
  const bailianTab = screen.getByRole('tab', { name: en.onboardingProviderBailian })
  expect(deepSeekTab.getAttribute('aria-selected')).toBe('true')

  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-deepseek-draft' } })
  fireEvent.click(bailianTab)
  expect(bailianTab.getAttribute('aria-selected')).toBe('true')
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).value).toBe('')

  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-bailian-live' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => {
    expect(h.set).toHaveBeenCalledWith('DASHSCOPE_API_KEY', 'sk-bailian-live')
    expect(h.setDefaultModel).toHaveBeenCalledExactlyOnceWith({
      provider: 'aliyun-bailian',
      model: 'qwen3.8-omni-flash',
    })
  })
})

it('keeps DeepSeek saves untouched, handles missing setDefaultModel gracefully, and supports Bailian-only onboarding', async () => {
  const deepSeek = harness({ bailian: true })
  deepSeek.props.explicit = true
  const view1 = render(<DeepSeekOnboardingDialog {...deepSeek.props} />)
  await screen.findByRole('dialog')
  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-ds-only' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => {
    expect(deepSeek.set).toHaveBeenCalledWith('DEEPSEEK_API_KEY', 'sk-ds-only')
    expect(deepSeek.complete).toHaveBeenCalledOnce()
  })
  expect(deepSeek.setDefaultModel).not.toHaveBeenCalled()
  view1.unmount()

  const legacy = harness({ provider: false, bailian: true, includeSetDefaultModel: false })
  legacy.props.explicit = true
  const view2 = render(<DeepSeekOnboardingDialog {...legacy.props} />)
  await screen.findByRole('dialog')
  expect(screen.queryByRole('tablist')).toBeNull()
  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-bailian-legacy' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => {
    expect(legacy.set).toHaveBeenCalledWith('DASHSCOPE_API_KEY', 'sk-bailian-legacy')
    expect(legacy.complete).toHaveBeenCalledOnce()
  })
  view2.unmount()
})
