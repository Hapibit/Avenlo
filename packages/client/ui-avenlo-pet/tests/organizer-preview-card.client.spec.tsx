// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { FileOrganizePreviewPlan, PetOrganizeBatchResult, PetOrganizedEntry } from '@deepseek-ai/dsh-avenlo-pet/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NS, zh } from '../src/client/locales.ts'
import { PetOrganizerPreviewCard } from '../src/client/PetOrganizerPreviewCard.tsx'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import { petFixture } from './fixture.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function samplePlan(): FileOrganizePreviewPlan {
  return {
    warehouseDir: 'D:\\Warehouse',
    items: [
      {
        sourcePath: 'C:\\Users\\demo\\Desktop\\invoice.pdf',
        fileName: 'invoice.pdf',
        category: '财务票据',
        targetRelativePath: '财务票据/invoice.pdf',
        plannedDestPath: 'D:\\Warehouse\\财务票据\\invoice.pdf',
        conflict: false,
        reason: '识别到报销发票，归入「财务票据」',
        matchedCustomRule: true,
      },
      {
        sourcePath: 'C:\\Users\\demo\\Desktop\\dup\\notes.md',
        fileName: 'notes.md',
        category: '文档',
        targetRelativePath: '文档/notes (2).md',
        plannedDestPath: 'D:\\Warehouse\\文档\\notes (2).md',
        conflict: true,
        reason: '普通文本或文档文件，归入「文档」',
        matchedCustomRule: false,
      },
    ],
    skippedItems: [
      {
        action: 'skip',
        sourcePath: 'C:\\Users\\demo\\Desktop\\.env',
        reason: 'restricted',
        detail: '安全策略拦截敏感凭据、密钥或系统文件',
      },
    ],
    summaryByCategory: {
      '财务票据': 1,
      '文档': 1,
    },
    reversibility: 'R1_EXACT_UNDO',
    skippedCount: 1,
    conflictCount: 1,
    totalCount: 3,
  }
}

function unusedGlobalSource(): never {
  throw new Error('PetPage test fixture does not read global runtime source')
}

function makePetPageProps(overrides: Partial<PetPageProps>): PetPageProps {
  const view = petFixture()
  view.profile.desktopInteraction = {
    desktopWatchEnabled: false,
    warehouseDir: 'D:\\Warehouse',
  }
  return {
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(async () => view),
    usePanelInfo: unusedGlobalSource,
    useRemoteAccess: unusedGlobalSource,
    useSessions: unusedGlobalSource,
    useSessionStatus: unusedGlobalSource,
    useSessionRetainInfo: unusedGlobalSource,
    useSessionAccess: unusedGlobalSource,
    useWorkspaces: unusedGlobalSource,
    useWorkspaceAccess: unusedGlobalSource,
    useResource: unusedGlobalSource,
    close: vi.fn(),
    usePetView: select => select(view),
    useDesktopError: select => select(false),
    useStartupGreetingStatus: select => select({}),
    previewStartupGreeting: vi.fn(async () => {}),
    usePetCollection: select => select(undefined),
    useCollectionStatus: select => select('legacy'),
    useSelectedPet: select => select(undefined),
    selectPet: vi.fn(),
    retryCollection: vi.fn(),
    addPet: vi.fn(async () => ({ petId: 'pet-new' })),
    removePet: vi.fn(async () => {}),
    configurePet: vi.fn(async () => view),
    importPetAppearance: vi.fn(async () => view),
    playPet: vi.fn(),
    stopPet: vi.fn(async () => null),
    t: translate,
    configure: vi.fn(async () => view),
    importAppearance: vi.fn(async () => view),
    play: vi.fn(),
    stop: vi.fn(async () => null),
    ...overrides,
  }
}

describe('PetOrganizerPreviewCard R1 preview, apply, cancel, and 1-click undo', () => {
  it('renders folder groupings, conflict badges, confirms apply, and runs 1-click undo', async () => {
    const plan = samplePlan()
    const appliedEntry: PetOrganizedEntry = {
      entryId: 'entry-1',
      petId: 'avenlo-pet',
      sourcePath: plan.items[0]!.sourcePath,
      targetPath: plan.items[0]!.plannedDestPath,
      fileName: 'invoice.pdf',
      category: '财务票据',
      reason: plan.items[0]!.reason,
      status: 'moved',
      createdAt: 1000,
      updatedAt: 1000,
    }
    const onApply = vi.fn(async (): Promise<PetOrganizeBatchResult> => ({
      ok: true,
      entries: [appliedEntry],
      failed: [],
      primaryEntry: appliedEntry,
      primaryCategory: '财务票据',
      reason: appliedEntry.reason,
    }))
    const onUndoEntry = vi.fn(async (entryId: string) => ({
      ok: true,
      entry: { ...appliedEntry, entryId, status: 'undone' as const, updatedAt: 2000 },
    }))
    const onCancel = vi.fn()

    render(
      <PetOrganizerPreviewCard
        plan={plan}
        ready
        t={translate}
        onApply={onApply}
        onUndoEntry={onUndoEntry}
        onCancel={onCancel}
      />,
    )

    const card = document.querySelector('[data-pet-organizer-r1-card]') as HTMLElement
    expect(card).not.toBeNull()
    expect(card.querySelector('[data-reversibility="R1_EXACT_UNDO"]')?.textContent).toContain(zh.organizerPreviewR1Badge)
    expect(card.querySelectorAll('[data-preview-folder-group]')).toHaveLength(2)

    const conflictItem = card.querySelector('[data-preview-conflict="true"]') as HTMLElement
    expect(conflictItem).not.toBeNull()
    expect(conflictItem.textContent).toContain(zh.organizerPreviewConflictBadge)
    expect(conflictItem.textContent).toContain('文档/notes (2).md')

    const applyBtn = card.querySelector('[data-preview-apply]') as HTMLButtonElement
    await act(async () => { fireEvent.click(applyBtn) })
    expect(onApply).toHaveBeenCalledWith([
      'C:\\Users\\demo\\Desktop\\invoice.pdf',
      'C:\\Users\\demo\\Desktop\\dup\\notes.md',
    ])

    await waitFor(() => {
      expect(card.querySelector('[data-preview-undo]')).not.toBeNull()
    })

    const undoBtn = card.querySelector('[data-preview-undo]') as HTMLButtonElement
    await act(async () => { fireEvent.click(undoBtn) })
    expect(onUndoEntry).toHaveBeenCalledWith('entry-1')

    await waitFor(() => {
      expect(card.textContent).toContain('已精确撤销 1 个文件至原位置')
    })

    const cancelBtn = card.querySelector('[data-preview-cancel]') as HTMLButtonElement
    fireEvent.click(cancelBtn)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('wires previewOrganizePlan, organizeFiles, and undoOrganizedEntry inside PetPage', async () => {
    const plan = samplePlan()
    const previewOrganizePlan = vi.fn(async () => plan)
    const entry: PetOrganizedEntry = {
      entryId: 'entry-page-1',
      petId: 'avenlo-pet',
      sourcePath: plan.items[0]!.sourcePath,
      targetPath: plan.items[0]!.plannedDestPath,
      fileName: 'invoice.pdf',
      category: '财务票据',
      reason: plan.items[0]!.reason,
      status: 'moved',
      createdAt: 1000,
      updatedAt: 1000,
    }
    const organizeFiles = vi.fn(async (): Promise<PetOrganizeBatchResult> => ({
      ok: true,
      entries: [entry],
      failed: [],
    }))
    const undoOrganizedEntry = vi.fn(async () => ({
      ok: true,
      entry: { ...entry, status: 'undone' as const },
    }))

    render(<PetPage {...makePetPageProps({ previewOrganizePlan, organizeFiles, undoOrganizedEntry })} />)
    const previewPanel = document.querySelector('[data-pet-organizer-preview]') as HTMLElement
    const textarea = within(previewPanel).getByPlaceholderText(zh.organizerPreviewPathsPlaceholder)
    fireEvent.change(textarea, {
      target: { value: 'C:\\Users\\demo\\Desktop\\invoice.pdf\nC:\\Users\\demo\\Desktop\\dup\\notes.md' },
    })

    const previewBtn = within(previewPanel).getByRole('button', { name: zh.organizerPreviewRun })
    await act(async () => { fireEvent.click(previewBtn) })

    await waitFor(() => {
      expect(previewPanel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })
    expect(previewOrganizePlan).toHaveBeenCalledTimes(1)

    const applyBtn = previewPanel.querySelector('[data-preview-apply]') as HTMLButtonElement
    await act(async () => { fireEvent.click(applyBtn) })
    expect(organizeFiles).toHaveBeenCalledTimes(1)

    await waitFor(() => {
      expect(previewPanel.querySelector('[data-preview-undo]')).not.toBeNull()
    })
    await act(async () => {
      fireEvent.click(previewPanel.querySelector('[data-preview-undo]') as HTMLButtonElement)
    })
    expect(undoOrganizedEntry).toHaveBeenCalledWith({ entryId: 'entry-page-1' }, expect.any(AbortSignal))
  })
})
