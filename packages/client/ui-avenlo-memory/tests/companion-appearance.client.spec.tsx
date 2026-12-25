// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { firstPetFrame, readCompanionClip } from '../src/client/companion-appearance.ts'
import { CompanionPortrait } from '../src/client/CompanionPortrait.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const current = {
  id: 'confirmed', version: '2', actions: [{ name: 'hello', role: 'action' }, { name: 'rest', role: 'idle' }],
}
function service(enabled: boolean, appearance: unknown) {
  const release = vi.fn()
  const watch = vi.fn(async function * () {
    try { yield { enabled, appearance, pendingAppearance: { ...current, id: 'pending' } } }
    finally { release() }
  })
  const asset = vi.fn(async () => ({ ok: true, value: { mime: 'video/webm', dataBase64: 'AQID' } }))
  return { watch, asset, release }
}

it('only reads the confirmed idle asset and releases the first-frame subscription', async () => {
  const pet = service(true, current)
  const { signal } = new AbortController()
  expect(await readCompanionClip(pet, signal)).toEqual({ dataBase64: 'AQID', padded: false })
  expect(pet.release).toHaveBeenCalledOnce()
  expect(pet.asset).toHaveBeenCalledExactlyOnceWith('confirmed', '2', 'rest', signal)
  expect(signal.aborted).toBe(false)
})

it('skips disabled pets, pending packs, malformed responses and cancelled reads', async () => {
  for (const pet of [service(false, current), service(true, null), service(true, { ...current, actions: [] })]) {
    expect(await readCompanionClip(pet, new AbortController().signal)).toBeUndefined()
    expect(pet.asset).not.toHaveBeenCalled()
  }
  const pet = service(true, current)
  const abort = new AbortController()
  abort.abort()
  expect(await firstPetFrame(pet, abort.signal)).toBeUndefined()
  expect(pet.watch).not.toHaveBeenCalled()
  pet.asset.mockResolvedValueOnce({ ok: true, value: { mime: 'text/html', dataBase64: 'AQID' } })
  expect(await readCompanionClip(pet, new AbortController().signal)).toBeUndefined()
})

it('keeps video muted and hidden until loaded, falls back on decode error and releases the URL', async () => {
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:portrait', revokeObjectURL })
  const view = render(<CompanionPortrait read={async () => ({ dataBase64: 'AQID', padded: true })} />)
  await waitFor(() => { expect(view.container.querySelector('video')).toBeTruthy() })
  const video = view.container.querySelector('video')!
  expect(video.muted).toBe(true)
  expect(video.dataset.ready).toBe('false')
  fireEvent.loadedData(video)
  expect(video.dataset.ready).toBe('true')
  fireEvent.error(video)
  expect(video.dataset.ready).toBe('false')
  view.unmount()
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:portrait')
})

it('ignores a frame delivered after leaving the overview', async () => {
  let finish!: () => void
  const read = vi.fn((_signal: AbortSignal) => new Promise<{ dataBase64: string; padded: boolean }>((resolve) => {
    finish = () => { resolve({ dataBase64: 'AQID', padded: false }) }
  }))
  const createObjectURL = vi.fn()
  vi.stubGlobal('URL', { createObjectURL })
  const view = render(<CompanionPortrait read={read} />)
  view.unmount()
  expect(read.mock.calls[0]![0].aborted).toBe(true)
  await act(async () => { finish(); await Promise.resolve() })
  expect(createObjectURL).not.toHaveBeenCalled()
})
