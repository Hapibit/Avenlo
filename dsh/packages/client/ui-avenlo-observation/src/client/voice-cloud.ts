/** Motion belongs to the voice surface. The cursor is a separate, stationary layer. */
const TAU = 2 * Math.PI
const BASE_SIZE = 96

/**
 * One soft outline holds the cursor steady. Two offset currents move a single cyan band through the blue center.
 * @param size - Square pixel grid dimension (width and height) for the rendered cloud field.
 * @returns Frame renderer that writes RGBA pixels into `pixels` for a given `time` and voice `energy`.
 */
export function createCloudField(size: number): (pixels: Uint8ClampedArray, time: number, energy: number) => void {
  const coords = new Float32Array(size)
  const edge = new Float32Array(size * size)
  const flowX = new Float32Array(size)
  const flowY = new Float32Array(size)
  const step = 2 / size
  for (let i = 0; i < size; i++) coords[i] = (i + .5) * step - 1
  for (let row = 0, i = 0; row < size; row++) {
    const y = coords[row] ?? 0
    for (let col = 0; col < size; col++, i++) {
      const x = coords[col] ?? 0
      const petal = Math.cos(8 * Math.atan2(y, x))
      edge[i] = .789 + .033 * petal - .012 * petal * petal - Math.hypot(x, y)
    }
  }
  const feather = .017 + 1.6 / size
  const halfNegFeather = -.5 * feather
  const invFeather = 1 / feather
  const invDepth1 = 1 / .255
  const invDepth2 = 1 / .097
  const invPearl = 1 / .085
  return (pixels: Uint8ClampedArray, time: number, energy: number): void => {
    const { sin, cos } = Math
    const swell = .008 * sin(2 * time) + .038 * energy
    const shiftX = .19 * cos(time)
    const shiftY = .17 * sin(time)
    const driftScale = .088 + .05 * energy
    const skyEnergy = 39 + 12 * energy
    const twoTime = 2 * time
    for (let i = 0; i < size; i++) {
      const p = coords[i] ?? 0
      flowX[i] = .108 * sin(4.2 * p - twoTime) + .046 * cos(7 * p + time)
      flowY[i] = .14 * cos(3.7 * p + twoTime) + .039 * sin(6 * p - time)
    }
    for (let i = 0, row = 0; row < size; row++) {
      const y = coords[row] ?? 0
      const fx = flowX[row] ?? 0
      const depthY = .058 * y
      const pearlY = .62 - .22 * y
      const blueY = .49 * y
      for (let col = 0; col < size; col++, i++) {
        const k = 4 * i
        const fy = flowY[col] ?? 0
        const drift = fx + fy
        const distance = (edge[i] ?? 0) + swell + driftScale * drift
        if (distance < halfNegFeather) {
          if (pixels[k + 3] !== 0) pixels[k + 3] = 0
          continue
        }
        const a = (coords[col] ?? 0) + fx
        const b = y + fy
        const depth = distance + .222 * drift + depthY
        const w1 = (depth + .012) * invDepth1
        const w2 = (depth - .058) * invDepth2
        const wash = .65 * (w1 <= 0 ? 0 : w1 >= 1 ? 1 : w1 * w1 * (3 - 2 * w1))
          + .35 * (w2 <= 0 ? 0 : w2 >= 1 ? 1 : w2 * w2 * (3 - 2 * w2))
        const px = a + shiftX + .06
        const py = b - .275 - shiftY
        const poolRaw = 1 - 1.18 * px * px - 1.72 * py * py
        const pool = poolRaw <= 0 ? 0 : poolRaw >= 1 ? 1 : poolRaw * poolRaw * (3 - 2 * poolRaw)
        const sx = a - shiftX
        const sy = b + .34 + shiftY
        const skyRaw = 1 - 1.57 * sx * sx - 2.46 * sy * sy
        const sky = skyRaw <= 0 ? 0 : skyRaw >= 1 ? 1 : skyRaw * skyRaw * (3 - 2 * skyRaw)
        const blueRaw = .5 + .33 * sin(4.7 * a - 3 * b - time) + blueY
        const blue = blueRaw <= 0 ? 0 : blueRaw >= 1 ? 1 : blueRaw * blueRaw * (3 - 2 * blueRaw)
        const pearlRaw = distance * invPearl
        const pearl = (1 - (pearlRaw <= 0 ? 0 : pearlRaw >= 1 ? 1 : pearlRaw * pearlRaw * (3 - 2 * pearlRaw))) * pearlY
        const alphaRaw = .5 + distance * invFeather
        const alpha = alphaRaw <= 0 ? 0 : alphaRaw >= 1 ? 1 : alphaRaw * alphaRaw * (3 - 2 * alphaRaw)
        pixels[k] = 103 + 68 * pearl - 101 * wash + 14 * sky + 9 * blue
        pixels[k + 1] = 218 + 22 * pearl - 34 * wash - 36 * pool + skyEnergy * sky - 33 * blue
        pixels[k + 2] = 252 - 8 * pool - 12 * sky
        pixels[k + 3] = 255 * alpha * (.83 + .17 * wash)
      }
    }
  }
}

/**
 * One clock per visible cloud. Voice events adjust the envelope without restarting the animation.
 * @param canvas - Target `<canvas>` element on which to paint the animated voice cloud.
 * @returns Controller with `update` and `dispose` hooks, or `undefined` when 2D canvas or `matchMedia` is unavailable.
 */
export function mountVoiceCloud(
  canvas: HTMLCanvasElement,
): { update(phase: string, level: number): void; dispose(): void } | undefined {
  if (typeof CanvasRenderingContext2D === 'undefined' || typeof window.matchMedia !== 'function') return
  const context = canvas.getContext('2d')
  if (!context) return
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const size = Math.min(192, Math.max(BASE_SIZE, Math.round(canvas.getBoundingClientRect().width * window.devicePixelRatio)))
  if (canvas.width !== size) canvas.width = size
  if (canvas.height !== size) canvas.height = size
  const image = context.createImageData(size, size)
  const draw = createCloudField(size)
  let time = 0
  let energy = 0
  let target = 0
  let speed = 0
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0
  let next = 0
  let inViewport = true
  let disposed = false

  const stopClock = () => {
    clearTimeout(timer)
    timer = undefined
    cancelAnimationFrame(frame)
    frame = 0
  }
  const paint = () => {
    draw(image.data, time, energy)
    context.putImageData(image, 0, 0)
  }
  const scheduleNext = (delayMs: number) => {
    clearTimeout(timer)
    timer = undefined
    if (disposed) return
    if (delayMs > 4) {
      timer = setTimeout(() => {
        timer = undefined
        if (disposed) return
        frame = requestAnimationFrame(tick)
      }, delayMs)
    } else {
      frame = requestAnimationFrame(tick)
    }
  }
  function tick(now: number) {
    frame = 0
    if (disposed || document.hidden || !inViewport || !speed || motion.matches) return
    const dt = Math.min(75, now - last)
    last = now
    const interval = 1000 / (speed < 1 ? 15 : 30)
    next = Math.max(now, next + interval)
    energy += (target - energy) * (1 - Math.exp(-dt / (target > energy ? 58 : 190)))
    time = (time + dt * (speed + .6 * energy) * TAU / 8000) % TAU
    paint()
    scheduleNext(next - performance.now() - 2)
  }
  function sync() {
    stopClock()
    if (disposed || document.hidden || !inViewport) return
    if (!speed || motion.matches) {
      energy = 0
      paint()
      return
    }
    last = next = performance.now()
    frame = requestAnimationFrame(tick)
  }
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      const visible = entries.some(entry => entry.isIntersecting)
      if (visible === inViewport) return
      inViewport = visible
      sync()
    })
    : undefined
  observer?.observe(canvas)
  paint()
  canvas.dataset.painted = ''
  motion.addEventListener('change', sync)
  document.addEventListener('visibilitychange', sync)
  return {
    update(phase: string, level: number) {
      if (disposed) return
      target = (phase === 'listening' || phase === 'speaking') && Number.isFinite(level)
        ? Math.sqrt(Math.max(0, Math.min(1, (level - .008) * 5))) : 0
      const rate = phase === 'listening' ? 1 : phase === 'speaking' ? 1.22
        : phase === 'connecting' || phase === 'working' ? 1.5 : phase === 'muted' ? 0 : .45
      if (speed === rate) return
      const wasMoving = speed > 0
      speed = rate
      if (wasMoving !== (speed > 0)) sync()
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopClock()
      observer?.disconnect()
      motion.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    },
  }
}
