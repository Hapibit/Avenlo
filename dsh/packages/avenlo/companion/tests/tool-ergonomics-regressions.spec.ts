import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { classifyStepComplexity } from '../src/adaptive-routing.ts'
import { renderTaskContexts } from '../src/context.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { resolvePersonalTodoService } from '../src/personal-todo-service.ts'
import { CompanionStore } from '../src/store.ts'
import { registerCompanionTools } from '../src/tools.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'

const cleanups: Array<() => Promise<void>> = []
const TEST_DATE = '2026-11-13'

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
})

function unwrapJson(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value) || typeof result.value.result !== 'string') {
    throw new Error('missing tool JSON result')
  }
  return JSON.parse(result.value.result) as Record<string, unknown>
}

async function createCompanionHarness() {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 13, 10).getTime())
  const root = await mkdtemp(join(tmpdir(), 'avenlo-tool-ergo-'))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-tool-ergo-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const dbPath = join(root, 'avenlo-core.sqlite')
  const store = await CompanionStore.open(dbPath)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('companion-tool-ergo'), { provider: 'mock', model: 'mock' })
  await store.attachSession(agent.session.id)
  const todos = resolvePersonalTodoService(ctx, store.coreDb(), 'tool-ergo-test')
  cleanups.push(async () => { store.dispose() })
  ctx.reflect.provide('avenloPetTodos', todos)
  const lifetime = new AbortController()
  const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
  cleanups.push(async () => {
    lifetime.abort()
    bridge.dispose()
  })
  registerCompanionTools(agent.ctx, agent, store, () => {}, lifetime.signal, bridge)
  let seq = 0
  const call = (name: string, args: Record<string, unknown>) => executeSingleTool(ctx, {
    name,
    callId: ToolCallId(`ergo-${++seq}`),
    arguments: args,
    agent,
    signal: new AbortController().signal,
  })
  return { root, store, todos, call, ctx, agent }
}

describe('companion custom tool ergonomics regressions', () => {
  it('fixes diary-edit deadlock, relaxes fake-required dayplan/schedule fields, and normalizes snake/camel aliases', async () => {
    const h = await createCompanionHarness()

    // 1. schedule accepts snake_case wake_hour/sleep_hour & omits optional note;
    //    dayplan omits optional title/mood/location/detail/with + accepts day_type.
    const scheduleOut = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'schedule', wake_hour: 7.5, sleep_hour: 23 },
    }))
    expect(scheduleOut).toMatchObject({ saved: true, kind: 'schedule' })
    expect(h.store.lifeOverview(TEST_DATE).schedule).toMatchObject({ wakeHour: 7.5, sleepHour: 23, note: '' })

    // requestId camelCase alias normalizes to request_id (reaches generation bridge instead of invalid arguments).
    const badReqId = await h.call('avenlo_companion_life', {
      action: 'write',
      requestId: 'unknown-scheduled-req',
      command: { kind: 'diary', date: TEST_DATE, text: '测试别名' },
    })
    expect(badReqId.isError).toBe(true)
    expect(JSON.stringify(badReqId.content)).not.toContain('invalid arguments')

    const planOut = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: {
        kind: 'dayplan',
        date: TEST_DATE,
        day_type: 'workday',
        items: [
          { start: '09:00', end: '10:30', activity: '深度写作' },
          { start: '14:00', end: '15:00', activity: '散步放空' },
        ],
      },
    }))
    expect(planOut).toMatchObject({ saved: true, kind: 'dayplan' })
    const afterPlan = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'get',
      date: TEST_DATE,
      item_offset: 0,
      item_limit: 1,
    }))
    const today = afterPlan.today as {
      items: { items: Array<{ activity: string; location: string; detail: string; with: string }>; count: number }
    }
    expect(today.items.items).toHaveLength(1)
    expect(h.store.lifeOverview(TEST_DATE).today?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ activity: '深度写作', location: '虚拟小屋', detail: '', with: '' }),
    ]))

    // 2. promise accepts due_at snake_case alias (Unix ms) and returns created id.
    const promiseDue = Date.UTC(2026, 10, 14, 10, 0)
    const promiseOut = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'promise', text: '周末一起复盘', due_at: promiseDue },
    }))
    expect(promiseOut).toMatchObject({ saved: true, kind: 'promise' })
    expect(typeof promiseOut.id).toBe('string')
    expect(h.store.lifeOverview(TEST_DATE).promises).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: promiseOut.id, text: '周末一起复盘', dueAt: promiseDue }),
    ]))

    // 3. diary accepts mood_label alias and returns created id; diary-edit updates date+moodLabel via expectedDate/expectedMoodLabel.
    const diaryCreated = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'diary', date: TEST_DATE, text: '初稿日记', mood_label: '平静' },
    }))
    expect(diaryCreated).toMatchObject({ saved: true, kind: 'diary' })
    const entry = h.store.lifeOverview(TEST_DATE).diary[0]!
    expect(diaryCreated.id).toBe(entry.id)
    expect(entry.moodLabel).toBe('平静')

    const diaryEdited = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: {
        kind: 'diary-edit',
        id: entry.id,
        date: '2026-11-14',
        text: '修订后日记',
        moodLabel: '轻快',
        expectedText: '初稿日记',
        expectedDate: TEST_DATE,
        expectedMoodLabel: '平静',
      },
    }))
    expect(diaryEdited).toMatchObject({ saved: true, kind: 'diary-edit', id: entry.id })
    const updatedDiary = h.store.lifeOverview('2026-11-14').diary.find(d => d.id === entry.id)
    expect(updatedDiary).toMatchObject({ date: '2026-11-14', text: '修订后日记', moodLabel: '轻快' })

    // 4. Passing read query `date` at top level of `write` returns actionable hint mentioning `command`.
    const badWrite = await h.call('avenlo_companion_life', {
      action: 'write',
      date: TEST_DATE,
      command: { kind: 'diary', date: TEST_DATE, text: '误传顶层date' },
    })
    expect(badWrite.isError).toBe(true)
    expect(JSON.stringify(badWrite.content)).toContain('command')

    // 5. B4 + ISO-8601 coercion: timezone-qualified ISO-8601 strings coerce cleanly to Unix ms,
    //    while timezone-less strings, invalid types, and dual-key conflicts fail with actionable format examples!
    const isoUtcPromise = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'promise', text: 'ISO UTC 期限承诺', due_at: '2026-11-14T10:00:00Z' },
    }))
    expect(isoUtcPromise).toMatchObject({ saved: true, kind: 'promise' })
    expect(h.store.lifeOverview(TEST_DATE).promises).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'ISO UTC 期限承诺', dueAt: Date.UTC(2026, 10, 14, 10, 0, 0) }),
    ]))

    const isoOffsetPromise = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'promise', text: 'ISO 东八区期限承诺', dueAt: '2026-12-25T23:00:00+08:00' },
    }))
    expect(isoOffsetPromise).toMatchObject({ saved: true, kind: 'promise' })
    expect(h.store.lifeOverview(TEST_DATE).promises).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'ISO 东八区期限承诺', dueAt: Date.parse('2026-12-25T23:00:00+08:00') }),
    ]))

    const tzLessPromiseDue = await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'promise', text: '无时区拒绝', due_at: '2026-11-14T10:00:00' },
    })
    expect(tzLessPromiseDue.isError).toBe(true)
    expect(JSON.stringify(tzLessPromiseDue.content)).toContain('2026-12-25T23:00:00+08:00')

    const missingReviewPeriod = await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'review', date: TEST_DATE, text: '缺周期' },
    })
    expect(missingReviewPeriod.isError).toBe(true)
    const missingReviewText = missingReviewPeriod.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(missingReviewText).toContain('kind="review"')
    expect(missingReviewText).toContain('daily / weekly / monthly')

    const dualAliasConflict = await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'promise', text: '冲突双键', dueAt: promiseDue, due_at: promiseDue + 1000 },
    })
    expect(dualAliasConflict.isError).toBe(true)
    const badRequestId = await h.call('avenlo_companion_life', {
      action: 'write',
      requestId: 123,
      command: { kind: 'diary', date: TEST_DATE, text: '错误 requestId 类型' },
    })
    expect(badRequestId.isError).toBe(true)

    // 6. B6: Editing a diary created WITHOUT moodLabel to add moodLabel works without expectedMoodLabel.
    unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: { kind: 'diary', date: TEST_DATE, text: '无初始心情日记' },
    }))
    const blankMoodEntry = h.store.lifeOverview(TEST_DATE).diary.find(d => d.text === '无初始心情日记')!
    expect(blankMoodEntry.moodLabel).toBe('')
    const addedMoodEdit = unwrapJson(await h.call('avenlo_companion_life', {
      action: 'write',
      command: {
        kind: 'diary-edit',
        id: blankMoodEntry.id,
        date: TEST_DATE,
        text: '无初始心情日记（补心情）',
        moodLabel: '开心',
        expectedText: '无初始心情日记',
      },
    }))
    expect(addedMoodEdit).toMatchObject({ saved: true, kind: 'diary-edit' })
    expect(h.store.lifeOverview(TEST_DATE).diary.find(d => d.id === blankMoodEntry.id)?.moodLabel).toBe('开心')

    // 7. P2: avenlo_companion_profile_set rejects unknown keys and empty updates instead of returning cancelled.
    const unknownProfileKey = await h.call('avenlo_companion_profile_set', { tone: 'playful' })
    expect(unknownProfileKey.isError).toBe(true)
    const emptyProfileUpdate = await h.call('avenlo_companion_profile_set', {})
    expect(emptyProfileUpdate.isError).toBe(true)

    // 8. Tool schemas expose clean string types (no oneOf) and clear vitals vs body boundary.
    const lifeDef = h.agent.ctx.tools.get('avenlo_companion_life', h.agent)
    const lifeParams = lifeDef?.parameters as {
      properties?: { command?: { properties?: { dueAt?: Record<string, unknown> } } }
    } | undefined
    const lifeDueAtProp = lifeParams?.properties?.command?.properties?.dueAt
    expect(lifeDueAtProp?.['type']).toBe('string')
    expect(lifeDueAtProp?.['oneOf']).toBeUndefined()
    const todoDef = h.agent.ctx.tools.get('avenlo_companion_todo', h.agent)
    const todoDueAtProp = (todoDef?.parameters as { properties?: { due_at?: Record<string, unknown> } } | undefined)?.properties?.due_at
    expect(todoDueAtProp?.['type']).toBe('string')
    expect(todoDueAtProp?.['oneOf']).toBeUndefined()
    expect(h.agent.ctx.tools.get('avenlo_companion_vitals', h.agent)?.description).toContain('avenlo_companion_body')
    expect(h.agent.ctx.tools.get('avenlo_companion_body', h.agent)?.description).toContain('avenlo_companion_vitals')
  })

  it('accepts camelCase aliases matching list() output on avenlo_companion_todo', async () => {
    const h = await createCompanionHarness()
    const dueMs = Date.UTC(2026, 10, 14, 10, 0)
    const badDue = await h.call('avenlo_companion_todo', {
      action: 'add',
      text: '误传无时区字符串期限',
      dueAt: '2026-11-14',
    })
    expect(badDue.isError).toBe(true)
    expect(JSON.stringify(badDue.content)).toContain('2026-12-25T23:00:00+08:00')

    const tzLessTodoDue = await h.call('avenlo_companion_todo', {
      action: 'add',
      text: '无时区日期时间拒绝',
      due_at: '2026-12-25T23:00:00',
    })
    expect(tzLessTodoDue.isError).toBe(true)
    expect(JSON.stringify(tzLessTodoDue.content)).toContain('2026-12-25T23:00:00+08:00')

    const missingTodoText = await h.call('avenlo_companion_todo', { action: 'add' })
    expect(missingTodoText.isError).toBe(true)
    const missingTodoMsg = missingTodoText.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(missingTodoMsg).toContain('action="add"')
    expect(missingTodoMsg).toContain('text')

    const isoTodoAdded = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'add',
      text: '带东八区时区的待办',
      due_at: '2026-12-25T23:00:00+08:00',
    }))
    expect(isoTodoAdded).toMatchObject({
      text: '带东八区时区的待办',
      dueAt: Date.parse('2026-12-25T23:00:00+08:00'),
      done: false,
    })

    const isoUtcTodoUpdated = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'update',
      id: isoTodoAdded.id,
      due_at: '2026-12-26T01:30:00Z',
      expected_updated_at: isoTodoAdded.updatedAt,
    }))
    expect(isoUtcTodoUpdated).toMatchObject({
      id: isoTodoAdded.id,
      dueAt: Date.UTC(2026, 11, 26, 1, 30, 0),
    })

    const unknownTodoKey = await h.call('avenlo_companion_todo', {
      action: 'add',
      text: '含未知字段',
      title: 'extra',
    })
    expect(unknownTodoKey.isError).toBe(true)

    const added = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'add',
      text: '整理会议纪要',
      dueAt: dueMs,
    }))
    expect(added).toMatchObject({ text: '整理会议纪要', dueAt: dueMs, done: false })

    // B5: non-boolean clearDue and empty clear_due:false must fail; due_at + clear_due:false must succeed.
    const badClearDue = await h.call('avenlo_companion_todo', {
      action: 'update',
      id: added.id,
      text: '整理会议纪要 v2',
      clearDue: 'true',
      expectedUpdatedAt: added.updatedAt,
    })
    expect(badClearDue.isError).toBe(true)
    const noopClearFalse = await h.call('avenlo_companion_todo', {
      action: 'update',
      id: added.id,
      clear_due: false,
      expectedUpdatedAt: added.updatedAt,
    })
    expect(noopClearFalse.isError).toBe(true)
    const withFalseAndDue = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'update',
      id: added.id,
      due_at: dueMs + 3_600_000,
      clear_due: false,
      expectedUpdatedAt: added.updatedAt,
    }))
    expect(withFalseAndDue).toMatchObject({ id: added.id, dueAt: dueMs + 3_600_000 })

    const updated = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'update',
      id: added.id,
      done: true,
      clearDue: true,
      expectedUpdatedAt: withFalseAndDue.updatedAt,
    }))
    expect(updated).toMatchObject({ id: added.id, done: true, dueAt: null })

    const removed = unwrapJson(await h.call('avenlo_companion_todo', {
      action: 'remove',
      id: added.id,
      expectedUpdatedAt: updated.updatedAt,
    }))
    expect(removed).toEqual({ removed: 1 })
  })

  it('routes real lightweight tool names in adaptive-routing and includes action="get" in renderTaskContexts readMore', () => {
    // Explicit companion greeting + lightweight tool continuation stays light ('low').
    const recentNoteStep = classifyStepComplexity({
      userText: '早安，陪我聊聊',
      step: 2,
      turnToolNames: ['avenlo_recent_note'],
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_recent_note'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })
    expect(recentNoteStep.tier).toBe('light')

    const petGetStep = classifyStepComplexity({
      userText: '抱抱，今天好累',
      step: 2,
      turnToolNames: ['avenlo_pet_get'],
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_pet_get'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })
    expect(petGetStep.tier).toBe('light')

    // Ordinary short non-greeting queries stay at default medium ('high') without blanket <=160 downgrade.
    const ordinaryLookup = classifyStepComplexity({
      userText: '帮我看看刚才记的便签',
      step: 2,
      turnToolNames: ['avenlo_recent_note'],
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_recent_note'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })
    expect(ordinaryLookup.tier).toBe('medium')

    const rendered = JSON.parse(renderTaskContexts([])) as { readMore?: string }
    expect(rendered.readMore).toContain('avenlo_companion_life(action="get")')
    expect(rendered.readMore).toContain('avenlo_companion_body(action="get")')
  })
})
