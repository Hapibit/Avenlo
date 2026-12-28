// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import type { ObservationUiStatus } from '@deepseek-ai/dsh-avenlo-observation/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as observationUi from '../src/client/index.ts'
import type { ObservationSessionStatus } from '../src/client/remote.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CapsuleTranslate = Parameters<typeof observationUi.ObservationStatusCapsule>[0]['t']
const tZh: CapsuleTranslate = (key: string, params?: Readonly<Record<string, unknown>>) => {
  let text: string = key in observationUi.zh ? observationUi.zh[key as observationUi.ObservationUiKey] : key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function createIdleStream(initial: ObservationUiStatus): RemoteStreamHandle<ObservationUiStatus, never> {
  let yielded = false
  return {
    send(): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      if (!yielded) {
        yielded = true
        yield initial
      }
    },
  }
}

describe('@deepseek-ai/dsh-client-ui-avenlo-observation', () => {
  it('mounts observationRemote via ctx.inject(["remote:avenloObservation"]), omits dead R2 slots, and disposes cleanly in reverse order', async () => {
    const ctx = new Context()
    const events: string[] = []
    const idle: ObservationUiStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
    }
    const statusMock = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idle }))
    const watchMock = vi.fn(() => createIdleStream(idle))
    const revokeMock = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idle }))

    class AvenloObservationNamespace extends Service {
      readonly status = statusMock
      readonly watch = watchMock
      readonly revoke = revokeMock
      constructor(owner: Context) {
        super(owner, 'remote:avenloObservation')
      }
    }

    class RemoteService extends Service {
      constructor() {
        super(ctx, 'remote')
      }
      async $mount(contribution: TypertRemoteContribution) {
        events.push(`mount:${contribution.package}`)
        assert(contribution.package === observationRemote.package)
        const nsFiber = ctx.plugin({
          name: 'remote:avenloObservation',
          apply(subCtx) {
            new AvenloObservationNamespace(subCtx)
          },
        })
        await nsFiber
        return async () => {
          events.push(`dispose:${contribution.package}`)
          await nsFiber.dispose()
        }
      }
    }

    new RemoteService()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin(observationUi)
      await fiber
      await vi.waitFor(() => {
        expect(events).toEqual([`mount:${observationRemote.package}`])
      })

      let uninjectedErr: unknown
      const probe = ctx.plugin({
        inject: ['remote'],
        apply(probeCtx) {
          try {
            void probeCtx.remote.avenloObservation
          } catch (err) {
            uninjectedErr = err
          }
        },
      })
      await probe
      await probe.dispose()
      expect(uninjectedErr).toBeInstanceOf(Error)
      expect((uninjectedErr as Error).message).toContain('cannot get property "remote:avenloObservation" without inject')

      expect(ctx.slots.entries('conversation.session.header.utilities')).toHaveLength(1)
      const headerEntry = ctx.slots.entries('conversation.session.header.utilities')[0]
      expect(headerEntry?.options.id).toBe('avenlo-observation-status')
      expect(headerEntry?.options.order).toBe(-12)
      expect(headerEntry?.component).toBe(observationUi.ObservationStatusCapsule)
      expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
      expect(ctx.slots.entries('settings.section')).toHaveLength(1)

      await fiber.dispose()
      expect(events).toEqual([
        `mount:${observationRemote.package}`,
        `dispose:${observationRemote.package}`,
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  describe('ObservationStatusCapsule', () => {
    let container: HTMLDivElement | undefined
    let root: Root | undefined

    afterEach(async () => {
      if (root !== undefined) {
        await act(async () => { root?.unmount() })
        root = undefined
      }
      container?.remove()
      container = undefined
      vi.restoreAllMocks()
    })

    const idleStatus: ObservationSessionStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
    }

    function createStatusStream(initial: ObservationSessionStatus): {
      readonly stream: RemoteStreamHandle<ObservationSessionStatus, never>
      readonly push: (next: ObservationSessionStatus) => void
    } {
      let waiter: ((value: ObservationSessionStatus | undefined) => void) | null = null
      const queue: ObservationSessionStatus[] = [initial]
      let ended = false
      return {
        stream: {
          send(): void {},
          end(): void { ended = true; waiter?.(undefined); waiter = null },
          dispose(): void { ended = true; waiter?.(undefined); waiter = null },
          async *[Symbol.asyncIterator]() {
            while (true) {
              if (queue.length > 0) {
                yield queue.shift() as ObservationSessionStatus
                continue
              }
              if (ended) return
              const next = await new Promise<ObservationSessionStatus | undefined>((resolve) => { waiter = resolve })
              if (next === undefined) return
              yield next
            }
          },
        },
        push(next: ObservationSessionStatus): void {
          if (ended) return
          if (waiter !== null) {
            const resolve = waiter
            waiter = null
            resolve(next)
          } else {
            queue.push(next)
          }
        },
      }
    }

    async function mountCapsule(initial: ObservationSessionStatus, revokeImpl?: (sessionId: string) => Promise<ObservationSessionStatus>) {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      const streamCtl = createStatusStream(initial)
      const status = vi.fn(async () => initial)
      const watch = vi.fn(() => streamCtl.stream)
      const revoke = vi.fn(revokeImpl ?? (async () => idleStatus))
      await act(async () => {
        root!.render(
          <observationUi.ObservationStatusCapsule
            sessionId={'sess-1' as SessionId}
            t={tZh}
            status={status}
            watch={watch}
            revoke={revoke}
          />,
        )
      })
      return { streamCtl, status, watch, revoke }
    }

    it('renders nothing when session has no observe/control grants, live vision, or in-flight control', async () => {
      await mountCapsule(idleStatus)
      expect(container?.querySelector('[data-avenlo-observation-status]')).toBeNull()
      expect(container?.textContent).toBe('')
    })

    it('distinguishes observe vs control modes, opens details popover, and hides after one-click revoke', async () => {
      const { streamCtl, revoke } = await mountCapsule({
        active: true,
        observeTargets: ['VS Code'],
        controlTargets: [],
        lastTarget: 'VS Code',
        updatedAt: '2026-12-27T09:00:00.000Z',
        liveVisionActive: true,
        inFlightControl: false,
      })

      const capsule = () => container?.querySelector<HTMLButtonElement>('[data-avenlo-observation-status]')
      expect(capsule()?.dataset.mode).toBe('observe')
      expect(capsule()?.dataset.liveVision).toBe('true')
      expect(capsule()?.textContent).toContain(observationUi.zh.capsuleLiveViewing)

      await act(async () => {
        streamCtl.push({
          active: true,
          observeTargets: ['VS Code'],
          controlTargets: ['Chrome'],
          lastTarget: 'Chrome',
          updatedAt: '2026-12-27T09:01:00.000Z',
          liveVisionActive: false,
          inFlightControl: true,
        })
      })
      expect(capsule()?.dataset.mode).toBe('control')
      expect(capsule()?.dataset.inFlightControl).toBe('true')
      expect(capsule()?.textContent).toContain(observationUi.zh.capsuleControlInFlight)

      await act(async () => { capsule()?.click() })
      const popover = document.body.querySelector<HTMLElement>('[data-avenlo-observation-popover]')
      expect(popover).not.toBeNull()
      expect(popover?.textContent).toContain('VS Code')
      expect(popover?.textContent).toContain('Chrome')
      expect(popover?.textContent).toContain(observationUi.zh.capsuleInFlightTag)

      const revokeBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-observation-revoke]')
      assert(revokeBtn)
      await act(async () => { revokeBtn.click() })
      expect(revoke).toHaveBeenCalledWith('sess-1', expect.any(AbortSignal))
      expect(capsule()).toBeNull()
      expect(document.body.querySelector('[data-avenlo-observation-popover]')).toBeNull()
    })

    it('surfaces revokeFailed alert and keeps popover open when revoke rejects', async () => {
      await mountCapsule(
        {
          active: true,
          observeTargets: ['Terminal'],
          controlTargets: [],
          lastTarget: 'Terminal',
          updatedAt: null,
        },
        async () => { throw new Error('rpc failed') },
      )

      const capsule = container?.querySelector<HTMLButtonElement>('[data-avenlo-observation-status]')
      assert(capsule)
      await act(async () => { capsule.click() })
      const revokeBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-observation-revoke]')
      assert(revokeBtn)
      await act(async () => { revokeBtn.click() })

      const alert = document.body.querySelector('[data-avenlo-observation-popover] [role="alert"]')
      expect(alert?.textContent).toBe(observationUi.zh.revokeFailed)
      expect(container?.querySelector('[data-avenlo-observation-status]')).not.toBeNull()
    })
  })
})
