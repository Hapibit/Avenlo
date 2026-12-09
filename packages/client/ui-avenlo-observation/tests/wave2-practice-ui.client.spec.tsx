// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { fireEvent } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PracticeUiStatus } from '@deepseek-ai/dsh-avenlo-practice/types'
import { PracticeCapsule } from '../src/client/PracticeCapsule.tsx'
import { zh } from '../src/client/locales.ts'

it('prefers clearDirect when provided, renders truncated/allow status, and submits grantAllowPath inline', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('w2-ui-session')
  const updatedAt = '2026-11-22T01:00:00.000Z'
  const nextUpdatedAt = '2026-11-22T01:00:05.000Z'

  const currentState: { value: PracticeUiStatus } = {
    value: {
      active: true,
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**'],
      truncatedProtectedCount: 4,
      updatedAt,
    },
  }

  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield currentState.value
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }

  const protect = vi.fn(async (): Promise<PracticeUiStatus> => currentState.value)
  const clear = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: false, protectedGlobs: [], updatedAt: null }))
  const clearDirect = vi.fn(async (): Promise<PracticeUiStatus> => {
    currentState.value = { active: false, protectedGlobs: [], updatedAt: null }
    return currentState.value
  })
  const grantAllowPath = vi.fn(async (
    _id: string,
    pathOrGlob: string,
    _expectedUpdatedAt: string,
    _signal: AbortSignal,
  ): Promise<PracticeUiStatus> => {
    currentState.value = {
      active: true,
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**', pathOrGlob],
      truncatedProtectedCount: 4,
      updatedAt: nextUpdatedAt,
    }
    return currentState.value
  })

  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string, params?: Record<string, unknown>) => {
    const raw = messages.get(key) ?? key
    const count = params?.count
    return typeof count === 'string' || typeof count === 'number' ? raw.replace('{count}', String(count)) : raw
  }

  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={protect}
          clear={clear}
          clearDirect={clearDirect}
          grantAllowPath={grantAllowPath}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })

    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(host.contains(dialog)).toBe(false)
    expect(dialog.textContent).toContain('tests/**')
    expect(dialog.textContent).toContain('另有 4 条受保护规则')

    const allowInput = dialog.querySelector('input')
    expect(allowInput).not.toBeNull()
    await act(async () => {
      if (allowInput !== null) fireEvent.change(allowInput, { target: { value: 'src/core/types.ts' } })
    })

    const allowButton = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find(btn => btn.textContent === zh.practiceAllowPathButton)
    expect(allowButton).toBeDefined()
    await act(async () => { allowButton?.click() })

    expect(grantAllowPath).toHaveBeenCalledWith(sessionId, 'src/core/types.ts', updatedAt, expect.any(AbortSignal))
    expect(dialog.textContent).toContain('src/core/types.ts')
    expect(dialog.textContent).not.toContain(zh.practiceStatusUnavailable)

    const releaseButton = dialog.querySelector<HTMLButtonElement>('button')
    expect(releaseButton?.textContent).toBe(zh.practiceRelease)
    await act(async () => { releaseButton?.click() })
    expect(clearDirect).not.toHaveBeenCalled()
    expect(releaseButton?.textContent).toBe(zh.practiceReleaseConfirm)
    await act(async () => { releaseButton?.click() })
    expect(clearDirect).toHaveBeenCalledWith(sessionId, nextUpdatedAt, expect.any(AbortSignal))
    expect(clear).not.toHaveBeenCalled()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

it('cross-disables conflicting mutations during release and clears stale CAS alerts once refreshed', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('w2-race-session')
  let revision = '2026-11-22T01:10:00.000Z'
  const current = (): PracticeUiStatus => ({
    active: true,
    protectedGlobs: ['src/core/**'],
    updatedAt: revision,
  })
  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield current()
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
  let rejectRelease!: (err: Error) => void
  const clearDirect = vi.fn(() => new Promise<PracticeUiStatus>((_resolve, reject) => { rejectRelease = reject }))
  const grantAllowPath = vi.fn(async () => current())
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string) => messages.get(key) ?? key
  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={async () => current()}
          clear={clearDirect}
          clearDirect={clearDirect}
          grantAllowPath={grantAllowPath}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })
    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    const input = dialog.querySelector('input')!
    await act(async () => { fireEvent.change(input, { target: { value: 'practice/helper.ts' } }) })
    const releaseBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === zh.practiceRelease)!
    const allowBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === zh.practiceAllowPathButton)!

    await act(async () => { releaseBtn.click() })
    expect(releaseBtn.textContent).toBe(zh.practiceReleaseConfirm)
    expect(allowBtn.disabled).toBe(false)
    await act(async () => { releaseBtn.click() })
    expect(allowBtn.disabled).toBe(true)
    revision = '2026-11-22T01:10:05.000Z'
    await act(async () => { rejectRelease(new Error('cas mismatch')) })
    await act(async () => { await Promise.resolve() })
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

it('displays pending human slots, live AI turn-lease countdown, and one-click early revoke', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'))
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('w2-slots-lease-session')
  const updatedAt = '2026-12-08T12:00:00.000Z'
  const currentState: { value: PracticeUiStatus } = {
    value: {
      active: true,
      protectedGlobs: ['src/core/**'],
      turnLease: { active: true, expiresAt: Date.now() + 120_000 },
      updatedAt,
    },
  }
  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield currentState.value
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
  const listProtectedSlots = vi.fn(async () => ([
    {
      filePath: 'src/core/algo.ts',
      hasMarkers: true,
      humanSlotIds: ['todo-human-1', 'dp-transition'],
      aiSlotIds: [],
      malformed: [],
    },
  ]))
  const revokeTurnLease = vi.fn(async (): Promise<PracticeUiStatus> => {
    currentState.value = {
      active: true,
      protectedGlobs: ['src/core/**'],
      updatedAt,
    }
    return currentState.value
  })
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string, params?: Record<string, unknown>) => {
    let text = messages.get(key) ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }

  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={async () => currentState.value}
          clear={async () => ({ active: false, protectedGlobs: [], updatedAt: null })}
          listProtectedSlots={listProtectedSlots}
          revokeTurnLease={revokeTurnLease}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })

    // Collapsed pill shows live lease badge immediately
    expect(host.querySelector('[data-avenlo-practice-lease-badge]')?.textContent).toContain('02:00')

    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(listProtectedSlots).toHaveBeenCalledWith(sessionId, expect.any(AbortSignal))

    // Pending human slots section shows friendly heading, file path, and count
    const slotsBox = dialog.querySelector<HTMLElement>('[data-avenlo-practice-slots]')
    expect(slotsBox).not.toBeNull()
    expect(slotsBox?.textContent).toContain('待你亲手完成的代码空位')
    expect(slotsBox?.querySelector('[data-avenlo-practice-slots-count="2"]')).not.toBeNull()
    const fileRow = slotsBox?.querySelector('[data-avenlo-practice-slot-file="src/core/algo.ts"]')
    expect(fileRow?.textContent).toContain('src/core/algo.ts')
    expect(fileRow?.textContent).toContain('2 处空位')

    // Refresh button triggers a fresh scan
    const refreshBtn = slotsBox?.querySelector<HTMLButtonElement>('[data-avenlo-practice-slots-refresh]')
    expect(refreshBtn).not.toBeNull()
    await act(async () => { refreshBtn?.click() })
    expect(listProtectedSlots).toHaveBeenCalledTimes(2)

    // Turn lease countdown ticks down live
    expect(dialog.querySelector('[data-avenlo-practice-lease-countdown]')?.textContent).toContain('02:00')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(dialog.querySelector('[data-avenlo-practice-lease-countdown]')?.textContent).toContain('01:55')

    // Early revoke clears the lease banner and collapsed badge immediately
    const revokeBtn = dialog.querySelector<HTMLButtonElement>('[data-avenlo-practice-revoke-lease]')
    expect(revokeBtn?.textContent).toBe(zh.practiceTurnLeaseRevoke)
    await act(async () => { revokeBtn?.click() })
    expect(revokeTurnLease).toHaveBeenCalledWith(sessionId, expect.any(AbortSignal))
    expect(dialog.querySelector('[data-avenlo-practice-lease]')).toBeNull()
    expect(host.querySelector('[data-avenlo-practice-lease-badge]')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
    vi.useRealTimers()
  }
})

it('falls back to inspectSlots for concrete protected file paths when listProtectedSlots is unavailable', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessionId = SessionId('w2-slots-fallback')
  const state: PracticeUiStatus = {
    active: true,
    protectedGlobs: ['src/core/lab.ts', 'src/other/**'],
    updatedAt: '2026-12-08T12:10:00.000Z',
  }
  const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
    yield state
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
  const inspectSlots = vi.fn(async (_id: string, filePath: string) => ({
    filePath,
    hasMarkers: true,
    humanSlotIds: ['todo-human-1'],
    aiSlotIds: [],
    malformed: [],
  }))
  const messages = new Map<string, string>(Object.entries(zh))
  const t = (key: string, params?: Record<string, unknown>) => {
    let text = messages.get(key) ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }

  try {
    await act(async () => {
      root.render(
        <PracticeCapsule
          sessionId={sessionId}
          t={t}
          watch={watch}
          protect={async () => state}
          clear={async () => ({ active: false, protectedGlobs: [], updatedAt: null })}
          inspectSlots={inspectSlots}
          subscribeReset={() => () => {}}
          useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
          renderSlot={() => null}
        />,
      )
    })

    const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')!
    await act(async () => {
      details.open = true
      fireEvent(details, new Event('toggle'))
    })

    expect(inspectSlots).toHaveBeenCalledTimes(1)
    expect(inspectSlots).toHaveBeenCalledWith(sessionId, 'src/core/lab.ts', expect.any(AbortSignal))
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.querySelector('[data-avenlo-practice-slot-file="src/core/lab.ts"]')?.textContent).toContain('1 处空位')
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})
