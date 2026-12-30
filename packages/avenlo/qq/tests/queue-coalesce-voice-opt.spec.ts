import { describe, expect, it, vi } from 'vitest'
import {
  GroupBatchCoalescer,
  isNearDuplicateGroupReply,
  replyTextSimilarity,
} from '../src/group-coalescer.ts'
import { ScopeTurnQueue, type ScopeTurnContext } from '../src/scope-turn-queue.ts'
import { asQqGroupId, asQqUserId, type InboundQqMessage } from '../src/types.ts'
import { createQqVoiceQueue, type SilkEncoderLike } from '../src/voice-queue.ts'

interface Gate {
  readonly promise: Promise<undefined>
  readonly resolve: () => void
}

function createGate(): Gate {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  return {
    promise,
    resolve: () => {
      resolve(undefined)
    },
  }
}

function makeGroupMsg(groupNum: number, idx: number, receivedAtMs: number): InboundQqMessage {
  return {
    messageId: `g-${groupNum}-${idx}`,
    senderId: asQqUserId(`2000${idx}`),
    senderNickname: `User${idx}`,
    surface: 'qq_group',
    groupId: asQqGroupId(String(groupNum)),
    text: `hello ${idx}`,
    isMentionBot: false,
    isReplyToBot: false,
    receivedAtMs,
    segments: [{ type: 'text', data: { text: `hello ${idx}` } }],
  }
}

describe('ScopeTurnQueue O(1) pending-slot collapsing', () => {
  it('collapses 50 rapid enqueues into 1 active + 1 final turn and settles 48 immediately', async () => {
    const queue = new ScopeTurnQueue()
    const firstGate = createGate()
    const executedIds: number[] = []
    const supersededIds: number[] = []
    let firstCtx: ScopeTurnContext | undefined

    const promises: Promise<string>[] = []
    promises.push(
      queue.enqueue(
        'social_group:100',
        async (ctx) => {
          firstCtx = ctx
          executedIds.push(1)
          await firstGate.promise
          return `ran:1:superseded=${String(ctx.isSuperseded())}:aborted=${String(ctx.signal.aborted)}`
        },
        () => {
          supersededIds.push(1)
          return 'superseded:1'
        },
      ),
    )

    expect(queue.activeScopeCount).toBe(1)
    expect(executedIds).toEqual([1])

    for (let i = 2; i <= 50; i += 1) {
      const id = i
      promises.push(
        queue.enqueue(
          'social_group:100',
          async (ctx) => {
            executedIds.push(id)
            return `ran:${id}:superseded=${String(ctx.isSuperseded())}:aborted=${String(ctx.signal.aborted)}`
          },
          () => {
            supersededIds.push(id)
            return `superseded:${id}`
          },
        ),
      )
    }

    // Turns 2..49 must settle immediately while turn 1 is still blocked on firstGate.
    const middleResults = await Promise.all(promises.slice(1, 49))
    expect(middleResults).toHaveLength(48)
    expect(middleResults[0]).toBe('superseded:2')
    expect(middleResults[47]).toBe('superseded:49')
    expect(supersededIds).toHaveLength(48)
    expect(executedIds).toEqual([1])
    expect(firstCtx?.isSuperseded()).toBe(true)
    expect(firstCtx?.signal.aborted).toBe(true)
    expect((firstCtx?.signal.reason as Error | undefined)?.message).toBe('TURN_SUPERSEDED')

    // Release turn 1 -> turn 50 runs next, then lane cleans up completely.
    firstGate.resolve()
    const [firstResult, lastResult] = await Promise.all([promises[0], promises[49]])
    expect(firstResult).toBe('ran:1:superseded=true:aborted=true')
    expect(lastResult).toBe('ran:50:superseded=false:aborted=false')
    expect(executedIds).toEqual([1, 50])
    expect(queue.activeScopeCount).toBe(0)
  })

  it('cancels target scope immediately (active + pending) without disturbing other scopes', async () => {
    const queue = new ScopeTurnQueue()
    const gateA = createGate()
    const gateB = createGate()
    let activeSignalA: AbortSignal | undefined
    let activeSignalB: AbortSignal | undefined
    let pendingRanA = false
    let pendingCancelledA = false

    const pA1 = queue.enqueue(
      'scope_a',
      async (ctx) => {
        activeSignalA = ctx.signal
        await gateA.promise
        return `a1:${String(ctx.signal.aborted)}`
      },
      () => 'a1:superseded',
    )
    const pA2 = queue.enqueue(
      'scope_a',
      async () => {
        pendingRanA = true
        return 'a2:ran'
      },
      () => 'a2:superseded',
      () => {
        pendingCancelledA = true
        return 'a2:cancelled'
      },
    )
    const pB1 = queue.enqueue(
      'scope_b',
      async (ctx) => {
        activeSignalB = ctx.signal
        await gateB.promise
        return `b1:${String(ctx.signal.aborted)}`
      },
      () => 'b1:superseded',
    )

    expect(queue.activeScopeCount).toBe(2)

    queue.cancelScope('scope_a')

    // Pending slot in scope_a settles immediately without waiting for gateA.
    expect(await pA2).toBe('a2:cancelled')
    expect(pendingCancelledA).toBe(true)
    expect(pendingRanA).toBe(false)
    expect(activeSignalA?.aborted).toBe(true)
    expect(activeSignalB?.aborted).toBe(false)

    // Also test fallback when onCancelledBeforeStart is omitted.
    let fallbackSignalAborted = false
    const pA3 = queue.enqueue(
      'scope_a',
      async (ctx) => {
        fallbackSignalAborted = ctx.signal.aborted
        return `a3:aborted=${String(ctx.signal.aborted)}`
      },
      () => 'a3:superseded',
    )
    queue.cancelScope('scope_a')
    expect(await pA3).toBe('a3:aborted=true')
    expect(fallbackSignalAborted).toBe(true)

    // Subsequent enqueue after cancelScope runs normally once active turn finishes.
    const pA4 = queue.enqueue(
      'scope_a',
      async ctx => `a4:aborted=${String(ctx.signal.aborted)}`,
      () => 'a4:superseded',
    )

    gateA.resolve()
    gateB.resolve()
    expect(await pA1).toBe('a1:true')
    expect(await pA4).toBe('a4:aborted=false')
    expect(await pB1).toBe('b1:false')
    expect(queue.activeScopeCount).toBe(0)
  })

  it('supports cancelAll and dispose with waiting pending slots and cross-scope concurrency', async () => {
    const queue = new ScopeTurnQueue()
    const started: string[] = []
    const gate1 = createGate()
    const gate2 = createGate()

    const s1 = queue.enqueue(
      'dm:1',
      async (ctx) => {
        started.push('dm:1')
        await gate1.promise
        return `dm1:${String(ctx.signal.aborted)}`
      },
      () => 'sup',
    )
    const s2 = queue.enqueue(
      'dm:2',
      async (ctx) => {
        started.push('dm:2')
        await gate2.promise
        return `dm2:${String(ctx.signal.aborted)}`
      },
      () => 'sup',
    )

    // Both scopes started in parallel before either gate resolved.
    expect(started).toEqual(['dm:1', 'dm:2'])
    expect(queue.activeScopeCount).toBe(2)

    const p1Pending = queue.enqueue(
      'dm:1',
      async () => 'should-not-run',
      () => 'sup',
      () => 'cancelled-1',
    )
    const p2Pending = queue.enqueue(
      'dm:2',
      async () => 'should-not-run',
      () => 'sup',
      () => 'cancelled-2',
    )

    queue.cancelAll()
    expect(await Promise.all([p1Pending, p2Pending])).toEqual(['cancelled-1', 'cancelled-2'])

    gate1.resolve()
    gate2.resolve()
    expect(await Promise.all([s1, s2])).toEqual(['dm1:true', 'dm2:true'])
    expect(queue.activeScopeCount).toBe(0)

    // Verify dispose drains pending slots immediately and rejects post-dispose runs with aborted signal.
    const disposeGate = createGate()
    const d1 = queue.enqueue(
      'dm:3',
      async (ctx) => {
        await disposeGate.promise
        return `d1:${String(ctx.signal.aborted)}`
      },
      () => 'sup',
    )
    const d2 = queue.enqueue(
      'dm:3',
      async ctx => `d2:aborted=${String(ctx.signal.aborted)}`,
      () => 'sup',
    )

    queue.dispose()
    expect(queue.activeScopeCount).toBe(0)
    expect(await d2).toBe('d2:aborted=true')
    disposeGate.resolve()
    expect(await d1).toBe('d1:true')

    const afterDispose = await queue.enqueue(
      'dm:4',
      async ctx => `after:aborted=${String(ctx.signal.aborted)}`,
      () => 'sup',
    )
    expect(afterDispose).toBe('after:aborted=true')
  })

  it('handles re-entrant enqueue() inside active turn abort listener without hanging or overwriting', async () => {
    const queue = new ScopeTurnQueue()
    const firstGate = createGate()
    const executedIds: number[] = []
    let turn3Promise: Promise<string> | undefined

    const turn1Promise = queue.enqueue(
      'reentrant_enqueue',
      async (ctx) => {
        executedIds.push(1)
        ctx.signal.addEventListener('abort', () => {
          turn3Promise = queue.enqueue(
            'reentrant_enqueue',
            async (turn3Ctx) => {
              executedIds.push(3)
              return `ran:3:aborted=${String(turn3Ctx.signal.aborted)}`
            },
            () => 'superseded:3',
          )
        }, { once: true })
        await firstGate.promise
        return `ran:1:superseded=${String(ctx.isSuperseded())}:aborted=${String(ctx.signal.aborted)}`
      },
      () => 'superseded:1',
    )

    const turn2Promise = queue.enqueue(
      'reentrant_enqueue',
      async () => {
        executedIds.push(2)
        return 'ran:2'
      },
      () => 'superseded:2',
    )

    expect(turn3Promise).toBeDefined()
    // Turn 2 must settle immediately as superseded while turn 1 is still blocked.
    expect(await turn2Promise).toBe('superseded:2')
    expect(executedIds).toEqual([1])

    firstGate.resolve()
    expect(await turn1Promise).toBe('ran:1:superseded=true:aborted=true')
    expect(await turn3Promise).toBe('ran:3:aborted=false')
    expect(executedIds).toEqual([1, 3])
    expect(queue.activeScopeCount).toBe(0)
  })

  it('handles re-entrant cancelScope() inside active turn abort listener by cancelling the newly enqueued turn', async () => {
    const queue = new ScopeTurnQueue()

    // Case 1: turn 2 provides onCancelledBeforeStart.
    const gateWithCb = createGate()
    let turn2RanWithCb = false
    const turn1WithCb = queue.enqueue(
      'reentrant_cancel_cb',
      async (ctx) => {
        ctx.signal.addEventListener('abort', () => {
          queue.cancelScope('reentrant_cancel_cb', new Error('CUSTOM_CANCEL'))
        }, { once: true })
        await gateWithCb.promise
        return `ran:1:aborted=${String(ctx.signal.aborted)}`
      },
      () => 'superseded:1',
    )

    const turn2WithCb = queue.enqueue(
      'reentrant_cancel_cb',
      async () => {
        turn2RanWithCb = true
        return 'ran:2'
      },
      () => 'superseded:2',
      () => 'cancelled:2',
    )

    expect(await turn2WithCb).toBe('cancelled:2')
    expect(turn2RanWithCb).toBe(false)
    gateWithCb.resolve()
    expect(await turn1WithCb).toBe('ran:1:aborted=true')
    expect(queue.activeScopeCount).toBe(0)

    // Case 2: turn 2 omits onCancelledBeforeStart and observes CUSTOM_CANCEL on its aborted signal.
    const gateNoCb = createGate()
    const turn1NoCb = queue.enqueue(
      'reentrant_cancel_reason',
      async (ctx) => {
        ctx.signal.addEventListener('abort', () => {
          queue.cancelScope('reentrant_cancel_reason', new Error('CUSTOM_CANCEL'))
        }, { once: true })
        await gateNoCb.promise
        return `ran:1:aborted=${String(ctx.signal.aborted)}`
      },
      () => 'superseded:1',
    )

    const turn2NoCb = queue.enqueue(
      'reentrant_cancel_reason',
      async ctx => `ran:2:aborted=${String(ctx.signal.aborted)}:reason=${(ctx.signal.reason as Error | undefined)?.message ?? ''}`,
      () => 'superseded:2',
    )

    expect(await turn2NoCb).toBe('ran:2:aborted=true:reason=CUSTOM_CANCEL')
    gateNoCb.resolve()
    expect(await turn1NoCb).toBe('ran:1:aborted=true')
    expect(queue.activeScopeCount).toBe(0)
  })
})

describe('GroupBatchCoalescer bounds & isNearDuplicateGroupReply parity', () => {
  it('matches replyTextSimilarity semantics across exact, near-dup, prefix, short, and >6-history cases', () => {
    const cases: Array<{ candidate: string; recent: readonly string[]; threshold?: number }> = [
      {
        candidate: '今天天气真不错呀，一起去散散步吧！',
        recent: ['今天天气真不错呀，一起去散散步吧'],
      },
      {
        candidate: '今天天气真不错呀，待会儿吃火锅吧',
        recent: ['今天天气真不错呀，一起去散散步吧', '完全无关的另一句话内容'],
      },
      {
        candidate: 'Ｈｅｌｌｏ　Ｗｏｒｌｄ！！',
        recent: ['hello world'],
      },
      {
        candidate: '短句',
        recent: ['短句'],
      },
      {
        candidate: '第七条才重复的长回复测试内容呀',
        recent: [
          '第一条完全不同的测试消息内容',
          '第二条完全不同的测试消息内容',
          '第三条完全不同的测试消息内容',
          '第四条完全不同的测试消息内容',
          '第五条完全不同的测试消息内容',
          '第六条完全不同的测试消息内容',
          '第七条才重复的长回复测试内容呀',
        ],
      },
      {
        candidate: '我们待会去吃拉面还是烤肉比较好呢',
        recent: ['我们待会去吃拉面还是火锅比较好呢'],
        threshold: 0.95,
      },
    ]

    const referenceIsNearDuplicate = (
      candidate: string,
      recentReplies: readonly string[],
      threshold = 0.72,
    ): boolean => {
      const normalize = (t: string): string => t.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
      const norm = normalize(candidate)
      if (norm.length < 6) return false
      for (const prev of recentReplies.slice(0, 6)) {
        const prevNorm = normalize(prev)
        if (prevNorm.length < 6) continue
        const sim = replyTextSimilarity(norm, prevNorm)
        if (sim >= threshold) return true
        if (norm.slice(0, 8) === prevNorm.slice(0, 8) && sim >= 0.45) return true
      }
      return false
    }

    for (const c of cases) {
      expect(isNearDuplicateGroupReply(c.candidate, c.recent, c.threshold)).toBe(
        referenceIsNearDuplicate(c.candidate, c.recent, c.threshold),
      )
    }

    expect(isNearDuplicateGroupReply('今天天气真不错呀，一起去散散步吧！', ['今天天气真不错呀，一起去散散步吧'])).toBe(true)
    expect(isNearDuplicateGroupReply('短句', ['短句'])).toBe(false)
    expect(
      isNearDuplicateGroupReply('第七条才重复的长回复测试内容呀', [
        '第一条完全不同的测试消息内容',
        '第二条完全不同的测试消息内容',
        '第三条完全不同的测试消息内容',
        '第四条完全不同的测试消息内容',
        '第五条完全不同的测试消息内容',
        '第六条完全不同的测试消息内容',
        '第七条才重复的长回复测试内容呀',
      ]),
    ).toBe(false)
  })

  it('caps tracked coalescing groups at 256 by evicting the oldest group batches', () => {
    const coalescer = new GroupBatchCoalescer({ minQuietMs: 3_500, maxWaitMs: 8_000 })
    const totalGroups = 300
    for (let i = 1; i <= totalGroups; i += 1) {
      const res = coalescer.push(makeGroupMsg(10_000 + i, 1, 1_000 + i))
      expect(res).toEqual({ ready: null, reason: 'coalescing' })
    }

    // Oldest 44 groups (10001..10044) must be evicted.
    for (let i = 1; i <= totalGroups - 256; i += 1) {
      const gid = asQqGroupId(String(10_000 + i))
      expect(coalescer.nextDueDelayMs(gid, 2_000)).toBeNull()
      expect(coalescer.pollDue(gid, 20_000)).toEqual({ ready: null, reason: 'empty' })
    }

    // Newest 256 groups (10045..10300) remain tracked and flush on quiet window.
    for (let i = totalGroups - 256 + 1; i <= totalGroups; i += 1) {
      const gid = asQqGroupId(String(10_000 + i))
      expect(coalescer.nextDueDelayMs(gid, 1_000 + i + 500)).toBe(3_000)
      const flushed = coalescer.pollDue(gid, 1_000 + i + 3_500)
      expect(flushed.reason).toBe('quiet_pause_3.5s')
      expect(flushed.ready).toHaveLength(1)
    }
  })
})

describe('createQqVoiceQueue encoded payload caching & codec isolation', () => {
  it('skips re-encoding SILK and WAV on cache hits, isolates custom silkCodec changes, and honors LRU eviction', async () => {
    let codecACalls = 0
    const codecA: SilkEncoderLike = {
      encode: async (pcm) => {
        codecACalls += 1
        return { data: Uint8Array.from([0x0a, pcm.length & 0xff]), duration: 420 }
      },
      decode: async () => ({ data: new Uint8Array(160), duration: 420 }),
    }

    let codecBCalls = 0
    const codecB: SilkEncoderLike = {
      encode: async (pcm) => {
        codecBCalls += 1
        return { data: Uint8Array.from([0x0b, pcm.length & 0xff]), duration: 840 }
      },
      decode: async () => ({ data: new Uint8Array(160), duration: 840 }),
    }

    let activeCodec: SilkEncoderLike | undefined = codecA
    let synthCalls = 0
    const producedBuffers = new Map<string, Buffer>()

    const defaultSilkQueue = createQqVoiceQueue({
      synthesizeSegmentToPcm24k: async () => Buffer.alloc(4800, 1),
    })
    const defaultSilkRes = await defaultSilkQueue.synthesizeReply('默认语音')
    expect(defaultSilkRes.ok && defaultSilkRes.audioFormat).toBe('silk')

    vi.resetModules()
    vi.doMock('../src/voice-dsp.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/voice-dsp.ts')>()
      return {
        ...actual,
        importDynamicModule: async (spec: string) => (
          spec === 'silk-wasm'
            ? Promise.reject(new Error('silk-wasm unavailable'))
            : actual.importDynamicModule(spec)
        ),
      }
    })
    try {
      const { createQqVoiceQueue: createNoSilkVoiceQueue } = await import('../src/voice-queue.ts')
      const queue = createNoSilkVoiceQueue({
        maxCacheEntries: 2,
        get silkCodec() {
          return activeCodec
        },
        synthesizeSegmentToPcm24k: async (seg) => {
          synthCalls += 1
          const buf = Buffer.alloc(640, synthCalls)
          producedBuffers.set(seg.text, buf)
          return buf
        },
      })

      // 1. First synthesis with codecA: miss -> synthesizes + encodes once.
      const r1 = await queue.synthesizeReply('你好世界')
      expect(r1.ok).toBe(true)
      if (!r1.ok) throw new Error('expected ok')
      expect(r1.cacheHit).toBe(false)
      expect(r1.audioFormat).toBe('silk')
      expect(r1.durationMs).toBe(420)
      expect(synthCalls).toBe(1)
      expect(codecACalls).toBe(1)

      // 2. Second call with codecA: cache hit -> skips both TTS and codecA.encode!
      const r2 = await queue.synthesizeReply('你好世界')
      expect(r2.ok).toBe(true)
      if (!r2.ok) throw new Error('expected ok')
      expect(r2.cacheHit).toBe(true)
      expect(r2.silkBase64Uri).toBe(r1.silkBase64Uri)
      expect(r2.durationMs).toBe(420)
      expect(synthCalls).toBe(1)
      expect(codecACalls).toBe(1)

      // 3. Switch silkCodec to codecB: PCM cache hit (no TTS), encodes once with codecB, then caches codecB result.
      activeCodec = codecB
      const r3 = await queue.synthesizeReply('你好世界')
      expect(r3.ok).toBe(true)
      if (!r3.ok) throw new Error('expected ok')
      expect(r3.cacheHit).toBe(true)
      expect(r3.audioFormat).toBe('silk')
      expect(r3.durationMs).toBe(840)
      expect(r3.silkBase64Uri).not.toBe(r1.silkBase64Uri)
      expect(synthCalls).toBe(1)
      expect(codecBCalls).toBe(1)

      const r4 = await queue.synthesizeReply('你好世界')
      expect(r4.ok).toBe(true)
      if (!r4.ok) throw new Error('expected ok')
      expect(r4.cacheHit).toBe(true)
      expect(r4.silkBase64Uri).toBe(r3.silkBase64Uri)
      expect(codecBCalls).toBe(1)

      // 4. Switch back to codecA: still cached in entry's WeakMap!
      activeCodec = codecA
      const r5 = await queue.synthesizeReply('你好世界')
      expect(r5.ok).toBe(true)
      if (!r5.ok) throw new Error('expected ok')
      expect(r5.cacheHit).toBe(true)
      expect(r5.silkBase64Uri).toBe(r1.silkBase64Uri)
      expect(codecACalls).toBe(1)

      // 5. Switch to WAV fallback (no silkCodec): encodes WAV once, then skips WAV re-encoding on hit.
      activeCodec = undefined
      const wav1 = await queue.synthesizeReply('你好世界')
      expect(wav1.ok).toBe(true)
      if (!wav1.ok) throw new Error('expected ok')
      expect(wav1.cacheHit).toBe(true)
      expect(wav1.audioFormat).toBe('wav')
      expect(synthCalls).toBe(1)

      // Mutate underlying PCM buffer; if WAV were re-encoded, base64 payload would change.
      const cachedPcm = producedBuffers.get('你好世界')
      expect(cachedPcm).toBeDefined()
      cachedPcm?.fill(0x5a)

      const wav2 = await queue.synthesizeReply('你好世界')
      expect(wav2.ok).toBe(true)
      if (!wav2.ok) throw new Error('expected ok')
      expect(wav2.cacheHit).toBe(true)
      expect(wav2.audioFormat).toBe('wav')
      expect(wav2.silkBase64Uri).toBe(wav1.silkBase64Uri)
      expect(wav2.durationMs).toBe(wav1.durationMs)

      // 6. LRU eviction with maxCacheEntries = 2:
      // Currently cache has ['你好世界']. Add '第二句' -> ['你好世界', '第二句'].
      // Touch '你好世界' -> ['第二句', '你好世界']. Add '第三句' -> evicts '第二句'!
      activeCodec = codecA
      await queue.synthesizeReply('第二句')
      expect(synthCalls).toBe(2)
      expect(codecACalls).toBe(2)

      // Promote '你好世界' to MRU (still cached for codecA).
      const promoted = await queue.synthesizeReply('你好世界')
      expect(promoted.ok && promoted.cacheHit).toBe(true)
      expect(codecACalls).toBe(2)

      // Insert '第三句' -> evicts LRU '第二句'.
      await queue.synthesizeReply('第三句')
      expect(synthCalls).toBe(3)
      expect(codecACalls).toBe(3)

      // '你好世界' must still be cached (hit, no re-encode).
      const stillHit = await queue.synthesizeReply('你好世界')
      expect(stillHit.ok && stillHit.cacheHit).toBe(true)
      expect(synthCalls).toBe(3)
      expect(codecACalls).toBe(3)

      // '第二句' was evicted -> miss, re-synthesizes & re-encodes.
      const evictedMiss = await queue.synthesizeReply('第二句')
      expect(evictedMiss.ok && evictedMiss.cacheHit).toBe(false)
      expect(synthCalls).toBe(4)
      expect(codecACalls).toBe(4)
    } finally {
      vi.doUnmock('../src/voice-dsp.ts')
      vi.resetModules()
    }
  })
})
