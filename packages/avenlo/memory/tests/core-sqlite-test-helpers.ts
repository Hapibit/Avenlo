import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import {
  bumpMemoryDocRevInTx,
  commitMemoryDocumentDiffInTx,
  commitRecentNotesDiffInTx,
  loadCoreMemoryState,
  upsertPreferenceInTx,
} from '../src/core-memory-dao.ts'
import type { MemoryDocument, RecentDocument } from '../src/durable.ts'
import type { MemoryPreferencesDocument } from '../src/preferences.ts'
import { emptyMemories, emptyRecent } from '../src/store-policy.ts'

/**
 * 将内存文档种子直接写入 `avenlo-core.sqlite`（可接受目录或 `.sqlite` 路径），写完后立即释放池化连接。
 */
export function seedCoreMemoryDoc(
  dirOrDbPath: string,
  doc: Partial<MemoryDocument> & { readonly format?: 1 | 2 },
  options?: {
    readonly recent?: RecentDocument
    readonly preferences?: MemoryPreferencesDocument
  },
): void {
  const dbPath = resolveCoreDbPath(dirOrDbPath)
  const coreDb = openCoreDb(dbPath)
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      prepare('DELETE FROM memories').run()
      prepare('DELETE FROM memory_drafts').run()
      prepare('DELETE FROM memory_approvals').run()
      prepare('DELETE FROM memory_evolutions').run()
      const target: MemoryDocument = {
        format: 2,
        cautious: doc.cautious ?? false,
        drafts: doc.drafts ? [...doc.drafts] : [],
        records: doc.records ? [...doc.records] : [],
        approvals: doc.approvals ? [...doc.approvals] : [],
        evolutions: doc.evolutions ? [...doc.evolutions] : [],
      }
      commitMemoryDocumentDiffInTx(prepare, emptyMemories(), target)
      if (options?.recent !== undefined) {
        prepare('DELETE FROM memory_recent_notes').run()
        commitRecentNotesDiffInTx(prepare, emptyRecent().notes, options.recent.notes)
      }
      if (options?.preferences !== undefined) {
        prepare('DELETE FROM memory_preferences').run()
        for (const pref of options.preferences.items) {
          upsertPreferenceInTx(prepare, pref)
        }
      }
      bumpMemoryDocRevInTx(prepare)
    })
  } finally {
    coreDb.close()
  }
}

/**
 * 直接向 `avenlo-core.sqlite` 写入任意原始 payload 行（用于 Fail-Closed 损坏记录校验测试），写完立即关闭句柄。
 */
export function seedRawCoreMemoryRow(
  dirOrDbPath: string,
  table: 'memories' | 'memory_drafts' | 'memory_approvals' | 'memory_evolutions' | 'memory_recent_notes',
  id: string,
  payloadJson: string,
): void {
  const dbPath = resolveCoreDbPath(dirOrDbPath)
  const coreDb = openCoreDb(dbPath)
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      const now = new Date().toISOString()
      if (table === 'memories') {
        prepare(`
          INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
          VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, 'raw', NULL, NULL, NULL, ?, ?)
          ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json
        `).run(id, now, payloadJson)
      } else if (table === 'memory_drafts') {
        prepare('INSERT OR REPLACE INTO memory_drafts (id, created_at, payload_json) VALUES (?, ?, ?)').run(id, now, payloadJson)
      } else if (table === 'memory_approvals') {
        prepare('INSERT OR REPLACE INTO memory_approvals (id, created_at, payload_json) VALUES (?, ?, ?)').run(id, now, payloadJson)
      } else if (table === 'memory_evolutions') {
        prepare('INSERT OR REPLACE INTO memory_evolutions (id, created_at, payload_json) VALUES (?, ?, ?)').run(id, now, payloadJson)
      } else {
        prepare("INSERT OR REPLACE INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json) VALUES (?, 'session', 'raw', 0, ?, ?)").run(id, now, payloadJson)
      }
      bumpMemoryDocRevInTx(prepare)
    })
  } finally {
    coreDb.close()
  }
}

/** 从 `avenlo-core.sqlite` 读取最新持久化快照，读完后不滞留打开句柄。 */
export function readCoreMemoryDoc(dirOrDbPath: string): {
  readonly memories: MemoryDocument
  readonly recent: RecentDocument
  readonly preferences: MemoryPreferencesDocument
} {
  const dbPath = resolveCoreDbPath(dirOrDbPath)
  const coreDb = openCoreDb(dbPath)
  try {
    const state = loadCoreMemoryState(coreDb)
    return { memories: state.memories, recent: state.recent, preferences: state.preferences }
  } finally {
    coreDb.close()
  }
}

/**
 * 向 `avenlo-core.sqlite` 写入任意未强类型化文档行（专用于损坏账本验证测试，避免测试中出现 `as unknown` 强转）。
 */
export function seedRawCoreMemoryDocument(
  dirOrDbPath: string,
  doc: {
    readonly cautious?: boolean
    readonly records?: readonly Record<string, unknown>[]
    readonly drafts?: readonly Record<string, unknown>[]
    readonly approvals?: readonly Record<string, unknown>[]
    readonly evolutions?: readonly Record<string, unknown>[]
  },
): void {
  const dbPath = resolveCoreDbPath(dirOrDbPath)
  const coreDb = openCoreDb(dbPath)
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      prepare('DELETE FROM memories').run()
      prepare('DELETE FROM memory_drafts').run()
      prepare('DELETE FROM memory_approvals').run()
      prepare('DELETE FROM memory_evolutions').run()
      prepare("INSERT INTO memory_meta (key, value) VALUES ('cautious', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(doc.cautious ? '1' : '0')
      const now = new Date().toISOString()
      const str = (v: unknown, fb: string): string => (typeof v === 'string' ? v : fb)
      for (const row of doc.records ?? []) {
        const scope = typeof row.scope === 'object' && row.scope !== null ? row.scope as Record<string, unknown> : undefined
        prepare(`
          INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          str(row.id, ''), str(row.status, 'active'), str(row.category, 'user_fact'), str(row.kind, 'profile'),
          str(scope?.kind, 'global'), typeof scope?.id === 'string' ? scope.id : null, str(row.text, ''),
          typeof row.serialNo === 'number' ? row.serialNo : null,
          typeof row.validFrom === 'string' ? row.validFrom : null,
          typeof row.validTo === 'string' ? row.validTo : null,
          str(row.updatedAt, now), JSON.stringify(row),
        )
      }
      for (const row of doc.drafts ?? []) {
        prepare('INSERT INTO memory_drafts (id, created_at, payload_json) VALUES (?, ?, ?)').run(str(row.id, ''), str(row.createdAt, now), JSON.stringify(row))
      }
      for (const row of doc.approvals ?? []) {
        prepare('INSERT INTO memory_approvals (id, created_at, payload_json) VALUES (?, ?, ?)').run(str(row.id, ''), str(row.createdAt, now), JSON.stringify(row))
      }
      for (const row of doc.evolutions ?? []) {
        prepare('INSERT INTO memory_evolutions (id, created_at, payload_json) VALUES (?, ?, ?)').run(str(row.id, ''), str(row.createdAt, now), JSON.stringify(row))
      }
      bumpMemoryDocRevInTx(prepare)
    })
  } finally {
    coreDb.close()
  }
}

/** 关闭目标池化句柄并将非法字节覆盖写入 `avenlo-core.sqlite`（用于 Fail-Closed 损坏测试）。 */
export async function corruptCoreDbFile(dirOrDbPath: string, payload = '{broken-sqlite-header'): Promise<string> {
  const dbPath = resolveCoreDbPath(dirOrDbPath)
  closeCoreDb(dbPath)
  await mkdir(dirname(dbPath), { recursive: true })
  await writeFile(dbPath, payload, 'utf8')
  return dbPath
}
