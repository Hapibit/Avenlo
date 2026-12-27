/**
 * 内置「晓伊」鲸鱼娘离线桌宠语音包播放器。
 * 通过静态 `new URL('./voices/<file>.mp3', import.meta.url).href` 引用全部 15 条音频，
 * 由 Vite 直接打包进安装产物；支持同分类不重复轮播、分类冷却、切新停旧与静默异常兜底。
 */

/** 桌宠离线语音包事件分类。 */
export type PetVoiceClipKind = 'tap' | 'pet' | 'feed' | 'protest' | 'done' | 'error' | 'sleep' | 'wake'

/** 离线语音包播放器配置。 */
export interface PetVoicePackOptions {
  /** 是否允许播放（汇总静默、开关、隐藏、通话/语音播报互斥等门禁）。 */
  readonly canPlay: () => boolean
  /** 播放音量（0..1，默认 0.72）。 */
  readonly volume?: number
  /** 可选时钟函数（便于单测确定性推进冷却）。 */
  readonly now?: () => number
}

/** 离线语音包播放器句柄。 */
export interface PetVoicePackPlayer {
  /** 按分类轮播一条语音；受门禁或冷却拦截时返回 `false`。 */
  readonly play: (kind: PetVoiceClipKind) => boolean
  /** 立即停止当前正在播放的语音。 */
  readonly stop: () => void
  /** 停止播放并永久释放播放器。 */
  readonly dispose: () => void
}

const VOICE_CLIP_URLS: Readonly<Record<PetVoiceClipKind, readonly string[]>> = {
  tap: [
    new URL('./voices/tap-1.mp3', import.meta.url).href,
    new URL('./voices/tap-2.mp3', import.meta.url).href,
    new URL('./voices/tap-3.mp3', import.meta.url).href,
  ],
  pet: [
    new URL('./voices/pet-1.mp3', import.meta.url).href,
    new URL('./voices/pet-2.mp3', import.meta.url).href,
  ],
  feed: [
    new URL('./voices/feed-1.mp3', import.meta.url).href,
    new URL('./voices/feed-2.mp3', import.meta.url).href,
    new URL('./voices/feed-3.mp3', import.meta.url).href,
  ],
  protest: [
    new URL('./voices/protest-1.mp3', import.meta.url).href,
    new URL('./voices/protest-2.mp3', import.meta.url).href,
  ],
  done: [
    new URL('./voices/done-1.mp3', import.meta.url).href,
    new URL('./voices/done-2.mp3', import.meta.url).href,
  ],
  error: [
    new URL('./voices/error-1.mp3', import.meta.url).href,
  ],
  sleep: [
    new URL('./voices/sleep-1.mp3', import.meta.url).href,
  ],
  wake: [
    new URL('./voices/wake-1.mp3', import.meta.url).href,
  ],
}

const VOICE_COOLDOWN_MS: Readonly<Record<PetVoiceClipKind, number>> = {
  tap: 1200,
  pet: 1600,
  feed: 1200,
  protest: 2500,
  done: 3000,
  error: 3000,
  sleep: 2000,
  wake: 2000,
}

const DEFAULT_VOICE_VOLUME = 0.72

function clampVolume(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_VOICE_VOLUME
  return Math.max(0, Math.min(1, raw))
}

function stopAudioElement(audio: HTMLAudioElement): void {
  try {
    if (typeof audio.pause === 'function') audio.pause()
    if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src')
    if (typeof audio.load === 'function') audio.load()
  } catch (error: unknown) {
    if (!(error instanceof DOMException || error instanceof TypeError)) {
      console.warn('pet-voice-pack: audio cleanup fallback', error instanceof Error ? error.name : typeof error)
    }
  }
}

/**
 * 创建内置离线桌宠语音包播放器。
 * @param options 门禁、音量与可选时钟配置。
 * @returns 播放器句柄。
 */
export function createPetVoicePackPlayer(options: PetVoicePackOptions): PetVoicePackPlayer {
  const now = options.now ?? (() => Date.now())
  const volume = clampVolume(options.volume)
  const lastPlayedAt = new Map<PetVoiceClipKind, number>()
  const lastIndexByKind = new Map<PetVoiceClipKind, number>()
  let activeAudio: HTMLAudioElement | undefined
  let activeRelease: (() => void) | undefined
  let disposed = false

  const stop = (): void => {
    const release = activeRelease
    if (release !== undefined) {
      release()
      return
    }
    const current = activeAudio
    if (current === undefined) return
    activeAudio = undefined
    stopAudioElement(current)
  }

  const play = (kind: PetVoiceClipKind): boolean => {
    if (disposed || !options.canPlay()) return false
    const clips = VOICE_CLIP_URLS[kind]
    if (clips.length === 0) return false
    const currentMs = now()
    const lastAt = lastPlayedAt.get(kind)
    if (lastAt !== undefined && currentMs - lastAt < VOICE_COOLDOWN_MS[kind]) return false

    const nextIndex = ((lastIndexByKind.get(kind) ?? -1) + 1) % clips.length
    const url = clips[nextIndex]
    if (url === undefined) return false

    lastIndexByKind.set(kind, nextIndex)
    lastPlayedAt.set(kind, currentMs)
    stop()

    try {
      if (typeof Audio !== 'function') return false
      const audio = new Audio(url)
      audio.volume = volume
      try {
        audio.currentTime = 0
      } catch (seekError: unknown) {
        if (!(seekError instanceof DOMException || seekError instanceof TypeError)) {
          console.warn('pet-voice-pack: reset currentTime fallback', seekError instanceof Error ? seekError.name : typeof seekError)
        }
      }
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        if (typeof audio.removeEventListener === 'function') {
          audio.removeEventListener('ended', release)
          audio.removeEventListener('error', release)
        }
        if (activeAudio === audio) activeAudio = undefined
        if (activeRelease === release) activeRelease = undefined
        stopAudioElement(audio)
      }
      if (typeof audio.addEventListener === 'function') {
        audio.addEventListener('ended', release)
        audio.addEventListener('error', release)
      }
      activeAudio = audio
      activeRelease = release
      void Promise.resolve(audio.play()).catch((error: unknown) => {
        release()
        if (!(error instanceof DOMException && error.name === 'NotAllowedError')) {
          console.debug('pet-voice-pack: audio playback skipped:', error)
        }
      })
      return true
    } catch {
      activeAudio = undefined
      activeRelease = undefined
      return false
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stop()
    lastPlayedAt.clear()
    lastIndexByKind.clear()
  }

  return { play, stop, dispose }
}
