import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from '../src/access.ts'
import { registerWorkspaceKnowledge } from '../src/mount.ts'
import { verifyAnswerCitationsRequest } from '../src/remote-helpers.ts'
import {
  DEFAULT_KB_EXCERPT_TTL_MS,
  KbTurnCoordinator,
  MAX_KB_COORDINATED_SESSIONS,
  MAX_KB_EXCERPT_CHARS,
  MAX_KB_EXCERPTS_PER_SESSION,
  MAX_KB_VERIFICATION_ANSWER_CHARS,
  normalizeKbCoordinationText,
} from '../src/turn-coordination.ts'
import { executeSingleTool, provideTestWorkspaceRegistry } from './fixtures.ts'

class NoopAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const SHA_DOC_A = 'a'.repeat(64)
const REV_DOC_A = 'rev_doc_a_001'
const DOC_PATH_A = '.avenlo/knowledge/architecture-manual.md'

const EN_KB_EXCERPT =
  'Section 4.2: In production deployments, the gateway rotates JWT signing keys every 24 hours and rejects tokens signed with deprecated RSA-1024 keys.'
const ZH_KB_EXCERPT =
  '第三章部署规范：生产环境中网关每24小时自动轮换一次JWT签名密钥，超时超过30秒且连续失败5次后自动触发熔断并降级为本地只读缓存。'
const LONG_READ_TAIL =
  'Appendix Z4 recovery clause: cold-standby ledger replicas replay WAL segments in strict monotonic epoch order before accepting write leases.'

function createStubKnowledgeAccess(workspaceRoot: string, opts?: { readonly emptySearch?: boolean }): WorkspaceKnowledgeAccess {
  const longReadContent = `${'Background filler clause describing standard bootstrap checkpoints. '.repeat(26)}\n${LONG_READ_TAIL}`
  const workspaceHash = '1'.repeat(24)
  const indexedFile = { path: DOC_PATH_A, format: 'text' as const, chunkCount: 2 }
  return {
    status: () => Promise.resolve({
      raglite: true,
      workspaceRoot,
      workspaceHash,
      attachedLibraryIds: [],
      defaultLibraryId: null,
      libraries: [],
      indexedFileCount: 1,
      indexedFiles: [indexedFile],
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-12-28T00:00:00.000Z',
    }),
    async * watchStatus(signal: AbortSignal) {
      signal.throwIfAborted()
      yield await this.status(signal)
    },
    sync: () => Promise.resolve({
      workspaceRoot,
      workspaceHash,
      indexedFileCount: 1,
      indexedFiles: [indexedFile],
      totalChunks: 2,
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      skippedLargeFiles: 0,
      errors: [],
      syncedAt: '2026-12-28T00:00:00.000Z',
    }),
    files: () => Promise.resolve({
      offset: 0,
      total: 1,
      undocumentedOversizedCount: 0,
      items: [{
        ...indexedFile,
        size: 1024,
        status: 'indexed',
        sha256: SHA_DOC_A,
        revisionId: REV_DOC_A,
      }],
    }),
    importOriginal: () => Promise.reject(new Error('This fixture does not import documents')),
    search: (query) => {
      if (opts?.emptySearch === true || query.includes('no-match-sentinel')) {
        return Promise.resolve({ workspaceRoot, autoSynced: false, hits: [], totalHits: 0 })
      }
      return Promise.resolve({
        workspaceRoot,
        autoSynced: false,
        totalHits: 1,
        hits: [{
          path: DOC_PATH_A,
          format: 'text',
          score: 0.96,
          snippet: EN_KB_EXCERPT,
          sha256: SHA_DOC_A,
          revisionId: REV_DOC_A,
          startLine: 10,
          endLine: 18,
        }],
      })
    },
    read: (path, slice) => {
      const content = slice?.startLine === 100
        ? longReadContent
        : `${EN_KB_EXCERPT}\n${ZH_KB_EXCERPT}`
      return Promise.resolve({
        path,
        format: 'text',
        stale: false,
        indexedSha256: SHA_DOC_A,
        currentSha256: SHA_DOC_A,
        revisionId: REV_DOC_A,
        ...(slice?.startLine === undefined ? {} : { startLine: slice.startLine }),
        ...(slice?.endLine === undefined ? {} : { endLine: slice.endLine }),
        content,
      })
    },
    currentRevisionIds: () => Promise.resolve(new Set([REV_DOC_A])),
  }
}

function executeKbTool(ctx: Context, agent: Agent, name: string, args: Record<string, unknown>) {
  return executeSingleTool(ctx, {
    name,
    arguments: args,
    agent,
    signal: AbortSignal.timeout(10_000),
    callId: ToolCallId(`${name}-${String(Math.random()).slice(2, 8)}`),
  })
}

describe('KbTurnCoordinator unit behavior', () => {
  it('tracks active-turn flag across recordKbRetrieval -> clearTurnActivity -> forgetSession', () => {
    let clock = 1_000_000
    const coordinator = new KbTurnCoordinator({ now: () => clock })
    const sid = 'sess-lifecycle'

    expect(coordinator.hasActiveKbTurnContext(sid)).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt(sid, EN_KB_EXCERPT)).toBe(false)

    coordinator.recordKbRetrieval(sid, [EN_KB_EXCERPT])
    expect(coordinator.hasActiveKbTurnContext(sid)).toBe(true)
    expect(coordinator.matchesRecentKbExcerpt(sid, EN_KB_EXCERPT)).toBe(true)

    // turn/end clears active-turn budget flag but retains post-turn anti-echo ring
    coordinator.clearTurnActivity(sid)
    expect(coordinator.hasActiveKbTurnContext(sid)).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt(sid, EN_KB_EXCERPT)).toBe(true)

    // agent/disposed or session/disposed purges everything
    coordinator.forgetSession(sid)
    expect(coordinator.hasActiveKbTurnContext(sid)).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt(sid, EN_KB_EXCERPT)).toBe(false)
    expect(coordinator.trackedSessionCount).toBe(0)

    // Also verifies clock reference doesn't retain stale entries when empty
    clock += 1_000
    expect(coordinator.hasActiveKbTurnContext(sid)).toBe(false)
  })

  it('detects verbatim and lightly paraphrased English & Chinese KB chunks while ignoring genuine user facts', () => {
    const coordinator = new KbTurnCoordinator()
    const sid = 'sess-anti-echo'
    coordinator.recordKbRetrieval(sid, [EN_KB_EXCERPT, ZH_KB_EXCERPT])

    // Verbatim English & wrapped verbatim English
    expect(coordinator.matchesRecentKbExcerpt(sid, EN_KB_EXCERPT)).toBe(true)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        'Remember from docs: the gateway rotates JWT signing keys every 24 hours and rejects tokens signed with deprecated RSA-1024 keys.',
      ),
    ).toBe(true)

    // Lightly paraphrased English (no 28-char exact substring)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        'Gateway rotates JWT signing keys every 24 hours in production and rejects deprecated RSA-1024 tokens.',
      ),
    ).toBe(true)

    // Verbatim Chinese & wrapped verbatim Chinese
    expect(coordinator.matchesRecentKbExcerpt(sid, ZH_KB_EXCERPT)).toBe(true)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        '文档约定：超时超过30秒且连续失败5次后自动触发熔断并降级为本地只读缓存。',
      ),
    ).toBe(true)

    // Lightly paraphrased Chinese (no 28-char exact substring)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        '生产环境网关每24小时轮换JWT签名密钥，超时30秒连续失败5次触发熔断降级本地只读缓存',
      ),
    ).toBe(true)

    // Unrelated English & Chinese user facts / preferences MUST NOT trigger anti-echo
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        'User prefers concise bullet-point answers and avoids meetings before 10 AM on Mondays.',
      ),
    ).toBe(false)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        '用户偏好在工作日晚上十点之后开启免打扰模式，平时主力开发语言是 TypeScript 和 Rust。',
      ),
    ).toBe(false)
    // Same domain word ("网关"/"gateway") but distinct personal fact MUST NOT false-positive
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        '用户最近在负责网关安全改造项目，希望回答架构评审问题时先给结论再展开细节。',
      ),
    ).toBe(false)
    expect(
      coordinator.matchesRecentKbExcerpt(
        sid,
        'The user maintains an internal gateway benchmark repo and prefers dark mode charts.',
      ),
    ).toBe(false)

    // Tiny snippets (< 24 normalized chars) never trigger
    expect(coordinator.matchesRecentKbExcerpt(sid, 'JWT signing keys 24h')).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt(sid, '默认超时30秒熔断')).toBe(false)
  })

  it('enforces strict cross-session isolation, 64-session LRU cap, 8-excerpt ring cap, 1200-char bound, and 15-min TTL', () => {
    let clock = 5_000_000
    const coordinator = new KbTurnCoordinator({ now: () => clock })

    // 1. Cross-session isolation
    coordinator.recordKbRetrieval('session-a', [EN_KB_EXCERPT])
    expect(coordinator.hasActiveKbTurnContext('session-a')).toBe(true)
    expect(coordinator.matchesRecentKbExcerpt('session-a', EN_KB_EXCERPT)).toBe(true)
    expect(coordinator.hasActiveKbTurnContext('session-b')).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt('session-b', EN_KB_EXCERPT)).toBe(false)

    // 2. Excerpt ring cap (max 8 per session) + tiny snippet skipping
    const tenExcerpts = [
      'Atlas telemetry pipeline compresses binary metric batches using zstd level four before archival upload.',
      'Boreal database coordinator rotates standby read replicas across three availability zones during midnight maintenance.',
      'Cobalt billing ledger enforces double-entry reconciliation snapshots every fifteen minutes against settlement queues.',
      'Delta image transcoder normalizes wide-gamut HDR frames into BT.709 color primaries for desktop preview tiles.',
      'Echo voice activity detector trims trailing silence frames longer than eight hundred milliseconds before transcription.',
      'Falcon scheduler assigns GPU inference workloads to low-temperature nodes with verified driver checksums.',
      'Granite compliance scanner redacts payment card numbers and tax identifiers before writing audit transcripts.',
      'Helios search indexer tokenizes mixed Mandarin and Latin product catalogs using bilingual stemmer rules.',
      'Indigo certificate manager renews mutual TLS leaf credentials seventy-two hours ahead of expiration windows.',
      'Juniper backup daemon verifies SHA-256 manifest signatures after streaming encrypted incremental tarballs.',
    ]
    coordinator.recordKbRetrieval('session-ring', ['tiny snippet', '   ', ...tenExcerpts])
    expect(MAX_KB_EXCERPTS_PER_SESSION).toBe(8)
    expect(coordinator.matchesRecentKbExcerpt('session-ring', tenExcerpts[0] ?? '')).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt('session-ring', tenExcerpts[1] ?? '')).toBe(false)
    expect(coordinator.matchesRecentKbExcerpt('session-ring', tenExcerpts[2] ?? '')).toBe(true)
    expect(coordinator.matchesRecentKbExcerpt('session-ring', tenExcerpts[9] ?? '')).toBe(true)

    // 3. Normalized excerpt length <= 1,200 chars & UTF-16 surrogate safe
    const prefix = 'Prefix marker '.repeat(90) // > 1200 chars
    const tailMarker = 'Unique unreachable tail clause epsilon_99887766554433221100.'
    expect(normalizeKbCoordinationText(`${prefix}${tailMarker}`, MAX_KB_EXCERPT_CHARS).length).toBeLessThanOrEqual(
      MAX_KB_EXCERPT_CHARS,
    )
    coordinator.recordKbRetrieval('session-bound', [`${prefix}${tailMarker}`])
    expect(coordinator.matchesRecentKbExcerpt('session-bound', tailMarker)).toBe(false)

    // 4. LRU cap of 64 sessions
    const lruCoordinator = new KbTurnCoordinator({ now: () => clock })
    expect(MAX_KB_COORDINATED_SESSIONS).toBe(64)
    for (let i = 1; i <= 64; i += 1) {
      lruCoordinator.recordKbRetrieval(`lru-${String(i)}`, [
        `Session ${String(i)} archived protocol specification for cluster shard routing and failover.`,
      ])
    }
    expect(lruCoordinator.trackedSessionCount).toBe(64)
    // Touch lru-1 so lru-2 becomes the LRU eviction candidate
    lruCoordinator.recordKbRetrieval('lru-1', [
      'Session 1 refreshed protocol specification for cluster shard routing and failover.',
    ])
    lruCoordinator.recordKbRetrieval('lru-65', [
      'Session 65 brand new protocol specification for cluster shard routing and failover.',
    ])
    expect(lruCoordinator.trackedSessionCount).toBe(64)
    expect(lruCoordinator.hasActiveKbTurnContext('lru-1')).toBe(true)
    expect(lruCoordinator.hasActiveKbTurnContext('lru-2')).toBe(false)
    expect(lruCoordinator.hasActiveKbTurnContext('lru-65')).toBe(true)

    // 5. 15-minute TTL expiry
    expect(DEFAULT_KB_EXCERPT_TTL_MS).toBe(15 * 60 * 1_000)
    coordinator.clearTurnActivity('session-a')
    clock += DEFAULT_KB_EXCERPT_TTL_MS - 1
    expect(coordinator.matchesRecentKbExcerpt('session-a', EN_KB_EXCERPT)).toBe(true)
    clock += 2
    expect(coordinator.matchesRecentKbExcerpt('session-a', EN_KB_EXCERPT)).toBe(false)
    expect(coordinator.hasActiveKbTurnContext('session-ring')).toBe(false)
  })
})

describe('registerWorkspaceKnowledge coordination wiring', () => {
  it('exposes ctx.avenloKnowledge, hooks search/read tools, clears on turn/end & disposal, and isolates sessions', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-coord-')))
    const wsA = join(base, 'ws-a')
    await mkdir(wsA, { recursive: true })

    const ctx = new Context()
    const lifetime = new AbortController()
    onTestFinished(async () => {
      lifetime.abort()
      await ctx.fiber.dispose()
      await rm(base, { recursive: true, force: true })
    })

    const sessionA = SessionId('kb-coord-session-a')
    const sessionB = SessionId('kb-coord-session-b')

    provideTestWorkspaceRegistry(ctx, [{
      id: 'ws-a',
      path: wsA,
      title: 'Workspace A',
      sessionIds: [sessionA, sessionB],
    }])
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    const stubAccess = createStubKnowledgeAccess(wsA)
    const manager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => stubAccess,
      forGlobal: () => stubAccess,
    }
    await registerWorkspaceKnowledge(ctx, manager, lifetime.signal, 'raglite')

    // Read-only coordination service is provided on ctx.avenloKnowledge without disturbing avenloKnowledgeUi
    const kbService = ctx.get('avenloKnowledge')
    expect(kbService).toBeDefined()
    expect(typeof kbService?.hasActiveKbTurnContext).toBe('function')
    expect(typeof kbService?.matchesRecentKbExcerpt).toBe('function')
    expect(ctx.get('avenloKnowledgeUi')).toBeDefined()

    const agentA = await loop.create(sessionA, { provider: 'mock', model: 'mock' }, { cwd: wsA })
    const agentB = await loop.create(sessionB, { provider: 'mock', model: 'mock' }, { cwd: wsA })

    // Zero-hit search must NOT set active KB turn context
    await executeKbTool(ctx, agentA, 'avenlo_kb_search', { query: 'no-match-sentinel' })
    expect(kbService?.hasActiveKbTurnContext(sessionA)).toBe(false)

    // Verified avenlo_kb_search activates turn context & populates anti-echo ring ONLY for sessionA
    await executeKbTool(ctx, agentA, 'avenlo_kb_search', { query: 'JWT signing keys rotation' })
    expect(kbService?.hasActiveKbTurnContext(sessionA)).toBe(true)
    expect(kbService?.matchesRecentKbExcerpt(sessionA, EN_KB_EXCERPT)).toBe(true)
    expect(kbService?.matchesRecentKbExcerpt(sessionA, ZH_KB_EXCERPT)).toBe(true)
    expect(kbService?.hasActiveKbTurnContext(sessionB)).toBe(false)
    expect(kbService?.matchesRecentKbExcerpt(sessionB, EN_KB_EXCERPT)).toBe(false)

    // Real session turn/end clears active-turn flag while retaining post-turn anti-echo ring
    agentA.session.append('turn/start', { turn: 1 })
    agentA.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(kbService?.hasActiveKbTurnContext(sessionA)).toBe(false)
    expect(kbService?.matchesRecentKbExcerpt(sessionA, EN_KB_EXCERPT)).toBe(true)

    // Calling avenlo_kb_read reactivates turn context and indexes slices across long returned pages
    await executeKbTool(ctx, agentA, 'avenlo_kb_read', {
      path: DOC_PATH_A,
      expected_sha256: SHA_DOC_A,
      expected_revision_id: REV_DOC_A,
      start_line: 100,
      end_line: 180,
    })
    expect(kbService?.hasActiveKbTurnContext(sessionA)).toBe(true)
    expect(kbService?.matchesRecentKbExcerpt(sessionA, LONG_READ_TAIL)).toBe(true)

    // agent/disposed clears all state for sessionA immediately
    ctx.emit('agent/disposed', { agent: agentA })
    expect(kbService?.hasActiveKbTurnContext(sessionA)).toBe(false)
    expect(kbService?.matchesRecentKbExcerpt(sessionA, LONG_READ_TAIL)).toBe(false)

    // session/disposed also clears state cleanly for sessionB
    await executeKbTool(ctx, agentB, 'avenlo_kb_search', { query: 'JWT signing keys rotation' })
    expect(kbService?.hasActiveKbTurnContext(sessionB)).toBe(true)
    expect(kbService?.matchesRecentKbExcerpt(sessionB, EN_KB_EXCERPT)).toBe(true)
    ctx.emit('session/disposed', agentB.session)
    expect(kbService?.hasActiveKbTurnContext(sessionB)).toBe(false)
    expect(kbService?.matchesRecentKbExcerpt(sessionB, EN_KB_EXCERPT)).toBe(false)
  })

  it('verifies settled assistant answers against per-turn raw KB excerpts with TTL isolation and no tool-table churn', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-verify-')))
    const ws = join(base, 'ws-verify')
    await mkdir(ws, { recursive: true })

    const ctx = new Context()
    const lifetime = new AbortController()
    onTestFinished(async () => {
      lifetime.abort()
      await ctx.fiber.dispose()
      await rm(base, { recursive: true, force: true })
    })

    const sid = SessionId('kb-verify-session-1')
    provideTestWorkspaceRegistry(ctx, [{
      id: 'ws-verify',
      path: ws,
      title: 'Workspace Verify',
      sessionIds: [sid],
    }])
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    const stubAccess = createStubKnowledgeAccess(ws)
    const manager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => stubAccess,
      forGlobal: () => stubAccess,
    }
    await registerWorkspaceKnowledge(ctx, manager, lifetime.signal, 'raglite')

    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' }, { cwd: ws })
    const toolNamesBefore = agent.ctx.tools.getAll(agent).map(tool => tool.name).sort()

    // Direct unit check: short raw excerpt (< 24 chars) still retained for citation verification & TTL-isolated
    let clock = 10_000
    const unitCoord = new KbTurnCoordinator({ now: () => clock })
    unitCoord.beginTurn('u-1', 1)
    unitCoord.recordKbRetrieval('u-1', ['SLA target is 99.9%.'])
    unitCoord.recordAssistantText('u-1', 1, 'SLA target is 99.9%.')
    unitCoord.clearTurnActivity('u-1', 1, { settled: true })
    expect(unitCoord.getRecordedAnswerCheck('u-1', 1)).toEqual({
      verified: true,
      matchedTokens: ['99.9%'],
      unsupportedTokens: [],
    })
    unitCoord.beginTurn('u-1', 2)
    unitCoord.clearTurnActivity('u-1', 2, { settled: true })
    expect(unitCoord.verifyAnswerCitations('u-1', 'SLA target is 99.9%.', 2)).toBeNull()
    clock += DEFAULT_KB_EXCERPT_TTL_MS + 1
    expect(unitCoord.verifyAnswerCitations('u-1', 'SLA target is 99.9%.', 1)).toBeNull()

    // Truncation and stale step-1 assistantText regressions
    unitCoord.beginTurn('u-trunc', 1)
    unitCoord.recordKbRetrieval('u-trunc', ['SLA target is 99.9%.'])
    const validPrefix = `${'a'.repeat(MAX_KB_VERIFICATION_ANSWER_CHARS - 19)} SLA target is 99.9%.`
    const trimmedPrefix = validPrefix.slice(0, MAX_KB_VERIFICATION_ANSWER_CHARS)
    expect(unitCoord.verifyAnswerCitations('u-trunc', trimmedPrefix, 1)?.truncated).toBeUndefined()
    const overLimit = `${trimmedPrefix} and penalty is 500%.`
    expect(unitCoord.verifyAnswerCitations('u-trunc', overLimit, 1)).toMatchObject({
      verified: false,
      truncated: true,
    })

    unitCoord.beginTurn('u-trunc-settle', 1)
    unitCoord.recordKbRetrieval('u-trunc-settle', ['SLA target is 99.9%.'])
    unitCoord.recordAssistantText('u-trunc-settle', 1, 'a'.repeat(MAX_KB_VERIFICATION_ANSWER_CHARS + 10))
    unitCoord.clearTurnActivity('u-trunc-settle', 1, { settled: true })
    expect(unitCoord.getRecordedAnswerCheck('u-trunc-settle', 1)).toMatchObject({
      verified: false,
      truncated: true,
    })

    unitCoord.beginTurn('u-step', 1)
    unitCoord.recordKbRetrieval('u-step', ['Step 1 timeout is 10s.'])
    unitCoord.recordAssistantText('u-step', 1, 'Transitional step 1 narration mentioning 10s.')
    unitCoord.recordKbRetrieval('u-step', ['Step 2 timeout is 30s.'])
    unitCoord.clearTurnActivity('u-step', 1, { settled: true })
    expect(unitCoord.getRecordedAnswerCheck('u-step', 1)).toBeNull()

    // Wired session lifecycle check: turn/start -> avenlo_kb_search -> assistant/message -> turn/end (completed)
    agent.session.append('turn/start', { turn: 1 })
    await executeKbTool(ctx, agent, 'avenlo_kb_search', { query: 'JWT signing keys rotation' })
    agent.session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        source: { provider: 'mock', model: 'mock' },
        content: [{ type: 'text', text: 'The gateway rotates JWT signing keys every 24 hours and allows 99 days.' }],
      }),
    }, { surfaceOp: 'append' })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const makeKbInvocation = (principal: Principal): RemoteInvocation => {
      const sig = new AbortController().signal
      return {
        request: { namespace: 'avenloKnowledge', method: 'verifyAnswerCitations', args: {} },
        service: 'avenloKnowledgeUi',
        peer: { id: `kb-coord-${principal.kind}` as PeerId, ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      }
    }
    const ownerRemote = ctx.extend({ invocation: makeKbInvocation({ kind: 'owner' }) }).avenloKnowledgeUi
    const guestRemote = ctx.extend({ invocation: makeKbInvocation({ kind: 'test-knowledge-guest' }) }).avenloKnowledgeUi

    await expect(guestRemote.verifyAnswerCitations(sid, '24 hours', 1, AbortSignal.timeout(5_000)))
      .rejects.toThrow(/拥有者/)

    const verifiedCheck = await ownerRemote.verifyAnswerCitations(
      sid,
      'In production deployments, the gateway rotates JWT signing keys every 24 hours.',
      1,
      AbortSignal.timeout(5_000),
    )
    expect(verifiedCheck?.verified).toBe(true)
    expect(verifiedCheck?.unsupportedTokens).toEqual([])
    expect(verifiedCheck?.matchedTokens).toContain('24')

    const badCheck = await ownerRemote.verifyAnswerCitations(
      sid,
      'The gateway rotates JWT signing keys every 24 hours and allows 99 days.',
      1,
      AbortSignal.timeout(5_000),
    )
    expect(badCheck?.verified).toBe(false)
    expect(badCheck?.unsupportedTokens).toContain('99')

    // HTTP route handler enforces validation, auth, and body cap
    const badJsonResp = await verifyAnswerCitationsRequest(
      { ctx, manager, lifetime: lifetime.signal },
      new Request('http://localhost/api/avenlo/knowledge/verify-citations', { method: 'POST', body: '{bad' }),
    )
    expect(badJsonResp.status).toBe(400)

    const forbiddenResp = await verifyAnswerCitationsRequest(
      { ctx, manager, lifetime: lifetime.signal },
      new Request('http://localhost/api/avenlo/knowledge/verify-citations', {
        method: 'POST',
        body: JSON.stringify({ sessionId: 'unknown-session', answerText: '42%' }),
      }),
    )
    expect(forbiddenResp.status).toBe(403)

    const overLimitAnswerResp = await verifyAnswerCitationsRequest(
      { ctx, manager, lifetime: lifetime.signal },
      new Request('http://localhost/api/avenlo/knowledge/verify-citations', {
        method: 'POST',
        body: JSON.stringify({ sessionId: sid, answerText: 'x'.repeat(MAX_KB_VERIFICATION_ANSWER_CHARS + 1) }),
      }),
    )
    expect(overLimitAnswerResp.status).toBe(400)

    const oversizedResp = await verifyAnswerCitationsRequest(
      { ctx, manager, lifetime: lifetime.signal },
      new Request('http://localhost/api/avenlo/knowledge/verify-citations', {
        method: 'POST',
        body: JSON.stringify({ sessionId: sid, answerText: 'x'.repeat(260 * 1024) }),
      }),
    )
    expect(oversizedResp.status).toBe(413)

    const toolNamesAfter = agent.ctx.tools.getAll(agent).map(tool => tool.name).sort()
    expect(toolNamesAfter).toEqual(toolNamesBefore)
  })
})
