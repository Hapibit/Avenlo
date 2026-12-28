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

  it('emits per-section incremental deltas so an unchanged large section is never resent', async () => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    const largeSectionA: ContextSnapshotSection = {
      name: 'sectionA',
      text: `LARGE_BASELINE_MARKER\n${'A'.repeat(4096)}`,
    }
    const sectionBv1: ContextSnapshotSection = { name: 'sectionB', text: 'status: v1' }
    const sectionBv2: ContextSnapshotSection = { name: 'sectionB', text: 'status: v2' }

    // First turn in epoch emits the full baseline containing both sectionA and sectionB.
    const baseline = projection.project([largeSectionA, sectionBv1])!
    expect(baseline.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [largeSectionA, sectionBv1],
    })
    const baselineText = baseline.content[0]?.type === 'text' ? baseline.content[0].text : ''
    expect(baselineText).toContain('LARGE_BASELINE_MARKER')
    expect(baselineText).toContain('status: v1')
    session.append('user/message', baseline, { surfaceOp: 'append' })

    // Identical sections emit nothing.
    expect(projection.project([largeSectionA, sectionBv1])).toBeUndefined()

    // Changing only sectionB emits a delta containing ONLY sectionB (zero repetition of 4KB sectionA).
    const delta = projection.project([largeSectionA, sectionBv2])!
    expect(delta).toBeDefined()
    expect(delta.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionBv2],
    })
    const deltaText = delta.content[0]?.type === 'text' ? delta.content[0].text : ''
    expect(deltaText).toContain('status: v2')
    expect(deltaText).not.toContain('LARGE_BASELINE_MARKER')
    expect(deltaText.length).toBeLessThan(512)

    // Uncommitted proposal must not advance projection state.
    expect(projection.project([largeSectionA, sectionBv2])?.content).toEqual(delta.content)

    session.append('user/message', delta, { surfaceOp: 'append' })
    expect(projection.project([largeSectionA, sectionBv2])).toBeUndefined()

    // Resumed projection reconstructs the effective baseline + delta state accurately.
    const resumed = new RuntimeContextProjection(ctx, session)
    expect(resumed.project([largeSectionA, sectionBv2])).toBeUndefined()

    const sectionBv3: ContextSnapshotSection = { name: 'sectionB', text: 'status: v3' }
    const resumedDelta = resumed.project([largeSectionA, sectionBv3])!
    expect(resumedDelta.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionBv3],
    })
    const resumedDeltaText = resumedDelta.content[0]?.type === 'text' ? resumedDelta.content[0].text : ''
    expect(resumedDeltaText).toContain('status: v3')
    expect(resumedDeltaText).not.toContain('LARGE_BASELINE_MARKER')

    // session.deriveMessages() remains intact and contains both baseline and delta messages.
    expect(session.deriveMessages()).toEqual([baseline, delta])
  })

  it('tracks section removal and restoration accurately without resending unchanged sections', async () => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    const sectionA: ContextSnapshotSection = {
      name: 'sectionA',
      text: `STABLE_SECTION_A_${'X'.repeat(2048)}`,
    }
    const sectionB: ContextSnapshotSection = { name: 'sectionB', text: 'ephemeral-flag: on' }

    const baseline = projection.project([sectionA, sectionB])!
    session.append('user/message', baseline, { surfaceOp: 'append' })

    // Removing sectionB (omitted from active list) emits a removal delta without repeating sectionA.
    const removal = projection.project([sectionA])!
    expect(removal).toBeDefined()
    expect(removal.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [{ name: 'sectionB', text: '' }],
    })
    const removalText = removal.content[0]?.type === 'text' ? removal.content[0].text : ''
    expect(removalText).toContain('sectionB')
    expect(removalText).not.toContain('STABLE_SECTION_A_')
    session.append('user/message', removal, { surfaceOp: 'append' })

    // Staying without sectionB (omitted or emptied to '') emits nothing, including after resume.
    expect(projection.project([sectionA])).toBeUndefined()
    expect(projection.project([sectionA, { name: 'sectionB', text: '' }])).toBeUndefined()
    const resumedAfterRemoval = new RuntimeContextProjection(ctx, session)
    expect(resumedAfterRemoval.project([sectionA])).toBeUndefined()

    // Restoring sectionB with its original value re-emits ONLY sectionB.
    const restored = resumedAfterRemoval.project([sectionA, sectionB])!
    expect(restored).toBeDefined()
    expect(restored.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionB],
    })
    const restoredText = restored.content[0]?.type === 'text' ? restored.content[0].text : ''
    expect(restoredText).toContain('ephemeral-flag: on')
    expect(restoredText).not.toContain('STABLE_SECTION_A_')
    session.append('user/message', restored, { surfaceOp: 'append' })

    expect(projection.project([sectionA, sectionB])).toBeUndefined()
    expect(new RuntimeContextProjection(ctx, session).project([sectionA, sectionB])).toBeUndefined()
  })

  it.each([false, true])('re-emits a full baseline after compaction replaces the epoch baseline (resume: %s)', async (resume) => {
    const { ctx, session } = await harness()
    const projection = new RuntimeContextProjection(ctx, session)
    const sectionA: ContextSnapshotSection = { name: 'sectionA', text: 'LARGE_A_BODY' }
    const sectionBv1: ContextSnapshotSection = { name: 'sectionB', text: 'v1' }
    const sectionBv2: ContextSnapshotSection = { name: 'sectionB', text: 'v2' }

    const baselineEvent = session.append('user/message', projection.project([sectionA, sectionBv1])!, { surfaceOp: 'append' })
    const deltaEvent = session.append('user/message', projection.project([sectionA, sectionBv2])!, { surfaceOp: 'append' })

    // Compact only the baseline (leaving the later delta orphaned on surface): epoch baseline is lost.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Compacted earlier turns.' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: baselineEvent.seq, endSeq: baselineEvent.seq },
      sourceEventSeqs: [baselineEvent.seq],
    })
    expect(session.surface.nodes).toContain(deltaEvent.seq)

    const active = resume ? new RuntimeContextProjection(ctx, session) : projection
    const rebuilt = active.project([sectionA, sectionBv2])!
    expect(rebuilt).toBeDefined()
    expect(rebuilt.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionA, sectionBv2],
    })
    const rebuiltText = rebuilt.content[0]?.type === 'text' ? rebuilt.content[0].text : ''
    expect(rebuiltText).toContain('replaces earlier versions of this context')
    expect(rebuiltText).toContain('LARGE_A_BODY')
    expect(rebuiltText).toContain('v2')

    // After committing the rebuilt full baseline, subsequent changes resume incremental diffs.
    session.append('user/message', rebuilt, { surfaceOp: 'append' })
    expect(active.project([sectionA, sectionBv2])).toBeUndefined()
    const sectionBv3: ContextSnapshotSection = { name: 'sectionB', text: 'v3' }
    const nextDelta = active.project([sectionA, sectionBv3])!
    expect(nextDelta.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionBv3],
    })
    const nextDeltaText = nextDelta.content[0]?.type === 'text' ? nextDelta.content[0].text : ''
    expect(nextDeltaText).not.toContain('LARGE_A_BODY')
  })

  it('preserves subagent seq < inheritedEventCount isolation across multi-section baselines and deltas', async () => {
    const { ctx, session: parent } = await harness()
    const parentHuman = createUserMessage({ content: [{ type: 'text', text: 'parent ask' }], source: { kind: 'user' } })
    parent.append('user/message', parentHuman, { surfaceOp: 'append' })

    const sectionA: ContextSnapshotSection = { name: 'sectionA', text: 'PARENT_LARGE_A' }
    const sectionBv1: ContextSnapshotSection = { name: 'sectionB', text: 'parent-v1' }
    const sectionBv2: ContextSnapshotSection = { name: 'sectionB', text: 'parent-v2' }
    const parentProjection = new RuntimeContextProjection(ctx, parent)
    const parentBaseline = parentProjection.project([sectionA, sectionBv1])!
    parent.append('user/message', parentBaseline, { surfaceOp: 'append' })
    const parentDelta = parentProjection.project([sectionA, sectionBv2])!
    parent.append('user/message', parentDelta, { surfaceOp: 'append' })

    const seed = parent.snapshotEvents()
    const subagent = await createLiveSession(ctx, {
      id: brandString<SessionId>('subagent-delta-isolation'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { isSeeded: true, origin: 'subagent' },
    })
    const subProjection = new RuntimeContextProjection(ctx, subagent)

    // Subagent ignores both inherited baseline and inherited delta.
    expect(subProjection.filterRequestMessages(subagent)).toEqual([parentHuman])
    const childBaseline = subProjection.project([sectionA, sectionBv2])!
    expect(childBaseline.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionA, sectionBv2],
    })
    subagent.append('user/message', childBaseline, { surfaceOp: 'append' })

    // Subagent's own subsequent turn emits an incremental delta without repeating sectionA.
    const sectionBv3: ContextSnapshotSection = { name: 'sectionB', text: 'child-v3' }
    const childDelta = subProjection.project([sectionA, sectionBv3])!
    expect(childDelta.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionBv3],
    })
    subagent.append('user/message', childDelta, { surfaceOp: 'append' })
    expect(subProjection.filterRequestMessages(subagent)).toEqual([parentHuman, childBaseline, childDelta])
    expect(new RuntimeContextProjection(ctx, subagent).project([sectionA, sectionBv3])).toBeUndefined()

    // Non-subagent fork inherits parent baseline + delta and continues incremental diffing without resending sectionA.
    const fork = await createLiveSession(ctx, {
      id: brandString<SessionId>('fork-delta-parity'),
      seed,
      inheritedEventCount: SessionLogOffset(seed.length),
      meta: { isSeeded: true },
    })
    const forkProjection = new RuntimeContextProjection(ctx, fork)
    expect(forkProjection.project([sectionA, sectionBv2])).toBeUndefined()
    const forkDelta = forkProjection.project([sectionA, sectionBv3])!
    expect(forkDelta.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [sectionBv3],
    })
    expect(forkProjection.filterRequestMessages(fork)).toEqual([parentHuman, parentBaseline, parentDelta])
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
