/** Send only newly authorized, recent frames. The voice channel never saves screen attachments. */
import type { Context } from '@deepseek-ai/cordis'

type Frame = { capturedAt: number; target: string; pngBytes: Uint8Array }
type FrameReadOptions = { readonly allowScreenTarget?: boolean }
type Pulse = {
  peekLiveFrame?(id: string, after?: number, options?: FrameReadOptions): Frame | undefined
  isLiveFrameCurrent?(id: string, capturedAt: number, target: string, options?: FrameReadOptions): boolean
}
type Encoder = { encodePreviewJpeg?(bytes: Uint8Array, max: number): Promise<Uint8Array | undefined> }

const MAX_FRAME_AGE_MS = 2_000
const MAX_JPEG_BYTES = 190 * 1024

const DISPLAY_SELECTOR = /^(?:(?:primary|all|entire|full)\s*)?(?:screen|monitor|desktop|display|主屏幕?|屏幕|显示器|桌面|全屏|全部屏幕)(?:$|[\s:#._-]|\d)/iu

/** A declined or malformed display selector must not expand a window-sharing grant. */
function isWindowLabel(target: string): boolean {
  if (typeof target !== 'string') return false
  const label = target.normalize('NFKC').trim()
  return label.length > 0 && !DISPLAY_SELECTOR.test(label)
}

function isAllowedFrameTarget(target: string, allowScreenTarget: boolean): boolean {
  if (typeof target !== 'string') return false
  return allowScreenTarget ? target.normalize('NFKC').trim().length > 0 : isWindowLabel(target)
}

export interface RealtimeFrame {
  readonly data: Uint8Array
  /** Recheck permission, target and frame freshness immediately before the socket write. */
  current(): boolean
}

/** Scope frame selection to this live call and discard frames captured before opt-in. */
export function createRealtimeFrameReader(
  ctx: Context,
  sessionId: string,
  signal: AbortSignal,
  options?: FrameReadOptions,
) {
  const allowScreenTarget = options?.allowScreenTarget === true
  const frameReadOptions = allowScreenTarget ? { allowScreenTarget: true } : undefined
  const stopped = (): boolean => signal.aborted
  let last = Date.now()
  return async (): Promise<RealtimeFrame | undefined> => {
    if (stopped()) return
    const pulse = ctx.get('avenloDesktopPulse') as Pulse | undefined
    const encoder = ctx.get('attachments') as Encoder | undefined
    const frame = frameReadOptions === undefined
      ? pulse?.peekLiveFrame?.(sessionId, last)
      : pulse?.peekLiveFrame?.(sessionId, last, frameReadOptions)
    if (!frame || !isAllowedFrameTarget(frame.target, allowScreenTarget) || frame.capturedAt <= last || !encoder?.encodePreviewJpeg) return
    const { capturedAt, target } = frame
    const fresh = (): boolean => {
      const age = Date.now() - capturedAt
      return age >= 0 && age < MAX_FRAME_AGE_MS
    }
    if (!fresh()) return
    last = capturedAt
    const data = await encoder.encodePreviewJpeg(frame.pngBytes, MAX_JPEG_BYTES)
    if (!data?.length || data.length > MAX_JPEG_BYTES || stopped()) return
    return { data, current() {
      if (signal.aborted || !fresh() || !isAllowedFrameTarget(target, allowScreenTarget)) return false
      const currentPulse = ctx.get('avenloDesktopPulse') as Pulse | undefined
      if (currentPulse?.isLiveFrameCurrent) {
        return frameReadOptions === undefined
          ? currentPulse.isLiveFrameCurrent(sessionId, capturedAt, target)
          : currentPulse.isLiveFrameCurrent(sessionId, capturedAt, target, frameReadOptions)
      }
      const latest = frameReadOptions === undefined
        ? currentPulse?.peekLiveFrame?.(sessionId)
        : currentPulse?.peekLiveFrame?.(sessionId, undefined, frameReadOptions)
      return latest?.capturedAt === capturedAt && latest.target === target
    } }
  }
}
