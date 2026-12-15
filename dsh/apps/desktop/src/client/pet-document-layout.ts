/**
 * Geometry tracking, anchor/body hit-box layout, bubble/dock/composer/feed-tray/
 * work-rail positioning, input hit-region computation, and display-change clamping
 * extracted from `pet-document.ts`.
 */
import type { PetDesktopLayout } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetEdgePeekController, rotatedRegionBounds } from './pet-edge-peek.ts'
import type { BodyBox } from './pet-motion-runner.ts'
import {
  indexAtPoint,
  nearestIndex,
  screenOfBox,
  throwBoundsIn,
  type Rect,
  type ThrowSpace,
} from './pet-motion/index.ts'
import {
  requireItem,
  STATUS_GAP,
  type PetAnchorMetrics,
  type PetDocumentDom,
  type PetDocumentGeometry,
  type PetDocumentState,
  type Shape,
} from './pet-document-types.ts'

/** 布局控制器所需宿主依赖。 */
export interface PetLayoutHost {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
  readonly dom: PetDocumentDom
  readonly state: PetDocumentState
  readonly bodyBox: (shape: Shape) => BodyBox
  readonly motionSpace: (body: BodyBox) => ThrowSpace
  readonly displayPanels: () => readonly Rect[]
  readonly stopMotion: (shape: Shape) => void
  readonly moveWindow: (shape: Shape, x: number, y: number, width: number, height: number, transient?: boolean) => void
  readonly isAffectUpset: () => boolean
  readonly syncStatusPill: () => void
  readonly layoutMenu: () => void
  readonly requestInputSync: () => void
}

/** 命中区计算所需的实时交互状态参数。 */
export interface InputHitRegionParams {
  readonly holdDock: boolean
  readonly isExternalDragging: boolean
}

/** 桌宠几何与布局控制器接口。 */
export interface PetLayoutController {
  readonly geometry: PetDocumentGeometry
  readonly edgePeek: ReturnType<typeof createPetEdgePeekController>
  readonly getAnchorMetrics: () => PetAnchorMetrics
  readonly defaultArea: () => Rect
  readonly workAreas: () => Rect[]
  readonly applyLayout: (layout: PetDesktopLayout) => void
  readonly updateBodyHit: () => void
  readonly layoutStatus: () => void
  readonly layoutTodoPanel: (panel: HTMLElement) => void
  readonly collectInputHitRegions: (params: InputHitRegionParams) => { rects: Rect[]; body: Rect }
  readonly reclampMotionForDisplays: (shape: Shape) => void
  readonly syncEdgePeekSuppression: () => void
  readonly evaluateEdgePeekAtRest: () => void
}

/**
 * 创建桌宠文档几何、元素排布与穿透命中区计算控制器。
 * @param host - 布局控制器宿主依赖。
 * @returns 布局控制器实例。
 */
export function createPetLayoutController(host: PetLayoutHost): PetLayoutController {
  const { document: doc, view, container, dom, state } = host

  /** 逻辑宠物锚点与透明窗口分开；只有主进程布局投影可改变其尺寸。 */
  const normalWindow = { width: view.innerWidth, height: view.innerHeight }
  const normalScreen = { x: view.screenX, y: view.screenY }
  const geometry: PetDocumentGeometry = {
    normalWindow,
    normalScreen,
    viewport: { x: view.screenX, y: view.screenY, width: view.innerWidth, height: view.innerHeight },
  }

  const getAnchorMetrics = (): PetAnchorMetrics => {
    const anchorRect = dom.anchor.getBoundingClientRect()
    const width = Math.max(160, anchorRect.width > 0 ? anchorRect.width : normalWindow.width)
    const height = Math.max(160, anchorRect.height > 0 ? anchorRect.height : normalWindow.height)
    const centerX = anchorRect.width > 0
      ? anchorRect.left + anchorRect.width / 2
      : normalScreen.x - geometry.viewport.x + normalWindow.width / 2
    const centerY = anchorRect.height > 0
      ? anchorRect.top + anchorRect.height / 2
      : normalScreen.y - geometry.viewport.y + normalWindow.height / 2
    return { centerX, centerY, width, height }
  }

  const defaultArea = (): Rect => {
    const screen = view.screen as Screen & { availLeft?: number; availTop?: number }
    return {
      x: screen.availLeft ?? 0,
      y: screen.availTop ?? 0,
      width: screen.availWidth || view.innerWidth,
      height: screen.availHeight || view.innerHeight,
    }
  }

  const workAreas = (): Rect[] => (
    state.displays.length > 0 ? state.displays.map(display => display.workArea) : [defaultArea()]
  )

  const layoutStatus = (): void => {
    host.syncStatusPill()
    const areas = workAreas()
    const centerX = normalScreen.x + normalWindow.width / 2
    const centerY = normalScreen.y + normalWindow.height / 2
    const index = indexAtPoint(areas, centerX, centerY)
    const area = requireItem(areas[index >= 0 ? index : nearestIndex(areas, centerX, centerY)])
    const originX = normalScreen.x - geometry.viewport.x
    const originY = normalScreen.y - geometry.viewport.y
    const pillRect = !dom.statusPill.hidden ? dom.statusPill.getBoundingClientRect() : undefined
    const minX = Math.max(0, area.x - geometry.viewport.x) + 4
    const minY = Math.max(0, area.y - geometry.viewport.y) + 4
    const maxX = Math.max(minX, Math.min(geometry.viewport.width, area.x + area.width - geometry.viewport.x) - 4)
    const workBottom = Math.min(geometry.viewport.height, area.y + area.height - geometry.viewport.y) - 4
    const left = originX + (parseFloat(dom.body.style.left) || 0)
    const top = originY + (parseFloat(dom.body.style.top) || 0)
    const right = left + (parseFloat(dom.body.style.width) || 0)
    const bottom = top + (parseFloat(dom.body.style.height) || 0)

    if (!dom.composer.hidden) {
      const stackLeftInset = Math.max(8, Math.round(minX - originX))
      const stackRightInset = Math.max(8, Math.round(originX + normalWindow.width - maxX))
      dom.composerStack.style.left = `${String(stackLeftInset)}px`
      dom.composerStack.style.right = `${String(stackRightInset)}px`
      const stagedRect = !dom.stagedFilesBar.hidden ? dom.stagedFilesBar.getBoundingClientRect() : undefined
      const stagedHeight = stagedRect !== undefined && stagedRect.height > 0
        ? stagedRect.height
        : dom.stagedFilesBar.offsetHeight
      if (!dom.failedInputs.hidden) {
        const failedOffset = !dom.stagedFilesBar.hidden && stagedHeight > 0 ? stagedHeight + 12 : 6
        dom.failedInputs.style.setProperty('--pet-failed-above-offset', `${String(failedOffset)}px`)
      } else {
        dom.failedInputs.style.removeProperty('--pet-failed-above-offset')
      }
      if (!dom.chatLog.hidden) {
        const stackRect = dom.composerStack.getBoundingClientRect()
        const roomBelow = workBottom - stackRect.bottom
        const isAbove = roomBelow < 110
        dom.chatLog.classList.toggle('is-above', isAbove)
        if (isAbove) {
          const failedRect = !dom.failedInputs.hidden ? dom.failedInputs.getBoundingClientRect() : undefined
          const failedHeight = failedRect !== undefined && failedRect.height > 0
            ? failedRect.height
            : dom.failedInputs.offsetHeight
          const blockingAboveHeight = (!dom.failedInputs.hidden && failedHeight > 0 ? failedHeight + 6 : 0)
            + (!dom.stagedFilesBar.hidden && stagedHeight > 0 ? stagedHeight + 6 : 0)
          const aboveOffset = blockingAboveHeight > 0 ? blockingAboveHeight + 6 : 6
          dom.chatLog.style.setProperty('--pet-chat-log-above-offset', `${aboveOffset}px`)
          if (stackRect.height > 0) {
            const faceClearance = Math.floor((bottom - top) * 0.55 + 8 - aboveOffset)
            const screenClearance = Math.floor(stackRect.top - aboveOffset - minY)
            const cap = Math.max(0, Math.min(220, Math.max(96, faceClearance), screenClearance))
            dom.chatLog.style.maxHeight = `${cap}px`
          } else {
            dom.chatLog.style.maxHeight = ''
          }
        } else {
          dom.chatLog.style.removeProperty('--pet-chat-log-above-offset')
          dom.chatLog.style.maxHeight = ''
        }
      }
    }

    const blockingControls = !dom.composer.hidden
      ? [
        dom.composer,
        ...(!dom.stagedFilesBar.hidden ? [dom.stagedFilesBar] : []),
        ...(!dom.failedInputs.hidden ? [dom.failedInputs] : []),
        ...(!dom.chatLog.hidden && dom.chatLog.classList.contains('is-above') ? [dom.chatLog] : []),
      ]
      : !dom.callPanel.hidden ? [dom.callPanel]
        : []
    const bottomControls = blockingControls.length > 0 ? blockingControls : []
    const bottomFloor = Math.max(minY, bottomControls.reduce((edge, control) => {
      const rect = control.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.bottom > minY ? Math.min(edge, rect.top - STATUS_GAP) : edge
    }, workBottom))
    const floorEdge = blockingControls.length > 0 ? bottomFloor : workBottom
    dom.status.style.left = ''
    const hasImg = dom.status.classList.contains('has-img')
    const hasActions = dom.status.classList.contains('has-actions')
    const maxBubbleWidth = hasImg ? (hasActions ? 290 : 210) : 410
    dom.status.style.maxWidth = `${Math.max(0, Math.min(maxBubbleWidth, maxX - minX))}px`
    dom.status.style.maxHeight = `${Math.max(0, floorEdge - minY)}px`
    const width = dom.status.offsetWidth
    const height = dom.status.offsetHeight
    const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, Math.max(low, high)))
    const headAnchorTop = top
    let x = clamp((left + right - width) / 2, minX, maxX - width)
    let y = headAnchorTop - STATUS_GAP - height
    dom.status.classList.toggle('is-off-head', y < minY)
    if (y < minY) {
      if (right + STATUS_GAP + width <= maxX) {
        x = right + STATUS_GAP
        y = clamp(top, minY, floorEdge - height)
      } else if (left - STATUS_GAP - width >= minX) {
        x = left - STATUS_GAP - width
        y = clamp(top, minY, floorEdge - height)
      } else if (bottom + STATUS_GAP + height <= bottomFloor) {
        y = bottom + STATUS_GAP
      } else {
        y = clamp(y, minY, floorEdge - height)
      }
    }
    dom.status.style.left = `${x - originX}px`
    dom.status.style.top = `${y - originY}px`
    dom.status.classList.toggle('is-obscured', width > maxX - minX || height > workBottom - minY || workBottom - minY < 30)
    dom.status.classList.toggle('is-scrollable', dom.status.scrollHeight > dom.status.clientHeight)
    const bubbleVisible = dom.status.classList.contains('is-on') && !dom.status.classList.contains('is-obscured')
    if (
      bubbleVisible
      && pillRect !== undefined
      && pillRect.width > 0
      && pillRect.height > 0
      && x < pillRect.right
      && x + width > pillRect.left
      && y < pillRect.bottom
      && y + height > pillRect.top
    ) {
      dom.statusPill.hidden = true
    }

    const centerAnchorX = (left + right) / 2
    for (const control of [dom.dock, dom.feedTray, dom.callPanel]) {
      if (control !== dom.dock && control.hidden) {
        control.style.left = ''
        continue
      }
      const controlW = control.offsetWidth || control.getBoundingClientRect().width
      const clampedCenter = controlW > 0
        ? (controlW >= maxX - minX ? (minX + maxX) / 2 : clamp(centerAnchorX, minX + controlW / 2, maxX - controlW / 2))
        : clamp(centerAnchorX, minX, maxX)
      control.style.left = `${clampedCenter - originX}px`
    }

    if (!dom.workRail.hidden) {
      const railMaxHeight = Math.max(48, Math.floor(bottomFloor - minY))
      dom.workRail.style.maxHeight = `${String(railMaxHeight)}px`
      const railW = dom.workRail.offsetWidth || 176
      const railH = Math.min(railMaxHeight, dom.workRail.offsetHeight || 48)
      const railEdgePad = maxX - minX >= railW + 8 ? 4 : 0
      const railMinX = minX + railEdgePad
      const railMaxX = Math.max(railMinX, maxX - railW - railEdgePad)
      const bubbleActive = dom.status.classList.contains('is-on') && !dom.status.classList.contains('is-obscured')
      let railX = clamp((left + right - railW) / 2, railMinX, railMaxX)
      let railY = clamp(top - STATUS_GAP - railH, minY, bottomFloor - railH)
      if (bubbleActive) {
        const belowBubble = Math.max(top + 4, y + height + 8)
        if (right + 6 <= railMaxX) {
          railX = right + 6
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (left - 6 - railW >= railMinX) {
          railX = left - 6 - railW
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (y - 6 - railH >= minY) {
          railY = y - 6 - railH
        } else {
          railX = railMaxX
          railY = clamp(Math.max(top + 16, y + height + 8), minY, bottomFloor - railH)
        }
      }
      dom.workRail.style.left = `${railX - originX}px`
      dom.workRail.style.top = `${railY - originY}px`
      dom.workRail.style.transform = 'none'
    }
  }

  // bodyHit 是视频画布内的近似人物区域，并非透明像素轮廓。
  const updateBodyHit = (): void => {
    const box = state.current
      ? host.bodyBox(state.current)
      : {
        width: normalWindow.width,
        height: Math.min(normalWindow.height, normalWindow.width * 9 / 16),
        offsetX: 0,
        offsetY: Math.max(0, (normalWindow.height - normalWindow.width * 9 / 16) / 2),
      }
    dom.body.style.left = `${box.offsetX + box.width * 0.3125}px`
    dom.body.style.top = `${box.offsetY + box.height * (50 / 360)}px`
    dom.body.style.width = `${box.width * 0.375}px`
    dom.body.style.height = `${box.height * (285 / 360)}px`
    dom.body.style.right = 'auto'
    dom.body.style.bottom = 'auto'
    const controlsTop = box.offsetY + box.height * (335 / 360) + 8
    for (const element of [dom.dock, dom.composerStack, dom.callPanel]) {
      element.style.top = `${controlsTop}px`
      element.style.bottom = 'auto'
    }
    dom.feedTray.style.top = `${Math.max(4, controlsTop - 36)}px`
    dom.feedTray.style.bottom = 'auto'
    layoutStatus()
  }

  const applyLayout = (layout: PetDesktopLayout): void => {
    const previousWidth = normalWindow.width
    const previousHeight = normalWindow.height
    normalScreen.x = layout.bounds.x
    normalScreen.y = layout.bounds.y
    normalWindow.width = layout.bounds.width
    normalWindow.height = layout.bounds.height
    geometry.viewport = { ...layout.viewport }
    dom.anchor.style.left = `${normalScreen.x - geometry.viewport.x}px`
    dom.anchor.style.top = `${normalScreen.y - geometry.viewport.y}px`
    dom.anchor.style.right = 'auto'
    dom.anchor.style.bottom = 'auto'
    dom.anchor.style.width = `${normalWindow.width}px`
    dom.anchor.style.height = `${normalWindow.height}px`
    const sizeChanged = layout.bounds.width !== previousWidth || layout.bounds.height !== previousHeight
    if (
      sizeChanged
      && state.current?.motion !== undefined
      && (state.current.motion.kind === 'flight' || state.current.motion.kind === 'move' || state.current.motion.kind === 'walk-to')
    ) {
      host.stopMotion(state.current)
    }
    if (sizeChanged && edgePeek.isActive()) {
      edgePeek.exit(false)
    }
    updateBodyHit()
    host.layoutMenu()
    host.requestInputSync()
  }

  const layoutTodoPanel = (panel: HTMLElement): void => {
    const anchorRect = dom.anchor.getBoundingClientRect()
    const bodyRect = dom.body.getBoundingClientRect()
    const width = panel.offsetWidth
    const height = panel.offsetHeight
    if (width > 0 && height > 0) {
      const x = Math.max(8, Math.min(view.innerWidth - width - 8, bodyRect.right - width))
      const above = bodyRect.top - height - 8
      const y = Math.max(8, Math.min(view.innerHeight - height - 8, above >= 8 ? above : bodyRect.bottom + 8))
      panel.style.left = `${x - anchorRect.left}px`
      panel.style.top = `${y - anchorRect.top}px`
      panel.style.right = 'auto'
      panel.style.bottom = 'auto'
    }
  }

  const collectInputHitRegions = (params: InputHitRegionParams): { rects: Rect[]; body: Rect } => {
    const statusCapturesPointer = dom.status.classList.contains('is-on')
      && (dom.status.classList.contains('has-actions') || dom.status.classList.contains('is-scrollable'))
      && !dom.status.classList.contains('is-obscured')
    // 注意：.pet-fx-stage 绝不放入 rects，保证破屏特效 100% 鼠标穿透零抢焦点。
    const rects = [
      dom.dock,
      dom.feedTray,
      dom.composer,
      ...(dom.composer.hidden || dom.chatLog.hidden ? [] : [dom.chatLog]),
      ...(dom.composer.hidden || dom.stagedFilesBar.hidden ? [] : [dom.stagedFilesBar]),
      ...(dom.composer.hidden ? [] : [dom.failedInputs]),
      dom.callPanel,
      ...(dom.workRail.hidden ? [] : [dom.workRail]),
      ...(params.isExternalDragging ? [dom.dropOverlay] : []),
      ...(state.todoPanel ? [state.todoPanel.el] : []),
      ...(statusCapturesPointer ? [dom.status] : []),
      ...dom.actions.querySelectorAll<HTMLElement>('.pet-menu-column'),
      ...(state.scorePopup ? [...doc.querySelectorAll<HTMLElement>('.pet-score')] : []),
    ]
      .filter(element => !element.hidden
        && (element !== dom.dock || (dom.composer.hidden && dom.callPanel.hidden && (dom.dock.classList.contains('is-visible') || params.holdDock)))
        && (!element.classList.contains('pet-menu-column') || dom.menu.open))
      .map(element => element.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0)
      .map(rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }))

    const measured = dom.body.getBoundingClientRect()
    const rawBodyRect: Rect = measured.width > 0
      ? { x: measured.x, y: measured.y, width: measured.width, height: measured.height }
      : {
        x: normalScreen.x - geometry.viewport.x + (parseFloat(dom.body.style.left) || normalWindow.width * 0.3125),
        y: normalScreen.y - geometry.viewport.y + (parseFloat(dom.body.style.top) || normalWindow.height * 0.25),
        width: parseFloat(dom.body.style.width) || normalWindow.width * 0.375,
        height: parseFloat(dom.body.style.height) || normalWindow.height * 0.5,
      }
    const peekAngle = edgePeek.getAngleDeg()
    const stageRect = dom.stage.getBoundingClientRect()
    const pivotRect: Rect = stageRect.width > 0 && stageRect.height > 0
      ? { x: stageRect.x, y: stageRect.y, width: stageRect.width, height: stageRect.height }
      : {
        x: normalScreen.x - geometry.viewport.x,
        y: normalScreen.y - geometry.viewport.y,
        width: normalWindow.width,
        height: normalWindow.height,
      }
    const bodyRect = Math.abs(peekAngle) > 0.01
      ? rotatedRegionBounds(rawBodyRect, pivotRect, peekAngle)
      : rawBodyRect
    return { rects, body: bodyRect }
  }

  const reclampMotionForDisplays = (shape: Shape): void => {
    if (shape.motion === undefined) return
    if (shape.motion.kind === 'move' || shape.motion.kind === 'walk-to') {
      host.stopMotion(shape)
      const box = host.bodyBox(shape)
      const areas = workAreas()
      if (areas.length > 0) {
        const centerX = normalScreen.x + box.offsetX + box.width / 2
        const centerY = normalScreen.y + box.offsetY + box.height / 2
        if (indexAtPoint(areas, centerX, centerY) < 0) {
          const target = requireItem(areas[nearestIndex(areas, centerX, centerY)])
          const bounds = throwBoundsIn(target, box.width, 0, box.height)
          const clampedX = Math.max(bounds.minX, Math.min(normalScreen.x + box.offsetX, bounds.maxX)) - box.offsetX
          const clampedY = Math.max(bounds.minY, Math.min(normalScreen.y + box.offsetY, bounds.maxY)) - box.offsetY
          host.moveWindow(shape, clampedX, clampedY, normalWindow.width, normalWindow.height)
        }
      }
    } else if (shape.motion.kind === 'flight') {
      const motion = shape.motion
      const space = host.motionSpace(motion.body)
      if (space.bounds.length === 0) {
        host.stopMotion(shape)
      } else {
        if (motion.lockScreen >= 0 && motion.lockScreen >= space.bounds.length) {
          motion.lockScreen = shape.behavior.switches.lockScreen
            ? Math.max(0, Math.min(screenOfBox(space, motion.x, motion.y), space.bounds.length - 1))
            : -1
        }
        const targetIdx = motion.lockScreen >= 0
          ? motion.lockScreen
          : screenOfBox(space, motion.x, motion.y)
        const panelIdx = indexAtPoint(space.panels, motion.x + motion.body.width / 2, motion.y + motion.body.height / 2)
        const needsClamp = motion.lockScreen >= 0
          ? panelIdx !== motion.lockScreen
          : panelIdx < 0
        if (needsClamp) {
          const targetBounds = requireItem(space.bounds[targetIdx])
          const clampedX = Math.max(targetBounds.minX, Math.min(motion.x, targetBounds.maxX))
          const clampedY = Math.max(targetBounds.minY, Math.min(motion.y, targetBounds.maxY))
          if (clampedX !== motion.x) motion.vx = 0
          if (clampedY !== motion.y) motion.vy = 0
          motion.x = clampedX
          motion.y = clampedY
          host.moveWindow(shape, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
        }
      }
    }
  }

  const edgePeek = createPetEdgePeekController({
    requestFrame: cb => view.requestAnimationFrame(() => { cb() }),
    cancelFrame: (id) => { view.cancelAnimationFrame(id) },
    onPose: (pose) => {
      const shape = state.current
      if (state.disposed || shape === undefined || shape.disposed) return
      const nextTransform = Math.abs(pose.angleDeg) > 0.01 && pose.side !== null
        ? `rotateZ(${pose.angleDeg.toFixed(2)}deg)`
        : ''
      const transformChanged = dom.stage.style.transform !== nextTransform
      if (nextTransform !== '') {
        dom.stage.style.transformOrigin = '50% 50%'
        dom.stage.style.transform = nextTransform
      } else {
        dom.stage.style.transformOrigin = ''
        dom.stage.style.transform = ''
      }
      if (pose.state !== 'NORMAL' && pose.windowX !== undefined && shape.motion === undefined) {
        state.edgePeekWindowX = Math.round(pose.windowX)
        host.moveWindow(shape, pose.windowX, normalScreen.y, normalWindow.width, normalWindow.height, true)
      } else if (pose.state === 'NORMAL') {
        state.edgePeekWindowX = undefined
      }
      if (transformChanged) host.requestInputSync()
    },
    onRestore: (restoreX) => {
      const shape = state.current
      const transformChanged = dom.stage.style.transform !== ''
      dom.stage.style.transformOrigin = ''
      dom.stage.style.transform = ''
      state.edgePeekWindowX = undefined
      if (transformChanged) host.requestInputSync()
      if (state.disposed || shape === undefined || shape.disposed || shape.motion !== undefined) return
      host.moveWindow(shape, restoreX, normalScreen.y, normalWindow.width, normalWindow.height, false)
    },
  })

  const syncEdgePeekSuppression = (): void => {
    const shape = state.current
    const shouldSuppress = state.disposed
      || shape === undefined
      || shape.disposed
      || shape.sleep !== 'awake'
      || shape.work.state !== 'idle'
      || (shape.motion !== undefined && !(shape.motion.kind === 'drag' && !shape.motion.dragging))
      || Boolean(container.hidden)
      || doc.hidden
      || container.dataset.panicHidden === 'true'
      || state.companionState?.fullscreenSuppressed === true
      || dom.menu.open
      || dom.dock.classList.contains('is-visible')
      || dom.status.classList.contains('is-on')
      || !dom.composer.hidden
      || !dom.callPanel.hidden
      || !dom.workRail.hidden
      || !dom.feedTray.hidden
      || !dom.statusPill.hidden
      || shape.commands.size > 0
      || shape.callSpeaking
      || host.isAffectUpset()
      || state.todoPanel !== undefined
    edgePeek.setSuppressed(shouldSuppress)
  }

  const evaluateEdgePeekAtRest = (): void => {
    const shape = state.current
    if (state.disposed || shape === undefined || shape.disposed || !edgePeek.isEnabled()) return
    syncEdgePeekSuppression()
    const box = host.bodyBox(shape)
    const areas = workAreas()
    const cx = normalScreen.x + box.offsetX + box.width / 2
    const cy = normalScreen.y + box.offsetY + box.height / 2
    const idx = indexAtPoint(areas, cx, cy)
    const area = areas[idx >= 0 ? idx : nearestIndex(areas, cx, cy)]
    if (area === undefined) return
    edgePeek.evaluateEdge({
      windowX: normalScreen.x,
      windowY: normalScreen.y,
      windowWidth: normalWindow.width,
      windowHeight: normalWindow.height,
      bodyLocal: {
        x: box.offsetX + box.width * 0.3125,
        y: box.offsetY + box.height * (50 / 360),
        width: box.width * 0.375,
        height: box.height * (285 / 360),
      },
      workArea: area,
      adjacentAreas: host.displayPanels(),
    })
  }

  return {
    geometry,
    edgePeek,
    getAnchorMetrics,
    defaultArea,
    workAreas,
    applyLayout,
    updateBodyHit,
    layoutStatus,
    layoutTodoPanel,
    collectInputHitRegions,
    reclampMotionForDisplays,
    syncEdgePeekSuppression,
    evaluateEdgePeekAtRest,
  }
}
