import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import { validateRemoteSkillId } from '../src/skills-remote-helpers.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationError, type DesktopSkillRecipe } from '../src/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'obs-skills-guest': { readonly kind: 'obs-skills-guest' }
  }
}

function asPrincipal(
  ctx: Context,
  principal: Principal,
): { readonly remote: ObservationUiRemote; readonly sig: AbortSignal } {
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloObservation', method: 'listDesktopSkills', args: {} },
    service: 'avenloObservationUi',
    peer: {
      id: 'obs-skills-peer' as PeerId,
      ctx,
      principal,
      interactions: 'none',
      signal: sig,
      dispose: async () => {},
    },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return { remote: ctx.extend({ invocation }).avenloObservationUi, sig }
}

function makeSampleRecipe(id: string, name: string): DesktopSkillRecipe {
  return {
    id,
    name,
    description: 'Send a status ping to {{recipient}} via Slack',
    parameters: ['recipient', 'message'],
    steps: [
      {
        stepIndex: 0,
        action: 'click',
        riskTier: 'R1',
        targetSelector: 'Slack',
        elementSelector: { role: 'Edit', name: 'Search {{recipient}}', automationId: 'search-box' },
        coords: { x: 120, y: 88 },
      },
      {
        stepIndex: 1,
        action: 'type_text',
        riskTier: 'R1',
        targetSelector: 'Slack',
        textTemplate: '{{message}}',
      },
      {
        stepIndex: 2,
        action: 'click',
        riskTier: 'R2',
        targetSelector: 'Slack',
        elementSelector: { role: 'Button', name: '发送', automationId: 'send-btn' },
        expectedState: { sent: true, count: 1 },
      },
    ],
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
  }
}

describe('ObservationUiRemote desktop skill management', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('enforces owner principal auth across listDesktopSkills, getDesktopSkill, and deleteDesktopSkill', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-skills-remote-auth-'))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const lifetime = new AbortController()
    cleanups.push(async () => {
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })

    const store = createDesktopSkillStore({ dshHome })
    await store.saveSkill(makeSampleRecipe('slack-ping', 'Slack Ping'), true)

    new ObservationUiRemote(ctx, consent, states, lifetime.signal, undefined, {
      skillStore: () => store,
    })

    const guest = asPrincipal(ctx, { kind: 'obs-skills-guest' })
    await expect(guest.remote.listDesktopSkills(guest.sig)).rejects.toThrow(/仅拥有者的用户界面/u)
    await expect(guest.remote.getDesktopSkill('slack-ping', guest.sig)).rejects.toThrow(/仅拥有者的用户界面/u)
    await expect(guest.remote.deleteDesktopSkill('slack-ping', guest.sig)).rejects.toThrow(/仅拥有者的用户界面/u)

    // Non-owner calls must leave persisted skill intact.
    expect(await store.getSkill('slack-ping')).not.toBeNull()
  })

  it('lists, inspects, validates IDs, and deletes saved desktop skills roundtrip without Electron', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-skills-remote-rt-'))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const consent = new ObservationConsentManager(ctx)
    const states = new ObservationStateRegistry(ctx)
    const lifetime = new AbortController()
    cleanups.push(async () => {
      lifetime.abort()
      consent.dispose()
      await states.dispose()
    })

    const store = createDesktopSkillStore({ dshHome })
    await store.saveSkill(makeSampleRecipe('zeta-export', 'Export Report'), true)
    await store.saveSkill(makeSampleRecipe('alpha-ping', 'Alpha Ping'), true)

    new ObservationUiRemote(ctx, consent, states, lifetime.signal, undefined, {
      skillStore: () => store,
    })

    const owner = asPrincipal(ctx, { kind: 'owner' })
    const listed = await owner.remote.listDesktopSkills(owner.sig)
    expect(listed.map(item => item.id)).toEqual(['alpha-ping', 'zeta-export'])
    expect(listed[0]).toMatchObject({
      id: 'alpha-ping',
      name: 'Alpha Ping',
      parameters: ['recipient', 'message'],
    })
    expect(listed[0]?.steps[2]).toMatchObject({
      stepIndex: 2,
      action: 'click',
      riskTier: 'R2',
      expectedStateSummary: 'sent=true, count=1',
    })

    const fetched = await owner.remote.getDesktopSkill('alpha-ping', owner.sig)
    expect(fetched?.id).toBe('alpha-ping')
    expect(await owner.remote.getDesktopSkill('non-existent', owner.sig)).toBeNull()
    await expect(owner.remote.getDesktopSkill('../secret', owner.sig)).rejects.toThrow(/非法技能标识符/u)
    await expect(owner.remote.deleteDesktopSkill('bad id', owner.sig)).rejects.toThrow(/非法技能标识符/u)

    // Non-string runtime arguments throw structured ObservationError('INVALID_ACTION'), never TypeError.
    for (const invalid of [null, undefined, 123, { id: 'alpha-ping' }]) {
      let caught: unknown
      try {
        validateRemoteSkillId(invalid)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ObservationError)
      expect((caught as ObservationError).code).toBe('INVALID_ACTION')
    }
    const callRuntime = (method: 'getDesktopSkill' | 'deleteDesktopSkill', rawId: unknown): Promise<unknown> => {
      const fn: unknown = Reflect.get(owner.remote, method)
      if (typeof fn !== 'function') throw new Error(`missing method ${method}`)
      return Promise.resolve(Reflect.apply(fn, owner.remote, [rawId, owner.sig]))
    }
    await expect(callRuntime('getDesktopSkill', 123)).rejects.toMatchObject({
      name: 'ObservationError',
      code: 'INVALID_ACTION',
    })
    await expect(callRuntime('deleteDesktopSkill', null)).rejects.toMatchObject({
      name: 'ObservationError',
      code: 'INVALID_ACTION',
    })

    const deleted = await owner.remote.deleteDesktopSkill('alpha-ping', owner.sig)
    expect(deleted).toEqual({ deleted: true, skillId: 'alpha-ping' })
    expect(await owner.remote.deleteDesktopSkill('alpha-ping', owner.sig)).toEqual({ deleted: false, skillId: 'alpha-ping' })

    const afterDelete = await owner.remote.listDesktopSkills(owner.sig)
    expect(afterDelete.map(item => item.id)).toEqual(['zeta-export'])
    expect(await store.getSkill('alpha-ping')).toBeNull()
  })
})
