// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { fireEvent } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PracticeUiStatus } from '@deepseek-ai/dsh-avenlo-practice/types'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { PracticeCapsule } from '../src/client/PracticeCapsule.tsx'
import { zh } from '../src/client/locales.ts'

it('shows the authoritative notice and aborts the outgoing confirmation when the selected Session changes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const first = SessionId('practice-first'), second = SessionId('practice-second')
  const updatedAt = '2026-11-19T00:00:00.000Z'
  const signals = new Map<string, AbortSignal>()
  const watch = async function* (id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    signals.set(id, signal)
    if (id === first) yield { active: true, updatedAt, protectedGlobs: ['src/core/**'] }
    else yield { active: false, updatedAt: null, protectedGlobs: [] }
    if (!signal.aborted) await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }
  let releaseSignal: AbortSignal | undefined
  const clear = vi.fn((_id: string, _updatedAt: string, signal: AbortSignal) => {
    releaseSignal = signal
    return new Promise<PracticeUiStatus>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('cancelled')) }, { once: true })
    })
  })
  const subscribeReset = () => () => {}
  const useDirectoryFlow = <T,>(select: (occupied: boolean) => T): T => select(false)
  const renderSlot = () => null
  const protect = vi.fn(async (_id: string, globs: string[], _allow: string[] | undefined): Promise<PracticeUiStatus> => ({
    active: true, protectedGlobs: globs, updatedAt: '2026-11-19T00:00:01.000Z',
  }))
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  const render = (sessionId: typeof first) => {
    root.render(<PracticeCapsule {...{ sessionId, t, watch, protect, clear, subscribeReset, useDirectoryFlow, renderSlot }} />)
  }
  try {
    await act(async () => { render(first) })
    expect(host.textContent).toContain('实践保护中')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    const firstDetails = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      firstDetails.open = true
      fireEvent(firstDetails, new Event('toggle'))
    })
    const firstDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(firstDialog).not.toBeNull()
    expect(host.contains(firstDialog)).toBe(false)
    expect(firstDialog.getAttribute('aria-label')).toBe(zh.practiceActive)
    expect(firstDialog.textContent).toContain('src/core/**')
    const releaseBtn = firstDialog.querySelector<HTMLButtonElement>('button')
    expect(releaseBtn?.textContent).toBe(zh.practiceRelease)
    await act(async () => { releaseBtn?.click() })
    expect(clear).not.toHaveBeenCalled()
    expect(releaseBtn?.textContent).toBe(zh.practiceReleaseConfirm)
    await act(async () => { releaseBtn?.click() })
    expect(clear).toHaveBeenCalledWith(first, updatedAt, expect.any(AbortSignal))
    expect(firstDialog.querySelector('button')?.disabled).toBe(true)
    await act(async () => { render(second) })
    expect(releaseSignal?.aborted).toBe(true)
    expect(signals.get(first)?.aborted).toBe(true)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain(zh.practiceEnable)
    const secondDetails = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      secondDetails.open = true
      fireEvent(secondDetails, new Event('toggle'))
    })
    const secondDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(secondDialog).not.toBeNull()
    expect(host.contains(secondDialog)).toBe(false)
    expect(secondDialog.getAttribute('aria-label')).toBe(zh.practiceEnable)
    expect(secondDialog.textContent).not.toContain('src/core/**')
    expect(secondDialog.querySelector('textarea')).not.toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

it('uses the composed directory flow and immediately protects the picked path', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('practice-start')
  let active = false
  const updatedAt = '2026-11-19T00:00:02.000Z'
  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield active
      ? { active: true, protectedGlobs: ['src/core/**'], updatedAt }
      : { active: false, protectedGlobs: [], updatedAt: null }
    if (!signal.aborted) await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }
  const protect = vi.fn(async (_id: string, globs: string[], _allow: string[] | undefined): Promise<PracticeUiStatus> => {
    active = true
    return { active: true, protectedGlobs: globs, updatedAt }
  })
  const clear = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: false, protectedGlobs: [], updatedAt: null }))
  const selectedFolder = 'C:\\example, project\\src\\core'
  const useDirectoryFlow = <T,>(select: (occupied: boolean) => T): T => select(true)
  const renderSlot = (_slot: string, owner: unknown) => {
    const flow = owner as DirectoryFlowOwnerProps
    return flow.open ? <div role="dialog" aria-label="DSH folder picker">
      <button type="button" onClick={flow.onCancel}>Cancel picker</button>
      <button type="button" onClick={() => { flow.onPicked(selectedFolder) }}>Select directory</button>
    </div> : null
  }
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  try {
    await act(async () => {
      root.render(<PracticeCapsule
        {...{ sessionId, t, watch, protect, clear, useDirectoryFlow, renderSlot }}
        subscribeReset={() => () => {}}
      />)
    })
    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    const dialog = document.body.querySelector<HTMLElement>(`[role="dialog"][aria-label="${zh.practiceEnable}"]`)!
    expect(dialog).not.toBeNull()
    expect(host.contains(dialog)).toBe(false)
    const textarea = dialog.querySelector('textarea')!
    const input = dialog.querySelector('input')!
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'src/core/**\nalgorithm.ts' } })
      fireEvent.change(input, { target: { value: '**/*.spec.ts' } })
    })
    const pick = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === '选择文件夹')
    expect(pick).toBeDefined()
    await act(async () => { pick?.click() })
    expect(dialog.querySelector('[role="dialog"][aria-label="DSH folder picker"]')).not.toBeNull()
    const cancel = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Cancel picker')
    await act(async () => { cancel?.click() })
    expect(dialog.querySelector('[role="dialog"][aria-label="DSH folder picker"]')).toBeNull()
    expect(textarea.value).toBe('src/core/**\nalgorithm.ts')
    expect(protect).not.toHaveBeenCalled()
    await act(async () => { pick?.click() })
    const select = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Select directory')
    await act(async () => { select?.click() })
    expect(document.body.querySelector('[role="dialog"][aria-label="DSH folder picker"]')).toBeNull()
    expect(protect).toHaveBeenCalledWith(sessionId, [selectedFolder], [], expect.any(AbortSignal))
    expect(host.textContent).toContain(zh.practiceActive)
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

it('reconnects with exponential backoff when watch ends before receiving the first frame', async () => {
  vi.useFakeTimers()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('practice-reconnect')
  let attempts = 0
  const watch = vi.fn(async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    attempts += 1
    if (attempts === 1) {
      throw new Error('transient stream drop')
    }
    yield { active: true, protectedGlobs: ['src/core/**'], updatedAt: '2026-11-30T00:00:00.000Z' }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  })
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={vi.fn(async () => ({ active: true, protectedGlobs: [], updatedAt: null }))}
          clear={vi.fn(async () => ({ active: false, protectedGlobs: [], updatedAt: null }))}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })
    expect(watch).toHaveBeenCalledTimes(1)
    expect(host.textContent).toBe('')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(watch).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('实践保护中')
    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('src/core/**')
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    vi.useRealTimers()
  }
})

it('exposes trigger dialog ARIA attributes, supports non-IME Enter for inline allow-path submission, and styles offline/error notices', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('practice-a11y')
  const updatedAt = '2026-12-02T00:00:00.000Z'
  let closeStream: (() => void) | undefined
  const watch = vi.fn(async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield { active: true, protectedGlobs: ['src/**'], updatedAt }
    await new Promise<void>((resolve) => {
      closeStream = resolve
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  })
  const grantAllowPath = vi.fn(async (_id: string, glob: string): Promise<PracticeUiStatus> => ({
    active: true,
    protectedGlobs: ['src/**'],
    allowGlobs: [glob],
    updatedAt,
  }))
  const clear = vi.fn(async (): Promise<PracticeUiStatus> => {
    throw new Error('release rejected')
  })
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={vi.fn(async () => ({ active: true, protectedGlobs: ['src/**'], updatedAt }))}
          clear={clear}
          grantAllowPath={grantAllowPath}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })

    const summary = host.querySelector<HTMLElement>('summary')!
    expect(summary.getAttribute('aria-haspopup')).toBe('dialog')
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(summary.getAttribute('data-active')).toBe('true')

    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(summary.getAttribute('aria-controls')).toBe(dialog.id)

    const allowInput = dialog.querySelector<HTMLInputElement>('input')!
    await act(async () => {
      fireEvent.change(allowInput, { target: { value: 'tests/**' } })
    })
    await act(async () => {
      fireEvent.keyDown(allowInput, { key: 'Enter', isComposing: true })
      fireEvent.keyDown(allowInput, { key: 'Enter', keyCode: 229 })
    })
    expect(grantAllowPath).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.keyDown(allowInput, { key: 'Enter' })
    })
    expect(grantAllowPath).toHaveBeenCalledWith(sessionId, 'tests/**', updatedAt, expect.any(AbortSignal))

    const releaseBtn = dialog.querySelector<HTMLButtonElement>('button')!
    await act(async () => { releaseBtn.click() })
    expect(releaseBtn.textContent).toBe(zh.practiceReleaseConfirm)
    await act(async () => { releaseBtn.click() })
    const alertEl = dialog.querySelector<HTMLElement>('[role="alert"]')
    expect(alertEl?.textContent).toBe(zh.practiceReleaseUnconfirmed)
    expect(alertEl?.className).toBeTruthy()

    await act(async () => {
      closeStream?.()
      await Promise.resolve()
    })
    const statusEl = dialog.querySelector<HTMLElement>('[role="status"]')
    expect(statusEl?.textContent).toBe(zh.practiceStatusUnavailable)
    expect(statusEl?.className).toBeTruthy()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

it('uses friendly copy, accessible close/trigger labels, and auto-resets unconfirmed release state', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('practice-a11y-copy')
  const updatedAt = '2026-11-19T00:00:05.000Z'
  let active = false
  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield active
      ? { active: true, protectedGlobs: ['src/**'], updatedAt }
      : { active: false, protectedGlobs: [], updatedAt: null }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
  const clear = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: false, protectedGlobs: [], updatedAt: null }))
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  const render = () => {
    root.render(
      <PracticeCapsule
        sessionId={sessionId}
        t={t}
        watch={watch}
        protect={vi.fn(async () => ({ active: true, protectedGlobs: ['src/**'], updatedAt }))}
        clear={clear}
        subscribeReset={() => () => {}}
        useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
        renderSlot={() => null}
      />,
    )
  }
  try {
    await act(async () => { render() })
    const summary = host.querySelector<HTMLElement>('summary')!
    expect(summary.getAttribute('aria-label')).toBe(zh.practiceEnable)
    expect(summary.getAttribute('title')).toBe(zh.practiceTriggerTitleIdle)

    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    const idleDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(idleDialog.textContent).toContain('保护全部文件')
    expect(idleDialog.textContent).toContain('保护源码目录（src）')
    expect(idleDialog.textContent).toContain('路径匹配规则')
    expect(idleDialog.textContent).not.toContain('glob 通配符')
    expect(idleDialog.textContent).not.toContain('锁定工作区全部文件')
    const closeBtn = idleDialog.querySelector<HTMLButtonElement>(`button[aria-label="${zh.practiceClose}"]`)
    expect(closeBtn).not.toBeNull()
    expect(closeBtn?.getAttribute('title')).toBe(zh.practiceClose)
    expect(idleDialog.querySelector(`button[aria-label="${zh.practiceCancel}"]`)).toBeNull()

    // Switch to active session to verify active trigger title and 4s auto-revert on release confirm
    active = true
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={SessionId('practice-a11y-active')}
          t={t}
          watch={watch}
          protect={vi.fn(async () => ({ active: true, protectedGlobs: ['src/**'], updatedAt }))}
          clear={clear}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })
    const activeSummary = host.querySelector<HTMLElement>('summary')!
    expect(activeSummary.getAttribute('aria-label')).toBe(zh.practiceActive)
    expect(activeSummary.getAttribute('title')).toBe(zh.practiceTriggerTitleActive)

    const activeDetails = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      activeDetails.open = true
      fireEvent(activeDetails, new Event('toggle'))
    })
    const activeDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    const releaseBtn = activeDialog.querySelector<HTMLButtonElement>('button')!
    expect(releaseBtn.textContent).toBe('解除保护')
    await act(async () => { releaseBtn.click() })
    expect(releaseBtn.textContent).toBe('确认解除')
    expect(releaseBtn.getAttribute('data-confirming')).toBe('true')
    expect(clear).not.toHaveBeenCalled()

    await act(async () => { vi.advanceTimersByTime(4100) })
    expect(releaseBtn.textContent).toBe('解除保护')
    expect(releaseBtn.getAttribute('data-confirming')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    vi.useRealTimers()
  }
})
