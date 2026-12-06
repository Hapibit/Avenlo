import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { LocalSapiTtsChild } from '../src/local-sapi-tts.ts'
import { buildWindowsLocalTtsScript, synthesizeWindowsLocalSpeech } from '../src/local-sapi-tts.ts'
import { writeProviderConfig } from '../src/settings.ts'
import * as liveVoicePlugin from '../src/index.ts'
import { provideOwnerAdmission } from './test-doubles.ts'

class FakeLocalTtsChild extends EventEmitter implements LocalSapiTtsChild {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  writtenText = ''

  constructor(private readonly onStdinEnd?: (text: string, child: FakeLocalTtsChild) => void) {
    super()
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      this.writtenText += chunk
    })
    this.stdin.on('end', () => {
      this.onStdinEnd?.(this.writtenText, this)
    })
  }

  kill(): boolean {
    if (!this.killed) {
      this.killed = true
      this.emit('close', null, 'SIGKILL')
    }
    return true
  }
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

describe('synthesizeWindowsLocalSpeech unit safety & PCM16 contract', () => {
  it('builds a clean PowerShell SAPI script reading from stdin without interpolating user text', () => {
    const script = buildWindowsLocalTtsScript()
    expect(script).toContain('[Console]::In.ReadToEnd()')
    expect(script).toContain('SpeechAudioFormatInfo(24000')
    expect(script).toContain('System.Speech')
  })

  it('scrubs secret tokens before piping UTF-8 text via stdin, keeps clean env, and decodes PCM16', async () => {
    const samplePcm = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60])
    let capturedScript = ''
    let capturedEnv: Readonly<Record<string, string>> = {}
    let spawnedChild: FakeLocalTtsChild | undefined
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-should-not-leak-to-child')

    const pcm = await synthesizeWindowsLocalSpeech(
      '早安 sk-abcdefghijkl123456 喝口水吧',
      new AbortController().signal,
      {
        platform: 'win32',
        spawnProcess: (script, env) => {
          capturedScript = script
          capturedEnv = env
          const child = new FakeLocalTtsChild((text, self) => {
            expect(text).toBe('早安 喝口水吧')
            self.stdout.write(samplePcm.toString('base64'))
            self.stdout.end()
            self.emit('close', 0, null)
          })
          spawnedChild = child
          return child
        },
      },
    )

    expect(pcm).toEqual(samplePcm)
    expect(capturedScript).toContain('[Console]::In.ReadToEnd()')
    expect(capturedEnv).not.toHaveProperty('DASHSCOPE_API_KEY')
    expect(spawnedChild?.writtenText).not.toContain('sk-')
  })

  it('aborts promptly with SIGKILL, rejects timeouts, enforces PCM byte limits, and rejects non-win32', async () => {
    await expect(
      synthesizeWindowsLocalSpeech('hello', new AbortController().signal, { platform: 'linux' }),
    ).rejects.toThrow('win32')

    let activeChild: FakeLocalTtsChild | undefined
    const controller = new AbortController()
    const abortPromise = synthesizeWindowsLocalSpeech('取消测试', controller.signal, {
      platform: 'win32',
      spawnProcess: () => {
        activeChild = new FakeLocalTtsChild()
        return activeChild
      },
    })
    controller.abort(new Error('cancelled by test'))
    await expect(abortPromise).rejects.toThrow('cancelled by test')
    expect(activeChild?.killed).toBe(true)

    let oversizedChild: FakeLocalTtsChild | undefined
    const oversizedPromise = synthesizeWindowsLocalSpeech('过大音频测试', new AbortController().signal, {
      platform: 'win32',
      spawnProcess: () => {
        oversizedChild = new FakeLocalTtsChild((_text, self) => {
          self.stdout.write('A'.repeat(3_202_000))
        })
        return oversizedChild
      },
    })
    await expect(oversizedPromise).rejects.toThrow('too large')
    expect(oversizedChild?.killed).toBe(true)

    vi.useFakeTimers()
    let timedOutChild: FakeLocalTtsChild | undefined
    const timeoutPromise = synthesizeWindowsLocalSpeech('超时测试', new AbortController().signal, {
      platform: 'win32',
      timeoutMs: 250,
      spawnProcess: () => {
        timedOutChild = new FakeLocalTtsChild()
        return timedOutChild
      },
    })
    const timeoutCheck = expect(timeoutPromise).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(251)
    await timeoutCheck
    expect(timedOutChild?.killed).toBe(true)
  })
})

describe('avenloReminderSpeech local Windows SAPI fallback integration', () => {
  async function setupPluginWithoutApiKey(options?: {
    silent?: () => boolean
    baseUrl?: string
  }) {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-voice-local-sapi-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DASHSCOPE_API_KEY', '')

    if (options?.baseUrl !== undefined) {
      // Bypass write validation directly if testing invalid URL config in store is unnecessary;
      // use a valid file or env override for INVALID_BASE_URL test.
      await writeProviderConfig({ provider: 'aliyun', region: 'beijing' })
    }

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
      readRecord: async () => undefined,
    })
    await ctx.plugin(liveVoicePlugin)
    return { ctx, home }
  }

  it('uses real Windows SAPI PCM16 when no Bailian key is configured and serves cached hits', async () => {
    if (process.platform !== 'win32') return
    let silent = false
    const { ctx } = await setupPluginWithoutApiKey({ silent: () => silent })

    const pcm = await ctx.avenloReminderSpeech.synthesize('早安，我是本地语音兜底。', new AbortController().signal)
    expect(Buffer.isBuffer(pcm)).toBe(true)
    expect(pcm.length).toBeGreaterThan(0)
    expect(pcm.length % 2).toBe(0)

    // Repeat call hits broadcastCache and streams even-aligned PCM16 chunks.
    const stream = ctx.avenloReminderSpeech.synthesizeStream?.('早安，我是本地语音兜底。', new AbortController().signal)
    expect(stream).toBeDefined()
    const chunks: Buffer[] = []
    if (stream !== undefined) {
      for await (const chunk of stream) {
        expect(chunk.length % 2).toBe(0)
        chunks.push(chunk)
      }
    }
    expect(Buffer.concat(chunks)).toEqual(pcm)

    // Turning on companion silence rejects even when no Bailian API key is configured.
    silent = true
    await expect(
      ctx.avenloReminderSpeech.synthesize('静音拒播测试', new AbortController().signal),
    ).rejects.toThrow('silent')
  }, 25_000)

  it('aborts in-flight local SAPI fallback immediately when avenlo/silent-changed(true) fires', async () => {
    if (process.platform !== 'win32') return
    let silent = false
    const { ctx } = await setupPluginWithoutApiKey({ silent: () => silent })
    const promise = ctx.avenloReminderSpeech.synthesize('这是一句用于验证静默切换立即中断本地语音的长句子。', new AbortController().signal)
    const rejection = expect(promise).rejects.toThrow(/cancelled/i)
    silent = true
    ctx.emit('avenlo/silent-changed', true)
    await rejection
  }, 20_000)

  it('aborts running local SAPI child subprocess when avenlo/silent-changed(true) arrives mid-flight', async () => {
    if (process.platform !== 'win32') return
    let silent = false
    const { ctx } = await setupPluginWithoutApiKey({ silent: () => silent })
    const promise = ctx.avenloReminderSpeech.synthesize('这是一句较长的本地语音合成测试句子，用于在子进程合成途中验证静默信号可以立即中断子进程。', new AbortController().signal)
    const timer = setTimeout(() => {
      silent = true
      ctx.emit('avenlo/silent-changed', true)
    }, 60)
    try {
      await expect(promise).rejects.toThrow(/cancelled|silent/i)
    } finally {
      clearTimeout(timer)
    }
  }, 20_000)

  it('does NOT fall back to local SAPI when API key is set but baseUrl is invalid (INVALID_BASE_URL)', async () => {
    const { ctx } = await setupPluginWithoutApiKey()
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-valid-shape-for-config-check')
    vi.stubEnv('DASHSCOPE_BASE_URL', 'https://untrusted.example.com/v1')
    await expect(
      ctx.avenloReminderSpeech.synthesize('不应触发本地兜底', new AbortController().signal),
    ).rejects.toMatchObject({ code: 'INVALID_BASE_URL' })
  })
})
