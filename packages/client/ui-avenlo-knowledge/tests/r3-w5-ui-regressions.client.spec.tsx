// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { KnowledgeEntry, zh } from '../src/client/index.ts'
import { KnowledgeOcrSettings } from '../src/client/KnowledgeOcrSettings.tsx'
import { formatKnowledgeError } from '../src/client/locales.ts'
import { createOcrSettings } from '../src/client/ocr-settings.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type EntryProps = ComponentProps<typeof KnowledgeEntry>
type WorkspaceState = Parameters<Parameters<EntryProps['useWorkspaces']>[0]>[0]
type SessionCatalogHook = PropsRuntime<'conversation.session.header.utilities'>['useSessions']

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

function sessionCatalogHook(sessionId: EntryProps['sessionId'], cwd: string): SessionCatalogHook {
  return selector => selector({
    ids: [sessionId],
    byId: {
      [sessionId]: {
        id: sessionId,
        displayTitle: 'Session',
        cwd,
        running: false,
        retainedBy: {},
        blank: false,
        updatedAt: 0,
      },
    },
    phase: 'ready',
    projectionsBySession: {},
  })
}

function sessionHook(sessionId: EntryProps['sessionId']): EntryProps['useSession'] {
  return selector => selector({
    sessionId,
    blank: false,
    running: false,
    pendingSubmissions: [],
    subagent: null,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    historyWasPartial: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    promptError: null,
    lastAgentError: null,
    promptAttempted: true,
    awaitingFirstTurn: false,
  })
}

const emptyWorkspaces: WorkspaceState = {
  items: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

describe('R3-W5 knowledge UI state consistency, OCR error handling, and DESIGN.md invariants', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    await act(async () => { root?.unmount() })
    root = null
    container.remove()
    vi.restoreAllMocks()
  })

  it('reports uploadOcrRequired and queued status accurately in KnowledgeEntry instead of falsely claiming indexed', async () => {
    const sessionId = SessionId('r3-w5-quick-upload')
    const libId = 'lib-global-ocr'
    const status = vi.fn<EntryProps['status']>(async () => ({
      workspaceRoot: '',
      workspaceHash: 'h'.repeat(24),
      indexedFileCount: 0,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 0,
      lastSyncedAt: null,
      raglite: true as const,
      defaultLibraryId: libId,
      libraries: [{
        id: libId,
        name: '资料库',
        indexedFileCount: 0,
        totalChunks: 0,
      }],
    }))
    const uploadWorkspaceFile = vi.fn<NonNullable<EntryProps['uploadWorkspaceFile']>>()
      .mockResolvedValueOnce({ kind: 'saved', path: 'scan.pdf', fileStatus: 'ocr_required' })
      .mockResolvedValueOnce({ kind: 'saved', path: 'queued.pdf', fileStatus: 'pending' })

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, '')}
          useWorkspaces={select => select(emptyWorkspaces)}
          t={formatZh}
          status={status}
          sync={vi.fn()}
          uploadWorkspaceFile={uploadWorkspaceFile}
        />,
      )
    })

    const capsuleBtn = container.querySelector<HTMLButtonElement>('button')
    assert(capsuleBtn)
    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    assert(dialog)
    let found: HTMLInputElement | null = null
    await vi.waitFor(() => {
      found = dialog.querySelector<HTMLInputElement>('input[type="file"]')
      expect(found).not.toBeNull()
    })
    assert(found)
    const fileInput: HTMLInputElement = found

    // 1. Single OCR-required file must report uploadOcrRequired and NEVER uploadIndexed / uploadIndexedGlobal.
    const scanFile = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [scanFile], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain(zh.uploadOcrRequired)
    })
    expect(dialog.textContent).not.toContain(zh.uploadIndexed)
    expect(dialog.textContent).not.toContain(zh.uploadIndexedGlobal)

    // 2. Single pending file must report queued status rather than indexed.
    const queuedFile = new File(['%PDF'], 'queued.pdf', { type: 'application/pdf' })
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [queuedFile], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain(zh.uploadRagflowQueued)
    })
    expect(dialog.textContent).not.toContain(zh.uploadIndexed)
    expect(dialog.textContent).not.toContain(zh.uploadIndexedGlobal)
  })

  it('surfaces fetchOcrStatus failure with retry and maps inspectOcr errors via formatKnowledgeError', async () => {
    const baseProfileConfig: KnowledgeProfileConfig = {}
    const snapshot: ConfigFormSnapshot<KnowledgeProfileConfig> = {
      value: baseProfileConfig,
      status: 'ready',
      writable: true,
      revision: 1,
      user: baseProfileConfig,
      base: {},
    }
    const source = createSnapshotStore(snapshot)
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => source.getSnapshot(),
      subscribe: listener => source.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const form = createOcrSettings(profile)
    const fetchOcrStatus = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:9999'))
      .mockResolvedValueOnce({ source: 'bundled', bundledAvailable: true } as const)
    const inspectOcr = vi.fn().mockRejectedValueOnce(new Error('spawn ENOENT paddle-ocr.exe'))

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

    root = createRoot(container)
    try {
      await act(async () => { root?.render(<Harness />) })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.ocrSettingsProbeFailed)
      })
      // Must NOT disguise probe failure as unconfigured.
      expect(container.textContent).not.toContain(zh.ocrSettingsUnconfigured)
      const probeAlert = container.querySelector('[role="alert"]')?.textContent ?? ''
      expect(probeAlert).toContain(zh.ocrStatusProbeFailed)
      expect(probeAlert).toContain(zh.errorNetwork)
      expect(probeAlert).not.toContain('ECONNREFUSED')

      // Retry restores bundled ready status and clears probe alert.
      const retryBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.retryStatus)
      assert(retryBtn)
      await act(async () => { retryBtn.click() })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.ocrSettingsBundled)
      })
      expect(fetchOcrStatus).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[role="alert"]')).toBeNull()

      // inspectOcr rejection must go through formatKnowledgeError without leaking raw English error or double prefix.
      const diagnoseBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ocrDiagnoseButton)
      assert(diagnoseBtn)
      await act(async () => { diagnoseBtn.click() })
      await vi.waitFor(() => {
        expect(container.querySelector('[role="alert"]')).not.toBeNull()
      })
      const diagnoseAlert = container.querySelector('[role="alert"]')?.textContent ?? ''
      expect(diagnoseAlert).toContain(zh.errorUnexpected)
      expect(diagnoseAlert).not.toContain('spawn ENOENT')
      expect(diagnoseAlert).not.toContain('操作失败：操作失败：')
    } finally {
      form.dispose()
    }
  })

  it('formatKnowledgeError maps unmapped English errors to safe localized fallback without raw leakage', () => {
    const unexpected = formatKnowledgeError(new Error('SQLITE_BUSY: database is locked'), formatZh)
    expect(unexpected).toBe(formatZh('errorPrefix', { message: zh.errorUnexpected }))
    expect(unexpected).not.toContain('SQLITE_BUSY')

    const network = formatKnowledgeError(new Error('TypeError: Failed to fetch'), formatZh)
    expect(network).toBe(formatZh('errorPrefix', { message: zh.errorNetwork }))
    expect(network).not.toContain('Failed to fetch')

    const timeout = formatKnowledgeError(new Error('Request timed out after 5000ms'), formatZh)
    expect(timeout).toBe(formatZh('errorPrefix', { message: zh.errorTimeout }))
    expect(timeout).not.toContain('5000ms')

    const denied = formatKnowledgeError(new Error('HTTP 403 Forbidden'), formatZh)
    expect(denied).toBe(formatZh('errorPrefix', { message: zh.errorAccessDenied }))
    expect(denied).not.toContain('Forbidden')

    const chinese = formatKnowledgeError(new Error('所选目录不存在或无法访问。'), formatZh)
    expect(chinese).toBe('操作失败：所选目录不存在或无法访问。')
  })

  it('keeps KnowledgeEntry.module.css elevation and KnowledgeToolViews.module.css hover compliant with DESIGN.md', () => {
    const entryCss = readFileSync(
      resolve(process.cwd(), 'packages/client/ui-avenlo-knowledge/src/client/KnowledgeEntry.module.css'),
      'utf8',
    )
    expect(entryCss).toContain('box-shadow: var(--dsw-elevation-prominent);')
    expect(entryCss).toContain('background: var(--dsw-alias-bg-mask-3);')
    expect(entryCss).toContain('background: var(--dsw-alias-bg-layer-2);')
    expect(entryCss).toMatch(/\.citationDialog\s*\{[^}]*border:\s*0;/su)

    const toolViewsCss = readFileSync(
      resolve(process.cwd(), 'packages/client/ui-avenlo-knowledge/src/client/KnowledgeToolViews.module.css'),
      'utf8',
    )
    expect(toolViewsCss).not.toContain('text-decoration: underline')
    expect(toolViewsCss).toMatch(/\.pathButton:hover\s*\{[^}]*text-decoration:\s*none;/su)
  })
})
