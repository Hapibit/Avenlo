import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, MessageSource, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { hasSameLanguageZeroOverlap, isRelatedReplacementTarget } from '../src/authority.ts'
import { memoryId } from '../src/durable.ts'
import { MemoryStore } from '../src/store.ts'
import { registerMemoryTools } from '../src/tools.ts'
import { MemoryHost } from '../src/approval.ts'
import type { MemoryRecord } from '../src/types.ts'
import { executeSingleTool } from './memory-test-helpers.ts'
import {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  detectPlainLanguageToolPrewarm,
} from '../../explain/src/tool-deferral-catalog.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
  }
}

class ToolDriverAdapter extends LlmAdapter {
  pending: { readonly name: string; readonly args: () => object } | undefined
  private serial = 0

  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.pending
    this.pending = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`poteto-v2-${String(++this.serial)}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function createFixture(options: { readonly workspaceId?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-poteto-v2-mem-'))
  cleanups.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-poteto-v2-mem-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)

  let choice = '取消'
  let questionCount = 0
  ctx.on('user-questions/request', async (request) => {
    questionCount += 1
    return {
      answers: request.questions.map(question => ({ id: question.id, selected: [choice] })),
    }
  })

  const verifiedVoiceMap = new Map<string, string>()
  ctx.provide('avenloVoicePresence', {
    hasActiveCall: () => true,
    activeCallCount: () => 1,
    verifiedAsrTextForMessage: (sessionId: string, messageId: string) => verifiedVoiceMap.get(`${sessionId}:${messageId}`),
  })

  await ctx.plugin(memory)
  const adapter = new ToolDriverAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('poteto-v2-root'), { provider: 'mock', model: 'mock' })

  const workspaceId = options.workspaceId === undefined ? undefined : WorkspaceId(options.workspaceId)
  if (workspaceId !== undefined) {
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: workspaceId, sessionIds: [agent.session.id] }],
    } as never)
  }

  const send = async (
    text: string,
    toolName: string,
    args: object,
    sourceOverride?: MessageSource,
    verifiedVoiceText?: string,
  ) => {
    const defaultSource = { kind: 'user' as const, rpcId: `rpc-${String(agent.session.seq)}` }
    const source: MessageSource = sourceOverride ?? defaultSource
    const msg = createUserMessage({ content: [{ type: 'text', text }], source })
    if (verifiedVoiceText !== undefined) {
      verifiedVoiceMap.set(`${agent.session.id}:${msg.id}`, verifiedVoiceText)
    }
    adapter.pending = { name: toolName, args: () => args }
    agent.followup(msg)
    await agent.whenIdle()
    return agent.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message
  }

  const openStore = async () => {
    const store = await MemoryStore.open(join(root, 'avenlo'))
    cleanups.push(async () => { store.close() })
    return store
  }

  return {
    root,
    ctx,
    agent,
    loop,
    adapter,
    workspaceId,
    verifiedVoiceMap,
    send,
    openStore,
    view: workspaceId === undefined
      ? { sessionId: agent.session.id }
      : { sessionId: agent.session.id, workspaceId },
    questions: () => questionCount,
    choose: (value: string) => { choice = value },
  }
}

function makeRecord(overrides: Partial<MemoryRecord> & { readonly text: string }): MemoryRecord {
  return {
    id: memoryId('rec-base'),
    factId: memoryId('fact-base'),
    category: 'user_fact',
    scope: { kind: 'global' },
    source: { sessionId: SessionId('s-base'), seqs: [1], detail: '原话', nature: 'reported' },
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...overrides,
  }
}

describe('Poteto v2: formal memory write & correct root-cause regressions', () => {
  it('RC1: mounts avenlo_memory_remember & avenlo_memory_correct eagerly by default and broadens memory prewarm', () => {
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has(AVENLO_TOOLS_SEARCH_NAME)).toBe(true)
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has('avenlo_memory_search')).toBe(true)
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has('avenlo_memory_remember')).toBe(true)
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has('avenlo_memory_correct')).toBe(true)

    for (const phrase of [
      '帮我修改记忆，我搬到上海了',
      '更正记忆：我改喝乌龙茶了',
      '更新记忆里的偏好',
      '改一下记忆，以后叫我老陈',
      '写入正式记忆：本项目用 pnpm',
      '写入记忆：我喜欢简洁回复',
      '保存记忆：平时常驻深圳',
      '请忘记我喜欢美式咖啡',
      '帮我删掉记忆里那条旧地址',
    ]) {
      const prewarmed = detectPlainLanguageToolPrewarm(phrase)
      expect(prewarmed, phrase).toContain('avenlo_memory_forget')
      expect(prewarmed, phrase).toContain('avenlo_memory_index')
    }
  })

  it('RC2: treats verified avenlo-voice messages as owner for direct write/correct while still rejecting unverified voice and confirming sensitive facts', async () => {
    const h = await createFixture()

    // Unverified avenlo-voice MUST still be rejected with 0 popups.
    const unverifiedRes = await h.send(
      '[voice wrapper] 请记住我喜欢喝乌龙茶',
      'avenlo_memory_remember',
      { category: 'user_fact', text: '我喜欢喝乌龙茶', detail: '未核验语音', nature: 'reported' },
      { kind: 'avenlo-voice' },
    )
    expect(unverifiedRes?.isError).toBe(true)
    expect(h.questions()).toBe(0)

    // Verified avenlo-voice writes formal active memory directly without popup.
    const rememberRes = await h.send(
      '[voice summary wrapper]',
      'avenlo_memory_remember',
      { category: 'user_fact', text: '我喜欢喝乌龙茶', detail: '语音口述偏好', nature: 'reported', scope: 'global' },
      { kind: 'avenlo-voice' },
      '请记住我喜欢喝乌龙茶',
    )
    expect(rememberRes?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)
    const afterRemember = (await h.openStore()).listApproved(h.view)
    expect(afterRemember.map(r => r.text)).toEqual(['我喜欢喝乌龙茶'])

    // Verified avenlo-voice corrects existing memory directly without popup.
    const oldId = afterRemember[0]!.id
    const correctRes = await h.send(
      '[voice summary wrapper 2]',
      'avenlo_memory_correct',
      { category: 'user_fact', text: '我现在改喝茉莉花茶', detail: '语音更正饮品偏好', nature: 'reported', replaces: oldId },
      { kind: 'avenlo-voice' },
      '改一下那条记忆，我现在改喝茉莉花茶了',
    )
    expect(correctRes?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)
    expect((await h.openStore()).listApproved(h.view).map(r => r.text)).toEqual(['我现在改喝茉莉花茶'])

    // Verified avenlo-voice STILL forces confirmation for sensitive medical/financial content.
    h.choose('取消')
    const sensitiveRes = await h.send(
      '[voice summary wrapper 3]',
      'avenlo_memory_remember',
      { category: 'user_fact', text: '我有糖尿病', detail: '语音健康信息', nature: 'reported' },
      { kind: 'avenlo-voice' },
      '记住我有糖尿病',
    )
    expect(sensitiveRes?.isError).not.toBe(true)
    expect(h.questions()).toBe(1)
    expect(JSON.stringify(sensitiveRes)).toMatch(/cancelled[^a-z]+true/u)
  })

  it('RC3: auto-resolves the latest verified input in the current turn when source_seq is omitted across multiple/steered same-turn messages', async () => {
    const h = await createFixture()

    // Turn 1: seed an earlier input so inputs.length > 1 on Turn 2.
    await h.send('以后叫我小陈', 'avenlo_memory_remember', {
      category: 'user_fact', text: '以后叫我小陈', detail: '称呼', nature: 'reported',
    })
    expect(h.questions()).toBe(0)

    // Turn 2: queue two owner messages in the same turn (steered / batched), omitting source_seq.
    h.agent.inbox.append(
      'next-step',
      createUserMessage({
        content: [{ type: 'text', text: '对了，顺便问一句' }],
        source: { kind: 'user', rpcId: 'steer-first' },
      }),
    )
    const steeredRes = await h.send(
      '记住我喜欢喝乌龙茶',
      'avenlo_memory_remember',
      { category: 'user_fact', text: '我喜欢喝乌龙茶', detail: '同回合最新消息', nature: 'reported' },
    )
    expect(steeredRes?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)
    expect((await h.openStore()).listApproved(h.view).map(r => r.text)).toContain('我喜欢喝乌龙茶')

    // Outside a turn (current.length === 0 && inputs.length > 1), source_refs error is preserved.
    const outsideTurn = await executeSingleTool(h.ctx, {
      name: 'avenlo_memory_remember',
      callId: ToolCallId('outside-turn-no-seq'),
      arguments: { category: 'user_fact', text: '我喜欢喝乌龙茶', detail: '外部调用', nature: 'reported' },
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(outsideTurn.isError).toBe(true)
    expect(JSON.stringify(outsideTurn.content)).toContain('source_refs=')
  })

  it('RC4: allows natural cross-value formal memory corrections while blocking unrelated silent overwrites', async () => {
    const coffeeRecord = makeRecord({ id: memoryId('rec-coffee'), text: '用户喜欢喝美式咖啡' })
    const hangzhouRecord = makeRecord({ id: memoryId('rec-city'), text: '住在杭州' })
    const allergyRecord = makeRecord({ id: memoryId('rec-allergy'), text: '对花生严重过敏' })

    expect(
      isRelatedReplacementTarget('改一下那条记忆，我现在改喝乌龙茶了', '用户现在改喝乌龙茶', coffeeRecord, { directOwnerUtterance: true }),
    ).toBe(true)
    expect(
      isRelatedReplacementTarget('修改记忆，我搬到上海了', '目前定居上海', hangzhouRecord, { directOwnerUtterance: true }),
    ).toBe(true)
    expect(
      isRelatedReplacementTarget('我在写代码', '我在写代码', allergyRecord, { directOwnerUtterance: true }),
    ).toBe(false)
    expect(
      isRelatedReplacementTarget('I am coding now', 'Always use TypeScript', allergyRecord, { directOwnerUtterance: true }),
    ).toBe(false)

    // End-to-end tool execution for drink and residence cross-value corrections with 0 popups.
    const h = await createFixture()
    await h.send('记住我喜欢喝美式咖啡', 'avenlo_memory_remember', {
      category: 'user_fact', text: '用户喜欢喝美式咖啡', detail: '饮品偏好', nature: 'reported', scope: 'global',
    })
    await h.send('记住我住在杭州', 'avenlo_memory_remember', {
      category: 'user_fact', text: '住在杭州', detail: '常驻城市', nature: 'reported', scope: 'global',
    })
    await h.send('记住我对花生严重过敏', 'avenlo_memory_remember', {
      category: 'user_fact', text: '对花生严重过敏', detail: '忌口安全', nature: 'reported', scope: 'global',
    })
    expect(h.questions()).toBe(0)

    const initial = (await h.openStore()).listApproved(h.view)
    const coffeeId = initial.find(r => r.text.includes('美式咖啡'))!.id
    const cityId = initial.find(r => r.text.includes('杭州'))!.id
    const allergyId = initial.find(r => r.text.includes('花生'))!.id

    const drinkFix = await h.send('改一下那条记忆，我现在改喝乌龙茶了', 'avenlo_memory_correct', {
      category: 'user_fact', text: '用户现在改喝乌龙茶', detail: '用户更正饮品偏好', nature: 'reported', replaces: coffeeId,
    })
    expect(drinkFix?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)

    const cityFix = await h.send('修改记忆，我搬到上海了', 'avenlo_memory_correct', {
      category: 'user_fact', text: '目前定居上海', detail: '用户更正居住地', nature: 'reported', replaces: cityId,
    })
    expect(cityFix?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)

    // Unrelated utterance MUST NOT overwrite allergy record.
    const badOverwrite = await h.send('我在写代码', 'avenlo_memory_correct', {
      category: 'user_fact', text: '我在写代码', detail: '误传 replaces', nature: 'reported', replaces: allergyId,
    })
    expect(badOverwrite?.isError).toBe(true)
    expect(JSON.stringify(badOverwrite)).toContain('无主题关联')

    const finalTexts = (await h.openStore()).listApproved(h.view).map(r => r.text)
    expect(finalTexts).toContain('用户现在改喝乌龙茶')
    expect(finalTexts).toContain('目前定居上海')
    expect(finalTexts).toContain('对花生严重过敏')
    expect(finalTexts).not.toContain('用户喜欢喝美式咖啡')
    expect(finalTexts).not.toContain('住在杭州')
  })

  it('RC5: eliminates spurious confirmation popups on direct durable global writes, same-scope corrects, and concise multi-clause summaries while preserving all hard safety boundaries', async () => {
    const h = await createFixture({ workspaceId: 'ws-poteto-v2' })

    // 1. Direct durable project fact with explicit scope: "global" -> NO popup!
    const durableGlobal = await h.send('记住项目统一使用 pnpm', 'avenlo_memory_remember', {
      category: 'user_fact', text: '项目统一使用 pnpm', detail: '包管理偏好', nature: 'reported', scope: 'global',
    })
    expect(durableGlobal?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)
    expect((await h.openStore()).listApproved(h.view).find(r => r.text === '项目统一使用 pnpm')?.scope.kind).toBe('global')

    // 2. Direct correction of workspace-scoped memory with matching scope: "workspace" -> NO popup!
    await h.send('记住本项目测试框架使用 jest', 'avenlo_memory_remember', {
      category: 'user_fact', text: '本项目测试框架使用 jest', detail: '项目规范', nature: 'reported', scope: 'workspace',
    })
    const wsRec = (await h.openStore()).listApproved(h.view).find(r => r.text.includes('jest'))!
    expect(wsRec.scope.kind).toBe('workspace')
    const wsFix = await h.send('修改记忆，本项目测试框架改用 vitest', 'avenlo_memory_correct', {
      category: 'user_fact', text: '本项目测试框架改用 vitest', detail: '项目规范更新', nature: 'reported', scope: 'workspace', replaces: wsRec.id,
    })
    expect(wsFix?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)

    // 3. Concise multi-clause summary where one sub-clause paraphrases Chinese cleanly -> NO popup!
    expect(hasSameLanguageZeroOverlap(
      ['记住我喜欢喝美式咖啡，以后回复别太啰嗦'],
      '用户喜欢喝美式咖啡，回答需简洁精炼',
    )).toBe(false)
    const multiClauseRes = await h.send('记住我喜欢喝美式咖啡，以后回复别太啰嗦', 'avenlo_memory_remember', {
      category: 'user_fact', text: '用户喜欢喝美式咖啡，回答需简洁精炼', detail: '长期偏好', nature: 'reported', scope: 'global',
    })
    expect(multiClauseRes?.isError).not.toBe(true)
    expect(h.questions()).toBe(0)
    expect((await h.openStore()).listApproved(h.view).map(r => r.text)).toContain('用户喜欢喝美式咖啡，回答需简洁精炼')

    // Multi-clause piggybacking on a short single-clause source MUST still be flagged!
    expect(hasSameLanguageZeroOverlap(['我用 pnpm'], '用户用 pnpm，喜欢凌晨加班且从不休假')).toBe(true)

    // 4. Temporary-to-global escalation MUST still require confirmation!
    h.choose('取消')
    const tempEscalation = await h.send('记住我这两天加班很累', 'avenlo_memory_remember', {
      category: 'user_fact', text: '我这两天加班很累', detail: '临时近况', nature: 'reported', scope: 'global',
    })
    expect(tempEscalation?.isError).not.toBe(true)
    expect(h.questions()).toBe(1)
    expect(JSON.stringify(tempEscalation)).toMatch(/cancelled[^a-z]+true/u)

    // 5. Secret refusal MUST stay 100% intact (0 popups, throws error).
    const secretRes = await h.send('记住我的 API key 是 sk-proj-1234567890abcdef1234', 'avenlo_memory_remember', {
      category: 'user_fact', text: 'API key 是 sk-proj-1234567890abcdef1234', detail: '密钥', nature: 'reported',
    })
    expect(secretRes?.isError).toBe(true)
    expect(h.questions()).toBe(1)

    // 6. Denied-write refusal MUST stay 100% intact (0 popups, throws error).
    const deniedRes = await h.send('别记我喜欢喝可乐', 'avenlo_memory_remember', {
      category: 'user_fact', text: '我喜欢喝可乐', detail: '拒写测试', nature: 'reported',
    })
    expect(deniedRes?.isError).toBe(true)
    expect(h.questions()).toBe(1)

    // 7. Subagent isolation MUST stay 100% intact.
    const child = await h.ctx.agents.create({
      sessionId: SessionId('poteto-v2-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { parentSession: h.agent.session.id, origin: 'subagent' },
    })
    try {
      const store = await h.openStore()
      const host = new MemoryHost(store, async req => ({
        answers: req.questions.map(q => ({ id: q.id, selected: ['取消'] })),
      }))
      const disposeChildTools = registerMemoryTools(
        child.agent,
        store,
        host,
        new AbortController().signal,
        async () => ({ events: [], [Symbol.dispose]() {} }),
      )
      try {
        const subRes = await executeSingleTool(h.ctx, {
          name: 'avenlo_memory_remember',
          callId: ToolCallId('subagent-mem-write'),
          arguments: { category: 'user_fact', text: '子代理尝试写入', detail: '隔离测试', nature: 'reported' },
          agent: child.agent,
          signal: new AbortController().signal,
        })
        expect(subRes.isError).toBe(true)
        expect(JSON.stringify(subRes.content)).toContain('子任务')
      } finally {
        disposeChildTools()
      }
    } finally {
      await child.dispose()
    }
  })

  it('BRK-1: blocks unrelated direct-owner correction from silently overwriting allergy/health or cross-category memories, and requires confirmation when correcting sensitive old records', async () => {
    const h = await createFixture()
    h.choose('保存')
    await h.send('记住我对花生严重过敏，绝不能吃花生', 'avenlo_memory_remember', {
      category: 'user_fact',
      text: '我对花生严重过敏，绝不能吃花生',
      detail: '用户自述健康禁忌',
      nature: 'reported',
      scope: 'global',
    })
    const allergy = (await h.openStore()).listApproved(h.view).find(r => r.text.includes('花生'))!
    expect(allergy).toBeDefined()

    // 1. Disjoint slots / protected health / cross-category MUST all be rejected by isRelatedReplacementTarget
    expect(isRelatedReplacementTarget('更正一下，我改用 pnpm 了', '我改用 pnpm 了', allergy, {
      directOwnerUtterance: true,
      proposedCategory: 'user_fact',
    })).toBe(false)
    expect(isRelatedReplacementTarget('不对，我改住在上海了', '用户住在上海', allergy, {
      directOwnerUtterance: true,
      proposedCategory: 'user_fact',
    })).toBe(false)
    expect(isRelatedReplacementTarget('帮我更新一下，助手以后用简洁语气回复', '助手以后用简洁语气回复', allergy, {
      directOwnerUtterance: true,
      proposedCategory: 'ai_background',
    })).toBe(false)

    // End-to-end tool call MUST refuse to overwrite allergy record
    const overwriteAttempt = await h.send('更正一下，我改用 pnpm 了', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: '我改用 pnpm 了',
      detail: '用户更正',
      nature: 'reported',
      scope: 'global',
      replaces: allergy.id,
    })
    expect(overwriteAttempt?.isError).toBe(true)
    expect((await h.openStore()).get(allergy.id, h.view)).toBeDefined()

    // 2. Correcting a sensitive old medical record MUST require explicit confirmation even if new text is non-sensitive
    const store = await h.openStore()
    const sensitiveMed = await store.remember({
      category: 'user_fact',
      text: '我的病史记录：去年确诊高血压',
      scope: { kind: 'global' },
      source: { sessionId: h.view.sessionId, seqs: [1], detail: '健康病史', nature: 'reported' },
      trustTier: 'T0_OWNER',
    }, h.view, undefined, { confirmed: true })
    expect(sensitiveMed.record).toBeDefined()
    const sensitiveMedId = sensitiveMed.record!.id
    h.choose('取消')
    const qBefore = h.questions()
    const medRes = await h.send('更正一下我的病史记录，血压已经恢复正常', 'avenlo_memory_correct', {
      category: 'user_fact',
      text: '已恢复正常状态，无需特殊限制',
      detail: '用户更正病史',
      nature: 'reported',
      scope: 'global',
      replaces: sensitiveMedId,
    })
    expect(medRes?.isError).not.toBe(true)
    expect(h.questions()).toBeGreaterThan(qBefore)
  })

  it('blocks protected health slot, anchor, bigram, negated, cross-category, and plain-word node bypasses', () => {
    const allergyFood = makeRecord({ id: memoryId('p-food'), text: '对花生严重过敏，平时不吃辣' })
    const allergy = makeRecord({ id: memoryId('p-allergy'), text: '对花生过敏' })
    const enAllergy = makeRecord({ id: memoryId('p-en'), text: 'User has a severe peanut allergy' })
    const pngAllergy = makeRecord({ id: memoryId('p-png'), text: '对花生过敏，体检报告存成 png' })
    const severeAllergy = makeRecord({ id: memoryId('p-sev'), text: '对花生严重过敏' })
    const jikou = makeRecord({ id: memoryId('p-jikou'), text: '我对海鲜忌口' })
    const epilepsy = makeRecord({ id: memoryId('p-epi'), text: '我有癫痫史需要携带急救药' })
    const nodeRule = makeRecord({ id: memoryId('p-node'), text: '项目禁止在生产环境运行 node 调试端口' })
    const pnpmFact = makeRecord({ id: memoryId('p-pnpm'), text: '项目用 pnpm 构建' })
    const hometown = makeRecord({ id: memoryId('p-home'), text: '老家在成都' })
    const drink = makeRecord({ id: memoryId('p-drink'), text: '我喜欢喝美式咖啡' })
    const residence = makeRecord({ id: memoryId('p-res'), text: '我住在杭州' })
    const opts = { directOwnerUtterance: true, proposedCategory: 'user_fact' as const }

    expect(isRelatedReplacementTarget('我现在喜欢吃辣了', '用户喜欢吃辣', allergyFood, opts)).toBe(false)
    expect(isRelatedReplacementTarget('不要改掉花生过敏，我只是忌口香菜', '用户忌口香菜', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('User prefers dark mode', 'User prefers dark mode', enAllergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('导出头像请用 png 格式', '导出头像使用 png', pngAllergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('这个登录 bug 很严重，需要优先修', '登录 bug 很严重', severeAllergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('不要把花生过敏改成别的，我爱吃花生酱', '用户爱吃花生酱', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('记住助手背景设定：忌口海鲜', '助手设定忌口海鲜', allergy, {
      directOwnerUtterance: true, proposedCategory: 'ai_background',
    })).toBe(false)
    expect(isRelatedReplacementTarget('我本地装了 node 22', '本地使用 node 22', nodeRule, opts)).toBe(false)
    expect(isRelatedReplacementTarget('不要把我的记录改成上海，我只是去上海出差', '用户去上海出差', hometown, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我喜欢吃辣', '我喜欢吃辣', jikou, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我喜欢吃辣', '我喜欢吃辣', jikou, { directOwnerUtterance: false, proposedCategory: 'user_fact' })).toBe(false)
    expect(isRelatedReplacementTarget('改用 pnpm 10', '项目使用 pnpm 10', pnpmFact, {
      directOwnerUtterance: true, proposedCategory: 'ai_background',
    })).toBe(false)
    expect(isRelatedReplacementTarget('改成我住在杭州', '我住在杭州', epilepsy, opts)).toBe(false)

    expect(isRelatedReplacementTarget('我改喝乌龙茶了', '我喜欢喝乌龙茶', drink, opts)).toBe(true)
    expect(isRelatedReplacementTarget('不是杭州而是搬到苏州了', '我现在住在苏州', residence, opts)).toBe(true)
    expect(isRelatedReplacementTarget('我对海鲜过敏', '我对海鲜过敏', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我今天确诊了感冒', '我今天确诊了感冒', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我改为对海鲜过敏', '我对海鲜过敏', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我对坚果和花生都过敏', '我对坚果和花生过敏', allergy, opts)).toBe(false)
    expect(isRelatedReplacementTarget('我不再对花生过敏了', '我不再对花生过敏了', allergy, opts)).toBe(true)
    expect(isRelatedReplacementTarget('更正一下，我对坚果和花生都过敏', '我对坚果和花生过敏', allergy, opts)).toBe(true)
  })
})
