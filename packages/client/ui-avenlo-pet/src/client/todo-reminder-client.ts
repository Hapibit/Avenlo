import { TodoReminderRunner } from './todo-reminder-runner.ts'
import { randomUUID } from './uuid.ts'
import type { ReminderLease, ReminderVersion } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { TodoRecord } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'

function reminderError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Reminder operation interrupted', { cause: error })
}

function logReminderCleanup(scope: string, error: unknown): void {
  if (!(error instanceof DOMException)) {
    console.debug(`[ui-avenlo-pet] ${scope}:`, error)
  }
}

/** Pet, owner token, and renderer generation eligible for reminder delivery. */
export interface ReminderTarget { petId: string; ownerToken: string; generation: number }
interface ReminderTargets {
  frame(petId: string, token: string, view: PetView): void
  event(event: PetDesktopEvent): void
  valid(target: ReminderTarget): boolean
  remove(petId: string): void
  clear(): void
  select(preferred: string | undefined, token: string | undefined): ReminderTarget | undefined
  systemOwner(token: string | undefined): string | undefined
}

/**
 * 保存每宠官方 frame 与当前租约 renderer 的可见、睡眠回执。
 * @returns 按窗口拥有者与代际筛选提醒目标的登记接口。
 */
export function createReminderTargets(): ReminderTargets {
  const entries = new Map<string, { token: string; generation: number; view?: PetView; visible?: boolean; sleeping?: boolean }>()
  const preferences = new Map<string, { token: string; generation: number; notifications: boolean }>()
  return {
    frame(petId: string, token: string, view: PetView): void {
      const generation = view.renderer.generation, previous = entries.get(petId)
      const preference = preferences.get(petId)
      if (previous?.token === token && previous.generation > generation) return
      if (preference?.token === token && preference.generation > generation) return
      preferences.set(petId, { token, generation, notifications: view.profile.notifications })
      if (!previous || previous.token !== token || previous.generation !== generation) entries.set(petId, { token, generation, view })
      else previous.view = view
    },
    event(event: PetDesktopEvent): void {
      if (!event.petId || !event.ownerToken) return
      if (event.type !== 'visibility-state' && event.type !== 'sleep-state' && event.type !== 'closed') return
      const old = entries.get(event.petId)
      if (old && (old.token !== event.ownerToken || old.generation > event.generation)) return
      if (event.type === 'closed') {
        if (old?.generation === event.generation) entries.delete(event.petId)
        return
      }
      const entry: NonNullable<ReturnType<typeof entries.get>> = old?.generation === event.generation
        ? old : { token: event.ownerToken, generation: event.generation }
      if (event.type === 'visibility-state') entry.visible = event.visible
      else entry.sleeping = event.sleeping
      entries.set(event.petId, entry)
    },
    valid(target: ReminderTarget): boolean {
      const row = entries.get(target.petId), view = row?.view
      return row?.token === target.ownerToken && row.generation === target.generation && row.visible === true && row.sleeping === false
        && view?.enabled === true && view.profile.notifications && view.renderer.ready && view.renderer.generation === target.generation
    },
    remove(petId: string): void { entries.delete(petId); preferences.delete(petId) },
    clear(): void { entries.clear(); preferences.clear() },
    select(preferred: string | undefined, token: string | undefined): ReminderTarget | undefined {
      if (!token) return undefined
      const ids = preferred ? [preferred, ...[...entries.keys()].filter(id => id !== preferred)] : [...entries.keys()]
      for (const petId of ids) {
        const row = entries.get(petId), view = row?.view
        if (row?.token === token && row.visible === true && row.sleeping === false && view?.enabled
          && view.profile.notifications && view.renderer.ready && view.renderer.generation === row.generation) {
          return { petId, ownerToken: token, generation: row.generation }
        }
      }
      return undefined
    },
    systemOwner(token): string | undefined {
      if (token === undefined) return undefined
      if ([...entries.values()].some(row => row.token === token && row.visible === true && row.view?.profile.notifications === true)) {
        return undefined
      }
      return [...preferences.values()].some(row => row.token === token && row.notifications) ? token : undefined
    },
  }
}
/** Callbacks and capabilities used by the client reminder scheduler. */
export interface TodoReminderClientOptions {
  desktop: PetDesktopApi
  target(): ReminderTarget | undefined
  /** The current native owner while system fallback is permitted by notification settings. */
  systemTarget?(): string | undefined
  available?(target: ReminderTarget): boolean
  list(signal: AbortSignal): Promise<TodoRecord[]>
  acquire(version: ReminderVersion, durationMs: number, signal: AbortSignal): Promise<ReminderLease | null>
  validate(lease: ReminderLease, signal: AbortSignal): Promise<boolean>
  confirm(lease: ReminderLease, signal: AbortSignal): Promise<boolean>
  release(lease: ReminderLease, signal: AbortSignal): Promise<boolean>
  synthesize?(text: string, signal: AbortSignal): Promise<string>
  /** 不可证明空闲时必须返回 false；播放期间状态变化应使 signal 被取消。 */
  canPlayVoice?(): boolean
  subscribeVoice?(listener: () => void): (() => void) | undefined
  play?(pcm: string, signal: AbortSignal, onPlaybackStart?: () => void, onPlaybackLevel?: (level: number) => void): Promise<void>
  formatReminder?: (todo: TodoRecord, now: number) => string
  onVoiceOutcome?(outcome: 'played' | 'skipped' | 'failed'): void
  onError(error: unknown): void
}

let sharedReminderAudioContext: AudioContext | undefined
let sharedReminderAudioContextCtor: typeof AudioContext | undefined

function discardReminderAudioContext(target?: AudioContext): void {
  const current = target ?? sharedReminderAudioContext
  if (current === undefined) return
  if (sharedReminderAudioContext === current) {
    sharedReminderAudioContext = undefined
    sharedReminderAudioContextCtor = undefined
  }
  if (current.state !== 'closed') {
    void current.close().catch((error: unknown) => {
      console.warn('pet: audio context close failed', error instanceof Error ? error.name : typeof error)
    })
  }
}

function acquireReminderAudioContext(): AudioContext {
  const Ctor = globalThis.AudioContext
  if (
    sharedReminderAudioContext !== undefined
    && sharedReminderAudioContext.state !== 'closed'
    && sharedReminderAudioContextCtor === Ctor
  ) {
    return sharedReminderAudioContext
  }
  if (sharedReminderAudioContext !== undefined) {
    discardReminderAudioContext(sharedReminderAudioContext)
  }
  const created = new Ctor({ sampleRate: 24_000 })
  sharedReminderAudioContext = created
  sharedReminderAudioContextCtor = Ctor
  return created
}

/**
 * 关闭并重置模块级共享提醒 `AudioContext`（供插件卸载及单测清理调用）。
 * @returns 已存在的共享 `AudioContext` 关闭完成后兑现。
 */
export async function resetReminderAudioContext(): Promise<void> {
  const current = sharedReminderAudioContext
  sharedReminderAudioContext = undefined
  sharedReminderAudioContextCtor = undefined
  if (current !== undefined && current.state !== 'closed') {
    try {
      await current.close()
    } catch (error: unknown) {
      console.warn('pet: audio context close failed', error instanceof Error ? error.name : typeof error)
    }
  }
}

function isBrowserAudioUnlockTarget(): boolean {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return false
  if (Reflect.get(globalThis, 'dshDesktop') !== undefined) return false
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return !/\bElectron\//i.test(ua)
}

/**
 * Whether the current browser environment has not yet received any user activation gesture
 * and is therefore subject to Chromium autoplay restrictions.
 * @returns True when running in a non-Electron browser before the user has interacted with the page.
 */
export function isBrowserColdStartAutoplayBlocked(): boolean {
  if (!isBrowserAudioUnlockTarget() || typeof navigator === 'undefined') return false
  const activation: unknown = Reflect.get(navigator, 'userActivation')
  return typeof activation === 'object' && activation !== null && Reflect.get(activation, 'hasBeenActive') === false
}

/**
 * 在非 Electron 浏览器环境中绑定一次性用户手势监听器，预热共享 `AudioContext` 避免后续自动播报被挂起。
 * @returns 清理函数，用于卸载监听。
 */
export function installReminderAudioUnlock(): () => void {
  if (!isBrowserAudioUnlockTarget()) return () => {}
  let active = true
  const detach = (): void => {
    if (!active) return
    active = false
    window.removeEventListener('pointerdown', onGesture, true)
    window.removeEventListener('keydown', onGesture, true)
  }
  const onGesture = (): void => {
    detach()
    if (typeof globalThis.AudioContext !== 'function') return
    try {
      const audioCtx = acquireReminderAudioContext()
      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch((error: unknown) => {
          logReminderCleanup('reminder AudioContext pre-warm resume deferred', error)
        })
      }
    } catch (error) {
      logReminderCleanup('reminder AudioContext pre-warm skipped', error)
    }
  }
  window.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
  window.addEventListener('keydown', onGesture, { capture: true, passive: true })
  return detach
}

const RMS_POLL_INTERVAL_MS = 36
const RMS_NOISE_FLOOR = 0.008
const RMS_FULL_SCALE = 0.35

/** Compute perceptual `[0, 1]` speech energy from an analyser time-domain buffer with noise gate. */
function shapePlaybackRms(wave: Float32Array<ArrayBuffer>): number {
  let sum = 0
  for (const value of wave) sum += value * value
  const rawRms = Math.sqrt(sum / wave.length)
  if (!Number.isFinite(rawRms) || rawRms <= RMS_NOISE_FLOOR) return 0
  const normalized = Math.min(1, (rawRms - RMS_NOISE_FLOOR) / (RMS_FULL_SCALE - RMS_NOISE_FLOOR))
  return Math.round(Math.pow(normalized, 0.58) * 1000) / 1000
}

/**
 * 播放 24 kHz PCM16LE。复用模块级共享 `AudioContext`（关闭态自动重建），停止或失败时拒绝。
 * @param base64 要播放的 PCM。
 * @param signal 播放前和播放中的取消信号。
 * @param onPlaybackStart 音频源启动后的可选通知。
 * @param onPlaybackLevel 播放期间实际 PCM 输出的均方根振幅。
 * @returns 音频自然播放结束后完成。
 */
export async function playReminderPcm(
  base64: string, signal: AbortSignal, onPlaybackStart?: () => void, onPlaybackLevel?: (level: number) => void,
): Promise<void> {
  signal.throwIfAborted()
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
  if (!bytes.length || bytes.length % 2 !== 0 || bytes.length > 2_400_000) throw new Error('invalid reminder audio')
  const context = acquireReminderAudioContext()
  let levelTimer: ReturnType<typeof setInterval> | undefined
  const playback = { started: false, autoplayBlocked: false }
  let sourceNode: AudioBufferSourceNode | undefined
  let analyzerNode: AnalyserNode | undefined
  try {
    const buffer = context.createBuffer(1, bytes.length / 2, 24_000), samples = buffer.getChannelData(0)
    const values = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = 0; i < samples.length; i++) samples[i] = values.getInt16(i * 2, true) / 32768
    const source = context.createBufferSource()
    sourceNode = source
    source.buffer = buffer
    const analyzer = onPlaybackLevel === undefined ? undefined : context.createAnalyser()
    analyzerNode = analyzer
    if (analyzer === undefined) source.connect(context.destination)
    else {
      source.connect(analyzer)
      analyzer.connect(context.destination)
    }
    await new Promise<void>((resolve, reject) => {
      if (context.state !== 'running' && isBrowserColdStartAutoplayBlocked()) {
        playback.autoplayBlocked = true
        reject(new Error('Audio context did not start'))
        return
      }
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
      const fail = (error: unknown) => { cleanup(); reject(reminderError(error)) }
      const abort = () => { fail(signal.reason) }
      const timer = setTimeout(() => { fail(new Error('Audio context resume timed out')) }, 3000)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) { abort(); return }
      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return context.resume()
      }).then(() => { cleanup(); resolve() }, fail)
    })
    signal.throwIfAborted()
    if (context.state !== 'running') throw new Error('Audio context did not start')
    await new Promise<void>((resolve, reject) => {
      let ended = false
      const abort = () => {
        if (ended) return
        ended = true
        signal.removeEventListener('abort', abort)
        try {
          source.stop()
        } catch (error) {
          logReminderCleanup('reminder source.stop on abort skipped', error)
        }
        reject(reminderError(signal.reason))
      }
      source.onended = () => { if (ended) return; ended = true; signal.removeEventListener('abort', abort); resolve() }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) {
        abort()
        return
      }
      source.start()
      playback.started = true
      onPlaybackStart?.()
      if (analyzer !== undefined && onPlaybackLevel !== undefined) {
        const wave = new Float32Array(analyzer.fftSize)
        let lastLevel = 0
        levelTimer = setInterval(() => {
          analyzer.getFloatTimeDomainData(wave)
          const level = shapePlaybackRms(wave)
          if (level === lastLevel) return
          lastLevel = level
          onPlaybackLevel(level)
        }, RMS_POLL_INTERVAL_MS)
      }
    })
  } finally {
    clearInterval(levelTimer)
    if (sourceNode !== undefined) {
      sourceNode.onended = null
      if (typeof sourceNode.disconnect === 'function') sourceNode.disconnect()
    }
    if (analyzerNode !== undefined && typeof analyzerNode.disconnect === 'function') {
      analyzerNode.disconnect()
    }
    if (!playback.started && !playback.autoplayBlocked) {
      discardReminderAudioContext(context)
    }
  }
}

/**
 * 流式播放 24 kHz PCM16LE base64 音频分片。在等待首片时并发预热共享 `AudioContext`，收到首片即无缝排程播放。
 * @param chunks - base64 编码 PCM16 分片异步流。
 * @param signal - 播放前与播放期间的取消信号。
 * @param onPlaybackStart - 首个音频分片实际启动播放时的回调。
 * @param onPlaybackLevel - 播放期间实时输出波形均方根振幅（0..1）。
 * @returns 所有分片自然播放结束后兑现；空流、超限或中止时拒绝。
 */
export async function playReminderPcmStream(
  chunks: AsyncIterable<string>,
  signal: AbortSignal,
  onPlaybackStart?: () => void,
  onPlaybackLevel?: (level: number) => void,
): Promise<void> {
  signal.throwIfAborted()
  const context = acquireReminderAudioContext()
  const playback = { started: false, autoplayBlocked: false }
  let levelTimer: ReturnType<typeof setInterval> | undefined
  let analyzerNode: AnalyserNode | undefined
  const activeSources = new Set<AudioBufferSourceNode>()
  let streamFinished = false
  let playbackSettled = false
  let resolvePlayback!: () => void
  let rejectPlayback!: (error: unknown) => void
  const playbackDone = new Promise<void>((resolve, reject) => {
    resolvePlayback = resolve
    rejectPlayback = reject
  })
  const observeEarlyRejection = (phase: string) => (error: unknown): void => {
    if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
    console.debug(`[ui-avenlo-pet] reminder ${phase} early rejection (awaited later):`, error)
  }
  void playbackDone.catch(observeEarlyRejection('playbackDone'))

  const finishDone = (): void => {
    if (playbackSettled) return
    playbackSettled = true
    resolvePlayback()
  }
  const failDone = (error: unknown): void => {
    if (playbackSettled) return
    playbackSettled = true
    rejectPlayback(reminderError(error))
  }

  let resumeSettled = false
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  let abortResumeHandler: (() => void) | undefined
  const resumeWork = new Promise<void>((resolve, reject) => {
    const cleanupResume = () => {
      if (resumeTimer !== undefined) clearTimeout(resumeTimer)
      if (abortResumeHandler !== undefined) signal.removeEventListener('abort', abortResumeHandler)
    }
    const failResume = (error: unknown) => {
      if (resumeSettled) return
      resumeSettled = true
      cleanupResume()
      reject(reminderError(error))
    }
    abortResumeHandler = () => { failResume(signal.reason) }
    if (context.state !== 'running' && isBrowserColdStartAutoplayBlocked()) {
      playback.autoplayBlocked = true
      failResume(new Error('Audio context did not start'))
    } else {
      resumeTimer = setTimeout(() => { failResume(new Error('Audio context resume timed out')) }, 8000)
      signal.addEventListener('abort', abortResumeHandler, { once: true })
      if (signal.aborted) {
        abortResumeHandler()
        return
      }
      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return context.resume()
      }).then(() => {
        if (resumeSettled) return
        resumeSettled = true
        cleanupResume()
        if (context.state !== 'running') {
          reject(new Error('Audio context did not start'))
          return
        }
        resolve()
      }, failResume)
    }
  })
  void resumeWork.catch(observeEarlyRejection('resumeWork'))

  const stopAllActiveSources = () => {
    for (const src of activeSources) {
      src.onended = null
      try {
        src.stop()
      } catch (error) {
        logReminderCleanup('reminder stream source.stop cleanup skipped', error)
      }
      if (typeof src.disconnect === 'function') src.disconnect()
    }
    activeSources.clear()
  }

  const abortPlayback = () => {
    stopAllActiveSources()
    failDone(signal.reason)
  }
  signal.addEventListener('abort', abortPlayback, { once: true })

  try {
    let totalBytes = 0
    let carryByte: number | undefined
    let nextStartTime = 0
    let contextReady = false
    let chunkIndex = 0
    const analyzer = onPlaybackLevel === undefined ? undefined : context.createAnalyser()
    analyzerNode = analyzer
    if (analyzer !== undefined) analyzer.connect(context.destination)
    const iterator = chunks[Symbol.asyncIterator]()
    const nextChunk = (): Promise<IteratorResult<string>> => new Promise<IteratorResult<string>>((resolve, reject) => {
      if (signal.aborted) { reject(reminderError(signal.reason)); return }
      const onAbort = () => { reject(reminderError(signal.reason)) }
      signal.addEventListener('abort', onAbort, { once: true })
      void iterator.next().then(
        (step) => { signal.removeEventListener('abort', onAbort); resolve(step) },
        (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(reminderError(error)) },
      )
    })

    try {
      while (true) {
        const step = await nextChunk()
        if (step.done) break
        const rawBase64 = step.value
        signal.throwIfAborted()
        const decoded = Uint8Array.from(atob(rawBase64), character => character.charCodeAt(0))
        if (decoded.length === 0) continue
        totalBytes += decoded.length
        if (totalBytes > 2_400_000) throw new Error('invalid reminder audio')

        let evenBytes: Uint8Array
        if (carryByte !== undefined) {
          const merged = new Uint8Array(decoded.length + 1)
          merged[0] = carryByte
          merged.set(decoded, 1)
          carryByte = undefined
          if (merged.length % 2 !== 0) {
            carryByte = merged[merged.length - 1]
            evenBytes = merged.subarray(0, merged.length - 1)
          } else {
            evenBytes = merged
          }
        } else if (decoded.length % 2 !== 0) {
          carryByte = decoded[decoded.length - 1]
          evenBytes = decoded.subarray(0, decoded.length - 1)
        } else {
          evenBytes = decoded
        }
        if (evenBytes.length === 0) continue

        if (!contextReady) {
          await resumeWork
          signal.throwIfAborted()
          contextReady = true
        }

        const sampleCount = evenBytes.length / 2
        const buffer = context.createBuffer(1, sampleCount, 24_000)
        const samples = buffer.getChannelData(0)
        const values = new DataView(evenBytes.buffer, evenBytes.byteOffset, evenBytes.byteLength)
        for (let i = 0; i < samples.length; i++) samples[i] = values.getInt16(i * 2, true) / 32768

        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(analyzer ?? context.destination)
        activeSources.add(source)
        source.onended = () => {
          source.onended = null
          activeSources.delete(source)
          if (typeof source.disconnect === 'function') source.disconnect()
          if (streamFinished && activeSources.size === 0) finishDone()
        }

        const now = Number.isFinite(context.currentTime) ? context.currentTime : 0
        const startAt = Math.max(now, nextStartTime)
        const chunkDuration = Number.isFinite(buffer.duration) && buffer.duration > 0
          ? buffer.duration
          : sampleCount / 24_000
        nextStartTime = startAt + chunkDuration
        source.start(startAt)

        if (chunkIndex === 0) {
          playback.started = true
          onPlaybackStart?.()
          if (analyzer !== undefined && onPlaybackLevel !== undefined) {
            const wave = new Float32Array(analyzer.fftSize)
            let lastLevel = 0
            levelTimer = setInterval(() => {
              analyzer.getFloatTimeDomainData(wave)
              const level = shapePlaybackRms(wave)
              if (level === lastLevel) return
              lastLevel = level
              onPlaybackLevel(level)
            }, RMS_POLL_INTERVAL_MS)
          }
        }
        chunkIndex += 1
      }
    } finally {
      void iterator.return?.().catch((error: unknown) => {
        logReminderCleanup('reminder stream iterator.return cleanup skipped', error)
      })
    }

    signal.throwIfAborted()
    if (!playback.started || totalBytes === 0 || carryByte !== undefined || totalBytes % 2 !== 0) {
      throw new Error('invalid reminder audio')
    }
    streamFinished = true
    if (activeSources.size === 0) finishDone()
    await playbackDone
  } catch (error) {
    failDone(error)
    throw error
  } finally {
    clearInterval(levelTimer)
    if (resumeTimer !== undefined) clearTimeout(resumeTimer)
    if (abortResumeHandler !== undefined) signal.removeEventListener('abort', abortResumeHandler)
    signal.removeEventListener('abort', abortPlayback)
    stopAllActiveSources()
    if (analyzerNode !== undefined && typeof analyzerNode.disconnect === 'function') {
      analyzerNode.disconnect()
    }
    if (!playback.started && !playback.autoplayBlocked) {
      discardReminderAudioContext(context)
    }
  }
}

/**
 * 单主窗口共享提醒定时器与请求，取消或租约变化时拒绝迟到回执。
 * @param options - 待办读取、投递、语音和租约状态的回调。
 * @returns 主动刷新提醒和释放订阅的接口。
 */
export function startTodoReminderClient(options: TodoReminderClientOptions): { dispose(): void; refresh(): void } {
  let target: ReminderTarget | undefined
  let disposed = false
  let systemOwner: string | undefined
  let systemController: AbortController | undefined
  let lease: ReminderLease | undefined
  let detachLeaseAbort: (() => void) | undefined
  const release = () => {
    detachLeaseAbort?.(); detachLeaseAbort = undefined
    const current = lease; lease = undefined
    if (current) void options.release(current, new AbortController().signal).catch((error: unknown) => { options.onError(error) })
  }
  let voiceController: AbortController | undefined
  let voiceTarget: ReminderTarget | undefined
  const sameTarget = (a: ReminderTarget | undefined, b: ReminderTarget | undefined): boolean =>
    a !== undefined && b !== undefined && a.petId === b.petId && a.ownerToken === b.ownerToken && a.generation === b.generation
  const available = (value: ReminderTarget | undefined): value is ReminderTarget =>
    value !== undefined && (options.available?.(value) ?? sameTarget(value, options.target()))
  const refresh = () => {
    if (voiceController && (!available(voiceTarget) || !options.canPlayVoice?.())) {
      voiceController.abort(new Error('reminder voice no longer available'))
    }
    if (systemController && systemOwner !== options.systemTarget?.()) systemController.abort()
  }

  const displaySystem = async (ownerToken: string, body: string, expiresAt: number, signal: AbortSignal): Promise<boolean> => {
    const attention = options.desktop.reminderAttention
    const hasCurrentOwner = () => ownerToken === options.systemTarget?.()
    if (attention === undefined || !hasCurrentOwner()) return false
    const deadline = Math.min(expiresAt, Date.now() + 5000)
    if (Date.now() >= deadline) return false
    const controller = new AbortController()
    systemController = controller
    const combined = AbortSignal.any([signal, controller.signal])
    const requestId = randomUUID()
    const cancel = () => {
      if (options.desktop.currentOwner !== undefined && options.desktop.currentOwner() !== ownerToken) return
      void attention({ action: 'cancel', ownerToken, requestId }).catch((error: unknown) => { options.onError(error) })
    }
    combined.addEventListener('abort', cancel, { once: true })
    try {
      combined.throwIfAborted()
      const displayed = await attention({ action: 'show', ownerToken, requestId, expiresAt: deadline, text: body.replace(/\s+/gu, ' ').trim() })
      return displayed && !combined.aborted && Date.now() < deadline && hasCurrentOwner()
    } finally {
      combined.removeEventListener('abort', cancel)
      if (systemController === controller) systemController = undefined
    }
  }

  const pending = new Map<string, { target: ReminderTarget; settle(value: boolean): void }>()
  const unsubscribe = options.desktop.subscribe((event) => {
    if (event.type === 'closed' || (event.type === 'visibility-state' && !event.visible)
      || (event.type === 'sleep-state' && event.sleeping)) {
      if (voiceTarget && event.petId === voiceTarget.petId && event.ownerToken === voiceTarget.ownerToken
        && event.generation === voiceTarget.generation) voiceController?.abort(new Error('reminder window unavailable'))
      for (const [id, entry] of pending) {
        if (event.petId !== entry.target.petId || event.ownerToken !== entry.target.ownerToken
          || event.generation !== entry.target.generation) continue
        pending.delete(id); entry.settle(false)
        void options.desktop.notice({ ...entry.target, text: '提醒', reminder: { action: 'cancel', requestId: id } })
          .catch((error: unknown) => { options.onError(error) })
      }
      return
    }
    if (event.type !== 'reminder-receipt' || !event.requestId) return
    const entry = pending.get(event.requestId)
    if (!entry || event.petId !== entry.target.petId || event.ownerToken !== entry.target.ownerToken
      || event.generation !== entry.target.generation) return
    pending.delete(event.requestId); entry.settle(event.displayed)
  })
  const runner = new TodoReminderRunner({
    todos: {
      list: signal => options.list(signal),
      markReminded: async (_id, _updated, _last, _at, signal) => {
        const acquired = lease
        if (!acquired) return false
        try { return await options.confirm(acquired, signal) } finally { release() }
      },
    },
    selectSpeaker: () => {
      target = options.target()
      systemOwner = target === undefined && options.desktop.reminderAttention !== undefined ? options.systemTarget?.() : undefined
      return Promise.resolve(target?.petId ?? (systemOwner === undefined ? null : 'system'))
    },
    prepare: async (todo, _now, signal) => {
      const acquired = await options.acquire(
        { id: todo.id, updatedAt: todo.updatedAt, lastRemindedAt: todo.lastRemindedAt }, 60_000, signal,
      )
      if (!acquired) return false
      lease = acquired
      signal.addEventListener('abort', release, { once: true })
      detachLeaseAbort = () =>{  signal.removeEventListener('abort', release) }
      if (signal.aborted) { release(); signal.throwIfAborted() }
      try { if (!await options.validate(acquired, signal)) { release(); return false } } catch (error) { release(); throw error }
      return true
    },
    cleanup: release,
    ...(options.formatReminder ? { formatReminder: options.formatReminder } : {}),
    display: async (petId, text, _duration, signal) => {
      const expected = target
      const acquired = lease
      if (!acquired) return false
      if (expected === undefined && systemOwner !== undefined) return displaySystem(systemOwner, text, acquired.expiresAt, signal)
      if (!expected || expected.petId !== petId || !available(expected)) { release(); return false }
      const requestId = randomUUID()
      return new Promise<boolean>((resolve, reject) => {
        const cleanup = () => { signal.removeEventListener('abort', abort); pending.delete(requestId) }
        const abort = () => {
          cleanup()
          void options.desktop.notice({ ...expected, text: '提醒', reminder: { action: 'cancel', requestId } }).catch((error: unknown) => { options.onError(error) })
          reject(reminderError(signal.reason))
        }
        pending.set(requestId, {
          target: expected,
          settle(displayed) {
            cleanup()
            const accepted = displayed && Date.now() < acquired.expiresAt && available(expected)
            if (!accepted) release()
            resolve(accepted)
          },
        })
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { abort(); return }
        void options.desktop.notice({ ...expected, text, reminder: { action: 'show', requestId, expiresAt: acquired.expiresAt } }).catch((error: unknown) => { cleanup(); release(); reject(reminderError(error)) })
      })
    },
    voice: async (_petId, text, signal) => {
      if (!options.canPlayVoice?.() || !options.synthesize || !options.subscribeVoice || !available(target)) {
        options.onVoiceOutcome?.('skipped'); return 'skipped'
      }
      const activeTarget = target
      const controller = new AbortController(); voiceController = controller; voiceTarget = activeTarget
      const combined = AbortSignal.any([signal, controller.signal])
      const unsubscribeVoice = options.subscribeVoice(refresh)
      if (!unsubscribeVoice) { voiceController = undefined; voiceTarget = undefined; options.onVoiceOutcome?.('skipped'); return 'skipped' }
      const playbackState = { started: false }
      const emitStart = (): void => {
        if (disposed || combined.aborted || !available(activeTarget)) return
        playbackState.started = true
        void options.desktop.command({ ...activeTarget, kind: 'speaking', speaking: true }).catch((error: unknown) => {
          if (!disposed && !combined.aborted && available(activeTarget)) {
            options.onError(error)
          }
        })
      }
      const emitLevel = (level: number): void => {
        if (!playbackState.started || disposed || combined.aborted || !available(activeTarget)) return
        void options.desktop.command({ ...activeTarget, kind: 'speaking', speaking: true, level }).catch((error: unknown) => {
          if (!disposed && !combined.aborted && available(activeTarget)) {
            options.onError(error)
          }
        })
      }
      try {
        refresh(); combined.throwIfAborted()
        const pcm = await options.synthesize(text, combined)
        refresh(); combined.throwIfAborted()
        await (options.play
          ? options.play(pcm, combined, emitStart, emitLevel)
          : playReminderPcm(pcm, combined, emitStart, emitLevel))
        refresh(); combined.throwIfAborted()
        options.onVoiceOutcome?.('played'); return 'played'
      } catch (error) {
        options.onVoiceOutcome?.('failed')
        if (!combined.aborted) options.onError(error)
        return 'failed'
      } finally {
        unsubscribeVoice()
        if (playbackState.started && !disposed && available(activeTarget)) {
          void options.desktop.command({ ...activeTarget, kind: 'speaking', speaking: false }).catch((error: unknown) => {
            if (!disposed && !combined.aborted && available(activeTarget)) {
              options.onError(error)
            }
          })
        }
        if (voiceController === controller) { voiceController = undefined; voiceTarget = undefined }
      }
    },
  })
  runner.start((error) => { options.onError(error) })
  return { refresh, dispose() {
    disposed = true
    release()
    voiceController?.abort(new Error('reminder client disposed'))
    systemController?.abort()
    runner.dispose()
    unsubscribe()
    for (const entry of pending.values()) entry.settle(false)
    pending.clear()
  } }
}
