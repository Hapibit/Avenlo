import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../src/store.ts'
import type { MemoryView } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('MemoryStore per-session mutedIds policy and SQLite persistence', () => {
  it('mutes and unmutes single items per session without deleting durable truth', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-muted-'))
    tempDirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const sessionId = SessionId('sess-muted-1')
      const workspaceId = WorkspaceId('ws-muted-1')
      const baseView: MemoryView = { sessionId, workspaceId }

      const globalRes = await store.remember({
        category: 'user_fact',
        text: '全局偏好：写文档尽量简洁少套话',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [1], detail: '用户偏好', nature: 'reported' },
      }, baseView)
      const wsRes = await store.remember({
        category: 'user_fact',
        text: '本项目统一使用 pnpm 禁止 npm',
        scope: { kind: 'workspace', workspaceId },
        source: { sessionId, seqs: [2], detail: '项目约定', nature: 'reported' },
      }, baseView)
      expect(globalRes.state).toBe('active')
      expect(wsRes.state).toBe('active')
      const globalRecord = globalRes.record
      const wsRecord = wsRes.record
      expect(globalRecord).toBeDefined()
      expect(wsRecord).toBeDefined()
      if (globalRecord === undefined || wsRecord === undefined) return

      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [] })
      expect(store.listApproved(store.applySessionPolicyToView(baseView)).map(r => r.id)).toContain(globalRecord.id)
      expect(store.listApproved(store.applySessionPolicyToView(baseView)).map(r => r.id)).toContain(wsRecord.id)

      store.muteRecordForSession(sessionId, wsRecord.id)
      const mutedView = store.applySessionPolicyToView(baseView)
      expect(store.get(wsRecord.id, mutedView)).toBeUndefined()
      expect(store.listApproved(mutedView).map(r => r.id)).not.toContain(wsRecord.id)
      expect(store.listApproved(mutedView).map(r => r.id)).toContain(globalRecord.id)
      // Owner view (no session policy applied) still sees durable records untouched.
      expect(store.listApproved(baseView)).toHaveLength(2)
      // Core candidates & health index must exclude muted records while keeping unmuted records visible.
      const coreIds = store.listActiveCoreCandidates(sessionId, new Set(), mutedView).map(c => c.id)
      expect(coreIds).not.toContain(wsRecord.id)
      expect(coreIds).toContain(globalRecord.id)
      expect(store.inspectHealth(mutedView).summary.activeCount).toBe(1)

      store.unmuteRecordForSession(sessionId, wsRecord.id)
      expect(store.get(wsRecord.id, store.applySessionPolicyToView(baseView))?.id).toBe(wsRecord.id)

      store.clearSessionPolicy(sessionId)
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [] })
    } finally {
      store.close()
    }
  })

  it('persists per-session mutedIds in core SQLite across reopen and runtime-only session disposal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-muted-persist-'))
    tempDirs.push(dir)
    let store = await MemoryStore.open(dir)
    try {
      const sessionId = SessionId('sess-muted-persist-1')
      const workspaceId = WorkspaceId('ws-muted-persist')
      const baseView: MemoryView = { sessionId, workspaceId }
      const saved = await store.remember({
        category: 'user_fact',
        text: '持久化忽略验证：全局偏好写文档要简洁',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [1], detail: 'persist', nature: 'reported' },
      }, baseView)
      expect(saved.record).toBeDefined()
      if (saved.record === undefined) return
      const recordId = saved.record.id

      store.muteRecordForSession(sessionId, recordId)
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [recordId] })

      // Simulates session/disposed: runtime RAM entry is released while persisted mutedIds remain.
      store.clearSessionPolicy(sessionId, { keepPersistedMuted: true })
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [recordId] })
      expect(store.applySessionPolicyToView(baseView).mutedIds?.has(recordId)).toBe(true)
      expect(store.listApproved(store.applySessionPolicyToView(baseView))).toEqual([])
      store.close()

      store = await MemoryStore.open(dir)
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [recordId] })
      expect(store.applySessionPolicyToView(baseView).mutedIds?.has(recordId)).toBe(true)
      expect(store.listApproved(store.applySessionPolicyToView(baseView))).toEqual([])
      // Explicit caller override still wins over persisted mutedIds.
      expect(store.applySessionPolicyToView({ ...baseView, mutedIds: new Set() }).mutedIds?.size).toBe(0)

      // Unmuting clears the persisted entry so later opens stay unmuted.
      store.unmuteRecordForSession(sessionId, recordId)
      store.close()
      store = await MemoryStore.open(dir)
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [] })
      expect(store.applySessionPolicyToView(baseView).mutedIds).toBeUndefined()
      expect(store.listApproved(store.applySessionPolicyToView(baseView)).map(r => r.id)).toContain(recordId)

      // The explicit reset path also removes persisted mutedIds.
      store.muteRecordForSession(sessionId, recordId)
      store.clearSessionPolicy(sessionId)
      store.close()
      store = await MemoryStore.open(dir)
      expect(store.getSessionPolicy(sessionId)).toEqual({ mutedIds: [] })
    } finally {
      store.close()
    }
  })
})
