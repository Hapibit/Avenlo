/** Windows built-in SAPI (`System.Speech`) local 24 kHz PCM16 speech fallback for broadcast & pet greetings. */
import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { cleanSpokenBroadcastText, scrubReminderSecrets } from './reminder-speech.js'

const MAX_LOCAL_TTS_AUDIO_BYTES = 2_400_000
const MAX_LOCAL_TTS_BASE64_CHARS = Math.ceil(MAX_LOCAL_TTS_AUDIO_BYTES / 3) * 4 + 1_024
const DEFAULT_LOCAL_TTS_TIMEOUT_MS = 20_000
const MAX_LOCAL_TTS_STDERR_BYTES = 2_048

const CLEAN_ENV_KEYS = [
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
] as const

/** Subprocess handle consumed by {@link synthesizeWindowsLocalSpeech}. */
export interface LocalSapiTtsChild extends EventEmitter {
  /** Standard input stream receiving scrubbed UTF-8 speech text. */
  readonly stdin: Writable
  /** Standard output stream carrying Base64-encoded 24 kHz mono PCM16 bytes. */
  readonly stdout: Readable
  /** Optional standard error stream carrying bounded diagnostic text. */
  readonly stderr?: Readable | null
  /** Whether the underlying helper process has already been terminated. */
  readonly killed?: boolean
  /**
   * Terminate the local speech subprocess immediately.
   * @param signal - Optional OS signal name or numeric exit code.
   * @returns `true` if a termination signal was dispatched.
   */
  kill(signal?: NodeJS.Signals | number): boolean
}

/** Options configuring Windows SAPI local speech synthesis and deterministic test seams. */
export interface LocalSapiTtsOptions {
  /** Platform override; defaults to `process.platform`. Non-`win32` rejects immediately. */
  readonly platform?: NodeJS.Platform
  /** Maximum subprocess runtime in milliseconds before sending `SIGKILL` (default `20000`). */
  readonly timeoutMs?: number
  /** Speech speed multiplier (`0.75`..`1.5`, default `1.0`) mapped to SAPI `Rate` (`-3`..`5`). */
  readonly speechRate?: number
  /** Optional custom child-process spawner used by unit tests. */
  readonly spawnProcess?: (script: string, env: Readonly<Record<string, string>>) => LocalSapiTtsChild
}

function buildCleanLocalTtsEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of CLEAN_ENV_KEYS) {
    const value = sourceEnv[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      env[key] = value
    }
  }
  return env
}

function toSapiRate(speechRate: number | undefined): number {
  if (speechRate === undefined || !Number.isFinite(speechRate)) return 0
  const clamped = Math.max(0.75, Math.min(1.5, speechRate))
  return Math.max(-3, Math.min(5, Math.round((clamped - 1) * 10)))
}

/**
 * Build the PowerShell script that synthesizes UTF-8 text read from `stdin` into 24 kHz mono PCM16
 * using Windows `System.Speech.Synthesis.SpeechSynthesizer` and writes Base64 bytes to `stdout`.
 * @param speechRate - Optional speech speed multiplier (`0.75`..`1.5`).
 * @returns PowerShell command script passed to `-Command`.
 */
export function buildWindowsLocalTtsScript(speechRate?: number): string {
  const sapiRate = toSapiRate(speechRate)
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$text = [Console]::In.ReadToEnd()',
    'if ([string]::IsNullOrWhiteSpace($text)) { throw "Local speech text is empty" }',
    'Add-Type -AssemblyName System.Speech',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `$synth.Rate = ${String(sapiRate)}`,
    '$ms = New-Object System.IO.MemoryStream',
    'try {',
    '  if ($text -match "[\\u4e00-\\u9fff]") {',
    '    $zhVoice = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like "zh*" } | Select-Object -First 1',
    '    if ($null -ne $zhVoice) { $synth.SelectVoice($zhVoice.VoiceInfo.Name) }',
    '  }',
    '  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)',
    '  $synth.SetOutputToAudioStream($ms, $fmt)',
    '  $synth.Speak($text)',
    '  [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
    '  [Console]::Out.Flush()',
    '} finally {',
    '  $synth.Dispose()',
    '  $ms.Dispose()',
    '}',
  ].join('\n')
}

function defaultSpawnLocalTts(script: string, env: Readonly<Record<string, string>>): LocalSapiTtsChild {
  return spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
}

function decodePcmBase64(stdout: string): Buffer {
  const clean = stdout.replace(/\s+/gu, '')
  if (clean.length === 0 || !/^[A-Za-z0-9+/]+=*$/u.test(clean)) {
    throw new Error('Windows local TTS returned invalid Base64 audio')
  }
  const pcm = Buffer.from(clean, 'base64')
  if (pcm.length === 0 || pcm.length > MAX_LOCAL_TTS_AUDIO_BYTES || pcm.length % 2 !== 0) {
    throw new Error('Windows local TTS returned empty or malformed PCM16 audio')
  }
  return pcm
}

/**
 * Synthesize short broadcast speech into 24 kHz mono PCM16 bytes using Windows built-in SAPI (`System.Speech`).
 * Scrubs secret tokens before piping text via `stdin`, runs with a credential-free subprocess environment,
 * and enforces bounded output and abort/timeout termination.
 * @param text - Non-empty broadcast text up to 500 characters.
 * @param signal - Cancellation signal aborting synthesis immediately.
 * @param options - Optional platform override, timeout budget, and subprocess test spawner.
 * @returns Validated even-length 24 kHz mono PCM16 audio buffer.
 */
export function synthesizeWindowsLocalSpeech(
  text: string,
  signal: AbortSignal,
  options: LocalSapiTtsOptions = {},
): Promise<Buffer> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Reminder speech cancelled'),
    )
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 500) {
    return Promise.reject(new Error('Invalid reminder text'))
  }
  const speakText = cleanSpokenBroadcastText(scrubReminderSecrets(text))
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return Promise.reject(new Error('Windows local speech synthesis is only available on win32'))
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_LOCAL_TTS_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.trunc(rawTimeout)
    : DEFAULT_LOCAL_TTS_TIMEOUT_MS
  const script = buildWindowsLocalTtsScript(options.speechRate)
  const env = buildCleanLocalTtsEnv()
  const spawner = options.spawnProcess ?? defaultSpawnLocalTts

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    let child: LocalSapiTtsChild | undefined
    const stdoutChunks: string[] = []
    let stdoutChars = 0
    let stderrText = ''

    const terminate = (): void => {
      if (child !== undefined && child.killed !== true) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Child may already have exited; nothing left to kill.
        }
      }
    }

    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: Error, shouldKill = false): void => {
      if (settled) return
      settled = true
      cleanup()
      if (shouldKill) terminate()
      reject(error)
    }

    const onAbort = (): void => {
      const reason: unknown = signal.reason
      fail(reason instanceof Error ? reason : new Error('Reminder speech cancelled'), true)
    }

    const timer = setTimeout(() => {
      fail(new Error('Windows local speech synthesis timed out'), true)
    }, timeoutMs)

    signal.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawner(script, env)
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Failed to start Windows local speech synthesis'))
      return
    }

    child.stdin.on('error', () => {
      // Child exit/close handlers report the authoritative subprocess outcome.
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (settled) return
      stdoutChars += chunk.length
      if (stdoutChars > MAX_LOCAL_TTS_BASE64_CHARS) {
        fail(new Error('Reminder audio too large'), true)
        return
      }
      stdoutChunks.push(chunk)
    })

    if (child.stderr !== undefined && child.stderr !== null) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        if (stderrText.length >= MAX_LOCAL_TTS_STDERR_BYTES) return
        const remaining = MAX_LOCAL_TTS_STDERR_BYTES - stderrText.length
        stderrText += chunk.slice(0, remaining)
      })
    }

    child.on('error', (error: Error) => {
      fail(error, true)
    })

    child.once('close', (code: number | null) => {
      if (settled) return
      if (signal.aborted) {
        onAbort()
        return
      }
      if (code !== 0) {
        const detail = stderrText.trim()
        fail(new Error(detail ? `Windows local TTS failed: ${detail}` : `Windows local TTS exited with code ${String(code)}`))
        return
      }
      try {
        const pcm = decodePcmBase64(stdoutChunks.join(''))
        settled = true
        cleanup()
        resolve(pcm)
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Windows local TTS failed'))
      }
    })

    try {
      child.stdin.end(speakText, 'utf8')
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Failed to deliver text to Windows local speech'), true)
    }
  })
}
