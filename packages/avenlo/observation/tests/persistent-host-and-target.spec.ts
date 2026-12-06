import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from '../src/index.ts'
import type { PersistentPowerShellChild } from '../src/index.ts'

class FakePowerShellProcess extends EventEmitter implements PersistentPowerShellChild {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly receivedLines: string[] = []
  killed = false
  unrefCalled = 0
  refCalled = 0
  private buffer = ''
  private readonly responder: (req: Record<string, unknown>, proc: FakePowerShellProcess) => void

  constructor(responder: (req: Record<string, unknown>, proc: FakePowerShellProcess) => void) {
    super()
    this.responder = responder
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      this.buffer += chunk
      let idx = this.buffer.indexOf('\n')
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line.length > 0) {
          this.receivedLines.push(line)
          const parsed = JSON.parse(line) as Record<string, unknown>
          this.responder(parsed, this)
        }
        idx = this.buffer.indexOf('\n')
      }
    })
  }

  sendJsonLine(payload: Record<string, unknown>): void {
    if (!this.killed) {
      this.stdout.write(`${JSON.stringify(payload)}\n`)
    }
  }

  crash(code = 1): void {
    this.killed = true
    this.emit('close', code, null)
  }

  kill(): boolean {
    if (!this.killed) {
      this.killed = true
      this.emit('close', null, 'SIGTERM')
    }
    return true
  }

  ref(): void {
    this.refCalled += 1
  }

  unref(): void {
    this.unrefCalled += 1
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('PersistentPowerShellHost (A1)', () => {
  it('compiles Win32 types once in bootstrap script and lazily reuses a single resident process across ops', async () => {
    const script = observation.buildPersistentPowerShellBootstrapScript()
    expect(script.match(/Add-Type -TypeDefinition/gu)).toHaveLength(1)
    expect(script.match(/Add-Type -AssemblyName System\.Drawing/gu)).toHaveLength(1)
    expect(script.match(/Add-Type -AssemblyName System\.Windows\.Forms/gu)).toHaveLength(1)

    const spawned: FakePowerShellProcess[] = []
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess((req, self) => {
          const id = String(req.id)
          if (req.op === 'windows') {
            self.sendJsonLine({
              id,
              ok: true,
              stdout: JSON.stringify([{ Id: 101, ProcessName: 'Code', MainWindowTitle: 'Avenlo - VS Code' }]),
            })
          } else if (req.op === 'screen') {
            self.sendJsonLine({
              id,
              ok: true,
              stdout: JSON.stringify({ ok: false, error: 'headless fixture' }),
            })
          } else if (req.op === 'act') {
            self.sendJsonLine({
              id,
              ok: true,
              receipt: { performed: 'press_key', key: 'Enter' },
            })
          }
        })
        spawned.push(proc)
        return proc
      },
    })

    // Lazy initialization: no child process until first execute call.
    expect(host.isRunning()).toBe(false)
    expect(spawned).toHaveLength(0)

    const signal = new AbortController().signal
    const winRes = await host.execute({ op: 'windows', limit: 20, scope: { kind: 'primary', label: 'screen' } }, 5000, signal)
    expect(spawned).toHaveLength(1)
    expect(host.isRunning()).toBe(true)
    expect(observation.parsePowerShellWindowsJson(winRes.stdout ?? '')).toEqual([
      { id: 101, processName: 'Code', title: 'Avenlo - VS Code' },
    ])

    const screenRes = await host.execute(
      { op: 'screen', maxDimension: 1280, scope: { kind: 'primary', label: 'screen' } },
      8000,
      signal,
    )
    expect(spawned).toHaveLength(1)
    expect(observation.parsePowerShellScreenshotJson(screenRes.stdout ?? '')).toEqual({
      ok: false,
      reason: 'headless fixture',
    })

    const actRes = await host.execute(
      { op: 'act', action: { kind: 'press_key', target: 'screen', key: 'Enter' } },
      5000,
      signal,
    )
    expect(spawned).toHaveLength(1)
    expect(actRes.receipt).toEqual({ performed: 'press_key', key: 'Enter' })

    host.dispose()
    expect(host.isRunning()).toBe(false)
    expect(spawned[0]?.killed).toBe(true)
  })

  it('recovers automatically after unexpected process exit, request timeout, or per-request AbortSignal', async () => {
    const spawned: FakePowerShellProcess[] = []
    let mode: 'crash' | 'hang' | 'ok' = 'crash'
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess((req, self) => {
          if (mode === 'crash') {
            self.crash(1)
            return
          }
          if (mode === 'hang') {
            return
          }
          self.sendJsonLine({
            id: String(req.id),
            ok: true,
            stdout: JSON.stringify([{ Id: 200, ProcessName: 'Code', MainWindowTitle: 'Recovered Window' }]),
          })
        })
        spawned.push(proc)
        return proc
      },
    })

    const signal = new AbortController().signal
    // 1. Unexpected crash rejects in-flight call and next call respawns cleanly.
    await expect(host.execute({ op: 'windows', limit: 10 }, 2000, signal)).rejects.toMatchObject({
      code: 'BACKEND_FAILED',
    })
    expect(spawned).toHaveLength(1)

    mode = 'ok'
    const afterCrash = await host.execute({ op: 'windows', limit: 10 }, 2000, signal)
    expect(spawned).toHaveLength(2)
    expect(observation.parsePowerShellWindowsJson(afterCrash.stdout ?? '')[0]?.title).toBe('Recovered Window')

    // 2. Per-request AbortSignal kills hung process while queued follower runs on a fresh process.
    mode = 'hang'
    const abortCtrl = new AbortController()
    const hungCall = host.execute({ op: 'windows', limit: 10 }, 5000, abortCtrl.signal)
    const queuedAbortCtrl = new AbortController()
    const queuedAbortedCall = host.execute({ op: 'windows', limit: 10 }, 5000, queuedAbortCtrl.signal)

    // Queued item cancelled before dispatch does not kill active process on its own.
    queuedAbortCtrl.abort(new Error('queued cancel'))
    await expect(queuedAbortedCall).rejects.toMatchObject({ code: 'ABORTED' })
    expect(spawned[1]?.killed).toBe(false)

    // Cancelling active hung request kills the stuck child process and respawns for subsequent work.
    mode = 'ok'
    const followerCall = host.execute({ op: 'windows', limit: 10 }, 5000, signal)
    abortCtrl.abort(new Error('active cancel'))
    await expect(hungCall).rejects.toMatchObject({ code: 'ABORTED' })
    expect(spawned[1]?.killed).toBe(true)

    const followerRes = await followerCall
    expect(spawned).toHaveLength(3)
    expect(observation.parsePowerShellWindowsJson(followerRes.stdout ?? '')[0]?.id).toBe(200)

    // 3. Per-request timeout terminates hung process and allows recovery.
    vi.useFakeTimers()
    mode = 'hang'
    const timedOut = host.execute({ op: 'windows', limit: 10 }, 500, signal)
    const timeoutAssertion = expect(timedOut).rejects.toMatchObject({ code: 'BACKEND_FAILED' })
    await vi.advanceTimersByTimeAsync(501)
    await timeoutAssertion
    expect(spawned[2]?.killed).toBe(true)

    host.dispose()
  })

  it('recycles the resident process after 60_000ms of inactivity with unref and disposes on plugin unload', async () => {
    vi.useFakeTimers()
    const spawned: FakePowerShellProcess[] = []
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess((req, self) => {
          self.sendJsonLine({ id: String(req.id), ok: true, stdout: '[]' })
        })
        spawned.push(proc)
        return proc
      },
    })

    await host.execute({ op: 'windows', limit: 5 }, 2000, new AbortController().signal)
    expect(host.isRunning()).toBe(true)
    expect((spawned[0]?.unrefCalled ?? 0)).toBeGreaterThan(0)

    await vi.advanceTimersByTimeAsync(observation.DEFAULT_PERSISTENT_IDLE_MS - 1)
    expect(host.isRunning()).toBe(true)

    await vi.advanceTimersByTimeAsync(2)
    expect(host.isRunning()).toBe(false)
    expect(spawned[0]?.killed).toBe(true)

    // Respawns seamlessly on subsequent demand after idle recycle.
    await host.execute({ op: 'windows', limit: 5 }, 2000, new AbortController().signal)
    expect(spawned).toHaveLength(2)
    expect(host.isRunning()).toBe(true)
    host.dispose()

    // Plugin fiber disposal invokes defaultBackend.dispose().
    vi.useRealTimers()
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    const fiber = await ctx.plugin(observation)
    const provided = ctx.get('avenloObservationBackend')
    expect(typeof provided?.dispose).toBe('function')
    const disposeSpy = vi.spyOn(provided as { dispose(): void }, 'dispose')
    await fiber.dispose()
    expect(disposeSpy).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })
})

describe('Observation target selector tightening (A2)', () => {
  const sampleWindows: readonly observation.ObservedWindow[] = [
    { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
    { id: 202, processName: 'barcode', title: 'Barcode Reader' },
    { id: 303, processName: 'xcode-helper', title: 'Xcode Build Monitor' },
    { id: 404, processName: 'chrome', title: 'Visual Studio Code Docs - Google Chrome' },
    { id: 505, processName: 'feishu.exe', title: '飞书文档 - 架构评审' },
  ]

  it('normalizes and matches structured pid:, process:, and title: selectors while keeping screen scopes intact', () => {
    expect(observation.normalizeObservationTarget(undefined)).toEqual({ key: 'screen', label: 'screen' })
    expect(observation.normalizeObservationTarget('')).toEqual({ key: 'screen', label: 'screen' })
    expect(observation.normalizeObservationTarget('SCREEN:ALL')).toEqual({ key: 'screen:all', label: 'screen:all' })
    expect(observation.normalizeObservationTarget('screen:2')).toEqual({ key: 'screen:2', label: 'screen:2' })

    expect(observation.normalizeObservationTarget('  PID:101 ')).toEqual({
      key: 'window:pid:101',
      label: 'pid:101',
    })
    expect(observation.normalizeObservationTarget('Process:Code.exe')).toEqual({
      key: 'window:process:code',
      label: 'process:Code.exe',
    })
    expect(observation.normalizeObservationTarget('TITLE:  Barcode   Reader ')).toEqual({
      key: 'window:title:barcode reader',
      label: 'title:Barcode Reader',
    })

    expect(observation.filterTargetWindows(sampleWindows, 'pid:202').map(w => w.id)).toEqual([202])
    expect(observation.filterTargetWindows(sampleWindows, 'process:Code').map(w => w.id)).toEqual([101])
    expect(observation.filterTargetWindows(sampleWindows, 'process:feishu').map(w => w.id)).toEqual([505])
    expect(observation.filterTargetWindows(sampleWindows, 'title:Barcode Reader').map(w => w.id)).toEqual([202])
    expect(observation.filterTargetWindows(sampleWindows, 'title:Barcode')).toEqual([])
    expect(observation.filterTargetWindows(sampleWindows, 'screen')).toHaveLength(sampleWindows.length)
  })

  it('rejects wildcards (*, ?) and overly broad window targets shorter than 2 characters', () => {
    const invalidTargets = [
      '*',
      '?',
      'Code*',
      'Visual?Studio',
      'pid:*',
      'pid:0',
      'pid:-5',
      'pid:abc',
      'process:*',
      'process:a',
      'process:.exe',
      'title:?',
      'title:x',
      'a',
      '9',
    ]
    for (const bad of invalidTargets) {
      expect(() => observation.normalizeObservationTarget(bad), `normalize(${bad})`).toThrow(
        expect.objectContaining({ code: 'INVALID_TARGET' }),
      )
      expect(() => observation.filterTargetWindows(sampleWindows, bad), `filter(${bad})`).toThrow(
        expect.objectContaining({ code: 'INVALID_TARGET' }),
      )
    }
  })

  it('prioritizes exact matches and enforces word boundaries on fallback queries to block substring leaks', () => {
    // 'code' matches processName 'Code' exactly -> only window 101, never 'Barcode Reader' (202) or Chrome tab (404).
    expect(observation.filterTargetWindows(sampleWindows, 'code').map(w => w.id)).toEqual([101])

    // Without exact processName match, word-boundary fallback matches 'Visual Studio Code' in 101 & 404,
    // while strictly blocking 'Barcode Reader' and 'Xcode Build Monitor'!
    const withoutCodeProcess = sampleWindows.filter(w => w.id !== 101)
    expect(observation.filterTargetWindows(withoutCodeProcess, 'code')).toEqual([
      { id: 404, processName: 'chrome', title: 'Visual Studio Code Docs - Google Chrome' },
    ])

    // Multiple occurrences in one title where first is substring ('Barcode') and second is word-bounded ('Code').
    const trickyWindows: readonly observation.ObservedWindow[] = [
      { id: 1, processName: 'reader', title: 'Barcode Reader' },
      { id: 2, processName: 'viewer', title: 'Barcode - Code Inspector' },
    ]
    expect(observation.filterTargetWindows(trickyWindows, 'code').map(w => w.id)).toEqual([2])

    // CJK multi-char title queries continue to work without requiring ASCII spaces.
    expect(observation.filterTargetWindows(sampleWindows, '飞书文档').map(w => w.id)).toEqual([505])
  })
})

describe('Windows Tier 2 desktop control opt-in & SendKeys normalization', () => {
  it('translates common key names and chords into WinForms SendKeys syntax', () => {
    expect(observation.normalizeWindowsSendKey('Enter')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('Escape')).toBe('{ESC}')
    expect(observation.normalizeWindowsSendKey('Tab')).toBe('{TAB}')
    expect(observation.normalizeWindowsSendKey('Ctrl+S')).toBe('^s')
    expect(observation.normalizeWindowsSendKey('Ctrl+Shift+P')).toBe('^+p')
    expect(observation.normalizeWindowsSendKey('Alt+F4')).toBe('%{F4}')
    expect(observation.normalizeWindowsSendKey('ArrowDown')).toBe('{DOWN}')
    expect(observation.normalizeWindowsSendKey('{ENTER}')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('+')).toBe('{+}')
    expect(observation.normalizeWindowsSendKey('Ctrl++')).toBe('^{+}')
    expect(observation.normalizeWindowsSendKey('foo[bar]')).toBe('foo{[}bar{]}')
  })

  it('includes normalized sendKey on PersistentPowerShellHost press_key commands and bracket escaping in Invoke-AvenloAct', async () => {
    const script = observation.buildPersistentPowerShellBootstrapScript()
    expect(script).toContain('([+^%~(){}\\[\\]])')
    expect(script).toContain('$act.sendKey')

    const spawned: FakePowerShellProcess[] = []
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess((req, self) => {
          self.sendJsonLine({
            id: String(req.id),
            ok: true,
            receipt: { performed: 'press_key', key: 'Enter' },
          })
        })
        spawned.push(proc)
        return proc
      },
    })

    const res = await host.execute(
      { op: 'act', action: { kind: 'press_key', target: 'screen', key: 'Enter' } },
      5000,
      new AbortController().signal,
    )
    expect(res.receipt).toEqual({ performed: 'press_key', key: 'Enter' })
    const sent = JSON.parse(spawned[0]!.receivedLines[0]!) as {
      readonly op: string
      readonly action: { readonly kind: string; readonly key: string; readonly sendKey?: string }
    }
    expect(sent.op).toBe('act')
    expect(sent.action.key).toBe('Enter')
    expect(sent.action.sendKey).toBe('{ENTER}')
    host.dispose()
  })

  it('exposes performAction only when enableControl is true on win32 and preserves default read-only contract', () => {
    const defaultWin32 = observation.createLocalObservationBackend({ platform: 'win32' })
    expect('performAction' in defaultWin32).toBe(false)
    defaultWin32.dispose?.()

    const enabledWin32 = observation.createLocalObservationBackend({ platform: 'win32', enableControl: true })
    expect('performAction' in enabledWin32).toBe(true)
    expect(typeof enabledWin32.performAction).toBe('function')
    enabledWin32.dispose?.()

    const enabledLinux = observation.createLocalObservationBackend({ platform: 'linux', enableControl: true })
    expect('performAction' in enabledLinux).toBe(false)
    enabledLinux.dispose?.()
  })

  it('keeps strict Tier-2 userQuestions confirmation mandatory when enableControl is true', async () => {
    if (process.platform !== 'win32') return
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)
      const asked: AskUserQuestionItem[] = []
      ctx.on('user-questions/request', async (request) => {
        for (const question of request.questions) asked.push(question)
        return {
          answers: request.questions.map(question => ({
            id: question.id,
            selected: [observation.DENY_LABEL],
          })),
        }
      })

      await ctx.plugin(observation, { enableControl: true })
      const backend = ctx.get('avenloObservationBackend')
      expect(typeof backend?.performAction).toBe('function')

      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('obs-ctrl-1'), { provider: 'mock', model: 'mock' })
      expect(agent.ctx.tools.get('avenlo_observe_act', agent)).toBeDefined()

      const result = await ctx.tools.execute({
        name: 'avenlo_observe_act',
        callId: ToolCallId('call-obs-ctrl-deny'),
        arguments: { action: 'press_key', target: 'screen', key: 'Enter' },
        agent,
        signal: new AbortController().signal,
      })
      expect(asked).toHaveLength(1)
      expect(result.isError).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces PrimaryScreen.Bounds.Contains inside Invoke-AvenloAct click, double_click, and scroll branches when -not $hasTargetPid', () => {
    const script = observation.buildPersistentPowerShellBootstrapScript()
    const actStart = script.indexOf('function Invoke-AvenloAct')
    expect(actStart).toBeGreaterThan(-1)
    const actBody = script.slice(actStart)

    const clickIdx = actBody.indexOf('if ($kind -eq "click")')
    const dblClickIdx = actBody.indexOf('if ($kind -eq "double_click")')
    const scrollIdx = actBody.indexOf('if ($kind -eq "scroll")')
    const endIdx = actBody.indexOf('if ($kind -eq "type_text")')
    expect(clickIdx).toBeGreaterThan(-1)
    expect(dblClickIdx).toBeGreaterThan(clickIdx)
    expect(scrollIdx).toBeGreaterThan(dblClickIdx)
    expect(endIdx).toBeGreaterThan(scrollIdx)

    const clickBranch = actBody.slice(clickIdx, dblClickIdx)
    const dblClickBranch = actBody.slice(dblClickIdx, scrollIdx)
    const scrollBranch = actBody.slice(scrollIdx, endIdx)
    expect(clickBranch).toContain('if ($hasTargetPid)')
    expect(clickBranch).toContain('[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($x, $y)')
    expect(dblClickBranch).toContain('if ($hasTargetPid)')
    expect(dblClickBranch).toContain('[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($x, $y)')
    expect(scrollBranch).toContain('elseif ($hasCoords)')
    expect(scrollBranch).toContain('[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($sx, $sy)')
  })

  it('rejects malformed or abusive SendKeys brace repeat counts outside 1..10 while allowing bounded repeats', async () => {
    expect(observation.normalizeWindowsSendKey('{ENTER}')).toBe('{ENTER}')
    expect(observation.normalizeWindowsSendKey('{ENTER 1}')).toBe('{ENTER 1}')
    expect(observation.normalizeWindowsSendKey('{ENTER 10}')).toBe('{ENTER 10}')
    expect(observation.normalizeWindowsSendKey('ctrl+{ENTER 3}')).toBe('^{ENTER 3}')
    expect(observation.normalizeWindowsSendKey('^{TAB 2}')).toBe('^{TAB 2}')

    for (const invalid of ['{ENTER 999999}', 'ctrl+{ENTER 999999}', '^{ENTER 999999}', '{ENTER 0}', '{ENTER -2}', '{ENTER 11}', '{ENTER abc}', '{ }']) {
      expect(() => observation.normalizeWindowsSendKey(invalid)).toThrow(observation.ObservationError)
    }

    const spawned: FakePowerShellProcess[] = []
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess(() => {})
        spawned.push(proc)
        return proc
      },
    })
    await expect(
      host.execute(
        {
          op: 'act',
          action: { kind: 'press_key', target: 'screen', key: '{ENTER 999999}' },
        },
        5000,
        new AbortController().signal,
      ),
    ).rejects.toThrow(observation.ObservationError)
    expect(spawned).toHaveLength(0)
    host.dispose()
  })

  it('recycles the persistent PowerShell host immediately after uia_timeout so leaked STA threads never persist across queries', async () => {
    const spawned: FakePowerShellProcess[] = []
    const host = new observation.PersistentPowerShellHost({
      spawnProcess: () => {
        const proc = new FakePowerShellProcess((req, self) => {
          const id = String(req.id)
          if (req.op === 'uia') {
            self.sendJsonLine({
              id,
              ok: true,
              stdout: JSON.stringify({
                windowTitle: 'Slow Window',
                processName: 'slow',
                pid: 4242,
                coordinateSpace: 'screen',
                truncated: true,
                visitedCount: 0,
                elapsedMs: 2505,
                elements: [],
                omittedReason: 'uia_timeout',
              }),
            })
            return
          }
          self.sendJsonLine({
            id,
            ok: true,
            stdout: JSON.stringify([{ Id: 101, ProcessName: 'Code', MainWindowTitle: 'VS Code' }]),
          })
        })
        spawned.push(proc)
        return proc
      },
    })

    const signal = new AbortController().signal
    const uiaPromise = host.execute(
      { op: 'uia', scope: { kind: 'primary', label: 'screen' } },
      5000,
      signal,
    )
    const queuedWindowsPromise = host.execute(
      { op: 'windows', limit: 10, scope: { kind: 'primary', label: 'screen' } },
      5000,
      signal,
    )

    const [uiaResp, winResp] = await Promise.all([uiaPromise, queuedWindowsPromise])
    expect(observation.parsePowerShellUiTreeJson(uiaResp.stdout ?? '').omittedReason).toBe('uia_timeout')
    expect(JSON.parse(winResp.stdout ?? '[]')).toHaveLength(1)
    expect(spawned).toHaveLength(2)
    expect(spawned[0]?.killed).toBe(true)
    expect(spawned[1]?.killed).toBe(false)

    // Subsequent single uia_timeout without queued callers leaves host.isRunning() === false synchronously on resolution.
    const soloTimeoutResp = await host.execute(
      { op: 'uia', scope: { kind: 'primary', label: 'screen' } },
      5000,
      signal,
    )
    expect(observation.parsePowerShellUiTreeJson(soloTimeoutResp.stdout ?? '').omittedReason).toBe('uia_timeout')
    expect(spawned[1]?.killed).toBe(true)
    expect(host.isRunning()).toBe(false)
    host.dispose()
  })
})
