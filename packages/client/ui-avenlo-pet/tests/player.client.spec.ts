import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  createPetPlayer,
  type PetPlayerAppearance,
  type PetPlayerCommand,
  type PetPlayerReceipt,
  type PetVideoTarget,
} from '../src/client/player.ts'

let createObjectURL: MockInstance<typeof URL.createObjectURL>
let revokeObjectURL: MockInstance<typeof URL.revokeObjectURL>

class Video extends EventTarget implements PetVideoTarget {
  src = ''
  loop = false
  muted = false
  autoplay = false
  playsInline = false
  paused = true
  classes = new Set<string>()
  classList = { add: (name: string) => { this.classes.add(name) }, remove: (name: string) => { this.classes.delete(name) } }
  resolvePlay: (() => void) | undefined
  rejectPlay: ((reason: Error) => void) | undefined
  frames = new Map<number, VideoFrameRequestCallback>()
  nextFrame = 0
  load = vi.fn()
  pause = vi.fn(() => { this.paused = true })
  play = vi.fn(() => new Promise<void>((resolve, reject) => {
    this.resolvePlay = () => { this.paused = false; resolve() }
    this.rejectPlay = reject
  }))
  removeAttribute(name: string) { if (name === 'src') this.src = '' }
  requestVideoFrameCallback = (callback: VideoFrameRequestCallback) => {
    const id = ++this.nextFrame
    this.frames.set(id, callback)
    return id
  }
  cancelVideoFrameCallback = vi.fn((id: number) => { this.frames.delete(id) })
  emit(name: string) { this.dispatchEvent(new Event(name)) }
  frame() {
    const callbacks = [...this.frames.values()]
    this.frames.clear()
    for (const callback of callbacks) callback(0, {
      presentationTime: 0,
      expectedDisplayTime: 0,
      width: 1,
      height: 1,
      mediaTime: 0,
      presentedFrames: 1,
      processingDuration: 0,
    })
  }
}

const appearance = (version = 'v1', appearanceRevision = 1): PetPlayerAppearance => ({ id: 'dragon', version, appearanceRevision, actions: [
  { name: 'idle', role: 'idle', blob: new Blob(['synthetic idle'], { type: 'video/webm' }) },
  { name: 'wave', role: 'action', blob: new Blob(['synthetic wave'], { type: 'video/webm' }) },
] })
const command = (commandId = 'c1', appearanceVersion = 'v1', appearanceRevision = 1): PetPlayerCommand => ({
  commandId,
  appearanceId: 'dragon',
  appearanceVersion,
  appearanceRevision,
  rendererGeneration: 1,
  name: 'wave',
})
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

function setup(onReceipt?: (receipt: PetPlayerReceipt) => void) {
  const front = new Video()
  const back = new Video()
  const receipts: PetPlayerReceipt[] = []
  const player = createPetPlayer({ front, back, rendererGeneration: 1, onReceipt: (receipt) => {
    receipts.push(receipt)
    onReceipt?.(receipt)
  }, loadTimeoutMs: 100 })
  return { front, back, receipts, player }
}

async function ready(video: Video) {
  video.emit('loadeddata')
  video.resolvePlay?.()
  await flush()
  video.frame()
  await flush()
}

async function initialized(onReceipt?: (receipt: PetPlayerReceipt) => void) {
  const setupResult = setup(onReceipt)
  const pending = setupResult.player.setAppearance(appearance())
  await ready(setupResult.back)
  await pending
  return setupResult
}

describe('Blob-backed double video pet player', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    let nextUrl = 0
    createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:pet-${++nextUrl}`)
    revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('does not report idle preparation as a user action', async () => {
    const { player, back, receipts } = await initialized()
    expect(back.loop).toBe(true)
    expect(back.classes.has('is-front')).toBe(true)
    expect(receipts).toEqual([])
    player.dispose()
  })

  it('keeps the ended action frame until the recovered idle presents its first frame', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command())
    await ready(front)
    const actionUrl = front.src
    front.emit('ended')
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'ended'])
    expect(front.classes.has('is-front')).toBe(true)
    expect(front.src).toBe(actionUrl)
    expect(revokeObjectURL).not.toHaveBeenCalledWith(actionUrl)
    expect(back.src).not.toBe('')
    await ready(back)
    expect(back.classes.has('is-front')).toBe(true)
    expect(front.classes.has('is-front')).toBe(false)
    expect(revokeObjectURL).toHaveBeenCalledWith(actionUrl)
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'ended'])
    player.dispose()
  })

  it('keeps a stopped local frame while its replacement loads and fails', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command('old'), { local: true, loop: true })
    await ready(front)
    const oldUrl = front.src
    expect(player.play(command('new'), { local: true })).toEqual({ accepted: true })
    expect(front.paused).toBe(true)
    expect(front.classes.has('is-front')).toBe(true)
    expect(front.src).toBe(oldUrl)
    expect(receipts.filter(receipt => receipt.commandId === 'old').map(receipt => receipt.status)).toEqual(['playing', 'cancelled'])
    back.emit('error')
    expect(receipts.filter(receipt => receipt.commandId === 'new').map(receipt => receipt.status)).toEqual(['failed'])
    expect(front.classes.has('is-front')).toBe(true)
    expect(front.src).toBe(oldUrl)
    player.dispose()
    expect(revokeObjectURL).toHaveBeenCalledWith(oldUrl)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops a cancelled action but retains its frame until idle is ready', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command())
    await ready(front)
    const actionUrl = front.src
    player.cancel('c1')
    expect(front.paused).toBe(true)
    expect(front.classes.has('is-front')).toBe(true)
    expect(front.src).toBe(actionUrl)
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'cancelled'])
    await ready(back)
    expect(front.src).toBe('')
    expect(revokeObjectURL).toHaveBeenCalledWith(actionUrl)
    expect(back.classes.has('is-front')).toBe(true)
    player.dispose()
  })

  it('recovers a committed idle after a decode error without inventing a command receipt', async () => {
    const { player, front, back, receipts } = await initialized()
    back.emit('error')
    expect(back.classes.has('is-front')).toBe(false)
    expect(front.src).not.toBe('')
    await ready(front)
    expect(front.classes.has('is-front')).toBe(true)
    expect(receipts).toEqual([])
    player.dispose()
  })

  it('restores a visible idle after a replacement local action fails asynchronously', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command('old'), { local: true, loop: true })
    await ready(front)
    expect(player.play(command('new'), { local: true, loop: true })).toEqual({ accepted: true })
    back.emit('error')
    expect(receipts.filter(r => r.commandId === 'old').map(r => r.status)).toEqual(['playing', 'cancelled'])
    expect(receipts.filter(r => r.commandId === 'new').map(r => r.status)).toEqual(['failed'])
    expect(front.src).not.toBe('')
    await ready(front)
    expect(front.classes.has('is-front')).toBe(true)
    player.dispose()
  })

  it('backs off idle recovery exponentially (1s -> 3s -> 10s -> 30s) past 5 stalls without permanently giving up', async () => {
    const { player, front, back, receipts } = await initialized()
    // Initial appearance commit (1), immediate retry on started idle failure (2)
    back.emit('error')
    expect(front.src).not.toBe('')
    expect(createObjectURL).toHaveBeenCalledTimes(2)

    // Subsequent failures enter bounded backoff: 1s -> 3s -> 10s -> 30s -> 30s -> 30s (never permanent cutoff)
    const steps: readonly [Video, number][] = [
      [front, 1_000],
      [back, 3_000],
      [front, 10_000],
      [back, 30_000],
      [front, 30_000],
      [back, 30_000],
    ]
    let expectedUrls = 2
    for (const [failing, delayMs] of steps) {
      failing.emit('error')
      expect(createObjectURL).toHaveBeenCalledTimes(expectedUrls)
      vi.advanceTimersByTime(delayMs - 1)
      expect(createObjectURL).toHaveBeenCalledTimes(expectedUrls)
      vi.advanceTimersByTime(1)
      expectedUrls += 1
      expect(createObjectURL).toHaveBeenCalledTimes(expectedUrls)
    }

    expect(receipts).toEqual([])
    player.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(revokeObjectURL).toHaveBeenCalledTimes(expectedUrls)
  })

  it('emits onDiagnostic once per failure streak and resets backoff immediately when document becomes visible', async () => {
    let visibility: DocumentVisibilityState = 'hidden'
    const fakeDocument = new EventTarget()
    Object.defineProperty(fakeDocument, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: fakeDocument,
    })
    try {
      const front = new Video()
      const back = new Video()
      const diagnostics: unknown[] = []
      const receipts: PetPlayerReceipt[] = []
      const player = createPetPlayer({ front, back, rendererGeneration: 1, loadTimeoutMs: 100,
        onReceipt: receipt => receipts.push(receipt), onDiagnostic: diagnostic => diagnostics.push(diagnostic) })
      const pending = player.setAppearance(appearance())
      await ready(back)
      await pending

      // Immediate retry (2) -> failure enters 1s backoff & emits diagnostic once
      back.emit('error')
      front.emit('error')
      expect(diagnostics).toEqual([{ stage: 'idle-recovery', reason: 'decode-error' }])
      expect(createObjectURL).toHaveBeenCalledTimes(2)

      // Advance 1s -> attempt 3 fails -> enters 3s backoff without repeating diagnostic
      vi.advanceTimersByTime(1_000)
      back.emit('error')
      expect(diagnostics).toEqual([{ stage: 'idle-recovery', reason: 'decode-error' }])
      expect(createObjectURL).toHaveBeenCalledTimes(3)

      // Returning visible cancels the 3s wait, resets backoff counter, and retries immediately
      visibility = 'visible'
      fakeDocument.dispatchEvent(new Event('visibilitychange'))
      expect(createObjectURL).toHaveBeenCalledTimes(4)
      expect(receipts).toEqual([])

      // If that visibility retry (on `back`, since `current` is undefined) also fails, backoff starts cleanly from 1s again (not 10s)
      back.emit('error')
      vi.advanceTimersByTime(1_000)
      expect(createObjectURL).toHaveBeenCalledTimes(5)

      player.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      if (previousDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', previousDocument)
    }
  })

  it('waits for loadeddata, play fulfillment and a presented frame before playing', async () => {
    const { player, front, receipts } = await initialized()
    expect(player.play(command())).toEqual({ accepted: true })
    expect(front.play).not.toHaveBeenCalled()
    front.emit('loadeddata')
    expect(receipts).toEqual([])
    front.resolvePlay?.()
    await flush()
    expect(receipts).toEqual([])
    front.frame()
    await flush()
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing'])
    front.emit('ended')
    front.emit('ended')
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'ended'])
    player.dispose()
  })

  it('rejects another same-name pending command as busy and never reports it playing', async () => {
    const { player, front, receipts } = await initialized()
    expect(player.play(command())).toEqual({ accepted: true })
    expect(player.play(command('c2'))).toEqual({ accepted: false, reason: 'busy' })
    expect(receipts).toEqual([])
    await ready(front)
    expect(receipts.map(receipt => receipt.commandId)).toEqual(['c1'])
    player.dispose()
  })

  it('ignores late loadeddata and play fulfillment after a timeout', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command())
    front.emit('loadeddata')
    vi.advanceTimersByTime(101)
    expect(receipts.map(receipt => receipt.status)).toEqual(['failed'])
    front.resolvePlay?.()
    front.emit('loadeddata')
    await flush()
    front.frame()
    expect(front.src).toBe('')
    expect(back.classes.has('is-front')).toBe(true)
    expect(receipts.map(receipt => receipt.status)).toEqual(['failed'])
    player.dispose()
  })

  it('stops and clears the video before reporting cancelled, even while loading', async () => {
    const { player, front, receipts } = await initialized()
    player.play(command())
    player.cancel('c1')
    expect(front.pause).toHaveBeenCalled()
    expect(front.src).toBe('')
    expect(front.load).toHaveBeenCalled()
    expect(receipts.map(receipt => receipt.status)).toEqual(['cancelled'])
    front.emit('loadeddata')
    front.emit('ended')
    expect(receipts).toHaveLength(1)
    player.dispose()
  })

  it('reports failed if pausing cannot be confirmed', async () => {
    const { player, front, receipts } = await initialized()
    player.play(command())
    await ready(front)
    front.pause.mockImplementation(() => { throw new Error('synthetic pause failure') })
    player.cancel('c1')
    expect(receipts.at(-1)).toMatchObject({ status: 'failed', reason: 'stop-unconfirmed' })
    expect(receipts.filter(receipt => receipt.status === 'cancelled')).toHaveLength(0)
    front.pause.mockImplementation(() => { front.paused = true })
    player.dispose()
  })

  it('reports one failure when play rejects and ignores later end events', async () => {
    const { player, front, receipts } = await initialized()
    player.play(command())
    front.emit('loadeddata')
    front.rejectPlay?.(new Error('synthetic autoplay rejection'))
    await flush()
    front.emit('ended')
    expect(receipts.map(receipt => receipt.status)).toEqual(['failed'])
    expect(receipts[0]?.reason).toBe('play-rejected')
    player.dispose()
  })

  it('keeps the previous usable appearance when replacement preparation fails', async () => {
    const { player, front, back, receipts } = await initialized()
    const replacing = player.setAppearance(appearance('v2', 2))
    const rejection = expect(replacing).rejects.toThrow(/decode/u)
    front.emit('error')
    await rejection
    expect(back.classes.has('is-front')).toBe(true)
    expect(back.paused).toBe(false)
    expect(player.play(command())).toEqual({ accepted: true })
    expect(receipts).toEqual([])
    player.dispose()
  })

  it('cancels the old action only after replacement is ready and rejects stale commands', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command())
    await ready(front)
    const replacing = player.setAppearance(appearance('v2', 2))
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing'])
    await ready(back)
    await replacing
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'cancelled'])
    front.emit('ended')
    expect(receipts).toHaveLength(2)
    expect(player.play(command('old'))).toEqual({ accepted: false, reason: 'stale-appearance' })
    expect(player.play({ ...command('wrong', 'v2', 2), rendererGeneration: 2 })).toEqual({ accepted: false, reason: 'stale-renderer' })
    player.dispose()
  })

  it('cleans pending callbacks and all owned Blob URLs on disposal', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command())
    front.emit('loadeddata')
    front.resolvePlay?.()
    await flush()
    const lateFrames = [...front.frames.values()]
    player.dispose()
    for (const callback of lateFrames) callback(0,
      { presentationTime: 0,
        expectedDisplayTime: 0,
        width: 1,
        height: 1,
        mediaTime: 0,
        presentedFrames: 1,
        processingDuration: 0 })
    front.emit('ended')
    back.emit('loadeddata')
    await flush()
    expect(receipts.map(receipt => receipt.status)).toEqual(['cancelled'])
    expect(front.src).toBe('')
    expect(back.src).toBe('')
    const created = createObjectURL.mock.results.map((result) => {
      if (result.type !== 'return') throw new Error('URL creation spy did not return')
      return result.value
    })
    const revoked = revokeObjectURL.mock.calls.map(([url]) => url)
    expect(revoked.sort()).toEqual(created.sort())
    expect(vi.getTimerCount()).toBe(0)
    expect(player.play(command('late'))).toEqual({ accepted: false, reason: 'disposed' })
  })

  it('rejects invalid packs and unknown actions without creating arbitrary URL sources', async () => {
    const { player } = await initialized()
    const invalid = { ...appearance(), actions: [{ name: 'idle', role: 'idle' as const, blob: new Blob(['x'], { type: 'text/html' }) }] }
    await expect(player.setAppearance(invalid)).rejects.toThrow(/media/u)
    expect(player.play({ ...command(), name: 'https://example.test/evil.webm' })).toEqual({ accepted: false, reason: 'unknown-action' })
    player.dispose()
  })

  it('rejects old commands after selecting the same package again with a new revision', async () => {
    const { player, front, back } = await initialized()
    const second = player.setAppearance(appearance('v2', 2))
    await ready(front)
    await second
    const third = player.setAppearance(appearance('v1', 3))
    await ready(back)
    await third
    expect(player.play(command('old'))).toEqual({ accepted: false, reason: 'stale-appearance' })
    expect(player.play(command('new', 'v1', 3))).toEqual({ accepted: true })
    player.dispose()
  })

  it('uses play fulfillment as the fallback when frame callback API is unavailable', async () => {
    const { player, front, receipts } = await initialized()
    Object.defineProperty(front, 'requestVideoFrameCallback', { value: undefined })
    player.play(command())
    front.emit('loadeddata')
    expect(receipts).toEqual([])
    front.resolvePlay?.()
    await flush()
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing'])
    player.dispose()
  })

  it('does not replay the same command identity after its terminal receipt', async () => {
    const { player, front, receipts } = await initialized()
    player.play(command())
    await ready(front)
    front.emit('ended')
    expect(player.play(command())).toEqual({ accepted: false, reason: 'duplicate-command' })
    expect(receipts.map(receipt => receipt.status)).toEqual(['playing', 'ended'])
    player.dispose()
  })

  it('rejects a synchronous asset load failure without issuing a receipt', async () => {
    const { player, front, back, receipts } = await initialized()
    front.load.mockImplementationOnce(() => { throw new Error('synthetic load failure') })

    expect(player.play(command())).toEqual({ accepted: false, reason: 'asset-load' })
    expect(receipts).toEqual([])
    expect(player.play(command())).toEqual({ accepted: false, reason: 'duplicate-command' })
    expect(front.src).toBe('')
    expect(back.classes.has('is-front')).toBe(true)
    expect(back.paused).toBe(false)
    player.dispose()
  })

  it.each(['createObjectURL', 'load'] as const)(
    'restores idle after a Host action fails synchronously in %s while replacing pending idle',
    async (failure) => {
      const { player, front, back, receipts } = await initialized()
      expect(player.play(command('local'), { local: true, loop: true })).toEqual({ accepted: true })
      await ready(front)
      player.cancel('local')
      expect(back.src).not.toBe('')
      expect(back.loop).toBe(true)
      if (failure === 'createObjectURL') {
        createObjectURL.mockImplementationOnce(() => { throw new Error('synthetic URL failure') })
      } else {
        back.load.mockImplementation(() => {
          if (back.src && !back.loop) throw new Error('synthetic action load failure')
        })
      }

      expect(player.play(command('host'))).toEqual({ accepted: false, reason: 'asset-load' })
      expect(receipts.filter(receipt => receipt.commandId === 'host')).toEqual([])
      expect(back.src).not.toBe('')
      expect(back.loop).toBe(true)
      await ready(back)
      expect(back.classes.has('is-front')).toBe(true)
      expect(back.paused).toBe(false)
      expect(receipts.filter(receipt => receipt.commandId === 'local').map(receipt => receipt.status)).toEqual(['playing', 'cancelled'])
      player.dispose()
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('does not replace a reentrant action while recovering from a synchronous Host load failure', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command('local'), { local: true, loop: true })
    await ready(front)
    player.cancel('local')
    let reenter = false
    let nestedResult: ReturnType<typeof player.play> | undefined
    back.load.mockImplementation(() => {
      if (back.src && !back.loop) { reenter = true; throw new Error('synthetic action load failure') }
    })
    back.pause.mockImplementation(() => {
      back.paused = true
      if (reenter) {
        reenter = false
        nestedResult = player.play(command('nested'), { local: true, loop: true })
      }
    })

    expect(player.play(command('host'))).toEqual({ accepted: false, reason: 'asset-load' })
    expect(nestedResult).toEqual({ accepted: true })
    await ready(back)
    expect(receipts.filter(receipt => receipt.commandId === 'nested').map(receipt => receipt.status)).toEqual(['playing'])
    expect(back.classes.has('is-front')).toBe(true)
    player.dispose()
  })

  it('attempts to restore idle only once when idle loading also fails synchronously', async () => {
    const { player, front, back, receipts } = await initialized()
    player.play(command('local'), { local: true, loop: true })
    await ready(front)
    player.cancel('local')
    let attempts = 0
    back.load.mockImplementation(() => {
      if (back.src) { attempts++; throw new Error('synthetic media load failure') }
    })

    expect(player.play(command('host'))).toEqual({ accepted: false, reason: 'asset-load' })
    expect(attempts).toBe(2)
    expect(receipts.filter(receipt => receipt.commandId === 'host')).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    player.dispose()
  })

  it('preserves the previous appearance when replacement load throws synchronously', async () => {
    const { player, front, back, receipts } = await initialized()
    front.load.mockImplementationOnce(() => { throw new Error('synthetic load failure') })

    await expect(player.setAppearance(appearance('v2', 2))).rejects.toThrow('asset-load')
    expect(back.classes.has('is-front')).toBe(true)
    expect(back.paused).toBe(false)
    expect(player.play(command())).toEqual({ accepted: true })
    expect(receipts).toEqual([])
    player.dispose()
  })

  it.each(['pending', 'current'] as const)(
    'does not overwrite a reentrant local action when replacing a %s local action',
    async (stage) => {
      let onReceipt = (_receipt: PetPlayerReceipt) => {}
      const { player, front, back, receipts } = await initialized((receipt) =>{  onReceipt(receipt) })
      expect(player.play(command('old'), { local: true, loop: true })).toEqual({ accepted: true })
      if (stage === 'current') await ready(front)
      let nestedResult: ReturnType<typeof player.play> | undefined
      onReceipt = (receipt) => {
        if (receipt.commandId === 'old' && receipt.status === 'cancelled') {
          nestedResult = player.play(command('nested'), { local: true, loop: true })
        }
      }

      const outerResult = player.play(command('outer'), { local: true, loop: true })
      expect(nestedResult).toEqual({ accepted: true })
      expect(outerResult).toEqual({ accepted: false, reason: 'busy' })
      await ready(stage === 'pending' ? front : back)
      expect(receipts.filter(receipt => receipt.commandId === 'old' && receipt.status === 'cancelled')).toHaveLength(1)
      expect(receipts.filter(receipt => receipt.commandId === 'nested').map(receipt => receipt.status)).toEqual(['playing'])
      expect(receipts.filter(receipt => receipt.commandId === 'outer')).toEqual([])
      player.dispose()
      expect(receipts.filter(receipt => receipt.commandId === 'nested').map(receipt => receipt.status)).toEqual(['playing', 'cancelled'])
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('does not let a superseded run timeout clear the currently playing video', async () => {
    let onReceipt = (_receipt: PetPlayerReceipt) => {}
    const { player, front, receipts } = await initialized((receipt) =>{  onReceipt(receipt) })
    player.play(command('old'), { local: true, loop: true })
    onReceipt = (receipt) => {
      if (receipt.commandId === 'old' && receipt.status === 'cancelled') {
        player.play(command('nested'), { local: true, loop: true })
      }
    }
    player.play(command('outer'), { local: true, loop: true })
    await ready(front)
    const playingSource = front.src
    expect(playingSource).not.toBe('')

    vi.advanceTimersByTime(101)
    expect(front.src).toBe(playingSource)
    expect(front.paused).toBe(false)
    expect(front.classes.has('is-front')).toBe(true)
    expect(receipts.filter(receipt => receipt.commandId === 'nested' && receipt.status === 'failed')).toEqual([])
    player.dispose()
  })

  it('does not execute an identity twice when cancellation reenters with that identity', async () => {
    let onReceipt = (_receipt: PetPlayerReceipt) => {}
    const { player, front, receipts } = await initialized((receipt) =>{  onReceipt(receipt) })
    player.play(command('old'), { local: true, loop: true })
    let nestedResult: ReturnType<typeof player.play> | undefined
    onReceipt = (receipt) => {
      if (receipt.commandId === 'old' && receipt.status === 'cancelled') {
        nestedResult = player.play(command('shared'), { local: true, loop: true })
      }
    }

    const outerResult = player.play(command('shared'), { local: true, loop: true })
    expect(nestedResult).toEqual({ accepted: true })
    expect(outerResult).toEqual({ accepted: false, reason: 'duplicate-command' })
    await ready(front)
    expect(receipts.filter(receipt => receipt.commandId === 'shared').map(receipt => receipt.status)).toEqual(['playing'])
    player.dispose()
  })

  it('does not start an action after disposal inside a cancellation receipt', async () => {
    let onReceipt = (_receipt: PetPlayerReceipt) => {}
    const { player, front, receipts } = await initialized((receipt) =>{  onReceipt(receipt) })
    player.play(command('old'), { local: true, loop: true })
    onReceipt = (receipt) => { if (receipt.commandId === 'old' && receipt.status === 'cancelled') player.dispose() }

    expect(player.play(command('outer'), { local: true, loop: true })).toEqual({ accepted: false, reason: 'disposed' })
    expect(front.src).toBe('')
    expect(receipts.filter(receipt => receipt.commandId === 'outer')).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    player.dispose()
  })

  it('does not overwrite a reentrant action while replacing an appearance', async () => {
    let onReceipt = (_receipt: PetPlayerReceipt) => {}
    const { player, front, receipts } = await initialized((receipt) =>{  onReceipt(receipt) })
    player.play(command('old'), { local: true, loop: true })
    onReceipt = (receipt) => {
      if (receipt.commandId === 'old' && receipt.status === 'cancelled') {
        player.play(command('nested'), { local: true, loop: true })
      }
    }

    let failure: unknown
    const replacing = player.setAppearance(appearance('v2', 2))
    void replacing.catch((error: unknown) => { failure = error })
    await flush()
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('busy')
    await ready(front)
    expect(receipts.filter(receipt => receipt.commandId === 'nested').map(receipt => receipt.status)).toEqual(['playing'])
    player.dispose()
  })

  it('ignores a cancelled run’s late loadeddata and play fulfillment after the video is reused', async () => {
    const { player, front, receipts } = await initialized()
    const listeners = vi.spyOn(front, 'addEventListener')
    player.play(command('old'))
    const lateLoaded = listeners.mock.calls.find(([name]) => name === 'loadeddata')?.[1]
    if (typeof lateLoaded !== 'function') throw new Error('missing loadeddata listener')
    front.emit('loadeddata')
    const latePlay = front.resolvePlay
    player.cancel('old')
    expect(player.play(command('new'))).toEqual({ accepted: true })
    const newSource = front.src
    lateLoaded.call(front, new Event('loadeddata'))
    expect(front.play).toHaveBeenCalledTimes(1)
    front.emit('loadeddata')
    const newPlay = front.resolvePlay
    const pauseCount = front.pause.mock.calls.length

    latePlay?.()
    await flush()
    expect(front.pause).toHaveBeenCalledTimes(pauseCount)
    expect(front.src).toBe(newSource)
    expect(receipts.filter(receipt => receipt.commandId === 'new')).toEqual([])
    newPlay?.()
    await flush()
    front.frame()
    await flush()
    expect(receipts.filter(receipt => receipt.commandId === 'old').map(receipt => receipt.status)).toEqual(['cancelled'])
    expect(receipts.filter(receipt => receipt.commandId === 'new').map(receipt => receipt.status)).toEqual(['playing'])
    player.dispose()
  })

  it('backs off repeated mid-stream decode-error on started idle and resets streak after 5s healthy playback, non-idle command, or appearance commit', async () => {
    const front = new Video()
    const back = new Video()
    const diagnostics: unknown[] = []
    const receipts: PetPlayerReceipt[] = []
    const player = createPetPlayer({
      front, back, rendererGeneration: 1, loadTimeoutMs: 100,
      onReceipt: receipt => receipts.push(receipt),
      onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    })
    const pending = player.setAppearance(appearance())
    await ready(back)
    await pending

    // Play an action and settle to committed internal idle (`back`)
    expect(player.play(command('c1'))).toEqual({ accepted: true })
    await ready(front)
    front.emit('ended')
    await ready(back)

    const urlsBeforeFirstError = createObjectURL.mock.calls.length
    // 1st mid-stream decode-error on started idle -> immediate recovery on `front`
    back.emit('error')
    expect(createObjectURL).toHaveBeenCalledTimes(urlsBeforeFirstError + 1)
    expect(front.src).not.toBe('')
    expect(diagnostics).toEqual([])
    await ready(front)
    expect(front.classes.has('is-front')).toBe(true)

    // 2nd mid-stream decode-error before 5s stability -> emits diagnostic once & schedules 1s backoff
    front.emit('error')
    expect(createObjectURL).toHaveBeenCalledTimes(urlsBeforeFirstError + 1)
    expect(diagnostics).toEqual([{ stage: 'idle-recovery', reason: 'decode-error' }])
    vi.advanceTimersByTime(1_000)
    expect(createObjectURL).toHaveBeenCalledTimes(urlsBeforeFirstError + 2)
    await ready(back)
    expect(back.classes.has('is-front')).toBe(true)

    // Sustaining healthy playback for 5s resets backoff streak so a later error gets an immediate recovery again
    vi.advanceTimersByTime(5_000)
    const urlsAfterStable = createObjectURL.mock.calls.length
    back.emit('error')
    expect(createObjectURL).toHaveBeenCalledTimes(urlsAfterStable + 1)
    await ready(front)
    expect(diagnostics).toHaveLength(1)

    // Committing a non-idle command also resets the recovery streak
    expect(player.play(command('c2'))).toEqual({ accepted: true })
    await ready(back)
    back.emit('ended')
    await ready(front)

    const urlsAfterActionReset = createObjectURL.mock.calls.length
    front.emit('error')
    expect(createObjectURL).toHaveBeenCalledTimes(urlsAfterActionReset + 1)
    await ready(back)
    expect(diagnostics).toHaveLength(1)

    // Committing a new appearance also resets the recovery streak
    const secondAppearance = player.setAppearance(appearance('v2', 2))
    await ready(front)
    await secondAppearance
    const urlsAfterAppearanceReset = createObjectURL.mock.calls.length
    front.emit('error')
    expect(createObjectURL).toHaveBeenCalledTimes(urlsAfterAppearanceReset + 1)
    await ready(back)
    expect(diagnostics).toHaveLength(1)
    expect(receipts.filter(r => r.status === 'failed')).toEqual([])
    player.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('replaces a running local action with another local action and reports the old one cancelled', async () => {
  const f = await initialized()
  const firstTarget = f.front.classes.has('is-front') ? f.back : f.front
  expect(f.player.play({ ...command('local-1'), name: 'wave' }, { local: true, loop: true })).toEqual({ accepted: true })
  await ready(firstTarget)
  const secondTarget = firstTarget === f.front ? f.back : f.front
  expect(f.player.play({ ...command('local-2'), name: 'wave' }, { local: true, loop: true })).toEqual({ accepted: true })
  await ready(secondTarget)
  expect(f.receipts.some(receipt => receipt.commandId === 'local-1' && receipt.status === 'cancelled')).toBe(true)
  expect(f.receipts.some(receipt => receipt.commandId === 'local-2' && receipt.status === 'playing')).toBe(true)
})

it('recovers a committed post-action internal idle once on decode-error instead of leaving both videos invisible', async () => {
  vi.useFakeTimers()
  try {
    const front = new Video()
    const back = new Video()
    const diagnostics: unknown[] = []
    const receipts: PetPlayerReceipt[] = []
    const player = createPetPlayer({
      front, back, rendererGeneration: 1, loadTimeoutMs: 100,
      onReceipt: receipt => receipts.push(receipt),
      onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    })
    const pending = player.setAppearance(appearance())
    await ready(back)
    await pending

    // Play a Host action, let it end, and commit the recovered internal idle (kind: 'idle', started: true) on `back`
    expect(player.play(command('c1'))).toEqual({ accepted: true })
    await ready(front)
    front.emit('ended')
    await ready(back)
    expect(back.classes.has('is-front')).toBe(true)
    expect(front.classes.has('is-front')).toBe(false)

    // Mid-playback decode error on the committed internal idle must attempt 1 bounded recovery on `front`
    back.emit('error')
    expect(front.src).not.toBe('')
    expect(diagnostics).toEqual([])
    await ready(front)
    expect(front.classes.has('is-front')).toBe(true)

    // A second mid-playback decode error before 5s stability emits diagnostic and schedules a 1s backoff retry.
    front.emit('error')
    expect(back.src).toBe('')
    expect(front.src).toBe('')
    expect(diagnostics).toEqual([{ stage: 'idle-recovery', reason: 'decode-error' }])
    vi.advanceTimersByTime(1_000)
    expect(back.src).not.toBe('')
    await ready(back)
    expect(back.classes.has('is-front')).toBe(true)
    player.dispose()
  } finally {
    vi.useRealTimers()
  }
})
