import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { inferMemoryMetadata } from '../src/confirmation-policy.ts'
import { sameFact } from '../src/evolution.ts'
import { isRelatedReplacementTarget } from '../src/authority.ts'
import { rerankRecallCandidates } from '../src/llm-index.ts'
import { renderCoreContextFromRecords, renderRecentContext } from '../src/store-context.ts'
import type { MemoryId, MemoryPreference, MemoryRecord, RecentNote } from '../src/types.ts'

function makeRecord(overrides: Omit<Partial<MemoryRecord>, 'id' | 'factId'> & { id: string; factId?: string; text: string }): MemoryRecord {
  const now = '2026-12-08T10:00:00.000Z'
  return {
    id: overrides.id as MemoryId,
    factId: (overrides.factId ?? overrides.id) as MemoryId,
    category: overrides.category ?? 'user_fact',
    text: overrides.text,
    status: 'active',
    scope: overrides.scope ?? { kind: 'global' },
    source: overrides.source ?? { kind: 'owner-ui', operationId: 'op-1', nature: 'reported', detail: 'owner' },
    createdAt: overrides.createdAt ?? now,
    lastUsedAt: overrides.lastUsedAt ?? now,
    approvedBy: overrides.approvedBy ?? 'owner',
    useCount: overrides.useCount ?? 0,
    ...(overrides.domain === undefined ? {} : { domain: overrides.domain }),
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
    ...(overrides.topic === undefined ? {} : { topic: overrides.topic }),
    ...(overrides.tags === undefined ? {} : { tags: overrides.tags }),
    ...(overrides.mastery === undefined ? {} : { mastery: overrides.mastery }),
    ...(overrides.contextCondition === undefined ? {} : { contextCondition: overrides.contextCondition }),
  }
}

describe('pitfall metadata, running-turn rerank, context protection, and workspace recent-note isolation', () => {
  it('keeps non-study troubleshooting memories containing 已解决/已修复 active instead of hiding them as resolved', () => {
    const pitfall = inferMemoryMetadata({
      text: '已解决 Windows PowerShell 5.1 不支持 && 的报错踩坑，以后脚本统一用分号。',
      scopeKind: 'workspace',
    })
    expect(pitfall.domain).toBe('project')
    expect(pitfall.kind).toBe('pitfall')
    expect(pitfall.mastery).toBe('active')

    const studyMastered = inferMemoryMetadata({
      text: '高数里的洛必达法则我已经掌握了',
      domain: 'study',
    })
    expect(studyMastered.mastery).toBe('reviewing')
  })

  it('runs model-first listwise rerank during active tool execution when agent.status === running', async () => {
    const records = [
      makeRecord({ id: 'r1', text: '平时喜欢喝美式咖啡' }),
      makeRecord({ id: 'r2', text: '本项目统一使用 pnpm 管理 monorepo 依赖' }),
      makeRecord({ id: 'r3', text: '周末喜欢爬山看电影' }),
    ]
    const streamMock = vi.fn(() => (async function* () {
      yield { type: 'text-delta', text: '[2, 1]' }
    })())
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('llm' as never, { stream: streamMock } as never)
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'deepseek', model: 'deepseek-chat' } })
    const runningAgent = {
      status: 'running',
      session: { id: SessionId('sess-active') },
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    }
    const res = await rerankRecallCandidates({
      ctx,
      agent: runningAgent as never,
      query: '项目用什么包管理器',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(res.rerankedBy).toBe('llm-listwise')
    expect(res.records.map(r => r.id)).toEqual(['r2', 'r1'])
    expect(streamMock).toHaveBeenCalledTimes(1)
  })

  it('protects workspace facts and <memory_index> from excessive pinned rows and filters feedback by contextHint', () => {
    const pinnedRecords = Array.from({ length: 8 }, (_, idx) => makeRecord({
      id: `pin-${String(idx + 1)}`,
      text: `长期置顶习惯条目 ${String(idx + 1)}：${'保持清晰简洁的中文表达与工程规范。'.repeat(5)}`,
    }))
    const workspaceFact = makeRecord({
      id: 'ws-1',
      scope: { kind: 'workspace', workspaceId: WorkspaceId('ws-alpha') },
      domain: 'project',
      kind: 'convention',
      text: '当前工作区约定使用 tsdown 编译客户端产物',
    })
    const studyFeedback = makeRecord({
      id: 'fb-study',
      domain: 'study',
      kind: 'feedback',
      contextCondition: 'study',
      text: '讲题时别直接给完整答案，先给一步提示',
    })
    const codingFeedback = makeRecord({
      id: 'fb-coding',
      domain: 'project',
      kind: 'feedback',
      contextCondition: 'coding',
      text: '写代码时不要擅自重构无关文件',
    })
    const extraOverflow = Array.from({ length: 10 }, (_, idx) => makeRecord({
      id: `extra-${String(idx + 1)}`,
      domain: 'project',
      kind: 'decision',
      topic: `模块-${String(idx + 1)}`,
      text: `架构决策 ${String(idx + 1)}：接口层与实现层解耦。`,
    }))
    const preferences: MemoryPreference[] = pinnedRecords.map(row => ({
      factId: row.factId,
      pinned: true,
      importance: 5,
      updatedAt: row.createdAt,
    }))

    const res = renderCoreContextFromRecords({
      approvedRecords: [...pinnedRecords, workspaceFact, studyFeedback, codingFeedback, ...extraOverflow],
      preferences,
      maxBytesCap: 4096,
      sessionId: SessionId('sess-1'),
      visible: new Set(),
      contextHint: 'coding',
    })
    expect(res.ids.has('ws-1' as MemoryId)).toBe(true)
    expect(res.ids.has('fb-coding' as MemoryId)).toBe(true)
    expect(res.ids.has('fb-study' as MemoryId)).toBe(false)
    expect(res.text).toContain('<memory_index>')
  })

  it('isolates workspace-scoped shared RecentNotes across unrelated workspaces', () => {
    const noteA: RecentNote = {
      id: 'note-a',
      at: '2026-12-08T10:00:00.000Z',
      text: '刚才在 Alpha 仓库完成了路由重构',
      source: { kind: 'session', sessionId: SessionId('sess-old'), seqs: [1], nature: 'reported', detail: 'chat' },
      sharing: 'shared',
      workspaceId: 'ws-alpha',
      shadowedSeqs: [],
    }
    const noteGlobal: RecentNote = {
      id: 'note-global',
      at: '2026-12-08T10:01:00.000Z',
      text: '跨项目通用的最近约定',
      source: { kind: 'session', sessionId: SessionId('sess-old'), seqs: [2], nature: 'reported', detail: 'chat' },
      sharing: 'shared',
      shadowedSeqs: [],
    }
    const renderedBeta = renderRecentContext({
      boundedNotes: [noteA, noteGlobal],
      getActiveRecord: () => undefined,
      sessionId: SessionId('sess-new'),
      visible: new Set(),
      view: { sessionId: SessionId('sess-new'), workspaceId: WorkspaceId('ws-beta') },
    })
    expect(renderedBeta).not.toContain('Alpha 仓库')
    expect(renderedBeta).toContain('跨项目通用')
  })

  it('matches expanded fact slots and topic/tags on concise user corrections', () => {
    const oldPkg = makeRecord({ id: 'old-pkg', text: '项目统一使用 yarn 管理依赖', topic: '依赖管理', tags: ['yarn'] })
    expect(sameFact('前端改用 pnpm 管理依赖', oldPkg)).toBe(true)
    expect(isRelatedReplacementTarget('改用 pnpm', '项目统一改用 pnpm', oldPkg)).toBe(true)
  })

  it('blocks cross-workspace read, remove, and unshare of workspace-scoped shared RecentNotes in MemoryStore', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const nodePath = await import('node:path')
    const { MemoryStore } = await import('../src/store.ts')
    const dir = await mkdtemp(nodePath.join(tmpdir(), 'avenlo-mem-recent-iso-'))
    const store = await MemoryStore.open(dir)
    try {
      const alphaNote = await store.appendRecent({
        text: 'Alpha 仓库近期共享进度',
        source: { kind: 'session', sessionId: SessionId('sess-a1'), seqs: [1], nature: 'reported', detail: 'chat' },
        sharing: 'shared',
        workspaceId: WorkspaceId('ws-alpha'),
      })
      const viewAlphaPeer = { sessionId: SessionId('sess-a2'), workspaceId: WorkspaceId('ws-alpha') }
      const viewBeta = { sessionId: SessionId('sess-b1'), workspaceId: WorkspaceId('ws-beta') }
      expect(store.recentNotes(viewAlphaPeer).map(n => n.id)).toContain(alphaNote.id)
      expect(store.recentNotes(viewBeta).map(n => n.id)).not.toContain(alphaNote.id)
      await expect(store.removeRecentNote(alphaNote.id, undefined, viewBeta)).rejects.toThrow(/不可见/u)
      await expect(store.unshareRecentNote(alphaNote.id, undefined, viewBeta)).rejects.toThrow(/不可见/u)
      expect(await store.removeRecentNote(alphaNote.id, undefined, viewAlphaPeer)).toBe(true)
    } finally {
      store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
