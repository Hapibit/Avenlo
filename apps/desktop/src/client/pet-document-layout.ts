/**
 * Geometry tracking, anchor/body hit-box layout, bubble/dock/composer/feed-tray/
 * work-rail positioning, input hit-region computation, and display-change clamping
 * extracted from `pet-document.ts`.
 */
import type { PetDesktopBounds, PetDesktopLayout } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetEdgePeekController, rotatedRegionBounds } from './pet-edge-peek.ts'
import type { BodyBox } from './pet-motion-runner.ts'
import {
  indexAtPoint,
  screenOfBox,
  throwBoundsIn,
  type Rect,
  type ThrowSpace,
} from './pet-motion/index.ts'
import { bodyVerticalInset } from './pet-motion/work-area.ts'
import {
  clamp,
  pickWorkArea,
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
  readonly dom: Omit<PetDocumentDom, 'dockDivider' | 'skydiveChip' | 'dropOverlay' | 'dropBadge' | 'dropModes'> & {
    readonly dockDivider?: HTMLSpanElement
    readonly skydiveChip?: HTMLDivElement
    readonly dropOverlay?: HTMLDivElement
    readonly dropBadge?: HTMLSpanElement
    readonly dropModes?: HTMLDivElement
  }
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
  readonly skipBodyMeasure?: boolean
}

/** 桌宠几何与布局控制器接口。 */
export interface PetLayoutController {
  readonly geometry: PetDocumentGeometry
  readonly edgePeek: ReturnType<typeof createPetEdgePeekController>
  readonly getAnchorScreen: () => { x: number; y: number }
  readonly getAnchorMetrics: () => PetAnchorMetrics
  readonly defaultArea: () => Rect
  readonly workAreas: () => Rect[]
  readonly applyLayout: (layout: PetDesktopLayout) => void
  readonly positionAnchor: (screenX: number, screenY: number) => void
  readonly prepareViewportMove: (screenX: number, screenY: number, size: { width: number; height: number }) => number | undefined
  readonly confirmViewportSync: (token?: number) => void
  readonly flushPendingLayout: () => boolean
  readonly clearPendingLayout: () => void
  readonly syncViewport: (viewport: PetDesktopBounds) => void
  readonly updateBodyHit: () => void
  readonly layoutStatus: () => void
  readonly layoutTodoPanel: (panel: HTMLElement) => void
  readonly collectInputHitRegions: (params: InputHitRegionParams) => { rects: Rect[]; body: Rect | undefined }
  readonly reclampMotionForDisplays: (shape: Shape) => void
  readonly syncEdgePeekSuppression: () => void
  readonly evaluateEdgePeekAtRest: () => void
}

/** Upward pointer-capture bridge matching `.pet-dock.is-visible::before` in `pet.css`. */
const DOCK_HOVER_BRIDGE_PX = 14
/** 与主进程 `pet-window.ts` 保持一致的分数 DPI 容差、视口滞回安全边距与同步超时兜底。 */
const VIEWPORT_DPI_TOLERANCE = 3
const VIEWPORT_HYSTERESIS_MAX_PAD = 48
const VIEWPORT_SYNC_TIMEOUT_MS = 250

const isMotionActive = (motion: Shape['motion']): boolean => (
  motion !== undefined && (motion.kind !== 'drag' || motion.dragging)
)

const isValidHitRect = (r: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): boolean => (
  Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height)
  && r.width > 0 && r.height > 0
)

const measuredHeight = (el: HTMLElement): number => {
  if (el.hidden) return 0
  const h = el.getBoundingClientRect().height
  return h > 0 ? h : el.offsetHeight
}

/** 创建桌宠文档几何、元素排布与穿透命中区计算控制器。 */
export function createPetLayoutController(host: PetLayoutHost): PetLayoutController {
  const { document: doc, view, container, dom, state } = host

  const normalWindow = { width: view.innerWidth, height: view.innerHeight }
  const normalScreen = { x: view.screenX, y: view.screenY }
  const geometry: PetDocumentGeometry = {
    normalWindow,
    normalScreen,
    viewport: { x: view.screenX, y: view.screenY, width: view.innerWidth, height: view.innerHeight },
  }
  let anchorBaseLeft = normalScreen.x - geometry.viewport.x
  let anchorBaseTop = normalScreen.y - geometry.viewport.y
  const anchorScreen = { x: normalScreen.x, y: normalScreen.y }
  let lastAnchorTransform = ''
  let lastBodyHitKey = ''
  let baseControlsTop: number | undefined
  let viewportMoveSeq = 0
  let pendingViewportToken: number | undefined
  let pendingViewportTimer: ReturnType<typeof setTimeout> | undefined
  let pendingSizeLayout: PetDesktopLayout | undefined
  const clearPendingViewportTimer = (): void => {
    if (pendingViewportTimer !== undefined) {
      clearTimeout(pendingViewportTimer)
      pendingViewportTimer = undefined
    }
  }
  const getAnchorScreen = (): { x: number; y: number } => ({ x: anchorScreen.x, y: anchorScreen.y })

  const applyAnchorTransform = (dx: number, dy: number): void => {
    const nextTransform = dx === 0 && dy === 0 ? '' : `translate3d(${dx}px, ${dy}px, 0)`
    if (nextTransform !== lastAnchorTransform) {
      lastAnchorTransform = nextTransform
      dom.anchor.style.transform = nextTransform
    }
  }

  const syncAnchorTransform = (): void => {
    applyAnchorTransform(
      anchorScreen.x - geometry.viewport.x - anchorBaseLeft,
      anchorScreen.y - geometry.viewport.y - anchorBaseTop,
    )
  }

  const willShiftViewport = (targetX: number, targetY: number, size: { width: number; height: number }): boolean => {
    const vp = geometry.viewport
    if (!(vp.width > 0 && vp.height > 0)) return false
    const w = Math.max(1, Math.round(size.width))
    const h = Math.max(1, Math.round(size.height))
    const inset = bodyVerticalInset(w, h)
    const bodyTop = targetY + inset
    const bodyBottom = targetY + h - inset
    if (targetX < vp.x || targetX + w > vp.x + vp.width || bodyTop < vp.y || bodyBottom > vp.y + vp.height) {
      return true
    }
    const area = pickWorkArea(workAreas(), targetX + w / 2, targetY + h / 2)
    if (area === undefined) return false
    const padX = Math.min(VIEWPORT_HYSTERESIS_MAX_PAD, Math.max(0, Math.floor((vp.width - w) / 4)))
    const padY = Math.min(VIEWPORT_HYSTERESIS_MAX_PAD, Math.max(0, Math.floor((vp.height - Math.max(1, bodyBottom - bodyTop)) / 4)))
    const leftPad = vp.x > area.x + VIEWPORT_DPI_TOLERANCE ? padX : 0
    const rightPad = vp.x + vp.width < area.x + area.width - VIEWPORT_DPI_TOLERANCE ? padX : 0
    const topPad = vp.y > area.y + VIEWPORT_DPI_TOLERANCE ? padY : 0
    const bottomPad = vp.y + vp.height < area.y + area.height - VIEWPORT_DPI_TOLERANCE ? padY : 0
    return targetX < vp.x + leftPad
      || targetX + w > vp.x + vp.width - rightPad
      || bodyTop < vp.y + topPad
      || bodyBottom > vp.y + vp.height - bottomPad
  }

  const positionAnchor = (screenX: number, screenY: number): void => {
    const targetX = Math.round(screenX)
    const targetY = Math.round(screenY)
    anchorScreen.x = targetX
    anchorScreen.y = targetY
    if (pendingViewportToken === undefined) syncAnchorTransform()
  }

  const confirmViewportSync = (token?: number): void => {
    if (pendingViewportToken === undefined) return
    if (token !== undefined && token < pendingViewportToken) return
    clearPendingViewportTimer()
    pendingViewportToken = undefined
    syncAnchorTransform()
  }

  const prepareViewportMove = (
    screenX: number,
    screenY: number,
    size: { width: number; height: number },
  ): number | undefined => {
    const targetX = Math.round(screenX)
    const targetY = Math.round(screenY)
    anchorScreen.x = targetX
    anchorScreen.y = targetY
    // 主进程即将平移原生视口时先暂缓用旧 viewport + 新世界坐标绘出双倍偏移跳闪，
    // 待 setBounds 返回新 viewport 或 IPC 结算后同步对齐 translate3d；超时自动释放防冻结。
    if (pendingViewportToken !== undefined || willShiftViewport(targetX, targetY, size)) {
      viewportMoveSeq += 1
      const token = viewportMoveSeq
      pendingViewportToken = token
      clearPendingViewportTimer()
      pendingViewportTimer = setTimeout(() => {
        pendingViewportTimer = undefined
        confirmViewportSync(token)
      }, VIEWPORT_SYNC_TIMEOUT_MS)
      return token
    }
    syncAnchorTransform()
    return undefined
  }

  const syncViewport = (viewport: PetDesktopBounds): void => {
    geometry.viewport = { ...viewport }
    clearPendingViewportTimer()
    pendingViewportToken = undefined
    syncAnchorTransform()
    if (state.todoPanel !== undefined) layoutTodoPanel(state.todoPanel.el)
    if (state.historyPanel !== undefined) layoutTodoPanel(state.historyPanel.el)
    if (edgePeek.isActive()
      || (state.current?.motion !== undefined && state.current.motion.kind !== 'drag')
      || state.todoPanel !== undefined || state.historyPanel !== undefined) {
      host.requestInputSync()
    }
  }

  const getAnchorMetrics = (): PetAnchorMetrics => {
    const anchorRect = dom.anchor.getBoundingClientRect()
    const width = Math.max(160, anchorRect.width > 0 ? anchorRect.width : normalWindow.width)
    const height = Math.max(160, anchorRect.height > 0 ? anchorRect.height : normalWindow.height)
    const centerX = anchorRect.width > 0
      ? anchorRect.left + anchorRect.width / 2
      : anchorScreen.x - geometry.viewport.x + normalWindow.width / 2
    const centerY = anchorRect.height > 0
      ? anchorRect.top + anchorRect.height / 2
      : anchorScreen.y - geometry.viewport.y + normalWindow.height / 2
    return { centerX, centerY, width, height }
  }

  const defaultArea = (): Rect => {
    const scr = view.screen as Screen & { availLeft?: number; availTop?: number }
    return {
      x: scr.availLeft ?? 0, y: scr.availTop ?? 0,
      width: scr.availWidth || view.innerWidth, height: scr.availHeight || view.innerHeight,
    }
  }

  const workAreas = (): Rect[] => (
    state.displays.length > 0 ? state.displays.map(display => display.workArea) : [defaultArea()]
  )

  const layoutStatus = (): void => {
    host.syncStatusPill()
    const area = requireItem(pickWorkArea(workAreas(), anchorScreen.x + normalWindow.width / 2, anchorScreen.y + normalWindow.height / 2))
    const originX = anchorScreen.x - geometry.viewport.x
    const originY = anchorScreen.y - geometry.viewport.y
    const minX = Math.max(0, area.x - geometry.viewport.x) + 4
    const minY = Math.max(0, area.y - geometry.viewport.y) + 4
    const maxX = Math.max(minX, Math.min(geometry.viewport.width, area.x + area.width - geometry.viewport.x) - 4)
    const workBottom = Math.min(geometry.viewport.height, area.y + area.height - geometry.viewport.y) - 4
    const left = originX + (parseFloat(dom.body.style.left) || 0)
    const top = originY + (parseFloat(dom.body.style.top) || 0)
    const right = left + (parseFloat(dom.body.style.width) || 0)
    const bottom = top + (parseFloat(dom.body.style.height) || 0)
    const desiredControlsTop = baseControlsTop ?? (dom.body.style.height !== '' ? bottom - originY + 8 : undefined)

    // Pass 1 (batched DOM reads before any style mutations).
    const measureControlHeight = (control: HTMLElement, fallback: number): number => {
      const direct = control.getBoundingClientRect().height || control.offsetHeight
      if (Number.isFinite(direct) && direct > 0) return direct
      if (control === dom.composerStack && !dom.composer.hidden) {
        const inner = dom.composer.getBoundingClientRect().height || dom.composer.offsetHeight
        if (Number.isFinite(inner) && inner > 0) return inner
      }
      return fallback
    }
    const dockHeight = desiredControlsTop !== undefined ? measureControlHeight(dom.dock, 38) : 0
    const composerStackHeight = desiredControlsTop !== undefined ? measureControlHeight(dom.composerStack, 42) : 0
    const callPanelHeight = desiredControlsTop !== undefined ? measureControlHeight(dom.callPanel, 40) : 0
    const feedTrayHeight = desiredControlsTop !== undefined ? measureControlHeight(dom.feedTray, 34) : 0
    const dropOverlayEl = dom.dropOverlay
    const dropOverlayVisible = dropOverlayEl !== undefined && !dropOverlayEl.hidden
    const dropBadgeH = dropOverlayVisible && dom.dropBadge !== undefined ? (dom.dropBadge.offsetHeight || 30) : 0
    const dropBadgeW = dropOverlayVisible && dom.dropBadge !== undefined ? (dom.dropBadge.offsetWidth || 160) : 0
    const dropModesH = dropOverlayVisible && dom.dropModes !== undefined ? (dom.dropModes.offsetHeight || 36) : 0
    const dropModesW = dropOverlayVisible && dom.dropModes !== undefined ? (dom.dropModes.offsetWidth || 256) : 0
    const stagedHeight = !dom.composer.hidden ? measuredHeight(dom.stagedFilesBar) : 0
    const failedHeight = !dom.composer.hidden && !dom.chatLog.hidden ? measuredHeight(dom.failedInputs) : 0
    const controlWidths: readonly { readonly el: HTMLElement; readonly visible: boolean; readonly width: number }[] = [
      dom.dock, dom.feedTray, dom.callPanel,
    ].map((control) => {
      const visible = control === dom.dock || !control.hidden
      return { el: control, visible, width: visible ? (control.offsetWidth || control.getBoundingClientRect().width) : 0 }
    })

    // Pass 1 (batched DOM writes for control positions and composer sizing).
    if (desiredControlsTop !== undefined) {
      const desiredViewportTop = originY + desiredControlsTop
      const dockTopViewport = clamp(desiredViewportTop, minY, Math.max(minY, workBottom - dockHeight))
      const composerTopViewport = clamp(desiredViewportTop, minY, Math.max(minY, workBottom - composerStackHeight))
      const callTopViewport = clamp(desiredViewportTop, minY, Math.max(minY, workBottom - callPanelHeight))
      const belowDockTop = dockTopViewport + dockHeight + 4
      const feedTrayTopViewport = belowDockTop + feedTrayHeight <= workBottom
        ? belowDockTop
        : clamp(Math.max(minY, dockTopViewport - feedTrayHeight - 4), minY, Math.max(minY, workBottom - feedTrayHeight))
      dom.dock.style.top = `${dockTopViewport - originY}px`
      dom.dock.style.bottom = 'auto'
      dom.composerStack.style.top = `${composerTopViewport - originY}px`
      dom.composerStack.style.bottom = 'auto'
      dom.callPanel.style.top = `${callTopViewport - originY}px`
      dom.callPanel.style.bottom = 'auto'
      dom.feedTray.style.top = `${feedTrayTopViewport - originY}px`
      dom.feedTray.style.bottom = 'auto'
    }

    if (dropOverlayVisible) {
      const availW = Math.max(0, maxX - minX)
      const availH = Math.max(0, workBottom - minY)
      const overlayW = Math.min(availW, Math.max(right - left + 40, dropBadgeW, dropModesW, normalWindow.width - 12))
      const overlayLeft = clamp((left + right - overlayW) / 2, minX, Math.max(minX, maxX - overlayW))
      const minOverlayH = Math.min(availH, dropBadgeH + dropModesH + 16)
      const desiredTop = dom.body.style.height !== '' ? top - dropBadgeH - 8 : originY + 8
      const desiredBottom = dom.body.style.height !== '' ? bottom + dropModesH + 8 : originY + normalWindow.height - 10
      const overlayTop = clamp(desiredTop, minY, Math.max(minY, workBottom - minOverlayH))
      const overlayBottom = clamp(desiredBottom, Math.min(workBottom, overlayTop + minOverlayH), workBottom)
      dropOverlayEl.style.left = `${overlayLeft - originX}px`
      dropOverlayEl.style.top = `${overlayTop - originY}px`
      dropOverlayEl.style.width = `${overlayW}px`
      dropOverlayEl.style.height = `${Math.max(0, overlayBottom - overlayTop)}px`
      dropOverlayEl.style.right = 'auto'
      dropOverlayEl.style.bottom = 'auto'
      if (dom.dropBadge !== undefined) dom.dropBadge.style.maxWidth = `${availW}px`
      if (dom.dropModes !== undefined) dom.dropModes.style.maxWidth = `${availW}px`
    }

    const centerAnchorX = (left + right) / 2
    for (const { el, visible, width: controlW } of controlWidths) {
      if (!visible) { el.style.left = ''; continue }
      const clampedCenter = controlW > 0
        ? (controlW >= maxX - minX ? (minX + maxX) / 2 : clamp(centerAnchorX, minX + controlW / 2, maxX - controlW / 2))
        : clamp(centerAnchorX, minX, maxX)
      el.style.left = `${clampedCenter - originX}px`
    }

    if (!dom.composer.hidden) {
      dom.composerStack.style.left = `${String(Math.max(8, Math.round(minX - originX)))}px`
      dom.composerStack.style.right = `${String(Math.max(8, Math.round(originX + normalWindow.width - maxX)))}px`
      if (!dom.failedInputs.hidden) {
        dom.failedInputs.style.setProperty('--pet-failed-above-offset', `${String(stagedHeight > 0 ? stagedHeight + 12 : 6)}px`)
      } else {
        dom.failedInputs.style.removeProperty('--pet-failed-above-offset')
      }
      if (!dom.chatLog.hidden) {
        const stackRect = dom.composerStack.getBoundingClientRect()
        const isAbove = workBottom - stackRect.bottom < 110
        dom.chatLog.classList.toggle('is-above', isAbove)
        if (isAbove) {
          const blockingAbove = (failedHeight > 0 ? failedHeight + 6 : 0) + (stagedHeight > 0 ? stagedHeight + 6 : 0)
          const aboveOffset = blockingAbove > 0 ? blockingAbove + 6 : 6
          dom.chatLog.style.setProperty('--pet-chat-log-above-offset', `${aboveOffset}px`)
          if (stackRect.height > 0) {
            const cap = Math.max(0, Math.min(
              220,
              Math.max(96, Math.floor((bottom - top) * 0.55 + 8 - aboveOffset)),
              Math.floor(stackRect.top - aboveOffset - minY),
            ))
            if (cap < 24) {
              dom.chatLog.dataset.layoutClipped = 'true'
              dom.chatLog.style.maxHeight = ''
            } else {
              delete dom.chatLog.dataset.layoutClipped
              dom.chatLog.style.maxHeight = `${cap}px`
            }
          } else {
            delete dom.chatLog.dataset.layoutClipped
            dom.chatLog.style.maxHeight = ''
          }
        } else {
          delete dom.chatLog.dataset.layoutClipped
          dom.chatLog.style.removeProperty('--pet-chat-log-above-offset')
          dom.chatLog.style.maxHeight = ''
        }
      } else {
        delete dom.chatLog.dataset.layoutClipped
      }
    }

    // Pass 2 (batched read of active blocking controls, then batched constraint writes).
    let blockingControls: HTMLElement[] = []
    if (!dom.composer.hidden) {
      blockingControls = [
        dom.composer,
        ...(!dom.stagedFilesBar.hidden ? [dom.stagedFilesBar] : []),
        ...(!dom.failedInputs.hidden ? [dom.failedInputs] : []),
        ...(!dom.chatLog.hidden && dom.chatLog.dataset.layoutClipped !== 'true' && dom.chatLog.classList.contains('is-above') ? [dom.chatLog] : []),
      ]
    } else if (!dom.callPanel.hidden) {
      blockingControls = [dom.callPanel]
    }
    if (!dom.feedTray.hidden) blockingControls.push(dom.feedTray)
    const bottomFloor = Math.max(minY, blockingControls.reduce((edge, control) => {
      const rect = control.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.bottom > minY ? Math.min(edge, rect.top - STATUS_GAP) : edge
    }, workBottom))
    const floorEdge = blockingControls.length > 0 ? bottomFloor : workBottom
    const hasImg = dom.status.classList.contains('has-img')
    const maxBubbleWidth = hasImg ? (dom.status.classList.contains('has-actions') ? 290 : 210) : 410
    const skydiveChip = dom.skydiveChip
    const chipVisible = skydiveChip !== undefined && !skydiveChip.hidden
    const pillVisible = !dom.statusPill.hidden
    const workRailVisible = !dom.workRail.hidden
    const railMaxHeight = workRailVisible ? Math.max(48, Math.floor(bottomFloor - minY)) : 0

    dom.status.style.left = ''
    dom.status.style.maxWidth = `${Math.max(0, Math.min(maxBubbleWidth, maxX - minX))}px`
    dom.status.style.maxHeight = `${Math.max(0, floorEdge - minY)}px`
    if (pillVisible) dom.statusPill.style.maxWidth = `${Math.max(0, Math.min(260, maxX - minX))}px`
    if (chipVisible) skydiveChip.style.maxWidth = `${Math.max(0, maxX - minX)}px`
    if (workRailVisible) dom.workRail.style.maxHeight = `${String(railMaxHeight)}px`

    // Pass 3 (batched reads of constrained boxes, followed by final batched style/class writes).
    const width = dom.status.offsetWidth
    const height = dom.status.offsetHeight
    const statusScrollable = dom.status.scrollHeight > dom.status.clientHeight
    const pillW = pillVisible ? (dom.statusPill.offsetWidth || dom.statusPill.getBoundingClientRect().width) : 0
    const pillH = pillVisible ? (dom.statusPill.offsetHeight || dom.statusPill.getBoundingClientRect().height || 22) : 0
    const chipW = chipVisible ? (skydiveChip.offsetWidth || skydiveChip.getBoundingClientRect().width) : 0
    const chipH = chipVisible ? (skydiveChip.offsetHeight || skydiveChip.getBoundingClientRect().height || 22) : 0
    const railW = workRailVisible ? (dom.workRail.offsetWidth || 176) : 0
    const railH = workRailVisible ? Math.min(railMaxHeight, dom.workRail.offsetHeight || 48) : 0

    let x = clamp((left + right - width) / 2, minX, maxX - width)
    let y = top - STATUS_GAP - height
    const isOffHead = y < minY
    if (isOffHead) {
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
    const isObscured = width > maxX - minX || height > workBottom - minY || workBottom - minY < 30
    dom.status.classList.toggle('is-off-head', isOffHead)
    dom.status.style.left = `${x - originX}px`
    dom.status.style.top = `${y - originY}px`
    dom.status.classList.toggle('is-obscured', isObscured)
    dom.status.classList.toggle('is-scrollable', statusScrollable)
    const bubbleActive = dom.status.classList.contains('is-on') && !isObscured
    if (pillVisible) {
      const clampedPillCenter = pillW > 0
        ? (pillW >= maxX - minX ? (minX + maxX) / 2 : clamp(centerAnchorX, minX + pillW / 2, maxX - pillW / 2))
        : clamp(centerAnchorX, minX, maxX)
      const pillLeft = pillW > 0 ? clampedPillCenter - pillW / 2 : clampedPillCenter
      const pillTop = clamp(top - STATUS_GAP - pillH, minY, Math.max(minY, workBottom - pillH))
      if (bubbleActive && pillW > 0 && pillH > 0
        && x < pillLeft + pillW && x + width > pillLeft && y < pillTop + pillH && y + height > pillTop) {
        dom.statusPill.hidden = true
      } else {
        dom.statusPill.style.left = `${clampedPillCenter - originX}px`
        dom.statusPill.style.top = `${pillTop - originY}px`
      }
    }

    if (chipVisible) {
      const clampedChipCenter = chipW > 0
        ? (chipW >= maxX - minX ? (minX + maxX) / 2 : clamp(centerAnchorX, minX + chipW / 2, maxX - chipW / 2))
        : clamp(centerAnchorX, minX, maxX)
      const chipLeft = chipW > 0 ? clampedChipCenter - chipW / 2 : clampedChipCenter
      let chipTop = clamp(top - STATUS_GAP - chipH, minY, Math.max(minY, workBottom - chipH))
      if (bubbleActive && chipLeft < x + width && chipLeft + chipW > x && chipTop < y + height && chipTop + chipH > y) {
        const aboveBubble = y - STATUS_GAP - chipH
        const belowBubble = y + height + STATUS_GAP
        if (aboveBubble >= minY) chipTop = aboveBubble
        else if (belowBubble + chipH <= workBottom) chipTop = belowBubble
        else skydiveChip.hidden = true
      }
      skydiveChip.style.left = `${clampedChipCenter - originX}px`
      skydiveChip.style.top = `${chipTop - originY}px`
    }

    if (workRailVisible) {
      const pad = maxX - minX >= railW + 8 ? 4 : 0
      const railMinX = minX + pad
      const railMaxX = Math.max(railMinX, maxX - railW - pad)
      let railX = clamp((left + right - railW) / 2, railMinX, railMaxX)
      let railY = clamp(top - STATUS_GAP - railH, minY, bottomFloor - railH)
      if (bubbleActive) {
        const bubbleOnRight = isOffHead && x >= right
        const bubbleOnLeft = isOffHead && x + width <= left
        const belowBubble = Math.max(top + 4, y + height + 8)
        const rightX = right + 6
        const leftX = left - 6 - railW
        if (bubbleOnRight && leftX >= railMinX) {
          railX = leftX
          railY = clamp(top, minY, bottomFloor - railH)
        } else if (bubbleOnLeft && rightX <= railMaxX) {
          railX = rightX
          railY = clamp(top, minY, bottomFloor - railH)
        } else if (!bubbleOnRight && rightX <= railMaxX) {
          railX = rightX
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (!bubbleOnLeft && leftX >= railMinX) {
          railX = leftX
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        } else if (y - 6 - railH >= minY) {
          railY = y - 6 - railH
        } else {
          railX = bubbleOnRight ? railMinX : railMaxX
          railY = clamp(belowBubble, minY, bottomFloor - railH)
        }
      }
      dom.workRail.style.left = `${railX - originX}px`
      dom.workRail.style.top = `${railY - originY}px`
      dom.workRail.style.transform = 'none'
    }
  }

  const bodyHitRect = (box: BodyBox): Rect => ({
    x: box.offsetX + box.width * 0.3125,
    y: box.offsetY + box.height * (50 / 360),
    width: box.width * 0.375,
    height: box.height * (285 / 360),
  })

  const updateBodyHit = (): void => {
    const box: BodyBox = state.current
      ? host.bodyBox(state.current)
      : {
        width: normalWindow.width, height: Math.min(normalWindow.height, normalWindow.width * 9 / 16),
        offsetX: 0, offsetY: Math.max(0, (normalWindow.height - normalWindow.width * 9 / 16) / 2),
      }
    const hit = bodyHitRect(box)
    const controlsTop = box.offsetY + box.height * (335 / 360) + 8
    baseControlsTop = controlsTop
    const nextHitKey = `${hit.x}|${hit.y}|${hit.width}|${hit.height}|${controlsTop}`
    if (nextHitKey !== lastBodyHitKey) {
      lastBodyHitKey = nextHitKey
      dom.body.style.left = `${hit.x}px`
      dom.body.style.top = `${hit.y}px`
      dom.body.style.width = `${hit.width}px`
      dom.body.style.height = `${hit.height}px`
      dom.body.style.right = 'auto'
      dom.body.style.bottom = 'auto'
      for (const el of [dom.dock, dom.composerStack, dom.callPanel]) { el.style.top = `${controlsTop}px`; el.style.bottom = 'auto' }
      dom.feedTray.style.top = `${controlsTop + 42}px`
      dom.feedTray.style.bottom = 'auto'
    }
    if (state.current?.motion?.kind !== 'drag') layoutStatus()
  }

  const applyLayout = (layout: PetDesktopLayout): void => {
    const sizeChanged = layout.bounds.width !== normalWindow.width || layout.bounds.height !== normalWindow.height
    const viewportChanged = layout.viewport.x !== geometry.viewport.x || layout.viewport.y !== geometry.viewport.y
      || layout.viewport.width !== geometry.viewport.width || layout.viewport.height !== geometry.viewport.height
    const currentShape = state.current
    const activeMotion = currentShape?.motion
    clearPendingViewportTimer()
    pendingViewportToken = undefined

    // 运动中（拖拽/抛飞/行走）收到尺寸变更时绝不立刻 stopMotion 造成空中悬停卡死，
    // 先同步视口对齐渲染坐标，将尺寸更新暂存待运动落定后平滑应用。
    if (sizeChanged && isMotionActive(activeMotion)) {
      pendingSizeLayout = { bounds: { ...layout.bounds }, viewport: { ...layout.viewport } }
      geometry.viewport = { ...layout.viewport }
      syncAnchorTransform()
      if (state.todoPanel !== undefined) layoutTodoPanel(state.todoPanel.el)
      if (state.historyPanel !== undefined) layoutTodoPanel(state.historyPanel.el)
      if (viewportChanged && activeMotion?.kind !== 'drag') host.requestInputSync()
      return
    }

    pendingSizeLayout = undefined

    normalScreen.x = layout.bounds.x; normalScreen.y = layout.bounds.y
    normalWindow.width = layout.bounds.width; normalWindow.height = layout.bounds.height
    geometry.viewport = { ...layout.viewport }
    const nextBaseLeft = normalScreen.x - geometry.viewport.x
    const nextBaseTop = normalScreen.y - geometry.viewport.y
    if (nextBaseLeft !== anchorBaseLeft || nextBaseTop !== anchorBaseTop || dom.anchor.style.left === '') {
      anchorBaseLeft = nextBaseLeft
      anchorBaseTop = nextBaseTop
      dom.anchor.style.left = `${anchorBaseLeft}px`
      dom.anchor.style.top = `${anchorBaseTop}px`
      dom.anchor.style.right = 'auto'; dom.anchor.style.bottom = 'auto'
    }
    if (sizeChanged || dom.anchor.style.width !== `${normalWindow.width}px` || dom.anchor.style.height !== `${normalWindow.height}px`) {
      dom.anchor.style.width = `${normalWindow.width}px`
      dom.anchor.style.height = `${normalWindow.height}px`
    }
    const liveMotion = currentShape?.motion
    if (liveMotion?.kind === 'drag') {
      if (sizeChanged) {
        liveMotion.width = normalWindow.width
        liveMotion.height = normalWindow.height
        if (currentShape !== undefined) liveMotion.bodyMetrics = host.bodyBox(currentShape)
      }
      positionAnchor(liveMotion.x, liveMotion.y)
    } else if (liveMotion !== undefined) {
      if (liveMotion.kind === 'flight') {
        positionAnchor(liveMotion.x - liveMotion.body.offsetX, liveMotion.y - liveMotion.body.offsetY)
      } else {
        positionAnchor(anchorScreen.x, anchorScreen.y)
      }
    } else if (!sizeChanged && edgePeek.isActive() && state.edgePeekWindowX !== undefined) {
      positionAnchor(state.edgePeekWindowX, normalScreen.y)
    } else {
      anchorScreen.x = normalScreen.x; anchorScreen.y = normalScreen.y
      applyAnchorTransform(0, 0)
    }
    if (sizeChanged && edgePeek.isActive()) edgePeek.exit(false)
    if (!sizeChanged && !viewportChanged && liveMotion !== undefined) return
    updateBodyHit()
    if (state.todoPanel !== undefined) layoutTodoPanel(state.todoPanel.el)
    if (state.historyPanel !== undefined) layoutTodoPanel(state.historyPanel.el)
    host.layoutMenu()
    host.requestInputSync()
  }

  const flushPendingLayout = (): boolean => {
    const deferred = pendingSizeLayout
    if (deferred === undefined || isMotionActive(state.current?.motion)) return false
    pendingSizeLayout = undefined
    applyLayout({
      bounds: {
        x: normalScreen.x,
        y: normalScreen.y,
        width: deferred.bounds.width,
        height: deferred.bounds.height,
      },
      viewport: { ...geometry.viewport },
    })
    return true
  }

  const clearPendingLayout = (): void => {
    pendingSizeLayout = undefined
    clearPendingViewportTimer()
    pendingViewportToken = undefined
  }

  const layoutTodoPanel = (panel: HTMLElement): void => {
    const anchorRect = dom.anchor.getBoundingClientRect()
    const bodyRect = dom.body.getBoundingClientRect()
    const width = panel.offsetWidth, height = panel.offsetHeight
    if (width <= 0 || height <= 0) return
    const area = pickWorkArea(
      workAreas(),
      anchorScreen.x + normalWindow.width / 2,
      anchorScreen.y + normalWindow.height / 2,
    ) ?? defaultArea()
    const viewportW = view.innerWidth > 0 ? view.innerWidth : geometry.viewport.width
    const viewportH = view.innerHeight > 0 ? view.innerHeight : geometry.viewport.height
    const minX = Math.max(8, Math.round(area.x - geometry.viewport.x) + 8)
    const minY = Math.max(8, Math.round(area.y - geometry.viewport.y) + 8)
    const maxRight = Math.min(viewportW, Math.round(area.x + area.width - geometry.viewport.x)) - 8
    const maxBottom = Math.min(viewportH, Math.round(area.y + area.height - geometry.viewport.y)) - 8
    const maxX = Math.max(minX, maxRight - width)
    const maxY = Math.max(minY, maxBottom - height)
    const x = clamp(bodyRect.right - width, minX, maxX)
    const above = bodyRect.top - height - 8
    const y = clamp(above >= minY ? above : bodyRect.bottom + 8, minY, maxY)
    panel.style.left = `${x - anchorRect.left}px`; panel.style.top = `${y - anchorRect.top}px`
    panel.style.right = 'auto'; panel.style.bottom = 'auto'
  }

  const collectInputHitRegions = (params: InputHitRegionParams): { rects: Rect[]; body: Rect | undefined } => {
    if (container.hidden || container.dataset.panicHidden === 'true') return { rects: [], body: undefined }
    const statusCapturesPointer = dom.status.classList.contains('is-on')
      && (dom.status.classList.contains('has-actions') || dom.status.classList.contains('is-scrollable'))
      && !dom.status.classList.contains('is-obscured')
    // 注意：.pet-fx-stage 绝不放入 rects，保证破屏特效 100% 鼠标穿透零抢焦点。
    const rects = [
      dom.dock, dom.feedTray, dom.composer,
      ...(dom.composer.hidden || dom.chatLog.hidden || dom.chatLog.dataset.layoutClipped === 'true' ? [] : [dom.chatLog]),
      ...(dom.composer.hidden || dom.stagedFilesBar.hidden ? [] : [dom.stagedFilesBar]),
      ...(dom.composer.hidden ? [] : [dom.failedInputs]),
      dom.callPanel,
      ...(dom.workRail.hidden ? [] : [dom.workRail]),
      ...(params.isExternalDragging && dom.dropOverlay !== undefined ? [dom.dropOverlay] : []),
      ...(state.todoPanel ? [state.todoPanel.el] : []),
      ...(state.historyPanel ? [state.historyPanel.el] : []),
      ...(statusCapturesPointer ? [dom.status] : []),
      ...dom.actions.querySelectorAll<HTMLElement>('.pet-menu-column'),
      ...(state.scorePopup ? [...doc.querySelectorAll<HTMLElement>('.pet-score')] : []),
    ]
      .filter(el => !el.hidden
        && (el !== dom.dock || (dom.composer.hidden && dom.callPanel.hidden && (dom.dock.classList.contains('is-visible') || params.holdDock)))
        && (!el.classList.contains('pet-menu-column') || dom.menu.open))
      .flatMap((el): Rect[] => {
        const rect = el.getBoundingClientRect()
        if (!isValidHitRect(rect)) return []
        if (el === dom.dock) {
          const padTop = Math.min(Math.max(0, rect.y), DOCK_HOVER_BRIDGE_PX)
          const bridged = { x: rect.x, y: rect.y - padTop, width: rect.width, height: rect.height + padTop }
          return isValidHitRect(bridged) ? [bridged] : []
        }
        return [{ x: rect.x, y: rect.y, width: rect.width, height: rect.height }]
      })

    const measured = params.skipBodyMeasure === true ? undefined : dom.body.getBoundingClientRect()
    let rawBodyRect: Rect
    if (measured !== undefined && isValidHitRect(measured)) {
      rawBodyRect = { x: measured.x, y: measured.y, width: measured.width, height: measured.height }
    } else {
      rawBodyRect = {
        x: anchorScreen.x - geometry.viewport.x + (parseFloat(dom.body.style.left) || normalWindow.width * 0.3125),
        y: anchorScreen.y - geometry.viewport.y + (parseFloat(dom.body.style.top) || normalWindow.height * 0.25),
        width: Math.max(1, parseFloat(dom.body.style.width) || normalWindow.width * 0.375),
        height: Math.max(1, parseFloat(dom.body.style.height) || normalWindow.height * 0.5),
      }
    }
    const peekAngle = edgePeek.getAngleDeg()
    const stageRect = dom.stage.getBoundingClientRect()
    const pivotRect: Rect = isValidHitRect(stageRect)
      ? { x: stageRect.x, y: stageRect.y, width: stageRect.width, height: stageRect.height }
      : {
        x: anchorScreen.x - geometry.viewport.x, y: anchorScreen.y - geometry.viewport.y,
        width: Math.max(1, normalWindow.width), height: Math.max(1, normalWindow.height),
      }
    const rotated = Math.abs(peekAngle) > 0.01 ? rotatedRegionBounds(rawBodyRect, pivotRect, peekAngle) : rawBodyRect
    const safeBody = isValidHitRect(rotated) ? rotated : isValidHitRect(rawBodyRect) ? rawBodyRect : { x: 0, y: 0, width: 1, height: 1 }
    return { rects, body: safeBody }
  }

  const reclampMotionForDisplays = (shape: Shape): void => {
    if (shape.motion === undefined) return
    if (shape.motion.kind === 'move' || shape.motion.kind === 'walk-to') {
      host.stopMotion(shape)
      const box = host.bodyBox(shape)
      const areas = workAreas()
      const cx = normalScreen.x + box.offsetX + box.width / 2
      const cy = normalScreen.y + box.offsetY + box.height / 2
      if (areas.length > 0 && indexAtPoint(areas, cx, cy) < 0) {
        const b = throwBoundsIn(requireItem(pickWorkArea(areas, cx, cy)), box.width, 0, box.height)
        host.moveWindow(shape, clamp(normalScreen.x + box.offsetX, b.minX, b.maxX) - box.offsetX,
          clamp(normalScreen.y + box.offsetY, b.minY, b.maxY) - box.offsetY, normalWindow.width, normalWindow.height)
      }
      return
    }
    if (shape.motion.kind !== 'flight') return
    const motion = shape.motion
    const space = host.motionSpace(motion.body)
    if (space.bounds.length === 0) { host.stopMotion(shape); return }
    if (motion.lockScreen >= 0 && motion.lockScreen >= space.bounds.length) {
      motion.lockScreen = shape.behavior.switches.lockScreen
        ? clamp(screenOfBox(space, motion.x, motion.y), 0, space.bounds.length - 1)
        : -1
    }
    const targetIdx = motion.lockScreen >= 0 ? motion.lockScreen : screenOfBox(space, motion.x, motion.y)
    const panelIdx = indexAtPoint(space.panels, motion.x + motion.body.width / 2, motion.y + motion.body.height / 2)
    if (motion.lockScreen >= 0 ? panelIdx !== motion.lockScreen : panelIdx < 0) {
      const tb = requireItem(space.bounds[targetIdx])
      const cx = clamp(motion.x, tb.minX, tb.maxX)
      const cy = clamp(motion.y, tb.minY, tb.maxY)
      if (cx !== motion.x) motion.vx = 0
      if (cy !== motion.y) motion.vy = 0
      motion.x = cx; motion.y = cy
      host.moveWindow(shape, motion.x - motion.body.offsetX, motion.y - motion.body.offsetY, motion.width, motion.height)
    }
  }

  const edgePeek = createPetEdgePeekController({
    requestFrame: cb => view.requestAnimationFrame(() => { cb() }),
    cancelFrame: (id) => { view.cancelAnimationFrame(id) },
    onPose: (pose) => {
      const shape = state.current
      if (state.disposed || shape === undefined || shape.disposed) return
      const nextTransform = Math.abs(pose.angleDeg) > 0.01 && pose.side !== null ? `rotateZ(${pose.angleDeg.toFixed(2)}deg)` : ''
      const changed = dom.stage.style.transform !== nextTransform
      dom.stage.style.transformOrigin = nextTransform ? '50% 50%' : ''
      dom.stage.style.transform = nextTransform
      if (pose.state === 'SUPPRESSED') {
        state.edgePeekWindowX = undefined
        if (pose.windowX !== undefined && shape.motion === undefined) {
          host.moveWindow(shape, pose.windowX, normalScreen.y, normalWindow.width, normalWindow.height, true)
        }
      } else if (pose.state !== 'NORMAL' && pose.windowX !== undefined && shape.motion === undefined) {
        state.edgePeekWindowX = Math.round(pose.windowX)
        host.moveWindow(shape, pose.windowX, normalScreen.y, normalWindow.width, normalWindow.height, true)
      } else if (pose.state === 'NORMAL') {
        state.edgePeekWindowX = undefined
      }
      if (changed) host.requestInputSync()
    },
    onRestore: (restoreX) => {
      const shape = state.current
      const changed = dom.stage.style.transform !== ''
      dom.stage.style.transformOrigin = ''; dom.stage.style.transform = ''; state.edgePeekWindowX = undefined
      if (changed) host.requestInputSync()
      if (!state.disposed && shape !== undefined && !shape.disposed && shape.motion === undefined) {
        const hit = bodyHitRect(host.bodyBox(shape))
        const area = pickWorkArea(workAreas(), restoreX + hit.x + hit.width / 2, normalScreen.y + hit.y + hit.height / 2)
        const safeX = area === undefined
          ? restoreX
          : clamp(restoreX, area.x - hit.x, area.x + area.width - hit.x - hit.width)
        host.moveWindow(shape, safeX, normalScreen.y, normalWindow.width, normalWindow.height, false)
      }
    },
  })

  const syncEdgePeekSuppression = (): void => {
    if (dom.menu.open) container.dataset.menuOpen = 'true'
    else delete container.dataset.menuOpen
    if (!dom.composer.hidden || !dom.callPanel.hidden || state.todoPanel !== undefined || state.historyPanel !== undefined) container.dataset.panelOpen = 'true'
    else delete container.dataset.panelOpen
    const shape = state.current
    const peekActive = edgePeek.isActive()
    edgePeek.setSuppressed(
      state.disposed || shape === undefined || shape.disposed || shape.sleep !== 'awake' || shape.work.state !== 'idle'
      || (shape.motion !== undefined && !(shape.motion.kind === 'drag' && !shape.motion.dragging))
      || Boolean(container.hidden) || doc.hidden || container.dataset.panicHidden === 'true'
      || state.companionState?.fullscreenSuppressed === true || dom.menu.open
      || (!peekActive && (dom.dock.classList.contains('is-visible') || !dom.statusPill.hidden))
      || dom.status.classList.contains('is-on') || !dom.composer.hidden || !dom.callPanel.hidden
      || !dom.workRail.hidden || !dom.feedTray.hidden || shape.commands.size > 0
      || shape.callSpeaking || host.isAffectUpset() || state.todoPanel !== undefined
      || state.historyPanel !== undefined || state.skydivePassive,
    )
  }

  const evaluateEdgePeekAtRest = (): void => {
    const shape = state.current
    if (state.disposed || shape === undefined || shape.disposed || !edgePeek.isEnabled()) return
    syncEdgePeekSuppression()
    const box = host.bodyBox(shape)
    const area = pickWorkArea(workAreas(), normalScreen.x + box.offsetX + box.width / 2, normalScreen.y + box.offsetY + box.height / 2)
    if (area === undefined) return
    edgePeek.evaluateEdge({
      windowX: normalScreen.x, windowY: normalScreen.y, windowWidth: normalWindow.width, windowHeight: normalWindow.height,
      bodyLocal: bodyHitRect(box),
      workArea: area, adjacentAreas: host.displayPanels(),
    })
  }

  return {
    geometry, edgePeek, getAnchorScreen, getAnchorMetrics, defaultArea, workAreas, applyLayout, positionAnchor,
    prepareViewportMove, confirmViewportSync, flushPendingLayout, clearPendingLayout, syncViewport,
    updateBodyHit, layoutStatus, layoutTodoPanel, collectInputHitRegions, reclampMotionForDisplays,
    syncEdgePeekSuppression, evaluateEdgePeekAtRest,
  }
}
