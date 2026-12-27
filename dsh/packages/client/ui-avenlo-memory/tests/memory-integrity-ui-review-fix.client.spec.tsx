// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { MemoryToolChip } from '../src/client/MemoryToolChip.tsx'
import {
  exportMemoriesToJson,
  normalizeMemoryExpiryInput,
  parseMemoryBackupJson,
} from '../src/client/memory-export.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import { useMemoryBackupActions } from '../src/client/useMemoryBackupActions.ts'
import type { EntryActionResult, MemoryPageView } from '../src/client/types.ts'
import type { ToolBlockLike } from '../src/client/toolview-locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function tZh(key: MemoryKey, params?: Record<string, string | number>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = (overrides.id ?? 'rec-1') as MemoryId
  return {
    id,
    factId: id,
    category: 'user_fact',
    text: '偏好使用严格类型检查',
    scope: { kind: 'global' },
    status: 'active',
    source: { kind: 'owner-ui', operationId: 'op-1', detail: '手动编辑', nature: 'reported' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-02T00:00:00.000Z',
    useCount: 1,
    approvedBy: 'owner-ui',
    ...overrides,
  }
}

function makePageView(records: MemoryRecord[]): MemoryPageView {
  return {
    pending: [],
    approved: records,
    preferences: [],
    pendingTotal: 0,
    approvedTotal: records.length,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: 0,
    historyPage: 0,
    evolutionPage: 0,
    pendingPages: 1,
    approvedPages: 1,
    historyPages: 1,
    evolutionPages: 1,
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
  }
}

function createFileChangeEvent(file: File): React.ChangeEvent<HTMLInputElement> {
  const input = document.createElement('input')
  input.type = 'file'
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [file],
  })
  return {
    currentTarget: input,
    target: input,
  } as React.ChangeEvent<HTMLInputElement>
}

function makeEntryProps(view: MemoryPageView, overrides: Partial<MemoryEntryProps> = {}): MemoryEntryProps {
  return {
    t: tZh as never,
    view: 'owner',
    presentation: 'page',
    useResource: (() => ({ status: 'live', value: view, failure: undefined })) as MemoryEntryProps['useResource'],
    review: vi.fn(async () => ({})),
    remember: vi.fn(async () => ({ state: 'active' as const })),
    correct: vi.fn(async () => ({ state: 'active' as const })),
    forget: vi.fn(async () => ({})),
    changeScope: vi.fn(async () => ({})),
    undo: vi.fn(async () => ({})),
    setCautious: vi.fn(async () => ({})),
    ...overrides,
  } as MemoryEntryProps
}

describe('F-04: expiry YYYY-MM-DD normalization in MemoryRecordRow & helpers', () => {
  it('normalizes YYYY-MM-DD to local end-of-day ISO and preserves full ISO strings', () => {
    const expected = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()
    expect(normalizeMemoryExpiryInput('2026-12-31')).toBe(expected)
    expect(normalizeMemoryExpiryInput(' 2026-12-31 ')).toBe(expected)
    expect(normalizeMemoryExpiryInput('2030-01-01T00:00:00.000Z')).toBe('2030-01-01T00:00:00.000Z')
    expect(normalizeMemoryExpiryInput('   ')).toBeUndefined()
    // Impossible calendar date stays un-normalized so strict ISO validation rejects it
    expect(normalizeMemoryExpiryInput('2026-02-31')).toBe('2026-02-31')
  })

  it('submits normalized local end-of-day ISO when saving 2026-12-31 in MemoryRecordRow', async () => {
    const record = makeRecord()
    const correctSpy = vi.fn(async () => ({ state: 'active' as const }))
    const cancelSpy = vi.fn()
    const expectedIso = new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()

    render(
      <ul>
        <MemoryRecordRow
          record={record}
          ready={true}
          owner={true}
          draft={{ text: '临时项目 deadline', expiry: '2026-12-31', baseText: record.text, baseExpiry: '' }}
          onCancelDraft={cancelSpy}
          t={tZh as never}
          correct={correctSpy}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={async op => op(new AbortController().signal)}
        />
      </ul>,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.saveCorrection }))

    await waitFor(() => {
      expect(correctSpy).toHaveBeenCalledTimes(1)
    })
    expect(correctSpy).toHaveBeenCalledWith(
      record.id,
      '临时项目 deadline',
      expectedIso,
      expect.any(AbortSignal),
    )
  })
})

describe('F-05: JSON export/import preserves expiresAt and pre-checks scopes before confirm', () => {
  it('round-trips expiresAt alongside domain, kind, topic, tags, and pinned in JSON backup', () => {
    const expiresAt = '2026-12-31T15:59:59.999Z'
    const record = makeRecord({
      id: 'rec-meta' as MemoryId,
      factId: 'rec-meta' as MemoryId,
      text: '换元法注意上下限同步变换',
      domain: 'study',
      kind: 'mistake',
      topic: '微积分',
      tags: ['math', 'exam'],
      expiresAt,
    })
    const exported = exportMemoriesToJson([record], {
      preferences: [{ factId: record.factId, pinned: true, importance: 90, updatedAt: '2026-12-05T00:00:00.000Z' }],
      exportedAt: '2026-12-10T00:00:00.000Z',
    })
    const parsed = parseMemoryBackupJson(exported)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0]).toMatchObject({
      body: '换元法注意上下限同步变换',
      category: 'user_fact',
      domain: 'study',
      kind: 'mistake',
      topic: '微积分',
      tags: ['math', 'exam'],
      scopeKind: 'global',
      pinned: true,
      expiresAt,
    })
  })

  it('flags missing workspace and session scopes in the preview modal BEFORE user confirms import', async () => {
    const view = makePageView([])
    const rememberSpy = vi.fn(async () => ({ state: 'active' as const }))
    render(<MemoryEntry {...makeEntryProps(view, { remember: rememberSpy })} />)

    const backup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-10T00:00:00.000Z',
      items: [
        { body: '工作区专属规则', category: 'user_fact', domain: 'project', scopeKind: 'workspace', pinned: false },
        { body: '仅本会话备忘', category: 'user_fact', domain: 'daily', scopeKind: 'session', pinned: false },
        { body: '全局长期习惯', category: 'user_fact', domain: 'daily', scopeKind: 'global', pinned: true, expiresAt: '2026-12-31T15:59:59.999Z' },
      ],
    })
    const fileInput = screen.getByLabelText(zh.memoryImportInputAria) as HTMLInputElement
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([backup], 'precheck.json', { type: 'application/json' })] },
      })
    })

    const dialog = await screen.findByRole('dialog', { name: zh.memoryImportModalTitle })
    // Before confirming, missing workspace and session entries must be clearly flagged
    expect(within(dialog).getByText(zh.memoryImportSkipWorkspaceTag)).toBeTruthy()
    expect(within(dialog).getByText(zh.memoryImportSkipSessionTag)).toBeTruthy()
    expect(rememberSpy).not.toHaveBeenCalled()

    // Confirming passes expiresAt for the actionable global item
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: tZh('memoryImportConfirmAction', { count: 3 }) }))
    })
    await waitFor(() => {
      expect(rememberSpy).toHaveBeenCalledTimes(1)
    })
    expect(rememberSpy).toHaveBeenCalledWith(
      '全局长期习惯',
      'user_fact',
      'global',
      '2026-12-31T15:59:59.999Z',
      expect.any(AbortSignal),
    )
  })

  it('forwards full metadata via importBackupItem when supplied to useMemoryBackupActions', async () => {
    const importItemSpy = vi.fn(async (): Promise<EntryActionResult> => ({ state: 'active' }))
    const rememberSpy = vi.fn(async (): Promise<EntryActionResult> => ({ state: 'active' }))
    const tRef = { current: tZh as never }
    const mountedRef = { current: true }

    const { result } = renderHook(() => useMemoryBackupActions({
      data: makePageView([]),
      exportableRecords: [],
      t: tZh as never,
      tRef,
      owner: true,
      ready: true,
      busy: false,
      memoryFiltered: false,
      mountedRef,
      actionWorkspaceId: undefined,
      actionSessionId: undefined,
      loadGraphRecords: undefined,
      remember: rememberSpy,
      importBackupItem: importItemSpy,
      performStable: async op => op(new AbortController().signal),
      setActionFailed: vi.fn(),
      setFeedback: vi.fn(),
    }))

    const backup = JSON.stringify({
      schemaVersion: 2,
      exportedAt: '2026-12-10T00:00:00.000Z',
      items: [{
        body: '导出的学习条目',
        category: 'user_fact',
        domain: 'study',
        kind: 'weak_concept',
        topic: '线性代数',
        tags: ['matrix'],
        scopeKind: 'global',
        pinned: true,
        expiresAt: '2026-12-31T15:59:59.999Z',
      }],
    })
    const fakeEvent = createFileChangeEvent(new File([backup], 'meta.json', { type: 'application/json' }))

    await act(async () => {
      await result.current.handleImportMemoryFile(fakeEvent)
    })
    await act(async () => {
      result.current.confirmImportMemories()
    })
    await waitFor(() => {
      expect(importItemSpy).toHaveBeenCalledTimes(1)
    })
    expect(rememberSpy).not.toHaveBeenCalled()
    expect(importItemSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: '导出的学习条目',
        domain: 'study',
        kind: 'weak_concept',
        topic: '线性代数',
        tags: ['matrix'],
        pinned: true,
        expiresAt: '2026-12-31T15:59:59.999Z',
      }),
      'global',
      expect.any(AbortSignal),
    )
  })
})

describe('F-08a: MemoryToolChip parses study downgrade JSON, keeps Undo button, and renders notice', () => {
  it('keeps the Undo button functional and shows notice when tool result contains study downgrade metadata', async () => {
    const undoSpy = vi.fn(async () => {})
    const block: ToolBlockLike = {
      args: {
        text: key => (key === 'text' ? '拉格朗日中值定理证明步骤' : undefined),
        value: () => undefined,
        keys: () => ['text'],
      },
      content: [{
        type: 'text',
        text: JSON.stringify({
          state: 'active',
          record: { id: 'mem-study-1', text: '拉格朗日中值定理证明步骤', category: 'user_fact', scope: { kind: 'global' } },
          notice: 'study 域不可跳过间隔复测直接标为 mastered，已按规则记录为 reviewing。',
          degradedReason: 'study_mastery_requires_spaced_review',
        }),
      }],
    }

    const { container } = render(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_remember"
        sessionId={'sess-1' as SessionId}
        t={tZh}
        undoMemoryWrite={undoSpy}
        block={block}
      />,
    )

    // Undo button MUST remain visible and functional
    const undoButton = screen.getByRole('button', { name: zh.memoryChipUndo })
    expect(undoButton).toBeTruthy()
    fireEvent.click(undoButton)
    await waitFor(() => {
      expect(undoSpy).toHaveBeenCalledWith('sess-1', 'mem-study-1', expect.any(AbortSignal))
    })

    // Expanding chip reveals the downgrade notice
    const disclosureRow = container.querySelector<HTMLElement>('[data-disclosure-row][role="button"]')
    expect(disclosureRow).not.toBeNull()
    if (disclosureRow !== null) fireEvent.click(disclosureRow)
    expect(screen.getByText(/study 域不可跳过间隔复测/u)).toBeTruthy()
  })
})

describe('F-17: Memory page search shortcut uses / and returns Mod+K to command palette', () => {
  it('focuses search on /, does not hijack / when typing in an input, and leaves Ctrl+K / Meta+K unintercepted', () => {
    const view = makePageView([makeRecord()])
    render(<MemoryEntry {...makeEntryProps(view)} />)

    const search = screen.getByRole('searchbox', { name: zh.searchMemory })
    expect(zh.searchShortcutHint).toBe('/')
    expect(zh.searchShortcutCtrl).toBe('/')
    expect(en.searchShortcutHint).toBe('/')
    expect(en.searchShortcutCtrl).toBe('/')

    // 1. Ctrl+K and Meta+K must NOT focus search or call preventDefault
    const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })
    window.dispatchEvent(ctrlK)
    expect(ctrlK.defaultPrevented).toBe(false)
    expect(document.activeElement).not.toBe(search)

    const metaK = new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true })
    window.dispatchEvent(metaK)
    expect(metaK.defaultPrevented).toBe(false)
    expect(document.activeElement).not.toBe(search)

    // 2. Pressing / outside editable inputs focuses search and calls preventDefault
    const slashEvent = new KeyboardEvent('keydown', { key: '/', cancelable: true })
    window.dispatchEvent(slashEvent)
    expect(slashEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(search)

    // 3. Pressing / while an editable input/textarea is focused must NOT be hijacked
    const externalInput = document.createElement('input')
    document.body.appendChild(externalInput)
    try {
      externalInput.focus()
      const typedSlash = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
      externalInput.dispatchEvent(typedSlash)
      expect(typedSlash.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(externalInput)
    } finally {
      externalInput.remove()
    }
  })
})
