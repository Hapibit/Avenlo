// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, responsiveHooks, syncedConfig, TestRemote, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { remoteDefaultResponses } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/remote-default-responses.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { apply as settingsApply, inject as settingsInject } from '@deepseek-ai/dsh-client-ui-settings/client'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply, inject } from '../src/client/index.ts'
import { DeepSeekOnboardingDialog, type DeepSeekOnboardingDialogProps } from '../src/client/DeepSeekOnboardingDialog.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { settingsSchema } from './settings-schema.client.ts'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const useSessionStatus: DeepSeekOnboardingDialogProps['useSessionStatus'] = selector => selector(new Map())

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
})

function nsView(ns: string, apiKeyEnv: string): SettingsNamespaceView {
  return {
    ns,
    schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
    value: { apiKeyEnv },
    base: { apiKeyEnv },
    user: {},
    autoGenerate: true,
    applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function buildDialogHarness(options: {
  includeDeepSeek?: boolean
  includeThirdParty?: boolean
} = {}) {
  const includeDeepSeek = options.includeDeepSeek ?? true
  const includeThirdParty = options.includeThirdParty ?? false
  const providers: Array<{ id: string; name: string }> = []
  const configurable: Array<{ provider: string; displayName: string; settingsNs: string; settingsPath: string[] }> = []
  const namespaces: SettingsNamespaceView[] = []
  const credentials: Record<string, { configured: boolean; writable: boolean }> = {}

  if (includeDeepSeek) {
    providers.push({ id: 'deepseek-official', name: 'DeepSeek' })
    configurable.push({ provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] })
    namespaces.push(nsView('llm-deepseek', 'DEEPSEEK_API_KEY'))
    credentials.DEEPSEEK_API_KEY = { configured: false, writable: true }
  }
  if (includeThirdParty) {
    providers.push({ id: 'openai', name: 'OpenAI' })
    configurable.push({ provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-openai', settingsPath: [] })
    namespaces.push(nsView('llm-openai', 'OPENAI_API_KEY'))
    credentials.OPENAI_API_KEY = { configured: false, writable: true }
  }

  const face = {
    llm: {
      listProviders: () => Promise.resolve({ ok: true as const, value: providers }),
      listConfigurableProviders: () => Promise.resolve({ ok: true as const, value: configurable }),
      discoverModels: () => Promise.resolve({ ok: true as const, value: [] }),
    },
    settings: {
      describe: () => Promise.resolve({ ok: true as const, value: { writable: true, hasDocument: false, namespaces } }),
      mutate: vi.fn(),
    },
    credentials: {
      describe: () => Promise.resolve({ ok: true as const, value: credentials }),
      set: vi.fn(),
    },
  }
  const ctx = { remote: { ...face, models: { initializeDefaultModel: async () => ({ ok: true, value: undefined }) } } } as never
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, new SettingsDescribeMirror(ctx))
  const complete = vi.fn()
  const openSection = vi.fn()
  const automatic = createSnapshotStore(true)
  const unusedHook = (() => { throw new Error('unused') }) as never
  const props: DeepSeekOnboardingDialogProps = {
    stepId: 'deepseek-official',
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
    t: key => zh[key],
  }
  return { props, complete, openSection }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop first-run model onboarding UI review fixes', () => {
  it('enables automatic onboarding and welcome notice on desktop (dshDesktop present)', async () => {
    vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
    const mock = RemoteMock.create().load(remoteDefaultResponses)
    onTestFinished(() => { mock.assertNoUnmatched() })
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    new TestRemote(ctx, {
      credentials: { describe: vi.fn(async () => ({ ok: true, value: {} })), set: vi.fn(), unset: vi.fn() },
      llm: {
        listProviders: vi.fn(async () => ({ ok: true, value: [] })),
        listConfigurableProviders: vi.fn(async () => ({ ok: true, value: [] })),
        discoverModels: vi.fn(async () => ({ ok: true, value: [] })),
      },
      settings: mock.remote.settings,
      models: { initializeDefaultModel: vi.fn(async () => ({ ok: true, value: undefined })) },
    })
    await ctx.plugin({ inject: [...settingsInject], apply: settingsApply }).await()
    ctx.slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'settings.onboarding': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    try {
      await ctx.plugin({ inject: [...inject], apply }, syncedConfig({ credentialOnboarding: true })).await()
      const entries = ctx.slots.entries('settings.onboarding')
      expect(entries.map(e => e.options.id)).toEqual(['welcome-notice', 'deepseek-official'])
      const deepSeek = entries.find(e => e.options.id === 'deepseek-official')!
      const automatic = (deepSeek.inject as () => { hooks: { automatic: ObservableSnapshot<boolean> } })().hooks.automatic
      expect(automatic.getSnapshot()).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('offers a direct button to Settings -> Models without locking users into DeepSeek official', async () => {
    const h = buildDialogHarness({ includeDeepSeek: true, includeThirdParty: true })
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog')).toBeTruthy()

    const openModelsBtn = screen.getByRole('button', { name: zh.onboardingOpenModels })
    fireEvent.click(openModelsBtn)

    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).toHaveBeenCalledExactlyOnceWith('models')
  })

  it('still shows a visible guide to Settings -> Models when DeepSeek official is absent and other providers lack keys', async () => {
    const h = buildDialogHarness({ includeDeepSeek: false, includeThirdParty: true })
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog')).toBeTruthy()

    const openModelsBtn = screen.getByRole('button', { name: zh.onboardingOpenModels })
    fireEvent.click(openModelsBtn)

    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).toHaveBeenCalledExactlyOnceWith('models')
  })

  it('keeps all 8 locale bundles complete for onboarding model settings keys', () => {
    const requiredKeys = ['onboardingOpenModels', 'onboardingAnyProviderDescription']
    for (const bundle of [en, zh, ja, es, fr, de, ru, pt] as Array<Record<string, string>>) {
      for (const key of requiredKeys) {
        expect(bundle[key], `missing ${key}`).toBeTruthy()
      }
    }
  })
})
