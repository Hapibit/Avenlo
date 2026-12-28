/**
 * 双缓冲视频节点追踪、身体盒测量、挤压关键帧以及走位/归位进度纯计算辅助。
 */
import type { PetProfile } from '@deepseek-ai/dsh-avenlo-pet/types'
import { indexAtPoint, nearestIndex } from './displays.ts'
import { squashScale } from './squash.ts'
import type { Rect } from './types.ts'

export interface BodyBox {
  width: number
  height: number
  offsetX: number
  offsetY: number
}

const clampNumber = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000

export const getMediaDurationMs = (video: HTMLVideoElement | null): number | undefined => (
  video !== null && Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : undefined
)

export const hasVideoSource = (element: HTMLVideoElement): boolean => (
  element.currentSrc !== '' || (element.getAttribute('src') ?? '') !== ''
)

export interface ElementVideoTracker {
  list(element: HTMLElement): readonly HTMLVideoElement[]
  findFrontWithSrc(element: HTMLElement): HTMLVideoElement | null
  hasAnySource(element: HTMLElement): boolean
  resolveActive(element: HTMLElement): HTMLVideoElement | null
}

export function createElementVideoTracker(): ElementVideoTracker {
  const cache = new WeakMap<HTMLElement, readonly HTMLVideoElement[]>()
  const list = (element: HTMLElement): readonly HTMLVideoElement[] => {
    let videos = cache.get(element)
    if (videos === undefined || videos.length === 0 || videos.some(el => !el.isConnected)) {
      videos = Array.from(element.querySelectorAll<HTMLVideoElement>('video'))
      cache.set(element, videos)
    }
    return videos
  }
  const findFrontWithSrc = (element: HTMLElement): HTMLVideoElement | null => {
    for (const video of list(element)) {
      if (video.classList.contains('is-front') && hasVideoSource(video)) return video
    }
    return null
  }
  const hasAnySource = (element: HTMLElement): boolean => list(element).some(hasVideoSource)
  const resolveActive = (element: HTMLElement): HTMLVideoElement | null => {
    let fallbackFront: HTMLVideoElement | null = null
    let fallbackAnySrc: HTMLVideoElement | null = null
    let first: HTMLVideoElement | null = null
    for (const video of list(element)) {
      first ??= video
      const hasSrc = hasVideoSource(video)
      const isFront = video.classList.contains('is-front')
      if (isFront && hasSrc) return video
      if (fallbackAnySrc === null && hasSrc) fallbackAnySrc = video
      if (fallbackFront === null && isFront) fallbackFront = video
    }
    return fallbackAnySrc ?? fallbackFront ?? first
  }
  return { list, findFrontWithSrc, hasAnySource, resolveActive }
}

export function computeBodyBox(element: HTMLElement, windowWidth: number, windowHeight: number): BodyBox {
  const width = Math.max(1, windowWidth)
  const height = Math.max(1, windowHeight)
  const video = element.querySelector<HTMLVideoElement>('video.is-front')
    ?? element.querySelector<HTMLVideoElement>('video')
  const vw = video?.videoWidth ?? 0
  const vh = video?.videoHeight ?? 0
  const aspect = vw > 0 && vh > 0 ? vw / vh : 16 / 9
  let bodyWidth = width
  let bodyHeight = width / aspect
  if (bodyHeight > height) {
    bodyHeight = height
    bodyWidth = height * aspect
  }
  return {
    width: bodyWidth,
    height: bodyHeight,
    offsetX: (width - bodyWidth) / 2,
    offsetY: (height - bodyHeight) / 2,
  }
}

export function buildSquashKeyframes(depth: number, horizontal: boolean): Array<{ transform: string; offset: number }> {
  return Array.from({ length: 21 }, (_, index) => {
    const primary = squashScale(index / 20, depth)
    const secondary = 1 / Math.sqrt(Math.max(0.25, primary))
    const sx = round4(horizontal ? primary : secondary)
    const sy = round4(horizontal ? secondary : primary)
    return { transform: `scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, offset: index / 20 }
  })
}

export function computeMoveProgress(input: {
  readonly video: HTMLVideoElement | null
  readonly startedPerf: number
  readonly wallStartedAt: number
  readonly frameTime: number
  readonly nowWall: number
  readonly lead: number
  readonly tail: number
  readonly nominal: number
  readonly maxProgress: number
}): { progress: number; timedOut: boolean; elapsed: number; duration: number } {
  const mediaDuration = getMediaDurationMs(input.video)
  const duration = mediaDuration ?? input.nominal
  const wallElapsed = Math.max(Math.max(0, input.frameTime - input.startedPerf), input.nowWall - input.wallStartedAt)
  const useMedia = mediaDuration !== undefined && input.video !== null
    && (input.video.ended || (!input.video.paused && Number.isFinite(input.video.currentTime) && input.video.currentTime > 0))
  const elapsed = useMedia ? (input.video.ended ? mediaDuration : input.video.currentTime * 1000) : wallElapsed
  const timedOut = wallElapsed >= Math.max(duration + 1_500, input.nominal * 2, 10_000)
  const travel = Math.max(1, duration - input.lead - input.tail)
  const rawProgress = timedOut ? 1
    : elapsed < input.lead ? 0
      : elapsed < input.lead + travel ? (elapsed - input.lead) / travel : 1
  const progress = clampNumber(rawProgress, input.maxProgress, 1)
  return { progress, timedOut, elapsed, duration }
}

export function computeWalkToProgress(input: {
  readonly video: HTMLVideoElement | null
  readonly startedPerf: number
  readonly wallStartedAt: number
  readonly frameTime: number
  readonly nowWall: number
  readonly lastWallAt: number
  readonly lastVideoSec: number | undefined
  readonly gaitClockMs: number
  readonly leadMs: number
  readonly travelBodyMs: number
  readonly durationMs: number
  readonly maxProgress: number
}): { progress: number; timedOut: boolean; gaitClockMs: number; lastVideoSec: number | undefined } {
  const wallDt = clampNumber(input.nowWall - input.lastWallAt, 0, 100)
  const wallElapsed = Math.max(input.frameTime - input.startedPerf, input.nowWall - input.wallStartedAt)
  const mediaDuration = getMediaDurationMs(input.video)
  const playing = input.video !== null && mediaDuration !== undefined && !input.video.paused
    && Number.isFinite(input.video.currentTime) && input.video.currentTime > 0
  let gaitClockMs = input.gaitClockMs
  let lastVideoSec = input.lastVideoSec
  if (playing) {
    const curSec = input.video.currentTime
    const deltaMs = lastVideoSec === undefined ? wallDt
      : curSec >= lastVideoSec ? (curSec - lastVideoSec) * 1000
        : Math.max(0, mediaDuration - lastVideoSec * 1000 + curSec * 1000)
    gaitClockMs += Math.min(250, deltaMs > 0 ? deltaMs : wallDt)
    lastVideoSec = curSec
  } else {
    lastVideoSec = undefined
    gaitClockMs += wallDt
  }
  const cycleMs = mediaDuration ?? 900
  const gaitPhase = ((playing ? input.video.currentTime * 1000 : gaitClockMs) % cycleMs) / cycleMs
  const timedOut = wallElapsed >= Math.max(input.durationMs + 1_500, 10_000)
  let progress = 1
  if (!timedOut) {
    const effectiveElapsed = Math.max(gaitClockMs, wallElapsed)
    if (effectiveElapsed < input.leadMs) progress = 0
    else if (effectiveElapsed < input.leadMs + input.travelBodyMs && input.travelBodyMs > 0) {
      const raw = (effectiveElapsed - input.leadMs) / input.travelBodyMs
      const smooth = raw * raw * (3 - 2 * raw)
      progress = clampNumber(
        smooth + 0.035 * Math.sin(gaitPhase * Math.PI * 2) * Math.sin(raw * Math.PI),
        input.maxProgress,
        1,
      )
    }
  }
  return { progress: Math.max(input.maxProgress, progress), timedOut, gaitClockMs, lastVideoSec }
}

export function computeHomeTarget(
  home: Pick<PetProfile, 'anchor' | 'offsetX' | 'offsetY'> | undefined,
  normalScreen: { x: number; y: number },
  normalWindow: { width: number; height: number },
  areas: Rect[],
  panels: Rect[],
): { x: number; y: number } {
  if (home === undefined) return { x: normalScreen.x, y: normalScreen.y }
  const cx = normalScreen.x + normalWindow.width / 2
  const cy = normalScreen.y + normalWindow.height / 2
  const hit = indexAtPoint(panels, cx, cy)
  const area = areas[hit >= 0 ? hit : nearestIndex(panels, cx, cy)]
  if (area === undefined) return { x: normalScreen.x, y: normalScreen.y }
  const maxX = Math.max(area.x, area.x + area.width - normalWindow.width)
  const maxY = Math.max(area.y, area.y + area.height - normalWindow.height)
  return {
    x: clampNumber(home.anchor.endsWith('right') ? maxX - home.offsetX : area.x + home.offsetX, area.x, maxX),
    y: clampNumber(home.anchor.startsWith('bottom') ? maxY - home.offsetY : area.y + home.offsetY, area.y, maxY),
  }
}
