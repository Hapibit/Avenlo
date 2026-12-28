import { describe, expect, it } from 'vitest'
import { buildAnnotationCoDriveEvent, sameCoDriveAnnotation } from '../src/skydive-annotations.ts'
import type { CaptureGeometry } from '../src/types.ts'

const SAMPLE_GEOMETRY: CaptureGeometry = {
  pid: 4200,
  hwnd: 888,
  captureLeft: 100,
  captureTop: 50,
  cropWidth: 1000,
  cropHeight: 500,
  outputWidth: 1000,
  outputHeight: 500,
  capturedAt: new Date().toISOString(),
}

describe('Skydive annotations and fresh frame reuse', () => {
  it('builds click-through visual coach annotations mapping image coordinates via CaptureGeometry', () => {
    const built = buildAnnotationCoDriveEvent({
      sessionId: 'sess-coach',
      geometry: SAMPLE_GEOMETRY,
      args: {
        x: 500, y: 250, from_x: 300, from_y: 100, coordinate_space: 'image',
        annotation_shape: 'arrow', annotation_accent: 'emerald', annotation_step: 2,
        annotation_note: '点击这里导出', duration_ms: 6000,
      },
    })
    expect(built.point).toEqual({ x: 600, y: 300 })
    expect(built.annotation).toEqual({
      shape: 'arrow', accent: 'emerald', stepNumber: 2, note: '点击这里导出',
      fromPoint: { x: 400, y: 150 }, durationMs: 6000,
    })
    expect(built.event).toMatchObject({
      active: true, sessionId: 'sess-coach', phase: 'spotlight', mode: 'dry_run', label: '步骤 2 · 点击这里导出',
    })
    expect(sameCoDriveAnnotation(built.annotation, { ...built.annotation })).toBe(true)
    expect(sameCoDriveAnnotation(built.annotation, { ...built.annotation, stepNumber: 3 })).toBe(false)
  })
})
