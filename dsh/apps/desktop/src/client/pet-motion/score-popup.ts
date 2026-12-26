/**
 * 接住飞行中的宠物：按速度与体型计分，并在按下点显示 +N / 速度 / 大小。
 *
 * 展示逻辑移植自 dsh-pet（MIT，Copyright (c) 2026 PC2005-cloud）的 shared/score-popup.ts；
 * 触发阈值与分数映射仍走同目录 score.ts，普通点击不进入这里。
 */

/** 飘分弹窗展示时长（ms）。 */
export const SCORE_POPUP_DURATION_MS = 2200

const BURST_COUNT = 20
const BURST_SPEED_MIN = 120
const BURST_SPEED_MAX = 460
const BURST_GRAVITY = 700
const BURST_LIFE_MIN = 500
const BURST_LIFE_MAX = 900
const BURST_RADIUS_MIN = 3
const BURST_RADIUS_MAX = 7
const BURST_COLORS = ['#ffb300', '#ff8f00', '#ff7043', '#f4511e', '#ffc400', '#ffd54f', '#ef5350'] as const

/** 在视口 (x,y) 爆开一圈暖色粒子；reduced-motion 时跳过。 */
export function spawnScoreBurst(x: number, y: number): void {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const root = document.createElement('div')
  root.className = 'pet-score-burst'
  document.body.appendChild(root)
  const parts: { el: HTMLDivElement; vx: number; vy: number; t0: number; life: number }[] = []
  for (let index = 0; index < BURST_COUNT; index++) {
    const angle = Math.random() * Math.PI * 2
    const speed = BURST_SPEED_MIN + Math.random() * (BURST_SPEED_MAX - BURST_SPEED_MIN)
    const radius = BURST_RADIUS_MIN + Math.random() * (BURST_RADIUS_MAX - BURST_RADIUS_MIN)
    const element = document.createElement('div')
    element.className = 'pet-score-particle'
    element.style.left = `${x}px`
    element.style.top = `${y}px`
    element.style.width = `${radius * 2}px`
    element.style.height = `${radius * 2}px`
    element.style.background = BURST_COLORS[Math.floor(Math.random() * BURST_COLORS.length)] ?? BURST_COLORS[0]
    root.appendChild(element)
    parts.push({
      el: element, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 80,
      t0: performance.now(), life: BURST_LIFE_MIN + Math.random() * (BURST_LIFE_MAX - BURST_LIFE_MIN),
    })
  }
  const step = (): void => {
    const now = performance.now()
    let alive = false
    for (const part of parts) {
      const seconds = (now - part.t0) / 1000
      const lifeRatio = (now - part.t0) / part.life
      if (lifeRatio >= 1) continue
      alive = true
      part.el.style.transform = `translate(${part.vx * seconds}px,${part.vy * seconds + 0.5 * BURST_GRAVITY * seconds * seconds}px)`
      part.el.style.opacity = String(Math.max(0, 1 - lifeRatio))
    }
    if (alive) requestAnimationFrame(step)
    else root.remove()
  }
  requestAnimationFrame(step)
}

export interface ScorePopupMount {
  el: HTMLElement
  close(): void
}

/** 在按下点上方显示 +N 分与速度/大小；点外、Esc 或超时关闭。 */
export function mountScorePopup(options: {
  x: number
  y: number
  score: number
  speed: number
  size: number
  /** 所属屏幕可见工作区，使用透明窗口局部坐标。 */
  clamp?: { x: number; y: number; width: number; height: number }
  onClose?(): void
}): ScorePopupMount {
  const root = document.createElement('div')
  root.className = 'pet-score'
  root.setAttribute('role', 'status')
  const value = document.createElement('div')
  value.className = 'pet-score-val'
  value.textContent = `+${options.score}`
  const detail = document.createElement('div')
  detail.className = 'pet-score-sub'
  detail.textContent = `速度 ${Math.round(options.speed)} · 大小 ${Math.round(options.size)}`
  root.append(value, detail)
  document.body.appendChild(root)
  const rect = root.getBoundingClientRect()
  const area = options.clamp ?? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
  const minX = area.x + 4, minY = area.y + 4
  const maxX = Math.max(minX, area.x + area.width - rect.width - 4)
  const maxY = Math.max(minY, area.y + area.height - rect.height - 4)
  const above = options.y - rect.height - 14
  root.style.left = `${Math.max(minX, Math.min(options.x - rect.width / 2, maxX))}px`
  root.style.top = `${Math.max(minY, Math.min(above >= minY ? above : options.y + 14, maxY))}px`
  void root.offsetWidth
  root.classList.add('is-in')

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    document.removeEventListener('mousedown', onPointerDown, true)
    document.removeEventListener('keydown', onKeyDown, true)
    root.remove()
    options.onClose?.()
  }
  const mountedAt = performance.now()
  let graceConsumed = false
  const onPointerDown = (event: MouseEvent): void => {
    if (closed) return
    if (!graceConsumed) {
      graceConsumed = true
      if (event.timeStamp - mountedAt < 300) return
    }
    if (root.contains(event.target as Node)) return
    close()
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close()
  }
  const timer = setTimeout(close, SCORE_POPUP_DURATION_MS)
  document.addEventListener('mousedown', onPointerDown, true)
  document.addEventListener('keydown', onKeyDown, true)
  return { el: root, close }
}
