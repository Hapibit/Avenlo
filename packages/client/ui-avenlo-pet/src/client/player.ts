/**
 * 选择性移植 PC2005-cloud/dsh-pet c25386848f70f6e40902e4376f6e7b1e196bc326
 * src/client/pet/animation/animation.ts、runtime/electron-helper/sprite/playback.js
 * 的 A/B 视频换源与资源释放；移除 URL 点播、随机动作和旧 SDK，改用真实首帧及严格代次校验。
 *
 * MIT License
 * Copyright (c) 2026 PC2005-cloud
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { computeClipWatchdogMs, isNearClipEnd } from './clip-watchdog.ts'

/** 双视频播放器使用的 DOM 能力；HTMLVideoElement 可直接传入。 */
export interface PetVideoTarget extends EventTarget {
  src: string
  loop: boolean
  muted: boolean
  autoplay: boolean
  playsInline: boolean
  readonly paused: boolean
  readonly ended?: boolean
  readonly currentTime?: number
  readonly duration?: number
  readonly readyState?: number
  classList: Pick<DOMTokenList, 'add' | 'remove'>
  load(): void
  play(): Promise<void>
  pause(): void
  removeAttribute(name: string): void
  requestVideoFrameCallback?(callback: VideoFrameRequestCallback): number
  cancelVideoFrameCallback?(handle: number): void
}

/** 来自已获准形象包的 Blob 素材，不接受外部 URL。 */
export interface PetPlayerAppearance {
  id: string
  version: string
  appearanceRevision: number
  actions: readonly { name: string; role: 'idle' | 'action' | 'speaking'; blob: Blob }[]
}

/** 动作与当前形象、渲染器实例的关联身份。 */
export interface PetPlayerCommand {
  commandId: string
  appearanceId: string
  appearanceVersion: string
  appearanceRevision: number
  rendererGeneration: number
  name: string
  /** 本地机械调度不向Host上报回执；仍走同一播放/首帧/释放路径。 */
  local?: boolean
}

/** 真实播放进展；idle 自播不产生用户动作回执。 */
export interface PetPlayerReceipt extends PetPlayerCommand {
  status: 'playing' | 'ended' | 'failed' | 'cancelled'
  reason?: string
}

/** 每个播放器实例独享其两个元素及 Blob URL。 */
export interface PetPlayerOptions {
  front: PetVideoTarget
  back: PetVideoTarget
  rendererGeneration: number
  onReceipt(receipt: PetPlayerReceipt): void
  /** 内部待机恢复失败，不代表用户动作回执。 */
  onDiagnostic?(diagnostic: { stage: 'idle-recovery'; reason: 'asset-load' | 'decode-error' | 'play-rejected' | 'play-not-running' | 'load-timeout' | 'stop-unconfirmed' }): void
  /** 本地机械动作结束后交给调度器决定下一段；Host命令仍走回执与idle恢复。 */
  onLocalEnded?(command: PetPlayerCommand): void
  loadTimeoutMs: number
}

/** 准备形象、执行单个命令与释放播放器。 */
export interface PetPlayer {
  /** 首帧准备成功后提交形象，失败保留此前有效形象；不产生动作回执。 */
  setAppearance(input: PetPlayerAppearance): Promise<void>
  /** 拒绝项不产生回执，接受项最多一条 playing 及一个终态；不排队。 */
  play(command: PetPlayerCommand, options?: { local?: boolean; loop?: boolean }): { accepted: true } | { accepted: false; reason: string }
  /** 停播、清源与释放后才报告 cancelled；无法确认停播则报告 failed。 */
  cancel(commandId: string): void
  dispose(): void
}

interface VideoRun {
  video: PetVideoTarget
  url: string
  appearance: PetPlayerAppearance
  kind: 'appearance' | 'command' | 'idle' | 'local'
  loop: boolean
  command?: PetPlayerCommand | undefined
  valid: boolean
  terminal: boolean
  started: boolean
  loaded: boolean
  playResolved: boolean
  preparing: boolean
  preparationFailure?: string | undefined
  timer?: ReturnType<typeof setTimeout> | undefined
  completionTimer?: ReturnType<typeof setTimeout> | undefined
  stallTimer?: ReturnType<typeof setTimeout> | undefined
  idleStableTimer?: ReturnType<typeof setTimeout> | undefined
  committedAt?: number | undefined
  stallEventSeen: boolean
  stallStrikes: number
  lastCheckedTime?: number | undefined
  frame?: number | undefined
  loadedListener: EventListener
  errorListener: EventListener
  endedListener: EventListener
  pauseListener: EventListener
  stallListener: EventListener
  progressListener: EventListener
  metadataListener: EventListener
  resolve?: (() => void) | undefined
  reject?: ((error: Error) => void) | undefined
}

const STALL_CHECK_MS = 2_500
const IDLE_STABLE_RESET_MS = 5_000
const IDLE_RECOVERY_BACKOFF_MS = [1_000, 3_000, 10_000, 30_000] as const

function readCurrentTime(video: PetVideoTarget): number | undefined {
  const cur = video.currentTime
  return typeof cur === 'number' && Number.isFinite(cur) ? cur : undefined
}

function isBoundaryRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate untrusted renderer/bridge appearance payloads at boundary without suppressing type checks.
 * @param rawInput - Untrusted appearance payload received across the renderer/bridge boundary.
 * @returns Validated {@link PetPlayerAppearance} containing exactly one idle action and supported video blobs.
 */
export function validatePetPlayerAppearance(rawInput: unknown): PetPlayerAppearance {
  if (!isBoundaryRecord(rawInput)
    || typeof rawInput.id !== 'string' || rawInput.id.length === 0
    || typeof rawInput.version !== 'string' || rawInput.version.length === 0
    || typeof rawInput.appearanceRevision !== 'number'
    || !Number.isSafeInteger(rawInput.appearanceRevision)
    || rawInput.appearanceRevision < 1
    || !Array.isArray(rawInput.actions)) {
    throw new Error('invalid appearance identity')
  }
  const names = new Set<string>()
  let idleCount = 0
  const actions: PetPlayerAppearance['actions'] = rawInput.actions.map((rawAction: unknown) => {
    if (!isBoundaryRecord(rawAction) || typeof rawAction.name !== 'string' || rawAction.name.length === 0 || names.has(rawAction.name)) {
      throw new Error('invalid or duplicate appearance action')
    }
    names.add(rawAction.name)
    const role = rawAction.role
    if (role !== 'idle' && role !== 'action' && role !== 'speaking') {
      throw new Error('invalid appearance role')
    }
    if (role === 'idle') idleCount += 1
    const blob: unknown = rawAction.blob
    if (!(blob instanceof Blob)
      || blob.size === 0
      || !['video/webm', 'video/quicktime'].includes(blob.type)) {
      throw new Error('unsupported appearance media')
    }
    return { name: rawAction.name, role, blob }
  })
  if (idleCount !== 1) throw new Error('appearance requires exactly one idle')
  return {
    id: rawInput.id,
    version: rawInput.version,
    appearanceRevision: rawInput.appearanceRevision,
    actions,
  }
}

/**
 * 创建只接受 Blob 的双视频播放器。
 * @param options 独占元素、渲染代次、回执接收器和加载超时。
 * @returns 播放器；调用者卸载时必须 dispose。
 */
export function createPetPlayer(options: PetPlayerOptions): PetPlayer {
  if (options.front === options.back
    || !Number.isFinite(options.loadTimeoutMs)
    || options.loadTimeoutMs <= 0
    || !Number.isSafeInteger(options.rendererGeneration)
    || options.rendererGeneration < 1) throw new Error('invalid pet player options')
  let disposed = false
  let appearance: PetPlayerAppearance | undefined
  let current: VideoRun | undefined
  let pending: VideoRun | undefined
  let idleRecoveryAttempt = 0
  let diagnosticReportedForStreak = false
  let idleRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  const seen = new Set<string>()
  const owners = new Map<PetVideoTarget, VideoRun>()
  const ownsPending = (run: VideoRun): boolean => !disposed && run.valid && pending === run
  const isLiveCurrent = (run: VideoRun): boolean => !disposed && run.valid && current === run && !run.terminal

  const clearIdleRecoveryTimer = (): void => {
    if (idleRecoveryTimer !== undefined) {
      clearTimeout(idleRecoveryTimer)
      idleRecoveryTimer = undefined
    }
  }

  const resetIdleRecoveryState = (): void => {
    idleRecoveryAttempt = 0
    diagnosticReportedForStreak = false
    clearIdleRecoveryTimer()
  }

  const docTarget = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : undefined
  const onVisibilityChange = (): void => {
    if (disposed || docTarget?.visibilityState !== 'visible') return
    const hadPendingRecovery = idleRecoveryTimer !== undefined
    resetIdleRecoveryState()
    if (hadPendingRecovery) restoreIdle()
  }
  docTarget?.addEventListener('visibilitychange', onVisibilityChange)

  const clearTimer = (run: VideoRun): void => {
    if (run.timer !== undefined) clearTimeout(run.timer)
    run.timer = undefined
  }

  const clearPostCommitTimers = (run: VideoRun): void => {
    if (run.completionTimer !== undefined) clearTimeout(run.completionTimer)
    run.completionTimer = undefined
    if (run.stallTimer !== undefined) clearTimeout(run.stallTimer)
    run.stallTimer = undefined
    if (run.idleStableTimer !== undefined) clearTimeout(run.idleStableTimer)
    run.idleStableTimer = undefined
  }

  const detachRunListeners = (run: VideoRun): void => {
    run.video.removeEventListener('loadeddata', run.loadedListener)
    run.video.removeEventListener('error', run.errorListener)
    run.video.removeEventListener('ended', run.endedListener)
    run.video.removeEventListener('pause', run.pauseListener)
    run.video.removeEventListener('stalled', run.stallListener)
    run.video.removeEventListener('waiting', run.stallListener)
    run.video.removeEventListener('playing', run.progressListener)
    run.video.removeEventListener('timeupdate', run.progressListener)
    run.video.removeEventListener('durationchange', run.metadataListener)
    run.video.removeEventListener('loadedmetadata', run.metadataListener)
  }

  const stopVideo = (video: PetVideoTarget, stillOwned: () => boolean): boolean => {
    let stopped = true
    if (!stillOwned()) return stopped
    try { video.pause() } catch (_error) { stopped = false /* 调用失败不能证明停止。 */ }
    if (!video.paused) stopped = false
    if (!stillOwned()) return stopped
    try { video.removeAttribute('src') } catch (_error) { stopped = false /* 仍尝试 load 终止媒体。 */ }
    if (!stillOwned()) return stopped
    try { video.load() } catch (_error) { stopped = false /* 由 failed 回执保留未知停止结果。 */ }
    if (stillOwned()) video.classList.remove('is-front')
    return stopped
  }

  const retire = (run: VideoRun): boolean => {
    run.valid = false
    clearTimer(run)
    clearPostCommitTimers(run)
    detachRunListeners(run)
    if (run.frame !== undefined) run.video.cancelVideoFrameCallback?.(run.frame)
    run.frame = undefined
    const stillOwned = (): boolean => owners.get(run.video) === run
    const stopped = stopVideo(run.video, stillOwned)
    URL.revokeObjectURL(run.url)
    if (stillOwned()) owners.delete(run.video)
    return stopped
  }

  const report = (run: VideoRun, status: PetPlayerReceipt['status'], reason?: string): void => {
    if (!run.command || run.terminal) return
    if (status !== 'playing') run.terminal = true
    options.onReceipt({ ...run.command, status, ...(reason ? { reason } : {}) })
  }

  const completeEnded = (run: VideoRun): void => {
    if (!run.valid || current !== run || !run.started || !run.command || run.loop) return
    finish(run, 'ended', 'video-ended')
    if (run.kind === 'local') options.onLocalEnded?.(run.command)
    else restoreIdle()
  }

  const armCompletionWatchdog = (run: VideoRun): void => {
    if (disposed || !run.valid || current !== run || run.terminal || run.loop) return
    if (run.completionTimer !== undefined) clearTimeout(run.completionTimer)
    const elapsed = run.committedAt === undefined ? 0 : Math.max(0, Date.now() - run.committedAt)
    const delayMs = Math.max(100, computeClipWatchdogMs(run.video.duration) - elapsed)
    run.completionTimer = setTimeout(() => {
      run.completionTimer = undefined
      if (disposed || !run.valid || current !== run || run.terminal || run.loop) return
      if (isNearClipEnd(run.video.ended, run.video.duration, readCurrentTime(run.video)) && run.command !== undefined) {
        completeEnded(run)
      } else {
        finish(run, 'failed', 'playback-stalled')
      }
    }, delayMs)
  }

  const nudgePlayback = (run: VideoRun): void => {
    if (disposed || !run.valid || current !== run || run.terminal || run.video.ended === true) return
    try {
      void run.video.play().catch(() => {
        if (!disposed && run.valid && current === run && !run.terminal && run.video.paused && run.video.ended !== true) {
          scheduleStallCheck(run)
        }
      })
    } catch (_error) {
      scheduleStallCheck(run)
    }
  }

  const scheduleStallCheck = (run: VideoRun): void => {
    if (disposed || !run.valid || current !== run || run.terminal || run.stallTimer !== undefined) return
    run.stallTimer = setTimeout(() => {
      run.stallTimer = undefined
      if (disposed || !run.valid || current !== run || run.terminal) return
      if (run.video.ended === true) {
        if (!run.loop && run.command !== undefined) completeEnded(run)
        return
      }
      const curTime = readCurrentTime(run.video)
      const progressed = curTime !== undefined && run.lastCheckedTime !== undefined
        && (run.loop ? Math.abs(curTime - run.lastCheckedTime) > 0.01 : curTime > run.lastCheckedTime + 0.01)
      const unexpectedPause = run.video.paused
      if (!unexpectedPause && progressed) {
        run.stallStrikes = 0
        run.stallEventSeen = false
        run.lastCheckedTime = curTime
        return
      }
      const stalledWhileReady = !run.video.paused
        && typeof run.video.readyState === 'number'
        && run.video.readyState >= 2
        && run.stallEventSeen
        && curTime !== undefined
        && run.lastCheckedTime !== undefined
      if (unexpectedPause || stalledWhileReady) {
        if (run.stallStrikes === 0) {
          run.stallStrikes = 1
          run.lastCheckedTime = curTime
          nudgePlayback(run)
          scheduleStallCheck(run)
        } else {
          finish(run, 'failed', 'playback-stalled')
        }
        return
      }
      run.stallStrikes = 0
      run.stallEventSeen = false
    }, STALL_CHECK_MS)
  }

  const finish = (run: VideoRun, status: 'ended' | 'failed' | 'cancelled', reason: string): void => {
    if (!run.valid) return
    // A stopped, already presented frame remains visible until another frame commits.
    // The command is settled immediately; keeping the media element is not playback.
    if (current === run && run.started && status !== 'failed' && !disposed) {
      let stopped = true
      try { run.video.pause() } catch (_error) { stopped = false }
      if (!run.video.paused) stopped = false
      if (stopped) {
        clearTimer(run)
        clearPostCommitTimers(run)
        detachRunListeners(run)
        if (run.frame !== undefined) run.video.cancelVideoFrameCallback?.(run.frame)
        run.frame = undefined
        report(run, status, reason)
        return
      }
    }
    if (pending === run) pending = undefined
    if (current === run) current = undefined
    const stopped = retire(run)
    const finalReason = stopped ? reason : 'stop-unconfirmed'
    const isIdleFailure = run.kind === 'idle' && status === 'failed'
    const canRetryStartedIdle = isIdleFailure && run.started && stopped && !run.preparing
      && idleRecoveryAttempt === 0
    const shouldBackoffIdle = isIdleFailure && stopped && !run.preparing && !canRetryStartedIdle
    if (shouldBackoffIdle && !diagnosticReportedForStreak) {
      diagnosticReportedForStreak = true
      const allowed = ['asset-load', 'decode-error', 'play-rejected', 'play-not-running', 'load-timeout', 'stop-unconfirmed'] as const
      const diagnosticReason = allowed.find(value => value === finalReason)
        ?? (finalReason === 'playback-stalled' ? 'decode-error' : 'asset-load')
      options.onDiagnostic?.({ stage: 'idle-recovery', reason: diagnosticReason })
    }
    if (run.preparing && run.command) {
      // play 尚未返回时失败属于拒绝，不能先发终态再返回 accepted。
      run.preparationFailure = finalReason
      run.terminal = true
    } else report(run, stopped ? status : 'failed', finalReason)
    run.reject?.(new Error(finalReason))
    // 已展示的待机素材首次出错时立即重试一次；连续失败则按 1s→3s→10s→30s 有界退避持续重试，
    // 永不永久放弃成空白桌宠；待恢复稳定播放或页面重新可见后清零退避计数。
    if (canRetryStartedIdle) {
      idleRecoveryAttempt = 1
      clearIdleRecoveryTimer()
      restoreIdle(run.video)
    } else if (shouldBackoffIdle) {
      scheduleIdleRecovery(run.video)
    } else if (status === 'failed' && stopped && !run.preparing && run.kind !== 'idle'
      && (run.started || run.command !== undefined)) {
      clearIdleRecoveryTimer()
      if (run.kind === 'appearance' && run.started) idleRecoveryAttempt = 1
      restoreIdle(run.video)
    }
  }

  const commit = (run: VideoRun, endedBeforeFrame = false): void => {
    if (disposed || !run.valid || pending !== run) return
    if (run.video.paused && !endedBeforeFrame) { finish(run, 'failed', 'play-not-running'); return }
    const outgoing = current
    if (outgoing) {
      current = undefined
      const stopped = retire(outgoing)
      report(outgoing, stopped ? 'cancelled' : 'failed', stopped ? 'appearance-or-action-replaced' : 'stop-unconfirmed')
      if (!stopped) { finish(run, 'failed', 'stop-unconfirmed'); return }
      if (!ownsPending(run)) return
    }
    pending = undefined
    current = run
    run.started = true
    run.committedAt = Date.now()
    clearTimer(run)
    if (run.kind === 'appearance') {
      appearance = run.appearance
      resetIdleRecoveryState()
    } else if (run.kind !== 'idle') {
      resetIdleRecoveryState()
    } else if (idleRecoveryAttempt > 0) {
      run.idleStableTimer = setTimeout(() => {
        run.idleStableTimer = undefined
        if (!disposed && run.valid && current === run) resetIdleRecoveryState()
      }, IDLE_STABLE_RESET_MS)
    }
    run.video.classList.add('is-front')
    run.resolve?.()
    report(run, 'playing')
    if (endedBeforeFrame || !isLiveCurrent(run)) return
    run.video.addEventListener('pause', run.pauseListener)
    run.video.addEventListener('stalled', run.stallListener)
    run.video.addEventListener('waiting', run.stallListener)
    run.video.addEventListener('playing', run.progressListener)
    run.video.addEventListener('timeupdate', run.progressListener)
    if (!run.loop) {
      run.video.addEventListener('durationchange', run.metadataListener)
      run.video.addEventListener('loadedmetadata', run.metadataListener)
      armCompletionWatchdog(run)
    }
  }

  const prepare = (
    selected: PetPlayerAppearance,
    action: PetPlayerAppearance['actions'][number],
    kind: VideoRun['kind'],
    command?: PetPlayerCommand,
    resolve?: () => void,
    reject?: (error: Error) => void,
    loop = kind !== 'command',
    avoid?: PetVideoTarget,
  ): string | undefined => {
    const video = (current?.video ?? avoid) === options.back ? options.front : options.back
    let url: string
    try { url = URL.createObjectURL(action.blob) } catch (_error) {
      if (kind === 'idle') options.onDiagnostic?.({ stage: 'idle-recovery', reason: 'asset-load' })
      reject?.(new Error('asset-load'))
      return 'asset-load'
    }
    const run: VideoRun = {
      video, url, appearance: selected, kind, loop, command, resolve, reject,
      valid: true, terminal: false, started: false, loaded: false, playResolved: false, preparing: true,
      stallEventSeen: false, stallStrikes: 0,
      loadedListener: () => {
        if (!run.valid || pending !== run || run.loaded) return
        run.loaded = true
        let playing: Promise<void>
        try { playing = video.play() } catch (_error) { finish(run, 'failed', 'play-rejected'); return }
        playing.then(() => {
          if (!run.valid || pending !== run || disposed) {
            // 迟到的 play 兑现只可清理无人使用的旧元素，不能暂停后续拥有者。
            if (!owners.has(video)) stopVideo(video, () => !owners.has(video))
            return
          }
          run.playResolved = true
          if (video.ended === true && !run.loop && run.command !== undefined) {
            commit(run, true)
            completeEnded(run)
            return
          }
          if (video.paused) { finish(run, 'failed', 'play-not-running'); return }
          if (video.requestVideoFrameCallback) {
            run.frame = video.requestVideoFrameCallback(() => { run.frame = undefined; commit(run) })
          } else commit(run)
        }, () => { if (run.valid) finish(run, 'failed', 'play-rejected') })
      },
      errorListener: () => { if (run.valid) finish(run, 'failed', 'decode-error') },
      endedListener: () => {
        if (!run.valid || run.loop) return
        if (pending === run && !run.started && run.playResolved && run.command !== undefined) {
          if (run.frame !== undefined) {
            run.video.cancelVideoFrameCallback?.(run.frame)
            run.frame = undefined
          }
          commit(run, true)
          completeEnded(run)
          return
        }
        completeEnded(run)
      },
      pauseListener: () => {
        if (disposed || !run.valid || current !== run || run.terminal || !run.video.paused || run.video.ended === true) return
        run.stallEventSeen = true
        run.lastCheckedTime = readCurrentTime(run.video)
        nudgePlayback(run)
        scheduleStallCheck(run)
      },
      stallListener: () => {
        if (disposed || !run.valid || current !== run || run.terminal || run.video.ended === true) return
        run.stallEventSeen = true
        run.lastCheckedTime = readCurrentTime(run.video)
        scheduleStallCheck(run)
      },
      progressListener: () => {
        if (disposed || !run.valid || current !== run || run.terminal || run.video.paused || run.video.ended === true) return
        const curTime = readCurrentTime(run.video)
        const advanced = curTime === undefined || run.lastCheckedTime === undefined
          || Math.abs(curTime - run.lastCheckedTime) > 0.01
        if (run.stallEventSeen && advanced) {
          run.stallEventSeen = false
          run.stallStrikes = 0
          run.lastCheckedTime = curTime
          if (run.stallTimer !== undefined) { clearTimeout(run.stallTimer); run.stallTimer = undefined }
        }
      },
      metadataListener: () => {
        if (disposed || !run.valid || current !== run || run.terminal || run.loop) return
        armCompletionWatchdog(run)
      },
    }
    pending = run
    owners.set(video, run)
    video.addEventListener('loadeddata', run.loadedListener)
    video.addEventListener('error', run.errorListener)
    video.addEventListener('ended', run.endedListener)
    run.timer = setTimeout(() => { finish(run, 'failed', 'load-timeout') }, options.loadTimeoutMs)
    try {
      video.loop = loop
      video.muted = true
      video.autoplay = false
      video.playsInline = true
      video.src = url
      video.load()
    } catch (_error) { finish(run, 'failed', 'asset-load') }
    run.preparing = false
    return run.preparationFailure
  }

  const restoreIdle = (avoid?: PetVideoTarget): void => {
    if (disposed || (current && !current.terminal) || pending || !appearance) return
    const idle = appearance.actions.find(action => action.role === 'idle')
    if (idle) prepare(appearance, idle, 'idle', undefined, undefined, undefined, true, avoid)
  }

  const scheduleIdleRecovery = (avoid?: PetVideoTarget): void => {
    if (disposed || (current && !current.terminal) || pending || !appearance) return
    clearIdleRecoveryTimer()
    const index = Math.min(Math.max(0, idleRecoveryAttempt - 1), IDLE_RECOVERY_BACKOFF_MS.length - 1)
    const delayMs = IDLE_RECOVERY_BACKOFF_MS[index] ?? 30_000
    idleRecoveryAttempt = Math.max(1, idleRecoveryAttempt) + 1
    idleRecoveryTimer = setTimeout(() => {
      idleRecoveryTimer = undefined
      restoreIdle(avoid)
    }, delayMs)
  }

  // Receipt callbacks can synchronously dispose the player or start another run.
  const appearanceReplacementConflict = (previousCurrent: VideoRun | undefined): string | undefined => {
    if (disposed) return 'disposed'
    if (pending || (current && current !== previousCurrent)) return 'busy'
    return undefined
  }

  return {
    async setAppearance(input) {
      if (disposed) throw new Error('disposed')
      const selected = validatePetPlayerAppearance(input)
      const idle = selected.actions.find(action => action.role === 'idle')
      if (!idle) throw new Error('appearance idle missing')
      if (pending) {
        const previousCurrent = current
        finish(pending, 'cancelled', 'appearance-replaced')
        const conflict = appearanceReplacementConflict(previousCurrent)
        if (conflict) throw new Error(conflict)
      }
      clearIdleRecoveryTimer()
      return new Promise<void>((resolve, reject) => { prepare(selected, idle, 'appearance', undefined, resolve, reject) })
    },
    play(command, playOptions) {
      if (disposed) return { accepted: false, reason: 'disposed' }
      if (command.rendererGeneration !== options.rendererGeneration) return { accepted: false, reason: 'stale-renderer' }
      if (!appearance
        || command.appearanceId !== appearance.id
        || command.appearanceVersion !== appearance.version
        || command.appearanceRevision !== appearance.appearanceRevision) return { accepted: false,
        reason: 'stale-appearance' }
      const selected = appearance
      if (seen.has(command.commandId)) return { accepted: false, reason: 'duplicate-command' }
      const action = selected.actions.find(entry => entry.name === command.name)
      if (!action) return { accepted: false, reason: 'unknown-action' }
      const local = playOptions?.local === true
      if (pending && pending.kind !== 'idle' && pending.kind !== 'local') return { accepted: false, reason: 'busy' }
      if (current?.command && !current.terminal && current.kind !== 'local') return { accepted: false, reason: 'busy' }
      const afterCancellation = (previousCurrent: VideoRun | undefined): string | undefined => {
        if (disposed) return 'disposed'
        if (seen.has(command.commandId)) return 'duplicate-command'
        if (appearance !== selected) return 'stale-appearance'
        if (pending || (current && current !== previousCurrent)) return 'busy'
        return undefined
      }
      if (pending) {
        const previousCurrent = current
        finish(pending, 'cancelled', 'action-replaced-idle')
        const reason = afterCancellation(previousCurrent)
        if (reason) return { accepted: false, reason }
      }
      if (current?.kind === 'local' && !current.terminal) {
        const previousCurrent = current
        finish(current, 'cancelled', 'action-replaced-local')
        const reason = afterCancellation(previousCurrent)
        if (reason) return { accepted: false, reason }
      }
      seen.add(command.commandId)
      if (seen.size > 512) { const oldest = seen.values().next().value; if (oldest !== undefined) seen.delete(oldest) }
      clearIdleRecoveryTimer()
      const reason = prepare(selected, action, local ? 'local' : 'command', { ...command, ...(local ? { local: true } : {}) },
        undefined, undefined, playOptions?.loop ?? false)
      if (reason) {
        // 失败后若仍无人接管，只尝试准备一次 idle；已有画面与重入动作不受影响。
        restoreIdle()
        return { accepted: false, reason }
      }
      return { accepted: true }
    },
    cancel(commandId) {
      const run = pending?.command?.commandId === commandId ? pending : current?.command?.commandId === commandId ? current : undefined
      if (!run) return
      clearIdleRecoveryTimer()
      finish(run, 'cancelled', 'user-cancelled')
      restoreIdle()
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearIdleRecoveryTimer()
      docTarget?.removeEventListener('visibilitychange', onVisibilityChange)
      if (pending) finish(pending, 'cancelled', 'disposed')
      if (current) finish(current, 'cancelled', 'disposed')
      seen.clear()
    },
  }
}
