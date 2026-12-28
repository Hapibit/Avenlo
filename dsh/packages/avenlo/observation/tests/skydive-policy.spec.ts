import { executeSingleTool, mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as observation from './_test-barrel.ts'
import { isSkydiveTurn } from '../src/skydive-policy.ts'
import { bindVoiceHandoff } from './skydive-voice-fixture.ts'

class Recorder extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  beforeReply?: (call: number) => Promise<void>
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    await this.beforeReply?.(this.calls.length)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function systemText(call: GenerateOptions): string {
  return JSON.stringify(call.messages.filter(message => message.role === 'system').at(-1)?.content ?? [])
}

function input(skydive: boolean, kind: 'user' | 'avenlo-voice' = 'user', voice = false) {
  const skydiveFlag = skydive ? { skydive: true as const } : {}
  const source = kind === 'avenlo-voice'
    ? { kind, callToken: 'test', transcriptId: 'test', ...skydiveFlag }
    : voice
      ? { kind, form: 'voice-final' as const, callToken: 'test', transcriptId: 'test', ...skydiveFlag }
      : { kind, rpcId: 'test', ...skydiveFlag }
  return createUserMessage({ source, content: [{ type: 'text', text: 'Skydive: click the window' }] })
}

async function fixture(enableControl = true) {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-skydive-test-'))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(PluginState)
  const performAction = vi.fn(async (action: { readonly kind?: string }) => ({ performed: action.kind ?? 'click' }))
  const performExtendedAction = Object.assign(performAction, { verifiedPointer: true as const })
  ctx.provide('avenloObservationBackend', {
    listWindows: async () => [{ id: 100, processName: 'cmd.exe', title: 'Command Prompt', windowId: '100', isForeground: true }],
    inspectScreen: async () => ({ target: 'demo', windows: [] }),
    performAction,
    performExtendedAction,
  })
  const recorder = new Recorder()
  ctx.llm.registerAdapter(['mock'], recorder)
  const attempted = vi.fn(async () => ({}))
  for (const name of ['shell', 'mcp__demo__launch', 'spawn_agent', 'avenlo_readonly_ptc']) {
    ctx.tools.register(defineTool({
      name, description: 'Fixture tool', parameters: {},
      output: { schema: { type: 'object', additionalProperties: false }, render: () => [{ type: 'text', text: 'fixture' }] },
      execute: attempted,
    }))
  }
  bindVoiceHandoff(ctx)
  await ctx.plugin(observation, { enableControl })
  const loop = await mountChatAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('skydive-test'), { provider: 'mock', model: 'mock' })
  let calls = 0
  const execute = (name: string, args: Record<string, unknown> = {}) => executeSingleTool(ctx, {
    name, callId: ToolCallId(`call-${++calls}`), arguments: args, agent, signal: new AbortController().signal,
  })
  return { ctx, recorder, agent, attempted, execute, performAction }
}

it.each(['final', 'handoff'])('limits the very first %s step and restores normal tools in the next ordinary turn', async (kind) => {
  const { agent, recorder, attempted, execute, performAction } = await fixture()
  const results: boolean[] = []
  recorder.beforeReply = async (call) => {
    if (call !== 1) return
    for (const tool of ['shell', 'mcp__demo__launch', 'spawn_agent', 'avenlo_readonly_ptc']) {
      results.push((await execute(tool)).isError)
    }
    await execute('avenlo_observe_windows')
    for (const args of [
      { action: 'set_value' }, { action: 'invoke_element' }, { action: 'click', delivery_mode: 'background' },
      { action: 'batch', steps: [{ action: 'click' }, { action: 'invoke_element' }] },
      { action: 'batch', steps: [{ action: 'click', deliveryMode: 'background' }] },
      { action: 'hotkey', keys: ['Win', 'R'] }, { action: 'click', target: 'cmd.exe', x: 10, y: 10 },
      { action: 'open_url', url: 'https://example.com' },
      { action: 'batch', steps: [{ action: 'open_url', url: 'https://example.com' }] },
    ]) results.push((await execute('avenlo_observe_act', args)).isError)
  }
  agent.followup(input(true, kind === 'handoff' ? 'avenlo-voice' : 'user', kind === 'final'))
  await agent.whenIdle()
  expect(recorder.calls).toHaveLength(1)
  expect(systemText(recorder.calls[0]!)).toContain('Skydive 桌面专用模式')
  // KV-Cache Static Tool Freeze: assembly.tools stays immutable across Skydive & normal turns;
  // runtime guards in tools/pre-execute & ctx.tools.guard enforce desktop-only restrictions.
  const skydiveTools = recorder.calls[0]!.tools ?? []
  expect(skydiveTools.some(t => t.name === 'avenlo_observe_act')).toBe(true)
  // Desktop-only mode blocks non-GUI tools, background delivery, and semantic actions, while allowing hotkeys & cmd.exe target.
  expect(results.slice(0, 9)).toEqual(Array(9).fill(true))
  // Win+R passes policy (rejected later only if no coords/window handle? actually let's check both allowed at policy level)
  expect(results[9]).toBe(false)
  expect(results[10]).toBe(false)
  expect(results.slice(11)).toEqual([true, true])
  expect(attempted).not.toHaveBeenCalled()
  expect(performAction).toHaveBeenCalledTimes(2)
  expect(isSkydiveTurn(agent)).toBe(false)
  agent.followup(input(false))
  await agent.whenIdle()
  expect(recorder.calls[1]!.tools).toEqual(skydiveTools)
  expect(recorder.calls[1]!.tools?.some(t => t.name === 'shell')).toBe(true)
  expect(systemText(recorder.calls[1]!)).not.toContain('Skydive 桌面专用模式')
})

it('applies steering immediately, remains restricted after ordinary steering and never treats the same text as a marker', async () => {
  const { recorder, agent, execute, attempted } = await fixture()
  const outcomes: boolean[] = []
  recorder.beforeReply = async (call) => {
    if (call === 1) agent.steer(input(true, 'avenlo-voice'))
    if (call === 2) agent.steer(input(false))
    outcomes.push((await execute('shell')).isError)
  }
  agent.followup(input(false))
  await agent.whenIdle()
  // KV-Cache Static Tool Freeze: tool schema list stays identical across steering steps, while runtime guard blocks `shell`.
  expect(recorder.calls.map(c => c.tools?.some(t => t.name === 'shell'))).toEqual([true, true, true])
  expect(outcomes).toEqual([true, true, true])
  expect(attempted).not.toHaveBeenCalled()
})

it('does not change the current turn for a queued request and explains when control is off', async () => {
  const { agent, recorder } = await fixture(false)
  const active: boolean[] = []
  recorder.beforeReply = async (call) => {
    if (call === 1) agent.followup(input(true, 'avenlo-voice'))
    active.push(isSkydiveTurn(agent))
  }
  agent.followup(input(false))
  await agent.whenIdle()
  expect(active).toEqual([false, true])
  expect(systemText(recorder.calls[1]!)).toContain('无法代为操作')
  // Tool schemas remain frozen across turns while runtime guard denies control execution when control is off.
  expect(recorder.calls[1]?.tools).toEqual(recorder.calls[0]?.tools)
})

it('keeps the operational constraint under a complete preset with optional context disabled', async () => {
  const { ctx, agent, recorder } = await fixture()
  ctx.systemPrompt.section({ name: 'complete-test', order: 1, complete: true, text: 'test preset' })
  agent.followup(input(true, 'avenlo-voice'))
  await agent.whenIdle()
  const call = recorder.calls[0]!
  expect(systemText(call)).toContain('test preset')
  expect(JSON.stringify(call.messages)).toContain('仅本轮 Skydive')
  // Static tool freeze keeps tool definitions immutable while runtime guard denies non-GUI tools.
  expect(call.tools?.some(tool => tool.name === 'avenlo_observe_act')).toBe(true)
})

it('rejects bare user rpc and bare avenlo-voice skydive: true spoofing and requires callToken, transcriptId, and voice presence for trusted R2 turns', async () => {
  const { ctx, agent, recorder, execute } = await fixture()
  const presence = ctx.get('avenloVoicePresence') as { currentSkydiveInstruction: (sid: string, msgId: string) => string | undefined }
  const turns = ctx.get('avenloSkydiveTurns') as { isTrustedR2Turn: (sid: SessionId) => boolean }
  const origCheck = presence.currentSkydiveInstruction
  presence.currentSkydiveInstruction = () => undefined
  try {
    let forgedUserTurnActive: boolean | undefined
    let forgedVoiceTurnActive: boolean | undefined
    let unverifiedVoiceR2Trusted: boolean | undefined
    recorder.beforeReply = async (call) => {
      if (call === 1) forgedUserTurnActive = isSkydiveTurn(agent)
      if (call === 2) forgedVoiceTurnActive = isSkydiveTurn(agent)
      if (call === 3) unverifiedVoiceR2Trusted = turns.isTrustedR2Turn(agent.session.id)
    }
    agent.followup(createUserMessage({ source: { kind: 'user', rpcId: 'rpc-direct', skydive: true }, content: [{ type: 'text', text: 'rpc' }] }))
    await agent.whenIdle()
    expect(forgedUserTurnActive).toBe(false)

    agent.followup(createUserMessage({ source: { kind: 'avenlo-voice', skydive: true }, content: [{ type: 'text', text: 'bare-voice' }] }))
    await agent.whenIdle()
    expect(forgedVoiceTurnActive).toBe(false)

    agent.followup(createUserMessage({
      source: { kind: 'avenlo-voice', callToken: 'tok-unverified', transcriptId: 'tr-unverified', skydive: true },
      content: [{ type: 'text', text: 'unverified-voice' }],
    }))
    await agent.whenIdle()
    expect(unverifiedVoiceR2Trusted).toBe(false)
  } finally {
    presence.currentSkydiveInstruction = origCheck
  }

  let verifiedVoiceR2Trusted: boolean | undefined
  const midTurnScreenErrors: boolean[] = []
  const midTurnActErrors: boolean[] = []
  recorder.beforeReply = async (call) => {
    if (call === 4) {
      verifiedVoiceR2Trusted = turns.isTrustedR2Turn(agent.session.id)
      const m2 = createUserMessage({
        source: { kind: 'avenlo-voice', callToken: 'tok-ok', transcriptId: 'tr-ok-2', skydive: true },
        content: [{ type: 'text', text: 'voice' }],
      })
      agent.steer(m2)
      midTurnScreenErrors.push((await execute('avenlo_observe_screen', { target: 'screen' })).isError)
      midTurnActErrors.push((await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })).isError)
    }
  }
  agent.followup(input(true, 'avenlo-voice'))
  await agent.whenIdle()
  expect(verifiedVoiceR2Trusted).toBe(true)
  expect(recorder.calls[3]?.tools?.some(t => t.name === 'avenlo_observe_act')).toBe(true)
  expect(midTurnScreenErrors).toEqual([false])
  expect(midTurnActErrors).toEqual([false])
})

it('keeps avenlo_observe_act across 5 consecutive steps with mid-turn pause/resume', async () => {
  const { ctx, agent, recorder, execute } = await fixture()
  const pulse = ctx.get('avenloDesktopPulse') as {
    handleSkydivePlayControl: (sid: string, action: 'pause' | 'resume') => { handled: boolean; phase: string }
  }
  const hasActToolPerStep: boolean[] = []
  const pausedDenialReasons: string[] = []
  recorder.beforeReply = async (call) => {
    hasActToolPerStep.push(recorder.calls.at(-1)?.tools?.some(t => t.name === 'avenlo_observe_act') === true)
    if (call <= 5) {
      agent.steer(createUserMessage({ source: { kind: 'avenlo-voice', callToken: 'test', transcriptId: `step-${call}`, skydive: true }, content: [{ type: 'text', text: `step-${call}` }] }))
      if (call === 2) {
        pulse.handleSkydivePlayControl(String(agent.session.id), 'pause')
        const res = await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
        pausedDenialReasons.push(JSON.stringify(res.content))
      } else if (call === 3) {
        const res = await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
        pausedDenialReasons.push(JSON.stringify(res.content))
        pulse.handleSkydivePlayControl(String(agent.session.id), 'resume')
      }
      await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
    }
  }
  agent.followup(input(true, 'user', true))
  await agent.whenIdle()
  expect(hasActToolPerStep.slice(0, 5)).toEqual([true, true, true, true, true])
  expect(pausedDenialReasons.every(r => r.includes('已暂停，等你说继续'))).toBe(true)
})

it('blocks follow-up avenlo_observe_act in the same turn after voice stop/revocation', async () => {
  const { ctx, agent, recorder, execute } = await fixture()
  const pulse = ctx.get('avenloDesktopPulse') as {
    handleSkydivePlayControl: (sid: string, action: 'stop') => { handled: boolean; phase: string }
  }
  const denied: string[] = []
  recorder.beforeReply = async (call) => {
    if (call === 1) {
      pulse.handleSkydivePlayControl(String(agent.session.id), 'stop')
      const res = await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
      denied.push(JSON.stringify(res.content))
    }
  }
  agent.followup(input(true, 'user', true))
  await agent.whenIdle()
  expect(denied).toHaveLength(1)
  expect(denied[0]).toContain('当前前台控制不可用')
})

it('purges all queued skydive inbox messages on hangup and restores kernel+consent on fresh beginSkydiveCall reconnect', async () => {
  const { ctx, agent, recorder, execute } = await fixture()
  const pulse = ctx.get('avenloDesktopPulse') as {
    releaseSkydiveLease: (sid: string) => void
    beginSkydiveCall: (sid: string, startedAtMs?: number, options?: { readonly shareScreen?: boolean }) => void
    isLiveVisionActive?: (sid: string) => boolean
    handleSkydivePlayControl: (sid: string, action: 'stop') => { handled: boolean }
    dispatchSkydiveReflexKey: (
      sid: string,
      req: { kind: string; name?: string; key?: string },
    ) => Promise<{ handled: boolean; reason?: string }>
  }
  const sid = String(agent.session.id)
  const m1 = input(true, 'user', true)
  const m2 = createUserMessage({ source: { kind: 'avenlo-voice', callToken: 'test', transcriptId: 'queued-2', skydive: true }, content: [{ type: 'text', text: 'second queued' }] })
  const nonSkydive = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'normal chat' }] })
  agent.inbox.append('next-turn', m1)
  agent.inbox.append('next-turn', m2)
  agent.inbox.append('next-turn', nonSkydive)
  expect(agent.inbox.nextTurn).toHaveLength(3)

  pulse.releaseSkydiveLease(sid)

  // Both consecutive skydive messages are removed (safe snapshot iteration) while normal chat remains untouched.
  expect(agent.inbox.nextTurn.map(m => m.id)).toEqual([nonSkydive.id])
  // While hung up (revoked), quick actions are blocked with control_stopped.
  expect(await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' }))
    .toEqual({ handled: false, reason: 'control_stopped' })

  // Explicit shareScreen:false or omitted options MUST fail closed without granting control:screen.
  pulse.beginSkydiveCall(sid, Date.now(), { shareScreen: false })
  expect(pulse.isLiveVisionActive?.(sid)).toBe(false)
  expect(await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' }))
    .toEqual({ handled: false, reason: 'no_control_consent' })

  // Fresh Skydive call reconnect with explicit shareScreen:true restores CALL_START + control:screen grant.
  const firstCallStartedAt = Date.now()
  pulse.beginSkydiveCall(sid, firstCallStartedAt, { shareScreen: true })
  const afterReconnect = await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' })
  expect(afterReconnect.reason).not.toBe('control_stopped')
  expect(afterReconnect.reason).not.toBe('no_control_consent')

  // Explicit stop / hard revoke blocks delayed session.started from an earlier call, while a newer call recovers.
  const ownerCtx = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as never })
  const ui = ownerCtx.get('avenloObservationUi') as {
    interruptCoDrive: (input: { sessionId?: string; reason: string }, signal: AbortSignal) => Promise<unknown>
    getActiveTakeoverLease: (sessionId: SessionId) => { readonly leaseId?: string; readonly armed: boolean }
  }
  // beginSkydiveCall silently prewarms the CoDrive takeover lease before the first tool action executes.
  expect(ui.getActiveTakeoverLease(agent.session.id).leaseId).toBeDefined()

  const preRevokeCallStart = Date.now() - 50
  await ui.interruptCoDrive({ sessionId: sid, reason: 'panic' }, new AbortController().signal)
  pulse.beginSkydiveCall(sid, preRevokeCallStart)
  expect(await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' }))
    .toEqual({ handled: false, reason: 'control_stopped' })

  // A stale background Skydive message created BEFORE panic arriving late into inbox MUST NOT resurrect CALL_START.
  const denied: string[] = []
  recorder.beforeReply = async () => {
    if (!isSkydiveTurn(agent)) return
    const res = await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
    denied.push(JSON.stringify(res.content))
  }
  agent.followup(createUserMessage({
    source: { kind: 'avenlo-voice', callToken: 'test', transcriptId: 'stale-pre-panic', skydive: true, createdAtMs: preRevokeCallStart },
    content: [{ type: 'text', text: 'stale pre-panic task' }],
  }))
  await agent.whenIdle()
  expect(denied).toHaveLength(1)
  expect(denied[0]).toContain('当前前台控制不可用')
  expect(await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' }))
    .toEqual({ handled: false, reason: 'control_stopped' })

  pulse.beginSkydiveCall(sid, Date.now() + 50, { shareScreen: true })
  const afterNewCall = await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' })
  expect(afterNewCall.reason).not.toBe('control_stopped')
  expect(afterNewCall.reason).not.toBe('no_control_consent')
})

it('blocks delayed Skydive message with stale controlEpoch even when createdAtMs is after the hard revoke', async () => {
  const { ctx, agent, recorder, execute } = await fixture()
  const pulse = ctx.get('avenloDesktopPulse') as {
    currentSkydiveControlEpoch: (sid: string) => number
    beginSkydiveCall: (sid: string, startedAtMs?: number, options?: { readonly shareScreen?: boolean }) => void
    handleSkydivePlayControl: (sid: string, action: 'stop') => { handled: boolean }
    dispatchSkydiveReflexKey: (
      sid: string,
      req: { kind: string; name?: string; key?: string },
    ) => Promise<{ handled: boolean; reason?: string }>
  }
  const sid = String(agent.session.id)
  pulse.beginSkydiveCall(sid, Date.now(), { shareScreen: true })
  const epochBeforeStop = pulse.currentSkydiveControlEpoch(sid)

  pulse.handleSkydivePlayControl(sid, 'stop')
  const epochAfterStop = pulse.currentSkydiveControlEpoch(sid)
  expect(epochAfterStop).toBe(epochBeforeStop + 1)

  const denied: string[] = []
  recorder.beforeReply = async () => {
    if (!isSkydiveTurn(agent)) return
    const res = await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })
    denied.push(JSON.stringify(res.content))
  }
  // Future createdAtMs MUST NOT bypass stale controlEpoch.
  agent.followup(createUserMessage({
    source: { kind: 'avenlo-voice', callToken: 'test', transcriptId: 'stale-epoch', skydive: true, createdAtMs: Date.now() + 5_000, controlEpoch: epochBeforeStop },
    content: [{ type: 'text', text: 'delayed pre-stop task' }],
  }))
  await agent.whenIdle()
  expect(denied).toHaveLength(1)
  expect(denied[0]).toContain('当前前台控制不可用')
  expect(await pulse.dispatchSkydiveReflexKey(sid, { kind: 'key', key: 'PageDown' }))
    .toEqual({ handled: false, reason: 'control_stopped' })

  // A message stamped with the current epoch restores control cleanly.
  const allowed: boolean[] = []
  recorder.beforeReply = async () => {
    if (!isSkydiveTurn(agent)) return
    allowed.push((await execute('avenlo_observe_act', { action: 'click', target: 'screen', x: 10, y: 10 })).isError)
  }
  agent.followup(createUserMessage({
    source: { kind: 'avenlo-voice', callToken: 'test', transcriptId: 'fresh-epoch', skydive: true, createdAtMs: Date.now() + 10_000, controlEpoch: epochAfterStop },
    content: [{ type: 'text', text: 'fresh post-stop task' }],
  }))
  await agent.whenIdle()
  expect(allowed).toEqual([false])
})
