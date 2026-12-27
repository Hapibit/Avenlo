/** Memory backup export (Markdown / JSON) and deduplicated JSON import workflow hook for `MemoryEntry`. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryEntryInjected, MemoryPageView } from './types.ts'
import type { MemoryKey, NS } from './locales.ts'
import { downloadTextFile, formatFriendlyMemoryError, readUploadedTextFile } from './ui-helpers.ts'
import {
  MAX_MEMORY_BACKUP_BYTES,
  buildMemoryBackupFilename,
  buildMemoryJsonBackupFilename,
  deduplicateImportedMemories,
  exportMemoriesToJson,
  exportMemoriesToMarkdown,
  parseMemoryBackupJson,
  type MemoryExportLabels,
} from './memory-export.ts'
import { MEMORY_IMPORT_ERROR_KEYS, type MemoryImportPreviewState } from './memory-entry-parts.tsx'
import type { MemoryActionFailure, MemoryPerformFn } from './useMemoryEntryActions.ts'

export interface MemoryImportReceipt {
  readonly imported: number
  readonly drafts: number
}

export interface UseMemoryBackupActionsOptions {
  readonly data: MemoryPageView | undefined
  readonly exportableRecords: readonly MemoryRecord[]
  readonly t: TranslateNS<typeof NS>
  readonly tRef: React.RefObject<TranslateNS<typeof NS>>
  readonly owner: boolean
  readonly ready: boolean
  readonly busy: boolean
  readonly memoryFiltered: boolean
  readonly mountedRef: React.RefObject<boolean>
  readonly loadGraphRecords: MemoryEntryInjected['loadGraphRecords']
  readonly remember: MemoryEntryInjected['remember']
  readonly performStable: MemoryPerformFn
  readonly setActionFailed: React.Dispatch<React.SetStateAction<MemoryActionFailure | null>>
  readonly setFeedback: React.Dispatch<React.SetStateAction<MemoryKey | null>>
}

export interface MemoryBackupActionsState {
  readonly memoryImportInputRef: React.RefObject<HTMLInputElement | null>
  readonly importPreview: MemoryImportPreviewState | null
  readonly importReceipt: MemoryImportReceipt | null
  readonly clearImportReceipt: () => void
  readonly exportMemoriesBackup: () => void
  readonly exportMemoriesJsonBackup: () => void
  readonly handleImportMemoryFile: (event: React.ChangeEvent<HTMLInputElement>) => Promise<void>
  readonly confirmImportMemories: () => void
  readonly handleTriggerImportClick: () => void
  readonly handleCloseImportPreview: () => void
}

export function useMemoryBackupActions(options: UseMemoryBackupActionsOptions): MemoryBackupActionsState {
  const {
    data, exportableRecords, t, tRef, owner, ready, busy, memoryFiltered, mountedRef,
    loadGraphRecords, remember, performStable, setActionFailed, setFeedback,
  } = options

  const backupLoadController = useRef<AbortController | null>(null)
  const memoryImportInputRef = useRef<HTMLInputElement | null>(null)
  const [importPreview, setImportPreview] = useState<MemoryImportPreviewState | null>(null)
  const [importReceipt, setImportReceipt] = useState<MemoryImportReceipt | null>(null)

  useEffect(() => () => {
    backupLoadController.current?.abort()
    backupLoadController.current = null
  }, [])

  const clearImportReceipt = useCallback((): void => {
    setImportReceipt(null)
  }, [])

  const loadFullActiveRecords = async (): Promise<
    | { readonly ok: true; readonly records: readonly MemoryRecord[] }
    | { readonly ok: false; readonly aborted: true }
    | { readonly ok: false; readonly aborted: false; readonly error: unknown }
  > => {
    if (data === undefined) return { ok: true, records: [] }
    if (loadGraphRecords === undefined) return { ok: true, records: exportableRecords }
    backupLoadController.current?.abort()
    const controller = new AbortController()
    backupLoadController.current = controller
    try {
      const loaded = await loadGraphRecords(controller.signal, Math.max(data.approvedTotal, 2_000))
      if (controller.signal.aborted || !mountedRef.current) return { ok: false, aborted: true }
      return { ok: true, records: loaded.filter(record => record.status === 'active') }
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return { ok: false, aborted: true }
      return { ok: false, aborted: false, error }
    } finally {
      if (backupLoadController.current === controller) backupLoadController.current = null
    }
  }

  const downloadBackupWithRecords = (format: 'markdown' | 'json', records: readonly MemoryRecord[]): void => {
    if (data === undefined || records.length === 0) return
    try {
      if (format === 'markdown') {
        const labels: MemoryExportLabels = {
          title: t('memoryBackupTitle'), exportedAt: t('memoryBackupExportedAt'),
          total: t('memoryBackupTotal'), empty: t('memoryBackupEmpty'),
          pinned: t('pinMemory'), created: t('memoryBackupCreated'), updated: t('memoryBackupUpdated'),
          domains: { project: t('memoryBackupDomainProject'), study: t('memoryBackupDomainStudy'), personal: t('memoryBackupDomainPersonal') },
          categories: { user_fact: t('user_fact'), ai_background: t('ai_background'), shared_experience: t('shared_experience') },
          scopes: { global: t('global'), workspace: t('workspace'), session: t('session') },
        }
        const markdown = exportMemoriesToMarkdown(records, {
          ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
          labels,
        })
        downloadTextFile(buildMemoryBackupFilename(), markdown, 'text/markdown;charset=utf-8')
        setFeedback('memoryExported')
      } else {
        const json = exportMemoriesToJson(records, {
          ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
        })
        downloadTextFile(buildMemoryJsonBackupFilename(), json, 'application/json;charset=utf-8')
        setFeedback('memoryJsonExported')
      }
    } catch (error) {
      const failureKey: MemoryKey = 'memoryExportFailed'
      setActionFailed({
        title: failureKey,
        detail: formatFriendlyMemoryError(error, t(failureKey)),
      })
    }
  }

  const runBackupExport = (format: 'markdown' | 'json'): void => {
    if (data === undefined || (exportableRecords.length === 0 && data.approvedTotal === 0 && !memoryFiltered)) return
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    if (loadGraphRecords === undefined) {
      downloadBackupWithRecords(format, exportableRecords)
      return
    }
    void loadFullActiveRecords().then((outcome) => {
      if (!mountedRef.current) return
      if (!outcome.ok) {
        if (outcome.aborted) return
        const failureKey: MemoryKey = 'memoryExportFailed'
        setActionFailed({ title: failureKey, detail: formatFriendlyMemoryError(outcome.error, t(failureKey)) })
        return
      }
      downloadBackupWithRecords(format, outcome.records)
    })
  }

  const exportMemoriesBackup = (): void => { runBackupExport('markdown') }
  const exportMemoriesJsonBackup = (): void => { runBackupExport('json') }

  const handleImportMemoryFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget
    const file = input.files?.[0]
    input.value = ''
    if (file === undefined) return
    const importFailureKey: MemoryKey = 'memoryImportFailed'
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    if (file.size > MAX_MEMORY_BACKUP_BYTES) {
      setActionFailed({ title: importFailureKey, detail: t('memoryImportErrorTooLarge') })
      return
    }
    const isMounted = (): boolean => mountedRef.current
    let rawText: string
    try {
      rawText = await readUploadedTextFile(file)
    } catch {
      if (!isMounted()) return
      setActionFailed({ title: importFailureKey, detail: t('memoryImportErrorReadFailed') })
      return
    }
    if (!isMounted()) return
    const parsed = parseMemoryBackupJson(rawText)
    if (!parsed.ok) {
      setActionFailed({
        title: importFailureKey,
        detail: t(MEMORY_IMPORT_ERROR_KEYS[parsed.errorCode]),
      })
      return
    }
    const existingOutcome = await loadFullActiveRecords()
    if (!isMounted()) return
    if (!existingOutcome.ok) {
      if (existingOutcome.aborted) return
      setActionFailed({ title: importFailureKey, detail: formatFriendlyMemoryError(existingOutcome.error, t(importFailureKey)) })
      return
    }
    const { unique, duplicates } = deduplicateImportedMemories(parsed.items, existingOutcome.records)
    setImportPreview({
      filename: file.name,
      unique,
      duplicateCount: duplicates.length,
      skippedInvalidCount: parsed.skippedCount,
    })
  }

  const confirmImportMemories = useCallback((): void => {
    if (importPreview === null || importPreview.unique.length === 0 || !ready) return
    const candidates = importPreview.unique
    setImportPreview(null)
    const needsQuestion = !owner && candidates.some(
      item => needsSensitiveConfirmation(item.body)
        || (item.scopeKind === 'global' && defaultScopeKind(item.body) !== 'global'),
    )
    void performStable(async (signal) => {
      const isAborted = (): boolean => signal.aborted
      let imported = 0
      let draftsSaved = 0
      let cancelled = 0
      let failed = 0
      let firstError: unknown
      for (const item of candidates) {
        if (isAborted()) break
        try {
          const result = await remember(item.body, item.category, item.scopeKind, undefined, signal)
          if (isAborted()) break
          if (result.cancelled) {
            cancelled += 1
          } else if (result.state === 'draft') {
            draftsSaved += 1
          } else {
            imported += 1
          }
        } catch (error) {
          if (isAborted()) throw error
          failed += 1
          if (firstError === undefined) firstError = error
        }
      }
      if (isAborted()) return { cancelled: true }
      if (imported === 0 && draftsSaved === 0 && failed > 0) {
        throw firstError
      }
      if (imported === 0 && draftsSaved === 0 && cancelled > 0) {
        return { cancelled: true }
      }
      if (failed > 0) {
        const partialFailureKey: MemoryKey = 'memoryImportPartialFailed'
        setActionFailed({
          title: partialFailureKey,
          detail: formatFriendlyMemoryError(firstError, tRef.current('memoryImportFailed')),
        })
      }
      setImportReceipt({ imported, drafts: draftsSaved })
      return {
        feedbackKey: draftsSaved > 0 && imported === 0 ? 'draftSaved' : 'memoryImported',
      }
    }, 'memoryImported', needsQuestion, 'memoryImportFailed')
  }, [importPreview, owner, performStable, ready, remember, setActionFailed, tRef])

  const handleTriggerImportClick = useCallback(() => { memoryImportInputRef.current?.click() }, [])
  const handleCloseImportPreview = useCallback(() => { if (!busy) setImportPreview(null) }, [busy])

  return {
    memoryImportInputRef,
    importPreview,
    importReceipt,
    clearImportReceipt,
    exportMemoriesBackup,
    exportMemoriesJsonBackup,
    handleImportMemoryFile,
    confirmImportMemories,
    handleTriggerImportClick,
    handleCloseImportPreview,
  }
}
