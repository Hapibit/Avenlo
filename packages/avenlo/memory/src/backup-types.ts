/** Pure backup-import boundary data types shared between Host and Client (zero Node imports). */
import type { MemoryCategory, MemoryDomain, MemoryKind, MemoryScope } from './types.ts'

/** 会话侧备份导入单条记忆载荷（边界严格校验全部元数据字段）。 */
export interface MemoryBackupImportInput {
  readonly text: string
  readonly category: MemoryCategory
  readonly scopeKind?: MemoryScope['kind'] | undefined
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly pinned?: boolean | undefined
  readonly expiresAt?: string | undefined
}

/** Owner 全局备份导入单条记忆载荷（边界严格校验全部元数据字段）。 */
export interface MemoryOwnerBackupImportInput {
  readonly text: string
  readonly category: MemoryCategory
  readonly scope?: MemoryScope | undefined
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly pinned?: boolean | undefined
  readonly expiresAt?: string | undefined
}
