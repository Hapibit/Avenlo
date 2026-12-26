import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, TurnBoundaryProjection } from '@deepseek-ai/dsh-agent'
import type {
  ConfigureCall,
  GenerateOptions,
  LlmCallConfig,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { buildSessionHeader, checkSessionLog, SessionId, SessionSeq, type SessionEvent, type SessionHeaderMeta, type UserMessage } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderSession } from '../src/provider/types.ts'

export function createFakeAliyunProvider(overrides: {
  sessionOwned?: boolean
  onConnect?: (events: VoiceProviderEvents) => Promise<void> | void
  onClose?: () => Promise<void> | void
  onSend?: (message: unknown) => Promise<void> | void
} = {}) {
  let latestEvents: VoiceProviderEvents | undefined
  const provider: VoiceProvider = {
    kind: 'aliyun',
    status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (_input, events): Promise<VoiceProviderSession> => {
      latestEvents = events
      return {
        kind: 'aliyun',
        callId: 'fixture-call',
        transport: 'aliyun-websocket',
        ...(overrides.sessionOwned ? { sessionOwned: true } : {}),
        connect: async () => { await overrides.onConnect?.(events) },
        send: async (message) => { await overrides.onSend?.(message) },
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => { await overrides.onClose?.() },
      }
    },
  }
  return { provider, getEvents: () => latestEvents }
}

export function createDetachedTestSession(
  id: SessionId | string,
  seed?: readonly SessionEvent[],
  meta?: SessionHeaderMeta,
  ctx?: Context,
): Session {
  const sessionId = typeof id === 'string' ? SessionId(id) : id
  const header = buildSessionHeader(sessionId, meta)
  const log = checkSessionLog(sessionId, header, seed, undefined, 'snapshot')
  const dataService = new MemorySessionDataService(ctx ?? new Context())
  return Session.fromData(new ArraySessionData(log, dataService), { mode: 'create' })
}

export function provideTestSessionProjections(ctx: Context): void {
  const projectionsKey: string = 'sessionProjections'
  const states = new Map<string, () => unknown>()
  ctx.provide(projectionsKey, {
    register<T>(definition: { readonly key: string; readonly init: () => T }) {
      states.set(definition.key, definition.init)
      return {
        stateOf: () => definition.init(),
      }
    },
    stateOf: (_targetSession: Session, key: string) => states.get(key)?.(),
  })
}

export function createTestAgent(id = 'fixture-session', initialEvents: SessionEvent[] = []) {
  const ctx = new Context()
  const events: SessionEvent[] = [...initialEvents]
  const seed = initialEvents.length > 0
    ? initialEvents.map((event, index) => ({ ...event, seq: SessionSeq(index) }))
    : undefined
  const session = Object.assign(createDetachedTestSession(SessionId(id), seed, undefined, ctx), {
    snapshotEvents: () => events,
  })
  let turnBoundary: TurnBoundaryProjection = {
    openTurnStartSeq: null,
    lastStepStartSeq: null,
    lastStepBoundary: null,
    lastTurn: 0,
  }
  const applyTurnBoundary = (event: SessionEvent): void => {
    if (event.type === 'turn/start') {
      turnBoundary = {
        openTurnStartSeq: event.seq,
        lastStepStartSeq: null,
        lastStepBoundary: null,
        lastTurn: event.data.turn,
      }
    } else if (event.type === 'step/start') {
      turnBoundary = {
        ...turnBoundary,
        lastStepStartSeq: event.seq,
        lastStepBoundary: { kind: 'start', seq: event.seq },
      }
    } else if (event.type === 'step/end') {
      turnBoundary = {
        ...turnBoundary,
        lastStepBoundary: { kind: 'end', seq: event.seq },
      }
    } else if (event.type === 'turn/end') {
      const endedTurn = typeof event.data.turn === 'number' ? event.data.turn : turnBoundary.lastTurn
      turnBoundary = { ...turnBoundary, openTurnStartSeq: null, lastTurn: endedTurn }
    }
  }
  for (const event of seed ?? []) applyTurnBoundary(event)
  ctx.on('session/event', (targetSession, event) => {
    if (targetSession === session) applyTurnBoundary(event)
  })
  const projectionsKey: string = 'sessionProjections'
  ctx.provide(projectionsKey, {
    stateOf: (targetSession: Session, key: string) =>
      targetSession === session && key === 'turnBoundary' ? turnBoundary : undefined,
  })
  const followup = vi.fn<(message: UserMessage) => void>()
  const steer = vi.fn<(message: UserMessage) => void>()
  let status: Agent['status'] = 'idle'
  const agent: Agent = {
    id: SessionId(id),
    options: {},
    session,
    model: {
      current: () => undefined,
      select() {},
    },
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear() {},
      append() {},
      prepend() {},
      replace: () => false,
      remove: () => false,
      splice: () => [],
    },
    get status() {
      return status
    },
    ctx,
    cancel() {},
    whenIdle: async () => {},
    runMaintenance: async task => task(new AbortController().signal),
    wake() {},
    send() {},
    followup,
    steer,
    inject() {},
  }
  return {
    agent,
    ctx,
    session,
    events,
    followup,
    steer,
    setStatus: (next: Agent['status']) => {
      status = next
    },
  }
}

export function createTestRegistry() {
  const { agent } = createTestAgent()
  const { provider } = createFakeAliyunProvider()
  return new LiveCallRegistry(() => agent, { aliyun: provider })
}

export function createHttpExchange(options: {
  method: string
  headers?: Record<string, string>
  body?: string | Buffer
}) {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' })
  const req = new IncomingMessage(socket)
  req.method = options.method
  req.headers = { host: '127.0.0.1', ...options.headers }
  if (options.body !== undefined) {
    req.push(typeof options.body === 'string' ? Buffer.from(options.body) : options.body)
  }
  req.push(null)
  const res = new ServerResponse(req)
  const chunks: Buffer[] = []
  const writeHead = vi.spyOn(res, 'writeHead')
  const end = vi.spyOn(res, 'end').mockImplementation(((chunk?: unknown) => {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    return res
  }) as ServerResponse['end'])
  return {
    socket,
    req,
    res,
    writeHead,
    end,
    bodyText: () => Buffer.concat(chunks).toString('utf8'),
    bodyBuffer: () => Buffer.concat(chunks),
  }
}

export async function mountRouteRegistry(
  registry: LiveCallRegistry = createTestRegistry(),
  install: (ctx: Context, registry: LiveCallRegistry) => void,
  options: { defaultAdmission?: boolean } = {},
) {
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
  const upgrades = new Map<string, (req: IncomingMessage, socket: Socket, head: Buffer) => void>()
  const ctx = new Context()
  if (options.defaultAdmission !== false) provideOwnerAdmission(ctx)
  const webServerKey: string = 'webServer'
  ctx.provide(webServerKey, {
    register: (route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
    registerUpgrade: (route: { path: string; handler: (req: IncomingMessage, socket: Socket, head: Buffer) => void }) => {
      upgrades.set(route.path, route.handler)
      return () => { upgrades.delete(route.path) }
    },
  })
  const fiber = await ctx.plugin({
    apply(pluginCtx) {
      install(pluginCtx, registry)
    },
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  return { ctx, routes, upgrades, fiber }
}

export function provideOwnerAdmission(ctx: Context): void {
  const service: string = 'connection'
  ctx.provide(service, { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
}

export interface MockVoiceEphemeralCall {
  readonly prompt: string
  readonly signal: AbortSignal | undefined
  readonly configured: LlmCallConfig
}

/**
 * 在测试 Agent 上挂载 0.4 `ctx.llm.prepareCall -> prepared.stream` 替身，供口语节选测试断言 prompt、取消信号与低推理档位。
 */
export function installMockVoiceEphemeralLlm(
  built: ReturnType<typeof createTestAgent>,
  handler: (call: MockVoiceEphemeralCall) => Promise<string> | string,
  options: { readonly modelInfo?: LlmResolvedModelInfo } = {},
) {
  const calls: MockVoiceEphemeralCall[] = []
  const resolvedModel: LlmResolvedModelInfo = options.modelInfo ?? {
    provider: 'mock',
    id: 'mock',
    name: 'Mock',
    context: { contextWindow: 8192 },
    reasoning: {
      efforts: [
        { id: 'low' as ReasoningEffortId, name: 'Low' },
        { id: 'high' as ReasoningEffortId, name: 'High' },
      ],
    },
  }
  Object.assign(built.agent.options, { provider: 'mock', model: 'mock' })
  const spy = vi.fn(async (call: MockVoiceEphemeralCall) => handler(call))
  const llmKey: string = 'llm'
  built.ctx.provide(llmKey, {
    prepareCall: async (
      base: LlmCallConfig,
      signal?: AbortSignal,
      configure?: ConfigureCall,
    ) => {
      signal?.throwIfAborted()
      const controls = configure !== undefined
        ? configure(
          {
            ...(base.maxTokens === undefined ? {} : { maxTokens: base.maxTokens }),
            ...(base.reasoningEffort === undefined ? {} : { reasoningEffort: base.reasoningEffort }),
          },
          resolvedModel,
        )
        : {}
      const config: LlmCallConfig = { ...base, ...controls }
      return {
        model: resolvedModel,
        config,
        adapterDefaults: {},
        stream: (genOptions: GenerateOptions): AsyncIterable<StreamChunk> => {
          const firstMessage = genOptions.messages[0]
          const firstBlock = firstMessage?.content[0]
          const prompt = firstBlock?.type === 'text' ? firstBlock.text : ''
          const call: MockVoiceEphemeralCall = { prompt, signal: genOptions.signal, configured: config }
          calls.push(call)
          return (async function* (): AsyncGenerator<StreamChunk> {
            const text = await spy(call)
            genOptions.signal?.throwIfAborted()
            if (text.length > 0) yield { type: 'text-delta', index: 0, text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
    stream: async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  return { spy, calls }
}
