/** Generated Remote imports remain at the browser artifact boundary. */
import type { Context } from '@deepseek-ai/cordis'
import memoryRemote from '@deepseek-ai/dsh-avenlo-memory/remote'
import companionRemote from '@deepseek-ai/dsh-avenlo-companion/remote'
import { QQ_TYPERT_REMOTE as qqRemote } from './qq/qq-remote-descriptor.ts'
import { createQqRemoteBridge } from './qq/qq-remote-bridge.ts'
import { LazyQqCompanionPane } from './memory-lazy-panels.tsx'
import { registerStudyWorkbenchUi } from './study/mount-study.ts'
import { registerTokenUsageUi } from './usage/mount-usage.ts'
import { mountMemoryUi } from './mount.ts'

export { inject } from './mount.ts'
export {
  buildCompanionJournalFilename,
  defaultCompanionJournalExportLabels,
  exportCompanionJournalToMarkdown,
  hasExportableCompanionJournal,
  type CompanionJournalExportLabels,
  type CompanionJournalExportOptions,
  type CompanionJournalLifeSlice,
} from './companion-diary-export.ts'
export {
  MAX_MEMORY_BACKUP_BODY_BYTES,
  MAX_MEMORY_BACKUP_BODY_CHARS,
  MAX_MEMORY_BACKUP_BYTES,
  MAX_MEMORY_BACKUP_ITEMS,
  MEMORY_BACKUP_SCHEMA_VERSION,
  MEMORY_EXPORT_DOMAIN_ORDER,
  buildMemoryBackupFilename,
  buildMemoryJsonBackupFilename,
  deduplicateImportedMemories,
  defaultMemoryExportLabels,
  exportMemoriesToJson,
  exportMemoriesToMarkdown,
  parseMemoryBackupJson,
  resolveImportedMemoryScope,
  resolveMemoryExportDomain,
  type ImportedMemoryCandidate,
  type ImportedMemoryScopeResolution,
  type MemoryBackupParseErrorCode,
  type MemoryBackupParseResult,
  type MemoryExportDomain,
  type MemoryExportLabels,
  type MemoryExportOptions,
  type MemoryImportDeduplicationResult,
  type MemoryImportScopeContext,
  type MemoryImportScopeSkipReason,
  type MemoryJsonBackup,
  type MemoryJsonBackupItem,
  type MemoryJsonBackupOptions,
  type MemoryJsonBackupV1,
  type MemoryJsonBackupV2,
} from './memory-export.ts'

/**
 * Contribute the user entry and release all three namespaces with its fiber.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => mountMemoryUi(ctx, [memoryRemote, companionRemote, qqRemote], {
    createQqRemoteBridge,
    QqCompanionPane: LazyQqCompanionPane,
  }))
  registerTokenUsageUi(ctx)
  registerStudyWorkbenchUi(ctx)
}
