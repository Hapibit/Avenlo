// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  AdaptiveWebRtcVideoQos,
  estimateWebRtcSavingsPct,
  resolveWebRtcVideoQosPreset,
} from '../src/client/webrtc-qos.js'

describe('Skydive Adaptive H.264 QoS', () => {
  it('throttles static screens to save 81% bandwidth and snaps back immediately on speech or turbo burst', () => {
    let clock = 10_000
    const qos = new AdaptiveWebRtcVideoQos(() => clock)
    expect(qos.currentProfile).toBe('active')
    expect(estimateWebRtcSavingsPct('active')).toBe(0)

    // 2 consecutive quiet samples -> reading (10 fps, 950 kbps, 37% savings)
    expect(qos.observeStats({ bitrateKbps: 120, framesSent: 15 })).toBeUndefined()
    const reading = qos.observeStats({ bitrateKbps: 110, framesSent: 30 })
    expect(reading).toEqual(resolveWebRtcVideoQosPreset('reading'))
    expect(estimateWebRtcSavingsPct('reading')).toBe(37)

    // 4 consecutive quiet samples -> idle_static (3 fps, 280 kbps, 81% savings)
    expect(qos.observeStats({ bitrateKbps: 90, framesSent: 39 })).toBeUndefined()
    const idle = qos.observeStats({ bitrateKbps: 85, framesSent: 42 })
    expect(idle).toEqual(resolveWebRtcVideoQosPreset('idle_static'))
    expect(estimateWebRtcSavingsPct('idle_static')).toBe(81)

    // Voice onset snaps instantly back to crisp 15 fps active and holds through boost window.
    const speechBoost = qos.boost('speech')
    expect(speechBoost).toEqual(resolveWebRtcVideoQosPreset('active'))
    clock += 1_000
    expect(qos.observeStats({ bitrateKbps: 80, framesSent: 60 })).toBeUndefined()
    expect(qos.currentProfile).toBe('active')

    // Turbo burst snaps to 30 fps / 2.2 Mbps and stays active for turbo hold window.
    const turboBoost = qos.boost('turbo')
    expect(turboBoost).toEqual(resolveWebRtcVideoQosPreset('turbo'))
    expect(turboBoost?.maxFramerate).toBe(30)
    expect(turboBoost?.maxBitrateBps).toBe(2_200_000)

    // High motion after hold window keeps active cadence without dropping to static.
    clock += 10_000
    expect(qos.observeStats({ bitrateKbps: 950, framesSent: 150 })).toEqual(resolveWebRtcVideoQosPreset('active'))
  })

  it('locks 30 FPS / 2.2 Mbps maintain-resolution when speedPriority is enabled with zero static throttle', () => {
    let clock = 10_000
    const fastQos = new AdaptiveWebRtcVideoQos(() => clock, { speedPriority: true })
    expect(fastQos.currentProfile).toBe('turbo')
    expect(fastQos.currentPreset).toEqual({
      profile: 'turbo',
      maxBitrateBps: 2_200_000,
      maxFramerate: 30,
      degradationPreference: 'maintain-resolution',
    })
    for (let i = 0; i < 6; i += 1) {
      clock += 1_500
      expect(fastQos.observeStats({ bitrateKbps: 50, framesSent: 30 * (i + 1) })).toBeUndefined()
    }
    expect(fastQos.currentProfile).toBe('turbo')
  })
})
