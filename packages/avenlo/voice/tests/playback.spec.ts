import { expect, it, vi } from 'vitest'
import { primePreviewPlayback } from '../src/client/playback.ts'

it('starts playback immediately on the reusable preview element and reports blocked priming', async () => {
  const audio = { src: '', play: vi.fn().mockRejectedValue(new DOMException('Blocked', 'NotAllowedError')) }
  const primed = primePreviewPlayback(audio)
  expect(audio.src).toMatch(/^data:audio\/wav/u)
  expect(audio.play).toHaveBeenCalledOnce()
  await expect(primed).resolves.toBe(false)
})
