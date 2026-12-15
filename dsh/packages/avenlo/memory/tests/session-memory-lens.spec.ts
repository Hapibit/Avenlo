import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../src/store.ts'
import { renderRecentContext } from '../src/store-context.ts'
import type { MemoryView, RecentNote } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('MemoryStore ephemeral session memory lens and per-item mute', () => {
  it('filters global/all records by lens and mutes/unmutes single items without deleting durable truth', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-lens-'))
    tempDirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const sessionId = SessionId('sess-lens-1')
      const workspaceId = WorkspaceId('ws-lens-1')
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

      expect(store.getSessionPolicy(sessionId)).toEqual({ lens: 'full', mutedIds: [] })
      expect(store.listApproved(store.applySessionPolicyToView(baseView)).map(r => r.id)).toContain(globalRecord.id)
      expect(store.listApproved(store.applySessionPolicyToView(baseView)).map(r => r.id)).toContain(wsRecord.id)

      store.setSessionLens(sessionId, 'workspace')
      const wsOnlyView = store.applySessionPolicyToView(baseView)
      const wsOnlyIds = store.listApproved(wsOnlyView).map(r => r.id)
      expect(wsOnlyIds).not.toContain(globalRecord.id)
      expect(wsOnlyIds).toContain(wsRecord.id)

      store.setSessionLens(sessionId, 'incognito')
      const incognitoView = store.applySessionPolicyToView(baseView)
      expect(store.listApproved(incognitoView)).toEqual([])
      const incognitoRecall = await store.recallDetailed('pnpm', incognitoView, undefined, 5)
      expect(incognitoRecall.records).toEqual([])
      // Owner view (no session policy applied) still sees durable records untouched.
      expect(store.listApproved(baseView)).toHaveLength(2)

      store.setSessionLens(sessionId, 'full')
      store.muteRecordForSession(sessionId, wsRecord.id)
      const mutedView = store.applySessionPolicyToView(baseView)
      expect(store.get(wsRecord.id, mutedView)).toBeUndefined()
      expect(store.listApproved(mutedView).map(r => r.id)).not.toContain(wsRecord.id)
      expect(store.listApproved(mutedView).map(r => r.id)).toContain(globalRecord.id)
      // Core candidates & health index must exclude muted records while keeping unmuted records visible.
      const coreIds = store.listActiveCoreCandidates(sessionId, new Set(), mutedView).map(c => c.id)
      expect(coreIds).not.toContain(wsRecord.id)
      expect(coreIds).toContain(globalRecord.id)
      expect(store.inspectHealth(mutedView).summary.activeCount).toBe(1)
      expect(store.inspectHealth(incognitoView).summary.activeCount).toBe(0)

      // Recent notes without memoryIds must still honor incognito & workspace lenses.
      const globalRecentNote: RecentNote = {
        id: 'note-global-1',
        text: '全局近期摘要：准备升级依赖',
        sharing: 'shared',
        at: '2026-12-12T00:00:00.000Z',
        source: { sessionId: SessionId('sess-other'), seqs: [1], detail: 'note', nature: 'reported' },
        shadowedSeqs: [],
      }
      const wsRecentNote: RecentNote = {
        id: 'note-ws-1',
        text: '本项目近期摘要：完成胶囊切换',
        sharing: 'shared',
        workspaceId,
        at: '2026-12-12T00:01:00.000Z',
        source: { sessionId: SessionId('sess-other'), seqs: [2], detail: 'note', nature: 'reported' },
        shadowedSeqs: [],
      }
      const incognitoRecent = renderRecentContext({
        boundedNotes: [globalRecentNote, wsRecentNote],
        getActiveRecord: () => undefined,
        sessionId,
        visible: new Set(),
        view: { sessionId, workspaceId, lens: 'incognito' },
      })
      expect(incognitoRecent).toBe('')
      const wsOnlyRecent = renderRecentContext({
        boundedNotes: [globalRecentNote, wsRecentNote],
        getActiveRecord: () => undefined,
        sessionId,
        visible: new Set(),
        view: { sessionId, workspaceId, lens: 'workspace' },
      })
      expect(wsOnlyRecent).not.toContain('全局近期摘要')
      expect(wsOnlyRecent).toContain('本项目近期摘要')

      store.unmuteRecordForSession(sessionId, wsRecord.id)
      expect(store.get(wsRecord.id, store.applySessionPolicyToView(baseView))?.id).toBe(wsRecord.id)

      store.clearSessionPolicy(sessionId)
      expect(store.getSessionPolicy(sessionId)).toEqual({ lens: 'full', mutedIds: [] })
    } finally {
      store.close()
    }
  })
})
