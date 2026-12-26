import { expect, it, vi } from 'vitest'
import { LiveVoiceOwner } from '../src/client/session.ts'

it('stops all tracked voice sessions via LiveVoiceOwner.stopAllSessions', async () => {
  const owner = new LiveVoiceOwner()
  const s1 = owner.sessionOf('session-a')
  const s2 = owner.sessionOf('session-b')
  const stop1 = vi.spyOn(s1, 'stop').mockResolvedValue()
  const stop2 = vi.spyOn(s2, 'stop').mockResolvedValue()
  await owner.stopAllSessions()
  expect(stop1).toHaveBeenCalledOnce()
  expect(stop2).toHaveBeenCalledOnce()
  owner.dispose()
})
