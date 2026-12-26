import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { closeAllCompanionCoreDbs, openCompanionCoreDb } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { readMemorySessionLens, redactIncognitoCompanionPluginStateText } from '../src/index-runtime-helpers.ts'
import { matchesVoiceCommitmentIntent } from '../src/voice-commitment.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { HomeLifeStore } from '../src/life-store.ts'
import { findIdleRootAgent } from '../src/shared.ts'
import { CompanionStore } from '../src/store.ts'
import type { CompanionSnapshot, PersonaRecord } from '../src/types.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCompanionCoreDbs()
  vi.unstubAllEnvs()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractRuntimeText(request: GenerateOptions): string {
  const runtime = request.messages.findLast(
    message => message.role === 'user' && message.source?.kind === 'runtime-context',
  )
  return runtime?.content.map(block => (block.type === 'text' ? block.text : '')).join('') ?? ''
}

function extractRawPluginStateBlock(request: GenerateOptions): string {
  const text = extractRuntimeText(request)
  const raw = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/u.exec(text)?.[1]
  if (raw === undefined) throw new Error('missing <current_plugin_state>')
  return raw
}

function extractCompanionPluginState(request: GenerateOptions): CompanionSnapshot {
  const raw = extractRawPluginStateBlock(request)
  const entries = JSON.parse(raw) as { readonly domain: string; readonly value: CompanionSnapshot }[]
  const entry = entries.find(item => item.domain === 'avenlo-companion')
  if (entry === undefined) throw new Error('missing avenlo-companion pluginState')
  return entry.value
}

function extractExpressionPayload(request: GenerateOptions): Record<string, unknown> | undefined {
  const text = extractRuntimeText(request)
  const raw = /<companion_expression>\n([\s\S]*?)\n<\/companion_expression>/u.exec(text)?.[1]
  return raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>
}

function unwrapToolJson(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error('missing structured JSON tool result')
  }
  return JSON.parse(result.value.result) as Record<string, unknown>
}

describe('companion privacy lens enforcement, startup tombstone reconciliation, KV-cache shield, and voice commitment idempotency', () => {
  it('isolates per-session incognito pluginState, expression, get, and life reads with zero cross-session KV bust', async () => {
    const home = await makeTempDir('avenlo-comp-incognito-')
    vi.stubEnv('DSH_HOME', home)
    const baseNow = new Date(2026, 11, 20, 14, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(baseNow)

    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seedStore = await CompanionStore.open(dbPath)
    const sig = new AbortController().signal
    await seedStore.addGrowth({
      text: '深夜写代码时偏爱先听一段轻爵士再讨论架构',
      source: 'seed-session',
      layer: 'trait',
      stream: 'subjective_insight',
    })
    await seedStore.addGrowth({
      text: '私密共学模拟成长特质条目',
      source: 'seed-session',
    })
    const day = '2026-12-20'
    await seedStore.applyLife({ kind: 'diary', date: day, text: '主人界面跨会话角色日记' }, { human: true }, sig)
    await seedStore.applyLife(
      { kind: 'diary', date: day, text: '普通会话写入的角色日记' },
      { human: false, sessionId: 'normal-coding-root' },
      sig,
    )
    await seedStore.applyLife(
      { kind: 'diary', date: day, text: '无痕会话自有的角色日记' },
      { human: false, sessionId: 'incognito-privacy-root' },
      sig,
    )
    await seedStore.applyLife(
      { kind: 'promise', text: '跨会话主人界面到期承诺', dueAt: baseNow - 5 * 60_000 },
      { human: true },
      sig,
    )
    await seedStore.applyLife(
      { kind: 'promise', text: '无痕会话自有的本地承诺', dueAt: baseNow + 30 * 60_000 },
      { human: false, sessionId: 'incognito-privacy-root' },
      sig,
    )
    await seedStore.idle()
    seedStore.dispose()

    // Pure helper unit verification
    expect(redactIncognitoCompanionPluginStateText('')).toBe('')
    expect(redactIncognitoCompanionPluginStateText('plain-text')).toBe('plain-text')
    const rawMultiDomain = '<current_plugin_state>\n' + JSON.stringify([
      { domain: 'avenlo-companion', scope: { kind: 'global' }, value: { growth: [{ id: 'g1', text: 'secret' }], silent: false } },
      { domain: 'avenlo-companion-posture', scope: { kind: 'session', id: 's1' }, value: { label: '自然' } },
    ]) + '\n</current_plugin_state>'
    const redactedMultiDomain = redactIncognitoCompanionPluginStateText(rawMultiDomain)
    expect(redactedMultiDomain).toContain('"growth":[]')
    expect(redactedMultiDomain).toContain('"avenlo-companion-posture"')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    const originalRegister = ctx.pluginState.register.bind(ctx.pluginState)
    let globalPluginStateWrites = 0
    vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, options) => {
      const handle = originalRegister(domain, options)
      if (domain === 'avenlo-companion') {
        return {
          ...handle,
          write: (value: Parameters<typeof handle.write>[0]) => {
            globalPluginStateWrites += 1
            handle.write(value)
          },
        }
      }
      return handle
    })

    const lenses = new Map<string, 'full' | 'workspace' | 'incognito'>([
      ['normal-coding-root', 'full'],
      ['incognito-privacy-root', 'incognito'],
    ])
    let digestReads = 0
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sessionId: string) => lenses.get(sessionId) ?? 'full',
      hasLiveMemory: () => true,
      classifyMemoryIds: (ids: readonly string[]) => ({ liveIds: new Set(ids), missingIds: new Set<string>() }),
    })
    ctx.provide('avenloMemoryDigest', {
      getPetDigest: () => {
        digestReads += 1
        return [
          { id: 'd1', kind: 'habit', category: 'user_fact', text: '习惯一', summary: '习惯一', updatedAt: '2026-12-01T00:00:00Z' },
          { id: 'd2', kind: 'habit', category: 'user_fact', text: '习惯二', summary: '习惯二', updatedAt: '2026-12-01T00:00:00Z' },
          { id: 'd3', kind: 'topic', category: 'shared_experience', text: '话题三', summary: '话题三', updatedAt: '2026-12-01T00:00:00Z' },
          { id: 'd4', kind: 'promise', category: 'user_fact', text: '约定四', summary: '约定四', updatedAt: '2026-12-01T00:00:00Z' },
        ]
      },
      subscribe: () => () => {},
    })

    await ctx.plugin(companion)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const normalSid = SessionId('normal-coding-root')
    const incognitoSid = SessionId('incognito-privacy-root')
    const normalAgent = await createChatRootAgent(ctx, normalSid, { provider: 'mock', model: 'mock' })
    const incognitoAgent = await createChatRootAgent(ctx, incognitoSid, { provider: 'mock', model: 'mock' })

    const sendTurn = async (target: Agent, text: string): Promise<GenerateOptions> => {
      target.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `inc-${target.session.id}-${String(target.session.seq)}` },
      }))
      await target.whenIdle()
      const last = adapter.requests.at(-1)
      if (last === undefined) throw new Error('expected captured request')
      return last
    }

    const writesAfterStartup = globalPluginStateWrites

    // 1. Concurrent normal root sees full growth, subjectiveInsights, duePromises, and relationship while incognito root is alive!
    const normalReq1 = await sendTurn(normalAgent, '普通并发会话第一轮')
    expect(globalPluginStateWrites).toBe(writesAfterStartup)
    expect(extractCompanionPluginState(normalReq1).growth.some(g => g.text.includes('私密共学模拟成长特质条目'))).toBe(true)
    const normalExpr1 = extractExpressionPayload(normalReq1)
    expect(JSON.stringify(normalExpr1)).toContain('深夜写代码时偏爱先听一段轻爵士')
    expect(JSON.stringify(normalExpr1?.['duePromises'])).toContain('跨会话主人界面到期承诺')
    expect(normalExpr1?.['relationship']).toBeDefined()
    expect(digestReads).toBe(1)

    // 2. Incognito root turn causes ZERO global pluginState rewrites, sees growth: [] in <current_plugin_state>,
    //    and strips subjectiveInsights, duePromises, relationship, & digest reads in <companion_expression>
    digestReads = 0
    const incReq = await sendTurn(incognitoAgent, '无痕并发会话第一轮')
    expect(globalPluginStateWrites).toBe(writesAfterStartup)
    expect(digestReads).toBe(0)
    expect(extractCompanionPluginState(incReq).growth).toEqual([])
    const incRuntime = extractRuntimeText(incReq)
    expect(incRuntime).not.toContain('私密共学模拟成长特质条目')
    expect(incRuntime).not.toContain('深夜写代码时偏爱先听一段轻爵士')
    expect(incRuntime).not.toContain('跨会话主人界面到期承诺')
    const incExpr = extractExpressionPayload(incReq)
    expect(incExpr?.['duePromises']).toBeUndefined()
    expect(incExpr?.['relationship']).toBeUndefined()
    expect(incExpr?.['subjectiveInsights']).toBeUndefined()

    // 3. Normal root second turn immediately after incognito turn preserves 100% identical <current_plugin_state> & 0 global writes
    const normalReq2 = await sendTurn(normalAgent, '普通并发会话第二轮')
    expect(globalPluginStateWrites).toBe(writesAfterStartup)
    expect(extractRawPluginStateBlock(normalReq2)).toBe(extractRawPluginStateBlock(normalReq1))

    // 4. Tool reads: avenlo_companion_get strips persona.growth & current.growth ONLY for incognito session
    const incGetJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_get',
      callId: ToolCallId('get-incognito'),
      arguments: {},
      agent: incognitoAgent,
      signal: sig,
    })) as { readonly persona: PersonaRecord; readonly current: CompanionSnapshot }
    expect(incGetJson.persona.growth).toEqual([])
    expect(incGetJson.current.growth).toEqual([])

    const normalGetJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_get',
      callId: ToolCallId('get-normal'),
      arguments: {},
      agent: normalAgent,
      signal: sig,
    })) as { readonly persona: PersonaRecord; readonly current: CompanionSnapshot }
    expect(normalGetJson.persona.growth.some(g => g.text.includes('私密共学模拟成长特质条目'))).toBe(true)
    expect(normalGetJson.current.growth.some(g => g.text.includes('私密共学模拟成长特质条目'))).toBe(true)

    // 5. Tool reads: avenlo_companion_life(action='get') blocks cross-session owner-ui / other-session diary & promises in incognito
    const incLifeJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('life-incognito'),
      arguments: { action: 'get', date: day },
      agent: incognitoAgent,
      signal: sig,
    })) as {
      readonly diary: { readonly items: readonly { readonly text: string; readonly source: string }[] }
      readonly promises: { readonly items: readonly { readonly text: string; readonly source: string }[] }
    }
    expect(incLifeJson.diary.items.map(d => d.text)).toEqual(['无痕会话自有的角色日记'])
    expect(incLifeJson.promises.items.map(p => p.text)).toEqual(['无痕会话自有的本地承诺'])

    const incLifeRecentJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('life-incognito-recent'),
      arguments: { action: 'get' },
      agent: incognitoAgent,
      signal: sig,
    })) as {
      readonly diary: { readonly items: readonly { readonly text: string }[] }
      readonly promises: { readonly items: readonly { readonly text: string }[] }
    }
    expect(incLifeRecentJson.diary.items.map(d => d.text)).toEqual(['无痕会话自有的角色日记'])
    expect(incLifeRecentJson.promises.items.map(p => p.text)).toEqual(['无痕会话自有的本地承诺'])

    const normalLifeRecentJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('life-normal-recent'),
      arguments: { action: 'get' },
      agent: normalAgent,
      signal: sig,
    })) as {
      readonly diary: { readonly items: readonly { readonly text: string }[] }
      readonly promises: { readonly items: readonly { readonly text: string }[] }
    }
    expect(normalLifeRecentJson.diary.items.some(d => d.text === '主人界面跨会话角色日记')).toBe(true)
    expect(normalLifeRecentJson.promises.items.some(p => p.text === '跨会话主人界面到期承诺')).toBe(true)

    // 6. Exiting incognito back to full restores growth & expression without rewriting global pluginState
    lenses.set(incognitoSid, 'full')
    const restoredReq = await sendTurn(incognitoAgent, '无痕切回完整模式')
    expect(globalPluginStateWrites).toBe(writesAfterStartup)
    expect(extractCompanionPluginState(restoredReq).growth.some(g => g.text.includes('私密共学模拟成长特质条目'))).toBe(true)
    expect(extractRuntimeText(restoredReq)).toContain('深夜写代码时偏爱先听一段轻爵士')
  })

  it('reconciles offline-deleted memory evidence on startup idempotently with zero disk writes when already consistent or unready', async () => {
    const home = await makeTempDir('avenlo-comp-startup-reconcile-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seedStore = await CompanionStore.open(dbPath)
    const orphanGrowth = await seedStore.addGrowth({
      text: '离线已删除记忆关联的孤儿洞察',
      source: 'startup-seed',
      layer: 'evidence',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-deleted-offline'],
    })
    const liveGrowth = await seedStore.addGrowth({
      text: '仍然存活记忆支撑的有效洞察',
      source: 'startup-seed',
      layer: 'trait',
      stream: 'subjective_insight',
      evidenceMemoryIds: ['mem-still-live'],
    })
    seedStore.dispose()

    // 1. Unready/aborted memory context returning empty liveIds & missingIds must NEVER wipe valid growth
    const ctxUnready = new Context()
    await mountAgentLoopTestDependencies(ctxUnready, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxUnready.plugin(PluginState)
    ctxUnready.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: () => 'full' as const,
      hasLiveMemory: () => false,
      classifyMemoryIds: () => ({ liveIds: new Set<string>(), missingIds: new Set<string>() }),
    })
    await ctxUnready.plugin(companion)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(
      ctxUnready.avenloCompanion.personaTree?.().subjectiveInsights.find(g => g.id === orphanGrowth.id)?.evidenceStatus,
    ).not.toBe('demoted')
    await ctxUnready.fiber.dispose()

    // 2. Mount companion BEFORE avenloMemoryContext mounts (verifies deferred ctx.inject reconciliation)
    const ctxFirst = new Context()
    await mountAgentLoopTestDependencies(ctxFirst, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxFirst.plugin(PluginState)
    await ctxFirst.plugin(companion)
    ctxFirst.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: () => 'full' as const,
      hasLiveMemory: (id: string) => id === 'mem-still-live',
      classifyMemoryIds: (ids: readonly string[]) => {
        const liveIds = new Set<string>()
        const missingIds = new Set<string>()
        for (const id of ids) {
          if (id === 'mem-still-live') liveIds.add(id)
          else missingIds.add(id)
        }
        return { liveIds, missingIds }
      },
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    const treeAfterFirst = ctxFirst.avenloCompanion.personaTree?.()
    expect(treeAfterFirst?.subjectiveInsights.find(g => g.id === orphanGrowth.id)?.evidenceStatus).toBe('demoted')
    expect(treeAfterFirst?.subjectiveInsights.find(g => g.id === liveGrowth.id)?.evidenceStatus).not.toBe('demoted')
    expect(ctxFirst.avenloCompanion.snapshot().growth.some(g => g.id === orphanGrowth.id)).toBe(false)
    await ctxFirst.fiber.dispose()

    // 3. Second startup on already-reconciled SQLite performs ZERO writes to persona_base or persona_insights
    const readPersonaStamp = () => {
      const db = openCompanionCoreDb(dbPath)
      try {
        return db.withRead((_db, prepare) => {
          const kv = prepare("SELECT updated_at FROM companion_kv WHERE key = 'persona_base'").get() as { updated_at?: number } | undefined
          const ins = prepare('SELECT MAX(updated_at) AS max_u FROM persona_insights').get() as { max_u?: number } | undefined
          return `${kv?.updated_at ?? 0}:${ins?.max_u ?? 0}`
        }, '')
      } finally {
        db.close()
      }
    }
    const stampAfterFirst = readPersonaStamp()
    await new Promise(resolve => setTimeout(resolve, 35))
    const ctxSecond = new Context()
    cleanups.push(() => ctxSecond.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxSecond, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxSecond.plugin(PluginState)
    ctxSecond.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: () => 'full' as const,
      hasLiveMemory: (id: string) => id === 'mem-still-live',
      classifyMemoryIds: (ids: readonly string[]) => ({
        liveIds: new Set(ids.filter(id => id === 'mem-still-live')),
        missingIds: new Set(ids.filter(id => id !== 'mem-still-live')),
      }),
    })
    await ctxSecond.plugin(companion)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(readPersonaStamp()).toBe(stampAfterFirst)
  })

  it('shields global pluginState and expression urgentKey from pure 0.01 float drift during repeated micro pet clicks while keeping UI live', async () => {
    const home = await makeTempDir('avenlo-comp-kv-pet-shield-')
    vi.stubEnv('DSH_HOME', home)
    const baseNow = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    const originalRegister = ctx.pluginState.register.bind(ctx.pluginState)
    let globalPluginStateWrites = 0
    vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, options) => {
      const handle = originalRegister(domain, options)
      if (domain === 'avenlo-companion') {
        return {
          ...handle,
          write: (value: Parameters<typeof handle.write>[0]) => {
            globalPluginStateWrites += 1
            handle.write(value)
          },
        }
      }
      return handle
    })

    const updatedEvents: string[] = []
    ctx.on('avenlo/companion-updated', (detail) => {
      updatedEvents.push(detail.kind)
    })

    await ctx.plugin(companion)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('kv-pet-shield-root')
    const agent = await createChatRootAgent(ctx, sid, { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `kv-${String(agent.session.seq)}` },
      }))
      await agent.whenIdle()
    }

    nowSpy.mockReturnValue(baseNow + 1_000)
    await sendTurn('开始编码会话')

    nowSpy.mockReturnValue(baseNow + 2_000)
    expect(await ctx.avenloCompanion.recordPetInteraction(sid, 'drink', sig)).toBe(true)
    expect(updatedEvents).toContain('vitals')
    await sendTurn('第一次喝水后继续编码')
    const writesAfterSettledDrink = globalPluginStateWrites
    const hitsAfterFirstDrink = ctx.avenloCompanion.contextCacheTelemetry().hits

    for (let step = 1; step <= 3; step += 1) {
      nowSpy.mockReturnValue(baseNow + 2_000 + step * 1_000)
      expect(await ctx.avenloCompanion.recordPetInteraction(sid, 'drink', sig)).toBe(true)
    }
    expect(globalPluginStateWrites).toBe(writesAfterSettledDrink)
    expect(updatedEvents.filter(k => k === 'vitals')).toHaveLength(4)

    nowSpy.mockReturnValue(baseNow + 6_000)
    await sendTurn('连续轻点桌宠后继续编码不击穿缓存')
    expect(globalPluginStateWrites).toBe(writesAfterSettledDrink)
    expect(ctx.avenloCompanion.contextCacheTelemetry().hits).toBeGreaterThan(hitsAfterFirstDrink)

    const toolRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_mood',
      callId: ToolCallId('explicit-mood-tool'),
      arguments: { label: '专注编码', energy_delta: 0.05, reason: '显式工具更新' },
      agent,
      signal: sig,
    })
    expect(toolRes.isError).toBe(false)
    expect(globalPluginStateWrites).toBe(writesAfterSettledDrink + 1)
  })

  it('enforces the 4-gate structured voice commitment matcher across time slots, polarity, direction, and VO rotation', async () => {
    // Pure 4-gate unit assertions
    expect(matchesVoiceCommitmentIntent('上午九点吃降压药', '晚上九点吃降压药')).toBe(false)
    expect(matchesVoiceCommitmentIntent('今天上午十点发版复盘', '明天下午三点发版复盘')).toBe(false)
    expect(matchesVoiceCommitmentIntent('今天记得发周报', '发周报')).toBe(true)
    expect(matchesVoiceCommitmentIntent('今天记得发周报', '周报发过去了')).toBe(true)
    expect(matchesVoiceCommitmentIntent('下班买牛奶', '牛奶买回来了')).toBe(true)
    expect(matchesVoiceCommitmentIntent('明天发周报', '明天不要发周报')).toBe(false)
    expect(matchesVoiceCommitmentIntent('周五客户会议', '取消周五客户会议')).toBe(false)
    expect(matchesVoiceCommitmentIntent('请记得提醒我别忘了明天发周报', '明天发周报')).toBe(true)
    expect(matchesVoiceCommitmentIntent('记得把文件传上去', '记得把文件传下来')).toBe(false)
    expect(matchesVoiceCommitmentIntent('提交周报', '周报提交了')).toBe(true)
    expect(matchesVoiceCommitmentIntent('吃降压药', '降压药吃了')).toBe(true)
    expect(matchesVoiceCommitmentIntent('发周报', '发周报模板给新同事')).toBe(false)

    const home = await makeTempDir('avenlo-comp-voice-idemp-')
    vi.stubEnv('DSH_HOME', home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const t0 = new Date(2026, 11, 20, 15, 0, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0)
    const sig = new AbortController().signal

    const seedLife = await HomeLifeStore.open(dbPath)
    await seedLife.apply({ kind: 'promise', text: '旧版无 callId 遗留约定' }, { human: false, sessionId: 'legacy-sess' }, sig)
    await seedLife.idle()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const day = new Date(t0).toISOString().slice(0, 10)

    // 1. Distinct time slots on the SAME callId ('上午九点吃降压药' + '晚上九点吃降压药') are BOTH recorded
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-meds',
      text: '上午九点吃降压药',
      at: t0,
    })).toBe(true)
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-meds',
      text: '晚上九点吃降压药',
      at: t0 + 1_000,
    })).toBe(true)

    // 2. Opposite polarity ('明天发周报' + '明天不要发周报') are BOTH recorded
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-polarity',
      text: '明天发周报',
      at: t0 + 2_000,
    })).toBe(true)
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-polarity',
      text: '明天不要发周报',
      at: t0 + 3_000,
    })).toBe(true)

    // 3. Initial commitments for causal resolution checks: '今天上午十点发版复盘' & '记得发周报'
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-retro-am',
      text: '今天上午十点发版复盘',
      at: t0 + 4_000,
    })).toBe(true)
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-weekly',
      text: '记得发周报',
      at: t0 + 5_000,
    })).toBe(true)

    // Duplicate replay on same callId while pending returns false
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-retro-am',
      text: '我答应你，今天上午十点发版复盘吧！',
      at: t0 + 6_000,
    })).toBe(false)

    const initialPromises = ctx.avenloCompanion.lifeOverview?.(day).promises ?? []
    expect(initialPromises.some(p => p.text === '上午九点吃降压药')).toBe(true)
    expect(initialPromises.some(p => p.text === '晚上九点吃降压药')).toBe(true)
    expect(initialPromises.some(p => p.text === '明天发周报')).toBe(true)
    expect(initialPromises.some(p => p.text === '明天不要发周报')).toBe(true)
    const retroAm = initialPromises.find(p => p.text === '今天上午十点发版复盘')
    const weekly = initialPromises.find(p => p.text === '记得发周报')
    if (retroAm === undefined || weekly === undefined) throw new Error('expected persisted voice promises')

    // 4. Mark both '今天上午十点发版复盘' and '记得发周报' done at t0 + 30s
    nowSpy.mockReturnValue(t0 + 30_000)
    const lifeUpdater = await HomeLifeStore.open(dbPath)
    await lifeUpdater.apply({ kind: 'promise-status', id: retroAm.id, status: 'done' }, { human: true }, sig)
    await lifeUpdater.apply({ kind: 'promise-status', id: weekly.id, status: 'done' }, { human: true }, sig)
    await lifeUpdater.idle()
    await ctx.fiber.dispose()

    const dbRead = openCompanionCoreDb(dbPath)
    try {
      const persistedRows = dbRead.withRead((_db, prepare) => (
        prepare("SELECT id, resolved_at FROM commitments WHERE kind = 'promise'").all() as { id: string; resolved_at: number | null }[]
      ), [])
      expect(persistedRows.find(item => item.id === retroAm.id)?.resolved_at).toBe(t0 + 30_000)
      expect(persistedRows.find(item => item.id === weekly.id)?.resolved_at).toBe(t0 + 30_000)
    } finally {
      dbRead.close()
    }

    const ctxReopened = new Context()
    cleanups.push(() => ctxReopened.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxReopened, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxReopened.plugin(PluginState)
    await ctxReopened.plugin(companion)

    // 5a. '记得发周报' done DOES block delayed completion '周报发过去了' within causal resolution window
    expect(await ctxReopened.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-weekly-late',
      text: '周报发过去了',
      at: t0 + 60_000,
    })).toBe(false)

    // 5b. '今天上午十点发版复盘' done does NOT block distinct time-slot '明天下午三点发版复盘', while generic '发版复盘做完了' IS blocked
    expect(await ctxReopened.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-retro-generic-late',
      text: '待会一定记得帮你把发版复盘做完了',
      at: t0 + 50_000,
    })).toBe(false)
    expect(await ctxReopened.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-retro-tomorrow-pm',
      text: '明天下午三点发版复盘',
      at: t0 + 60_000,
    })).toBe(true)

    // 5c. Same callId after transition to 'done' remains deduplicated across all statuses
    expect(await ctxReopened.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-retro-am',
      text: '今天上午十点发版复盘',
      at: t0 + 2 * 86_400_000,
    })).toBe(false)

    // 6. 'missed' ('expired' in commitments) status also blocks resurrection within causal watermark window
    const dbMissed = openCompanionCoreDb(dbPath)
    try {
      dbMissed.withImmediateTx((_db, prepare) => {
        prepare(
          `INSERT INTO commitments (
             id, kind, status, text, normalized_key, source, session_id, workspace_id,
             due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
           ) VALUES (?, 'promise', 'expired', ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, ?)`,
        ).run(
          'p-missed-1',
          '晚上整理周报提纲',
          '晚上整理周报提纲',
          'voice-root-1',
          'voice-root-1',
          t0,
          t0 + 40_000,
          t0 + 40_000,
          JSON.stringify({ conversation: 'voice-root-1', doneAt: 0, remindedAt: 0, callId: 'call-missed-0' }),
        )
      })
    } finally {
      dbMissed.close()
    }
    const ctxAfterMissed = new Context()
    cleanups.push(() => ctxAfterMissed.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxAfterMissed, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxAfterMissed.plugin(PluginState)
    await ctxAfterMissed.plugin(companion)

    expect(await ctxAfterMissed.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-missed-retry',
      text: '我答应你今晚把周报提纲整理一下',
      at: t0 + 60_000,
    })).toBe(false)

    // 7. Genuine new recurring commitment 2 days AFTER resolution on a new callId IS allowed
    const twoDaysLater = t0 + 2 * 86_400_000
    nowSpy.mockReturnValue(twoDaysLater)
    expect(await ctxAfterMissed.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-root-1',
      callId: 'call-next-week',
      text: '今天上午十点发版复盘',
      at: twoDaysLater,
    })).toBe(true)
    const finalItems = ctxAfterMissed.avenloCompanion.lifeOverview?.(day).promises ?? []
    expect(finalItems.filter(p => p.status === 'pending' && p.text === '今天上午十点发版复盘')).toHaveLength(1)
  })

  it('isolates personal history under workspace lens, fails closed on throwing getSessionLens, and blocks long-call (>10m) zombie resurrection', async () => {
    // 1. Fail-closed on throwing getSessionLens (while unmounted service remains 'full')
    const unmountedCtx = new Context()
    cleanups.push(() => unmountedCtx.fiber.dispose())
    expect(readMemorySessionLens(unmountedCtx, 'any-sess')).toBe('full')

    const throwingCtx = new Context()
    cleanups.push(() => throwingCtx.fiber.dispose())
    throwingCtx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: () => {
        throw new Error('SQLITE_BUSY')
      },
    } as never)
    expect(readMemorySessionLens(throwingCtx, 'any-sess')).toBe('incognito')

    // 2. Spoken clock '下午三点一起开会' vs '下午 3:00 一起开会' & '三点钟开会' MUST match without eating '一'
    expect(matchesVoiceCommitmentIntent('下午三点一起开会', '下午 3:00 一起开会')).toBe(true)
    expect(matchesVoiceCommitmentIntent('下午三点钟开会', '下午 3:00 开会')).toBe(true)

    // 3. 'workspace' lens isolates cross-session personal growth, insights, duePromises, relationship, and cross-session diary/promises
    const home = await makeTempDir('avenlo-comp-ws-lens-')
    vi.stubEnv('DSH_HOME', home)
    const baseNow = new Date(2026, 11, 20, 16, 0, 0).getTime()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const sig = new AbortController().signal

    const seedStore = await CompanionStore.open(dbPath)
    await seedStore.addGrowth({
      text: '个人私密主观洞察：周末喜欢独自徒步',
      source: 'personal-chat-root',
      layer: 'trait',
      stream: 'subjective_insight',
    })
    await seedStore.addGrowth({
      text: '个人成长特质：睡前冥想习惯',
      source: 'personal-chat-root',
    })
    const day = '2026-12-20'
    await seedStore.applyLife({ kind: 'diary', date: day, text: '跨会话个人私密日记' }, { human: true }, sig)
    await seedStore.applyLife(
      { kind: 'diary', date: day, text: '工作区会话自有记录' },
      { human: false, sessionId: 'workspace-isolated-root' },
      sig,
    )
    await seedStore.applyLife(
      { kind: 'promise', text: '跨会话个人私密体检约定', dueAt: baseNow - 60_000 },
      { human: true },
      sig,
    )
    await seedStore.idle()
    seedStore.dispose()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['ws-cap'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(PluginState)
    let digestReads = 0
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sid: string) => (sid === 'workspace-isolated-root' ? 'workspace' : 'full'),
    } as never)
    ctx.provide('avenloMemoryDigest', {
      getPetDigest: () => {
        digestReads += 1
        return [{ id: 'm1', kind: 'fact', summary: '记忆摘要' }]
      },
    } as never)
    await ctx.plugin(companion)

    const wsAgent = await createChatRootAgent(ctx, SessionId('workspace-isolated-root'), { provider: 'ws-cap', model: 'm1' })
    digestReads = 0
    wsAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '查看当前项目任务' }],
      source: { kind: 'user', rpcId: 'rpc-ws-1' },
    }))
    await wsAgent.whenIdle()
    const wsReq = adapter.requests.at(-1)
    if (wsReq === undefined) throw new Error('expected captured request')

    expect(digestReads).toBe(0)
    expect(extractCompanionPluginState(wsReq).growth).toEqual([])
    const wsRuntime = extractRuntimeText(wsReq)
    expect(wsRuntime).not.toContain('个人私密主观洞察')
    expect(wsRuntime).not.toContain('个人成长特质')
    expect(wsRuntime).not.toContain('跨会话个人私密体检约定')
    const wsExpr = extractExpressionPayload(wsReq)
    expect(wsExpr?.['duePromises']).toBeUndefined()
    expect(wsExpr?.['relationship']).toBeUndefined()
    expect(wsExpr?.['subjectiveInsights']).toBeUndefined()

    const wsGetJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_get',
      callId: ToolCallId('get-ws'),
      arguments: {},
      agent: wsAgent,
      signal: sig,
    })) as { readonly persona: PersonaRecord; readonly current: CompanionSnapshot }
    expect(wsGetJson.persona.growth).toEqual([])
    expect(wsGetJson.current.growth).toEqual([])

    const wsLifeJson = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('life-ws'),
      arguments: { action: 'get', date: day },
      agent: wsAgent,
      signal: sig,
    })) as {
      readonly diary: { readonly items: readonly { readonly text: string }[] }
      readonly promises: { readonly items: readonly { readonly text: string }[] }
    }
    expect(wsLifeJson.diary.items.map(d => d.text)).toEqual(['工作区会话自有记录'])
    expect(wsLifeJson.promises.items).toEqual([])

    // 4. Long voice call (25 minutes > 10m window): promise spoken at t0 + 30s, marked done at t0 + 2m,
    //    hangup precipitation arrives at t0 + 25m carrying callStartedAt = t0 -> MUST NOT resurrect!
    expect(await ctx.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-long-root',
      callId: 'call-long-live',
      text: '记得发季度复盘邮件',
      at: baseNow + 30_000,
    })).toBe(true)
    const createdPromise = (ctx.avenloCompanion.lifeOverview?.(day).promises ?? [])
      .find(p => p.text === '记得发季度复盘邮件')
    if (createdPromise === undefined) throw new Error('expected created voice promise')

    nowSpy.mockReturnValue(baseNow + 2 * 60_000)
    const lifeUpdater = await HomeLifeStore.open(dbPath)
    await lifeUpdater.apply({ kind: 'promise-status', id: createdPromise.id, status: 'done' }, { human: true }, sig)
    await lifeUpdater.idle()
    await ctx.fiber.dispose()

    const ctxAfterHangup = new Context()
    cleanups.push(() => ctxAfterHangup.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxAfterHangup, { systemPrompt: { includeHarnessIdentity: false } })
    await ctxAfterHangup.plugin(PluginState)
    await ctxAfterHangup.plugin(companion)

    const hangupAt = baseNow + 25 * 60_000
    nowSpy.mockReturnValue(hangupAt)
    expect(await ctxAfterHangup.avenloCompanion.recordVoiceCommitment?.({
      sessionId: 'voice-long-root',
      callId: 'call-long-hangup-precip',
      text: '我答应你记得发季度复盘邮件',
      at: hangupAt,
      callStartedAt: baseNow,
    })).toBe(false)
  })

  it('evaluates sibling root contexts only once via Object.create(agent) shadow, enforces full incognito closure, and satisfies the 8-step voice commitment matrix', async () => {
    // 1. 8-step Chinese & English voice commitment contract matrix
    expect(matchesVoiceCommitmentIntent('明天修 stop 按钮', '明天修 cancel 按钮')).toBe(false)
    expect(matchesVoiceCommitmentIntent('Fix the stop button', 'Fix the cancel button')).toBe(false)
    expect(matchesVoiceCommitmentIntent('Please remind me to cancel the deploy', 'Cancel the deploy')).toBe(true)
    expect(matchesVoiceCommitmentIntent('Please remind me to cancel the deploy', 'Remind me to deploy')).toBe(false)
    expect(matchesVoiceCommitmentIntent("Don't cancel the deploy", 'Remind me to deploy')).toBe(true)
    expect(matchesVoiceCommitmentIntent('今晚早一点睡觉', '今晚早点睡觉')).toBe(true)
    expect(matchesVoiceCommitmentIntent('买一点水果', '下午3点买一点水果')).toBe(true)
    expect(matchesVoiceCommitmentIntent('别取消会议', '取消会议')).toBe(false)
    expect(matchesVoiceCommitmentIntent('千万别取消会议', '别取消会议')).toBe(true)
    expect(matchesVoiceCommitmentIntent('把旧包删掉', '删除旧包')).toBe(true)
    expect(matchesVoiceCommitmentIntent('我答应你交周报', '交周报')).toBe(true)
    expect(matchesVoiceCommitmentIntent('中午3点复盘', '15:00复盘')).toBe(true)
    expect(matchesVoiceCommitmentIntent('上午12点关机', '24:00关机')).toBe(true)
    expect(matchesVoiceCommitmentIntent('提交周报（约定日期：2026-12-25）', '2026-12-25 提交周报')).toBe(true)
    expect(matchesVoiceCommitmentIntent('提交周报（约定日期：2026-12-25）', '提交周报（约定日期：2026-12-26）')).toBe(false)
    expect(matchesVoiceCommitmentIntent('把邮件发出去', '提醒我发邮件')).toBe(true)

    // 2. Fail-closed lens checks on throwing property getter AND throwing ctx.get
    const throwingGetterService = Object.defineProperty({}, 'getSessionLens', {
      get() {
        throw new Error('corrupted-getter')
      },
    })
    expect(readMemorySessionLens({ get: () => throwingGetterService }, 's1')).toBe('incognito')
    expect(readMemorySessionLens({ get: () => { throw new Error('unmounted-strict') } }, 's1')).toBe('full')
    // Unknown or unexpected lens values MUST fail closed to 'incognito' (never fail open to 'full')
    for (const unexpected of ['strict', '', null, undefined, 42, { lens: 'full' }]) {
      expect(readMemorySessionLens({ get: () => ({ getSessionLens: () => unexpected }) }, 's1')).toBe('incognito')
    }
    expect(readMemorySessionLens({ get: () => ({ getSessionLens: () => 'full' }) }, 's1')).toBe('full')
    expect(readMemorySessionLens({ get: () => ({ getSessionLens: () => 'workspace' }) }, 's1')).toBe('workspace')

    // 3. Zero-double-eval Object.create(agent) shadow + full incognito closure across life/body/growth/trial/task/service/idle-root
    const home = await makeTempDir('avenlo-comp-full-closure-')
    vi.stubEnv('DSH_HOME', home)
    const baseNow = new Date(2026, 11, 20, 14, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(baseNow)
    const day = '2026-12-20'
    const tomorrowDay = '2026-12-21'
    const historyDay = '2026-12-19'
    const ownHistoryDay = '2026-12-18'
    const sig = new AbortController().signal

    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const seedStore = await CompanionStore.open(dbPath)
    const seededTrait = await seedStore.addGrowth({
      text: '跨会话全局模拟成长：偏爱先画状态转移图',
      source: 'normal-seed-session',
    })
    await seedStore.applyLife({
      kind: 'schedule',
      wakeHour: 7.5,
      sleepHour: 23,
      note: '主人跨会话私密作息说明',
      blocks: [{ start: 9, end: 11, text: '主人跨会话私密专注时段' }],
    }, { human: true }, sig)
    await seedStore.applyLife({
      kind: 'dayplan',
      date: day,
      expected: seedStore.lifeOverview(day).today,
      title: '主人今日私密日程',
      mood: '专注',
      items: [{ start: '09:00', end: '11:00', activity: '跨会话今日私密安排', location: '书房', detail: '秘密', with: '' }],
    }, { human: true }, sig)
    await seedStore.applyLife({
      kind: 'dayplan',
      date: tomorrowDay,
      title: '其他会话明日日程',
      mood: '期待',
      items: [{ start: '10:00', end: '12:00', activity: '跨会话明日私密安排', location: '工作室', detail: '', with: '' }],
    }, { human: false, sessionId: 'normal-closure-root' }, sig)
    await seedStore.applyLife({
      kind: 'dayplan',
      date: historyDay,
      expected: seedStore.lifeOverview(historyDay).today,
      title: '主人昨日私密日程',
      mood: '平静',
      items: [{ start: '14:00', end: '16:00', activity: '跨会话历史私密安排', location: '阳台', detail: '', with: '' }],
    }, { human: true }, sig)
    await seedStore.applyLife({
      kind: 'dayplan',
      date: ownHistoryDay,
      title: '无痕会话自有日程',
      mood: '清爽',
      items: [{ start: '15:00', end: '16:00', activity: '无痕会话自有活动', location: '虚拟小屋', detail: '', with: '' }],
    }, { human: false, sessionId: 'incognito-closure-root' }, sig)
    await seedStore.applyLife({
      kind: 'promise',
      text: '主人跨会话到期提醒约定',
      dueAt: baseNow - 5 * 60_000,
    }, { human: true }, sig)
    await seedStore.updateBody({
      enabled: true,
      note: '主人私密身体备注内容',
      alwaysPrompt: '主人私密身体常驻提示',
      extraPrompt: '主人私密身体额外说明',
    }, sig)
    await seedStore.idle()
    seedStore.dispose()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)

    const lenses = new Map<string, 'full' | 'workspace' | 'incognito'>([
      ['normal-closure-root', 'full'],
      ['incognito-closure-root', 'incognito'],
    ])
    ctx.provide('avenloMemoryContext', {
      renderForSession: () => '',
      getSessionLens: (sid: string) => lenses.get(sid) ?? 'full',
      hasLiveMemory: () => true,
      classifyMemoryIds: (ids: readonly string[]) => ({ liveIds: new Set(ids), missingIds: new Set<string>() }),
    })

    let memoryRecentEvaluations = 0
    ctx.systemPrompt.context({
      name: 'avenlo-memory:recent',
      order: 230,
      required: true,
      interpolate: false,
      text: (c) => {
        const agents = ctx.get('agents')
        if (c.agent === undefined || agents?.get(c.agent.id) !== c.agent) return ''
        memoryRecentEvaluations += 1
        return `<recent_memory>${c.agent.session.id}</recent_memory>`
      },
    })

    await ctx.plugin(companion)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    const incognitoSid = SessionId('incognito-closure-root')
    const incognitoAgent = await createChatRootAgent(ctx, incognitoSid, { provider: 'mock', model: 'mock' })

    // When ONLY an incognito root exists and is idle, findIdleRootAgent skips it completely!
    expect(findIdleRootAgent(ctx)).toBeUndefined()

    const normalSid = SessionId('normal-closure-root')
    const normalAgent = await createChatRootAgent(ctx, normalSid, { provider: 'mock', model: 'mock' })
    expect(findIdleRootAgent(ctx)).toBe(normalAgent)

    // Set a session-scoped posture on normalAgent to prove byte-identical <current_plugin_state> includes session domains!
    await executeSingleTool(ctx, {
      name: 'avenlo_companion_posture',
      callId: ToolCallId('posture-normal'),
      arguments: { label: '严谨架构评审' },
      agent: normalAgent,
      signal: sig,
    })

    // Normal root turn evaluates avenlo-memory:recent EXACTLY ONCE (0 extra shadow evals!) with byte-identical <current_plugin_state>
    const baselineGlobalPluginState = ctx.systemPrompt.refreshContext(
      { sections: [], contexts: [{ name: 'plugin-state:current', text: '' }], tools: [], variables: {}, systemUpdates: () => [] },
      { agent: Object.create(normalAgent) as Agent, signal: sig },
    ).contexts.find(entry => entry.name === 'plugin-state:current')?.text
    expect(baselineGlobalPluginState).toContain('"avenlo-companion"')
    expect(baselineGlobalPluginState).toContain('"严谨架构评审"')

    memoryRecentEvaluations = 0
    await ctx.systemPrompt.assemble({ scope: normalAgent, agent: normalAgent })
    expect(memoryRecentEvaluations).toBe(1)

    memoryRecentEvaluations = 0
    normalAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '检查单次上下文求值' }],
      source: { kind: 'user', rpcId: 'rpc-single-eval' },
    }))
    await normalAgent.whenIdle()
    // AgentLoop calls assemble() once + refreshContext() once per turn -> 2 total (0 extra shadow evals; previously 4!)
    expect(memoryRecentEvaluations).toBe(2)
    const normalTurnReq = adapter.requests.at(-1)
    if (normalTurnReq === undefined) throw new Error('expected normal request')
    expect(`<current_plugin_state>\n${extractRawPluginStateBlock(normalTurnReq)}\n</current_plugin_state>`).toBe(
      baselineGlobalPluginState,
    )

    // Service exports snapshotFor & ambientNow enforce incognito
    expect(ctx.avenloCompanion.snapshotFor(incognitoSid).growth).toEqual([])
    expect(ctx.avenloCompanion.snapshotFor(normalSid).growth.some(g => g.id === seededTrait.id)).toBe(true)
    expect(ctx.avenloCompanion.ambientNow(incognitoSid, baseNow).duePromises).toEqual([])
    expect(ctx.avenloCompanion.ambientNow(normalSid, baseNow).duePromises.some(p => p.text.includes('主人跨会话到期提醒约定'))).toBe(true)

    // avenlo_companion_life(action='get') strips cross-session dayplans (today/tomorrow/history) & schedule.note/blocks
    const incLifeOverview = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('inc-life-recent'),
      arguments: { action: 'get' },
      agent: incognitoAgent,
      signal: sig,
    })) as {
      readonly today: unknown
      readonly tomorrow: unknown
      readonly schedule: { readonly note: string; readonly blocks: { readonly items: readonly unknown[] } } | null
    }
    expect(incLifeOverview.today).toBeNull()
    expect(incLifeOverview.tomorrow).toBeNull()
    expect(incLifeOverview.schedule?.note ?? '').toBe('')
    expect(incLifeOverview.schedule?.blocks.items ?? []).toEqual([])

    const incLifeWeekly = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_life',
      callId: ToolCallId('inc-life-weekly'),
      arguments: { action: 'get', date: day, period: 'weekly' },
      agent: incognitoAgent,
      signal: sig,
    })) as {
      readonly dayplans?: { readonly items: readonly { readonly date: string; readonly title: string }[] }
    }
    expect(incLifeWeekly.dayplans?.items.map(p => p.title)).toEqual(['无痕会话自有日程'])

    // avenlo_companion_body(action='get') strips owner-written note, alwaysPrompt, extraPrompt under incognito
    const incBody = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_body',
      callId: ToolCallId('inc-body-get'),
      arguments: { action: 'get' },
      agent: incognitoAgent,
      signal: sig,
    })) as {
      readonly config: { readonly note: string; readonly alwaysPrompt: string; readonly extraPrompt: string }
    }
    expect(incBody.config.note).toBe('')
    expect(incBody.config.alwaysPrompt).toBe('')
    expect(incBody.config.extraPrompt).toBe('')

    const normalBody = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_body',
      callId: ToolCallId('norm-body-get'),
      arguments: { action: 'get' },
      agent: normalAgent,
      signal: sig,
    })) as {
      readonly config: { readonly note: string; readonly alwaysPrompt: string; readonly extraPrompt: string }
    }
    expect(normalBody.config.note).toBe('主人私密身体备注内容')
    expect(normalBody.config.alwaysPrompt).toBe('主人私密身体常驻提示')
    expect(normalBody.config.extraPrompt).toBe('主人私密身体额外说明')

    // avenlo_companion_growth blocks global reads & writes cleanly under incognito
    const baselineGrowthIds = ctx.avenloCompanion.snapshot().growth.map(g => g.id)
    expect(baselineGrowthIds).toContain(seededTrait.id)
    const incGrowthAdd = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_growth',
      callId: ToolCallId('inc-growth-add'),
      arguments: { action: 'add', text: '无痕模式不应写入全局成长' },
      agent: incognitoAgent,
      signal: sig,
    }))
    expect(incGrowthAdd['blocked']).toBe(true)
    expect(incGrowthAdd['growth']).toEqual([])
    expect(ctx.avenloCompanion.snapshot().growth.map(g => g.id)).toEqual(baselineGrowthIds)

    const incGrowthRemove = unwrapToolJson(await executeSingleTool(ctx, {
      name: 'avenlo_companion_growth',
      callId: ToolCallId('inc-growth-remove'),
      arguments: { action: 'remove', id: seededTrait.id },
      agent: incognitoAgent,
      signal: sig,
    }))
    expect(incGrowthRemove['blocked']).toBe(true)
    expect(ctx.avenloCompanion.snapshot().growth.map(g => g.id)).toEqual(baselineGrowthIds)

    // CompanionGenerationBridge enqueueTrial & renderContext (avenlo-companion:task) enforce incognito
    const isolatedStore = await CompanionStore.open(dbPath)
    cleanups.push(async () => { isolatedStore.dispose() })
    const bridge = new CompanionGenerationBridge(ctx, isolatedStore, sig)
    cleanups.push(async () => { bridge.dispose() })

    let capturedTrialPrompt = ''
    vi.spyOn(ctx.llm, 'prepareCall').mockImplementationOnce(async () => ({
      config: { provider: 'mock', model: 'mock' },
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      adapterDefaults: {},
      async *stream(req) {
        const firstBlock = req.messages[0]?.content[0]
        capturedTrialPrompt = firstBlock?.type === 'text' ? firstBlock.text : ''
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '无痕试说' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '无痕试说' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }))
    const trialOut = await bridge.enqueueTrial(incognitoAgent, sig)
    expect(trialOut.text).toBe('无痕试说')
    expect(capturedTrialPrompt).toContain('"growth":[]')
    expect(capturedTrialPrompt).not.toContain('偏爱先画状态转移图')

    const ticket = bridge.issueScheduledAuthorization(incognitoAgent, 'diary', day, { claimedTurn: 1 })
    expect(bridge.renderContext(incognitoAgent, sig)).toBe('')
    lenses.set(incognitoSid, 'full')
    const fullTaskContext = bridge.renderContext(incognitoAgent, sig)
    expect(fullTaskContext).toContain(ticket.requestId)
    expect(fullTaskContext).toContain('主人私密身体备注内容')
    ticket.revoke()
  })
})
