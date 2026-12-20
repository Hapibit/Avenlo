// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import practiceRemote from '@deepseek-ai/dsh-avenlo-practice/remote'
import type { ObservationUiStatus, R2ConfirmationPreview } from '@deepseek-ai/dsh-avenlo-observation/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ObservationCapsule,
  en,
  zh,
  type ObservationCapsuleInjected,
  type ObservationUiKey,
} from '../src/client/index.ts'
import * as observationUi from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CapsuleProps = ComponentProps<typeof ObservationCapsule>

function formatDict(
  dict: Readonly<Record<ObservationUiKey, string>>,
  key: ObservationUiKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  let text: string = dict[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, string | number>>): string {
  return formatDict(zh, key, params)
}

function formatEn(key: ObservationUiKey, params?: Readonly<Record<string, string | number>>): string {
  return formatDict(en, key, params)
}

function createPushStream(initial: ObservationUiStatus) {
  const queue: ObservationUiStatus[] = [initial]
  let wake: (() => void) | null = null
  let closed = false

  const handle: RemoteStreamHandle<ObservationUiStatus, never> = {
    send(_item: never): void {},
    end(): void {
      closed = true
      wake?.()
    },
    dispose(): void {
      closed = true
      wake?.()
    },
    async *[Symbol.asyncIterator]() {
      while (!closed || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          wake = null
          continue
        }
        const next = queue.shift()
        if (next !== undefined) yield next
      }
    },
  }

  return {
    handle,
    push(frame: ObservationUiStatus): void {
      queue.push(frame)
      wake?.()
    },
  }
}

function assertCapsuleInjected(value: unknown): asserts value is ObservationCapsuleInjected {
  assert(typeof value === 'object' && value !== null)
  assert('status' in value && typeof value.status === 'function')
  assert('watch' in value && typeof value.watch === 'function')
  assert('revoke' in value && typeof value.revoke === 'function')
}

describe('@deepseek-ai/dsh-client-ui-avenlo-observation', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('mounts observationRemote via ctx.inject(["remote.avenloObservation"]) and disposes cleanly in reverse order', async () => {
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
    const watchMock = vi.fn(() => createPushStream(idle).handle)
    const revokeMock = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idle }))

    class AvenloObservationNamespace extends Service {
      readonly status = statusMock
      readonly watch = watchMock
      readonly revoke = revokeMock
      constructor(owner: Context) {
        super(owner, 'remote.avenloObservation')
      }
    }

    class AvenloPracticeNamespace extends Service {
      constructor(owner: Context) { super(owner, 'remote.avenloPractice') }
      readonly watchStatus = async function* () { yield { active: false, protectedGlobs: [], updatedAt: null } }
      readonly clear = async () => ({ ok: true, value: { active: false, protectedGlobs: [], updatedAt: null } })
    }

    class RemoteService extends Service {
      constructor() {
        super(ctx, 'remote')
      }
      async $mount(contribution: TypertRemoteContribution) {
        events.push(`mount:${contribution.package}`)
        const practice = contribution.package === practiceRemote.package
        const nsFiber = ctx.plugin({
          name: practice ? 'remote.avenloPractice' : 'remote.avenloObservation',
          apply(subCtx) {
            if (practice) new AvenloPracticeNamespace(subCtx)
            else new AvenloObservationNamespace(subCtx)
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
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin(observationUi)
      await fiber
      await vi.waitFor(() => {
        expect(events).toEqual([`mount:${observationRemote.package}`, `mount:${practiceRemote.package}`])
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
      expect((uninjectedErr as Error).message).toContain('cannot get property "remote.avenloObservation" without inject')

      const entry = ctx.slots.entries('conversation.session.header.utilities')
        .find(item => item.component === ObservationCapsule)
      expect(entry).toBeDefined()
      expect(entry?.options).toMatchObject({ id: 'avenlo-observation-capsule', order: -12 })
      expect(ctx.slots.entries('conversation.session.header.utilities').some(item => item.options.id === 'avenlo-practice-capsule'))
        .toBe(true)

      const injected = Reflect.apply(entry!.inject!, undefined, [])
      assertCapsuleInjected(injected)
      await injected.revoke('sess-obs-1')
      expect(revokeMock).toHaveBeenCalledWith('sess-obs-1', undefined)

      await fiber.dispose()
      expect(events).toEqual([
        `mount:${observationRemote.package}`,
        `mount:${practiceRemote.package}`,
        `dispose:${practiceRemote.package}`,
        `dispose:${observationRemote.package}`,
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never renders a header status capsule pill across inactive, observe, control, live-vision, ambient, or offline states', async () => {
    const idle: ObservationUiStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
      ambientEnabled: true,
      ambientCategory: 'other',
      ambientPaused: false,
    }
    const frames: readonly ObservationUiStatus[] = [
      idle,
      {
        active: true,
        observeTargets: ['Visual Studio Code'],
        controlTargets: [],
        lastTarget: 'Visual Studio Code',
        updatedAt: '2026-11-17T03:10:00.000Z',
        liveVisionActive: true,
        inFlightControl: false,
      },
      {
        active: true,
        observeTargets: ['Visual Studio Code'],
        controlTargets: ['screen'],
        lastTarget: 'screen',
        updatedAt: '2026-11-17T03:11:00.000Z',
        liveVisionActive: true,
        inFlightControl: false,
      },
      {
        active: true,
        observeTargets: ['Visual Studio Code'],
        controlTargets: ['Visual Studio Code'],
        lastTarget: 'Visual Studio Code',
        updatedAt: '2026-12-16T05:20:10.000Z',
        liveVisionActive: true,
        inFlightControl: true,
      },
    ]

    root = createRoot(container)
    for (const [locale, t] of [['zh', formatZh], ['en', formatEn]] as const) {
      const streamController = createPushStream(idle)
      await act(async () => {
        root!.render(
          <ObservationCapsule
            key={locale}
            sessionId={SessionId(`sess-no-pill-${locale}`)}
            t={t as CapsuleProps['t']}
            status={vi.fn(async () => idle)}
            watch={vi.fn(() => streamController.handle)}
            revoke={vi.fn(async () => idle)}
          />,
        )
      })
      for (const frame of frames) {
        await act(async () => {
          streamController.push(frame)
          await Promise.resolve()
        })
        expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
        expect(container.querySelector('[data-avenlo-ambient-capsule]')).toBeNull()
        expect(document.body.querySelector('[data-avenlo-observation-alert]')).toBeNull()
        expect(container.textContent).toBe('')
      }
      await act(async () => {
        streamController.handle.dispose()
        await Promise.resolve()
      })
    }

    // Offline / rejecting status and watch streams also render zero header pill DOM.
    await act(async () => {
      root!.render(
        <ObservationCapsule
          sessionId={SessionId('sess-offline-no-pill')}
          t={formatZh as CapsuleProps['t']}
          status={vi.fn(async () => { throw new Error('offline') })}
          watch={vi.fn(() => Object.assign(
            (async function* (): AsyncIterable<ObservationUiStatus> {
              yield* []
              throw new Error('stream offline')
            })(),
            { send() {}, end() {}, dispose() {} },
          ))}
          revoke={vi.fn(async () => idle)}
        />,
      )
      await Promise.resolve()
    })
    expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
    expect(container.textContent).toBe('')
  })

  it('still renders the live R2 confirmation modal via watchR2Prompt and token fallback while keeping the header bar empty', async () => {
    const activeControl: ObservationUiStatus = {
      active: true,
      observeTargets: ['WeChat'],
      controlTargets: ['screen'],
      lastTarget: 'screen',
      updatedAt: '2026-12-16T05:25:00.000Z',
    }
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const preview: R2ConfirmationPreview = {
      token: 'r2-cap-tok-1',
      sessionId: 'sess-r2-only',
      actionSummary: '点击「确认发送」',
      targetLabel: 'WeChat',
      controlName: '确认发送',
      ocrOrUiaSnippet: '发送给张三',
      windowId: 'w-42',
      pid: 1337,
      exePath: 'C:\\Program Files\\WeChat\\WeChat.exe',
      pngBase64,
      expiresAt: Date.now() + 60_000,
    }
    const r2Queue: Array<R2ConfirmationPreview | null> = [preview]
    let wakeR2: (() => void) | null = null
    let closedR2 = false
    const watchR2Prompt = vi.fn(() => ({
      dispose(): void {
        closedR2 = true
        wakeR2?.()
      },
      async *[Symbol.asyncIterator]() {
        while (!closedR2 || r2Queue.length > 0) {
          if (r2Queue.length === 0) {
            await new Promise<void>((resolve) => { wakeR2 = resolve })
            wakeR2 = null
            continue
          }
          const next = r2Queue.shift()
          if (next !== undefined) yield next
        }
      },
    }))
    const onR2Decision = vi.fn(async () => {})
    const stream = createPushStream(activeControl)

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationCapsule
          sessionId={SessionId('sess-r2-only')}
          t={formatZh as CapsuleProps['t']}
          status={async () => activeControl}
          watch={() => stream.handle}
          revoke={async () => activeControl}
          watchR2Prompt={watchR2Prompt}
          onR2Decision={onR2Decision}
        />,
      )
    })

    // Zero header capsule pill DOM in container, while R2 modal portal is active on document.body.
    expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
    expect(container.textContent).toBe('')
    await vi.waitFor(() => {
      const modal = document.body.querySelector('[data-avenlo-r2-modal]')
      expect(modal).not.toBeNull()
      expect(modal?.querySelector('[data-avenlo-r2-summary]')?.textContent).toContain('点击「确认发送」')
      expect(modal?.querySelector('[data-avenlo-r2-preview-img]')?.getAttribute('src')).toBe(`data:image/png;base64,${pngBase64}`)
      expect(modal?.querySelector('[data-avenlo-r2-identity]')?.textContent).toContain('windowId=w-42')
    })

    // Clicking Allow Once settles the prompt and closes the modal.
    const allowOnceBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-r2-allow-once]')
    assert(allowOnceBtn)
    await act(async () => { allowOnceBtn.click() })
    expect(onR2Decision).toHaveBeenCalledWith('allow-once', preview)
    expect(document.body.querySelector('[data-avenlo-r2-modal]')).toBeNull()

    // Fallback token subscription + getR2Preview loads modal and surfaces rejection error without dismissing.
    const fallbackPreview: R2ConfirmationPreview = {
      ...preview,
      sessionId: 'sess-r2-fallback',
      token: 'r2-cap-tok-2',
      actionSummary: '点击「删除文件」',
    }
    const failingDecision = vi.fn(async () => { throw new Error('settlement rejected') })
    const getR2Preview = vi.fn(async () => fallbackPreview)
    let emitToken: ((token: string | undefined) => void) | undefined
    await act(async () => {
      root!.render(
        <ObservationCapsule
          sessionId={SessionId('sess-r2-fallback')}
          t={formatZh as CapsuleProps['t']}
          status={async () => activeControl}
          watch={() => stream.handle}
          revoke={async () => activeControl}
          getR2Preview={getR2Preview}
          subscribeR2Token={(_sid, listener) => {
            emitToken = listener
            return () => {}
          }}
          onR2Decision={failingDecision}
        />,
      )
    })
    await act(async () => {
      emitToken?.('r2-cap-tok-2')
      await Promise.resolve()
    })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-avenlo-r2-summary]')?.textContent).toContain('点击「删除文件」')
    })
    const denyBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-r2-deny]')
    assert(denyBtn)
    await act(async () => { denyBtn.click() })
    expect(failingDecision).toHaveBeenCalledWith('deny', fallbackPreview)
    expect(document.body.querySelector('[data-avenlo-r2-modal] [role="alert"]')?.textContent).toContain(zh.revokeFailed)
    expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()

    await act(async () => {
      stream.handle.dispose()
      await Promise.resolve()
    })
  })
})
