import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { matchesWrite, matchesReplacement } from '../src/authority.ts'
import { MemoryHost } from '../src/approval.ts'
import { createBM25Index } from '../src/bm25.ts'
import { refuseSecrets } from '../src/evolution.ts'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import type { MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

async function tempStore() {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-w1a-'))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-w1a-')) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, store: await MemoryStore.open(dir) }
}

const dummyRecord = (text: string): MemoryRecord => ({
  id: '00000000-0000-4000-8000-000000000001' as MemoryRecord['id'],
  factId: '00000000-0000-4000-8000-000000000001' as MemoryRecord['id'],
  category: 'user_fact',
  text,
  scope: { kind: 'global' },
  source: { sessionId: SessionId('s1'), seqs: [1], detail: 'origin', nature: 'reported' },
  createdAt: '2026-11-22T00:00:00.000Z',
  useCount: 0,
  lastUsedAt: '2026-11-22T00:00:00.000Z',
  status: 'active',
  approvedBy: 'owner-ui',
})

it('supports paraphrased writes and fenced code stripping while strictly rejecting polarity flips and foreign anchors', () => {
  expect(matchesWrite('记住我偏好热美式', '平时喜欢喝热美式')).toBe(true)
  expect(matchesWrite('我主要用 Python 和 Go 写后端', '常用 Python 与 Go 开发后端')).toBe(true)
  expect(matchesWrite('```\n不要喜欢\n```\n记住我喜欢热美式', '平时喜欢喝热美式')).toBe(true)

  expect(matchesWrite('今天在调试 avenlo-practice 的多 Agent 护栏', '调试 avenlo-practice 多 Agent 护栏')).toBe(true)

  // Negation polarity flip must hard-reject
  expect(matchesWrite('我不喜欢香菜；我喜欢咖啡', '用户喜欢香菜')).toBe(false)
  expect(matchesWrite('别用 Java 写脚本', '平时常用 Java')).toBe(false)
  // Missing technical anchor / hallucination
  expect(matchesWrite('我主要用 Python 和 Go 写后端', '常用 Python 与 Rust 开发后端')).toBe(false)
  expect(matchesWrite('我今天吃面', '用户偏好 TypeScript')).toBe(false)
  // Paraphrased replacement
  expect(matchesReplacement('请把我偏好 Java 更正为偏好 Rust', '平时喜欢用 Rust', dummyRecord('用户偏好 Java'))).toBe(true)
})

it('enhances BM25 with weighted Chinese unigrams/bigrams and C++/C#/.NET/k8s tokens', () => {
  const index = createBM25Index([
    { id: 'cpp', content: '系统底层使用 C++ 与 C# 编写扩展' },
    { id: 'dotnet', content: '服务运行在 .NET 8 与 k8s 集群中' },
    { id: 'tea', content: '茶室角落放着保温杯' },
  ])
  expect(index('C++')[0]?.id).toBe('cpp')
  expect(index('C#')[0]?.id).toBe('cpp')
  expect(index('.NET kubernetes').map(row => row.id)).toContain('dotnet')
  expect(index('茶')[0]?.id).toBe('tea')
})

it('rejects extended GitHub/GitLab/Slack/Google/JWT/PEM secret formats', () => {
  for (const secret of [
    'ghp_abcdefghijklmnopqrstuvwxyz123456',
    'github_pat_abcdefghijklmnopqrstuvwxyz123456',
    'glpat-abcdefghijklmnopqrst',
    'xoxb-1234567890-abcdef',
    'AIzaSyDummyKeyValueForTesting123456',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig',
    '-----BEGIN PRIVATE KEY-----\nabc',
  ]) {
    expect(() => { refuseSecrets(secret) }).toThrow(/敏感/)
  }
})

it('folds pinned, workspace, and top core user facts into core context for cold-start sessions without disturbing same-turn visible window', async () => {
  const { store } = await tempStore()
  const s1 = SessionId('origin-session'), s2 = SessionId('cold-start-session'), ws = WorkspaceId('ws-alpha')
  const f1 = (await store.remember({
    category: 'user_fact', text: '常驻全局偏好：极简回复',
    source: { sessionId: s1, seqs: [10], detail: 'origin', nature: 'reported' },
    scope: { kind: 'global' },
  }, { sessionId: s1, workspaceId: ws })).record!
  await store.setOwnerPreference(
    f1.id, { pinned: true, importance: 90 }, null, new AbortController().signal, { sessionId: s1, workspaceId: ws },
  )
  await store.remember({
    category: 'shared_experience', text: '本工作区固定用 pnpm@11',
    source: { sessionId: s1, seqs: [11], detail: 'origin', nature: 'reported' },
    scope: { kind: 'workspace', workspaceId: ws },
  }, { sessionId: s1, workspaceId: ws })

  // Same session with seqs [10, 11] visible -> empty (zero duplicate noise & zero snapshot drift!)
  expect(store.renderCoreContext(s1, new Set([10, 11]), { sessionId: s1, workspaceId: ws })).toBe('')

  // Cold-start session or post-compaction -> core memories are surfaced inside <core_memory>
  const cold = store.renderCoreContext(s2, new Set(), { sessionId: s2, workspaceId: ws })
  expect(cold).toContain('<core_memory>')
  expect(cold).toContain('极简回复')
  expect(cold).toContain('pnpm@11')
  void Context
})

it('formats readable Chinese scope labels in MemoryHost confirmation prompts', async () => {
  const { store } = await tempStore()
  let detail = ''
  const host = new MemoryHost(store, async (request) => {
    detail = request.questions[0]?.detail ?? ''
    return { answers: request.questions.map(q => ({ id: q.id, selected: ['取消'] })) }
  })
  await host.write({
    category: 'user_fact', text: '我有轻度过敏史', scope: { kind: 'global' },
    source: { sessionId: SessionId('scope-label-s'), seqs: [1], detail: 'orig', nature: 'reported' },
  }, { sessionId: SessionId('scope-label-s') }, {}, true)
  expect(detail).toContain('全局（global，所有会话可用）')
  expect(detail).not.toContain('{"kind":"global"}')
})

it('blocks inline-code quotes, multi-clause polarity swaps, and respects combined maxRecentBytes ceiling', async () => {
  expect(matchesWrite('记住：`我喜欢香菜`', '`我喜欢香菜`')).toBe(false)
  expect(matchesWrite('记住：`我喜欢香菜`', '我喜欢香菜')).toBe(false)
  expect(matchesWrite('我不喜欢Java，我讨厌PHP', '我喜欢Java，我不讨厌PHP')).toBe(false)
  expect(matchesWrite('我不喜欢Java，我讨厌PHP', '不喜欢Java，讨厌PHP')).toBe(true)

  const dir = await mkdtemp(join(tmpdir(), 'avenlo-memory-budget-'))
  cleanups.push(async () => { closeRuntimeDb(dir); await rm(dir, { recursive: true, force: true }) })
  const maxRecentBytes = 512
  const store = await MemoryStore.open(dir, { maxRecentBytes, maxRecentItems: 4 })
  const s1 = SessionId('budget-origin')
  const s2 = SessionId('budget-cold')
  const ws = WorkspaceId('ws-budget')
  for (let i = 0; i < 4; i += 1) {
    await store.remember({
      category: 'shared_experience',
      text: `关键工作区规则 ${String(i)}：${'A'.repeat(40)}`,
      source: { sessionId: s1, seqs: [i + 1], detail: 'origin', nature: 'reported' },
      scope: { kind: 'workspace', workspaceId: ws },
    }, { sessionId: s1, workspaceId: ws })
  }
  await store.appendRecent({
    text: `近期要点：${'B'.repeat(40)}`,
    source: { sessionId: s1, seqs: [99], detail: 'origin', nature: 'reported' },
    sharing: 'shared',
  })

  const recent = store.renderRecent(s2, new Set(), { sessionId: s2, workspaceId: ws })
  const unbudgeted = [recent, store.renderCoreContext(s2, new Set(), { sessionId: s2, workspaceId: ws })].filter(Boolean).join('\n')
  const remaining = maxRecentBytes - Buffer.byteLength(recent, 'utf8') - (recent.length > 0 ? 1 : 0)
  const core = store.renderCoreContext(s2, new Set(), { sessionId: s2, workspaceId: ws }, remaining)
  const combined = [recent, core].filter(Boolean).join('\n')
  expect(Buffer.byteLength(unbudgeted, 'utf8')).toBeGreaterThan(maxRecentBytes)
  expect(recent.length).toBeGreaterThan(0)
  expect(core.length).toBeGreaterThan(0)
  expect(Buffer.byteLength(combined, 'utf8')).toBeLessThanOrEqual(maxRecentBytes)
})
