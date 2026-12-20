import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, TurnBoundaryProjection } from '@deepseek-ai/dsh-agent'
import { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { Session, SessionId, SessionSeq, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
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

export function createTestAgent(id = 'fixture-session', initialEvents: SessionEvent[] = []) {
  const ctx = new Context()
  const events: SessionEvent[] = [...initialEvents]
  const seed = initialEvents.length > 0
    ? initialEvents.map((event, index) => ({ ...event, seq: SessionSeq(index) }))
    : undefined
  const session = Object.assign(Session.create(SessionId(id), seed), {
    snapshotEvents: () => events,
  })
  let turnBoundary: TurnBoundaryProjection = turnBoundaryProjectionDefinition.init()
  const applyTurnBoundary = (event: SessionEvent): void => {
    turnBoundary = turnBoundaryProjectionDefinition.apply(turnBoundary, event)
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
    tryGenerateEphemeral: async () => ({ kind: 'unavailable' }),
    options: {},
    session,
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
