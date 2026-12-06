/**
 * Session Controller under non-owner callers: the Session resource kind it
 * registers, the Session readers of `session/page` and `session/follow`,
 * `session/list`, `session/search`, and `session/control` called through a
 * `global` role and filtered per Session through `remoteAccess.allows()`, the caller recorded
 * on prompt sources, and `session/projections` admitted per Session through
 * the Gateway.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { HostConnectionService, apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import GoalService from '@deepseek-ai/dsh-goal'
import type { RemoteAccessBinding, RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { remoteMethods, type PeerId, type PeerScope, type Principal, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import type SessionController from '../src/index.ts'
import { ApiSessionList } from '../src/list.ts'
import type { SessionControlFrame, SessionRequestId, SessionSearchValue } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only non-owner caller shared by the access specs. */
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

const OWNER: Principal = { kind: 'owner' }
const GUEST: Principal = { kind: 'test-guest', guest: 'session-controller' }
const SHARED = SessionId('shared-session')
const PRIVATE = SessionId('private-session')

/** Calls the Session list and control methods; each item still needs a Session role. */
const LISTER: RemoteAccessRole<'global'> = { name: 'test:session-lister', resource: 'global', actions: ['session/list', 'session/control'] }
/** Reads one Session: its list row, its control projections, and its stored projections. */
const READER: RemoteAccessRole<'session'> = {
  name: 'test:session-reader', resource: 'session', actions: ['session/list', 'session/control', 'session/projections'],
}
const LIST_CALLS: RemoteAccessBinding = { role: LISTER, resource: { kind: 'global' } }
const READS_SHARED: RemoteAccessBinding = { role: READER, resource: { kind: 'session', id: SHARED } }
const SEARCH_CALLS: RemoteAccessBinding = {
  role: { name: 'test:session-searcher', resource: 'global', actions: ['session/search'] },
  resource: { kind: 'global' },
}
const SEARCHES_SHARED: RemoteAccessBinding = {
  role: { name: 'test:session-search-reader', resource: 'session', actions: ['session/search'] },
  resource: { kind: 'session', id: SHARED },
}

const owned = new Set<Context>()
const servers = new Set<Server>()
const serverFailures = new Map<Server, unknown[]>()
const serverTasks = new Map<Server, Set<Promise<void>>>()
afterEach(async () => {
  const failures: unknown[] = []
  const closingServers = [...servers]
  try {
    const closes = closingServers.map((server) => {
      const closing = new Promise<void>((resolve, reject) => server.close((error) => {
        if (error === undefined || error === null) resolve()
        else reject(error)
      }))
      try { server.closeAllConnections() } catch (error) { failures.push(error) }
      return closing
    })
    const disposals = [...owned].map(ctx => Promise.resolve().then(() => ctx.fiber.dispose()))
    const completed = await Promise.allSettled([...closes, ...disposals])
    for (const result of completed) if (result.status === 'rejected') failures.push(result.reason)
    for (const server of closingServers) {
      const results = await Promise.allSettled([...(serverTasks.get(server) ?? [])])
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
      failures.push(...(serverFailures.get(server) ?? []))
    }
  } finally {
    servers.clear()
    serverFailures.clear()
    serverTasks.clear()
    owned.clear()
  }
  if (failures.length > 0) throw new AggregateError(failures, 'session fixture route or cleanup failed')
})

/** Wait for an aborted request promise without masking real failures. */
async function ignoreAbortedRequest(pending: Promise<unknown>): Promise<void> {
  const [result] = await Promise.allSettled([pending])
  if (result?.status !== 'rejected') return
  const error: unknown = result.reason
  if (!(error instanceof Error && error.name === 'AbortError')) throw error
}

/** Preserve the test failure while attempting every test-owned cleanup. */
async function withSessionFixtureCleanup(
  run: () => Promise<void>, cleanups: readonly (() => unknown)[],
): Promise<void> {
  let failed = false
  let original: unknown
  try {
    await run()
  } catch (error) {
    failed = true
    original = error
  } finally {
    const failures: unknown[] = []
    for (const cleanup of cleanups) {
      try { await cleanup() } catch (error) { failures.push(error) }
    }
    if (failed && failures.length === 0) throw original
    if (failed || failures.length > 0) {
      throw new AggregateError(failed ? [original, ...failures] : failures, 'test or session fixture cleanup failed')
    }
  }
}

/**
 * Register the guest policy.
 * @returns the bindings the policy answers with; edits apply from the next Remote call.
 */
function guestPolicy(ctx: Context, ...bindings: RemoteAccessBinding[]): RemoteAccessBinding[] {
  const held = [...bindings]
  ctx.remoteAccess.registerPolicy('test-guest', { bindings: () => held })
  return held
}

/** Invoke `session/<method>` as the guest through the Gateway. */
function guestCall(ctx: Context, method: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
  const peer: PeerScope = { id: 'session-access-peer' as PeerId, ctx, principal: GUEST, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} }
  return ctx.typertGateway.invoke({ peer, namespace: 'session', method, args })
}

/** Invoke through the Host Connection's browser Peer and the Gateway. */
function ownerCall(ctx: Context, method: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
  const peer = ctx.connection.browserPeer
  return ctx.typertGateway.invoke({ peer, namespace: 'session', method, args })
}

async function harness(options: { goals?: boolean } = {}): Promise<{
  readonly ctx: Context
  readonly controller: SessionController
  readonly shared: Agent
  readonly hidden: Agent
  readonly adapter?: MockAdapter
  /** The Context a Gateway dispatch of `session/<method>` binds for `principal`. */
  readonly as: (principal: Principal, method: string) => Context
}> {
  const ctx = new Context()
  owned.add(ctx)
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  if (options.goals === true) {
    // Official in-process Connection; no HTTP authentication or credential access is exercised.
    await ctx.plugin((owner) => { new HostConnectionService(owner, [], {} as ConstructorParameters<typeof HostConnectionService>[2]) })
    await ctx.plugin(GoalService)
  }
  const loop = await mountAgentLoopTestHarness(ctx)
  const adapter = options.goals === true ? new MockAdapter(['hang', 'hang', 'hang', 'hang']) : undefined
  if (adapter !== undefined) ctx.llm.registerAdapter(['mock'], adapter)
  const route = adapter === undefined ? {} : { provider: 'mock', model: 'mock' }
  const shared = await loop.create(SHARED, route)
  const hidden = await loop.create(PRIVATE, route)
  const controller = createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
  const as = (principal: Principal, method: string): Context => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'session', method, args: {} },
      service: 'sessionController',
      peer: { id: 'session-access-peer' as PeerId, ctx, principal, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
      signal: new AbortController().signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    return ctx.extend({ invocation })
  }
  return { ctx, controller, shared, hidden, as, ...adapter === undefined ? {} : { adapter } }
}

/** Real loopback HTTP and Connection authentication over an in-memory credential provider. */
async function authenticatedSessionHarness(
  script: ConstructorParameters<typeof MockAdapter>[0] = ['hang', 'hang', 'hang', 'hang'],
) {
  const ctx = new Context()
  owned.add(ctx)
  const records = new Map<unknown, unknown>()
  ctx.provide('credentials', {
    async modifyRecord(key: unknown, mutate: (current: unknown) => Promise<unknown>): Promise<unknown> {
      const current = records.get(key)
      const next = await mutate(current)
      if (next !== undefined) records.set(key, next)
      return next ?? current
    },
  } as never)
  type Route = Parameters<Context['webServer']['register']>[0]
  const routes: Route[] = []
  ctx.provide('webServer', {
    host: '127.0.0.1', protocol: 'http:', port: 0,
    register(route: Route) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
    registerUpgrade: () => () => {},
    tapIndex: () => () => {},
  } as never)
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(GoalService)
  const loop = await mountAgentLoopTestHarness(ctx)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const shared = await loop.create(SHARED, { provider: 'mock', model: 'mock' })
  const hidden = await loop.create(PRIVATE, { provider: 'mock', model: 'mock' })
  createSessionTestController(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
  await ctx.plugin(TypertGatewayService)
  const api = routes.find(route => route.path === '/api')
  if (api === undefined) throw new Error('fixture API route was not installed')
  const failures: unknown[] = []
  const tasks = new Set<Promise<void>>()
  const server = createServer((request, response) => {
    const fail = (error: unknown): void => {
      failures.push(error)
      try {
        if (!response.headersSent && !response.destroyed) {
          response.writeHead(500)
          response.end('fixture route failed')
        } else if (!response.writableEnded && !response.destroyed) response.destroy()
      } catch (endingError) {
        failures.push(endingError)
        try { response.destroy() } catch (destroyError) { failures.push(destroyError) }
      }
    }
    try {
      const pathname = new URL(request.url ?? '/', 'http://fixture.invalid').pathname
      if (pathname === '/') {
        if ((ctx.connection as HostConnectionService).authorizeIndex(request, response)) {
          response.writeHead(200)
          response.end('fixture')
        }
        return
      }
      if (pathname === '/connect') {
        (ctx.connection as HostConnectionService).authorizeConnect(request, response)
        return
      }
      const task = Promise.resolve(api.handler(request, response)).catch(fail)
      tasks.add(task)
      void task.then(() => { tasks.delete(task) }, (error: unknown) => { failures.push(error); tasks.delete(task) })
    } catch (error) {
      fail(error)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  servers.add(server)
  serverFailures.set(server, failures)
  serverTasks.set(server, tasks)
  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${String(address.port)}`
  const exchange = async (kind: 'browser' | 'api'): Promise<string> => {
    const target = new URL((ctx.connection as HostConnectionService).authenticatedUrl(`${origin}${kind === 'browser' ? '/' : '/connect'}`))
    if (kind === 'api') target.searchParams.set('interactions', 'none')
    let response: Response
    try {
      response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(4000) })
    } catch {
      throw new Error('fixture authentication exchange failed')
    }
    const cookie = response.headers.get('set-cookie')
    await response.body?.cancel()
    if (response.status !== (kind === 'browser' ? 303 : 302) || cookie === null) {
      throw new Error('fixture authentication exchange did not return a cookie')
    }
    return cookie.split(';', 1)[0]!
  }
  const browserCookie = await exchange('browser')
  let apiCookie: Promise<string> | undefined
  let serial = 0
  const post = async (request: Readonly<Record<string, unknown>>, kind: 'browser' | 'api' = 'browser', signal?: AbortSignal) => {
    const cookie = kind === 'browser' ? browserCookie : await (apiCookie ??= exchange('api'))
    const response = await fetch(`${origin}/api/session/prompt`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: `session-http-${++serial}`,
        method: 'session/prompt', payload: { args: { request } } }),
      signal: signal === undefined ? AbortSignal.timeout(4000) : AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    })
    const body: unknown = response.status === 200 ? await response.json() : await response.text()
    return { status: response.status, body }
  }
  return { ctx, shared, hidden, adapter, post }
}

function message(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

describe('Session Controller access', () => {
  it('wakes and runs a Web prompt already in attachment admission when the Session is stopped without Goal authorization', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness([textResponse('ran after stop')])
    const goal = ctx.goals.create(shared, { objective: 'stopped goal' })
    let entered = false
    const release = Promise.withResolvers<undefined>()
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      entered = true
      await release.promise
      return admit(content)
    })
    const oldRequest = { sessionId: SHARED, requestId: 'before-stop', mode: 'queue', content: [{ type: 'text', text: 'old input' }] }
    const abort = new AbortController()
    const oldPrompt = post(oldRequest, 'browser', abort.signal)
    void oldPrompt.catch(() => {})
    await withSessionFixtureCleanup(async () => {
      await vi.waitFor(() => { expect(entered).toBe(true) })
      await expect(ownerCall(ctx, 'cancel', { request: { sessionId: SHARED } }))
        .resolves.toMatchObject({ accepted: true, ownedStopped: true })
      release.resolve(undefined)
      await expect(oldPrompt).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      await shared.whenIdle()
      expect(adapter.requests[0]?.messages.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'old input' }],
      })
      const events = shared.session.snapshotEvents()
      const turn = events.findLast(event => event.type === 'turn/start')
      const admitted = events.findLast(event => event.type === 'user/message'
        && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === 'before-stop')
      if (turn?.type !== 'turn/start' || admitted?.type !== 'user/message') throw new Error('the earlier user message was not claimed')
      expect(ctx.goals.hasWebPromptAdmission(shared, admitted.data.id, turn.seq, goal)).toBe(false)
    }, [
      () => { release.resolve(undefined); abort.abort() },
      () => ignoreAbortedRequest(oldPrompt),
    ])
  })

  it('wakes and runs a prompt when cancel() occurs while resolveAgent() is awaiting', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness(['hang', textResponse('resumed after resolve stop')])
    shared.followup(message('in-flight before resolve'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    let entered = false
    let releaseResolve = () => {}
    const releasePromise = new Promise<void>((resolve) => {
      releaseResolve = resolve
    })
    const resolveSpy = vi.spyOn(ApiSessionAgentController.prototype, 'resolveAgent').mockImplementationOnce(
      async function (this: ApiSessionAgentController, sessionId) {
        entered = true
        await releasePromise
        resolveSpy.mockRestore()
        return this.resolveAgent(sessionId)
      },
    )
    const abort = new AbortController()
    const nextPrompt = post({
      sessionId: SHARED, requestId: 'cancel-during-resolve', mode: 'queue', content: [{ type: 'text', text: 'after resolve stop' }],
    }, 'browser', abort.signal)
    void nextPrompt.catch(() => {})
    await withSessionFixtureCleanup(async () => {
      await vi.waitFor(() => { expect(entered).toBe(true) })
      await expect(ownerCall(ctx, 'cancel', { request: { sessionId: SHARED } }))
        .resolves.toMatchObject({ accepted: true, ownedStopped: true })
      expect(adapter.requests).toHaveLength(1)

      releaseResolve()
      await expect(nextPrompt).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
      await shared.whenIdle()
      expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'after resolve stop' }],
      })
      const admitted = shared.session.snapshotEvents().findLast(event => event.type === 'user/message'
        && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === 'cancel-during-resolve')
      expect(admitted?.type).toBe('user/message')
    }, [
      () => { resolveSpy.mockRestore(); releaseResolve(); abort.abort() },
      () => ignoreAbortedRequest(nextPrompt),
    ])
  })

  it('wakes and runs a prompt as a fresh turn when cancel() occurs in-flight during admitPromptContent()', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness(['hang-slow', textResponse('resumed after admit stop')])
    shared.followup(message('in-flight before admit'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    let entered = false
    let releaseResolve = () => {}
    const releasePromise = new Promise<void>((resolve) => {
      releaseResolve = resolve
    })
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    const admitSpy = vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      entered = true
      await releasePromise
      return admit(content)
    })
    const abort = new AbortController()
    const nextPrompt = post({
      sessionId: SHARED, requestId: 'cancel-during-admit', mode: 'steer', content: [{ type: 'text', text: 'after admit stop' }],
    }, 'browser', abort.signal)
    void nextPrompt.catch(() => {})
    await withSessionFixtureCleanup(async () => {
      await vi.waitFor(() => { expect(entered).toBe(true) })
      const stop = ownerCall(ctx, 'cancel', { request: { sessionId: SHARED } })
      releaseResolve()
      await expect(nextPrompt).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
      await expect(stop).resolves.toMatchObject({ accepted: true, ownedStopped: true })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
      await shared.whenIdle()

      const events = shared.session.snapshotEvents()
      const turnEnds = events.filter(event => event.type === 'turn/end')
      expect(turnEnds).toHaveLength(2)
      expect(turnEnds[0]?.data.reason.kind).toBe('aborted')
      expect(turnEnds[1]?.data.reason.kind).toBe('completed')
      expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'after admit stop' }],
      })
      const admitted = events.findLast(event => event.type === 'user/message'
        && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === 'cancel-during-admit')
      expect(admitted?.type).toBe('user/message')
    }, [
      () => { admitSpy.mockRestore(); releaseResolve(); abort.abort() },
      () => ignoreAbortedRequest(nextPrompt),
    ])
  })

  it('does not block cancel() on Turn 2 when prompt() hits a cancel() still waiting on Turn 1 idle', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness(['hang', 'hang'])
    shared.followup(message('in-flight turn 1'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    let entered = false
    const release = Promise.withResolvers<undefined>()
    const admit = ctx.attachments.admitPromptContent.bind(ctx.attachments)
    const admitSpy = vi.spyOn(ctx.attachments, 'admitPromptContent').mockImplementationOnce(async (content) => {
      entered = true
      await release.promise
      return admit(content)
    })
    const abort = new AbortController()
    const nextPrompt = post({
      sessionId: SHARED, requestId: 'cancel-window-slow-turn2', mode: 'queue', content: [{ type: 'text', text: 'queued after stop' }],
    }, 'browser', abort.signal)
    void nextPrompt.catch(() => {})
    await withSessionFixtureCleanup(async () => {
      await vi.waitFor(() => { expect(entered).toBe(true) })
      const stop = ownerCall(ctx, 'cancel', { request: { sessionId: SHARED } })
      release.resolve(undefined)
      // Turn 2 hangs permanently if woken too early; stop() must settle right after Turn 1 aborts.
      await expect(stop).resolves.toMatchObject({ accepted: true, ownedStopped: true })
      await expect(nextPrompt).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
      expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'queued after stop' }],
      })
    }, [
      () => { shared.cancel({ kind: 'user' }); admitSpy.mockRestore(); release.resolve(undefined); abort.abort() },
      () => ignoreAbortedRequest(nextPrompt),
    ])
  })

  it('requires Gateway authority and the live direct parent for child Session stop', async () => {
    const { ctx, shared, hidden, adapter } = await harness({ goals: true })
    if (adapter === undefined) throw new Error('missing mock model adapter')
    await ctx.plugin(LocalFileSystem, { cwd: process.cwd() })
    await ctx.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
    await liveConfig(ctx, SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    const child = await ctx.subagents.startActivation({
      provider: 'spawn', label: 'child work', delivery: 'caller', signal: new AbortController().signal,
      request: { parent: shared, prompt: [{ type: 'text', text: 'child work' }] },
    })
    const childAgent = ctx.agents.get(child.childId)
    if (childAgent === undefined) throw new Error('expected live child')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const queued = message('preserve child input')
    childAgent.followup(queued)
    hidden.followup(message('unrelated Session'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    await ctx.plugin(TypertGatewayService)

    await expect(ownerCall(ctx, 'cancel', { request: { sessionId: child.childId, parentSessionId: hidden.id } }))
      .rejects.toMatchObject({ code: 'session/stop-unconfirmed' })
    expect(childAgent.status).toBe('running')
    await expect(guestCall(ctx, 'cancel', { request: { sessionId: child.childId, parentSessionId: shared.id } }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(childAgent.status).toBe('running')
    await expect(ownerCall(ctx, 'cancel', { request: { sessionId: child.childId, parentSessionId: shared.id } }))
      .resolves.toMatchObject({ accepted: true, ownedStopped: true })
    expect(childAgent.inbox.nextTurn.map(item => item.id)).toContain(queued.id)
    expect(hidden.status).toBe('running')
  })

  it.each(['none', 'active', 'complete'] as const)(
    'binds an authenticated browser HTTP prompt to the exact %s Goal state',
    async (phase) => {
      const { ctx, shared, adapter, post } = await authenticatedSessionHarness()
      const created = phase === 'none' ? null : ctx.goals.create(shared, { objective: 'owner goal' })
      const expected = phase === 'complete' && created !== null ? ctx.goals.complete(shared, created) : created
      const requestId = `web-${phase}`
      await expect(post({
        sessionId: SHARED, requestId, mode: 'queue', content: [{ type: 'text', text: requestId }],
      })).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      const events = shared.session.snapshotEvents()
      const turn = events.findLast(event => event.type === 'turn/start')
      const admitted = events.findLast(event => event.type === 'user/message'
        && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === requestId)
      if (turn?.type !== 'turn/start' || admitted?.type !== 'user/message') throw new Error('owner prompt was not claimed')
      expect(ctx.goals.hasWebPromptAdmission(shared, admitted.data.id, turn.seq, expected)).toBe(true)
    },
  )

  it('does not grant Web authority to an independent owner Peer', async () => {
    const { ctx, shared, adapter } = await harness({ goals: true })
    if (adapter === undefined) throw new Error('missing mock model adapter')
    const goal = ctx.goals.create(shared, { objective: 'browser authority only' })
    await ctx.plugin(TypertGatewayService)
    const peer = ctx.connection.createPeer({ principal: OWNER })
    expect(peer.principal).toEqual({ kind: 'owner' })
    expect(ctx.connection.browserPeer.principal).toEqual({ kind: 'owner' })
    expect(peer).not.toBe(ctx.connection.browserPeer)
    await ctx.typertGateway.invoke({ peer, namespace: 'session', method: 'prompt', args: { request: {
      sessionId: SHARED, requestId: 'api-owner', mode: 'queue', content: [{ type: 'text', text: 'API owner input' }],
    } } })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const events = shared.session.snapshotEvents()
    const turn = events.findLast(event => event.type === 'turn/start')
    const input = events.findLast(event => event.type === 'user/message' && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === 'api-owner')
    if (turn?.type !== 'turn/start' || input?.type !== 'user/message') throw new Error('API owner prompt was not consumed')
    expect(ctx.goals.hasWebPromptAdmission(shared, input.data.id, turn.seq, goal)).toBe(false)
    await ctx.connection.browserPeer.dispose()
    await expect(ownerCall(ctx, 'prompt', { request: {
      sessionId: SHARED, requestId: 'disposed-browser', mode: 'queue', content: [{ type: 'text', text: 'disposed input' }],
    } })).rejects.toMatchObject({ code: 'gateway/peer-disposed' })
  })

  it('invalidates edited and withdrawn owner prompts across real Gateway queue operations', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness()
    const gates = Array.from({ length: 5 }, () => Promise.withResolvers<undefined>())
    vi.spyOn(adapter, 'stream').mockImplementation(async function* (options): AsyncIterable<StreamChunk> {
      const index = adapter.requests.push(options) - 1
      const gate = gates[index]
      if (gate === undefined) throw new Error('unexpected model request')
      await gate.promise
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'request handled' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'request handled' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    try {
      const goal = ctx.goals.create(shared, { objective: 'continue after queue changes' })
      const send = async (requestId: string) =>{  expect(await post({
        sessionId: SHARED, requestId, mode: 'queue', content: [{ type: 'text', text: requestId }],
      })).toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } }) }
      await send('running')
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      await send('to-edit')
      await send('to-restore')
      await send('to-remove')
      await send('intact')
      const pending = (id: string) => shared.inbox.nextTurn.find(message => message.source.kind === 'user' && 'rpcId' in message.source && message.source.rpcId === id)
      const edited = pending('to-edit')
      const restored = pending('to-restore')
      const withdrawn = pending('to-remove')
      const intact = pending('intact')
      if (edited === undefined || restored === undefined || withdrawn === undefined || intact === undefined) throw new Error('missing queued owner input')
      await ownerCall(ctx, 'updateQueue', { request: {
        sessionId: SHARED, itemId: edited.id, action: { kind: 'edit', content: [{ type: 'text', text: 'edited by user' }] },
      } })
      await ownerCall(ctx, 'updateQueue', { request: {
        sessionId: SHARED, itemId: restored.id, action: { kind: 'edit', content: [{ type: 'text', text: 'temporary edit' }] },
      } })
      await ownerCall(ctx, 'updateQueue', { request: {
        sessionId: SHARED, itemId: restored.id, action: { kind: 'edit', content: [{ type: 'text', text: 'to-restore' }] },
      } })
      await ownerCall(ctx, 'updateQueue', { request: { sessionId: SHARED, itemId: withdrawn.id, action: { kind: 'remove' } } })
      expect(pending('to-remove')).toBeUndefined()
      const claimedInCurrentTurn = (id: typeof edited.id): boolean => {
        const events = shared.session.snapshotEvents()
        const turn = events.findLast(event => event.type === 'turn/start')
        if (turn?.type !== 'turn/start') throw new Error('queued prompt was not consumed')
        expect(events.some(event => event.seq > turn.seq && event.type === 'user/message' && event.data.id === id)).toBe(true)
        return ctx.goals.hasWebPromptAdmission(shared, id, turn.seq, goal)
      }
      gates[0]!.resolve(undefined)
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
      expect(claimedInCurrentTurn(edited.id)).toBe(false)
      expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('edited by user')
      gates[1]!.resolve(undefined)
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
      expect(claimedInCurrentTurn(restored.id)).toBe(false)
      expect(JSON.stringify(adapter.requests[2]?.messages)).toContain('to-restore')
      gates[2]!.resolve(undefined)
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(4) })
      expect(claimedInCurrentTurn(intact.id)).toBe(true)
      expect(shared.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === withdrawn.id)).toBe(false)
      // This later untrusted input must not inherit the removed message's original ticket.
      shared.followup(withdrawn)
      gates[3]!.resolve(undefined)
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(5) })
      expect(claimedInCurrentTurn(withdrawn.id)).toBe(false)
      for (const item of [edited, restored, intact, withdrawn]) {
        expect(shared.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === item.id)).toHaveLength(1)
      }
    } finally {
      for (const gate of gates) gate.resolve(undefined)
    }
  })

  it('revokes a browser HTTP admission when the Agent rejects enqueue', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness()
    const goal = ctx.goals.create(shared, { objective: 'owner goal' })
    let rejectedMessage: Parameters<Agent['followup']>[0] | undefined
    const followup = vi.spyOn(shared, 'followup').mockImplementationOnce((message) => {
      rejectedMessage = message
      throw new Error('enqueue failed')
    })
    const request = { sessionId: SHARED, requestId: 'rejected', mode: 'queue', content: [{ type: 'text', text: 'rejected' }] }
    await expect(post(request)).resolves.toMatchObject({ status: 200, body: { result: { ok: false, error: { code: 'session/agent-busy' } } } })
    followup.mockRestore()
    if (rejectedMessage === undefined) throw new Error('enqueue was not attempted')
    shared.followup(rejectedMessage)
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const turn = shared.session.snapshotEvents().findLast(event => event.type === 'turn/start')
    if (turn?.type !== 'turn/start') throw new Error('reinserted prompt was not claimed')
    expect(ctx.goals.hasWebPromptAdmission(shared, rejectedMessage.id, turn.seq, goal)).toBe(false)
  })

  it('checks browser HTTP admission, exact Agent and guest isolation', async () => {
    const { ctx, shared, hidden, adapter, post } = await authenticatedSessionHarness()
    const sharedGoal = ctx.goals.create(shared, { objective: 'owner goal' })
    const hiddenGoal = ctx.goals.create(hidden, { objective: 'guest goal' })
    const ownerRequest = {
      sessionId: SHARED, requestId: 'web-owner-1' as SessionRequestId, mode: 'queue',
      content: [{ type: 'text', text: 'owner input' }],
    }
    const invokeOwner = () => post(ownerRequest)
    await expect(invokeOwner()).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const ownerEvents = shared.session.snapshotEvents()
    const ownerTurn = ownerEvents.findLast(event => event.type === 'turn/start')
    const ownerMessage = ownerEvents.findLast(event => event.type === 'user/message'
      && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === ownerRequest.requestId)
    if (ownerTurn?.type !== 'turn/start' || ownerMessage?.type !== 'user/message') throw new Error('owner prompt was not claimed')
    expect(ctx.goals.hasWebPromptAdmission(shared, ownerMessage.data.id, ownerTurn.seq, sharedGoal)).toBe(true)
    expect(ctx.goals.hasWebPromptAdmission(hidden, ownerMessage.data.id, ownerTurn.seq, hiddenGoal)).toBe(false)
    await expect(invokeOwner()).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
    expect(shared.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === ownerRequest.requestId)).toHaveLength(1)

    guestPolicy(ctx, {
      role: { name: 'test:goal-prompt', resource: 'session', actions: ['session/prompt'] },
      resource: { kind: 'session', id: PRIVATE },
    })
    await expect(guestCall(ctx, 'prompt', { request: {
      sessionId: PRIVATE, requestId: 'web-guest-1', mode: 'queue', content: [{ type: 'text', text: 'guest input' }],
    } })).resolves.toEqual({ accepted: true })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    const guestEvents = hidden.session.snapshotEvents()
    const guestTurn = guestEvents.findLast(event => event.type === 'turn/start')
    const guestMessage = guestEvents.findLast(event => event.type === 'user/message'
      && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === 'web-guest-1')
    if (guestTurn?.type !== 'turn/start' || guestMessage?.type !== 'user/message') throw new Error('guest prompt was not claimed')
    expect(ctx.goals.hasWebPromptAdmission(hidden, guestMessage.data.id, guestTurn.seq, hiddenGoal)).toBe(false)
  })

  it('owns the Session resource kind and its default sessionId field', async () => {
    const { ctx } = await harness()
    expect(() => ctx.typert.resources.register('session', { field: 'sessionId' })).toThrow(/already registered/)
  })

  it('reads the Session resource of page and follow requests from the addressed Session', async () => {
    const { controller } = await harness()
    for (const method of ['page', 'follow']) {
      const reader = remoteMethods(controller).find(marker => marker.method === method)?.resources?.['session']
      expect(reader?.({ address: { kind: 'session', sessionId: SHARED } })).toBe(SHARED)
      // A subagent address reads the child transcript; whether the parent's access covers it is the policy's rule.
      expect(reader?.({ address: { kind: 'subagent', parentSessionId: SHARED, childSessionId: PRIVATE } })).toBe(PRIVATE)
    }
  })

  it('lets a global role call session/list and lists only the Sessions a Session role admits', async () => {
    const { ctx, as } = await harness()
    await ctx.plugin(TypertGatewayService)
    const held = guestPolicy(ctx, LIST_CALLS, READS_SHARED)
    const rows = async (): Promise<SessionId[]> => {
      const value = await guestCall(ctx, 'list', { _request: {} }) as { readonly items: readonly { readonly sessionId: SessionId }[] }
      return value.items.map(item => item.sessionId)
    }
    await expect(rows()).resolves.toEqual([SHARED])
    // The global role admits the call, not any row.
    held.splice(0, held.length, LIST_CALLS)
    await expect(rows()).resolves.toEqual([])
    // A Session role alone does not admit the call: the global resource does not inherit from it.
    held.splice(0, held.length, READS_SHARED)
    await expect(rows()).rejects.toMatchObject({
      code: 'remote-access/denied', details: { action: 'session/list', reason: 'no-allow' },
    })
    const owner = await as(OWNER, 'list').sessionController.list({}, new AbortController().signal)
    expect(owner.items.map(item => item.sessionId).sort()).toEqual([PRIVATE, SHARED].sort())
  })

  it('returns a non-owner only the session/search hits whose Session a Session role admits', async () => {
    const { ctx, as } = await harness()
    await ctx.plugin(TypertGatewayService)
    guestPolicy(ctx, SEARCH_CALLS, SEARCHES_SHARED)
    const hits: SessionSearchValue = {
      items: [{ sessionId: PRIVATE, snippet: 'private hit' }, { sessionId: SHARED, snippet: 'shared hit' }],
      hasMore: true,
    }
    vi.spyOn(ApiSessionList.prototype, 'search').mockResolvedValue(hits)
    await expect(guestCall(ctx, 'search', { request: { query: 'hit' } })).resolves.toEqual({
      items: [{ sessionId: SHARED, snippet: 'shared hit' }],
      hasMore: true,
    })
    await expect(as(OWNER, 'search').sessionController.search({ query: 'hit' }, new AbortController().signal)).resolves.toEqual(hits)
  })

  it('filters session/control baselines and projection frames for a non-owner', async () => {
    const { ctx, shared, hidden, as } = await harness()
    guestPolicy(ctx, LIST_CALLS, READS_SHARED)
    const abort = new AbortController()
    const guest = as(GUEST, 'control').sessionController.control(abort.signal)[Symbol.asyncIterator]()
    const owner = as(OWNER, 'control').sessionController.control(abort.signal)[Symbol.asyncIterator]()
    const baselineSessions = async (iterator: AsyncIterator<SessionControlFrame>): Promise<string[]> => {
      const next = await iterator.next()
      if (next.done === true || next.value.type !== 'baseline') throw new Error('control stream opened without a baseline')
      return Object.keys(next.value.value.projections).sort()
    }
    expect(await baselineSessions(guest)).toEqual([SHARED])
    expect(await baselineSessions(owner)).toEqual([PRIVATE, SHARED].sort())

    hidden.inbox.append('next-turn', message('private work'))
    shared.inbox.append('next-turn', message('shared work'))
    const projected = async (iterator: AsyncIterator<SessionControlFrame>): Promise<SessionId> => {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) throw new Error('control stream ended')
        if (next.value.type === 'projection' && next.value.key === 'inbox') return next.value.sessionId
      }
    }
    // The owner sees the private Session's frame first; the guest's first Inbox frame is the shared one.
    expect(await projected(owner)).toBe(PRIVATE)
    expect(await projected(guest)).toBe(SHARED)
    abort.abort()
    await Promise.all([guest.return?.(), owner.return?.()])
  })

  it('records a non-owner caller on the prompt source and leaves owner sources unchanged', async () => {
    const { shared, as } = await harness()
    const signal = new AbortController().signal
    const prompt = (principal: Principal, requestId: string) => as(principal, 'prompt').sessionController.prompt({
      sessionId: SHARED,
      requestId: requestId as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: `from ${principal.kind}` }],
    }, signal)
    await expect(prompt(GUEST, 'guest-1')).resolves.toEqual({ accepted: true })
    await expect(prompt(OWNER, 'owner-1')).resolves.toEqual({ accepted: true })
    // The durable Inbox splice records each accepted message with its source.
    const logged = shared.session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted.map(item => item.source) : [])
    expect(logged).toEqual([
      { kind: 'user', rpcId: 'guest-1', principal: GUEST },
      { kind: 'user', rpcId: 'owner-1' },
    ])
  })

  it('lets a non-owner read projections only in a Session its Session role names', async () => {
    const { ctx } = await harness()
    await ctx.plugin(TypertGatewayService)
    guestPolicy(ctx, READS_SHARED)
    const projections = (sessionId: SessionId): Promise<unknown> => guestCall(ctx, 'projections', { request: { sessionId } })
    await expect(projections(SHARED)).resolves.toMatchObject({ kind: 'sequenced' })
    await expect(projections(PRIVATE)).rejects.toMatchObject({
      code: 'remote-access/denied', details: { action: 'session/projections', reason: 'no-allow' },
    })
  })
})

describe('browser HTTP Goal admission', () => {
  it.each(['browser', 'direct', 'shared-fetch', 'api-http', 'same-request'] as const)(
    'preserves chat and grants admission only to browser HTTP for %s', async (path) => {
      const { ctx, shared, hidden, adapter, post } = await authenticatedSessionHarness()
      const goal = ctx.goals.create(shared, { objective: 'owner goal' })
      const otherGoal = ctx.goals.create(hidden, { objective: 'other session goal' })
      const requestId = `admission-${path}`
      const input = `ordinary chat through ${path}`
      const request = { sessionId: SHARED, requestId, mode: 'queue', content: [{ type: 'text', text: input }] }
      let remove: (() => Promise<void>) | undefined
      let removed = false
      await withSessionFixtureCleanup(async () => {
        if (path === 'direct') {
          await expect(ctx.typertGateway.invoke({ peer: ctx.connection.browserPeer, namespace: 'session',
            method: 'prompt', args: { request } })).resolves.toEqual({ accepted: true })
        } else if (path === 'shared-fetch') {
          const response = await ctx.connection.createSharedFetchHandler('/api').fetch(new Request(
            'http://127.0.0.1/api/session/prompt', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ type: 'client-request', rpcId: 'shared-rpc', method: 'session/prompt',
                payload: { args: { request } } }),
            },
          ), ctx.connection.browserPeer)
          expect(response.status).toBe(200)
          await expect(response.json()).resolves.toMatchObject({ result: { ok: true, value: { accepted: true } } })
        } else {
          if (path === 'same-request') {
            remove = ctx.connection.fetch.register({
              path: '/api/session/prompt', methods: ['POST'], requestBody: 'buffered',
              async fetch(original) {
                if (remove === undefined) throw new Error('missing exact-route disposer')
                await remove()
                removed = true
                return ctx.connection.createSharedFetchHandler('/api').fetch(original, ctx.connection.browserPeer)
              },
            })
          }
          await expect(post(request, path === 'api-http' ? 'api' : 'browser'))
            .resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
        }
        await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
        expect(JSON.stringify(adapter.requests[0]?.messages)).toContain(input)
        const events = shared.session.snapshotEvents()
        const turn = events.findLast(event => event.type === 'turn/start')
        const message = events.findLast(event => event.type === 'user/message'
          && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === requestId)
        if (turn?.type !== 'turn/start' || message?.type !== 'user/message') throw new Error('prompt was not claimed')
        expect(ctx.goals.hasWebPromptAdmission(shared, message.data.id, turn.seq, goal)).toBe(path === 'browser')
        expect(ctx.goals.hasWebPromptAdmission(hidden, message.data.id, turn.seq, otherGoal)).toBe(false)
        if (path === 'browser') {
          // The HTTP response has completed; its accepted message retains its own proof and deduplicates retries.
          await expect(post(request)).resolves.toMatchObject({ status: 200, body: { result: { ok: true, value: { accepted: true } } } })
          expect(shared.session.snapshotEvents().filter(event => event.type === 'user/message'
            && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === requestId)).toHaveLength(1)
          expect(adapter.requests).toHaveLength(1)
        }
      }, [() => { if (remove !== undefined && !removed) return remove() }])
    },
  )

  it('retains the accepted queued message proof after its HTTP response finishes', async () => {
    const { ctx, shared, adapter, post } = await authenticatedSessionHarness()
    const gates = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()]
    vi.spyOn(adapter, 'stream').mockImplementation(async function* (options): AsyncIterable<StreamChunk> {
      const index = adapter.requests.push(options) - 1
      const gate = gates[index]
      if (gate === undefined) throw new Error('unexpected model request')
      await gate.promise
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'handled' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'handled' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    try {
      const goal = ctx.goals.create(shared, { objective: 'keep queued input' })
      const request = (requestId: string) => ({ sessionId: SHARED, requestId, mode: 'queue',
        content: [{ type: 'text', text: requestId }] })
      await expect(post(request('first-http'))).resolves.toMatchObject({ status: 200, body: { result: { ok: true } } })
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      await expect(post(request('queued-http'))).resolves.toMatchObject({ status: 200, body: { result: { ok: true } } })
      const pending = shared.inbox.nextTurn.find(message => message.source.kind === 'user' && 'rpcId' in message.source && message.source.rpcId === 'queued-http')
      if (pending === undefined) throw new Error('HTTP response finished before the queued input was found')
      gates[0]!.resolve(undefined)
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
      const events = shared.session.snapshotEvents()
      const turn = events.findLast(event => event.type === 'turn/start')
      if (turn?.type !== 'turn/start') throw new Error('queued input was not claimed')
      expect(events.some(event => event.seq > turn.seq && event.type === 'user/message' && event.data.id === pending.id)).toBe(true)
      expect(ctx.goals.hasWebPromptAdmission(shared, pending.id, turn.seq, goal)).toBe(true)
    } finally {
      for (const gate of gates) gate.resolve(undefined)
    }
  })
})
