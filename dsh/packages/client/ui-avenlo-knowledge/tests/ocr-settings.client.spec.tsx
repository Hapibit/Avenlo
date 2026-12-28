// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { act, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { en, zh } from '../src/client/locales.ts'
import { KnowledgeOcrSettings } from '../src/client/KnowledgeOcrSettings.tsx'
import { createOcrSettings } from '../src/client/ocr-settings.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const baseProfileConfig: KnowledgeProfileConfig = {
  localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'nomic-embed-text' },
}

const unsetSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
  value: baseProfileConfig,
  status: 'ready',
  writable: true,
  revision: 4,
  user: baseProfileConfig,
  base: {},
}

function setup(snapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = unsetSnapshot) {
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

describe('local PDF OCR settings model', () => {
  it('starts unset without mutating sibling profile keys', () => {
    const { form, mutate } = setup()
    try {
      const state = form.store.getSnapshot()
      expect(state.available).toBe(true)
      expect(state.writable).toBe(true)
      expect(state.configured).toBe(false)
      expect(state.dirty).toBe(false)
      expect(state.incomplete).toBe(false)
      expect(state.invalid).toBe(false)
      expect(state.runtimeDirectory).toEqual({ text: '', overridden: false, invalid: false })
      expect(state.modelDirectory).toEqual({ text: '', overridden: false, invalid: false })
      form.actions.save()
      expect(mutate).not.toHaveBeenCalled()
    } finally {
      form.dispose()
    }
  })

  it('rejects relative paths and control characters and blocks incomplete single-field saves', () => {
    const { form, mutate } = setup()
    try {
      for (const badPath of ['relative/runtime', './runtime', '../runtime', 'D:relative', '/opt/ocr\ninjected', 'D:\\ocr\tmodels', '/opt/ocr\0']) {
        form.actions.edit('runtimeDirectory', badPath)
        expect(form.store.getSnapshot().runtimeDirectory.invalid).toBe(true)
        expect(form.store.getSnapshot().invalid).toBe(true)
      }
      form.actions.edit('runtimeDirectory', 'D:\\avenlo-ocr\\runtime')
      expect(form.store.getSnapshot().runtimeDirectory.invalid).toBe(false)
      expect(form.store.getSnapshot().incomplete).toBe(true)
      expect(form.store.getSnapshot().invalid).toBe(true)
      form.actions.save()
      expect(mutate).not.toHaveBeenCalled()
    } finally {
      form.dispose()
    }
  })

  it.each([
    {
      label: 'Windows drive paths',
      runtimeInput: '  D:\\avenlo-ocr\\runtime  ',
      modelInput: 'C:/avenlo-ocr/models',
      expected: { runtimeDirectory: 'D:\\avenlo-ocr\\runtime', modelDirectory: 'C:/avenlo-ocr/models' },
    },
    {
      label: 'Windows UNC paths',
      runtimeInput: '\\\\fileserver\\avenlo\\runtime',
      modelInput: '\\\\fileserver\\avenlo\\models',
      expected: { runtimeDirectory: '\\\\fileserver\\avenlo\\runtime', modelDirectory: '\\\\fileserver\\avenlo\\models' },
    },
    {
      label: 'POSIX absolute paths',
      runtimeInput: '/opt/avenlo-ocr/runtime',
      modelInput: '  /opt/avenlo-ocr/models  ',
      expected: { runtimeDirectory: '/opt/avenlo-ocr/runtime', modelDirectory: '/opt/avenlo-ocr/models' },
    },
  ])('emits one atomic localPdfOcr set operation for $label', ({ runtimeInput, modelInput, expected }) => {
    const { form, mutate } = setup()
    try {
      form.actions.edit('runtimeDirectory', runtimeInput)
      form.actions.edit('modelDirectory', modelInput)
      expect(form.store.getSnapshot().incomplete).toBe(false)
      expect(form.store.getSnapshot().invalid).toBe(false)
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{
        op: 'set',
        path: ['localPdfOcr'],
        value: expected,
      }], 4)
    } finally {
      form.dispose()
    }
  })

  it('unsets localPdfOcr atomically when both configured directories are cleared', () => {
    const storedOcr = { runtimeDirectory: '/opt/avenlo-ocr/runtime', modelDirectory: '/opt/avenlo-ocr/models' }
    const configuredSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      ...unsetSnapshot,
      revision: 9,
      value: { ...baseProfileConfig, localPdfOcr: storedOcr },
      user: { ...baseProfileConfig, localPdfOcr: storedOcr },
    }
    const { form, mutate } = setup(configuredSnapshot)
    try {
      expect(form.store.getSnapshot().configured).toBe(true)
      form.actions.resetField('runtimeDirectory')
      expect(form.store.getSnapshot().incomplete).toBe(true)
      expect(form.store.getSnapshot().invalid).toBe(true)
      form.actions.save()
      expect(mutate).not.toHaveBeenCalled()

      form.actions.edit('modelDirectory', '   ')
      expect(form.store.getSnapshot().incomplete).toBe(false)
      expect(form.store.getSnapshot().invalid).toBe(false)
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'unset', path: ['localPdfOcr'] }], 9)
    } finally {
      form.dispose()
    }
  })

  it('unsets localPdfOcr when clearing user overrides over a configured base layer', () => {
    const baseOcr = { runtimeDirectory: '/opt/base-ocr/runtime', modelDirectory: '/opt/base-ocr/models' }
    const userOcr = { runtimeDirectory: '/opt/user-ocr/runtime', modelDirectory: '/opt/user-ocr/models' }
    const layeredSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      ...unsetSnapshot,
      revision: 10,
      base: { localPdfOcr: baseOcr },
      user: { ...baseProfileConfig, localPdfOcr: userOcr },
      value: { ...baseProfileConfig, localPdfOcr: userOcr },
    }
    const { form, mutate } = setup(layeredSnapshot)
    try {
      form.actions.edit('runtimeDirectory', '')
      form.actions.edit('modelDirectory', '   ')
      expect(form.store.getSnapshot().incomplete).toBe(false)
      expect(form.store.getSnapshot().invalid).toBe(false)
      expect(form.store.getSnapshot().runtimeDirectory.text).toBe(baseOcr.runtimeDirectory)
      expect(form.store.getSnapshot().modelDirectory.text).toBe(baseOcr.modelDirectory)
      form.actions.save()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'unset', path: ['localPdfOcr'] }], 10)
    } finally {
      form.dispose()
    }
  })

  it('retains a failed draft on revision conflict until discarded', async () => {
    const storedOcr = { runtimeDirectory: '/opt/avenlo-ocr/runtime', modelDirectory: '/opt/avenlo-ocr/models' }
    const configuredSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      ...unsetSnapshot,
      revision: 11,
      value: { localPdfOcr: storedOcr },
      user: { localPdfOcr: storedOcr },
    }
    const { source, form, mutate } = setup(configuredSnapshot)
    try {
      form.actions.edit('modelDirectory', '/opt/avenlo-ocr/models-v2')
      source.set({
        ...configuredSnapshot,
        revision: 12,
        value: { localPdfOcr: { ...storedOcr, modelDirectory: '/opt/avenlo-ocr/models-remote' } },
      })
      mutate.mockResolvedValueOnce(false)
      form.actions.save()
      await vi.waitFor(() => { expect(form.store.getSnapshot().failed).toBe(true) })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{
        op: 'set',
        path: ['localPdfOcr'],
        value: { runtimeDirectory: '/opt/avenlo-ocr/runtime', modelDirectory: '/opt/avenlo-ocr/models-v2' },
      }], 11)
      form.actions.discard()
      expect(form.store.getSnapshot().failed).toBe(false)
      expect(form.store.getSnapshot().modelDirectory.text).toBe('/opt/avenlo-ocr/models-remote')
    } finally {
      form.dispose()
    }
  })
})

describe('<KnowledgeOcrSettings />', () => {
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

  it('renders status, runtime hint, validation feedback, and saves atomic directories', async () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    const { source, form, mutate } = setup()
    root = createRoot(container)
    const inspectOcr = vi.fn()
    function Harness() {
      return (
        <KnowledgeOcrSettings
          t={formatZh}
          ocr={form.actions}
          inspectOcr={inspectOcr}
          useOcrSettings={selector => selector(useSyncExternalStore(
            listener => form.store.subscribe(listener),
            () => form.store.getSnapshot(),
          ))}
        />
      )
    }

    async function type(input: HTMLInputElement, value: string): Promise<void> {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }

    try {
      await act(async () => { root?.render(<Harness />) })
      expect(container.textContent).toContain(zh.ocrSettingsTitle)
      expect(container.textContent).toContain(zh.ocrSettingsUnconfigured)
      expect(container.textContent).toContain(zh.ocrHelpHint)
      expect(container.textContent).not.toContain('ppu-paddle-ocr')
      expect(container.textContent).not.toContain('PP-OCRv5')
      expect(container.textContent).toContain('同步刷新')

      const runtimeInput = container.querySelector<HTMLInputElement>('#knowledge-ocr-runtime-directory')
      const modelInput = container.querySelector<HTMLInputElement>('#knowledge-ocr-model-directory')
      const saveButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrSave)
      const inspectButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrDiagnoseButton)
      assert(runtimeInput && modelInput && saveButton && inspectButton)
      expect(saveButton.disabled).toBe(true)
      expect(saveButton.getAttribute('title')).toBe(zh.settingsSaveCleanHint)
      expect(inspectButton.disabled).toBe(true)
      expect(inspectButton.getAttribute('title')).toBe(zh.ocrDiagnoseDisabledHint)

      await type(runtimeInput, 'relative/runtime')
      expect(container.textContent).toContain(zh.ocrInvalidDirectory)
      expect(container.textContent).toContain(zh.ocrIncomplete)
      expect(saveButton.disabled).toBe(true)

      await type(runtimeInput, 'D:\\avenlo-ocr\\runtime')
      expect(container.textContent).not.toContain(zh.ocrInvalidDirectory)
      expect(container.textContent).toContain(zh.ocrIncomplete)
      expect(saveButton.disabled).toBe(true)

      await type(modelInput, 'D:\\avenlo-ocr\\models')
      expect(container.textContent).not.toContain(zh.ocrIncomplete)
      expect(saveButton.disabled).toBe(false)

      await act(async () => { saveButton.click() })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{
        op: 'set',
        path: ['localPdfOcr'],
        value: { runtimeDirectory: 'D:\\avenlo-ocr\\runtime', modelDirectory: 'D:\\avenlo-ocr\\models' },
      }], 4)

      await act(async () => {
        source.set({
          ...unsetSnapshot,
          revision: 5,
          value: {
            ...baseProfileConfig,
            localPdfOcr: { runtimeDirectory: 'D:\\avenlo-ocr\\runtime', modelDirectory: 'D:\\avenlo-ocr\\models' },
          },
          user: {
            ...baseProfileConfig,
            localPdfOcr: { runtimeDirectory: 'D:\\avenlo-ocr\\runtime', modelDirectory: 'D:\\avenlo-ocr\\models' },
          },
        })
      })
      expect(container.textContent).toContain(zh.ocrSettingsConfigured)
    } finally {
      form.dispose()
    }
  })

  it('shows built-in PP-OCRv5 ready status and enables empty-input diagnostics when fetchOcrStatus reports bundled', async () => {
    const { form } = setup()
    root = createRoot(container)
    const fetchOcrStatus = vi.fn().mockResolvedValue({ source: 'bundled', bundledAvailable: true } as const)
    const inspectOcr = vi.fn().mockResolvedValue({
      ready: true,
      elapsedMs: 12,
      items: [{ kind: 'engine', name: 'PaddleOcrService', status: 'ok', expected: 'cpu', actual: 'cpu' }],
    })
    function Harness() {
      return (
        <KnowledgeOcrSettings
          t={formatZh}
          ocr={form.actions}
          fetchOcrStatus={fetchOcrStatus}
          inspectOcr={inspectOcr}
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
      expect(container.textContent).toContain(zh.ocrSettingsBundled)
      expect(container.textContent).toContain(zh.ocrBundledHint)
      expect(container.textContent).toContain(zh.ocrAdvancedOverrideToggle)

      const section = container.querySelector<HTMLElement>(`section[aria-label="${zh.ocrSettingsTitle}"]`)
      const overrideToggle = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrAdvancedOverrideToggle)
      assert(section && overrideToggle)
      expect(container.querySelector('details')).toBeNull()
      expect(overrideToggle.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('#knowledge-ocr-runtime-directory')).toBeNull()
      await act(async () => { overrideToggle.click() })
      expect(overrideToggle.getAttribute('aria-expanded')).toBe('true')
      const runtimeInputBefore = container.querySelector<HTMLInputElement>('#knowledge-ocr-runtime-directory')
      assert(runtimeInputBefore)
      expect(container.querySelector('#knowledge-ocr-model-directory')).not.toBeNull()

      // Typing the first character must not unmount/remount the input.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(runtimeInputBefore, 'D')
        runtimeInputBefore.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(container.querySelector('#knowledge-ocr-runtime-directory')).toBe(runtimeInputBefore)
      expect(overrideToggle.getAttribute('aria-expanded')).toBe('true')

      // Backspacing to empty keeps the override section open while user is still editing.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(runtimeInputBefore, '')
        runtimeInputBefore.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(container.querySelector('#knowledge-ocr-runtime-directory')).toBe(runtimeInputBefore)
      expect(overrideToggle.getAttribute('aria-expanded')).toBe('true')

      const inspectButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrDiagnoseButton)
      assert(inspectButton)
      expect(inspectButton.disabled).toBe(false)

      await act(async () => { inspectButton.click() })
      expect(inspectOcr).toHaveBeenCalledTimes(1)
      expect(inspectOcr.mock.calls[0]?.slice(0, 2)).toEqual(['', ''])
      expect(container.textContent).toContain(zh.ocrDiagnoseReady)
    } finally {
      form.dispose()
    }
  })
})
