import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it } from 'vitest'
import { memoryId } from '../src/durable.ts'
import {
  applyRetrievalFeedback,
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  CausalOutcomeTracker,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  DEFAULT_MEMO_HARNESS_KNOBS,
  defaultMemoHarnessState,
  evaluateTurnCausalOutcome,
  isVerificationToolCall,
  MAX_CAUSAL_EVALUATED_TURNS,
  parseMemoHarnessState,
  UTILITY_MIN_SCORE,
} from '../src/retrieval-harness.ts'
import { closeRuntimeDb, MemoryRuntimeDb } from '../src/runtime-db.ts'
import {
  CAUSAL_REGRESSION_DELTA,
  CAUSAL_VERIFIED_PASS_DELTA,
  MemoryUsageTracker,
  UTILITY_MAX_SCORE,
} from '../src/store-usage.ts'
import type { MemoryId } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function makeRuntimeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

const mid = (raw: string): MemoryId => memoryId(raw)

function makeToolCallEvent(params: {
  readonly seq: number
  readonly turn: number
  readonly step?: number
  readonly callId: string
  readonly name: string
  readonly arguments: string
}): SessionEvent<'tool/call'> {
  return {
    type: 'tool/call',
    seq: SessionSeq(params.seq),
    time: 1_700_000_000_000 + params.seq,
    data: {
      turn: params.turn,
      step: params.step ?? 1,
      callId: ToolCallId(params.callId),
      name: params.name,
      arguments: params.arguments,
    },
  }
}

function makeToolResultEvent(params: {
  readonly seq: number
  readonly turn: number
  readonly step?: number
  readonly callId: string
  readonly isError?: boolean
  readonly error?: { name: string; code: string; reason?: string }
}): SessionEvent<'tool/result'> {
  const callId = ToolCallId(params.callId)
  return {
    type: 'tool/result',
    seq: SessionSeq(params.seq),
    time: 1_700_000_000_000 + params.seq,
    surfaceOp: 'append',
    data: {
      turn: params.turn,
      step: params.step ?? 1,
      message: {
        id: `msg-${params.callId}-${String(params.seq)}` as SessionEvent<'tool/result'>['data']['message']['id'],
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text: params.isError ? 'failed' : 'ok' }],
        ...(params.isError === undefined ? {} : { isError: params.isError }),
      },
      ...(params.error === undefined ? {} : { error: params.error }),
    },
  }
}

describe('R3 Causal Outcome Attribution Engine & Utility Protection', () => {
  it('classifies verification tools/commands strictly without false-matching ordinary file, search, or memory tools', () => {
    // Dedicated verification tools
    expect(isVerificationToolCall('test_runner', '{}')).toBe(true)
    expect(isVerificationToolCall('run_checks', '{"commands":[{"command":"git status"}]}')).toBe(true)
    expect(isVerificationToolCall('typecheck', '{}')).toBe(true)
    expect(isVerificationToolCall('vitest', '{}')).toBe(true)
    expect(isVerificationToolCall('oxlint', '{}')).toBe(true)

    // Shell/exec tools running verification/test/build/lint/typecheck commands
    expect(isVerificationToolCall('bash', '{"command":"pnpm exec vitest run packages/avenlo/memory/tests/"}')).toBe(true)
    expect(isVerificationToolCall('pwsh', '{"CommandLine":"pnpm run typecheck"}')).toBe(true)
    expect(isVerificationToolCall('run_command', '{"command":"pnpm run lint"}')).toBe(true)
    expect(isVerificationToolCall('shell', '{"cmd":"cargo test --workspace"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"cargo check && cargo clippy"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"pytest -q tests/"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"go test ./..."}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"npx tsc --noEmit"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"eslint src/"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"jest --runInBand"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"npm test"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"pnpm test"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"pnpm exec tsx scripts/verify-export-jsdoc.ts"}')).toBe(true)
    expect(isVerificationToolCall('bash', '{"command":"pnpm exec tsx scripts/eval-memory-sota.ts"}')).toBe(true)

    // Memory self-tools NEVER count as verification
    expect(isVerificationToolCall('avenlo_memory_search', '{"query":"vitest typecheck"}')).toBe(false)
    expect(isVerificationToolCall('avenlo_memory_remember', '{"text":"pnpm test"}')).toBe(false)
    expect(isVerificationToolCall('avenlo_recent_note', '{"text":"cargo test"}')).toBe(false)

    // Ordinary file/search/edit/web tools MUST return false even if args mention test/verify paths
    expect(isVerificationToolCall('read_file', '{"path":"vitest.config.ts"}')).toBe(false)
    expect(isVerificationToolCall('read_file', '{"path":"scripts/verify-export-jsdoc.ts"}')).toBe(false)
    expect(isVerificationToolCall('grep', '{"pattern":"typecheck"}')).toBe(false)
    expect(isVerificationToolCall('glob', '{"pattern":"**/*.spec.ts"}')).toBe(false)
    expect(isVerificationToolCall('edit_file', '{"path":"packages/avenlo/memory/src/store.ts"}')).toBe(false)
    expect(isVerificationToolCall('write_file', '{"path":"tests/vitest.spec.ts"}')).toBe(false)
    expect(isVerificationToolCall('web_fetch', '{"url":"https://vitest.dev"}')).toBe(false)

    // Non-verification shell commands return false
    expect(isVerificationToolCall('bash', '{"command":"ls -la"}')).toBe(false)
    expect(isVerificationToolCall('pwsh', '{"command":"git status --short"}')).toBe(false)
    expect(isVerificationToolCall('bash', '{"command":"cat vitest.config.ts"}')).toBe(false)
  })

  it('calibrates MemoHarness knobs for causal_verified_pass and causal_regression while preserving 0-count snapshot compat', () => {
    const clean = defaultMemoHarnessState('2026-12-10T00:00:00.000Z')
    expect(clean.stats).toEqual({ helpful: 0, misses: 0, noise: 0, corrections: 0 })
    expect('causalVerifiedPasses' in clean.stats).toBe(false)
    expect('causalRegressions' in clean.stats).toBe(false)

    const reparsedEmpty = parseMemoHarnessState(JSON.stringify(clean))
    expect(reparsedEmpty.stats).toEqual({ helpful: 0, misses: 0, noise: 0, corrections: 0 })

    // Regression raises lexicalNoiseRatio (+0.035) and pprMinScore (+0.005), tightens recommendedLimit at noise >= helpful + 2
    let state = applyRetrievalFeedback(clean, {
      kind: 'causal_regression',
      domain: 'project',
      at: '2026-12-10T00:01:00.000Z',
    })
    expect(state.stats.noise).toBe(1)
    expect(state.stats.causalRegressions).toBe(1)
    expect(state.stats.causalVerifiedPasses).toBeUndefined()
    expect(state.knobs.lexicalNoiseRatio).toBe(0.335)
    expect(state.knobs.pprMinScore).toBe(0.035)
    expect(state.knobs.recommendedLimit).toBe(5)

    state = applyRetrievalFeedback(state, {
      kind: 'causal_regression',
      domain: 'project',
      at: '2026-12-10T00:02:00.000Z',
    })
    expect(state.stats.noise).toBe(2)
    expect(state.stats.causalRegressions).toBe(2)
    expect(state.knobs.recommendedLimit).toBe(4)
    expect(state.domainStats?.project?.causalRegressions).toBe(2)

    // Verified pass increments helpful & causalVerifiedPasses, nudges lexicalNoiseRatio toward default by 0.015 and pprMinScore by 0.002
    const afterPass = applyRetrievalFeedback(state, {
      kind: 'causal_verified_pass',
      domain: 'project',
      at: '2026-12-10T00:03:00.000Z',
    })
    expect(afterPass.stats.helpful).toBe(1)
    expect(afterPass.stats.causalVerifiedPasses).toBe(1)
    expect(afterPass.stats.causalRegressions).toBe(2)
    expect(afterPass.knobs.lexicalNoiseRatio).toBe(0.355) // 0.37 - 0.015
    expect(afterPass.knobs.pprMinScore).toBe(0.038) // 0.04 - 0.002

    // Bounds hold even under extreme repetition
    let extreme = clean
    for (let i = 0; i < 30; i += 1) {
      extreme = applyRetrievalFeedback(extreme, { kind: 'causal_regression' })
    }
    expect(extreme.knobs.lexicalNoiseRatio).toBeLessThanOrEqual(0.48)
    expect(extreme.knobs.pprMinScore).toBeLessThanOrEqual(0.06)
    expect(extreme.knobs.recommendedLimit).toBe(3)

    let recovered = extreme
    for (let i = 0; i < 40; i += 1) {
      recovered = applyRetrievalFeedback(recovered, { kind: 'causal_verified_pass' })
    }
    expect(recovered.knobs.lexicalNoiseRatio).toBe(DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio)
    expect(recovered.knobs.pprMinScore).toBe(DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore)
    expect(recovered.knobs.recommendedLimit).toBe(5)

    // Round-trip serialization preserves causal counters
    expect(parseMemoHarnessState(JSON.stringify(afterPass))).toEqual(afterPass)
  })

  it('evaluates causal_verified_pass, causal_regression, verification streaks, fallback_surface, and noop deterministically', () => {
    const id1 = mid('mem-1')
    const id2 = mid('mem-2')
    const idPinned = mid('mem-pinned')
    const pinnedSet = new Set<MemoryId>([idPinned])

    // 1. Clean completed turn with verification tool pass + non-pinned adoption -> causal_verified_pass
    const passDecision = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 1,
      reasonKind: 'completed',
      injectedIds: [id1, id2, idPinned],
      pinnedIds: pinnedSet,
      adoptedIds: [id1, idPinned],
      unadoptedIds: [id2],
      toolCalls: [
        {
          callId: 'c1',
          name: 'avenlo_memory_search',
          arguments: '{}',
          isVerification: false,
          settled: true,
          isError: false,
        },
        {
          callId: 'c2',
          name: 'bash',
          arguments: '{"command":"pnpm exec vitest run"}',
          isVerification: true,
          settled: true,
          isError: false,
        },
      ],
      failedVerificationStreakBefore: 2,
    })
    expect(passDecision).toEqual({
      kind: 'causal_verified_pass',
      positiveIds: [id1],
      unadoptedIds: [id2],
      nextFailedVerificationStreak: 0,
    })

    // 2. Turn with ONLY memory self-tools does NOT trigger causal_verified_pass -> fallback_surface
    const memoryOnlyDecision = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 2,
      reasonKind: 'completed',
      injectedIds: [id1],
      pinnedIds: pinnedSet,
      adoptedIds: [id1],
      unadoptedIds: [],
      toolCalls: [
        {
          callId: 'c-mem',
          name: 'avenlo_memory_search',
          arguments: '{"query":"test"}',
          isVerification: false,
          settled: true,
          isError: false,
        },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(memoryOnlyDecision).toEqual({
      kind: 'fallback_surface',
      helpfulIds: [id1],
      unadoptedIds: [],
      nextFailedVerificationStreak: 0,
    })

    // 3. Repeated tool errors (>= 2) in one turn -> immediate causal_regression excluding pinned
    const multiErrorDecision = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 3,
      reasonKind: 'completed',
      injectedIds: [id1, id2, idPinned],
      pinnedIds: pinnedSet,
      adoptedIds: [],
      unadoptedIds: [id1, id2, idPinned],
      toolCalls: [
        { callId: 'e1', name: 'edit_file', arguments: '{}', isVerification: false, settled: true, isError: true },
        { callId: 'e2', name: 'read_file', arguments: '{}', isVerification: false, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(multiErrorDecision).toEqual({
      kind: 'causal_regression',
      penalizedIds: [id1, id2],
      nextFailedVerificationStreak: 1,
    })

    // 4. Single non-verification tool error (read_file) does NOT increment verification streak
    const singleLookupMiss = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 4,
      reasonKind: 'completed',
      injectedIds: [id1],
      pinnedIds: pinnedSet,
      adoptedIds: [],
      unadoptedIds: [id1],
      toolCalls: [
        { callId: 'r1', name: 'read_file', arguments: '{}', isVerification: false, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(singleLookupMiss).toEqual({
      kind: 'fallback_surface',
      helpfulIds: [],
      unadoptedIds: [id1],
      nextFailedVerificationStreak: 0,
    })

    // 5. Failed verification streak: Turn A (1 fail -> streak 1), Turn B (1 fail -> regression, streak 2)
    const firstVerifyFail = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 5,
      reasonKind: 'completed',
      injectedIds: [id1],
      pinnedIds: pinnedSet,
      adoptedIds: [id1],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'v1', name: 'bash', arguments: '{"command":"pnpm test"}', isVerification: true, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(firstVerifyFail).toEqual({
      kind: 'fallback_surface',
      helpfulIds: [],
      unadoptedIds: [],
      nextFailedVerificationStreak: 1,
    })

    const secondVerifyFail = evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 6,
      reasonKind: 'error',
      injectedIds: [id1, id2],
      pinnedIds: pinnedSet,
      adoptedIds: [id2],
      unadoptedIds: [id1],
      toolCalls: [
        { callId: 'v2', name: 'bash', arguments: '{"command":"pnpm test"}', isVerification: true, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: firstVerifyFail.nextFailedVerificationStreak,
    })
    expect(secondVerifyFail).toEqual({
      kind: 'causal_regression',
      penalizedIds: [id2],
      nextFailedVerificationStreak: 2,
    })

    // 6. Error turn with streak=1 and 1 non-verification error -> causal_regression; without streak -> noop
    expect(evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 7,
      reasonKind: 'error',
      injectedIds: [id1],
      pinnedIds: pinnedSet,
      adoptedIds: [],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'e3', name: 'edit_file', arguments: '{}', isVerification: false, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 1,
    })).toEqual({
      kind: 'causal_regression',
      penalizedIds: [id1],
      nextFailedVerificationStreak: 0,
    })

    expect(evaluateTurnCausalOutcome({
      sessionId: 's1',
      turn: 8,
      reasonKind: 'error',
      injectedIds: [id1],
      pinnedIds: pinnedSet,
      adoptedIds: [],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'e4', name: 'edit_file', arguments: '{}', isVerification: false, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })).toEqual({
      kind: 'noop',
      nextFailedVerificationStreak: 0,
    })
  })

  it('tracks official SessionEvents, enforces per-turn idempotency, avoids run_code/PTC double-counting, and bounds LRU state', () => {
    const tracker = new CausalOutcomeTracker()
    const sid = 'sess-r3-events'
    const idA = mid('rec-a')
    const idB = mid('rec-b')
    const pinned = new Set<MemoryId>()

    // Turn 1: single failed verification via official SessionEvents -> streak becomes 1
    tracker.observeSessionEvent(sid, { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } })
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 2,
      turn: 1,
      callId: 't1-c1',
      name: 'bash',
      arguments: '{"command":"pnpm run typecheck"}',
    }))
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 3,
      turn: 1,
      callId: 't1-c1',
      isError: true,
    }))
    const t1 = tracker.evaluateTurn({
      sessionId: sid,
      turn: 1,
      reasonKind: 'completed',
      injectedIds: [idA],
      pinnedIds: pinned,
      adoptedIds: [idA],
      unadoptedIds: [],
    })
    expect(t1.kind).toBe('fallback_surface')
    expect(tracker.getFailedVerificationStreak(sid)).toBe(1)
    expect(tracker.hasEvaluatedTurn(sid, 1)).toBe(true)

    // Replaying turn/end for (sid, 1) MUST be idempotent noop without mutating streak
    const t1Replay = tracker.evaluateTurn({
      sessionId: sid,
      turn: 1,
      reasonKind: 'completed',
      injectedIds: [idA],
      pinnedIds: pinned,
      adoptedIds: [idA],
      unadoptedIds: [],
    })
    expect(t1Replay).toEqual({ kind: 'noop', nextFailedVerificationStreak: 1 })

    // Turn 2: PTC sub-dispatch error inside run_code does NOT double count as 2 errors -> streak 2 triggers regression
    tracker.observeSessionEvent(sid, { type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 2 } })
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 5,
      turn: 2,
      callId: 'ptc-parent',
      name: 'run_code',
      arguments: '{"code":"await tools.bash(...)"}',
    }))
    tracker.observeSessionEvent(sid, {
      type: 'tool/ptc-dispatch-start',
      seq: SessionSeq(6),
      time: 6,
      data: {
        rootCallId: ToolCallId('ptc-parent'),
        parentCallId: ToolCallId('ptc-parent'),
        subCallId: ToolCallId('ptc-parent:ptc:1'),
        name: 'bash',
        arguments: { command: 'pnpm exec oxlint -c .oxlintrc.json' },
      },
    })
    tracker.observeSessionEvent(sid, {
      type: 'tool/ptc-dispatch',
      seq: SessionSeq(7),
      time: 7,
      data: {
        rootCallId: ToolCallId('ptc-parent'),
        parentCallId: ToolCallId('ptc-parent'),
        subCallId: ToolCallId('ptc-parent:ptc:1'),
        name: 'bash',
        arguments: { command: 'pnpm exec oxlint -c .oxlintrc.json' },
        isError: true,
        content: [{ type: 'text', text: 'lint failed' }],
      },
    })
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 8,
      turn: 2,
      callId: 'ptc-parent',
      isError: true,
    }))
    expect(tracker.getToolCalls(sid, 2)).toHaveLength(1)
    expect(tracker.getToolCalls(sid, 2)[0]?.isVerification).toBe(true)

    const t2 = tracker.evaluateTurn({
      sessionId: sid,
      turn: 2,
      reasonKind: 'error',
      injectedIds: [idA, idB],
      pinnedIds: pinned,
      adoptedIds: [],
      unadoptedIds: [idA, idB],
    })
    expect(t2).toEqual({
      kind: 'causal_regression',
      penalizedIds: [idA, idB],
      nextFailedVerificationStreak: 2,
    })

    // Turn 3: clean verified pass resets streak to 0
    tracker.observeSessionEvent(sid, { type: 'turn/start', seq: SessionSeq(9), time: 9, data: { turn: 3 } })
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 10,
      turn: 3,
      callId: 't3-c1',
      name: 'bash',
      arguments: '{"command":"pnpm exec vitest run"}',
    }))
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 11,
      turn: 3,
      callId: 't3-c1',
      isError: false,
    }))
    const t3 = tracker.evaluateTurn({
      sessionId: sid,
      turn: 3,
      reasonKind: 'completed',
      injectedIds: [idB],
      pinnedIds: pinned,
      adoptedIds: [idB],
      unadoptedIds: [],
    })
    expect(t3).toEqual({
      kind: 'causal_verified_pass',
      positiveIds: [idB],
      unadoptedIds: [],
      nextFailedVerificationStreak: 0,
    })
    expect(tracker.getFailedVerificationStreak(sid)).toBe(0)

    // Bounded LRU idempotency cap (1024)
    const lruTracker = new CausalOutcomeTracker()
    for (let turn = 1; turn <= MAX_CAUSAL_EVALUATED_TURNS + 5; turn += 1) {
      lruTracker.evaluateTurn({
        sessionId: 'lru-sess',
        turn,
        reasonKind: 'completed',
        injectedIds: [],
        pinnedIds: pinned,
        adoptedIds: [],
        unadoptedIds: [],
      })
    }
    expect(lruTracker.hasEvaluatedTurn('lru-sess', 1)).toBe(false)
    expect(lruTracker.hasEvaluatedTurn('lru-sess', MAX_CAUSAL_EVALUATED_TURNS + 5)).toBe(true)

    // clearSession isolates by exact sessionId (does not evict prefix-sharing sessionIds)
    tracker.evaluateTurn({
      sessionId: `${sid}:child`,
      turn: 1,
      reasonKind: 'completed',
      injectedIds: [],
      pinnedIds: pinned,
      adoptedIds: [],
      unadoptedIds: [],
    })
    tracker.clearSession(sid)
    expect(tracker.hasEvaluatedTurn(sid, 3)).toBe(false)
    expect(tracker.hasEvaluatedTurn(`${sid}:child`, 1)).toBe(true)
  })

  it('reconciles out-of-order tool/result arriving before tool/call while ignoring memory self-tools', () => {
    const tracker = new CausalOutcomeTracker()
    const sid = 'sess-r3-out-of-order'
    const idA = mid('rec-ooo-a')
    const pinned = new Set<MemoryId>()

    // Turn 1: failing verification tool/result arrives BEFORE tool/call
    tracker.observeSessionEvent(sid, { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } })
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 2,
      turn: 1,
      callId: 'ooo-fail-1',
      isError: true,
    }))
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 3,
      turn: 1,
      callId: 'ooo-fail-1',
      name: 'bash',
      arguments: '{"command":"pnpm exec vitest run"}',
    }))
    // Out-of-order result for a memory self-tool must NOT leak into toolCalls
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 4,
      turn: 1,
      callId: 'ooo-mem-1',
      isError: true,
    }))
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 5,
      turn: 1,
      callId: 'ooo-mem-1',
      name: 'avenlo_memory_search',
      arguments: '{"query":"vitest"}',
    }))

    const t1Calls = tracker.getToolCalls(sid, 1)
    expect(t1Calls).toHaveLength(1)
    expect(t1Calls[0]).toMatchObject({
      callId: 'ooo-fail-1',
      isVerification: true,
      settled: true,
      isError: true,
    })

    const t1Decision = tracker.evaluateTurn({
      sessionId: sid,
      turn: 1,
      reasonKind: 'error',
      injectedIds: [idA],
      pinnedIds: pinned,
      adoptedIds: [idA],
      unadoptedIds: [],
    })
    expect(t1Decision).toEqual({
      kind: 'noop',
      nextFailedVerificationStreak: 1,
    })

    // Turn 2: passing out-of-order tool/result before tool/call -> causal_verified_pass & resets streak to 0
    tracker.observeSessionEvent(sid, { type: 'turn/start', seq: SessionSeq(6), time: 6, data: { turn: 2 } })
    tracker.observeSessionEvent(sid, makeToolResultEvent({
      seq: 7,
      turn: 2,
      callId: 'ooo-pass-2',
      isError: false,
    }))
    tracker.observeSessionEvent(sid, makeToolCallEvent({
      seq: 8,
      turn: 2,
      callId: 'ooo-pass-2',
      name: 'vitest',
      arguments: '{}',
    }))

    const t2Decision = tracker.evaluateTurn({
      sessionId: sid,
      turn: 2,
      reasonKind: 'completed',
      injectedIds: [idA],
      pinnedIds: pinned,
      adoptedIds: [idA],
      unadoptedIds: [],
    })
    expect(t2Decision).toEqual({
      kind: 'causal_verified_pass',
      positiveIds: [idA],
      unadoptedIds: [],
      nextFailedVerificationStreak: 0,
    })
    expect(tracker.getFailedVerificationStreak(sid)).toBe(0)
  })

  it('enforces [+0.8 / -0.7] deltas, [-5, 10] clamping, Plan-mode readOnly guard, and strict pinned/owner-ui protection (not blanket T0_OWNER)', async () => {
    expect(UTILITY_MAX_SCORE).toBe(10.0)
    expect(UTILITY_MIN_SCORE).toBe(-5.0)
    expect(CAUSAL_VERIFIED_PASS_DELTA).toBe(0.8)
    expect(CAUSAL_REGRESSION_DELTA).toBe(-0.7)

    const dir = await makeRuntimeDir('avenlo-r3-usage-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    const tracker = new MemoryUsageTracker()

    const idPinned = mid('pinned-rec')
    const idOwnerUi = mid('owner-ui-rec')
    const idSessionT0 = mid('session-t0-owner-rec')
    const idSessionT1 = mid('session-t1-rec')

    const recordLookup = (id: MemoryId) => {
      if (id === idPinned) return { pinned: true, isOwnerUi: false }
      if (id === idOwnerUi) return { pinned: false, isOwnerUi: true }
      // Session-written record carrying T0_OWNER (as tools.ts writes) has pinned=false, isOwnerUi=false!
      return { pinned: false, isOwnerUi: false }
    }

    // 1. Plan mode (readOnly: true) writes nothing
    tracker.recordRetrievalFeedback(
      runtimeDb,
      { kind: 'causal_verified_pass', recordIds: [idSessionT0] },
      { readOnly: true, recordLookup },
    )
    expect(tracker.utilityScoreOf(idSessionT0)).toBe(0)
    expect(runtimeDb.loadRetrievalStats([idSessionT0]).size).toBe(0)

    // 2. causal_verified_pass adds +0.8 and clamps at +10.0
    for (let i = 0; i < 15; i += 1) {
      tracker.recordRetrievalFeedback(
        runtimeDb,
        { kind: 'causal_verified_pass', domain: 'project', recordIds: [idSessionT1] },
        { recordLookup },
      )
    }
    expect(tracker.utilityScoreOf(idSessionT1)).toBe(10.0)
    expect(runtimeDb.loadRetrievalStats([idSessionT1]).get(idSessionT1)?.utilityScore).toBe(10.0)

    // 3. causal_regression protects ONLY pinned and owner-ui; session T0_OWNER trips <= -2.0 in 3 turns and < -3.0 in 5 turns!
    for (let turn = 1; turn <= 3; turn += 1) {
      tracker.recordRetrievalFeedback(
        runtimeDb,
        { kind: 'causal_regression', domain: 'project', recordIds: [idPinned, idOwnerUi, idSessionT0] },
        { recordLookup },
      )
    }
    expect(tracker.utilityScoreOf(idPinned)).toBe(0)
    expect(tracker.utilityScoreOf(idOwnerUi)).toBe(0)
    expect(tracker.utilityScoreOf(idSessionT0)).toBe(-2.1)
    expect(tracker.utilityScoreOf(idSessionT0)).toBeLessThanOrEqual(CORE_MEMORY_CIRCUIT_BREAK_SCORE)

    for (let turn = 4; turn <= 5; turn += 1) {
      tracker.recordRetrievalFeedback(
        runtimeDb,
        { kind: 'causal_regression', domain: 'project', recordIds: [idPinned, idOwnerUi, idSessionT0] },
        { recordLookup },
      )
    }
    expect(tracker.utilityScoreOf(idPinned)).toBe(0)
    expect(tracker.utilityScoreOf(idOwnerUi)).toBe(0)
    expect(tracker.utilityScoreOf(idSessionT0)).toBe(-3.5)
    expect(tracker.utilityScoreOf(idSessionT0)).toBeLessThan(AUTO_RECALL_CIRCUIT_BREAK_SCORE)

    // Clamps cleanly at -5.0 across more regressions
    for (let turn = 6; turn <= 10; turn += 1) {
      tracker.recordRetrievalFeedback(
        runtimeDb,
        { kind: 'causal_regression', domain: 'project', recordIds: [idSessionT0] },
        { recordLookup },
      )
    }
    expect(tracker.utilityScoreOf(idSessionT0)).toBe(-5.0)
    expect(runtimeDb.loadRetrievalStats([idSessionT0]).get(idSessionT0)?.utilityScore).toBe(-5.0)

    // 4. Preserve existing noise_dismissed (-0.5) and correction_after_recall (-0.3)
    const idLegacy = mid('legacy-compat')
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idLegacy] })
    expect(tracker.utilityScoreOf(idLegacy)).toBe(-0.5)
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'correction_after_recall', recordIds: [idLegacy] })
    expect(tracker.utilityScoreOf(idLegacy)).toBe(-0.8)

    // 5. Rehydration from SQLite preserves exact clamped scores
    const rehydrated = new MemoryUsageTracker()
    rehydrated.hydrateFromRuntimeDb(runtimeDb)
    expect(rehydrated.utilityScoreOf(idSessionT1)).toBe(10.0)
    expect(rehydrated.utilityScoreOf(idSessionT0)).toBe(-5.0)
    expect(rehydrated.utilityScoreOf(idPinned)).toBe(0)
    expect(rehydrated.utilityScoreOf(idOwnerUi)).toBe(0)
    expect(rehydrated.utilityScoreOf(idLegacy)).toBe(-0.8)
  })
})
