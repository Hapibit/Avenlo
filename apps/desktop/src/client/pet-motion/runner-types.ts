/**
 * 桌宠运动运行器公共类型契约（供 `pet-motion-runner.ts`、`pet-document-types.ts` 等共享）。
 */
import type { PetActionMeta, PetFrequency, PetPhysics, PetProfile } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopDisplay } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAffectReaction } from '../pet-affect.ts'
import type { PeekDragAllowance } from './drag-guard.ts'
import type { DragSample, ThrowSpace } from './throw.ts'
import type { Rect } from './types.ts'
import type { BodyBox } from './video-sync.ts'

export type { BodyBox } from './video-sync.ts'

export type Motion =
  | {
    kind: 'drag'
    dragging: boolean
    clipCommandId: string | undefined
    startScreenX: number
    startScreenY: number
    startWindowX: number
    startWindowY: number
    x: number
    y: number
    targetX: number
    targetY: number
    vx: number
    vy: number
    tiltDeg: number
    last: number
    trail: DragSample[]
    sling: boolean
    anchorX: number
    anchorY: number
    pointerId: number | undefined
    pointerCaptured?: boolean
    width: number
    height: number
    pendingTransientCommit?: boolean
    bodyMetrics?: BodyBox
    dragSpace?: ThrowSpace
    lockScreen?: number
    lockDisplays?: readonly PetDesktopDisplay[]
    peekAllowance?: PeekDragAllowance
    peekAllowanceChecked?: boolean
    tiltOriginSet?: boolean
    lastTiltTransform?: string
    lastScreenX: number
    lastScreenY: number
    lastMoveAt: number
    lastDpr: number
    pointerX: number
    pointerY: number
  }
  | {
    kind: 'flight'
    clipCommandId: string | undefined
    x: number
    y: number
    vx: number
    vy: number
    last: number
    previousGrounded: boolean
    lockScreen: number
    body: BodyBox
    width: number
    height: number
    started: number
    shakeUntil: number
  }
  | {
    kind: 'move'
    fromX: number
    fromY: number
    toX: number
    started: number
    wallStartedAt: number
    lead: number
    tail: number
    nominal: number
    width: number
    height: number
    pendingTransientCommit?: boolean
    clipCommandId?: string
    clipCommitted: boolean
    initialFrontVideo: HTMLVideoElement | null
    activeVideo: HTMLVideoElement | null
  }
  | {
    kind: 'walk-to'
    fromX: number
    fromY: number
    toX: number
    toY: number
    originX: number
    originY: number
    started: number
    durationMs: number
    width: number
    height: number
    returning: boolean
    taskId?: string
    priority?: 'foreground' | 'background'
    clipCommandId?: string
    clipCommitted?: boolean
    initialFrontVideo?: HTMLVideoElement | null
  }

export interface WalkToTarget {
  readonly x: number
  readonly y: number
  readonly clip?: string
  readonly returnAfterMs?: number
  readonly taskId?: string
  readonly priority?: 'foreground' | 'background'
  readonly leadSec?: number
  readonly tailSec?: number
  readonly onStartClip?: (returning: boolean) => string | undefined
  readonly onArrive?: () => void
  readonly onReturn?: () => void
  readonly onCancel?: () => void
}

export interface Behavior {
  frequency: PetFrequency
  physics: PetPhysics
  switches: { clickSound: boolean; notifications: boolean; lockScreen: boolean; tray: boolean }
  fixed: boolean
  home?: Pick<PetProfile, 'anchor' | 'offsetX' | 'offsetY'>
}

export interface PetMotionShape {
  appearance: { generation: number; catalog: { actions: readonly PetActionMeta[] } }
  element: HTMLDivElement
  squashLayer: HTMLDivElement
  disposed: boolean
  facing: 'left' | 'right'
  sleep: 'awake' | 'starting' | 'sleeping' | 'waking'
  ambient: string | undefined
  timer?: ReturnType<typeof setTimeout> | undefined
  commands?: ReadonlyMap<string, unknown>
  motion: Motion | undefined
  motionFrame: number | undefined
  lastPressAt: number
  justDraggedUntil: number
  squashAnimation: Animation | undefined
  behavior: Behavior
}

export interface PetMotionHost<TShape extends PetMotionShape = PetMotionShape> {
  readonly view: Window
  readonly container: HTMLElement
  readonly body: HTMLElement
  readonly getCurrent: () => TShape | undefined
  readonly getDisplays: () => readonly PetDesktopDisplay[]
  readonly getNormalScreen: () => { x: number; y: number }
  readonly getCurrentScreen?: () => { x: number; y: number }
  readonly getNormalWindow: () => { width: number; height: number }
  readonly getViewport?: () => { x: number; y: number }
  readonly setNormalScreen: (x: number, y: number) => void
  readonly workAreas: () => Rect[]
  readonly syncLivingRigState: () => void
  readonly stopAmbient: (shape: TShape) => void
  readonly cancelHostCommands: (shape: TShape) => void
  readonly playLocal: (shape: TShape, action: PetActionMeta, loop: boolean) => boolean
  readonly resumeWork: (shape: TShape) => void
  readonly isInteractiveBubbleLock: () => boolean
  readonly setStatus: (text: string, ttl?: number) => void
  readonly onWallImpact: (speed: number) => PetAffectReaction
  readonly applyAffectReaction: (shape: TShape, reaction: PetAffectReaction, options?: { readonly skipClip?: boolean }) => void
  readonly playReactionClip?: (shape: TShape, reaction: PetAffectReaction) => boolean
  readonly onWallImpactEmote?: () => void
  readonly onBounceSound?: (edge: 'floor' | 'ceiling' | 'left' | 'right', speed: number) => void
  readonly setSlingshotLine?: (input: {
    anchorX: number
    anchorY: number
    currentX: number
    currentY: number
    power: number
  } | null) => void
  readonly moveNative: (
    generation: number,
    bounds: { x: number; y: number; width: number; height: number },
    transient?: boolean,
    viewportToken?: number,
  ) => void
  readonly positionAnchor?: (x: number, y: number) => void
  readonly prepareViewportMove?: (x: number, y: number, size: { width: number; height: number }) => number | undefined
  readonly onMotionSettled?: () => void
  readonly syncInput: () => void
  readonly onDragActivated?: () => void
}
