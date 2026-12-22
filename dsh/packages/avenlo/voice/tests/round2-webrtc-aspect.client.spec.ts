import { describe, expect, it } from 'vitest'
import {
  computeAspectPreservingVideoConstraints,
  enrichViewportWithEncodedAspect,
  SKYDIVE_VIDEO_CONSTRAINTS,
  type ClientWebRtcStreamViewport,
} from '../src/client/aliyun-webrtc.js'

describe('Round 2 P1-4b: Client WebRTC 16:10->16:9 aspect preservation', () => {
  it('computes aspect-preserving 16:10 H.264 constraints and pillarbox un-padding rect', () => {
    expect(SKYDIVE_VIDEO_CONSTRAINTS.height).toEqual({ ideal: 800, max: 1200 })

    const constraints = computeAspectPreservingVideoConstraints(2560, 1600, { maxFps: 30 })
    expect(constraints).toEqual({
      width: { ideal: 1280, max: 1920 },
      height: { ideal: 800, max: 1200 },
      aspectRatio: { ideal: 1.6 },
      frameRate: { ideal: 30, max: 30 },
    })

    const baseVp: ClientWebRtcStreamViewport = {
      displayId: 'display-1610',
      physicalBounds: { x: 0, y: 0, width: 2560, height: 1600 },
      logicalBounds: { x: 0, y: 0, width: 1707, height: 1067 },
      dpiScale: 1.5,
      captureEpoch: 2,
    }
    const pillarboxed = enrichViewportWithEncodedAspect(baseVp, 1280, 720)
    expect(pillarboxed?.encodedFrameSize).toEqual({ width: 1280, height: 720 })
    expect(pillarboxed?.encodedContentRect?.left).toBeCloseTo(0.05, 5)
    expect(pillarboxed?.encodedContentRect?.width).toBeCloseTo(0.9, 5)

    const native1610 = enrichViewportWithEncodedAspect(baseVp, 1280, 800)
    expect(native1610?.encodedFrameSize).toEqual({ width: 1280, height: 800 })
    expect(native1610?.encodedContentRect).toEqual({ left: 0, top: 0, width: 1, height: 1 })
  })
})
