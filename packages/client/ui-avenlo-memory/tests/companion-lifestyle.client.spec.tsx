// @vitest-environment jsdom
import { useMemo, useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { BodyAction, BodyUpdate, LifeCommand } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ResourceRegistry } from '../../resources/src/client/resources.ts'
import { lifestyleResourceProvider } from '../src/client/resource.ts'
import { CompanionLifestyle } from '../src/client/CompanionLifestyle.tsx'
import type { MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import { lifestyleFixture, lifestyleStream } from './lifestyle-fixture.ts'

type Props = Pick<MemoryEntryProps, 'useResource' | 't' | 'companionActions'>

// Only the standard hook and Host callbacks are substituted; this is not a full Host test.
const translate = ((key: MemoryKey) => zh[key]) as Props['t']
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 10, 13, 12))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

function fixture() {
  const value = lifestyleFixture(), addresses: string[] = []
  value.life.diary = [{ id: 'synthetic-diary', date: '2026-11-12', text: '合成日记内容', moodLabel: '轻松', source: 'manual', createdAt: 1 }]
  const applyLife = vi.fn(async (_command: LifeCommand, _signal: AbortSignal) => {})
  const updateBody = vi.fn(async (_update: BodyUpdate, _signal: AbortSignal) => {})
  const actBody = vi.fn(async (_action: BodyAction, _day: string, _signal: AbortSignal) => {})
  const generate = vi.fn(async () => {})
  const useResource = ((address: string) => {
    addresses.push(address)
    const month = address.split('/')[4]!
    return { status: 'live', value: { ...value, body: { ...value.body, month } }, failure: undefined }
  }) as Props['useResource']
  return {
    props: { t: translate, useResource, companionActions: { applyLife, updateBody, actBody, generate } },
    addresses, applyLife, updateBody, actBody, generate,
  }
}

it('renders live body, diary and routine data from the same resource without generation', async () => {
  const f = fixture()
  const view = render(<CompanionLifestyle {...f.props} />)
  expect(f.addresses[0]).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')
  expect(screen.getByRole('tab', { name: '日记 · 复盘' }).getAttribute('aria-selected')).toBe('true')
  expect(screen.getByText('合成日记内容')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  const diaryGeneration = screen.queryByRole('button', { name: '现在写一篇' })
  if (diaryGeneration) expect(diaryGeneration).toHaveProperty('disabled', true)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  expect(screen.getByRole('meter', { name: zh.lifeHunger }).getAttribute('aria-valuenow')).toBe('65')
  expect(view.container.querySelector('details')).toBeNull()
  const metricsTrigger = screen.getByRole('button', { name: new RegExp(zh.lifeViewMetrics) })
  expect(metricsTrigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(metricsTrigger)
  expect(screen.getByRole('meter', { name: '多巴胺' }).getAttribute('aria-valuenow')).toBe('50')
  fireEvent.click(screen.getByRole('tab', { name: '作息' }))
  expect(screen.getByRole('textbox', { name: '当前作息说明' })).toHaveProperty('value', '合成作息')
  const scheduleGeneration = screen.queryByRole('button', { name: zh.lifeThink })
  if (scheduleGeneration) expect(scheduleGeneration).toHaveProperty('disabled', true)
  expect(f.generate).not.toHaveBeenCalled()
})

it('refreshes today, the default month and generation targets when the page regains focus after midnight', async () => {
  vi.setSystemTime(new Date('2026-11-30T23:59:00'))
  const f = fixture(), sessionId = 'calendar-root' as SessionId
  render(<CompanionLifestyle {...f.props} actionSessionId={sessionId} />)
  vi.setSystemTime(new Date('2026-12-01T00:01:00'))
  act(() => { window.dispatchEvent(new Event('focus')) })
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-12-01/2026-12/0')
  fireEvent.click(screen.getByRole('tab', { name: '日记 · 复盘' }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '现在写一篇' })) })
  expect(f.generate).toHaveBeenCalledWith(sessionId, 'diary', '2026-12-01', expect.any(AbortSignal))
})

it('keeps a deliberately browsed month while refreshing the current day across midnight', () => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  fireEvent.click(screen.getByRole('button', { name: '上一月' }))
  vi.setSystemTime(new Date('2026-11-14T00:01:00'))
  act(() => { window.dispatchEvent(new Event('focus')) })
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-14/2026-10/0')
})

it('generates quietly in the background without requiring a session or claiming queued chat prompts', async () => {
  const f = fixture(), sessionId = 'chosen-root' as SessionId
  render(<CompanionLifestyle {...f.props} actionSessionId={sessionId} />)
  fireEvent.click(screen.getByRole('tab', { name: '日记 · 复盘' }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '现在写一篇' })) })
  expect(f.generate).toHaveBeenCalledWith(sessionId, 'diary', '2026-11-13', expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain('已在后台静默构思并保存')
  expect(screen.queryByText('已保存')).toBeNull()
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')
})

it('disables generation without a selected root when only session-bound generate is present and hides when absent', () => {
  const f = fixture()
  const view = render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: '日记 · 复盘' }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
  expect(screen.queryByRole('button', { name: '现在写一篇' })).toBeNull()
  view.rerender(<CompanionLifestyle {...f.props} companionActions={{}} actionSessionId={'chosen-root' as SessionId} />)
  expect(screen.queryByRole('button', { name: '现在写一篇' })).toBeNull()
  expect(screen.getByRole('button', { name: '手动写日记' })).toHaveProperty('disabled', false)
})

it('shows loading and retries a failed resource with a new revision', async () => {
  const value = lifestyleFixture(), addresses: string[] = []
  let loading = true
  const useResource = ((address: string) => {
    addresses.push(address)
    if (loading) return { status: 'loading', value: undefined, failure: undefined }
    if (address.endsWith('/0')) return { status: 'failed', value: undefined, failure: new RemoteError('avenlo-companion/read-failed', 'synthetic transport failure', {}) }
    return { status: 'live', value, failure: undefined }
  }) as Props['useResource']
  const props = { t: translate, useResource, companionActions: {} }
  const view = render(<CompanionLifestyle {...props} />)
  expect(screen.getByRole('status').textContent).toContain('正在读取搭子状态')
  loading = false
  view.rerender(<CompanionLifestyle {...props} />)
  expect(screen.getByRole('alert').textContent).toContain('synthetic transport failure')
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }))
  expect(addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/1')
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  expect(screen.getByRole('meter', { name: zh.lifeHunger }).getAttribute('aria-valuenow')).toBe('65')
})

it('forwards body edits, body actions and life commands with the original abort signals', async () => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  fireEvent.change(screen.getByRole('spinbutton', { name: '周期天数' }), { target: { value: '30' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存身体设置' })) })
  expect(f.updateBody).toHaveBeenCalledWith({ cycleDays: 30 }, expect.any(AbortSignal))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '哄一哄' })) })
  expect(f.actBody).toHaveBeenCalledWith('comfort', '2026-11-13', expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('tab', { name: '日记 · 复盘' }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifePromiseAdd }))
  fireEvent.change(screen.getByRole('textbox', { name: '承诺内容' }), { target: { value: '合成承诺' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加承诺' })) })
  expect(f.applyLife).toHaveBeenCalledWith({ kind: 'promise', text: '合成承诺' }, expect.any(AbortSignal))
  expect(f.generate).not.toHaveBeenCalled()
})

it.each(['body', 'action', 'life'] as const)('reports failure rather than saving when the %s callback is absent', async (kind) => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} companionActions={{}} />)
  if (kind === 'body') {
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
    fireEvent.click(screen.getByText(zh.lifeCycleDetails))
    fireEvent.change(screen.getByRole('spinbutton', { name: '周期天数' }), { target: { value: '30' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存身体设置' })) })
    expect(screen.getByRole('spinbutton', { name: '周期天数' })).toHaveProperty('value', '30')
  } else if (kind === 'action') {
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '哄一哄' })) })
  } else {
    fireEvent.click(screen.getByRole('tab', { name: '日记 · 复盘' }))
    fireEvent.click(screen.getByRole('button', { name: zh.lifePromiseAdd }))
    fireEvent.change(screen.getByRole('textbox', { name: '承诺内容' }), { target: { value: '未保存的承诺' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加承诺' })) })
    expect(screen.getByRole('textbox', { name: '承诺内容' })).toHaveProperty('value', '未保存的承诺')
  }
  expect(screen.getByRole('alert').textContent).toContain('操作未完成')
  expect(screen.queryByText('已保存')).toBeNull()
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')
})

it('changes month via resource address while keeping the live stream stable across body actions', async () => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  fireEvent.click(screen.getByRole('button', { name: '上一月' }))
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-10/0')
  expect(screen.getByText('2026-10')).toBeTruthy()
  const meterBefore = screen.getByRole('meter', { name: zh.lifeHunger })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '平静一下' })) })
  expect(f.actBody).toHaveBeenCalledWith('calm', '2026-11-13', expect.any(AbortSignal))
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-10/0')
  expect(screen.getByRole('meter', { name: zh.lifeHunger })).toBe(meterBefore)
})

it('releases old resource streams on month change and unmount using a cancellable framework-hook fixture', async () => {
  const ctx = new Context(), registry = new ResourceRegistry(ctx)
  const opened: { day: string; month: string; signal: AbortSignal }[] = []
  registry.register(lifestyleResourceProvider({
    watchLifestyle(day, month, signal) {
      if (signal === undefined) throw new Error('test requires the resource cancellation signal')
      opened.push({ day, month, signal })
      const value = lifestyleFixture()
      return lifestyleStream((async function* () {
        yield { ...value, body: { ...value.body, month } }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      })())
    },
  }))
  const useResource = ((address: string) => {
    const binding = useMemo(() => {
      const source = registry.source(address)
      return { subscribe: source.subscribe.bind(source), getSnapshot: source.getSnapshot.bind(source) }
    }, [address])
    return useSyncExternalStore(binding.subscribe, binding.getSnapshot)
  }) as Props['useResource']
  const view = render(<CompanionLifestyle t={translate} useResource={useResource} companionActions={{}} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  await waitFor(() => { expect(screen.getByRole('meter', { name: zh.lifeHunger })).toBeTruthy() })
  expect(opened[0]).toMatchObject({ day: '2026-11-13', month: '2026-11' })
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  fireEvent.click(screen.getByRole('button', { name: '上一月' }))
  await waitFor(() => { expect(opened).toHaveLength(2) })
  expect(opened[0]!.signal.aborted).toBe(true)
  expect(opened[1]).toMatchObject({ day: '2026-11-13', month: '2026-10' })
  view.rerender(<CompanionLifestyle t={translate} useResource={useResource} companionActions={{}} active={false} />)
  expect(opened[1]!.signal.aborted).toBe(true)
  view.rerender(<CompanionLifestyle t={translate} useResource={useResource} companionActions={{}} />)
  await waitFor(() => { expect(opened).toHaveLength(3) })
  view.unmount()
  expect(opened[2]!.signal.aborted).toBe(true)
})

it('guards late-night prompt buttons with busy lock, displays completion/error feedback, and aborts on unmount', async () => {
  vi.setSystemTime(new Date(2026, 10, 13, 22, 30, 0))
  const value = lifestyleFixture()
  let resolveDiary: (() => void) | undefined
  let rejectPlan: ((err: Error) => void) | undefined
  const seenSignals: AbortSignal[] = []
  const generateSilently = vi.fn((kind: string, _date: string, reqSignal: AbortSignal) => {
    seenSignals.push(reqSignal)
    if (kind === 'diary') {
      return new Promise<void>((resolve) => { resolveDiary = resolve })
    }
    return new Promise<void>((_resolve, reject) => { rejectPlan = reject })
  })
  const ambientOverview = vi.fn(async () => ({
    simulated: true as const,
    activity: '夜间阅读',
    summary: '在灯下安静看书',
    start: '20:00',
    end: '24:00',
    location: '虚拟小屋',
    resting: 'awake' as const,
    duePromises: [],
    timeline: [],
    upcomingPromises: [],
  }))
  const useResource = (() => ({ status: 'live', value, failure: undefined })) as Props['useResource']

  const view = render(
    <CompanionLifestyle
      t={translate}
      useResource={useResource}
      companionActions={{ generateSilently, ambientOverview }}
    />,
  )

  // On the default 'life' tab, today's diary CTA lives in the journal card (no duplicate top-strip button).
  expect(screen.queryByRole('button', { name: zh.lifeLateGenerateDiary })).toBeNull()
  // Switch to 'body' tab where both late-night shortcuts surface without duplicating adjacent cards.
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  await waitFor(() => { expect(screen.getByRole('button', { name: zh.lifeLateGenerateDiary })).toBeTruthy() })
  const diaryBtn = screen.getByRole('button', { name: zh.lifeLateGenerateDiary })
  const planBtn = screen.getByRole('button', { name: zh.lifeLateGeneratePlan })

  fireEvent.click(diaryBtn)
  expect(diaryBtn).toHaveProperty('disabled', true)
  expect(planBtn).toHaveProperty('disabled', true)
  fireEvent.click(diaryBtn)
  fireEvent.click(planBtn)
  expect(generateSilently).toHaveBeenCalledTimes(1)

  await act(async () => { resolveDiary?.() })
  expect(screen.getByRole('status').textContent).toContain(zh.lifeQueued)
  expect(diaryBtn).toHaveProperty('disabled', false)

  fireEvent.click(planBtn)
  await act(async () => { rejectPlan?.(new Error('模拟失败')) })
  expect(screen.getByRole('alert').textContent).toContain('模拟失败')
  expect(planBtn).toHaveProperty('disabled', false)

  fireEvent.click(planBtn)
  expect(seenSignals.at(-1)?.aborted).toBe(false)
  view.unmount()
  expect(seenSignals.at(-1)?.aborted).toBe(true)
})

it('forwards CompanionBodyActionOutcome inline in CompanionLifestyle and degrades cleanly on void', async () => {
  const f = fixture()
  f.actBody
    .mockResolvedValueOnce({
      action: 'comfort',
      moodLabelBefore: '闷闷不乐',
      moodLabelAfter: '放晴了',
      deltas: [{ key: 'oxytocin', label: '催产素', delta: 10 }],
      intimacyDelta: 3,
      saturated: false,
      reactionLine: '轻轻靠过来，心情慢慢暖和起来。',
    } as never)
    .mockResolvedValueOnce(undefined)

  const view = render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.lifeComfort })) })
  const outcomeBar = view.container.querySelector('[data-body-feedback="comfort"]')
  expect(outcomeBar?.getAttribute('aria-live')).toBe('polite')
  expect(outcomeBar?.textContent).toContain('闷闷不乐 → 放晴了')
  expect(outcomeBar?.textContent).toContain('轻轻靠过来')
  expect(outcomeBar?.textContent).toContain('催产素 +10')

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.lifeCalm })) })
  const voidBar = view.container.querySelector('[data-body-feedback="void"]')
  expect(voidBar?.getAttribute('aria-live')).toBe('polite')
  expect(voidBar?.textContent).toContain(zh.lifeCalm)
  expect(voidBar?.textContent).toContain(zh.lifeSaved)
})

it('preserves free-form NumberField drafts during partial typing and enables half-hour step="any" schedule blocks', async () => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} />)

  // 1. BodyPane NumberField keeps empty / partial-digit input mid-typing without snapping back to 28/20
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  const cycleDaysInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.lifeCycleDays })
  expect(cycleDaysInput.value).toBe('28')
  fireEvent.focus(cycleDaysInput)
  fireEvent.change(cycleDaysInput, { target: { value: '' } })
  expect(cycleDaysInput.value).toBe('')
  fireEvent.change(cycleDaysInput, { target: { value: '2' } })
  expect(cycleDaysInput.value).toBe('2')
  fireEvent.change(cycleDaysInput, { target: { value: '25' } })
  expect(cycleDaysInput.value).toBe('25')
  fireEvent.blur(cycleDaysInput)
  expect(cycleDaysInput.value).toBe('25')

  // Partial out-of-range digit clamps cleanly only on blur
  fireEvent.focus(cycleDaysInput)
  fireEvent.change(cycleDaysInput, { target: { value: '2' } })
  expect(cycleDaysInput.value).toBe('2')
  fireEvent.blur(cycleDaysInput)
  expect(cycleDaysInput.value).toBe('20')

  // 2. SchedulePane start/end HH:MM text inputs commit 10:30 -> 13:30 as fractional hours 10.5 -> 13.5
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeAddScheduleBlock }))
  const startInput = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanStart} 1` })
  const endInput = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanEnd} 1` })

  fireEvent.change(startInput, { target: { value: '10:30' } })
  fireEvent.change(endInput, { target: { value: '13:30' } })
  fireEvent.change(screen.getByRole('textbox', { name: `${zh.lifePlanActivity} 1` }), { target: { value: '午间实验' } })

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: zh.lifeSaveSchedule }))
  })
  expect(f.applyLife).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: 'schedule',
      blocks: [{ start: 10.5, end: 13.5, text: '午间实验' }],
    }),
    expect.any(AbortSignal),
  )

  // 3. Adding consecutive blocks places each after existing blocks without overlap; creating an overlap triggers alert and blocks Save
  fireEvent.click(screen.getByRole('button', { name: zh.lifeAddScheduleBlock }))
  fireEvent.click(screen.getByRole('button', { name: zh.lifeAddScheduleBlock }))
  const nextStart1 = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanStart} 1` })
  const nextEnd1 = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanEnd} 1` })
  const start2 = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanStart} 2` })
  const end2 = screen.getByRole<HTMLInputElement>('textbox', { name: `${zh.lifePlanEnd} 2` })
  expect(start2.value >= nextEnd1.value).toBe(true)
  expect(end2.value > start2.value).toBe(true)
  expect(screen.queryByRole('alert')).toBeNull()

  fireEvent.change(start2, { target: { value: nextStart1.value } })
  fireEvent.change(end2, { target: { value: nextEnd1.value } })
  expect(screen.getByRole('alert').textContent).toContain(zh.lifeInvalidScheduleBlock)
  expect(screen.getByRole('button', { name: zh.lifeSaveSchedule })).toHaveProperty('disabled', true)
})

it('refreshes lifestyle stream on explicit refreshKey while keeping address stable across actBody and requestedTab token increments', async () => {
  const f = fixture()
  const view = render(
    <CompanionLifestyle
      {...f.props}
      refreshKey={0}
      requestedTab={{ tab: 'life', token: 1 }}
    />,
  )

  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')

  // Switch to body sub-tab, then bump explicit refreshKey without changing token -> refreshes stream, keeps body tab
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  expect(screen.getByRole('tab', { name: zh.lifeBodyNow }).getAttribute('aria-selected')).toBe('true')

  view.rerender(
    <CompanionLifestyle
      {...f.props}
      refreshKey={1}
      requestedTab={{ tab: 'life', token: 1 }}
    />,
  )
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/1')
  expect(screen.getByRole('tab', { name: zh.lifeBodyNow }).getAttribute('aria-selected')).toBe('true')

  // Body quick actions keep the watchLifestyle stream alive without address churn
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '平静一下' })) })
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/1')

  // Bumping requestedTab.token (without changing refreshKey) re-focuses the requested 'life' sub-tab without tearing down the stream
  view.rerender(
    <CompanionLifestyle
      {...f.props}
      refreshKey={1}
      requestedTab={{ tab: 'life', token: 2 }}
    />,
  )
  expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/1')
  expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')
})

it('triggers feed/drink/rest vitals care, keeps Meter DOM mounted across actBody, 60s wait, and month loading transitions', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 10, 13, 12, 0, 0))
  const value = lifestyleFixture()
  const addresses: string[] = []
  let monthLoading = false
  const actBody = vi.fn(async (_action: BodyAction, _day: string, _signal: AbortSignal) => {})
  const useResource = ((address: string) => {
    addresses.push(address)
    if (monthLoading) return { status: 'loading', value: undefined, failure: undefined }
    const month = address.split('/')[4] ?? '2026-11'
    return { status: 'live', value: { ...value, body: { ...value.body, month } }, failure: undefined }
  }) as Props['useResource']

  const view = render(
    <CompanionLifestyle
      t={translate}
      useResource={useResource}
      companionActions={{ actBody }}
    />,
  )
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
  const satietyMeter = screen.getByRole('meter', { name: zh.lifeHunger })

  for (const [label, action] of [
    [zh.lifeFeed, 'feed'],
    [zh.lifeDrink, 'drink'],
    [zh.lifeRest, 'rest'],
  ] as const) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })) })
    expect(actBody).toHaveBeenLastCalledWith(action, '2026-11-13', expect.any(AbortSignal))
    expect(screen.getByRole('meter', { name: zh.lifeHunger })).toBe(satietyMeter)
  }

  // No 60s fallback timer tears down the lifestyle stream or remounts meters
  await act(async () => { await vi.advanceTimersByTimeAsync(125_000) })
  expect(addresses.every(addr => addr === 'dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')).toBe(true)
  expect(screen.getByRole('meter', { name: zh.lifeHunger })).toBe(satietyMeter)

  // Stale-while-revalidate keeps meters mounted without blank flash during month switch loading
  fireEvent.click(screen.getByText(zh.lifeCycleDetails))
  monthLoading = true
  fireEvent.click(screen.getByRole('button', { name: '上一月' }))
  expect(addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-10/0')
  expect(screen.getByRole('meter', { name: zh.lifeHunger })).toBe(satietyMeter)
  view.unmount()
})

it('reports hasScheduler=false to LifePane and SchedulePane when configureAutoSchedule is undefined', () => {
  const f = fixture()
  render(<CompanionLifestyle {...f.props} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
  expect(screen.getByText(zh.lifeAutoScheduleHint)).toBeTruthy()
  expect(screen.queryByText(zh.lifeAutoScheduleDefaultOnHint)).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
  expect(screen.getAllByText(zh.lifeManualOnly)).toHaveLength(2)
  expect(screen.queryByText(zh.lifeAutoScheduleActiveBadge)).toBeNull()
})

it('flags all 3 overlapping schedule blocks in nested intervals and renders duplicate ambient timeline rows without key warnings', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const f = fixture()
    const nestedView = lifestyleFixture()
    nestedView.life.schedule = {
      ...nestedView.life.schedule,
      blocks: [
        { start: 9, end: 12, text: '上午大块工作' },
        { start: 9.5, end: 10, text: '站会' },
        { start: 10.5, end: 11, text: '代码评审' },
      ],
    }
    const useResource = ((address: string) => {
      const month = address.split('/')[4]!
      return { status: 'live', value: { ...nestedView, body: { ...nestedView.body, month } }, failure: undefined }
    }) as Props['useResource']
    const ambientOverview = vi.fn(async () => ({
      simulated: true as const,
      activity: '写代码',
      location: '书桌',
      start: '09:00',
      end: '12:00',
      resting: 'awake' as const,
      summary: '写代码 · 书桌',
      duePromises: [],
      timeline: [
        { title: '专注编码', start: '09:00', end: '10:00', kind: 'plan' as const, active: true },
        { title: '专注编码', start: '09:00', end: '10:00', kind: 'plan' as const, active: false },
      ],
    }))
    const view = render(
      <CompanionLifestyle
        {...f.props}
        useResource={useResource}
        companionActions={{ ...f.props.companionActions, ambientOverview }}
      />,
    )

    // 1. Expand duplicate ambient timeline rows -> zero React duplicate-key warnings
    await waitFor(() => {
      expect(screen.getByRole('button', { name: new RegExp(zh.lifeNowRhythmShow) })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.lifeNowRhythmShow) }))
    expect(screen.getAllByText('专注编码')).toHaveLength(2)
    const duplicateKeyWarnings = errorSpy.mock.calls.filter(args =>
      args.some(arg => typeof arg === 'string' && arg.includes('same key')),
    )
    expect(duplicateKeyWarnings).toHaveLength(0)

    // 2. Switch to SchedulePane -> ALL 3 nested overlapping rows must be flagged invalid
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
    const invalidRows = view.container.querySelectorAll('[data-invalid="true"]')
    expect(invalidRows).toHaveLength(3)
    expect(screen.getByRole('textbox', { name: `${zh.lifePlanStart} 1` }).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('textbox', { name: `${zh.lifePlanStart} 2` }).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('textbox', { name: `${zh.lifePlanStart} 3` }).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toContain(zh.lifeInvalidScheduleBlock)
    expect(screen.getByRole('button', { name: zh.lifeSaveSchedule })).toHaveProperty('disabled', true)

    // 3. Fix outer block to 08:00-09:00 so none overlap -> all 3 rows clear invalid state
    fireEvent.change(screen.getByRole('textbox', { name: `${zh.lifePlanStart} 1` }), { target: { value: '08:00' } })
    fireEvent.change(screen.getByRole('textbox', { name: `${zh.lifePlanEnd} 1` }), { target: { value: '09:00' } })
    expect(view.container.querySelectorAll('[data-invalid="true"]')).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: zh.lifeSaveSchedule })).toHaveProperty('disabled', false)
  } finally {
    errorSpy.mockRestore()
  }
})
