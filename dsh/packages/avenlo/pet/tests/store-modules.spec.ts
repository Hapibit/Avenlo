import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LEGACY_PET_ID, parsePetId } from '../src/collection.ts'
import { resolveLimits } from '../src/config.ts'
import { initialState } from '../src/state.ts'
import {
  PET_OWNER_SESSION,
  PetChatStateTracker,
} from '../src/store-whisper-chat.ts'
import {
  PetWorkTracker,
  applyRuntimeMoodLabel,
  buildClonedPetState,
  buildNextSurfacedDigestState,
  createPetRuntime,
  isRuntimeUserSleeping,
  isTransientReadError,
  projectCachedCollectionView,
  recordRuntimePetInteraction,
  resolveOptionalRuntimePetId,
} from '../src/store-runtime-views.ts'
import type { PetId } from '../src/types.ts'

const SESSION_A = brandString<SessionId>('pet-mod-session-a')

describe('pet store-whisper-chat: PetChatStateTracker', () => {
  it('tracks verified pet messages, validates requestId match, and clears per-session records', () => {
    let active = true
    const tracker = new PetChatStateTracker({
      isActive: () => active,
      assertLive: () => { if (!active) throw new Error('disposed') },
    })

    tracker.recordVerifiedPetMessage('sess-1', 'msg-1', 'req-1', '  你好桌宠  ')
    expect(tracker.verifiedPetTextForMessage('sess-1', 'msg-1')).toBe('你好桌宠')
    expect(tracker.isVerifiedPetMessage('sess-1', 'msg-1')).toBe(true)
    expect(tracker.isVerifiedPetMessage('sess-1', 'msg-1', 'req-1')).toBe(true)
    expect(tracker.isVerifiedPetMessage('sess-1', 'msg-1', 'req-other')).toBe(false)

    tracker.clearVerifiedPetSession('sess-1')
    expect(tracker.verifiedPetTextForMessage('sess-1', 'msg-1')).toBeUndefined()

    active = false
    tracker.recordVerifiedPetMessage('sess-2', 'msg-2', 'req-2', 'ignored')
    expect(tracker.isVerifiedPetMessage('sess-2', 'msg-2')).toBe(false)
    tracker.dispose()
  })

  it('deduplicates published quick-chat replies and streams unexpired replies until aborted', async () => {
    const tracker = new PetChatStateTracker({
      isActive: () => true,
      assertLive: () => {},
    })
    const received: string[] = []
    const off = tracker.subscribeChatReplies((reply) => { received.push(`${reply.requestId}:${reply.text}`) })

    expect(tracker.publishChatReply({ requestId: 'chat-1', sessionId: SESSION_A, turn: 1, text: '<spoken>收到啦！</spoken>' })).toBe(true)
    expect(tracker.publishChatReply({ requestId: 'chat-1', sessionId: SESSION_A, turn: 1, text: '重复不应广播' })).toBe(false)
    expect(received).toEqual(['chat-1:收到啦！'])
    off()

    const ac = new AbortController()
    const stream = tracker.watchChatReplies(ac.signal)
    const iter = stream[Symbol.asyncIterator]()
    const nextPromise = iter.next()
    expect(tracker.publishChatReply({ requestId: 'chat-2', sessionId: SESSION_A, turn: 2, text: '第二条短回复' })).toBe(true)
    const item = await nextPromise
    expect(item.done).toBe(false)
    if (!item.done) expect(item.value.text).toBe('第二条短回复')
    ac.abort(new Error('done'))
    await expect(iter.next()).rejects.toThrow('done')
    expect(String(PET_OWNER_SESSION)).toBe('avenlo-pet-owner')
    tracker.dispose()
  })
})

describe('pet store-runtime-views: projection, digest state, interactions & PetWorkTracker', () => {
  it('projects cached collections, clones pets with offset placement, and prunes surfaced digests', () => {
    const limits = resolveLimits({})
    const baseState = initialState()
    const cloned = buildClonedPetState(baseState, '小橘')
    expect(cloned.profile.name).toBe('小橘')
    expect(cloned.revision).toBe(0)
    expect(cloned.placement.x).toBe(baseState.placement.x + 24)
    expect(cloned.placement.y).toBe(baseState.placement.y + 24)

    const now = Date.now()
    const nextDigest = buildNextSurfacedDigestState(baseState, 'digest-a', now)
    expect(nextDigest?.revision).toBe(baseState.revision + 1)
    expect(nextDigest?.surfacedDigestIds?.['digest-a']).toBe(now)
    // Duplicate or older timestamp is a no-op
    expect(buildNextSurfacedDigestState(nextDigest ?? baseState, 'digest-a', now - 1000)).toBeUndefined()

    const pet2: PetId = parsePetId('pet-extra-1')
    const runtimes = new Map([
      [LEGACY_PET_ID, createPetRuntime(baseState, null, limits)],
      [pet2, createPetRuntime({ ...cloned, enabled: true }, null, limits)],
    ])
    const summary = projectCachedCollectionView(3, runtimes)
    expect(summary.revision).toBe(3)
    expect(summary.pets.map(p => p.petId)).toEqual([LEGACY_PET_ID, pet2])
    expect(resolveOptionalRuntimePetId(runtimes, undefined)).toBe(LEGACY_PET_ID)
    expect(applyRuntimeMoodLabel(runtimes, pet2, '开心')).toBe('开心')
    expect(recordRuntimePetInteraction(runtimes, pet2, 'sleep')).toBe(true)
    expect(isRuntimeUserSleeping(runtimes, pet2)).toBe(true)
    expect(recordRuntimePetInteraction(runtimes, pet2, 'wake')).toBe(true)
    expect(isRuntimeUserSleeping(runtimes)).toBe(false)

    for (const rt of runtimes.values()) rt.playback.dispose()
  })

  it('tracks work states with todo precedence and identifies transient filesystem read errors', () => {
    let changes = 0
    const tracker = new PetWorkTracker({
      isActive: () => true,
      assertLive: () => {},
      onWorkChanged: () => { changes += 1 },
    })

    tracker.setWork('s1', 'working', '编译中', 'Avenlo 开发会话标题超长裁剪测试1234567890')
    expect(Array.from(tracker.entries().get('s1')?.title ?? '').length).toBeLessThanOrEqual(24)
    tracker.setWorkTask('s1', '正在修复类型')
    // Non-thinking transition preserves todo task label
    tracker.setWork('s1', 'working', '通用工具调用')
    expect(tracker.entries().get('s1')?.task).toBe('正在修复类型')
    // Entering thinking clears todo task precedence
    tracker.setWork('s1', 'thinking', '重新思考')
    expect(tracker.entries().get('s1')?.task).toBe('重新思考')
    expect(tracker.clearWork('s1')).toBe(true)
    expect(tracker.clearWork('s1')).toBe(false)
    expect(changes).toBeGreaterThanOrEqual(4)
    tracker.dispose()

    const busyErr = Object.assign(new Error('busy'), { code: 'EBUSY' })
    const fatalErr = Object.assign(new Error('invalid'), { code: 'EINVAL' })
    expect(isTransientReadError(busyErr)).toBe(true)
    expect(isTransientReadError(fatalErr)).toBe(false)
  })
})
