import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { ScheduleId } from '../src/domain.ts'
import { agentFor, harness } from './harness.ts'

const tests: Awaited<ReturnType<typeof harness>>[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-09-16T08:00:00.000Z'))
})

afterEach(async () => {
  await Promise.all(tests.splice(0).map(test => test.ctx.fiber.dispose()))
  vi.useRealTimers()
})

async function setup() {
  const test = await harness()
  tests.push(test)
  return test
}

describe('ScheduleService Remote create / pause / resume / runNow', () => {
  it('creates a task bound to a new workspace session when sessionId is omitted', async () => {
    const { service, createSession } = await setup()
    const created = await service.createTask({
      title: 'Morning standup',
      prompt: 'Summarize open PRs',
      daily: { time: '09:00:00', time_zone: 'UTC' },
      workspaceId: 'ws-alpha' as WorkspaceId,
    })

    expect(createSession).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-alpha' })
    expect(created).toMatchObject({
      created: true,
      entry: {
        title: 'Morning standup',
        prompt: 'Summarize open PRs',
        kind: 'daily',
        sessionId: 'created-session',
        status: 'active',
      },
    })
    const catalog = await service.catalog()
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.title).toBe('Morning standup')
  })

  it('returns structured input errors from createTask without throwing', async () => {
    const { service } = await setup()
    const invalid = await service.createTask({
      sessionId: SessionId('s-invalid'),
      title: 'Bad cron',
      prompt: 'Run check',
      cron: { expression: 'not-a-cron', time_zone: 'UTC' },
    })
    expect(invalid).toMatchObject({ created: false, code: 'invalid_rule' })
  })

  it('pauses and resumes a recurring task, advancing stale scheduledAt to the next future slot', async () => {
    const { service } = await setup()
    const sessionId = SessionId('s-pause')
    const created = await service.create(sessionId, {
      title: 'Daily digest',
      prompt: 'Collect highlights',
      daily: { time: '09:00:00', time_zone: 'UTC' },
    })
    expect(created.scheduledAt).toBe('2026-09-16T09:00:00.000Z')

    const paused = await service.pause({ sessionId, id: created.id })
    expect(paused).toMatchObject({
      id: created.id,
      updated: true,
      status: 'inactive',
      paused: true,
    })
    expect((await service.catalog())[0]).toMatchObject({
      id: created.id,
      status: 'inactive',
      paused: true,
    })
    expect(await service.list({ sessionId })).toEqual([])

    // Advance wall clock past the originally committed 09:00 occurrence.
    vi.setSystemTime(new Date('2026-09-16T10:30:00.000Z'))
    const resumed = await service.resume({ sessionId, id: created.id })
    expect(resumed).toMatchObject({
      id: created.id,
      updated: true,
      status: 'active',
      paused: false,
      record: { scheduledAt: '2026-09-17T09:00:00.000Z' },
    })
    const entry = (await service.catalog())[0]!
    expect(entry.status).toBe('active')
    expect(entry.paused).toBeUndefined()
    expect(entry.scheduledAt).toBe('2026-09-17T09:00:00.000Z')
  })

  it('refuses resuming a naturally ended one-shot task or an expired paused one-shot task', async () => {
    const { ctx, service, resolve } = await setup()
    const agent = agentFor(ctx, 's-ended')
    const sessionId = agent.session.id
    resolve.mockResolvedValue({ agent })
    const created = await service.create(sessionId, {
      title: 'One shot',
      prompt: 'Ping',
      after_seconds: 60,
    })
    // Let the one-shot reminder fire naturally so it becomes ended (inactive without paused).
    await vi.advanceTimersByTimeAsync(60_000)

    const endedResume = await service.resume({ sessionId, id: created.id })
    expect(endedResume).toEqual({ id: created.id, updated: false, code: 'schedule_ended' })

    // Pause a fresh one-shot, let time pass beyond its target, then resume -> not_future.
    const second = await service.create(sessionId, {
      title: 'Soon',
      prompt: 'Remind',
      after_seconds: 60,
    })
    await service.pause({ sessionId, id: second.id })
    vi.setSystemTime(new Date('2026-09-16T08:05:00.000Z'))
    const expiredResume = await service.resume({ sessionId, id: second.id })
    expect(expiredResume).toMatchObject({ id: second.id, updated: false, code: 'not_future' })
  })

  it('delivers an immediate test run via runNow and records history without altering status or cadence', async () => {
    const { ctx, service, resolve } = await setup()
    const agent = agentFor(ctx, 's-run-now')
    resolve.mockResolvedValue({ agent })

    const created = await service.create(agent.session.id, {
      title: 'Health check',
      prompt: 'Check API health',
      daily: { time: '09:00:00', time_zone: 'UTC' },
    })
    await service.pause({ sessionId: agent.session.id, id: created.id })

    const ran = await service.runNow({ sessionId: agent.session.id, id: created.id })
    expect(ran).toMatchObject({
      id: created.id,
      ran: true,
      delivery: {
        scheduledAt: '2026-09-16T08:00:00.000Z',
        deliveredAt: '2026-09-16T08:00:00.000Z',
      },
    })
    expect(agent.followup).toHaveBeenCalledOnce()

    // Status remains paused and next scheduledAt remains unchanged, while history records the run.
    const catalog = await service.catalog()
    expect(catalog[0]).toMatchObject({
      id: created.id,
      status: 'inactive',
      paused: true,
      scheduledAt: '2026-09-16T09:00:00.000Z',
      lastDelivery: ran.ran ? ran.delivery : undefined,
    })
    const history = await service.history({ sessionId: agent.session.id, id: created.id, limit: 10 })
    expect('records' in history && history.records).toHaveLength(1)

    const missing = await service.runNow({ sessionId: agent.session.id, id: ScheduleId('missing') })
    expect(missing).toEqual({ id: 'missing', ran: false, code: 'schedule_not_found' })
  })
})
