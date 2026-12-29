// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { responsiveHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ComponentProps } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelDirectoryState } from '../src/client/directory.ts'
import { ModelSelect as ModelSelectSlot } from '../src/client/ModelSelect.tsx'
import { zh } from '../src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

afterEach(cleanup)

function ModelSelect(props: Omit<ComponentProps<typeof ModelSelectSlot>, 'useProjection'>) {
  return <ModelSelectSlot {...props} useProjection={(_key: string, select?: (value: undefined) => unknown) => select?.(undefined)} />
}

const t: ComponentProps<typeof ModelSelect>['t'] = (key, params) => {
  const template = (zh as Record<string, string>)[key] ?? (commonZh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const renderFallback: ComponentProps<typeof ModelSelect>['renderSlot'] = (_name, _owner, options) => options?.fallback ?? null

const reasoning = {
  efforts: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ],
  defaultEffort: 'medium',
}

function makeState(overrides: Partial<ModelDirectoryState> = {}): ModelDirectoryState {
  return {
    current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    routable: true,
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek-V4-Flash',
          description: 'Fast everyday responses',
          badge: { text: '1214', tone: 'info' },
          reasoning,
        },
        {
          id: 'deepseek-v4-lite',
          name: 'DeepSeek-V4-Lite',
        },
      ],
    }],
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    ...overrides,
  }
}

function mockSliderRect(element: HTMLElement) {
  const spy = vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 32, width: 230, height: 32, toJSON: () => ({}),
  })
  onTestFinished(() => { spy.mockRestore() })
}

async function flushFrame() {
  if (typeof requestAnimationFrame === 'function') {
    await act(async () => { await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve() }) }) })
  } else {
    await act(async () => {})
  }
}

describe('ModelSelect two-layer card and effort slider', () => {
  it('renders a clean capsule trigger with model + effort, omitting raw catalog badges and resting chevron', () => {
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={createSnapshotStore(makeState())} load={vi.fn()}
      select={vi.fn()} t={t} />)
    const trigger = screen.getByRole('button', { name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 Medium' })
    expect(trigger.textContent).toBe('DeepSeek-V4-FlashMedium')
    expect(screen.queryByText('1214')).toBeNull()
    expect(trigger.querySelector('[data-icon="dsw-icon-chevron-down-outline-regular"]')).toBeNull()
  })

  it('opens the compact effort card first, drills into clean single-line grouped rows, and returns cleanly', () => {
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={createSnapshotStore(makeState())} load={vi.fn()}
      select={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const card = screen.getByRole('menu', { name: '模型与推理等级' })
    expect(screen.getByRole('slider', { name: '推理等级' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('slider', { name: '推理等级' }))
    expect(screen.queryByRole('menuitemradio')).toBeNull()

    const switchButton = screen.getByRole('menuitem', { name: /DeepSeek-V4-Flash.*DeepSeek/ })
    expect(switchButton.getAttribute('title')).toBe(zh['menu.switchModel'])
    // The effort-card model switch capsule omits raw numeric catalog badges (e.g. 1214).
    expect(switchButton.textContent).not.toContain('1214')
    expect(switchButton.querySelector('[data-tone]')).toBeNull()
    fireEvent.click(switchButton)

    const flash = screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash' })
    const lite = screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Lite' })
    // Single-line rows omit description text in DOM while preserving it in title tooltip.
    expect(screen.queryByText('Fast everyday responses')).toBeNull()
    expect(screen.queryByText('1214')).toBeNull()
    expect(flash.hasAttribute('aria-describedby')).toBe(false)
    expect(flash.getAttribute('title')).toBe('DeepSeek-V4-Flash — Fast everyday responses')
    expect(lite.getAttribute('title')).toBe('DeepSeek-V4-Lite')
    expect(card.querySelectorAll('img')).toHaveLength(0)
    expect(card.querySelectorAll('[data-tone]')).toHaveLength(0)
    const svgs = Array.from(card.querySelectorAll('svg'))
    expect(svgs.every(svg =>
      svg.getAttribute('data-icon') === 'dsw-icon-check-outline-regular'
      || svg.getAttribute('data-icon') === 'dsw-icon-chevron-left-outline-regular')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: zh['menu.backToEffort'] }))
    expect(screen.getByRole('slider', { name: '推理等级' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /DeepSeek-V4-Flash.*DeepSeek/ }))
  })

  it('attracts pointer travel magnetically near stops and commits on release', async () => {
    const directory = createSnapshotStore(makeState())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.update((draft) => { draft.current = selection })
      return { ok: true as const, value: undefined }
    })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={select} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider)

    expect(slider.getAttribute('aria-valuemin')).toBe('0')
    expect(slider.getAttribute('aria-valuemax')).toBe('3')
    expect(slider.getAttribute('aria-valuenow')).toBe('1')
    expect(slider.getAttribute('aria-valuetext')).toBe('Medium')

    fireEvent.pointerDown(slider, { clientX: 82, pointerId: 1 })
    expect(slider.className).toMatch(/effortSliderSnapping/)
    // Midpoint between SLIDER_PAD (15) and width-SLIDER_PAD (215) is 115 -> exact raw ratio 0.5000.
    fireEvent.pointerMove(slider, { clientX: 115, pointerId: 1 })
    await flushFrame()
    expect(slider.style.getPropertyValue('--r')).toBe('0.5000')
    expect(slider.className).not.toMatch(/effortSliderSnapping/)
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
    // Near a stop the magnetic detent pulls the fill slightly toward it.
    fireEvent.pointerMove(slider, { clientX: 165, pointerId: 1 })
    await flushFrame()
    expect(slider.style.getPropertyValue('--r')).toBe('0.7350')
    fireEvent.pointerMove(slider, { clientX: 215, pointerId: 1 })
    await flushFrame()
    expect(slider.style.getPropertyValue('--r')).toBe('1.0000')
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')
    expect(slider.hasAttribute('data-max-effort')).toBe(true)
    // Card stays open while dragging even when pointerdown hits outside.
    fireEvent.pointerDown(document.body)
    expect(screen.getByRole('slider', { name: '推理等级' })).toBeTruthy()
    fireEvent.pointerUp(slider, { clientX: 215, pointerId: 1 })
    expect(slider.className).toMatch(/effortSliderSnapping/)

    await waitFor(() => {
      expect(select).toHaveBeenCalledExactlyOnceWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
    })
    expect(screen.getByRole('slider', { name: '推理等级' }).getAttribute('aria-valuenow')).toBe('3')
    expect(screen.getByRole('button', { name: '选择模型，当前 DeepSeek-V4-Flash，推理等级 Max' })).toBeTruthy()
  })

  it('holds the optimistic target across release when pending clears before committed state catches up, and reverts on failure', async () => {
    const directory = createSnapshotStore(makeState())
    type SelectOutcome = { ok: true; value: undefined } | { ok: false; error: { code: string; message: string; details: unknown } }
    let resolveSelect!: (value: SelectOutcome) => void
    const select = vi.fn(() => new Promise<SelectOutcome>((resolve) => {
      resolveSelect = resolve
    }))
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={select as never} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider)

    // Drag to Max and release without updating directory.current yet.
    fireEvent.pointerDown(slider, { clientX: 82, pointerId: 1 })
    fireEvent.pointerMove(slider, { clientX: 215, pointerId: 1 })
    fireEvent.pointerUp(slider, { clientX: 215, pointerId: 1 })
    // Immediately after release (pending is still null, current is still Medium), thumb stays locked at Max.
    expect(slider.getAttribute('aria-valuenow')).toBe('3')
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')
    expect(slider.style.getPropertyValue('--r')).toBe('1.0000')

    // Even if ok resolves and pending clears before projection updates current, no snap-back occurs.
    await act(async () => { resolveSelect({ ok: true, value: undefined }) })
    expect(slider.getAttribute('aria-valuenow')).toBe('3')
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')

    // Once projection catches up, lock clears seamlessly at Max.
    act(() => { directory.update((draft) => { draft.current = { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' } }) })
    expect(slider.getAttribute('aria-valuenow')).toBe('3')

    // Now test failure revert: drag to Low and reject.
    fireEvent.pointerDown(slider, { clientX: 215, pointerId: 2 })
    fireEvent.pointerMove(slider, { clientX: 15, pointerId: 2 })
    fireEvent.pointerUp(slider, { clientX: 15, pointerId: 2 })
    expect(slider.getAttribute('aria-valuenow')).toBe('0')
    expect(slider.getAttribute('aria-valuetext')).toBe('Low')
    await act(async () => {
      resolveSelect({ ok: false, error: { code: 'session/failed', message: 'boom', details: undefined } })
    })
    expect(slider.getAttribute('aria-valuenow')).toBe('3')
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')
  })

  it('aborts a drag without writing back on pointercancel', () => {
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={createSnapshotStore(makeState())} load={vi.fn()}
      select={select} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider)

    fireEvent.pointerDown(slider, { clientX: 82, pointerId: 1 })
    fireEvent.pointerMove(slider, { clientX: 215, pointerId: 1 })
    fireEvent.pointerCancel(slider, { pointerId: 1 })
    expect(select).not.toHaveBeenCalled()
    expect(slider.getAttribute('aria-valuetext')).toBe('Medium')
  })

  it('steps effort via ArrowRight, ArrowLeft, Home, End, and closes on Enter', async () => {
    const directory = createSnapshotStore(makeState())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.update((draft) => { draft.current = selection })
      return { ok: true as const, value: undefined }
    })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={select} t={t} />)
    const trigger = screen.getByRole('button', { name: /^选择模型/ })
    fireEvent.click(trigger)
    const slider = screen.getByRole('slider', { name: '推理等级' })
    expect(document.activeElement).toBe(slider)

    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    await waitFor(() => { expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' }) })
    fireEvent.keyDown(slider, { key: 'End' })
    await waitFor(() => { expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' }) })
    expect(slider.hasAttribute('data-max-effort')).toBe(true)
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    await waitFor(() => { expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' }) })
    fireEvent.keyDown(slider, { key: 'Home' })
    await waitFor(() => { expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'low' }) })
    fireEvent.keyDown(slider, { key: 'Enter' })
    await waitFor(() => { expect(screen.queryByRole('slider')).toBeNull() })
    expect(document.activeElement).toBe(trigger)
  })

  it('selects a stop from its tick label and returns focus to the slider', async () => {
    const directory = createSnapshotStore(makeState())
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.update((draft) => { draft.current = selection })
      return { ok: true as const, value: undefined }
    })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={select} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    const tickLabels = document.querySelectorAll<HTMLButtonElement>('[aria-hidden="true"] button')
    expect([...tickLabels].map(button => button.textContent)).toEqual(['Low', 'Medium', 'High', 'Max'])
    tickLabels[3]!.focus()
    fireEvent.click(tickLabels[3]!)
    await waitFor(() => {
      expect(select).toHaveBeenCalledExactlyOnceWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
    })
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')
    expect(document.activeElement).toBe(slider)
  })

  it.each([
    ['missing reasoning metadata', undefined],
    ['empty efforts array', { efforts: [] }],
  ])('opens directly on the model switcher without a slider when %s', (_label, nextReasoning) => {
    const directory = createSnapshotStore(makeState({
      current: { provider: 'deepseek-official', model: 'plain-model' },
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'plain-model', name: 'Plain Model', ...nextReasoning === undefined ? {} : { reasoning: nextReasoning } }],
      }],
    }))
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    expect(screen.queryByRole('slider')).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: 'Plain Model' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh['menu.backToEffort'] })).toBeNull()
  })

  it('does not mark a single-stop slider as max effort', () => {
    const directory = createSnapshotStore(makeState({
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'single', name: 'Single', reasoning: { efforts: [{ id: 'std', name: 'Standard' }], defaultEffort: 'std' } }],
      }],
      current: { provider: 'deepseek-official', model: 'single' },
    }))
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    expect(slider.getAttribute('aria-valuemin')).toBe('0')
    expect(slider.getAttribute('aria-valuemax')).toBe('0')
    expect(slider.hasAttribute('data-max-effort')).toBe(false)
  })

  it('supports all 5 stops (Off / Low / High / Extra High / Max) with 1:1 tracking and Max burst only at index 4', async () => {
    const fiveStopReasoning = {
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra High' },
        { id: 'max', name: 'Max' },
      ],
      defaultEffort: 'high',
    }
    const directory = createSnapshotStore(makeState({
      groups: [{
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning: fiveStopReasoning }],
      }],
    }))
    const select = vi.fn(async (selection: ModelSelection) => {
      directory.update((draft) => { draft.current = selection })
      return { ok: true as const, value: undefined }
    })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={directory} load={vi.fn()} select={select} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: /^选择模型/ }))
    const slider = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider)

    expect(slider.getAttribute('aria-valuemin')).toBe('0')
    expect(slider.getAttribute('aria-valuemax')).toBe('4')
    expect(slider.getAttribute('aria-valuenow')).toBe('2')
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
    const tickLabels = document.querySelectorAll<HTMLButtonElement>('[aria-hidden="true"] button')
    expect([...tickLabels].map(button => button.textContent)).toEqual(['Off', 'Low', 'High', 'Extra High', 'Max'])
    expect(screen.queryByRole('button', { name: /^(Off|Low|High|Extra High|Max)$/ })).toBeNull()

    // Drag linearly through 0.75 (Extra High, clientX=165) to 1.00 (Max, clientX=215).
    fireEvent.pointerDown(slider, { clientX: 115, pointerId: 1 })
    fireEvent.pointerMove(slider, { clientX: 165, pointerId: 1 })
    await flushFrame()
    expect(slider.style.getPropertyValue('--r')).toBe('0.7500')
    expect(slider.getAttribute('aria-valuetext')).toBe('Extra High')
    expect(within(screen.getByRole('menu', { name: '模型与推理等级' })).getAllByText('Extra High').length).toBe(2)
    expect(slider.hasAttribute('data-max-effort')).toBe(false)
    fireEvent.pointerMove(slider, { clientX: 215, pointerId: 1 })
    await flushFrame()
    expect(slider.style.getPropertyValue('--r')).toBe('1.0000')
    expect(slider.getAttribute('aria-valuetext')).toBe('Max')
    expect(slider.hasAttribute('data-max-effort')).toBe(true)
    fireEvent.pointerUp(slider, { clientX: 215, pointerId: 1 })

    await waitFor(() => {
      expect(select).toHaveBeenLastCalledWith({
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        reasoningEffort: 'max',
      })
    })
  })

  it('never locks the card open on right-click, lostpointercapture, or window blur mid-drag', () => {
    const select = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    render(<ModelSelect {...responsiveHooks()} renderSlot={renderFallback} locked={false} available
      directory={createSnapshotStore(makeState())} load={vi.fn()}
      select={select} t={t} />)
    const trigger = screen.getByRole('button', { name: /^选择模型/ })
    fireEvent.click(trigger)
    const slider = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider)

    // Secondary mouse button must be ignored and leave outside click working.
    fireEvent.pointerDown(slider, { clientX: 82, pointerId: 1, pointerType: 'mouse', button: 2 })
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('slider')).toBeNull()

    // Reopen, start drag, lose pointer capture -> drag aborts and outside click closes card.
    fireEvent.click(trigger)
    const slider2 = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider2)
    fireEvent.pointerDown(slider2, { clientX: 82, pointerId: 2, pointerType: 'mouse', button: 0 })
    fireEvent.pointerMove(slider2, { clientX: 215, pointerId: 2 })
    fireEvent(slider2, new Event('lostpointercapture', { bubbles: true }))
    expect(select).not.toHaveBeenCalled()
    expect(slider2.getAttribute('aria-valuetext')).toBe('Medium')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('slider')).toBeNull()

    // Reopen, start drag, fire window blur -> drag aborts and outside click closes card.
    fireEvent.click(trigger)
    const slider3 = screen.getByRole('slider', { name: '推理等级' })
    mockSliderRect(slider3)
    fireEvent.pointerDown(slider3, { clientX: 82, pointerId: 3, pointerType: 'mouse', button: 0 })
    fireEvent.pointerMove(slider3, { clientX: 215, pointerId: 3 })
    fireEvent(window, new Event('blur'))
    expect(select).not.toHaveBeenCalled()
    expect(slider3.getAttribute('aria-valuetext')).toBe('Medium')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('slider')).toBeNull()
  })

  it('restores the Avenlo capsule slider geometry, glass card, and Max burst styling', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/client/ModelSelect.module.css'), 'utf8')
    expect(css).toMatch(/\.effortSlider\s*\{[^}]*height:\s*30px;/)
    expect(css).toMatch(/\.effortTrack\s*\{[^}]*top:\s*2px;[^}]*bottom:\s*2px;/)
    expect(css).toMatch(/\.effortThumb\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/)
    expect(css).toMatch(/\.effortThumb\s*\{[^}]*translate3d\(calc\(\(100cqw - 30px\) \* var\(--r\)\), 0, 0\)/)
    expect(css).toMatch(/\.menuSlider\s*\{[^}]*width:\s*min\(268px, calc\(100vw - 24px\)\);[^}]*padding:\s*12px 16px 14px;/)
    expect(css).toMatch(/\.menuSlider::before,\s*\.menuModels::before,\s*\.menuDetail::before/)
    expect(css).toMatch(/\.effortTickLabels\s*\{[^}]*height:\s*18px;[^}]*margin-top:\s*6px;/)
    expect(css).toMatch(/\.effortFillMax::after\s*\{[^}]*var\(--dsw-alias-effort-sweep\) 50%/)
    expect(css).toMatch(
      /\.teamIcon\s*\{[^}]*display:\s*var\(--dsh-composer-model-text-display,\s*inline-flex\);[^}]*align-items:\s*center;/,
    )
  })
})
