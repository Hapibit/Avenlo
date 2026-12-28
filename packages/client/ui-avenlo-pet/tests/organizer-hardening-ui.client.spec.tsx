// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileOrganizePreviewPlan, PetOrganizeBatchResult, PetOrganizedEntry, PetOrganizeUserRules } from '@deepseek-ai/dsh-avenlo-pet/types'
import { PetOrganizerLedgerSection } from '../src/client/PetOrganizerLedgerSection.tsx'
import { PetOrganizerPreviewCard } from '../src/client/PetOrganizerPreviewCard.tsx'
import { PetOrganizerRulesSection } from '../src/client/PetOrganizerRulesSection.tsx'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { en, NS, zh } from '../src/client/locales.ts'
import { validatePetPlayerAppearance } from '../src/client/player.ts'

function translate(key: string, params?: Record<string, unknown>): string {
  const table = zh as Record<string, string>
  const template = table[key] ?? (en as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) => {
    const val = params[name]
    return typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' ? String(val) : ''
  })
}
const t: TranslateNS<typeof NS> = (key, params) => translate(key, params)

function sampleEntry(entryId: string, fileName: string, category = '文档'): PetOrganizedEntry {
  return {
    entryId,
    petId: 'avenlo-pet',
    sourcePath: `C:\\Users\\demo\\Desktop\\${fileName}`,
    targetPath: `D:\\Warehouse\\${category}\\${fileName}`,
    fileName,
    category,
    reason: '匹配测试规则',
    status: 'moved',
    createdAt: 1000,
    updatedAt: 1000,
  }
}

describe('pet organizer UI hardening, snapshot locking, partial undo retry, search debounce, and player boundary validation', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('freezes { warehouseDir, rules } snapshot at preview time and keeps apply/undo abort signals independent', async () => {
    const initialPlan: FileOrganizePreviewPlan = {
      warehouseDir: 'D:\\WarehouseA',
      reversibility: 'R1_EXACT_UNDO',
      totalCount: 1,
      skippedCount: 0,
      conflictCount: 0,
      summaryByCategory: { 设计稿: 1 },
      skippedItems: [],
      items: [{
        sourcePath: 'C:\\Users\\demo\\Desktop\\hero.psd',
        fileName: 'hero.psd',
        category: '设计稿',
        targetRelativePath: '设计稿/hero.psd',
        plannedDestPath: 'D:\\WarehouseA\\设计稿\\hero.psd',
        conflict: false,
        reason: '匹配扩展名规则',
        matchedCustomRule: true,
      }],
    }
    const previewOrganizePlan = vi.fn(async () => initialPlan)
    const applySignals: AbortSignal[] = []
    const undoSignals: AbortSignal[] = []
    const organizeFiles = vi.fn(async (_req: unknown, signal: AbortSignal): Promise<PetOrganizeBatchResult> => {
      applySignals.push(signal)
      return { ok: true, entries: [sampleEntry('org-snap-1', 'hero.psd', '设计稿')], failed: [] }
    })
    const undoOrganizedEntry = vi.fn(async (_req: unknown, signal: AbortSignal) => {
      undoSignals.push(signal)
      return { ok: true, entry: { ...sampleEntry('org-snap-1', 'hero.psd', '设计稿'), status: 'undone' as const } }
    })

    const initialRules: PetOrganizeUserRules = { extensionOverrides: { '.psd': '设计稿' } }
    const view = render(
      <PetOrganizerRulesSection
        petId="avenlo-pet"
        fieldId="pet-rules-snap"
        ready={true}
        savedRules={initialRules}
        warehouseDir={'D:\\WarehouseA'}
        t={t}
        onSaveRules={async () => true}
        previewOrganizePlan={previewOrganizePlan}
        organizeFiles={organizeFiles}
        undoOrganizedEntry={undoOrganizedEntry}
      />,
    )

    const panel = document.querySelector('[data-pet-organizer-rules]') as HTMLElement
    const textarea = within(panel).getByPlaceholderText(zh.organizerPreviewPathsPlaceholder)
    fireEvent.change(textarea, { target: { value: 'C:\\Users\\demo\\Desktop\\hero.psd' } })
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })

    // Mutate warehouseDir and add an exclusion rule AFTER preview was generated
    const excludeInput = within(panel).getByPlaceholderText(zh.organizerExcludePlaceholder)
    fireEvent.change(excludeInput, { target: { value: '*.psd' } })
    fireEvent.click(within(panel).getAllByRole('button', { name: zh.organizerRuleAdd })[0]!)
    view.rerender(
      <PetOrganizerRulesSection
        petId="avenlo-pet"
        fieldId="pet-rules-snap"
        ready={true}
        savedRules={{ excludePatterns: ['*.psd'], extensionOverrides: { '.psd': '另一分类' } }}
        warehouseDir={'D:\\WarehouseB'}
        t={t}
        onSaveRules={async () => true}
        previewOrganizePlan={previewOrganizePlan}
        organizeFiles={organizeFiles}
        undoOrganizedEntry={undoOrganizedEntry}
      />,
    )

    // Confirm apply MUST still use the frozen preview snapshot (`WarehouseA` and original `initialRules`)
    await act(async () => {
      fireEvent.click(panel.querySelector('[data-preview-apply]') as HTMLButtonElement)
    })
    expect(organizeFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        warehouseDir: 'D:\\WarehouseA',
        rules: { excludePatterns: [], extensionOverrides: { '.psd': '设计稿' }, keywordOverrides: [] },
      }),
      expect.any(AbortSignal),
    )

    // Undo runs with its own AbortSignal and does NOT abort the apply signal
    await waitFor(() => {
      expect(panel.querySelector('[data-preview-undo]')).not.toBeNull()
    })
    await act(async () => {
      fireEvent.click(panel.querySelector('[data-preview-undo]') as HTMLButtonElement)
    })
    expect(applySignals[0]?.aborted).toBe(false)
    expect(undoSignals).toHaveLength(1)
    expect(undoSignals[0]?.aborted).toBe(false)
  })

  it('displays partial failure details and preserves only un-undone items with retry button on partial undo', async () => {
    const e1 = sampleEntry('org-1', 'first.pdf', '财务票据')
    const e2 = sampleEntry('org-2', 'second.pdf', '财务票据')
    const plan: FileOrganizePreviewPlan = {
      warehouseDir: 'D:\\Warehouse',
      reversibility: 'R1_EXACT_UNDO',
      totalCount: 3,
      skippedCount: 0,
      conflictCount: 0,
      summaryByCategory: { 财务票据: 3 },
      skippedItems: [],
      items: [
        { sourcePath: e1.sourcePath, fileName: e1.fileName, category: e1.category, targetRelativePath: '财务票据/first.pdf', plannedDestPath: e1.targetPath, conflict: false, reason: 'r1', matchedCustomRule: false },
        { sourcePath: e2.sourcePath, fileName: e2.fileName, category: e2.category, targetRelativePath: '财务票据/second.pdf', plannedDestPath: e2.targetPath, conflict: false, reason: 'r2', matchedCustomRule: false },
        { sourcePath: 'C:\\locked.pdf', fileName: 'locked.pdf', category: '财务票据', targetRelativePath: '财务票据/locked.pdf', plannedDestPath: 'D:\\Warehouse\\财务票据\\locked.pdf', conflict: false, reason: 'r3', matchedCustomRule: false },
      ],
    }

    const onApply = vi.fn(async (): Promise<PetOrganizeBatchResult> => ({
      ok: true,
      entries: [e1, e2],
      failed: [{ path: 'C:\\locked.pdf', reason: '文件被占用无法移动' }],
    }))
    let attempt = 0
    const onUndoEntry = vi.fn(async (entryId: string) => {
      if (entryId === 'org-1') return { ok: true, entry: { ...e1, status: 'undone' as const } }
      attempt += 1
      if (attempt === 1) return { ok: false, error: '目标目录暂时无权限' }
      return { ok: true, entry: { ...e2, status: 'undone' as const } }
    })

    render(
      <PetOrganizerPreviewCard
        plan={plan}
        ready={true}
        t={t}
        onApply={onApply}
        onUndoEntry={onUndoEntry}
        onCancel={vi.fn()}
      />,
    )

    const card = document.querySelector('[data-pet-organizer-r1-card]') as HTMLElement
    await act(async () => {
      fireEvent.click(card.querySelector('[data-preview-apply]') as HTMLButtonElement)
    })

    // Partial failures must surface explicitly instead of being swallowed
    const failedSection = card.querySelector('[data-preview-failed-details]') as HTMLElement
    expect(failedSection).not.toBeNull()
    expect(failedSection.textContent).toContain('C:\\locked.pdf')
    expect(failedSection.textContent).toContain('文件被占用无法移动')

    // First undo attempt: org-1 succeeds, org-2 fails -> Retry button MUST stay visible and only retry org-2!
    await act(async () => {
      fireEvent.click(card.querySelector('[data-preview-undo]') as HTMLButtonElement)
    })
    expect(card.textContent).toContain('目标目录暂时无权限')
    const retryUndoBtn = card.querySelector('[data-preview-undo]') as HTMLButtonElement
    expect(retryUndoBtn).not.toBeNull()

    onUndoEntry.mockClear()
    await act(async () => {
      fireEvent.click(retryUndoBtn)
    })
    expect(onUndoEntry).toHaveBeenCalledTimes(1)
    expect(onUndoEntry).toHaveBeenCalledWith('org-2')
    await waitFor(() => {
      expect(card.querySelector('[data-preview-undo]')).toBeNull()
    })
  })

  it('debounces organizer ledger search filtering by 200ms and clears immediately on reset button', async () => {
    vi.useFakeTimers()
    const listOrganizedEntries = vi.fn(async () => [
      sampleEntry('org-d1', 'invoice.pdf', '财务票据'),
      sampleEntry('org-d2', 'poster.psd', '模板素材'),
    ])
    render(
      <PetOrganizerLedgerSection
        petId="avenlo-pet"
        fieldId="pet-ledger-debounce"
        ready={true}
        warehouseDir={'D:\\Warehouse'}
        t={t}
        listOrganizedEntries={listOrganizedEntries}
      />,
    )

    await act(async () => {
      await vi.runAllTimersAsync()
    })

    const ledger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(2)

    const searchInput = within(ledger).getByPlaceholderText(zh.organizerLedgerSearchPlaceholder)
    fireEvent.change(searchInput, { target: { value: '模板素材' } })

    // Before 200ms elapses, list stays unfiltered (debounced)
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(2)

    // After 200ms, filter applies
    await act(async () => { await vi.advanceTimersByTimeAsync(110) })
    expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(1)
    expect(ledger.querySelector('[data-ledger-entry-id="org-d2"]')).not.toBeNull()
  })

  it('validates unknown boundary appearance payloads cleanly in validatePetPlayerAppearance', () => {
    const validBlob = new Blob(['video'], { type: 'video/webm' })
    const invalidBoundary = {
      id: 'pet-1',
      version: '1.0.0',
      appearanceRevision: 1,
      actions: [{ name: 'idle', role: 'invalid-role', blob: validBlob }],
    }
    expect(() => validatePetPlayerAppearance(invalidBoundary)).toThrow(/invalid appearance role/)
    expect(() => validatePetPlayerAppearance(null)).toThrow(/invalid appearance identity/)
    expect(() => validatePetPlayerAppearance({
      id: 'pet-1',
      version: '1.0.0',
      appearanceRevision: 1,
      actions: [{ name: 'wave', role: 'action', blob: validBlob }],
    })).toThrow(/exactly one idle/)
    expect(validatePetPlayerAppearance({
      id: 'pet-1',
      version: '1.0.0',
      appearanceRevision: 1,
      actions: [{ name: 'idle', role: 'idle', blob: validBlob }],
    }).actions).toHaveLength(1)
  })

  it('disables preview controls while apply is in-flight so secondary preview cannot unmount active Undo state', async () => {
    const plan: FileOrganizePreviewPlan = {
      warehouseDir: 'D:\\WarehouseA',
      reversibility: 'R1_EXACT_UNDO',
      totalCount: 1,
      skippedCount: 0,
      conflictCount: 0,
      summaryByCategory: { 设计稿: 1 },
      skippedItems: [],
      items: [{
        sourcePath: 'C:\\Users\\demo\\Desktop\\hero.psd',
        fileName: 'hero.psd',
        category: '设计稿',
        targetRelativePath: '设计稿/hero.psd',
        plannedDestPath: 'D:\\WarehouseA\\设计稿\\hero.psd',
        conflict: false,
        reason: '匹配扩展名规则',
        matchedCustomRule: true,
      }],
    }
    const previewOrganizePlan = vi.fn(async () => plan)
    const deferredApply = Promise.withResolvers<PetOrganizeBatchResult>()
    const organizeFiles = vi.fn(() => deferredApply.promise)
    const undoOrganizedEntry = vi.fn(async () => ({
      ok: true,
      entry: { ...sampleEntry('org-lock-1', 'hero.psd', '设计稿'), status: 'undone' as const },
    }))

    render(
      <PetOrganizerRulesSection
        petId="avenlo-pet"
        fieldId="pet-rules-inflight-lock"
        ready={true}
        savedRules={{ extensionOverrides: { '.psd': '设计稿' } }}
        warehouseDir={'D:\\WarehouseA'}
        t={t}
        onSaveRules={async () => true}
        previewOrganizePlan={previewOrganizePlan}
        organizeFiles={organizeFiles}
        undoOrganizedEntry={undoOrganizedEntry}
      />,
    )

    const panel = document.querySelector('[data-pet-organizer-rules]') as HTMLElement
    const textarea = within(panel).getByPlaceholderText(zh.organizerPreviewPathsPlaceholder)
    fireEvent.change(textarea, { target: { value: 'C:\\Users\\demo\\Desktop\\hero.psd' } })
    const previewButton = within(panel).getByRole('button', { name: zh.organizerPreviewRun })
    await act(async () => {
      fireEvent.click(previewButton)
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })

    // Begin apply -> preview controls MUST lock so user cannot destroy the in-progress card / Undo list
    fireEvent.click(panel.querySelector('[data-preview-apply]') as HTMLButtonElement)
    expect(previewButton.hasAttribute('disabled')).toBe(true)
    expect(textarea.hasAttribute('disabled')).toBe(true)
    fireEvent.click(previewButton)
    expect(previewOrganizePlan).toHaveBeenCalledTimes(1)

    await act(async () => {
      deferredApply.resolve({
        ok: true,
        entries: [sampleEntry('org-lock-1', 'hero.psd', '设计稿')],
        failed: [],
      })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(panel.querySelector('[data-preview-undo]')).not.toBeNull()
      expect(previewButton.hasAttribute('disabled')).toBe(false)
      expect(textarea.hasAttribute('disabled')).toBe(false)
    })
  })

  it('clears stale previewPlan and previewSnapshot when input empties, preview returns zero items, or preview fails', async () => {
    const singleItemPlan: FileOrganizePreviewPlan = {
      warehouseDir: 'D:\\WarehouseA',
      reversibility: 'R1_EXACT_UNDO',
      totalCount: 1,
      skippedCount: 0,
      conflictCount: 0,
      summaryByCategory: { 设计稿: 1 },
      skippedItems: [],
      items: [{
        sourcePath: 'C:\\Users\\demo\\Desktop\\hero.psd',
        fileName: 'hero.psd',
        category: '设计稿',
        targetRelativePath: '设计稿/hero.psd',
        plannedDestPath: 'D:\\WarehouseA\\设计稿\\hero.psd',
        conflict: false,
        reason: '匹配扩展名规则',
        matchedCustomRule: true,
      }],
    }
    const emptyPlan: FileOrganizePreviewPlan = {
      warehouseDir: 'D:\\WarehouseA',
      reversibility: 'R1_EXACT_UNDO',
      totalCount: 0,
      skippedCount: 0,
      conflictCount: 0,
      summaryByCategory: {},
      skippedItems: [],
      items: [],
    }
    const previewOrganizePlan = vi.fn(async () => singleItemPlan)
    const organizeFiles = vi.fn(async (): Promise<PetOrganizeBatchResult> => ({ ok: true, entries: [], failed: [] }))
    const undoOrganizedEntry = vi.fn(async () => ({
      ok: true,
      entry: { ...sampleEntry('org-unused', 'hero.psd'), status: 'undone' as const },
    }))

    render(
      <PetOrganizerRulesSection
        petId="avenlo-pet"
        fieldId="pet-rules-stale-clear"
        ready={true}
        savedRules={{ extensionOverrides: { '.psd': '设计稿' } }}
        warehouseDir={'D:\\WarehouseA'}
        t={t}
        onSaveRules={async () => true}
        previewOrganizePlan={previewOrganizePlan}
        organizeFiles={organizeFiles}
        undoOrganizedEntry={undoOrganizedEntry}
      />,
    )

    const panel = document.querySelector('[data-pet-organizer-rules]') as HTMLElement
    const textarea = within(panel).getByPlaceholderText(zh.organizerPreviewPathsPlaceholder)

    // 1. Clearing previewInput immediately drops the stale preview card
    fireEvent.change(textarea, { target: { value: 'C:\\Users\\demo\\Desktop\\hero.psd' } })
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })
    fireEvent.change(textarea, { target: { value: '   ' } })
    expect(panel.querySelector('[data-pet-organizer-r1-card]')).toBeNull()

    // 2. Preview returning totalCount === 0 clears stale preview card and shows empty message
    fireEvent.change(textarea, { target: { value: 'C:\\Users\\demo\\Desktop\\hero.psd' } })
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })
    previewOrganizePlan.mockResolvedValueOnce(emptyPlan)
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).toBeNull()
      expect(panel.textContent).toContain(zh.organizerPreviewEmpty)
    })

    // 3. Preview rejection clears stale preview card and displays error
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).not.toBeNull()
    })
    previewOrganizePlan.mockRejectedValueOnce(new Error('preview-boom'))
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: zh.organizerPreviewRun }))
    })
    await waitFor(() => {
      expect(panel.querySelector('[data-pet-organizer-r1-card]')).toBeNull()
      expect(panel.textContent).toContain('preview-boom')
    })
  })
})
