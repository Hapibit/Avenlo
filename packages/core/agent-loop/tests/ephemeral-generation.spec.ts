import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'

it('generates an ephemeral reply without adding it to the Session', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('synthetic reply')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-success-fixture'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = await agent.tryGenerateEphemeral({ prompt: 'synthetic prompt', signal: new AbortController().signal })
    expect(result).toEqual({ kind: 'text', text: 'synthetic reply' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('retries a reasoning-only token limit to recover ephemeral text without logging either attempt', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const truncated = maxTokensResponse('')
  const adapter = new MockAdapter([
    [{ type: 'block-start', index: 0, blockType: 'reasoning' }, ...truncated.slice(-1)],
    options => (options.maxTokens ?? 0) > 128 ? textResponse('理由之后的回答') : maxTokensResponse(''),
  ])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-reasoning-budget'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = await agent.tryGenerateEphemeral({ prompt: '合成测试', signal: new AbortController().signal })
    expect(result).toEqual({ kind: 'text', text: '理由之后的回答' })
    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents()).toEqual(before)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('uses one bounded ephemeral request when an explicit budget runs out during reasoning', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([
    [{ type: 'block-start', index: 0, blockType: 'reasoning' }, ...maxTokensResponse('').slice(-1)],
    textResponse('This reply belongs to a second request'),
  ])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-explicit-budget'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = await agent.tryGenerateEphemeral({
      prompt: 'Only try once within the specified output budget.',
      signal: new AbortController().signal,
      maxOutputTokens: 256,
    })
    expect(result).toEqual({ kind: 'unavailable' })
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]).toMatchObject({ provider: 'mock', model: 'mock', maxTokens: 256 })
    expect(adapter.requests[0]?.tools).toBeUndefined()
    expect(agent.session.snapshotEvents()).toEqual(before)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('rejects invalid ephemeral budgets before dispatching a model request', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('valid reply')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-invalid-budget'), { provider: 'mock', model: 'mock' })
    const signal = new AbortController().signal
    for (const budget of [0, -1, 2049, 128.5, NaN, Infinity]) {
      await expect(agent.tryGenerateEphemeral({
        prompt: 'A prompt that otherwise qualifies.',
        signal,
        maxOutputTokens: budget,
      })).resolves.toEqual({ kind: 'unavailable' })
    }
    expect(adapter.requests).toEqual([])
    await expect(agent.tryGenerateEphemeral({
      prompt: 'A prompt with a valid explicit budget.',
      signal,
      maxOutputTokens: 2048,
    })).resolves.toEqual({ kind: 'text', text: 'valid reply' })
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.maxTokens).toBe(2048)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('fails closed without a trusted ephemeral capability', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let intercepted = false
  ctx.on('llm/stream', (_options, next) => { intercepted = true; return next() })
  const adapter = new MockAdapter([textResponse('synthetic reply')])
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-fixture'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = await agent.tryGenerateEphemeral({ prompt: 'synthetic prompt', signal: new AbortController().signal })
    expect(result).toEqual({ kind: 'unavailable' })
    expect(adapter.requests).toEqual([])
    expect(intercepted).toBe(false)
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})


it('keeps maintenance independent when ephemeral generation is unavailable', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(['hang-slow'])
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-cancel-fixture'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = agent.tryGenerateEphemeral({ prompt: 'synthetic', signal: new AbortController().signal })
    await Promise.resolve()
    await agent.runMaintenance(async () => {})
    expect(await result).toEqual({ kind: 'unavailable' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})


it('cancels ephemeral work without delaying foreground input', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(['hang', textResponse('foreground')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-interrupt-fixture'), { provider: 'mock', model: 'mock' })
    const result = agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })
    await vi.waitFor(() =>{  expect(adapter.requests).toHaveLength(1) })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'foreground' }], source: { kind: 'user' } }))
    expect(await result).toEqual({ kind: 'unavailable' })
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain('temporary')
  } finally {
    await ctx.fiber.dispose()
  }
})


it('rejects a transient response containing a tool call', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([toolCallResponse('fixture', 'unsafe', {})])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-tool-fixture'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    expect(await agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })).toEqual({ kind: 'unavailable' })
    expect(adapter.requests[0]?.tools).toBeUndefined()
    expect(agent.session.snapshotEvents()).toEqual(before)
  } finally {
    await ctx.fiber.dispose()
  }
})


it('uses the dynamically selected route while bypassing stream middleware and caps output tokens', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let intercepted = false
  ctx.on('llm/stream', (_options, next) => { intercepted = true; return next() })
  ctx.on('agent/request', async (_event, next) => ({ ...await next(), provider: 'selected', model: 'selected-model', maxTokens: 1000 }))
  const adapter = new MockAdapter([textResponse('routed')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['selected'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-routing-fixture'), { provider: 'initial', model: 'initial' })
    expect(await agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })).toEqual({ kind: 'text', text: 'routed' })
    expect(adapter.requests[0]).toMatchObject({ provider: 'selected', model: 'selected-model', maxTokens: 128 })
    expect(intercepted).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it('times out stalled ephemeral generation', async () => {
  vi.useFakeTimers()
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new MockAdapter(['hang'])
    const prepare = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (...args) => {
      const call = await prepare(...args)
      return { ...call, streamEphemeral: options => call.stream(options) }
    }
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-timeout-fixture'), { provider: 'mock', model: 'mock' })
    const result = agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })
    await vi.advanceTimersByTimeAsync(30000)
    expect(await result).toEqual({ kind: 'unavailable' })
  } finally { await ctx.fiber.dispose(); vi.useRealTimers() }
})


it('does not dispatch a transient request after foreground starts during route selection', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  let first = true
  ctx.on('agent/request', async (_event, next) => {
    const config = await next()
    if (first) { first = false; entered(); await gate }
    return config
  })
  const adapter = new MockAdapter([textResponse('foreground')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-route-race-fixture'), { provider: 'mock', model: 'mock' })
    const result = agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })
    await started
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'foreground' }], source: { kind: 'user' } }))
    release()
    expect(await result).toEqual({ kind: 'unavailable' })
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('temporary')
  } finally { release(); await ctx.fiber.dispose() }
})


it('does not start transient work when the inbox already has pending input', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('unexpected')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-pending-fixture'), { provider: 'mock', model: 'mock' })
    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'pending' }], source: { kind: 'user' } }))
    expect(await agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })).toEqual({ kind: 'unavailable' })
    expect(adapter.requests).toEqual([])
  } finally { await ctx.fiber.dispose() }
})


it('returns on timeout even if a route hook does not observe cancellation', async () => {
  vi.useFakeTimers()
  const ctx = new Context()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.on('agent/request', async (_event, next) => { const config = await next(); await gate; return config })
    const adapter = new MockAdapter([textResponse('unexpected')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-stalled-route'), { provider: 'mock', model: 'mock' })
    const result = agent.tryGenerateEphemeral({ prompt: 'temporary', signal: new AbortController().signal })
    await vi.advanceTimersByTimeAsync(30000)
    expect(await result).toEqual({ kind: 'unavailable' })
    release()
    await Promise.resolve()
    expect(adapter.requests).toEqual([])
  } finally { release(); await ctx.fiber.dispose(); vi.useRealTimers() }
})

it('assembles read-only system prompt and refreshed runtime context when includeSystemContext is true without mutating Session or RuntimeContextProjection', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let moodRevision = 1
  ctx.systemPrompt.section({ name: 'companion:persona', order: 10, text: '你是个性化搭子大肥鱼。' })
  ctx.systemPrompt.context({
    name: 'plugin-state:current',
    order: 220,
    required: true,
    interpolate: false,
    text: () => `<current_plugin_state>{"mood":${moodRevision}}</current_plugin_state>`,
  })
  ctx.systemPrompt.context({
    name: 'avenlo-memory:recent',
    order: 230,
    required: true,
    interpolate: false,
    text: () => '<recent_memory>喜欢简洁自然的回复</recent_memory>',
  })
  ctx.on('agent/request', async (_event, next) => {
    const config = await next()
    moodRevision = 2
    return config
  }, { global: true })
  const adapter = new MockAdapter([textResponse('大肥鱼在呢'), textResponse('foreground reply')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-system-context-fixture'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const result = await agent.tryGenerateEphemeral({
      prompt: '请以搭子的身份说一句简短的话',
      includeSystemContext: true,
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ kind: 'text', text: '大肥鱼在呢' })
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.system).toBe('你是个性化搭子大肥鱼。')
    expect(adapter.requests[0]?.messages).toHaveLength(1)
    const message = adapter.requests[0]?.messages[0]
    expect(message?.role).toBe('user')
    expect(message?.content).toHaveLength(1)
    const textBlock = message?.content[0]
    expect(textBlock?.type).toBe('text')
    const combinedText = textBlock?.type === 'text' ? textBlock.text : ''
    expect(combinedText).toContain('<current_plugin_state>{"mood":2}</current_plugin_state>')
    expect(combinedText).toContain('<recent_memory>喜欢简洁自然的回复</recent_memory>')
    expect(combinedText.endsWith('\n\n请以搭子的身份说一句简短的话')).toBe(true)

    // A subsequent real turn with identical runtime context must still project and commit runtime-context,
    // proving tryGenerateEphemeral did not advance RuntimeContextProjection state.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'foreground' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    const foregroundText = adapter.requests[1]?.messages
      .flatMap(message => message.content)
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map(block => block.text)
      .join('\n')
    expect(foregroundText).toContain('<current_plugin_state>{"mood":2}</current_plugin_state>')
    expect(agent.session.snapshotEvents().some(
      event => event.type === 'user/message' && event.data.source.kind === 'runtime-context',
    )).toBe(true)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('omits system prompt and runtime context by default and omits empty runtime context when includeSystemContext is true', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.systemPrompt.section({ name: 'companion:persona', order: 10, text: '你是个性化搭子大肥鱼。' })
  ctx.systemPrompt.context({ name: 'optional:note', order: 100, text: 'suppressed optional context' })
  const adapter = new MockAdapter([textResponse('plain'), textResponse('with-system-only')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-default-context-fixture'), { provider: 'mock', model: 'mock' })
    expect(await agent.tryGenerateEphemeral({
      prompt: 'default call',
      signal: new AbortController().signal,
    })).toEqual({ kind: 'text', text: 'plain' })
    expect(adapter.requests[0]?.system).toBeUndefined()
    expect(adapter.requests[0]?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'default call' }] },
    ])

    expect(await agent.tryGenerateEphemeral({
      prompt: 'system only call',
      includeSystemContext: true,
      signal: new AbortController().signal,
    })).toEqual({ kind: 'text', text: 'with-system-only' })
    expect(adapter.requests[1]?.system).toBe('你是个性化搭子大肥鱼。')
    expect(adapter.requests[1]?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'system only call' }] },
    ])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('retries with expanded budget when reasoning leaves truncated partial text at max-tokens', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([
    [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: '先思考一下' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先思考一下' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: '半截' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '半截' } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 128 } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    options => (options.maxTokens ?? 0) === 2048 ? textResponse('扩容后的完整回答') : maxTokensResponse('半截'),
    // Non-reasoning max-tokens still does not retry.
    maxTokensResponse('非推理截断'),
  ])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-reasoning-partial-budget'), { provider: 'mock', model: 'mock' })
    const before = agent.session.snapshotEvents()
    const recovered = await agent.tryGenerateEphemeral({ prompt: '合成测试', signal: new AbortController().signal })
    expect(recovered).toEqual({ kind: 'text', text: '扩容后的完整回答' })
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[0]?.maxTokens).toBe(128)
    expect(adapter.requests[1]?.maxTokens).toBe(2048)

    const nonReasoning = await agent.tryGenerateEphemeral({ prompt: '非推理测试', signal: new AbortController().signal })
    expect(nonReasoning).toEqual({ kind: 'unavailable' })
    expect(adapter.requests).toHaveLength(3)
    expect(agent.session.snapshotEvents()).toEqual(before)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('releases ephemeral slot immediately on abort so a back-to-back request succeeds while the aborted stream unwinds', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(['hang-slow', textResponse('second reply')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-abort-reentry'), { provider: 'mock', model: 'mock' })
    const firstAbort = new AbortController()
    const first = agent.tryGenerateEphemeral({ prompt: 'first prompt', signal: firstAbort.signal })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    firstAbort.abort()
    expect(await first).toEqual({ kind: 'unavailable' })

    // Immediately issue a second request while the first stream is still unwinding (~50ms).
    const second = await agent.tryGenerateEphemeral({ prompt: 'second prompt', signal: new AbortController().signal })
    expect(second).toEqual({ kind: 'text', text: 'second reply' })
    expect(adapter.requests).toHaveLength(2)
    // Allow the slow first stream's finally block to settle without disturbing subsequent state.
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(agent.session.snapshotEvents()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('refreshes runtime context on budget retry without emitting consecutive user messages', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  let revision = 0
  ctx.systemPrompt.section({ name: 'companion:persona', order: 10, text: '搭子人设' })
  ctx.systemPrompt.context({
    name: 'plugin-state:current',
    order: 220,
    required: true,
    interpolate: false,
    text: () => `<state rev="${revision}" />`,
  })
  ctx.on('agent/request', async (_event, next) => {
    revision += 1
    return await next()
  }, { global: true })
  const adapter = new MockAdapter([
    [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: '截' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '截' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    textResponse('刷新后的回答'),
  ])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-retry-refresh-context'), { provider: 'mock', model: 'mock' })
    const result = await agent.tryGenerateEphemeral({
      prompt: '请打个招呼',
      includeSystemContext: true,
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ kind: 'text', text: '刷新后的回答' })
    expect(adapter.requests).toHaveLength(2)
    for (const request of adapter.requests) {
      for (let i = 1; i < request.messages.length; i += 1) {
        expect(request.messages[i - 1]?.role === 'user' && request.messages[i]?.role === 'user').toBe(false)
      }
      expect(request.messages).toHaveLength(1)
    }
    const firstBlock = adapter.requests[0]?.messages[0]?.content[0]
    const secondBlock = adapter.requests[1]?.messages[0]?.content[0]
    expect(firstBlock?.type === 'text' ? firstBlock.text : '').toContain('<state rev="1" />')
    expect(secondBlock?.type === 'text' ? secondBlock.text : '').toContain('<state rev="2" />')
  } finally {
    await ctx.fiber.dispose()
  }
})

it('marks ephemeral system-context assembly and refresh as readonly', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const observed: { preAssemble: (boolean | undefined)[]; assemble: (boolean | undefined)[]; context: (boolean | undefined)[] } = {
    preAssemble: [],
    assemble: [],
    context: [],
  }
  ctx.on('system-prompt/pre-assemble', (context) => { observed.preAssemble.push(context.readonly) })
  ctx.on('system-prompt/assemble', (_assembly, context, next) => {
    observed.assemble.push(context.readonly)
    return next()
  })
  ctx.systemPrompt.context({
    name: 'probe:readonly',
    order: 220,
    required: true,
    interpolate: false,
    text: (context) => {
      observed.context.push(context.readonly)
      return 'ok'
    },
  })
  const adapter = new MockAdapter([textResponse('ephemeral ok')])
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-readonly-flag'), { provider: 'mock', model: 'mock' })
    const result = await agent.tryGenerateEphemeral({
      prompt: 'probe',
      includeSystemContext: true,
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ kind: 'text', text: 'ephemeral ok' })
    expect(observed.preAssemble).toEqual([true])
    expect(observed.assemble).toEqual([true])
    expect(observed.context).toEqual([true, true])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('prefers the lowest supported reasoning effort by default and preserves configured effort when preferLowReasoning is false', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(
    [textResponse('low reasoning reply'), textResponse('high reasoning reply')],
    {
      efforts: [
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    },
  )
  const prepare = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const call = await prepare(...args)
    return { ...call, streamEphemeral: options => call.stream(options) }
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  try {
    const agent = await ctx.agentLoop.create(SessionId('ephemeral-reasoning-effort'), {
      provider: 'mock',
      model: 'mock',
      reasoningEffort: ReasoningEffortId('high'),
    })
    const defaultResult = await agent.tryGenerateEphemeral({
      prompt: 'default low reasoning',
      signal: new AbortController().signal,
    })
    expect(defaultResult).toEqual({ kind: 'text', text: 'low reasoning reply' })
    expect(adapter.requests[0]?.reasoningEffort).toBe('off')

    const preservedResult = await agent.tryGenerateEphemeral({
      prompt: 'preserve high reasoning',
      preferLowReasoning: false,
      signal: new AbortController().signal,
    })
    expect(preservedResult).toEqual({ kind: 'text', text: 'high reasoning reply' })
    expect(adapter.requests[1]?.reasoningEffort).toBe('high')
  } finally {
    await ctx.fiber.dispose()
  }
})
