// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { CompanionAmbientNow, CompanionLifestyleView } from '@deepseek-ai/dsh-avenlo-companion/types'
import { CompanionLifestyle } from '../src/client/CompanionLifestyle.tsx'
import { CompanionPage } from '../src/client/CompanionPage.tsx'
import { CompanionPromises } from '../src/client/CompanionPromises.tsx'
import { MemoryToolChip, type MemoryToolChipProps } from '../src/client/MemoryToolChip.tsx'
import { inject as mountInject, mountMemoryUi } from '../src/client/mount.ts'
import { createPanicController, handlePanicToggleEvent, PANIC_HIDE_PET_EVENT, PANIC_TOGGLE_EVENT, PANIC_TOGGLE_RESULT_SYMBOL } from '../src/client/PanicSwitch.tsx'
import { NS, zh } from '../src/client/locales.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'
import { unusedGlobalStandardProps } from './test-global-props.client.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CompanionPage session selection, PanicSwitch, MemoryToolChip undo, and ambient Now strip', () => {
  it('picks the most recently updated root session on CompanionPage when multiple roots are active', async () => {
    const useSessions = <S,>(selector: (list: {
      ids: SessionId[]
      byId: Record<string, { id: SessionId; displayTitle: string; running: boolean; blank: boolean; updatedAt: number; retainedBy: { mainView?: number }; parentId?: SessionId; origin?: 'subagent' }>
    }) => S): S => selector({
      ids: ['r-old' as SessionId, 'r-new' as SessionId, 'child-1' as SessionId],
      byId: {
        'r-old': { id: 'r-old' as SessionId, displayTitle: 'Old', running: false, blank: false, updatedAt: 100, retainedBy: { mainView: 1 } },
        'r-new': { id: 'r-new' as SessionId, displayTitle: 'New', running: false, blank: false, updatedAt: 999, retainedBy: { mainView: 1 } },
        'child-1': { id: 'child-1' as SessionId, displayTitle: 'Sub', running: false, blank: false, updatedAt: 2000, retainedBy: { mainView: 1 }, parentId: 'r-new' as SessionId, origin: 'subagent' },
      },
    })
    const requestReview = vi.fn(async () => ({ text: '已梳理' }))
    const useResource = () => ({
      status: 'live' as const,
      value: {
        cautious: false,
        summary: { pending: 0, approved: 0, history: 0, evolution: 0 },
        pending: [], pendingPage: 0, pendingPages: 1,
        approved: [], approvedPage: 0, approvedPages: 1,
        history: [], historyPage: 0, historyPages: 1, historyTotal: 0,
        evolutions: [], evolutionPage: 0, evolutionPages: 1, evolutionTotal: 0,
        recent: [],
      },
      failure: undefined,
    })
    const useWorkspaces = <S,>(selector: (list: { items: { workspaceId: string; sessionIds: SessionId[] }[] }) => S): S =>
      selector({ items: [{ workspaceId: 'ws-new', sessionIds: ['r-new' as SessionId] }] })

    render(<CompanionPage
      {...unusedGlobalStandardProps()}
      t={t}
      useResource={useResource as never}
      useSessions={useSessions as never}
      useWorkspaces={useWorkspaces as never}
      requestReview={requestReview}
      prepareMemory={vi.fn(async () => { throw new Error('unused') })}
      commitMemory={vi.fn(async () => { throw new Error('unused') })}
      cancelMemory={vi.fn(async () => {})}
    />)

    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    fireEvent.click(await screen.findByText(zh.growthHubMaintenanceSummary))
    const reviewBtn = await screen.findByRole('button', { name: zh.memoryReviewAction })
    await act(async () => { fireEvent.click(reviewBtn) })
    expect(requestReview).toHaveBeenCalledWith('r-new', expect.any(AbortSignal))
  })

  it('fans out global panic silence, hides pet transiently, and unmutes without reopening mic or observation', async () => {
    const setCompanionSilent = vi.fn(async () => {})
    const stopAllVoice = vi.fn(async () => {})
    const revokeAllObservation = vi.fn(async () => {})
    const petEvents: boolean[] = []
    const listener = (ev: Event) => {
      if (ev instanceof CustomEvent) petEvents.push(Boolean((ev.detail as { hidden?: boolean })?.hidden))
    }
    window.addEventListener(PANIC_HIDE_PET_EVENT, listener)

    try {
      const controller = createPanicController({ setCompanionSilent, stopAllVoice, revokeAllObservation })
      await controller.toggle(true)

      expect(setCompanionSilent).toHaveBeenCalledWith(true, expect.any(AbortSignal))
      expect(stopAllVoice).toHaveBeenCalledTimes(1)
      expect(revokeAllObservation).toHaveBeenCalledTimes(1)
      expect(petEvents).toEqual([true])
      expect(controller.getState()).toEqual({ muted: true, pending: false })

      await controller.toggle(false)
      expect(setCompanionSilent).toHaveBeenLastCalledWith(false, expect.any(AbortSignal))
      expect(stopAllVoice).toHaveBeenCalledTimes(1)
      expect(revokeAllObservation).toHaveBeenCalledTimes(1)
      expect(petEvents).toEqual([true, false])
      expect(controller.getState()).toEqual({ muted: false, pending: false })
      controller.dispose()
    } finally {
      window.removeEventListener(PANIC_HIDE_PET_EVENT, listener)
    }
  })

  it('reverts panic muted state, rolls back setCompanionSilent(false), and restores pet visibility when downstream revocation fails', async () => {
    let failRevoke = true
    const setCompanionSilent = vi.fn(async () => {})
    const petEvents: boolean[] = []
    const listener = (ev: Event) => {
      if (ev instanceof CustomEvent) petEvents.push(Boolean((ev.detail as { hidden?: boolean })?.hidden))
    }
    window.addEventListener(PANIC_HIDE_PET_EVENT, listener)

    try {
      const controller = createPanicController({
        setCompanionSilent,
        stopAllVoice: async () => {},
        revokeAllObservation: async () => {
          if (failRevoke) throw new Error('observation rpc failed')
        },
      })
      await controller.toggle(true)
      expect(setCompanionSilent).toHaveBeenNthCalledWith(1, true, expect.any(AbortSignal))
      expect(setCompanionSilent).toHaveBeenNthCalledWith(2, false, expect.any(AbortSignal))
      expect(petEvents).toEqual([true, false])
      expect(controller.getState().muted).toBe(false)

      failRevoke = false
      await controller.toggle(true)
      expect(controller.getState().muted).toBe(true)
      expect(petEvents).toEqual([true, false, true])
      controller.dispose()
    } finally {
      window.removeEventListener(PANIC_HIDE_PET_EVENT, listener)
    }
  })

  it('keeps muted=true truthfully when rollback setCompanionSilent(false) also fails and hydrates initialMuted/syncMuted', async () => {
    const setCompanionSilent = vi.fn(async (silent: boolean) => {
      if (!silent) throw new Error('rollback failed')
    })
    const petEvents: boolean[] = []
    const listener = (ev: Event) => {
      if (ev instanceof CustomEvent) petEvents.push(Boolean((ev.detail as { hidden?: boolean })?.hidden))
    }
    window.addEventListener(PANIC_HIDE_PET_EVENT, listener)

    try {
      const controller = createPanicController({
        setCompanionSilent,
        stopAllVoice: async () => {},
        revokeAllObservation: async () => { throw new Error('observation rpc failed') },
      })
      await controller.toggle(true)
      expect(setCompanionSilent).toHaveBeenCalledTimes(2)
      expect(controller.getState().muted).toBe(true)
      expect(petEvents).toEqual([true])
      controller.dispose()

      petEvents.length = 0
      const hydrated = createPanicController({ initialMuted: true })
      expect(hydrated.getState().muted).toBe(true)
      hydrated.syncMuted(false, { syncPetHide: true })
      expect(hydrated.getState().muted).toBe(false)
      expect(petEvents).toEqual([false])
      hydrated.syncMuted(true, { syncPetHide: true })
      expect(hydrated.getState().muted).toBe(true)
      expect(petEvents).toEqual([false, true])
      hydrated.dispose()
    } finally {
      window.removeEventListener(PANIC_HIDE_PET_EVENT, listener)
    }
  })

  it('hydrates initial silent state via watchExpression, routes panic mute to panicSilence, and routes chip undo to revertWrite in mountMemoryUi', async () => {
    const ctx = new Context()
    const revertWrite = vi.fn(async () => ({ ok: true as const, value: { kind: 'undo' as const, restored: [], affectedIds: [] } }))
    const forget = vi.fn(async () => ({ ok: true as const, value: { forgotten: [] } }))
    const panicSilence = vi.fn(async () => ({ ok: true as const, value: { silent: true } }))
    const setSilent = vi.fn(async (silent: boolean) => ({ ok: true as const, value: { silent } }))
    let releaseExpressionStream!: () => void
    let expressionSignalAborted = false
    const watchExpression = vi.fn((sig: AbortSignal) => {
      sig.addEventListener('abort', () => { expressionSignalAborted = true }, { once: true })
      return (async function* () {
        yield { silent: true, moodLabel: '平静' }
        await new Promise<void>((resolve) => {
          releaseExpressionStream = resolve
          sig.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    })

    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
      { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
    ]
    class FakeRemote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new FakeRemote()
    ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
    ctx.provide('remote:avenloMemory', {
      revertWrite,
      forget,
      review: vi.fn(),
      overview: vi.fn(),
      ownerOverview: vi.fn(),
      prepareOwner: vi.fn(),
      commitOwner: vi.fn(),
      cancelOwner: vi.fn(),
      requestReview: vi.fn(),
    })
    ctx.provide('remote:avenloCompanion', {
      persona: vi.fn(),
      panicSilence,
      setSilent,
      watchExpression,
      enqueueGeneration: vi.fn(),
      enqueueStyleTrial: vi.fn(),
      requestGrowthEvolution: vi.fn(),
    })
    ctx.provide('locale', new LocaleRuntime(ctx))
    class FakeResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new FakeResources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      },
    } as never, () => null)

    const petEvents: boolean[] = []
    const onPetHide = (ev: Event) => {
      if (ev instanceof CustomEvent) petEvents.push(Boolean((ev.detail as { hidden?: boolean })?.hidden))
    }
    window.addEventListener(PANIC_HIDE_PET_EVENT, onPetHide)

    try {
      const fiber = ctx.plugin({ inject: [...mountInject], apply: c => mountMemoryUi(c, contributions) })
      await fiber

      // Avenlo: panic mute button is omitted from the sidebar footer, while global event/hotkey control remains live.
      const footerEntry = ctx.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'avenlo-panic-switch')
      expect(footerEntry).toBeUndefined()
      await waitFor(() => { expect(petEvents).toContain(true) })

      window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false } }))
      await waitFor(() => { expect(setSilent).toHaveBeenCalledWith(false, expect.any(AbortSignal)) })
      window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: true } }))
      await waitFor(() => { expect(panicSilence).toHaveBeenCalledTimes(1) })

      const chipEntry = ctx.slots.entriesOfSlot('tool.call.toolview').find(e => e.options.key === 'avenlo_memory_correct')
      expect(chipEntry).toBeDefined()
      const sid = 'chip-mount-session' as SessionId
      const chipInjected = Reflect.apply(chipEntry!.inject!, undefined, [sid]) as Pick<MemoryToolChipProps, 'undoMemoryWrite' | 'sessionId'>
      const chipT = ctx.locale.bind(NS)
      render(<MemoryToolChip
        phase="result"
        toolName="avenlo_memory_correct"
        sessionId={chipInjected.sessionId}
        t={chipT}
        undoMemoryWrite={chipInjected.undoMemoryWrite}
        block={{
          args: { text: (k: string) => (k === 'text' ? '常住上海' : undefined) },
          content: [{ type: 'text', text: JSON.stringify({ state: 'active', id: 'corr-mem-1', duplicate: false }) }],
        }}
      />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: chipT('memoryChipUndo') })) })
      expect(revertWrite).toHaveBeenCalledWith(sid, 'corr-mem-1', expect.any(AbortSignal))
      expect(forget).not.toHaveBeenCalled()

      await fiber.dispose()
      expect(expressionSignalAborted).toBe(true)
      releaseExpressionStream?.()
    } finally {
      window.removeEventListener(PANIC_HIDE_PET_EVENT, onPetHide)
      await ctx.fiber.dispose()
    }
  })

  it('renders inline MemoryToolChip with one-click undo and suppresses undo on duplicates/drafts', async () => {
    const undo = vi.fn(async () => {})
    const sid = 'chip-root' as SessionId
    const { rerender } = render(<MemoryToolChip
      phase="result"
      toolName="avenlo_memory_remember"
      sessionId={sid}
      t={t}
      undoMemoryWrite={undo}
      block={{
        args: { text: (k: string) => (k === 'text' ? '喜欢喝乌龙茶' : undefined) },
        content: [{ type: 'text', text: JSON.stringify({ state: 'committed', id: 'mem-1', duplicate: false }) }],
      }}
    />)

    expect(screen.getByText('喜欢喝乌龙茶')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.memoryChipUndo })) })
    expect(undo).toHaveBeenCalledWith(sid, 'mem-1', expect.any(AbortSignal))
    await waitFor(() => { expect(screen.getByText(zh.memoryChipUndone)).toBeTruthy() })

    rerender(<MemoryToolChip
      phase="result"
      toolName="avenlo_memory_remember"
      sessionId={sid}
      t={t}
      undoMemoryWrite={undo}
      block={{
        args: { text: (k: string) => (k === 'text' ? '喜欢喝乌龙茶' : undefined) },
        content: [{ type: 'text', text: JSON.stringify({ state: 'committed', id: 'mem-1', duplicate: true }) }],
      }}
    />)
    expect(screen.queryByRole('button', { name: zh.memoryChipUndo })).toBeNull()
    expect(screen.getByText(zh.memoryChipDuplicate)).toBeTruthy()
  })

  it('extracts nested record.id from real MemoryWriteResult JSON for undo and suppresses undo on draft or duplicate payloads', async () => {
    const undo = vi.fn(async () => {})
    const sid = 'chip-real-root' as SessionId
    const { rerender } = render(<MemoryToolChip
      phase="result"
      toolName="avenlo_memory_remember"
      sessionId={sid}
      t={t}
      undoMemoryWrite={undo}
      block={{
        args: { text: (k: string) => (k === 'text' ? '我喜欢手冲咖啡' : undefined) },
        content: [{
          type: 'text',
          text: JSON.stringify({
            state: 'active',
            record: { id: 'mem-real-1', category: 'user_fact', text: '我喜欢手冲咖啡' },
          }),
        }],
      }}
    />)

    const undoBtn = screen.getByRole('button', { name: zh.memoryChipUndo })
    await act(async () => { fireEvent.click(undoBtn) })
    expect(undo).toHaveBeenCalledWith(sid, 'mem-real-1', expect.any(AbortSignal))
    await waitFor(() => { expect(screen.getByText(zh.memoryChipUndone)).toBeTruthy() })

    rerender(<MemoryToolChip
      phase="result"
      toolName="avenlo_memory_remember"
      sessionId={sid}
      t={t}
      undoMemoryWrite={undo}
      block={{
        args: { text: (k: string) => (k === 'text' ? '待确认草稿' : undefined) },
        content: [{
          type: 'text',
          text: JSON.stringify({ state: 'draft', draft: { id: 'draft-real-1' } }),
        }],
      }}
    />)
    expect(screen.queryByRole('button', { name: zh.memoryChipUndo })).toBeNull()
    expect(screen.getByText(zh.memoryChipDraft)).toBeTruthy()

    rerender(<MemoryToolChip
      phase="result"
      toolName="avenlo_memory_remember"
      sessionId={sid}
      t={t}
      undoMemoryWrite={undo}
      block={{
        args: { text: (k: string) => (k === 'text' ? '重复记忆' : undefined) },
        content: [{
          type: 'text',
          text: JSON.stringify({ state: 'active', record: { id: 'mem-dup-1' }, duplicate: true }),
        }],
      }}
    />)
    expect(screen.queryByRole('button', { name: zh.memoryChipUndo })).toBeNull()
    expect(screen.getByText(zh.memoryChipDuplicate)).toBeTruthy()
  })

  it('renders the current activity and late-night prompt inside CompanionLifestyle', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 13, 22, 15))
    const lifeData = lifestyleFixture()
    lifeData.life.settings.diaryEnabled = true
    lifeData.life.settings.dayplanEnabled = true
    lifeData.life.diary = []
    lifeData.life.tomorrow = null

    const ambient: CompanionAmbientNow = {
      simulated: true,
      activity: '睡前写小结',
      location: '书桌',
      start: '22:00',
      end: '23:00',
      resting: 'awake',
      duePromises: [],
      timeline: [
        { title: '专注看书', start: '20:00', end: '22:00', kind: 'routine', active: false },
        { title: '睡前写小结', start: '22:00', end: '23:00', kind: 'routine', active: true },
      ],
      summary: '在书桌准备睡前收尾',
    }
    const generate = vi.fn(async () => {})
    const sid = 'night-root' as SessionId
    render(<CompanionLifestyle
      active
      t={t}
      actionSessionId={sid}
      useResource={(() => ({ status: 'live', value: lifeData, failure: undefined })) as never}
      companionActions={{
        savePersona: vi.fn(),
        setGrowthEnabled: vi.fn(),
        addGrowth: vi.fn(),
        editGrowth: vi.fn(),
        removeGrowth: vi.fn(),
        generate,
        ambientOverview: vi.fn(async () => ambient),
      }}
    />)

    await waitFor(() => { expect(screen.getByText(t('lifeNowAt', { activity: '睡前写小结' }))).toBeTruthy() })
    expect(screen.queryByText(zh.lifeNowMarker)).toBeNull()
    const rhythmToggle = screen.getByRole('button', { name: new RegExp(zh.lifeNowRhythmShow) })
    expect(rhythmToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(rhythmToggle)
    expect(rhythmToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(zh.lifeNowMarker)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.lifeLateGenerateDiary })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
    expect(screen.getByRole('button', { name: zh.lifeLateGenerateDiary })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.lifeLateGenerateDiary })) })
    expect(generate).toHaveBeenCalledWith(sid, 'diary', '2026-11-13', expect.any(AbortSignal))
  })

  it('renders live CompanionPromises in the todo tab and marks done via applyLife', async () => {
    const view: CompanionLifestyleView = lifestyleFixture()
    view.life.promises = [{
      id: 'p-wave1a',
      text: '记得每天喝温水',
      dueAt: Date.parse('2026-11-23T09:00:00Z'),
      status: 'pending',
      source: 'user',
      conversation: 'conv-1',
      createdAt: 1,
      doneAt: 0,
      remindedAt: 0,
    }]
    const applyLife = vi.fn(async () => {})
    render(<CompanionPromises
      active
      t={t}
      useResource={(() => ({ status: 'live', value: view, failure: undefined })) as never}
      companionActions={{
        savePersona: vi.fn(),
        setGrowthEnabled: vi.fn(),
        addGrowth: vi.fn(),
        editGrowth: vi.fn(),
        removeGrowth: vi.fn(),
        applyLife,
      }}
    />)

    const region = screen.getByRole('region', { name: zh.companionPromisesHeading })
    expect(within(region).getByText(view.life.promises[0]!.text)).toBeTruthy()
    await act(async () => { fireEvent.click(within(region).getByRole('button', { name: zh.lifeMarkDone })) })
    expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-status', id: view.life.promises[0]!.id, status: 'done' }, expect.any(AbortSignal))
  })

  it('aborts in-flight rollback signal on re-toggle and syncs state across subscribers', async () => {
    let rollbackSignal: AbortSignal | undefined
    let resolveRollback: (() => void) | undefined
    let failOnce = true
    const setCompanionSilent = vi.fn((silent: boolean, signal: AbortSignal) => {
      if (silent) return Promise.resolve()
      rollbackSignal = signal
      return new Promise<void>((resolve) => { resolveRollback = resolve })
    })
    const controller = createPanicController({
      setCompanionSilent,
      stopAllVoice: async () => {},
      revokeAllObservation: async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('observation failed')
        }
      },
    })
    const seen: boolean[] = []
    const unsub = controller.subscribe(() => { seen.push(controller.getState().muted) })

    const togglePromise = controller.toggle(true)
    await vi.waitFor(() => { expect(rollbackSignal).toBeDefined() })
    expect(rollbackSignal?.aborted).toBe(false)

    // Re-trigger toggle(true) while rollback is still in flight -> aborts old rollback and keeps muted=true
    await controller.toggle(true)
    expect(rollbackSignal?.aborted).toBe(true)
    resolveRollback?.()
    await togglePromise
    await Promise.resolve()
    expect(controller.getState().muted).toBe(true)
    expect(seen.at(-1)).toBe(true)

    controller.syncMuted(false)
    expect(controller.getState().muted).toBe(false)
    unsub()
    controller.dispose()
  })

  it('P0-3C: propagates panic toggle success/failure via handlePanicToggleEvent without mutating event.detail', async () => {
    const setCompanionSilent = vi.fn(async (silent: boolean) => {
      if (!silent) throw new Error('unmute failed')
    })
    const controller = createPanicController({ initialMuted: true, setCompanionSilent })
    const event = new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false }, cancelable: true })
    handlePanicToggleEvent(event, controller)
    expect(event.detail).toEqual({ muted: false })
    expect(event.defaultPrevented).toBe(true)
    const result = Reflect.get(event, PANIC_TOGGLE_RESULT_SYMBOL) as Promise<boolean>
    await expect(result).resolves.toBe(false)
    expect(controller.getState().muted).toBe(true)

    setCompanionSilent.mockResolvedValueOnce(undefined)
    const retryEvent = new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false }, cancelable: true })
    handlePanicToggleEvent(retryEvent, controller)
    const retryResult = Reflect.get(retryEvent, PANIC_TOGGLE_RESULT_SYMBOL) as Promise<boolean>
    await expect(retryResult).resolves.toBe(true)
    expect(controller.getState().muted).toBe(false)
    controller.dispose()
  })

  it('P2-2: mountMemoryUi fails panic toggle cleanly without un-hiding pet when remote.avenloCompanion is unavailable', async () => {
    const ctx = new Context()
    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
    ]
    class FakeRemote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return async () => {} }
    }
    new FakeRemote()
    ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
    ctx.provide('remote:avenloMemory', {
      revertWrite: vi.fn(),
      forget: vi.fn(),
      review: vi.fn(),
      overview: vi.fn(),
      ownerOverview: vi.fn(),
      prepareOwner: vi.fn(),
      commitOwner: vi.fn(),
      cancelOwner: vi.fn(),
      requestReview: vi.fn(),
    })
    ctx.provide('locale', new LocaleRuntime(ctx))
    class FakeResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new FakeResources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      },
    } as never, () => null)

    const petEvents: boolean[] = []
    const onPetHide = (ev: Event) => {
      if (ev instanceof CustomEvent) petEvents.push(Boolean((ev.detail as { hidden?: boolean })?.hidden))
    }
    window.addEventListener(PANIC_HIDE_PET_EVENT, onPetHide)

    try {
      const fiber = ctx.plugin({ inject: [...mountInject], apply: c => mountMemoryUi(c, contributions) })
      await fiber

      const unmuteEvent = new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false }, cancelable: true })
      window.dispatchEvent(unmuteEvent)
      const unmuteResult = Reflect.get(unmuteEvent, PANIC_TOGGLE_RESULT_SYMBOL) as Promise<boolean>
      await expect(unmuteResult).resolves.toBe(false)
      expect(petEvents).toEqual([])

      const muteEvent = new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: true }, cancelable: true })
      window.dispatchEvent(muteEvent)
      const muteResult = Reflect.get(muteEvent, PANIC_TOGGLE_RESULT_SYMBOL) as Promise<boolean>
      await expect(muteResult).resolves.toBe(false)

      await fiber.dispose()
    } finally {
      window.removeEventListener(PANIC_HIDE_PET_EVENT, onPetHide)
      await ctx.fiber.dispose()
    }
  })
})
