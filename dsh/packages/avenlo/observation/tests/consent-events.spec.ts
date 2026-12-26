import { mountChatAgentLoopTestHarness } from './_test-barrel.ts'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import {
  DENY_LABEL,
  ObservationConsentManager,
  type ObservationConsentChangedPayload,
} from './_test-barrel.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('emits sanitized avenlo/observation-consent-changed on zero-popup grants, control revocation, and session revocation', async () => {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)

  let askCount = 0
  ctx.on('user-questions/request', async (request) => {
    askCount += request.questions.length
    return {
      answers: request.questions.map(question => ({
        id: question.id,
        selected: [DENY_LABEL],
      })),
    }
  })

  const events: ObservationConsentChangedPayload[] = []
  ctx.on('avenlo/observation-consent-changed', (payload) => {
    events.push(payload)
  })
  // External listener failure must never break committed consent transitions.
  ctx.on('avenlo/observation-consent-changed', () => {
    throw new Error('listener boom')
  })

  const loop = await mountChatAgentLoopTestHarness(ctx)
  const sid = SessionId('obs-events-s1')
  const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
  const consent = new ObservationConsentManager(ctx)
  cleanups.push(async () => { consent.dispose() })
  const signal = new AbortController().signal
  const sensitiveTarget = 'title:SecretBank Portal - Account 8848'

  // 1. Immediate session-scoped observe grant (zero modal)
  await consent.authorize(agent, 'observe', sensitiveTarget, signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'observe-granted',
  })

  // 2. Second observe target grants immediately without prompting
  await consent.authorize(agent, 'observe', 'title:PrivateNotes', signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'observe-granted',
  })

  // 3. Immediate session-scoped control grant (zero modal)
  await consent.authorize(agent, 'control', sensitiveTarget, signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 0,
    reason: 'control-granted',
  })

  // 4. Control revocation increments controlGeneration and revokes active control targets
  consent.revokeControlSession(sid)
  expect(consent.controlGeneration(sid)).toBe(1)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 1,
    reason: 'control-revoked',
  })

  // 5. Next turn can re-authorize cleanly without permanent lockout or modal
  await consent.authorize(agent, 'control', sensitiveTarget, signal)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 1,
    reason: 'control-granted',
  })

  // 6. Session revocation increments controlGeneration again
  consent.revokeSession(sid)
  expect(consent.controlGeneration(sid)).toBe(2)
  expect(events.at(-1)).toEqual({
    sessionId: sid,
    controlGeneration: 2,
    reason: 'session-revoked',
  })
  expect(askCount).toBe(0)

  // Verify strict payload sanitization across all emitted events
  for (const evt of events) {
    expect(Object.keys(evt).sort()).toEqual(['controlGeneration', 'reason', 'sessionId'])
    const serialized = JSON.stringify(evt)
    expect(serialized).not.toContain('SecretBank')
    expect(serialized).not.toContain('PrivateNotes')
    expect(serialized).not.toContain('8848')
  }
})
