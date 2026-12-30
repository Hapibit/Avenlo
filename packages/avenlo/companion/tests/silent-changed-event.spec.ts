import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import * as companion from '../src/index.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'
import { createChatRootAgent, executeSingleTool } from './fixtures/test-helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function ownerClient(ctx: Context, principalKind: 'owner' | 'guest' = 'owner') {
  const signal = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloCompanion', method: 'setSilent', args: {} },
    service: 'avenloCompanionUi',
    peer: {
      id: 'silent-event-peer' as PeerId,
      ctx,
      principal: principalKind === 'owner' ? { kind: 'owner' } : ({ kind: 'guest' } as never),
      interactions: 'none',
      signal,
      dispose: async () => {},
    },
    signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloCompanionUi
}

describe('avenlo/silent-changed event contract', () => {
  it('emits avenlo/silent-changed after committing setSilent(true/false) and rejects non-owner calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-silent-event-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-silent-event-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const silentEvents: boolean[] = []
    const panicEvents: boolean[] = []
    await ctx.plugin({
      name: 'silent-listener-probe',
      apply(subCtx) {
        subCtx.on('avenlo/silent-changed', (silent) => {
          silentEvents.push(silent)
        }, { global: true })
        subCtx.on('avenlo/panic-silent', (silent) => {
          panicEvents.push(silent)
        }, { global: true })
      },
    })

    const owner = ownerClient(ctx, 'owner')
    await expect(owner.setSilent(true, new AbortController().signal)).resolves.toEqual({ silent: true })
    expect(ctx.avenloCompanion.silent()).toBe(true)
    expect(silentEvents).toEqual([true])
    expect(panicEvents).toEqual([])

    await expect(owner.setSilent(false, new AbortController().signal)).resolves.toEqual({ silent: false })
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(silentEvents).toEqual([true, false])

    const guest = ownerClient(ctx, 'guest')
    await expect(guest.setSilent(true, new AbortController().signal)).rejects.toThrow(/拥有者/)
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(silentEvents).toEqual([true, false])
  })

  it('emits avenlo/companion-updated on committed persona/mood/growth mutations without startup noise or listener breakage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-updated-event-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-updated-event-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)

    const updatedEvents: { readonly kind: string }[] = []
    await ctx.plugin({
      name: 'companion-updated-probe',
      apply(subCtx) {
        subCtx.on('avenlo/companion-updated', (detail) => {
          updatedEvents.push(detail)
        }, { global: true })
      },
    })

    let approveQuestion = true
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({
        id: q.id,
        selected: [approveQuestion ? '应用' : '取消'],
      })),
    }))

    class EchoAdapter extends LlmAdapter {
      nextToolCall: { name: string; arguments: object } | undefined
      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        const call = this.nextToolCall
        this.nextToolCall = undefined
        if (call !== undefined) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('ev-adapter-call'),
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const adapter = new EchoAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(companion)

    const agent = await createChatRootAgent(ctx, SessionId('updated-event-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const owner = ownerClient(ctx, 'owner')

    // Initialization & read-only queries must NOT emit avenlo/companion-updated
    owner.persona(sig)
    owner.globalCurrent(sig)
    await owner.getLifeHeroSnapshot(agent.session.id, sig)
    expect(updatedEvents).toEqual([])

    // 1. UI persona save & baseline restore -> kind: 'persona'
    const beforePersona = owner.persona(sig)
    await owner.savePersona(
      { name: '新名字', description: '新设定' },
      { name: beforePersona.name, description: beforePersona.description, style: beforePersona.style },
      sig,
    )
    expect(updatedEvents.at(-1)).toEqual({ kind: 'persona' })
    await owner.savePersonaBaseline(sig)
    const midCount = updatedEvents.length
    await owner.restorePersonaBaseline(sig)
    expect(updatedEvents.slice(midCount)).toEqual([{ kind: 'persona' }])

    // 2. UI growth mutations -> kind: 'growth'
    const added = await owner.addGrowth('说话时保持温柔克制', sig)
    expect(added.retained).toBe(true)
    await owner.editGrowth(added.id, { text: '说话时保持温柔简洁' }, sig)
    await owner.removeGrowth(added.id, sig)
    await owner.setGlobalGrowthEnabled(false, sig)
    await owner.setGlobalGrowthEnabled(true, sig)
    expect(updatedEvents.slice(-5)).toEqual([
      { kind: 'growth' },
      { kind: 'growth' },
      { kind: 'growth' },
      { kind: 'growth' },
      { kind: 'growth' },
    ])

    // 3. UI body comfort -> kind: 'mood', feed/drink/rest -> kind: 'vitals', reroll does NOT emit
    await owner.updateBody({ cycleStart: '2026-11-15' }, sig)
    const countBeforeBody = updatedEvents.length
    await owner.actBody('comfort', '2026-11-27', sig)
    await owner.actBody('feed', '2026-11-27', sig)
    await owner.actBody('drink', '2026-11-27', sig)
    await owner.actBody('rest', '2026-11-27', sig)
    await owner.actBody('reroll', '2026-11-27', sig)
    expect(updatedEvents.slice(countBeforeBody)).toEqual([
      { kind: 'mood' },
      { kind: 'vitals' },
      { kind: 'vitals' },
      { kind: 'vitals' },
    ])

    // 4. Pet interaction mood commit -> kind: 'mood', cooldown skip does NOT emit
    const countBeforePet = updatedEvents.length
    expect(await ctx.avenloCompanion.recordPetInteraction(agent.session.id, 'petting', sig)).toBe(true)
    expect(await ctx.avenloCompanion.recordPetInteraction(agent.session.id, 'petting', sig)).toBe(false)
    expect(updatedEvents.slice(countBeforePet)).toEqual([{ kind: 'mood' }])

    // 5. Model tools -> profile_set ('persona'), mood ('mood'), growth ('growth'); cancelled profile_set does not emit
    const countBeforeTools = updatedEvents.length
    approveQuestion = false
    await executeSingleTool(ctx, {
      name: 'avenlo_companion_profile_set',
      callId: ToolCallId('ev-profile-cancel'),
      arguments: { name: '不会应用' },
      agent,
      signal: sig,
    })
    expect(updatedEvents.slice(countBeforeTools)).toEqual([])

    approveQuestion = true
    const profileToolRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_profile_set',
      callId: ToolCallId('ev-profile-ok'),
      arguments: { name: '工具更新搭子' },
      agent,
      signal: sig,
    })
    expect(profileToolRes.isError).toBe(false)
    const moodToolRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_mood',
      callId: ToolCallId('ev-mood-ok'),
      arguments: { label: '专注', energy_delta: 0.1, reason: '工具测试' },
      agent,
      signal: sig,
    })
    expect(moodToolRes.isError).toBe(false)
    const vitalsToolRes = await executeSingleTool(ctx, {
      name: 'avenlo_companion_vitals',
      callId: ToolCallId('ev-vitals-ok'),
      arguments: { event: 'drank' },
      agent,
      signal: sig,
    })
    expect(vitalsToolRes.isError).toBe(false)
    adapter.nextToolCall = {
      name: 'avenlo_companion_growth',
      arguments: { action: 'add', text: '回答前先给出核心要点' },
    }
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '把语气改简洁并记录习惯' }], source: { kind: 'user', rpcId: 'ev-1' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(false)
    expect(updatedEvents.slice(countBeforeTools)).toEqual([
      { kind: 'persona' },
      { kind: 'mood' },
      { kind: 'vitals' },
      { kind: 'growth' },
    ])

    // 6. Throwing listener must never break main commit flow
    ctx.on('avenlo/companion-updated', () => {
      throw new Error('broken downstream listener')
    }, { global: true })
    const latestPersona = owner.persona(sig)
    await expect(owner.savePersona(
      { name: '监听器异常不阻断' },
      { name: latestPersona.name, description: latestPersona.description, style: latestPersona.style },
      sig,
    )).resolves.toMatchObject({ persona: { name: '监听器异常不阻断' } })
  })

  it('decouples focus-silent vibe preset from global record.silent while emitting updated events for vibe & teaching style', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-vibe-silent-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-vibe-silent-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const silentEvents: boolean[] = []
    const updatedKinds: string[] = []
    await ctx.plugin({
      name: 'vibe-silent-probe',
      apply(subCtx) {
        subCtx.on('avenlo/silent-changed', (silent) => {
          silentEvents.push(silent)
        }, { global: true })
        subCtx.on('avenlo/companion-updated', (detail) => {
          updatedKinds.push(detail.kind)
        }, { global: true })
      },
    })

    const owner = ownerClient(ctx, 'owner')
    const sig = new AbortController().signal

    await owner.setVibePreset('focus-silent', sig)
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(owner.persona(sig).silent).toBe(false)
    expect(ctx.avenloCompanion.proactivity()).toBe(0)
    expect(silentEvents).toEqual([])
    expect(updatedKinds).toContain('vibe')

    await owner.setVibePreset('quiet-companion', sig)
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(owner.persona(sig).silent).toBe(false)
    expect(ctx.avenloCompanion.proactivity()).toBe(25)
    expect(silentEvents).toEqual([])

    const silentCountBeforeNonSilentSwitch = silentEvents.length
    await owner.setVibePreset('chatty-clingy', sig)
    expect(silentEvents).toHaveLength(silentCountBeforeNonSilentSwitch)
    expect(ctx.avenloCompanion.proactivity()).toBe(85)

    const updatedCountBeforeTeaching = updatedKinds.length
    await owner.setTeachingStyle('analogy-first', sig)
    expect(updatedKinds.slice(updatedCountBeforeTeaching)).toContain('persona')

    // Service-level setTeachingStyle must also emit avenlo/companion-updated ('persona')
    const countBeforeServiceStyle = updatedKinds.length
    await ctx.avenloCompanion.setTeachingStyle?.('hands-on-lab', sig)
    expect(updatedKinds.slice(countBeforeServiceStyle)).toContain('persona')

    // Pet vitals interactions (feed / drink) must emit avenlo/companion-updated ('vitals')
    const countBeforeVitalsPet = updatedKinds.length
    await expect(ctx.avenloCompanion.recordPetInteraction(null, 'feed', sig)).resolves.toBe(true)
    expect(updatedKinds.slice(countBeforeVitalsPet)).toEqual(['vitals'])

    const countBeforeDrinkPet = updatedKinds.length
    await expect(ctx.avenloCompanion.recordPetInteraction(null, 'drink', sig)).resolves.toBe(true)
    expect(updatedKinds.slice(countBeforeDrinkPet)).toEqual(['vitals'])

    // recordLearningSignal on a live root session must emit avenlo/companion-updated ('learning')
    await mountAgentLoopTestHarness(ctx)
    const agent = await createChatRootAgent(ctx, SessionId('learning-event-root'), { provider: 'mock', model: 'mock' })
    const countBeforeLearning = updatedKinds.length
    const badRes = await owner.recordLearningSignal('non-existent-session', 'aha', '图论遍历', undefined, undefined, sig)
    expect(badRes).toEqual({ recorded: false })
    expect(updatedKinds.slice(countBeforeLearning)).toEqual([])

    const okRes = await owner.recordLearningSignal(agent.session.id, 'aha', '图论遍历', '图算法实验台', 'BFS 队列推进', sig)
    expect(okRes).toEqual({ recorded: true })
    expect(updatedKinds.slice(countBeforeLearning)).toEqual(['learning'])
  })

  it('keeps expressionStatus().silent false in focus-silent and still clears focus-silent override on setSilent(false)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-unmute-vibe-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-unmute-vibe-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const silentEvents: boolean[] = []
    const updatedKinds: string[] = []
    ctx.on('avenlo/silent-changed', (silent) => { silentEvents.push(silent) })
    ctx.on('avenlo/companion-updated', (detail) => { updatedKinds.push(detail.kind) })

    await mountAgentLoopTestHarness(ctx)
    const rootAgent = await createChatRootAgent(ctx, SessionId('unmute-vibe-root'), { provider: 'mock', model: 'mock' })
    const owner = ownerClient(ctx, 'owner')
    const sig = new AbortController().signal

    await owner.setVibePreset('focus-silent', sig)
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(ctx.avenloCompanion.proactivity()).toBe(0)
    expect(ctx.avenloCompanion.snapshotFor(rootAgent.session.id).proactivity).toBe(0)
    expect(silentEvents).toEqual([])

    const eventsBeforeUnmute = updatedKinds.length
    await expect(owner.setSilent(false, sig)).resolves.toEqual({ silent: false })
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(ctx.avenloCompanion.proactivity()).toBe(50)
    expect(ctx.avenloCompanion.snapshotFor(rootAgent.session.id).proactivity).toBe(50)
    expect(ctx.avenloCompanion.snapshotFor(rootAgent.session.id).posture?.label).toBe('自然')
    expect((await owner.getLifeHeroSnapshot(rootAgent.session.id, sig)).vibePreset).toBe('normal-buddy')
    expect(silentEvents).toEqual([false])
    expect(updatedKinds.slice(eventsBeforeUnmute)).toContain('vibe')

    // Direct store verification for expressionStatus().silent decoupled from proactivity() === 0
    const store = await CompanionStore.open(join(root, 'avenlo-core.sqlite'))
    const sid = SessionId('direct-store-session')
    await store.attachSession(sid)
    await store.setVibePreset('focus-silent', sig)
    expect(store.silent()).toBe(false)
    expect(store.proactivity()).toBe(0)
    expect(store.expressionStatus().silent).toBe(false)
    await store.setSilent(true, sig)
    expect(store.expressionStatus().silent).toBe(true)
    await store.setSilent(false, sig)
    expect(store.silent()).toBe(false)
    expect(store.proactivity()).toBe(50)
    expect(store.currentVibePreset()).toBeUndefined()
    expect(store.expressionStatus().silent).toBe(false)
    expect(store.postureFor(sid)).toEqual({ label: '自然' })

    await store.setVibePreset('quiet-companion', sig)
    await store.setSilent(true, sig)
    await store.setSilent(false, sig)
    expect(store.currentVibePreset()).toBe('quiet-companion')
    expect(store.proactivity()).toBe(25)
    expect(store.expressionStatus().silent).toBe(false)
    store.dispose()
  })

  it('P0-3A: setSilent(false) emits avenlo/panic-silent(false), clears attentionArbiter panicSilent, and exposes service setSilent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-unwedge-panic-'))
    cleanups.push(async () => {
      if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}avenlo-companion-unwedge-panic-`)) {
        throw new Error('unexpected cleanup path')
      }
      await rm(root, { recursive: true, force: true })
    })
    vi.stubEnv('DSH_HOME', root)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)

    const panicEvents: boolean[] = []
    const silentEvents: boolean[] = []
    ctx.on('avenlo/panic-silent', (silent) => { panicEvents.push(silent) })
    ctx.on('avenlo/silent-changed', (silent) => { silentEvents.push(silent) })

    const arbiter = ctx.avenloAttentionArbiter
    arbiter.raiseEscalation({
      sessionId: 'panic-esc-root',
      kind: 'test-alert',
      severity: 'critical',
      title: '测试升级',
      detail: '待恢复确认',
    })
    const owner = ownerClient(ctx, 'owner')
    const sig = new AbortController().signal

    await owner.panicSilence(sig)
    expect(arbiter.getFocusLevel()).toBe('DND_OR_CALL')
    expect(arbiter.listEscalations('panic-esc-root').every(item => item.suspended)).toBe(true)

    await owner.setSilent(false, sig)
    expect(panicEvents).toEqual([true, false])
    expect(silentEvents).toEqual([true, false])
    expect(arbiter.getFocusLevel()).not.toBe('DND_OR_CALL')
    expect(arbiter.listEscalations('panic-esc-root').every(item => !item.suspended)).toBe(true)

    // Even an external avenlo/silent-changed(false) must clear arbiter panicSilentFlag
    await owner.panicSilence(sig)
    expect(arbiter.getFocusLevel()).toBe('DND_OR_CALL')
    ctx.emit('avenlo/silent-changed', false)
    expect(arbiter.listEscalations('panic-esc-root').every(item => !item.suspended)).toBe(true)
    expect(arbiter.getFocusLevel()).not.toBe('DND_OR_CALL')

    // Host service setSilent(true/false) commits and broadcasts cleanly
    expect(typeof ctx.avenloCompanion.setSilent).toBe('function')
    await expect(ctx.avenloCompanion.setSilent?.(true, sig)).resolves.toEqual({ silent: true })
    expect(ctx.avenloCompanion.silent()).toBe(true)
    await expect(ctx.avenloCompanion.setSilent?.(false, sig)).resolves.toEqual({ silent: false })
    expect(ctx.avenloCompanion.silent()).toBe(false)
    expect(panicEvents.at(-1)).toBe(false)
  })
})
