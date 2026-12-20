/**
 * 网页端桌宠原版点击音效播放器（与 `dsh-pet/src/client/pet/click-sound.ts` 同源）。
 * 仅保留原版清脆点击音效 `click-duck.wav`（单例复用、音量 0.5、100ms 连点节流不叠音），
 * 不播放任何离线预录静态人声，避免与实时鲸鱼娘（晓伊）语音播报冲突。
 */

/** 兼容调用方保留的事件分类；仅 `'tap'` 触发原版点击音效，其余事件静默。 */
export type WebPetVoiceClipKind = 'tap' | 'pet' | 'feed' | 'protest' | 'done' | 'error' | 'sleep' | 'wake'

/** 网页端点击音效播放器配置。 */
export interface WebPetVoicePackOptions {
  /** 是否允许播放（汇总 `clickSound` 开关、静默、隐藏、通话/播报互斥等门禁）。 */
  readonly canPlay: () => boolean
  /** 音量（0..1，默认 0.5，与原版 `dsh-pet` 一致）。 */
  readonly volume?: number
  /** 可选时钟函数（便于单测确定性推进节流窗口）。 */
  readonly now?: () => number
}

/** 单次触发可选参数（保留兼容签名）。 */
export interface WebPetVoicePlayOptions {
  /** 为 `true` 时跳过 100ms 节流窗口（默认遵循 100ms 节流）。 */
  readonly force?: boolean
}

/** 网页端点击音效播放器句柄。 */
export interface WebPetVoicePackPlayer {
  /** 在用户指针手势内预热（保留与调用方一致的接口契约）。 */
  readonly unlock: () => void
  /** 仅当 `kind === 'tap'` 时播放原版 `click-duck.wav`；其余分类一律静默返回 `false`。 */
  readonly play: (kind: WebPetVoiceClipKind, options?: WebPetVoicePlayOptions) => boolean
  /** 立即停止当前点击音效。 */
  readonly stop: () => void
  /** 停止播放并永久释放播放器。 */
  readonly dispose: () => void
}

/** 原版 `dsh-pet` 点击小鸭音效（构建期由 `tsdown.config.ts` 内联为 `data:audio/wav;base64,...`）。 */
const CLICK_DUCK_SFX_URL = new URL('./voices/click-duck.wav', import.meta.url).href
const CLICK_SFX_THROTTLE_MS = 100
const DEFAULT_CLICK_VOLUME = 0.5

function clampVolume(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_CLICK_VOLUME
  return Math.max(0, Math.min(1, raw))
}

function stopAudioElement(audio: HTMLAudioElement): void {
  try {
    if (typeof audio.pause === 'function') audio.pause()
    if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src')
    if (typeof audio.load === 'function') audio.load()
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug('[ui-avenlo-pet] voice pack audio cleanup fallback:', error)
    }
  }
}

/**
 * 创建网页端原版点击音效播放器（单例复用 `click-duck.wav`，100ms 节流，无静态人声）。
 * @param options 门禁、音量与可选时钟配置。
 * @returns 播放器句柄。
 */
export function createWebPetVoicePackPlayer(options: WebPetVoicePackOptions): WebPetVoicePackPlayer {
  const now = options.now ?? (() => Date.now())
  const volume = clampVolume(options.volume)
  let clickAudio: HTMLAudioElement | undefined
  let lastClickAt = Number.NEGATIVE_INFINITY
  let disposed = false

  const unlock = (): void => {
    // HTMLAudioElement 在真实用户手势内调用 play() 即可直接起播。
  }

  const stop = (): void => {
    const current = clickAudio
    if (current === undefined) return
    try {
      if (typeof current.pause === 'function') current.pause()
      current.currentTime = 0
    } catch (error) {
      if (!(error instanceof DOMException)) {
        console.debug('[ui-avenlo-pet] voice pack stop currentTime fallback:', error)
      }
    }
  }

  const play = (kind: WebPetVoiceClipKind, playOptions?: WebPetVoicePlayOptions): boolean => {
    if (disposed || kind !== 'tap' || !options.canPlay()) return false
    const currentMs = now()
    if (playOptions?.force !== true && currentMs - lastClickAt < CLICK_SFX_THROTTLE_MS) {
      return false
    }
    let created: HTMLAudioElement | undefined
    try {
      const AudioCtor = globalThis.Audio
      if (typeof AudioCtor !== 'function') return false
      let audio = clickAudio
      if (audio === undefined) {
        created = new AudioCtor(CLICK_DUCK_SFX_URL)
        audio = created
      }
      audio.volume = volume
      try {
        audio.currentTime = 0
      } catch (error) {
        if (!(error instanceof DOMException)) {
          console.debug('[ui-avenlo-pet] voice pack click rewind fallback:', error)
        }
      }
      const playResult = audio.play()
      clickAudio = audio
      lastClickAt = currentMs
      void Promise.resolve(playResult).catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'NotAllowedError')) {
          console.debug('[ui-avenlo-pet] voice pack click playback skipped:', error)
        }
      })
      return true
    } catch {
      const toStop = created ?? clickAudio
      clickAudio = undefined
      if (toStop !== undefined) stopAudioElement(toStop)
      return false
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const current = clickAudio
    clickAudio = undefined
    if (current !== undefined) stopAudioElement(current)
  }

  return { unlock, play, stop, dispose }
}
