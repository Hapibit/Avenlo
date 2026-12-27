import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createReminderSpeech } from '../src/reminder-speech.ts'
import { renderCompanionContext } from '../src/companion-context.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

it('buckets mood scalars into coarse low/mid/high tiers and ambientNow start/end to 30-min boundaries for KV-cache stability', () => {
  const renderWith = (mood: { energy: number; warmth: number; calm: number }, start: string, end: string): string => {
    const ctx = new Context()
    ctx.provide('avenloCompanion', {
      snapshot: () => ({
        persona: { name: '大肥鱼', description: '温和认真', style: { length: 'short', sass: 1, proactivity: 60 } },
        growthEnabled: true,
        growth: [],
        moodEnabled: true,
        mood: { label: '平静', current: mood },
        posture: { label: '专注' },
      }),
      ambientNow: () => ({
        simulated: true,
        activity: '听歌看书',
        location: '虚拟小屋',
        start,
        end,
        resting: 'awake',
        duePromises: [{ id: 'p-1', text: '晚饭后检查构建', targetDate: '2026-11-22' }],
      }),
    })
    return renderCompanionContext(ctx, 's-1')
  }

  const renderedA = renderWith({ energy: 0.514, warmth: 0.3, calm: 0.678 }, '14:07', '16:12')
  const renderedB = renderWith({ energy: 0.589, warmth: 0.21, calm: 0.742 }, '14:28', '16:29')
  expect(renderedA).toContain('energy=mid, warmth=low, calm=high')
  expect(renderedA).not.toMatch(/energy=\d+\.\d+/u)
  expect(renderedA).toContain('Now (simulated): 听歌看书 @ 虚拟小屋 (14:00-16:30); due: 晚饭后检查构建')
  expect(renderedB).toBe(renderedA)

  const shortWindow = renderWith({ energy: 0.5, warmth: 0.5, calm: 0.5 }, '14:05', '14:20')
  expect(shortWindow).toContain('Now (simulated): 听歌看书 @ 虚拟小屋 (14:00-14:30); due: 晚饭后检查构建')

  // Align moodTier thresholds strictly with kv-cache-shield.ts (0.33 / 0.67).
  expect(renderWith({ energy: 0.32, warmth: 0.33, calm: 0.67 }, '14:05', '14:20')).toContain('energy=low, warmth=mid, calm=mid')
  expect(renderWith({ energy: 0.34, warmth: 0.66, calm: 0.68 }, '14:05', '14:20')).toContain('energy=mid, warmth=mid, calm=high')
})

it('sorts growth traits and duePromises deterministically before slicing for KV-cache stability', () => {
  const renderOrder = (
    growth: ReadonlyArray<{ text: string; enabled?: boolean; pinned?: boolean }>,
    duePromises: ReadonlyArray<{ id?: string; text: string; targetDate?: string; dueAt?: number }>,
  ): string => {
    const ctx = new Context()
    ctx.provide('avenloCompanion', {
      snapshot: () => ({
        persona: { name: '大肥鱼' },
        growthEnabled: true,
        growth,
      }),
      ambientNow: () => ({
        activity: '整理笔记',
        location: '书房',
        start: '10:05',
        end: '10:25',
        duePromises,
      }),
    })
    return renderCompanionContext(ctx, 's-order')
  }

  const outA = renderOrder(
    [
      { text: 'zeta', pinned: false },
      { text: 'beta', pinned: true },
      { text: 'alpha', pinned: false },
      { text: 'aardvark', pinned: true },
    ],
    [
      { id: 'p-3', text: '晚间复盘', targetDate: '2026-11-23', dueAt: 300 },
      { id: 'p-2', text: '下午喝水', targetDate: '2026-11-22', dueAt: 200 },
      { id: 'p-1', text: '上午提交周报', targetDate: '2026-11-22', dueAt: 100 },
    ],
  )
  const outB = renderOrder(
    [
      { text: 'alpha', pinned: false },
      { text: 'aardvark', pinned: true },
      { text: 'zeta', pinned: false },
      { text: 'beta', pinned: true },
    ],
    [
      { id: 'p-1', text: '上午提交周报', targetDate: '2026-11-22', dueAt: 100 },
      { id: 'p-3', text: '晚间复盘', targetDate: '2026-11-23', dueAt: 300 },
      { id: 'p-2', text: '下午喝水', targetDate: '2026-11-22', dueAt: 200 },
    ],
  )
  expect(outA).toBe(outB)
  expect(outA).toContain('Growth: aardvark; beta; alpha; zeta')
  expect(outA).toContain('due: 上午提交周报 / 下午喝水')
  expect(outA).not.toContain('晚间复盘')
})

it('redacts or blocks sensitive credentials before outbound TTS synthesis', async () => {
  const spoken: string[] = []
  const speech = createReminderSpeech({
    resolve: async () => ({ apiKey: 'synthetic', baseUrl: 'https://example.invalid', voice: 'test' }),
    create: (options) => {
      void Promise.resolve().then(() => {
        options.onReady?.()
        options.onAudio(Buffer.from([1, 2]))
        options.onFinished?.()
      })
      return {
        speak(value: string) { spoken.push(value) },
        finish() {},
        async close() {},
      }
    },
  })

  await speech.synthesize('请收好令牌 ghp_abcdefghijklmnopqrstuvwxyz123456 去休息', new AbortController().signal)
  expect(spoken[0]).not.toContain('ghp_')
  expect(spoken[0]).toContain('去休息')

  await expect(
    speech.synthesize('github_pat_abcdefghijklmnopqrstuvwxyz123456', new AbortController().signal),
  ).rejects.toThrow(/sensitive credential/)
})

it('sends acceptNewAudioImmediately=false when flipping into companion silence and stops in-flight playback', async () => {
  const { agent, ctx } = createTestAgent('voice-silent-audio')
  let silent = false
  ctx.provide('avenloCompanion', {
    snapshot: () => ({ silent, proactivity: 50 }),
    silent: () => silent,
    proactivity: () => 50,
  })
  const { provider, getEvents } = createFakeAliyunProvider({ sessionOwned: true })
  const registry = new LiveCallRegistry(() => agent, {
    ctx,
    aliyun: provider,
    instructions: () => 'custom instructions',
  })
  const started = await registry.start({ sessionId: agent.session.id })
  const sentFrames: string[] = []
  const socket = {
    send: vi.fn((frame: string | Buffer) => { sentFrames.push(String(frame)) }),
    close: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  }
  expect(typeof started.attachAudio).toBe('function')
  await started.attachAudio?.(socket as never)

  await started.cancelSpeech()
  expect(sentFrames.some(frame => frame.includes('"acceptNewAudioImmediately":true'))).toBe(true)

  sentFrames.length = 0
  silent = true
  getEvents()?.onAudio?.(Buffer.from([1, 2]), 'resp-1')
  expect(sentFrames.some(frame => frame.includes('"acceptNewAudioImmediately":false'))).toBe(true)

  await started.close()
})
