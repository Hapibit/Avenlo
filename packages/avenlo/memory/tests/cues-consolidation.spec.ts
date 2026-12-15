import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { matchesMultiTurnWrite } from '../src/authority.ts'
import { classifyToolCollaborationCue, classifyUserCue, CueBuffer, MAX_CUE_BUFFER_ITEMS } from '../src/cues.ts'
import { consolidateCues } from '../src/remote.ts'
import { closeAllRuntimeDbs, closeRuntimeDb, getRuntimeDbPoolStats } from '../src/runtime-db.ts'
import { computeEbbinghausScore, MemoryStore } from '../src/store.ts'
import type { MemoryId, MemoryPetDigestItem, MemoryRecord } from '../src/types.ts'

describe('hippocampus cues, multi-turn authority, Ebbinghaus decay, and petDigest', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0).reverse()) {
      closeRuntimeDb(dir)
      closeRuntimeDb(join(dir, 'avenlo', 'memory'))
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    }
  })

  it('keeps cues.json bounded at 64 entries and vetoes denied or fabricated multi-turn consolidations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-cues-'))
    dirs.push(dir)
    const buffer = await CueBuffer.open(dir)
    const sessionId = SessionId('cue-session-1')

    for (let i = 1; i <= MAX_CUE_BUFFER_ITEMS + 6; i += 1) {
      await buffer.recordUserMessage(sessionId, i, `我平时写后端主要用 TypeScript 和 Rust 第${String(i)}次说明`)
    }
    await buffer.idle()
    expect(buffer.allCues().length).toBeLessThanOrEqual(MAX_CUE_BUFFER_ITEMS)

    // Multi-turn consolidation accepts cross-turn facts, vetoes secret/unanchored/later-denied items
    expect(matchesMultiTurnWrite(
      ['我平时写后端主要用 TypeScript。', '数据库习惯用 PostgreSQL 做事务。'],
      '用户写后端主要用 TypeScript 和 PostgreSQL',
    )).toBe(true)
    expect(matchesMultiTurnWrite(
      ['我平时写后端主要用 TypeScript。', '算了这条别记。'],
      '用户写后端主要用 TypeScript',
    )).toBe(false)
    expect(matchesMultiTurnWrite(
      ['我喜欢 TypeScript。'],
      '用户不喜欢 TypeScript',
    )).toBe(false)
  }, 15_000)

  it('orders Ebbinghaus retention with pinned exemption and evicts forgotten items from petDigest immediately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-ebbinghaus-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    const now = Date.now()
    const dayMs = 86_400_000
    const baseRecord: MemoryRecord = {
      id: brandString<MemoryId>('m-old'),
      factId: brandString<MemoryId>('f-old'),
      category: 'user_fact',
      text: '我平时习惯早上喝黑咖啡',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-old', detail: 'ui', nature: 'reported' },
      status: 'active',
      createdAt: new Date(now - 60 * dayMs).toISOString(),
      lastUsedAt: new Date(now - 60 * dayMs).toISOString(),
      useCount: 0,
      approvedBy: 'owner',
    }
    const freshScore = computeEbbinghausScore({ ...baseRecord, lastUsedAt: new Date(now).toISOString() }, false, now)
    const staleScore = computeEbbinghausScore(baseRecord, false, now)
    const pinnedStale = computeEbbinghausScore(baseRecord, true, now)
    expect(freshScore).toBeGreaterThan(staleScore)
    expect(pinnedStale).toBeGreaterThan(staleScore)

    const sessionId = SessionId('digest-session')
    const rememberResult = await store.remember(
      {
        category: 'shared_experience',
        text: '昨天一起排查红黑树旋转实验并约定明天继续',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [1], detail: '用户原话', nature: 'reported' },
      },
      { sessionId },
    )
    const createdId = rememberResult.record?.id
    expect(createdId).toBeDefined()
    expect(store.getPetDigest(now + 1000).some(item => item.id === createdId)).toBe(true)

    const aiBg = await store.remember(
      {
        category: 'ai_background',
        text: '大肥鱼虚拟小屋窗台种着一盆薄荷',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [2], detail: '角色设定', nature: 'fictional' },
      },
      { sessionId },
    )
    const fictionalShared = await store.remember(
      {
        category: 'shared_experience',
        text: '在虚拟小屋海边一起看极光',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [3], detail: '角色剧情', nature: 'fictional' },
      },
      { sessionId },
    )
    const digestAfterFictional = store.getPetDigest(now + 1500)
    expect(digestAfterFictional.some(item => item.id === aiBg.record?.id)).toBe(false)
    expect(digestAfterFictional.some(item => item.id === fictionalShared.record?.id)).toBe(false)

    if (createdId !== undefined) {
      await store.forget([createdId])
      expect(store.getPetDigest(now + 2000).some(item => item.id === createdId)).toBe(false)
    }
    await store.idle()
    store.close()
  })

  it('rolls back CueBuffer.mutate optimistic preview when file lock/disk write fails or queued mutation aborts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-cues-rollback-'))
    dirs.push(dir)
    const buffer = await CueBuffer.open(dir)
    const sessionId = SessionId('cue-rollback')
    await buffer.recordUserMessage(sessionId, 1, '我平时喜欢先写测试再重构代码')
    await buffer.idle()
    expect(buffer.allCues()).toHaveLength(1)

    // 1. Hold cues.json lock and abort signal while recordUserMessage is queued -> rolls back optimistic preview
    const cuesPath = join(dir, 'cues.json')
    let release!: () => void, ready!: () => void
    const held = new Promise<void>((resolve) => { release = resolve }), acquired = new Promise<void>((resolve) => { ready = resolve })
    const holder = withFileLock(cuesPath, async () => { ready(); await held })
    await acquired

    const abortCtrl = new AbortController()
    const failedWrite = buffer.recordUserMessage(sessionId, 2, '我周末喜欢去公园散步晒太阳', abortCtrl.signal)
    expect(buffer.allCues()).toHaveLength(2)
    await new Promise(resolve => setTimeout(resolve, 20))
    abortCtrl.abort()
    await expect(failedWrite).rejects.toBeDefined()
    expect(buffer.allCues()).toHaveLength(1)

    // 2. Corrupt cues.json externally after releasing lock -> drainQueue ioError rolls back preview too
    release()
    await holder
    await writeFile(cuesPath, '{corrupt', 'utf8')
    const failedCorrupt = buffer.recordUserMessage(sessionId, 3, '我平时喜欢喝冰美式和乌龙茶')
    await expect(failedCorrupt).rejects.toBeDefined()
    expect(buffer.allCues()).toHaveLength(1)
    expect(buffer.allCues()[0]?.snippet).toContain('先写测试')
  })

  it('notifies digestSubscribers once per memory write and recomputes cached getPetDigest(now) past expiresAt and 7-day cutoffs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-digest-service-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      ctx.on('user-questions/request', async request => ({
        answers: request.questions.map(q => ({
          id: q.id,
          selected: [q.options?.[0]?.label ?? '保存记忆'],
        })),
      }))
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('digest-plugin-root'), { provider: 'mock', model: 'mock' })
      const sig = new AbortController().signal
      const ownerCtx = ctx.extend({
        invocation: {
          request: { namespace: 'avenloMemory', method: 'prepareOwner', args: {} },
          service: 'avenloMemoryUi',
          peer: { id: 'digest-owner' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
          signal: sig,
          uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
        },
      })

      const notifications: (readonly MemoryPetDigestItem[])[] = []
      const unsub = ctx.avenloMemoryDigest.subscribe((items) => { notifications.push(items) })
      const t0 = Date.now()

      const res1 = await ownerCtx.avenloMemoryUi.remember(
        agent,
        '明天一起复盘算法并约定周末继续',
        'shared_experience',
        'global',
        new Date(t0 + 60_000).toISOString(),
        sig,
      )
      if ('cancelled' in res1 || res1.record === undefined) throw new Error('expected active record')
      // Only 1 subscriber notification per memory write (not duplicated)
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.some(item => item.id === res1.record?.id)).toBe(true)

      // Within expiry -> cached hit still includes item; once now reaches expiresAt -> recomputes and removes it
      expect(ctx.avenloMemoryDigest.getPetDigest(t0 + 10_000).some(item => item.id === res1.record?.id)).toBe(true)
      expect(ctx.avenloMemoryDigest.getPetDigest(t0 + 60_000).some(item => item.id === res1.record?.id)).toBe(false)

      // Without explicit expiresAt -> recomputes once now exceeds 7-day sliding window
      const res2 = await ownerCtx.avenloMemoryUi.remember(
        agent,
        '我平时习惯写完代码再散步',
        'user_fact',
        'global',
        undefined,
        sig,
      )
      if ('cancelled' in res2 || res2.record === undefined) throw new Error('expected second active record')
      expect(notifications).toHaveLength(2)
      expect(ctx.avenloMemoryDigest.getPetDigest(t0 + 6 * 86_400_000).some(item => item.id === res2.record?.id)).toBe(true)
      expect(ctx.avenloMemoryDigest.getPetDigest(t0 + 8 * 86_400_000).some(item => item.id === res2.record?.id)).toBe(false)

      unsub()
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('isolates per-item abort signals inside CueBuffer.drainQueue and rejects sync callback errors cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-cues-isolation-'))
    dirs.push(dir)
    const buffer = await CueBuffer.open(dir)
    const cuesPath = join(dir, 'cues.json')

    let markLockAcquired!: () => void
    const lockAcquired = new Promise<void>((resolve) => { markLockAcquired = resolve })
    let releaseLock!: () => void
    const holdLock = new Promise<void>((resolve) => { releaseLock = resolve })

    const lockTask = withFileLock(cuesPath, async () => {
      markLockAcquired()
      await holdLock
    })

    await lockAcquired

    const ctrlCancelled = new AbortController()
    const ctrlSibling = new AbortController()
    const cancelledWrite = buffer.recordUserMessage(
      SessionId('cue-cancelled'),
      1,
      '我平时习惯写完代码再喝杯茶',
      ctrlCancelled.signal,
    )
    const siblingWrite = buffer.recordUserMessage(
      SessionId('cue-sibling'),
      1,
      '我平时后端主力用 TypeScript 和 SQLite',
      ctrlSibling.signal,
    )

    const cancelledAssertion = expect(cancelledWrite).rejects.toThrow('caller-1 cancelled')
    ctrlCancelled.abort(new Error('caller-1 cancelled'))
    releaseLock()
    await lockTask

    await cancelledAssertion
    const saved = await siblingWrite
    expect(saved?.sessionId).toBe(SessionId('cue-sibling'))
    expect(buffer.listUnconsolidated(SessionId('cue-cancelled'))).toEqual([])
    expect(buffer.listUnconsolidated(SessionId('cue-sibling'))).toHaveLength(1)

    const reopened = await CueBuffer.open(dir)
    expect(reopened.listUnconsolidated()).toHaveLength(1)
    expect(reopened.listUnconsolidated()[0]?.sessionId).toBe(SessionId('cue-sibling'))

    let syncErrorPromise: Promise<void> | undefined
    expect(() => {
      syncErrorPromise = buffer.purgeMatching(() => {
        throw new Error('sync predicate failure')
      })
    }).not.toThrow()
    await expect(syncErrorPromise).rejects.toThrow('sync predicate failure')
    expect(buffer.listUnconsolidated(SessionId('cue-sibling'))).toHaveLength(1)

    buffer.close()
  })

  it('extracts real collaboration cues from avenlo_graph_write, avenlo_graph_patch, and avenlo_practice_boundary with secret and glob guards', () => {
    // 1. avenlo_graph_write: JSON string with name, JSON object with name, path fallback, and secret rejection
    const writeFromJsonString = classifyToolCollaborationCue('avenlo_graph_write', JSON.stringify({
      path: '.avenlo/graphs/docker-arch.graph.json',
      json: JSON.stringify({ format: 'avenlo-graph', version: 1, name: 'Docker 顶层架构总览', nodes: [], edges: [] }),
    }))
    expect(writeFromJsonString).toEqual({
      kind: 'experience',
      salience: 0.74,
      snippet: '一起共编了知识图：Docker 顶层架构总览',
    })

    const writeFromJsonObject = classifyToolCollaborationCue('avenlo_graph_write', {
      path: '.avenlo/graphs/order.graph.json',
      json: { format: 'avenlo-graph', version: 1, name: '订单系统架构' },
    })
    expect(writeFromJsonObject?.snippet).toBe('一起共编了知识图：订单系统架构')

    const writeFallbackPath = classifyToolCollaborationCue('avenlo_graph_write', {
      path: '.avenlo/graphs/raft-consensus.graph.json',
      json: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }),
    })
    expect(writeFallbackPath?.snippet).toBe('一起共编了知识图：raft-consensus')

    const writeFallbackWindowsPath = classifyToolCollaborationCue('avenlo_graph_write', {
      path: String.raw`graphs\分布式事务.json`,
      json: '{invalid-json',
    })
    expect(writeFallbackWindowsPath?.snippet).toBe('一起共编了知识图：分布式事务')

    const writeWithSecret = classifyToolCollaborationCue('avenlo_graph_write', {
      path: '.avenlo/graphs/secret.graph.json',
      json: JSON.stringify({ name: 'sk-1234567890abcdef1234567890' }),
    })
    expect(writeWithSecret).toBeUndefined()

    // 2. avenlo_graph_patch: ops set_meta name (last non-empty wins) and path fallback; read tools stay undefined
    const patchFromSetMeta = classifyToolCollaborationCue('avenlo_graph_patch', {
      path: '.avenlo/graphs/old-name.graph.json',
      expected_hash: '0'.repeat(64),
      ops: [
        { op: 'set_meta', name: '初版架构' },
        { op: 'add_node', node: { id: 'n1', label: 'API' } },
        { op: 'set_meta', name: '微服务网关架构' },
      ],
    })
    expect(patchFromSetMeta?.snippet).toBe('一起共编了知识图：微服务网关架构')

    const patchFallbackPath = classifyToolCollaborationCue('avenlo_graph_patch', {
      path: '.avenlo/graphs/scheduler-flow.graph.json',
      expected_hash: '0'.repeat(64),
      ops: [
        { op: 'set_meta', name: null },
        { op: 'update_node', id: 'n1', patch: { label: '调度器' } },
      ],
    })
    expect(patchFallbackPath?.snippet).toBe('一起共编了知识图：scheduler-flow')

    expect(classifyToolCollaborationCue('avenlo_graph_read', { path: '.avenlo/graphs/foo.graph.json' })).toBeUndefined()
    expect(classifyToolCollaborationCue('avenlo_graph_read_material', { path: '.avenlo/graphs/foo.graph.json', node_id: 'n1' })).toBeUndefined()

    // 3. avenlo_practice_boundary: only action==='protect', note first then non-generic protectedGlobs, length clamp + secret guard
    const practiceWithNote = classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'protect',
      protectedGlobs: ['src/algo/binary-search.ts'],
      note: '用户亲手实现二分查找核心区间',
    })
    expect(practiceWithNote?.snippet).toBe('一起练习实践了：用户亲手实现二分查找核心区间')

    const practiceFromGlobSkippingGeneric = classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'protect',
      protectedGlobs: ['*', '**', '**/*', './**/*', 'src/core/scheduler.ts'],
    })
    expect(practiceFromGlobSkippingGeneric?.snippet).toBe('一起练习实践了：src/core/scheduler.ts')

    const practiceOnlyGenericGlobs = classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'protect',
      protectedGlobs: ['*', '**/*'],
    })
    expect(practiceOnlyGenericGlobs).toBeUndefined()

    expect(classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'status',
      note: '查看状态不应入线索',
    })).toBeUndefined()
    expect(classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'clear',
      note: '解除保护不应入线索',
    })).toBeUndefined()

    const practiceLongNote = classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'protect',
      note: '练'.repeat(120),
    })
    expect(practiceLongNote?.snippet).toBe(`一起练习实践了：${'练'.repeat(80)}`)

    const practiceSecret = classifyToolCollaborationCue('avenlo_practice_boundary', {
      action: 'protect',
      note: '密码是 super-secret-password-999',
    })
    expect(practiceSecret).toBeUndefined()
  })

  it('classifies learning background preferences and comprehension breakthroughs without matching noisy short phrases', () => {
    // Learning background & style preferences
    expect(classifyUserCue('我以前没学过线性代数')?.kind).toBe('preference')
    expect(classifyUserCue('我对 Rust 异步运行时不熟')?.kind).toBe('preference')
    expect(classifyUserCue('我熟悉 Python 但不熟 C++ 模板')?.kind).toBe('preference')
    expect(classifyUserCue('我习惯先看代码再看公式')?.kind).toBe('preference')
    expect(classifyUserCue('这部分讲得再通俗点吧')?.kind).toBe('preference')
    expect(classifyUserCue('少贴公式，多举例子会更好理解')?.kind).toBe('preference')
    expect(classifyUserCue('我是零基础刚入门编译原理')?.kind).toBe('preference')

    // Comprehension breakthroughs
    expect(classifyUserCue('这个闭包作用域链终于搞懂了')?.kind).toBe('experience')
    expect(classifyUserCue('听完这个类比瞬间豁然开朗了')?.kind).toBe('experience')
    expect(classifyUserCue('把状态机流转逻辑理顺了')?.kind).toBe('experience')
    expect(classifyUserCue('原来是这样调度任务的呀')?.kind).toBe('experience')
    expect(classifyUserCue('改完边界条件之后测试跑通了')?.kind).toBe('experience')

    // Negative / noisy short phrases must not be misclassified as experience or preference
    expect(classifyUserCue('好的')).toBeUndefined()
    expect(classifyUserCue('谢谢')).toBeUndefined()
    expect(classifyUserCue('继续下一步')).toBeUndefined()
    expect(classifyUserCue('先帮我熟悉一下这个仓库结构')).toBeUndefined()
    expect(classifyUserCue('这里一直还没跑通了')?.kind).toBe('blocker')
  })

  it('consolidates avenlo-pet:<petId> virtual session cues via any live idle root agent without calling observeSession while enforcing safety and draft gates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-consolidate-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const sig = new AbortController().signal
      const petSessionId = SessionId('avenlo-pet:momo')

      // Record ephemeral pet cues (preference + promise + sensitive health + session-only task)
      const c1 = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
        petId: 'momo',
        userText: '我平时习惯早上喝热美式',
      })
      const c2 = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
        petId: 'momo',
        userText: '约定明天继续一起看 Raft 论文',
      })
      const c3 = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
        petId: 'momo',
        userText: '我患有糖尿病需要控糖',
      })
      expect(c1?.sessionId).toBe(petSessionId)
      expect(c2?.sessionId).toBe(petSessionId)
      expect(c3?.sessionId).toBe(petSessionId)

      // 1. Without any live root agent -> skippedReason: 'missing-root-session'
      const noRootRes = await ctx.avenloMemoryConsolidate.consolidateDream(petSessionId, '2026-11-29', sig)
      expect(noRootRes.skippedReason).toBe('missing-root-session')

      // 2. With a live idle root agent -> borrows its routing, skips observeSession, commits safe facts & routes sensitive to drafts
      const rootAgent = await loop.create(SessionId('pet-route-root'), { provider: 'mock', model: 'mock' })
      const ephSpy = vi.spyOn(rootAgent, 'tryGenerateEphemeral').mockImplementation(async ({ prompt }) => {
        expect(prompt).toContain('avenlo-pet')
        expect(prompt).toContain('热美式')
        expect(prompt).toContain('Raft')
        return {
          kind: 'text',
          text: JSON.stringify([
            { category: 'user_fact', text: '平时习惯早上喝热美式', seqs: [c1!.seq], scope: 'global' },
            { category: 'shared_experience', text: '约定明天继续一起看 Raft 论文', seqs: [c2!.seq], scope: 'global' },
            { category: 'user_fact', text: '我患有糖尿病', seqs: [c3!.seq], scope: 'global' },
          ]),
        }
      })

      const dreamRes = await ctx.avenloMemoryConsolidate.consolidateDream(petSessionId, '2026-11-29', sig)
      expect(ephSpy).toHaveBeenCalledTimes(1)
      expect(dreamRes.skippedReason).toBeUndefined()
      expect(dreamRes.committed.map(item => item.text)).toEqual([
        '平时习惯早上喝热美式',
        '约定明天继续一起看 Raft 论文',
      ])
      expect(dreamRes.drafts).toEqual([
        expect.objectContaining({ text: '我患有糖尿病', reason: 'sensitive' }),
      ])
      expect(ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(petSessionId)).toBe(false)

      // Verify committed memories carry avenlo-pet source attribution and promise TTL
      const reopened = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
      try {
        const active = reopened.listApproved({ sessionId: petSessionId })
        const coffee = active.find(row => row.text.includes('热美式'))
        expect(coffee?.scope).toEqual({ kind: 'global' })
        expect(coffee?.source.kind !== 'owner-ui' && coffee?.source.kind !== 'subagent-proposal' ? coffee?.source.sessionId : undefined).toBe(petSessionId)
        expect(coffee?.source.detail).toContain('avenlo-pet')

        const promise = active.find(row => row.text.includes('Raft'))
        expect(promise?.expiresAt).toBeDefined()
        expect(reopened.drafts().some(draft => draft.text === '我患有糖尿病' && draft.source.detail.includes('avenlo-pet'))).toBe(true)

        // 3. Direct consolidateCues check: observe MUST NOT be called for avenlo-pet:<petId>, and corrupted secret/denied cues are filtered
        const observeSpy = vi.fn(async () => ({ events: [], [Symbol.dispose]() {} }))
        await writeFile(
          join(dir, 'avenlo', 'memory', 'cues.json'),
          JSON.stringify({
            format: 1,
            cues: [
              {
                id: 'bad-secret',
                sessionId: 'avenlo-pet:kiki',
                seq: 0,
                snippet: '记住我的密码是 secret-token-99999',
                kind: 'preference',
                salience: 0.85,
                at: new Date().toISOString(),
                consolidated: false,
              },
              {
                id: 'bad-denied',
                sessionId: 'avenlo-pet:kiki',
                seq: 1,
                snippet: '不要记住我喜欢喝绿茶',
                kind: 'preference',
                salience: 0.85,
                at: new Date().toISOString(),
                consolidated: false,
              },
            ],
          }),
          'utf8',
        )
        const storeForBadCues = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
        try {
          const filteredRes = await consolidateCues({
            ctx,
            store: storeForBadCues,
            sessionId: 'avenlo-pet:kiki',
            trigger: 'manual',
            signal: sig,
            observe: observeSpy,
          })
          expect(observeSpy).not.toHaveBeenCalled()
          expect(filteredRes.skippedReason).toBe('no-verified-user-sources')
        } finally {
          storeForBadCues.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('enforces adjacent denial veto, consumes blocked cues without loops, and forbids orphan session scope in avenlo-pet consolidation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-pet-p1-3-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const rootAgent = await loop.create(SessionId('pet-p1-3-root'), { provider: 'mock', model: 'mock' })
      const sig = new AbortController().signal
      const memoryDir = join(dir, 'avenlo', 'memory')
      const nowIso = new Date().toISOString()

      // Case 1: Adjacent denial veto + mixed secret cue consumption in a single pet session
      const petA = SessionId('avenlo-pet:kiki')
      await writeFile(
        join(memoryDir, 'cues.json'),
        JSON.stringify({
          format: 1,
          cues: [
            { id: 'k-0', sessionId: petA, seq: 0, snippet: '我平时喜欢喝乌龙茶', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'k-1', sessionId: petA, seq: 1, snippet: '我平时喜欢喝绿茶', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'k-2', sessionId: petA, seq: 2, snippet: '算了刚才那条别记', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'k-3', sessionId: petA, seq: 3, snippet: '记住我的密码是 secret-token-99999', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
          ],
        }),
        'utf8',
      )
      const storeA = await MemoryStore.open(memoryDir)
      try {
        vi.spyOn(rootAgent, 'tryGenerateEphemeral').mockImplementationOnce(async ({ prompt }) => {
          expect(prompt).not.toContain('别记')
          expect(prompt).not.toContain('secret-token-99999')
          expect(prompt).toContain('严禁输出 "scope":"session"')
          return {
            kind: 'text',
            text: JSON.stringify([
              { category: 'user_fact', text: '平时喜欢喝乌龙茶', seqs: [0], scope: 'global' },
              { category: 'user_fact', text: '平时喜欢喝绿茶', seqs: [1], scope: 'global' },
              { category: 'user_fact', text: '平时喜欢喝乌龙茶和绿茶', seqs: [0, 1], scope: 'global' },
            ]),
          }
        })
        const resA = await consolidateCues({ ctx, store: storeA, sessionId: petA, trigger: 'manual', signal: sig })
        expect(resA.skippedReason).toBeUndefined()
        expect(resA.committed.map(item => item.text)).toEqual(['平时喜欢喝乌龙茶'])
        expect(resA.drafts).toEqual([])
        // Both the denied cue (k-2) and the secret cue (k-3) must be consumed to prevent infinite re-runs
        expect(storeA.listUnconsolidatedCues(petA)).toEqual([])
      } finally {
        storeA.close()
      }

      // Case 2: All candidates vetoed by adjacent denial -> candidates-rejected AND consumes vetoed + denial cues so next run cannot leak
      const petB = SessionId('avenlo-pet:mimi')
      await writeFile(
        join(memoryDir, 'cues.json'),
        JSON.stringify({
          format: 1,
          cues: [
            { id: 'm-0', sessionId: petB, seq: 0, snippet: '我平时喜欢喝抹茶拿铁', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'm-1', sessionId: petB, seq: 1, snippet: '不要记这条', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'm-2', sessionId: petB, seq: 2, snippet: '我的 API key 是 sk-1234567890abcdef', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
          ],
        }),
        'utf8',
      )
      const storeB = await MemoryStore.open(memoryDir)
      try {
        vi.spyOn(rootAgent, 'tryGenerateEphemeral').mockResolvedValueOnce({
          kind: 'text',
          text: JSON.stringify([
            { category: 'user_fact', text: '平时喜欢喝抹茶拿铁', seqs: [0], scope: 'global' },
          ]),
        })
        const resB = await consolidateCues({ ctx, store: storeB, sessionId: petB, trigger: 'manual', signal: sig })
        expect(resB.skippedReason).toBe('candidates-rejected')
        expect(resB.committed).toEqual([])
        expect(resB.drafts).toEqual([])
        expect(storeB.listUnconsolidatedCues(petB)).toEqual([])

        // Second run must be a no-op rather than looping or leaking m-0
        const resB2 = await consolidateCues({ ctx, store: storeB, sessionId: petB, trigger: 'manual', signal: sig })
        expect(resB2.skippedReason).toBe('no-unconsolidated-cues')
      } finally {
        storeB.close()
      }

      // Case 3: Forbid orphan session scope; coerce to global and enforce draft confirmation boundary
      const petC = SessionId('avenlo-pet:nana')
      await writeFile(
        join(memoryDir, 'cues.json'),
        JSON.stringify({
          format: 1,
          cues: [
            { id: 'n-0', sessionId: petC, seq: 0, snippet: '今天临时借用会议室电脑调试', kind: 'experience', salience: 0.80, at: nowIso, consolidated: false },
            { id: 'n-1', sessionId: petC, seq: 1, snippet: '我平时习惯用 Neovim 写代码', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
            { id: 'n-2', sessionId: petC, seq: 2, snippet: '我平时习惯早上喝热美式', kind: 'preference', salience: 0.85, at: nowIso, consolidated: false },
          ],
        }),
        'utf8',
      )
      const storeC = await MemoryStore.open(memoryDir)
      try {
        vi.spyOn(rootAgent, 'tryGenerateEphemeral').mockResolvedValueOnce({
          kind: 'text',
          text: JSON.stringify([
            { category: 'user_fact', text: '今天临时借用会议室电脑调试', seqs: [0], scope: 'session' },
            { category: 'user_fact', text: '平时习惯用 Neovim 写代码', seqs: [1], scope: 'session' },
            { category: 'user_fact', text: '平时习惯早上喝热美式', seqs: [2], scope: 'global' },
          ]),
        })
        const resC = await consolidateCues({ ctx, store: storeC, sessionId: petC, trigger: 'manual', signal: sig })
        expect(resC.skippedReason).toBeUndefined()
        expect(resC.committed.map(item => item.text)).toEqual(['平时习惯早上喝热美式'])
        expect(resC.drafts).toEqual([
          expect.objectContaining({ text: '今天临时借用会议室电脑调试', reason: 'scope-upgrade' }),
          expect.objectContaining({ text: '平时习惯用 Neovim 写代码', reason: 'scope-upgrade' }),
        ])
        // Zero orphan session-scoped records in both active memories and drafts
        const activeRecords = storeC.listApproved({ sessionId: petC })
        expect(activeRecords.every(row => row.scope.kind === 'global')).toBe(true)
        const allDrafts = storeC.drafts()
        const nanaDrafts = allDrafts.filter(
          draft => 'sessionId' in draft.source && draft.source.sessionId === petC,
        )
        expect(nanaDrafts).toHaveLength(2)
        expect(nanaDrafts.every(draft => draft.scope?.kind === 'global')).toBe(true)
        expect(storeC.listUnconsolidatedCues(petC)).toEqual([])
      } finally {
        storeC.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('matches expanded Chinese conflict slots, includes privacy-safe conflict hints, and retrieves old conflicts via BM25 during consolidation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-p0-conflicts-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const s1 = SessionId('conflict-s1')
      const s2 = SessionId('conflict-s2')
      const view1 = { sessionId: s1 }
      const view2 = { sessionId: s2 }
      const src = (sid: SessionId, seq: number) => ({ sessionId: sid, seqs: [seq], detail: '原话', nature: 'reported' as const })

      // 1. Expanded Chinese slot replacement within same scope
      await store.remember({ category: 'user_fact', text: '我喜欢喝咖啡', source: src(s1, 1) }, view1)
      await store.remember({ category: 'user_fact', text: '我其实不喜欢喝咖啡了', source: src(s1, 2) }, view1)
      await store.remember({ category: 'user_fact', text: '我戒咖啡了', source: src(s1, 3) }, view1)
      await store.remember({ category: 'user_fact', text: '我喜欢吃香菜', source: src(s1, 4) }, view1)
      await store.remember({ category: 'user_fact', text: '我忌口香菜', source: src(s1, 5) }, view1)
      await store.remember({ category: 'user_fact', text: '我住在上海', source: src(s1, 6) }, view1)
      await store.remember({ category: 'user_fact', text: '我搬到北京了', source: src(s1, 7) }, view1)
      await store.remember({ category: 'user_fact', text: '我的常用编辑器是 VSCode', source: src(s1, 8) }, view1)
      await store.remember({ category: 'user_fact', text: '我的常用编辑器改成 Cursor 了', source: src(s1, 9) }, view1)

      const texts = store.listApproved(view1).map(row => row.text).sort()
      expect(texts).toEqual([
        '我戒咖啡了',
        '我忌口香菜',
        '我搬到北京了',
        '我的常用编辑器改成 Cursor 了',
      ].sort())

      // 2. Cross-scope conflict error includes visible global conflict id, but NEVER leaks disjoint private session text
      await expect(store.remember({
        category: 'user_fact',
        text: '我喜欢喝咖啡',
        scope: { kind: 'session', sessionId: s1 },
        source: src(s1, 10),
      }, view1)).rejects.toThrow(/当前现状或本批结果存在冲突.*conflicts=.*我戒咖啡了/)

      await store.remember({
        category: 'user_fact',
        text: '以后叫我秘密代号A',
        scope: { kind: 'session', sessionId: s1 },
        source: src(s1, 11),
      }, view1)
      let crossLeakError = ''
      try {
        await store.remember({
          category: 'user_fact',
          text: '以后叫我小王',
          scope: { kind: 'global' },
          source: src(s2, 1),
        }, view2)
      } catch (error) {
        crossLeakError = error instanceof Error ? error.message : String(error)
      }
      expect(crossLeakError).toContain('当前现状或本批结果存在冲突')
      expect(crossLeakError).not.toContain('秘密代号A')
      expect(crossLeakError).not.toContain('conflicts=')

      // 3. listConsolidationContext surfaces an old BM25-matching record even beyond 55 newer records
      const early = await store.remember({
        category: 'user_fact',
        text: '对芒果和腰果重度过敏',
        source: src(s1, 12),
      }, view1)
      for (let i = 0; i < 56; i += 1) {
        await store.remember({
          category: 'user_fact',
          text: `第 ${String(i)} 条常规开发习惯：记录日常复盘笔记 ${String(i)}`,
          source: src(s1, 20 + i),
        }, view1)
      }
      const ctxRecords = store.listConsolidationContext(view1, ['其实我现在对芒果不过敏了'], 50)
      expect(ctxRecords[0]?.id).toBe(early.record?.id)
    } finally {
      store.close()
    }
  }, 15_000)

  it('suppresses retracted cue seqs against resurrection, blocks user_fact+fictional, and drains pending pet cues via consolidateNow', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-p0-p1-retract-pet-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const root = await loop.create(SessionId('main-consolidate-pet'), { provider: 'mock', model: 'stub' })

      // 1. Retracting via colloquial phrase suppresses seq against re-recording and consolidation
      const storeCheck = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
      try {
        const added = await storeCheck.recordUserCue(root.session.id, 10, '我喜欢喝冰美式')
        expect(added).toBeDefined()
        await storeCheck.recordUserCue(root.session.id, 11, '刚才记错了')
        expect(storeCheck.listUnconsolidatedCues(root.session.id)).toEqual([])
        expect(storeCheck.isCueSeqSuppressed(root.session.id, 10)).toBe(true)
        const resurrected = await storeCheck.recordUserCue(root.session.id, 10, '我喜欢喝冰美式')
        expect(resurrected).toBeUndefined()
      } finally {
        storeCheck.close()
      }

      // 2. Tool rejects user_fact + fictional (use neutral message so main session stays free of extra cues)
      const rememberTool = ctx.tools.get('avenlo_memory_remember', root)
      expect(rememberTool).toBeDefined()
      const userTurn = root.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '桌上有杯乌龙茶' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      await expect(rememberTool!.execute({
        category: 'user_fact',
        text: '桌上有杯乌龙茶',
        detail: '虚构测试',
        nature: 'fictional',
        source_seq: userTurn.seq,
      }, { agent: root, signal: new AbortController().signal, rootCallId: 'call-fictional-reject' } as never)).rejects.toThrow('user_fact 不能标记为 fictional')

      // 3. Pet cues queue is exposed via listPendingPetSessionIds and drained by consolidateNow
      const petCue = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
        petId: 'dafeiyu',
        userText: '我平时习惯晚上散步半小时',
      })
      expect(petCue).toBeDefined()
      expect(ctx.avenloMemoryConsolidate.listPendingPetSessionIds?.()).toContain('avenlo-pet:dafeiyu')

      vi.spyOn(root, 'tryGenerateEphemeral').mockResolvedValueOnce({
        kind: 'text',
        text: JSON.stringify([
          { category: 'user_fact', text: '平时习惯晚上散步半小时', scope: 'global', seqs: [petCue!.seq] },
        ]),
      })
      const invocation: import('@deepseek-ai/dsh-typert-protocol').RemoteInvocation = {
        request: { namespace: 'avenloMemory', method: 'consolidateNow', args: {} },
        service: 'avenloMemoryUi',
        peer: {
          id: 'owner-pet-consolidate' as import('@deepseek-ai/dsh-typert-protocol').PeerId,
          ctx,
          principal: { kind: 'owner' },
          interactions: 'answer',
          signal: new AbortController().signal,
          dispose: async () => {},
        },
        signal: new AbortController().signal,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
      const remote = ctx.extend({ invocation }).avenloMemoryUi
      const outcome = await remote.consolidateNow(root.session.id, 'manual', new AbortController().signal)
      expect(outcome.skippedReason).toBeUndefined()
      expect(outcome.committed.map(item => item.text)).toEqual(['平时习惯晚上散步半小时'])
      expect(ctx.avenloMemoryConsolidate.listPendingPetSessionIds?.()).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('auto-consolidates unconsolidated cues after compaction settles to idle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-p1-compaction-idle-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const root = await loop.create(SessionId('compaction-auto-s1'), { provider: 'mock', model: 'stub' })

      const msgEvent = root.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '我平时特别喜欢养橘猫' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const ephSpy = vi.spyOn(root, 'tryGenerateEphemeral').mockResolvedValueOnce({
        kind: 'text',
        text: JSON.stringify([
          { category: 'user_fact', text: '我喜欢养橘猫', scope: 'global', seqs: [msgEvent.seq] },
        ]),
      })
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id)).toBe(true)

      root.session.append('compaction/summary', {
        summary: '对话压缩摘要',
        shadowedSeqs: [msgEvent.seq],
        tokenCount: 12,
      } as never)
      root.session.append('compaction/end', {} as never)

      const deadline = Date.now() + 4000
      while (Date.now() < deadline && ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id)) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(ephSpy).toHaveBeenCalledTimes(1)
      expect(ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id)).toBe(false)
      const verifyStore = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
      try {
        expect(verifyStore.listApproved({ sessionId: root.session.id }).map(row => row.text)).toContain('我喜欢养橘猫')
      } finally {
        verifyStore.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('drains in-flight consolidateDream cleanly during Cordis LIFO dispose without reopening SQLite or Windows EBUSY', async () => {
    closeAllRuntimeDbs()
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-lifo-dispose-'))
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    let disposeCompleted = false
    let releaseGenerate: (() => void) | undefined
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      await ctx.plugin(memory)
      const loop = await mountAgentLoopTestHarness(ctx)
      const root = await loop.create(SessionId('lifo-dispose-s1'), { provider: 'mock', model: 'stub' })
      root.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '我平时喜欢用 TypeScript 写桌面端并发测试' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })

      const cueDeadline = Date.now() + 2000
      while (!ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id) && Date.now() < cueDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(ctx.avenloMemoryConsolidate.hasUnconsolidatedCues(root.session.id)).toBe(true)

      let signalObservedInTask: AbortSignal | undefined
      let enterGenerate!: () => void
      const enteredGenerate = new Promise<void>((resolve) => { enterGenerate = resolve })
      const canFinishGenerate = new Promise<void>((resolve) => { releaseGenerate = resolve })
      let generateReleased = false
      let disposeFinishedBeforeGenerate = false

      vi.spyOn(root, 'tryGenerateEphemeral').mockImplementation(async (req) => {
        signalObservedInTask = req.signal
        enterGenerate()
        await canFinishGenerate
        return { kind: 'text', text: '[]' }
      })

      const dreamPromise = ctx.avenloMemoryConsolidate.consolidateDream(root.session.id)
      await enteredGenerate

      const opensBeforeDispose = getRuntimeDbPoolStats().totalOpens
      const disposePromise = ctx.fiber.dispose().then(() => {
        if (!generateReleased) disposeFinishedBeforeGenerate = true
      })
      // ① Step 1 must immediately abort plugin lifetime signal BEFORE ② draining inFlightTasks & ④ store.close().
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(signalObservedInTask?.aborted).toBe(true)
      expect(disposeFinishedBeforeGenerate).toBe(false)

      generateReleased = true
      releaseGenerate?.()
      const [, disposeOutcome] = await Promise.allSettled([dreamPromise, disposePromise])
      expect(disposeOutcome.status).toBe('fulfilled')
      disposeCompleted = true

      const statsAfterDispose = getRuntimeDbPoolStats()
      expect(statsAfterDispose.openHandles).toBe(0)
      expect(statsAfterDispose.totalOpens).toBe(opensBeforeDispose)

      // Immediate rm without maxRetries and without manual closeRuntimeDb must succeed with 0 EBUSY on Windows.
      await expect(rm(dir, { recursive: true, force: true })).resolves.toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      releaseGenerate?.()
      if (!disposeCompleted) {
        await ctx.fiber.dispose().catch(() => {})
        await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {})
      }
    }
  })

  it('isolates parseFailureBackoff per MemoryStore instance and skips finally lease release safely if store closes mid-flight', async () => {
    closeAllRuntimeDbs()
    const homeDir = await mkdtemp(join(tmpdir(), 'avenlo-backoff-home-'))
    const dirA = await mkdtemp(join(tmpdir(), 'avenlo-backoff-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'avenlo-backoff-b-'))
    dirs.push(homeDir, dirA, dirB)
    vi.stubEnv('DSH_HOME', homeDir)
    const ctx = new Context()
    const storeA = await MemoryStore.open(dirA)
    const storeB = await MemoryStore.open(dirB)
    try {
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      const loop = await mountAgentLoopTestHarness(ctx)
      const root = await loop.create(SessionId('shared-backoff-sess'), { provider: 'mock', model: 'stub' })
      const msgEvent = root.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '我平时写后端首选 TypeScript' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const observeMsg: NonNullable<Parameters<typeof consolidateCues>[0]['observe']> = async () => ({
        events: [msgEvent],
        [Symbol.dispose]() {},
      })

      await storeA.recordUserCue(root.session.id, msgEvent.seq, '我平时写后端首选 TypeScript')
      await storeB.recordUserCue(root.session.id, msgEvent.seq, '我平时写后端首选 TypeScript')

      const ephSpy = vi.spyOn(root, 'tryGenerateEphemeral')
        .mockResolvedValueOnce({ kind: 'text', text: 'not valid json' })
        .mockResolvedValueOnce({
          kind: 'text',
          text: JSON.stringify([
            { category: 'user_fact', text: '平时写后端首选 TypeScript', scope: 'global', seqs: [msgEvent.seq] },
          ]),
        })

      // 1. Put storeA into compaction parse-failure backoff for root.session.id
      const resA1 = await consolidateCues({
        ctx,
        store: storeA,
        sessionId: root.session.id,
        trigger: 'compaction',
        signal: new AbortController().signal,
        observe: observeMsg,
      })
      expect(resA1.skippedReason).toBe('parse-failed')

      const resA2 = await consolidateCues({
        ctx,
        store: storeA,
        sessionId: root.session.id,
        trigger: 'compaction',
        signal: new AbortController().signal,
        observe: observeMsg,
      })
      expect(resA2.skippedReason).toBe('parse-failed-backoff')

      // 2. storeB on the exact same sessionId must NOT inherit storeA's parseFailureBackoff
      const resB = await consolidateCues({
        ctx,
        store: storeB,
        sessionId: root.session.id,
        trigger: 'compaction',
        signal: new AbortController().signal,
        observe: observeMsg,
      })
      expect(resB.skippedReason).toBeUndefined()
      expect(resB.committed.map(c => c.text)).toEqual(['平时写后端首选 TypeScript'])
      expect(ephSpy).toHaveBeenCalledTimes(2)

      // 3. Even if storeA.close() executes mid-flight, finally must skip releaseConsolidationLease without reopening handles
      let releaseMidFlight!: () => void
      const canFinishMidFlight = new Promise<void>((resolve) => { releaseMidFlight = resolve })
      let enteredMidFlight!: () => void
      const hasEnteredMidFlight = new Promise<void>((resolve) => { enteredMidFlight = resolve })
      ephSpy.mockImplementationOnce(async () => {
        enteredMidFlight()
        await canFinishMidFlight
        return { kind: 'text', text: '[]' }
      })

      const inFlight = consolidateCues({
        ctx,
        store: storeA,
        sessionId: root.session.id,
        trigger: 'manual',
        signal: new AbortController().signal,
        observe: observeMsg,
      })
      await hasEnteredMidFlight
      storeA.close()
      storeB.close()
      const opensAfterClose = getRuntimeDbPoolStats().totalOpens
      releaseMidFlight()
      await expect(inFlight).resolves.toMatchObject({ committed: [], skippedReason: 'in-flight' })
      expect(getRuntimeDbPoolStats().openHandles).toBe(0)
      expect(getRuntimeDbPoolStats().totalOpens).toBe(opensAfterClose)
      await expect(rm(dirA, { recursive: true, force: true })).resolves.toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      storeA.close()
      storeB.close()
      await ctx.fiber.dispose().catch(() => {})
    }
  })
})
