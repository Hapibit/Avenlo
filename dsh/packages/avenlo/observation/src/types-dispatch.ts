/**
 * Worker extended-dispatch, zoom-inspection, and single-hop batch result contracts
 * extracted from `@deepseek-ai/dsh-avenlo-observation/src/types`.
 *
 * @module @deepseek-ai/dsh-avenlo-observation/src/types-dispatch
 */

import type { MouseSpeedProfile } from './types-fast-control.ts'
import type {
  CaptureGeometry,
  ObservationAtomicAction,
  ObservationErrorCode,
  StableWindowHandle,
} from './types.ts'

/** Per-step extended dispatch options forwarded through single-hop `batch_act`. */
export interface BatchStepDispatchOptions {
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
}

/** Extended execution options supplied by `ObservationController` for element-token, zoom, and delivery routing. */
export interface ExtendedActionDispatchOptions {
  readonly deliveryMode?: 'background' | 'foreground'
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
  readonly multiMonitorConsented?: boolean
  readonly targetWindowHandle?: StableWindowHandle
  readonly stepDispatchOptions?: readonly BatchStepDispatchOptions[]
  readonly mouseSpeed?: MouseSpeedProfile
  readonly cornerFailSafe?: boolean
  readonly dryRun?: boolean
  readonly fastPreparedTarget?: boolean
  /** Capture a local `128x128` ROI baseline after cursor move + hover dwell, immediately before button DOWN. */
  readonly capturePreClickRoi?: boolean
  /** Full end-to-end Skydive trace correlation ID propagated from voice to worker. */
  readonly traceId?: string
}

/** Zoom inspection request dispatched through the worker's `zoom` tool. */
export interface ZoomInspectionRequest {
  readonly target?: string
  readonly pid?: number
  readonly windowId?: string
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly sourceGeometry?: CaptureGeometry
}

/** Zoom inspection result carrying optional PNG bytes and zoom geometry. */
export interface ZoomInspectionResult {
  readonly zoomId: string
  readonly pid: number
  readonly windowId: string
  readonly screenshotPng?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly captureGeometry?: CaptureGeometry
  readonly text: string
}

/** Single-hop worker execution outcome for a validated `batch` control sequence. */
export interface BatchActionDispatchResult {
  readonly batchSucceeded: boolean
  readonly totalSteps: number
  readonly completedCount: number
  readonly completedSteps: readonly Readonly<Record<string, unknown>>[]
  readonly failedStep?: {
    readonly stepIndex: number
    readonly action: ObservationAtomicAction['kind']
    readonly code: ObservationErrorCode
    readonly error: string
  }
}
