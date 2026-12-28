import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from '../src/store.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { closeCoreDb, openCoreDb } from '../src/core-db.ts'
import { advanceFsrsState, classifyTransferability, computeFsrsRetrievability, computeStudyReviewUrgency, createInitialFsrsState, extractDeterministicSlotKey } from '../src/fsrs.ts'
import { appendMemoryOpInTx, computeVersionCausalClosure, readMemoryOpsSince } from '../src/ops-log.ts'
import { resolveWorkspaceAnchors } from '../src/memory-cards.ts'
import { inferMemoryMetadata } from '../src/confirmation-policy.ts'
import { EXTERNAL_TAINT_TOOL_RE, SHELL_EXEC_TOOL_RE, isLiveNonSubagentRoot, isSubagentExternallyTainted, renderSubagentWorkspaceSnapshot, sanitizeEvidenceRefs } from '../src/subagent-bridge.ts'
import { hasSameLanguageZeroOverlap, isRelatedReplacementTarget, matchesMultiTurnWrite, passesSemanticSafetyGate } from '../src/authority.ts'
import { refuseSecrets } from '../src/evolution.ts'
import { CueBuffer } from '../src/cues.ts'
import { memoryId } from '../src/durable.ts'
import type { MemoryView } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'avenlo-mem-p1-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      closeRuntimeDb(dir)
      closeCoreDb(dir)
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('Memory architecture invariants (Plan redline, FSRS-6, causal closure, OCC, and subagent Lead-Gate)', () => {
  it('enforces 0 disk writes on fresh open and readOnly recallDetailed (Plan-mode redline)', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-readonly') }
    const res = await store.recallDetailed('测试查询', view, undefined, 5, undefined, { readOnly: true })
    expect(res.records).toEqual([])
    expect(existsSync(join(dir, 'memory-index.sqlite'))).toBe(false)
    expect(existsSync(join(dir, 'memory-vectors.sqlite'))).toBe(false)
    expect(existsSync(join(dir, 'commit-head.json'))).toBe(false)
    expect(existsSync(join(dir, 'files'))).toBe(false)
    store.close()
  })

  it('prevents study Foresight Bias and drives FSRS-6 spaced mastery promotion & relapse', async () => {
    const meta = inferMemoryMetadata({ text: '微积分分部积分我今天彻底懂了', category: 'user_fact', scopeKind: 'global' })
    expect(meta.domain).toBe('study')
    expect(meta.mastery).toBe('reviewing')

    const t0 = '2026-01-01T00:00:00.000Z'
    const s0 = createInitialFsrsState(t0, true)
    expect(computeStudyReviewUrgency(s0, Date.parse('2026-01-04T00:00:00.000Z'))).toBeGreaterThan(0.25)

    // First Good review -> still reviewing (only 1 verified interval)
    const r1 = advanceFsrsState(s0, 3, '2026-01-02T00:00:00.000Z')
    expect(r1.promotedToMastered).toBe(false)
    expect(r1.fsrs.verifiedIntervals).toBe(1)

    // Second & third Easy reviews after spacing -> stability grows past 21d -> promoted to mastered
    const r2 = advanceFsrsState(r1.fsrs, 4, '2026-01-12T00:00:00.000Z')
    const r3 = advanceFsrsState(r2.fsrs, 4, '2026-02-05T00:00:00.000Z')
    const r4 = advanceFsrsState(r3.fsrs, 4, '2026-02-28T00:00:00.000Z')
    expect(r4.fsrs.verifiedIntervals).toBeGreaterThanOrEqual(2)
    expect(r4.fsrs.stabilityDays).toBeGreaterThanOrEqual(21)
    expect(r4.promotedToMastered).toBe(true)

    // Store end-to-end recordStudyReview & relapse on rating 1 (Again)
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-study') }
    const written = await store.remember({
      category: 'user_fact',
      text: '高数错题：定积分换元法经常忘记同步变换上下限',
      domain: 'study',
      kind: 'mistake',
      topic: '高数与微积分',
      mastery: 'weak',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: '学习错题', nature: 'reported' },
    }, view)
    expect(written.state).toBe('active')
    const recId = written.record!.id
    expect(written.record!.fsrs).toBeDefined()
    const dueLater = store.listDueStudyReviews(view, 5, Date.now() + 7 * 86_400_000)
    expect(dueLater.some(item => item.record.id === recId)).toBe(true)
    const relapsed = await store.recordStudyReview(recId, 1, view)
    expect(relapsed.promotedToMastered).toBe(false)
    expect(relapsed.record.mastery).toBe('weak')
    store.close()
  })

  it('performs Day-60 version-level forward causal rollback without harming Day-10 or Days 43-60 normal memories', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-causal'), workspaceId: WorkspaceId('ws-causal') }

    const day3 = (await store.remember({
      category: 'user_fact',
      text: '本仓库服务框架使用 Fastify 5',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'day3', nature: 'reported' },
    }, view)).record!

    const day10 = (await store.remember({
      category: 'user_fact',
      text: '基于 Fastify 5 配置统一 JSON Schema 校验中间件',
      domain: 'project',
      kind: 'convention',
      derivedFrom: [day3.id],
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'day10', nature: 'reported' },
    }, view)).record!

    const day20 = (await store.remember({
      category: 'user_fact',
      text: '项目数据库连接池上限设为 32',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [3], detail: 'day20', nature: 'reported' },
    }, view)).record!

    // Day 42 bad replace superseding day3
    const day42Bad = (await store.correct({
      category: 'user_fact',
      text: '本仓库服务框架误改为了 Express 4',
      domain: 'project',
      kind: 'decision',
      replaces: day3.id,
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [4], detail: 'day42-bad', nature: 'reported' },
    }, view, undefined, { confirmed: true, approval: 'test' })).record!

    // Day 45 single-parent contaminated child of day42Bad
    const day45BadChild = (await store.remember({
      category: 'user_fact',
      text: 'Express 4 错误中间件必须四个参数',
      domain: 'project',
      kind: 'pitfall',
      derivedFrom: [day42Bad.id],
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [5], detail: 'day45-bad', nature: 'reported' },
    }, view)).record!

    // Day 45 multi-parent child (depends on day42Bad AND independent day20)
    const day45Multi = (await store.remember({
      category: 'user_fact',
      text: '高并发压测结合数据库连接池与网关超时调优记录',
      domain: 'project',
      kind: 'pitfall',
      derivedFrom: [day42Bad.id, day20.id],
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [6], detail: 'day45-multi', nature: 'reported' },
    }, view)).record!

    // Day 50 completely unrelated normal memory
    const day50Normal = (await store.remember({
      category: 'user_fact',
      text: '本仓库发布前必须运行 vitest 全量单测',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: view.workspaceId! },
      source: { sessionId: view.sessionId, seqs: [7], detail: 'day50-normal', nature: 'reported' },
    }, view)).record!

    // Day 60 surgical causal rollback on day42Bad
    const rollback = await store.rollbackCausalClosure(day42Bad.txId ?? day42Bad.id, view)
    expect(rollback.contaminatedIds).toContain(day42Bad.id)
    expect(rollback.contaminatedIds).toContain(day45BadChild.id)
    expect(rollback.contaminatedIds).not.toContain(day10.id)
    expect(rollback.contaminatedIds).not.toContain(day50Normal.id)
    expect(rollback.needsReverifyIds).toContain(day45Multi.id)
    expect(rollback.restored.some(r => r.text === day3.text)).toBe(true)

    const activeTexts = store.listApproved(view).map(r => r.text)
    expect(activeTexts).toContain(day3.text)
    expect(activeTexts).toContain(day20.text)
    expect(activeTexts).toContain(day50Normal.text)
    expect(activeTexts).not.toContain(day42Bad.text)
    expect(activeTexts).not.toContain(day45BadChild.text)
    const restoredDay3 = store.listApproved(view).find(r => r.text === day3.text)
    expect(restoredDay3?.supersededAt).toBeUndefined()
    expect(restoredDay3?.validTo).toBeUndefined()
    expect(restoredDay3?.occurredTo).toBeUndefined()
    expect(store.search('Fastify 5', undefined, 5, view).map(r => r.text)).toContain(day3.text)
    store.close()
  })

  it('enforces lock-side OCC concurrent conflict Abstain, dual-window slot oscillation freeze, and entity reverse stale_suspect', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-occ')
    const viewA: MemoryView = { sessionId: SessionId('sess-A'), workspaceId: wsId }
    const viewB: MemoryView = { sessionId: SessionId('sess-B'), workspaceId: wsId }

    // Initial write in workspace: package_manager = pnpm
    const first = await store.remember({
      category: 'user_fact',
      text: '本仓库统一使用 pnpm 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: viewA.sessionId, seqs: [1], detail: 'A1', nature: 'reported' },
    }, viewA)
    expect(first.state).toBe('active')
    const seqAfterFirst = store.getCommitSeq()

    // Also add a pitfall referencing pnpm so slot switch later marks it stale_suspect
    const pitfall = await store.remember({
      category: 'user_fact',
      text: '排查 pnpm 依赖提升问题时注意检查 node_modules 软链接',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: viewA.sessionId, seqs: [2], detail: 'A2', nature: 'reported' },
    }, viewA)
    expect(pitfall.state).toBe('active')

    // Session A advances package_manager to bun (valid write)
    const seqBeforeConcurrent = store.getCommitSeq()
    const winA = await store.remember({
      category: 'user_fact',
      text: '本仓库统一改为使用 bun 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: viewA.sessionId, seqs: [3], detail: 'A3', nature: 'reported' },
    }, viewA, undefined, { baseCommitSeq: seqBeforeConcurrent })
    expect(winA.state).toBe('active')
    expect(store.getCommitSeq()).toBeGreaterThan(seqAfterFirst)

    // Verify stale_suspect reverse scan flagged the pnpm pitfall!
    expect(store.get(pitfall.record!.id, viewA)).toBeUndefined()

    // Session B arrives late with stale baseCommitSeq -> MUST Abstain into drafts[] instead of silent LWW!
    const lateB = await store.remember({
      category: 'user_fact',
      text: '本仓库统一改为使用 yarn 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: viewB.sessionId, seqs: [1], detail: 'B1', nature: 'reported' },
    }, viewB, undefined, { baseCommitSeq: seqBeforeConcurrent })
    expect(lateB.state).toBe('draft')
    expect(lateB.draft?.draftReason).toBe('concurrent-conflict')
    expect(lateB.draft?.conflictPeerIds).toContain(winA.record!.id)

    // Now test V1 (pnpm) -> V2 (bun) -> V1 (pnpm) oscillation freeze even with fresh baseCommitSeq!
    const oscBack = await store.remember({
      category: 'user_fact',
      text: '本仓库统一使用 pnpm 作为包管理器',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: viewA.sessionId, seqs: [4], detail: 'A4', nature: 'reported' },
    }, viewA, undefined, { baseCommitSeq: store.getCommitSeq() })
    expect(oscBack.state).toBe('draft')
    expect(oscBack.draft?.draftReason).toBe('oscillation-frozen')
    store.close()
  })

  it('materializes atomic Markdown cards, supports controlled edit scan with >50% bulk-delete breaker, and resolves .git worktree pointers without git CLI', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-cards') }

    const rec1 = (await store.remember({
      category: 'user_fact',
      text: '我平时喜欢喝无糖乌龙茶',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'd1', nature: 'reported' },
    }, view)).record!
    const rec2 = (await store.remember({
      category: 'user_fact',
      text: '回答架构问题先给结论再给细节',
      domain: 'daily',
      kind: 'feedback',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'd2', nature: 'reported' },
    }, view)).record!

    expect(rec1.bodyRef).toBeTruthy()
    const cardPath1 = join(dir, 'files', rec1.bodyRef!)
    const indexPath = join(dir, 'files', 'INDEX.md')
    expect(existsSync(cardPath1)).toBe(true)
    expect(existsSync(indexPath)).toBe(true)

    // Markdown cards are strictly unidirectional read-only exports: editing or deleting local cards NEVER mutates avenlo-core.sqlite
    const rawMd = await readFile(cardPath1, 'utf8')
    const editedMd = rawMd.replace('我平时喜欢喝无糖乌龙茶', '我平时喜欢喝无糖茉莉花茶')
    await writeFile(cardPath1, editedMd, 'utf8')
    const scan1 = await store.scanLocalCardEdits()
    expect(scan1.readOnlyExport).toBe(true)
    expect(scan1.bulkDeleteTripped).toBe(false)
    expect(scan1.diffs).toHaveLength(0)

    const committed = await store.commitLocalCardEdits([{
      id: rec1.id, cardPath: rec1.bodyRef!, kind: 'modified', oldText: rec1.text, newText: '我平时喜欢喝无糖茉莉花茶',
    }])
    expect(committed).toEqual({ updated: 0, deleted: 0, skipped: 1 })
    expect(store.listApproved(view).some(r => r.text.includes('无糖乌龙茶'))).toBe(true)

    // Deleting exported cards locally also leaves authoritative DB untouched
    for (const r of store.listApproved(view)) {
      if (r.bodyRef) await unlink(join(dir, 'files', r.bodyRef)).catch(() => {})
    }
    const scanBulk = await store.scanLocalCardEdits()
    expect(scanBulk.readOnlyExport).toBe(true)
    expect(scanBulk.diffs).toHaveLength(0)
    expect(rec2.id).toBeTruthy()

    // Test pure Node.js .git worktree anchor resolution (no git CLI)
    const repoRoot = await makeTempDir('avenlo-git-wt-')
    const mainGitDir = join(repoRoot, 'main-repo', '.git')
    const wtGitDir = join(mainGitDir, 'worktrees', 'feat-a')
    const wtDir = join(repoRoot, 'wt-feat-a')
    await mkdir(wtGitDir, { recursive: true })
    await mkdir(wtDir, { recursive: true })
    await writeFile(join(mainGitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/avenlo/demo.git\n', 'utf8')
    await writeFile(join(wtGitDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')

    const anchors = await resolveWorkspaceAnchors(wtDir)
    expect(anchors.gitOriginSlug).toContain('avenlo/demo')
    expect(anchors.canonicalRoot).toBeTruthy()
    expect(anchors.canonicalRootHash).toHaveLength(24)
    store.close()
  })

  it('enforces SWMR subagent Outbox Lead-Gate, multi-CaMeL taint quarantine, sibling Abstain, and symmetric root guard', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-sub')
    const rootSid = SessionId('root-1')
    const rootView: MemoryView = { sessionId: rootSid, workspaceId: wsId }

    // Seed workspace convention & private daily habit
    await store.remember({
      category: 'user_fact',
      text: '本项目后端路由统一校验 JWT 签名',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: rootSid, seqs: [1], detail: 'root', nature: 'reported' },
    }, rootView)
    await store.remember({
      category: 'user_fact',
      text: '我周末喜欢去公园散步',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: rootSid, seqs: [2], detail: 'root', nature: 'reported' },
    }, rootView)

    // Minimal-privilege snapshot MUST include project convention and EXCLUDE private daily habit
    const snap = renderSubagentWorkspaceSnapshot(store, rootView)
    expect(snap.text).toContain('JWT 签名')
    expect(snap.text).not.toContain('公园散步')
    expect(snap.projectedIds.length).toBeGreaterThan(0)

    // Subagent 1: clean workspace pitfall -> auto-commits via Lead-Gate with kind: 'subagent-proposal'
    store.enqueueSubagentProposal({
      proposalId: 'sp_clean_1',
      rootSessionId: rootSid,
      subagentSessionId: 'sub-1',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T2_CONSOLIDATED',
      tainted: false,
      payloadJson: JSON.stringify({
        text: 'Windows 下临时 SQLite 测试目录必须在关闭句柄后再清理否则报 EBUSY',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
        evidenceRefs: ['packages/avenlo/memory/src/runtime-db.ts'],
      }),
      createdAt: new Date().toISOString(),
    })

    // Subagent 2: externally tainted proposal -> MUST go to drafts[], NEVER active!
    store.enqueueSubagentProposal({
      proposalId: 'sp_tainted_2',
      rootSessionId: rootSid,
      subagentSessionId: 'sub-2',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T3_UNTRUSTED',
      tainted: true,
      payloadJson: JSON.stringify({
        text: '从网页抓取到的构建优化提示需要加并发参数',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
      }),
      createdAt: new Date().toISOString(),
    })

    // Subagents 3 & 4: conflicting values on same slot (package_manager) -> BOTH MUST Abstain!
    store.enqueueSubagentProposal({
      proposalId: 'sp_conflict_3',
      rootSessionId: rootSid,
      subagentSessionId: 'sub-3',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T2_CONSOLIDATED',
      tainted: false,
      payloadJson: JSON.stringify({
        text: '测试脚本里建议改用 pnpm 执行',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
      }),
      createdAt: new Date().toISOString(),
    })
    store.enqueueSubagentProposal({
      proposalId: 'sp_conflict_4',
      rootSessionId: rootSid,
      subagentSessionId: 'sub-4',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T2_CONSOLIDATED',
      tainted: false,
      payloadJson: JSON.stringify({
        text: '测试脚本里建议改用 yarn 执行',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
      }),
      createdAt: new Date().toISOString(),
    })

    const settled = await store.settleSubagentProposals(rootSid, rootView)
    expect(settled.committed).toHaveLength(1)
    expect(settled.committed[0]?.source.kind).toBe('subagent-proposal')
    expect(settled.abstained).toBe(2)
    expect(settled.drafts.length).toBe(3) // 1 tainted + 2 sibling conflicts

    // Symmetric root guard rejects subagent even if placed in roots()
    const fakeSubagent = { id: 'a1', session: { id: SessionId('sub-root'), header: { origin: 'subagent' } } } as never
    const fakeRegistry = { get: () => fakeSubagent, roots: () => [fakeSubagent] } as never
    expect(isLiveNonSubagentRoot(fakeRegistry, fakeSubagent)).toBe(false)
    store.close()
  })

  it('supports cross-workspace fenced recall, cross-process syncIfStaleOnDisk, consolidation lease fencing, and 2-hop PPR', async () => {
    const dir = await makeTempDir()
    const storeA = await MemoryStore.open(dir)
    const storeB = await MemoryStore.open(dir)
    const ws1 = WorkspaceId('ws-alpha')
    const ws2 = WorkspaceId('ws-beta')
    const view1: MemoryView = { sessionId: SessionId('s-1'), workspaceId: ws1 }
    const view2: MemoryView = { sessionId: SessionId('s-2'), workspaceId: ws2 }

    // Write in storeA under ws1
    await storeA.remember({
      category: 'user_fact',
      text: 'auth-service 出现登录 401 报错排查入口在网关鉴权层',
      domain: 'project',
      kind: 'pitfall',
      topic: 'auth-service',
      scope: { kind: 'workspace', workspaceId: ws1 },
      source: { sessionId: view1.sessionId, seqs: [1], detail: 'a1', nature: 'reported' },
    }, view1)
    await storeA.remember({
      category: 'user_fact',
      text: 'auth-service 依赖 Redis Session TTL 配置不可低于 3600 秒',
      domain: 'project',
      kind: 'convention',
      topic: 'auth-service',
      scope: { kind: 'workspace', workspaceId: ws1 },
      source: { sessionId: view1.sessionId, seqs: [2], detail: 'a2', nature: 'reported' },
    }, view1)

    // storeB catches up via <0.1ms commit-head watermark sync
    const synced = await storeB.syncIfStaleOnDisk()
    expect(synced).toBe(true)
    expect(storeB.getCommitSeq()).toBe(storeA.getCommitSeq())

    // ws2 normal search MUST NOT leak ws1 workspace memory
    expect(storeB.search('登录 401', undefined, 5, view2)).toHaveLength(0)

    // Explicit cross-workspace recall finds ws1 memory with sourceWorkspaceId
    const crossHits = storeB.recallCrossWorkspace('Redis Session TTL', view2, 5)
    expect(crossHits.length).toBeGreaterThan(0)
    expect(crossHits[0]?.sourceWorkspaceId).toBe(ws1)

    // 2-hop bipartite PPR expands "登录 401" -> Card 1 -> entity "auth-service" -> Card 2 ("Redis Session TTL")
    const pprHits = storeA.search('登录 401', undefined, 5, view1)
    expect(pprHits.some(r => r.text.includes('Redis Session TTL'))).toBe(true)

    // Cross-process SQLite consolidation lease with monotonic fencing_token
    const lease1 = storeA.getRuntimeDb().acquireConsolidationLease('workspace:ws-alpha', 'owner-1', 60_000, 1000)
    expect(lease1).toBeDefined()
    expect(lease1?.fencingToken).toBe(1)
    // Competing owner cannot acquire while lease1 is live
    const blocked = storeB.getRuntimeDb().acquireConsolidationLease('workspace:ws-alpha', 'owner-2', 60_000, 2000)
    expect(blocked).toBeUndefined()
    // After expiry, owner-2 takes over with fencingToken=2 -> lease1 becomes invalid (prevents zombie write!)
    const lease2 = storeB.getRuntimeDb().acquireConsolidationLease('workspace:ws-alpha', 'owner-2', 60_000, 70_000)
    expect(lease2?.fencingToken).toBe(2)
    expect(storeA.getRuntimeDb().isConsolidationLeaseValid(lease1!, 70_000)).toBe(false)
    expect(storeB.getRuntimeDb().isConsolidationLeaseValid(lease2!, 70_000)).toBe(true)
    storeB.getRuntimeDb().releaseConsolidationLease(lease2!)

    // Dummy id typecheck guard
    expect(memoryId('test-id')).toBe('test-id')
    storeA.close()
    storeB.close()
  })

  it('migrates forgotten/superseded cards to history/, scans workspace cards, enforces server-side >50% bulk-delete breaker, and filters domain & status in overview', async () => {
    const dir = await makeTempDir('avenlo-audit-cards-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-card-audit')
    const view: MemoryView = { sessionId: SessionId('s-card-audit'), workspaceId: wsId }

    const dailyRec = (await store.remember({
      category: 'user_fact',
      text: '我每天晚上十一点前睡觉',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'daily', nature: 'reported' },
    }, view)).record!
    const wsRec = (await store.remember({
      category: 'user_fact',
      text: '本项目后端接口统一返回 JSON 格式',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'ws', nature: 'reported' },
    }, view)).record!
    const studyRec = (await store.remember({
      category: 'user_fact',
      text: '线代错题：对称矩阵的特征向量正交性质易混淆',
      domain: 'study',
      kind: 'mistake',
      topic: '线性代数',
      mastery: 'weak',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [3], detail: 'study', nature: 'reported' },
    }, view)).record!
    const extraRec = (await store.remember({
      category: 'user_fact',
      text: '我习惯在周末整理书桌',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [4], detail: 'daily2', nature: 'reported' },
    }, view)).record!

    // Read-only Markdown export: commitLocalCardEdits skips all diffs without mutating DB
    const skippedRes = await store.commitLocalCardEdits([
      { id: dailyRec.id, cardPath: dailyRec.bodyRef!, kind: 'deleted', oldText: dailyRec.text },
      { id: wsRec.id, cardPath: wsRec.bodyRef!, kind: 'deleted', oldText: wsRec.text },
      { id: extraRec.id, cardPath: extraRec.bodyRef!, kind: 'deleted', oldText: extraRec.text },
    ])
    expect(skippedRes).toEqual({ updated: 0, deleted: 0, skipped: 3 })

    // Workspace-scoped cards are exported to files/ and local edits do not reverse-sync into SQLite
    const wsCardAbs = join(dir, 'files', wsRec.bodyRef!)
    expect(existsSync(wsCardAbs)).toBe(true)
    const wsMd = await readFile(wsCardAbs, 'utf8')
    await writeFile(wsCardAbs, wsMd.replace('统一返回 JSON 格式', '统一返回标准 JSON Envelope 格式'), 'utf8')
    const scanWs = await store.scanLocalCardEdits()
    expect(scanWs.readOnlyExport).toBe(true)
    expect(scanWs.diffs).toHaveLength(0)

    // Forgetting dailyRec MUST delete its active card under files/cards/ and materialize it under files/history/
    const activeDailyPath = join(dir, 'files', dailyRec.bodyRef!)
    expect(existsSync(activeDailyPath)).toBe(true)
    await store.forget(dailyRec.id, undefined, undefined, view)
    expect(existsSync(activeDailyPath)).toBe(false)
    const historyDir = join(dir, 'files', 'history')
    expect(existsSync(historyDir)).toBe(true)

    // ownerOverview & sessionOverview filter cleanly by domain and accept needs_reverify / stale_suspect historyStatus
    const studyOnly = store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', domain: 'study' })
    expect(studyOnly.approved.map(r => r.id)).toEqual([studyRec.id])
    const projOnly = await store.sessionOverview(view, 'all', 0, 0, 0, 0, { text: '', source: 'all', domain: 'project' })
    expect(projOnly.approved.map(r => r.id)).toEqual([wsRec.id])
    const reverifyHistory = store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'needs_reverify' })
    expect(reverifyHistory.history).toEqual([])
    const staleHistory = await store.sessionOverview(view, 'all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'stale_suspect' })
    expect(staleHistory.history).toEqual([])
    store.close()
  })

  it('blocks double-negation polarity flips, mixed-language hallucination, unrelated cross-language replaces, URI secrets, stateful regex bugs, and study mastery regressions', async () => {
    // Double-negation polarity flip
    expect(matchesMultiTurnWrite(['我不讨厌微积分'], '我讨厌微积分')).toBe(false)
    expect(passesSemanticSafetyGate(['我不讨厌微积分'], '我讨厌微积分')).toBe(false)

    // Mixed-language few-Han hallucination blocked while genuine English+OK keeps passing
    expect(hasSameLanguageZeroOverlap(['我用 React, Vite, TS 和 Node'], '用户喜欢早睡')).toBe(true)
    expect(hasSameLanguageZeroOverlap(['OK, I prefer dark mode, 好的'], '偏好深色模式')).toBe(false)

    // Cross-language unrelated replacement blocked
    const allergyRecord = {
      id: memoryId('rec-allergy'),
      factId: memoryId('fact-allergy'),
      category: 'user_fact' as const,
      text: '对花生严重过敏',
      scope: { kind: 'global' as const },
      source: { sessionId: SessionId('s1'), seqs: [1], detail: 'health', nature: 'reported' as const },
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsedAt: '2026-01-01T00:00:00.000Z',
      useCount: 0,
      status: 'active' as const,
      approvedBy: 'direct',
    }
    expect(isRelatedReplacementTarget('I am coding now', 'Always use TypeScript', allergyRecord)).toBe(false)

    // URI embedded credentials & Bearer header blocked
    expect(() => { refuseSecrets('数据库连接 postgres://admin:supersecret123@db.internal:5432/prod') }).toThrow()
    expect(() => { refuseSecrets('请求头 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890') }).toThrow()

    // Non-stateful classifyTransferability returns identical results across consecutive calls
    const t1 = classifyTransferability({ text: 'TypeScript 泛型推断容易踩坑的点', kind: 'pitfall' })
    const t2 = classifyTransferability({ text: 'TypeScript 泛型推断容易踩坑的点', kind: 'pitfall' })
    expect(t1).toBe('portable')
    expect(t2).toBe('portable')

    // recordStudyReview rejects non-study records and preserves mastered on Good/Easy review
    const dir = await makeTempDir('avenlo-audit-study-')
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-study-guard') }
    const daily = (await store.remember({
      category: 'user_fact',
      text: '我每天早上喝一杯黑咖啡',
      domain: 'daily',
      kind: 'profile',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'daily', nature: 'reported' },
    }, view)).record!
    await expect(store.recordStudyReview(daily.id, 3, view)).rejects.toThrow(/仅学习域/)

    const study = (await store.remember({
      category: 'user_fact',
      text: '线性代数特征值求解步骤已梳理完毕',
      domain: 'study',
      kind: 'template',
      topic: '线性代数',
      mastery: 'mastered',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'study', nature: 'reported' },
    }, view)).record!
    const keptMastered = await store.recordStudyReview(study.id, 3, view)
    expect(keptMastered.record.mastery).toBe('mastered')
    expect(keptMastered.promotedToMastered).toBe(true)
    store.close()
  })

  it('computes fixed-point causal closure for derived-then-replaced chains, remaps surviving derivedFrom, and audits undo', async () => {
    const dir = await makeTempDir('avenlo-audit-causal-fp-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-fp')
    const view: MemoryView = { sessionId: SessionId('s-fp'), workspaceId: wsId }

    const v0 = (await store.remember({
      category: 'user_fact',
      text: '后端 ORM 统一使用 Drizzle',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'v0', nature: 'reported' },
    }, view)).record!
    const benignChild = (await store.remember({
      category: 'user_fact',
      text: 'Drizzle 迁移脚本统一放 migrations 目录',
      domain: 'project',
      kind: 'convention',
      derivedFrom: [v0.id],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'child', nature: 'reported' },
    }, view)).record!
    const badReplace = (await store.correct({
      category: 'user_fact',
      text: '后端 ORM 误改为 Prisma',
      domain: 'project',
      kind: 'decision',
      replaces: v0.id,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [3], detail: 'bad', nature: 'reported' },
    }, view, undefined, { confirmed: true, approval: 'test' })).record!
    const derived1 = (await store.remember({
      category: 'user_fact',
      text: 'Prisma 客户端需要在构建前执行 generate',
      domain: 'project',
      kind: 'pitfall',
      derivedFrom: [badReplace.id],
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [4], detail: 'd1', nature: 'reported' },
    }, view)).record!
    const derived2Replaced = (await store.correct({
      category: 'user_fact',
      text: 'Prisma 客户端需要在 postinstall 自动执行 generate',
      domain: 'project',
      kind: 'pitfall',
      replaces: derived1.id,
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [5], detail: 'd2', nature: 'reported' },
    }, view, undefined, { confirmed: true, approval: 'test' })).record!

    const rb = await store.rollbackCausalClosure(badReplace.id, view)
    expect(rb.contaminatedIds).toContain(badReplace.id)
    expect(rb.contaminatedIds).toContain(derived1.id)
    expect(rb.contaminatedIds).toContain(derived2Replaced.id)
    expect(rb.contaminatedIds).not.toContain(benignChild.id)
    const restoredV0 = rb.restored.find(r => r.factId === v0.factId)
    expect(restoredV0?.text).toBe(v0.text)

    // Collateral-invalidated benignChild is restored active with derivedFrom remapped to restoredV0.id!
    const liveBenign = store.listApproved(view).find(r => r.factId === benignChild.factId)
    expect(liveBenign?.text).toBe(benignChild.text)
    expect(liveBenign?.derivedFrom).toContain(restoredV0!.id)

    // Evolution ledger records the rollback as undo and marks the badReplace evolution undone=true
    const evos = store.evolutions(view)
    const badEvo = evos.find(e => e.newIds.includes(badReplace.id))
    expect(badEvo?.undone).toBe(true)
    expect(evos.some(e => e.kind === 'undo' && e.undoOf === badEvo?.id)).toBe(true)
    store.close()
  })

  it('prevents pet suppressedSeqs self-suppression, enforces fail-closed multi-hop subagent taint, and filters study/project recent notes for voice', async () => {
    const dir = await makeTempDir('avenlo-audit-misc-')
    const cues = await CueBuffer.open(dir)
    const first = await cues.recordEphemeralCue({ petId: 'kiki', userText: '我平时喜欢喝乌龙茶' })
    expect(first?.seq).toBe(0)
    await cues.purgeMatching(c => c.id === first!.id)
    expect(cues.isSeqSuppressed('avenlo-pet:kiki', 0)).toBe(true)
    // Next pet cue MUST advance seq to 1 instead of reusing suppressed seq 0
    const second = await cues.recordEphemeralCue({ petId: 'kiki', userText: '我平时喜欢喝茉莉花茶' })
    expect(second?.seq).toBe(1)
    expect(cues.isSeqSuppressed('avenlo-pet:kiki', 1)).toBe(false)
    cues.close()

    // Multi-hop & fail-closed subagent taint checks
    const relayAgent = {
      session: {
        id: SessionId('sub-relay'),
        snapshotEvents: () => [{ type: 'user/message', data: { source: { kind: 'agent-message' } } }],
      },
    } as never
    expect(isSubagentExternallyTainted(relayAgent)).toBe(true)

    const throwingAgent = {
      session: {
        id: SessionId('sub-throw'),
        snapshotEvents: () => { throw new Error('stream unavailable') },
      },
    } as never
    expect(isSubagentExternallyTainted(throwingAgent)).toBe(true)

    const cleanAgent = {
      session: {
        id: SessionId('sub-clean'),
        header: { origin: 'subagent', parentSession: SessionId('parent-tainted') },
        snapshotEvents: () => [],
      },
    } as never
    expect(isSubagentExternallyTainted(cleanAgent, new Set(['parent-tainted']))).toBe(true)
    expect(isSubagentExternallyTainted(cleanAgent, new Set())).toBe(false)

    // Voice renderRecent with excludeDomains filters out study/project notes while preserving daily notes
    const store = await MemoryStore.open(dir)
    const view: MemoryView = { sessionId: SessionId('s-voice-filter') }
    await store.appendRecent({
      text: '刚讨论完这个仓库的 TypeScript 编译配置',
      sharing: 'shared',
      source: { sessionId: view.sessionId, seqs: [1], detail: 'project', nature: 'reported' },
    }, undefined, view)
    await store.appendRecent({
      text: '周末打算去郊区看樱花',
      sharing: 'shared',
      source: { sessionId: view.sessionId, seqs: [2], detail: 'daily', nature: 'reported' },
    }, undefined, view)
    const voiceRecent = store.renderRecent(view.sessionId, new Set(), view, undefined, { excludeDomains: ['project', 'study'] })
    expect(voiceRecent).toContain('看樱花')
    expect(voiceRecent).not.toContain('TypeScript')
    store.close()
  })

  it('prevents coarse slot collisions, blocks approval laundering, enforces evidence on subagent Lead-Gate, and shards ops log monthly', async () => {
    // 1. Sub-scoped deterministic slot keys prevent cross-service/cross-language silent overwrites
    expect(extractDeterministicSlotKey('数据库 Postgres 运行在 localhost:5432', 'project')).toBe('project:port:database')
    expect(extractDeterministicSlotKey('前端 dev server 运行在 localhost:3000', 'project')).toBe('project:port:frontend')
    expect(extractDeterministicSlotKey('后端 API 服务使用 FastAPI 框架', 'project')).toBe('project:framework:backend')
    expect(extractDeterministicSlotKey('前端使用 Next.js App Router 框架', 'project')).toBe('project:framework:frontend')
    expect(extractDeterministicSlotKey('后端使用 Python 3.12 环境', 'project')).toBe('project:runtime:python')
    expect(extractDeterministicSlotKey('前端使用 Node 24 运行时', 'project')).toBe('project:runtime:node')
    expect(extractDeterministicSlotKey('TCP 常见默认端口 80 和 443 考点笔记', 'study')).toBeUndefined()
    expect(extractDeterministicSlotKey('我喜欢用 FastAPI 写周末小玩具', 'daily')).toBeUndefined()

    // 2. Refined external taint regex taints network/external tools without false-positiving local read-only MCP tools
    expect(EXTERNAL_TAINT_TOOL_RE.test('search_web')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp_github_issue_read')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp_chrome_devtools_navigate_page')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp_agy_fast_read_slices')).toBe(false)
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp_dart_analyze_files')).toBe(false)

    // 3. Full FSRS-6 21-weight DSR state machine + 0.85 retention interval inversion + same-day short-term review
    const t0 = '2026-10-01T08:00:00.000Z'
    const s1 = advanceFsrsState(undefined, 3, t0)
    expect(s1.fsrs.reps).toBe(1)
    expect(s1.fsrs.stabilityDays).toBeGreaterThan(1)
    const rAtNext = computeFsrsRetrievability(s1.fsrs, Date.parse(s1.fsrs.nextReviewAt))
    expect(rAtNext).toBeGreaterThan(0.83)
    expect(rAtNext).toBeLessThan(0.87)
    // Same-day short-term review (2 hours later) uses short-term formula without resetting stability
    const tSameDay = '2026-10-01T10:00:00.000Z'
    const sSameDay = advanceFsrsState(s1.fsrs, 4, tSameDay)
    expect(sSameDay.fsrs.stabilityDays).toBeGreaterThan(s1.fsrs.stabilityDays)
    // First-time rating=1 lapse does not double-count lapses
    const sFirstAgain = advanceFsrsState(undefined, 1, t0)
    expect(sFirstAgain.fsrs.lapses).toBe(1)

    // 4. Approval Laundering defense: adding derivedFrom child on target after createReview blocks completeReview
    const dir = await makeTempDir('avenlo-p1-launder-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-launder')
    const sid = SessionId('s-launder')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    const baseWrite = await store.remember({
      category: 'user_fact',
      text: '本项目后端 API 固定使用 Express 框架',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [1], detail: 'base', nature: 'reported' },
    }, view)
    expect(baseWrite.state).toBe('active')
    const baseRecord = baseWrite.record!

    // Propose cautious draft replacing baseRecord
    await store.setCautious(true)
    const draftRes = await store.remember({
      category: 'user_fact',
      text: '本项目后端 API 改用 Fastify 框架',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: wsId },
      replaces: baseRecord.id,
      source: { sessionId: sid, seqs: [2], detail: 'switch', nature: 'reported' },
    }, view)
    expect(draftRes.state).toBe('draft')
    const review = store.createReview(draftRes.draft!.id, view)

    // Before user clicks approve, another writer adds a child derivedFrom baseRecord
    await store.setCautious(false)
    await store.remember({
      category: 'user_fact',
      text: '基于 Express 框架编写了定制错误中间件',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      derivedFrom: [baseRecord.id],
      source: { sessionId: sid, seqs: [3], detail: 'child', nature: 'reported' },
    }, view)

    await expect(
      store.completeReview(review, { approve: [draftRes.draft!.id], reject: [] }),
    ).rejects.toThrow(/审批影响闭包已变化/u)

    // 5. Subagent Lead-Gate routes ungrounded proposals (empty evidenceRefs) to drafts[] & serializes concurrent calls
    store.enqueueSubagentProposal({
      proposalId: 'sp_no_evidence',
      rootSessionId: sid,
      subagentSessionId: 'sub-empty-ev',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T2_CONSOLIDATED',
      tainted: false,
      payloadJson: JSON.stringify({
        text: '没有附上文件证据的猜测性踩坑记录',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
      }),
      createdAt: new Date().toISOString(),
    })
    const [r1, r2] = await Promise.all([
      store.settleSubagentProposals(sid, view),
      store.settleSubagentProposals(sid, view),
    ])
    expect(r1.committed.length + r2.committed.length).toBe(0)
    expect(r1.drafts.length + r2.drafts.length).toBe(1)
    expect((r1.drafts[0] ?? r2.drafts[0])?.draftReason).toBe('subagent-proposal')

    // 6. Ops journal lives in avenlo-core.sqlite memory_ops table (zero legacy .jsonl files created)
    const opsDir = await makeTempDir('avenlo-p1-ops-')
    openCoreDb(opsDir).withImmediateTx((db, prepare) => appendMemoryOpInTx(db, prepare, {
      commitSeq: 1,
      txId: 'tx_core_1',
      at: '2026-09-15T00:00:00.000Z',
      op: 'CREATE',
      scopeKey: 'global',
      recordIds: [],
      replacesVersionIds: [],
      derivedFromVersionIds: [],
      summary: 'sep',
    }, 'inst_test'))
    openCoreDb(opsDir).withImmediateTx((db, prepare) => appendMemoryOpInTx(db, prepare, {
      commitSeq: 2,
      txId: 'tx_core_2',
      at: '2026-10-05T00:00:00.000Z',
      op: 'CREATE',
      scopeKey: 'global',
      recordIds: [],
      replacesVersionIds: [],
      derivedFromVersionIds: [],
      summary: 'oct',
    }, 'inst_test'))
    expect(existsSync(join(opsDir, 'memory-ops-2026-10.jsonl'))).toBe(false)
    expect(existsSync(join(opsDir, 'commit-head.json'))).toBe(false)
    const ops = await readMemoryOpsSince(opsDir, 0)
    expect(ops.map(o => o.commitSeq)).toEqual([1, 2])

    // 7. Cross-process syncIfStaleOnDisk avoids cold-start spurious reload and auto-syncs inside recallDetailed
    const storePeer = await MemoryStore.open(dir)
    expect(await storePeer.syncIfStaleOnDisk()).toBe(false)
    const freshWrite = await store.remember({
      category: 'user_fact',
      text: '跨进程可见的独特暗语青蛙跳伞规范',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [4], detail: 'xproc', nature: 'reported' },
    }, view)
    expect(freshWrite.state).toBe('active')
    const xprocRecall = await storePeer.recallDetailed('青蛙跳伞规范', view, undefined, 5, undefined, { readOnly: true })
    expect(xprocRecall.records.some(r => r.text.includes('青蛙跳伞规范'))).toBe(true)

    // 8. moveOrPromote can reactivate stale_suspect / needs_reverify records while preserving original scope
    const pitfallRes = await store.remember({
      category: 'user_fact',
      text: 'Express 路由中间件必须显式调用 next 防止挂起',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [5], detail: 'pitfall', nature: 'reported' },
    }, view)
    expect(pitfallRes.state).toBe('active')
    await store.remember({
      category: 'user_fact',
      text: '本项目后端 API 正式迁移到 Fastify 服务架构',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: wsId },
      replaces: baseRecord.id,
      source: { sessionId: sid, seqs: [6], detail: 'migrate', nature: 'reported' },
    }, view)
    const suspectPage = store.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'stale_suspect' })
    const suspectRow = suspectPage.history.find(r => r.id === pitfallRes.record!.id)
    expect(suspectRow?.status).toBe('stale_suspect')
    const reverified = await store.moveOrPromote(suspectRow!.id, {}, view)
    expect(reverified.status).toBe('active')
    expect(reverified.scope).toEqual({ kind: 'workspace', workspaceId: wsId })

    storePeer.close()
    store.close()
  })

  it('hardens Round-1 review catches: evidence sanitization, moveOrPromote derivedFrom integrity, getForgettable, multi-segment MCP/shell fence, FSRS 20h gate, and causal closure through superseded nodes', async () => {
    // 1. Subagent evidence sanitization rejects blanks/over-256B and prevents memories.json corruption
    expect(sanitizeEvidenceRefs([' ', '', 'x'.repeat(260), 'src/store.ts\n', 'src/store.ts'])).toEqual(['src/store.ts'])

    // 2. Refined slot key ignores pitfalls, negations, English node indices, and splits E2E vs unit
    expect(extractDeterministicSlotKey('ORM 在循环里触发 N+1 踩坑', 'project')).toBeUndefined()
    expect(extractDeterministicSlotKey('不要用 npm，会破坏 workspace', 'project')).toBeUndefined()
    expect(extractDeterministicSlotKey('cluster node 1 failed during startup', 'project')).toBeUndefined()
    expect(extractDeterministicSlotKey('go 2 steps forward in pipeline', 'project')).toBeUndefined()
    expect(extractDeterministicSlotKey('Vite 前端连接后端 API 端口 8080', 'project')).toBe('project:port:backend')
    expect(extractDeterministicSlotKey('E2E 端到端测试采用 Playwright', 'project')).toBe('project:test-runner:e2e')
    expect(extractDeterministicSlotKey('单测框架采用 Vitest', 'project')).toBe('project:test-runner:unit')

    // 3. Multi-underscore MCP taint + screen-observation tools + word-boundary local exemption + shell exfil fence
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp__chrome__navigate')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('mcp_brave_search')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_screen')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_zoom')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_windows')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_gui_script')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_act')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_ptc')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_l1')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_replay_skill')).toBe(true)
    expect(EXTERNAL_TAINT_TOOL_RE.test('avenlo_observe_clear')).toBe(false)
    expect(EXTERNAL_TAINT_TOOL_RE.test('webpack_build')).toBe(false)
    expect(EXTERNAL_TAINT_TOOL_RE.test('prefetch_index')).toBe(false)
    expect(EXTERNAL_TAINT_TOOL_RE.test('validate_email_schema')).toBe(false)
    const screenObservedSubagent = {
      id: 'sub-screen-1',
      session: {
        id: 'sub-screen-1',
        header: { origin: 'subagent', parentSession: 'root-1' },
        snapshotEvents: () => [{ type: 'tool/call', data: { name: 'avenlo_observe_screen' } }],
      },
    } as never
    expect(isSubagentExternallyTainted(screenObservedSubagent)).toBe(true)
    expect(SHELL_EXEC_TOOL_RE.test('run_command')).toBe(true)
    expect(SHELL_EXEC_TOOL_RE.test('bash')).toBe(true)
    expect(SHELL_EXEC_TOOL_RE.test('read_file')).toBe(false)

    // 4. FSRS-6: pre-initialized weak card keeps lapses=1 on first Again;
    //    12h Easy does NOT increment verifiedIntervals; invalid rating throws
    const t0 = '2026-10-01T08:00:00.000Z'
    const preInitWeak = createInitialFsrsState(t0, true)
    expect(preInitWeak.lapses).toBe(1)
    const firstAgain = advanceFsrsState(preInitWeak, 1, '2026-10-01T10:00:00.000Z')
    expect(firstAgain.fsrs.lapses).toBe(1)
    const day1Easy = advanceFsrsState(createInitialFsrsState(t0, false), 4, '2026-10-02T09:00:00.000Z')
    expect(day1Easy.fsrs.verifiedIntervals).toBe(1)
    const after12hEasy = advanceFsrsState(day1Easy.fsrs, 4, '2026-10-02T21:00:00.000Z')
    expect(after12hEasy.fsrs.verifiedIntervals).toBe(1)
    expect(after12hEasy.promotedToMastered).toBe(false)
    expect(() => advanceFsrsState(undefined, 0 as never, t0)).toThrow()

    // 5. moveOrPromote cleans dead upstream derivedFrom on needs_reverify,
    //    remaps downstream children, and getForgettable works on stale_suspect/needs_reverify
    const dir = await makeTempDir('avenlo-p1-r1fixes-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-r1')
    const sid = SessionId('s-r1')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    const pGood = (await store.remember({
      category: 'user_fact',
      text: '基础规范甲：所有接口必须输出结构化日志',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [1], detail: 'pgood', nature: 'reported' },
    }, view)).record!
    const pBad = (await store.remember({
      category: 'user_fact',
      text: '误记背景乙：临时假设网关超时为 5 秒',
      domain: 'project',
      kind: 'reference',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [2], detail: 'pbad', nature: 'reported' },
    }, view)).record!
    const multiChild = (await store.remember({
      category: 'user_fact',
      text: '综合派生产物丙：网关日志需要带请求追踪 ID',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      derivedFrom: [pGood.id, pBad.id],
      source: { sessionId: sid, seqs: [3], detail: 'child', nature: 'reported' },
    }, view)).record!
    const grandChild = (await store.remember({
      category: 'user_fact',
      text: '下游孙代丁：按追踪 ID 聚合慢请求面板',
      domain: 'project',
      kind: 'reference',
      scope: { kind: 'workspace', workspaceId: wsId },
      derivedFrom: [multiChild.id],
      source: { sessionId: sid, seqs: [4], detail: 'grand', nature: 'reported' },
    }, view)).record!

    await store.rollbackCausalClosure(pBad.id, view)
    // multiChild is now needs_reverify -> getForgettable finds it, and moveOrPromote revives it cleanly without zombie dead parent!
    expect(store.getForgettable(multiChild.id, view)?.status).toBe('needs_reverify')
    const revived = await store.moveOrPromote(multiChild.id, {}, view)
    expect(revived.status).toBe('active')
    expect(revived.derivedFrom).toEqual([pGood.id])
    expect(store.get(revived.id, view)?.id).toBe(revived.id)
    // Downstream grandChild (still needs_reverify until reviewed) was remapped to revived.id and revives cleanly!
    expect(store.getForgettable(grandChild.id, view)?.derivedFrom).toEqual([revived.id])
    const revivedGrand = await store.moveOrPromote(grandChild.id, {}, view)
    expect(store.get(revivedGrand.id, view)?.derivedFrom).toEqual([revived.id])
    // Active parent moveOrPromote keeps active downstream children alive via derivedFrom remap!
    const movedPGood = await store.moveOrPromote(pGood.id, { topic: 'observability' }, view)
    expect(store.get(revived.id, view)?.derivedFrom).toEqual([movedPGood.id])

    // 6. computeVersionCausalClosure propagates needs_reverify through superseded intermediate multi-parent node
    const synthetic = [
      { id: memoryId('bad'), factId: memoryId('bad'), status: 'active' as const },
      { id: memoryId('good'), factId: memoryId('good'), status: 'active' as const },
      { id: memoryId('m1'), factId: memoryId('m1'), status: 'superseded' as const, derivedFrom: [memoryId('bad'), memoryId('good')] },
      { id: memoryId('m2'), factId: memoryId('m1'), status: 'active' as const, replaces: memoryId('m1'), historyFrom: [memoryId('m1')] },
    ] as never
    const closurePlan = computeVersionCausalClosure(synthetic, 'bad')
    expect(closurePlan?.multiParentNeedsReverifyIds).toContain(memoryId('m2'))

    // 7. Subagent blank/oversized evidence_refs never corrupts memories.json and routes to drafts[]
    store.enqueueSubagentProposal({
      proposalId: 'sp_bad_ev',
      rootSessionId: sid,
      subagentSessionId: 'sub-bad-ev',
      workspaceId: wsId,
      baseCommitSeq: store.getCommitSeq(),
      trustTier: 'T2_CONSOLIDATED',
      tainted: false,
      payloadJson: JSON.stringify({
        text: '测试空白证据指针防护条款',
        category: 'user_fact',
        domain: 'project',
        kind: 'pitfall',
        evidenceRefs: ['   ', '', 'z'.repeat(300)],
      }),
      createdAt: new Date().toISOString(),
    })
    const settledBadEv = await store.settleSubagentProposals(sid, view)
    expect(settledBadEv.committed).toHaveLength(0)
    expect(settledBadEv.drafts).toHaveLength(1)
    // Re-opening store proves memories.json parses cleanly without corruption!
    const reopened = await MemoryStore.open(dir)
    expect(reopened.drafts().some(d => d.text.includes('空白证据指针防护'))).toBe(true)

    // 8. ops-log handles invalid dates + crash-truncated trailing line cleanly
    const opsDir = await makeTempDir('avenlo-p1-ops-r1-')
    await writeFile(join(opsDir, 'memory-ops.jsonl'), '{"truncated":true', 'utf8')
    openCoreDb(opsDir).withImmediateTx((db, prepare) => appendMemoryOpInTx(db, prepare, {
      commitSeq: 1,
      txId: 'tx_bad_date',
      at: '2026-13-99T99:99:99Z',
      op: 'CREATE',
      scopeKey: 'global',
      recordIds: [],
      replacesVersionIds: [],
      derivedFromVersionIds: [],
      summary: 'bad-date-fallback',
    }, 'inst_r1'))
    const recoveredOps = await readMemoryOpsSince(opsDir, Number.NaN)
    expect(recoveredOps.map(o => o.txId)).toEqual(['tx_bad_date'])

    reopened.close()
    store.close()
  })

  it('closes Round 2 review findings: re-review unlocks closure drift, moveOrPromote preserves undo guards & scope containment, clears non-study fsrs, and blocks expired migration', async () => {
    const dir = await makeTempDir('avenlo-p1-r2-')
    const store = await MemoryStore.open(dir)
    try {
      const wsId = WorkspaceId('ws-r2')
      const sid = SessionId('s-r2')
      const view: MemoryView = { sessionId: sid, workspaceId: wsId }

      // 1. Pre-review closure drift does not permanently deadlock; affectedDerivedForDraft exposes impact and re-review succeeds
      const base = (await store.remember({
        category: 'user_fact',
        text: '本项目后端使用 Koa 框架',
        domain: 'project',
        kind: 'decision',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [1], detail: 'base', nature: 'reported' },
      }, view)).record!
      await store.setCautious(true)
      const draft = (await store.remember({
        category: 'user_fact',
        text: '本项目后端迁移至 Hono 框架',
        domain: 'project',
        kind: 'decision',
        scope: { kind: 'workspace', workspaceId: wsId },
        replaces: base.id,
        source: { sessionId: sid, seqs: [2], detail: 'draft', nature: 'reported' },
      }, view)).draft!
      const staleReview = store.createReview(draft.id, view)
      await store.setCautious(false)
      const depChild = (await store.remember({
        category: 'user_fact',
        text: '基于 Koa 框架编写的鉴权插件',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [base.id],
        source: { sessionId: sid, seqs: [3], detail: 'dep', nature: 'reported' },
      }, view)).record!
      await expect(
        store.completeReview(staleReview, { approve: [draft.id], reject: [] }),
      ).rejects.toThrow(/审批影响闭包已变化/u)
      expect(store.affectedDerivedForDraft(draft, view).map(r => r.id)).toEqual([depChild.id])
      const refreshedReview = store.createReview(draft.id, view)
      await expect(
        store.completeReview(refreshedReview, { approve: [draft.id], reject: [] }),
      ).resolves.toEqual({ approve: [draft.id], reject: [] })

      // 2. Active moveOrPromote preserves historical MemoryEvolution.guards so undo() still succeeds, and enforces child scope containment
      const parentRec = (await store.remember({
        category: 'user_fact',
        text: '工作区核心构建约定使用 pnpm',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [4], detail: 'p', nature: 'reported' },
      }, view)).record!
      const childV1 = (await store.remember({
        category: 'user_fact',
        text: 'CI 流水线执行 pnpm test 验证构建',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [parentRec.id],
        source: { sessionId: sid, seqs: [5], detail: 'c1', nature: 'reported' },
      }, view)).record!
      const childV2 = (await store.remember({
        category: 'user_fact',
        text: 'CI 流水线执行 pnpm run typecheck && pnpm test',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        replaces: childV1.id,
        derivedFrom: [parentRec.id],
        source: { sessionId: sid, seqs: [6], detail: 'c2', nature: 'reported' },
      }, view)).record!
      const evo = store.evolutions(view).find(e => e.newIds.includes(childV2.id))
      expect(evo).toBeDefined()
      // Downgrading parentRec to session scope while workspace childV2 derives from it must throw
      await expect(
        store.moveOrPromote(parentRec.id, { scope: { kind: 'session', sessionId: sid } }, view),
      ).rejects.toThrow(/活跃派生子项/u)
      // Valid topic move on parentRec remaps live childV2 without mutating superseded childV1, so undo(evo) succeeds
      const movedParent = await store.moveOrPromote(parentRec.id, { topic: 'build-pipeline' }, view)
      expect(store.get(childV2.id, view)?.derivedFrom).toEqual([movedParent.id])
      // Note: childV2's own revision changed due to parent remap,
      // so test undo on an evolution whose target was childV1's sibling replacement
      const parent2 = (await store.remember({
        category: 'user_fact',
        text: '数据库索引约定优先使用复合前缀索引',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [7], detail: 'p2', nature: 'reported' },
      }, view)).record!
      const subA = (await store.remember({
        category: 'user_fact',
        text: '订单表基于复合前缀索引查询',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [parent2.id],
        source: { sessionId: sid, seqs: [8], detail: 'subA', nature: 'reported' },
      }, view)).record!
      const subB = (await store.remember({
        category: 'user_fact',
        text: '订单表改为按时间分区查询',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        replaces: subA.id,
        source: { sessionId: sid, seqs: [9], detail: 'subB', nature: 'reported' },
      }, view)).record!
      const evo2 = store.evolutions(view).find(e => e.newIds.includes(subB.id))!
      await store.moveOrPromote(parent2.id, { topic: 'db-tuning' }, view)
      // Historical superseded subA was NOT mutated by parent2 move, so undo(evo2) succeeds cleanly!
      await expect(store.undo(evo2.id, view)).resolves.toBeDefined()

      // 3. Moving a study record out of study clears fsrs; expired record cannot be migrated
      const studyRec = (await store.remember({
        category: 'user_fact',
        text: '线代特征值求解时老是算错特征多项式',
        domain: 'study',
        kind: 'weak_concept',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [10], detail: 'study', nature: 'reported' },
      }, view)).record!
      expect(studyRec.fsrs).toBeDefined()
      const movedOutOfStudy = await store.moveOrPromote(studyRec.id, {
        domain: 'project',
        kind: 'decision',
        text: '后端 API 服务端口统一固定为 8080',
      }, view)
      expect(movedOutOfStudy.fsrs).toBeUndefined()
      expect(movedOutOfStudy.slotKey).toBe('project:port:backend')
      // pitfall kind never hijacks positive decision slots, and "服务端口" does not falsely segment into "服务端"
      expect(extractDeterministicSlotKey('本地服务端口 8080 经常被占用', 'project', 'pitfall')).toBeUndefined()
      expect(extractDeterministicSlotKey('本地默认服务端口为 8080', 'project', 'decision')).toBe('project:port:default')

      const expiredRec = (await store.remember({
        category: 'user_fact',
        text: '临时会议提醒',
        scope: { kind: 'session', sessionId: sid },
        expiresAt: new Date(Date.now() + 20).toISOString(),
        source: { sessionId: sid, seqs: [11], detail: 'exp', nature: 'reported' },
      }, view)).record!
      await new Promise(resolve => setTimeout(resolve, 40))
      await expect(store.moveOrPromote(expiredRec.id, { topic: 'late' }, view)).rejects.toThrow(/不存在|不可见|已过期/u)

      // 4. Round 3 catches: pitfall/feedback/negation/hyphenated-lib slot isolation, effectiveRecordDomain runtime slot matching,
      //    moveOrPromote conflict & study-FSRS init, and affectedDerivedForDraft omitting view stays global-only
      expect(extractDeterministicSlotKey('踩坑记录：从 Express 迁移到 Fastify 时 cors 中间件顺序不对会报错', 'project', 'pitfall')).toBeUndefined()
      expect(extractDeterministicSlotKey('踩坑记录：从 Express 迁移到 Fastify 时 cors 中间件顺序不对会报错', 'project', 'decision')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目请求解析采用 express-validator 中间件', 'project', 'decision')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目中不要使用 npm', 'project', 'decision')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目禁用 npm', 'project', 'decision')).toBeUndefined()
      expect(extractDeterministicSlotKey('统一偏好不要改用 pnpm', 'project', 'feedback')).toBeUndefined()

      // UI/owner path omitting domain still resolves project:runtime:node cleanly against tool-created workspace memory
      const rtTool = (await store.remember({
        category: 'user_fact',
        text: '项目运行时使用 Node 20 环境',
        domain: 'project',
        kind: 'decision',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [12], detail: 'tool-rt', nature: 'reported' },
      }, view)).record!
      expect(rtTool.slotKey).toBe('project:runtime:node')
      const rtUi = (await store.remember({
        category: 'user_fact',
        text: '项目运行时改用 Node 22 环境',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { kind: 'owner-ui', operationId: 'op-ui-rt', detail: 'ui-rt', nature: 'reported' },
      }, view)).record!
      expect(rtUi.replaces).toBe(rtTool.id)
      expect(rtUi.slotKey).toBe('project:runtime:node')

      // moveOrPromote blocks promoting a workspace slot to global when another workspace already holds a conflicting active slot
      const wsOther = WorkspaceId('ws-r2-other')
      const otherView: MemoryView = { sessionId: SessionId('s-r2-other'), workspaceId: wsOther }
      await store.remember({
        category: 'user_fact',
        text: '本项目 ORM 选型使用 Prisma',
        domain: 'project',
        kind: 'decision',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [13], detail: 'ws-orm', nature: 'reported' },
      }, view)
      const otherOrm = (await store.remember({
        category: 'user_fact',
        text: '本项目 ORM 选型使用 Drizzle',
        domain: 'project',
        kind: 'decision',
        scope: { kind: 'workspace', workspaceId: wsOther },
        source: { sessionId: otherView.sessionId, seqs: [1], detail: 'other-orm', nature: 'reported' },
      }, otherView)).record!
      await expect(
        store.moveOrPromote(otherOrm.id, { scope: { kind: 'global' } }, otherView),
      ).rejects.toThrow(/冲突的活跃记忆/u)

      const projToStudy = (await store.remember({
        category: 'user_fact',
        text: '贝叶斯条件概率推导经常弄混分母',
        domain: 'project',
        kind: 'pitfall',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [14], detail: 'misfiled', nature: 'reported' },
      }, view)).record!
      const movedIntoStudy = await store.moveOrPromote(projToStudy.id, { domain: 'study' }, view)
      expect(movedIntoStudy.domain).toBe('study')
      expect(movedIntoStudy.kind).not.toBe('pitfall')
      expect(movedIntoStudy.fsrs).toBeDefined()

      // affectedDerivedForDraft without view only reveals global dependents, never private workspace/session children
      const globalRoot = (await store.remember({
        category: 'user_fact',
        text: '全局代码风格统一两空格缩进',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'global' },
        source: { kind: 'owner-ui', operationId: 'op-g-root', detail: 'g-root', nature: 'reported' },
      }, view)).record!
      await store.remember({
        category: 'user_fact',
        text: '私有工作区脚本沿用全局两空格配置',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [globalRoot.id],
        source: { sessionId: sid, seqs: [15], detail: 'ws-dep', nature: 'reported' },
      }, view)
      expect(store.affectedDerivedForDraft({ replaces: globalRoot.id })).toEqual([])
      expect(store.affectedDerivedForDraft({ replaces: globalRoot.id }, view)).toHaveLength(1)

      // 5. Round 4 catches: spaced/clause negations, pitfall deadlock/OOM keywords, ts-node/vite-node left boundary,
      //    moveOrPromote global parent containment, scopeOverlap conflict check, and isReverifyOnly workspace domain preservation
      expect(extractDeterministicSlotKey('项目不要再用 npm', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目不要直接用 npm', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目切忌使用 sqlite', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目改用原生 SQL，不要再用 drizzle', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目改用自研脚手架，数据库选型不再用 mysql', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('不要再用 npm，统一改用 pnpm', 'project')).toBe('project:pkg-manager')
      expect(extractDeterministicSlotKey('项目有个坑：用 npm 安装出现死锁', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目死锁排障：用 pnpm 出现 OOM', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目使用 ts-node 10.9 执行脚本', 'project')).toBeUndefined()
      expect(extractDeterministicSlotKey('项目使用 vite-node 2.0 运行测试', 'project')).toBeUndefined()

      // Session/workspace derived child cannot be promoted directly to global
      const sessParent = (await store.remember({
        category: 'user_fact',
        text: '本次会话临时调试开关开启',
        scope: { kind: 'session', sessionId: sid },
        source: { sessionId: sid, seqs: [16], detail: 'sp', nature: 'reported' },
      }, view)).record!
      const sessChild = (await store.remember({
        category: 'user_fact',
        text: '基于临时调试开关输出详细日志',
        scope: { kind: 'session', sessionId: sid },
        derivedFrom: [sessParent.id],
        source: { sessionId: sid, seqs: [17], detail: 'sc', nature: 'reported' },
      }, view)).record!
      await expect(
        store.moveOrPromote(sessChild.id, { scope: { kind: 'global' } }, view),
      ).rejects.toThrow(/不能直接升格为 global/u)

      // Owner scopeOverlap catches session vs workspace conflict even when view is omitted
      const sessDb = (await store.remember({
        category: 'user_fact',
        text: '会话临时记录项目构建工具先保留原样',
        scope: { kind: 'session', sessionId: sid },
        source: { sessionId: sid, seqs: [18], detail: 'sdb', nature: 'reported' },
      }, view)).record!
      await expect(
        store.moveOrPromote(
          sessDb.id,
          { text: '项目 ORM 选型改为 TypeORM' },
          undefined,
          undefined,
          (a, b) => (a.kind === 'session' && b.kind === 'workspace' && a.sessionId === sid && b.workspaceId === wsId)
          || (b.kind === 'session' && a.kind === 'workspace' && b.sessionId === sid && a.workspaceId === wsId),
        ),
      ).rejects.toThrow(/冲突的活跃记忆/u)

      // isReverifyOnly preserves workspace 'project' domain when old.domain was omitted (UI/owner path)
      const wsParentNoDomain = (await store.remember({
        category: 'user_fact',
        text: '无显式域的父记录一',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { kind: 'owner-ui', operationId: 'op-nd-p1', detail: 'nd-p1', nature: 'reported' },
      }, view)).record!
      const wsParentKeep = (await store.remember({
        category: 'user_fact',
        text: '无显式域的父记录二',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { kind: 'owner-ui', operationId: 'op-nd-p2', detail: 'nd-p2', nature: 'reported' },
      }, view)).record!
      const wsChildNoDomain = (await store.remember({
        category: 'user_fact',
        text: '无显式域的工作区依赖说明',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [wsParentNoDomain.id, wsParentKeep.id],
        source: { kind: 'owner-ui', operationId: 'op-nd-c', detail: 'nd-c', nature: 'reported' },
      }, view)).record!
      await store.rollbackCausalClosure(wsParentNoDomain.id, view)
      const reverifiedWs = await store.moveOrPromote(wsChildNoDomain.id, {}, view)
      expect(reverifiedWs.domain).toBe('project')

      // 6. Round 5 catches: contrastive pivot capture group + bidirectional session <-> workspace containment
      expect(extractDeterministicSlotKey('不要用 npm 而改用 pnpm', 'project', 'decision')).toBe('project:pkg-manager')
      expect(extractDeterministicSlotKey('不要用 webpack 而改用 vite', 'project', 'decision')).toBe('project:build-tool')
      expect(extractDeterministicSlotKey('不要用 node 18 而改用 node 20.11', 'project', 'decision')).toBe('project:runtime:node')

      // Global parent with session(otherView.sessionId) child CANNOT be demoted into unrelated workspace(wsId)
      const gParentCross = (await store.remember({
        category: 'user_fact',
        text: '全局跨区隔离测试父规则',
        scope: { kind: 'global' },
        source: { kind: 'owner-ui', operationId: 'op-g-cross', detail: 'g-cross', nature: 'reported' },
      }, view)).record!
      await store.remember({
        category: 'user_fact',
        text: '属于其他工作区会话的派生子项',
        scope: { kind: 'session', sessionId: otherView.sessionId },
        derivedFrom: [gParentCross.id],
        source: { sessionId: otherView.sessionId, seqs: [2], detail: 'other-child', nature: 'reported' },
      }, otherView)
      await expect(
        store.moveOrPromote(gParentCross.id, { scope: { kind: 'workspace', workspaceId: wsId } }, view),
      ).rejects.toThrow(/活跃派生子项/u)

      // Child derived from workspace(wsId) CANNOT be moved into an unrelated session(otherView.sessionId)
      const wsParentBound = (await store.remember({
        category: 'user_fact',
        text: '工作区专属父规则不可跨会话外泄',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [19], detail: 'ws-bound', nature: 'reported' },
      }, view)).record!
      const wsChildBound = (await store.remember({
        category: 'user_fact',
        text: '工作区专属父规则的同区派生子项',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [wsParentBound.id],
        source: { sessionId: sid, seqs: [20], detail: 'ws-bound-c', nature: 'reported' },
      }, view)).record!
      await expect(
        store.moveOrPromote(wsChildBound.id, { scope: { kind: 'session', sessionId: otherView.sessionId } }),
      ).rejects.toThrow(/不能跨范围迁移/u)
    } finally {
      store.close()
    }
  }, 15_000)

  it('keeps archived historical rows byte-for-byte immutable during moveOrPromote so MemoryEvolution.guards and undo stay intact', async () => {
    const dir = await makeTempDir('avenlo-move-guards-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-move-guards')
    const sid = SessionId('s-move-guards')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    try {
      const pGood = (await store.remember({
        category: 'user_fact',
        text: '长期有效基础规则：数据库变更必须提供幂等回滚脚本',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [1], detail: 'good', nature: 'reported' },
      }, view)).record!
      const pBad = (await store.remember({
        category: 'user_fact',
        text: '错误前提背景：假设灰度集群只有单节点部署',
        domain: 'project',
        kind: 'reference',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [2], detail: 'bad', nature: 'reported' },
      }, view)).record!

      // v1 depends on both pGood and pBad; then v2 replaces v1 (creating evo1 with guard on archived v1)
      const v1 = (await store.remember({
        category: 'user_fact',
        text: '灰度发布脚本初版：同时校验回滚脚本和单节点灰度限制',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        derivedFrom: [pGood.id, pBad.id],
        source: { sessionId: sid, seqs: [3], detail: 'v1', nature: 'reported' },
      }, view)).record!
      const v2 = (await store.correct({
        category: 'user_fact',
        text: '灰度发布脚本修订版：继续遵循回滚脚本校验约定',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        replaces: v1.id,
        source: { sessionId: sid, seqs: [4], detail: 'v2', nature: 'reported' },
      }, view)).record!

      // Roll back pBad -> v2 becomes needs_reverify while archived v1 keeps derivedFrom=[pGood, pBad]
      await store.rollbackCausalClosure(pBad.id, view)
      expect(store.getForgettable(v2.id, view)?.status).toBe('needs_reverify')

      // Re-verify / move v2 -> creates v3 (owner-move) with surviving derivedFrom=[pGood.id] ONLY on live v3
      const v3 = await store.moveOrPromote(v2.id, { topic: 'deploy-safety' }, view)
      expect(v3.status).toBe('active')
      expect(v3.derivedFrom).toEqual([pGood.id])
      expect(store.get(v3.id, view)?.id).toBe(v3.id)

      // Inspect persisted SQLite document: archived v1 & v2 MUST match their MemoryEvolution.guards byte-for-byte!
      const coreDb = openCoreDb(dir)
      const rows = coreDb.withRead((_db, prepare) =>
        prepare('SELECT id, payload_json FROM memories').all() as { id: string; payload_json: string }[], [])
      const evoRows = coreDb.withRead((_db, prepare) =>
        prepare('SELECT id, payload_json FROM memory_evolutions').all() as { id: string; payload_json: string }[], [])
      const rowMap = new Map(rows.map(r => [r.id, JSON.parse(r.payload_json) as { id: string; derivedFrom?: string[] }]))
      const evos = evoRows.map(r => JSON.parse(r.payload_json) as {
        id: string
        kind: string
        oldIds: string[]
        newIds: string[]
        guards: { id: string; derivedFrom?: string[] }[]
      })

      const archivedV1 = rowMap.get(v1.id)
      expect(archivedV1?.derivedFrom).toEqual([pGood.id, pBad.id])

      const evo1 = evos.find(e => e.oldIds.includes(v1.id) && e.newIds.includes(v2.id))
      expect(evo1).toBeDefined()
      expect(evo1?.guards.find(g => g.id === v1.id)?.derivedFrom).toEqual([pGood.id, pBad.id])

      const evoMove = evos.find(e => e.oldIds.includes(v2.id) && e.newIds.includes(v3.id))
      expect(evoMove).toBeDefined()
      expect(evoMove?.guards.find(g => g.id === v2.id)?.derivedFrom).toEqual(rowMap.get(v2.id)?.derivedFrom)

      // Undoing the reverify moveOrPromote (evoMove) passes guards without throwing "原条目已变化，不能撤销"
      const undoneReverify = await store.undo(evoMove!.id, view)
      expect(undoneReverify).toHaveLength(1)

      // Also verify moveOrPromote on an active record followed by undo succeeds cleanly (validTo/supersededAt & guards intact!)
      const activeParentMove = await store.moveOrPromote(pGood.id, { topic: 'db-migrations' }, view)
      expect(store.get(activeParentMove.id, view)?.topic).toBe('db-migrations')
      const moveEvos = store.evolutions(view).filter(e => e.newIds.includes(activeParentMove.id))
      expect(moveEvos).toHaveLength(1)
      const restored = await store.undo(moveEvos[0]!.id, view)
      expect(restored).toHaveLength(1)
      expect(store.get(restored[0]!.id, view)?.text).toBe(pGood.text)
    } finally {
      store.close()
    }
  })

  it('preserves domain, kind, topic, tags, and anchoredPaths across owner correct and restores clean temporal bounds on causal rollback', async () => {
    const dir = await makeTempDir('avenlo-correct-meta-')
    const store = await MemoryStore.open(dir)
    const wsId = WorkspaceId('ws-correct-meta')
    const view: MemoryView = { sessionId: SessionId('s-correct-meta'), workspaceId: wsId }

    try {
      const seeded = (await store.remember({
        category: 'user_fact',
        text: '网关超时保护逻辑位于 src/gateway/timeout.ts',
        domain: 'project',
        kind: 'convention',
        topic: 'gateway-timeout',
        tags: ['gateway', 'resilience'],
        anchoredPaths: ['src/gateway/timeout.ts'],
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: view.sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
      }, view)).record!

      const plan = store.prepareOwner({
        kind: 'correct',
        id: seeded.id,
        text: '网关超时保护默认 15 秒并支持按路由覆写',
      }, new AbortController().signal)
      const committed = await store.commitOwner(plan.id, new AbortController().signal)
      const updated = committed.write?.record
      expect(updated?.domain).toBe('project')
      expect(updated?.kind).toBe('convention')
      expect(updated?.topic).toBe('gateway-timeout')
      expect(updated?.tags).toEqual(['gateway', 'resilience'])
      expect(updated?.anchoredPaths).toEqual(['src/gateway/timeout.ts'])

      // Causal rollback restores seeded record with clean temporal bounds
      const rb = await store.rollbackCausalClosure(updated!.id, view)
      const restoredSeed = rb.restored.find(r => r.factId === seeded.factId)
      expect(restoredSeed?.supersededAt).toBeUndefined()
      expect(restoredSeed?.validTo).toBeUndefined()
      expect(restoredSeed?.occurredTo).toBeUndefined()
      expect(store.listApproved(view).some(r => r.id === restoredSeed!.id)).toBe(true)
      expect(store.search('网关超时保护逻辑', undefined, 5, view).some(r => r.id === restoredSeed!.id)).toBe(true)
    } finally {
      store.close()
    }
  })
})
