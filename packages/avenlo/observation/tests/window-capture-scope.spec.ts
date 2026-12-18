import { expect, it, vi } from 'vitest'
import { createCachedWatchThumbSamplerAsync, createLocalObservationBackend, createScopedWin32ThumbnailSampler } from '../src/backend.ts'
import type { CuaWorkerClient } from '../src/backend-cua-worker.ts'

const signal = new AbortController().signal
const frame = (target: string, marker = 1) => ({
  target, luma64x36: new Uint8Array(64 * 36).fill(marker), pngBytes: Uint8Array.of(marker),
})

it('never calls desktop capture for windows, including when the screen cache contains a frame', async () => {
  const capture = vi.fn((all: boolean) => all ? frame('screen:all', 2) : frame('screen'))
  const sample = createScopedWin32ThumbnailSampler(capture)
  await sample({ target: 'screen', includeFrame: true })
  await sample({ target: 'screen:all', includeFrame: true })
  capture.mockClear()
  for (const target of ['pid:123', 'process:browser', 'title:Editor', 'Editor', 'monitor:2', 'screen:2']) {
    expect(await sample({ target, includeFrame: false })).toBeNull()
    expect(await sample({ target, includeFrame: true })).toBeNull()
  }
  expect(capture).not.toHaveBeenCalled()
})

it('keeps primary-screen and virtual-desktop caches isolated', async () => {
  const sample = createScopedWin32ThumbnailSampler(all => all ? frame('screen:all', 2) : frame('screen'))
  await sample({ target: 'SCREEN:ALL', includeFrame: true })
  expect((await sample({ includeFrame: true }))?.pngBytes).toEqual(Uint8Array.of(1))
  expect((await sample({ target: 'screen:all', includeFrame: true }))?.pngBytes).toEqual(Uint8Array.of(2))
})

it('shares one in-flight PNG encode per capture and preserves a fresher luma probe while encoding', async () => {
  let sequence = 0
  const sample = createCachedWatchThumbSamplerAsync(() => {
    const value = ++sequence
    return { target: 'screen', luma64x36: new Uint8Array(64 * 36).fill(value), bgra: new Uint8Array(64 * 36 * 4).fill(value) }
  }, { now: () => 10 })
  const first = sample({ includeFrame: true })
  const second = sample({ includeFrame: true })
  expect(sequence).toBe(1)
  await sample({ includeFrame: false })
  const [olderA, olderB] = await Promise.all([first, second])
  expect(olderA?.pngBytes?.length).toBeGreaterThan(0)
  expect(olderB?.pngBytes).toBe(olderA?.pngBytes)
  const newer = await sample({ includeFrame: true })
  expect(sequence).toBe(2)
  expect(newer?.luma64x36[0]).toBe(2)
  expect(newer?.pngBytes).not.toBe(olderA?.pngBytes)
})

it('rejects whole-screen frames returned by a delegate on a window request', async () => {
  const backend = createLocalObservationBackend({
    platform: 'win32',
    delegate: {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', screenshotPng: Uint8Array.of(1) }),
      sampleWatchThumbnail: async () => frame('screen'),
    },
  })
  expect(await backend.sampleWatchThumbnail!({ target: 'Editor', includeFrame: true }, signal)).toBeNull()
  expect(await backend.sampleWatchThumbnail!({ target: 'screen' }, signal)).not.toBeNull()
  await expect(backend.inspectScreen({ target: 'Editor', includeScreenshot: true }, signal)).rejects.toMatchObject({ code: 'INVALID_TARGET' })
})

it('requests only the selected window and drops a mismatched worker response before decoding', async () => {
  const getWindowState = vi.fn(async () => ({ pid: 55, windowId: '999', images: [], elements: [] }))
  const workerClient: unknown = {
    listWindows: async () => ({ windows: [{ pid: 55, windowId: '123', appName: 'Editor', title: 'Editor', exePath: '' }] }),
    getWindowState,
    zoom: async () => ({ pid: 67, windowId: '123' }),
  }
  const backend = createLocalObservationBackend({
    platform: 'win32',
    workerClient: workerClient as CuaWorkerClient,
  })
  const result = await backend.inspectScreen({ target: 'pid:55', includeUiTree: true, includeScreenshot: true }, signal)
  expect(getWindowState).toHaveBeenCalledWith(expect.objectContaining({ pid: 55, windowId: '123' }), signal)
  expect(result.screenshotPng).toBeUndefined()
  expect(result.uiTree?.elements).toHaveLength(0)
  expect(result.uiTree?.omittedReason).toContain('窗口身份')
  await expect(backend.zoomRegion!({ target: 'pid:55', x1: 1, x2: 8, y1: 1, y2: 8 }, signal))
    .rejects.toMatchObject({ code: 'INVALID_TARGET' })
})
