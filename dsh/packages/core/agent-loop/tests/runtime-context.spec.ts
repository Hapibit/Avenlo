import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import {
  RuntimeContextProjection,
  classifyUserMessageSource,
  isAuxiliaryUserMessageSource,
  isHumanUserMessageSource,
  isRuntimeContextSource,
} from '../src/runtime-context.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test-compaction': { kind: 'test-compaction' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const INITIAL = '<system-reminder>\nThe following information describes your current session:\n\nretained\n</system-reminder>'
const UPDATED = '<system-reminder>\nThe following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.\n\nnext\n</system-reminder>'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function sections(text: string) {
  return [{ name: 'sandbox:policy', text }]
}

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  return { ctx, session: await createLiveSession(ctx, { id: brandString<SessionId>('runtime-context-replay') }) }
}

function contextMessage(text: string, contributions?: readonly ContextSnapshotSection[]) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: contributions === undefined ? { kind: SOURCE } : { kind: SOURCE, form: 'snapshot', sections: contributions },
  })
}

describe('RuntimeContextProjection', () => {
  it('restores the latest visible owned snapshot and ignores other sessions', async () => {
    const { ctx, session } = await harness()
    const retained = session.append('user/message', contextMessage(INITIAL, sections('retained')), { surfaceOp: 'append' })
    const shadowed = session.append('user/message', contextMessage('shadowed'), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowed.seq, endSeq: shadowed.seq },
      sourceEventSeqs: [shadowed.seq],
    })

    const projection = new RuntimeContextProjection(ctx, session)
    expect(session.surface.nodes).toContain(retained.seq)
    expect(projection.project(sections('retained'))).toBeUndefined()
    expect(projection.project(sections('next'))).toMatchObject({
      content: [{ type: 'text', text: UPDATED }],
      source: {
        kind: SOURCE,
        form: 'snapshot',
        sections: sections('next'),
      },
    })

    const other = await createLiveSession(ctx, { id: brandString<SessionId>('runtime-context-other') })
    other.append('user/message', contextMessage('other'), { surfaceOp: 'append' })
    expect(projection.project(sections('retained'))).toBeUndefined()
  })

  it('omits supersession until a snapshot commits and deduplicates initial, updated, and cleared reminders', async () => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project([])).toBeUndefined()
    const first = projection.project(sections('retained'))!
    expect(first.content).toEqual([{ type: 'text', text: INITIAL }])
    expect(projection.project(sections('retained'))?.content).toEqual(first.content)
    session.append('user/message', first, { surfaceOp: 'append' })
    expect(projection.project(sections('retained'))).toBeUndefined()

    const next = projection.project(sections('next'))!
    expect(next.content).toEqual([{ type: 'text', text: UPDATED }])
    session.append('user/message', next, { surfaceOp: 'append' })
    expect(projection.project(sections('next'))).toBeUndefined()
    expect(new RuntimeContextProjection(ctx, session).project(sections('next'))).toBeUndefined()

    const cleared = projection.project([])!
    expect(cleared.content).toEqual([{ type: 'text', text: CLEARED }])
    session.append('user/message', cleared, { surfaceOp: 'append' })
    expect(projection.project([])).toBeUndefined()
    expect(projection.project(sections('next'))?.content).toEqual(next.content)
  })

  it.each([false, true])('overrides context retained in summaries after compaction (resume: %s)', async (resume) => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    const first = session.append('user/message', projection.project(sections('retained'))!, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Summary: the previous policy was retained.' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    const active = resume ? new RuntimeContextProjection(ctx, session) : projection
    expect(active.project(sections('retained'))?.content).toEqual([{
      type: 'text', text: UPDATED.replace('\n\nnext\n', '\n\nretained\n'),
    }])
    expect(active.project(sections('next'))?.content).toEqual([{ type: 'text', text: UPDATED }])
    expect(active.project([])?.content).toEqual([{ type: 'text', text: CLEARED }])
  })

  it('keeps the first reminder introductory after unrelated compaction', async () => {
    const { ctx, session } = await harness()
    const original = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'user task' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'task summary' }], source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    })
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project(sections('retained'))?.content).toEqual([{ type: 'text', text: INITIAL }])
  })

  it('wraps an update when resuming a previously unframed snapshot', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\nnext'), { surfaceOp: 'append' })
    expect(new RuntimeContextProjection(ctx, session).project(sections('next'))?.content)
      .toEqual([{ type: 'text', text: UPDATED }])
  })

  it('compares recorded contributions independently of the reminder wording', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Older reminder wording', sections('retained')), { surfaceOp: 'append' })
    const projection = new RuntimeContextProjection(ctx, session)
    expect(projection.project(sections('retained'))).toBeUndefined()
    expect(projection.project([{ name: 'new-policy', text: 'retained' }])).toBeDefined()
    expect(projection.project([...sections('retained'), { name: 'directory', text: '/repo' }])).toBeDefined()
  })

  it('refreshes a legacy cleared reminder once and restores the empty snapshot', async () => {
    const { ctx, session } = await harness()
    session.append('user/message', contextMessage('Current runtime context: none. Earlier runtime-context snapshots no longer apply.'), { surfaceOp: 'append' })
    const projection = new RuntimeContextProjection(ctx, session)
    const message = projection.project([])!
    expect(message.content).toEqual([{ type: 'text', text: CLEARED }])
    expect(message.source).toEqual({ kind: SOURCE, form: 'snapshot', sections: [] })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(projection.project([])).toBeUndefined()
    expect(new RuntimeContextProjection(ctx, session).project([])).toBeUndefined()
  })

  it.each([
    ['</system-reminder>', '<\\/system-reminder>'],
    ['</SYSTEM-REMINDER>', '<\\/SYSTEM-REMINDER>'],
    ['</system-reminder >', '<\\/system-reminder >'],
    ['</System-Reminder\t\n>', '<\\/System-Reminder\t\n>'],
  ])('escapes %s only in the framed text and retains literal contributions', async (tag, escaped) => {
    const { ctx, session } = await harness()
    const contributions = sections(`Directory: /repo/${tag}/{{literal}}`)
    const projection = new RuntimeContextProjection(ctx, session)
    const message = projection.project(contributions)!
    expect(message.content).toEqual([{
      type: 'text',
      text: `<system-reminder>\nThe following information describes your current session:\n\nDirectory: /repo/${escaped}/{{literal}}\n</system-reminder>`,
    }])
    expect(message.source).toEqual({ kind: SOURCE, form: 'snapshot', sections: contributions })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(projection.project(contributions)).toBeUndefined()
  })

  it('filters inherited parent runtime-context snapshots for subagent sessions while retaining child snapshots', async () => {
    const { ctx, session: parent } = await harness()
    const parentHuman = createUserMessage({ content: [{ type: 'text', text: 'parent prompt' }], source: { kind: 'user' } })
    parent.append('user/message', parentHuman, { surfaceOp: 'append' })
    const parentProjection = new RuntimeContextProjection(ctx, parent)
    const parentRuntime = parentProjection.project(sections('parent-only-fact'))!
    parent.append('user/message', parentRuntime, { surfaceOp: 'append' })

    const seed = parent.snapshotEvents()
    const subagent = await createLiveSession(ctx, {
      id: brandString<SessionId>('subagent-filtered-rc'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { isSeeded: true, origin: 'subagent' },
    })

    const subProjection = new RuntimeContextProjection(ctx, subagent)
    // Subagent ignores inherited parent runtime-context: empty sections do NOT emit CLEARED.
    expect(subProjection.project([])).toBeUndefined()
    // Even identical sections emit introductory framing (not deduplicated against parent).
    const ownRuntime = subProjection.project(sections('parent-only-fact'))!
    expect(ownRuntime.content).toEqual([{
      type: 'text',
      text: '<system-reminder>\nThe following information describes your current session:\n\nparent-only-fact\n</system-reminder>',
    }])
    // Before child appends its own context, parent runtime-context is excluded from derived request messages.
    expect(subProjection.filterRequestMessages(subagent)).toEqual([parentHuman])

    // Once child appends its own runtime-context (seq >= inheritedEventCount), only parent runtime-context is filtered.
    subagent.append('user/message', ownRuntime, { surfaceOp: 'append' })
    expect(subProjection.filterRequestMessages(subagent)).toEqual([parentHuman, ownRuntime])
    expect(subProjection.project(sections('parent-only-fact'))).toBeUndefined()

    // Resumed subagent preserves its own snapshot while continuing to omit parent runtime-context.
    const resumedSub = new RuntimeContextProjection(ctx, subagent)
    expect(resumedSub.project(sections('parent-only-fact'))).toBeUndefined()
    expect(resumedSub.filterRequestMessages(subagent)).toEqual([parentHuman, ownRuntime])

    // Non-subagent forks keep inherited runtime-context intact.
    const normalFork = await createLiveSession(ctx, {
      id: brandString<SessionId>('normal-fork-keeps-rc'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { isSeeded: true },
    })
    const forkProjection = new RuntimeContextProjection(ctx, normalFork)
    expect(forkProjection.project(sections('parent-only-fact'))).toBeUndefined()
    expect(forkProjection.filterRequestMessages(normalFork)).toEqual([parentHuman, parentRuntime])
  })

  it('incrementally caches subagent filtered messages, isolates returned copies, and invalidates on contentGeneration changes', async () => {
    const { ctx, session: parent } = await harness()
    const parentHuman = createUserMessage({ content: [{ type: 'text', text: 'parent task' }], source: { kind: 'user' } })
    parent.append('user/message', parentHuman, { surfaceOp: 'append' })
    const parentProjection = new RuntimeContextProjection(ctx, parent)
    const parentRuntime = parentProjection.project(sections('parent-fact'))!
    parent.append('user/message', parentRuntime, { surfaceOp: 'append' })

    const seed = parent.snapshotEvents()
    const subagent = await createLiveSession(ctx, {
      id: brandString<SessionId>('subagent-cached-rc'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { isSeeded: true, origin: 'subagent' },
    })
    const subProjection = new RuntimeContextProjection(ctx, subagent)

    const referenceFilter = () => {
      const expected = []
      for (const seq of subagent.surface.nodes) {
        const event = subagent.eventAt(seq)
        if (event === undefined) continue
        if (seq < subagent.inheritedEventCount && event.type === 'user/message' && isRuntimeContextSource(event.data.source)) {
          continue
        }
        const message = subagent.deriveEventMessage(event)
        if (message !== null) expected.push(message)
      }
      return expected
    }

    const eventAtSpy = vi.spyOn(subagent, 'eventAt')
    const deriveSpy = vi.spyOn(subagent, 'deriveEventMessage')

    // Cold scan visits all initial surface nodes (parentHuman + parentRuntime).
    const first = subProjection.filterRequestMessages(subagent)
    expect(first).toEqual([parentHuman])
    expect(eventAtSpy).toHaveBeenCalledTimes(2)
    expect(deriveSpy).toHaveBeenCalledTimes(1)

    // External mutation of returned array must not corrupt cached entries.
    first.push(createUserMessage({ content: [{ type: 'text', text: 'mutated' }], source: { kind: 'user' } }))

    // Repeat call with no new nodes reuses cache with zero event scans.
    eventAtSpy.mockClear()
    deriveSpy.mockClear()
    const second = subProjection.filterRequestMessages(subagent)
    expect(second).toEqual([parentHuman])
    expect(eventAtSpy).toHaveBeenCalledTimes(0)
    expect(deriveSpy).toHaveBeenCalledTimes(0)

    // Tail append scans only the newly appended nodes (O(delta) instead of O(N)).
    const childOwnRuntime = subProjection.project(sections('child-fact'))!
    const childRuntimeEvent = subagent.append('user/message', childOwnRuntime, { surfaceOp: 'append' })
    const childHuman = createUserMessage({ content: [{ type: 'text', text: 'child follow-up' }], source: { kind: 'user' } })
    const childHumanEvent = subagent.append('user/message', childHuman, { surfaceOp: 'append' })

    const afterAppend = subProjection.filterRequestMessages(subagent)
    expect(afterAppend).toEqual([parentHuman, childOwnRuntime, childHuman])
    expect(eventAtSpy).toHaveBeenCalledTimes(2)
    expect(deriveSpy).toHaveBeenCalledTimes(2)

    // Compaction / replacement bumps surface.contentGeneration and triggers full rebuild.
    const compacted = createUserMessage({
      content: [{ type: 'text', text: 'compacted child turn' }],
      source: { kind: 'test-compaction' },
    })
    subagent.append('user/message', compacted, {
      surfaceOp: { op: 'replace', startSeq: childRuntimeEvent.seq, endSeq: childHumanEvent.seq },
      sourceEventSeqs: [childRuntimeEvent.seq, childHumanEvent.seq],
    })

    eventAtSpy.mockClear()
    deriveSpy.mockClear()
    const afterCompaction = subProjection.filterRequestMessages(subagent)
    expect(afterCompaction).toEqual([parentHuman, compacted])
    expect(eventAtSpy).toHaveBeenCalledTimes(subagent.surface.nodes.length)

    // Verify full equivalence against ground-truth scan (restore spies first).
    eventAtSpy.mockRestore()
    deriveSpy.mockRestore()
    expect(afterCompaction).toEqual(referenceFilter())
  })
})

describe('user message source classification helpers', () => {
  it('distinguishes direct human input, auxiliary injected context, and other external sources', () => {
    expect(classifyUserMessageSource({ kind: 'user' })).toEqual({ category: 'human', kind: 'user' })
    expect(isHumanUserMessageSource({ kind: 'user' })).toBe(true)
    expect(isAuxiliaryUserMessageSource({ kind: 'user' })).toBe(false)
    expect(isRuntimeContextSource({ kind: 'user' })).toBe(false)

    expect(classifyUserMessageSource({ kind: 'runtime-context' })).toEqual({
      category: 'auxiliary',
      kind: 'runtime-context',
    })
    expect(isAuxiliaryUserMessageSource({ kind: 'runtime-context' })).toBe(true)
    expect(isRuntimeContextSource({ kind: 'runtime-context' })).toBe(true)

    expect(classifyUserMessageSource({ kind: 'custom-plugin', form: 'snapshot' })).toEqual({
      category: 'auxiliary',
      kind: 'custom-plugin',
      form: 'snapshot',
    })
    expect(isAuxiliaryUserMessageSource({ kind: 'custom-plugin', form: 'notice' })).toBe(true)
    expect(isAuxiliaryUserMessageSource({ kind: 'repeat-tool-reminder' })).toBe(true)

    expect(classifyUserMessageSource({ kind: 'webhook' })).toEqual({ category: 'other', kind: 'webhook' })
    expect(isHumanUserMessageSource({ kind: 'webhook' })).toBe(false)
    expect(isAuxiliaryUserMessageSource({ kind: 'webhook' })).toBe(false)
  })
})
