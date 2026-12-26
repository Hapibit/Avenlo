// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  KnowledgeOcrInspectionResult,
  KnowledgeSearchFilter,
  KnowledgeSearchResponse,
  KnowledgeStatus,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { act, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { createOcrSettings } from '../src/client/ocr-settings.ts'
import { createRerankSettings } from '../src/client/rerank-settings.ts'
import { KnowledgeSettings } from '../src/client/KnowledgeSettingsPage.tsx'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type SettingsProps = ComponentProps<typeof KnowledgeSettings>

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

const unavailableEmbedding: Pick<SettingsProps, 'embedding' | 'useEmbeddingSettings'> = {
  embedding: { edit() {}, resetField() {}, save() {}, discard() {} },
  useEmbeddingSettings: selector => selector({
    available: false,
    writable: false,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    incomplete: false,
    configured: false,
    showLocal: false,
    mode: 'lexical',
    region: 'beijing',
    bailianModel: 'text-embedding-v4',
    workspaceIds: [],
    endpoint: { text: '', invalid: false, overridden: false },
    model: { text: '', invalid: false, overridden: false },
  }),
}

function makeWorkspaceState(sessionId: ReturnType<typeof SessionId>, id = 'ws-alpha', path = '/repo/alpha') {
  return {
    items: [{
      workspaceId: brandString<WorkspaceId>(id),
      defaultEnvironmentId: brandString<EnvironmentId>(`env:${id}`),
      path,
      title: 'Alpha Workspace',
      sessionIds: [sessionId],
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle' as const,
    phase: 'ready' as const,
    error: null,
  }
}

function baseStatus(
  overrides: Omit<Partial<KnowledgeStatus>, 'raglite'> & { readonly raglite?: true | undefined } = {},
): KnowledgeStatus {
  const { raglite, ...rest } = overrides
  return {
    workspaceRoot: '/repo/alpha',
    workspaceHash: 'abcdef1234567890abcdef12',
    indexedFileCount: 3,
    ocrRequiredFiles: [],
    errorFiles: [],
    skippedLargeFiles: 0,
    totalChunks: 12,
    lastSyncedAt: '2026-11-22T10:00:00.000Z',
    ...('raglite' in overrides ? (raglite === true ? { raglite: true } : {}) : { raglite: true }),
    ...rest,
  }
}

describe('Wave 1 Knowledge UI: drag-drop upload retry, 3-backend search filters, rerank settings, and OCR diagnostics', () => {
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

  it('keeps zh and en locale dictionaries in exact key parity', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.values(zh).every(v => v.trim().length > 0)).toBe(true)
    expect(Object.values(en).every(v => v.trim().length > 0)).toBe(true)
  })

  it('supports accessible drag-and-drop import and single-file in-place retry using the retained File reference', async () => {
    const sess = SessionId('sess-upload-retry')
    const fileA = new File(['alpha bytes'], 'broken-then-fixed.pdf', { type: 'application/pdf' })
    const fileB = new File(['beta bytes'], 'already-good.md', { type: 'text/markdown' })

    let fileAAttempts = 0
    const uploadWorkspaceFile = vi.fn<SettingsProps['uploadWorkspaceFile']>(async (_wsId, file) => {
      if (file === fileA) {
        fileAAttempts += 1
        if (fileAAttempts === 1) {
          return { kind: 'rejected', code: 'knowledge/upload-failed' }
        }
        return { kind: 'saved', path: '.avenlo/knowledge/broken-then-fixed.pdf', fileStatus: 'indexed' }
      }
      return { kind: 'saved', path: '.avenlo/knowledge/already-good.md', fileStatus: 'indexed' }
    })

    const workspaceStatus = vi.fn(async () => baseStatus())
    const workspaceFiles = vi.fn(async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] }))

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={s => s(sess)}
          useWorkspaces={s => s(makeWorkspaceState(sess))}
          workspaceStatus={workspaceStatus}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          workspaceFiles={workspaceFiles}
          uploadWorkspaceFile={uploadWorkspaceFile}
          {...unavailableEmbedding}
        />,
      )
    })

    const dropZone = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.uploadDropHint)
    assert(dropZone)

    await act(async () => {
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [fileA, fileB] },
      })
      dropZone.dispatchEvent(dropEvent)
    })

    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('broken-then-fixed.pdf')
    expect(container.textContent).toContain(zh.uploadFailed)
    expect(container.textContent).toContain('.avenlo/knowledge/already-good.md')

    // Only the failed item renders an in-place retry button
    const retryButtons = [...container.querySelectorAll('button')].filter(btn => btn.textContent === zh.uploadRetryFile)
    expect(retryButtons).toHaveLength(1)

    await act(async () => {
      retryButtons[0]!.click()
    })

    // Retried ONLY fileA using the exact in-memory File reference, updating row #1 in place!
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(3)
    expect(uploadWorkspaceFile.mock.lastCall?.[1]).toBe(fileA)
    expect(container.textContent).toContain('.avenlo/knowledge/broken-then-fixed.pdf')
    expect(container.textContent).not.toContain(zh.uploadFailed)
    expect([...container.querySelectorAll('button')].filter(btn => btn.textContent === zh.uploadRetryFile)).toHaveLength(0)
  })

  it('passes pathPrefix + formats filter, displays reranked/rerankDegraded/tableHeader, and hides pathPrefix in RAGFlow mode', async () => {
    const sess = SessionId('sess-search-filter')
    const searchWorkspaceIndex = vi.fn<SettingsProps['searchWorkspaceIndex']>()
      .mockResolvedValueOnce({
        workspaceRoot: '/repo/alpha',
        autoSynced: false,
        totalHits: 1,
        retrievalMode: 'hybrid',
        reranked: true,
        hits: [{
          path: '.avenlo/knowledge/payroll.xlsx',
          format: 'xlsx',
          section: '薪资明细',
          tableHeader: '员工工号 | 姓名 | 月度津贴',
          startLine: 165,
          endLine: 165,
          score: 0.94,
          snippet: 'EMP-9165 林知夏 8840',
        }],
      } satisfies KnowledgeSearchResponse)
      .mockResolvedValueOnce({
        workspaceRoot: '/repo/alpha',
        autoSynced: false,
        totalHits: 1,
        retrievalMode: 'lexical',
        rerankDegraded: true,
        hits: [{
          path: 'report.pdf',
          format: 'pdf',
          page: 2,
          score: 0.5,
          snippet: 'Fallback excerpt',
        }],
      } satisfies KnowledgeSearchResponse)

    let currentStatus: KnowledgeStatus = baseStatus()
    root = createRoot(container)
    const render = () => act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={s => s(sess)}
          useWorkspaces={s => s(makeWorkspaceState(sess))}
          workspaceStatus={async () => currentStatus}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={searchWorkspaceIndex}
          workspaceFiles={async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] })}
          uploadWorkspaceFile={vi.fn()}
          {...unavailableEmbedding}
        />,
      )
    })

    await render()

    const queryInput = container.querySelector<HTMLInputElement>('input[type="search"]')
    const prefixInput = container.querySelector<HTMLInputElement>(`input[placeholder="${zh.searchPathPrefixPlaceholder}"]`)
    assert(queryInput && prefixInput)

    const xlsxCheckbox = [...container.querySelectorAll('label')]
      .find(label => label.textContent?.trim() === 'XLSX')
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    assert(xlsxCheckbox)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(queryInput, '林知夏')
      queryInput.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(prefixInput, ' .avenlo/knowledge/ ')
      prefixInput.dispatchEvent(new Event('input', { bubbles: true }))
      xlsxCheckbox.click()
    })

    await act(async () => {
      queryInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(searchWorkspaceIndex).toHaveBeenCalledWith(
      'ws-alpha',
      '林知夏',
      expect.any(AbortSignal),
      { pathPrefix: '.avenlo/knowledge/', formats: ['xlsx'] } satisfies KnowledgeSearchFilter,
    )
    expect(container.textContent).toContain(zh.searchModeHybrid)
    expect(container.textContent).toContain(zh.searchReranked)
    expect(container.textContent).toContain('表头：员工工号 | 姓名 | 月度津贴')

    // Switch workspace status to RAGFlow mode -> pathPrefix input must be hidden while format checkboxes remain usable!
    currentStatus = baseStatus({
      raglite: undefined,
      ragflow: {
        state: 'ready',
        datasetId: 'ds-ragflow',
        documentCount: 2,
        parsedDocumentCount: 2,
        inspectedFileCount: 2,
        fileRevision: 'rev-1',
        embeddingProvider: 'bailian',
      },
    })
    await act(async () => { root?.unmount() })
    root = createRoot(container)
    await render()

    expect(container.querySelector(`input[placeholder="${zh.searchPathPrefixPlaceholder}"]`)).toBeNull()
    const ragflowQuery = container.querySelector<HTMLInputElement>('input[type="search"]')
    const pdfCheckbox = [...container.querySelectorAll('label')]
      .find(label => label.textContent?.trim() === 'PDF')
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    assert(ragflowQuery && pdfCheckbox)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(ragflowQuery, 'Fallback')
      ragflowQuery.dispatchEvent(new Event('input', { bubbles: true }))
      pdfCheckbox.click()
    })
    await act(async () => {
      ragflowQuery.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(searchWorkspaceIndex).toHaveBeenLastCalledWith(
      'ws-alpha',
      'Fallback',
      expect.any(AbortSignal),
      { formats: ['pdf'] } satisfies KnowledgeSearchFilter,
    )
    expect(container.textContent).toContain(zh.searchRerankDegraded)
  })

  it('runs pre-save OCR diagnostics and isolates Bailian rerank workspace consent from Bailian embedding consent', async () => {
    const sess = SessionId('sess-ocr-rerank')
    const profileValue: KnowledgeProfileConfig = {
      embeddingMode: 'bailian',
      bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: ['ws-alpha'] },
    }
    const initialSnapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      status: 'ready',
      value: profileValue,
      base: {},
      user: profileValue,
      writable: true,
      revision: 7,
    }
    const store = createSnapshotStore(initialSnapshot)
    const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
    const configForm: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => store.getSnapshot(),
      subscribe: l => store.subscribe(l),
      mutate,
      set: vi.fn(),
      unset: vi.fn(),
    }
    const rerankBinding = createRerankSettings(configForm)
    const ocrBinding = createOcrSettings(configForm)

    const inspectLocalPdfOcr = vi.fn(async (
      _runtimeDir: string,
      _modelDir: string,
    ): Promise<KnowledgeOcrInspectionResult> => ({
      ready: false,
      failureReason: 'engine_init_failed',
      items: [
        { name: 'mupdf', kind: 'package', expected: '1.28.0', status: 'ok', actual: '1.28.0' },
        { name: 'onnxruntime-node', kind: 'package', expected: '1.31.1', status: 'version_mismatch', actual: '1.23.2' },
        { name: 'ppocrv5_det.onnx', kind: 'model', expected: '4826518 bytes', status: 'missing' },
      ],
    }))

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={s => s(sess)}
          useWorkspaces={s => s(makeWorkspaceState(sess))}
          workspaceStatus={async () => baseStatus()}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          workspaceFiles={async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] })}
          uploadWorkspaceFile={vi.fn()}
          {...unavailableEmbedding}
          rerank={rerankBinding.actions}
          useRerankSettings={sel => sel(
            useSyncExternalStore(l => rerankBinding.store.subscribe(l), () => rerankBinding.store.getSnapshot()),
          )}
          ocr={ocrBinding.actions}
          useOcrSettings={sel => sel(
            useSyncExternalStore(l => ocrBinding.store.subscribe(l), () => ocrBinding.store.getSnapshot()),
          )}
          inspectLocalPdfOcr={inspectLocalPdfOcr}
        />,
      )
    })

    // 1. Verify Bailian rerank starts 'off' and its workspace checkbox is UNCHECKED despite bailianEmbedding authorizing 'ws-alpha'!
    const rerankOffTab = container.querySelector<HTMLButtonElement>('#knowledge-rerank-provider-off')
    const rerankBailianTab = container.querySelector<HTMLButtonElement>('#knowledge-rerank-provider-bailian')
    assert(rerankOffTab && rerankBailianTab)
    const group = rerankOffTab.closest('details')
    const ocrGroup = container.querySelector<HTMLDetailsElement>(`details[aria-label="${zh.ocrSettingsTitle}"]`)
    const engineSummary = group?.parentElement?.closest('details')?.querySelector('summary')
    const groupSummary = group?.querySelector('summary')
    assert(group && groupSummary && ocrGroup && engineSummary)
    await act(async () => { engineSummary.click() })
    expect(group.open).toBe(false)
    expect(ocrGroup.open).toBe(false)
    await act(async () => { groupSummary.click() })
    expect(group.open).toBe(true)
    expect(ocrGroup.open).toBe(false)
    expect(rerankOffTab.getAttribute('aria-selected')).toBe('true')

    await act(async () => {
      rerankBailianTab.click()
    })

    const rerankWsCheckbox = container.querySelector<HTMLInputElement>('#knowledge-rerank-bailian-workspace')
    const rerankModelTrigger = container.querySelector<HTMLButtonElement>('#knowledge-rerank-bailian-model')
    assert(rerankWsCheckbox && rerankModelTrigger)
    expect(rerankWsCheckbox.checked).toBe(false)
    expect(container.textContent).toContain(zh.rerankBailianScope)

    await act(async () => {
      rerankModelTrigger.click()
    })
    const modelOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'gte-rerank-v2')
    assert(modelOption)
    await act(async () => {
      modelOption.click()
      rerankWsCheckbox.click()
    })
    const saveRerankBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.rerankSave)
    assert(saveRerankBtn)
    await act(async () => { saveRerankBtn.click() })

    expect(mutate).toHaveBeenCalledWith([
      {
        op: 'set',
        path: ['bailianRerank'],
        value: { region: 'beijing', model: 'gte-rerank-v2', workspaceIds: ['ws-alpha'] },
      },
      { op: 'set', path: ['rerankMode'], value: 'bailian' },
    ], 7)

    // 2. Verify pre-save OCR diagnostics button & per-item whitelist display
    const ocrSummary = ocrGroup.querySelector('summary')
    assert(ocrSummary)
    await act(async () => { ocrSummary.click() })
    expect(ocrGroup.open).toBe(true)
    expect(group.open).toBe(true)
    const rtInput = container.querySelector<HTMLInputElement>('#knowledge-ocr-runtime-directory')
    const modelInput = container.querySelector<HTMLInputElement>('#knowledge-ocr-model-directory')
    const diagBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrDiagnoseButton)
    assert(rtInput && modelInput && diagBtn)
    expect(diagBtn.disabled).toBe(true)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(rtInput, 'D:\\ocr\\runtime')
      rtInput.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(modelInput, 'D:\\ocr\\models')
      modelInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(diagBtn.disabled).toBe(false)

    await act(async () => { diagBtn.click() })
    expect(inspectLocalPdfOcr).toHaveBeenCalledExactlyOnceWith('D:\\ocr\\runtime', 'D:\\ocr\\models', expect.any(AbortSignal))
    expect(container.textContent).toContain(zh.ocrDiagnoseNotReady)
    expect(container.textContent).toContain('onnxruntime-node')
    expect(container.textContent).toContain(zh.ocrCheckVersionMismatch)
    expect(container.textContent).toContain('实际：1.23.2')
    expect(container.textContent).toContain('ppocrv5_det.onnx')
    expect(container.textContent).toContain(zh.ocrCheckMissing)

    rerankBinding.dispose()
    ocrBinding.dispose()
  })

  it('clears hidden invalid local endpoint draft when switching mode away from local and saves whole localRerank object', async () => {
    const initial: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      status: 'ready',
      value: {
        rerankMode: 'local',
        localRerank: { endpoint: 'http://127.0.0.1:9001/v1/rerank', model: 'bge-reranker-v2-m3' },
      },
      base: {},
      user: {
        rerankMode: 'local',
        localRerank: { endpoint: 'http://127.0.0.1:9001/v1/rerank', model: 'bge-reranker-v2-m3' },
      },
      writable: true,
      revision: 3,
    }
    const store = createSnapshotStore(initial)
    const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
    const form: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => store.getSnapshot(),
      subscribe: l => store.subscribe(l),
      mutate,
      set: vi.fn(),
      unset: vi.fn(),
    }
    const rerankBinding = createRerankSettings(form)
    const embBinding = createEmbeddingSettings(form)

    // Whole-object update when editing single local rerank subfield in 'local' mode.
    rerankBinding.actions.edit('model', 'bge-reranker-large')
    expect(rerankBinding.store.getSnapshot().invalid).toBe(false)
    await act(async () => {
      rerankBinding.actions.save()
      await Promise.resolve()
    })
    expect(mutate).toHaveBeenLastCalledWith([
      { op: 'set', path: ['localRerank'], value: { endpoint: 'http://127.0.0.1:9001/v1/rerank', model: 'bge-reranker-large' } },
    ], 3)

    // Stage invalid non-loopback URL, then switch mode to 'off'/'lexical': invalid MUST reset cleanly!
    rerankBinding.actions.edit('endpoint', 'https://untrusted.example.com/rerank')
    expect(rerankBinding.store.getSnapshot().invalid).toBe(true)
    rerankBinding.actions.edit('mode', 'off')
    expect(rerankBinding.store.getSnapshot().invalid).toBe(false)
    await act(async () => {
      rerankBinding.actions.save()
      await Promise.resolve()
    })
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['rerankMode'], value: 'off' }], 3)

    embBinding.actions.edit('mode', 'local')
    embBinding.actions.edit('endpoint', 'https://untrusted.example.com/emb')
    expect(embBinding.store.getSnapshot().invalid).toBe(true)
    embBinding.actions.edit('mode', 'lexical')
    expect(embBinding.store.getSnapshot().invalid).toBe(false)
    await act(async () => {
      embBinding.actions.save()
      await Promise.resolve()
    })
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['embeddingMode'], value: 'lexical' }], 3)

    rerankBinding.dispose()
    embBinding.dispose()
  })

  it('ignores unsaved Bailian embedding draft when computing embeddingAuthorized in KnowledgeSettings', async () => {
    const sess = SessionId('sess-unsaved-draft')
    const initial: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      status: 'ready',
      value: { embeddingMode: 'lexical' },
      base: {},
      user: { embeddingMode: 'lexical' },
      writable: true,
      revision: 1,
    }
    const store = createSnapshotStore(initial)
    const form: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => store.getSnapshot(),
      subscribe: l => store.subscribe(l),
      mutate: vi.fn(async () => true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embBinding = createEmbeddingSettings(form)
    const workspaceFiles = vi.fn(async () => ({
      total: 1,
      offset: 0,
      undocumentedOversizedCount: 0,
      items: [{
        path: '.avenlo/knowledge/notes.md',
        format: 'text' as const,
        size: 120,
        chunkCount: 1,
        status: 'indexed' as const,
        vectorized: false,
      }],
    }))
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={s => s(sess)}
            useWorkspaces={s => s(makeWorkspaceState(sess))}
            workspaceStatus={vi.fn(async () => baseStatus())}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            workspaceFiles={workspaceFiles}
            uploadWorkspaceFile={vi.fn()}
            embedding={embBinding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              l => embBinding.store.subscribe(l),
              () => embBinding.store.getSnapshot(),
            ))}
          />,
        )
      })
      expect(container.textContent).not.toContain(zh.embeddingBackfillHint.replace('{count}', '1'))

      // Stage unsaved Bailian authorization draft without calling save()
      await act(async () => {
        embBinding.actions.edit('mode', 'bailian')
        embBinding.actions.edit('workspaceIds', '["ws-alpha"]')
      })
      expect(embBinding.store.getSnapshot().mode).toBe('bailian')
      expect(embBinding.store.getSnapshot().savedMode).toBe('lexical')
      expect(container.textContent).not.toContain(zh.embeddingBackfillHint.replace('{count}', '1'))
    } finally {
      embBinding.dispose()
    }
  })
})
