/** Memory backup export (Markdown / JSON) and deduplicated JSON import workflow hook for `MemoryEntry`. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { EntryActionResult, MemoryEntryInjected, MemoryPageView } from './types.ts'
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
  resolveImportedMemoryScope,
  type ImportedMemoryCandidate,
  type MemoryExportLabels,
  type MemoryImportScopeSkipReason,
} from './memory-export.ts'
import {
  MEMORY_IMPORT_ERROR_KEYS,
  type MemoryImportPreviewEntry,
  type MemoryImportPreviewState,
} from './memory-entry-parts.tsx'
import type { MemoryActionFailure, MemoryPerformFn } from './useMemoryEntryActions.ts'

/** Record of one backup item that was intentionally skipped during import rather than silently escalated. */
export interface MemoryImportSkippedItem {
  readonly body: string
  readonly scopeKind: MemoryScope['kind']
  readonly reason: MemoryImportScopeSkipReason
}

/** Final outcome summary reported after confirming a structured memory JSON backup import. */
export interface MemoryImportReceipt {
  readonly imported: number
  readonly drafts: number
  /** Count of `workspace`-scoped backup items skipped because no active workspace was bound. */
  readonly skippedWorkspace: number
  /** Count of `session`-scoped backup items skipped because no active session was bound. */
  readonly skippedSession: number
  /** Explicit per-item skip breakdown so callers and tests can audit skipped scoped memories. */
  readonly skippedReasons: readonly MemoryImportSkippedItem[]
}

/** Inputs required by {@link useMemoryBackupActions}. */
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
  /**
   * Optional active workspace ID bound to the current owner view.
   * When omitted in owner views, `workspace`-scoped backup items are skipped with
   * `missing-workspace-context` instead of silently escalating into `global`.
   */
  readonly actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] | undefined
  /**
   * Optional active session ID bound to the current view.
   * When omitted in owner views, `session`-scoped backup items are skipped with
   * `missing-session-context` instead of silently escalating into `global`.
   */
  readonly actionSessionId?: Extract<MemoryScope, { kind: 'session' }>['sessionId'] | undefined
  readonly loadGraphRecords: MemoryEntryInjected['loadGraphRecords']
  readonly remember: MemoryEntryInjected['remember']
  /**
   * Optional metadata-preserving Host import callback (`domain`/`kind`/`topic`/`tags`/`pinned`/`expiresAt`).
   * Falls back to `remember(...)` (preserving `expiresAt`) when omitted.
   */
  readonly importBackupItem?: ((
    item: ImportedMemoryCandidate,
    scopeKind: MemoryScope['kind'],
    signal: AbortSignal,
  ) => Promise<EntryActionResult>) | undefined
  readonly performStable: MemoryPerformFn
  readonly setActionFailed: React.Dispatch<React.SetStateAction<MemoryActionFailure | null>>
  readonly setFeedback: React.Dispatch<React.SetStateAction<MemoryKey | null>>
}

/** State and action handlers returned by {@link useMemoryBackupActions}. */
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

/**
 * Manage Markdown/JSON backup export and safe deduplicated JSON import for `MemoryEntry`.
 * Enforces 4 MiB / 2,000-item ceilings, fails closed on unbound `workspace` and `session`
 * scopes in owner views, and submits deduplicated candidates via `remember`.
 * @param options - Active memory page data, localization helpers, scope bindings, and mutation callbacks.
 * @returns Backup export triggers, import preview modal state, and import receipt summary.
 */
export function useMemoryBackupActions(options: UseMemoryBackupActionsOptions): MemoryBackupActionsState {
  const {
    data, exportableRecords, t, tRef, owner, ready, busy, memoryFiltered, mountedRef,
    actionWorkspaceId, actionSessionId, loadGraphRecords, remember, importBackupItem,
    performStable, setActionFailed, setFeedback,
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
    const scopeContext = {
      owner,
      activeWorkspaceId: actionWorkspaceId,
      activeSessionId: actionSessionId,
    }
    let actionableCount = 0
    let skippedWorkspaceCount = 0
    let skippedSessionCount = 0
    const entries: MemoryImportPreviewEntry[] = unique.map((item) => {
      const resolution = resolveImportedMemoryScope(item, scopeContext)
      if (resolution.ok) {
        actionableCount += 1
        return { item }
      }
      if (resolution.reason === 'missing-workspace-context') {
        skippedWorkspaceCount += 1
      } else {
        skippedSessionCount += 1
      }
      return { item, skipReason: resolution.reason }
    })
    setImportPreview({
      filename: file.name,
      unique,
      entries,
      actionableCount,
      skippedWorkspaceCount,
      skippedSessionCount,
      duplicateCount: duplicates.length,
      skippedInvalidCount: parsed.skippedCount,
    })
  }

  const confirmImportMemories = useCallback((): void => {
    if (importPreview === null || importPreview.unique.length === 0 || !ready) return
    const candidates = importPreview.unique
    setImportPreview(null)
    const scopeContext = {
      owner,
      activeWorkspaceId: actionWorkspaceId,
      activeSessionId: actionSessionId,
    }
    const actionableCandidates = candidates.filter(
      item => resolveImportedMemoryScope(item, scopeContext).ok,
    )
    const needsQuestion = !owner && actionableCandidates.some(
      item => needsSensitiveConfirmation(item.body)
        || (item.scopeKind === 'global' && defaultScopeKind(item.body) !== 'global'),
    )
    void performStable(async (signal) => {
      const isAborted = (): boolean => signal.aborted
      let imported = 0
      let draftsSaved = 0
      let cancelled = 0
      let failed = 0
      let skippedWorkspace = 0
      let skippedSession = 0
      const skippedReasons: MemoryImportSkippedItem[] = []
      let firstError: unknown
      for (const item of candidates) {
        if (isAborted()) break
        const scopeResolution = resolveImportedMemoryScope(item, scopeContext)
        if (!scopeResolution.ok) {
          if (scopeResolution.reason === 'missing-workspace-context') {
            skippedWorkspace += 1
          } else {
            skippedSession += 1
          }
          skippedReasons.push({
            body: item.body,
            scopeKind: item.scopeKind,
            reason: scopeResolution.reason,
          })
          continue
        }
        try {
          const result = importBackupItem !== undefined
            ? await importBackupItem(item, scopeResolution.scopeKind, signal)
            : await remember(item.body, item.category, scopeResolution.scopeKind, item.expiresAt, signal)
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
      const skippedTotal = skippedWorkspace + skippedSession
      const formatSkipDetail = (): string => {
        if (skippedWorkspace > 0 && skippedSession > 0) {
          return `${tRef.current('workspaceNeedsTarget')} ${tRef.current('sessionNeedsTarget')}`
        }
        return skippedWorkspace > 0
          ? tRef.current('workspaceNeedsTarget')
          : tRef.current('sessionNeedsTarget')
      }
      const receipt: MemoryImportReceipt = {
        imported,
        drafts: draftsSaved,
        skippedWorkspace,
        skippedSession,
        skippedReasons,
      }
      if (imported === 0 && draftsSaved === 0 && failed > 0) {
        setImportReceipt(receipt)
        throw firstError
      }
      if (imported === 0 && draftsSaved === 0 && skippedTotal > 0 && cancelled === 0) {
        setImportReceipt(receipt)
        throw new Error(formatSkipDetail())
      }
      if (imported === 0 && draftsSaved === 0 && cancelled > 0) {
        if (skippedTotal > 0) setImportReceipt(receipt)
        return { cancelled: true }
      }
      if (failed > 0 || skippedTotal > 0) {
        const partialFailureKey: MemoryKey = 'memoryImportPartialFailed'
        const detail = failed > 0
          ? formatFriendlyMemoryError(firstError, tRef.current('memoryImportFailed'))
          : formatSkipDetail()
        setActionFailed({
          title: partialFailureKey,
          detail,
        })
      }
      setImportReceipt(receipt)
      return {
        feedbackKey: draftsSaved > 0 && imported === 0 ? 'draftSaved' : 'memoryImported',
      }
    }, 'memoryImported', needsQuestion, 'memoryImportFailed')
  }, [actionSessionId, actionWorkspaceId, importBackupItem, importPreview, owner, performStable, ready, remember, setActionFailed, tRef])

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
