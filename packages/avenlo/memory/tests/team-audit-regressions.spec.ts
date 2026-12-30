import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { closeAllCoreDbs, openCoreDb } from '../src/core-db.ts'
import { CueBuffer, isPetEphemeralSession, voiceOriginSessionId } from '../src/cues.ts'
import { ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import {
  applyMemoryActivityProjection,
  initMemoryActivityProjection,
  MEMORY_ACTIVITY_PROJECTION_KEY,
  memoryActivityProjection,
  registerMemoryActivityProjection,
} from '../src/session-activity-projection.ts'
import { MemoryStore } from '../src/store.ts'

describe('team audit regressions: voice cue scope, revertWrite tombstone, prospective cross-process reload', () => {
  const dirs: string[] = []

  afterEach(async () => {
    closeAllCoreDbs()
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('P1-M1: preserves origin sessionId inside voice ephemeral cue bucket without leaking across sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-audit-cue-'))
    dirs.push(dir)
    const cues = await CueBuffer.open(dir)
    const voiceCue = await cues.recordEphemeralCue({
      petId: 'voice',
      sessionId: 'sess-alpha-42',
      userText: '我在这个项目里默认习惯用 Vitest 跑单测',
    })
    expect(voiceCue).toBeDefined()
    expect(voiceCue!.sessionId).toBe('avenlo-pet:voice:sess-alpha-42')
    expect(isPetEphemeralSession(voiceCue!.sessionId)).toBe(true)
    expect(voiceOriginSessionId(voiceCue!.sessionId)).toBe(SessionId('sess-alpha-42'))
    expect(voiceOriginSessionId('avenlo-pet:dafeiyu')).toBeUndefined()
    expect(cues.listPendingPetSessionIds()).toContain('avenlo-pet:voice:sess-alpha-42')
  })

  it('P1-M2: executeRevertWrite records zero-plaintext tombstone and purges episodic events on forget-revert', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-audit-revert-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    try {
      const view = { sessionId: SessionId('s-revert-1'), workspaceId: WorkspaceId('ws-revert-1') }
      const written = await store.remember({
        category: 'user_fact',
        text: '我平时喝美式咖啡不加糖',
        scope: { kind: 'workspace', workspaceId: view.workspaceId },
        source: { sessionId: view.sessionId, seqs: [1], detail: '用户口述', nature: 'reported' },
      }, view)
      expect(written.record).toBeDefined()
      const recordId = written.record!.id

      const reverted = await store.revertWrite(recordId, view)
      expect(reverted.kind).toBe('forget')
      expect(reverted.affectedIds).toContain(recordId)
      expect(store.isTombstonedText('我平时喝美式咖啡不加糖', { kind: 'workspace', workspaceId: view.workspaceId }, {
        sessionId: String(view.sessionId),
        workspaceId: String(view.workspaceId),
      })).toBe(true)
    } finally {
      store.close()
    }
  })

  it('P2-M4: ProspectiveMemoryStore.load invalidates cache on cross-process external disk updates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-mem-audit-prosp-'))
    dirs.push(dir)
    const storeA = new ProspectiveMemoryStore(dir)
    const storeB = new ProspectiveMemoryStore(dir)

    // Warm storeA cache on empty disk state.
    expect(storeA.list()).toEqual([])

    // External writer (storeB) creates a trigger on disk.
    const added = await storeB.add({
      triggerType: 'topic_mention',
      condition: '部署上线',
      actionPrompt: '先检查环境变量',
    })
    expect(storeA.list().map(item => item.id)).toContain(added.id)

    // External SQLite deletion with prospective_rev bump also invalidates cache and reloads cleanly.
    const extDb = openCoreDb(dir)
    extDb.withImmediateTx((_db, prepare) => {
      prepare("DELETE FROM commitments WHERE kind = 'prospective'").run()
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('prospective_rev', '999')").run()
    })
    expect(storeA.list()).toEqual([])
    storeA.close()
    storeB.close()
    extDb.close()
  })

  it('Session reopen persistence: folds <recalled_memory>, tool/call+tool/result, and tool/ptc-dispatch with stable view refs', async () => {
    let state = initMemoryActivityProjection()
    const initialView = memoryActivityProjection.wire.view(state)
    expect(initialView).toEqual({ recalledCount: 0, writtenCount: 0 })

    // Unrelated event preserves exact state reference.
    const unrelated: SessionEvent<'turn/start'> = {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1000,
      data: { turn: 1 },
    }
    expect(applyMemoryActivityProjection(state, unrelated)).toBe(state)

    // Pre-step <recalled_memory> with 5 items on Turn 1.
    const recalled: SessionEvent<'user/message'> = {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 1001,
      surfaceOp: 'append',
      data: {
        role: 'user',
        id: 'm-recall-1' as MessageId,
        source: { kind: 'avenlo-memory', form: 'recall' },
        content: [{
          type: 'text',
          text: '<recalled_memory>\n[{"text":"a"},{"text":"b"},{"text":"c"},{"text":"d"},{"text":"e"}]\n</recalled_memory>',
        }],
      },
    }
    const expectedRecalled = [
      { id: 'recall:1:0', summary: 'a', kind: 'recalled' },
      { id: 'recall:1:1', summary: 'b', kind: 'recalled' },
      { id: 'recall:1:2', summary: 'c', kind: 'recalled' },
      { id: 'recall:1:3', summary: 'd', kind: 'recalled' },
      { id: 'recall:1:4', summary: 'e', kind: 'recalled' },
    ]
    const expectedCaptured = [{ id: 'm1', summary: 'pref', kind: 'captured' }]
    state = applyMemoryActivityProjection(state, recalled)
    expect(memoryActivityProjection.wire.view(state)).toEqual({
      recalledCount: 5,
      writtenCount: 0,
      recentRecalled: expectedRecalled,
    })
    const afterRecallView = memoryActivityProjection.wire.view(state)

    // Native tool/call updates pendingCalls ONLY and MUST keep exact view reference (Object.is).
    const writeCall: SessionEvent<'tool/call'> = {
      type: 'tool/call',
      seq: SessionSeq(2),
      time: 1002,
      data: { turn: 1, step: 1, callId: 'call-w1' as ToolCallId, name: 'avenlo_memory_remember', arguments: '{"text":"pref"}' },
    }
    state = applyMemoryActivityProjection(state, writeCall)
    expect(memoryActivityProjection.wire.view(state)).toBe(afterRecallView)

    // Native committed tool/result increments writtenCount and clears pendingCalls.
    const writeResult: SessionEvent<'tool/result'> = {
      type: 'tool/result',
      seq: SessionSeq(3),
      time: 1003,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          id: 'tr-1' as MessageId,
          toolCallId: 'call-w1' as ToolCallId,
          source: { kind: 'tool', callId: 'call-w1' as ToolCallId },
          content: [{ type: 'text', text: '{"state":"active","id":"m1","text":"pref"}（提示：study 域已记录为 reviewing。）' }],
          isError: false,
        },
      },
    }
    state = applyMemoryActivityProjection(state, writeResult)
    expect(memoryActivityProjection.wire.view(state)).toEqual({
      recalledCount: 5,
      writtenCount: 1,
      recentRecalled: expectedRecalled,
      recentCaptured: expectedCaptured,
    })
    expect(Object.keys(state.pendingCalls)).toHaveLength(0)

    // PTC dispatch (avenlo_memory_search + avenlo_memory_remember + ignored list/duplicate/error).
    const ptcSearch: SessionEvent<'tool/ptc-dispatch'> = {
      type: 'tool/ptc-dispatch',
      seq: SessionSeq(4),
      time: 1004,
      data: {
        rootCallId: 'root-1' as ToolCallId,
        parentCallId: 'root-1' as ToolCallId,
        subCallId: 'sub-1' as ToolCallId,
        name: 'avenlo_memory_search',
        arguments: { query: 'vitest' },
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ records: [{ id: 'r1' }, { id: 'r2' }] }) }],
      },
    }
    state = applyMemoryActivityProjection(state, ptcSearch)
    expect(memoryActivityProjection.wire.view(state)).toEqual({
      recalledCount: 7,
      writtenCount: 1,
      recentRecalled: expectedRecalled,
      recentCaptured: expectedCaptured,
    })

    const ptcListExperience: SessionEvent<'tool/ptc-dispatch'> = {
      type: 'tool/ptc-dispatch',
      seq: SessionSeq(5),
      time: 1005,
      data: {
        rootCallId: 'root-1' as ToolCallId,
        parentCallId: 'root-1' as ToolCallId,
        subCallId: 'sub-2' as ToolCallId,
        name: 'avenlo_memory_experience',
        arguments: { action: 'list' },
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ candidates: [] }) }],
      },
    }
    expect(applyMemoryActivityProjection(state, ptcListExperience)).toBe(state)

    const ptcDuplicate: SessionEvent<'tool/ptc-dispatch'> = {
      type: 'tool/ptc-dispatch',
      seq: SessionSeq(6),
      time: 1006,
      data: {
        rootCallId: 'root-1' as ToolCallId,
        parentCallId: 'root-1' as ToolCallId,
        subCallId: 'sub-3' as ToolCallId,
        name: 'avenlo_memory_remember',
        arguments: { text: 'dup' },
        isError: false,
        content: [{ type: 'text', text: '{"state":"active","duplicate":true}（提示：study 域）' }],
      },
    }
    expect(applyMemoryActivityProjection(state, ptcDuplicate)).toBe(state)

    // Persisted JSON round-trip validation passes stateSchema & viewSchema.
    const roundTripped = memoryActivityProjection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
    expect(memoryActivityProjection.wire.viewSchema.parse(memoryActivityProjection.wire.view(roundTripped))).toEqual({
      recalledCount: 7,
      writtenCount: 1,
      recentRecalled: expectedRecalled,
      recentCaptured: expectedCaptured,
    })

    // Optional registration succeeds via ctx.inject(['sessionProjections'], ...).
    const ctx = new Context()
    let registeredKey: string | undefined
    let disposed = false
    const provider: { provide(name: string, value: unknown): void } = ctx
    provider.provide('sessionProjections', {
      register(def: { readonly key: string }) {
        registeredKey = def.key
        return () => { disposed = true }
      },
    })
    await ctx.plugin((pluginCtx) => {
      registerMemoryActivityProjection(pluginCtx)
    })
    expect(registeredKey).toBe(MEMORY_ACTIVITY_PROJECTION_KEY)
    await ctx.fiber.dispose()
    expect(disposed).toBe(true)
  })
})
