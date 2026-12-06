import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import {
  CONTROL_ALLOW_SESSION_LABEL,
  DENY_LABEL,
  OBSERVE_ALLOW_ONCE_LABEL,
  OBSERVE_ALLOW_SESSION_LABEL,
  ObservationConsentManager,
  type ObservationConsentChangedPayload,
} from '../src/index.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('emits sanitized avenlo/observation-consent-changed on grant, denial, control revocation, and session revocation', async () => {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)

  let nextAnswer = OBSERVE_ALLOW_SESSION_LABEL
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(question => ({
      id: question.id,
      selected: [nextAnswer],
    })),
  }))

  const events: ObservationConsentChangedPayload[] = []
  ctx.on('avenlo/observation-consent-changed', (payload) => {
    events.push(payload)
  })
  // External listener failure must never break committed consent transitions.
  ctx.on('avenlo/observation-consent-changed', () => {
    throw new Error('listener boom')
  })

  const loop = await mountAgentLoopTestHarness(ctx)
  const sid = SessionId('obs-events-s1')
  const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
  const consent = new ObservationConsentManager(ctx)
  cleanups.push(async () => { consent.dispose() })
  const signal = new AbortController().signal
  const sensitiveTarget = 'title:SecretBank Portal - Account 8848'

  // 1. Session-scoped observe grant
  nextAnswer = OBSERVE_ALLOW_SESSION_LABEL
  await consent.authorize(agent, 'observe', sensitiveTarget, signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'observe-granted',
  })

  // 2. Once-scoped observe grant on another window
  nextAnswer = OBSERVE_ALLOW_ONCE_LABEL
  await consent.authorize(agent, 'observe', 'title:PrivateNotes', signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'observe-granted-once',
  })

  // 3. Session-scoped control grant
  nextAnswer = CONTROL_ALLOW_SESSION_LABEL
  await consent.authorize(agent, 'control', sensitiveTarget, signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'control-granted',
  })

  // 4. Control revocation increments controlGeneration
  consent.revokeControlSession(sid)
  expect(consent.controlGeneration(sid)).toBe(1)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 1,
    reason: 'control-revoked',
  })

  // 5. Control denial emits with current controlGeneration
  nextAnswer = DENY_LABEL
  await expect(consent.authorize(agent, 'control', sensitiveTarget, signal)).rejects.toThrow()
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 1,
    reason: 'control-denied',
  })

  // 6. Session revocation increments controlGeneration again
  consent.revokeSession(sid)
  expect(consent.controlGeneration(sid)).toBe(2)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 2,
    reason: 'session-revoked',
  })

  // Verify strict payload sanitization across all emitted events
  for (const evt of events) {
    expect(Object.keys(evt).sort()).toEqual(['controlGeneration', 'reason', 'sessionId'])
    const serialized = JSON.stringify(evt)
    expect(serialized).not.toContain('SecretBank')
    expect(serialized).not.toContain('PrivateNotes')
    expect(serialized).not.toContain('8848')
  }
})
