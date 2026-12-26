// @vitest-environment jsdom
import assert from 'node:assert/strict'
import knowledgeRemote from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type {
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
  LocalEmbeddingProbeOutcome,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { act, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { KnowledgeEmbeddingSettings } from '../src/client/KnowledgeEmbeddingSettings.tsx'
import { KnowledgeOcrSettings } from '../src/client/KnowledgeOcrSettings.tsx'
import { en, zh } from '../src/client/locales.ts'
import { mountKnowledgeUi } from '../src/client/mount.ts'
import { createOcrSettings } from '../src/client/ocr-settings.ts'
import type { KnowledgeSettingsInjected } from '../src/client/remote.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const emptyLocalSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
  value: { embeddingMode: 'local' },
  status: 'ready',
  writable: true,
  revision: 7,
  user: { embeddingMode: 'local' },
  base: {},
}

const emptyOcrSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
  value: {},
  status: 'ready',
  writable: true,
  revision: 3,
  user: {},
  base: {},
}

function setupEmbedding(snapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = emptyLocalSnapshot) {
  const source = createSnapshotStore(snapshot)
  const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
  const profile: ConfigForm<KnowledgeProfileConfig> = {
    getSnapshot: () => source.getSnapshot(),
    subscribe: listener => source.subscribe(listener),
    mutate,
    set: vi.fn(),
    unset: vi.fn(),
  }
  const form = createEmbeddingSettings(profile)
  return { source, form, mutate }
}

function setupOcr(snapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = emptyOcrSnapshot) {
  const source = createSnapshotStore(snapshot)
  const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
  const profile: ConfigForm<KnowledgeProfileConfig> = {
    getSnapshot: () => source.getSnapshot(),
    subscribe: listener => source.subscribe(listener),
    mutate,
    set: vi.fn(),
    unset: vi.fn(),
  }
  const form = createOcrSettings(profile)
  return { source, form, mutate }
}

function formatZh(key: string, params?: Readonly<Record<string, unknown>>): string {
  const dictionary: Readonly<Record<string, string>> = zh
  let text = dictionary[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function EmbeddingHarness({
  form,
  discoverLocalEmbeddings,
  testEmbeddingConnection,
}: {
  readonly form: ReturnType<typeof createEmbeddingSettings>
  readonly discoverLocalEmbeddings?: KnowledgeSettingsInjected['discoverLocalEmbeddings']
  readonly testEmbeddingConnection?: KnowledgeSettingsInjected['testEmbeddingConnection']
}) {
  return (
    <KnowledgeEmbeddingSettings
      t={formatZh}
      embedding={form.actions}
      {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
      {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
      useEmbeddingSettings={selector => selector(useSyncExternalStore(
        listener => form.store.subscribe(listener),
        () => form.store.getSnapshot(),
      ))}
    />
  )
}

describe('Windows Knowledge Base UX: local embedding discovery & Lite OCR guidance', () => {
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

  it('keeps zh and en locale keys symmetric for all local discovery and Lite OCR copy', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    const requiredKeys: readonly (keyof typeof zh)[] = [
      'embeddingScanLocal',
      'embeddingScanningLocal',
      'embeddingDiscoveryReadyHint',
      'embeddingDiscoveryCandidatesLabel',
      'embeddingDiscoveryCandidateLabel',
      'embeddingDiscoveryNoModel',
      'embeddingDiscoveryUnreachable',
      'embeddingDiscoveryRuntimeSeparator',
      'embeddingRuntimeOllama',
      'embeddingRuntimeLmStudio',
      'embeddingRuntimeOpenAiCompatible',
      'embeddingTestConnection',
      'embeddingTestingConnection',
      'embeddingTestSuccess',
      'embeddingTestFailed',
      'embeddingProbeUnsupported',
      'ocrLiteUnbundledHint',
    ]
    for (const key of requiredKeys) {
      expect(zh[key].trim().length, `zh.${key}`).toBeGreaterThan(0)
      expect(en[key].trim().length, `en.${key}`).toBeGreaterThan(0)
    }
  })

  it('scans local runtimes on click, populates endpoint and model draft from a candidate pill, and saves cleanly', async () => {
    const { form, mutate } = setupEmbedding()
    let resolveScan: ((value: readonly LocalEmbeddingProbeOutcome[]) => void) | undefined
    const discoverLocalEmbeddings = vi.fn<(signal: AbortSignal) => Promise<readonly LocalEmbeddingProbeOutcome[]>>(
      () => new Promise((resolve) => { resolveScan = resolve }),
    )

    root = createRoot(container)

    try {
      await act(async () => { root?.render(<EmbeddingHarness form={form} discoverLocalEmbeddings={discoverLocalEmbeddings} />) })
      const scanButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingScanLocal)
      assert(scanButton)
      expect(scanButton.disabled).toBe(false)

      await act(async () => { scanButton.click() })
      expect(discoverLocalEmbeddings).toHaveBeenCalledTimes(1)
      expect(scanButton.textContent).toBe(zh.embeddingScanningLocal)
      expect(scanButton.disabled).toBe(true)

      await act(async () => {
        resolveScan?.([
          {
            status: 'ready',
            runtime: 'ollama',
            baseUrl: 'http://127.0.0.1:11434',
            endpoint: 'http://127.0.0.1:11434/v1/embeddings',
            models: [
              {
                runtime: 'ollama',
                endpoint: 'http://127.0.0.1:11434/v1/embeddings',
                model: 'nomic-embed-text:latest',
                displayName: 'nomic-embed-text:latest (Ollama)',
              },
            ],
          },
          {
            status: 'ready',
            runtime: 'lmstudio',
            baseUrl: 'http://127.0.0.1:1234',
            endpoint: 'http://127.0.0.1:1234/v1/embeddings',
            models: [
              {
                runtime: 'lmstudio',
                endpoint: 'http://127.0.0.1:1234/v1/embeddings',
                model: 'text-embedding-bge-m3',
                displayName: 'text-embedding-bge-m3 (LM Studio)',
              },
            ],
          },
        ])
        await Promise.resolve()
      })

      expect(scanButton.textContent).toBe(zh.embeddingScanLocal)
      expect(scanButton.disabled).toBe(false)
      expect(container.textContent).toContain(zh.embeddingDiscoveryReadyHint)

      const ollamaPill = [...container.querySelectorAll('button')]
        .find(btn => btn.textContent === 'Ollama · nomic-embed-text:latest')
      const lmStudioPill = [...container.querySelectorAll('button')]
        .find(btn => btn.textContent === 'LM Studio · text-embedding-bge-m3')
      assert(ollamaPill && lmStudioPill)
      expect(ollamaPill.getAttribute('aria-pressed')).toBe('false')
      expect(lmStudioPill.getAttribute('aria-pressed')).toBe('false')

      await act(async () => { ollamaPill.click() })

      const endpointInput = container.querySelector<HTMLInputElement>('#knowledge-embedding-endpoint')
      const modelInput = container.querySelector<HTMLInputElement>('#knowledge-embedding-model')
      const saveButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingSave)
      assert(endpointInput && modelInput && saveButton)
      expect(endpointInput.value).toBe('http://127.0.0.1:11434/v1/embeddings')
      expect(modelInput.value).toBe('nomic-embed-text:latest')
      expect(ollamaPill.getAttribute('aria-pressed')).toBe('true')
      expect(lmStudioPill.getAttribute('aria-pressed')).toBe('false')
      expect(saveButton.disabled).toBe(false)

      await act(async () => { lmStudioPill.click() })
      expect(endpointInput.value).toBe('http://127.0.0.1:1234/v1/embeddings')
      expect(modelInput.value).toBe('text-embedding-bge-m3')
      expect(lmStudioPill.getAttribute('aria-pressed')).toBe('true')
      expect(ollamaPill.getAttribute('aria-pressed')).toBe('false')

      await act(async () => { saveButton.click() })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([
        { op: 'set', path: ['localEmbedding', 'endpoint'], value: 'http://127.0.0.1:1234/v1/embeddings' },
        { op: 'set', path: ['localEmbedding', 'model'], value: 'text-embedding-bge-m3' },
      ], 7)
    } finally {
      form.dispose()
    }
  })

  it('shows actionable pull guidance when a local runtime is reachable without embedding models', async () => {
    const { form } = setupEmbedding()
    const discoverLocalEmbeddings = vi.fn<(signal: AbortSignal) => Promise<readonly LocalEmbeddingProbeOutcome[]>>()
      .mockResolvedValue([
        {
          status: 'reachable-no-embedding-model',
          runtime: 'ollama',
          baseUrl: 'http://127.0.0.1:11434',
          endpoint: 'http://127.0.0.1:11434/v1/embeddings',
          discoveredModels: ['qwen3:8b'],
        },
        {
          status: 'unreachable',
          runtime: 'lmstudio',
          baseUrl: 'http://127.0.0.1:1234',
          reason: 'ECONNREFUSED',
        },
      ])

    root = createRoot(container)

    try {
      await act(async () => { root?.render(<EmbeddingHarness form={form} discoverLocalEmbeddings={discoverLocalEmbeddings} />) })
      const scanButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingScanLocal)
      assert(scanButton)

      await act(async () => {
        scanButton.click()
        await Promise.resolve()
      })

      const expectedHint = formatZh('embeddingDiscoveryNoModel', { runtimes: zh.embeddingRuntimeOllama })
      expect(container.textContent).toContain(expectedHint)
      expect(container.querySelector('[role="group"]')).toBeNull()
    } finally {
      form.dispose()
    }
  })

  it('shows friendly unreachable message and aborts in-flight scan on unmount or mode switch', async () => {
    const { form } = setupEmbedding()
    const observedSignals: AbortSignal[] = []
    let callCount = 0
    const discoverLocalEmbeddings = vi.fn<(signal: AbortSignal) => Promise<readonly LocalEmbeddingProbeOutcome[]>>(
      (signal) => {
        observedSignals.push(signal)
        callCount += 1
        if (callCount === 1) {
          return Promise.resolve([
            {
              status: 'unreachable',
              runtime: 'ollama',
              baseUrl: 'http://127.0.0.1:11434',
              reason: 'ECONNREFUSED',
            },
            {
              status: 'unreachable',
              runtime: 'lmstudio',
              baseUrl: 'http://127.0.0.1:1234',
              reason: 'ECONNREFUSED',
            },
          ])
        }
        return new Promise<readonly LocalEmbeddingProbeOutcome[]>(() => undefined)
      },
    )

    root = createRoot(container)

    try {
      await act(async () => { root?.render(<EmbeddingHarness form={form} discoverLocalEmbeddings={discoverLocalEmbeddings} />) })
      const scanButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingScanLocal)
      assert(scanButton)

      await act(async () => {
        scanButton.click()
        await Promise.resolve()
      })
      expect(container.textContent).toContain(zh.embeddingDiscoveryUnreachable)

      await act(async () => { scanButton.click() })
      expect(observedSignals[1]?.aborted).toBe(false)

      await act(async () => { form.actions.edit('mode', 'bailian') })
      expect(observedSignals[1]?.aborted).toBe(true)
      expect([...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingScanLocal)).toBeUndefined()

      await act(async () => { form.actions.edit('mode', 'local') })
      const scanButtonAgain = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingScanLocal)
      assert(scanButtonAgain)
      await act(async () => { scanButtonAgain.click() })
      expect(observedSignals[2]?.aborted).toBe(false)

      act(() => { root?.unmount() })
      root = undefined
      expect(observedSignals[2]?.aborted).toBe(true)
    } finally {
      form.dispose()
    }
  })

  it('displays Lite Windows OCR guidance callout only when unconfigured and host reports source=none without bundled runtime', async () => {
    const { source, form } = setupOcr()
    const fetchOcrStatus = vi.fn().mockResolvedValue({ source: 'none', bundledAvailable: false } as const)

    root = createRoot(container)
    function Harness() {
      return (
        <KnowledgeOcrSettings
          t={formatZh}
          ocr={form.actions}
          fetchOcrStatus={fetchOcrStatus}
          useOcrSettings={selector => selector(useSyncExternalStore(
            listener => form.store.subscribe(listener),
            () => form.store.getSnapshot(),
          ))}
        />
      )
    }

    try {
      await act(async () => { root?.render(<Harness />) })
      await act(async () => { await Promise.resolve() })

      expect(fetchOcrStatus).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain(zh.ocrLiteUnbundledHint)
      expect(container.querySelector('#knowledge-ocr-runtime-directory')).not.toBeNull()
      expect(container.querySelector('#knowledge-ocr-model-directory')).not.toBeNull()

      await act(async () => {
        source.set({
          ...emptyOcrSnapshot,
          revision: 4,
          value: {
            localPdfOcr: {
              runtimeDirectory: 'D:\\avenlo-ocr\\runtime',
              modelDirectory: 'D:\\avenlo-ocr\\models',
            },
          },
          user: {
            localPdfOcr: {
              runtimeDirectory: 'D:\\avenlo-ocr\\runtime',
              modelDirectory: 'D:\\avenlo-ocr\\models',
            },
          },
        })
        await Promise.resolve()
      })

      expect(container.textContent).not.toContain(zh.ocrLiteUnbundledHint)
      expect(container.textContent).toContain(zh.ocrSettingsConfigured)
    } finally {
      form.dispose()
    }
  })

  it('wires discoverLocalEmbeddings in mountKnowledgeUi and falls back to [] on older hosts', async () => {
    interface FakeMountContext {
      readonly remote: {
        readonly $mount: () => Promise<() => Promise<void>>
        readonly avenloKnowledge: Readonly<Record<string, unknown>>
      }
      readonly fileUpload: Readonly<Record<string, never>>
      readonly locale: {
        readonly register: () => () => void
        readonly bind: () => (key: string) => string
      }
      readonly uiSession: {
        readonly adapter: {
          readonly current: {
            readonly getSnapshot: () => { readonly key: string }
            readonly subscribe: () => () => void
          }
        }
      }
      readonly configForms: {
        readonly get: () => {
          readonly getSnapshot: () => ConfigFormSnapshot<KnowledgeProfileConfig>
          readonly subscribe: () => () => void
          readonly mutate: () => unknown
        }
      }
      readonly slots: {
        readonly inject: (_name: string, fn: () => unknown) => unknown
        readonly register: (options: { readonly id?: string; readonly inject?: () => unknown }) => () => void
      }
      readonly effect: (fn: () => unknown) => () => void
      readonly on: () => () => void
      readonly inject: (
        _deps: readonly string[],
        callback: (inner: FakeMountContext) => void,
      ) => Promise<void> & { readonly dispose: () => Promise<void> }
    }

    const createFakeCtx = (
      avenloKnowledge: Readonly<Record<string, unknown>>,
    ) => {
      const registeredInjects = new Map<string, () => unknown>()
      const fakeCtx: FakeMountContext = {
        remote: {
          $mount: vi.fn(async () => async () => {}),
          avenloKnowledge,
        },
        fileUpload: {},
        locale: {
          register: vi.fn(() => () => {}),
          bind: vi.fn(() => (key: string) => key),
        },
        uiSession: {
          adapter: {
            current: {
              getSnapshot: () => ({ key: 'sess-legacy' }),
              subscribe: () => () => {},
            },
          },
        },
        configForms: {
          get: () => ({
            getSnapshot: () => emptyLocalSnapshot,
            subscribe: () => () => {},
            mutate: vi.fn(),
          }),
        },
        slots: {
          inject: (_name: string, fn: () => unknown) => fn(),
          register: (options: { readonly id?: string; readonly inject?: () => unknown }) => {
            if (options.id !== undefined && options.inject !== undefined) {
              registeredInjects.set(options.id, options.inject)
            }
            return () => {}
          },
        },
        effect: (fn: () => unknown) => {
          fn()
          return () => {}
        },
        on: () => () => {},
        inject: (_deps: readonly string[], callback: (inner: FakeMountContext) => void) => {
          callback(fakeCtx)
          return Object.assign(Promise.resolve(), { dispose: async () => {} })
        },
      }
      return { fakeCtx, registeredInjects }
    }

    const legacy = createFakeCtx({})
    const disposeLegacy = await mountKnowledgeUi(legacy.fakeCtx as never, knowledgeRemote)
    try {
      const settingsInject = legacy.registeredInjects.get('avenlo-knowledge')
      assert(settingsInject)
      const face = settingsInject() as KnowledgeSettingsInjected
      assert(face.discoverLocalEmbeddings)
      await expect(face.discoverLocalEmbeddings(new AbortController().signal)).resolves.toEqual([])
      assert(face.testEmbeddingConnection)
      await expect(face.testEmbeddingConnection(
        { endpoint: 'http://127.0.0.1:11434', model: 'bge-m3' },
        new AbortController().signal,
      )).resolves.toEqual({
        ok: false,
        latencyMs: 0,
        error: 'embeddingProbeUnsupported',
      })
    } finally {
      await disposeLegacy()
    }

    const modernOutcomes: readonly LocalEmbeddingProbeOutcome[] = [
      {
        status: 'ready',
        runtime: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        endpoint: 'http://127.0.0.1:11434/v1/embeddings',
        models: [
          {
            runtime: 'ollama',
            endpoint: 'http://127.0.0.1:11434/v1/embeddings',
            model: 'bge-m3:latest',
            displayName: 'bge-m3:latest (Ollama)',
          },
        ],
      },
    ]
    const probeOk: EmbeddingProbeResult = {
      ok: true,
      dimensions: 1024,
      latencyMs: 45,
      endpoint: 'http://127.0.0.1:11434/v1/embeddings',
      model: 'bge-m3:latest',
    }
    const discoverRpc = vi.fn(async (_signal?: AbortSignal) => ({ ok: true as const, value: modernOutcomes }))
    const probeRpc = vi.fn(async (_req: EmbeddingProbeRequest, _signal?: AbortSignal) => ({
      ok: true as const,
      value: probeOk,
    }))
    const modern = createFakeCtx({ discoverLocalEmbeddings: discoverRpc, testEmbeddingConnection: probeRpc })
    const disposeModern = await mountKnowledgeUi(modern.fakeCtx as never, knowledgeRemote)
    try {
      const settingsInject = modern.registeredInjects.get('avenlo-knowledge')
      assert(settingsInject)
      const face = settingsInject() as KnowledgeSettingsInjected
      assert(face.discoverLocalEmbeddings)
      const controller = new AbortController()
      await expect(face.discoverLocalEmbeddings(controller.signal)).resolves.toEqual(modernOutcomes)
      expect(discoverRpc).toHaveBeenCalledExactlyOnceWith(controller.signal)

      assert(face.testEmbeddingConnection)
      const probeReq: EmbeddingProbeRequest = {
        provider: 'local',
        endpoint: 'http://127.0.0.1:11434',
        model: 'bge-m3:latest',
      }
      await expect(face.testEmbeddingConnection(probeReq, controller.signal)).resolves.toEqual(probeOk)
      expect(probeRpc).toHaveBeenCalledExactlyOnceWith(probeReq, controller.signal)
    } finally {
      await disposeModern()
    }
  })

  it('tests local and Bailian embedding connections live, renders dimensions/latency or error, and aborts on change/unmount', async () => {
    const { form } = setupEmbedding()
    let resolveProbe: ((result: EmbeddingProbeResult) => void) | undefined
    const observedSignals: AbortSignal[] = []
    const testEmbeddingConnection = vi.fn<(req: EmbeddingProbeRequest, signal: AbortSignal) => Promise<EmbeddingProbeResult>>(
      (_req, signal) => {
        observedSignals.push(signal)
        return new Promise<EmbeddingProbeResult>((resolve) => {
          resolveProbe = resolve
        })
      },
    )

    root = createRoot(container)

    try {
      await act(async () => { root?.render(<EmbeddingHarness form={form} testEmbeddingConnection={testEmbeddingConnection} />) })
      const testBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingTestConnection)
      assert(testBtn)
      expect(testBtn.disabled).toBe(true)

      await act(async () => {
        form.actions.edit('endpoint', 'http://127.0.0.1:11434/v1/embeddings')
        form.actions.edit('model', 'bge-m3')
      })
      expect(testBtn.disabled).toBe(false)

      await act(async () => { testBtn.click() })
      expect(testEmbeddingConnection).toHaveBeenCalledTimes(1)
      expect(testEmbeddingConnection.mock.calls[0]?.[0]).toEqual({
        provider: 'local',
        endpoint: 'http://127.0.0.1:11434/v1/embeddings',
        model: 'bge-m3',
      })
      expect(testBtn.textContent).toBe(zh.embeddingTestingConnection)
      expect(testBtn.disabled).toBe(true)

      await act(async () => {
        resolveProbe?.({
          ok: true,
          dimensions: 1024,
          latencyMs: 45,
          endpoint: 'http://127.0.0.1:11434/v1/embeddings',
          model: 'bge-m3',
        })
        await Promise.resolve()
      })
      expect(testBtn.textContent).toBe(zh.embeddingTestConnection)
      expect(container.textContent).toContain('连接成功 · 1024 维 · 45 ms')

      // Editing model clears stale probe success message.
      await act(async () => { form.actions.edit('model', 'nomic-embed-text') })
      expect(container.textContent).not.toContain('连接成功 · 1024 维 · 45 ms')

      // Trigger failure result.
      await act(async () => { testBtn.click() })
      await act(async () => {
        resolveProbe?.({ ok: false, latencyMs: 18, error: 'HTTP 404: model not found' })
        await Promise.resolve()
      })
      expect(container.textContent).toContain(formatZh('embeddingTestFailed', { error: 'HTTP 404: model not found' }))

      // Switch to Bailian mode and test connection against official regional endpoint.
      await act(async () => { form.actions.edit('mode', 'bailian') })
      const bailianBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingTestConnection)
      assert(bailianBtn)
      expect(bailianBtn.disabled).toBe(false)
      await act(async () => { bailianBtn.click() })
      expect(testEmbeddingConnection.mock.calls[2]?.[0]).toEqual({
        provider: 'bailian',
        endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
        model: 'text-embedding-v4',
      })
      expect(observedSignals[2]?.aborted).toBe(false)

      // Unmounting aborts the in-flight connection probe.
      act(() => { root?.unmount() })
      root = undefined
      expect(observedSignals[2]?.aborted).toBe(true)
    } finally {
      form.dispose()
    }
  })
})
