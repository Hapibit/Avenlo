/** Windows built-in SAPI (`System.Speech`) local 24 kHz PCM16 speech fallback for broadcast & pet greetings. */
import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { asPlainRecord } from './host-utils.js'
import { cleanSpokenBroadcastText, scrubReminderSecrets } from './reminder-speech.js'

const MAX_LOCAL_TTS_AUDIO_BYTES = 2_400_000
const MAX_LOCAL_TTS_BASE64_CHARS = Math.ceil(MAX_LOCAL_TTS_AUDIO_BYTES / 3) * 4 + 1_024
const DEFAULT_LOCAL_TTS_TIMEOUT_MS = 20_000
const DEFAULT_LOCAL_TTS_IDLE_TIMEOUT_MS = 60_000
const MAX_LOCAL_TTS_STDERR_BYTES = 2_048
const MIN_FALLBACK_BUDGET_MS = 500

const CLEAN_ENV_KEYS = ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA'] as const
const NON_FALLBACK_SAPI_ERRORS = new Set([
  'Windows local speech synthesis timed out',
  'Reminder audio too large',
  'Windows local speech host disposed',
  'Reminder speech cancelled',
  'Invalid reminder text',
  'Reminder speech blocked sensitive credential',
])

function toSapiError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback)
}

function killSapiChildSafely(child: LocalSapiTtsChild | undefined, signal?: NodeJS.Signals): void {
  if (child === undefined || child.killed === true) return
  try { child.kill(signal) } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code !== 'ESRCH' && code !== 'EPERM') console.warn('[avenlo-voice] local SAPI child kill failed:', error)
  }
}

/** Custom child-process spawner signature accepted by local Windows SAPI synthesis seams. */
export type LocalSapiTtsSpawner = (
  script: string,
  env: Readonly<Record<string, string>>,
) => LocalSapiTtsChild

/** Subprocess handle consumed by {@link synthesizeWindowsLocalSpeech} and {@link PersistentSapiTtsHost}. */
export interface LocalSapiTtsChild extends EventEmitter {
  /** Standard input stream receiving scrubbed UTF-8 speech text or NDJSON requests. */
  readonly stdin: Writable
  /** Standard output stream carrying Base64 PCM16 bytes or NDJSON responses. */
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
  /** Optional custom one-shot child-process spawner used by legacy unit tests. */
  readonly spawnProcess?: LocalSapiTtsSpawner
  /** Optional custom persistent NDJSON child-process spawner used by unit tests. */
  readonly spawnPersistentProcess?: LocalSapiTtsSpawner
  /** Idle shutdown timeout in milliseconds for the persistent host (default `60000`). */
  readonly idleTimeoutMs?: number
}

/** Configuration for {@link PersistentSapiTtsHost}. */
export interface PersistentSapiTtsHostOptions {
  /** Platform override; defaults to `process.platform`. Non-`win32` rejects immediately. */
  readonly platform?: NodeJS.Platform
  /** Default per-request synthesis timeout in milliseconds (default `20000`). */
  readonly timeoutMs?: number
  /** Idle shutdown timeout in milliseconds before recycling the warm host (default `60000`). */
  readonly idleTimeoutMs?: number
  /** Optional custom persistent child-process spawner used by unit tests. */
  readonly spawnProcess?: LocalSapiTtsSpawner
  /** Optional source environment map filtered through the clean allowlist (default `process.env`). */
  readonly sourceEnv?: NodeJS.ProcessEnv
}

/** Per-utterance options accepted by {@link PersistentSapiTtsHost.synthesize}. */
export interface PersistentSapiTtsRequestOptions {
  /** Platform override; defaults to the host's configured platform or `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Maximum synthesis runtime in milliseconds before killing and recycling the host. */
  readonly timeoutMs?: number
  /** Speech speed multiplier (`0.75`..`1.5`, default `1.0`) mapped to SAPI `Rate` (`-3`..`5`). */
  readonly speechRate?: number
}

function buildCleanLocalTtsEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of CLEAN_ENV_KEYS) {
    const value = sourceEnv[key]
    if (typeof value === 'string' && value.trim().length > 0) env[key] = value
  }
  return env
}

function toSapiRate(speechRate: number | undefined): number {
  if (speechRate === undefined || !Number.isFinite(speechRate)) return 0
  return Math.max(-3, Math.min(5, Math.round((Math.max(0.75, Math.min(1.5, speechRate)) - 1) * 10)))
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  return toSapiError(signal.reason, 'Reminder speech cancelled')
}

function setHandleRef(handle: object | null | undefined, keepAlive: boolean): void {
  if (handle === null || handle === undefined) return
  const method: unknown = Reflect.get(handle, keepAlive ? 'ref' : 'unref')
  if (typeof method === 'function') Reflect.apply(method, handle, [])
}

const ZH_VOICE_QUERY_PS = '$zhVoice = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like "zh*" } | Select-Object -First 1'

function buildSapiScriptPreamble(persistent: boolean): string[] {
  return [
    '$ErrorActionPreference = "Stop"',
    ...(persistent
      ? ['$ProgressPreference = "SilentlyContinue"', '$WarningPreference = "SilentlyContinue"', '$InformationPreference = "SilentlyContinue"', '$VerbosePreference = "SilentlyContinue"']
      : []),
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'Add-Type -AssemblyName System.Speech',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(24000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)',
  ]
}

function attachSapiStderr(
  child: LocalSapiTtsChild,
  append: (text: string) => void,
  currentLen: () => number,
  guard: () => boolean = () => true,
): void {
  if (child.stderr === undefined || child.stderr === null) return
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    if (!guard()) return
    const cur = currentLen()
    if (cur < MAX_LOCAL_TTS_STDERR_BYTES) append(chunk.slice(0, MAX_LOCAL_TTS_STDERR_BYTES - cur))
  })
}

function formatChildExitError(stderrText: string, code: number | null, signalName?: NodeJS.Signals | null): string {
  const detail = stderrText.trim()
  if (detail) return `Windows local TTS failed: ${detail}`
  if (code !== null) return `Windows local TTS exited with code ${String(code)}`
  return `Windows local TTS exited unexpectedly${signalName !== undefined && signalName !== null ? ` (${signalName})` : ''}`
}

function prepareSapiSpeechInput(text: string, signal: AbortSignal, platform: NodeJS.Platform): string {
  if (signal.aborted) throw abortErrorFromSignal(signal)
  if (typeof text !== 'string' || !text.trim() || text.length > 500) throw new Error('Invalid reminder text')
  const speakText = cleanSpokenBroadcastText(scrubReminderSecrets(text))
  if (platform !== 'win32') throw new Error('Windows local speech synthesis is only available on win32')
  return speakText
}

function buildSapiSpeakLines(indent: string, checkSize: boolean, outputStatement: string): string[] {
  return [
    `${indent}$ms = New-Object System.IO.MemoryStream`,
    `${indent}try {`,
    `${indent}  $synth.SetOutputToAudioStream($ms, $fmt)`,
    `${indent}  $synth.Speak($text)`,
    ...(checkSize ? [`${indent}  if ($ms.Length -gt ${String(MAX_LOCAL_TTS_AUDIO_BYTES)}) { throw "Reminder audio too large" }`] : []),
    `${indent}  $b64 = [Convert]::ToBase64String($ms.ToArray())`,
    `${indent}  ${outputStatement}`,
    `${indent}  [Console]::Out.Flush()`,
    `${indent}} finally {`,
    ...(checkSize ? [`${indent}  try { $synth.SetOutputToNull() } catch { $null = $_ }`] : ['  $synth.Dispose()']),
    `${indent}  $ms.Dispose()`,
    `${indent}}`,
  ]
}

/**
 * Build the one-shot PowerShell script that synthesizes UTF-8 text read from `stdin` into 24 kHz mono PCM16
 * using Windows `System.Speech.Synthesis.SpeechSynthesizer` and writes Base64 bytes to `stdout`.
 * @param speechRate - Optional speech speed multiplier (`0.75`..`1.5`).
 * @returns PowerShell command script passed to `-Command`.
 */
export function buildWindowsLocalTtsScript(speechRate?: number): string {
  return [
    ...buildSapiScriptPreamble(false),
    '$text = [Console]::In.ReadToEnd()',
    'if ([string]::IsNullOrWhiteSpace($text)) { throw "Local speech text is empty" }',
    `$synth.Rate = ${String(toSapiRate(speechRate))}`,
    `if ($text -match "[\\u4e00-\\u9fff]") { ${ZH_VOICE_QUERY_PS}; if ($null -ne $zhVoice) { $synth.SelectVoice($zhVoice.VoiceInfo.Name) } }`,
    ...buildSapiSpeakLines('', false, '[Console]::Out.Write($b64)'),
  ].join('\n')
}

/**
 * Build the persistent PowerShell host script that loads `System.Speech` once, keeps a single warm
 * `SpeechSynthesizer` instance alive, reads UTF-8 NDJSON requests (`{"id","text","rate"}`) from `stdin`,
 * and writes UTF-8 NDJSON responses (`{"id","ok":true,"pcmBase64"}` or `{"id","ok":false,"error"}`) to `stdout`.
 * @returns PowerShell command script passed to `-Command`.
 */
export function buildPersistentWindowsLocalTtsScript(): string {
  return [
    ...buildSapiScriptPreamble(true),
    '$defaultVoiceName = if ($null -ne $synth.Voice) { $synth.Voice.Name } else { $null }',
    '$currentVoiceName = $defaultVoiceName',
    ZH_VOICE_QUERY_PS,
    '$zhVoiceName = if ($null -ne $zhVoice) { $zhVoice.VoiceInfo.Name } else { $null }',
    'try {',
    '  while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '    if ([string]::IsNullOrWhiteSpace($line)) { continue }',
    '    $id = ""',
    '    try {',
    '      $req = $line | ConvertFrom-Json',
    '      if ($null -ne $req.id) { $id = [string]$req.id }',
    '      $text = [string]$req.text',
    '      if ([string]::IsNullOrWhiteSpace($text)) { throw "Local speech text is empty" }',
    '      $rate = if ($null -ne $req.rate) { [Math]::Max(-10, [Math]::Min(10, [int]$req.rate)) } else { 0 }',
    '      $synth.Rate = $rate',
    '      $targetVoice = if (($text -match "[\\u4e00-\\u9fff]") -and ($null -ne $zhVoiceName)) { $zhVoiceName } else { $defaultVoiceName }',
    '      if (($null -ne $targetVoice) -and ($targetVoice -ne $currentVoiceName)) { $synth.SelectVoice($targetVoice); $currentVoiceName = $targetVoice }',
    ...buildSapiSpeakLines(
      '      ',
      true,
      '[Console]::Out.Write([string]::Concat(\'{"id":\', (ConvertTo-Json -InputObject $id -Compress), \',"ok":true,"pcmBase64":"\', $b64, \'"}\', [char]10))',
    ),
    '    } catch {',
    '      $idJson = ConvertTo-Json -InputObject $id -Compress',
    '      $errMsg = if ($null -ne $_.Exception -and -not [string]::IsNullOrWhiteSpace($_.Exception.Message)) { $_.Exception.Message } else { "Windows local TTS failed" }',
    '      if ($errMsg.Length -gt 512) { $errMsg = $errMsg.Substring(0, 512) }',
    '      $errJson = ConvertTo-Json -InputObject $errMsg -Compress',
    '      [Console]::Out.Write([string]::Concat(\'{"id":\', $idJson, \',"ok":false,"error":\', $errJson, \'}\', [char]10))',
    '      [Console]::Out.Flush()',
    '    }',
    '  }',
    '} finally { $synth.Dispose() }',
  ].join('\n')
}

function defaultSpawnLocalTts(script: string, env: Readonly<Record<string, string>>): LocalSapiTtsChild {
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
}

function decodePcmBase64(stdout: string): Buffer {
  const clean = stdout.replace(/\s+/gu, '')
  if (clean.length > MAX_LOCAL_TTS_BASE64_CHARS) throw new Error('Reminder audio too large')
  if (clean.length === 0 || !/^[A-Za-z0-9+/]+=*$/u.test(clean)) throw new Error('Windows local TTS returned invalid Base64 audio')
  const pcm = Buffer.from(clean, 'base64')
  if (pcm.length > MAX_LOCAL_TTS_AUDIO_BYTES) throw new Error('Reminder audio too large')
  if (pcm.length === 0 || pcm.length % 2 !== 0) throw new Error('Windows local TTS returned empty or malformed PCM16 audio')
  return pcm
}

interface ParsedSapiResponse {
  readonly id: string
  readonly ok: boolean
  readonly pcmBase64?: string
  readonly error?: string
}

function parseSapiResponseLine(line: string): ParsedSapiResponse {
  let raw: unknown
  try { raw = JSON.parse(line) } catch { throw new Error('Windows local TTS returned malformed protocol response') }
  const rec = asPlainRecord(raw)
  if (rec === undefined || typeof rec.id !== 'string' || typeof rec.ok !== 'boolean') {
    throw new Error('Windows local TTS returned malformed protocol response')
  }
  if (rec.ok) {
    if (typeof rec.pcmBase64 !== 'string') throw new Error('Windows local TTS returned malformed protocol response')
    return { id: rec.id, ok: true, pcmBase64: rec.pcmBase64 }
  }
  return { id: rec.id, ok: false, ...(typeof rec.error === 'string' ? { error: rec.error } : {}) }
}

function bindDeadlineAndAbort(
  signal: AbortSignal,
  timeoutMs: number,
  onAbort: () => void,
  onTimeout: () => void,
): { timer: ReturnType<typeof setTimeout>; cleanup: () => void } {
  const timer = setTimeout(onTimeout, timeoutMs)
  signal.addEventListener('abort', onAbort, { once: true })
  return { timer, cleanup: () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) } }
}

interface PendingTtsRequest {
  readonly id: string
  readonly text: string
  readonly rate: number
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly resolve: (pcm: Buffer) => void
  readonly reject: (error: Error) => void
  readonly onQueuedAbort: () => void
}

interface ActiveTtsRequest {
  readonly id: string
  readonly signal: AbortSignal
  readonly resolve: (pcm: Buffer) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly onAbort: () => void
  settled: boolean
}

interface MountedSapiChild {
  readonly child: LocalSapiTtsChild
  stderrText: string
}

function mountSapiChild(options: {
  readonly spawner: LocalSapiTtsSpawner
  readonly script: string
  readonly env: Readonly<Record<string, string>>
  readonly isActive: () => boolean
  readonly onData: (chunk: string) => void
  readonly onError: (error: Error) => void
  readonly onClose: (code: number | null, signalName: NodeJS.Signals | null, stderrText: string) => void
  readonly onStdinError?: (error: Error) => void
}): MountedSapiChild {
  const child = options.spawner(options.script, options.env)
  const mounted: MountedSapiChild = { child, stderrText: '' }
  child.stdin.on('error', options.onStdinError ?? (() => { /* Child exit/close handlers report the authoritative subprocess outcome. */ }))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { if (options.isActive()) options.onData(chunk) })
  attachSapiStderr(child, (slice) => { mounted.stderrText += slice }, () => mounted.stderrText.length, options.isActive)
  child.on('error', options.onError)
  child.once('close', (code: number | null, signalName: NodeJS.Signals | null) => {
    options.onClose(code, signalName, mounted.stderrText)
  })
  return mounted
}

interface WarmChildSession {
  readonly child: LocalSapiTtsChild
  readonly state: MountedSapiChild
  lineChunks: string[]
  lineChars: number
  closing: boolean
}

/**
 * Persistent idle-recycled Windows SAPI (`System.Speech`) synthesis host.
 * Keeps one warm hidden PowerShell `SpeechSynthesizer` process across utterances over UTF-8 NDJSON,
 * serializing concurrent requests via a FIFO queue and recycling cleanly on abort, timeout, protocol
 * error, idle expiration, or explicit disposal.
 */
export class PersistentSapiTtsHost {
  private readonly defaultPlatform: NodeJS.Platform | undefined
  private readonly defaultTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly spawner: LocalSapiTtsSpawner
  private readonly sourceEnv: NodeJS.ProcessEnv | undefined
  private readonly queue: PendingTtsRequest[] = []
  private session: WarmChildSession | undefined
  private active: ActiveTtsRequest | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private nextRequestSeq = 0

  constructor(options: PersistentSapiTtsHostOptions = {}) {
    this.defaultPlatform = options.platform
    this.defaultTimeoutMs = normalizePositiveMs(options.timeoutMs, DEFAULT_LOCAL_TTS_TIMEOUT_MS)
    this.idleTimeoutMs = normalizePositiveMs(options.idleTimeoutMs, DEFAULT_LOCAL_TTS_IDLE_TIMEOUT_MS)
    this.spawner = options.spawnProcess ?? defaultSpawnLocalTts
    this.sourceEnv = options.sourceEnv
  }

  /**
   * Synthesize short broadcast text into validated 24 kHz mono PCM16 audio using the warm SAPI host.
   * @param text - Non-empty broadcast text up to 500 characters (secret-scrubbed before IPC).
   * @param signal - Cancellation signal aborting queued or in-flight synthesis immediately.
   * @param options - Optional per-request platform override, timeout budget, and speech speed multiplier.
   * @returns Validated even-length 24 kHz mono PCM16 audio buffer.
   */
  synthesize(
    text: string,
    signal: AbortSignal,
    options: PersistentSapiTtsRequestOptions = {},
  ): Promise<Buffer> {
    let speakText: string
    try {
      speakText = prepareSapiSpeechInput(text, signal, options.platform ?? this.defaultPlatform ?? process.platform)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }

    const timeoutMs = normalizePositiveMs(options.timeoutMs, this.defaultTimeoutMs)
    const rate = toSapiRate(options.speechRate)
    const id = String(++this.nextRequestSeq)

    return new Promise<Buffer>((resolve, reject) => {
      const request: PendingTtsRequest = {
        id, text: speakText, rate, timeoutMs, signal, resolve, reject,
        onQueuedAbort: () => {
          const index = this.queue.indexOf(request)
          if (index !== -1) this.queue.splice(index, 1)
          signal.removeEventListener('abort', request.onQueuedAbort)
          reject(abortErrorFromSignal(signal))
        },
      }
      signal.addEventListener('abort', request.onQueuedAbort, { once: true })
      this.queue.push(request)
      this.pumpQueue()
    })
  }

  /**
   * Terminate any running warm PowerShell host, clear idle timers, and reject queued/in-flight requests.
   */
  dispose(): void {
    this.clearIdleTimer()
    const disposedError = new Error('Windows local speech host disposed')
    const queued = this.queue.splice(0)
    for (const item of queued) item.signal.removeEventListener('abort', item.onQueuedAbort)
    const active = this.active
    if (active !== undefined && !active.settled) {
      active.settled = true
      this.active = undefined
      clearTimeout(active.timer)
      active.signal.removeEventListener('abort', active.onAbort)
    }
    this.recycleSession(true)
    active?.reject(disposedError)
    for (const item of queued) item.reject(disposedError)
  }

  private setSessionRef(child: LocalSapiTtsChild, keepAlive: boolean): void {
    setHandleRef(child, keepAlive)
    setHandleRef(child.stdin, keepAlive)
    setHandleRef(child.stdout, keepAlive)
    setHandleRef(child.stderr, keepAlive)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) { clearTimeout(this.idleTimer); this.idleTimer = undefined }
  }

  private isSessionCurrent(session: WarmChildSession): boolean {
    return this.session === session && !session.closing
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer()
    if (this.session === undefined || this.active !== undefined || this.queue.length > 0) return
    this.setSessionRef(this.session.child, false)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.active === undefined && this.queue.length === 0 && this.session !== undefined) this.recycleSession(false)
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private recycleSession(forceKill: boolean): void {
    this.clearIdleTimer()
    const session = this.session
    if (session === undefined) return
    session.closing = true
    this.session = undefined
    this.setSessionRef(session.child, false)
    try { session.child.stdin.end() } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code !== 'ERR_STREAM_DESTROYED' && code !== 'EPIPE') console.warn('[avenlo-voice] local SAPI stdin.end failed:', error)
    }
    killSapiChildSafely(session.child, forceKill ? 'SIGKILL' : undefined)
  }

  private ensureSession(): WarmChildSession {
    if (this.session !== undefined && this.session.child.killed !== true && !this.session.closing) {
      this.setSessionRef(this.session.child, true)
      return this.session
    }
    this.recycleSession(true)
    const sessionBox: { current?: WarmChildSession } = {}
    const mounted = mountSapiChild({
      spawner: this.spawner,
      script: buildPersistentWindowsLocalTtsScript(),
      env: buildCleanLocalTtsEnv(this.sourceEnv),
      isActive: () => sessionBox.current !== undefined && this.isSessionCurrent(sessionBox.current),
      onData: (chunk) => { if (sessionBox.current !== undefined) this.handleStdoutChunk(sessionBox.current, chunk) },
      onStdinError: (error) => { if (sessionBox.current !== undefined) this.failOrRecycleProtocolError(sessionBox.current, error) },
      onError: (error) => { if (sessionBox.current !== undefined) this.failOrRecycleProtocolError(sessionBox.current, error) },
      onClose: (code, signalName, stderrText) => {
        const current = sessionBox.current
        if (current === undefined || this.session !== current || current.closing) return
        const reason = formatChildExitError(stderrText, code, signalName)
        if (this.active !== undefined) { this.failActiveAndRecycle(new Error(reason)); return }
        this.recycleSession(false)
      },
    })
    const session: WarmChildSession = { child: mounted.child, state: mounted, lineChunks: [], lineChars: 0, closing: false }
    sessionBox.current = session
    this.session = session
    this.setSessionRef(mounted.child, true)
    return session
  }

  private pumpQueue(): void {
    if (this.active !== undefined) return
    while (this.queue.length > 0) {
      const next = this.queue.shift()
      if (next === undefined) break
      next.signal.removeEventListener('abort', next.onQueuedAbort)
      if (next.signal.aborted) { next.reject(abortErrorFromSignal(next.signal)); continue }
      if (this.dispatch(next)) return
    }
    if (this.session !== undefined) this.scheduleIdleShutdown()
  }

  private dispatch(request: PendingTtsRequest): boolean {
    this.clearIdleTimer()
    let session: WarmChildSession
    try { session = this.ensureSession() } catch (error) {
      request.reject(toSapiError(error, 'Failed to start Windows local speech synthesis'))
      return false
    }
    session.state.stderrText = ''
    const onAbort = (): void => { this.failActiveAndRecycle(abortErrorFromSignal(request.signal)) }
    const { timer } = bindDeadlineAndAbort(
      request.signal, request.timeoutMs, onAbort, () => { this.failActiveAndRecycle(new Error('Windows local speech synthesis timed out')) },
    )
    this.active = {
      id: request.id, signal: request.signal, resolve: request.resolve, reject: request.reject, timer, onAbort, settled: false,
    }
    if (request.signal.aborted) { onAbort(); return true }
    try { session.child.stdin.write(`${JSON.stringify({ id: request.id, text: request.text, rate: request.rate })}\n`, 'utf8') }
    catch (error) { this.failActiveAndRecycle(toSapiError(error, 'Failed to deliver text to Windows local speech')) }
    return true
  }

  private handleStdoutChunk(session: WarmChildSession, chunk: string): void {
    if (!this.isSessionCurrent(session)) return
    let cursor = 0
    while (cursor < chunk.length && this.isSessionCurrent(session)) {
      const newlineIdx = chunk.indexOf('\n', cursor)
      const segment = newlineIdx === -1 ? chunk.slice(cursor) : chunk.slice(cursor, newlineIdx)
      if (session.lineChars + segment.length > MAX_LOCAL_TTS_BASE64_CHARS) {
        this.failOrRecycleProtocolError(session, new Error('Reminder audio too large'))
        return
      }
      session.lineChunks.push(segment)
      session.lineChars += segment.length
      if (newlineIdx === -1) return
      const rawLine = session.lineChunks.length === 1 ? (session.lineChunks[0] ?? '') : session.lineChunks.join('')
      session.lineChunks = []
      session.lineChars = 0
      cursor = newlineIdx + 1
      this.handleStdoutLine(session, rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine)
    }
  }

  private failOrRecycleProtocolError(session: WarmChildSession, error: Error): void {
    if (this.session !== session || session.closing) return
    if (this.active !== undefined) { this.failActiveAndRecycle(error); return }
    this.recycleSession(true)
  }

  private handleStdoutLine(session: WarmChildSession, line: string): void {
    if (!this.isSessionCurrent(session) || !line.trim()) return
    const active = this.active
    if (active === undefined) { this.recycleSession(true); return }
    let parsed: ParsedSapiResponse
    try { parsed = parseSapiResponseLine(line) }
    catch (error) { this.failActiveAndRecycle(toSapiError(error, 'Windows local TTS returned malformed protocol response')); return }
    if (parsed.id !== active.id) { this.failActiveAndRecycle(new Error('Windows local TTS returned mismatched response id')); return }
    if (!parsed.ok) {
      const detail = parsed.error?.trim() ?? ''
      this.failActiveAndRecycle(new Error(detail ? `Windows local TTS failed: ${detail}` : 'Windows local TTS synthesis failed'))
      return
    }
    let pcm: Buffer
    try { pcm = decodePcmBase64(parsed.pcmBase64 ?? '') }
    catch (error) { this.failActiveAndRecycle(toSapiError(error, 'Windows local TTS failed')); return }
    this.settleActive(false, pcm)
  }

  private settleActive(failed: boolean, result: Buffer | Error): void {
    const active = this.active
    if (active !== undefined && !active.settled) {
      active.settled = true
      this.active = undefined
      clearTimeout(active.timer)
      active.signal.removeEventListener('abort', active.onAbort)
      if (failed) { this.recycleSession(true); active.reject(result as Error) }
      else active.resolve(result as Buffer)
      this.pumpQueue()
      return
    }
    if (failed) { this.recycleSession(true); this.pumpQueue() }
  }

  private failActiveAndRecycle(error: Error): void {
    this.settleActive(true, error)
  }
}

interface SharedPersistentHostEntry {
  readonly host: PersistentSapiTtsHost
  readonly spawner: LocalSapiTtsSpawner
  readonly idleTimeoutMs: number
}

let sharedPersistentHost: SharedPersistentHostEntry | undefined
let exitHookRegistered = false

function ensureExitHookRegistered(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    disposeWindowsLocalSpeechHost()
  })
}

function getOrCreateSharedPersistentHost(
  spawner: LocalSapiTtsSpawner,
  requestedIdleTimeoutMs: number | undefined,
): PersistentSapiTtsHost {
  const resolvedIdleTimeoutMs = requestedIdleTimeoutMs !== undefined
    ? normalizePositiveMs(requestedIdleTimeoutMs, DEFAULT_LOCAL_TTS_IDLE_TIMEOUT_MS)
    : undefined

  if (
    sharedPersistentHost !== undefined
    && sharedPersistentHost.spawner === spawner
    && (resolvedIdleTimeoutMs === undefined || sharedPersistentHost.idleTimeoutMs === resolvedIdleTimeoutMs)
  ) {
    return sharedPersistentHost.host
  }

  sharedPersistentHost?.host.dispose()
  const idleTimeoutMs = resolvedIdleTimeoutMs ?? DEFAULT_LOCAL_TTS_IDLE_TIMEOUT_MS
  const host = new PersistentSapiTtsHost({
    spawnProcess: spawner,
    idleTimeoutMs,
  })
  sharedPersistentHost = { host, spawner, idleTimeoutMs }
  ensureExitHookRegistered()
  return host
}

/**
 * Dispose the shared warm Windows SAPI synthesis host immediately, terminating any running
 * PowerShell process, clearing idle timers, and rejecting queued or in-flight calls.
 */
export function disposeWindowsLocalSpeechHost(): void {
  const current = sharedPersistentHost
  sharedPersistentHost = undefined
  current?.host.dispose()
}

function synthesizeWindowsLocalSpeechOneShot(
  speakText: string,
  signal: AbortSignal,
  timeoutMs: number,
  speechRate: number | undefined,
  spawner: LocalSapiTtsSpawner,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    let child: LocalSapiTtsChild | undefined
    const stdoutChunks: string[] = []
    let stdoutChars = 0

    const fail = (error: Error, shouldKill = false): void => {
      if (settled) return
      settled = true
      deadline.cleanup()
      if (shouldKill) killSapiChildSafely(child, 'SIGKILL')
      reject(error)
    }

    const onAbort = (): void => { fail(abortErrorFromSignal(signal), true) }
    const deadline = bindDeadlineAndAbort(signal, timeoutMs, onAbort, () => { fail(new Error('Windows local speech synthesis timed out'), true) })

    try {
      child = mountSapiChild({
        spawner,
        script: buildWindowsLocalTtsScript(speechRate),
        env: buildCleanLocalTtsEnv(),
        isActive: () => !settled,
        onData: (chunk) => {
          stdoutChars += chunk.length
          if (stdoutChars > MAX_LOCAL_TTS_BASE64_CHARS) { fail(new Error('Reminder audio too large'), true); return }
          stdoutChunks.push(chunk)
        },
        onError: (error: Error) => { fail(error, true) },
        onClose: (code, signalName, stderrText) => {
          if (settled) return
          if (signal.aborted) { onAbort(); return }
          if (code !== 0) { fail(new Error(formatChildExitError(stderrText, code, signalName))); return }
          try {
            const pcm = decodePcmBase64(stdoutChunks.join(''))
            settled = true
            deadline.cleanup()
            resolve(pcm)
          } catch (error) { fail(toSapiError(error, 'Windows local TTS failed')) }
        },
      }).child
    } catch (error) { fail(toSapiError(error, 'Failed to start Windows local speech synthesis')); return }

    try { child.stdin.end(speakText, 'utf8') }
    catch (error) { fail(toSapiError(error, 'Failed to deliver text to Windows local speech'), true) }
  })
}

function shouldFallbackToOneShot(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false
  return !(error instanceof Error && NON_FALLBACK_SAPI_ERRORS.has(error.message))
}

/**
 * Synthesize short broadcast speech into 24 kHz mono PCM16 bytes using Windows built-in SAPI (`System.Speech`).
 * Scrubs secret tokens before piping text via `stdin`, runs with a credential-free subprocess environment,
 * reuses a warm idle-recycled persistent host on `win32` (with transparent one-shot fallback on unexpected
 * host failure), and preserves the legacy one-shot path when `options.spawnProcess` is provided.
 * @param text - Non-empty broadcast text up to 500 characters.
 * @param signal - Cancellation signal aborting synthesis immediately.
 * @param options - Optional platform override, timeout budget, speech rate, and subprocess test spawners.
 * @returns Validated even-length 24 kHz mono PCM16 audio buffer.
 */
export function synthesizeWindowsLocalSpeech(
  text: string,
  signal: AbortSignal,
  options: LocalSapiTtsOptions = {},
): Promise<Buffer> {
  const platform = options.platform ?? process.platform
  let speakText: string
  try { speakText = prepareSapiSpeechInput(text, signal, platform) } catch (error) {
    return Promise.reject(toSapiError(error, String(error)))
  }
  const timeoutMs = normalizePositiveMs(options.timeoutMs, DEFAULT_LOCAL_TTS_TIMEOUT_MS)
  // Preserve legacy one-shot execution path when tests inject `spawnProcess`.
  if (options.spawnProcess !== undefined) {
    return synthesizeWindowsLocalSpeechOneShot(speakText, signal, timeoutMs, options.speechRate, options.spawnProcess)
  }
  const host = getOrCreateSharedPersistentHost(options.spawnPersistentProcess ?? defaultSpawnLocalTts, options.idleTimeoutMs)
  const requestOptions: PersistentSapiTtsRequestOptions = {
    platform, timeoutMs, ...(options.speechRate !== undefined ? { speechRate: options.speechRate } : {}),
  }
  // Deterministic test seam: fail closed directly without falling back to real PowerShell.
  if (options.spawnPersistentProcess !== undefined) return host.synthesize(speakText, signal, requestOptions)
  const startedAt = Date.now()
  return host.synthesize(speakText, signal, requestOptions).catch((error: unknown) => {
    const remainingMs = timeoutMs - (Date.now() - startedAt)
    if (!shouldFallbackToOneShot(error, signal) || remainingMs < MIN_FALLBACK_BUDGET_MS) throw error
    return synthesizeWindowsLocalSpeechOneShot(speakText, signal, remainingMs, options.speechRate, defaultSpawnLocalTts)
  })
}
