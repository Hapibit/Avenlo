import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { LiveCallRegistry } from '../src/controller.js'
import { LIVE_CALLS_PATH } from '../src/ids.js'
import { registerLiveVoiceRoutes } from '../src/routes.js'
import { createFakeAliyunProvider, createHttpExchange, createTestAgent, mountRouteRegistry } from './test-doubles.js'

it('resolves the exact cold root Session through the Host controller before dialing', async () => {
  const ctx = new Context()
  const { agent } = createTestAgent('cold-session')
  const roots: typeof agent[] = []
  const agentsKey: string = 'agents'
  const controllerKey: string = 'sessionController'
  ctx.provide(agentsKey, { roots: () => roots })
  const resolveAgent = vi.fn(async () => {
    roots.push(agent)
    return { agent }
  })
  ctx.provide(controllerKey, { resolveAgent })
  const { provider } = createFakeAliyunProvider()
  const registry = new LiveCallRegistry(() => undefined, { ctx, aliyun: provider })
  try {
    const call = await registry.start({ sessionId: 'cold-session', canResume: () => true })
    expect(call.sessionId).toBe('cold-session')
    expect(resolveAgent).toHaveBeenCalledWith('cold-session')
  } finally {
    await registry.closeAll()
  }
})

it('reports a Session conflict without dialing when the Host cannot resolve the selected root', async () => {
  const ctx = new Context()
  const { provider } = createFakeAliyunProvider()
  const dial = vi.spyOn(provider, 'start')
  const registry = new LiveCallRegistry(() => undefined, { ctx, aliyun: provider })
  await expect(registry.start({ sessionId: 'stale-session' })).rejects.toMatchObject({
    kind: 'session-unavailable',
    status: 409,
  })
  expect(dial).not.toHaveBeenCalled()
})

it.each(['cold', 'live'])('refuses to dial an archived %s root Session', async (availability) => {
  const ctx = new Context()
  const { agent } = createTestAgent('archived-session')
  const agentsKey: string = 'agents'
  const controllerKey: string = 'sessionController'
  const workspaceKey: string = 'workspaceRegistry'
  const resume = vi.fn(async () => ({ agent }))
  ctx.provide(agentsKey, { roots: () => [agent] })
  ctx.provide(controllerKey, { resolveAgent: resume })
  ctx.provide(workspaceKey, { archivedSessionIds: [agent.session.id] })
  const { provider } = createFakeAliyunProvider()
  const dial = vi.spyOn(provider, 'start')
  const registry = new LiveCallRegistry(() => availability === 'live' ? agent : undefined, { ctx, aliyun: provider })
  try {
    await expect(registry.start({ sessionId: agent.session.id, canResume: () => true })).rejects.toMatchObject({
      kind: 'session-unavailable',
      status: 409,
    })
    expect(resume).not.toHaveBeenCalled()
    expect(dial).not.toHaveBeenCalled()
  } finally {
    await registry.closeAll()
  }
})

it.each([
  { principal: 'owner', live: false, status: 200 },
  { principal: undefined, live: false, status: 401 },
  { principal: 'guest', live: false, status: 403 },
  { principal: undefined, live: true, status: 401 },
  { principal: 'owner', live: true, status: 200 },
])('resumes a cold root only for an authenticated owner ($principal, live=$live)', async ({ principal, live, status }) => {
  const host = new Context()
  const { agent } = createTestAgent('cold-session')
  const agentsKey: string = 'agents'
  const controllerKey: string = 'sessionController'
  const connectionKey: string = 'connection'
  const resume = vi.fn(async () => ({ agent }))
  host.provide(agentsKey, { roots: () => [agent] })
  host.provide(controllerKey, { resolveAgent: resume })
  const { provider } = createFakeAliyunProvider()
  const registry = new LiveCallRegistry(() => live ? agent : undefined, { ctx: host, aliyun: provider })
  const admit = vi.fn(() => principal === undefined ? { rejection: 401 } : { peer: { principal: { kind: principal } } })
  const { routes } = await mountRouteRegistry(registry, (ctx, calls) => {
    ctx.provide(connectionKey, { admit })
    registerLiveVoiceRoutes(ctx, calls)
  }, { defaultAdmission: false })
  const request = createHttpExchange({ method: 'POST', body: JSON.stringify({
    sessionId: agent.session.id, allowColdResume: true,
  }) })
  try {
    await routes.get(LIVE_CALLS_PATH)!(request.req, request.res)
    expect(request.writeHead).toHaveBeenCalledWith(status, expect.anything())
    expect(admit).toHaveBeenCalledTimes(!live && status === 200 ? 2 : 1)
    expect(admit).toHaveBeenCalledWith(request.req)
    expect(resume).toHaveBeenCalledTimes(!live && status === 200 ? 1 : 0)
  } finally {
    await registry.closeAll()
  }
})
