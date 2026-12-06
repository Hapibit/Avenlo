import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createReminderSpeech } from '../src/reminder-speech.ts'
import { renderCompanionContext } from '../src/companion-context.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import { createFakeAliyunProvider, createTestAgent } from './test-doubles.ts'

it('formats mood values to two decimals and appends bounded simulated ambient state', () => {
  const ctx = new Context()
  ctx.provide('avenloCompanion', {
    snapshot: () => ({
      persona: { name: '大肥鱼', description: '温和认真', style: { length: 'short', sass: 1, proactivity: 60 } },
      growthEnabled: true,
      growth: [],
      moodEnabled: true,
      mood: { label: '平静', current: { energy: 0.514, warmth: 0.3, calm: 0.678 } },
      posture: { label: '专注' },
    }),
    ambientNow: () => ({
      simulated: true,
      activity: '听歌看书',
      location: '虚拟小屋',
      start: '14:00',
      end: '16:00',
      resting: 'awake',
      duePromises: [{ id: 'p-1', text: '晚饭后检查构建', targetDate: '2026-11-22' }],
    }),
  })
  const rendered = renderCompanionContext(ctx, 's-1')
  expect(rendered).toContain('energy=0.51, warmth=0.30, calm=0.68')
  expect(rendered).toContain('Now (simulated): 听歌看书 @ 虚拟小屋 (14:00-16:00); due: 晚饭后检查构建')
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
