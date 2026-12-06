const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'

/**
 * 在试听按钮的用户手势中预热之后播放样音的同一个元素。
 * @param audio - 播放本次样音的复用元素。
 * @returns 元素允许播放时为 true。浏览器拦截时由样音播放界面提供控件。
 */
export async function primePreviewPlayback(audio: Pick<HTMLAudioElement, 'src' | 'play'>): Promise<boolean> {
  audio.src = SILENT_WAV
  try {
    await audio.play()
    return true
  } catch {
    return false
  }
}
