import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { LocalSapiTtsChild } from '../src/local-sapi-tts.ts'
import {
  PersistentSapiTtsHost,
  buildPersistentWindowsLocalTtsScript,
  buildWindowsLocalTtsScript,
  disposeWindowsLocalSpeechHost,
  synthesizeWindowsLocalSpeech,
} from '../src/local-sapi-tts.ts'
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

interface FakePersistentRequest {
  readonly id: string
  readonly text: string
  readonly rate: number
}

class FakePersistentSapiChild extends EventEmitter implements LocalSapiTtsChild {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  readonly killSignals: (NodeJS.Signals | number | undefined)[] = []
  readonly requests: FakePersistentRequest[] = []
  private lineBuffer = ''

  constructor(
    private readonly onRequest?: (req: FakePersistentRequest, child: FakePersistentSapiChild) => void,
  ) {
    super()
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      this.lineBuffer += chunk
      let idx = this.lineBuffer.indexOf('\n')
      while (idx !== -1) {
        const rawLine = this.lineBuffer.slice(0, idx).replace(/\r$/u, '')
        this.lineBuffer = this.lineBuffer.slice(idx + 1)
        if (rawLine.trim().length > 0) {
          const parsed: unknown = JSON.parse(rawLine)
          if (typeof parsed === 'object' && parsed !== null) {
            const id: unknown = Reflect.get(parsed, 'id')
            const text: unknown = Reflect.get(parsed, 'text')
            const rate: unknown = Reflect.get(parsed, 'rate')
            if (typeof id === 'string' && typeof text === 'string' && typeof rate === 'number') {
              const req: FakePersistentRequest = { id, text, rate }
              this.requests.push(req)
              this.onRequest?.(req, this)
            }
          }
        }
        idx = this.lineBuffer.indexOf('\n')
      }
    })
  }

  respondOk(id: string, pcm: Buffer): void {
    this.stdout.write(`${JSON.stringify({ id, ok: true, pcmBase64: pcm.toString('base64') })}\n`)
  }

  respondError(id: string, error: string): void {
    this.stdout.write(`${JSON.stringify({ id, ok: false, error })}\n`)
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal)
    if (!this.killed) {
      this.killed = true
      this.emit('close', null, signal ?? 'SIGTERM')
    }
    return true
  }
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  disposeWindowsLocalSpeechHost()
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

describe('PersistentSapiTtsHost warm NDJSON host & lifecycle', () => {
  it('builds a persistent NDJSON PowerShell script that initializes SpeechSynthesizer once outside the loop', () => {
    const script = buildPersistentWindowsLocalTtsScript()
    expect(script).toContain('Add-Type -AssemblyName System.Speech')
    expect(script).toContain('New-Object System.Speech.Synthesis.SpeechSynthesizer')
    expect(script).toContain('[Console]::In.ReadLine()')
    expect(script).toContain('ConvertFrom-Json')
    expect(script).toContain('SpeechAudioFormatInfo(24000')
    expect(script).toContain('$synth.Rate = $rate')
    expect(script).toContain('pcmBase64')
    expect(script).toContain('$synth.Dispose()')
    expect(script.indexOf('New-Object System.Speech.Synthesis.SpeechSynthesizer'))
      .toBeLessThan(script.indexOf('[Console]::In.ReadLine()'))
  })

  it('reuses ONE warm host process across sequential and concurrent utterances, scrubs secrets, and keeps clean env', async () => {
    vi.stubEnv('DASHSCOPE_API_KEY', 'sk-secret-must-never-reach-persistent-host')
    let spawnCount = 0
    let capturedScript = ''
    let capturedEnv: Readonly<Record<string, string>> = {}
    const children: FakePersistentSapiChild[] = []
    const deferredReplies: (() => void)[] = []

    const spawner = (script: string, env: Readonly<Record<string, string>>): LocalSapiTtsChild => {
      spawnCount += 1
      capturedScript = script
      capturedEnv = env
      const child = new FakePersistentSapiChild((req, self) => {
        const tag = req.text.length & 0xff
        const pcm = Buffer.from([tag, req.rate & 0xff, 0x10, 0x20])
        if (req.text.startsWith('async-')) {
          deferredReplies.push(() => {
            // Split response across chunks to verify incremental NDJSON line assembly.
            const raw = `${JSON.stringify({ id: req.id, ok: true, pcmBase64: pcm.toString('base64') })}\r\n`
            const mid = Math.floor(raw.length / 2)
            self.stdout.write(raw.slice(0, mid))
            self.stdout.write(raw.slice(mid))
          })
          return
        }
        self.respondOk(req.id, pcm)
      })
      children.push(child)
      return child
    }

    const first = await synthesizeWindowsLocalSpeech(
      '早安 sk-abcdefghijkl123456 喝水啦',
      new AbortController().signal,
      { platform: 'win32', spawnPersistentProcess: spawner },
    )
    const second = await synthesizeWindowsLocalSpeech(
      '第二句继续复用暖进程',
      new AbortController().signal,
      { platform: 'win32', spawnPersistentProcess: spawner },
    )

    expect(spawnCount).toBe(1)
    expect(capturedScript).toContain('[Console]::In.ReadLine()')
    expect(capturedEnv).not.toHaveProperty('DASHSCOPE_API_KEY')
    expect(children[0]?.requests.map(item => item.text)).toEqual([
      '早安 喝水啦',
      '第二句继续复用暖进程',
    ])
    expect(first).toEqual(Buffer.from(['早安 喝水啦'.length & 0xff, 0, 0x10, 0x20]))
    expect(second).toEqual(Buffer.from(['第二句继续复用暖进程'.length & 0xff, 0, 0x10, 0x20]))

    // Concurrent calls serialize in strict FIFO order on the same single warm host.
    const abortMiddle = new AbortController()
    const p1 = synthesizeWindowsLocalSpeech('async-1', new AbortController().signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })
    const p2 = synthesizeWindowsLocalSpeech('async-2-cancelled-in-queue', abortMiddle.signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })
    const p3 = synthesizeWindowsLocalSpeech('async-3', new AbortController().signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })

    // Only async-1 has been dispatched to the warm child while async-2 and async-3 wait in queue.
    expect(deferredReplies).toHaveLength(1)
    expect(spawnCount).toBe(1)

    // Aborting a queued utterance rejects only that call without killing the active warm host.
    abortMiddle.abort(new Error('queued cancelled'))
    await expect(p2).rejects.toThrow('queued cancelled')
    expect(children[0]?.killed).toBe(false)

    // Complete async-1; async-3 dispatches next on the same warm host.
    deferredReplies.shift()?.()
    const r1 = await p1
    expect(r1).toEqual(Buffer.from(['async-1'.length & 0xff, 0, 0x10, 0x20]))
    expect(deferredReplies).toHaveLength(1)

    deferredReplies.shift()?.()
    const r3 = await p3
    expect(r3).toEqual(Buffer.from(['async-3'.length & 0xff, 0, 0x10, 0x20]))
    expect(spawnCount).toBe(1)
    expect(children[0]?.requests.map(item => item.text)).toEqual([
      '早安 喝水啦',
      '第二句继续复用暖进程',
      'async-1',
      'async-3',
    ])
  })

  it('maps per-request speechRate cleanly to SAPI Rate on a single warm host', async () => {
    let spawnCount = 0
    const receivedRates: number[] = []
    const spawner = (): LocalSapiTtsChild => {
      spawnCount += 1
      return new FakePersistentSapiChild((req, self) => {
        receivedRates.push(req.rate)
        self.respondOk(req.id, Buffer.from([0x01, 0x02]))
      })
    }

    const cases: readonly { readonly speechRate?: number; readonly expectedRate: number }[] = [
      { expectedRate: 0 },
      { speechRate: 0.75, expectedRate: -2 },
      { speechRate: 0.5, expectedRate: -2 },
      { speechRate: 0.9, expectedRate: -1 },
      { speechRate: 1.0, expectedRate: 0 },
      { speechRate: 1.2, expectedRate: 2 },
      { speechRate: 1.5, expectedRate: 5 },
      { speechRate: 2.5, expectedRate: 5 },
    ]

    for (const entry of cases) {
      await synthesizeWindowsLocalSpeech('语速测试', new AbortController().signal, {
        platform: 'win32',
        spawnPersistentProcess: spawner,
        ...(entry.speechRate !== undefined ? { speechRate: entry.speechRate } : {}),
      })
    }

    expect(spawnCount).toBe(1)
    expect(receivedRates).toEqual(cases.map(entry => entry.expectedRate))
  })

  it('kills a stuck warm host on abort or timeout and transparently spawns a clean replacement on the next call', async () => {
    let spawnCount = 0
    const children: FakePersistentSapiChild[] = []
    const samplePcm = Buffer.from([0x21, 0x22, 0x23, 0x24])

    const spawner = (): LocalSapiTtsChild => {
      spawnCount += 1
      const currentSpawn = spawnCount
      const child = new FakePersistentSapiChild((req, self) => {
        if (req.text.startsWith('hang-')) {
          return
        }
        self.respondOk(req.id, Buffer.concat([Buffer.from([currentSpawn, 0x00]), samplePcm]))
      })
      children.push(child)
      return child
    }

    // 1. Mid-flight abort kills host #1 and unblocks queued next call on host #2.
    const abortCtrl = new AbortController()
    const hungAbort = synthesizeWindowsLocalSpeech('hang-abort', abortCtrl.signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })
    const queuedAfterAbort = synthesizeWindowsLocalSpeech('recover-after-abort', new AbortController().signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })

    abortCtrl.abort(new Error('aborted stuck synthesis'))
    await expect(hungAbort).rejects.toThrow('aborted stuck synthesis')
    expect(children[0]?.killed).toBe(true)
    expect(children[0]?.killSignals).toContain('SIGKILL')

    const recoveredA = await queuedAfterAbort
    expect(spawnCount).toBe(2)
    expect(recoveredA).toEqual(Buffer.concat([Buffer.from([2, 0x00]), samplePcm]))
    expect(children[1]?.killed).toBe(false)

    // 2. Per-request timeout kills host #2 and next call transparently spawns host #3.
    vi.useFakeTimers()
    const hungTimeout = synthesizeWindowsLocalSpeech('hang-timeout', new AbortController().signal, {
      platform: 'win32',
      timeoutMs: 300,
      spawnPersistentProcess: spawner,
    })
    const timeoutExpectation = expect(hungTimeout).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(301)
    await timeoutExpectation
    expect(children[1]?.killed).toBe(true)

    const recoveredB = await synthesizeWindowsLocalSpeech('recover-after-timeout', new AbortController().signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })
    expect(spawnCount).toBe(3)
    expect(recoveredB).toEqual(Buffer.concat([Buffer.from([3, 0x00]), samplePcm]))
  })

  it('recycles the warm host on idle timeout and terminates immediately on disposeWindowsLocalSpeechHost()', async () => {
    vi.useFakeTimers()
    let spawnCount = 0
    const children: FakePersistentSapiChild[] = []
    const spawner = (): LocalSapiTtsChild => {
      spawnCount += 1
      const child = new FakePersistentSapiChild((req, self) => {
        if (req.text === 'hold-open') return
        self.respondOk(req.id, Buffer.from([0x0a, 0x0b]))
      })
      children.push(child)
      return child
    }

    await synthesizeWindowsLocalSpeech('第一句', new AbortController().signal, {
      platform: 'win32',
      idleTimeoutMs: 1_000,
      spawnPersistentProcess: spawner,
    })
    expect(spawnCount).toBe(1)
    expect(children[0]?.killed).toBe(false)

    // Activity before idle timeout resets the timer and keeps the same warm host alive.
    await vi.advanceTimersByTimeAsync(600)
    expect(children[0]?.killed).toBe(false)
    await synthesizeWindowsLocalSpeech('续命第二句', new AbortController().signal, {
      platform: 'win32',
      idleTimeoutMs: 1_000,
      spawnPersistentProcess: spawner,
    })
    expect(spawnCount).toBe(1)

    await vi.advanceTimersByTimeAsync(600)
    expect(children[0]?.killed).toBe(false)

    // Remaining 400ms elapses -> idle shutdown terminates host #1 cleanly.
    await vi.advanceTimersByTimeAsync(401)
    expect(children[0]?.killed).toBe(true)

    // Next call spawns host #2 cleanly, then explicit dispose terminates host #2 immediately.
    await synthesizeWindowsLocalSpeech('空闲后重建', new AbortController().signal, {
      platform: 'win32',
      idleTimeoutMs: 1_000,
      spawnPersistentProcess: spawner,
    })
    expect(spawnCount).toBe(2)
    expect(children[1]?.killed).toBe(false)

    disposeWindowsLocalSpeechHost()
    expect(children[1]?.killed).toBe(true)

    // Explicit disposal while a call is in-flight rejects pending calls and kills the host.
    const inFlight = synthesizeWindowsLocalSpeech('hold-open', new AbortController().signal, {
      platform: 'win32',
      idleTimeoutMs: 1_000,
      spawnPersistentProcess: spawner,
    })
    const queued = synthesizeWindowsLocalSpeech('queued-behind-hold', new AbortController().signal, {
      platform: 'win32',
      idleTimeoutMs: 1_000,
      spawnPersistentProcess: spawner,
    })
    expect(spawnCount).toBe(3)

    disposeWindowsLocalSpeechHost()
    await expect(inFlight).rejects.toThrow('disposed')
    await expect(queued).rejects.toThrow('disposed')
    expect(children[2]?.killed).toBe(true)
  })

  it('fails closed and recycles the host on malformed, mismatched, oversized, or erroring responses', async () => {
    let spawnCount = 0
    const children: FakePersistentSapiChild[] = []
    const okPcm = Buffer.from([0x31, 0x32, 0x33, 0x34])

    const host = new PersistentSapiTtsHost({
      platform: 'win32',
      spawnProcess: () => {
        spawnCount += 1
        const child = new FakePersistentSapiChild((req, self) => {
          switch (req.text) {
            case 'malformed-json':
              self.stdout.write('{not valid json\n')
              return
            case 'mismatched-id':
              self.stdout.write(`${JSON.stringify({ id: 'wrong-id', ok: true, pcmBase64: okPcm.toString('base64') })}\n`)
              return
            case 'oversized-stream':
              self.stdout.write('A'.repeat(3_202_000))
              return
            case 'oversized-pcm': {
              const hugeBase64 = Buffer.alloc(2_400_002).toString('base64')
              self.stdout.write(`${JSON.stringify({ id: req.id, ok: true, pcmBase64: hugeBase64 })}\n`)
              return
            }
            case 'odd-pcm':
              self.stdout.write(`${JSON.stringify({ id: req.id, ok: true, pcmBase64: Buffer.from([0x01, 0x02, 0x03]).toString('base64') })}\n`)
              return
            case 'sapi-error':
              self.respondError(req.id, 'COM synthesizer unavailable')
              return
            case 'crash-exit':
              self.stderr.write('powershell fatal crash')
              self.emit('close', 1, null)
              return
            default:
              self.respondOk(req.id, okPcm)
          }
        })
        children.push(child)
        return child
      },
    })
    cleanups.push(() => { host.dispose() })

    await expect(host.synthesize('malformed-json', new AbortController().signal)).rejects.toThrow(/malformed/i)
    expect(children[0]?.killed).toBe(true)

    await expect(host.synthesize('mismatched-id', new AbortController().signal)).rejects.toThrow(/mismatched/i)
    expect(children[1]?.killed).toBe(true)

    await expect(host.synthesize('oversized-stream', new AbortController().signal)).rejects.toThrow(/too large/i)
    expect(children[2]?.killed).toBe(true)

    await expect(host.synthesize('oversized-pcm', new AbortController().signal)).rejects.toThrow(/too large/i)
    expect(children[3]?.killed).toBe(true)

    await expect(host.synthesize('odd-pcm', new AbortController().signal)).rejects.toThrow(/malformed PCM16/i)
    expect(children[4]?.killed).toBe(true)

    await expect(host.synthesize('sapi-error', new AbortController().signal)).rejects.toThrow('COM synthesizer unavailable')
    expect(children[5]?.killed).toBe(true)

    await expect(host.synthesize('crash-exit', new AbortController().signal)).rejects.toThrow('powershell fatal crash')

    // Host recovers cleanly after all failure modes and reuses the new warm process.
    const recovered1 = await host.synthesize('healthy-1', new AbortController().signal)
    const recovered2 = await host.synthesize('healthy-2', new AbortController().signal)
    expect(recovered1).toEqual(okPcm)
    expect(recovered2).toEqual(okPcm)
    expect(spawnCount).toBe(8)
    expect(children[7]?.killed).toBe(false)
  })

  it('disposes the warm persistent SAPI host automatically when the voice plugin disposes', async () => {
    const children: FakePersistentSapiChild[] = []
    const spawner = (): LocalSapiTtsChild => {
      const child = new FakePersistentSapiChild((req, self) => {
        self.respondOk(req.id, Buffer.from([0x04, 0x05]))
      })
      children.push(child)
      return child
    }

    const ctx = new Context()
    provideOwnerAdmission(ctx)
    ctx.provide('agents', { roots: () => [] })
    ctx.provide('commands', { register: () => () => {} })
    ctx.provide('sessions', {})
    ctx.provide('credentials', {
      resolve: async () => undefined,
      readRecord: async () => undefined,
    })
    await ctx.plugin(liveVoicePlugin)

    await synthesizeWindowsLocalSpeech('插件生命周期测试', new AbortController().signal, {
      platform: 'win32',
      spawnPersistentProcess: spawner,
    })
    expect(children).toHaveLength(1)
    expect(children[0]?.killed).toBe(false)

    await ctx.fiber.dispose()
    expect(children[0]?.killed).toBe(true)
  })

  it('reuses a real warm Windows SAPI PowerShell host directly across Chinese/English utterances and disposes cleanly', async () => {
    if (process.platform !== 'win32') return

    const host = new PersistentSapiTtsHost()
    cleanups.push(() => { host.dispose() })

    const first = await host.synthesize('早安，暖机第一句。', new AbortController().signal, {
      speechRate: 1.0,
    })
    const tSecondStart = performance.now()
    const second = await host.synthesize('Hello from warm SAPI host.', new AbortController().signal, {
      speechRate: 1.2,
    })
    const warmElapsedMs = performance.now() - tSecondStart

    expect(Buffer.isBuffer(first)).toBe(true)
    expect(first.length).toBeGreaterThan(0)
    expect(first.length % 2).toBe(0)
    expect(Buffer.isBuffer(second)).toBe(true)
    expect(second.length).toBeGreaterThan(0)
    expect(second.length % 2).toBe(0)
    expect(warmElapsedMs).toBeLessThan(10_000)

    host.dispose()
  }, 25_000)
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
    vi.stubEnv('AI_DASHSCOPE_API_KEY', '')
    vi.stubEnv('QWEN_API_KEY', '')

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
