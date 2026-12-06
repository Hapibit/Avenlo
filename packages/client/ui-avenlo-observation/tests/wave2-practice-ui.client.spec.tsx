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
