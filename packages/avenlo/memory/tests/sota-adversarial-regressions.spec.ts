import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSafeWorkspaceMetadataPaths,
  MemoryCodeLivenessChecker,
  normalizeWorkspaceRelativePath,
} from '../src/code-grounding.ts'
import {
  classifyTurnCompartment,
  evaluateCompartmentForPassiveRecall,
} from '../src/confirmation-policy.ts'
import { memoryId } from '../src/durable.ts'
import {
  CausalOutcomeTracker,
  evaluateTurnCausalOutcome,
} from '../src/retrieval-harness.ts'
import {
  evaluateSlotFirewall,
  extractSlotsFromText,
  resolveActiveSlotProfile,
} from '../src/slot-firewall.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SOTA Memory Adversarial Regressions (Gate 2)', () => {
  describe('R1 Security & Liveness edge cases', () => {
    it('rejects Windows mixed-slash, UNC paths, sibling traversal, and URL-encoded .. traversal', () => {
      const parent = makeTempDir('avenlo-adv-r1-')
      const wsRoot = join(parent, 'ws')
      const wsSibling = join(parent, 'ws-sibling')
      mkdirSync(join(wsRoot, 'src'), { recursive: true })
      mkdirSync(wsSibling, { recursive: true })

      // Mixed slash and sibling escapes
      expect(normalizeWorkspaceRelativePath('src\\..\\secret.ts', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath('src/..\\secret.ts', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath('../ws-sibling/secret.ts', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath(join(wsSibling, 'secret.ts'), wsRoot).ok).toBe(false)

      // UNC paths
      expect(normalizeWorkspaceRelativePath('\\\\server\\share\\secret.txt', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath('//server/share/secret.txt', wsRoot).ok).toBe(false)

      // URL-encoded traversal must be rejected across normalizeWorkspaceRelativePath & assertSafeWorkspaceMetadataPaths
      expect(normalizeWorkspaceRelativePath('src/%2e%2e/secret.txt', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath('..%2fsecret.txt', wsRoot).ok).toBe(false)
      expect(normalizeWorkspaceRelativePath('..%5csecret.txt', wsRoot).ok).toBe(false)
      expect(() => {
        assertSafeWorkspaceMetadataPaths({ globs: ['..%2f*.ts'] }, wsRoot)
      }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')
      expect(() => {
        assertSafeWorkspaceMetadataPaths({ artifactRef: 'src/%2e%2e/secret.txt' }, wsRoot)
      }).toThrow('memory: invalid workspace-relative path (path traversal rejected)')
    })

    it('rejects symlinks/junctions escaping workspace root and detects partial vs full drift immediately', () => {
      const parent = makeTempDir('avenlo-adv-r1-live-')
      const wsRoot = join(parent, 'ws')
      const wsSibling = join(parent, 'ws-sibling')
      mkdirSync(join(wsRoot, 'src', 'api'), { recursive: true })
      mkdirSync(wsSibling, { recursive: true })
      writeFileSync(join(wsRoot, 'src', 'api', 'a.ts'), 'export const a = 1\n')
      writeFileSync(join(wsRoot, 'src', 'api', 'b.ts'), 'export const b = 2\n')
      writeFileSync(join(wsSibling, 'secret.ts'), 'export const secret = 1\n')

      const escapeLink = join(wsRoot, 'src', 'escape-link')
      symlinkSync(wsSibling, escapeLink, 'junction')

      const checker = new MemoryCodeLivenessChecker({ ttlMs: 5000 })
      const wsId = WorkspaceId('ws-adv-r1')

      const linkRec: Pick<MemoryRecord, 'scope' | 'anchoredPaths' | 'globs' | 'artifactRef'> = {
        scope: { kind: 'workspace', workspaceId: wsId },
        anchoredPaths: ['src/escape-link/secret.ts'],
      }
      expect(checker.checkRecord(linkRec, wsRoot).state).toBe('drifted')

      const twoFileRec: Pick<MemoryRecord, 'scope' | 'anchoredPaths' | 'globs' | 'artifactRef'> = {
        scope: { kind: 'workspace', workspaceId: wsId },
        anchoredPaths: ['src/api/a.ts', 'src/api/b.ts'],
      }
      expect(checker.checkRecord(twoFileRec, wsRoot).state).toBe('live')

      // Partial drift: 1 of 2 deleted -> still live immediately within TTL
      unlinkSync(join(wsRoot, 'src', 'api', 'a.ts'))
      const t0 = performance.now()
      const afterFirst = checker.checkRecord(twoFileRec, wsRoot)
      const dt1 = performance.now() - t0
      expect(afterFirst).toEqual({
        state: 'live',
        livePaths: ['src/api/b.ts'],
        missingPaths: ['src/api/a.ts'],
      })
      expect(dt1).toBeLessThan(10)

      // Full drift: 2 of 2 deleted -> drifted immediately within TTL
      unlinkSync(join(wsRoot, 'src', 'api', 'b.ts'))
      const t1 = performance.now()
      const afterSecond = checker.checkRecord(twoFileRec, wsRoot)
      const dt2 = performance.now() - t1
      expect(afterSecond).toEqual({
        state: 'drifted',
        missingPaths: ['src/api/a.ts', 'src/api/b.ts'],
      })
      expect(dt2).toBeLessThan(10)
    })

    it('rejects globs and artifactRef traversal on store.remember and store.propose', async () => {
      const memDir = makeTempDir('avenlo-adv-r1-store-')
      const wsParent = makeTempDir('avenlo-adv-r1-ws-')
      const wsRoot = join(wsParent, 'ws')
      mkdirSync(wsRoot, { recursive: true })
      const wsId = WorkspaceId('ws-store-r1')
      const sId = SessionId('s-store-r1')
      const store = await MemoryStore.open(memDir, {}, () => ({ sessionId: sId, workspaceId: wsId }))
      try {
        store.registerWorkspaceRoot(wsId, wsRoot)
        await expect(
          store.remember(
            {
              category: 'shared_experience',
              text: '项目规范',
              source: { sessionId: sId, seqs: [1], detail: 'd', nature: 'reported' },
              scope: { kind: 'workspace', workspaceId: wsId },
              globs: ['../ws-sibling/*.ts'],
            },
            { sessionId: sId, workspaceId: wsId },
          ),
        ).rejects.toThrow('path traversal rejected')

        await expect(
          store.propose(
            {
              category: 'shared_experience',
              text: '项目规范',
              source: { sessionId: sId, seqs: [1], detail: 'd', nature: 'reported' },
              scope: { kind: 'workspace', workspaceId: wsId },
              artifactRef: '\\\\server\\share\\secret.ts',
            },
            undefined,
            { sessionId: sId, workspaceId: wsId },
          ),
        ).rejects.toThrow('path traversal rejected')
      } finally {
        store.close()
      }
    })
  })

  describe('R2 Slot Firewall edge cases', () => {
    it('extracts spaced "C 语言" cleanly alongside C++ and C#, while guarding ambiguous "let\'s go"', () => {
      expect(extractSlotsFromText("let's go check this", { mode: 'query' }).size).toBe(0)
      expect(extractSlotsFromText('用 Go 重写这个模块', { mode: 'query' }).get('language')).toEqual(new Set(['go']))

      const multiC = extractSlotsFromText('C++ / C# / C 语言', { mode: 'query' })
      expect(multiC.get('language')).toEqual(new Set(['cpp', 'csharp', 'c']))

      const spacedCRecord = extractSlotsFromText('使用 C 语言编写底层模块', { mode: 'record' })
      expect(spacedCRecord.get('language')).toEqual(new Set(['c']))

      const rustProfile = resolveActiveSlotProfile({ query: '编写 Rust Cargo crate' })
      const globalSpacedCRec = {
        kind: 'convention' as const,
        scope: { kind: 'global' as const },
        text: '使用 C 语言编写底层模块时必须检查空指针',
      }
      expect(evaluateSlotFirewall(globalSpacedCRec, rustProfile).action).toBe('suppress')
    })

    it('handles negation, comparison queries, multi-slot conflicts, and feedback exemption', () => {
      const negRecord = extractSlotsFromText('不要用 npm，改用 pnpm', { mode: 'record' })
      expect(negRecord.get('package_manager')).toEqual(new Set(['pnpm']))

      const cmpProfile = resolveActiveSlotProfile({ query: '比较 Rust 和 C++ 的内存模型' })
      expect(
        evaluateSlotFirewall(
          {
            kind: 'convention',
            scope: { kind: 'global' },
            text: 'C++ 代码必须开启 -Wall -Wextra',
          },
          cmpProfile,
        ).action,
      ).toBe('allow')
      expect(
        evaluateSlotFirewall(
          {
            kind: 'convention',
            scope: { kind: 'global' },
            text: 'Python 代码必须使用 pytest',
          },
          cmpProfile,
        ).action,
      ).toBe('suppress')

      const multiProfile = resolveActiveSlotProfile({ query: '服务使用 postgresql 和 pnpm' })
      const multiDecision = evaluateSlotFirewall(
        {
          kind: 'decision',
          scope: { kind: 'global' },
          text: '全局服务用 postgresql 数据库，包管理器用 npm',
        },
        multiProfile,
      )
      expect(multiDecision.action).toBe('suppress')
      if (multiDecision.action === 'suppress') {
        expect(multiDecision.slot).toBe('package_manager')
      }

      const feedbackDecision = evaluateSlotFirewall(
        {
          kind: 'feedback',
          scope: { kind: 'global' },
          text: '即使写 C++ 和 npm 项目也先给结论再解释',
        },
        multiProfile,
      )
      expect(feedbackDecision).toEqual({ action: 'allow', reason: 'feedback-exempt' })
    })
  })

  describe('R3 Causal Attribution edge cases', () => {
    it('preserves out-of-order tool/result error state when tool/result arrives before tool/call', () => {
      const tracker = new CausalOutcomeTracker()
      const sid = 's-ooo-r3'
      const callId = ToolCallId('ooo-vitest-1')
      tracker.observeSessionEvent(sid, {
        type: 'turn/start',
        seq: SessionSeq(1),
        time: 100,
        data: { turn: 1 },
      })
      tracker.observeSessionEvent(sid, {
        type: 'tool/result',
        seq: SessionSeq(2),
        time: 101,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: 'failed' }],
            isError: true,
          }),
        },
      })
      tracker.observeSessionEvent(sid, {
        type: 'tool/call',
        seq: SessionSeq(3),
        time: 102,
        data: {
          turn: 1,
          step: 1,
          callId,
          name: 'vitest',
          arguments: '{}',
        },
      })

      const calls = tracker.getToolCalls(sid, 1)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.settled).toBe(true)
      expect(calls[0]?.isError).toBe(true)

      const decision = tracker.evaluateTurn({
        sessionId: sid,
        turn: 1,
        reasonKind: 'error',
        injectedIds: [memoryId('m-ooo')],
        pinnedIds: new Set(),
        adoptedIds: [memoryId('m-ooo')],
        unadoptedIds: [],
      })
      // Verification error on turn 1 increments failedVerificationStreak to 1 instead of emitting hit_helpful
      expect(decision.nextFailedVerificationStreak).toBe(1)
      expect(decision.kind).toBe('noop')
    })

    it('handles missing tool/result, replayed turn/end idempotency, and error-turn streak regression', () => {
      const tracker = new CausalOutcomeTracker()
      const sid = 's-missing-replay'
      tracker.observeSessionEvent(sid, {
        type: 'turn/start',
        seq: SessionSeq(1),
        time: 100,
        data: { turn: 1 },
      })
      tracker.recordToolCall({
        sessionId: sid,
        turn: 1,
        callId: 'c-unsettled',
        name: 'vitest',
        arguments: '{}',
      })
      const dMissing = tracker.evaluateTurn({
        sessionId: sid,
        turn: 1,
        reasonKind: 'completed',
        injectedIds: [memoryId('m1')],
        pinnedIds: new Set(),
        adoptedIds: [memoryId('m1')],
        unadoptedIds: [],
      })
      expect(dMissing.kind).toBe('fallback_surface')

      const dReplay = tracker.evaluateTurn({
        sessionId: sid,
        turn: 1,
        reasonKind: 'completed',
        injectedIds: [memoryId('m1')],
        pinnedIds: new Set(),
        adoptedIds: [memoryId('m1')],
        unadoptedIds: [],
      })
      expect(dReplay).toEqual({ kind: 'noop', nextFailedVerificationStreak: 0 })

      const errTurn1 = evaluateTurnCausalOutcome({
        sessionId: 's-err-streak',
        turn: 1,
        reasonKind: 'error',
        injectedIds: [memoryId('m1')],
        pinnedIds: new Set(),
        adoptedIds: [memoryId('m1')],
        unadoptedIds: [],
        toolCalls: [{ callId: 'c1', name: 'vitest', arguments: '{}', isVerification: true, settled: true, isError: true }],
        failedVerificationStreakBefore: 0,
      })
      expect(errTurn1.nextFailedVerificationStreak).toBe(1)

      const errTurn2 = evaluateTurnCausalOutcome({
        sessionId: 's-err-streak',
        turn: 2,
        reasonKind: 'error',
        injectedIds: [memoryId('m1')],
        pinnedIds: new Set(),
        adoptedIds: [memoryId('m1')],
        unadoptedIds: [],
        toolCalls: [{ callId: 'c2', name: 'edit_file', arguments: '{}', isVerification: false, settled: true, isError: true }],
        failedVerificationStreakBefore: errTurn1.nextFailedVerificationStreak,
      })
      expect(errTurn2.kind).toBe('causal_regression')
    })
  })

  describe('R4 Compartment & Entity Bypass edge cases', () => {
    it('routes technical query mentioning exact entity "咖啡" to allow that daily record while suppressing unrelated daily noise', () => {
      const query = '帮我调试 Rust 编译报错，顺便聊聊咖啡'
      const compartment = classifyTurnCompartment(query, { hasWorkspace: true })
      expect(compartment).toBe('technical')

      const coffeeResult = evaluateCompartmentForPassiveRecall({
        compartment,
        record: {
          domain: 'daily',
          kind: 'profile',
          scope: { kind: 'global' },
          source: { sessionId: SessionId('s1'), seqs: [1], detail: 'chat', nature: 'reported' },
          text: '用户每天早上喜欢喝手冲咖啡',
        },
        query,
        queryEntities: new Set(),
      })
      expect(coffeeResult.eligible).toBe(true)

      const catResult = evaluateCompartmentForPassiveRecall({
        compartment,
        record: {
          domain: 'daily',
          kind: 'life',
          scope: { kind: 'global' },
          source: { sessionId: SessionId('s1'), seqs: [2], detail: 'chat', nature: 'reported' },
          text: '用户周末喜欢带着橘猫去公园散步',
        },
        query,
        queryEntities: new Set(),
      })
      expect(catResult.eligible).toBe(false)
    })
  })
})
