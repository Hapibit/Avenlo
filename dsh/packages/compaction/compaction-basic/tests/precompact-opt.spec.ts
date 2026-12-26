/**
 * Soundness & hot-path tests for PreCompactionCache `verifiedContentGeneration`
 * initialization and deep-frozen `toolsDigestCache` gating.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createDetachedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  buildPreCompactionKey,
  computeToolsDigest,
  PreCompactionCache,
  preCompactionKeysEqual,
  type PreCompactionKey,
} from '@deepseek-ai/dsh-compaction-basic/src/precompact.ts'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { createMessage, createUserMessage, type ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  type Session,
  type SessionId,
  type SessionMessageProjection,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { deepFreeze, isDeepFrozen } from '@deepseek-ai/dsh-util-values'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/precompact-opt-project': { seq: SessionSeq; text: string }
  }
}

const MODEL = 'mock-model'
const TARGET_KEY = `${MODEL}/${MODEL}`
const ANSWERED_ROUTE = { provider: MODEL, model: MODEL } as const

const rewriteProjection: SessionMessageProjection<'test/precompact-opt-project'> = {
  type: 'test/precompact-opt-project',
  project(event, context) {
    const source = context.events[event.data.seq - context.baseSeq]
    if (source === undefined) return new Map()
    const original = deriveEventMessage(source, context.messages)
    if (original === null) return new Map()
    return new Map([[
      source.seq,
      deepFreeze({
        ...original,
        content: [{ type: 'text' as const, text: event.data.text }],
      }),
    ]])
  },
}

const activeContexts: Context[] = []
const activeCaches: PreCompactionCache[] = []

afterEach(async () => {
  for (const cache of activeCaches.splice(0)) cache.dispose()
  await Promise.all(activeContexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function makeSummary(text = 'Cached bare summary.'): SummaryResult {
  return {
    summary: [{ type: 'text', text }],
    provider: MODEL,
    model: MODEL,
  }
}

async function createProjectedSession(id: string): Promise<Session> {
  const ctx = new Context()
  activeContexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  const session = await createDetachedSession(ctx, {
    id: brandString<SessionId>(id),
    projections: [rewriteProjection],
  })
  session.append('request/header', {
    reason: 'initial',
    header: {
      config: { provider: MODEL, model: MODEL },
      tools: [{
        name: 'read_file',
        description: 'Read a file from disk.',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      }],
    },
  })
  return session
}

function appendDialogue(
  session: Session,
  prefix = 'first',
): { u1: SessionSeq; a1: SessionSeq; u2: SessionSeq } {
  const u1 = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `${prefix} turn question` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const a1 = session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `${prefix} turn answer` }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  const u2 = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'second turn question' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return { u1: u1.seq, a1: a1.seq, u2: u2.seq }
}

describe('PreCompactionCache verifiedContentGeneration optimization & soundness', () => {
  it('skips redundant eventAt and SHA-256 range digest calls when contentGeneration is unchanged', async () => {
    const session = await createProjectedSession('precompact-opt-skip')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const key = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    expect('contentGeneration' in key).toBe(false)

    expect(cache.start(session, key, () => Promise.resolve(makeSummary()))).toBe(true)

    const eventAtSpy = vi.spyOn(session, 'eventAt')
    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(false)
    expect(eventAtSpy).not.toHaveBeenCalled()

    // Appending a trailing turn does not bump contentGeneration; span stays verified in O(1).
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'second turn answer' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(false)
    expect(eventAtSpy).not.toHaveBeenCalled()
    expect(cache.has(session)).toBe(true)
  })

  it('re-verifies SHA-256 on contentGeneration bump, keeps unrelated projections, and invalidates real drift', async () => {
    const session = await createProjectedSession('precompact-opt-drift')
    const { u1, a1, u2 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const key = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    let aborted = false
    cache.start(session, key, signal => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
      resolve(makeSummary())
    }))

    const eventAtSpy = vi.spyOn(session, 'eventAt')

    // Projection outside [u1, a1] bumps contentGeneration without changing replaceGeneration.
    session.append('test/precompact-opt-project', { seq: u2, text: 'updated outside span' })
    expect(session.surface.replaceGeneration).toBe(0)
    expect(session.surface.contentGeneration).toBe(1)

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(false)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(true)

    // Subsequent check at the newly verified contentGeneration skips re-hashing again.
    eventAtSpy.mockClear()
    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(false)
    expect(eventAtSpy).not.toHaveBeenCalled()

    // Semantic key equality ignores contentGeneration so cache hits survive unrelated projections.
    const refreshedKey = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    expect('contentGeneration' in refreshedKey).toBe(false)
    expect(preCompactionKeysEqual(key, refreshedKey)).toBe(true)

    // Projection inside [u1, a1] bumps contentGeneration and MUST invalidate on real digest drift.
    session.append('test/precompact-opt-project', { seq: u1, text: 'mutated inside span' })
    expect(session.surface.replaceGeneration).toBe(0)
    expect(session.surface.contentGeneration).toBe(2)

    eventAtSpy.mockClear()
    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
    expect(aborted).toBe(true)
  })

  it('fails closed when a manually crafted key is passed without a verified stamp', async () => {
    const session = await createProjectedSession('precompact-opt-manual-key')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const validKey = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    const manualForgedKey: PreCompactionKey = Object.freeze({
      start: validKey.start,
      end: validKey.end,
      replaceGeneration: validKey.replaceGeneration,
      targetKey: validKey.targetKey,
      answeredRouteKey: validKey.answeredRouteKey,
      rangeDigest: 'forged-stale-range-digest',
      toolsDigest: validKey.toolsDigest,
      omittedSeqsKey: validKey.omittedSeqsKey,
      toolResultLimitsKey: validKey.toolResultLimitsKey,
      quoteTokens: validKey.quoteTokens,
      checkpointLimitTokens: validKey.checkpointLimitTokens,
      foldMode: validKey.foldMode,
      focusInstruction: validKey.focusInstruction,
    })

    cache.start(session, manualForgedKey, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
  })

  it('fails closed when contentGeneration advances between buildPreCompactionKey and start', async () => {
    const session = await createProjectedSession('precompact-opt-stale-gen')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const staleKey = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    expect(session.surface.contentGeneration).toBe(0)

    // Mutate content in [u1, a1] BEFORE calling cache.start(session, staleKey, ...).
    session.append('test/precompact-opt-project', { seq: u1, text: 'mutated before start' })
    expect(session.surface.contentGeneration).toBe(1)

    cache.start(session, staleKey, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
  })

  it('does not stamp and fails closed when shadowedSeqs does not match live span [start, end]', async () => {
    const session = await createProjectedSession('precompact-opt-span-mismatch')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const partialKey = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })

    cache.start(session, partialKey, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
  })

  it('fails closed when a spread-cloned forged key copies fields from a verified key', async () => {
    const session = await createProjectedSession('precompact-opt-spread-forge')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const keyA = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    const forgedSpreadKey: PreCompactionKey = Object.freeze({
      ...keyA,
      rangeDigest: 'forged-stale-digest',
    })

    cache.start(session, forgedSpreadKey, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
  })

  it('fails closed when a verified key from one session is reused on another session', async () => {
    const sessionA = await createProjectedSession('precompact-opt-cross-session-a')
    const sessionB = await createProjectedSession('precompact-opt-cross-session-b')
    const seqsA = appendDialogue(sessionA, 'session-a')
    const seqsB = appendDialogue(sessionB, 'session-b')
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    expect(seqsA.u1).toBe(seqsB.u1)
    expect(seqsA.a1).toBe(seqsB.a1)
    expect(sessionA.surface.replaceGeneration).toBe(0)
    expect(sessionB.surface.replaceGeneration).toBe(0)
    expect(sessionA.surface.contentGeneration).toBe(0)
    expect(sessionB.surface.contentGeneration).toBe(0)

    const keyFromA = buildPreCompactionKey({
      session: sessionA,
      start: seqsA.u1,
      end: seqsA.a1,
      shadowedSeqs: [seqsA.u1, seqsA.a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })

    cache.start(sessionB, keyFromA, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(sessionB, 'eventAt')

    expect(cache.invalidateIfSuperseded(sessionB, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(sessionB)).toBe(false)
  })

  it('fails closed for an unverified key when a session stub has undefined contentGeneration', async () => {
    const session = await createProjectedSession('precompact-opt-undef-gen')
    const { u1, a1 } = appendDialogue(session)
    const cache = new PreCompactionCache({ ttlMs: 0 })
    activeCaches.push(cache)

    const validKey = buildPreCompactionKey({
      session,
      start: u1,
      end: a1,
      shadowedSeqs: [u1, a1],
      targetKey: TARGET_KEY,
      answeredRoute: ANSWERED_ROUTE,
      quoteTokens: 512,
    })
    const forgedKey: PreCompactionKey = Object.freeze({
      ...validKey,
      rangeDigest: 'forged-stale-range-digest',
    })

    const realSurface = session.surface
    const stubSurface: Session['surface'] = {
      nodes: realSurface.nodes,
      systemNodes: realSurface.systemNodes,
      replaceGeneration: realSurface.replaceGeneration,
      contentGeneration: realSurface.contentGeneration,
    }
    Object.defineProperty(stubSurface, 'contentGeneration', {
      value: undefined,
      enumerable: true,
      configurable: true,
    })
    vi.spyOn(session, 'surface', 'get').mockReturnValue(stubSurface)
    expect(session.surface.contentGeneration).toBeUndefined()

    cache.start(session, forgedKey, () => Promise.resolve(makeSummary()))
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    expect(cache.invalidateIfSuperseded(session, TARGET_KEY, ANSWERED_ROUTE)).toBe(true)
    expect(eventAtSpy).toHaveBeenCalled()
    expect(cache.has(session)).toBe(false)
  })
})

describe('computeToolsDigest deep-frozen toolsDigestCache guard', () => {
  it('never masks in-place mutations on non-frozen or shallow-frozen tools arrays', async () => {
    const session = await createProjectedSession('precompact-opt-tools-mutable')

    // 1. Non-frozen array and tool objects
    const mutableTool: ToolSchema = {
      name: 'read_file',
      description: 'v1',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    }
    const mutableTools: ToolSchema[] = [mutableTool]
    const headerSpy = vi.spyOn(session, 'requestHeader').mockReturnValue({
      config: { provider: MODEL, model: MODEL },
      tools: mutableTools,
    })

    const digest1 = computeToolsDigest(session)
    mutableTool.description = 'v2'
    const digest2 = computeToolsDigest(session)
    expect(digest2).not.toBe(digest1)

    mutableTools.push({
      name: 'write_file',
      description: 'write',
      parameters: { type: 'object' },
    })
    const digest3 = computeToolsDigest(session)
    expect(digest3).not.toBe(digest2)

    // 2. Shallow-frozen array whose elements/parameters remain mutable
    const nestedProp = { type: 'string' }
    const shallowTool: ToolSchema = {
      name: 'edit_file',
      description: 'shallow-v1',
      parameters: { type: 'object', properties: { target: nestedProp } },
    }
    const shallowTools: ToolSchema[] = [shallowTool]
    Object.freeze(shallowTools)
    expect(Object.isFrozen(shallowTools)).toBe(true)
    expect(isDeepFrozen(shallowTools)).toBe(false)

    headerSpy.mockReturnValue({
      config: { provider: MODEL, model: MODEL },
      tools: shallowTools,
    })

    const shallowDigest1 = computeToolsDigest(session)
    shallowTool.description = 'shallow-v2'
    const shallowDigest2 = computeToolsDigest(session)
    expect(shallowDigest2).not.toBe(shallowDigest1)

    nestedProp.type = 'number'
    const shallowDigest3 = computeToolsDigest(session)
    expect(shallowDigest3).not.toBe(shallowDigest2)

    // 3. Real session requestHeader() tools are deeply frozen and cacheable
    headerSpy.mockRestore()
    const realTools = session.requestHeader()?.tools
    expect(realTools).toBeDefined()
    expect(isDeepFrozen(realTools)).toBe(true)
    const frozenDigest1 = computeToolsDigest(session)
    const frozenDigest2 = computeToolsDigest(session)
    expect(frozenDigest1).not.toBe('no-tools')
    expect(frozenDigest2).toBe(frozenDigest1)
  })
})
