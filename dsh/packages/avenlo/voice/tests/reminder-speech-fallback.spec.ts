import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

interface RecordedSocketAttempt {
  url: string
  workspaceHeader: string | undefined
  voice: string | undefined
}

const socketControl = vi.hoisted(() => ({
  attempts: [] as RecordedSocketAttempt[],
  failCustomVoice: false,
  partialThenFailSystemVoice: false,
  emptyAudioVoices: new Set<string>(),
}))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class MockWebSocket extends EventEmitter {
    constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) {
      super()
      queueMicrotask(() => { this.emit('open') })
    }
    send(raw: string | Buffer): void {
      const parsed = JSON.parse(raw.toString()) as {
        header?: { action?: string; task_id?: string }
        payload?: { parameters?: { voice?: string } }
      }
      const action = parsed.header?.action
      const taskId = parsed.header?.task_id
      if (action === 'run-task') {
        const voice = parsed.payload?.parameters?.voice
        const workspaceHeader = this.options?.headers?.['X-DashScope-WorkSpace']
        socketControl.attempts.push({ url: this.url, workspaceHeader, voice })
        queueMicrotask(() => {
          if (socketControl.failCustomVoice && voice === 'cosyvoice-v3-flash-custom-1') {
            this.emit('message', Buffer.from(JSON.stringify({
              header: { event: 'task-failed', task_id: taskId, error_code: 'VoiceUnavailable' },
            })), false)
            return
          }
          this.emit('message', Buffer.from(JSON.stringify({
            header: { event: 'task-started', task_id: taskId },
          })), false)
        })
      } else if (action === 'finish-task') {
        queueMicrotask(() => {
          const lastVoice = socketControl.attempts.at(-1)?.voice
          if (socketControl.partialThenFailSystemVoice && lastVoice === 'longanhuan_v3') {
            this.emit('message', Buffer.from([1, 2]), true)
            this.emit('message', Buffer.from(JSON.stringify({
              header: { event: 'task-failed', task_id: taskId, error_code: 'StreamInterrupted' },
            })), false)
            return
          }
          if (!socketControl.emptyAudioVoices.has(lastVoice ?? '')) {
            this.emit('message', Buffer.from([1, 2, 3, 4]), true)
          }
          this.emit('message', Buffer.from(JSON.stringify({
            header: { event: 'task-finished', task_id: taskId },
          })), false)
        })
      }
    }
    close(): void {
      this.emit('close')
    }
  }
  return { default: MockWebSocket }
})

import * as liveVoicePlugin from '../src/index.ts'
import * as localSapi from '../src/local-sapi-tts.ts'
import { ALIYUN_CREDENTIAL_KEY, writeProviderConfig } from '../src/settings.ts'
import { provideOwnerAdmission } from './test-doubles.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  socketControl.attempts = []
  socketControl.failCustomVoice = false
  socketControl.partialThenFailSystemVoice = false
  socketControl.emptyAudioVoices.clear()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

async function setupPlugin(home: string, options?: { silent?: () => boolean }) {
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  })

  await writeProviderConfig({
    provider: 'aliyun',
    transportMode: 'omni',
    region: 'beijing',
    workspaceId: 'ws-custom',
    model: 'qwen3.8-omni-flash-realtime',
    ttsVoiceId: 'cosyvoice-v3-flash-custom-1',
    customVoices: [{ id: 'cosyvoice-v3-flash-custom-1', name: 'Custom', targetModel: 'cosyvoice-v3-flash' }],
  })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  provideOwnerAdmission(ctx)
  if (options?.silent !== undefined) {
    const readSilent = options.silent
    ctx.provide('avenloCompanion', {
      snapshot: () => ({ silent: readSilent(), proactivity: 50 }),
      silent: readSilent,
      proactivity: () => 50,
    })
  }
  ctx.provide('agents', { roots: () => [] })
  ctx.provide('commands', { register: () => () => {} })
  ctx.provide('sessions', {})
  ctx.provide('credentials', {
    resolve: async () => undefined,
    readRecord: async (key: string) => key === String(ALIYUN_CREDENTIAL_KEY)
      ? { kind: 'api-key', key: 'sk-test-key' }
      : undefined,
  })
  await ctx.plugin(liveVoicePlugin)
  return ctx
}

describe('avenloReminderSpeech fast path, streaming, negative TTL and broadcast cache', () => {
  it('skips blocking HTTP voice status preflight and falls back once, then uses 5-min negative TTL cache', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-fallback-ttl-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    const ctx = await setupPlugin(home)
    socketControl.failCustomVoice = true

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({})))
    vi.stubGlobal('fetch', fetchSpy)

    const pcm1 = await ctx.avenloReminderSpeech.synthesize('开机问候重试测试', new AbortController().signal)
    expect(pcm1).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(socketControl.attempts).toEqual([
      {
        url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
        workspaceHeader: 'ws-custom',
        voice: 'cosyvoice-v3-flash-custom-1',
      },
      {
        url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
        workspaceHeader: undefined,
        voice: 'longanhuan_v3',
      },
    ])

    // Second different phrase within negative TTL window goes directly to regional default voice.
    socketControl.attempts = []
    const pcm2 = await ctx.avenloReminderSpeech.synthesize('第二条问候语', new AbortController().signal)
    expect(pcm2).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(socketControl.attempts).toEqual([
      {
        url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
        workspaceHeader: undefined,
        voice: 'longanhuan_v3',
      },
    ])
  })

  it('streams chunks directly, caches short phrases securely across calls, and still honors companion silence', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-stream-cache-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    let silent = false
    const ctx = await setupPlugin(home, { silent: () => silent })
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected HTTP preflight') }))

    const chunks: Buffer[] = []
    const stream = ctx.avenloReminderSpeech.synthesizeStream?.('早安，一起开始吧', new AbortController().signal)
    if (stream === undefined) throw new Error('expected synthesizeStream to be provided')
    for await (const chunk of stream) {
      chunks.push(chunk)
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(socketControl.attempts).toHaveLength(1)

    // Repeat short phrase hits cache with zero WebSocket round-trips.
    socketControl.attempts = []
    const cachedChunks: Buffer[] = []
    for await (const chunk of ctx.avenloReminderSpeech.synthesizeStream!('早安，一起开始吧', new AbortController().signal)) {
      cachedChunks.push(chunk)
    }
    expect(Buffer.concat(cachedChunks)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(socketControl.attempts).toHaveLength(0)

    // Turning on companion silence rejects even on warm cache hit.
    silent = true
    await expect(ctx.avenloReminderSpeech.synthesize('早安，一起开始吧', new AbortController().signal)).rejects.toThrow('silent')
  })

  it('rethrows without SAPI splicing when custom->system fallback fails after emitting a chunk, and skips empty streams', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-stream-partial-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    const ctx = await setupPlugin(home)
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected HTTP preflight') }))
    const sapiSpy = vi.spyOn(localSapi, 'synthesizeWindowsLocalSpeech')
    socketControl.failCustomVoice = true
    socketControl.partialThenFailSystemVoice = true

    const emitted: Buffer[] = []
    const stream = ctx.avenloReminderSpeech.synthesizeStream?.('流式局部失败保护', new AbortController().signal)
    if (stream === undefined) throw new Error('expected synthesizeStream to be provided')
    await expect((async () => {
      for await (const chunk of stream) {
        emitted.push(chunk)
      }
    })()).rejects.toThrow()
    expect(emitted).toEqual([Buffer.from([1, 2])])
    expect(sapiSpy).not.toHaveBeenCalled()

    socketControl.partialThenFailSystemVoice = false
    socketControl.emptyAudioVoices.add('longanhuan_v3')
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const emptyStream = ctx.avenloReminderSpeech.synthesizeStream?.('空流保护', new AbortController().signal)
    if (emptyStream === undefined) throw new Error('expected synthesizeStream to be provided')
    await expect((async () => {
      for await (const _chunk of emptyStream) {
        // consume
      }
    })()).rejects.toThrow(/zero audio chunks|empty or invalid/i)
  })
})
