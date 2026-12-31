import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import {
  renderStudyPedagogyLines,
  renderTutoringAffectDynamicContext,
  renderTutoringAffectGuide,
} from '../src/context.ts'
import * as companion from '../src/index.ts'
import { buildTutoringSemanticFingerprint, CompanionContextCache } from '../src/kv-cache-shield.ts'
import { sanitizeLearningSourceDoc, sanitizeSafeLearningPath } from '../src/store-persistence.ts'
import { CompanionStore } from '../src/store.ts'
import type { StudyPedagogyMode } from '../src/types.ts'
import { createChatRootAgent } from './fixtures/test-helpers.ts'

class CaptureAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  const runtime = request.messages.findLast(
    msg => msg.role === 'user' && msg.source?.kind === 'runtime-context',
  )
  return runtime?.content.map(part => (part.type === 'text' ? part.text : '')).join('') ?? ''
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-companion-study-'))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-study-')) {
      throw new Error('unexpected temp dir')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function asPrincipal(ctx: Context, principal: Principal, method: string, sig: AbortSignal) {
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method, args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: `${principal.kind}-peer` as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

describe('avenlo-companion study pedagogy mode and anchor pass-through', () => {
  it('renders off, gentle-scaffold, and strict-socratic pedagogy lines with anti-sycophancy and escape hatch', () => {
    expect(renderTutoringAffectGuide()).toContain('默认不主动出题、测验、打分或考核')

    // off mode keeps zero dynamic pedagogy injection when style is balanced and trail is empty
    expect(renderStudyPedagogyLines('off')).toEqual([])
    expect(renderTutoringAffectDynamicContext(undefined, 'balanced', 1_000, 'off')).toBe('')

    // gentle-scaffold injects 3-step ladder, anti-sycophancy verification, and FSRS escape hatch
    const gentle = renderTutoringAffectDynamicContext(undefined, 'balanced', 1_000, 'gentle-scaffold')
    expect(gentle).toContain('<companion_tutoring_affect>')
    expect(gentle).toContain('温柔脚手架')
    expect(gentle).toContain('3 阶渐进提示梯')
    expect(gentle).toContain('抗教学谄媚')
    expect(gentle).toContain('avenlo_kb_search')
    expect(gentle).toContain('avenlo_kb_read')
    expect(gentle).toContain('avenlo_explain_widget')
    expect(gentle).toContain('优雅逃生舱')
    expect(gentle).toContain('FSRS')

    // strict-socratic invites learner reasoning / Feynman recall before full derivation while preserving anti-sycophancy & escape hatch
    const strict = renderTutoringAffectDynamicContext(undefined, 'balanced', 1_000, 'strict-socratic')
    expect(strict).toContain('严格苏格拉底')
    expect(strict).toContain('费曼复述')
    expect(strict).toContain('抗教学谄媚')
    expect(strict).toContain('avenlo_kb_search')
    expect(strict).toContain('优雅逃生舱')
    expect(strict).toContain('FSRS')

    // KV-Cache shield invalidates tutoring context immediately when studyMode changes
    const cache = new CompanionContextCache({ freezeWindowMs: 10 * 60_000 })
    const t0 = Date.UTC(2026, 10, 30, 10, 0, 0)
    const r0 = cache.getOrRenderTutoring(
      'study-kv',
      buildTutoringSemanticFingerprint({ teachingStyle: 'balanced', studyMode: 'gentle-scaffold', learningTrail: [], now: t0 }),
      t0,
      () => renderTutoringAffectDynamicContext([], 'balanced', t0, 'gentle-scaffold'),
    )
    const r1 = cache.getOrRenderTutoring(
      'study-kv',
      buildTutoringSemanticFingerprint({ teachingStyle: 'balanced', studyMode: 'strict-socratic', learningTrail: [], now: t0 + 1_000 }),
      t0 + 1_000,
      () => renderTutoringAffectDynamicContext([], 'balanced', t0 + 1_000, 'strict-socratic'),
    )
    expect(r0.reason).toBe('cold')
    expect(r1.hit).toBe(false)
    expect(r1.reason).toBe('urgent-change')
    expect(r1.text).toContain('严格苏格拉底')
  })

  it('persists studyMode across CompanionStore reopen, enforces owner RPC, and resolves pedagogy strictly per agentPreset', async () => {
    expect(companion.resolveStudyModeForAgentPreset('study-scaffold')).toBe('gentle-scaffold')
    expect(companion.resolveStudyModeForAgentPreset('study-socratic')).toBe('strict-socratic')
    for (const nonStudy of ['super-agent', 'standard', 'chat', 'ptc', 'minimal', 'cordis', undefined] as const) {
      expect(companion.resolveStudyModeForAgentPreset(nonStudy), String(nonStudy)).toBe('off')
    }

    const dir = await makeTempDir()
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const sig = new AbortController().signal

    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })
    expect(store.studyMode()).toBe('gentle-scaffold')
    expect(store.lifeHeroSnapshot().studyMode).toBe('gentle-scaffold')

    await expect(store.setStudyMode('invalid-mode' as StudyPedagogyMode, sig)).rejects.toThrow('invalid study mode')
    await store.setStudyMode('strict-socratic', sig)
    expect(store.studyMode()).toBe('strict-socratic')
    expect(store.lifeHeroSnapshot().studyMode).toBe('strict-socratic')

    const reopened = await CompanionStore.open(dbPath)
    cleanups.push(async () => { reopened.dispose() })
    expect(reopened.studyMode()).toBe('strict-socratic')
    expect(reopened.lifeHeroSnapshot().studyMode).toBe('strict-socratic')

    // Live Host plugin + CompanionUiRemote RPC + per-session agentPreset pedagogy isolation
    const hostDir = await makeTempDir()
    vi.stubEnv('DSH_HOME', hostDir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    const adapter = new CaptureAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const chatAgent = await createChatRootAgent(ctx, SessionId('study-rpc-chat'))
    const superHandle = await ctx.agents.create({
      sessionId: SessionId('study-rpc-super'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'super-agent' },
    })
    const scaffoldHandle = await ctx.agents.create({
      sessionId: SessionId('study-rpc-scaffold'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'study-scaffold' },
    })
    const socraticHandle = await ctx.agents.create({
      sessionId: SessionId('study-rpc-socratic'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'study-socratic' },
    })
    cleanups.push(() => superHandle.dispose(), () => scaffoldHandle.dispose(), () => socraticHandle.dispose())
    await ctx.plugin(companion)

    const owner = asPrincipal(ctx, { kind: 'owner' }, 'setStudyMode', sig)
    const guest = asPrincipal(ctx, { kind: 'test-guest', guest: 'guest-1' }, 'setStudyMode', sig)

    expect(ctx.avenloCompanion.studyMode?.()).toBe('gentle-scaffold')
    expect(owner.getStudyMode(sig)).toBe('gentle-scaffold')
    expect((await owner.getLifeHeroSnapshot(chatAgent.session.id, sig)).studyMode).toBe('gentle-scaffold')
    await expect(guest.setStudyMode('off', sig)).rejects.toThrow('仅拥有者的用户界面调用可修改全局设定')

    // Setting global studyMode to strict-socratic stays persisted for compatibility,
    // yet NEVER bleeds pedagogy lines into chat or super-agent sessions.
    await owner.setStudyMode('strict-socratic', sig)
    expect(owner.getStudyMode(sig)).toBe('strict-socratic')
    expect(ctx.avenloCompanion.studyMode?.()).toBe('strict-socratic')
    expect((await owner.getLifeHeroSnapshot(chatAgent.session.id, sig)).studyMode).toBe('strict-socratic')

    chatAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '解释贝叶斯定理' }] }))
    await chatAgent.whenIdle()
    expect(runtimeContextText(adapter.requests[0]!)).not.toContain('<companion_tutoring_affect>')

    superHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '检查构建报错' }] }))
    await superHandle.agent.whenIdle()
    expect(runtimeContextText(adapter.requests[1]!)).not.toContain('<companion_tutoring_affect>')

    // Setting global studyMode to 'off' still never suppresses dedicated study preset sessions.
    await ctx.avenloCompanion.setStudyMode?.('off', sig)
    expect(owner.getStudyMode(sig)).toBe('off')

    scaffoldHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '解释贝叶斯定理' }] }))
    await scaffoldHandle.agent.whenIdle()
    const scaffoldCtx = runtimeContextText(adapter.requests[2]!)
    expect(scaffoldCtx).toContain('温柔脚手架')
    expect(scaffoldCtx).toContain('3 阶渐进提示梯')

    socraticHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '解释贝叶斯定理' }] }))
    await socraticHandle.agent.whenIdle()
    const socraticCtx = runtimeContextText(adapter.requests[3]!)
    expect(socraticCtx).toContain('严格苏格拉底')
    expect(socraticCtx).toContain('费曼复述')
  })

  it('retains graphFilePath, sourceDoc, and sanitized StudySourceRef across tracker, RPC, and store reopen', async () => {
    const dir = await makeTempDir()
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await mountAgentLoopTestHarness(ctx)

    const rootId = SessionId('study-anchor-root')
    await createChatRootAgent(ctx, rootId)
    await ctx.plugin(companion)

    const sig = new AbortController().signal
    const owner = asPrincipal(ctx, { kind: 'owner' }, 'recordLearningSignalWithAnchor', sig)

    const anchoredRes = await owner.recordLearningSignalWithAnchor(
      rootId,
      'confused',
      '交叉熵梯度',
      '损失函数实验台',
      'softmax 数值溢出导致 NaN',
      {
        graphFilePath: 'graphs/backprop.graph.json',
        sourceDoc: 'notes/deep-learning-ch4.pdf',
        sourceRef: {
          libraryId: 'lib-ml',
          path: 'notes/deep-learning-ch4.pdf',
          title: 'Deep Learning Ch.4',
          page: 18,
          startLine: 42,
          expectedSha256: '0123456789abcdef0123456789abcdef',
          graphFilePath: 'graphs/backprop.graph.json',
          nodeId: 'node-ce-1',
        },
      },
      sig,
    )
    expect(anchoredRes).toEqual({ recorded: true })

    const liveSignal = ctx.avenloCompanion.learningSignalFor?.(rootId)
    expect(liveSignal).toMatchObject({
      kind: 'confused',
      topic: '交叉熵梯度',
      graphFilePath: 'graphs/backprop.graph.json',
      sourceDoc: { path: 'notes/deep-learning-ch4.pdf' },
      sourceRef: {
        libraryId: 'lib-ml',
        path: 'notes/deep-learning-ch4.pdf',
        title: 'Deep Learning Ch.4',
        page: 18,
        startLine: 42,
        expectedSha256: '0123456789abcdef0123456789abcdef',
        graphFilePath: 'graphs/backprop.graph.json',
        nodeId: 'node-ce-1',
      },
    })

    // Backward-compatible legacy 6-arg recordLearningSignal keeps existing highlight anchors intact
    const legacyRes = await owner.recordLearningSignal(
      rootId,
      'aha',
      '交叉熵梯度',
      '损失函数实验台',
      '减去 max logit 即可稳定',
      sig,
    )
    expect(legacyRes).toEqual({ recorded: true })

    const hero = await owner.getLifeHeroSnapshot(rootId, sig)
    const highlight = hero.recentLearningHighlights?.find(item => item.topic === '交叉熵梯度')
    expect(highlight).toMatchObject({
      topic: '交叉熵梯度',
      kind: 'aha',
      graphFilePath: 'graphs/backprop.graph.json',
      sourceDoc: { path: 'notes/deep-learning-ch4.pdf' },
      sourceRef: {
        libraryId: 'lib-ml',
        path: 'notes/deep-learning-ch4.pdf',
        page: 18,
        startLine: 42,
        nodeId: 'node-ce-1',
      },
    })

    // Store-level persistence + Windows NT device prefix & credential scrubbing on sourceRef
    const storeDir = await makeTempDir()
    const dbPath = join(storeDir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(async () => { store.dispose() })
    await store.attachSession(rootId)
    const now = Date.UTC(2026, 10, 30, 12, 0, 0)

    store.recordLearningSignal(
      rootId,
      {
        kind: 'aha',
        topic: '奇异值分解',
        sourceRef: {
          libraryId: 'lib-linalg',
          path: 'books/strang.pdf',
          title: 'Authorization: Bearer sk-secret123456',
          page: 91,
          graphFilePath: '\\\\?\\C:\\Windows\\win.ini',
        },
      },
      now,
    )
    store.recordLearningSignal(
      rootId,
      {
        kind: 'explored',
        topic: '设备路径阻断',
        graphFilePath: '\\??\\C:\\Windows\\win.ini',
        sourceDoc: '\\\\.\\pipe\\secret',
        sourceRef: { path: '\\??\\C:\\Windows\\win.ini' },
      },
      now + 10_000,
    )
    await store.flushLearningHighlights(sig)

    const reopened = await CompanionStore.open(dbPath)
    cleanups.push(async () => { reopened.dispose() })
    const highlights = reopened.getLearningHighlights()
    const svd = highlights.find(item => item.topic === '奇异值分解')
    expect(svd?.sourceRef).toEqual({
      libraryId: 'lib-linalg',
      path: 'books/strang.pdf',
      page: 91,
    })
    expect(svd?.sourceDoc).toEqual({ path: 'books/strang.pdf', page: 91 })
    expect(svd?.graphFilePath).toBeUndefined()

    const blocked = highlights.find(item => item.topic === '设备路径阻断')
    expect(blocked?.graphFilePath).toBeUndefined()
    expect(blocked?.sourceDoc).toBeUndefined()
    expect(blocked?.sourceRef).toBeUndefined()
  })

  it('rejects NUL, control chars, traversal beyond maxChars, and lone UTF-16 surrogates before text normalization', () => {
    const hostilePaths = [
      'docs/a\u0000b.md',
      'a/..\u0000/b.md',
      `${'a'.repeat(256)}/../../secret.txt`,
      'docs/\ud800bad.md',
      'docs/a\nb.md',
      '\\??\\C:\\Windows\\win.ini',
      '//??/C:/Windows/win.ini',
    ]
    for (const hostile of hostilePaths) {
      expect(sanitizeSafeLearningPath(hostile)).toBeUndefined()
      expect(sanitizeLearningSourceDoc(hostile)).toBeUndefined()
      expect(sanitizeLearningSourceDoc({ path: hostile, page: 3 })).toBeUndefined()
    }
    expect(sanitizeSafeLearningPath('notes/bayes.md')).toBe('notes/bayes.md')
    expect(sanitizeLearningSourceDoc({ path: 'notes/bayes.md', page: 5 })).toEqual({
      path: 'notes/bayes.md',
      page: 5,
    })
  })
})
